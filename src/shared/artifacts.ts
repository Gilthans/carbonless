import { IMAGE_TYPES, imageTypeOf, sniffRaster } from "./imageTypes.js";
import { size } from "./lineRanges.js";
import type { FileView, Progress } from "./types.js";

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
 * Where artifact file indexes start (FileView.index): artifacts are files
 * of Files changed's page beside the PR's (the owner, 2026-12-09), so
 * their indexes never meet a PR file's, in the tree, the open file, find
 * or navigation. The Files routes on an artifacts revision take them as
 * they are.
 */
export const ARTIFACT_INDEX_BASE = 1_000_000;

/** Whether file `index` is an artifact's (ARTIFACT_INDEX_BASE). */
export const isArtifactIndex = (index: number): boolean =>
	index >= ARTIFACT_INDEX_BASE;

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

const TEXT_EXTENSIONS: Readonly<Record<string, string>> = {
	md: "text/markdown",
	markdown: "text/markdown",
	txt: "text/plain",
	log: "text/plain",
	json: "application/json",
	csv: "text/csv",
};

/**
 * The media type an upload of `path` gets: from its extension alone (never
 * the client's say-so), null for one outside the allow-list.
 */
export function artifactMediaTypeOf(path: string): string | null {
	const image = imageTypeOf(path);
	if (image) return image;
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return null;
	const ext = name.slice(dot + 1).toLowerCase();
	return Object.hasOwn(TEXT_EXTENSIONS, ext)
		? (TEXT_EXTENSIONS[ext] ?? null)
		: null;
}

/**
 * Whether `bytes` are what `mediaType` says: a raster image by its
 * signature, AVIF by its `ftyp` box, SVG and the text types as text (no NUL).
 */
export function artifactContentMatches(
	mediaType: string,
	bytes: Uint8Array,
): boolean {
	const isText = () => !bytes.subarray(0, 8192).includes(0);
	if (mediaType === "image/svg+xml") return isText();
	if (mediaType === "image/avif") {
		const box = new TextDecoder("latin1").decode(bytes.subarray(4, 12));
		return box === "ftypavif" || box === "ftypavis";
	}
	if (mediaType.startsWith("image/")) {
		return sniffRaster(bytes.subarray(0, 16)) === mediaType;
	}
	return isText();
}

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

/** One attached version of a file (the store folds these from its events). */
export interface ArtifactVersion {
	/** Lowercase ULID: the attach event's id. */
	id: string;
	/** Who attached it: the reviewer ("human") or their agent ("ai"). */
	attacher: string;
	/** The reviewer whose artifacts ref holds it (their slug): its attacher, or their agent's owner. */
	reviewer: string;
	/** The agent's name, when an agent attached it. */
	agent?: string;
	/** The PR commit it is pinned to. */
	commit: string;
	side: "base" | "head";
	path: string;
	/** The file's blob OID. */
	blob: string;
	mediaType: string;
	size: number;
	/** ISO time of the attach. */
	at: string;
	/** Whether it has been shared (sync isn't built: always false). */
	shared: boolean;
}

export interface ArtifactShown {
	version: ArtifactVersion;
	/**
	 * Set when carried from an earlier commit of this review; `patchset` is
	 * the viewer's own patch set number, null when only another reviewer
	 * pinned that commit.
	 */
	outdated: {
		fromCommit: string;
		patchset: number | null;
		/**
		 * With no patch set (`patchset` null): the reviewer's first patch set
		 * that started after the attach, "attached before PS n".
		 */
		beforePatchset?: number;
		/** Commits between it and the one shown; absent when unknown (a rebase). */
		commitsAgo?: number;
	} | null;
	/** Every version of this path and side, newest first (version picker). */
	versions: ArtifactVersion[];
}

export interface ArtifactRow {
	path: string;
	before: ArtifactShown | null;
	after: ArtifactShown | null;
}

