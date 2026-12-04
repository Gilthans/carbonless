import { describe, expect, it } from "vitest";
import { orderedRows } from "./displayOrder";
import { applyLayout, fileLayout, type LayoutRow } from "./layout";
import type { Cluster } from "./types";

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

/**
 * Run 0: piece A (3 rows) + piece B (2 rows), two pieces of one git hunk
 * (a default cut before B's first row); run 1: piece C (2 rows).
 */
const fixture = (bRemoved = ["qqq"]) => {
	const a = cluster("A", 1, ["foo();", "bar();"], 1, ["#include <x>"], {
		split: { key: "h", removedAt: 0, addedAt: 0, removed: 2 + bRemoved.length },
	});
	const b = cluster("B", 3, bRemoved, 2, ["zzz"], {
		split: { key: "h", removedAt: 2, addedAt: 1, removed: 2 + bRemoved.length },
	});
	const c = cluster("C", 40, ["return 1;"], 40, ["// done"]);
	const clusters = [a, b, c];
	const o = orderedRows(clusters);
	return { clusters, o, rows: o.rows };
};

const keys = (clusters: readonly Cluster[], stored: unknown) =>
	fileLayout(clusters, stored).clusters.map((c) => c.parts.map((p) => p.key));

const cut = (before: LayoutRow) => ({ before, by: "human" });
const join = (after: LayoutRow, before: LayoutRow) => ({
	after,
	before,
	by: "human",
});

