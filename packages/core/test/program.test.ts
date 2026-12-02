/** Ported from FaRaQueen test/program.test.ts (11 tests), with the store time zone as a setting instead of fixed WIB. */
import { describe, expect, it } from "vitest";
import { arrivalWindow, freeShippingProgress, memberPrice, offerHeadline, offerSummary, parseEtaText, parseSizeInfo, programShippingDiscount, shipDay, type MemberOffer } from "../src/server/program.js";
import { zonedDay, zonedMonth, zonedYmd } from "../src/server/time.js";
import { orderCode } from "../src/server/util.js";

const fixed: MemberOffer = { kind: "fixed", value: 5000, maxDiscount: null, minSpend: 35000, firstOrderOnly: true, categoryId: null, sample: true };
const percent: MemberOffer = { kind: "percent", value: 10, maxDiscount: 10000, minSpend: 50000, firstOrderOnly: true, categoryId: null, sample: true };
const jakarta = { timeZone: "Asia/Jakarta", cutoffHour: 17, shipDays: [1, 2, 3, 4, 5, 6] };

describe("member price before the cart", () => {
	it("takes a fixed code off one unit and says whether one unit meets the minimum", () => {
		expect(memberPrice(fixed, 36366)).toEqual({ price: 31366, saving: 5000, meetsMinSpend: true });
		expect(memberPrice(fixed, 34800)).toEqual({ price: 29800, saving: 5000, meetsMinSpend: false });
	});

	it("caps a percent code and respects a category limit", () => {
		expect(memberPrice(percent, 200000)!.saving).toBe(10000);
		expect(memberPrice(percent, 36366)!.saving).toBe(3636);
		expect(memberPrice({ ...fixed, categoryId: 2 }, 36366, 1)).toBeNull();
		expect(memberPrice({ ...fixed, kind: "shipping" }, 36366)).toBeNull();
		expect(memberPrice(null, 36366)).toBeNull();
	});

	it("writes the value and its condition in plain words, in both languages", () => {
		expect(offerHeadline(fixed, "id-ID")).toBe("Potongan Rp5.000 untuk pesanan pertama");
		expect(offerHeadline(percent, "id-ID")).toBe("Diskon 10% s/d Rp10.000 untuk pesanan pertama");
		expect(offerSummary(fixed, "id-ID")).toBe("Potongan Rp5.000 untuk pesanan pertama, min. belanja Rp35.000");
		expect(offerHeadline(fixed, "en")).toBe("IDR 5,000 off on your first order");
		expect(offerSummary({ ...fixed, minSpend: 0, firstOrderOnly: false }, "id-ID")).toBe("Potongan Rp5.000");
	});
});

describe("free shipping programme", () => {
	const program = { minSpend: 75000, maxDiscount: 20000 };
	it("applies only from the minimum and never above the fee or the cap", () => {
		expect(programShippingDiscount(74999, 9000, program)).toBe(0);
		expect(programShippingDiscount(75000, 9000, program)).toBe(9000);
		expect(programShippingDiscount(90000, 27000, program)).toBe(20000);
		expect(programShippingDiscount(90000, 9000, null)).toBe(0);
	});
	it("reports how much is left to reach it", () => {
		expect(freeShippingProgress(72732, program)).toMatchObject({ remaining: 2268, reached: false });
		expect(freeShippingProgress(80000, program)).toMatchObject({ remaining: 0, reached: true, ratio: 1 });
	});
});

