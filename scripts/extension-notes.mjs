#!/usr/bin/env node
// Writes dist/extension-notes.json: the Chrome extension's release notes
// (extension/release-notes/<A.B.C>.json, CAR-370), as one list, newest
// first, for Global settings' "what's new" after an extension update. The
// server reads it strictly (src/server/extension.ts drops a bad version),
// so this only gathers; a file that isn't JSON fails the build.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const dir = new URL("extension/release-notes/", root);
const VERSION = /^(\d+)\.(\d+)\.(\d+)\.json$/;

const key = (name) => VERSION.exec(name).slice(1, 4).map(Number);
const newestFirst = (a, b) => {
	const [x, y] = [key(a), key(b)];
	return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
};

let names = [];
try {
	names = readdirSync(dir).filter((n) => VERSION.test(n));
} catch {
	// No notes yet: an empty list.
}
const notes = names
	.sort(newestFirst)
	.map((n) => JSON.parse(readFileSync(new URL(n, dir), "utf8")));
mkdirSync(new URL("dist/", root), { recursive: true });
writeFileSync(
	new URL("dist/extension-notes.json", root),
	`${JSON.stringify(notes, null, "\t")}\n`,
);
