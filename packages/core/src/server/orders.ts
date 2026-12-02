/**
 * Orders and their payment state. Ported from FaRaQueen lib/orders.ts and checkout.ts releaseOrder, with the audit
 * fixes kept: every statement of a state change is guarded on the order still being in the state it was read in, and
 * the guard flips in the last statement of the same batch, so a webhook, its replay, the cron re-check and an admin
 * click can race safely (audit H2: a late payment takes stock again instead of eating other buyers' reservations).
 */
import type { PaymentProvider } from "emdash-niaga-commerce-contracts";
import { all, changes, first, stmt, type Db, type DbResult, type DbStatement } from "./db.js";
import { eventStmt } from "./events.js";
import { gatewayMethod } from "./fees/math.js";
import { formatMoney, t, type MessageKey, type Params } from "./i18n.js";
import type { Bound } from "./providers.js";
import type { StoreSettings } from "./settings.js";
import { nowIso, zonedMonth } from "./time.js";

export interface Order {
	id: number;
	code: string;
	access_token: string;
	customer_id: number;
	customer_name: string;
	customer_phone: string;
	customer_email: string | null;
	locale: string;
	address_snapshot: string;
	status: string;
	payment_status: string;
	shipping_status: string;
	currency: string;
	subtotal: number;
	discount: number;
	shipping_fee: number;
	shipping_discount: number;
	tax: number;
	total: number;
	weight_grams: number;
	voucher_id: number | null;
	voucher_code: string | null;
	payment_provider: string | null;
	shipping_provider: string | null;
	courier_code: string | null;
	courier_service: string | null;
	courier_label: string | null;
	courier_eta: string | null;
	note: string | null;
	admin_note: string | null;
	source: string | null;
	invoice_no: string | null;
	reservation_expires_at: string | null;
	account_id: number | null;
	account_link: "checkout" | "email" | "order_link" | null;
	account_linked_at: string | null;
	created_at: string;
	paid_at: string | null;
	packed_at: string | null;
	shipped_at: string | null;
	delivered_at: string | null;
	updated_at: string;
}

export interface OrderItem {
	id: number;
	order_id: number;
	product_id: number;
	variant_id: number;
	sku: string;
	name: string;
	option_label: string | null;
	unit_price: number;
	qty: number;
	weight_grams: number;
	media_id: string | null;
	image_url: string | null;
}

export interface AddressSnapshot {
	recipient: string;
	phone: string;
	line1: string;
	area_id: string | null;
	area_label: string;
	postal_code: string | null;
	country: string;
}

export const parseAddress = (o: Pick<Order, "address_snapshot">) => ({ country: "ID", ...JSON.parse(o.address_snapshot) }) as AddressSnapshot;

export const ORDER_STATUSES = ["pending_payment", "paid", "packing", "ready_to_ship", "shipped", "delivered", "completed", "cancelled", "expired", "problem"] as const;
export const PAYMENT_STATUSES = ["unpaid", "paid", "expired", "refunded", "partially_refunded"] as const;
export const SHIPPING_STATUSES = ["none", "booked", "picked_up", "in_transit", "delivered", "failed", "returning", "returned", "cancelled"] as const;

export type Tone = "warn" | "success" | "info" | "danger" | "muted";
export const ORDER_TONE: Record<string, Tone> = {
	pending_payment: "warn",
	paid: "success",
	packing: "info",
	ready_to_ship: "info",
	shipped: "info",
	delivered: "success",
	completed: "success",
	cancelled: "muted",
	expired: "muted",
	problem: "danger",
};

/** Admin label ("Perlu kurir": the shop's next task) and buyer label ("Dibayar"). */
export const orderStatusLabel = (status: string, locale: string, audience: "admin" | "buyer" = "admin") =>
	t(locale, `order.${audience === "buyer" ? "buyer_status" : "status"}.${status}` as MessageKey);
export const paymentStatusLabel = (status: string, locale: string) => t(locale, `payment.status.${status}` as MessageKey);
export const shippingStatusLabel = (status: string, locale: string) => t(locale, `shipping.status.${status}` as MessageKey);

