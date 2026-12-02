/**
 * Ported from FaRaQueen test/admin-ux.test.ts (work queue, tabs, next step, handover, address edit, courier text and the
 * role gate). The sales trend half of that file is in reports.test.ts.
 */
import { MockShippingProvider, createFakeRuntime } from "emdash-niaga-commerce-contracts/testing";
import type { BookInput, Booking, ProviderRuntime } from "emdash-niaga-commerce-contracts";
import { describe, expect, it } from "vitest";
import { ageText, listOrders, nextStep, resolveTab, stepText, tabCounts, workQueue } from "../src/server/admin-queue.js";
import { placeOrder } from "../src/server/checkout.js";
import { all, first, run, type Db } from "../src/server/db.js";
import { bookShipment, markHandedOver, openReturn, updateShippingAddress } from "../src/server/fulfillment.js";
import { markOrderPaid } from "../src/server/orders.js";
import { bind } from "../src/server/providers.js";
import { canSeeFees, canSeeSales, resolveRole, setRole } from "../src/server/roles.js";
import { cleanCourierText, needsCleaning } from "../src/server/text.js";
import { createTestDb } from "../src/testing/d1.js";
import { checkoutInput, NOW, seedCatalog, TOKEN } from "./fixtures.js";
import { world, type World } from "./helpers.js";

const TZ = "Asia/Jakarta";

async function order(w: World, at: string, over: Record<string, unknown> = {}, pay?: { at?: string; method?: string; family?: string }) {
	const o = await placeOrder(w.deps({ now: at }), checkoutInput({ lines: [{ variantId: 21, qty: 1 }], ...over }) as never);
	if (pay) await markOrderPaid(w.db, o.orderId, { method: pay.method ?? "QRIS", family: pay.family ?? "qris", paidAt: pay.at ?? at }, { ...w.ctx, now: pay.at ?? at });
	return o;
}

async function setup() {
	const db = await createTestDb();
	await seedCatalog(db);
	return world(db);
}

class RecordingShipping extends MockShippingProvider {
	sent: BookInput[] = [];
	override async book(rt: ProviderRuntime, input: BookInput): Promise<Booking> {
		this.sent.push(input);
		return super.book(rt, input);
	}
}

