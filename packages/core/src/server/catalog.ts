/**
 * Catalogue reads for the storefront and the admin, and the generic importer (importCatalog). Ported from FaRaQueen
 * lib/catalog.ts. Product photos live in the EmDash media library; niaga_product_media only orders and labels them.
 */
import { all, changes, first, isConstraint, placeholders, run, stmt, type Db, type DbStatement } from "./db.js";
import { NiagaError } from "./i18n.js";
import { nowIso } from "./time.js";
import { slugify } from "./util.js";

export interface Category {
	id: number;
	slug: string;
	name: string;
	description: string | null;
	parent_id: number | null;
	position: number;
}

export interface ProductCard {
	id: number;
	slug: string;
	name: string;
	base_price: number;
	compare_at_price: number | null;
	currency: string;
	sold_count: number | null;
	rating: number | null;
	rating_count: number | null;
	image_url: string | null;
	image_media_id: string | null;
	min_price: number;
	/** Strike price of the variant that sets min_price, so a card never pairs one variant's price with another's strike. */
	min_compare: number | null;
	available: number;
	category_slug: string | null;
	category_id: number | null;
	colors: number;
}

export interface Product extends ProductCard {
	description: string | null;
	size_info: string | null;
	category_name: string | null;
	option1_name: string | null;
	option2_name: string | null;
	option3_name: string | null;
	weight_grams: number;
	seo_title: string | null;
	seo_description: string | null;
	status: string;
	type: string;
	external_title: string | null;
	updated_at: string;
}

export interface Variant {
	id: number;
	product_id: number;
	sku: string;
	option1: string | null;
	option2: string | null;
	option3: string | null;
	price: number | null;
	compare_at_price: number | null;
	stock: number;
	reserved: number;
	low_stock_threshold: number | null;
	weight_grams: number | null;
	media_id: string | null;
	status: string;
	position: number;
	external_id: string | null;
}

export interface ProductMedia {
	id: number;
	product_id: number;
	media_id: string;
	kind: "image" | "video" | "swatch";
	url: string | null;
	poster_media_id: string | null;
	poster_url: string | null;
	width: number | null;
	height: number | null;
	alt: string | null;
	position: number;
}

const FIRST_IMAGE = (col: "url" | "media_id") =>
	`(SELECT m.${col} FROM niaga_product_media m WHERE m.product_id = p.id AND m.kind = 'image' ORDER BY m.position, m.id LIMIT 1)`;

const CARD_SELECT = `
	SELECT p.id, p.slug, p.name, p.base_price, p.compare_at_price, p.currency, p.sold_count, p.rating, p.rating_count,
		c.slug AS category_slug, p.category_id,
		${FIRST_IMAGE("url")} AS image_url,
		${FIRST_IMAGE("media_id")} AS image_media_id,
		COALESCE((SELECT min(COALESCE(v.price, p.base_price)) FROM niaga_variants v WHERE v.product_id = p.id AND v.status = 'active'), p.base_price) AS min_price,
		COALESCE((SELECT sum(v.stock - v.reserved) FROM niaga_variants v WHERE v.product_id = p.id AND v.status = 'active'), 0) AS available,
		(SELECT count(DISTINCT v.option1) FROM niaga_variants v WHERE v.product_id = p.id AND v.status = 'active') AS colors,
		COALESCE((SELECT COALESCE(v.compare_at_price, p.compare_at_price) FROM niaga_variants v WHERE v.product_id = p.id AND v.status = 'active'
			ORDER BY COALESCE(v.price, p.base_price), COALESCE(v.compare_at_price, p.compare_at_price) LIMIT 1), p.compare_at_price) AS min_compare
	FROM niaga_products p LEFT JOIN niaga_categories c ON c.id = p.category_id`;

export const SORTS = ["bestselling", "newest", "discount", "price_asc", "price_desc"] as const;
export type Sort = (typeof SORTS)[number];
const ORDER: Record<Sort, string> = {
	bestselling: "COALESCE(p.sort_rank, 9999), p.id",
	newest: "p.created_at DESC, p.id DESC",
	price_asc: "min_price, p.id",
	price_desc: "min_price DESC, p.id",
	// Largest real discount first (price over strike price); products without a strike price go last.
	discount: "COALESCE(CAST(min_price AS REAL) / NULLIF(min_compare, 0), 1), COALESCE(p.sort_rank, 9999), p.id",
};

