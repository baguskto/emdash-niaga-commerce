/**
 * Cart pricing, shipping quotes and order placement. Ported from FaRaQueen lib/checkout.ts: the server re-prices the
 * cart, re-quotes shipping and re-checks the voucher, then ONE D1 batch writes the order, its items, the voucher use
 * and the outbox event and reserves stock. CHECK (reserved <= stock) and UNIQUE(voucher_id, use_slot) abort the whole
 * batch on oversell or a raced voucher, so nothing is half-written. Only then is the invoice opened; no invoice means
 * the reservation is released at once.
 */
import type { Address, InvoiceLine, Money, ParcelItem, PaymentProvider, Rate, ShippingProvider } from "emdash-niaga-commerce-contracts";
import { all, first, isConstraint, placeholders, stmt, type Db, type DbStatement } from "./db.js";
import { eventStmt, eventStmtSql } from "./events.js";
import { NiagaError, t, type MessageKey, type Params } from "./i18n.js";
import { releaseOrder, timelineStmt, timelineStmtSql, type AddressSnapshot } from "./orders.js";
import { programShippingDiscount } from "./program.js";
import type { Bound } from "./providers.js";
import type { StoreSettings } from "./settings.js";
import { addMinutes, nowIso } from "./time.js";
import { isEmail, normalizePhone, orderCode, randomToken } from "./util.js";
import { checkVoucher, nextUseSlot } from "./vouchers.js";

export interface CartLineInput {
	variantId: number;
	qty: number;
}

export interface PricedLine {
	variant_id: number;
	product_id: number;
	category_id: number | null;
	sku: string;
	name: string;
	slug: string;
	option_label: string;
	unit_price: number;
	compare_at: number | null;
	qty: number;
	available: number;
	line_total: number;
	weight_grams: number;
	media_id: string | null;
	image_url: string | null;
	problem?: { key: MessageKey; params?: Params };
}

export interface CartProblem {
	key: MessageKey;
	params?: Params;
}

export interface PricedCart {
	lines: PricedLine[];
	subtotal: number;
	weight: number;
	currency: string;
	problems: CartProblem[];
}

