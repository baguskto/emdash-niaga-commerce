/**
 * The admin work queue ("Hari ini") and the order list with tabs by work stage, filter-aware counts and the next step
 * per order. Ported from FaRaQueen lib/admin.ts. Tab keys are English and stable; labels come from the catalogues
 * (FaRaQueen's "perlu kurir", "siap cetak", "siap dikirim", "bermasalah" are the Indonesian labels).
 */
import { all, first, type Db } from "./db.js";
import { GATEWAY_METHODS, gatewayMethod, type GatewayMethod } from "./fees/math.js";
import { t, type MessageKey } from "./i18n.js";
import { zonedDay } from "./time.js";

export interface OrderFilters {
	tab?: string;
	q?: string;
	from?: string;
	to?: string;
	/** "voucher" or "web" */
	source?: string;
	courier?: string;
	/** payment method family (fees GATEWAY_METHODS) */
	method?: string;
	/** "yes" or "no": the label of the live shipment printed or not */
	printed?: string;
	payment?: string;
	shipping?: string;
}

/** The order's live outbound shipment: newest, not a return, not cancelled or rejected by the courier. */
const LIVE_SHIPMENT = `(SELECT s.id FROM niaga_shipments s WHERE s.order_id = o.id AND s.kind != 'return' AND s.status NOT IN ('cancelled', 'rejected') ORDER BY s.id DESC LIMIT 1)`;
const PRINTED_AT = `(SELECT s.label_printed_at FROM niaga_shipments s WHERE s.id = ${LIVE_SHIPMENT})`;

/**
 * Tabs in the order the work happens: book the courier, print the label, hand the parcel over, then it travels and
 * arrives. Problems, unpaid and cancelled orders come after, because nothing in them is packing work.
 */
export const ORDER_TABS = [
	{ key: "needs_courier", where: "o.status IN ('paid', 'packing')", oldestFirst: true },
	{ key: "ready_to_print", where: `o.status = 'ready_to_ship' AND ${PRINTED_AT} IS NULL`, oldestFirst: true },
	{ key: "ready_to_ship", where: `o.status = 'ready_to_ship' AND ${PRINTED_AT} IS NOT NULL`, oldestFirst: true },
	{ key: "shipped", where: "o.status = 'shipped'", oldestFirst: false },
	{ key: "done", where: "o.status IN ('delivered', 'completed')", oldestFirst: false },
	{ key: "problem", where: "o.status = 'problem'", oldestFirst: true },
	{ key: "awaiting_payment", where: "o.status = 'pending_payment'", oldestFirst: false },
	{ key: "cancelled", where: "o.status IN ('cancelled', 'expired')", oldestFirst: false },
	{ key: "all", where: "1 = 1", oldestFirst: false },
] as const;
export type TabKey = (typeof ORDER_TABS)[number]["key"];

/** FaRaQueen's Indonesian tab names (bookmarks, links) land on the same tab. */
const TAB_ALIAS: Record<string, TabKey> = {
	"perlu-kurir": "needs_courier",
	"perlu-dikemas": "needs_courier",
	"siap-cetak": "ready_to_print",
	"siap-kirim": "ready_to_print",
	"siap-dikirim": "ready_to_ship",
	dikirim: "shipped",
	selesai: "done",
	bermasalah: "problem",
	"menunggu-bayar": "awaiting_payment",
	batal: "cancelled",
	semua: "all",
};
export const resolveTab = (key: string | null | undefined) => {
	const k = TAB_ALIAS[key ?? ""] ?? key;
	return ORDER_TABS.find((x) => x.key === k) ?? ORDER_TABS[0];
};
export const tabLabel = (key: TabKey, locale: string) => t(locale, `queue.tab.${key}` as MessageKey);

export const COURIER_NAME: Record<string, string> = { jne: "JNE", sicepat: "SiCepat", jnt: "J&T", anteraja: "AnterAja", idexpress: "ID Express", pos: "POS", tiki: "TIKI", ninja: "Ninja", gojek: "GoSend", grab: "GrabExpress", lion: "Lion Parcel", sap: "SAP" };
export const courierName = (code: string | null | undefined) => (code ? (COURIER_NAME[code] ?? code.toUpperCase()) : "-");

