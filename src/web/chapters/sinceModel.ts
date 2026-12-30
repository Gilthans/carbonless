/**
 * Where each since unit goes (CAR-538, spec "Since view and earlier patch
 * sets"): the since view's pieces and units placed on the chapters of the
 * viewed split, as the page draws, counts and marks them. Pure.
 *
 * The invariant is enforced here, whatever the split, the compared split
 * or the answer hold: every since piece of every file is on exactly one
 * chapter's page or on Unplaced with every one of its lines, and the
 * parts' line totals add up to the since view's (sinceProgress over
 * unitsOf). A forged split can move a unit between pages, never off all
 * of them nor onto two.
 *
 * - A piece that owns lines of its cluster is cut by the full diff's
 *   parts (meet of its `owns` with each part's piece of the cluster); what
 *   no part holds is Unplaced's. Its `rest` goes with the part that holds
 *   its first owned line (call 3).
 * - A since-only piece is never cut (call 1). Keyed to a cluster of the
 *   viewed snapshot: that cluster's first part (call 2). Keyed to a gone
 *   cluster with `was`: the first chapter, in the viewed split's reading
 *   order, whose hold in the compared split meets `was` (call 1); a
 *   chapter the viewed split lacks or holds as a parent doesn't count
 *   (call 4). Anything else is Unplaced.
 * - The rest of a cluster no piece owns (every rest without an interdiff,
 *   a file-level change new since with one) is cut by the full diff's
 *   parts as a piece is.
 */

import { meet, minus } from "../../shared/chapterRows";
import {
	isChapterId,
	type PageChapter,
	type SplitPage,
} from "../../shared/chapters";
import {
	all,
	contains,
	type LineRanges,
	normalize,
	size,
	union,
} from "../../shared/lineRanges";
import {
	marksOf,
	type SincePiece,
	type SinceUnit,
	sincePieceState,
	sinceUnits,
} from "../../shared/pieces";
import { sinceProgress } from "../../shared/rereview/sinceProgress";
import type {
	ClusterState,
	ClusterView,
	GoneWas,
	Progress,
	RereviewAnswer,
	ReviewView,
	SinceMark,
} from "../../shared/types";
import { countedUnits } from "../files/since";
import type { Unit } from "../files/unit";
import {
	type FilePart,
	type PartPiece,
	readingOrder,
	type SplitModel,
	UNPLACED,
} from "./model";

/** What one chapter (or Unplaced) shows of one file in the since view. */
export interface SincePart {
	/** A chapter id, or UNPLACED. */
	chapter: string;
	/** The file's index in the answer. */
	index: number;
	path: string;
	/**
	 * Owning pieces cut to this chapter, as FilePart.pieces (the cluster's
	 * key, the lines here over its own line index). Without an interdiff,
	 * the part's piece of each reworked or new cluster it holds, whether
	 * any of it is left to read or not (the since view shows it whole).
	 */
	pieces: PartPiece[];
	/**
	 * Since-only pieces placed here, each whole: positions in the file's
	 * `pieces`. A card's "mark all" marks each of them entirely.
	 */
	whole: number[];
	/**
	 * Owning pieces whose `rest` this part carries: positions in the file's
	 * `pieces`. Never in `whole`: their owned lines may sit in other
	 * chapters too, so "mark all" marks only the rest of each here (and its
	 * cut through `pieces`), never the whole piece.
	 */
	rests: number[];
	units: SinceUnit[];
}

