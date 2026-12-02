/**
 * Shared pieces of the Niaga admin pages, rendered inside the EmDash admin shell. Styling uses EmDash's Kumo design
 * tokens (CSS variables the admin ships, light and dark), so the pages follow the host theme without importing Kumo
 * or the admin package: the module resolves in any site. Layouts are built for 390 px first (packing on a phone) and
 * widen at 720 px and 1100 px.
 *
 * Decisions (antislop R-31): the font is the admin's own (pages belong to the host, not a separate brand); one accent,
 * the Kumo brand color, marks the screen's primary action and the current work stage; radius 6 px on controls and
 * 10 px on panels, no shadows except on the dialog sheet (it floats over the page); the identity motif is the work
 * stage strip with tabular counts, used on Today and on Orders.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { adminEn, type AdminKey } from "../i18n/admin-en.js";
import { adminId } from "../i18n/admin-id.js";
import { en } from "../i18n/en.js";
import { id } from "../i18n/id.js";

export const PLUGIN_BASE = "/_emdash/api/plugins/niaga-commerce/";
export const ADMIN_BASE = "/_emdash/admin/plugins/niaga-commerce";

/* ---------- API ---------- */

export class ApiError extends Error {
	constructor(
		message: string,
		public readonly status: number,
		public readonly code?: string,
	) {
		super(message);
	}
}

/** The admin's language, sent as `lang` so labels, messages and CSV headers come back in it. */
let apiLang = "";

/** EmDash's private plugin routes need the X-EmDash-Request header (CSRF) and the session cookie. */
export async function api<T>(route: string, opts: { method?: "GET" | "POST"; body?: unknown; query?: Record<string, string | number | null | undefined> } = {}): Promise<T> {
	const q = new URLSearchParams(apiLang ? { lang: apiLang } : {});
	for (const [k, v] of Object.entries(opts.query ?? {})) if (v != null && v !== "") q.set(k, String(v));
	const res = await fetch(`${PLUGIN_BASE}${route}${q.size ? `?${q}` : ""}`, {
		method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
		credentials: "same-origin",
		headers: { "X-EmDash-Request": "1", ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) },
		...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
	});
	const json = (await res.json().catch(() => null)) as { success?: boolean; data?: T; error?: { message?: string; code?: string } } | null;
	if (!res.ok || !json || json.success === false) throw new ApiError(json?.error?.message ?? `${res.status} ${res.statusText}`, res.status, json?.error?.code);
	return json.data as T;
}

/** Downloads a raw route (CSV, PDF) as a file. */
export async function downloadFile(route: string, query: Record<string, string | number | null | undefined> = {}): Promise<void> {
	const q = new URLSearchParams(apiLang ? { lang: apiLang } : {});
	for (const [k, v] of Object.entries(query)) if (v != null && v !== "") q.set(k, String(v));
	const res = await fetch(`${PLUGIN_BASE}${route}${q.size ? `?${q}` : ""}`, { credentials: "same-origin", headers: { "X-EmDash-Request": "1" } });
	if (!res.ok) throw new ApiError(`${res.status} ${res.statusText}`, res.status);
	const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "download";
	const url = URL.createObjectURL(await res.blob());
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export interface Loaded<T> {
	data: T | null;
	error: ApiError | null;
	loading: boolean;
	reload: () => void;
}

/** Loads data, keeps the last data while reloading, and exposes the error for the error state (R-27). */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): Loaded<T> {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<ApiError | null>(null);
	const [loading, setLoading] = useState(true);
	const [tick, setTick] = useState(0);
	const seq = useRef(0);
	useEffect(() => {
		const n = ++seq.current;
		setLoading(true);
		load()
			.then((d) => {
				if (n !== seq.current) return;
				setData(d);
				setError(null);
			})
			.catch((e: unknown) => {
				if (n !== seq.current) return;
				setError(e instanceof ApiError ? e : new ApiError(String((e as Error)?.message ?? e), 0));
			})
			.finally(() => n === seq.current && setLoading(false));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [...deps, tick]);
	return { data, error, loading, reload: useCallback(() => setTick((x) => x + 1), []) };
}

/* ---------- Session: role, store and language ---------- */

export interface Me {
	email: string;
	role: "superadmin" | "owner" | "staff";
	pages: string[];
	store: { name: string; locale: { defaultLocale: string; timeZone: string; currency: string; country: string; locales: string[] }; feeModule: boolean; lowStockThreshold: number; siteUrl: string };
	providers: { payments: { id: string; label: string }[]; shipping: { id: string; label: string }[] };
}

let meCache: Promise<Me> | null = null;
export const loadMe = (): Promise<Me> => (meCache ??= api<Me>("me").catch((e) => {
	meCache = null;
	throw e;
}));

interface Session {
	me: Me;
	lang: "en" | "id";
	locale: string;
}

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
	const s = useContext(SessionContext);
	if (!s) throw new Error("useSession outside <AdminPage>");
	return s;
}

