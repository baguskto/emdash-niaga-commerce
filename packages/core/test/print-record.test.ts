/**
 * Contract 0.3.0 on core's side: the buyer-safe tracking link and the chosen courier on the order document, server-side
 * print recording for the print station, and booking again with the same claim key after a cancel.
 */
import { describe, expect, it } from "vitest";
import { publicOrderUrl } from "../src/server/checkout.js";
import { all, first } from "../src/server/db.js";
import { createDocumentSource } from "../src/server/documents.js";
import { bookShipment, cancelShipment } from "../src/server/fulfillment.js";
import { DEFAULT_SETTINGS, validateSettings, type StoreSettings } from "../src/server/settings.js";
import { createTestDb } from "../src/testing/d1.js";
import { NOW, seedCatalog } from "./fixtures.js";
import { paidOrder, world } from "./helpers.js";

async function setup(over: Partial<StoreSettings> = {}) {
	const db = await createTestDb();
	await seedCatalog(db);
	const w = world(db, over);
	const source = createDocumentSource({ db: () => db, settings: () => w.settings, shipping: async () => w.ship });
	return { ...w, source };
}

describe("order document data (contract 0.3.0)", () => {
	it("carries a tracking link without the access token and the courier label the buyer chose", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		const doc = await w.source.order(String(o.orderId));
		expect(doc?.trackingPageUrl).toContain(`t=${o.token}`);
		expect(doc?.publicTrackingUrl).toBe(`${w.settings.siteUrl}/orders/${o.code}`);
		expect(doc?.publicTrackingUrl).not.toContain(o.token);
		expect(doc?.courier).toEqual({ code: "jne", serviceCode: "reg", label: "JNE Reguler" });
	});

	it("uses the store's lookup path when it has one", async () => {
		const w = await setup({ paths: { order: "/pesanan/{code}?t={token}", voucher: "/v/{code}", account: "/akun", track: "/pesanan?kode={code}" } });
		const o = await paidOrder(w);
		expect((await w.source.order(String(o.orderId)))?.publicTrackingUrl).toBe(`${w.settings.siteUrl}/pesanan?kode=${o.code}`);
	});

	it("drops only the token from the order path when there is no lookup path", () => {
		const base = { ...DEFAULT_SETTINGS, siteUrl: "https://shop.example" };
		expect(publicOrderUrl(base, "TS-1")).toBe("https://shop.example/orders/TS-1");
		expect(publicOrderUrl({ ...base, paths: { ...base.paths, order: "/o/{code}?lang=id&t={token}" } }, "TS-1")).toBe("https://shop.example/o/TS-1?lang=id");
		expect(publicOrderUrl({ ...base, paths: { ...base.paths, order: "/o/{code}/{token}" } }, "TS 1")).toBe("https://shop.example/o/TS%201");
	});

	it("refuses a lookup path that would print a token or has no order code", () => {
		const s = (track: string) => validateSettings({ ...DEFAULT_SETTINGS, paths: { ...DEFAULT_SETTINGS.paths, track } });
		expect(() => s("/lacak?kode={code}&t={token}")).toThrow(/paths\.track/);
		expect(() => s("/lacak")).toThrow(/paths\.track/);
		expect(() => s("lacak/{code}")).toThrow(/paths\.track/);
		expect(s("  /lacak?kode={code} ").paths.track).toBe("/lacak?kode={code}");
		expect(s("").paths.track).toBe("");
	});
});

