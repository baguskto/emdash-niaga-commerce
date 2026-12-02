/**
 * Fee statements: an immutable snapshot of a period's lines and totals, numbered <prefix>-YYYYMM-NN (FaRaQueen: FQF).
 * Database triggers (migrations/0002_fees.sql) refuse any change to the snapshot and any status move other than
 * draft -> sent -> paid or to void with a reason; a correction is a new statement with a new number. Ported from
 * FaRaQueen lib/fee-invoices.ts.
 */
import { all, audit, first, isConstraint, stmt, type Db } from "../db.js";
import { NiagaError, t, type MessageKey } from "../i18n.js";
import { addDays, nowIso, zonedDay, zonedToday, zonedYmd } from "../time.js";
import { summarize, type FeeLine, type FeeSummary } from "./math.js";
import { billingSettings, linesCsv, loadFeeLines, operatorIdentity, periodLabel, type BillingSettings, type OperatorIdentity } from "./store.js";

export type FeeInvoiceStatus = "draft" | "sent" | "paid" | "void";
export const FEE_INVOICE_STATUSES: FeeInvoiceStatus[] = ["draft", "sent", "paid", "void"];

export interface Letterhead {
	operator: OperatorIdentity;
	brandName: string;
	brandAddress: string;
	dueDays: number;
}

export interface FeeInvoice {
	id: number;
	number: string;
	periodFrom: string;
	periodTo: string;
	status: FeeInvoiceStatus;
	settlementMode: BillingSettings["settlementMode"];
	currency: string;
	summary: FeeSummary;
	lines: FeeLine[];
	letterhead: Letterhead;
	notes: string | null;
	replacesId: number | null;
	voidReason: string | null;
	issuedBy: string;
	issuedAt: string;
	sentAt: string | null;
	paidAt: string | null;
	voidedAt: string | null;
	voidedBy: string | null;
	updatedAt: string;
}

interface Row {
	id: number;
	number: string;
	period_from: string;
	period_to: string;
	status: FeeInvoiceStatus;
	settlement_mode: "deduct" | "separate";
	currency: string;
	summary: string;
	lines: string;
	letterhead: string;
	notes: string | null;
	replaces_id: number | null;
	void_reason: string | null;
	issued_by: string;
	issued_at: string;
	sent_at: string | null;
	paid_at: string | null;
	voided_at: string | null;
	voided_by: string | null;
	updated_at: string;
}

const parse = (r: Row): FeeInvoice => ({
	id: r.id,
	number: r.number,
	periodFrom: r.period_from,
	periodTo: r.period_to,
	status: r.status,
	settlementMode: r.settlement_mode,
	currency: r.currency,
	summary: JSON.parse(r.summary),
	lines: JSON.parse(r.lines),
	letterhead: JSON.parse(r.letterhead),
	notes: r.notes,
	replacesId: r.replaces_id,
	voidReason: r.void_reason,
	issuedBy: r.issued_by,
	issuedAt: r.issued_at,
	sentAt: r.sent_at,
	paidAt: r.paid_at,
	voidedAt: r.voided_at,
	voidedBy: r.voided_by,
	updatedAt: r.updated_at,
});

export type FeeInvoiceErrorCode = "period" | "open" | "empty" | "overlap" | "status" | "reason" | "missing";

export class FeeInvoiceError extends NiagaError {
	constructor(code: FeeInvoiceErrorCode, key: MessageKey, params: Record<string, string> = {}) {
		super(code, key, params);
	}
}

export const getFeeInvoice = async (db: Db, id: number) => {
	const r = await first<Row>(db, "SELECT * FROM niaga_fee_invoices WHERE id = ?", id);
	return r ? parse(r) : null;
};

