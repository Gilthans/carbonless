import {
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
 * A file's cluster layout in one patch set (CAR-240, spec "Model"): cuts
 * and joins. Inside a git hunk (a run) the removed lines and the added
 * lines are each a sequence of their own, and a cut is two-sided: a split
 * point in each (owner, 2026-12-07: "The scissors should cut what I ask
 * exactly"). So a layout cluster is a range of a run's removed lines plus
 * a range of its added lines (either may be empty), and a run's cuts are
 * monotone on both sides. A join closes the gap between two runs. A
 * layout holds no lines, only boundaries, so every changed line lands in
 * exactly one cluster whatever is stored (spec "The invariant"; CLAUDE.md,
 * design principle 2). Stored layouts are untrusted: an entry that doesn't
 * fit is dropped, one by one.
 */

export type { LayoutRow } from "./displayOrder.js";

/**
 * A two-sided boundary in one run: `o` the first removed line after it,
 * `n` the first added line after it, null for a side whose lines are all
 * before it (the run's end on that side). One on the run's first lines
 * (nothing before it) is the run's marker: no boundary, but the run is the
 * reviewer's (applyLayout).
 */
export interface LayoutCut {
	o: number | null;
	n: number | null;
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
interface LayoutPart {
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
	/**
	 * Every changed row in the order the page shows it under this layout:
	 * cluster by cluster, each cluster's rows in the file's display order
	 * (orderedRows).
	 */
	order: LayoutRow[];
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

/** A split point in a run: removed lines before it, added lines before it. */
type Point = readonly [number, number];
const le = (a: Point, b: Point) => a[0] <= b[0] && a[1] <= b[1];
const same = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];
const pointKey = (p: Point) => `${p[0]},${p[1]}`;
/** A chain (every two comparable) in order. */
const byPlace = (a: Point, b: Point) => a[0] + a[1] - (b[0] + b[1]);

/** A git hunk's changed rows (OrderedRows.run), each side in its order. */
interface Run {
	/** Its first row's index in OrderedRows (the rows are consecutive). */
	first: number;
	end: number;
	/** Its removed lines' numbers, ascending; added ones. */
	olds: number[];
	news: number[];
	/** A row's place on its side. */
	at: Map<string, number>;
	/** The default boundaries: between its pieces. */
	defaults: Point[];
}

const runMemo = new WeakMap<OrderedRows, Run[]>();

/** The runs of `o`, in order (memoized per OrderedRows). */
function runsOf(o: OrderedRows): Run[] {
	const hit = runMemo.get(o);
	if (hit) return hit;
	const out: Run[] = [];
	for (let i = 0; i < o.rows.length; i++) {
		if (gapBefore(o, i)) {
			out.push({
				first: i,
				end: i,
				olds: [],
				news: [],
				at: new Map(),
				defaults: [],
			});
		}
		const r = out[out.length - 1] as Run;
		r.end = i + 1;
		const [side, no] = o.rows[i] as LayoutRow;
		(side === "o" ? r.olds : r.news).push(no);
	}
	for (const r of out) {
		r.olds.sort((a, b) => a - b);
		r.news.sort((a, b) => a - b);
		r.olds.forEach((no, k) => {
			r.at.set(`o${no}`, k);
		});
		r.news.forEach((no, k) => {
			r.at.set(`n${no}`, k);
		});
		// A piece's rows are consecutive, so at a piece's first row every
		// line of the pieces before it has been seen.
		let olds = 0;
		let news = 0;
		for (let i = r.first; i < r.end; i++) {
			if (i > r.first && o.piece[i] !== o.piece[i - 1]) {
				r.defaults.push([olds, news]);
			}
			if ((o.rows[i] as LayoutRow)[0] === "o") olds++;
			else news++;
		}
	}
	runMemo.set(o, out);
	return out;
}

const endOf = (r: Run): Point => [r.olds.length, r.news.length];

/** A point as stored. */
const cutAt = (r: Run, p: Point, by: string): LayoutCut => ({
	o: p[0] < r.olds.length ? (r.olds[p[0]] as number) : null,
	n: p[1] < r.news.length ? (r.news[p[1]] as number) : null,
	by,
});

/** A stored cut's run and point, or undefined when it names none. */
function pointOf(
	o: OrderedRows,
	runs: readonly Run[],
	e: unknown,
): { run: number; p: Point } | undefined {
	const sides = { o: field(e, "o"), n: field(e, "n") } as const;
	let run: number | undefined;
	for (const side of ["o", "n"] as const) {
		const v = sides[side];
		if (v === null) continue;
		if (!Number.isSafeInteger(v) || (v as number) <= 0) return undefined;
		const r = runOfRow(o, runs, `${side}${v}`);
		if (r === undefined || (run !== undefined && run !== r)) return undefined;
		run = r;
	}
	if (run === undefined) return undefined;
	const r = runs[run] as Run;
	const place = (side: "o" | "n", v: unknown) =>
		v === null
			? (side === "o" ? r.olds : r.news).length
			: (r.at.get(`${side}${v}`) as number);
	const p: Point = [place("o", sides.o), place("n", sides.n)];
	if (same(p, endOf(r))) return undefined;
	return { run, p };
}

const rowRuns = new WeakMap<OrderedRows, Map<string, number>>();
function runOfRow(
	o: OrderedRows,
	runs: readonly Run[],
	key: string,
): number | undefined {
	let m = rowRuns.get(o);
	if (!m) {
		m = new Map();
		runs.forEach((r, k) => {
			for (let i = r.first; i < r.end; i++) {
				m?.set(rowKey(o.rows[i] as LayoutRow), k);
			}
		});
		rowRuns.set(o, m);
	}
	return m.get(key);
}

/** The stored cuts that fit, by run: a chain per run, the first written kept. */
function validCuts(
	o: OrderedRows,
	runs: readonly Run[],
	stored: unknown,
): Map<number, { p: Point; by: string }[]> {
	const out = new Map<number, { p: Point; by: string }[]>();
	for (const e of entries(stored, "cuts")) {
		const at = pointOf(o, runs, e);
		if (!at) continue;
		const list = out.get(at.run) ?? [];
		if (
			!list.every((c) => !same(c.p, at.p) && (le(c.p, at.p) || le(at.p, c.p)))
		)
			continue;
		list.push({ p: at.p, by: author(e) });
		out.set(at.run, list);
	}
	return out;
}

/** The joins that fit: adjacent rows with a gap between, one per gap. */
function validJoins(o: OrderedRows, stored: unknown): LayoutJoin[] {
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
	return joins;
}

/** Applied: each row's layout cluster, and the rows in the layout's order. */
export interface AppliedLayout {
	/** cluster[i]: rows[i]'s layout cluster (0, 1, ...; in order). */
	cluster: number[];
	/** Row indexes in the order the page shows them (FileLayout.order). */
	order: number[];
	/** Indexes in `order` where clusters start (none when there are no rows). */
	starts: number[];
	custom: boolean;
	valid: StoredLayout;
}

/** A run's boundaries (no marker), given its stored cuts. */
const boundsOf = (r: Run, stored: { p: Point }[] | undefined): Point[] =>
	stored
		? stored
				.map((c) => c.p)
				.filter((p) => !same(p, [0, 0]))
				.sort(byPlace)
		: r.defaults;

/**
 * Each row's layout cluster under a stored layout (raw, untrusted), the
 * layout's order, and the stored entries that took effect. A run with a
 * stored cut is the reviewer's: its stored cuts are its boundaries;
 * another keeps its default ones (between its pieces). A gap between runs
 * is a boundary unless joined.
 */
export function applyLayout(o: OrderedRows, stored: unknown): AppliedLayout {
	const n = o.rows.length;
	if (n === 0) {
		return { cluster: [], order: [], starts: [], custom: false, valid: NONE() };
	}
	const runs = runsOf(o);
	const cuts = validCuts(o, runs, stored);
	const joins = validJoins(o, stored);
	const joined = new Set(joins.map((j) => rowKey(j.before)));
	const cluster = new Array<number>(n).fill(0);
	let k = -1;
	runs.forEach((r, ri) => {
		if (ri === 0 || !joined.has(rowKey(o.rows[r.first] as LayoutRow))) k++;
		const bounds = boundsOf(r, cuts.get(ri));
		for (let i = r.first; i < r.end; i++) {
			const row = o.rows[i] as LayoutRow;
			const x = r.at.get(rowKey(row)) as number;
			const side = row[0] === "o" ? 0 : 1;
			let c = 0;
			for (const b of bounds) if (x >= b[side]) c++;
			cluster[i] = k + c;
		}
		k += bounds.length;
	});
	const order = [...cluster.keys()].sort(
		(a, b) => (cluster[a] as number) - (cluster[b] as number) || a - b,
	);
	const starts: number[] = [];
	order.forEach((i, at) => {
		if (at === 0 || cluster[i] !== cluster[order[at - 1] as number])
			starts.push(at);
	});
	const valid: StoredLayout = {
		cuts: [...cuts.entries()]
			.sort((a, b) => a[0] - b[0])
			.flatMap(([ri, list]) =>
				[...list]
					.sort((a, b) => byPlace(a.p, b.p))
					.map((c) => cutAt(runs[ri] as Run, c.p, c.by)),
			),
		joins,
	};
	return {
		cluster,
		order,
		starts,
		custom: valid.cuts.length + valid.joins.length > 0,
		valid,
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
	const applied = applyLayout(o, stored);
	const { starts, custom, valid } = applied;
	const shown = applied.order;
	const out: LayoutCluster[] = [];
	for (let k = 0; k < starts.length; k++) {
		const rows = shown.slice(starts[k], starts[k + 1] ?? shown.length);
		// Grouped by piece in first-seen order; a piece seen twice in one
		// cluster is still one part, so no line is ever in two parts.
		const byPiece = new Map<number, number[]>();
		for (const i of rows) {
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
			id: clusterId(rows.map((i) => o.rows[i] as LayoutRow)),
			parts,
			lines: rows.length,
		};
		if (ws) lc.whitespaceOnly = true;
		out.push(lc);
	}
	return {
		custom,
		clusters: out,
		valid,
		order: shown.map((i) => o.rows[i] as LayoutRow),
	};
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

/**
 * A layout edit. Split makes the picked lines one cluster: `from`..`to`,
 * every row between them in the layout's order (FileLayout.order: what the
 * page shows, unified), or `rows`, the picked rows themselves (side by
 * side: the rows' lines). In each run a pick is a range on each side, its
 * least to its greatest picked line. A side a run's pick has no line on
 * splits where the view showed the pick: `before` and `after` are the
 * view's last line of each side above the pick and its first line of each
 * side below it (the drawn rows, with Ignore whitespace and side by side
 * as shown); the pick's first run splits after `before`'s line of that
 * side (none in the run: at its start), its last run before `after`'s
 * (none in the run: at its end). Without them, the layout's order says
 * where the pick showed.
 */
export type LayoutEdit =
	| { op: "split"; from: LayoutRow; to: LayoutRow }
	| {
			op: "split";
			rows: LayoutRow[];
			before?: LayoutRow[];
			after?: LayoutRow[];
	  }
	| { op: "merge"; ids: string[] }
	| { op: "reset" };
export type EditResult =
	| { ok: true; layout: StoredLayout | null; changed: boolean }
	| { ok: false; reason: string; ids?: string[] };

const refuse = (reason: string, ids?: string[]): EditResult =>
	ids ? { ok: false, reason, ids } : { ok: false, reason };

/** A list's least and greatest (a pick can be long: no spread). */
const least = (xs: readonly number[]) =>
	xs.reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
const most = (xs: readonly number[]) =>
	xs.reduce((a, b) => Math.max(a, b), Number.NEGATIVE_INFINITY);

const sideName = (r: LayoutRow) => (r[0] === "o" ? "LEFT" : "RIGHT");

/**
 * A reviewer's or agent's edit as a new stored layout (spec "Writing a
 * run's cuts"; CAR-240). Starts from the entries of `stored` that take
 * effect (junk is dropped) and writes `by` on what it adds. A run's stored
 * cuts are its whole set (with its marker when the set is empty), so the
 * first edit inside a run stores every boundary showing there; an edit
 * that leaves a run's boundaries at its defaults stores none for it, and
 * a join at a gap the edit opens is removed: undo, never a stack. A split
 * makes exactly the picked lines one cluster (owner, 2026-12-07): its two
 * edges become boundaries, the boundaries inside it go, and one crossing
 * it (before it on one side, after it on the other) moves to its edge on
 * that side. Refuses, never truncates, a layout past MAX_LAYOUT_ENTRIES; a
 * `by` over MAX_LAYOUT_BY code points is cut to it. `layout` is null when
 * no entry is left; `changed` says whether the entries differ from the
 * valid stored ones.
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
	const applied = applyLayout(o, stored);
	const before = applied.valid;
	const sig = (l: StoredLayout | null): Set<string> =>
		new Set([
			...(l?.cuts ?? []).map((c) => `c${c.o}:${c.n}:${c.by}`),
			...(l?.joins ?? []).map(
				(j) => `j${rowKey(j.after)}:${rowKey(j.before)}:${j.by}`,
			),
		]);
	if (edit.op === "reset") {
		return { ok: true, layout: null, changed: sig(before).size > 0 };
	}

	const runs = runsOf(o);
	const index = new Map<string, number>();
	o.rows.forEach((r, i) => {
		index.set(rowKey(r), i);
	});
	const runOf = (i: number): number =>
		runOfRow(o, runs, rowKey(o.rows[i] as LayoutRow)) as number;
	// Each reviewer's run: its stored points (marker included) with their authors.
	const customs = new Map<number, Map<string, { p: Point; by: string }>>();
	for (const [ri, list] of validCuts(o, runs, before)) {
		customs.set(ri, new Map(list.map((c) => [pointKey(c.p), c])));
	}
	const joins = new Map<string, LayoutJoin>();
	for (const j of before.joins) joins.set(rowKey(j.before), j);

	const bounds = (ri: number): Point[] => {
		const c = customs.get(ri);
		return boundsOf(runs[ri] as Run, c ? [...c.values()] : undefined);
	};
	const setBounds = (ri: number, points: readonly Point[]) => {
		const r = runs[ri] as Run;
		const keep = new Map<string, Point>();
		for (const p of points) {
			if (!same(p, [0, 0]) && !same(p, endOf(r))) keep.set(pointKey(p), p);
		}
		const list = [...keep.values()].sort(byPlace);
		const prev = customs.get(ri);
		if (
			list.length === r.defaults.length &&
			list.every((p, k) => same(p, r.defaults[k] as Point))
		) {
			customs.delete(ri);
			return;
		}
		const next = new Map<string, { p: Point; by: string }>();
		const put = (p: Point) => {
			const k = pointKey(p);
			next.set(k, { p, by: prev?.get(k)?.by ?? by });
		};
		if (list.length === 0) put([0, 0]);
		for (const p of list) put(p);
		customs.set(ri, next);
	};
	const gapKey = (ri: number) =>
		rowKey(o.rows[(runs[ri] as Run).first] as LayoutRow);
	const openGap = (ri: number) => {
		if (ri > 0 && ri < runs.length) joins.delete(gapKey(ri));
	};
	const closeGap = (ri: number) => {
		const k = gapKey(ri);
		if (joins.has(k)) return;
		const first = (runs[ri] as Run).first;
		joins.set(k, {
			after: o.rows[first - 1] as LayoutRow,
			before: o.rows[first] as LayoutRow,
			by,
		});
	};
	/** Makes [lo, hi) of run ri one cluster: edges cut, inside cleared, crossings moved. */
	const splitIn = (ri: number, lo: Point, hi: Point) => {
		const out: Point[] = [lo, hi];
		for (const c of bounds(ri)) {
			if (le(lo, c) && le(c, hi)) continue;
			out.push(
				le(lo, c)
					? [Math.max(c[0], hi[0]), Math.max(c[1], hi[1])]
					: [Math.min(c[0], lo[0]), Math.min(c[1], lo[1])],
			);
		}
		setBounds(ri, out);
	};

	if (edit.op === "split") {
		// The pick in the layout's order: where each row shows.
		const shownAt = new Map<number, number>();
		applied.order.forEach((i, at) => {
			shownAt.set(i, at);
		});
		/** Run ri's rows of `side` the layout shows before place `upTo`. */
		const shownBefore = (ri: number, side: "o" | "n", upTo: number): number => {
			const r = runs[ri] as Run;
			let count = 0;
			for (let i = r.first; i < r.end; i++) {
				if (
					(o.rows[i] as LayoutRow)[0] === side &&
					(shownAt.get(i) as number) < upTo
				)
					count++;
			}
			return count;
		};
		let ra: number;
		let rb: number;
		let lo: Point;
		let hi: Point;
		if ("rows" in edit) {
			const picked: number[] = [];
			for (const r of edit.rows) {
				const i = index.get(rowKey(r));
				if (i === undefined)
					return refuse(`Not a changed line: ${sideName(r)} ${r[1]}`);
				picked.push(i);
			}
			if (picked.length === 0) return refuse("Nothing to split");
			const runsPicked = picked.map(runOf);
			ra = least(runsPicked);
			rb = most(runsPicked);
			/** A hint's lines' places by run and side: the greatest, or the least. */
			const placesOf = (
				list: readonly LayoutRow[] | undefined,
				top: boolean,
			) => {
				const out = new Map<string, number>();
				for (const r of list ?? []) {
					const i = index.get(rowKey(r));
					if (i === undefined) continue;
					const k = `${runOf(i)}${r[0]}`;
					const at = (runs[runOf(i)] as Run).at.get(rowKey(r)) as number;
					const was = out.get(k);
					out.set(
						k,
						was === undefined
							? at
							: top
								? Math.max(was, at)
								: Math.min(was, at),
					);
				}
				return out;
			};
			const above = placesOf(edit.before, true);
			const below = placesOf(edit.after, false);
			const edge = (ri: number, last: boolean): Point => {
				const r = runs[ri] as Run;
				const mine = picked.filter((i) => runOf(i) === ri);
				const shown = mine.map((i) => shownAt.get(i) as number);
				const side = (s: "o" | "n"): number => {
					const at = mine
						.filter((i) => (o.rows[i] as LayoutRow)[0] === s)
						.map((i) => r.at.get(rowKey(o.rows[i] as LayoutRow)) as number);
					if (at.length > 0) {
						return last ? most(at) + 1 : least(at);
					}
					// An empty side: where the view showed the pick.
					if (last) {
						if (edit.after) {
							return (
								below.get(`${ri}${s}`) ?? (s === "o" ? r.olds : r.news).length
							);
						}
						return shownBefore(ri, s, most(shown) + 1);
					}
					if (edit.before) return (above.get(`${ri}${s}`) ?? -1) + 1;
					return shownBefore(ri, s, least(shown));
				};
				return [side("o"), side("n")];
			};
			lo = edge(ra, false);
			hi = edge(rb, true);
			if (ra === rb) {
				// An empty side splits at one place.
				const mine = picked.map((i) => (o.rows[i] as LayoutRow)[0]);
				if (!mine.includes("o")) hi = [lo[0], hi[1]];
				if (!mine.includes("n")) hi = [hi[0], lo[1]];
			}
		} else {
			const i = index.get(rowKey(edit.from));
			const j = index.get(rowKey(edit.to));
			for (const [r, x] of [
				[edit.from, i],
				[edit.to, j],
			] as const) {
				if (x === undefined) {
					return refuse(`Not a changed line: ${sideName(r)} ${r[1]}`);
				}
			}
			const a = shownAt.get(i as number) as number;
			const b = shownAt.get(j as number) as number;
			if (b < a) return refuse("to comes before from");
			ra = runOf(i as number);
			rb = runOf(j as number);
			lo = [shownBefore(ra, "o", a), shownBefore(ra, "n", a)];
			hi = [shownBefore(rb, "o", b + 1), shownBefore(rb, "n", b + 1)];
		}
		if (ra === rb) {
			if (same(lo, hi)) return refuse("Nothing to split");
			splitIn(ra, lo, hi);
		} else {
			splitIn(ra, lo, endOf(runs[ra] as Run));
			for (let r = ra + 1; r < rb; r++) setBounds(r, []);
			splitIn(rb, [0, 0], hi);
			for (let r = ra + 1; r <= rb; r++) closeGap(r);
		}
		if (same(lo, [0, 0])) openGap(ra);
		if (same(hi, endOf(runs[rb] as Run))) openGap(rb + 1);
	} else {
		const { starts, order: shown, cluster } = applyLayout(o, current());
		const n = shown.length;
		const idOf = starts.map((s, k) =>
			clusterId(
				shown.slice(s, starts[k + 1] ?? n).map((i) => o.rows[i] as LayoutRow),
			),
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
		// Each boundary between two of them: a gap, or a point in a run.
		const gaps: number[] = [];
		const points = new Map<number, string[]>();
		for (let k = lo + 1; k <= hi; k++) {
			const firstRow = shown[starts[k] as number] as number;
			const ri = runOf(firstRow);
			const r = runs[ri] as Run;
			let olds = 0;
			let news = 0;
			for (let i = r.first; i < r.end; i++) {
				if ((cluster[i] as number) >= k) continue;
				if ((o.rows[i] as LayoutRow)[0] === "o") olds++;
				else news++;
			}
			if (olds + news === 0) gaps.push(ri);
			else points.set(ri, [...(points.get(ri) ?? []), pointKey([olds, news])]);
		}
		for (const ri of gaps) closeGap(ri);
		for (const [ri, keys] of points) {
			setBounds(
				ri,
				bounds(ri).filter((p) => !keys.includes(pointKey(p))),
			);
		}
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

	/** The entries now: runs in order, each run's points in order; joins in row order. */
	function current(): StoredLayout {
		return {
			cuts: [...customs.entries()]
				.sort((a, b) => a[0] - b[0])
				.flatMap(([ri, m]) =>
					[...m.values()]
						.sort((a, b) => byPlace(a.p, b.p))
						.map((c) => cutAt(runs[ri] as Run, c.p, c.by)),
				),
			joins: [...joins.entries()]
				.sort(
					(a, b) => (index.get(a[0]) as number) - (index.get(b[0]) as number),
				)
				.map(([, j]) => j),
		};
	}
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
 * an added line maps through `head`, a removed one through `base`. A
 * reviewer's run (one with stored cuts in `source`, the file's rows the
 * layout was stored on) stays the reviewer's in the run its lines land in
 * (its marker there when no cut of it is kept), and each of its cuts is kept only when both sides
 * still separate the same lines: a side's first line after the cut maps
 * onto a changed line of that run (a side at the run's end: its last line
 * maps into the run, and the run has no line past it), and the cut still
 * falls inside the run. Cuts that would cross one kept earlier drop. A
 * join is kept only when both its rows map and are still adjacent changed
 * rows with a gap between them, so a join never grows over lines nobody
 * joined. `by` is kept. Null when nothing is left (the default layout).
 * Dropping only joins clusters: it moves boundaries, never a mark, never
 * a line (principle 2).
 */
export function carryLayout(
	stored: StoredLayout,
	map: LayoutMap,
	target: OrderedRows,
	source: OrderedRows,
): StoredLayout | null {
	const head = map.head === null ? IDENTITY : createLineMapper(map.head);
	const base: LineMapper | null =
		map.base === "none"
			? null
			: map.base === null
				? IDENTITY
				: createLineMapper(map.base);
	const from = runsOf(source);
	const to = runsOf(target);
	/** A source line's image: its target run and place, if a changed line. */
	const image = (
		side: "o" | "n",
		no: number,
	): { run: number; at: number } | undefined => {
		const mapper = side === "n" ? head : base;
		const line = mapper?.oldToNew(no) ?? null;
		if (line === null) return undefined;
		const run = runOfRow(target, to, `${side}${line}`);
		if (run === undefined) return undefined;
		return { run, at: (to[run] as Run).at.get(`${side}${line}`) as number };
	};
	const out = new Map<number, { p: Point; by: string }[]>();
	const add = (ri: number, p: Point, by: string) => {
		const list = out.get(ri) ?? [];
		if (list.every((c) => !same(c.p, p) && (le(c.p, p) || le(p, c.p)))) {
			list.push({ p, by });
		}
		out.set(ri, list);
	};
	for (const [ri, list] of validCuts(source, from, stored)) {
		const r = from[ri] as Run;
		// The run its lines land in: its first line that maps.
		let tr: number | undefined;
		for (const [side, lines] of [
			["o", r.olds],
			["n", r.news],
		] as const) {
			for (const no of lines) {
				tr ??= image(side, no)?.run;
			}
		}
		if (tr === undefined) continue;
		const t = to[tr] as Run;
		const kept = out.get(tr)?.length ?? 0;
		for (const { p, by } of list) {
			if (same(p, [0, 0])) continue;
			const place = (k: 0 | 1): number | undefined => {
				const side = k === 0 ? "o" : "n";
				const lines = k === 0 ? r.olds : r.news;
				const all = k === 0 ? t.olds : t.news;
				const x = p[k];
				if (x < lines.length) {
					const img = image(side, lines[x] as number);
					return img?.run === tr ? img.at : undefined;
				}
				if (lines.length === 0) return all.length === 0 ? 0 : undefined;
				const img = image(side, lines[lines.length - 1] as number);
				return img?.run === tr && img.at === all.length - 1
					? all.length
					: undefined;
			};
			const i = place(0);
			const j = place(1);
			if (i === undefined || j === undefined) continue;
			if (same([i, j], endOf(t))) continue;
			add(tr, [i, j], by);
		}
		// None kept: the run stays the reviewer's, one cluster (its marker).
		if ((out.get(tr)?.length ?? 0) === kept) {
			const marker = list.find((c) => same(c.p, [0, 0])) ?? list[0];
			add(tr, [0, 0], marker?.by ?? "");
		}
	}
	const cuts: LayoutCut[] = [...out.entries()]
		.sort((a, b) => a[0] - b[0])
		.flatMap(([ri, list]) =>
			[...list]
				.sort((a, b) => byPlace(a.p, b.p))
				.map((c) => cutAt(to[ri] as Run, c.p, c.by)),
		);
	const targetAt = new Map<string, number>();
	target.rows.forEach((r, i) => {
		targetAt.set(rowKey(r), i);
	});
	const rowImage = (x: unknown): number | undefined => {
		if (!Array.isArray(x) || x.length !== 2) return undefined;
		const [side, no] = x as unknown[];
		if (!Number.isSafeInteger(no) || (no as number) <= 0) return undefined;
		const mapper = side === "n" ? head : side === "o" ? base : null;
		const line = mapper?.oldToNew(no as number) ?? null;
		if (line === null) return undefined;
		return targetAt.get(`${side}${line}`);
	};
	const joinAt = new Set<number>();
	const joins: LayoutJoin[] = [];
	for (const e of entries(stored, "joins")) {
		const a = rowImage(field(e, "after"));
		const b = rowImage(field(e, "before"));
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
