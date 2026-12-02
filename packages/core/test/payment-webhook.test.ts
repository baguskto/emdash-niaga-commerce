/**
 * Ported from FaRaQueen test/payment-webhook.test.ts (9 tests), through the provider-agnostic pipeline with the
 * contracts MockPaymentProvider (token webhooks like Mayar: core must re-read the payment before believing it).
 */
import { describe, expect, it } from "vitest";
import { placeOrder } from "../src/server/checkout.js";
import { first } from "../src/server/db.js";
import { expireStaleOrders } from "../src/server/orders.js";
import { createBatch } from "../src/server/vouchers.js";
import { processWebhookEvent, receiveWebhook } from "../src/server/webhooks.js";
import { createTestDb } from "../src/testing/d1.js";
import { registerPaymentProvider, registerShippingProvider } from "emdash-niaga-commerce-contracts";
import { resetRegistry } from "emdash-niaga-commerce-contracts/testing";
import { beforeEach } from "vitest";
import { checkoutInput, NOW, seedCatalog, TOKEN } from "./fixtures.js";
import { world, type World } from "./helpers.js";

beforeEach(() => resetRegistry());

const input = (over: Record<string, unknown> = {}) => checkoutInput(over) as never;

async function setup() {
	const db = await createTestDb();
	await seedCatalog(db);
	const w = world(db);
	registerPaymentProvider(w.pay.provider);
	registerShippingProvider(w.ship.provider);
	const order = await placeOrder(w.deps(), input());
	return { db, w, order };
}

const hook = (w: World, invoiceId: string, opts: { token?: string; deliveryId?: string } = {}) =>
	receiveWebhook(w.webhookDeps(), "mock-payment", w.pay.provider.webhook(invoiceId, { token: opts.token ?? TOKEN, status: "paid", ...(opts.deliveryId ? { deliveryId: opts.deliveryId } : {}) }));

