/**
 * Replays a corpus of diffs through the page's own code and scores them
 * against what a reviewer expects (CAR-450):
 *
 *   pnpm score-diff <corpus.json> [--repo <dir>] [--out <dir>]
 *     [--compare <previous score-diff.json>] [--html <file>]
 *     [--labels <labels.json>] [--only <id prefix>] [--quiet]
 *
 * Each case is a commit range (and, for the since view, an earlier patch
 * set and its marks), the files to look at and the views to draw them in
 * (format: docs/diff-corpus.md). Every view goes the page's way: the
 * server's snapshot and display hunks (buildSnapshot, loadFileHunks) for
 * the full diff; the rereview engine with the earlier marks
 * (traceRereview, answerRereview, interdiffFileHunks) for the since view;
 * then the hunk's runs, pairs and groups (hunkLayout: hunkView, layoutRows,
 * groupSpans) and its word marks (hunkWords), as DiffBody's HunkRows draws
 * them. Nothing here re-implements any of it.
 *
 * Prints each case's rows as text (unless --quiet), each expectation's
 * pass or fail, and a summary; `--compare` adds every case whose rows
 * changed since an earlier run's `--out` file, with both renderings, and
 * `--html` writes that comparison as a static page. Exit 0 when it ran
 * (failing expectations included), 1 when a changed line wasn't drawn
 * exactly once (principle 2), 2 when it couldn't.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildSnapshot, loadFileHunks } from "../src/server/diff/snapshot.js";
import { killDetachedGits } from "../src/server/git.js";
import {
	answerRereview,
	interdiffFileHunks,
	type SincePatchset,
	type Traced,
	traceRereview,
} from "../src/server/rereview/engine.js";
import type { StateEntry } from "../src/server/review/fold.js";
import { all, type LineRanges, size } from "../src/shared/lineRanges.js";
import type { SincePiece } from "../src/shared/pieces.js";
import { lineIndex } from "../src/shared/pieces.js";
import { proseFile } from "../src/shared/proseFile.js";
import { overlayCarries } from "../src/shared/rereview/overlay.js";
import type {
	Cluster,
	ClusterView,
	DiffLine,
	DisplayHunk,
	RereviewAnswer,
	ReviewView,
	Snapshot,
} from "../src/shared/types.js";
import type { GroupSpan } from "../src/web/files/groupSpans.js";
import {
	foldedLines,
	type HunkLayout,
	hunkLayout,
	piecesByFirstLine,
} from "../src/web/files/hunkLayout.js";
import { pieceMark } from "../src/web/files/pieceMark.js";
import type { SideRow } from "../src/web/files/sideBySide.js";
import type { DiffRow } from "../src/web/files/whitespace.js";
import { hunkWords, requestMarks } from "../src/web/files/wordWork.js";
import { htmlReport } from "./score-diff-html.js";

/* ------------------------------------------------------------------ */
/* Format                                                             */
/* ------------------------------------------------------------------ */

export type DiffKind = "full" | "since";
export type Layout = "unified" | "side-by-side";

/** One way to draw a case. */
export interface View {
	diff: DiffKind;
	ignoreWhitespace: boolean;
	layout: Layout;
}

/** Which views a case is drawn in: each list's values, every combination. */
export interface ViewSet {
	diff?: DiffKind[];
	ignoreWhitespace?: boolean[];
	layout?: Layout[];
}

/** Which views an expectation applies to (unset: any). */
export interface ViewFilter {
	diff?: DiffKind;
	ignoreWhitespace?: boolean;
	layout?: Layout;
}

/**
 * The earlier patch set's marks: none, every cluster reviewed, or the
 * lines given (its new side's line numbers, inclusive ranges, by path).
 */
export type EarlierMarks =
	| "none"
	| "all"
	| { lines: Record<string, [number, number][]> };

/**
 * What a reviewer expects. Line numbers: a removed line's on the old side
 * (the base in the full diff, the earlier patch set in the since view), an
 * added line's on the head.
 */
export type Expectation = {
	/** Default: the case's only path. */
	path?: string;
	views?: ViewFilter;
	/** `known-bad:CAR-NNN`: a failure the ticket tracks. */
	tags?: string[];
	note?: string;
} & (
	| { pair: [number, number] }
	| { noPair: [number, number] }
	| { tilde: [number, number] }
	| { words: { old?: number; new?: number; text: string } }
	| { folded: { old?: number; new?: number; lines: number } }
);

export interface DiffCase {
	id: string;
	/** The base branch's revision; default the corpus's. */
	base?: string;
	head: string;
	/** The earlier patch set's head: the since view's "from". */
	earlier?: string;
	marks?: EarlierMarks;
	/** Default: every file the head changes. */
	paths?: string[];
	/** Default: every view the case has (the since view only with `earlier`). */
	views?: ViewSet;
	expect?: Expectation[];
	tags?: string[];
	note?: string;
}

export interface DiffCorpus {
	version: 1;
	/** The repository, relative to the corpus file; `--repo` overrides it. */
	repo?: string;
	base?: string;
	cases: DiffCase[];
}

const DIFFS: readonly DiffKind[] = ["full", "since"];
const LAYOUTS: readonly Layout[] = ["unified", "side-by-side"];

/** A view's short name: `since/ws/sbs`, `full/nows/uni`. */
export const viewId = (v: View): string =>
	`${v.diff}/${v.ignoreWhitespace ? "ws" : "nows"}/${v.layout === "unified" ? "uni" : "sbs"}`;

/** The views a case is drawn in. */
export function viewsOf(c: DiffCase): View[] {
	const diffs =
		c.views?.diff ?? (c.earlier === undefined ? ["full"] : [...DIFFS]);
	const ws = c.views?.ignoreWhitespace ?? [false, true];
	const layouts = c.views?.layout ?? [...LAYOUTS];
	const out: View[] = [];
	for (const diff of diffs) {
		for (const ignoreWhitespace of ws) {
			for (const layout of layouts)
				out.push({ diff, ignoreWhitespace, layout });
		}
	}
	return out;
}

const matches = (v: View, f?: ViewFilter) =>
	!f ||
	((f.diff === undefined || f.diff === v.diff) &&
		(f.ignoreWhitespace === undefined ||
			f.ignoreWhitespace === v.ignoreWhitespace) &&
		(f.layout === undefined || f.layout === v.layout));

/* ------------------------------------------------------------------ */
/* Validation                                                         */
/* ------------------------------------------------------------------ */

const isText = (v: unknown) => typeof v === "string" && v !== "";
const isLine = (n: unknown) => Number.isInteger(n) && (n as number) >= 1;
const isTwo = (v: unknown) =>
	Array.isArray(v) && v.length === 2 && v.every(isLine);
const isTexts = (v: unknown) => Array.isArray(v) && v.every(isText);

