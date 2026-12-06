import { createHash } from "node:crypto";
import {
	type LineRanges,
	MAX_RANGES,
	normalize,
	size,
	subtract,
	union,
} from "../../shared/lineRanges.js";
import { marksOf } from "../../shared/pieces.js";
import type { Cluster, ClusterState, Snapshot } from "../../shared/types.js";
import { clusterView } from "./coverage.js";
import type { LineMarksEntry } from "./events.js";
import type { StateEntry } from "./fold.js";

/*
 * Review marks by line (CAR-373, docs/review-data-storage.md, "Line
 * marks"): a patch set's marks are held per file and side by real line
 * numbers (`old`: the patch set's merge base, `new`: its head; old-side
 * line 0: the file-level change), never by cluster. A cluster's state is
 * derived from its lines (entryOf).
 */

/** Which side of a file's diff: the patch set's merge base, or its head. */
export type Side = "old" | "new";
export const SIDES: readonly Side[] = ["old", "new"];

/** How a carried line came: a cluster's carry (exact, rename) or a line carry (CAR-195). */
export type CarryRule = "exact" | "rename" | "lines";

/**
 * One line's mark. `unreviewed` is the reviewer's own word that it is not
 * reviewed (an untick): it holds no line, but it is a mark, as a stored
 * `unreviewed` state always was (a carry never walks back past it).
 */
export interface LineMark {
	state: ClusterState;
	/** Only on crossed-off. */
	reason?: string;
	/** The engine carried it from that patch set; absent: the reviewer's own. */
	carried?: { from: number; rule: CarryRule; check?: CarryCheck };
}

/**
 * What a `marks-carried` entry said its source lines read (`hash`,
 * contentHash) and which target lines it named: a carried line counts
 * only where the target lines read the same (verifiedMarks).
 */
export interface CarryCheck {
	hash: string;
	old: LineRanges;
	new: LineRanges;
}

/**
 * A short hash of lines' text, the old side's then the new side's (a
 * file-level change, old-side line 0, reads as one fixed text).
 */
export function contentHash(old: string[], fresh: string[]): string {
	return createHash("sha256")
		.update(JSON.stringify([old, fresh]))
		.digest("hex")
		.slice(0, 16);
}

/** The text of `c`'s lines at these line-index ranges, per side. */
export function textOf(
	c: Cluster,
	index: LineRanges,
): { old: string[]; new: string[] } {
	if (c.kind === "file") {
		return { old: index.length > 0 ? [FILE_LEVEL_TEXT] : [], new: [] };
	}
	const r = c.removed.length;
	const old: string[] = [];
	const fresh: string[] = [];
	for (const [s, e] of normalize(index)) {
		for (let i = s; i < e; i++) {
			if (i < r) old.push(c.removed[i] as string);
			else fresh.push(c.added[i - r] as string);
		}
	}
	return { old, new: fresh };
}

const FILE_LEVEL_TEXT = "\u0000file-level";

/**
 * A file's changed lines' text by side and line number (`old` line 0: the
 * file-level change), from its clusters.
 */
export function fileText(clusters: readonly Cluster[]): {
	old: Map<number, string>;
	new: Map<number, string>;
} {
	const old = new Map<number, string>();
	const fresh = new Map<number, string>();
	for (const c of clusters) {
		if (c.kind === "file") {
			old.set(0, FILE_LEVEL_TEXT);
			continue;
		}
		c.removed.forEach((t, i) => {
			old.set(c.oldStart + i, t);
		});
		c.added.forEach((t, i) => {
			fresh.set(c.newStart + i, t);
		});
	}
	return { old, new: fresh };
}

/** The text of `ranges` in `text`, or null when a line is no changed line. */
function rangesText(
	text: Map<number, string>,
	ranges: LineRanges,
): string[] | null {
	const out: string[] = [];
	for (const [s, e] of ranges) {
		for (let i = s; i < e; i++) {
			const t = text.get(i);
			if (t === undefined) return null;
			out.push(t);
		}
	}
	return out;
}

/**
 * `file`'s marks with every carried line whose carry's content check
 * fails on `clusters` (the target lines read otherwise than the source
 * lines did, or aren't changed lines) left unmarked: a carry that names
 * the wrong lines carries nothing (principle 2).
 */
export function verifiedMarks(
	clusters: readonly Cluster[],
	file: FileMarks,
): FileMarks {
	return checkedMarks(file, checkerOf(clusters));
}

