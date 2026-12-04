// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileFlags } from "../../shared/progress";
import type { ClusterState, ClusterView, FileView } from "../../shared/types";
import { clusterCount } from "./status";
import {
	countedFile,
	countedFolder,
	describeFileProgress,
	describeFolderProgress,
	type FormatOptions,
	fileUnitProgress,
	folderUnitProgress,
	formatFileProgress,
	nothingLeft,
	pageCounts,
	pagePercent,
	percent,
	readUnit,
	UNIT_STORAGE_KEY,
	type Unit,
	writeUnit,
} from "./unit";

const cluster = (
	state: ClusterState,
	lines: number,
	kind: "lines" | "file" = "lines",
): ClusterView => ({
	key: `${state}${lines}${Math.random()}`,
	kind,
	oldStart: 1,
	oldCount: 1,
	newStart: 1,
	newCount: 1,
	removed: [],
	added: [],
	lines,
	state,
});

const file = (clusters: ClusterView[]): FileView => ({
	index: 0,
	path: "a.ts",
	status: "modified",
	binary: false,
	submodule: false,
	additions: 0,
	deletions: 0,
	clusters,
	...fileFlags(clusters),
});

describe("percent", () => {
	it("is reviewed out of what isn't crossed off, floored; 0/0 is 100", () => {
		expect(percent({ total: 39, reviewed: 18, crossedOff: 4 })).toBe(51);
		expect(percent({ total: 2, reviewed: 0, crossedOff: 2 })).toBe(100);
		expect(percent({ total: 0, reviewed: 0, crossedOff: 0 })).toBe(100);
	});
});

describe("pageCounts and pagePercent", () => {
	const progress = {
		clusters: { total: 4, reviewed: 1, crossedOff: 1 },
		lines: { total: 40, reviewed: 10, crossedOff: 5 },
		files: { total: 3, reviewed: 1, crossedOff: 1, done: 2 },
	};

	it("picks the selected unit's counts", () => {
		expect(pageCounts(progress, "lines")).toEqual(progress.lines);
		expect(pageCounts(progress, "clusters")).toEqual(progress.clusters);
		expect(pageCounts(progress, "files")).toEqual({
			total: 3,
			reviewed: 1,
			crossedOff: 1,
		});
		expect(pagePercent(progress, "lines")).toBe(28);
	});

	it("never shows 100% while a cluster is unreviewed", () => {
		// Only a rename is left: no changed lines, but a cluster to review.
		const renameLeft = {
			clusters: { total: 2, reviewed: 1, crossedOff: 0 },
			lines: { total: 4, reviewed: 4, crossedOff: 0 },
			files: { total: 2, reviewed: 1, crossedOff: 0, done: 1 },
		};
		expect(pagePercent(renameLeft, "lines")).toBe(99);
		const onlyRenames = {
			clusters: { total: 1, reviewed: 0, crossedOff: 0 },
			lines: { total: 0, reviewed: 0, crossedOff: 0 },
			files: { total: 1, reviewed: 0, crossedOff: 0, done: 0 },
		};
		expect(pagePercent(onlyRenames, "lines")).toBe(0);
	});
});

describe("nothingLeft", () => {
	it("is true only when everything the unit counts is crossed off and no cluster is left", () => {
		const all = {
			clusters: { total: 2, reviewed: 0, crossedOff: 2 },
			lines: { total: 4, reviewed: 0, crossedOff: 4 },
			files: { total: 1, reviewed: 0, crossedOff: 1, done: 1 },
		};
		expect(nothingLeft(all, "lines")).toBe(true);
		expect(nothingLeft(all, "files")).toBe(true);
		const empty = {
			clusters: { total: 0, reviewed: 0, crossedOff: 0 },
			lines: { total: 0, reviewed: 0, crossedOff: 0 },
			files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
		};
		expect(nothingLeft(empty, "lines")).toBe(false);
		const renameLeft = {
			...all,
			clusters: { total: 3, reviewed: 0, crossedOff: 2 },
		};
		expect(nothingLeft(renameLeft, "lines")).toBe(false);
		// Everything reviewed: done, not "nothing left" (that says crossed off).
		const reviewed = {
			clusters: { total: 2, reviewed: 2, crossedOff: 0 },
			lines: { total: 4, reviewed: 4, crossedOff: 0 },
			files: { total: 1, reviewed: 1, crossedOff: 0, done: 1 },
		};
		expect(nothingLeft(reviewed, "lines")).toBe(false);
		// A reviewed cluster without lines beside crossed-off lines: none left.
		const fileLevelReviewed = {
			clusters: { total: 2, reviewed: 1, crossedOff: 1 },
			lines: { total: 4, reviewed: 0, crossedOff: 4 },
			files: { total: 1, reviewed: 1, crossedOff: 0, done: 1 },
		};
		expect(nothingLeft(fileLevelReviewed, "lines")).toBe(true);
	});
});

