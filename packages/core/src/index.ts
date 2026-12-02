/**
 * emdash-niaga-commerce: what astro.config imports. Build-time only (Node): the EmDash plugin descriptor and the Astro
 * integration that injects the storefront API and the webhook routes. Runtime code lives in ./runtime (the plugin),
 * ./server (the library the theme and the routes use) and ./admin (React pages inside the EmDash admin).
 *
 *   integrations: [
 *     react(),
 *     emdash({ plugins: [niagaPaymentMayar(), niagaShippingBiteship(), niagaCommerce({ store: {...} })] }),
 *     niagaStorefront(),
 *   ]
 */
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";

export { niagaCommerce, niagaMockProviders, PLUGIN_ID, PLUGIN_VERSION, ADMIN_PAGES, type NiagaMockProvidersOptions } from "./descriptor.js";
export type { NiagaCommerceOptions } from "./runtime/host.js";
export type { StoreSettings } from "./server/settings.js";

export interface NiagaStorefrontOptions {
	/** Base path of the storefront API. Default "/api/niaga". */
	basePath?: string;
	/** Base path of the webhook routes: <webhookPath>/<provider id>. Default "/api/webhooks" (FaRaQueen's Mayar path). */
	webhookPath?: string;
}

const clean = (p: string) => `/${p.replace(/^\/+|\/+$/g, "")}`;

/** Injects /api/niaga/* (cart cookie, checkout, order page, sign-in) and /api/webhooks/<provider>. */
export function niagaStorefront(options: NiagaStorefrontOptions = {}): AstroIntegration {
	const base = clean(options.basePath ?? "/api/niaga");
	const webhooks = clean(options.webhookPath ?? "/api/webhooks");
	const entry = (file: string) => fileURLToPath(new URL(`./routes/${file}`, import.meta.url));
	return {
		name: "niaga-storefront",
		hooks: {
			"astro:config:setup": ({ injectRoute }) => {
				injectRoute({ pattern: `${base}/[...path]`, entrypoint: entry("storefront.js"), prerender: false });
				injectRoute({ pattern: `${webhooks}/[provider]`, entrypoint: entry("webhook.js"), prerender: false });
			},
		},
	};
}