describe("work queue, tabs and the next step", () => {
	it('splits ready-to-ship into "ready to print" and "ready to ship" by the printed label, and counts the queue', async () => {
		const w = await setup();
		const paid = await order(w, NOW, {}, {});
		const booked = await order(w, NOW, { phone: "081211112222" }, {});
		const printed = await order(w, NOW, { phone: "081233334444", courier: { code: "sicepat", service: "reg" } }, { method: "OVO", family: "ewallet" });
		await order(w, NOW, { phone: "081255556666" });
		await bookShipment(w.db, w.ship, booked.orderId, w.ctx);
		await bookShipment(w.db, w.ship, printed.orderId, w.ctx);
		await run(w.db, "UPDATE niaga_shipments SET label_printed_at = ? WHERE order_id = ?", NOW, printed.orderId);
		await run(w.db, "UPDATE niaga_variants SET stock = reserved + 2 WHERE id = 12");

		const ids = async (f: Record<string, string>) => (await listOrders(w.db, f, TZ)).map((o) => o.id);
		expect(await ids({ tab: "needs_courier" })).toEqual([paid.orderId]);
		expect(await ids({ tab: "ready_to_print" })).toEqual([booked.orderId]);
		expect(await ids({ tab: "ready_to_ship" })).toEqual([printed.orderId]);
		expect(await ids({ tab: "all", printed: "no" })).toEqual([booked.orderId]);
		expect(await ids({ tab: "all", printed: "yes" })).toEqual([printed.orderId]);
		expect(await ids({ tab: "all", courier: "sicepat" })).toEqual([printed.orderId]);
		expect(await ids({ tab: "all", method: "ewallet" })).toEqual([printed.orderId]);
		expect((await ids({ tab: "all", method: "qris" })).sort()).toEqual([paid.orderId, booked.orderId].sort());
		expect(await ids({ tab: "all", method: "bogus" })).toHaveLength(4); // unknown filter values are ignored
		expect(await ids({ tab: "all", q: "0812 1111 2222" })).toEqual([booked.orderId]);
		const waybill = (await first<{ waybill: string }>(w.db, "SELECT waybill FROM niaga_shipments WHERE order_id = ?", printed.orderId))!.waybill;
		expect(await ids({ tab: "all", q: waybill })).toEqual([printed.orderId]);
		expect(resolveTab("perlu-dikemas").key).toBe("needs_courier"); // FaRaQueen links keep working
		expect(resolveTab("siap-kirim").key).toBe("ready_to_print");
		expect(await tabCounts(w.db, {}, TZ)).toMatchObject({ needs_courier: 1, ready_to_print: 1, ready_to_ship: 1, awaiting_payment: 1, all: 4 });
		// Counts follow the search, so a match in another tab is visible from the tab you are on.
		expect(await tabCounts(w.db, { q: waybill }, TZ)).toMatchObject({ needs_courier: 0, ready_to_ship: 1, all: 1 });
		const q = await workQueue(w.db, { lowStockThreshold: 3 });
		expect(Object.fromEntries(q.items.map((i) => [i.key, i.count]))).toEqual({ courier: 1, print: 1, ship: 1, problem: 0, returns: 0, low_stock: 2 }); // variant 11 has 3, variant 12 has 2 left
		expect(q.waitingPayment).toBe(1);
		expect(q.items.find((i) => i.key === "courier")!.page).toBe("/orders?tab=needs_courier");
	});

	it("a problem order with an open case counts once, under Returns", async () => {
		const w = await setup();
		const withCase = await order(w, NOW, {}, {});
		const late = await order(w, NOW, { phone: "081211112222" }, {});
		await openReturn(w.db, withCase.orderId, "return", "kekecilan", "admin", w.ctx);
		await run(w.db, "UPDATE niaga_orders SET status = 'problem' WHERE id = ?", late.orderId); // e.g. paid after the stock was gone
		const items = Object.fromEntries((await workQueue(w.db, { lowStockThreshold: 3 })).items.map((i) => [i.key, i.count]));
		expect(items).toMatchObject({ problem: 1, returns: 1 });
		expect((await tabCounts(w.db, {}, TZ)).problem).toBe(2);
	});

	it("one next step per state", () => {
		expect(nextStep({ status: "paid" })).toBe("ship");
		expect(nextStep({ status: "packing" })).toBe("ship");
		expect(nextStep({ status: "paid", shipment_status: "needs_check" })).toBe("check");
		expect(nextStep({ status: "ready_to_ship", waybill: "JNE1", printed_at: null })).toBe("print");
		expect(nextStep({ status: "ready_to_ship", waybill: "JNE1", printed_at: NOW })).toBe("handover");
		expect(nextStep({ status: "ready_to_ship", waybill: null })).toBe("view");
		expect(nextStep({ status: "delivered" })).toBe("complete");
		expect(nextStep({ status: "problem" })).toBe("problem");
		expect(nextStep({ status: "pending_payment" })).toBe("remind");
		expect(nextStep({ status: "completed" })).toBe("view");
		expect(stepText("ship", "id-ID").label).toBe("Pesan kurir");
		expect(stepText("ship", "en").label).toBe("Book courier");
		expect(ageText("2026-11-30T00:00:00.000Z", "id-ID", Date.parse("2026-11-30T20:00:00.000Z"))).toBe("20 jam");
		expect(ageText("2026-11-25T00:00:00.000Z", "id-ID", Date.parse("2026-11-30T00:00:00.000Z"))).toBe("5 hari");
	});

	it('"mark shipped" moves a booked order with a waybill to shipped once, and nothing else', async () => {
		const w = await setup();
		const a = await order(w, NOW, {}, {});
		const notBooked = await order(w, NOW, { phone: "081211112222" }, {});
		await bookShipment(w.db, w.ship, a.orderId, w.ctx);
		expect(await markHandedOver(w.db, [a.orderId, notBooked.orderId], "staf@x", w.ctx)).toBe(1);
		expect(await markHandedOver(w.db, [a.orderId], "staf@x", w.ctx)).toBe(0); // twice is a no-op
		expect(await first(w.db, "SELECT status, shipping_status, shipped_at FROM niaga_orders WHERE id = ?", a.orderId)).toEqual({ status: "shipped", shipping_status: "picked_up", shipped_at: NOW });
		expect(await first(w.db, "SELECT status FROM niaga_orders WHERE id = ?", notBooked.orderId)).toEqual({ status: "paid" });
		expect(await all(w.db, "SELECT order_id, actor FROM niaga_order_events WHERE type = 'handover'")).toEqual([{ order_id: a.orderId, actor: "staf@x" }]);
	});
});

