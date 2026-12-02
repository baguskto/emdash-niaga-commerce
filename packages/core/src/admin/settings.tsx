/**
 * Store settings for owners and super admins. One form with a sticky save bar (long on a phone), then the parts that
 * save on their own: people and roles (super admins), event deliveries and the scheduled tasks.
 */
import { useState, type ReactElement, type ReactNode } from "react";
import { api, Badge, Field, Head, Notice, Panel, States, useAction, useDate, useLoad, useSession, useT } from "./ui.js";

interface Settings {
	name: string;
	siteUrl: string;
	locale: { defaultLocale: string; locales: string[]; timeZone: string; currency: string; country: string };
	orderPrefix: string;
	invoicePrefix: string;
	reservationMinutes: number;
	lowStockThreshold: number;
	payment: { provider: string | null };
	shipping: { provider: string | null; couriers: string[] };
	origin: { name: string; phone: string; line1: string; areaId?: string; postalCode?: string };
	contact: { whatsapp: string | null; email: string | null };
	programme: { freeShipping: { minSpend: number; maxDiscount: number } | null; memberChannel: string };
	notifications: { email: boolean; adminEmails: string[]; replyTo: string | null };
	feeModule: { enabled: boolean; statementPrefix: string };
	dispatch: { cutoffHour: number; shipDays: number[] };
	paths: { order: string; voucher: string; account: string; track?: string };
}
interface Operator {
	name: string;
	address: string;
	bankName: string;
	bankAccount: string;
	bankHolder: string;
	taxId: string;
	email: string;
	phone: string;
}
interface Billing {
	settlementMode: "deduct" | "separate";
	brandName: string;
	brandAddress: string;
	dueDays: number;
	notes: string;
}
interface SettingsData {
	settings: Settings;
	operator?: Operator;
	billing?: Billing;
	providers: { payments: { id: string; label: string }[]; shipping: { id: string; label: string }[] };
}

export function SettingsPage(): ReactElement {
	const t = useT();
	const { me } = useSession();
	const data = useLoad(() => api<SettingsData>("settings"), []);
	return (
		<>
			<Head title={t("settings.title")} />
			<States state={data} what={t("settings.title")}>
				{(d) => <SettingsForm data={d} onSaved={data.reload} />}
			</States>
			{me.role === "superadmin" && <Roles />}
			<Events />
		</>
	);
}

const lines = (v: string) => v.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
const orNull = (v: string) => (v.trim() === "" ? null : v.trim());

