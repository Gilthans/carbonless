/**
 * resolveEntries against a row-by-row brute force that decides each row by
 * counting who takes it: seeded random diffs and calls, every outcome
 * compared (holds as rows per chapter and path with `test`, `contested`,
 * `unmatched` in order, `twice` item by item).
 */
import { describe, expect, it } from "vitest";
import type { DiffRows, FileRows } from "../../shared/chapterRows";
import type { LineRanges } from "../../shared/lineRanges";
import {
	type FileEntry,
	resolveEntries,
	TWICE_LISTED,
	type Twice,
} from "./entries";

/** mulberry32: a small seeded generator. */
function rng(seed: number) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (lo: number, hi: number) =>
		lo + Math.floor(next() * (hi - lo + 1));
	const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)] as T;
	return { next, int, pick };
}
type Rng = ReturnType<typeof rng>;

type Side = "old" | "new";
const SIDES: readonly Side[] = ["old", "new"];
const key = (side: Side, line: number) => `${side}:${line}`;

/** Ranges from a set of lines (half-open, merged). */
function rangesOf(lines: Iterable<number>): LineRanges {
	const sorted = [...new Set(lines)].sort((a, b) => a - b);
	const out: [number, number][] = [];
	for (const l of sorted) {
		const last = out.at(-1);
		if (last && last[1] === l) last[1] = l + 1;
		else out.push([l, l + 1]);
	}
	return out;
}

/** A side's changed lines: runs of mixed sizes with gaps, up to `max`. */
function sideOf(r: Rng, from: number, max: number): number[] {
	const lines: number[] = [];
	let l = from + r.int(0, 3);
	while (l <= max) {
		const len = r.pick([1, 1, 1, 2, 3, 5]);
		for (let k = 0; k < len && l <= max; k++) lines.push(l++);
		l += r.int(1, 4);
	}
	return lines;
}

function diffOf(r: Rng): { rows: DiffRows; lines: Map<string, Set<string>> } {
	const rows = new Map<string, FileRows>();
	const lines = new Map<string, Set<string>>();
	const count = r.int(1, 4);
	for (let i = 0; i < count; i++) {
		const path = `f${i}.ts`;
		const old = r.next() < 0.6 ? sideOf(r, 1, r.int(0, 30)) : [];
		if (r.next() < 0.3) old.unshift(0); // the file-level row
		const fresh = r.next() < 0.8 ? sideOf(r, 1, r.int(0, 30)) : [];
		const o = rangesOf(old);
		const n = rangesOf(fresh);
		const order: FileRows["order"][number][] = [
			...old.map((line) => ({ side: "old" as const, line })),
			...fresh.map((line) => ({ side: "new" as const, line })),
		];
		rows.set(path, { order, old: o, new: n });
		lines.set(
			path,
			new Set([
				...old.map((l) => key("old", l)),
				...fresh.map((l) => key("new", l)),
			]),
		);
	}
	return { rows, lines };
}

/** Inclusive pairs: unsorted, overlapping, touching; now and then a bad one. */
function pairsOf(r: Rng, bad: boolean): [number, number][] {
	const out: [number, number][] = [];
	const n = r.int(1, 4);
	for (let i = 0; i < n; i++) {
		const a = r.int(1, 34);
		out.push([a, a + r.pick([0, 0, 1, 2, 4, 9])]);
	}
	if (bad) out.push(r.pick([[0, 2] as [number, number], [5, 3]]));
	return out;
}

function entryOf(r: Rng, paths: readonly string[]): FileEntry {
	const path = r.next() < 0.08 ? "gone.ts" : r.pick(paths);
	const test = r.next() < 0.25 ? { test: true } : {};
	const roll = r.next();
	if (roll < 0.04) return { path, whole: true, rest: true } as FileEntry;
	if (roll < 0.06) return { path } as FileEntry;
	if (roll < 0.08)
		return { path, whole: true, test: "yes" } as unknown as FileEntry;
	if (roll < 0.25) return { path, whole: true, ...test };
	if (roll < 0.4) return { path, rest: true, ...test };
	const bad = r.next() < 0.04;
	const sides = r.int(0, 2);
	return {
		path,
		...(sides !== 1 ? { old: pairsOf(r, bad) } : {}),
		...(sides !== 0 ? { new: pairsOf(r, bad && sides === 1) } : {}),
		...test,
	};
}

const CHAPTERS = ["c0", "c1", "c2", "c3"];

function callOf(r: Rng, paths: readonly string[]) {
	const asks: { chapter: string | null; files: FileEntry[] }[] = [];
	const n = r.int(1, 5);
	for (let i = 0; i < n; i++) {
		const chapter = r.next() < 0.15 ? null : r.pick(CHAPTERS);
		const files: FileEntry[] = [];
		const m = r.int(0, 6);
		// The same file several times in one chapter, now and then.
		const one = r.pick(paths);
		for (let k = 0; k < m; k++) {
			const e = entryOf(r, paths);
			files.push(r.next() < 0.3 ? { ...e, path: one } : e);
		}
		asks.push({ chapter, files });
	}
	return asks;
}

