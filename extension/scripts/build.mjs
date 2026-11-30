#!/usr/bin/env node
// pnpm build:extension [--mode test]: vite build, then the manifest, icons,
// dist-store/ and the store zip (scripts/manifest.mjs). `--mode test`
// builds dist-test/ for the e2e project.
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { checkOutputs, testBuildProblems, writeOutputs } from "./manifest.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const i = args.indexOf("--mode");
const mode = i >= 0 ? (args[i + 1] ?? "production") : "production";

await build({
	configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
	mode,
	logLevel: "warn",
});
writeOutputs(root, { mode });
const problems = mode === "test" ? testBuildProblems(root) : checkOutputs(root);
for (const p of problems) console.error(`✗ ${p}`);
if (problems.length) process.exit(1);
console.log(`extension built (${mode})`);
