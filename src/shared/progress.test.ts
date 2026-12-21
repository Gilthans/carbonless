import { describe, expect, it } from "vitest";
import { orderedRows } from "./displayOrder.js";
import { editLayout, type LayoutEdit, type StoredLayout } from "./layout.js";
import { unitClusters } from "./layoutMarks.js";
import {
	addProgress,
	countedProgress,
	fileFlags,
	reviewProgress,
	shownCoverage,
	withoutWhitespaceOnly,
} from "./progress.js";
import type { Cluster, ClusterState, ClusterView, FileView } from "./types.js";

const cluster = (
	key: string,
	state: ClusterState,
	ws = false,
	lines = 4,
): ClusterView => ({
	key,
	kind: "lines",
	oldStart: 1,
	oldCount: 2,
	newStart: 1,
	newCount: 2,
	removed: [],
	added: [],
	lines,
	state,
	...(ws ? { whitespaceOnly: true as const } : {}),
});

const file = (index: number, clusters: ClusterView[]): FileView => ({
	index,
	path: `f${index}.ts`,
	status: "modified",
	binary: false,
	submodule: false,
	additions: 1,
	deletions: 1,
	clusters,
	...fileFlags(clusters),
});

describe("progress with Ignore whitespace on (CAR-156)", () => {
	// change / whitespace-only / change, the changes reviewed.
	const mixed = file(0, [
		cluster("a", "reviewed"),
		cluster("w", "unreviewed", true),
		cluster("b", "reviewed"),
	]);
	const allWs = file(1, [cluster("x", "unreviewed", true)]);
	const plain = file(2, [cluster("p", "crossed-off")]);

	it("leaves whitespace-only clusters out: 100% once the rest is reviewed, the file done", () => {
		const counted = withoutWhitespaceOnly(mixed);
		expect(counted.clusters.map((c) => c.key)).toEqual(["a", "b"]);
		expect(counted).toMatchObject({ done: true, reviewed: true });
		const { progress, leftOut } = countedProgress([mixed, allWs, plain]);
		expect(leftOut).toBe(2);
		expect(progress.clusters).toEqual({ total: 3, reviewed: 2, crossedOff: 1 });
		expect(progress.lines).toEqual({ total: 12, reviewed: 8, crossedOff: 4 });
		// The all-whitespace file has nothing to count: out of the files too.
		expect(progress.files).toEqual({
			total: 2,
			reviewed: 1,
			crossedOff: 1,
			done: 2,
		});
	});

	it("ignores a whitespace-only cluster's own mark", () => {
		const ticked = file(0, [
			cluster("a", "unreviewed"),
			cluster("w", "reviewed", true),
		]);
		const { progress } = countedProgress([ticked]);
		expect(progress.clusters).toEqual({ total: 1, reviewed: 0, crossedOff: 0 });
		expect(withoutWhitespaceOnly(ticked).done).toBe(false);
	});

	it("is the same file, and the same counts, when nothing is whitespace-only", () => {
		expect(withoutWhitespaceOnly(plain)).toBe(plain);
		expect(countedProgress([plain])).toEqual({
			progress: reviewProgress([plain]),
			leftOut: 0,
		});
	});

	it("counts every cluster as before with the switch off: the unreviewed whitespace-only one shows", () => {
		const off = reviewProgress([mixed, allWs]);
		expect(off.clusters).toEqual({ total: 4, reviewed: 2, crossedOff: 0 });
		expect(off.files.done).toBe(0);
	});
});

describe("addProgress (CAR-438: one bar for the files and the artifacts)", () => {
	it("sums every count of both, field by field", () => {
		const files = reviewProgress([
			file(0, [cluster("a", "reviewed"), cluster("b", "unreviewed")]),
		]);
		const artifacts = reviewProgress([
			file(1, [cluster("c", "crossed-off", false, 6)]),
			file(2, [cluster("d", "unreviewed", false, 2)]),
		]);
		expect(addProgress(files, artifacts)).toEqual(
			reviewProgress([
				file(0, [cluster("a", "reviewed"), cluster("b", "unreviewed")]),
				file(1, [cluster("c", "crossed-off", false, 6)]),
				file(2, [cluster("d", "unreviewed", false, 2)]),
			]),
		);
	});

	it("an unreviewed artifact keeps the sum unfinished", () => {
		const files = reviewProgress([file(0, [cluster("a", "reviewed")])]);
		const sum = addProgress(
			files,
			reviewProgress([file(1, [cluster("x", "unreviewed")])]),
		);
		expect(sum.lines.reviewed).toBeLessThan(sum.lines.total);
		expect(sum.files.done).toBe(1);
		expect(sum.files.total).toBe(2);
	});
});

