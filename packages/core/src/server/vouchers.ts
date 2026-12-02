/**
 * Vouchers: batches per channel (printed member cards, Instagram, TikTok, WhatsApp, resellers), single-use or campaign
 * codes, percent, fixed or shipping discounts, minimum spend, first order, per-customer limits, quotas, a category and
 * dates. Ported from FaRaQueen lib/vouchers.ts with its audit fixes: a use is a slot (UNIQUE(voucher_id, use_slot)), so
 * two parallel checkouts can never take the same use; a released order gives its slot back.
 */
import { all, first, run, type Db } from "./db.js";
import { formatMoney, NiagaError, t, type MessageKey, type Params } from "./i18n.js";
import type { MemberOffer } from "./program.js";
import { addMinutes, nowIso } from "./time.js";
import { randomCode, toCsv } from "./util.js";

export interface VoucherBatch {
	id: number;
	name: string;
	channel: string;
	kind: "percent" | "fixed" | "shipping";
	value: number;
	currency: string;
	max_discount: number | null;
	min_spend: number;
	first_order_only: number;
	per_customer_limit: number;
	uses_per_code: number;
	quota: number | null;
	category_id: number | null;
	starts_at: string | null;
	ends_at: string | null;
	valid_days: number | null;
	status: "active" | "paused" | "ended";
	note: string | null;
	created_at: string;
}

export interface Voucher {
	id: number;
	batch_id: number;
	code: string;
	status: "issued" | "activated" | "redeemed" | "expired" | "void";
	activated_at: string | null;
	expires_at: string | null;
}

/** Everything the rules need, gathered once so the rules stay a pure function. */
export interface VoucherContext {
	now: string;
	subtotal: number;
	/** Part of the subtotal the batch applies to (category-restricted batches). Defaults to subtotal. */
	eligibleSubtotal?: number;
	shippingFee: number;
	/** Known at checkout, unknown when a buyer only tries the code in the cart. */
	phone?: string | null;
	customerPaidOrders?: number;
	/** Active (reserved + redeemed) uses of this code, of this batch, and of this batch by this phone. */
	codeUses: number;
	batchUses: number;
	customerBatchUses?: number;
}

export type VoucherFailure =
	| "not_found"
	| "void"
	| "used"
	| "expired"
	| "paused"
	| "not_started"
	| "quota"
	| "min_spend"
	| "first_order_only"
	| "customer_limit"
	| "no_eligible_items";

export type VoucherResult =
	| { ok: true; discount: number; shippingDiscount: number; summary: { key: MessageKey; params: Params } }
	| { ok: false; reason: VoucherFailure; key: MessageKey; params?: Params };

const fail = (reason: VoucherFailure, params?: Params): VoucherResult => ({ ok: false, reason, key: `voucher.fail.${reason}` as MessageKey, ...(params ? { params } : {}) });

/** Localised one-liner: "Diskon 10% s/d Rp15.000, min. belanja Rp50.000". */
export function describeBatch(b: Pick<VoucherBatch, "kind" | "value" | "max_discount" | "min_spend"> & { currency?: string }, locale: string) {
	const money = (n: number) => formatMoney(n, b.currency ?? "IDR", locale);
	const what =
		b.kind === "percent"
			? b.max_discount
				? t(locale, "offer.percent_capped", { value: b.value, max: money(b.max_discount) })
				: t(locale, "offer.percent", { value: b.value })
			: b.kind === "fixed"
				? t(locale, "offer.fixed", { value: money(b.value) })
				: t(locale, "offer.shipping", { value: money(b.value) });
	return b.min_spend ? t(locale, "offer.with_min_spend", { what, min: money(b.min_spend) }) : what;
}

/** A batch as the storefront's member price sees it. SAMPLE-/CONTOH- batches are placeholders. */
export const toMemberOffer = (b: VoucherBatch, code?: string): MemberOffer => ({
	...(code ? { code } : {}),
	kind: b.kind,
	value: b.value,
	maxDiscount: b.max_discount,
	minSpend: b.min_spend,
	firstOrderOnly: !!b.first_order_only,
	categoryId: b.category_id,
	sample: /^(contoh|sample)/i.test(b.name),
});

