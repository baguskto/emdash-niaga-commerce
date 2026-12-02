/**
 * Runtime entry (`emdash-niaga-commerce/runtime`). EmDash calls createPlugin(options) with the astro.config options.
 * It wires the private admin API (/_emdash/api/plugins/niaga-commerce/<route>, EmDash auth and CSRF, then a commerce
 * role check per route), the admin pages, and the cron tasks. The storefront API and webhooks are Astro routes the
 * niagaStorefront() integration injects (they set cookies, which plugin routes cannot).
 */
import { definePlugin, PluginRouteError, pluginResponse, type PluginContext, type RouteContext } from "emdash";
import { isProviderError, registry } from "emdash-niaga-commerce-contracts";
import { adminProducts, productSheet, saveOptionAxes, saveProduct, saveVariantEdits, setProductMedia } from "./server/stock.js";
import { courierOptions, listOrders, nextStep, orderDetail, resolveTab, tabCounts, workQueue } from "./server/admin-queue.js";
import { importCatalog, listCategories, saveCategory } from "./server/catalog.js";
import { createDocumentSource } from "./server/documents.js";
import { first, type Db } from "./server/db.js";
import { failedDeliveries, latestEvents, redeliver } from "./server/events.js";
import { getFeeInvoice, invoiceCsv, invoiceFileName, issueFeeInvoice, listFeeInvoices, previewFeeInvoice, setFeeInvoiceStatus } from "./server/fees/invoices.js";
import { summarize } from "./server/fees/math.js";
import { addRates, billingSettings, dailySeries, filterLines, linesCsv, listRates, loadFeeLines, methodShare, operatorIdentity, paginate, resolvePeriod, saveBillingSettings, saveOperatorIdentity, sortLines } from "./server/fees/store.js";
import { bookShipment, cancelShipment, listReturns, markHandedOver, openReturn, recordLabelPrint, resolveReturn, restockReturn, updateShippingAddress } from "./server/fulfillment.js";
import { isNiagaError, t, type MessageKey } from "./server/i18n.js";
import { cancelOrder, markCompleted, markPacking, reconcilePayment } from "./server/orders.js";
import { registeredProviders } from "./server/providers.js";
import { canManageRoles, canManageStore, canSeeFees, canSeeSales, listRoles, resolveRole, ROLE_PAGES, setRole, touchRole, type CommerceRole } from "./server/roles.js";
import { dailyCsv, ordersCsv, resolveRange, salesReport } from "./server/reports.js";
import { updateStoreSettings, validateSettings, deepMerge, DEFAULT_SETTINGS, type StoreSettings } from "./server/settings.js";
import { batchCsv, createBatch, listBatches, setBatchStatus, type NewBatch } from "./server/vouchers.js";
import { idsFrom } from "./server/util.js";
import { commerce, configureHost, forgetSettings, hostOptions, readyDb, setEmailSender, storeSettings, type Commerce, type NiagaCommerceOptions } from "./runtime/host.js";
import { CRON_TASKS, daily, everyMinute, everyTwoHours } from "./runtime/maintenance.js";
import { ADMIN_PAGES, PLUGIN_ID, PLUGIN_VERSION } from "./descriptor.js";

export type { NiagaCommerceOptions };

interface Caller {
	email: string;
	role: CommerceRole;
	actor: string;
	/** The admin's language for labels, messages and CSV headers ("lang" query); stored text and documents use the store's. */
	locale: string;
}

type Ctx = RouteContext<unknown> & PluginContext;
type Handler = (c: Commerce, ctx: Ctx, me: Caller, q: URLSearchParams, body: Record<string, unknown>) => Promise<unknown>;

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (v == null ? "" : String(v));
const num = (v: unknown) => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};

function captureEmail(ctx: PluginContext) {
	setEmailSender(ctx.email ? (m) => ctx.email!.send({ to: m.to, subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}), ...(m.replyTo ? { replyTo: m.replyTo } : {}) }) : null);
}

