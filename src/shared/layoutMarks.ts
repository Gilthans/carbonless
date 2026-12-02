import { fileLayout, type LayoutCluster } from "./layout.js";
import { fromIndexes, type LineRanges, subtract, union } from "./lineRanges.js";
import { changeFor, marksOf, viewOfLines } from "./pieces.js";
import type { Cluster, ClusterView, FileView, StateChange } from "./types.js";

/**
 * Layout clusters' state and marks (CAR-240, spec "Marks"). Marks stay
 * stored per line on the snapshot's clusters (CAR-373); a layout cluster
 * only reads them, and a tick on it writes line marks on the clusters
 * under it, within its own lines. So no layout can make a line read
 * reviewed that no human marked, and a tick never marks a line outside
 * the layout cluster ticked (CLAUDE.md, design principle 2).
 */

/** A layout cluster's part: its whole cluster as marked, and its lines in it. */
export interface LayoutPart {
	whole: ClusterView;
	lines: LineRanges;
}

/**
 * A layout cluster as a box shows it: a ClusterView keyed `layout:<id>`,
 * its lines in part order (each part's lines in their cluster's order,
 * parts concatenated: its own line index), its state from its parts'
 * lines. Its `removed`/`added` hold its texts; its line index is the
 * parts', not removed-then-added. Never a key a mark is stored on: a
 * change for it is written per part (layoutChanges).
 */
export interface LayoutView {
	cluster: LayoutCluster;
	view: ClusterView;
	parts: LayoutPart[];
}

export const LAYOUT_KEY_PREFIX = "layout:";

/** Cluster fields a layout depends on (all but marks). */
const SHAPE: readonly (keyof Cluster)[] = [
	"key",
	"kind",
	"label",
	"oldStart",
	"oldCount",
	"newStart",
	"newCount",
	"removed",
	"added",
	"lines",
	"noNewlineOld",
	"noNewlineNew",
	"whitespaceOnly",
	"split",
];

const sameShape = (a: readonly Cluster[], b: readonly Cluster[]): boolean =>
	a.length === b.length &&
	a.every((x, i) => {
		const y = b[i] as Cluster;
		return SHAPE.every((f) => x[f] === y[f]);
	});

/**
 * The full clusters a filtered list was cut from (withoutWhitespaceOnly):
 * a layout is read over the whole file, then parts the list lacks drop.
 */
const fullOf = new WeakMap<readonly Cluster[], readonly Cluster[]>();

/** Records that `shown` is `full` with some clusters left out. */
export function noteFiltered(
	shown: readonly Cluster[],
	full: readonly Cluster[],
): void {
	fullOf.set(shown, fullOf.get(full) ?? full);
}

/**
 * One array per snapshot shape (ruling PF5): a file's clusters as marked
 * are a new array (and new objects) every time a mark changes, while
 * their texts (`removed`, `added`) keep their identity (the coverage join
 * spreads the snapshot's clusters; the web's query keeps equal data).
 * The layout is memoized on this array, so a mark never rebuilds it.
 * Matched on every field but the marks, so a different shape never
 * shares one.
 */
const shapes = new WeakMap<object, (readonly Cluster[])[]>();
function snapshotOf(clusters: readonly Cluster[]): readonly Cluster[] {
	const anchor = clusters[0]?.removed;
	if (!anchor) return clusters;
	const known = shapes.get(anchor) ?? [];
	const hit = known.find((s) => sameShape(s, clusters));
	if (hit) return hit;
	// The shape only, so no mark is kept alive or read from it.
	const shape = clusters.map((c): Cluster => {
		const out = {} as Record<string, unknown>;
		for (const f of SHAPE) if (c[f] !== undefined) out[f] = c[f];
		return out as unknown as Cluster;
	});
	known.push(shape);
	// A handful of shapes per anchor at most; never grow without bound.
	if (known.length > 8) known.shift();
	shapes.set(anchor, known);
	return shape;
}

