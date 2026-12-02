import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/index.js";
import {
	MockPaymentProvider,
	MOCK_REFERENCE_USED,
	MockShippingProvider,
	createFailingRuntime,
	createFakeRuntime,
	sampleInvoiceInput,
	sampleRateQuery,
} from "../src/testing/index.js";

const TOKEN = "mock-token-value";
const rt = () => createFakeRuntime({ credentials: { webhookToken: TOKEN } });

describe("fake runtime", () => {
	it("routes requests, records them, and parses JSON bodies", async () => {
		const r = createFakeRuntime({ routes: [{ method: "POST", url: "https://api.example/v1/*", reply: { status: 201, json: { ok: true } } }] });
		const res = await r.fetch("https://api.example/v1/things", { method: "POST", body: JSON.stringify({ a: 1 }), headers: { Authorization: "Bearer x" } });
		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({ ok: true });
		expect(r.calls).toEqual([{ method: "POST", url: "https://api.example/v1/things", headers: { authorization: "Bearer x" }, body: '{"a":1}', json: { a: 1 } }]);
	});

	it("throws on a request no route expects, and handlers see the request", async () => {
		const r = createFakeRuntime({ routes: [{ url: /\/echo$/, reply: (req) => ({ json: { method: req.method } }) }] });
		expect(await (await r.fetch("https://x.example/echo")).json()).toEqual({ method: "GET" });
		await expect(r.fetch("https://x.example/other")).rejects.toThrow(/no route for GET/);
	});

	it("has a fixed clock, Indonesian locale defaults and captured logs", () => {
		const r = createFakeRuntime();
		expect(r.now().toISOString()).toBe("2026-12-02T03:00:00.000Z");
		expect(r.locale).toMatchObject({ timeZone: "Asia/Jakarta", currency: "IDR", country: "ID" });
		r.log.warn("hello", { a: 1 });
		expect(r.logs).toEqual([{ level: "warn", message: "hello", meta: { a: 1 } }]);
	});

	it("a failing runtime answers every request with the given status", async () => {
		const r = createFailingRuntime(503);
		expect((await r.fetch("https://anything.example/")).status).toBe(503);
	});
});

describe("MockPaymentProvider", () => {
	it("opens an invoice once per idempotency key and reports the buyer's payment", async () => {
		const pay = new MockPaymentProvider();
		const r = rt();
		const a = await pay.createInvoice(r, sampleInvoiceInput());
		const again = await pay.createInvoice(r, sampleInvoiceInput());
		expect(again.invoiceId).toBe(a.invoiceId);
		expect((await pay.getPayment(r, a.invoiceId)).status).toBe("open");
		pay.pay(a.invoiceId, { method: "virtual_account", channel: "VA_BCA", at: "2026-12-02T03:10:00.000Z" });
		expect(await pay.getPayment(r, a.invoiceId)).toMatchObject({
			status: "paid",
			amount: { amount: 48366, currency: "IDR" },
			method: { family: "virtual_account", channel: "VA_BCA" },
			paidAt: "2026-12-02T03:10:00.000Z",
		});
	});

	it("refuses lines that do not add up, a foreign currency, and missing credentials", async () => {
		const pay = new MockPaymentProvider();
		await expect(pay.createInvoice(rt(), sampleInvoiceInput({ amount: { amount: 1, currency: "IDR" } }))).rejects.toMatchObject({ code: "invalid_request" });
		await expect(pay.createInvoice(rt(), sampleInvoiceInput({ amount: { amount: 48366, currency: "USD" } }))).rejects.toMatchObject({ code: "invalid_request" });
		await expect(pay.createInvoice(createFakeRuntime(), sampleInvoiceInput())).rejects.toMatchObject({ code: "not_configured" });
	});

	it("verifies its webhook by token and parses it to a stable event", async () => {
		const pay = new MockPaymentProvider();
		const r = rt();
		const inv = await pay.createInvoice(r, sampleInvoiceInput());
		expect(await pay.verifyWebhook(r, pay.webhook(inv.invoiceId, { token: TOKEN }))).toEqual({ ok: true, trust: "token" });
		expect(await pay.verifyWebhook(r, pay.webhook(inv.invoiceId, { token: "wrong" }))).toEqual({ ok: false, reason: "bad_signature" });
		expect(await pay.verifyWebhook(r, pay.webhook(inv.invoiceId))).toEqual({ ok: false, reason: "missing_signature" });
		expect(pay.parseWebhook(r, pay.webhook(inv.invoiceId, { token: TOKEN }))).toEqual({
			type: "payment.updated",
			eventId: `payment.updated:dlv_${inv.invoiceId}`,
			invoiceId: inv.invoiceId,
			orderCode: "NG-261202-TEST",
			statusHint: "open",
		});
	});

	it("cancels open invoices, refuses to cancel paid ones, refunds once per refund id", async () => {
		const pay = new MockPaymentProvider();
		const r = rt();
		const open = await pay.createInvoice(r, sampleInvoiceInput());
		await pay.cancelInvoice(r, open.invoiceId);
		expect((await pay.getPayment(r, open.invoiceId)).status).toBe("cancelled");
		const paid = await pay.createInvoice(r, sampleInvoiceInput({ idempotencyKey: "NG-261202-TEST:2" }));
		pay.pay(paid.invoiceId);
		await expect(pay.cancelInvoice(r, paid.invoiceId)).rejects.toBeInstanceOf(ProviderError);
		const ref = await pay.refund(r, { invoiceId: paid.invoiceId, refundId: "rf-1", amount: { amount: 12000, currency: "IDR" } });
		expect(await pay.refund(r, { invoiceId: paid.invoiceId, refundId: "rf-1", amount: { amount: 12000, currency: "IDR" } })).toEqual(ref);
		expect((await pay.getPayment(r, paid.invoiceId)).status).toBe("partially_refunded");
		await expect(pay.refund(r, { invoiceId: paid.invoiceId, refundId: "rf-2", amount: { amount: 40000, currency: "IDR" } })).rejects.toMatchObject({ code: "invalid_request" });
	});

	it("reports actual fees for paid invoices and estimates 1 % by default", async () => {
		const pay = new MockPaymentProvider();
		const r = rt();
		const inv = await pay.createInvoice(r, sampleInvoiceInput());
		pay.pay(inv.invoiceId, { at: "2026-12-02T03:10:00.000Z" });
		const { fees } = await pay.listActualFees(r, { from: "2026-12-01T00:00:00.000Z", to: "2026-12-03T00:00:00.000Z" });
		expect(fees).toHaveLength(1);
		expect(fees[0]).toMatchObject({ transactionId: inv.transactionId, total: { amount: 484, currency: "IDR" } });
		expect(pay.estimateFee(r, { amount: { amount: 48366, currency: "IDR" } }).total).toEqual({ amount: 484, currency: "IDR" });
	});
});

