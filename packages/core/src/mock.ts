/**
 * Runtime of niagaMockProviders() (`emdash-niaga-commerce/mock`): registers the contracts' mock payment and shipping
 * providers, so a store runs end to end with no gateway or courier account. For local development, demos and the
 * example store; never list it in a production site.
 */
import { definePlugin } from "emdash";
import { registerPaymentProvider, registerShippingProvider, registry } from "emdash-niaga-commerce-contracts";
import { MockPaymentProvider, MockShippingProvider } from "emdash-niaga-commerce-contracts/testing";
import { MOCK_PLUGIN_ID, PLUGIN_VERSION, type NiagaMockProvidersOptions } from "./descriptor.js";

export type { NiagaMockProvidersOptions };

/**
 * The mocks number invoices and parcels from 1 and keep them in memory, while the local D1 keeps old orders across dev
 * server restarts. Starting the counters from the clock keeps new ids from colliding with stored ones.
 */
const fromClock = <T extends object>(mock: T): T => {
	(mock as unknown as { seq: number }).seq = Math.floor(Date.now() / 1000) % 10_000_000;
	return mock;
};

export function createPlugin(options: NiagaMockProvidersOptions = {}) {
	if (!registry().payments.has("mock-payment")) registerPaymentProvider(fromClock(new MockPaymentProvider({ paymentBaseUrl: options.paymentBaseUrl ?? "/mock-pay" })));
	if (!registry().shipping.has("mock-shipping")) registerShippingProvider(fromClock(new MockShippingProvider()));
	return definePlugin({
		id: MOCK_PLUGIN_ID,
		version: PLUGIN_VERSION,
		displayName: "Niaga mock providers",
		description: "Mock payments and shipping for trying Niaga without accounts. Not for production.",
		capabilities: [],
		hooks: {},
		routes: {},
	});
}

export default createPlugin;