/** Raw payment method strings stored for paid orders, folded into the families the filter offers. */
async function methodStrings(db: Db, family: GatewayMethod) {
	const rows = await all<{ method: string | null; method_family: string | null }>(db, "SELECT DISTINCT method, method_family FROM niaga_payments WHERE status IN ('paid', 'refunded')");
	return rows.filter((r) => gatewayMethod(r.method, r.method_family) === family).map((r) => r.method);
}

export interface OrderRow {
	id: number;
	code: string;
	status: string;
	payment_status: string;
	shipping_status: string;
	customer_name: string;
	customer_phone: string;
	address_snapshot: string;
	total: number;
	currency: string;
	courier_code: string | null;
	courier_label: string | null;
	created_at: string;
	paid_at: string | null;
	note: string | null;
	voucher_code: string | null;
	access_token: string;
	items_text: string | null;
	qty: number | null;
	waybill: string | null;
	shipment_status: string | null;
	printed_at: string | null;
	pay_method: string | null;
	voucher_batch: string | null;
}

/** Search and filters (everything but the tab) as SQL, shared by the list and the tab counts. */
async function filterSql(db: Db, f: OrderFilters, timeZone: string) {
	const where: string[] = [];
	const params: unknown[] = [];
	const q = (f.q ?? "").trim();
	if (q) {
		const like = `%${q}%`;
		const digits = q.replace(/\D/g, "");
		where.push(
			`(o.code LIKE ? OR o.customer_name LIKE ? OR o.invoice_no LIKE ? OR EXISTS (SELECT 1 FROM niaga_shipments s WHERE s.order_id = o.id AND s.waybill LIKE ?)${digits.length >= 4 ? " OR o.customer_phone LIKE ?" : ""})`,
		);
		params.push(like, like, like, like);
		if (digits.length >= 4) params.push(`%${digits.replace(/^(62|0)/, "")}%`);
	}
	if (f.payment) {
		where.push("o.payment_status = ?");
		params.push(f.payment);
	}
	if (f.shipping) {
		where.push("o.shipping_status = ?");
		params.push(f.shipping);
	}
	if (f.source === "voucher") where.push("o.voucher_id IS NOT NULL");
	if (f.source === "web") where.push("o.voucher_id IS NULL");
	if (f.courier && /^[a-z0-9_-]{2,20}$/.test(f.courier)) {
		where.push("o.courier_code = ?");
		params.push(f.courier);
	}
	if (f.method && (GATEWAY_METHODS as readonly string[]).includes(f.method)) {
		const raw = await methodStrings(db, f.method as GatewayMethod);
		const nullable = raw.includes(null);
		const named = raw.filter((m): m is string => m != null);
		const parts = [...(named.length ? [`p.method IN (${named.map(() => "?").join(",")})`] : []), ...(nullable ? ["p.method IS NULL"] : [])];
		where.push(parts.length ? `EXISTS (SELECT 1 FROM niaga_payments p WHERE p.order_id = o.id AND p.status IN ('paid', 'refunded') AND (${parts.join(" OR ")}))` : "0 = 1");
		params.push(...named);
	}
	if (f.printed === "yes") where.push(`${PRINTED_AT} IS NOT NULL`);
	if (f.printed === "no") where.push(`${LIVE_SHIPMENT} IS NOT NULL AND ${PRINTED_AT} IS NULL`);
	// The date pickers mean calendar days in the store zone: 29 Nov in Jakarta runs from 28 Nov 17:00 to 29 Nov 16:59:59 UTC.
	const from = zonedDay(f.from, timeZone);
	const to = zonedDay(f.to, timeZone);
	if (from) {
		where.push("o.created_at >= ?");
		params.push(from.start);
	}
	if (to) {
		where.push("o.created_at <= ?");
		params.push(to.end);
	}
	return { where, params };
}

/** Orders per tab, with the same search and filters as the list, so a search shows which tab holds the match. */
export async function tabCounts(db: Db, f: OrderFilters, timeZone: string): Promise<Record<TabKey, number>> {
	const { where, params } = await filterSql(db, f, timeZone);
	const extra = where.length ? ` AND ${where.join(" AND ")}` : "";
	const row = await first<Record<string, number>>(db, `SELECT ${ORDER_TABS.map((x) => `(SELECT count(*) FROM niaga_orders o WHERE ${x.where}${extra}) AS "${x.key}"`).join(", ")}`, ...ORDER_TABS.flatMap(() => params));
	return (row ?? {}) as Record<TabKey, number>;
}

