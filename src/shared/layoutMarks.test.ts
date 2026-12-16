import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { orderedRows } from "./displayOrder";
import { editLayout, fileLayout, type LayoutEdit } from "./layout";
import { layoutChanges, layoutViews, unitClusters } from "./layoutMarks";
import {
	contains,
	fromIndexes,
	intersect,
	type LineRanges,
	normalize,
	size,
	subtract,
	union,
} from "./lineRanges";
import { changeFor, marksOf } from "./pieces";
import { withoutWhitespaceOnly } from "./progress";
import type { Cluster, ClusterView, FileView, StoredLayout } from "./types";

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

/** A: 4 removed lines (rows o1..o4); B: 2 added lines far below (n40, n41). */
const snapshot = (): Cluster[] => [
	cluster("A", 1, ["a1", "a2", "a3", "a4"], 1, []),
	cluster("B", 50, [], 40, ["b1", "b2"]),
];

const unmarked = (c: Cluster): ClusterView => ({ ...c, state: "unreviewed" });

/** A stored layout from edits, applied one after another. */
function layoutOf(clusters: Cluster[], edits: LayoutEdit[]): StoredLayout {
	const o = orderedRows(clusters);
	let stored: StoredLayout | null = null;
	for (const edit of edits) {
		const r = editLayout(o, clusters, stored, edit, "human");
		if (!r.ok) throw new Error(r.reason);
		stored = r.layout;
	}
	if (!stored) throw new Error("no layout");
	return stored;
}

/** A cut between A's second and third line. */
const splitA = (clusters: Cluster[]) =>
	layoutOf(clusters, [
		{
			op: "split",
			from: ["o", 1],
			to: ["o", 2],
		},
	]);
/** A and B joined into one layout cluster. */
const mergeAB = (clusters: Cluster[]) =>
	layoutOf(clusters, [{ op: "merge", ids: ["o1", "n40"] }]);

const fileOf = (clusters: ClusterView[], layout?: StoredLayout) => ({
	clusters,
	...(layout ? { layout } : {}),
});

