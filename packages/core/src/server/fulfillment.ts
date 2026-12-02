/**
 * Shipping and after-sales: courier booking with a claim row, tracking, handover, returns and failed deliveries,
 * resends, refunds and the address edit before booking. Ported from FaRaQueen lib/fulfillment.ts and order-edit.ts with
 * the audit fixes kept: H4 (one booking per claim), M1 (a resend of restocked units takes them off the shelf again),
 * M2 (a case is resolved once) and M8 (clean text for couriers, address edits audited).
 */
import { isProviderError, type Address, type PaymentProvider, type ShipmentStatus, type ShippingProvider } from "emdash-niaga-commerce-contracts";
import { all, changes, first, isConstraint, run, stmt, type Db, type DbStatement } from "./db.js";
import { eventStmt } from "./events.js";
import { formatMoney, NiagaError, t, type MessageKey, type Params } from "./i18n.js";
import { destinationAddress, originAddress } from "./checkout.js";
import { getOrder, getOrderItems, parseAddress, timelineIfChanged, timelineStmt, type AddressSnapshot, type Order } from "./orders.js";
import type { Bound } from "./providers.js";
import type { StoreSettings } from "./settings.js";
import { cleanCourierText } from "./text.js";
import { addMinutes, nowIso } from "./time.js";
import { normalizePhone } from "./util.js";

export interface Shipment {
	id: number;
	order_id: number;
	kind: "outbound" | "resend" | "return";
	provider: string;
	claim_key: string;
	provider_shipment_id: string | null;
	courier_code: string | null;
	courier_service: string | null;
	waybill: string | null;
	tracking_url: string | null;
	status: string;
	provider_status: string | null;
	currency: string;
	price: number | null;
	label_data: string | null;
	label_printed_at: string | null;
	label_print_count: number;
	created_at: string;
	updated_at: string;
}

export interface FulfilmentCtx {
	settings: StoreSettings;
	now?: string;
}

const locale = (ctx: FulfilmentCtx) => ctx.settings.locale.defaultLocale;

/** Statuses that end a shipment: a new outbound booking may start after these. */
export const DEAD_SHIPMENT = ["cancelled", "rejected"];

export const activeShipment = (db: Db, orderId: number) =>
	first<Shipment>(db, "SELECT * FROM niaga_shipments WHERE order_id = ? AND kind != 'return' AND status NOT IN ('cancelled', 'rejected') ORDER BY id DESC LIMIT 1", orderId);

export const SHIPPABLE = ["paid", "packing"];

/** A booking claim older than this belongs to a request that died mid-call (tab closed during a bulk booking). */
export const BOOKING_STALE_MINUTES = 10;

export type BookResult = { ok: true; waybill?: string; shipmentId: number } | { ok: false; key: MessageKey; params?: Params };

/** The carrier already holds an order for this claim key (Biteship reference_id_used): never book again blindly. */
export const isDuplicateReference = (err: unknown) =>
	isProviderError(err) && err.code === "conflict" && (err.options.vendorCode === "reference_id_used" || /reference/i.test(String(err.options.vendorCode ?? "")));

/**
 * Books the courier for one order. Safe to call twice, also at the same time (double click, bulk booking in one tab and
 * a single booking in another): the order is first claimed with a 'booking' shipment row in one conditional INSERT, and
 * only the request that wins the claim calls the carrier. The claim key goes to the carrier as its idempotency key
 * (Biteship reference_id). A failed call removes the claim so the admin can retry; a claim left by a request that died
 * stops blocking after BOOKING_STALE_MINUTES, with a warning to check the carrier dashboard first. When the carrier
 * answers that the key is already used, the order IS booked there: the claim stays as 'needs_check' until the admin
 * checks the dashboard (and cancels there, or links it).
 */
