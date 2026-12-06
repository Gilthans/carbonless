import { IMAGE_TYPES } from "./imageTypes.js";

/**
 * Review artifacts (CAR-438, docs/superpowers/specs/2026-12-04-review-artifacts-design.md):
 * files an agent or the reviewer attaches to a review, pinned to a commit
 * of the PR's base or head. Shared by the server (limits and paths, refused
 * on write and dropped on read) and the browser.
 */

/** Refused on write, dropped on read. Lengths in UTF-16 code units, sizes in bytes. */
export const ARTIFACT_LIMITS = {
	/** A whole path, `a/b/c.md`. */
	pathLength: 200,
	/** One path segment. */
	segmentLength: 100,
	/** One file. */
	fileBytes: 5 * 1024 * 1024,
	/** Every version of every file of one reviewer's review, history included. */
	reviewBytes: 25 * 1024 * 1024,
} as const;

/**
 * Types a version may carry: the images crb shows as images, and plain
 * text formats it can show safely. Never HTML (it would run script).
 */
const ARTIFACT_MEDIA_TYPES: ReadonlySet<string> = new Set([
	...Object.values(IMAGE_TYPES),
	"text/markdown",
	"text/plain",
	"application/json",
	"text/csv",
]);

export const isArtifactMediaType = (type: string): boolean =>
	ARTIFACT_MEDIA_TYPES.has(type);

/** Control characters, and the bidi embeddings, overrides and isolates (Trojan Source). */
const FORBIDDEN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
	/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * Whether `path` is a safe relative path inside a review's artifacts:
 * non-empty, no leading `/` or `-`, no `.`, `..`, empty or `.git` segment,
 * no backslash, control or bidi character, and within the length limits.
 */
export function isArtifactPath(path: unknown): path is string {
	if (typeof path !== "string") return false;
	if (path === "" || path.length > ARTIFACT_LIMITS.pathLength) return false;
	if (path.startsWith("/") || path.startsWith("-")) return false;
	if (FORBIDDEN.test(path) || path.includes("\\")) return false;
	return path
		.split("/")
		.every(
			(s) =>
				s !== "" &&
				s !== "." &&
				s !== ".." &&
				s.toLowerCase() !== ".git" &&
				s.length <= ARTIFACT_LIMITS.segmentLength,
		);
}
