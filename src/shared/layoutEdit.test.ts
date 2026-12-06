import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { orderedRows, rowKey } from "./displayOrder";
import {
	applyLayout,
	editLayout,
	fileLayout,
	type LayoutEdit,
	type LayoutRow,
	MAX_LAYOUT_BY,
	type StoredLayout,
} from "./layout";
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

/** Same fixture as layout.test.ts: run 0 = pieces A (3 rows) + B (2), run 1 = C (2). */
const fixture = () => {
	const a = cluster("A", 1, ["foo();", "bar();"], 1, ["#include <x>"], {
		split: { key: "h", removedAt: 0, addedAt: 0, removed: 3 },
	});
	const b = cluster("B", 3, ["qqq"], 2, ["zzz"], {
		split: { key: "h", removedAt: 2, addedAt: 1, removed: 3 },
	});
	const c = cluster("C", 40, ["return 1;"], 40, ["// done"]);
	const clusters = [a, b, c];
	const o = orderedRows(clusters);
	const rows = o.rows as unknown as [
		LayoutRow,
		LayoutRow,
		LayoutRow,
		LayoutRow,
		LayoutRow,
		LayoutRow,
		LayoutRow,
	];
	return { clusters, o, rows };
};

const split = (from: LayoutRow, to: LayoutRow): LayoutEdit => ({
	op: "split",
	from,
	to,
});

const at = (r: readonly LayoutRow[], i: number): LayoutRow => r[i] as LayoutRow;

const layoutOf = (r: ReturnType<typeof editLayout>): StoredLayout => {
	if (!r.ok || !r.layout) throw new Error(`no layout: ${JSON.stringify(r)}`);
	return r.layout;
};
const cutKeys = (l: StoredLayout) => l.cuts.map((c) => rowKey(c.before));
const ids = (clusters: readonly Cluster[], l: StoredLayout | null) =>
	fileLayout(clusters, l).clusters.map((c) => c.id);

