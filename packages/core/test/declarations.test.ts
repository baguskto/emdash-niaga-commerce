/**
 * Consumers that install core from GitHub build it inside their own node_modules, where an inferred JSX type cannot be
 * named (TS2883, "cannot be named without a reference to ... react/jsx-runtime"). Every export of the admin entry
 * therefore carries an explicit type; isolatedDeclarations finds the ones that do not.
 */
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("declarations", () => {
	it("every admin export has an explicit type, so declaration builds never infer JSX types", () => {
		const parsed = ts.getParsedCommandLineOfConfigFile(`${root}tsconfig.build.json`, { isolatedDeclarations: true, noEmit: false, emitDeclarationOnly: true }, {
			...ts.sys,
			onUnRecoverableConfigFileDiagnostic: (d) => {
				throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
			},
		});
		if (!parsed) throw new Error("tsconfig.build.json did not parse");
		const admin = (f: string) => f.includes("/src/admin/");
		const program = ts.createProgram({ rootNames: parsed.fileNames.filter(admin), options: parsed.options });
		const errors = program
			.getSourceFiles()
			.filter((f) => admin(f.fileName))
			.flatMap((f) => program.getDeclarationDiagnostics(f))
			.map((d) => `${d.file?.fileName.slice(root.length)}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
		expect(errors).toEqual([]);
	}, 60_000);
});
