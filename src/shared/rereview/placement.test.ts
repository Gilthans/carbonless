import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu";
import {
	type MoveDraw,
	moveDraws,
	moveScenario,
} from "../../../test/move-scenario";
import {
	createLineMapper,
	IDENTITY,
	type MapHunk,
} from "../tracer/lineMapper.js";
import { TUNING } from "../tracer/moved.js";
import type { TraceDiffs } from "../tracer/trace.js";
import type { DiffSide, ThreadAnchorRef } from "../types.js";
import {
	placeThread,
	type ThreadInput,
	type ThreadPlacement,
	validAnchor,
} from "./placement.js";

/*
 * Pure thread placement (C1–C19 of the scenarios doc, the thread rows):
 * each fate, the rename rules (C7, C9), a deleted file (C8), an old-side
 * line traced through the caller's base diff (C12), and stored placements
 * (valid, stale).
 */

const h = (
	oldStart: number,
	oldCount: number,
	newStart: number,
	newCount: number,
): MapHunk => ({ oldStart, oldCount, newStart, newCount });

const lines = (prefix: string, n: number) =>
	Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

/** Diffs with the old head's text for `changed`, 20 lines on each side. */
function diffs(over: Partial<TraceDiffs> = {}, old = lines("old", 20)) {
	return {
		ac: IDENTITY,
		bd: IDENTITY,
		cd: IDENTITY,
		oldLineText: (p: { side: DiffSide; line: number }) =>
			old[p.line - 1] ?? null,
		newLineCount: { LEFT: 20, RIGHT: 20 },
		...over,
	} satisfies TraceDiffs;
}

const at = (line: number, side: DiffSide = "RIGHT", startLine = line) => ({
	side,
	line,
	startSide: side,
	startLine,
});

/** The target's text: "new N" (pairs with the old "old N"). */
const newLines = (pos: { line: number }) => `new ${pos.line}`;

const input = (over: Partial<ThreadInput> = {}): ThreadInput => ({
	id: "T1",
	path: "a.ts",
	anchor: at(5),
	diffs: diffs(),
	newPath: "a.ts",
	inComparison: true,
	newLineText: newLines,
	...over,
});

/** Every file of the target is 20 lines long; "missing.ts" is no file of it. */
const count = (path: string, _side: DiffSide) =>
	path === "missing.ts" ? null : 20;

describe("placeThread", () => {
	it("C1: lines inserted above move it to the new number, unchanged", () => {
		const p = placeThread(
			input({ diffs: diffs({ bd: createLineMapper([h(1, 0, 2, 3)]) }) }),
			count,
		);
		expect(p).toEqual({
			kind: "placed",
			anchor: {
				path: "a.ts",
				startSide: "RIGHT",
				startLine: 8,
				side: "RIGHT",
				line: 8,
			},
			changed: false,
		});
	});

	it("C2: an edited line is changed, on its replacement, with the old text and the new", () => {
		const p = placeThread(
			input({
				diffs: diffs({ bd: createLineMapper([h(5, 1, 5, 1)]) }),
				newLineText: (pos) => `new ${pos.line}`,
			}),
			count,
		);
		expect(p).toEqual({
			kind: "changed",
			anchor: {
				path: "a.ts",
				startSide: "RIGHT",
				startLine: 5,
				side: "RIGHT",
				line: 5,
			},
			old: { side: "RIGHT", startLine: 5, line: 5, text: ["old 5"] },
			now: ["new 5"],
		});
	});

	it("C2: a range's old lines are all kept for the card", () => {
		const p = placeThread(
			input({
				anchor: at(6, "RIGHT", 4),
				diffs: diffs({ bd: createLineMapper([h(4, 3, 4, 2)]) }),
			}),
			count,
		);
		expect(p.kind).toBe("changed");
		if (p.kind !== "changed") return;
		expect(p.old).toEqual({
			side: "RIGHT",
			startLine: 4,
			line: 6,
			text: ["old 4", "old 5", "old 6"],
		});
		expect(p.anchor).toMatchObject({ startLine: 4, line: 5 });
	});

	it("C3: a deleted line is unplaced, deleted, with the nearest line above", () => {
		const p = placeThread(
			input({ diffs: diffs({ bd: createLineMapper([h(5, 2, 4, 0)]) }) }),
			count,
		);
		expect(p).toEqual({
			kind: "unplaced",
			fate: "deleted",
			path: "a.ts",
			nearest: { side: "RIGHT", line: 4 },
		});
	});

	it("C4: a range whose end is gone keeps its surviving lines, changed", () => {
		const p = placeThread(
			input({
				anchor: at(6, "RIGHT", 3),
				diffs: diffs({ bd: createLineMapper([h(5, 2, 4, 0)]) }),
			}),
			count,
		);
		expect(p).toMatchObject({
			kind: "changed",
			anchor: { startLine: 3, line: 4 },
			old: { startLine: 3, line: 6 },
		});
	});

	it("reverted: a line the PR added is gone and the PR no longer changes that place", () => {
		// Its own diff added line 5; the new head removed it again, and the
		// target's own diff has nothing there (the base's lines 4 and 5 meet).
		const p = placeThread(
			input({
				own: createLineMapper([h(4, 0, 5, 1)]),
				diffs: diffs({ bd: createLineMapper([h(5, 1, 4, 0)]) }),
			}),
			count,
		);
		expect(p).toMatchObject({ kind: "unplaced", fate: "reverted" });
	});

	it("deleted, not reverted, when the PR still changes that place", () => {
		const p = placeThread(
			input({
				own: createLineMapper([h(4, 0, 5, 1)]),
				diffs: diffs({
					bd: createLineMapper([h(5, 1, 4, 0)]),
					// The target removes the base's line 5, right below line 4.
					cd: createLineMapper([h(5, 1, 4, 0)]),
				}),
			}),
			count,
		);
		expect(p).toMatchObject({ kind: "unplaced", fate: "deleted" });
	});

	it("deleted, not reverted, for a context line the PR never changed", () => {
		const p = placeThread(
			input({
				own: IDENTITY,
				diffs: diffs({ bd: createLineMapper([h(5, 1, 4, 0)]) }),
			}),
			count,
		);
		expect(p).toMatchObject({ kind: "unplaced", fate: "deleted" });
	});

	it("C5: an old-side line the base changed is base-changed", () => {
		const p = placeThread(
			input({
				anchor: at(5, "LEFT"),
				diffs: diffs({ ac: createLineMapper([h(5, 1, 5, 1)]) }),
			}),
			count,
		);
		expect(p).toEqual({
			kind: "unplaced",
			fate: "base-changed",
			path: "a.ts",
			nearest: { side: "LEFT", line: 4 },
		});
	});

	it("C12: an old-side line traces through the base diff the caller gives (its own head's base)", () => {
		// The caller passes `ac` from the earlier head's base; two lines
		// were inserted above in the new base, and the target deletes it.
		const p = placeThread(
			input({
				anchor: at(5, "LEFT"),
				diffs: diffs({
					ac: createLineMapper([h(1, 0, 2, 2)]),
					cd: createLineMapper([h(7, 1, 6, 0)]),
				}),
			}),
			count,
		);
		expect(p).toMatchObject({
			kind: "placed",
			anchor: { side: "LEFT", line: 7 },
		});
	});

	it("C19: a line past the end of its own file never places: rewritten (untraceable)", () => {
		const p = placeThread(input({ anchor: at(500) }), count);
		expect(p).toEqual({
			kind: "unplaced",
			fate: "rewritten",
			path: "a.ts",
			nearest: null,
		});
	});

	it("C7: a renamed file with the line intact places it on the new path", () => {
		const p = placeThread(input({ newPath: "b.ts" }), count);
		expect(p).toMatchObject({
			kind: "placed",
			anchor: { path: "b.ts", line: 5 },
		});
	});

	it("C9: a renamed file whose line didn't follow is a moved? candidate to the new path", () => {
		const p = placeThread(
			input({
				newPath: "b.ts",
				diffs: diffs({ bd: createLineMapper([h(3, 5, 2, 0)]) }),
			}),
			count,
		);
		expect(p).toEqual({
			kind: "unplaced",
			fate: "moved",
			path: "b.ts",
			nearest: { side: "RIGHT", line: 2 },
			movedTo: "b.ts",
		});
	});

	it("moved only from a rename pair: a deleted line in the same file is deleted", () => {
		const p = placeThread(
			input({ diffs: diffs({ bd: createLineMapper([h(3, 5, 2, 0)]) }) }),
			count,
		);
		expect(p).toMatchObject({ kind: "unplaced", fate: "deleted" });
		expect(p).not.toHaveProperty("movedTo");
	});

	it("C8: a deleted file is file-gone under its header when the comparison deletes it", () => {
		const p = placeThread(
			input({ diffs: null, newPath: null, inComparison: true }),
			count,
		);
		expect(p).toEqual({
			kind: "unplaced",
			fate: "file-gone",
			path: "a.ts",
			nearest: null,
		});
	});

	it("C8: a deleted file not in the comparison is outside, file deleted, by its original path", () => {
		const p = placeThread(
			input({ diffs: null, newPath: null, inComparison: false }),
			count,
		);
		expect(p).toEqual({ kind: "outside", path: "a.ts", fate: "file-gone" });
	});

	it("a file the PR no longer changes is outside, reverted", () => {
		const p = placeThread(input({ inComparison: false }), count);
		expect(p).toEqual({ kind: "outside", path: "a.ts", fate: "reverted" });
	});

	it("a thread with nothing to trace from is never placed: untraced, or GitHub's outdated", () => {
		expect(placeThread(input({ diffs: null }), count)).toEqual({
			kind: "unplaced",
			fate: "untraced",
			path: "a.ts",
			nearest: null,
		});
		expect(
			placeThread(input({ diffs: null, untraced: "outdated" }), count),
		).toMatchObject({ kind: "unplaced", fate: "outdated" });
		expect(
			placeThread(input({ diffs: null, inComparison: false }), count),
		).toEqual({ kind: "outside", path: "a.ts", fate: "untraced" });
		expect(
			placeThread(
				input({ diffs: null, inComparison: false, untraced: "outdated" }),
				count,
			),
		).toEqual({ kind: "outside", path: "a.ts", fate: "outdated" });
	});

	describe("traced from GitHub's line (CAR-116)", () => {
		const github = (over: Partial<ThreadInput> = {}) =>
			input({ source: "github", ...over });

		it("on the same text: placed there, marked as GitHub's", () => {
			expect(placeThread(github(), count)).toEqual({
				kind: "placed",
				anchor: {
					path: "a.ts",
					startSide: "RIGHT",
					startLine: 5,
					side: "RIGHT",
					line: 5,
				},
				changed: false,
				source: "github",
			});
			// Through a rename and lines inserted above.
			expect(
				placeThread(
					github({
						newPath: "b.ts",
						diffs: diffs({ bd: createLineMapper([h(1, 0, 2, 2)]) }),
					}),
					count,
				),
			).toMatchObject({
				kind: "placed",
				anchor: { path: "b.ts", line: 7 },
				source: "github",
			});
		});

		it("its line rewritten or deleted: untraced, never changed or deleted since the review", () => {
			const rewritten = placeThread(
				github({ diffs: diffs({ bd: createLineMapper([h(5, 1, 5, 1)]) }) }),
				count,
			);
			expect(rewritten).toEqual({
				kind: "unplaced",
				fate: "untraced",
				path: "a.ts",
				nearest: { side: "RIGHT", line: 5 },
			});
			const deleted = placeThread(
				github({ diffs: diffs({ bd: createLineMapper([h(5, 1, 4, 0)]) }) }),
				count,
			);
			expect(deleted).toMatchObject({
				kind: "unplaced",
				fate: "untraced",
				path: "a.ts",
				nearest: { side: "RIGHT", line: 4 },
			});
		});

		it("its file out of the comparison: outside, untraced; gone: untraced too", () => {
			expect(placeThread(github({ inComparison: false }), count)).toEqual({
				kind: "outside",
				path: "a.ts",
				fate: "untraced",
			});
			expect(
				placeThread(github({ diffs: null, newPath: null }), count),
			).toMatchObject({ kind: "unplaced", fate: "untraced" });
		});

		it("a file comment stays on its file; a stored placement is the reviewer's, not GitHub's", () => {
			expect(
				placeThread(github({ anchor: null, newPath: "b.ts" }), count),
			).toEqual({ kind: "file", path: "b.ts" });
			const stored: ThreadAnchorRef = {
				path: "a.ts",
				startSide: "RIGHT",
				startLine: 9,
				side: "RIGHT",
				line: 9,
			};
			expect(placeThread(github({ stored }), count)).toEqual({
				kind: "placed",
				anchor: stored,
				changed: false,
			});
		});
	});

	it("C18: a file comment follows its file through a rename", () => {
		expect(
			placeThread(input({ anchor: null, newPath: "b.ts" }), count),
		).toEqual({ kind: "file", path: "b.ts" });
		expect(
			placeThread(input({ anchor: null, newPath: null, diffs: null }), count),
		).toMatchObject({ kind: "unplaced", fate: "file-gone" });
	});

	describe("stored placements", () => {
		const stored: ThreadAnchorRef = {
			path: "c.ts",
			startSide: "RIGHT",
			startLine: 9,
			side: "RIGHT",
			line: 9,
		};

		it("a valid stored anchor overrides the computed placement", () => {
			const p = placeThread(
				input({
					stored,
					diffs: diffs({ bd: createLineMapper([h(5, 2, 4, 0)]) }),
				}),
				count,
			);
			expect(p).toEqual({ kind: "placed", anchor: stored, changed: false });
		});

		it("overrides even outside the comparison (the reviewer put it there)", () => {
			const p = placeThread(
				input({ stored, diffs: null, newPath: null, inComparison: false }),
				count,
			);
			expect(p).toMatchObject({ kind: "placed", anchor: stored });
		});

		it("a stale one (past the end) fails closed to the computed placement", () => {
			const p = placeThread(
				input({ stored: { ...stored, line: 21, startLine: 21 } }),
				count,
			);
			expect(p).toMatchObject({ kind: "placed", anchor: { path: "a.ts" } });
		});

		it("one on a path that is no file of the snapshot is ignored", () => {
			const p = placeThread(
				input({ stored: { ...stored, path: "missing.ts" } }),
				count,
			);
			expect(p).toMatchObject({ kind: "placed", anchor: { path: "a.ts" } });
		});
	});
});