type File = Pick<FileView, "clusters" | "layout">;

const viewsMemo = new WeakMap<
	readonly ClusterView[],
	WeakMap<object, LayoutView[] | null>
>();

/**
 * The file's layout clusters with their marks, or null under the default
 * layout (none stored, or none of it takes effect). Parts whose cluster
 * the file doesn't list (a filtered file) are dropped, and a layout
 * cluster left with none. Memoized per (clusters array, layout object).
 */
export function layoutViews(file: File): LayoutView[] | null {
	const stored = file.layout;
	if (typeof stored !== "object" || stored === null) return null;
	let byLayout = viewsMemo.get(file.clusters);
	if (!byLayout) {
		byLayout = new WeakMap();
		viewsMemo.set(file.clusters, byLayout);
	}
	if (byLayout.has(stored)) return byLayout.get(stored) ?? null;
	const out = buildViews(file.clusters, stored);
	byLayout.set(stored, out);
	return out;
}

function buildViews(
	clusters: readonly ClusterView[],
	stored: object,
): LayoutView[] | null {
	const full = fullOf.get(clusters) ?? clusters;
	const layout = fileLayout(snapshotOf(full), stored);
	if (!layout.custom) return null;
	// Keys shared by two clusters get the default layout (fileLayout), so
	// within a custom one each key names one cluster.
	const byKey = new Map<string, ClusterView>();
	for (const c of clusters) if (c.kind === "lines") byKey.set(c.key, c);
	const out: LayoutView[] = [];
	for (const lc of layout.clusters) {
		const parts: LayoutPart[] = [];
		for (const p of lc.parts) {
			const whole = byKey.get(p.key);
			if (whole && p.lines.length > 0) parts.push({ whole, lines: p.lines });
		}
		if (parts.length === 0) continue;
		out.push({ cluster: lc, view: viewOf(lc, parts), parts });
	}
	return out;
}

const indexes = (ranges: LineRanges): number[] =>
	ranges.flatMap(([s, e]) => Array.from({ length: e - s }, (_, i) => s + i));

function viewOf(lc: LayoutCluster, parts: LayoutPart[]): ClusterView {
	const removed: string[] = [];
	const added: string[] = [];
	let oldStart: number | undefined;
	let newStart: number | undefined;
	const reviewed: number[] = [];
	const crossed: number[] = [];
	let at = 0;
	for (const { whole, lines } of parts) {
		const marks = marksOf(whole);
		const r = new Set(indexes(marks.reviewed));
		const x = new Set(indexes(marks.crossed));
		const nRemoved = whole.removed.length;
		for (const i of indexes(lines)) {
			if (i < nRemoved) {
				oldStart ??= whole.oldStart + i;
				removed.push(whole.removed[i] as string);
			} else {
				newStart ??= whole.newStart + i - nRemoved;
				added.push(whole.added[i - nRemoved] as string);
			}
			if (r.has(i)) reviewed.push(at);
			else if (x.has(i)) crossed.push(at);
			at++;
		}
	}
	const first = (parts[0] as LayoutPart).whole;
	const shape: Cluster = {
		key: `${LAYOUT_KEY_PREFIX}${lc.id}`,
		kind: "lines",
		oldStart: oldStart ?? first.oldStart,
		oldCount: removed.length,
		newStart: newStart ?? first.newStart,
		newCount: added.length,
		removed,
		added,
		lines: at,
		...(parts.every((p) => p.whole.whitespaceOnly)
			? { whitespaceOnly: true as const }
			: {}),
	};
	// Read from its lines alone, as a cluster marked by lines is: whole
	// marks of its parts become lines here, never more.
	const view = viewOfLines(
		shape,
		fromIndexes(reviewed),
		fromIndexes(crossed),
	) ?? { ...shape, state: "unreviewed" };
	// A whole mark's reason and carry hold for every line of its cluster,
	// so for any part of it: shown when every part's cluster agrees.
	const wholes = parts.map((p) => p.whole);
	if (view.state === "crossed-off") {
		const reason = wholes[0]?.reason;
		if (
			reason &&
			wholes.every((w) => w.state === "crossed-off" && w.reason === reason)
		) {
			view.reason = reason;
		}
	}
	const c0 = wholes[0]?.carried;
	if (
		view.state !== "unreviewed" &&
		c0 &&
		wholes.every(
			(w) =>
				w.state !== "unreviewed" &&
				w.carried?.from === c0.from &&
				w.carried?.rule === c0.rule,
		)
	) {
		view.carried = { from: c0.from, rule: c0.rule };
	}
	return view;
}