describe("fileUnitProgress, lines crossed off inside a cluster", () => {
	it("a reviewed cluster's crossed-off lines count crossed off, not reviewed; a cluster counts once in clusters", () => {
		const f = file([
			{ ...cluster("reviewed", 5), crossedLines: [[0, 2]] },
			{
				...cluster("unreviewed", 4),
				reviewedLines: [[0, 1]],
				crossedLines: [[1, 2]],
			},
		]);
		expect(fileUnitProgress(f, "lines").counts).toEqual({
			total: 9,
			reviewed: 3 + 1,
			crossedOff: 2 + 1,
		});
		expect(fileUnitProgress(f, "clusters").counts).toEqual({
			total: 2,
			reviewed: 1,
			crossedOff: 0,
		});
		// Not done: a crossed-off cluster isn't counted as a done file's.
		expect(
			fileUnitProgress(
				file([cluster("crossed-off", 1), cluster("unreviewed", 1)]),
				"lines",
			).partlyCrossedOff,
		).toBe(0);
	});

	it("says clusters without lines are left when every line is marked, crossed-off lines too", () => {
		const f = file([
			{ ...cluster("reviewed", 3), crossedLines: [[0, 1]] },
			cluster("unreviewed", 0, "file"),
		]);
		const p = fileUnitProgress(f, "lines");
		expect(p.hiddenLeft).toBe(true);
		expect(p.percent).toBeLessThan(100);
	});
});

