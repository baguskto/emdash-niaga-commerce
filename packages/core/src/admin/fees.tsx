/**
 * Operator fees (super admins, only when the fee module is on): what the period billed, every transaction with its
 * frozen rates, statements (issue, mark sent or paid, void, PDF and CSV) and the rate versions.
 */
import { useState, type ReactElement } from "react";
import { Table } from "./reports.js";
import { api, Badge, downloadFile, Field, Head, Notice, Panel, States, useAction, useDate, useLabel, useLoad, useMoney, useQuery, useT, type Tone } from "./ui.js";

const METHODS = ["qris", "va", "ewallet", "card", "other"] as const;

interface Summary {
	orders: number;
	refunds: number;
	collected: number;
	refunded: number;
	feeBase: number;
	gatewayFee: number;
	gatewayEstimateCount: number;
	operatorFee: number;
	vat: number;
	feeBilled: number;
	shippingGap: number;
	net: number;
	transferToBrand: { deduct: number; separate: number };
}
interface Line {
	key: string;
	kind: "sale" | "refund";
	code: string;
	at: string;
	method: string;
	status: string;
	collected: number;
	gatewayFee: number;
	gatewayActual: boolean;
	operatorFee: number;
	vat: number;
	feeBilled: number;
	net: number;
}
interface Statement {
	id: number;
	number: string;
	period_from: string;
	period_to: string;
	status: "draft" | "sent" | "paid" | "void";
	issued_at: string;
	fee_billed: number;
	net: number;
	lines_count: number;
	void_reason: string | null;
	currency: string;
}
interface Rate {
	id: number;
	effectiveFrom: string;
	operatorPct: number;
	vatEnabled: boolean;
	vatPct: number;
	gatewayBearer: "brand" | "operator";
	gateway: Record<(typeof METHODS)[number], { pct: number; flat: number }>;
}
interface FeesData {
	period: { key: string; from: string; to: string; label: string; error?: string };
	summary: Summary;
	page: { rows: Line[]; page: number; pages: number; total: number };
	rates: Rate[];
	statements: Statement[];
}

const STATEMENT_TONE: Record<Statement["status"], Tone> = { draft: "muted", sent: "info", paid: "ok", void: "bad" };