/** Prices a cart from the database. Client prices are never used. */
export async function priceCart(db: Db, input: CartLineInput[], opts: { maxQty?: number; currency?: string } = {}): Promise<PricedCart> {
	const max = opts.maxQty ?? 20;
	const merged = new Map<number, number>();
	for (const l of input) {
		const id = Number(l.variantId);
		const qty = Math.floor(Number(l.qty));
		if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(qty) || qty <= 0) continue;
		merged.set(id, Math.min(max, (merged.get(id) ?? 0) + qty));
	}
	const currency = opts.currency ?? "IDR";
	if (!merged.size) return { lines: [], subtotal: 0, weight: 0, currency, problems: [] };
	const ids = [...merged.keys()];
	const rows = await all<{
		variant_id: number;
		product_id: number;
		sku: string;
		option1: string | null;
		option2: string | null;
		option3: string | null;
		unit_price: number;
		compare_at: number | null;
		available: number;
		v_status: string;
		name: string;
		slug: string;
		p_status: string;
		category_id: number | null;
		weight_grams: number;
		media_id: string | null;
		image_url: string | null;
		currency: string;
	}>(
		db,
		`SELECT v.id AS variant_id, v.product_id, v.sku, v.option1, v.option2, v.option3, COALESCE(v.price, p.base_price) AS unit_price,
			COALESCE(v.compare_at_price, p.compare_at_price) AS compare_at, v.stock - v.reserved AS available, v.status AS v_status,
			p.name, p.slug, p.status AS p_status, p.category_id, COALESCE(v.weight_grams, p.weight_grams) AS weight_grams, p.currency,
			COALESCE(v.media_id, (SELECT m.media_id FROM niaga_product_media m WHERE m.product_id = p.id AND m.kind = 'image' ORDER BY m.position LIMIT 1)) AS media_id,
			COALESCE((SELECT m.url FROM niaga_product_media m WHERE m.product_id = p.id AND m.media_id = v.media_id LIMIT 1),
				(SELECT m.url FROM niaga_product_media m WHERE m.product_id = p.id AND m.kind = 'image' ORDER BY m.position LIMIT 1)) AS image_url
		 FROM niaga_variants v JOIN niaga_products p ON p.id = v.product_id WHERE v.id IN (${placeholders(ids.length)})`,
		...ids,
	);
	const byId = new Map(rows.map((r) => [r.variant_id, r]));
	const lines: PricedLine[] = [];
	const problems: CartProblem[] = [];
	for (const [id, qty] of merged) {
		const r = byId.get(id);
		if (!r) {
			problems.push({ key: "cart.problem.gone" });
			continue;
		}
		const line: PricedLine = {
			variant_id: r.variant_id,
			product_id: r.product_id,
			category_id: r.category_id,
			sku: r.sku,
			name: r.name,
			slug: r.slug,
			option_label: [r.option1, r.option2, r.option3].filter(Boolean).join(", "),
			unit_price: r.unit_price,
			compare_at: r.compare_at,
			qty,
			available: Math.max(0, r.available),
			line_total: r.unit_price * qty,
			weight_grams: r.weight_grams,
			media_id: r.media_id,
			image_url: r.image_url,
		};
		if (r.p_status !== "active" || r.v_status !== "active") line.problem = { key: "cart.problem.not_for_sale" };
		else if (line.available <= 0) line.problem = { key: "cart.problem.sold_out" };
		else if (qty > line.available) line.problem = { key: "cart.problem.only_left", params: { n: line.available } };
		else if (r.currency !== currency) line.problem = { key: "cart.problem.not_for_sale" };
		if (line.problem) problems.push({ key: "cart.problem.line", params: { name: line.name, option: line.option_label, problem: line.problem.key, n: line.available } });
		lines.push(line);
	}
	return {
		lines,
		subtotal: lines.reduce((s, l) => s + l.line_total, 0),
		weight: lines.reduce((s, l) => s + l.weight_grams * l.qty, 0),
		currency,
		problems,
	};
}

/** A cart problem as text for a reader. */
export function problemText(p: CartProblem, locale: string): string {
	if (p.key === "cart.problem.line" && p.params) {
		const inner = t(locale, String(p.params.problem) as MessageKey, { n: p.params.n ?? 0 });
		return t(locale, "cart.problem.line", { name: p.params.name ?? "", option: p.params.option ?? "", problem: inner });
	}
	return t(locale, p.key, p.params);
}

export const parcelItems = (cart: Pick<PricedCart, "lines" | "currency">): ParcelItem[] =>
	cart.lines.map((l) => ({
		sku: l.sku,
		name: l.name.slice(0, 60),
		...(l.option_label ? { variantLabel: l.option_label } : {}),
		quantity: l.qty,
		unitValue: { amount: l.unit_price, currency: cart.currency },
		weightGrams: l.weight_grams,
	}));

export interface Destination {
	name?: string;
	phone?: string;
	line1?: string;
	areaId?: string | null;
	areaLabel?: string | null;
	postalCode?: string | null;
	country?: string;
}

/** The store's pickup address as a contracts Address; the carrier area id is keyed by the shipping provider id. */
export function originAddress(settings: StoreSettings, providerId: string): Address {
	const o = settings.origin;
	return {
		name: o.name || settings.name,
		phone: o.phone,
		line1: o.line1,
		locality: o.locality ?? o.areaLabel ?? "",
		...(o.region ? { region: o.region } : {}),
		...(o.postalCode ? { postalCode: o.postalCode } : {}),
		country: o.country || settings.locale.country,
		...(o.areaId ? { carrierAreaIds: { [providerId]: o.areaId } } : {}),
		...(o.note ? { note: o.note } : {}),
	};
}

