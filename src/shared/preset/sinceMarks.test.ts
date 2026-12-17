import { describe, expect, it } from "vitest";
import type { SincePiece } from "../pieces.js";
import type {
	ClusterView,
	DiffLine,
	DisplayHunk,
	SinceMark,
	StateChange,
} from "../types.js";
import type { Resolved } from "./marks.js";
import { resolveSinceMark, type SinceFile } from "./sinceMarks.js";

const k1: ClusterView = {
	key: "k1",
	kind: "lines",
	oldStart: 1,
	oldCount: 0,
	newStart: 1,
	newCount: 4,
	removed: [],
	added: ["a", "b", "c", "d"],
	lines: 4,
	state: "unreviewed",
};

const add = (text: string, newNo: number): DiffLine => ({
	kind: "add",
	newNo,
	text,
	clusterKey: "k1",
});
const del = (text: string, oldNo: number): DiffLine => ({
	kind: "del",
	oldNo,
	text,
});
const ctx = (text: string, oldNo: number, newNo: number): DiffLine => ({
	kind: "context",
	oldNo,
	newNo,
	text,
});

const hunk = (lines: DiffLine[]): DisplayHunk =>
	({
		oldStart: 1,
		oldCount: 0,
		newStart: 1,
		newCount: 0,
		lines,
	}) as DisplayHunk;

// PS2 since PS1: lines a and b of k1 are new since (its piece owns them);
// c and d were there at PS1 (no piece: a carry's ground, never shown as
// changed); gone1 and gone2 were PS1's and are gone (a since-only piece).
const own: SincePiece = {
	hunk: 0,
	line: 0,
	key: "k1",
	owns: [[0, 2]],
	old: [],
	new: [[1, 3]],
};
const gone: SincePiece = {
	hunk: 1,
	line: 0,
	owns: null,
	old: [[5, 7]],
	new: [],
	kind: "reverted",
};

const file = (clusters: ClusterView[] = [k1]): SinceFile => ({
	path: "src/k.ts",
	hunks: {
		hunks: [
			hunk([add("a", 1), add("b", 2), ctx("c", 1, 3), ctx("d", 2, 4)]),
			hunk([del("gone1", 5), del("gone2", 6)]),
		],
		pieces: [own, gone],
	} as SinceFile["hunks"],
	clusters,
});

const changes = (r: Resolved): StateChange[] => {
	if ("dropped" in r) throw new Error(`dropped: ${r.dropped}`);
	return r.changes;
};

