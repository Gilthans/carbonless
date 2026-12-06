import { describe, expect, it } from "vitest";
import type { LayoutCut, LayoutJoin } from "../../shared/layout.js";
import type { Cluster, FileSummary, Snapshot } from "../../shared/types.js";
import {
	type CrbEvent,
	MAX_EVENT_FILES,
	MAX_FILE_MARKS,
	newEvent,
	packCarries,
	packLineMarks,
	parseEventLines,
	validateForWrite,
} from "./events.js";
import {
	clusterStates,
	foldLegacy,
	foldProgress,
	legacyPatchsets,
} from "./fold.js";
import { CarryVerdicts, contentHash, textOf } from "./lineMarks.js";

/*
 * The fold by line (CAR-373): new-format events, old ones read through
 * the patch set's snapshot, and the two mixed.
 */

const REV1 = "1".repeat(64);
const REV2 = "2".repeat(64);
const key = (n: number) => n.toString(16).padStart(64, "0");

/** A cluster removing `r` lines from `oldStart` and adding `a` from `newStart`. */
function cluster(
	k: string,
	oldStart: number,
	r: number,
	newStart: number,
	a: number,
): Cluster {
	return {
		key: k,
		kind: "lines",
		oldStart,
		oldCount: r,
		newStart,
		newCount: a,
		// The same text wherever the cluster sits (a carry's content check).
		removed: Array.from({ length: r }, (_, i) => `${k} old ${i}`),
		added: Array.from({ length: a }, (_, i) => `${k} new ${i}`),
		lines: r + a,
	};
}

function file(path: string, clusters: Cluster[]): FileSummary {
	return {
		index: 0,
		path,
		status: "modified",
		binary: false,
		submodule: false,
		additions: 0,
		deletions: 0,
		clusters,
	};
}

const snap = (revision: string, files: FileSummary[]): Snapshot => ({
	base: "b".repeat(40),
	head: "h".repeat(40),
	revision,
	files,
});

/** PS1: a.ts with two clusters. */
const ps1 = snap(REV1, [
	file("a.ts", [cluster(key(1), 10, 2, 10, 3), cluster(key(2), 30, 0, 31, 2)]),
]);
/** PS2: the same two clusters, moved down 5 lines, and one more. */
const ps2 = snap(REV2, [
	file("a.ts", [
		cluster(key(1), 15, 2, 15, 3),
		cluster(key(2), 35, 0, 36, 2),
		cluster(key(3), 50, 1, 51, 1),
	]),
]);
const both = new Map([
	[REV1, ps1],
	[REV2, ps2],
]);

let clock = 1000;
const at = <E extends CrbEvent>(e: E): E => ({ ...e, ts: clock++ });

const started = (n: number, revision: string) =>
	at(
		newEvent("patchset-started", "dan", {
			patchset: n,
			revision,
			mergeBase: "b".repeat(40),
			head: "h".repeat(40),
			...(n > 1 ? { since: n - 1 } : {}),
		}),
	);

const lineMarks = (
	revision: string,
	marks: {
		state: "reviewed" | "crossed-off" | "unreviewed";
		old?: [number, number][];
		new?: [number, number][];
	}[],
	path = "a.ts",
	by: "human" | "auto" = "human",
) =>
	at(
		newEvent(
			"line-marks",
			"dan",
			{ patchset: revision, files: [{ path, marks }] },
			by,
		),
	);

const clusterState = (
	revision: string,
	k: string,
	state: "reviewed" | "crossed-off" | "unreviewed",
) =>
	at(
		newEvent("cluster-state", "dan", {
			patchset: revision,
			cluster: k,
			path: "a.ts",
			state,
		}),
	);

const states = (events: CrbEvent[], s: Snapshot, lookup = both) =>
	clusterStates(foldProgress(events, lookup), s);

