/**
 * Ported from FaRaQueen test/fee-billing.test.ts (15 tests): the rate snapshot taken when an order is paid, store-zone
 * period boundaries, refunds as negative lines in their own period, the fee statements (numbering under concurrency,
 * immutability, void), the PDF and the CSV. Plus the actual-fee sync through listActualFees.
 */
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { placeOrder } from "../src/server/checkout.js";
import { all, first, run, type Db } from "../src/server/db.js";
import { getFeeInvoice, invoiceCsv, issueFeeInvoice, setFeeInvoiceStatus, type FeeInvoiceError } from "../src/server/fees/invoices.js";
import { renderFeeInvoicePdf } from "../src/server/fees/pdf.js";
import { addRates, csvHeader, ensureFeeSnapshots, filterLines, lineCsvRow, linesCsv, loadFeeLines, paginate, resolvePeriod, sortLines } from "../src/server/fees/store.js";
import { syncGatewayFees } from "../src/server/fees/sync.js";
import { openReturn, resolveReturn } from "../src/server/fulfillment.js";
import { markOrderPaid } from "../src/server/orders.js";
import { csvCell } from "../src/server/util.js";
import { zonedDay } from "../src/server/time.js";
import { createTestDb } from "../src/testing/d1.js";
import { checkoutInput, seedCatalog } from "./fixtures.js";
import { world, type World } from "./helpers.js";

const TZ = "Asia/Jakarta";
const GATEWAY = { qris: { pct: 2.2, flat: 0 }, va: { pct: 1.5, flat: 4000 }, ewallet: { pct: 3, flat: 0 }, card: { pct: 4.1, flat: 2000 }, other: { pct: 1.5, flat: 5000 } };
const ictx = (now: string) => ({ timeZone: TZ, locale: "id-ID", currency: "IDR", prefix: "FQF", storeName: "FaRaQueen", now });

const worlds = new WeakMap<Db, World>();
async function setup() {
	const db = await createTestDb();
	worlds.set(db, world(db));
	await seedCatalog(db);
	await run(db, "UPDATE niaga_variants SET stock = 500");
	// FaRaQueen's starting rates: operator 7 %, no VAT, the brand bears the gateway fee.
	await run(db, "UPDATE niaga_fee_rates SET operator_pct = 7");
	return db;
}

/** Places an order (1 x Inner Ciput, Rp12.000) and pays it at `paidAt` via `method`. */
async function paidOrder(db: Db, paidAt: string, method = "QRIS", family = method === "QRIS" ? "qris" : "virtual_account", over: Record<string, unknown> = {}) {
	const w = worlds.get(db)!;
	const createdAt = new Date(Date.parse(paidAt) - 10 * 60_000).toISOString();
	const r = await placeOrder(w.deps({ now: createdAt }), checkoutInput({ lines: [{ variantId: 21, qty: 1 }], ...over }) as never);
	expect(await markOrderPaid(db, r.orderId, { method, family, paidAt, trxId: `mock_trx_${r.orderId}` }, { ...w.ctx, now: paidAt })).toBe("paid");
	return (await first<{ id: number; code: string; subtotal: number; discount: number; shipping_fee: number; total: number }>(db, "SELECT * FROM niaga_orders WHERE id = ?", r.orderId))!;
}

const range = (from: string, to: string) => ({ start: zonedDay(from, TZ)!.start, end: zonedDay(to, TZ)!.end });