/** Default member price shown before a buyer has a code: the newest running batch of the member card channel. */
export async function getMemberOffer(db: Db, channel: string, now = nowIso()): Promise<MemberOffer | null> {
	const b = await first<VoucherBatch>(
		db,
		`SELECT * FROM niaga_voucher_batches WHERE channel = ? AND status = 'active'
		 AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?) AND kind != 'shipping' ORDER BY id DESC LIMIT 1`,
		channel,
		now,
		now,
	);
	return b ? toMemberOffer(b) : null;
}

/** The voucher rules. Pure: same inputs, same answer, so checkout, the cart preview and tests all agree. */
export function evaluateVoucher(batch: VoucherBatch, voucher: Voucher, ctx: VoucherContext): VoucherResult {
	if (voucher.status === "void") return fail("void");
	if (voucher.status === "expired" || (voucher.expires_at && voucher.expires_at < ctx.now)) return fail("expired");
	if (batch.status === "paused") return fail("paused");
	if (batch.status === "ended" || (batch.ends_at && batch.ends_at < ctx.now)) return fail("expired");
	if (batch.starts_at && batch.starts_at > ctx.now) return fail("not_started");
	if (voucher.status === "redeemed" || ctx.codeUses >= batch.uses_per_code) return fail("used");
	if (batch.quota != null && ctx.batchUses >= batch.quota) return fail("quota");
	if (ctx.phone) {
		if (batch.first_order_only && (ctx.customerPaidOrders ?? 0) > 0) return fail("first_order_only");
		if ((ctx.customerBatchUses ?? 0) >= batch.per_customer_limit) return fail("customer_limit");
	}
	if (ctx.subtotal < batch.min_spend) return fail("min_spend", { min: batch.min_spend });
	const eligible = ctx.eligibleSubtotal ?? ctx.subtotal;
	const cap = (n: number) => Math.max(0, Math.min(n, batch.max_discount ?? Infinity));
	let discount = 0;
	let shippingDiscount = 0;
	if (batch.kind === "shipping") {
		shippingDiscount = Math.min(cap(batch.value), ctx.shippingFee);
	} else {
		if (eligible <= 0) return fail("no_eligible_items");
		discount = batch.kind === "percent" ? cap(Math.floor((eligible * batch.value) / 100)) : cap(batch.value);
		discount = Math.min(discount, eligible);
	}
	return { ok: true, discount, shippingDiscount, summary: { key: "voucher.summary", params: { kind: batch.kind, value: batch.value, max: batch.max_discount ?? 0, min: batch.min_spend } } };
}

/** Renders a voucher result for a reader: the failure text, or the batch summary. */
export function voucherMessage(r: VoucherResult, batch: VoucherBatch | null, locale: string, currency = "IDR"): string {
	if (r.ok) return batch ? describeBatch({ ...batch, currency }, locale) : "";
	const params = { ...(r.params ?? {}) };
	if (typeof params.min === "number") params.min = formatMoney(params.min, currency, locale);
	return t(locale, r.key, params);
}

export const normalizeCode = (code: string | null | undefined) => (code ?? "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");

export async function findVoucher(db: Db, code: string) {
	const c = normalizeCode(code);
	if (!c) return null;
	const voucher = await first<Voucher>(db, "SELECT * FROM niaga_vouchers WHERE code = ?", c);
	if (!voucher) return null;
	const batch = await first<VoucherBatch>(db, "SELECT * FROM niaga_voucher_batches WHERE id = ?", voucher.batch_id);
	return batch ? { voucher, batch } : null;
}

export async function usageCounts(db: Db, voucher: Voucher, phone?: string | null) {
	const row = await first<{ code_uses: number; batch_uses: number; customer_uses: number }>(
		db,
		`SELECT
			(SELECT count(*) FROM niaga_voucher_redemptions WHERE voucher_id = ? AND status != 'released') AS code_uses,
			(SELECT count(*) FROM niaga_voucher_redemptions WHERE batch_id = ? AND status != 'released') AS batch_uses,
			(SELECT count(*) FROM niaga_voucher_redemptions WHERE batch_id = ? AND customer_phone = ? AND status != 'released') AS customer_uses`,
		voucher.id,
		voucher.batch_id,
		voucher.batch_id,
		phone ?? "",
	);
	return { codeUses: row?.code_uses ?? 0, batchUses: row?.batch_uses ?? 0, customerBatchUses: row?.customer_uses ?? 0 };
}

