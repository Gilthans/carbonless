import { describe, expect, it } from "vitest";
import { codeFromHunk } from "../../../test/code-window";
import type { FileView, ReviewThread } from "../../shared/types";
import {
	landingFile,
	landingOn,
	landingTarget,
	parseFilesSearch,
	sinceWaiting,
	threadTarget,
} from "./landing";

type Thread = ReviewThread;

const thread = (extra: Partial<Thread> = {}): Thread => ({
	id: "T1",
	loaded: true,
	path: "src/a.ts",
	line: 10,
	currentLine: 12,
	excerpt: "",
	html: "",
	body: "",
	createdAt: "",
	lastActivityAt: "",
	author: "rev1",
	bot: false,
	avatarUrl: "",
	participants: [],
	lastAuthor: { login: "octo", avatarUrl: "", bot: false },
	commentCount: 1,
	hasReply: false,
	outdated: false,
	resolved: false,
	anchor: null,
	attention: [],
	yourTurn: false,
	viewerCan: { reply: false, resolve: false, unresolve: false },
	commit: "",
	subject: "line",
	code: codeFromHunk("@@ -10 +10 @@\n x", { commit: "c1", line: 10 }),
	...extra,
});
const at = (
	snapshotHead: string,
	currentHead = snapshotHead,
	asOf: string | null = null,
) => ({
	snapshotHead,
	currentHead,
	asOf,
});

describe("parseFilesSearch", () => {
	it("keeps a path, a positive line, a side and the moved flag; drops the rest", () => {
		expect(
			parseFilesSearch({ path: "a.ts", line: 3, side: "LEFT", moved: true }),
		).toEqual({ path: "a.ts", line: 3, side: "LEFT", moved: true });
		expect(parseFilesSearch({ path: "a.ts", line: "7" })).toEqual({
			path: "a.ts",
			line: 7,
		});
		expect(
			parseFilesSearch({ path: "", line: -1, side: "UP", moved: "no" }),
		).toEqual({});
		expect(parseFilesSearch({ line: 1.5 })).toEqual({});
	});

	it("keeps a moved line's commit when it is a commit id", () => {
		const oid = "b".repeat(40);
		expect(parseFilesSearch({ path: "a.ts", commit: oid })).toEqual({
			path: "a.ts",
			commit: oid,
		});
		expect(parseFilesSearch({ path: "a.ts", commit: "main" })).toEqual({
			path: "a.ts",
		});
	});

	it("keeps a review thread id to open on arrival, nothing odd (CAR-255)", () => {
		expect(
			parseFilesSearch({ path: "a.ts", thread: "PRRT_kwDOAb-1_x" }),
		).toEqual({ path: "a.ts", thread: "PRRT_kwDOAb-1_x" });
		for (const bad of ["", "<b>x</b>", "a b", "a".repeat(129), 7]) {
			expect(parseFilesSearch({ thread: bad })).toEqual({});
		}
	});

	it("keeps a chapter's page, a lowercase ULID or unplaced, and drops anything else (CAR-537)", () => {
		const id = "01jf3k8z9q2w7v5x4c6b8n0m1p";
		expect(parseFilesSearch({ chapter: id })).toEqual({ chapter: id });
		expect(parseFilesSearch({ chapter: "unplaced" })).toEqual({
			chapter: "unplaced",
		});
		for (const bad of [
			"../x",
			id.toUpperCase(),
			"",
			7,
			26,
			"Unplaced",
			`${id}z`,
			`${id.slice(0, 25)}u`,
			"<b>x</b>",
			["unplaced"],
			null,
		]) {
			expect(parseFilesSearch({ path: "a.ts", chapter: bad })).toEqual({
				path: "a.ts",
			});
		}
	});

	it("reads the comparison: a patch set, a head commit id, a from patch set or the branch", () => {
		const oid = "a".repeat(40);
		expect(parseFilesSearch({ ps: "2", from: "1" })).toEqual({
			ps: 2,
			from: 1,
		});
		expect(parseFilesSearch({ head: oid, from: "branch" })).toEqual({
			head: oid,
			from: "branch",
		});
		// Not a commit id, not a patch set number, not the branch: dropped.
		expect(parseFilesSearch({ ps: "0", head: "main", from: "0" })).toEqual({});
		expect(parseFilesSearch({ head: `${oid}1`, from: "base" })).toEqual({});
	});
});

describe("landingOn (CAR-267)", () => {
	const B = "b".repeat(40);
	const link = parseFilesSearch({
		path: "a.ts",
		line: "3",
		side: "LEFT",
		base: B,
	});

	it("keeps a removed line that counts on the merge base shown", () => {
		expect(landingOn(link, B)).toEqual(link);
	});

	it("one that counts on another merge base, or when it is unknown, is moved", () => {
		for (const shown of ["c".repeat(40), undefined]) {
			expect(landingOn(link, shown)).toMatchObject({ moved: true, commit: B });
		}
	});

	it("leaves every other landing as it is; a base is a commit id, with LEFT only", () => {
		const plain = { path: "a.ts", line: 3 };
		expect(landingOn(plain, undefined)).toEqual(plain);
		expect(parseFilesSearch({ side: "RIGHT", base: B }).base).toBeUndefined();
		expect(parseFilesSearch({ side: "LEFT", base: "x" }).base).toBeUndefined();
	});
});

