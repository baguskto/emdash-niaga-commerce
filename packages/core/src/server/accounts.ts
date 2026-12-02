/**
 * Optional buyer accounts: Google identity, sessions, order linking and saved addresses. Ported from FaRaQueen
 * lib/accounts.ts. Accounts are a bonus after buying: nothing here is on the guest checkout path.
 *
 * Linking rules (never by phone):
 *  - checkout:   order placed while signed in.
 *  - email:      guest order whose email equals the Google email, and only when Google says the email is verified.
 *  - order_link: the buyer saved the order from its own page, which needs the order's secret access token.
 * An order already in another account is never moved.
 */
import { constantTimeEqual } from "emdash-niaga-commerce-contracts";
import { all, audit, changes, first, stmt, type Db } from "./db.js";
import type { GoogleClaims } from "./google.js";
import { NiagaError, type MessageKey } from "./i18n.js";
import { parseAddress, type AddressSnapshot } from "./orders.js";
import { nowIso } from "./time.js";
import { localPhone, normalizePhone, sha256Hex } from "./util.js";

export const SESSION_COOKIE = "__Host-niaga_sid";
/** Not a secret: tells cached pages (no server session read) to open the account page instead of the sign-in sheet. */
export const SESSION_HINT = "niaga_acct";
export const SESSION_DAYS = 90;
const ROTATE_AFTER_MS = 24 * 3_600_000;
/** An old token keeps working this long after rotation, so parallel requests from the same page do not sign the buyer out. */
const ROTATE_GRACE_MS = 120_000;

export interface Account {
	id: number;
	email: string;
	name: string | null;
	created_at: string;
	last_login_at: string | null;
}
export interface SessionInfo {
	account: Account;
	sessionId: string;
	loginAt: string;
	createdAt: string;
}
export type LinkKind = "checkout" | "email" | "order_link";

const plusMs = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