/** The admin follows EmDash's own language when it is Indonesian or English, else the store's default language. */
function pickLang(me: Me): "en" | "id" {
	const doc = (typeof document !== "undefined" ? document.documentElement.lang : "") || me.store.locale.defaultLocale;
	return doc.toLowerCase().startsWith("id") ? "id" : "en";
}

export function useT(): (key: AdminKey, params?: Record<string, string | number>) => string {
	const { lang } = useSession();
	return useCallback(
		(key: AdminKey, params?: Record<string, string | number>) => {
			const tpl = (lang === "id" ? adminId : adminEn)[key] ?? adminEn[key] ?? key;
			return params ? tpl.replace(/\{(\w+)\}/g, (m, k: string) => (params[k] === undefined ? m : String(params[k]))) : tpl;
		},
		[lang],
	);
}

/** Server catalogue labels (order, payment, shipping and tracking statuses, queue tabs) in the admin's language. */
export function useLabel(): (key: string, params?: Record<string, string | number>) => string {
	const { lang } = useSession();
	return useCallback(
		(key: string, params?: Record<string, string | number>) => {
			const cat = (lang === "id" ? id : en) as Record<string, string>;
			const tpl = cat[key] ?? (en as Record<string, string>)[key] ?? key;
			return params ? tpl.replace(/\{(\w+)\}/g, (m, k: string) => (params[k] === undefined ? m : String(params[k]))) : tpl;
		},
		[lang],
	);
}

export function useMoney(): (amount: number | null | undefined, currency?: string) => string {
	const { me, lang } = useSession();
	return useCallback(
		(amount: number | null | undefined, currency = me.store.locale.currency) => {
			if (amount == null) return "-";
			if (currency === "IDR") return `${amount < 0 ? "-" : ""}${lang === "id" ? "Rp" : "IDR "}${Math.abs(Math.round(amount)).toLocaleString(lang === "id" ? "id-ID" : "en-US")}`;
			return new Intl.NumberFormat(lang === "id" ? "id-ID" : "en-US", { style: "currency", currency }).format(amount / 100);
		},
		[me, lang],
	);
}

export function useDate(): (iso: string | null | undefined, withTime?: boolean) => string {
	const { me, lang } = useSession();
	return useCallback(
		(iso: string | null | undefined, withTime = true) =>
			iso
				? new Date(iso).toLocaleString(lang === "id" ? "id-ID" : "en-GB", {
						timeZone: me.store.locale.timeZone,
						day: "numeric",
						month: "short",
						...(withTime ? { hour: "2-digit", minute: "2-digit" } : { year: "numeric" }),
					})
				: "-",
		[me, lang],
	);
}

export function ageOf(iso: string | null | undefined, lang: "en" | "id"): string {
	if (!iso) return "";
	const min = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
	if (min < 60) return lang === "id" ? `${min} menit` : `${min} min`;
	const h = Math.round(min / 60);
	if (h < 48) return lang === "id" ? `${h} jam` : `${h} h`;
	return lang === "id" ? `${Math.round(h / 24)} hari` : `${Math.round(h / 24)} days`;
}

export const pageHref = (path: string, query: Record<string, string | number | null | undefined> = {}) => {
	const q = new URLSearchParams();
	for (const [k, v] of Object.entries(query)) if (v != null && v !== "") q.set(k, String(v));
	return `${ADMIN_BASE}${path === "/" ? "" : path}${q.size ? `?${q}` : ""}`;
};