/**
 * A file rewritten between the thread's snapshot and the target: `old` and
 * `now` its lines, `hunks` git's -U0 diff between them.
 */
function rewrite(
	old: string[],
	now: string[],
	hunks: MapHunk[],
	anchor: ThreadInput["anchor"],
): ThreadInput {
	return input({
		anchor,
		diffs: {
			ac: IDENTITY,
			bd: createLineMapper(hunks),
			cd: IDENTITY,
			oldLineText: (p) => old[p.line - 1] ?? null,
			newLineCount: { LEFT: now.length, RIGHT: now.length },
		},
		newLineText: (p) => now[p.line - 1] ?? null,
	});
}

/** A placement in brief: "changed 7 moved", "placed 3", or an unplaced one's fate. */
function brief(p: ThreadPlacement): string {
	if (p.kind === "changed" || p.kind === "placed") {
		const moved = p.kind === "changed" && p.inFileMove ? " moved" : "";
		return `${p.kind} ${p.anchor.line}${moved}`;
	}
	return p.kind === "unplaced" ? p.fate : p.kind;
}

/** Where a placement sits: "changed 4-5", "deleted near 1", .... */
function where(p: ThreadPlacement): string {
	if (p.kind === "changed" || p.kind === "placed") {
		const { startLine, line } = p.anchor;
		const moved = p.kind === "changed" && p.inFileMove ? " moved" : "";
		return `${p.kind} ${startLine === line ? line : `${startLine}-${line}`}${moved}`;
	}
	if (p.kind === "unplaced") {
		return `${p.fate}${p.nearest ? ` near ${p.nearest.line}` : ""}`;
	}
	return p.kind;
}

const place = (t: ThreadInput) => where(placeThread(t, () => 100));

describe("a replaced line follows its likeness (CAR-95)", () => {
	// f() rewritten: its two statements moved into an if, `return b`
	// re-indented, b's call edited.
	const OLD_F = [
		"func f() {",
		"\ta := 1",
		"\tb := compute(a)",
		"\treturn b",
		"}",
	];
	const NEW_F = [
		"func f() {",
		"\tif ready() {",
		'\t\tlog("start")',
		"\t\tb := compute(a, opts)",
		"\t\treturn b",
		"\t}",
		"\treturn 0",
		"}",
	];
	const F_HUNKS = [h(2, 3, 2, 6)];

	it("deleted code with unrelated code added in its place is deleted, never on the new code", () => {
		const old = ["func a() {", "\tx := load()", "\tstore.Save(x)", "}"];
		const now = ["func a() {", '\tstats.Count("calls")', "\treturn", "}"];
		expect(place(rewrite(old, now, [h(2, 2, 2, 2)], at(3)))).toBe(
			"deleted near 1",
		);
	});

	it("a statement edited and moved inside a rewritten block goes to its new line", () => {
		expect(place(rewrite(OLD_F, NEW_F, F_HUNKS, at(3)))).toBe("changed 4");
	});

	it("a re-indented line is the same line", () => {
		expect(place(rewrite(OLD_F, NEW_F, F_HUNKS, at(4)))).toBe("changed 5");
	});

	it("a range maps to its lines' new span", () => {
		expect(place(rewrite(OLD_F, NEW_F, F_HUNKS, at(4, "RIGHT", 3)))).toBe(
			"changed 4-5",
		);
		// The deleted `a := 1` start moves inwards to the next surviving line.
		expect(place(rewrite(OLD_F, NEW_F, F_HUNKS, at(3, "RIGHT", 2)))).toBe(
			"changed 4",
		);
	});

	it("a neighbour inserted above never takes the line", () => {
		const old = [
			"func g() {",
			"\t// sum the items",
			"\tif total > limit {",
			"\t\twarn()",
			"\t}",
		];
		const now = [
			"func g() {",
			"\t// sum the items, skipping empty ones",
			"\titems := nonEmpty(all)",
			"\tif total > limitFor(items) {",
			"\t\twarn()",
			"\t}",
		];
		expect(place(rewrite(old, now, [h(2, 2, 2, 3)], at(3)))).toBe("changed 4");
	});

	it("follows a line into the neighbouring hunk across a `}` git cut at", () => {
		const old = [
			"func h() {",
			"\tif ok {",
			"\t\trun()",
			"\t}",
			"\tnotify(x)",
			"}",
		];
		const now = [
			"func h() {",
			"\tif ok {",
			"\t\tnotify(x, y)",
			"\t\trun()",
			"\t}",
			"}",
		];
		// notify(x) deleted after `}`; notify(x, y) added inside the if.
		const hunks = [h(2, 0, 3, 1), h(5, 1, 5, 0)];
		expect(place(rewrite(old, now, hunks, at(5)))).toBe("changed 3");
	});

	it("two lines merged into one: the line the pairing left alone shares it", () => {
		const old = [
			"\twidth := max(opts.Width, opts.MinWidth)",
			"\tbox := Box{Kind: opts.Kind, Pixels: int64(width * scale)}",
		];
		const now = [
			"\tbox := Box{Kind: opts.Kind, Width: max(opts.Width, opts.MinWidth)}",
		];
		expect(place(rewrite(old, now, [h(1, 2, 1, 1)], at(1)))).toBe("changed 1");
		expect(place(rewrite(old, now, [h(1, 2, 1, 1)], at(2)))).toBe("changed 1");
	});

	it("a line without a word never follows by likeness, nor reads as deleted: rewritten", () => {
		const old = ["\tfoo()", "\t}", ""];
		const now = ["\tbar(1)", "\t\t}", "  "];
		const hunks = [h(1, 3, 1, 3)];
		expect(place(rewrite(old, now, hunks, at(2)))).toBe("rewritten");
		expect(place(rewrite(old, now, hunks, at(3)))).toBe("rewritten");
		// Nothing replacing it at all: deleted.
		expect(place(rewrite(old, ["\tbar(1)"], [h(2, 2, 1, 0)], at(2)))).toBe(
			"deleted near 1",
		);
	});

	it("never joins hunks across a line opening a block: a generic line stays out of the next function", () => {
		// A's early `return nil` gave way to logIt(); B's do() became
		// `return nil`. Between the two hunks: `}`, `}`, blank, `func B() {`.
		const old = [
			"func A() {",
			"\tif x {",
			"\t\treturn nil",
			"\t}",
			"}",
			"",
			"func B() {",
			"\tdo()",
			"}",
		];
		const now = [
			"func A() {",
			"\tif x {",
			"\t\tlogIt()",
			"\t}",
			"}",
			"",
			"func B() {",
			"\treturn nil",
			"}",
		];
		const hunks = [h(3, 1, 3, 1), h(8, 1, 8, 1)];
		// `return nil` is among the added lines as it was: rewritten, never
		// deleted (fix round 2).
		expect(place(rewrite(old, now, hunks, at(3)))).toBe("rewritten near 2");
		// One word line that opens nothing still joins (a kept call), inside
		// one function; a top-level `}` is a boundary too (fix round 3).
		const one = [
			"func A() {",
			"\tif x {",
			"\t\treturn nil",
			"\t}",
			"\tkeep()",
			"\tdo()",
			"}",
		];
		const oneNow = [
			"func A() {",
			"\tif x {",
			"\t\tlogIt()",
			"\t}",
			"\tkeep()",
			"\treturn nil",
			"}",
		];
		const oneHunks = [h(3, 1, 3, 1), h(6, 1, 6, 1)];
		expect(place(rewrite(one, oneNow, oneHunks, at(3)))).toBe("changed 6");
	});

	it("a joined region with two lines as like it as its partner: rewritten, never a pick", () => {
		const old = ["\tlogIt()", "\treturn nil", "\t}", "\tfinish()"];
		const now = [
			"\tlogIt()",
			"\tlogAgain()",
			"\t}",
			"\treturn nil",
			"\treturn nil",
		];
		// Old 2 deleted (its hunk adds logAgain()); two `return nil` added
		// past the `}`.
		const hunks = [h(2, 1, 2, 1), h(4, 1, 4, 2)];
		expect(place(rewrite(old, now, hunks, at(2)))).toBe("rewritten near 1");
	});

	it("a pure deletion next to a region too large to pair is rewritten, not deleted", () => {
		const big = Array.from({ length: 60 }, (_, i) => `value ${i}`);
		const old = ["\tgone()", "\t}", ...big];
		const now = ["\t}", ...big.map((t) => `${t} changed`)];
		const hunks = [h(1, 1, 0, 0), h(3, 60, 2, 60)];
		expect(place(rewrite(old, now, hunks, at(1)))).toBe("rewritten");
	});

	it("a hunk too large to pair is rewritten, never guessed", () => {
		const old = Array.from({ length: 60 }, (_, i) => `value ${i}`);
		const now = old.map((t) => `${t} changed`);
		const p = placeThread(
			rewrite(old, now, [h(1, 60, 1, 60)], at(30)),
			() => 100,
		);
		expect(p).toEqual({
			kind: "unplaced",
			fate: "rewritten",
			path: "a.ts",
			nearest: null,
		});
	});
});

