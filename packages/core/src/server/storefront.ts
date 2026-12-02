/**
 * What the storefront theme renders: product pages and the buyer's order page. Buyer-safe by construction: the order
 * page needs the order's secret token, shows the phone masked and never shows admin notes, costs or fees.
 */
import { constantTimeEqual, type PaymentProvider } from "emdash-niaga-commerce-contracts";
import { all, first, type Db } from "./db.js";
import { getMedia, getOptions, getProduct, getVariants } from "./catalog.js";
import { etaText, formatMoney, t } from "./i18n.js";
import { getOrderByCode, getOrderItems, orderStatusLabel, parseAddress, paymentStatusLabel, reconcilePayment, shippingStatusLabel } from "./orders.js";
import { arrivalWindow, memberPrice } from "./program.js";
import type { Bound } from "./providers.js";
import type { StoreSettings } from "./settings.js";
import { nowIso } from "./time.js";
import { trackingLabel } from "./fulfillment.js";
import { maskPhone } from "./util.js";
import { getMemberOffer } from "./vouchers.js";

/** Product page data: the product, its option axes, sellable variants with what is left, media, and the member price. */
export async function productPage(db: Db, slug: string, settings: StoreSettings, opts: { locale?: string; now?: string } = {}) {
	const locale = opts.locale ?? settings.locale.defaultLocale;
	const product = await getProduct(db, slug, { locale });
	if (!product) return null;
	const [variants, media, options, offer] = await Promise.all([getVariants(db, product.id), getMedia(db, product.id), getOptions(db, product.id), getMemberOffer(db, settings.programme.memberChannel, opts.now ?? nowIso())]);
	const sellable = variants.map((v) => {
		const price = v.price ?? product.base_price;
		return {
			id: v.id,
			sku: v.sku,
			options: [v.option1, v.option2, v.option3].filter((x): x is string => x != null),
			price,
			compareAt: v.compare_at_price ?? product.compare_at_price,
			available: Math.max(0, v.stock - v.reserved),
			mediaId: v.media_id,
			memberPrice: memberPrice(offer, price, product.category_id)?.price ?? null,
			display: { price: formatMoney(price, product.currency, locale) },
		};
	});
	return { product, variants: sellable, media, options, memberOffer: offer };
}

/** schema.org Product JSON-LD for a product page (escape it with jsonLd() before inlining). */
export function productJsonLd(page: NonNullable<Awaited<ReturnType<typeof productPage>>>, settings: StoreSettings, url: string) {
	const p = page.product;
	const inStock = page.variants.some((v) => v.available > 0);
	return {
		"@context": "https://schema.org",
		"@type": "Product",
		name: p.name,
		...(p.description && !p.description.trim().startsWith("[") ? { description: p.description.slice(0, 5000) } : {}),
		...(page.media.find((m) => m.kind === "image" && m.url) ? { image: page.media.filter((m) => m.kind === "image" && m.url).map((m) => new URL(m.url!, settings.siteUrl).toString()) } : {}),
		sku: page.variants[0]?.sku,
		offers: {
			"@type": "AggregateOffer",
			priceCurrency: p.currency,
			lowPrice: Math.min(...page.variants.map((v) => v.price)),
			highPrice: Math.max(...page.variants.map((v) => v.price)),
			offerCount: page.variants.length,
			availability: inStock ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
			url,
		},
	};
}

const BUYER_EVENTS = ["created", "paid", "packing", "shipment", "tracking", "handover", "completed", "expired", "cancelled"];

/**
 * The buyer's order page. Null unless the token matches (constant time). A pending order is re-checked with the payment
 * provider at most once a minute, so a buyer who comes back from the payment page sees "Paid" even if the webhook is
 * late.
 */
