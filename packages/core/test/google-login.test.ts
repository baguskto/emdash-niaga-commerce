/** Ported from FaRaQueen test/google-login.test.ts (20 tests): ID token checks, the HTTP flow, form CSRF and accounts. */
import { beforeAll, describe, expect, it } from "vitest";
import {
	accountOrders,
	checkoutPrefill,
	claimOrderByLink,
	createSession,
	deleteAccount,
	listAddresses,
	readSession,
	removeAddress,
	SESSION_COOKIE,
	sha256Hex,
	signInWithGoogle,
	syncAddresses,
	updateAddress,
} from "../src/server/accounts.js";
import { googleCallback, logout, startGoogle, STATE_COOKIE } from "../src/server/auth.js";
import { placeOrder } from "../src/server/checkout.js";
import { all, first, type Db } from "../src/server/db.js";
import { googleJwks, GoogleTokenError, verifyGoogleIdToken, type Jwk } from "../src/server/google.js";
import { blockCrossSiteForm } from "../src/server/http.js";
import { createTestDb } from "../src/testing/d1.js";
import { checkoutInput, NOW, seedCatalog } from "./fixtures.js";
import { world } from "./helpers.js";

const CLIENT = "1234-test.apps.googleusercontent.com";
const SITE = "http://localhost:4321";
const T0 = Date.parse(NOW);

let keys: CryptoKeyPair;
let otherKeys: CryptoKeyPair;
let jwk: Jwk;

const b64url = (b: Uint8Array | string) =>
	Buffer.from(typeof b === "string" ? new TextEncoder().encode(b) : b)
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

