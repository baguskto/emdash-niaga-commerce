import { describe, expect, it } from "vitest";
import {
	PAYMENT_METHOD_FAMILIES,
	PAYMENT_STATUSES,
	ProviderError,
	SHIPMENT_STATUSES,
	constantTimeEqual,
	errorCodeForStatus,
	isProviderError,
	percentOf,
	stableHash,
} from "../src/index.js";

describe("percentOf (ported from FaRaQueen fees.pctOf)", () => {
	it("rounds to whole minor units, half away from zero, with exact percentages", () => {
		expect(percentOf(150, 7)).toBe(11); // 10.5 -> 11
		expect(percentOf(50, 7)).toBe(4); // 3.5 -> 4
		expect(percentOf(49, 7)).toBe(3); // 3.43 -> 3
		expect(percentOf(12345, 2.2)).toBe(272); // 271.59, no 2.2 float drift
		expect(percentOf(-150, 7)).toBe(-11); // negative lines round away from zero too
		expect(percentOf(36366, 7)).toBe(2546); // 2545.62
		expect(percentOf(0, 2.2)).toBe(0);
	});
});

describe("stableHash", () => {
	it("is deterministic, 16 hex characters, and sensitive to every byte", () => {
		const a = stableHash('{"event":"payment.received"}');
		expect(a).toMatch(/^[0-9a-f]{16}$/);
		expect(stableHash('{"event":"payment.received"}')).toBe(a);
		expect(stableHash('{"event":"payment.received" }')).not.toBe(a);
		expect(stableHash("")).toBe("cbf29ce484222325"); // FNV-1a 64 offset basis
	});
});

describe("constantTimeEqual", () => {
	it("compares by value, including length and multi-byte characters", () => {
		expect(constantTimeEqual("token-123", "token-123")).toBe(true);
		expect(constantTimeEqual("token-123", "token-124")).toBe(false);
		expect(constantTimeEqual("token-123", "token-1234")).toBe(false);
		expect(constantTimeEqual("", "")).toBe(true);
		expect(constantTimeEqual("é", "e")).toBe(false);
	});
});

describe("errors", () => {
	it("maps vendor HTTP statuses to codes, with 429 and 5xx retryable", () => {
		expect(errorCodeForStatus(401)).toEqual({ code: "unauthorized", retryable: false });
		expect(errorCodeForStatus(403)).toEqual({ code: "unauthorized", retryable: false });
		expect(errorCodeForStatus(400)).toEqual({ code: "invalid_request", retryable: false });
		expect(errorCodeForStatus(404)).toEqual({ code: "not_found", retryable: false });
		expect(errorCodeForStatus(409)).toEqual({ code: "conflict", retryable: false });
		expect(errorCodeForStatus(429)).toEqual({ code: "rate_limited", retryable: true });
		expect(errorCodeForStatus(502)).toEqual({ code: "upstream_unavailable", retryable: true });
		expect(errorCodeForStatus(0)).toEqual({ code: "upstream_unavailable", retryable: true });
	});

	it("recognises a ProviderError from another module copy by shape", () => {
		const real = new ProviderError("mayar", "unauthorized", "bad key", { status: 401 });
		expect(real.message).toBe("mayar unauthorized: bad key");
		expect(isProviderError(real)).toBe(true);
		const foreign = Object.assign(new Error("x"), { name: "ProviderError", provider: "mayar", code: "unauthorized" });
		expect(isProviderError(foreign)).toBe(true);
		expect(isProviderError(new Error("x"))).toBe(false);
		expect(isProviderError(null)).toBe(false);
	});
});

describe("status lists", () => {
	it("cover every member of their union", () => {
		expect(PAYMENT_STATUSES).toEqual(["open", "paid", "expired", "cancelled", "failed", "refunded", "partially_refunded"]);
		expect(PAYMENT_METHOD_FAMILIES).toHaveLength(8);
		expect(SHIPMENT_STATUSES).toHaveLength(14);
		expect(SHIPMENT_STATUSES).toContain("out_for_delivery");
	});
});