/** Current query string, kept in step with the URL so a reload or a shared link opens the same view. */
export function useQuery(): [URLSearchParams, (changes: Record<string, string | null>) => void] {
	const [q, setQ] = useState(() => new URLSearchParams(typeof location !== "undefined" ? location.search : ""));
	useEffect(() => {
		const onPop = () => setQ(new URLSearchParams(location.search));
		addEventListener("popstate", onPop);
		return () => removeEventListener("popstate", onPop);
	}, []);
	const update = useCallback((changes: Record<string, string | null>) => {
		const next = new URLSearchParams(location.search);
		for (const [k, v] of Object.entries(changes)) {
			if (v == null || v === "") next.delete(k);
			else next.set(k, v);
		}
		history.pushState(null, "", `${location.pathname}${next.size ? `?${next}` : ""}`);
		setQ(next);
	}, []);
	return [q, update];
}

/* ---------- Styles ---------- */

const CSS = `
.ng{--ng-bg:var(--color-kumo-base,#fff);--ng-card:var(--color-kumo-elevated,#fff);--ng-sunk:var(--color-kumo-recessed,#f5f5f4);--ng-line:var(--color-kumo-line,#e4e4e2);
--ng-hair:var(--color-kumo-hairline,#ececea);--ng-text:var(--text-color-kumo-default,#1c1c1c);--ng-strong:var(--text-color-kumo-strong,#0d0d0d);--ng-subtle:var(--text-color-kumo-subtle,#5c5c5c);
--ng-brand:var(--color-kumo-brand,#c2410c);--ng-brand-h:var(--color-kumo-brand-hover,#9a3412);--ng-inverse:var(--text-color-kumo-inverse,#fff);--ng-focus:var(--color-kumo-focus,#2563eb);
--ng-ok:var(--text-color-kumo-success,#166534);--ng-ok-t:var(--color-kumo-success-tint,#dcfce7);--ng-warn:var(--text-color-kumo-warning,#854d0e);--ng-warn-t:var(--color-kumo-warning-tint,#fef9c3);
--ng-bad:var(--text-color-kumo-danger,#b91c1c);--ng-bad-t:var(--color-kumo-danger-tint,#fee2e2);--ng-info:var(--text-color-kumo-info,#1d4ed8);--ng-info-t:var(--color-kumo-info-tint,#dbeafe);
color:var(--ng-text);font-size:14px;line-height:1.45;padding:12px 12px 72px;max-width:1240px;margin:0 auto}
.ng *,.ng *::before,.ng *::after{box-sizing:border-box}
.ng h1{font-size:22px;line-height:1.2;margin:0;color:var(--ng-strong);font-weight:650;letter-spacing:-0.01em}
.ng h2{font-size:15px;margin:0;color:var(--ng-strong);font-weight:620}
.ng p{margin:0}
.ng a{color:inherit}
.ng .ng-head{display:flex;flex-wrap:wrap;align-items:flex-end;gap:8px 16px;margin:4px 0 14px}
.ng .ng-head .ng-lead{flex-basis:100%;color:var(--ng-subtle)}
.ng .ng-head .ng-actions{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap}
.ng .ng-crumb{display:inline-flex;align-items:center;gap:6px;color:var(--ng-subtle);text-decoration:none;min-height:44px;font-size:13px}
.ng .ng-crumb:hover{color:var(--ng-strong);text-decoration:underline}
.ng .ng-panel{background:var(--ng-card);border:1px solid var(--ng-line);border-radius:10px;padding:14px;margin:0 0 12px}
.ng .ng-panel>header{display:flex;align-items:center;gap:8px;justify-content:space-between;margin:0 0 10px;flex-wrap:wrap}
.ng .ng-muted{color:var(--ng-subtle)}
.ng .ng-num{font-variant-numeric:tabular-nums}
.ng .ng-grid{display:grid;gap:12px}
@media(min-width:720px){.ng{padding:20px 24px 80px}.ng .ng-grid.ng-2{grid-template-columns:1fr 1fr}.ng .ng-grid.ng-3{grid-template-columns:repeat(3,1fr)}.ng h1{font-size:24px}}
@media(min-width:1100px){.ng .ng-grid.ng-main{grid-template-columns:minmax(0,1.6fr) minmax(0,1fr)}}
.ng button,.ng .ng-btn{font:inherit;cursor:pointer;min-height:44px;padding:0 14px;border-radius:6px;border:1px solid var(--ng-line);background:var(--ng-card);color:var(--ng-strong);
display:inline-flex;align-items:center;justify-content:center;gap:6px;text-decoration:none;font-weight:560;white-space:nowrap}
.ng button:hover,.ng .ng-btn:hover{background:var(--ng-sunk)}
.ng button:active,.ng .ng-btn:active{transform:translateY(1px)}
.ng button:disabled{cursor:not-allowed;opacity:.55;transform:none}
.ng .ng-primary{background:var(--ng-brand);border-color:var(--ng-brand);color:var(--ng-inverse)}
.ng .ng-primary:hover{background:var(--ng-brand-h);border-color:var(--ng-brand-h)}
.ng .ng-danger{color:var(--ng-bad);border-color:var(--ng-bad)}
.ng .ng-danger:hover{background:var(--ng-bad-t)}
.ng .ng-ghost{border-color:transparent;background:transparent}
.ng .ng-small{min-height:36px;padding:0 10px;font-size:13px}
@media(pointer:coarse){.ng .ng-small{min-height:44px}}
.ng :focus-visible{outline:2px solid var(--ng-focus);outline-offset:2px}
.ng input,.ng select,.ng textarea{font:inherit;color:var(--ng-text);background:var(--ng-bg);border:1px solid var(--ng-line);border-radius:6px;min-height:44px;padding:8px 10px;width:100%;min-width:0}
.ng textarea{min-height:88px;resize:vertical}
.ng input[type=checkbox]{width:20px;height:20px;min-height:20px;accent-color:var(--ng-brand);cursor:pointer}
.ng select{cursor:pointer}
.ng label{cursor:default}
.ng .ng-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.ng .ng-field>span{font-size:13px;font-weight:560;color:var(--ng-strong)}
.ng .ng-field>small{color:var(--ng-subtle);font-size:12px}
.ng .ng-check{display:flex;gap:10px;align-items:center;min-height:44px;cursor:pointer}
.ng .ng-form{display:grid;gap:10px}
@media(min-width:720px){.ng .ng-form.ng-cols{grid-template-columns:repeat(2,minmax(0,1fr))}.ng .ng-form .ng-wide{grid-column:1/-1}}
.ng .ng-badge{display:inline-flex;align-items:center;border-radius:999px;padding:2px 9px;font-size:12px;font-weight:600;white-space:nowrap;background:var(--ng-sunk);color:var(--ng-strong)}
.ng .ng-badge.ok{background:var(--ng-ok-t);color:var(--ng-ok)}.ng .ng-badge.warn{background:var(--ng-warn-t);color:var(--ng-warn)}
.ng .ng-badge.bad{background:var(--ng-bad-t);color:var(--ng-bad)}.ng .ng-badge.info{background:var(--ng-info-t);color:var(--ng-info)}
.ng .ng-note{border-radius:8px;padding:10px 12px;margin:0 0 12px;background:var(--ng-sunk)}
.ng .ng-note.ok{background:var(--ng-ok-t);color:var(--ng-ok)}.ng .ng-note.bad{background:var(--ng-bad-t);color:var(--ng-bad)}.ng .ng-note.warn{background:var(--ng-warn-t);color:var(--ng-warn)}
.ng .ng-state{padding:28px 12px;text-align:center;color:var(--ng-subtle);display:grid;gap:10px;justify-items:center}
.ng .ng-stages{display:flex;gap:0;overflow-x:auto;border-bottom:1px solid var(--ng-line);margin:0 -12px 12px;padding:0 12px;scrollbar-width:thin}
.ng .ng-stage{appearance:none;border:0;border-radius:0;background:transparent;min-height:48px;padding:0 12px;display:flex;align-items:baseline;gap:6px;color:var(--ng-subtle);
font-weight:560;border-bottom:3px solid transparent;white-space:nowrap;text-decoration:none;cursor:pointer}
.ng .ng-stage:hover{background:transparent;color:var(--ng-strong)}
.ng .ng-stage[aria-current="page"]{color:var(--ng-strong);border-bottom-color:var(--ng-brand);font-weight:680}
.ng .ng-stage .ng-count{font-variant-numeric:tabular-nums;font-size:13px}
.ng .ng-rows{display:grid;gap:8px}
.ng .ng-row{background:var(--ng-card);border:1px solid var(--ng-line);border-radius:10px;padding:12px;display:grid;gap:6px;grid-template-columns:auto minmax(0,1fr);align-items:start}
.ng .ng-row .ng-row-main{display:grid;gap:4px;min-width:0}
.ng .ng-row .ng-row-top{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}
.ng .ng-row .ng-row-side{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}
@media(min-width:900px){.ng .ng-row{grid-template-columns:auto minmax(0,1fr) auto;align-items:center}.ng .ng-row .ng-row-side{grid-column:auto;justify-content:flex-end}}
.ng .ng-ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ng .ng-wrap{overflow-wrap:anywhere}
.ng .ng-bar{position:sticky;bottom:0;margin:12px -12px -72px;padding:10px 12px calc(10px + env(safe-area-inset-bottom));background:var(--ng-card);border-top:1px solid var(--ng-line);
display:flex;gap:8px;flex-wrap:wrap;align-items:center;z-index:5}
.ng table{width:100%;border-collapse:collapse}
.ng th,.ng td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--ng-hair);vertical-align:top}
.ng th{font-size:12px;color:var(--ng-subtle);font-weight:600}
.ng td.ng-r,.ng th.ng-r{text-align:right}
.ng .ng-table-wrap{overflow-x:auto;margin:0 -14px;padding:0 14px}
.ng .ng-kv{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 12px}
.ng .ng-kv dt{color:var(--ng-subtle)}.ng .ng-kv dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
.ng .ng-kv .ng-total{font-weight:700;color:var(--ng-strong);border-top:1px solid var(--ng-line);padding-top:6px}
.ng .ng-timeline{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.ng .ng-timeline li{display:grid;gap:2px;padding-left:12px;border-left:2px solid var(--ng-line)}
.ng .ng-thumb{width:44px;height:44px;border-radius:6px;object-fit:cover;background:var(--ng-sunk);flex:none}
.ng .ng-chips{display:flex;flex-wrap:wrap;gap:8px}
.ng details>summary{cursor:pointer;min-height:44px;display:flex;align-items:center;font-weight:560}
.ng dialog{border:1px solid var(--ng-line);border-radius:12px;background:var(--ng-card);color:var(--ng-text);padding:16px;width:min(560px,calc(100vw - 24px));
box-shadow:0 18px 50px rgb(0 0 0 / .25)}
.ng dialog::backdrop{background:rgb(0 0 0 / .4)}
@media(prefers-reduced-motion:reduce){.ng *{transition:none!important;animation:none!important}.ng button:active,.ng .ng-btn:active{transform:none}}
`;