describe("layoutViews", () => {
	it("no layout: null, and unitClusters is the file's clusters", () => {
		const clusters = snapshot().map(unmarked);
		expect(layoutViews(fileOf(clusters))).toBeNull();
		expect(unitClusters(fileOf(clusters))).toBe(clusters);
	});

	it("a part's lines take its whole cluster's marks", () => {
		const snap = snapshot();
		const [a, b] = snap as [Cluster, Cluster];
		const clusters: ClusterView[] = [
			{ ...a, state: "unreviewed", reviewedLines: [[0, 2]] },
			unmarked(b),
		];
		const lvs = layoutViews(fileOf(clusters, splitA(snap)));
		expect(lvs?.map((lv) => lv.cluster.parts)).toEqual([
			[{ key: "A", lines: [[0, 2]] }],
			[{ key: "A", lines: [[2, 4]] }],
			[{ key: "B", lines: [[0, 2]] }],
		]);
		expect(lvs?.map((lv) => lv.view.state)).toEqual([
			"reviewed",
			"unreviewed",
			"unreviewed",
		]);
		expect(lvs?.[1]?.view.reviewedLines).toBeUndefined();
		expect(lvs?.map((lv) => lv.view.key)).toEqual([
			"layout:o1",
			"layout:o3",
			"layout:n40",
		]);
		expect(lvs?.map((lv) => lv.view.lines)).toEqual([2, 2, 2]);
	});

	it("merged reviewed + unreviewed reads partly reviewed", () => {
		const snap = snapshot();
		const [a, b] = snap as [Cluster, Cluster];
		const clusters: ClusterView[] = [{ ...a, state: "reviewed" }, unmarked(b)];
		const [lv, ...rest] = layoutViews(fileOf(clusters, mergeAB(snap))) ?? [];
		expect(rest).toEqual([]);
		expect(lv?.view.state).toBe("unreviewed");
		expect(lv?.view.reviewedLines).toEqual([[0, 4]]);
		expect(lv?.view.crossedLines).toBeUndefined();
		expect(lv?.view.lines).toBe(6);
		expect(lv?.parts.map((p) => [p.whole.key, p.lines])).toEqual([
			["A", [[0, 4]]],
			["B", [[0, 2]]],
		]);
	});

	it("reviewed when every line is, or crossed off with one reviewed; crossed off when every line is crossed", () => {
		const snap = snapshot();
		const [a, b] = snap as [Cluster, Cluster];
		const merged = mergeAB(snap);
		const view = (ca: ClusterView, cb: ClusterView) =>
			layoutViews(fileOf([ca, cb], merged))?.[0]?.view;
		const r = view({ ...a, state: "reviewed" }, { ...b, state: "reviewed" });
		expect(r?.state).toBe("reviewed");
		expect(r?.crossedLines).toBeUndefined();
		const mixed = view(
			{ ...a, state: "reviewed" },
			{ ...b, state: "crossed-off", reason: "gen" },
		);
		expect(mixed?.state).toBe("reviewed");
		expect(mixed?.crossedLines).toEqual([[4, 6]]);
		expect(mixed?.reason).toBeUndefined();
		const crossed = view(
			{ ...a, state: "crossed-off", reason: "gen" },
			{ ...b, state: "crossed-off", reason: "gen" },
		);
		expect(crossed?.state).toBe("crossed-off");
		expect(crossed?.reason).toBe("gen");
		const twoReasons = view(
			{ ...a, state: "crossed-off", reason: "gen" },
			{ ...b, state: "crossed-off", reason: "vendored" },
		);
		expect(twoReasons?.state).toBe("crossed-off");
		expect(twoReasons?.reason).toBeUndefined();
		// Crossed by lines: crossed off, but no whole part gives a reason.
		const byLines = view(
			{ ...a, state: "crossed-off", reason: "gen" },
			{ ...b, state: "unreviewed", crossedLines: [[0, 2]] },
		);
		expect(byLines?.state).toBe("crossed-off");
		expect(byLines?.reason).toBeUndefined();
	});

	it("carried only when every part's cluster is wholly carried from one patch set under one rule", () => {
		const snap = snapshot();
		const [a, b] = snap as [Cluster, Cluster];
		const merged = mergeAB(snap);
		const carried = { from: 1, rule: "exact" as const };
		const view = (ca: ClusterView, cb: ClusterView) =>
			layoutViews(fileOf([ca, cb], merged))?.[0]?.view;
		expect(
			view(
				{ ...a, state: "reviewed", carried },
				{ ...b, state: "reviewed", carried },
			)?.carried,
		).toEqual(carried);
		expect(
			view({ ...a, state: "reviewed", carried }, { ...b, state: "reviewed" })
				?.carried,
		).toBeUndefined();
		expect(
			view(
				{ ...a, state: "reviewed", carried },
				{ ...b, state: "reviewed", carried: { from: 2, rule: "exact" } },
			)?.carried,
		).toBeUndefined();
		// A part of a wholly carried cluster: its lines were carried too.
		const split = splitA(snap);
		const first = layoutViews(
			fileOf([{ ...a, state: "reviewed", carried }, unmarked(b)], split),
		)?.[0]?.view;
		expect(first?.state).toBe("reviewed");
		expect(first?.carried).toEqual(carried);
	});
});

