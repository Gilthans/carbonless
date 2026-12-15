/**
 * The chapters guide (CAR-34, spec "The guide"): crb's instructions for
 * splitting a PR with its own chapters tools, as the glossary's are. Not a
 * skill: crb stores, expands and runs none. The default ships beside this
 * module (`guide.md`, copied into `dist` by scripts/build-assets.mjs); the
 * reviewer's own replaces it from one path only, `chapters-guide.md` in
 * crb's config folder.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { configDir } from "../paths.js";

export const GUIDE_FILE = "chapters-guide.md";
export const GUIDE_MAX_BYTES = 64 * 1024;

let defaultGuide: Promise<string> | null = null;

/** crb's default guide, read once per process from beside this module. */
function readDefault(): Promise<string> {
	defaultGuide ??= readFile(new URL("./guide.md", import.meta.url), "utf8");
	return defaultGuide;
}

/**
 * The reviewer's own guide, or why it can't be used. Its note names the
 * file only: never the folder's path, never the system's error text.
 */
async function readOwn(): Promise<{ guide: string } | { note: string }> {
	let bytes: Buffer;
	try {
		bytes = await readFile(join(configDir(), GUIDE_FILE));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { note: "" };
		return { note: `${GUIDE_FILE} couldn't be read` };
	}
	if (bytes.length > GUIDE_MAX_BYTES) {
		return { note: `${GUIDE_FILE} is over 64 KiB` };
	}
	let guide: string;
	try {
		guide = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return { note: `${GUIDE_FILE} is not UTF-8 text` };
	}
	if (guide.trim() === "") return { note: `${GUIDE_FILE} is empty` };
	return { guide };
}

/** The reviewer's own guide when `<configDir>/chapters-guide.md` holds one, else crb's default; `note` says why an own file wasn't used. */
export async function chaptersGuide(): Promise<{
	guide: string;
	source: "default" | "own";
	note?: string;
}> {
	// Read on every call: an edit to the file applies at once.
	const own = await readOwn();
	if ("guide" in own) return { guide: own.guide, source: "own" };
	const guide = await readDefault();
	return own.note
		? { guide, source: "default", note: own.note }
		: { guide, source: "default" };
}