export const getOrderByCode = (db: Db, code: string) => first<Order>(db, "SELECT * FROM niaga_orders WHERE code = ?", code.trim().toUpperCase());
export const getOrder = (db: Db, id: number) => first<Order>(db, "SELECT * FROM niaga_orders WHERE id = ?", id);
export const getOrderItems = (db: Db, orderId: number) => all<OrderItem>(db, "SELECT * FROM niaga_order_items WHERE order_id = ? ORDER BY id", orderId);

/** A timeline row, rendered in the store locale now and kept as key + params so the admin can re-render it. */
export function timelineStmt(db: Db, e: { orderId: number; type: string; key: MessageKey; params?: Params; actor: string; now: string; locale: string; guard?: string }): DbStatement {
	return stmt(
		db,
		`INSERT INTO niaga_order_events (order_id, type, message, key, params, actor, created_at) SELECT ?, ?, ?, ?, ?, ?, ? ${e.guard ? `WHERE ${e.guard}` : ""}`,
		e.orderId,
		e.type,
		t(e.locale, e.key, e.params),
		e.key,
		e.params && Object.keys(e.params).length ? JSON.stringify(e.params) : null,
		e.actor,
		e.now,
	);
}

/** Same, for an order known only by code inside a batch that creates it. */
export function timelineStmtSql(db: Db, e: { orderCode: string; type: string; key: MessageKey; params?: Params; actor: string; now: string; locale: string; whenChanged?: boolean }): DbStatement {
	return stmt(
		db,
		`INSERT INTO niaga_order_events (order_id, type, message, key, params, actor, created_at)
		 SELECT id, ?, ?, ?, ?, ?, ? FROM niaga_orders WHERE code = ? ${e.whenChanged ? "AND changes() > 0" : ""}`,
		e.type,
		t(e.locale, e.key, e.params),
		e.key,
		e.params && Object.keys(e.params).length ? JSON.stringify(e.params) : null,
		e.actor,
		e.now,
		e.orderCode,
	);
}

/** Timeline row only when the previous statement of the batch changed a row (for conditional status moves). */
export function timelineIfChanged(db: Db, e: { orderId: number; type: string; key: MessageKey; params?: Params; actor: string; now: string; locale: string }): DbStatement {
	return stmt(
		db,
		"INSERT INTO niaga_order_events (order_id, type, message, key, params, actor, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0",
		e.orderId,
		e.type,
		t(e.locale, e.key, e.params),
		e.key,
		e.params && Object.keys(e.params).length ? JSON.stringify(e.params) : null,
		e.actor,
		e.now,
	);
}

export interface Reason {
	key: MessageKey;
	params?: Params;
}

/**
 * Releases reserved stock and the voucher use of an unpaid order (expired or cancelled). Every statement is guarded by
 * payment_status = 'unpaid' and status = 'pending_payment', and the guard flips last, so running it twice (cron and
 * webhook racing) is a no-op. Returns true when this call did the release.
 */
