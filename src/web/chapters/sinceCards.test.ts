import { describe, expect, it } from "vitest";
import type { SincePiece } from "../../shared/pieces";
import type { DiffLine } from "../../shared/types";
import { lines } from "./modelFixture";
import { sinceCards } from "./sinceCards";
import type { SincePart } from "./sinceModel";

const ctx = (n: number): DiffLine => ({
	kind: "context",
	oldNo: n,
	newNo: n,
	text: `c${n}`,
});
const del = (oldNo: number, baseNo: number | null, key?: string): DiffLine => ({
	kind: "del",
	oldNo,
	baseNo,
	text: `d${oldNo}`,
	...(key ? { clusterKey: key } : {}),
});
const add = (n: number, key: string): DiffLine => ({
	kind: "add",
	newNo: n,
	text: `a${n}`,
	clusterKey: key,
});

// As sinceRuns.test.ts: k removes base rows 2-3 and adds 2-4.
const k = lines("k", 2, 2, 2, 3);
const hunk = {
	lines: [
		ctx(1),
		del(12, 2, "k"),
		del(13, 3, "k"),
		del(14, null, "k"),
		add(2, "k"),
		add(3, "k"),
		add(4, "k"),
		ctx(5),
		del(20, null),
		ctx(6),
	],
};
const pieces: SincePiece[] = [
	{
		hunk: 0,
		line: 1,
		key: "k",
		owns: [[0, 5]],
		old: [[12, 15]],
		new: [[2, 5]],
		rest: { old: [[14, 15]], new: [] },
	},
	{ hunk: 0, line: 8, owns: null, old: [[20, 21]], new: [], kind: "removed" },
];
const unit = { index: 0, path: "f", kind: "reworked" as const, lines: 1 };
const partA: SincePart = {
	chapter: "A",
	index: 0,
	path: "f",
	pieces: [{ key: "k", owns: [[0, 3]] }],
	whole: [],
	rests: [0],
	units: [{ ...unit, state: "unreviewed", open: 4 }],
};
const partB: SincePart = {
	chapter: "B",
	index: 0,
	path: "f",
	pieces: [{ key: "k", owns: [[3, 5]] }],
	whole: [1],
	rests: [],
	units: [{ ...unit, state: "unreviewed", open: 2 }],
};

const make = (page: SincePart[], read = true) =>
	sinceCards({
		parts: page,
		files: new Set([0]),
		partsOf: () => [partA, partB],
		clustersOf: () => [k],
		hunksOf: () => (read ? { hunks: [hunk], pieces } : undefined),
	});

describe("sinceCards", () => {
	it("a card per part, a file's second card as any other", () => {
		const c = make([partA, partB]);
		expect(c.cards.map((x) => x.id)).toEqual(["A:0", "B:0"]);
		expect(c.fileOf(c.cards[1]?.id as never)).toBe(0);
		expect(c.cards.every((x) => !x.gone)).toBe(true);
	});

	it("cardFor goes by side and line: the card that draws it, a file's second card included", () => {
		const c = make([partA, partB]);
		expect(c.cardFor(0)).toBe("A:0");
		// Removed lines by their base row.
		expect(c.cardFor(0, "LEFT", 2)).toBe("A:0");
		expect(c.cardFor(0, "LEFT", 3)).toBe("A:0");
		// Never by the since view's own oldNo.
		expect(c.cardFor(0, "LEFT", 12)).toBeUndefined();
		expect(c.cardFor(0, "RIGHT", 2)).toBe("A:0");
		expect(c.cardFor(0, "RIGHT", 3)).toBe("B:0");
		expect(c.cardFor(0, "RIGHT", 4)).toBe("B:0");
		// A context row: the first card that draws its hunk.
		expect(c.cardFor(0, "RIGHT", 1)).toBe("A:0");
		// No hunk holds it.
		expect(c.cardFor(0, "RIGHT", 40)).toBeUndefined();
		// Another file.
		expect(c.cardFor(1, "RIGHT", 2)).toBeUndefined();
	});

	it("a line behind an elsewhere row is not the page's; a context row of a drawn hunk is", () => {
		const c = make([partB]);
		expect(c.cardFor(0, "RIGHT", 2)).toBeUndefined();
		expect(c.cardFor(0, "LEFT", 2)).toBeUndefined();
		expect(c.cardFor(0, "RIGHT", 3)).toBe("B:0");
		expect(c.cardFor(0, "RIGHT", 5)).toBe("B:0");
	});

	it("while the hunks are unread a line answers the file's first card", () => {
		expect(make([partB, partA], false).cardFor(0, "RIGHT", 2)).toBe("B:0");
	});

	it("a Find hit on a removed line goes by its baseNo; one only the compared patch set had, by the line", () => {
		const c = make([partA, partB]);
		expect(c.cardOfHit({ index: 0, side: "LEFT", line: 12, col: 0 })).toBe(
			"A:0",
		);
		// The rest A carries (no baseNo).
		expect(c.cardOfHit({ index: 0, side: "LEFT", line: 14, col: 0 })).toBe(
			"A:0",
		);
		// The since-only piece B holds whole.
		expect(c.cardOfHit({ index: 0, side: "LEFT", line: 20, col: 0 })).toBe(
			"B:0",
		);
		expect(c.cardOfHit({ index: 0, side: "RIGHT", line: 4, col: 0 })).toBe(
			"B:0",
		);
		expect(c.cardOfHit({ index: 0, side: "path", line: 0, col: 0 })).toBe(
			"A:0",
		);
		// On B's page alone A's removed line is elsewhere.
		expect(
			make([partB]).cardOfHit({ index: 0, side: "LEFT", line: 12, col: 0 }),
		).toBeUndefined();
	});
});