export function destinationAddress(d: Destination, providerId: string, country: string, note?: string | null): Address {
	return {
		name: d.name ?? "",
		phone: d.phone ?? "",
		line1: d.line1 ?? "",
		locality: d.areaLabel ?? "",
		...(d.postalCode ? { postalCode: d.postalCode } : {}),
		country: d.country ?? country,
		...(d.areaId ? { carrierAreaIds: { [providerId]: d.areaId } } : {}),
		...(note ? { note } : {}),
	};
}

/** Shipping rates for a destination, cached in D1 for 6 hours per (provider, destination, weight, value, couriers). */
export async function quoteRates(db: Db, shipping: Bound<ShippingProvider>, settings: StoreSettings, cart: PricedCart, dest: Destination, now = nowIso()): Promise<Rate[]> {
	if (!cart.lines.length) return [];
	const couriers = settings.shipping.couriers;
	const key = `${shipping.provider.id}:${dest.areaId || dest.postalCode}:${cart.weight}:${cart.subtotal}:${couriers.join(",")}`;
	const hit = await first<{ body: string }>(db, "SELECT body FROM niaga_rate_cache WHERE key = ? AND expires_at > ?", key, now);
	if (hit) return JSON.parse(hit.body) as Rate[];
	const rates = await shipping.provider.quoteRates(shipping.rt, {
		origin: originAddress(settings, shipping.provider.id),
		destination: destinationAddress(dest, shipping.provider.id, settings.locale.country),
		items: parcelItems(cart),
		couriers,
	});
	await stmt(
		db,
		"INSERT INTO niaga_rate_cache (key, body, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, expires_at = excluded.expires_at",
		key,
		JSON.stringify(rates),
		addMinutes(now, 360),
	).run();
	return rates;
}

export interface CheckoutInput {
	lines: CartLineInput[];
	name: string;
	phone: string;
	email?: string | null;
	address: { line1: string; areaId?: string; areaLabel: string; postalCode?: string; country?: string };
	courier: { code: string; service: string };
	voucherCode?: string | null;
	note?: string | null;
	source?: string | null;
	locale?: string | null;
}

export interface CheckoutDeps {
	db: Db;
	payment: Bound<PaymentProvider>;
	shipping: Bound<ShippingProvider>;
	settings: StoreSettings;
	now?: string;
	/** Signed-in buyer (optional Google account): the order joins that account in the same batch. Guests pass nothing. */
	accountId?: number | null;
}

export interface Totals {
	subtotal: number;
	discount: number;
	shippingFee: number;
	shippingDiscount: number;
	total: number;
}

export const computeTotals = (subtotal: number, discount: number, shippingFee: number, shippingDiscount: number): Totals => ({
	subtotal,
	discount,
	shippingFee,
	shippingDiscount,
	total: Math.max(0, subtotal - discount + shippingFee - shippingDiscount),
});

export function validateCheckout(input: CheckoutInput, country = "ID"): { phone: string } {
	const phone = normalizePhone(input.phone, country);
	if (!input.name?.trim() || input.name.trim().length < 2) throw new NiagaError("invalid", "checkout.invalid.name");
	if (!phone) throw new NiagaError("invalid", "checkout.invalid.phone");
	if (input.email && !isEmail(input.email.trim())) throw new NiagaError("invalid", "checkout.invalid.email");
	if (!input.address?.line1?.trim() || input.address.line1.trim().length < 10) throw new NiagaError("invalid", "checkout.invalid.address");
	if (!input.address.areaId && !input.address.postalCode) throw new NiagaError("invalid", "checkout.invalid.area");
	if (!input.courier?.code || !input.courier?.service) throw new NiagaError("invalid", "checkout.invalid.courier");
	return { phone };
}

export const orderPageUrl = (settings: StoreSettings, code: string, token: string): string =>
	`${settings.siteUrl}${(settings.paths?.order ?? "/orders/{code}?t={token}").replace("{code}", encodeURIComponent(code)).replace("{token}", encodeURIComponent(token))}`;

