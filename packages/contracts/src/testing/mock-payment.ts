/**
 * MockPaymentProvider: a complete PaymentProvider with no vendor behind it, for core tests and local development
 * (FaRaQueen's MockMayar and FakeMayar in one). State lives in the instance, so it survives only as long as the
 * isolate; that is fine for tests and `astro dev`, never for production.
 *
 * Test controls: `pay()`, `expire()`, `failCreate`, `failGet`, and `webhook()` to build a delivery that core's webhook
 * route can be fed with. Like a real gateway it needs a credential (`webhookToken`, standing in for an API key), and the
 * setting `mockFailStatus` makes every call fail as if the vendor had answered that HTTP status.
 *
 * Verification is by token in the `x-mock-token` header against the `webhookToken` credential, so it has the same trust
 * level as Mayar (`token`): core must re-read the payment with `getPayment`.
 */
import { CONTRACT_VERSION, ProviderError, constantTimeEqual, errorCodeForStatus, percentOf, stableHash } from "../common.js";
import type { ConnectionCheck, MessageKey, Money, ProviderRuntime, RawWebhook, WebhookVerdict } from "../common.js";
import type {
	ActualFee,
	CreateInvoiceInput,
	CreatedInvoice,
	PaymentCapabilities,
	PaymentMethodFamily,
	PaymentProvider,
	PaymentSnapshot,
	PaymentStatus,
	PaymentWebhookEvent,
	RefundInput,
	RefundResult,
} from "../payment.js";

export interface MockInvoice {
	invoiceId: string;
	transactionId: string;
	input: CreateInvoiceInput;
	status: PaymentStatus;
	paidAmount?: number;
	method?: { family: PaymentMethodFamily; channel: string };
	paidAt?: string;
	refunds: Map<string, RefundResult>;
}

export interface MockPaymentOptions {
	id?: string;
	label?: string;
	countries?: string[];
	currencies?: string[];
	capabilities?: Partial<PaymentCapabilities>;
	/** Estimated and "actual" fee: percent of the amount plus a flat part. Default 1 % + 0. */
	feePercent?: number;
	feeFlat?: number;
	/** Base of the hosted payment page links. */
	paymentBaseUrl?: string;
}

export const MOCK_WEBHOOK_HEADER = "x-mock-token";

/** Shared by both mocks: the credential must be set, and `settings.mockFailStatus` simulates a vendor failure. */
export function mockGate(provider: string, rt: ProviderRuntime): void {
	if (!rt.credentials.webhookToken) throw new ProviderError(provider, "not_configured", "the webhookToken credential is not set");
	const status = Number(rt.settings.mockFailStatus ?? 0);
	if (status) {
		const { code, retryable } = errorCodeForStatus(status);
		throw new ProviderError(provider, code, `simulated vendor answer ${status}`, { status, retryable });
	}
}

export class MockPaymentProvider implements PaymentProvider {
	readonly kind = "payment" as const;
	readonly id: string;
	readonly label: string;
	readonly contract = `^${CONTRACT_VERSION}`;
	readonly countries: string[];
	readonly currencies: string[];
	readonly capabilities: PaymentCapabilities;
	readonly webhookHeaders = [MOCK_WEBHOOK_HEADER];
	readonly credentialFields = [
		{ name: "webhookToken", secret: true, label: { key: "mock.credentials.webhookToken" }, env: "MOCK_PAYMENT_WEBHOOK_TOKEN" },
	];

	readonly invoices = new Map<string, MockInvoice>();
	failCreate = false;
	failGet = false;
	private seq = 0;
	private readonly feePercent: number;
	private readonly feeFlat: number;
	private readonly paymentBaseUrl: string;

	constructor(opts: MockPaymentOptions = {}) {
		this.id = opts.id ?? "mock-payment";
		this.label = opts.label ?? "Mock payments";
		this.countries = opts.countries ?? ["ID"];
		this.currencies = opts.currencies ?? ["IDR"];
		this.capabilities = {
			refunds: "api",
			partialRefunds: true,
			cancelInvoice: true,
			honoursExpiry: false,
			actualFees: true,
			negativeLines: true,
			recurring: false,
			splits: false,
			checkoutStyles: ["hosted"],
			...opts.capabilities,
		};
		this.feePercent = opts.feePercent ?? 1;
		this.feeFlat = opts.feeFlat ?? 0;
		this.paymentBaseUrl = opts.paymentBaseUrl ?? "https://pay.mock.invalid/invoices";
	}

