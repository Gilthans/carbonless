import { describe, expect, it } from "vitest";
import { reviewProgress } from "../progress.js";
import type { FileView, RereviewAnswer, ReviewView } from "../types.js";
import { linesCarriedView, overlayCarries } from "./overlay.js";

const cluster = (key: string): FileView["clusters"][number] => ({
	key,
	kind: "lines",
	oldStart: 1,
	oldCount: 1,
	newStart: 1,
	newCount: 1,
	removed: ["a"],
	added: ["b"],
	lines: 2,
	state: "unreviewed",
});

const view = (): ReviewView => {
	const files: FileView[] = [
		{
			index: 0,
			path: "a.txt",
			status: "modified",
			binary: false,
			submodule: false,
			additions: 1,
			deletions: 1,
			clusters: [cluster("k1"), cluster("k2")],
			done: false,
			reviewed: false,
			crossedOff: false,
		},
	];
	const counts = { total: 2, reviewed: 0, crossedOff: 0 };
	return {
		revision: "r2",
		patchset: null,
		files,
		progress: {
			clusters: counts,
			lines: { total: 4, reviewed: 0, crossedOff: 0 },
			files: { total: 1, reviewed: 0, crossedOff: 0, done: 0 },
		},
	};
};

const answer = (
	clusters: RereviewAnswer["files"][number]["clusters"],
): RereviewAnswer => ({
	from: 1,
	toHead: "h",
	toRevision: "r2",
	shape: {
		code: "S1",
		commits: 1,
		identical: false,
		conflicts: [],
		virtualRebase: "ok",
		virtualHead: null,
	},
	interdiff: "available",
	files: [{ index: 0, path: "a.txt", conflict: false, clusters }],
	toRead: { files: 1, clusters: 1 },
	threads: [],
});