describe("progress over layout clusters (CAR-240)", () => {
	const lines = (
		key: string,
		oldStart: number,
		removed: number,
		newStart: number,
		added: number,
		ws = false,
	): Cluster => ({
		key,
		kind: "lines",
		oldStart,
		oldCount: removed,
		newStart,
		newCount: added,
		removed: Array.from({ length: removed }, (_, i) => `${key}-${i}`),
		added: Array.from({ length: added }, (_, i) => `${key}+${i}`),
		lines: removed + added,
		...(ws ? { whitespaceOnly: true as const } : {}),
	});
	const stored = (clusters: Cluster[], edits: LayoutEdit[]): StoredLayout => {
		const o = orderedRows(clusters);
		let layout: StoredLayout | null = null;
		for (const edit of edits) {
			const r = editLayout(o, clusters, layout, edit, "human");
			if (!r.ok) throw new Error(r.reason);
			layout = r.layout;
		}
		return layout as StoredLayout;
	};
	const withLayout = (
		views: ClusterView[],
		layout: StoredLayout,
	): FileView => ({ ...file(0, views), layout });

	it("clusters unit counts layout clusters, lines unchanged", () => {
		const snap = [lines("A", 1, 6, 1, 0)];
		const layout = stored(snap, [
			{ op: "split", from: ["o", 1], to: ["o", 2] },
			{ op: "split", from: ["o", 3], to: ["o", 4] },
		]);
		// Lines 0..2 reviewed: the first layout cluster is done.
		const views: ClusterView[] = [
			{ ...(snap[0] as Cluster), state: "unreviewed", reviewedLines: [[0, 2]] },
		];
		const p = reviewProgress([withLayout(views, layout)]);
		expect(p.clusters).toEqual({ total: 3, reviewed: 1, crossedOff: 0 });
		expect(p.lines).toEqual({ total: 6, reviewed: 2, crossedOff: 0 });
		// Without the layout: one cluster, the same lines.
		const plainP = reviewProgress([file(0, views)]);
		expect(plainP.clusters).toEqual({ total: 1, reviewed: 0, crossedOff: 0 });
		expect(plainP.lines).toEqual(p.lines);
	});

	it("withoutWhitespaceOnly drops whitespace-only layout clusters, keeps mixed ones", () => {
		const snap = [
			lines("A", 1, 2, 1, 0),
			lines("W", 30, 0, 29, 1, true),
			lines("V", 60, 0, 58, 2, true),
		];
		// A + W merged (mixed), V on its own (whitespace-only).
		const layout = stored(snap, [{ op: "merge", ids: ["o1", "n29"] }]);
		const views = snap.map((c): ClusterView => ({ ...c, state: "reviewed" }));
		const f = withLayout(views, layout);
		expect(unitClusters(f).map((c) => c.key)).toEqual([
			"layout:o1",
			"layout:n58",
		]);
		const shown = withoutWhitespaceOnly(f);
		expect(shown.layout).toBe(layout);
		expect(shown.clusters.map((c) => c.key)).toEqual(["A"]);
		expect(unitClusters(shown).map((c) => [c.key, c.lines])).toEqual([
			["layout:o1", 2],
		]);
		const { progress, leftOut } = countedProgress([f]);
		expect(progress.clusters).toEqual({ total: 1, reviewed: 1, crossedOff: 0 });
		expect(progress.lines).toEqual({ total: 2, reviewed: 2, crossedOff: 0 });
		expect(leftOut).toBe(1);
	});
});

describe("shownCoverage (CAR-532)", () => {
	const counts = (total: number, reviewed: number, crossedOff = 0) => ({
		total,
		reviewed,
		crossedOff,
	});
	it("is lines, reviewed out of what isn't crossed off", () => {
		expect(
			shownCoverage({
				clusters: counts(4, 1, 1),
				lines: counts(40, 10, 2),
				files: { ...counts(3, 1), done: 1 },
			}),
		).toEqual({ done: 10, total: 38, unit: "lines" });
	});

	it("counts files while every line is marked but a change without lines is left: never done early", () => {
		// a.ts reviewed; the rename left (no lines).
		expect(
			shownCoverage({
				clusters: counts(2, 1),
				lines: counts(4, 4),
				files: { ...counts(2, 1), done: 1 },
			}),
		).toEqual({ done: 1, total: 2, unit: "files" });
	});

	it("is lines when everything is crossed off or reviewed", () => {
		expect(
			shownCoverage({
				clusters: counts(2, 0, 2),
				lines: counts(4, 0, 4),
				files: { ...counts(1, 0, 1), done: 1 },
			}),
		).toEqual({ done: 0, total: 0, unit: "lines" });
		expect(
			shownCoverage({
				clusters: counts(2, 2),
				lines: counts(4, 4),
				files: { ...counts(2, 2), done: 2 },
			}),
		).toEqual({ done: 4, total: 4, unit: "lines" });
	});
});
