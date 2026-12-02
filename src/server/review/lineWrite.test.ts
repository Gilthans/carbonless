import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	contains,
	type LineRanges,
	normalize,
	union,
} from "../../shared/lineRanges.js";
import { changeFor, marksOf } from "../../shared/pieces.js";
import type {
	Cluster,
	ClusterView,
	FileSummary,
	Snapshot,
	StateChange,
} from "../../shared/types.js";
import { buildReviewView, clusterView } from "./coverage.js";
import { type CrbEvent, newEvent } from "./events.js";
import { foldLegacy, foldProgress } from "./fold.js";
import { SideMarks } from "./lineMarks.js";
import { carriesOf, lineCarriesOf, lineWrite } from "./lineWrite.js";

/*
 * The writer by line (CAR-373): random hand marks written as line marks
 * and as the old events fold to the same states; an older crb reading a
 * review written by both never sees more reviewed than the reviewer left.
 */

const REV = "a".repeat(64);
const key = (n: number) => n.toString(16).padStart(64, "0");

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
		removed: Array.from({ length: r }, (_, i) => `- ${i}`),
		added: Array.from({ length: a }, (_, i) => `+ ${i}`),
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

const fileLevel: Cluster = {
	key: key(99),
	kind: "file",
	label: "Mode changed 100644 → 100755",
	oldStart: 0,
	oldCount: 0,
	newStart: 0,
	newCount: 0,
	removed: [],
	added: [],
	lines: 0,
};

const snapshot: Snapshot = {
	base: "b".repeat(40),
	head: "h".repeat(40),
	revision: REV,
	files: [
		file("a.ts", [
			cluster(key(1), 10, 2, 10, 3),
			cluster(key(2), 20, 0, 21, 4),
			cluster(key(3), 40, 3, 45, 0),
		]),
		file("b.ts", [fileLevel, cluster(key(4), 1, 1, 1, 1)]),
	],
};
const lookup = new Map([[REV, snapshot]]);
const clusters = snapshot.files.flatMap((f) =>
	f.clusters.map((c) => ({ path: f.path, c })),
);
const pathOf = (k: string) => clusters.find(({ c }) => c.key === k)?.path ?? "";

let clock = 1000;
const started = () =>
	newEvent(
		"patchset-started",
		"dan",
		{
			patchset: 1,
			revision: REV,
			mergeBase: snapshot.base,
			head: snapshot.head,
		},
		"human",
		clock++,
	);

/** What recordStates writes for `changes` now (its builder, without git). */
function writeNew(events: CrbEvent[], changes: StateChange[]): CrbEvent[] {
	const folded = foldProgress(events, lookup);
	const parts = changes.map((change) => {
		const c = clusters.find((x) => x.c.key === change.key)?.c as Cluster;
		const parted =
			change.reviewedLines !== undefined || change.crossedLines !== undefined;
		return {
			cluster: c,
			change,
			parted,
			payload: {
				path: pathOf(change.key),
				...(change.state === "crossed-off" && change.reason && !parted
					? { reason: change.reason }
					: {}),
			},
		};
	});
	const { resets, files } = lineWrite(
		snapshot,
		folded.marks.get(REV) ?? new Map(),
		foldLegacy(events).statesByRevision.get(REV),
		parts,
	);
	const out: CrbEvent[] = resets.map((k) =>
		newEvent(
			"cluster-state",
			"dan",
			{ patchset: REV, cluster: k, path: pathOf(k), state: "unreviewed" },
			"human",
			clock++,
		),
	);
	if (files.length > 0) {
		out.push(
			newEvent("line-marks", "dan", { patchset: REV, files }, "human", clock++),
		);
	}
	return out;
}

/** What a crb before CAR-373 wrote for `changes`. */
function writeOld(events: CrbEvent[], changes: StateChange[]): CrbEvent[] {
	const states = foldLegacy(events).statesByRevision.get(REV);
	const out: CrbEvent[] = [];
	for (const change of changes) {
		const c = clusters.find((x) => x.c.key === change.key)?.c as Cluster;
		const path = pathOf(change.key);
		const parted =
			change.reviewedLines !== undefined || change.crossedLines !== undefined;
		const normal = parted
			? changeFor(
					clusterView(c, states?.get(c.key)),
					change.reviewedLines ?? [],
					change.crossedLines ?? [],
				)
			: change;
		if (!normal.reviewedLines && !normal.crossedLines) {
			out.push(
				newEvent(
					"cluster-state",
					"dan",
					{
						patchset: REV,
						cluster: c.key,
						path,
						state: normal.state,
						...(normal.reason ? { reason: normal.reason } : {}),
					},
					"human",
					clock++,
				),
			);
			continue;
		}
		out.push(
			newEvent(
				"cluster-state",
				"dan",
				{ patchset: REV, cluster: c.key, path, state: "unreviewed" },
				"human",
				clock++,
			),
		);
		for (const [state, lines] of [
			["reviewed", normal.reviewedLines ?? []],
			["crossed-off", normal.crossedLines ?? []],
		] as const) {
			if (lines.length === 0) continue;
			out.push(
				newEvent(
					"lines-state",
					"dan",
					{ patchset: REV, cluster: c.key, path, state, lines },
					"human",
					clock++,
				),
			);
		}
	}
	return out;
}