describe("layoutChanges", () => {
	it("toggle writes per part, never past its lines", () => {
		const snap = snapshot();
		const [a, b] = snap as [Cluster, Cluster];
		// A has its lines 2..4 reviewed, B its line 1 crossed off.
		const clusters: ClusterView[] = [
			{ ...a, state: "unreviewed", reviewedLines: [[2, 4]] },
			{ ...b, state: "unreviewed", crossedLines: [[1, 2]] },
		];
		// Layout cluster: A's lines 0..2 then B (split A, join A's tail to B).
		const stored = layoutOf(snap, [
			{ op: "split", from: ["o", 1], to: ["o", 2] },
			{ op: "merge", ids: ["o3", "n40"] },
		]);
		const lvs = layoutViews(fileOf(clusters, stored)) ?? [];
		const lv = lvs.find((x) => x.parts.length === 2);
		expect(lv?.parts.map((p) => [p.whole.key, p.lines])).toEqual([
			["A", [[2, 4]]],
			["B", [[0, 2]]],
		]);
		// A's part is reviewed, B's isn't: the whole is unreviewed.
		expect(lv?.view.state).toBe("unreviewed");
		const changes = layoutChanges(lv as NonNullable<typeof lv>, "toggle");
		const [ca, cb] = clusters as [ClusterView, ClusterView];
		const partA: LineRanges = [[2, 4]];
		const partB: LineRanges = [[0, 2]];
		expect(changes).toEqual([
			changeFor(
				ca,
				union(marksOf(ca).reviewed, partA),
				subtract(marksOf(ca).crossed, partA),
			),
			changeFor(
				cb,
				union(marksOf(cb).reviewed, partB),
				subtract(marksOf(cb).crossed, partB),
			),
		]);
		// Nothing outside each part's lines and its old marks is reviewed.
		for (const ch of changes) {
			const whole = clusters.find((c) => c.key === ch.key) as ClusterView;
			const part = lv?.parts.find((p) => p.whole.key === ch.key)
				?.lines as LineRanges;
			const reviewed =
				ch.state === "reviewed"
					? [[0, whole.lines] as [number, number]]
					: (ch.reviewedLines ?? []);
			expect(contains(union(part, marksOf(whole).reviewed), reviewed)).toBe(
				true,
			);
		}
		// A's lines 0..2 are in another layout cluster: never marked here.
		const ofA = changes.find((c) => c.key === "A");
		expect(ofA).toEqual({
			key: "A",
			state: "unreviewed",
			reviewedLines: [[2, 4]],
		});
	});

	it("a partly crossed-off layout cluster's box crosses off the rest of its lines, never reviews (CAR-513)", () => {
		const snap = snapshot();
		const [a, b] = snap as [Cluster, Cluster];
		// A crossed off whole, B's line 0 crossed off: A and B joined, only
		// cross-offs among the layout cluster's marks.
		const clusters: ClusterView[] = [
			{ ...a, state: "crossed-off" },
			{ ...b, state: "unreviewed", crossedLines: [[0, 1]] },
		];
		const lv = layoutViews(fileOf(clusters, mergeAB(snap)))?.find(
			(x) => x.parts.length === 2,
		);
		expect(lv?.view.state).toBe("unreviewed");
		expect(lv?.view.reviewedLines).toBeUndefined();
		const changes = layoutChanges(lv as NonNullable<typeof lv>, "toggle");
		expect(changes).toEqual([
			{ key: "A", state: "crossed-off" },
			{ key: "B", state: "crossed-off" },
		]);
	});

	it("untick a reviewed layout cluster unmarks only its lines", () => {
		const snap = snapshot();
		const [a, b] = snap as [Cluster, Cluster];
		const clusters: ClusterView[] = [
			{ ...a, state: "reviewed" },
			{ ...b, state: "reviewed" },
		];
		const lvs = layoutViews(fileOf(clusters, splitA(snap))) ?? [];
		const second = lvs[1];
		expect(second?.view.state).toBe("reviewed");
		expect(
			layoutChanges(second as NonNullable<typeof second>, "toggle"),
		).toEqual([{ key: "A", state: "unreviewed", reviewedLines: [[0, 2]] }]);
	});

	it("crossOff mirrors crossOffChange per part", () => {
		const snap = snapshot();
		const [a, b] = snap as [Cluster, Cluster];
		const clusters: ClusterView[] = [
			{ ...a, state: "unreviewed", reviewedLines: [[0, 1]] },
			unmarked(b),
		];
		const lvs = layoutViews(fileOf(clusters, splitA(snap))) ?? [];
		const first = lvs[0] as NonNullable<(typeof lvs)[0]>;
		const ca = clusters[0] as ClusterView;
		const part: LineRanges = [[0, 2]];
		const crossing = layoutChanges(first, "crossOff");
		expect(crossing).toEqual([
			changeFor(
				ca,
				subtract(marksOf(ca).reviewed, part),
				union(marksOf(ca).crossed, part),
			),
		]);
		expect(crossing).toEqual([
			{ key: "A", state: "unreviewed", crossedLines: [[0, 2]] },
		]);
		// Crossed off: crossing again undoes it, on its lines only.
		const crossedA: ClusterView = { ...a, state: "crossed-off" };
		const again = layoutViews(
			fileOf([crossedA, unmarked(b)], splitA(snap)),
		)?.[0];
		expect(again?.view.state).toBe("crossed-off");
		expect(
			layoutChanges(again as NonNullable<typeof again>, "crossOff"),
		).toEqual([
			changeFor(crossedA, [], subtract(marksOf(crossedA).crossed, part)),
		]);
	});
});

