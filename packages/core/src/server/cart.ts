/**
 * Server-side carts behind a cookie, re-priced from the database on every read. The storefront API (injected Astro
 * routes) owns the cookie; the theme only renders what cartView returns.
 */
import { all, first, run, stmt, type Db } from "./db.js";
import { formatMoney } from "./i18n.js";
import { priceCart, problemText, type PricedCart } from "./checkout.js";
import { freeShippingProgress, memberPrice } from "./program.js";
import type { StoreSettings } from "./settings.js";
import { addMinutes, nowIso } from "./time.js";
import { randomToken } from "./util.js";
import { checkVoucher, getMemberOffer, normalizeCode, voucherMessage } from "./vouchers.js";

export const CART_COOKIE = "niaga_cart";
export const CART_DAYS = 30;

const validId = (id: string | null | undefined): id is string => !!id && /^[a-z0-9]{24,40}$/.test(id);

/** The cart behind a cookie id, created when missing or unknown. Returns its id (unchanged when it existed). */
export async function ensureCart(db: Db, id: string | null | undefined, opts: { currency: string; accountId?: number | null; now?: string }): Promise<string> {
	const now = opts.now ?? nowIso();
	if (validId(id) && (await first(db, "SELECT 1 FROM niaga_carts WHERE id = ?", id))) return id;
	const fresh = randomToken(32);
	await run(db, "INSERT INTO niaga_carts (id, account_id, currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", fresh, opts.accountId ?? null, opts.currency, now, now);
	return fresh;
}

export const cartLines = (db: Db, cartId: string) => all<{ variantId: number; qty: number }>(db, "SELECT variant_id AS variantId, qty FROM niaga_cart_items WHERE cart_id = ? ORDER BY added_at, variant_id", cartId);

/** Sets the quantity of a line (0 removes it), capped at the store's per-line maximum. */
export async function setCartItem(db: Db, cartId: string, variantId: number, qty: number, opts: { max: number; now?: string }) {
	const now = opts.now ?? nowIso();
	const q = Math.min(opts.max, Math.max(0, Math.floor(qty)));
	if (!Number.isInteger(variantId) || variantId <= 0) return;
	if (q === 0) await run(db, "DELETE FROM niaga_cart_items WHERE cart_id = ? AND variant_id = ?", cartId, variantId);
	else
		await db.batch([
			stmt(
				db,
				`INSERT INTO niaga_cart_items (cart_id, variant_id, qty, added_at) SELECT ?, id, ?, ? FROM niaga_variants WHERE id = ?
				 ON CONFLICT(cart_id, variant_id) DO UPDATE SET qty = excluded.qty`,
				cartId,
				q,
				now,
				variantId,
			),
		]);
	await run(db, "UPDATE niaga_carts SET updated_at = ? WHERE id = ?", now, cartId);
}

export async function addCartItem(db: Db, cartId: string, variantId: number, qty: number, opts: { max: number; now?: string }) {
	const cur = await first<{ qty: number }>(db, "SELECT qty FROM niaga_cart_items WHERE cart_id = ? AND variant_id = ?", cartId, variantId);
	await setCartItem(db, cartId, variantId, (cur?.qty ?? 0) + Math.max(1, Math.floor(qty)), opts);
}

export async function setCartVoucher(db: Db, cartId: string, code: string | null, now = nowIso()) {
	await run(db, "UPDATE niaga_carts SET voucher_code = ?, updated_at = ? WHERE id = ?", code ? normalizeCode(code) || null : null, now, cartId);
}

export async function clearCart(db: Db, cartId: string) {
	await db.batch([stmt(db, "DELETE FROM niaga_cart_items WHERE cart_id = ?", cartId), stmt(db, "UPDATE niaga_carts SET voucher_code = NULL WHERE id = ?", cartId)]);
}

/** Cron: carts untouched for CART_DAYS go. */
export const purgeOldCarts = (db: Db, now = nowIso()) => run(db, "DELETE FROM niaga_carts WHERE updated_at < ?", addMinutes(now, -CART_DAYS * 24 * 60));

export interface CartView {
	id: string;
	currency: string;
	count: number;
	lines: (PricedCart["lines"][number] & { problemText?: string; memberPrice?: number | null })[];
	subtotal: number;
	weight: number;
	problems: string[];
	voucher: { code: string; ok: boolean; message: string; discount: number; shippingDiscount: number } | null;
	freeShipping: ReturnType<typeof freeShippingProgress>;
	memberOffer: Awaited<ReturnType<typeof getMemberOffer>>;
	totals: { subtotal: number; discount: number; display: { subtotal: string; discount: string } };
}

/** What the cart page shows: priced lines, problems, the voucher preview, free-shipping progress and the member offer. */
export async function cartView(db: Db, cartId: string, settings: StoreSettings, opts: { locale?: string; phone?: string | null; now?: string } = {}): Promise<CartView> {
	const now = opts.now ?? nowIso();
	const locale = opts.locale ?? settings.locale.defaultLocale;
	const currency = settings.locale.currency;
	const cart = await first<{ voucher_code: string | null }>(db, "SELECT voucher_code FROM niaga_carts WHERE id = ?", cartId);
	const priced = await priceCart(db, await cartLines(db, cartId), { maxQty: settings.maxQtyPerLine, currency });
	const offer = await getMemberOffer(db, settings.programme.memberChannel, now);
	let voucher: CartView["voucher"] = null;
	let discount = 0;
	if (cart?.voucher_code) {
		const { found, result } = await checkVoucher(db, cart.voucher_code, { subtotal: priced.subtotal, shippingFee: 0, lines: priced.lines }, opts.phone ?? null, now);
		voucher = {
			code: cart.voucher_code,
			ok: result.ok,
			message: voucherMessage(result, found?.batch ?? null, locale, currency),
			discount: result.ok ? result.discount : 0,
			shippingDiscount: result.ok ? result.shippingDiscount : 0,
		};
		discount = voucher.discount;
	}
	return {
		id: cartId,
		currency,
		count: priced.lines.reduce((n, l) => n + l.qty, 0),
		lines: priced.lines.map((l) => ({
			...l,
			...(l.problem ? { problemText: problemText(l.problem, locale) } : {}),
			memberPrice: memberPrice(offer, l.unit_price, l.category_id)?.price ?? null,
		})),
		subtotal: priced.subtotal,
		weight: priced.weight,
		problems: priced.problems.map((p) => problemText(p, locale)),
		voucher,
		freeShipping: freeShippingProgress(priced.subtotal - discount, settings.programme.freeShipping),
		memberOffer: offer,
		totals: { subtotal: priced.subtotal, discount, display: { subtotal: formatMoney(priced.subtotal, currency, locale), discount: formatMoney(discount, currency, locale) } },
	};
}
