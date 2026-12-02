import {
	defaultCut,
	gapBefore,
	type LayoutRow,
	type OrderedRows,
	orderedRows,
	rowKey,
} from "./displayOrder";
import { fromIndexes, type LineRanges } from "./lineRanges";
import type { orderRun } from "./pairOrder";
import type { Cluster } from "./types";

/**
 * A file's cluster layout in one patch set (CAR-240, spec "Model"): cuts and
 * joins over its display order. A layout holds no lines, only boundaries
 * before named rows, so every changed line lands in exactly one cluster
 * whatever is stored (spec "The invariant"; CLAUDE.md, design principle 2).
 * Stored layouts are untrusted: an entry that doesn't name a changed row is
 * dropped, one by one.
 */

export type { LayoutRow } from "./displayOrder";

/** A boundary just before a row. */
export interface LayoutCut {
	before: LayoutRow;
	by: string;
}
/** Closes the gap between two adjacent changed rows. */
export interface LayoutJoin {
	after: LayoutRow;
	before: LayoutRow;
	by: string;
}
export interface StoredLayout {
	cuts: LayoutCut[];
	joins: LayoutJoin[];
}
/** A snapshot cluster's lines inside a layout cluster. */
export interface LayoutPart {
	key: string;
	/** Line indexes in the snapshot cluster (lineRanges.ts). */
	lines: LineRanges;
}
export interface LayoutCluster {
	/** The first part's first removed line "o<n>", else its first added "n<n>". */
	id: string;
	/** In run order. */
	parts: LayoutPart[];
	lines: number;
	/** Every part's cluster is whitespaceOnly. */
	whitespaceOnly?: true;
}
export interface FileLayout {
	/** Some stored entry took effect. */
	custom: boolean;
	clusters: LayoutCluster[];
	/** The stored entries that took effect, normalized. */
	valid: StoredLayout;
}

const NONE = (): StoredLayout => ({ cuts: [], joins: [] });

const field = (x: unknown, name: string): unknown =>
	typeof x === "object" && x !== null
		? (x as Record<string, unknown>)[name]
		: undefined;

const entries = (stored: unknown, name: string): unknown[] => {
	const v = field(stored, name);
	return Array.isArray(v) ? v : [];
};

const author = (e: unknown): string => {
	const by = field(e, "by");
	return typeof by === "string" ? by : "";
};

/**
 * Indexes in o.rows where clusters start (starts[0] === 0, none when there
 * are no rows), and the stored entries that took effect.
 */
export function applyLayout(
	o: OrderedRows,
	stored: unknown,
): { starts: number[]; custom: boolean; valid: StoredLayout } {
	const n = o.rows.length;
	if (n === 0) return { starts: [], custom: false, valid: NONE() };
	const at = new Map<string, number>();
	o.rows.forEach((r, i) => {
		at.set(rowKey(r), i);
	});
	const rowIndex = (x: unknown): number | undefined => {
		if (!Array.isArray(x) || x.length !== 2) return undefined;
		const [side, no] = x as unknown[];
		if (side !== "o" && side !== "n") return undefined;
		if (!Number.isSafeInteger(no) || (no as number) <= 0) return undefined;
		return at.get(rowKey([side, no as number]));
	};

	const cutAt = new Set<number>();
	const cuts: LayoutCut[] = [];
	for (const e of entries(stored, "cuts")) {
		const i = rowIndex(field(e, "before"));
		if (i === undefined || cutAt.has(i)) continue;
		cutAt.add(i);
		cuts.push({ before: o.rows[i] as LayoutRow, by: author(e) });
	}
	const joinAt = new Set<number>();
	const joins: LayoutJoin[] = [];
	for (const e of entries(stored, "joins")) {
		const a = rowIndex(field(e, "after"));
		const b = rowIndex(field(e, "before"));
		if (a === undefined || b !== a + 1 || !gapBefore(o, b) || joinAt.has(b))
			continue;
		joinAt.add(b);
		joins.push({
			after: o.rows[a] as LayoutRow,
			before: o.rows[b] as LayoutRow,
			by: author(e),
		});
	}

	const customRun = new Set<number>();
	for (const i of cutAt) customRun.add(o.run[i] as number);
	const starts = [0];
	for (let i = 1; i < n; i++) {
		let boundary: boolean;
		// A marker cut (on a run's first row) never decides the gap above it.
		if (gapBefore(o, i)) boundary = !joinAt.has(i);
		else if (customRun.has(o.run[i] as number)) boundary = cutAt.has(i);
		else boundary = defaultCut(o, i);
		if (boundary) starts.push(i);
	}
	return {
		starts,
		custom: cuts.length + joins.length > 0,
		valid: { cuts, joins },
	};
}