export async function listOrders(db: Db, f: OrderFilters, timeZone: string, limit = 200): Promise<OrderRow[]> {
	const tab = resolveTab(f.tab);
	const { where: filters, params } = await filterSql(db, f, timeZone);
	const where = [tab.where, ...filters];
	const order = tab.oldestFirst ? "COALESCE(o.paid_at, o.created_at) ASC" : "o.created_at DESC";
	return all<OrderRow>(
		db,
		`SELECT o.id, o.code, o.status, o.payment_status, o.shipping_status, o.customer_name, o.customer_phone, o.address_snapshot, o.total, o.currency,
			o.courier_code, o.courier_label, o.created_at, o.paid_at, o.note, o.voucher_code, o.access_token,
			(SELECT group_concat(i.name || CASE WHEN i.option_label IS NOT NULL AND i.option_label != '' THEN ' (' || i.option_label || ')' ELSE '' END || ' x' || i.qty, '; ') FROM niaga_order_items i WHERE i.order_id = o.id) AS items_text,
			(SELECT sum(qty) FROM niaga_order_items i WHERE i.order_id = o.id) AS qty,
			(SELECT waybill FROM niaga_shipments s WHERE s.id = ${LIVE_SHIPMENT}) AS waybill,
			(SELECT status FROM niaga_shipments s WHERE s.id = ${LIVE_SHIPMENT}) AS shipment_status,
			${PRINTED_AT} AS printed_at,
			(SELECT p.method FROM niaga_payments p WHERE p.order_id = o.id AND p.status IN ('paid', 'refunded') ORDER BY p.id DESC LIMIT 1) AS pay_method,
			(SELECT b.name FROM niaga_vouchers v JOIN niaga_voucher_batches b ON b.id = v.batch_id WHERE v.id = o.voucher_id) AS voucher_batch
		 FROM niaga_orders o WHERE ${where.join(" AND ")} ORDER BY ${order}, o.id LIMIT ?`,
		...params,
		Math.min(limit, 500),
	);
}

/** Couriers that appear on orders, for the filter (only real options, never an empty choice). */
export const courierOptions = (db: Db) =>
	all<{ code: string }>(db, "SELECT DISTINCT courier_code AS code FROM niaga_orders WHERE courier_code IS NOT NULL ORDER BY courier_code").then((rows) => rows.map((r) => ({ code: r.code, name: courierName(r.code) })));

export type StepKind = "ship" | "print" | "handover" | "complete" | "problem" | "remind" | "check" | "view";

/** The one thing to do next with an order in this state, shown as the row's primary action and on the order page. */
export function nextStep(o: { status: string; printed_at?: string | null; waybill?: string | null; shipment_status?: string | null }): StepKind {
	switch (o.status) {
		case "paid":
		case "packing":
			return o.shipment_status === "needs_check" ? "check" : "ship";
		case "ready_to_ship":
			if (!o.waybill) return "view";
			return o.printed_at ? "handover" : "print";
		case "delivered":
			return "complete";
		case "problem":
			return "problem";
		case "pending_payment":
			return "remind";
		default:
			return "view";
	}
}

export const stepText = (kind: StepKind, locale: string) => ({ label: t(locale, `queue.step.${kind}` as MessageKey), hint: t(locale, `queue.step_hint.${kind}` as MessageKey) });

/** A problem order that already has an open return or failed-delivery case is counted once, under Returns. */
const NO_CASE = "NOT EXISTS (SELECT 1 FROM niaga_returns r WHERE r.order_id = o.id AND r.status NOT IN ('resolved', 'cancelled'))";

export interface QueueItem {
	key: "courier" | "print" | "ship" | "problem" | "returns" | "low_stock";
	count: number;
	oldest: string | null;
	/** Admin page and query that lists these items. */
	page: string;
}

