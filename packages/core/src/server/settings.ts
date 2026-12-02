/**
 * Store settings: one JSON row per key in niaga_settings, merged over defaults (code) and over the options the site
 * passed in astro.config (niagaCommerce({ store })). The admin Settings page edits the row; every change is audited.
 * Secrets never live here: they are Worker secrets (or encrypted EmDash plugin settings of the provider plugins).
 */
import type { StoreLocale } from "emdash-niaga-commerce-contracts";
import { audit, first, run, type Db } from "./db.js";
import { NiagaError } from "./i18n.js";
import { assertTimeZone, DEFAULT_TIME_ZONE, nowIso } from "./time.js";

export interface StoreOrigin {
	name: string;
	phone: string;
	line1: string;
	areaId?: string;
	areaLabel?: string;
	postalCode?: string;
	locality?: string;
	region?: string;
	country: string;
	note?: string;
}

export interface StoreSettings {
	name: string;
	/** Public URL of the storefront, used for links in invoices, emails and labels. */
	siteUrl: string;
	locale: StoreLocale;
	/** Order code prefix: "FQ" gives FQ-261128-7KQ2. */
	orderPrefix: string;
	/** Buyer invoice numbers: INV/2026/12/0001. */
	invoicePrefix: string;
	reservationMinutes: number;
	maxQtyPerLine: number;
	/** Active variants with this many units or fewer left to sell count as low stock. */
	lowStockThreshold: number;
	payment: { provider: string | null };
	shipping: { provider: string | null; couriers: string[] };
	origin: StoreOrigin;
	contact: { whatsapp: string | null; email: string | null };
	programme: {
		/** Shipping discount when the subtotal reaches minSpend. Null = off. */
		freeShipping: { minSpend: number; maxDiscount: number } | null;
		/** Voucher channel whose newest active batch is the "member price" shown before the cart. */
		memberChannel: string;
	};
	notifications: { email: boolean; adminEmails: string[]; replyTo: string | null };
	feeModule: { enabled: boolean; statementPrefix: string };
	accounts: { googleClientId: string | null };
	/** Ship days and cut-off for the arrival estimate ("paid before 17:00, Monday to Saturday"). */
	dispatch: { cutoffHour: number; shipDays: number[] };
	/**
	 * Storefront paths the theme serves, used in invoice return links, emails and voucher cards. `track` is the public
	 * order lookup with `{code}` and no token, printed as the QR on parcels; empty means the order path without its token
	 * parameter.
	 */
	paths: { order: string; voucher: string; account: string; track?: string };
}

export const DEFAULT_SETTINGS: StoreSettings = {
	name: "Niaga store",
	siteUrl: "http://localhost:4321",
	locale: {
		defaultLocale: "id-ID",
		locales: ["id", "en"],
		timeZone: DEFAULT_TIME_ZONE,
		currency: "IDR",
		country: "ID",
		units: { weight: "g", length: "cm" },
	},
	orderPrefix: "NG",
	invoicePrefix: "INV",
	reservationMinutes: 60,
	maxQtyPerLine: 20,
	lowStockThreshold: 3,
	payment: { provider: null },
	shipping: { provider: null, couriers: ["jne", "sicepat", "jnt", "anteraja"] },
	origin: { name: "", phone: "", line1: "", country: "ID" },
	contact: { whatsapp: null, email: null },
	programme: { freeShipping: null, memberChannel: "card" },
	notifications: { email: true, adminEmails: [], replyTo: null },
	feeModule: { enabled: false, statementPrefix: "NF" },
	accounts: { googleClientId: null },
	dispatch: { cutoffHour: 17, shipDays: [1, 2, 3, 4, 5, 6] },
	paths: { order: "/orders/{code}?t={token}", voucher: "/v/{code}", account: "/account", track: "" },
};

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends (infer U)[] ? U[] : T[K] extends object | null ? DeepPartial<NonNullable<T[K]>> | null : T[K] };

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Objects merge key by key; arrays, nulls and scalars replace. */
export function deepMerge<T>(base: T, patch: unknown): T {
	if (!isPlain(patch) || !isPlain(base)) return (patch === undefined ? base : patch) as T;
	const out: Record<string, unknown> = { ...base };
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) continue;
		out[k] = isPlain(v) && isPlain(out[k]) ? deepMerge(out[k], v) : v;
	}
	return out as T;
}

