/**
 * `emdash-niaga-commerce-contracts/testing`: mocks and fakes for core tests, provider tests and local development.
 * Never imported by production code paths.
 */
import { CONTRACT_VERSION } from "../common.js";
import { registry } from "../registry.js";

export * from "./runtime.js";
export * from "./samples.js";
export * from "./mock-payment.js";
export * from "./mock-shipping.js";

/** Empties the global registry, so each test starts clean. */
export function resetRegistry(): void {
	const r = registry();
	r.contractVersion = CONTRACT_VERSION;
	r.payments.clear();
	r.shipping.clear();
	r.notifications.clear();
	r.subscriptions.length = 0;
	r.templates.clear();
	delete r.documentSource;
}
