/**
 * Ported from FaRaQueen test/shipping-webhook.test.ts (7 tests), through the provider-agnostic pipeline. The contracts
 * MockShippingProvider sends normalised statuses (picked_up, in_transit, returning...) where Biteship sent its own words.
 */
import { registerPaymentProvider, registerShippingProvider } from "emdash-niaga-commerce-contracts";
import { resetRegistry } from "emdash-niaga-commerce-contracts/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { placeOrder } from "../src/server/checkout.js";
import { all, first } from "../src/server/db.js";
import { bookShipment, resolveReturn, restockReturn } from "../src/server/fulfillment.js";
import { markOrderPaid } from "../src/server/orders.js";
import { receiveWebhook } from "../src/server/webhooks.js";
import { createTestDb } from "../src/testing/d1.js";
import { checkoutInput, seedCatalog, TOKEN } from "./fixtures.js";
import { world } from "./helpers.js";

beforeEach(() => resetRegistry());

async function shippedOrder() {
	const db = await createTestDb();
	await seedCatalog(db);
	const w = world(db);
	registerPaymentProvider(w.pay.provider);
	registerShippingProvider(w.ship.provider);
	const order = await placeOrder(w.deps(), checkoutInput() as never);
	await markOrderPaid(db, order.orderId, { method: "QRIS", family: "qris" }, w.ctx);
	const res = await bookShipment(db, w.ship, order.orderId, w.ctx);
	const s = (await first<{ provider_shipment_id: string; waybill: string }>(db, "SELECT provider_shipment_id, waybill FROM niaga_shipments"))!;
	const send = (status: string, at: string, opts: { token?: string } = {}) => receiveWebhook(w.webhookDeps(), "mock-shipping", w.ship.provider.webhook(s.provider_shipment_id, { token: opts.token ?? TOKEN, status, at }));
	return { db, w, order, s, res, send };
}

