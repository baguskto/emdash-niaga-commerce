/**
 * Contract conformance suite for a ShippingProvider. Every shipping plugin runs it with a harness that fakes its
 * carrier API (no network): identity and capability flags that match the methods, integer-money rates, a booking
 * that can be tracked and labelled, normalised statuses, webhooks that verify only with the right secret and parse to
 * stable event ids, typed errors, and no credential in logs or errors.
 */
import type { ProviderRuntime, RawWebhook } from "../common.js";
import { registry, registerShippingProvider } from "../registry.js";
import type { BookInput, RateQuery, ShippingProvider, ShippingWebhookEvent } from "../shipping.js";
import { SHIPMENT_STATUSES } from "../shipping.js";
import { sampleRateQuery } from "../testing/samples.js";
import {
	check,
	checkIdentity,
	checkLowerCaseHeaders,
	checkNoSecretLeak,
	checkProviderError,
	isHttpUrl,
	isInt,
	isIsoDate,
	rejection,
	type TestApi,
} from "./shared.js";

export interface ShippingConformanceHarness {
	provider: ShippingProvider;
	/** A fresh runtime whose fake carrier answers normally and keeps state across calls on the same runtime. */
	runtime(): ProviderRuntime;
	/** A runtime whose fake carrier answers every request with `status`. */
	failingRuntime(status: number): ProviderRuntime;
	/** A runtime with no credentials at all. */
	unconfiguredRuntime(): ProviderRuntime;
	/** The rate query to use. Fill `carrierAreaIds` for carriers that rate by area id. */
	rateQuery?: RateQuery;
	/** Query for `searchAreas` when the provider has area search. Default "Coblong". */
	areaQuery?: string;
	/** One delivery that must verify on `runtime()`, and forged ones that must not. */
	webhooks(): { valid: RawWebhook; forged: RawWebhook[] };
}

const EVENT_TYPES: ShippingWebhookEvent["type"][] = ["shipment.status", "shipment.waybill", "shipment.price", "ignored"];

