/**
 * The fee statement as a real PDF, generated in the Worker with pdf-lib. Page 1 is the statement: letterhead from the
 * operator identity (placeholders until it is filled in, never invented), addressed to the brand, the fee billed and
 * the net owed to the brand, how it is settled, notes. Then the per-transaction appendix. Dates follow the store time
 * zone, words the locale. Ported from FaRaQueen lib/fee-pdf.ts with the standard Helvetica fonts (no embedded font
 * files, so the package stays small); text outside WinAnsi is replaced.
 */
import { degrees, PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";
import { dayLabel, formatMoney, t, type MessageKey } from "../i18n.js";
import { zonedYmd } from "../time.js";
import { dueDate, type FeeInvoice } from "./invoices.js";
import { periodLabel } from "./store.js";

const INK = rgb(0.078, 0.078, 0.078);
const MUTED = rgb(0.42, 0.42, 0.42);
const LINE = rgb(0.83, 0.83, 0.82);
const SOFT = rgb(0.96, 0.96, 0.953);
const RED = rgb(0.69, 0, 0.125);

const A4: [number, number] = [595.28, 841.89];
const M = 40;

/** Characters Helvetica (WinAnsi) can draw; anything else becomes "?". */
const safe = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF\u{2022}\u{2013}\u{2014}\u{2018}\u{2019}\u{201C}\u{201D}\u{20AC}\u{2026}]/gu, "?");

function fit(font: PDFFont, text: string, size: number, width: number) {
	const s = safe(text);
	if (font.widthOfTextAtSize(s, size) <= width) return s;
	let x = s;
	while (x.length > 1 && font.widthOfTextAtSize(`${x}...`, size) > width) x = x.slice(0, -1);
	return `${x}...`;
}

function wrap(font: PDFFont, text: string, size: number, width: number): string[] {
	const out: string[] = [];
	for (const para of safe(text).split(/\r?\n/)) {
		let line = "";
		for (const word of para.split(/\s+/).filter(Boolean)) {
			const next = line ? `${line} ${word}` : word;
			if (font.widthOfTextAtSize(next, size) <= width || !line) line = next;
			else {
				out.push(line);
				line = word;
			}
		}
		out.push(line);
	}
	return out;
}

const right = (page: PDFPage, font: PDFFont, text: string, xRight: number, y: number, size: number, color = INK) => {
	const s = safe(text);
	page.drawText(s, { x: xRight - font.widthOfTextAtSize(s, size), y, size, font, color });
};