export async function releaseOrder(db: Db, orderId: number, status: "expired" | "cancelled", reason: Reason, ctx: { now?: string; locale: string; actor?: string }) {
	const now = ctx.now ?? nowIso();
	const id = Number(orderId);
	const guard = `(SELECT payment_status FROM niaga_orders WHERE id = ${id}) = 'unpaid' AND (SELECT status FROM niaga_orders WHERE id = ${id}) = 'pending_payment'`;
	const order = await first<{ code: string }>(db, "SELECT code FROM niaga_orders WHERE id = ?", id);
	if (!order) return false;
	const items = await all<{ variant_id: number; qty: number }>(db, "SELECT variant_id, qty FROM niaga_order_items WHERE order_id = ?", id);
	const res = await db.batch([
		...items.map((i) => stmt(db, `UPDATE niaga_variants SET reserved = max(0, reserved - ?) WHERE id = ? AND ${guard}`, i.qty, i.variant_id)),
		stmt(db, `UPDATE niaga_voucher_redemptions SET status = 'released', use_slot = NULL, updated_at = ? WHERE order_id = ? AND status = 'reserved' AND ${guard}`, now, id),
		stmt(db, `UPDATE niaga_payments SET status = 'expired', updated_at = ? WHERE order_id = ? AND status = 'open' AND ${guard}`, now, id),
		timelineStmt(db, { orderId: id, type: status, key: reason.key, params: reason.params, actor: ctx.actor ?? "system", now, locale: ctx.locale, guard }),
		eventStmt(db, { type: status === "expired" ? "order.expired" : "order.cancelled", data: { orderId: String(id), orderCode: order.code, reason: t("en", reason.key, reason.params) }, actor: ctx.actor ?? "system", now, guard }),
		stmt(
			db,
			`UPDATE niaga_orders SET status = ?, payment_status = CASE WHEN ? = 'expired' THEN 'expired' ELSE payment_status END, reservation_expires_at = NULL, updated_at = ?
			 WHERE id = ? AND payment_status = 'unpaid' AND status = 'pending_payment'`,
			status,
			status,
			now,
			id,
		),
	]);
	return changes(res[res.length - 1]) > 0;
}

/**
 * The statement that records an order's fee rates as it is marked paid (operator fee module, fee-store.ts). `guard` is
 * the batch's "still unpaid" condition, so the snapshot is written exactly when the order flips to paid.
 */
export const feeSnapshotStmt = (db: Db, orderId: number, method: string | null | undefined, family: string | null | undefined, paidAt: string, now: string, guard: string) => {
	const m = gatewayMethod(method, family);
	return stmt(
		db,
		`INSERT OR IGNORE INTO niaga_order_fees (order_id, rate_id, operator_pct, vat_pct, gateway_bearer, gateway_method, gateway_pct, gateway_flat, source, created_at)
		 SELECT ?, r.id, r.operator_pct, CASE WHEN r.vat_enabled = 1 THEN r.vat_pct ELSE 0 END, r.gateway_bearer, ?,
			COALESCE(json_extract(r.gateway, '$.' || ? || '.pct'), json_extract(r.gateway, '$.other.pct'), 0),
			COALESCE(json_extract(r.gateway, '$.' || ? || '.flat'), json_extract(r.gateway, '$.other.flat'), 0), 'payment', ?
		 FROM niaga_fee_rates r WHERE r.effective_from <= ? AND ${guard} ORDER BY r.effective_from DESC, r.id DESC LIMIT 1`,
		orderId,
		m,
		m,
		m,
		now,
		paidAt,
	);
};

export type PaidResult = "paid" | "already" | "late_paid" | "late_paid_no_stock" | "not_found";

export interface PaidInfo {
	/** Provider channel ("QRIS", "VA_BCA"). */
	method?: string;
	/** Contracts PaymentMethodFamily. */
	family?: string;
	paidAt?: string;
	trxId?: string;
	actor?: string;
}

export interface OrderCtx {
	settings: Pick<StoreSettings, "locale" | "invoicePrefix">;
	now?: string;
}

/**
 * Marks an order paid. An order still holding its reservation (pending_payment + unpaid) turns reserved units into sold
 * ones; an order whose reservation is gone (expired, or cancelled by the admin while the invoice was still payable)
 * takes stock again instead, so other buyers' reservations are never touched (audit H2). When the stock is gone the
 * money is still recorded and the order is flagged for the admin, never shipped blind.
 */
