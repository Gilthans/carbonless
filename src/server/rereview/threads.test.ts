import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
	testGitEnv,
} from "../../../test/git-fixture";
import type { AgentSpanAnchor } from "../../shared/agent";
import { foldMoves, type ThreadMove } from "../../shared/rereview/moves";
import type { ThreadPlacement } from "../../shared/rereview/placement";
import type {
	CodeAnchor,
	ReviewThread,
	Snapshot,
	ThreadAnchorRef,
} from "../../shared/types";
import { closeCatFiles } from "../catFile";
import { buildSnapshot } from "../diff/snapshot";
import { ThreadCodeSource } from "../threadCode";
import {
	legacyMoves,
	type PlacedThread,
	placeAgentThreads,
	placeable,
	ThreadPlacer,
} from "./threads";

vi.setConfig(GIT_TEST_TIMEOUTS);

/*
 * Thread placement on throwaway repos: threads made on PS1's head `H1`
 * (base `B1`) placed into a later snapshot `(B2, H2)` whose base moved
 * and whose head was rebuilt on it, one thread per fate.
 */

const lines = (p: string, n: number) =>
	Array.from({ length: n }, (_, i) => `${p} ${i + 1}`);
const text = (l: string[]) => `${l.join("\n")}\n`;
const edit = (l: string[], at: Record<number, string | null | string[]>) =>
	text(
		l.flatMap((line, i) => {
			const e = at[i + 1];
			return e === undefined ? [line] : e === null ? [] : e;
		}),
	);

const A = lines("a", 20);
const OLD = lines("o", 10);
const MV = lines("m", 10);
const C = lines("c", 10);
const DEL = lines("d", 5);
const GONE = lines("g", 5);

let repo: GitFixture;
let B1: string;
let H1: string;
let B2: string;
let H2: string;
let target: Snapshot;

function commit(
	parent: string,
	files: Record<string, string>,
	opts: { delete?: string[]; rename?: Record<string, string> } = {},
): string {
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	git("checkout", "--quiet", "--detach", parent);
	for (const name of opts.delete ?? []) rmSync(join(repo.path, name));
	for (const [from, to] of Object.entries(opts.rename ?? {})) {
		renameSync(join(repo.path, from), join(repo.path, to));
	}
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(repo.path, name), content);
	}
	git("add", "--all");
	git("commit", "--quiet", "--allow-empty", "-m", "step");
	return git("rev-parse", "HEAD");
}

beforeAll(async () => {
	repo = createGitFixture([
		{
			message: "base",
			files: {
				"a.ts": text(A),
				"old.ts": text(OLD),
				"mv.ts": text(MV),
				"c.ts": text(C),
				"del.ts": text(DEL),
			},
		},
	]);
	B1 = repo.shas[0] ?? "";
	H1 = commit(B1, {
		"a.ts": edit(A, {
			5: "a 5 x",
			10: "a 10 x",
			17: ["a 17", "a added"],
		}),
		"gone.ts": text(GONE),
		"old.ts": edit(OLD, { 3: "o 3 x" }),
		"mv.ts": edit(MV, { 3: "m 3 x" }),
		"c.ts": edit(C, { 4: "c 4 x" }),
		"del.ts": edit(DEL, { 2: "d 2 x" }),
	});
	// The base moves on: c.ts's line 3 changes.
	B2 = commit(B1, { "c.ts": edit(C, { 3: "c 3 base" }) });
	execFileSync("git", ["update-ref", "refs/heads/main", B2], {
		cwd: repo.path,
		env: testGitEnv(),
	});
	// The PR rebuilt on the new base: two lines on top of a.ts, line 5
	// rewritten, line 10 deleted, the added line gone again; gone.ts
	// dropped; old.ts renamed whole; mv.ts renamed without its line 3;
	// del.ts deleted.
	H2 = commit(
		B2,
		{
			"a.ts": text([
				"top 1",
				"top 2",
				...A.slice(0, 4),
				"a 5 y",
				...A.slice(5, 9),
				...A.slice(10),
			]),
			"new.ts": edit(OLD, { 3: "o 3 x" }),
			"mv2.ts": edit(MV, { 3: null }),
			"c.ts": edit(C, { 3: "c 3 base", 4: "c 4 x" }),
		},
		{ delete: ["old.ts", "mv.ts", "del.ts"] },
	);
	target = await buildSnapshot(repo.path, B2, H2);
});

afterAll(() => repo.cleanup());