function viewSetProblem(v: unknown): string | null {
	const s = v as ViewSet | null;
	if (!s || typeof s !== "object" || Array.isArray(s)) return "not an object";
	for (const k of Object.keys(s)) {
		if (!["diff", "ignoreWhitespace", "layout"].includes(k))
			return `unknown key ${k}`;
	}
	const list = (x: unknown, ok: (e: unknown) => boolean) =>
		x === undefined || (Array.isArray(x) && x.length > 0 && x.every(ok));
	if (!list(s.diff, (e) => DIFFS.includes(e as DiffKind)))
		return "diff: a list of full, since";
	if (!list(s.ignoreWhitespace, (e) => typeof e === "boolean"))
		return "ignoreWhitespace: a list of booleans";
	if (!list(s.layout, (e) => LAYOUTS.includes(e as Layout)))
		return "layout: a list of unified, side-by-side";
	return null;
}

function filterProblem(v: unknown): string | null {
	const f = v as ViewFilter | null;
	if (!f || typeof f !== "object" || Array.isArray(f)) return "not an object";
	for (const k of Object.keys(f)) {
		if (!["diff", "ignoreWhitespace", "layout"].includes(k))
			return `unknown key ${k}`;
	}
	if (f.diff !== undefined && !DIFFS.includes(f.diff))
		return "diff: full or since";
	if (
		f.ignoreWhitespace !== undefined &&
		typeof f.ignoreWhitespace !== "boolean"
	)
		return "ignoreWhitespace: a boolean";
	if (f.layout !== undefined && !LAYOUTS.includes(f.layout))
		return "layout: unified or side-by-side";
	return null;
}

function expectationProblem(raw: unknown, c: Partial<DiffCase>): string | null {
	const e = raw as Record<string, unknown> | null;
	if (!e || typeof e !== "object" || Array.isArray(e)) return "not an object";
	const kinds = ["pair", "noPair", "tilde", "words", "folded"].filter(
		(k) => k in e,
	);
	if (kinds.length !== 1)
		return "needs exactly one of pair, noPair, tilde, words, folded";
	const kind = kinds[0] as string;
	if (kind === "folded") {
		const f = e.folded as Record<string, unknown> | null;
		if (!f || typeof f !== "object") return "folded: an object";
		const sides = ["old", "new"].filter((s) => f[s] !== undefined);
		if (sides.length !== 1 || !isLine(f[sides[0] as string]))
			return "folded: one of old or new, a line number";
		if (!Number.isInteger(f.lines) || (f.lines as number) < 0)
			return "folded: lines, a count";
	} else if (kind === "words") {
		const w = e.words as Record<string, unknown> | null;
		if (!w || typeof w !== "object") return "words: an object";
		const sides = ["old", "new"].filter((s) => w[s] !== undefined);
		if (sides.length !== 1 || !isLine(w[sides[0] as string]))
			return "words: one of old or new, a line number";
		if (!isText(w.text)) return "words: a text";
	} else if (!isTwo(e[kind])) {
		return `${kind}: [old line, new line]`;
	}
	if (e.path !== undefined && !isText(e.path)) return "path: a path";
	if (e.path === undefined && (c.paths?.length ?? 0) !== 1)
		return "path: needed unless the case has exactly one path";
	if (e.views !== undefined) {
		const p = filterProblem(e.views);
		if (p) return `views: ${p}`;
	}
	// A `~` row, and a fold, exist only with Ignore whitespace on: in other
	// views a tilde or folded expectation could only fail.
	if (
		(kind === "tilde" || kind === "folded") &&
		(e.views as ViewFilter | undefined)?.ignoreWhitespace !== true &&
		!(
			c.views?.ignoreWhitespace?.length === 1 &&
			c.views.ignoreWhitespace[0] === true
		)
	)
		return `${kind}: only in views with Ignore whitespace on (views: { "ignoreWhitespace": true })`;
	if (e.tags !== undefined && !isTexts(e.tags)) return "tags: strings";
	if (e.note !== undefined && typeof e.note !== "string")
		return "note: a string";
	return null;
}

/** What is wrong with a parsed corpus, one message per problem. */
export function corpusProblems(value: unknown): string[] {
	const c = value as Partial<DiffCorpus> | null;
	if (!c || typeof c !== "object" || Array.isArray(c))
		return ["not a JSON object"];
	if (c.version !== 1)
		return [`version must be 1, not ${JSON.stringify(c.version)}`];
	if (!Array.isArray(c.cases)) return ["cases must be an array"];
	const out: string[] = [];
	if (c.repo !== undefined && !isText(c.repo)) out.push("repo must be a path");
	if (c.base !== undefined && !isText(c.base))
		out.push("base must be a revision");
	const ids = new Set<string>();
	c.cases.forEach((raw, i) => {
		const k = raw as Partial<DiffCase> | null;
		const at = `cases[${i}]${k && isText(k.id) ? ` (${k.id})` : ""}`;
		const bad = (what: string) => out.push(`${at}: ${what}`);
		if (!k || typeof k !== "object" || Array.isArray(k)) {
			bad("not an object");
			return;
		}
		if (!isText(k.id)) bad("no id");
		else if (ids.has(k.id as string)) bad("duplicate id");
		else ids.add(k.id as string);
		if (!isText(k.head)) bad("head must be a revision");
		if (k.base !== undefined && !isText(k.base)) bad("base must be a revision");
		if (k.base === undefined && c.base === undefined)
			bad("no base: give the case's or the corpus's");
		if (k.earlier !== undefined && !isText(k.earlier))
			bad("earlier must be a revision");
		if (k.marks !== undefined) {
			const m = k.marks as unknown;
			const linesOk =
				m !== null &&
				typeof m === "object" &&
				!Array.isArray(m) &&
				typeof (m as { lines?: unknown }).lines === "object" &&
				(m as { lines?: unknown }).lines !== null &&
				Object.values((m as { lines: object }).lines).every(
					(r) =>
						Array.isArray(r) &&
						r.every(
							(x) =>
								isTwo(x) &&
								(x as [number, number])[0] <= (x as [number, number])[1],
						),
				);
			if (m !== "none" && m !== "all" && !linesOk)
				bad('marks: "none", "all" or { lines: { path: [[from, to], …] } }');
			if (k.earlier === undefined) bad("marks need an earlier patch set");
		}
		if (
			k.paths !== undefined &&
			!(Array.isArray(k.paths) && k.paths.length > 0 && isTexts(k.paths))
		)
			bad("paths must be a list of paths");
		if (k.views !== undefined) {
			const p = viewSetProblem(k.views);
			if (p) bad(`views: ${p}`);
			else if (k.views.diff?.includes("since") && k.earlier === undefined)
				bad("the since view needs an earlier patch set");
		}
		if (k.expect !== undefined) {
			if (!Array.isArray(k.expect)) bad("expect must be an array");
			else
				k.expect.forEach((e, j) => {
					const p = expectationProblem(e, k);
					if (p) bad(`expect[${j}]: ${p}`);
				});
		}
		if (k.tags !== undefined && !isTexts(k.tags)) bad("tags must be strings");
		if (k.note !== undefined && typeof k.note !== "string")
			bad("note must be a string");
	});
	return out;
}