describe("applyLayout", () => {
	it("the fixture: two pieces in run 0, one in run 1", () => {
		const { o } = fixture();
		expect(o.piece).toEqual([0, 0, 0, 1, 1, 2, 2]);
		expect(o.run).toEqual([0, 0, 0, 0, 0, 1, 1]);
		expect(o.line).toEqual([0, 1, 2, 0, 1, 0, 1]);
	});

	it("no layout: today's clusters", () => {
		const { clusters, o } = fixture();
		for (const stored of [undefined, null, {}, { cuts: [], joins: [] }]) {
			const r = applyLayout(o, stored);
			expect(r.starts).toEqual([0, 3, 5]);
			expect(r.custom).toBe(false);
			expect(keys(clusters, stored)).toEqual([["A"], ["B"], ["C"]]);
		}
		expect(fileLayout(clusters, null).custom).toBe(false);
	});

	it("a cut in a run makes the run the reviewer's: only its stored cuts", () => {
		const { clusters, o, rows } = fixture();
		const stored = { cuts: [cut(rows[1] as LayoutRow)], joins: [] };
		const r = applyLayout(o, stored);
		expect(r.starts).toEqual([0, 1, 5]);
		expect(r.custom).toBe(true);
		expect(keys(clusters, stored)).toEqual([["A"], ["A", "B"], ["C"]]);
	});

	it("a cut on a run's first row marks the run, adds no boundary", () => {
		const { clusters, o, rows } = fixture();
		const stored = { cuts: [cut(rows[0] as LayoutRow)], joins: [] };
		const r = applyLayout(o, stored);
		expect(r.starts).toEqual([0, 5]);
		expect(r.custom).toBe(true);
		expect(r.valid.cuts).toHaveLength(1);
		expect(keys(clusters, stored)).toEqual([["A", "B"], ["C"]]);
	});

	it("a join merges across a gap only while adjacent with a gap between", () => {
		const { clusters, o, rows } = fixture();
		const good = {
			cuts: [],
			joins: [join(rows[4] as LayoutRow, rows[5] as LayoutRow)],
		};
		expect(applyLayout(o, good).starts).toEqual([0, 3]);
		expect(keys(clusters, good)).toEqual([["A"], ["B", "C"]]);
		const far = {
			cuts: [],
			joins: [join(rows[3] as LayoutRow, rows[5] as LayoutRow)],
		};
		const r = applyLayout(o, far);
		expect(r.starts).toEqual([0, 3, 5]);
		expect(r.valid.joins).toEqual([]);
		expect(r.custom).toBe(false);
		// Adjacent but no gap between: not a join.
		const inRun = {
			cuts: [],
			joins: [join(rows[2] as LayoutRow, rows[3] as LayoutRow)],
		};
		expect(applyLayout(o, inRun).starts).toEqual([0, 3, 5]);
		expect(applyLayout(o, inRun).valid.joins).toEqual([]);
	});

	it("a join and the marker at one gap: the join decides the gap", () => {
		const { o, rows } = fixture();
		const stored = {
			cuts: [cut(rows[5] as LayoutRow)],
			joins: [join(rows[4] as LayoutRow, rows[5] as LayoutRow)],
		};
		const r = applyLayout(o, stored);
		expect(r.starts).not.toContain(5);
		expect(r.starts).toEqual([0, 3]);
		expect(r.valid.cuts).toHaveLength(1);
		expect(r.valid.joins).toHaveLength(1);
	});

	it("bad entries dropped one by one", () => {
		const { o, rows } = fixture();
		const good = cut(rows[1] as LayoutRow);
		const stored = {
			cuts: [
				{ before: [-1], by: "x" },
				{ before: ["x", 3], by: "x" },
				{ before: ["n", 1.5], by: "x" },
				{ before: ["n", 20], by: "x" }, // an unchanged line
				{ before: ["o", 0], by: "x" },
				{ before: ["n", Number.NaN], by: "x" },
				null,
				{},
				"o1",
				good,
			],
			joins: [null, {}, "x", { after: ["o", 1] }, { before: ["o", 1] }],
		};
		const r = applyLayout(o, stored);
		expect(r.valid.cuts).toEqual([good]);
		expect(r.valid.joins).toEqual([]);
		expect(r.custom).toBe(true);
		expect(r.starts).toEqual([0, 1, 5]);
	});

	it("stored that isn't a layout reads as none", () => {
		const { o } = fixture();
		for (const stored of [
			"x",
			3,
			[],
			{ cuts: "x", joins: 4 },
			{ cuts: {}, joins: null },
		]) {
			const r = applyLayout(o, stored);
			expect(r.starts).toEqual([0, 3, 5]);
			expect(r.custom).toBe(false);
		}
	});

	it("duplicates collapse", () => {
		const { o, rows } = fixture();
		const stored = {
			cuts: [cut(rows[1] as LayoutRow), cut([...(rows[1] as LayoutRow)])],
			joins: [
				join(rows[4] as LayoutRow, rows[5] as LayoutRow),
				join(rows[4] as LayoutRow, rows[5] as LayoutRow),
			],
		};
		const r = applyLayout(o, stored);
		expect(r.valid.cuts.length).toBe(1);
		expect(r.valid.joins.length).toBe(1);
	});

	it("an empty file has no clusters", () => {
		const r = applyLayout(orderedRows([]), { cuts: [cut(["n", 1])] });
		expect(r).toEqual({
			starts: [],
			custom: false,
			valid: { cuts: [], joins: [] },
		});
		expect(fileLayout([], null).clusters).toEqual([]);
	});
});

