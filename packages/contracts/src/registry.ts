/**
 * Cross-plugin registration.
 *
 * EmDash's hook names are a fixed list (packages/core/src/plugins/manifest-schema.ts HOOK_NAMES), so a plugin cannot
 * invent a hook that another plugin implements. Providers and subscribers therefore register into a registry that the
 * core package owns, from their own `createPlugin()`. The spike (spike/) proved this with two native plugins in one
 * EmDash 1.7.0 Worker: the provider package registered, core found it and called it, independent of plugin order.
 *
 * The registry lives on globalThis under a Symbol.for key, so a second copy of the core module in the bundle (a
 * provider resolving its own copy) still sees the same map. The spike measured no duplication with pnpm workspaces,
 * but published packages with loose peer ranges could produce one.
 *
 * Shipped as `emdash-niaga-commerce-contracts` (types plus this tiny runtime). Provider packages depend on it as a peer and
 * never import the rest of core.
 */
import { CONTRACT_VERSION } from "./common.js";
import type { EventSubscription } from "./events.js";
import type { DocumentTemplate, OrderDocumentSource } from "./documents.js";
import type { NotificationChannel } from "./notifications.js";
import type { PaymentProvider } from "./payment.js";
import type { ShippingProvider } from "./shipping.js";

export interface CommerceRegistry {
	contractVersion: string;
	payments: Map<string, PaymentProvider>;
	shipping: Map<string, ShippingProvider>;
	notifications: Map<string, NotificationChannel>;
	subscriptions: EventSubscription[];
	templates: Map<string, DocumentTemplate>;
	/** Set by core once; the print station reads documents through it. */
	documentSource?: OrderDocumentSource;
}

const KEY = Symbol.for("niaga.commerce.registry");

export function registry(): CommerceRegistry {
	const g = globalThis as unknown as Record<symbol, CommerceRegistry | undefined>;
	return (g[KEY] ??= {
		contractVersion: CONTRACT_VERSION,
		payments: new Map(),
		shipping: new Map(),
		notifications: new Map(),
		subscriptions: [],
		templates: new Map(),
	});
}

/** Major.minor compatibility for 0.x (a 0.x minor may break), major only from 1.0. */
export function isCompatible(range: string, version = CONTRACT_VERSION): boolean {
	const parse = (v: string) => {
		const [major, minor, patch, ...rest] = v.replace(/^[\^~]/, "").split(".").map(Number);
		return major === undefined || minor === undefined || patch === undefined || rest.length || [major, minor, patch].some(Number.isNaN)
			? null
			: { major, minor, patch };
	};
	const want = parse(range);
	const have = parse(version);
	if (!want || !have || want.major !== have.major) return false;
	if (have.major === 0 && want.minor !== have.minor) return false;
	return have.minor > want.minor || (have.minor === want.minor && have.patch >= want.patch);
}

function guard(kind: string, id: string, contract: string, existing: unknown, override?: boolean) {
	if (!id) throw new Error(`${kind} without id`);
	if (typeof contract !== "string" || !contract) throw new Error(`${kind} "${id}" does not declare the contract range it implements`);
	if (!isCompatible(contract)) throw new Error(`${kind} "${id}" implements contract ${contract}, core has ${CONTRACT_VERSION}`);
	if (existing && !override) throw new Error(`${kind} "${id}" is already registered; pass { override: true } to replace it`);
}

export function registerPaymentProvider(p: PaymentProvider, opts: { override?: boolean } = {}): void {
	const r = registry();
	if (p.kind !== "payment") throw new Error(`"${p.id}" is not a payment provider (kind ${String(p.kind)})`);
	guard("payment provider", p.id, p.contract, r.payments.get(p.id), opts.override);
	r.payments.set(p.id, p);
}

export function registerShippingProvider(p: ShippingProvider, opts: { override?: boolean } = {}): void {
	const r = registry();
	if (p.kind !== "shipping") throw new Error(`"${p.id}" is not a shipping provider (kind ${String(p.kind)})`);
	guard("shipping provider", p.id, p.contract, r.shipping.get(p.id), opts.override);
	r.shipping.set(p.id, p);
}

export function registerNotificationChannel(c: NotificationChannel, opts: { override?: boolean } = {}): void {
	const r = registry();
	if (c.kind !== "notification") throw new Error(`"${c.id}" is not a notification channel (kind ${String(c.kind)})`);
	guard("notification channel", c.id, c.contract, r.notifications.get(c.id), opts.override);
	r.notifications.set(c.id, c);
}

export function subscribe(sub: EventSubscription): void {
	const r = registry();
	if (r.subscriptions.some((s) => s.subscriber === sub.subscriber)) throw new Error(`subscriber "${sub.subscriber}" registered twice`);
	r.subscriptions.push(sub as EventSubscription);
}

export function registerDocumentTemplate(t: DocumentTemplate, opts: { override?: boolean } = {}): void {
	const r = registry();
	if (r.templates.has(t.id) && !opts.override) throw new Error(`template "${t.id}" is already registered`);
	r.templates.set(t.id, t);
}

/** The registered payment provider with this id, or undefined. */
export function getPaymentProvider(id: string): PaymentProvider | undefined {
	return registry().payments.get(id);
}

/** The registered shipping provider with this id, or undefined. */
export function getShippingProvider(id: string): ShippingProvider | undefined {
	return registry().shipping.get(id);
}