/* ------------------------------------------------------------------ */
/* Replay                                                             */
/* ------------------------------------------------------------------ */

/** One file of one view, as the page has it. */
export interface DrawnFile {
	path: string;
	hunks: DisplayHunk[];
	/** The since view's pieces by first line; null in the full diff. */
	pieces: Map<DiffLine, SincePiece> | null;
	/** Whitespace-only clusters (full diff) by key. */
	wsOnly: ReadonlySet<string>;
	/** The since view: removed lines whose earlier line held a mark. */
	marked: ReadonlySet<DiffLine>;
	/** Why the file has no rows (not in this comparison, no change since). */
	none?: string;
	prose: boolean;
	/**
	 * The since view: the head's clusters under the marks the answer
	 * carried into them (whole or by line), what each piece's state reads
	 * from (pieceState over its own lines), as the page's controls show it.
	 */
	clusters?: ReadonlyMap<string, ClusterView>;
}

/** A hunk drawn: its layout and word marks. */
export interface DrawnHunk {
	hunk: DisplayHunk;
	layout: HunkLayout;
	words: Map<DiffLine, readonly (readonly [number, number])[]>;
}

/** Every word mark of a hunk, done now (no render budget). */
async function wordsOf(
	layout: HunkLayout,
	prose: boolean,
): Promise<DrawnHunk["words"]> {
	for (;;) {
		const w = hunkWords(layout.items, prose);
		if (w.later.length === 0) return w.marks;
		await new Promise<void>((done) => {
			const cancel = requestMarks(w.later, prose, () => {
				cancel();
				done();
			});
		});
	}
}

export async function drawHunks(
	file: DrawnFile,
	view: View,
): Promise<DrawnHunk[]> {
	const out: DrawnHunk[] = [];
	for (const hunk of file.hunks) {
		const layout = hunkLayout(
			hunk.lines,
			view.ignoreWhitespace,
			view.layout,
			file.pieces,
		);
		out.push({ hunk, layout, words: await wordsOf(layout, file.prose) });
	}
	return out;
}

function git(repo: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	}).trim();
}

const revParse = (repo: string, rev: string) =>
	git(repo, "rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`);

/** The earlier patch set's states under `marks`. */
export function statesOf(
	snapshot: Snapshot,
	marks: EarlierMarks,
): Map<string, StateEntry> {
	const states = new Map<string, StateEntry>();
	if (marks === "none") return states;
	for (const file of snapshot.files) {
		const ranges = marks === "all" ? null : (marks.lines[file.path] ?? []);
		for (const c of file.clusters) {
			if (ranges === null) {
				states.set(c.key, { state: "reviewed" });
				continue;
			}
			const lines: number[] = [];
			c.added.forEach((_, i) => {
				const n = c.newStart + i;
				if (ranges.some(([a, b]) => a <= n && n <= b)) {
					const at = lineIndex(c, { kind: "add", newNo: n });
					if (at !== undefined) lines.push(at);
				}
			});
			if (lines.length === 0) continue;
			if (lines.length === c.lines) {
				states.set(c.key, { state: "reviewed" });
				continue;
			}
			const r: LineRanges = [];
			for (const i of lines) {
				const last = r[r.length - 1];
				if (last && last[1] === i) last[1] = i + 1;
				else r.push([i, i + 1]);
			}
			states.set(c.key, { state: "unreviewed", lines: r });
		}
	}
	return states;
}

/** The earlier patch set's new-side lines that held a mark, by path. */
function markedLines(
	snapshot: Snapshot,
	states: ReadonlyMap<string, StateEntry>,
): Map<string, Set<number>> {
	const out = new Map<string, Set<number>>();
	for (const file of snapshot.files) {
		const set = new Set<number>();
		for (const c of file.clusters) {
			const s = states.get(c.key);
			if (!s || c.kind !== "lines") continue;
			const ranges =
				s.state === "reviewed" ? all(c.lines) : [...(s.lines ?? [])];
			c.added.forEach((_, i) => {
				const at = c.removed.length + i;
				if (ranges.some(([a, b]) => a <= at && at < b)) set.add(c.newStart + i);
			});
		}
		out.set(file.path, set);
	}
	return out;
}

/** Builds and caches what several cases share (snapshots, traces). */
export class Replayer {
	readonly #snapshots = new Map<string, Promise<Snapshot>>();
	readonly #traced = new Map<string, Promise<Traced>>();
	constructor(
		readonly repo: string,
		readonly base?: string,
	) {}

	snapshot(base: string, head: string): Promise<Snapshot> {
		const key = `${base} ${head}`;
		let s = this.#snapshots.get(key);
		if (!s) {
			s = buildSnapshot(this.repo, base, head);
			this.#snapshots.set(key, s);
		}
		return s;
	}

	#ends(c: DiffCase, rev: string) {
		const head = revParse(this.repo, rev);
		const baseRev = c.base ?? this.base;
		if (baseRev === undefined) throw new Error(`${c.id}: no base`);
		const base = git(
			this.repo,
			"merge-base",
			"--end-of-options",
			head,
			revParse(this.repo, baseRev),
		);
		return { base, head };
	}

	async files(c: DiffCase, diff: DiffKind): Promise<DrawnFile[]> {
		const to = this.#ends(c, c.head);
		const target = await this.snapshot(to.base, to.head);
		const ownPaths = c.paths ?? target.files.map((f) => f.path);
		if (diff === "full") {
			const paths = ownPaths;
			return Promise.all(
				paths.map(async (path): Promise<DrawnFile> => {
					const index = target.files.findIndex((f) => f.path === path);
					const file = target.files[index];
					const empty = {
						path,
						hunks: [],
						pieces: null,
						wsOnly: new Set<string>(),
						marked: new Set<DiffLine>(),
						prose: proseFile(path),
					};
					if (!file) return { ...empty, none: "not in this comparison" };
					if (file.binary) return { ...empty, none: "binary" };
					if (file.submodule) return { ...empty, none: "submodule" };
					const { hunks } = await loadFileHunks(this.repo, target, index, {
						headings: false,
					});
					return {
						...empty,
						hunks,
						wsOnly: new Set(
							file.clusters.filter((k) => k.whitespaceOnly).map((k) => k.key),
						),
					};
				}),
			);
		}
		if (c.earlier === undefined) throw new Error(`${c.id}: no earlier`);
		const from = this.#ends(c, c.earlier);
		const s1 = await this.snapshot(from.base, from.head);
		const states = statesOf(s1, c.marks ?? "none");
		const since: SincePatchset = {
			number: 1,
			revision: s1.revision,
			mergeBase: s1.base,
			head: s1.head,
			startedAt: 0,
			since: null,
			shape: null,
			baseBranch: "main",
			interdiff: null,
			snapshot: s1,
			states,
		};
		const goal = { ...target, baseBranch: "main" };
		const tkey = `${s1.revision} ${target.revision}`;
		let traced = this.#traced.get(tkey);
		if (!traced) {
			// The trace is state-free: one per pair of snapshots.
			traced = traceRereview(this.repo, since, [], goal);
			this.#traced.set(tkey, traced);
		}
		const t = await traced;
		const { answer, sources } = answerRereview(t, since, [], goal);
		const markedAt = markedLines(s1, states);
		// Default: the page's list, the target's files and the answer's (a
		// file the head reverted since is only the answer's).
		const paths = c.paths ?? [
			...new Set([...ownPaths, ...answer.files.map((f) => f.path)]),
		];
		return paths.map((path): DrawnFile => {
			const entry = answer.files.find((f) => f.path === path);
			const empty = {
				path,
				hunks: [],
				pieces: null,
				wsOnly: new Set<string>(),
				marked: new Set<DiffLine>(),
				prose: proseFile(path),
			};
			if (!entry) return { ...empty, none: "not in this comparison" };
			const got = interdiffFileHunks(t, target, answer, entry.index, sources);
			if (got.hunks.length === 0) {
				const level = (got.pieces ?? []).flatMap((p) => p.file ?? []);
				return {
					...empty,
					none: level.length
						? `file level: ${level.join(", ")}`
						: "no change since",
				};
			}
			const was = markedAt.get(path) ?? new Set<number>();
			const marked = new Set<DiffLine>();
			for (const h of got.hunks) {
				for (const l of h.lines) {
					if (l.kind === "del" && l.oldNo !== undefined && was.has(l.oldNo))
						marked.add(l);
				}
			}
			const clusters = carriedClusters(
				target.files.find((f) => f.path === path)?.clusters ?? [],
				answer,
			);
			return {
				...empty,
				hunks: got.hunks,
				pieces: piecesByFirstLine(got.hunks, got.pieces ?? []),
				marked,
				clusters,
			};
		});
	}
}

