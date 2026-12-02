/**
 * Contract conformance suite for a PaymentProvider. Every payment plugin runs it in its own tests with a harness that
 * fakes its vendor API (no network), so "implements PaymentProvider" means the same thing in every repository:
 * identity and capability flags that match the methods, invoices with integer money, webhooks that verify only with
 * the right secret and parse to stable event ids, typed errors, and no credential in logs or errors.
 */
import type { CreateInvoiceInput, PaymentProvider, PaymentWebhookEvent } from "../payment.js";
import { PAYMENT_STATUSES } from "../payment.js";
import type { ProviderRuntime, RawWebhook } from "../common.js";
import { registry, registerPaymentProvider } from "../registry.js";
import { sampleInvoiceInput } from "../testing/samples.js";
import {
	check,
	checkIdentity,
	checkLowerCaseHeaders,
	checkNoSecretLeak,
	checkProviderError,
	isHttpUrl,
	isInt,
	rejection,
	type TestApi,
} from "./shared.js";

export interface PaymentConformanceHarness {
	provider: PaymentProvider;
	/** A fresh runtime whose fake vendor answers normally and keeps state across calls on the same runtime. */
	runtime(): ProviderRuntime;
	/** A runtime whose fake vendor answers every request with `status`. */
	failingRuntime(status: number): ProviderRuntime;
	/** A runtime with no credentials at all. */
	unconfiguredRuntime(): ProviderRuntime;
	/** Overrides for the sample invoice (currency, amounts) when the provider needs other values. */
	invoiceInput?: Partial<CreateInvoiceInput>;
	/** One delivery that must verify on `runtime()`, and forged ones that must not (wrong or missing secret). */
	webhooks(): { valid: RawWebhook; forged: RawWebhook[] };
}

const EVENT_TYPES: PaymentWebhookEvent["type"][] = ["payment.updated", "refund.updated", "reminder", "test", "ignored"];