describe("rate snapshot", () => {
	it("is written in the same batch that marks the order paid, with the rates in force then", async () => {
		const db = await setup();
		const o = await paidOrder(db, "2026-11-10T03:00:00.000Z", "VA_BCA");
		const snap = await first(db, "SELECT operator_pct, vat_pct, gateway_bearer, gateway_method, gateway_pct, gateway_flat, source FROM niaga_order_fees WHERE order_id = ?", o.id);
		expect(snap).toMatchObject({ operator_pct: 7, vat_pct: 0, gateway_bearer: "brand", gateway_method: "va", gateway_pct: 1.5, gateway_flat: 4000, source: "payment" });
	});

	it("a later rate change never changes an order paid before it, and applies to orders paid after it", async () => {
		const db = await setup();
		const before = await paidOrder(db, "2026-11-10T03:00:00.000Z");
		await addRates(db, { operatorPct: 10, vatEnabled: true, vatPct: 11, gatewayBearer: "brand", gateway: GATEWAY, note: "naik" }, "baguskto@gmail.com", { timeZone: TZ, now: "2026-11-12T03:00:00.000Z" });
		const after = await paidOrder(db, "2026-11-15T03:00:00.000Z");
		const lines = await loadFeeLines(db, range("2026-11-01", "2026-11-30"), "2026-12-01T03:00:00.000Z");
		const a = lines.find((l) => l.orderId === before.id)!;
		const b = lines.find((l) => l.orderId === after.id)!;
		expect(a.rates.operatorPct).toBe(7);
		expect(a.operatorFee).toBe(840); // 7 % of 12000
		expect(a.vat).toBe(0);
		expect(b.rates.operatorPct).toBe(10);
		expect(b.operatorFee).toBe(1200);
		expect(b.vat).toBe(132);
		const log = await all<{ actor: string; action: string }>(db, "SELECT actor, action FROM niaga_audit_log WHERE entity = 'fee_rates'");
		expect(log).toEqual([{ actor: "baguskto@gmail.com", action: "fee_rates.add" }]);
	});

	it("refuses a rate that would start in the past", async () => {
		const db = await setup();
		await expect(addRates(db, { operatorPct: 5, vatEnabled: false, vatPct: 11, gatewayBearer: "brand", gateway: GATEWAY, effectiveDate: "2026-11-01" }, "x", { timeZone: TZ, now: "2026-11-12T03:00:00.000Z" })).rejects.toMatchObject({
			key: "fees.invalid.past",
		});
		const future = await addRates(db, { operatorPct: 5, vatEnabled: false, vatPct: 11, gatewayBearer: "brand", gateway: GATEWAY, effectiveDate: "2026-12-01" }, "x", { timeZone: TZ, now: "2026-11-12T03:00:00.000Z" });
		expect(future.effectiveFrom).toBe("2026-11-30T17:00:00.000Z"); // 00:00 WIB on 1 Dec
	});

	it("backfills orders paid without a snapshot with the rate in force then", async () => {
		const db = await setup();
		const o = await paidOrder(db, "2026-11-10T03:00:00.000Z");
		await run(db, "DELETE FROM niaga_order_fees");
		expect(await ensureFeeSnapshots(db, "2026-11-20T00:00:00.000Z")).toBe(1);
		expect(await first(db, "SELECT operator_pct, source FROM niaga_order_fees WHERE order_id = ?", o.id)).toEqual({ operator_pct: 7, source: "backfill" });
		expect(await ensureFeeSnapshots(db, "2026-11-20T00:00:00.000Z")).toBe(0);
	});
});

