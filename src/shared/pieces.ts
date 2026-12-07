import { groupByBlocks } from "./blockCut.js";
import { hunkItems } from "./hunkPairs.js";
import { HUNK_ALIGN_WORD_OPS } from "./linePairing.js";
import {
	all,
	contains,
	covers,
	fromIndexes,
	intersect,
	type LineRanges,
	normalize,
	size,
	subtract,
	union,
	within,
} from "./lineRanges.js";
import { blockOfLine, type MdBlock } from "./markdownBlocks.js";
import type {
	Cluster,
	ClusterState,
	ClusterView,
	DiffLine,
	SinceMark,
	StateChange,
} from "./types.js";

/**
 * Marks on part of a cluster. The since view can show one cluster of the
 * viewed snapshot as several pieces (runs of its lines with carried lines
 * between them as context); each piece is reviewed on its own, as a
 * cluster is in an ordinary review, and stores a mark on its own lines
 * (`lines-reviewed`, docs/review-data-storage.md). The full diff shows a
 * partly reviewed cluster as mixed. Lines are indexed as in lineRanges.ts.
 */

/** The index of `line` among the cluster's lines in its own diff (the full diff), if it is one. */
export function lineIndex(
	cluster: Pick<
		Cluster,
		"kind" | "oldStart" | "newStart" | "removed" | "added"
	>,
	line: Pick<DiffLine, "kind" | "oldNo" | "newNo">,
): number | undefined {
	if (cluster.kind !== "lines") return undefined;
	const removed = cluster.removed.length;
	if (line.kind === "del" && line.oldNo !== undefined) {
		const i = line.oldNo - cluster.oldStart;
		return i >= 0 && i < removed ? i : undefined;
	}
	if (line.kind === "add" && line.newNo !== undefined) {
		const i = line.newNo - cluster.newStart;
		return i >= 0 && i < cluster.added.length ? removed + i : undefined;
	}
	return undefined;
}

/** What the engine knows of a cluster's lines beyond the since view's hunks. */
export interface PieceFacts {
	/**
	 * The cluster's line `index` is unchanged since a line the reviewer
	 * reviewed on the compared patch set (an added line the same as one a
	 * reviewed cluster added there; a removed base line a reviewed cluster
	 * removed there too). Only such a line no piece shows may join a piece.
	 */
	vouched?: (index: number) => boolean;
	/**
	 * A shown removed line's line in the new merge base, by position (the
	 * since view numbers it in the compared head); undefined for a line the
	 * compared patch set added, or one the engine can't map. Without it no
	 * shown removed line is one of the cluster's (fails closed).
	 */
	baseNo?: (line: DiffLine) => number | undefined;
}

/**
 * Which of the cluster's lines each piece owns, given the lines each one
 * shows (`pieces`, in file order; the since view's runs keyed to the
 * cluster). A shown added line is the cluster's line at its new number; a
 * shown removed line is the cluster's removed line at its place in the
 * base (`baseNo`), and only when its text is that line's: never matched by
 * text alone (principle 2: a twin elsewhere is another line). A line no
 * piece shows is unchanged since the compared
 * patch set: it joins a piece only when `vouched` (unchanged since a line
 * the reviewer reviewed there), an added one the piece shown before it
 * (the first for those before any), a removed one the first piece; any
 * other stays with no piece, so ticking every piece can't review it
 * (principle 2: it is only for the full diff). A piece that shows none of
 * the cluster's lines owns nothing (null).
 */
export function pieceRanges(
	cluster: Cluster,
	pieces: readonly (readonly DiffLine[])[],
	facts: PieceFacts = {},
): (LineRanges | null)[] {
	if (cluster.kind !== "lines" || cluster.lines === 0) {
		return pieces.map(() => null);
	}
	const vouched = facts.vouched ?? (() => false);
	// Without the engine's placement a removed line is none of the cluster's.
	const baseNo = facts.baseNo ?? (() => undefined);
	const owner = new Array<number | undefined>(cluster.lines).fill(undefined);
	const removed = cluster.removed;
	pieces.forEach((lines, p) => {
		for (const line of lines) {
			let i: number | undefined;
			if (line.kind === "add") i = lineIndex(cluster, line);
			else if (line.kind === "del") {
				const b = baseNo(line);
				const at =
					b === undefined
						? undefined
						: lineIndex(cluster, { kind: "del", oldNo: b });
				// The text is a guard: a line at that place reads the same.
				if (at !== undefined && removed[at] === line.text) i = at;
			}
			if (i !== undefined && owner[i] === undefined) owner[i] = p;
		}
	});
	const shown = new Set(owner.filter((p) => p !== undefined));
	if (shown.size === 0) return pieces.map(() => null);
	const first = Math.min(...shown);
	const indexes = pieces.map((): number[] => []);
	let current = first;
	for (let i = 0; i < owner.length; i++) {
		const p = owner[i];
		if (i >= removed.length && p !== undefined) current = p;
		if (p !== undefined) indexes[p]?.push(i);
		else if (vouched(i)) {
			indexes[i < removed.length ? first : current]?.push(i);
		}
	}
	return indexes.map((list, p) => (shown.has(p) ? fromIndexes(list) : null));
}

/** The cluster's marks by line: reviewed and crossed off (all of a whole mark). */
export function marksOf(cluster: ClusterView): {
	reviewed: LineRanges;
	crossed: LineRanges;
} {
	const n = cluster.lines;
	const crossed = normalize(cluster.crossedLines ?? []);
	if (cluster.state === "crossed-off") return { reviewed: [], crossed: all(n) };
	if (cluster.state === "reviewed") {
		return { reviewed: subtract(all(n), crossed), crossed };
	}
	return { reviewed: normalize(cluster.reviewedLines ?? []), crossed };
}