describe("a block moved elsewhere in its file follows it (CAR-95 step 3)", () => {
	// b() moved above a(), unchanged.
	const OLD = [
		"func a() {",
		"\tsetup()",
		"}",
		"",
		"func b() {",
		"\ttotal := sumAll(items, weights)",
		'\treport.Write(total, "weighted sum")',
		"}",
	];
	const NEW = [
		"func b() {",
		"\ttotal := sumAll(items, weights)",
		'\treport.Write(total, "weighted sum")',
		"}",
		"",
		"func a() {",
		"\tsetup()",
		"}",
	];
	const HUNKS = [h(0, 0, 1, 5), h(4, 5, 8, 0)];

	it("a line of a moved block is on its new line, marked moved", () => {
		expect(place(rewrite(OLD, NEW, HUNKS, at(7)))).toBe("changed 3 moved");
		expect(place(rewrite(OLD, NEW, HUNKS, at(7, "RIGHT", 6)))).toBe(
			"changed 2-3 moved",
		);
		const p = placeThread(rewrite(OLD, NEW, HUNKS, at(6)), () => 100);
		expect(p).toMatchObject({
			kind: "changed",
			inFileMove: true,
			old: { text: ["\ttotal := sumAll(items, weights)"] },
			now: ["\ttotal := sumAll(items, weights)"],
		});
	});

	it("an identical block added twice is ambiguous: rewritten, never a pick", () => {
		const now = [
			"func x() {",
			"\ttotal := sumAll(items, weights)",
			'\treport.Write(total, "weighted sum")',
			"}",
			"",
			"func y() {",
			"\ttotal := sumAll(items, weights)",
			'\treport.Write(total, "weighted sum")',
			"}",
			"",
			"func a() {",
			"\tsetup()",
			"}",
		];
		const hunks = [h(0, 0, 1, 10), h(4, 5, 13, 0)];
		expect(place(rewrite(OLD, now, hunks, at(7)))).toBe("rewritten near 13");
	});

	it("an identical block removed twice and added once is ambiguous too", () => {
		const old = [
			"func b() {",
			"\ttotal := sumAll(items, weights)",
			'\treport.Write(total, "weighted sum")',
			"}",
			"func c() {",
			"\ttotal := sumAll(items, weights)",
			'\treport.Write(total, "weighted sum")',
			"}",
			"func a() {",
			"\tsetup()",
			"}",
		];
		const now = [
			"func a() {",
			"\tsetup()",
			"}",
			"func d() {",
			"\ttotal := sumAll(items, weights)",
			'\treport.Write(total, "weighted sum")',
			"}",
		];
		const hunks = [h(1, 8, 0, 0), h(11, 0, 4, 4)];
		expect(place(rewrite(old, now, hunks, at(3)))).toBe("rewritten");
	});

	it("a short generic line found elsewhere alone never moves: rewritten (its text is there), never moved", () => {
		const old = [
			"func a() {",
			"\tif x {",
			"\t\treturn nil",
			"\t}",
			"}",
			"func m() {",
			"\tkeep()",
			"}",
		];
		const now = [
			"func a() {",
			"}",
			"func m() {",
			"\tkeep()",
			"}",
			"func z() {",
			"\treturn nil",
			"}",
		];
		const hunks = [h(2, 3, 1, 0), h(8, 0, 6, 3)];
		expect(place(rewrite(old, now, hunks, at(3)))).toBe("rewritten near 1");
	});

	it("an opener whose whole body moved into another block goes to the body", () => {
		const old = [
			"package x",
			"",
			"const (",
			"\tlimit = 1",
			")",
			"",
			"const (",
			'\txmlResponseExt = ".xml"',
			'\tzipResponseExt = ".zip"',
			")",
		];
		const now = [
			"package x",
			"",
			"const (",
			"\tlimit = 1",
			"",
			'\txmlResponseExt = ".xml"',
			'\tzipResponseExt = ".zip"',
			")",
		];
		const hunks = [h(4, 0, 5, 3), h(6, 5, 8, 0)];
		expect(place(rewrite(old, now, hunks, at(7)))).toBe("changed 6 moved");
		// A body line itself moves with its body (the opener went along).
		expect(place(rewrite(old, now, hunks, at(9)))).toBe("changed 7 moved");
	});

	it("an edited block wins over a twin of the line alone", () => {
		const old = [
			"class A:",
			"    name: str",
			"    # None makes the mock answer like an old agent.",
			"    fingerprint: str | None = None",
			"",
			"class B:",
			"    size: int",
		];
		const now = [
			"class A:",
			"    name: str",
			"",
			"class B:",
			"    size: int",
			"    # None answers like an old agent.",
			"    fingerprint: str | None = None",
			"",
			"class C:",
			"    fingerprint: str | None = None",
		];
		const hunks = [h(3, 2, 2, 0), h(7, 0, 6, 5)];
		expect(place(rewrite(old, now, hunks, at(4)))).toBe("changed 7 moved");
	});

	it("one end moved and the other not: the range follows its larger part", () => {
		const old = [
			"func a() {",
			"\tsetup()",
			"\ttotal := sumAll(items, weights)",
			'\treport.Write(total, "weighted sum")',
			"}",
			"",
			"func c() {",
			"\tone()",
			"\ttwo()",
			"\tthree()",
			"}",
		];
		const now = [
			"func a() {",
			"\tsetup(opts)",
			"}",
			"",
			"func c() {",
			"\tone()",
			"\ttwo()",
			"\tthree()",
			"}",
			"",
			"func z() {",
			"\ttotal := sumAll(items, weights)",
			'\treport.Write(total, "weighted sum")',
			"}",
		];
		const hunks = [h(2, 3, 2, 1), h(11, 0, 10, 5)];
		expect(place(rewrite(old, now, hunks, at(2)))).toBe("changed 2");
		expect(place(rewrite(old, now, hunks, at(4)))).toBe("changed 13 moved");
		// Two of its three statements moved: the range is those (fix round 1).
		expect(place(rewrite(old, now, hunks, at(4, "RIGHT", 2)))).toBe(
			"changed 12-13 moved",
		);
	});

	it("a re-indented block too large to pair keeps its lines (CAR-225)", () => {
		const old = Array.from(
			{ length: 60 },
			(_, i) => `call(value${i}, other${i})`,
		);
		const now = old.map((t) => `\t${t}`);
		expect(place(rewrite(old, now, [h(1, 60, 1, 60)], at(30)))).toBe(
			"changed 30",
		);
	});
});

/**
 * A diff's -U0 hunks by the longest common subsequence of whole lines (a
 * stand-in for git's, for fixtures too long to write the hunks of by hand).
 */
function lcsHunks(old: readonly string[], now: readonly string[]): MapHunk[] {
	const n = old.length;
	const m = now.length;
	const best = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			const row = best[i] as number[];
			row[j] =
				old[i] === now[j]
					? ((best[i + 1] as number[])[j + 1] as number) + 1
					: Math.max(
							(best[i + 1] as number[])[j] as number,
							row[j + 1] as number,
						);
		}
	}
	const hunks: MapHunk[] = [];
	let i = 0;
	let j = 0;
	let from: [number, number] | null = null;
	const close = () => {
		if (!from) return;
		const [oi, oj] = from;
		const oldCount = i - oi;
		const newCount = j - oj;
		hunks.push({
			oldStart: oldCount > 0 ? oi + 1 : oi,
			oldCount,
			newStart: newCount > 0 ? oj + 1 : oj,
			newCount,
		});
		from = null;
	};
	while (i < n || j < m) {
		if (i < n && j < m && old[i] === now[j]) {
			close();
			i++;
			j++;
		} else {
			from ??= [i, j];
			const down = i < n ? ((best[i + 1] as number[])[j] as number) : -1;
			const right = j < m ? ((best[i] as number[])[j + 1] as number) : -1;
			if (down >= right) i++;
			else j++;
		}
	}
	close();
	return hunks;
}

/** Where a thread on `old`'s lines lands in `now`, with lcsHunks' diff. */
const placeIn = (
	old: string[],
	now: string[],
	line: number,
	startLine = line,
) => place(rewrite(old, now, lcsHunks(old, now), at(line, "RIGHT", startLine)));

describe("a line edited in place keeps its partner, whatever looks like it elsewhere (CAR-95 step 3, fix round 1)", () => {
	it("an assertion edited in place, its old text in a new test elsewhere", () => {
		const old = [
			"func TestA(t *testing.T) {",
			"\tgot := parse(input)",
			"\tassert.Equal(t, expected, actual)",
			"\tcleanup()",
			"}",
			"",
			"func TestM(t *testing.T) {",
			"\tmiddle()",
			"}",
		];
		const now = [
			"func TestA(t *testing.T) {",
			"\tgot := parse(input)",
			'\tassert.Equal(t, expected, actual, "parsed")',
			"\tcleanup()",
			"}",
			"",
			"func TestM(t *testing.T) {",
			"\tmiddle()",
			"}",
			"",
			"func TestB(t *testing.T) {",
			"\tother := build(x)",
			"\tassert.Equal(t, expected, actual)",
			"}",
		];
		expect(placeIn(old, now, 3)).toBe("changed 3");
	});

	it("a Python assertion, and a version bumped in YAML with the old one in a new section", () => {
		const py = [
			"def test_a():",
			"    resp = client.get(url)",
			"    self.assertEqual(response.status_code, 200)",
			"    done()",
			"",
			"def test_m():",
			"    pass",
		];
		const pyNow = [
			...py.slice(0, 2),
			"    self.assertEqual(response.status_code, 201)",
			...py.slice(3),
			"",
			"def test_b():",
			"    other()",
			"    self.assertEqual(response.status_code, 200)",
		];
		expect(placeIn(py, pyNow, 3)).toBe("changed 3");
		const yaml = [
			"staging:",
			"  image: registry.example.com/app:1.2.3",
			"  replicas: 2",
			"production:",
			"  image: registry.example.com/app:1.2.0",
			"  replicas: 5",
		];
		const yamlNow = [
			"staging:",
			"  image: registry.example.com/app:1.2.4",
			...yaml.slice(2),
			"canary:",
			"  image: registry.example.com/app:1.2.3",
			"  replicas: 1",
		];
		expect(placeIn(yaml, yamlNow, 2)).toBe("changed 2");
	});

	it("`return nil` edited in place while forty new functions each add one", () => {
		const fn = (i: number) => [
			`func gen${i}(x int) error {`,
			`\tif x > ${i} {`,
			"\t\treturn nil",
			"\t}",
			`\treturn fail${i}(x)`,
			"}",
		];
		const old = [
			"func keep(a int) error {",
			"\tif a > 0 {",
			"\t\treturn nil",
			"\t}",
			"\treturn bad(a)",
			"}",
		];
		const now = [
			...old.slice(0, 2),
			"\t\treturn nil, nil",
			...old.slice(3),
			...Array.from({ length: 40 }, (_, i) => fn(i)).flat(),
		];
		expect(placeIn(old, now, 3)).toBe("changed 3");
	});

	it("copy a function, then edit the original: the edit keeps the thread", () => {
		const old = [
			"func handleA(w http.ResponseWriter, r *http.Request) {",
			"\tuser := auth.Current(r)",
			"\titems := store.List(user.ID, 50)",
			"\trender(w, items)",
			"}",
			"",
			"func other() {",
			"\tkeep()",
			"}",
		];
		const now = [
			...old.slice(0, 2),
			"\titems := store.List(user.ID, limit)",
			...old.slice(3),
			"",
			"func handleB(w http.ResponseWriter, r *http.Request) {",
			"\tuser := auth.Current(r)",
			"\titems := store.List(user.OrgID, 50)",
			"\trender(w, items)",
			"}",
		];
		expect(placeIn(old, now, 3)).toBe("changed 3");
	});
});

