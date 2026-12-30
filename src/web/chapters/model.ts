/**
 * The page's model of a split (CAR-537, spec "The invariant, and how it
 * is enforced"): a split and the review's files as parts (what one
 * chapter, or Unplaced, holds of one file), sections and counts. Pure.
 *
 * The invariant is enforced here, whatever the split holds: every changed
 * row of every file is in exactly one part. A row's part is the first
 * chapter whose hold names it (chapters in reading order, the
 * housekeeping chapter last); a hold that names no changed row of the
 * file, or a path not in the files, is ignored; every row no hold names is
 * Unplaced's, computed from the files, never read from the split. A part
 * holds a cluster's lines as a piece (`{key, owns}` over the cluster's own
 * line index, pieces.ts), so marking and counting work on it unchanged.
 */

import { diffRows, meet, minus, type Side } from "../../shared/chapterRows";
import {
	type FileHold,
	isChapterId,
	type PageChapter,
	type SplitPage,
} from "../../shared/chapters";
import { clusterLines } from "../../shared/clusterLines";
import { type LineRanges, normalize, size } from "../../shared/lineRanges";
import { marksOf, viewOfLines } from "../../shared/pieces";
import { fileFlags, reviewProgress } from "../../shared/progress";
import type { ClusterView, FileView, Progress } from "../../shared/types";
import { fileLeft } from "../files/fileFinish";

export const UNPLACED = "unplaced";

/**
 * One cluster's lines that a part holds, over the cluster's own line index (lineRanges.ts).
 * @public
 */
export interface PartPiece {
	key: string;
	owns: LineRanges;
}

/** What one chapter (or Unplaced) holds of one file. */
export interface FilePart {
	/** A chapter id, or UNPLACED. */
	chapter: string;
	/** The file's index in the comparison. */
	index: number;
	/** Clusters with lines here, in the file's order. */
	pieces: PartPiece[];
	/** The file-level clusters' keys, when the part holds the file's file-level row. */
	whole: string[];
	/**
	 * The part as a file to count: one cluster per piece (the cluster's
	 * key, its lines in the piece, their marks re-indexed to the piece),
	 * then the file-level clusters in `whole` as they are; no layout.
	 */
	counted: FileView;
	lines: number;
	/** Of `lines`: added and removed (a piece owns a cluster's removed lines first). */
	added: number;
	removed: number;
	test?: true;
	/** The part is every changed row of the file. */
	entire: boolean;
	/** The file's other parts, in the split's order, Unplaced last. */
	others: { chapter: string; lines: number }[];
}

export interface Section {
	/** Its chapter's id, or UNPLACED. */
	id: string;
	chapter: PageChapter | null;
	parts: FilePart[];
	progress: Progress;
}

/**
 * A top-level chapter of the model: its sections, counts and sizes.
 * @public
 */
export interface ModelChapter {
	chapter: PageChapter;
	/** Its own rows first when it has any, then its subchapters. */
	sections: Section[];
	progress: Progress;
	added: number;
	removed: number;
	testLines: number;
}

export interface SplitModel {
	split: SplitPage;
	chapters: ModelChapter[];
	/** Null when every changed row is in a chapter. */
	unplaced: Section | null;
	/** reviewProgress(files): the whole PR. */
	all: Progress;
	/** The top-level chapter whose page shows this chapter (itself, or a subchapter's parent); UNPLACED for UNPLACED. */
	pageOf(id: string): string | undefined;
	/** A changed row's chapter (an id or UNPLACED); undefined for a row that is no changed row. Lines as the diff numbers them; a file-level row is side "old", line 0. */
	chapterOf(index: number, side: Side, line: number): string | undefined;
	/** The file's parts, in the split's order, Unplaced last. */
	partsOf(index: number): FilePart[];
}

/** A chapter of the split in reading order, and the page that shows it. */
export interface Placed {
	chapter: PageChapter;
	page: string;
	/** Its position in reading order: a part's owner. */
	at: number;
}

