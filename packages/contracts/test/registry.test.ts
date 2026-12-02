import { beforeEach, describe, expect, it } from "vitest";
import {
	CONTRACT_VERSION,
	getPaymentProvider,
	getShippingProvider,
	isCompatible,
	registerDocumentTemplate,
	registerPaymentProvider,
	registerShippingProvider,
	registry,
	subscribe,
	type PaymentProvider,
} from "../src/index.js";
import { MockPaymentProvider, MockShippingProvider, resetRegistry } from "../src/testing/index.js";

beforeEach(() => resetRegistry());

describe("contract version check", () => {
	it("accepts the same 0.x minor at or below the current patch", () => {
		expect(isCompatible("^0.1.0", "0.1.0")).toBe(true);
		expect(isCompatible("0.1.0", "0.1.3")).toBe(true);
		expect(isCompatible("~0.1.2", "0.1.3")).toBe(true);
	});

	it("refuses another 0.x minor, because a 0.x minor may break", () => {
		expect(isCompatible("^0.2.0", "0.1.0")).toBe(false);
		expect(isCompatible("^0.1.0", "0.2.0")).toBe(false);
	});

	it("refuses a newer patch than core has, another major, and garbage", () => {
		expect(isCompatible("^0.1.4", "0.1.3")).toBe(false);
		expect(isCompatible("^1.0.0", "0.1.0")).toBe(false);
		expect(isCompatible("latest", "0.1.0")).toBe(false);
		expect(isCompatible("^0.1", "0.1.0")).toBe(false);
		expect(isCompatible("", "0.1.0")).toBe(false);
	});

	it("from 1.0 a newer minor is compatible, an older core is not", () => {
		expect(isCompatible("^1.2.0", "1.4.0")).toBe(true);
		expect(isCompatible("^1.4.0", "1.2.0")).toBe(false);
		expect(isCompatible("^1.0.0", "2.0.0")).toBe(false);
	});

	it("checks against this package's own CONTRACT_VERSION by default", () => {
		expect(CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
		expect(isCompatible(`^${CONTRACT_VERSION}`)).toBe(true);
	});
});

describe("registry", () => {
	it("lives on globalThis, so a second module copy sees the same providers", () => {
		const p = new MockPaymentProvider();
		registerPaymentProvider(p);
		const viaGlobal = (globalThis as unknown as Record<symbol, ReturnType<typeof registry>>)[Symbol.for("niaga.commerce.registry")];
		expect(viaGlobal?.payments.get("mock-payment")).toBe(p);
		expect(getPaymentProvider("mock-payment")).toBe(p);
	});

	it("refuses a provider built for another contract version", () => {
		const p = new MockPaymentProvider();
		const old = Object.assign(Object.create(Object.getPrototypeOf(p)), p, { contract: "^0.0.1" }) as PaymentProvider;
		expect(() => registerPaymentProvider(old)).toThrow(/implements contract \^0\.0\.1/);
		expect(getPaymentProvider("mock-payment")).toBeUndefined();
	});

	it("refuses a provider without a contract range or without an id", () => {
		const p = new MockPaymentProvider();
		expect(() => registerPaymentProvider(Object.assign(Object.create(null), p, { contract: "" }))).toThrow(/does not declare the contract range/);
		expect(() => registerPaymentProvider(Object.assign(Object.create(null), p, { id: "" }))).toThrow(/without id/);
	});

	it("refuses a second provider with the same id unless override is set", () => {
		const a = new MockPaymentProvider();
		const b = new MockPaymentProvider();
		registerPaymentProvider(a);
		expect(() => registerPaymentProvider(b)).toThrow(/already registered/);
		registerPaymentProvider(b, { override: true });
		expect(getPaymentProvider("mock-payment")).toBe(b);
	});

	it("refuses a provider of the wrong kind", () => {
		const shipping = new MockShippingProvider();
		expect(() => registerPaymentProvider(shipping as unknown as PaymentProvider)).toThrow(/not a payment provider/);
		registerShippingProvider(shipping);
		expect(getShippingProvider("mock-shipping")).toBe(shipping);
	});

	it("refuses a subscriber id twice and a template id twice", () => {
		const sub = { subscriber: "print-station:auto-queue", types: ["order.paid" as const], handle: async () => {} };
		subscribe(sub);
		expect(() => subscribe(sub)).toThrow(/registered twice/);
		const tpl = { id: "label-100x150", kind: "shipping_label" as const, sizes: ["100x150mm" as const], render: async () => ({ html: "" }) };
		registerDocumentTemplate(tpl);
		expect(() => registerDocumentTemplate(tpl)).toThrow(/already registered/);
		registerDocumentTemplate(tpl, { override: true });
		expect(registry().templates.size).toBe(1);
	});
});
