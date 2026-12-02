/** Products: the list (with low stock), the Shopee-style variant sheet, photos from the EmDash media library, import. */
import { useEffect, useMemo, useState, type ChangeEvent, type ClipboardEvent } from "react";
import { api, Badge, Field, Head, Notice, pageHref, Panel, States, useAction, useDate, useLoad, useMoney, useQuery, useSession, useT } from "./ui.js";

interface ProductRow {
	id: number;
	slug: string;
	name: string;
	status: string;
	base_price: number;
	currency: string;
	variants: number;
	stock: number;
	reserved: number;
	low: number;
	image_url: string | null;
}

export function ProductsPage() {
	const [q] = useQuery();
	if (q.get("id")) return <ProductSheet id={Number(q.get("id"))} />;
	if (q.get("new")) return <NewProduct />;
	return <ProductList />;
}

function ProductList() {
	const t = useT();
	const money = useMoney();
	const { me } = useSession();
	const [q, setQ] = useQuery();
	const [search, setSearch] = useState(q.get("q") ?? "");
	const data = useLoad(() => api<{ rows: ProductRow[] }>("products", { query: { q: q.get("q"), status: q.get("status"), stock: q.get("stock") } }), [q.toString()]);
	const imp = useAction();
	const canImport = me.role !== "staff";
	const onImport = async (e: ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		await imp.run(
			async () => api<{ products: { created: number; updated: number }; errors: { product: string; error: string }[] }>("import", { body: JSON.parse(await file.text()), query: { stock: "set" } }),
			(r) => `${t("products.import_done", { created: r.products.created, updated: r.products.updated, errors: r.errors.length })}${r.errors.length ? ` ${r.errors.map((x) => `${x.product}: ${x.error}`).join("; ")}` : ""}`,
		);
		data.reload();
	};
	const filtered = Boolean(q.get("q") || q.get("status") || q.get("stock"));
	return (
		<>
			<Head
				title={t("products.title")}
				actions={
					<>
						{canImport && (
							<label className="ng-btn">
								{t("products.import")}
								<input type="file" accept="application/json,.json" onChange={onImport} style={{ position: "absolute", width: 1, height: 1, opacity: 0 }} />
							</label>
						)}
						<a className="ng-btn ng-primary" href={pageHref("/products", { new: 1 })}>
							{t("products.new")}
						</a>
					</>
				}
			/>
			{imp.message && <Notice tone={imp.message.tone}>{imp.message.text}</Notice>}
			<form
				role="search"
				style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}
				onSubmit={(e) => {
					e.preventDefault();
					setQ({ q: search.trim() || null });
				}}
			>
				<input type="search" aria-label={t("products.search")} placeholder={t("products.search")} value={search} onChange={(e) => setSearch(e.target.value)} style={{ flex: "1 1 220px" }} />
				<select aria-label={t("sheet.status")} value={q.get("status") ?? ""} onChange={(e) => setQ({ status: e.target.value || null })} style={{ flex: "0 1 160px" }}>
					<option value="">{t("common.all")}</option>
					{["active", "draft", "archived"].map((s) => (
						<option key={s} value={s}>
							{t(`products.status.${s}` as "products.status.active")}
						</option>
					))}
				</select>
				<label className="ng-check">
					<input type="checkbox" checked={q.get("stock") === "low"} onChange={(e) => setQ({ stock: e.target.checked ? "low" : null })} />
					{t("products.low_only")}
				</label>
			</form>
			<States state={data} what={t("nav.products")} empty={(d) => (d.rows.length ? null : filtered ? t("products.empty_filtered") : t("products.empty"))}>
				{(d) => (
					<ul className="ng-rows" style={{ listStyle: "none", padding: 0, margin: 0 }}>
						{d.rows.map((p) => (
							<li key={p.id} className="ng-row">
								{p.image_url ? <img className="ng-thumb" src={p.image_url} alt="" width={44} height={44} loading="lazy" /> : <span className="ng-thumb" aria-hidden="true" />}
								<div className="ng-row-main">
									<div className="ng-row-top">
										<a href={pageHref("/products", { id: p.id })} style={{ fontWeight: 650 }}>
											{p.name}
										</a>
										<Badge tone={p.status === "active" ? "ok" : "muted"}>{t(`products.status.${p.status}` as "products.status.active")}</Badge>
										{p.low > 0 && <Badge tone="warn">{t("products.low", { n: p.low })}</Badge>}
									</div>
									<span className="ng-muted">
										{t("products.variants", { n: p.variants })} · {t("products.stock", { stock: p.stock, reserved: p.reserved })}
									</span>
								</div>
								<div className="ng-row-side">
									<span className="ng-num">{money(p.base_price, p.currency)}</span>
								</div>
							</li>
						))}
					</ul>
				)}
			</States>
		</>
	);
}