describe("a deleted line never moves on one line alone (CAR-95 step 3, fix round 1)", () => {
	it("a deleted test's boilerplate line, found in a new test elsewhere, never moves: rewritten (its copy is there)", () => {
		const old = [
			"func TestA(t *testing.T) {",
			"\tctx := context.Background()",
			"\tgot, err := doA(ctx)",
			"\trequire.NoError(t, err)",
			"\tassert.Len(t, got, 3)",
			"}",
			"",
			"func TestM(t *testing.T) {",
			"\tmiddle()",
			"}",
		];
		const now = [
			"func TestM(t *testing.T) {",
			"\tmiddle()",
			"}",
			"",
			"func TestZ(t *testing.T) {",
			"\tctx := context.Background()",
			"\tsrv := startServer(ctx)",
			"\trequire.NoError(t, err)",
			"}",
		];
		expect(placeIn(old, now, 2)).toBe("rewritten");
	});

	it("a switch arm removed, another arm with the same one-line body added: the case line never moves", () => {
		const old = [
			"switch kind {",
			'case "png":',
			"\treturn renderImage(ctx, req, opts)",
			'case "svg":',
			"\treturn renderVector(ctx, req)",
			"}",
		];
		const now = [
			"switch kind {",
			'case "svg":',
			"\treturn renderVector(ctx, req)",
			'case "jpeg", "webp":',
			"\treturn renderImage(ctx, req, opts)",
			"}",
		];
		expect(placeIn(old, now, 2)).toMatch(/^(deleted|rewritten)/);
	});
});

describe("fix round 2 (CAR-95 step 3)", () => {
	it("copy a function, edit the original and delete a neighbour: the edit keeps the thread", () => {
		const old = [
			"func handleA(w http.ResponseWriter, r *http.Request) {",
			"\tuser := auth.Current(r)",
			"\titems := store.List(user.ID, 50)",
			"\trender(w, items)",
			"}",
			"",
			"func other() {",
			"\tkeep()",
			"}",
		];
		const now = [
			"func handleA(w http.ResponseWriter, r *http.Request) {",
			"\titems := store.List(currentID(r), limit)",
			"\trender(w, items)",
			"}",
			"",
			"func other() {",
			"\tkeep()",
			"}",
			"",
			"func handleB(w http.ResponseWriter, r *http.Request) {",
			"\tuser := auth.Current(r)",
			"\titems := store.List(user.OrgID, 50)",
			"\trender(w, items)",
			"}",
		];
		expect(placeIn(old, now, 3)).toBe("changed 2");
	});

	it("a deleted function's two boilerplate lines in unrelated new code never move it", () => {
		const old = [
			"func TestA(t *testing.T) {",
			"\tt.Parallel()",
			"\tctx := context.Background()",
			"\tgot, err := doA(ctx)",
			"\trequire.NoError(t, err)",
			"}",
			"",
			"func TestM(t *testing.T) {",
			"\tmiddle()",
			"}",
		];
		const now = [
			"func TestM(t *testing.T) {",
			"\tmiddle()",
			"}",
			"",
			"func TestZ(t *testing.T) {",
			"\tt.Parallel()",
			"\tctx := context.Background()",
			"\tsrv := startServer(ctx)",
			"\tsrv.Stop()",
			"}",
		];
		expect(placeIn(old, now, 3)).toBe("rewritten");
		expect(placeIn(old, now, 2)).toBe("rewritten");
		const fetch = [
			"func fetchUser(id string) (*User, error) {",
			"\tctx, cancel := context.WithTimeout(ctx, defaultTimeout)",
			"\tdefer cancel()",
			"\treturn users.Get(ctx, id)",
			"}",
			"",
			"func keep() {",
			"\tstay()",
			"}",
		];
		const ping = [
			"func keep() {",
			"\tstay()",
			"}",
			"",
			"func pingAll(hosts []string) error {",
			"\tctx, cancel := context.WithTimeout(ctx, defaultTimeout)",
			"\tdefer cancel()",
			"\tfor _, h := range hosts {",
			"\t\tping(ctx, h)",
			"\t}",
			"\treturn nil",
			"}",
		];
		expect(placeIn(fetch, ping, 2)).toBe("rewritten");
		expect(placeIn(fetch, ping, 3)).toBe("rewritten");
	});

	it("a block that moved whole still takes its threads: most of its hunk went with it", () => {
		const old = [
			"func a() {",
			"\tsetup()",
			"}",
			"",
			"func b() {",
			"\tt.Parallel()",
			"\tctx := context.Background()",
			"}",
		];
		const now = [
			"func b() {",
			"\tt.Parallel()",
			"\tctx := context.Background()",
			"}",
			"",
			"func a() {",
			"\tsetup()",
			"}",
		];
		// b moved above a: old 4-8 removed, new 1-5 added.
		const hunks = [h(0, 0, 1, 5), h(4, 5, 8, 0)];
		expect(place(rewrite(old, now, hunks, at(7)))).toBe("changed 3 moved");
	});

	it("text still among the added lines, with no move decided, is rewritten, never deleted", () => {
		const fn = (i: number) => [
			`func gen${i}() error {`,
			`\terr := step${i}()`,
			"\tif err != nil {",
			"\t\treturn err",
			"\t}",
			"\treturn nil",
			"}",
		];
		const old = [
			"func a() error {",
			"\tif err := loadConfiguration(path); err != nil {",
			"\t\treturn err",
			"\t}",
			"\treturn nil",
			"}",
			"func mid() {}",
		];
		const now = [
			"func a() error {",
			"\treturn nil",
			"}",
			"func mid() {}",
			"func b() error {",
			"\tif err := loadConfiguration(path); err != nil {",
			"\t\treturn err",
			"\t}",
			"\treturn nil",
			"}",
			...Array.from({ length: 40 }, (_, i) => fn(i)).flat(),
		];
		// a's if-block moved into the new b; forty new functions add `return
		// err` too: past the cap of equal lines, no move for that line, but
		// its text is there.
		const hunks = [h(2, 3, 1, 0), h(7, 0, 5, now.length - 4)];
		expect(place(rewrite(old, now, hunks, at(3)))).toMatch(/^rewritten/);
		expect(place(rewrite(old, now, hunks, at(2)))).toBe("changed 6 moved");
		// One import line moved, alone: no block, but not deleted either.
		const imports = [
			'import { zebra } from "./zebra";',
			'import { alpha } from "./alpha";',
			'import { beta } from "./beta";',
		];
		const sorted = [...imports.slice(1), imports[0] as string];
		expect(placeIn(imports, sorted, 1)).toBe("rewritten");
	});

	it("a large table edited row by row keeps each row's thread (each row's own hunk pairs it)", () => {
		const n = 3000;
		const row = (i: number, v: string) =>
			`  "msg_${i}_title": "${v} number ${i} for screen ${i % 17}",`;
		const old = Array.from({ length: n }, (_, i) => row(i, "Title"));
		const now = old.map((t, i) => (i % 3 ? row(i, "Heading") : t));
		const hunks: MapHunk[] = [];
		for (let i = 1; i < n; i += 3) {
			const count = Math.min(2, n - i);
			hunks.push(h(i + 1, count, i + 1, count));
		}
		expect(place(rewrite(old, now, hunks, at(5)))).toBe("changed 5");
		expect(place(rewrite(old, now, hunks, at(302)))).toBe("changed 302");
	});
});

describe("fix round 3 (CAR-95 step 3)", () => {
	// TestA keeps its header and tail; some of its body is dropped, and new
	// code elsewhere holds some or all of the dropped lines.
	const OLD = [
		"func TestA(t *testing.T) {",
		"\tt.Parallel()",
		"\tctx, cancel := context.WithTimeout(context.Background(), time.Minute)",
		"\tdefer cancel()",
		"\tgot := doA(ctx)",
		"\tassert.Equal(t, wantA, got)",
		"}",
		"",
		"func TestM(t *testing.T) {",
		"\tmiddle()",
		"}",
	];
	/** TestA with old lines `drop` (1-based, a run) gone; TestZ holding `copy`. */
	function scenario(drop: number[], copy: number[]) {
		const now = [
			...OLD.slice(0, (drop[0] as number) - 1),
			...OLD.slice(drop.at(-1) as number),
			"",
			"func TestZ(t *testing.T) {",
			...copy.map((n) => OLD[n - 1] as string),
			"\tsrv := startServer(ctx)",
			"}",
		];
		const kept = OLD.length - drop.length;
		const hunks = [
			h(drop[0] as number, drop.length, (drop[0] as number) - 1, 0),
			h(OLD.length, 0, kept + 1, now.length - kept),
		];
		return (line: number) => place(rewrite(OLD, now, hunks, at(line)));
	}

	it("boilerplate dropped from a function that is still there never moves: 2 of 3, 3 of 4", () => {
		// Q1: t.Parallel and the timeout line of three dropped lines.
		const q1 = scenario([2, 3, 4], [2, 3]);
		expect(q1(2)).toMatch(/^(deleted|rewritten)/);
		expect(q1(3)).toMatch(/^(deleted|rewritten)/);
		// Q1b: three of four.
		const q1b = scenario([2, 3, 4, 5], [2, 3, 4]);
		expect(q1b(3)).toMatch(/^(deleted|rewritten)/);
		// Exactly half: two of four.
		expect(scenario([2, 3, 4, 5], [2, 3])(3)).toMatch(/^(deleted|rewritten)/);
	});

	it("the whole of what git removed, found together elsewhere, moved (an extracted method)", () => {
		const whole = scenario([3, 4], [3, 4]);
		expect(whole(3)).toBe(`changed ${OLD.length - 2 + 3} moved`);
		expect(whole(4)).toBe(`changed ${OLD.length - 2 + 4} moved`);
	});

	it("a generic line of a function deleted whole stays deleted though its text is in new code", () => {
		const old = [
			"func TestA(t *testing.T) {",
			"\tt.Parallel()",
			"\tcheckA(t)",
			"}",
			"func TestB(t *testing.T) {",
			"\tt.Parallel()",
			"\tcheckB(t)",
			"}",
		];
		const now = [
			"func TestB(t *testing.T) {",
			"\tt.Parallel()",
			"\tcheckB(t)",
			"}",
			"func TestC(t *testing.T) {",
			"\tt.Parallel()",
			"\tcheckC(t)",
			"}",
		];
		const hunks = [h(1, 4, 0, 0), h(8, 0, 5, 4)];
		expect(place(rewrite(old, now, hunks, at(2)))).toBe("deleted");
	});

	it("a deleted guard's `return nil` never lands on an unrelated one in the next function (Q7)", () => {
		const old = [
			"func a() error {",
			"\tif cached {",
			"\t\treturn nil",
			"\t}",
			"\treturn load()",
			"}",
		];
		const now = [
			"func a() error {",
			"\treturn load()",
			"}",
			"func b() error {",
			"\tsync()",
			"\treturn nil",
			"}",
		];
		expect(placeIn(old, now, 3)).toMatch(/^(deleted|rewritten)/);
	});
});