let styled = false;
function Styles() {
	useEffect(() => {
		if (styled || typeof document === "undefined") return;
		styled = true;
		const el = document.createElement("style");
		el.dataset.niaga = "admin";
		el.textContent = CSS;
		document.head.append(el);
	}, []);
	return null;
}

/* ---------- Components ---------- */

/** Wraps every page: loads the session (role, store, language) once, then renders the page. */
export function AdminPage({ page, children }: { page: string; children: () => ReactNode }): ReactElement {
	const me = useLoad(loadMe, []);
	if (me.data) apiLang = pickLang(me.data);
	return (
		<div className="ng">
			<Styles />
			{me.loading && !me.data ? (
				<div className="ng-state" role="status">
					Loading...
				</div>
			) : me.error || !me.data ? (
				<div className="ng-state" role="alert">
					<p>{me.error?.status === 403 ? "Your role cannot open the Niaga pages." : `Could not load the store: ${me.error?.message ?? ""}`}</p>
					<button type="button" onClick={me.reload}>
						Try again
					</button>
				</div>
			) : (
				<SessionContext.Provider value={{ me: me.data, lang: pickLang(me.data), locale: pickLang(me.data) === "id" ? "id-ID" : "en-GB" }}>
					{me.data.pages.includes(page) ? children() : <Forbidden />}
				</SessionContext.Provider>
			)}
		</div>
	);
}

