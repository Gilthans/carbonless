/**
 * A naive model of the chapters fold and its read (CAR-34, CAR-536), for
 * the property tests only (src/server/chapters/fold.property.test.ts).
 *
 * A deliberately simple second implementation, written from the plan's
 * rules (docs/superpowers/plans/2026-12-14-review-chapters-step-1.md,
 * Task 2) and the rules its review settled, row by row: a row is
 * "path|side|line", held rows are a plain Map from row to chapter, with no
 * range arithmetic. It shares no code with src/server/chapters/fold.ts or
 * src/shared/chapterRows.ts. Whenever a rule of the fold or the read
 * changes, this model changes with it, in the same commit.
 *
 * Kept out of src/: a file there that is not a test ships in dist.
 */
import type { ChaptersEvent, CrbEvent } from "../src/server/review/events";

type Side = "old" | "new";
const SIDES: readonly Side[] = ["old", "new"];

/** A changed row: `path|side|line`. */
export type Row = string;
const rowKey = (path: string, side: Side, line: number): Row =>
	`${path}|${side}|${line}`;
/** The file-level row: old-side line 0. */
export const isFileLevel = (row: Row): boolean => row.endsWith("|old|0");

interface Sides {
	path: string;
	old?: readonly (readonly [number, number])[];
	new?: readonly (readonly [number, number])[];
}

/** Every row of `files`, ranges in any shape. */
export function rowsOf(files: readonly Sides[], into = new Set<Row>()) {
	for (const f of files) {
		for (const side of SIDES) {
			for (const [s, e] of f[side] ?? []) {
				for (let l = s; l < e; l++) into.add(rowKey(f.path, side, l));
			}
		}
	}
	return into;
}

export interface ModelChapter {
	id: string;
	parent: string | null;
	title: string;
	intro: string;
	closed: boolean;
	housekeeping: boolean;
}

interface ModelSplit {
	chapters: ModelChapter[];
	overview: string;
	flow: { step: string; chapter?: string }[];
	corrections: number;
	/** Each held row and its chapter. */
	rowsTo: Map<Row, string>;
	/** `chapter|path` whose part is test code. */
	test: Set<string>;
	/** `chapter|path` marks dropped with their chapter (for the reach counters only). */
	lost: Set<string>;
	/** Each chapter's paths in the order it first gained rows of them: by event, then by first mention in that chapter's groups of the event. */
	order: Map<string, string[]>;
}

/** Each chapter's paths that hold a row, in the chapter's order. */
export function modelFileOrder(s: ModelSplit): Map<string, string[]> {
	const held = new Set<string>();
	for (const [row, ch] of s.rowsTo) held.add(`${ch}|${pathOf(row)}`);
	const out = new Map<string, string[]>();
	for (const [ch, paths] of s.order) {
		const kept = paths.filter((p) => held.has(`${ch}|${p}`));
		if (kept.length > 0) out.set(ch, kept);
	}
	return out;
}

export interface ModelPatchset {
	split: ModelSplit | null;
	own: number;
	carried: boolean;
}

/** What a model run saw, for the property test's floors. */
export type Seen = Map<string, number>;
const hit = (seen: Seen, what: string) =>
	seen.set(what, (seen.get(what) ?? 0) + 1);

/** The chapters that can hold rows: in the tree, with no subchapters. */
function leaves(chapters: readonly ModelChapter[]): Set<string> {
	const parents = new Set(chapters.map((c) => c.parent));
	return new Set(chapters.filter((c) => !parents.has(c.id)).map((c) => c.id));
}

/** A row's path: everything before its side and line. */
const pathOf = (row: Row): string =>
	row.slice(0, row.lastIndexOf("|", row.lastIndexOf("|") - 1));

/** Takes a chapter's rows and marks (deleted, or given subchapters). */
function dropChapter(s: ModelSplit, chapter: string, seen: Seen) {
	for (const [row, ch] of [...s.rowsTo])
		if (ch === chapter) s.rowsTo.delete(row);
	s.order.delete(chapter);
	for (const part of [...s.test]) {
		if (part.slice(0, part.indexOf("|")) !== chapter) continue;
		s.test.delete(part);
		s.lost.add(part);
		hit(seen, "a mark dropped with its chapter");
	}
}

/**
 * One event's groups, row by row. Only the groups for null or a chapter
 * that can hold rows are read; the rest change nothing. A row the groups
 * read name for two keys is held by none. Returns whether a group was
 * read.
 */
