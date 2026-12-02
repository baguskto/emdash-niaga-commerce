/**
 * Sign in with Google, the HTTP side. Pure request -> response functions over injected deps, so the tests drive the
 * same code as the injected routes (/api/niaga/auth/google/start, /callback, /api/niaga/auth/logout). Ported from
 * FaRaQueen lib/auth.ts.
 *
 * Flow: the page asks POST start for a nonce (stored in a short-lived httpOnly cookie, with the order being saved, if
 * any), hands it to Google Identity Services, and Google's ID token comes back to POST callback either from Google's own
 * form POST (redirect mode: iOS home-screen apps and in-app browsers) or from our popup callback. Both carry
 * g_csrf_token in the body and in a cookie (double submit).
 */
import { clearSessionCookies, createSession, endSession, newToken, SESSION_COOKIE, sessionCookie, sessionHintCookie, signInWithGoogle } from "./accounts.js";
import type { Db } from "./db.js";
import { GoogleTokenError, verifyGoogleIdToken, type JwksSource } from "./google.js";
import { originAllowed, readCookie } from "./http.js";
import { t } from "./i18n.js";

export const STATE_COOKIE = "__Host-niaga_gis";
const STATE_MAX_AGE = 7200;
export const GOOGLE_ORIGIN = "https://accounts.google.com";

export interface AuthDeps {
	db: Db;
	clientId: string;
	jwks: JwksSource;
	now?: () => Date;
	/** Where the buyer lands: the store's account page ("/account", FaRaQueen "/akun"). */
	accountPath?: string;
	locale?: string;
}

interface State {
	n: string;
	c?: string;
	t?: string;
}

const isJsonClient = (req: Request) => (req.headers.get("accept") ?? "").includes("application/json");

function respond(req: Request, status: number, body: { ok: boolean; redirect?: string; error?: string; reason?: string }, cookies: string[] = [], accountPath = "/account") {
	const headers = new Headers({ "cache-control": "no-store" });
	for (const c of cookies) headers.append("set-cookie", c);
	if (isJsonClient(req)) {
		headers.set("content-type", "application/json; charset=utf-8");
		return new Response(JSON.stringify(body), { status, headers });
	}
	// Google's form POST (redirect mode) lands here: always answer with a page the buyer can use.
	headers.set("location", body.redirect ?? `${accountPath}?signin=failed&reason=${encodeURIComponent(body.reason ?? "other")}`);
	return new Response(null, { status: 303, headers });
}

const encodeState = (s: State) =>
	btoa(JSON.stringify(s))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
function decodeState(v: string | null): State | null {
	if (!v) return null;
	try {
		const s = JSON.parse(atob(v.replace(/-/g, "+").replace(/_/g, "/"))) as State;
		return typeof s?.n === "string" && s.n.length >= 16 ? s : null;
	} catch {
		return null;
	}
}

/** SameSite=None so the cookie also rides on Google's cross-site form POST in redirect mode; httpOnly, host-only. */
const stateCookie = (s: State) => `${STATE_COOKIE}=${encodeState(s)}; Path=/; Max-Age=${STATE_MAX_AGE}; HttpOnly; Secure; SameSite=None`;
const clearStateCookie = () => `${STATE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None`;
const clearCsrfCookie = () => "g_csrf_token=; Path=/; Max-Age=0; Secure; SameSite=None";

const fail = (reason: string, locale?: string) => t(locale, (["csrf", "origin", "state", "nonce", "email", "jwks"].includes(reason) ? `signin.fail.${reason}` : "signin.fail.token") as "signin.fail.token");

/** POST start: a fresh nonce for Google Identity Services, optionally remembering the order to save. */
export async function startGoogle(req: Request, opts: { locale?: string } = {}): Promise<Response> {
	if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
	if (!originAllowed(req)) return respond(req, 403, { ok: false, error: fail("origin", opts.locale), reason: "origin" });
	let body: { order?: string; t?: string } = {};
	try {
		body = (await req.json()) as typeof body;
	} catch {
		/* no order to save */
	}
	const state: State = { n: newToken(24) };
	if (body.order && body.t && /^[A-Z0-9]{1,8}-[0-9A-Z-]{4,24}$/i.test(body.order) && /^[a-z0-9]{8,64}$/.test(body.t)) {
		state.c = body.order.toUpperCase();
		state.t = body.t;
	}
	const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	headers.append("set-cookie", stateCookie(state));
	return new Response(JSON.stringify({ nonce: state.n }), { status: 200, headers });
}

/** POST callback: CSRF double submit, nonce, ID token, then account, order linking and a session. */
export async function googleCallback(deps: AuthDeps, req: Request): Promise<Response> {
	if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
	const path = deps.accountPath ?? "/account";
	const no = (status: number, reason: string) => respond(req, status, { ok: false, error: fail(reason, deps.locale), reason }, [clearStateCookie(), clearCsrfCookie()], path);
	if (!deps.clientId) return no(503, "token");
	if (!originAllowed(req, [GOOGLE_ORIGIN])) return no(403, "origin");

	const cookies = req.headers.get("cookie");
	let form: FormData;
	try {
		form = await req.formData();
	} catch {
		return no(400, "token");
	}
	const credential = String(form.get("credential") ?? "");
	const bodyCsrf = String(form.get("g_csrf_token") ?? "");
	const cookieCsrf = readCookie(cookies, "g_csrf_token") ?? "";
	if (!bodyCsrf || !cookieCsrf || bodyCsrf !== cookieCsrf) return no(403, "csrf");

	const state = decodeState(readCookie(cookies, STATE_COOKIE));
	if (!state) return no(400, "state");

	const now = deps.now?.() ?? new Date();
	let claims;
	try {
		claims = await verifyGoogleIdToken(credential, { clientId: deps.clientId, nonce: state.n, jwks: deps.jwks, now: now.getTime() });
	} catch (err) {
		const reason = err instanceof GoogleTokenError ? (["nonce", "email", "jwks"].includes(err.reason) ? err.reason : "token") : "token";
		if (!(err instanceof GoogleTokenError)) console.error("google sign-in failed", (err as Error).message);
		return no(reason === "jwks" ? 502 : 401, reason);
	}

	const iso = now.toISOString();
	const result = await signInWithGoogle(deps.db, claims, { now: iso, claim: state.c && state.t ? { code: state.c, token: state.t } : null });
	// A new token on every sign-in (no session fixation); any session this browser had is ended.
	await endSession(deps.db, readCookie(cookies, SESSION_COOKIE));
	const token = await createSession(deps.db, result.account.id, iso);
	const params = new URLSearchParams({ signin: "1" });
	if (result.claim === "other_account") params.set("saved", "other");
	return respond(req, 200, { ok: true, redirect: `${path}?${params}` }, [sessionCookie(token), sessionHintCookie(), clearStateCookie(), clearCsrfCookie()], path);
}

/** POST logout: ends this browser's session. */
export async function logout(deps: Pick<AuthDeps, "db" | "accountPath" | "locale">, req: Request): Promise<Response> {
	if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
	const path = deps.accountPath ?? "/account";
	if (!originAllowed(req)) return respond(req, 403, { ok: false, error: fail("origin", deps.locale), reason: "origin" }, [], path);
	await endSession(deps.db, readCookie(req.headers.get("cookie"), SESSION_COOKIE));
	return respond(req, 200, { ok: true, redirect: `${path}?signout=1` }, clearSessionCookies(), path);
}
