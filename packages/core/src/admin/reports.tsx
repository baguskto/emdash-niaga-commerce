/** Sales for owners and super admins: one period against the one before, day by day, what sold, and the CSVs. */
import { useState, type ReactElement, type ReactNode } from "react";
import { api, downloadFile, Field, Head, Notice, Panel, States, useAction, useLoad, useMoney, useQuery, useSession, useT } from "./ui.js";

interface Totals {
	orders: number;
	revenue: number;
	averageOrder: number;
	items: number;
	buyers: number;
	refunds: number;
	refunded: number;
	unpaidOrders: number;
	unpaidValue: number;
}
interface Share {
	key: string;
	name: string;
	orders: number;
	revenue: number;
	share: number;
}
interface Speed {
	count: number;
	medianHours: number | null;
	within24: number;
}
interface Report {
	range: { key: string; from: string; to: string; label: string; days: number; prev: { label: string }; error?: string };
	cur: Totals;
	prev: Totals;
	days: { day: string; orders: number; revenue: number }[];
	products: { product_id: number; name: string; qty: number; revenue: number }[];
	variants: { variant_id: number; name: string; option_label: string | null; qty: number; revenue: number; left: number | null }[];
	payments: Share[];
	couriers: Share[];
	cities: Share[];
	vouchers: { batch_id: number; name: string; orders: number; discount: number; revenue: number }[];
	buyers: { buyers: number; returning: number; newBuyers: number };
	speed: Speed;
	prevProducts: Record<string, number>;
}

export function ReportsPage(): ReactElement {
	const t = useT();
	const money = useMoney();
	const [q, setQ] = useQuery();
	const range = q.get("range") ?? "30";
	const query = { range, from: q.get("from"), to: q.get("to") };
	const data = useLoad(() => api<Report>("reports", { query }), [q.toString()]);
	const [custom, setCustom] = useState({ from: q.get("from") ?? "", to: q.get("to") ?? "" });
	const dl = useAction();
	return (
		<>
			<Head
				title={t("reports.title")}
				lead={data.data?.range.label}
				actions={
					<>
						<button type="button" className="ng-small" onClick={() => dl.run(() => downloadFile("reports/csv", { ...query, kind: "daily" }))}>
							{t("reports.csv_daily")}
						</button>
						<button type="button" className="ng-small" onClick={() => dl.run(() => downloadFile("reports/csv", { ...query, kind: "orders" }))}>
							{t("reports.csv_orders")}
						</button>
					</>
				}
			/>
			{dl.message && <Notice tone={dl.message.tone}>{dl.message.text}</Notice>}
			<nav className="ng-stages" aria-label={t("reports.range")}>
				{["7", "30", "90", "custom"].map((k) => (
					<button key={k} type="button" className="ng-stage" aria-current={range === k ? "page" : undefined} onClick={() => setQ({ range: k, ...(k === "custom" ? {} : { from: null, to: null }) })}>
						{k === "custom" ? t("reports.custom") : t("reports.days", { n: k })}
					</button>
				))}
			</nav>
			{range === "custom" && (
				<form
					className="ng-form ng-cols"
					style={{ marginBottom: 12 }}
					onSubmit={(e) => {
						e.preventDefault();
						setQ({ range: "custom", from: custom.from, to: custom.to });
					}}
				>
					<Field label={t("orders.from")}>
						<input type="date" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} required />
					</Field>
					<Field label={t("orders.to")}>
						<input type="date" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} required />
					</Field>
					<div className="ng-wide">
						<button type="submit">{t("reports.apply")}</button>
					</div>
				</form>
			)}
			<States state={data} what={t("reports.title")}>
				{(r) => (
					<>
						{r.range.error && <Notice tone="warn">{r.range.error}</Notice>}
						<div className="ng-grid ng-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", marginBottom: 12 }}>
							<Figure label={t("reports.revenue")} value={money(r.cur.revenue)} now={r.cur.revenue} before={r.prev.revenue} vs={r.range.prev.label} />
							<Figure label={t("reports.orders")} value={String(r.cur.orders)} now={r.cur.orders} before={r.prev.orders} vs={r.range.prev.label} />
							<Figure label={t("reports.average")} value={money(r.cur.averageOrder)} now={r.cur.averageOrder} before={r.prev.averageOrder} vs={r.range.prev.label} />
							<Figure label={t("reports.buyers")} value={String(r.cur.buyers)} now={r.cur.buyers} before={r.prev.buyers} vs={r.range.prev.label} />
						</div>
						{r.cur.orders === 0 ? (
							<div className="ng-state">
								<p>{t("reports.empty")}</p>
							</div>
						) : (
							<div className="ng-grid ng-main">
								<div>
									<Panel title={t("reports.daily")}>
										<DayBars days={r.days} />
									</Panel>
									<Panel title={t("reports.top_products")}>
										<Table
											rows={r.products.map((p) => [p.name, String(p.qty), money(p.revenue)])}
											head={[t("nav.products"), t("reports.qty"), t("reports.revenue")]}
										/>
									</Panel>
									<Panel title={t("reports.top_variants")}>
										<Table
											rows={r.variants.map((v) => [`${v.name}${v.option_label ? ` · ${v.option_label}` : ""}`, String(v.qty), v.left == null ? "-" : t("reports.left", { n: v.left })])}
											head={[t("sheet.variant"), t("reports.qty"), t("sheet.stock")]}
										/>
									</Panel>
								</div>
								<div>
									<Panel title={t("reports.buyers")}>
										<p>{t("reports.returning", { returning: r.buyers.returning, new: r.buyers.newBuyers })}</p>
										<p className="ng-muted" style={{ marginTop: 6 }}>
											{r.speed.count ? t("reports.speed", { h: r.speed.medianHours ?? 0, pct: Math.round(r.speed.within24 * 100) }) : t("reports.speed_none")}
										</p>
										{r.cur.refunds > 0 && <p style={{ marginTop: 6 }}>{t("reports.refunds", { n: r.cur.refunds, amount: money(r.cur.refunded) })}</p>}
										{r.cur.unpaidOrders > 0 && (
											<p className="ng-muted" style={{ marginTop: 6 }}>
												{t("reports.unpaid", { n: r.cur.unpaidOrders, value: money(r.cur.unpaidValue) })}
											</p>
										)}
									</Panel>
									<SharePanel title={t("reports.payments")} rows={r.payments} />
									<SharePanel title={t("reports.couriers")} rows={r.couriers} />
									<SharePanel title={t("reports.cities")} rows={r.cities} />
									{r.vouchers.length > 0 && (
										<Panel title={t("reports.vouchers")}>
											<Table rows={r.vouchers.map((v) => [v.name, String(v.orders), money(v.discount)])} head={[t("vouchers.name"), t("reports.orders"), t("order.discount")]} />
										</Panel>
									)}
								</div>
							</div>
						)}
					</>
				)}
			</States>
		</>
	);
}

