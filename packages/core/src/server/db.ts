/**
 * The slice of D1 core uses, typed structurally so the same code runs on Cloudflare D1 and on the node:sqlite shim the
 * tests use (testing/d1.ts). Nothing here imports cloudflare:workers.
 */

export interface DbMeta {
	changes?: number;
	last_row_id?: number;
}

export interface DbResult<T = Record<string, unknown>> {
	results?: T[];
	success?: boolean;
	meta?: DbMeta;
}

export interface DbStatement {
	bind(...values: unknown[]): DbStatement;
	first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
	all<T = Record<string, unknown>>(): Promise<DbResult<T>>;
	run(): Promise<DbResult>;
}

export interface Db {
	prepare(sql: string): DbStatement;
	/** All statements in one transaction: all commit or none do. */
	batch(statements: DbStatement[]): Promise<DbResult[]>;
}

const clean = (params: unknown[]) => params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p));

export async function all<T>(db: Db, sql: string, ...params: unknown[]): Promise<T[]> {
	const r = await db.prepare(sql).bind(...clean(params)).all<T>();
	return r.results ?? [];
}

export async function first<T>(db: Db, sql: string, ...params: unknown[]): Promise<T | null> {
	return (await db.prepare(sql).bind(...clean(params)).first<T>()) ?? null;
}

export async function run(db: Db, sql: string, ...params: unknown[]): Promise<DbResult> {
	return db.prepare(sql).bind(...clean(params)).run();
}

export const stmt = (db: Db, sql: string, ...params: unknown[]): DbStatement => db.prepare(sql).bind(...clean(params));

export const changes = (r: DbResult | undefined) => r?.meta?.changes ?? 0;

export async function audit(db: Db, actor: string, action: string, entity: string, entityId: string | number | null, detail?: unknown, at = new Date().toISOString()) {
	await run(
		db,
		"INSERT INTO niaga_audit_log (actor, action, entity, entity_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		actor,
		action,
		entity,
		entityId == null ? null : String(entityId),
		detail == null ? null : JSON.stringify(detail),
		at,
	);
}

/** D1 and node:sqlite both surface constraint failures as error messages; this keeps the matching in one place. */
export const isConstraint = (err: unknown, needle: string) => String((err as Error)?.message ?? err).includes(needle);

/** "?, ?, ?" for an IN list. */
export const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(", ");