/** A part's id: its first removed line, else its first added. */
function partId(c: Cluster, lines: LineRanges): string {
	const first = lines[0]?.[0] ?? 0;
	return first < c.removed.length
		? `o${c.oldStart + first}`
		: `n${c.newStart + first - c.removed.length}`;
}

function build(
	clusters: readonly Cluster[],
	stored: unknown,
	order?: typeof orderRun,
): FileLayout {
	const o = orderedRows(clusters, order);
	const { starts, custom, valid } = applyLayout(o, stored);
	const out: LayoutCluster[] = [];
	for (let k = 0; k < starts.length; k++) {
		const from = starts[k] as number;
		const to = starts[k + 1] ?? o.rows.length;
		// Grouped by piece in first-seen order; a piece seen twice in one
		// slice is still one part, so no line is ever in two parts.
		const byPiece = new Map<number, number[]>();
		for (let i = from; i < to; i++) {
			const p = o.piece[i] as number;
			const list = byPiece.get(p) ?? [];
			list.push(o.line[i] as number);
			byPiece.set(p, list);
		}
		const parts: LayoutPart[] = [];
		let ws = true;
		for (const [p, lines] of byPiece) {
			const c = clusters[p] as Cluster;
			parts.push({ key: c.key, lines: fromIndexes(lines) });
			if (!c.whitespaceOnly) ws = false;
		}
		const first = parts[0] as LayoutPart;
		const lc: LayoutCluster = {
			id: partId(clusters[o.piece[from] as number] as Cluster, first.lines),
			parts,
			lines: to - from,
		};
		if (ws) lc.whitespaceOnly = true;
		out.push(lc);
	}
	return { custom, clusters: out, valid };
}

interface Memo {
	/** The file's line clusters share a key: only the default applies. */
	shares: boolean;
	none?: FileLayout;
	stored: WeakMap<object, FileLayout>;
}
const memo = new WeakMap<readonly Cluster[], Memo>();

const sharesKey = (clusters: readonly Cluster[]): boolean => {
	const keys = clusters.filter((c) => c.kind === "lines").map((c) => c.key);
	return new Set(keys).size !== keys.length;
};

/**
 * The layout clusters of a file's line clusters under a stored layout
 * (raw, untrusted). File-level clusters are left out: they stay their own
 * units. A file whose line clusters share a key gets the default layout.
 * Memoized per (clusters array, stored object); no stored layout (or one
 * that isn't an object) returns the default at once. `order`, a stand-in
 * for orderRun that tests pass, skips the memo.
 */
export function fileLayout(
	clusters: readonly Cluster[],
	stored: unknown,
	order?: typeof orderRun,
): FileLayout {
	if (order) {
		const usable =
			typeof stored === "object" && stored !== null && !sharesKey(clusters);
		return build(clusters, usable ? stored : null, order);
	}
	let m = memo.get(clusters);
	if (!m) {
		m = { shares: sharesKey(clusters), stored: new WeakMap() };
		memo.set(clusters, m);
	}
	if (typeof stored !== "object" || stored === null || m.shares) {
		m.none ??= build(clusters, null);
		return m.none;
	}
	let hit = m.stored.get(stored);
	if (!hit) {
		hit = build(clusters, stored);
		m.stored.set(stored, hit);
	}
	return hit;
}