export async function bookShipment(db: Db, shipping: Bound<ShippingProvider>, orderId: number, ctx: FulfilmentCtx & { kind?: "outbound" | "resend"; actor?: string }): Promise<BookResult> {
	const now = ctx.now ?? nowIso();
	const kind = ctx.kind ?? "outbound";
	const actor = ctx.actor ?? "admin";
	const lang = locale(ctx);
	const order = await getOrder(db, orderId);
	if (!order) return { ok: false, key: "shipment.order_not_found" };
	if (kind === "outbound" && !SHIPPABLE.includes(order.status)) return { ok: false, key: "shipment.not_shippable", params: { status: t(lang, `order.status.${order.status}` as MessageKey) } };
	if (!order.courier_code || !order.courier_service) return { ok: false, key: "shipment.no_courier" };

	const stale = await run(db, "DELETE FROM niaga_shipments WHERE order_id = ? AND status = 'booking' AND updated_at < ?", orderId, addMinutes(now, -BOOKING_STALE_MINUTES));
	if (changes(stale) > 0) {
		await timelineStmt(db, { orderId, type: "shipment_failed", key: "timeline.booking_stale", params: { provider: shipping.provider.label }, actor, now, locale: lang }).run();
	}
	const n = kind === "resend" ? ((await first<{ n: number }>(db, "SELECT count(*) AS n FROM niaga_shipments WHERE order_id = ? AND kind = 'resend'", orderId))?.n ?? 0) + 1 : 0;
	const claimKey = kind === "outbound" ? order.code : `${order.code}-R${n}`;
	// Outbound: no live shipment at all. Resend: the old shipment stays on record, only a second resend claim blocks.
	const blocking = kind === "outbound" ? "status NOT IN ('cancelled', 'rejected')" : "status IN ('booking', 'needs_check')";
	const claim = await run(
		db,
		`INSERT INTO niaga_shipments (order_id, kind, provider, claim_key, courier_code, courier_service, currency, status, created_at, updated_at)
		 SELECT ?, ?, ?, ?, ?, ?, ?, 'booking', ?, ? WHERE NOT EXISTS (SELECT 1 FROM niaga_shipments WHERE order_id = ? AND kind != 'return' AND ${blocking})`,
		orderId,
		kind,
		shipping.provider.id,
		claimKey,
		order.courier_code,
		order.courier_service,
		order.currency,
		now,
		now,
		orderId,
	);
	if (!changes(claim)) return { ok: false, key: "shipment.already_active" };
	const claimId = Number(claim.meta?.last_row_id);

	let booking;
	try {
		const items = await getOrderItems(db, orderId);
		const addr = parseAddress(order);
		// Buyer text without HTML or emoji: couriers refuse it (Biteship 406). The order keeps what the buyer typed.
		const destination: Address = destinationAddress(
			{ name: cleanCourierText(addr.recipient) || "-", phone: addr.phone, line1: cleanCourierText(addr.line1), areaId: addr.area_id, areaLabel: addr.area_label, postalCode: addr.postal_code, country: addr.country },
			shipping.provider.id,
			ctx.settings.locale.country,
			cleanCourierText(order.note) || null,
		);
		booking = await shipping.provider.book(shipping.rt, {
			idempotencyKey: claimKey,
			orderCode: order.code,
			courierCode: order.courier_code,
			serviceCode: order.courier_service,
			origin: originAddress(ctx.settings, shipping.provider.id),
			destination,
			items: items.map((i) => ({
				sku: i.sku,
				name: cleanCourierText(i.name).slice(0, 60) || i.sku,
				...(i.option_label ? { variantLabel: cleanCourierText(i.option_label) } : {}),
				quantity: i.qty,
				unitValue: { amount: i.unit_price, currency: order.currency },
				weightGrams: i.weight_grams,
			})),
			pickup: { kind: "now" },
			kind,
		});
	} catch (err) {
		if (isDuplicateReference(err)) {
			await db.batch([
				stmt(db, "UPDATE niaga_shipments SET status = 'needs_check', updated_at = ? WHERE id = ? AND status = 'booking'", now, claimId),
				timelineStmt(db, { orderId, type: "shipment_failed", key: "timeline.booking_duplicate", params: { provider: shipping.provider.label, reference: claimKey }, actor, now, locale: lang }),
			]);
			return { ok: false, key: "shipment.already_booked_check", params: { provider: shipping.provider.label, reference: claimKey } };
		}
		await db.batch([
			stmt(db, "DELETE FROM niaga_shipments WHERE id = ? AND status = 'booking'", claimId),
			timelineStmt(db, { orderId, type: "shipment_failed", key: "timeline.booking_failed", params: { error: String((err as Error)?.message ?? err).slice(0, 200) }, actor, now, locale: lang }),
		]);
		throw err;
	}
	await db.batch([
		stmt(
			db,
			`UPDATE niaga_shipments SET provider_shipment_id = ?, waybill = ?, tracking_url = ?, status = ?, provider_status = ?, price = ?, raw = ?, updated_at = ? WHERE id = ?`,
			booking.providerShipmentId,
			booking.waybill ?? null,
			booking.trackingUrl ?? null,
			booking.status,
			booking.providerStatus,
			booking.price?.amount ?? null,
			booking.raw ? JSON.stringify(booking.raw) : null,
			now,
			claimId,
		),
		stmt(
			db,
			`UPDATE niaga_orders SET status = CASE WHEN status IN ('paid','packing','problem') THEN 'ready_to_ship' ELSE status END, shipping_status = 'booked',
				packed_at = COALESCE(packed_at, ?), updated_at = ? WHERE id = ?`,
			now,
			now,
			orderId,
		),
		timelineStmt(db, {
			orderId,
			type: "shipment",
			key: kind === "resend" ? (booking.waybill ? "timeline.resend_booked_waybill" : "timeline.resend_booked") : booking.waybill ? "timeline.booked_waybill" : "timeline.booked",
			params: { courier: order.courier_label ?? order.courier_code, waybill: booking.waybill ?? "" },
			actor,
			now,
			locale: lang,
		}),
		eventStmt(db, {
			type: "shipment.booked",
			data: { orderId: String(orderId), orderCode: order.code, shipmentId: String(claimId), provider: shipping.provider.id, ...(booking.waybill ? { waybill: booking.waybill } : {}), kind },
			actor,
			now,
		}),
	]);
	return { ok: true, shipmentId: claimId, ...(booking.waybill ? { waybill: booking.waybill } : {}) };
}

