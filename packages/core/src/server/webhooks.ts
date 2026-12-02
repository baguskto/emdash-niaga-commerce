/**
 * Webhook pipeline, the same for every provider (FaRaQueen lib/webhooks.ts, now provider-agnostic):
 *   1. /api/webhooks/<provider> hands the exact raw body and headers to the provider's verifyWebhook,
 *   2. the delivery is recorded once in niaga_webhook_events (keyed "<provider>:<event id>", so a replay is a no-op),
 *   3. it is queued (Queue binding) or processed inline; a failed attempt answers 503 so the provider retries,
 *   4. payment webhooks are triggers only: the payment is re-read from the provider (getPayment) before an order counts
 *      as paid, because token-authenticated webhooks prove the sender, not the body (Mayar does not sign its bodies).
 */
import { getPaymentProvider, getShippingProvider, type PaymentProvider, type PaymentWebhookEvent, type RawWebhook, type ShippingProvider, type ShippingWebhookEvent } from "emdash-niaga-commerce-contracts";
import { all, first, run, type Db } from "./db.js";
import { applyTrackingUpdate, updateShipmentFacts } from "./fulfillment.js";
import { reconcilePayment } from "./orders.js";
import type { Bound } from "./providers.js";
import type { StoreSettings } from "./settings.js";
import { nowIso } from "./time.js";

export type JobMessage = { kind: "webhook"; id: string };

export interface WebhookDeps {
	db: Db;
	settings: StoreSettings;
	/** Resolves a registered provider with its runtime. */
	payment: (id: string) => Promise<Bound<PaymentProvider> | null>;
	shipping: (id: string) => Promise<Bound<ShippingProvider> | null>;
	enqueue?: (msg: JobMessage) => Promise<void>;
	now?: string;
}

export interface WebhookReply {
	status: number;
	body: string;
}

const reply = (status: number, body: string): WebhookReply => ({ status, body });

type Recorded = "new" | "retry" | "duplicate";

async function record(db: Db, id: string, provider: string, kind: "payment" | "shipping", type: string, raw: string, parsed: unknown, now: string): Promise<Recorded> {
	const ins = await run(
		db,
		"INSERT OR IGNORE INTO niaga_webhook_events (id, provider, kind, type, raw, parsed, status, received_at) VALUES (?, ?, ?, ?, ?, ?, 'received', ?)",
		id,
		provider,
		kind,
		type,
		raw.slice(0, 64_000),
		JSON.stringify(parsed),
		now,
	);
	if ((ins.meta?.changes ?? 0) > 0) return "new";
	const existing = await first<{ status: string }>(db, "SELECT status FROM niaga_webhook_events WHERE id = ?", id);
	// A failed earlier attempt is not terminal: the provider's retry gets a real second try.
	return existing?.status === "failed" || existing?.status === "received" ? "retry" : "duplicate";
}

async function dispatch(deps: WebhookDeps, ids: string[]): Promise<WebhookReply> {
	if (deps.enqueue) {
		try {
			for (const id of ids) await deps.enqueue({ kind: "webhook", id });
			return reply(200, "queued");
		} catch {
			// Queue unavailable: fall through and process now rather than lose the delivery.
		}
	}
	let worst = "processed";
	for (const id of ids) {
		const r = await processWebhookEvent(deps, id).catch(() => ({ status: "failed" as const }));
		if (r.status === "failed") worst = "failed";
		else if (worst !== "failed" && r.status !== "processed") worst = ids.length === 1 ? r.status : worst;
	}
	// A 5xx makes the provider retry later (Mayar always, Biteship when retries are switched on).
	return reply(worst === "failed" ? 503 : 200, worst);
}

/** Entry point of POST /api/webhooks/<provider>. Unknown provider: 404. Bad signature or token: 401. */
export async function receiveWebhook(deps: WebhookDeps, providerId: string, webhook: RawWebhook): Promise<WebhookReply> {
	const now = deps.now ?? nowIso();
	const pay = getPaymentProvider(providerId) ? await deps.payment(providerId) : null;
	const ship = !pay && getShippingProvider(providerId) ? await deps.shipping(providerId) : null;
	if (!pay && !ship) return reply(404, "unknown provider");
	const bound = (pay ?? ship)!;
	const verdict = await bound.provider.verifyWebhook(bound.rt, webhook);
	if (!verdict.ok) return reply(verdict.reason === "not_configured" ? 503 : 401, verdict.reason);

	if (pay) {
		const event = pay.provider.parseWebhook(pay.rt, webhook);
		if (event.type === "test") return reply(200, "ok");
		const id = `${providerId}:${event.eventId}`;
		const state = await record(deps.db, id, providerId, "payment", event.type === "ignored" ? `ignored:${event.providerEventType}` : event.type, webhook.rawBody, event, now);
		if (state === "duplicate") return reply(200, "duplicate");
		return dispatch(deps, [id]);
	}
	const events = ship!.provider.parseWebhook(ship!.rt, webhook);
	if (!events.length) return reply(200, "ok");
	const ids: string[] = [];
	let fresh = 0;
	for (const e of events) {
		const id = `${providerId}:${e.eventId}`;
		const state = await record(deps.db, id, providerId, "shipping", e.type === "ignored" ? `ignored:${e.providerEventType}` : e.type, webhook.rawBody, e, now);
		ids.push(id);
		if (state !== "duplicate") fresh++;
	}
	if (!fresh) return reply(200, "duplicate");
	return dispatch(deps, ids);
}

