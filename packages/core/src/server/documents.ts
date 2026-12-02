/**
 * OrderDocumentSource (contracts documents.ts): what the print station reads. Core gives order data and forwards the
 * carrier's LabelData, so the print station never talks to a carrier. Only paid, not cancelled orders are packable
 * (FaRaQueen audit M5); the reason for every skipped order is returned. `recordPrint` is the print station's only write:
 * a printed label, recorded server side (auto print, PrintNode) instead of through the admin API.
 */
import type { LabelData, OrderDocumentData, OrderDocumentSource, ShipmentDocumentData, ShipmentStatus, ShippingProvider } from "emdash-niaga-commerce-contracts";
import { all, first, placeholders, run, type Db } from "./db.js";
import { getOrder, getOrderItems, parseAddress } from "./orders.js";
import { orderPageUrl, originAddress, publicOrderUrl } from "./checkout.js";
import { activeShipment, recordPrint } from "./fulfillment.js";
import type { Bound } from "./providers.js";
import type { StoreSettings } from "./settings.js";

export const PACKABLE_STATUSES = ["paid", "packing", "ready_to_ship", "shipped", "delivered", "completed", "problem"];

export async function packable(db: Db, orderIds: string[] | number[]) {
	const ids = [...new Set((orderIds as (string | number)[]).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
	const rows = ids.length ? await all<{ id: number; code: string; status: string; payment_status: string }>(db, `SELECT id, code, status, payment_status FROM niaga_orders WHERE id IN (${placeholders(ids.length)})`, ...ids) : [];
	const byId = new Map(rows.map((r) => [r.id, r]));
	const ok: string[] = [];
	const skipped: { orderId: string; code: string; reason: string }[] = [];
	for (const id of ids) {
		const o = byId.get(id);
		if (!o) skipped.push({ orderId: String(id), code: `#${id}`, reason: "not_found" });
		else if (o.payment_status !== "paid" && o.payment_status !== "partially_refunded") skipped.push({ orderId: String(id), code: o.code, reason: `payment_${o.payment_status}` });
		else if (!PACKABLE_STATUSES.includes(o.status)) skipped.push({ orderId: String(id), code: o.code, reason: `status_${o.status}` });
		else ok.push(String(id));
	}
	return { ok, skipped };
}

/** Builds the source over a database, the store settings and a resolver for the shipping provider of a shipment. */
export function createDocumentSource(deps: { db: () => Promise<Db> | Db; settings: () => Promise<StoreSettings> | StoreSettings; shipping: (id: string) => Promise<Bound<ShippingProvider> | null> }): Required<OrderDocumentSource> {
	return {
		async order(orderId) {
			const db = await deps.db();
			const settings = await deps.settings();
			const o = await getOrder(db, Number(orderId));
			if (!o) return null;
			const items = await getOrderItems(db, o.id);
			const a = parseAddress(o);
			const from = originAddress(settings, o.shipping_provider ?? "");
			const paidWith = await first<{ method: string | null }>(db, "SELECT method FROM niaga_payments WHERE order_id = ? AND status IN ('paid','refunded') ORDER BY id DESC LIMIT 1", o.id);
			const data: OrderDocumentData = {
				orderId: String(o.id),
				orderCode: o.code,
				orderBarcode: o.code,
				placedAt: o.created_at,
				...(o.paid_at ? { paidAt: o.paid_at } : {}),
				buyer: { name: o.customer_name, phone: o.customer_phone, ...(o.customer_email ? { email: o.customer_email } : {}) },
				shipTo: { name: a.recipient, phone: a.phone, line1: a.line1, locality: a.area_label, ...(a.postal_code ? { postalCode: a.postal_code } : {}), country: a.country },
				shipFrom: from,
				seller: { name: settings.name, address: from, ...(settings.contact.whatsapp ? { phone: settings.contact.whatsapp } : {}), website: settings.siteUrl },
				lines: items.map((i) => ({
					sku: i.sku,
					name: i.name,
					...(i.option_label ? { variantLabel: i.option_label } : {}),
					quantity: i.qty,
					unitPrice: { amount: i.unit_price, currency: o.currency },
					lineTotal: { amount: i.unit_price * i.qty, currency: o.currency },
					weightGrams: i.weight_grams,
					...(i.image_url ? { imageUrl: i.image_url } : {}),
				})),
				totalWeightGrams: items.reduce((n, i) => n + i.weight_grams * i.qty, 0),
				...(o.note ? { buyerNote: o.note } : {}),
				trackingPageUrl: orderPageUrl(settings, o.code, o.access_token),
				publicTrackingUrl: publicOrderUrl(settings, o.code),
				...(o.courier_code && o.courier_service
					? { courier: { code: o.courier_code, serviceCode: o.courier_service, label: o.courier_label ?? `${o.courier_code.toUpperCase()} ${o.courier_service.toUpperCase()}` } }
					: {}),
				...(o.invoice_no
					? {
							invoice: {
								number: o.invoice_no,
								issuedAt: o.paid_at ?? o.created_at,
								subtotal: { amount: o.subtotal, currency: o.currency },
								discount: { amount: o.discount, currency: o.currency },
								shipping: { amount: o.shipping_fee - o.shipping_discount, currency: o.currency },
								...(o.tax ? { tax: { amount: o.tax, currency: o.currency } } : {}),
								total: { amount: o.total, currency: o.currency },
								...(paidWith?.method ? { paymentMethod: paidWith.method } : {}),
							},
						}
					: {}),
			};
			return data;
		},
		async shipment(orderId): Promise<ShipmentDocumentData | null> {
			const db = await deps.db();
			const s = await activeShipment(db, Number(orderId));
			if (!s || !s.provider_shipment_id || !s.waybill) return null;
			let label: LabelData | null = s.label_data ? (JSON.parse(s.label_data) as LabelData) : null;
			if (!label) {
				const shipping = await deps.shipping(s.provider);
				if (!shipping) return null;
				label = await shipping.provider.labelData(shipping.rt, s.provider_shipment_id);
				await run(db, "UPDATE niaga_shipments SET label_data = ? WHERE id = ?", JSON.stringify(label), s.id);
			}
			return { shipmentId: String(s.id), status: s.status as ShipmentStatus, label, previousPrints: s.label_print_count };
		},
		async packable(orderIds) {
			const r = await packable(await deps.db(), orderIds);
			return { ok: r.ok, skipped: r.skipped.map((s) => ({ orderId: s.orderId, reason: s.reason })) };
		},
		async recordPrint(orderId, docKind, station, reprint) {
			const settings = await deps.settings();
			const id = Number(orderId);
			if (!Number.isInteger(id) || id <= 0) return { recorded: false, reason: "not_found" };
			return recordPrint(await deps.db(), id, docKind, { station, reprint, actor: `print:${station.trim().slice(0, 40) || "station"}`, locale: settings.locale.defaultLocale });
		},
	};
}