/**
 * Cancels a booked shipment at the carrier (when it can) and frees the order to be booked again with the same claim
 * key. A 'needs_check' claim (carrier refused a duplicate reference) is released here once the admin has cancelled the
 * carrier's order in its dashboard.
 */
export async function cancelShipment(db: Db, shipping: Bound<ShippingProvider> | null, shipmentId: number, reason: string, actor: string, ctx: FulfilmentCtx) {
	const now = ctx.now ?? nowIso();
	const s = await first<Shipment>(db, "SELECT * FROM niaga_shipments WHERE id = ?", shipmentId);
	if (!s) throw new NiagaError("not_found", "shipment.not_found", {}, undefined, 404);
	if (DEAD_SHIPMENT.includes(s.status)) return false;
	if (s.status !== "needs_check" && s.status !== "booking") {
		if (!["confirmed", "allocated", "picking_up"].includes(s.status)) throw new NiagaError("invalid", "shipment.too_late_to_cancel");
		if (!shipping?.provider.cancel || !shipping.provider.capabilities.cancel || !s.provider_shipment_id) throw new NiagaError("invalid", "shipment.cancel_unsupported");
		await shipping.provider.cancel(shipping.rt, s.provider_shipment_id, reason || "cancelled by the store");
	}
	await db.batch([
		stmt(db, "UPDATE niaga_shipments SET status = 'cancelled', updated_at = ? WHERE id = ?", now, shipmentId),
		...(s.kind === "outbound"
			? [stmt(db, "UPDATE niaga_orders SET status = CASE WHEN status = 'ready_to_ship' THEN 'paid' ELSE status END, shipping_status = 'none', updated_at = ? WHERE id = ?", now, s.order_id)]
			: []),
		timelineStmt(db, { orderId: s.order_id, type: "shipment_cancelled", key: "timeline.shipment_cancelled", params: { reason: reason || "-" }, actor, now, locale: locale(ctx) }),
		eventStmt(db, { type: "shipment.cancelled", data: { orderId: String(s.order_id), shipmentId: String(shipmentId), reason: reason || "-" }, actor, now }),
	]);
	return true;
}

/** Contracts ShipmentStatus grouped into what the order and the buyer care about. */
const STATUS_MAP: Record<ShipmentStatus, { shipping: string; order?: string; rank: number }> = {
	booking: { shipping: "booked", rank: 0 },
	confirmed: { shipping: "booked", rank: 1 },
	allocated: { shipping: "booked", rank: 2 },
	picking_up: { shipping: "booked", rank: 3 },
	picked_up: { shipping: "picked_up", order: "shipped", rank: 4 },
	in_transit: { shipping: "in_transit", order: "shipped", rank: 5 },
	out_for_delivery: { shipping: "in_transit", order: "shipped", rank: 5 },
	on_hold: { shipping: "failed", order: "problem", rank: 6 },
	failed: { shipping: "failed", order: "problem", rank: 6 },
	rejected: { shipping: "failed", order: "problem", rank: 6 },
	cancelled: { shipping: "cancelled", order: "problem", rank: 6 },
	returning: { shipping: "returning", order: "problem", rank: 7 },
	returned: { shipping: "returned", order: "problem", rank: 8 },
	delivered: { shipping: "delivered", order: "delivered", rank: 9 },
};

export const trackingLabel = (status: string, lang: string) => (status in STATUS_MAP ? t(lang, `tracking.${status}` as MessageKey) : status);

export interface TrackingUpdate {
	provider: string;
	providerShipmentId: string;
	status: ShipmentStatus;
	providerStatus?: string;
	waybill?: string;
	trackingUrl?: string;
	price?: number;
	note?: string;
	at?: string;
	source?: "webhook" | "poll" | "admin";
}

/**
 * Applies one carrier status to a shipment and its order. Idempotent (tracking dedupe key) and monotonic: a late
 * "picked up" after "delivered" is recorded in the history but does not move the order backwards.
 */