/* ------------------------------------------------------------------ */
/* Rendering                                                          */
/* ------------------------------------------------------------------ */

/** What a view of a file shows, counted (the comparison's hints). */
export interface Stats {
	rows: number;
	runs: number;
	/** Pairs and groups (a `~` row with both sides is a pair). */
	pairs: number;
	/** Pairs drawn apart: in two runs, or (side by side) on two rows. */
	apart: number;
	tildeTwo: number;
	tildeOne: number;
	groups: number;
	/** Lines with word marks. */
	marked: number;
	/** Changed lines not drawn exactly once (principle 2: must be 0). */
	lost: number;
	/** Since view: changed lines in a piece that reads reviewed or crossed off before any tick. */
	readMarked: number;
}

const zero = (): Stats => ({
	rows: 0,
	runs: 0,
	pairs: 0,
	apart: 0,
	tildeTwo: 0,
	tildeOne: 0,
	groups: 0,
	marked: 0,
	lost: 0,
	readMarked: 0,
});

export const addStats = (a: Stats, b: Stats): Stats => {
	const out = zero();
	for (const k of Object.keys(out) as (keyof Stats)[]) out[k] = a[k] + b[k];
	return out;
};

/** Word marks as ⟦…⟧ around the marked text; a tab as ⇥. */
export function markText(
	text: string,
	marks?: readonly (readonly [number, number])[],
): string {
	const shown = (s: string) => s.replaceAll("\t", "⇥");
	if (!marks || marks.length === 0) return shown(text);
	let out = "";
	let at = 0;
	for (const [from, to] of [...marks].sort((a, b) => a[0] - b[0])) {
		if (from < at) continue;
		out += `${shown(text.slice(at, from))}⟦${shown(text.slice(from, to))}⟧`;
		at = to;
	}
	return out + shown(text.slice(at));
}

const num = (n: number | undefined, w = 4) =>
	(n === undefined ? "" : String(n)).padStart(w);

/** Each line of a pair or group, and its partner(s). */
interface Links {
	partner: Map<DiffLine, DiffLine>;
	group: Map<DiffLine, GroupSpan>;
	runOf: Map<DiffLine, number>;
}

function linksOf(d: DrawnHunk): Links {
	const partner = new Map<DiffLine, DiffLine>();
	for (const [a, b] of d.layout.items.pairs) {
		partner.set(a, b);
		partner.set(b, a);
	}
	const runOf = new Map<DiffLine, number>();
	d.layout.runs.forEach((run, r) => {
		for (const row of run.rows) {
			if (row.kind === "line") runOf.set(row.line, r);
			else {
				if (row.del) runOf.set(row.del, r);
				if (row.add) runOf.set(row.add, r);
				if (row.del && row.add) {
					partner.set(row.del, row.add);
					partner.set(row.add, row.del);
				}
			}
		}
	});
	return { partner, group: new Map(d.layout.groups), runOf };
}

const sign = (l: DiffLine) =>
	l.kind === "del" ? "-" : l.kind === "add" ? "+" : " ";
const ownNo = (l: DiffLine) => (l.kind === "del" ? l.oldNo : l.newNo);
const ref = (l: DiffLine) => `${sign(l)}${ownNo(l) ?? "?"}`;

/** The run's heading: its cluster or piece, and the whitespace-only fold. */
/**
 * The head's clusters as the page shows them in the since view before
 * any tick: unreviewed, under the answer's carries laid over them by the
 * page's own code (overlayCarries: a carried cluster's state, a reworked
 * or new one's line carries, fail closed on anything malformed).
 */
export function carriedClusters(
	clusters: readonly Cluster[],
	answer: RereviewAnswer,
): Map<string, ClusterView> {
	const view = {
		files: [
			{
				clusters: clusters.map(
					(c): ClusterView => ({ ...c, state: "unreviewed" }),
				),
			},
		],
	} as unknown as ReviewView;
	const laid = overlayCarries(view, answer).files[0]?.clusters ?? [];
	return new Map(laid.map((c) => [c.key, c]));
}

/**
 * The state a piece's controls show before anything is ticked at the
 * head, by the page's own code (pieceMark, no since mark yet): its
 * cluster's carried marks over the lines it owns, and whatever else the
 * build's rule asks (e.g. a piece's `rest` on the since mark); a
 * since-only piece starts unreviewed. A piece whose cluster the view
 * doesn't list reads unreviewed, as the page shows it.
 */
export function pieceReads(
	file: DrawnFile,
	piece: SincePiece,
): "reviewed" | "crossed-off" | "unreviewed" {
	const shown = pieceMark(piece, {
		clusters: file.clusters ?? new Map(),
		since: 1,
		path: file.path,
		sinceMarks: [],
		onToggle: () => {},
		onCrossOff: () => {},
	});
	return shown?.cluster.state ?? "unreviewed";
}

