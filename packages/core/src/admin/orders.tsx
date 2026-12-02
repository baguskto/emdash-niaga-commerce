/** Today (the work queue), the order list by work stage with bulk actions, and the order page. */
import { Fragment, useState, type FormEvent, type ReactElement } from "react";
import { ageOf, api, Badge, Field, Head, Notice, pageHref, Panel, States, STATUS_TONE, useAction, useDate, useLabel, useLoad, useMoney, useQuery, showModal, useSession, useT } from "./ui.js";

interface QueueItem {
	key: "courier" | "print" | "ship" | "problem" | "returns" | "low_stock";
	count: number;
	oldest: string | null;
	page: string;
}

export function TodayPage(): ReactElement {
	const t = useT();
	const label = useLabel();
	const { me, lang } = useSession();
	const q = useLoad(() => api<{ items: QueueItem[]; waitingPayment: number; failedEvents: number }>("queue"), []);
	return (
		<>
			<Head title={t("today.title")} lead={t("today.lead")} />
			<States state={q} what={t("nav.today")}>
				{(d) => {
					const focus = d.items.find((i) => i.count > 0);
					return (
						<>
							{d.failedEvents > 0 && <Notice tone="warn">{t("today.failed_events", { n: d.failedEvents })}</Notice>}
							{!focus && <Notice tone="ok">{t("today.all_clear")}</Notice>}
							<ol className="ng-rows" style={{ listStyle: "none", padding: 0, margin: 0 }}>
								{d.items.map((i) => {
									const [path, query] = i.page.split("?");
									const lead = i === focus;
									return (
										<li key={i.key}>
											<a
												className="ng-row"
												href={`${pageHref(path ?? "/")}${query ? `?${query}` : ""}`}
												style={{ textDecoration: "none", gridTemplateColumns: "minmax(0,1fr) auto", alignItems: "center", ...(lead ? { borderColor: "var(--ng-brand)", borderWidth: 2 } : {}) }}
											>
												<span className="ng-row-main">
													<span style={{ fontWeight: 650, color: "var(--ng-strong)", fontSize: lead ? 17 : 15 }}>{label(`queue.item.${i.key}`)}</span>
													<span className="ng-muted">
														{label(`queue.hint.${i.key}`, { n: me.store.lowStockThreshold })}
														{i.oldest && i.count > 0 ? ` · ${t("common.oldest", { age: ageOf(i.oldest, lang) })}` : ""}
													</span>
												</span>
												<span className="ng-num" style={{ fontSize: lead ? 34 : 24, fontWeight: 700, color: i.count ? "var(--ng-strong)" : "var(--ng-subtle)" }}>
													{i.count}
												</span>
											</a>
										</li>
									);
								})}
							</ol>
							{d.waitingPayment > 0 && (
								<p className="ng-muted" style={{ marginTop: 12 }}>
									<a href={pageHref("/orders", { tab: "awaiting_payment" })}>{t("today.waiting_payment", { n: d.waitingPayment })}</a>
								</p>
							)}
						</>
					);
				}}
			</States>
		</>
	);
}

/** Compact Today for the EmDash dashboard. */
export function TodayWidget(): ReactElement {
	const t = useT();
	const label = useLabel();
	const q = useLoad(() => api<{ items: QueueItem[] }>("queue"), []);
	return (
		<States state={q} what={t("nav.today")}>
			{(d) => (
				<ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 4 }}>
					{d.items.map((i) => (
						<li key={i.key} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
							<a href={`${pageHref(i.page.split("?")[0] ?? "/")}${i.page.includes("?") ? `?${i.page.split("?")[1]}` : ""}`}>{label(`queue.item.${i.key}`)}</a>
							<span className="ng-num" style={{ fontWeight: 650 }}>
								{i.count}
							</span>
						</li>
					))}
				</ul>
			)}
		</States>
	);
}

interface OrderRow {
	id: number;
	code: string;
	status: string;
	payment_status: string;
	customer_name: string;
	total: number;
	currency: string;
	courier_label: string | null;
	created_at: string;
	paid_at: string | null;
	items_text: string | null;
	qty: number | null;
	waybill: string | null;
	printed_at: string | null;
	next: string;
	voucher_code: string | null;
	pay_method: string | null;
}

const TABS = ["needs_courier", "ready_to_print", "ready_to_ship", "shipped", "done", "problem", "awaiting_payment", "cancelled", "all"] as const;
const BULK: Record<string, "book" | "printed" | "handover" | "packing" | null> = { needs_courier: "book", ready_to_print: "printed", ready_to_ship: "handover" };

