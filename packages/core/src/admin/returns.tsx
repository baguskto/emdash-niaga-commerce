/** Returns and failed deliveries: open cases first, restock when the parcel is back, close with a decision. */
import { useState, type ReactElement } from "react";
import { api, Badge, Field, Head, Notice, pageHref, States, useAction, useDate, useLabel, useLoad, useMoney, useQuery, useT } from "./ui.js";

interface ReturnRow {
	id: number;
	order_id: number;
	code: string;
	kind: "return" | "failed_delivery";
	reason: string | null;
	status: string;
	resolution: string | null;
	refund_amount: number | null;
	restocked: number;
	note: string | null;
	created_at: string;
	closed_at: string | null;
	customer_name: string;
	total: number;
	currency: string;
}

const RESOLUTIONS = ["resend", "refund", "exchange", "store_credit", "none"] as const;

export function ReturnsPage(): ReactElement {
	const t = useT();
	const [q, setQ] = useQuery();
	const status = q.get("status") === "closed" ? "closed" : "open";
	const data = useLoad(() => api<{ rows: ReturnRow[] }>("returns", { query: { status } }), [status]);
	return (
		<>
			<Head title={t("returns.title")} />
			<nav className="ng-stages" aria-label={t("returns.title")}>
				{(["open", "closed"] as const).map((s) => (
					<a
						key={s}
						className="ng-stage"
						href={pageHref("/returns", s === "open" ? {} : { status: s })}
						aria-current={status === s ? "page" : undefined}
						onClick={(e) => {
							e.preventDefault();
							setQ({ status: s === "open" ? null : s });
						}}
					>
						{t(`returns.${s}`)}
					</a>
				))}
			</nav>
			<States state={data} what={t("returns.title")} empty={(d) => (d.rows.length ? null : t(status === "open" ? "returns.empty_open" : "returns.empty_closed"))}>
				{(d) => (
					<ul className="ng-rows" style={{ listStyle: "none", padding: 0, margin: 0 }}>
						{d.rows.map((r) => (
							<ReturnItem key={r.id} r={r} onChanged={data.reload} />
						))}
					</ul>
				)}
			</States>
		</>
	);
}

function ReturnItem({ r, onChanged }: { r: ReturnRow; onChanged: () => void }) {
	const t = useT();
	const label = useLabel();
	const money = useMoney();
	const date = useDate();
	const action = useAction();
	const [closing, setClosing] = useState(false);
	const [f, setF] = useState({ resolution: "resend" as (typeof RESOLUTIONS)[number], refundAmount: String(r.total), note: "" });
	const open = !["resolved", "cancelled"].includes(r.status);
	return (
		<li className="ng-row" style={{ gridTemplateColumns: "minmax(0,1fr)" }}>
			<div className="ng-row-main">
				<div className="ng-row-top">
					<a href={pageHref("/orders", { id: r.order_id })} style={{ fontWeight: 650 }}>
						{r.code}
					</a>
					<Badge tone={r.kind === "failed_delivery" ? "warn" : "info"}>{t(`returns.kind.${r.kind}`)}</Badge>
					{r.restocked ? <Badge tone="ok">{t("returns.restocked")}</Badge> : null}
					{r.resolution && <Badge>{label(`returns.resolution.${r.resolution}`, { amount: money(r.refund_amount, r.currency) })}</Badge>}
				</div>
				<span className="ng-muted">
					{r.customer_name} · {money(r.total, r.currency)} · {date(r.created_at)}
				</span>
				{r.reason && <p className="ng-wrap">{r.reason}</p>}
				{r.note && <p className="ng-muted ng-wrap">{r.note}</p>}
			</div>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			{open && (
				<div className="ng-row-side" style={{ justifyContent: "flex-start" }}>
					{!r.restocked && (
						<button type="button" disabled={action.busy} onClick={async () => (await action.run(() => api("returns/action", { body: { action: "restock", id: r.id } }))) && onChanged()}>
							{t("returns.restock")}
						</button>
					)}
					<button type="button" className={closing ? "" : "ng-primary"} aria-expanded={closing} onClick={() => setClosing((x) => !x)}>
						{t("returns.resolve")}
					</button>
				</div>
			)}
			{open && closing && (
				<form
					className="ng-form ng-cols"
					onSubmit={async (e) => {
						e.preventDefault();
						const body = { action: "resolve", id: r.id, resolution: f.resolution, note: f.note || undefined, ...(f.resolution === "refund" ? { refundAmount: Number(f.refundAmount) } : {}) };
						if (await action.run(() => api("returns/action", { body }))) onChanged();
					}}
				>
					<Field label={t("returns.resolution")}>
						<select value={f.resolution} onChange={(e) => setF({ ...f, resolution: e.target.value as (typeof RESOLUTIONS)[number] })}>
							{RESOLUTIONS.map((x) => (
								<option key={x} value={x}>
									{t(`returns.res.${x}`)}
								</option>
							))}
						</select>
					</Field>
					{f.resolution === "refund" && (
						<Field label={t("returns.refund_amount")}>
							<input inputMode="numeric" pattern="[0-9]+" required value={f.refundAmount} onChange={(e) => setF({ ...f, refundAmount: e.target.value })} />
						</Field>
					)}
					<div className="ng-wide">
						<Field label={t("returns.note")}>
							<input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
						</Field>
					</div>
					<div className="ng-wide">
						<button type="submit" className="ng-primary" disabled={action.busy}>
							{action.busy ? t("common.saving") : t("returns.resolve")}
						</button>
					</div>
				</form>
			)}
		</li>
	);
}
