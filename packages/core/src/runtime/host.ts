/**
 * The bridge between the EmDash/Workers runtime and the server library: the D1 binding, Worker env, provider runtimes
 * (secrets from env, provider plugin settings from EmDash's options table), store settings, event subscribers and the
 * email channel. The only module that imports `cloudflare:workers`, so everything else stays testable on node:sqlite.
 */
import * as workers from "cloudflare:workers";
import { decodePluginSettingValue } from "emdash";
import { registry, type EventSubscription, type NotificationChannel, type PaymentProvider, type ShippingProvider } from "emdash-niaga-commerce-contracts";
import { all, type Db } from "../server/db.js";
import { dispatchEvents } from "../server/events.js";
import { ensureSchema } from "../server/migrate.js";
import { processWebhookEvent } from "../server/webhooks.js";
import { createEmailChannel, notificationSubscriber, type EmailSend } from "../server/notifications.js";
import { activePayment, activeShipping, bind, buildRuntime, paymentById, shippingById, type Bound, type RuntimeSource } from "../server/providers.js";
import { seedRoles } from "../server/roles.js";
import { getStoreSettings, type DeepPartial, type StoreSettings } from "../server/settings.js";

export interface NiagaCommerceOptions {
	/** Store defaults; the admin Settings page overrides them per key. */
	store?: DeepPartial<StoreSettings>;
	/** D1 binding holding EmDash's and niaga_ tables. Default "DB". */
	d1Binding?: string;
	/** Optional Queue binding for webhook processing. Without it webhooks are processed inline. */
	queueBinding?: string;
	/** "auto" applies migrations on the first request of an isolate; "manual" expects `niaga migrate` in deploy. */
	migrations?: "auto" | "manual";
	/** Seeds niaga_roles once (never overwrites rows the admin changed). */
	superadmins?: string[];
	owners?: string[];
	/** Provider id -> EmDash plugin id, for provider plugins that do not use niaga-<kind>-<id>. */
	providerPlugins?: Record<string, string>;
	/** Worker variable names. */
	env?: { turnstileSecret?: string; googleClientId?: string; siteUrl?: string };
}

const KEY = Symbol.for("niaga.commerce.host");

interface HostState {
	options: NiagaCommerceOptions;
	email: EmailSend | null;
	settings?: { at: number; value: StoreSettings };
	seeded?: boolean;
}

function state(): HostState {
	const g = globalThis as unknown as Record<symbol, HostState | undefined>;
	return (g[KEY] ??= { options: {}, email: null });
}

/** Called by createPlugin() with the astro.config options. */
export function configureHost(options: NiagaCommerceOptions) {
	const s = state();
	s.options = options;
	s.settings = undefined;
}

/** EmDash's email pipeline (ctx.email.send), captured from a plugin context when one is available. */
export function setEmailSender(send: EmailSend | null) {
	if (send) state().email = send;
}

export const hostOptions = () => state().options;

export function workerEnv(): Record<string, unknown> {
	return (workers.env ?? {}) as Record<string, unknown>;
}

export function database(): Db {
	const name = state().options.d1Binding ?? "DB";
	const binding = workerEnv()[name];
	if (!binding) throw new Error(`niaga-commerce: D1 binding "${name}" not found in the Worker env`);
	return binding as Db;
}

/** Runs work after the response when the platform allows it (dispatching events after a checkout). */
export function defer(task: () => Promise<unknown>) {
	const p = task().catch((err) => console.error("[niaga] deferred task failed", err));
	try {
		workers.waitUntil(p);
	} catch {
		/* not in a request: the promise runs on its own */
	}
}

/** Database with the schema applied (auto mode) and roles seeded, once per isolate. */
export async function readyDb(): Promise<Db> {
	const db = database();
	const s = state();
	if (s.options.migrations !== "manual") await ensureSchema(db);
	if (!s.seeded) {
		s.seeded = true;
		await seedRoles(db, { superadmins: s.options.superadmins, owners: s.options.owners }).catch(() => {
			s.seeded = false;
		});
	}
	return db;
}

/** Store settings with a 5 second isolate cache; the admin save clears it. */
export async function storeSettings(db: Db, fresh = false): Promise<StoreSettings> {
	const s = state();
	if (!fresh && s.settings && Date.now() - s.settings.at < 5000) return s.settings.value;
	const env = workerEnv();
	const opts = s.options;
	const fromEnv: DeepPartial<StoreSettings> = {};
	const site = env[opts.env?.siteUrl ?? "PUBLIC_SITE_URL"];
	if (typeof site === "string" && site) fromEnv.siteUrl = site;
	const google = env[opts.env?.googleClientId ?? "GOOGLE_CLIENT_ID"];
	if (typeof google === "string" && google) fromEnv.accounts = { googleClientId: google };
	const value = await getStoreSettings(db, { ...(opts.store ?? {}), ...fromEnv } as DeepPartial<StoreSettings>);
	s.settings = { at: Date.now(), value };
	return value;
}