let ids = 0;
function thread(
	path: string,
	anchor: Partial<CodeAnchor> | null,
	extra: Partial<ReviewThread> = {},
): ReviewThread {
	ids += 1;
	const line = anchor?.line ?? 1;
	const side = anchor?.side ?? "RIGHT";
	return {
		id: `T${ids}`,
		path,
		line: anchor ? line : null,
		currentLine: null,
		loaded: true,
		excerpt: "",
		html: "",
		body: "",
		createdAt: "2026-01-01T00:00:00Z",
		lastActivityAt: "2026-01-01T00:00:00Z",
		author: "rev",
		bot: false,
		avatarUrl: "",
		participants: [],
		lastAuthor: { login: "octo", avatarUrl: "", bot: false },
		commentCount: 1,
		hasReply: false,
		outdated: false,
		resolved: false,
		code: null,
		anchor: anchor && {
			path,
			commit: H1,
			side,
			line,
			startSide: side,
			startLine: line,
			at: "2099-01-01T00:00:00Z",
			...anchor,
		},
		commit: H1,
		subject: anchor ? "line" : "file",
		attention: [],
		yourTurn: false,
		viewerCan: { reply: false, resolve: false, unresolve: false },
		...extra,
	};
}

function placer() {
	const code = new ThreadCodeSource(repo.path, async () => true);
	return new ThreadPlacer(repo.path, code);
}

const base = () => ({ snapshot: B2, ref: "refs/heads/main" });

async function placeAll(
	threads: ReviewThread[],
	stored: Map<string, ThreadAnchorRef> = new Map(),
): Promise<Map<string, ThreadPlacement>> {
	const p = placer();
	const inputs = await p.inputs(target, threads, base());
	// A stored placement is a move made on the target (rule 1).
	const moves = [...stored].map(
		([id, anchor], i): ThreadMove => ({
			id: `01jstored${String(i).padStart(17, "0")}`,
			ts: i + 1,
			thread: { source: "github", id },
			on: { base: B2, head: H2 },
			anchor,
			engine: 1,
		}),
	);
	const placed = await p.placeMoved(
		target,
		inputs,
		(id) => moves.filter((m) => m.thread.id === id),
		base(),
	);
	return new Map(placed.map((x) => [x.id, x.placement]));
}