/** One admin API route: EmDash authenticates (Contributor and up), core checks the commerce role. */
function route(methods: ("GET" | "POST")[], allow: (role: CommerceRole) => boolean, handler: Handler, extra: { raw?: boolean } = {}) {
	return {
		methods,
		permission: "content:read_drafts" as const,
		...(extra.raw ? { response: "raw" as const } : {}),
		handler: async (ctx: Ctx) => {
			captureEmail(ctx);
			const c = await commerce();
			const user = ctx.user;
			const role = await resolveRole(c.db, user ? { email: user.email, role: user.role, name: user.name } : null);
			const q = new URL(ctx.request.url).searchParams;
			const locale = adminLocale(q.get("lang"), c.settings.locale.defaultLocale);
			if (!user || !role) throw PluginRouteError.forbidden(t(locale, "roles.forbidden"));
			if (!allow(role)) throw new PluginRouteError("FORBIDDEN", t(locale, "roles.forbidden"), 403);
			await touchRole(c.db, user.email).catch(() => undefined);
			try {
				return await handler(c, ctx, { email: user.email, role, actor: user.email, locale }, q, asObject(ctx.input));
			} catch (err) {
				if (isNiagaError(err)) throw new PluginRouteError(err.code.toUpperCase(), err.localize(locale), err.status, { key: err.key, params: err.params, details: err.details });
				// A gateway or carrier refusal is the provider's answer, not a crash: say who answered and what.
				if (isProviderError(err)) throw new PluginRouteError("PROVIDER", t(locale, "provider.failed", { provider: err.provider, error: err.message.slice(0, 200) }), 502, { code: err.code });
				throw err;
			}
		},
	};
}

const anyRole = () => true;
const adminLocale = (lang: string | null, fallback: string) => (lang === "id" ? "id-ID" : lang === "en" ? "en-US" : fallback);
/** Raw routes answer with EmDash's pluginResponse() (a plain Response is refused by EmDash 1.7). */
const download = (body: string | Uint8Array, filename: string, type: string) =>
	pluginResponse({
		headers: { "content-type": type, "content-disposition": `attachment; filename="${filename}"`, "cache-control": "no-store" },
		body: typeof body === "string" ? { kind: "text", value: body } : { kind: "bytes", value: body },
	});

const fulfilmentCtx = (c: Commerce) => ({ settings: c.settings });
const feeCtx = (c: Commerce, me: Caller) => ({ timeZone: c.settings.locale.timeZone, locale: me.locale });
const requireFees = (c: Commerce, me: Caller) => {
	if (!c.settings.feeModule.enabled) throw new PluginRouteError("NOT_FOUND", t(me.locale, "fees.module_off"), 404);
};

async function orderPayment(c: Commerce, db: Db, id: number) {
	const o = await first<{ payment_provider: string | null }>(db, "SELECT payment_provider FROM niaga_orders WHERE id = ?", id);
	return o?.payment_provider ? c.payment(o.payment_provider) : null;
}

async function orderShipping(c: Commerce, db: Db, id: number) {
	const o = await first<{ shipping_provider: string | null }>(db, "SELECT shipping_provider FROM niaga_orders WHERE id = ?", id);
	return c.shipping(o?.shipping_provider ?? null);
}