describe("shipping webhook", () => {
	it("answers an empty delivery (a dashboard install test) with 200 once the sender is verified", async () => {
		const { w } = await shippedOrder();
		const r = await receiveWebhook(w.webhookDeps(), "mock-shipping", { rawBody: "", headers: { "x-mock-token": TOKEN }, url: "https://store.example/api/webhooks/mock-shipping", receivedAt: "2026-11-28T03:00:00.000Z" });
		expect(r.status).toBe(200);
	});

	it("rejects deliveries without the configured secret header", async () => {
		const { send } = await shippedOrder();
		expect(await send("picked_up", "2026-11-28T06:00:00Z", { token: "nope" })).toMatchObject({ status: 401 });
	});

	it("moves the order through picked up, in transit and delivered, recording a timeline", async () => {
		const { db, send, res } = await shippedOrder();
		expect(res).toMatchObject({ ok: true });
		expect(await first(db, "SELECT status, shipping_status FROM niaga_orders")).toEqual({ status: "ready_to_ship", shipping_status: "booked" });
		await send("picked_up", "2026-11-28T06:00:00Z");
		expect(await first(db, "SELECT status, shipping_status, shipped_at FROM niaga_orders")).toEqual({ status: "shipped", shipping_status: "picked_up", shipped_at: "2026-11-28T06:00:00Z" });
		await send("in_transit", "2026-11-29T01:00:00Z");
		await send("delivered", "2026-11-29T05:00:00Z");
		expect(await first(db, "SELECT status, shipping_status, delivered_at FROM niaga_orders")).toEqual({ status: "delivered", shipping_status: "delivered", delivered_at: "2026-11-29T05:00:00Z" });
		expect((await all<{ status: string }>(db, "SELECT status FROM niaga_tracking_events ORDER BY happened_at")).map((e) => e.status)).toEqual(["picked_up", "in_transit", "delivered"]);
		const tl = await all<{ message: string }>(db, "SELECT message FROM niaga_order_events WHERE type = 'tracking' ORDER BY id");
		expect(tl.at(-1)!.message).toMatch(/^Paket sudah sampai \(resi MOCK/);
	});

	it("is idempotent and never moves an order backwards on a late, out-of-order delivery", async () => {
		const { db, send } = await shippedOrder();
		await send("delivered", "2026-11-29T05:00:00Z");
		expect(await send("delivered", "2026-11-29T05:00:00Z")).toEqual({ status: 200, body: "duplicate" });
		await send("picked_up", "2026-11-28T06:00:00Z");
		expect(await first(db, "SELECT status, shipping_status FROM niaga_orders")).toEqual({ status: "delivered", shipping_status: "delivered" });
		expect(await first(db, "SELECT count(*) AS n FROM niaga_tracking_events")).toEqual({ n: 2 });
	});

	it("opens a failed-delivery case once when the parcel is returning, then resend books a new shipment", async () => {
		const { db, w, send } = await shippedOrder();
		await send("picked_up", "2026-11-28T06:00:00Z");
		await send("returning", "2026-11-30T06:00:00Z");
		await send("returned", "2026-12-01T06:00:00Z");
		expect(await first(db, "SELECT status, shipping_status FROM niaga_orders")).toEqual({ status: "problem", shipping_status: "returned" });
		const cases = await all<{ id: number; kind: string; status: string }>(db, "SELECT id, kind, status FROM niaga_returns");
		expect(cases).toEqual([{ id: 1, kind: "failed_delivery", status: "received" }]);
		await resolveReturn(db, { shipping: w.ship }, 1, { resolution: "resend" }, "admin", w.ctx);
		expect(await first(db, "SELECT count(*) AS n FROM niaga_shipments WHERE kind = 'resend'")).toEqual({ n: 1 });
		expect(await first(db, "SELECT status FROM niaga_returns")).toEqual({ status: "resolved" });
	});

	it("restocks a returned parcel exactly once and records a refund", async () => {
		const { db, w, send, order } = await shippedOrder();
		await send("returned", "2026-12-01T06:00:00Z");
		expect(await first(db, "SELECT stock FROM niaga_variants WHERE id = 11")).toEqual({ stock: 1 });
		expect(await restockReturn(db, 1, "admin", w.ctx)).toBe(true);
		expect(await restockReturn(db, 1, "admin", w.ctx)).toBe(false);
		expect(await first(db, "SELECT stock FROM niaga_variants WHERE id = 11")).toEqual({ stock: 3 });
		w.pay.provider.pay("mock_inv_1"); // the gateway saw the payment (the test marked the order paid directly)
		// The mock gateway has a refund API, so the refund goes through it; a manual-only gateway (Mayar) records it.
		await resolveReturn(db, { shipping: w.ship, payment: w.pay }, 1, { resolution: "refund", refundAmount: order.totals.total }, "admin", w.ctx);
		expect(await first(db, "SELECT payment_status, status FROM niaga_orders")).toEqual({ payment_status: "refunded", status: "completed" });
		expect(await first(db, "SELECT via, amount, status FROM niaga_refunds")).toEqual({ via: "api", amount: order.totals.total, status: "succeeded" });
	});

	it("updates the waybill from a waybill event", async () => {
		const { db, w, s } = await shippedOrder();
		const raw = JSON.stringify({ event: "shipment.status", shipmentId: s.provider_shipment_id, status: "allocated", at: "2026-11-28T05:00:00Z", waybill: "JNE-NEW-123" });
		await receiveWebhook(w.webhookDeps(), "mock-shipping", { rawBody: raw, headers: { "x-mock-token": TOKEN }, url: "https://store.example/api/webhooks/mock-shipping", receivedAt: "2026-11-28T05:00:00.000Z" });
		expect(await first(db, "SELECT waybill FROM niaga_shipments")).toEqual({ waybill: "JNE-NEW-123" });
		expect(await first(db, "SELECT count(*) AS n FROM niaga_events WHERE type = 'shipment.waybill'")).toEqual({ n: 1 });
	});
});
