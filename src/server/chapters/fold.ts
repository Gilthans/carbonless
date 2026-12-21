/**
 * The fold of a review's chapters events per patch set, and the read rules
 * that check a split against a diff's changed rows (CAR-34, spec
 * "Storage": "Fold" and "Reading"). Whatever events are stored, a read
 * gives each changed row to exactly one chapter that can hold rows, or to
 * Unplaced (principle 2): nothing here can make a change look placed
 * twice, or invent a row.
 */
import type { AgentIdentity } from "../../shared/agent.js";
import {
	type DiffRows,
	lineCount,
	meet,
	minus,
	type Side,
} from "../../shared/chapterRows.js";
import {
	type ChapterHolds,
	type FileHold,
	type FlowStep,
	OVERVIEW,
} from "../../shared/chapters.js";
import { type LineRanges, normalize, union } from "../../shared/lineRanges.js";
import {
	type ChaptersEvent,
	type CrbEvent,
	isChaptersEvent,
} from "../review/events.js";
import type { PatchsetRecord } from "../review/fold.js";

export interface TextBy {
	by: "human" | "ai";
	agent?: AgentIdentity;
	patchset: number;
	ts: number;
}

export interface ChapterState {
	id: string;
	parent: string | null;
	title: string;
	intro: string;
	closed: boolean;
	housekeeping: boolean;
	titleBy: TextBy;
	introBy: TextBy;
}

export interface RawSplit {
	/** In order; the housekeeping chapter last among the top level. */
	chapters: ChapterState[];
	overview: string;
	overviewBy: TextBy;
	flow: FlowStep[];
	flowBy: TextBy;
	/** Each row in at most one chapter; a chapter's files in the order they first appeared. Not yet checked against a diff. */
	holds: ChapterHolds[];
	/** Who made the split: the latest `chapters-set`. */
	setBy: TextBy;
	/** The reviewer's events since that set, earlier patch sets' included. */
	corrections: number;
}

export interface PatchsetChapters {
	/** Null: no split (never set, or removed). */
	split: RawSplit | null;
	/** How many chapters events the patch set has of its own. */
	own: number;
	/**
	 * Whether its carry applied: its first `chapters-carried`, from its
	 * predecessor, onto a split (false for no carry, or one skipped).
	 */
	carried: boolean;
}

const SIDES: readonly Side[] = ["old", "new"];

/** A split while it folds: holds by path and side, as range sets by chapter. */
interface State {
	chapters: ChapterState[];
	overview: string;
	overviewBy: TextBy;
	flow: FlowStep[];
	flowBy: TextBy;
	setBy: TextBy;
	corrections: number;
	/** path → side → chapter → rows. */
	rows: Map<string, Record<Side, Map<string, LineRanges>>>;
	/**
	 * chapter → its files in the order they first appeared → the test
	 * mark (sticky while the chapter holds a row of the file).
	 */
	files: Map<string, Map<string, boolean>>;
}

/** One event's claims: path → side → chapter ("" for none) → rows, and the test flags. */
interface Claims {
	rows: Map<string, Record<Side, Map<string, LineRanges>>>;
	test: Map<string, Map<string, boolean>>;
}

const NONE = "";

function claimsOf(
	groups: readonly { chapter: string | null; files: readonly FileHold[] }[],
): Claims {
	const rows: Claims["rows"] = new Map();
	const test: Claims["test"] = new Map();
	for (const g of groups) {
		const key = g.chapter ?? NONE;
		for (const f of g.files) {
			let sides = rows.get(f.path);
			if (!sides) {
				sides = { old: new Map(), new: new Map() };
				rows.set(f.path, sides);
			}
			for (const side of SIDES) {
				const add = f[side];
				if (!add || add.length === 0) continue;
				const had = sides[side].get(key);
				sides[side].set(key, had ? union(had, add) : normalize(add));
			}
			let flags = test.get(key);
			if (!flags) {
				flags = new Map();
				test.set(key, flags);
			}
			flags.set(f.path, (flags.get(f.path) ?? false) || f.test === true);
		}
	}
	return { rows, test };
}

/** The rows that two or more keys of `byKey` claim. */
function contested(byKey: ReadonlyMap<string, LineRanges>): LineRanges {
	let seen: LineRanges = [];
	let twice: LineRanges = [];
	for (const r of byKey.values()) {
		const both = meet(seen, r);
		if (both.length > 0) twice = union(twice, both);
		seen = union(seen, r);
	}
	return twice;
}