function NewProduct() {
	const t = useT();
	const action = useAction();
	const [f, setF] = useState({ name: "", basePrice: "", weightGrams: "250" });
	return (
		<>
			<Head back={{ href: pageHref("/products"), label: t("sheet.back") }} title={t("products.new")} />
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<Panel>
				<form
					className="ng-form ng-cols"
					onSubmit={async (e) => {
						e.preventDefault();
						const r = await action.run(() => api<{ id: number }>("product/save", { body: { fields: { name: f.name, basePrice: Number(f.basePrice), weightGrams: Number(f.weightGrams), status: "draft" } } }));
						if (r) location.href = pageHref("/products", { id: r.id });
					}}
				>
					<Field label={t("sheet.name")}>
						<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />
					</Field>
					<Field label={t("sheet.base_price")}>
						<input value={f.basePrice} onChange={(e) => setF({ ...f, basePrice: e.target.value })} required inputMode="numeric" pattern="[0-9]+" />
					</Field>
					<Field label={t("sheet.weight")}>
						<input value={f.weightGrams} onChange={(e) => setF({ ...f, weightGrams: e.target.value })} required inputMode="numeric" pattern="[0-9]+" />
					</Field>
					<div className="ng-wide">
						<button type="submit" className="ng-primary" disabled={action.busy}>
							{t("sheet.create")}
						</button>
					</div>
				</form>
			</Panel>
		</>
	);
}

interface Sheet {
	product: Record<string, unknown> & { id: number; name: string; slug: string; status: string; currency: string; base_price: number; weight_grams: number | null };
	variants: { id: number; sku: string; option1: string | null; option2: string | null; price: number | null; stock: number; reserved: number; weight_grams: number | null; status: string }[];
	media: { media_id: string; url: string | null; kind: string; alt: string | null }[];
	axes: { name: string; values: string[] }[];
	movements: { sku: string; delta: number; reason: string; ref: string | null; actor: string | null; created_at: string }[];
	categories: { id: number; name: string }[];
}

interface Row {
	id: number;
	sku: string;
	label: string;
	price: string;
	stock: string;
	shownStock: number;
	reserved: number;
	weight: string;
	active: boolean;
}

const toRows = (s: Sheet): Row[] =>
	s.variants.map((v) => ({
		id: v.id,
		sku: v.sku,
		label: [v.option1, v.option2].filter(Boolean).join(" / ") || "-",
		price: v.price == null ? "" : String(v.price),
		stock: String(v.stock),
		shownStock: v.stock,
		reserved: v.reserved,
		weight: v.weight_grams == null ? "" : String(v.weight_grams),
		active: v.status === "active",
	}));

function ProductSheet({ id }: { id: number }) {
	const t = useT();
	const money = useMoney();
	const date = useDate();
	const data = useLoad(() => api<Sheet>("product", { query: { id } }), [id]);
	return (
		<States state={data} what={t("nav.products")}>
			{(s) => (
				<>
					<Head back={{ href: pageHref("/products"), label: t("sheet.back") }} title={s.product.name} lead={`${s.product.slug} · ${money(s.product.base_price, s.product.currency)}`} />
					<div className="ng-grid ng-main">
						<div>
							<VariantSheet sheet={s} onSaved={data.reload} />
							<AxesEditor sheet={s} onSaved={data.reload} />
						</div>
						<div>
							<ProductFields sheet={s} onSaved={data.reload} />
							<MediaEditor sheet={s} onSaved={data.reload} />
							<Panel title={t("sheet.movements")}>
								{s.movements.length === 0 ? (
									<p className="ng-muted">-</p>
								) : (
									<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
										{s.movements.slice(0, 12).map((m, i) => (
											<li key={i} className="ng-muted">
												<span className="ng-num" style={{ color: "var(--ng-strong)", fontWeight: 600 }}>
													{m.delta > 0 ? `+${m.delta}` : m.delta}
												</span>{" "}
												{m.sku} · {m.reason}
												{m.ref ? ` (${m.ref})` : ""} · {date(m.created_at)}
											</li>
										))}
									</ul>
								)}
							</Panel>
						</div>
					</div>
				</>
			)}
		</States>
	);
}