	async checkConnection(rt: ProviderRuntime): Promise<ConnectionCheck> {
		return rt.credentials.webhookToken
			? { ok: true, mode: "sandbox", message: { key: "mock.connection.ok" } }
			: { ok: false, mode: "sandbox", message: { key: "mock.connection.not_configured" } };
	}

	async createInvoice(rt: ProviderRuntime, input: CreateInvoiceInput): Promise<CreatedInvoice> {
		mockGate(this.id, rt);
		if (this.failCreate) throw new ProviderError(this.id, "upstream_unavailable", "mock create failure", { retryable: true });
		if (!this.currencies.includes(input.amount.currency)) {
			throw new ProviderError(this.id, "invalid_request", `currency ${input.amount.currency} is not supported`);
		}
		const sum = input.lines.reduce((total, l) => total + l.quantity * l.unitPrice.amount, 0);
		if (sum !== input.amount.amount) throw new ProviderError(this.id, "invalid_request", `lines add up to ${sum}, amount is ${input.amount.amount}`);
		if (input.amount.amount <= 0) throw new ProviderError(this.id, "invalid_request", "amount must be greater than zero");
		const again = [...this.invoices.values()].find((i) => i.input.idempotencyKey === input.idempotencyKey);
		if (again) return this.created(again);
		this.seq += 1;
		const inv: MockInvoice = {
			invoiceId: `mock_inv_${this.seq}`,
			transactionId: `mock_trx_${this.seq}`,
			input,
			status: "open",
			refunds: new Map(),
		};
		this.invoices.set(inv.invoiceId, inv);
		return this.created(inv);
	}

	private created(inv: MockInvoice): CreatedInvoice {
		return {
			invoiceId: inv.invoiceId,
			transactionId: inv.transactionId,
			paymentUrl: `${this.paymentBaseUrl}/${inv.invoiceId}`,
			expiresAt: inv.input.expiresAt,
		};
	}

	private find(invoiceId: string): MockInvoice {
		const inv = this.invoices.get(invoiceId);
		if (!inv) throw new ProviderError(this.id, "not_found", `invoice ${invoiceId} not found`, { status: 404 });
		return inv;
	}

	async getPayment(rt: ProviderRuntime, invoiceId: string): Promise<PaymentSnapshot> {
		mockGate(this.id, rt);
		if (this.failGet) throw new ProviderError(this.id, "upstream_unavailable", "mock read failure", { retryable: true });
		const inv = this.find(invoiceId);
		const snap: PaymentSnapshot = {
			invoiceId,
			status: inv.status,
			amount: { amount: inv.paidAmount ?? inv.input.amount.amount, currency: inv.input.amount.currency },
			transactionId: inv.transactionId,
		};
		if (inv.method) snap.method = inv.method;
		if (inv.paidAt) snap.paidAt = inv.paidAt;
		return snap;
	}

	/** Test control: the buyer pays. A different `amount` simulates an amount mismatch. */
	pay(invoiceId: string, opts: { amount?: number; method?: PaymentMethodFamily; channel?: string; at?: string } = {}): void {
		const inv = this.find(invoiceId);
		inv.status = "paid";
		if (opts.amount !== undefined) inv.paidAmount = opts.amount;
		inv.method = { family: opts.method ?? "qris", channel: opts.channel ?? (opts.method ?? "qris").toUpperCase() };
		inv.paidAt = opts.at ?? new Date().toISOString();
	}

	/** Test control: the invoice expires at the provider. */
	expire(invoiceId: string): void {
		this.find(invoiceId).status = "expired";
	}

	/** Builds a delivery as the mock gateway would send it. Pass `token` to sign it; omit it to forge one. */
	webhook(invoiceId: string, opts: { token?: string; event?: string; deliveryId?: string; status?: PaymentStatus; receivedAt?: string } = {}): RawWebhook {
		const inv = this.invoices.get(invoiceId);
		const rawBody = JSON.stringify({
			event: opts.event ?? "payment.updated",
			deliveryId: opts.deliveryId ?? `dlv_${invoiceId}`,
			invoiceId,
			orderCode: inv?.input.orderCode,
			status: opts.status ?? inv?.status ?? "open",
		});
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (opts.token !== undefined) headers[MOCK_WEBHOOK_HEADER] = opts.token;
		return { rawBody, headers, url: "https://store.example/api/webhooks/mock-payment", receivedAt: opts.receivedAt ?? new Date().toISOString() };
	}

