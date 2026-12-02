// Writes .dev.vars with fresh random webhook tokens for the mock providers when it is missing. Never prints them.
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

const file = new URL("../.dev.vars", import.meta.url);
if (existsSync(file)) {
	console.log(".dev.vars exists, kept as is");
} else {
	const token = () => randomBytes(24).toString("hex");
	writeFileSync(file, `MOCK_PAYMENT_WEBHOOK_TOKEN=${token()}\nMOCK_SHIPPING_WEBHOOK_TOKEN=${token()}\nPUBLIC_SITE_URL=http://localhost:4410\n`, { mode: 0o600 });
	console.log("wrote .dev.vars with new mock webhook tokens");
}
