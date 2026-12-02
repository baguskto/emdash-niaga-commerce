/**
 * Notifications. Core ships an email NotificationChannel (contracts notifications.ts) that sends through EmDash's email
 * pipeline (`ctx.email.send`, whichever provider the site configured), and a subscriber that turns commerce events into
 * buyer messages: receipt on order.paid, shipped on shipment.booked, delivered, cancelled by the store, refund issued.
 * A WhatsApp channel (phase 6) registers through the same contract and is picked up without changes here.
 *
 * Every message has an idempotency key ("order.receipt:FQ-...") claimed in niaga_notifications before sending, so an
 * event delivered twice never sends twice, and a failed send is retried by the event dispatcher.
 */
import {
	CONTRACT_VERSION,
	MESSAGE_CATEGORY,
	type CommerceEvent,
	type EventSubscription,
	type NotificationChannel,
	type NotificationMessage,
	type NotificationType,
	type SendResult,
} from "emdash-niaga-commerce-contracts";
import { first, run, type Db } from "./db.js";
import { formatMoney, t, type MessageKey } from "./i18n.js";
import { orderPageUrl } from "./checkout.js";
import { getOrder, type Order } from "./orders.js";
import type { Bound } from "./providers.js";
import type { StoreSettings } from "./settings.js";
import { nowIso } from "./time.js";

export interface EmailMessage {
	to: string;
	subject: string;
	text: string;
	html?: string;
	replyTo?: string;
}

export type EmailSend = (message: EmailMessage) => Promise<void>;