export interface CartForVoucher {
	subtotal: number;
	shippingFee: number;
	lines: { category_id: number | null; line_total: number }[];
}

/** Looks up a code and runs the rules against a priced cart. */
export async function checkVoucher(db: Db, code: string, cart: CartForVoucher, phone?: string | null, now = nowIso()) {
	const found = await findVoucher(db, code);
	if (!found) return { found: null, result: fail("not_found") };
	const { voucher, batch } = found;
	const counts = await usageCounts(db, voucher, phone);
	const customer = phone ? await first<{ paid_orders_count: number }>(db, "SELECT paid_orders_count FROM niaga_customers WHERE phone = ?", phone) : null;
	const eligibleSubtotal = batch.category_id == null ? cart.subtotal : cart.lines.filter((l) => l.category_id === batch.category_id).reduce((s, l) => s + l.line_total, 0);
	const result = evaluateVoucher(batch, voucher, {
		now,
		subtotal: cart.subtotal,
		eligibleSubtotal,
		shippingFee: cart.shippingFee,
		phone,
		customerPaidOrders: customer?.paid_orders_count ?? 0,
		...counts,
	});
	return { found, result };
}

/** Landing /v/<code>: the first open starts the validity window for batches with valid_days. */
export async function activateVoucher(db: Db, code: string, now = nowIso()) {
	const found = await findVoucher(db, code);
	if (!found) return null;
	const { voucher, batch } = found;
	if (voucher.status === "issued") {
		const expires = batch.valid_days ? addMinutes(now, batch.valid_days * 24 * 60) : null;
		await run(db, "UPDATE niaga_vouchers SET status = 'activated', activated_at = ?, expires_at = COALESCE(expires_at, ?) WHERE id = ? AND status = 'issued'", now, expires, voucher.id);
		return findVoucher(db, code);
	}
	return found;
}

/** Picks the lowest free use slot; UNIQUE(voucher_id, use_slot) then stops two checkouts taking the same slot. */
export async function nextUseSlot(db: Db, voucherId: number, usesPerCode: number) {
	const taken = new Set((await all<{ use_slot: number }>(db, "SELECT use_slot FROM niaga_voucher_redemptions WHERE voucher_id = ? AND use_slot IS NOT NULL", voucherId)).map((r) => r.use_slot));
	for (let s = 1; s <= usesPerCode; s++) if (!taken.has(s)) return s;
	return null;
}

export interface NewBatch {
	name: string;
	channel: string;
	kind: VoucherBatch["kind"];
	value: number;
	currency?: string;
	max_discount?: number | null;
	min_spend?: number;
	first_order_only?: boolean;
	per_customer_limit?: number;
	uses_per_code?: number;
	quota?: number | null;
	category_id?: number | null;
	starts_at?: string | null;
	ends_at?: string | null;
	valid_days?: number | null;
	note?: string | null;
}

export function validateBatch(b: NewBatch): MessageKey | null {
	if (!b.name?.trim()) return "voucher.invalid.name";
	if (!["percent", "fixed", "shipping"].includes(b.kind)) return "voucher.invalid.kind";
	if (!Number.isInteger(b.value) || b.value <= 0) return "voucher.invalid.value";
	if (b.kind === "percent" && b.value > 100) return "voucher.invalid.percent";
	for (const n of [b.max_discount, b.min_spend, b.quota, b.valid_days]) if (n != null && (!Number.isInteger(n) || n < 0)) return "voucher.invalid.value";
	for (const n of [b.per_customer_limit, b.uses_per_code]) if (n != null && (!Number.isInteger(n) || n < 1)) return "voucher.invalid.value";
	if (b.ends_at && b.starts_at && b.ends_at < b.starts_at) return "voucher.invalid.dates";
	return null;
}

