import {
	defaultCut,
	gapBefore,
	type LayoutRow,
	type OrderedRows,
	orderedRows,
	rowKey,
} from "./displayOrder.js";
import { fromIndexes, type LineRanges } from "./lineRanges.js";
import type { orderRun } from "./pairOrder.js";
import {
	createLineMapper,
	IDENTITY,
	type LineMapper,
	type MapHunk,
} from "./tracer/lineMapper.js";
import type { Cluster } from "./types.js";

/**
 * A file's cluster layout in one patch set (CAR-240, spec "Model"): cuts and
 * joins over its display order. A layout holds no lines, only boundaries
 * before named rows, so every changed line lands in exactly one cluster
 * whatever is stored (spec "The invariant"; CLAUDE.md, design principle 2).
 * Stored layouts are untrusted: an entry that doesn't name a changed row is
 * dropped, one by one.
 */

export type { LayoutRow } from "./displayOrder.js";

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
	/** Its lowest removed line "o<n>", else its lowest added one "n<n>". */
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

/**
 * A cluster's id: its lowest removed line, else its lowest added one. Read
 * from all its rows, so a re-pairing that moves rows inside the cluster
 * leaves it alone while no boundary moves.
 */
function clusterId(rows: readonly LayoutRow[]): string {
	let old = Number.POSITIVE_INFINITY;
	let young = Number.POSITIVE_INFINITY;
	for (const [side, no] of rows) {
		if (side === "o") old = Math.min(old, no);
		else young = Math.min(young, no);
	}
	return old !== Number.POSITIVE_INFINITY ? `o${old}` : `n${young}`;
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
		const lc: LayoutCluster = {
			id: clusterId(o.rows.slice(from, to)),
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
 * Memoized per (clusters array, stored object) by identity, so a stored
 * layout must be treated as immutable: a change is a new object, never an
 * edit in place (a mutated one would keep its old result). No stored
 * layout (or one that isn't an object) returns the default at once.
 * `order`, a stand-in for orderRun for tests only, skips the memo.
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

export const MAX_LAYOUT_ENTRIES = 2000;
export const MAX_LAYOUT_BY = 80;

export type LayoutEdit =
	| { op: "split"; from: LayoutRow; to: LayoutRow }
	| { op: "merge"; ids: string[] }
	| { op: "reset" };
export type EditResult =
	| { ok: true; layout: StoredLayout | null; changed: boolean }
	| { ok: false; reason: string; ids?: string[] };

const refuse = (reason: string, ids?: string[]): EditResult =>
	ids ? { ok: false, reason, ids } : { ok: false, reason };

/**
 * A reviewer's or agent's edit as a new stored layout (spec "Writing a run's
 * cuts"; CAR-240). Starts from the entries of `stored` that take effect (junk
 * is dropped), writes `by` on what it adds, and undoes instead of stacking:
 * joining at a stored cut removes the cut, splitting at a stored join
 * removes the join, and a cut where a default boundary already is stores
 * nothing. The first cut inside a run stores the run's whole set (marker on
 * its first row, then every boundary showing), so it is the reviewer's from
 * then on. Refuses, never truncates, a layout past MAX_LAYOUT_ENTRIES; a `by`
 * over MAX_LAYOUT_BY code points is cut to it. `layout` is null when no entry is left; `changed` says
 * whether the entries differ from the valid stored ones.
 */
export function editLayout(
	o: OrderedRows,
	clusters: readonly Cluster[],
	stored: unknown,
	edit: LayoutEdit,
	by: string,
): EditResult {
	by = [...by].slice(0, MAX_LAYOUT_BY).join("");
	if (sharesKey(clusters)) {
		return refuse("This file's layout can't be edited");
	}
	const n = o.rows.length;
	const before = applyLayout(o, stored).valid;
	const sig = (l: StoredLayout | null): Set<string> =>
		new Set([
			...(l?.cuts ?? []).map((c) => `c${rowKey(c.before)}:${c.by}`),
			...(l?.joins ?? []).map(
				(j) => `j${rowKey(j.after)}:${rowKey(j.before)}:${j.by}`,
			),
		]);
	if (edit.op === "reset") {
		return { ok: true, layout: null, changed: sig(before).size > 0 };
	}

	const index = new Map<string, number>();
	o.rows.forEach((r, i) => {
		index.set(rowKey(r), i);
	});
	const cuts = new Map<string, LayoutCut>();
	for (const c of before.cuts) cuts.set(rowKey(c.before), c);
	const joins = new Map<string, LayoutJoin>();
	for (const j of before.joins) joins.set(rowKey(j.before), j);

	let cache: Set<number> | undefined;
	const touch = () => {
		cache = undefined;
	};
	// Entries in display order, whatever order they were written in.
	const at = (k: string): number => index.get(k) as number;
	const current = (): StoredLayout => ({
		cuts: [...cuts.entries()]
			.sort((a, b) => at(a[0]) - at(b[0]))
			.map(([, c]) => c),
		joins: [...joins.entries()]
			.sort((a, b) => at(a[0]) - at(b[0]))
			.map(([, j]) => j),
	});
	const boundary = (p: number): boolean => {
		cache ??= new Set(applyLayout(o, current()).starts);
		return cache.has(p);
	};
	const cutHere = (p: number) => {
		const row = o.rows[p] as LayoutRow;
		cuts.set(rowKey(row), { before: row, by });
		touch();
	};
	const runFirst = (p: number): number => {
		let s = p;
		while (s > 0 && o.run[s - 1] === o.run[p]) s--;
		return s;
	};
	const hasCutInRun = (p: number): boolean => {
		for (const k of cuts.keys()) {
			const i = index.get(k) as number;
			if (o.run[i] === o.run[p]) return true;
		}
		return false;
	};
	const materialize = (p: number) => {
		if (hasCutInRun(p)) return;
		const s = runFirst(p);
		const shown: number[] = [];
		for (let i = s + 1; i < n && o.run[i] === o.run[p]; i++) {
			if (boundary(i)) shown.push(i);
		}
		cutHere(s);
		for (const i of shown) cutHere(i);
	};
	const ensure = (p: number) => {
		if (gapBefore(o, p)) {
			joins.delete(rowKey(o.rows[p] as LayoutRow));
			touch();
			return;
		}
		if (boundary(p)) return;
		materialize(p);
		cutHere(p);
	};
	const remove = (p: number) => {
		const row = o.rows[p] as LayoutRow;
		if (gapBefore(o, p)) {
			if (!boundary(p)) return;
			joins.set(rowKey(row), {
				after: o.rows[p - 1] as LayoutRow,
				before: row,
				by,
			});
			touch();
			return;
		}
		if (!boundary(p)) return;
		materialize(p);
		cuts.delete(rowKey(row));
		touch();
	};

	if (edit.op === "split") {
		const side = (r: LayoutRow) => (r[0] === "o" ? "LEFT" : "RIGHT");
		const i = index.get(rowKey(edit.from));
		const j = index.get(rowKey(edit.to));
		for (const [r, x] of [
			[edit.from, i],
			[edit.to, j],
		] as const) {
			if (x === undefined) {
				return refuse(`Not a changed line: ${side(r)} ${r[1]}`);
			}
		}
		const a = i as number;
		const b = j as number;
		if (b < a) return refuse("to comes before from");
		if (a > 0) ensure(a);
		if (b + 1 < n) ensure(b + 1);
		for (let p = a + 1; p <= b; p++) remove(p);
	} else {
		const { starts } = applyLayout(o, current());
		const idOf = starts.map((s, k) =>
			clusterId(o.rows.slice(s, starts[k + 1] ?? n)),
		);
		const want = new Set(edit.ids);
		const unknown = [...want].filter((id) => !idOf.includes(id));
		if (unknown.length)
			return refuse(`Unknown cluster: ${unknown.join(", ")}`, unknown);
		if (want.size < 2) return refuse("Merge needs two or more clusters");
		const picked = idOf.flatMap((id, k) => (want.has(id) ? [k] : []));
		const lo = picked[0] as number;
		const hi = picked[picked.length - 1] as number;
		const missing = idOf.slice(lo, hi + 1).filter((id) => !want.has(id));
		if (missing.length) {
			return refuse(`Not adjacent: missing ${missing.join(", ")}`, missing);
		}
		for (let k = lo + 1; k <= hi; k++) remove(starts[k] as number);
	}

	const layout: StoredLayout = current();
	if (layout.cuts.length + layout.joins.length > MAX_LAYOUT_ENTRIES) {
		return refuse(`Too many layout entries (at most ${MAX_LAYOUT_ENTRIES})`);
	}
	const empty = layout.cuts.length + layout.joins.length === 0;
	const now = sig(layout);
	const old = sig(before);
	const changed = now.size !== old.size || [...now].some((k) => !old.has(k));
	return { ok: true, layout: empty ? null : layout, changed };
}

/**
 * How one target file's rows map from the patch set a layout is carried out
 * of (CAR-240, spec "Carry"): `head` the source head's file to the target
 * head's (null: identity), `base` the source base's file to the target
 * base's (null: identity; "none": the file is new in the target base, so no
 * removed line maps). `fromPath` is the file's path in the source patch set.
 * Plain hunks, so the rereview cache can hold it as JSON.
 */
export interface LayoutMap {
	fromPath: string;
	head: MapHunk[] | null;
	base: MapHunk[] | "none" | null;
}

/**
 * A stored layout carried into the next patch set's file (spec "Carry"):
 * an added row maps through `head`, a removed one through `base`. A cut is
 * kept when its row maps onto a changed row of `target` (a run's marker cut
 * included, so a run whose other cuts drop stays one cluster); a join only
 * when both its rows map and are still adjacent changed rows with a gap
 * between them, so a join never grows over lines nobody joined. `by` is
 * kept. Null when nothing is left (the default layout). It only moves
 * boundaries: never a mark, never a line (principle 2).
 */
export function carryLayout(
	stored: StoredLayout,
	map: LayoutMap,
	target: OrderedRows,
): StoredLayout | null {
	const head = map.head === null ? IDENTITY : createLineMapper(map.head);
	const base: LineMapper | null =
		map.base === "none"
			? null
			: map.base === null
				? IDENTITY
				: createLineMapper(map.base);
	const at = new Map<string, number>();
	target.rows.forEach((r, i) => {
		at.set(rowKey(r), i);
	});
	const image = (x: unknown): number | undefined => {
		if (!Array.isArray(x) || x.length !== 2) return undefined;
		const [side, no] = x as unknown[];
		if (!Number.isSafeInteger(no) || (no as number) <= 0) return undefined;
		const mapper = side === "n" ? head : side === "o" ? base : null;
		const to = mapper?.oldToNew(no as number) ?? null;
		return to === null ? undefined : at.get(rowKey([side as "o" | "n", to]));
	};
	const cutAt = new Set<number>();
	const cuts: LayoutCut[] = [];
	for (const e of entries(stored, "cuts")) {
		const i = image(field(e, "before"));
		if (i === undefined || cutAt.has(i)) continue;
		cutAt.add(i);
		cuts.push({ before: target.rows[i] as LayoutRow, by: author(e) });
	}
	const joinAt = new Set<number>();
	const joins: LayoutJoin[] = [];
	for (const e of entries(stored, "joins")) {
		const a = image(field(e, "after"));
		const b = image(field(e, "before"));
		if (a === undefined || b !== a + 1 || !gapBefore(target, b)) continue;
		if (joinAt.has(b)) continue;
		joinAt.add(b);
		joins.push({
			after: target.rows[a] as LayoutRow,
			before: target.rows[b] as LayoutRow,
			by: author(e),
		});
	}
	return cuts.length + joins.length > 0 ? { cuts, joins } : null;
}