export function FeesPage(): ReactElement {
	const t = useT();
	const label = useLabel();
	const money = useMoney();
	const date = useDate();
	const [q, setQ] = useQuery();
	const period = q.get("period") ?? "this_month";
	const query = { period, from: q.get("from"), to: q.get("to"), page: q.get("page") };
	const data = useLoad(() => api<FeesData>("fees", { query }), [q.toString()]);
	const [custom, setCustom] = useState({ from: q.get("from") ?? "", to: q.get("to") ?? "" });
	const action = useAction();
	return (
		<>
			<Head
				title={t("fees.title")}
				lead={data.data?.period.label}
				actions={
					<button type="button" className="ng-small" onClick={() => action.run(() => downloadFile("fees/csv", query))}>
						{t("common.download_csv")}
					</button>
				}
			/>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<nav className="ng-stages" aria-label={t("fees.period")}>
				{(["this_month", "last_month", "custom"] as const).map((k) => (
					<button key={k} type="button" className="ng-stage" aria-current={period === k ? "page" : undefined} onClick={() => setQ({ period: k, page: null, ...(k === "custom" ? {} : { from: null, to: null }) })}>
						{k === "custom" ? t("reports.custom") : t(`fees.${k}`)}
					</button>
				))}
			</nav>
			{period === "custom" && (
				<form
					className="ng-form ng-cols"
					style={{ marginBottom: 12 }}
					onSubmit={(e) => {
						e.preventDefault();
						setQ({ period: "custom", from: custom.from, to: custom.to, page: null });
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
			<States state={data} what={t("fees.title")}>
				{(d) => (
					<>
						{d.period.error && <Notice tone="warn">{d.period.error}</Notice>}
						<div className="ng-grid ng-main">
							<div>
								<Panel title={t("fees.lines")}>
									{d.page.total === 0 ? (
										<p className="ng-muted">{t("fees.empty")}</p>
									) : (
										<>
											<Table
												head={[t("orders.title"), label("fees.csv.collected"), label("fees.csv.gateway_fee"), label("fees.csv.fee_billed"), label("fees.csv.net")]}
												rows={d.page.rows.map((l) => [
													<span key="c">
														<strong>{l.code}</strong>
														<br />
														<span className="ng-muted">
															{date(l.at)} · {label(`fees.method.${l.method}`)}
															{l.kind === "refund" ? ` · ${label("fees.kind.refund")}` : ""}
														</span>
													</span>,
													money(l.collected),
													`${money(l.gatewayFee)}${l.gatewayActual ? "" : "*"}`,
													money(l.feeBilled),
													money(l.net),
												])}
											/>
											{d.summary.gatewayEstimateCount > 0 && (
												<p className="ng-muted" style={{ marginTop: 8, fontSize: 12 }}>
													* {t("fees.estimate")}
												</p>
											)}
											{d.page.pages > 1 && (
												<div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 10 }}>
													<button type="button" className="ng-small" disabled={d.page.page <= 1} onClick={() => setQ({ page: String(d.page.page - 1) })}>
														‹
													</button>
													<span className="ng-num ng-muted">
														{d.page.page} / {d.page.pages}
													</span>
													<button type="button" className="ng-small" disabled={d.page.page >= d.page.pages} onClick={() => setQ({ page: String(d.page.page + 1) })}>
														›
													</button>
												</div>
											)}
										</>
									)}
								</Panel>
								<Statements rows={d.statements} period={d.period} onChanged={data.reload} />
							</div>
							<div>
								<Panel title={t("fees.summary")}>
									<dl className="ng-kv" style={{ margin: 0 }}>
										<dt>{t("reports.orders")}</dt>
										<dd>{d.summary.orders}</dd>
										<dt>{label("fees.csv.collected")}</dt>
										<dd>{money(d.summary.collected)}</dd>
										<dt>{label("fees.csv.fee_base")}</dt>
										<dd>{money(d.summary.feeBase)}</dd>
										<dt>{label("fees.csv.gateway_fee")}</dt>
										<dd>{money(d.summary.gatewayFee)}</dd>
										<dt>{label("fees.csv.operator_fee")}</dt>
										<dd>{money(d.summary.operatorFee)}</dd>
										<dt>{label("fees.csv.vat")}</dt>
										<dd>{money(d.summary.vat)}</dd>
										<dt className="ng-total">{label("fees.csv.fee_billed")}</dt>
										<dd className="ng-total">{money(d.summary.feeBilled)}</dd>
										<dt>{label("fees.csv.net")}</dt>
										<dd>{money(d.summary.net)}</dd>
									</dl>
								</Panel>
								<Rates rows={d.rates} onChanged={data.reload} />
							</div>
						</div>
					</>
				)}
			</States>
		</>
	);
}

function Statements({ rows, period, onChanged }: { rows: Statement[]; period: { from: string; to: string; label: string }; onChanged: () => void }) {
	const t = useT();
	const label = useLabel();
	const money = useMoney();
	const action = useAction();
	const [voiding, setVoiding] = useState<number | null>(null);
	const [reason, setReason] = useState("");
	const status = async (id: number, s: Statement["status"], why?: string) => {
		if (await action.run(() => api("fees/status", { body: { id, status: s, reason: why } }))) {
			setVoiding(null);
			setReason("");
			onChanged();
		}
	};
	return (
		<Panel
			title={t("fees.statements")}
			actions={
				<button
					type="button"
					className="ng-small"
					disabled={action.busy}
					onClick={async () => {
						const r = await action.run(
							() => api<{ number: string }>("fees/issue", { body: { from: period.from, to: period.to } }),
							(x) => t("fees.issued", { number: x.number }),
						);
						if (r) onChanged();
					}}
				>
					{t("fees.issue")}
				</button>
			}
		>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			{rows.length === 0 ? (
				<p className="ng-muted">{t("fees.no_statements")}</p>
			) : (
				<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 10 }}>
					{rows.map((s) => (
						<li key={s.id} style={{ display: "grid", gap: 6, paddingBottom: 10, borderBottom: "1px solid var(--ng-hair)" }}>
							<span style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "baseline" }}>
								<strong>{s.number}</strong>
								<Badge tone={STATEMENT_TONE[s.status]}>{label(`fees.statement.status.${s.status}`)}</Badge>
								<span className="ng-muted ng-num">
									{s.period_from} - {s.period_to} · {money(s.fee_billed, s.currency)}
								</span>
							</span>
							{s.void_reason && <span className="ng-muted">{s.void_reason}</span>}
							<span style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
								<button type="button" className="ng-small" onClick={() => action.run(() => downloadFile("fees/pdf", { statement: s.id }))}>
									{t("fees.pdf")}
								</button>
								<button type="button" className="ng-small" onClick={() => action.run(() => downloadFile("fees/csv", { statement: s.id }))}>
									CSV
								</button>
								{s.status === "draft" && (
									<button type="button" className="ng-small" disabled={action.busy} onClick={() => status(s.id, "sent")}>
										{t("fees.mark_sent")}
									</button>
								)}
								{(s.status === "draft" || s.status === "sent") && (
									<button type="button" className="ng-small" disabled={action.busy} onClick={() => status(s.id, "paid")}>
										{t("fees.mark_paid")}
									</button>
								)}
								{s.status !== "void" && (
									<button type="button" className="ng-small ng-danger" onClick={() => setVoiding(voiding === s.id ? null : s.id)} aria-expanded={voiding === s.id}>
										{t("fees.void")}
									</button>
								)}
							</span>
							{voiding === s.id && (
								<form
									style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
									onSubmit={(e) => {
										e.preventDefault();
										void status(s.id, "void", reason);
									}}
								>
									<input aria-label={t("fees.void_reason")} placeholder={t("fees.void_reason")} value={reason} onChange={(e) => setReason(e.target.value)} required minLength={5} style={{ flex: "1 1 200px" }} />
									<button type="submit" className="ng-danger" disabled={action.busy}>
										{t("fees.void")}
									</button>
								</form>
							)}
						</li>
					))}
				</ul>
			)}
		</Panel>
	);
}

