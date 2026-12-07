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

/** A two-sided cut: the first removed and added lines after it (null: none). */
const cut = (o: number | null, n: number | null) => ({ o, n, by: "human" });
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
		const { clusters, o } = fixture();
		const stored = { cuts: [cut(2, 1)], joins: [] };
		const r = applyLayout(o, stored);
		expect(r.starts).toEqual([0, 1, 5]);
		expect(r.custom).toBe(true);
		expect(keys(clusters, stored)).toEqual([["A"], ["A", "B"], ["C"]]);
	});

	it("a cut on a run's first row marks the run, adds no boundary", () => {
		const { clusters, o } = fixture();
		const stored = { cuts: [cut(1, 1)], joins: [] };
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
			cuts: [cut(40, 40)],
			joins: [join(rows[4] as LayoutRow, rows[5] as LayoutRow)],
		};
		const r = applyLayout(o, stored);
		expect(r.starts).not.toContain(5);
		expect(r.starts).toEqual([0, 3]);
		expect(r.valid.cuts).toHaveLength(1);
		expect(r.valid.joins).toHaveLength(1);
	});

	it("a cut is two-sided: each side splits at its own line", () => {
		const { clusters, o } = fixture();
		// o1 and n1 before it; o2, o3 and n2 after: not one stretch of the
		// display order (o1 o2 n1 o3 n2), shown cluster by cluster.
		const stored = { cuts: [cut(2, 2)], joins: [] };
		const r = applyLayout(o, stored);
		expect(r.cluster).toEqual([0, 1, 0, 1, 1, 2, 2]);
		expect(r.order).toEqual([0, 2, 1, 3, 4, 5, 6]);
		expect(r.starts).toEqual([0, 2, 5]);
		const l = fileLayout(clusters, stored);
		expect(l.order.map((x) => x.join(""))).toEqual([
			"o1",
			"n1",
			"o2",
			"o3",
			"n2",
			"o40",
			"n40",
		]);
		expect(l.clusters.map((c) => c.parts)).toEqual([
			[
				{
					key: "A",
					lines: [
						[0, 1],
						[2, 3],
					],
				},
			],
			[
				{ key: "A", lines: [[1, 2]] },
				{ key: "B", lines: [[0, 2]] },
			],
			[{ key: "C", lines: [[0, 2]] }],
		]);
		expect(l.clusters.map((c) => c.id)).toEqual(["o1", "o2", "o40"]);
	});

	it("a cut with one side at the run's end, and crossing cuts: the first kept", () => {
		const { o } = fixture();
		// Every removed line before it, no added one: [o1 o2 o3] [n1 n2].
		const ends = applyLayout(o, { cuts: [cut(null, 1)] });
		expect(ends.cluster).toEqual([0, 0, 1, 0, 1, 2, 2]);
		// (1 old, 1 new) and (2 old, 0 new) cross: the second drops.
		const crossing = applyLayout(o, { cuts: [cut(2, 2), cut(3, 1)] });
		expect(crossing.valid.cuts).toEqual([cut(2, 2)]);
		expect(crossing.cluster).toEqual([0, 1, 0, 1, 1, 2, 2]);
		// A chain stays, written in any order.
		const chain = applyLayout(o, { cuts: [cut(3, 2), cut(2, 1)] });
		expect(chain.valid.cuts).toEqual([cut(2, 1), cut(3, 2)]);
		expect(chain.starts).toEqual([0, 1, 3, 5]);
	});

	it("bad entries dropped one by one", () => {
		const { o } = fixture();
		const good = cut(2, 1);
		const stored = {
			cuts: [
				{ o: -1, n: null, by: "x" },
				{ o: "3", n: null, by: "x" },
				{ o: null, n: 1.5, by: "x" },
				{ o: null, n: 20, by: "x" }, // an unchanged line
				{ o: 0, n: null, by: "x" },
				{ o: null, n: Number.NaN, by: "x" },
				{ o: null, n: null, by: "x" }, // names no run
				{ o: 2, by: "x" }, // a side missing
				{ o: 1, n: 40, by: "x" }, // two runs
				{ o: null, n: null, by: "x", at: "end" },
				{ before: ["o", 2], by: "x" }, // not a cut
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
			cuts: [cut(2, 1), cut(2, 1)],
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
		const r = applyLayout(orderedRows([]), { cuts: [cut(null, 1)] });
		expect(r).toEqual({
			cluster: [],
			order: [],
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
		expect(id({ cuts: [cut(3, 2), cut(null, 40)] })).toEqual([
			"o1",
			`o${b.oldStart}`,
			"o40",
			"n40",
		]);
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
		const { clusters } = fixture();
		const l = fileLayout(clusters, { cuts: [cut(2, 1)] });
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
		const plain = fileLayout(cs, null).clusters;
		expect(plain.map((c) => c.whitespaceOnly)).toEqual([true, undefined]);
		const merged = fileLayout(cs, { cuts: [cut(1, 1)] });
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
			cuts: [cut(2, 1)],
			joins: [join(rows[4] as LayoutRow, rows[5] as LayoutRow)],
		});
		expect(l.custom).toBe(false);
		expect(l.valid).toEqual({ cuts: [], joins: [] });
		expect(l.clusters.map((c) => c.lines)).toEqual([3, 2, 2]);
	});

	it("memoized per clusters array and stored object", () => {
		const { clusters } = fixture();
		expect(fileLayout(clusters, null)).toBe(fileLayout(clusters, undefined));
		const stored = { cuts: [cut(2, 1)] };
		expect(fileLayout(clusters, stored)).toBe(fileLayout(clusters, stored));
		expect(fileLayout(clusters, stored)).not.toBe(
			fileLayout(clusters, { ...stored }),
		);
	});
});
