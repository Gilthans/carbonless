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
const cut = (before: LayoutRow, by = "h") => ({ before, by });
const join = (after: LayoutRow, before: LayoutRow, by = "h") => ({
	after,
	before,
	by,
});

describe("carryLayout (CAR-240, spec 'Carry')", () => {
	it("identity carry keeps every valid entry", () => {
		const stored: StoredLayout = {
			cuts: [cut(["n", 10]), cut(["n", 11], "claude")],
			joins: [join(["n", 12], ["n", 20], "claude")],
		};
		expect(carryLayout(stored, IDENT, source())).toEqual(stored);
	});

	it("a cut whose row was edited since drops", () => {
		// Line 11 rewritten between the heads: no image.
		const map: LayoutMap = {
			...IDENT,
			head: [{ oldStart: 11, oldCount: 1, newStart: 11, newCount: 1 }],
		};
		const stored = { cuts: [cut(["n", 11]), cut(["n", 12])], joins: [] };
		expect(carryLayout(stored, map, source())).toEqual({
			cuts: [cut(["n", 12])],
			joins: [],
		});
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
			carryLayout({ cuts: [cut(["n", 11], "claude")], joins: [] }, map, target),
		).toEqual({ cuts: [cut(["n", 13], "claude")], joins: [] });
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
			),
		).toBeNull();
	});

	it("a removed row maps by the bases", () => {
		// Removed lines 5–6; the new base has three lines more above them.
		const from = { cuts: [cut(["o", 6])], joins: [] };
		const map: LayoutMap = {
			...IDENT,
			// The heads moved too, by other lines: an "o" row never reads them.
			head: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 7 }],
			base: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 3 }],
		};
		const target = orderedRows([cluster("D", 8, 2, 7, 1)]);
		expect(carryLayout(from, map, target)).toEqual({
			cuts: [cut(["o", 9])],
			joins: [],
		});
	});

	it("all dropped → null", () => {
		const target = orderedRows([cluster("D", 5, 2, 4, 1)]);
		const stored = {
			cuts: [cut(["o", 6]), cut(["n", 4])],
			joins: [],
		};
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
				target,
			),
		).toBeNull();
		// Nothing maps onto a changed row of the target.
		expect(
			carryLayout(stored, IDENT, orderedRows([cluster("E", 30, 1, 30, 1)])),
		).toBeNull();
	});

	it("junk entries carry nothing, never throw", () => {
		const junk = {
			cuts: [{ before: ["x", 1] }, { before: ["n", -3] }, null],
			joins: [{ after: ["n", 10] }],
		} as unknown as StoredLayout;
		expect(carryLayout(junk, IDENT, source())).toBeNull();
	});
});