export async function markOrderPaid(db: Db, orderId: number, info: PaidInfo, ctx: OrderCtx, attempt = 0): Promise<PaidResult> {
	const now = ctx.now ?? nowIso();
	const locale = ctx.settings.locale.defaultLocale;
	const order = await getOrder(db, orderId);
	if (!order) return "not_found";
	if (order.payment_status === "paid" || order.payment_status === "refunded" || order.payment_status === "partially_refunded") return "already";
	// Both values come from CHECK-constrained columns; the whitelist keeps the interpolation obviously safe.
	if (!["unpaid", "expired"].includes(order.payment_status) || !/^[a-z_]+$/.test(order.status)) return "already";
	const items = await getOrderItems(db, orderId);
	const paidAt = info.paidAt ?? now;
	// Numbered by the store-time-zone month, the same calendar the printed invoice date uses (audit M4).
	const month = zonedMonth(paidAt, ctx.settings.locale.timeZone);
	const counterKey = `invoice:${month}`;
	const held = order.status === "pending_payment" && order.payment_status === "unpaid";
	const id = Number(orderId);
	const guard = `(SELECT payment_status FROM niaga_orders WHERE id = ${id}) = '${order.payment_status}' AND (SELECT status FROM niaga_orders WHERE id = ${id}) = '${order.status}'`;
	const actor = info.actor ?? "system";
	const methodText = info.method ? t(locale, "timeline.via", { method: info.method }) : "";
	const total = formatMoney(order.total, order.currency, locale);

	const common = (needsAttention: boolean) => [
		stmt(db, `UPDATE niaga_voucher_redemptions SET status = 'redeemed', updated_at = ? WHERE order_id = ? AND status != 'redeemed' AND ${guard}`, now, id),
		stmt(
			db,
			`UPDATE niaga_vouchers SET status = 'redeemed' WHERE id = ? AND ${guard} AND
				(SELECT count(*) FROM niaga_voucher_redemptions r WHERE r.voucher_id = niaga_vouchers.id AND r.status != 'released')
				>= (SELECT uses_per_code FROM niaga_voucher_batches b WHERE b.id = niaga_vouchers.batch_id)`,
			order.voucher_id ?? 0,
		),
		stmt(db, `UPDATE niaga_customers SET paid_orders_count = paid_orders_count + 1, first_order_at = COALESCE(first_order_at, ?), updated_at = ? WHERE id = ? AND ${guard}`, paidAt, now, order.customer_id),
		stmt(
			db,
			`UPDATE niaga_payments SET status = 'paid', method = COALESCE(?, method), method_family = COALESCE(?, method_family), paid_at = ?,
				provider_trx_id = COALESCE(?, provider_trx_id), updated_at = ? WHERE order_id = ? AND status IN ('open', 'expired') AND ${guard}`,
			info.method ?? null,
			info.family ?? null,
			paidAt,
			info.trxId ?? null,
			now,
			id,
		),
		stmt(db, `INSERT INTO niaga_counters (key, value) SELECT ?, 1 WHERE ${guard} ON CONFLICT(key) DO UPDATE SET value = value + 1`, counterKey),
		// The fee rates in force at the payment moment, kept for good.
		feeSnapshotStmt(db, id, info.method, info.family, paidAt, now, guard),
		eventStmt(db, {
			type: "order.paid",
			data: { orderId: String(id), orderCode: order.code, total: { amount: order.total, currency: order.currency }, ...(info.family ? { method: info.family } : {}), late: !held, needsAttention },
			actor,
			now,
			guard,
		}),
	];
	const flip = (status: string, key: MessageKey, params: Params) => [
		timelineStmt(db, { orderId: id, type: "paid", key, params, actor, now, locale, guard }),
		stmt(
			db,
			`UPDATE niaga_orders SET payment_status = 'paid', status = ?, paid_at = ?,
				invoice_no = (SELECT printf('%s/%s/%s/%04d', ?, ?, ?, value) FROM niaga_counters WHERE key = ?), reservation_expires_at = NULL, updated_at = ?
			 WHERE id = ? AND payment_status = ? AND status = ?`,
			status,
			paidAt,
			ctx.settings.invoicePrefix,
			month.slice(0, 4),
			month.slice(5, 7),
			counterKey,
			now,
			id,
			order.payment_status,
			order.status,
		),
	];
	const stockMoves = items.map((i) =>
		stmt(db, `INSERT INTO niaga_stock_movements (variant_id, delta, reason, ref, actor, created_at) SELECT ?, ?, 'sale', ?, ?, ? WHERE ${guard}`, i.variant_id, -i.qty, order.code, actor, now),
	);
	// The order changed between our read and the batch (the cron expired it, the admin cancelled it): read it again once.
	const settle = async (res: DbResult[], result: PaidResult): Promise<PaidResult> => {
		if (changes(res[res.length - 1]) > 0) return result;
		return attempt === 0 ? markOrderPaid(db, orderId, info, ctx, 1) : "already";
	};

	if (held) {
		const res = await db.batch([
			// Reserved units become sold units.
			...items.map((i) => stmt(db, `UPDATE niaga_variants SET stock = stock - ?, reserved = max(0, reserved - ?) WHERE id = ? AND ${guard}`, i.qty, i.qty, i.variant_id)),
			...stockMoves,
			...common(false),
			...flip("paid", "timeline.paid", { method: methodText, total }),
		]);
		return settle(res, "paid");
	}
	// Paid after the reservation was released: the money is real, so take it, and take stock again if it is still there.
	const why = t(locale, order.status === "cancelled" ? "timeline.late_after_cancel" : "timeline.late_after_expiry");
	try {
		const res = await db.batch([
			...items.map((i) => stmt(db, `UPDATE niaga_variants SET stock = stock - ? WHERE id = ? AND ${guard}`, i.qty, i.variant_id)),
			...stockMoves,
			...common(false),
			...flip("paid", order.status === "cancelled" ? "timeline.late_paid_check_buyer" : "timeline.late_paid", { why, method: methodText, total }),
		]);
		return settle(res, "late_paid");
	} catch {
		const res = await db.batch([...common(true), ...flip("problem", "timeline.late_paid_no_stock", { why, method: methodText, total })]);
		return settle(res, "late_paid_no_stock");
	}
}

