/**
 * ShippingProvider: the seam between core (orders, fulfilment state, booking claims) and a carrier plugin
 * (Biteship first; EasyPost or Shippo would fit the same shape).
 *
 * Shaped by FaRaQueen's proven flow (providers/biteship.ts, checkout.ts quoteRates, fulfillment.ts):
 * - rates are quoted at checkout and cached by core per (destination, weight, value, couriers) for 6 hours;
 * - booking happens on an admin action, never on payment, so the shop can check the shelf first;
 * - core claims the booking with one conditional INSERT before calling `book()` (audit H4: a double click once
 *   created two Biteship orders). Only the claim winner calls the provider; a failed call releases the claim;
 * - buyer text is cleaned of markup and emoji by core before it reaches a provider (Biteship answers 406);
 * - tracking arrives by webhook with a polling backstop (`track()` from the cron).
 * A provider never writes to the database and never prints anything: label rendering belongs to the print station,
 * which receives `LabelData` through core's DocumentSource (contracts/documents.ts).
 */
import type { Address, Money, ParcelItem, ProviderInfo, ProviderRuntime, RawWebhook, WebhookVerdict } from "./common.js";

export interface ShippingCapabilities {
	/** `searchAreas()` resolves free text to carrier area ids (Biteship maps). Without it, postal codes are used. */
	areaSearch: boolean;
	/** Live rates; false means core falls back to its own zone/flat tables (DashCommerce-style). */
	liveRates: boolean;
	/** The carrier accepts an idempotency key or a unique reference that it deduplicates on. */
	nativeIdempotency: boolean;
	cancel: boolean;
	/** Carrier-made label PDF (`carrierLabelPdf()`; Biteship Grow plan and up). */
	carrierLabelPdf: boolean;
	cashOnDelivery: boolean;
	insurance: boolean;
	pickup: boolean;
	dropoff: boolean;
	returns: boolean;
	international: boolean;
}

export interface Area {
	id: string;
	/** Display text as the carrier writes it: "Coblong, Bandung, Jawa Barat. 40132". */
	label: string;
	postalCode?: string;
	country: string;
}

export interface RateQuery {
	origin: Address;
	destination: Address;
	items: ParcelItem[];
	/** Carrier/courier codes the store enabled ("jne,sicepat,jnt"). */
	couriers: string[];
	cashOnDelivery?: { amount: Money };
	insuredValue?: Money;
}

export interface Rate {
	courierCode: string;
	serviceCode: string;
	courierName: string;
	serviceName: string;
	price: Money;
	/** Estimated time in transit. Display is localised by core ("2 - 3 hari", "2-3 days"). */
	eta?: { min: number; max: number; unit: "hours" | "days" };
	/** Carrier-specific extras to send back on `book()` unchanged. */
	quoteRef?: string;
	serviceType?: "standard" | "express" | "same_day" | "instant" | "cargo" | "other";
}

export interface BookInput {
	/**
	 * Core's claim key: `<orderCode>` for the first parcel, `<orderCode>-R<n>` for a resend. Stable across retries
	 * of the same claim. Biteship has no idempotency header, so the adapter sends it as reference_id and core's
	 * claim row is the real guard.
	 */
	idempotencyKey: string;
	orderCode: string;
	courierCode: string;
	serviceCode: string;
	quoteRef?: string;
	origin: Address;
	destination: Address;
	items: ParcelItem[];
	cashOnDelivery?: { amount: Money };
	insuredValue?: Money;
	/** "now" or a pickup window, when the carrier supports scheduling. */
	pickup?: { kind: "now" } | { kind: "scheduled"; from: string; to: string } | { kind: "dropoff" };
	kind: "outbound" | "resend" | "return";
}

/** Normalised carrier status. Provider-specific values are kept in `providerStatus`. */
export type ShipmentStatus =
	| "booking"
	| "confirmed"
	| "allocated"
	| "picking_up"
	| "picked_up"
	| "in_transit"
	| "out_for_delivery"
	| "delivered"
	| "on_hold"
	| "failed"
	| "returning"
	| "returned"
	| "cancelled"
	| "rejected";

export interface Booking {
	providerShipmentId: string;
	status: ShipmentStatus;
	providerStatus: string;
	waybill?: string;
	trackingUrl?: string;
	/** Actual price charged by the carrier (super admin "ongkir aktual"). */
	price?: Money;
	raw?: unknown;
}

