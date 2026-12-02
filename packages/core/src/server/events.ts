/**
 * The events outbox (contracts events.ts). Core writes the event row in the SAME D1 batch as the change it describes,
 * so an event exists if and only if the change committed. The dispatcher delivers to subscribers (the print station,
 * core's own notifications) in seq order, at least once: one cursor per subscriber, a lease so two dispatchers do not
 * work the same subscriber at once, retries with backoff, and after maxAttempts the delivery is parked as failed and
 * shown in the admin (FaRaQueen audit L6), so one broken subscriber never blocks the others.
 */
import type { CommerceEvent, CommerceEventType, EventSubscription } from "emdash-niaga-commerce-contracts";
import { all, changes, first, run, stmt, type Db, type DbStatement } from "./db.js";
import { addMinutes, nowIso } from "./time.js";
import { ulid } from "./util.js";

export type EventData = Record<string, unknown>;

/**
 * Outbox insert for a batch. `guard` is the batch's SQL condition (e.g. "order still unpaid"): the event is written only
 * when the change it announces happens.
 */
export function eventStmt(db: Db, e: { type: CommerceEventType; data: EventData; actor: string; now: string; guard?: string }): DbStatement {
	const id = ulid(Date.parse(e.now) || Date.now());
	return stmt(
		db,
		`INSERT INTO niaga_events (id, type, actor, data, occurred_at) SELECT ?, ?, ?, ?, ? ${e.guard ? `WHERE ${e.guard}` : ""}`,
		id,
		e.type,
		e.actor,
		JSON.stringify(e.data),
		e.now,
	);
}

/**
 * Outbox insert whose data comes from SQL (an order id known only inside the batch). `dataSql` is a json_object(...)
 * expression over `fromSql`.
 */
export function eventStmtSql(db: Db, e: { type: CommerceEventType; dataSql: string; fromSql: string; params: unknown[]; actor: string; now: string }): DbStatement {
	return stmt(db, `INSERT INTO niaga_events (id, type, actor, data, occurred_at) SELECT ?, ?, ?, ${e.dataSql}, ? ${e.fromSql}`, ulid(Date.parse(e.now) || Date.now()), e.type, e.actor, e.now, ...e.params);
}

interface EventRow {
	seq: number;
	id: string;
	type: string;
	actor: string;
	data: string;
	occurred_at: string;
}

const toEvent = (r: EventRow): CommerceEvent => ({ id: r.id, seq: r.seq, type: r.type, occurredAt: r.occurred_at, actor: r.actor, data: JSON.parse(r.data) }) as CommerceEvent;

export const latestEvents = async (db: Db, limit = 50) => (await all<EventRow>(db, "SELECT * FROM niaga_events ORDER BY seq DESC LIMIT ?", limit)).map(toEvent);

export interface DispatchOptions {
	now?: string;
	/** Events per subscriber per run. */
	limit?: number;
	/** How long a dispatcher owns a subscriber's cursor. */
	leaseSeconds?: number;
	/** A new subscriber does not receive events older than this when it first appears (no history replay). */
	historyHours?: number;
}

export interface DispatchReport {
	delivered: number;
	retried: number;
	parked: number;
	skipped: number;
}

/** Minutes before retry n (1, 2, 4, 8 ... capped at 6 hours). */
export const backoffMinutes = (attempt: number) => Math.min(360, 2 ** Math.max(0, attempt - 1));

/** Delivers pending events to every subscriber. Safe to run from the cron, a queue consumer and after a request. */
export async function dispatchEvents(db: Db, subscribers: readonly EventSubscription[], opts: DispatchOptions = {}): Promise<DispatchReport> {
	const report: DispatchReport = { delivered: 0, retried: 0, parked: 0, skipped: 0 };
	for (const sub of subscribers) {
		const r = await dispatchTo(db, sub, opts);
		report.delivered += r.delivered;
		report.retried += r.retried;
		report.parked += r.parked;
		report.skipped += r.skipped;
	}
	return report;
}

