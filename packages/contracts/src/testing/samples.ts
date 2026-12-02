/**
 * Sample inputs shaped like a real FaRaQueen order (Bailey Cardi Rajut, JNE REG from BSD to Coblong, Bandung), so
 * provider tests and the conformance suites exercise realistic data without each repo inventing its own.
 */
import type { Address, ParcelItem } from "../common.js";
import type { CreateInvoiceInput } from "../payment.js";
import type { RateQuery } from "../shipping.js";

export const sampleOrigin = (over: Partial<Address> = {}): Address => ({
	name: "Gudang Niaga",
	phone: "+6281200000001",
	line1: "Jl. Pahlawan Seribu No. 1, BSD",
	district: "Serpong",
	locality: "Tangerang Selatan",
	region: "Banten",
	postalCode: "15322",
	country: "ID",
	...over,
});

export const sampleDestination = (over: Partial<Address> = {}): Address => ({
	name: "Siti Aminah",
	phone: "+6281234567890",
	email: "siti@example.com",
	line1: "Jl. Dago No. 12, RT 01/RW 02",
	subdistrict: "Dago",
	district: "Coblong",
	locality: "Bandung",
	region: "Jawa Barat",
	postalCode: "40132",
	country: "ID",
	...over,
});

export const sampleParcelItem = (over: Partial<ParcelItem> = {}): ParcelItem => ({
	sku: "BAILEY-HITAM-REG",
	name: "Bailey Cardi Rajut",
	variantLabel: "Hitam, Reguler",
	quantity: 1,
	unitValue: { amount: 36366, currency: "IDR" },
	weightGrams: 400,
	...over,
});

export const sampleRateQuery = (over: Partial<RateQuery> = {}): RateQuery => ({
	origin: sampleOrigin(),
	destination: sampleDestination(),
	items: [sampleParcelItem()],
	couriers: ["jne", "sicepat"],
	...over,
});

/** A two-line invoice (product plus shipping) for Rp48.366, the amount of FaRaQueen's first production order. */
export const sampleInvoiceInput = (over: Partial<CreateInvoiceInput> = {}): CreateInvoiceInput => ({
	orderCode: "NG-261202-TEST",
	idempotencyKey: "NG-261202-TEST:1",
	amount: { amount: 48366, currency: "IDR" },
	lines: [
		{ description: "Bailey Cardi Rajut (Hitam, Reguler)", quantity: 1, unitPrice: { amount: 36366, currency: "IDR" }, kind: "product", sku: "BAILEY-HITAM-REG" },
		{ description: "JNE REG", quantity: 1, unitPrice: { amount: 12000, currency: "IDR" }, kind: "shipping" },
	],
	customer: { name: "Siti Aminah", phone: "+6281234567890", email: "siti@example.com" },
	description: "Order NG-261202-TEST",
	expiresAt: "2026-12-02T04:00:00.000Z",
	returnUrl: "https://store.example/orders/NG-261202-TEST?t=token",
	locale: "id-ID",
	...over,
});