describe("threadTarget", () => {
	it("lands on the code's own line when it was written on the snapshot's head", () => {
		expect(threadTarget(thread(), at("c1"), 10)).toEqual({
			path: "src/a.ts",
			line: 10,
			side: "RIGHT",
		});
	});

	it("takes GitHub's current line when the snapshot is the PR's head", () => {
		expect(threadTarget(thread(), at("h"), 10)).toEqual({
			path: "src/a.ts",
			line: 12,
			side: "RIGHT",
		});
	});

	it("says moved for an outdated thread, as of a cutoff, or on an older snapshot", () => {
		const moved = { path: "src/a.ts", line: 10, side: "RIGHT", moved: true };
		expect(threadTarget(thread({ outdated: true }), at("h"), 10)).toEqual(
			moved,
		);
		expect(
			threadTarget(thread(), at("h", "h", "2026-01-01T00:00:00Z"), 10),
		).toEqual(moved);
		expect(threadTarget(thread(), at("old", "new"), 10)).toEqual(moved);
		expect(threadTarget(thread(), undefined, 10)).toEqual(moved);
	});

	it("a moved line names the commit it was numbered on (the since view finds a line only that patch set had)", () => {
		const oid = "e".repeat(40);
		const on = thread({
			code: codeFromHunk("@@ -10 +10 @@\n x", { commit: oid, line: 10 }),
		});
		expect(threadTarget(on, at("old", "new"), 10)).toEqual({
			path: "src/a.ts",
			line: 10,
			side: "RIGHT",
			moved: true,
			commit: oid,
		});
	});

	it("keeps the comment's side, and lands a file comment on the file", () => {
		const left = thread({
			code: codeFromHunk("@@ -10 +10 @@\n x", {
				commit: "c1",
				side: "LEFT",
				line: 10,
			}),
		});
		expect(threadTarget(left, at("c1"), 10)).toMatchObject({ side: "LEFT" });
		expect(threadTarget(thread({ code: null }), at("c1"), null)).toEqual({
			path: "src/a.ts",
		});
	});
});

describe("landingFile", () => {
	const file = (index: number, path: string, oldPath?: string) =>
		({ index, path, ...(oldPath ? { oldPath } : {}) }) as FileView;
	it("a code link's old side finds the renamed file before the one that took its name (CAR-267)", () => {
		const files = [
			{ index: 0, path: "a.ts" },
			{ index: 1, path: "b.ts", oldPath: "a.ts" },
		] as FileView[];
		const left = { path: "a.ts", side: "LEFT" as const };
		expect(landingFile(files, left)?.index).toBe(0);
		expect(landingFile(files, { ...left, base: "b".repeat(40) })?.index).toBe(
			1,
		);
	});

	it("finds the file by path, else by its old path", () => {
		const files = [file(0, "a.ts"), file(1, "new.ts", "old.ts")];
		expect(landingFile(files, { path: "a.ts" })?.index).toBe(0);
		expect(landingFile(files, { path: "old.ts" })?.index).toBe(1);
		expect(landingFile(files, { path: "gone.ts" })).toBeUndefined();
	});
});

describe("landingTarget (CAR-382)", () => {
	const a = { index: 0, path: "a.ts" } as FileView;
	const gone = [{ index: 7, path: "g.ts" }];

	it("a file of the diff, whatever the since answer", () => {
		expect(landingTarget([a], gone, { path: "a.ts", line: 3 }, true)).toEqual({
			file: a,
		});
	});

	it("a line-less link to a gone file opens it", () => {
		expect(landingTarget([a], gone, { path: "g.ts" }, false)).toEqual({
			gone: gone[0],
		});
	});

	it("a link with a line to a gone file opens it to land on the line (CAR-515)", () => {
		expect(
			landingTarget([a], gone, { path: "g.ts", line: 2, side: "RIGHT" }, false),
		).toEqual({ gone: gone[0] });
		expect(
			landingTarget(
				[a],
				gone,
				{ path: "g.ts", line: 3, side: "RIGHT", moved: true, commit: "c" },
				false,
			),
		).toEqual({ gone: gone[0] });
	});

	it("a link with a line not in the diff waits for the since answer too, then gives the hint", () => {
		expect(
			landingTarget([a], [], { path: "g.ts", line: 2, side: "RIGHT" }, true),
		).toEqual({ wait: true });
		expect(
			landingTarget([a], [], { path: "g.ts", line: 2, side: "RIGHT" }, false),
		).toEqual({});
	});

	it("a line-less path not in the diff waits for the since answer, then gives the hint", () => {
		expect(landingTarget([a], [], { path: "g.ts" }, true)).toEqual({
			wait: true,
		});
		expect(landingTarget([a], [], { path: "g.ts" }, false)).toEqual({});
	});
});

describe("sinceWaiting", () => {
	it("waits only in the since view, while its answer is asked and not in", () => {
		expect(sinceWaiting({ since: 1, pending: true })).toBe(true);
		// Never asked (no viewed snapshot, or a base past it): nothing to
		// wait for, so a link gives its hint at once.
		expect(sinceWaiting({ since: 1, pending: false })).toBe(false);
		expect(sinceWaiting({ since: null, pending: true })).toBe(false);
	});
});
