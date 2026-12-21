/**
 * "Move to chapter" (CAR-539, plan call 2): the rows of one file a page
 * holds, as the entry the place route takes, and the moves that put each
 * row back where it was (Undo). On a chapter's page, the file's rows that
 * page holds (its subchapters' too); on Unplaced, the file's unplaced
 * rows; on All, every row of the file. The since view moves the same rows
 * (the viewed patch set's, by the page shown).
 *
 * Rows are half-open; an entry's ranges include both ends, as the tools'
 * do (`diff`'s numbers). A file-level change is old-side row 0, which a
 * range can't name: only `whole` (every row of the file) or `rest` (the
 * file's unplaced rows, on Unplaced's page) carry it. A cut file's
 * file-level row on a chapter's page stays where it is.
 */
import { diffRows } from "../../shared/chapterRows";
import type { FileEntry, PlaceBody } from "../../shared/chapters";
import type { FileView } from "../../shared/types";
import { type SplitModel, UNPLACED } from "./model";

type Ranges = [number, number][];

interface Rows {
	old: Ranges;
	new: Ranges;
}

export interface Move {
	/** The entry for the rows the page holds of the file (one, or none). */
	files: FileEntry[];
	/** Each row back in the chapter it was in, grouped by chapter (`null`: Unplaced). */
	undo: PlaceBody["moves"];
	/** The chapters the rows are in now (ids, UNPLACED). */
	from: string[];
}

/** Adds row `line` to `ranges` (rows come in order). */
function add(ranges: Ranges, line: number) {
	const last = ranges.at(-1);
	if (last && last[1] === line) last[1] = line + 1;
	else ranges.push([line, line + 1]);
}

const count = (r: Ranges) => r.reduce((n, [s, e]) => n + e - s, 0);

/** Half-open rows as an entry's inclusive ranges, row 0 (the file-level change) left out. */
const inclusive = (r: Ranges): [number, number][] =>
	r.flatMap(([s, e]): [number, number][] => {
		const from = Math.max(s, 1);
		return from < e ? [[from, e - 1]] : [];
	});

/**
 * `rows` of `file` as one entry: `whole` when they are every row of the
 * file; `rest` when `rest` says they are the file's unplaced rows; else
 * the ranges (none when only the file-level row is left).
 */
function entryOf(
	path: string,
	rows: Rows,
	total: number,
	opts: { rest?: boolean; test?: boolean },
): FileEntry | null {
	const test = opts.test ? { test: true } : {};
	if (count(rows.old) + count(rows.new) === total) {
		return { path, whole: true, ...test };
	}
	if (opts.rest) return { path, rest: true, ...test };
	const old = inclusive(rows.old);
	const fresh = inclusive(rows.new);
	if (old.length + fresh.length === 0) return null;
	return {
		path,
		...(old.length > 0 ? { old } : {}),
		...(fresh.length > 0 ? { new: fresh } : {}),
		...test,
	};
}

/**
 * Whether the page holds rows of the file, without reading its rows: a
 * part on that page (any on All). The chapters those rows are in.
 */
export function partsOnPage(
	model: SplitModel,
	index: number,
	page: string | null,
): string[] {
	return model
		.partsOf(index)
		.filter((p) => page === null || pageOf(model, p.chapter) === page)
		.map((p) => p.chapter);
}

const pageOf = (model: SplitModel, chapter: string) =>
	chapter === UNPLACED ? UNPLACED : model.pageOf(chapter);

/** The move of the rows `page` holds of `file` (null: All); null when it holds none it can name. */
export function moveOf(
	model: SplitModel,
	file: FileView,
	page: string | null,
): Move | null {
	const all = diffRows([file]).get(file.path);
	if (!all) return null;
	const total = count(all.old) + count(all.new);
	const taken: Rows = { old: [], new: [] };
	const byChapter = new Map<string, Rows>();
	for (const side of ["old", "new"] as const) {
		for (const [s, e] of all[side]) {
			for (let line = s; line < e; line++) {
				const chapter = model.chapterOf(file.index, side, line);
				if (chapter === undefined) continue;
				if (page !== null && pageOf(model, chapter) !== page) continue;
				add(taken[side], line);
				let mine = byChapter.get(chapter);
				if (!mine) {
					mine = { old: [], new: [] };
					byChapter.set(chapter, mine);
				}
				add(mine[side], line);
			}
		}
	}
	if (byChapter.size === 0) return null;
	const parts = model.partsOf(file.index);
	const testOf = (chapter: string) =>
		parts.find((p) => p.chapter === chapter)?.test === true;
	const from = parts
		.map((p) => p.chapter)
		.filter((chapter) => byChapter.has(chapter));
	const entry = entryOf(file.path, taken, total, {
		rest: page === UNPLACED,
		test: from.every(testOf),
	});
	if (!entry) return null;
	const undo: PlaceBody["moves"] = [];
	for (const chapter of from) {
		const back = entryOf(file.path, byChapter.get(chapter) as Rows, total, {
			test: testOf(chapter),
		});
		if (back) {
			undo.push({
				chapter: chapter === UNPLACED ? null : chapter,
				files: [back],
			});
		}
	}
	return { files: [entry], undo, from };
}

/**
 * What a page's "Move to chapter" control moves of the file, or null when
 * there's no control: the head the split was read on is unknown (a write
 * would be refused), or the page holds none of the file's rows a move can
 * name (a cut file's file-level row alone, which only `whole` or `rest`
 * carry). A control is never shown that a pick can't act on.
 */
export function controlMove(
	model: SplitModel,
	file: FileView,
	page: string | null,
	head: string | undefined,
): Move | null {
	if (!head) return null;
	// Cheap first: no part on the page, no rows to read.
	if (partsOnPage(model, file.index, page).length === 0) return null;
	return moveOf(model, file, page);
}