describe("overlayCarries", () => {
	it("marks carried clusters with their source and rule, and recounts", () => {
		const out = overlayCarries(
			view(),
			answer([
				{
					key: "k1",
					kind: "carried",
					from: 1,
					state: "reviewed",
					rule: "exact",
				},
				{ key: "k2", kind: "new" },
			]),
		);
		expect(out.files[0]?.clusters[0]).toMatchObject({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
		expect(out.files[0]?.clusters[1]?.state).toBe("unreviewed");
		expect(out.progress.clusters).toEqual({
			total: 2,
			reviewed: 1,
			crossedOff: 0,
		});
		expect(out.files[0]?.done).toBe(false);
	});
	it("a crossed-off carry carries as crossed off", () => {
		const out = overlayCarries(
			view(),
			answer([
				{
					key: "k1",
					kind: "carried",
					from: 1,
					state: "crossed-off",
					rule: "rename",
				},
			]),
		);
		expect(out.files[0]?.clusters[0]).toMatchObject({
			state: "crossed-off",
			carried: { from: 1, rule: "rename" },
		});
	});
	it("an entry missing its source, state or rule marks nothing (fail closed)", () => {
		const v = view();
		for (const entry of [
			{
				key: "k1",
				kind: "carried" as const,
				state: "reviewed" as const,
				rule: "exact" as const,
			},
			{ key: "k1", kind: "carried" as const, from: 1, rule: "exact" as const },
			{
				key: "k1",
				kind: "carried" as const,
				from: 1,
				state: "reviewed" as const,
			},
			{
				key: "k9",
				kind: "carried" as const,
				from: 1,
				state: "reviewed" as const,
				rule: "exact" as const,
			},
		]) {
			const out = overlayCarries(v, answer([entry]));
			expect(out.files[0]?.clusters[0]?.state).toBe("unreviewed");
			expect(out.progress.clusters.reviewed).toBe(0);
		}
	});
	it("returns the view itself when nothing carries", () => {
		const v = view();
		expect(overlayCarries(v, answer([{ key: "k1", kind: "new" }]))).toBe(v);
	});
});

describe("overlayCarries: the carried layout (CAR-240)", () => {
	/** a.txt: two clusters at lines 2 and 30, each a removed and an added line. */
	const laidOut = (): ReviewView => {
		const v = view();
		const file = v.files[0] as FileView;
		file.clusters = [
			{ ...cluster("k1"), oldStart: 2, newStart: 2 },
			{ ...cluster("k2"), oldStart: 30, newStart: 30 },
		];
		return v;
	};
	/** k1 cut between its removed and its added line. */
	const split = {
		cuts: [
			{ before: ["o", 2] as const, by: "h" },
			{ before: ["n", 2] as const, by: "h" },
		],
		joins: [],
	};
	const withLayout = (layout = split): RereviewAnswer => {
		const a = answer([{ key: "k1", kind: "new" }]);
		(a.files[0] as RereviewAnswer["files"][number]).layout = layout;
		return a;
	};

	it("an unstarted head shows the carried layout; Home's count is the same before and after the first write", () => {
		const raw = laidOut();
		expect(reviewProgress(raw.files).clusters.total).toBe(2);
		const out = overlayCarries(raw, withLayout());
		expect(out.files[0]?.layout).toEqual(split);
		const before = reviewProgress(overlayCarries(raw, withLayout()).files);
		expect(before.clusters.total).toBe(3);
		expect(out.progress).toEqual(before);
		// The first write starts the patch set: the fold stores the carried
		// layout as it is (layout-carried), and the view reads it as its own.
		const started: ReviewView = {
			...raw,
			patchset: 2,
			files: raw.files.map((f) => ({ ...f, layout: split })),
		};
		expect(reviewProgress(started.files).clusters).toEqual(before.clusters);
		// The lines are the same whatever the layout.
		expect(before.lines).toEqual(reviewProgress(raw.files).lines);
	});

	it("a file's own layout, or a started patch set, keeps its own", () => {
		const own = { cuts: [], joins: [] };
		const raw = laidOut();
		(raw.files[0] as FileView).layout = own;
		expect(overlayCarries(raw, withLayout()).files[0]?.layout).toBe(own);
		const started = { ...laidOut(), patchset: 2 };
		expect(overlayCarries(started, withLayout())).toBe(started);
	});

	it("another file's layout never lands on this one", () => {
		const a = withLayout();
		(a.files[0] as RereviewAnswer["files"][number]).path = "b.txt";
		const raw = laidOut();
		const out = overlayCarries(raw, a);
		expect(out.files[0]).not.toHaveProperty("layout");
		expect(out.progress).toEqual(reviewProgress(raw.files));
	});
});

describe("linesCarriedView", () => {
	const four = {
		...cluster("k"),
		removed: ["a", "b"],
		added: ["c", "d"],
		oldCount: 2,
		newCount: 2,
		lines: 4,
	};

	it("marks an unmarked cluster's lines as carried", () => {
		expect(linesCarriedView(four, { reviewed: [[0, 2]] }, 1)).toMatchObject({
			state: "unreviewed",
			reviewedLines: [[0, 2]],
			linesCarried: { from: 1, lines: [[0, 2]] },
		});
	});

	it("leaves a cluster holding a mark of its own, whole or of lines, as it is", () => {
		const lines = { reviewed: [[0, 4]] as [number, number][] };
		for (const marked of [
			{ ...four, state: "crossed-off" as const },
			{ ...four, state: "reviewed" as const },
			{ ...four, reviewedLines: [[3, 4]] as [number, number][] },
			{ ...four, crossedLines: [[3, 4]] as [number, number][] },
		]) {
			expect(linesCarriedView(marked, lines, 1)).toBe(marked);
		}
	});

	it("fails closed: no lines, or lines past the cluster, carry nothing", () => {
		expect(linesCarriedView(four, {}, 1)).toBe(four);
		expect(linesCarriedView(four, { reviewed: [[2, 9]] }, 1)).toBe(four);
	});
});
