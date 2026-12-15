/**
 * The chapters tools' file entries as rows of a diff (CAR-34, spec "The
 * agent (MCP)"): `{path, whole}`, `{path, rest}`, or `{path, old, new}`
 * with inclusive line ranges as `diff` shows them. crb stores rows, never
 * the entries: a range takes only the changed lines inside it.
 */

import {
	type DiffRows,
	type FileRows,
	lineCount,
	meet,
	minus,
} from "../../shared/chapterRows.js";
import type { FileHold } from "../../shared/chapters.js";
import {
	type LineRanges,
	MAX_RANGES,
	normalize,
	union,
} from "../../shared/lineRanges.js";

/** A file entry as a tool takes it: exactly one of whole, rest, or line ranges (numbers as `diff` shows them, both ends included). */
export interface FileEntry {
	path: string;
	whole?: boolean;
	rest?: boolean;
	old?: [number, number][];
	new?: [number, number][];
	test?: boolean;
}

/** Rows two asks of one call take: reported once per pair, held by neither. */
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

export interface Resolved {
	holds: { chapter: string | null; files: FileHold[] }[];
	twice: Twice[];
	unmatched: Unmatched[];
}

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

/** The entry's one form, or null for a bad entry. Untrusted input. */
function formOf(entry: FileEntry): Form | null {
	const e = entry as unknown as Record<string, unknown>;
	if (typeof e !== "object" || e === null) return null;
	if (typeof e.path !== "string" || e.path === "") return null;
	for (const flag of ["whole", "rest", "test"]) {
		if (e[flag] !== undefined && typeof e[flag] !== "boolean") return null;
	}
	const ranged = e.old !== undefined || e.new !== undefined;
	const forms = [e.whole === true, e.rest === true, ranged].filter(Boolean);
	if (forms.length !== 1) return null;
	if (e.whole === true) return { kind: "whole" };
	if (e.rest === true) return { kind: "rest" };
	const old = e.old === undefined ? [] : pairs(e.old);
	const fresh = e.new === undefined ? [] : pairs(e.new);
	if (!old || !fresh || old.length + fresh.length === 0) return null;
	return { kind: "ranges", old, new: fresh };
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
	// One group per chapter, in the order of first ask: path → rows, test.
	const groups = new Map<
		string | null,
		Map<string, { rows: Sides; test: boolean }>
	>();
	const add = (
		chapter: string | null,
		path: string,
		rows: Sides,
		test: boolean,
	) => {
		const files = groups.get(chapter) ?? new Map();
		groups.set(chapter, files);
		const had = files.get(path);
		files.set(
			path,
			had
				? {
						rows: {
							old: union(had.rows.old, rows.old),
							new: union(had.rows.new, rows.new),
						},
						test: had.test || test,
					}
				: { rows, test },
		);
	};
	const rests: { chapter: string | null; entry: FileEntry; file: FileRows }[] =
		[];
	for (const ask of asks) {
		if (!groups.has(ask.chapter)) groups.set(ask.chapter, new Map());
		for (const entry of ask.files) {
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
			if (form.kind === "rest") {
				rests.push({ chapter: ask.chapter, entry, file });
				continue;
			}
			const taken: Sides =
				form.kind === "whole"
					? { old: file.old, new: file.new }
					: { old: meet(form.old, file.old), new: meet(form.new, file.new) };
			if (isEmpty(taken)) {
				unmatched.push({ chapter: ask.chapter, entry, why: "no-changed-line" });
				continue;
			}
			add(ask.chapter, entry.path, taken, entry.test === true);
		}
	}
	// `rest`: after every other entry, what none of them takes (nor a chapter holds).
	const takenByPath = new Map<string, Sides>();
	for (const files of groups.values()) {
		for (const [path, f] of files) {
			const had = takenByPath.get(path) ?? { old: [], new: [] };
			takenByPath.set(path, {
				old: union(had.old, f.rows.old),
				new: union(had.new, f.rows.new),
			});
		}
	}
	for (const { chapter, entry, file } of rests) {
		const taken = takenByPath.get(entry.path);
		const own = held?.get(entry.path);
		const rest: Sides = {
			old: minus(minus(file.old, taken?.old ?? []), normalize(own?.old ?? [])),
			new: minus(minus(file.new, taken?.new ?? []), normalize(own?.new ?? [])),
		};
		if (isEmpty(rest)) {
			unmatched.push({ chapter, entry, why: "no-changed-line" });
			continue;
		}
		add(chapter, entry.path, rest, entry.test === true);
	}
	// Rows two chapters take: reported per pair, held by neither.
	const twice: Twice[] = [];
	const contested = new Map<string, Sides>();
	const keys = [...groups.keys()];
	for (let i = 0; i < keys.length; i++) {
		for (let j = i + 1; j < keys.length; j++) {
			const a = groups.get(keys[i] as string | null);
			const b = groups.get(keys[j] as string | null);
			if (!a || !b) continue;
			for (const [path, fa] of a) {
				const fb = b.get(path);
				if (!fb) continue;
				const both: Sides = {
					old: meet(fa.rows.old, fb.rows.old),
					new: meet(fa.rows.new, fb.rows.new),
				};
				if (isEmpty(both)) continue;
				const had = contested.get(path) ?? { old: [], new: [] };
				contested.set(path, {
					old: union(had.old, both.old),
					new: union(had.new, both.new),
				});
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
	return { holds, twice, unmatched };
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