export function newToken(bytes = 32): string {
	const b = new Uint8Array(bytes);
	crypto.getRandomValues(b);
	return btoa(String.fromCharCode(...b))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

export { sha256Hex };

// ---------- Identity ----------

/** Finds the account for this Google subject, or creates one. Profile fields follow Google on every sign-in. */
export async function upsertGoogleAccount(db: Db, claims: GoogleClaims, now = nowIso()): Promise<{ account: Account; created: boolean }> {
	const existing = await first<{ account_id: number }>(db, "SELECT account_id FROM niaga_account_identities WHERE provider = 'google' AND subject = ?", claims.sub);
	if (existing) {
		await db.batch([
			stmt(db, "UPDATE niaga_accounts SET email = ?, name = COALESCE(?, name), last_login_at = ?, updated_at = ? WHERE id = ?", claims.email, claims.name, now, now, existing.account_id),
			stmt(db, "UPDATE niaga_account_identities SET email = ?, email_verified = 1, last_used_at = ? WHERE provider = 'google' AND subject = ?", claims.email, now, claims.sub),
		]);
		return { account: (await getAccount(db, existing.account_id))!, created: false };
	}
	const row = await first<{ id: number }>(db, "INSERT INTO niaga_accounts (email, name, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?) RETURNING id", claims.email, claims.name, now, now, now);
	await stmt(
		db,
		`INSERT INTO niaga_account_identities (provider, subject, account_id, email, email_verified, created_at, last_used_at)
		 VALUES ('google', ?, ?, ?, 1, ?, ?) ON CONFLICT(provider, subject) DO NOTHING`,
		claims.sub,
		row!.id,
		claims.email,
		now,
		now,
	).run();
	// Two sign-ins racing for a brand-new subject: keep whichever identity row won and drop the spare account.
	const won = (await first<{ account_id: number }>(db, "SELECT account_id FROM niaga_account_identities WHERE provider = 'google' AND subject = ?", claims.sub))!;
	if (won.account_id !== row!.id) {
		await stmt(db, "DELETE FROM niaga_accounts WHERE id = ?", row!.id).run();
		return { account: (await getAccount(db, won.account_id))!, created: false };
	}
	return { account: (await getAccount(db, row!.id))!, created: true };
}

export const getAccount = (db: Db, id: number) => first<Account>(db, "SELECT id, email, name, created_at, last_login_at FROM niaga_accounts WHERE id = ?", id);

// ---------- Order linking ----------

/** Guest orders whose email is the account's verified email. Returns the codes linked now. */
export async function linkOrdersByEmail(db: Db, accountId: number, verifiedEmail: string, now = nowIso()): Promise<string[]> {
	const email = verifiedEmail.trim().toLowerCase();
	if (!email.includes("@")) return [];
	const rows = await all<{ code: string }>(
		db,
		`UPDATE niaga_orders SET account_id = ?, account_link = 'email', account_linked_at = ? WHERE account_id IS NULL AND lower(customer_email) = ? RETURNING code`,
		accountId,
		now,
		email,
	);
	return rows.map((r) => r.code);
}

export type ClaimResult = "linked" | "already" | "other_account" | "not_found";

/** The buyer saves one order from its page: needs the order's access token, and the order must not be in another account. */
export async function claimOrderByLink(db: Db, accountId: number, code: string, token: string, now = nowIso()): Promise<ClaimResult> {
	const o = await first<{ id: number; access_token: string; account_id: number | null }>(db, "SELECT id, access_token, account_id FROM niaga_orders WHERE code = ?", String(code ?? "").trim().toUpperCase());
	if (!o || !token || !constantTimeEqual(String(token), o.access_token)) return "not_found";
	if (o.account_id === accountId) return "already";
	if (o.account_id != null) return "other_account";
	const r = await stmt(db, "UPDATE niaga_orders SET account_id = ?, account_link = 'order_link', account_linked_at = ? WHERE id = ? AND account_id IS NULL", accountId, now, o.id).run();
	return changes(r) > 0 ? "linked" : "other_account";
}

// ---------- Addresses ----------

/** Street + area, lower case, punctuation folded: "Jl. Dago 12" and "jl dago 12" are one address. */
export const addressKey = (a: Pick<AddressSnapshot, "line1" | "area_id" | "postal_code">) =>
	`${String(a.area_id || a.postal_code || "").toLowerCase()}|${a.line1
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()}`;

/** Adds the addresses of the account's orders it does not know yet; keeps edits and removals. */
export async function syncAddresses(db: Db, accountId: number, now = nowIso()) {
	const orders = await all<{ address_snapshot: string; created_at: string }>(db, "SELECT address_snapshot, created_at FROM niaga_orders WHERE account_id = ? ORDER BY created_at", accountId);
	if (!orders.length) return;
	await db.batch(
		orders.map((o) => {
			const a = parseAddress(o);
			return stmt(
				db,
				`INSERT INTO niaga_account_addresses (account_id, dedupe_key, recipient, phone, line1, area_id, area_label, postal_code, country, created_at, updated_at, last_used_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(account_id, dedupe_key) DO UPDATE SET last_used_at = max(COALESCE(niaga_account_addresses.last_used_at, ''), excluded.last_used_at)`,
				accountId,
				addressKey(a),
				a.recipient,
				a.phone,
				a.line1,
				a.area_id,
				a.area_label,
				a.postal_code,
				a.country,
				now,
				now,
				o.created_at,
			);
		}),
	);
}

export interface SavedAddress {
	id: number;
	recipient: string;
	phone: string;
	line1: string;
	area_id: string | null;
	area_label: string;
	postal_code: string | null;
}

export const listAddresses = (db: Db, accountId: number) =>
	all<SavedAddress>(
		db,
		`SELECT id, recipient, phone, line1, area_id, area_label, postal_code FROM niaga_account_addresses WHERE account_id = ? AND deleted_at IS NULL
		 ORDER BY COALESCE(last_used_at, updated_at) DESC, id DESC`,
		accountId,
	);

export class AccountError extends NiagaError {
	constructor(
		public readonly field: string,
		key: MessageKey,
	) {
		super("invalid", key, { field });
	}
}

export interface AddressInput {
	recipient: string;
	phone: string;
	line1: string;
	area: { id?: string | null; label: string; postalCode?: string | null };
}

export async function updateAddress(db: Db, accountId: number, id: number, input: AddressInput, now = nowIso(), country = "ID") {
	const recipient = String(input.recipient ?? "").trim();
	const phone = normalizePhone(input.phone, country);
	const line1 = String(input.line1 ?? "").trim();
	if (recipient.length < 2) throw new AccountError("recipient", "account.address.recipient");
	if (!phone) throw new AccountError("phone", "account.address.phone");
	if (line1.length < 10) throw new AccountError("line1", "account.address.line1");
	if (!input.area?.label || !(input.area.id || input.area.postalCode)) throw new AccountError("area", "account.address.area");
	const r = await stmt(
		db,
		`UPDATE niaga_account_addresses SET recipient = ?, phone = ?, line1 = ?, area_id = ?, area_label = ?, postal_code = ?, updated_at = ?
		 WHERE id = ? AND account_id = ? AND deleted_at IS NULL`,
		recipient.slice(0, 80),
		phone,
		line1.slice(0, 300),
		input.area.id || null,
		String(input.area.label).slice(0, 200),
		input.area.postalCode || null,
		now,
		id,
		accountId,
	).run();
	if (!changes(r)) throw new AccountError("id", "account.address.not_found");
}

export async function removeAddress(db: Db, accountId: number, id: number, now = nowIso()) {
	const r = await stmt(db, "UPDATE niaga_account_addresses SET deleted_at = ?, updated_at = ? WHERE id = ? AND account_id = ? AND deleted_at IS NULL", now, now, id, accountId).run();
	if (!changes(r)) throw new AccountError("id", "account.address.not_found");
}

// ---------- Sign-in ----------

export interface SignInResult {
	account: Account;
	created: boolean;
	linked: string[];
	claim: ClaimResult | null;
}

/** After a verified Google token: account, guest orders with the same verified email, the order being saved, addresses. */
export async function signInWithGoogle(db: Db, claims: GoogleClaims, opts: { now?: string; claim?: { code: string; token: string } | null } = {}): Promise<SignInResult> {
	const now = opts.now ?? nowIso();
	const { account, created } = await upsertGoogleAccount(db, claims, now);
	const linked = await linkOrdersByEmail(db, account.id, claims.email, now);
	let claim: SignInResult["claim"] = null;
	if (opts.claim?.code) {
		claim = await claimOrderByLink(db, account.id, opts.claim.code, opts.claim.token, now);
		if (claim === "linked") linked.push(opts.claim.code.trim().toUpperCase());
	}
	await syncAddresses(db, account.id, now);
	await audit(db, `account:${account.id}`, created ? "account.created" : "account.signed_in", "account", account.id, { provider: "google", linked: linked.length }, now);
	return { account, created, linked, claim };
}

// ---------- Sessions ----------

/** New session. The token only lives in the cookie; the table keeps its SHA-256. */
export async function createSession(db: Db, accountId: number, now = nowIso(), loginAt = now): Promise<string> {
	const token = newToken();
	await db.batch([
		stmt(db, "DELETE FROM niaga_account_sessions WHERE account_id = ? AND expires_at <= ?", accountId, now),
		stmt(db, "INSERT INTO niaga_account_sessions (id, account_id, login_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", await sha256Hex(token), accountId, loginAt, now, plusMs(now, SESSION_DAYS * 86_400_000)),
	]);
	return token;
}

/**
 * Reads the session behind a cookie token. A token older than a day is rotated: a new token (and 90 fresh days) is
 * returned in `rotated`, and the old one stops working two minutes later.
 */
export async function readSession(db: Db, token: string | null | undefined, now = nowIso()): Promise<(SessionInfo & { rotated?: string }) | null> {
	if (!token || token.length < 20 || token.length > 200) return null;
	const id = await sha256Hex(token);
	const row = await first<{ id: string; account_id: number; login_at: string; created_at: string; expires_at: string; email: string; name: string | null; a_created: string; last_login_at: string | null }>(
		db,
		`SELECT s.id, s.account_id, s.login_at, s.created_at, s.expires_at, a.email, a.name, a.created_at AS a_created, a.last_login_at
		 FROM niaga_account_sessions s JOIN niaga_accounts a ON a.id = s.account_id WHERE s.id = ? AND s.expires_at > ?`,
		id,
		now,
	);
	if (!row) return null;
	const info: SessionInfo & { rotated?: string } = {
		account: { id: row.account_id, email: row.email, name: row.name, created_at: row.a_created, last_login_at: row.last_login_at },
		sessionId: row.id,
		loginAt: row.login_at,
		createdAt: row.created_at,
	};
	if (Date.parse(now) - Date.parse(row.created_at) > ROTATE_AFTER_MS) {
		const fresh = await createSession(db, row.account_id, now, row.login_at);
		await stmt(db, "UPDATE niaga_account_sessions SET expires_at = min(expires_at, ?) WHERE id = ?", plusMs(now, ROTATE_GRACE_MS), row.id).run();
		info.rotated = fresh;
		info.sessionId = await sha256Hex(fresh);
		info.createdAt = now;
	}
	return info;
}

export async function endSession(db: Db, token: string | null | undefined) {
	if (!token) return;
	await stmt(db, "DELETE FROM niaga_account_sessions WHERE id = ?", await sha256Hex(token)).run();
}

/**
 * Deletes the account: sessions, identities and saved addresses go; orders stay with the shop (shipping, returns and
 * bookkeeping need them) but are no longer linked to anyone.
 */
export async function deleteAccount(db: Db, accountId: number, now = nowIso()) {
	const n = await first<{ c: number }>(db, "SELECT COUNT(*) AS c FROM niaga_orders WHERE account_id = ?", accountId);
	await db.batch([
		stmt(db, "UPDATE niaga_orders SET account_id = NULL, account_link = NULL, account_linked_at = NULL WHERE account_id = ?", accountId),
		stmt(db, "UPDATE niaga_carts SET account_id = NULL WHERE account_id = ?", accountId),
		stmt(db, "DELETE FROM niaga_account_sessions WHERE account_id = ?", accountId),
		stmt(db, "DELETE FROM niaga_account_addresses WHERE account_id = ?", accountId),
		stmt(db, "DELETE FROM niaga_account_identities WHERE account_id = ?", accountId),
		stmt(db, "DELETE FROM niaga_accounts WHERE id = ?", accountId),
	]);
	await audit(db, `account:${accountId}`, "account.deleted", "account", accountId, { ordersUnlinked: n?.c ?? 0 }, now);
	return { ordersUnlinked: n?.c ?? 0 };
}

// ---------- Cookies ----------

const maxAge = SESSION_DAYS * 86_400;
/** httpOnly + Secure + SameSite=Lax, host-only (__Host- prefix), 90 days. */
export const sessionCookie = (token: string) => `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
export const sessionHintCookie = () => `${SESSION_HINT}=1; Path=/; Max-Age=${maxAge}; Secure; SameSite=Lax`;
export const clearSessionCookies = () => [`${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`, `${SESSION_HINT}=; Path=/; Max-Age=0; Secure; SameSite=Lax`];

// ---------- What the account page and checkout show ----------

export interface AccountOrder {
	code: string;
	access_token: string;
	status: string;
	payment_status: string;
	total: number;
	currency: string;
	created_at: string;
	voucher_code: string | null;
	discount: number;
	courier_label: string | null;
	account_link: LinkKind;
	account_linked_at: string;
	waybill: string | null;
	tracking_url: string | null;
	items: number;
}

export const accountOrders = (db: Db, accountId: number) =>
	all<AccountOrder>(
		db,
		`SELECT o.code, o.access_token, o.status, o.payment_status, o.total, o.currency, o.created_at, o.voucher_code, o.discount, o.courier_label,
			o.account_link, o.account_linked_at,
			(SELECT waybill FROM niaga_shipments s WHERE s.order_id = o.id AND s.kind != 'return' ORDER BY s.id DESC LIMIT 1) AS waybill,
			(SELECT tracking_url FROM niaga_shipments s WHERE s.order_id = o.id AND s.kind != 'return' ORDER BY s.id DESC LIMIT 1) AS tracking_url,
			(SELECT COALESCE(SUM(qty), 0) FROM niaga_order_items i WHERE i.order_id = o.id) AS items
		 FROM niaga_orders o WHERE o.account_id = ? ORDER BY o.created_at DESC LIMIT 100`,
		accountId,
	);

export interface CheckoutPrefill {
	email: string;
	name: string;
	phone: string;
	address: { line1: string; area: { id: string; label: string; postalCode?: string } } | null;
}

/** Name and phone from the newest linked order (Google name otherwise), the most recently used saved address. */
export async function checkoutPrefill(db: Db, account: Account): Promise<CheckoutPrefill> {
	const last = await first<{ customer_name: string; customer_phone: string }>(db, "SELECT customer_name, customer_phone FROM niaga_orders WHERE account_id = ? ORDER BY created_at DESC LIMIT 1", account.id);
	const addr = (await listAddresses(db, account.id))[0];
	return {
		email: account.email,
		name: addr?.recipient ?? last?.customer_name ?? account.name ?? "",
		phone: addr ? localPhone(addr.phone) : last ? localPhone(last.customer_phone) : "",
		// Checkout quotes shipping by area id, so an address without one (postal code only) is not offered.
		address: addr?.area_id ? { line1: addr.line1, area: { id: addr.area_id, label: addr.area_label, ...(addr.postal_code ? { postalCode: addr.postal_code } : {}) } } : null,
	};
}