export async function orderView(db: Db, settings: StoreSettings, code: string, token: string, opts: { locale?: string; now?: string; payment?: Bound<PaymentProvider> | null } = {}) {
	const now = opts.now ?? nowIso();
	let o = await getOrderByCode(db, code);
	if (!o || !token || !constantTimeEqual(String(token), o.access_token)) return null;
	const locale = opts.locale ?? o.locale ?? settings.locale.defaultLocale;
	if (opts.payment && o.status === "pending_payment" && o.payment_status === "unpaid") {
		const p = await first<{ last_checked_at: string | null }>(db, "SELECT last_checked_at FROM niaga_payments WHERE order_id = ? ORDER BY id DESC LIMIT 1", o.id);
		if (!p?.last_checked_at || Date.parse(now) - Date.parse(p.last_checked_at) > 60_000) {
			await reconcilePayment(db, opts.payment, o.id, { settings, now, actor: "buyer" }).catch(() => null);
			o = (await getOrderByCode(db, code))!;
		}
	}
	const items = await getOrderItems(db, o.id);
	const a = parseAddress(o);
	const money = (n: number) => formatMoney(n, o!.currency, locale);
	const payment = await first<{ link: string | null; status: string; method: string | null; expires_at: string | null }>(db, "SELECT link, status, method, expires_at FROM niaga_payments WHERE order_id = ? ORDER BY id DESC LIMIT 1", o.id);
	const shipments = await all<{ id: number; kind: string; waybill: string | null; tracking_url: string | null; status: string; courier_code: string | null }>(
		db,
		"SELECT id, kind, waybill, tracking_url, status, courier_code FROM niaga_shipments WHERE order_id = ? AND kind != 'return' AND status NOT IN ('booking', 'needs_check') ORDER BY id",
		o.id,
	);
	const tracking = await all<{ shipment_id: number; status: string; note: string | null; happened_at: string }>(
		db,
		`SELECT t.shipment_id, t.status, t.note, t.happened_at FROM niaga_tracking_events t JOIN niaga_shipments s ON s.id = t.shipment_id
		 WHERE s.order_id = ? ORDER BY t.happened_at`,
		o.id,
	);
	const timeline = await all<{ type: string; message: string | null; key: string | null; params: string | null; created_at: string }>(
		db,
		`SELECT type, message, key, params, created_at FROM niaga_order_events WHERE order_id = ? AND type IN (${BUYER_EVENTS.map(() => "?").join(",")}) ORDER BY created_at, id`,
		o.id,
		...BUYER_EVENTS,
	);
	const eta = o.courier_eta ? (JSON.parse(o.courier_eta) as { min: number; max: number; unit: "hours" | "days" }) : null;
	return {
		code: o.code,
		status: o.status,
		statusLabel: orderStatusLabel(o.status, locale, "buyer"),
		paymentStatus: o.payment_status,
		paymentStatusLabel: paymentStatusLabel(o.payment_status, locale),
		shippingStatus: o.shipping_status,
		shippingStatusLabel: shippingStatusLabel(o.shipping_status, locale),
		placedAt: o.created_at,
		paidAt: o.paid_at,
		invoiceNo: o.invoice_no,
		pay: o.status === "pending_payment" && payment?.status === "open" && payment.link ? { url: payment.link, expiresAt: o.reservation_expires_at } : null,
		buyer: { name: o.customer_name, phone: maskPhone(o.customer_phone) },
		shipTo: { recipient: a.recipient, phone: maskPhone(a.phone), line1: a.line1, area: a.area_label, postalCode: a.postal_code },
		courier: o.courier_label,
		eta: eta ? etaText(eta, locale) : null,
		arrival: o.status === "delivered" || o.status === "completed" ? null : arrivalWindow(eta, now, { timeZone: settings.locale.timeZone, ...settings.dispatch, ...(o.shipped_at ? { from: o.shipped_at } : {}) }),
		items: items.map((i) => ({ name: i.name, option: i.option_label, qty: i.qty, unitPrice: i.unit_price, lineTotal: i.unit_price * i.qty, imageUrl: i.image_url, display: { lineTotal: money(i.unit_price * i.qty) } })),
		totals: {
			currency: o.currency,
			subtotal: o.subtotal,
			discount: o.discount,
			shipping: o.shipping_fee,
			shippingDiscount: o.shipping_discount,
			total: o.total,
			display: { subtotal: money(o.subtotal), discount: money(o.discount), shipping: money(o.shipping_fee), shippingDiscount: money(o.shipping_discount), total: money(o.total) },
		},
		voucher: o.voucher_code,
		shipments: shipments.map((s) => ({
			waybill: s.waybill,
			trackingUrl: s.tracking_url,
			status: s.status,
			statusLabel: trackingLabel(s.status, locale),
			resend: s.kind === "resend",
			events: tracking.filter((e) => e.shipment_id === s.id).map((e) => ({ status: e.status, label: trackingLabel(e.status, locale), note: e.note, at: e.happened_at })),
		})),
		timeline: timeline.map((e) => ({ type: e.type, text: e.key ? t(locale, e.key as never, e.params ? JSON.parse(e.params) : undefined) : (e.message ?? ""), at: e.created_at })),
	};
}
