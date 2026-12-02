/** Wiring shared by the ported FaRaQueen tests: one store, mock providers, the same NOW. */
import type { MockPaymentProvider, MockShippingProvider } from "emdash-niaga-commerce-contracts/testing";
import { first, all, type Db } from "../src/server/db.js";
import { placeOrder, type CheckoutDeps } from "../src/server/checkout.js";
import { markOrderPaid } from "../src/server/orders.js";
import type { Bound } from "../src/server/providers.js";
import type { StoreSettings } from "../src/server/settings.js";
import type { WebhookDeps } from "../src/server/webhooks.js";
import { checkoutInput, mockPayment, mockShipping, NOW, testSettings } from "./fixtures.js";

export interface World {
	db: Db;
	settings: StoreSettings;
	pay: Bound<MockPaymentProvider>;
	ship: Bound<MockShippingProvider>;
	deps: (over?: Partial<CheckoutDeps>) => CheckoutDeps;
	webhookDeps: (over?: Partial<WebhookDeps>) => WebhookDeps;
	ctx: { settings: StoreSettings; now: string };
}

export function world(db: Db, over: Partial<StoreSettings> = {}): World {
	const settings = testSettings(over);
	const pay = mockPayment();
	const ship = mockShipping();
	return {
		db,
		settings,
		pay,
		ship,
		deps: (o = {}) => ({ db, payment: pay, shipping: ship, settings, now: NOW, ...o }),
		webhookDeps: (o = {}) => ({ db, settings, payment: async (id) => (id === pay.provider.id ? pay : null), shipping: async (id) => (id === ship.provider.id ? ship : null), now: NOW, ...o }),
		ctx: { settings, now: NOW },
	};
}

export const variant = (db: Db, id: number) => first<{ stock: number; reserved: number }>(db, "SELECT stock, reserved FROM niaga_variants WHERE id = ?", id);

export async function paidOrder(w: World, over: Record<string, unknown> = {}) {
	const o = await placeOrder(w.deps(), checkoutInput(over) as never);
	await markOrderPaid(w.db, o.orderId, { method: "QRIS", family: "qris" }, w.ctx);
	return o;
}

/** The stock invariant: reserved units are exactly the units of orders still waiting for payment. */
export async function expectReservationsMatchPendingOrders(db: Db, expect: (v: unknown) => { toEqual(x: unknown): void }) {
	const rows = await all<{ id: number; reserved: number; pending: number }>(
		db,
		`SELECT v.id, v.reserved,
			COALESCE((SELECT sum(i.qty) FROM niaga_order_items i JOIN niaga_orders o ON o.id = i.order_id
				WHERE i.variant_id = v.id AND o.status = 'pending_payment' AND o.payment_status = 'unpaid'), 0) AS pending
		 FROM niaga_variants v`,
	);
	for (const r of rows) expect({ variant: r.id, reserved: r.reserved }).toEqual({ variant: r.id, reserved: r.pending });
}

/** Invoice ids the mock payment provider issued, in order. */
export const invoices = (w: World) => [...w.pay.provider.invoices.values()];