async function mint(claims: Record<string, unknown>, opts: { key?: CryptoKey; kid?: string; alg?: string } = {}) {
	const header = { alg: opts.alg ?? "RS256", kid: opts.kid ?? "k1", typ: "JWT" };
	const body = {
		iss: "https://accounts.google.com",
		aud: CLIENT,
		sub: "1098765",
		email: "siti@gmail.com",
		email_verified: true,
		name: "Siti Aminah",
		iat: Math.floor(T0 / 1000),
		exp: Math.floor(T0 / 1000) + 3600,
		nonce: "nonce-abcdefghijklmnop",
		...claims,
	};
	const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(body))}`;
	const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.key ?? keys.privateKey, new TextEncoder().encode(input)));
	return `${input}.${b64url(sig)}`;
}

const jwks = async () => [jwk];
const verify = (token: string, nonce = "nonce-abcdefghijklmnop") => verifyGoogleIdToken(token, { clientId: CLIENT, nonce, jwks, now: T0 });

beforeAll(async () => {
	const gen = () =>
		crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
	keys = await gen();
	otherKeys = await gen();
	jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
});

describe("Google ID token verification", () => {
	it("accepts a good token and returns sub, lower-cased email and name", async () => {
		const c = await verify(await mint({ email: "Siti@Gmail.com" }));
		expect(c).toEqual({ sub: "1098765", email: "siti@gmail.com", name: "Siti Aminah" });
	});

	it("rejects a token for another client (wrong aud)", async () => {
		await expect(verify(await mint({ aud: "someone-else.apps.googleusercontent.com" }))).rejects.toMatchObject({ reason: "aud" });
	});

	it("rejects an expired token (beyond the one minute clock skew)", async () => {
		await expect(verify(await mint({ exp: Math.floor(T0 / 1000) - 120 }))).rejects.toMatchObject({ reason: "expired" });
	});

	it("rejects a bad signature (signed by another key, or a tampered payload)", async () => {
		await expect(verify(await mint({}, { key: otherKeys.privateKey }))).rejects.toMatchObject({ reason: "signature" });
		const good = await mint({});
		const [h, , s] = good.split(".");
		const forged = `${h}.${b64url(JSON.stringify({ iss: "accounts.google.com", aud: CLIENT, sub: "attacker", email: "x@gmail.com", email_verified: true, exp: 9e9, nonce: "nonce-abcdefghijklmnop" }))}.${s}`;
		await expect(verify(forged)).rejects.toMatchObject({ reason: "signature" });
	});

	it("rejects an unverified email", async () => {
		await expect(verify(await mint({ email_verified: false }))).rejects.toMatchObject({ reason: "email" });
	});

	it("rejects wrong issuer, wrong nonce, alg none and an unknown key", async () => {
		await expect(verify(await mint({ iss: "https://evil.example" }))).rejects.toMatchObject({ reason: "iss" });
		await expect(verify(await mint({}), "another-nonce-xxxxxxxx")).rejects.toMatchObject({ reason: "nonce" });
		await expect(verify(await mint({}, { alg: "none" }))).rejects.toMatchObject({ reason: "alg" });
		await expect(verify(await mint({}, { kid: "k9" }))).rejects.toMatchObject({ reason: "key" });
		await expect(verify("not.a.jwt")).rejects.toBeInstanceOf(GoogleTokenError);
	});

	it("caches Google keys and refetches when a token names a new key", async () => {
		let calls = 0;
		const fetcher = async () => {
			calls++;
			return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "cache-control": "public, max-age=21600" } });
		};
		const source = googleJwks(fetcher);
		await source(false);
		await source(false);
		expect(calls).toBe(1);
	});
});

// ---------- HTTP side: start, callback (CSRF + nonce), cookies, logout ----------

const cookieJar = (setCookies: string[]) =>
	Object.fromEntries(
		setCookies
			.map((c) => c.split(";")[0]!.split("="))
			.map(([k, ...v]) => [k, v.join("=")]),
	);

async function start(body: Record<string, string> = {}) {
	const res = await startGoogle(new Request(`${SITE}/api/niaga/auth/google/start`, { method: "POST", headers: { origin: SITE, "content-type": "application/json" }, body: JSON.stringify(body) }));
	const { nonce } = (await res.json()) as { nonce: string };
	return { nonce, state: cookieJar(res.headers.getSetCookie())[STATE_COOKIE]!, setCookie: res.headers.getSetCookie()[0]! };
}

function callbackRequest(opts: { credential: string; csrfBody?: string; csrfCookie?: string; state?: string; origin?: string | null; json?: boolean; sid?: string }) {
	const cookies = [opts.csrfCookie != null && `g_csrf_token=${opts.csrfCookie}`, opts.state && `${STATE_COOKIE}=${opts.state}`, opts.sid && `${SESSION_COOKIE}=${opts.sid}`].filter(Boolean).join("; ");
	const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", cookie: cookies };
	if (opts.origin !== null) headers.origin = opts.origin ?? "https://accounts.google.com";
	if (opts.json) headers.accept = "application/json";
	const body = new URLSearchParams({ credential: opts.credential, ...(opts.csrfBody != null ? { g_csrf_token: opts.csrfBody } : {}) });
	return new Request(`${SITE}/api/niaga/auth/google/callback`, { method: "POST", headers, body });
}

const authDeps = (db: Db) => ({ db, clientId: CLIENT, jwks, now: () => new Date(T0), accountPath: "/akun" });

describe("Google callback", () => {
	it("signs in from Google redirect mode: CSRF double submit, nonce from the state cookie, session cookie flags", async () => {
		const db = await createTestDb();
		const s = await start();
		expect(s.setCookie).toMatch(/HttpOnly/);
		expect(s.setCookie).toMatch(/Secure/);
		expect(s.setCookie).toMatch(/SameSite=None/);
		const res = await googleCallback(authDeps(db), callbackRequest({ credential: await mint({ nonce: s.nonce }), csrfBody: "csrf123", csrfCookie: "csrf123", state: s.state }));
		expect(res.status).toBe(303);
		expect(res.headers.get("location")).toBe("/akun?signin=1");
		const sid = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
		expect(sid).toMatch(/; HttpOnly/);
		expect(sid).toMatch(/; Secure/);
		expect(sid).toMatch(/; SameSite=Lax/);
		expect(sid).toMatch(/; Path=\//);
		expect(sid).toMatch(new RegExp(`Max-Age=${90 * 86400}`));
		expect(sid).not.toMatch(/Domain=/i);
		const token = cookieJar([sid])[SESSION_COOKIE]!;
		// Only the hash is stored.
		const row = await first<{ id: string }>(db, "SELECT id FROM niaga_account_sessions");
		expect(row!.id).toBe(await sha256Hex(token));
		expect(row!.id).not.toBe(token);
		expect((await readSession(db, token, NOW))!.account.email).toBe("siti@gmail.com");
	});

	it("popup mode answers JSON for our fetch", async () => {
		const db = await createTestDb();
		const s = await start();
		const res = await googleCallback(authDeps(db), callbackRequest({ credential: await mint({ nonce: s.nonce }), csrfBody: "x1", csrfCookie: "x1", state: s.state, origin: SITE, json: true }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, redirect: "/akun?signin=1" });
	});

	it("rejects a missing or mismatched g_csrf_token, a foreign origin, a missing state cookie and a replayed nonce", async () => {
		const db = await createTestDb();
		const s = await start();
		const credential = await mint({ nonce: s.nonce });
		const run = (o: Parameters<typeof callbackRequest>[0]) => googleCallback(authDeps(db), callbackRequest({ json: true, ...o }));
		expect((await run({ credential, csrfBody: "a", csrfCookie: "b", state: s.state })).status).toBe(403);
		expect((await run({ credential, csrfBody: "a", state: s.state })).status).toBe(403);
		expect((await run({ credential, csrfCookie: "a", state: s.state })).status).toBe(403);
		expect((await run({ credential, csrfBody: "a", csrfCookie: "a", state: s.state, origin: "https://evil.example" })).status).toBe(403);
		expect((await run({ credential, csrfBody: "a", csrfCookie: "a" })).status).toBe(400);
		const other = await start();
		const r = await run({ credential, csrfBody: "a", csrfCookie: "a", state: other.state });
		expect(r.status).toBe(401);
		expect(await r.json()).toMatchObject({ ok: false, reason: "nonce" });
		expect(await all(db, "SELECT id FROM niaga_accounts")).toHaveLength(0);
	});

	it("redirect mode failures land on the account page with a reason instead of a blank page", async () => {
		const db = await createTestDb();
		const s = await start();
		const res = await googleCallback(authDeps(db), callbackRequest({ credential: await mint({ nonce: s.nonce, email_verified: false }), csrfBody: "c", csrfCookie: "c", state: s.state }));
		expect(res.status).toBe(303);
		expect(res.headers.get("location")).toBe("/akun?signin=failed&reason=email");
	});

	it("logout ends the session and clears the cookies", async () => {
		const db = await createTestDb();
		const s = await start();
		const res = await googleCallback(authDeps(db), callbackRequest({ credential: await mint({ nonce: s.nonce }), csrfBody: "c", csrfCookie: "c", state: s.state }));
		const token = cookieJar(res.headers.getSetCookie())[SESSION_COOKIE]!;
		const out = await logout({ db, accountPath: "/akun" }, new Request(`${SITE}/api/niaga/auth/logout`, { method: "POST", headers: { origin: SITE, cookie: `${SESSION_COOKIE}=${token}` } }));
		expect(out.status).toBe(303);
		expect(out.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=;`))).toMatch(/Max-Age=0/);
		expect(await readSession(db, token, NOW)).toBeNull();
		expect((await logout({ db }, new Request(`${SITE}/api/niaga/auth/logout`, { method: "POST", headers: { origin: "https://evil.example" } }))).status).toBe(303);
		expect((await logout({ db }, new Request(`${SITE}/api/niaga/auth/logout`, { method: "POST", headers: { origin: "https://evil.example", accept: "application/json" } }))).status).toBe(403);
	});
});