function Forbidden() {
	const t = useT();
	return (
		<div className="ng-state" role="alert">
			<p>{t("state.forbidden")}</p>
		</div>
	);
}

export function Head({ title, lead, actions, back }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode; back?: { href: string; label: string } }): ReactElement {
	return (
		<>
			{back && (
				<a className="ng-crumb" href={back.href}>
					<span aria-hidden="true">‹</span> {back.label}
				</a>
			)}
			<div className="ng-head">
				<h1>{title}</h1>
				{actions && <div className="ng-actions">{actions}</div>}
				{lead && <p className="ng-lead">{lead}</p>}
			</div>
		</>
	);
}

export function Panel({ title, actions, children, id }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; id?: string }): ReactElement {
	return (
		<section className="ng-panel" id={id} aria-label={typeof title === "string" ? title : undefined}>
			{(title || actions) && (
				<header>
					{title && <h2>{title}</h2>}
					{actions}
				</header>
			)}
			{children}
		</section>
	);
}

/** Loading, error and empty states for anything that loads data (R-27). */
export function States<T>({ state, what, empty, children }: { state: Loaded<T>; what: string; empty?: (data: T) => ReactNode | null; children: (data: T) => ReactNode }): ReactElement {
	const t = useT();
	if (state.error && !state.data)
		return (
			<div className="ng-state" role="alert">
				<p>{state.error.status === 403 ? t("state.forbidden") : t("state.error", { what, error: state.error.message })}</p>
				<button type="button" onClick={state.reload}>
					{t("state.retry")}
				</button>
			</div>
		);
	if (!state.data)
		return (
			<div className="ng-state" role="status">
				{t("state.loading", { what })}
			</div>
		);
	const e = empty?.(state.data);
	if (e)
		return (
			<div className="ng-state">
				<p>{e}</p>
			</div>
		);
	return <>{children(state.data)}</>;
}

