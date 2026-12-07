import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { LayoutCut, LayoutJoin, LayoutRow } from "../../shared/layout.js";
import { layoutViews, unitClusters } from "../../shared/layoutMarks.js";
import { contains, type LineRanges, union } from "../../shared/lineRanges.js";
import { marksOf } from "../../shared/pieces.js";
import type {
	Cluster,
	ClusterState,
	FileSummary,
	Snapshot,
} from "../../shared/types.js";
import { effectiveMarksOf, buildReviewView as realBuild } from "./coverage.js";
import { type CrbEvent, newEvent, parseEventLines } from "./events.js";
import {
	foldProgress,
	marksFromStates,
	type PatchsetRecord,
	type ProgressState,
	type StateEntry,
} from "./fold.js";

/** A progress as tests write it: states by cluster key per patch set. */
type TestProgress = Omit<
	ProgressState,
	"marks" | "unresolved" | "unchecked"
> & {
	statesByRevision: Map<string, Map<string, StateEntry>>;
};

/** buildReviewView on a progress whose states are stored as line marks. */
function buildReviewView(snapshot: Snapshot, p: TestProgress) {
	const { statesByRevision, ...rest } = p;
	const states = statesByRevision.get(snapshot.revision);
	return realBuild(snapshot, {
		...rest,
		unresolved: new Set(),
		unchecked: new Set(),
		marks: new Map(
			states ? [[snapshot.revision, marksFromStates(snapshot, states)]] : [],
		),
	});
}

/** Each key its own lines (a file's clusters never overlap), the same every time. */
const placed = new Map<string, number>();
let nextLine = 1;

const REV = "a".repeat(64);

function cluster(key: string, lines: number): Cluster {
	const at = placed.get(key) ?? nextLine;
	if (!placed.has(key)) {
		placed.set(key, at);
		nextLine += 100;
	}
	return {
		key,
		kind: "lines",
		oldStart: at,
		oldCount: 0,
		newStart: at,
		newCount: lines,
		removed: [],
		added: Array.from({ length: lines }, (_, i) => `line ${i}`),
		lines,
	};
}

function file(index: number, path: string, clusters: Cluster[]): FileSummary {
	return {
		index,
		path,
		status: "modified",
		binary: false,
		submodule: false,
		additions: clusters.reduce((n, c) => n + c.lines, 0),
		deletions: 0,
		clusters,
	};
}

function snapshot(files: FileSummary[], revision = REV): Snapshot {
	return { base: "1".repeat(40), head: "2".repeat(40), revision, files };
}

type Stored = ClusterState | [ClusterState, string] | StateEntry;

/** One patch set on `revision` (none when null) with these states. */
function progress(
	states: Record<string, Stored>,
	revision: string | null = REV,
): TestProgress {
	return progressOf(revision ? [[1, revision, states]] : []);
}

/** Patch sets in start order, each with its own states. */
function progressOf(
	sets: [number, string, Record<string, Stored>][],
): TestProgress {
	const patchsets: PatchsetRecord[] = sets.map(([number, revision]) => ({
		number,
		revision,
		mergeBase: "1".repeat(40),
		head: "2".repeat(40),
		startedAt: number,
		since: number > 1 ? number - 1 : null,
		shape: null,
		baseBranch: null,
		interdiff: null,
	}));
	const statesByRevision = new Map(
		sets.map(([, revision, states]) => [
			revision,
			new Map<string, StateEntry>(
				Object.entries(states).map(([key, s]) =>
					Array.isArray(s)
						? [key, { state: s[0], reason: s[1] }]
						: typeof s === "string"
							? [key, { state: s }]
							: [key, s],
				),
			),
		]),
	);
	const patchset = patchsets.at(-1) ?? null;
	return {
		patchsets,
		patchset,
		statesByRevision,
		sinceMarks: new Map(sets.map(([, revision]) => [revision, []])),
		placed: [],
		layouts: new Map(),
	};
}

const three = snapshot([
	file(0, "a.ts", [cluster("k1", 1), cluster("k2", 1)]),
	file(1, "b.ts", [cluster("k3", 1)]),
]);

