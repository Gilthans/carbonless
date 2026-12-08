import { describe, expect, it, vi } from "vitest";
import type { SincePiece } from "../../shared/pieces";
import type { ClusterView, SinceMark } from "../../shared/types";
import { pieceMark } from "./pieceMark";

/*
 * A since piece that shows its cluster's lines and lines none of them (a
 * removed line the compared patch set added: `rest`, CAR-429) reads
 * reviewed only when both are marked, and its box marks both as one.
 */
const whole: ClusterView = {
	key: "k",
	kind: "lines",
	oldStart: 1,
	oldCount: 0,
	newStart: 3,
	newCount: 2,
	removed: [],
	added: ["a", "b"],
	lines: 2,
	state: "reviewed",
};
const piece: SincePiece = {
	hunk: 0,
	line: 2,
	key: "k",
	owns: [[0, 2]],
	old: [[3, 4]],
	new: [[3, 5]],
	rest: { old: [[3, 4]], new: [] },
};
const ctx = (sinceMarks: SinceMark[]) => ({
	clusters: new Map([["k", whole]]),
	since: 1,
	path: "a.ts",
	sinceMarks,
	onToggle: vi.fn(),
	onCrossOff: vi.fn(),
	onSinceMark: vi.fn(),
});

describe("a since piece with lines none of its cluster's (CAR-429)", () => {
	it("its cluster reviewed elsewhere (the full diff) isn't enough: unreviewed until the since mark holds the rest", () => {
		expect(pieceMark(piece, ctx([]))?.cluster.state).toBe("unreviewed");
		const held: SinceMark = {
			since: 1,
			path: "a.ts",
			reviewed: { old: [[3, 4]], new: [] },
			crossed: { old: [], new: [] },
		};
		expect(pieceMark(piece, ctx([held]))?.cluster.state).toBe("reviewed");
	});

	it("its box marks both as one (onSinceMark), never the cluster alone", () => {
		const c = ctx([]);
		const m = pieceMark(piece, c);
		m?.marker.toggle();
		m?.marker.crossOff();
		expect(c.onSinceMark.mock.calls).toEqual([
			[piece, false],
			[piece, true],
		]);
		expect(c.onToggle).not.toHaveBeenCalled();
		expect(c.onCrossOff).not.toHaveBeenCalled();
	});

	it("a piece with no rest marks its cluster's lines, as before", () => {
		const { rest: _, ...plain } = piece;
		const c = ctx([]);
		const m = pieceMark(plain, c);
		expect(m?.cluster.state).toBe("reviewed");
		m?.marker.toggle();
		expect(c.onToggle).toHaveBeenCalledWith(whole, plain.owns);
	});
});
