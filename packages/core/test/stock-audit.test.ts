/**
 * Ported from FaRaQueen test/admin-stock-audit.test.ts (docs/ADMIN-STOCK-AUDIT.md, 20 tests). Each test reproduces one
 * finding or proves one guarantee, including the races: Promise.all over the node:sqlite shim interleaves at every
 * await, like parallel Worker requests against one D1 database. Admin header tests that belonged to FaRaQueen's own
 * admin Worker are replaced by EmDash's admin; their storefront counterparts stay.
 */
import { MockShippingProvider, createFakeRuntime } from "emdash-niaga-commerce-contracts/testing";
import { ProviderError, type BookInput, type Booking, type ProviderRuntime } from "emdash-niaga-commerce-contracts";
import { describe, expect, it } from "vitest";
import { listOrders } from "../src/server/admin-queue.js";
import { placeOrder } from "../src/server/checkout.js";
import { first, type Db, type DbStatement } from "../src/server/db.js";
import { packable } from "../src/server/documents.js";
import { bookShipment, openReturn, resolveReturn, restockReturn } from "../src/server/fulfillment.js";
import { blockCrossSiteForm } from "../src/server/http.js";
import { markOrderPaid, reconcilePayment, releaseOrder } from "../src/server/orders.js";
import { bind } from "../src/server/providers.js";
import { saveVariantEdits } from "../src/server/stock.js";
import { addMinutes } from "../src/server/time.js";
import { jsonLd } from "../src/server/util.js";
import { createBatch } from "../src/server/vouchers.js";
import { createTestDb } from "../src/testing/d1.js";
import { checkoutInput, NOW, seedCatalog, TOKEN } from "./fixtures.js";
import { expectReservationsMatchPendingOrders, paidOrder, variant, world, type World } from "./helpers.js";

const input = (over: Record<string, unknown> = {}) => checkoutInput(over) as never;
const ctxId = { now: NOW, locale: "id-ID" };

/** Shipping double that takes a while to answer and counts the bookings it was asked for. */
class SlowShipping extends MockShippingProvider {
	calls: string[] = [];
	fail = false;
	override async book(rt: ProviderRuntime, input: BookInput): Promise<Booking> {
		this.calls.push(input.idempotencyKey);
		await new Promise((r) => setTimeout(r, 15));
		if (this.fail) throw new ProviderError(this.id, "upstream_unavailable", "carrier down", { retryable: true });
		return super.book(rt, input);
	}
}
const slow = () => {
	const p = new SlowShipping();
	return bind(p, createFakeRuntime({ credentials: { webhookToken: TOKEN }, now: NOW }));
};

async function setup() {
	const db = await createTestDb();
	await seedCatalog(db);
	return world(db);
}

