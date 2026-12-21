import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../test/cpu.js";
import { orderedRows } from "./displayOrder.js";
import { editLayout, type LayoutEdit } from "./layout.js";
import { unitClusters } from "./layoutMarks.js";
import { withoutWhitespaceOnly } from "./progress.js";
import type { Cluster, ClusterView, FileView, StoredLayout } from "./types.js";

/**
 * A render under a custom layout costs about what one under the default
 * does (CAR-456). The page's rows, tree and header read a file's units
 * (unitClusters) on every render, through withoutWhitespaceOnly when
 * "Ignore whitespace" is on; the layout's clusters are memoized on the
 * clusters array, so that array must be the same one render after render.
 */

/** `n` clusters of 3 removed and 3 added lines, the first `ws` whitespace-only. */
function snapshot(n: number, ws: number): Cluster[] {
	return Array.from({ length: n }, (_, i): Cluster => {
		const removed = [0, 1, 2].map((j) => `  old(${i}, ${j});`);
		const added = [0, 1, 2].map((j) => `  next(${i}, ${j});`);
		return {
			key: `k${i}`,
			kind: "lines",
			label: "",
			oldStart: 1 + 10 * i,
			oldCount: 3,
			newStart: 1 + 10 * i,
			newCount: 3,
			removed,
			added,
			lines: 6,
			...(i < ws ? { whitespaceOnly: true as const } : {}),
		};
	});
}

function layoutOf(clusters: Cluster[], edits: LayoutEdit[]): StoredLayout {
	const rows = orderedRows(clusters);
	let stored: StoredLayout | null = null;
	for (const edit of edits) {
		const r = editLayout(rows, clusters, stored, edit, "human");
		if (!r.ok) throw new Error(r.reason);
		stored = r.layout;
	}
	if (!stored) throw new Error("no layout");
	return stored;
}

/** Each of the first `n` clusters cut after its first line. */
const cuts = (clusters: Cluster[], n: number): LayoutEdit[] =>
	clusters.slice(0, n).map((c) => ({
		op: "split",
		from: ["o", c.oldStart],
		to: ["o", c.oldStart],
	}));

const fileOf = (clusters: ClusterView[], layout?: StoredLayout): FileView =>
	({
		index: 0,
		path: "big.ts",
		status: "modified",
		binary: false,
		submodule: false,
		additions: 0,
		deletions: 0,
		clusters,
		...(layout ? { layout } : {}),
		done: false,
		reviewed: false,
		crossedOff: false,
	}) as FileView;

const unmarked = (c: Cluster): ClusterView => ({ ...c, state: "unreviewed" });

describe("layout units per render (CAR-456)", () => {
	const snap = snapshot(150, 10);
	const layout = layoutOf(snap, cuts(snap.slice(10), 60));
	const clusters = snap.map(unmarked);
	const withLayout = fileOf(clusters, layout);
	const plain = fileOf(clusters);

	it("with Ignore whitespace on, a custom layout's render costs about what the default's does", () => {
		expect(unitClusters(withoutWhitespaceOnly(withLayout))).toHaveLength(200);
		// Measured on the dev machine: 1.36-1.43x with the memo holding;
		// 612x when each call built a new filtered array (the layout's
		// clusters rebuilt per render).
		const { ratio } = bestCpuRatio(
			() => unitClusters(withoutWhitespaceOnly(withLayout)),
			() => unitClusters(withoutWhitespaceOnly(plain)),
		);
		expect(ratio).toBeLessThan(10);
	});

	it("a mark or a layout edit still shows at once with the switch on", () => {
		const before = unitClusters(withoutWhitespaceOnly(withLayout));
		expect(before.every((c) => c.state === "unreviewed")).toBe(true);
		// A mark: a new clusters array, every line reviewed.
		const marked = fileOf(
			snap.map((c): ClusterView => ({ ...c, state: "reviewed" })),
			layout,
		);
		const after = unitClusters(withoutWhitespaceOnly(marked));
		expect(after).toHaveLength(200);
		expect(after.every((c) => c.state === "reviewed")).toBe(true);
		// A layout edit: one more cut, one more unit, over the same clusters.
		const target = snap[100] as Cluster;
		const edited = layoutOf(snap, [
			...cuts(snap.slice(10), 60),
			{ op: "split", from: ["o", target.oldStart], to: ["o", target.oldStart] },
		]);
		const units = unitClusters(withoutWhitespaceOnly(fileOf(clusters, edited)));
		expect(units).toHaveLength(201);
		// Every non-whitespace line is in exactly one unit, whatever the cache.
		expect(units.reduce((n, c) => n + c.lines, 0)).toBe(140 * 6);
	});
});