/** The cluster's reviewed lines. */
const reviewedLines = (cluster: ClusterView): LineRanges =>
	marksOf(cluster).reviewed;

/** How many of the cluster's lines are reviewed (all, some, or none). */
export const reviewedCount = (cluster: ClusterView): number =>
	size(reviewedLines(cluster));

/** How many of the cluster's lines are crossed off. */
export const crossedCount = (cluster: ClusterView): number =>
	size(marksOf(cluster).crossed);

/** Marked one piece at a time and not finished: the full diff's mixed box. */
export const partlyMarked = (cluster: ClusterView): boolean =>
	cluster.state === "unreviewed" &&
	((cluster.reviewedLines?.length ?? 0) > 0 ||
		(cluster.crossedLines?.length ?? 0) > 0);

/** A piece's state: reviewed or crossed off when every line it owns is, else unreviewed. */
export function pieceState(
	cluster: ClusterView,
	piece: LineRanges,
): ClusterState {
	const { reviewed, crossed } = marksOf(cluster);
	if (contains(reviewed, piece)) return "reviewed";
	if (contains(crossed, piece)) return "crossed-off";
	return "unreviewed";
}

/**
 * Of the lines the engine carried into a cluster (`linesCarried`,
 * CAR-195), those a change of its marks from `before` to `after` leaves
 * carried: each still marked the way it was (CAR-333). A line the change
 * ticks, unticks or crosses off is the reviewer's own from then on; the
 * rest stay the engine's, never chaining to a later patch set.
 */
export function keptCarry(
	carried: LineRanges,
	before: { reviewed: LineRanges; crossed: LineRanges },
	after: { reviewed: LineRanges; crossed: LineRanges },
): LineRanges {
	return union(
		intersect(intersect(carried, before.reviewed), after.reviewed),
		intersect(intersect(carried, before.crossed), after.crossed),
	);
}

/**
 * The change that leaves the cluster with exactly these lines reviewed
 * and crossed off: a whole mark when one covers every line (or none is
 * marked), else unreviewed with its lines. A cluster view whose carried
 * lines stay carried (keptCarry) keeps its lines even when they cover it:
 * only the whole-cluster box makes them the reviewer's own (CAR-333).
 */
export function changeFor(
	cluster: Cluster | ClusterView,
	reviewed: LineRanges,
	crossed: LineRanges = [],
): StateChange {
	const r = normalize(reviewed);
	const c = subtract(normalize(crossed), r);
	const key = cluster.key;
	// Lines the engine carried that stay carried keep the change by lines
	// (CAR-333): a whole mark would make them the reviewer's own.
	const kept =
		"state" in cluster && cluster.linesCarried
			? keptCarry(cluster.linesCarried.lines, marksOf(cluster), {
					reviewed: r,
					crossed: c,
				})
			: [];
	if (kept.length === 0) {
		if (covers(r, cluster.lines)) return { key, state: "reviewed" };
		if (covers(c, cluster.lines)) return { key, state: "crossed-off" };
	}
	if (r.length === 0 && c.length === 0) return { key, state: "unreviewed" };
	return {
		key,
		state: "unreviewed",
		...(r.length > 0 ? { reviewedLines: r } : {}),
		...(c.length > 0 ? { crossedLines: c } : {}),
	};
}

/**
 * The checkbox's change: the whole cluster without a piece (reviewed from
 * unreviewed or mixed, unreviewed from reviewed, a crossed-off one undone
 * to unreviewed); with one, that piece's lines alone (reviewed from
 * unreviewed, unreviewed from reviewed or crossed off), the rest as they are.
 */
export function toggleChange(
	cluster: ClusterView,
	piece?: LineRanges,
): StateChange {
	if (!piece) {
		return {
			key: cluster.key,
			state: cluster.state === "unreviewed" ? "reviewed" : "unreviewed",
		};
	}
	const { reviewed, crossed } = marksOf(cluster);
	return pieceState(cluster, piece) === "unreviewed"
		? changeFor(cluster, union(reviewed, piece), subtract(crossed, piece))
		: changeFor(cluster, subtract(reviewed, piece), subtract(crossed, piece));
}

/**
 * The header's "mark the rest" in the since view (the owner, 2026-11-29:
 * "it should mark everything visible in the current interdiff. Never mark
 * something that wasn't visible to the reviewer"): each unreviewed
 * cluster's lines its pieces show (`owns`), the rest of it as it is.
 * Lines the engine carried (CAR-195), and any other line no piece shows,
 * keep their marks, or stay unmarked: a carry stays the engine's
 * (keptCarry). What the reviewer already marked stays as marked (R21).
 */
export function sinceMarkRest(
	clusters: readonly ClusterView[],
	pieces: readonly Pick<SincePiece, "key" | "owns">[],
	state: "reviewed" | "crossed-off",
): StateChange[] {
	const shown = new Map<string, LineRanges>();
	for (const p of pieces) {
		if (p.key === undefined || !p.owns) continue;
		shown.set(p.key, union(shown.get(p.key) ?? [], p.owns));
	}
	const out: StateChange[] = [];
	for (const c of clusters) {
		if (c.state !== "unreviewed") continue;
		const lines = shown.get(c.key);
		if (!lines || lines.length === 0) continue;
		const { reviewed, crossed } = marksOf(c);
		const open = subtract(lines, union(reviewed, crossed));
		if (open.length === 0) continue;
		out.push(
			state === "reviewed"
				? changeFor(c, union(reviewed, open), crossed)
				: changeFor(c, reviewed, union(crossed, open)),
		);
	}
	return out;
}

/**
 * The cross-off toggle's change: the whole cluster without a piece; with
 * one, its lines crossed off, or back to unreviewed when they are.
 */
