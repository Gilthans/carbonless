/**
 * A diff's changed rows, as chapters name them (CAR-34): a row is a
 * changed line named by file, side and line number (`old` lines in the
 * patch set's merge base, `new` lines in its head, a file-level change as
 * old-side line 0), the unit line marks use.
 */
import { type LineRanges, normalize, size } from "../../shared/lineRanges.js";
import type { Cluster } from "../../shared/types.js";
import { clusterLines } from "../review/lineMarks.js";

export type Side = "old" | "new";

export interface FileRows {
	/** The file's rows in the diff's order: its clusters in order, each cluster's old-side lines ascending, then its new-side lines. */
	order: readonly { side: Side; line: number }[];
	old: LineRanges;
	new: LineRanges;
}

/** By the file's path in the snapshot, in the diff's file order. */
export type DiffRows = ReadonlyMap<string, FileRows>;

export function diffRows(
	files: readonly { path: string; clusters: readonly Cluster[] }[],
): DiffRows {
	const out = new Map<string, FileRows>();
	for (const f of files) {
		const prev = out.get(f.path);
		const order = prev ? [...prev.order] : [];
		const old: [number, number][] = prev ? [...prev.old] : [];
		const fresh: [number, number][] = prev ? [...prev.new] : [];
		for (const c of f.clusters) {
			const lines = clusterLines(c);
			for (const [side, ranges, into] of [
				["old", lines.old, old],
				["new", lines.new, fresh],
			] as const) {
				for (const [s, e] of ranges) {
					for (let line = s; line < e; line++) order.push({ side, line });
					into.push([s, e]);
				}
			}
		}
		out.set(f.path, { order, old: normalize(old), new: normalize(fresh) });
	}
	return out;
}

const FILE_LEVEL: LineRanges = [[0, 1]];

/** Lines as progress counts them: every row but a file-level one (old-side line 0). */
export function lineCount(rows: {
	old?: LineRanges;
	new?: LineRanges;
}): number {
	return size(minus(rows.old ?? [], FILE_LEVEL)) + size(rows.new ?? []);
}

/**
 * The rows of `a` not in `b`, both normalized (sorted, disjoint): linear,
 * unlike lineRanges' `subtract`, for sides of many thousand runs.
 */
export function minus(a: LineRanges, b: LineRanges): LineRanges {
	const out: LineRanges = [];
	let j = 0;
	for (const [s0, e] of a) {
		let s = s0;
		while (j < b.length && (b[j] as [number, number])[1] <= s) j++;
		let k = j;
		while (s < e && k < b.length) {
			const [bs, be] = b[k] as [number, number];
			if (bs >= e) break;
			if (bs > s) out.push([s, bs]);
			s = Math.max(s, be);
			if (be <= e) k++;
			else break;
		}
		if (s < e) out.push([s, e]);
	}
	return out;
}

/** The rows in both `a` and `b`, both normalized: linear. */
export function meet(a: LineRanges, b: LineRanges): LineRanges {
	const out: LineRanges = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		const [as, ae] = a[i] as [number, number];
		const [bs, be] = b[j] as [number, number];
		const s = Math.max(as, bs);
		const e = Math.min(ae, be);
		if (s < e) out.push([s, e]);
		if (ae < be) i++;
		else j++;
	}
	return out;
}
