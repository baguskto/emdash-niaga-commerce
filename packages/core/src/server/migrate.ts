/**
 * Applies the SQL migrations shipped in migrations/*.sql (bundled as MIGRATIONS), in order, each in one D1 batch with
 * its record in niaga_migrations, so a migration is applied entirely or not at all. Two modes, like EmDash's own core
 * migrations: `auto` runs on the first request of an isolate (small sites, local dev), and `niaga migrate` prints or
 * runs the same SQL through wrangler as a deploy step (bin/niaga.mjs).
 */
import { first, run, type Db } from "./db.js";
import { MIGRATIONS, type Migration } from "./migrations.generated.js";

export { MIGRATIONS, type Migration };

const TABLE = "CREATE TABLE IF NOT EXISTS niaga_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)";

export async function migrate(db: Db, now = new Date().toISOString()): Promise<string[]> {
	await run(db, TABLE);
	const applied: string[] = [];
	for (const m of MIGRATIONS) {
		if (await first(db, "SELECT 1 FROM niaga_migrations WHERE id = ?", m.id)) continue;
		await db.batch([
			...m.statements.map((s) => db.prepare(s)),
			db.prepare("INSERT OR IGNORE INTO niaga_migrations (id, applied_at) VALUES (?, ?)").bind(m.id, now),
		]);
		applied.push(m.id);
	}
	return applied;
}

const ready = new WeakMap<Db, Promise<void>>();

/** Once per isolate and database: the auto mode. A failure is not cached, so the next request tries again. */
export function ensureSchema(db: Db): Promise<void> {
	let p = ready.get(db);
	if (!p) {
		p = migrate(db).then(
			() => undefined,
			(err) => {
				ready.delete(db);
				throw err;
			},
		);
		ready.set(db, p);
	}
	return p;
}

/** All migrations as one SQL script for `wrangler d1 execute --file`, recording each in niaga_migrations. */
export function migrationScript(now = new Date().toISOString()): string {
	const parts = [`${TABLE};`];
	for (const m of MIGRATIONS) {
		parts.push(`-- ${m.id}`);
		for (const s of m.statements) parts.push(`${s};`);
		parts.push(`INSERT OR IGNORE INTO niaga_migrations (id, applied_at) VALUES ('${m.id}', '${now}');`);
	}
	return `${parts.join("\n")}\n`;
}
