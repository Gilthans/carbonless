import { describe, expect, it } from "vitest";
import type {
	ClusterView,
	FileView,
	ReviewView,
	StateChange,
} from "../types.js";
import { findLine, type Resolved, resolveMark } from "./marks.js";

const cluster = (
	key: string,
	removed: string[],
	added: string[],
	over: Partial<ClusterView> = {},
): ClusterView => ({
	key,
	kind: "lines",
	oldStart: 1,
	oldCount: removed.length,
	newStart: 1,
	newCount: added.length,
	removed,
	added,
	lines: removed.length + added.length,
	state: "unreviewed",
	...over,
});

const file = (path: string, clusters: ClusterView[]): FileView =>
	({
		index: 0,
		path,
		status: "modified",
		binary: false,
		submodule: false,
		additions: 0,
		deletions: 0,
		clusters,
		done: false,
		reviewed: false,
		crossedOff: false,
	}) as FileView;

const view = (files: FileView[]): ReviewView =>
	({
		revision: "rev",
		patchset: null,
		files,
		progress: {} as ReviewView["progress"],
	}) as ReviewView;

const changes = (r: Resolved): StateChange[] => {
	if ("dropped" in r) throw new Error(`dropped: ${r.dropped}`);
	return r.changes;
};

describe("findLine", () => {
	const f = file("a.ts", [
		cluster("c1", ["  old();"], ["  fresh();", "  keep();"]),
		cluster("c2", ["  dup();"], ["\tdup();"]),
	]);

	it("finds a line by its trimmed text, removed lines first", () => {
		expect(findLine(f, "fresh();")).toMatchObject({ index: 1 });
		expect(findLine(f, "old();")).toMatchObject({ index: 0 });
		expect(findLine(f, "keep();")).toMatchObject({ cluster: { key: "c1" } });
	});

	it("takes a side, and says why a name matches none or several", () => {
		expect(findLine(f, "+ dup();")).toMatchObject({ index: 1 });
		expect(findLine(f, "- dup();")).toMatchObject({ index: 0 });
		expect(findLine(f, "dup();")).toBe(
			'2 changed lines match "dup();" in a.ts',
		);
		expect(findLine(f, "nope")).toBe('no changed line "nope" in a.ts');
	});
});

