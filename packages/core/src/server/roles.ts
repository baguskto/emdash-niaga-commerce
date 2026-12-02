/**
 * Commerce roles on top of EmDash's auth (Cloudflare Access in production, EmDash maps IdP groups to role levels). An
 * explicit niaga_roles row by email wins; otherwise the EmDash level decides (staff from Contributor 20, owner from
 * Editor 40). Super admin (the store operator: fees, statements, the admin list) is only ever an explicit row, except
 * while no active super admin exists at all, when an EmDash Admin (50) is one so the first roles can be set.
 * Ported from FaRaQueen admin-users.ts and admin-gate.ts: the last active super admin can never be removed or demoted,
 * and nobody changes their own row.
 */
import { all, audit, first, run, type Db } from "./db.js";
import { NiagaError } from "./i18n.js";
import { nowIso } from "./time.js";
import { isEmail } from "./util.js";

export type CommerceRole = "superadmin" | "owner" | "staff";
export const ROLES: CommerceRole[] = ["superadmin", "owner", "staff"];

export interface Caller {
	email: string;
	/** EmDash role level: 10 subscriber, 20 contributor, 30 author, 40 editor, 50 admin. */
	role: number;
	name?: string | null;
}

export async function resolveRole(db: Db, user: Caller | null | undefined): Promise<CommerceRole | null> {
	if (!user?.email) return null;
	const email = user.email.trim().toLowerCase();
	const row = await first<{ role: CommerceRole; active: number }>(db, "SELECT role, active FROM niaga_roles WHERE email = ?", email);
	if (row) return row.active ? row.role : null;
	if (user.role >= 50) {
		const anySuper = await first(db, "SELECT 1 FROM niaga_roles WHERE role = 'superadmin' AND active = 1");
		return anySuper ? "owner" : "superadmin";
	}
	if (user.role >= 40) return "owner";
	if (user.role >= 20) return "staff";
	return null;
}

export const canSeeSales = (role: CommerceRole | null | undefined) => role === "owner" || role === "superadmin";
export const canSeeFees = (role: CommerceRole | null | undefined) => role === "superadmin";
export const canManageStore = (role: CommerceRole | null | undefined) => role === "owner" || role === "superadmin";
export const canManageRoles = (role: CommerceRole | null | undefined) => role === "superadmin";

/** What each role may open in the admin, for the page gate and the second check inside every route. */
export const ROLE_PAGES: Record<CommerceRole, string[]> = {
	staff: ["today", "orders", "products", "returns", "vouchers"],
	owner: ["today", "orders", "products", "returns", "vouchers", "reports", "settings"],
	superadmin: ["today", "orders", "products", "returns", "vouchers", "reports", "settings", "fees", "roles"],
};

export const listRoles = (db: Db) =>
	all<{ email: string; name: string | null; role: CommerceRole; active: number; last_seen_at: string | null; created_at: string }>(
		db,
		`SELECT email, name, role, active, last_seen_at, created_at FROM niaga_roles
		 ORDER BY active DESC, CASE role WHEN 'superadmin' THEN 0 WHEN 'owner' THEN 1 ELSE 2 END, email`,
	);

/** Adds or changes a role row. Refuses changes to your own row and anything that leaves no active super admin. */
export async function setRole(db: Db, input: { email: string; role: string; active?: boolean; name?: string | null }, actor: string, now = nowIso()) {
	const email = input.email.trim().toLowerCase();
	if (!isEmail(email) || email.length > 120) throw new NiagaError("invalid", "roles.bad_email");
	if (!ROLES.includes(input.role as CommerceRole)) throw new NiagaError("invalid", "roles.bad_role");
	if (email === actor.trim().toLowerCase()) throw new NiagaError("invalid", "roles.own_row");
	const before = await first<{ role: CommerceRole; active: number }>(db, "SELECT role, active FROM niaga_roles WHERE email = ?", email);
	const active = input.active ?? (before ? !!before.active : true);
	if (before?.role === "superadmin" && before.active && (input.role !== "superadmin" || !active)) {
		const others = await first<{ n: number }>(db, "SELECT count(*) AS n FROM niaga_roles WHERE role = 'superadmin' AND active = 1 AND email != ?", email);
		if (!others?.n) throw new NiagaError("invalid", "roles.last_superadmin");
	}
	await run(
		db,
		`INSERT INTO niaga_roles (email, name, role, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(email) DO UPDATE SET role = excluded.role, active = excluded.active, name = COALESCE(excluded.name, niaga_roles.name), updated_at = excluded.updated_at`,
		email,
		input.name?.trim().slice(0, 80) || null,
		input.role,
		active ? 1 : 0,
		now,
		now,
	);
	await audit(db, actor, before ? "role.update" : "role.add", "role", email, { from: before ?? null, to: { role: input.role, active } }, now);
}

/** Seeds roles from the plugin options (niagaCommerce({ superadmins: [...] })) without touching rows that exist. */
export async function seedRoles(db: Db, seed: { superadmins?: string[]; owners?: string[] }, now = nowIso()) {
	for (const [role, emails] of [["superadmin", seed.superadmins ?? []], ["owner", seed.owners ?? []]] as const) {
		for (const e of emails) {
			const email = e.trim().toLowerCase();
			if (!isEmail(email)) continue;
			await run(db, "INSERT OR IGNORE INTO niaga_roles (email, role, active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)", email, role, now, now);
		}
	}
}

export const touchRole = (db: Db, email: string, now = nowIso()) => run(db, "UPDATE niaga_roles SET last_seen_at = ? WHERE email = ?", now, email.trim().toLowerCase());
