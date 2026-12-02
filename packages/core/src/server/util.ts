/** Shared helpers with no runtime bindings, so tests and scripts can import them. */
import { zonedYmd } from "./time.js";

// No 0/O/1/I/L so codes survive being read aloud or typed from a printed card.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export function randomCode(length: number, alphabet = ALPHABET): string {
	const bytes = new Uint8Array(length);
	crypto.getRandomValues(bytes);
	let out = "";
	for (const b of bytes) out += alphabet[b % alphabet.length];
	return out;
}

export const randomToken = (length = 24) => randomCode(length, "abcdefghijkmnpqrstuvwxyz23456789");

/**
 * Order code "FQ-261128-7KQ2": prefix from settings, the date in the store zone (as the order page shows it) for humans
 * scanning a list, and a random tail so codes cannot be guessed in sequence.
 */
export function orderCode(at: string, opts: { prefix: string; timeZone: string }): string {
	const ymd = zonedYmd(at, opts.timeZone).replace(/-/g, "").slice(2);
	return `${opts.prefix}-${ymd}-${randomCode(4)}`;
}

export const ORDER_CODE_RE = /^[A-Z0-9]{1,8}-\d{6}-[0-9A-Z]{4}(-R\d+)?$/;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** ULID: 48-bit time plus 80 random bits, Crockford base 32, sortable by time. Used for event ids. */
export function ulid(at = Date.now()): string {
	let time = "";
	let t = at;
	for (let i = 0; i < 10; i++) {
		time = CROCKFORD[t % 32] + time;
		t = Math.floor(t / 32);
	}
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	let rand = "";
	for (const b of bytes) rand += CROCKFORD[b % 32];
	return time + rand;
}

/** Country calling codes for the countries core normalises; others must already be in E.164. */
const CALLING: Record<string, { code: string; mobile: RegExp }> = {
	ID: { code: "62", mobile: /^8\d{7,12}$/ },
	MY: { code: "60", mobile: /^1\d{7,9}$/ },
	SG: { code: "65", mobile: /^[89]\d{7}$/ },
};

/**
 * A phone number as E.164 with a leading "+", or null. Indonesian input ("0812-3456-7890", "812...", "62812...") must be
 * a mobile number (WhatsApp is the contact channel), as in FaRaQueen.
 */
export function normalizePhone(input: string | null | undefined, country = "ID"): string | null {
	if (!input) return null;
	let digits = String(input).replace(/[^\d+]/g, "");
	const plus = digits.startsWith("+");
	digits = digits.replace(/\+/g, "");
	const rule = CALLING[country.toUpperCase()];
	if (!rule) return plus && /^\d{8,15}$/.test(digits) ? `+${digits}` : null;
	let national: string;
	if (digits.startsWith(rule.code)) national = digits.slice(rule.code.length);
	else if (digits.startsWith("0")) national = digits.slice(1);
	else if (plus) return /^\d{8,15}$/.test(digits) ? `+${digits}` : null;
	else national = digits;
	return rule.mobile.test(national) ? `+${rule.code}${national}` : null;
}

/** +6281234567890 -> 0812-3456-7890 (Indonesia); other countries keep E.164. */
export function displayPhone(e164: string): string {
	if (!e164.startsWith("+62")) return e164;
	const local = `0${e164.slice(3)}`;
	return local.replace(/^(\d{4})(\d{4})(\d+)$/, "$1-$2-$3");
}

export function maskPhone(e164: string): string {
	const d = displayPhone(e164);
	return d.slice(0, 4) + d.slice(4, -3).replace(/\d/g, "•") + d.slice(-3);
}

/** National form for a phone input ("0812..."), the way buyers type it. */
export const localPhone = (e164: string) => (e164.startsWith("+62") ? `0${e164.slice(3)}` : e164);

export function slugify(input: string): string {
	return input
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
}

/** JSON for an inline <script type="application/ld+json">: "<" escaped so data can never close the tag. */
export const jsonLd = (data: unknown) => JSON.stringify(data).replace(/</g, "\\u003c");

export const discountPercent = (price: number, compareAt: number | null | undefined) =>
	compareAt && compareAt > price ? Math.round((1 - price / compareAt) * 100) : 0;

export const escapeCsv = (v: unknown) => {
	const s = v == null ? "" : String(v);
	return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** A cell like "=HYPERLINK(...)" must stay text when the file is opened in a spreadsheet. */
export const csvCell = (v: string | number | null | undefined) => escapeCsv(typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

/** UTF-8 BOM, CRLF: what spreadsheet apps on every OS open without asking. */
export const toCsv = (rows: (string | number | null | undefined)[][]) => "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

export async function sha256Hex(s: string): Promise<string> {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
	return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export const isEmail = (v: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);

export const intOr = (v: unknown, fallback: number) => {
	const n = Number(v);
	return Number.isInteger(n) ? n : fallback;
};

export const idsFrom = (values: unknown): number[] => {
	const list = Array.isArray(values) ? values : [values];
	return [...new Set(list.flatMap((v) => String(v ?? "").split(",")).map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
};