/**
 * Buyer-safe link to an order, with no access token: the store's lookup page (`paths.track`) with the code filled in,
 * else the order path with the token parameter removed. Printed as the QR on parcels, which pass through many hands.
 */
export function publicOrderUrl(settings: StoreSettings, code: string): string {
	const fill = (tpl: string) => tpl.replace("{code}", encodeURIComponent(code));
	const track = settings.paths?.track?.trim();
	if (track) return `${settings.siteUrl}${fill(track)}`;
	const [path = "/", query = ""] = (settings.paths?.order ?? "/orders/{code}?t={token}").split("?");
	const params = query.split("&").filter((p) => p && !p.includes("{token}"));
	return `${settings.siteUrl}${fill(path.replace(/\/?\{token\}/, ""))}${params.length ? `?${fill(params.join("&"))}` : ""}`;
}

/** Places an order. Throws NiagaError with code invalid | empty | stock | shipping | voucher | payment. */
export async function placeOrder(deps: CheckoutDeps, input: CheckoutInput) {
	const { db, settings } = deps;
	const now = deps.now ?? nowIso();
	const locale = input.locale || settings.locale.defaultLocale;
	const currency = settings.locale.currency;
	const { phone } = validateCheckout(input, settings.locale.country);

	const cart = await priceCart(db, input.lines, { maxQty: settings.maxQtyPerLine, currency });
	if (!cart.lines.length) throw new NiagaError("empty", "checkout.empty");
	if (cart.problems.length) throw new NiagaError("stock", "checkout.stock_changed", {}, cart.problems.map((p) => problemText(p, locale)));

	const rates = await quoteRates(db, deps.shipping, settings, cart, { areaId: input.address.areaId, postalCode: input.address.postalCode }, now);
	const rate = rates.find((r) => r.courierCode === input.courier.code && r.serviceCode === input.courier.service);
	if (!rate) throw new NiagaError("shipping", "checkout.courier_unavailable");
	const shippingFee = rate.price.amount;

	// Free shipping programme first (automatic), then a shipping voucher can only cover what is left of the fee.
	const freeShipping = programShippingDiscount(cart.subtotal, shippingFee, settings.programme.freeShipping);
	let discount = 0;
	let voucherShipping = 0;
	let voucher: { id: number; batchId: number; code: string; slot: number } | null = null;
	if (input.voucherCode?.trim()) {
		const { found, result } = await checkVoucher(db, input.voucherCode, { subtotal: cart.subtotal, shippingFee: shippingFee - freeShipping, lines: cart.lines }, phone, now);
		if (!result.ok || !found) throw new NiagaError("voucher", result.ok ? "voucher.fail.not_found" : result.key, result.ok ? {} : (result.params ?? {}));
		const slot = await nextUseSlot(db, found.voucher.id, found.batch.uses_per_code);
		if (slot == null) throw new NiagaError("voucher", "voucher.fail.used");
		discount = result.discount;
		voucherShipping = result.shippingDiscount;
		voucher = { id: found.voucher.id, batchId: found.batch.id, code: found.voucher.code, slot };
	}
	const totals = computeTotals(cart.subtotal, discount, shippingFee, freeShipping + voucherShipping);
	if (totals.total <= 0) throw new NiagaError("payment", "checkout.zero_total");

	// Customer upsert (guest, by phone).
	await stmt(
		db,
		`INSERT INTO niaga_customers (phone, name, email, locale, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(phone) DO UPDATE SET name = excluded.name, email = COALESCE(excluded.email, niaga_customers.email), locale = excluded.locale, updated_at = excluded.updated_at`,
		phone,
		input.name.trim(),
		input.email?.trim().toLowerCase() || null,
		locale,
		input.source ?? null,
		now,
		now,
	).run();
	const customer = (await first<{ id: number }>(db, "SELECT id FROM niaga_customers WHERE phone = ?", phone))!;

	const code = orderCode(now, { prefix: settings.orderPrefix, timeZone: settings.locale.timeZone });
	const token = randomToken();
	const address: AddressSnapshot = {
		recipient: input.name.trim(),
		phone,
		line1: input.address.line1.trim(),
		area_id: input.address.areaId ?? null,
		area_label: input.address.areaLabel,
		postal_code: input.address.postalCode ?? null,
		country: input.address.country ?? settings.locale.country,
	};
	const expires = addMinutes(now, settings.reservationMinutes);
	const orderIdSql = "(SELECT id FROM niaga_orders WHERE code = ?)";
	const courierLabel = `${rate.courierName} ${rate.serviceName}`;

	const statements: DbStatement[] = [
		stmt(
			db,
			`INSERT INTO niaga_orders (code, access_token, customer_id, customer_name, customer_phone, customer_email, locale, address_snapshot, currency,
				subtotal, discount, shipping_fee, shipping_discount, total, weight_grams, voucher_id, voucher_code, payment_provider, shipping_provider,
				courier_code, courier_service, courier_label, courier_eta, note, source, reservation_expires_at, created_at, updated_at)
			 VALUES (${placeholders(28)})`,
			code,
			token,
			customer.id,
			input.name.trim(),
			phone,
			input.email?.trim().toLowerCase() || null,
			locale,
			JSON.stringify(address),
			currency,
			totals.subtotal,
			totals.discount,
			totals.shippingFee,
			totals.shippingDiscount,
			totals.total,
			cart.weight,
			voucher?.id ?? null,
			voucher?.code ?? null,
			deps.payment.provider.id,
			deps.shipping.provider.id,
			rate.courierCode,
			rate.serviceCode,
			courierLabel,
			rate.eta ? JSON.stringify(rate.eta) : null,
			input.note?.trim().slice(0, 500) || null,
			input.source ?? null,
			expires,
			now,
			now,
		),
		...(deps.accountId ? [stmt(db, "UPDATE niaga_orders SET account_id = ?, account_link = 'checkout', account_linked_at = ? WHERE code = ?", deps.accountId, now, code)] : []),
		stmt(
			db,
			"INSERT INTO niaga_addresses (customer_id, recipient, phone, line1, area_id, area_label, postal_code, country, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
			customer.id,
			address.recipient,
			phone,
			address.line1,
			address.area_id,
			address.area_label,
			address.postal_code,
			address.country,
			now,
		),
		...cart.lines.flatMap((l) => [
			stmt(
				db,
				`INSERT INTO niaga_order_items (order_id, product_id, variant_id, sku, name, option_label, unit_price, qty, weight_grams, media_id, image_url)
				 VALUES (${orderIdSql}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				code,
				l.product_id,
				l.variant_id,
				l.sku,
				l.name,
				l.option_label,
				l.unit_price,
				l.qty,
				l.weight_grams,
				l.media_id,
				l.image_url,
			),
			// The reservation. CHECK (reserved <= stock) aborts the whole batch on oversell.
			stmt(db, "UPDATE niaga_variants SET reserved = reserved + ? WHERE id = ?", l.qty, l.variant_id),
		]),
		...(voucher
			? [
					stmt(
						db,
						`INSERT INTO niaga_voucher_redemptions (voucher_id, batch_id, order_id, customer_phone, amount, status, use_slot, created_at, updated_at)
						 VALUES (?, ?, ${orderIdSql}, ?, ?, 'reserved', ?, ?, ?)`,
						voucher.id,
						voucher.batchId,
						code,
						phone,
						discount + voucherShipping,
						voucher.slot,
						now,
						now,
					),
				]
			: []),
		timelineStmtSql(db, {
			orderCode: code,
			type: "created",
			key: voucher ? "timeline.created_voucher" : "timeline.created",
			params: voucher ? { voucher: voucher.code } : {},
			actor: "buyer",
			now,
			locale: settings.locale.defaultLocale,
		}),
		eventStmtSql(db, {
			type: "order.created",
			dataSql:
				"json_object('orderId', CAST(o.id AS TEXT), 'orderCode', o.code, 'total', json_object('amount', o.total, 'currency', o.currency), 'reservationExpiresAt', o.reservation_expires_at)",
			fromSql: "FROM niaga_orders o WHERE o.code = ?",
			params: [code],
			actor: "buyer",
			now,
		}),
	];

	try {
		await db.batch(statements);
	} catch (err) {
		if (isConstraint(err, "CHECK")) throw new NiagaError("stock", "checkout.sold_out_meanwhile");
		if (isConstraint(err, "niaga_voucher_redemptions")) throw new NiagaError("voucher", "checkout.voucher_taken_meanwhile");
		throw err;
	}
	const order = (await first<{ id: number }>(db, "SELECT id FROM niaga_orders WHERE code = ?", code))!;

	const money = (amount: number): Money => ({ amount, currency });
	let lines: InvoiceLine[] = cart.lines.map((l) => ({
		description: `${l.name}${l.option_label ? ` (${l.option_label})` : ""}`.slice(0, 120),
		quantity: l.qty,
		unitPrice: money(l.unit_price),
		kind: "product",
		sku: l.sku,
	}));
	if (totals.shippingFee) lines.push({ description: t(locale, "invoice.shipping", { courier: courierLabel }), quantity: 1, unitPrice: money(totals.shippingFee), kind: "shipping" });
	if (freeShipping) lines.push({ description: t(locale, "invoice.free_shipping"), quantity: 1, unitPrice: money(-freeShipping), kind: "discount" });
	if (discount + voucherShipping) lines.push({ description: t(locale, "invoice.voucher", { code: voucher!.code }), quantity: 1, unitPrice: money(-(discount + voucherShipping)), kind: "discount" });
	if (!deps.payment.provider.capabilities.negativeLines && lines.some((l) => l.unitPrice.amount < 0)) {
		lines = [{ description: t(locale, "invoice.order_line", { code }), quantity: 1, unitPrice: money(totals.total), kind: "product" }];
	}

	let invoice;
	try {
		invoice = await deps.payment.provider.createInvoice(deps.payment.rt, {
			orderCode: code,
			idempotencyKey: `${code}:1`,
			amount: money(totals.total),
			lines,
			customer: { name: input.name.trim(), phone, ...(input.email?.trim() ? { email: input.email.trim().toLowerCase() } : {}) },
			shippingAddress: destinationAddress({ name: address.recipient, phone, line1: address.line1, areaId: address.area_id, areaLabel: address.area_label, postalCode: address.postal_code }, deps.shipping.provider.id, address.country),
			description: t(locale, "invoice.description", { code, store: settings.name }),
			expiresAt: expires,
			returnUrl: orderPageUrl(settings, code, token),
			locale,
		});
	} catch (err) {
		// No invoice means no way to pay: give the stock and voucher back immediately.
		await releaseOrder(db, order.id, "cancelled", { key: "timeline.invoice_failed" }, { now, locale: settings.locale.defaultLocale });
		throw new NiagaError("payment", "checkout.payment_unavailable", {}, String((err as Error)?.message ?? err).slice(0, 300), 502);
	}
	await stmt(
		db,
		`INSERT INTO niaga_payments (order_id, provider, provider_invoice_id, provider_trx_id, link, status, currency, amount, expires_at, raw, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
		order.id,
		deps.payment.provider.id,
		invoice.invoiceId,
		invoice.transactionId ?? null,
		invoice.paymentUrl,
		currency,
		totals.total,
		invoice.expiresAt ?? expires,
		invoice.raw ? JSON.stringify(invoice.raw) : null,
		now,
		now,
	).run();

	return { orderId: order.id, code, token, paymentUrl: invoice.paymentUrl, currency, totals: { ...totals, freeShipping } };
}

export { eventStmt, timelineStmt };