describe("fix round 4 (CAR-95 step 3)", () => {
	it("an `if` block of boilerplate dropped from a function that stays never moves into new code (Q9)", () => {
		const old = [
			"func TestA(t *testing.T) {",
			"\tif strict {",
			"\t\tt.Parallel()",
			"\t\tctx := context.Background()",
			"\t}",
			"\tgot := doA()",
			"\tassert.Equal(t, wantA, got)",
			"}",
			"",
			"func TestM(t *testing.T) {",
			"\tmiddle()",
			"}",
		];
		const now = [
			"func TestA(t *testing.T) {",
			"\tgot := doA()",
			"\tassert.Equal(t, wantA, got)",
			"}",
			"",
			"func TestM(t *testing.T) {",
			"\tmiddle()",
			"}",
			"",
			"func TestZ(t *testing.T) {",
			"\tt.Parallel()",
			"\tctx := context.Background()",
			"\tsrv := startServer(ctx)",
			"}",
		];
		for (const line of [2, 3, 4]) {
			expect(placeIn(old, now, line)).toMatch(/^(deleted|rewritten)/);
		}
	});

	it("a Python `with` block dropped from a test that stays never moves into a new test (Q11)", () => {
		const old = [
			"def test_a():",
			'    with mock.patch("svc.client"):',
			"        client = make_client(settings)",
			"        client.connect(timeout=5)",
			"    assert run() == 1",
			"",
			"def test_m():",
			"    pass",
		];
		const now = [
			"def test_a():",
			"    assert run() == 1",
			"",
			"def test_m():",
			"    pass",
			"",
			"def test_z():",
			"    client = make_client(settings)",
			"    client.connect(timeout=5)",
			"    assert ping(client)",
		];
		expect(placeIn(old, now, 2)).toMatch(/^(deleted|rewritten)/);
		expect(placeIn(old, now, 3)).toMatch(/^(deleted|rewritten)/);
	});

	it("text at the left margin that closes nothing still joins: Markdown, top-level Python, YAML", () => {
		const md = [
			"# Setup",
			"",
			"Install the command line tool with npm before anything else.",
			"Keep this line as it is.",
			"Configure the access token in the settings page before anything else.",
			"",
			"End.",
		];
		const mdNow = [
			"# Setup",
			"",
			"Configure the access token in the settings panel before anything else.",
			"Keep this line as it is.",
			"Install the command line tool with pnpm before anything else.",
			"",
			"End.",
		];
		const swap = [h(3, 1, 3, 1), h(5, 1, 5, 1)];
		expect(place(rewrite(md, mdNow, swap, at(5)))).toBe("changed 3");
		const py = [
			"import os",
			"",
			'DATABASE_URL = os.environ.get("DATABASE_URL", "sqlite:///local.db")',
			"DEBUG = False",
			'CACHE_URL = os.environ.get("CACHE_URL", "redis://localhost:6379")',
			"",
		];
		const pyNow = [
			"import os",
			"",
			'CACHE_URL = os.environ.get("CACHE_URL", "redis://cache:6379")',
			"DEBUG = False",
			'DATABASE_URL = os.environ.get("DATABASE_URL", "postgres://db/app")',
			"",
		];
		expect(place(rewrite(py, pyNow, swap, at(5)))).toBe("changed 3");
		const yaml = [
			"service_name: billing-api-production",
			"replicas: 3",
			"service_port: 8080",
			"log_level: info",
		];
		const yamlNow = [
			"service_port: 9090",
			"replicas: 3",
			"service_name: billing-api-staging",
			"log_level: info",
		];
		const yamlSwap = [h(1, 1, 1, 1), h(3, 1, 3, 1)];
		expect(place(rewrite(yaml, yamlNow, yamlSwap, at(1)))).toBe("changed 3");
	});

	it("a deleted line cut off by a block boundary from added code is rewritten, never deleted", () => {
		// f's statement deleted; past the kept `}` and g's opener, code is
		// added: whether it went there can't be told.
		const old = [
			"package x",
			"func f() {",
			"\tresult := transform(input, config.alphaOption)",
			"}",
			"func g() {}",
		];
		const now = [
			"package x",
			"func f() {",
			"}",
			"func g() {}",
			"func h() {",
			"\tother := build(config.betaOption)",
			"}",
		];
		const hunks = [h(3, 1, 2, 0), h(5, 0, 5, 3)];
		expect(place(rewrite(old, now, hunks, at(3)))).toMatch(/^rewritten/);
	});
});

describe("a range split by a move follows its larger part (CAR-95 step 3, fix round 1)", () => {
	const old = [
		"func a() {",
		"\tsetup()",
		"\ttotal := sumAll(items, weights)",
		'\treport.Write(total, "weighted sum")',
		"}",
		"",
		"func c() {",
		"\tone()",
		"}",
	];
	const now = [
		"func a() {",
		"\tsetup()",
		"}",
		"",
		"func c() {",
		"\tone()",
		"}",
		"",
		"func z() {",
		"\ttotal := sumAll(items, weights)",
		'\treport.Write(total, "weighted sum")',
		"}",
	];

	it("more of it moved: the moved lines", () => {
		expect(placeIn(old, now, 4, 2)).toBe("changed 10-11 moved");
	});

	it("more of it stayed: the lines that stayed, with all its old lines kept", () => {
		const p = placeThread(
			rewrite(old, now, lcsHunks(old, now), at(8, "RIGHT", 4)),
			() => 100,
		);
		expect(where(p)).toBe("changed 5-6");
		expect(p).toMatchObject({
			old: { startLine: 4, line: 8 },
			now: ["func c() {", "\tone()"],
		});
	});
});

describe("a partner contested by a look-alike elsewhere (CAR-95 step 3)", () => {
	const OLD = [
		"func TestParsesText(t *testing.T) {",
		"\tt.Parallel()",
		'\tassert.Equal(t, parse("plain words here"), want)',
		"}",
	];

	it("the look-alike whose surroundings match wins", () => {
		const now = [
			"func TestRejectsBadInput(t *testing.T) {",
			"\tt.Parallel()",
			'\tassert.Error(t, check("<not xml>"))',
			"}",
			"",
			"func TestParsesPlainText(t *testing.T) {",
			"\tt.Parallel()",
			'\tassert.Equal(t, parse("plain words here"), want)',
			"}",
		];
		// git kept old 2-4 as new 7-9: old 1 is replaced by new 1-6.
		expect(place(rewrite(OLD, now, [h(1, 1, 1, 6)], at(1)))).toBe("changed 6");
	});

	it("as alike, surroundings as alike: rewritten, never a pick", () => {
		const now = [
			"func TestRejectsBadInput(t *testing.T) {",
			"\tt.Parallel()",
			'\tassert.Equal(t, parse("plain words here"), want)',
			"}",
			"",
			"func TestParsesPlainText(t *testing.T) {",
			"\tt.Parallel()",
			'\tassert.Equal(t, parse("plain words here"), want)',
			"}",
		];
		expect(place(rewrite(OLD, now, [h(1, 1, 1, 6)], at(1)))).toBe("rewritten");
	});

	it("a partner nearby with a look-alike in a far hunk, neither clearer: rewritten", () => {
		const old = [
			"func load() {",
			"\tcached, err := cache.Touch(ctx, key, ext)",
			"\tif err != nil && cached != nil {",
			'\t\tlog("serving the cached report anyway", err)',
			"\t\treturn cached, nil",
			"\t}",
			"\tone()",
			"\ttwo()",
			"\tthree()",
			"\tfour()",
			"\tfive()",
			"\tsix()",
			"\treturn cached, err",
			"}",
		];
		const now = [
			"func load() {",
			"\tcached, err := cache.Get(ctx, key, ext)",
			"\tif cached == nil {",
			"\t\terr = errMissing",
			"\t}",
			"\tone()",
			"\ttwo()",
			"\tthree()",
			"\tfour()",
			"\tfive()",
			"\tsix()",
			"\tif err = cache.Touch(ctx, key, ext); err != nil {",
			'\t\tlog("serving the cached report anyway", err)',
			"\t}",
			"\treturn cached, nil",
			"}",
		];
		// Old 2-5 replaced by new 2-4; old 13 by new 12-15, past six().
		const hunks = [h(2, 4, 2, 3), h(13, 1, 12, 4)];
		expect(place(rewrite(old, now, hunks, at(2)))).toBe("rewritten near 1");
	});
});

describe("a range whose statements are all gone (CAR-95 step 3)", () => {
	it("doesn't live on in a `}` that stayed", () => {
		const old = [
			"func f() {",
			"\tfor _, c := range kids {",
			"\t\twalk(c)",
			"\t}",
			"\treturn out",
			"}",
		];
		const now = [
			"func f() {",
			"\tif len(stack) == 0 {",
			"\t\tfail()",
			"\t}",
			"\treturn out",
			"}",
		];
		expect(place(rewrite(old, now, [h(2, 2, 2, 2)], at(4, "RIGHT", 2)))).toBe(
			"deleted near 1",
		);
		// One statement kept: the range lives on.
		const kept = [...now.slice(0, 2), "\t\twalk(c)", ...now.slice(3)];
		expect(place(rewrite(old, kept, [h(2, 1, 2, 1)], at(4, "RIGHT", 2)))).toBe(
			"changed 3-4",
		);
	});
});

describe("a replaced hunk's CPU (CAR-95)", () => {
	// A 49 x 49 replaced hunk of unrelated lines of ~90 tokens (under every
	// pairing cap): no line has a partner, so every line of a range is
	// looked up, and the share step scores each against the whole hunk.
	const N = 49;
	const lineOf = (prefix: string, seed: number) =>
		`\t${Array.from({ length: 45 }, (_, k) => `${prefix}${(seed * 45 + k * 7) % 211}`).join(" + ")}`;
	const old = Array.from({ length: N }, (_, i) => lineOf("a", i));
	const now = Array.from({ length: N }, (_, i) => lineOf("b", i));
	/** A fresh input (its own mapper: nothing memoized from the last run). */
	const thread = (
		end: number,
		start = end,
		bd = createLineMapper([h(1, N, 1, N)]),
	) =>
		input({
			anchor: at(end, "RIGHT", start),
			diffs: {
				ac: IDENTITY,
				bd,
				cd: IDENTITY,
				oldLineText: (p) => old[p.line - 1] ?? null,
				newLineCount: { LEFT: N, RIGHT: N },
			},
			newLineText: (p) => now[p.line - 1] ?? null,
		});

	it("a range of the whole hunk costs about one line of it, not one per line", () => {
		expect(placeThread(thread(N, 1), () => N).kind).toBe("unplaced");
		const { best, ref, ratio } = bestCpuRatio(
			() => placeThread(thread(N, 1), () => N),
			() => placeThread(thread(25), () => N),
		);
		console.info(
			`range 1-${N}: ${best} µs against ${ref} µs for one line (bests); asserted ratio ${ratio.toFixed(2)}x`,
		);
		// Measured 1.4x on the devbox; with no memo per line, both ends
		// walked and each line re-tokenized per score: 24x.
		expect(ratio).toBeLessThan(5);
	});

	it("threads on one diff share its pairings: eight cost about one", () => {
		const { best, ref, ratio } = bestCpuRatio(
			() => {
				const bd = createLineMapper([h(1, N, 1, N)]);
				for (let i = 0; i < 8; i++)
					placeThread(thread(i * 6 + 1, i * 6 + 1, bd), () => N);
			},
			() => placeThread(thread(25), () => N),
		);
		console.info(
			`8 threads on one hunk: ${best} µs against ${ref} µs for one (bests); asserted ratio ${ratio.toFixed(2)}x`,
		);
		// Measured 1.1x; the pairings memoized per thread instead: 8.9x.
		expect(ratio).toBeLessThan(3);
	});
});

/** A random edit of `lines`: the new file and git's -U0 hunks. */
function edit(
	lines: readonly string[],
	steps: readonly { gap: number; remove: number; insert: string[] }[],
): { now: string[]; hunks: MapHunk[] } {
	const now: string[] = [];
	const hunks: MapHunk[] = [];
	let pos = 0;
	for (const step of steps) {
		const gap = Math.min(step.gap, lines.length - pos);
		now.push(...lines.slice(pos, pos + gap));
		pos += gap;
		const remove = Math.min(step.remove, lines.length - pos);
		if (remove + step.insert.length === 0) continue;
		hunks.push({
			oldStart: remove > 0 ? pos + 1 : pos,
			oldCount: remove,
			newStart: step.insert.length > 0 ? now.length + 1 : now.length,
			newCount: step.insert.length,
		});
		pos += remove;
		now.push(...step.insert);
	}
	now.push(...lines.slice(pos));
	return { now, hunks };
}