export const EMAIL_TYPES: NotificationType[] = ["order.receipt", "order.shipped", "order.delivered", "order.cancelled", "refund.issued"];

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Subject and text for a message type in a locale, from the catalogues ("email.order.receipt.subject"). */
export function renderEmail(type: NotificationType, locale: string, params: Record<string, string>, links: Record<string, string> = {}) {
	const p = { ...params, ...links };
	const subject = t(locale, `email.${type}.subject` as MessageKey, p);
	const text = t(locale, `email.${type}.body` as MessageKey, p);
	const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#1a1a1a">${text
		.split("\n\n")
		.map((para) => `<p>${escapeHtml(para).replace(/\n/g, "<br>").replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</p>`)
		.join("")}</body></html>`;
	return { subject, text, html };
}

/** The email channel. `send` is EmDash's ctx.email.send in the plugin runtime and a recorder in tests. */
export function createEmailChannel(opts: { send: EmailSend | null; replyTo?: string | null }): NotificationChannel {
	return {
		kind: "notification",
		medium: "email",
		id: "email",
		label: "Email",
		contract: `^${CONTRACT_VERSION}`,
		countries: [],
		credentialFields: [],
		async checkConnection() {
			return opts.send ? { ok: true, message: { key: "notify.email.ready" } } : { ok: false, message: { key: "notify.email.not_configured" } };
		},
		supports: (type) => EMAIL_TYPES.includes(type),
		async send(_rt, message: NotificationMessage): Promise<SendResult> {
			if (!opts.send) return { status: "skipped", reason: "disabled" };
			if (!EMAIL_TYPES.includes(message.type)) return { status: "skipped", reason: "no_template" };
			const to = message.recipient.email;
			if (!to) return { status: "skipped", reason: "no_address" };
			if (!message.recipient.consent.includes(MESSAGE_CATEGORY[message.type])) return { status: "skipped", reason: "no_consent" };
			const rendered = renderEmail(message.type, message.recipient.locale, message.params, message.links);
			try {
				await opts.send({ to, ...rendered, ...(opts.replyTo ? { replyTo: opts.replyTo } : {}) });
				return { status: "sent", providerMessageId: message.id };
			} catch (err) {
				return { status: "failed", error: { key: "notify.email.failed", params: { error: String((err as Error)?.message ?? err).slice(0, 120) } }, retryable: true };
			}
		},
	};
}

export interface NotifyDeps {
	db: Db;
	settings: StoreSettings;
	channels: Bound<NotificationChannel>[];
	now?: () => string;
}

/**
 * Sends one message on every channel that supports it, each at most once. Throws when a channel failed with a
 * retryable error, so the event dispatcher retries the event later.
 */
export async function notify(deps: NotifyDeps, message: NotificationMessage, orderId: number | null): Promise<Record<string, SendResult["status"] | "duplicate">> {
	const now = deps.now?.() ?? nowIso();
	const out: Record<string, SendResult["status"] | "duplicate"> = {};
	let retry: string | null = null;
	for (const ch of deps.channels) {
		if (!ch.provider.supports(message.type, message.recipient.locale)) continue;
		const claim = await run(
			deps.db,
			`INSERT INTO niaga_notifications (id, channel, type, order_id, recipient, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'sending', ?, ?)
			 ON CONFLICT(id, channel) DO UPDATE SET status = 'sending', updated_at = excluded.updated_at WHERE niaga_notifications.status = 'failed'`,
			message.id,
			ch.provider.id,
			message.type,
			orderId,
			message.recipient.email ?? message.recipient.phone ?? null,
			now,
			now,
		);
		if (!(claim.meta?.changes ?? 0)) {
			out[ch.provider.id] = "duplicate";
			continue;
		}
		const r = await ch.provider.send(ch.rt, message);
		out[ch.provider.id] = r.status;
		await run(
			deps.db,
			"UPDATE niaga_notifications SET status = ?, provider_message_id = ?, error = ?, updated_at = ? WHERE id = ? AND channel = ?",
			r.status,
			r.status === "sent" ? r.providerMessageId : null,
			r.status === "failed" ? t("en", r.error.key as MessageKey, r.error.params) : r.status === "skipped" ? r.reason : null,
			now,
			message.id,
			ch.provider.id,
		);
		if (r.status === "failed" && r.retryable) retry = `${ch.provider.id}: ${t("en", r.error.key as MessageKey, r.error.params)}`;
	}
	if (retry) throw new Error(retry);
	return out;
}

function baseParams(o: Order, settings: StoreSettings) {
	return {
		store: settings.name,
		name: o.customer_name,
		code: o.code,
		total: formatMoney(o.total, o.currency, o.locale),
	};
}

/** The buyer message for an event, or null when the event does not notify the buyer. */
export async function messageFor(db: Db, settings: StoreSettings, e: CommerceEvent): Promise<{ message: NotificationMessage; orderId: number } | null> {
	const orderId = "orderId" in e.data ? Number((e.data as { orderId: string }).orderId) : NaN;
	if (!Number.isInteger(orderId)) return null;
	const o = await getOrder(db, orderId);
	if (!o) return null;
	const recipient = { name: o.customer_name, ...(o.customer_email ? { email: o.customer_email } : {}), phone: o.customer_phone, locale: o.locale, consent: ["utility" as const] };
	const links = { order: orderPageUrl(settings, o.code, o.access_token) };
	const params: Record<string, string> = baseParams(o, settings);
	let type: NotificationType;
	let id: string;
	switch (e.type) {
		case "order.paid":
			type = "order.receipt";
			id = `order.receipt:${o.code}`;
			params.invoice = o.invoice_no ?? "";
			break;
		case "shipment.booked": {
			if (e.data.kind === "return") return null;
			const s = await first<{ waybill: string | null; tracking_url: string | null }>(db, "SELECT waybill, tracking_url FROM niaga_shipments WHERE id = ?", Number(e.data.shipmentId));
			type = "order.shipped";
			id = `order.shipped:${o.code}:${e.data.shipmentId}`;
			params.courier = o.courier_label ?? o.courier_code ?? "";
			params.waybill = s?.waybill ?? e.data.waybill ?? "-";
			break;
		}
		case "shipment.status":
			if (e.data.status !== "delivered") return null;
			type = "order.delivered";
			id = `order.delivered:${o.code}`;
			break;
		case "order.cancelled":
			// Only a cancel by the store: a buyer whose invoice failed already saw the error on the checkout page.
			if (e.actor === "system" || e.actor === "buyer") return null;
			type = "order.cancelled";
			id = `order.cancelled:${o.code}`;
			params.reason = e.data.reason;
			break;
		case "refund.recorded":
			type = "refund.issued";
			id = `refund.issued:${e.data.refundId}`;
			params.amount = formatMoney(e.data.amount.amount, e.data.amount.currency, o.locale);
			break;
		default:
			return null;
	}
	return { message: { id, type, recipient, params, links }, orderId };
}

/** Core's own subscriber: buyer notifications. Registered next to the plugins' subscriptions in the dispatcher. */
export function notificationSubscriber(deps: () => Promise<NotifyDeps> | NotifyDeps): EventSubscription {
	return {
		subscriber: "niaga-commerce:notifications",
		types: ["order.paid", "shipment.booked", "shipment.status", "order.cancelled", "refund.recorded"],
		maxAttempts: 6,
		async handle(event) {
			const d = await deps();
			if (!d.settings.notifications.email && d.channels.every((c) => c.provider.medium === "email")) return;
			const m = await messageFor(d.db, d.settings, event as CommerceEvent);
			if (m) await notify(d, m.message, m.orderId);
		},
	};
}