export async function applyTrackingUpdate(db: Db, u: TrackingUpdate, ctx: FulfilmentCtx) {
	const now = ctx.now ?? nowIso();
	const lang = locale(ctx);
	const s = await first<Shipment>(db, "SELECT * FROM niaga_shipments WHERE provider = ? AND provider_shipment_id = ?", u.provider, u.providerShipmentId);
	if (!s) return { result: "unknown_shipment" as const };
	const map = STATUS_MAP[u.status];
	const at = u.at ?? now;
	const dedupe = `${u.provider}:${u.providerShipmentId}:${u.providerStatus ?? u.status}:${u.at ?? ""}`;
	const inserted = await run(
		db,
		"INSERT OR IGNORE INTO niaga_tracking_events (shipment_id, status, provider_status, note, happened_at, source, dedupe_key) VALUES (?,?,?,?,?,?,?)",
		s.id,
		u.status,
		u.providerStatus ?? null,
		u.note ?? trackingLabel(u.status, lang),
		at,
		u.source ?? "webhook",
		dedupe,
	);
	const fresh = changes(inserted) > 0;
	const current = STATUS_MAP[s.status as ShipmentStatus]?.rank ?? 0;
	const forward = !!map && (map.rank >= current || map.order === "problem");
	await run(
		db,
		`UPDATE niaga_shipments SET waybill = COALESCE(?, waybill), tracking_url = COALESCE(?, tracking_url), price = COALESCE(?, price),
			status = CASE WHEN ? THEN ? ELSE status END, provider_status = CASE WHEN ? THEN ? ELSE provider_status END, updated_at = ? WHERE id = ?`,
		u.waybill ?? null,
		u.trackingUrl ?? null,
		u.price ?? null,
		forward ? 1 : 0,
		u.status,
		forward ? 1 : 0,
		u.providerStatus ?? u.status,
		now,
		s.id,
	);
	if (!fresh || !map || !forward || s.kind === "return") return { result: fresh ? ("recorded" as const) : ("duplicate" as const) };

	const order = (await getOrder(db, s.order_id))!;
	const waybill = u.waybill ?? s.waybill;
	const stmts: DbStatement[] = [
		stmt(
			db,
			`UPDATE niaga_orders SET shipping_status = ?, status = COALESCE(?, status),
				shipped_at = CASE WHEN ? IN ('picked_up','in_transit') THEN COALESCE(shipped_at, ?) ELSE shipped_at END,
				delivered_at = CASE WHEN ? = 'delivered' THEN COALESCE(delivered_at, ?) ELSE delivered_at END, updated_at = ?
			 WHERE id = ? AND status NOT IN ('completed', 'cancelled')`,
			map.shipping,
			map.order ?? null,
			map.shipping,
			at,
			map.shipping,
			at,
			now,
			order.id,
		),
		timelineStmt(db, {
			orderId: order.id,
			type: "tracking",
			key: waybill ? "timeline.tracking_waybill" : "timeline.tracking",
			params: { status: trackingLabel(u.status, lang), waybill: waybill ?? "" },
			actor: "courier",
			now,
			locale: lang,
		}),
		eventStmt(db, { type: "shipment.status", data: { orderId: String(order.id), shipmentId: String(s.id), status: u.status }, actor: `webhook:${u.provider}`, now }),
	];
	// A failed or returning parcel opens a case on the Returns page once; the admin decides resend, refund or exchange.
	if (map.order === "problem") {
		const caseStatus = u.status === "returning" ? "in_transit" : u.status === "returned" ? "received" : "open";
		stmts.push(
			stmt(
				db,
				`INSERT INTO niaga_returns (order_id, shipment_id, kind, reason, status, created_at, updated_at)
				 SELECT ?, ?, 'failed_delivery', ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM niaga_returns WHERE order_id = ? AND kind = 'failed_delivery' AND status NOT IN ('resolved','cancelled'))`,
				order.id,
				s.id,
				trackingLabel(u.status, lang),
				caseStatus,
				now,
				now,
				order.id,
			),
		);
		if (u.status === "returned" || u.status === "returning") {
			stmts.push(
				stmt(db, "UPDATE niaga_returns SET status = ?, updated_at = ? WHERE order_id = ? AND kind = 'failed_delivery' AND status IN ('open','in_transit')", caseStatus, now, order.id),
			);
		}
	}
	await db.batch(stmts);
	return { result: "applied" as const, orderStatus: map.order ?? order.status };
}

/** Waybill or price arriving on their own (Biteship order.waybill_id, order.price). */
export async function updateShipmentFacts(db: Db, provider: string, providerShipmentId: string, facts: { waybill?: string; trackingUrl?: string; price?: number }, now = nowIso()) {
	const s = await first<Shipment>(db, "SELECT * FROM niaga_shipments WHERE provider = ? AND provider_shipment_id = ?", provider, providerShipmentId);
	if (!s) return false;
	await db.batch([
		stmt(db, "UPDATE niaga_shipments SET waybill = COALESCE(?, waybill), tracking_url = COALESCE(?, tracking_url), price = COALESCE(?, price), updated_at = ? WHERE id = ?", facts.waybill ?? null, facts.trackingUrl ?? null, facts.price ?? null, now, s.id),
		...(facts.waybill && facts.waybill !== s.waybill ? [eventStmt(db, { type: "shipment.waybill", data: { orderId: String(s.order_id), shipmentId: String(s.id), waybill: facts.waybill }, actor: `webhook:${provider}`, now })] : []),
	]);
	return true;
}