function Figure({ label, value, now, before, vs }: { label: string; value: string; now: number; before: number; vs: string }) {
	const t = useT();
	const change = before > 0 ? Math.round(((now - before) / before) * 100) : null;
	return (
		<div className="ng-panel" style={{ margin: 0 }}>
			<p className="ng-muted">{label}</p>
			<p className="ng-num" style={{ fontSize: 22, fontWeight: 680, color: "var(--ng-strong)" }}>
				{value}
			</p>
			<p className="ng-muted ng-num" style={{ fontSize: 12 }}>
				{change == null ? (now > 0 ? t("reports.new") : "-") : `${change > 0 ? "+" : ""}${change}%`} {t("reports.vs", { label: vs })}
			</p>
		</div>
	);
}

/** Bars scaled to the best day; each bar has its value in its accessible name and a visible label on wide screens. */
function DayBars({ days }: { days: { day: string; orders: number; revenue: number }[] }) {
	const money = useMoney();
	const { lang } = useSession();
	const max = Math.max(1, ...days.map((d) => d.revenue));
	const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(lang === "id" ? "id-ID" : "en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
	return (
		<ol style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", alignItems: "flex-end", gap: 2, height: 140, overflowX: "auto" }}>
			{days.map((d) => (
				<li key={d.day} title={`${fmt(d.day)}: ${money(d.revenue)}, ${d.orders}`} aria-label={`${fmt(d.day)}: ${money(d.revenue)}, ${d.orders}`} style={{ flex: "1 0 6px", height: "100%", display: "flex", alignItems: "flex-end" }}>
					<span style={{ display: "block", width: "100%", height: `${Math.max(d.revenue ? 3 : 1, (d.revenue / max) * 100)}%`, background: d.revenue ? "var(--ng-brand)" : "var(--ng-line)", borderRadius: "3px 3px 0 0" }} />
				</li>
			))}
		</ol>
	);
}

function SharePanel({ title, rows }: { title: string; rows: Share[] }) {
	const money = useMoney();
	if (!rows.length) return null;
	return (
		<Panel title={title}>
			<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
				{rows.map((s) => (
					<li key={s.key} style={{ display: "grid", gap: 4 }}>
						<span style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
							<span className="ng-ellipsis">{s.name}</span>
							<span className="ng-num ng-muted">
								{Math.round(s.share * 100)}% · {money(s.revenue)}
							</span>
						</span>
						<span aria-hidden="true" style={{ display: "block", height: 6, borderRadius: 3, background: "var(--ng-sunk)" }}>
							<span style={{ display: "block", height: "100%", width: `${Math.round(s.share * 100)}%`, borderRadius: 3, background: "var(--ng-subtle)" }} />
						</span>
					</li>
				))}
			</ul>
		</Panel>
	);
}

export function Table({ head, rows }: { head: ReactNode[]; rows: ReactNode[][] }): ReactElement {
	return (
		<div className="ng-table-wrap">
			<table>
				<thead>
					<tr>
						{head.map((h, i) => (
							<th key={i} className={i ? "ng-r" : undefined} scope="col">
								{h}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((r, i) => (
						<tr key={i}>
							{r.map((c, j) => (
								<td key={j} className={j ? "ng-r ng-num" : "ng-wrap"}>
									{c}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