/** Ref for a <dialog>: opens it as a modal once mounted (backdrop, focus kept inside, Escape fires onCancel). */
export const showModal = (el: HTMLDialogElement | null): void => {
	if (el && !el.open) el.showModal();
};

export type Tone = "ok" | "warn" | "bad" | "info" | "muted";
export const Badge = ({ tone = "muted", children }: { tone?: Tone; children: ReactNode }): ReactElement => <span className={`ng-badge ${tone}`}>{children}</span>;

export function Notice({ tone, children }: { tone?: "ok" | "bad" | "warn"; children: ReactNode }): ReactElement {
	return (
		<div className={`ng-note ${tone ?? ""}`} role={tone === "bad" ? "alert" : "status"}>
			{children}
		</div>
	);
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }): ReactElement {
	return (
		<label className="ng-field">
			<span>{label}</span>
			{children}
			{hint && <small>{hint}</small>}
		</label>
	);
}

export interface ActionMessage {
	tone: "ok" | "bad" | "warn";
	text: string;
}

export interface ActionState {
	busy: boolean;
	message: ActionMessage | null;
	setMessage: (message: ActionMessage | null) => void;
	run: <T>(fn: () => Promise<T>, ok?: (r: T) => string | null) => Promise<T | undefined>;
}

/** Runs an action with a busy flag and a result message; errors become a visible message, never a silent failure. */
export function useAction(): ActionState {
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<ActionMessage | null>(null);
	const run = useCallback(async <T,>(fn: () => Promise<T>, ok?: (r: T) => string | null): Promise<T | undefined> => {
		setBusy(true);
		setMessage(null);
		try {
			const r = await fn();
			const text = ok?.(r);
			if (text) setMessage({ tone: "ok", text });
			return r;
		} catch (e) {
			setMessage({ tone: "bad", text: String((e as Error)?.message ?? e) });
			return undefined;
		} finally {
			setBusy(false);
		}
	}, []);
	return { busy, message, setMessage, run };
}

export const STATUS_TONE: Record<string, Tone> = {
	pending_payment: "warn",
	paid: "ok",
	packing: "info",
	ready_to_ship: "info",
	shipped: "info",
	delivered: "ok",
	completed: "ok",
	cancelled: "muted",
	expired: "muted",
	problem: "bad",
};