function VariantSheet({ sheet, onSaved }: { sheet: Sheet; onSaved: () => void }) {
	const t = useT();
	const [rows, setRows] = useState<Row[]>(() => toRows(sheet));
	const [all, setAll] = useState({ price: "", stock: "", weight: "" });
	const [note, setNote] = useState("");
	const action = useAction();
	useEffect(() => setRows(toRows(sheet)), [sheet]);
	const set = (i: number, k: keyof Row, v: string | boolean) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
	/** Pasting a column from a spreadsheet fills this cell and the ones below it. */
	const paste = (i: number, k: "price" | "stock" | "weight") => (e: ClipboardEvent<HTMLInputElement>) => {
		const values = e.clipboardData.getData("text").split(/\r?\n/).map((x) => x.trim().replace(/[^\d]/g, "")).filter((x, j, arr) => x !== "" || j < arr.length - 1);
		if (values.length < 2) return;
		e.preventDefault();
		setRows((rs) => rs.map((r, j) => (j >= i && j - i < values.length ? { ...r, [k]: values[j - i]! } : r)));
	};
	const save = async () => {
		const edits = rows.map((r) => ({
			id: r.id,
			sku: r.sku.trim(),
			stock: Number(r.stock),
			shownStock: r.shownStock,
			price: r.price.trim() === "" ? null : Number(r.price),
			weightGrams: r.weight.trim() === "" ? null : Number(r.weight),
			active: r.active,
		}));
		const res = await action.run(() => api<{ saved: number; errors: { message: string }[]; drifted: string[] }>("product/variants", { body: { productId: sheet.product.id, edits, note } }));
		if (!res) return;
		if (res.errors.length) action.setMessage({ tone: "bad", text: res.errors.map((e) => e.message).join(" ") });
		else if (!res.saved) action.setMessage({ tone: "warn", text: t("sheet.nothing_changed") });
		else {
			action.setMessage({ tone: "ok", text: res.drifted.length ? t("sheet.drifted", { skus: res.drifted.join(", ") }) : t("common.saved") });
			onSaved();
		}
	};
	return (
		<Panel title={t("sheet.variants")}>
			<p className="ng-muted" style={{ marginBottom: 10 }}>
				{t("sheet.variants_help")} {t("sheet.empty_default")}
			</p>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<div className="ng-sheet">
				<div className="ng-sheet-row ng-sheet-all" aria-label={t("sheet.set_all")}>
					<span className="ng-sheet-label">{t("sheet.set_all")}</span>
					<input aria-label={`${t("sheet.set_all")}: ${t("sheet.price")}`} placeholder={t("sheet.price")} inputMode="numeric" value={all.price} onChange={(e) => setAll({ ...all, price: e.target.value })} />
					<input aria-label={`${t("sheet.set_all")}: ${t("sheet.stock")}`} placeholder={t("sheet.stock")} inputMode="numeric" value={all.stock} onChange={(e) => setAll({ ...all, stock: e.target.value })} />
					<input aria-label={`${t("sheet.set_all")}: ${t("sheet.weight")}`} placeholder={t("sheet.weight")} inputMode="numeric" value={all.weight} onChange={(e) => setAll({ ...all, weight: e.target.value })} />
					<button
						type="button"
						className="ng-small"
						onClick={() =>
							setRows((rs) =>
								rs.map((r) => ({
									...r,
									...(all.price !== "" ? { price: all.price } : {}),
									...(all.stock !== "" ? { stock: all.stock } : {}),
									...(all.weight !== "" ? { weight: all.weight } : {}),
								})),
							)
						}
					>
						{t("sheet.apply")}
					</button>
				</div>
				<div className="ng-sheet-row ng-sheet-head" aria-hidden="true">
					<span>{t("sheet.variant")}</span>
					<span>{t("sheet.price")}</span>
					<span>{t("sheet.stock")}</span>
					<span>{t("sheet.weight")}</span>
					<span>{t("sheet.active")}</span>
				</div>
				{rows.map((r, i) => (
					<div key={r.id} className={`ng-sheet-row${r.active ? "" : " ng-off"}`}>
						<span className="ng-sheet-label">
							<span>
								<strong className="ng-wrap">{r.label}</strong>
								{r.reserved > 0 && <span className="ng-muted"> · {t("sheet.held", { n: r.reserved })}</span>}
							</span>
							<input aria-label={`${r.label}: ${t("sheet.sku")}`} value={r.sku} onChange={(e) => set(i, "sku", e.target.value)} className="ng-sku" />
						</span>
						<Field label={t("sheet.price")}>
							<input inputMode="numeric" placeholder={String(sheet.product.base_price)} value={r.price} onChange={(e) => set(i, "price", e.target.value)} onPaste={paste(i, "price")} />
						</Field>
						<Field label={t("sheet.stock")}>
							<input inputMode="numeric" value={r.stock} onChange={(e) => set(i, "stock", e.target.value)} onPaste={paste(i, "stock")} />
						</Field>
						<Field label={t("sheet.weight")}>
							<input inputMode="numeric" placeholder={String(sheet.product.weight_grams ?? "")} value={r.weight} onChange={(e) => set(i, "weight", e.target.value)} onPaste={paste(i, "weight")} />
						</Field>
						<label className="ng-check">
							<input type="checkbox" checked={r.active} onChange={(e) => set(i, "active", e.target.checked)} />
							{t("sheet.active")}
						</label>
					</div>
				))}
			</div>
			<div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
				<input aria-label={t("sheet.note")} placeholder={t("sheet.note")} value={note} onChange={(e) => setNote(e.target.value)} style={{ flex: "1 1 200px" }} />
				<button type="button" className="ng-primary" disabled={action.busy} onClick={save}>
					{action.busy ? t("common.saving") : t("sheet.save_variants")}
				</button>
			</div>
			<style>{SHEET_CSS}</style>
		</Panel>
	);
}