describe("recordPrint", () => {
	it("counts label prints on the active shipment, keeps the first print time and writes a staff-only history line", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		const id = String(o.orderId);
		expect(await w.source.recordPrint(id, "shipping_label", "Gudang", false)).toEqual({ recorded: false, reason: "no_shipment" });
		await bookShipment(w.db, w.ship, o.orderId, w.ctx);
		expect(await w.source.recordPrint(id, "shipping_label", "Gudang", false)).toEqual({ recorded: true, printCount: 1 });
		const first1 = await first<{ label_printed_at: string }>(w.db, "SELECT label_printed_at FROM niaga_shipments");
		expect(await w.source.recordPrint(id, "shipping_label", "Gudang", true)).toEqual({ recorded: true, printCount: 2 });
		expect(await first(w.db, "SELECT label_printed_at, label_print_count FROM niaga_shipments")).toEqual({ label_printed_at: first1!.label_printed_at, label_print_count: 2 });
		expect((await w.source.shipment(id))?.previousPrints).toBe(2);
		const lines = await all<{ type: string; message: string; params: string; actor: string }>(w.db, "SELECT type, message, params, actor FROM niaga_order_events WHERE type = 'label_printed' ORDER BY id");
		expect(lines.map((l) => l.message)).toEqual(["Label dicetak (Gudang)", "Label dicetak ulang, salinan ke-2 (Gudang)"]);
		expect(lines.map((l) => JSON.parse(l.params))).toEqual([{ station: "Gudang", copy: 1 }, { station: "Gudang", copy: 2 }]);
		expect(lines[0]!.actor).toBe("print:Gudang");
	});

	it("answers not_tracked for other documents and not_found for an unknown order", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		expect(await w.source.recordPrint(String(o.orderId), "packing_slip", "Gudang", false)).toEqual({ recorded: false, reason: "not_tracked" });
		expect(await w.source.recordPrint("999", "shipping_label", "Gudang", false)).toEqual({ recorded: false, reason: "not_found" });
		expect(await w.source.recordPrint("abc", "shipping_label", "Gudang", false)).toEqual({ recorded: false, reason: "not_found" });
	});
});

describe("booking again after a cancel", () => {
	it("books a new shipment with the same claim key, as Biteship frees a cancelled reference", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		const a = await bookShipment(w.db, w.ship, o.orderId, w.ctx);
		expect(a).toMatchObject({ ok: true });
		expect(await cancelShipment(w.db, w.ship, (a as { shipmentId: number }).shipmentId, "wrong courier", "admin", w.ctx)).toBe(true);
		const b = await bookShipment(w.db, w.ship, o.orderId, { ...w.ctx, now: NOW });
		expect(b).toMatchObject({ ok: true });
		const rows = await all<{ status: string; claim_key: string; provider_shipment_id: string; waybill: string }>(w.db, "SELECT status, claim_key, provider_shipment_id, waybill FROM niaga_shipments ORDER BY id");
		expect(rows.map((r) => [r.status, r.claim_key])).toEqual([
			["cancelled", o.code],
			["confirmed", o.code],
		]);
		expect(rows[1]!.provider_shipment_id).not.toBe(rows[0]!.provider_shipment_id);
		expect(await first(w.db, "SELECT status, shipping_status FROM niaga_orders")).toEqual({ status: "ready_to_ship", shipping_status: "booked" });
		expect((await w.source.shipment(String(o.orderId)))?.label.waybill).toBe(rows[1]!.waybill);
	});

	it("a second live booking with the same reference is a conflict: the claim waits for a check, nothing is booked twice", async () => {
		const w = await setup();
		const o = await paidOrder(w);
		await bookShipment(w.db, w.ship, o.orderId, w.ctx);
		// The carrier already holds this reference (a lost response): core's claim row is gone, the carrier's order is live.
		await w.db.batch([w.db.prepare("DELETE FROM niaga_shipments"), w.db.prepare("UPDATE niaga_orders SET status = 'paid', shipping_status = 'none'")]);
		expect(await bookShipment(w.db, w.ship, o.orderId, w.ctx)).toMatchObject({ ok: false, key: "shipment.already_booked_check" });
		expect(await first(w.db, "SELECT status, claim_key FROM niaga_shipments")).toEqual({ status: "needs_check", claim_key: o.code });
		expect(w.ship.provider.shipments.size).toBe(1);
	});
});