function SettingsForm({ data, onSaved }: { data: SettingsData; onSaved: () => void }) {
	const t = useT();
	const { me, lang } = useSession();
	const action = useAction();
	const s0 = data.settings;
	const [s, setS] = useState<Settings>(() => structuredClone(s0));
	const [op, setOp] = useState<Operator | undefined>(data.operator);
	const [bill, setBill] = useState<Billing | undefined>(data.billing);
	const [couriers, setCouriers] = useState(s0.shipping.couriers.join(", "));
	const [admins, setAdmins] = useState(s0.notifications.adminEmails.join(", "));
	const [free, setFree] = useState({ min: s0.programme.freeShipping ? String(s0.programme.freeShipping.minSpend) : "", max: s0.programme.freeShipping ? String(s0.programme.freeShipping.maxDiscount) : "" });
	const up = <K extends keyof Settings>(k: K, v: Partial<Settings[K]>) => setS((x) => ({ ...x, [k]: typeof v === "object" && v && !Array.isArray(v) ? { ...(x[k] as object), ...v } : v }));
	const superadmin = me.role === "superadmin";
	const days = lang === "id" ? ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	const save = async () => {
		const patch: Partial<Settings> = {
			...s,
			shipping: { ...s.shipping, couriers: lines(couriers) },
			notifications: { ...s.notifications, adminEmails: lines(admins) },
			programme: { ...s.programme, freeShipping: free.min.trim() && free.max.trim() ? { minSpend: Number(free.min), maxDiscount: Number(free.max) } : null },
		};
		if (!superadmin) delete patch.feeModule;
		const body = { patch, ...(superadmin && op ? { operator: op } : {}), ...(superadmin && bill ? { billing: bill } : {}) };
		if (await action.run(() => api("settings/save", { body }), () => t("common.saved"))) onSaved();
	};
	const txt = (value: string | null | undefined, set: (v: string) => void, extra: Record<string, unknown> = {}) => <input value={value ?? ""} onChange={(e) => set(e.target.value)} {...extra} />;
	const int = (value: number, set: (v: number) => void) => <input inputMode="numeric" pattern="[0-9]*" value={String(value)} onChange={(e) => set(Number(e.target.value.replace(/\D/g, "") || 0))} />;
	return (
		<form
			onSubmit={(e) => {
				e.preventDefault();
				void save();
			}}
		>
			<div className="ng-grid ng-2">
				<Section title={t("settings.store")}>
					<Field label={t("settings.name")}>{txt(s.name, (v) => up("name", v as never), { required: true })}</Field>
					<Field label={t("settings.site_url")}>{txt(s.siteUrl, (v) => up("siteUrl", v as never), { type: "url", required: true })}</Field>
					<Field label={t("settings.order_prefix")}>{txt(s.orderPrefix, (v) => up("orderPrefix", v.toUpperCase() as never), { maxLength: 8 })}</Field>
					<Field label={t("settings.invoice_prefix")}>{txt(s.invoicePrefix, (v) => up("invoicePrefix", v.toUpperCase() as never), { maxLength: 8 })}</Field>
				</Section>
				<Section title={t("settings.locale")}>
					<Field label={t("settings.default_locale")}>
						<select value={s.locale.defaultLocale} onChange={(e) => up("locale", { defaultLocale: e.target.value })}>
							<option value="id-ID">Bahasa Indonesia</option>
							<option value="en-US">English</option>
						</select>
					</Field>
					<Field label={t("settings.time_zone")}>{txt(s.locale.timeZone, (v) => up("locale", { timeZone: v }))}</Field>
					<Field label={t("settings.currency")}>{txt(s.locale.currency, (v) => up("locale", { currency: v.toUpperCase() }), { maxLength: 3 })}</Field>
					<Field label={t("settings.country")}>{txt(s.locale.country, (v) => up("locale", { country: v.toUpperCase() }), { maxLength: 2 })}</Field>
				</Section>
				<Section title={t("settings.checkout")}>
					<Field label={t("settings.reservation")}>{int(s.reservationMinutes, (v) => up("reservationMinutes", v as never))}</Field>
					<Field label={t("settings.low_stock")}>{int(s.lowStockThreshold, (v) => up("lowStockThreshold", v as never))}</Field>
					<Field label={t("settings.couriers")}>{txt(couriers, setCouriers)}</Field>
					<Field label={`${t("settings.free_shipping")} (${t("common.optional")})`}>{txt(free.min, (v) => setFree({ ...free, min: v }), { inputMode: "numeric" })}</Field>
					<Field label={t("settings.free_shipping_max")}>{txt(free.max, (v) => setFree({ ...free, max: v }), { inputMode: "numeric" })}</Field>
					<Field label={t("settings.member_channel")}>{txt(s.programme.memberChannel, (v) => up("programme", { memberChannel: v }))}</Field>
				</Section>
				<Section title={t("settings.providers")}>
					<ProviderSelect label={t("settings.payment_provider")} value={s.payment.provider} options={data.providers.payments} onChange={(v) => up("payment", { provider: v })} />
					<ProviderSelect label={t("settings.shipping_provider")} value={s.shipping.provider} options={data.providers.shipping} onChange={(v) => up("shipping", { provider: v })} />
				</Section>
				<Section title={t("settings.origin")}>
					<Field label={t("settings.origin_name")}>{txt(s.origin.name, (v) => up("origin", { name: v }))}</Field>
					<Field label={t("settings.origin_phone")}>{txt(s.origin.phone, (v) => up("origin", { phone: v }), { type: "tel" })}</Field>
					<Field label={t("settings.origin_line1")}>{txt(s.origin.line1, (v) => up("origin", { line1: v }))}</Field>
					<Field label={t("settings.origin_area")}>{txt(s.origin.areaId, (v) => up("origin", { areaId: v }))}</Field>
					<Field label={t("settings.origin_postal")}>{txt(s.origin.postalCode, (v) => up("origin", { postalCode: v }), { inputMode: "numeric" })}</Field>
				</Section>
				<Section title={t("settings.contact")}>
					<Field label={t("settings.whatsapp")}>{txt(s.contact.whatsapp, (v) => up("contact", { whatsapp: orNull(v) }), { type: "tel" })}</Field>
					<Field label={t("settings.email")}>{txt(s.contact.email, (v) => up("contact", { email: orNull(v) }), { type: "email" })}</Field>
				</Section>
				<Section title={t("settings.notifications")}>
					<label className="ng-check">
						<input type="checkbox" checked={s.notifications.email} onChange={(e) => up("notifications", { email: e.target.checked })} />
						{t("settings.notify_email")}
					</label>
					<Field label={t("settings.reply_to")}>{txt(s.notifications.replyTo, (v) => up("notifications", { replyTo: orNull(v) }), { type: "email" })}</Field>
					<Field label={t("settings.admin_emails")}>{txt(admins, setAdmins)}</Field>
				</Section>
				<Section title={t("settings.dispatch")}>
					<Field label={t("settings.cutoff")}>{int(s.dispatch.cutoffHour, (v) => up("dispatch", { cutoffHour: Math.min(23, v) }))}</Field>
					<fieldset style={{ border: 0, padding: 0, margin: 0 }}>
						<legend style={{ fontSize: 13, fontWeight: 560, marginBottom: 4 }}>{t("settings.ship_days")}</legend>
						<div className="ng-chips">
							{days.map((d, i) => (
								<label key={d} className="ng-check" style={{ gap: 6 }}>
									<input
										type="checkbox"
										checked={s.dispatch.shipDays.includes(i)}
										onChange={(e) => up("dispatch", { shipDays: e.target.checked ? [...s.dispatch.shipDays, i].sort() : s.dispatch.shipDays.filter((x) => x !== i) })}
									/>
									{d}
								</label>
							))}
						</div>
					</fieldset>
				</Section>
				<Section title={t("settings.paths")}>
					<Field label={t("settings.path_order")}>{txt(s.paths.order, (v) => up("paths", { order: v }))}</Field>
					<Field label={t("settings.path_voucher")}>{txt(s.paths.voucher, (v) => up("paths", { voucher: v }))}</Field>
					<Field label={t("settings.path_account")}>{txt(s.paths.account, (v) => up("paths", { account: v }))}</Field>
					<Field label={t("settings.path_track")} hint={t("settings.path_track_hint")}>
						{txt(s.paths.track ?? "", (v) => up("paths", { track: v }))}
					</Field>
				</Section>
				{superadmin && (
					<Section title={t("settings.fee_module")}>
						<label className="ng-check">
							<input type="checkbox" checked={s.feeModule.enabled} onChange={(e) => up("feeModule", { enabled: e.target.checked })} />
							{t("settings.fee_enabled")}
						</label>
						<Field label={t("settings.fee_prefix")}>{txt(s.feeModule.statementPrefix, (v) => up("feeModule", { statementPrefix: v.toUpperCase() }), { maxLength: 8 })}</Field>
					</Section>
				)}
				{superadmin && s.feeModule.enabled && op && (
					<Section title={t("settings.operator")}>
						{(["name", "address", "email", "phone", "taxId", "bankName", "bankAccount", "bankHolder"] as const).map((k) => (
							<Field key={k} label={t(`settings.op.${k}`)}>
								{txt(op[k], (v) => setOp({ ...op, [k]: v }))}
							</Field>
						))}
					</Section>
				)}
				{superadmin && s.feeModule.enabled && bill && (
					<Section title={t("settings.billing")}>
						<Field label={t("settings.settlement")}>
							<select value={bill.settlementMode} onChange={(e) => setBill({ ...bill, settlementMode: e.target.value as Billing["settlementMode"] })}>
								<option value="deduct">{t("settings.settlement.deduct")}</option>
								<option value="separate">{t("settings.settlement.separate")}</option>
							</select>
						</Field>
						<Field label={t("settings.brand_name")}>{txt(bill.brandName, (v) => setBill({ ...bill, brandName: v }))}</Field>
						<Field label={t("settings.brand_address")}>{txt(bill.brandAddress, (v) => setBill({ ...bill, brandAddress: v }))}</Field>
						<Field label={t("settings.due_days")}>{int(bill.dueDays, (v) => setBill({ ...bill, dueDays: v }))}</Field>
					</Section>
				)}
			</div>
			<div className="ng-bar">
				{action.message ? (
					<span role={action.message.tone === "bad" ? "alert" : "status"} style={{ color: action.message.tone === "bad" ? "var(--ng-bad)" : "var(--ng-ok)", flex: "1 1 200px" }}>
						{action.message.text}
					</span>
				) : (
					<span style={{ flex: "1 1 200px" }} />
				)}
				<button type="submit" className="ng-primary" disabled={action.busy}>
					{action.busy ? t("common.saving") : t("common.save")}
				</button>
			</div>
		</form>
	);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<Panel title={title}>
			<div className="ng-form">{children}</div>
		</Panel>
	);
}

