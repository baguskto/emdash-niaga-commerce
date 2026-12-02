/**
 * The variant sheet (Shopee-style): one admin page per product with its option axes, the generated variant grid and
 * price, stock, SKU, weight and active per row. Ported from FaRaQueen lib/stock.ts (audit H3: delta saves).
 */
import { all, audit, first, isConstraint, placeholders, stmt, type Db, type DbStatement } from "./db.js";
import { NiagaError, type MessageKey, type Params } from "./i18n.js";
import { reindexProducts } from "./catalog.js";
import { nowIso } from "./time.js";
import { slugify } from "./util.js";

/** One row of the sheet as saved: what the admin typed, and the stock the page showed when it was opened. */
export interface VariantEdit {
	id: number;
	stock: number;
	shownStock: number | null;
	price: number | null;
	active: boolean;
	compareAtPrice?: number | null;
	weightGrams?: number | null;
	sku?: string;
	mediaId?: string | null;
}

export interface RowProblem {
	sku: string;
	key: MessageKey;
	params?: Params;
}

export interface VariantEditResult {
	saved: number;
	errors: RowProblem[];
	/** SKUs whose stock moved while the sheet was open; the save kept those moves. */
	drifted: string[];
}

/**
 * Saves the sheet. Stock is applied as the difference between what the admin typed and what the page showed, so a sale,
 * a restock or another admin's save that landed while the sheet was open is kept, not overwritten: the admin counts 6
 * on the shelf while the page said 10 -> 4 units fewer, whatever the stock is now. All rows go in one batch;
 * CHECK (reserved <= stock) still refuses a race with a new reservation, and nothing is half-written.
 */
export async function saveVariantEdits(db: Db, productId: number, edits: VariantEdit[], opts: { actor: string; note?: string; now?: string }): Promise<VariantEditResult> {
	const now = opts.now ?? nowIso();
	const rows = await all<{ id: number; sku: string; stock: number; reserved: number; price: number | null; compare_at_price: number | null; weight_grams: number | null; status: string; media_id: string | null }>(
		db,
		"SELECT id, sku, stock, reserved, price, compare_at_price, weight_grams, status, media_id FROM niaga_variants WHERE product_id = ?",
		productId,
	);
	const byId = new Map(rows.map((r) => [r.id, r]));
	const stmts: DbStatement[] = [];
	const errors: RowProblem[] = [];
	const drifted: string[] = [];
	const changes: { sku: string; stock: number; delta: number; price: number | null; status: string }[] = [];
	for (const e of edits) {
		const v = byId.get(e.id);
		if (!v) continue; // not a variant of this product
		const err = (key: MessageKey, params?: Params) => errors.push({ sku: v.sku, key, params });
		if (e.shownStock == null || !Number.isInteger(e.shownStock)) {
			err("stock.stale_page");
			continue;
		}
		if (!Number.isInteger(e.stock) || e.stock < 0) {
			err("stock.invalid_stock");
			continue;
		}
		if (e.price !== null && (!Number.isInteger(e.price) || e.price <= 0)) {
			err("stock.invalid_price");
			continue;
		}
		const sku = e.sku?.trim() || v.sku;
		if (!/^[A-Za-z0-9._\-/]{1,64}$/.test(sku)) {
			err("stock.invalid_sku");
			continue;
		}
		const delta = e.stock - e.shownStock;
		if (delta !== 0 && v.stock + delta < v.reserved) {
			err("stock.below_reserved", { reserved: v.reserved, stock: v.stock });
			continue;
		}
		const status = e.active ? "active" : "hidden";
		const compare = e.compareAtPrice === undefined ? v.compare_at_price : e.compareAtPrice;
		const weight = e.weightGrams === undefined ? v.weight_grams : e.weightGrams;
		const media = e.mediaId === undefined ? v.media_id : e.mediaId;
		if (delta === 0 && e.price === v.price && status === v.status && sku === v.sku && compare === v.compare_at_price && weight === v.weight_grams && media === v.media_id) continue;
		if (delta !== 0 && v.stock !== e.shownStock) drifted.push(v.sku);
		changes.push({ sku, stock: v.stock + delta, delta, price: e.price, status });
		stmts.push(
			stmt(
				db,
				"UPDATE niaga_variants SET stock = stock + ?, price = ?, status = ?, sku = ?, compare_at_price = ?, weight_grams = ?, media_id = ?, updated_at = ? WHERE id = ? AND product_id = ?",
				delta,
				e.price,
				status,
				sku,
				compare,
				weight,
				media,
				now,
				v.id,
				productId,
			),
		);
		if (delta !== 0) {
			stmts.push(stmt(db, "INSERT INTO niaga_stock_movements (variant_id, delta, reason, ref, actor, created_at) VALUES (?, ?, 'admin_edit', ?, ?, ?)", v.id, delta, opts.note ?? "", opts.actor, now));
		}
	}
	if (errors.length) return { saved: 0, errors, drifted: [] };
	if (!stmts.length) return { saved: 0, errors, drifted };
	stmts.push(stmt(db, "UPDATE niaga_products SET updated_at = ? WHERE id = ?", now, productId));
	try {
		await db.batch(stmts);
	} catch (err) {
		if (isConstraint(err, "CHECK")) return { saved: 0, errors: [{ sku: "", key: "stock.changed_meanwhile" }], drifted: [] };
		if (isConstraint(err, "UNIQUE")) return { saved: 0, errors: [{ sku: "", key: "stock.sku_taken" }], drifted: [] };
		throw err;
	}
	await audit(db, opts.actor, "variants.update", "product", productId, { changes, note: opts.note || undefined }, now);
	return { saved: changes.length, errors, drifted };
}

