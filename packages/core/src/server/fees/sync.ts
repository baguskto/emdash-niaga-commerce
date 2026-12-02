/**
 * The fee the gateway actually charged. Some gateways report it only later than the payment (Mayar: only in its
 * transactions list, as mayar_fee plus xendit_fee), so the cron reads it in bulk through the provider's
 * listActualFees() and stores the total on the payment with its breakdown. A record whose gross amount differs from
 * what we billed is left alone and reported; a fee already stored is never overwritten. Ported from FaRaQueen
 * lib/mayar-fees.ts syncGatewayFees, provider-agnostic.
 */
import type { ActualFee, PaymentProvider } from "emdash-niaga-commerce-contracts";
import { all, run, type Db } from "../db.js";
import type { Bound } from "../providers.js";
import { nowIso } from "../time.js";

export interface FeeSyncResult {
	checked: number;
	filled: number;
	notFound: number;
	mismatched: string[];
}

export async function syncGatewayFees(db: Db, payment: Bound<PaymentProvider>, opts: { since?: string; until?: string; limit?: number; now?: string; maxPages?: number } = {}): Promise<FeeSyncResult> {
	const now = opts.now ?? nowIso();
	const out: FeeSyncResult = { checked: 0, filled: 0, notFound: 0, mismatched: [] };
	if (!payment.provider.capabilities.actualFees || !payment.provider.listActualFees) return out;
	const rows = await all<{ id: number; code: string; amount: number; currency: string; provider_trx_id: string; paid_at: string }>(
		db,
		`SELECT p.id, o.code, p.amount, p.currency, p.provider_trx_id, o.paid_at FROM niaga_payments p JOIN niaga_orders o ON o.id = p.order_id
		 WHERE p.provider = ? AND p.status IN ('paid', 'refunded') AND p.fee IS NULL AND p.provider_trx_id IS NOT NULL
			AND o.paid_at >= ? AND o.paid_at <= ? ORDER BY o.paid_at DESC LIMIT ?`,
		payment.provider.id,
		opts.since ?? "0000",
		opts.until ?? "9999",
		opts.limit ?? 100,
	);
	out.checked = rows.length;
	if (!rows.length) return out;
	const wanted = new Set(rows.map((r) => r.provider_trx_id));
	const from = new Date(Date.parse(rows.at(-1)!.paid_at) - 86_400_000).toISOString();
	const found = new Map<string, ActualFee>();
	let cursor: string | undefined;
	for (let page = 0; page < (opts.maxPages ?? 5); page++) {
		const res = await payment.provider.listActualFees(payment.rt, { from, to: now, ...(cursor ? { cursor } : {}) });
		for (const f of res.fees) if (wanted.has(f.transactionId)) found.set(f.transactionId, f);
		cursor = (res as { cursor?: string }).cursor;
		if (!cursor || [...wanted].every((id) => found.has(id))) break;
	}
	for (const r of rows) {
		const f = found.get(r.provider_trx_id);
		if (!f) {
			out.notFound++;
			await run(db, "UPDATE niaga_payments SET fee_checked_at = ? WHERE id = ?", now, r.id);
			continue;
		}
		if (f.grossAmount.amount !== r.amount || f.grossAmount.currency !== r.currency) {
			out.mismatched.push(r.code);
			await run(db, "UPDATE niaga_payments SET fee_checked_at = ? WHERE id = ?", now, r.id);
			continue;
		}
		const res = await run(
			db,
			"UPDATE niaga_payments SET fee = ?, fee_detail = ?, fee_checked_at = ? WHERE id = ? AND fee IS NULL",
			f.total.amount,
			JSON.stringify({ source: `${payment.provider.id} listActualFees`, parts: f.parts.map((p) => ({ kind: p.kind, label: p.label, amount: p.amount.amount })), method: f.method ?? null, settledAt: f.settledAt ?? null }),
			now,
			r.id,
		);
		if ((res.meta?.changes ?? 0) > 0) out.filled++;
	}
	return out;
}
