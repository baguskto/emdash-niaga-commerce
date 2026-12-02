/**
 * Fee math for the store operator, pure so the tests drive the same code as the reports. Ported from FaRaQueen
 * lib/fees.ts (rules in its docs/SUPERADMIN-FEE.md):
 *
 * - Operator fee: a percentage of the product value the buyer actually paid (subtotal minus voucher discount).
 *   Shipping is pass-through and never in the base.
 * - Gateway fee: the fee the gateway actually charged when known (payments.fee), otherwise an estimate from the
 *   per-method table, always flagged as an estimate. Charged on the whole amount paid.
 * - Every amount is rounded per order to whole minor units, half away from zero; totals are sums of rounded lines.
 * - A refund is its own negative line in the period it happened; the sale line in its own period never changes.
 */
import type { PaymentMethodFamily } from "emdash-niaga-commerce-contracts";

export const GATEWAY_METHODS = ["qris", "va", "ewallet", "card", "other"] as const;
export type GatewayMethod = (typeof GATEWAY_METHODS)[number];

export interface GatewayRule {
	pct: number;
	flat: number;
}
export type GatewayTable = Record<GatewayMethod, GatewayRule>;

/** One row of niaga_fee_rates, parsed. */
export interface FeeRates {
	id: number;
	effectiveFrom: string;
	operatorPct: number;
	vatEnabled: boolean;
	vatPct: number;
	gatewayBearer: "brand" | "operator";
	gateway: GatewayTable;
	note: string | null;
	createdBy: string;
	createdAt: string;
}

/** The rates one order was charged under (niaga_order_fees). */
export interface FeeSnapshot {
	operatorPct: number;
	vatPct: number;
	gatewayBearer: "brand" | "operator";
	gatewayMethod: GatewayMethod;
	gatewayPct: number;
	gatewayFlat: number;
}

const FAMILY: Partial<Record<PaymentMethodFamily, GatewayMethod>> = {
	qris: "qris",
	virtual_account: "va",
	bank_transfer: "va",
	ewallet: "ewallet",
	card: "card",
};

/**
 * Gateways report the method as free text ("QRIS", "qris", "VA_BCA", "OVO"...); fees are set per family. A contracts
 * family, when the provider gave one, wins.
 */
export function gatewayMethod(method: string | null | undefined, family?: string | null): GatewayMethod {
	if (family && FAMILY[family as PaymentMethodFamily]) return FAMILY[family as PaymentMethodFamily]!;
	const m = String(method ?? "").toLowerCase();
	if (!m) return "other";
	if (m.includes("qris") || m === "qr") return "qris";
	if (/(^|[^a-z])va([^a-z]|$)|virtual|bank|transfer|bca|bni|bri|mandiri|permata|cimb|bsi|bjb|danamon|sahabat/.test(m)) return "va";
	if (/ovo|dana|shopee|linkaja|gopay|wallet|jenius|astrapay/.test(m)) return "ewallet";
	if (/card|credit|kartu|visa|master|jcb|amex/.test(m)) return "card";
	return "other";
}

/** Percent with at most two decimals, as integer hundredths of a percent, so 2.2 % of a price is exact integer math. */
const basisPoints = (pct: number) => Math.round(pct * 100);

/** n / d rounded half away from zero, for integer n and positive integer d. */
function divRound(n: number, d: number): number {
	const q = Math.floor((Math.abs(n) * 2 + d) / (2 * d));
	return n < 0 ? -q : q;
}

/** amount x pct %, rounded to whole minor units half up. */
export const pctOf = (amount: number, pct: number) => divRound(Math.round(amount) * basisPoints(pct), 10_000);

export const snapshotFrom = (rates: Pick<FeeRates, "operatorPct" | "vatEnabled" | "vatPct" | "gatewayBearer" | "gateway">, method: string | null | undefined, family?: string | null): FeeSnapshot => {
	const m = gatewayMethod(method, family);
	const rule = rates.gateway[m] ?? rates.gateway.other ?? { pct: 0, flat: 0 };
	return {
		operatorPct: rates.operatorPct,
		vatPct: rates.vatEnabled ? rates.vatPct : 0,
		gatewayBearer: rates.gatewayBearer,
		gatewayMethod: m,
		gatewayPct: rule.pct,
		gatewayFlat: Math.round(rule.flat),
	};
};