/** The axes of a product as the sheet edits them: up to 3 axes (2 in the v1 UI), values in display order. */
export interface OptionAxis {
	name: string;
	values: string[];
}

/** Every combination of the axes, in grid order: [["Hitam","S"],["Hitam","M"],["Putih","S"],...]. */
export function combinations(axes: OptionAxis[]): string[][] {
	return axes.reduce<string[][]>((acc, axis) => acc.flatMap((prefix) => axis.values.map((v) => [...prefix, v])), [[]]);
}

/** SKU for a new grid row: product slug plus the values, upper case ("BAILEY-HITAM-REG"). */
export function skuFor(slug: string, values: string[]): string {
	const part = (s: string, n: number) => slugify(s).toUpperCase().slice(0, n).replace(/-+$/, "");
	return [part(slug, 20), ...values.map((v) => part(v, 16))].filter(Boolean).join("-").slice(0, 64);
}

export interface AxisSaveResult {
	created: string[];
	hidden: string[];
	restored: string[];
}

/**
 * Saves the option axes and brings the variant grid in line: a new combination becomes a variant (stock 0, product
 * price), a combination that is gone is hidden (never deleted: orders point at it), a combination that comes back is
 * shown again. Renaming a value renames it on its variants.
 */
export async function saveOptionAxes(
	db: Db,
	productId: number,
	axes: OptionAxis[],
	opts: { actor: string; now?: string; renames?: { axis: number; from: string; to: string }[] },
): Promise<AxisSaveResult> {
	const now = opts.now ?? nowIso();
	const product = await first<{ slug: string }>(db, "SELECT slug FROM niaga_products WHERE id = ?", productId);
	if (!product) throw new NiagaError("not_found", "catalog.product_not_found", {}, undefined, 404);
	const clean = axes
		.map((a) => ({ name: a.name.trim(), values: [...new Set(a.values.map((v) => v.trim()).filter(Boolean))] }))
		.filter((a) => a.name && a.values.length);
	if (clean.length > 3) throw new NiagaError("invalid", "stock.too_many_axes");
	if (clean.some((a) => a.values.length > 60)) throw new NiagaError("invalid", "stock.too_many_values");
	if (combinations(clean).length > 400) throw new NiagaError("invalid", "stock.too_many_variants");

	const stmts: DbStatement[] = [];
	for (const r of opts.renames ?? []) {
		const col = `option${r.axis + 1}`;
		if (!/^option[123]$/.test(col) || !r.from.trim() || !r.to.trim()) continue;
		stmts.push(stmt(db, `UPDATE niaga_variants SET ${col} = ?, updated_at = ? WHERE product_id = ? AND ${col} = ?`, r.to.trim(), now, productId, r.from.trim()));
	}
	stmts.push(
		stmt(
			db,
			"UPDATE niaga_products SET option1_name = ?, option2_name = ?, option3_name = ?, type = ?, updated_at = ? WHERE id = ?",
			clean[0]?.name ?? null,
			clean[1]?.name ?? null,
			clean[2]?.name ?? null,
			clean.length ? "variable" : "simple",
			now,
			productId,
		),
		stmt(db, "DELETE FROM niaga_options WHERE product_id = ? AND position > ?", productId, clean.length),
	);
	for (const [i, a] of clean.entries()) {
		stmts.push(
			stmt(db, "INSERT INTO niaga_options (product_id, position, name) VALUES (?, ?, ?) ON CONFLICT(product_id, position) DO UPDATE SET name = excluded.name", productId, i + 1, a.name),
			stmt(
				db,
				`DELETE FROM niaga_option_values WHERE option_id = (SELECT id FROM niaga_options WHERE product_id = ? AND position = ?) AND value NOT IN (${placeholders(a.values.length)})`,
				productId,
				i + 1,
				...a.values,
			),
			...a.values.map((v, j) =>
				stmt(
					db,
					`INSERT INTO niaga_option_values (option_id, position, value) SELECT id, ?, ? FROM niaga_options WHERE product_id = ? AND position = ?
					 ON CONFLICT(option_id, value) DO UPDATE SET position = excluded.position`,
					j,
					v,
					productId,
					i + 1,
				),
			),
		);
	}
	await db.batch(stmts);

	const variants = await all<{ id: number; sku: string; option1: string | null; option2: string | null; option3: string | null; status: string }>(
		db,
		"SELECT id, sku, option1, option2, option3, status FROM niaga_variants WHERE product_id = ?",
		productId,
	);
	const keyOf = (vals: (string | null)[]) => vals.slice(0, Math.max(clean.length, 1)).map((v) => v ?? "").join("\u0000");
	const wanted = clean.length ? combinations(clean) : [[]];
	const wantedKeys = new Map(wanted.map((vals, i) => [keyOf(vals), { vals, position: i }]));
	const existing = new Map(variants.map((v) => [keyOf([v.option1, v.option2, v.option3]), v]));
	const result: AxisSaveResult = { created: [], hidden: [], restored: [] };
	const sync: DbStatement[] = [];
	const taken = new Set(variants.map((v) => v.sku));
	for (const [key, w] of wantedKeys) {
		const v = existing.get(key);
		if (v) {
			sync.push(stmt(db, "UPDATE niaga_variants SET position = ?, updated_at = ? WHERE id = ?", w.position, now, v.id));
			if (v.status !== "active" && clean.length) {
				result.restored.push(v.sku);
				sync.push(stmt(db, "UPDATE niaga_variants SET status = 'active', updated_at = ? WHERE id = ?", now, v.id));
			}
			continue;
		}
		let sku = skuFor(product.slug, w.vals);
		for (let n = 2; taken.has(sku) || (await first(db, "SELECT 1 FROM niaga_variants WHERE sku = ?", sku)); n++) sku = `${skuFor(product.slug, w.vals).slice(0, 60)}-${n}`;
		taken.add(sku);
		result.created.push(sku);
		sync.push(
			stmt(
				db,
				`INSERT INTO niaga_variants (product_id, sku, option1, option2, option3, stock, reserved, status, position, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, 0, 0, 'active', ?, ?, ?)`,
				productId,
				sku,
				w.vals[0] ?? null,
				w.vals[1] ?? null,
				w.vals[2] ?? null,
				w.position,
				now,
				now,
			),
		);
	}
	for (const [key, v] of existing) {
		if (wantedKeys.has(key) || v.status === "hidden") continue;
		result.hidden.push(v.sku);
		sync.push(stmt(db, "UPDATE niaga_variants SET status = 'hidden', updated_at = ? WHERE id = ?", now, v.id));
	}
	if (sync.length) await db.batch(sync);
	await audit(db, opts.actor, "variants.axes", "product", productId, { axes: clean, ...result }, now);
	await reindexProducts(db, [productId]);
	return result;
}

