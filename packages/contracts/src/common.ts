/**
 * Shared types for every contract between the four Niaga repositories:
 *   emdash-niaga-commerce (products, cart, checkout, orders, vouchers, admin), emdash-niaga-payment-mayar,
 *   emdash-niaga-shipping-biteship and emdash-niaga-autoprint (the print station).
 *
 * Rules that apply to every file in contracts/:
 * - English identifiers and docs. User-facing text never lives in a contract: providers return codes, core and the
 *   plugins translate them (see `MessageKey`).
 * - Money is an integer in the currency's minor unit (see `Money`). No floats, ever.
 * - Time is an ISO 8601 string in UTC. Calendar questions ("which day was this paid") use the store's IANA time zone
 *   from `StoreLocale`, never a hard-coded WIB.
 * - Weights are integer grams, lengths integer millimetres. Display units are a locale concern.
 * - Providers are stateless adapters: they call their vendor API and map the answer. All persistence, idempotency
 *   claims and state machines live in core, so a provider can be rewritten without a data migration.
 */

/** Semver of this contract set. Plugins declare the range they implement; core refuses an incompatible provider. */
export const CONTRACT_VERSION = "0.2.0";

/** ISO 4217 code, upper case: "IDR", "USD", "SGD". */
export type CurrencyCode = string;

/**
 * Amount in the currency's minor unit as this project defines it (`CURRENCY_EXPONENT`).
 * IDR uses exponent 0 here (Rp48.366 is `48366`), matching Mayar, Biteship and Indonesian practice, although ISO 4217
 * lists 2. An adapter for a gateway that wants IDR with 2 decimals (Stripe does) converts at its own boundary.
 */
export interface Money {
	amount: number;
	currency: CurrencyCode;
}

/** Exponent per currency. Anything missing defaults to 2. Stores can extend it in settings. */
export const CURRENCY_EXPONENT: Readonly<Record<string, number>> = {
	IDR: 0,
	JPY: 0,
	KRW: 0,
	VND: 0,
	USD: 2,
	EUR: 2,
	SGD: 2,
	MYR: 2,
	AUD: 2,
	GBP: 2,
};

/**
 * `pct` percent of an integer minor-unit amount, rounded half away from zero. The percentage is taken as integer
 * hundredths (basis points), so 2.2 % of 12345 is exact integer math (272), with no float drift. Negative amounts
 * (refund lines) round away from zero too.
 */
export function percentOf(amount: number, pct: number): number {
	const n = Math.round(amount) * Math.round(pct * 100);
	const d = 10_000;
	const q = Math.floor((Math.abs(n) * 2 + d) / (2 * d));
	return n < 0 ? -q : q;
}

/**
 * Stable 64-bit FNV-1a hash of a string's UTF-8 bytes, as 16 hex characters. Synchronous on purpose: providers use it
 * in `parseWebhook` (which is synchronous) to derive an event id from a raw body that carries no id of its own.
 * Not a security primitive.
 */
export function stableHash(text: string): string {
	let h = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(text)) {
		h ^= BigInt(byte);
		h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return h.toString(16).padStart(16, "0");
}

/** Store-wide locale settings. Every date bucket, number and address format follows these. */
export interface StoreLocale {
	/** BCP 47, the store's default content locale: "id-ID", "en-US". */
	defaultLocale: string;
	/** Locales the admin and storefront ship strings for. v1 ships "en" and "id". */
	locales: string[];
	/** IANA zone used for "today", reports, invoice numbering months and fee periods: "Asia/Jakarta". */
	timeZone: string;
	/** Default currency for prices and checkout. */
	currency: CurrencyCode;
	/** ISO 3166-1 alpha-2 of the store's home country: "ID". */
	country: string;
	/** Display units only; storage is always grams and millimetres. */
	units: { weight: "g" | "kg" | "lb" | "oz"; length: "mm" | "cm" | "in" };
}

/** E.164 phone number, digits with a leading "+": "+6281234567890". Normalisation is core's job, per country. */
export type PhoneE164 = string;

/**
 * International postal address. Indonesian addresses fill `district` (kecamatan) and `subdistrict` (kelurahan);
 * other countries leave them empty. Carrier-specific area ids live in `carrierAreaIds`, keyed by provider id,
 * because one address can be resolved by several carriers.
 */
export interface Address {
	name: string;
	phone: PhoneE164;
	email?: string;
	company?: string;
	/** Street, number, building, RT/RW. Free text, one or two lines. */
	line1: string;
	line2?: string;
	subdistrict?: string;
	district?: string;
	/** City, regency or locality. */
	locality: string;
	/** Province, state or region. */
	region?: string;
	postalCode?: string;
	/** ISO 3166-1 alpha-2. */
	country: string;
	coordinates?: { lat: number; lng: number };
	/** e.g. { biteship: "IDNP3IDNC445IDND5611IDZ15335" }. */
	carrierAreaIds?: Record<string, string>;
	/** Note for the courier ("pagar hijau"). Plain text; core strips markup before it reaches a provider. */
	note?: string;
}

/** One physical line for rating, booking and labels. */
export interface ParcelItem {
	sku: string;
	name: string;
	/** Variant text, already localised by core: "Hitam, Reguler". */
	variantLabel?: string;
	quantity: number;
	/** Unit value for insurance and customs. */
	unitValue: Money;
	/** Unit weight in grams. */
	weightGrams: number;
	dimensionsMm?: { length: number; width: number; height: number };
}