function heldOf(r: Rng, lines: Map<string, Set<string>>) {
	if (r.next() < 0.5) return undefined;
	const held = new Map<string, { old: LineRanges; new: LineRanges }>();
	for (const [path, set] of lines) {
		if (r.next() < 0.5) continue;
		const keep = { old: [] as number[], new: [] as number[] };
		for (const k of set) {
			if (r.next() < 0.4) {
				const [side, line] = k.split(":") as [Side, string];
				keep[side].push(Number(line));
			}
		}
		held.set(path, { old: rangesOf(keep.old), new: rangesOf(keep.new) });
	}
	return held;
}

/** The brute force: each row decided by who takes it. */
function brute(
	asks: readonly { chapter: string | null; files: readonly FileEntry[] }[],
	rows: DiffRows,
	lines: Map<string, Set<string>>,
	held?: ReadonlyMap<string, { old: LineRanges; new: LineRanges }>,
) {
	const unmatched: { chapter: string | null; entry: FileEntry; why: string }[] =
		[];
	const chapters: (string | null)[] = [];
	// chapter → path → rows, test
	const takes = new Map<
		string | null,
		Map<string, { rows: Set<string>; test: boolean }>
	>();
	// chapter|path → the call's index of its first entry that takes a row.
	const first = new Map<string, number>();
	const take = (
		c: string | null,
		path: string,
		set: Set<string>,
		test: boolean,
		at: number,
	) => {
		const k = `${c}|${path}`;
		first.set(k, Math.min(first.get(k) ?? at, at));
		const files = takes.get(c) ?? new Map();
		takes.set(c, files);
		const had = files.get(path) ?? { rows: new Set<string>(), test: false };
		for (const k of set) had.rows.add(k);
		had.test ||= test;
		files.set(path, had);
	};
	const valid = (p: unknown) =>
		Array.isArray(p) &&
		p.every(
			(x) =>
				Array.isArray(x) &&
				x.length === 2 &&
				Number.isSafeInteger(x[0]) &&
				Number.isSafeInteger(x[1]) &&
				x[0] >= 1 &&
				x[1] >= x[0],
		);
	const rests: { chapter: string | null; entry: FileEntry; at: number }[] = [];
	let at = -1;
	for (const ask of asks) {
		if (!chapters.includes(ask.chapter)) chapters.push(ask.chapter);
		for (const entry of ask.files) {
			at++;
			const e = entry as unknown as Record<string, unknown>;
			const ranged = e.old !== undefined || e.new !== undefined;
			const forms = [e.whole === true, e.rest === true, ranged].filter(Boolean);
			const flags = ["whole", "rest", "test"].every(
				(f) => e[f] === undefined || typeof e[f] === "boolean",
			);
			const empty =
				ranged &&
				((e.old as unknown[] | undefined)?.length ?? 0) +
					((e.new as unknown[] | undefined)?.length ?? 0) ===
					0;
			if (
				typeof e.path !== "string" ||
				e.path === "" ||
				!flags ||
				forms.length !== 1 ||
				(ranged &&
					((e.old !== undefined && !valid(e.old)) ||
						(e.new !== undefined && !valid(e.new)) ||
						empty))
			) {
				unmatched.push({ chapter: ask.chapter, entry, why: "bad-entry" });
				continue;
			}
			const file = lines.get(entry.path);
			if (!file) {
				unmatched.push({ chapter: ask.chapter, entry, why: "not-in-diff" });
				continue;
			}
			if (entry.rest) {
				rests.push({ chapter: ask.chapter, entry, at });
				continue;
			}
			const got = new Set<string>();
			if (entry.whole) for (const k of file) got.add(k);
			else {
				for (const side of SIDES) {
					for (const [a, b] of entry[side] ?? []) {
						for (let l = a; l <= b; l++) {
							if (file.has(key(side, l))) got.add(key(side, l));
						}
					}
				}
			}
			if (got.size === 0) {
				unmatched.push({ chapter: ask.chapter, entry, why: "no-changed-line" });
				continue;
			}
			take(ask.chapter, entry.path, got, entry.test === true, at);
		}
	}
	// rest: the file's rows no other entry takes, nor a chapter holds.
	const takenBefore = new Map<string, Set<string>>();
	for (const files of takes.values()) {
		for (const [path, f] of files) {
			const s = takenBefore.get(path) ?? new Set();
			for (const k of f.rows) s.add(k);
			takenBefore.set(path, s);
		}
	}
	for (const { chapter, entry, at } of rests) {
		const own = held?.get(entry.path);
		const got = new Set<string>();
		for (const k of lines.get(entry.path) ?? []) {
			if (takenBefore.get(entry.path)?.has(k)) continue;
			const [side, line] = k.split(":") as [Side, string];
			const l = Number(line);
			if ((own?.[side] ?? []).some(([s, e]) => l >= s && l < e)) continue;
			got.add(k);
		}
		if (got.size === 0) {
			unmatched.push({ chapter, entry, why: "no-changed-line" });
			continue;
		}
		take(chapter, entry.path, got, entry.test === true, at);
	}
	// Each row: how many chapters take it.
	const order = chapters.filter((c) => takes.has(c));
	const holds = new Map<string, { rows: string[]; test: boolean }>();
	let contestedLines = 0;
	let contestedFiles = 0;
	const twice: Twice[] = [];
	for (const path of rows.keys()) {
		const who = new Map<string, (string | null)[]>();
		for (const c of order) {
			for (const k of takes.get(c)?.get(path)?.rows ?? []) {
				who.set(k, [...(who.get(k) ?? []), c]);
			}
		}
		const lost = [...who].filter(([, cs]) => cs.length > 1).map(([k]) => k);
		if (lost.length > 0) {
			contestedFiles++;
			contestedLines += lost.filter((k) => k !== "old:0").length;
		}
		for (const c of order) {
			const f = takes.get(c)?.get(path);
			if (!f) continue;
			const kept = [...f.rows].filter((k) => !lost.includes(k)).sort();
			if (kept.length > 0)
				holds.set(`${c}|${path}`, { rows: kept, test: f.test });
		}
		for (let i = 0; i < order.length; i++) {
			for (let j = i + 1; j < order.length; j++) {
				const a = takes.get(order[i] as string | null)?.get(path)?.rows;
				const b = takes.get(order[j] as string | null)?.get(path)?.rows;
				if (!a || !b) continue;
				const both = [...a].filter((k) => b.has(k));
				if (both.length === 0) continue;
				const side = (s: Side) =>
					rangesOf(
						both
							.filter((k) => k.startsWith(`${s}:`) && k !== "old:0")
							.map((k) => Number(k.split(":")[1])),
					).map(([s0, e]): [number, number] => [s0, e - 1]);
				const old = side("old");
				const fresh = side("new");
				twice.push({
					path,
					...(old.length > 0 ? { old } : {}),
					...(fresh.length > 0 ? { new: fresh } : {}),
					...(both.includes("old:0") ? { fileChange: true as const } : {}),
					chapters: [order[i] ?? null, order[j] ?? null],
				});
			}
		}
	}
	// Each chapter's paths with a row, by their first taking entry.
	const paths = order
		.map((c): [string | null, string[]] => [
			c,
			[...(takes.get(c)?.keys() ?? [])]
				.filter((path) => holds.has(`${c}|${path}`))
				.sort(
					(a, b) =>
						(first.get(`${c}|${a}`) as number) -
						(first.get(`${c}|${b}`) as number),
				),
		])
		.filter(([, ps]) => ps.length > 0);
	return {
		holds,
		paths,
		contested: { lines: contestedLines, files: contestedFiles },
		unmatched,
		twice: twice.slice(0, TWICE_LISTED),
	};
}