/** A random hand change on one of the clusters. */
const changeArb: fc.Arbitrary<StateChange> = fc
	.tuple(
		fc.integer({ min: 0, max: clusters.length - 1 }),
		fc.constantFrom("whole", "lines"),
		fc.constantFrom("reviewed", "crossed-off", "unreviewed"),
		fc.array(fc.constantFrom("r", "x", "-"), { minLength: 5, maxLength: 5 }),
		fc.boolean(),
	)
	.map(([i, how, state, picks, reason]) => {
		const { c } = clusters[i] as { c: Cluster };
		if (how === "whole" || c.kind === "file") {
			return {
				key: c.key,
				state: state as StateChange["state"],
				...(state === "crossed-off" && reason ? { reason: "generated" } : {}),
			};
		}
		const pick = (want: string): LineRanges =>
			normalize(
				picks
					.slice(0, c.lines)
					.flatMap((p, n): [number, number][] =>
						p === want ? [[n, n + 1]] : [],
					),
			);
		return {
			key: c.key,
			state: "unreviewed" as const,
			reviewedLines: pick("r"),
			crossedLines: pick("x"),
		};
	});

/** Each cluster's view, without how it was stored. */
const viewOf = (events: CrbEvent[]) =>
	buildReviewView(snapshot, foldProgress(events, lookup)).files.flatMap((f) =>
		f.clusters.map((c) => ({
			key: c.key,
			state: c.state,
			reason: c.reason,
			...marksOf(c),
		})),
	);

describe("line marks and old events fold the same (CAR-373)", () => {
	it("for any hand marks, written either way", () => {
		fc.assert(
			fc.property(
				fc.array(fc.array(changeArb, { minLength: 1, maxLength: 3 }), {
					maxLength: 12,
				}),
				(writes) => {
					let fresh: CrbEvent[] = [started()];
					let old: CrbEvent[] = [...fresh];
					for (const changes of writes) {
						fresh = [...fresh, ...writeNew(fresh, changes)];
						old = [...old, ...writeOld(old, changes)];
					}
					expect(viewOf(fresh)).toEqual(viewOf(old));
					// Never a cluster-state, never a lines-state, on a review
					// written by line from the start.
					expect(
						fresh.filter(
							(e) => e.type === "cluster-state" || e.type === "lines-state",
						),
					).toEqual([]);
				},
			),
		);
	});

	it("upgraded mid-review: the same states, and an older crb never sees more reviewed than the reviewer left (GitDB 8)", () => {
		fc.assert(
			fc.property(
				fc.array(fc.array(changeArb, { minLength: 1, maxLength: 3 }), {
					maxLength: 6,
				}),
				fc.array(fc.array(changeArb, { minLength: 1, maxLength: 3 }), {
					maxLength: 6,
				}),
				(before, after) => {
					let mixed: CrbEvent[] = [started()];
					let old: CrbEvent[] = [...mixed];
					for (const changes of before) {
						mixed = [...mixed, ...writeOld(mixed, changes)];
						old = [...old, ...writeOld(old, changes)];
					}
					for (const changes of after) {
						mixed = [...mixed, ...writeNew(mixed, changes)];
						old = [...old, ...writeOld(old, changes)];
					}
					const truth = viewOf(mixed);
					expect(truth).toEqual(viewOf(old));
					// What a crb before line marks reads of the mixed review.
					const legacy = foldLegacy(mixed).statesByRevision.get(REV);
					for (const { c } of clusters) {
						const seen: ClusterView = clusterView(c, legacy?.get(c.key));
						const now = truth.find((t) => t.key === c.key);
						if (!now) throw new Error("no cluster");
						const { reviewed, crossed } = marksOf(seen);
						expect(contains(now.reviewed, reviewed)).toBe(true);
						expect(contains(union(now.reviewed, now.crossed), crossed)).toBe(
							true,
						);
					}
				},
			),
		);
	});
});

describe("lineWrite", () => {
	it("a tick beside carried lines leaves them carried (CAR-333)", () => {
		const events: CrbEvent[] = [
			started(),
			{
				...newEvent(
					"line-marks",
					"dan",
					{
						patchset: REV,
						files: [
							{ path: "a.ts", marks: [{ state: "reviewed", new: [[21, 25]] }] },
						],
					},
					"human",
				),
				ts: clock++,
			},
		];
		const folded = foldProgress(events, lookup);
		// Make 21-22 look carried.
		const fm = folded.marks.get(REV)?.get("a.ts");
		fm?.new.assign([[21, 23]], {
			state: "reviewed",
			carried: { from: 1, rule: "lines" },
		});
		const c = clusters[1]?.c as Cluster;
		const { files } = lineWrite(
			snapshot,
			folded.marks.get(REV) ?? new Map(),
			undefined,
			[
				{
					cluster: c,
					change: {
						key: c.key,
						state: "unreviewed",
						reviewedLines: [[0, 3]],
					},
					parted: true,
					payload: { path: "a.ts" },
				},
			],
		);
		expect(files).toEqual([
			{
				path: "a.ts",
				marks: [
					{ state: "reviewed", new: [[23, 24]] },
					{ state: "unreviewed", new: [[24, 25]] },
				],
			},
		]);
	});
});

