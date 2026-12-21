import { describe, expect, it } from "vitest";
import { orderedRows } from "./displayOrder";
import {
	carryLayout,
	type LayoutMap,
	type LayoutRow,
	type StoredLayout,
} from "./layout";
import type { Cluster } from "./types";

/** A lines cluster of its own git hunk. */
const cluster = (
	key: string,
	oldStart: number,
	oldCount: number,
	newStart: number,
	newCount: number,
): Cluster => ({
	key,
	kind: "lines",
	label: "",
	oldStart,
	oldCount,
	newStart,
	newCount,
	removed: Array.from({ length: oldCount }, (_, i) => `old ${oldStart + i}`),
	added: Array.from({ length: newCount }, (_, i) => `new ${newStart + i}`),
	lines: oldCount + newCount,
});

/** Added lines 10–12 and 20–21: two runs with a gap between. */
const source = () =>
	orderedRows([cluster("X", 9, 0, 10, 3), cluster("Y", 17, 0, 20, 2)]);

const IDENT: LayoutMap = { fromPath: "a.ts", head: null, base: null };
/** A two-sided cut: the first removed and added lines after it (null: none). */
const cut = (o: number | null, n: number | null, by = "h") => ({ o, n, by });
const join = (after: LayoutRow, before: LayoutRow, by = "h") => ({
	after,
	before,
	by,
});