describe("stock: reservation, sale, release", () => {
	it("two parallel checkouts for the last unit: exactly one order, no oversell", async () => {
		const w = await setup(); // variant 12 has 1 unit
		const results = await Promise.allSettled([
			placeOrder(w.deps(), input({ lines: [{ variantId: 12, qty: 1 }] })),
			placeOrder(w.deps(), input({ lines: [{ variantId: 12, qty: 1 }], phone: "081299998888" })),
			placeOrder(w.deps(), input({ lines: [{ variantId: 12, qty: 1 }], phone: "081277776666" })),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(["stock", "stock"]);
		expect(await variant(w.db, 12)).toEqual({ stock: 1, reserved: 1 });
		expect(await first(w.db, "SELECT count(*) AS n FROM niaga_orders")).toEqual({ n: 1 });
	});

	it("negative stock and reservations above stock are impossible in the database itself", async () => {
		const w = await setup();
		await expect(w.db.prepare("UPDATE niaga_variants SET stock = -1 WHERE id = 21").run()).rejects.toThrow(/CHECK/);
		await expect(w.db.prepare("UPDATE niaga_variants SET reserved = 11 WHERE id = 21").run()).rejects.toThrow(/CHECK/);
		expect(await variant(w.db, 21)).toEqual({ stock: 10, reserved: 0 });
	});

	it("expiry releases the reservation; paying converts it to a sale; the invariant holds throughout", async () => {
		const w = await setup();
		const a = await placeOrder(w.deps(), input({ lines: [{ variantId: 21, qty: 2 }] }));
		const b = await placeOrder(w.deps(), input({ lines: [{ variantId: 21, qty: 3 }], phone: "081299998888" }));
		expect(await variant(w.db, 21)).toEqual({ stock: 10, reserved: 5 });
		await expectReservationsMatchPendingOrders(w.db, expect);
		await releaseOrder(w.db, a.orderId, "expired", { key: "timeline.expired" }, ctxId);
		await markOrderPaid(w.db, b.orderId, {}, w.ctx);
		expect(await variant(w.db, 21)).toEqual({ stock: 7, reserved: 0 });
		await expectReservationsMatchPendingOrders(w.db, expect);
	});

	it("HIGH: a payment that lands after an admin cancel no longer eats other buyers' reservations (no oversell)", async () => {
		const w = await setup(); // variant 11: 3 units
		const a = await placeOrder(w.deps(), input({ lines: [{ variantId: 11, qty: 1 }] })); // mock_inv_1
		await placeOrder(w.deps(), input({ lines: [{ variantId: 11, qty: 2 }], phone: "081299998888" })); // mock_inv_2
		expect(await variant(w.db, 11)).toEqual({ stock: 3, reserved: 3 });

		// Admin cancels A (buyer said "batal" on WhatsApp); the invoice stays payable until it expires, and A pays.
		expect(await releaseOrder(w.db, a.orderId, "cancelled", { key: "timeline.cancelled_by_admin", params: { reason: "test" } }, ctxId)).toBe(true);
		w.pay.provider.pay("mock_inv_1");
		expect((await reconcilePayment(w.db, w.pay, a.orderId, { ...w.ctx, actor: "webhook:mock-payment" })).result).toBe("late_paid");

		// A sold 1 unit, B still holds 2: nothing is left for a third buyer.
		expect(await variant(w.db, 11)).toEqual({ stock: 2, reserved: 2 });
		await expectReservationsMatchPendingOrders(w.db, expect);
		await expect(placeOrder(w.deps(), input({ lines: [{ variantId: 11, qty: 1 }], phone: "081277776666" }))).rejects.toMatchObject({ code: "stock" });
		const ev = await first<{ message: string }>(w.db, "SELECT message FROM niaga_order_events WHERE order_id = ? AND type = 'paid'", a.orderId);
		expect(ev!.message).toMatch(/dibatalkan/);
		const paid = await first<{ data: string }>(w.db, "SELECT data FROM niaga_events WHERE type = 'order.paid'");
		expect(JSON.parse(paid!.data)).toMatchObject({ late: true, needsAttention: false });
	});

	it("HIGH: cancel and payment racing (the order is read as pending, then cancelled before the paid batch) count stock once", async () => {
		const w = await setup();
		const a = await placeOrder(w.deps(), input({ lines: [{ variantId: 11, qty: 1 }] }));
		await placeOrder(w.deps(), input({ lines: [{ variantId: 11, qty: 2 }], phone: "081299998888" }));
		// markOrderPaid reads the order, then its items; the admin's cancel lands in between.
		let fired = false;
		const racing: Db = {
			batch: w.db.batch.bind(w.db),
			prepare(sql: string) {
				const st = w.db.prepare(sql);
				if (fired || !sql.startsWith("SELECT * FROM niaga_order_items")) return st;
				fired = true;
				return {
					bind: (...p: unknown[]) => ({
						all: async () => {
							await releaseOrder(w.db, a.orderId, "cancelled", { key: "timeline.expired" }, ctxId);
							return st.bind(...p).all();
						},
					}),
				} as unknown as DbStatement;
			},
		};
		expect(await markOrderPaid(racing, a.orderId, {}, w.ctx)).toBe("late_paid");
		expect(await variant(w.db, 11)).toEqual({ stock: 2, reserved: 2 });
		await expectReservationsMatchPendingOrders(w.db, expect);
	});

	it("HIGH: a stale admin stock form never undoes a sale that happened while it was open", async () => {
		const w = await setup(); // variant 21: 10 units
		// Admin opens the product page (form shows 10). A web sale of 2 lands. Admin only changes the price and saves.
		await paidOrder(w, { lines: [{ variantId: 21, qty: 2 }] });
		expect(await variant(w.db, 21)).toEqual({ stock: 8, reserved: 0 });
		const r = await saveVariantEdits(w.db, 2, [{ id: 21, stock: 10, shownStock: 10, price: 13000, active: true }], { actor: "admin", now: NOW });
		expect(r.errors).toEqual([]);
		expect(await first(w.db, "SELECT stock, price FROM niaga_variants WHERE id = 21")).toEqual({ stock: 8, price: 13000 });

		// Stock opname: the admin counted 6 on the shelf when the page said 10, so 4 are missing; 2 more were sold since.
		const r2 = await saveVariantEdits(w.db, 2, [{ id: 21, stock: 6, shownStock: 10, price: 13000, active: true }], { actor: "admin", note: "opname", now: NOW });
		expect(r2.drifted).toEqual(["CIPUT-HITAM"]);
		expect(await variant(w.db, 21)).toEqual({ stock: 4, reserved: 0 });
		expect(await first(w.db, "SELECT delta, reason, ref FROM niaga_stock_movements WHERE reason = 'admin_edit'")).toEqual({ delta: -4, reason: "admin_edit", ref: "opname" });
	});

	it("admin stock edits refuse to go below reserved units or below zero, and write nothing on error", async () => {
		const w = await setup(); // variant 11: 3 units, variant 12: 1 unit
		await placeOrder(w.deps(), input({ lines: [{ variantId: 11, qty: 2 }] }));
		const r = await saveVariantEdits(
			w.db,
			1,
			[
				{ id: 11, stock: 1, shownStock: 3, price: null, active: true },
				{ id: 12, stock: 5, shownStock: 1, price: null, active: true },
			],
			{ actor: "admin", now: NOW },
		);
		expect(r.errors).toEqual([{ sku: "BAILEY-HITAM-REG", key: "stock.below_reserved", params: { reserved: 2, stock: 3 } }]);
		expect(r.saved).toBe(0);
		expect(await variant(w.db, 11)).toEqual({ stock: 3, reserved: 2 });
		expect(await variant(w.db, 12)).toEqual({ stock: 1, reserved: 0 });
		const r2 = await saveVariantEdits(w.db, 1, [{ id: 12, stock: -3, shownStock: 1, price: null, active: true }], { actor: "admin", now: NOW });
		expect(r2.errors).toHaveLength(1);
		// A form opened before this change (no shown stock) is refused rather than guessed at.
		const r3 = await saveVariantEdits(w.db, 1, [{ id: 12, stock: 4, shownStock: null, price: null, active: true }], { actor: "admin", now: NOW });
		expect(r3.errors.map((e) => e.key)).toEqual(["stock.stale_page"]);
		expect(await variant(w.db, 12)).toEqual({ stock: 1, reserved: 0 });
		// Another product's variant id cannot be edited through this product's form.
		const r4 = await saveVariantEdits(w.db, 2, [{ id: 12, stock: 9, shownStock: 1, price: null, active: true }], { actor: "admin", now: NOW });
		expect(r4.saved).toBe(0);
		expect(await variant(w.db, 12)).toEqual({ stock: 1, reserved: 0 });
	});

	it("MEDIUM: resending a parcel that was already restocked takes the units off the shelf again", async () => {
		const w = await setup();
		const o = await paidOrder(w, { lines: [{ variantId: 21, qty: 2 }] });
		await bookShipment(w.db, w.ship, o.orderId, w.ctx);
		const rid = await openReturn(w.db, o.orderId, "failed_delivery", "Alamat tidak ditemukan", "admin", w.ctx);
		expect(await variant(w.db, 21)).toEqual({ stock: 8, reserved: 0 });
		await restockReturn(w.db, rid, "admin", w.ctx); // parcel back on the shelf
		expect(await variant(w.db, 21)).toEqual({ stock: 10, reserved: 0 });
		await resolveReturn(w.db, { shipping: w.ship }, rid, { resolution: "resend" }, "admin", w.ctx); // same units go out again
		expect(await variant(w.db, 21)).toEqual({ stock: 8, reserved: 0 });
		expect(await first(w.db, "SELECT delta FROM niaga_stock_movements WHERE reason = 'resend'")).toEqual({ delta: -2 });
	});
});

describe("courier booking idempotency", () => {
	it("HIGH: a double click (or bulk and single booking at once) books one carrier order, not two", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		const ship = slow();
		const results = await Promise.all([1, 2, 3].map(() => bookShipment(w.db, ship, o.orderId, w.ctx)));
		expect(ship.provider.calls).toEqual([o.code]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(await first(w.db, "SELECT count(*) AS n FROM niaga_shipments")).toEqual({ n: 1 });
		expect(await first(w.db, "SELECT status, shipping_status FROM niaga_orders")).toEqual({ status: "ready_to_ship", shipping_status: "booked" });
	});

	it("a failed booking releases its claim so the admin can retry, and the failure is on the timeline", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		const ship = slow();
		ship.provider.fail = true;
		await expect(bookShipment(w.db, ship, o.orderId, w.ctx)).rejects.toThrow(/carrier down/);
		expect(await first(w.db, "SELECT count(*) AS n FROM niaga_shipments")).toEqual({ n: 0 });
		expect(await first<{ message: string }>(w.db, "SELECT message FROM niaga_order_events WHERE type = 'shipment_failed'")).toMatchObject({ message: expect.stringMatching(/carrier down/) });
		ship.provider.fail = false;
		expect(await bookShipment(w.db, ship, o.orderId, w.ctx)).toMatchObject({ ok: true });
	});

	it("a claim left by a request that died mid-call blocks rebooking for 10 minutes, then lets go with a warning", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		await w.db.prepare("INSERT INTO niaga_shipments (order_id, kind, provider, claim_key, status, created_at, updated_at) VALUES (?, 'outbound', 'mock-shipping', ?, 'booking', ?, ?)").bind(o.orderId, o.code, NOW, NOW).run();
		const ship = slow();
		expect(await bookShipment(w.db, ship, o.orderId, { ...w.ctx, now: addMinutes(NOW, 5) })).toMatchObject({ ok: false });
		expect(await bookShipment(w.db, ship, o.orderId, { ...w.ctx, now: addMinutes(NOW, 11) })).toMatchObject({ ok: true });
		expect(ship.provider.calls).toHaveLength(1);
		expect(await first<{ message: string }>(w.db, "SELECT message FROM niaga_order_events WHERE type = 'shipment_failed'")).toMatchObject({ message: expect.stringMatching(/Mock shipping/) });
	});

	it("MEDIUM: resolving a resend twice at once books one resend parcel", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		const ship = slow();
		await bookShipment(w.db, ship, o.orderId, w.ctx);
		const rid = await openReturn(w.db, o.orderId, "failed_delivery", "Paket ditolak", "admin", w.ctx);
		const results = await Promise.allSettled([1, 2].map(() => resolveReturn(w.db, { shipping: ship }, rid, { resolution: "resend" }, "admin", w.ctx)));
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(await first(w.db, "SELECT count(*) AS n FROM niaga_shipments WHERE kind = 'resend'")).toEqual({ n: 1 });
		expect(await first(w.db, "SELECT claim_key FROM niaga_shipments WHERE kind = 'resend'")).toEqual({ claim_key: `${o.code}-R1` });
		expect(await first(w.db, "SELECT status, resolution FROM niaga_returns")).toEqual({ status: "resolved", resolution: "resend" });
	});

	it("a resend that the carrier refuses leaves the case open and the stock untouched", async () => {
		const w = await setup();
		const o = await paidOrder(w, { lines: [{ variantId: 21, qty: 1 }] });
		const ship = slow();
		await bookShipment(w.db, ship, o.orderId, w.ctx);
		const rid = await openReturn(w.db, o.orderId, "failed_delivery", "Paket kembali", "admin", w.ctx);
		await restockReturn(w.db, rid, "admin", w.ctx);
		ship.provider.fail = true;
		await expect(resolveReturn(w.db, { shipping: ship }, rid, { resolution: "resend" }, "admin", w.ctx)).rejects.toThrow(/carrier down/);
		expect(await first(w.db, "SELECT status, resolution FROM niaga_returns")).toEqual({ status: "received", resolution: null });
		expect(await variant(w.db, 21)).toEqual({ stock: 10, reserved: 0 });
	});

	it("Phase 1 note: a duplicate reference means the carrier already holds the order; never book again blindly", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		class Dup extends MockShippingProvider {
			calls = 0;
			override async book(): Promise<Booking> {
				this.calls++;
				throw new ProviderError(this.id, "conflict", "reference_id already used", { status: 400, vendorCode: "reference_id_used" });
			}
		}
		const dup = bind(new Dup(), createFakeRuntime({ credentials: { webhookToken: TOKEN }, now: NOW }));
		expect(await bookShipment(w.db, dup, o.orderId, w.ctx)).toMatchObject({ ok: false, key: "shipment.already_booked_check" });
		expect(await first(w.db, "SELECT status, claim_key FROM niaga_shipments")).toEqual({ status: "needs_check", claim_key: o.code });
		// A second click does not call the carrier again, even after the stale-claim window.
		expect(await bookShipment(w.db, dup, o.orderId, { ...w.ctx, now: addMinutes(NOW, 30) })).toMatchObject({ ok: false, key: "shipment.already_active" });
		expect(dup.provider.calls).toBe(1);
	});
});

