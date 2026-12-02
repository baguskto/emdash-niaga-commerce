/**
 * Commerce events: how core tells other plugins what happened (the print station listens to `order.paid` and
 * `shipment.booked`; notifications listen to most of them).
 *
 * Delivery model (transactional outbox):
 * - core writes the event row in the SAME D1 batch as the state change it describes, so an event exists if and only
 *   if the change committed (no "paid but never announced", no "announced but rolled back");
 * - a dispatcher (queue consumer when a Queue binding exists, otherwise the per-minute EmDash cron and an inline
 *   attempt after the request) calls subscribers in order of `seq`;
 * - delivery is at least once. Subscribers deduplicate on `event.id` (the print station's job_key does this);
 * - a subscriber that throws is retried with backoff and, after the limit, parked as failed and shown in the admin
 *   (FaRaQueen audit L6: failed deliveries were invisible).
 * Events carry ids and small facts, never secrets or full personal data: subscribers read details through
 * `OrderDocumentSource` or core's server API with their own authority.
 */
import type { Money } from "./common.js";
import type { PaymentMethodFamily, PaymentStatus } from "./payment.js";
import type { ShipmentStatus } from "./shipping.js";

interface EventBase<T extends string, D> {
	/** ULID, unique per event. */
	id: string;
	type: T;
	/** Monotonic per store; dispatch order. */
	seq: number;
	occurredAt: string;
	/** Who caused it: "buyer", "system", "cron", "webhook:mayar", or an admin email. */
	actor: string;
	data: D;
}

export type CommerceEvent =
	| EventBase<"order.created", { orderId: string; orderCode: string; total: Money; reservationExpiresAt: string }>
	| EventBase<
			"order.paid",
			{
				orderId: string;
				orderCode: string;
				total: Money;
				method?: PaymentMethodFamily;
				/** True when the payment landed after expiry or cancel and stock was taken again (audit H2). */
				late: boolean;
				/** True when stock was gone for a late payment: the order is flagged for the admin, never shipped blind. */
				needsAttention: boolean;
			}
	  >
	| EventBase<"order.expired" | "order.cancelled", { orderId: string; orderCode: string; reason: string }>
	| EventBase<"order.status", { orderId: string; orderCode: string; from: string; to: string }>
	| EventBase<"payment.updated", { orderId: string; provider: string; invoiceId: string; status: PaymentStatus }>
	| EventBase<"payment.fee_settled", { orderId: string; provider: string; fee: Money; estimated: false }>
	| EventBase<"refund.recorded", { orderId: string; refundId: string; amount: Money; via: "api" | "manual"; status: "pending" | "succeeded" | "failed" }>
	| EventBase<"shipment.booked", { orderId: string; orderCode: string; shipmentId: string; provider: string; waybill?: string; kind: "outbound" | "resend" | "return" }>
	| EventBase<"shipment.waybill", { orderId: string; shipmentId: string; waybill: string }>
	| EventBase<"shipment.status", { orderId: string; shipmentId: string; status: ShipmentStatus }>
	| EventBase<"shipment.cancelled", { orderId: string; shipmentId: string; reason: string }>
	| EventBase<"stock.low", { variantId: string; sku: string; available: number; threshold: number }>
	| EventBase<"stock.adjusted", { variantId: string; sku: string; delta: number; reason: string }>
	| EventBase<"print.job_claimed" | "print.job_printed" | "print.job_failed", { jobId: string; orderId: string; kind: string; station: string }>
	| EventBase<"cart.abandoned", { cartId: string; reminderNumber: number }>
	| EventBase<"review.submitted", { reviewId: string; orderId: string; productId: string; verified: boolean }>;

export type CommerceEventType = CommerceEvent["type"];

export type EventOf<T extends CommerceEventType> = Extract<CommerceEvent, { type: T }>;

export interface EventSubscription<T extends CommerceEventType = CommerceEventType> {
	/** Stable subscriber id ("print-station:auto-queue"); delivery state is tracked per subscriber. */
	subscriber: string;
	types: T[];
	handle(event: EventOf<T>): Promise<void>;
	/** Attempts before the delivery is parked as failed. Default 8. */
	maxAttempts?: number;
}