/** One file of the synthetic snapshot, beside `snapshot.files[index]`. */
export interface ArtifactFile {
	index: number;
	/** Its key in the marks: `snapshot.files[index].path` (pairKey). */
	key: string;
	/** The attached path. */
	path: string;
	before: ArtifactVersion | null;
	after: ArtifactVersion | null;
	/** The row it shows (carry badges, version picker); null when unplaced. */
	row: ArtifactRow | null;
	/** A version on a commit the review never saw, against nothing. */
	unplaced: boolean;
	/**
	 * A side's bytes couldn't be read: its one cluster stands for the
	 * whole file and can't be marked (principle 2: never reads reviewed).
	 */
	unreadable: boolean;
	/** In the since view: one side of a path, then against now (else absent). */
	since?: ArtifactSince;
}

/**
 * A file of the since view (principle 9): one side's version shown at an
 * earlier patch set (`before`) against the one shown now (`after`).
 */
interface ArtifactSince {
	/** The earlier patch set: the comparison base. */
	from: number;
	side: "base" | "head";
	/** What each end shows (carry badges, the version picker); null: none. */
	old: ArtifactShown | null;
	new: ArtifactShown | null;
	/** The same bytes at both ends: listed, nothing to read. */
	unchanged: boolean;
}

/**
 * One file of the artifacts view: the coverage join's view (its `path` the shown
 * one: the attached path, or under "Other commits/<commit>/" for an
 * unplaced version; the marks' pair key is `artifact.key`), and what it
 * shows. A carried mark reads inconclusive (ClusterView.inconclusiveLines).
 */
export interface ArtifactFileView extends FileView {
	artifact: ArtifactFile & {
		/** The pair (its path) the newest carry into it came from. */
		carriedFrom: string | null;
	};
}

/** How much of the artifacts view reads "Inconclusive review", per unit. */
export interface ArtifactInconclusive {
	lines: number;
	clusters: number;
	files: number;
}

/** The artifacts view's files and progress: artifact lines only, never the Files'. */
export interface ArtifactsView {
	/**
	 * The artifacts view's snapshot id: a write names it (a stale page is refused), and
	 * the Files routes read its files' hunks, context and image blobs by it.
	 */
	revision: string;
	/** No patch set: a ReviewView with the artifacts' own files and progress. */
	patchset: null;
	/**
	 * The since view's earlier patch set (GET /artifacts?since=n): its
	 * files, marks and progress are its own. Null: the full view.
	 */
	since: number | null;
	files: ArtifactFileView[];
	/** Carried marks never count here: they are `inconclusive`. */
	progress: Progress;
	/**
	 * What reads "Inconclusive review" (ClusterView.inconclusiveLines), per
	 * unit, among what `progress` counts: lines, clusters and files with
	 * any. Counted unreviewed in `progress` (principle 2).
	 */
	inconclusive: ArtifactInconclusive;
	/**
	 * Versions on a commit the review never saw as a base or head: markable
	 * and counted (one file each), listed here so none is ever lost.
	 */
	unplaced: ArtifactVersion[];
}

/** GET /artifacts: the artifacts view, who it attaches as, and whether it can write. */
export interface ArtifactsResponse extends ArtifactsView {
	/** The reviewer an upload attaches as (the viewer's slug). */
	attacher: string;
	/** Sync isn't built: nothing is shared yet. */
	shared: false;
	/** False as of a cutoff or as someone else: upload and marks are refused. */
	writable: boolean;
}

/**
 * How much of `files` (the counted ones) reads inconclusive, per unit
 * (ArtifactsView.inconclusive): the server's count, and the artifacts view's again
 * with the reviewer's pending marks laid over it.
 */
export function inconclusiveOf(
	files: readonly FileView[],
): ArtifactInconclusive {
	const out: ArtifactInconclusive = { lines: 0, clusters: 0, files: 0 };
	for (const file of files) {
		let any = false;
		for (const c of file.clusters) {
			if (!c.inconclusiveLines?.length) continue;
			any = true;
			out.clusters++;
			// As progress weighs lines: a file-level cluster its `lines`.
			out.lines +=
				c.kind === "file"
					? c.lines
					: Math.min(size(c.inconclusiveLines), c.lines);
		}
		if (any) out.files++;
	}
	return out;
}