export async function getSetting<T extends object>(db: Db, key: string, defaults: T): Promise<T> {
	const row = await first<{ value: string }>(db, "SELECT value FROM niaga_settings WHERE key = ?", key);
	if (!row) return structuredClone(defaults);
	try {
		return deepMerge(structuredClone(defaults), JSON.parse(row.value));
	} catch {
		return structuredClone(defaults);
	}
}

export async function saveSetting(db: Db, key: string, value: unknown, actor: string, now = nowIso()) {
	await run(
		db,
		`INSERT INTO niaga_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
		key,
		JSON.stringify(value),
		actor,
		now,
	);
	await audit(db, actor, "settings.update", "settings", key, value, now);
}

/** Defaults, then the astro.config options, then what the admin saved. */
export async function getStoreSettings(db: Db, options: DeepPartial<StoreSettings> = {}): Promise<StoreSettings> {
	return getSetting(db, "store", deepMerge(structuredClone(DEFAULT_SETTINGS), options));
}

/** Checks a settings patch; throws NiagaError("invalid", ...) with the field in params. */
export function validateSettings(s: StoreSettings): StoreSettings {
	const bad = (field: string) => new NiagaError("invalid", "settings.invalid", { field });
	try {
		assertTimeZone(s.locale.timeZone);
	} catch {
		throw bad("locale.timeZone");
	}
	if (!/^[A-Z]{3}$/.test(s.locale.currency)) throw bad("locale.currency");
	if (!/^[A-Z]{2}$/.test(s.locale.country)) throw bad("locale.country");
	if (!/^[A-Z0-9]{1,8}$/.test(s.orderPrefix)) throw bad("orderPrefix");
	if (!/^[A-Z0-9]{1,8}$/.test(s.invoicePrefix)) throw bad("invoicePrefix");
	if (!/^[A-Z0-9]{1,8}$/.test(s.feeModule.statementPrefix)) throw bad("feeModule.statementPrefix");
	if (!Number.isInteger(s.reservationMinutes) || s.reservationMinutes < 10 || s.reservationMinutes > 24 * 60) throw bad("reservationMinutes");
	if (!Number.isInteger(s.maxQtyPerLine) || s.maxQtyPerLine < 1 || s.maxQtyPerLine > 999) throw bad("maxQtyPerLine");
	if (!Number.isInteger(s.lowStockThreshold) || s.lowStockThreshold < 0) throw bad("lowStockThreshold");
	const fs = s.programme.freeShipping;
	if (fs && (!Number.isInteger(fs.minSpend) || fs.minSpend < 0 || !Number.isInteger(fs.maxDiscount) || fs.maxDiscount <= 0)) throw bad("programme.freeShipping");
	if (!Number.isInteger(s.dispatch.cutoffHour) || s.dispatch.cutoffHour < 0 || s.dispatch.cutoffHour > 23) throw bad("dispatch.cutoffHour");
	if (!/^https?:\/\//.test(s.siteUrl)) throw bad("siteUrl");
	if (!s.paths.order.startsWith("/") || !s.paths.order.includes("{code}") || !s.paths.order.includes("{token}")) throw bad("paths.order");
	if (!s.paths.voucher.startsWith("/") || !s.paths.voucher.includes("{code}")) throw bad("paths.voucher");
	s.paths.track = (s.paths.track ?? "").trim();
	if (s.paths.track && (!s.paths.track.startsWith("/") || !s.paths.track.includes("{code}") || s.paths.track.includes("{token}"))) throw bad("paths.track");
	s.siteUrl = s.siteUrl.replace(/\/+$/, "");
	s.shipping.couriers = s.shipping.couriers.map((c) => c.trim().toLowerCase()).filter((c) => /^[a-z0-9_-]{2,20}$/.test(c));
	s.notifications.adminEmails = s.notifications.adminEmails.map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@"));
	return s;
}

/** Saves the admin's changes on top of what is stored now (not over the defaults, so an option change still shows). */
export async function updateStoreSettings(db: Db, patch: DeepPartial<StoreSettings>, actor: string, options: DeepPartial<StoreSettings> = {}, now = nowIso()) {
	const stored = await getSetting<Record<string, unknown>>(db, "store", {});
	const next = deepMerge(stored, patch);
	validateSettings(deepMerge(deepMerge(structuredClone(DEFAULT_SETTINGS), options), next));
	await saveSetting(db, "store", next, actor, now);
	return getStoreSettings(db, options);
}