export interface SinceModel {
	/** The file's parts: chapters in reading order, Unplaced last. */
	partsOf(index: number): SincePart[];
	/**
	 * The file's parts placed again as `partsOf` places them, under these
	 * clusters (the file's, marked) and since marks: in `partsOf`'s order,
	 * so a part is at the same position. A card judges "finished after
	 * these marks" by it (sinceRuns' sincePartFinishes): the very units the
	 * bar and the strip count, never a rule of its own (principle 2).
	 */
	partsAfter(
		index: number,
		clusters: readonly ClusterView[],
		marks: readonly SinceMark[] | undefined,
	): SincePart[];
	/**
	 * What the chapter's page shows (a top-level chapter: its own, then
	 * its subchapters'; a subchapter: its own; UNPLACED: Unplaced's), files
	 * in the chapter's reading order, gone files last.
	 */
	parts(chapter: string): SincePart[];
	/**
	 * sinceProgress of `parts(chapter)`'s units, as the since bar counts (Ignore whitespace leaves whitespace-only units out).
	 * Across chapters, line totals and "anything open" add up to the since view's.
	 * Reviewed and crossed-off sums of a cut piece don't (settle), nor do clusters or files (a file in two chapters counts in each).
	 */
	progress(chapter: string, unit: Unit, ignoreWs: boolean): Progress;
	/** "new" has units; else "emptied" when `emptied(chapter)`; else "none". */
	state(chapter: string): "new" | "none" | "emptied";
	/**
	 * A leaf the read marks emptied; a parent whose subchapters are all
	 * emptied (at least one), and itself too when it holds rows of its own.
	 * Whatever its units: an emptied chapter can still have new ones.
	 */
	emptied(chapter: string): boolean;
	/**
	 * The chapters (ids or UNPLACED) a since piece is on, in reading order,
	 * Unplaced last: one, or several for an owning piece cut. Should the
	 * answer list a file index twice, every chapter either entry's piece is on.
	 */
	chapterOfPiece(index: number, piece: number): string[];
}

/** The viewed split's chapters in reading order, as splitModel reads them. */
interface Order {
	/** A chapter's position in reading order; housekeeping last. */
	rank: Map<string, number>;
	/** Top-level chapters with subchapters. */
	parents: Set<string>;
	/** A top-level chapter's page: itself, then its subchapters. */
	scope: Map<string, string[]>;
	chapter: Map<string, PageChapter>;
	/** A chapter's rank of each path, by the order its holds name them. */
	paths: Map<string, Map<string, number>>;
}

const orders = new WeakMap<SplitPage, Order>();

/** The model's own reading order (readingOrder), indexed: never a copy of its rules. */
function orderOf(split: SplitPage): Order {
	const hit = orders.get(split);
	if (hit) return hit;
	const out: Order = {
		rank: new Map(),
		parents: new Set(),
		scope: new Map(),
		chapter: new Map(),
		paths: new Map(),
	};
	for (const { chapter: c, page, at } of readingOrder(split)) {
		out.rank.set(c.id, at);
		out.chapter.set(c.id, c);
		const paths = new Map<string, number>();
		for (const h of c.files)
			if (!paths.has(h.path)) paths.set(h.path, paths.size);
		out.paths.set(c.id, paths);
		out.scope.set(c.id, [c.id]);
		if (page !== c.id) {
			out.scope.get(page)?.push(c.id);
			out.parents.add(page);
		}
	}
	orders.set(split, out);
	return out;
}

/** One chapter's holds of one path in the compared split, each side normalized. */
interface Held {
	id: string;
	old: LineRanges;
	new: LineRanges;
}

const compareds = new WeakMap<SplitPage, Map<string, Held[]>>();

/** The compared split's holds by path, once per split object: rule 3 looks up a path, never scans the chapters. */
function heldOf(split: SplitPage): Map<string, Held[]> {
	const hit = compareds.get(split);
	if (hit) return hit;
	const byPath = new Map<string, Held[]>();
	const seen = new Set<string>();
	const visit = (c: PageChapter) => {
		if (!isChapterId(c.id) || seen.has(c.id)) return;
		seen.add(c.id);
		const mine = new Map<string, Held>();
		for (const h of Array.isArray(c.files) ? c.files : []) {
			if (typeof h?.path !== "string") continue;
			let held = mine.get(h.path);
			if (!held) {
				held = { id: c.id, old: [], new: [] };
				mine.set(h.path, held);
			}
			held.old.push(...(h.old ?? []).filter(isRange));
			held.new.push(...(h.new ?? []).filter(isRange));
		}
		for (const [path, held] of mine) {
			held.old = normalize(held.old);
			held.new = normalize(held.new);
			const list = byPath.get(path);
			if (list) list.push(held);
			else byPath.set(path, [held]);
		}
		for (const sub of c.chapters ?? []) visit(sub);
	};
	for (const c of Array.isArray(split.chapters) ? split.chapters : []) visit(c);
	compareds.set(split, byPath);
	return byPath;
}

