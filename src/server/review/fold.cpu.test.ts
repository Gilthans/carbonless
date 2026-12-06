import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu.js";
import type { Cluster, Snapshot } from "../../shared/types.js";
import { type CrbEvent, newEvent } from "./events.js";
import { clusterStates, foldProgress } from "./fold.js";
import { CarryVerdicts, contentHash } from "./lineMarks.js";

/**
 * The fold by line (CAR-373) costs in proportion to the marks: a file of
 * 4x the clusters, each marked by its own write, against four of a
 * quarter (test/cpu.ts: linear ~1x, quadratic ~4x).
 */

const REV = "a".repeat(64);

function review(n: number): { snapshot: Snapshot; events: CrbEvent[] } {
	const clusters: Cluster[] = Array.from({ length: n }, (_, i) => ({
		key: i.toString(16).padStart(64, "0"),
		kind: "lines",
		oldStart: 10 + i * 10,
		oldCount: 2,
		newStart: 10 + i * 10,
		newCount: 3,
		removed: ["a", "b"],
		added: ["a", "b", "c"],
		lines: 5,
	}));
	const snapshot: Snapshot = {
		base: "b".repeat(40),
		head: "h".repeat(40),
		revision: REV,
		files: [
			{
				index: 0,
				path: "a.ts",
				status: "modified",
				binary: false,
				submodule: false,
				additions: 0,
				deletions: 0,
				clusters,
			},
		],
	};
	const events: CrbEvent[] = [
		newEvent(
			"patchset-started",
			"dan",
			{
				patchset: 1,
				revision: REV,
				mergeBase: "b".repeat(40),
				head: "h".repeat(40),
			},
			"human",
			1,
		),
	];
	clusters.forEach((c, i) => {
		events.push(
			newEvent(
				"line-marks",
				"dan",
				{
					patchset: REV,
					files: [
						{
							path: "a.ts",
							marks: [
								{
									state: i % 3 === 0 ? "crossed-off" : "reviewed",
									old: [[c.oldStart, c.oldStart + 2]],
									new: [[c.newStart, c.newStart + (i % 2 === 0 ? 3 : 1)]],
								},
							],
						},
					],
				},
				"human",
				2 + i,
			),
		);
	});
	return { snapshot, events };
}

const foldOf =
	({ snapshot, events }: ReturnType<typeof review>) =>
	() => {
		clusterStates(foldProgress(events), snapshot);
	};

describe("foldProgress CPU (CAR-373)", () => {
	it("scales linearly with a file's marked clusters", () => {
		const whole = review(2000);
		const quarter = review(500);
		const { ratio } = bestCpuRatio(foldOf(whole), () => {
			for (let k = 0; k < 4; k++) foldOf(quarter)();
		});
		expect(ratio).toBeLessThan(2);
	});
});

/**
 * A review of `n` patch sets on one cluster of 40 lines, each carrying
 * the last's marks (its own and those carried into it: CAR-443) and the
 * reviewer ticking one more line and unticking another, so every patch
 * set's marks mix own and carried lines.
 */
function chain(n: number): {
	snapshot: Snapshot;
	events: CrbEvent[];
	snapshots: Map<string, Snapshot>;
} {
	const LINES = 40;
	const cluster: Cluster = {
		key: "c".repeat(64),
		kind: "lines",
		oldStart: 10,
		oldCount: 0,
		newStart: 10,
		newCount: LINES,
		removed: [],
		added: Array.from({ length: LINES }, (_, i) => `line ${i}`),
		lines: LINES,
	};
	const rev = (k: number) => k.toString(16).padStart(64, "0");
	const snapshot = (k: number): Snapshot => ({
		base: "b".repeat(40),
		head: "h".repeat(40),
		revision: rev(k),
		files: [
			{
				index: 0,
				path: "a.ts",
				status: "modified",
				binary: false,
				submodule: false,
				additions: 0,
				deletions: 0,
				clusters: [cluster],
			},
		],
	});
	const check = contentHash([], cluster.added);
	const events: CrbEvent[] = [];
	let ts = 1;
	const mark = (k: number, state: "reviewed" | "unreviewed", line: number) =>
		newEvent(
			"line-marks",
			"dan",
			{
				patchset: rev(k),
				files: [{ path: "a.ts", marks: [{ state, new: [[line, line + 1]] }] }],
			},
			"human",
			ts++,
		);
	for (let k = 1; k <= n; k++) {
		events.push(
			newEvent(
				"patchset-started",
				"dan",
				{
					patchset: k,
					revision: rev(k),
					mergeBase: "b".repeat(40),
					head: "h".repeat(40),
					...(k > 1 ? { since: k - 1 } : {}),
				},
				"human",
				ts++,
			),
		);
		if (k > 1) {
			events.push(
				newEvent(
					"marks-carried",
					"dan",
					{
						from: k - 1,
						to: k,
						files: [
							{
								path: "a.ts",
								rule: "exact",
								state: "reviewed",
								check,
								new: [[10, 10 + LINES]],
							},
						],
					},
					"auto",
					ts++,
				),
			);
		}
		events.push(mark(k, "reviewed", 10 + (k % LINES)));
		events.push(mark(k, "unreviewed", 10 + ((k * 7) % LINES)));
	}
	const snapshots = new Map(
		Array.from({ length: n }, (_, i) => {
			const s = snapshot(i + 1);
			return [s.revision, s] as const;
		}),
	);
	return { snapshot: snapshot(n), events, snapshots };
}

/**
 * A recount as Home and the session make it once a chain was counted: the
 * latest patch set needed (its closure walked), only its snapshot given,
 * every source's carried lines checked through the kept verdicts.
 */
const chainFoldOf =
	({ snapshot, events }: ReturnType<typeof chain>, verdicts: CarryVerdicts) =>
	() => {
		const need = [snapshot.revision];
		const lookup = new Map([[snapshot.revision, snapshot]]);
		const progress = foldProgress(events, lookup, need, verdicts);
		if (progress.unchecked.size > 0) throw new Error("a source unchecked");
		clusterStates(progress, snapshot);
	};

/** Verdicts as a first count leaves them: every source judged on its snapshot. */
const warmed = (c: ReturnType<typeof chain>): CarryVerdicts => {
	const verdicts = new CarryVerdicts();
	foldProgress(c.events, c.snapshots, [c.snapshot.revision], verdicts);
	return verdicts;
};

describe("foldProgress CPU across patch sets (CAR-443)", () => {
	it("a mark carried on through every patch set costs the same per patch set", () => {
		const whole = chain(400);
		const quarter = chain(100);
		// Not vacuous: the last patch set holds lines carried from far back.
		const wholeVerdicts = warmed(whole);
		const quarterVerdicts = warmed(quarter);
		// Not vacuous: a recount with only the latest snapshot and the kept
		// verdicts holds lines carried from far back.
		const last = clusterStates(
			foldProgress(
				whole.events,
				new Map([[whole.snapshot.revision, whole.snapshot]]),
				[whole.snapshot.revision],
				wholeVerdicts,
			),
			whole.snapshot,
		);
		const entry = [...last.values()][0];
		expect(entry?.linesCarried?.from).toBe(399);
		expect(
			(entry?.lines ?? []).reduce((n, [a, b]) => n + b - a, 0),
		).toBeGreaterThan(10);
		const { ratio } = bestCpuRatio(chainFoldOf(whole, wholeVerdicts), () => {
			for (let k = 0; k < 4; k++) chainFoldOf(quarter, quarterVerdicts)();
		});
		expect(ratio).toBeLessThan(2);
	});
});
