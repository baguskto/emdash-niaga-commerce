/**
 * MockShippingProvider: a complete ShippingProvider with no carrier behind it, for core tests and local development
 * (FaRaQueen's MockBiteship). Fixed areas, deterministic per-kilogram rates, waybills on booking, and test controls to
 * move a parcel along (`advance()`) and to build tracking webhooks (`webhook()`). State lives in the instance. The
 * `webhookToken` credential and the `mockFailStatus` setting work as in MockPaymentProvider.
 */
import { CONTRACT_VERSION, ProviderError, constantTimeEqual, stableHash } from "../common.js";
import type { ConnectionCheck, Money, ProviderRuntime, RawWebhook, WebhookVerdict } from "../common.js";
import type {
	Area,
	BookInput,
	Booking,
	LabelData,
	Rate,
	RateQuery,
	ShipmentStatus,
	ShippingCapabilities,
	ShippingProvider,
	ShippingWebhookEvent,
	Tracking,
	TrackingEvent,
} from "../shipping.js";
import { SHIPMENT_STATUSES } from "../shipping.js";
import { MOCK_WEBHOOK_HEADER, mockGate } from "./mock-payment.js";

export const MOCK_AREAS: Area[] = [
	{ id: "MOCK-40132", label: "Coblong, Bandung, Jawa Barat. 40132", postalCode: "40132", country: "ID" },
	{ id: "MOCK-15322", label: "Serpong, Tangerang Selatan, Banten. 15322", postalCode: "15322", country: "ID" },
	{ id: "MOCK-12110", label: "Kebayoran Baru, Jakarta Selatan, DKI Jakarta. 12110", postalCode: "12110", country: "ID" },
];

interface MockService {
	courierCode: string;
	serviceCode: string;
	courierName: string;
	serviceName: string;
	perKg: number;
	eta: { min: number; max: number };
	serviceType: NonNullable<Rate["serviceType"]>;
}

export const MOCK_SERVICES: MockService[] = [
	{ courierCode: "jne", serviceCode: "reg", courierName: "JNE", serviceName: "Reguler", perKg: 12000, eta: { min: 2, max: 3 }, serviceType: "standard" },
	{ courierCode: "jne", serviceCode: "yes", courierName: "JNE", serviceName: "YES", perKg: 22000, eta: { min: 1, max: 1 }, serviceType: "express" },
	{ courierCode: "sicepat", serviceCode: "reg", courierName: "SiCepat", serviceName: "REG", perKg: 11000, eta: { min: 2, max: 3 }, serviceType: "standard" },
	{ courierCode: "sicepat", serviceCode: "best", courierName: "SiCepat", serviceName: "BEST", perKg: 20000, eta: { min: 1, max: 1 }, serviceType: "express" },
];

/** `vendorCode` of the conflict a second live booking with the same reference gets (Biteship's own code). */
export const MOCK_REFERENCE_USED = "reference_id_used";

/** Shipment statuses that free a booking reference for a new order. */
const RELEASED: ShipmentStatus[] = ["cancelled", "rejected"];

export interface MockShipment {
	providerShipmentId: string;
	input: BookInput;
	waybill: string;
	status: ShipmentStatus;
	price: Money;
	events: TrackingEvent[];
}

export interface MockShippingOptions {
	id?: string;
	label?: string;
	countries?: string[];
	capabilities?: Partial<ShippingCapabilities>;
}

export class MockShippingProvider implements ShippingProvider {
	readonly kind = "shipping" as const;
	readonly id: string;
	readonly label: string;
	readonly contract = `^${CONTRACT_VERSION}`;
	readonly countries: string[];
	readonly capabilities: ShippingCapabilities;
	readonly webhookHeaders = [MOCK_WEBHOOK_HEADER];
	readonly credentialFields = [
		{ name: "webhookToken", secret: true, label: { key: "mock.credentials.webhookToken" }, env: "MOCK_SHIPPING_WEBHOOK_TOKEN" },
	];

	readonly shipments = new Map<string, MockShipment>();
	failBook = false;
	private seq = 0;

	constructor(opts: MockShippingOptions = {}) {
		this.id = opts.id ?? "mock-shipping";
		this.label = opts.label ?? "Mock shipping";
		this.countries = opts.countries ?? ["ID"];
		this.capabilities = {
			areaSearch: true,
			liveRates: true,
			nativeIdempotency: true,
			cancel: true,
			carrierLabelPdf: false,
			cashOnDelivery: false,
			insurance: false,
			pickup: true,
			dropoff: false,
			returns: false,
			international: false,
			...opts.capabilities,
		};
	}

