/**
 * Print station contracts (emdash-niaga-autoprint, optional per store, carrier-agnostic and international).
 *
 * The print station renders operational documents (shipping label or packing slip sticker, buyer invoice, packing
 * list, test sheet), runs the exactly-once print queue behind "Auto print mode", and keeps reprint history.
 * Shaped by FaRaQueen's labels.ts, barcodes.ts, autoprint.ts, admin/cetak/* and docs/PRINTING.md.
 *
 * Who supplies what:
 * - core implements `OrderDocumentSource` (order, items, buyer, seller identity, invoice numbers);
 * - the active shipping plugin supplies `LabelData` (contracts/shipping.ts), which core forwards through
 *   `OrderDocumentSource.shipment()` so the print station never talks to a carrier;
 * - the print station implements `PrintStation` and subscribes to `order.paid` and `shipment.booked` events.
 *
 * Out of scope for the print station, on purpose: carrier API calls, booking, payment state, stock. It reads data,
 * renders documents and records print jobs. It works with no shipping plugin at all (packing slips and invoices).
 */
import type { Address, Money } from "./common.js";
import type { LabelData, ShipmentStatus } from "./shipping.js";

/** Physical media. Labels default to 100x150mm (same stock as 4x6in within 2 mm). */
export type PaperSize =
	| "100x150mm"
	| "4x6in"
	| "A6"
	| "A5"
	| "A4"
	| "letter"
	/** Four A6 labels on one A4 with cut marks (offices without a thermal printer). */
	| "A4-4up"
	/** Four 4x6 labels on US letter. */
	| "letter-4up";

export type DocumentKind = "shipping_label" | "packing_slip" | "invoice" | "packing_list" | "test_sheet";

/** Seller identity printed on documents. Comes from core settings, translated per store locale. */
export interface SellerIdentity {
	name: string;
	logoUrl?: string;
	address: Address;
	phone?: string;
	website?: string;
	taxId?: string;
}

export interface DocumentLine {
	sku: string;
	name: string;
	variantLabel?: string;
	quantity: number;
	/** Present on invoices only; never printed on labels or slips. */
	unitPrice?: Money;
	lineTotal?: Money;
	weightGrams: number;
	imageUrl?: string;
}

/** Order data for every document kind. Prices are optional so label templates cannot print them by mistake. */
export interface OrderDocumentData {
	orderId: string;
	orderCode: string;
	/** Scannable order barcode value (Code 128 set C friendly when numeric). */
	orderBarcode: string;
	placedAt: string;
	paidAt?: string;
	buyer: { name: string; phone?: string; email?: string };
	shipTo: Address;
	shipFrom: Address;
	seller: SellerIdentity;
	lines: DocumentLine[];
	totalWeightGrams: number;
	buyerNote?: string;
	/** Link printed as a QR so the buyer or the packer can open the order page. */
	trackingPageUrl?: string;
	invoice?: {
		number: string;
		issuedAt: string;
		subtotal: Money;
		discount: Money;
		shipping: Money;
		tax?: Money;
		total: Money;
		paymentMethod?: string;
	};
}

export interface ShipmentDocumentData {
	shipmentId: string;
	status: ShipmentStatus;
	label: LabelData;
	/** How many times this shipment's label was printed before this job (reprint marker "REPRINT #2"). */
	previousPrints: number;
}

/** Implemented by core. Read-only. */
export interface OrderDocumentSource {
	order(orderId: string): Promise<OrderDocumentData | null>;
	/** The active (non-cancelled) outbound shipment with carrier label data, or null for a packing slip. */
	shipment(orderId: string): Promise<ShipmentDocumentData | null>;
	/** Orders that may be packed (paid, not cancelled); the print station refuses others (audit M5). */
	packable(orderIds: string[]): Promise<{ ok: string[]; skipped: { orderId: string; reason: string }[] }>;
}

export interface RenderOptions {
	size: PaperSize;
	/** BCP 47 locale for dates, numbers and template strings. */
	locale: string;
	/** IANA zone for printed timestamps ("printed at 14:05"). */
	timeZone: string;
	/** Packing slip mode prints a big "NO WAYBILL YET" instead of the carrier barcode. */
	slip?: boolean;
}

/** A pluggable template: stores can override the sticker without forking the station. */
export interface DocumentTemplate {
	id: string;
	kind: DocumentKind;
	sizes: PaperSize[];
	/** Returns print-ready HTML (browser printing) or PDF bytes (agents such as PrintNode). */
	render(data: { order: OrderDocumentData; shipment?: ShipmentDocumentData | null }, opts: RenderOptions): Promise<{ html: string } | { pdf: Uint8Array }>;
}

/**
 * Print queue job. The claim is one INSERT ... SELECT that picks the oldest unclaimed candidate and writes the job in
 * the same statement, with `jobKey` UNIQUE as a second guard, so two stations polling at once never get the same
 * document. A claimed job is never handed out again, also when printing fails: a sticker printed twice is worse than
 * one the packer is asked to check (FaRaQueen migration 0006 print_jobs).
 */
export interface PrintJob {
	id: string;
	/** "label:<shipmentId>:<printCount>" or "slip:<orderId>". */
	jobKey: string;
	kind: DocumentKind;
	orderId: string;
	shipmentId?: string;
	station: string;
	status: "claimed" | "printed" | "failed";
	error?: string;
	claimedBy?: string;
	claimedAt: string;
	printedAt?: string;
}

/** How a rendered document reaches paper. Browser kiosk printing ships first; PrintNode is a later connector. */
export interface PrintConnector {
	id: "browser" | "printnode" | string;
	send(job: PrintJob, document: { html: string } | { pdf: Uint8Array }, opts: { size: PaperSize; copies: number }): Promise<{ ok: true } | { ok: false; error: string; retryable: boolean }>;
}

/** What the print station exposes to core and to other plugins. */
export interface PrintStation {
	registerTemplate(template: DocumentTemplate): void;
	/** Claims the next job for a station (auto print mode polls this). Returns null when there is nothing to print. */
	claimNext(station: string, opts: { includeSlips: boolean }): Promise<PrintJob | null>;
	complete(jobId: string, outcome: { ok: true } | { ok: false; error: string }): Promise<void>;
	/** Records a manual print so the next copy shows the reprint marker. */
	recordManualPrint(kind: DocumentKind, orderIds: string[], actor: string): Promise<void>;
}
