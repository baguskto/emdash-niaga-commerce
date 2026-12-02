/**
 * The storefront API, /api/niaga/<path>. JSON in, JSON out; the theme (any Astro pages) calls it from islands, or
 * imports emdash-niaga-commerce/server directly in its pages. Cookies: the cart id (httpOnly) and, when Google sign-in
 * is on, the account session. Form posts from other sites are refused (blockCrossSiteForm); JSON cannot be sent
 * cross-site without a CORS preflight, which this API never allows.
 *
 *   GET  catalog?q=&category=&sort=&limit=      products and categories
 *   GET  products/<slug>                         product page data and JSON-LD
 *   GET  cart | POST cart {action, ...}          the cart (add, set, remove, voucher, clear)
 *   GET  areas?q=                                carrier area search
 *   POST rates {areaId?, postalCode?}            shipping rates for the cart
 *   POST checkout {...}                          place the order, returns the payment URL
 *   GET  orders/<code>?t=<token>                 the buyer's order page
 *   GET  vouchers/<code>                         voucher landing (first open starts its validity)
 *   POST auth/google/start | auth/google/callback | auth/logout
 *   GET  account | DELETE account | POST account/addresses | POST account/claim
 */
import type { APIRoute } from "astro";
import { isProviderError } from "emdash-niaga-commerce-contracts";
import {
	accountOrders,
	checkoutPrefill,
	claimOrderByLink,
	deleteAccount,
	listAddresses,
	readSession,
	removeAddress,
	SESSION_COOKIE,
	sessionCookie,
	syncAddresses,
	updateAddress,
} from "../server/accounts.js";
import { googleCallback, logout, startGoogle } from "../server/auth.js";
import { addCartItem, CART_COOKIE, CART_DAYS, cartLines, cartView, clearCart, ensureCart, setCartItem, setCartVoucher } from "../server/cart.js";
import { listCategories, listProducts, SORTS, type Sort } from "../server/catalog.js";
import { placeOrder, priceCart, quoteRates } from "../server/checkout.js";
import { googleJwks } from "../server/google.js";
import { blockCrossSiteForm, cookie, json, readCookie, verifyTurnstile } from "../server/http.js";
import { etaText, formatMoney, isNiagaError } from "../server/i18n.js";
import { orderView, productJsonLd, productPage } from "../server/storefront.js";
import { activateVoucher, checkVoucher, voucherMessage } from "../server/vouchers.js";
import { commerce, defer, hostOptions, workerEnv, type Commerce } from "../runtime/host.js";

export const prerender = false;

const CALLBACK = "auth/google/callback";
let jwks: ReturnType<typeof googleJwks> | null = null;

const localeOf = (c: Commerce, url: URL) => {
	const lang = url.searchParams.get("lang");
	return lang && c.settings.locale.locales.some((l) => l.split("-")[0] === lang.split("-")[0]) ? lang : c.settings.locale.defaultLocale;
};