/** The chapters that can hold rows: in the tree, with no subchapters. */
function holders(chapters: readonly ChapterState[]): Set<string> {
	const parents = new Set(
		chapters.flatMap((c) => (c.parent !== null ? [c.parent] : [])),
	);
	return new Set(chapters.map((c) => c.id).filter((id) => !parents.has(id)));
}

/**
 * Gives each claimed row to its chapter (`""`: to none), the event's
 * order irrelevant. Only the groups that are read count: a group for
 * none (`null`) or for a chapter that can hold rows. A group for a
 * chapter that can't (not in the tree, or with subchapters) is not read:
 * it gives no row, takes no row from the chapter that holds it, sets no
 * test mark and doesn't count for "named for two". A row that groups
 * that are read name for two is held by none (and loses the chapter it
 * had). The test mark: a file's part in a chapter is test code once an
 * event places rows of it there with `test`, and stays so while the
 * chapter holds a row of the file. Returns whether a group was read.
 */
function place(
	state: State,
	groups: readonly { chapter: string | null; files: readonly FileHold[] }[],
): boolean {
	const can = holders(state.chapters);
	const read = groups.filter((g) => g.chapter === null || can.has(g.chapter));
	if (read.length === 0) return false;
	const claims = claimsOf(read);
	// Files a chapter gains in this event, with their marks: added after
	// the walk, in the order the chapter's own groups list them.
	const gained = new Map<string, Map<string, boolean>>();
	for (const [path, sides] of claims.rows) {
		let held = state.rows.get(path);
		if (!held) {
			held = { old: new Map(), new: new Map() };
			state.rows.set(path, held);
		}
		// The chapters whose part of the file this event can change.
		const parts = new Set([...held.old.keys(), ...held.new.keys()]);
		for (const side of SIDES) {
			const byKey = sides[side];
			if (byKey.size === 0) continue;
			const twice = contested(byKey);
			const holding = held[side];
			const take = (rows: LineRanges) => {
				if (rows.length === 0) return;
				for (const [ch, r] of holding) {
					const left = minus(r, rows);
					if (left.length > 0) holding.set(ch, left);
					else holding.delete(ch);
				}
			};
			take(twice);
			for (const [key, r] of byKey) {
				const rows = minus(r, twice);
				if (rows.length === 0) continue;
				take(rows);
				if (key === NONE) continue;
				parts.add(key);
				const had = holding.get(key);
				holding.set(key, had ? union(had, rows) : rows);
				const marked = claims.test.get(key)?.get(path) === true;
				const files = state.files.get(key);
				if (files?.has(path)) {
					files.set(path, marked || files.get(path) === true);
				} else {
					let mine = gained.get(key);
					if (!mine) {
						mine = new Map();
						gained.set(key, mine);
					}
					mine.set(path, marked);
				}
			}
		}
		// A chapter that holds no row of the file any more loses its mark.
		for (const ch of parts) {
			const files = state.files.get(ch);
			if (files?.get(path) !== true) continue;
			if (!held.old.has(ch) && !held.new.has(ch)) files.set(path, false);
		}
	}
	for (const g of read) {
		const mine = g.chapter === null ? undefined : gained.get(g.chapter);
		if (!mine) continue;
		let files = state.files.get(g.chapter as string);
		for (const f of g.files) {
			const marked = mine.get(f.path);
			if (marked === undefined) continue;
			if (!files) {
				files = new Map();
				state.files.set(g.chapter as string, files);
			}
			files.set(f.path, marked);
			mine.delete(f.path);
		}
	}
	return true;
}

/** Takes every row a chapter holds away from it. */
function dropHolds(state: State, chapter: string): void {
	for (const sides of state.rows.values()) {
		for (const side of SIDES) sides[side].delete(chapter);
	}
	state.files.delete(chapter);
}

const textBy = (
	e: { by: "human" | "ai"; agent?: AgentIdentity; ts: number },
	patchset: number,
): TextBy => ({
	by: e.by,
	...(e.agent ? { agent: e.agent } : {}),
	patchset,
	ts: e.ts,
});