describe("MockShippingProvider", () => {
	it("searches areas, rates per started kilogram, books once per key, tracks and labels", async () => {
		const ship = new MockShippingProvider();
		const r = rt();
		expect((await ship.searchAreas(r, "coblong", "ID")).map((a) => a.id)).toEqual(["MOCK-40132"]);
		const rates = await ship.quoteRates(r, sampleRateQuery({ couriers: ["jne"] }));
		expect(rates.map((x) => `${x.courierCode}/${x.serviceCode}:${x.price.amount}`)).toEqual(["jne/reg:12000", "jne/yes:22000"]);
		const q = sampleRateQuery();
		const input = { idempotencyKey: "NG-1", orderCode: "NG-1", courierCode: "jne", serviceCode: "reg", origin: q.origin, destination: q.destination, items: q.items, kind: "outbound" as const };
		const a = await ship.book(r, input);
		await expect(ship.book(r, input)).rejects.toMatchObject({ code: "conflict", options: { vendorCode: MOCK_REFERENCE_USED } });
		expect(a).toMatchObject({ status: "confirmed", waybill: "MOCK00000001", price: { amount: 12000, currency: "IDR" } });
		ship.advance(a.providerShipmentId, "picked_up", { at: "2026-12-02T05:00:00.000Z" });
		expect((await ship.track(r, a.providerShipmentId)).events.map((e) => e.status)).toEqual(["confirmed", "picked_up"]);
		expect(await ship.labelData(r, a.providerShipmentId)).toMatchObject({
			waybill: "MOCK00000001",
			barcode: { symbology: "code128" },
			courierName: "JNE",
			serviceCode: "reg",
			weightGrams: 400,
			items: [{ name: "Bailey Cardi Rajut", description: "Hitam, Reguler", sku: "BAILEY-HITAM-REG", quantity: 1, weightGrams: 400 }],
		});
		await expect(ship.cancel(r, a.providerShipmentId, "late")).rejects.toMatchObject({ code: "conflict" });
	});

	it("refuses a second live booking with the same reference and frees it after a cancel, as Biteship does", async () => {
		const ship = new MockShippingProvider();
		const r = rt();
		const q = sampleRateQuery();
		const input = { idempotencyKey: "NG-3", orderCode: "NG-3", courierCode: "jne", serviceCode: "reg", origin: q.origin, destination: q.destination, items: q.items, kind: "outbound" as const };
		const first = await ship.book(r, input);
		await expect(ship.book(r, input)).rejects.toMatchObject({ code: "conflict", options: { vendorCode: "reference_id_used", retryable: false } });
		await ship.cancel(r, first.providerShipmentId, "wrong courier");
		const again = await ship.book(r, input);
		expect(again.providerShipmentId).not.toBe(first.providerShipmentId);
		expect(again.waybill).not.toBe(first.waybill);
		expect((await ship.track(r, first.providerShipmentId)).status).toBe("cancelled");
		await expect(ship.book(r, input)).rejects.toMatchObject({ code: "conflict" });
	});

	it("parses a tracking webhook to status and waybill events", async () => {
		const ship = new MockShippingProvider();
		const r = rt();
		const q = sampleRateQuery();
		const b = await ship.book(r, { idempotencyKey: "NG-2", orderCode: "NG-2", courierCode: "sicepat", serviceCode: "reg", origin: q.origin, destination: q.destination, items: q.items, kind: "outbound" });
		const wh = ship.webhook(b.providerShipmentId, { token: TOKEN, status: "delivered", at: "2026-12-04T03:00:00.000Z" });
		expect(await ship.verifyWebhook(r, wh)).toEqual({ ok: true, trust: "token" });
		expect(ship.parseWebhook(r, wh).map((e) => e.type)).toEqual(["shipment.status", "shipment.waybill"]);
	});
});