describe("fileUnitProgress", () => {
	const mixed = file([
		cluster("reviewed", 3),
		cluster("crossed-off", 2),
		cluster("unreviewed", 5),
	]);
	const text = (f: FileView, unit: Unit, opts?: FormatOptions) =>
		formatFileProgress(fileUnitProgress(f, unit), unit, opts);

	it("counts lines and clusters, leaving crossed off out of the total", () => {
		expect(fileUnitProgress(mixed, "lines")).toMatchObject({
			counts: { total: 10, reviewed: 3, crossedOff: 2 },
			percent: 37,
		});
		expect(text(mixed, "lines")).toBe("3 / 8");
		expect(text(mixed, "lines", { withUnit: true })).toBe("3 / 8 lines");
		expect(text(mixed, "clusters", { withUnit: true })).toBe("1 / 2 clusters");
	});

	it("shows a file as done or not done in the files unit", () => {
		expect(text(mixed, "files")).toBe("0 / 1");
		const reviewed = file([cluster("reviewed", 3), cluster("reviewed", 2)]);
		expect(fileUnitProgress(reviewed, "files")).toMatchObject({
			counts: { total: 1, reviewed: 1, crossedOff: 0 },
			percent: 100,
		});
		expect(text(reviewed, "files")).toBe("done");
	});

	it("counts a done file with reviewed and crossed-off clusters as reviewed", () => {
		const partly = file([
			cluster("reviewed", 3),
			cluster("crossed-off", 2),
			cluster("crossed-off", 1),
		]);
		expect(fileUnitProgress(partly, "files").counts).toEqual({
			total: 1,
			reviewed: 1,
			crossedOff: 0,
		});
		expect(text(partly, "files")).toBe("done · 2 crossed off");
		expect(text(partly, "files", { short: true })).toBe("done · ⊘2");
	});

	it("says done when all a file's lines left were crossed off", () => {
		const f = file([cluster("reviewed", 0, "file"), cluster("crossed-off", 4)]);
		expect(text(f, "lines", { withUnit: true })).toBe("done · 1 crossed off");
	});

	it("takes whether a file is reviewed from the server", () => {
		// The rule lives in one place (coverage.ts): a file the server doesn't
		// call reviewed never counts as reviewed here.
		const f = { ...file([cluster("reviewed", 3)]), reviewed: false };
		expect(fileUnitProgress(f, "files").counts.reviewed).toBe(0);
	});

	it("never calls a crossed-off file done or reviewed", () => {
		const crossed = file([
			cluster("crossed-off", 2),
			cluster("crossed-off", 1),
		]);
		for (const unit of ["lines", "clusters", "files"] as const) {
			const p = fileUnitProgress(crossed, unit);
			expect(formatFileProgress(p, unit)).toBe("crossed off");
			expect(p.counts.reviewed).toBe(0);
		}
		expect(fileUnitProgress(crossed, "files").counts.crossedOff).toBe(1);
	});

	it("counts a file with any unreviewed cluster as neither reviewed nor crossed off", () => {
		const open = file([
			cluster("reviewed", 3),
			cluster("crossed-off", 2),
			cluster("unreviewed", 1),
		]);
		expect(fileUnitProgress(open, "files").counts).toEqual({
			total: 1,
			reviewed: 0,
			crossedOff: 0,
		});
	});

	it("a renamed and edited file isn't finished in lines while the rename is unreviewed", () => {
		const renamedAndEdited = file([
			cluster("unreviewed", 0, "file"),
			cluster("reviewed", 3),
		]);
		const p = fileUnitProgress(renamedAndEdited, "lines");
		expect(p.percent).toBe(99);
		expect(p.clustersLeft).toBe(1);
		expect(text(renamedAndEdited, "lines", { withUnit: true })).toBe(
			"3 / 3 lines · 1 cluster left",
		);
		expect(text(renamedAndEdited, "lines", { short: true })).toBe(
			"3 / 3 · 1 left",
		);
	});

	it("shows a status phrase for a file without changed lines in lines", () => {
		const rename = file([cluster("unreviewed", 0, "file")]);
		expect(fileUnitProgress(rename, "lines").percent).toBe(0);
		expect(text(rename, "lines", { withUnit: true })).toBe("1 cluster left");
		expect(text(rename, "lines", { short: true })).toBe("1 cluster left");
		const reviewed = file([cluster("reviewed", 0, "file")]);
		expect(text(reviewed, "lines")).toBe("done");
		expect(fileUnitProgress(reviewed, "lines").percent).toBe(100);
	});
});

describe("describeFileProgress", () => {
	it("gives the exact numbers in the unit", () => {
		const f = file([
			cluster("reviewed", 3),
			cluster("crossed-off", 2),
			cluster("unreviewed", 5),
		]);
		expect(describeFileProgress(f, "lines")).toBe(
			"3 of 8 lines reviewed, 2 crossed off",
		);
		expect(describeFileProgress(f, "clusters")).toBe(
			"1 of 2 clusters reviewed, 1 crossed off",
		);
		expect(describeFileProgress(f, "files")).toBe("0 of 1 file reviewed");
		const one = file([cluster("reviewed", 1), cluster("crossed-off", 1)]);
		expect(describeFileProgress(one, "lines")).toBe(
			"1 of 1 line reviewed, 1 crossed off",
		);
		expect(
			formatFileProgress(fileUnitProgress(f, "clusters"), "clusters", {
				withUnit: true,
			}),
		).toBe("1 / 2 clusters");
		const single = file([cluster("unreviewed", 3)]);
		expect(
			formatFileProgress(fileUnitProgress(single, "clusters"), "clusters", {
				withUnit: true,
			}),
		).toBe("0 / 1 cluster");
	});

	it("says clusters without changed lines are left", () => {
		const f = file([cluster("unreviewed", 0, "file"), cluster("reviewed", 3)]);
		expect(describeFileProgress(f, "lines")).toBe(
			"3 of 3 lines reviewed, 1 cluster without changed lines left",
		);
		expect(
			describeFileProgress(file([cluster("unreviewed", 0, "file")]), "lines"),
		).toBe("1 cluster left");
	});
});