describe("resolveSinceMark", () => {
	it("ticks an owned piece by its owned lines only", () => {
		expect(
			changes(
				resolveSinceMark(
					file(),
					{ do: "tick", since: 1, file: "src/k.ts", lines: ["a", "+ b"] },
					undefined,
					"available",
				),
			),
		).toEqual([{ key: "k1", state: "unreviewed", reviewedLines: [[0, 2]] }]);
	});

	it("ticks a gone piece as a since mark", () => {
		const [c] = changes(
			resolveSinceMark(
				file(),
				{
					do: "tick",
					since: 1,
					file: "src/k.ts",
					lines: ["- gone1", "gone2"],
				},
				undefined,
				"available",
			),
		);
		expect(c).toEqual({
			key: "since:1:src/k.ts",
			state: "reviewed",
			sinceMark: {
				since: 1,
				path: "src/k.ts",
				reviewed: { old: [[5, 7]], new: [] },
				crossed: { old: [], new: [] },
			},
		});
	});

	it("merges a second since mark of the file into the first's set", () => {
		const marks: SinceMark[] = [
			{
				since: 1,
				path: "src/k.ts",
				reviewed: { old: [[9, 10]], new: [] },
				crossed: { old: [], new: [] },
			},
		];
		const [c] = changes(
			resolveSinceMark(
				file(),
				{ do: "tick", since: 1, file: "src/k.ts", lines: ["gone1", "gone2"] },
				marks,
				"available",
			),
		);
		expect(c?.sinceMark?.reviewed.old).toEqual([
			[5, 7],
			[9, 10],
		]);
	});

	it("drops a tick naming one line of a two-line piece", () => {
		expect(
			resolveSinceMark(
				file(),
				{ do: "tick", since: 1, file: "src/k.ts", lines: ["a"] },
				undefined,
				"available",
			),
		).toEqual({ dropped: expect.stringMatching(/names part of a piece/) });
	});

	it("drops a line the since view doesn't show changed, or shows twice", () => {
		// c is in the full diff (k1) but unchanged since PS1.
		expect(
			resolveSinceMark(
				file(),
				{ do: "tick", since: 1, file: "src/k.ts", lines: ["c"] },
				undefined,
				"available",
			),
		).toEqual({ dropped: 'no changed line "c" in src/k.ts since' });
		const twice = file();
		twice.hunks.hunks[1]?.lines.push(add("a", 9));
		expect(
			resolveSinceMark(
				twice,
				{ do: "review", since: 1, file: "src/k.ts", cluster: "a" },
				undefined,
				"available",
			),
		).toEqual({ dropped: expect.stringMatching(/2 changed lines match/) });
	});

	it("review-remaining covers only the interdiff's lines", () => {
		// A cluster of 4 lines whose piece owns 2: the change marks [[0,2]],
		// never 4; the gone piece by the since mark.
		expect(
			changes(
				resolveSinceMark(
					file(),
					{ do: "review-remaining", since: 1, file: "src/k.ts" },
					undefined,
					"available",
				),
			),
		).toEqual([
			{ key: "k1", state: "unreviewed", reviewedLines: [[0, 2]] },
			{
				key: "since:1:src/k.ts",
				state: "reviewed",
				sinceMark: {
					since: 1,
					path: "src/k.ts",
					reviewed: { old: [[5, 7]], new: [] },
					crossed: { old: [], new: [] },
				},
			},
		]);
	});

	it("review-remaining with no interdiff marks whole clusters", () => {
		expect(
			changes(
				resolveSinceMark(
					file(),
					{ do: "review-remaining", since: 1, file: "src/k.ts" },
					undefined,
					"unavailable",
				),
			),
		).toEqual([{ key: "k1", state: "reviewed" }]);
	});

	it("review-remaining with no interdiff keeps a carried cross-off crossed off; cross-remaining still crosses off whole (CAR-557)", () => {
		const partly = {
			...k1,
			crossedLines: [[1, 2]],
			linesCarried: { from: 1, lines: [[1, 2]] },
		} satisfies ClusterView;
		const resolve = (d: "review-remaining" | "cross-remaining") =>
			changes(
				resolveSinceMark(
					file([partly]),
					{ do: d, since: 1, file: "src/k.ts" },
					undefined,
					"unavailable",
				),
			);
		expect(resolve("review-remaining")).toEqual([
			{
				key: "k1",
				state: "unreviewed",
				reviewedLines: [
					[0, 1],
					[2, 4],
				],
				crossedLines: [[1, 2]],
			},
		]);
		expect(resolve("cross-remaining")).toEqual([
			{ key: "k1", state: "crossed-off" },
		]);
	});

	it("drops a named line on an unavailable interdiff", () => {
		expect(
			resolveSinceMark(
				file(),
				{ do: "tick", since: 1, file: "src/k.ts", lines: ["a", "b"] },
				undefined,
				"unavailable",
			),
		).toEqual({ dropped: "no since view" });
	});

	it("crosses off an owned piece with its reason, and drops a file the since view lacks", () => {
		expect(
			changes(
				resolveSinceMark(
					file(),
					{
						do: "cross-off",
						since: 1,
						file: "src/k.ts",
						cluster: "b",
						reason: "gen",
					},
					undefined,
					"available",
				),
			),
		).toEqual([{ key: "k1", state: "unreviewed", crossedLines: [[0, 2]] }]);
		expect(
			resolveSinceMark(
				undefined,
				{ do: "review-remaining", since: 1, file: "nope.ts" },
				undefined,
				"available",
			),
		).toEqual({ dropped: "no file nope.ts in the since view" });
	});
});