export type ProcessStatus = "processed" | "ignored" | "duplicate" | "failed";

/** Every id-like value of a payment event, to find our payment by whichever id the provider chose to send. */
async function findPaymentOrder(db: Db, provider: string, e: Extract<PaymentWebhookEvent, { type: "payment.updated" | "reminder" }>) {
	if (e.invoiceId) {
		const p = await first<{ order_id: number }>(db, "SELECT order_id FROM niaga_payments WHERE provider = ? AND (provider_invoice_id = ? OR provider_trx_id = ?) ORDER BY id DESC LIMIT 1", provider, e.invoiceId, e.invoiceId);
		if (p) return p.order_id;
	}
	if (e.orderCode) {
		const o = await first<{ id: number }>(db, "SELECT id FROM niaga_orders WHERE code = ? AND payment_provider = ?", e.orderCode.trim().toUpperCase(), provider);
		if (o) return o.id;
	}
	return null;
}

/** The queue consumer. Throwing is reserved for transient failures so the queue retries; everything else is recorded. */
export async function processWebhookEvent(deps: WebhookDeps, id: string): Promise<{ status: ProcessStatus; result?: string }> {
	const { db } = deps;
	const now = deps.now ?? nowIso();
	const ev = await first<{ id: string; provider: string; kind: "payment" | "shipping"; status: string; parsed: string }>(db, "SELECT id, provider, kind, status, parsed FROM niaga_webhook_events WHERE id = ?", id);
	if (!ev) return { status: "ignored", result: "missing" };
	if (ev.status === "processed" || ev.status === "ignored") return { status: "duplicate" };
	await run(db, "UPDATE niaga_webhook_events SET attempts = attempts + 1 WHERE id = ?", id);
	const done = async (status: ProcessStatus, result: string) => {
		await run(db, "UPDATE niaga_webhook_events SET status = ?, result = ?, processed_at = ? WHERE id = ?", status, result, now, id);
		return { status, result };
	};
	try {
		if (ev.kind === "payment") {
			const e = JSON.parse(ev.parsed) as PaymentWebhookEvent;
			if (e.type === "refund.updated") {
				const r = await run(db, "UPDATE niaga_refunds SET status = ?, updated_at = ? WHERE provider = ? AND provider_refund_id = ?", e.status, now, ev.provider, e.providerRefundId);
				return await done((r.meta?.changes ?? 0) > 0 ? "processed" : "ignored", `refund ${e.status}`);
			}
			if (e.type !== "payment.updated") return await done("ignored", e.type === "ignored" ? `event ${e.providerEventType}` : e.type);
			const orderId = await findPaymentOrder(db, ev.provider, e);
			if (!orderId) return await done("ignored", "no matching payment");
			const payment = await deps.payment(ev.provider);
			if (!payment) return await done("failed", "provider not registered");
			const r = await reconcilePayment(db, payment, orderId, { settings: deps.settings, now, actor: `webhook:${ev.provider}` });
			return await done("processed", r.result);
		}
		const e = JSON.parse(ev.parsed) as ShippingWebhookEvent;
		if (e.type === "shipment.status") {
			const r = await applyTrackingUpdate(db, { provider: ev.provider, providerShipmentId: e.providerShipmentId, status: e.status, providerStatus: e.providerStatus, at: e.at, source: "webhook" }, { settings: deps.settings, now });
			return await done(r.result === "unknown_shipment" ? "ignored" : "processed", r.result);
		}
		if (e.type === "shipment.waybill" || e.type === "shipment.price") {
			const ok = await updateShipmentFacts(
				db,
				ev.provider,
				e.providerShipmentId,
				e.type === "shipment.waybill" ? { waybill: e.waybill, ...(e.trackingUrl ? { trackingUrl: e.trackingUrl } : {}) } : { price: e.price.amount },
				now,
			);
			return await done(ok ? "processed" : "ignored", e.type);
		}
		return await done("ignored", `event ${e.providerEventType}`);
	} catch (err) {
		await done("failed", String((err as Error)?.message ?? err).slice(0, 300));
		throw err;
	}
}

/** Retries deliveries that failed or were never processed (cron), oldest first. */
export async function retryWebhooks(deps: WebhookDeps, limit = 20) {
	const rows = await all<{ id: string }>(deps.db, "SELECT id FROM niaga_webhook_events WHERE status IN ('failed', 'received') AND attempts < 10 ORDER BY received_at LIMIT ?", limit);
	let ok = 0;
	for (const r of rows) {
		const res = await processWebhookEvent(deps, r.id).catch(() => ({ status: "failed" as const }));
		if (res.status !== "failed") ok++;
	}
	return { tried: rows.length, ok };
}

/** Builds a RawWebhook from a fetch Request: exact body bytes, lower-cased headers. */
export async function rawWebhook(request: Request, now = nowIso()): Promise<RawWebhook> {
	const rawBody = await request.text();
	const headers: Record<string, string> = {};
	request.headers.forEach((v, k) => {
		headers[k.toLowerCase()] = v;
	});
	return { rawBody, headers, url: request.url, receivedAt: now };
}

