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
	/**
	 * Every version of every file of one reviewer's review, history
	 * included: what they and their agent attach (never imports).
	 */
	reviewBytes: 25 * 1024 * 1024,
	/**
	 * GitHub's artifacts imported into one reviewer's review (CAR-575),
	 * history included. Counted apart from `reviewBytes`, so an import
	 * never pushes the reviewer's own uploads out of their cap.
	 */
	importBytes: 10 * 1024 * 1024,
	/** Artifacts imported from GitHub per review: the rest are listed as skipped. */
	importArtifacts: 30,
	/** Versions of one GitHub artifact imported: the newest ones. */
	importVersions: 10,
	/** Versions imported from GitHub into one review, all artifacts, history included. */
	importTotal: 300,
	/**
	 * Distinct commits imports may pin (GitHub's `commit_oid` is a label it
	 * never checks): past this a version goes on the head, which is pinned
	 * already, so a PR's artifacts can't add a ref per claimed commit.
	 */
	importPins: 20,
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

/** The types of artifact GitHub has (`generic` is Markdown). */
export type GithubArtifactType = "generic" | "embedded_html";

/**
 * Where an imported version came from (CAR-575): one version of a PR
 * artifact on GitHub. Stored with the attach event, so a pull never adds
 * a version twice: (number, version) is its key. Everything in it is
 * GitHub's, untrusted: shown as text, never trusted as a path or a link.
 */
export interface ArtifactOrigin {
	source: "github";
	/** The artifact's number on the PR: never reused, even after a delete. */
	number: number;
	/** Who made the artifact (with `name`, its identity on GitHub). */
	creator: string;
	/** The version's number on GitHub. */
	version: number;
	/** Who made that version. */
	actor: string;
	/** GitHub's time for that version (ISO). */
	at: string;
	/** The artifact's name on GitHub. */
	name: string;
	type: GithubArtifactType;
	/**
	 * The commit GitHub names for the version (null: none). GitHub never
	 * checks it, so it is only a label: the version is attached to a commit
	 * of this review, the head when it had no usable one.
	 */
	commit: string | null;
	/** Set by the session, never stored: the artifact is gone from GitHub. */
	removed?: true;
	/**
	 * Set by the session, never stored: not the file GitHub's artifact is now
	 * (CAR-623: an image edited into text, or older text of one that is an
	 * image), so it doesn't read as what GitHub shows.
	 */
	replaced?: true;
}

/** Limits on an origin's fields (parsed on read, checked on write). */
export const ORIGIN_LIMITS = { login: 100, name: 231, time: 40 } as const;

/**
 * Whether `text` is a name that can be shown as it is: non-empty, within
 * `max`, with no control or bidi character (an origin's creator, actor and
 * name are GitHub's, untrusted).
 */
export const isSafeLabel = (text: unknown, max: number): text is string =>
	typeof text === "string" &&
	text.length > 0 &&
	text.length <= max &&
	!FORBIDDEN.test(text);

/**
 * GitHub's text for display in a status row: control and bidi characters
 * stripped (an override would reorder the text beside it) and cut to
 * `max`. Never used for anything but showing.
 */
