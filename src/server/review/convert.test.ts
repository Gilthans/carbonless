import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Cluster, FileSummary, Snapshot } from "../../shared/types.js";
import { convertLegacy, parseLine, sameProgress } from "./convert.js";
import { buildReviewView } from "./coverage.js";
import { type CrbEvent, isActivity, newEvent } from "./events.js";
import { foldProgress, isLegacyMark } from "./fold.js";

/*
 * Compaction's conversion of old-format marks into line marks (CAR-373):
 * no fold changes, and nothing old-format is left.
 */

const REV1 = "1".repeat(64);
const REV2 = "2".repeat(64);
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

const file = (path: string, clusters: Cluster[]): FileSummary => ({
	index: 0,
	path,
	status: "modified",
	binary: false,
	submodule: false,
	additions: 0,
	deletions: 0,
	clusters,
});

const fileLevel = (k: string): Cluster => ({
	key: k,
	kind: "file",
	label: "Mode changed",
	oldStart: 0,
	oldCount: 0,
	newStart: 0,
	newCount: 0,
	removed: [],
	added: [],
	lines: 0,
});

const ps1: Snapshot = {
	base: "b".repeat(40),
	head: "c".repeat(40),
	revision: REV1,
	files: [
		file("a.ts", [
			cluster(key(1), 10, 2, 10, 3),
			cluster(key(2), 20, 0, 21, 4),
		]),
		file("b.ts", [fileLevel(key(3)), cluster(key(4), 5, 1, 5, 1)]),
	],
};
/** PS2: key 1 moved down, key 2 reworked as key 5, b.ts renamed to c.ts. */
const ps2: Snapshot = {
	base: "b".repeat(40),
	head: "d".repeat(40),
	revision: REV2,
	files: [
		file("a.ts", [
			cluster(key(1), 14, 2, 14, 3),
			cluster(key(5), 25, 0, 26, 5),
		]),
		file("c.ts", [fileLevel(key(3)), cluster(key(4), 5, 1, 5, 1)]),
	],
};
const snapshots = new Map([
	[REV1, ps1],
	[REV2, ps2],
]);

let clock = 1000;
const ev = <E extends CrbEvent>(e: E): E => ({ ...e, ts: clock++ });
const start = (n: number, revision: string) =>
	ev(
		newEvent("patchset-started", "dan", {
			patchset: n,
			revision,
			mergeBase: "b".repeat(40),
			head: "c".repeat(40),
			...(n > 1 ? { since: n - 1 } : {}),
		}),
	);
const state = (
	revision: string,
	k: string,
	s: "reviewed" | "crossed-off" | "unreviewed",
	reason?: string,
) =>
	ev(
		newEvent("cluster-state", "dan", {
			patchset: revision,
			cluster: k,
			path: "x",
			state: s,
			...(reason ? { reason } : {}),
		}),
	);
const lines = (
	revision: string,
	k: string,
	s: "reviewed" | "crossed-off",
	ranges: [number, number][],
) =>
	ev(
		newEvent("lines-state", "dan", {
			patchset: revision,
			cluster: k,
			path: "x",
			state: s,
			lines: ranges,
		}),
	);

/** The latest activity's time, as Home's "last acted" reads it. */
const lastActed = (events: CrbEvent[]) =>
	Math.max(...events.filter(isActivity).map((e) => e.ts));

const text = (events: CrbEvent[]) => events.map((e) => JSON.stringify(e));
const parsed = (out: string[]) =>
	out.map(parseLine).filter((e): e is CrbEvent => e !== null);

