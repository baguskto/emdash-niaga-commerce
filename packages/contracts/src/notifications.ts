/**
 * NotificationChannel: how core reaches buyers by email, WhatsApp or SMS without locking into one vendor.
 *
 * Lives in the core repository (not a fifth repo). Email ships in core (Cloudflare Email Service or any SMTP-like
 * transport through EmDash's `email:deliver` hook). WhatsApp is a channel implementation a store adds: Meta's
 * WhatsApp Cloud API first, any business solution provider later, all behind this interface.
 *
 * WhatsApp rules that shape the contract:
 * - business-initiated messages need a pre-approved template; free text is allowed only inside the 24-hour
 *   customer service window, so `TemplateMessage` is the primary shape;
 * - templates have a category (utility for receipts and shipping updates, marketing for abandoned-cart reminders,
 *   priced differently), so every message type declares its category;
 * - marketing needs recorded opt-in; core stores consent per contact and channel and never sends without it.
 */
import type { MessageKey, PhoneE164, ProviderInfo, ProviderRuntime } from "./common.js";

/** Message types core emits. Each maps to one template per channel and locale in the channel's settings. */
export type NotificationType =
	| "order.receipt"
	| "payment.reminder"
	| "order.shipped"
	| "order.delivered"
	| "order.cancelled"
	| "refund.issued"
	| "review.request"
	| "cart.reminder"
	| "back_in_stock"
	| "account.sign_in_link";

export type MessageCategory = "utility" | "marketing" | "authentication";

/** Which messages need which consent. Core enforces it before calling a channel. */
export const MESSAGE_CATEGORY: Readonly<Record<NotificationType, MessageCategory>> = {
	"order.receipt": "utility",
	"payment.reminder": "utility",
	"order.shipped": "utility",
	"order.delivered": "utility",
	"order.cancelled": "utility",
	"refund.issued": "utility",
	"review.request": "marketing",
	"cart.reminder": "marketing",
	back_in_stock: "marketing",
	"account.sign_in_link": "authentication",
};

export interface Recipient {
	name?: string;
	email?: string;
	phone?: PhoneE164;
	locale: string;
	/** Consent recorded by core: which categories this contact agreed to on this channel. */
	consent: MessageCategory[];
}

/** Language-neutral payload; the channel renders it with its own template for the recipient's locale. */
export interface NotificationMessage {
	/** Idempotency key: "<type>:<orderCode>" or "cart.reminder:<cartId>:<n>". A channel must not send a key twice. */
	id: string;
	type: NotificationType;
	recipient: Recipient;
	/** Values the templates use: order code, total (already formatted for the locale), links. */
	params: Record<string, string>;
	/** Signed links (order page with token, cart restore link). Never a bare id. */
	links?: Record<string, string>;
}

export type SendResult =
	| { status: "sent"; providerMessageId: string }
	| { status: "skipped"; reason: "no_consent" | "no_address" | "no_template" | "disabled" | "duplicate" }
	| { status: "failed"; error: MessageKey; retryable: boolean };

export interface NotificationChannel extends ProviderInfo {
	readonly kind: "notification";
	readonly medium: "email" | "whatsapp" | "sms";
	/** Message types this channel has templates for (per locale), as configured in its settings. */
	supports(type: NotificationType, locale: string): boolean;
	send(rt: ProviderRuntime, message: NotificationMessage): Promise<SendResult>;
}