describe("carryLayout (CAR-240, spec 'Carry')", () => {
	it("identity carry keeps every valid entry", () => {
		const stored: StoredLayout = {
			cuts: [cut(null, 11, "claude"), cut(null, 21)],
			joins: [join(["n", 12], ["n", 20], "claude")],
		};
		expect(carryLayout(stored, IDENT, source(), source())).toEqual(stored);
	});

	it("a cut whose line after it was edited since drops; the run stays the reviewer's", () => {
		// Line 11 rewritten between the heads: no image.
		const map: LayoutMap = {
			...IDENT,
			head: [{ oldStart: 11, oldCount: 1, newStart: 11, newCount: 1 }],
		};
		const stored = { cuts: [cut(null, 11), cut(null, 12)], joins: [] };
		expect(carryLayout(stored, map, source(), source())).toEqual({
			cuts: [cut(null, 12)],
			joins: [],
		});
		// Its only cut dropped: its marker, so it stays one cluster.
		expect(
			carryLayout(
				{ cuts: [cut(null, 11, "claude")], joins: [] },
				map,
				source(),
				source(),
			),
		).toEqual({ cuts: [cut(null, 10, "claude")], joins: [] });
	});

	it("a layout carries across a renamed file: the map's fromPath differs, the lines map the same (CAR-455)", () => {
		// PS1 at a.ts; PS2 at b.ts, two lines inserted at the top and line 20
		// elsewhere edited (not a cut line).
		const map: LayoutMap = {
			fromPath: "a.ts",
			head: [
				{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 },
				{ oldStart: 25, oldCount: 1, newStart: 27, newCount: 1 },
			],
			base: null,
		};
		const target = orderedRows([
			cluster("N", 0, 0, 1, 2),
			cluster("X", 9, 0, 12, 3),
			cluster("Y", 17, 0, 22, 2),
		]);
		expect(
			carryLayout(
				{ cuts: [cut(null, 11, "claude"), cut(null, 21)], joins: [] },
				map,
				target,
				source(),
			),
		).toEqual({
			cuts: [cut(null, 13, "claude"), cut(null, 23)],
			joins: [],
		});
	});

	it("across a rename, a cut whose first line after it changed drops to the run's marker; no line lost or invented (CAR-455)", () => {
		const map: LayoutMap = {
			fromPath: "a.ts",
			head: [{ oldStart: 11, oldCount: 1, newStart: 11, newCount: 1 }],
			base: null,
		};
		const carried = carryLayout(
			{ cuts: [cut(null, 11, "claude")], joins: [] },
			map,
			source(),
			source(),
		);
		// The run keeps its place as one cluster (marker), no cut invented.
		expect(carried).toEqual({ cuts: [cut(null, 10, "claude")], joins: [] });
	});

	it("a cut moves with inserted lines above", () => {
		const map: LayoutMap = {
			...IDENT,
			head: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 }],
		};
		const target = orderedRows([
			cluster("N", 0, 0, 1, 2),
			cluster("X", 9, 0, 12, 3),
			cluster("Y", 17, 0, 22, 2),
		]);
		expect(
			carryLayout(
				{ cuts: [cut(null, 11, "claude")], joins: [] },
				map,
				target,
				source(),
			),
		).toEqual({ cuts: [cut(null, 13, "claude")], joins: [] });
	});

	it("a two-sided cut: a removed line maps by the bases, an added one by the heads", () => {
		// Removed 5–6, added 4: the cut after o5 and n4.
		const from = orderedRows([cluster("S", 5, 2, 4, 1)]);
		const map: LayoutMap = {
			...IDENT,
			head: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 3 }],
			base: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 3 }],
		};
		const target = orderedRows([cluster("D", 8, 2, 7, 1)]);
		expect(
			carryLayout({ cuts: [cut(6, null)], joins: [] }, map, target, from),
		).toEqual({ cuts: [cut(9, null)], joins: [] });
		// The heads moved its added side elsewhere: it no longer separates
		// the same lines, so it drops (the run keeps its marker).
		const moved: LayoutMap = {
			...map,
			head: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 7 }],
		};
		expect(
			carryLayout({ cuts: [cut(6, null)], joins: [] }, moved, target, from),
		).toEqual({ cuts: [cut(8, 7)], joins: [] });
	});

	it("an added line inserted inside a cluster stays on its side of the cut", () => {
		// old 1–3 → new 1–3, cut after o1 and n1–2; the new head adds a line
		// at 2: the new side's first line after (n3) is n4 now.
		const from = orderedRows([cluster("A", 1, 3, 1, 3)]);
		const map: LayoutMap = {
			...IDENT,
			head: [{ oldStart: 1, oldCount: 0, newStart: 2, newCount: 1 }],
		};
		const target = orderedRows([cluster("A", 1, 3, 1, 4)]);
		expect(
			carryLayout({ cuts: [cut(2, 3)], joins: [] }, map, target, from),
		).toEqual({ cuts: [cut(2, 4)], joins: [] });
	});

	it("join that would span new lines drops", () => {
		// A line added at 15 in the new head, changed there too: a run of its
		// own between the two the join named.
		const map: LayoutMap = {
			...IDENT,
			head: [{ oldStart: 14, oldCount: 0, newStart: 15, newCount: 1 }],
		};
		const target = orderedRows([
			cluster("X", 9, 0, 10, 3),
			cluster("N", 13, 0, 15, 1),
			cluster("Y", 17, 0, 21, 2),
		]);
		expect(
			carryLayout(
				{ cuts: [], joins: [join(["n", 12], ["n", 20])] },
				map,
				target,
				source(),
			),
		).toBeNull();
	});

	it("join kept when both rows stay adjacent across a gap", () => {
		// The line added at 15 came with the base: unchanged in the target's
		// diff, so the two runs still have only a gap between them.
		const map: LayoutMap = {
			...IDENT,
			head: [{ oldStart: 14, oldCount: 0, newStart: 15, newCount: 1 }],
		};
		const target = orderedRows([
			cluster("X", 9, 0, 10, 3),
			cluster("Y", 18, 0, 21, 2),
		]);
		expect(
			carryLayout(
				{ cuts: [], joins: [join(["n", 12], ["n", 20], "claude")] },
				map,
				target,
				source(),
			),
		).toEqual({ cuts: [], joins: [join(["n", 12], ["n", 21], "claude")] });
	});

	it("a join whose rows map but are no longer split by a gap drops", () => {
		// The lines between them became changed lines of one run.
		const target = orderedRows([cluster("Z", 9, 0, 10, 12)]);
		expect(
			carryLayout(
				{ cuts: [], joins: [join(["n", 12], ["n", 20])] },
				IDENT,
				target,
				source(),
			),
		).toBeNull();
	});

	it("all dropped → null", () => {
		const from = orderedRows([cluster("D", 5, 2, 4, 1)]);
		const stored = { cuts: [cut(6, 4)], joins: [] };
		// The base file is new in the target base: no removed line maps; the
		// added line maps onto an unchanged one.
		expect(
			carryLayout(
				stored,
				{
					...IDENT,
					base: "none",
					head: [{ oldStart: 4, oldCount: 1, newStart: 4, newCount: 1 }],
				},
				from,
				from,
			),
		).toBeNull();
		// Nothing maps onto a changed row of the target.
		expect(
			carryLayout(
				stored,
				IDENT,
				orderedRows([cluster("E", 30, 1, 30, 1)]),
				from,
			),
		).toBeNull();
	});

	it("junk entries carry nothing, never throw", () => {
		const junk = {
			cuts: [{ before: ["x", 1] }, { o: "n", n: -3 }, null],
			joins: [{ after: ["n", 10] }],
		} as unknown as StoredLayout;
		expect(carryLayout(junk, IDENT, source(), source())).toBeNull();
	});
});