describe("line-marks", () => {
	it("marks lines; a cluster whose lines are all marked one way is whole", () => {
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
				{ state: "crossed-off", new: [[31, 32]] },
			]),
		];
		const got = states(events, ps1);
		expect(got.get(key(1))).toEqual({ state: "reviewed" });
		expect(got.get(key(2))).toEqual({ state: "unreviewed", crossed: [[0, 1]] });
	});

	it("later wins; unreviewed clears; an AI's or auto's is never read", () => {
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			lineMarks(REV1, [{ state: "unreviewed", new: [[12, 13]] }]),
			lineMarks(REV1, [{ state: "reviewed", new: [[31, 33]] }], "a.ts", "auto"),
		];
		const got = states(events, ps1);
		expect(got.get(key(1))).toEqual({ state: "unreviewed", lines: [[0, 4]] });
		expect(got.has(key(2))).toBe(false);
	});

	it("an untick is a state of its own, as a stored unreviewed was (a carry never walks back past it)", () => {
		const events = [
			started(1, REV1),
			lineMarks(REV1, [{ state: "reviewed", new: [[31, 33]] }]),
			lineMarks(REV1, [{ state: "unreviewed", new: [[31, 33]] }]),
		];
		expect(states(events, ps1).get(key(2))).toEqual({ state: "unreviewed" });
		expect(states(events, ps1).has(key(1))).toBe(false);
	});

	it("needs no snapshot: a review with no old event folds without one", () => {
		const events = [
			started(1, REV1),
			lineMarks(REV1, [{ state: "reviewed", new: [[31, 33]] }]),
		];
		expect(legacyPatchsets(events)).toEqual([]);
		expect(states(events, ps1, new Map()).get(key(2))).toEqual({
			state: "reviewed",
		});
	});
});

