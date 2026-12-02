/** Ported from FaRaQueen test/vouchers.test.ts (11 tests). */
import { describe, expect, it } from "vitest";
import { t } from "../src/server/i18n.js";
import { activateVoucher, checkVoucher, createBatch, evaluateVoucher, voucherMessage, type Voucher, type VoucherBatch } from "../src/server/vouchers.js";
import { createTestDb } from "../src/testing/d1.js";
import { NOW } from "./fixtures.js";

const batch = (over: Partial<VoucherBatch> = {}): VoucherBatch => ({
	id: 1,
	name: "CARD-W49",
	channel: "card",
	kind: "percent",
	value: 10,
	currency: "IDR",
	max_discount: 15000,
	min_spend: 50000,
	first_order_only: 1,
	per_customer_limit: 1,
	uses_per_code: 1,
	quota: null,
	category_id: null,
	starts_at: null,
	ends_at: null,
	valid_days: 30,
	status: "active",
	note: null,
	created_at: NOW,
	...over,
});
const voucher = (over: Partial<Voucher> = {}): Voucher => ({ id: 1, batch_id: 1, code: "ABCD2345", status: "activated", activated_at: NOW, expires_at: null, ...over });
const ctx = (over = {}) => ({ now: NOW, subtotal: 100000, shippingFee: 12000, codeUses: 0, batchUses: 0, ...over });

describe("voucher rules", () => {
	it("gives a percentage discount capped at max_discount", () => {
		expect(evaluateVoucher(batch(), voucher(), ctx())).toMatchObject({ ok: true, discount: 10000 });
		expect(evaluateVoucher(batch(), voucher(), ctx({ subtotal: 300000 }))).toMatchObject({ ok: true, discount: 15000 });
	});

	it("never discounts more than the eligible subtotal", () => {
		const r = evaluateVoucher(batch({ kind: "fixed", value: 80000, max_discount: null, min_spend: 0 }), voucher(), ctx({ subtotal: 36366 }));
		expect(r).toMatchObject({ ok: true, discount: 36366 });
	});

	it("free-shipping vouchers only cover the shipping fee", () => {
		const r = evaluateVoucher(batch({ kind: "shipping", value: 20000, min_spend: 0 }), voucher(), ctx({ shippingFee: 12000 }));
		expect(r).toMatchObject({ ok: true, discount: 0, shippingDiscount: 12000 });
	});

	it("enforces minimum spend", () => {
		const r = evaluateVoucher(batch(), voucher(), ctx({ subtotal: 49999 }));
		expect(r).toMatchObject({ ok: false, reason: "min_spend" });
		expect(voucherMessage(r, batch(), "id-ID")).toBe("Belanja minimal Rp50.000 untuk memakai voucher ini.");
		expect(voucherMessage(r, batch(), "en")).toBe("Spend at least IDR 50,000 to use this voucher.");
	});

	it("rejects used, void, expired and not-yet-started codes", () => {
		expect(evaluateVoucher(batch(), voucher(), ctx({ codeUses: 1 }))).toMatchObject({ ok: false, reason: "used" });
		expect(evaluateVoucher(batch(), voucher({ status: "void" }), ctx())).toMatchObject({ ok: false, reason: "void" });
		expect(evaluateVoucher(batch(), voucher({ expires_at: "2026-11-01T00:00:00.000Z" }), ctx())).toMatchObject({ ok: false, reason: "expired" });
		expect(evaluateVoucher(batch({ ends_at: "2026-11-27T00:00:00.000Z" }), voucher(), ctx())).toMatchObject({ ok: false, reason: "expired" });
		expect(evaluateVoucher(batch({ starts_at: "2026-12-01T00:00:00.000Z" }), voucher(), ctx())).toMatchObject({ ok: false, reason: "not_started" });
		expect(evaluateVoucher(batch({ status: "paused" }), voucher(), ctx())).toMatchObject({ ok: false, reason: "paused" });
	});

	it("allows multi-use campaign codes until uses_per_code and the batch quota", () => {
		const b = batch({ uses_per_code: 100, quota: 3, first_order_only: 0, per_customer_limit: 1 });
		expect(evaluateVoucher(b, voucher(), ctx({ codeUses: 2, batchUses: 2 }))).toMatchObject({ ok: true });
		expect(evaluateVoucher(b, voucher(), ctx({ codeUses: 3, batchUses: 3 }))).toMatchObject({ ok: false, reason: "quota" });
	});

	it("applies first-order-only and per-customer limits once the phone is known", () => {
		expect(evaluateVoucher(batch(), voucher(), ctx({ customerPaidOrders: 1 }))).toMatchObject({ ok: true }); // no phone yet: cart preview
		expect(evaluateVoucher(batch(), voucher(), ctx({ phone: "+6281234567890", customerPaidOrders: 1 }))).toMatchObject({ ok: false, reason: "first_order_only" });
		expect(evaluateVoucher(batch({ first_order_only: 0, uses_per_code: 10 }), voucher(), ctx({ phone: "+6281234567890", customerBatchUses: 1 }))).toMatchObject({
			ok: false,
			reason: "customer_limit",
		});
	});

	it("category-restricted batches discount only matching lines", () => {
		expect(evaluateVoucher(batch({ min_spend: 0 }), voucher(), ctx({ eligibleSubtotal: 0 }))).toMatchObject({ ok: false, reason: "no_eligible_items" });
	});
});

describe("voucher batches in D1", () => {
	it("creates unique unambiguous codes and starts the validity window on first open", async () => {
		const db = await createTestDb();
		const { codes } = await createBatch(db, { name: "CARD-W49", channel: "card", kind: "percent", value: 10, min_spend: 0, valid_days: 30 }, { count: 200, prefix: "FQ" }, NOW);
		expect(new Set(codes).size).toBe(200);
		for (const c of codes) expect(c).toMatch(/^FQ[2-9A-HJKMNP-Z]{8}$/);
		const opened = await activateVoucher(db, codes[0]!.toLowerCase(), NOW);
		expect(opened?.voucher.status).toBe("activated");
		expect(opened?.voucher.expires_at).toBe("2026-12-28T03:00:00.000Z");
		const again = await activateVoucher(db, codes[0]!, "2026-12-01T00:00:00.000Z");
		expect(again?.voucher.expires_at).toBe("2026-12-28T03:00:00.000Z");
	});

	it("reports unknown codes in plain words", async () => {
		const db = await createTestDb();
		const r = await checkVoucher(db, "NOPE1234", { subtotal: 100000, shippingFee: 0, lines: [] }, null, NOW);
		expect(r.result).toMatchObject({ ok: false, reason: "not_found" });
		expect(voucherMessage(r.result, null, "id-ID")).toMatch(/tidak ditemukan/);
	});

	it("rejects an invalid batch definition", async () => {
		const db = await createTestDb();
		const err = await createBatch(db, { name: "X", channel: "card", kind: "percent", value: 150 }, { count: 1 }).catch((e: { key: string }) => e);
		expect(t("id", (err as { key: "voucher.invalid.percent" }).key)).toMatch(/maksimal 100/);
	});
});