/** Cron backstop: polls the carrier for live shipments not updated for `staleHours` (missed webhooks). */
export async function pollTracking(db: Db, shippingFor: (provider: string) => Promise<Bound<ShippingProvider> | null>, ctx: FulfilmentCtx & { staleHours?: number; limit?: number }) {
	const now = ctx.now ?? nowIso();
	const rows = await all<Shipment>(
		db,
		`SELECT * FROM niaga_shipments WHERE provider_shipment_id IS NOT NULL AND status NOT IN ('delivered', 'cancelled', 'rejected', 'returned', 'needs_check', 'booking')
		 AND updated_at < ? ORDER BY updated_at LIMIT ?`,
		addMinutes(now, -60 * (ctx.staleHours ?? 2)),
		ctx.limit ?? 20,
	);
	let applied = 0;
	for (const s of rows) {
		const shipping = await shippingFor(s.provider);
		if (!shipping) continue;
		try {
			const tr = await shipping.provider.track(shipping.rt, s.provider_shipment_id!);
			for (const e of tr.events) {
				const r = await applyTrackingUpdate(db, { provider: s.provider, providerShipmentId: s.provider_shipment_id!, status: e.status, providerStatus: e.providerStatus, note: e.note, at: e.at, waybill: tr.waybill, source: "poll" }, ctx);
				if (r.result === "applied") applied++;
			}
			await run(db, "UPDATE niaga_shipments SET updated_at = ? WHERE id = ?", now, s.id);
		} catch (err) {
			shipping.rt.log.warn("tracking poll failed", { shipment: s.id, error: String((err as Error)?.message ?? err).slice(0, 200) });
		}
	}
	return { checked: rows.length, applied };
}

/**
 * The packer handed the parcels to the courier (pickup or drop-off): ready_to_ship becomes shipped without waiting for
 * the courier's first scan. Only orders with a booked shipment that has a waybill. Returns how many changed.
 */
export async function markHandedOver(db: Db, orderIds: number[], actor: string, ctx: FulfilmentCtx) {
	const now = ctx.now ?? nowIso();
	let n = 0;
	for (const id of orderIds) {
		const r = await db.batch([
			stmt(
				db,
				`UPDATE niaga_orders SET status = 'shipped', shipping_status = CASE WHEN shipping_status = 'booked' THEN 'picked_up' ELSE shipping_status END,
					shipped_at = COALESCE(shipped_at, ?), updated_at = ?
				 WHERE id = ? AND status = 'ready_to_ship' AND EXISTS (SELECT 1 FROM niaga_shipments s WHERE s.order_id = niaga_orders.id AND s.kind != 'return'
					AND s.status NOT IN ('cancelled', 'rejected', 'booking', 'needs_check') AND s.waybill IS NOT NULL)`,
				now,
				now,
				id,
			),
			timelineIfChanged(db, { orderId: id, type: "handover", key: "timeline.handover", actor, now, locale: locale(ctx) }),
		]);
		n += changes(r[0]);
	}
	return n;
}

/** The print station (or the admin) printed a shipment's label: the next copy carries the reprint marker. */
export async function recordLabelPrint(db: Db, shipmentId: number, now = nowIso()): Promise<void> {
	await run(db, "UPDATE niaga_shipments SET label_printed_at = COALESCE(label_printed_at, ?), label_print_count = label_print_count + 1, updated_at = ? WHERE id = ?", now, now, shipmentId);
}

/**
 * Records a printed document for an order (contracts `OrderDocumentSource.recordPrint`, and the admin's "printed"
 * action). Core keeps print state for shipping labels only: the active outbound shipment's first print time (which moves
 * the order to "hand over" in the work queue) and its copy count (the next copy says REPRINT), plus a staff-only line in
 * the order history naming the station. Other kinds are answered with `not_tracked`.
 */
export async function recordPrint(
	db: Db,
	orderId: number,
	kind: string,
	opts: { station: string; reprint: boolean; actor: string; locale: string; now?: string },
): Promise<{ recorded: boolean; printCount?: number; reason?: string }> {
	const now = opts.now ?? nowIso();
	const order = await first<{ id: number }>(db, "SELECT id FROM niaga_orders WHERE id = ?", orderId);
	if (!order) return { recorded: false, reason: "not_found" };
	if (kind !== "shipping_label") return { recorded: false, reason: "not_tracked" };
	const s = await activeShipment(db, orderId);
	if (!s) return { recorded: false, reason: "no_shipment" };
	const station = opts.station.trim().slice(0, 60) || "-";
	await db.batch([
		stmt(db, "UPDATE niaga_shipments SET label_printed_at = COALESCE(label_printed_at, ?), label_print_count = label_print_count + 1, updated_at = ? WHERE id = ?", now, now, s.id),
		stmt(
			db,
			`INSERT INTO niaga_order_events (order_id, type, message, key, params, actor, created_at)
			 SELECT ?, 'label_printed', ?, ?, json_object('station', ?, 'copy', label_print_count), ?, ? FROM niaga_shipments WHERE id = ?`,
			orderId,
			t(opts.locale, opts.reprint ? "timeline.label_reprinted" : "timeline.label_printed", { station, copy: s.label_print_count + 1 }),
			opts.reprint ? "timeline.label_reprinted" : "timeline.label_printed",
			station,
			opts.actor,
			now,
			s.id,
		),
	]);
	const after = await first<{ n: number }>(db, "SELECT label_print_count AS n FROM niaga_shipments WHERE id = ?", s.id);
	return { recorded: true, printCount: after?.n ?? s.label_print_count + 1 };
}