describe("admin views", () => {
	it("MEDIUM: the order list date filter uses store-time-zone days, not UTC days", async () => {
		const w = await setup();
		// 29 Nov 01:30 WIB is still 28 Nov in UTC; 30 Nov 00:30 WIB is still 29 Nov in UTC.
		const early = await placeOrder(w.deps({ now: "2026-11-28T18:30:00.000Z" }), input({ lines: [{ variantId: 21, qty: 1 }] }));
		const evening = await placeOrder(w.deps({ now: "2026-11-29T17:30:00.000Z" }), input({ lines: [{ variantId: 21, qty: 1 }], phone: "081299998888" }));
		const codes = async (from: string, to: string) => (await listOrders(w.db, { tab: "semua", from, to }, "Asia/Jakarta")).map((o) => o.code).sort();
		expect(await codes("2026-11-29", "2026-11-29")).toEqual([early.code]);
		expect(await codes("2026-11-28", "2026-11-28")).toEqual([]);
		expect(await codes("2026-11-29", "2026-11-30")).toEqual([early.code, evening.code].sort());
		expect(await codes("bukan-tanggal", "")).toHaveLength(2); // junk input is ignored, not a crash
	});

	it("MEDIUM: invoice numbers follow the store-time-zone month of the payment", async () => {
		const w = await setup();
		const o = await placeOrder(w.deps(), input());
		// Paid 1 Dec 01:00 WIB (30 Nov 18:00 UTC): the invoice is dated 1 Dec, so it belongs to December's series.
		await markOrderPaid(w.db, o.orderId, { paidAt: "2026-11-30T18:00:00.000Z" }, w.ctx);
		expect(await first(w.db, "SELECT invoice_no FROM niaga_orders")).toEqual({ invoice_no: "INV/2026/12/0001" });
	});

	it("MEDIUM: the packing list only takes paid orders and says which ones it skipped", async () => {
		const w = await setup();
		const paid = await paidOrder(w, { lines: [{ variantId: 21, qty: 2 }] });
		const unpaid = await placeOrder(w.deps(), input({ lines: [{ variantId: 21, qty: 1 }], phone: "081299998888" }));
		const cancelled = await placeOrder(w.deps(), input({ lines: [{ variantId: 11, qty: 1 }], phone: "081277776666" }));
		await releaseOrder(w.db, cancelled.orderId, "cancelled", { key: "timeline.expired" }, ctxId);
		const r = await packable(w.db, [paid.orderId, unpaid.orderId, cancelled.orderId, 999]);
		expect(r.ok).toEqual([String(paid.orderId)]);
		expect(r.skipped.map((s) => s.code)).toEqual([unpaid.code, cancelled.code, "#999"]);
	});
});

