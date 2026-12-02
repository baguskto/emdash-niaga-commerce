/**
 * Message catalogues (en, id) and money formatting. Server functions throw and return message keys with parameters;
 * the admin, the storefront and emails render them in the reader's locale. `{name}` placeholders, no plurals engine:
 * the catalogues phrase counts so one form reads well ("Items: 3").
 */
import { CURRENCY_EXPONENT } from "emdash-niaga-commerce-contracts";
import { en } from "../i18n/en.js";
import { id } from "../i18n/id.js";

export type MessageKey = keyof typeof en;
export type Params = Record<string, string | number>;
export type Catalogue = Record<MessageKey, string>;

export const CATALOGUES: Record<"en" | "id", Catalogue> = { en, id };
export type Lang = keyof typeof CATALOGUES;

/** "id-ID", "id", "ID" -> "id"; everything else -> "en". */
export const langOf = (locale: string | null | undefined): Lang => (String(locale ?? "").toLowerCase().split(/[-_]/)[0] === "id" ? "id" : "en");

export function t(locale: string | null | undefined, key: MessageKey, params?: Params): string {
	const cat = CATALOGUES[langOf(locale)];
	const template = cat[key] ?? en[key] ?? key;
	if (!params) return template;
	return template.replace(/\{(\w+)\}/g, (m, k: string) => (params[k] === undefined ? m : String(params[k])));
}

/** Error with a message key. `message` is English (logs); `localize()` renders for a reader. */
export class NiagaError extends Error {
	override readonly name = "NiagaError";
	constructor(
		public readonly code: string,
		public readonly key: MessageKey,
		public readonly params: Params = {},
		public readonly details?: unknown,
		public readonly status = 400,
	) {
		super(t("en", key, params));
	}
	localize(locale: string | null | undefined) {
		return t(locale, this.key, this.params);
	}
	toJSON(locale?: string) {
		return { code: this.code, key: this.key, params: this.params, message: this.localize(locale), details: this.details };
	}
}

export const isNiagaError = (e: unknown): e is NiagaError => e instanceof NiagaError || (!!e && typeof e === "object" && (e as { name?: string }).name === "NiagaError");

export const exponentOf = (currency: string) => CURRENCY_EXPONENT[currency.toUpperCase()] ?? 2;

/**
 * Money for people: "Rp48.366" (id), "IDR 48,366" (en), "$12.50". Amounts are minor units. Rupiah drops the space
 * and the decimals, the way Indonesian shops and gateways write it.
 */
export function formatMoney(amount: number, currency: string, locale: string | null | undefined = "id-ID"): string {
	const exp = exponentOf(currency);
	const value = amount / 10 ** exp;
	const lang = langOf(locale);
	if (currency.toUpperCase() === "IDR") {
		const n = Math.abs(Math.round(value)).toLocaleString(lang === "id" ? "id-ID" : "en-US");
		return `${amount < 0 ? "-" : ""}${lang === "id" ? "Rp" : "IDR "}${n}`;
	}
	return new Intl.NumberFormat(locale ?? "en-US", { style: "currency", currency, minimumFractionDigits: exp, maximumFractionDigits: exp }).format(value);
}

const MONTHS: Record<Lang, string[]> = {
	en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
	id: ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"],
};

/** "2 December 2026" / "2 Desember 2026"; `short` gives "2 Dec 2026". */
export function dayLabel(ymd: string, locale: string | null | undefined, short = false): string {
	const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
	const name = MONTHS[langOf(locale)][m - 1] ?? "";
	return `${d} ${short ? name.slice(0, 3) : name} ${y}`;
}

export const monthLabel = (ym: string, locale: string | null | undefined) => {
	const [y, m] = ym.split("-").map(Number) as [number, number];
	return `${MONTHS[langOf(locale)][m - 1]} ${y}`;
};

/** "2 - 3 hari" / "2-3 days" from a carrier ETA. */
export function etaText(eta: { min: number; max: number; unit: "hours" | "days" } | null | undefined, locale: string | null | undefined): string {
	if (!eta) return "";
	const range = eta.min === eta.max ? String(eta.max) : `${eta.min} - ${eta.max}`;
	return t(locale, eta.unit === "hours" ? "eta.hours" : "eta.days", { range });
}