/** Creates a batch and `count` unique codes (optionally one fixed campaign code instead). */
export async function createBatch(db: Db, b: NewBatch, opts: { count?: number; fixedCode?: string; prefix?: string }, now = nowIso()) {
	const err = validateBatch(b);
	if (err) throw new NiagaError("invalid", err);
	if (await first(db, "SELECT 1 FROM niaga_voucher_batches WHERE name = ?", b.name.trim())) throw new NiagaError("invalid", "voucher.invalid.name_taken", { name: b.name.trim() });
	const res = await db
		.prepare(
			`INSERT INTO niaga_voucher_batches (name, channel, kind, value, currency, max_discount, min_spend, first_order_only, per_customer_limit,
				uses_per_code, quota, category_id, starts_at, ends_at, valid_days, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
		)
		.bind(
			b.name.trim(),
			b.channel,
			b.kind,
			b.value,
			(b.currency ?? "IDR").toUpperCase(),
			b.max_discount ?? null,
			b.min_spend ?? 0,
			b.first_order_only ? 1 : 0,
			b.per_customer_limit ?? 1,
			b.uses_per_code ?? 1,
			b.quota ?? null,
			b.category_id ?? null,
			b.starts_at ?? null,
			b.ends_at ?? null,
			b.valid_days ?? null,
			b.note ?? null,
			now,
		)
		.first<{ id: number }>();
	const batchId = res!.id;
	const codes: string[] = [];
	if (opts.fixedCode) {
		const code = normalizeCode(opts.fixedCode);
		if (code.length < 4) throw new NiagaError("invalid", "voucher.invalid.code");
		codes.push(code);
	} else {
		const prefix = normalizeCode(opts.prefix ?? "");
		const seen = new Set<string>();
		while (seen.size < Math.min(opts.count ?? 1, 5000)) seen.add(prefix + randomCode(8));
		codes.push(...seen);
	}
	// Chunked so a 1000-code batch stays within D1's statement limits; INSERT OR IGNORE skips the rare collision.
	for (let i = 0; i < codes.length; i += 50) {
		await db.batch(codes.slice(i, i + 50).map((code) => db.prepare("INSERT OR IGNORE INTO niaga_vouchers (batch_id, code, status, created_at) VALUES (?, ?, ?, ?)").bind(batchId, code, "issued", now)));
	}
	return { batchId, codes };
}

export async function setBatchStatus(db: Db, batchId: number, status: VoucherBatch["status"]) {
	if (!["active", "paused", "ended"].includes(status)) throw new NiagaError("invalid", "voucher.invalid.kind");
	await run(db, "UPDATE niaga_voucher_batches SET status = ? WHERE id = ?", status, batchId);
}

/** Batches with live usage numbers for the admin list. */
export const listBatches = (db: Db) =>
	all<VoucherBatch & { codes: number; used: number; redeemed: number; discount_total: number }>(
		db,
		`SELECT b.*, (SELECT count(*) FROM niaga_vouchers v WHERE v.batch_id = b.id) AS codes,
			(SELECT count(*) FROM niaga_voucher_redemptions r WHERE r.batch_id = b.id AND r.status != 'released') AS used,
			(SELECT count(*) FROM niaga_voucher_redemptions r WHERE r.batch_id = b.id AND r.status = 'redeemed') AS redeemed,
			COALESCE((SELECT sum(r.amount) FROM niaga_voucher_redemptions r WHERE r.batch_id = b.id AND r.status = 'redeemed'), 0) AS discount_total
		 FROM niaga_voucher_batches b ORDER BY b.id DESC`,
	);

/** Codes of a batch as CSV (for printing member cards): code, status, landing link, opened, expires. */
export async function batchCsv(db: Db, batchId: number, opts: { siteUrl: string; landingPath?: string; locale: string }) {
	const rows = await all<Voucher>(db, "SELECT * FROM niaga_vouchers WHERE batch_id = ? ORDER BY id", batchId);
	const path = opts.landingPath ?? "/v/{code}";
	return toCsv([
		[t(opts.locale, "voucher.csv.code"), t(opts.locale, "voucher.csv.status"), t(opts.locale, "voucher.csv.link"), t(opts.locale, "voucher.csv.opened"), t(opts.locale, "voucher.csv.expires")],
		...rows.map((v) => [v.code, v.status, `${opts.siteUrl}${path.replace("{code}", v.code)}`, v.activated_at ?? "", v.expires_at ?? ""]),
	]);
}