describe("editLayout", () => {
	it("split inside a default run stores the whole run's cuts", () => {
		const { clusters, o, rows } = fixture();
		const r = editLayout(o, clusters, null, split(rows[1], rows[1]), "h");
		const l = layoutOf(r);
		expect(l.cuts.map((c) => c.before)).toEqual([
			rows[0],
			rows[1],
			rows[2],
			rows[3],
		]);
		expect(l.cuts.every((c) => c.by === "h")).toBe(true);
		expect(l.joins).toEqual([]);
		expect(applyLayout(o, l).starts).toEqual([0, 1, 2, 3, 5]);
		expect(r.ok && r.changed).toBe(true);
	});

	it("split on an existing default boundary stores nothing", () => {
		const { clusters, o, rows } = fixture();
		expect(editLayout(o, clusters, null, split(rows[3], rows[4]), "h")).toEqual(
			{ ok: true, layout: null, changed: false },
		);
	});

	it("split across two clusters is a split and a merge", () => {
		const { clusters, o, rows } = fixture();
		const l = layoutOf(
			editLayout(o, clusters, null, split(rows[2], rows[3]), "h"),
		);
		expect(applyLayout(o, l).starts).toEqual([0, 2, 4, 5]);
		expect(cutKeys(l)).not.toContain(rowKey(rows[3]));
		expect(cutKeys(l)).toContain(rowKey(rows[0]));
	});

	it("split across a gap adds a join", () => {
		const { clusters, o, rows } = fixture();
		const l = layoutOf(
			editLayout(o, clusters, null, split(rows[4], rows[5]), "h"),
		);
		expect(l.joins).toEqual([{ after: rows[4], before: rows[5], by: "h" }]);
		// The runs on both sides are materialized as the reviewer's.
		expect(applyLayout(o, l).starts).toEqual([0, 3, 4, 6]);
	});

	it("split picked across two clusters with unchanged lines between makes them one (the reviewer's merge, owner 2026-12-06)", () => {
		const { clusters, o, rows } = fixture();
		// B (rows 3–4) and C (rows 5–6): two default runs, a gap between.
		expect(ids(clusters, null)).toHaveLength(3);
		const l = layoutOf(
			editLayout(o, clusters, null, split(rows[3], rows[6]), "h"),
		);
		const after = fileLayout(clusters, l).clusters;
		expect(after).toHaveLength(2);
		expect(after[1]?.parts.map((p) => p.key)).toEqual(["B", "C"]);
	});

	it("merge at a stored cut removes the cut, the marker stays", () => {
		const { clusters, o, rows } = fixture();
		const l1 = layoutOf(
			editLayout(o, clusters, null, split(rows[1], rows[2]), "h"),
		);
		expect(applyLayout(o, l1).starts).toEqual([0, 1, 3, 5]);
		const [first, second] = ids(clusters, l1) as [string, string];
		const r = editLayout(
			o,
			clusters,
			l1,
			{ op: "merge", ids: [second, first] },
			"h",
		);
		const l2 = layoutOf(r);
		expect(cutKeys(l2)).toContain(rowKey(rows[0]));
		expect(cutKeys(l2)).not.toContain(rowKey(rows[1]));
		expect(applyLayout(o, l2).starts).toEqual([0, 3, 5]);
	});

	it("merging a fully merged run keeps it one cluster (marker only)", () => {
		const { clusters, o, rows } = fixture();
		const merged = layoutOf(
			editLayout(o, clusters, null, { op: "merge", ids: ["o1", "o3"] }, "h"),
		);
		expect(merged.cuts.map((c) => c.before)).toEqual([rows[0]]);
		expect(applyLayout(o, merged).starts).toEqual([0, 5]);
	});

	it("split at a stored join removes the join", () => {
		const { clusters, o, rows } = fixture();
		const l1 = layoutOf(
			editLayout(o, clusters, null, split(rows[4], rows[5]), "h"),
		);
		const r = editLayout(o, clusters, l1, split(rows[5], rows[6]), "h");
		expect(r.ok && r.layout?.joins).toEqual([]);
		expect(r.ok && r.changed).toBe(true);
		const r2 = editLayout(o, clusters, l1, split(rows[5], rows[5]), "h");
		expect(r2.ok && r2.layout?.joins).toEqual([]);
	});

	it("a join of the whole file, then a split at the gap, undoes it", () => {
		const { clusters, o, rows } = fixture();
		const l1 = layoutOf(
			editLayout(o, clusters, null, split(rows[0], rows[6]), "h"),
		);
		expect(applyLayout(o, l1).starts).toEqual([0]);
		const l2 = layoutOf(
			editLayout(o, clusters, l1, split(rows[0], rows[4]), "h"),
		);
		expect(applyLayout(o, l2).starts).toEqual([0, 5]);
	});

	it("random edits: exact boundary postconditions, every row in one cluster", () => {
		// Random files: several hunks, some with a blank line to cut at.
		const fileArb = fc
			.array(fc.tuple(fc.nat(4), fc.nat(4), fc.boolean()), {
				minLength: 1,
				maxLength: 5,
			})
			.map((hunks) => {
				const out: Cluster[] = [];
				let oldNo = 1;
				let newNo = 1;
				hunks.forEach(([r0, a, blank], h) => {
					const r = r0 + a === 0 ? 1 : r0;
					const removed = Array.from({ length: r }, (_, i) =>
						blank && i === 1 ? "" : `x${h}${i}`,
					);
					const added = Array.from({ length: a }, (_, i) =>
						blank && i === 1 ? "" : `y${h}${i}`,
					);
					out.push(cluster(`k${h}`, oldNo, removed, newNo, added));
					oldNo += r + 5;
					newNo += a + 5;
				});
				return out;
			});
		const editArb = fc.tuple(fc.boolean(), fc.nat(50), fc.nat(50));
		const sameList = (x: number[], y: number[]) => expect(x).toEqual(y);
		fc.assert(
			fc.property(
				fileArb,
				fc.array(editArb, { maxLength: 10 }),
				(cs, edits) => {
					const o = orderedRows(cs);
					const n = o.rows.length;
					let stored: StoredLayout | null = null;
					for (const [isSplit, x, y] of edits) {
						const old = applyLayout(o, stored).starts;
						let wanted: number[];
						let r: ReturnType<typeof editLayout>;
						if (isSplit) {
							const a = Math.min(x % n, y % n);
							const b = Math.max(x % n, y % n);
							r = editLayout(
								o,
								cs,
								stored,
								split(at(o.rows, a), at(o.rows, b)),
								"h",
							);
							const set = new Set(old.filter((s) => s < a || s > b + 1));
							set.add(0);
							if (a > 0) set.add(a);
							if (b + 1 < n) set.add(b + 1);
							wanted = [...set].sort((p, q) => p - q);
						} else {
							const list = ids(cs, stored);
							if (list.length < 2) continue;
							const lo = x % (list.length - 1);
							const hi = lo + 1 + (y % (list.length - 1 - lo));
							r = editLayout(
								o,
								cs,
								stored,
								{ op: "merge", ids: list.slice(lo, hi + 1) },
								"h",
							);
							wanted = old.filter((_, k) => k <= lo || k > hi);
						}
						if (!r.ok) throw new Error(`valid edit refused: ${r.reason}`);
						sameList(applyLayout(o, r.layout).starts, wanted);
						stored = r.layout;
						// every changed line in exactly one cluster
						const lc = fileLayout(cs, stored);
						expect(lc.clusters.reduce((s, c) => s + c.lines, 0)).toBe(n);
					}
				},
			),
			{ numRuns: 200 },
		);
	});

	it("merge refuses ids not adjacent, naming the missing", () => {
		const { clusters, o } = fixture();
		const [a, b, c] = ids(clusters, null) as [string, string, string];
		expect(
			editLayout(o, clusters, null, { op: "merge", ids: [a, c] }, "h"),
		).toMatchObject({ ok: false, ids: [b] });
	});

	it("merge refuses unknown ids and fewer than two", () => {
		const { clusters, o } = fixture();
		const [a, b] = ids(clusters, null) as [string, string];
		const unknown = editLayout(
			o,
			clusters,
			null,
			{ op: "merge", ids: [a, "o999"] },
			"h",
		);
		expect(unknown).toMatchObject({ ok: false, ids: ["o999"] });
		for (const list of [[], [a], [a, a]]) {
			expect(
				editLayout(o, clusters, null, { op: "merge", ids: list }, "h").ok,
			).toBe(false);
		}
		expect(
			editLayout(o, clusters, null, { op: "merge", ids: [a, b] }, "h").ok,
		).toBe(true);
	});

	it("split refuses a row that isn't changed, or to before from", () => {
		const { clusters, o, rows } = fixture();
		expect(
			editLayout(o, clusters, null, split(["n", 7], rows[1]), "h"),
		).toEqual({ ok: false, reason: "Not a changed line: RIGHT 7" });
		expect(
			editLayout(o, clusters, null, split(rows[1], ["o", 99]), "h"),
		).toEqual({ ok: false, reason: "Not a changed line: LEFT 99" });
		expect(editLayout(o, clusters, null, split(rows[3], rows[1]), "h")).toEqual(
			{ ok: false, reason: "to comes before from" },
		);
	});

	it("refused over 2,000 entries, never truncated", () => {
		// 2,100 one-row-pair runs: 1,999 stored joins plus a split that adds 2.
		const huge = Array.from({ length: 2100 }, (_, i) =>
			cluster(`h${i}`, 10 + i * 3, ["x"], 10 + i * 3, ["y"]),
		);
		const ho = orderedRows(huge);
		const hr = ho.rows as LayoutRow[];
		const full: StoredLayout = {
			cuts: [],
			joins: Array.from({ length: 1999 }, (_, i) => ({
				after: at(hr, 2 * i + 1),
				before: at(hr, 2 * i + 2),
				by: "h",
			})),
		};
		expect(applyLayout(ho, full).valid.joins).toHaveLength(1999);
		// The last run's two rows: a split between them adds a marker and a cut.
		const last = hr.length - 1;
		const refused = editLayout(
			ho,
			huge,
			full,
			split(at(hr, last), at(hr, last)),
			"h",
		);
		expect(refused.ok).toBe(false);
		expect(!refused.ok && refused.reason).toMatch(/2000/);
		// Exactly 2,000 fits: the split removes a join and adds a marker and a cut.
		const fits = editLayout(ho, huge, full, split(at(hr, 2), at(hr, 2)), "h");
		expect(
			fits.ok &&
				(fits.layout?.cuts.length ?? 0) + (fits.layout?.joins.length ?? 0),
		).toBe(2000);
	});

	it("cuts a by over the limit to 80 code points, never splitting a pair", () => {
		const { clusters, o, rows } = fixture();
		const long = "\u{1F600}".repeat(MAX_LAYOUT_BY + 5);
		const l = layoutOf(
			editLayout(o, clusters, null, split(rows[1], rows[1]), long),
		);
		for (const c of l.cuts) {
			expect([...c.by]).toHaveLength(MAX_LAYOUT_BY);
			expect(c.by).toBe("\u{1F600}".repeat(MAX_LAYOUT_BY));
		}
	});

	it("reset", () => {
		const { clusters, o, rows } = fixture();
		expect(editLayout(o, clusters, null, { op: "reset" }, "h")).toEqual({
			ok: true,
			layout: null,
			changed: false,
		});
		expect(
			editLayout(
				o,
				clusters,
				{ cuts: [{ before: ["n", 99], by: "x" }] },
				{ op: "reset" },
				"h",
			),
		).toEqual({ ok: true, layout: null, changed: false });
		const l = layoutOf(
			editLayout(o, clusters, null, split(rows[1], rows[1]), "h"),
		);
		expect(editLayout(o, clusters, l, { op: "reset" }, "h")).toEqual({
			ok: true,
			layout: null,
			changed: true,
		});
	});

	it("edits drop invalid stored entries, keep valid ones' authors", () => {
		const { clusters, o, rows } = fixture();
		const stored = {
			cuts: [
				{ before: rows[1], by: "old" },
				{ before: ["n", 777], by: "junk" },
				{ before: rows[0], by: 5 },
			],
			joins: [{ after: ["o", 1], before: ["o", 9], by: "junk" }],
		};
		const r = editLayout(o, clusters, stored, split(rows[4], rows[5]), "new");
		const l = layoutOf(r);
		expect(l.cuts).toEqual([
			{ before: rows[0], by: "" },
			{ before: rows[1], by: "old" },
			// the edit's own: a cut in run 0, run 1 materialized (marker + cut)
			{ before: rows[4], by: "new" },
			{ before: rows[5], by: "new" },
			{ before: rows[6], by: "new" },
		]);
		expect(l.joins).toEqual([{ after: rows[4], before: rows[5], by: "new" }]);
	});

	it("a no-op edit on a valid layout reports changed false", () => {
		const { clusters, o, rows } = fixture();
		const l = layoutOf(
			editLayout(o, clusters, null, split(rows[1], rows[1]), "h"),
		);
		const r = editLayout(o, clusters, l, split(rows[1], rows[1]), "h2");
		expect(r).toEqual({ ok: true, layout: l, changed: false });
	});

	it("refuses when the file's clusters share a key", () => {
		const { rows } = fixture();
		const dup = [
			cluster("D", 1, ["a"], 1, ["b"]),
			cluster("D", 9, ["a"], 9, ["b"]),
		];
		const r = editLayout(
			orderedRows(dup),
			dup,
			null,
			split(rows[0], rows[0]),
			"h",
		);
		expect(r.ok).toBe(false);
	});
});