describe("ThreadPlacer", () => {
	it("places threads made on H1 into (B2, H2): every fate", async () => {
		const ts = {
			placed: thread("a.ts", { line: 15 }),
			changed: thread("a.ts", { line: 5 }),
			deleted: thread("a.ts", { line: 10 }),
			reverted: thread("a.ts", { line: 18 }),
			gone: thread("gone.ts", { line: 2 }),
			fileGone: thread("del.ts", { line: 2 }),
			renamed: thread("old.ts", { line: 3 }),
			moved: thread("mv.ts", { line: 3 }),
			base: thread("c.ts", { line: 3, side: "LEFT", startSide: "LEFT" }),
			pastEnd: thread("a.ts", { line: 500 }),
			file: thread("old.ts", null),
		};
		const got = await placeAll(Object.values(ts));
		const of = (t: ReviewThread) => got.get(t.id);
		expect(of(ts.placed)).toEqual({
			kind: "placed",
			anchor: {
				path: "a.ts",
				startSide: "RIGHT",
				startLine: 16,
				side: "RIGHT",
				line: 16,
			},
			changed: false,
		});
		expect(of(ts.changed)).toEqual({
			kind: "changed",
			anchor: {
				path: "a.ts",
				startSide: "RIGHT",
				startLine: 7,
				side: "RIGHT",
				line: 7,
			},
			old: { side: "RIGHT", startLine: 5, line: 5, text: ["a 5 x"] },
			now: ["a 5 y"],
		});
		expect(of(ts.deleted)).toEqual({
			kind: "unplaced",
			fate: "deleted",
			path: "a.ts",
			nearest: { side: "RIGHT", line: 11 },
		});
		expect(of(ts.reverted)).toMatchObject({
			kind: "unplaced",
			fate: "reverted",
			path: "a.ts",
		});
		expect(of(ts.gone)).toEqual({
			kind: "outside",
			path: "gone.ts",
			fate: "file-gone",
		});
		expect(of(ts.fileGone)).toEqual({
			kind: "unplaced",
			fate: "file-gone",
			path: "del.ts",
			nearest: null,
		});
		expect(of(ts.renamed)).toMatchObject({
			kind: "placed",
			anchor: { path: "new.ts", line: 3 },
		});
		expect(of(ts.moved)).toMatchObject({
			kind: "unplaced",
			fate: "moved",
			path: "mv2.ts",
			movedTo: "mv2.ts",
		});
		expect(of(ts.base)).toMatchObject({
			kind: "unplaced",
			fate: "base-changed",
			path: "c.ts",
		});
		expect(of(ts.pastEnd)).toMatchObject({
			kind: "unplaced",
			fate: "rewritten",
		});
		expect(of(ts.file)).toEqual({ kind: "file", path: "new.ts" });
	});

	it("threads on one file share one bd mapper (the tracer's pairings are memoized on it); another file has its own", async () => {
		const p = placer();
		const [one, two, other] = await p.inputs(
			target,
			[
				thread("a.ts", { line: 5 }),
				thread("a.ts", { line: 10 }),
				thread("c.ts", { line: 4 }),
			],
			base(),
		);
		expect(one?.diffs?.bd).toBeDefined();
		expect(two?.diffs?.bd).toBe(one?.diffs?.bd);
		expect(other?.diffs?.bd).not.toBe(one?.diffs?.bd);
		// Asked again, the same placer still hands out the same mapper.
		const [again] = await p.inputs(
			target,
			[thread("a.ts", { line: 7 })],
			base(),
		);
		expect(again?.diffs?.bd).toBe(one?.diffs?.bd);
		// So are its texts' readers: the tracer checks its memos against a
		// reader once per file, not once per thread (CAR-95).
		expect(one?.diffs?.oldLineText).toBeDefined();
		expect(two?.diffs?.oldLineText).toBe(one?.diffs?.oldLineText);
		expect(two?.newLineText).toBe(one?.newLineText);
		expect(again?.newLineText).toBe(one?.newLineText);
		expect(other?.newLineText).not.toBe(one?.newLineText);
	});

	it("an old-side thread dated before the base branch's history still traces from its merge base", async () => {
		// The code pane can't vouch for its old side (no base commit by
		// then); placement takes the merge base and follows the base's changes.
		const early = thread("c.ts", {
			line: 3,
			side: "LEFT",
			startSide: "LEFT",
			at: "2000-01-01T00:00:00Z",
		});
		const got = await placeAll([early]);
		expect(got.get(early.id)).toMatchObject({
			kind: "unplaced",
			fate: "base-changed",
		});
	});

	it("places resolved threads too; skips deleted ones and those without an id", async () => {
		const open = thread("a.ts", { line: 15 });
		const resolved = thread("a.ts", { line: 15 }, { id: "R", resolved: true });
		const deleted = thread("a.ts", { line: 15 }, { unavailable: "deleted" });
		const noId = thread("a.ts", { line: 15 }, { id: "" });
		expect(placeable([open, resolved, deleted, noId])).toEqual([
			open,
			resolved,
		]);
		const got = await placeAll([open, resolved]);
		expect([...got.keys()].sort()).toEqual([open.id, "R"].sort());
		expect(got.get("R")?.kind).toBe(got.get(open.id)?.kind);
	});

	it("a thread on the target's own head and base is placed where it is", async () => {
		const own = thread("a.ts", { line: 7, commit: H2 }, { commit: H2 });
		const got = await placeAll([own]);
		expect(got.get(own.id)).toMatchObject({
			kind: "placed",
			anchor: { path: "a.ts", line: 7 },
		});
	});

	it("a thread on a commit git can't give, with no line from GitHub, is never placed", async () => {
		const lost = thread(
			"a.ts",
			{ line: 7, commit: "f".repeat(40) },
			{ commit: "f".repeat(40) },
		);
		const p = new ThreadPlacer(
			repo.path,
			new ThreadCodeSource(repo.path, async () => false),
		);
		const [placed] = await p.placeMoved(
			target,
			await p.inputs(target, [lost], base()),
			() => undefined,
			base(),
		);
		expect(placed?.placement).toEqual({
			kind: "unplaced",
			fate: "untraced",
			path: "a.ts",
			nearest: null,
		});
	});

	describe("nothing of its own to trace from: GitHub's line (CAR-116)", () => {
		/** A thread on `commit` that GitHub puts on `currentLine` of the PR's head. */
		const untraceable = (
			commit: string,
			currentLine: number | null,
			extra: Partial<ReviewThread> = {},
		) => thread("a.ts", { line: 3, commit }, { commit, currentLine, ...extra });

		async function placeFrom(
			threads: ReviewThread[],
			githubHead: string | undefined,
			/** The commits the clone can't have. */
			lost: string[] = [],
		) {
			const p = new ThreadPlacer(
				repo.path,
				new ThreadCodeSource(repo.path, async (_r, oid) => !lost.includes(oid)),
			);
			// The head comes with the threads' lines, in the same answer.
			const read = threads.map((t) =>
				githubHead ? { ...t, currentHead: githubHead } : t,
			);
			const inputs = await p.inputs(target, read, base());
			const placed = await p.placeMoved(
				target,
				inputs,
				() => undefined,
				base(),
			);
			return new Map(placed.map((x) => [x.id, x.placement]));
		}

		const onLine = (line: number, path = "a.ts") => ({
			kind: "placed",
			anchor: {
				path,
				startSide: "RIGHT",
				startLine: line,
				side: "RIGHT",
				line,
			},
			changed: false,
			source: "github",
		});

		it("no commit (GitHub gave no originalCommit): on GitHub's line", async () => {
			const t = untraceable("", 9);
			expect((await placeFrom([t], H2)).get(t.id)).toEqual(onLine(9));
		});

		it("a commit git can't fetch (force-pushed away): on GitHub's line", async () => {
			const t = untraceable("f".repeat(40), 9);
			expect((await placeFrom([t], H2, ["f".repeat(40)])).get(t.id)).toEqual(
				onLine(9),
			);
		});

		it("a commit with no merge base with the base (unrelated history): on GitHub's line", async () => {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: repo.path,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			const orphan = git("commit-tree", `${H1}^{tree}`, "-m", "orphan");
			const t = untraceable(orphan, 9);
			expect((await placeFrom([t], H2)).get(t.id)).toEqual(onLine(9));
		});

		it("GitHub's head is another snapshot: traced from there; only the same text places", async () => {
			// On H1, a.ts line 15 is H2's 16; line 5 was rewritten.
			const same = untraceable("", 15);
			const rewritten = untraceable("", 5);
			const got = await placeFrom([same, rewritten], H1);
			expect(got.get(same.id)).toEqual(onLine(16));
			expect(got.get(rewritten.id)).toMatchObject({
				kind: "unplaced",
				fate: "untraced",
				path: "a.ts",
			});
		});

		it("a file comment with no commit follows its file from GitHub's head", async () => {
			const t = thread("old.ts", null, { commit: "" });
			expect((await placeFrom([t], H1)).get(t.id)).toEqual({
				kind: "file",
				path: "new.ts",
			});
		});

		it("GitHub gives no line: outdated when it says so, else untraced; under the file either way", async () => {
			const outdated = untraceable("", null, { outdated: true });
			const asOf = untraceable("", null);
			const noHead = untraceable("", 9);
			const lostHead = untraceable("", 9);
			const got = await placeFrom([outdated, asOf], H2);
			expect(got.get(outdated.id)).toEqual({
				kind: "unplaced",
				fate: "outdated",
				path: "a.ts",
				nearest: null,
			});
			expect(got.get(asOf.id)).toMatchObject({
				kind: "unplaced",
				fate: "untraced",
			});
			// No head from GitHub, or one git can't give.
			expect(
				(await placeFrom([noHead], undefined)).get(noHead.id),
			).toMatchObject({ kind: "unplaced", fate: "untraced" });
			expect(
				(await placeFrom([lostHead], H2, [H2])).get(lostHead.id),
			).toMatchObject({ kind: "unplaced", fate: "untraced" });
		});

		it("an old-side line from GitHub is never taken (its merge base may not be ours): untraced", async () => {
			const t = thread(
				"c.ts",
				{ line: 3, side: "LEFT", startSide: "LEFT", commit: "" },
				{ commit: "", currentLine: 3 },
			);
			expect((await placeFrom([t], H2)).get(t.id)).toEqual({
				kind: "unplaced",
				fate: "untraced",
				path: "c.ts",
				nearest: null,
			});
		});

		it("a thread its own commit traces is never moved to GitHub's line", async () => {
			const t = thread("a.ts", { line: 15 }, { currentLine: 2 });
			expect((await placeFrom([t], H2)).get(t.id)).toEqual({
				kind: "placed",
				anchor: {
					path: "a.ts",
					startSide: "RIGHT",
					startLine: 16,
					side: "RIGHT",
					line: 16,
				},
				changed: false,
			});
		});
	});

	it("a move made on the snapshot wins when it fits it; a stale one is ignored", async () => {
		const t = thread("a.ts", { line: 10 });
		const fits: ThreadAnchorRef = {
			path: "c.ts",
			startSide: "RIGHT",
			startLine: 4,
			side: "RIGHT",
			line: 4,
		};
		expect((await placeAll([t], new Map([[t.id, fits]]))).get(t.id)).toEqual({
			kind: "placed",
			anchor: fits,
			changed: false,
		});
		for (const stale of [
			{ ...fits, line: 11, startLine: 11 },
			{ ...fits, path: "nowhere.ts" },
			{ ...fits, path: "gone.ts" },
		]) {
			expect(
				(await placeAll([t], new Map([[t.id, stale]]))).get(t.id),
				stale.path,
			).toMatchObject({ kind: "unplaced", fate: "deleted" });
		}
	});

	it("line counts: a file's head lines on the right, its base's on the left, none for a path that is no file", async () => {
		const p = placer();
		expect(await p.lineCount(target, "a.ts", "RIGHT")).toBe(21);
		expect(await p.lineCount(target, "a.ts", "LEFT")).toBe(20);
		expect(await p.lineCount(target, "new.ts", "LEFT")).toBe(10);
		expect(await p.lineCount(target, "del.ts", "RIGHT")).toBeNull();
		expect(await p.lineCount(target, "nowhere.ts", "RIGHT")).toBeNull();
	});
});