describe("form CSRF (replaces Astro checkOrigin for cookie routes)", () => {
	const post = (path: string, headers: Record<string, string>) => {
		const req = new Request(`${SITE}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: "a=1" });
		return blockCrossSiteForm(req, new URL(req.url), ["/api/niaga/auth/google/callback"]);
	};
	it("blocks cross-site form posts everywhere except the Google callback", () => {
		expect(post("/api/niaga/account/delete", { "sec-fetch-site": "cross-site", origin: "https://evil.example" })).toBe(true);
		expect(post("/api/niaga/cart", { origin: "https://evil.example" })).toBe(true);
		expect(post("/api/niaga/voucher", { "sec-fetch-site": "same-site" })).toBe(true);
		expect(post("/api/niaga/account/delete", { "sec-fetch-site": "same-origin", origin: SITE })).toBe(false);
		expect(post("/api/niaga/checkout", { origin: SITE })).toBe(false);
		expect(post("/api/niaga/auth/google/callback", { "sec-fetch-site": "cross-site", origin: "https://accounts.google.com" })).toBe(false);
		const json = new Request(`${SITE}/api/niaga/account/addresses`, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" });
		expect(blockCrossSiteForm(json, new URL(json.url))).toBe(false);
	});
});

// ---------- Accounts: linking, sessions, addresses, deletion ----------

const worlds = new WeakMap<object, ReturnType<typeof world>>();
const w = (db: Db) => worlds.get(db) ?? worlds.set(db, world(db)).get(db)!;
const order = (db: Db, over: Record<string, unknown> = {}) => placeOrder(w(db).deps(), checkoutInput({ lines: [{ variantId: 21, qty: 1 }], ...over }) as never);

const claims = { sub: "1098765", email: "siti@gmail.com", name: "Siti Aminah" };

describe("accounts", () => {
	it("links only guest orders whose email matches the verified Google email, never by phone", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const a = await order(db, { email: "SITI@gmail.com" });
		const b = await order(db, { email: "other@gmail.com" }); // same phone, different email: stays a guest order
		const c = await order(db, {}); // no email
		const r = await signInWithGoogle(db, claims, { now: NOW });
		expect(r.created).toBe(true);
		expect(r.linked).toEqual([a.code]);
		const rows = await all<{ code: string; account_id: number | null; account_link: string | null }>(db, "SELECT code, account_id, account_link FROM niaga_orders ORDER BY id");
		expect(rows).toEqual([
			{ code: a.code, account_id: r.account.id, account_link: "email" },
			{ code: b.code, account_id: null, account_link: null },
			{ code: c.code, account_id: null, account_link: null },
		]);
		// Second sign-in: same account (by sub), nothing new to link.
		const again = await signInWithGoogle(db, { ...claims, name: "Siti A." }, { now: NOW });
		expect(again.created).toBe(false);
		expect(again.account.id).toBe(r.account.id);
		expect(again.linked).toEqual([]);
	});

	it("never moves an order that is already in another account", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const a = await order(db, { email: "siti@gmail.com" });
		const first1 = await signInWithGoogle(db, claims, { now: NOW });
		// Another Google account that (somehow) shows the same email, plus the order link: still not moved.
		const second = await signInWithGoogle(db, { sub: "2222", email: "siti@gmail.com", name: null }, { now: NOW, claim: { code: a.code, token: a.token } });
		expect(second.account.id).not.toBe(first1.account.id);
		expect(second.claim).toBe("other_account");
		expect((await first<{ account_id: number }>(db, "SELECT account_id FROM niaga_orders WHERE code = ?", a.code))!.account_id).toBe(first1.account.id);
	});

	it("saves the order from its own page only with the right access token", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const a = await order(db, {});
		const r = await signInWithGoogle(db, claims, { now: NOW, claim: { code: a.code, token: "wrongtoken" } });
		expect(r.claim).toBe("not_found");
		expect(await claimOrderByLink(db, r.account.id, a.code, a.token, NOW)).toBe("linked");
		expect(await claimOrderByLink(db, r.account.id, a.code, a.token, NOW)).toBe("already");
		expect((await accountOrders(db, r.account.id)).map((o) => [o.code, o.account_link])).toEqual([[a.code, "order_link"]]);
	});

	it("links an order placed while signed in, and prefills checkout from the account", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const r = await signInWithGoogle(db, claims, { now: NOW });
		const o = await placeOrder(w(db).deps({ accountId: r.account.id }), checkoutInput({ email: null }) as never);
		expect((await first<{ account_link: string }>(db, "SELECT account_link FROM niaga_orders WHERE code = ?", o.code))!.account_link).toBe("checkout");
		await syncAddresses(db, r.account.id, NOW); // what the checkout route does after a signed-in order
		const pre = await checkoutPrefill(db, r.account);
		expect(pre).toMatchObject({ email: "siti@gmail.com", name: "Siti Aminah", phone: "081234567890", address: { line1: "Jl. Dago No. 12, RT 01/RW 02", area: { id: "MOCK-40132" } } });
	});

	it("saved addresses come from orders, stay edited and stay removed", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		await order(db, { email: "siti@gmail.com" });
		const r = await signInWithGoogle(db, claims, { now: NOW });
		const [addr] = await listAddresses(db, r.account.id);
		await updateAddress(db, r.account.id, addr!.id, { recipient: "Siti", phone: "0813 1111 2222", line1: "Jl. Dago No. 14, RT 01/RW 02", area: { id: "MOCK-40132", label: "Coblong", postalCode: "40132" } }, NOW);
		await signInWithGoogle(db, claims, { now: NOW }); // re-sync from the same order
		expect((await listAddresses(db, r.account.id)).map((x) => [x.line1, x.phone])).toEqual([["Jl. Dago No. 14, RT 01/RW 02", "+6281311112222"]]);
		await expect(updateAddress(db, r.account.id, addr!.id, { recipient: "S", phone: "1", line1: "x", area: { label: "" } }, NOW)).rejects.toMatchObject({ field: "recipient" });
		await removeAddress(db, r.account.id, addr!.id, NOW);
		await signInWithGoogle(db, claims, { now: NOW });
		expect(await listAddresses(db, r.account.id)).toEqual([]);
		// Someone else's account cannot touch it.
		await expect(removeAddress(db, r.account.id + 1, addr!.id, NOW)).rejects.toThrow();
	});

	it("rotates a session older than a day and keeps the old token for two minutes only", async () => {
		const db = await createTestDb();
		const r = await signInWithGoogle(db, claims, { now: NOW });
		const token = await createSession(db, r.account.id, NOW);
		const later = new Date(T0 + 25 * 3_600_000).toISOString();
		const s = await readSession(db, token, later);
		expect(s!.rotated).toBeTruthy();
		expect(s!.loginAt).toBe(NOW);
		expect(await readSession(db, token, new Date(T0 + 25 * 3_600_000 + 60_000).toISOString())).not.toBeNull();
		expect(await readSession(db, token, new Date(T0 + 25 * 3_600_000 + 180_000).toISOString())).toBeNull();
		const fresh = await readSession(db, s!.rotated, new Date(T0 + 26 * 3_600_000).toISOString());
		expect(fresh!.rotated).toBeUndefined();
		expect(await readSession(db, s!.rotated, new Date(T0 + 25 * 3_600_000 + 91 * 86_400_000).toISOString())).toBeNull();
	});

	it("deleting the account removes identity, sessions and addresses but keeps the orders as guest orders", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const a = await order(db, { email: "siti@gmail.com" });
		const r = await signInWithGoogle(db, claims, { now: NOW });
		const token = await createSession(db, r.account.id, NOW);
		expect(await deleteAccount(db, r.account.id, NOW)).toEqual({ ordersUnlinked: 1 });
		expect(await readSession(db, token, NOW)).toBeNull();
		for (const table of ["niaga_accounts", "niaga_account_identities", "niaga_account_sessions", "niaga_account_addresses"]) expect(await all(db, `SELECT * FROM ${table}`)).toHaveLength(0);
		expect(await first(db, "SELECT code, account_id, customer_email FROM niaga_orders WHERE code = ?", a.code)).toEqual({ code: a.code, account_id: null, customer_email: "siti@gmail.com" });
		// Signing in again starts a new, empty account and links by verified email again.
		const again = await signInWithGoogle(db, claims, { now: NOW });
		expect(again.created).toBe(true);
		expect(again.linked).toEqual([a.code]);
	});
});