/** A content check's verdict on `clusters` (a file's), each check judged once. */
export function checkerOf(
	clusters: readonly Cluster[],
): (check: CarryCheck) => boolean {
	let text: ReturnType<typeof fileText> | undefined;
	const verdicts = new Map<CarryCheck, boolean>();
	return (check) => {
		let verdict = verdicts.get(check);
		if (verdict === undefined) {
			text ??= fileText(clusters);
			const old = rangesText(text.old, check.old);
			const fresh = rangesText(text.new, check.new);
			verdict =
				old !== null &&
				fresh !== null &&
				contentHash(old, fresh) === check.hash;
			verdicts.set(check, verdict);
		}
		return verdict;
	};
}

/** The key a check's verdict is kept under, with its file's path. */
const verdictKey = (path: string, check: CarryCheck): string =>
	JSON.stringify([path, check.hash, check.old, check.new]);

/**
 * Content-check verdicts by patch set (snapshot id), file and check
 * (CAR-443). A patch set's text never changes, so a verdict, once judged
 * on its snapshot, holds for good: a later fold reads it without building
 * that snapshot again. A few dozen bytes each; the oldest patch set's are
 * dropped past `maxPatchsets` (then judged again from a snapshot).
 */
export class CarryVerdicts {
	readonly #by = new Map<string, Map<string, boolean>>();
	readonly #max: number;

	constructor(maxPatchsets = 4096) {
		this.#max = maxPatchsets;
	}

	get(revision: string, path: string, check: CarryCheck): boolean | undefined {
		return this.#by.get(revision)?.get(verdictKey(path, check));
	}

	set(revision: string, path: string, check: CarryCheck, ok: boolean): void {
		let of = this.#by.get(revision);
		if (!of) {
			if (this.#by.size >= this.#max) {
				const oldest = this.#by.keys().next().value;
				if (oldest !== undefined) this.#by.delete(oldest);
			}
			of = new Map();
			this.#by.set(revision, of);
		}
		of.set(verdictKey(path, check), ok);
	}

	/** Patch sets holding verdicts (for tests). */
	get size(): number {
		return this.#by.size;
	}
}

/**
 * `file`'s marks with every carried line whose check `ok` refuses left
 * unmarked (a carried line with no check, an old-format carry read by
 * key, stays).
 */
export function checkedMarks(
	file: FileMarks,
	ok: (check: CarryCheck) => boolean,
): FileMarks {
	const filter = (side: SideMarks): SideMarks => {
		if (!side.segs.some((seg) => seg.mark.carried?.check)) return side;
		const out = new SideMarks();
		out.segs = side.segs.filter((seg) => {
			const check = seg.mark.carried?.check;
			return !check || ok(check);
		});
		return out;
	};
	return { old: filter(file.old), new: filter(file.new) };
}

/** A run of lines `[start, end)` holding one mark. */
export interface Seg<M = LineMark> {
	start: number;
	end: number;
	mark: M;
}

/** One side's marks: sorted, disjoint runs. */
export class SideMarks<M = LineMark> {
	segs: Seg<M>[] = [];

	/** Every line of `ranges` takes `mark` (null: unmarked). */
	assign(ranges: LineRanges, mark: M | null): void {
		for (const [start, end] of normalize(ranges)) {
			// The runs `[start, end)` touches: from the first ending past it to
			// the last starting before its end (sorted, disjoint), replaced in
			// one splice, so a write costs the runs it touches, not all of them.
			const from = this.#firstEndingAfter(start);
			let to = from;
			while (to < this.segs.length && (this.segs[to] as Seg<M>).start < end) {
				to++;
			}
			const out: Seg<M>[] = [];
			const first = this.segs[from];
			if (from < to && first && first.start < start) {
				out.push({ ...first, end: start });
			}
			if (mark) out.push({ start, end, mark });
			const last = this.segs[to - 1];
			if (from < to && last && last.end > end)
				out.push({ ...last, start: end });
			this.segs.splice(from, to - from, ...out);
		}
	}

	/** The index of the first run ending past `line`. */
	#firstEndingAfter(line: number): number {
		let lo = 0;
		let hi = this.segs.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if ((this.segs[mid] as Seg<M>).end <= line) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	}

	/** The marked runs inside `ranges`, cut to them, in line order. */
	within(ranges: LineRanges): Seg<M>[] {
		const out: Seg<M>[] = [];
		for (const [start, end] of normalize(ranges)) {
			for (let i = this.#firstEndingAfter(start); i < this.segs.length; i++) {
				const seg = this.segs[i] as Seg<M>;
				if (seg.start >= end) break;
				out.push({
					start: Math.max(start, seg.start),
					end: Math.min(end, seg.end),
					mark: seg.mark,
				});
			}
		}
		return out;
	}

	clone(): SideMarks<M> {
		const copy = new SideMarks<M>();
		copy.segs = this.segs.map((s) => ({ ...s }));
		return copy;
	}
}

