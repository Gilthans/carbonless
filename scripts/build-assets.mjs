#!/usr/bin/env node
// Copies the server's non-TypeScript assets into dist, beside the modules
// that read them (tsc copies no Markdown): the guides crb gives
// the reviewer's agent (each read by the guide.ts beside it). Fails when a source is
// missing, so a build never ships without it.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const ASSETS = [
	"server/chapters/guide.md",
	"server/triage/guide.md",
	"server/triage/prepareGuide.md",
];

for (const asset of ASSETS) {
	const from = new URL(`src/${asset}`, root);
	if (!existsSync(from)) {
		console.error(`build-assets: src/${asset} is missing`);
		process.exit(1);
	}
	const to = new URL(`dist/${asset}`, root);
	mkdirSync(new URL(".", to), { recursive: true });
	copyFileSync(from, to);
}