export const listFeeInvoices = (db: Db) =>
	all<{ id: number; number: string; period_from: string; period_to: string; status: FeeInvoiceStatus; issued_at: string; issued_by: string; void_reason: string | null; replaces_id: number | null; fee_billed: number; net: number; lines_count: number; currency: string }>(
		db,
		`SELECT id, number, period_from, period_to, status, issued_at, issued_by, void_reason, replaces_id, currency,
			json_extract(summary, '$.feeBilled') AS fee_billed, json_extract(summary, '$.net') AS net, json_array_length(lines) AS lines_count
		 FROM niaga_fee_invoices ORDER BY issued_at DESC, id DESC`,
	);

/** Non-void statements whose period overlaps [from, to]: a period is billed once. */
export const overlapping = (db: Db, from: string, to: string) => all<{ id: number; number: string }>(db, "SELECT id, number FROM niaga_fee_invoices WHERE status != 'void' AND period_from <= ? AND period_to >= ?", to, from);

export interface InvoiceCtx {
	timeZone: string;
	locale: string;
	currency: string;
	prefix: string;
	storeName: string;
	now?: string;
}

/** What "Issue statement" shows before issuing: lines, totals, and whether the period may be billed yet. */
export async function previewFeeInvoice(db: Db, from: string, to: string, ctx: InvoiceCtx) {
	const now = ctx.now ?? nowIso();
	const a = zonedDay(from, ctx.timeZone);
	const b = zonedDay(to, ctx.timeZone);
	if (!a || !b || a.start > b.start) throw new FeeInvoiceError("period", "fees.statement.bad_period");
	const lines = await loadFeeLines(db, { start: a.start, end: b.end }, now);
	return { lines, summary: summarize(lines), overlap: await overlapping(db, from, to), periodOpen: to >= zonedToday(now, ctx.timeZone), label: periodLabel(from, to, ctx.locale) };
}

export interface IssueInput {
	from: string;
	to: string;
	notes?: string | null;
	replacesId?: number | null;
	actor: string;
}

/**
 * Issues a statement. Numbering and the overlap check run inside one D1 batch (a transaction), so two clicks or two
 * admins issuing at the same moment get distinct numbers and a period is never billed twice; numbers have no gaps
 * because the counter only moves when the statement is written.
 */
export async function issueFeeInvoice(db: Db, input: IssueInput, ctx: InvoiceCtx): Promise<FeeInvoice> {
	const now = ctx.now ?? nowIso();
	const { from, to } = input;
	const preview = await previewFeeInvoice(db, from, to, { ...ctx, now });
	if (preview.periodOpen) throw new FeeInvoiceError("open", "fees.statement.open", { to });
	if (!preview.lines.length) throw new FeeInvoiceError("empty", "fees.statement.empty");
	if (preview.overlap.length) throw new FeeInvoiceError("overlap", "fees.statement.overlap", { numbers: preview.overlap.map((o) => o.number).join(", ") });
	const [operator, billing] = await Promise.all([operatorIdentity(db), billingSettings(db)]);
	const letterhead: Letterhead = { operator, brandName: billing.brandName || ctx.storeName, brandAddress: billing.brandAddress, dueDays: billing.dueDays };
	const ym = from.slice(0, 7).replace("-", "");
	const counter = `fee_invoice:${ym}`;
	const issueKey = crypto.randomUUID();
	const free = "NOT EXISTS (SELECT 1 FROM niaga_fee_invoices WHERE status != 'void' AND period_from <= ? AND period_to >= ?)";
	const notes = (input.notes ?? billing.notes ?? "").trim() || null;
	try {
		await db.batch([
			stmt(db, `INSERT INTO niaga_counters (key, value) SELECT ?, 1 WHERE ${free} ON CONFLICT(key) DO UPDATE SET value = value + 1`, counter, to, from),
			stmt(
				db,
				`INSERT INTO niaga_fee_invoices (number, issue_key, period_from, period_to, status, settlement_mode, currency, summary, lines, letterhead, notes, replaces_id,
					issued_by, issued_at, updated_at)
				 SELECT printf('%s-%s-%02d', ?, ?, (SELECT value FROM niaga_counters WHERE key = ?)), ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${free}`,
				ctx.prefix,
				ym,
				counter,
				issueKey,
				from,
				to,
				billing.settlementMode,
				ctx.currency,
				JSON.stringify(preview.summary),
				JSON.stringify(preview.lines),
				JSON.stringify(letterhead),
				notes,
				input.replacesId ?? null,
				input.actor,
				now,
				now,
				to,
				from,
			),
		]);
	} catch (err) {
		if (isConstraint(err, "UNIQUE")) throw new FeeInvoiceError("overlap", "fees.statement.number_clash");
		throw err;
	}
	const row = await first<Row>(db, "SELECT * FROM niaga_fee_invoices WHERE issue_key = ?", issueKey);
	if (!row) {
		const other = await overlapping(db, from, to);
		throw new FeeInvoiceError("overlap", "fees.statement.overlap", { numbers: other.map((o) => o.number).join(", ") || "-" });
	}
	const inv = parse(row);
	await audit(db, input.actor, "fee_invoice.issue", "fee_invoice", inv.id, { number: inv.number, period: [from, to], lines: inv.lines.length, feeBilled: inv.summary.feeBilled, net: inv.summary.net, replaces: input.replacesId ?? null }, now);
	return inv;
}

