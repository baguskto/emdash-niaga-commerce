/**
 * PaymentProvider: the seam between core (orders, totals, fees ledger) and a payment plugin (Mayar first).
 *
 * Shaped by FaRaQueen's proven flow (app/src/lib/providers/types.ts, checkout.ts, orders.ts, webhooks.ts,
 * mayar-fees.ts):
 *   1. core places the order and reserves stock in one D1 batch, THEN asks the provider for an invoice;
 *      no invoice means core releases the reservation at once;
 *   2. a webhook is only a trigger unless it is body-signed: core re-reads the payment from the provider
 *      (`getPayment`) and compares the amount before an order counts as paid;
 *   3. the cron re-checks open invoices before expiring them, so a missed webhook never loses a paid order;
 *   4. the actual gateway fee arrives later than the payment (Mayar reports it only in its transactions list),
 *      so fees are fetched in bulk and stored next to an estimate that is always labelled as such.
 * Persistence, idempotency and the order state machine stay in core. A provider is a stateless adapter.
 */
import type { Address, MessageKey, Money, PhoneE164, ProviderInfo, ProviderRuntime, RawWebhook, WebhookVerdict } from "./common.js";

/** Families core and the fee estimator understand. A provider maps its own channel names onto these. */
export type PaymentMethodFamily =
	| "qris"
	| "virtual_account"
	| "ewallet"
	| "card"
	| "retail_outlet"
	| "paylater"
	| "bank_transfer"
	| "other";

export interface PaymentCapabilities {
	/** "api": `refund()` moves money. "manual": core records an off-gateway refund (Mayar today). "none". */
	refunds: "api" | "manual" | "none";
	/** Partial refunds through the API. */
	partialRefunds: boolean;
	/** `cancelInvoice()` closes an unpaid invoice so a late payment cannot land (FaRaQueen audit L4). */
	cancelInvoice: boolean;
	/** The provider honours `expiresAt`. Mayar does not, so core must accept late payments (audit H2). */
	honoursExpiry: boolean;
	/** `listActualFees()` reports the real deducted fee per transaction. */
	actualFees: boolean;
	/** Invoice lines may be negative (discount and free-shipping lines). Mayar: yes. */
	negativeLines: boolean;
	/** Recurring charges for memberships and subscriptions (later phase; Mayar membership API). */
	recurring: boolean;
	/** One payment split across several payout accounts (multi-vendor, later phase; not Mayar today). */
	splits: boolean;
	/** Where the buyer pays. v1 is hosted only. */
	checkoutStyles: ("hosted" | "on_page")[];
}

export interface InvoiceLine {
	/** Already localised by core. */
	description: string;
	quantity: number;
	/** Unit price; negative for discount lines when `negativeLines` is true. */
	unitPrice: Money;
	kind: "product" | "shipping" | "discount" | "fee" | "tax";
	sku?: string;
}

export interface CreateInvoiceInput {
	/** Core's order code, e.g. "FQ-261130-Q349". Unique per store, safe to show to buyers. */
	orderCode: string;
	/**
	 * Idempotency key for this attempt (order code plus attempt number). A provider that supports idempotency
	 * passes it on; one that does not (Mayar) relies on core never calling twice for the same attempt.
	 */
	idempotencyKey: string;
	/** Sum of `lines`. Core checks the equality before calling; the provider must not re-price. */
	amount: Money;
	lines: InvoiceLine[];
	customer: { name: string; phone: PhoneE164; email?: string };
	/** Shipping address, for providers that show it or need it for risk checks. */
	shippingAddress?: Address;
	/** Free text for the provider dashboard. The provider may prefix a routing marker (Mayar shared account). */
	description: string;
	/** When the reservation ends. A provider without `honoursExpiry` still receives it for display. */
	expiresAt: string;
	/** Where the provider sends the buyer after paying (the order page with its access token). */
	returnUrl: string;
	/** Restrict the hosted page to these families when the provider supports it. */
	preferredMethods?: PaymentMethodFamily[];
	locale: string;
	metadata?: Record<string, string>;
}

export interface CreatedInvoice {
	/** Provider's invoice id; core stores it and uses it for every later call. */
	invoiceId: string;
	/** Provider's transaction id when known at creation (Mayar returns one); used to match actual fees. */
	transactionId?: string;
	/** Hosted payment page. */
	paymentUrl: string;
	expiresAt?: string;
	/** Stored as JSON for support; core strips anything that looks like a credential before storing. */
	raw?: unknown;
}

export type PaymentStatus = "open" | "paid" | "expired" | "cancelled" | "failed" | "refunded" | "partially_refunded";