export function OrdersPage(): ReactElement {
	const [q] = useQuery();
	return q.get("id") ? <OrderDetail id={Number(q.get("id"))} /> : <OrderList />;
}

function OrderList() {
	const t = useT();
	const label = useLabel();
	const money = useMoney();
	const date = useDate();
	const [q, setQ] = useQuery();
	const tab = q.get("tab") ?? "needs_courier";
	const filters = Object.fromEntries(["tab", "q", "courier", "method", "printed", "from", "to"].map((k) => [k, q.get(k)]));
	const data = useLoad(() => api<{ tab: string; counts: Record<string, number>; couriers: { code: string; name: string }[]; rows: OrderRow[] }>("orders", { query: filters }), [q.toString()]);
	const [selected, setSelected] = useState<number[]>([]);
	const action = useAction();
	const [search, setSearch] = useState(q.get("q") ?? "");
	const bulk = BULK[data.data?.tab ?? tab] ?? null;
	const filtered = ["q", "courier", "method", "printed", "from", "to"].some((k) => q.get(k));

	const runBulk = async (ids: number[], kind: string) => {
		const r = await action.run(
			() => api<{ results: { id: number; ok: boolean; message?: string }[] }>("orders/action", { body: { action: kind, ids } }),
			(r) => {
				const ok = r.results.filter((x) => x.ok).length;
				const failed = r.results.filter((x) => !x.ok);
				return `${t("orders.result", { ok, failed: failed.length })}${failed.length ? `: ${failed.map((f) => f.message).filter(Boolean).join("; ")}` : ""}`;
			},
		);
		if (r) {
			setSelected([]);
			data.reload();
		}
	};

	// The clicked tab is current at once; an old alias in the URL (FaRaQueen links) is resolved by the server.
	const current = (TABS as readonly string[]).includes(tab) ? tab : (data.data?.tab ?? tab);
	return (
		<>
			<Head title={t("orders.title")} />
			<nav className="ng-stages" aria-label={t("orders.title")}>
				{TABS.map((k) => (
					<a key={k} className="ng-stage" href={pageHref("/orders", { tab: k })} aria-current={current === k ? "page" : undefined} onClick={(e) => (e.preventDefault(), setSelected([]), setQ({ tab: k }))}>
						{label(`queue.tab.${k}`)} <span className="ng-count">{data.data?.counts[k] ?? ""}</span>
					</a>
				))}
			</nav>
			<form
				role="search"
				onSubmit={(e: FormEvent) => {
					e.preventDefault();
					setQ({ q: search.trim() || null });
				}}
				style={{ display: "flex", gap: 8, marginBottom: 8 }}
			>
				<input type="search" aria-label={t("orders.search")} placeholder={t("orders.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
				<button type="submit">{t("common.search")}</button>
			</form>
			<details style={{ marginBottom: 10 }}>
				<summary>{t("orders.filters")}</summary>
				<div className="ng-form ng-cols" style={{ paddingTop: 8 }}>
					<Field label={t("orders.courier")}>
						<select value={q.get("courier") ?? ""} onChange={(e) => setQ({ courier: e.target.value || null })}>
							<option value="">{t("common.all")}</option>
							{data.data?.couriers.map((c) => (
								<option key={c.code} value={c.code}>
									{c.name}
								</option>
							))}
						</select>
					</Field>
					<Field label={t("orders.method")}>
						<select value={q.get("method") ?? ""} onChange={(e) => setQ({ method: e.target.value || null })}>
							<option value="">{t("common.all")}</option>
							{["qris", "va", "ewallet", "card", "other"].map((m) => (
								<option key={m} value={m}>
									{label(`fees.method.${m}`)}
								</option>
							))}
						</select>
					</Field>
					<Field label={t("orders.printed")}>
						<select value={q.get("printed") ?? ""} onChange={(e) => setQ({ printed: e.target.value || null })}>
							<option value="">{t("common.all")}</option>
							<option value="yes">{t("orders.printed_yes")}</option>
							<option value="no">{t("orders.printed_no")}</option>
						</select>
					</Field>
					<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
						<Field label={t("orders.from")}>
							<input type="date" value={q.get("from") ?? ""} onChange={(e) => setQ({ from: e.target.value || null })} />
						</Field>
						<Field label={t("orders.to")}>
							<input type="date" value={q.get("to") ?? ""} onChange={(e) => setQ({ to: e.target.value || null })} />
						</Field>
					</div>
				</div>
			</details>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			<States state={data} what={t("nav.orders")} empty={(d) => (d.rows.length ? null : t("orders.empty", { filtered: filtered ? t("orders.empty_filtered") : "" }))}>
				{(d) => (
					<>
						{bulk && (
							<label className="ng-check">
								<input type="checkbox" checked={selected.length === d.rows.length && d.rows.length > 0} onChange={(e) => setSelected(e.target.checked ? d.rows.map((r) => r.id) : [])} />
								{t("orders.select_all")}
							</label>
						)}
						<ul className="ng-rows" style={{ listStyle: "none", padding: 0, margin: 0 }}>
							{d.rows.map((o) => (
								<li key={o.id} className="ng-row" style={bulk ? undefined : { gridTemplateColumns: "minmax(0,1fr)" }}>
									{bulk && <input type="checkbox" aria-label={o.code} checked={selected.includes(o.id)} onChange={(e) => setSelected((s) => (e.target.checked ? [...s, o.id] : s.filter((x) => x !== o.id)))} />}
									<div className="ng-row-main">
										<div className="ng-row-top">
											<a href={pageHref("/orders", { id: o.id })} style={{ fontWeight: 650 }} aria-label={t("orders.view", { code: o.code })}>
												{o.code}
											</a>
											<Badge tone={STATUS_TONE[o.status]}>{label(`order.status.${o.status}`)}</Badge>
											<span className="ng-muted">{date(o.paid_at ?? o.created_at)}</span>
										</div>
										<span className="ng-wrap">
											<strong>{o.customer_name}</strong> · {o.items_text}
										</span>
										<span className="ng-muted">
											{[o.courier_label, o.waybill, o.voucher_code].filter(Boolean).join(" · ")}
										</span>
									</div>
									<div className="ng-row-side">
										<span className="ng-num" style={{ fontWeight: 650 }}>
											{money(o.total, o.currency)}
										</span>
										{o.next === "ship" && (
											<button type="button" className="ng-small" disabled={action.busy} onClick={() => runBulk([o.id], "book")}>
												{label("queue.step.ship")}
											</button>
										)}
										{o.next === "print" && (
											<button type="button" className="ng-small" disabled={action.busy} onClick={() => runBulk([o.id], "printed")}>
												{t("order.mark_printed")}
											</button>
										)}
										{o.next === "handover" && (
											<button type="button" className="ng-small" disabled={action.busy} onClick={() => runBulk([o.id], "handover")}>
												{label("queue.step.handover")}
											</button>
										)}
										{!["ship", "print", "handover"].includes(o.next) && (
											<a className="ng-btn ng-small" href={pageHref("/orders", { id: o.id })}>
												{label(`queue.step.${o.next}`)}
											</a>
										)}
									</div>
								</li>
							))}
						</ul>
						{bulk && selected.length > 0 && (
							<div className="ng-bar">
								<span>{t("orders.selected", { n: selected.length })}</span>
								<button type="button" className="ng-primary" disabled={action.busy} onClick={() => runBulk(selected, bulk)} style={{ marginLeft: "auto" }}>
									{t(`orders.bulk.${bulk}`, { n: selected.length })}
								</button>
							</div>
						)}
					</>
				)}
			</States>
		</>
	);
}

interface OrderDetailData {
	order: Record<string, unknown> & { id: number; code: string; status: string; payment_status: string; shipping_status: string; currency: string; address_snapshot: string };
	items: { id: number; name: string; option_label: string | null; sku: string; qty: number; unit_price: number; image_url: string | null }[];
	events: { type: string; message: string; actor: string; created_at: string }[];
	shipments: { id: number; kind: string; provider: string; waybill: string | null; tracking_url: string | null; status: string; price: number | null; label_print_count: number; claim_key: string }[];
	payments: { id: number; provider: string; status: string; method: string | null; amount: number; fee: number | null; paid_at: string | null; link: string | null }[];
	returns: { id: number; kind: string; status: string }[];
	next: string;
}

function OrderDetail({ id }: { id: number }) {
	const t = useT();
	const label = useLabel();
	const money = useMoney();
	const date = useDate();
	const d = useLoad(() => api<OrderDetailData>("order", { query: { id } }), [id]);
	const action = useAction();
	const [dialog, setDialog] = useState<null | "address" | "cancel" | "return">(null);
	const act = async (kind: string, extra: Record<string, unknown> = {}) => {
		const r = await action.run(
			() => api<{ results: { ok: boolean; message?: string }[] }>("orders/action", { body: { action: kind, ids: [id], ...extra } }),
			(r) => (r.results[0]?.ok ? (r.results[0].message ?? t("common.saved")) : null),
		);
		if (r && !r.results[0]?.ok) action.setMessage({ tone: "bad", text: r.results[0]?.message ?? "-" });
		d.reload();
	};
	return (
		<States state={d} what={t("nav.orders")}>
			{(x) => {
				const o = x.order;
				const a = JSON.parse(o.address_snapshot) as { recipient: string; phone: string; line1: string; area_label: string; postal_code: string | null };
				const n = (k: string) => Number(o[k] ?? 0);
				const editable = ["pending_payment", "paid", "packing"].includes(o.status);
				const live = x.shipments.filter((s) => !["cancelled", "rejected"].includes(s.status)).at(-1);
				return (
					<>
						<Head
							back={{ href: pageHref("/orders"), label: t("order.back") }}
							title={
								<>
									{o.code} <Badge tone={STATUS_TONE[o.status]}>{label(`order.status.${o.status}`)}</Badge>
								</>
							}
							lead={label(`queue.step_hint.${x.next}`)}
							actions={
								<>
									{x.next === "ship" && (
										<button type="button" className="ng-primary" disabled={action.busy} onClick={() => act("book")}>
											{label("queue.step.ship")}
										</button>
									)}
									{x.next === "print" && (
										<button type="button" className="ng-primary" disabled={action.busy} onClick={() => act("printed")}>
											{t("order.mark_printed")}
										</button>
									)}
									{x.next === "handover" && (
										<button type="button" className="ng-primary" disabled={action.busy} onClick={() => act("handover")}>
											{label("queue.step.handover")}
										</button>
									)}
									{x.next === "complete" && (
										<button type="button" className="ng-primary" disabled={action.busy} onClick={() => act("complete")}>
											{label("queue.step.complete")}
										</button>
									)}
									{o.status === "pending_payment" && (
										<button type="button" className="ng-danger" onClick={() => setDialog("cancel")}>
											{t("order.cancel")}
										</button>
									)}
								</>
							}
						/>
						{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
						<div className="ng-grid ng-main">
							<div>
								<Panel title={t("order.items")}>
									<ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 10 }}>
										{x.items.map((i) => (
											<li key={i.id} style={{ display: "flex", gap: 10, alignItems: "center" }}>
												{i.image_url ? <img className="ng-thumb" src={i.image_url} alt="" width={44} height={44} loading="lazy" /> : <span className="ng-thumb" aria-hidden="true" />}
												<span style={{ flex: 1, minWidth: 0 }}>
													<span className="ng-wrap" style={{ display: "block", fontWeight: 560 }}>
														{i.name}
													</span>
													<span className="ng-muted">
														{[i.option_label, i.sku].filter(Boolean).join(" · ")} · {i.qty} x {money(i.unit_price, o.currency)}
													</span>
												</span>
											</li>
										))}
									</ul>
									{typeof o.note === "string" && o.note && (
										<p style={{ marginTop: 10 }}>
											<strong>{t("order.note")}:</strong> {o.note}
										</p>
									)}
								</Panel>
								<Panel title={t("order.shipments")} actions={live && ["paid", "packing", "ready_to_ship", "problem"].includes(o.status) && ["confirmed", "allocated", "needs_check", "booking"].includes(live.status) ? (
									<button type="button" className="ng-small ng-danger" disabled={action.busy} onClick={() => act("cancel_shipment", { reason: "store" })}>
										{t("order.cancel_shipment")}
									</button>
								) : undefined}>
									{x.shipments.length === 0 ? (
										<p className="ng-muted">{t("order.no_shipment")}</p>
									) : (
										<ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 8 }}>
											{x.shipments.map((s) => (
												<li key={s.id}>
													<strong>{s.waybill ?? s.claim_key}</strong> <Badge tone={s.status === "needs_check" ? "bad" : s.status === "delivered" ? "ok" : "info"}>{label(`tracking.${s.status}`)}</Badge>{" "}
													<span className="ng-muted">
														{s.provider} · {s.kind}
														{s.label_print_count ? ` · ${t("order.reprint", { n: s.label_print_count })}` : ""}
													</span>{" "}
													{s.tracking_url && (
														<a href={s.tracking_url} target="_blank" rel="noreferrer">
															{t("order.track")}
														</a>
													)}
												</li>
											))}
										</ul>
									)}
									{live?.waybill && <LabelCard orderId={id} />}
								</Panel>
								<Panel title={t("order.timeline")}>
									<ol className="ng-timeline">
										{[...x.events].reverse().map((e, i) => (
											<li key={i}>
												<span className="ng-wrap">{e.message}</span>
												<span className="ng-muted" style={{ fontSize: 12 }}>
													{date(e.created_at)} · {e.actor}
												</span>
											</li>
										))}
									</ol>
								</Panel>
							</div>
							<div>
								<Panel title={t("order.buyer")} actions={editable ? (
									<button type="button" className="ng-small" onClick={() => setDialog("address")}>
										{t("order.edit_address")}
									</button>
								) : undefined}>
									<p>
										<strong>{a.recipient}</strong>
									</p>
									<p className="ng-num">{a.phone}</p>
									<p className="ng-wrap">{a.line1}</p>
									<p className="ng-muted">
										{a.area_label}
										{a.postal_code && !a.area_label.includes(a.postal_code) ? ` ${a.postal_code}` : ""}
									</p>
									{typeof o.customer_email === "string" && <p className="ng-muted">{o.customer_email}</p>}
								</Panel>
								<Panel title={t("order.totals")}>
									<dl className="ng-kv">
										<dt>{t("order.subtotal")}</dt>
										<dd>{money(n("subtotal"), o.currency)}</dd>
										{n("discount") > 0 && (
											<>
												<dt>{t("order.discount")}</dt>
												<dd>-{money(n("discount"), o.currency)}</dd>
											</>
										)}
										<dt>{t("order.shipping")}</dt>
										<dd>{money(n("shipping_fee"), o.currency)}</dd>
										{n("shipping_discount") > 0 && (
											<>
												<dt>{t("order.shipping_discount")}</dt>
												<dd>-{money(n("shipping_discount"), o.currency)}</dd>
											</>
										)}
										<dt className="ng-total">{t("order.total")}</dt>
										<dd className="ng-total">{money(n("total"), o.currency)}</dd>
									</dl>
									{typeof o.invoice_no === "string" && <p className="ng-muted" style={{ marginTop: 8 }}>{t("order.invoice", { number: o.invoice_no })}</p>}
								</Panel>
								<Panel title={t("order.payment")} actions={o.payment_status !== "paid" ? (
									<button type="button" className="ng-small" disabled={action.busy} onClick={() => act("recheck")}>
										{t("order.recheck")}
									</button>
								) : undefined}>
									{x.payments.map((p) => (
										<p key={p.id}>
											<Badge tone={p.status === "paid" ? "ok" : p.status === "open" ? "warn" : "muted"}>{label(`payment.status.${p.status === "open" ? "unpaid" : p.status}`)}</Badge>{" "}
											{p.provider} {p.method ? `· ${p.method}` : ""} {p.paid_at ? `· ${date(p.paid_at)}` : ""}
										</p>
									))}
								</Panel>
								{["paid", "packing", "ready_to_ship", "shipped", "delivered", "completed", "problem"].includes(o.status) && x.returns.every((r) => ["resolved", "cancelled"].includes(r.status)) && (
									<button type="button" onClick={() => setDialog("return")} style={{ width: "100%" }}>
										{t("order.open_return")}
									</button>
								)}
							</div>
						</div>
						{dialog && (
							<OrderDialog
								kind={dialog}
								address={a}
								busy={action.busy}
								onClose={() => setDialog(null)}
								onSubmit={async (values) => {
									if (dialog === "cancel") await act("cancel", { reason: values.reason });
									if (dialog === "address") {
										const r = await action.run(() => api<{ ok: boolean; message?: string }>("orders/address", { body: { id, ...values } }));
										if (r && !r.ok) action.setMessage({ tone: "bad", text: r.message ?? "-" });
										d.reload();
									}
									if (dialog === "return") {
										await action.run(() => api("returns/action", { body: { action: "open", orderId: id, kind: values.kind, reason: values.reason } }), () => t("common.saved"));
										d.reload();
									}
									setDialog(null);
								}}
							/>
						)}
					</>
				);
			}}
		</States>
	);
}