/** Two patch sets with every kind of old mark and carry. */
function review(): CrbEvent[] {
	return [
		start(1, REV1),
		state(REV1, key(1), "reviewed"),
		state(REV1, key(2), "unreviewed"),
		lines(REV1, key(2), "reviewed", [[0, 2]]),
		lines(REV1, key(2), "crossed-off", [[3, 4]]),
		state(REV1, key(3), "crossed-off", "generated"),
		state(REV1, key(4), "reviewed"),
		start(2, REV2),
		ev(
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
		ev(
			newEvent(
				"carried",
				"dan",
				{
					from: 1,
					to: 2,
					rule: "rename",
					states: [
						{ key: key(3), state: "crossed-off" },
						{ key: key(4), state: "reviewed" },
					],
				},
				"auto",
			),
		),
		ev(
			newEvent(
				"lines-carried",
				"dan",
				{
					from: 1,
					to: 2,
					states: [
						{
							key: key(5),
							fromKey: key(2),
							state: "reviewed",
							lines: [[0, 2]],
							fromLines: [[0, 2]],
						},
					],
				},
				"auto",
			),
		),
		lines(REV2, key(5), "reviewed", [[4, 5]]),
		// Two thread events and a since mark, kept as they are.
		ev(
			newEvent("since-lines-state", "dan", {
				patchset: REV2,
				since: 1,
				path: "a.ts",
				reviewed: { old: [[3, 4]], new: [] },
				crossed: { old: [], new: [] },
			}),
		),
	];
}

describe("convertLegacy", () => {
	it("converts the same with a chapters event carrying the reset's id (CAR-536)", () => {
		const reviewed = state(REV1, key(1), "reviewed");
		const reset = state(REV1, key(1), "unreviewed");
		const events = [start(1, REV1), reviewed, reset];
		// A forged chapters line with the reset's id, stamped before it.
		const forged = JSON.stringify({
			v: 1,
			id: reset.id,
			ts: 5,
			by: "human",
			actor: "dan",
			type: "chapter-text",
			patchset: REV1,
			chapter: "01jf0000000000000000000001",
			title: "x",
		});
		const marksOf = (lines: string[]) =>
			foldProgress(parsed(lines), snapshots).marks;
		const clean = convertLegacy(text(events), snapshots, "dan");
		const withForged = convertLegacy(
			[...text(events), forged],
			snapshots,
			"dan",
		);
		expect(clean).not.toBeNull();
		expect(withForged).not.toBeNull();
		expect(marksOf(withForged as string[])).toEqual(marksOf(clean as string[]));
		// And the converted lines read unreviewed even without the forged one.
		expect(
			marksOf((withForged as string[]).filter((l) => l !== forged)),
		).toEqual(marksOf(clean as string[]));
		expect(marksOf(clean as string[])).toEqual(
			foldProgress(events, snapshots).marks,
		);
	});

	it("keeps layouts as they are, and sameProgress tells layouts apart (CAR-240)", () => {
		const cut = (line: number) => ({ o: line, n: null, by: "h" });
		const layout = (revision: string, path: string, line: number) =>
			ev(
				newEvent("cluster-layout", "dan", {
					patchset: revision,
					path,
					cuts: [cut(line)],
					joins: [],
				}),
			);
		const carry = ev(
			newEvent(
				"layout-carried",
				"dan",
				{
					from: 1,
					to: 2,
					files: [{ path: "a.ts", cuts: [cut(15)], joins: [] }],
				},
				"auto",
			),
		);
		const events = [
			...review(),
			layout(REV1, "a.ts", 11),
			carry,
			layout(REV2, "c.ts", 5),
		];
		const out = convertLegacy(text(events), snapshots, "dan");
		expect(out).not.toBeNull();
		const after = parsed(out as string[]);
		const a = foldProgress(events, snapshots);
		const b = foldProgress(after, snapshots);
		expect(b.layouts).toEqual(a.layouts);
		expect(b.layouts.get(REV2)?.size).toBe(2);
		expect(sameProgress(a, b, snapshots)).toBe(true);
		// A fold that lost a layout, or holds another, is not the same.
		const lost = foldProgress(
			events.filter((e) => e.type !== "layout-carried"),
			snapshots,
		);
		expect(sameProgress(a, lost, snapshots)).toBe(false);
		const moved = foldProgress(
			[...events, layout(REV1, "a.ts", 12)],
			snapshots,
		);
		expect(sameProgress(a, moved, snapshots)).toBe(false);
	});

	it("folds the same, carries and reasons kept, with no old-format event left", () => {
		const events = review();
		const out = convertLegacy(text(events), snapshots, "dan");
		expect(out).not.toBeNull();
		const after = parsed(out as string[]);
		expect(after.filter(isLegacyMark)).toEqual([]);
		const a = foldProgress(events, snapshots);
		const b = foldProgress(after, snapshots);
		expect(sameProgress(a, b, snapshots)).toBe(true);
		// Nothing that shows the latest activity moves (Home's "last acted").
		expect(lastActed(after)).toBe(lastActed(events));
		for (const snap of [ps1, ps2]) {
			expect(buildReviewView(snap, b)).toEqual(buildReviewView(snap, a));
		}
		// The carries stay the engine's.
		const view = buildReviewView(ps2, b).files.flatMap((f) => f.clusters);
		expect(view.find((c) => c.key === key(1))?.carried).toEqual({
			from: 1,
			rule: "exact",
		});
		expect(view.find((c) => c.key === key(3))).toMatchObject({
			state: "crossed-off",
			reason: "generated",
			carried: { from: 1, rule: "rename" },
		});
		expect(view.find((c) => c.key === key(5))?.linesCarried).toEqual({
			from: 1,
			lines: [[0, 2]],
		});
		// Lines it can't read are kept, in place.
		const odd = [text(events)[0] as string, '{"v":2,"type":"future"}'];
		const kept = convertLegacy(
			[...odd, ...text(events).slice(1)],
			snapshots,
			"dan",
		);
		expect(kept?.slice(0, 1)).toEqual(odd.slice(0, 1));
		expect(kept).toContain('{"v":2,"type":"future"}');
	});

	it("nothing to convert, or a snapshot missing: null (the lines stay)", () => {
		expect(convertLegacy(text([start(1, REV1)]), snapshots, "dan")).toBeNull();
		expect(
			convertLegacy(text(review()), new Map([[REV1, ps1]]), "dan"),
		).toBeNull();
	});

	it("folds the same for any old marks on PS1 carried into PS2", () => {
		const keys = [key(1), key(2), key(3), key(4)];
		const mark = fc.record({
			k: fc.constantFrom(...keys),
			how: fc.constantFrom("whole", "lines"),
			s: fc.constantFrom("reviewed", "crossed-off", "unreviewed"),
			r: fc.array(fc.constantFrom("r", "x", "-"), {
				minLength: 5,
				maxLength: 5,
			}),
		});
		fc.assert(
			fc.property(
				fc.array(mark, { maxLength: 10 }),
				fc.boolean(),
				(ms, carry) => {
					const events: CrbEvent[] = [start(1, REV1)];
					for (const { k, how, s, r } of ms) {
						const c = ps1.files
							.flatMap((f) => f.clusters)
							.find((x) => x.key === k) as Cluster;
						if (how === "whole" || c.kind === "file") {
							events.push(state(REV1, k, s as "reviewed"));
							continue;
						}
						events.push(state(REV1, k, "unreviewed"));
						for (const [want, st] of [
							["r", "reviewed"],
							["x", "crossed-off"],
						] as const) {
							const picked = r
								.slice(0, c.lines)
								.flatMap((p, n): [number, number][] =>
									p === want ? [[n, n + 1]] : [],
								);
							if (picked.length > 0) events.push(lines(REV1, k, st, picked));
						}
					}
					if (carry) {
						events.push(start(2, REV2));
						events.push(
							ev(
								newEvent(
									"carried",
									"dan",
									{
										from: 1,
										to: 2,
										rule: "exact",
										states: [
											{ key: key(1), state: "reviewed" },
											{ key: key(1), state: "crossed-off" },
											{ key: key(4), state: "reviewed" },
										],
									},
									"auto",
								),
							),
						);
					}
					const out = convertLegacy(text(events), snapshots, "dan");
					if (!events.some(isLegacyMark)) {
						expect(out).toBeNull();
						return;
					}
					expect(out).not.toBeNull();
					const after = parsed(out as string[]);
					expect(after.filter(isLegacyMark)).toEqual([]);
					// Every patch set reads the same, and Home's last action.
					const a = foldProgress(events, snapshots);
					const b = foldProgress(after, snapshots);
					for (const snap of [ps1, ps2]) {
						expect(buildReviewView(snap, b)).toEqual(buildReviewView(snap, a));
					}
					expect(lastActed(after)).toBe(lastActed(events));
				},
			),
		);
	});
});