describe("periods in the store time zone", () => {
	it("23:59 WIB on the last day belongs to the month, 00:00 WIB on the 1st to the next", async () => {
		const db = await setup();
		const late = await paidOrder(db, "2026-11-30T16:59:00.000Z"); // 30 Nov 23:59 WIB
		const midnight = await paidOrder(db, "2026-11-30T17:00:00.000Z"); // 1 Dec 00:00 WIB
		const nov = await loadFeeLines(db, range("2026-11-01", "2026-11-30"), "2026-12-05T00:00:00.000Z");
		const dec = await loadFeeLines(db, range("2026-12-01", "2026-12-31"), "2026-12-05T00:00:00.000Z");
		expect(nov.map((l) => l.orderId)).toEqual([late.id]);
		expect(dec.map((l) => l.orderId)).toEqual([midnight.id]);
	});

	it("resolves this month, last month and custom ranges on the store calendar", () => {
		const ctx = { timeZone: TZ, locale: "id-ID", now: "2026-11-30T18:00:00.000Z" }; // 1 Dec 01:00 WIB
		expect(resolvePeriod({}, ctx)).toMatchObject({ key: "this_month", from: "2026-12-01", to: "2026-12-31", label: "Desember 2026" });
		expect(resolvePeriod({ period: "bulan-lalu" }, ctx)).toMatchObject({ from: "2026-11-01", to: "2026-11-30", start: "2026-10-31T17:00:00.000Z", end: "2026-11-30T16:59:59.999Z" });
		expect(resolvePeriod({ period: "custom", from: "2026-11-03", to: "2026-11-09" }, ctx)).toMatchObject({ from: "2026-11-03", to: "2026-11-09", label: "3 November 2026 sampai 9 November 2026" });
		expect(resolvePeriod({ period: "custom", from: "2026-11-09", to: "2026-11-03" }, ctx).error).toBeTruthy();
		expect(resolvePeriod({}, { ...ctx, locale: "en" }).label).toBe("December 2026");
	});

	it("never counts orders that were not paid", async () => {
		const db = await setup();
		await placeOrder(worlds.get(db)!.deps({ now: "2026-11-10T03:00:00.000Z" }), checkoutInput({ lines: [{ variantId: 21, qty: 1 }] }) as never);
		const paid = await paidOrder(db, "2026-11-11T03:00:00.000Z");
		const lines = await loadFeeLines(db, range("2026-11-01", "2026-11-30"), "2026-12-01T00:00:00.000Z");
		expect(lines.map((l) => l.orderId)).toEqual([paid.id]);
	});
});

describe("refunds, gateway fee and shipping cost", () => {
	it("a refund is a negative line in the period it was paid back, and the sale period is untouched", async () => {
		const db = await setup();
		const w = worlds.get(db)!;
		const o = await paidOrder(db, "2026-11-20T03:00:00.000Z");
		const novBefore = await loadFeeLines(db, range("2026-11-01", "2026-11-30"), "2026-12-10T00:00:00.000Z");
		const rid = await openReturn(db, o.id, "return", "Ukuran tidak pas", "admin", { ...w.ctx, now: "2026-12-02T03:00:00.000Z" });
		await resolveReturn(db, { shipping: w.ship }, rid, { resolution: "refund", refundAmount: o.total }, "admin", { ...w.ctx, now: "2026-12-03T03:00:00.000Z" });
		const novAfter = await loadFeeLines(db, range("2026-11-01", "2026-11-30"), "2026-12-10T00:00:00.000Z");
		const dec = await loadFeeLines(db, range("2026-12-01", "2026-12-31"), "2026-12-10T00:00:00.000Z");
		expect(novAfter.map((l) => [l.kind, l.feeBase, l.operatorFee])).toEqual(novBefore.map((l) => [l.kind, l.feeBase, l.operatorFee]));
		expect(dec).toHaveLength(1);
		expect(dec[0]).toMatchObject({ kind: "refund", collected: -o.total, feeBase: -12000, operatorFee: -840, gatewayFee: 0, status: "adjustment" });
	});

	it("reads the actual gateway fee from payments.fee and the actual shipping cost from shipments", async () => {
		const db = await setup();
		const o = await paidOrder(db, "2026-11-20T03:00:00.000Z");
		let [l] = await loadFeeLines(db, range("2026-11-01", "2026-11-30"), "2026-12-10T00:00:00.000Z");
		expect(l!.gatewayActual).toBe(false);
		expect(l!.shippingCostKnown).toBe(false);
		await run(db, "UPDATE niaga_payments SET fee = 277 WHERE order_id = ?", o.id);
		await run(db, "INSERT INTO niaga_shipments (order_id, kind, provider, claim_key, status, price, created_at, updated_at) VALUES (?, 'outbound', 'mock-shipping', ?, 'confirmed', 9500, ?, ?)", o.id, o.code, "2026-11-21T00:00:00.000Z", "2026-11-21T00:00:00.000Z");
		[l] = await loadFeeLines(db, range("2026-11-01", "2026-11-30"), "2026-12-10T00:00:00.000Z");
		expect(l).toMatchObject({ gatewayActual: true, gatewayFee: 277, shippingCostKnown: true, shippingCost: 9500 });
		expect(l!.net).toBe(o.total - 277 - 840 - 9500);
	});

	it("fills the actual fee from the provider's listActualFees, skips amount mismatches, never overwrites", async () => {
		const db = await setup();
		const w = worlds.get(db)!;
		const a = await paidOrder(db, "2026-11-20T03:00:00.000Z");
		const b = await paidOrder(db, "2026-11-21T03:00:00.000Z", "QRIS", "qris", { phone: "081299998888" });
		w.pay.provider.pay("mock_inv_1", { at: "2026-11-20T03:00:00.000Z" });
		w.pay.provider.pay("mock_inv_2", { at: "2026-11-21T03:00:00.000Z", amount: 1 }); // the gateway saw a different amount
		await run(db, "UPDATE niaga_payments SET provider_trx_id = 'mock_trx_' || substr(provider_invoice_id, 10)");
		const r = await syncGatewayFees(db, w.pay, { now: "2026-12-01T00:00:00.000Z" });
		expect(r).toEqual({ checked: 2, filled: 1, notFound: 0, mismatched: [b.code] });
		const fee = await first<{ fee: number; fee_detail: string }>(db, "SELECT fee, fee_detail FROM niaga_payments WHERE order_id = ?", a.id);
		expect(fee!.fee).toBe(240); // mock gateway: 1 % of 24000
		expect(JSON.parse(fee!.fee_detail).parts).toEqual([
			{ kind: "platform", label: "mock_fee", amount: 240 },
			{ kind: "channel", label: "mock_channel_fee", amount: 0 },
		]);
		expect((await syncGatewayFees(db, w.pay, { now: "2026-12-01T00:00:00.000Z" })).filled).toBe(0);
	});
});

