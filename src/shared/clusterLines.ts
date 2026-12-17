/**
 * A cluster's changed lines by real line number (CAR-373,
 * docs/review-data-storage.md, "Line marks"): `old` lines in the patch
 * set's merge base, `new` lines in its head, a file-level change as
 * old-side line 0. Shared by the server's line marks, the artifacts'
 * marks and chapters.
 */
import type { LineRanges } from "./lineRanges.js";
import type { Cluster } from "./types.js";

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
