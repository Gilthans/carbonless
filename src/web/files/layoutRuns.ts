import type { LayoutView } from "../../shared/layoutMarks";
import { has } from "../../shared/lineRanges";
import { lineIndex } from "../../shared/pieces";
import type { DiffLine, DisplayHunk } from "../../shared/types";
import {
	type DiffRow,
	type HunkView,
	hunkView,
	type ViewRun,
} from "./whitespace";

/**
 * The full diff under a custom cluster layout (CAR-240, spec "UI"): a
 * hunk's runs cut where their rows change layout cluster, so each layout
 * cluster draws as one box (its first segment) and a rail (the rest). A
 * view only: every row a run had is in exactly one segment, so no layout
 * can hide a line (CLAUDE.md, design principle 2).
 */

export interface LayoutSegment {
	run: ViewRun;
	layout: LayoutView;
	/** The layout cluster's first segment in the file. */
	first: boolean;
}

/** The layout cluster a changed line is in, if any. */
export type LayoutOf = (line: DiffLine) => LayoutView | undefined;

/** Each line of a file's layout clusters → its layout cluster (by its cluster's key and its index there). */
export function layoutOf(views: readonly LayoutView[]): LayoutOf {
	const byKey = new Map<string, LayoutView[]>();
	for (const lv of views) {
		for (const p of lv.parts) {
			byKey.set(p.whole.key, [...(byKey.get(p.whole.key) ?? []), lv]);
		}
	}
	return (line) => {
		if (line.kind === "context" || line.clusterKey === undefined) return;
		const lvs = byKey.get(line.clusterKey);
		if (!lvs) return;
		for (const lv of lvs) {
			for (const p of lv.parts) {
				if (p.whole.key !== line.clusterKey) continue;
				const i = lineIndex(p.whole, line);
				if (i !== undefined && has(p.lines, i)) return lv;
			}
		}
		return undefined;
	};
}

const linesOf = (r: DiffRow): DiffLine[] =>
	r.kind === "line"
		? [r.line]
		: [r.del, r.add].filter((l): l is DiffLine => l !== undefined);

const idOfLine = (idOf: LayoutOf, line: DiffLine): string =>
	idOf(line)?.cluster.id ?? "";

/** A row's layout cluster id ("" for none), or null when its two lines are in two. */
function rowId(r: DiffRow, idOf: LayoutOf): string | null {
	const ids = new Set(linesOf(r).map((l) => idOfLine(idOf, l)));
	return ids.size === 1 ? ([...ids][0] as string) : null;
}

/** Every row's lines in one layout cluster, and each cluster's rows together. */
function consecutive(rows: readonly DiffRow[], idOf: LayoutOf): boolean {
	const done = new Set<string>();
	let current: string | undefined;
	for (const r of rows) {
		const id = rowId(r, idOf);
		if (id === null) return false;
		if (id === current) continue;
		if (current !== undefined) done.add(current);
		if (done.has(id)) return false;
		current = id;
	}
	return true;
}

/**
 * A hunk's keyed runs cut at layout boundaries, in the rows hunkView shows.
 * A run whose layout clusters wouldn't each be consecutive (Ignore
 * whitespace on: a `~` row across a cut, a pair moved past one) comes back
 * plain: one row per line, in `plain`'s order (the hunk's view with Ignore
 * whitespace off, the order the layout cuts), else git's. Context runs and
 * lines no layout cluster holds stay runs as they are. `firstSeen`: the
 * layout clusters already shown above (grown here).
 */