export async function renderFeeInvoicePdf(inv: FeeInvoice, opts: { locale: string; timeZone: string; replacesNumber?: string | null; generatedAt?: string }): Promise<Uint8Array> {
	const { locale, timeZone } = opts;
	const L = (key: MessageKey, params?: Record<string, string | number>) => t(locale, key, params);
	const money = (n: number) => formatMoney(n, inv.currency, locale);
	const day = (iso: string) => dayLabel(zonedYmd(iso, timeZone), locale);
	const doc = await PDFDocument.create();
	const regular = await doc.embedFont(StandardFonts.Helvetica);
	const bold = await doc.embedFont(StandardFonts.HelveticaBold);
	const op = inv.letterhead.operator;
	const s = inv.summary;
	const placeholder = (v: string, key: MessageKey) => (v.trim() ? v.trim() : `[${L(key)}]`);
	doc.setTitle(safe(`${L("fees.pdf.title")} ${inv.number}`));
	doc.setSubject(safe(periodLabel(inv.periodFrom, inv.periodTo, locale)));
	doc.setAuthor(safe(op.name.trim() || inv.letterhead.brandName));
	doc.setCreator("emdash-niaga-commerce");
	doc.setCreationDate(new Date(inv.issuedAt));
	const W = A4[0] - 2 * M;
	const voidStamp = (page: PDFPage) => page.drawText("VOID", { x: 150, y: 300, size: 140, font: bold, color: RED, opacity: 0.12, rotate: degrees(35) });

	/* ---------- Page 1: the statement ---------- */
	const p = doc.addPage(A4);
	let y = A4[1] - M;
	p.drawText(fit(bold, placeholder(op.name, "fees.pdf.missing.name"), 13, 300), { x: M, y: y - 12, size: 13, font: bold, color: INK });
	let ly = y - 27;
	for (const line of [
		...wrap(regular, placeholder(op.address, "fees.pdf.missing.address"), 8.5, 280).slice(0, 3),
		[op.email.trim(), op.phone.trim()].filter(Boolean).join(" · ") || `[${L("fees.pdf.missing.contact")}]`,
		`${L("fees.pdf.tax_id")}: ${placeholder(op.taxId, "fees.pdf.missing.tax_id")}`,
	]) {
		p.drawText(safe(line), { x: M, y: ly, size: 8.5, font: regular, color: MUTED });
		ly -= 11.5;
	}
	right(p, bold, L("fees.pdf.title").toUpperCase(), A4[0] - M, y - 14, 17);
	right(p, bold, inv.number, A4[0] - M, y - 30, 10.5);
	right(p, regular, `${L("fees.pdf.status")}: ${L(`fees.statement.status.${inv.status}` as MessageKey)}`, A4[0] - M, y - 43, 8.5, inv.status === "void" ? RED : MUTED);
	right(p, regular, `${L("fees.pdf.issued")} ${day(inv.issuedAt)}`, A4[0] - M, y - 55, 8.5, MUTED);
	right(p, regular, `${L("fees.pdf.due")} ${dayLabel(dueDate(inv, timeZone), locale)}`, A4[0] - M, y - 67, 8.5, MUTED);
	if (opts.replacesNumber) right(p, regular, L("fees.pdf.replaces", { number: opts.replacesNumber }), A4[0] - M, y - 79, 8.5, MUTED);
	y = Math.min(ly, y - (opts.replacesNumber ? 88 : 76)) - 8;
	p.drawLine({ start: { x: M, y }, end: { x: A4[0] - M, y }, thickness: 0.8, color: INK });
	y -= 20;

	p.drawText(safe(L("fees.pdf.to")), { x: M, y, size: 8, font: bold, color: MUTED });
	p.drawText(safe(L("fees.pdf.period")), { x: M + W / 2, y, size: 8, font: bold, color: MUTED });
	y -= 13;
	p.drawText(fit(bold, inv.letterhead.brandName, 11, W / 2 - 10), { x: M, y, size: 11, font: bold, color: INK });
	p.drawText(fit(bold, periodLabel(inv.periodFrom, inv.periodTo, locale), 11, W / 2), { x: M + W / 2, y, size: 11, font: bold, color: INK });
	y -= 12;
	for (const line of wrap(regular, inv.letterhead.brandAddress || "", 8.5, W / 2 - 10).slice(0, 3)) {
		p.drawText(line, { x: M, y, size: 8.5, font: regular, color: MUTED });
		y -= 11;
	}
	p.drawText(safe(L("fees.pdf.counts", { orders: s.orders, refunds: s.refunds })), { x: M + W / 2, y: y + 11, size: 8.5, font: regular, color: MUTED });
	y -= 16;

	// Summary table.
	const rows: [string, number, boolean?][] = [
		[L("fees.pdf.row.collected"), s.collected],
		[L("fees.pdf.row.product_value"), s.productValue],
		[L("fees.pdf.row.discount"), -s.discount],
		[L("fees.pdf.row.fee_base"), s.feeBase],
		[L("fees.pdf.row.gateway", { actual: s.gatewayActualCount, estimate: s.gatewayEstimateCount }), s.gatewayBilled],
		[L("fees.pdf.row.operator_fee"), s.operatorFee],
		[L("fees.pdf.row.vat"), s.vat],
		[L("fees.pdf.row.fee_billed"), s.feeBilled, true],
		[L("fees.pdf.row.shipping_cost", { unknown: s.shippingUnknown }), s.shippingCost],
		[L("fees.pdf.row.net"), s.net, true],
	];
	for (const [label, value, strong] of rows) {
		if (strong) p.drawRectangle({ x: M, y: y - 5, width: W, height: 18, color: SOFT });
		p.drawText(fit(strong ? bold : regular, label, 9.5, W - 140), { x: M + 8, y, size: 9.5, font: strong ? bold : regular, color: INK });
		right(p, strong ? bold : regular, money(value), A4[0] - M - 8, y, 9.5);
		y -= 20;
		p.drawLine({ start: { x: M, y: y + 6 }, end: { x: A4[0] - M, y: y + 6 }, thickness: 0.4, color: LINE });
	}
	y -= 10;
	p.drawText(safe(L("fees.pdf.settlement")), { x: M, y, size: 8, font: bold, color: MUTED });
	y -= 13;
	const transfer = inv.settlementMode === "deduct" ? s.transferToBrand.deduct : s.transferToBrand.separate;
	for (const line of wrap(regular, L(`fees.pdf.settlement.${inv.settlementMode}` as MessageKey, { transfer: money(transfer), fee: money(s.feeBilled) }), 9.5, W)) {
		p.drawText(line, { x: M, y, size: 9.5, font: regular, color: INK });
		y -= 13;
	}
	if (op.bankName || op.bankAccount) {
		p.drawText(fit(regular, L("fees.pdf.bank", { bank: op.bankName, account: op.bankAccount, holder: op.bankHolder }), 9, W), { x: M, y, size: 9, font: regular, color: MUTED });
		y -= 13;
	}
	if (inv.notes) {
		y -= 6;
		p.drawText(safe(L("fees.pdf.notes")), { x: M, y, size: 8, font: bold, color: MUTED });
		y -= 13;
		for (const line of wrap(regular, inv.notes, 9, W).slice(0, 8)) {
			p.drawText(line, { x: M, y, size: 9, font: regular, color: INK });
			y -= 12;
		}
	}
	if (inv.status === "void") {
		y -= 8;
		p.drawText(fit(bold, L("fees.pdf.voided", { reason: inv.voidReason ?? "" }), 9, W), { x: M, y, size: 9, font: bold, color: RED });
		voidStamp(p);
	}
	p.drawText(safe(L("fees.pdf.footer", { generated: day(opts.generatedAt ?? inv.issuedAt), zone: timeZone })), { x: M, y: M - 10, size: 7, font: regular, color: MUTED });

	/* ---------- Appendix: one row per line ---------- */
	const cols: { key: string; w: number; align: "l" | "r" }[] = [
		{ key: "date", w: 58, align: "l" },
		{ key: "code", w: 92, align: "l" },
		{ key: "method", w: 48, align: "l" },
		{ key: "collected", w: 64, align: "r" },
		{ key: "fee_base", w: 64, align: "r" },
		{ key: "gateway", w: 56, align: "r" },
		{ key: "operator", w: 56, align: "r" },
		{ key: "net", w: 77, align: "r" },
	];
	let page = doc.addPage(A4);
	let py = A4[1] - M;
	const header = () => {
		page.drawText(safe(`${L("fees.pdf.appendix")} ${inv.number}`), { x: M, y: py - 10, size: 11, font: bold, color: INK });
		py -= 30;
		let x = M;
		for (const c of cols) {
			const label = L(`fees.pdf.col.${c.key}` as MessageKey);
			if (c.align === "r") right(page, bold, label, x + c.w - 4, py, 7.5, MUTED);
			else page.drawText(safe(label), { x, y: py, size: 7.5, font: bold, color: MUTED });
			x += c.w;
		}
		py -= 6;
		page.drawLine({ start: { x: M, y: py }, end: { x: A4[0] - M, y: py }, thickness: 0.6, color: INK });
		py -= 12;
		if (inv.status === "void") voidStamp(page);
	};
	header();
	for (const l of inv.lines) {
		if (py < M + 20) {
			page = doc.addPage(A4);
			py = A4[1] - M;
			header();
		}
		const cells = [
			dayLabel(zonedYmd(l.at, timeZone), locale, true),
			l.kind === "refund" ? `${l.code} (refund)` : l.code,
			L(`fees.method.${l.method}` as MessageKey),
			money(l.collected),
			money(l.feeBase),
			`${money(l.gatewayFee)}${l.kind === "sale" && !l.gatewayActual ? "*" : ""}`,
			money(l.operatorFee + l.vat),
			money(l.net),
		];
		let x = M;
		cells.forEach((cell, i) => {
			const c = cols[i]!;
			if (c.align === "r") right(page, regular, fit(regular, cell, 7.5, c.w - 6), x + c.w - 4, py, 7.5);
			else page.drawText(fit(regular, cell, 7.5, c.w - 6), { x, y: py, size: 7.5, font: regular, color: INK });
			x += c.w;
		});
		py -= 13;
	}
	page.drawText(safe(L("fees.pdf.estimate_note")), { x: M, y: Math.max(M - 10, py - 10), size: 7, font: regular, color: MUTED });
	return doc.save();
}
