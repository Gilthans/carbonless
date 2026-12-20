/**
 * A split's counts as the `progress` tool counts the head's lines: marked
 * rows read from the clusters, counted over some rows of a file.
 */
import { lineCount, meet, minus, type Side } from "../../shared/chapterRows.js";
import {
	all,
	type LineRanges,
	normalize,
	union,
} from "../../shared/lineRanges.js";
import { marksOf } from "../../shared/pieces.js";
import type { ClusterView, ReviewView } from "../../shared/types.js";
import type { LineCounts } from "./types.js";

export type Sides = Record<Side, LineRanges>;

/** A file's reviewed and crossed-off rows (a row both counts crossed off). */
export interface Marked {
	reviewed: Sides;
	crossed: Sides;
}

const KNOWN = new Set(["reviewed", "crossed-off", "unreviewed"]);

/**
 * The head's marked rows by file, read from its clusters as the `progress`
 * tool reads them (host.ts progressFile): an unknown state marks nothing,
 * a line both reviewed and crossed off counts crossed off.
 */
export function markedRows(view: ReviewView): Map<string, Marked> {
	const out = new Map<string, Marked>();
	for (const f of view.files) {
		const into: Marked = out.get(f.path) ?? {
			reviewed: { old: [], new: [] },
			crossed: { old: [], new: [] },
		};
		out.set(f.path, into);
		for (const c of f.clusters as ClusterView[]) {
			if (c.kind !== "lines" || !KNOWN.has(c.state)) continue;
			const removed = c.removed.length;
			const every = all(removed + c.added.length);
			const marks = marksOf(c);
			const crossed = meet(normalize(marks.crossed), every);
			const reviewed = minus(meet(normalize(marks.reviewed), every), crossed);
			const place = (r: LineRanges, to: Sides) => {
				for (const [a, b] of r) {
					if (a < removed) {
						to.old = union(to.old, [
							[c.oldStart + a, c.oldStart + Math.min(b, removed)],
						]);
					}
					if (b > removed) {
						const from = Math.max(a, removed) - removed;
						to.new = union(to.new, [
							[c.newStart + from, c.newStart + b - removed],
						]);
					}
				}
			};
			place(reviewed, into.reviewed);
			place(crossed, into.crossed);
		}
	}
	return out;
}

/** Lines, reviewed and crossed off of some rows of one file. */
export function countRows(
	rows: { old?: LineRanges; new?: LineRanges },
	marked: Marked | undefined,
): LineCounts {
	const old = rows.old ?? [];
	const fresh = rows.new ?? [];
	const of = (m: Sides | undefined) =>
		m ? lineCount({ old: meet(old, m.old), new: meet(fresh, m.new) }) : 0;
	return {
		lines: lineCount({ old, new: fresh }),
		reviewed: of(marked?.reviewed),
		crossedOff: of(marked?.crossed),
	};
}

export const add = (a: LineCounts, b: LineCounts): LineCounts => ({
	lines: a.lines + b.lines,
	reviewed: a.reviewed + b.reviewed,
	crossedOff: a.crossedOff + b.crossedOff,
});
export const ZERO: LineCounts = { lines: 0, reviewed: 0, crossedOff: 0 };
