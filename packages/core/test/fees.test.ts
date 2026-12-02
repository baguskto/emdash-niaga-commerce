/** Ported from FaRaQueen test/fees.test.ts (11 tests): rounding, method families, sale and refund lines, sums. */
import { describe, expect, it } from "vitest";
import { estimateGatewayFee, gatewayMethod, pctOf, refundLine, saleLine, snapshotFrom, summarize, type FeeSnapshot, type SaleInput } from "../src/server/fees/math.js";

const RATES = {
	operatorPct: 7,
	vatEnabled: false,
	vatPct: 11,
	gatewayBearer: "brand" as const,
	gateway: { qris: { pct: 2.2, flat: 0 }, va: { pct: 1.5, flat: 4000 }, ewallet: { pct: 3, flat: 0 }, card: { pct: 4.1, flat: 2000 }, other: { pct: 1.5, flat: 5000 } },
};

const sale = (over: Partial<SaleInput> = {}): SaleInput => ({
	orderId: 1,
	code: "FQ-261128-AAAA",
	paidAt: "2026-11-28T03:00:00.000Z",
	method: "QRIS",
	paymentStatus: "paid",
	customerName: "Siti",
	customerPhone: "+6281234567890",
	customerEmail: "siti@example.com",
	subtotal: 72732,
	discount: 0,
	shippingFee: 12000,
	shippingDiscount: 0,
	total: 84732,
	gatewayActual: null,
	shippingCost: 12000,
	...over,
});

describe("rounding and rates", () => {
	it("rounds every fee to whole minor units, half up, with exact percentages", () => {
		expect(pctOf(150, 7)).toBe(11); // 10.5 -> 11
		expect(pctOf(50, 7)).toBe(4); // 3.5 -> 4
		expect(pctOf(49, 7)).toBe(3); // 3.43 -> 3
		expect(pctOf(12345, 2.2)).toBe(272); // 271.59, no 2.2 float drift
		expect(pctOf(-150, 7)).toBe(-11); // negative lines round away from zero too
		expect(pctOf(36366, 7)).toBe(2546); // 2545.62
	});

	it("groups gateway method names into the fee families, and prefers the contracts family", () => {
		expect(["QRIS", "qris"].map((m) => gatewayMethod(m))).toEqual(["qris", "qris"]);
		expect(["VA_BCA", "BNI", "virtual_account", "Bank Transfer"].map((m) => gatewayMethod(m))).toEqual(["va", "va", "va", "va"]);
		expect(["OVO", "DANA", "ShopeePay", "LINKAJA"].map((m) => gatewayMethod(m))).toEqual(["ewallet", "ewallet", "ewallet", "ewallet"]);
		expect(["CREDIT_CARD", "card"].map((m) => gatewayMethod(m))).toEqual(["card", "card"]);
		expect([null, "", "ALFAMART", "akulaku"].map((m) => gatewayMethod(m))).toEqual(["other", "other", "other", "other"]);
		expect(gatewayMethod("BRI_DIRECT", "virtual_account")).toBe("va");
		expect(gatewayMethod("whatever", "ewallet")).toBe("ewallet");
	});

	it("estimates the gateway fee on the whole amount paid: percent plus flat", () => {
		expect(estimateGatewayFee(84732, snapshotFrom(RATES, "QRIS"))).toBe(1864); // 2.2 % of 84732 = 1864.10
		expect(estimateGatewayFee(84732, snapshotFrom(RATES, "VA_BCA"))).toBe(1271 + 4000);
		expect(estimateGatewayFee(0, snapshotFrom(RATES, "VA_BCA"))).toBe(0);
	});
});