async function body(request: Request): Promise<Record<string, unknown>> {
	try {
		const b = await request.json();
		return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

async function session(c: Commerce, request: Request, headers: Headers) {
	const s = await readSession(c.db, readCookie(request.headers.get("cookie"), SESSION_COOKIE));
	if (s?.rotated) headers.append("set-cookie", sessionCookie(s.rotated));
	return s;
}

async function cartId(c: Commerce, request: Request, headers: Headers, accountId?: number | null) {
	const current = readCookie(request.headers.get("cookie"), CART_COOKIE);
	const id = await ensureCart(c.db, current, { currency: c.settings.locale.currency, accountId: accountId ?? null });
	if (id !== current) headers.append("set-cookie", cookie(CART_COOKIE, id, { maxAge: CART_DAYS * 86_400, secure: new URL(request.url).protocol === "https:" }));
	return id;
}

async function handle(path: string, request: Request, url: URL): Promise<Response> {
	const c = await commerce();
	const locale = localeOf(c, url);
	const headers = new Headers();
	const method = request.method;
	const ok = (data: unknown, status = 200) => json(data, status, headers);
	const parts = path.split("/").filter(Boolean);

	if (blockCrossSiteForm(request, url, [`${url.pathname.slice(0, url.pathname.length - path.length)}${CALLBACK}`])) return ok({ error: "forbidden" }, 403);

	// ---------- Catalogue ----------
	if (parts[0] === "catalog" && method === "GET") {
		const sort = (SORTS as readonly string[]).includes(url.searchParams.get("sort") ?? "") ? (url.searchParams.get("sort") as Sort) : undefined;
		const products = await listProducts(c.db, {
			...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
			...(url.searchParams.get("category") ? { categorySlug: url.searchParams.get("category")! } : {}),
			...(sort ? { sort } : {}),
			limit: Number(url.searchParams.get("limit")) || 60,
			offset: Number(url.searchParams.get("offset")) || 0,
		});
		return ok({
			products: products.map((p) => ({ ...p, display: { price: formatMoney(p.min_price, p.currency, locale), compareAt: p.min_compare ? formatMoney(p.min_compare, p.currency, locale) : null } })),
			categories: await listCategories(c.db),
		});
	}
	if (parts[0] === "products" && parts[1] && method === "GET") {
		const page = await productPage(c.db, decodeURIComponent(parts[1]), c.settings, { locale });
		if (!page) return ok({ error: "not_found" }, 404);
		return ok({ ...page, jsonLd: productJsonLd(page, c.settings, `${c.settings.siteUrl}${url.searchParams.get("path") ?? `/products/${page.product.slug}`}`) });
	}

	// ---------- Cart ----------
	if (parts[0] === "cart") {
		const s = await session(c, request, headers);
		const id = await cartId(c, request, headers, s?.account.id);
		if (method === "POST") {
			const b = await body(request);
			const max = c.settings.maxQtyPerLine;
			const action = String(b.action ?? "add");
			if (action === "add") await addCartItem(c.db, id, Number(b.variantId), Number(b.qty ?? 1), { max });
			else if (action === "set") await setCartItem(c.db, id, Number(b.variantId), Number(b.qty ?? 0), { max });
			else if (action === "remove") await setCartItem(c.db, id, Number(b.variantId), 0, { max });
			else if (action === "voucher") await setCartVoucher(c.db, id, b.code ? String(b.code) : null);
			else if (action === "clear") await clearCart(c.db, id);
			else return ok({ error: "unknown_action" }, 400);
		} else if (method !== "GET") return ok({ error: "method" }, 405);
		return ok(await cartView(c.db, id, c.settings, { locale }));
	}

	// ---------- Shipping ----------
	if (parts[0] === "areas" && method === "GET") {
		const q = (url.searchParams.get("q") ?? "").trim();
		const ship = await c.shipping();
		if (!ship?.provider.searchAreas || q.length < 3) return ok({ areas: [] });
		return ok({ areas: await ship.provider.searchAreas(ship.rt, q.slice(0, 80), c.settings.locale.country) });
	}
	if (parts[0] === "rates" && method === "POST") {
		const b = await body(request);
		const s = await session(c, request, headers);
		const id = await cartId(c, request, headers, s?.account.id);
		const ship = await c.shipping();
		if (!ship) return ok({ error: "no_shipping_provider" }, 503);
		const cart = await priceCart(c.db, await cartLines(c.db, id), { maxQty: c.settings.maxQtyPerLine, currency: c.settings.locale.currency });
		const rates = await quoteRates(c.db, ship, c.settings, cart, { areaId: b.areaId ? String(b.areaId) : null, postalCode: b.postalCode ? String(b.postalCode) : null });
		return ok({ rates: rates.map((r) => ({ ...r, display: { price: formatMoney(r.price.amount, r.price.currency, locale), eta: r.eta ? etaText(r.eta, locale) : null } })) });
	}

	// ---------- Checkout ----------
	if (parts[0] === "checkout" && method === "POST") {
		const b = await body(request);
		const secretName = hostOptions().env?.turnstileSecret ?? "TURNSTILE_SECRET";
		const turnstile = await verifyTurnstile(workerEnv()[secretName] as string | undefined, b.turnstileToken ? String(b.turnstileToken) : null, request.headers.get("cf-connecting-ip"));
		if (!turnstile.ok) return ok({ error: { code: "turnstile" } }, 400);
		const s = await session(c, request, headers);
		const id = await cartId(c, request, headers, s?.account.id);
		const [payment, shipping] = await Promise.all([c.payment(), c.shipping()]);
		if (!payment || !shipping) return ok({ error: { code: "not_configured" } }, 503);
		try {
			const cart = await cartView(c.db, id, c.settings, { locale });
			const r = await placeOrder(
				{ db: c.db, payment, shipping, settings: c.settings, accountId: s?.account.id ?? null },
				{
					lines: cart.lines.map((l) => ({ variantId: l.variant_id, qty: l.qty })),
					name: String(b.name ?? ""),
					phone: String(b.phone ?? ""),
					email: b.email ? String(b.email) : null,
					address: (b.address ?? {}) as never,
					courier: (b.courier ?? {}) as never,
					voucherCode: b.voucherCode ? String(b.voucherCode) : cart.voucher?.code ?? null,
					note: b.note ? String(b.note) : null,
					source: b.source ? String(b.source).slice(0, 40) : null,
					locale,
				},
			);
			await clearCart(c.db, id);
			if (s) await syncAddresses(c.db, s.account.id);
			defer(() => c.dispatch());
			return ok({ code: r.code, token: r.token, paymentUrl: r.paymentUrl, totals: r.totals });
		} catch (err) {
			if (isNiagaError(err)) return ok({ error: err.toJSON(locale) }, err.status);
			throw err;
		}
	}

	// ---------- The buyer's order ----------
	if (parts[0] === "orders" && parts[1] && method === "GET") {
		const code = decodeURIComponent(parts[1]);
		const o = await c.db.prepare("SELECT payment_provider FROM niaga_orders WHERE code = ?").bind(code.toUpperCase()).first<{ payment_provider: string | null }>();
		const view = await orderView(c.db, c.settings, code, url.searchParams.get("t") ?? "", { locale, payment: o?.payment_provider ? await c.payment(o.payment_provider) : null });
		if (!view) return ok({ error: "not_found" }, 404);
		defer(() => c.dispatch());
		return ok(view);
	}

	// ---------- Vouchers ----------
	if (parts[0] === "vouchers" && parts[1] && method === "GET") {
		const found = await activateVoucher(c.db, decodeURIComponent(parts[1]));
		if (!found) return ok({ error: "not_found" }, 404);
		const r = await checkVoucher(c.db, found.voucher.code, { subtotal: Number.MAX_SAFE_INTEGER, shippingFee: 0, lines: [] }, null);
		return ok({ code: found.voucher.code, status: found.voucher.status, expiresAt: found.voucher.expires_at, valid: r.result.ok, message: voucherMessage(r.result, found.batch, locale, found.batch.currency) });
	}

	// ---------- Accounts (Google sign-in, optional) ----------
	const accountPath = c.settings.paths.account;
	if (parts[0] === "auth") {
		const clientId = c.settings.accounts.googleClientId;
		if (!clientId) return ok({ error: "accounts_off" }, 404);
		if (parts[1] === "google" && parts[2] === "start") return startGoogle(request, { locale });
		if (parts[1] === "google" && parts[2] === "callback") return googleCallback({ db: c.db, clientId, jwks: (jwks ??= googleJwks()), accountPath, locale }, request);
		if (parts[1] === "logout") return logout({ db: c.db, accountPath, locale }, request);
	}
	if (parts[0] === "account") {
		const s = await session(c, request, headers);
		if (!s) return ok({ signedIn: false, googleClientId: c.settings.accounts.googleClientId }, 200);
		if (!parts[1] && method === "GET") {
			return ok({ signedIn: true, account: s.account, orders: await accountOrders(c.db, s.account.id), addresses: await listAddresses(c.db, s.account.id), prefill: await checkoutPrefill(c.db, s.account) });
		}
		if (!parts[1] && method === "DELETE") {
			const r = await deleteAccount(c.db, s.account.id);
			headers.append("set-cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
			return ok(r);
		}
		if (parts[1] === "addresses" && method === "POST") {
			const b = await body(request);
			try {
				if (b.action === "remove") await removeAddress(c.db, s.account.id, Number(b.id));
				else await updateAddress(c.db, s.account.id, Number(b.id), b as never, undefined, c.settings.locale.country);
			} catch (err) {
				if (isNiagaError(err)) return ok({ error: err.toJSON(locale) }, 400);
				throw err;
			}
			return ok({ addresses: await listAddresses(c.db, s.account.id) });
		}
		if (parts[1] === "claim" && method === "POST") {
			const b = await body(request);
			return ok({ result: await claimOrderByLink(c.db, s.account.id, String(b.code ?? ""), String(b.t ?? "")) });
		}
	}
	return ok({ error: "not_found" }, 404);
}

export const ALL: APIRoute = async ({ params, request, url }) => {
	try {
		return await handle(String(params.path ?? ""), request, url);
	} catch (err) {
		// A gateway or carrier refusal (bad postal code, service down) is an answer the buyer can act on, not a crash.
		if (isProviderError(err)) {
			console.warn("[niaga] provider refused", err.provider, err.code, err.message);
			return json({ error: { code: "provider", provider: err.provider, reason: err.code, retryable: err.options.retryable ?? false, message: err.message.slice(0, 200) } }, 502);
		}
		console.error("[niaga] storefront API error", err);
		return json({ error: { code: "internal" } }, 500);
	}
};