describe("the move search's CPU over a whole file (CAR-95 step 3)", () => {
	const BLOCK = [
		"\ttotal := sumAll(items, weights)",
		'\treport.Write(total, "weighted sum")',
		"\treturn total",
	];
	/**
	 * A file of `n` lines with every other one rewritten (one hunk each,
	 * joined into one region too large to pair) and BLOCK moved from its top
	 * to its end: a thread on BLOCK's middle line is found by the move
	 * search over every changed line. Every line shares words with the
	 * others, so the look-alike index has work too.
	 */
	function file(n: number) {
		const fill = (i: number, v: string) =>
			`\tcall${i}(items, weights, ${v}${i % 13})`;
		const old = [
			...BLOCK,
			...Array.from({ length: n }, (_, i) => fill(i, "a")),
		];
		const now = [
			...Array.from({ length: n }, (_, i) => fill(i, i % 2 ? "b" : "a")),
			...BLOCK,
		];
		const hunks = [h(1, BLOCK.length, 0, 0)];
		for (let i = 1; i < n; i += 2) {
			hunks.push(h(BLOCK.length + i + 1, 1, i + 1, 1));
		}
		hunks.push(h(old.length, 0, n + 1, BLOCK.length));
		return { old, now, hunks };
	}
	/**
	 * Threads on `lines` on a fresh mapper (nothing memoized from the last
	 * run), every thread of the file reading through the same two readers,
	 * as the server's do (threads.ts).
	 */
	const placeAll =
		(f: { old: string[]; now: string[]; hunks: MapHunk[] }, lines: number[]) =>
		() => {
			const bd = createLineMapper(f.hunks);
			const oldLineText = (p: { line: number }) => f.old[p.line - 1] ?? null;
			const newLineText = (p: { line: number }) => f.now[p.line - 1] ?? null;
			for (const line of lines) {
				placeThread(
					input({
						anchor: at(line),
						diffs: {
							ac: IDENTITY,
							bd,
							cd: IDENTITY,
							oldLineText,
							newLineCount: { LEFT: f.now.length, RIGHT: f.now.length },
						},
						newLineText,
					}),
					() => f.now.length,
				);
			}
		};
	/**
	 * Two threads: one on BLOCK, one on a rewritten line whose partner every
	 * other added line half resembles (the look-alike check).
	 */
	const placeIn = (f: ReturnType<typeof file>) =>
		placeAll(f, [2, BLOCK.length + 2]);

	it("finds the block", () => {
		const f = file(40);
		expect(place(rewrite(f.old, f.now, f.hunks, at(2)))).toBe(
			"changed 42 moved",
		);
	});

	it("a file four times as large costs about four of the quarter, not sixteen", () => {
		const big = file(1600);
		const small = file(400);
		const { best, ref, ratio } = bestCpuRatio(placeIn(big), () => {
			for (let i = 0; i < 4; i++) placeIn(small)();
		});
		console.info(
			`move search, 1600 lines: ${best} µs against ${ref} µs for four of 400 (bests); asserted ratio ${ratio.toFixed(2)}x`,
		);
		expect(ratio).toBeLessThan(2);
	});

	it("threads growing with the file: four times the lines and threads cost about four of the quarter", () => {
		// One thread every 10 lines, on rewritten lines and the block: a
		// lookup that scanned the file per thread would cost 16x here.
		const threadsOf = (f: ReturnType<typeof file>) => [
			2,
			...Array.from(
				{ length: Math.floor(f.old.length / 10) },
				(_, i) => BLOCK.length + 2 + i * 10,
			),
		];
		const big = file(1600);
		const small = file(400);
		const { best, ref, ratio } = bestCpuRatio(
			placeAll(big, threadsOf(big)),
			() => {
				for (let i = 0; i < 4; i++) placeAll(small, threadsOf(small))();
			},
		);
		console.info(
			`${threadsOf(big).length} threads on 1600 lines: ${best} µs against ${ref} µs for four of 400 (bests); asserted ratio ${ratio.toFixed(2)}x`,
		);
		expect(ratio).toBeLessThan(2);
	});

	it("a block among near-copies: four times the block costs about four of the quarter", () => {
		// A block of alike statements removed; eight near-copies of it added
		// (each line alike, not equal), one line of each equal: every equal
		// line's run meets look-alikes all the way (CAR-95 review, S3).
		const nearCopies = (length: number) => {
			const row = (i: number, v: string) =>
				`\tresult${i} := transform(input${i}, config.${v}Option, registry.lookup("key${i}"))`;
			const old = [
				"package x",
				"func f() {",
				...Array.from({ length }, (_, i) => row(i, "alpha")),
				"}",
				"func g() {}",
			];
			const now = ["package x", "func g() {}"];
			for (let c = 0; c < 8; c++) {
				now.push(
					`func f${c}() {`,
					...Array.from({ length }, (_, i) =>
						row(i, i === length / 2 ? "alpha" : `beta${c}`),
					),
					"}",
				);
			}
			return { old, now, hunks: lcsHunks(old, now) };
		};
		const threads = (length: number) => [3, length / 2 + 3, length + 2];
		const big = nearCopies(160);
		const small = nearCopies(40);
		const { best, ref, ratio } = bestCpuRatio(
			placeAll(big, threads(160)),
			() => {
				for (let i = 0; i < 4; i++) placeAll(small, threads(40))();
			},
		);
		console.info(
			`near-copies, block of 160: ${best} µs against ${ref} µs for four of 40 (bests); asserted ratio ${ratio.toFixed(2)}x`,
		);
		expect(ratio).toBeLessThan(2);
	});
});

describe("placeThread property (principle 2)", () => {
	const line = fc.constantFrom(
		"a := 1",
		"a := 2",
		"\ta := 1",
		"return a",
		"}",
		"",
		"log(a, b)",
	);
	it("every thread gets exactly one placement, inside the target when on a line", () => {
		fc.assert(
			fc.property(
				fc.array(line, { minLength: 1, maxLength: 15 }),
				fc.array(
					fc.record({
						gap: fc.integer({ min: 0, max: 3 }),
						remove: fc.integer({ min: 0, max: 3 }),
						insert: fc.array(line, { maxLength: 4 }),
					}),
					{ maxLength: 5 },
				),
				(old, steps) => {
					const { now, hunks } = edit(old, steps);
					for (let end = 1; end <= old.length; end++) {
						for (const start of [end, Math.max(1, end - 2)]) {
							const p = placeThread(
								rewrite(old, now, hunks, at(end, "RIGHT", start)),
								() => now.length,
							);
							expect(["placed", "changed", "unplaced"]).toContain(p.kind);
							if (p.kind === "placed" || p.kind === "changed") {
								expect(p.anchor.startLine).toBeGreaterThanOrEqual(1);
								expect(p.anchor.startLine).toBeLessThanOrEqual(p.anchor.line);
								expect(p.anchor.line).toBeLessThanOrEqual(now.length);
							}
							if (p.kind === "unplaced") {
								expect(["deleted", "rewritten", "reverted"]).toContain(p.fate);
							}
						}
					}
				},
			),
			{
				// Ranges whose stayed part crossed (CAR-431; seeds 254089949 and
				// -686400043): its start came out below its end.
				examples: [
					[
						["a := 1", "a := 1", "}", "a := 2", "a := 1", "a := 1"],
						[
							{ gap: 2, remove: 0, insert: ["a := 2"] },
							{ gap: 1, remove: 1, insert: ["a := 1"] },
							{ gap: 1, remove: 1, insert: ["a := 2", "return a"] },
						],
					],
					[
						["a := 2", "a := 1", "log(a, b)", "a := 1", "log(a, b)", "a := 1"],
						[
							{ gap: 0, remove: 1, insert: ["log(a, b)", "a := 1"] },
							{ gap: 1, remove: 0, insert: [] },
							{ gap: 0, remove: 2, insert: ["a := 1", "a := 2"] },
						],
					],
				],
			},
		);
	});
});