function ProviderSelect({ label, value, options, onChange }: { label: string; value: string | null; options: { id: string; label: string }[]; onChange: (v: string | null) => void }) {
	const t = useT();
	if (!options.length)
		return (
			<Field label={label}>
				<p className="ng-muted">{t("settings.none_registered")}</p>
			</Field>
		);
	return (
		<Field label={label}>
			<select value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
				<option value="">{options.length === 1 ? `${options[0]!.label} (${t("settings.auto")})` : "-"}</option>
				{options.map((o) => (
					<option key={o.id} value={o.id}>
						{o.label}
					</option>
				))}
			</select>
		</Field>
	);
}

interface RoleRow {
	email: string;
	name: string | null;
	role: "superadmin" | "owner" | "staff";
	active: number;
	last_seen_at: string | null;
}

function Roles() {
	const t = useT();
	const date = useDate();
	const data = useLoad(() => api<{ rows: RoleRow[] }>("roles"), []);
	const action = useAction();
	const [f, setF] = useState({ email: "", role: "staff" });
	const save = async (body: { email: string; role: string; active: boolean; name?: string | null }) => {
		if (await action.run(() => api("roles/save", { body }), () => t("common.saved"))) data.reload();
	};
	return (
		<Panel title={t("settings.roles")}>
			<p className="ng-muted" style={{ marginBottom: 10 }}>
				{t("settings.roles_help")}
			</p>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<form
				style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 12 }}
				onSubmit={async (e) => {
					e.preventDefault();
					await save({ email: f.email, role: f.role, active: true });
					setF({ email: "", role: f.role });
				}}
			>
				<div style={{ flex: "2 1 220px" }}>
					<Field label={t("settings.role_email")}>
						<input type="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
					</Field>
				</div>
				<div style={{ flex: "1 1 140px" }}>
					<Field label={t("settings.role")}>
						<select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>
							{(["staff", "owner", "superadmin"] as const).map((r) => (
								<option key={r} value={r}>
									{t(`settings.role.${r}`)}
								</option>
							))}
						</select>
					</Field>
				</div>
				<button type="submit" disabled={action.busy}>
					{t("settings.add_role")}
				</button>
			</form>
			<States state={data} what={t("settings.roles")}>
				{(d) => (
					<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
						{d.rows.map((r) => (
							<li key={r.email} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between", paddingBottom: 8, borderBottom: "1px solid var(--ng-hair)" }}>
								<span style={{ display: "grid", minWidth: 0 }}>
									<span className="ng-wrap" style={{ fontWeight: 600 }}>
										{r.email}
									</span>
									<span className="ng-muted" style={{ fontSize: 12 }}>
										{t(`settings.role.${r.role}`)}
										{r.active ? "" : ` · ${t("settings.inactive")}`}
										{r.last_seen_at ? ` · ${date(r.last_seen_at)}` : ""}
									</span>
								</span>
								<button type="button" className="ng-small" disabled={action.busy} onClick={() => save({ email: r.email, role: r.role, active: !r.active, name: r.name })}>
									{r.active ? t("settings.deactivate") : t("settings.activate")}
								</button>
							</li>
						))}
					</ul>
				)}
			</States>
		</Panel>
	);
}

