/**
 * Sales trends for owners and super admins (roles.ts canSeeSales): paid orders by calendar day in the store zone, each
 * number compared with the period of the same length just before. No fees here: fees stay in the fee module. Ported
 * from FaRaQueen lib/sales.ts.
 *
 * Counting rules, the same as the fee module so the two never disagree:
 * - an order counts on the day it was paid (paid_at), once paid, also after a refund; never if it was not paid;
 * - revenue is the product value paid: subtotal minus voucher discount, without shipping;
 * - refunds count on the day the case was closed with a refund, shown apart, never netted.
 */
import { all, first, type Db } from "./db.js";
import { courierName } from "./admin-queue.js";
import { GATEWAY_METHODS, gatewayMethod } from "./fees/math.js";
import { dayLabel, t, type MessageKey } from "./i18n.js";
import { addDays, daysInclusive, nowIso, zonedDateTime, zonedDay, zonedToday, zonedYmd } from "./time.js";
import { toCsv } from "./util.js";

export const RANGES = [7, 30, 90] as const;
export const MAX_CUSTOM_DAYS = 366;

export interface Span {
	from: string;
	to: string;
	start: string;
	end: string;
	label: string;
}
export interface Range extends Span {
	key: "7" | "30" | "90" | "custom";
	days: number;
	prev: Span;
	includesToday: boolean;
	today: string;
}

export interface ReportCtx {
	timeZone: string;
	locale: string;
	now?: string;
}

const span = (from: string, to: string, ctx: ReportCtx): Span => ({
	from,
	to,
	start: zonedDay(from, ctx.timeZone)!.start,
	end: zonedDay(to, ctx.timeZone)!.end,
	label: from === to ? dayLabel(from, ctx.locale, true) : t(ctx.locale, "range.from_to", { from: dayLabel(from, ctx.locale, true), to: dayLabel(to, ctx.locale, true) }),
});

/**
 * The period: the last 7, 30 (default) or 90 days ending today, or a custom range of up to a year. The comparison
 * period has the same number of days and ends the day before. A custom end after today is cut to today.
 */
export function resolveRange(p: { range?: string | null; from?: string | null; to?: string | null }, ctx: ReportCtx): Range & { error?: string } {
	const today = zonedToday(ctx.now ?? nowIso(), ctx.timeZone);
	const make = (key: Range["key"], from: string, to: string): Range => {
		const days = daysInclusive(from, to);
		return { key, ...span(from, to, ctx), days, prev: span(addDays(from, -days), addDays(from, -1), ctx), includesToday: to === today, today };
	};
	const preset = (n: number) => make(String(n) as Range["key"], addDays(today, -(n - 1)), today);
	if (p.range === "custom") {
		const err = (key: MessageKey) => ({ ...preset(30), error: t(ctx.locale, key) });
		if (!zonedDay(p.from, ctx.timeZone) || !zonedDay(p.to, ctx.timeZone)) return err("range.error.missing");
		const from = p.from!;
		if (from > today) return err("range.error.future");
		if (from > p.to!) return err("range.error.order");
		const to = p.to! > today ? today : p.to!;
		if (daysInclusive(from, to) > MAX_CUSTOM_DAYS) return err("range.error.too_long");
		return make("custom", from, to);
	}
	const n = Number(p.range);
	return preset((RANGES as readonly number[]).includes(n) ? n : 30);
}

/** Change from the previous period as a fraction (0.25 = +25 %); null when there is nothing to compare with. */
export const change = (current: number, previous: number): number | null => (previous > 0 ? (current - previous) / previous : current > 0 ? null : 0);

export const averageOrder = (revenue: number, orders: number) => (orders > 0 ? Math.round(revenue / orders) : 0);

const PAID = `o.paid_at IS NOT NULL AND o.payment_status IN ('paid', 'refunded', 'partially_refunded') AND o.status NOT IN ('cancelled', 'expired')`;
const REVENUE = "max(0, o.subtotal - o.discount)";
const IN_SPAN = "o.paid_at >= ? AND o.paid_at <= ?";

export interface SalesTotals {
	orders: number;
	revenue: number;
	averageOrder: number;
	items: number;
	buyers: number;
	voucherOrders: number;
	refunds: number;
	refunded: number;
	returnsOpened: number;
	failedDeliveries: number;
	/** Orders placed in the period and never paid (expired, or cancelled unpaid), with their product value. */
	unpaidOrders: number;
	unpaidValue: number;
}