/** The tree in reading order: each top-level chapter then its subchapters, housekeeping last. */
function ordered(chapters: readonly ChapterState[]): ChapterState[] {
	const tops = chapters.filter((c) => c.parent === null);
	const out: ChapterState[] = [];
	for (const top of [
		...tops.filter((c) => !c.housekeeping),
		...tops.filter((c) => c.housekeeping),
	]) {
		out.push(top, ...chapters.filter((c) => c.parent === top.id));
	}
	return out;
}

function toRaw(state: State): RawSplit {
	const chapters = ordered(state.chapters).map((c) => ({ ...c }));
	const holds: ChapterHolds[] = [];
	for (const c of chapters) {
		const files: FileHold[] = [];
		for (const [path, test] of state.files.get(c.id) ?? []) {
			const sides = state.rows.get(path);
			const old = sides?.old.get(c.id);
			const fresh = sides?.new.get(c.id);
			if (!old?.length && !fresh?.length) continue;
			files.push({
				path,
				...(old?.length ? { old: old.map(([s, e]) => [s, e]) } : {}),
				...(fresh?.length ? { new: fresh.map(([s, e]) => [s, e]) } : {}),
				...(test ? { test: true as const } : {}),
			} as FileHold);
		}
		if (files.length > 0) holds.push({ chapter: c.id, files });
	}
	return {
		chapters,
		overview: state.overview,
		overviewBy: state.overviewBy,
		flow: state.flow.map((s) => ({ ...s })),
		flowBy: state.flowBy,
		holds,
		setBy: state.setBy,
		corrections: state.corrections,
	};
}

/** A patch set's start from its predecessor's end: the tree and texts, no holds. */
const startFrom = (prev: State): State => ({
	chapters: prev.chapters.map((c) => ({ ...c })),
	overview: prev.overview,
	overviewBy: prev.overviewBy,
	flow: prev.flow.map((s) => ({ ...s })),
	flowBy: prev.flowBy,
	setBy: prev.setBy,
	corrections: prev.corrections,
	rows: new Map(),
	files: new Map(),
});

/** The split a `chapters-set` stores; null when it has no chapters (removed). */
function fromSet(
	e: Extract<ChaptersEvent, { type: "chapters-set" }>,
	by: TextBy,
): State | null {
	if (e.chapters.length === 0) return null;
	const next: State = {
		chapters: e.chapters.map((c) => ({
			id: c.id,
			parent: c.parent ?? null,
			title: c.title,
			intro: c.intro,
			closed: c.closed === true,
			housekeeping: c.housekeeping === true,
			titleBy: by,
			introBy: by,
		})),
		overview: e.overview,
		overviewBy: by,
		flow: e.flow.map((s) => ({ ...s })),
		flowBy: by,
		setBy: by,
		corrections: 0,
		rows: new Map(),
		files: new Map(),
	};
	place(next, e.holds);
	return next;
}

/** Applies one of a patch set's own events (never its `chapters-carried`). */
function apply(
	state: State | null,
	e: ChaptersEvent,
	patchset: number,
): State | null {
	const by = e.type === "chapters-carried" ? null : textBy(e, patchset);
	if (!by) return state;
	switch (e.type) {
		case "chapters-carried":
			return state;
		case "chapters-set":
			return fromSet(e, by);
		case "chapter-text": {
			if (!state) return null;
			if (e.chapter === OVERVIEW) {
				if (e.overview !== undefined) {
					state.overview = e.overview;
					state.overviewBy = by;
				}
				if (e.flow !== undefined) {
					state.flow = e.flow.map((s) => ({ ...s }));
					state.flowBy = by;
				}
			} else {
				const c = state.chapters.find((x) => x.id === e.chapter);
				if (!c) return state;
				if (e.title !== undefined) {
					c.title = e.title;
					c.titleBy = by;
				}
				if (e.intro !== undefined) {
					c.intro = e.intro;
					c.introBy = by;
				}
			}
			break;
		}
		case "chapters-arranged": {
			if (!state) return null;
			const had = new Map(state.chapters.map((c) => [c.id, c]));
			const next: ChapterState[] = [];
			for (const entry of e.chapters) {
				const old = had.get(entry.id);
				if (!old && entry.title === undefined) return state;
				next.push({
					id: entry.id,
					parent: entry.parent ?? null,
					title: entry.title ?? old?.title ?? "",
					intro: entry.intro ?? old?.intro ?? "",
					closed: entry.closed === true,
					housekeeping: entry.housekeeping === true,
					titleBy: entry.title !== undefined || !old ? by : old.titleBy,
					introBy: entry.intro !== undefined || !old ? by : old.introBy,
				});
			}
			const kept = new Set(next.map((c) => c.id));
			for (const id of had.keys()) if (!kept.has(id)) dropHolds(state, id);
			// A chapter that has subchapters holds no rows: its rows go to none.
			for (const c of next) if (c.parent !== null) dropHolds(state, c.parent);
			state.chapters = next;
			break;
		}
		case "rows-placed":
			if (!state) return null;
			// A placement none of whose moves is read (none names null or a
			// chapter that can hold rows) changes nothing, and is no
			// correction.
			if (!place(state, e.moves)) return state;
			break;
	}
	if (state && e.by === "human") state.corrections++;
	return state;
}

