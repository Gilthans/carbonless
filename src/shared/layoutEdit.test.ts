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
/** A stored cut as "o:n" (its first removed and added lines after it). */
const cutKeys = (l: StoredLayout) => l.cuts.map((c) => `${c.o}:${c.n}`);
/** Each layout cluster's rows, as row keys in the layout's order. */
const shown = (
	clusters: readonly Cluster[],
	l: unknown,
	order?: Parameters<typeof fileLayout>[2],
): string[][] => {
	const layout = fileLayout(clusters, l, order);
	const o = orderedRows(clusters, order);
	const of = applyLayout(o, l);
	const out: string[][] = [];
	of.order.forEach((i, k) => {
		if (of.starts.includes(k)) out.push([]);
		out[out.length - 1]?.push(rowKey(o.rows[i] as LayoutRow));
	});
	expect(out).toHaveLength(layout.clusters.length);
	return out;
};
const ids = (clusters: readonly Cluster[], l: StoredLayout | null) =>
	fileLayout(clusters, l).clusters.map((c) => c.id);

describe("editLayout", () => {
	it("split inside a default run stores the whole run's cuts", () => {
		const { clusters, o, rows } = fixture();
		const r = editLayout(o, clusters, null, split(rows[1], rows[1]), "h");
		const l = layoutOf(r);
		// Its edges and the default boundary (before o3 and n2).
		expect(cutKeys(l)).toEqual(["2:1", "3:1", "3:2"]);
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
		// The default boundary inside the pick is gone; its edges are cuts.
		expect(cutKeys(l)).toEqual(["3:1", "null:2"]);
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

	it("merge at a stored cut removes the cut; back at the defaults, nothing stored", () => {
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
		// Back to the default: nothing stored (undo, not a stack).
		expect(r).toEqual({ ok: true, layout: null, changed: true });
		expect(applyLayout(o, null).starts).toEqual([0, 3, 5]);
	});

	it("merging a fully merged run keeps it one cluster (marker only)", () => {
		const { clusters, o } = fixture();
		const merged = layoutOf(
			editLayout(o, clusters, null, { op: "merge", ids: ["o1", "o3"] }, "h"),
		);
		expect(cutKeys(merged)).toEqual(["1:1"]);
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
		fc.assert(
			fc.property(
				fileArb,
				fc.array(editArb, { maxLength: 10 }),
				(cs, edits) => {
					const o = orderedRows(cs);
					const n = o.rows.length;
					let stored: StoredLayout | null = null;
					for (const [isSplit, x, y] of edits) {
						const old = shown(cs, stored);
						let r: ReturnType<typeof editLayout>;
						let want: string[];
						let untouched: string[][];
						if (isSplit) {
							const flat = old.flat();
							const a = Math.min(x % n, y % n);
							const b = Math.max(x % n, y % n);
							want = flat.slice(a, b + 1);
							r = editLayout(
								o,
								cs,
								stored,
								split(
									at(fileLayout(cs, stored).order, a),
									at(fileLayout(cs, stored).order, b),
								),
								"h",
							);
							untouched = [];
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
							want = old.slice(lo, hi + 1).flat();
							untouched = [...old.slice(0, lo), ...old.slice(hi + 1)];
						}
						if (!r.ok) throw new Error(`valid edit refused: ${r.reason}`);
						const now = shown(cs, r.layout);
						// The pick is exactly one cluster; a merge leaves the others.
						expect(now.map((c) => [...c].sort().join(" "))).toContain(
							[...want].sort().join(" "),
						);
						for (const c of untouched) expect(now).toContainEqual(c);
						stored = r.layout;
						// every changed line in exactly one cluster
						expect(now.flat().sort()).toEqual(o.rows.map(rowKey).sort());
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
		// 2,100 one-row-pair runs: 2,000 stored joins plus a split that adds a cut.
		const huge = Array.from({ length: 2100 }, (_, i) =>
			cluster(`h${i}`, 10 + i * 3, ["x"], 10 + i * 3, ["y"]),
		);
		const ho = orderedRows(huge);
		const hr = ho.rows as LayoutRow[];
		const full: StoredLayout = {
			cuts: [],
			joins: Array.from({ length: 2000 }, (_, i) => ({
				after: at(hr, 2 * i + 1),
				before: at(hr, 2 * i + 2),
				by: "h",
			})),
		};
		expect(applyLayout(ho, full).valid.joins).toHaveLength(2000);
		// The last run's two rows: a split between them adds a cut.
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
		// Exactly 2,000 fits: the split removes a join and adds a cut.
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
				{ cuts: [{ o: null, n: 99, by: "x" }] },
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
				{ o: 2, n: 1, by: "old" },
				{ o: null, n: 777, by: "junk" },
				{ o: 1, n: 1, by: 5 },
			],
			joins: [{ after: ["o", 1], before: ["o", 9], by: "junk" }],
		};
		const r = editLayout(o, clusters, stored, split(rows[4], rows[5]), "new");
		const l = layoutOf(r);
		expect(l.cuts).toEqual([
			// run 0: the stored cut keeps its author, the marker goes (the run
			// has a boundary), the edit's own edge before n2
			{ o: 2, n: 1, by: "old" },
			{ o: null, n: 2, by: "new" },
			// run 1: its edge after o40
			{ o: null, n: 40, by: "new" },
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

/** A cluster of `n` edited lines: old a..a+n-1 → new b..b+n-1, each line a pair. */
const rewrite = (n: number, a: number, b: number): Cluster =>
	cluster(
		"R",
		a,
		Array.from({ length: n }, (_, i) => `const value${i} = compute(${i}, 1);`),
		b,
		Array.from({ length: n }, (_, i) => `const value${i} = compute(${i}, 2);`),
	);

/** The rows of a split's new cluster: the one holding `row`. */
const clusterWith = (rows: string[][], row: string) =>
	rows.find((c) => c.includes(row));

describe('exact splits (owner, 2026-12-07: "exactly what I see")', () => {
	it("five pairs, side-by-side rows 13–15: those rows, every pair intact", () => {
		const cs = [rewrite(5, 12, 12)];
		const o = orderedRows(cs);
		// The display order puts the block's removed lines first.
		expect(o.rows.map(rowKey)).toEqual([
			"o12",
			"o13",
			"o14",
			"o15",
			"o16",
			"n12",
			"n13",
			"n14",
			"n15",
			"n16",
		]);
		const l = layoutOf(
			editLayout(
				o,
				cs,
				null,
				{
					op: "split",
					rows: [
						["o", 13],
						["n", 13],
						["o", 14],
						["n", 14],
						["o", 15],
						["n", 15],
					],
					before: [
						["o", 12],
						["n", 12],
					],
				},
				"h",
			),
		);
		expect(shown(cs, l)).toEqual([
			["o12", "n12"],
			["o13", "o14", "o15", "n13", "n14", "n15"],
			["o16", "n16"],
		]);
	});

	it("five pairs, unified old 13–15: exactly as unified showed it", () => {
		const cs = [rewrite(5, 12, 12)];
		const o = orderedRows(cs);
		const want = [
			["o12"],
			["o13", "o14", "o15"],
			["o16", "n12", "n13", "n14", "n15", "n16"],
		];
		const rows = layoutOf(
			editLayout(
				o,
				cs,
				null,
				{
					op: "split",
					rows: [
						["o", 13],
						["o", 14],
						["o", 15],
					],
				},
				"h",
			),
		);
		expect(shown(cs, rows)).toEqual(want);
		const range = layoutOf(
			editLayout(o, cs, null, split(["o", 13], ["o", 15]), "h"),
		);
		expect(range).toEqual(rows);
		// New lines alone, then: [n13–14] out of the last cluster.
		const more = layoutOf(
			editLayout(
				o,
				cs,
				rows,
				{
					op: "split",
					rows: [
						["n", 13],
						["n", 14],
					],
				},
				"h",
			),
		);
		expect(shown(cs, more)).toEqual([
			["o12"],
			["o13", "o14", "o15"],
			["o16", "n12"],
			["n13", "n14"],
			["n15", "n16"],
		]);
	});

	it("unified with Ignore whitespace on: an unpicked side lands where the drawn rows showed it", () => {
		const cs = [rewrite(5, 12, 12)];
		const o = orderedRows(cs);
		// The `~` order drew new 12 above old 13: it stays above the pick,
		// though the order with the setting off shows it below.
		const l = layoutOf(
			editLayout(
				o,
				cs,
				null,
				{
					op: "split",
					rows: [
						["o", 13],
						["o", 14],
						["o", 15],
					],
					before: [
						["o", 12],
						["n", 12],
					],
					after: [
						["o", 16],
						["n", 13],
					],
				},
				"h",
			),
		);
		expect(shown(cs, l)).toEqual([
			["o12", "n12"],
			["o13", "o14", "o15"],
			["o16", "n13", "n14", "n15", "n16"],
		]);
	});

	it("side by side across hunks: the last hunk's unpicked side lands where the rows showed it", () => {
		// Hunk A (o1 → n1), hunk B (o40–41 → n40–41). With Ignore whitespace
		// on, B drew n40 first, then o40 beside its twin n41, then o41. A
		// pick from A's row to B's first row (n40 alone): B's removed lines
		// were drawn below the pick, so they stay out of it, though the
		// order with the setting off shows them before n40.
		const cs = [
			cluster("A", 1, ["a"], 1, ["b"]),
			cluster("B", 40, ["\tx", "y"], 40, ["z", "  x"]),
		];
		const o = orderedRows(cs);
		const edit: LayoutEdit = {
			op: "split",
			rows: [
				["o", 1],
				["n", 1],
				["n", 40],
			],
			before: [],
			after: [
				["o", 40],
				["n", 41],
			],
		};
		const rows = shown(cs, layoutOf(editLayout(o, cs, null, edit, "h")));
		expect(clusterWith(rows, "n40")?.sort()).toEqual(["n1", "n40", "o1"]);
		expect(clusterWith(rows, "o40")?.sort()).toEqual(["n41", "o40", "o41"]);
		// Without the hint, the order with the setting off decides.
		const { after: _after, ...plain } = edit as { after: LayoutRow[] };
		const guess = shown(
			cs,
			layoutOf(editLayout(o, cs, null, plain as LayoutEdit, "h")),
		);
		expect(clusterWith(guess, "n40")).toContain("o40");
	});

	it("a cut crossing the pick moves to its edge", () => {
		const cs = [rewrite(5, 12, 12)];
		const o = orderedRows(cs);
		// [o12 n12] [o13–16 n13–16], then pick old 12–14 alone: the
		// boundary after n12 crosses it (after on the new side, inside on
		// the old) and moves to its edge: n12 stays between.
		const first = layoutOf(
			editLayout(
				o,
				cs,
				null,
				{
					op: "split",
					rows: [
						["o", 12],
						["n", 12],
					],
				},
				"h",
			),
		);
		expect(shown(cs, first)).toEqual([
			["o12", "n12"],
			["o13", "o14", "o15", "o16", "n13", "n14", "n15", "n16"],
		]);
		const l = layoutOf(
			editLayout(
				o,
				cs,
				first,
				{
					op: "split",
					rows: [
						["o", 12],
						["o", 13],
						["o", 14],
					],
				},
				"h",
			),
		);
		expect(shown(cs, l)).toEqual([
			["o12", "o13", "o14"],
			["n12"],
			["o15", "o16", "n13", "n14", "n15", "n16"],
		]);
	});

	it("scratch #15: side-by-side rows of old 16–18 give exactly their lines", () => {
		// old 12–19 → new 19–23 with a reorder; the display order and the
		// side-by-side rows the page draws (qa2-report, section 1).
		const c = cluster(
			"S",
			12,
			Array.from({ length: 8 }, (_, i) => `old ${12 + i}`),
			19,
			Array.from({ length: 5 }, (_, i) => `new ${19 + i}`),
		);
		const display = [
			"o12",
			"o13",
			"o14",
			"o15",
			"o16",
			"n19",
			"o17",
			"n20",
			"n21",
			"o18",
			"o19",
			"n22",
			"n23",
		];
		const order: Parameters<typeof fileLayout>[2] = (rows) =>
			[...rows].sort((x, y) => {
				const k = (r: (typeof rows)[number]) =>
					r.kind === "line"
						? display.indexOf(
								r.line.kind === "del" ? `o${r.line.oldNo}` : `n${r.line.newNo}`,
							)
						: -1;
				return k(x) - k(y);
			});
		const cs = [c];
		const o = orderedRows(cs, order);
		expect(o.rows.map(rowKey)).toEqual(display);
		const picked: LayoutRow[] = [
			["o", 16],
			["o", 17],
			["n", 20],
			["n", 21],
			["o", 18],
			["n", 22],
		];
		const r = editLayout(
			o,
			cs,
			null,
			{
				op: "split",
				rows: picked,
				before: [
					["o", 15],
					["n", 19],
				],
			},
			"h",
		);
		const l = layoutOf(r);
		const rows = shown(cs, l, order);
		expect(clusterWith(rows, "o16")).toEqual([
			"o16",
			"o17",
			"n20",
			"n21",
			"o18",
			"n22",
		]);
		expect(rows).toEqual([
			["o12", "o13", "o14", "o15", "n19"],
			["o16", "o17", "n20", "n21", "o18", "n22"],
			["o19", "n23"],
		]);
		// Unified, old 16 to old 18 as shown: n19 sits between, so it's in.
		const unified = layoutOf(
			editLayout(o, cs, null, split(["o", 16], ["o", 18]), "h"),
		);
		expect(clusterWith(shown(cs, unified, order), "o16")).toEqual([
			"o16",
			"n19",
			"o17",
			"n20",
			"n21",
			"o18",
		]);
	});
});
