/**
 * Verifies a Google Identity Services ID token (the "credential" from Sign in with Google or One Tap) with WebCrypto:
 * RS256 signature against Google's published keys, then iss, aud, exp, iat, nonce and email_verified. No client secret is
 * involved: the ID-token flow only needs the public client ID. Runtime-free so tests can feed their own keys. Ported
 * unchanged from FaRaQueen lib/google.ts.
 */

export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const SKEW_S = 60;

export interface GoogleClaims {
	sub: string;
	email: string;
	name: string | null;
}

export type Jwk = JsonWebKey & { kid?: string };

/** Source of signing keys. `refresh` asks for a fresh copy (a key Google rotated in since the last fetch). */
export type JwksSource = (refresh: boolean) => Promise<Jwk[]>;

export type GoogleTokenFailure = "malformed" | "alg" | "key" | "signature" | "iss" | "aud" | "expired" | "iat" | "nonce" | "email" | "jwks";

export class GoogleTokenError extends Error {
	constructor(
		public reason: GoogleTokenFailure,
		message: string,
	) {
		super(message);
		this.name = "GoogleTokenError";
	}
}

const b64urlBytes = (s: string) => {
	const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
};
const b64urlJson = (s: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

/**
 * Google's keys, cached per isolate for as long as Google's Cache-Control allows (about 6 hours), refetched at most once
 * a minute when a token names a key we do not have yet.
 */
export function googleJwks(fetcher: (url: string) => Promise<Response> = (url) => fetch(url), url = GOOGLE_JWKS_URL): JwksSource {
	let keys: Jwk[] = [];
	let until = 0;
	let lastFetch = 0;
	return async (refresh) => {
		const now = Date.now();
		if (keys.length && now < until && !(refresh && now - lastFetch > 60_000)) return keys;
		lastFetch = now;
		const res = await fetcher(url);
		if (!res.ok) throw new GoogleTokenError("jwks", `Google keys unavailable (${res.status})`);
		const body = (await res.json()) as { keys?: Jwk[] };
		keys = Array.isArray(body.keys) ? body.keys : [];
		const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 3600);
		until = now + Math.min(Math.max(maxAge, 300), 86_400) * 1000;
		return keys;
	};
}

/** Throws GoogleTokenError on anything that is not a fresh, signed token for this client with a verified email. */
export async function verifyGoogleIdToken(token: string, opts: { clientId: string; nonce: string; jwks: JwksSource; now?: number }): Promise<GoogleClaims> {
	const parts = String(token ?? "").split(".");
	if (parts.length !== 3 || parts.some((p) => !p)) throw new GoogleTokenError("malformed", "Not a JWT");
	let header: { alg?: string; kid?: string; typ?: string };
	let payload: Record<string, unknown>;
	try {
		header = b64urlJson(parts[0]!);
		payload = b64urlJson(parts[1]!);
	} catch {
		throw new GoogleTokenError("malformed", "Undecodable JWT");
	}
	// Only RS256: never let the token pick "none" or an HMAC algorithm.
	if (header.alg !== "RS256" || !header.kid) throw new GoogleTokenError("alg", `Unexpected alg ${header.alg}`);

	let jwk = (await opts.jwks(false)).find((k) => k.kid === header.kid);
	if (!jwk) jwk = (await opts.jwks(true)).find((k) => k.kid === header.kid);
	if (!jwk || jwk.kty !== "RSA") throw new GoogleTokenError("key", "Unknown signing key");
	const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
	const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
	if (!ok) throw new GoogleTokenError("signature", "Bad signature");

	const now = Math.floor((opts.now ?? Date.now()) / 1000);
	if (!ISSUERS.has(String(payload.iss))) throw new GoogleTokenError("iss", "Wrong issuer");
	const aud = payload.aud;
	if (!opts.clientId || !(aud === opts.clientId || (Array.isArray(aud) && aud.length === 1 && aud[0] === opts.clientId))) throw new GoogleTokenError("aud", "Wrong audience");
	if (typeof payload.exp !== "number" || payload.exp + SKEW_S < now) throw new GoogleTokenError("expired", "Token expired");
	if (typeof payload.iat === "number" && payload.iat - SKEW_S > now) throw new GoogleTokenError("iat", "Token from the future");
	if (!opts.nonce || payload.nonce !== opts.nonce) throw new GoogleTokenError("nonce", "Nonce mismatch");
	if (typeof payload.sub !== "string" || !payload.sub) throw new GoogleTokenError("malformed", "No subject");
	// Only a verified address may pull guest orders into the account.
	const verified = payload.email_verified === true || payload.email_verified === "true";
	if (typeof payload.email !== "string" || !payload.email.includes("@") || !verified) throw new GoogleTokenError("email", "Email not verified");

	return { sub: payload.sub, email: payload.email.trim().toLowerCase(), name: typeof payload.name === "string" ? payload.name.trim().slice(0, 120) || null : null };
}