// ---------- Returns and failed deliveries ----------

export interface ReturnCase {
	id: number;
	order_id: number;
	shipment_id: number | null;
	kind: "return" | "failed_delivery";
	reason: string | null;
	status: string;
	resolution: string | null;
	refund_amount: number | null;
	restocked: number;
	note: string | null;
	created_at: string;
	updated_at: string;
	closed_at: string | null;
}

export async function openReturn(db: Db, orderId: number, kind: "return" | "failed_delivery", reason: string, actor: string, ctx: FulfilmentCtx) {
	const now = ctx.now ?? nowIso();
	const order = await getOrder(db, orderId);
	if (!order || order.payment_status === "unpaid") throw new NiagaError("invalid", "returns.not_paid");
	const res = await db.batch([
		stmt(db, "INSERT INTO niaga_returns (order_id, kind, reason, status, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?)", orderId, kind, reason.trim().slice(0, 300), now, now),
		stmt(db, "UPDATE niaga_orders SET status = 'problem', updated_at = ? WHERE id = ? AND status NOT IN ('cancelled','expired','pending_payment')", now, orderId),
		timelineStmt(db, { orderId, type: "return", key: kind === "return" ? "timeline.return_opened" : "timeline.failed_delivery_opened", params: { reason: reason.trim().slice(0, 200) }, actor, now, locale: locale(ctx) }),
	]);
	return Number(res[0]?.meta?.last_row_id);
}

/** Puts returned units back on the shelf exactly once per case. */
export async function restockReturn(db: Db, returnId: number, actor: string, ctx: FulfilmentCtx) {
	const now = ctx.now ?? nowIso();
	const rc = await first<ReturnCase>(db, "SELECT * FROM niaga_returns WHERE id = ?", returnId);
	if (!rc || rc.restocked) return false;
	const order = (await getOrder(db, rc.order_id))!;
	const items = await getOrderItems(db, rc.order_id);
	const guard = `(SELECT restocked FROM niaga_returns WHERE id = ${Number(returnId)}) = 0`;
	const res = await db.batch([
		...items.map((i) => stmt(db, `UPDATE niaga_variants SET stock = stock + ? WHERE id = ? AND ${guard}`, i.qty, i.variant_id)),
		...items.map((i) =>
			stmt(db, `INSERT INTO niaga_stock_movements (variant_id, delta, reason, ref, actor, created_at) SELECT ?, ?, 'return_received', ?, ?, ? WHERE ${guard}`, i.variant_id, i.qty, order.code, actor, now),
		),
		timelineStmt(db, { orderId: rc.order_id, type: "restock", key: "timeline.restocked", actor, now, locale: locale(ctx), guard }),
		...items.map((i) => eventStmt(db, { type: "stock.adjusted", data: { variantId: String(i.variant_id), sku: i.sku, delta: i.qty, reason: "return_received" }, actor, now, guard })),
		stmt(db, "UPDATE niaga_returns SET restocked = 1, status = CASE WHEN status IN ('open','in_transit') THEN 'received' ELSE status END, updated_at = ? WHERE id = ? AND restocked = 0", now, returnId),
	]);
	return changes(res[res.length - 1]) > 0;
}

export type Resolution = "resend" | "refund" | "exchange" | "store_credit" | "none";

/**
 * Closes a case with what the shop decided. A resend books a new shipment; a refund goes through the payment provider
 * when it has a refund API, otherwise it is recorded as paid out manually. The case is claimed first (one conditional
 * UPDATE), so two clicks never book two resend parcels or record two refunds (audit M2). A resend of units that were
 * already put back on the shelf takes them off again (audit M1); a failed booking or refund undoes both.
 */