/** Language-neutral message code plus parameters. Core and plugins translate it; providers never return prose. */
export interface MessageKey {
	key: string;
	params?: Record<string, string | number>;
}

/** Error every provider throws. `retryable` decides whether core retries a queued job or shows the admin a fix. */
export class ProviderError extends Error {
	constructor(
		public readonly provider: string,
		public readonly code: ProviderErrorCode,
		message: string,
		public readonly options: { status?: number; retryable?: boolean; vendorCode?: string; details?: unknown } = {},
	) {
		super(`${provider} ${code}: ${message}`);
		this.name = "ProviderError";
	}
}

export type ProviderErrorCode =
	| "not_configured"
	| "unauthorized"
	| "invalid_request"
	| "not_found"
	| "conflict"
	| "rate_limited"
	| "unsupported"
	| "plan_required"
	| "upstream_unavailable"
	| "unknown";

/**
 * The usual reading of a vendor HTTP status. Adapters may refine it (Biteship's 422 "plan" error is `plan_required`),
 * but 429 and 5xx must stay retryable so core's queue retries them.
 */
export function errorCodeForStatus(status: number): { code: ProviderErrorCode; retryable: boolean } {
	if (status === 401 || status === 403) return { code: "unauthorized", retryable: false };
	if (status === 404) return { code: "not_found", retryable: false };
	if (status === 409) return { code: "conflict", retryable: false };
	if (status === 429) return { code: "rate_limited", retryable: true };
	if (status === 0 || status >= 500) return { code: "upstream_unavailable", retryable: true };
	if (status >= 400) return { code: "invalid_request", retryable: false };
	return { code: "unknown", retryable: false };
}

/**
 * True for a ProviderError, also when it was thrown by another copy of this module (a provider bundled with its own
 * copy of the contracts package), where `instanceof` would say false.
 */
export function isProviderError(err: unknown): err is ProviderError {
	if (err instanceof ProviderError) return true;
	const e = err as Partial<ProviderError> | null;
	return !!e && typeof e === "object" && e.name === "ProviderError" && typeof e.provider === "string" && typeof e.code === "string";
}

/**
 * Compares two secrets without leaking where they differ. Time depends only on the longer length, never on the
 * position of the first mismatch. Every provider uses it for webhook tokens and signatures.
 */
export function constantTimeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder();
	const x = enc.encode(a);
	const y = enc.encode(b);
	let diff = x.length ^ y.length;
	for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	return diff === 0;
}

/**
 * What core hands a provider on every call. Providers never import cloudflare:workers or read globals: core resolves
 * credentials and passes a fetch, so the same adapter runs natively, in tests and inside a sandboxed shell later.
 */
export interface ProviderRuntime {
	fetch: (input: string, init?: RequestInit) => Promise<Response>;
	log: {
		info(message: string, meta?: Record<string, unknown>): void;
		warn(message: string, meta?: Record<string, unknown>): void;
		error(message: string, meta?: Record<string, unknown>): void;
	};
	/** Resolved per site: Worker secret first, then the encrypted plugin setting. Never logged, never in events. */
	credentials: Readonly<Record<string, string>>;
	/** Non-secret settings of the provider plugin (mode, courier list, origin, marker). */
	settings: Readonly<Record<string, unknown>>;
	locale: StoreLocale;
	/** Current time, injectable for tests. */
	now(): Date;
}

/** Result of the settings page's "Check connection" button. */
export interface ConnectionCheck {
	ok: boolean;
	mode?: "sandbox" | "live";
	message: MessageKey;
}

/** Identity every provider exposes for the admin's provider cards and for registry compatibility checks. */
export interface ProviderInfo {
	/** Stable id used in settings, events and stored rows: "mayar", "biteship". Never renamed after release. */
	id: string;
	/** Display name, not translated (brand names). */
	label: string;
	/** Semver range of CONTRACT_VERSION this provider implements, e.g. "^0.1.0". */
	contract: string;
	/** Countries the provider serves, ISO 3166-1 alpha-2. Core hides a provider outside the store's country. */
	countries: string[];
	/** Names of credentials the admin form asks for (values never leave the server). */
	credentialFields: {
		name: string;
		secret: boolean;
		label: MessageKey;
		help?: MessageKey;
		/** Worker secret or variable core reads first ("MAYAR_API_KEY"); the plugin setting `name` is the fallback. */
		env?: string;
	}[];
	checkConnection(rt: ProviderRuntime): Promise<ConnectionCheck>;
}

/** Raw webhook as core received it, before any parsing. */
export interface RawWebhook {
	/** Exact body bytes decoded as UTF-8. Never a re-serialised parse: signatures are computed over these bytes. */
	rawBody: string;
	/** Lower-cased header names. Only headers the provider declared in `webhookHeaders` are guaranteed present. */
	headers: Record<string, string>;
	/** Full request URL (query parameters included). */
	url: string;
	receivedAt: string;
}

/** Outcome of authenticating a webhook. `trust` tells core how much the body may be believed. */
export type WebhookVerdict =
	| {
			ok: true;
			/**
			 * signed: the body is covered by an HMAC or signature (body can be trusted).
			 * token: a shared secret proves the sender but not the body (Mayar). Core treats the body as a trigger only
			 *        and re-reads state from the provider API before changing anything.
			 */
			trust: "signed" | "token";
	  }
	| { ok: false; reason: "missing_signature" | "bad_signature" | "stale" | "not_configured" | "unknown_sender" };
