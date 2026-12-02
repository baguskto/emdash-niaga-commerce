/** Ported from FaRaQueen test/admin-ux.test.ts, the sales trends half (9 tests), with the store zone as a setting. */
import { describe, expect, it } from "vitest";
import { placeOrder } from "../src/server/checkout.js";
import { first, type Db } from "../src/server/db.js";
import { openReturn, resolveReturn } from "../src/server/fulfillment.js";
import { markOrderPaid, releaseOrder } from "../src/server/orders.js";
import {
	averageOrder,
	buyerMix,
	change,
	cityOf,
	classifyBuyers,
	courierMix,
	daily,
	dailyBuckets,
	dailyCsv,
	ordersCsv,
	paymentMix,
	resolveRange,
	salesReport,
	speedOf,
	topVariants,
	totals,
	voucherUsage,
} from "../src/server/reports.js";
import { addDays, zonedYmd } from "../src/server/time.js";
import { createBatch } from "../src/server/vouchers.js";
import { createTestDb } from "../src/testing/d1.js";
import { checkoutInput, seedCatalog } from "./fixtures.js";
import { world, type World } from "./helpers.js";

const TZ = "Asia/Jakarta";
const ctx = (now: string, locale = "id-ID") => ({ timeZone: TZ, locale, now });

async function order(w: World, at: string, over: Record<string, unknown> = {}, pay?: { at?: string; method?: string; family?: string }) {
	const o = await placeOrder(w.deps({ now: at }), checkoutInput({ lines: [{ variantId: 21, qty: 1 }], ...over }) as never);
	if (pay) await markOrderPaid(w.db, o.orderId, { method: pay.method ?? "QRIS", family: pay.family ?? "qris", paidAt: pay.at ?? at }, { ...w.ctx, now: pay.at ?? at });
	return o;
}

async function setup() {
	const db: Db = await createTestDb();
	await seedCatalog(db);
	return world(db);
}

describe("sales trends: ranges and the previous period", () => {
	const now = "2026-11-30T05:00:00.000Z"; // 30 Nov 12:00 WIB

	it("7, 30 and 90 days end today (store zone) and compare with the same number of days just before", () => {
		const r7 = resolveRange({ range: "7" }, ctx(now));
		expect(r7).toMatchObject({ key: "7", from: "2026-11-24", to: "2026-11-30", days: 7, includesToday: true });
		expect(r7.prev).toMatchObject({ from: "2026-11-17", to: "2026-11-23" });
		// Store-zone days as UTC instants: 24 Nov 00:00 WIB is 23 Nov 17:00 UTC.
		expect(r7.start).toBe("2026-11-23T17:00:00.000Z");
		expect(r7.end).toBe("2026-11-30T16:59:59.999Z");
		expect(r7.prev.end).toBe("2026-11-23T16:59:59.999Z");
		const r30 = resolveRange({}, ctx(now));
		expect(r30).toMatchObject({ key: "30", from: "2026-11-01", to: "2026-11-30", days: 30 });
		expect(r30.prev).toMatchObject({ from: "2026-10-02", to: "2026-10-31" });
		expect(resolveRange({ range: "90" }, ctx(now))).toMatchObject({ from: "2026-09-02", prev: { from: "2026-06-04", to: "2026-09-01" } });
		expect(resolveRange({ range: "13" }, ctx(now)).key).toBe("30"); // anything else is the default
	});

	it("just after midnight in the store zone the range already ends on the new day", () => {
		// 30 Nov 17:30 UTC is 1 Dec 00:30 WIB.
		expect(resolveRange({ range: "7" }, ctx("2026-11-30T17:30:00.000Z"))).toMatchObject({ from: "2026-11-25", to: "2026-12-01" });
	});

	it("custom range: the comparison has the same length, the end is cut to today, bad input falls back with a message", () => {
		const c = resolveRange({ range: "custom", from: "2026-11-10", to: "2026-11-19" }, ctx(now));
		expect(c).toMatchObject({ key: "custom", days: 10, includesToday: false });
		expect(c.prev).toMatchObject({ from: "2026-10-31", to: "2026-11-09" });
		expect(resolveRange({ range: "custom", from: "2026-11-28", to: "2026-12-31" }, ctx(now))).toMatchObject({ to: "2026-11-30", days: 3 });
		expect(resolveRange({ range: "custom", from: "2026-11-20", to: "2026-11-10" }, ctx(now))).toMatchObject({ key: "30", error: expect.stringMatching(/sebelum/) });
		expect(resolveRange({ range: "custom", from: "2026-12-05", to: "2026-12-10" }, ctx(now)).error).toMatch(/belum lewat/);
		expect(resolveRange({ range: "custom", from: "", to: "2026-11-10" }, ctx(now)).error).toMatch(/Isi tanggal/);
		expect(resolveRange({ range: "custom", from: "2024-01-01", to: "2026-11-10" }, ctx(now)).error).toMatch(/satu tahun/);
		expect(resolveRange({ range: "custom", from: "2024-01-01", to: "2026-11-10" }, ctx(now, "en")).error).toMatch(/one year/);
		expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
	});

	it("trend math: change against the previous period and the average order value", () => {
		expect(change(150, 100)).toBeCloseTo(0.5);
		expect(change(50, 100)).toBeCloseTo(-0.5);
		expect(change(100, 100)).toBe(0);
		expect(change(80, 0)).toBeNull(); // nothing to compare with: shown as "new", never as +Infinity
		expect(change(0, 0)).toBe(0);
		expect(averageOrder(100_000, 3)).toBe(33_333);
		expect(averageOrder(0, 0)).toBe(0);
	});
});