	async verifyWebhook(rt: ProviderRuntime, webhook: RawWebhook): Promise<WebhookVerdict> {
		const token = rt.credentials.webhookToken;
		if (!token) return { ok: false, reason: "not_configured" };
		const got = webhook.headers[MOCK_WEBHOOK_HEADER];
		if (!got) return { ok: false, reason: "missing_signature" };
		return constantTimeEqual(got, token) ? { ok: true, trust: "token" } : { ok: false, reason: "bad_signature" };
	}

	parseWebhook(_rt: ProviderRuntime, webhook: RawWebhook): PaymentWebhookEvent {
		let body: Record<string, unknown>;
		try {
			body = JSON.parse(webhook.rawBody) as Record<string, unknown>;
		} catch {
			return { type: "ignored", eventId: `invalid:${stableHash(webhook.rawBody)}`, providerEventType: "invalid_json" };
		}
		const event = String(body.event ?? "unknown");
		const eventId = `${event}:${String(body.deliveryId ?? stableHash(webhook.rawBody))}`;
		if (event === "test") return { type: "test", eventId };
		if (event !== "payment.updated") return { type: "ignored", eventId, providerEventType: event };
		const out: PaymentWebhookEvent = { type: "payment.updated", eventId };
		if (typeof body.invoiceId === "string") out.invoiceId = body.invoiceId;
		if (typeof body.orderCode === "string") out.orderCode = body.orderCode;
		if (typeof body.status === "string") out.statusHint = body.status as PaymentStatus;
		return out;
	}

	async cancelInvoice(rt: ProviderRuntime, invoiceId: string): Promise<void> {
		mockGate(this.id, rt);
		const inv = this.find(invoiceId);
		if (inv.status === "paid") throw new ProviderError(this.id, "conflict", `invoice ${invoiceId} is already paid`, { status: 409 });
		if (inv.status === "open") inv.status = "cancelled";
	}

	async refund(rt: ProviderRuntime, input: RefundInput): Promise<RefundResult> {
		mockGate(this.id, rt);
		const inv = this.find(input.invoiceId);
		const again = inv.refunds.get(input.refundId);
		if (again) return again;
		if (inv.status !== "paid" && inv.status !== "partially_refunded") {
			throw new ProviderError(this.id, "conflict", `invoice ${input.invoiceId} is ${inv.status}, not paid`, { status: 409 });
		}
		const paid = inv.paidAmount ?? inv.input.amount.amount;
		const refunded = [...inv.refunds.values()].reduce((total, r) => total + r.amount.amount, 0);
		if (input.amount.amount <= 0 || refunded + input.amount.amount > paid) {
			throw new ProviderError(this.id, "invalid_request", `refund of ${input.amount.amount} exceeds the refundable ${paid - refunded}`);
		}
		const result: RefundResult = { providerRefundId: `mock_ref_${inv.refunds.size + 1}_${inv.invoiceId}`, status: "succeeded", amount: input.amount };
		inv.refunds.set(input.refundId, result);
		inv.status = refunded + input.amount.amount === paid ? "refunded" : "partially_refunded";
		return result;
	}

	async listActualFees(rt: ProviderRuntime, range: { from: string; to: string; cursor?: string }): Promise<{ fees: ActualFee[] }> {
		mockGate(this.id, rt);
		const fees: ActualFee[] = [];
		for (const inv of this.invoices.values()) {
			if (!inv.paidAt || inv.paidAt < range.from || inv.paidAt > range.to) continue;
			const gross: Money = { amount: inv.paidAmount ?? inv.input.amount.amount, currency: inv.input.amount.currency };
			const platform = percentOf(gross.amount, this.feePercent);
			const fee: ActualFee = {
				transactionId: inv.transactionId,
				invoiceId: inv.invoiceId,
				grossAmount: gross,
				total: { amount: platform + this.feeFlat, currency: gross.currency },
				parts: [
					{ kind: "platform", label: "mock_fee", amount: { amount: platform, currency: gross.currency } },
					{ kind: "channel", label: "mock_channel_fee", amount: { amount: this.feeFlat, currency: gross.currency } },
				],
				settledAt: inv.paidAt,
			};
			if (inv.method) fee.method = inv.method;
			fees.push(fee);
		}
		return { fees };
	}

	estimateFee(rt: ProviderRuntime, input: { amount: Money; method?: PaymentMethodFamily }): { total: Money; basis: MessageKey } {
		const total = input.amount.amount > 0 ? percentOf(input.amount.amount, this.feePercent) + this.feeFlat : 0;
		return {
			total: { amount: total, currency: input.amount.currency || rt.locale.currency },
			basis: { key: "mock.fee.estimate", params: { percent: this.feePercent, flat: this.feeFlat } },
		};
	}
}
