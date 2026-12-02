/** Voucher batches: usage at a glance, pause or end, codes as CSV for printed cards; owners create batches. */
import { useState, type ReactElement } from "react";
import { api, Badge, downloadFile, Field, Head, Notice, Panel, States, useAction, useLoad, useMoney, useSession, useT } from "./ui.js";

interface Batch {
	id: number;
	name: string;
	channel: string;
	kind: "percent" | "fixed" | "shipping";
	value: number;
	currency: string;
	max_discount: number | null;
	min_spend: number;
	first_order_only: number;
	uses_per_code: number;
	quota: number | null;
	valid_days: number | null;
	status: "active" | "paused" | "ended";
	codes: number;
	used: number;
	redeemed: number;
	discount_total: number;
}

const CHANNELS = ["card", "instagram", "tiktok", "wa", "reseller", "other"];

export function VouchersPage(): ReactElement {
	const t = useT();
	const { me } = useSession();
	const manage = me.role !== "staff";
	const data = useLoad(() => api<{ rows: Batch[] }>("vouchers"), []);
	const [creating, setCreating] = useState(false);
	return (
		<>
			<Head
				title={t("vouchers.title")}
				actions={
					manage && !creating ? (
						<button type="button" className="ng-primary" onClick={() => setCreating(true)}>
							{t("vouchers.new")}
						</button>
					) : null
				}
			/>
			{creating && (
				<NewBatch
					onDone={() => {
						setCreating(false);
						data.reload();
					}}
					onCancel={() => setCreating(false)}
				/>
			)}
			<States state={data} what={t("vouchers.title")} empty={(d) => (d.rows.length ? null : t("vouchers.empty"))}>
				{(d) => (
					<ul className="ng-rows" style={{ listStyle: "none", padding: 0, margin: 0 }}>
						{d.rows.map((b) => (
							<BatchRow key={b.id} b={b} manage={manage} onChanged={data.reload} />
						))}
					</ul>
				)}
			</States>
		</>
	);
}

function BatchRow({ b, manage, onChanged }: { b: Batch; manage: boolean; onChanged: () => void }) {
	const t = useT();
	const money = useMoney();
	const action = useAction();
	const value = b.kind === "percent" ? `${b.value}%${b.max_discount ? ` (max ${money(b.max_discount, b.currency)})` : ""}` : money(b.value, b.currency);
	const setStatus = async (status: Batch["status"]) => (await action.run(() => api("vouchers/status", { body: { batchId: b.id, status } }))) && onChanged();
	return (
		<li className="ng-row" style={{ gridTemplateColumns: "minmax(0,1fr)" }}>
			<div className="ng-row-main">
				<div className="ng-row-top">
					<strong className="ng-wrap">{b.name}</strong>
					<Badge tone={b.status === "active" ? "ok" : b.status === "paused" ? "warn" : "muted"}>{t(`vouchers.status.${b.status}`)}</Badge>
					<span className="ng-muted">{b.channel}</span>
				</div>
				<span>
					{t(`vouchers.kind.${b.kind}`)} {value}
					{b.min_spend ? ` · ${t("vouchers.min_spend")} ${money(b.min_spend, b.currency)}` : ""}
					{b.first_order_only ? ` · ${t("vouchers.first_order")}` : ""}
				</span>
				<span className="ng-muted ng-num">
					{t("vouchers.codes", { n: b.codes })} · {t("vouchers.usage", { used: b.used, redeemed: b.redeemed })}
					{b.quota ? ` / ${b.quota}` : ""} · {money(b.discount_total, b.currency)}
				</span>
			</div>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<div className="ng-row-side" style={{ justifyContent: "flex-start" }}>
				<button type="button" className="ng-small" onClick={() => action.run(() => downloadFile("vouchers/csv", { batch: b.id }))}>
					{t("common.download_csv")}
				</button>
				{manage && b.status === "active" && (
					<button type="button" className="ng-small" disabled={action.busy} onClick={() => setStatus("paused")}>
						{t("vouchers.pause")}
					</button>
				)}
				{manage && b.status === "paused" && (
					<button type="button" className="ng-small" disabled={action.busy} onClick={() => setStatus("active")}>
						{t("vouchers.resume")}
					</button>
				)}
				{manage && b.status !== "ended" && (
					<button type="button" className="ng-small ng-danger" disabled={action.busy} onClick={() => setStatus("ended")}>
						{t("vouchers.end")}
					</button>
				)}
			</div>
		</li>
	);
}