export function crossOffChange(
	cluster: ClusterView,
	piece?: LineRanges,
): StateChange {
	if (!piece) {
		return {
			key: cluster.key,
			state: cluster.state === "crossed-off" ? "unreviewed" : "crossed-off",
		};
	}
	const { reviewed, crossed } = marksOf(cluster);
	return pieceState(cluster, piece) === "crossed-off"
		? changeFor(cluster, reviewed, subtract(crossed, piece))
		: changeFor(cluster, subtract(reviewed, piece), union(crossed, piece));
}

/**
 * A stored or requested partial mark as the cluster can take it: null
 * when any range lies past its lines, or it has none (a file-level
 * cluster): such a mark covers nothing (principle 2: fail closed).
 */
export function fitRanges(
	cluster: Pick<Cluster, "kind" | "lines">,
	ranges: LineRanges,
): LineRanges | null {
	if (cluster.kind !== "lines" || !within(ranges, cluster.lines)) return null;
	return normalize(ranges);
}

/**
 * A hunk's lines in runs: context runs, and runs of changed lines with one
 * cluster key (or none), one `blockPiece` (cutRunsAtBlocks) and one
 * `layoutPiece` (cutRunsAtLayout). A changed
 * run is never merged into context, so an unkeyed removal shows, and is
 * marked, as a piece of its own.
 */
export function lineRuns(
	lines: readonly DiffLine[],
): { key?: string; change: boolean; lines: DiffLine[] }[] {
	const out: { key?: string; change: boolean; lines: DiffLine[] }[] = [];
	for (const line of lines) {
		const change = line.kind !== "context";
		const key = change ? line.clusterKey : undefined;
		const last = out.at(-1);
		if (
			last &&
			last.change === change &&
			last.key === key &&
			last.lines[0]?.blockPiece === line.blockPiece &&
			last.lines[0]?.layoutPiece === line.layoutPiece
		) {
			last.lines.push(line);
		} else {
			out.push({
				...(key === undefined ? {} : { key }),
				change,
				lines: [line],
			});
		}
	}
	return out;
}

/**
 * The since view's hunks of a Markdown file cut at its blocks (CAR-167),
 * as the full diff's clusters are (blockCut.ts): each run of one
 * cluster's changed lines (lineRuns) is grouped by `groupByBlocks`, its
 * removed lines by their block on the since view's old side
 * (`blocks.old`, by `oldNo`), its added lines by theirs on the new side
 * (`blocks.new`, by `newNo`), with a pairing budget of its own (a run's
 * cut never depends on another's). A run cut in several has its lines
 * laid out group by group, each group's removals before its additions as
 * git shows a hunk, and tagged with the group's `blockPiece` (unique in
 * the hunk), so each group is a run, and a piece (sincePieces), of its
 * own. The same lines, only regrouped: every line stays in exactly one
 * run. A run whose removals don't all come before its additions isn't cut
 * (one piece, as without the cut). Hunks with nothing to cut are returned
 * as they are.
 */
export function cutRunsAtBlocks<H extends { lines: readonly DiffLine[] }>(
	hunks: readonly H[],
	blocks: { old: readonly MdBlock[]; new: readonly MdBlock[] },
): H[] {
	return hunks.map((hunk) => {
		let cut = false;
		// Group tags new in this hunk: past any it has (a cut made before,
		// the engine's of an interdiff cluster's lines), so two runs of one
		// key never share one and merge.
		let next = 0;
		for (const l of hunk.lines) {
			if (l.blockPiece !== undefined) next = Math.max(next, l.blockPiece + 1);
		}
		const lines = lineRuns(hunk.lines).flatMap((run) => {
			if (!run.change) return run.lines;
			const removed = run.lines.filter((l) => l.kind === "del");
			const added = run.lines.filter((l) => l.kind === "add");
			const sorted = run.lines.every((l, i) =>
				i < removed.length ? l.kind === "del" : l.kind === "add",
			);
			if (!sorted || removed.length + added.length < 2) return run.lines;
			const groups = groupByBlocks(
				removed.map((l) => l.text),
				added.map((l) => l.text),
				(i) => blockOfLine(blocks.old, removed[i]?.oldNo ?? 0),
				(i) => blockOfLine(blocks.new, added[i]?.newNo ?? 0),
				{ left: HUNK_ALIGN_WORD_OPS },
			);
			if (groups.length <= 1) return run.lines;
			cut = true;
			return groups.flatMap(({ removed: [rf, rt], added: [af, at] }) => {
				const tag = next++;
				return [...removed.slice(rf, rt), ...added.slice(af, at)].map((l) => ({
					...l,
					blockPiece: tag,
				}));
			});
		});
		return cut ? { ...hunk, lines } : hunk;
	});
}

/**
 * The since view's hunks cut at the viewed snapshot's cluster layout
 * (CAR-240, spec "Since view"): each run of one cluster's changed lines
 * (lineRuns) is regrouped by the layout cluster of its lines, one group
 * per layout cluster in the order they first show, each group's lines in
 * the run's order (its removals before its additions, as git shows them),
 * so a piece never crosses a layout cut and a layout cluster is one piece
 * of the run, though the page's order interleaves pairs that git's keeps
 * apart (a cut between two edited lines' pairs: two pieces, not four).
 * `layoutOf` names a line's layout cluster; undefined (a line the layout
 * has no row for: the compared patch set's removed line) takes the one of
 * the added line it pairs with (the word marks' pairing, hunkItems), so
 * an old line sits with its replacement (owner, 2026-12-06) wherever
 * that keeps each side in order; else its side's line before it, else after it, else the run's first named one,
 * so it is never a piece by itself. Layout clusters are ranges on each
 * side (two-sided cuts), so the named lines alone always group in order;
 * only a partner fill can break it. A grouping
 * that would put a side's lines out of their order (a layout no display
 * order gives) is cut in place instead, where the id changes. Each group
 * is tagged `layoutPiece` (unique in the hunk), so it is a run, and a
 * piece (sincePieces), of its own. Only regrouped: every line stays in
 * exactly one run, whatever `layoutOf` answers (the invariant: no layout
 * can hide a change). Hunks with nothing to cut are returned as they are.
 */