export async function totals(db: Db, s: Pick<Span, "start" | "end">): Promise<SalesTotals> {
	const [o, rf, rt, un] = await Promise.all([
		first<{ orders: number; revenue: number; items: number; buyers: number; voucher_orders: number }>(
			db,
			`SELECT count(*) AS orders, COALESCE(sum(${REVENUE}), 0) AS revenue,
				COALESCE(sum((SELECT sum(i.qty) FROM niaga_order_items i WHERE i.order_id = o.id)), 0) AS items, count(DISTINCT o.customer_phone) AS buyers,
				sum(CASE WHEN o.voucher_id IS NOT NULL THEN 1 ELSE 0 END) AS voucher_orders
			 FROM niaga_orders o WHERE ${PAID} AND ${IN_SPAN}`,
			s.start,
			s.end,
		),
		first<{ n: number; amount: number }>(db, "SELECT count(*) AS n, COALESCE(sum(refund_amount), 0) AS amount FROM niaga_returns WHERE resolution = 'refund' AND refund_amount > 0 AND closed_at >= ? AND closed_at <= ?", s.start, s.end),
		first<{ returns: number; failed: number }>(
			db,
			"SELECT sum(CASE WHEN kind = 'return' THEN 1 ELSE 0 END) AS returns, sum(CASE WHEN kind = 'failed_delivery' THEN 1 ELSE 0 END) AS failed FROM niaga_returns WHERE created_at >= ? AND created_at <= ?",
			s.start,
			s.end,
		),
		// Checkouts that never turned into money: expired, or cancelled while unpaid. Counted on the day they were placed.
		first<{ n: number; value: number }>(
			db,
			`SELECT count(*) AS n, COALESCE(sum(max(0, o.subtotal - o.discount)), 0) AS value FROM niaga_orders o
			 WHERE o.paid_at IS NULL AND o.status IN ('expired', 'cancelled') AND o.created_at >= ? AND o.created_at <= ?`,
			s.start,
			s.end,
		),
	]);
	const orders = o?.orders ?? 0;
	const revenue = o?.revenue ?? 0;
	return {
		orders,
		revenue,
		averageOrder: averageOrder(revenue, orders),
		items: o?.items ?? 0,
		buyers: o?.buyers ?? 0,
		voucherOrders: o?.voucher_orders ?? 0,
		refunds: rf?.n ?? 0,
		refunded: rf?.amount ?? 0,
		returnsOpened: rt?.returns ?? 0,
		failedDeliveries: rt?.failed ?? 0,
		unpaidOrders: un?.n ?? 0,
		unpaidValue: un?.value ?? 0,
	};
}

export interface DayPoint {
	day: string;
	orders: number;
	revenue: number;
}

/** One point per calendar day from `from` to `to`, zero days included, so the chart and the CSV never skip a day. */
export function dailyBuckets(rows: { paid_at: string; revenue: number }[], from: string, to: string, timeZone: string): DayPoint[] {
	const days: DayPoint[] = [];
	for (let d = from; d <= to; d = addDays(d, 1)) days.push({ day: d, orders: 0, revenue: 0 });
	const byDay = new Map(days.map((p) => [p.day, p]));
	for (const r of rows) {
		const p = byDay.get(zonedYmd(r.paid_at, timeZone));
		if (p) {
			p.orders += 1;
			p.revenue += r.revenue;
		}
	}
	return days;
}

export const daily = async (db: Db, s: Span, timeZone: string) =>
	dailyBuckets(await all<{ paid_at: string; revenue: number }>(db, `SELECT o.paid_at, ${REVENUE} AS revenue FROM niaga_orders o WHERE ${PAID} AND ${IN_SPAN}`, s.start, s.end), s.from, s.to, timeZone);

export const topProducts = (db: Db, s: Pick<Span, "start" | "end">, limit = 8) =>
	all<{ product_id: number; name: string; qty: number; revenue: number }>(
		db,
		`SELECT i.product_id, max(i.name) AS name, sum(i.qty) AS qty, sum(i.unit_price * i.qty) AS revenue
		 FROM niaga_order_items i JOIN niaga_orders o ON o.id = i.order_id WHERE ${PAID} AND ${IN_SPAN} GROUP BY i.product_id ORDER BY revenue DESC, qty DESC LIMIT ?`,
		s.start,
		s.end,
		limit,
	);

