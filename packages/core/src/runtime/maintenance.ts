/**
 * Scheduled work, run by EmDash's per-minute maintenance cron (plugin cron tasks): every minute expire stale orders
 * after a payment re-check, dispatch outbox events and retry failed webhooks; every two hours poll carrier tracking for
 * missed webhooks and read actual gateway fees; daily purge old carts and expired sessions.
 */
import { registry } from "emdash-niaga-commerce-contracts";
import { purgeOldCarts } from "../server/cart.js";
import { run } from "../server/db.js";
import { syncGatewayFees } from "../server/fees/sync.js";
import { pollTracking } from "../server/fulfillment.js";
import { expireStaleOrders } from "../server/orders.js";
import { retryWebhooks } from "../server/webhooks.js";
import { nowIso } from "../server/time.js";
import type { Commerce } from "./host.js";

export const CRON_TASKS = {
	minute: { name: "niaga-minute", schedule: "* * * * *" },
	twoHours: { name: "niaga-2h", schedule: "17 */2 * * *" },
	daily: { name: "niaga-daily", schedule: "40 19 * * *" },
} as const;

export async function everyMinute(c: Commerce) {
	const now = nowIso();
	const expired = await expireStaleOrders(c.db, (id) => c.payment(id), { settings: c.settings, now });
	const webhooks = await retryWebhooks({ db: c.db, settings: c.settings, payment: (id) => c.payment(id), shipping: (id) => c.shipping(id), now });
	await c.dispatch();
	return { expired, webhooks };
}

export async function everyTwoHours(c: Commerce) {
	const now = nowIso();
	const tracking = await pollTracking(c.db, (id) => c.shipping(id), { settings: c.settings, now });
	const fees: Record<string, unknown> = {};
	for (const id of registry().payments.keys()) {
		const p = await c.payment(id);
		if (p?.provider.capabilities.actualFees) fees[id] = await syncGatewayFees(c.db, p, { now }).catch((err: Error) => ({ error: err.message }));
	}
	return { tracking, fees };
}

export async function daily(c: Commerce) {
	const now = nowIso();
	await purgeOldCarts(c.db, now);
	await run(c.db, "DELETE FROM niaga_account_sessions WHERE expires_at < ?", now);
	await run(c.db, "DELETE FROM niaga_rate_cache WHERE expires_at < ?", now);
	return { ok: true };
}
