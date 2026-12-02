import { describe, expect, it } from "vitest";
import { getProduct, importCatalog, listProducts, type ImportCatalogInput } from "../src/server/catalog.js";
import { combinations, saveOptionAxes, saveProduct, saveVariantEdits, skuFor } from "../src/server/stock.js";
import { createTestDb } from "../src/testing/d1.js";
import { NOW } from "./fixtures.js";

const catalog = (): ImportCatalogInput => ({
	categories: [
		{ slug: "cardigan", name: "Cardigan", translations: { en: { name: "Cardigans" } } },
		{ slug: "inner-hijab", name: "Inner Hijab" },
	],
	products: [
		{
			slug: "bailey-cardi-rajut",
			name: "Bailey Cardi Rajut",
			category: "cardigan",
			status: "active",
			basePrice: 36366,
			compareAtPrice: 55000,
			weightGrams: 250,
			description: "Cardigan rajut premium, bahan tebal.",
			options: [
				{ name: "Warna", values: ["Hitam", "Mocca"] },
				{ name: "Ukuran", values: ["Reguler", "Jumbo"] },
			],
			variants: [
				{ sku: "BAILEY-HITAM-REG", options: ["Hitam", "Reguler"], stock: 3 },
				{ sku: "BAILEY-HITAM-JUMBO", options: ["Hitam", "Jumbo"], price: 39000, stock: 1 },
				{ sku: "BAILEY-MOCCA-REG", options: ["Mocca", "Reguler"], stock: 0 },
			],
			media: [
				{ mediaId: "med_1", url: "/_emdash/api/media/file/bailey-1.webp", alt: "Bailey hitam" },
				{ mediaId: "med_2", url: "/_emdash/api/media/file/bailey-2.webp" },
			],
			external: { source: "shopee", id: "123456", title: "Bailey Cardi Rajut Premium Wanita", sold: 1200, rating: 4.9, ratingCount: 310 },
			sortRank: 1,
			translations: { en: { name: "Bailey Knit Cardigan", description: "Premium knit cardigan." } },
		},
		{
			slug: "inner-ciput",
			name: "Inner Ciput Rajut",
			category: "inner-hijab",
			status: "active",
			basePrice: 12000,
			weightGrams: 80,
			options: [{ name: "Warna", values: ["Hitam"] }],
			variants: [{ sku: "CIPUT-HITAM", options: ["Hitam"], stock: 10 }],
			sortRank: 2,
		},
	],
});

