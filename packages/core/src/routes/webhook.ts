/**
 * POST /api/webhooks/<provider>: every registered payment or shipping provider gets the exact raw body and headers.
 * FaRaQueen's shared Mayar router keeps calling /api/webhooks/mayar, so the path did not move.
 */
import type { APIRoute } from "astro";
import { commerce, defer } from "../runtime/host.js";
import { rawWebhook, receiveWebhook } from "../server/webhooks.js";

export const prerender = false;

export const POST: APIRoute = async ({ params, request }) => {
	const provider = String(params.provider ?? "").toLowerCase();
	if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(provider)) return new Response("unknown provider", { status: 404 });
	const c = await commerce();
	const r = await receiveWebhook(
		{ db: c.db, settings: c.settings, payment: (id) => c.payment(id), shipping: (id) => c.shipping(id), ...(c.enqueue ? { enqueue: c.enqueue } : {}) },
		provider,
		await rawWebhook(request),
	);
	if (r.status === 200) defer(() => c.dispatch());
	return new Response(r.body, { status: r.status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
};

