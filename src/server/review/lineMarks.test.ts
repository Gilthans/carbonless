import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clusterLines } from "../../shared/clusterLines.js";
import type { Cluster } from "../../shared/types.js";
import {
	entryOf,
	type FileMarks,
	indexOf,
	type LineMark,
	marksOfEntry,
	realOf,
	SideMarks,
} from "./lineMarks.js";

const lines = (oldStart: number, r: number, newStart: number, a: number) =>
	({
		key: "k".repeat(64),
		kind: "lines",
		oldStart,
		oldCount: r,
		newStart,
		newCount: a,
		removed: Array.from({ length: r }, (_, i) => `-${i}`),
		added: Array.from({ length: a }, (_, i) => `+${i}`),
		lines: r + a,
	}) satisfies Cluster;

const fileLevel: Cluster = {
	key: "f".repeat(64),
	kind: "file",
	label: "Mode changed 100644 → 100755",
	oldStart: 0,
	oldCount: 0,
	newStart: 0,
	newCount: 0,
	removed: [],
	added: [],
	lines: 0,
};

const R: LineMark = { state: "reviewed" };
const X: LineMark = { state: "crossed-off" };

const fileOf = (): FileMarks => ({
	old: new SideMarks(),
	new: new SideMarks(),
});

describe("SideMarks", () => {
	it("assigns runs over and inside others, clearing with null", () => {
		const s = new SideMarks();
		s.assign([[1, 10]], R);
		s.assign([[4, 6]], X);
		s.assign([[8, 12]], null);
		expect(s.segs).toEqual([
			{ start: 1, end: 4, mark: R },
			{ start: 4, end: 6, mark: X },
			{ start: 6, end: 8, mark: R },
		]);
		expect(s.within([[5, 7]])).toEqual([
			{ start: 5, end: 6, mark: X },
			{ start: 6, end: 7, mark: R },
		]);
	});

	it("holds what a per-line map would, for any assignments", () => {
		const op = fc.record({
			start: fc.integer({ min: 0, max: 30 }),
			length: fc.integer({ min: 1, max: 8 }),
			mark: fc.constantFrom(R, X, null),
		});
		fc.assert(
			fc.property(fc.array(op, { maxLength: 20 }), (ops) => {
				const s = new SideMarks();
				const lines = new Map<number, LineMark>();
				for (const { start, length, mark } of ops) {
					s.assign([[start, start + length]], mark);
					for (let i = start; i < start + length; i++) {
						if (mark) lines.set(i, mark);
						else lines.delete(i);
					}
				}
				const seen = new Map<number, LineMark>();
				let last = -1;
				for (const seg of s.segs) {
					expect(seg.start).toBeGreaterThanOrEqual(last);
					expect(seg.end).toBeGreaterThan(seg.start);
					last = seg.end;
					for (let i = seg.start; i < seg.end; i++) seen.set(i, seg.mark);
				}
				expect(seen).toEqual(lines);
			}),
		);
	});
});

describe("a cluster's lines", () => {
	it("are its removed lines on the old side and its added ones on the new", () => {
		const c = lines(10, 2, 20, 3);
		expect(clusterLines(c)).toEqual({ old: [[10, 12]], new: [[20, 23]] });
		expect(realOf(c, [[1, 3]])).toEqual({ old: [[11, 12]], new: [[20, 21]] });
		expect(indexOf(c, "old", [[0, 100]])).toEqual([[0, 2]]);
		expect(indexOf(c, "new", [[21, 22]])).toEqual([[3, 4]]);
		expect(clusterLines(lines(5, 0, 6, 1))).toEqual({ old: [], new: [[6, 7]] });
	});

	it("a file-level cluster is old-side line 0", () => {
		expect(clusterLines(fileLevel)).toEqual({ old: [[0, 1]], new: [] });
		expect(indexOf(fileLevel, "old", [[0, 3]])).toEqual([[0, 1]]);
		expect(indexOf(fileLevel, "new", [[0, 3]])).toEqual([]);
	});
});

describe("entryOf: a cluster's state from its lines", () => {
	const c = lines(10, 2, 20, 3);

	it("none when no line is marked; lines outside it don't count", () => {
		const f = fileOf();
		f.new.assign([[1, 20]], R);
		f.old.assign([[12, 40]], R);
		expect(entryOf(c, f)).toBeUndefined();
		expect(entryOf(c, undefined)).toBeUndefined();
	});

	it("whole when every line holds one own mark, with its reason", () => {
		const f = fileOf();
		f.old.assign([[10, 12]], { state: "crossed-off", reason: "gen" });
		f.new.assign([[20, 23]], { state: "crossed-off", reason: "gen" });
		expect(entryOf(c, f)).toEqual({ state: "crossed-off", reason: "gen" });
	});

	it("whole and carried when every line was carried by one cluster rule from one patch set", () => {
		const f = fileOf();
		const m: LineMark = {
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		};
		f.old.assign([[10, 12]], m);
		f.new.assign([[20, 23]], m);
		expect(entryOf(c, f)).toEqual({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
	});

	it("by lines when marks are mixed, line carries named", () => {
		const f = fileOf();
		f.old.assign([[10, 12]], {
			state: "reviewed",
			carried: { from: 2, rule: "lines" },
		});
		f.new.assign([[21, 22]], X);
		expect(entryOf(c, f)).toEqual({
			state: "unreviewed",
			lines: [[0, 2]],
			crossed: [[3, 4]],
			linesCarried: { from: 2, lines: [[0, 2]] },
		});
	});

	it("a file-level cluster is whole or nothing", () => {
		const f = fileOf();
		expect(entryOf(fileLevel, f)).toBeUndefined();
		f.old.assign([[0, 1]], R);
		expect(entryOf(fileLevel, f)).toEqual({ state: "reviewed" });
	});

	it("marksOfEntry and entryOf go round for any marks", () => {
		const mark = fc.constantFrom<LineMark | null>(
			R,
			X,
			{ state: "reviewed", carried: { from: 1, rule: "lines" } },
			{ state: "crossed-off", carried: { from: 1, rule: "lines" } },
			null,
		);
		fc.assert(
			fc.property(fc.array(mark, { minLength: 5, maxLength: 5 }), (ms) => {
				const f = fileOf();
				ms.forEach((m, i) => {
					const side = i < 2 ? f.old : f.new;
					const line = i < 2 ? 10 + i : 20 + i - 2;
					side.assign([[line, line + 1]], m);
				});
				const entry = entryOf(c, f);
				const again = fileOf();
				for (const { lines: l, mark: m } of entry
					? marksOfEntry(c, entry)
					: []) {
					again.old.assign(l.old, m);
					again.new.assign(l.new, m);
				}
				expect(entryOf(c, again)).toEqual(entry);
			}),
		);
	});
});