describe("estimated arrival", () => {
	it("reads the old text durations", () => {
		expect(parseEtaText("2 - 3 hari")).toEqual({ min: 2, max: 3, unit: "days" });
		expect(parseEtaText("1 hari")).toEqual({ min: 1, max: 1, unit: "days" });
		expect(parseEtaText("6 - 8 jam")).toEqual({ min: 6, max: 8, unit: "hours" });
		expect(parseEtaText("")).toBeNull();
	});
	it("ships today before the cut-off in the store zone, the next ship day after, never on Sunday", () => {
		expect(shipDay("2026-11-30T03:00:00Z", jakarta)).toBe("2026-11-30"); // Monday 10.00 WIB
		expect(shipDay("2026-11-30T10:30:00Z", jakarta)).toBe("2026-12-01"); // Monday 17.30 WIB
		expect(shipDay("2026-12-05T11:00:00Z", jakarta)).toBe("2026-12-07"); // Saturday 18.00 WIB, Sunday skipped
		expect(shipDay("2026-12-06T03:00:00Z", jakarta)).toBe("2026-12-07"); // Sunday
	});
	it("gives the arrival window as calendar days", () => {
		expect(arrivalWindow({ min: 2, max: 3, unit: "days" }, "2026-11-30T03:00:00Z", jakarta)).toEqual({ from: "2026-12-02", to: "2026-12-03" });
		expect(arrivalWindow({ min: 6, max: 8, unit: "hours" }, "2026-11-30T03:00:00Z", jakarta)).toEqual({ from: "2026-12-01", to: "2026-12-01" });
		expect(arrivalWindow(null, "2026-11-30T03:00:00Z", jakarta)).toBeNull();
	});
});

describe("size guide", () => {
	it("turns the shop size text into one column per size", () => {
		const t = parseSizeInfo(
			"Ukuran : Reguler (All Size Fit L)\nPanjang Baju : -/+ 45cm\nLingkar Dada : -/+ 80cm\nPanjang Tangan : -/+ 50cm\nUkuran : Jumbo (All Size Fit XL)\nPanjang Baju : -/+ 50cm\nLingkar Dada : -/+ 100cm\nPanjang Tangan : -/+ 50cm",
		);
		expect(t).toEqual({
			sizes: [
				{ name: "Reguler", note: "All Size Fit L" },
				{ name: "Jumbo", note: "All Size Fit XL" },
			],
			rows: [
				{ label: "Panjang Baju", values: ["45", "50"] },
				{ label: "Lingkar Dada", values: ["80", "100"] },
				{ label: "Panjang Tangan", values: ["50", "50"] },
			],
		});
	});
	it("gives up on free text so the page can show it as is", () => {
		expect(parseSizeInfo("All size, muat sampai BB 60 kg")).toBeNull();
		expect(parseSizeInfo(null)).toBeNull();
	});
});

describe("order code and calendar days in the store zone", () => {
	it("carries the store-zone date the order page shows, not the UTC one", () => {
		expect(orderCode("2026-11-29T18:01:00Z", { prefix: "FQ", timeZone: "Asia/Jakarta" })).toMatch(/^FQ-261130-[2-9A-Z]{4}$/); // 30 Nov 01.01 WIB
		expect(orderCode("2026-11-28T03:00:00Z", { prefix: "FQ", timeZone: "Asia/Jakarta" })).toMatch(/^FQ-261128-/);
		expect(orderCode("2026-11-28T03:00:00Z", { prefix: "NY", timeZone: "America/New_York" })).toMatch(/^NY-261127-/);
	});
	it("turns a calendar day into UTC instants for any zone, DST included", () => {
		expect(zonedDay("2026-11-29", "Asia/Jakarta")).toEqual({ start: "2026-11-28T17:00:00.000Z", end: "2026-11-29T16:59:59.999Z" });
		expect(zonedDay("2026-03-08", "America/New_York")).toEqual({ start: "2026-03-08T05:00:00.000Z", end: "2026-03-09T03:59:59.999Z" }); // 23-hour day
		expect(zonedDay("bukan-tanggal", "Asia/Jakarta")).toBeNull();
		expect(zonedYmd("2026-11-29T17:30:00Z", "Asia/Makassar")).toBe("2026-11-30");
		expect(zonedMonth("2026-11-30T18:00:00Z", "Asia/Jakarta")).toBe("2026-12");
	});
});
