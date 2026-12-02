import { describe, expect, it } from "vitest";
import { clusterKeys } from "../server/diff/identity";
import { cutClusters } from "../server/diff/snapshot";
import { hunkView } from "../web/files/whitespace";
import {
	defaultCut,
	gapBefore,
	type LayoutRow,
	orderedRows,
	rowKey,
} from "./displayOrder";
import type { DiffRow } from "./hunkPairs";
import type { Cluster, DiffLine } from "./types";

const cluster = (
	key: string,
	oldStart: number,
	removed: string[],
	newStart: number,
	added: string[],
	extra: Partial<Cluster> = {},
): Cluster => ({
	key,
	kind: "lines",
	label: "",
	oldStart,
	oldCount: removed.length,
	newStart,
	newCount: added.length,
	removed,
	added,
	lines: removed.length + added.length,
	...extra,
});

describe("orderedRows", () => {
	it("git order when nothing pairs", () => {
		const c = cluster("k", 5, ["a", "b"], 5, ["x"]);
		const o = orderedRows([c]);
		expect(o.rows).toEqual([
			["o", 5],
			["o", 6],
			["n", 5],
		]);
		expect(o.run).toEqual([0, 0, 0]);
		expect(o.piece).toEqual([0, 0, 0]);
		expect(o.line).toEqual([0, 1, 2]);
	});

	it("a pair between unpaired lines reads together (orderRun)", () => {
		const removed = ["alpha() {", "zzz", "gamma(1)"];
		const added = ["alpha() {", "yyy", "gamma(2)"];
		const c = cluster("k", 10, removed, 10, added);
		const lines: DiffLine[] = [
			...removed.map(
				(text, i): DiffLine => ({
					kind: "del",
					oldNo: 10 + i,
					text,
					clusterKey: "k",
				}),
			),
			...added.map(
				(text, i): DiffLine => ({
					kind: "add",
					newNo: 10 + i,
					text,
					clusterKey: "k",
				}),
			),
		];
		const expected: LayoutRow[] = hunkView(lines, false)
			.runs.filter((r) => r.key !== undefined)
			.flatMap((r) => r.rows)
			.map((row) => {
				const l = (row as { line: DiffLine }).line;
				return l.kind === "del"
					? ["o", l.oldNo as number]
					: ["n", l.newNo as number];
			});
		const o = orderedRows([c]);
		expect(o.rows).toEqual(expected);
		expect(o.rows.map(rowKey).sort()).toEqual(
			["o10", "o11", "o12", "n10", "n11", "n12"].sort(),
		);
	});

	it("two hunks are two runs; whitespace pieces of one hunk are one run", () => {
		// 25 lines; lines 1-3 re-indent in the middle, line 20 is another hunk.
		const filler = (from: number, to: number) =>
			Array.from({ length: to - from + 1 }, (_, i) => `filler ${from + i}`);
		const old = [
			"x1",
			"  keep",
			"y1",
			...filler(4, 19),
			"p",
			...filler(21, 25),
		];
		const young = [
			"x2",
			"keep",
			"y2",
			...filler(4, 19),
			"q",
			...filler(21, 25),
		];
		const hunk = (
			start: number,
			removed: string[],
			added: string[],
		): Omit<Cluster, "key"> => ({
			kind: "lines",
			label: "",
			oldStart: start,
			oldCount: removed.length,
			newStart: start,
			newCount: added.length,
			removed,
			added,
			lines: removed.length + added.length,
		});
		const cut = cutClusters(
			[
				hunk(1, ["x1", "  keep", "y1"], ["x2", "keep", "y2"]),
				hunk(20, ["p"], ["q"]),
			],
			(cs) => clusterKeys("f.ts", cs, young),
			{ oldLines: old, newLines: young, noNewlineAtEnd: false },
		);
		const lines = cut.filter((c) => c.kind === "lines");
		const o = orderedRows(lines);
		expect(o.rows.length).toBe(lines.reduce((n, c) => n + c.lines, 0));
		expect(o.run).toEqual([...o.run].sort((a, b) => a - b));
		expect(new Set(o.run).size).toBe(2);
		expect(gapBefore(o, 0)).toBe(true);
		// The precondition: the re-indent cut the first hunk into pieces.
		const first = o.piece.filter((_, i) => o.run[i] === 0);
		expect(new Set(first).size).toBeGreaterThan(1);
		expect(first.length).toBe(6);
		const at = o.piece.findIndex((p, i) => i > 0 && p !== o.piece[i - 1]);
		expect(o.run[at]).toBe(0);
		expect(defaultCut(o, at)).toBe(true);
		const next = o.run.findIndex((r) => r === 1);
		expect(gapBefore(o, next)).toBe(true);
		expect(defaultCut(o, next)).toBe(false);
	});

	it("whitespace pieces of one hunk are one run, with a default cut between", () => {
		const a = cluster("a", 1, ["x"], 1, ["y"], {
			split: { key: "h", removedAt: 0, addedAt: 0, removed: 2 },
		});
		const b = cluster("b", 2, ["p"], 2, ["q"], {
			split: { key: "h", removedAt: 1, addedAt: 1, removed: 2 },
		});
		const c = cluster("c", 50, ["m"], 50, ["n"]);
		const o = orderedRows([a, b, c]);
		expect(o.run).toEqual([0, 0, 0, 0, 1, 1]);
		expect(o.piece).toEqual([0, 0, 1, 1, 2, 2]);
		expect(defaultCut(o, 2)).toBe(true);
		expect(defaultCut(o, 1)).toBe(false);
		expect(gapBefore(o, 4)).toBe(true);
		expect(defaultCut(o, 4)).toBe(false);
	});

	it("file-level clusters have no rows", () => {
		const f: Cluster = {
			key: "f",
			kind: "file",
			label: "",
			oldStart: 0,
			oldCount: 0,
			newStart: 0,
			newCount: 0,
			removed: [],
			added: [],
			lines: 0,
		};
		expect(orderedRows([f]).rows).toEqual([]);
	});

	it("a display order that doesn't hold every line once falls back to git order", () => {
		const cs = [
			cluster("k", 10, ["alpha() {", "zzz", "gamma(1)"], 10, [
				"alpha() {",
				"yyy",
				"gamma(2)",
			]),
		];
		// An order that drops a row.
		const dropping = (rows: readonly DiffRow[]) => rows.slice(1);
		const o = orderedRows(cs, dropping);
		expect(o.rows.map(rowKey)).toEqual([
			"o10",
			"o11",
			"o12",
			"n10",
			"n11",
			"n12",
		]);
		expect(o.run).toEqual([0, 0, 0, 0, 0, 0]);
		// Not memoized: the same array without `order` gives the real order.
		const real = orderedRows(cs);
		expect(real.rows).toHaveLength(6);
		expect(orderedRows(cs, dropping)).not.toBe(real);
	});
});