/** The sheet is a stack of cards on a phone and one row per variant from 900 px. */
const SHEET_CSS = `
.ng .ng-sheet{display:grid;gap:8px}
.ng .ng-sheet-row{display:grid;gap:8px;grid-template-columns:1fr 1fr 1fr;align-items:start;padding:10px;border:1px solid var(--ng-hair);border-radius:8px}
.ng .ng-sheet-head{display:none}
.ng .ng-sheet-row .ng-sheet-label{grid-column:1/-1;display:grid;gap:4px}
.ng .ng-sheet-row .ng-check{grid-column:1/-1}
.ng .ng-sheet-all{background:var(--ng-sunk);border-color:transparent}
.ng .ng-sheet-all>button{grid-column:1/-1}
.ng .ng-sheet-row.ng-off{opacity:.7}
.ng .ng-sku{min-height:36px;font-size:13px}
@media(min-width:900px){.ng .ng-sheet-row{grid-template-columns:minmax(0,1.6fr) 1fr 1fr 1fr 110px;align-items:center}
.ng .ng-sheet-head{display:grid;border:0;padding:0 10px;font-size:12px;font-weight:600;color:var(--ng-subtle)}
.ng .ng-sheet-row .ng-sheet-label,.ng .ng-sheet-row .ng-check{grid-column:auto}.ng .ng-sheet-all>button{grid-column:auto}
.ng .ng-sheet-row .ng-field>span{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}}
`;

