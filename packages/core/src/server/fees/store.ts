/**
 * Operator fee data in D1: versioned rates, the operator's identity and billing settings, the per-order rate snapshot,
 * and the transaction lines of a period. Ported from FaRaQueen lib/fee-store.ts; the store time zone replaces WIB and
 * every label comes from the catalogues. The math lives in math.ts.
 */
import { all, audit, first, stmt, type Db, type DbStatement } from "../db.js";
import { dayLabel, monthLabel, NiagaError, t, type MessageKey } from "../i18n.js";
import { getSetting, saveSetting } from "../settings.js";
import { daysInclusive, lastDayOfMonth, nowIso, zonedDateTime, zonedDay, zonedToday } from "../time.js";
import { maskPhone, toCsv } from "../util.js";
import { GATEWAY_METHODS, refundLine, saleLine, snapshotFrom, type FeeLine, type FeeRates, type FeeSnapshot, type GatewayMethod, type GatewayTable } from "./math.js";

export interface FeeCtx {
	timeZone: string;
	locale: string;
	now?: string;
}

/* ---------- Rates ---------- */

interface RateRow {
	id: number;
	effective_from: string;
	operator_pct: number;
	vat_enabled: number;
	vat_pct: number;
	gateway_bearer: "brand" | "operator";
	gateway: string;
	note: string | null;
	created_by: string;
	created_at: string;
}

const parseRate = (r: RateRow): FeeRates => ({
	id: r.id,
	effectiveFrom: r.effective_from,
	operatorPct: r.operator_pct,
	vatEnabled: !!r.vat_enabled,
	vatPct: r.vat_pct,
	gatewayBearer: r.gateway_bearer,
	gateway: JSON.parse(r.gateway) as GatewayTable,
	note: r.note,
	createdBy: r.created_by,
	createdAt: r.created_at,
});

export const listRates = async (db: Db) => (await all<RateRow>(db, "SELECT * FROM niaga_fee_rates ORDER BY effective_from DESC, id DESC")).map(parseRate);

export async function rateAt(db: Db, iso: string): Promise<FeeRates> {
	const r =
		(await first<RateRow>(db, "SELECT * FROM niaga_fee_rates WHERE effective_from <= ? ORDER BY effective_from DESC, id DESC LIMIT 1", iso)) ??
		(await first<RateRow>(db, "SELECT * FROM niaga_fee_rates ORDER BY effective_from, id LIMIT 1"));
	if (!r) throw new Error("niaga_fee_rates is empty");
	return parseRate(r);
}

export interface RateInput {
	operatorPct: number;
	vatEnabled: boolean;
	vatPct: number;
	gatewayBearer: "brand" | "operator";
	gateway: GatewayTable;
	/** Calendar day (store zone) the rate starts; today or empty = from this moment. */
	effectiveDate?: string | null;
	note?: string | null;
}

const pctOk = (n: number) => Number.isFinite(n) && n >= 0 && n <= 100 && Math.abs(Math.round(n * 100) - n * 100) < 1e-6;

/**
 * Adds a rate version. It can only start now or on a later day, never in the past, so no order that was already paid
 * can fall under it; orders keep the rates of their payment moment (niaga_order_fees). Recorded in the audit log.
 */