describe("lineWrite against carries that fail their content check", () => {
	it("writes a tick on lines whose carry reads unreviewed, never keeping it 'carried'", () => {
		const c = clusters[1]?.c as Cluster;
		const marks = new Map();
		const fm = { old: new SideMarks(), new: new SideMarks() };
		// Lines 21-24 carried, but the check names other text.
		fm.new.assign([[21, 25]], {
			state: "reviewed",
			carried: {
				from: 1,
				rule: "lines",
				check: { hash: "0".repeat(16), old: [], new: [[21, 25]] },
			},
		});
		marks.set("a.ts", fm);
		const { files } = lineWrite(snapshot, marks, undefined, [
			{
				cluster: c,
				change: { key: c.key, state: "unreviewed", reviewedLines: [[0, 4]] },
				parted: true,
				payload: { path: "a.ts" },
			},
		]);
		expect(files).toEqual([
			{ path: "a.ts", marks: [{ state: "reviewed", new: [[21, 25]] }] },
		]);
	});
});

describe("lineWrite's reset (fail closed for an older crb)", () => {
	it("leaves a cluster's carried lines unmarked, never the reviewer's own", () => {
		const c = clusters[1]?.c as Cluster;
		// k2's lines 21-24 carried whole from PS1, as an old event set them.
		const folded = foldProgress([started()], lookup);
		const marks = folded.marks.get(REV) ?? new Map();
		const fm = { old: new SideMarks(), new: new SideMarks() };
		fm.new.assign([[21, 25]], {
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
		marks.set("a.ts", fm);
		const legacy = new Map([
			[
				c.key,
				{
					state: "reviewed" as const,
					carried: { from: 1, rule: "exact" as const },
				},
			],
		]);
		// Untick its first line.
		const { resets, files } = lineWrite(snapshot, marks, legacy, [
			{
				cluster: c,
				change: { key: c.key, state: "unreviewed", reviewedLines: [[1, 4]] },
				parted: true,
				payload: { path: "a.ts" },
			},
		]);
		expect(resets).toEqual([c.key]);
		// Only the change's own lines: the untick, and the ticks asked over
		// carried lines already holding them stay unwritten (the reset clears
		// them: unmarked, to read again).
		expect(files).toEqual([
			{ path: "a.ts", marks: [{ state: "unreviewed", new: [[21, 22]] }] },
		]);
	});
});

describe("carries by cluster key, as lines", () => {
	const later: Snapshot = {
		...snapshot,
		revision: "c".repeat(64),
		files: [
			file("a.ts", [cluster(key(1), 12, 2, 15, 3)]),
			file("c.ts", [cluster(key(4), 1, 1, 1, 1)]),
		],
	};

	it("every line of a carried cluster from its counterpart, the path when renamed", () => {
		expect(
			carriesOf(later, snapshot, "exact", [{ key: key(1), state: "reviewed" }]),
		).toEqual([
			{
				path: "a.ts",
				rule: "exact",
				state: "reviewed",
				check: expect.stringMatching(/^[0-9a-f]{16}$/),
				old: [[12, 14]],
				fromOld: [[10, 12]],
				new: [[15, 18]],
				fromNew: [[10, 13]],
			},
		]);
		expect(
			carriesOf(later, snapshot, "rename", [
				{ key: key(4), state: "crossed-off" },
			]),
		).toEqual([
			{
				path: "c.ts",
				fromPath: "b.ts",
				rule: "rename",
				state: "crossed-off",
				check: expect.stringMatching(/^[0-9a-f]{16}$/),
				old: [[1, 2]],
				new: [[1, 2]],
			},
		]);
	});

	it("a line carry by index, side by side; one pairing a removed line with an added one carries nothing", () => {
		expect(
			lineCarriesOf(later, snapshot, [
				{
					key: key(1),
					fromKey: key(1),
					state: "reviewed",
					lines: [[2, 4]],
					fromLines: [[2, 4]],
				},
			]),
		).toEqual([
			{
				path: "a.ts",
				rule: "lines",
				state: "reviewed",
				check: expect.stringMatching(/^[0-9a-f]{16}$/),
				new: [[15, 17]],
				fromNew: [[10, 12]],
			},
		]);
		expect(
			lineCarriesOf(later, snapshot, [
				{
					key: key(1),
					fromKey: key(1),
					state: "reviewed",
					lines: [[1, 2]],
					fromLines: [[2, 3]],
				},
			]),
		).toEqual([]);
	});
});