describe("marks-carried", () => {
	const carry = (
		files: Record<string, unknown>[],
		from = 1,
		to = 2,
	): CrbEvent =>
		at(
			newEvent(
				"marks-carried",
				"dan",
				// biome-ignore lint/suspicious/noExplicitAny: test data, parsed shapes
				{ from, to, files: files as any },
				"auto",
			),
		);
	const k1 = ps1.files[0]?.clusters[0] as Cluster;
	const text = textOf(k1, [[0, k1.lines]]);
	const exact = {
		path: "a.ts",
		rule: "exact",
		state: "reviewed",
		check: contentHash(text.old, text.new),
		old: [[15, 17]],
		fromOld: [[10, 12]],
		new: [[15, 18]],
		fromNew: [[10, 13]],
	};

	it("carries the reviewer's own marks line by line, whole when all lines come", () => {
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			carry([exact]),
		];
		expect(states(events, ps2).get(key(1))).toEqual({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
	});

	it("carries only lines held in its state by hand (principle 2)", () => {
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 12]] },
				{ state: "crossed-off", new: [[12, 13]] },
			]),
			started(2, REV2),
			carry([exact]),
		];
		expect(states(events, ps2).get(key(1))).toEqual({
			state: "unreviewed",
			lines: [[0, 4]],
			linesCarried: { from: 1, lines: [[0, 4]] },
		});
	});

	it("carries a carried line further, hop by hop (CAR-443)", () => {
		const ps3 = snap("3".repeat(64), ps2.files);
		const lookup = new Map([...both, [ps3.revision, ps3]]);
		const same = {
			...exact,
			old: [[15, 17]],
			fromOld: [[15, 17]],
			new: [[15, 18]],
			fromNew: [[15, 18]],
		};
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			carry([exact]),
			started(3, ps3.revision),
			carry([same], 2, 3),
		];
		expect(states(events, ps3, lookup).get(key(1))).toEqual({
			state: "reviewed",
			carried: { from: 2, rule: "exact" },
		});
	});

	it("never carries on a line whose carry into the source failed its content check", () => {
		const ps3 = snap("3".repeat(64), ps2.files);
		const lookup = new Map([...both, [ps3.revision, ps3]]);
		const same = {
			...exact,
			old: [[15, 17]],
			fromOld: [[15, 17]],
			new: [[15, 18]],
			fromNew: [[15, 18]],
		};
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			// A bad carry into PS2: its lines read otherwise than its check says.
			carry([{ ...exact, check: contentHash(["k"], ["k"]) }]),
			started(3, ps3.revision),
			// A valid-looking carry on to PS3 (PS2's text is PS3's).
			carry([same], 2, 3),
		];
		expect(states(events, ps2, lookup).has(key(1))).toBe(false);
		expect(states(events, ps3, lookup).has(key(1))).toBe(false);
	});

	it("one verdict cache shared by two reviews of the same commits with other marks: each folds its own marks, never the other's (CAR-443)", () => {
		const ps3 = snap("3".repeat(64), ps2.files);
		const all = new Map([...both, [ps3.revision, ps3]]);
		const onlyLatest = new Map([[ps3.revision, ps3]]);
		const same = {
			...exact,
			old: [[15, 17]],
			fromOld: [[15, 17]],
			new: [[15, 18]],
			fromNew: [[15, 18]],
		};
		// Review A: PS1 reviewed whole, carried to PS2, then to PS3.
		const a = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			carry([exact]),
			started(3, ps3.revision),
			carry([same], 2, 3),
		];
		// Review B, the same snapshots: the line unticked at PS2.
		const b = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			carry([exact]),
			lineMarks(REV2, [{ state: "unreviewed", new: [[15, 16]] }]),
			started(3, ps3.revision),
			carry([same], 2, 3),
		];
		// Review C, the same snapshots: nothing marked at PS1.
		const c = [
			started(1, REV1),
			started(2, REV2),
			carry([exact]),
			started(3, ps3.revision),
			carry([same], 2, 3),
		];
		const verdicts = new CarryVerdicts();
		const need = [ps3.revision];
		// A judges PS2's checks on its snapshot; B and C read them kept.
		const stateA = clusterStates(foldProgress(a, all, need, verdicts), ps3);
		const foldB = foldProgress(b, onlyLatest, need, verdicts);
		const foldC = foldProgress(c, onlyLatest, need, verdicts);
		expect(foldB.unchecked.size).toBe(0);
		expect(stateA.get(key(1))).toEqual({
			state: "reviewed",
			carried: { from: 2, rule: "exact" },
		});
		// B: as folded with every snapshot and no shared cache.
		expect(clusterStates(foldB, ps3).get(key(1))).toEqual(
			clusterStates(foldProgress(b, all, need), ps3).get(key(1)),
		);
		expect(clusterStates(foldB, ps3).get(key(1))?.state).toBe("unreviewed");
		// C: nothing to carry, whatever A's verdicts say.
		expect(clusterStates(foldC, ps3).has(key(1))).toBe(false);
	});

	it("without the source's snapshot, carries on none of its carried lines (fail closed)", () => {
		const ps3 = snap("3".repeat(64), ps2.files);
		const same = {
			...exact,
			old: [[15, 17]],
			fromOld: [[15, 17]],
			new: [[15, 18]],
			fromNew: [[15, 18]],
		};
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			carry([exact]),
			// One own line at PS2 beside the carried ones.
			lineMarks(REV2, [{ state: "reviewed", new: [[17, 18]] }]),
			started(3, ps3.revision),
			carry([same], 2, 3),
		];
		const noPs2 = new Map([
			[REV1, ps1],
			[ps3.revision, ps3],
		]);
		const lookupAll = new Map([...both, [ps3.revision, ps3]]);
		expect(states(events, ps3, noPs2).get(key(1))).toEqual({
			state: "unreviewed",
			lines: [[4, 5]],
			linesCarried: { from: 2, lines: [[4, 5]] },
		});
		// PS2 is named unchecked: a caller builds it and folds again.
		expect([...foldProgress(events, noPs2, [ps3.revision]).unchecked]).toEqual([
			REV2,
		]);
		// Its verdicts, judged once on its snapshot, stand in for it after.
		const verdicts = new CarryVerdicts();
		foldProgress(events, lookupAll, [ps3.revision], verdicts);
		const again = foldProgress(events, noPs2, [ps3.revision], verdicts);
		expect(again.unchecked.size).toBe(0);
		expect(clusterStates(again, ps3).get(key(1))).toEqual({
			state: "reviewed",
			carried: { from: 2, rule: "exact" },
		});
	});

	it("never carries a line unticked at the patch set carried from, though carried into it", () => {
		const ps3 = snap("3".repeat(64), ps2.files);
		const lookup = new Map([...both, [ps3.revision, ps3]]);
		const same = {
			...exact,
			old: [[15, 17]],
			fromOld: [[15, 17]],
			new: [[15, 18]],
			fromNew: [[15, 18]],
		};
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			carry([exact]),
			// The reviewer unticks one carried line at PS2.
			lineMarks(REV2, [{ state: "unreviewed", new: [[15, 16]] }]),
			started(3, ps3.revision),
			carry([same], 2, 3),
		];
		expect(states(events, ps3, lookup).get(key(1))).toEqual({
			state: "unreviewed",
			lines: [
				[0, 2],
				[3, 5],
			],
			linesCarried: {
				from: 2,
				lines: [
					[0, 2],
					[3, 5],
				],
			},
		});
	});

	it("never takes a line carry from a patch set the target doesn't follow", () => {
		const ps3 = snap("3".repeat(64), ps2.files);
		const lookup = new Map([...both, [ps3.revision, ps3]]);
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			started(3, ps3.revision),
			carry([{ ...exact, rule: "lines" }], 1, 3),
		];
		expect(states(events, ps3, lookup).has(key(1))).toBe(false);
	});

	it("reads a renamed file's source at its old path", () => {
		const renamed = snap(REV2, [file("b.ts", [cluster(key(1), 15, 2, 15, 3)])]);
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			carry([{ ...exact, path: "b.ts", fromPath: "a.ts", rule: "rename" }]),
		];
		expect(
			states(
				events,
				renamed,
				new Map([
					[REV1, ps1],
					[REV2, renamed],
				]),
			).get(key(1)),
		).toEqual({ state: "reviewed", carried: { from: 1, rule: "rename" } });
	});

	it("carries nothing onto lines that read otherwise than its source did (the content check)", () => {
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			// A translation bug: the right source, the wrong target lines
			// (key 3's, which read otherwise).
			carry([
				{
					...exact,
					old: [[50, 51]],
					fromOld: [[10, 11]],
					new: [[51, 52]],
					fromNew: [[10, 11]],
					check: contentHash(["k"], ["k"]),
				},
			]),
		];
		expect(states(events, ps2).has(key(3))).toBe(false);
		// The same carry with the content its lines hold counts.
		const ok = [...events.slice(0, -1), carry([exact])];
		expect(states(ok, ps2).get(key(1))).toMatchObject({ state: "reviewed" });
	});

	it("drops an entry whose sides don't pair up", () => {
		const events = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			carry([{ ...exact, fromNew: [[10, 12]] }]),
		];
		expect(states(events, ps2).size).toBe(0);
	});
});