export function cutRunsAtLayout<H extends { lines: readonly DiffLine[] }>(
	hunks: readonly H[],
	layoutOf: (line: DiffLine) => string | undefined,
): H[] {
	return hunks.map((hunk) => {
		let cut = false;
		// Tags past any the hunk has: two runs never share one and merge.
		let next = 0;
		for (const l of hunk.lines) {
			if (l.layoutPiece !== undefined) next = Math.max(next, l.layoutPiece + 1);
		}
		// The word marks' pairs, over the whole hunk as the view reads it
		// (hunkPartners); worked out only for a run that needs them.
		let partners: ReadonlyMap<DiffLine, DiffLine> | undefined;
		const partnersOf = () => {
			partners ??= hunkPartners(hunk.lines);
			return partners;
		};
		const lines = lineRuns(hunk.lines).flatMap((run) => {
			if (!run.change || run.lines.length < 2) return run.lines;
			// An old line with its replacement where the sides' orders allow
			// it; else by its neighbours, which always do.
			let filled = fillIds(run.lines, layoutOf, partnersOf);
			let grouped = filled && grouping(run.lines, filled);
			if (filled && !grouped?.inOrder) {
				filled = fillIds(run.lines, layoutOf);
				grouped = filled && grouping(run.lines, filled);
			}
			if (!filled || !grouped || filled.every((id) => id === filled?.[0])) {
				return run.lines;
			}
			cut = true;
			const { groups, ordered, inOrder } = grouped;
			if (inOrder) {
				return (ordered ?? []).flatMap((id) => {
					const list = groups.get(id) ?? [];
					const tag = next++;
					return list.map((i) => ({
						...(run.lines[i] as DiffLine),
						layoutPiece: tag,
					}));
				});
			}
			let tag = next++;
			return run.lines.map((l, i) => {
				if (i > 0 && filled[i] !== filled[i - 1]) tag = next++;
				return { ...l, layoutPiece: tag };
			});
		});
		return cut ? { ...hunk, lines } : hunk;
	});
}

/**
 * Each removed line's partner as the view pairs it (word marks, side by
 * side): hunkItems over the whole hunk's runs in git order, with the
 * view's budget (shared by the hunk's unequal stretches) and its filter
 * (groups only in a cluster's run), as orderHunkRuns (hunkOrder.ts) calls
 * it; so on a big hunk whose budget runs out, the lines the view leaves
 * unpaired are unpaired here too. A pair's added line; a split's first
 * added line; a join's one added line. Ignore whitespace (a page setting
 * the server doesn't know) can end the view's stretches at `~` rows; a
 * line its pairs miss falls back to its neighbours.
 */
export function hunkPartners(
	lines: readonly DiffLine[],
): ReadonlyMap<DiffLine, DiffLine> {
	const git = lineRuns(lines);
	const items = hunkItems(
		git.map((run) => run.lines.map((line) => ({ kind: "line", line }))),
		undefined,
		(r) => git[r]?.key !== undefined,
	);
	const out = new Map<DiffLine, DiffLine>();
	for (const [del, add] of items.pairs) out.set(del, add);
	for (const g of items.groups) {
		if (g.one.kind === "del") {
			const add = g.run[0];
			if (add) out.set(g.one, add);
		} else for (const del of g.run) out.set(del, g.one);
	}
	return out;
}

/** `ids` with each unnamed removed line given its partner's (hunkPartners). */
function withPartners(
	lines: readonly DiffLine[],
	ids: readonly (string | undefined)[],
	partner: ReadonlyMap<DiffLine, DiffLine>,
): (string | undefined)[] {
	const own = new Map(lines.map((l, i) => [l, ids[i]] as const));
	return ids.map((id, i) => {
		const line = lines[i] as DiffLine;
		if (id !== undefined || line.kind !== "del") return id;
		const add = partner.get(line);
		return add === undefined ? undefined : own.get(add);
	});
}

/**
 * A run's lines by filled layout id (`groups`, each its indexes), the
 * groups' order (groupOrder), and whether in that order each side keeps
 * its lines' order.
 */
function grouping(
	lines: readonly DiffLine[],
	filled: readonly string[],
): {
	groups: Map<string, number[]>;
	ordered: string[] | null;
	inOrder: boolean;
} {
	const groups = new Map<string, number[]>();
	filled.forEach((id, i) => {
		const list = groups.get(id) ?? [];
		list.push(i);
		groups.set(id, list);
	});
	const ordered = groupOrder(lines, filled, [...groups.keys()]);
	const order = (ordered ?? []).flatMap((id) => groups.get(id) ?? []);
	const inOrder =
		ordered !== null &&
		(["del", "add"] as const).every((kind) => {
			const at = order.filter((i) => lines[i]?.kind === kind);
			return at.every((x, k) => k === 0 || (at[k - 1] as number) < x);
		});
	return { groups, ordered, inOrder };
}

/**
 * The order of a run's layout groups that keeps each side's lines in
 * theirs (cutRunsAtLayout): a group comes before another when one of its
 * lines comes before one of the other's on the same side; ties in the
 * order first seen. Null when the sides disagree (no such order).
 */