describe("placeAgentThreads", () => {
	const asked = (
		id: string,
		anchor: Partial<AgentSpanAnchor> & { path: string },
	) => ({
		id,
		at: "2026-01-01T00:00:00Z",
		anchor: {
			subject: "line",
			commit: H1,
			side: "RIGHT",
			line: 1,
			startSide: "RIGHT",
			startLine: 1,
			...anchor,
		} as AgentSpanAnchor,
	});

	it("traces an agent thread asked on PS1 onto PS2's moved line, like a comment", async () => {
		const got = await placeAgentThreads(
			placer(),
			target,
			[asked("A1", { path: "a.ts", line: 15, startLine: 15 })],
			base(),
		);
		expect(got).toEqual([
			{
				id: "A1",
				placement: {
					kind: "placed",
					anchor: {
						path: "a.ts",
						startSide: "RIGHT",
						startLine: 16,
						side: "RIGHT",
						line: 16,
					},
					changed: false,
				},
			},
		]);
	});

	it("one whose line was deleted is unplaced with its fate; a file question follows its file", async () => {
		const got = await placeAgentThreads(
			placer(),
			target,
			[
				asked("A2", { path: "a.ts", line: 10, startLine: 10 }),
				{
					id: "A3",
					at: "2026-01-01T00:00:00Z",
					anchor: { subject: "file", path: "old.ts", commit: H1 },
				},
			],
			base(),
		);
		expect(new Map(got.map((p) => [p.id, p.placement]))).toEqual(
			new Map<string, ThreadPlacement>([
				[
					"A2",
					{
						kind: "unplaced",
						fate: "deleted",
						path: "a.ts",
						nearest: { side: "RIGHT", line: 11 },
					},
				],
				["A3", { kind: "file", path: "new.ts" }],
			]),
		);
	});

	it("a thread conversation's anchor never reaches the tracer: it goes where its GitHub thread goes", async () => {
		const inputs = vi.spyOn(ThreadPlacer.prototype, "inputs");
		const got = await placeAgentThreads(
			placer(),
			target,
			[
				{
					id: "TC",
					at: "2026-01-01T00:00:00Z",
					anchor: {
						subject: "thread",
						thread: "T1",
						path: "a.ts",
						commit: H1,
						side: "RIGHT",
						line: 15,
						startSide: "RIGHT",
						startLine: 15,
					},
				},
				asked("A1", { path: "a.ts", line: 15, startLine: 15 }),
			],
			base(),
		);
		expect(got.map((p) => p.id)).toEqual(["A1"]);
		expect(inputs.mock.calls.flatMap(([, ts]) => ts.map((t) => t.id))).toEqual([
			"A1",
		]);
		inputs.mockRestore();
	});

	it("a thread whose tracing fails is left out (the page keeps it where it was asked), the others placed", async () => {
		const code = new ThreadCodeSource(repo.path, async () => true);
		const broken = "e".repeat(40);
		const endpoints = code.endpoints.bind(code);
		vi.spyOn(code, "endpoints").mockImplementation((anchor, b) =>
			anchor.commit === broken
				? Promise.reject(new Error("git broke"))
				: endpoints(anchor, b),
		);
		const got = await placeAgentThreads(
			new ThreadPlacer(repo.path, code),
			target,
			[
				asked("BAD", { path: "a.ts", line: 15, startLine: 15, commit: broken }),
				asked("OK", { path: "a.ts", line: 15, startLine: 15 }),
			],
			base(),
		);
		expect(got.map((p) => p.id)).toEqual(["OK"]);
	});
});