describe("the transaction table and its CSV", () => {
	it("filters, sorts, pages, and the CSV holds exactly the filtered rows in the same order", async () => {
		const db = await setup();
		const a = await paidOrder(db, "2026-11-05T03:00:00.000Z", "QRIS");
		const b = await paidOrder(db, "2026-11-06T03:00:00.000Z", "VA_BCA");
		const c = await paidOrder(db, "2026-11-07T03:00:00.000Z", "QRIS");
		await run(db, "UPDATE niaga_payments SET fee = 264 WHERE order_id = ?", c.id);
		const lines = await loadFeeLines(db, range("2026-11-01", "2026-11-30"), "2026-12-01T00:00:00.000Z");
		expect(filterLines(lines, { method: "qris" }).map((l) => l.orderId).sort()).toEqual([a.id, c.id].sort());
		expect(filterLines(lines, { gateway: "estimate" }).map((l) => l.orderId).sort()).toEqual([a.id, b.id].sort());
		expect(filterLines(lines, { q: b.code.slice(-4).toLowerCase() }).map((l) => l.orderId)).toEqual([b.id]);
		const sorted = sortLines(filterLines(lines, { method: "qris" }), "gatewayFee", "asc");
		expect(sorted[0]!.orderId).toBe(c.id); // 264 actual < 2.2 % estimate
		const ctx = { locale: "id-ID", timeZone: TZ };
		const csv = linesCsv(sorted, ctx).replace(/^\u{FEFF}/u, "").trim().split("\r\n");
		expect(csv[0]).toBe(csvHeader("id-ID", TZ).join(","));
		expect(csv.slice(1)).toEqual(sorted.map((l) => lineCsvRow(l, ctx).map((v) => csvCell(v)).join(",")));
		expect(csv).toHaveLength(3);
		expect(csv.join("\n")).not.toContain("81234567890"); // buyer phone is masked
		expect(paginate(lines, 2, 2)).toMatchObject({ page: 2, pages: 2, total: 3, rows: [lines[2]] });
	});
});