export function displayLabel(text: string, max = 100): string {
	const clean = text.replace(new RegExp(FORBIDDEN.source, "g"), "");
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Whether `v` is a well-formed origin (events.ts drops an attach with a bad one). */
export function isArtifactOrigin(v: unknown): v is ArtifactOrigin {
	if (typeof v !== "object" || v === null) return false;
	const o = v as Record<string, unknown>;
	const text = isSafeLabel;
	const count = (x: unknown): x is number =>
		typeof x === "number" && Number.isSafeInteger(x) && x > 0;
	return (
		o.source === "github" &&
		count(o.number) &&
		count(o.version) &&
		text(o.creator, ORIGIN_LIMITS.login) &&
		text(o.actor, ORIGIN_LIMITS.login) &&
		text(o.name, ORIGIN_LIMITS.name) &&
		text(o.at, ORIGIN_LIMITS.time) &&
		(o.type === "generic" || o.type === "embedded_html") &&
		(o.commit === null ||
			(typeof o.commit === "string" &&
				/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(o.commit)))
	);
}

/** The key a pull dedupes imports by. */
export const originKey = (o: Pick<ArtifactOrigin, "number" | "version">) =>
	`${o.number}:${o.version}`;

/**
 * The path an imported GitHub artifact shows at: `github/<creator>/<name>`
 * plus the extension its type reads by (`.md` for Markdown, which the
 * Markdown renderer claims; `.html` for an HTML page, shown as source,
 * never run). Always appended, so two names never share a path; an image
 * artifact's name ends in an image extension already, so it has its own.
 * Null for a name or creator that can't be a safe artifact path
 * (isArtifactPath).
 */
export function githubArtifactPath(
	creator: string,
	name: string,
	/** `image`: an artifact that is one image shows under its own name (CAR-623). */
	type: GithubArtifactType | "image",
): string | null {
	const extension = { generic: ".md", embedded_html: ".html", image: "" };
	const path = `github/${creator}/${name}${extension[type]}`;
	// A `/` in a name would make folders GitHub never meant.
	if (!creator || !name || creator.includes("/") || name.includes("/")) {
		return null;
	}
	return isArtifactPath(path) ? path : null;
}

/**
 * The media type an imported version is stored as. HTML is plain text:
 * `isArtifactMediaType` leaves HTML out on purpose (it would run script),
 * and `text/plain` is how it is shown, as source.
 */
export const githubMediaType = (type: GithubArtifactType): string =>
	type === "generic" ? "text/markdown" : "text/plain";

/**
 * GitHub's limits on an artifact's name: at most 231 characters, and the
 * whole name matching `GITHUB_NAME`, GitHub's own rule (from its 422 on a
 * real PR, 2026-12-21): a letter or digit (each with any combining marks
 * after it) at both ends, and between them only runs of ` . _ -`. Nothing
 * else: no parentheses, no `/`, no other punctuation or symbol.
 */
export const GITHUB_NAME_MAX = 231;
export const GITHUB_NAME =
	/^[\p{L}\p{N}]\p{M}*(?:[ ._-]*[\p{L}\p{N}]\p{M}*)*$/u;
const ALNUM = /[\p{L}\p{N}]/u;
const MARK = /\p{M}/u;
const SEPARATOR = /[ ._-]/u;
/** The base side of a two-sided artifact, before the extension: `report - base.md`. */
const BASE_SUFFIX = " - base";
/** Room kept for the suffixes, so a cut stem never has to be cut again. */
const SUFFIX_ROOM = BASE_SUFFIX.length + " 99".length;
/** How many numbered names a colliding path tries (` 2` … ` 99`). */
const MAX_SUFFIX = 99;

/** Whether `name` is one GitHub takes as an artifact's name (`GITHUB_NAME`). */
export const isGithubArtifactName = (name: unknown): name is string =>
	typeof name === "string" &&
	name.length <= GITHUB_NAME_MAX &&
	GITHUB_NAME.test(name);

/** `name` split at its extension (`.md`): the stem and the extension, dot included. */
function splitExt(name: string): [string, string] {
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return [name, ""];
	const ext = name.slice(dot);
	return /^\.[\p{L}\p{N}]{1,10}$/u.test(ext)
		? [name.slice(0, dot), ext]
		: [name, ""];
}

/**
 * The name of the base side of a two-sided artifact whose head side is
 * `name`: ` - base` before the extension (`report - base.md`), so it still
 * matches `GITHUB_NAME` when `name` does.
 */
export function githubBaseName(name: string): string {
	const [stem, ext] = splitExt(name);
	return `${stem}${BASE_SUFFIX}${ext}`;
}

/**
 * `text` as GitHub's name characters: letters, digits and their marks kept;
 * ` . _ -` kept between them (whitespace collapsed to one space); anything
 * else (parentheses, `/`, symbols, emoji) a space; a mark with no letter or
 * digit before it dropped; separators at either end trimmed. Its code
 * points, empty when nothing is left.
 */
function nameChars(text: string): string[] {
	const out: string[] = [];
	for (const c of text) {
		const prev = out.at(-1);
		if (ALNUM.test(c)) out.push(c);
		else if (MARK.test(c)) {
			if (prev !== undefined && (ALNUM.test(prev) || MARK.test(prev))) {
				out.push(c);
			}
		} else {
			const sep = SEPARATOR.test(c) && c !== " " ? c : " ";
			// One space per run of whitespace or dropped characters.
			if (sep === " " && prev === " ") continue;
			if (prev !== undefined) out.push(sep);
		}
	}
	while (out.length > 0 && SEPARATOR.test(out.at(-1) ?? "")) out.pop();
	return out;
}

/**
 * The GitHub name a local artifact path syncs as (CAR-613): its segments
 * joined with ` - `, the extension kept, made of GitHub's name characters
 * (`nameChars`), cut to fit (with room for the suffixes), and ` 2`, ` 3`…
 * before the extension when it or its base name is `taken` (another linked
 * artifact's name or base name, or one of the viewer's own on GitHub).
 * Every name it gives, and its base name, matches `GITHUB_NAME`.
 * Deterministic: the same path and `taken` give the same name. A refusal
 * with why when no valid name can be made.
 */
export function githubArtifactName(
	path: string,
	taken: ReadonlySet<string> = new Set(),
): { name: string } | { refused: string } {
	const segments = path.split("/").filter((s) => s !== "");
	const last = segments.pop() ?? "";
	const [lastStem, ext] = splitExt(last);
	const stems = [...segments, lastStem]
		.map((s) => nameChars(s).join(""))
		.filter((s) => s !== "");
	if (stems.length === 0) return { refused: "Name has no letter or digit" };
	const room = GITHUB_NAME_MAX - ext.length - SUFFIX_ROOM;
	let chars = [...stems.join(" - ")];
	if (chars.length > room || chars.join("").length > room) {
		chars = chars.slice(0, room);
		while (chars.join("").length > room) chars = chars.slice(0, -1);
		while (chars.length > 0 && !ALNUM.test(chars.at(-1) ?? "")) {
			// A cut ends on a letter or digit (its marks after it go too).
			chars = chars.slice(0, -1);
		}
	}
	const stem = chars.join("");
	if (stem === "") return { refused: "Name has no letter or digit" };
	for (let n = 1; n <= MAX_SUFFIX; n++) {
		const name = `${stem}${n === 1 ? "" : ` ${n}`}${ext}`;
		const base = githubBaseName(name);
		if (!isGithubArtifactName(name) || !isGithubArtifactName(base)) {
			return { refused: "Name can't be made valid on GitHub" };
		}
		if (!taken.has(name) && !taken.has(base)) return { name };
	}
	return { refused: "Too many artifacts with this name" };
}

/**
 * Where a review artifact stands with GitHub (CAR-613), per path: the
 * reviewer's sync toggle and what its pushes are doing.
 */
export type ArtifactSyncState =
	/** Not synced (the toggle off, grey). */
	| { state: "off" }
	/** On: a push or the check against GitHub is under way (the spinner). */
	| { state: "pushing" }
	/** On, and GitHub has the newest version (or a newer one of its own). */
	| { state: "ok" }
	/**
	 * On, and the last push failed: `reason` says why; `retrying` when it is
	 * tried again on its own (a 5xx, the rate limit), not (no write access,
	 * GitHub refused it) until a new version or a toggle.
	 */
	| { state: "failed"; reason: string; retrying: boolean }
	/**
	 * On, and GitHub's newest version is text none of the reviewer's (an
	 * edit on GitHub): not overwritten, and imported like any GitHub
	 * version, until the reviewer attaches a newer one.
	 */
	| { state: "changed" }
	/** Can't sync, said why (not Markdown, no valid name): the toggle disabled. */
	| { state: "unsupported"; reason: string };

/** One of the viewer's artifact paths and its sync (ArtifactsResponse.sync). */
export type ArtifactSync = ArtifactSyncState & {
	path: string;
	/** Its name on GitHub once linked (shown in the tooltip). */
	name: string | null;
	/** Its number on GitHub once known: its page is `<PR url>/artifacts/<number>`. */
	number: number | null;
	/**
	 * The newest version is the reviewer's agent's: never pushed (only
	 * what the reviewer attaches goes to GitHub), said on the toggle.
	 */
	agentNewer?: boolean;
};

/** What GitHub's artifacts are doing for this review (GET /artifacts). */
export interface GithubArtifactsState {
	/**
	 * `pending`: no answer yet this session (never read as "none");
	 * `ok`; `unavailable`: GitHub has no artifacts for this PR or the
	 * viewer (feature off, 404/403): nothing is wrong; `error`: the last
	 * read failed (tried again on the next cycle).
	 */
	state: "pending" | "ok" | "unavailable" | "error";
	/** A read is under way (after the first, quietly). */
	busy: boolean;
	/** Why the last read failed (`state` "error"); null otherwise. */
	error: string | null;
	/** The PR's page on GitHub (an artifact's is under it: `/artifacts/<number>`). */
	url: string | null;
	/** Artifacts or versions left out, each with why: never silently dropped. */
	skipped: GithubSkipped[];
}

export interface GithubSkipped {
	/**
	 * The artifact's name on GitHub, its creator and number (an entry about
	 * the list as a whole has none: empty, 0). Display text: displayLabel.
	 */
	name: string;
	creator: string;
	number: number;
	/** Why, in a few words ("Over 5 MiB", "Name can't be a path"). */
	reason: string;
}

/** One attached version of a file (the store folds these from its events). */
export interface ArtifactVersion {
	/** Lowercase ULID: the attach event's id. */
	id: string;
	/**
	 * Who attached it: the reviewer ("human"), their agent ("ai") or, for
	 * an import from GitHub, "auto" (with `origin`).
	 */
	attacher: string;
	/** Where it came from, for a version imported from GitHub. */
	origin?: ArtifactOrigin;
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
	/** Whether it has been shared (sync isn't built: false; an import is on GitHub already). */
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
	/** GitHub's artifacts on the PR, imported (CAR-575). */
	github: GithubArtifactsState;
	/** The reviewer an upload attaches as (the viewer's slug). */
	attacher: string;
	/** Nothing is shared as a whole: each artifact syncs on its own (`sync`). */
	shared: false;
	/**
	 * The viewer's own artifact paths and their sync with the PR's GitHub
	 * artifacts (CAR-613); none as of a cutoff or as someone else.
	 */
	sync: ArtifactSync[];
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