/** Estimated gateway fee for an amount paid with a method family. */
export const estimateGatewayFee = (amountPaid: number, s: Pick<FeeSnapshot, "gatewayPct" | "gatewayFlat">) => (amountPaid > 0 ? pctOf(amountPaid, s.gatewayPct) + s.gatewayFlat : 0);

export interface SaleInput {
	orderId: number;
	code: string;
	paidAt: string;
	method: string | null;
	methodFamily?: string | null;
	paymentStatus: string;
	customerName: string;
	customerPhone: string;
	customerEmail: string | null;
	subtotal: number;
	discount: number;
	shippingFee: number;
	shippingDiscount: number;
	total: number;
	/** payments.fee, the fee the gateway actually charged; null while unknown. */
	gatewayActual: number | null;
	/** Sum of carrier prices for the order's outbound and resend shipments; null while no courier was booked. */
	shippingCost: number | null;
}

export type LineStatus = "paid" | "partially_refunded" | "refunded" | "adjustment";

export interface FeeLine {
	kind: "sale" | "refund";
	/** Stable key: "sale:<order id>" or "refund:<return id>". */
	key: string;
	orderId: number;
	code: string;
	/** paid_at for a sale, the refund date for a refund (UTC). */
	at: string;
	method: GatewayMethod;
	methodRaw: string | null;
	status: LineStatus;
	buyer: { name: string; phone: string; email: string | null };
	productValue: number;
	discount: number;
	feeBase: number;
	shippingCollected: number;
	collected: number;
	gatewayFee: number;
	gatewayActual: boolean;
	gatewayEstimate: number;
	/** Gateway fee the brand pays (0 when the operator bears it). */
	gatewayBilled: number;
	operatorFee: number;
	vat: number;
	feeBilled: number;
	shippingCost: number;
	shippingCostKnown: boolean;
	net: number;
	rates: FeeSnapshot;
}

const SALE_STATUS: Record<string, LineStatus> = { paid: "paid", partially_refunded: "partially_refunded", refunded: "refunded" };

export function saleLine(o: SaleInput, s: FeeSnapshot): FeeLine {
	const feeBase = Math.max(0, o.subtotal - o.discount);
	const shippingCollected = Math.max(0, o.shippingFee - o.shippingDiscount);
	const gatewayEstimate = estimateGatewayFee(o.total, s);
	const gatewayActual = o.gatewayActual != null && Number.isFinite(o.gatewayActual);
	const gatewayFee = gatewayActual ? Math.round(o.gatewayActual!) : gatewayEstimate;
	const gatewayBilled = s.gatewayBearer === "brand" ? gatewayFee : 0;
	const operatorFee = pctOf(feeBase, s.operatorPct);
	const vat = pctOf(operatorFee, s.vatPct);
	const feeBilled = operatorFee + vat + gatewayBilled;
	const shippingCost = Math.round(o.shippingCost ?? 0);
	return {
		kind: "sale",
		key: `sale:${o.orderId}`,
		orderId: o.orderId,
		code: o.code,
		at: o.paidAt,
		method: s.gatewayMethod,
		methodRaw: o.method,
		status: SALE_STATUS[o.paymentStatus] ?? "paid",
		buyer: { name: o.customerName, phone: o.customerPhone, email: o.customerEmail },
		productValue: o.subtotal,
		discount: o.discount,
		feeBase,
		shippingCollected,
		collected: o.total,
		gatewayFee,
		gatewayActual,
		gatewayEstimate,
		gatewayBilled,
		operatorFee,
		vat,
		feeBilled,
		shippingCost,
		shippingCostKnown: o.shippingCost != null,
		net: o.total - feeBilled - shippingCost,
		rates: s,
	};
}

export interface RefundInput {
	returnId: number;
	refundedAt: string;
	amount: number;
	/** Fee base already given back by earlier refunds of the same order. */
	baseAlreadyRefunded: number;
	sale: Pick<SaleInput, "orderId" | "code" | "method" | "customerName" | "customerPhone" | "customerEmail" | "subtotal" | "discount">;
}

/**
 * A refund paid back to the buyer, as a negative line in the period it happened. It gives back product value first (up
 * to what is left of the order's fee base), the rest is shipping. The operator fee and its VAT on that product value
 * are returned at the order's own rates. Gateways keep their fee on a refunded payment, so the gateway fee is not
 * reversed and no shipping cost moves.
 */