describe("resolveMark", () => {
	const v = view([
		file("a.ts", [
			cluster("c1", ["old"], ["new", "more"]),
			cluster("c2", [], ["done"], { state: "reviewed" }),
			cluster("c3", [], ["half", "other"], { reviewedLines: [[0, 1]] }),
		]),
		file("b.ts", [cluster("d1", [], ["b"])]),
	]);

	it("marks the remaining clusters of a file, or of every file", () => {
		expect(
			changes(resolveMark(v, { do: "review-remaining", file: "a.ts" })),
		).toEqual([
			{ key: "c1", state: "reviewed" },
			{ key: "c3", state: "reviewed" },
		]);
		expect(
			changes(
				resolveMark(v, { do: "cross-remaining", reason: "generated" }),
			).map((c) => [c.key, c.state, c.reason]),
		).toEqual([
			["c1", "crossed-off", "generated"],
			// Its reviewed line stays reviewed, the rest crossed off (R21,
			// CAR-557): by lines, which take no reason.
			["c3", "unreviewed", undefined],
			["d1", "crossed-off", "generated"],
		]);
		expect(
			changes(resolveMark(v, { do: "cross-remaining", file: "a.ts" }))[1],
		).toEqual({
			key: "c3",
			state: "unreviewed",
			reviewedLines: [[0, 1]],
			crossedLines: [[1, 2]],
		});
	});

	it("marks a whole cluster named by one of its lines", () => {
		expect(
			changes(resolveMark(v, { do: "review", file: "a.ts", cluster: "more" })),
		).toEqual([{ key: "c1", state: "reviewed" }]);
		expect(
			changes(
				resolveMark(v, {
					do: "cross-off",
					file: "a.ts",
					cluster: "old",
					reason: "moved",
				}),
			),
		).toEqual([{ key: "c1", state: "crossed-off", reason: "moved" }]);
		expect(
			changes(
				resolveMark(v, { do: "unreview", file: "a.ts", cluster: "done" }),
			),
		).toEqual([{ key: "c2", state: "unreviewed" }]);
	});

	it("ticks lines as a piece's box does, keeping the cluster's other marks", () => {
		expect(
			changes(resolveMark(v, { do: "tick", file: "a.ts", lines: ["new"] })),
		).toEqual([{ key: "c1", state: "unreviewed", reviewedLines: [[1, 2]] }]);
		// The last unread line of a partly reviewed cluster: reviewed whole.
		expect(
			changes(resolveMark(v, { do: "tick", file: "a.ts", lines: ["other"] })),
		).toEqual([{ key: "c3", state: "reviewed" }]);
		expect(
			changes(resolveMark(v, { do: "untick", file: "a.ts", lines: ["half"] })),
		).toEqual([{ key: "c3", state: "unreviewed" }]);
		expect(
			changes(
				resolveMark(v, { do: "cross", file: "a.ts", lines: ["half", "old"] }),
			),
		).toEqual([
			{ key: "c3", state: "unreviewed", crossedLines: [[0, 1]] },
			{ key: "c1", state: "unreviewed", crossedLines: [[0, 1]] },
		]);
	});

	it("drops a mark on a file the review doesn't have", () => {
		expect(resolveMark(v, { do: "review-remaining", file: "nope.ts" })).toEqual(
			{ dropped: "no file nope.ts in the review" },
		);
		expect(
			resolveMark(v, { do: "tick", file: "nope.ts", lines: ["x"] }),
		).toEqual({ dropped: "no file nope.ts in the review" });
	});

	// Principle 2: a name that isn't exactly one line marks nothing.
	const dup = view([
		file("a.txt", [
			cluster("c1", [], ["dup", "one", "two"]),
			cluster("c2", [], ["dup"]),
		]),
	]);

	it("drops a tick naming a line twice, marking nothing", () => {
		expect(
			resolveMark(dup, { do: "tick", file: "a.txt", lines: ["dup"] }),
		).toEqual({ dropped: '2 changed lines match "dup" in a.txt' });
		// One good line beside the bad one: still nothing.
		expect(
			resolveMark(dup, { do: "tick", file: "a.txt", lines: ["one", "dup"] }),
		).toEqual({ dropped: expect.stringMatching(/2 changed lines match/) });
		expect(
			resolveMark(dup, { do: "review", file: "a.txt", cluster: "dup" }),
		).toEqual({ dropped: expect.stringMatching(/2 changed lines match/) });
	});

	it("drops a tick naming a line the head lacks", () => {
		expect(
			resolveMark(dup, { do: "tick", file: "a.txt", lines: ["three"] }),
		).toEqual({ dropped: 'no changed line "three" in a.txt' });
		expect(
			resolveMark(dup, { do: "cross-off", file: "a.txt", cluster: "- one" }),
		).toEqual({ dropped: 'no changed line "- one" in a.txt' });
	});

	it("never marks more lines than named", () => {
		const r = changes(
			resolveMark(dup, { do: "tick", file: "a.txt", lines: ["+ two"] }),
		);
		expect(r).toHaveLength(1);
		// The one line, of a 3-line cluster.
		expect(r[0]?.reviewedLines).toEqual([[2, 3]]);
	});

	it("review-remaining marks whitespace-only clusters too (Ignore whitespace off)", () => {
		const ws = view([
			file("w.txt", [
				cluster("w1", ["a  b"], ["a b"], { whitespaceOnly: true }),
				cluster("w2", [], ["real"]),
			]),
		]);
		expect(
			changes(resolveMark(ws, { do: "review-remaining", file: "w.txt" })).map(
				(c) => c.key,
			),
		).toEqual(["w1", "w2"]);
	});

	it("matches odd paths and texts as text only", () => {
		const odd = view([
			file("-x/a b.txt", [
				cluster("o1", [], [":(literal)*", "--upload-pack=x"]),
			]),
		]);
		expect(
			changes(
				resolveMark(odd, {
					do: "tick",
					file: "-x/a b.txt",
					lines: [":(literal)*"],
				}),
			),
		).toEqual([{ key: "o1", state: "unreviewed", reviewedLines: [[0, 1]] }]);
		expect(
			resolveMark(odd, { do: "tick", file: "-x/a b.txt", lines: ["*"] }),
		).toEqual({ dropped: expect.stringMatching(/no changed line/) });
	});
});
