/**
 * Build-time descriptor, evaluated by astro.config in Node. It must not import runtime-only modules (cloudflare:workers,
 * D1), so the runtime lives in plugin.ts and EmDash reaches it through `entrypoint`.
 */
import type { PluginDescriptor } from "emdash";
import type { NiagaCommerceOptions } from "./runtime/host.js";

export const PLUGIN_ID = "niaga-commerce";
export const PLUGIN_VERSION = "0.1.0";

/** Admin pages under /_emdash/admin/plugins/niaga-commerce/<path>, in work order. Labels follow the admin's language in the pages. */
export const ADMIN_PAGES = [
	{ path: "/", label: "Today", icon: "dashboard", group: "Niaga" },
	{ path: "/orders", label: "Orders", icon: "list", group: "Niaga" },
	{ path: "/products", label: "Products", icon: "tag", group: "Niaga" },
	{ path: "/returns", label: "Returns", icon: "history", group: "Niaga" },
	{ path: "/vouchers", label: "Vouchers", icon: "award", group: "Niaga" },
	{ path: "/reports", label: "Reports", icon: "chart-line", group: "Niaga" },
	{ path: "/fees", label: "Fees", icon: "file", group: "Niaga" },
	{ path: "/settings", label: "Store settings", icon: "settings", group: "Niaga" },
];

export function niagaCommerce(options: NiagaCommerceOptions = {}): PluginDescriptor<NiagaCommerceOptions> {
	return {
		id: PLUGIN_ID,
		version: PLUGIN_VERSION,
		displayName: "Niaga Commerce",
		description: "Products, stock, cart and checkout, orders, returns, vouchers and reports for an EmDash store.",
		format: "native",
		entrypoint: "emdash-niaga-commerce/runtime",
		adminEntry: "emdash-niaga-commerce/admin",
		adminPages: ADMIN_PAGES,
		adminWidgets: [{ id: "today", size: "half", title: "Niaga" }],
		capabilities: ["email:send"],
		options,
	};
}

export const MOCK_PLUGIN_ID = "niaga-mock-providers";

export interface NiagaMockProvidersOptions {
	/** Where the mock gateway's "payment page" lives; the example store serves one at /mock-pay/<invoice>. */
	paymentBaseUrl?: string;
}

/**
 * Mock payment and shipping providers (the contracts' mocks) for local development and demos. Their secrets come from
 * MOCK_PAYMENT_WEBHOOK_TOKEN and MOCK_SHIPPING_WEBHOOK_TOKEN. Never list it in a production site.
 */
export function niagaMockProviders(options: NiagaMockProvidersOptions = {}): PluginDescriptor<NiagaMockProvidersOptions> {
	return {
		id: MOCK_PLUGIN_ID,
		version: PLUGIN_VERSION,
		displayName: "Niaga mock providers",
		description: "Mock payments and shipping for trying Niaga without accounts. Not for production.",
		format: "native",
		entrypoint: "emdash-niaga-commerce/mock",
		options,
	};
}
