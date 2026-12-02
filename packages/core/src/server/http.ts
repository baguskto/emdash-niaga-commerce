/** HTTP helpers for the storefront API and webhook routes core injects into the Astro site. */

/** Same-origin requests only, plus listed origins (Google's form POST in redirect mode). Older browsers omit Origin on same-origin posts. */
export function originAllowed(req: Request, extra: string[] = []) {
	const origin = req.headers.get("origin");
	if (origin == null) return true;
	return origin === new URL(req.url).origin || extra.includes(origin);
}

const FORM_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"];

/**
 * CSRF for every cookie-authenticated form post, the rule Astro's security.checkOrigin uses (Sec-Fetch-Site, else Origin).
 * JSON cannot be sent cross-site without a CORS preflight, which the storefront API never allows. `exempt` paths (the
 * Google sign-in callback) check their own double-submit token instead.
 */
export function blockCrossSiteForm(req: Request, url: URL, exempt: string[] = []): boolean {
	if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return false;
	if (exempt.includes(url.pathname)) return false;
	const type = (req.headers.get("content-type") ?? "").toLowerCase();
	if (type && !FORM_TYPES.some((x) => type.includes(x))) return false;
	const site = req.headers.get("sec-fetch-site");
	if (site) return site !== "same-origin" && site !== "none";
	const origin = req.headers.get("origin");
	return !!origin && origin !== url.origin;
}

export function readCookie(header: string | null | undefined, name: string): string | null {
	if (!header) return null;
	for (const part of header.split(";")) {
		const i = part.indexOf("=");
		if (i > 0 && part.slice(0, i).trim() === name) {
			try {
				return decodeURIComponent(part.slice(i + 1).trim());
			} catch {
				return null;
			}
		}
	}
	return null;
}

export const cookie = (name: string, value: string, opts: { maxAge: number; httpOnly?: boolean; sameSite?: "Lax" | "Strict" | "None"; secure?: boolean }) =>
	`${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${opts.maxAge}${opts.httpOnly === false ? "" : "; HttpOnly"}${opts.secure === false ? "" : "; Secure"}; SameSite=${opts.sameSite ?? "Lax"}`;

export function json(body: unknown, status = 200, headers: Record<string, string> | Headers = {}): Response {
	const h = new Headers(headers);
	h.set("content-type", "application/json; charset=utf-8");
	if (!h.has("cache-control")) h.set("cache-control", "no-store");
	return new Response(JSON.stringify(body), { status, headers: h });
}

/** Server-side Turnstile check. Without a secret configured (local dev) it passes, and says so. */
export async function verifyTurnstile(secret: string | undefined, token: string | null | undefined, ip?: string | null, fetcher: typeof fetch = fetch) {
	if (!secret) return { ok: true, skipped: true };
	if (!token) return { ok: false };
	const body = new FormData();
	body.append("secret", secret);
	body.append("response", token);
	if (ip) body.append("remoteip", ip);
	try {
		const res = await fetcher("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
		const out = (await res.json()) as { success?: boolean };
		return { ok: !!out.success };
	} catch {
		return { ok: false };
	}
}
