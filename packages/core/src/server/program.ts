/**
 * Store programmes shown before the cart: free shipping, member price (the newest active batch of the member card
 * channel) and the arrival estimate. Pure, so the server, the storefront islands and the tests compute the same numbers.
 * Ported from FaRaQueen lib/program.ts; the values are settings (StoreSettings.programme), not constants.
 */
import { formatMoney, t } from "./i18n.js";
import { addDays, zonedClock, zonedDay, zonedYmd } from "./time.js";

export interface FreeShipping {
	minSpend: number;
	maxDiscount: number;
}

export function programShippingDiscount(subtotal: number, shippingFee: number, freeShipping: FreeShipping | null | undefined) {
	if (!freeShipping || subtotal < freeShipping.minSpend || shippingFee <= 0) return 0;
	return Math.min(shippingFee, freeShipping.maxDiscount);
}

/** "Add Rp12.000 more for free shipping" progress, or null when there is no programme. */
export function freeShippingProgress(subtotal: number, freeShipping: FreeShipping | null | undefined) {
	if (!freeShipping) return null;
	const remaining = Math.max(0, freeShipping.minSpend - subtotal);
	return {
		remaining,
		reached: remaining === 0,
		ratio: freeShipping.minSpend ? Math.min(1, subtotal / freeShipping.minSpend) : 1,
		minSpend: freeShipping.minSpend,
		maxDiscount: freeShipping.maxDiscount,
	};
}

export interface MemberOffer {
	/** Present when the buyer has a saved code; absent for the default offer of the member card batch. */
	code?: string;
	kind: "percent" | "fixed" | "shipping";
	value: number;
	maxDiscount: number | null;
	minSpend: number;
	firstOrderOnly: boolean;
	categoryId: number | null;
	/** Sample batch (name starting SAMPLE- or CONTOH-): the UI marks the value as a placeholder. */
	sample: boolean;
}

/** Price after the member code for one unit, or null when the code does not lower the item price. */
export function memberPrice(offer: MemberOffer | null | undefined, price: number, categoryId?: number | null) {
	if (!offer || offer.kind === "shipping") return null;
	if (offer.categoryId != null && categoryId !== offer.categoryId) return null;
	const cap = (n: number) => Math.max(0, Math.min(n, offer.maxDiscount ?? Infinity));
	const saving = Math.min(price, offer.kind === "percent" ? cap(Math.floor((price * offer.value) / 100)) : cap(offer.value));
	if (saving <= 0) return null;
	return { price: price - saving, saving, meetsMinSpend: price >= offer.minSpend };
}

/** "Potongan Rp5.000 untuk pesanan pertama" / "Rp5.000 off your first order". */
export function offerHeadline(o: Pick<MemberOffer, "kind" | "value" | "maxDiscount" | "firstOrderOnly">, locale: string, currency = "IDR") {
	const money = (n: number) => formatMoney(n, currency, locale);
	const what =
		o.kind === "percent"
			? o.maxDiscount
				? t(locale, "offer.percent_capped", { value: o.value, max: money(o.maxDiscount) })
				: t(locale, "offer.percent", { value: o.value })
			: o.kind === "fixed"
				? t(locale, "offer.fixed", { value: money(o.value) })
				: t(locale, "offer.shipping", { value: money(o.value) });
	return o.firstOrderOnly ? t(locale, "offer.first_order", { what }) : what;
}

export const offerSummary = (o: Pick<MemberOffer, "kind" | "value" | "maxDiscount" | "firstOrderOnly" | "minSpend">, locale: string, currency = "IDR") =>
	o.minSpend ? t(locale, "offer.with_min_spend", { what: offerHeadline(o, locale, currency), min: formatMoney(o.minSpend, currency, locale) }) : offerHeadline(o, locale, currency);

/**
 * Day the parcel leaves, as the zone's calendar day: today when paid before the cut-off on a ship day, otherwise the
 * next ship day. FaRaQueen: 17:00 WIB, Monday to Saturday.
 */
export function shipDay(now: string, opts: { timeZone: string; cutoffHour: number; shipDays: number[] }): string {
	const { hour } = zonedClock(now, opts.timeZone);
	let day = zonedYmd(now, opts.timeZone);
	if (hour >= opts.cutoffHour) day = addDays(day, 1);
	const days = opts.shipDays.length ? opts.shipDays : [0, 1, 2, 3, 4, 5, 6];
	for (let i = 0; i < 7 && !days.includes(new Date(`${day}T12:00:00Z`).getUTCDay()); i++) day = addDays(day, 1);
	return day;
}

/** Arrival window from a carrier ETA, counted from the ship day (or from `from`, e.g. the day it was shipped). */
export function arrivalWindow(
	eta: { min: number; max: number; unit: "hours" | "days" } | null | undefined,
	now: string,
	opts: { timeZone: string; cutoffHour: number; shipDays: number[]; from?: string },
): { from: string; to: string } | null {
	if (!eta) return null;
	const base = opts.from ? zonedYmd(opts.from, opts.timeZone) : shipDay(now, opts);
	const min = eta.unit === "hours" ? 1 : Math.max(1, eta.min);
	const max = eta.unit === "hours" ? Math.max(1, Math.ceil(eta.max / 24)) : Math.max(1, eta.max);
	return { from: addDays(base, min), to: addDays(base, max) };
}

/** Old FaRaQueen text ETAs ("2 - 3 hari", "6 - 8 jam") as a contracts ETA. */
export function parseEtaText(text: string | null | undefined): { min: number; max: number; unit: "hours" | "days" } | null {
	const m = (text ?? "").match(/(\d+)(?:\s*-\s*(\d+))?\s*(hari|day|jam|hour)/i);
	if (!m) return null;
	const a = Number(m[1]);
	const b = m[2] ? Number(m[2]) : a;
	return { min: a, max: b, unit: /jam|hour/i.test(m[3]!) ? "hours" : "days" };
}

export interface SizeTable {
	sizes: { name: string; note: string }[];
	rows: { label: string; values: string[] }[];
}

/**
 * Reads a shop's size text ("Ukuran : Reguler (All Size Fit L)\nPanjang Baju : -/+ 45cm ...") into a table with one
 * column per size. Returns null when the text does not follow that shape, so the page can show it as plain text.
 */
export function parseSizeInfo(text: string | null | undefined): SizeTable | null {
	if (!text) return null;
	const sizes: SizeTable["sizes"] = [];
	const rows = new Map<string, string[]>();
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		const size = line.match(/^(?:ukuran|size)\s*:\s*([^()]+?)\s*(?:\(([^)]*)\))?$/i);
		if (size) {
			sizes.push({ name: size[1]!.trim(), note: (size[2] ?? "").trim() });
			continue;
		}
		const m = line.match(/^([a-z ]+?)\s*:\s*(?:-?\/?\+?\s*)?(\d+(?:[.,]\d+)?)\s*cm$/i);
		if (m && sizes.length) {
			const label = m[1]!.trim().replace(/\b\w/g, (c) => c.toUpperCase());
			const vals = rows.get(label) ?? [];
			vals[sizes.length - 1] = m[2]!.replace(".", ",");
			rows.set(label, vals);
		}
	}
	if (!sizes.length || !rows.size) return null;
	return { sizes, rows: [...rows].map(([label, values]) => ({ label, values: sizes.map((_, i) => values[i] ?? "-") })) };
}

export { zonedDay };