function Rates({ rows, onChanged }: { rows: Rate[]; onChanged: () => void }) {
	const t = useT();
	const label = useLabel();
	const date = useDate();
	const action = useAction();
	const cur = rows[0];
	const [open, setOpen] = useState(false);
	const [f, setF] = useState(() => ({
		operatorPct: String(cur?.operatorPct ?? 0),
		vatEnabled: cur?.vatEnabled ?? false,
		vatPct: String(cur?.vatPct ?? 11),
		gatewayBearer: cur?.gatewayBearer ?? "brand",
		effectiveDate: "",
		gateway: Object.fromEntries(METHODS.map((m) => [m, { pct: String(cur?.gateway[m]?.pct ?? 0), flat: String(cur?.gateway[m]?.flat ?? 0) }])) as Record<(typeof METHODS)[number], { pct: string; flat: string }>,
	}));
	return (
		<Panel
			title={t("fees.rates")}
			actions={
				<button type="button" className="ng-small" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
					{t("fees.new_rate")}
				</button>
			}
		>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			{cur ? (
				<p>
					{t("fees.operator_pct")}: <strong className="ng-num">{cur.operatorPct}%</strong>
					{cur.vatEnabled ? ` · ${t("fees.vat_pct")} ${cur.vatPct}%` : ""} · {t("fees.bearer")}: {t(`fees.bearer.${cur.gatewayBearer}`)}
					<br />
					<span className="ng-muted">{date(cur.effectiveFrom)}</span>
				</p>
			) : null}
			{open && (
				<form
					className="ng-form"
					style={{ marginTop: 12 }}
					onSubmit={async (e) => {
						e.preventDefault();
						const body = {
							operatorPct: Number(f.operatorPct),
							vatEnabled: f.vatEnabled,
							vatPct: Number(f.vatPct),
							gatewayBearer: f.gatewayBearer,
							effectiveDate: f.effectiveDate || null,
							gateway: Object.fromEntries(METHODS.map((m) => [m, { pct: Number(f.gateway[m].pct), flat: Number(f.gateway[m].flat) }])),
						};
						if (await action.run(() => api("fees/rates", { body }), () => t("common.saved"))) {
							setOpen(false);
							onChanged();
						}
					}}
				>
					<div className="ng-form ng-cols">
						<Field label={t("fees.operator_pct")}>
							<input inputMode="decimal" value={f.operatorPct} onChange={(e) => setF({ ...f, operatorPct: e.target.value })} required />
						</Field>
						<Field label={t("fees.bearer")}>
							<select value={f.gatewayBearer} onChange={(e) => setF({ ...f, gatewayBearer: e.target.value as "brand" | "operator" })}>
								<option value="brand">{t("fees.bearer.brand")}</option>
								<option value="operator">{t("fees.bearer.operator")}</option>
							</select>
						</Field>
						<label className="ng-check">
							<input type="checkbox" checked={f.vatEnabled} onChange={(e) => setF({ ...f, vatEnabled: e.target.checked })} />
							{t("fees.vat")}
						</label>
						<Field label={t("fees.vat_pct")}>
							<input inputMode="decimal" value={f.vatPct} onChange={(e) => setF({ ...f, vatPct: e.target.value })} disabled={!f.vatEnabled} />
						</Field>
						<Field label={t("fees.effective")}>
							<input type="date" value={f.effectiveDate} onChange={(e) => setF({ ...f, effectiveDate: e.target.value })} />
						</Field>
					</div>
					<fieldset style={{ border: "1px solid var(--ng-hair)", borderRadius: 8, padding: 10, margin: 0 }}>
						<legend style={{ fontWeight: 560, padding: "0 4px" }}>{label("fees.csv.gateway_fee")}</legend>
						<div style={{ display: "grid", gap: 8 }}>
							{METHODS.map((m) => (
								<div key={m} style={{ display: "grid", gridTemplateColumns: "minmax(90px,1fr) 1fr 1fr", gap: 8, alignItems: "center" }}>
									<span>{label(`fees.method.${m}`)}</span>
									<input aria-label={`${label(`fees.method.${m}`)} %`} placeholder="%" inputMode="decimal" value={f.gateway[m].pct} onChange={(e) => setF({ ...f, gateway: { ...f.gateway, [m]: { ...f.gateway[m], pct: e.target.value } } })} />
									<input aria-label={`${label(`fees.method.${m}`)} flat`} placeholder="+" inputMode="numeric" value={f.gateway[m].flat} onChange={(e) => setF({ ...f, gateway: { ...f.gateway, [m]: { ...f.gateway[m], flat: e.target.value } } })} />
								</div>
							))}
						</div>
					</fieldset>
					<div>
						<button type="submit" className="ng-primary" disabled={action.busy}>
							{t("fees.add_rate")}
						</button>
					</div>
				</form>
			)}
		</Panel>
	);
}