describe("moves (CAR-139)", () => {
	const at = (line: number, path = "a.ts"): ThreadAnchorRef => ({
		path,
		startSide: "RIGHT",
		startLine: line,
		side: "RIGHT",
		line,
	});
	let n = 0;
	const mv = (
		id: string,
		on: { base: string; head: string; patchset?: number },
		anchor: ThreadAnchorRef,
		source: "github" | "agent" = "github",
	): ThreadMove => {
		n += 1;
		return {
			id: `01jmove${String(n).padStart(19, "0")}`,
			ts: 1000 + n,
			thread: { source, id },
			on,
			anchor,
			engine: 1,
		};
	};
	async function placeMoved(
		threads: ReviewThread[],
		moves: ThreadMove[],
	): Promise<Map<string, PlacedThread>> {
		const p = placer();
		const inputs = await p.inputs(target, threads, base());
		const placed = await p.placeMoved(
			target,
			inputs,
			(id) => moves.filter((m) => m.thread.id === id),
			base(),
		);
		return new Map(placed.map((x) => [x.id, x]));
	}
	const t15 = () => thread("a.ts", { line: 15 }, { id: "T15" });

	it("no move: the tracer's own place, no `moved`", async () => {
		const got = await placeMoved([t15()], []);
		expect(got.get("T15")).toEqual({
			id: "T15",
			placement: { kind: "placed", anchor: at(16), changed: false },
		});
	});

	it("rule 1: a move made on the target is placed as chosen, not traced", async () => {
		const m = mv("T15", { base: B2, head: H2, patchset: 2 }, at(3));
		const got = (await placeMoved([t15()], [m])).get("T15");
		expect(got?.placement).toEqual({
			kind: "placed",
			anchor: at(3),
			changed: false,
		});
		expect(got?.moved).toMatchObject({
			id: m.id,
			on: { patchset: 2 },
			here: true,
		});
	});

	it("a move on the target outside its file is skipped: the next one down, else the thread's own trace", async () => {
		const bad = mv("T15", { base: B2, head: H2 }, at(999));
		const got = (await placeMoved([t15()], [bad])).get("T15");
		expect(got).toEqual({
			id: "T15",
			placement: { kind: "placed", anchor: at(16), changed: false },
		});
		const earlier = mv("T15", { base: B1, head: H1, patchset: 1 }, at(2));
		const bad2 = mv("T15", { base: B2, head: H2 }, at(2, "nope.ts"));
		const next = (await placeMoved([t15()], [earlier, bad2])).get("T15");
		// a.ts 2 on H1 is a.ts 4 on H2 (two lines on top).
		expect(next?.placement).toEqual({
			kind: "placed",
			anchor: at(4),
			changed: false,
		});
		expect(next?.moved).toMatchObject({ id: earlier.id, here: false });
	});

	it("rule 2: a GitHub thread with no commit of its own, moved on PS1, is traced from the move, no longer GitHub's line", async () => {
		const untraceable = thread(
			"a.ts",
			{ line: 3, commit: "" },
			{ id: "G", commit: "", currentLine: 3, currentHead: H2 },
		);
		const before = (await placeMoved([untraceable], [])).get("G");
		expect(before?.placement).toMatchObject({ source: "github" });
		const m = mv("G", { base: B1, head: H1, patchset: 1 }, at(15));
		const got = (await placeMoved([untraceable], [m])).get("G");
		expect(got?.placement).toEqual({
			kind: "placed",
			anchor: at(16),
			changed: false,
		});
		expect(got?.moved).toMatchObject({ here: false, on: { patchset: 1 } });
	});

	it("a move followed onto a deleted line is unplaced with its fate and nearest line", async () => {
		// a.ts 10 on H1 was deleted in H2.
		const m = mv("T15", { base: B1, head: H1 }, at(10));
		const got = (await placeMoved([t15()], [m])).get("T15");
		expect(got?.placement).toMatchObject({
			kind: "unplaced",
			fate: "deleted",
			path: "a.ts",
			nearest: { side: "RIGHT", line: 11 },
		});
		expect(got?.moved?.on).toEqual({ head: H1 });
	});

	it("a move whose head is gone (pruned) is rewritten, never the tracer's older guess", async () => {
		const m = mv("T15", { base: B1, head: "f".repeat(40) }, at(15));
		const got = (await placeMoved([t15()], [m])).get("T15");
		expect(got?.placement).toEqual({
			kind: "unplaced",
			fate: "rewritten",
			path: "a.ts",
			nearest: null,
		});
		expect(got?.moved?.id).toBe(m.id);
		const gone = mv(
			"T15",
			{ base: B1, head: "f".repeat(40) },
			at(2, "gone.ts"),
		);
		expect((await placeMoved([t15()], [gone])).get("T15")?.placement).toEqual({
			kind: "outside",
			path: "gone.ts",
			fate: "rewritten",
		});
	});

	it("an agent thread's move places it like a review thread's", async () => {
		const m = mv("A1", { base: B2, head: H2 }, at(7), "agent");
		const got = await placeAgentThreads(
			placer(),
			target,
			[
				{
					id: "A1",
					at: "2026-01-01T00:00:00Z",
					anchor: {
						subject: "line",
						path: "a.ts",
						commit: H1,
						side: "RIGHT",
						line: 15,
						startSide: "RIGHT",
						startLine: 15,
					},
				},
			],
			base(),
			(id) => (id === "A1" ? [m] : undefined),
		);
		expect(got).toEqual([
			{
				id: "A1",
				placement: { kind: "placed", anchor: at(7), changed: false },
				moved: {
					id: m.id,
					on: { head: H2 },
					at: expect.any(String),
					here: true,
					path: "a.ts",
				},
			},
		]);
	});
});