/** One chapter's holds of one path, its sides merged. */
interface PathHold {
	at: number;
	old: LineRanges;
	new: LineRanges;
	test: boolean;
}

/** What the model reads of a split, once per split object. */
interface SplitIndex {
	/** Chapters in reading order: each top-level one, then its subchapters; housekeeping last. */
	placed: Placed[];
	/** The top-level chapters, housekeeping last. */
	tops: Placed[];
	byPath: Map<string, PathHold[]>;
	/** A chapter's rank of each path, by the order its holds name them. */
	rank: Map<string, number>[];
	/** The parts of each file, by the file's view (a mark makes a new one). */
	files: WeakMap<FileView, FilePlacement>;
}

/** A row run of one side and its owner (a chapter's `at`, or -1 for Unplaced). */
type Run = [start: number, end: number, owner: number];

interface FilePlacement {
	/** In owner order, Unplaced last. */
	parts: { owner: number; part: FilePart; added: number; removed: number }[];
	old: Run[];
	new: Run[];
}

const OUT = -1;

const indexes = new WeakMap<SplitPage, SplitIndex>();

function indexOf(split: SplitPage): SplitIndex {
	const hit = indexes.get(split);
	if (hit) return hit;
	const seen = new Set<string>();
	// Only a chapter id holds rows (a string that is a lowercase ULID, as
	// the address takes it, landing.ts), and only the first time.
	const fresh = (c: PageChapter) => {
		if (!isChapterId(c.id) || seen.has(c.id)) return false;
		seen.add(c.id);
		return true;
	};
	const tops = split.chapters.filter(fresh);
	const ordered = [
		...tops.filter((c) => !c.housekeeping),
		...tops.filter((c) => c.housekeeping),
	];
	const placed: Placed[] = [];
	const topsPlaced: Placed[] = [];
	for (const top of ordered) {
		const p = { chapter: top, page: top.id, at: placed.length };
		placed.push(p);
		topsPlaced.push(p);
		for (const sub of (top.chapters ?? []).filter(fresh)) {
			placed.push({ chapter: sub, page: top.id, at: placed.length });
		}
	}
	const byPath = new Map<string, PathHold[]>();
	const rank: Map<string, number>[] = [];
	for (const p of placed) {
		const mine = new Map<string, FileHold[]>();
		for (const h of p.chapter.files) {
			const list = mine.get(h.path);
			if (list) list.push(h);
			else mine.set(h.path, [h]);
		}
		rank.push(new Map([...mine.keys()].map((path, i) => [path, i])));
		for (const [path, holds] of mine) {
			const side = (s: "old" | "new") =>
				normalize(holds.flatMap((h) => h[s] ?? []).filter(isRange));
			const hold: PathHold = {
				at: p.at,
				old: side("old"),
				new: side("new"),
				test: holds.some((h) => h.test === true),
			};
			const list = byPath.get(path);
			if (list) list.push(hold);
			else byPath.set(path, [hold]);
		}
	}
	const out: SplitIndex = {
		placed,
		tops: topsPlaced,
		byPath,
		rank,
		files: new WeakMap(),
	};
	indexes.set(split, out);
	return out;
}

/**
 * The split's chapters in the model's own reading order (each top-level
 * one, then its subchapters; housekeeping last), once per split object:
 * every chapter a part names is here.
 */
export const readingOrder = (split: SplitPage): readonly Placed[] =>
	indexOf(split).placed;

/** A pair of integers, start before end: anything else in a hold names no row. */
const isRange = (r: unknown): r is [number, number] =>
	Array.isArray(r) &&
	r.length === 2 &&
	Number.isSafeInteger(r[0]) &&
	Number.isSafeInteger(r[1]) &&
	(r[0] as number) < (r[1] as number);

