import { displayGroups } from "./displayGroups.js";
import { orderHunkRuns, runs } from "./hunkOrder.js";
import type { DiffRow } from "./hunkPairs.js";
import type { orderRun } from "./pairOrder.js";
import type { Cluster, DiffLine } from "./types.js";

/**
 * The order the page shows a file's changed lines in, worked out once for
 * the server and the page (CAR-240): the layout names rows, so both must
 * agree on them. It is what `hunkView(lines, false)` shows for each display
 * hunk (a pair reads together, orderRun), over the line clusters of a file.
 */

export type RowSide = "o" | "n";
/** A changed line: its side and its number there (old or new). */
export type LayoutRow = readonly [RowSide, number];
/** "o17", "n42". */
export const rowKey = (r: LayoutRow): string => `${r[0]}${r[1]}`;

export interface OrderedRows {
	/** Every changed line of the file's line clusters, display order, each once. */
	rows: LayoutRow[];
	/** Git hunk index of rows[i] (non-decreasing). */
	run: number[];
	/** Index into the clusters array given of rows[i]'s cluster. */
	piece: number[];
	/** rows[i]'s index in its cluster (removed lines, then added ones). */
	line: number[];
}

/** There is a git hunk boundary before row i. */
export const gapBefore = (o: OrderedRows, i: number): boolean =>
	i === 0 || o.run[i] !== o.run[i - 1];

/** The cut a hunk has by default: between two pieces of one git hunk. */
export const defaultCut = (o: OrderedRows, i: number): boolean =>
	!gapBefore(o, i) && o.piece[i] !== o.piece[i - 1];

/** A git hunk is one key: the cluster's, or the whole hunk's it is a piece of. */
const hunkKey = (c: Cluster): string => c.split?.key ?? c.key;

interface Placed {
	rows: LayoutRow[];
	run: number[];
	piece: number[];
	line: number[];
}

/** The clusters' lines in git order: each cluster removed lines, then added ones. */
function gitOrder(
	groups: Cluster[][],
	index: ReadonlyMap<Cluster, number>,
	hunkOf: ReadonlyMap<Cluster, number>,
): Placed {
	const out: Placed = { rows: [], run: [], piece: [], line: [] };
	for (const c of groups.flat()) {
		const push = (side: RowSide, no: number, line: number) => {
			out.rows.push([side, no]);
			out.run.push(hunkOf.get(c) as number);
			out.piece.push(index.get(c) as number);
			out.line.push(line);
		};
		for (let i = 0; i < c.removed.length; i++) push("o", c.oldStart + i, i);
		for (let i = 0; i < c.added.length; i++)
			push("n", c.newStart + i, c.removed.length + i);
	}
	return out;
}

/** The display order, or null when it doesn't hold every line once. */
function displayOrder(
	groups: Cluster[][],
	index: ReadonlyMap<Cluster, number>,
	hunkOf: ReadonlyMap<Cluster, number>,
	order?: typeof orderRun,
): Placed | null {
	const out: Placed = { rows: [], run: [], piece: [], line: [] };
	const where = new Map<DiffLine, { c: Cluster; line: number }>();
	for (const group of groups) {
		const lines: DiffLine[] = [];
		let prev: Cluster | undefined;
		for (const c of group) {
			// A stretch ends at context; two hunks don't touch, text is irrelevant.
			if (prev && hunkOf.get(prev) !== hunkOf.get(c)) {
				lines.push({ kind: "context", oldNo: 0, newNo: 0, text: "" });
			}
			prev = c;
			c.removed.forEach((text, i) => {
				const l: DiffLine = {
					kind: "del",
					oldNo: c.oldStart + i,
					text,
					clusterKey: c.key,
				};
				where.set(l, { c, line: i });
				lines.push(l);
			});
			c.added.forEach((text, i) => {
				const l: DiffLine = {
					kind: "add",
					newNo: c.newStart + i,
					text,
					clusterKey: c.key,
				};
				where.set(l, { c, line: c.removed.length + i });
				lines.push(l);
			});
		}
		const git = runs(lines).map(({ shaped: _shaped, ...run }) => ({
			...run,
			rows: run.lines.map((line): DiffRow => ({ kind: "line", line })),
		}));
		for (const run of orderHunkRuns(git, order).runs) {
			if (run.key === undefined) continue;
			for (const row of run.rows) {
				if (row.kind !== "line") return null;
				const at = where.get(row.line);
				if (!at) return null;
				const { line } = row;
				out.rows.push(
					line.kind === "del"
						? ["o", line.oldNo as number]
						: ["n", line.newNo as number],
				);
				out.run.push(hunkOf.get(at.c) as number);
				out.piece.push(index.get(at.c) as number);
				out.line.push(at.line);
			}
		}
	}
	return out;
}

const memo = new WeakMap<readonly Cluster[], OrderedRows>();

/**
 * Every changed line of the file's line clusters in display order, in git
 * order (removed, then added, per cluster) should the display order not hold
 * every line exactly once: a bug here must never hide a line (CLAUDE.md,
 * design principle 2). Memoized per array identity (clusters are never
 * changed in place); `order`, a stand-in for orderRun that tests pass, skips
 * the memo.
 */
export function orderedRows(
	clusters: readonly Cluster[],
	order?: typeof orderRun,
): OrderedRows {
	const hit = order ? undefined : memo.get(clusters);
	if (hit) return hit;
	const index = new Map(clusters.map((c, i) => [c, i]));
	const groups = displayGroups(clusters.filter((c) => c.kind === "lines"));
	const hunkOf = new Map<Cluster, number>();
	let hunk = -1;
	let prev: Cluster | undefined;
	for (const c of groups.flat()) {
		if (!prev || hunkKey(prev) !== hunkKey(c)) hunk++;
		hunkOf.set(c, hunk);
		prev = c;
	}
	const total = groups.flat().reduce((n, c) => n + c.lines, 0);
	let placed = displayOrder(groups, index, hunkOf, order);
	if (
		placed &&
		(placed.rows.length !== total ||
			new Set(placed.rows.map(rowKey)).size !== total)
	) {
		placed = null;
	}
	const result = placed ?? gitOrder(groups, index, hunkOf);
	if (!order) memo.set(clusters, result);
	return result;
}
