/**
 * The chapters tools' file entries as rows of a diff (CAR-34, spec "The
 * agent (MCP)"): `{path, whole}`, `{path, rest}`, or `{path, old, new,
 * fileChange}` with inclusive line ranges as `diff` shows them and
 * `fileChange` naming the file-level row (a rename, mode or binary change:
 * old-side row 0). crb stores rows, never the entries: a range takes only
 * the changed lines inside it.
 */

import {
	type DiffRows,
	type FileRows,
	lineCount,
	meet,
	minus,
	touches,
} from "../../shared/chapterRows.js";
import type { FileEntry, FileHold } from "../../shared/chapters.js";
import {
	type LineRanges,
	MAX_RANGES,
	normalize,
	union,
} from "../../shared/lineRanges.js";

export type { FileEntry };

/**
 * Rows two asks of one call take, for one pair of chapters and one file:
 * held by neither. A list to read, at most TWICE_LISTED items; `contested`
 * is the measure.
 */
export interface Twice {
	path: string;
	old?: [number, number][];
	new?: [number, number][];
	fileChange?: true;
	/** `null`: a move to no chapter (place_lines). */
	chapters: [string | null, string | null];
}

export interface Unmatched {
	chapter: string | null;
	entry: FileEntry;
	why: "bad-entry" | "not-in-diff" | "no-changed-line";
}

/** How many rows two asks take, exactly: `lines` as progress counts them, `files` with any such row. */
export interface Contested {
	lines: number;
	files: number;
}

export interface Resolved {
	holds: { chapter: string | null; files: FileHold[] }[];
	twice: Twice[];
	contested: Contested;
	unmatched: Unmatched[];
}

/** The most `twice` items a call answers. */
export const TWICE_LISTED = 100;

interface Sides {
	old: LineRanges;
	new: LineRanges;
}

const FILE_LEVEL: LineRanges = [[0, 1]];
const SIDES = ["old", "new"] as const;

const isLine = (n: unknown): n is number =>
	typeof n === "number" &&
	Number.isSafeInteger(n) &&
	Number.isSafeInteger(n + 1);

/** An entry's inclusive pairs as half-open ranges, or null when one is bad (`a < 1`, `b < a`). */
function pairs(value: unknown): LineRanges | null {
	if (!Array.isArray(value)) return null;
	const out: [number, number][] = [];
	for (const p of value) {
		if (!Array.isArray(p) || p.length !== 2) return null;
		const [a, b] = p as unknown[];
		if (!isLine(a) || !isLine(b) || a < 1 || b < a) return null;
		out.push([a, b + 1]);
	}
	return normalize(out);
}

type Form =
	| { kind: "whole" }
	| { kind: "rest" }
	| { kind: "ranges"; old: LineRanges; new: LineRanges };

/** Old-side row 0 (the file-level row) added to an entry's old ranges. */
const withFileLevel = (old: LineRanges): LineRanges => union(FILE_LEVEL, old);

/** The entry's one form, or null for a bad entry. Untrusted input. */
function formOf(entry: FileEntry): Form | null {
	const e = entry as unknown as Record<string, unknown>;
	if (typeof e !== "object" || e === null) return null;
	if (typeof e.path !== "string" || e.path === "") return null;
	for (const flag of ["whole", "rest", "test", "fileChange"]) {
		if (e[flag] !== undefined && typeof e[flag] !== "boolean") return null;
	}
	const fileChange = e.fileChange === true;
	const ranged = e.old !== undefined || e.new !== undefined || fileChange;
	const forms = [e.whole === true, e.rest === true, ranged].filter(Boolean);
	if (forms.length !== 1) return null;
	if (e.whole === true) return { kind: "whole" };
	if (e.rest === true) return { kind: "rest" };
	const old = e.old === undefined ? [] : pairs(e.old);
	const fresh = e.new === undefined ? [] : pairs(e.new);
	if (!old || !fresh) return null;
	if (old.length + fresh.length === 0 && !fileChange) return null;
	return {
		kind: "ranges",
		old: fileChange ? withFileLevel(old) : old,
		new: fresh,
	};
}

/** A chapter's part of a file in one call: its rows, test flag and the index of its first entry that takes a row. */
interface Group {
	rows: Sides;
	test: boolean;
	at: number;
}