function OrderDialog({ kind, address, busy, onClose, onSubmit }: { kind: "address" | "cancel" | "return"; address: { recipient: string; phone: string; line1: string }; busy: boolean; onClose: () => void; onSubmit: (v: Record<string, string>) => Promise<void> }) {
	const t = useT();
	const [v, setV] = useState<Record<string, string>>(kind === "address" ? { recipient: address.recipient, phone: address.phone, line1: address.line1 } : kind === "return" ? { kind: "return", reason: "" } : { reason: "" });
	const set = (k: string) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));
	return (
		<dialog
			ref={showModal}
			onCancel={onClose}
			aria-labelledby="ng-dialog-title"
		>
			<form
				className="ng-form"
				onSubmit={(e) => {
					e.preventDefault();
					void onSubmit(v);
				}}
			>
				<h2 id="ng-dialog-title">{kind === "address" ? t("order.edit_address") : kind === "cancel" ? t("order.cancel") : t("order.open_return")}</h2>
				{kind === "address" && (
					<>
						<Field label={t("order.recipient")}>
							<input value={v.recipient} onChange={set("recipient")} required minLength={2} maxLength={80} />
						</Field>
						<Field label={t("order.phone")}>
							<input value={v.phone} onChange={set("phone")} required inputMode="tel" />
						</Field>
						<Field label={t("order.line1")} hint={t("order.area_fixed")}>
							<textarea value={v.line1} onChange={set("line1")} required minLength={10} maxLength={300} />
						</Field>
					</>
				)}
				{kind === "cancel" && (
					<Field label={t("order.cancel_reason")}>
						<input value={v.reason} onChange={set("reason")} required minLength={3} />
					</Field>
				)}
				{kind === "return" && (
					<>
						<Field label={t("order.return_kind")}>
							<select value={v.kind} onChange={set("kind")}>
								<option value="return">{t("order.kind_return")}</option>
								<option value="failed_delivery">{t("order.kind_failed")}</option>
							</select>
						</Field>
						<Field label={t("order.return_reason")}>
							<input value={v.reason} onChange={set("reason")} required minLength={3} />
						</Field>
					</>
				)}
				<div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
					<button type="button" onClick={onClose}>
						{t("common.cancel")}
					</button>
					<button type="submit" className={kind === "cancel" ? "ng-danger" : "ng-primary"} disabled={busy}>
						{busy ? t("common.saving") : t("common.save")}
					</button>
				</div>
			</form>
		</dialog>
	);
}