export const listCategories = (db: Db) =>
	all<Category & { product_count: number }>(
		db,
		`SELECT c.*, (SELECT count(*) FROM niaga_products p WHERE p.category_id = c.id AND p.status = 'active') AS product_count
		 FROM niaga_categories c ORDER BY c.position, c.name`,
	);

/** FTS5 query from free text: each word as a prefix term, quoted so punctuation cannot break the syntax. */
export function ftsQuery(q: string): string | null {
	const words = q
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.split(/[^\p{L}\p{N}]+/u)
		.filter((w) => w.length > 0)
		.slice(0, 8);
	return words.length ? words.map((w) => `"${w}"*`).join(" ") : null;
}

export async function listProducts(db: Db, opts: { categoryId?: number; categorySlug?: string; q?: string; limit?: number; offset?: number; sort?: Sort } = {}) {
	const where = ["p.status = 'active'"];
	const params: unknown[] = [];
	if (opts.categoryId) {
		where.push("p.category_id = ?");
		params.push(opts.categoryId);
	}
	if (opts.categorySlug) {
		where.push("c.slug = ?");
		params.push(opts.categorySlug);
	}
	// "Discount" lists only products with a real strike price (min_compare is a result column; SQLite allows it here).
	if (opts.sort === "discount") where.push("min_compare > min_price");
	const fts = opts.q ? ftsQuery(opts.q) : null;
	if (opts.q && !fts) return [];
	if (fts) {
		where.push("p.id IN (SELECT rowid FROM niaga_products_fts WHERE niaga_products_fts MATCH ?)");
		params.push(fts);
	}
	const sort = opts.sort && SORTS.includes(opts.sort) ? opts.sort : "bestselling";
	return all<ProductCard>(
		db,
		`${CARD_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${ORDER[sort]} LIMIT ? OFFSET ?`,
		...params,
		Math.min(opts.limit ?? 60, 200),
		Math.max(0, opts.offset ?? 0),
	);
}

/** One photo per category for round category thumbnails: the best-selling product's first image. */
export const listCategoryThumbs = (db: Db) =>
	all<{ category_id: number; image_url: string | null; image_media_id: string | null }>(
		db,
		`SELECT p.category_id, ${FIRST_IMAGE("url")} AS image_url, ${FIRST_IMAGE("media_id")} AS image_media_id
		 FROM niaga_products p WHERE p.status = 'active' AND p.category_id IS NOT NULL
		   AND p.id = (SELECT p2.id FROM niaga_products p2 WHERE p2.category_id = p.category_id AND p2.status = 'active' ORDER BY COALESCE(p2.sort_rank, 9999), p2.id LIMIT 1)`,
	);

/** A product by slug (storefront: active only, unless `includeDrafts`), optionally translated. */
export async function getProduct(db: Db, slug: string, opts: { locale?: string; includeDrafts?: boolean } = {}): Promise<Product | null> {
	const row = await first<Product>(
		db,
		`SELECT q.*, p.description, p.size_info, p.option1_name, p.option2_name, p.option3_name, p.weight_grams, p.seo_title,
			p.seo_description, p.status, p.type, p.external_title, p.updated_at, c.name AS category_name
		 FROM (${CARD_SELECT} WHERE p.slug = ?) q JOIN niaga_products p ON p.id = q.id LEFT JOIN niaga_categories c ON c.id = p.category_id`,
		slug,
	);
	if (!row || (!opts.includeDrafts && row.status !== "active")) return null;
	if (opts.locale) {
		const tr = await first<{ name: string; description: string | null; seo_title: string | null; seo_description: string | null }>(
			db,
			"SELECT name, description, seo_title, seo_description FROM niaga_product_translations WHERE product_id = ? AND locale IN (?, ?) ORDER BY length(locale) DESC LIMIT 1",
			row.id,
			opts.locale,
			opts.locale.split("-")[0],
		);
		if (tr) Object.assign(row, { name: tr.name, description: tr.description ?? row.description, seo_title: tr.seo_title ?? row.seo_title, seo_description: tr.seo_description ?? row.seo_description });
	}
	return row;
}

export const getProductById = (db: Db, id: number) => first<Product & { slug: string }>(db, "SELECT * FROM niaga_products WHERE id = ?", id);

