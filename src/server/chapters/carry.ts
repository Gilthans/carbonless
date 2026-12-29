/**
 * A split carried through a push (CAR-34, spec "Storage", "Carry"): the
 * rule that was measured, and nothing wider. A kept row (one the line maps
 * carry onto a changed row of the new patch set) keeps its chapter; a row
 * that isn't kept takes a chapter only between two kept rows of that
 * chapter, never a chapter in the closed view; every other row is held by
 * none, so it shows in Unplaced. Rows only, never a mark (principle 2).
 */
import type { DiffRows, FileRows, Side } from "../../shared/chapterRows.js";
import {
	CHAPTER_LIMITS,
	type ChapterHolds,
	type FileHold,
} from "../../shared/chapters.js";
import type { LayoutMap } from "../../shared/layout.js";
import { type LineRanges, normalize } from "../../shared/lineRanges.js";
import {
	createLineMapper,
	IDENTITY,
	type LineMapper,
} from "../../shared/tracer/lineMapper.js";
import { MAX_EVENT_BYTES } from "../review/events.js";
import { packHold } from "./entries.js";

const SIDES: readonly Side[] = ["old", "new"];

/** A side's held ranges with their chapter, sorted by start, for lookups. */
type Owners = { s: number; e: number; chapter: string }[];

function ownerAt(owners: Owners | undefined, line: number): string | null {
	if (!owners) return null;
	let lo = 0;
	let hi = owners.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const o = owners[mid] as Owners[number];
		if (line < o.s) hi = mid - 1;
		else if (line >= o.e) lo = mid + 1;
		else return o.chapter;
	}
	return null;
}

const rowKey = (side: Side, line: number) => `${side}:${line}`;

/** The file-level row's key: kept with its chapter, never a neighbour for Between. */
const FILE_ROW = rowKey("old", 0);

/** Whether `line` is in sorted, disjoint half-open `ranges`: a binary search. */
function inRanges(ranges: LineRanges, line: number): boolean {
	let lo = 0;
	let hi = ranges.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const [s, e] = ranges[mid] as [number, number];
		if (line < s) hi = mid - 1;
		else if (line >= e) lo = mid + 1;
		else return true;
	}
	return false;
}

/** The chapters in the closed view: a chapter's own flag, or its parent's. */
export function closedChapters(
	chapters: readonly { id: string; parent: string | null; closed: boolean }[],
): Set<string> {
	const own = new Set(chapters.filter((c) => c.closed).map((c) => c.id));
	return new Set(
		chapters
			.filter((c) => own.has(c.id) || (c.parent !== null && own.has(c.parent)))
			.map((c) => c.id),
	);
}

/**
 * A split's holds carried into the next patch set (spec "Carry"). `holds`:
 * the earlier patch set's, as readSplit gave them (each row in at most one
 * chapter). `closed`: the chapters in the closed view (a chapter's own
 * flag, or its parent's). `maps`: by the target's path, null with no
 * interdiff. Returns the target's holds, chapters in `holds`' order,
 * files in the order the earlier chapter had them, a file new to a
 * chapter last. A side may have more than MAX_RANGES ranges: fitCarry
 * packs them. `from` and `to` are rows as diffRows gives them (each side's
 * ranges sorted and merged): the lookups are binary searches over them.
 */
export function carryHolds(input: {
	holds: ReadonlyMap<string, readonly FileHold[]>;
	closed: ReadonlySet<string>;
	maps: Readonly<Record<string, LayoutMap>> | null;
	from: DiffRows;
	to: DiffRows;
}): ChapterHolds[] {
	const { holds, closed, maps, from, to } = input;
	if (!maps) return [];
	// Source path → side → its held rows by chapter; the test marks.
	const owners = new Map<string, Record<Side, Owners>>();
	const tests = new Set<string>();
	/** Chapter → its source paths in order. */
	const sourceOrder = new Map<string, string[]>();
	for (const [chapter, files] of holds) {
		const order: string[] = [];
		const seen = new Set<string>();
		for (const f of files) {
			if (!seen.has(f.path)) {
				seen.add(f.path);
				order.push(f.path);
			}
			if (f.test) tests.add(`${chapter}\0${f.path}`);
			let sides = owners.get(f.path);
			if (!sides) {
				sides = { old: [], new: [] };
				owners.set(f.path, sides);
			}
			for (const side of SIDES) {
				for (const [s, e] of f[side] ?? []) sides[side].push({ s, e, chapter });
			}
		}
		sourceOrder.set(chapter, order);
	}
	for (const sides of owners.values()) {
		for (const side of SIDES) sides[side].sort((a, b) => a.s - b.s);
	}
	/** Chapter → target path → its carried lines per side. */
	const out = new Map<string, Map<string, Record<Side, number[]>>>();
	const give = (chapter: string, path: string, side: Side, line: number) => {
		let files = out.get(chapter);
		if (!files) {
			files = new Map();
			out.set(chapter, files);
		}
		let lines = files.get(path);
		if (!lines) {
			lines = { old: [], new: [] };
			files.set(path, lines);
		}
		lines[side].push(line);
	};
	/** Target path → the source path it maps from. */
	const fromOf = new Map<string, string>();
	for (const [path, file] of to) {
		const map = maps[path];
		const source = map ? from.get(map.fromPath) : undefined;
		if (!map || !source) continue;
		fromOf.set(path, map.fromPath);
		const kept = keptRows(map, source, file, owners.get(map.fromPath));
		if (kept.size === 0) continue;
		between(file, kept, closed, (side, line, chapter) =>
			give(chapter, path, side, line),
		);
	}
	const result: ChapterHolds[] = [];
	for (const chapter of holds.keys()) {
		const files = out.get(chapter);
		if (!files) continue;
		const order = sourceOrder.get(chapter) ?? [];
		const index = new Map(order.map((p, i) => [p, i]));
		const rank = (path: string) =>
			index.get(fromOf.get(path) ?? "") ?? order.length;
		const paths = [...files.keys()]
			.map((p, i) => ({ p, i }))
			.sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i)
			.map(({ p }) => p);
		const list: FileHold[] = [];
		for (const path of paths) {
			const lines = files.get(path) as Record<Side, number[]>;
			const hold: FileHold = { path };
			for (const side of SIDES) {
				if (lines[side].length > 0) hold[side] = ranges(lines[side]);
			}
			if (tests.has(`${chapter}\0${fromOf.get(path) ?? ""}`)) hold.test = true;
			list.push(hold);
		}
		result.push({ chapter, files: list });
	}
	return result;
}