describe("fee statements", () => {
	const NOW = "2026-12-02T03:00:00.000Z";

	it("issues FQF-YYYYMM-NN with a snapshot that later rate changes and new data do not move", async () => {
		const db = await setup();
		const o = await paidOrder(db, "2026-11-05T03:00:00.000Z");
		const inv = await issueFeeInvoice(db, { from: "2026-11-01", to: "2026-11-30", actor: "baguskto@gmail.com" }, ictx(NOW));
		expect(inv).toMatchObject({ number: "FQF-202611-01", status: "draft", settlementMode: "deduct" });
		expect(inv.summary).toMatchObject({ orders: 1, feeBase: 12000, operatorFee: 840 });
		await run(db, "UPDATE niaga_payments SET fee = 1 WHERE order_id = ?", o.id);
		await addRates(db, { operatorPct: 20, vatEnabled: true, vatPct: 11, gatewayBearer: "brand", gateway: GATEWAY }, "x", { timeZone: TZ, now: NOW });
		expect((await getFeeInvoice(db, inv.id))!.summary).toEqual(inv.summary);
		// The snapshot cannot be edited or deleted, even with SQL.
		await expect(run(db, "UPDATE niaga_fee_invoices SET summary = ? WHERE id = ?", "{}", inv.id)).rejects.toThrow(/immutable/);
		await expect(run(db, "UPDATE niaga_fee_invoices SET lines = ? WHERE id = ?", "[]", inv.id)).rejects.toThrow(/immutable/);
		await expect(run(db, "DELETE FROM niaga_fee_invoices WHERE id = ?", inv.id)).rejects.toThrow(/immutable/);
		const log = await first<{ actor: string; action: string }>(db, "SELECT actor, action FROM niaga_audit_log WHERE entity = 'fee_invoice'");
		expect(log).toEqual({ actor: "baguskto@gmail.com", action: "fee_invoice.issue" });
	});

	it("numbers concurrent issues without gaps or duplicates and bills a period once", async () => {
		const db = await setup();
		for (let d = 1; d <= 5; d++) await paidOrder(db, `2026-11-0${d}T03:00:00.000Z`);
		const days = [1, 2, 3, 4, 5].map((d) => `2026-11-0${d}`);
		const results = await Promise.allSettled(days.map((d) => issueFeeInvoice(db, { from: d, to: d, actor: "a" }, ictx(NOW))));
		const numbers = results.map((r) => (r.status === "fulfilled" ? r.value.number : "x")).sort();
		expect(numbers).toEqual(["FQF-202611-01", "FQF-202611-02", "FQF-202611-03", "FQF-202611-04", "FQF-202611-05"]);
		const same = await Promise.allSettled([1, 2, 3].map(() => issueFeeInvoice(db, { from: "2026-11-01", to: "2026-11-30", actor: "a" }, ictx(NOW))));
		expect(same.every((r) => r.status === "rejected" && (r.reason as FeeInvoiceError).code === "overlap")).toBe(true);
		expect((await first<{ n: number }>(db, "SELECT count(*) AS n FROM niaga_fee_invoices"))!.n).toBe(5);
	});

	it("refuses an open period and an empty one", async () => {
		const db = await setup();
		await paidOrder(db, "2026-11-05T03:00:00.000Z");
		await expect(issueFeeInvoice(db, { from: "2026-11-01", to: "2026-11-30", actor: "a" }, ictx("2026-11-30T10:00:00.000Z"))).rejects.toMatchObject({ code: "open" });
		await expect(issueFeeInvoice(db, { from: "2026-10-01", to: "2026-10-31", actor: "a" }, ictx(NOW))).rejects.toMatchObject({ code: "empty" });
	});

	it("moves draft -> sent -> paid; void keeps the number, needs a reason, and a correction gets a new number", async () => {
		const db = await setup();
		await paidOrder(db, "2026-11-05T03:00:00.000Z");
		const inv = await issueFeeInvoice(db, { from: "2026-11-01", to: "2026-11-30", actor: "a" }, ictx(NOW));
		expect((await setFeeInvoiceStatus(db, inv.id, "sent", "baguskto@gmail.com", { now: NOW })).sentAt).toBe(NOW);
		await expect(setFeeInvoiceStatus(db, inv.id, "draft", "a")).rejects.toMatchObject({ code: "status" });
		await expect(run(db, "UPDATE niaga_fee_invoices SET status = 'draft' WHERE id = ?", inv.id)).rejects.toThrow(/not allowed/);
		await expect(setFeeInvoiceStatus(db, inv.id, "void", "a", { reason: "" })).rejects.toMatchObject({ code: "reason" });
		await expect(run(db, "UPDATE niaga_fee_invoices SET status = 'void' WHERE id = ?", inv.id)).rejects.toThrow(/not allowed/);
		const voided = await setFeeInvoiceStatus(db, inv.id, "void", "baguskto@gmail.com", { reason: "Ongkir aktual belum masuk", now: NOW });
		expect(voided).toMatchObject({ number: "FQF-202611-01", status: "void", voidReason: "Ongkir aktual belum masuk", voidedBy: "baguskto@gmail.com" });
		await expect(setFeeInvoiceStatus(db, inv.id, "paid", "a")).rejects.toMatchObject({ code: "status" });
		await expect(run(db, "UPDATE niaga_fee_invoices SET void_reason = 'x' WHERE id = ?", inv.id)).rejects.toThrow(/immutable/);
		const fix = await issueFeeInvoice(db, { from: "2026-11-01", to: "2026-11-30", replacesId: inv.id, actor: "a" }, ictx(NOW));
		expect(fix).toMatchObject({ number: "FQF-202611-02", replacesId: inv.id });
		expect((await setFeeInvoiceStatus(db, fix.id, "paid", "a", { now: NOW })).paidAt).toBe(NOW);
		const actions = (await all<{ action: string }>(db, "SELECT action FROM niaga_audit_log WHERE entity = 'fee_invoice' ORDER BY id")).map((r) => r.action);
		expect(actions).toEqual(["fee_invoice.issue", "fee_invoice.sent", "fee_invoice.void", "fee_invoice.issue", "fee_invoice.paid"]);
	});

	it("renders a valid PDF that states the totals, and a CSV of the same lines", async () => {
		const db = await setup();
		const o = await paidOrder(db, "2026-11-05T03:00:00.000Z");
		await run(db, "UPDATE niaga_payments SET fee = 264 WHERE order_id = ?", o.id);
		await paidOrder(db, "2026-11-06T03:00:00.000Z", "VA_BCA");
		const inv = await issueFeeInvoice(db, { from: "2026-11-01", to: "2026-11-30", actor: "a" }, ictx(NOW));
		const bytes = await renderFeeInvoicePdf(inv, { locale: "id-ID", timeZone: TZ, generatedAt: NOW });
		expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
		const pdf = await getDocument({ data: bytes.slice(), useSystemFonts: false }).promise;
		expect(pdf.numPages).toBe(2);
		let text = "";
		for (let i = 1; i <= pdf.numPages; i++) text += `${(await (await pdf.getPage(i)).getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(" ")}\n`;
		const idr = (n: number) => `Rp${n.toLocaleString("id-ID")}`;
		expect(text).toContain("FQF-202611-01");
		expect(text).toContain("TAGIHAN FEE");
		expect(text).toContain(idr(inv.summary.feeBilled));
		expect(text).toContain(idr(inv.summary.net));
		expect(text).toContain(o.code);
		expect(text).toContain("[Nama pengelola belum diisi]");
		const en = await renderFeeInvoicePdf(inv, { locale: "en", timeZone: TZ, generatedAt: NOW });
		const enText = (await (await (await getDocument({ data: en.slice(), useSystemFonts: false }).promise).getPage(1)).getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(" ");
		expect(enText).toContain("FEE STATEMENT");
		const csv = invoiceCsv(inv, { locale: "id-ID", timeZone: TZ }).trim().split("\r\n");
		expect(csv).toHaveLength(1 + inv.lines.length);
	});
});