describe("importCatalog", () => {
	it("creates categories, products, options, variants, media and stock movements", async () => {
		const db = await createTestDb();
		const report = await importCatalog(db, catalog(), { actor: "import", now: NOW });
		expect(report.errors).toEqual([]);
		expect(report.categories).toEqual({ created: 2, updated: 0 });
		expect(report.products).toEqual({ created: 2, updated: 0 });
		expect(report.variants.created).toBe(4);
		const moves = db.sqlite.prepare("SELECT sum(delta) AS n FROM niaga_stock_movements WHERE reason = 'import'").get() as { n: number };
		expect(moves.n).toBe(14);
		const values = db.sqlite.prepare("SELECT value FROM niaga_option_values ORDER BY option_id, position").all() as { value: string }[];
		expect(values.map((v) => v.value)).toEqual(["Hitam", "Mocca", "Reguler", "Jumbo", "Hitam"]);
		const card = (await listProducts(db))[0]!;
		expect(card).toMatchObject({ slug: "bailey-cardi-rajut", min_price: 36366, min_compare: 55000, available: 4, image_url: "/_emdash/api/media/file/bailey-1.webp", sold_count: 1200 });
	});

	it("searches names, marketplace titles and options through FTS5", async () => {
		const db = await createTestDb();
		await importCatalog(db, catalog(), { actor: "import", now: NOW });
		expect((await listProducts(db, { q: "cardi" })).map((p) => p.slug)).toEqual(["bailey-cardi-rajut"]);
		expect((await listProducts(db, { q: "premium wanita" })).map((p) => p.slug)).toEqual(["bailey-cardi-rajut"]);
		expect((await listProducts(db, { q: "ciput" })).map((p) => p.slug)).toEqual(["inner-ciput"]);
		expect(await listProducts(db, { q: '"); DROP' })).toEqual([]);
		expect(await listProducts(db, { q: "   " })).toEqual([]);
	});

	it("translates the product page and filters by category", async () => {
		const db = await createTestDb();
		await importCatalog(db, catalog(), { actor: "import", now: NOW });
		expect((await getProduct(db, "bailey-cardi-rajut", { locale: "en-US" }))?.name).toBe("Bailey Knit Cardigan");
		expect((await getProduct(db, "bailey-cardi-rajut", { locale: "id-ID" }))?.name).toBe("Bailey Cardi Rajut");
		expect((await listProducts(db, { categorySlug: "inner-hijab" })).map((p) => p.slug)).toEqual(["inner-ciput"]);
		expect((await listProducts(db, { sort: "discount" })).map((p) => p.slug)).toEqual(["bailey-cardi-rajut"]);
	});

	it("re-imports: matches by marketplace id, keeps stock when asked, hides variants that left the file", async () => {
		const db = await createTestDb();
		await importCatalog(db, catalog(), { actor: "import", now: NOW });
		db.sqlite.exec("UPDATE niaga_variants SET stock = 7, reserved = 2 WHERE sku = 'BAILEY-HITAM-REG'");
		const next = catalog();
		next.products[0]!.slug = "bailey-cardigan";
		next.products[0]!.variants = next.products[0]!.variants.filter((v) => v.sku !== "BAILEY-MOCCA-REG");
		const report = await importCatalog(db, next, { actor: "import", stock: "keep", now: NOW });
		expect(report.products).toEqual({ created: 0, updated: 2 });
		expect(report.variants.hidden).toBe(1);
		const v = db.sqlite.prepare("SELECT stock, reserved FROM niaga_variants WHERE sku = 'BAILEY-HITAM-REG'").get();
		expect(v).toEqual({ stock: 7, reserved: 2 });
		expect(db.sqlite.prepare("SELECT slug FROM niaga_products WHERE external_id = '123456'").get()).toEqual({ slug: "bailey-cardigan" });
		expect(db.sqlite.prepare("SELECT status FROM niaga_variants WHERE sku = 'BAILEY-MOCCA-REG'").get()).toEqual({ status: "hidden" });
	});

	it("never sets stock below what buyers reserved", async () => {
		const db = await createTestDb();
		await importCatalog(db, catalog(), { actor: "import", now: NOW });
		db.sqlite.exec("UPDATE niaga_variants SET reserved = 2 WHERE sku = 'BAILEY-HITAM-REG'");
		const next = catalog();
		next.products[0]!.variants[0]!.stock = 0;
		await importCatalog(db, next, { actor: "import", now: NOW });
		expect(db.sqlite.prepare("SELECT stock, reserved FROM niaga_variants WHERE sku = 'BAILEY-HITAM-REG'").get()).toEqual({ stock: 2, reserved: 2 });
	});

	it("reports bad rows and keeps going", async () => {
		const db = await createTestDb();
		const input = catalog();
		input.products.push({ name: "", basePrice: 1, variants: [{ sku: "X" }] });
		input.products.push({ name: "Dup", basePrice: 1, variants: [{ sku: "CIPUT-HITAM" }] });
		input.products.push({ name: "Bad price", basePrice: -5, variants: [{ sku: "Y" }] });
		const report = await importCatalog(db, input, { actor: "import", now: NOW });
		expect(report.products.created).toBe(2);
		expect(report.errors.map((e) => e.product)).toEqual(["(unnamed)", "Dup", "Bad price"]);
		expect(report.errors[1]!.error).toMatch(/belongs to another product/);
	});
});