export const forgetSettings = () => {
	state().settings = undefined;
};

/** Another plugin's EmDash settings, secrets decrypted with the site's EMDASH_ENCRYPTION_KEY. */
async function pluginSettings(db: Db, pluginId: string, secretKeys: string[]): Promise<Record<string, unknown>> {
	const prefix = `plugin:${pluginId}:settings:`;
	let rows: { name: string; value: string }[] = [];
	try {
		rows = await all<{ name: string; value: string }>(db, "SELECT name, value FROM options WHERE name >= ? AND name < ?", prefix, `${prefix}\u{FFFF}`);
	} catch {
		return {}; // EmDash's options table missing (tests, first boot): no plugin settings yet
	}
	const schema = Object.fromEntries(secretKeys.map((k) => [k, { type: "secret" as const, label: k }]));
	const out: Record<string, unknown> = {};
	for (const r of rows) {
		const key = r.name.slice(prefix.length);
		try {
			out[key] = await decodePluginSettingValue(pluginId, key, JSON.parse(r.value), schema);
		} catch {
			/* undecryptable secret (key rotated away): skip it, the env secret may still be set */
		}
	}
	return out;
}

export async function runtimeSource(db: Db, settings: StoreSettings): Promise<RuntimeSource> {
	return {
		env: workerEnv(),
		pluginSettings: (id, secrets) => pluginSettings(db, id, secrets),
		locale: settings.locale,
		pluginIds: state().options.providerPlugins ?? {},
	};
}

export interface Commerce {
	db: Db;
	settings: StoreSettings;
	src: RuntimeSource;
	payment(id?: string | null): Promise<Bound<PaymentProvider> | null>;
	shipping(id?: string | null): Promise<Bound<ShippingProvider> | null>;
	subscribers(): EventSubscription[];
	dispatch(): Promise<void>;
	enqueue?: (msg: { kind: "webhook"; id: string }) => Promise<void>;
}

/** Everything a route or cron task needs, for this request. */
export async function commerce(): Promise<Commerce> {
	const db = await readyDb();
	const settings = await storeSettings(db);
	const src = await runtimeSource(db, settings);
	const cache = new Map<string, Promise<unknown>>();
	const memo = <T>(k: string, f: () => Promise<T>) => (cache.get(k) ?? cache.set(k, f()).get(k)!) as Promise<T>;
	const emailChannel = () => {
		const ch: NotificationChannel = createEmailChannel({ send: state().email, replyTo: settings.notifications.replyTo });
		return bind(ch, { fetch: (i, init) => fetch(i, init), log: console as never, credentials: {}, settings: {}, locale: settings.locale, now: () => new Date() });
	};
	const queueName = state().options.queueBinding;
	const queue = queueName ? (workerEnv()[queueName] as { send(m: unknown): Promise<void> } | undefined) : undefined;
	const c: Commerce = {
		db,
		settings,
		src,
		payment: (id) => memo(`p:${id ?? ""}`, () => (id ? paymentById(id, src) : activePayment(settings.payment.provider, src))),
		shipping: (id) => memo(`s:${id ?? ""}`, () => (id ? shippingById(id, src) : activeShipping(settings.shipping.provider, src))),
		subscribers: () => [
			...registry().subscriptions,
			notificationSubscriber(async () => ({
				db,
				settings,
				channels: [emailChannel(), ...(await Promise.all([...registry().notifications.values()].map(async (n) => bind(n, await buildRuntime(n, src)))))],
			})),
		],
		dispatch: async () => {
			await dispatchEvents(db, c.subscribers());
		},
		...(queue ? { enqueue: (m: { kind: "webhook"; id: string }) => queue.send(m) } : {}),
	};
	return c;
}

/**
 * Queue consumer body for the `queueBinding` option: processes one queued webhook. A message nobody consumes is not
 * lost; the minute task processes every webhook still marked received.
 */
export async function processQueuedWebhook(msg: { kind: "webhook"; id: string }) {
	const c = await commerce();
	const r = await processWebhookEvent({ db: c.db, settings: c.settings, payment: (id) => c.payment(id), shipping: (id) => c.shipping(id) }, msg.id);
	if (r.status === "processed") defer(() => c.dispatch());
	return r;
}