function AxesEditor({ sheet, onSaved }: { sheet: Sheet; onSaved: () => void }) {
	const t = useT();
	const initial = useMemo(() => [0, 1].map((i) => ({ name: sheet.axes[i]?.name ?? "", values: (sheet.axes[i]?.values ?? []).join(", ") })), [sheet]);
	const [axes, setAxes] = useState(initial);
	const action = useAction();
	useEffect(() => setAxes(initial), [initial]);
	return (
		<Panel title={t("sheet.options")}>
			<p className="ng-muted" style={{ marginBottom: 10 }}>
				{t("sheet.options_help")}
			</p>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<form
				className="ng-form"
				onSubmit={async (e) => {
					e.preventDefault();
					const body = { productId: sheet.product.id, axes: axes.filter((a) => a.name.trim()).map((a) => ({ name: a.name, values: a.values.split(",").map((v) => v.trim()).filter(Boolean) })) };
					if (await action.run(() => api("product/axes", { body }), () => t("common.saved"))) onSaved();
				}}
			>
				{axes.map((a, i) => (
					<div key={i} className="ng-form ng-cols">
						<Field label={`${t("sheet.axis_name")} ${i + 1}`}>
							<input value={a.name} onChange={(e) => setAxes((x) => x.map((y, j) => (j === i ? { ...y, name: e.target.value } : y)))} />
						</Field>
						<Field label={t("sheet.axis_values")}>
							<input value={a.values} onChange={(e) => setAxes((x) => x.map((y, j) => (j === i ? { ...y, values: e.target.value } : y)))} />
						</Field>
					</div>
				))}
				<div>
					<button type="submit" disabled={action.busy}>
						{t("sheet.apply_options")}
					</button>
				</div>
			</form>
		</Panel>
	);
}

function ProductFields({ sheet, onSaved }: { sheet: Sheet; onSaved: () => void }) {
	const t = useT();
	const p = sheet.product;
	const str = (v: unknown) => (v == null ? "" : String(v));
	const [f, setF] = useState(() => ({ name: p.name, slug: p.slug, status: p.status, categoryId: str(p.category_id), basePrice: str(p.base_price), compareAtPrice: str(p.compare_at_price), weightGrams: str(p.weight_grams), description: str(p.description) }));
	const action = useAction();
	const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
	return (
		<Panel title={t("sheet.details")}>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<form
				className="ng-form"
				onSubmit={async (e) => {
					e.preventDefault();
					const fields = {
						name: f.name,
						slug: f.slug,
						status: f.status,
						categoryId: f.categoryId ? Number(f.categoryId) : null,
						basePrice: Number(f.basePrice),
						compareAtPrice: f.compareAtPrice ? Number(f.compareAtPrice) : null,
						weightGrams: Number(f.weightGrams),
						description: f.description || null,
					};
					if (await action.run(() => api("product/save", { body: { id: p.id, fields } }), () => t("common.saved"))) onSaved();
				}}
			>
				<Field label={t("sheet.name")}>
					<input value={f.name} onChange={set("name")} required />
				</Field>
				<Field label={t("sheet.slug")}>
					<input value={f.slug} onChange={set("slug")} required />
				</Field>
				<div className="ng-form ng-cols">
					<Field label={t("sheet.status")}>
						<select value={f.status} onChange={set("status")}>
							{["draft", "active", "archived"].map((s) => (
								<option key={s} value={s}>
									{t(`products.status.${s}` as "products.status.active")}
								</option>
							))}
						</select>
					</Field>
					<Field label={t("sheet.category")}>
						<select value={f.categoryId} onChange={set("categoryId")}>
							<option value="">{t("common.none")}</option>
							{sheet.categories.map((c) => (
								<option key={c.id} value={c.id}>
									{c.name}
								</option>
							))}
						</select>
					</Field>
					<Field label={t("sheet.base_price")}>
						<input value={f.basePrice} onChange={set("basePrice")} inputMode="numeric" required />
					</Field>
					<Field label={t("sheet.compare_at")}>
						<input value={f.compareAtPrice} onChange={set("compareAtPrice")} inputMode="numeric" />
					</Field>
					<Field label={t("sheet.weight")}>
						<input value={f.weightGrams} onChange={set("weightGrams")} inputMode="numeric" required />
					</Field>
				</div>
				<Field label={t("sheet.description")}>
					<textarea value={f.description} onChange={set("description")} />
				</Field>
				<div>
					<button type="submit" disabled={action.busy}>
						{action.busy ? t("common.saving") : t("common.save")}
					</button>
				</div>
			</form>
		</Panel>
	);
}