describe("the remembered unit", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		localStorage.clear();
	});

	it("defaults to lines and remembers a choice", () => {
		expect(readUnit()).toBe("lines");
		writeUnit("files");
		expect(localStorage.getItem(UNIT_STORAGE_KEY)).toBe("files");
		expect(readUnit()).toBe("files");
	});

	it("ignores unknown stored values", () => {
		localStorage.setItem(UNIT_STORAGE_KEY, "bananas");
		expect(readUnit()).toBe("lines");
	});

	it("works without storage", () => {
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("denied");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("denied");
		});
		expect(readUnit()).toBe("lines");
		expect(() => writeUnit("clusters")).not.toThrow();
	});
});

describe("folderUnitProgress", () => {
	const at = (path: string, clusters: ClusterView[]) => ({
		...file(clusters),
		path,
		additions: 2,
		deletions: 1,
	});
	const open = at("d/a.ts", [cluster("reviewed", 3), cluster("unreviewed", 5)]);
	const done = at("d/b.ts", [cluster("reviewed", 2)]);
	const crossed = at("d/c.ts", [cluster("crossed-off", 4)]);
	const rename = at("d/r.ts", [cluster("unreviewed", 0, "file")]);

	it("sums the files' counts in the unit, and the change counts", () => {
		const p = folderUnitProgress([open, done, crossed], "lines");
		expect(p.counts).toEqual({ total: 14, reviewed: 5, crossedOff: 4 });
		expect(p.additions).toBe(6);
		expect(p.deletions).toBe(3);
		expect(p.clusters).toHaveLength(4);
		expect(p.clustersLeft).toBe(1);
		expect(p.filesLeft).toBe(1);
		expect(p.done).toBe(false);
		expect(describeFolderProgress(p, "lines")).toBe(
			"5 / 10 lines · 1 file left",
		);
		const c = folderUnitProgress([open, done, crossed], "clusters");
		expect(c.counts).toEqual({ total: 4, reviewed: 2, crossedOff: 1 });
		expect(describeFolderProgress(c, "clusters")).toBe(
			"2 / 3 clusters · 1 file left",
		);
		const f = folderUnitProgress([open, done, crossed], "files");
		expect(f.counts).toEqual({ total: 3, reviewed: 1, crossedOff: 1 });
		expect(describeFolderProgress(f, "files")).toBe("1 / 2 files");
	});

	it("stays unfinished while a cluster without changed lines is left", () => {
		const p = folderUnitProgress([done, rename], "lines");
		// The lines look full; the rename keeps it open.
		expect(p.counts).toEqual({ total: 2, reviewed: 2, crossedOff: 0 });
		expect(p.clustersLeft).toBe(1);
		expect(p.done).toBe(false);
		expect(describeFolderProgress(p, "lines")).toBe(
			"2 / 2 lines · 1 file left",
		);
		// Nothing but renames: counted in clusters, like a file.
		const only = folderUnitProgress([rename], "lines");
		expect(only.counts).toEqual({ total: 1, reviewed: 0, crossedOff: 0 });
		// Everything counted crossed off, a rename left: the files left say it.
		const rest = folderUnitProgress([crossed, rename], "lines");
		expect(describeFolderProgress(rest, "lines")).toBe("1 file left");
	});

	it("counts a file without clusters as left", () => {
		const empty = at("d/e.ts", []);
		const p = folderUnitProgress([done, empty], "lines");
		expect(p.done).toBe(false);
		expect(p.filesLeft).toBe(1);
		expect(p.clustersLeft).toBe(0);
		expect(describeFolderProgress(p, "lines")).toBe(
			"2 / 2 lines · 1 file left",
		);
	});

	it("is done only when every file is; crossed off when every file is", () => {
		const p = folderUnitProgress([done, crossed], "lines");
		expect(p.done).toBe(true);
		expect(p.crossedOff).toBe(false);
		expect(describeFolderProgress(p, "lines")).toBe("done");
		const x = folderUnitProgress([crossed], "clusters");
		expect(x.crossedOff).toBe(true);
		expect(describeFolderProgress(x, "clusters")).toBe("crossed off");
	});
});

