/** The slice of `cloudflare:workers` core uses (provided by workerd at runtime; typed here to keep DOM lib types). */
declare module "cloudflare:workers" {
	export const env: Record<string, unknown>;
	export function waitUntil(promise: Promise<unknown>): void;
}