interface Delivery {
	event_id: string;
	subscriber: string;
	status: string;
	attempts: number;
	last_error: string | null;
	updated_at: string;
	type: string;
}

function Events() {
	const t = useT();
	const date = useDate();
	const data = useLoad(() => api<{ failed: Delivery[] }>("events"), []);
	const action = useAction();
	return (
		<Panel
			title={t("settings.events")}
			actions={
				<button type="button" className="ng-small" disabled={action.busy} onClick={async () => (await action.run(() => api("maintenance/run", { body: { task: "minute" } }), () => t("settings.maintenance_done"))) && data.reload()}>
					{t("settings.maintenance")}
				</button>
			}
		>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<States state={data} what={t("settings.events")} empty={(d) => (d.failed.length ? null : t("settings.events_ok"))}>
				{(d) => (
					<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
						{d.failed.map((x) => (
							<li key={`${x.event_id}:${x.subscriber}`} style={{ display: "grid", gap: 4, paddingBottom: 8, borderBottom: "1px solid var(--ng-hair)" }}>
								<span style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "baseline" }}>
									<strong>{x.type}</strong>
									<span className="ng-muted">{x.subscriber}</span>
									<Badge tone={x.status === "failed" ? "bad" : "warn"}>{x.status}</Badge>
									<span className="ng-muted ng-num">
										{x.attempts}x · {date(x.updated_at)}
									</span>
								</span>
								{x.last_error && <span className="ng-muted ng-wrap" style={{ fontSize: 12 }}>{x.last_error}</span>}
								<span>
									<button
										type="button"
										className="ng-small"
										disabled={action.busy}
										onClick={async () => (await action.run(() => api<{ ok: boolean; error?: string }>("events/retry", { body: { eventId: x.event_id, subscriber: x.subscriber } }), (r) => (r.ok ? t("common.saved") : (r.error ?? "")))) && data.reload()}
									>
										{t("settings.retry")}
									</button>
								</span>
							</li>
						))}
					</ul>
				)}
			</States>
		</Panel>
	);
}