describe("legacyMoves", () => {
	const anchor: ThreadAnchorRef = {
		path: "a.ts",
		startSide: "RIGHT",
		startLine: 2,
		side: "RIGHT",
		line: 2,
	};
	it("reads a human thread-placed on a known patch set as a move of a GitHub thread on its snapshot; an ai one and one on an unknown patch set are dropped", () => {
		const ev = (id: string, by: string, patchset: number) => ({
			id,
			ts: 5,
			by,
			thread: "PRRT_1",
			patchset,
			anchor,
			engine: 1,
		});
		expect(
			legacyMoves({
				patchsets: [{ number: 2, mergeBase: B1, head: H1 }],
				placed: [ev("e1", "human", 2), ev("e2", "ai", 2), ev("e3", "human", 7)],
			}),
		).toEqual([
			{
				id: "e1",
				ts: 5,
				thread: { source: "github", id: "PRRT_1" },
				on: { base: B1, head: H1, patchset: 2 },
				anchor,
				engine: 1,
			},
		]);
	});
});

describe("placeMoved on a cold cache (CAR-139 fix round 1)", () => {
	const at = (line: number, path = "a.ts"): ThreadAnchorRef => ({
		path,
		startSide: "RIGHT",
		startLine: line,
		side: "RIGHT",
		line,
	});
	const mv = (
		n: number,
		id: string,
		on: { base: string; head: string },
		anchor: ThreadAnchorRef,
		ts = n,
	): ThreadMove => ({
		id: `01jcold${String(n).padStart(19, "0")}`,
		ts,
		thread: { source: "github", id },
		on,
		anchor,
		engine: 1,
	});

	it("two threads moved on the target into one file, placed together by a new placer, both stand on their moves", async () => {
		const a = thread("a.ts", { line: 15 }, { id: "CA" });
		const b = thread("a.ts", { line: 5 }, { id: "CB" });
		// Into c.ts: a file the threads' own trace never read (a cold count).
		const moves = [
			mv(1, "CA", { base: B2, head: H2 }, at(3, "c.ts")),
			mv(2, "CB", { base: B2, head: H2 }, at(9, "c.ts")),
		];
		const p = placer();
		const placed = await p.placeMoved(
			target,
			await p.inputs(target, [a, b], base()),
			(id) => moves.filter((m) => m.thread.id === id),
			base(),
		);
		expect(placed.map((x) => [x.id, x.placement, x.moved?.here])).toEqual([
			["CA", { kind: "placed", anchor: at(3, "c.ts"), changed: false }, true],
			["CB", { kind: "placed", anchor: at(9, "c.ts"), changed: false }, true],
		]);
	});

	it("property: random review threads, moves (here, followed, lost, off the file), undos and legacy moves: one placement per thread, each where its effective move says", async () => {
		// a.ts has 21 lines on H2, c.ts 10: a move here past that, or on no
		// file, doesn't fit. c.ts is no thread's own file: its count is cold.
		const LINES_H2 = 21;
		const ON = [
			{ base: B2, head: H2 },
			{ base: B1, head: H1, patchset: 1 },
			{ base: B1, head: "f".repeat(40) },
		];
		await fc.assert(
			fc.asyncProperty(
				fc.uniqueArray(fc.integer({ min: 0, max: 5 }), {
					minLength: 1,
					maxLength: 5,
				}),
				fc.array(
					fc.record({
						n: fc.integer({ min: 0, max: 7 }),
						on: fc.integer({ min: 0, max: 2 }),
						line: fc.integer({ min: 1, max: 25 }),
						file: fc.constantFrom("a.ts", "c.ts", "nope.ts"),
						legacy: fc.boolean(),
					}),
					{ maxLength: 10 },
				),
				fc.array(fc.nat(), { maxLength: 4 }),
				async (ids, ms, undoPicks) => {
					const threads = ids.map((i) =>
						thread("a.ts", { line: 2 + i * 3 }, { id: `PT${i}` }),
					);
					const moves = ms.map((m, k) =>
						mv(
							100 + k,
							`PT${m.n}`,
							// Legacy moves are on a patch set (PS1's snapshot).
							m.legacy
								? (ON[1] as (typeof ON)[1])
								: (ON[m.on] as (typeof ON)[0]),
							at(m.line, m.file),
						),
					);
					const undos = undoPicks.flatMap((k, i) => {
						const m = moves[k % Math.max(1, moves.length)];
						return m
							? [
									{
										id: `01jundo${String(i).padStart(19, "0")}`,
										ts: 900 + i,
										thread: m.thread,
										move: m.id,
									},
								]
							: [];
					});
					const folded = foldMoves(moves, undos);
					const movesOf = (id: string) => folded.get(`github:${id}`);
					const p = placer();
					const inputs = await p.inputs(target, threads, base());
					const placed = await p.placeMoved(target, inputs, movesOf, base());
					// Exactly one placement per thread, in order.
					expect(placed.map((x) => x.id)).toEqual(threads.map((t) => t.id));
					const bare = new Map(
						(
							await placer().placeMoved(target, inputs, () => undefined, base())
						).map((x) => [x.id, x.placement]),
					);
					for (const x of placed) {
						const live = movesOf(x.id) ?? [];
						const fits = (m: ThreadMove) =>
							(m.anchor.path === "a.ts" && m.anchor.line <= LINES_H2) ||
							(m.anchor.path === "c.ts" && m.anchor.line <= 10);
						const isHere = (m: ThreadMove) =>
							m.on.base === B2 && m.on.head === H2;
						const here = [...live].reverse().find((m) => isHere(m) && fits(m));
						const elsewhere = [...live].reverse().find((m) => !isHere(m));
						if (here) {
							expect(x.moved).toMatchObject({ id: here.id, here: true });
							expect(x.placement).toEqual({
								kind: "placed",
								anchor: here.anchor,
								changed: false,
							});
						} else if (elsewhere) {
							expect(x.moved).toMatchObject({ id: elsewhere.id, here: false });
							if (elsewhere.on.head === ON[2]?.head) {
								expect(x.placement).toMatchObject({ fate: "rewritten" });
							}
						} else {
							expect(x.moved).toBeUndefined();
							expect(x.placement).toEqual(bare.get(x.id));
						}
					}
				},
			),
			{ numRuns: 15 },
		);
	});
});

describe("ThreadPlacer.text", () => {
	it("keeps a file's absence, never a read that failed (CAR-320)", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "crb-placer-text-"));
		try {
			// No clone there yet: git fails, it doesn't say "no such file".
			const clone = join(tmp, "clone.git");
			const p = new ThreadPlacer(
				clone,
				new ThreadCodeSource(clone, async () => true),
			);
			expect(await p.text(H1, "a.ts")).toBeNull();
			execFileSync("git", ["clone", "--quiet", "--bare", repo.path, clone], {
				env: testGitEnv(),
			});
			expect((await p.text(H1, "a.ts"))?.length).toBeGreaterThan(0);
			// A file that isn't there is kept as not there.
			expect(await p.text(H1, "nope.ts")).toBeNull();
		} finally {
			await closeCatFiles();
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
