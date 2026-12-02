/** Ported from FaRaQueen test/checkout.test.ts (11 tests). Shipping prices follow the contracts MockShippingProvider (JNE REG 12 000 per kg). */
import { describe, expect, it } from "vitest";
import { placeOrder, priceCart } from "../src/server/checkout.js";
import { first } from "../src/server/db.js";
import { isNiagaError } from "../src/server/i18n.js";
import { releaseOrder } from "../src/server/orders.js";
import { normalizePhone } from "../src/server/util.js";
import { createBatch } from "../src/server/vouchers.js";
import { createTestDb } from "../src/testing/d1.js";
import { checkoutInput, NOW, seedCatalog } from "./fixtures.js";
import { invoices, variant, world } from "./helpers.js";

const input = (over: Record<string, unknown> = {}) => checkoutInput(over) as never;
const ctxId = { now: NOW, locale: "id-ID" };

describe("checkout", () => {
	it("normalizes Indonesian WhatsApp numbers to E.164", () => {
		expect(normalizePhone("0812-3456-7890")).toBe("+6281234567890");
		expect(normalizePhone("+62 812 3456 7890")).toBe("+6281234567890");
		expect(normalizePhone("812345678")).toBe("+62812345678");
		expect(normalizePhone("021-555-1234")).toBeNull();
	});

	it("prices the cart from the database, ignoring anything the browser claims", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const cart = await priceCart(db, [
			{ variantId: 11, qty: 1 },
			{ variantId: 12, qty: 1 },
			{ variantId: 11, qty: 1 },
			{ variantId: 999, qty: 1 },
		]);
		expect(cart.lines.map((l) => [l.sku, l.qty, l.unit_price])).toEqual([
			["BAILEY-HITAM-REG", 2, 36366],
			["BAILEY-HITAM-JUMBO", 1, 39000],
		]);
		expect(cart.subtotal).toBe(36366 * 2 + 39000);
		expect(cart.weight).toBe(750);
		expect(cart.problems).toHaveLength(1);
	});

	it("places an order: reserves stock, re-quotes shipping, opens an invoice", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		const r = await placeOrder(w.deps(), input());
		expect(r.code).toMatch(/^FQ-261128-[2-9A-Z]{4}$/);
		expect(r.paymentUrl).toBe("https://pay.mock.invalid/invoices/mock_inv_1");
		expect(r.totals.subtotal).toBe(72732);
		expect(r.totals.shippingFee).toBe(12000); // mock JNE REG, 500 g -> 1 kg
		expect(r.totals.total).toBe(84732);
		expect(await variant(db, 11)).toEqual({ stock: 3, reserved: 2 });
		const order = await first<Record<string, unknown>>(db, "SELECT * FROM niaga_orders WHERE code = ?", r.code);
		expect(order).toMatchObject({ status: "pending_payment", payment_status: "unpaid", customer_phone: "+6281234567890", courier_label: "JNE Reguler", currency: "IDR" });
		const inv = invoices(w)[0]!.input;
		expect(inv.amount).toEqual({ amount: 84732, currency: "IDR" });
		expect(inv.lines.reduce((s, l) => s + l.unitPrice.amount * l.quantity, 0)).toBe(84732);
		expect(inv.returnUrl).toBe(`http://localhost:4321/orders/${r.code}?t=${r.token}`);
		expect(inv.idempotencyKey).toBe(`${r.code}:1`);
	});

	it("refuses to oversell, even when two checkouts race for the last unit", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		await placeOrder(w.deps(), input({ lines: [{ variantId: 12, qty: 1 }] }));
		// The second buyer's cart was priced before the first order landed; the D1 CHECK still stops it.
		await expect(placeOrder(w.deps(), input({ lines: [{ variantId: 12, qty: 1 }], phone: "081299998888" }))).rejects.toMatchObject({ code: "stock" });
		expect(await variant(db, 12)).toEqual({ stock: 1, reserved: 1 });
		expect((await first<{ n: number }>(db, "SELECT count(*) AS n FROM niaga_orders"))!.n).toBe(1);
	});

	it("rejects a courier service that is not offered for the destination", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		await expect(placeOrder(world(db).deps(), input({ courier: { code: "jne", service: "ekspres-palsu" } }))).rejects.toMatchObject({ code: "shipping" });
	});

	it("validates the guest form with messages a buyer can act on", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		const err = await placeOrder(w.deps(), input({ phone: "12345" })).catch((e: unknown) => e);
		expect(isNiagaError(err) && err.localize("id-ID")).toMatch(/WhatsApp tidak valid/);
		const err2 = await placeOrder(w.deps(), input({ address: { line1: "pendek", areaLabel: "x", postalCode: "40132" } })).catch((e: unknown) => e);
		expect(isNiagaError(err2) && err2.localize("id-ID")).toMatch(/Alamat lengkap/);
		expect(isNiagaError(err2) && err2.localize("en")).toMatch(/full address/);
	});

	it("applies a voucher and records the use, and the same single-use code cannot be used twice", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		const { codes } = await createBatch(db, { name: "IG-NOV", channel: "instagram", kind: "percent", value: 10, max_discount: 5000, min_spend: 50000, first_order_only: true }, { count: 1 }, NOW);
		const r = await placeOrder(w.deps(), input({ voucherCode: codes[0] }));
		expect(r.totals.discount).toBe(5000);
		expect(r.totals.total).toBe(72732 - 5000 + 12000);
		const last = invoices(w)[0]!.input.lines.at(-1)!;
		expect(last).toEqual({ description: `Voucher ${codes[0]}`, quantity: 1, unitPrice: { amount: -5000, currency: "IDR" }, kind: "discount" });
		expect(await first(db, "SELECT status, amount, use_slot FROM niaga_voucher_redemptions")).toEqual({ status: "reserved", amount: 5000, use_slot: 1 });
		await expect(placeOrder(w.deps(), input({ lines: [{ variantId: 21, qty: 5 }], voucherCode: codes[0], phone: "081299998888" }))).rejects.toMatchObject({ code: "voucher" });
	});

	it("gives stock and the voucher back when the invoice cannot be created or the order expires", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		const { codes } = await createBatch(db, { name: "WA-1", channel: "wa", kind: "fixed", value: 3000 }, { count: 1 }, NOW);
		w.pay.provider.failCreate = true;
		await expect(placeOrder(w.deps(), input({ voucherCode: codes[0] }))).rejects.toMatchObject({ code: "payment" });
		expect(await variant(db, 11)).toEqual({ stock: 3, reserved: 0 });
		expect(await first(db, "SELECT status, use_slot FROM niaga_voucher_redemptions")).toEqual({ status: "released", use_slot: null });

		w.pay.provider.failCreate = false;
		const r = await placeOrder(w.deps(), input({ voucherCode: codes[0] }));
		expect(await releaseOrder(db, r.orderId, "expired", { key: "timeline.expired" }, ctxId)).toBe(true);
		expect(await releaseOrder(db, r.orderId, "expired", { key: "timeline.expired" }, ctxId)).toBe(false);
		expect(await variant(db, 11)).toEqual({ stock: 3, reserved: 0 });
		expect(await first(db, "SELECT status, payment_status FROM niaga_orders WHERE id = ?", r.orderId)).toEqual({ status: "expired", payment_status: "expired" });
	});

	it("reports an error for an empty cart", async () => {
		const db = await createTestDb();
		await expect(placeOrder(world(db).deps(), input({ lines: [] }))).rejects.toMatchObject({ code: "empty", name: "NiagaError" });
	});

	it("applies the free shipping programme before a voucher, and keeps the two apart on the invoice", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db, { programme: { freeShipping: { minSpend: 70000, maxDiscount: 6000 }, memberChannel: "card" } });
		const { codes } = await createBatch(db, { name: "KARTU", channel: "card", kind: "fixed", value: 5000, min_spend: 35000, first_order_only: true }, { count: 1 }, NOW);
		const r = await placeOrder(w.deps(), input({ voucherCode: codes[0] }));
		expect(r.totals).toMatchObject({ subtotal: 72732, shippingFee: 12000, shippingDiscount: 6000, discount: 5000, freeShipping: 6000, total: 72732 + 12000 - 6000 - 5000 });
		const order = await first<{ shipping_discount: number; courier_eta: string }>(db, "SELECT shipping_discount, courier_eta FROM niaga_orders WHERE code = ?", r.code);
		expect(order).toEqual({ shipping_discount: 6000, courier_eta: JSON.stringify({ min: 2, max: 3, unit: "days" }) });
		const use = await first<{ amount: number }>(db, "SELECT amount FROM niaga_voucher_redemptions WHERE order_id = (SELECT id FROM niaga_orders WHERE code = ?)", r.code);
		expect(use!.amount).toBe(5000); // the voucher's own value, not the programme's free shipping
		const lines = invoices(w)[0]!.input.lines;
		expect(lines.map((l) => l.description)).toEqual(expect.arrayContaining(["Gratis ongkir", `Voucher ${codes[0]}`]));
		expect(lines.reduce((s, l) => s + l.unitPrice.amount * l.quantity, 0)).toBe(r.totals.total);
	});

	it("gives no free shipping below the programme minimum", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db, { programme: { freeShipping: { minSpend: 100000, maxDiscount: 20000 }, memberChannel: "card" } });
		const r = await placeOrder(w.deps(), input());
		expect(r.totals.freeShipping).toBe(0);
		expect(r.totals.total).toBe(84732);
	});
});