describe("a partly reviewed cluster", () => {
	const partly = (
		lines: number,
		reviewed: [number, number][],
	): ClusterView => ({
		...cluster("unreviewed", lines),
		reviewedLines: reviewed,
	});

	it("is a cluster left; in lines, its reviewed lines count", () => {
		const f = file([cluster("reviewed", 2), partly(10, [[0, 4]])]);
		expect(f.done).toBe(false);
		const lines = fileUnitProgress(f, "lines");
		expect(lines.counts).toEqual({ total: 12, reviewed: 6, crossedOff: 0 });
		expect(lines.clustersLeft).toBe(1);
		expect(fileUnitProgress(f, "clusters").counts).toEqual({
			total: 2,
			reviewed: 1,
			crossedOff: 0,
		});
		expect(fileUnitProgress(f, "files").counts.reviewed).toBe(0);
		expect(folderUnitProgress([f], "lines").counts).toEqual({
			total: 12,
			reviewed: 6,
			crossedOff: 0,
		});
		expect(folderUnitProgress([f], "lines").done).toBe(false);
	});
});

describe("counted with Ignore whitespace on (CAR-156)", () => {
	const ws = (state: ClusterState, lines: number): ClusterView => ({
		...cluster(state, lines),
		whitespaceOnly: true,
	});
	const mixed = file([
		cluster("reviewed", 2),
		ws("unreviewed", 4),
		cluster("reviewed", 2),
	]);
	const allWs = { ...file([ws("unreviewed", 4)]), index: 1 };

	it("a file counts without its whitespace-only clusters: done once the rest is", () => {
		expect(fileUnitProgress(countedFile(mixed, true), "lines")).toMatchObject({
			fraction: "4 / 4",
			percent: 100,
			clustersLeft: 0,
		});
		expect(fileUnitProgress(countedFile(mixed, false), "lines")).toMatchObject({
			fraction: "4 / 8",
			clustersLeft: 1,
		});
	});

	it("a file of nothing but whitespace-only clusters shows its own marks", () => {
		expect(countedFile(allWs, true)).toBe(allWs);
	});

	it("a folder counts its files without them, an all-whitespace file nowhere unless that is all it holds", () => {
		const p = folderUnitProgress(countedFolder([mixed, allWs], true), "files");
		expect(p).toMatchObject({ done: true, filesLeft: 0 });
		expect(
			folderUnitProgress(countedFolder([mixed, allWs], false), "files"),
		).toMatchObject({ done: false, filesLeft: 2 });
		expect(countedFolder([allWs], true)).toEqual([allWs]);
	});
});

describe("a custom cluster layout (CAR-240)", () => {
	// Four added lines (new 1–4), cut before new 3 into two layout clusters;
	// the first two lines reviewed.
	const four: ClusterView = {
		key: "k",
		kind: "lines",
		oldStart: 1,
		oldCount: 0,
		newStart: 1,
		newCount: 4,
		removed: [],
		added: ["a", "b", "c", "d"],
		lines: 4,
		state: "unreviewed",
		reviewedLines: [[0, 2]],
	};
	const split: FileView = {
		...file([four]),
		additions: 4,
		layout: { cuts: [{ before: ["n", 3], by: "me" }], joins: [] },
	};

	it("file row and header count layout clusters", () => {
		const p = fileUnitProgress(split, "clusters");
		expect(p.counts).toEqual({ total: 2, reviewed: 1, crossedOff: 0 });
		expect(p.clustersLeft).toBe(1);
		expect(formatFileProgress(p, "clusters", { withUnit: true })).toBe(
			"1 / 2 clusters",
		);
		// Lines don't change with the layout.
		expect(fileUnitProgress(split, "lines").counts.total).toBe(4);
		// The change count beside the name.
		expect(clusterCount(split)).toBe("2 clusters");
		expect(clusterCount(file([four]))).toBe("1 cluster");
		// A folder sums its files' layout clusters.
		const folder = folderUnitProgress([split], "clusters");
		expect(folder.counts.total).toBe(2);
		expect(folder.clustersLeft).toBe(1);
		expect(clusterCount(folder)).toBe("2 clusters");
	});
});