function groupOrder(
	lines: readonly DiffLine[],
	filled: readonly string[],
	seen: readonly string[],
): string[] | null {
	const after = new Map<string, Set<string>>(seen.map((id) => [id, new Set()]));
	for (const kind of ["del", "add"] as const) {
		let prev: string | undefined;
		lines.forEach((l, i) => {
			if (l.kind !== kind) return;
			const id = filled[i] as string;
			if (prev !== undefined && prev !== id) after.get(prev)?.add(id);
			prev = id;
		});
	}
	const before = new Map<string, number>(seen.map((id) => [id, 0]));
	for (const next of after.values()) {
		for (const id of next) before.set(id, (before.get(id) ?? 0) + 1);
	}
	const out: string[] = [];
	const left = new Set(seen);
	while (left.size > 0) {
		const id = seen.find((x) => left.has(x) && before.get(x) === 0);
		if (id === undefined) return null;
		left.delete(id);
		out.push(id);
		for (const n of after.get(id) ?? [])
			before.set(n, (before.get(n) ?? 0) - 1);
	}
	return out;
}

/**
 * Each line's layout cluster id (cutRunsAtLayout): its own, else (a
 * removed line, with `partners`) its partner's, the added line it pairs with or was split
 * into or joined to (hunkItems over the run, as the word marks pair),
 * else its side's line before it, else its side's line after it, else the
 * run's first named one. Null when the layout names none of them.
 */
function fillIds(
	lines: readonly DiffLine[],
	layoutOf: (line: DiffLine) => string | undefined,
	partners?: () => ReadonlyMap<DiffLine, DiffLine>,
): string[] | null {
	const own = lines.map((l) => layoutOf(l));
	const first = own.find((id) => id !== undefined);
	if (first === undefined) return null;
	const ids =
		partners &&
		own.some((id, i) => id === undefined && lines[i]?.kind === "del")
			? withPartners(lines, own, partners())
			: own;
	const out: (string | undefined)[] = [...ids];
	for (const kind of ["del", "add"] as const) {
		const at = lines.flatMap((l, i) => (l.kind === kind ? [i] : []));
		let last: string | undefined;
		for (const i of at) {
			if (ids[i] !== undefined) last = ids[i];
			else out[i] = last;
		}
		let after: string | undefined;
		for (const i of [...at].reverse()) {
			if (ids[i] !== undefined) after = ids[i];
			else if (out[i] === undefined) out[i] = after;
		}
	}
	return out.map((id) => id ?? first);
}

/**
 * The line cluster of the viewed snapshot at a place between its new lines
 * `p` and `p + 1` (where the since view shows a removal): one whose added
 * lines include `p + 1`, else `p`, else a pure deletion sitting after `p`.
 */
export function clusterAt(
	clusters: readonly Cluster[],
	p: number,
): Cluster | undefined {
	const lines = clusters.filter((c) => c.kind === "lines");
	const holds = (n: number) =>
		lines.find(
			(c) => c.newCount > 0 && c.newStart <= n && n < c.newStart + c.newCount,
		);
	return (
		holds(p + 1) ??
		holds(p) ??
		lines.find((c) => c.newCount === 0 && c.newStart === p)
	);
}

/**
 * One piece of the since view: a run of changed lines (`hunk`, `line`: its
 * first line). Of a cluster of the viewed snapshot (`key`), it owns `owns`
 * of its lines (pieceRanges) and is marked as part of it. One that owns
 * none of them (`owns` null: lines the compared patch set had that are
 * gone, or restored base lines) is marked on its own lines, `old` and
 * `new` (line numbers, half-open ranges, the since view's sides), and is
 * `reverted` when the viewed snapshot's diff doesn't touch its place (back
 * to the base's content), else `removed`. A cluster's own piece that shows
 * only removals is `removed` too.
 */
export interface SincePiece {
	hunk: number;
	line: number;
	key?: string;
	owns: LineRanges | null;
	old: LineRanges;
	new: LineRanges;
	kind?: "reverted" | "removed";
	/**
	 * A re-indent since the compared patch set that the reviewer already
	 * read there (CAR-218): every line is whitespace-only on the interdiff
	 * (its display hunk's one matching, `whitespaceLines`) and held a human
	 * mark at the compared patch set (`SinceWhitespace.marked`). "Ignore
	 * whitespace" on leaves it out of the counts. Any doubt leaves it unset
	 * (principle 2: it counts).
	 */
	whitespaceOnly?: true;
	/**
	 * A file-level change of the interdiff (a mode, a binary file, a
	 * submodule pointer: its label, as the full diff labels it) that no
	 * reworked or new file-level cluster of the viewed snapshot shows
	 * (CAR-297: the author reverted it since, say). It has no lines and
	 * no row (`hunk` -1): it is marked on its own, on the since mark's
	 * old-side line 0, which no line has (fileLevelSides), and counts as one
	 * unit of no lines.
	 */
	file?: string;
	/**
	 * The id of the viewed snapshot's layout cluster its lines are in
	 * (CAR-240, cutRunsAtLayout): the first of its lines the layout names.
	 * Absent when none is (lines the viewed snapshot doesn't change).
	 */
	layout?: string;
}

/**
 * The since mark's sides a file-level piece (SincePiece.file) is marked
 * by: old-side line 0, which no real line has (they start at 1). A fresh
 * copy each call: nothing shares its arrays.
 */
export const fileLevelSides = (): { old: LineRanges; new: LineRanges } => ({
	old: [[0, 1]],
	new: [],
});

/**
 * What sincePieces needs to cut whitespace-only runs (CAR-218): the
 * interdiff's whitespace-only lines (`whitespaceLines` of each display
 * hunk, the matching the view's `~` rows read), and whether a line held a
 * mark at the compared patch set, the reviewer's own or one carried into
 * it (its counterpart there, traced).
 */