describe("payment webhook", () => {
	it("rejects a delivery without the token", async () => {
		const { w } = await setup();
		expect(await hook(w, "mock_inv_1", { token: "wrong" })).toEqual({ status: 401, body: "bad_signature" });
		expect(await receiveWebhook(w.webhookDeps(), "mock-payment", w.pay.provider.webhook("mock_inv_1"))).toEqual({ status: 401, body: "missing_signature" });
		expect(await receiveWebhook(w.webhookDeps(), "nope", w.pay.provider.webhook("mock_inv_1"))).toEqual({ status: 404, body: "unknown provider" });
	});

	it("does not trust the body: an unpaid invoice stays unpaid even if the webhook says paid", async () => {
		const { db, w, order } = await setup();
		const r = await hook(w, "mock_inv_1");
		expect(r.status).toBe(200);
		expect(await first(db, "SELECT payment_status FROM niaga_orders WHERE id = ?", order.orderId)).toEqual({ payment_status: "unpaid" });
		expect(await first(db, "SELECT result FROM niaga_webhook_events")).toEqual({ result: "not_paid" });
	});

	it("marks the order paid after re-reading the provider, converts reservation to sale, redeems the voucher, numbers the invoice", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		registerPaymentProvider(w.pay.provider);
		const { codes } = await createBatch(db, { name: "CARD", channel: "card", kind: "fixed", value: 5000 }, { count: 1 }, NOW);
		const order = await placeOrder(w.deps(), input({ voucherCode: codes[0] }));
		w.pay.provider.pay("mock_inv_1", { at: NOW, method: "qris", channel: "QRIS" });
		expect(await hook(w, "mock_inv_1")).toEqual({ status: 200, body: "processed" });
		expect(await first(db, "SELECT status, payment_status, invoice_no, paid_at FROM niaga_orders WHERE id = ?", order.orderId)).toEqual({
			status: "paid",
			payment_status: "paid",
			invoice_no: "INV/2026/11/0001",
			paid_at: NOW,
		});
		expect(await first(db, "SELECT stock, reserved FROM niaga_variants WHERE id = 11")).toEqual({ stock: 1, reserved: 0 });
		expect(await first(db, "SELECT status FROM niaga_voucher_redemptions")).toEqual({ status: "redeemed" });
		expect(await first(db, "SELECT status FROM niaga_vouchers")).toEqual({ status: "redeemed" });
		expect(await first(db, "SELECT paid_orders_count FROM niaga_customers")).toEqual({ paid_orders_count: 1 });
		expect(await first(db, "SELECT status, method, method_family FROM niaga_payments")).toEqual({ status: "paid", method: "QRIS", method_family: "qris" });
	});

	it("is idempotent: a replayed delivery and a second event for the same payment change nothing", async () => {
		const { db, w, order } = await setup();
		w.pay.provider.pay("mock_inv_1", { at: NOW });
		await hook(w, "mock_inv_1");
		expect(await hook(w, "mock_inv_1")).toEqual({ status: 200, body: "duplicate" });
		// A new delivery id for the same payment (a provider retry with a new envelope): still applied once.
		expect(await hook(w, "mock_inv_1", { deliveryId: "another-delivery" })).toEqual({ status: 200, body: "processed" });
		expect(await first(db, "SELECT stock, reserved FROM niaga_variants WHERE id = 11")).toEqual({ stock: 1, reserved: 0 });
		expect(await first(db, "SELECT count(*) AS n FROM niaga_stock_movements WHERE reason = 'sale'")).toEqual({ n: 1 });
		expect(await first(db, "SELECT value FROM niaga_counters")).toEqual({ value: 1 });
		expect(await first(db, "SELECT count(*) AS n FROM niaga_order_events WHERE type = 'paid' AND order_id = ?", order.orderId)).toEqual({ n: 1 });
		expect(await first(db, "SELECT count(*) AS n FROM niaga_events WHERE type = 'order.paid'")).toEqual({ n: 1 });
	});

	it("flags an amount mismatch instead of marking paid", async () => {
		const { db, w, order } = await setup();
		w.pay.provider.pay("mock_inv_1", { amount: 1000 });
		await hook(w, "mock_inv_1");
		expect(await first(db, "SELECT payment_status FROM niaga_orders WHERE id = ?", order.orderId)).toEqual({ payment_status: "unpaid" });
		expect(await first(db, "SELECT type FROM niaga_order_events WHERE type = 'payment_mismatch'")).toEqual({ type: "payment_mismatch" });
	});

	it("answers 503 when the provider cannot be reached, and the retry then succeeds", async () => {
		const { db, w, order } = await setup();
		w.pay.provider.pay("mock_inv_1");
		w.pay.provider.failGet = true;
		expect(await hook(w, "mock_inv_1")).toEqual({ status: 503, body: "failed" });
		expect(await first(db, "SELECT status FROM niaga_webhook_events")).toEqual({ status: "failed" });
		w.pay.provider.failGet = false;
		expect(await hook(w, "mock_inv_1")).toEqual({ status: 200, body: "processed" });
		expect(await first(db, "SELECT payment_status FROM niaga_orders WHERE id = ?", order.orderId)).toEqual({ payment_status: "paid" });
	});

	it("goes through the queue in production: the endpoint only records and enqueues", async () => {
		const { db, w } = await setup();
		w.pay.provider.pay("mock_inv_1");
		const sent: { id: string }[] = [];
		const r = await receiveWebhook(w.webhookDeps({ enqueue: async (m) => void sent.push(m) }), "mock-payment", w.pay.provider.webhook("mock_inv_1", { token: TOKEN }));
		expect(r).toEqual({ status: 200, body: "queued" });
		expect(await first(db, "SELECT payment_status FROM niaga_orders")).toEqual({ payment_status: "unpaid" });
		expect(await processWebhookEvent(w.webhookDeps(), sent[0]!.id)).toEqual({ status: "processed", result: "paid" });
		expect(await processWebhookEvent(w.webhookDeps(), sent[0]!.id)).toEqual({ status: "duplicate" });
	});

	it("cron: re-checks the provider before expiring, so a lost webhook does not cancel a paid order", async () => {
		const { db, w } = await setup();
		const second = await placeOrder(w.deps(), input({ lines: [{ variantId: 21, qty: 1 }], phone: "081211112222" }));
		w.pay.provider.pay("mock_inv_2");
		const later = "2026-11-28T05:00:00.000Z";
		expect(await expireStaleOrders(db, () => w.pay, { ...w.ctx, now: later })).toEqual({ paid: 1, expired: 1, errors: 0 });
		expect(await first(db, "SELECT payment_status FROM niaga_orders WHERE id = ?", second.orderId)).toEqual({ payment_status: "paid" });
		expect(await first(db, "SELECT stock, reserved FROM niaga_variants WHERE id = 11")).toEqual({ stock: 3, reserved: 0 });
		// The expired order's invoice was closed at the provider (audit L4), so it can no longer be paid late.
		expect(w.pay.provider.invoices.get("mock_inv_1")!.status).toBe("cancelled");
	});

	it("accepts a payment that lands after expiry and takes stock again", async () => {
		const { db, w, order } = await setup();
		(w.pay.provider.capabilities as { cancelInvoice: boolean }).cancelInvoice = false; // like a gateway that cannot close invoices
		await expireStaleOrders(db, () => w.pay, { ...w.ctx, now: "2026-11-28T05:00:00.000Z" });
		w.pay.provider.pay("mock_inv_1");
		await hook(w, "mock_inv_1");
		expect(await first(db, "SELECT status, payment_status FROM niaga_orders WHERE id = ?", order.orderId)).toEqual({ status: "paid", payment_status: "paid" });
		expect(await first(db, "SELECT stock, reserved FROM niaga_variants WHERE id = 11")).toEqual({ stock: 1, reserved: 0 });
	});
});