export type ReconcileResult = { result: "no_invoice" } | { result: "not_paid"; status: string } | { result: "amount_mismatch" } | { result: PaidResult };

/**
 * Asks the payment provider for the truth about an order's invoice and applies it. Used by the webhook consumer, the
 * expiry cron, the buyer's status page poll and the admin "Re-check" button. A token-trusted webhook body is never
 * believed on its own (Mayar does not sign its webhooks).
 */
export async function reconcilePayment(db: Db, payment: Bound<PaymentProvider>, orderId: number, ctx: OrderCtx & { actor?: string }): Promise<ReconcileResult> {
	const now = ctx.now ?? nowIso();
	const p = await first<{ id: number; provider_invoice_id: string; amount: number; currency: string; status: string }>(
		db,
		"SELECT id, provider_invoice_id, amount, currency, status FROM niaga_payments WHERE order_id = ? AND provider = ? ORDER BY id DESC LIMIT 1",
		orderId,
		payment.provider.id,
	);
	if (!p?.provider_invoice_id) return { result: "no_invoice" };
	const snap = await payment.provider.getPayment(payment.rt, p.provider_invoice_id);
	await stmt(db, "UPDATE niaga_payments SET last_checked_at = ? WHERE id = ?", now, p.id).run();
	if (snap.status !== "paid") return { result: "not_paid", status: snap.status };
	if (snap.amount.amount !== p.amount || snap.amount.currency !== p.currency) {
		const locale = ctx.settings.locale.defaultLocale;
		await timelineStmt(db, {
			orderId,
			type: "payment_mismatch",
			key: "timeline.payment_mismatch",
			params: { provider: payment.provider.label, paid: formatMoney(snap.amount.amount, snap.amount.currency, locale), billed: formatMoney(p.amount, p.currency, locale) },
			actor: ctx.actor ?? "system",
			now,
			locale,
		}).run();
		return { result: "amount_mismatch" };
	}
	return {
		result: await markOrderPaid(
			db,
			orderId,
			{ method: snap.method?.channel, family: snap.method?.family, paidAt: snap.paidAt, trxId: snap.transactionId, actor: ctx.actor ?? "system" },
			{ ...ctx, now },
		),
	};
}

export type PaymentResolver = (providerId: string) => Promise<Bound<PaymentProvider> | null> | Bound<PaymentProvider> | null;

/**
 * Cron: unpaid orders past their reservation are re-checked once with the provider (a lost webhook), then expired, and
 * the invoice is closed where the provider can (audit L4), so a late payment cannot land.
 */
