import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate, migrationScript } from "../src/server/migrate.js";
import { createTestDb } from "../src/testing/d1.js";
import { NOW } from "./fixtures.js";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("schema and migrations", () => {
	it("creates every niaga_ table and nothing outside the prefix", async () => {
		const db = await createTestDb();
		const rows = db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
		const names = rows.map((r) => r.name).filter((n) => !n.startsWith("niaga_products_fts_"));
		expect(names.every((n) => n.startsWith("niaga_"))).toBe(true);
		for (const t of ["niaga_products", "niaga_variants", "niaga_orders", "niaga_events", "niaga_fee_invoices", "niaga_accounts", "niaga_migrations", "niaga_refunds"]) {
			expect(names).toContain(t);
		}
	});

	it("records each migration once; running again changes nothing", async () => {
		const db = await createTestDb();
		expect(await migrate(db)).toEqual([]);
		const applied = db.sqlite.prepare("SELECT id FROM niaga_migrations ORDER BY id").all() as { id: string }[];
		expect(applied.map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id));
		expect((db.sqlite.prepare("SELECT count(*) AS n FROM niaga_fee_rates").get() as { n: number }).n).toBe(1);
	});

	it("every statement is re-runnable on a migrated database", async () => {
		const db = await createTestDb();
		for (const m of MIGRATIONS) for (const s of m.statements) db.sqlite.exec(s);
		expect((db.sqlite.prepare("SELECT count(*) AS n FROM niaga_fee_rates").get() as { n: number }).n).toBe(1);
	});

	it("keeps trigger bodies whole when splitting the SQL", () => {
		const triggers = MIGRATIONS.flatMap((m) => m.statements).filter((s) => /^CREATE TRIGGER/i.test(s));
		expect(triggers).toHaveLength(4);
		for (const t of triggers) expect(t).toMatch(/BEGIN SELECT RAISE\(ABORT, '[^']+'\); END$/);
	});

	it("the generated module is in step with migrations/*.sql", () => {
		expect(() => execFileSync("node", ["scripts/gen-migrations.mjs", "--check"], { cwd: root, stdio: "pipe" })).not.toThrow();
	});

	it("the wrangler script applies cleanly to an empty database and records the migrations", async () => {
		const db = await createTestDb({ migrate: false });
		db.sqlite.exec(migrationScript(NOW));
		const applied = db.sqlite.prepare("SELECT id FROM niaga_migrations").all() as { id: string }[];
		expect(applied).toHaveLength(MIGRATIONS.length);
		expect(await migrate(db)).toEqual([]);
	});

	it("never lets reserved exceed stock", async () => {
		const db = await createTestDb();
		db.sqlite.exec(`INSERT INTO niaga_products (id, slug, name, base_price, created_at, updated_at) VALUES (1, 'p', 'P', 1000, '${NOW}', '${NOW}')`);
		db.sqlite.exec(`INSERT INTO niaga_variants (id, product_id, sku, stock, created_at, updated_at) VALUES (1, 1, 'P-1', 2, '${NOW}', '${NOW}')`);
		expect(() => db.sqlite.exec("UPDATE niaga_variants SET reserved = 3 WHERE id = 1")).toThrow(/CHECK/);
		expect(() => db.sqlite.exec("UPDATE niaga_variants SET stock = -1 WHERE id = 1")).toThrow(/CHECK/);
	});
});