export interface SinceWhitespace {
	lines: ReadonlySet<DiffLine>;
	marked: (line: DiffLine) => boolean;
}

/**
 * The since view's pieces of a file, from its hunks and the viewed
 * snapshot's clusters. With `ws` (CAR-218), each run of one cluster's
 * changed lines is also cut where whitespace-only lines start and end, as
 * the base view's cut cuts git hunks, so a piece never mixes `~` rows with
 * real changes; a piece is `whitespaceOnly` when every line is in
 * `ws.lines` and `ws.marked`. Every changed line is in exactly one piece,
 * in order, with or without it. With `layoutOf` (the one the hunks were
 * cut by, cutRunsAtLayout), each piece names its layout cluster
 * (SincePiece.layout); it never changes which lines a piece holds.
 */
export function sincePieces(
	hunks: readonly { newStart: number; lines: readonly DiffLine[] }[],
	clusters: readonly Cluster[],
	facts: (cluster: Cluster) => PieceFacts = () => ({}),
	ws?: SinceWhitespace,
	layoutOf?: (line: DiffLine) => string | undefined,
): SincePiece[] {
	const byKey = new Map(clusters.map((c) => [c.key, c]));
	const out: SincePiece[] = [];
	const ofKey = new Map<string, { piece: SincePiece; lines: DiffLine[] }[]>();
	hunks.forEach((hunk, h) => {
		let at = 0;
		let before = hunk.newStart - 1;
		for (const run of wsRuns(lineRuns(hunk.lines), ws)) {
			const first = run.lines[0];
			if (run.change && first) {
				const piece: SincePiece = {
					hunk: h,
					line: at,
					...(run.key === undefined ? {} : { key: run.key }),
					owns: null,
					old: fromIndexes(
						run.lines.flatMap((l) =>
							l.kind === "del" && l.oldNo ? [l.oldNo] : [],
						),
					),
					new: fromIndexes(
						run.lines.flatMap((l) =>
							l.kind === "add" && l.newNo ? [l.newNo] : [],
						),
					),
				};
				if (layoutOf) {
					for (const l of run.lines) {
						const id = layoutOf(l);
						if (id !== undefined) {
							piece.layout = id;
							break;
						}
					}
				}
				if (ws && run.lines.every((l) => ws.lines.has(l) && ws.marked(l))) {
					piece.whitespaceOnly = true;
				}
				out.push(piece);
				if (run.key !== undefined && byKey.has(run.key)) {
					const list = ofKey.get(run.key) ?? [];
					list.push({ piece, lines: run.lines });
					ofKey.set(run.key, list);
				}
				const firstAdd = run.lines.find((l) => l.newNo !== undefined)?.newNo;
				const place = firstAdd !== undefined ? firstAdd - 1 : before;
				piece.kind =
					(run.key !== undefined && byKey.has(run.key)) ||
					clusterAt(clusters, place)
						? "removed"
						: "reverted";
			}
			for (const l of run.lines) if (l.newNo !== undefined) before = l.newNo;
			at += run.lines.length;
		}
	});
	for (const [key, list] of ofKey) {
		const cluster = byKey.get(key) as Cluster;
		const ranges = pieceRanges(
			cluster,
			list.map((x) => x.lines),
			facts(cluster),
		);
		list.forEach((x, i) => {
			x.piece.owns = ranges[i] ?? null;
		});
	}
	// A cluster's own piece is chipped only when it shows nothing but
	// removals (the author took lines out there): "removed".
	for (const piece of out) {
		if (!piece.owns) continue;
		if (piece.new.length === 0) piece.kind = "removed";
		else delete piece.kind;
	}
	return out;
}

/**
 * Changed runs cut where membership in `ws.lines` changes (each piece all
 * whitespace-only lines, or none); context runs and, without `ws`, every
 * run as it is.
 */
function wsRuns(
	runs: ReturnType<typeof lineRuns>,
	ws: SinceWhitespace | undefined,
): ReturnType<typeof lineRuns> {
	if (!ws) return runs;
	const out: ReturnType<typeof lineRuns> = [];
	for (const run of runs) {
		if (!run.change) {
			out.push(run);
			continue;
		}
		let last: boolean | undefined;
		for (const line of run.lines) {
			const isWs = ws.lines.has(line);
			const tail = out.at(-1);
			if (tail && last === isWs) tail.lines.push(line);
			else {
				out.push({
					...(run.key === undefined ? {} : { key: run.key }),
					change: true,
					lines: [line],
				});
			}
			last = isWs;
		}
	}
	return out;
}

/** The key a since mark's change goes by (never a cluster key: those are hex). */
export const sinceMarkKey = (since: number, path: string) =>
	`since:${since}:${path}`;

type Sides = { old: LineRanges; new: LineRanges };
const NONE: Sides = { old: [], new: [] };
const holds = (sides: Sides, piece: Sides) =>
	contains(sides.old, piece.old) && contains(sides.new, piece.new);
const plus = (a: Sides, b: Sides): Sides => ({
	old: union(a.old, b.old),
	new: union(a.new, b.new),
});
const minus = (a: Sides, b: Sides): Sides => ({
	old: subtract(a.old, b.old),
	new: subtract(a.new, b.new),
});

/** The comparison's mark on file `path`, if any. */
const markOf = (
	marks: readonly SinceMark[] | undefined,
	since: number,
	path: string,
) => marks?.find((m) => m.since === since && m.path === path);

/** A since-only piece's state: reviewed or crossed off when the mark holds all its lines. */
export function sinceOnlyState(
	marks: readonly SinceMark[] | undefined,
	since: number,
	path: string,
	piece: Sides,
): ClusterState {
	const mark = markOf(marks, since, path);
	if (!mark) return "unreviewed";
	if (holds(mark.reviewed, piece)) return "reviewed";
	if (holds(mark.crossed, piece)) return "crossed-off";
	return "unreviewed";
}