describe("old-format events", () => {
	it("read through the patch set's snapshot as the old fold did", () => {
		const events = [
			started(1, REV1),
			clusterState(REV1, key(1), "reviewed"),
			at(
				newEvent("lines-state", "dan", {
					patchset: REV1,
					cluster: key(2),
					path: "a.ts",
					state: "crossed-off",
					lines: [[1, 2]],
				}),
			),
		];
		expect(legacyPatchsets(events).map((p) => p.number)).toEqual([1]);
		const legacy = foldLegacy(events).statesByRevision.get(REV1);
		const got = states(events, ps1);
		expect(got.get(key(1))).toEqual(legacy?.get(key(1)));
		expect(got.get(key(2))).toEqual({ state: "unreviewed", crossed: [[1, 2]] });
	});

	it("give nothing without the snapshot, or with another one (fail closed)", () => {
		const events = [started(1, REV1), clusterState(REV1, key(1), "reviewed")];
		expect(states(events, ps1, new Map()).size).toBe(0);
		const other = { ...ps1, revision: REV2 };
		expect(
			foldProgress(events, new Map([[REV1, other]])).marks.get(REV1)?.size,
		).toBe(0);
	});

	it("a whole carry by cluster key reads as carried lines", () => {
		const events = [
			started(1, REV1),
			clusterState(REV1, key(1), "reviewed"),
			started(2, REV2),
			at(
				newEvent(
					"carried",
					"dan",
					{
						from: 1,
						to: 2,
						rule: "exact",
						states: [{ key: key(1), state: "reviewed" }],
					},
					"auto",
				),
			),
		];
		expect(states(events, ps2).get(key(1))).toEqual({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
	});

	it("an old carry into the patch set read still finds its source, whose snapshot isn't asked", () => {
		const head = [
			started(1, REV1),
			clusterState(REV1, key(1), "reviewed"),
			clusterState(REV1, key(2), "reviewed"),
			started(2, REV2),
		];
		const carried = at(
			newEvent(
				"carried",
				"dan",
				{
					from: 1,
					to: 2,
					rule: "exact",
					states: [{ key: key(1), state: "reviewed" }],
				},
				"auto",
			),
		);
		const lines = at(
			newEvent(
				"lines-carried",
				"dan",
				{
					from: 1,
					to: 2,
					states: [
						{
							key: key(2),
							fromKey: key(2),
							state: "reviewed",
							lines: [[0, 1]],
							fromLines: [[0, 1]],
						},
					],
				},
				"auto",
			),
		);
		const events = [...head, carried, lines];
		// Only PS2 asked: PS1's snapshot neither needed nor given.
		expect(legacyPatchsets(events, [REV2]).map((p) => p.number)).toEqual([2]);
		const lazy = foldProgress(events, new Map([[REV2, ps2]]), [REV2]);
		const got = clusterStates(lazy, ps2);
		expect(got.get(key(1))).toEqual({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
		expect(got.get(key(2))).toEqual({
			state: "unreviewed",
			lines: [[0, 1]],
			linesCarried: { from: 1, lines: [[0, 1]] },
		});
		expect(got).toEqual(states(events, ps2));
	});

	it("after a patch set's first new-format event, an old cluster-state still applies in order", () => {
		const events = [
			started(1, REV1),
			clusterState(REV1, key(1), "reviewed"),
			lineMarks(REV1, [{ state: "reviewed", new: [[31, 33]] }]),
			// An older crb unticks it after the upgrade.
			clusterState(REV1, key(1), "unreviewed"),
		];
		const got = states(events, ps1);
		expect(got.get(key(1))).toEqual({ state: "unreviewed" });
		expect(got.get(key(2))).toEqual({ state: "reviewed" });
	});

	it("drops an old carry out of a patch set holding new-format marks (its old state may be stale)", () => {
		const events = [
			started(1, REV1),
			clusterState(REV1, key(1), "reviewed"),
			lineMarks(REV1, [
				{ state: "unreviewed", old: [[10, 12]], new: [[10, 13]] },
			]),
			started(2, REV2),
			at(
				newEvent(
					"carried",
					"dan",
					{
						from: 1,
						to: 2,
						rule: "exact",
						states: [{ key: key(1), state: "reviewed" }],
					},
					"auto",
				),
			),
		];
		expect(states(events, ps2).has(key(1))).toBe(false);
		expect(states(events, ps1).get(key(1))).toEqual({ state: "unreviewed" });
	});

	it("an old key that resolves to a hunk now cut into pieces marks the pieces", () => {
		const hunk = key(9);
		const cut = snap(REV1, [
			file("a.ts", [
				{
					...cluster(key(10), 10, 1, 10, 1),
					split: { key: hunk, removedAt: 0, addedAt: 0, removed: 2 },
				},
				{
					...cluster(key(11), 11, 1, 11, 1),
					split: { key: hunk, removedAt: 1, addedAt: 1, removed: 2 },
				},
			]),
		]);
		const lookup = new Map([[REV1, cut]]);
		// Before the cut: read through the split carry; after it, by key.
		const before = [started(1, REV1), clusterState(REV1, hunk, "reviewed")];
		const afterCut = [
			started(1, REV1),
			lineMarks(REV1, [{ state: "reviewed", new: [[40, 41]] }]),
			clusterState(REV1, hunk, "crossed-off"),
		];
		for (const [events, state] of [
			[before, "reviewed"],
			[afterCut, "crossed-off"],
		] as const) {
			const got = states(events, cut, lookup);
			expect(got.get(key(10))).toEqual({ state });
			expect(got.get(key(11))).toEqual({ state });
		}
	});
});

describe("line-marks and marks-carried write rules", () => {
	const read = (e: unknown) => parseEventLines(`x\n${JSON.stringify(e)}`);
	const marks = (files: unknown) => ({
		...newEvent("line-marks", "dan", { patchset: REV1, files: [] }),
		files,
	});

	it("old-side line 0 only alone: never merged into a run of lines", () => {
		expect(
			read(
				marks([{ path: "a", marks: [{ state: "reviewed", old: [[0, 1]] }] }]),
			),
		).toHaveLength(1);
		expect(
			read(
				marks([{ path: "a", marks: [{ state: "reviewed", old: [[0, 5]] }] }]),
			),
		).toEqual([]);
		// Given apart, they still merge on read: refused too.
		expect(
			read(
				marks([
					{
						path: "a",
						marks: [
							{
								state: "reviewed",
								old: [
									[0, 1],
									[1, 3],
								],
							},
						],
					},
				]),
			),
		).toEqual([]);
		expect(
			read(
				marks([{ path: "a", marks: [{ state: "reviewed", new: [[0, 1]] }] }]),
			),
		).toEqual([]);
	});

	it("caps the files and marks of one event", () => {
		const file = (i: number) => ({
			path: `f${i}`,
			marks: [{ state: "reviewed", new: [[1, 2]] }],
		});
		expect(
			read(marks(Array.from({ length: MAX_EVENT_FILES }, (_, i) => file(i)))),
		).toHaveLength(1);
		expect(
			read(
				marks(Array.from({ length: MAX_EVENT_FILES + 1 }, (_, i) => file(i))),
			),
		).toEqual([]);
		const many = Array.from({ length: MAX_FILE_MARKS + 1 }, () => ({
			state: "reviewed",
			new: [[1, 2]],
		}));
		expect(read(marks([{ path: "a", marks: many }]))).toEqual([]);
	});

	it("a carry entry needs its content check", () => {
		const carry = (entry: Record<string, unknown>) => ({
			...newEvent(
				"marks-carried",
				"dan",
				{ from: 1, to: 2, files: [] },
				"auto",
			),
			files: [entry],
		});
		const entry = {
			path: "a",
			rule: "exact",
			state: "reviewed",
			new: [[1, 2]],
			check: "0123456789abcdef",
		};
		expect(read(carry(entry))).toHaveLength(1);
		const { check: _, ...none } = entry;
		expect(read(carry(none))).toEqual([]);
		expect(read(carry({ ...entry, check: "xyz" }))).toEqual([]);
	});
});

describe("writers split events under the caps", () => {
	it("a huge write by line packs into events that each pass the write rules, every range kept", () => {
		// 600 files, each 1,000 ranges a side: 1.2M ranges, far past one event.
		const ranges = (from: number): [number, number][] =>
			Array.from({ length: 1000 }, (_, i) => [from + i * 3, from + i * 3 + 1]);
		const files = Array.from({ length: 600 }, (_, f) => ({
			path: `src/f${f}.ts`,
			marks: [{ state: "reviewed" as const, old: ranges(1), new: ranges(2) }],
		}));
		const chunks = packLineMarks(files);
		expect(chunks.length).toBeGreaterThan(1);
		let total = 0;
		for (const chunk of chunks) {
			const e = newEvent("line-marks", "dan", { patchset: REV1, files: chunk });
			expect(() => validateForWrite(e)).not.toThrow();
			total += chunk.reduce(
				(n, f) =>
					n +
					f.marks.reduce(
						(m, x) => m + (x.old?.length ?? 0) + (x.new?.length ?? 0),
						0,
					),
				0,
			);
		}
		expect(total).toBe(600 * 2000);
		const entries = Array.from({ length: 400 }, (_, i) => ({
			path: `src/f${i}.ts`,
			rule: "exact" as const,
			state: "reviewed" as const,
			check: "0123456789abcdef",
			old: ranges(1),
			fromOld: ranges(2),
			new: ranges(2),
			fromNew: ranges(1),
		}));
		for (const chunk of packCarries(entries)) {
			const e = newEvent(
				"marks-carried",
				"dan",
				{ from: 1, to: 2, files: chunk },
				"auto",
			);
			expect(() => validateForWrite(e)).not.toThrow();
		}
	});
});

describe("cluster layouts (CAR-240)", () => {
	const cut = (line: number): LayoutCut => ({ before: ["o", line], by: "h" });
	const layout = (
		revision: string,
		cuts: LayoutCut[] | null,
		opts: { path?: string; by?: "human" | "ai" | "auto"; ts?: number } = {},
	): CrbEvent => {
		const e = newEvent(
			"cluster-layout",
			"dan",
			{
				patchset: revision,
				path: opts.path ?? "a.ts",
				cuts,
				joins: cuts === null ? null : [],
				...(opts.by === "ai"
					? { agent: { name: "claude", version: "1" } }
					: {}),
			} as never,
			opts.by ?? "human",
		);
		return opts.ts === undefined ? at(e) : { ...e, ts: opts.ts };
	};
	const carriedLayout = (
		files: { path: string; cuts: LayoutCut[]; joins: LayoutJoin[] }[],
		opts: { from?: number; to?: number; by?: "human" | "auto" } = {},
	): CrbEvent =>
		at(
			newEvent(
				"layout-carried",
				"dan",
				{ from: opts.from ?? 1, to: opts.to ?? 2, files },
				opts.by ?? "auto",
			),
		);
	const layoutsOf = (events: CrbEvent[]) => foldProgress(events, both).layouts;

	it("latest cluster-layout per (patchset, path) wins in (ts, id) order", () => {
		const first = layout(REV1, [cut(11)]);
		const second = layout(REV1, [cut(12)]);
		const other = layout(REV1, [cut(31)], { path: "b.ts" });
		const ai = layout(REV1, [cut(13)], { by: "ai" });
		const events = [started(1, REV1), first, second, other];
		const got = layoutsOf(events);
		expect(got.get(REV1)?.get("a.ts")).toEqual({ cuts: [cut(12)], joins: [] });
		expect(got.get(REV1)?.get("b.ts")).toEqual({ cuts: [cut(31)], joins: [] });
		// Whatever order the events come in.
		expect(layoutsOf([...events].reverse())).toEqual(got);
		// An agent's layout is a decision too, and the latest wins.
		expect(
			layoutsOf([...events, ai])
				.get(REV1)
				?.get("a.ts"),
		).toEqual({
			cuts: [cut(13)],
			joins: [],
		});
		// Same ts: the id orders them.
		const a = { ...layout(REV1, [cut(11)]), ts: 5000, id: "0a" };
		const b = { ...layout(REV1, [cut(12)]), ts: 5000, id: "0b" };
		expect(
			layoutsOf([started(1, REV1), b, a])
				.get(REV1)
				?.get("a.ts")?.cuts,
		).toEqual([cut(12)]);
		// The engine never writes one: an auto cluster-layout is ignored.
		const auto = layout(REV1, [cut(14)], { by: "auto" });
		expect(
			layoutsOf([...events, auto])
				.get(REV1)
				?.get("a.ts")?.cuts,
		).toEqual([cut(12)]);
	});

	it("layout-carried sets the target's layouts; a later cluster-layout wins; an earlier one (forged ts) loses to the carry", () => {
		const forged = layout(REV2, [cut(16)], { ts: 1 });
		const events = [
			started(1, REV1),
			layout(REV1, [cut(11)]),
			started(2, REV2),
			carriedLayout([{ path: "a.ts", cuts: [cut(16)], joins: [] }]),
		];
		const carriedOnly = layoutsOf(events);
		expect(carriedOnly.get(REV2)?.get("a.ts")).toEqual({
			cuts: [cut(16)],
			joins: [],
		});
		// The source keeps its own.
		expect(carriedOnly.get(REV1)?.get("a.ts")?.cuts).toEqual([cut(11)]);
		const later = layout(REV2, [cut(17)]);
		expect(
			layoutsOf([...events, later])
				.get(REV2)
				?.get("a.ts")?.cuts,
		).toEqual([cut(17)]);
		const forgedEarly = { ...forged, cuts: [cut(18)] };
		expect(
			layoutsOf([...events, forgedEarly])
				.get(REV2)
				?.get("a.ts")?.cuts,
		).toEqual([cut(16)]);
	});

	it("a reset (null) goes back to default", () => {
		const events = [
			started(1, REV1),
			layout(REV1, [cut(11)]),
			layout(REV1, null),
		];
		expect(layoutsOf(events).get(REV1)?.has("a.ts") ?? false).toBe(false);
		// And a layout after the reset holds again.
		expect(
			layoutsOf([...events, layout(REV1, [cut(12)])])
				.get(REV1)
				?.get("a.ts")?.cuts,
		).toEqual([cut(12)]);
	});

	it("layout events never change marks", () => {
		const marks = [
			started(1, REV1),
			lineMarks(REV1, [
				{ state: "reviewed", old: [[10, 11]], new: [[10, 13]] },
			]),
			clusterState(REV1, key(2), "crossed-off"),
			started(2, REV2),
		];
		const layouts = [
			layout(REV1, [cut(11)]),
			layout(REV1, [{ before: ["n", 31], by: "h" }]),
			layout(REV2, [cut(16)], { by: "ai" }),
			carriedLayout([{ path: "a.ts", cuts: [cut(16)], joins: [] }]),
			layout(REV1, null),
		];
		const without = foldProgress(marks, both);
		const withLayouts = foldProgress([...marks, ...layouts], both);
		expect(withLayouts.marks).toEqual(without.marks);
		expect(clusterStates(withLayouts, ps1)).toEqual(
			clusterStates(without, ps1),
		);
		expect(clusterStates(withLayouts, ps2)).toEqual(
			clusterStates(without, ps2),
		);
		expect(withLayouts.patchsets).toEqual(without.patchsets);
		expect(without.layouts.size).toBe(0);
	});

	it("layout-carried of an unknown patch set, or from >= to, is ignored", () => {
		const file = { path: "a.ts", cuts: [cut(16)], joins: [] };
		const base = [started(1, REV1), started(2, REV2)];
		for (const bad of [
			carriedLayout([file], { from: 1, to: 3 }),
			carriedLayout([file], { from: 7, to: 2 }),
			carriedLayout([file], { from: 2, to: 2 }),
			carriedLayout([file], { from: 2, to: 1 }),
			carriedLayout([file], { by: "human" }),
		]) {
			expect(layoutsOf([...base, bad]).size).toBe(0);
		}
		// A cluster-layout on a revision that is no patch set is ignored too.
		expect(layoutsOf([...base, layout("9".repeat(64), [cut(11)])]).size).toBe(
			0,
		);
	});
});