export async function expireStaleOrders(db: Db, payments: PaymentResolver, ctx: OrderCtx & { limit?: number }) {
	const now = ctx.now ?? nowIso();
	const stale = await all<{ id: number; payment_provider: string | null }>(
		db,
		`SELECT id, payment_provider FROM niaga_orders WHERE status = 'pending_payment' AND payment_status = 'unpaid'
		 AND reservation_expires_at < ? ORDER BY reservation_expires_at LIMIT ?`,
		now,
		ctx.limit ?? 25,
	);
	const out = { paid: 0, expired: 0, errors: 0 };
	for (const { id, payment_provider } of stale) {
		try {
			const payment = payment_provider ? await payments(payment_provider) : null;
			const r = payment ? await reconcilePayment(db, payment, id, { ...ctx, now, actor: "cron" }).catch(() => ({ result: "error" as const })) : { result: "no_provider" as const };
			if (r.result === "paid" || r.result === "late_paid" || r.result === "late_paid_no_stock") {
				out.paid++;
				continue;
			}
			if (await releaseOrder(db, id, "expired", { key: "timeline.expired" }, { now, locale: ctx.settings.locale.defaultLocale, actor: "cron" })) {
				out.expired++;
				if (payment) await closeInvoice(db, payment, id);
			}
		} catch {
			out.errors++;
		}
	}
	return out;
}

/** Closes an open invoice at the provider when it can; best effort (the late-payment path covers the rest). */
export async function closeInvoice(db: Db, payment: Bound<PaymentProvider>, orderId: number) {
	if (!payment.provider.capabilities.cancelInvoice || !payment.provider.cancelInvoice) return false;
	const p = await first<{ provider_invoice_id: string | null }>(db, "SELECT provider_invoice_id FROM niaga_payments WHERE order_id = ? AND provider = ? ORDER BY id DESC LIMIT 1", orderId, payment.provider.id);
	if (!p?.provider_invoice_id) return false;
	try {
		await payment.provider.cancelInvoice(payment.rt, p.provider_invoice_id);
		return true;
	} catch (err) {
		payment.rt.log.warn("cancelInvoice failed", { orderId, error: String((err as Error)?.message ?? err).slice(0, 200) });
		return false;
	}
}

/** Admin cancel of an unpaid order: releases stock and voucher, closes the invoice where the provider can. */
export async function cancelOrder(db: Db, orderId: number, reason: string, actor: string, ctx: OrderCtx & { payment?: Bound<PaymentProvider> | null }) {
	const now = ctx.now ?? nowIso();
	const done = await releaseOrder(db, orderId, "cancelled", { key: "timeline.cancelled_by_admin", params: { reason: reason.trim().slice(0, 200) || "-" } }, { now, locale: ctx.settings.locale.defaultLocale, actor });
	if (done && ctx.payment) await closeInvoice(db, ctx.payment, orderId);
	return done;
}

/** Marks orders as being packed (paid -> packing). Returns how many changed. */
export async function markPacking(db: Db, orderIds: number[], actor: string, ctx: { now?: string; locale: string }) {
	const now = ctx.now ?? nowIso();
	let n = 0;
	for (const id of orderIds) {
		const r = await db.batch([
			stmt(db, "UPDATE niaga_orders SET status = 'packing', packed_at = COALESCE(packed_at, ?), updated_at = ? WHERE id = ? AND status = 'paid'", now, now, id),
			timelineIfChanged(db, { orderId: id, type: "packing", key: "timeline.packing", actor, now, locale: ctx.locale }),
		]);
		n += changes(r[0]);
	}
	return n;
}

export async function markCompleted(db: Db, orderId: number, actor: string, ctx: { now?: string; locale: string }) {
	const now = ctx.now ?? nowIso();
	const r = await db.batch([
		stmt(db, "UPDATE niaga_orders SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'delivered'", now, orderId),
		timelineIfChanged(db, { orderId, type: "completed", key: "timeline.completed", actor, now, locale: ctx.locale }),
	]);
	return changes(r[0]) > 0;
}
