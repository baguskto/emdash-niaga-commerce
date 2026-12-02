/** The EmDash plugin surface: descriptor, admin entry, and the role check every private route runs. */
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/server/db.js";
import { createTestDb } from "../src/testing/index.js";

const host = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("cloudflare:workers", () => ({ env: host.env, waitUntil: () => undefined }));

const { niagaCommerce, ADMIN_PAGES, PLUGIN_ID } = await import("../src/descriptor.js");
const { createPlugin } = await import("../src/plugin.js");
const admin = await import("../src/admin/index.js");

type Route = { methods: string[]; permission: string; response?: string; handler: (ctx: unknown) => Promise<unknown> };

let db: Db;
let plugin: { id: string; capabilities: string[]; routes: Record<string, Route> };
let routes: Record<string, Route>;

const call = (name: string, user: { email: string; role: number } | null, opts: { query?: string; input?: unknown } = {}) =>
	routes[name]!.handler({
		user: user ? { id: user.email, name: null, ...user } : null,
		request: new Request(`http://store.test/_emdash/api/plugins/${PLUGIN_ID}/${name}${opts.query ?? ""}`),
		input: opts.input ?? {},
	});

beforeAll(async () => {
	db = await createTestDb();
	host.env.DB = db;
	plugin = createPlugin({ superadmins: ["boss@example.com"], owners: ["owner@example.com"], store: { orderPrefix: "TS" } }) as never;
	routes = plugin.routes;
});

describe("descriptor and admin entry", () => {
	it("points EmDash at the runtime and admin entries and lists the pages in work order", () => {
		const d = niagaCommerce({ superadmins: ["boss@example.com"] });
		expect(d).toMatchObject({ id: "niaga-commerce", format: "native", entrypoint: "emdash-niaga-commerce/runtime", adminEntry: "emdash-niaga-commerce/admin" });
		expect(d.options).toEqual({ superadmins: ["boss@example.com"] });
		expect(ADMIN_PAGES.map((p) => p.path)).toEqual(["/", "/orders", "/products", "/returns", "/vouchers", "/reports", "/fees", "/settings"]);
	});

	it("exports a component for every admin page and widget", () => {
		expect(Object.keys(admin.pages).sort()).toEqual(ADMIN_PAGES.map((p) => p.path).sort());
		for (const C of Object.values(admin.pages)) expect(typeof C).toBe("function");
		expect(Object.keys(admin.widgets)).toEqual(["today"]);
	});

	it("declares only the capabilities it uses, and every route needs an EmDash login", () => {
		const p = plugin;
		expect(p.id).toBe(PLUGIN_ID);
		expect(p.capabilities).toEqual(["email:send"]); // photos are picked in the browser from /_emdash/api/media
		for (const [name, r] of Object.entries(p.routes)) expect(r.permission, name).toBe("content:read_drafts");
		expect(Object.entries(p.routes).filter(([, r]) => r.response === "raw").map(([n]) => n).sort()).toEqual(["fees/csv", "fees/pdf", "reports/csv", "vouchers/csv"]);
	});

	it("gives print plugins the order document source through the shared registry", async () => {
		const { registry } = await import("emdash-niaga-commerce-contracts");
		const src = registry().documentSource;
		expect(src).toBeDefined();
		await expect(src!.order("999")).resolves.toBeNull();
		await expect(src!.packable(["999"])).resolves.toMatchObject({ ok: [], skipped: [{ orderId: "999", reason: "not_found" }] });
	});
});

describe("commerce roles on the private routes", () => {
	it("seeds the configured roles and reports the pages each role may open", async () => {
		const boss = (await call("me", { email: "boss@example.com", role: 20 })) as { role: string; pages: string[] };
		expect(boss.role).toBe("superadmin");
		expect(boss.pages).not.toContain("fees"); // fee module off by default
		const staff = (await call("me", { email: "packer@example.com", role: 20 })) as { role: string; pages: string[] };
		expect(staff).toMatchObject({ role: "staff", pages: ["today", "orders", "products", "returns", "vouchers"] });
	});

	it("refuses a subscriber, and keeps staff out of sales, settings, roles and fees", async () => {
		await expect(call("me", { email: "reader@example.com", role: 10 })).rejects.toMatchObject({ status: 403 });
		await expect(call("me", null)).rejects.toMatchObject({ status: 403 });
		const staff = { email: "packer@example.com", role: 20 };
		for (const name of ["reports", "settings", "roles", "fees", "settings/save", "roles/save", "import", "vouchers/create"]) {
			await expect(call(name, staff), name).rejects.toMatchObject({ status: 403 });
		}
		await expect(call("queue", staff)).resolves.toBeTruthy();
		await expect(call("orders", staff)).resolves.toMatchObject({ tab: "needs_courier", rows: [] });
	});

	it("lets an owner see sales and settings but not fees or roles", async () => {
		const owner = { email: "owner@example.com", role: 20 };
		await expect(call("reports", owner, { query: "?range=7" })).resolves.toMatchObject({ range: { key: "7", days: 7 } });
		await expect(call("settings", owner)).resolves.toMatchObject({ settings: { orderPrefix: "TS" } });
		await expect(call("roles", owner)).rejects.toMatchObject({ status: 403 });
		await expect(call("fees", owner)).rejects.toMatchObject({ status: 403 });
	});

	it("an owner cannot switch the fee module on; a super admin can, and then sees fees", async () => {
		await call("settings/save", { email: "owner@example.com", role: 20 }, { input: { patch: { feeModule: { enabled: true } } } });
		expect(((await call("settings", { email: "owner@example.com", role: 20 })) as { settings: { feeModule: { enabled: boolean } } }).settings.feeModule.enabled).toBe(false);
		await call("settings/save", { email: "boss@example.com", role: 20 }, { input: { patch: { feeModule: { enabled: true } } } });
		const boss = (await call("me", { email: "boss@example.com", role: 20 })) as { pages: string[] };
		expect(boss.pages).toContain("fees");
		await expect(call("fees", { email: "boss@example.com", role: 20 })).resolves.toMatchObject({ period: { key: "this_month" } });
	});

	it("an EmDash editor without a row is an owner; a deactivated row locks the person out", async () => {
		await expect(call("me", { email: "editor@example.com", role: 40 })).resolves.toMatchObject({ role: "owner" });
		await call("roles/save", { email: "boss@example.com", role: 20 }, { input: { email: "editor@example.com", role: "owner", active: false } });
		await expect(call("me", { email: "editor@example.com", role: 40 })).rejects.toMatchObject({ status: 403 });
	});
});

describe("downloads", () => {
	it("raw routes answer with EmDash's plugin response, as a file", async () => {
		const r = (await call("reports/csv", { email: "owner@example.com", role: 20 }, { query: "?range=7&kind=orders" })) as { __emdashPluginResponse: boolean; status: number; headers: [string, string][]; body: { kind: string; value: string } };
		expect(r).toMatchObject({ __emdashPluginResponse: true, status: 200, body: { kind: "text" } });
		expect(Object.fromEntries(r.headers)["content-disposition"]).toMatch(/^attachment; filename="orders-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv"$/);
	});
});