/** The union of two normalized sets, in one pass. */
function join(a: LineRanges, b: LineRanges): LineRanges {
	const out: LineRanges = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		const x = a[i];
		const y = b[j];
		let next: [number, number];
		if (y === undefined || (x !== undefined && x[0] <= y[0])) {
			next = x as [number, number];
			i++;
		} else {
			next = y;
			j++;
		}
		const last = out.at(-1);
		if (last && next[0] <= last[1]) last[1] = Math.max(last[1], next[1]);
		else out.push([next[0], next[1]]);
	}
	return out;
}

/** The run that holds `line`, by binary search. */
function runAt(runs: readonly Run[], line: number): number {
	let lo = 0;
	let hi = runs.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((runs[mid] as Run)[1] <= line) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** A side's rows as runs by owner: the first hold wins, the rest is Unplaced's. */
function sideRuns(rows: LineRanges, holds: readonly PathHold[], side: Side) {
	const runs: Run[] = [];
	let taken: LineRanges = [];
	for (const h of holds) {
		const mine = minus(meet(h[side], rows), taken);
		if (mine.length === 0) continue;
		for (const [s, e] of mine) runs.push([s, e, h.at]);
		taken = join(taken, mine);
	}
	for (const [s, e] of minus(rows, taken)) runs.push([s, e, OUT]);
	return runs.sort((x, y) => x[0] - y[0]);
}

/** `marks` (within `owns`, both normalized) as indexes into the piece. */
function reindex(marks: LineRanges, owns: LineRanges): LineRanges {
	const out: LineRanges = [];
	let k = 0;
	let offset = 0;
	for (const [s, e] of marks) {
		while (k < owns.length && (owns[k] as [number, number])[1] <= s) {
			const [os, oe] = owns[k] as [number, number];
			offset += oe - os;
			k++;
		}
		const os = (owns[k] as [number, number])[0];
		out.push([offset + s - os, offset + e - os]);
	}
	return normalize(out);
}

/**
 * A piece as a cluster to count, its state read from the marks on its own
 * lines alone (viewOfLines, as a layout's unit made of part of a cluster
 * is): unreviewed while one of its lines is unmarked, crossed off when all
 * are crossed off, else reviewed with its crossed lines. Never from the
 * cluster's state or pieceState on the whole piece: a part whose lines
 * are all marked is done whatever another chapter's lines of the cluster
 * are.
 */
export function pieceView(c: ClusterView, owns: LineRanges): ClusterView {
	const { reviewed, crossed } = marksOf(c);
	const shape = {
		key: c.key,
		kind: "lines" as const,
		oldStart: 0,
		oldCount: 0,
		newStart: 0,
		newCount: 0,
		removed: [],
		added: [],
		lines: size(owns),
		...(c.whitespaceOnly ? { whitespaceOnly: true as const } : {}),
	};
	const r = reindex(meet(reviewed, owns), owns);
	const x = reindex(meet(crossed, owns), owns);
	return viewOfLines(shape, r, x) ?? { ...shape, state: "unreviewed" };
}

function placeFile(index: SplitIndex, file: FileView): FilePlacement {
	const hit = index.files.get(file);
	if (hit) return hit;
	const rows = diffRows([file]).get(file.path);
	const holds = index.byPath.get(file.path) ?? [];
	const runs = {
		old: sideRuns(rows?.old ?? [], holds, "old"),
		new: sideRuns(rows?.new ?? [], holds, "new"),
	};
	type Building = {
		pieces: PartPiece[];
		whole: string[];
		clusters: ClusterView[];
		wholeClusters: ClusterView[];
		added: number;
		removed: number;
	};
	const byOwner = new Map<number, Building>();
	const building = (owner: number): Building => {
		let b = byOwner.get(owner);
		if (!b) {
			b = {
				pieces: [],
				whole: [],
				clusters: [],
				wholeClusters: [],
				added: 0,
				removed: 0,
			};
			byOwner.set(owner, b);
		}
		return b;
	};
	for (const c of file.clusters) {
		const sides = clusterLines(c);
		if (c.kind === "file") {
			const run = runs.old[runAt(runs.old, 0)] as Run;
			const b = building(run[2]);
			b.whole.push(c.key);
			b.wholeClusters.push(c);
			continue;
		}
		const removed = c.removed.length;
		const owns = new Map<number, LineRanges>();
		for (const side of ["old", "new"] as const) {
			const list = runs[side];
			for (const [s, e] of sides[side]) {
				const at = side === "old" ? 0 : removed;
				for (let k = runAt(list, s); k < list.length; k++) {
					const [rs, re, owner] = list[k] as Run;
					if (rs >= e) break;
					const from = Math.max(s, rs) - s + at;
					const to = Math.min(e, re) - s + at;
					const mine = owns.get(owner);
					if (mine) mine.push([from, to]);
					else owns.set(owner, [[from, to]]);
				}
			}
		}
		for (const [owner, ranges] of owns) {
			const piece = normalize(ranges);
			const b = building(owner);
			b.pieces.push({ key: c.key, owns: piece });
			b.clusters.push(pieceView(c, piece));
			const gone = size(meet(piece, removed > 0 ? [[0, removed]] : []));
			b.removed += gone;
			b.added += size(piece) - gone;
		}
	}
	const owners = [...byOwner.keys()].sort(
		(x, y) => (x === OUT ? Infinity : x) - (y === OUT ? Infinity : y),
	);
	const idOf = (owner: number) =>
		owner === OUT ? UNPLACED : (index.placed[owner] as Placed).chapter.id;
	const linesOf = (owner: number) =>
		(byOwner.get(owner) as Building).added +
		(byOwner.get(owner) as Building).removed;
	const tests = new Set(holds.filter((h) => h.test).map((h) => h.at));
	const { layout: _, ...plain } = file;
	const parts = owners.map((owner) => {
		const b = byOwner.get(owner) as Building;
		const clusters = [...b.clusters, ...b.wholeClusters];
		const part: FilePart = {
			chapter: idOf(owner),
			index: file.index,
			pieces: b.pieces,
			whole: b.whole,
			counted: { ...plain, clusters, ...fileFlags(clusters) },
			lines: b.added + b.removed,
			added: b.added,
			removed: b.removed,
			...(tests.has(owner) ? { test: true as const } : {}),
			entire: owners.length === 1,
			others: owners
				.filter((o) => o !== owner)
				.map((o) => ({ chapter: idOf(o), lines: linesOf(o) })),
		};
		return { owner, part, added: b.added, removed: b.removed };
	});
	const out: FilePlacement = { parts, old: runs.old, new: runs.new };
	index.files.set(file, out);
	return out;
}

const progressOf = (parts: readonly FilePart[]): Progress =>
	reviewProgress(parts.map((p) => p.counted));

/** The split and the review's files as the page draws and counts them. */
export function splitModel(
	split: SplitPage,
	files: readonly FileView[],
): SplitModel {
	const index = indexOf(split);
	const byIndex = new Map<number, FilePlacement>();
	const pathOf = new Map<number, string>();
	const parts = new Map<
		number,
		{ part: FilePart; added: number; removed: number }[]
	>();
	for (const file of files) {
		const placed = placeFile(index, file);
		if (!byIndex.has(file.index)) {
			byIndex.set(file.index, placed);
			pathOf.set(file.index, file.path);
		}
		for (const p of placed.parts) {
			const list = parts.get(p.owner);
			if (list) list.push(p);
			else parts.set(p.owner, [p]);
		}
	}
	/** A chapter's parts in its reading order of files, then by file. */
	const ownParts = (at: number) => {
		const list = parts.get(at) ?? [];
		const rank = index.rank[at] as Map<string, number>;
		return list
			.map((p) => ({
				p,
				r: rank.get(pathOf.get(p.part.index) ?? "") ?? Infinity,
			}))
			.sort((x, y) => x.r - y.r || x.p.part.index - y.p.part.index)
			.map(({ p }) => p);
	};
	const section = (
		id: string,
		chapter: PageChapter | null,
		list: FilePart[],
	): Section => ({ id, chapter, parts: list, progress: progressOf(list) });

	const pages = new Map<string, string>([[UNPLACED, UNPLACED]]);
	const chapters: ModelChapter[] = [];
	for (const top of index.tops) {
		pages.set(top.chapter.id, top.chapter.id);
		const sections: Section[] = [];
		let added = 0;
		let removed = 0;
		let testLines = 0;
		const members = index.placed.filter((p) => p.page === top.chapter.id);
		for (const m of members) {
			if (m !== top) pages.set(m.chapter.id, top.chapter.id);
			const list = ownParts(m.at);
			for (const p of list) {
				added += p.added;
				removed += p.removed;
				if (p.part.test) testLines += p.part.lines;
			}
			if (m === top && list.length === 0) continue;
			sections.push(
				section(
					m.chapter.id,
					m.chapter,
					list.map((p) => p.part),
				),
			);
		}
		chapters.push({
			chapter: top.chapter,
			sections,
			progress: progressOf(sections.flatMap((s) => s.parts)),
			added,
			removed,
			testLines,
		});
	}
	const out = (parts.get(OUT) ?? []).map((p) => p.part);
	const unplaced = out.length > 0 ? section(UNPLACED, null, out) : null;

	return {
		split,
		chapters,
		unplaced,
		all: reviewProgress([...files]),
		pageOf: (id) => pages.get(id),
		chapterOf(i, side, line) {
			const placed = byIndex.get(i);
			if (!placed || !Number.isInteger(line)) return undefined;
			const runs = placed[side === "old" ? "old" : "new"];
			const run = runs[runAt(runs, line)];
			if (!run || run[0] > line) return undefined;
			return run[2] === OUT
				? UNPLACED
				: (index.placed[run[2]] as Placed).chapter.id;
		},
		partsOf: (i) => byIndex.get(i)?.parts.map((p) => p.part) ?? [],
	};
}

/** The sections of a page (a top-level chapter's id, or UNPLACED), in order; empty for an id that is no page. */
export function pageSections(model: SplitModel, page: string): Section[] {
	if (page === UNPLACED) return model.unplaced ? [model.unplaced] : [];
	return model.chapters.find((c) => c.chapter.id === page)?.sections ?? [];
}

/**
 * Every part a page shows, its subchapters' too: what its top card
 * counts (its size, as its progress), whether or not the chapter has
 * rows of its own.
 */
export const pageParts = (model: SplitModel, page: string): FilePart[] =>
	pageSections(model, page).flatMap((s) => s.parts);

/**
 * The next page with something left after `page`, in the strip's order,
 * wrapping, Unplaced included; undefined when nothing is left in the PR.
 * `left` says whether a part has something left: by default `fileLeft` of
 * its counted clusters; the page passes its own with "Ignore whitespace"
 * on, as `nextFile`'s caller does (CAR-218).
 */
export function nextUnread(
	model: SplitModel,
	page: string,
	left: (part: FilePart) => boolean = (part) => fileLeft(part.counted.clusters),
): string | undefined {
	const order: { id: string; parts: FilePart[] }[] = [
		...model.chapters.map((c) => ({
			id: c.chapter.id,
			parts: c.sections.flatMap((s) => s.parts),
		})),
		...(model.unplaced ? [{ id: UNPLACED, parts: model.unplaced.parts }] : []),
	];
	const from = order.findIndex((o) => o.id === page);
	for (let k = 1; k <= order.length; k++) {
		const o = order[(from + k) % order.length] as (typeof order)[number];
		if (o.parts.some(left)) return o.id;
	}
	return undefined;
}