export function layoutSegments(
	view: HunkView,
	idOf: LayoutOf,
	firstSeen: Set<string>,
	plain?: HunkView,
): (ViewRun | LayoutSegment)[] {
	const out: (ViewRun | LayoutSegment)[] = [];
	view.runs.forEach((run, i) => {
		if (run.key === undefined) {
			out.push(run);
			return;
		}
		let rows = run.rows;
		if (!consecutive(rows, idOf)) {
			const alt = plain?.runs[i];
			rows =
				alt &&
				alt.key === run.key &&
				alt.lines.length === run.lines.length &&
				alt.lines.every((l, j) => l === run.lines[j]) &&
				alt.rows.every((r) => r.kind === "line")
					? alt.rows
					: run.lines.map((line): DiffRow => ({ kind: "line", line }));
		}
		// Cut wherever the layout cluster changes; a row of two clusters
		// (only in rows that weren't consecutive, now one line each) can't be.
		const pieces: { id: string; rows: DiffRow[] }[] = [];
		for (const r of rows) {
			const id = rowId(r, idOf) ?? "";
			const last = pieces.at(-1);
			if (last && last.id === id) last.rows.push(r);
			else pieces.push({ id, rows: [r] });
		}
		if (pieces.length === 1 && pieces[0]?.id === "" && rows === run.rows) {
			out.push(run);
			return;
		}
		for (const piece of pieces) {
			const mine = new Set(piece.rows.flatMap(linesOf));
			const part: ViewRun = {
				...run,
				lines: run.lines.filter((l) => mine.has(l)),
				rows: piece.rows,
			};
			const lv = piece.id
				? idOf(linesOf(piece.rows[0] as DiffRow)[0] as DiffLine)
				: undefined;
			if (!lv) {
				out.push(part);
				continue;
			}
			out.push({ run: part, layout: lv, first: !firstSeen.has(piece.id) });
			firstSeen.add(piece.id);
		}
	});
	return out;
}

export const isSegment = (x: ViewRun | LayoutSegment): x is LayoutSegment =>
	"layout" in x;

/**
 * The file's changed lines in the order the layout cuts (hunkView with
 * Ignore whitespace off), context and hunk edges between them, and where
 * each layout cluster sits: the context lines (and the gaps between hunks,
 * by the index of the hunk below) between two segments of one layout
 * cluster, which draw inside its bar; and the layout clusters each hunk's
 * rows start after (the ones already shown above it).
 */
function walk(hunks: readonly DisplayHunk[], idOf: LayoutOf) {
	const lines = new Map<DiffLine, LayoutView>();
	const gaps = new Map<number, LayoutView>();
	const before: Set<string>[] = [];
	const seen = new Set<string>();
	let prev: LayoutView | undefined;
	let pendingLines: DiffLine[] = [];
	let pendingGaps: number[] = [];
	hunks.forEach((hunk, h) => {
		before.push(new Set(seen));
		if (h > 0) pendingGaps.push(h);
		for (const run of hunkView(hunk.lines, false).runs) {
			if (run.key === undefined) {
				pendingLines.push(...run.lines);
				continue;
			}
			for (const r of run.rows) {
				for (const line of linesOf(r)) {
					const lv = idOf(line);
					if (lv && prev && lv.cluster.id === prev.cluster.id) {
						for (const l of pendingLines) lines.set(l, lv);
						for (const g of pendingGaps) gaps.set(g, lv);
					}
					if (lv) seen.add(lv.cluster.id);
					prev = lv;
					pendingLines = [];
					pendingGaps = [];
				}
			}
		}
	});
	return { lines, gaps, before };
}

const walks = new WeakMap<
	readonly DisplayHunk[],
	WeakMap<LayoutOf, ReturnType<typeof walk>>
>();
function walked(hunks: readonly DisplayHunk[], idOf: LayoutOf) {
	let byId = walks.get(hunks);
	if (!byId) {
		byId = new WeakMap();
		walks.set(hunks, byId);
	}
	let hit = byId.get(idOf);
	if (!hit) {
		hit = walk(hunks, idOf);
		byId.set(idOf, hit);
	}
	return hit;
}

/** Context lines between two segments of one layout cluster: inside its bar. */
export function insideOf(
	hunks: readonly DisplayHunk[],
	idOf: LayoutOf,
): Map<DiffLine, LayoutView> {
	return walked(hunks, idOf).lines;
}

/** The gaps (by the index of the hunk below) between two segments of one layout cluster. */
export function gapsInside(
	hunks: readonly DisplayHunk[],
	idOf: LayoutOf,
): Map<number, LayoutView> {
	return walked(hunks, idOf).gaps;
}

/** Each hunk's layout clusters shown above it (its `firstSeen` to start from). */
export function seenBefore(
	hunks: readonly DisplayHunk[],
	idOf: LayoutOf,
): Set<string>[] {
	return walked(hunks, idOf).before;
}