export async function addRates(db: Db, input: RateInput, actor: string, ctx: Pick<FeeCtx, "timeZone" | "now">): Promise<FeeRates> {
	const now = ctx.now ?? nowIso();
	const bad = (key: MessageKey, params?: Record<string, string>) => new NiagaError("invalid", key, params);
	if (!pctOk(input.operatorPct)) throw bad("fees.invalid.operator_pct");
	if (!pctOk(input.vatPct)) throw bad("fees.invalid.vat_pct");
	if (!["brand", "operator"].includes(input.gatewayBearer)) throw bad("fees.invalid.bearer");
	for (const m of GATEWAY_METHODS) {
		const r = input.gateway?.[m];
		if (!r || !pctOk(r.pct) || !Number.isInteger(r.flat) || r.flat < 0 || r.flat > 1_000_000) throw bad("fees.invalid.gateway", { method: m });
	}
	let effective = now;
	if (input.effectiveDate) {
		const day = zonedDay(input.effectiveDate, ctx.timeZone);
		if (!day) throw bad("fees.invalid.date");
		const today = zonedDay(zonedToday(now, ctx.timeZone), ctx.timeZone)!;
		if (day.start < today.start) throw bad("fees.invalid.past");
		effective = day.start > now ? day.start : now;
	}
	const gateway = Object.fromEntries(GATEWAY_METHODS.map((m) => [m, { pct: input.gateway[m].pct, flat: input.gateway[m].flat }]));
	const res = await stmt(
		db,
		`INSERT INTO niaga_fee_rates (effective_from, operator_pct, vat_enabled, vat_pct, gateway_bearer, gateway, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		effective,
		input.operatorPct,
		input.vatEnabled ? 1 : 0,
		input.vatPct,
		input.gatewayBearer,
		JSON.stringify(gateway),
		input.note?.trim() || null,
		actor,
		now,
	).run();
	const id = Number(res.meta?.last_row_id);
	const rate = parseRate((await first<RateRow>(db, "SELECT * FROM niaga_fee_rates WHERE id = ?", id))!);
	await audit(db, actor, "fee_rates.add", "fee_rates", id, { effectiveFrom: effective, operatorPct: rate.operatorPct, vat: rate.vatEnabled ? rate.vatPct : 0, gatewayBearer: rate.gatewayBearer, gateway }, now);
	return rate;
}

/* ---------- Settings ---------- */

export interface OperatorIdentity {
	name: string;
	address: string;
	bankName: string;
	bankAccount: string;
	bankHolder: string;
	taxId: string;
	email: string;
	phone: string;
}
export interface BillingSettings {
	settlementMode: "deduct" | "separate";
	brandName: string;
	brandAddress: string;
	dueDays: number;
	notes: string;
}

export const DEFAULT_OPERATOR: OperatorIdentity = { name: "", address: "", bankName: "", bankAccount: "", bankHolder: "", taxId: "", email: "", phone: "" };
export const DEFAULT_BILLING: BillingSettings = { settlementMode: "deduct", brandName: "", brandAddress: "", dueDays: 7, notes: "" };

export const operatorIdentity = (db: Db) => getSetting(db, "fee.operator", DEFAULT_OPERATOR);
export const billingSettings = (db: Db) => getSetting(db, "fee.billing", DEFAULT_BILLING);

export async function saveOperatorIdentity(db: Db, v: Partial<OperatorIdentity>, actor: string, now = nowIso()) {
	const cur = await operatorIdentity(db);
	const next = { ...cur, ...Object.fromEntries(Object.entries(v).filter(([k, x]) => k in DEFAULT_OPERATOR && typeof x === "string").map(([k, x]) => [k, String(x).trim().slice(0, 300)])) };
	await saveSetting(db, "fee.operator", next, actor, now);
	return next as OperatorIdentity;
}

export async function saveBillingSettings(db: Db, v: Partial<BillingSettings>, actor: string, now = nowIso()) {
	const cur = await billingSettings(db);
	const next: BillingSettings = { ...cur, ...v };
	if (!["deduct", "separate"].includes(next.settlementMode)) throw new NiagaError("invalid", "fees.invalid.settlement");
	if (!Number.isInteger(next.dueDays) || next.dueDays < 0 || next.dueDays > 90) throw new NiagaError("invalid", "fees.invalid.due_days");
	await saveSetting(db, "fee.billing", next, actor, now);
	return next;
}

/* ---------- Per-order snapshot ---------- */

interface SnapshotRow {
	order_id: number;
	operator_pct: number;
	vat_pct: number;
	gateway_bearer: "brand" | "operator";
	gateway_method: GatewayMethod;
	gateway_pct: number;
	gateway_flat: number;
}
const parseSnapshot = (r: SnapshotRow): FeeSnapshot => ({
	operatorPct: r.operator_pct,
	vatPct: r.vat_pct,
	gatewayBearer: r.gateway_bearer,
	gatewayMethod: r.gateway_method,
	gatewayPct: r.gateway_pct,
	gatewayFlat: r.gateway_flat,
});

/**
 * Fills niaga_order_fees for paid orders that have none (paid before any rate row existed): the rate in force at their
 * payment moment. Safe to run any time; never touches a row.
 */
export async function ensureFeeSnapshots(db: Db, now = nowIso(), limit = 400) {
	const missing = await all<{ id: number; paid_at: string; method: string | null; family: string | null }>(
		db,
		`SELECT o.id, o.paid_at,
			(SELECT p.method FROM niaga_payments p WHERE p.order_id = o.id AND p.status IN ('paid','refunded') ORDER BY p.id DESC LIMIT 1) AS method,
			(SELECT p.method_family FROM niaga_payments p WHERE p.order_id = o.id AND p.status IN ('paid','refunded') ORDER BY p.id DESC LIMIT 1) AS family
		 FROM niaga_orders o WHERE o.paid_at IS NOT NULL AND o.payment_status IN ('paid','refunded','partially_refunded')
			AND NOT EXISTS (SELECT 1 FROM niaga_order_fees f WHERE f.order_id = o.id) ORDER BY o.paid_at LIMIT ?`,
		limit,
	);
	if (!missing.length) return 0;
	const stmts: DbStatement[] = [];
	for (const o of missing) {
		const rate = await rateAt(db, o.paid_at);
		const s = snapshotFrom(rate, o.method, o.family);
		stmts.push(
			stmt(
				db,
				`INSERT OR IGNORE INTO niaga_order_fees (order_id, rate_id, operator_pct, vat_pct, gateway_bearer, gateway_method, gateway_pct, gateway_flat, source, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'backfill', ?)`,
				o.id,
				rate.id,
				s.operatorPct,
				s.vatPct,
				s.gatewayBearer,
				s.gatewayMethod,
				s.gatewayPct,
				s.gatewayFlat,
				now,
			),
		);
	}
	await db.batch(stmts);
	return missing.length;
}

/* ---------- Periods (store zone) ---------- */

export type PeriodKey = "this_month" | "last_month" | "custom";
export interface Period {
	key: PeriodKey;
	from: string;
	to: string;
	start: string;
	end: string;
	label: string;
}

const PERIOD_ALIAS: Record<string, PeriodKey> = { "bulan-ini": "this_month", "bulan-lalu": "last_month" };

export function periodLabel(from: string, to: string, locale: string) {
	if (from.slice(8) === "01" && to === lastDayOfMonth(from.slice(0, 7))) return monthLabel(from.slice(0, 7), locale);
	return t(locale, "range.from_to", { from: dayLabel(from, locale), to: dayLabel(to, locale) });
}

/** The fee period: this month (default), last month, or a custom range of calendar days (at most 366). */
export function resolvePeriod(p: { period?: string | null; from?: string | null; to?: string | null }, ctx: FeeCtx): Period & { error?: string } {
	const now = ctx.now ?? nowIso();
	const today = zonedToday(now, ctx.timeZone);
	const thisMonth = today.slice(0, 7);
	const make = (key: PeriodKey, from: string, to: string): Period => ({
		key,
		from,
		to,
		start: zonedDay(from, ctx.timeZone)!.start,
		end: zonedDay(to, ctx.timeZone)!.end,
		label: periodLabel(from, to, ctx.locale),
	});
	const key = PERIOD_ALIAS[p.period ?? ""] ?? p.period;
	const fallback = () => make("this_month", `${thisMonth}-01`, lastDayOfMonth(thisMonth));
	if (key === "last_month") {
		const [y, m] = thisMonth.split("-").map(Number) as [number, number];
		const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
		return make("last_month", `${prev}-01`, lastDayOfMonth(prev));
	}
	if (key === "custom") {
		const from = zonedDay(p.from, ctx.timeZone);
		const to = zonedDay(p.to, ctx.timeZone);
		if (!from || !to) return { ...fallback(), error: t(ctx.locale, "range.error.missing") };
		if (from.start > to.start) return { ...fallback(), error: t(ctx.locale, "range.error.order") };
		if (daysInclusive(p.from!, p.to!) > 366) return { ...fallback(), error: t(ctx.locale, "range.error.too_long") };
		return make("custom", p.from!, p.to!);
	}
	return fallback();
}

/* ---------- Lines of a period ---------- */

interface SaleRow {
	id: number;
	code: string;
	paid_at: string;
	payment_status: string;
	customer_name: string;
	customer_phone: string;
	customer_email: string | null;
	subtotal: number;
	discount: number;
	shipping_fee: number;
	shipping_discount: number;
	total: number;
	method: string | null;
	method_family: string | null;
	gateway_actual: number | null;
	shipping_cost: number | null;
}

const SALE_COLUMNS = `o.id, o.code, o.paid_at, o.payment_status, o.customer_name, o.customer_phone, o.customer_email, o.subtotal, o.discount,
	o.shipping_fee, o.shipping_discount, o.total, p.method, p.method_family, p.fee AS gateway_actual,
	(SELECT sum(s.price) FROM niaga_shipments s WHERE s.order_id = o.id AND s.price IS NOT NULL AND s.status NOT IN ('cancelled', 'rejected')) AS shipping_cost`;
const PAID_PAYMENT = `LEFT JOIN niaga_payments p ON p.id = (SELECT id FROM niaga_payments WHERE order_id = o.id AND status IN ('paid', 'refunded') ORDER BY id DESC LIMIT 1)`;
/** Paid orders only; an order that was cancelled or expired and never paid has no paid_at and never counts. */
export const COUNTS = `o.paid_at IS NOT NULL AND o.payment_status IN ('paid', 'refunded', 'partially_refunded') AND o.status NOT IN ('cancelled', 'expired')`;

const toSale = (r: SaleRow) => ({
	orderId: r.id,
	code: r.code,
	paidAt: r.paid_at,
	method: r.method,
	methodFamily: r.method_family,
	paymentStatus: r.payment_status,
	customerName: r.customer_name,
	customerPhone: r.customer_phone,
	customerEmail: r.customer_email,
	subtotal: r.subtotal,
	discount: r.discount,
	shippingFee: r.shipping_fee,
	shippingDiscount: r.shipping_discount,
	total: r.total,
	gatewayActual: r.gateway_actual,
	shippingCost: r.shipping_cost,
});

async function snapshots(db: Db, ids: number[]): Promise<Map<number, FeeSnapshot>> {
	const out = new Map<number, FeeSnapshot>();
	for (let i = 0; i < ids.length; i += 90) {
		const chunk = ids.slice(i, i + 90);
		const rows = await all<SnapshotRow>(db, `SELECT * FROM niaga_order_fees WHERE order_id IN (${chunk.map(() => "?").join(",")})`, ...chunk);
		for (const r of rows) out.set(r.order_id, parseSnapshot(r));
	}
	return out;
}

/**
 * Every line of a period, oldest first: a sale line for each order paid in it and a negative line for each refund paid
 * out in it (by the date the case was closed with a refund).
 */
export async function loadFeeLines(db: Db, range: { start: string; end: string }, now = nowIso()): Promise<FeeLine[]> {
	await ensureFeeSnapshots(db, now);
	const sales = await all<SaleRow>(db, `SELECT ${SALE_COLUMNS} FROM niaga_orders o ${PAID_PAYMENT} WHERE ${COUNTS} AND o.paid_at >= ? AND o.paid_at <= ? ORDER BY o.paid_at, o.id`, range.start, range.end);
	const refunds = await all<SaleRow & { return_id: number; refund_amount: number; closed_at: string; refunded_before: number }>(
		db,
		`SELECT ${SALE_COLUMNS}, r.id AS return_id, r.refund_amount, r.closed_at,
			COALESCE((SELECT sum(r2.refund_amount) FROM niaga_returns r2 WHERE r2.order_id = r.order_id AND r2.resolution = 'refund' AND r2.refund_amount > 0
				AND (r2.closed_at < r.closed_at OR (r2.closed_at = r.closed_at AND r2.id < r.id))), 0) AS refunded_before
		 FROM niaga_returns r JOIN niaga_orders o ON o.id = r.order_id ${PAID_PAYMENT}
		 WHERE r.resolution = 'refund' AND r.refund_amount > 0 AND r.closed_at >= ? AND r.closed_at <= ? AND o.paid_at IS NOT NULL
		 ORDER BY r.closed_at, r.id`,
		range.start,
		range.end,
	);
	const snaps = await snapshots(db, [...new Set([...sales.map((s) => s.id), ...refunds.map((r) => r.id)])]);
	const snapFor = async (id: number, paidAt: string, method: string | null, family: string | null) => snaps.get(id) ?? snapshotFrom(await rateAt(db, paidAt), method, family);
	const lines: FeeLine[] = [];
	for (const s of sales) lines.push(saleLine(toSale(s), await snapFor(s.id, s.paid_at, s.method, s.method_family)));
	for (const r of refunds) {
		const base = Math.max(0, r.subtotal - r.discount);
		lines.push(
			refundLine(
				{ returnId: r.return_id, refundedAt: r.closed_at, amount: r.refund_amount, baseAlreadyRefunded: Math.min(base, r.refunded_before), sale: toSale(r) },
				await snapFor(r.id, r.paid_at, r.method, r.method_family),
			),
		);
	}
	return lines.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.key < b.key ? -1 : 1));
}

/* ---------- Table: filter, sort, page, CSV ---------- */

export interface LineFilters {
	method?: string;
	status?: string;
	/** "actual" or "estimate" */
	gateway?: string;
	q?: string;
}

export const SORT_KEYS = ["at", "code", "method", "collected", "feeBase", "gatewayFee", "operatorFee", "net", "status"] as const;
export type SortKey = (typeof SORT_KEYS)[number];

export function filterLines(lines: FeeLine[], f: LineFilters): FeeLine[] {
	const q = (f.q ?? "").trim().toUpperCase();
	return lines.filter(
		(l) =>
			(!f.method || l.method === f.method) &&
			(!f.status || l.status === f.status) &&
			(!f.gateway || (f.gateway === "actual" ? l.kind === "sale" && l.gatewayActual : f.gateway === "estimate" ? l.kind === "sale" && !l.gatewayActual : true)) &&
			(!q || l.code.toUpperCase().includes(q)),
	);
}

export function sortLines(lines: FeeLine[], key: string | null | undefined, dir: string | null | undefined): FeeLine[] {
	const k: SortKey = (SORT_KEYS as readonly string[]).includes(key ?? "") ? (key as SortKey) : "at";
	const sign = dir === "asc" ? 1 : -1;
	const val = (l: FeeLine): string | number => (k === "at" || k === "code" || k === "method" || k === "status" ? String(l[k]) : l[k]);
	return [...lines].sort((a, b) => {
		const x = val(a);
		const y = val(b);
		const c = x < y ? -1 : x > y ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
		return c * sign;
	});
}

export const PAGE_SIZE = 50;
export function paginate<T>(rows: T[], page: number, size = PAGE_SIZE) {
	const pages = Math.max(1, Math.ceil(rows.length / size));
	const p = Math.min(Math.max(1, Math.floor(page) || 1), pages);
	return { rows: rows.slice((p - 1) * size, p * size), page: p, pages, total: rows.length };
}

export const statusLabel = (s: FeeLine["status"], locale: string) => t(locale, `fees.status.${s}` as MessageKey);
export const methodLabel = (m: GatewayMethod, locale: string) => t(locale, `fees.method.${m}` as MessageKey);

export const maskEmail = (email: string | null | undefined) => {
	if (!email) return "";
	const [user, domain] = email.split("@");
	if (!domain || !user) return "•••";
	return `${user.slice(0, 2)}${"•".repeat(Math.max(3, user.length - 2))}@${domain}`;
};

export const maskedBuyer = (l: Pick<FeeLine, "buyer">) => ({ name: l.buyer.name, phone: /^\+\d{8,}$/.test(l.buyer.phone) ? maskPhone(l.buyer.phone) : "•••", email: maskEmail(l.buyer.email) });

const CSV_KEYS = ["date", "code", "kind", "method", "buyer", "phone", "email", "collected", "product_value", "discount", "fee_base", "shipping_collected", "gateway_fee", "gateway_source", "operator_fee", "vat", "fee_billed", "shipping_cost", "net", "status"] as const;

/** The table's columns, in the same order as the CSV, so the export is exactly what the screen shows. */
export const csvHeader = (locale: string, timeZone: string) => CSV_KEYS.map((k) => t(locale, `fees.csv.${k}` as MessageKey, { zone: timeZone }));

export function lineCsvRow(l: FeeLine, ctx: Pick<FeeCtx, "locale" | "timeZone">): (string | number)[] {
	const b = maskedBuyer(l);
	return [
		zonedDateTime(l.at, ctx.timeZone),
		l.code,
		t(ctx.locale, l.kind === "sale" ? "fees.kind.sale" : "fees.kind.refund"),
		l.methodRaw ?? l.method,
		b.name,
		b.phone,
		b.email,
		l.collected,
		l.productValue,
		l.discount,
		l.feeBase,
		l.shippingCollected,
		l.gatewayFee,
		l.kind === "refund" ? "-" : t(ctx.locale, l.gatewayActual ? "fees.gateway.actual" : "fees.gateway.estimate"),
		l.operatorFee,
		l.vat,
		l.feeBilled,
		l.shippingCostKnown ? l.shippingCost : "",
		l.net,
		statusLabel(l.status, ctx.locale),
	];
}

export const linesCsv = (lines: FeeLine[], ctx: Pick<FeeCtx, "locale" | "timeZone">) => toCsv([csvHeader(ctx.locale, ctx.timeZone), ...lines.map((l) => lineCsvRow(l, ctx))]);

/* ---------- Charts ---------- */

export function dailySeries(lines: FeeLine[], period: Pick<Period, "from" | "to">, ctx: Pick<FeeCtx, "timeZone" | "now">) {
	const today = zonedToday(ctx.now ?? nowIso(), ctx.timeZone);
	const last = period.to < today ? period.to : today;
	const days: { day: string; collected: number; fee: number }[] = [];
	for (let x = Date.parse(`${period.from}T00:00:00Z`); x <= Date.parse(`${last}T00:00:00Z`); x += 86_400_000) days.push({ day: new Date(x).toISOString().slice(0, 10), collected: 0, fee: 0 });
	const byDay = new Map(days.map((d) => [d.day, d]));
	for (const l of lines) {
		const d = byDay.get(zonedDateTime(l.at, ctx.timeZone).slice(0, 10));
		if (d) {
			d.collected += l.collected;
			d.fee += l.feeBilled;
		}
	}
	return days;
}

export function methodShare(lines: FeeLine[]) {
	const sales = lines.filter((l) => l.kind === "sale");
	const total = sales.reduce((s, l) => s + l.collected, 0);
	return GATEWAY_METHODS.map((m) => {
		const ls = sales.filter((l) => l.method === m);
		const amount = ls.reduce((s, l) => s + l.collected, 0);
		return { method: m, count: ls.length, amount, share: total ? amount / total : 0, gatewayFee: ls.reduce((s, l) => s + l.gatewayFee, 0) };
	})
		.filter((r) => r.count > 0)
		.sort((a, b) => b.amount - a.amount);
}