export function describeShippingProviderConformance(t: TestApi, h: ShippingConformanceHarness): void {
	const p = h.provider;
	const query = () => h.rateQuery ?? sampleRateQuery();

	const bookFirstRate = async (rt: ProviderRuntime, key: string) => {
		const q = query();
		const rates = await p.quoteRates(rt, q);
		const rate = rates[0];
		check(rate, "quoteRates returned no rate to book");
		const input: BookInput = {
			idempotencyKey: key,
			orderCode: key,
			courierCode: rate.courierCode,
			serviceCode: rate.serviceCode,
			origin: q.origin,
			destination: q.destination,
			items: q.items,
			pickup: { kind: "now" },
			kind: "outbound",
		};
		if (rate.quoteRef !== undefined) input.quoteRef = rate.quoteRef;
		return p.book(rt, input);
	};

	t.describe(`ShippingProvider conformance: ${p.id}`, () => {
		t.it("declares a valid identity", () => {
			check(p.kind === "shipping", `kind must be "shipping", got ${String(p.kind)}`);
			checkIdentity(p);
			checkLowerCaseHeaders(p.webhookHeaders);
		});

		t.it("has capability flags that match the methods it implements", () => {
			const c = p.capabilities;
			check(c.areaSearch === (typeof p.searchAreas === "function"), "searchAreas() must exist exactly when capabilities.areaSearch is true");
			check(c.cancel === (typeof p.cancel === "function"), "cancel() must exist exactly when capabilities.cancel is true");
			check(!c.carrierLabelPdf || typeof p.carrierLabelPdf === "function", "capabilities.carrierLabelPdf needs carrierLabelPdf()");
		});

		t.it("registers in the commerce registry", () => {
			const before = registry().shipping.get(p.id);
			try {
				registerShippingProvider(p, { override: true });
				check(registry().shipping.get(p.id) === p, "registry did not keep the provider");
			} finally {
				if (before) registry().shipping.set(p.id, before);
				else registry().shipping.delete(p.id);
			}
		});

		if (p.capabilities.areaSearch) {
			t.it("searches areas", async () => {
				const rt = h.runtime();
				const areas = await p.searchAreas!(rt, h.areaQuery ?? "Coblong", "ID");
				check(Array.isArray(areas), "searchAreas must return an array");
				for (const a of areas) {
					check(typeof a.id === "string" && a.id.length > 0, "an area needs an id");
					check(typeof a.label === "string" && a.label.length > 0, "an area needs a label");
					check(/^[A-Z]{2}$/.test(a.country), "area country must be ISO 3166-1 alpha-2");
				}
			});
		}

		t.it("quotes rates with integer money and known units", async () => {
			const rt = h.runtime();
			const rates = await p.quoteRates(rt, query());
			check(Array.isArray(rates) && rates.length > 0, "quoteRates must return at least one rate for the sample route");
			for (const r of rates) {
				check(r.courierCode.length > 0 && r.serviceCode.length > 0, "a rate needs courierCode and serviceCode");
				check(isInt(r.price.amount) && r.price.amount >= 0, "rate price must be a non-negative integer");
				check(/^[A-Z]{3}$/.test(r.price.currency), "rate currency must be ISO 4217");
				if (r.eta) check(["hours", "days"].includes(r.eta.unit) && r.eta.min <= r.eta.max, "eta must be hours or days with min <= max");
			}
			checkNoSecretLeak(rt, [], "quoteRates");
		});

		t.it("books, tracks and labels a shipment with normalised statuses", async () => {
			const rt = h.runtime();
			const booking = await bookFirstRate(rt, "NG-CONFORMANCE-1");
			check(typeof booking.providerShipmentId === "string" && booking.providerShipmentId.length > 0, "booking needs providerShipmentId");
			check(SHIPMENT_STATUSES.includes(booking.status), `booking status "${booking.status}" is not a ShipmentStatus`);
			if (booking.trackingUrl !== undefined) check(isHttpUrl(booking.trackingUrl), "trackingUrl must be an http(s) URL");
			if (booking.price) check(isInt(booking.price.amount), "booking price must be an integer");
			const tracking = await p.track(rt, booking.providerShipmentId);
			check(SHIPMENT_STATUSES.includes(tracking.status), `tracking status "${tracking.status}" is not a ShipmentStatus`);
			for (const e of tracking.events) {
				check(SHIPMENT_STATUSES.includes(e.status), `tracking event status "${e.status}" is not a ShipmentStatus`);
				check(isIsoDate(e.at), `tracking event time "${e.at}" is not a date`);
			}
			const label = await p.labelData(rt, booking.providerShipmentId);
			check(label.waybill.length > 0, "label data needs a waybill");
			check(["code128", "code39", "qr", "datamatrix"].includes(label.barcode.symbology), "unknown barcode symbology");
			check(label.barcode.value.length > 0, "barcode value must not be empty");
			if (label.serviceCode !== undefined) check(label.serviceCode.length > 0, "label serviceCode, when given, must not be empty");
			if (label.weightGrams !== undefined) check(isInt(label.weightGrams) && label.weightGrams >= 0, "label weightGrams must be a non-negative integer");
			for (const item of label.items ?? []) {
				check(item.name.length > 0, "a label item needs a name");
				check(isInt(item.quantity) && item.quantity >= 1, "a label item quantity must be a positive integer");
				check(isInt(item.weightGrams) && item.weightGrams >= 0, "a label item weight must be a non-negative integer of grams");
			}
			if (p.capabilities.cancel) {
				const cancelled = await p.cancel!(rt, booking.providerShipmentId, "conformance");
				check(SHIPMENT_STATUSES.includes(cancelled.status), "cancel must answer a ShipmentStatus");
			}
			checkNoSecretLeak(rt, [], "book, track and label");
		});

		t.it("rejects with typed, secret-free errors when the carrier refuses or fails", async () => {
			const unauthorized = h.failingRuntime(401);
			const e401 = await rejection(() => p.quoteRates(unauthorized, query()), "quoteRates on a 401");
			checkProviderError(e401, ["unauthorized"], "quoteRates on a 401");
			const down = h.failingRuntime(503);
			const e503 = await rejection(() => p.track(down, "shp_conformance"), "track on a 503");
			checkProviderError(e503, ["upstream_unavailable"], "track on a 503");
			check(e503.options.retryable === true, "a 503 must be retryable");
			checkNoSecretLeak(unauthorized, [e401], "401 error");
			checkNoSecretLeak(down, [e503], "503 error");
		});

		t.it("refuses to work without credentials", async () => {
			const rt = h.unconfiguredRuntime();
			const err = await rejection(() => p.quoteRates(rt, query()), "quoteRates without credentials");
			checkProviderError(err, ["not_configured"], "quoteRates without credentials");
			const verdict = await p.verifyWebhook(rt, h.webhooks().valid);
			check(!verdict.ok && verdict.reason === "not_configured", "verifyWebhook without a configured secret must answer not_configured");
		});

		t.it("verifies a genuine webhook and rejects forged ones", async () => {
			const rt = h.runtime();
			const { valid, forged } = h.webhooks();
			const ok = await p.verifyWebhook(rt, valid);
			check(ok.ok, `a genuine delivery must verify, got ${JSON.stringify(ok)}`);
			check(forged.length > 0, "the harness must supply at least one forged delivery");
			for (const f of forged) check(!(await p.verifyWebhook(rt, f)).ok, `a forged delivery verified: ${f.rawBody.slice(0, 80)}`);
		});

		t.it("parses a webhook to known events with stable event ids", () => {
			const rt = h.runtime();
			const { valid } = h.webhooks();
			const a = p.parseWebhook(rt, valid);
			const b = p.parseWebhook(rt, { ...valid, receivedAt: new Date(Date.parse(valid.receivedAt) + 60_000).toISOString() });
			check(Array.isArray(a) && a.length > 0, "parseWebhook must return at least one event");
			check(JSON.stringify(a.map((e) => e.eventId)) === JSON.stringify(b.map((e) => e.eventId)), "a retried delivery must keep its event ids");
			for (const e of a) {
				check(EVENT_TYPES.includes(e.type), `event type "${e.type}" is not part of the contract`);
				check(e.eventId.length > 0, "eventId must not be empty");
				if (e.type === "shipment.status") check(SHIPMENT_STATUSES.includes(e.status), `status "${e.status}" is not a ShipmentStatus`);
			}
		});
	});
}
