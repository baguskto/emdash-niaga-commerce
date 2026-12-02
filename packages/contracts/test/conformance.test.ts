/**
 * The conformance suites run against the mocks here, which proves the suites themselves pass a correct provider.
 * conformance-negative.test.ts proves they fail a broken one.
 */
import { describe, it } from "vitest";
import { describePaymentProviderConformance, describeShippingProviderConformance } from "../src/conformance/index.js";
import { MockPaymentProvider, MockShippingProvider, createFakeRuntime } from "../src/testing/index.js";

const TOKEN = "conformance-token";

const payment = new MockPaymentProvider();
describePaymentProviderConformance(
	{ describe, it },
	{
		provider: payment,
		runtime: () => createFakeRuntime({ credentials: { webhookToken: TOKEN } }),
		failingRuntime: (status) => createFakeRuntime({ credentials: { webhookToken: TOKEN }, settings: { mockFailStatus: status } }),
		unconfiguredRuntime: () => createFakeRuntime(),
		webhooks: () => ({
			valid: payment.webhook("mock_inv_1", { token: TOKEN, receivedAt: "2026-12-02T03:00:00.000Z" }),
			forged: [payment.webhook("mock_inv_1", { token: "guess" }), payment.webhook("mock_inv_1")],
		}),
	},
);

const shipping = new MockShippingProvider();
describeShippingProviderConformance(
	{ describe, it },
	{
		provider: shipping,
		runtime: () => createFakeRuntime({ credentials: { webhookToken: TOKEN } }),
		failingRuntime: (status) => createFakeRuntime({ credentials: { webhookToken: TOKEN }, settings: { mockFailStatus: status } }),
		unconfiguredRuntime: () => createFakeRuntime(),
		webhooks: () => ({
			valid: shipping.webhook("mock_shp_1", { token: TOKEN, status: "in_transit", at: "2026-12-02T05:00:00.000Z" }),
			forged: [shipping.webhook("mock_shp_1", { token: "guess" })],
		}),
	},
);