/** A pair of non-negative safe integers, start not after end: anything else names no row. */
const isRange = (r: unknown): r is [number, number] =>
	Array.isArray(r) &&
	r.length === 2 &&
	Number.isSafeInteger(r[0]) &&
	Number.isSafeInteger(r[1]) &&
	(r[0] as number) >= 0 &&
	(r[0] as number) <= (r[1] as number);

/** Whether normalized `ranges` hold a row of `[s, e)`, by binary search. */
function hits(ranges: LineRanges, [s, e]: [number, number]): boolean {
	let lo = 0;
	let hi = ranges.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((ranges[mid] as [number, number])[1] <= s) lo = mid + 1;
		else hi = mid;
	}
	const r = ranges[lo];
	return r !== undefined && r[0] < e;
}

/**
 * Call 1 and 4: the first chapter, in the viewed split's reading order,
 * whose hold of `was.path` in the compared split meets `was`; a chapter the
 * viewed split lacks or holds as a parent doesn't count. UNPLACED for none.
 */
function viaWas(
	was: GoneWas | undefined,
	compared: Map<string, Held[]> | null,
	order: Order,
): string {
	if (!compared || !was || typeof was !== "object") return UNPLACED;
	if (typeof was.path !== "string") return UNPLACED;
	const old = isRange(was.old) && was.old[0] < was.old[1] ? was.old : null;
	const nu = isRange(was.new) && was.new[0] < was.new[1] ? was.new : null;
	let best = UNPLACED;
	let bestRank = Infinity;
	for (const h of compared.get(was.path) ?? []) {
		const rank = order.rank.get(h.id);
		if (rank === undefined || order.parents.has(h.id) || rank >= bestRank) {
			continue;
		}
		if ((old && hits(h.old, old)) || (nu && hits(h.new, nu))) {
			best = h.id;
			bestRank = rank;
		}
	}
	return best;
}

/** A file's parts by cluster: each part's piece of it, in the parts' order (reading order, Unplaced last). */
type Holders = Map<string, { chapter: string; held: LineRanges }[]>;

function holdersOf(parts: readonly FilePart[]): Holders {
	const out: Holders = new Map();
	const push = (key: string, chapter: string, held: LineRanges) => {
		const list = out.get(key);
		const last = list?.at(-1);
		if (last && last.chapter === chapter) last.held = union(last.held, held);
		else if (list) list.push({ chapter, held });
		else out.set(key, [{ chapter, held }]);
	};
	for (const p of parts) {
		for (const x of p.pieces) push(x.key, p.chapter, normalize(x.owns));
		for (const key of p.whole) push(key, p.chapter, []);
	}
	return out;
}

/** `owns` cut by the file's parts' pieces of `key`, what none holds Unplaced's, in the parts' order. */
function cutOf(
	holders: Holders,
	key: string,
	owns: LineRanges,
): { chapter: string; owns: LineRanges; held: LineRanges }[] {
	const out: { chapter: string; owns: LineRanges; held: LineRanges }[] = [];
	let taken: LineRanges = [];
	for (const { chapter, held } of holders.get(key) ?? []) {
		const mine = minus(meet(owns, held), taken);
		if (mine.length === 0) continue;
		out.push({ chapter, owns: mine, held });
		taken = union(taken, mine);
	}
	const left = minus(owns, taken);
	if (left.length > 0) out.push({ chapter: UNPLACED, owns: left, held: left });
	return out;
}

/**
 * A cut unit's parts into their parts. Each reads its own lines' state, so
 * a chapter's part is done once its lines are marked; but a unit the since
 * view counts unreviewed never reads done in every part (its lines marked
 * part reviewed, part crossed off): then every part reads unreviewed, all
 * its lines open, as the since view shows it (principle 2: the chapters
 * never look finished while the since view doesn't).
 */