/** resolveEntries' holds as each chapter's paths, in order. */
const pathsOf = (r: ReturnType<typeof resolveEntries>) =>
	r.holds.map((h): [string | null, string[]] => [
		h.chapter,
		[...new Set(h.files.map((f) => f.path))],
	]);

/** resolveEntries' holds as rows per chapter and path. */
function holdsOf(r: ReturnType<typeof resolveEntries>) {
	const out = new Map<string, { rows: string[]; test: boolean }>();
	for (const h of r.holds) {
		for (const f of h.files) {
			const k = `${h.chapter}|${f.path}`;
			const had = out.get(k) ?? { rows: [], test: false };
			for (const side of SIDES) {
				for (const [s, e] of f[side] ?? []) {
					for (let l = s; l < e; l++) had.rows.push(key(side, l));
				}
			}
			had.test ||= f.test === true;
			out.set(k, had);
		}
	}
	for (const v of out.values()) v.rows.sort();
	return out;
}

describe("resolveEntries against a row-by-row brute force", () => {
	it("agrees on 400 seeded calls: holds, contested, unmatched and twice", () => {
		for (let seed = 1; seed <= 400; seed++) {
			const r = rng(seed);
			const { rows, lines } = diffOf(r);
			const paths = [...rows.keys()];
			const asks = callOf(r, paths);
			const held = heldOf(r, lines);
			const got = resolveEntries(asks, rows, held);
			const want = brute(asks, rows, lines, held);
			const where = `seed ${seed}`;
			expect(holdsOf(got), where).toEqual(want.holds);
			expect(pathsOf(got), where).toEqual(want.paths);
			expect(got.contested, where).toEqual(want.contested);
			expect(got.unmatched, where).toEqual(want.unmatched);
			expect(got.twice, where).toEqual(want.twice);
		}
	});
});