describe("moves, deletions and look-alikes never put a thread on a wrong line (CAR-95 step 3, property)", () => {
	/** Every thread on a line with a word lands on its true line, or nowhere. */
	function check(o: MoveDraw) {
		const { old, now, hunks, truth } = moveScenario(o);
		for (let line = 1; line <= old.length; line++) {
			if (!/\w/u.test(old[line - 1] ?? "")) continue;
			const p = placeThread(
				rewrite(old, now, hunks, at(line)),
				() => now.length,
			);
			if (p.kind !== "placed" && p.kind !== "changed") continue;
			expect(
				truth.get(line) ?? [],
				`old line ${line} (${old[line - 1]?.trim()}) on ${p.anchor.line} "${now[p.anchor.line - 1]?.trim()}"`,
			).toContain(p.anchor.line);
		}
	}
	const arb = moveDraws;

	it("with today's tuning", () => {
		fc.assert(fc.property(arb, check), { numRuns: 200 });
	});

	// A constant that only works at one value is a knife-edge: each
	// neighbouring setting must hold too.
	const nudges: Partial<typeof TUNING>[] = [
		{ contextLines: 2 },
		{ contextLines: 4 },
		{ minAlnum: 15 },
		{ minAlnum: 25 },
		{ contextMargin: 0.15 },
		{ contextMargin: 0.35 },
		{ contestMargin: 0.1 },
		{ contestMargin: 0.2 },
	];

	/** Old line `line`'s placement in a scenario, in brief: "changed 7 moved", "rewritten". */
	function placedIn(o: MoveDraw, line: number): string {
		const { old, now, hunks } = moveScenario(o);
		return brief(
			placeThread(rewrite(old, now, hunks, at(line)), () => now.length),
		);
	}

	/**
	 * CAR-431: a block moved up within its own hunk, past a statement edited
	 * in place there, leaves that statement's partner out of order (the
	 * pairing can't cross it). With its dropped neighbour, the two read as a
	 * block that left together for a copy of their function in new code,
	 * and the neighbour's thread landed on the copy. The edited version at
	 * home says the first one stayed: the neighbour is unplaced, the moved
	 * block still followed. The first draw failed on CI; the others came
	 * from a hunt on master (`fc.check(fc.property(moveDraws, check),
	 * { numRuns: 40000 })` once per tuning, today's and each nudge, random
	 * seeds): 5 of the 9 tunings found one, all of this shape. Each is
	 * checked at its own tuning (with exact placements) and at every other.
	 */
	const outOfOrder: {
		name: string;
		tuning: Partial<typeof TUNING>;
		draw: MoveDraw;
		/** Old line to its placement (`brief`), at `tuning`. */
		placed: Record<number, string>;
	}[] = [
		{
			name: "seed -701314806 (the ticket's, CI)",
			tuning: {},
			draw: {
				functions: [
					[2, 3],
					[-1, -1, -1, -1, 0, 2],
					[2, -1, 1, -1, -1],
					[-1, -1],
					[1, 1, -1],
					[-1, -1, -1, 4, 3],
					[0, -1, -1, 2, -1, -1],
					[4, 0, -1, -1, -1, -1],
					[0, -1],
					[3, 0, 1, -1],
					[1, 2, -1, -1, -1],
					[1, -1, -1, 4, -1],
					[-1, -1, -1, 1, -1, -1],
					[-1, 3, 1],
				],
				edits: [0],
				sizes: [0, 0, 0],
				dropNeighbour: [true, false, false],
				deleted: [],
				move: { fn: 1, at: 2, k: 2, to: 1 },
				drop: null,
				decoys: ["copy-function"],
				slots: [0, 0, 0, 0],
			},
			placed: { 7: "deleted", 8: "rewritten", 9: "changed 7", 10: "changed 8" },
		},
		{
			name: "seed 840776014",
			tuning: {},
			draw: {
				functions: [
					[-1, -1, -1, 4],
					[-1, -1, -1, 0],
					[1, -1, -1, -1],
					[-1, -1, 3, -1, -1],
					[-1, 1, 3, 0],
					[-1, -1, -1, -1, 4],
				],
				edits: [0],
				sizes: [0, 0, 0],
				dropNeighbour: [true, false, false],
				deleted: [],
				move: { fn: 0, at: 2, k: 2, to: 0 },
				drop: null,
				decoys: ["copy-function"],
				slots: [0, 0, 0, 0],
			},
			placed: { 2: "deleted", 3: "rewritten", 4: "changed 2", 5: "changed 3" },
		},
		{
			name: "seed 617238400",
			tuning: { minAlnum: 15 },
			draw: {
				functions: [
					[-1, 1, -1, 4, -1, -1],
					[-1, -1, -1, 0],
					[3, -1, -1],
					[4, -1, 4, -1, -1, -1],
					[4, -1, 1, -1],
					[-1, -1, -1, 3, -1],
				],
				edits: [23],
				sizes: [0, 0, 0],
				dropNeighbour: [true, false, false],
				deleted: [],
				move: { fn: 1, at: 2, k: 2, to: 1 },
				drop: null,
				decoys: ["copy-function"],
				slots: [0, 0, 0, 0],
			},
			placed: {
				11: "deleted",
				12: "rewritten",
				13: "changed 16",
				14: "changed 17",
			},
		},
		{
			name: "seed -1819574426",
			tuning: { contextMargin: 0.15 },
			draw: {
				functions: [
					[-1, -1, -1, -1, -1, -1],
					[-1, 3, -1],
					[-1, -1, 2],
					[2, -1, 1, 2, 2, 0],
					[-1, -1, -1, 3, 4, 4],
					[-1, -1, 4, -1],
					[-1, -1, -1, -1, -1, -1],
					[3, -1],
					[-1, -1, 2, 0, -1],
				],
				edits: [17],
				sizes: [0, 0, 0],
				dropNeighbour: [true, false, false],
				deleted: [],
				move: { fn: 6, at: 2, k: 2, to: 6 },
				drop: null,
				decoys: ["copy-function"],
				slots: [0, 0, 0, 0],
			},
			placed: {
				48: "deleted",
				49: "rewritten",
				50: "changed 55",
				51: "changed 56",
			},
		},
		{
			name: "seed 565992217",
			tuning: { contextMargin: 0.35 },
			draw: {
				functions: [
					[-1, -1],
					[2, -1, -1, -1, 2],
					[-1, -1, 1, 2, 2, -1],
					[3, 2],
					[1, 0, -1, -1, -1, -1],
					[-1, 3, 3, 3, -1, -1],
					[-1, -1, -1],
					[4, -1, 3, 3],
					[1, 2, 1, 0],
				],
				edits: [24],
				sizes: [0, 0, 0],
				dropNeighbour: [true, false, false],
				deleted: [],
				move: { fn: 2, at: 2, k: 2, to: 2 },
				drop: null,
				decoys: ["copy-function"],
				slots: [0, 0, 0, 0],
			},
			placed: {
				15: "deleted",
				16: "rewritten",
				17: "changed 22",
				18: "changed 23",
			},
		},
		{
			name: "seed 560166604",
			tuning: { contestMargin: 0.1 },
			draw: {
				functions: [
					[-1, 2, 3, 0],
					[-1, -1, 0, 4, -1],
					[2, 3, 0],
					[-1, -1],
					[4, 2, 4],
					[2, -1, 2, -1, 1, -1],
					[2, 1, 0, -1, 4, -1],
					[-1, -1, -1, -1, -1, -1],
					[-1, -1, -1, 3, 1],
					[-1, 0, -1, -1],
					[-1, -1, 2, 4, -1, 3],
					[-1, 0, 3, 3, 0, 1],
					[1, 3],
					[-1, 2, 2, -1],
				],
				edits: [0, 30],
				sizes: [0, 0, 0],
				dropNeighbour: [false, true, false],
				deleted: [],
				move: { fn: 1, at: 2, k: 2, to: 1 },
				drop: null,
				decoys: ["copy-edited", "copy-function"],
				slots: [0, 0, 0, 0],
			},
			placed: {
				9: "deleted",
				10: "rewritten",
				11: "changed 9",
				12: "changed 10",
			},
		},
		{
			// CAR-522: the edited line's hunk is cut off by a function's
			// close from an edit added just above it, so its partner nearby
			// can't be told ("unknown", not none); its edited version out of
			// order still says it stayed.
			name: "seed 527456262 (CI, CAR-522)",
			tuning: {},
			draw: {
				functions: [
					[-1, -1],
					[-1, -1, -1, -1, -1],
					[-1, -1, 0, 4, 2],
					[-1, -1, -1, -1, -1],
					[3, 0, -1],
					[-1, -1, -1, -1, -1],
					[2, -1, 3, -1, 4],
					[2, -1, -1, 4, -1, -1],
					[3, -1, -1, 2, -1, -1],
					[-1, -1, -1, -1],
					[3, -1, -1, 4, 2, -1],
					[4, -1, 1],
				],
				edits: [15, 14],
				sizes: [0, 0, 0],
				dropNeighbour: [true, false, false],
				deleted: [],
				move: { fn: 5, at: 2, k: 2, to: 5 },
				drop: null,
				decoys: ["copy-edited", "copy-edited", "copy-function"],
				slots: [0, 0, 0, 0],
			},
			placed: {
				37: "rewritten",
				38: "rewritten",
				39: "changed 55",
				40: "changed 56",
			},
		},
	];
	for (const c of outOfOrder) {
		it(`an edit out of order behind a block moved up in its hunk stays: ${c.name} (CAR-431)`, () => {
			const saved = { ...TUNING };
			try {
				Object.assign(TUNING, c.tuning);
				const got = Object.fromEntries(
					Object.keys(c.placed).map((l) => [l, placedIn(c.draw, Number(l))]),
				);
				expect(got).toEqual(c.placed);
				for (const nudge of [{}, ...nudges]) {
					Object.assign(TUNING, saved, nudge);
					check(c.draw);
				}
			} finally {
				Object.assign(TUNING, saved);
			}
		});
	}

	it("an edit in another hunk of the block settles a tie for the run inside it (CAR-563)", () => {
		// f2's `value16a`, `value17a` and `t.Parallel()` move up within
		// f2, `value19a` edited in a hunk of its own; a new g1002 holds a
		// copy of the same three lines. Before CAR-563 the two runs tied
		// (ambiguous: all three `rewritten`). The edit at home counts
		// against the copy's run only (its image isn't the edit), so the
		// run inside f2 wins and the threads are placed: the check is not
		// one-way past `carries` (trace.ts `editedInBlock`). From the
		// review's differential hunt over the move draws (seed 42).
		const draw: MoveDraw = {
			functions: [
				[-1, 1, 0, -1],
				[-1, 0, -1],
				[-1, -1, -1, -1, 0, -1],
				[-1, -1, -1, -1, -1],
				[-1, -1, 1, 0, -1],
				[-1, 4, 1],
			],
			edits: [16, 44],
			sizes: [1, 1, 0],
			dropNeighbour: [true, true, false],
			deleted: [1],
			move: { fn: 2, at: 2, k: 3, to: 2 },
			drop: null,
			decoys: ["second-block"],
			slots: [7, 4, 1, 1],
		};
		expect({
			17: placedIn(draw, 17),
			18: placedIn(draw, 18),
			19: placedIn(draw, 19),
		}).toEqual({
			17: "changed 9 moved",
			18: "changed 10 moved",
			19: "changed 11 moved",
		});
		const saved = { ...TUNING };
		try {
			for (const nudge of [{}, ...nudges]) {
				Object.assign(TUNING, saved, nudge);
				check(draw);
			}
		} finally {
			Object.assign(TUNING, saved);
		}
	});

	for (const nudge of nudges) {
		it(`with ${JSON.stringify(nudge)}`, () => {
			const saved = { ...TUNING };
			Object.assign(TUNING, nudge);
			try {
				fc.assert(fc.property(arb, check), { numRuns: 100 });
			} finally {
				Object.assign(TUNING, saved);
			}
		});
	}
});

