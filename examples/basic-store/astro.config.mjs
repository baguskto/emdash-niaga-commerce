import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { d1, r2 } from "@emdash-cms/cloudflare";
import { defineConfig } from "astro/config";
import emdash from "emdash/astro";
import { niagaCommerce, niagaMockProviders, niagaStorefront } from "emdash-niaga-commerce";

// NIAGA_PROVIDERS=live swaps the mock providers for Mayar and Biteship (install them first, see README).
const live = process.env.NIAGA_PROVIDERS === "live";

async function liveProviders() {
	const { niagaPaymentMayar } = await import("emdash-niaga-payment-mayar");
	const { niagaShippingBiteship } = await import("emdash-niaga-shipping-biteship");
	return [niagaPaymentMayar({ mode: "sandbox" }), niagaShippingBiteship()];
}

export default defineConfig({
	output: "server",
	adapter: cloudflare(),
	integrations: [
		react(),
		emdash({
			database: d1({ binding: "DB", session: "auto", coalesce: true }),
			storage: r2({ binding: "MEDIA" }),
			plugins: [
				...(live ? await liveProviders() : [niagaMockProviders({ paymentBaseUrl: "/mock-pay" })]),
				niagaCommerce({
					store: {
						name: "Toko Contoh",
						siteUrl: "http://localhost:4410",
						orderPrefix: "TC",
						// The mock carrier knows area MOCK-40132; a real carrier finds the pickup area from the postal code.
						origin: { name: "Gudang Toko Contoh", phone: "+6281200000000", line1: "Jl. Contoh No. 1", ...(live ? {} : { areaId: "MOCK-40132" }), postalCode: "40132", country: "ID" },
						shipping: { provider: null, couriers: ["jne", "sicepat"] },
					},
					superadmins: ["dev@emdash.local"],
				}),
			],
		}),
		niagaStorefront(),
	],
	devToolbar: { enabled: false },
});