describe("sales trends: day buckets in the store zone", () => {
	it("puts every payment on its calendar day and keeps the empty days", () => {
		expect(zonedYmd("2026-11-29T16:59:59.000Z", TZ)).toBe("2026-11-29");
		expect(zonedYmd("2026-11-29T17:00:00.000Z", TZ)).toBe("2026-11-30");
		const days = dailyBuckets(
			[
				{ paid_at: "2026-11-27T18:00:00.000Z", revenue: 10_000 }, // 28 Nov 01:00 WIB
				{ paid_at: "2026-11-28T16:30:00.000Z", revenue: 5_000 }, // 28 Nov 23:30 WIB
				{ paid_at: "2026-11-29T17:30:00.000Z", revenue: 7_000 }, // 30 Nov 00:30 WIB
				{ paid_at: "2026-12-01T17:30:00.000Z", revenue: 1_000 }, // outside the range
			],
			"2026-11-28",
			"2026-11-30",
			TZ,
		);
		expect(days).toEqual([
			{ day: "2026-11-28", orders: 2, revenue: 15_000 },
			{ day: "2026-11-29", orders: 0, revenue: 0 },
			{ day: "2026-11-30", orders: 1, revenue: 7_000 },
		]);
		expect(dailyCsv(days, ctx("2026-11-30T05:00:00.000Z")).split("\r\n")[1]).toBe("2026-11-28,2,15000,7500");
	});

	it("counts paid orders only, by paid_at in the store zone, revenue without shipping and after voucher, refunds apart", async () => {
		const w = await setup();
		// Paid 30 Nov 00:30 WIB: inside a range that starts 30 Nov, although the UTC date is 29 Nov.
		const a = await order(w, "2026-11-29T17:20:00.000Z", {}, { at: "2026-11-29T17:30:00.000Z" });
		// Paid 29 Nov 23:30 WIB: the day before.
		await order(w, "2026-11-29T16:00:00.000Z", { phone: "081211112222" }, { at: "2026-11-29T16:30:00.000Z", method: "VA_BCA", family: "virtual_account" });
		// Unpaid: never counted.
		await order(w, "2026-11-30T01:00:00.000Z", { phone: "081233334444" });
		const c = ctx("2026-11-30T05:00:00.000Z");
		const r = resolveRange({ range: "7" }, c);
		const cur = await totals(w.db, r);
		expect(cur).toMatchObject({ orders: 2, items: 2, buyers: 2, refunds: 0 });
		expect(cur.revenue).toBe(24_000); // 2 x 12000, shipping not included
		const onlyToday = resolveRange({ range: "custom", from: "2026-11-30", to: "2026-11-30" }, c);
		expect((await totals(w.db, onlyToday)).orders).toBe(1);
		expect(await daily(w.db, onlyToday, TZ)).toEqual([{ day: "2026-11-30", orders: 1, revenue: 12_000 }]);
		// A refund counts on the day the case closes, apart from revenue.
		const rid = await openReturn(w.db, a.orderId, "return", "kekecilan", "admin", { ...w.ctx, now: "2026-11-30T03:00:00.000Z" });
		await resolveReturn(w.db, { shipping: w.ship }, rid, { resolution: "refund", refundAmount: 12_000 }, "admin", { ...w.ctx, now: "2026-11-30T04:00:00.000Z" });
		expect(await totals(w.db, onlyToday)).toMatchObject({ orders: 1, revenue: 12_000, refunds: 1, refunded: 12_000, returnsOpened: 1, failedDeliveries: 0 });
		const mix = await paymentMix(w.db, r, "id-ID");
		expect(mix.map((m) => [m.key, m.orders])).toEqual([
			["qris", 1],
			["va", 1],
		]);
		expect((await courierMix(w.db, r))[0]).toMatchObject({ key: "jne", name: "JNE", orders: 2, share: 1 });
		expect(await topVariants(w.db, r)).toMatchObject([{ variant_id: 21, qty: 2 }]);
	});

	it("the previous period is computed with the same rules", async () => {
		const w = await setup();
		await order(w, "2026-11-20T03:00:00.000Z", {}, {});
		await order(w, "2026-11-21T03:00:00.000Z", { phone: "081211112222" }, {});
		await order(w, "2026-11-27T03:00:00.000Z", { phone: "081233334444" }, {});
		const c = ctx("2026-11-30T05:00:00.000Z");
		const report = await salesReport(w.db, resolveRange({ range: "7" }, c), c);
		expect(report.cur.orders).toBe(1);
		expect(report.prev.orders).toBe(2);
		expect(change(report.cur.revenue, report.prev.revenue)).toBeCloseTo(-0.5);
		expect(report.days).toHaveLength(7);
		expect(report.prevDays).toHaveLength(7);
		expect(report.prevDays.find((d) => d.day === "2026-11-20")).toMatchObject({ orders: 1 });
	});

	it("repeat buyers: paid before the period, or more than once inside it", async () => {
		expect(
			classifyBuyers(
				[
					{ orders: 1, first_paid: "2026-10-01" },
					{ orders: 2, first_paid: "2026-11-25" },
					{ orders: 1, first_paid: "2026-11-26" },
				],
				"2026-11-23",
			),
		).toEqual({ buyers: 3, returning: 2, repeatInPeriod: 1, newBuyers: 1 });
		const w = await setup();
		await order(w, "2026-10-10T03:00:00.000Z", {}, {});
		await order(w, "2026-11-28T03:00:00.000Z", {}, {});
		await order(w, "2026-11-28T04:00:00.000Z", { phone: "081211112222" }, {});
		expect(await buyerMix(w.db, resolveRange({ range: "7" }, ctx("2026-11-30T05:00:00.000Z")))).toEqual({ buyers: 2, returning: 1, repeatInPeriod: 0, newBuyers: 1 });
	});

	it("voucher usage per batch, and the order CSV has no phone, email or fee, and keeps formulas as text", async () => {
		const w = await setup();
		await createBatch(w.db, { name: "IG-DES", channel: "instagram", kind: "fixed", value: 2000, min_spend: 0, uses_per_code: 100, per_customer_limit: 5 }, { fixedCode: "RATU" }, "2026-11-01T00:00:00.000Z");
		await order(w, "2026-11-28T03:00:00.000Z", { voucherCode: "RATU", name: '=HYPERLINK("x")' }, {});
		const c = ctx("2026-11-30T05:00:00.000Z");
		const r = resolveRange({ range: "7" }, c);
		expect(await voucherUsage(w.db, r)).toMatchObject([{ name: "IG-DES", orders: 1, discount: 2000, revenue: 10_000 }]);
		const text = await ordersCsv(w.db, r, c);
		const [head, row] = text.replace("\u{FEFF}", "").split("\r\n");
		expect(head).not.toMatch(/Telepon|Email|Fee|fee/);
		expect(row).toMatch(/^2026-11-28 10:00,FQ-/);
		expect(row).toContain(`"'=HYPERLINK(""x"")"`);
		expect(row).toContain("12000,2000,10000");
	});
});