describe("buildReviewView", () => {
	it("a partly reviewed cluster is unreviewed with its reviewed lines; its lines count, the cluster doesn't", () => {
		const snap = snapshot([
			file(0, "a.ts", [cluster("k1", 10), cluster("k2", 4)]),
		]);
		const view = buildReviewView(
			snap,
			progress({
				k1: { state: "unreviewed", lines: [[2, 5]] },
				k2: { state: "unreviewed", lines: [[0, 4]] },
			}),
		);
		const [k1, k2] = view.files[0]?.clusters ?? [];
		expect(k1).toMatchObject({ state: "unreviewed", reviewedLines: [[2, 5]] });
		// Every line marked one piece at a time: the cluster is reviewed.
		expect(k2?.state).toBe("reviewed");
		expect(k2?.reviewedLines).toBeUndefined();
		expect(view.files[0]?.done).toBe(false);
		expect(view.progress.clusters).toEqual({
			total: 2,
			reviewed: 1,
			crossedOff: 0,
		});
		expect(view.progress.lines).toEqual({
			total: 14,
			reviewed: 7,
			crossedOff: 0,
		});
	});

	it("lines crossed off one piece at a time: partly marked, done (reviewed with its crossed lines), or all crossed off", () => {
		const snap = snapshot([
			file(0, "a.ts", [cluster("k1", 10), cluster("k2", 4), cluster("k3", 4)]),
		]);
		const view = buildReviewView(
			snap,
			progress({
				k1: { state: "unreviewed", lines: [[0, 2]], crossed: [[5, 6]] },
				k2: { state: "unreviewed", lines: [[0, 3]], crossed: [[3, 4]] },
				k3: { state: "unreviewed", crossed: [[0, 4]] },
			}),
		);
		const [k1, k2, k3] = view.files[0]?.clusters ?? [];
		expect(k1).toMatchObject({
			state: "unreviewed",
			reviewedLines: [[0, 2]],
			crossedLines: [[5, 6]],
		});
		expect(k2).toMatchObject({ state: "reviewed", crossedLines: [[3, 4]] });
		expect(k3?.state).toBe("crossed-off");
		expect(view.progress.lines).toEqual({
			total: 18,
			reviewed: 2 + 3,
			crossedOff: 1 + 1 + 4,
		});
		expect(view.progress.clusters).toEqual({
			total: 3,
			reviewed: 1,
			crossedOff: 1,
		});
	});

	it("shows the patch set's since marks, never in its progress", () => {
		const base = progress({});
		const mark = {
			since: 1,
			path: "a.ts",
			reviewed: { old: [[3, 5]] as [number, number][], new: [] },
			crossed: { old: [], new: [] },
		};
		base.sinceMarks.set(REV, [mark]);
		const view = buildReviewView(three, base);
		expect(view.sinceMarks).toEqual([mark]);
		expect(view.progress.lines.reviewed).toBe(0);
		expect(buildReviewView(three, progress({})).sinceMarks).toBeUndefined();
	});

	it("a partial mark past the cluster's lines, or on a file-level cluster, covers nothing (fail closed)", () => {
		const fileLevel: Cluster = {
			...cluster("k3", 0),
			kind: "file",
			newCount: 0,
			added: [],
		};
		const snap = snapshot([
			file(0, "a.ts", [cluster("k1", 4), cluster("k2", 4), fileLevel]),
		]);
		const view = buildReviewView(
			snap,
			progress({
				k1: { state: "unreviewed", lines: [[0, 5]] },
				k2: {
					state: "unreviewed",
					lines: [
						[0, 1],
						[3, 9],
					],
				},
				k3: { state: "unreviewed", lines: [[0, 1]] },
			}),
		);
		for (const c of view.files[0]?.clusters ?? []) {
			expect(c.state).toBe("unreviewed");
			expect(c.reviewedLines).toBeUndefined();
		}
		expect(view.progress.lines.reviewed).toBe(0);
	});

	it("clusters without a stored state are unreviewed", () => {
		const view = buildReviewView(three, progress({ k2: "reviewed" }));
		expect(
			view.files.flatMap((f) => f.clusters.map((c) => [c.key, c.state])),
		).toEqual([
			["k1", "unreviewed"],
			["k2", "reviewed"],
			["k3", "unreviewed"],
		]);
		expect(view.files.map((f) => f.done)).toEqual([false, false]);
		expect(view).toMatchObject({ revision: REV, patchset: 1 });
	});

	it("a stored state for a cluster not in the snapshot is ignored", () => {
		const view = buildReviewView(
			three,
			progress({ k1: "reviewed", ghost: "reviewed", ghost2: "reviewed" }),
		);
		expect(view.progress.clusters).toEqual({
			total: 3,
			reviewed: 1,
			crossedOff: 0,
		});
		expect(JSON.stringify(view)).not.toContain("ghost");
	});

	it("progress counts lines and files", () => {
		const snap = snapshot([
			file(0, "a.ts", [cluster("k1", 10)]),
			file(1, "gen.ts", [cluster("k2", 5)]),
			file(2, "c.ts", [cluster("k3", 2), cluster("k4", 13)]),
		]);
		const view = buildReviewView(
			snap,
			progress({
				k1: "reviewed",
				k2: ["crossed-off", "generated"],
				k3: "reviewed",
			}),
		);
		expect(view.progress).toEqual({
			clusters: { total: 4, reviewed: 2, crossedOff: 1 },
			lines: { total: 30, reviewed: 12, crossedOff: 5 },
			files: { total: 3, reviewed: 1, crossedOff: 1, done: 2 },
		});
		expect(view.files.map((f) => [f.done, f.reviewed, f.crossedOff])).toEqual([
			[true, true, false],
			[true, false, true],
			[false, false, false],
		]);
		expect(view.files[1]?.clusters[0]).toMatchObject({
			state: "crossed-off",
			reason: "generated",
		});
	});

	it("a file with reviewed and crossed-off clusters is done, and counts as reviewed", () => {
		const snap = snapshot([
			file(0, "a.ts", [cluster("k1", 1), cluster("k2", 1)]),
		]);
		const view = buildReviewView(
			snap,
			progress({ k1: "reviewed", k2: ["crossed-off", "generated"] }),
		);
		expect(view.files[0]).toMatchObject({
			done: true,
			reviewed: true,
			crossedOff: false,
		});
		// Owner: crossed off "only if all clusters are crossed off".
		expect(view.progress.files).toEqual({
			total: 1,
			reviewed: 1,
			crossedOff: 0,
			done: 1,
		});
	});

	it("a file counts crossed off only when all of it is, and neither while any cluster is unreviewed", () => {
		const snap = snapshot([
			file(0, "a.ts", [cluster("k1", 1), cluster("k2", 1), cluster("k3", 1)]),
			file(1, "b.ts", [cluster("k4", 1), cluster("k5", 1)]),
			file(2, "c.ts", [cluster("k6", 1), cluster("k7", 1)]),
		]);
		const view = buildReviewView(
			snap,
			progress({
				k1: "reviewed",
				k2: "crossed-off",
				k3: "crossed-off",
				k4: "crossed-off",
				k5: "crossed-off",
				k6: "reviewed",
				k7: "unreviewed",
			}),
		);
		expect(
			view.files.map((f) => [f.path, f.done, f.reviewed, f.crossedOff]),
		).toEqual([
			["a.ts", true, true, false],
			["b.ts", true, false, true],
			["c.ts", false, false, false],
		]);
		expect(view.progress.files).toEqual({
			total: 3,
			reviewed: 1,
			crossedOff: 1,
			done: 2,
		});
	});

	it("a crossed-off state without a reason counts as crossed off, never reviewed", () => {
		const view = buildReviewView(
			three,
			progress({ k1: "crossed-off", k2: ["crossed-off", "  "] }),
		);
		expect(view.progress.clusters).toEqual({
			total: 3,
			reviewed: 0,
			crossedOff: 2,
		});
		expect(view.files[0]?.clusters.map((c) => c.state)).toEqual([
			"crossed-off",
			"crossed-off",
		]);
		// No reason, and a blank one, show as no reason at all.
		for (const c of view.files[0]?.clusters ?? []) {
			expect(c).not.toHaveProperty("reason");
		}
	});

	it("a reason on a reviewed cluster is dropped", () => {
		const view = buildReviewView(three, progress({ k1: ["reviewed", "x"] }));
		expect(view.files[0]?.clusters[0]).not.toHaveProperty("reason");
	});

	it("clusters sharing a key stay unreviewed", () => {
		const snap = snapshot([
			file(0, "a.ts", [cluster("dup", 1), cluster("k2", 1)]),
			file(1, "b.ts", [cluster("dup", 1)]),
		]);
		const view = buildReviewView(
			snap,
			progress({ dup: "reviewed", k2: "reviewed" }),
		);
		expect(view.progress.clusters).toEqual({
			total: 3,
			reviewed: 1,
			crossedOff: 0,
		});
	});

	it("states of a patch set on another revision are ignored", () => {
		const view = buildReviewView(
			three,
			progress({ k1: "reviewed" }, "c".repeat(64)),
		);
		expect(view.progress.clusters.reviewed).toBe(0);
		expect(view.patchset).toBeNull();
	});

	it("without a patch set everything is unreviewed", () => {
		const view = buildReviewView(three, progress({ k1: "reviewed" }, null));
		expect(view.progress.clusters.reviewed).toBe(0);
		expect(view.patchset).toBeNull();
	});

	it("a file without clusters is never done", () => {
		const view = buildReviewView(snapshot([file(0, "a.ts", [])]), progress({}));
		expect(view.files[0]).toMatchObject({ done: false, crossedOff: false });
		expect(view.progress.files).toEqual({
			total: 1,
			reviewed: 0,
			crossedOff: 0,
			done: 0,
		});
	});

	it("applies each patch set's own states to its own snapshot", () => {
		const OTHER = "d".repeat(64);
		const both = progressOf([
			[1, REV, { k1: "reviewed", k2: "reviewed" }],
			[2, OTHER, { k3: "crossed-off" }],
		]);
		const ps1 = buildReviewView(three, both);
		expect(ps1.patchset).toBe(1);
		expect(ps1.files.flatMap((f) => f.clusters.map((c) => c.state))).toEqual([
			"reviewed",
			"reviewed",
			"unreviewed",
		]);
		const ps2 = buildReviewView(
			snapshot([three.files[0], three.files[1]] as FileSummary[], OTHER),
			both,
		);
		expect(ps2.patchset).toBe(2);
		expect(ps2.files.flatMap((f) => f.clusters.map((c) => c.state))).toEqual([
			"unreviewed",
			"unreviewed",
			"crossed-off",
		]);
	});

	it("shows a carried state with where it came from", () => {
		const view = buildReviewView(
			three,
			progress({
				k1: { state: "reviewed", carried: { from: 1, rule: "exact" } },
				k2: {
					state: "crossed-off",
					reason: "generated",
					carried: { from: 1, rule: "rename" },
				},
				k3: "reviewed",
			}),
		);
		const [k1, k2] = view.files[0]?.clusters ?? [];
		expect(k1).toMatchObject({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
		expect(k2).toMatchObject({
			state: "crossed-off",
			reason: "generated",
			carried: { from: 1, rule: "rename" },
		});
		expect(view.files[1]?.clusters[0]).not.toHaveProperty("carried");
		expect(view.progress.clusters).toEqual({
			total: 3,
			reviewed: 2,
			crossedOff: 1,
		});
	});

	it("never shows a carried mark on an unreviewed cluster", () => {
		const view = buildReviewView(
			three,
			progress({
				k1: { state: "unreviewed", carried: { from: 1, rule: "exact" } },
			}),
		);
		expect(view.files[0]?.clusters[0]).toEqual(
			expect.objectContaining({ state: "unreviewed" }),
		);
		expect(view.files[0]?.clusters[0]).not.toHaveProperty("carried");
	});
});

describe("effectiveMarksOf (CAR-195, CAR-443)", () => {
	it("reads a hand mark's lines and a carried mark's alike: carries go on hop by hop", () => {
		const snap = snapshot([
			file(0, "a.ts", [
				cluster("k1", 3),
				cluster("k2", 3),
				cluster("k3", 3),
				cluster("k4", 3),
			]),
		]);
		const marks = effectiveMarksOf(
			snap,
			new Map<string, StateEntry>([
				["k1", { state: "unreviewed", lines: [[0, 1]], crossed: [[2, 3]] }],
				[
					"k2",
					{
						state: "unreviewed",
						lines: [[0, 1]],
						linesCarried: { from: 1, lines: [[0, 1]] },
					},
				],
				["k3", { state: "reviewed", carried: { from: 1, rule: "exact" } }],
				[
					"k4",
					{
						state: "crossed-off",
						reason: "x",
						carried: { from: 1, rule: "exact" },
					},
				],
			]),
		);
		expect(marks.get("k1")).toMatchObject({
			reviewed: [[0, 1]],
			crossed: [[2, 3]],
		});
		expect(marks.get("k2")).toMatchObject({ reviewed: [[0, 1]], crossed: [] });
		expect(marks.get("k3")).toMatchObject({ reviewed: [[0, 3]], crossed: [] });
		expect(marks.get("k4")).toMatchObject({ reviewed: [], crossed: [[0, 3]] });
	});

	it("beside a line carry, own and carried lines both count; an unmarked line none (CAR-333)", () => {
		const snap = snapshot([file(0, "a.ts", [cluster("k1", 6)])]);
		const marks = effectiveMarksOf(
			snap,
			new Map<string, StateEntry>([
				[
					"k1",
					{
						state: "unreviewed",
						lines: [[0, 4]],
						crossed: [[4, 5]],
						linesCarried: { from: 1, lines: [[0, 2]] },
					},
				],
			]),
		);
		expect(marks.get("k1")).toMatchObject({
			reviewed: [[0, 4]],
			crossed: [[4, 5]],
		});
	});

	it("an unreviewed state, carried or not, gives nothing", () => {
		const snap = snapshot([
			file(0, "a.ts", [cluster("k1", 3), cluster("k2", 3)]),
		]);
		const marks = effectiveMarksOf(
			snap,
			new Map<string, StateEntry>([
				["k1", { state: "unreviewed" }],
				["k2", { state: "unreviewed", carried: { from: 1, rule: "exact" } }],
			]),
		);
		expect(marks.get("k1")).toMatchObject({ reviewed: [], crossed: [] });
		expect(marks.get("k2")).toMatchObject({ reviewed: [], crossed: [] });
	});

	it("a cluster marked by lines with carried ones shows reviewed, its carry kept (CAR-333)", () => {
		const snap = snapshot([file(0, "a.ts", [cluster("k1", 3)])]);
		const view = buildReviewView(
			snap,
			progress({
				k1: {
					state: "unreviewed",
					lines: [[0, 3]],
					linesCarried: { from: 1, lines: [[0, 1]] },
				},
			}),
		);
		expect(view.files[0]?.clusters[0]).toMatchObject({
			state: "reviewed",
			linesCarried: { from: 1, lines: [[0, 1]] },
		});
	});

	it("leaves out clusters sharing a key, marks and all: nothing of them carries on", () => {
		// Two files' clusters with one key (never expected): neither is
		// anyone's mark to carry, as the coverage join leaves both unreviewed.
		const snap = snapshot([
			file(0, "a.ts", [cluster("dup", 2), cluster("k1", 2)]),
			file(1, "b.ts", [cluster("dup", 2)]),
		]);
		const marks = effectiveMarksOf(
			snap,
			new Map<string, StateEntry>([
				["dup", { state: "reviewed" }],
				["k1", { state: "reviewed" }],
			]),
		);
		expect([...marks.keys()]).toEqual(["k1"]);
		expect(marks.get("k1")).toMatchObject({ reviewed: [[0, 2]], crossed: [] });
	});
});

/*
 * Custom renderers (CAR-38): a renderer only changes how a file is shown.
 * Coverage is computed from the snapshot's clusters and the stored states
 * alone: no renderer, no path type, no "whole file" shortcut.
 */
describe("buildReviewView and renderers", () => {
	const fileCluster = (key: string): Cluster => ({
		key,
		kind: "file",
		oldStart: 0,
		oldCount: 0,
		newStart: 0,
		newCount: 0,
		removed: [],
		added: [],
		lines: 0,
		label: "Binary file changed",
	});
	const png = (index: number, path = "img/logo.png"): FileSummary => ({
		...file(index, path, [fileCluster(`bin${index}`)]),
		binary: true,
		additions: 0,
	});
	const svg = (index: number, path = "img/icon.svg") =>
		file(index, path, [cluster(`s${index}a`, 2), cluster(`s${index}b`, 3)]);

	it("a file with a forged or missing cluster stays unreviewed whatever the renderer", () => {
		// Nothing renderer-side can feed it: the snapshot and the states
		// only, not even an optional third parameter.
		expectTypeOf(realBuild).parameters.toEqualTypeOf<
			[Snapshot, ProgressState]
		>();
		const snap = snapshot([png(0), svg(1)]);
		// Forged: states for a whole file, a path, a renderer's own key; and
		// one SVG cluster's state missing.
		const view = buildReviewView(
			snap,
			progress({
				"img/logo.png": "reviewed",
				"file:img/logo.png": "reviewed",
				"image:0": "reviewed",
				"img/icon.svg": "reviewed",
				s1a: "reviewed",
			}),
		);
		const [image, vector] = view.files;
		expect(image?.clusters.map((c) => c.state)).toEqual(["unreviewed"]);
		expect(image?.done).toBe(false);
		expect(vector?.clusters.map((c) => c.state)).toEqual([
			"reviewed",
			"unreviewed",
		]);
		expect(vector?.done).toBe(false);
		expect(view.progress.files.done).toBe(0);
		expect(JSON.stringify(view)).not.toContain("image:0");

		// The same files at non-image paths fold the same: the path's type
		// (what picks a renderer) plays no part.
		const plain = buildReviewView(
			snapshot([png(0, "bin/logo.dat"), svg(1, "src/icon.xml")]),
			progress({ s1a: "reviewed" }),
		);
		const strip = (v: typeof view) => v.files.map(({ path, ...rest }) => rest);
		expect(strip(plain)).toEqual(
			strip(buildReviewView(snap, progress({ s1a: "reviewed" }))),
		);
		expect(plain.progress).toEqual(
			buildReviewView(snap, progress({ s1a: "reviewed" })).progress,
		);
	});

	it("a Markdown file's renderer state (its pick, Rendered's blocks) never marks anything", () => {
		// CAR-167: the Rendered view only shows the clusters; the picks
		// (`rendererPicks`), a "markdown" renderer's key, a block's index:
		// none is a review state.
		const md = file(2, "README.md", [cluster("m2a", 2), cluster("m2b", 3)]);
		const view = buildReviewView(
			snapshot([md]),
			progress({
				"README.md": "reviewed",
				"file:README.md": "reviewed",
				"markdown:2": "reviewed",
				markdown: "reviewed",
				rendererPicks: "reviewed",
				"block:0": "reviewed",
				m2a: "reviewed",
			}),
		);
		const [shown] = view.files;
		expect(shown?.clusters.map((c) => c.state)).toEqual([
			"reviewed",
			"unreviewed",
		]);
		expect(shown?.done).toBe(false);
		const json = JSON.stringify(view);
		for (const forged of ["markdown:2", "rendererPicks", "block:0"]) {
			expect(json).not.toContain(forged);
		}
		// The same file at a path no renderer claims folds the same.
		const plain = buildReviewView(
			snapshot([file(2, "README.txt", [cluster("m2a", 2), cluster("m2b", 3)])]),
			progress({ m2a: "reviewed" }),
		);
		expect(plain.files.map(({ path, ...rest }) => rest)).toEqual(
			view.files.map(({ path, ...rest }) => rest),
		);
	});
});

describe("buildReviewView and cluster layouts (CAR-240)", () => {
	const REV2 = "b".repeat(64);
	const lineCluster = (
		key: string,
		oldStart: number,
		r: number,
		newStart: number,
		a: number,
	): Cluster => ({
		key,
		kind: "lines",
		oldStart,
		oldCount: r,
		newStart,
		newCount: a,
		removed: Array.from({ length: r }, (_, i) => `${key} old ${i}`),
		added: Array.from({ length: a }, (_, i) => `${key} new ${i}`),
		lines: r + a,
	});
	/** a.ts: A removes o1..o4, B adds n40..n41; b.ts: C adds n5..n7. */
	const snapOf = (revision: string) =>
		snapshot(
			[
				file(0, "a.ts", [
					lineCluster("A", 1, 4, 1, 0),
					lineCluster("B", 50, 0, 40, 2),
				]),
				file(1, "b.ts", [lineCluster("C", 5, 0, 5, 3)]),
			],
			revision,
		);
	let ts = 1000;
	const at = <E extends CrbEvent>(e: E): E => ({ ...e, ts: ts++ });
	const started = (n: number, revision: string) =>
		at(
			newEvent("patchset-started", "dan", {
				patchset: n,
				revision,
				mergeBase: "1".repeat(40),
				head: "2".repeat(40),
				...(n > 1 ? { since: n - 1 } : {}),
			}),
		);
	const layout = (
		revision: string,
		path: string,
		cuts: LayoutCut[],
		joins: LayoutJoin[] = [],
	) =>
		at(
			newEvent("cluster-layout", "dan", {
				patchset: revision,
				path,
				cuts,
				joins,
			}),
		);
	const split: LayoutCut[] = [{ o: 3, n: null, by: "h" }];

	it("FileView.layout only on the patch set's own revision", () => {
		const events = [
			started(1, REV),
			layout(REV, "a.ts", split),
			started(2, REV2),
			layout(REV2, "b.ts", [{ o: null, n: 6, by: "h" }]),
		];
		const progress = foldProgress(events);
		const ps1 = realBuild(snapOf(REV), progress);
		expect(ps1.files.map((f) => f.layout)).toEqual([
			{ cuts: split, joins: [] },
			undefined,
		]);
		expect(ps1.files[1] && "layout" in ps1.files[1]).toBe(false);
		// Split A: three clusters in a.ts, one in b.ts.
		expect(ps1.progress.clusters.total).toBe(4);
		const ps2 = realBuild(snapOf(REV2), progress);
		expect(ps2.files.map((f) => f.layout)).toEqual([
			undefined,
			{ cuts: [{ o: null, n: 6, by: "h" }], joins: [] },
		]);
		// A revision that is no patch set: no layout at all.
		const other = realBuild(snapOf("c".repeat(64)), progress);
		expect(other.files.every((f) => !("layout" in f))).toBe(true);
		expect(other.progress.clusters.total).toBe(3);
	});

	it("a forged layout never makes a cluster reviewed", () => {
		const snap = snapOf(REV);
		const base = realBuild(snap, foldProgress([started(1, REV)])).progress;
		const row = fc.tuple(
			fc.constantFrom("o" as const, "n" as const),
			fc.oneof(
				fc.integer({ min: 1, max: 60 }),
				fc.integer({ min: -3, max: 1e9 }),
			),
		) as fc.Arbitrary<LayoutRow>;
		const by = fc.constantFrom("h", "claude", "");
		const side = fc.oneof(
			fc.constant(null),
			fc.integer({ min: 1, max: 60 }),
			fc.integer({ min: -3, max: 1e9 }),
		);
		const cuts = fc.array(fc.record({ o: side, n: side, by }), {
			maxLength: 12,
		});
		const joins = fc.array(fc.record({ after: row, before: row, by }), {
			maxLength: 12,
		});
		const fileLayout = fc.record({
			path: fc.constantFrom("a.ts", "b.ts", "c.ts"),
			cuts,
			joins,
		});
		fc.assert(
			fc.property(
				fc.array(fileLayout, { minLength: 1, maxLength: 4 }),
				(files) => {
					const events: CrbEvent[] = [started(1, REV)];
					for (const f of files)
						events.push(layout(REV, f.path, f.cuts, f.joins));
					const view = realBuild(snap, foldProgress(events));
					const { lines, clusters } = view.progress;
					expect(lines.reviewed).toBe(0);
					expect(lines.crossedOff).toBe(0);
					expect(clusters.reviewed).toBe(0);
					expect(clusters.crossedOff).toBe(0);
					expect(lines.total).toBe(base.lines.total);
					expect(view.progress.files.done).toBe(0);
					for (const f of view.files) {
						expect(f.clusters.every((c) => c.state === "unreviewed")).toBe(
							true,
						);
					}
				},
			),
			{ numRuns: 50 },
		);
	});

	it("with human marks, a forged or carried layout changes no line count and reads a unit reviewed only when all its lines are", () => {
		// PS1 an earlier snapshot, PS2 the viewed one: a carry 1 → 2 lands on it.
		const OLD_REV = "c".repeat(64);
		const snap = snapOf(REV);
		const row = fc.tuple(
			fc.constantFrom("o" as const, "n" as const),
			fc.oneof(
				fc.integer({ min: 1, max: 60 }),
				fc.integer({ min: -3, max: 1e9 }),
			),
		) as fc.Arbitrary<LayoutRow>;
		const by = fc.constantFrom("h", "claude", "", "auto");
		const side = fc.oneof(
			fc.constant(null),
			fc.integer({ min: 1, max: 60 }),
			fc.integer({ min: -3, max: 1e9 }),
		);
		const cuts = fc.array(fc.record({ o: side, n: side, by }), {
			maxLength: 10,
		});
		const joins = fc.array(fc.record({ after: row, before: row, by }), {
			maxLength: 10,
		});
		const path = fc.constantFrom("a.ts", "b.ts", "c.ts", "");
		const range = fc
			.tuple(fc.integer({ min: 0, max: 55 }), fc.integer({ min: 1, max: 8 }))
			.map(([s, n]): LineRanges => [[s, s + n]]);
		const markEntry = fc.record(
			{
				state: fc.constantFrom(
					"reviewed" as const,
					"crossed-off" as const,
					"unreviewed" as const,
				),
				old: range,
				new: range,
			},
			{ requiredKeys: ["state"] },
		);
		const lineMarks = fc
			.array(
				fc.record({
					path: fc.constantFrom("a.ts", "b.ts"),
					marks: fc.array(markEntry, { minLength: 1, maxLength: 4 }),
				}),
				{ minLength: 1, maxLength: 3 },
			)
			.map((files) =>
				newEvent("line-marks", "dan", {
					patchset: REV,
					files: files.map((f) => ({
						path: f.path,
						marks: f.marks.map((m) =>
							m.state === "crossed-off" ? { ...m, reason: "r" } : m,
						),
					})),
				}),
			);
		// Typed but hostile: any writer, any patch sets, rows no line is.
		const carried = fc
			.record({
				// Mostly the engine's 1 → 2, so carries land; the rest hostile.
				by: fc.oneof(
					{ weight: 4, arbitrary: fc.constant("auto" as const) },
					fc.constantFrom("human" as const, "ai" as const),
				),
				from: fc.oneof(
					{ weight: 4, arbitrary: fc.constant(1) },
					fc.constantFrom(2, 3, 0),
				),
				to: fc.oneof(
					{ weight: 4, arbitrary: fc.constant(2) },
					fc.constantFrom(1, 5),
				),
				files: fc.array(fc.record({ path, cuts, joins }), { maxLength: 4 }),
			})
			.map((c) =>
				newEvent(
					"layout-carried",
					"crb",
					{ from: c.from, to: c.to, files: c.files },
					c.by,
				),
			);
		// Untyped: what a forger could put in a commit, read as the store reads it.
		const junk = fc.oneof(
			fc.constant(null),
			fc.integer(),
			fc.string(),
			fc.array(fc.anything(), { maxLength: 3 }),
			fc.dictionary(fc.string(), fc.anything(), { maxKeys: 3 }),
		);
		const raw = fc
			.record({
				from: fc.oneof(fc.constantFrom(1, 2), junk),
				to: fc.oneof(fc.constant(2), junk),
				files: fc.oneof(
					fc.array(
						fc.record({
							path: fc.oneof(path, junk),
							cuts: fc.oneof(cuts, junk),
							joins: fc.oneof(joins, junk),
							state: fc.constantFrom(undefined, "reviewed"),
							lines: fc.constantFrom(undefined, [[0, 9]]),
						}),
						{ maxLength: 3 },
					),
					junk,
				),
				reviewed: fc.constantFrom(undefined, true),
			})
			.map((r) =>
				parseEventLines(
					`crb\n${JSON.stringify({
						...newEvent(
							"layout-carried",
							"crb",
							{ from: 1, to: 2, files: [] },
							"auto",
						),
						...r,
					})}`,
				),
			);
		const forged = fc.oneof(
			carried.map((e) => [e as CrbEvent]),
			raw,
			fc
				.record({ path, cuts, joins })
				.map((f) => [layout(REV, f.path, f.cuts, f.joins) as CrbEvent]),
		);
		const isLayout = (e: CrbEvent) =>
			e.type === "cluster-layout" || e.type === "layout-carried";
		let custom = 0;
		let carriedOnly = 0;
		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						lineMarks.map((e) => [e as CrbEvent]),
						forged,
					),
					{ minLength: 1, maxLength: 8 },
				),
				(chunks) => {
					const events: CrbEvent[] = [
						started(1, OLD_REV),
						started(2, REV),
						...chunks.flat().map((e) => at(e)),
					];
					const view = realBuild(snap, foldProgress(events));
					const plain = realBuild(
						snap,
						foldProgress(events.filter((e) => !isLayout(e))),
					);
					expect(view.progress.lines).toEqual(plain.progress.lines);
					// A unit's lines: its layout parts, or its own lines.
					let done = 0;
					for (const f of view.files) {
						const lvs = layoutViews(f);
						if (lvs) custom++;
						if (
							lvs &&
							!events.some(
								(e) => e.type === "cluster-layout" && e.path === f.path,
							)
						)
							carriedOnly++;
						for (const u of unitClusters(f)) {
							const parts = lvs?.find((lv) => lv.view.key === u.key)?.parts ?? [
								{ whole: u, lines: [[0, u.lines]] as LineRanges },
							];
							const every = (pick: "reviewed" | "crossed" | "both") =>
								parts.every((p) => {
									const m = marksOf(p.whole);
									const r =
										pick === "both" ? union(m.reviewed, m.crossed) : m[pick];
									return contains(r, p.lines);
								});
							const all = every("both");
							// Reviewed or crossed off only when every line is marked;
							// crossed off only when every line is crossed off.
							if (u.state !== "unreviewed") expect(all).toBe(true);
							if (u.state === "crossed-off")
								expect(every("crossed")).toBe(true);
							if (all) done++;
						}
					}
					const { clusters } = view.progress;
					expect(clusters.reviewed + clusters.crossedOff).toBeLessThanOrEqual(
						done,
					);
				},
			),
			{
				numRuns: 150,
				// Not vacuous on any seed: a carry alone lays a.ts out, and a
				// human layout of b.ts with a mark under it.
				examples: [
					[
						[
							[
								newEvent(
									"layout-carried",
									"crb",
									{
										from: 1,
										to: 2,
										files: [
											{
												path: "a.ts",
												cuts: [{ o: 3, n: null, by: "h" }],
												joins: [],
											},
										],
									},
									"auto",
								),
							],
						],
					],
					[
						[
							[layout(REV, "b.ts", [{ o: null, n: 6, by: "h" }])],
							[
								newEvent("line-marks", "dan", {
									patchset: REV,
									files: [
										{
											path: "b.ts",
											marks: [{ state: "reviewed", new: [[5, 6]] }],
										},
									],
								}),
							],
						],
					],
				],
			},
		);
		// Not vacuous: some runs lay a file out, some by a carry alone.
		expect(custom).toBeGreaterThan(0);
		expect(carriedOnly).toBeGreaterThan(0);
	});
});