function place(
	s: ModelSplit,
	groups: readonly { chapter: string | null; files: readonly Sides[] }[],
	seen: Seen,
): boolean {
	const can = leaves(s.chapters);
	const read = groups.filter((g) => g.chapter === null || can.has(g.chapter));
	if (read.length < groups.length) {
		hit(seen, "a group for a chapter that can't hold rows");
	}
	if (read.length === 0) return false;
	const claims = new Map<Row, Set<string>>();
	const marked = new Set<string>();
	for (const g of read) {
		const key = g.chapter ?? "";
		for (const f of g.files as readonly (Sides & { test?: true })[]) {
			if (f.test) marked.add(`${key}|${f.path}`);
			for (const row of rowsOf([f])) {
				const keys = claims.get(row) ?? new Set<string>();
				keys.add(key);
				claims.set(row, keys);
			}
		}
	}
	const before = new Set(s.test);
	const gained = new Set<string>();
	const touched = new Set<string>();
	for (const [row, keys] of claims) {
		touched.add(pathOf(row));
		if (keys.size > 1) {
			s.rowsTo.delete(row);
			hit(seen, "a row one event claims twice");
			continue;
		}
		const [key] = [...keys] as [string];
		if (key === "") {
			s.rowsTo.delete(row);
			continue;
		}
		s.rowsTo.set(row, key);
		gained.add(`${key}|${pathOf(row)}`);
	}
	// The chapter's new paths, after the ones it had, in its groups' order.
	for (const g of read) {
		if (g.chapter === null) continue;
		const list = s.order.get(g.chapter) ?? [];
		s.order.set(g.chapter, list);
		for (const f of g.files) {
			if (gained.has(`${g.chapter}|${f.path}`) && !list.includes(f.path)) {
				list.push(f.path);
			}
		}
	}
	// The test mark: set by this event's test, kept while held.
	for (const part of gained) {
		if (marked.has(part) || before.has(part)) s.test.add(part);
		if (!marked.has(part) && before.has(part)) {
			hit(seen, "a mark kept by a placement without test");
		}
		if (!marked.has(part) && s.lost.has(part)) {
			hit(
				seen,
				"a chapter back after losing its mark, given rows without test",
			);
		}
	}
	for (const part of [...s.test]) {
		const sep = part.indexOf("|");
		const chapter = part.slice(0, sep);
		const path = part.slice(sep + 1);
		if (!touched.has(path)) continue;
		const holds = [...s.rowsTo].some(
			([row, ch]) => ch === chapter && pathOf(row) === path,
		);
		if (!holds) {
			s.test.delete(part);
			hit(seen, "a mark dropped because an event took the rows");
		}
	}
	return true;
}

function step(
	s: ModelSplit | null,
	e: ChaptersEvent,
	seen: Seen,
): ModelSplit | null {
	switch (e.type) {
		case "chapters-carried":
			return s;
		case "chapters-set": {
			if (e.chapters.length === 0) return null;
			const next: ModelSplit = {
				chapters: e.chapters.map((c) => ({
					id: c.id,
					parent: c.parent ?? null,
					title: c.title,
					intro: c.intro,
					closed: c.closed === true,
					housekeeping: c.housekeeping === true,
				})),
				overview: e.overview,
				flow: e.flow.map((f) => ({ ...f })),
				corrections: 0,
				rowsTo: new Map(),
				test: new Set(),
				lost: new Set(),
				order: new Map(),
			};
			// A set starts the count again: it is no correction itself.
			place(next, e.holds, seen);
			return next;
		}
		case "chapter-text": {
			if (!s) return null;
			if (e.chapter === "overview") {
				if (e.overview !== undefined) s.overview = e.overview;
				if (e.flow !== undefined) s.flow = e.flow.map((f) => ({ ...f }));
				hit(seen, "an overview text applied");
			} else {
				const c = s.chapters.find((x) => x.id === e.chapter);
				if (!c) return s;
				if (e.title !== undefined) c.title = e.title;
				if (e.intro !== undefined) c.intro = e.intro;
				hit(seen, "a chapter text applied");
			}
			break;
		}
		case "chapters-arranged": {
			if (!s) return null;
			const had = new Map(s.chapters.map((c) => [c.id, c]));
			if (e.chapters.some((c) => !had.has(c.id) && c.title === undefined)) {
				return s;
			}
			const next = e.chapters.map((c) => ({
				id: c.id,
				parent: c.parent ?? null,
				title: c.title ?? had.get(c.id)?.title ?? "",
				intro: c.intro ?? had.get(c.id)?.intro ?? "",
				closed: c.closed === true,
				housekeeping: c.housekeeping === true,
			}));
			const can = leaves(next);
			for (const c of s.chapters) {
				if (can.has(c.id)) continue;
				const nested = next.some((x) => x.id === c.id);
				const heldRows = [...s.rowsTo.values()].includes(c.id);
				if (nested && heldRows) {
					hit(
						seen,
						"an arrange takes the rows of a chapter it gives subchapters",
					);
				}
				dropChapter(s, c.id, seen);
			}
			s.chapters = next;
			hit(seen, "an arrange applied");
			break;
		}
		case "rows-placed":
			if (!s) return null;
			if (!place(s, e.moves, seen)) {
				hit(seen, "a placement with every move skipped");
				return s;
			}
			break;
	}
	if (s && e.by === "human") s.corrections++;
	return s;
}

