#!/usr/bin/env node
/**
 * niaga migrate: the deploy-step mode for the core migrations (the other mode, `auto`, runs them on the first request).
 *
 *   npx niaga migrate --print                         # SQL on stdout
 *   npx niaga migrate --database DB --local           # wrangler d1 execute DB --local --file <tmp>
 *   npx niaga migrate --database DB --remote --wrangler-config wrangler.jsonc
 *
 * Every statement is re-runnable and each migration is recorded in niaga_migrations, so running it twice is harmless.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const [command] = args;
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? args[i + 1] : undefined;
};

if (command !== "migrate") {
	console.log("usage: niaga migrate [--print] [--database <binding or name>] [--local | --remote] [--wrangler-config <file>]");
	process.exit(command ? 1 : 0);
}

const { migrationScript } = await import("../dist/server/migrate.js");
const sql = migrationScript();
if (flag("print")) {
	process.stdout.write(sql);
	process.exit(0);
}

const database = value("database") ?? "DB";
const dir = mkdtempSync(join(tmpdir(), "niaga-migrate-"));
const file = join(dir, "niaga-migrations.sql");
writeFileSync(file, sql);
const wranglerArgs = ["wrangler", "d1", "execute", database, "--file", file, "--yes"];
if (flag("remote")) wranglerArgs.push("--remote");
else wranglerArgs.push("--local");
const config = value("wrangler-config");
if (config) wranglerArgs.push("--config", config);
const res = spawnSync("npx", wranglerArgs, { stdio: "inherit" });
rmSync(dir, { recursive: true, force: true });
process.exit(res.status ?? 1);