export function refundLine(r: RefundInput, s: FeeSnapshot): FeeLine {
	const amount = Math.max(0, Math.round(r.amount));
	const baseLeft = Math.max(0, r.sale.subtotal - r.sale.discount - r.baseAlreadyRefunded);
	const base = Math.min(amount, baseLeft);
	const operatorFee = -pctOf(base, s.operatorPct);
	const vat = -pctOf(-operatorFee, s.vatPct);
	const feeBilled = operatorFee + vat;
	return {
		kind: "refund",
		key: `refund:${r.returnId}`,
		orderId: r.sale.orderId,
		code: r.sale.code,
		at: r.refundedAt,
		method: s.gatewayMethod,
		methodRaw: r.sale.method,
		status: "adjustment",
		buyer: { name: r.sale.customerName, phone: r.sale.customerPhone, email: r.sale.customerEmail },
		productValue: -base,
		discount: 0,
		feeBase: -base,
		shippingCollected: -(amount - base),
		collected: -amount,
		gatewayFee: 0,
		gatewayActual: true,
		gatewayEstimate: 0,
		gatewayBilled: 0,
		operatorFee,
		vat,
		feeBilled,
		shippingCost: 0,
		shippingCostKnown: true,
		net: -amount - feeBilled,
		rates: s,
	};
}

export interface FeeSummary {
	orders: number;
	refunds: number;
	productValue: number;
	discount: number;
	feeBase: number;
	shippingCollected: number;
	shippingCost: number;
	shippingGap: number;
	shippingUnknown: number;
	collected: number;
	refunded: number;
	gatewayFee: number;
	gatewayActual: number;
	gatewayEstimate: number;
	gatewayActualCount: number;
	gatewayEstimateCount: number;
	gatewayBilled: number;
	operatorFee: number;
	vat: number;
	feeBilled: number;
	net: number;
	averageOrder: number;
	/** "deduct": the operator keeps the fee and transfers the net; "separate": transfers net + fee and bills the fee. */
	transferToBrand: { deduct: number; separate: number };
}

/** Totals are plain sums of the rounded lines, never recomputed from summed bases. */
export function summarize(lines: FeeLine[]): FeeSummary {
	const sum = (f: (l: FeeLine) => number, only?: (l: FeeLine) => boolean) => lines.reduce((t, l) => (only && !only(l) ? t : t + f(l)), 0);
	const sales = lines.filter((l) => l.kind === "sale");
	const isSale = (l: FeeLine) => l.kind === "sale";
	const net = sum((l) => l.net);
	const feeBilled = sum((l) => l.feeBilled);
	const salesCollected = sum((l) => l.collected, isSale);
	return {
		orders: sales.length,
		refunds: lines.length - sales.length,
		productValue: sum((l) => l.productValue, isSale),
		discount: sum((l) => l.discount, isSale),
		feeBase: sum((l) => l.feeBase),
		shippingCollected: sum((l) => l.shippingCollected, isSale),
		shippingCost: sum((l) => l.shippingCost),
		shippingGap: sum((l) => l.shippingCollected, isSale) - sum((l) => l.shippingCost),
		shippingUnknown: sales.filter((l) => !l.shippingCostKnown).length,
		collected: sum((l) => l.collected),
		refunded: -sum((l) => l.collected, (l) => l.kind === "refund"),
		gatewayFee: sum((l) => l.gatewayFee),
		gatewayActual: sum((l) => l.gatewayFee, (l) => isSale(l) && l.gatewayActual),
		gatewayEstimate: sum((l) => l.gatewayFee, (l) => isSale(l) && !l.gatewayActual),
		gatewayActualCount: sales.filter((l) => l.gatewayActual).length,
		gatewayEstimateCount: sales.filter((l) => !l.gatewayActual).length,
		gatewayBilled: sum((l) => l.gatewayBilled),
		operatorFee: sum((l) => l.operatorFee),
		vat: sum((l) => l.vat),
		feeBilled,
		net,
		averageOrder: sales.length ? Math.round(salesCollected / sales.length) : 0,
		transferToBrand: { deduct: net, separate: net + feeBilled },
	};
}