/** Best-selling variants with what is left to sell now (stock minus reserved). */
export const topVariants = (db: Db, s: Pick<Span, "start" | "end">, limit = 8) =>
	all<{ variant_id: number; product_id: number; name: string; option_label: string | null; qty: number; revenue: number; left: number | null }>(
		db,
		`SELECT i.variant_id, max(i.product_id) AS product_id, max(i.name) AS name, max(i.option_label) AS option_label, sum(i.qty) AS qty,
			sum(i.unit_price * i.qty) AS revenue, (SELECT v.stock - v.reserved FROM niaga_variants v WHERE v.id = i.variant_id) AS left
		 FROM niaga_order_items i JOIN niaga_orders o ON o.id = i.order_id WHERE ${PAID} AND ${IN_SPAN} GROUP BY i.variant_id ORDER BY qty DESC, revenue DESC LIMIT ?`,
		s.start,
		s.end,
		limit,
	);

/** The same products or variants in the previous period, so each row can say whether it grew. */
export async function previousOf(db: Db, s: Pick<Span, "start" | "end">, key: "product_id" | "variant_id", ids: number[]) {
	if (!ids.length) return new Map<number, { qty: number; revenue: number }>();
	const rows = await all<{ id: number; qty: number; revenue: number }>(
		db,
		`SELECT i.${key} AS id, sum(i.qty) AS qty, sum(i.unit_price * i.qty) AS revenue
		 FROM niaga_order_items i JOIN niaga_orders o ON o.id = i.order_id WHERE ${PAID} AND ${IN_SPAN} AND i.${key} IN (${ids.map(() => "?").join(",")}) GROUP BY i.${key}`,
		s.start,
		s.end,
		...ids,
	);
	return new Map(rows.map((r) => [r.id, { qty: r.qty, revenue: r.revenue }]));
}

/** Where paid orders go: the city part of an Indonesian area label ("Coblong, Bandung, Jawa Barat. 40132" is Bandung). */
export function cityOf(areaLabel: string | null | undefined, locale = "id") {
	const parts = String(areaLabel ?? "")
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
	return (parts[1] ?? parts[0] ?? "").replace(/\.\s*\d{5}$/, "").trim() || t(locale, "reports.unknown_city");
}

export interface Share {
	key: string;
	name: string;
	orders: number;
	revenue: number;
	share: number;
}

const shares = (rows: { key: string; name: string; orders: number; revenue: number }[]): Share[] => {
	const total = rows.reduce((n, r) => n + r.orders, 0);
	return rows.map((r) => ({ ...r, share: total ? r.orders / total : 0 })).sort((a, b) => b.orders - a.orders || b.revenue - a.revenue);
};

export async function cityMix(db: Db, s: Pick<Span, "start" | "end">, locale: string, limit = 8): Promise<Share[]> {
	const rows = await all<{ area: string | null; revenue: number }>(db, `SELECT json_extract(o.address_snapshot, '$.area_label') AS area, ${REVENUE} AS revenue FROM niaga_orders o WHERE ${PAID} AND ${IN_SPAN}`, s.start, s.end);
	const by = new Map<string, { key: string; name: string; orders: number; revenue: number }>();
	for (const r of rows) {
		const c = cityOf(r.area, locale);
		const x = by.get(c) ?? { key: c, name: c, orders: 0, revenue: 0 };
		x.orders += 1;
		x.revenue += r.revenue;
		by.set(c, x);
	}
	return shares([...by.values()]).slice(0, limit);
}

/** Hours from payment to the parcel leaving (handover or the courier's first scan), for orders that left in the period. */
export function speedOf(rows: { paid_at: string; shipped_at: string }[]) {
	const hours = rows
		.map((r) => (Date.parse(r.shipped_at) - Date.parse(r.paid_at)) / 3_600_000)
		.filter((h) => Number.isFinite(h) && h >= 0)
		.sort((a, b) => a - b);
	if (!hours.length) return { count: 0, medianHours: null as number | null, within24: 0 };
	const mid = Math.floor(hours.length / 2);
	const median = hours.length % 2 ? hours[mid]! : (hours[mid - 1]! + hours[mid]!) / 2;
	return { count: hours.length, medianHours: Math.round(median * 10) / 10, within24: hours.filter((h) => h <= 24).length / hours.length };
}