describe("vouchers under concurrency", () => {
	it("a single-use code tried by three parallel checkouts is used exactly once", async () => {
		const w = await setup();
		const { codes } = await createBatch(w.db, { name: "KARTU", channel: "card", kind: "fixed", value: 3000 }, { count: 1 }, NOW);
		const results = await Promise.allSettled(
			["081211110000", "081222220000", "081233330000"].map((phone) => placeOrder(w.deps(), input({ lines: [{ variantId: 21, qty: 1 }], voucherCode: codes[0], phone }))),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(await first(w.db, "SELECT count(*) AS n FROM niaga_voucher_redemptions WHERE status = 'reserved'")).toEqual({ n: 1 });
		expect(await variant(w.db, 21)).toEqual({ stock: 10, reserved: 1 }); // losers reserved nothing
	});
});

describe("storefront security", () => {
	const post = (headers: Record<string, string>) => new Request("https://store.example/api/niaga/checkout", { method: "POST", headers });
	const url = new URL("https://store.example/api/niaga/checkout");

	it("refuses cross-site form posts (CSRF), allows the store's own forms and JSON", () => {
		const form = { "content-type": "application/x-www-form-urlencoded" };
		expect(blockCrossSiteForm(post({ ...form, "sec-fetch-site": "cross-site" }), url)).toBe(true);
		expect(blockCrossSiteForm(post({ ...form, "sec-fetch-site": "same-site" }), url)).toBe(true);
		expect(blockCrossSiteForm(post({ ...form, origin: "https://evil.example" }), url)).toBe(true);
		expect(blockCrossSiteForm(post({ "content-type": "text/plain", "sec-fetch-site": "cross-site" }), url)).toBe(true);
		expect(blockCrossSiteForm(post({ ...form, "sec-fetch-site": "same-origin" }), url)).toBe(false);
		expect(blockCrossSiteForm(post({ ...form, origin: "https://store.example" }), url)).toBe(false);
		expect(blockCrossSiteForm(post({ "content-type": "application/json", "sec-fetch-site": "cross-site" }), url)).toBe(false);
	});

	it("LOW: JSON-LD built from product data cannot close its <script> tag", () => {
		const out = jsonLd({ name: "Cardigan </script><script>alert(1)</script>" });
		expect(out).not.toContain("</script>");
		expect(JSON.parse(out)).toEqual({ name: "Cardigan </script><script>alert(1)</script>" });
	});
});

export type { World };