	async checkConnection(): Promise<ConnectionCheck> {
		return { ok: true, mode: "sandbox", message: { key: "mock.connection.ok" } };
	}

	async searchAreas(rt: ProviderRuntime, query: string, country: string): Promise<Area[]> {
		mockGate(this.id, rt);
		const q = query.trim().toLowerCase();
		if (!q) return [];
		return MOCK_AREAS.filter((a) => a.country === country && (a.label.toLowerCase().includes(q) || a.postalCode === q));
	}

	private priceFor(service: MockService, items: RateQuery["items"]): number {
		const grams = items.reduce((total, i) => total + i.weightGrams * i.quantity, 0);
		return service.perKg * Math.max(1, Math.ceil(grams / 1000));
	}

	async quoteRates(rt: ProviderRuntime, query: RateQuery): Promise<Rate[]> {
		mockGate(this.id, rt);
		if (!query.items.length) throw new ProviderError(this.id, "invalid_request", "no items to rate");
		const wanted = new Set(query.couriers.map((c) => c.toLowerCase()));
		return MOCK_SERVICES.filter((s) => wanted.size === 0 || wanted.has(s.courierCode)).map((s) => ({
			courierCode: s.courierCode,
			serviceCode: s.serviceCode,
			courierName: s.courierName,
			serviceName: s.serviceName,
			price: { amount: this.priceFor(s, query.items), currency: rt.locale.currency },
			eta: { ...s.eta, unit: "days" },
			serviceType: s.serviceType,
		}));
	}

	async book(rt: ProviderRuntime, input: BookInput): Promise<Booking> {
		mockGate(this.id, rt);
		if (this.failBook) throw new ProviderError(this.id, "upstream_unavailable", "mock booking failure", { retryable: true });
		// As Biteship: a second live order with the same reference is refused, and a cancelled one frees the reference,
		// so core can book again with the same claim key after a cancel (a new shipment id each time).
		const live = [...this.shipments.values()].find((s) => s.input.idempotencyKey === input.idempotencyKey && !RELEASED.includes(s.status));
		if (live) {
			throw new ProviderError(this.id, "conflict", `reference ${input.idempotencyKey} is already used by ${live.providerShipmentId}`, {
				status: 400,
				retryable: false,
				vendorCode: MOCK_REFERENCE_USED,
			});
		}
		const service = MOCK_SERVICES.find((s) => s.courierCode === input.courierCode && s.serviceCode === input.serviceCode);
		if (!service) throw new ProviderError(this.id, "invalid_request", `unknown service ${input.courierCode}/${input.serviceCode}`);
		this.seq += 1;
		const at = rt.now().toISOString();
		const shipment: MockShipment = {
			providerShipmentId: `mock_shp_${this.seq}`,
			input,
			waybill: `MOCK${String(this.seq).padStart(8, "0")}`,
			status: "confirmed",
			price: { amount: this.priceFor(service, input.items), currency: rt.locale.currency },
			events: [{ status: "confirmed", providerStatus: "confirmed", note: "Order confirmed", at }],
		};
		this.shipments.set(shipment.providerShipmentId, shipment);
		return this.booking(shipment);
	}

	private booking(s: MockShipment): Booking {
		return {
			providerShipmentId: s.providerShipmentId,
			status: s.status,
			providerStatus: s.status,
			waybill: s.waybill,
			trackingUrl: `https://track.mock.invalid/${s.waybill}`,
			price: s.price,
		};
	}

	private find(id: string): MockShipment {
		const s = this.shipments.get(id);
		if (!s) throw new ProviderError(this.id, "not_found", `shipment ${id} not found`, { status: 404 });
		return s;
	}

	/** Test control: moves a shipment to a new status and records a tracking event. */
	advance(providerShipmentId: string, status: ShipmentStatus, opts: { note?: string; at?: string } = {}): void {
		const s = this.find(providerShipmentId);
		s.status = status;
		s.events.push({ status, providerStatus: status, note: opts.note ?? status, at: opts.at ?? new Date().toISOString() });
	}