export const shipSpeed = async (db: Db, s: Pick<Span, "start" | "end">) =>
	speedOf(await all<{ paid_at: string; shipped_at: string }>(db, "SELECT o.paid_at, o.shipped_at FROM niaga_orders o WHERE o.paid_at IS NOT NULL AND o.shipped_at IS NOT NULL AND o.shipped_at >= ? AND o.shipped_at <= ?", s.start, s.end));

/** Payment methods, folded into the families buyers recognise (QRIS, virtual account, e-wallet, card, other). */
export async function paymentMix(db: Db, s: Pick<Span, "start" | "end">, locale: string): Promise<Share[]> {
	const rows = await all<{ method: string | null; family: string | null; orders: number; revenue: number }>(
		db,
		`SELECT p.method, p.method_family AS family, count(*) AS orders, sum(${REVENUE}) AS revenue FROM niaga_orders o
		 LEFT JOIN niaga_payments p ON p.id = (SELECT id FROM niaga_payments WHERE order_id = o.id AND status IN ('paid', 'refunded') ORDER BY id DESC LIMIT 1)
		 WHERE ${PAID} AND ${IN_SPAN} GROUP BY p.method, p.method_family`,
		s.start,
		s.end,
	);
	const fam = new Map(GATEWAY_METHODS.map((m) => [m, { key: m as string, name: t(locale, `fees.method.${m}` as MessageKey), orders: 0, revenue: 0 }]));
	for (const r of rows) {
		const f = fam.get(gatewayMethod(r.method, r.family))!;
		f.orders += r.orders;
		f.revenue += r.revenue;
	}
	return shares([...fam.values()].filter((f) => f.orders > 0));
}

export async function courierMix(db: Db, s: Pick<Span, "start" | "end">): Promise<Share[]> {
	const rows = await all<{ code: string | null; orders: number; revenue: number }>(db, `SELECT o.courier_code AS code, count(*) AS orders, sum(${REVENUE}) AS revenue FROM niaga_orders o WHERE ${PAID} AND ${IN_SPAN} GROUP BY o.courier_code`, s.start, s.end);
	return shares(rows.map((r) => ({ key: r.code ?? "-", name: courierName(r.code), orders: r.orders, revenue: r.revenue })));
}

export const voucherUsage = (db: Db, s: Pick<Span, "start" | "end">) =>
	all<{ batch_id: number; name: string; orders: number; discount: number; revenue: number }>(
		db,
		`SELECT b.id AS batch_id, b.name, count(*) AS orders, COALESCE(sum(r.amount), 0) AS discount, sum(${REVENUE}) AS revenue
		 FROM niaga_orders o JOIN niaga_vouchers v ON v.id = o.voucher_id JOIN niaga_voucher_batches b ON b.id = v.batch_id
			LEFT JOIN niaga_voucher_redemptions r ON r.order_id = o.id AND r.status = 'redeemed'
		 WHERE ${PAID} AND ${IN_SPAN} GROUP BY b.id ORDER BY orders DESC, revenue DESC`,
		s.start,
		s.end,
	);

export interface Buyers {
	buyers: number;
	returning: number;
	repeatInPeriod: number;
	newBuyers: number;
}

/** Buyers are phone numbers. Returning = paid before this period, or more than once inside it. New = the rest. */
export function classifyBuyers(rows: { orders: number; first_paid: string }[], start: string): Buyers {
	const returning = rows.filter((r) => r.first_paid < start || r.orders > 1).length;
	return { buyers: rows.length, returning, repeatInPeriod: rows.filter((r) => r.orders > 1).length, newBuyers: rows.length - returning };
}

export const buyerMix = async (db: Db, s: Pick<Span, "start" | "end">) =>
	classifyBuyers(
		await all<{ orders: number; first_paid: string }>(
			db,
			`SELECT o.customer_phone, count(*) AS orders,
				(SELECT min(o2.paid_at) FROM niaga_orders o2 WHERE o2.customer_phone = o.customer_phone AND ${PAID.replace(/\bo\./g, "o2.")}) AS first_paid
			 FROM niaga_orders o WHERE ${PAID} AND ${IN_SPAN} GROUP BY o.customer_phone`,
			s.start,
			s.end,
		),
		s.start,
	);

