import type { CommerceEvent, EventSubscription } from "emdash-niaga-commerce-contracts";
import { describe, expect, it } from "vitest";
import { first, type Db } from "../src/server/db.js";
import { dispatchEvents, eventStmt, failedDeliveries, redeliver } from "../src/server/events.js";
import { addMinutes } from "../src/server/time.js";
import { createTestDb } from "../src/testing/d1.js";
import { NOW } from "./fixtures.js";

async function emit(db: Db, n: number, type: CommerceEvent["type"] = "order.paid", at = NOW) {
	for (let i = 0; i < n; i++) await eventStmt(db, { type, data: { orderId: String(i + 1), orderCode: `FQ-${i + 1}` }, actor: "test", now: at }).run();
}

function recorder(id: string, types: CommerceEvent["type"][], opts: { failFor?: string[]; maxAttempts?: number } = {}) {
	const seen: string[] = [];
	const sub: EventSubscription = {
		subscriber: id,
		types,
		...(opts.maxAttempts ? { maxAttempts: opts.maxAttempts } : {}),
		async handle(e) {
			const code = String((e.data as { orderCode?: string }).orderCode);
			if (opts.failFor?.includes(code)) throw new Error(`cannot handle ${code}`);
			seen.push(`${e.type}:${code}:${e.seq}`);
		},
	};
	return { sub, seen };
}

describe("events outbox and dispatcher", () => {
	it("delivers in seq order to each subscriber, only the types it asked for, once", async () => {
		const db = await createTestDb();
		const a = recorder("a", ["order.paid"]);
		const b = recorder("b", ["shipment.booked"]);
		await dispatchEvents(db, [a.sub, b.sub], { now: NOW }); // cursors start
		await emit(db, 2);
		await emit(db, 1, "shipment.booked");
		const r = await dispatchEvents(db, [a.sub, b.sub], { now: NOW });
		expect(r).toMatchObject({ delivered: 3, retried: 0, parked: 0 });
		expect(a.seen).toEqual(["order.paid:FQ-1:1", "order.paid:FQ-2:2"]);
		expect(b.seen).toEqual(["shipment.booked:FQ-1:3"]);
		await dispatchEvents(db, [a.sub, b.sub], { now: NOW });
		expect(a.seen).toHaveLength(2);
	});

	it("retries a failing delivery with backoff and holds later events for that subscriber only", async () => {
		const db = await createTestDb();
		const flaky = recorder("flaky", ["order.paid"], { failFor: ["FQ-1"] });
		const ok = recorder("ok", ["order.paid"]);
		await emit(db, 2);
		const r = await dispatchEvents(db, [flaky.sub, ok.sub], { now: NOW });
		expect(r).toMatchObject({ delivered: 2, retried: 1 });
		expect(flaky.seen).toEqual([]); // FQ-2 waits behind FQ-1: order is kept
		expect(ok.seen).toHaveLength(2);
		expect(await first(db, "SELECT status, attempts, next_attempt_at FROM niaga_event_deliveries")).toEqual({ status: "retry", attempts: 1, next_attempt_at: addMinutes(NOW, 1) });
		await dispatchEvents(db, [flaky.sub], { now: addMinutes(NOW, 0.5) }); // too early: nothing happens
		expect(await first(db, "SELECT attempts FROM niaga_event_deliveries")).toEqual({ attempts: 1 });
		flaky.sub.handle = (async (e) => void flaky.seen.push(String((e.data as { orderCode: string }).orderCode))) as EventSubscription["handle"];
		await dispatchEvents(db, [flaky.sub], { now: addMinutes(NOW, 2) });
		expect(flaky.seen).toEqual(["FQ-1", "FQ-2"]);
		expect(await first(db, "SELECT status FROM niaga_event_deliveries")).toEqual({ status: "delivered" });
	});

	it("parks a delivery after maxAttempts, shows it to the admin, moves on, and can deliver it again by hand", async () => {
		const db = await createTestDb();
		const bad = recorder("bad", ["order.paid"], { failFor: ["FQ-1"], maxAttempts: 2 });
		await emit(db, 2);
		await dispatchEvents(db, [bad.sub], { now: NOW });
		const r = await dispatchEvents(db, [bad.sub], { now: addMinutes(NOW, 5) });
		expect(r.parked).toBe(1);
		expect(bad.seen).toEqual(["order.paid:FQ-2:2"]);
		const failed = await failedDeliveries(db);
		expect(failed).toMatchObject([{ subscriber: "bad", status: "failed", attempts: 2, last_error: "cannot handle FQ-1", type: "order.paid" }]);
		bad.sub.handle = (async () => undefined) as EventSubscription["handle"];
		expect(await redeliver(db, [bad.sub], failed[0]!.event_id, "bad", NOW)).toEqual({ ok: true });
		expect(await failedDeliveries(db)).toEqual([]);
	});

	it("a lease keeps two dispatchers off the same subscriber", async () => {
		const db = await createTestDb();
		let concurrent = 0;
		let max = 0;
		const sub: EventSubscription = {
			subscriber: "slow",
			types: ["order.paid"],
			async handle() {
				concurrent++;
				max = Math.max(max, concurrent);
				await new Promise((r) => setTimeout(r, 10));
				concurrent--;
			},
		};
		await emit(db, 3);
		const [x, y] = await Promise.all([dispatchEvents(db, [sub], { now: NOW }), dispatchEvents(db, [sub], { now: NOW })]);
		expect(x.delivered + y.delivered).toBe(3);
		expect(max).toBe(1);
	});

	it("a subscriber that appears later does not replay old history", async () => {
		const db = await createTestDb();
		await emit(db, 1, "order.paid", "2026-11-20T00:00:00.000Z"); // a week old
		await emit(db, 1, "order.paid", NOW);
		const late = recorder("late", ["order.paid"]);
		const r = await dispatchEvents(db, [late.sub], { now: NOW });
		expect(r).toMatchObject({ delivered: 1, skipped: 1 });
		expect(late.seen).toEqual(["order.paid:FQ-1:2"]);
	});
});
