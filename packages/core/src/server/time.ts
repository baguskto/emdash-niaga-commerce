/**
 * Calendar questions in the store's time zone (IANA, default Asia/Jakarta). The database keeps UTC instants; "today",
 * report days, invoice-number months and fee periods follow the store zone. FaRaQueen hard-coded WIB (+7), which audit
 * findings M3 and M4 were about; here the zone is a setting and nothing assumes a fixed offset (DST zones work too).
 */

export const DEFAULT_TIME_ZONE = "Asia/Jakarta";
const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
	let f = formatters.get(timeZone);
	if (!f) {
		f = new Intl.DateTimeFormat("en-CA", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		formatters.set(timeZone, f);
	}
	return f;
}

/** Throws RangeError for a zone the runtime does not know. */
export function assertTimeZone(timeZone: string): string {
	formatter(timeZone).format(0);
	return timeZone;
}

interface Parts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

function partsAt(epochMs: number, timeZone: string): Parts {
	const out: Record<string, number> = {};
	for (const p of formatter(timeZone).formatToParts(epochMs)) if (p.type !== "literal") out[p.type] = Number(p.value);
	return { year: out.year!, month: out.month!, day: out.day!, hour: out.hour! % 24, minute: out.minute!, second: out.second! };
}

/** Offset of the zone from UTC at an instant, in ms (Jakarta: +25 200 000). */
export function zoneOffsetMs(epochMs: number, timeZone: string): number {
	const p = partsAt(epochMs, timeZone);
	const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
	return asUtc - Math.floor(epochMs / 1000) * 1000;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** The zone's calendar day of an instant: "2026-11-30" for 2026-11-29T17:30Z in Jakarta. */
export function zonedYmd(iso: string | number, timeZone: string): string {
	const p = partsAt(typeof iso === "number" ? iso : Date.parse(iso), timeZone);
	return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** The zone's calendar month of an instant: "2026-12" for 2026-11-30T18:00Z in Jakarta (01:00 on 1 Dec). */
export const zonedMonth = (iso: string | number, timeZone: string) => zonedYmd(iso, timeZone).slice(0, 7);

/** "2026-11-30 01:05", wall clock in the zone. */
export function zonedDateTime(iso: string | number, timeZone: string): string {
	const p = partsAt(typeof iso === "number" ? iso : Date.parse(iso), timeZone);
	return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

export const zonedToday = (now: string, timeZone: string) => zonedYmd(now, timeZone);

/** Hour of the day (0 to 23) and weekday (0 Sunday) in the zone. */
export function zonedClock(iso: string | number, timeZone: string): { hour: number; weekday: number } {
	const t = typeof iso === "number" ? iso : Date.parse(iso);
	const p = partsAt(t, timeZone);
	return { hour: p.hour, weekday: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() };
}

/** UTC instant of local midnight starting a calendar day in the zone. */
function startOfDay(ymd: string, timeZone: string): number {
	const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
	const naive = Date.UTC(y, m - 1, d);
	let t = naive - zoneOffsetMs(naive, timeZone);
	// A DST change near midnight moves the offset; one correction settles it.
	const again = naive - zoneOffsetMs(t, timeZone);
	if (again !== t) t = again;
	return t;
}

export const isYmd = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** A calendar day in the zone as its first and last UTC instant, or null for anything that is not a date. */
export function zonedDay(ymd: string | null | undefined, timeZone: string): { start: string; end: string } | null {
	if (!isYmd(ymd)) return null;
	const start = startOfDay(ymd, timeZone);
	const next = startOfDay(addDays(ymd, 1), timeZone);
	return { start: new Date(start).toISOString(), end: new Date(next - 1).toISOString() };
}

/** Calendar arithmetic on "YYYY-MM-DD" (zone-free). */
export const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export const daysInclusive = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;

export function lastDayOfMonth(ym: string): string {
	const [y, m] = ym.split("-").map(Number) as [number, number];
	return `${ym}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
}

export const nowIso = () => new Date().toISOString();

export const addMinutes = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