describe("order detail: address edit and courier text (audit M8)", () => {
	it("cleans HTML, entities and emoji, keeps letters, digits and punctuation", () => {
		expect(cleanCourierText("Rina 🌸 <b>VIP</b>")).toBe("Rina VIP");
		expect(cleanCourierText("Jl. Melati No. 5 <br> RT 03/RW 07 😊, belakang masjid")).toBe("Jl. Melati No. 5 RT 03/RW 07, belakang masjid");
		expect(cleanCourierText("Tom &amp; Jerry &lt;3 &#39;kos&#39;")).toBe("Tom & Jerry 3 'kos'");
		expect(cleanCourierText("Siti 👩🏽‍💻 Ayu\u{200B}")).toBe("Siti Ayu");
		expect(cleanCourierText("🇮🇩 Bandung")).toBe("Bandung");
		expect(cleanCourierText("Gang Kenanga III, RT 004/RW 012 (pagar hijau)")).toBe("Gang Kenanga III, RT 004/RW 012 (pagar hijau)");
		expect(cleanCourierText("Ñoño Café")).toBe("Ñoño Café");
		expect(cleanCourierText(null)).toBe("");
		expect(needsCleaning("Rina <b>VIP</b>")).toBe(true);
		expect(needsCleaning("Rina VIP")).toBe(false);
	});

	it("books the courier with clean text while the order keeps what the buyer typed", async () => {
		const w = await setup();
		const p = new RecordingShipping();
		const ship = bind(p, createFakeRuntime({ credentials: { webhookToken: TOKEN }, now: NOW }));
		const o = await order(w, NOW, { name: "Rina 🌸 <b>VIP</b>", address: { ...checkoutInput().address, line1: "Jl. Melati No. 5 <br> RT 03/RW 07 😊" }, note: "<i>kado</i> 🎁" }, {});
		const r = await bookShipment(w.db, ship, o.orderId, w.ctx);
		expect(r.ok).toBe(true);
		expect(p.sent[0]!.destination).toMatchObject({ name: "Rina VIP", line1: "Jl. Melati No. 5 RT 03/RW 07", note: "kado" });
		expect(JSON.stringify(p.sent[0])).not.toMatch(/[<>]|\p{Extended_Pictographic}/u);
		expect(await first(w.db, "SELECT customer_name FROM niaga_orders")).toEqual({ customer_name: "Rina 🌸 <b>VIP</b>" });
	});

	it("edits recipient, phone and street before booking, with an audit row and a timeline entry; refused after booking", async () => {
		const w = await setup();
		const o = await order(w, NOW, {}, {});
		const res = await updateShippingAddress(w.db, o.orderId, { recipient: "Siti Aminah", phone: "0813-9999-8888", line1: "Jl. Dago No. 14, RT 01/RW 02" }, "owner@x", w.ctx);
		expect(res).toEqual({ ok: true, changed: ["phone", "line1"] });
		const addr = JSON.parse((await first<{ address_snapshot: string }>(w.db, "SELECT address_snapshot FROM niaga_orders"))!.address_snapshot);
		expect(addr).toMatchObject({ recipient: "Siti Aminah", phone: "+6281399998888", line1: "Jl. Dago No. 14, RT 01/RW 02", area_label: "Coblong, Bandung, Jawa Barat. 40132", postal_code: "40132" });
		const log = await first<{ actor: string; detail: string }>(w.db, "SELECT actor, detail FROM niaga_audit_log WHERE action = 'order.address_edit'");
		expect(log!.actor).toBe("owner@x");
		expect(JSON.parse(log!.detail)).toMatchObject({ changed: ["phone", "line1"], from: { phone: "+6281234567890" }, to: { phone: "+6281399998888" } });
		expect(await first(w.db, "SELECT message FROM niaga_order_events WHERE type = 'address_edit'")).toEqual({ message: "Alamat pengiriman diubah admin: nomor HP, alamat" });
		// Same values again: nothing written.
		expect(await updateShippingAddress(w.db, o.orderId, { recipient: "Siti Aminah", phone: "081399998888", line1: "Jl. Dago No. 14, RT 01/RW 02" }, "owner@x", w.ctx)).toEqual({ ok: true, changed: [] });
		expect(await updateShippingAddress(w.db, o.orderId, { recipient: "S", phone: "0813", line1: "x" }, "owner@x", w.ctx)).toMatchObject({ ok: false });
		await bookShipment(w.db, w.ship, o.orderId, w.ctx);
		expect(await updateShippingAddress(w.db, o.orderId, { recipient: "Siti", phone: "081399998888", line1: "Jl. Lain No. 1, RT 1" }, "owner@x", w.ctx)).toMatchObject({ ok: false, key: "address.too_late" });
		expect((await all(w.db, "SELECT id FROM niaga_audit_log WHERE action = 'order.address_edit'")).length).toBe(1);
	});

	it("a booking claim in flight blocks the edit (no address change under a courier call)", async () => {
		const w = await setup();
		const o = await order(w, NOW, {}, {});
		await run(w.db, "INSERT INTO niaga_shipments (order_id, kind, provider, claim_key, status, created_at, updated_at) VALUES (?, 'outbound', 'mock-shipping', ?, 'booking', ?, ?)", o.orderId, o.code, NOW, NOW);
		expect(await updateShippingAddress(w.db, o.orderId, { recipient: "Siti Aminah", phone: "081399998888", line1: "Jl. Dago No. 99, RT 01/RW 02" }, "owner@x", w.ctx)).toMatchObject({ ok: false });
	});
});