/** "Today": counts for the admin home, each with the age of its oldest item, linking to the filtered list. */
export async function workQueue(db: Db, opts: { lowStockThreshold: number }): Promise<{ items: QueueItem[]; waitingPayment: number }> {
	const w = Object.fromEntries(ORDER_TABS.map((x) => [x.key, x.where])) as Record<TabKey, string>;
	const r = (await first<Record<string, number | string | null>>(
		db,
		`SELECT
			(SELECT count(*) FROM niaga_orders o WHERE ${w.needs_courier}) AS courier, (SELECT min(COALESCE(o.paid_at, o.created_at)) FROM niaga_orders o WHERE ${w.needs_courier}) AS courier_at,
			(SELECT count(*) FROM niaga_orders o WHERE ${w.ready_to_print}) AS print, (SELECT min(COALESCE(o.paid_at, o.created_at)) FROM niaga_orders o WHERE ${w.ready_to_print}) AS print_at,
			(SELECT count(*) FROM niaga_orders o WHERE ${w.ready_to_ship}) AS ship, (SELECT min(COALESCE(o.paid_at, o.created_at)) FROM niaga_orders o WHERE ${w.ready_to_ship}) AS ship_at,
			(SELECT count(*) FROM niaga_orders o WHERE ${w.problem} AND ${NO_CASE}) AS problem, (SELECT min(o.updated_at) FROM niaga_orders o WHERE ${w.problem} AND ${NO_CASE}) AS problem_at,
			(SELECT count(*) FROM niaga_returns WHERE status NOT IN ('resolved', 'cancelled')) AS returns, (SELECT min(created_at) FROM niaga_returns WHERE status NOT IN ('resolved', 'cancelled')) AS returns_at,
			(SELECT count(*) FROM niaga_variants v JOIN niaga_products p ON p.id = v.product_id WHERE p.status = 'active' AND v.status = 'active'
				AND v.stock - v.reserved <= COALESCE(v.low_stock_threshold, ?)) AS low_stock,
			(SELECT count(*) FROM niaga_orders o WHERE ${w.awaiting_payment}) AS waiting`,
		opts.lowStockThreshold,
	))!;
	const n = (k: string) => Number(r[k] ?? 0);
	const at = (k: string) => (r[k] as string | null) ?? null;
	return {
		waitingPayment: n("waiting"),
		items: [
			{ key: "courier", count: n("courier"), oldest: at("courier_at"), page: "/orders?tab=needs_courier" },
			{ key: "print", count: n("print"), oldest: at("print_at"), page: "/orders?tab=ready_to_print" },
			{ key: "ship", count: n("ship"), oldest: at("ship_at"), page: "/orders?tab=ready_to_ship" },
			{ key: "problem", count: n("problem"), oldest: at("problem_at"), page: "/orders?tab=problem" },
			{ key: "returns", count: n("returns"), oldest: at("returns_at"), page: "/returns" },
			{ key: "low_stock", count: n("low_stock"), oldest: null, page: "/products?stock=low" },
		],
	};
}

/** "20 hours" / "3 days" since an ISO time, for queue ages. */
export function ageText(iso: string | null | undefined, locale: string, now = Date.now()) {
	if (!iso) return "";
	const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
	if (min < 60) return t(locale, "age.minutes", { n: min });
	const h = Math.round(min / 60);
	if (h < 48) return t(locale, "age.hours", { n: h });
	return t(locale, "age.days", { n: Math.round(h / 24) });
}

/** Full order detail for the admin order page. */
export async function orderDetail(db: Db, id: number) {
	const order = await first<Record<string, unknown> & { id: number; code: string }>(db, "SELECT * FROM niaga_orders WHERE id = ?", id);
	if (!order) return null;
	const [items, events, shipments, payments, returns, refunds, tracking] = await Promise.all([
		all(db, "SELECT * FROM niaga_order_items WHERE order_id = ? ORDER BY id", id),
		all(db, "SELECT type, key, params, message, actor, created_at FROM niaga_order_events WHERE order_id = ? ORDER BY created_at, id", id),
		all(db, "SELECT id, kind, provider, claim_key, provider_shipment_id, courier_code, courier_service, waybill, tracking_url, status, provider_status, price, label_printed_at, label_print_count, created_at FROM niaga_shipments WHERE order_id = ? ORDER BY id", id),
		all(db, "SELECT id, provider, provider_invoice_id, link, status, method, method_family, amount, fee, paid_at, last_checked_at, created_at FROM niaga_payments WHERE order_id = ? ORDER BY id", id),
		all(db, "SELECT * FROM niaga_returns WHERE order_id = ? ORDER BY id", id),
		all(db, "SELECT id, via, amount, status, provider_refund_id, created_at FROM niaga_refunds WHERE order_id = ? ORDER BY id", id),
		all(db, "SELECT t.shipment_id, t.status, t.note, t.happened_at FROM niaga_tracking_events t JOIN niaga_shipments s ON s.id = t.shipment_id WHERE s.order_id = ? ORDER BY t.happened_at", id),
	]);
	return { order, items, events, shipments, payments, returns, refunds, tracking };
}
