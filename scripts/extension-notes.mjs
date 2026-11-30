#!/usr/bin/env node
// Writes dist/extension-notes.json: the Chrome extension's release notes
// (extension/release-notes/<A.B.C>.json, CAR-370), as one list, newest
// first, for Global settings' "what's new" after an extension update.
// Each file is read with crb's strict reader (parseReleaseNotesFile): a
// bad one, or one named for another version, fails the build.
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

const NAME = /^(\d+)\.(\d+)\.(\d+)\.json$/;

const key = (name) => NAME.exec(name).slice(1, 4).map(Number);
const newestFirst = (a, b) => {
	const [x, y] = [key(a), key(b)];
	return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
};

/** The notes in `dir` (a URL), newest first; throws on a bad file. */
export async function readNotesDir(dir) {
	let names = [];
	try {
		names = readdirSync(dir).filter((n) => NAME.test(n));
	} catch {
		return [];
	}
	if (names.length === 0) return [];
	// Loaded only when there are notes to check (node strips the types).
	const { parseReleaseNotesFile } = await import(
		"../src/shared/releaseNotes.ts"
	);
	return names.sort(newestFirst).map((name) => {
		const where = `extension/release-notes/${name}`;
		let value;
		try {
			value = JSON.parse(readFileSync(new URL(name, dir), "utf8"));
		} catch (error) {
			throw new Error(`${where}: not JSON (${error.message})`);
		}
		const parsed = parseReleaseNotesFile(value);
		if (!parsed.ok) throw new Error(`${where}: ${parsed.errors.join("; ")}`);
		if (`${parsed.file.version}.json` !== name) {
			throw new Error(`${where}: its version is ${parsed.file.version}`);
		}
		return parsed.file;
	});
}

const main =
	process.argv[1] &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (main) {
	const root = new URL("../", import.meta.url);
	try {
		const notes = await readNotesDir(new URL("extension/release-notes/", root));
		mkdirSync(new URL("dist/", root), { recursive: true });
		writeFileSync(
			new URL("dist/extension-notes.json", root),
			`${JSON.stringify(notes, null, "\t")}\n`,
		);
	} catch (error) {
		console.error(`extension-notes: ${error.message}`);
		process.exit(1);
	}
}