interface LibraryItem {
	id: string;
	url: string;
	filename: string;
	mimeType: string;
	width?: number;
	height?: number;
	alt?: string;
}

function MediaEditor({ sheet, onSaved }: { sheet: Sheet; onSaved: () => void }) {
	const t = useT();
	const action = useAction();
	const [picking, setPicking] = useState(false);
	const [library, setLibrary] = useState<LibraryItem[] | null>(null);
	const current = sheet.media.map((m) => ({ mediaId: m.media_id, url: m.url, kind: m.kind, alt: m.alt }));
	const saveList = async (list: typeof current) => {
		if (await action.run(() => api("product/media", { body: { productId: sheet.product.id, media: list } }))) onSaved();
	};
	const openLibrary = async () => {
		setPicking(true);
		const r = await action.run(async () => {
			const res = await fetch("/_emdash/api/media?limit=60", { credentials: "same-origin", headers: { "X-EmDash-Request": "1" } });
			const json = (await res.json()) as { data?: LibraryItem[] | { items?: LibraryItem[] } };
			const items = Array.isArray(json.data) ? json.data : (json.data?.items ?? []);
			return items.filter((i) => i.mimeType?.startsWith("image/") || i.mimeType?.startsWith("video/"));
		});
		setLibrary(r ?? []);
	};
	return (
		<Panel title={t("sheet.media")} actions={<button type="button" className="ng-small" onClick={openLibrary}>{t("sheet.add_media")}</button>}>
			<p className="ng-muted" style={{ marginBottom: 10 }}>
				{t("sheet.media_help")}
			</p>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			{current.length === 0 ? (
				<p className="ng-muted">{t("sheet.no_media")}</p>
			) : (
				<ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 8 }}>
					{current.map((m, i) => (
						<li key={m.mediaId} style={{ display: "flex", gap: 8, alignItems: "center" }}>
							{m.url ? <img className="ng-thumb" src={m.url} alt={m.alt ?? ""} width={44} height={44} loading="lazy" /> : <span className="ng-thumb" />}
							<span className="ng-ellipsis ng-muted" style={{ flex: 1 }}>
								{m.kind} · {m.mediaId}
							</span>
							{i > 0 && (
								<button type="button" className="ng-small ng-ghost" aria-label={t("sheet.move_up")} onClick={() => saveList([...current.slice(0, i - 1), m, current[i - 1]!, ...current.slice(i + 1)])}>
									↑
								</button>
							)}
							<button type="button" className="ng-small ng-ghost" onClick={() => saveList(current.filter((x) => x.mediaId !== m.mediaId))}>
								{t("sheet.remove")}
							</button>
						</li>
					))}
				</ul>
			)}
			{picking && (
				<dialog
					open
					ref={(el) => {
						if (el && !el.open) el.showModal();
					}}
					onCancel={() => setPicking(false)}
					aria-label={t("sheet.add_media")}
				>
					<h2 style={{ marginBottom: 10 }}>{t("sheet.add_media")}</h2>
					{!library ? (
						<p role="status">{t("state.loading", { what: t("sheet.media") })}</p>
					) : library.length === 0 ? (
						<p>{t("sheet.library_empty")}</p>
					) : (
						<ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(88px, 1fr))", gap: 8, maxHeight: "60vh", overflow: "auto" }}>
							{library.map((m) => (
								<li key={m.id}>
									<button
										type="button"
										style={{ padding: 0, width: "100%", height: 88, overflow: "hidden" }}
										aria-label={m.alt || m.filename}
										disabled={current.some((c) => c.mediaId === m.id)}
										onClick={async () => {
											setPicking(false);
											await saveList([...current, { mediaId: m.id, url: m.url, kind: m.mimeType.startsWith("video/") ? "video" : "image", alt: m.alt ?? null }]);
										}}
									>
										<img src={m.url} alt="" width={88} height={88} loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
									</button>
								</li>
							))}
						</ul>
					)}
					<div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10 }}>
						<button type="button" onClick={() => setPicking(false)}>
							{t("common.close")}
						</button>
					</div>
				</dialog>
			)}
		</Panel>
	);
}
