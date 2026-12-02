import { CONTRACT_VERSION, isProviderError } from "../common.js";
import type { ProviderError, ProviderErrorCode, ProviderInfo, ProviderRuntime } from "../common.js";
import { isCompatible } from "../registry.js";

/**
 * The two functions of a test runner the suites need. Pass Vitest's (or Jest's, or node:test's) own, so the suites
 * register into the caller's runner and this package never imports a test framework.
 */
export interface TestApi {
	describe(name: string, fn: () => void): void;
	it(name: string, fn: () => Promise<void> | void): void;
}

export class ConformanceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConformanceError";
	}
}

export function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new ConformanceError(message);
}

export const isInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);

export function isHttpUrl(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		const u = new URL(value);
		return u.protocol === "https:" || u.protocol === "http:";
	} catch {
		return false;
	}
}

export function isIsoDate(value: unknown): boolean {
	return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/** Runs `fn` and returns what it threw, failing when it did not throw. */
export async function rejection(fn: () => Promise<unknown>, what: string): Promise<unknown> {
	try {
		await fn();
	} catch (err) {
		return err;
	}
	throw new ConformanceError(`${what} should have rejected`);
}

export function checkProviderError(err: unknown, codes: ProviderErrorCode[], what: string): asserts err is ProviderError {
	check(isProviderError(err), `${what} must reject with a ProviderError, got ${String(err)}`);
	check(codes.includes(err.code), `${what} must reject with code ${codes.join(" or ")}, got ${err.code}`);
}

/** Identity checks every provider kind shares. */
export function checkIdentity(p: ProviderInfo): void {
	check(/^[a-z0-9][a-z0-9-]*$/.test(p.id), `id "${p.id}" must be lower-case kebab case`);
	check(typeof p.label === "string" && p.label.trim().length > 0, "label must not be empty");
	check(isCompatible(p.contract), `contract range "${p.contract}" is not compatible with contract ${CONTRACT_VERSION}`);
	check(Array.isArray(p.countries) && p.countries.length > 0, "countries must list at least one country");
	for (const c of p.countries) check(/^[A-Z]{2}$/.test(c), `country "${c}" must be ISO 3166-1 alpha-2, upper case`);
	const names = new Set<string>();
	for (const f of p.credentialFields) {
		check(/^[A-Za-z][A-Za-z0-9_]*$/.test(f.name), `credential field "${f.name}" must be an identifier`);
		check(!names.has(f.name), `credential field "${f.name}" is declared twice`);
		names.add(f.name);
		check(typeof f.label?.key === "string" && f.label.key.length > 0, `credential field "${f.name}" needs a label message key`);
		if (f.env !== undefined) check(/^[A-Z][A-Z0-9_]*$/.test(f.env), `credential field "${f.name}" env "${f.env}" must be UPPER_SNAKE_CASE`);
	}
	check(typeof p.checkConnection === "function", "checkConnection must be a function");
}

export function checkLowerCaseHeaders(headers: readonly string[]): void {
	for (const h of headers) check(h === h.toLowerCase() && h.length > 0, `webhook header "${h}" must be lower case`);
}

/** No credential value may appear in anything the provider logged or put in an error. */
export function checkNoSecretLeak(rt: ProviderRuntime & { logs?: unknown[] }, errors: unknown[], what: string): void {
	const secrets = Object.values(rt.credentials).filter((v) => typeof v === "string" && v.length >= 6);
	const haystacks: string[] = [];
	if (Array.isArray(rt.logs)) haystacks.push(JSON.stringify(rt.logs));
	for (const e of errors) {
		if (e instanceof Error) haystacks.push(e.message, e.stack ?? "");
		try {
			haystacks.push(JSON.stringify(e && typeof e === "object" ? { ...e } : e));
		} catch {
			haystacks.push(String(e));
		}
	}
	for (const s of secrets) {
		for (const h of haystacks) check(!h.includes(s), `${what}: a credential value appears in logs or error output`);
	}
}