const isEmpty = (s: Sides) => s.old.length === 0 && s.new.length === 0;

/** Half-open rows as a tool shows them: inclusive, line 0 left out. */
const inclusive = (r: LineRanges): [number, number][] =>
	r.map(([s, e]) => [s, e - 1]);

/**
 * Each ask's entries as rows of the diff. `held`: rows chapters hold already
 * (place_lines): `rest` leaves them. Without it (set_chapters) `rest` takes
 * the file's rows no other entry of the call takes.
 */
export function resolveEntries(
	asks: readonly { chapter: string | null; files: readonly FileEntry[] }[],
	rows: DiffRows,
	held?: ReadonlyMap<string, { old: LineRanges; new: LineRanges }>,
): Resolved {
	const unmatched: Unmatched[] = [];
	// Each file's sides, normalized once per call for the files named (as
	// diffRows gives them already, then one pass).
	const sidesOf = new Map<string, Sides>();
	const sides = (path: string, file: FileRows): Sides => {
		let had = sidesOf.get(path);
		if (!had) {
			had = { old: normalize(file.old), new: normalize(file.new) };
			sidesOf.set(path, had);
		}
		return had;
	};
	// What each chapter names of each file, gathered (one group per
	// chapter, in the order of first ask; a file at its first matched
	// entry, `at` its index in the call): met with the file once, never
	// entry by entry.
	const gathered = new Map<
		string | null,
		Map<
			string,
			{
				whole: boolean;
				old: [number, number][];
				new: [number, number][];
				test: boolean;
				at: number;
			}
		>
	>();
	const rests: { chapter: string | null; entry: FileEntry; at: number }[] = [];
	let at = -1;
	for (const ask of asks) {
		let files = gathered.get(ask.chapter);
		if (!files) {
			files = new Map();
			gathered.set(ask.chapter, files);
		}
		for (const entry of ask.files) {
			at++;
			const form = formOf(entry);
			if (!form) {
				unmatched.push({ chapter: ask.chapter, entry, why: "bad-entry" });
				continue;
			}
			const file = rows.get(entry.path);
			if (!file) {
				unmatched.push({ chapter: ask.chapter, entry, why: "not-in-diff" });
				continue;
			}
			const s = sides(entry.path, file);
			if (form.kind === "rest") {
				rests.push({ chapter: ask.chapter, entry, at });
				continue;
			}
			const hit =
				form.kind === "whole"
					? s.old.length + s.new.length > 0
					: touches(form.old, s.old) || touches(form.new, s.new);
			if (!hit) {
				unmatched.push({ chapter: ask.chapter, entry, why: "no-changed-line" });
				continue;
			}
			let g = files.get(entry.path);
			if (!g) {
				g = { whole: false, old: [], new: [], test: false, at };
				files.set(entry.path, g);
			}
			g.test ||= entry.test === true;
			if (form.kind === "whole") g.whole = true;
			else if (!g.whole) {
				for (const side of SIDES) {
					for (const r of form[side]) g[side].push([r[0], r[1]]);
				}
			}
		}
	}
	const groups = new Map<string | null, Map<string, Group>>();
	for (const [chapter, files] of gathered) {
		const out = new Map<string, Group>();
		for (const [path, g] of files) {
			const s = sidesOf.get(path) as Sides;
			out.set(path, {
				rows: g.whole
					? s
					: {
							old: meet(normalize(g.old), s.old),
							new: meet(normalize(g.new), s.new),
						},
				test: g.test,
				at: g.at,
			});
		}
		groups.set(chapter, out);
	}
	// `rest`: after every other entry, what none of them takes (nor a
	// chapter holds): once per file a rest names, whatever its rests.
	const restPaths = new Set(rests.map((r) => r.entry.path));
	const takenLists = new Map<
		string,
		{ old: [number, number][]; new: [number, number][] }
	>();
	for (const files of groups.values()) {
		for (const [path, f] of files) {
			if (!restPaths.has(path)) continue;
			const had = takenLists.get(path) ?? { old: [], new: [] };
			takenLists.set(path, had);
			for (const side of SIDES) {
				for (const r of f.rows[side]) had[side].push([r[0], r[1]]);
			}
		}
	}
	const restOf = new Map<string, Sides>();
	for (const path of restPaths) {
		const s = sidesOf.get(path) as Sides;
		const taken = takenLists.get(path);
		const own = held?.get(path);
		restOf.set(path, {
			old: minus(
				minus(s.old, normalize(taken?.old ?? [])),
				normalize(own?.old ?? []),
			),
			new: minus(
				minus(s.new, normalize(taken?.new ?? [])),
				normalize(own?.new ?? []),
			),
		});
	}
	// Each chapter and file a rest adds to: its rows joined once.
	const restAdds = new Map<string | null, Set<string>>();
	for (const { chapter, entry, at } of rests) {
		const rest = restOf.get(entry.path) as Sides;
		if (isEmpty(rest)) {
			unmatched.push({ chapter, entry, why: "no-changed-line" });
			continue;
		}
		const files = groups.get(chapter) as Map<string, Group>;
		const had = files.get(entry.path);
		const test = entry.test === true;
		if (!had) files.set(entry.path, { rows: { old: [], new: [] }, test, at });
		else {
			had.test ||= test;
			had.at = Math.min(had.at, at);
		}
		const adds = restAdds.get(chapter) ?? new Set<string>();
		adds.add(entry.path);
		restAdds.set(chapter, adds);
	}
	for (const [chapter, paths] of restAdds) {
		const files = groups.get(chapter) as Map<string, Group>;
		for (const path of paths) {
			const f = files.get(path) as Group;
			const rest = restOf.get(path) as Sides;
			f.rows = {
				old: union(f.rows.old, rest.old),
				new: union(f.rows.new, rest.new),
			};
		}
		// A file a rest names keeps the place of its first entry that takes
		// a row: the chapter's files in that order.
		groups.set(chapter, new Map([...files].sort((x, y) => x[1].at - y[1].at)));
	}
	// Rows two chapters take, file by file in the diff's order: held by
	// neither. One sweep per file over the asks that take it; pairs are
	// listed only while the list has room, and only pairs that share rows.
	const keys = [...groups.keys()];
	const byPath = new Map<string, { k: number; rows: Sides }[]>();
	for (const [k, chapter] of keys.entries()) {
		for (const [path, f] of groups.get(chapter) ?? []) {
			const list = byPath.get(path) ?? [];
			list.push({ k, rows: f.rows });
			byPath.set(path, list);
		}
	}
	const twice: Twice[] = [];
	const contested = new Map<string, Sides>();
	const counted: Contested = { lines: 0, files: 0 };
	for (const path of rows.keys()) {
		const takers = byPath.get(path);
		if (!takers || takers.length < 2) continue;
		const room = TWICE_LISTED - twice.length;
		const pairs = new Set<number>();
		const lost: Sides = { old: [], new: [] };
		for (const side of SIDES) {
			lost[side] = sweep(
				takers.map((t) => ({ k: t.k, ranges: t.rows[side] })),
				room,
				keys.length,
				pairs,
			);
		}
		if (isEmpty(lost)) continue;
		contested.set(path, lost);
		counted.files++;
		counted.lines += lineCount(lost);
		if (room <= 0) continue;
		const rowsOf = new Map(takers.map((t) => [t.k, t.rows]));
		for (const key of [...pairs].sort((x, y) => x - y).slice(0, room)) {
			const i = Math.floor(key / keys.length);
			const j = key % keys.length;
			const a = rowsOf.get(i) as Sides;
			const b = rowsOf.get(j) as Sides;
			const both: Sides = { old: meet(a.old, b.old), new: meet(a.new, b.new) };
			const old = minus(both.old, FILE_LEVEL);
			twice.push({
				path,
				...(old.length > 0 ? { old: inclusive(old) } : {}),
				...(both.new.length > 0 ? { new: inclusive(both.new) } : {}),
				...(meet(both.old, FILE_LEVEL).length > 0
					? { fileChange: true as const }
					: {}),
				chapters: [keys[i] ?? null, keys[j] ?? null],
			});
		}
	}
	const holds: Resolved["holds"] = [];
	for (const [chapter, files] of groups) {
		const out: FileHold[] = [];
		for (const [path, f] of files) {
			const lost = contested.get(path);
			const rows: Sides = lost
				? { old: minus(f.rows.old, lost.old), new: minus(f.rows.new, lost.new) }
				: f.rows;
			out.push(...packHold(path, rows, f.test));
		}
		if (out.length > 0) holds.push({ chapter, files: out });
	}
	return { holds, twice, contested: counted, unmatched };
}