/** Lines as half-open ranges, normalized. */
const ranges = (lines: readonly number[]): LineRanges =>
	normalize([...lines].sort((a, b) => a - b).map((l) => [l, l + 1]));

/**
 * The target file's kept rows → the chapter its source row had (null:
 * none). A new-side line maps through `head`, an old-side one through
 * `base` (null: the same number; "none": no old-side row is kept). The
 * file-level row (old-side line 0) is kept when both files have one.
 */
function keptRows(
	map: LayoutMap,
	source: FileRows,
	target: FileRows,
	owners: Record<Side, Owners> | undefined,
): Map<string, string | null> {
	const head = map.head === null ? IDENTITY : createLineMapper(map.head);
	const base: LineMapper | null =
		map.base === "none"
			? null
			: map.base === null
				? IDENTITY
				: createLineMapper(map.base);
	const kept = new Map<string, string | null>();
	if (inRanges(source.old, 0) && inRanges(target.old, 0)) {
		kept.set(FILE_ROW, ownerAt(owners?.old, 0));
	}
	for (const side of SIDES) {
		const mapper = side === "new" ? head : base;
		if (!mapper) continue;
		for (const [s, e] of source[side]) {
			for (let line = Math.max(s, 1); line < e; line++) {
				const image = mapper.oldToNew(line);
				if (image === null || image < 1 || !inRanges(target[side], image)) {
					continue;
				}
				kept.set(rowKey(side, image), ownerAt(owners?.[side], line));
			}
		}
	}
	return kept;
}

/**
 * Gives each kept row its chapter, and each other row a chapter only when
 * the nearest kept lines before and after it, in the file's diff order, are
 * both held by that chapter and it is not in the closed view. The
 * file-level row keeps its chapter but is no neighbour: only a line the
 * maps carry is one.
 */
function between(
	file: FileRows,
	kept: ReadonlyMap<string, string | null>,
	closed: ReadonlySet<string>,
	give: (side: Side, line: number, chapter: string) => void,
): void {
	const order = file.order;
	/** For each row: the chapter of the nearest kept row after it (undefined: none kept after). */
	const after: (string | null | undefined)[] = new Array(order.length);
	let next: string | null | undefined;
	for (let i = order.length - 1; i >= 0; i--) {
		after[i] = next;
		const row = order[i] as { side: Side; line: number };
		const key = rowKey(row.side, row.line);
		const k = kept.get(key);
		if (k !== undefined && key !== FILE_ROW) next = k;
	}
	let prev: string | null | undefined;
	for (let i = 0; i < order.length; i++) {
		const row = order[i] as { side: Side; line: number };
		const key = rowKey(row.side, row.line);
		const k = kept.get(key);
		if (k !== undefined) {
			if (k !== null) give(row.side, row.line, k);
			if (key !== FILE_ROW) prev = k;
			continue;
		}
		const n = after[i];
		if (typeof prev === "string" && prev === n && !closed.has(prev)) {
			give(row.side, row.line, prev);
		}
	}
}

/** The room a carry's holds may take in one event: the cap less the envelope. */
const CARRY_BYTES = MAX_EVENT_BYTES - 64 * 1024;

/**
 * A carry cut to what one event holds (spec "Carry"; plan Task 5): each
 * file packed (packHold: a side over MAX_RANGES ranges becomes several
 * holds of the path), then chapter by chapter in order and file by file,
 * each taken when the event stays within CHAPTER_LIMITS.ranges ranges and
 * its byte cap with it: one that doesn't fit is left out (it reads as
 * Unplaced), and the files after it that fit are still taken. The computed carry
 * and the stored one both go through here, so they are always equal.
 */
export function fitCarry(
	holds: readonly ChapterHolds[],
	limits: { ranges: number; bytes: number } = {
		ranges: CHAPTER_LIMITS.ranges,
		bytes: CARRY_BYTES,
	},
): ChapterHolds[] {
	const out: ChapterHolds[] = [];
	let ranges = 0;
	let bytes = 0;
	for (const c of holds) {
		const files: FileHold[] = [];
		const overhead =
			Buffer.byteLength(JSON.stringify({ chapter: c.chapter, files: [] })) + 1;
		for (const f of c.files) {
			const packed = packHold(
				f.path,
				{ old: f.old ?? [], new: f.new ?? [] },
				f.test === true,
			);
			const r = packed.reduce(
				(m, h) => m + (h.old?.length ?? 0) + (h.new?.length ?? 0),
				0,
			);
			const b = packed.reduce(
				(m, h) => m + Buffer.byteLength(JSON.stringify(h)) + 1,
				files.length === 0 ? overhead : 0,
			);
			// A file that doesn't fit what is left is skipped; later ones may.
			if (ranges + r > limits.ranges || bytes + b > limits.bytes) continue;
			ranges += r;
			bytes += b;
			files.push(...packed);
		}
		if (files.length > 0) out.push({ chapter: c.chapter, files });
	}
	return out;
}
