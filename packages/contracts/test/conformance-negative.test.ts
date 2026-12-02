/** The suites must fail a provider that breaks the contract, or passing them would mean nothing. */
import { describe, expect, it } from "vitest";
import { ProviderError, type PaymentProvider, type ProviderRuntime } from "../src/index.js";
import { describePaymentProviderConformance, type TestApi } from "../src/conformance/index.js";
import { MockPaymentProvider, createFakeRuntime } from "../src/testing/index.js";

const TOKEN = "conformance-token";

/** Collects the suite's tests instead of registering them, so this file can run them and inspect the failures. */
function collect(register: (t: TestApi) => void): Map<string, () => Promise<void> | void> {
	const tests = new Map<string, () => Promise<void> | void>();
	register({ describe: (_name, fn) => fn(), it: (name, fn) => void tests.set(name, fn) });
	return tests;
}

async function failureOf(fn: (() => Promise<void> | void) | undefined): Promise<string> {
	expect(fn).toBeTypeOf("function");
	try {
		await fn!();
	} catch (err) {
		return (err as Error).message;
	}
	return "passed";
}

function harnessFor(provider: PaymentProvider, base: MockPaymentProvider) {
	return {
		provider,
		runtime: () => createFakeRuntime({ credentials: { webhookToken: TOKEN } }),
		failingRuntime: (status: number) => createFakeRuntime({ credentials: { webhookToken: TOKEN }, settings: { mockFailStatus: status } }),
		unconfiguredRuntime: () => createFakeRuntime(),
		webhooks: () => ({ valid: base.webhook("mock_inv_1", { token: TOKEN }), forged: [base.webhook("mock_inv_1", { token: "guess" })] }),
	};
}

describe("conformance suites catch broken providers", () => {
	it("a refund capability without a refund() method", async () => {
		const base = new MockPaymentProvider();
		const broken = Object.assign(Object.create(MockPaymentProvider.prototype), base, { refund: undefined }) as PaymentProvider;
		const tests = collect((t) => describePaymentProviderConformance(t, harnessFor(broken, base)));
		expect(await failureOf(tests.get("has capability flags that match the methods it implements"))).toMatch(/refund\(\) must exist/);
	});

	it("an error that carries the API key", async () => {
		const base = new MockPaymentProvider();
		const leaky = Object.assign(Object.create(MockPaymentProvider.prototype), base, {
			async createInvoice(rt: ProviderRuntime) {
				throw new ProviderError("mock-payment", "unauthorized", `key ${rt.credentials.webhookToken} refused`);
			},
		}) as PaymentProvider;
		const tests = collect((t) => describePaymentProviderConformance(t, harnessFor(leaky, base)));
		expect(await failureOf(tests.get("rejects with typed, secret-free errors when the vendor refuses or fails"))).toMatch(/credential value appears/);
	});

	it("a webhook check that accepts anything", async () => {
		const base = new MockPaymentProvider();
		const open = Object.assign(Object.create(MockPaymentProvider.prototype), base, {
			async verifyWebhook() {
				return { ok: true, trust: "token" } as const;
			},
		}) as PaymentProvider;
		const tests = collect((t) => describePaymentProviderConformance(t, harnessFor(open, base)));
		expect(await failureOf(tests.get("verifies a genuine webhook and rejects forged ones"))).toMatch(/forged delivery verified/);
	});

	it("an event id that changes on retry", async () => {
		const base = new MockPaymentProvider();
		const unstable = Object.assign(Object.create(MockPaymentProvider.prototype), base, {
			parseWebhook(_rt: ProviderRuntime, wh: { receivedAt: string }) {
				return { type: "test", eventId: `evt-${wh.receivedAt}` } as const;
			},
		}) as PaymentProvider;
		const tests = collect((t) => describePaymentProviderConformance(t, harnessFor(unstable, base)));
		expect(await failureOf(tests.get("parses a webhook to a known event type with a stable event id"))).toMatch(/keep its eventId/);
	});
});