/**
 * One side of one file: the rows more than one taker takes (each taker's
 * ranges normalized), in one sweep over their ends. While `room` > 0, the
 * pairs of takers that share such rows go into `pairs` (as `i * n + j`,
 * `i < j`), each segment's first `room` pairs in order only: the first
 * `room` of all of them are among those.
 */
function sweep(
	takers: readonly { k: number; ranges: LineRanges }[],
	room: number,
	n: number,
	pairs: Set<number>,
): LineRanges {
	const ends: [number, number, number][] = [];
	for (const t of takers) {
		for (const [s, e] of t.ranges) ends.push([s, 1, t.k], [e, -1, t.k]);
	}
	// By line; at one line, an end before a start (ranges are half-open).
	ends.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
	const out: [number, number][] = [];
	const active = new Set<number>();
	for (let i = 0; i < ends.length; ) {
		const at = (ends[i] as [number, number, number])[0];
		while (i < ends.length && (ends[i] as [number, number, number])[0] === at) {
			const [, d, k] = ends[i] as [number, number, number];
			if (d === 1) active.add(k);
			else active.delete(k);
			i++;
		}
		if (active.size < 2 || i >= ends.length) continue;
		const next = (ends[i] as [number, number, number])[0];
		const last = out.at(-1);
		if (last && last[1] === at) last[1] = next;
		else out.push([at, next]);
		if (room <= 0) continue;
		const ks = [...active].sort((x, y) => x - y);
		let listed = 0;
		for (let a = 0; a < ks.length && listed < room; a++) {
			for (let b = a + 1; b < ks.length && listed < room; b++) {
				pairs.add((ks[a] as number) * n + (ks[b] as number));
				listed++;
			}
		}
	}
	return out;
}