export async function resolveReturn(
	db: Db,
	deps: { shipping: Bound<ShippingProvider> | null; payment?: Bound<PaymentProvider> | null },
	returnId: number,
	r: { resolution: Resolution; refundAmount?: number; note?: string },
	actor: string,
	ctx: FulfilmentCtx,
) {
	const now = ctx.now ?? nowIso();
	const lang = locale(ctx);
	const rc = await first<ReturnCase>(db, "SELECT * FROM niaga_returns WHERE id = ?", returnId);
	if (!rc) throw new NiagaError("not_found", "returns.not_found", {}, undefined, 404);
	if (rc.status === "resolved" || rc.status === "cancelled") throw new NiagaError("invalid", "returns.already_closed");
	if (!["resend", "refund", "exchange", "store_credit", "none"].includes(r.resolution)) throw new NiagaError("invalid", "returns.bad_resolution");
	const order = (await getOrder(db, rc.order_id))!;
	const refunded = (await first<{ n: number }>(db, "SELECT COALESCE(sum(amount), 0) AS n FROM niaga_refunds WHERE order_id = ? AND status != 'failed'", order.id))?.n ?? 0;
	if (r.resolution === "refund") {
		const amount = Math.round(r.refundAmount ?? 0);
		if (amount <= 0 || amount > order.total - refunded) throw new NiagaError("invalid", "returns.bad_refund_amount", { max: formatMoney(order.total - refunded, order.currency, lang) });
	}
	const claim = await run(db, "UPDATE niaga_returns SET status = 'resolved', resolution = ?, updated_at = ?, closed_at = ? WHERE id = ? AND status = ?", r.resolution, now, now, returnId, rc.status);
	if (!changes(claim)) throw new NiagaError("invalid", "returns.already_closed");
	const reopen = stmt(db, "UPDATE niaga_returns SET status = ?, resolution = NULL, closed_at = NULL, updated_at = ? WHERE id = ?", rc.status, now, returnId);

	if (r.resolution === "resend") {
		if (!deps.shipping) {
			await reopen.run();
			throw new NiagaError("invalid", "shipment.no_provider");
		}
		const items = rc.restocked ? await getOrderItems(db, order.id) : [];
		const takeStock = (sign: 1 | -1, reason: string) =>
			items.flatMap((i) => [
				stmt(db, "UPDATE niaga_variants SET stock = stock + ? WHERE id = ?", sign * i.qty, i.variant_id),
				stmt(db, "INSERT INTO niaga_stock_movements (variant_id, delta, reason, ref, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)", i.variant_id, sign * i.qty, reason, order.code, actor, now),
			]);
		if (items.length) {
			try {
				await db.batch(takeStock(-1, "resend"));
			} catch (err) {
				await reopen.run();
				if (isConstraint(err, "CHECK")) throw new NiagaError("stock", "returns.resend_no_stock");
				throw err;
			}
		}
		let res: BookResult;
		try {
			res = await bookShipment(db, deps.shipping, order.id, { ...ctx, kind: "resend", actor, now });
		} catch (err) {
			await db.batch([...takeStock(1, "resend_cancelled"), reopen]);
			throw err;
		}
		if (!res.ok) {
			await db.batch([...takeStock(1, "resend_cancelled"), reopen]);
			throw new NiagaError("invalid", res.key, res.params);
		}
	}

	let refund: { amount: number; via: "api" | "manual"; status: "pending" | "succeeded"; providerRefundId: string | null } | null = null;
	if (r.resolution === "refund") {
		const amount = Math.round(r.refundAmount!);
		const payment = await first<{ id: number; provider: string; provider_invoice_id: string | null; provider_trx_id: string | null }>(
			db,
			"SELECT id, provider, provider_invoice_id, provider_trx_id FROM niaga_payments WHERE order_id = ? AND status IN ('paid', 'refunded') ORDER BY id DESC LIMIT 1",
			order.id,
		);
		const key = `refund:${returnId}`;
		const p = deps.payment;
		if (p && payment && p.provider.id === payment.provider && p.provider.capabilities.refunds === "api" && p.provider.refund && payment.provider_invoice_id) {
			try {
				const res = await p.provider.refund(p.rt, {
					invoiceId: payment.provider_invoice_id,
					...(payment.provider_trx_id ? { transactionId: payment.provider_trx_id } : {}),
					refundId: key,
					amount: { amount, currency: order.currency },
					...(r.note ? { reason: r.note } : {}),
				});
				if (res.status === "failed") throw new Error("refund failed at the provider");
				refund = { amount, via: "api", status: res.status, providerRefundId: res.providerRefundId };
			} catch (err) {
				await reopen.run();
				throw new NiagaError("payment", "returns.refund_failed", { error: String((err as Error)?.message ?? err).slice(0, 160) }, undefined, 502);
			}
		} else {
			refund = { amount, via: "manual", status: "succeeded", providerRefundId: null };
		}
		await stmt(
			db,
			`INSERT INTO niaga_refunds (order_id, payment_id, return_id, provider, via, provider_refund_id, idempotency_key, currency, amount, status, reason, actor, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING`,
			order.id,
			payment?.id ?? null,
			returnId,
			payment?.provider ?? null,
			refund.via,
			refund.providerRefundId,
			key,
			order.currency,
			amount,
			refund.status,
			r.note ?? null,
			actor,
			now,
			now,
		).run();
	}

	const totalRefunded = refunded + (refund?.amount ?? 0);
	const resolutionText = t(lang, `returns.resolution.${r.resolution}` as MessageKey, { amount: refund ? formatMoney(refund.amount, order.currency, lang) : "" });
	await db.batch([
		stmt(db, "UPDATE niaga_returns SET status = 'resolved', resolution = ?, refund_amount = ?, note = COALESCE(?, note), updated_at = ?, closed_at = ? WHERE id = ?", r.resolution, refund?.amount ?? null, r.note ?? null, now, now, returnId),
		...(refund
			? [
					stmt(db, "UPDATE niaga_orders SET payment_status = ?, status = 'completed', updated_at = ? WHERE id = ?", totalRefunded >= order.total ? "refunded" : "partially_refunded", now, order.id),
					stmt(db, "UPDATE niaga_payments SET status = CASE WHEN ? >= amount THEN 'refunded' ELSE status END, updated_at = ? WHERE order_id = ? AND status = 'paid'", totalRefunded, now, order.id),
					eventStmt(db, {
						type: "refund.recorded",
						data: { orderId: String(order.id), refundId: `refund:${returnId}`, amount: { amount: refund.amount, currency: order.currency }, via: refund.via, status: refund.status },
						actor,
						now,
					}),
				]
			: r.resolution === "none" || r.resolution === "exchange" || r.resolution === "store_credit"
				? [stmt(db, "UPDATE niaga_orders SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'problem'", now, order.id)]
				: []),
		timelineStmt(db, {
			orderId: order.id,
			type: "return_resolved",
			key: rc.kind === "return" ? "timeline.return_resolved" : "timeline.failed_delivery_resolved",
			params: { resolution: resolutionText },
			actor,
			now,
			locale: lang,
		}),
	]);
}