export async function listProductsBySlug(db: Db, slugs: string[]) {
	if (!slugs.length) return [];
	const rows = await all<ProductCard>(db, `${CARD_SELECT} WHERE p.status = 'active' AND p.slug IN (${placeholders(slugs.length)})`, ...slugs);
	return slugs.map((s) => rows.find((r) => r.slug === s)).filter((r): r is ProductCard => !!r);
}

export const getVariants = (db: Db, productId: number, opts: { includeHidden?: boolean } = {}) =>
	all<Variant>(db, `SELECT * FROM niaga_variants WHERE product_id = ? ${opts.includeHidden ? "" : "AND status = 'active'"} ORDER BY position, id`, productId);

export const getMedia = (db: Db, productId: number) =>
	all<ProductMedia>(db, "SELECT * FROM niaga_product_media WHERE product_id = ? ORDER BY kind = 'video', kind = 'swatch', position, id", productId);

export const getOptions = async (db: Db, productId: number) => {
	const opts = await all<{ id: number; position: number; name: string }>(db, "SELECT id, position, name FROM niaga_options WHERE product_id = ? ORDER BY position", productId);
	const values = await all<{ option_id: number; value: string; position: number; swatch_media_id: string | null }>(
		db,
		`SELECT v.option_id, v.value, v.position, v.swatch_media_id FROM niaga_option_values v JOIN niaga_options o ON o.id = v.option_id
		 WHERE o.product_id = ? ORDER BY v.position, v.id`,
		productId,
	);
	return opts.map((o) => ({ ...o, values: values.filter((v) => v.option_id === o.id) }));
};

export const variantLabel = (v: Pick<Variant, "option1" | "option2"> & { option3?: string | null }) => [v.option1, v.option2, v.option3].filter(Boolean).join(", ");

export const variantPrice = (v: Pick<Variant, "price">, p: Pick<Product, "base_price">) => v.price ?? p.base_price;

/* ---------- Search index ---------- */

