/**
 * Providers come only through the registry (contracts registry.ts). Core resolves each provider's runtime: credentials
 * from Worker secrets first (credentialFields[].env), then the provider plugin's EmDash settings (secret fields are
 * stored encrypted; the host side decrypts them), plus its non-secret settings, a fetch and a logger that never prints a
 * credential. A provider plus its runtime is a Bound, which is what the commerce functions take.
 */
import { getPaymentProvider, getShippingProvider, registry } from "emdash-niaga-commerce-contracts";
import type { NotificationChannel, PaymentProvider, ProviderInfo, ProviderRuntime, ShippingProvider, StoreLocale } from "emdash-niaga-commerce-contracts";

export interface Bound<P> {
	provider: P;
	rt: ProviderRuntime;
}

export const bind = <P>(provider: P, rt: ProviderRuntime): Bound<P> => ({ provider, rt });

export type ProviderKind = "payment" | "shipping" | "notification";

/** Where a provider's runtime comes from. The EmDash runtime implements it over the Worker env and the options table. */
export interface RuntimeSource {
	env: Readonly<Record<string, unknown>>;
	/** The provider plugin's EmDash settings, secrets decrypted. Empty when the plugin has none. */
	pluginSettings(pluginId: string, secretKeys: string[]): Promise<Record<string, unknown>>;
	fetch?: (input: string, init?: RequestInit) => Promise<Response>;
	locale: StoreLocale;
	now?: () => Date;
	/** Maps a provider id to its EmDash plugin id when it does not follow niaga-<kind>-<id>. */
	pluginIds?: Readonly<Record<string, string>>;
}

export const settingsPluginId = (kind: ProviderKind, id: string, overrides: Readonly<Record<string, string>> = {}) =>
	overrides[id] ?? `niaga-${kind === "notification" ? "notify" : kind}-${id}`;

const REDACTED = "[redacted]";

/** Logs with a provider prefix, replacing any credential value that slips into a message or its metadata. */
export function redactingLog(prefix: string, secrets: string[]): ProviderRuntime["log"] {
	const live = secrets.filter((s) => s && s.length >= 6);
	const scrub = (v: unknown): unknown => {
		if (typeof v === "string") return live.reduce((s, secret) => s.split(secret).join(REDACTED), v);
		if (Array.isArray(v)) return v.map(scrub);
		if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /key|token|secret|password|authorization/i.test(k) ? REDACTED : scrub(x)]));
		return v;
	};
	const out = (fn: (...a: unknown[]) => void) => (message: string, meta?: Record<string, unknown>) =>
		meta === undefined ? fn(`[${prefix}] ${scrub(message) as string}`) : fn(`[${prefix}] ${scrub(message) as string}`, scrub(meta));
	return { info: out(console.log), warn: out(console.warn), error: out(console.error) };
}

export async function buildRuntime(provider: ProviderInfo & { kind: ProviderKind }, src: RuntimeSource): Promise<ProviderRuntime> {
	const pluginId = settingsPluginId(provider.kind, provider.id, src.pluginIds);
	const fields = provider.credentialFields ?? [];
	const stored = await src.pluginSettings(
		pluginId,
		fields.filter((f) => f.secret).map((f) => f.name),
	);
	const credentials: Record<string, string> = {};
	for (const f of fields) {
		const fromEnv = f.env ? src.env[f.env] : undefined;
		const value = typeof fromEnv === "string" && fromEnv.trim() ? fromEnv.trim() : typeof stored[f.name] === "string" ? (stored[f.name] as string).trim() : "";
		if (value) credentials[f.name] = value;
	}
	const names = new Set(fields.map((f) => f.name));
	const settings = Object.fromEntries(Object.entries(stored).filter(([k]) => !names.has(k)));
	const fetcher = src.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
	return {
		fetch: fetcher,
		log: redactingLog(provider.id, Object.values(credentials)),
		credentials: Object.freeze(credentials),
		settings: Object.freeze(settings),
		locale: src.locale,
		now: src.now ?? (() => new Date()),
	};
}

/** The provider the store chose in settings, or the only one registered. */
function pick<P extends { id: string }>(all: Map<string, P>, chosen: string | null | undefined): P | undefined {
	if (chosen) return all.get(chosen);
	return all.size === 1 ? [...all.values()][0] : undefined;
}

export async function activePayment(chosen: string | null | undefined, src: RuntimeSource): Promise<Bound<PaymentProvider> | null> {
	const p = chosen ? getPaymentProvider(chosen) : pick(registry().payments, null);
	return p ? bind(p, await buildRuntime(p, src)) : null;
}

export async function activeShipping(chosen: string | null | undefined, src: RuntimeSource): Promise<Bound<ShippingProvider> | null> {
	const p = chosen ? getShippingProvider(chosen) : pick(registry().shipping, null);
	return p ? bind(p, await buildRuntime(p, src)) : null;
}

export async function paymentById(id: string, src: RuntimeSource): Promise<Bound<PaymentProvider> | null> {
	const p = getPaymentProvider(id);
	return p ? bind(p, await buildRuntime(p, src)) : null;
}

export async function shippingById(id: string, src: RuntimeSource): Promise<Bound<ShippingProvider> | null> {
	const p = getShippingProvider(id);
	return p ? bind(p, await buildRuntime(p, src)) : null;
}

export async function notificationChannels(src: RuntimeSource): Promise<Bound<NotificationChannel>[]> {
	return Promise.all([...registry().notifications.values()].map(async (c) => bind(c, await buildRuntime(c, src))));
}

/** What the admin's provider cards show: id, label, kind, capabilities, connection state. */
export function registeredProviders() {
	const r = registry();
	return {
		payments: [...r.payments.values()].map((p) => ({ id: p.id, label: p.label, capabilities: p.capabilities, currencies: p.currencies, countries: p.countries })),
		shipping: [...r.shipping.values()].map((p) => ({ id: p.id, label: p.label, capabilities: p.capabilities, countries: p.countries })),
		notifications: [...r.notifications.values()].map((c) => ({ id: c.id, label: c.label, medium: c.medium })),
		subscribers: r.subscriptions.map((s) => ({ subscriber: s.subscriber, types: s.types })),
	};
}