describe("variant sheet", () => {
	it("builds the grid from the option axes", () => {
		expect(combinations([{ name: "Warna", values: ["Hitam", "Putih"] }, { name: "Ukuran", values: ["S", "M"] }])).toEqual([
			["Hitam", "S"],
			["Hitam", "M"],
			["Putih", "S"],
			["Putih", "M"],
		]);
		expect(skuFor("Bailey Cardi Rajut", ["Hitam", "Reguler"])).toBe("BAILEY-CARDI-RAJUT-HITAM-REGULER");
	});

	it("adds new combinations, hides removed ones, restores them, and renames values on their variants", async () => {
		const db = await createTestDb();
		await importCatalog(db, catalog(), { actor: "import", now: NOW });
		const pid = (db.sqlite.prepare("SELECT id FROM niaga_products WHERE slug = 'bailey-cardi-rajut'").get() as { id: number }).id;
		const r1 = await saveOptionAxes(db, pid, [{ name: "Warna", values: ["Hitam", "Mocca", "Putih"] }, { name: "Ukuran", values: ["Reguler"] }], { actor: "a@x.id", now: NOW });
		expect(r1.created).toEqual(["BAILEY-CARDI-RAJUT-PUTIH-REGULER"]);
		expect(r1.hidden).toEqual(["BAILEY-HITAM-JUMBO"]);
		const r2 = await saveOptionAxes(db, pid, [{ name: "Warna", values: ["Hitam", "Mocca", "Putih"] }, { name: "Ukuran", values: ["Reguler", "Jumbo"] }], { actor: "a@x.id", now: NOW });
		expect(r2.restored).toEqual(["BAILEY-HITAM-JUMBO"]);
		expect(r2.created).toEqual(["BAILEY-CARDI-RAJUT-MOCCA-JUMBO", "BAILEY-CARDI-RAJUT-PUTIH-JUMBO"]);
		await saveOptionAxes(db, pid, [{ name: "Warna", values: ["Black", "Mocca", "Putih"] }, { name: "Ukuran", values: ["Reguler", "Jumbo"] }], {
			actor: "a@x.id",
			now: NOW,
			renames: [{ axis: 0, from: "Hitam", to: "Black" }],
		});
		expect(db.sqlite.prepare("SELECT option1 FROM niaga_variants WHERE sku = 'BAILEY-HITAM-REG'").get()).toEqual({ option1: "Black" });
		expect((db.sqlite.prepare("SELECT count(*) AS n FROM niaga_variants WHERE product_id = ? AND status = 'active'").get(pid) as { n: number }).n).toBe(6);
	});

	it("saves price, SKU and stock as a delta from what the sheet showed", async () => {
		const db = await createTestDb();
		await importCatalog(db, catalog(), { actor: "import", now: NOW });
		const row = db.sqlite.prepare("SELECT id, product_id FROM niaga_variants WHERE sku = 'BAILEY-HITAM-REG'").get() as { id: number; product_id: number };
		db.sqlite.exec(`UPDATE niaga_variants SET stock = 5 WHERE id = ${row.id}`); // a restock landed after the sheet showed 3
		const res = await saveVariantEdits(db, row.product_id, [{ id: row.id, stock: 6, shownStock: 3, price: 40000, active: true, sku: "BAILEY-BLK-REG" }], { actor: "a@x.id", now: NOW });
		expect(res).toEqual({ saved: 1, errors: [], drifted: ["BAILEY-HITAM-REG"] });
		expect(db.sqlite.prepare("SELECT sku, stock, price FROM niaga_variants WHERE id = ?").get(row.id)).toEqual({ sku: "BAILEY-BLK-REG", stock: 8, price: 40000 });
	});

	it("creates a simple product with one variant", async () => {
		const db = await createTestDb();
		const id = await saveProduct(db, null, { name: "Scrunchie Satin", basePrice: 15000, status: "active" }, { actor: "a@x.id", currency: "IDR", now: NOW });
		expect(db.sqlite.prepare("SELECT sku, stock FROM niaga_variants WHERE product_id = ?").all(id)).toEqual([{ sku: "SCRUNCHIE-SATIN", stock: 0 }]);
		await expect(saveProduct(db, null, { name: "Scrunchie Satin", basePrice: 1 }, { actor: "a", currency: "IDR" })).rejects.toMatchObject({ key: "catalog.slug_taken" });
	});
});