/** Re-indexes one product (or every product) in niaga_products_fts; archived and draft products are not searchable. */
export async function reindexProducts(db: Db, productIds?: number[]) {
	const rows = await all<{ id: number; name: string; status: string; description: string | null; external_title: string | null; category: string | null; options: string | null }>(
		db,
		`SELECT p.id, p.name, p.status, p.description, p.external_title, c.name AS category,
			(SELECT group_concat(DISTINCT COALESCE(v.option1, '') || ' ' || COALESCE(v.option2, '')) FROM niaga_variants v WHERE v.product_id = p.id AND v.status = 'active') AS options
		 FROM niaga_products p LEFT JOIN niaga_categories c ON c.id = p.category_id
		 ${productIds ? `WHERE p.id IN (${placeholders(productIds.length)})` : ""}`,
		...(productIds ?? []),
	);
	if (productIds && !productIds.length) return;
	const stmts: DbStatement[] = productIds
		? [stmt(db, `DELETE FROM niaga_products_fts WHERE rowid IN (${placeholders(productIds.length)})`, ...productIds)]
		: [stmt(db, "DELETE FROM niaga_products_fts")];
	for (const r of rows) {
		if (r.status !== "active") continue;
		const description = (r.description ?? "").replace(/[{}"[\]]/g, " ").slice(0, 4000);
		stmts.push(
			stmt(db, "INSERT INTO niaga_products_fts (rowid, name, keywords, description) VALUES (?, ?, ?, ?)", r.id, r.name, [r.external_title, r.category, r.options].filter(Boolean).join(" "), description),
		);
	}
	await db.batch(stmts);
}

/* ---------- Importer ---------- */

export interface ImportOptionInput {
	name: string;
	values: (string | { value: string; swatchMediaId?: string | null })[];
}

export interface ImportVariantInput {
	sku: string;
	/** Option values in axis order: ["Hitam", "Reguler"]. */
	options?: (string | null)[];
	price?: number | null;
	compareAtPrice?: number | null;
	stock?: number;
	status?: "active" | "hidden";
	weightGrams?: number | null;
	mediaId?: string | null;
	externalId?: string | null;
	lowStockThreshold?: number | null;
}

export interface ImportMediaInput {
	mediaId: string;
	url?: string | null;
	kind?: "image" | "video" | "swatch";
	alt?: string | null;
	posterMediaId?: string | null;
	posterUrl?: string | null;
	width?: number | null;
	height?: number | null;
	sourceUrl?: string | null;
}

export interface ImportProductInput {
	slug?: string;
	name: string;
	category?: string | null;
	description?: string | null;
	sizeInfo?: string | null;
	status?: "draft" | "active" | "archived";
	basePrice: number;
	compareAtPrice?: number | null;
	currency?: string;
	weightGrams?: number;
	dimensionsMm?: { length: number; width: number; height: number } | null;
	options?: ImportOptionInput[];
	variants: ImportVariantInput[];
	media?: ImportMediaInput[];
	external?: { source: string; id: string; url?: string | null; title?: string | null; sold?: number | null; rating?: number | null; ratingCount?: number | null } | null;
	sortRank?: number | null;
	seo?: { title?: string | null; description?: string | null } | null;
	translations?: Record<string, { name: string; description?: string | null; seoTitle?: string | null; seoDescription?: string | null }>;
}

export interface ImportCategoryInput {
	slug: string;
	name: string;
	description?: string | null;
	position?: number;
	parent?: string | null;
	translations?: Record<string, { name: string; description?: string | null }>;
}

export interface ImportCatalogInput {
	categories?: ImportCategoryInput[];
	products: ImportProductInput[];
}

export interface ImportCatalogOptions {
	actor: string;
	/** "set": stock in the file is the shelf count (default for a first import). "keep": existing variants keep their stock. */
	stock?: "set" | "keep";
	/** Media rows of a product not in the file are removed (default true). */
	replaceMedia?: boolean;
	now?: string;
	currency?: string;
}

export interface ImportReport {
	categories: { created: number; updated: number };
	products: { created: number; updated: number };
	variants: { created: number; updated: number; hidden: number };
	errors: { product: string; error: string }[];
}

function checkProduct(p: ImportProductInput): string | null {
	if (!p.name?.trim()) return "name is required";
	if (!Number.isInteger(p.basePrice) || p.basePrice < 0) return "basePrice must be a whole number of minor units, 0 or more";
	if (p.options && p.options.length > 3) return "at most 3 option axes";
	if (!Array.isArray(p.variants) || !p.variants.length) return "at least one variant is required";
	const skus = new Set<string>();
	for (const v of p.variants) {
		if (!v.sku?.trim() || !/^[A-Za-z0-9._\-/]{1,64}$/.test(v.sku.trim())) return `invalid sku "${v.sku}"`;
		if (skus.has(v.sku.trim())) return `sku ${v.sku} appears twice`;
		skus.add(v.sku.trim());
		if (v.price != null && (!Number.isInteger(v.price) || v.price < 0)) return `${v.sku}: price must be a whole number`;
		if (v.stock != null && (!Number.isInteger(v.stock) || v.stock < 0)) return `${v.sku}: stock must be 0 or more`;
	}
	return null;
}

/**
 * Generic catalogue import (FaRaQueen's Shopee import mapping stays in the store's repo and calls this). Upserts
 * categories by slug, products by external id or slug, variants by SKU. Each product is one D1 batch. Stock of an
 * existing variant is never set below what buyers have reserved; every stock change is a stock movement.
 */
export async function importCatalog(db: Db, input: ImportCatalogInput, opts: ImportCatalogOptions): Promise<ImportReport> {
	const now = opts.now ?? nowIso();
	const report: ImportReport = { categories: { created: 0, updated: 0 }, products: { created: 0, updated: 0 }, variants: { created: 0, updated: 0, hidden: 0 }, errors: [] };
	const stockMode = opts.stock ?? "set";

	for (const [i, c] of (input.categories ?? []).entries()) {
		const slug = slugify(c.slug || c.name);
		const parent = c.parent ? await first<{ id: number }>(db, "SELECT id FROM niaga_categories WHERE slug = ?", slugify(c.parent)) : null;
		const existing = await first<{ id: number }>(db, "SELECT id FROM niaga_categories WHERE slug = ?", slug);
		await run(
			db,
			`INSERT INTO niaga_categories (slug, name, description, parent_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(slug) DO UPDATE SET name = excluded.name, description = COALESCE(excluded.description, niaga_categories.description),
				parent_id = excluded.parent_id, position = excluded.position, updated_at = excluded.updated_at`,
			slug,
			c.name.trim(),
			c.description ?? null,
			parent?.id ?? null,
			c.position ?? i,
			now,
			now,
		);
		const cat = (await first<{ id: number }>(db, "SELECT id FROM niaga_categories WHERE slug = ?", slug))!;
		for (const [locale, tr] of Object.entries(c.translations ?? {})) {
			await run(
				db,
				`INSERT INTO niaga_category_translations (category_id, locale, name, description) VALUES (?, ?, ?, ?)
				 ON CONFLICT(category_id, locale) DO UPDATE SET name = excluded.name, description = excluded.description`,
				cat.id,
				locale,
				tr.name,
				tr.description ?? null,
			);
		}
		existing ? report.categories.updated++ : report.categories.created++;
	}

	const touched: number[] = [];
	for (const p of input.products) {
		const label = p.slug || p.name || "(unnamed)";
		const problem = checkProduct(p);
		if (problem) {
			report.errors.push({ product: label, error: problem });
			continue;
		}
		try {
			const result = await importProduct(db, p, { ...opts, now, stock: stockMode });
			result.created ? report.products.created++ : report.products.updated++;
			report.variants.created += result.variantsCreated;
			report.variants.updated += result.variantsUpdated;
			report.variants.hidden += result.variantsHidden;
			touched.push(result.id);
		} catch (err) {
			report.errors.push({ product: label, error: isConstraint(err, "UNIQUE") ? `conflict: ${String((err as Error).message).slice(0, 160)}` : String((err as Error).message ?? err).slice(0, 200) });
		}
	}
	for (let i = 0; i < touched.length; i += 50) await reindexProducts(db, touched.slice(i, i + 50));
	return report;
}

async function importProduct(db: Db, p: ImportProductInput, opts: ImportCatalogOptions & { now: string; stock: "set" | "keep" }) {
	const now = opts.now;
	const slug = slugify(p.slug || p.name);
	const category = p.category ? await first<{ id: number }>(db, "SELECT id FROM niaga_categories WHERE slug = ?", slugify(p.category)) : null;
	if (p.category && !category) throw new Error(`unknown category ${p.category}`);
	const byExternal = p.external
		? await first<{ id: number }>(db, "SELECT id FROM niaga_products WHERE external_source = ? AND external_id = ?", p.external.source, p.external.id)
		: null;
	const existing = byExternal ?? (await first<{ id: number }>(db, "SELECT id FROM niaga_products WHERE slug = ?", slug));
	const options = (p.options ?? []).map((o) => ({ name: o.name.trim(), values: o.values.map((v) => (typeof v === "string" ? { value: v, swatchMediaId: null } : { value: v.value, swatchMediaId: v.swatchMediaId ?? null })) }));
	const fields = [
		slug,
		p.name.trim(),
		category?.id ?? null,
		p.description ?? null,
		p.sizeInfo ?? null,
		p.status ?? "draft",
		options.length ? "variable" : "simple",
		p.basePrice,
		p.compareAtPrice ?? null,
		(p.currency ?? opts.currency ?? "IDR").toUpperCase(),
		p.weightGrams ?? 250,
		p.dimensionsMm?.length ?? null,
		p.dimensionsMm?.width ?? null,
		p.dimensionsMm?.height ?? null,
		options[0]?.name ?? null,
		options[1]?.name ?? null,
		options[2]?.name ?? null,
		p.external?.source ?? null,
		p.external?.id ?? null,
		p.external?.url ?? null,
		p.external?.title ?? null,
		p.external?.sold ?? null,
		p.external?.rating ?? null,
		p.external?.ratingCount ?? null,
		p.sortRank ?? null,
		p.seo?.title ?? null,
		p.seo?.description ?? null,
	];
	let productId: number;
	if (existing) {
		productId = existing.id;
		await run(
			db,
			`UPDATE niaga_products SET slug = ?, name = ?, category_id = ?, description = ?, size_info = ?, status = ?, type = ?, base_price = ?,
				compare_at_price = ?, currency = ?, weight_grams = ?, length_mm = ?, width_mm = ?, height_mm = ?, option1_name = ?, option2_name = ?,
				option3_name = ?, external_source = ?, external_id = ?, external_url = ?, external_title = ?, sold_count = ?, rating = ?, rating_count = ?,
				sort_rank = ?, seo_title = ?, seo_description = ?, updated_at = ? WHERE id = ?`,
			...fields,
			now,
			productId,
		);
	} else {
		const row = await first<{ id: number }>(
			db,
			`INSERT INTO niaga_products (slug, name, category_id, description, size_info, status, type, base_price, compare_at_price, currency,
				weight_grams, length_mm, width_mm, height_mm, option1_name, option2_name, option3_name, external_source, external_id, external_url,
				external_title, sold_count, rating, rating_count, sort_rank, seo_title, seo_description, created_at, updated_at)
			 VALUES (${placeholders(29)}) RETURNING id`,
			...fields,
			now,
			now,
		);
		productId = row!.id;
	}

	const stmts: DbStatement[] = [];
	// Option axes and values.
	stmts.push(stmt(db, `DELETE FROM niaga_options WHERE product_id = ? AND position > ?`, productId, options.length));
	for (const [i, o] of options.entries()) {
		stmts.push(
			stmt(db, "INSERT INTO niaga_options (product_id, position, name) VALUES (?, ?, ?) ON CONFLICT(product_id, position) DO UPDATE SET name = excluded.name", productId, i + 1, o.name),
			stmt(
				db,
				`DELETE FROM niaga_option_values WHERE option_id = (SELECT id FROM niaga_options WHERE product_id = ? AND position = ?)
				 ${o.values.length ? `AND value NOT IN (${placeholders(o.values.length)})` : ""}`,
				productId,
				i + 1,
				...o.values.map((v) => v.value),
			),
		);
		for (const [j, v] of o.values.entries()) {
			stmts.push(
				stmt(
					db,
					`INSERT INTO niaga_option_values (option_id, position, value, swatch_media_id)
					 SELECT id, ?, ?, ? FROM niaga_options WHERE product_id = ? AND position = ?
					 ON CONFLICT(option_id, value) DO UPDATE SET position = excluded.position, swatch_media_id = COALESCE(excluded.swatch_media_id, niaga_option_values.swatch_media_id)`,
					j,
					v.value,
					v.swatchMediaId,
					productId,
					i + 1,
				),
			);
		}
	}

	// Variants by SKU.
	const current = new Map((await all<{ id: number; sku: string; stock: number; reserved: number; product_id: number }>(db, "SELECT id, sku, stock, reserved, product_id FROM niaga_variants WHERE product_id = ? OR sku IN (" + placeholders(p.variants.length) + ")", productId, ...p.variants.map((v) => v.sku.trim()))).map((r) => [r.sku, r]));
	let created = 0;
	let updated = 0;
	for (const [i, v] of p.variants.entries()) {
		const sku = v.sku.trim();
		const opt = (k: number) => v.options?.[k] ?? null;
		const row = current.get(sku);
		if (row && row.product_id !== productId) throw new Error(`sku ${sku} belongs to another product`);
		if (row) {
			updated++;
			const wanted = v.stock;
			const setStock = opts.stock === "set" && wanted != null;
			const delta = setStock ? Math.max(wanted, row.reserved) - row.stock : 0;
			stmts.push(
				stmt(
					db,
					`UPDATE niaga_variants SET option1 = ?, option2 = ?, option3 = ?, price = ?, compare_at_price = ?, stock = stock + ?, status = ?, weight_grams = ?,
						media_id = COALESCE(?, media_id), external_id = COALESCE(?, external_id), low_stock_threshold = ?, position = ?, updated_at = ? WHERE id = ?`,
					opt(0),
					opt(1),
					opt(2),
					v.price ?? null,
					v.compareAtPrice ?? null,
					delta,
					v.status ?? "active",
					v.weightGrams ?? null,
					v.mediaId ?? null,
					v.externalId ?? null,
					v.lowStockThreshold ?? null,
					i,
					now,
					row.id,
				),
			);
			if (delta) stmts.push(stmt(db, "INSERT INTO niaga_stock_movements (variant_id, delta, reason, ref, actor, created_at) VALUES (?, ?, 'import', ?, ?, ?)", row.id, delta, slug, opts.actor, now));
		} else {
			created++;
			const stock = v.stock ?? 0;
			stmts.push(
				stmt(
					db,
					`INSERT INTO niaga_variants (product_id, sku, option1, option2, option3, price, compare_at_price, stock, reserved, low_stock_threshold, weight_grams,
						media_id, status, position, external_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
					productId,
					sku,
					opt(0),
					opt(1),
					opt(2),
					v.price ?? null,
					v.compareAtPrice ?? null,
					stock,
					v.lowStockThreshold ?? null,
					v.weightGrams ?? null,
					v.mediaId ?? null,
					v.status ?? "active",
					i,
					v.externalId ?? null,
					now,
					now,
				),
			);
			if (stock) {
				stmts.push(
					stmt(db, "INSERT INTO niaga_stock_movements (variant_id, delta, reason, ref, actor, created_at) SELECT id, ?, 'import', ?, ?, ? FROM niaga_variants WHERE sku = ?", stock, slug, opts.actor, now, sku),
				);
			}
		}
	}
	// Variants of this product missing from the file are hidden, never deleted: order items point at them.
	const keep = p.variants.map((v) => v.sku.trim());
	const hideIndex = stmts.length;
	stmts.push(
		stmt(db, `UPDATE niaga_variants SET status = 'hidden', updated_at = ? WHERE product_id = ? AND status = 'active' AND sku NOT IN (${placeholders(keep.length)})`, now, productId, ...keep),
	);

	// Media references (EmDash media library ids), in file order.
	if (p.media) {
		if (opts.replaceMedia !== false) {
			const ids = p.media.map((m) => m.mediaId);
			stmts.push(stmt(db, `DELETE FROM niaga_product_media WHERE product_id = ? ${ids.length ? `AND media_id NOT IN (${placeholders(ids.length)})` : ""}`, productId, ...ids));
		}
		for (const [i, m] of p.media.entries()) {
			stmts.push(
				stmt(
					db,
					`INSERT INTO niaga_product_media (product_id, media_id, kind, url, poster_media_id, poster_url, width, height, alt, position, source_url, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(product_id, media_id) DO UPDATE SET kind = excluded.kind, url = COALESCE(excluded.url, niaga_product_media.url),
						poster_media_id = excluded.poster_media_id, poster_url = excluded.poster_url, width = excluded.width, height = excluded.height,
						alt = excluded.alt, position = excluded.position, source_url = COALESCE(excluded.source_url, niaga_product_media.source_url)`,
					productId,
					m.mediaId,
					m.kind ?? "image",
					m.url ?? null,
					m.posterMediaId ?? null,
					m.posterUrl ?? null,
					m.width ?? null,
					m.height ?? null,
					m.alt ?? null,
					i,
					m.sourceUrl ?? null,
					now,
				),
			);
		}
	}
	for (const [locale, tr] of Object.entries(p.translations ?? {})) {
		stmts.push(
			stmt(
				db,
				`INSERT INTO niaga_product_translations (product_id, locale, name, description, seo_title, seo_description) VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(product_id, locale) DO UPDATE SET name = excluded.name, description = excluded.description, seo_title = excluded.seo_title,
					seo_description = excluded.seo_description`,
				productId,
				locale,
				tr.name,
				tr.description ?? null,
				tr.seoTitle ?? null,
				tr.seoDescription ?? null,
			),
		);
	}
	const res = await db.batch(stmts);
	return { id: productId, created: !existing, variantsCreated: created, variantsUpdated: updated, variantsHidden: changes(res[hideIndex]) };
}

/** Admin: create or update a category. */
export async function saveCategory(db: Db, input: { id?: number; slug?: string; name: string; description?: string | null; position?: number }, now = nowIso()) {
	const name = input.name?.trim();
	if (!name) throw new NiagaError("invalid", "catalog.category_name_required");
	const slug = slugify(input.slug || name);
	if (input.id) {
		await run(db, "UPDATE niaga_categories SET slug = ?, name = ?, description = ?, position = COALESCE(?, position), updated_at = ? WHERE id = ?", slug, name, input.description ?? null, input.position ?? null, now, input.id);
		return input.id;
	}
	const row = await first<{ id: number }>(
		db,
		"INSERT INTO niaga_categories (slug, name, description, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
		slug,
		name,
		input.description ?? null,
		input.position ?? 0,
		now,
		now,
	);
	return row!.id;
}
