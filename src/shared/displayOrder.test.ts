import { describe, expect, it, vi } from "vitest";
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
import type { Cluster, DiffLine } from "./types";

// A stand-in for orderRun that drops the first row, on demand.
const broken = vi.hoisted(() => ({ on: false }));
vi.mock("./pairOrder", async (importOriginal) => {
	const real = await importOriginal<typeof import("./pairOrder")>();
	return {
		...real,
		orderRun: (...args: Parameters<typeof real.orderRun>) => {
			const rows = real.orderRun(...args);
			return broken.on ? rows.slice(1) : rows;
		},
	};
});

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
		const old = [
			"one",
			"two",
			"THREE",
			"four",
			"five",
			"six",
			"SEVEN",
			"eight",
		];
		const young = ["1", "two", "THREE", "four", "five", "six", "SEVEN", "8"];
		const mid = cutClusters(
			[
				{
					kind: "lines",
					label: "",
					oldStart: 1,
					oldCount: 3,
					newStart: 1,
					newCount: 3,
					removed: ["x1", "  keep", "y1"],
					added: ["x2", "keep", "y2"],
					lines: 6,
				},
				{
					kind: "lines",
					label: "",
					oldStart: 20,
					oldCount: 1,
					newStart: 20,
					newCount: 1,
					removed: ["p"],
					added: ["q"],
					lines: 2,
				},
			] as Omit<Cluster, "key">[],
			(cs) => clusterKeys("f.ts", cs, young),
			{ oldLines: old, newLines: young, noNewlineAtEnd: false },
		);
		const lines = mid.filter((c) => c.kind === "lines");
		const o = orderedRows(lines);
		expect(o.rows.length).toBe(lines.reduce((n, c) => n + c.lines, 0));
		expect(new Set(o.run).size).toBe(2);
		expect(o.run).toEqual([...o.run].sort((a, b) => a - b));
		expect(gapBefore(o, 0)).toBe(true);
		const pieces = new Set(o.piece.filter((_, i) => o.run[i] === 0));
		if (pieces.size > 1) {
			expect(o.run.filter((r) => r === 0).length).toBe(6);
			const at = o.piece.findIndex((p, i) => i > 0 && p !== o.piece[i - 1]);
			expect(defaultCut(o, at)).toBe(true);
		}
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
		broken.on = true;
		try {
			const o = orderedRows(cs);
			expect(o.rows.map(rowKey)).toEqual([
				"o10",
				"o11",
				"o12",
				"n10",
				"n11",
				"n12",
			]);
			expect(o.rows.length).toBe(6);
		} finally {
			broken.on = false;
		}
	});
});