describe("split and merge change no mark (property)", () => {
	const snap = [
		cluster("A", 1, ["a1", "a2", "a3"], 1, ["x1", "x2"]),
		cluster("B", 20, ["b1"], 18, ["y1", "y2", "y3"]),
		cluster("C", 60, [], 58, ["c1", "c2"], { whitespaceOnly: true }),
	];
	const rows = orderedRows(snap).rows;
	const rowArb = fc.oneof(
		fc.constantFrom(...rows),
		fc.tuple(fc.constantFrom("o", "n", "x"), fc.integer({ min: -3, max: 80 })),
	);
	const layoutArb = fc.record({
		// Two-sided cuts: a side's line (of any run), its end, or junk.
		cuts: fc.array(
			fc.record({
				o: fc.oneof(
					fc.constant(null),
					fc.constantFrom(...rows.filter((r) => r[0] === "o").map((r) => r[1])),
					fc.integer({ min: -3, max: 80 }),
				),
				n: fc.oneof(
					fc.constant(null),
					fc.constantFrom(...rows.filter((r) => r[0] === "n").map((r) => r[1])),
					fc.integer({ min: -3, max: 80 }),
				),
				by: fc.constant("h"),
			}),
			{ maxLength: 8 },
		),
		joins: fc.array(
			fc.record({ after: rowArb, before: rowArb, by: fc.constant("h") }),
			{ maxLength: 4 },
		),
	});
	const marksArb = (c: Cluster) =>
		fc.oneof(
			fc.constant<ClusterView>({ ...c, state: "unreviewed" }),
			fc.constant<ClusterView>({ ...c, state: "reviewed" }),
			fc.constant<ClusterView>({ ...c, state: "crossed-off", reason: "r" }),
			fc
				.tuple(
					fc.subarray([...Array(c.lines).keys()]),
					fc.subarray([...Array(c.lines).keys()]),
				)
				.map(([r, x]): ClusterView => {
					const reviewed = fromIndexes(r);
					const crossed = subtract(fromIndexes(x), reviewed);
					return {
						...c,
						state: "unreviewed",
						...(reviewed.length ? { reviewedLines: reviewed } : {}),
						...(crossed.length ? { crossedLines: crossed } : {}),
					};
				}),
		);

	it("leaves file.clusters as they were; a view's marked lines are its parts' marks", () => {
		let custom = 0;
		fc.assert(
			fc.property(
				layoutArb,
				fc.tuple(...snap.map(marksArb)),
				(stored, marked) => {
					const clusters = [...marked];
					const before = structuredClone(clusters);
					const file = fileOf(clusters, stored as unknown as StoredLayout);
					const lvs = layoutViews(file);
					const units = unitClusters(file);
					expect(clusters).toEqual(before);
					expect(
						fileLayout(snap, stored).clusters.reduce((n, c) => n + c.lines, 0),
					).toBe(snap.reduce((n, c) => n + c.lines, 0));
					if (!lvs) {
						expect(units).toBe(clusters);
						return;
					}
					custom++;
					expect(units.map((u) => u.key)).toEqual(lvs.map((l) => l.view.key));
					// Each cluster's parts tile its lines: [0, lines), none twice.
					for (const c of clusters) {
						const parts = lvs.flatMap((lv) =>
							lv.parts.filter((p) => p.whole.key === c.key),
						);
						const total = parts.reduce((n, p) => n + size(p.lines), 0);
						expect(total).toBe(c.lines);
						expect(normalize(parts.flatMap((p) => p.lines))).toEqual(
							c.lines > 0 ? [[0, c.lines]] : [],
						);
					}
					for (const lv of lvs) {
						let offset = 0;
						const vm = marksOf(lv.view);
						for (const p of lv.parts) {
							const wm = marksOf(p.whole);
							const idx = [
								...p.lines.flatMap(([s, e]) =>
									Array.from({ length: e - s }, (_, i) => s + i),
								),
							];
							idx.forEach((line, k) => {
								const v: LineRanges = [[offset + k, offset + k + 1]];
								const w: LineRanges = [[line, line + 1]];
								// A view line reads reviewed only if its line is.
								expect(contains(vm.reviewed, v)).toBe(contains(wm.reviewed, w));
								if (!contains(wm.reviewed, w)) {
									expect(contains(vm.crossed, v)).toBe(contains(wm.crossed, w));
								}
							});
							offset += idx.length;
						}
						expect(offset).toBe(lv.view.lines);
						// Ticking it writes only within its parts' lines.
						for (const action of ["toggle", "crossOff"] as const) {
							for (const ch of layoutChanges(lv, action)) {
								const p = lv.parts.find((x) => x.whole.key === ch.key);
								expect(p).toBeDefined();
								const whole = p?.whole as ClusterView;
								const lines = p?.lines as LineRanges;
								const after = marksOf({
									...whole,
									state: ch.state,
									reviewedLines: ch.reviewedLines,
									crossedLines: ch.crossedLines,
								});
								const was = marksOf(whole);
								const outside = (r: LineRanges) => subtract(r, lines);
								expect(outside(after.reviewed)).toEqual(outside(was.reviewed));
								expect(outside(after.crossed)).toEqual(outside(was.crossed));
								expect(intersect(after.reviewed, after.crossed)).toEqual([]);
							}
						}
					}
				},
			),
			{ numRuns: 300 },
		);
		// Not vacuous: most runs store a layout that takes effect.
		expect(custom).toBeGreaterThan(100);
	});
});