/** A file's rows as a tool shows them: inclusive ranges (old-side line 0 left out), fileChange when line 0 is among them, whole when they are every row of the file. */
export interface FileLines {
	path: string;
	whole?: true;
	old?: [number, number][];
	new?: [number, number][];
	fileChange?: true;
	test?: true;
	lines: number;
}

export function fileLines(
	path: string,
	rows: { old: LineRanges; new: LineRanges },
	all: FileRows,
	test?: boolean,
): FileLines {
	const lines = lineCount(rows);
	const flag = test ? { test: true as const } : {};
	const whole =
		(all.old.length > 0 || all.new.length > 0) &&
		minus(all.old, rows.old).length === 0 &&
		minus(all.new, rows.new).length === 0;
	if (whole) return { path, whole: true, ...flag, lines };
	const old = minus(rows.old, FILE_LEVEL);
	const fileChange = meet(rows.old, FILE_LEVEL).length > 0;
	return {
		path,
		...(old.length > 0 ? { old: inclusive(old) } : {}),
		...(rows.new.length > 0 ? { new: inclusive(rows.new) } : {}),
		...(fileChange ? { fileChange: true as const } : {}),
		...flag,
		lines,
	};
}

/** One file's rows as holds: a side over MAX_RANGES ranges is spread over several holds of the same path. */
export function packHold(
	path: string,
	rows: { old: LineRanges; new: LineRanges },
	test: boolean,
): FileHold[] {
	const count = Math.max(
		Math.ceil(rows.old.length / MAX_RANGES),
		Math.ceil(rows.new.length / MAX_RANGES),
	);
	const out: FileHold[] = [];
	for (let k = 0; k < count; k++) {
		const hold: FileHold = { path };
		for (const side of SIDES) {
			const part = rows[side].slice(k * MAX_RANGES, (k + 1) * MAX_RANGES);
			if (part.length > 0) hold[side] = part.map(([s, e]) => [s, e]);
		}
		if (test) hold.test = true;
		out.push(hold);
	}
	return out;
}