/**
 * Events by `(ts, id, JSON)`, as the progress fold orders them: two
 * different events with one id sort the same in any read order.
 */
function byTsIdJson(a: Keyed, b: Keyed): number {
	return (
		a.e.ts - b.e.ts ||
		(a.e.id < b.e.id ? -1 : a.e.id > b.e.id ? 1 : 0) ||
		(a.json < b.json ? -1 : a.json > b.json ? 1 : 0)
	);
}

interface Keyed {
	e: ChaptersEvent;
	json: string;
}

/** By snapshot id. `patchsets` in any order; a patch set's predecessor is the one with the next lower number. */
export function foldChapters(
	events: readonly CrbEvent[],
	patchsets: readonly Pick<PatchsetRecord, "number" | "revision">[],
): Map<string, PatchsetChapters> {
	const revisions = new Set(patchsets.map((p) => p.revision));
	const keyed = new Map<string, Keyed[]>();
	for (const e of events) {
		if (!isChaptersEvent(e) || !revisions.has(e.patchset)) continue;
		let list = keyed.get(e.patchset);
		if (!list) {
			list = [];
			keyed.set(e.patchset, list);
		}
		list.push({ e, json: JSON.stringify(e) });
	}
	// Sorted, then the first of each id applies (a repeat, once).
	const own = new Map<string, ChaptersEvent[]>();
	for (const [revision, list] of keyed) {
		const seen = new Set<string>();
		own.set(
			revision,
			list
				.sort(byTsIdJson)
				.filter(({ e }) => !seen.has(e.id) && seen.add(e.id) !== undefined)
				.map(({ e }) => e),
		);
	}
	const out = new Map<string, PatchsetChapters>();
	let prev = null as { state: State | null; revision: string } | null;
	for (const ps of [...patchsets].sort((a, b) => a.number - b.number)) {
		const mine = own.get(ps.revision) ?? [];
		let state: State | null = prev?.state ? startFrom(prev.state) : null;
		// Only the first carry, only from the predecessor, only onto a split;
		// wherever it sorts, it applies before the patch set's other events.
		const carry = mine.find((e) => e.type === "chapters-carried");
		let carried = false;
		if (
			carry?.type === "chapters-carried" &&
			state &&
			prev &&
			carry.from === prev.revision
		) {
			place(state, carry.holds);
			carried = true;
		}
		for (const e of mine) state = apply(state, e, ps.number);
		out.set(ps.revision, {
			split: state ? toRaw(state) : null,
			own: mine.length,
			carried,
		});
		prev = { state, revision: ps.revision };
	}
	return out;
}

export interface SplitRead {
	chapters: ChapterState[];
	overview: string;
	overviewBy: TextBy;
	flow: FlowStep[];
	flowBy: TextBy;
	setBy: TextBy;
	corrections: number;
	/** By chapter id: only chapters that can hold rows, only changed rows. */
	holds: Map<string, FileHold[]>;
	/** The changed rows no chapter holds, one entry per file, in the diff's file order. */
	unplaced: FileHold[];
	/** Lines (lineCount) placed, and of the whole diff. */
	placed: number;
	total: number;
}

/**
 * A split checked against a diff's changed rows: a hold is cut to them (a
 * path the diff lacks is dropped), a chapter that has subchapters or isn't
 * in the tree holds none (its hold is not read: it takes no row from
 * another chapter's), a row two chapters claim is held by neither, and
 * every other row is Unplaced. Held and unplaced rows together are every
 * row of the diff, each once.
 */