describe("an edit out of order in its hunk reads as the same edit in order (CAR-431)", () => {
	/*
	 * The pairing keeps order: a line edited in place behind a block moved
	 * up past it in the same hunk has no partner there, and the move search
	 * used to count it gone. It now stays (trace.ts `editedOutOfOrder`), as
	 * when its edit is in order. That cuts both ways: a copy elsewhere no
	 * longer carries it with a neighbour (the property's fixed cases), and
	 * the lines a pure deletion's copy must carry no longer include it, so
	 * a copy of the hunk's other lines can carry them. Each case here is
	 * pinned against the same file with the edit in order.
	 */
	const placements = (
		old: string[],
		now: string[],
		hunks: MapHunk[],
		lines: number[],
	) =>
		Object.fromEntries(
			lines.map((l) => [
				l,
				brief(placeThread(rewrite(old, now, hunks, at(l)), () => now.length)),
			]),
		);
	/** Old lines `i` and `j` of `now` swapped: the edit put back in order. */
	const swap = (now: string[], i: number, j: number) => {
		const out = [...now];
		[out[i - 1], out[j - 1]] = [now[j - 1] as string, now[i - 1] as string];
		return out;
	};
	const G = (name: string) => [
		`func ${name}() {`,
		"\tx := 1",
		"\ty := 2",
		"\tz := 3",
		"\tw := 4",
		"\tv := 5",
		"\tu := 6",
		"}",
		"",
	];
	const C = "\tresult := computeTheValue(alpha, beta, gamma)";
	const D = "\tother := somethingElse(delta, epsilon, omicron, rho)";
	const A = "\tfirst := deletedLineOne(zeta, eta, theta)";
	const B = "\tsecond := deletedLineTwo(iota, kappa, lambda)";

	it("a pure deletion's copy elsewhere carries the hunk's other lines", () => {
		// C edited in place, crossed by D (edited too, paired first); A and B
		// deleted, found together in a function far below.
		const old = ["func f() {", C, D, A, B, "}", "", ...G("g")];
		const now = [
			"func f() {",
			"\tother := somethingElse(delta, epsilon, omicron, sigma)",
			"\tresult := computeTheValue(alpha, betaChanged, gammaChanged)",
			"}",
			"",
			...G("g"),
			"func copyOfF() {",
			A,
			B,
			"}",
		];
		const lines = [2, 3, 4, 5];
		const got = placements(old, now, lcsHunks(old, now), lines);
		expect(got).toEqual({
			2: "deleted",
			3: "changed 2",
			4: "changed 16 moved",
			5: "changed 17 moved",
		});
		const inOrder = swap(now, 2, 3);
		expect(placements(old, inOrder, lcsHunks(old, inOrder), [4, 5])).toEqual({
			4: "changed 16 moved",
			5: "changed 17 moved",
		});
	});

	it("an edit whose hunk is cut off from code added beside it decides nothing", () => {
		// The same, the copy right below `g`: the run is cut at `g`'s close
		// and C's partner can't be told ("unknown"), so it doesn't stay.
		const old = [
			"func f() {",
			C,
			D,
			A,
			B,
			"}",
			"",
			"func g() {",
			"\tx := 1",
			"}",
		];
		const now = [
			"func f() {",
			"\tother := somethingElse(delta, epsilon, omicron, sigma)",
			"\tresult := computeTheValue(alpha, betaChanged, gammaChanged)",
			"}",
			"",
			"func g() {",
			"\tx := 1",
			"}",
			"",
			"func copyOfF() {",
			A,
			B,
			"}",
		];
		expect(placements(old, now, lcsHunks(old, now), [4, 5])).toEqual({
			4: "rewritten",
			5: "rewritten",
		});
	});

	// The hunks below are the move scenario's (test/move-scenario.ts): the
	// moved block inside the hunk, as git gives it when it pairs the edit.
	const E = "\tresult := computeTheValue(alpha, beta, gamma)";
	const E2 = "\tresult := computeTheValue(alpha, betaChanged, gamma)";
	const M1 = "\tmovedUp := blockLineNumberOne(kappa, lambda, mu)";
	const M2 = "\tmovedToo := blockLineNumberTwo(nu, xi, omicron)";

	it("a partner nearby that a block moved onto is the line's own again", () => {
		// E edited out of order, its neighbour N deleted; L, in another
		// function, replaced by a copy of E and N: L's partner nearby is N's
		// copy. N no longer moves there with E (E stayed), so L keeps it.
		const N = "\ttotal := sumValues(first, second, fourth)";
		const L = "\ttotal := sumValues(first, second, third)";
		const E3 = "\tresult := computeTheValue(alpha, betaOther, gamma)";
		const head = [
			"func a() {",
			L,
			"\tdebugOnly(zz)",
			"\tt.Log(total)",
			"}",
			"",
		];
		const old = [...head, ...G("g"), "func b() {", E, N, M1, M2, "}"];
		const top = ["func a() {", E3, N, "\tt.Log(total)", "}", "", ...G("g")];
		const now = [...top, "func b() {", M1, M2, E2, "}"];
		const hunks = [h(2, 2, 2, 2), h(17, 4, 17, 3)];
		expect(placements(old, now, hunks, [2, 17, 18, 19, 20])).toEqual({
			2: "changed 3",
			17: "deleted",
			18: "rewritten",
			19: "changed 17",
			20: "changed 18",
		});
		const inOrder = [...top, "func b() {", E2, M1, M2, "}"];
		expect(placements(old, inOrder, hunks, [2, 18])).toEqual({
			2: "changed 3",
			18: "rewritten",
		});
	});

	it("of two copies, the one that holds what left wins", () => {
		// E edited out of order; N and F deleted. One copy holds E and N,
		// another N and F: N and F left together, E stayed.
		const N = "\ttotal := sumValues(first, second, fourth)";
		const F = "\tlogged := writeTheLog(total, verbose, sink)";
		const old = ["func b() {", E, N, F, M1, M2, "}", "", ...G("g"), ...G("h")];
		const tail = [
			...G("g"),
			"func c1() {",
			E,
			N,
			"}",
			"",
			...G("h"),
			"func c2() {",
			N,
			F,
			"}",
			"",
		];
		const hunks = [h(2, 5, 2, 3), h(16, 0, 15, 5), h(25, 0, 29, 5)];
		const now = ["func b() {", M1, M2, E2, "}", "", ...tail];
		const want = { 3: "changed 31 moved", 4: "changed 32 moved" };
		expect(placements(old, now, hunks, [3, 4])).toEqual(want);
		const inOrder = ["func b() {", E2, M1, M2, "}", "", ...tail];
		expect(placements(old, inOrder, hunks, [3, 4])).toEqual(want);
	});

	it("an edit in another hunk of the line's function keeps its deleted neighbour home (CAR-563)", () => {
		// TestSync's `snapshot` line moved down past two kept lines and was
		// edited (its own hunk); `checksum` beside it deleted. A new
		// function above holds a copy of both, `snapshot` edited otherwise.
		// The edit at home says `snapshot` stayed, so the copy carries only
		// `checksum`: one line, no move. The thread stays unplaced.
		const fn = (name: string, body: string[]) => [
			`func ${name}(t *testing.T) {`,
			...body.map((l) => `\t${l}`),
			"}",
			"",
		];
		const open = fn("TestOpen", [
			"t.Parallel()",
			"ctx := context.Background()",
			"conn := dialServer(ctx, address)",
			"require.NoError(t, conn.Ping())",
		]);
		const close = fn("TestClose", [
			"t.Parallel()",
			"session := startSession(conn, userName)",
			"require.NoError(t, session.Close())",
		]);
		const load = (args: string) =>
			fn("TestLoad", [
				"defer cancel()",
				"t.Parallel()",
				`account := openAccount(${args})`,
			]);
		const rest = [
			...fn("TestRetry", [
				"t.Parallel()",
				"attempts := retryPolicy(maxTries, backoff)",
				"require.Equal(t, 3, attempts)",
			]),
			...fn("TestQuota", [
				"t.Parallel()",
				"usage := measureQuota(tenant, window)",
				"require.Less(t, usage, limit)",
			]),
		];
		const old = [
			"package svc",
			"",
			...open,
			...close,
			...load("ledger, ownerID"),
			...fn("TestSync", [
				"snapshot := takeSnapshot(volume, region)",
				"checksum := hashContents(snapshot, sha256)",
				"replica := copyToReplica(snapshot, target)",
				"verified := verifyReplica(replica, checksum)",
				"report := buildReport(verified, started)",
			]),
			...rest,
		];
		const now = [
			"package svc",
			"",
			...open,
			...fn("TestSyncAgain", [
				"snapshot := takeSnapshot(volume, otherRegion)",
				"checksum := hashContents(snapshot, sha256)",
				"report := buildReport(verified, started)",
			]),
			...close,
			...load("ledger, ownerID, strict"),
			...fn("TestSync", [
				"replica := copyToReplica(snapshot, target)",
				"verified := verifyReplica(replica, checksum)",
				"snapshot := takeSnapshot(volume, zone)",
				"report := buildReport(verified, started)",
			]),
			...rest,
		];
		// git diff --diff-algorithm=myers -U0's hunks.
		const hunks = [
			h(9, 0, 10, 6),
			h(19, 1, 25, 1),
			h(23, 2, 28, 0),
			h(26, 0, 31, 1),
		];
		expect(placements(old, now, hunks, [19, 23, 24, 25, 26, 27])).toEqual({
			19: "changed 25",
			23: "rewritten",
			24: "rewritten",
			25: "placed 29",
			26: "placed 30",
			27: "placed 32",
		});
	});

	it("four times the functions cost about four of the quarter", () => {
		// Every function: an edit out of order behind a block moved up, its
		// neighbour deleted, and a copy of both far below; a thread on each
		// of the four: every neighbour's move search asks whether its edit
		// stayed.
		const file = (n: number) => {
			const stmt = (i: number, w: string) =>
				`\t${w}${i} := compute${w}${i}(input${i}, option${i}, extra${i})`;
			const old: string[] = [];
			const now: string[] = [];
			const hunks: MapHunk[] = [];
			const copies: string[] = [];
			for (let i = 0; i < n; i++) {
				const [e, d, m1, m2] = ["edit", "drop", "up", "too"].map((w) =>
					stmt(i, w),
				) as [string, string, string, string];
				hunks.push(h(old.length + 2, 4, now.length + 2, 3));
				old.push(`func f${i}() {`, e, d, m1, m2, "}", "");
				now.push(
					`func f${i}() {`,
					m1,
					m2,
					e.replace("option", "setting"),
					"}",
					"",
				);
				copies.push(`func c${i}() {`, e.replace("option", "other"), d, "}", "");
			}
			// Far below (past a kept function): not cut off from them.
			old.push(...G("g"));
			now.push(...G("g"));
			hunks.push(h(old.length, 0, now.length + 1, copies.length));
			now.push(...copies);
			const threads = Array.from({ length: n }, (_, i) => [
				7 * i + 2,
				7 * i + 3,
				7 * i + 4,
				7 * i + 5,
			]).flat();
			return { f: { old, now, hunks }, threads };
		};
		const one = file(1);
		expect(placements(one.f.old, one.f.now, one.f.hunks, [3])).toEqual({
			3: "rewritten",
		});
		const run = (x: ReturnType<typeof file>) => () => {
			const bd = createLineMapper(x.f.hunks);
			const oldLineText = (p: { line: number }) => x.f.old[p.line - 1] ?? null;
			const newLineText = (p: { line: number }) => x.f.now[p.line - 1] ?? null;
			for (const line of x.threads) {
				placeThread(
					input({
						anchor: at(line),
						diffs: {
							ac: IDENTITY,
							bd,
							cd: IDENTITY,
							oldLineText,
							newLineCount: { LEFT: x.f.now.length, RIGHT: x.f.now.length },
						},
						newLineText,
					}),
					() => x.f.now.length,
				);
			}
		};
		const big = file(160);
		const small = file(40);
		const { best, ref, ratio } = bestCpuRatio(run(big), () => {
			for (let i = 0; i < 4; i++) run(small)();
		});
		console.info(
			`edits out of order, 160 functions: ${best} µs against ${ref} µs for four of 40 (bests); asserted ratio ${ratio.toFixed(2)}x`,
		);
		expect(ratio).toBeLessThan(2);
	});

	it("a moved function eight times as long costs about eight of the eighth (CAR-563)", () => {
		// A function moved whole below another: four threads on it, each
		// move search asking, for every line of its run, whether the line
		// stayed edited in another hunk of its block. Each block is read
		// once per diff (trace.ts `Blocks`): read once per line of every
		// run, 320 lines cost about twice eight of 40 (measured: 1.7-2.1x,
		// against 0.6-0.9x memoized).
		const file = (n: number) => {
			const body = Array.from(
				{ length: n },
				(_, i) => `\tvalue${i} := compute${i}(input${i}, option${i})`,
			);
			const fn = ["func moved() {", ...body, "}", ""];
			const old = ["package p", "", ...fn, ...G("g")];
			const now = ["package p", "", ...G("g"), ...fn];
			const hunks = [
				h(3, fn.length, 2, 0),
				h(old.length, 0, now.length - fn.length + 1, fn.length),
			];
			const threads = [0, 1, 2, 3].map((q) => 4 + Math.floor((q * n) / 4));
			return { old, now, hunks, threads };
		};
		const small = file(40);
		// Below `g`: every line as many down as `g` is long.
		const shift = G("g").length;
		expect(
			placements(small.old, small.now, small.hunks, small.threads),
		).toEqual(
			Object.fromEntries(
				small.threads.map((l) => [l, `changed ${l + shift} moved`]),
			),
		);
		const run = (x: ReturnType<typeof file>) => () => {
			const bd = createLineMapper(x.hunks);
			const oldLineText = (p: { line: number }) => x.old[p.line - 1] ?? null;
			const newLineText = (p: { line: number }) => x.now[p.line - 1] ?? null;
			for (const line of x.threads) {
				placeThread(
					input({
						anchor: at(line),
						diffs: {
							ac: IDENTITY,
							bd,
							cd: IDENTITY,
							oldLineText,
							newLineCount: { LEFT: x.now.length, RIGHT: x.now.length },
						},
						newLineText,
					}),
					() => x.now.length,
				);
			}
		};
		const big = file(320);
		const { best, ref, ratio } = bestCpuRatio(run(big), () => {
			for (let i = 0; i < 8; i++) run(small)();
		});
		console.info(
			`a moved function of 320 lines: ${best} µs against ${ref} µs for eight of 40 (bests); asserted ratio ${ratio.toFixed(2)}x`,
		);
		expect(ratio).toBeLessThan(1.5);
	});
});

describe("validAnchor", () => {
	const ok: ThreadAnchorRef = {
		path: "a.ts",
		startSide: "RIGHT",
		startLine: 2,
		side: "RIGHT",
		line: 4,
	};
	it("takes a range inside the file", () => {
		expect(validAnchor(ok, count)).toBe(true);
	});
	it.each([
		["a line of 0", { line: 0 }],
		["a fractional line", { line: 2.5 }],
		["a start after the end", { startLine: 5 }],
		["a side that is none", { side: "UP" }],
		["an empty path", { path: "" }],
		["a path that is no file", { path: "missing.ts" }],
		["a line past the end", { line: 21 }],
	])("refuses %s", (_, over) => {
		expect(
			validAnchor({ ...ok, ...over } as unknown as ThreadAnchorRef, count),
		).toBe(false);
	});
});