function runHeading(
	file: DrawnFile,
	run: HunkLayout["runs"][number],
	ignoreWhitespace: boolean,
	ordinal: (key: string) => number,
	pieceNo: (p: SincePiece) => number,
): string | null {
	const first = run.lines[0];
	const piece = file.pieces && first ? file.pieces.get(first) : undefined;
	// A context run has none; a since-only piece of lines no cluster keys
	// (a base line put back) does.
	if (run.key === undefined && !piece) return null;
	const parts: string[] = [];
	let wsOnly: boolean;
	if (file.pieces) {
		if (piece) {
			parts.push(`piece ${pieceNo(piece)}`);
			parts.push(
				piece.owns
					? `of cluster ${ordinal(piece.key ?? run.key ?? "")}, owns ${size(piece.owns)}`
					: "since only",
			);
			// A build whose pieces carry lines none of the cluster's, marked
			// on the since mark with it (CAR-429's `rest`): how many.
			const rest = (piece as { rest?: { old: LineRanges; new: LineRanges } })
				.rest;
			if (rest) parts.push(`rest ${size(rest.old) + size(rest.new)}`);
			if (piece.kind) parts.push(piece.kind);
			const state = pieceReads(file, piece);
			if (state !== "unreviewed") parts.push(`reads ${state}`);
		} else parts.push(`cluster ${ordinal(run.key ?? "")} (no piece)`);
		wsOnly = piece?.whitespaceOnly === true;
	} else {
		const key = run.key ?? "";
		parts.push(`cluster ${ordinal(key)}`);
		wsOnly = file.wsOnly.has(key);
	}
	if (wsOnly)
		parts.push(
			ignoreWhitespace
				? `whitespace only, folded: ${foldLabel(run)}`
				: "whitespace only",
		);
	return `── ${parts.join(", ")} ──`;
}

/** A fold's count as the page's button says it ("N lines", foldedLines). */
const foldLabel = (run: { lines: DiffLine[] }) => {
	const n = foldedLines(run);
	return `${n} ${n === 1 ? "line" : "lines"}`;
};

/** Whether Ignore whitespace folds a run: a whitespace-only piece (since view) or cluster (full diff). */
function folds(
	file: DrawnFile,
	run: HunkLayout["runs"][number],
	ignoreWhitespace: boolean,
): boolean {
	if (!ignoreWhitespace) return false;
	if (file.pieces) {
		const first = run.lines[0];
		const piece = first ? file.pieces.get(first) : undefined;
		return piece?.whitespaceOnly === true;
	}
	return run.key !== undefined && file.wsOnly.has(run.key);
}

/**
 * A file of a view as text, row by row as the reviewer sees it, and its
 * counts. Unified: `-`/`+`/` ` rows, `~` a whitespace-only row (two-sided,
 * or `~-`/`~+` one-sided), old and new numbers, `✓` a removed line that
 * held a mark at the earlier patch set, ⟦…⟧ word marks, `⇄±N` a line's
 * partner (`apart` when drawn in another run), `{…}` a split or joined
 * group. Side by side: one row per line of the table, old │ new.
 */
