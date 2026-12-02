/**
 * End to end with the mock providers, through the same entry points the site uses: checkout, the payment webhook,
 * courier booking, the carrier's tracking webhooks, label data for the print station, the outbox with core's email
 * notifications and a print-station-like subscriber, and the buyer's order page.
 */
import { registerPaymentProvider, registerShippingProvider, registry, subscribe, type EventSubscription } from "emdash-niaga-commerce-contracts";
import { resetRegistry } from "emdash-niaga-commerce-contracts/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { placeOrder } from "../src/server/checkout.js";
import { all, first } from "../src/server/db.js";
import { createDocumentSource } from "../src/server/documents.js";
import { dispatchEvents } from "../src/server/events.js";
import { bookShipment } from "../src/server/fulfillment.js";
import { createEmailChannel, notificationSubscriber, type EmailMessage } from "../src/server/notifications.js";
import { bind } from "../src/server/providers.js";
import { orderView } from "../src/server/storefront.js";
import { receiveWebhook } from "../src/server/webhooks.js";
import { createFakeRuntime } from "emdash-niaga-commerce-contracts/testing";
import { createTestDb } from "../src/testing/d1.js";
import { checkoutInput, NOW, seedCatalog, TOKEN } from "./fixtures.js";
import { world } from "./helpers.js";

beforeEach(() => resetRegistry());