/**
 * The change that ticks a since-only piece (`cross`: crosses it off), or
 * undoes its mark: the file's whole mark with the piece's lines moved.
 */
export function sinceToggleChange(
	marks: readonly SinceMark[] | undefined,
	since: number,
	path: string,
	piece: Sides,
	cross = false,
): StateChange {
	const mark = markOf(marks, since, path);
	const reviewed = mark?.reviewed ?? NONE;
	const crossed = mark?.crossed ?? NONE;
	const now = sinceOnlyState(marks, since, path, piece);
	const target: ClusterState = cross
		? now === "crossed-off"
			? "unreviewed"
			: "crossed-off"
		: now === "unreviewed"
			? "reviewed"
			: "unreviewed";
	const next: SinceMark = {
		since,
		path,
		reviewed:
			target === "reviewed" ? plus(reviewed, piece) : minus(reviewed, piece),
		crossed:
			target === "crossed-off" ? plus(crossed, piece) : minus(crossed, piece),
	};
	return { key: sinceMarkKey(since, path), state: target, sinceMark: next };
}

/**
 * A file's since-only pieces: those that own no line of a cluster of the
 * viewed snapshot (`keys`), marked by the file's since mark (sinceUnits
 * counts them the same way). A gone file has no clusters: all of them.
 */
export function sinceOnlyPieces(
	pieces: readonly SincePiece[],
	keys: ReadonlySet<string>,
): SincePiece[] {
	return pieces.filter(
		(p) => !(p.owns && p.key !== undefined && keys.has(p.key)),
	);
}

/** A file header's whole-file action (sinceFileChange). */
export type SinceFileAction =
	| "reviewed"
	| "crossed-off"
	| "reset-reviewed"
	| "reset-crossed-off";

/**
 * The file header's whole-file action on a file's since-only pieces, as
 * one change of its since mark (CAR-155): `reviewed` or `crossed-off`
 * marks every unreviewed piece (what's marked stays); `reset-reviewed` or
 * `reset-crossed-off` sets every piece marked that kind back to
 * unreviewed. Only the given pieces' lines move, on this file's mark
 * alone; null when it changes nothing.
 */
export function sinceFileChange(
	marks: readonly SinceMark[] | undefined,
	since: number,
	path: string,
	pieces: readonly Sides[],
	action: SinceFileAction,
): StateChange | null {
	const mark = markOf(marks, since, path);
	let reviewed = mark?.reviewed ?? NONE;
	let crossed = mark?.crossed ?? NONE;
	let moved = false;
	for (const piece of pieces) {
		const now = sinceOnlyState(marks, since, path, piece);
		if (now === "unreviewed" && action === "reviewed") {
			reviewed = plus(reviewed, piece);
			crossed = minus(crossed, piece);
		} else if (now === "unreviewed" && action === "crossed-off") {
			crossed = plus(crossed, piece);
			reviewed = minus(reviewed, piece);
		} else if (
			(now === "reviewed" && action === "reset-reviewed") ||
			(now === "crossed-off" && action === "reset-crossed-off")
		) {
			reviewed = minus(reviewed, piece);
			crossed = minus(crossed, piece);
		} else continue;
		moved = true;
	}
	if (!moved) return null;
	const state: ClusterState =
		action === "reviewed" || action === "crossed-off" ? action : "unreviewed";
	return {
		key: sinceMarkKey(since, path),
		state,
		sinceMark: { since, path, reviewed, crossed },
	};
}

/**
 * A cluster marked one piece at a time, as the views show it: reviewed or
 * crossed off when one mark covers every line, reviewed with its crossed
 * lines when every line is marked (done with lines reviewed: counted as
 * reviewed, as a file is), else unreviewed with its marked lines; null
 * when a range lies past its lines (the marks cover nothing: fail closed).
 * A line marked both ways counts reviewed.
 */
export function viewOfLines(
	cluster: Cluster,
	reviewedRanges: LineRanges,
	crossedRanges: LineRanges,
): ClusterView | null {
	const reviewed = fitRanges(cluster, reviewedRanges);
	const crossed = fitRanges(cluster, crossedRanges);
	if (!reviewed || !crossed) return null;
	const x = subtract(crossed, reviewed);
	const done = covers(union(reviewed, x), cluster.lines);
	if (done && x.length === 0) return { ...cluster, state: "reviewed" };
	if (done && reviewed.length === 0)
		return { ...cluster, state: "crossed-off" };
	if (done) return { ...cluster, state: "reviewed", crossedLines: x };
	return {
		...cluster,
		state: "unreviewed",
		...(reviewed.length > 0 ? { reviewedLines: reviewed } : {}),
		...(x.length > 0 ? { crossedLines: x } : {}),
	};
}

/**
 * One unit of the since view, what its counts count (owner, 2026-11-08:
 * "all the counts should be related to the interdiff, not the base diff"):
 * a piece (its shown lines), or a file-level cluster whose change is new
 * since the compared patch set. With every rest counted (`rests: "all"`:
 * no interdiff, or the full diff's per-file state), also the rest of a
 * cluster no piece owns. A rest unchanged since is never the since view's
 * (CAR-444): only the full diff shows and counts it.
 */