export async function renderFile(
	file: DrawnFile,
	view: View,
	/** The hunks as drawn (default drawHunks'): a test's stand-in. */
	drawn?: DrawnHunk[],
): Promise<{ text: string; stats: Stats }> {
	const stats = zero();
	if (file.none) return { text: `(${file.none})`, stats };
	const out: string[] = [];
	const keys = new Map<string, number>();
	const ordinal = (key: string) => {
		let n = keys.get(key);
		if (n === undefined) {
			n = keys.size + 1;
			keys.set(key, n);
		}
		return n;
	};
	const pieceNos = new Map<SincePiece, number>();
	const pieceNo = (p: SincePiece) => {
		let n = pieceNos.get(p);
		if (n === undefined) {
			n = pieceNos.size + 1;
			pieceNos.set(p, n);
		}
		return n;
	};
	for (const d of drawn ?? (await drawHunks(file, view))) {
		const h = d.hunk;
		out.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`);
		const links = linksOf(d);
		const seen = new Map<DiffLine, number>();
		const see = (l?: DiffLine) => {
			if (l && l.kind !== "context") seen.set(l, (seen.get(l) ?? 0) + 1);
		};
		const tick = (l?: DiffLine) => (l && file.marked.has(l) ? "✓" : " ");
		const tail = (l: DiffLine | undefined, row?: SideRow) => {
			if (!l) return "";
			const bits: string[] = [];
			const g = links.group.get(l);
			if (g) bits.push(`{${g.label}${g.at === "first" ? "" : ` ${g.at}`}}`);
			const p = links.partner.get(l);
			const onRow = row?.kind === "pair" && (row.del === p || row.add === p);
			if (p && !onRow && !(row?.kind === "pair" && row.ws)) {
				const apart = links.runOf.get(p) !== links.runOf.get(l);
				bits.push(`⇄${ref(p)}${apart ? " apart" : ""}`);
			}
			return bits.length ? `  ${bits.join(" ")}` : "";
		};
		// Pairs and groups, and which are drawn apart.
		const pairsSeen = new Set<DiffLine>();
		for (const [a, b] of links.partner) {
			if (a.kind !== "del" || pairsSeen.has(a)) continue;
			pairsSeen.add(a);
			stats.pairs++;
			if (links.runOf.get(a) !== links.runOf.get(b)) stats.apart++;
		}
		stats.groups += d.layout.items.groups.length;
		stats.pairs += d.layout.items.groups.length;
		stats.marked += d.words.size;
		// Side by side: one column width for the hunk (at most 80).
		const cell = (l: DiffLine | undefined, ws: boolean) =>
			l
				? `${num(l.kind === "add" ? l.newNo : l.oldNo)} ${ws ? "~" : sign(l)}${tick(l)}${markText(l.text, d.words.get(l))}`
				: "";
		const cellNew = (l: DiffLine) => `${num(l.newNo)}  ${markText(l.text)}`;
		const width = Math.min(
			80,
			Math.max(
				0,
				...d.layout.runs.flatMap((run) =>
					(run.side ?? []).map((r) =>
						r.kind === "context"
							? cell(r.line, false).length
							: cell(r.del, r.ws).length,
					),
				),
			),
		);
		for (const run of d.layout.runs) {
			stats.runs += run.key === undefined ? 0 : 1;
			const runPiece =
				file.pieces && run.lines[0] ? file.pieces.get(run.lines[0]) : undefined;
			if (runPiece && pieceReads(file, runPiece) !== "unreviewed")
				stats.readMarked += run.lines.filter(
					(l) => l.kind !== "context",
				).length;
			const heading = runHeading(
				file,
				run,
				view.ignoreWhitespace,
				ordinal,
				pieceNo,
			);
			if (heading) out.push(heading);
			if (run.side) {
				for (const r of run.side) {
					stats.rows++;
					if (r.kind === "context") {
						const c = cell(r.line, false);
						out.push(`${c.padEnd(width)} │ ${cellNew(r.line)}`);
						continue;
					}
					see(r.del);
					see(r.add);
					if (r.ws) {
						if (r.del && r.add) stats.tildeTwo++;
						else stats.tildeOne++;
					} else {
						// A pair split over two rows of one run counts as apart
						// too (one in two runs is counted already).
						const p = r.del && links.partner.get(r.del);
						if (
							r.del &&
							p &&
							r.add !== p &&
							!links.group.has(r.del) &&
							links.runOf.get(p) === links.runOf.get(r.del)
						)
							stats.apart++;
					}
					const left = cell(r.del, r.ws);
					const right = cell(r.add, r.ws);
					// A group's label once per row.
					const a = tail(r.del, r);
					const b = tail(r.add, r);
					const notes = a && b === a ? a : `${a}${b}`;
					out.push(`${left.padEnd(width)} │ ${right}${notes}`.trimEnd());
				}
				continue;
			}
			for (const r of run.rows) {
				stats.rows++;
				out.push(unifiedRow(r, d, file, tail));
				if (r.kind === "ws") {
					see(r.del);
					see(r.add);
					if (r.del && r.add) stats.tildeTwo++;
					else stats.tildeOne++;
				} else see(r.line);
			}
		}
		for (const l of h.lines) {
			if (l.kind !== "context" && seen.get(l) !== 1) stats.lost++;
		}
	}
	return { text: out.join("\n"), stats };
}

function unifiedRow(
	r: DiffRow,
	d: DrawnHunk,
	file: DrawnFile,
	tail: (l: DiffLine | undefined) => string,
): string {
	const tick = (l?: DiffLine) => (l && file.marked.has(l) ? "✓" : " ");
	if (r.kind === "ws") {
		const g = r.del && r.add ? "~ " : r.del ? "~-" : "~+";
		const shown = (r.add ?? r.del) as DiffLine;
		return `${g}${num(r.del?.oldNo)}${num(r.add?.newNo)}${tick(r.del)}│ ${markText(shown.text)}${r.del && r.add ? "" : tail(shown)}`;
	}
	const l = r.line;
	return `${sign(l)} ${num(l.oldNo)}${num(l.newNo)}${tick(l)}│ ${markText(l.text, d.words.get(l))}${tail(l)}`;
}

/* ------------------------------------------------------------------ */
/* Expectations                                                       */
/* ------------------------------------------------------------------ */

export interface Checked {
	/** The expectation's index in the case. */
	index: number;
	view: string;
	ok: boolean;
	/** What was found, in a few words. */
	detail: string;
	/** `known-bad:CAR-NNN`'s ticket, when tagged. */
	knownBad?: string;
	kind: "pair" | "noPair" | "tilde" | "words" | "folded";
	note?: string;
}

const kindOf = (e: Expectation): Checked["kind"] =>
	"pair" in e
		? "pair"
		: "noPair" in e
			? "noPair"
			: "tilde" in e
				? "tilde"
				: "folded" in e
					? "folded"
					: "words";

/** Judges one expectation against one drawn file. */
export async function check(
	e: Expectation,
	file: DrawnFile,
	view: View,
): Promise<{ ok: boolean; detail: string }> {
	const hunks = await drawHunks(file, view);
	const find = (kind: "del" | "add", n: number) => {
		for (const d of hunks) {
			const l = d.hunk.lines.find(
				(x) => x.kind === kind && (kind === "del" ? x.oldNo : x.newNo) === n,
			);
			if (l) return { d, l };
		}
		return undefined;
	};
	if ("folded" in e) {
		const f = e.folded;
		const at =
			f.old !== undefined ? find("del", f.old) : find("add", f.new as number);
		const name = f.old !== undefined ? `-${f.old}` : `+${f.new}`;
		if (!at) return { ok: false, detail: `${name} not in the diff` };
		const run = at.d.layout.runs.find((r) => r.lines.includes(at.l));
		if (!run || !folds(file, run, view.ignoreWhitespace))
			return { ok: false, detail: `${name} not folded` };
		const said = foldLabel(run);
		return {
			ok: foldedLines(run) === f.lines,
			detail: `folded: ${said}`,
		};
	}
	if ("words" in e) {
		const w = e.words;
		const at =
			w.old !== undefined ? find("del", w.old) : find("add", w.new as number);
		if (!at)
			return {
				ok: false,
				detail: `${w.old !== undefined ? `-${w.old}` : `+${w.new}`} not in the diff`,
			};
		const marks = at.d.words.get(at.l) ?? [];
		const i = at.l.text.indexOf(w.text);
		if (i < 0) return { ok: false, detail: `"${w.text}" not in the line` };
		for (let k = i; k < i + w.text.length; k++) {
			if (!marks.some(([a, b]) => a <= k && k < b))
				return {
					ok: false,
					detail: marks.length
						? `marked: ${markText(at.l.text, marks)}`
						: "no word marks",
				};
		}
		return { ok: true, detail: markText(at.l.text, marks) };
	}
	const [o, n] = "pair" in e ? e.pair : "noPair" in e ? e.noPair : e.tilde;
	const del = find("del", o);
	const add = find("add", n);
	if (!del || !add) {
		const missing = [!del && `-${o}`, !add && `+${n}`].filter(Boolean);
		return { ok: false, detail: `${missing.join(", ")} not in the diff` };
	}
	if (del.d !== add.d) {
		const ok = "noPair" in e;
		return { ok, detail: "in two hunks" };
	}
	const d = del.d;
	const links = linksOf(d);
	const g = links.group.get(del.l);
	const grouped = g !== undefined && links.group.get(add.l)?.group === g.group;
	const paired = links.partner.get(del.l) === add.l;
	const linked = paired || grouped;
	if ("noPair" in e)
		return {
			ok: !linked,
			detail: linked ? (grouped ? "grouped" : "paired") : "not paired",
		};
	const wsRow = d.layout.runs.some((run) =>
		run.rows.some((r) => r.kind === "ws" && r.del === del.l && r.add === add.l),
	);
	if ("tilde" in e)
		return {
			ok: wsRow,
			detail: wsRow
				? "one ~ row"
				: d.layout.runs.some((run) =>
							run.rows.some(
								(r) => r.kind === "ws" && (r.del === del.l || r.add === add.l),
							),
						)
					? "two one-sided ~ rows"
					: linked
						? "paired, not a ~ row"
						: "not paired",
		};
	if (!linked) {
		const p = links.partner.get(del.l);
		return {
			ok: false,
			detail: p ? `-${o} pairs with ${ref(p)}` : `-${o} unpaired`,
		};
	}
	const sameRun = links.runOf.get(del.l) === links.runOf.get(add.l);
	if (!sameRun) return { ok: false, detail: "paired, drawn apart (two runs)" };
	if (view.layout === "side-by-side" && !grouped) {
		const together = d.layout.runs.some((run) =>
			run.side?.some(
				(r) => r.kind === "pair" && r.del === del.l && r.add === add.l,
			),
		);
		if (!together) return { ok: false, detail: "paired, on two rows" };
	}
	return { ok: true, detail: grouped ? "grouped" : wsRow ? "~ row" : "paired" };
}

/* ------------------------------------------------------------------ */
/* Run                                                                */
/* ------------------------------------------------------------------ */

export interface CaseRun {
	id: string;
	tags: string[];
	note?: string;
	/** Each view's rows as text (all its paths), by viewId. */
	views: Record<string, string>;
	stats: Record<string, Stats>;
	checks: Checked[];
	/** Why the case couldn't be replayed. */
	error?: string;
}

export interface DiffRun {
	version: 1;
	cases: CaseRun[];
}

const knownBadOf = (tags: readonly string[]) =>
	tags.find((t) => t.startsWith("known-bad:"))?.slice("known-bad:".length);

export async function replayCase(
	c: DiffCase,
	replayer: Replayer,
): Promise<CaseRun> {
	const out: CaseRun = {
		id: c.id,
		tags: c.tags ?? [],
		...(c.note ? { note: c.note } : {}),
		views: {},
		stats: {},
		checks: [],
	};
	try {
		const byDiff = new Map<DiffKind, DrawnFile[]>();
		for (const view of viewsOf(c)) {
			let files = byDiff.get(view.diff);
			if (!files) {
				files = await replayer.files(c, view.diff);
				byDiff.set(view.diff, files);
			}
			const id = viewId(view);
			const texts: string[] = [];
			let stats = zero();
			for (const f of files) {
				const r = await renderFile(f, view);
				texts.push(files.length > 1 ? `=== ${f.path} ===\n${r.text}` : r.text);
				stats = addStats(stats, r.stats);
			}
			out.views[id] = texts.join("\n");
			out.stats[id] = stats;
			for (const [index, e] of (c.expect ?? []).entries()) {
				if (!matches(view, e.views)) continue;
				const path = e.path ?? (c.paths?.[0] as string);
				const file = files.find((f) => f.path === path);
				const tags = [...(c.tags ?? []), ...(e.tags ?? [])];
				const knownBad = knownBadOf(tags);
				const result = file
					? await check(e, file, view)
					: { ok: false, detail: `${path} not drawn` };
				out.checks.push({
					index,
					view: id,
					...result,
					kind: kindOf(e),
					...(knownBad ? { knownBad } : {}),
					...(e.note ? { note: e.note } : {}),
				});
			}
		}
	} catch (error) {
		out.error = error instanceof Error ? error.message : String(error);
	}
	return out;
}

export async function replayCorpus(
	corpus: DiffCorpus,
	repo: string,
	only?: string,
): Promise<DiffRun> {
	const replayer = new Replayer(repo, corpus.base);
	const cases: CaseRun[] = [];
	for (const c of corpus.cases) {
		if (only && !c.id.startsWith(only)) continue;
		cases.push(await replayCase(c, replayer));
	}
	return { version: 1, cases };
}

/* ------------------------------------------------------------------ */
/* Report and comparison                                              */
/* ------------------------------------------------------------------ */

export type Verdict = "improved" | "worse" | "unclear" | "unlabelled";

/** A case whose rows changed between two runs. */
export interface Change {
	id: string;
	verdict: Verdict;
	/** Why, from its expectations (or a human label). */
	why: string;
	tags: string[];
	note?: string;
	/** The views whose rows changed: before and after. */
	views: { view: string; before: string; after: string }[];
	statsBefore: Stats;
	statsAfter: Stats;
	/** Why the case couldn't be replayed, in each run. */
	errorBefore?: string;
	errorAfter?: string;
}

const sumStats = (r: Record<string, Stats>) =>
	Object.values(r).reduce(addStats, zero());

/** Every case whose rows changed, judged by its expectations. */
export function compareRuns(run: DiffRun, previous: DiffRun): Change[] {
	const before = new Map(previous.cases.map((c) => [c.id, c]));
	const out: Change[] = [];
	for (const c of run.cases) {
		const b = before.get(c.id);
		if (!b) continue;
		const views = Object.keys(c.views)
			.filter((v) => b.views[v] !== undefined && b.views[v] !== c.views[v])
			.map((v) => ({
				view: v,
				before: b.views[v] as string,
				after: c.views[v] as string,
			}));
		const statsBefore = sumStats(b.stats);
		const statsAfter = sumStats(c.stats);
		const errorBefore = b.error;
		const errorAfter = c.error;
		if (
			views.length === 0 &&
			(errorBefore ?? "") === (errorAfter ?? "") &&
			statsBefore.lost === statsAfter.lost
		)
			continue;
		const was = new Map(b.checks.map((k) => [`${k.index} ${k.view}`, k.ok]));
		const fixed: string[] = [];
		const broke: string[] = [];
		for (const k of c.checks) {
			const old = was.get(`${k.index} ${k.view}`);
			if (old === false && k.ok) fixed.push(`#${k.index} ${k.view}`);
			if (old === true && !k.ok) broke.push(`#${k.index} ${k.view}`);
		}
		// A case that now fails to replay, or that draws a line not once
		// (principle 2), is worse whatever its expectations say.
		const hard: [Verdict, string] | null =
			errorAfter !== undefined && errorBefore === undefined
				? ["worse", `now fails to replay: ${errorAfter}`]
				: errorBefore !== undefined && errorAfter === undefined
					? ["improved", "replays again"]
					: statsAfter.lost > statsBefore.lost
						? ["worse", `lost lines ${statsBefore.lost}→${statsAfter.lost}`]
						: statsAfter.lost < statsBefore.lost
							? [
									"improved",
									`lost lines ${statsBefore.lost}→${statsAfter.lost}`,
								]
							: null;
		const verdict: Verdict = hard
			? hard[0]
			: c.checks.length === 0
				? "unlabelled"
				: fixed.length > 0 && broke.length === 0
					? "improved"
					: broke.length > 0 && fixed.length === 0
						? "worse"
						: "unclear";
		const why = hard
			? hard[1]
			: verdict === "unlabelled"
				? ""
				: [
						fixed.length ? `now passes ${fixed.join(", ")}` : "",
						broke.length ? `now fails ${broke.join(", ")}` : "",
						!fixed.length && !broke.length ? "no expectation changed" : "",
					]
						.filter(Boolean)
						.join("; ");
		out.push({
			id: c.id,
			verdict,
			why,
			tags: c.tags,
			...(c.note ? { note: c.note } : {}),
			views,
			statsBefore,
			statsAfter,
			...(errorBefore !== undefined ? { errorBefore } : {}),
			...(errorAfter !== undefined ? { errorAfter } : {}),
		});
	}
	return out;
}