export function readSplit(raw: RawSplit, rows: DiffRows): SplitRead {
	// A chapter id listed twice reads once: the first.
	const ids = new Set<string>();
	const tree = raw.chapters.filter((c) => !ids.has(c.id) && ids.add(c.id));
	const parents = new Set(
		tree.flatMap((c) => (c.parent !== null ? [c.parent] : [])),
	);
	const canHold = (id: string) => ids.has(id) && !parents.has(id);
	// path → side → chapter → rows, cut to the diff.
	const claims = new Map<string, Record<Side, Map<string, LineRanges>>>();
	/** chapter → its files in order of first hold → the rows of its holds with `test`. */
	const order = new Map<string, Map<string, Record<Side, LineRanges>>>();
	for (const h of raw.holds) {
		if (!canHold(h.chapter)) continue;
		for (const f of h.files) {
			const file = rows.get(f.path);
			if (!file) continue;
			let sides = claims.get(f.path);
			if (!sides) {
				sides = { old: new Map(), new: new Map() };
				claims.set(f.path, sides);
			}
			const cuts: Record<Side, LineRanges> = { old: [], new: [] };
			for (const side of SIDES) {
				const cut = meet(normalize(f[side] ?? []), file[side]);
				if (cut.length === 0) continue;
				cuts[side] = cut;
				const had = sides[side].get(h.chapter);
				sides[side].set(h.chapter, had ? union(had, cut) : cut);
			}
			if (cuts.old.length === 0 && cuts.new.length === 0) continue;
			let files = order.get(h.chapter);
			if (!files) {
				files = new Map();
				order.set(h.chapter, files);
			}
			const marked = files.get(f.path) ?? { old: [], new: [] };
			if (f.test === true) {
				for (const side of SIDES)
					marked[side] = union(marked[side], cuts[side]);
			}
			files.set(f.path, marked);
		}
	}
	// A row two chapters claim is held by neither.
	const heldAll = new Map<string, Record<Side, LineRanges>>();
	for (const [path, sides] of claims) {
		const all: Record<Side, LineRanges> = { old: [], new: [] };
		for (const side of SIDES) {
			const twice = contested(sides[side]);
			for (const [ch, r] of sides[side]) {
				const left = minus(r, twice);
				if (left.length > 0) {
					sides[side].set(ch, left);
					all[side] = union(all[side], left);
				} else sides[side].delete(ch);
			}
		}
		heldAll.set(path, all);
	}
	const holds = new Map<string, FileHold[]>();
	let placed = 0;
	for (const c of tree) {
		if (!canHold(c.id)) continue;
		const files: FileHold[] = [];
		for (const [path, marked] of order.get(c.id) ?? []) {
			const sides = claims.get(path);
			const old = sides?.old.get(c.id);
			const fresh = sides?.new.get(c.id);
			if (!old && !fresh) continue;
			// Test code only through a hold with `test` that gives the
			// chapter a row it keeps, as in the fold.
			const test =
				meet(marked.old, old ?? []).length > 0 ||
				meet(marked.new, fresh ?? []).length > 0;
			const hold: FileHold = {
				path,
				...(old ? { old } : {}),
				...(fresh ? { new: fresh } : {}),
				...(test ? { test: true as const } : {}),
			};
			placed += lineCount(hold);
			files.push(hold);
		}
		holds.set(c.id, files);
	}
	const unplaced: FileHold[] = [];
	let total = 0;
	for (const [path, file] of rows) {
		total += lineCount(file);
		const held = heldAll.get(path);
		const old = minus(file.old, held?.old ?? []);
		const fresh = minus(file.new, held?.new ?? []);
		if (old.length === 0 && fresh.length === 0) continue;
		unplaced.push({
			path,
			...(old.length > 0 ? { old } : {}),
			...(fresh.length > 0 ? { new: fresh } : {}),
		});
	}
	return {
		chapters: tree.map((c) => ({ ...c })),
		overview: raw.overview,
		overviewBy: raw.overviewBy,
		flow: raw.flow.map((s) =>
			s.chapter !== undefined && !ids.has(s.chapter)
				? { step: s.step }
				: { ...s },
		),
		flowBy: raw.flowBy,
		setBy: raw.setBy,
		corrections: raw.corrections,
		holds,
		unplaced,
		placed,
		total,
	};
}
