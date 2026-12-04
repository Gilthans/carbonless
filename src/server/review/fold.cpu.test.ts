import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu.js";
import type { Cluster, Snapshot } from "../../shared/types.js";
import { type CrbEvent, newEvent } from "./events.js";
import { clusterStates, foldProgress } from "./fold.js";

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