describe("fileLayout", () => {
	it("ids are stable while cuts don't move", () => {
		const { clusters, rows } = fixture();
		const b = clusters[1] as Cluster;
		const id = (stored: unknown) =>
			fileLayout(clusters, stored).clusters.map((c) => c.id);
		expect(id(null)).toEqual(["o1", `o${b.oldStart}`, "o40"]);
		// B joined to C keeps B's id; C's own id is gone.
		expect(
			id({ joins: [join(rows[4] as LayoutRow, rows[5] as LayoutRow)] }),
		).toEqual(["o1", `o${b.oldStart}`]);
		// A cut elsewhere leaves B's cluster id alone.
		expect(
			id({ cuts: [cut(rows[3] as LayoutRow), cut(rows[6] as LayoutRow)] }),
		).toEqual(["o1", `o${b.oldStart}`, "o40", "n40"]);
	});

	it("a cluster with no removed line is named by its first added", () => {
		const { clusters } = fixture([]);
		const b = clusters[1] as Cluster;
		expect(fileLayout(clusters, null).clusters.map((c) => c.id)).toEqual([
			"o1",
			`n${b.newStart}`,
			"o40",
		]);
	});

	it("a merged cluster is named by its lowest removed line, whichever part shows first", () => {
		// B has no removed line; joined to C, the cluster's lowest removed
		// line is C's, though B's row shows first.
		const { clusters, rows } = fixture([]);
		const l = fileLayout(clusters, {
			joins: [join(rows[3] as LayoutRow, rows[4] as LayoutRow)],
		});
		expect(l.clusters.map((c) => c.parts.map((p) => p.key))).toEqual([
			["A"],
			["B", "C"],
		]);
		expect(l.clusters.map((c) => c.id)).toEqual(["o1", "o40"]);
		// Only added lines: the lowest added one.
		const solo = cluster("S", 7, [], 9, ["x", "y"]);
		expect(fileLayout([solo], null).clusters.map((c) => c.id)).toEqual(["n9"]);
	});

	it("parts carry the cluster's line indexes, and lines add up", () => {
		const { clusters, rows } = fixture();
		const l = fileLayout(clusters, { cuts: [cut(rows[1] as LayoutRow)] });
		expect(l.clusters.map((c) => c.parts)).toEqual([
			[{ key: "A", lines: [[0, 1]] }],
			[
				{ key: "A", lines: [[1, 3]] },
				{ key: "B", lines: [[0, 2]] },
			],
			[{ key: "C", lines: [[0, 2]] }],
		]);
		expect(l.clusters.map((c) => c.lines)).toEqual([1, 4, 2]);
		expect(l.custom).toBe(true);
		expect(l.valid.cuts).toHaveLength(1);
	});

	it("whitespaceOnly only when every part's cluster is", () => {
		const a = cluster("A", 1, ["  x"], 1, ["x"], {
			whitespaceOnly: true,
			split: { key: "h", removedAt: 0, addedAt: 0, removed: 2 },
		});
		const b = cluster("B", 2, ["foo"], 2, ["bar"], {
			split: { key: "h", removedAt: 1, addedAt: 1, removed: 2 },
		});
		const cs = [a, b];
		const rows = orderedRows(cs).rows;
		const plain = fileLayout(cs, null).clusters;
		expect(plain.map((c) => c.whitespaceOnly)).toEqual([true, undefined]);
		const merged = fileLayout(cs, { cuts: [cut(rows[0] as LayoutRow)] });
		expect(merged.clusters).toHaveLength(1);
		expect(merged.clusters[0]?.whitespaceOnly).toBeUndefined();
	});

	it("file-level clusters are left out", () => {
		const f: Cluster = {
			key: "F",
			kind: "file",
			label: "Renamed",
			oldStart: 0,
			oldCount: 0,
			newStart: 0,
			newCount: 0,
			removed: [],
			added: [],
			lines: 0,
		};
		const { clusters } = fixture();
		const l = fileLayout([f, ...clusters], null);
		expect(l.clusters.map((c) => c.parts.map((p) => p.key))).toEqual([
			["A"],
			["B"],
			["C"],
		]);
	});

	it("a file whose clusters share a key shows the default layout", () => {
		const { clusters, rows } = fixture();
		const dup = clusters.map((c) => (c.key === "B" ? { ...c, key: "A" } : c));
		const l = fileLayout(dup, {
			cuts: [cut(rows[1] as LayoutRow)],
			joins: [join(rows[4] as LayoutRow, rows[5] as LayoutRow)],
		});
		expect(l.custom).toBe(false);
		expect(l.valid).toEqual({ cuts: [], joins: [] });
		expect(l.clusters.map((c) => c.lines)).toEqual([3, 2, 2]);
	});

	it("memoized per clusters array and stored object", () => {
		const { clusters, rows } = fixture();
		expect(fileLayout(clusters, null)).toBe(fileLayout(clusters, undefined));
		const stored = { cuts: [cut(rows[1] as LayoutRow)] };
		expect(fileLayout(clusters, stored)).toBe(fileLayout(clusters, stored));
		expect(fileLayout(clusters, stored)).not.toBe(
			fileLayout(clusters, { ...stored }),
		);
	});
});