function NewBatch({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
	const t = useT();
	const action = useAction();
	const [f, setF] = useState({ name: "", channel: "card", kind: "percent", value: "10", max: "", minSpend: "0", firstOrder: false, usesPerCode: "1", perCustomer: "1", quota: "", validDays: "", count: "50", fixedCode: "", prefix: "" });
	const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
	const opt = (v: string) => (v.trim() === "" ? null : Number(v));
	return (
		<Panel title={t("vouchers.new")}>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<form
				className="ng-form ng-cols"
				onSubmit={async (e) => {
					e.preventDefault();
					const batch = {
						name: f.name,
						channel: f.channel,
						kind: f.kind,
						value: Number(f.value),
						max_discount: opt(f.max),
						min_spend: Number(f.minSpend || 0),
						first_order_only: f.firstOrder,
						uses_per_code: Number(f.usesPerCode || 1),
						per_customer_limit: Number(f.perCustomer || 1),
						quota: opt(f.quota),
						valid_days: opt(f.validDays),
					};
					const r = await action.run(() => api<{ codes: number }>("vouchers/create", { body: { batch, count: Number(f.count), fixedCode: f.fixedCode || undefined, prefix: f.prefix || undefined } }));
					if (r) onDone();
				}}
			>
				<Field label={t("vouchers.name")}>
					<input value={f.name} onChange={set("name")} required />
				</Field>
				<Field label={t("vouchers.channel")}>
					<select value={f.channel} onChange={set("channel")}>
						{CHANNELS.map((c) => (
							<option key={c} value={c}>
								{c}
							</option>
						))}
					</select>
				</Field>
				<Field label={t("vouchers.kind")}>
					<select value={f.kind} onChange={set("kind")}>
						{(["percent", "fixed", "shipping"] as const).map((k) => (
							<option key={k} value={k}>
								{t(`vouchers.kind.${k}`)}
							</option>
						))}
					</select>
				</Field>
				<Field label={t("vouchers.value")} hint={f.kind === "percent" ? "1-100" : undefined}>
					<input value={f.value} onChange={set("value")} inputMode="numeric" pattern="[0-9]+" required />
				</Field>
				{f.kind === "percent" && (
					<Field label={`${t("vouchers.max")} (${t("common.optional")})`}>
						<input value={f.max} onChange={set("max")} inputMode="numeric" pattern="[0-9]*" />
					</Field>
				)}
				<Field label={t("vouchers.min_spend")}>
					<input value={f.minSpend} onChange={set("minSpend")} inputMode="numeric" pattern="[0-9]*" />
				</Field>
				<Field label={t("vouchers.uses_per_code")}>
					<input value={f.usesPerCode} onChange={set("usesPerCode")} inputMode="numeric" pattern="[0-9]+" />
				</Field>
				<Field label={t("vouchers.per_customer")}>
					<input value={f.perCustomer} onChange={set("perCustomer")} inputMode="numeric" pattern="[0-9]+" />
				</Field>
				<Field label={`${t("vouchers.quota")} (${t("common.optional")})`}>
					<input value={f.quota} onChange={set("quota")} inputMode="numeric" pattern="[0-9]*" />
				</Field>
				<Field label={`${t("vouchers.valid_days")} (${t("common.optional")})`}>
					<input value={f.validDays} onChange={set("validDays")} inputMode="numeric" pattern="[0-9]*" />
				</Field>
				<Field label={t("vouchers.count")}>
					<input value={f.count} onChange={set("count")} inputMode="numeric" pattern="[0-9]+" disabled={Boolean(f.fixedCode)} />
				</Field>
				<Field label={t("vouchers.prefix")}>
					<input value={f.prefix} onChange={set("prefix")} disabled={Boolean(f.fixedCode)} />
				</Field>
				<Field label={`${t("vouchers.fixed_code")} (${t("common.optional")})`}>
					<input value={f.fixedCode} onChange={set("fixedCode")} />
				</Field>
				<label className="ng-check">
					<input type="checkbox" checked={f.firstOrder} onChange={(e) => setF({ ...f, firstOrder: e.target.checked })} />
					{t("vouchers.first_order")}
				</label>
				<div className="ng-wide" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
					<button type="submit" className="ng-primary" disabled={action.busy}>
						{action.busy ? t("common.saving") : t("vouchers.create")}
					</button>
					<button type="button" onClick={onCancel}>
						{t("common.cancel")}
					</button>
				</div>
			</form>
		</Panel>
	);
}