export const listReturns = (db: Db, status?: "open" | "closed") =>
	all<ReturnCase & Pick<Order, "code" | "customer_name" | "customer_phone" | "total" | "currency">>(
		db,
		`SELECT r.*, o.code, o.customer_name, o.customer_phone, o.total, o.currency FROM niaga_returns r JOIN niaga_orders o ON o.id = r.order_id
		 ${status === "open" ? "WHERE r.status NOT IN ('resolved','cancelled')" : status === "closed" ? "WHERE r.status IN ('resolved','cancelled')" : ""}
		 ORDER BY r.created_at DESC LIMIT 200`,
	);

// ---------- Address edit before booking ----------

export const EDITABLE_STATUSES = ["pending_payment", "paid", "packing"];

/**
 * Admin edits to an order before the courier is booked (audit M8): recipient name, phone and street address. The area
 * and postal code stay, because they set the shipping fee the buyer paid; a wrong area means cancel and order again.
 * One guarded batch (nothing changes once a shipment exists or is being booked), on the timeline and in the audit log.
 */
export async function updateShippingAddress(db: Db, orderId: number, input: { recipient?: string; phone?: string; line1?: string }, actor: string, ctx: FulfilmentCtx): Promise<{ ok: true; changed: string[] } | { ok: false; key: MessageKey }> {
	const now = ctx.now ?? nowIso();
	const order = await getOrder(db, orderId);
	if (!order) return { ok: false, key: "shipment.order_not_found" };
	if (!EDITABLE_STATUSES.includes(order.status)) return { ok: false, key: "address.too_late" };
	const recipient = (input.recipient ?? "").replace(/\s+/g, " ").trim();
	const line1 = (input.line1 ?? "").replace(/\s+/g, " ").trim();
	const phone = normalizePhone(input.phone, ctx.settings.locale.country);
	if (recipient.length < 2 || recipient.length > 80) return { ok: false, key: "address.bad_recipient" };
	if (!phone) return { ok: false, key: "checkout.invalid.phone" };
	if (line1.length < 10 || line1.length > 300) return { ok: false, key: "address.bad_line1" };

	const before = parseAddress(order);
	const after: AddressSnapshot = { ...before, recipient, phone, line1 };
	const changed = (["recipient", "phone", "line1"] as const).filter((k) => before[k] !== after[k]);
	if (!changed.length) return { ok: true, changed: [] };
	const lang = locale(ctx);
	const res = await db.batch([
		stmt(
			db,
			`UPDATE niaga_orders SET address_snapshot = ?, updated_at = ? WHERE id = ? AND address_snapshot = ? AND status IN ('pending_payment', 'paid', 'packing')
				AND NOT EXISTS (SELECT 1 FROM niaga_shipments s WHERE s.order_id = niaga_orders.id AND s.kind != 'return' AND s.status NOT IN ('cancelled', 'rejected'))`,
			JSON.stringify(after),
			now,
			orderId,
			order.address_snapshot,
		),
		timelineIfChanged(db, { orderId, type: "address_edit", key: "timeline.address_edited", params: { fields: changed.map((k) => t(lang, `address.field.${k}` as MessageKey)).join(", ") }, actor, now, locale: lang }),
		stmt(
			db,
			"INSERT INTO niaga_audit_log (actor, action, entity, entity_id, detail, created_at) SELECT ?, 'order.address_edit', 'order', ?, ?, ? WHERE changes() > 0",
			actor,
			String(orderId),
			JSON.stringify({ changed, from: Object.fromEntries(changed.map((k) => [k, before[k]])), to: Object.fromEntries(changed.map((k) => [k, after[k]])) }),
			now,
		),
	]);
	if (!changes(res[0])) return { ok: false, key: "address.changed_meanwhile" };
	return { ok: true, changed };
}
