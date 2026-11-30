/**
 * The tree route's path (CAR-268): the one route that reads a repo path
 * from the request, to show an image a rendered Markdown file embeds that
 * the PR didn't change. It is only ever read inside a commit's tree
 * (`<oid>:<path>` on cat-file's stdin, never in argv, never the disk), and
 * only when it is a plain relative path: no leading `/` (absolute), no
 * `.`, `..` or empty segment (no climbing, no aliases of another path), no
 * backslash, no control character (a NUL or a line end would end the
 * name cat-file reads), and not over MAX_TREE_PATH characters.
 */

/** Longer than any path a reviewer's repo would hold (git's own PATH_MAX). */
export const MAX_TREE_PATH = 4096;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
const CONTROL = /[\u0000-\u001f\u007f]/;

/** `raw` when it is a path the tree route may read, else null. */
export function treePath(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	if (raw.length === 0 || raw.length > MAX_TREE_PATH) return null;
	if (CONTROL.test(raw) || raw.includes("\\")) return null;
	if (raw.startsWith("/")) return null;
	for (const segment of raw.split("/")) {
		if (segment === "" || segment === "." || segment === "..") return null;
	}
	return raw;
}