export interface PaymentSnapshot {
	invoiceId: string;
	status: PaymentStatus;
	/** Amount the provider says was charged. Core compares it with the order total before marking paid. */
	amount: Money;
	method?: { family: PaymentMethodFamily; channel: string };
	paidAt?: string;
	transactionId?: string;
	raw?: unknown;
}

export interface RefundInput {
	invoiceId: string;
	transactionId?: string;
	/** Caller-unique id for this refund; used as the provider idempotency key. */
	refundId: string;
	amount: Money;
	reason?: string;
}

export interface RefundResult {
	providerRefundId: string;
	status: "pending" | "succeeded" | "failed";
	amount: Money;
}

/** One actual gateway fee as the provider reports it. */
export interface ActualFee {
	transactionId: string;
	invoiceId?: string;
	/** Amount the transaction was for, so core can refuse a fee that belongs to a different amount. */
	grossAmount: Money;
	total: Money;
	/** e.g. [{ kind: "platform", amount }, { kind: "channel", amount }] (Mayar: mayar_fee, xendit_fee). */
	parts: { kind: "platform" | "channel" | "tax" | "other"; label: string; amount: Money }[];
	method?: { family: PaymentMethodFamily; channel: string };
	settledAt?: string;
}

/** Normalised webhook content. For `trust: "token"` every field is a hint that core verifies with getPayment. */
export type PaymentWebhookEvent =
	| { type: "payment.updated"; eventId: string; invoiceId?: string; orderCode?: string; statusHint?: PaymentStatus }
	| { type: "refund.updated"; eventId: string; providerRefundId: string; status: RefundResult["status"] }
	| { type: "reminder"; eventId: string; invoiceId?: string; orderCode?: string }
	| { type: "test"; eventId: string }
	| { type: "ignored"; eventId: string; providerEventType: string };

export interface PaymentProvider extends ProviderInfo {
	readonly kind: "payment";
	readonly capabilities: PaymentCapabilities;
	readonly currencies: string[];
	/** Request headers the webhook route must pass through (lower case). */
	readonly webhookHeaders: string[];

	createInvoice(rt: ProviderRuntime, input: CreateInvoiceInput): Promise<CreatedInvoice>;
	/** Authoritative state read back from the provider. Called on webhooks, by the cron and by "Re-check". */
	getPayment(rt: ProviderRuntime, invoiceId: string): Promise<PaymentSnapshot>;
	/** Authenticates a delivery from the raw body. Must use constant-time comparison. */
	verifyWebhook(rt: ProviderRuntime, webhook: RawWebhook): Promise<WebhookVerdict>;
	/** Pure mapping of a verified delivery; `eventId` must be stable across the provider's retries. */
	parseWebhook(rt: ProviderRuntime, webhook: RawWebhook): PaymentWebhookEvent;
	/** Only when `capabilities.cancelInvoice`. */
	cancelInvoice?(rt: ProviderRuntime, invoiceId: string): Promise<void>;
	/** Only when `capabilities.refunds === "api"`. */
	refund?(rt: ProviderRuntime, input: RefundInput): Promise<RefundResult>;
	/** Only when `capabilities.actualFees`. Paged by time; core matches on transactionId and grossAmount. */
	listActualFees?(rt: ProviderRuntime, range: { from: string; to: string; cursor?: string }): Promise<{ fees: ActualFee[]; cursor?: string }>;
	/**
	 * Fee estimate used until the actual fee is known. Core stores the rate table per order at payment time
	 * (FaRaQueen order_fees), so changing settings never rewrites a paid order.
	 */
	estimateFee(rt: ProviderRuntime, input: { amount: Money; method?: PaymentMethodFamily }): { total: Money; basis: MessageKey };
}

const PAYMENT_STATUS_KEYS: Record<PaymentStatus, true> = {
	open: true,
	paid: true,
	expired: true,
	cancelled: true,
	failed: true,
	refunded: true,
	partially_refunded: true,
};

/** Every PaymentStatus, for validation and admin filters. The Record above keeps it exhaustive at compile time. */
export const PAYMENT_STATUSES = Object.keys(PAYMENT_STATUS_KEYS) as PaymentStatus[];

const PAYMENT_METHOD_FAMILY_KEYS: Record<PaymentMethodFamily, true> = {
	qris: true,
	virtual_account: true,
	ewallet: true,
	card: true,
	retail_outlet: true,
	paylater: true,
	bank_transfer: true,
	other: true,
};

/** Every PaymentMethodFamily. */
export const PAYMENT_METHOD_FAMILIES = Object.keys(PAYMENT_METHOD_FAMILY_KEYS) as PaymentMethodFamily[];