	async cancel(rt: ProviderRuntime, providerShipmentId: string, reason: string): Promise<{ status: ShipmentStatus }> {
		mockGate(this.id, rt);
		const s = this.find(providerShipmentId);
		if (!["booking", "confirmed", "allocated"].includes(s.status)) {
			throw new ProviderError(this.id, "conflict", `shipment ${providerShipmentId} is ${s.status} and can no longer be cancelled`, { status: 409 });
		}
		s.status = "cancelled";
		s.events.push({ status: "cancelled", providerStatus: "cancelled", note: reason, at: rt.now().toISOString() });
		return { status: "cancelled" };
	}

	async track(rt: ProviderRuntime, providerShipmentId: string): Promise<Tracking> {
		mockGate(this.id, rt);
		const s = this.find(providerShipmentId);
		return { status: s.status, providerStatus: s.status, waybill: s.waybill, events: [...s.events] };
	}

	async labelData(rt: ProviderRuntime, providerShipmentId: string): Promise<LabelData> {
		mockGate(this.id, rt);
		const s = this.find(providerShipmentId);
		const service = MOCK_SERVICES.find((x) => x.courierCode === s.input.courierCode && x.serviceCode === s.input.serviceCode);
		return {
			waybill: s.waybill,
			barcode: { value: s.waybill, symbology: "code128" },
			courierCode: s.input.courierCode,
			courierName: service?.courierName ?? s.input.courierCode.toUpperCase(),
			serviceCode: s.input.serviceCode,
			serviceName: service?.serviceName ?? s.input.serviceCode,
			weightGrams: s.input.items.reduce((total, i) => total + i.weightGrams * i.quantity, 0),
			items: s.input.items.map((i) => ({
				name: i.name,
				...(i.variantLabel ? { description: i.variantLabel } : {}),
				sku: i.sku,
				quantity: i.quantity,
				weightGrams: i.weightGrams,
			})),
			routingCode: "BDO-10",
			originHub: "TGR",
			destinationHub: "BDO",
			trackingUrl: `https://track.mock.invalid/${s.waybill}`,
		};
	}

	/** Builds a tracking delivery for the shipment's current status. Pass `token` to sign it; omit it to forge one. */
	webhook(providerShipmentId: string, opts: { token?: string; status?: string; at?: string } = {}): RawWebhook {
		const s = this.shipments.get(providerShipmentId);
		const rawBody = JSON.stringify({
			event: "shipment.status",
			shipmentId: providerShipmentId,
			status: opts.status ?? s?.status ?? "confirmed",
			waybill: s?.waybill,
			at: opts.at ?? new Date().toISOString(),
		});
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (opts.token !== undefined) headers[MOCK_WEBHOOK_HEADER] = opts.token;
		return { rawBody, headers, url: "https://store.example/api/webhooks/mock-shipping", receivedAt: new Date().toISOString() };
	}

	async verifyWebhook(rt: ProviderRuntime, webhook: RawWebhook): Promise<WebhookVerdict> {
		const token = rt.credentials.webhookToken;
		if (!token) return { ok: false, reason: "not_configured" };
		const got = webhook.headers[MOCK_WEBHOOK_HEADER];
		if (!got) return { ok: false, reason: "missing_signature" };
		return constantTimeEqual(got, token) ? { ok: true, trust: "token" } : { ok: false, reason: "bad_signature" };
	}

	parseWebhook(_rt: ProviderRuntime, webhook: RawWebhook): ShippingWebhookEvent[] {
		let body: Record<string, unknown>;
		try {
			body = JSON.parse(webhook.rawBody) as Record<string, unknown>;
		} catch {
			return [{ type: "ignored", eventId: `invalid:${stableHash(webhook.rawBody)}`, providerEventType: "invalid_json" }];
		}
		const event = String(body.event ?? "unknown");
		const shipmentId = String(body.shipmentId ?? "");
		const providerStatus = String(body.status ?? "");
		const at = String(body.at ?? "");
		if (event !== "shipment.status" || !shipmentId) return [{ type: "ignored", eventId: `${event}:${stableHash(webhook.rawBody)}`, providerEventType: event }];
		const status = (SHIPMENT_STATUSES as string[]).includes(providerStatus) ? (providerStatus as ShipmentStatus) : "in_transit";
		const events: ShippingWebhookEvent[] = [
			{ type: "shipment.status", eventId: `status:${shipmentId}:${providerStatus}:${at}`, providerShipmentId: shipmentId, status, providerStatus, at },
		];
		if (typeof body.waybill === "string" && body.waybill) {
			events.push({ type: "shipment.waybill", eventId: `waybill:${shipmentId}:${body.waybill}`, providerShipmentId: shipmentId, waybill: body.waybill });
		}
		return events;
	}
}
