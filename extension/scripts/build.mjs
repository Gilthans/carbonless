#!/usr/bin/env node
// pnpm build:extension [--mode test]: vite build, the bundled fonts'
// licences (licenses/), then the manifest, icons, dist-store/ and the store
// zip (scripts/manifest.mjs). `--mode test` builds dist-test/ for the e2e
// project.
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import {
	checkOutputs,
	FONT_LICENCES,
	testBuildProblems,
	writeOutputs,
} from "./manifest.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const i = args.indexOf("--mode");
const mode = i >= 0 ? (args[i + 1] ?? "production") : "production";

await build({
	configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
	mode,
	logLevel: "warn",
});
// The fonts are OFL-1.1: each travels with its licence.
const require = createRequire(join(root, "..", "package.json"));
const out = join(root, mode === "test" ? "dist-test" : "dist");
for (const { from, to } of Object.values(FONT_LICENCES)) {
	mkdirSync(dirname(join(out, to)), { recursive: true });
	copyFileSync(require.resolve(from), join(out, to));
}
writeOutputs(root, { mode });
const problems = mode === "test" ? testBuildProblems(root) : checkOutputs(root);
for (const p of problems) console.error(`✗ ${p}`);
if (problems.length) process.exit(1);
console.log(`extension built (${mode})`);