/**
 * `line-marks` entries giving these old- and new-side lines `state`: both
 * sides in one entry where they fit, at most MAX_RANGES ranges a side,
 * and old-side line 0 (the file-level change) in an entry of its own
 * (never merged into a run of lines: the write rules).
 */
export function lineMarksEntries(
	state: ClusterState,
	reason: string | undefined,
	old: LineRanges,
	fresh: LineRanges,
): LineMarksEntry[] {
	const why = reason !== undefined ? { reason } : {};
	let rest = normalize(old);
	const out: LineMarksEntry[] = [];
	if (rest[0]?.[0] === 0) {
		out.push({ state, old: [[0, 1]], ...why });
		rest = subtract(rest, [[0, 1]]);
	}
	const newRanges = normalize(fresh);
	const chunks = Math.max(
		Math.ceil(rest.length / MAX_RANGES),
		Math.ceil(newRanges.length / MAX_RANGES),
	);
	for (let i = 0; i < chunks; i++) {
		const o = rest.slice(i * MAX_RANGES, (i + 1) * MAX_RANGES);
		const n = newRanges.slice(i * MAX_RANGES, (i + 1) * MAX_RANGES);
		out.push({
			state,
			...(o.length > 0 ? { old: o } : {}),
			...(n.length > 0 ? { new: n } : {}),
			...why,
		});
	}
	return out;
}

/** A file's marks on both sides. */
export interface FileMarks {
	old: SideMarks;
	new: SideMarks;
}

/** A patch set's marks, by file path. */
export type PatchsetMarks = Map<string, FileMarks>;

export function fileMarksOf(marks: PatchsetMarks, path: string): FileMarks {
	let file = marks.get(path);
	if (!file) {
		file = { old: new SideMarks(), new: new SideMarks() };
		marks.set(path, file);
	}
	return file;
}

/** Real line ranges per side. */
export interface SideRanges {
	old: LineRanges;
	new: LineRanges;
}

/**
 * A cluster's lines by real number: its removed lines on the old side
 * from `oldStart`, its added ones on the new side from `newStart`; a
 * file-level cluster is old-side line 0.
 */
export function clusterLines(c: Cluster): SideRanges {
	if (c.kind === "file") return { old: [[0, 1]], new: [] };
	const r = c.removed.length;
	const a = c.added.length;
	return {
		old: r > 0 ? [[c.oldStart, c.oldStart + r]] : [],
		new: a > 0 ? [[c.newStart, c.newStart + a]] : [],
	};
}

/** A cluster's line-index ranges (lineRanges.ts) as real lines. */
export function realOf(c: Cluster, index: LineRanges): SideRanges {
	if (c.kind === "file") {
		return { old: index.length > 0 ? [[0, 1]] : [], new: [] };
	}
	const r = c.removed.length;
	const old: LineRanges = [];
	const fresh: LineRanges = [];
	for (const [s, e] of normalize(index)) {
		if (s < r) old.push([c.oldStart + s, c.oldStart + Math.min(e, r)]);
		if (e > r) {
			fresh.push([
				c.newStart + Math.max(s, r) - r,
				c.newStart + Math.min(e, c.lines) - r,
			]);
		}
	}
	return { old: normalize(old), new: normalize(fresh) };
}

/** Real lines of one side, as the cluster's line index (lines outside it dropped). */
export function indexOf(c: Cluster, side: Side, real: LineRanges): LineRanges {
	if (c.kind === "file") {
		return side === "old" && real.some(([s]) => s === 0) ? [[0, 1]] : [];
	}
	const r = c.removed.length;
	const [from, count, at] =
		side === "old" ? [c.oldStart, r, 0] : [c.newStart, c.added.length, r];
	const out: LineRanges = [];
	for (const [s, e] of real) {
		const start = Math.max(s, from);
		const end = Math.min(e, from + count);
		if (start < end) out.push([start - from + at, end - from + at]);
	}
	return normalize(out);
}

const sameCarry = (a: LineMark["carried"], b: LineMark["carried"]) =>
	a?.from === b?.from && a?.rule === b?.rule;

/**
 * A cluster's state as its lines hold it (the coverage join reads it as it
 * read a stored state): none when no line is marked (an `unreviewed`
 * mark counts: the reviewer's untick is a state); a whole state when
 * every line holds one state and either all are the reviewer's own (one
 * reason) or all were carried whole from one patch set by one cluster
 * rule ("carried"); otherwise unreviewed with its reviewed and crossed-off
 * lines and the carried ones among them (`linesCarried`, from the latest
 * patch set any came from).
 */
