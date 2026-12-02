/** Shared test data, ported from FaRaQueen test/fixtures.ts: the same two products and three variants (ids 11, 12, 21). */
import { createFakeRuntime, MockPaymentProvider, MockShippingProvider } from "emdash-niaga-commerce-contracts/testing";
import type { Db } from "../src/server/db.js";
import { DEFAULT_SETTINGS, deepMerge, type StoreSettings } from "../src/server/settings.js";
import { bind } from "../src/server/providers.js";

export const NOW = "2026-11-28T03:00:00.000Z";

export const TOKEN = "mock-webhook-token-0123456789";

/** FaRaQueen-like store settings: prefix FQ, Jakarta, IDR, no programme. */
export const testSettings = (over: Partial<StoreSettings> = {}): StoreSettings =>
	deepMerge(structuredClone(DEFAULT_SETTINGS), {
		name: "FaRaQueen",
		siteUrl: "http://localhost:4321",
		orderPrefix: "FQ",
		origin: { name: "FaRaQueen", phone: "+6281200000000", line1: "Jl. Gudang No. 1, Serpong", areaId: "MOCK-15322", postalCode: "15322", country: "ID" },
		shipping: { provider: "mock-shipping", couriers: ["jne", "sicepat", "jnt", "anteraja"] },
		payment: { provider: "mock-payment" },
		...over,
	});

/** Two products, three variants, two categories; stock small enough to test oversell. */
export async function seedCatalog(db: Db) {
	await db.batch([
		db.prepare(`INSERT INTO niaga_categories (id, slug, name, position, created_at, updated_at) VALUES (1, 'cardigan', 'Cardigan', 1, '${NOW}', '${NOW}'), (2, 'inner-hijab', 'Inner Hijab', 2, '${NOW}', '${NOW}')`),
		db.prepare(`INSERT INTO niaga_products (id, slug, name, category_id, status, base_price, compare_at_price, weight_grams, option1_name, option2_name, created_at, updated_at)
			VALUES (1, 'bailey-cardi-rajut', 'Bailey Cardi Rajut', 1, 'active', 36366, 55000, 250, 'Warna', 'Ukuran', '${NOW}', '${NOW}'),
			       (2, 'inner-ciput', 'Inner Ciput Rajut', 2, 'active', 12000, NULL, 80, 'Warna', NULL, '${NOW}', '${NOW}')`),
		db.prepare(`INSERT INTO niaga_variants (id, product_id, sku, option1, option2, price, stock, position, created_at, updated_at) VALUES
			(11, 1, 'BAILEY-HITAM-REG', 'Hitam', 'Reguler', NULL, 3, 1, '${NOW}', '${NOW}'),
			(12, 1, 'BAILEY-HITAM-JUMBO', 'Hitam', 'Jumbo', 39000, 1, 2, '${NOW}', '${NOW}'),
			(21, 2, 'CIPUT-HITAM', 'Hitam', NULL, NULL, 10, 1, '${NOW}', '${NOW}')`),
	]);
}

export function mockPayment(opts: { now?: string } = {}) {
	const provider = new MockPaymentProvider();
	return bind(provider, createFakeRuntime({ credentials: { webhookToken: TOKEN }, now: opts.now ?? NOW, fallback: () => ({ status: 404 }) }));
}

export function mockShipping(opts: { now?: string } = {}) {
	const provider = new MockShippingProvider();
	return bind(provider, createFakeRuntime({ credentials: { webhookToken: TOKEN }, now: opts.now ?? NOW, fallback: () => ({ status: 404 }) }));
}

export const checkoutInput = (over: Record<string, unknown> = {}) => ({
	lines: [{ variantId: 11, qty: 2 }],
	name: "Siti Aminah",
	phone: "0812-3456-7890",
	address: { line1: "Jl. Dago No. 12, RT 01/RW 02", areaId: "MOCK-40132", areaLabel: "Coblong, Bandung, Jawa Barat. 40132", postalCode: "40132" },
	courier: { code: "jne", service: "reg" },
	...over,
});