/** draft -> sent -> paid, or void (keeps its number, needs a reason). The triggers enforce the same rule. */
export async function setFeeInvoiceStatus(db: Db, id: number, status: FeeInvoiceStatus, actor: string, opts: { reason?: string; now?: string } = {}) {
	const now = opts.now ?? nowIso();
	const inv = await getFeeInvoice(db, id);
	if (!inv) throw new FeeInvoiceError("missing", "fees.statement.missing");
	if (inv.status === status) return inv;
	const allowed: Record<FeeInvoiceStatus, FeeInvoiceStatus[]> = { draft: ["sent", "paid", "void"], sent: ["paid", "void"], paid: ["void"], void: [] };
	if (!allowed[inv.status].includes(status)) throw new FeeInvoiceError("status", "fees.statement.bad_status", { from: inv.status, to: status });
	const reason = (opts.reason ?? "").trim();
	if (status === "void" && reason.length < 5) throw new FeeInvoiceError("reason", "fees.statement.void_reason");
	try {
		if (status === "void") {
			await stmt(db, "UPDATE niaga_fee_invoices SET status = 'void', void_reason = ?, voided_at = ?, voided_by = ?, updated_at = ? WHERE id = ? AND status = ?", reason, now, actor, now, id, inv.status).run();
		} else {
			await stmt(
				db,
				`UPDATE niaga_fee_invoices SET status = ?, sent_at = CASE WHEN ? = 'sent' THEN COALESCE(sent_at, ?) ELSE sent_at END,
					paid_at = CASE WHEN ? = 'paid' THEN ? ELSE paid_at END, updated_at = ? WHERE id = ? AND status = ?`,
				status,
				status,
				now,
				status,
				now,
				now,
				id,
				inv.status,
			).run();
		}
	} catch (err) {
		if (isConstraint(err, "fee invoice")) throw new FeeInvoiceError("status", "fees.statement.bad_status", { from: inv.status, to: status });
		throw err;
	}
	const after = (await getFeeInvoice(db, id))!;
	if (after.status !== status) throw new FeeInvoiceError("status", "fees.statement.changed_meanwhile");
	await audit(db, actor, `fee_invoice.${status}`, "fee_invoice", id, { number: inv.number, from: inv.status, reason: reason || undefined }, now);
	return after;
}

export const invoiceCsv = (inv: FeeInvoice, ctx: { locale: string; timeZone: string }) => linesCsv(inv.lines, ctx);

export const invoiceFileName = (inv: Pick<FeeInvoice, "number">, ext: "pdf" | "csv", locale: string) => `${t(locale, "fees.file_prefix")}-${inv.number}.${ext}`;

/** Due date (calendar day in the store zone) = issue day + due days. */
export const dueDate = (inv: Pick<FeeInvoice, "issuedAt" | "letterhead">, timeZone: string) => addDays(zonedYmd(inv.issuedAt, timeZone), Math.max(0, inv.letterhead.dueDays));