describe("mock providers end to end", () => {
	it("checkout, pay by webhook, book, track to delivered, label data, emails and print events", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		registerPaymentProvider(w.pay.provider);
		registerShippingProvider(w.ship.provider);

		// A print-station-like subscriber, registered the way the autoprint plugin does.
		const printed: string[] = [];
		subscribe({ subscriber: "print-station:auto-queue", types: ["order.paid", "shipment.booked"], handle: async (e) => void printed.push(e.type) } as EventSubscription);
		const sent: EmailMessage[] = [];
		const email = bind(createEmailChannel({ send: async (m) => void sent.push(m) }), createFakeRuntime({ now: NOW }));
		const subscribers = [...registry().subscriptions, notificationSubscriber(() => ({ db, settings: w.settings, channels: [email] }))];
		const dispatch = () => dispatchEvents(db, subscribers, { now: NOW });

		// 1. Checkout.
		const order = await placeOrder(w.deps(), checkoutInput({ email: "siti@example.com" }) as never);
		expect(order.paymentUrl).toBe("https://pay.mock.invalid/invoices/mock_inv_1");

		// 2. The buyer pays at the gateway; the webhook is only a trigger, the payment is re-read.
		w.pay.provider.pay("mock_inv_1", { at: NOW, method: "qris", channel: "QRIS" });
		expect(await receiveWebhook(w.webhookDeps(), "mock-payment", w.pay.provider.webhook("mock_inv_1", { token: TOKEN, status: "paid" }))).toEqual({ status: 200, body: "processed" });
		expect(await first(db, "SELECT status, invoice_no FROM niaga_orders")).toEqual({ status: "paid", invoice_no: "INV/2026/11/0001" });

		// 3. Book the courier.
		const booked = await bookShipment(db, w.ship, order.orderId, w.ctx);
		expect(booked).toMatchObject({ ok: true, waybill: "MOCK00000001" });

		// 4. Label data for the print station, forwarded from the carrier, cached on the shipment.
		const source = createDocumentSource({ db: () => db, settings: () => w.settings, shipping: async () => w.ship });
		const label = await source.shipment(String(order.orderId));
		expect(label).toMatchObject({ status: "confirmed", previousPrints: 0, label: { waybill: "MOCK00000001", courierCode: "jne", serviceCode: "reg", weightGrams: 500, routingCode: "BDO-10" } });
		expect(JSON.stringify(label)).not.toMatch(/price|amount/i); // labels never carry prices
		const doc = await source.order(String(order.orderId));
		expect(doc).toMatchObject({ orderCode: order.code, invoice: { number: "INV/2026/11/0001", total: { amount: 84732, currency: "IDR" }, paymentMethod: "QRIS" } });
		expect(await source.packable([String(order.orderId)])).toEqual({ ok: [String(order.orderId)], skipped: [] });

		// 5. Tracking webhooks to delivered.
		const sid = (await first<{ provider_shipment_id: string }>(db, "SELECT provider_shipment_id FROM niaga_shipments"))!.provider_shipment_id;
		for (const [status, at] of [
			["picked_up", "2026-11-28T06:00:00Z"],
			["in_transit", "2026-11-28T12:00:00Z"],
			["delivered", "2026-11-29T05:00:00Z"],
		] as const) {
			w.ship.provider.advance(sid, status, { at });
			expect((await receiveWebhook(w.webhookDeps(), "mock-shipping", w.ship.provider.webhook(sid, { token: TOKEN, status, at }))).status).toBe(200);
		}
		expect(await first(db, "SELECT status, shipping_status FROM niaga_orders")).toEqual({ status: "delivered", shipping_status: "delivered" });

		// 6. The outbox: every subscriber gets its events once, emails go out once.
		await dispatch();
		await dispatch();
		expect(printed).toEqual(["order.paid", "shipment.booked"]);
		expect(sent.map((m) => m.subject)).toEqual([`Pembayaran pesanan ${order.code} diterima`, `Pesanan ${order.code} sedang dikirim`, `Pesanan ${order.code} sudah sampai`]);
		expect(sent.every((m) => m.to === "siti@example.com")).toBe(true);
		expect(sent[1]!.text).toContain("MOCK00000001");
		expect(sent[0]!.text).toContain(`/orders/${order.code}?t=${order.token}`);
		expect((await all(db, "SELECT status FROM niaga_notifications")).length).toBe(3);

		// 7. The buyer's order page.
		const view = await orderView(db, w.settings, order.code, order.token, { now: NOW });
		expect(view).toMatchObject({ status: "delivered", statusLabel: "Sampai", totals: { total: 84732, display: { total: "Rp84.732" } }, buyer: { phone: "0812-••••-•890" } });
		expect(view!.shipments[0]!.events.map((e) => e.status)).toEqual(["picked_up", "in_transit", "delivered"]);
		expect(await orderView(db, w.settings, order.code, "wrong-token")).toBeNull();
	});

	it("a buyer coming back from the payment page sees Paid even before the webhook arrives", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		const order = await placeOrder(w.deps(), checkoutInput() as never);
		expect((await orderView(db, w.settings, order.code, order.token, { now: NOW, payment: w.pay }))!.pay).toMatchObject({ url: "https://pay.mock.invalid/invoices/mock_inv_1" });
		w.pay.provider.pay("mock_inv_1");
		const view = await orderView(db, w.settings, order.code, order.token, { now: "2026-11-28T03:02:00.000Z", payment: w.pay });
		expect(view).toMatchObject({ status: "paid", statusLabel: "Dibayar", pay: null });
	});

	it("an email channel without an address or consent skips; a failed send is retried by the dispatcher", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		let fail = true;
		const sent: EmailMessage[] = [];
		const email = bind(
			createEmailChannel({
				send: async (m) => {
					if (fail) throw new Error("smtp down");
					sent.push(m);
				},
			}),
			createFakeRuntime({ now: NOW }),
		);
		const sub = notificationSubscriber(() => ({ db, settings: w.settings, channels: [email] }));
		const noEmail = await placeOrder(w.deps(), checkoutInput() as never);
		const withEmail = await placeOrder(w.deps(), checkoutInput({ email: "a@example.com", phone: "081299998888", lines: [{ variantId: 21, qty: 1 }] }) as never);
		const { markOrderPaid } = await import("../src/server/orders.js");
		await markOrderPaid(db, noEmail.orderId, {}, w.ctx);
		await markOrderPaid(db, withEmail.orderId, {}, w.ctx);
		const r1 = await dispatchEvents(db, [sub], { now: NOW });
		expect(r1).toMatchObject({ delivered: 1, retried: 1 });
		expect(await all(db, "SELECT status, error FROM niaga_notifications ORDER BY status DESC")).toEqual([
			{ status: "skipped", error: "no_address" },
			{ status: "failed", error: "Sending the email failed: smtp down" },
		]);
		fail = false;
		await dispatchEvents(db, [sub], { now: "2026-11-28T03:05:00.000Z" });
		expect(sent.map((m) => m.to)).toEqual(["a@example.com"]);
	});
});
