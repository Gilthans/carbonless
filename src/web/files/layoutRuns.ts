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
 * The full diff under a custom cluster layout (CAR-240, spec "UI"): each
 * git hunk's changed lines shown cluster by cluster (a layout cluster is a
 * range of the hunk's removed lines and one of its added lines, so it
 * needn't be one stretch of the hunk's order), each cluster's rows in the
 * order the hunk shows them; a run is cut where its rows change layout
 * cluster, so each layout cluster draws as one box (its first segment) and
 * a rail (the rest). A view only: every row a run had is in exactly one
 * segment, so no layout can hide a line (CLAUDE.md, design principle 2).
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

/**
 * A row as rows of one layout cluster each: a `~` pair whose two lines
 * are in two clusters becomes its two one-sided rows (a twin elsewhere).
 */
const ownRows = (r: DiffRow, idOf: LayoutOf): DiffRow[] =>
	r.kind === "ws" && r.del && r.add && idOf(r.del) !== idOf(r.add)
		? [
				{ kind: "ws", del: r.del },
				{ kind: "ws", add: r.add },
			]
		: [r];

/**
 * Each item's place in a git hunk's layout order: its layout cluster's
 * rank, then where it showed. An item no layout cluster holds goes with
 * the one before it (else first).
 */
function layoutSort<T>(
	items: readonly T[],
	lvOf: (x: T) => LayoutView | undefined,
): T[] {
	let last = -1;
	const keyed = items.map((x, at) => {
		const rank = lvOf(x)?.rank;
		if (rank !== undefined) last = rank;
		return { x, at, rank: rank ?? last + 0.5 };
	});
	return keyed.sort((a, b) => a.rank - b.rank || a.at - b.at).map((k) => k.x);
}

/**
 * A hunk's keyed runs cut at layout boundaries, in the rows hunkView
 * shows: each stretch of keyed runs (a git hunk: context, or a changed
 * run with no key, ends one) shown cluster by cluster, a segment per run
 * and layout cluster. Context runs and runs no layout cluster holds stay
 * as they are. `firstSeen`: the layout clusters already shown above
 * (grown here).
 */
export function layoutSegments(
	view: HunkView,
	idOf: LayoutOf,
	firstSeen: Set<string>,
): (ViewRun | LayoutSegment)[] {
	const out: (ViewRun | LayoutSegment)[] = [];
	let stretch: ViewRun[] = [];
	const flush = () => {
		const runs = stretch;
		stretch = [];
		const rows = runs.flatMap((run, ri) =>
			run.rows.flatMap((r) => ownRows(r, idOf).map((row) => ({ row, ri }))),
		);
		const lvOf = (x: { row: DiffRow }) => idOf(linesOf(x.row)[0] as DiffLine);
		if (!rows.some((x) => lvOf(x) !== undefined)) {
			out.push(...runs);
			return;
		}
		const pieces: { ri: number; lv?: LayoutView; rows: DiffRow[] }[] = [];
		for (const x of layoutSort(rows, lvOf)) {
			const lv = lvOf(x);
			const last = pieces.at(-1);
			if (last && last.ri === x.ri && last.lv === lv) last.rows.push(x.row);
			else pieces.push({ ri: x.ri, lv, rows: [x.row] });
		}
		for (const piece of pieces) {
			const run = runs[piece.ri] as ViewRun;
			const mine = new Set(piece.rows.flatMap(linesOf));
			const part: ViewRun = {
				...run,
				lines: run.lines.filter((l) => mine.has(l)),
				rows: piece.rows,
			};
			if (!piece.lv) {
				out.push(part);
				continue;
			}
			const id = piece.lv.cluster.id;
			out.push({ run: part, layout: piece.lv, first: !firstSeen.has(id) });
			firstSeen.add(id);
		}
	};
	for (const run of view.runs) {
		if (run.key === undefined) {
			flush();
			out.push(run);
		} else stretch.push(run);
	}
	flush();
	return out;
}

export const isSegment = (x: ViewRun | LayoutSegment): x is LayoutSegment =>
	"layout" in x;

/**
 * The file's changed lines in the layout's order (hunkView with Ignore
 * whitespace off, each git hunk cluster by cluster), context and hunk edges between them, and where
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
		let stretch: DiffLine[] = [];
		const flush = () => {
			for (const line of layoutSort(stretch, idOf)) {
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
			stretch = [];
		};
		for (const run of hunkView(hunk.lines, false).runs) {
			if (run.key === undefined) {
				flush();
				pendingLines.push(...run.lines);
				continue;
			}
			stretch.push(...run.rows.flatMap(linesOf));
		}
		flush();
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