describe("filtered files (Ignore whitespace)", () => {
	it("a layout is read over the full clusters; the filtered file drops whitespace-only parts", () => {
		const snap = [
			cluster("A", 1, ["a1", "a2"], 1, []),
			cluster("W", 30, [], 29, ["w1"], { whitespaceOnly: true }),
			cluster("B", 60, [], 58, ["b1", "b2"]),
		];
		// One layout cluster of A + W; W alone would be whitespace-only.
		const stored = layoutOf(snap, [{ op: "merge", ids: ["o1", "n29"] }]);
		const file = {
			index: 0,
			path: "f.ts",
			status: "modified",
			binary: false,
			submodule: false,
			additions: 1,
			deletions: 1,
			clusters: snap.map(unmarked),
			layout: stored,
			done: false,
			reviewed: false,
			crossedOff: false,
		} as FileView;
		const full = layoutViews(file) ?? [];
		expect(full.map((lv) => lv.cluster.parts.map((p) => p.key))).toEqual([
			["A", "W"],
			["B"],
		]);
		const shown = withoutWhitespaceOnly(file);
		expect(shown.layout).toBe(stored);
		const lvs = layoutViews(shown) ?? [];
		expect(lvs.map((lv) => lv.parts.map((p) => p.whole.key))).toEqual([
			["A"],
			["B"],
		]);
		expect(lvs.map((lv) => lv.view.key)).toEqual(["layout:o1", "layout:n58"]);
	});
});

describe("memo (ruling PF5)", () => {
	it("a re-marked copy of the same snapshot reads the layout from the same snapshot clusters", () => {
		const snap = snapshot();
		const stored = splitA(snap);
		const once = layoutViews(fileOf(snap.map(unmarked), stored));
		const again = layoutViews(
			fileOf(
				snap.map((c): ClusterView => ({ ...c, state: "reviewed" })),
				stored,
			),
		);
		expect(once?.[0]?.cluster).toBe(again?.[0]?.cluster);
		expect(again?.[0]?.view.state).toBe("reviewed");
	});

	it("the same file object gives the same views", () => {
		const file = fileOf(snapshot().map(unmarked), splitA(snapshot()));
		expect(layoutViews(file)).toBe(layoutViews(file));
		expect(unitClusters(file)).toBe(unitClusters(file));
	});
});