export function describePaymentProviderConformance(t: TestApi, h: PaymentConformanceHarness): void {
	const p = h.provider;
	const input = () => sampleInvoiceInput(h.invoiceInput);

	t.describe(`PaymentProvider conformance: ${p.id}`, () => {
		t.it("declares a valid identity", () => {
			check(p.kind === "payment", `kind must be "payment", got ${String(p.kind)}`);
			checkIdentity(p);
			check(p.currencies.length > 0, "currencies must not be empty");
			for (const c of p.currencies) check(/^[A-Z]{3}$/.test(c), `currency "${c}" must be ISO 4217, upper case`);
			checkLowerCaseHeaders(p.webhookHeaders);
		});

		t.it("has capability flags that match the methods it implements", () => {
			const c = p.capabilities;
			check(["api", "manual", "none"].includes(c.refunds), `capabilities.refunds "${c.refunds}" is not api, manual or none`);
			check((c.refunds === "api") === (typeof p.refund === "function"), "refund() must exist exactly when capabilities.refunds is api");
			check(!c.partialRefunds || c.refunds !== "none", "partialRefunds needs refunds to be api or manual");
			check(c.cancelInvoice === (typeof p.cancelInvoice === "function"), "cancelInvoice() must exist exactly when capabilities.cancelInvoice is true");
			check(c.actualFees === (typeof p.listActualFees === "function"), "listActualFees() must exist exactly when capabilities.actualFees is true");
			check(c.checkoutStyles.length > 0, "checkoutStyles must not be empty");
		});

		t.it("registers in the commerce registry", () => {
			const before = registry().payments.get(p.id);
			try {
				registerPaymentProvider(p, { override: true });
				check(registry().payments.get(p.id) === p, "registry did not keep the provider");
			} finally {
				if (before) registry().payments.set(p.id, before);
				else registry().payments.delete(p.id);
			}
		});

		t.it("creates an invoice and reads it back with integer money", async () => {
			const rt = h.runtime();
			const inv = await p.createInvoice(rt, input());
			check(typeof inv.invoiceId === "string" && inv.invoiceId.length > 0, "invoiceId must not be empty");
			check(isHttpUrl(inv.paymentUrl), `paymentUrl "${inv.paymentUrl}" must be an http(s) URL`);
			if (inv.expiresAt !== undefined) check(!Number.isNaN(Date.parse(inv.expiresAt)), "expiresAt must be an ISO date");
			const snap = await p.getPayment(rt, inv.invoiceId);
			check(snap.invoiceId === inv.invoiceId, "getPayment must return the same invoiceId");
			check(PAYMENT_STATUSES.includes(snap.status), `status "${snap.status}" is not a PaymentStatus`);
			check(snap.status !== "paid", "a fresh invoice must not read as paid");
			check(isInt(snap.amount.amount), "amount must be an integer in minor units");
			check(p.currencies.includes(snap.amount.currency), `currency ${snap.amount.currency} is not one the provider declares`);
			checkNoSecretLeak(rt, [], "create and read");
		});

		t.it("rejects with typed, secret-free errors when the vendor refuses or fails", async () => {
			const unauthorized = h.failingRuntime(401);
			const e401 = await rejection(() => p.createInvoice(unauthorized, input()), "createInvoice on a 401");
			checkProviderError(e401, ["unauthorized"], "createInvoice on a 401");
			const down = h.failingRuntime(503);
			const e503 = await rejection(() => p.getPayment(down, "inv_conformance"), "getPayment on a 503");
			checkProviderError(e503, ["upstream_unavailable"], "getPayment on a 503");
			check(e503.options.retryable === true, "a 503 must be retryable");
			const limited = h.failingRuntime(429);
			const e429 = await rejection(() => p.getPayment(limited, "inv_conformance"), "getPayment on a 429");
			checkProviderError(e429, ["rate_limited"], "getPayment on a 429");
			check(e429.options.retryable === true, "a 429 must be retryable");
			checkNoSecretLeak(unauthorized, [e401], "401 error");
			checkNoSecretLeak(down, [e503], "503 error");
		});

		t.it("refuses to work without credentials", async () => {
			const rt = h.unconfiguredRuntime();
			const err = await rejection(() => p.createInvoice(rt, input()), "createInvoice without credentials");
			checkProviderError(err, ["not_configured"], "createInvoice without credentials");
			const verdict = await p.verifyWebhook(rt, h.webhooks().valid);
			check(!verdict.ok && verdict.reason === "not_configured", "verifyWebhook without a configured secret must answer not_configured");
		});

		t.it("verifies a genuine webhook and rejects forged ones", async () => {
			const rt = h.runtime();
			const { valid, forged } = h.webhooks();
			const ok = await p.verifyWebhook(rt, valid);
			check(ok.ok, `a genuine delivery must verify, got ${JSON.stringify(ok)}`);
			check(ok.ok && (ok.trust === "signed" || ok.trust === "token"), "trust must be signed or token");
			check(forged.length > 0, "the harness must supply at least one forged delivery");
			for (const f of forged) {
				const v = await p.verifyWebhook(rt, f);
				check(!v.ok, `a forged delivery verified: ${f.rawBody.slice(0, 80)}`);
			}
			const garbage = await p.verifyWebhook(rt, { ...valid, rawBody: "not json {" , headers: {} });
			check(!garbage.ok, "a delivery without any secret must not verify");
		});

		t.it("parses a webhook to a known event type with a stable event id", () => {
			const rt = h.runtime();
			const { valid } = h.webhooks();
			const a = p.parseWebhook(rt, valid);
			const b = p.parseWebhook(rt, { ...valid, receivedAt: new Date(Date.parse(valid.receivedAt) + 60_000).toISOString() });
			check(EVENT_TYPES.includes(a.type), `event type "${a.type}" is not part of the contract`);
			check(typeof a.eventId === "string" && a.eventId.length > 0, "eventId must not be empty");
			check(a.eventId === b.eventId, "a retried delivery (same body, later) must keep its eventId");
			if (a.type === "payment.updated" && a.statusHint) check(PAYMENT_STATUSES.includes(a.statusHint), "statusHint must be a PaymentStatus");
			const junk = p.parseWebhook(rt, { ...valid, rawBody: "not json {" });
			check(junk.type === "ignored" || junk.type === "test", "a body that is not JSON must parse to ignored, not throw");
		});

		t.it("estimates fees as non-negative integers and labels the basis", () => {
			const rt = h.runtime();
			const currency = p.currencies[0] ?? "IDR";
			const est = p.estimateFee(rt, { amount: { amount: 100000, currency } });
			check(isInt(est.total.amount) && est.total.amount >= 0, "estimated fee must be a non-negative integer");
			check(est.total.currency === currency, "estimated fee must be in the amount's currency");
			check(typeof est.basis.key === "string" && est.basis.key.length > 0, "estimate needs a basis message key");
			const zero = p.estimateFee(rt, { amount: { amount: 0, currency } });
			check(zero.total.amount === 0, "the fee on nothing is nothing");
		});

		if (p.capabilities.cancelInvoice) {
			t.it("cancels an open invoice", async () => {
				const rt = h.runtime();
				const inv = await p.createInvoice(rt, input());
				await p.cancelInvoice?.(rt, inv.invoiceId);
			});
		}

		if (p.capabilities.actualFees) {
			t.it("lists actual fees whose parts add up to the total", async () => {
				const rt = h.runtime();
				const page = await p.listActualFees!(rt, { from: "2026-01-01T00:00:00.000Z", to: "2026-12-31T23:59:59.999Z" });
				check(Array.isArray(page.fees), "fees must be an array");
				for (const f of page.fees) {
					check(typeof f.transactionId === "string" && f.transactionId.length > 0, "a fee needs its transactionId");
					check(isInt(f.total.amount) && f.total.amount >= 0, "fee total must be a non-negative integer");
					check(isInt(f.grossAmount.amount), "grossAmount must be an integer");
					const sum = f.parts.reduce((total, part) => total + part.amount.amount, 0);
					check(sum === f.total.amount, `fee parts add up to ${sum}, total says ${f.total.amount}`);
					for (const part of f.parts) check(part.amount.currency === f.total.currency, "fee parts must share the total's currency");
				}
			});
		}
	});
}