describe("checkout, new in core", () => {
	it("folds discount lines into one line for a provider without negative lines", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db);
		(w.pay.provider.capabilities as { negativeLines: boolean }).negativeLines = false;
		const { codes } = await createBatch(db, { name: "X", channel: "wa", kind: "fixed", value: 3000 }, { count: 1 }, NOW);
		const r = await placeOrder(w.deps(), input({ voucherCode: codes[0] }));
		expect(invoices(w)[0]!.input.lines).toEqual([{ description: `Pesanan ${r.code}`, quantity: 1, unitPrice: { amount: r.totals.total, currency: "IDR" }, kind: "product" }]);
	});

	it("writes order.created to the outbox in the same batch as the order", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const r = await placeOrder(world(db).deps(), input());
		const ev = await first<{ type: string; data: string }>(db, "SELECT type, data FROM niaga_events");
		expect(ev!.type).toBe("order.created");
		expect(JSON.parse(ev!.data)).toEqual({ orderId: String(r.orderId), orderCode: r.code, total: { amount: 84732, currency: "IDR" }, reservationExpiresAt: "2026-11-28T04:00:00.000Z" });
	});

	it("uses the store's order prefix, time zone and order page path", async () => {
		const db = await createTestDb();
		await seedCatalog(db);
		const w = world(db, { orderPrefix: "NY", locale: { defaultLocale: "en-US", locales: ["en"], timeZone: "America/New_York", currency: "IDR", country: "ID", units: { weight: "g", length: "cm" } }, paths: { order: "/pesanan/{code}?t={token}", voucher: "/v/{code}", account: "/akun" } });
		// 03:00 UTC on 28 Nov is still 27 Nov in New York.
		const r = await placeOrder(w.deps(), input());
		expect(r.code).toMatch(/^NY-261127-/);
		expect(invoices(w)[0]!.input.returnUrl).toBe(`http://localhost:4321/pesanan/${r.code}?t=${r.token}`);
		// The store's default locale is English here, so the buyer's invoice is too.
		expect(invoices(w)[0]!.input.lines.find((l) => l.kind === "shipping")!.description).toBe("Shipping JNE Reguler");
	});
});
