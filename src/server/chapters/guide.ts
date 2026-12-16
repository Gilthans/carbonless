/**
 * The chapters guide (CAR-34, spec "The guide"): crb's instructions for
 * splitting a PR with its own chapters tools, as the glossary's are. Not a
 * skill: crb stores, expands and runs none. The default ships beside this
 * module (`guide.md`, copied into `dist` by scripts/build-assets.mjs); the
 * reviewer's own replaces it from one path only, `chapters-guide.md` in
 * crb's config folder.
 */
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { configDir } from "../paths.js";

export const GUIDE_FILE = "chapters-guide.md";
export const GUIDE_MAX_BYTES = 64 * 1024;

/**
 * A reader of crb's default guide at `url`, read once per process. A
 * failed read isn't kept: the next call reads it again (the package's
 * files replaced under a running server).
 */
export function defaultReader(url: URL): () => Promise<string> {
	let read: Promise<string> | null = null;
	return () => {
		read ??= readFile(url, "utf8").catch((error: unknown) => {
			read = null;
			throw error;
		});
		return read;
	};
}

const readDefault = defaultReader(new URL("./guide.md", import.meta.url));

/** No visible character: white space, controls, and format characters (zero-width, bidi). */
const BLANK = /^[\p{White_Space}\p{Cc}\p{Cf}]*$/u;

/**
 * At most GUIDE_MAX_BYTES + 1 bytes of the file `path` names, from its
 * handle, when it is a regular file of at most GUIDE_MAX_BYTES; "large"
 * or "unusable" at once otherwise. Opened without blocking: a FIFO read
 * whole never answered, and four of them stalled the server's other file
 * reads. A link is followed (dotfile managers link config files).
 */
async function readSmall(path: string): Promise<Buffer | "large" | "unusable"> {
	const handle = await open(
		path,
		constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
	);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return "unusable";
		if (stat.size > GUIDE_MAX_BYTES) return "large";
		// The size can lie (a file in /proc says 0): read to one past the limit.
		const buffer = Buffer.alloc(GUIDE_MAX_BYTES + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(
				buffer,
				length,
				buffer.length - length,
				null,
			);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		return length > GUIDE_MAX_BYTES ? "large" : buffer.subarray(0, length);
	} finally {
		await handle.close().catch(() => {});
	}
}

/**
 * The reviewer's own guide, or why it can't be used. Its note names the
 * file only: never the folder's path, never the system's error text.
 */
async function readOwn(): Promise<{ guide: string } | { note: string }> {
	const path = join(configDir(), GUIDE_FILE);
	const unreadable = { note: `${GUIDE_FILE} couldn't be read` };
	let bytes: Buffer | "large" | "unusable";
	try {
		bytes = await readSmall(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unreadable;
		// No file: the default. A link to none: the reviewer meant one.
		try {
			await lstat(path);
			return unreadable;
		} catch {
			return { note: "" };
		}
	}
	if (bytes === "unusable") return unreadable;
	if (bytes === "large") return { note: `${GUIDE_FILE} is over 64 KiB` };
	let guide: string;
	try {
		guide = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return { note: `${GUIDE_FILE} is not UTF-8 text` };
	}
	if (BLANK.test(guide)) return { note: `${GUIDE_FILE} is empty` };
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