export interface TrackingEvent {
	status: ShipmentStatus;
	providerStatus: string;
	/** Carrier's own text, untranslated; shown as is. */
	note: string;
	at: string;
	location?: string;
}

export interface Tracking {
	status: ShipmentStatus;
	providerStatus: string;
	waybill?: string;
	events: TrackingEvent[];
}

/** One parcel line as the carrier recorded it, for the label. No prices. */
export interface LabelItem {
	name: string;
	/** Variant or free text as sent to the carrier ("Hitam, Reguler"). */
	description?: string;
	sku?: string;
	quantity: number;
	/** Unit weight in grams. */
	weightGrams: number;
}

/**
 * Everything a printed shipping label needs from the carrier side. The print station combines it with core's order
 * data. No prices: labels never show the price or the shipping fee.
 */
export interface LabelData {
	waybill: string;
	/** Symbology of the main barcode. Most Indonesian couriers scan Code 128. */
	barcode: { value: string; symbology: "code128" | "code39" | "qr" | "datamatrix" };
	courierCode: string;
	courierName: string;
	/** Carrier service code ("reg", "yes"), next to the display name below. Since contract 0.2.0. */
	serviceCode?: string;
	serviceName: string;
	/** Total parcel weight in grams (unit weight times quantity, summed), as booked. Since contract 0.2.0. */
	weightGrams?: number;
	/** Parcel lines as booked with the carrier. Since contract 0.2.0. */
	items?: LabelItem[];
	/** Sort or routing code printed big for the hub (when the carrier returns one). */
	routingCode?: string;
	/** Origin and destination hub codes, when known. */
	originHub?: string;
	destinationHub?: string;
	cashOnDelivery?: Money;
	insured?: boolean;
	/** Carrier-required wording ("Non-COD"), untranslated. */
	carrierMarks?: string[];
	trackingUrl?: string;
}

export type ShippingWebhookEvent =
	| { type: "shipment.status"; eventId: string; providerShipmentId: string; status: ShipmentStatus; providerStatus: string; at: string }
	| { type: "shipment.waybill"; eventId: string; providerShipmentId: string; waybill: string; trackingUrl?: string }
	| { type: "shipment.price"; eventId: string; providerShipmentId: string; price: Money }
	| { type: "ignored"; eventId: string; providerEventType: string };

export interface ShippingProvider extends ProviderInfo {
	readonly kind: "shipping";
	readonly capabilities: ShippingCapabilities;
	/** Request headers the webhook route must pass through (lower case), e.g. the store's custom secret header. */
	readonly webhookHeaders: string[];

	searchAreas?(rt: ProviderRuntime, query: string, country: string): Promise<Area[]>;
	quoteRates(rt: ProviderRuntime, query: RateQuery): Promise<Rate[]>;
	book(rt: ProviderRuntime, input: BookInput): Promise<Booking>;
	cancel?(rt: ProviderRuntime, providerShipmentId: string, reason: string): Promise<{ status: ShipmentStatus }>;
	track(rt: ProviderRuntime, providerShipmentId: string): Promise<Tracking>;
	labelData(rt: ProviderRuntime, providerShipmentId: string): Promise<LabelData>;
	/** Only when `capabilities.carrierLabelPdf`: a short-lived URL to the carrier's own label. */
	carrierLabelPdf?(rt: ProviderRuntime, providerShipmentId: string, size: "100x150mm" | "4x6in" | "A6"): Promise<{ url: string; expiresAt?: string }>;
	verifyWebhook(rt: ProviderRuntime, webhook: RawWebhook): Promise<WebhookVerdict>;
	parseWebhook(rt: ProviderRuntime, webhook: RawWebhook): ShippingWebhookEvent[];
}

const SHIPMENT_STATUS_KEYS: Record<ShipmentStatus, true> = {
	booking: true,
	confirmed: true,
	allocated: true,
	picking_up: true,
	picked_up: true,
	in_transit: true,
	out_for_delivery: true,
	delivered: true,
	on_hold: true,
	failed: true,
	returning: true,
	returned: true,
	cancelled: true,
	rejected: true,
};

/** Every ShipmentStatus, for validation and admin filters. The Record above keeps it exhaustive at compile time. */
export const SHIPMENT_STATUSES = Object.keys(SHIPMENT_STATUS_KEYS) as ShipmentStatus[];
