/**
 * A fake ProviderRuntime for tests and local development. The fetch is a route table, so a test describes the vendor
 * API it expects and gets every request recorded. Unknown requests throw, so a missing route fails loudly instead of
 * looking like a vendor outage.
 */
import type { ProviderRuntime, StoreLocale } from "../common.js";

/** Indonesian store defaults: the locale the Niaga providers are written for first. */
export const TEST_LOCALE: StoreLocale = {
	defaultLocale: "id-ID",
	locales: ["id", "en"],
	timeZone: "Asia/Jakarta",
	currency: "IDR",
	country: "ID",
	units: { weight: "g", length: "mm" },
};

/** Fixed clock for tests: 2 Dec 2026, 10.00 WIB. */
export const TEST_NOW = "2026-12-02T03:00:00.000Z";

export interface RecordedRequest {
	method: string;
	url: string;
	/** Lower-cased header names. */
	headers: Record<string, string>;
	body?: string;
	/** Parsed body when it was JSON. */
	json?: unknown;
}

export interface FakeReply {
	status?: number;
	/** Serialised as the body with content-type application/json. */
	json?: unknown;
	/** Raw body, used when `json` is absent. */
	body?: string;
	headers?: Record<string, string>;
}

export type FakeHandler = (req: RecordedRequest) => FakeReply | Promise<FakeReply>;

export interface FakeRoute {
	/** Upper-case method; any method when omitted. */
	method?: string;
	/** Exact URL, URL prefix ending in "*", or a RegExp tested against the full URL. */
	url: string | RegExp;
	reply: FakeReply | FakeHandler;
}

export interface LogEntry {
	level: "info" | "warn" | "error";
	message: string;
	meta?: Record<string, unknown>;
}

export interface FakeRuntime extends ProviderRuntime {
	/** Every request the provider made, in order. */
	readonly calls: RecordedRequest[];
	/** Every log line the provider wrote, in order. */
	readonly logs: LogEntry[];
	/** Adds routes after creation; later routes win over earlier ones. */
	route(...routes: FakeRoute[]): void;
}

export interface FakeRuntimeOptions {
	routes?: FakeRoute[];
	/** Called when no route matches. Without it an unmatched request throws. */
	fallback?: FakeHandler;
	credentials?: Record<string, string>;
	settings?: Record<string, unknown>;
	locale?: Partial<StoreLocale>;
	/** ISO string or Date; defaults to TEST_NOW. */
	now?: string | Date;
}

function matches(route: FakeRoute, method: string, url: string): boolean {
	if (route.method && route.method.toUpperCase() !== method) return false;
	if (route.url instanceof RegExp) return route.url.test(url);
	if (route.url.endsWith("*")) return url.startsWith(route.url.slice(0, -1));
	return url === route.url;
}

function headersToRecord(init: RequestInit["headers"]): Record<string, string> {
	const out: Record<string, string> = {};
	new Headers(init).forEach((value, key) => {
		out[key.toLowerCase()] = value;
	});
	return out;
}

function toResponse(reply: FakeReply): Response {
	const headers = new Headers(reply.headers);
	let body = reply.body ?? "";
	if (reply.json !== undefined) {
		body = JSON.stringify(reply.json);
		if (!headers.has("content-type")) headers.set("content-type", "application/json");
	}
	return new Response(body, { status: reply.status ?? 200, headers });
}

export function createFakeRuntime(opts: FakeRuntimeOptions = {}): FakeRuntime {
	const routes: FakeRoute[] = [...(opts.routes ?? [])];
	const calls: RecordedRequest[] = [];
	const logs: LogEntry[] = [];
	const now = opts.now instanceof Date ? opts.now.toISOString() : (opts.now ?? TEST_NOW);
	const log =
		(level: LogEntry["level"]) =>
		(message: string, meta?: Record<string, unknown>): void => {
			logs.push(meta === undefined ? { level, message } : { level, message, meta });
		};

	return {
		calls,
		logs,
		route(...more: FakeRoute[]) {
			routes.push(...more);
		},
		async fetch(input: string, init?: RequestInit): Promise<Response> {
			const method = (init?.method ?? "GET").toUpperCase();
			const body = typeof init?.body === "string" ? init.body : undefined;
			const req: RecordedRequest = { method, url: input, headers: headersToRecord(init?.headers) };
			if (body !== undefined) {
				req.body = body;
				try {
					req.json = JSON.parse(body);
				} catch {
					// Not JSON; the raw body is kept.
				}
			}
			calls.push(req);
			const route = [...routes].reverse().find((r) => matches(r, method, input));
			if (route) return toResponse(typeof route.reply === "function" ? await route.reply(req) : route.reply);
			if (opts.fallback) return toResponse(await opts.fallback(req));
			throw new TypeError(`fake runtime: no route for ${method} ${input}`);
		},
		log: { info: log("info"), warn: log("warn"), error: log("error") },
		credentials: { ...(opts.credentials ?? {}) },
		settings: { ...(opts.settings ?? {}) },
		locale: { ...TEST_LOCALE, ...(opts.locale ?? {}) },
		now: () => new Date(now),
	};
}

/** A runtime whose vendor answers every request with `status` (and a small JSON error body). */
export function createFailingRuntime(status: number, opts: Omit<FakeRuntimeOptions, "routes" | "fallback"> = {}): FakeRuntime {
	return createFakeRuntime({
		...opts,
		fallback: () => ({ status, json: { statusCode: status, message: `fake failure ${status}` } }),
	});
}