/**
 * A tick on a layout cluster as line marks on the clusters under it, one
 * change per part, each within the part's lines (the rest of its cluster
 * keeps its marks). `toggle`: every line reviewed from unreviewed (its
 * crossings undone), else every line unmarked. `crossOff`: every line
 * crossed off, else (crossed off) uncrossed: crossOffChange per part.
 */
export function layoutChanges(
	lv: LayoutView,
	action: "toggle" | "crossOff",
): StateChange[] {
	const state = lv.view.state;
	return lv.parts.map(({ whole, lines }) => {
		const { reviewed, crossed } = marksOf(whole);
		if (action === "toggle") {
			return state === "unreviewed"
				? changeFor(whole, union(reviewed, lines), subtract(crossed, lines))
				: changeFor(whole, subtract(reviewed, lines), subtract(crossed, lines));
		}
		return state === "crossed-off"
			? changeFor(whole, reviewed, subtract(crossed, lines))
			: changeFor(whole, subtract(reviewed, lines), union(crossed, lines));
	});
}

const unitsMemo = new WeakMap<
	readonly ClusterView[],
	WeakMap<object, ClusterView[]>
>();

/**
 * The file's units, what the clusters count and the boxes count: its
 * file-level clusters, then its layout clusters' views under a custom
 * layout; its clusters as they are under the default.
 */
export function unitClusters(file: File): ClusterView[] {
	const views = layoutViews(file);
	if (!views) return file.clusters;
	const stored = file.layout as object;
	let byLayout = unitsMemo.get(file.clusters);
	if (!byLayout) {
		byLayout = new WeakMap();
		unitsMemo.set(file.clusters, byLayout);
	}
	let hit = byLayout.get(stored);
	if (!hit) {
		hit = [
			...file.clusters.filter((c) => c.kind !== "lines"),
			...views.map((v) => v.view),
		];
		byLayout.set(stored, hit);
	}
	return hit;
}

/** A file's layout clusters in display order, for the joins between them. */
export interface LayoutOrder {
	/** Each layout cluster's id → its place in display order. */
	rank: ReadonlyMap<string, number>;
	/** A line cluster's key → the layout cluster it starts in. */
	idOfKey: ReadonlyMap<string, string>;
}

const orderMemo = new WeakMap<object, LayoutOrder>();

/**
 * The file's layout clusters, default or custom, in display order (CAR-240,
 * the Advanced setting's join): which two are adjacent, so a divider
 * between them may offer to merge them, and under the default layout
 * which one each cluster is. Read over the snapshot's shape, so a mark
 * doesn't rebuild it.
 */
export function layoutOrder(file: File): LayoutOrder {
	const full = fullOf.get(file.clusters) ?? file.clusters;
	const stored =
		typeof file.layout === "object" && file.layout !== null
			? file.layout
			: null;
	const layout = fileLayout(snapshotOf(full), stored);
	let hit = orderMemo.get(layout);
	if (!hit) {
		const rank = new Map<string, number>();
		const idOfKey = new Map<string, string>();
		layout.clusters.forEach((c, i) => {
			rank.set(c.id, i);
			for (const p of c.parts)
				if (!idOfKey.has(p.key)) idOfKey.set(p.key, c.id);
		});
		hit = { rank, idOfKey };
		orderMemo.set(layout, hit);
	}
	return hit;
}