export interface SinceUnit {
	/** The file's index in the answer. */
	index: number;
	path: string;
	/** `unticked`: a cluster the engine carried that the reviewer's own mark replaced. */
	kind: "reworked" | "new" | "gone" | "reverted" | "removed" | "unticked";
	lines: number;
	state: ClusterState;
	/** Its lines not marked yet (all of an unmarked piece's). */
	open: number;
	/**
	 * The rest of a cluster no piece owns: with every rest counted, or a
	 * file-level cluster's whose change is new since (no lines).
	 */
	rest?: true;
	/**
	 * "Ignore whitespace" on leaves it out of the counts
	 * (src/web/files/since.ts countedUnits). A piece's comes from the piece
	 * (SincePiece.whitespaceOnly: judged on the interdiff, CAR-218); the
	 * rest of a cluster keeps its cluster's (Cluster.whitespaceOnly: those
	 * lines are read against the base).
	 */
	whitespaceOnly?: true;
	/** The viewed snapshot's cluster it belongs to, if any (a cluster's pieces share it). */
	cluster?: string;
}

/** What sinceUnits reads of one file of the engine's answer. */
export interface UnitFile {
	index: number;
	path: string;
	clusters: {
		key: string;
		kind: string;
		/** The line marks the engine carried into it (CAR-195). */
		lines?: { reviewed?: LineRanges; crossed?: LineRanges };
	}[];
	pieces?: SincePiece[];
	/** The interdiff changes the file at file level (RereviewAnswer's). */
	fileLevelSince?: true;
}

/**
 * The since view's units, file by file, under the marks as they stand:
 * `clustersOf` gives a file's clusters of the viewed snapshot with their
 * states (none for a file only the interdiff has); `marks` the patch set's
 * marks on pieces that own no line of it.
 *
 * `rests: "shown"` (the since view with an interdiff): it shows only what
 * changed between the two patch sets (CAR-444), and counts only that: its
 * pieces, and a file-level cluster whose file the interdiff changes at
 * file level (`fileLevelSince`). A rest unchanged since (left unreviewed
 * or unticked, lines or file level) is the full diff's to count, never
 * this view's. `rests: "all"` (no interdiff: the view shows whole
 * clusters; or the full diff's per-file state): what no piece owns is a
 * unit too.
 */
export function sinceUnits(
	files: readonly UnitFile[],
	since: number,
	clustersOf: (index: number) => readonly ClusterView[],
	marks: readonly SinceMark[] | undefined,
	rests: "shown" | "all" = "shown",
): SinceUnit[] {
	const out: SinceUnit[] = [];
	for (const file of files) {
		const kinds = new Map(file.clusters.map((c) => [c.key, c.kind]));
		const carriedLines = new Map(
			file.clusters.map((c) => [
				c.key,
				union(c.lines?.reviewed ?? [], c.lines?.crossed ?? []),
			]),
		);
		const clusters = new Map(clustersOf(file.index).map((c) => [c.key, c]));
		const owned = new Map<string, LineRanges>();
		const base = { index: file.index, path: file.path };
		for (const p of file.pieces ?? []) {
			// A file-level piece has none (its line 0 is the change itself).
			const lines = p.file !== undefined ? 0 : size(p.old) + size(p.new);
			const cluster = p.key === undefined ? undefined : clusters.get(p.key);
			if (p.owns && cluster && p.key !== undefined) {
				owned.set(p.key, union(owned.get(p.key) ?? [], p.owns));
				const kind = kinds.get(p.key) === "new" ? "new" : "reworked";
				const state = pieceState(cluster, p.owns);
				const open = state === "unreviewed" ? lines : 0;
				out.push({
					...base,
					kind,
					lines,
					state,
					open,
					cluster: p.key,
					...(p.whitespaceOnly ? { whitespaceOnly: true } : {}),
				});
				continue;
			}
			const kind =
				p.key !== undefined && kinds.get(p.key) === "gone"
					? "gone"
					: (p.kind ?? "removed");
			const state = sinceOnlyState(marks, since, file.path, p);
			out.push({
				...base,
				kind,
				lines,
				state,
				open: state === "unreviewed" ? lines : 0,
				...(p.whitespaceOnly ? { whitespaceOnly: true } : {}),
			});
		}
		// What no piece owns of a cluster: one unit, for a reworked or new
		// one, and for any other whose mark is not the engine's carry (the
		// reviewer unticked or re-marked it). Shown rests only: a file-level
		// one whose change is new since; the rest is unchanged since, the
		// full diff's to count (CAR-444).
		for (const c of clusters.values()) {
			if (rests === "shown" && (c.lines > 0 || !file.fileLevelSince)) {
				continue;
			}
			const engine = kinds.get(c.key);
			const kind =
				engine === "reworked" || engine === "new"
					? engine
					: c.carried === undefined
						? "unticked"
						: null;
			if (!kind) continue;
			// Lines the engine carried a mark into (unchanged since a line
			// marked there, CAR-195) are not to read here while they hold a
			// mark (carried, or the reviewer's since); unmarked again (an undo
			// in the full diff), they count (principle 2).
			const { reviewed: r, crossed: x } = marksOf(c);
			const carriedHere = carriedLines.get(c.key) ?? [];
			const rest = subtract(
				subtract(all(c.lines), owned.get(c.key) ?? []),
				subtract(carriedHere, subtract(carriedHere, union(r, x))),
			);
			if (c.lines > 0 && rest.length === 0) continue;
			const { reviewed, crossed } = marksOf(c);
			const state: ClusterState =
				c.lines === 0
					? c.state
					: contains(reviewed, rest)
						? "reviewed"
						: contains(crossed, rest)
							? "crossed-off"
							: "unreviewed";
			const open =
				state === "unreviewed"
					? size(subtract(rest, union(reviewed, crossed)))
					: 0;
			out.push({
				...base,
				kind,
				lines: size(rest),
				state,
				open,
				rest: true,
				cluster: c.key,
				...(c.whitespaceOnly ? { whitespaceOnly: true } : {}),
			});
		}
	}
	return out;
}