describe("sales trends: what else the owner asked", () => {
	it("city of an area label, payment-to-handover speed", () => {
		expect(cityOf("Coblong, Bandung, Jawa Barat. 40132")).toBe("Bandung");
		expect(cityOf("Kebayoran Baru, Jakarta Selatan, DKI Jakarta. 12110")).toBe("Jakarta Selatan");
		expect(cityOf("")).toBe("Tidak diketahui");
		expect(cityOf("", "en")).toBe("Unknown");
		expect(
			speedOf([
				{ paid_at: "2026-11-28T00:00:00.000Z", shipped_at: "2026-11-28T10:00:00.000Z" },
				{ paid_at: "2026-11-28T00:00:00.000Z", shipped_at: "2026-11-29T06:00:00.000Z" },
				{ paid_at: "2026-11-28T00:00:00.000Z", shipped_at: "2026-11-28T20:00:00.000Z" },
			]),
		).toEqual({ count: 3, medianHours: 20, within24: 2 / 3 });
		expect(speedOf([])).toEqual({ count: 0, medianHours: null, within24: 0 });
	});

	it("unpaid orders count on the day they were placed; best sellers carry stock left and the previous period", async () => {
		const w = await setup();
		const gone = await order(w, "2026-11-28T03:00:00.000Z", { phone: "081211112222" });
		await releaseOrder(w.db, gone.orderId, "expired", { key: "timeline.expired" }, { now: "2026-11-28T04:00:00.000Z", locale: "id-ID" });
		await order(w, "2026-11-20T03:00:00.000Z", {}, {});
		await order(w, "2026-11-28T03:00:00.000Z", {}, {});
		await order(w, "2026-11-28T05:00:00.000Z", {}, {});
		const c = ctx("2026-11-30T05:00:00.000Z");
		const r = resolveRange({ range: "7" }, c);
		expect(await totals(w.db, r)).toMatchObject({ orders: 2, unpaidOrders: 1, unpaidValue: 12_000 });
		const report = await salesReport(w.db, r, c);
		expect(report.variants[0]).toMatchObject({ variant_id: 21, qty: 2, left: 7 });
		expect(report.prevVariants.get(21)).toEqual({ qty: 1, revenue: 12_000 });
		expect(report.prevProducts.get(2)).toEqual({ qty: 1, revenue: 12_000 });
		expect(report.cities).toMatchObject([{ name: "Bandung", orders: 2, share: 1 }]);
		expect(await first(w.db, "SELECT count(*) AS n FROM niaga_orders")).toEqual({ n: 4 });
	});
});