const routes = {
	me: route(["GET"], anyRole, async (c, _ctx, me) => ({
		email: me.email,
		role: me.role,
		pages: ROLE_PAGES[me.role].filter((p) => p !== "fees" || c.settings.feeModule.enabled),
		store: { name: c.settings.name, locale: c.settings.locale, feeModule: c.settings.feeModule.enabled, lowStockThreshold: c.settings.lowStockThreshold, siteUrl: c.settings.siteUrl },
		providers: registeredProviders(),
	})),

	queue: route(["GET"], anyRole, async (c) => ({
		...(await workQueue(c.db, { lowStockThreshold: c.settings.lowStockThreshold })),
		failedEvents: (await failedDeliveries(c.db)).filter((d) => d.status === "failed").length,
	})),

	orders: route(["GET"], anyRole, async (c, _ctx, me, q) => {
		const f = Object.fromEntries(["tab", "q", "from", "to", "source", "courier", "method", "printed", "payment", "shipping"].map((k) => [k, q.get(k) ?? undefined]).filter(([, v]) => v));
		const tz = c.settings.locale.timeZone;
		const rows = await listOrders(c.db, f, tz);
		return { tab: resolveTab(f.tab).key, counts: await tabCounts(c.db, f, tz), couriers: await courierOptions(c.db), rows: rows.map((r) => ({ ...r, next: nextStep(r) })) };
	}),

	order: route(["GET"], anyRole, async (c, _ctx, me, q) => {
		const d = await orderDetail(c.db, num(q.get("id")));
		if (!d) throw PluginRouteError.notFound();
		const shipments = d.shipments as { status: string; waybill: string | null; label_printed_at: string | null }[];
		const live = shipments.filter((s) => !["cancelled", "rejected"].includes(s.status)).at(-1);
		// Timeline lines are stored as key and params, so they read in the admin's language; old rows keep their text.
		const events = (d.events as { type: string; key: string | null; params: string | null; message: string; actor: string | null; created_at: string }[]).map(({ key, params, ...e }) => ({
			...e,
			message: key ? t(me.locale, key as MessageKey, params ? (JSON.parse(params) as Record<string, string | number>) : {}) : e.message,
		}));
		return { ...d, events, next: nextStep({ status: String(d.order.status), waybill: live?.waybill ?? null, printed_at: live?.label_printed_at ?? null, shipment_status: live?.status ?? null }) };
	}),

	/** The carrier label data of the live shipment (fetched from the carrier once, then kept), for printing by hand. */
	"order/label": route(["GET"], anyRole, async (c, _ctx, me, q) => {
		const doc = await createDocumentSource({ db: () => c.db, settings: () => c.settings, shipping: (id) => c.shipping(id) }).shipment(String(num(q.get("id"))));
		if (!doc) throw PluginRouteError.notFound();
		return doc;
	}),

	"orders/action": route(["POST"], anyRole, async (c, _ctx, me, _q, b) => {
		const ids = idsFrom(b.ids ?? b.id);
		const action = str(b.action);
		const ctx = fulfilmentCtx(c);
		const locale = me.locale;
		const results: { id: number; ok: boolean; message?: string }[] = [];
		const each = async (fn: (id: number) => Promise<{ ok: boolean; message?: string }>) => {
			for (const id of ids) {
				try {
					results.push({ id, ...(await fn(id)) });
				} catch (err) {
					results.push({ id, ok: false, message: isNiagaError(err) ? err.localize(locale) : String((err as Error)?.message ?? err).slice(0, 200) });
				}
			}
		};
		switch (action) {
			case "book":
				await each(async (id) => {
					const ship = await orderShipping(c, c.db, id);
					if (!ship) return { ok: false, message: t(locale, "shipment.no_provider") };
					const r = await bookShipment(c.db, ship, id, { ...ctx, actor: me.actor });
					return r.ok ? { ok: true, message: r.waybill } : { ok: false, message: t(locale, r.key, r.params) };
				});
				break;
			case "packing":
				await each(async (id) => ({ ok: (await markPacking(c.db, [id], me.actor, { locale })) > 0 }));
				break;
			case "handover":
				await each(async (id) => ({ ok: (await markHandedOver(c.db, [id], me.actor, ctx)) > 0 }));
				break;
			case "complete":
				await each(async (id) => ({ ok: await markCompleted(c.db, id, me.actor, { locale }) }));
				break;
			case "cancel":
				await each(async (id) => ({ ok: await cancelOrder(c.db, id, str(b.reason), me.actor, { settings: c.settings, payment: await orderPayment(c, c.db, id) }) }));
				break;
			case "recheck":
				await each(async (id) => {
					const p = await orderPayment(c, c.db, id);
					if (!p) return { ok: false };
					const r = await reconcilePayment(c.db, p, id, { settings: c.settings, actor: me.actor });
					return { ok: true, message: r.result };
				});
				break;
			case "printed":
				await each(async (id) => {
					const s = await first<{ id: number }>(c.db, "SELECT id FROM niaga_shipments WHERE order_id = ? AND kind != 'return' AND status NOT IN ('cancelled','rejected') ORDER BY id DESC LIMIT 1", id);
					if (!s) return { ok: false };
					await recordLabelPrint(c.db, s.id);
					return { ok: true };
				});
				break;
			case "cancel_shipment":
				await each(async (id) => {
					const s = await first<{ id: number; provider: string }>(c.db, "SELECT id, provider FROM niaga_shipments WHERE order_id = ? AND kind != 'return' AND status NOT IN ('cancelled','rejected') ORDER BY id DESC LIMIT 1", id);
					if (!s) return { ok: false };
					return { ok: await cancelShipment(c.db, await c.shipping(s.provider), s.id, str(b.reason), me.actor, ctx) };
				});
				break;
			default:
				throw PluginRouteError.badRequest(`unknown action ${action}`);
		}
		c.dispatch().catch(() => undefined);
		return { results };
	}),

	"orders/address": route(["POST"], anyRole, async (c, _ctx, me, _q, b) => {
		const r = await updateShippingAddress(c.db, num(b.id), { recipient: str(b.recipient), phone: str(b.phone), line1: str(b.line1) }, me.actor, fulfilmentCtx(c));
		return r.ok ? r : { ok: false, message: t(me.locale, r.key) };
	}),

	returns: route(["GET"], anyRole, async (c, _ctx, _me, q) => ({ rows: await listReturns(c.db, (q.get("status") as "open" | "closed" | null) ?? "open") })),

	"returns/action": route(["POST"], anyRole, async (c, _ctx, me, _q, b) => {
		const ctx = fulfilmentCtx(c);
		const action = str(b.action);
		if (action === "open") return { id: await openReturn(c.db, num(b.orderId), b.kind === "failed_delivery" ? "failed_delivery" : "return", str(b.reason), me.actor, ctx) };
		if (action === "restock") return { ok: await restockReturn(c.db, num(b.id), me.actor, ctx) };
		if (action === "resolve") {
			const rc = await first<{ order_id: number }>(c.db, "SELECT order_id FROM niaga_returns WHERE id = ?", num(b.id));
			if (!rc) throw PluginRouteError.notFound();
			await resolveReturn(
				c.db,
				{ shipping: await orderShipping(c, c.db, rc.order_id), payment: await orderPayment(c, c.db, rc.order_id) },
				num(b.id),
				{ resolution: str(b.resolution) as never, ...(b.refundAmount != null ? { refundAmount: num(b.refundAmount) } : {}), ...(b.note ? { note: str(b.note) } : {}) },
				me.actor,
				ctx,
			);
			c.dispatch().catch(() => undefined);
			return { ok: true };
		}
		throw PluginRouteError.badRequest(`unknown action ${action}`);
	}),

	products: route(["GET"], anyRole, async (c, _ctx, _me, q) => ({
		rows: await adminProducts(c.db, { q: q.get("q") ?? undefined, status: q.get("status") ?? undefined, lowStock: q.get("stock") === "low", threshold: c.settings.lowStockThreshold }),
		categories: await listCategories(c.db),
	})),

	product: route(["GET"], anyRole, async (c, _ctx, me, q) => {
		const sheet = await productSheet(c.db, num(q.get("id")));
		if (!sheet) throw PluginRouteError.notFound();
		return sheet;
	}),

	"product/save": route(["POST"], anyRole, async (c, _ctx, me, _q, b) => ({
		id: await saveProduct(c.db, b.id ? num(b.id) : null, asObject(b.fields) as never, { actor: me.actor, currency: c.settings.locale.currency }),
	})),

	"product/variants": route(["POST"], anyRole, async (c, _ctx, me, _q, b) => {
		const r = await saveVariantEdits(c.db, num(b.productId), (Array.isArray(b.edits) ? b.edits : []) as never, { actor: me.actor, ...(b.note ? { note: str(b.note) } : {}) });
		const locale = me.locale;
		return { ...r, errors: r.errors.map((e) => ({ ...e, message: `${e.sku ? `${e.sku}: ` : ""}${t(locale, e.key, e.params)}` })) };
	}),

	"product/axes": route(["POST"], anyRole, async (c, _ctx, me, _q, b) =>
		saveOptionAxes(c.db, num(b.productId), (Array.isArray(b.axes) ? b.axes : []) as never, { actor: me.actor, renames: (Array.isArray(b.renames) ? b.renames : []) as never }),
	),

	"product/media": route(["POST"], anyRole, async (c, _ctx, me, _q, b) => {
		await setProductMedia(c.db, num(b.productId), (Array.isArray(b.media) ? b.media : []) as never, { actor: me.actor });
		return { ok: true };
	}),

	categories: route(["GET"], anyRole, async (c) => ({ rows: await listCategories(c.db) })),
	"categories/save": route(["POST"], canManageStore, async (c, _ctx, _me, _q, b) => ({ id: await saveCategory(c.db, b as never) })),

	import: route(["POST"], canManageStore, async (c, _ctx, me, q, b) =>
		importCatalog(c.db, b as never, { actor: me.actor, stock: q.get("stock") === "keep" ? "keep" : "set", currency: c.settings.locale.currency }),
	),

	vouchers: route(["GET"], anyRole, async (c) => ({ rows: await listBatches(c.db) })),
	"vouchers/create": route(["POST"], canManageStore, async (c, _ctx, _me, _q, b) => {
		const r = await createBatch(c.db, { ...(asObject(b.batch) as unknown as NewBatch), currency: c.settings.locale.currency }, { count: num(b.count) || 1, ...(b.fixedCode ? { fixedCode: str(b.fixedCode) } : {}), ...(b.prefix ? { prefix: str(b.prefix) } : {}) });
		return { batchId: r.batchId, codes: r.codes.length };
	}),
	"vouchers/status": route(["POST"], canManageStore, async (c, _ctx, _me, _q, b) => {
		await setBatchStatus(c.db, num(b.batchId), str(b.status) as never);
		return { ok: true };
	}),
	"vouchers/csv": route(
		["GET"],
		anyRole,
		async (c, _ctx, _me, q) => download(await batchCsv(c.db, num(q.get("batch")), { siteUrl: c.settings.siteUrl, landingPath: c.settings.paths.voucher, locale: c.settings.locale.defaultLocale }), `vouchers-${num(q.get("batch"))}.csv`, "text/csv; charset=utf-8"),
		{ raw: true },
	),

	settings: route(["GET"], canManageStore, async (c, _ctx, me) => ({
		settings: c.settings,
		...(c.settings.feeModule.enabled && canSeeFees(me.role) ? { operator: await operatorIdentity(c.db), billing: await billingSettings(c.db) } : {}),
		providers: registeredProviders(),
	})),
	"settings/save": route(["POST"], canManageStore, async (c, _ctx, me, _q, b) => {
		const patch = asObject(b.patch);
		if (!canSeeFees(me.role)) delete patch.feeModule; // the fee module switch is the operator's
		const saved = await updateStoreSettings(c.db, patch as never, me.actor, (hostOptions().store ?? {}) as never);
		forgetSettings();
		if (canSeeFees(me.role) && b.operator) await saveOperatorIdentity(c.db, asObject(b.operator) as never, me.actor);
		if (canSeeFees(me.role) && b.billing) await saveBillingSettings(c.db, asObject(b.billing) as never, me.actor);
		return { settings: saved };
	}),

	roles: route(["GET"], canManageRoles, async (c) => ({ rows: await listRoles(c.db) })),
	"roles/save": route(["POST"], canManageRoles, async (c, _ctx, me, _q, b) => {
		await setRole(c.db, { email: str(b.email), role: str(b.role), active: b.active !== false, name: b.name ? str(b.name) : null }, me.actor);
		return { rows: await listRoles(c.db) };
	}),

	reports: route(["GET"], canSeeSales, async (c, _ctx, me, q) => {
		const ctx = { ...feeCtx(c, me) };
		const r = resolveRange({ range: q.get("range"), from: q.get("from"), to: q.get("to") }, ctx);
		const report = await salesReport(c.db, r, ctx);
		return { range: r, ...report, prevProducts: Object.fromEntries(report.prevProducts), prevVariants: Object.fromEntries(report.prevVariants) };
	}),
	"reports/csv": route(
		["GET"],
		canSeeSales,
		async (c, _ctx, me, q) => {
			const ctx = feeCtx(c, me);
			const r = resolveRange({ range: q.get("range"), from: q.get("from"), to: q.get("to") }, ctx);
			if (q.get("kind") === "orders") return download(await ordersCsv(c.db, r, ctx), `orders-${r.from}-${r.to}.csv`, "text/csv; charset=utf-8");
			return download(dailyCsv((await salesReport(c.db, r, ctx)).days, ctx), `sales-${r.from}-${r.to}.csv`, "text/csv; charset=utf-8");
		},
		{ raw: true },
	),

	fees: route(["GET"], canSeeFees, async (c, _ctx, me, q) => {
		requireFees(c, me);
		const ctx = feeCtx(c, me);
		const period = resolvePeriod({ period: q.get("period"), from: q.get("from"), to: q.get("to") }, ctx);
		const lines = await loadFeeLines(c.db, period);
		const filtered = sortLines(filterLines(lines, { method: q.get("method") ?? undefined, status: q.get("status") ?? undefined, gateway: q.get("gateway") ?? undefined, q: q.get("q") ?? undefined }), q.get("sort"), q.get("dir"));
		return {
			period,
			summary: summarize(lines),
			page: paginate(filtered, num(q.get("page")) || 1),
			daily: dailySeries(lines, period, ctx),
			methods: methodShare(lines),
			rates: await listRates(c.db),
			statements: await listFeeInvoices(c.db),
		};
	}),
	"fees/csv": route(
		["GET"],
		canSeeFees,
		async (c, _ctx, me, q) => {
			requireFees(c, me);
			const ctx = feeCtx(c, me);
			if (q.get("statement")) {
				const inv = await getFeeInvoice(c.db, num(q.get("statement")));
				if (!inv) throw PluginRouteError.notFound();
				return download(invoiceCsv(inv, ctx), invoiceFileName(inv, "csv", ctx.locale), "text/csv; charset=utf-8");
			}
			const period = resolvePeriod({ period: q.get("period"), from: q.get("from"), to: q.get("to") }, ctx);
			const lines = sortLines(filterLines(await loadFeeLines(c.db, period), { method: q.get("method") ?? undefined, status: q.get("status") ?? undefined, gateway: q.get("gateway") ?? undefined, q: q.get("q") ?? undefined }), q.get("sort"), q.get("dir"));
			return download(linesCsv(lines, ctx), `fees-${period.from}-${period.to}.csv`, "text/csv; charset=utf-8");
		},
		{ raw: true },
	),
	"fees/pdf": route(
		["GET"],
		canSeeFees,
		async (c, _ctx, me, q) => {
			requireFees(c, me);
			const inv = await getFeeInvoice(c.db, num(q.get("statement")));
			if (!inv) throw PluginRouteError.notFound();
			const replaces = inv.replacesId ? await getFeeInvoice(c.db, inv.replacesId) : null;
			const { renderFeeInvoicePdf } = await import("./server/fees/pdf.js");
			const ctx = feeCtx(c, me);
			return download(await renderFeeInvoicePdf(inv, { ...ctx, replacesNumber: replaces?.number ?? null }), invoiceFileName(inv, "pdf", ctx.locale), "application/pdf");
		},
		{ raw: true },
	),
	"fees/rates": route(["POST"], canSeeFees, async (c, _ctx, me, _q, b) => {
		requireFees(c, me);
		return addRates(c.db, b as never, me.actor, { timeZone: c.settings.locale.timeZone });
	}),
	"fees/preview": route(["GET"], canSeeFees, async (c, _ctx, me, q) => {
		requireFees(c, me);
		const p = await previewFeeInvoice(c.db, str(q.get("from")), str(q.get("to")), invoiceCtx(c));
		return { summary: p.summary, lines: p.lines.length, overlap: p.overlap, periodOpen: p.periodOpen, label: p.label };
	}),
	"fees/issue": route(["POST"], canSeeFees, async (c, _ctx, me, _q, b) => {
		requireFees(c, me);
		return issueFeeInvoice(c.db, { from: str(b.from), to: str(b.to), notes: b.notes ? str(b.notes) : null, replacesId: b.replacesId ? num(b.replacesId) : null, actor: me.actor }, invoiceCtx(c));
	}),
	"fees/status": route(["POST"], canSeeFees, async (c, _ctx, me, _q, b) => {
		requireFees(c, me);
		return setFeeInvoiceStatus(c.db, num(b.id), str(b.status) as never, me.actor, { reason: str(b.reason) });
	}),

	events: route(["GET"], canManageStore, async (c) => ({ failed: await failedDeliveries(c.db), recent: await latestEvents(c.db, 30) })),
	"events/retry": route(["POST"], canManageStore, async (c, _ctx, _me, _q, b) => redeliver(c.db, c.subscribers(), str(b.eventId), str(b.subscriber))),

	"maintenance/run": route(["POST"], canManageStore, async (c, _ctx, _me, _q, b) => {
		if (b.task === "two_hours") return everyTwoHours(c);
		if (b.task === "daily") return daily(c);
		return everyMinute(c);
	}),
};