export async function salesReport(db: Db, r: Range, ctx: ReportCtx) {
	const [cur, prev, days, prevDays, products, variants, payments, couriers, vouchers, buyers, cities, speed, prevSpeed] = await Promise.all([
		totals(db, r),
		totals(db, r.prev),
		daily(db, r, ctx.timeZone),
		daily(db, { ...r.prev }, ctx.timeZone),
		topProducts(db, r),
		topVariants(db, r),
		paymentMix(db, r, ctx.locale),
		courierMix(db, r),
		voucherUsage(db, r),
		buyerMix(db, r),
		cityMix(db, r, ctx.locale),
		shipSpeed(db, r),
		shipSpeed(db, r.prev),
	]);
	const [prevProducts, prevVariants] = await Promise.all([
		previousOf(
			db,
			r.prev,
			"product_id",
			products.map((p) => p.product_id),
		),
		previousOf(
			db,
			r.prev,
			"variant_id",
			variants.map((v) => v.variant_id),
		),
	]);
	return { cur, prev, days, prevDays, products, variants, payments, couriers, vouchers, buyers, cities, speed, prevSpeed, prevProducts, prevVariants };
}
export type SalesReport = Awaited<ReturnType<typeof salesReport>>;

/* ---------- CSV ---------- */

export const dailyCsv = (days: DayPoint[], ctx: ReportCtx) =>
	toCsv([
		[t(ctx.locale, "reports.csv.day", { zone: ctx.timeZone }), t(ctx.locale, "reports.csv.orders"), t(ctx.locale, "reports.csv.revenue"), t(ctx.locale, "reports.csv.average")],
		...days.map((d) => [d.day, d.orders, d.revenue, averageOrder(d.revenue, d.orders)]),
	]);

const ORDER_CSV_KEYS = ["paid_at", "code", "buyer", "city", "courier", "method", "voucher", "items", "product_value", "discount", "revenue", "shipping", "total", "payment_status"] as const;

/** One row per paid order of the period. Buyer name and city only: no phone, email or fee. */
export async function ordersCsv(db: Db, s: Pick<Span, "start" | "end">, ctx: ReportCtx) {
	const rows = await all<{
		paid_at: string;
		code: string;
		customer_name: string;
		address_snapshot: string;
		courier_label: string | null;
		method: string | null;
		voucher_code: string | null;
		items: number;
		subtotal: number;
		discount: number;
		shipping_fee: number;
		shipping_discount: number;
		total: number;
		payment_status: string;
	}>(
		db,
		`SELECT o.paid_at, o.code, o.customer_name, o.address_snapshot, o.courier_label, o.voucher_code, o.subtotal, o.discount, o.shipping_fee, o.shipping_discount, o.total,
			o.payment_status, (SELECT sum(i.qty) FROM niaga_order_items i WHERE i.order_id = o.id) AS items,
			(SELECT p.method FROM niaga_payments p WHERE p.order_id = o.id AND p.status IN ('paid', 'refunded') ORDER BY p.id DESC LIMIT 1) AS method
		 FROM niaga_orders o WHERE ${PAID} AND ${IN_SPAN} ORDER BY o.paid_at, o.id`,
		s.start,
		s.end,
	);
	return toCsv([
		ORDER_CSV_KEYS.map((k) => t(ctx.locale, `reports.csv.order.${k}` as MessageKey, { zone: ctx.timeZone })),
		...rows.map((o) => {
			let city = "";
			try {
				city = cityOf(String(JSON.parse(o.address_snapshot).area_label ?? ""), ctx.locale);
			} catch {
				/* keep empty */
			}
			return [
				zonedDateTime(o.paid_at, ctx.timeZone),
				o.code,
				o.customer_name,
				city,
				o.courier_label,
				o.method,
				o.voucher_code,
				o.items,
				o.subtotal,
				o.discount,
				Math.max(0, o.subtotal - o.discount),
				Math.max(0, o.shipping_fee - o.shipping_discount),
				o.total,
				t(ctx.locale, `payment.status.${o.payment_status}` as MessageKey),
			];
		}),
	]);
}