describe("a sale line", () => {
	it("takes the operator fee on product value after the voucher, never on shipping", () => {
		const s = snapshotFrom(RATES, "QRIS");
		const withShip = saleLine(sale(), s);
		const moreShip = saleLine(sale({ shippingFee: 40000, total: 112732 }), s);
		expect(withShip.feeBase).toBe(72732);
		expect(withShip.operatorFee).toBe(5091); // 7 % of 72732 = 5091.24
		expect(moreShip.operatorFee).toBe(withShip.operatorFee);
		const voucher = saleLine(sale({ discount: 10000, total: 74732 }), s);
		expect(voucher.feeBase).toBe(62732);
		expect(voucher.operatorFee).toBe(4391); // 4391.24
	});

	it("uses the actual gateway fee when known and flags the estimate otherwise", () => {
		const s = snapshotFrom(RATES, "QRIS");
		const est = saleLine(sale(), s);
		expect(est.gatewayActual).toBe(false);
		expect(est.gatewayFee).toBe(1864);
		const act = saleLine(sale({ gatewayActual: 1855 }), s);
		expect(act.gatewayActual).toBe(true);
		expect(act.gatewayFee).toBe(1855);
		expect(act.gatewayEstimate).toBe(1864);
	});

	it("net for the brand = paid - gateway - operator fee - VAT - actual shipping", () => {
		const l = saleLine(sale({ gatewayActual: 1855 }), snapshotFrom({ ...RATES, vatEnabled: true }, "QRIS"));
		expect(l.vat).toBe(560); // 11 % of 5091 = 560.01
		expect(l.feeBilled).toBe(1855 + 5091 + 560);
		expect(l.net).toBe(84732 - 1855 - 5091 - 560 - 12000);
	});

	it("when the operator bears the gateway fee it is not billed or deducted", () => {
		const l = saleLine(sale({ gatewayActual: 1855 }), snapshotFrom({ ...RATES, gatewayBearer: "operator" }, "QRIS"));
		expect(l.gatewayBilled).toBe(0);
		expect(l.feeBilled).toBe(5091);
		expect(l.net).toBe(84732 - 5091 - 12000);
	});

	it("shipping not booked yet counts as 0 and is flagged", () => {
		const l = saleLine(sale({ shippingCost: null }), snapshotFrom(RATES, "QRIS"));
		expect(l.shippingCostKnown).toBe(false);
		expect(l.shippingCost).toBe(0);
	});
});

describe("a refund line", () => {
	const s: FeeSnapshot = snapshotFrom(RATES, "QRIS");
	const base = { orderId: 1, code: "FQ-261128-AAAA", method: "QRIS", customerName: "Siti", customerPhone: "+6281234567890", customerEmail: null, subtotal: 72732, discount: 0 };

	it("is negative, gives product value back first and keeps the gateway fee", () => {
		const r = refundLine({ returnId: 9, refundedAt: "2026-12-02T03:00:00.000Z", amount: 84732, baseAlreadyRefunded: 0, sale: base }, s);
		expect(r.kind).toBe("refund");
		expect(r.collected).toBe(-84732);
		expect(r.feeBase).toBe(-72732);
		expect(r.shippingCollected).toBe(-12000);
		expect(r.operatorFee).toBe(-5091);
		expect(r.gatewayFee).toBe(0);
		expect(r.net).toBe(-84732 + 5091);
	});

	it("never gives back more product value than the order had, across several refunds", () => {
		const first = refundLine({ returnId: 1, refundedAt: "2026-12-02T03:00:00.000Z", amount: 60000, baseAlreadyRefunded: 0, sale: base }, s);
		const second = refundLine({ returnId: 2, refundedAt: "2026-12-03T03:00:00.000Z", amount: 24732, baseAlreadyRefunded: 60000, sale: base }, s);
		expect(first.feeBase + second.feeBase).toBe(-72732);
		expect(second.shippingCollected).toBe(-12000);
	});

	it("period totals are sums of rounded lines", () => {
		const lines = [
			saleLine(sale({ orderId: 1, subtotal: 150, total: 150, shippingFee: 0, shippingCost: 0 }), s),
			saleLine(sale({ orderId: 2, subtotal: 150, total: 150, shippingFee: 0, shippingCost: 0 }), s),
		];
		expect(summarize(lines).operatorFee).toBe(22); // 11 + 11, not round(21)
	});
});