const invoiceCtx = (c: Commerce) => ({
	timeZone: c.settings.locale.timeZone,
	locale: c.settings.locale.defaultLocale,
	currency: c.settings.locale.currency,
	prefix: c.settings.feeModule.statementPrefix,
	storeName: c.settings.name,
});

export function createPlugin(options: NiagaCommerceOptions = {}) {
	configureHost(options);
	// Print plugins (emdash-niaga-autoprint) read order documents and carrier labels through the shared registry.
	registry().documentSource = createDocumentSource({
		db: readyDb,
		settings: async () => storeSettings(await readyDb()),
		shipping: async (id) => (await commerce()).shipping(id),
	});
	return definePlugin({
		id: PLUGIN_ID,
		version: PLUGIN_VERSION,
		displayName: "Niaga Commerce",
		description: "Products, stock, cart and checkout, orders, returns, vouchers and reports for an EmDash store.",
		capabilities: ["email:send"],
		hooks: {
			"plugin:activate": async (_event, ctx) => {
				for (const task of Object.values(CRON_TASKS)) await ctx.cron?.schedule(task.name, { schedule: task.schedule });
			},
			cron: async (event, ctx) => {
				captureEmail(ctx);
				const c = await commerce();
				if (event.name === CRON_TASKS.minute.name) await everyMinute(c);
				else if (event.name === CRON_TASKS.twoHours.name) await everyTwoHours(c);
				else if (event.name === CRON_TASKS.daily.name) await daily(c);
			},
		},
		routes: routes as never,
		admin: { pages: ADMIN_PAGES, widgets: [{ id: "today", size: "half", title: "Niaga" }] },
	});
}

export default createPlugin;

export { DEFAULT_SETTINGS, deepMerge, validateSettings, type StoreSettings, type MessageKey };