/** The expectations' tally: passing, failing (regressions) and tracked. */
export function tally(run: DiffRun) {
	let pass = 0;
	let fail = 0;
	let knownBad = 0;
	let knownBadPassing = 0;
	for (const c of run.cases) {
		for (const k of c.checks) {
			if (k.knownBad) k.ok ? knownBadPassing++ : knownBad++;
			else k.ok ? pass++ : fail++;
		}
	}
	return { pass, fail, knownBad, knownBadPassing };
}

/** Changed lines not drawn exactly once, over every case and view (must be 0). */
export const lostLines = (run: DiffRun): number =>
	run.cases.reduce(
		(n, c) => n + Object.values(c.stats).reduce((m, s) => m + s.lost, 0),
		0,
	);

/** How many cases both runs had. */
export const comparedCount = (run: DiffRun, previous: DiffRun): number => {
	const ids = new Set(previous.cases.map((c) => c.id));
	return run.cases.filter((c) => ids.has(c.id)).length;
};

/** The printed report. */
export function report(
	run: DiffRun,
	options: { previous?: DiffRun; quiet?: boolean } = {},
): string {
	const out: string[] = [];
	for (const c of run.cases) {
		if (!options.quiet) {
			out.push(`#### ${c.id}${c.tags.length ? ` [${c.tags.join(", ")}]` : ""}`);
			if (c.error) out.push(`  error: ${c.error}`);
			for (const [v, text] of Object.entries(c.views)) {
				out.push(`--- ${v}`, text);
			}
		} else if (c.error) out.push(`${c.id}: error: ${c.error}`);
		for (const k of c.checks) {
			if (options.quiet && k.ok && !k.knownBad) continue;
			const state = k.ok
				? k.knownBad
					? `PASS (known-bad ${k.knownBad}: fixed?)`
					: "pass"
				: k.knownBad
					? `known-bad ${k.knownBad}`
					: "FAIL";
			out.push(
				`  ${c.id} #${k.index} ${k.kind} ${k.view}: ${state} (${k.detail})${k.note ? ` ${k.note}` : ""}`,
			);
		}
		// Principle 2: always said, quiet or not.
		for (const [v, s] of Object.entries(c.stats)) {
			if (s.lost > 0)
				out.push(
					`  ${c.id} ${v}: LOST ${s.lost} line(s) not drawn exactly once`,
				);
		}
	}
	const t = tally(run);
	const errors = run.cases.filter((c) => c.error).length;
	const lost = lostLines(run);
	out.push(
		`${run.cases.length} case(s)${errors ? `, ${errors} error(s)` : ""}: expectations ${t.pass} pass, ${t.fail} fail, ${t.knownBad} known-bad (tracked), ${t.knownBadPassing} known-bad now passing; ${lost} lost line(s)`,
	);
	if (options.previous) {
		const changes = compareRuns(run, options.previous);
		const by = (v: Verdict) => changes.filter((c) => c.verdict === v).length;
		out.push(
			`compared: ${comparedCount(run, options.previous)} case(s), ${changes.length} changed (improved ${by("improved")}, worse ${by("worse")}, unclear ${by("unclear")}, unlabelled ${by("unlabelled")})`,
		);
		for (const ch of changes) {
			out.push(`== ${ch.id}: ${ch.verdict}${ch.why ? ` (${ch.why})` : ""}`);
			if (ch.errorBefore !== undefined)
				out.push(`--- error before: ${ch.errorBefore}`);
			if (ch.errorAfter !== undefined)
				out.push(`--- error after: ${ch.errorAfter}`);
			for (const v of ch.views) {
				out.push(
					`--- ${v.view} before`,
					v.before,
					`--- ${v.view} after`,
					v.after,
				);
			}
		}
	}
	return out.join("\n");
}