/** By `(ts, id, JSON)`, then the first of each id. */
function ordered(
	events: readonly ChaptersEvent[],
	seen: Seen,
): ChaptersEvent[] {
	const json = (e: ChaptersEvent) => JSON.stringify(e);
	const sorted = [...events].sort(
		(a, b) =>
			a.ts - b.ts ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
			(json(a) < json(b) ? -1 : json(a) > json(b) ? 1 : 0),
	);
	const byId = new Map<string, string>();
	for (const e of events) {
		const had = byId.get(e.id);
		if (had !== undefined && had !== json(e)) {
			hit(seen, "two different events with one id");
		}
		byId.set(e.id, json(e));
	}
	const ids = new Set<string>();
	return sorted.filter((e) => !ids.has(e.id) && ids.add(e.id));
}

const CHAPTERS = new Set([
	"chapters-set",
	"chapter-text",
	"chapters-arranged",
	"rows-placed",
	"chapters-carried",
]);

/** The model's fold: by snapshot id. */
export function modelFold(
	events: readonly CrbEvent[],
	patchsets: readonly { number: number; revision: string }[],
	seen: Seen = new Map(),
): Map<string, ModelPatchset> {
	const out = new Map<string, ModelPatchset>();
	let prev = null as { split: ModelSplit | null; revision: string } | null;
	for (const ps of [...patchsets].sort((a, b) => a.number - b.number)) {
		const mine = ordered(
			events.filter(
				(e): e is ChaptersEvent =>
					CHAPTERS.has(e.type) && (e as ChaptersEvent).patchset === ps.revision,
			),
			seen,
		);
		let split: ModelSplit | null = prev?.split
			? {
					chapters: prev.split.chapters.map((c) => ({ ...c })),
					overview: prev.split.overview,
					flow: prev.split.flow.map((f) => ({ ...f })),
					corrections: prev.split.corrections,
					rowsTo: new Map(),
					test: new Set(),
					lost: new Set(),
					order: new Map(),
				}
			: null;
		const carry = mine.find((e) => e.type === "chapters-carried");
		let carried = false;
		if (
			carry?.type === "chapters-carried" &&
			split &&
			carry.from === prev?.revision
		) {
			place(split, carry.holds, seen);
			carried = true;
			hit(seen, "a carry applied");
			if (mine[0] !== carry)
				hit(seen, "a carry applied that sorts after another event");
		}
		for (const e of mine) split = step(split, e, seen);
		out.set(ps.revision, { split, own: mine.length, carried });
		prev = { split, revision: ps.revision };
	}
	return out;
}

/** The tree in reading order: each top-level chapter, then its subchapters; housekeeping last. */
export function readingOrder(
	chapters: readonly ModelChapter[],
): ModelChapter[] {
	const tops = chapters.filter((c) => c.parent === null);
	return [
		...tops.filter((c) => !c.housekeeping),
		...tops.filter((c) => c.housekeeping),
	].flatMap((top) => [top, ...chapters.filter((c) => c.parent === top.id)]);
}

export interface ModelRead {
	/** Each held row of the diff and its chapter. */
	held: Map<Row, string>;
	unplaced: Set<Row>;
	placed: number;
	total: number;
}

/**
 * The model's read of held rows against a diff's rows: a row is held when
 * the diff has it and its chapter can hold rows; every other row of the
 * diff is unplaced. Lines leave out the file-level row.
 */
export function modelRead(
	chapters: readonly { id: string; parent: string | null }[],
	rowsTo: ReadonlyMap<Row, string>,
	diff: ReadonlySet<Row>,
): ModelRead {
	const ids = new Set(chapters.map((c) => c.id));
	const parents = new Set(chapters.map((c) => c.parent));
	const held = new Map<Row, string>();
	for (const [row, ch] of rowsTo) {
		if (diff.has(row) && ids.has(ch) && !parents.has(ch)) held.set(row, ch);
	}
	const unplaced = new Set([...diff].filter((row) => !held.has(row)));
	const lines = (rows: Iterable<Row>) =>
		[...rows].filter((row) => !isFileLevel(row)).length;
	return { held, unplaced, placed: lines(held.keys()), total: lines(diff) };
}