async function dispatchTo(db: Db, sub: EventSubscription, opts: DispatchOptions): Promise<DispatchReport> {
	const now = opts.now ?? nowIso();
	const report: DispatchReport = { delivered: 0, retried: 0, parked: 0, skipped: 0 };
	await run(db, "INSERT OR IGNORE INTO niaga_event_cursors (subscriber, last_seq, created_at, updated_at) VALUES (?, 0, ?, ?)", sub.subscriber, now, now);
	const leaseUntil = new Date(Date.parse(now) + (opts.leaseSeconds ?? 60) * 1000).toISOString();
	const lease = await run(db, "UPDATE niaga_event_cursors SET lease_until = ?, updated_at = ? WHERE subscriber = ? AND (lease_until IS NULL OR lease_until < ?)", leaseUntil, now, sub.subscriber, now);
	if (!changes(lease)) return report;
	try {
		const cursor = (await first<{ last_seq: number; created_at: string }>(db, "SELECT last_seq, created_at FROM niaga_event_cursors WHERE subscriber = ?", sub.subscriber))!;
		const historyFloor = new Date(Date.parse(cursor.created_at) - (opts.historyHours ?? 24) * 3_600_000).toISOString();
		const rows = await all<EventRow>(db, "SELECT * FROM niaga_events WHERE seq > ? ORDER BY seq LIMIT ?", cursor.last_seq, opts.limit ?? 100);
		const types = new Set<string>(sub.types);
		let last = cursor.last_seq;
		for (const row of rows) {
			if (!types.has(row.type) || row.occurred_at < historyFloor) {
				last = row.seq;
				report.skipped++;
				continue;
			}
			const state = await first<{ status: string; attempts: number; next_attempt_at: string | null }>(
				db,
				"SELECT status, attempts, next_attempt_at FROM niaga_event_deliveries WHERE event_id = ? AND subscriber = ?",
				row.id,
				sub.subscriber,
			);
			if (state?.status === "retry" && state.next_attempt_at && state.next_attempt_at > now) break; // keep order: wait
			try {
				await sub.handle(toEvent(row) as never);
				if (state) await run(db, "UPDATE niaga_event_deliveries SET status = 'delivered', updated_at = ? WHERE event_id = ? AND subscriber = ?", now, row.id, sub.subscriber);
				last = row.seq;
				report.delivered++;
			} catch (err) {
				const attempts = (state?.attempts ?? 0) + 1;
				const message = String((err as Error)?.message ?? err).slice(0, 500);
				const parked = attempts >= (sub.maxAttempts ?? 8);
				await run(
					db,
					`INSERT INTO niaga_event_deliveries (event_id, subscriber, status, attempts, next_attempt_at, last_error, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(event_id, subscriber) DO UPDATE SET status = excluded.status, attempts = excluded.attempts,
						next_attempt_at = excluded.next_attempt_at, last_error = excluded.last_error, updated_at = excluded.updated_at`,
					row.id,
					sub.subscriber,
					parked ? "failed" : "retry",
					attempts,
					parked ? null : addMinutes(now, backoffMinutes(attempts)),
					message,
					now,
					now,
				);
				if (parked) {
					last = row.seq; // parked: shown in the admin, the subscriber moves on
					report.parked++;
					continue;
				}
				report.retried++;
				break;
			}
		}
		if (last !== cursor.last_seq) await run(db, "UPDATE niaga_event_cursors SET last_seq = ?, updated_at = ? WHERE subscriber = ?", last, now, sub.subscriber);
	} finally {
		await run(db, "UPDATE niaga_event_cursors SET lease_until = NULL WHERE subscriber = ? AND lease_until = ?", sub.subscriber, leaseUntil);
	}
	return report;
}

/** Parked and retrying deliveries, newest first, for the admin. */
export const failedDeliveries = (db: Db) =>
	all<{ event_id: string; subscriber: string; status: string; attempts: number; last_error: string | null; updated_at: string; type: string; data: string }>(
		db,
		`SELECT d.event_id, d.subscriber, d.status, d.attempts, d.last_error, d.updated_at, e.type, e.data
		 FROM niaga_event_deliveries d JOIN niaga_events e ON e.id = d.event_id WHERE d.status IN ('failed', 'retry') ORDER BY d.updated_at DESC LIMIT 100`,
	);

/** Admin "Retry": delivers one parked event to its subscriber now. */
export async function redeliver(db: Db, subscribers: readonly EventSubscription[], eventId: string, subscriber: string, now = nowIso()) {
	const sub = subscribers.find((s) => s.subscriber === subscriber);
	const row = await first<EventRow>(db, "SELECT * FROM niaga_events WHERE id = ?", eventId);
	if (!sub || !row) return { ok: false as const, error: "not_found" };
	try {
		await sub.handle(toEvent(row) as never);
	} catch (err) {
		await run(db, "UPDATE niaga_event_deliveries SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE event_id = ? AND subscriber = ?", String((err as Error)?.message ?? err).slice(0, 500), now, eventId, subscriber);
		return { ok: false as const, error: String((err as Error)?.message ?? err).slice(0, 200) };
	}
	await run(db, "UPDATE niaga_event_deliveries SET status = 'delivered', updated_at = ? WHERE event_id = ? AND subscriber = ?", now, eventId, subscriber);
	return { ok: true as const };
}