/**
 * Human labels for a comparison's cases (`--labels`): id → verdict, why,
 * and `featured` (shown first and open in the page; with any, the other
 * improved cases start collapsed).
 */
export type Labels = Record<
	string,
	{ verdict: Verdict; why?: string; featured?: boolean }
>;

const USAGE =
	"Usage: pnpm score-diff <corpus.json> [--repo <dir>] [--out <dir>] [--compare <previous score-diff.json>] [--html <file>] [--labels <labels.json>] [--only <id prefix>] [--quiet]";

/**
 * The CLI: 0 when it ran, 1 when it ran and some changed line wasn't drawn
 * exactly once (principle 2), 2 when it couldn't run.
 */
export async function main(argv: string[]): Promise<number> {
	let parsedArgs: ReturnType<typeof parseCli>;
	try {
		parsedArgs = parseCli(argv);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		console.error(USAGE);
		return 2;
	}
	const { values, positionals } = parsedArgs;
	const [file, ...extra] = positionals;
	if (!file || extra.length) {
		console.error(USAGE);
		return 2;
	}
	if (values.html && !values.compare) {
		console.error("--html needs --compare");
		return 2;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		console.error(
			`${file}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 2;
	}
	const problems = corpusProblems(parsed);
	if (problems.length) {
		for (const p of problems) console.error(`${file}: ${p}`);
		return 2;
	}
	const corpus = parsed as DiffCorpus;
	const repoDir = values.repo ?? corpus.repo;
	if (!repoDir) {
		console.error("no repository: give --repo or the corpus's repo");
		return 2;
	}
	const repo = resolve(
		values.repo ? process.cwd() : dirname(resolve(file)),
		repoDir,
	);
	let previous: DiffRun | undefined;
	let labels: Labels = {};
	try {
		if (values.compare)
			previous = JSON.parse(readFileSync(values.compare, "utf8")) as DiffRun;
		if (values.labels)
			labels = JSON.parse(readFileSync(values.labels, "utf8")) as Labels;
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 2;
	}
	let run: DiffRun;
	try {
		run = await replayCorpus(corpus, repo, values.only);
	} finally {
		killDetachedGits();
	}
	if (values.out) {
		mkdirSync(values.out, { recursive: true });
		writeFileSync(
			join(values.out, "score-diff.json"),
			`${JSON.stringify(run, null, "\t")}\n`,
		);
	}
	console.log(report(run, { previous, quiet: values.quiet }));
	if (values.html && previous) {
		const changes = compareRuns(run, previous).map((ch) => {
			const l = labels[ch.id];
			return l ? { ...ch, verdict: l.verdict, why: l.why ?? ch.why } : ch;
		});
		writeFileSync(
			values.html,
			htmlReport(changes, {
				compared: comparedCount(run, previous),
				featured: new Set(
					Object.entries(labels)
						.filter(([, l]) => l.featured)
						.map(([id]) => id),
				),
				counts: [["lost lines", lostLines(run)]],
			}),
		);
	}
	return exitCodeOf(run);
}

/** A run's exit: 1 when a changed line wasn't drawn exactly once (principle 2), else 0. */
export const exitCodeOf = (run: DiffRun): number =>
	lostLines(run) > 0 ? 1 : 0;

function parseCli(argv: string[]) {
	return parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			repo: { type: "string" },
			out: { type: "string" },
			compare: { type: "string" },
			html: { type: "string" },
			labels: { type: "string" },
			only: { type: "string" },
			quiet: { type: "boolean" },
		},
	});
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error: unknown) => {
			console.error(
				`score-diff: ${error instanceof Error ? error.stack : String(error)}`,
			);
			process.exit(2);
		},
	);
}