interface LabelDoc {
	label: { waybill: string; courierName: string; serviceName: string; routingCode?: string; weightGrams?: number; items?: { name: string; description?: string; quantity: number }[]; carrierMarks?: string[] };
	previousPrints: number;
}

/** The carrier's label data, loaded on demand: enough to write or check a label by hand when no print station runs. */
function LabelCard({ orderId }: { orderId: number }) {
	const t = useT();
	const [doc, setDoc] = useState<LabelDoc | null>(null);
	const action = useAction();
	return (
		<details
			style={{ marginTop: 10 }}
			onToggle={async (e) => {
				if ((e.currentTarget as HTMLDetailsElement).open && !doc) {
					const r = await action.run(() => api<LabelDoc>("order/label", { query: { id: orderId } }));
					if (r) setDoc(r);
				}
			}}
		>
			<summary>{t("order.label_show")}</summary>
			{action.message && <Notice tone={action.message.tone}>{action.message.text}</Notice>}
			{doc && (
				<dl className="ng-kv" style={{ margin: "6px 0 0" }}>
					<dt>{t("order.waybill")}</dt>
					<dd style={{ fontWeight: 700 }}>{doc.label.waybill}</dd>
					<dt>{t("orders.courier")}</dt>
					<dd>
						{doc.label.courierName} {doc.label.serviceName}
					</dd>
					{doc.label.routingCode && (
						<>
							<dt>{t("order.routing")}</dt>
							<dd style={{ fontWeight: 700 }}>{doc.label.routingCode}</dd>
						</>
					)}
					{doc.label.weightGrams != null && (
						<>
							<dt>{t("order.weight")}</dt>
							<dd>{doc.label.weightGrams} g</dd>
						</>
					)}
					{doc.label.items?.map((i, k) => (
						<Fragment key={k}>
							<dt className="ng-wrap">
								{i.name}
								{i.description ? ` (${i.description})` : ""}
							</dt>
							<dd>{i.quantity}x</dd>
						</Fragment>
					))}
				</dl>
			)}
		</details>
	);
}