function settle(
	whole: SinceUnit,
	cut: { part: SincePart; unit: SinceUnit }[],
): void {
	const stuck =
		whole.state === "unreviewed" &&
		cut.every((c) => c.unit.state !== "unreviewed");
	for (const { part, unit } of cut) {
		part.units.push(
			stuck ? { ...unit, state: "unreviewed", open: unit.lines } : unit,
		);
	}
}

/** The since view's pieces and units on the viewed split's chapters. */
export function sinceModel(
	model: SplitModel,
	answer: RereviewAnswer,
	view: ReviewView,
	compared: SplitPage | null,
): SinceModel {
	const order = orderOf(model.split);
	const held = compared ? heldOf(compared) : null;
	const viewFiles = new Map(view.files.map((f) => [f.index, f]));
	// Per entry of the answer: an index listed twice (never sent) keeps both
	// entries' parts apart, each placed, nothing merged or lost.
	const byFile = new Map<number, SincePart[]>();
	const ofPiece = new Map<number, string[][][]>();
	const rankOf = (chapter: string) =>
		chapter === UNPLACED ? Infinity : (order.rank.get(chapter) ?? Infinity);
	const byRank = (a: string, b: string) => rankOf(a) - rankOf(b);
	const since = answer.from;

	const rests = answer.interdiff !== "available" ? "all" : "shown";
	const clustersOf = (index: number) => viewFiles.get(index)?.clusters ?? [];

	/**
	 * One entry of the answer placed on the parts, under `clustersOf`'s
	 * clusters and these since `marks`: the model's own placement, also
	 * run again by `partsAfter` (a card's "after these marks").
	 */
	function placeFile(
		file: RereviewAnswer["files"][number],
		clustersOf: (index: number) => readonly ClusterView[],
		marks: readonly SinceMark[] | undefined,
	): { parts: SincePart[]; chaptersOf: string[][] } {
		const path = file.path;
		const holders = holdersOf(model.partsOf(file.index));
		const firstOf = (key: string) => holders.get(key)?.[0]?.chapter ?? UNPLACED;
		const mine = new Map<string, SincePart>();
		const partOf = (at: string): SincePart => {
			// A chapter the reading order doesn't know would be on no page:
			// Unplaced's instead (fails closed, should the two ever differ).
			const chapter = order.rank.has(at) ? at : UNPLACED;
			let p = mine.get(chapter);
			if (!p) {
				p = {
					chapter,
					index: file.index,
					path,
					pieces: [],
					whole: [],
					rests: [],
					units: [],
				};
				mine.set(chapter, p);
			}
			return p;
		};
		// The since view's own units of the file (unitsOf, one file): one per
		// piece in the pieces' order, then the rests.
		const units = sinceUnits([file], since, clustersOf, marks, rests);
		const pieces: readonly SincePiece[] = file.pieces ?? [];
		const clusters = new Map(clustersOf(file.index).map((c) => [c.key, c]));
		const engine = new Map(file.clusters.map((c) => [c.key, c]));
		const owned = new Map<string, LineRanges>();
		const chaptersOf: string[][] = [];

		pieces.forEach((p, k) => {
			const unit = units[k] as SinceUnit;
			const cluster = p.key === undefined ? undefined : clusters.get(p.key);
			if (p.owns && cluster && p.key !== undefined) {
				owned.set(p.key, union(owned.get(p.key) ?? [], p.owns));
				chaptersOf[k] = placeOwning(p, k, unit, cluster);
				return;
			}
			// A since-only piece, whole (call 1).
			const was = p.key === undefined ? undefined : engine.get(p.key);
			const chapter =
				was?.kind === "gone"
					? viaWas(was.was, held, order)
					: p.key !== undefined && clusters.has(p.key)
						? firstOf(p.key)
						: UNPLACED;
			const part = partOf(chapter);
			part.whole.push(k);
			part.units.push(unit);
			chaptersOf[k] = [part.chapter];
		});
		for (const unit of units.slice(pieces.length)) placeRest(unit);
		// Without an interdiff the since view shows each reworked or new
		// cluster whole, read or not: every part holding some of it shows its
		// piece, even one whose lines all carry a mark (no unit there).
		if (rests === "all") {
			for (const { key, kind } of file.clusters) {
				if ((kind !== "reworked" && kind !== "new") || !clusters.has(key)) {
					continue;
				}
				for (const h of holders.get(key) ?? []) {
					if (h.held.length === 0) continue;
					const at = order.rank.has(h.chapter) ? h.chapter : UNPLACED;
					if (mine.get(at)?.pieces.some((x) => x.key === key)) continue;
					partOf(at).pieces.push({ key, owns: h.held });
				}
			}
		}

		/** An owning piece cut by the parts; its rest with its first owned line (call 3). */
		function placeOwning(
			p: SincePiece,
			k: number,
			unit: SinceUnit,
			cluster: ClusterView,
		): string[] {
			const key = p.key as string;
			const owns = normalize(p.owns ?? []);
			// The cut holding the first owned line first: it carries the rest.
			const cuts = cutOf(holders, key, owns).sort(
				(a, b) => (a.owns[0]?.[0] ?? 0) - (b.owns[0]?.[0] ?? 0),
			);
			const carried =
				unit.lines - cuts.slice(1).reduce((n, c) => n + size(c.owns), 0);
			if (cuts.length <= 1 || carried < 0) {
				// Whole: in one part (or, should its lines not add up, with its
				// first owned line).
				const chapter = cuts[0]?.chapter ?? UNPLACED;
				const part = partOf(chapter);
				part.pieces.push({ key, owns });
				if (p.rest) part.rests.push(k);
				part.units.push(unit);
				return [part.chapter];
			}
			const cut = cuts.map((c, i) => {
				const carrier = i === 0;
				const part = partOf(c.chapter);
				part.pieces.push({ key, owns: c.owns });
				if (carrier && p.rest) part.rests.push(k);
				const lines = carrier ? carried : size(c.owns);
				const state = sincePieceState(
					cluster,
					{
						owns: c.owns,
						old: p.old,
						new: p.new,
						...(carrier && p.rest ? { rest: p.rest } : {}),
					},
					marks,
					since,
					path,
				);
				return {
					part,
					unit: {
						...unit,
						lines,
						state,
						open: state === "unreviewed" ? lines : 0,
					},
				};
			});
			settle(unit, cut);
			return [...new Set(cut.map((c) => c.part.chapter))].sort(byRank);
		}

		/** The rest of a cluster no piece owns, cut by the parts as a piece is. */
		function placeRest(unit: SinceUnit): void {
			const key = unit.cluster;
			const c = key === undefined ? undefined : clusters.get(key);
			if (key === undefined || !c) {
				partOf(UNPLACED).units.push(unit);
				return;
			}
			const rest = c.lines === 0 ? [] : restOf(c, engine.get(key)?.lines);
			const cuts = cutOf(holders, key, rest);
			if (cuts.length <= 1 || size(rest) !== unit.lines) {
				// Whole (a file-level cluster's, or one part's).
				const chapter = cuts[0]?.chapter ?? firstOf(key);
				const part = partOf(chapter);
				const piece = holders.get(key)?.find((h) => h.chapter === chapter);
				if (piece && piece.held.length > 0) {
					part.pieces.push({ key, owns: piece.held });
				}
				part.units.push(unit);
				return;
			}
			const { reviewed, crossed } = marksOf(c);
			const marked = union(reviewed, crossed);
			const cut = cuts.map((x) => {
				const part = partOf(x.chapter);
				part.pieces.push({ key, owns: x.held });
				const state: ClusterState = contains(reviewed, x.owns)
					? "reviewed"
					: contains(crossed, x.owns)
						? "crossed-off"
						: "unreviewed";
				const lines = size(x.owns);
				return {
					part,
					unit: {
						...unit,
						lines,
						state,
						open: state === "unreviewed" ? size(minus(x.owns, marked)) : 0,
					},
				};
			});
			settle(unit, cut);
		}

		/** sinceUnits' rest of a cluster: its lines no piece owns, less those a carried mark still holds. */
		function restOf(
			c: ClusterView,
			carried: { reviewed?: LineRanges; crossed?: LineRanges } | undefined,
		): LineRanges {
			const { reviewed, crossed } = marksOf(c);
			const carriedHere = union(
				carried?.reviewed ?? [],
				carried?.crossed ?? [],
			);
			const still = meet(carriedHere, union(reviewed, crossed));
			return minus(minus(all(c.lines), owned.get(c.key) ?? []), still);
		}

		return { parts: [...mine.values()], chaptersOf };
	}
	for (const file of answer.files) {
		const { parts, chaptersOf } = placeFile(file, clustersOf, view.sinceMarks);
		const entries = ofPiece.get(file.index);
		if (entries) entries.push(chaptersOf);
		else ofPiece.set(file.index, [chaptersOf]);
		const placed = byFile.get(file.index);
		if (placed) placed.push(...parts);
		else byFile.set(file.index, parts);
	}

	// Sorted once per model: every read below is a lookup.
	const fileParts = new Map<number, SincePart[]>();
	for (const [index, list] of byFile) {
		fileParts.set(
			index,
			list.sort((a, b) => byRank(a.chapter, b.chapter)),
		);
	}
	const byChapter = new Map<string, SincePart[]>();
	for (const list of byFile.values()) {
		for (const part of list) {
			const at = byChapter.get(part.chapter);
			if (at) at.push(part);
			else byChapter.set(part.chapter, [part]);
		}
	}
	for (const [chapter, list] of byChapter) {
		const paths = order.paths.get(chapter);
		const rank = (p: SincePart) =>
			viewFiles.has(p.index) ? (paths?.get(p.path) ?? Infinity) : Infinity;
		list.sort((a, b) => rank(a) - rank(b) || a.index - b.index);
	}
	const scopeOf = (chapter: string): string[] =>
		chapter === UNPLACED ? [UNPLACED] : (order.scope.get(chapter) ?? []);
	const pageParts = new Map<string, SincePart[]>();
	const parts = (chapter: string): SincePart[] => {
		const hit = pageParts.get(chapter);
		if (hit) return hit;
		const list = scopeOf(chapter).flatMap((c) => byChapter.get(c) ?? []);
		const out = [
			...list.filter((p) => viewFiles.has(p.index)),
			...list.filter((p) => !viewFiles.has(p.index)),
		];
		pageParts.set(chapter, out);
		return out;
	};
	const unitsIn = (chapter: string) => parts(chapter).flatMap((p) => p.units);
	const progresses = new Map<string, Progress>();
	const emptied = (chapter: string): boolean => {
		const c = order.chapter.get(chapter);
		if (!c) return false;
		if (!order.parents.has(chapter)) return c.emptied === true;
		const subs = (order.scope.get(chapter) ?? []).slice(1);
		return (
			subs.length > 0 &&
			subs.every((s) => order.chapter.get(s)?.emptied === true) &&
			(c.files.length === 0 || c.emptied === true)
		);
	};

	return {
		partsOf: (index) => fileParts.get(index) ?? [],
		partsAfter(index, clusters, marks) {
			const list = answer.files
				.filter((f) => f.index === index)
				.flatMap((f) => placeFile(f, () => clusters, marks).parts);
			return list.sort((a, b) => byRank(a.chapter, b.chapter));
		},
		parts,
		progress(chapter, _unit, ignoreWs) {
			const key = `${ignoreWs ? 1 : 0}${chapter}`;
			let hit = progresses.get(key);
			if (!hit) {
				hit = sinceProgress(countedUnits(unitsIn(chapter), ignoreWs).units);
				progresses.set(key, hit);
			}
			return hit;
		},
		state(chapter) {
			if (parts(chapter).some((p) => p.units.length > 0)) return "new";
			return emptied(chapter) ? "emptied" : "none";
		},
		emptied,
		chapterOfPiece(index, piece) {
			const on = (ofPiece.get(index) ?? []).flatMap((e) => e[piece] ?? []);
			return [...new Set(on)].sort(byRank);
		},
	};
}