describe("roles: sales data for owner and super admin, fees for super admin only", () => {
	const db = () => createTestDb();
	it("maps EmDash role levels, lets explicit rows win, and bootstraps the first super admin", async () => {
		const d = await db();
		expect(await resolveRole(d, { email: "admin@x.id", role: 50 })).toBe("superadmin"); // no super admin yet
		expect(await resolveRole(d, { email: "editor@x.id", role: 40 })).toBe("owner");
		expect(await resolveRole(d, { email: "contrib@x.id", role: 20 })).toBe("staff");
		expect(await resolveRole(d, { email: "reader@x.id", role: 10 })).toBeNull();
		await setRole(d, { email: "baguskto@gmail.com", role: "superadmin" }, "admin@x.id", NOW);
		await setRole(d, { email: "staf@faraqueen.id", role: "staff" }, "baguskto@gmail.com", NOW);
		expect(await resolveRole(d, { email: "admin@x.id", role: 50 })).toBe("owner"); // a real super admin exists now
		expect(await resolveRole(d, { email: "Staf@FaRaQueen.id", role: 50 })).toBe("staff"); // the explicit row wins
		await setRole(d, { email: "staf@faraqueen.id", role: "staff", active: false }, "baguskto@gmail.com", NOW);
		expect(await resolveRole(d, { email: "staf@faraqueen.id", role: 50 })).toBeNull(); // deactivated
	});

	it("keeps at least one active super admin and refuses changes to your own row", async () => {
		const d = await db();
		await setRole(d, { email: "baguskto@gmail.com", role: "superadmin" }, "setup@x.id", NOW);
		await expect(setRole(d, { email: "baguskto@gmail.com", role: "owner" }, "other@x.id", NOW)).rejects.toMatchObject({ key: "roles.last_superadmin" });
		await expect(setRole(d, { email: "baguskto@gmail.com", role: "superadmin", active: false }, "other@x.id", NOW)).rejects.toMatchObject({ key: "roles.last_superadmin" });
		await expect(setRole(d, { email: "me@x.id", role: "owner" }, "me@x.id", NOW)).rejects.toMatchObject({ key: "roles.own_row" });
		await expect(setRole(d, { email: "nope", role: "owner" }, "x@x.id", NOW)).rejects.toMatchObject({ key: "roles.bad_email" });
		expect(await first(d, "SELECT count(*) AS n FROM niaga_audit_log WHERE action LIKE 'role.%'")).toEqual({ n: 1 });
	});

	it("the page checks refuse staff and unknown roles", () => {
		expect(canSeeSales("owner")).toBe(true);
		expect(canSeeSales("superadmin")).toBe(true);
		expect(canSeeSales("staff")).toBe(false);
		expect(canSeeSales(null)).toBe(false);
		expect(canSeeFees("owner")).toBe(false);
		expect(canSeeFees("superadmin")).toBe(true);
	});
});

export type { Db };