export function entryOf(
	c: Cluster,
	file: FileMarks | undefined,
): StateEntry | undefined {
	if (!file) return undefined;
	const lines = clusterLines(c);
	const parts: { index: LineRanges; mark: LineMark }[] = [];
	for (const side of SIDES) {
		for (const seg of file[side].within(lines[side])) {
			parts.push({
				index: indexOf(c, side, [[seg.start, seg.end]]),
				mark: seg.mark,
			});
		}
	}
	if (parts.length === 0) return undefined;
	const total = c.kind === "file" ? 1 : c.lines;
	const marked = parts.reduce((n, p) => n + size(p.index), 0);
	const [first] = parts as [(typeof parts)[number]];
	if (marked === total) {
		const one = parts.every(
			(p) =>
				p.mark.state === first.mark.state &&
				p.mark.reason === first.mark.reason &&
				sameCarry(p.mark.carried, first.mark.carried),
		);
		const rule = first.mark.carried?.rule;
		if (one && rule !== "lines") {
			return {
				state: first.mark.state,
				...(first.mark.reason !== undefined
					? { reason: first.mark.reason }
					: {}),
				...(first.mark.carried && rule
					? { carried: { from: first.mark.carried.from, rule } }
					: {}),
			};
		}
	}
	if (c.kind === "file") return undefined;
	let reviewed: LineRanges = [];
	let crossed: LineRanges = [];
	let carried: LineRanges = [];
	let from = 0;
	for (const { index, mark } of parts) {
		if (mark.state === "reviewed") reviewed = union(reviewed, index);
		else if (mark.state === "crossed-off") crossed = union(crossed, index);
		if (mark.carried) {
			carried = union(carried, index);
			from = Math.max(from, mark.carried.from);
		}
	}
	return {
		state: "unreviewed",
		...(reviewed.length > 0 ? { lines: reviewed } : {}),
		...(crossed.length > 0 ? { crossed } : {}),
		...(carried.length > 0 ? { linesCarried: { from, lines: carried } } : {}),
	};
}

/** Every cluster's state in `snapshot` as `marks` hold its lines (none: no entry). */
export function statesOf(
	snapshot: Snapshot,
	marks: PatchsetMarks | undefined,
): Map<string, StateEntry> {
	const out = new Map<string, StateEntry>();
	if (!marks || marks.size === 0) return out;
	for (const file of snapshot.files) {
		const stored = marks.get(file.path);
		if (!stored) continue;
		const fm = verifiedMarks(file.clusters, stored);
		for (const c of file.clusters) {
			const entry = entryOf(c, fm);
			if (entry) out.set(c.key, entry);
		}
	}
	return out;
}

/**
 * A cluster's stored state (an old-format one: cluster-state, lines-state,
 * carries) as line marks, under the coverage join's rules (clusterView:
 * line marks past the cluster void them). Its carried lines (CAR-195) are
 * carried by line from `linesCarried.from`.
 */
export function marksOfEntry(
	c: Cluster,
	entry: StateEntry,
): { lines: SideRanges; mark: LineMark }[] {
	const view = clusterView(c, entry);
	if (view.state !== "unreviewed" && !view.crossedLines && !view.linesCarried) {
		const mark: LineMark = {
			state: view.state,
			...(view.reason !== undefined ? { reason: view.reason } : {}),
			...(view.carried ? { carried: view.carried } : {}),
		};
		return [{ lines: clusterLines(c), mark }];
	}
	const { reviewed, crossed } = marksOf(view);
	const carried = view.linesCarried;
	const out: { lines: SideRanges; mark: LineMark }[] = [];
	// The rest of a stored state is the reviewer's "unreviewed".
	const rest = subtract(
		c.kind === "file" ? [[0, 1]] : [[0, c.lines]],
		union(reviewed, crossed),
	);
	if (rest.length > 0) {
		out.push({ lines: realOf(c, rest), mark: { state: "unreviewed" } });
	}
	for (const [state, ranges] of [
		["reviewed", reviewed],
		["crossed-off", crossed],
	] as const) {
		const own = carried ? subtract(ranges, carried.lines) : ranges;
		if (own.length > 0) out.push({ lines: realOf(c, own), mark: { state } });
		if (!carried) continue;
		const theirs = subtract(ranges, own);
		if (theirs.length > 0) {
			out.push({
				lines: realOf(c, theirs),
				mark: { state, carried: { from: carried.from, rule: "lines" } },
			});
		}
	}
	return out;
}