export interface ProductFields {
	name?: string;
	slug?: string;
	status?: "draft" | "active" | "archived";
	categoryId?: number | null;
	description?: string | null;
	sizeInfo?: string | null;
	basePrice?: number;
	compareAtPrice?: number | null;
	weightGrams?: number;
	seoTitle?: string | null;
	seoDescription?: string | null;
	sortRank?: number | null;
}

/** Creates a product (simple, one variant) or updates its fields. */
export async function saveProduct(db: Db, id: number | null, f: ProductFields, opts: { actor: string; currency: string; now?: string }): Promise<number> {
	const now = opts.now ?? nowIso();
	if (f.basePrice !== undefined && (!Number.isInteger(f.basePrice) || f.basePrice < 0)) throw new NiagaError("invalid", "stock.invalid_price");
	if (f.weightGrams !== undefined && (!Number.isInteger(f.weightGrams) || f.weightGrams < 0)) throw new NiagaError("invalid", "catalog.invalid_weight");
	if (f.status && !["draft", "active", "archived"].includes(f.status)) throw new NiagaError("invalid", "catalog.invalid_status");
	if (!id) {
		const name = f.name?.trim();
		if (!name) throw new NiagaError("invalid", "catalog.name_required");
		const slug = slugify(f.slug || name);
		if (await first(db, "SELECT 1 FROM niaga_products WHERE slug = ?", slug)) throw new NiagaError("invalid", "catalog.slug_taken", { slug });
		const row = await first<{ id: number }>(
			db,
			`INSERT INTO niaga_products (slug, name, category_id, description, size_info, status, type, base_price, compare_at_price, currency, weight_grams,
				seo_title, seo_description, sort_rank, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'simple', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
			slug,
			name,
			f.categoryId ?? null,
			f.description ?? null,
			f.sizeInfo ?? null,
			f.status ?? "draft",
			f.basePrice ?? 0,
			f.compareAtPrice ?? null,
			opts.currency,
			f.weightGrams ?? 250,
			f.seoTitle ?? null,
			f.seoDescription ?? null,
			f.sortRank ?? null,
			now,
			now,
		);
		const pid = row!.id;
		await stmt(db, "INSERT INTO niaga_variants (product_id, sku, stock, reserved, status, position, created_at, updated_at) VALUES (?, ?, 0, 0, 'active', 0, ?, ?)", pid, skuFor(slug, []), now, now).run();
		await audit(db, opts.actor, "product.create", "product", pid, { slug }, now);
		await reindexProducts(db, [pid]);
		return pid;
	}
	const cur = await first<{ id: number }>(db, "SELECT id FROM niaga_products WHERE id = ?", id);
	if (!cur) throw new NiagaError("not_found", "catalog.product_not_found", {}, undefined, 404);
	const sets: string[] = [];
	const params: unknown[] = [];
	const put = (col: string, v: unknown) => {
		sets.push(`${col} = ?`);
		params.push(v);
	};
	if (f.name !== undefined) {
		if (!f.name.trim()) throw new NiagaError("invalid", "catalog.name_required");
		put("name", f.name.trim());
	}
	if (f.slug !== undefined) {
		const slug = slugify(f.slug);
		if (!slug) throw new NiagaError("invalid", "catalog.name_required");
		if (await first(db, "SELECT 1 FROM niaga_products WHERE slug = ? AND id != ?", slug, id)) throw new NiagaError("invalid", "catalog.slug_taken", { slug });
		put("slug", slug);
	}
	if (f.status !== undefined) put("status", f.status);
	if (f.categoryId !== undefined) put("category_id", f.categoryId);
	if (f.description !== undefined) put("description", f.description);
	if (f.sizeInfo !== undefined) put("size_info", f.sizeInfo);
	if (f.basePrice !== undefined) put("base_price", f.basePrice);
	if (f.compareAtPrice !== undefined) put("compare_at_price", f.compareAtPrice);
	if (f.weightGrams !== undefined) put("weight_grams", f.weightGrams);
	if (f.seoTitle !== undefined) put("seo_title", f.seoTitle);
	if (f.seoDescription !== undefined) put("seo_description", f.seoDescription);
	if (f.sortRank !== undefined) put("sort_rank", f.sortRank);
	if (!sets.length) return id;
	put("updated_at", now);
	await stmt(db, `UPDATE niaga_products SET ${sets.join(", ")} WHERE id = ?`, ...params, id).run();
	await audit(db, opts.actor, "product.update", "product", id, f, now);
	await reindexProducts(db, [id]);
	return id;
}

/** Attaches EmDash media library items to a product, in the given order (replaces the list). */
export async function setProductMedia(
	db: Db,
	productId: number,
	media: { mediaId: string; url?: string | null; kind?: "image" | "video" | "swatch"; alt?: string | null; width?: number | null; height?: number | null }[],
	opts: { actor: string; now?: string },
) {
	const now = opts.now ?? nowIso();
	const ids = media.map((m) => m.mediaId);
	await db.batch([
		stmt(db, `DELETE FROM niaga_product_media WHERE product_id = ? ${ids.length ? `AND media_id NOT IN (${placeholders(ids.length)})` : ""}`, productId, ...ids),
		...media.map((m, i) =>
			stmt(
				db,
				`INSERT INTO niaga_product_media (product_id, media_id, kind, url, width, height, alt, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(product_id, media_id) DO UPDATE SET kind = excluded.kind, url = COALESCE(excluded.url, niaga_product_media.url),
					width = COALESCE(excluded.width, niaga_product_media.width), height = COALESCE(excluded.height, niaga_product_media.height),
					alt = excluded.alt, position = excluded.position`,
				productId,
				m.mediaId,
				m.kind ?? "image",
				m.url ?? null,
				m.width ?? null,
				m.height ?? null,
				m.alt ?? null,
				i,
				now,
			),
		),
		stmt(db, "UPDATE niaga_products SET updated_at = ? WHERE id = ?", now, productId),
	]);
	await audit(db, opts.actor, "product.media", "product", productId, { media: ids }, now);
}

/** The sheet's data for one product: product, axes, every variant (hidden too), media, and the stock movements. */
export async function productSheet(db: Db, productId: number) {
	const product = await first<Record<string, unknown> & { id: number; slug: string }>(db, "SELECT * FROM niaga_products WHERE id = ?", productId);
	if (!product) return null;
	const [variants, media, options, movements, categories] = await Promise.all([
		all(db, "SELECT * FROM niaga_variants WHERE product_id = ? ORDER BY position, id", productId),
		all(db, "SELECT * FROM niaga_product_media WHERE product_id = ? ORDER BY position, id", productId),
		all<{ id: number; position: number; name: string }>(db, "SELECT id, position, name FROM niaga_options WHERE product_id = ? ORDER BY position", productId),
		all(
			db,
			`SELECT m.*, v.sku FROM niaga_stock_movements m JOIN niaga_variants v ON v.id = m.variant_id WHERE v.product_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 50`,
			productId,
		),
		all(db, "SELECT id, slug, name FROM niaga_categories ORDER BY position, name"),
	]);
	const values = await all<{ option_id: number; value: string; position: number }>(
		db,
		"SELECT v.option_id, v.value, v.position FROM niaga_option_values v JOIN niaga_options o ON o.id = v.option_id WHERE o.product_id = ? ORDER BY v.position, v.id",
		productId,
	);
	return { product, variants, media, axes: options.map((o) => ({ name: o.name, values: values.filter((v) => v.option_id === o.id).map((v) => v.value) })), movements, categories };
}

/** Admin product list: one row per product with stock totals, low-stock count and the first image. */
export async function adminProducts(db: Db, opts: { q?: string; status?: string; lowStock?: boolean; threshold: number; limit?: number }) {
	const where: string[] = [];
	const params: unknown[] = [];
	if (opts.status && ["draft", "active", "archived"].includes(opts.status)) {
		where.push("p.status = ?");
		params.push(opts.status);
	}
	if (opts.q?.trim()) {
		const like = `%${opts.q.trim()}%`;
		where.push("(p.name LIKE ? OR p.slug LIKE ? OR EXISTS (SELECT 1 FROM niaga_variants v WHERE v.product_id = p.id AND v.sku LIKE ?))");
		params.push(like, like, like);
	}
	const low = `(SELECT count(*) FROM niaga_variants v WHERE v.product_id = p.id AND v.status = 'active' AND v.stock - v.reserved <= COALESCE(v.low_stock_threshold, ?))`;
	if (opts.lowStock) {
		where.push(`p.status = 'active' AND ${low} > 0`);
		params.push(opts.threshold);
	}
	return all<{ id: number; slug: string; name: string; status: string; base_price: number; currency: string; variants: number; stock: number; reserved: number; low: number; image_url: string | null; updated_at: string }>(
		db,
		`SELECT p.id, p.slug, p.name, p.status, p.base_price, p.currency, p.updated_at,
			(SELECT count(*) FROM niaga_variants v WHERE v.product_id = p.id AND v.status = 'active') AS variants,
			COALESCE((SELECT sum(v.stock) FROM niaga_variants v WHERE v.product_id = p.id AND v.status = 'active'), 0) AS stock,
			COALESCE((SELECT sum(v.reserved) FROM niaga_variants v WHERE v.product_id = p.id), 0) AS reserved,
			${low} AS low,
			(SELECT m.url FROM niaga_product_media m WHERE m.product_id = p.id AND m.kind = 'image' ORDER BY m.position LIMIT 1) AS image_url
		 FROM niaga_products p ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
		 ORDER BY p.status = 'archived', COALESCE(p.sort_rank, 9999), p.name LIMIT ?`,
		opts.threshold,
		...params,
		Math.min(opts.limit ?? 500, 1000),
	);
}
