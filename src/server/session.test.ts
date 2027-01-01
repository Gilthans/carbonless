import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	acpLog,
	releaseAcp,
	useFakeAcp,
	writeAcpScenario,
} from "../../test/fake-acp/scenario";
import { writeFileAtomic } from "../../test/fake-gh/atomic.mjs";
import {
	letThrough,
	prView,
	release,
	reviewThread,
	type Scenario,
	threadComment,
	timelineCommit,
	timelineReview,
} from "../../test/fake-gh/scenario";
import { ghCallKinds, ghCallsOf } from "../../test/gh-log";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { quietFor } from "../../test/sleep";
import { spawnsOf } from "../../test/spawn-count";
import { orderedRows } from "../shared/displayOrder";
import { MAX_MOVES_PER_THREAD } from "../shared/rereview/moves";
import type { Snapshot } from "../shared/types";
import { agentsDir } from "./agent/checkout";
import { setServerMcp } from "./agent/host";
import { clonePath } from "./clone";
import { buildSnapshot } from "./diff/snapshot";
import { GhError } from "./errors";
import { ghIdle } from "./gh";
import { inBackgroundNow } from "./git";
import { registerMcp } from "./mcp/routes";
import { parseHead } from "./pinnedHead";
import type { SessionRegistry } from "./registry";
import {
	answerRereview,
	carryingEarlier,
	traceRereview,
} from "./rereview/engine";
import { DeadMoveError, MoveCapError, ThreadPlacer } from "./rereview/threads";
import { newEvent } from "./review/events";
import { RefStore } from "./review/refStore";
import { ReviewService, StaleSnapshotError } from "./review/reviews";
import { refusal, Session, UnknownReadError } from "./session";
import { CODE_GITS, codeGits, ThreadCodeSource } from "./threadCode";

// The engine as is, its answer counted (a batch computes it once).
vi.mock("./rereview/engine", async (original) => {
	const engine = await original<typeof import("./rereview/engine")>();
	return {
		...engine,
		answerRereview: vi.fn(engine.answerRereview),
		carryingEarlier: vi.fn(engine.carryingEarlier),
		traceRereview: vi.fn(engine.traceRereview),
	};
});

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

/** a.txt with lines 10-15 a change, a whitespace-only change, a change (CAR-156). */
function splitA(): string {
	const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
	lines[1] = "line 2 changed";
	lines[25] = "line 26 changed";
	lines[9] = "line ten";
	lines[10] = "line eleven";
	lines[11] = "  line 12";
	lines[12] = "  line 13";
	lines[13] = "line fourteen";
	lines[14] = "line fifteen";
	return `${lines.join("\n")}\n`;
}

/** The session snapshot's split pieces of a.txt. */
const splitPieces = (snap: Snapshot) =>
	snap.files.find((f) => f.path === "a.txt")?.clusters.filter((c) => c.split) ??
	[];

/**
 * Marks a.txt's split hunk reviewed in `s`'s review, as an older crb did:
 * one cluster under the whole hunk's key, on `s`'s snapshot (PS1).
 */
async function markWholeHunk(s: Session): Promise<void> {
	const snap = s.snapshot();
	const [first] = splitPieces(snap);
	await oldClusterState(s.id, snap, "a.txt", first?.split?.key as string);
}

/**
 * A `cluster-state` reviewed on `key` of `snap` (starting PS1 on it when
 * there's no patch set), as a crb before CAR-373 wrote it.
 */
async function oldClusterState(
	id: string,
	snap: Snapshot,
	path: string,
	key: string,
): Promise<void> {
	const store = new RefStore(clonePath("acme", "widget"));
	const reviews = new ReviewService(store);
	if (!(await reviews.getPatchsets(id, "octo-cat")).patchset) {
		await reviews.ensurePatchset(id, "octo-cat", snap, {
			since: null,
			shape: null,
			baseBranch: null,
			interdiff: null,
			carried: [],
		});
	}
	await store.appendEvent(
		`refs/crb/reviews/${id}/reviewers/octo-cat/progress`,
		"crb: old mark",
		newEvent("cluster-state", "octo-cat", {
			patchset: snap.revision,
			cluster: key,
			path,
			state: "reviewed",
		}),
		"octo-cat",
	);
}

/** The split-carried events in `id`'s progress ref. */
const splitCarried = async (id: string) =>
	(
		await new RefStore(clonePath("acme", "widget")).readEvents(
			`refs/crb/reviews/${id}/reviewers/octo-cat/progress`,
		)
	).filter((e) => e.type === "split-carried");

describe("Session", () => {
	let pr: PrFixture;

	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(() => pr.cleanup());

	const firstKey = (s: Session) => {
		const key = s.snapshot().files[0]?.clusters[0]?.key;
		if (!key) throw new Error("no cluster");
		return key;
	};

	it("the review read of a review with no chapters ref says so and runs no extra git process (CAR-537)", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		// Warm: the clone's cat-file and the progress fold are up.
		expect((await s.review()).chapters).toEqual({ rev: "", split: false });
		// Its own: the open's headings run may still be starting its git.
		const { answer, calls } = await spawnsOf(() => s.review());
		expect(answer.chapters).toEqual({ rev: "", split: false });
		expect(calls).toEqual([]);
	});

	it("gives the viewer's GitHub avatar beside their login (CAR-529)", async () => {
		pr.scenario({
			user: { login: "Octo_Cat", avatarUrl: "https://avatars.example/octo" },
		});
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.info().viewer).toBe("octo-cat");
		expect(s.info().viewerAvatarUrl).toBe("https://avatars.example/octo");
	});

	it("opens a PR on merge-base → head with no patch set", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.info()).toEqual({
			pr: {
				owner: "acme",
				repo: "widget",
				number: 12,
				title: "Add widget cache",
				baseBranch: "main",
				headBranch: "feature/cache",
				url: "https://github.com/acme/widget/pull/12",
			},
			ended: null,
			viewer: "octo-cat",
			viewerAvatarUrl: "",
			snapshotHead: pr.head(),
			snapshotBase: pr.mergeBase,
			currentHead: pr.head(),
			headMoved: false,
			patchset: null,
			asOf: null,
			pinnedHead: null,
			patchsets: [],
			// Counted in the background: unknown on the first read.
			snapshotCommits: null,
			lastSeen: null,
			head: {
				oid: pr.head(),
				mergeBase: pr.mergeBase,
				baseBranch: "main",
				commits: 0,
			},
		});
		expect(s.snapshot().base).toBe(pr.mergeBase);
		expect(s.snapshot().files.map((f) => f.path)).toEqual(["a.txt", "new.txt"]);
		const view = await s.review();
		expect(view.progress.clusters).toEqual({
			total: 3,
			reviewed: 0,
			crossedOff: 0,
		});
	});

	it("resolves a bare PR number through the repo in cwd", async () => {
		const s = await Session.open("12", process.cwd());
		expect(s.info().pr.number).toBe(12);
	});

	/**
	 * GitHub reports the PR as `state` (by default merged, at its head, main
	 * moved onto it as a merge would), its base frozen where main stood
	 * (`baseRefOid`) unless `frozen` is false.
	 */
	const land = (
		state: "MERGED" | "CLOSED" = "MERGED",
		{ frozen = true, ...extra }: Record<string, unknown> = {},
	) => {
		const base = pr.mergeBase;
		if (state === "MERGED") pr.moveMain();
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: pr.head(),
						baseRefName: "main",
						state,
						...(frozen ? { baseRefOid: base } : {}),
						...extra,
					}),
				},
			},
		});
	};
	const prPaths = (s: Session) =>
		s
			.snapshot()
			.files.map((f) => f.path)
			.sort();

	it("opens a PR GitHub reports merged, on its changes against GitHub's frozen base, saying who merged it and when (CAR-527)", async () => {
		land("MERGED", {
			mergedAt: "2026-12-01T10:00:00Z",
			mergedBy: { login: "maintainer" },
			closedAt: "2026-12-01T10:00:00Z",
		});
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.snapshot()).toMatchObject({ base: pr.mergeBase, head: pr.head() });
		expect(prPaths(s)).toEqual(["a.txt", "new.txt"]);
		expect(s.info()).toMatchObject({
			patchset: null,
			head: null,
			ended: {
				state: "MERGED",
				at: "2026-12-01T10:00:00Z",
				by: "maintainer",
			},
		});
	});

	it("a merged PR whose base moved on between its last push and the merge (another PR merged first) shows only its own files (CAR-527)", async () => {
		// GitHub's baseRefOid: the base at the PR's last push (its fork point),
		// not the base at the merge.
		const lastPushBase = pr.mergeBase;
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: pr.repo.path,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		// Another PR lands on main, then this one by a merge commit on top.
		writeFileSync(join(pr.repo.path, "other.txt"), "other PR\n");
		git("add", "other.txt");
		git("commit", "--quiet", "-m", "Other PR");
		git("merge", "--quiet", "--no-ff", "-m", "Merge PR 12", pr.head());
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: pr.head(),
						baseRefName: "main",
						baseRefOid: lastPushBase,
						state: "MERGED",
					}),
				},
			},
		});
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.snapshot()).toMatchObject({ base: lastPushBase, head: pr.head() });
		expect(prPaths(s)).toEqual(["a.txt", "new.txt"]);
	});

	it("opens a closed PR, saying when it closed", async () => {
		land("CLOSED", { closedAt: "2026-12-02T10:00:00Z" });
		const s = await Session.open(pr.arg, process.cwd());
		expect(prPaths(s)).toEqual(["a.txt", "new.txt"]);
		expect(s.info().ended).toEqual({
			state: "CLOSED",
			at: "2026-12-02T10:00:00Z",
			by: null,
		});
	});

	it("an open PR has no ended state", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.info().ended).toBeNull();
	});

	it("never words a refusal by the PR's state", () => {
		expect(refusal({ owner: "acme", repo: "widget", number: 12 })).toBe(
			"Could not open the review of PR acme/widget#12",
		);
	});

	it("opens a squash-merged PR, though its head isn't in the base", async () => {
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: pr.head(),
						baseRefName: "main",
						baseRefOid: pr.mergeBase,
						state: "MERGED",
					}),
				},
			},
		});
		const s = await Session.open(pr.arg, process.cwd());
		expect(prPaths(s)).toEqual(["a.txt", "new.txt"]);
	});

	it("without a frozen base from GitHub, a merged PR compares against the base branch's tip", async () => {
		land("MERGED", { frozen: false });
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.snapshot()).toMatchObject({ base: pr.head(), head: pr.head() });
	});

	it("opens an open PR whose head is already in the base, with no changes", async () => {
		pr.moveMain();
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.snapshot()).toMatchObject({ base: pr.head(), head: pr.head() });
		expect(s.snapshot().files).toEqual([]);
	});

	it("a merged PR's review takes marks like an open one's, and reopens on them", async () => {
		land();
		const s = await Session.open(pr.arg, process.cwd());
		const key = firstKey(s);
		await s.setStates(s.snapshot().revision, [{ key, state: "reviewed" }]);
		await s.close();
		const again = await Session.open(pr.arg, process.cwd());
		expect(again.id).toBe(s.id);
		expect(again.info().patchset).toBe(1);
		expect((await again.review()).progress.clusters.reviewed).toBe(1);
	});

	it("converts an open review's old marks after the open, in the background; the view the same (CAR-383)", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const snap = s.snapshot();
		const key = firstKey(s);
		const path =
			snap.files.find((f) => f.clusters.some((c) => c.key === key))?.path ?? "";
		// Closed first: its own conversion (nothing to convert) is done before
		// the old mark is written.
		await s.close();
		await oldClusterState(s.id, snap, path, key);
		const progress = `refs/crb/reviews/${s.id}/reviewers/octo-cat/progress`;
		const store = new RefStore(clonePath("acme", "widget"));
		expect(
			(await store.readEvents(progress)).some(
				(e) => e.type === "cluster-state",
			),
		).toBe(true);
		const again = await Session.open(pr.arg, process.cwd());
		const before = await again.review();
		// close() waits for the conversion under way.
		await again.close();
		const events = await store.readEvents(progress);
		expect(events.some((e) => e.type === "cluster-state")).toBe(false);
		expect(events.some((e) => e.type === "line-marks")).toBe(true);
		const third = await Session.open(pr.arg, process.cwd());
		expect(await third.review()).toEqual(before);
		expect(
			before.files.flatMap((f) => f.clusters).find((c) => c.key === key)?.state,
		).toBe("reviewed");
	});

	it("the open never waits for the conversion of old marks (CAR-383)", async () => {
		let release: () => void = () => {};
		const held = new Promise<boolean>((go) => {
			release = () => go(false);
		});
		let background: boolean | undefined;
		const convert = vi
			.spyOn(ReviewService.prototype, "convertOldMarks")
			.mockImplementation(() => {
				// Started at low git priority (CAR-368).
				background = inBackgroundNow();
				return held;
			});
		try {
			const s = await Session.open(pr.arg, process.cwd());
			expect(convert).toHaveBeenCalledTimes(1);
			expect(background).toBe(true);
			await s.review();
			release();
			await s.close();
		} finally {
			release();
			convert.mockRestore();
		}
	});

	it("opens a started review even once the PR is merged", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const reviewed = pr.head();
		await s.setStates(s.snapshot().revision, [
			{ key: firstKey(s), state: "reviewed" },
		]);
		land();
		const again = await Session.open(pr.arg, process.cwd());
		expect(again.info()).toMatchObject({
			snapshotHead: reviewed,
			currentHead: reviewed,
			headMoved: false,
			patchset: 1,
		});
		expect(again.snapshot().base).toBe(pr.mergeBase);
		expect((await again.review()).progress.clusters.reviewed).toBe(1);
	});

	it("compacts a started review's refs once GitHub says the PR is over, keeping every mark (CAR-13)", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		await s.setStates(s.snapshot().revision, [
			{ key: firstKey(s), state: "reviewed" },
		]);
		await s.setStates(s.snapshot().revision, [
			{ key: firstKey(s), state: "crossed-off" },
		]);
		await s.setStates(s.snapshot().revision, [
			{ key: firstKey(s), state: "reviewed" },
		]);
		const progress = `refs/crb/reviews/${s.id}/reviewers/octo-cat/progress`;
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", clonePath("acme", "widget"), ...args], {
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		const commits = () => Number(git("rev-list", "--count", progress));
		expect(commits()).toBeGreaterThan(1);
		// Still open: nothing is compacted.
		await (await Session.open(pr.arg, process.cwd())).close();
		expect(commits()).toBeGreaterThan(1);
		land("CLOSED");
		const again = await Session.open(pr.arg, process.cwd());
		// The open doesn't wait for it; close does.
		await again.close();
		expect(commits()).toBe(1);
		const after = await Session.open(pr.arg, process.cwd());
		expect((await after.review()).progress.clusters.reviewed).toBe(1);
		// A mark after the merge lands on top; the next open leaves it there
		// (not worth another full copy: RECOMPACT_AFTER).
		await after.setStates(after.snapshot().revision, [
			{ key: firstKey(after), state: "crossed-off" },
		]);
		await after.close();
		await (await Session.open(pr.arg, process.cwd())).close();
		expect(commits()).toBe(2);
	});

	it("keeps an unstarted review's snapshot when the PR is merged at a new head", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const before = s.snapshot();
		const newHead = pr.moveHead({ "later.txt": "later\n" });
		land();
		expect(await s.refresh()).toMatchObject({
			snapshotHead: before.head,
			currentHead: newHead,
			headMoved: true,
			patchset: null,
		});
		expect(s.snapshot()).toBe(before);
	});

	it("reports startup progress: cloning only on the first open", async () => {
		const first: string[] = [];
		await Session.open(pr.arg, process.cwd(), (m) => first.push(m));
		expect(first).toEqual(["cloning acme/widget…", "fetching PR #12…"]);
		const second: string[] = [];
		await Session.open(pr.arg, process.cwd(), (m) => second.push(m));
		expect(second).toEqual(["fetching PR #12…"]);
	});

	it("names a logged out gh", async () => {
		pr.scenario({ loggedOut: true });
		const open = Session.open(pr.arg, process.cwd());
		await expect(open).rejects.toBeInstanceOf(GhError);
		await expect(open).rejects.toThrow("gh is not logged in");
	});

	it("moves an unstarted review to the new head on refresh", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const newHead = pr.moveHead({ "later.txt": "later\n" });
		expect(await s.refresh()).toMatchObject({
			snapshotHead: newHead,
			currentHead: newHead,
			headMoved: false,
			patchset: null,
		});
		expect(s.snapshot().files.map((f) => f.path)).toContain("later.txt");
	});

	it("keeps a started review on its patch set when the PR moves", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const oldHead = pr.head();
		const view = await s.setStates(s.snapshot().revision, [
			{ key: firstKey(s), state: "reviewed" },
		]);
		expect(view.patchset).toBe(1);
		expect(view.progress.clusters.reviewed).toBe(1);

		const newHead = pr.moveHead({ "later.txt": "later\n" });
		expect(await s.checkHead()).toMatchObject({
			snapshotHead: oldHead,
			currentHead: newHead,
			headMoved: true,
		});
		expect(await s.refresh()).toMatchObject({
			snapshotHead: oldHead,
			currentHead: newHead,
			headMoved: true,
			patchset: 1,
		});
		expect((await s.review()).progress.clusters.reviewed).toBe(1);

		// A new session resumes on the patch set, not the PR's new head.
		const again = await Session.open(pr.arg, process.cwd());
		expect(again.info()).toMatchObject({
			snapshotHead: oldHead,
			headMoved: true,
			patchset: 1,
		});
		expect((await again.review()).progress.clusters.reviewed).toBe(1);
	});

	it("rejects a write against a head the session has moved off", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const old = s.snapshot().revision;
		const key = firstKey(s);
		pr.moveHead({ "later.txt": "later\n" });
		await s.refresh();
		await expect(
			s.setStates(old, [{ key, state: "reviewed" }]),
		).rejects.toBeInstanceOf(StaleSnapshotError);
		await expect(s.fileHunks(old, 0)).rejects.toBeInstanceOf(
			StaleSnapshotError,
		);
		await expect(s.context(old, 0, 1, 2)).rejects.toBeInstanceOf(
			StaleSnapshotError,
		);
		expect(s.info().patchset).toBeNull();
	});

	it("editLayout returns the view with FileView.layout and the clusters count (CAR-240)", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const before = await s.review();
		const total = before.progress.clusters.total;
		const file = s.snapshot().files.find((f) => f.path === "a.txt");
		const first = file && orderedRows(file.clusters).rows[0];
		if (!first) throw new Error("no a.txt row");
		const view = await s.editLayout(
			s.snapshot().revision,
			"a.txt",
			{ op: "split", from: first, to: first },
			{ by: "human" },
		);
		expect(view.patchset).toBe(1);
		const layout = view.files.find((f) => f.path === "a.txt")?.layout;
		expect(layout?.cuts.length).toBeGreaterThan(0);
		expect(view.progress.clusters.total).toBe(total + 1);
		expect(view.progress.clusters.reviewed).toBe(0);
		// Kept: the next read shows it too.
		expect((await s.review()).progress.clusters.total).toBe(total + 1);
		expect(s.info().patchset).toBe(1);
	});

	it("rejects a write against a base the session has moved off", async () => {
		const first = pr.head();
		pr.moveHead({ "later.txt": "later\n" });
		const s = await Session.open(pr.arg, process.cwd());
		const old = s.snapshot().revision;
		const key = firstKey(s);
		// main takes the PR's first commit: same head, new merge base.
		pr.moveMain(first);
		await s.refresh();
		expect(s.snapshot()).toMatchObject({ base: first, head: pr.head() });
		await expect(
			s.setStates(old, [{ key, state: "reviewed" }]),
		).rejects.toBeInstanceOf(StaleSnapshotError);
		expect(s.info().patchset).toBeNull();
	});

	it("keeps a refresh's head over a slower check that started before it", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		pr.scenario({
			prs: {
				12: { view: prView({ headRefOid: pr.head(), baseRefName: "main" }) },
			},
			hold: ["prView"],
		});
		const views = () => (pr.ghLog().match(/^pr view /gm) ?? []).length;
		const before = views();
		const check = s.checkHead();
		// The check's gh has read the old head and is now held.
		await vi.waitFor(() => expect(views()).toBe(before + 1), {
			timeout: 10_000,
		});
		const newHead = pr.moveHead({ "later.txt": "later\n" });
		// The refresh's own pr view goes; the check's answers after it.
		letThrough(process.env.CRB_FAKE_GH ?? "", "prView");
		expect((await s.refresh()).currentHead).toBe(newHead);
		release(process.env.CRB_FAKE_GH ?? "", "prView");
		expect((await check).currentHead).toBe(newHead);
		expect(s.info()).toMatchObject({
			currentHead: newHead,
			snapshotHead: newHead,
		});
	});

	it("checks side by side each answer with the head GitHub has now, never one's commit with another's head", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		await s.setStates(s.snapshot().revision, [
			{ key: firstKey(s), state: "reviewed" },
		]);
		const newHead = pr.moveHead({ "later.txt": "later\n" });
		// Each takes the other's answer in while it fetches the push.
		const answers = await Promise.all([1, 2, 3].map(() => s.checkHead()));
		expect(answers.map((a) => [a.currentHead, a.head?.oid])).toEqual(
			answers.map(() => [newHead, newHead]),
		);
	});

	describe("gh calls of an overview read", () => {
		const callsSince = (from: number) => ghCallKinds(pr.ghLog(), from);
		const withThread = (over: Partial<Scenario> = {}) =>
			pr.scenario({
				...over,
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									threadComment({
										login: "rev1",
										text: "Hm",
										commit: pr.head(),
									}),
								]),
							],
						},
					},
				},
			});

		it("is five calls, the first paint one: it waits for neither the threads nor the timeline; a Refresh is six", async () => {
			withThread();
			const s = await Session.open(pr.arg, process.cwd());
			// The first overview also asks the compare (commentLeft, once per snapshot).
			const first = await s.overview();
			await Promise.all([
				s.threads(first.readId, "full"),
				s.timeline(first.readId),
			]);
			await ghIdle();
			const before = ghCallsOf(pr.ghLog()).length;
			// The threads and the timeline wait for the test: the overview comes without them.
			withThread({ hold: ["threads", "timeline"] });
			const o = await s.overview(0);
			expect(callsSince(before)).toContain("overview");
			release(process.env.CRB_FAKE_GH ?? "", "threads");
			release(process.env.CRB_FAKE_GH ?? "", "timeline");
			await Promise.all([s.threads(o.readId, "full"), s.timeline(o.readId)]);
			await ghIdle();
			// The threads' first and last pages: two calls at once.
			expect(callsSince(before)).toEqual([
				"contents",
				"overview",
				"threads",
				"threads",
				"timeline",
			]);
			const beforeRefresh = ghCallsOf(pr.ghLog()).length;
			await s.refresh();
			const r = await s.overview();
			await Promise.all([s.threads(r.readId, "full"), s.timeline(r.readId)]);
			await ghIdle();
			expect(callsSince(beforeRefresh)).toEqual([
				"contents",
				"head",
				"overview",
				"threads",
				"threads",
				"timeline",
			]);
		});

		it("keeps a bot's PR a bot's: GraphQL's Bot author reads as gh's app/<name>, and never waits on a thread", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							author: { login: "app/dependabot" },
						}),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									threadComment({
										login: "rev1",
										text: "Hm",
										commit: pr.head(),
									}),
								]),
							],
						},
					},
				},
			});
			const s = await Session.open(pr.arg, process.cwd());
			const o = await s.overview();
			// The fake answers GraphQL's shape: `dependabot`, a Bot.
			expect(
				ghCallsOf(pr.ghLog()).some((c) => c.includes("query PrOverview(")),
			).toBe(true);
			expect(o.author).toBe("app/dependabot");
			const { threads } = await s.threads(o.readId, "summary");
			// rev1 spoke last; a human author would be waited on, a bot never.
			expect(threads[0]?.attention).toEqual([]);
		});

		it("lists requested users and teams, never a bot's request, as gh pr view does", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							reviewRequests: [
								{ __typename: "User", login: "rev2" },
								{ __typename: "Bot", login: "copilot-pull-request-reviewer" },
								{ __typename: "Team", name: "Core Team", slug: "core-team" },
							],
						}),
					},
				},
			});
			const s = await Session.open(pr.arg, process.cwd());
			expect((await s.overview()).requestedReviewers).toEqual([
				{ name: "rev2", team: false },
				{ name: "Core Team", team: true },
			]);
		});

		it("reads up to 199 reviews and comments in its one query, joined by id; past that, on from the first page's cursor", async () => {
			const review = (i: number) => ({
				author: { login: `rev${i}`, __typename: "User" },
				state: "COMMENTED",
				submittedAt: `2026-01-03T10:0${i}:00Z`,
				commit: { oid: pr.head() },
			});
			const comment = (i: number) => ({
				author: { login: `c${i}`, __typename: "User" },
				createdAt: `2026-01-03T10:0${i}:00Z`,
			});
			const scenario = (reviews: number, comments: number) =>
				pr.scenario({
					// Pages of 2: 3 nodes are the first and last pages joined.
					pageSize: 2,
					prs: {
						12: {
							view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
							graphql: {
								reviews: Array.from({ length: reviews }, (_, i) => review(i)),
								comments: Array.from({ length: comments }, (_, i) =>
									comment(i),
								),
							},
						},
					},
				});
			const pages = (from: number) =>
				ghCallsOf(pr.ghLog())
					.slice(from)
					.filter((c) => /(reviews|comments)\(first: 100, after/.test(c));
			const s = await Session.open(pr.arg, process.cwd());
			await ghIdle();
			scenario(3, 3);
			let before = ghCallsOf(pr.ghLog()).length;
			let o = await s.overview(0);
			expect(o.reviews).toHaveLength(3);
			expect(o.commenters).toHaveLength(3);
			expect(pages(before)).toEqual([]);
			// Five: the ends don't meet, the pages after the first follow.
			scenario(5, 5);
			before = ghCallsOf(pr.ghLog()).length;
			o = await s.overview(0);
			expect(o.reviews).toHaveLength(5);
			expect(o.commenters).toHaveLength(5);
			expect(pages(before)).toHaveLength(4);
		});
	});

	describe("overview", () => {
		/** gh calls reading the overview (its one query). */
		const reads = () => (pr.ghLog().match(/query PrOverview\(/g) ?? []).length;
		const titled = (title: string) =>
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							title,
						}),
					},
				},
			});

		it("keeps the last read: served again without gh, or read anew past maxAge", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const [a, b] = await Promise.all([s.overview(), s.overview()]);
			expect(a).toEqual(b);
			expect(reads()).toBe(1);
			expect(Date.parse(a.fetchedAt)).not.toBeNaN();
			titled("Renamed on GitHub");
			const kept = await s.overview();
			expect(kept).toEqual(a);
			expect(reads()).toBe(1);
			// Young enough: still the kept one.
			expect(await s.overview(60_000)).toEqual(a);
			const fresh = await s.overview(0);
			expect(reads()).toBe(2);
			expect(fresh.title).toBe("Renamed on GitHub");
			expect(Date.parse(fresh.fetchedAt)).toBeGreaterThanOrEqual(
				Date.parse(a.fetchedAt),
			);
			// The fresh read is the one kept now.
			expect(await s.overview()).toEqual(fresh);
		});

		it("reads again on Refresh, and doesn't keep a failed read", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			await s.overview();
			titled("After refresh");
			await s.refresh();
			const after = await s.overview();
			expect(after.title).toBe("After refresh");
			pr.scenario({ loggedOut: true });
			await expect(s.overview(0)).rejects.toThrow(GhError);
			// The failure isn't kept: the last good read is served.
			expect(await s.overview()).toEqual(after);
			titled("Back");
			expect((await s.overview(0)).title).toBe("Back");
		});

		describe("the triage's source links (CAR-604)", () => {
			const link = { link: "https://example.com/a" } as const;
			const key = JSON.stringify(link);

			it("with no read yet: pending, and a read is started that a later ask finds, without GET /triage ever waiting", async () => {
				const s = await Session.open(pr.arg, process.cwd());
				const before = reads();
				expect(await s.triageLinks([link])).toEqual({
					[key]: { state: "pending" },
				});
				await vi.waitFor(async () =>
					expect(await s.triageLinks([link])).toEqual({
						[key]: { state: "found" },
					}),
				);
				// One read for all the asks (the open's own early one may serve it).
				expect(reads()).toBeLessThanOrEqual(before + 1);
			});

			const withThread = (over: Partial<Scenario> = {}) =>
				pr.scenario({
					...over,
					prs: {
						12: {
							view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
							graphql: {
								reviewThreads: [
									reviewThread({ path: "a.txt", line: 2 }, [
										threadComment({
											login: "rev1",
											text: "Hm",
											commit: pr.head(),
										}),
									]),
								],
							},
						},
					},
				});
			const gate = () => process.env.CRB_FAKE_GH ?? "";

			it("after a Refresh a found comment stays found from the last finished read while the newest one's threads are out: stale, asked again, fresh once they are in", async () => {
				withThread();
				const s = await Session.open(pr.arg, process.cwd());
				const first = await s.overview();
				const [threads] = await Promise.all([
					s.threads(first.readId, "summary"),
					s.timeline(first.readId),
				]);
				const id = threads.threads[0]?.id ?? "";
				const comment = { comment: id } as const;
				const k = JSON.stringify(comment);
				await vi.waitFor(async () =>
					expect((await s.triageLinks([comment]))[k]).toEqual({
						state: "found",
						thread: id,
					}),
				);
				withThread({ hold: ["threads", "timeline"] });
				await s.refresh();
				expect((await s.triageLinks([comment]))[k]).toEqual({
					state: "found",
					thread: id,
					stale: true,
				});
				release(gate(), "threads");
				release(gate(), "timeline");
				await vi.waitFor(async () =>
					expect((await s.triageLinks([comment]))[k]).toEqual({
						state: "found",
						thread: id,
					}),
				);
			});

			it("a part that failed in the newest read says failed, whatever an older read held", async () => {
				withThread();
				const s = await Session.open(pr.arg, process.cwd());
				const first = await s.overview();
				await Promise.all([
					s.threads(first.readId, "summary"),
					s.timeline(first.readId),
				]);
				const unknown = { comment: "IC_unknown" } as const;
				const k = JSON.stringify(unknown);
				await vi.waitFor(async () =>
					expect((await s.triageLinks([unknown]))[k]).toEqual({
						state: "missing",
					}),
				);
				withThread({ failGraphql: "timelineItems" });
				await s.refresh();
				await vi.waitFor(async () =>
					expect((await s.triageLinks([unknown]))[k]).toMatchObject({
						state: "failed",
					}),
				);
			});

			it("a first read that failed answers failed with its reason, once, and the ask ends; a later read that succeeds recovers it", async () => {
				const s = await Session.open(pr.arg, process.cwd());
				pr.scenario({ loggedOut: true });
				await expect(s.overview(0)).rejects.toThrow(GhError);
				const failed = await s.triageLinks([link]);
				expect(failed[key]).toMatchObject({ state: "failed" });
				expect(JSON.stringify(failed[key])).toContain("not logged in");
				// Asked again, it doesn't start a read of its own: nothing is pending.
				const before = reads();
				expect(await s.triageLinks([link])).toEqual(failed);
				expect(reads()).toBe(before);
				titled("Back");
				await s.overview(0);
				expect(await s.triageLinks([link])).toEqual({
					[key]: { state: "found" },
				});
			});
		});

		it("builds thread code, checks and fallbacks included, at most eight at a time, and at most CODE_GITS gits", async () => {
			const head = pr.head();
			pr.scenario({
				threadContentDelayMs: 100,
				prs: {
					12: {
						view: prView({ headRefOid: head, baseRefName: "main" }),
						graphql: {
							reviewThreads: Array.from({ length: 20 }, (_, i) =>
								reviewThread(
									{ path: i % 2 ? "a.txt" : `gone${i}.txt`, line: 2 },
									[
										threadComment({
											login: "rev1",
											text: `On ${i}`,
											commit: head,
											createdAt: `2099-01-01T00:00:${String(i).padStart(2, "0")}Z`,
											// Odd: checked against it; even: the fallback.
											diffHunk:
												"@@ -1,2 +1,2 @@\n line 1\n-line 2\n+line 2 changed",
										}),
									],
								),
							),
						},
					},
				},
			});
			let running = 0;
			let most = 0;
			const counted = <A extends unknown[], R>(
				fn: (this: ThreadCodeSource, ...args: A) => Promise<R>,
			) =>
				async function (this: ThreadCodeSource, ...args: A): Promise<R> {
					running++;
					most = Math.max(most, running);
					try {
						return await fn.apply(this, args);
					} finally {
						running--;
					}
				};
			// The builds all start at once (their reads batch: CAR-320); the
			// checks and fallbacks a few at a time, and the source's gits too.
			const proto = ThreadCodeSource.prototype;
			const { code } = proto;
			const spies = [vi.spyOn(proto, "code").mockImplementation(counted(code))];
			codeGits.most = 0;
			try {
				const s = await Session.open(pr.arg, process.cwd());
				const { threads } = await s.threads(
					(await s.overview()).readId,
					"full",
				);
				expect(threads.filter((t) => t.code?.source === "clone")).toHaveLength(
					10,
				);
				expect(threads.filter((t) => t.code?.source === "github")).toHaveLength(
					10,
				);
				expect(most).toBeGreaterThan(1);
				expect(most).toBeLessThanOrEqual(8);
				expect(codeGits.most).toBeGreaterThan(0);
				expect(codeGits.most).toBeLessThanOrEqual(CODE_GITS);
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		});

		it("reads the threads apart, in stages: every summary, then the listed-first text, then the rest", async () => {
			const head = pr.head();
			// Twelve human threads, the later the more recent.
			const at = (i: number) =>
				`2026-01-0${1 + Math.floor(i / 10)}T0${i % 10}:00:00Z`;
			pr.scenario({
				// The text waits for the test: the summary must come without it.
				hold: ["threadContent"],
				prs: {
					12: {
						view: prView({ headRefOid: head, baseRefName: "main" }),
						graphql: {
							reviewThreads: Array.from({ length: 12 }, (_, i) =>
								reviewThread({ path: `f${i}.txt`, line: 1 }, [
									threadComment({
										login: "rev1",
										text: `On ${i}`,
										commit: head,
										createdAt: at(i),
										diffHunk: "@@ -1 +1 @@\n+x",
									}),
								]),
							),
						},
					},
				},
			});
			const s = await Session.open(pr.arg, process.cwd());
			const { readId } = await s.overview();
			const summary = await s.threads(readId, "summary");
			expect(summary.threads).toHaveLength(12);
			expect(summary.complete).toBe(false);
			// Most recent first; counts and headers there, text on its way.
			expect(summary.threads[0]?.path).toBe("f11.txt");
			expect(summary.threads.some((t) => t.loaded)).toBe(false);
			expect(summary.threads[0]?.code?.anchor.line).toBe(1);
			release(process.env.CRB_FAKE_GH ?? "", "threadContent");
			const first = await s.threads(readId, "first");
			const loaded = first.threads.filter((t) => t.loaded).map((t) => t.path);
			expect(loaded).toEqual(
				expect.arrayContaining(
					Array.from({ length: 10 }, (_, i) => `f${11 - i}.txt`),
				),
			);
			const full = await s.threads(readId, "full");
			expect(full.complete).toBe(true);
			expect(full.threads.every((t) => t.loaded)).toBe(true);
			expect(full.threads.every((t) => t.code?.source !== "pending")).toBe(
				true,
			);
			expect(full.threads[0]?.html).toContain("On 11");
			// The listed-first ten were asked for on their own, ahead.
			const batches = pr
				.ghLog()
				.split("\n")
				.filter((l) => l.includes("nodes(ids:"))
				.map((l) => (l.match(/"T12-\d+"/g) ?? []).length)
				.sort((a, b) => a - b);
			expect(batches).toEqual([2, 10]);
		});

		it("says which threads' text will never come: deleted since the list was read, or with no id", async () => {
			const head = pr.head();
			const thread = (path: string, at: string) =>
				reviewThread({ path, line: 1 }, [
					threadComment({
						login: "rev1",
						text: path,
						commit: head,
						createdAt: at,
					}),
				]);
			pr.scenario({
				// The second thread is deleted between the summary and its text.
				deletedThreads: ["T12-1"],
				prs: {
					12: {
						view: prView({ headRefOid: head, baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								thread("kept.txt", "2026-01-01T03:00:00Z"),
								thread("deleted.txt", "2026-01-01T02:00:00Z"),
								// GitHub gave no usable id.
								{ ...thread("no-id.txt", "2026-01-01T01:00:00Z"), id: "" },
							],
						},
					},
				},
			});
			const s = await Session.open(pr.arg, process.cwd());
			const { readId } = await s.overview();
			const full = await s.threads(readId, "full");
			expect(full.complete).toBe(true);
			expect(
				full.threads.map((t) => [t.path, t.loaded, t.unavailable, t.excerpt]),
			).toEqual([
				["kept.txt", true, undefined, "kept.txt"],
				["deleted.txt", true, "deleted", ""],
				["no-id.txt", true, "unreadable", ""],
			]);
			// Each stage gets there, none fails on the deleted thread.
			expect((await s.threads(readId, "first")).threads[1]?.unavailable).toBe(
				"deleted",
			);
		});

		it("stops its background reads on close: no gh or git starts after", async () => {
			// The summary is held until the test lets it go: a close that
			// waited for it would never finish.
			pr.scenario({
				hold: ["threads"],
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [reviewThread({ path: "a.txt" })] },
					},
				},
			});
			const s = await Session.open(pr.arg, process.cwd());
			const { readId } = await s.overview();
			await s.close();
			release(process.env.CRB_FAKE_GH ?? "", "threads");
			await expect(s.threads(readId, "full")).rejects.toThrow();
			const calls = pr.ghLog();
			await quietFor(200, "a gh call after close");
			expect(pr.ghLog()).toBe(calls);
			await expect(s.overview(0)).rejects.toThrow(/closed/);
		});

		it("stops on close the reads it no longer keeps: a failed overview's, and those pushed out", async () => {
			const slowThreads = (over: Record<string, unknown> = {}) =>
				pr.scenario({
					hold: ["threads"],
					...over,
					prs: {
						12: {
							view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
							graphql: { reviewThreads: [reviewThread({ path: "a.txt" })] },
						},
					},
				});
			const s = await Session.open(pr.arg, process.cwd());
			// Its overview fails (no description) while its threads go on.
			slowThreads({ failGraphql: "query PrOverview(" });
			await expect(s.overview(0)).rejects.toThrow();
			// More reads than are kept: the oldest is pushed out, still running.
			slowThreads();
			for (let i = 0; i < 4; i++) await s.overview(0);
			// Closes while every summary is still held (not waiting for them).
			await s.close();
			// Then they may answer: no content or other gh call follows, from
			// any of them.
			const calls = pr.ghLog();
			release(process.env.CRB_FAKE_GH ?? "", "threads");
			await quietFor(300, "a gh call from a read pushed out or closed");
			expect(pr.ghLog()).toBe(calls);
		});

		it("stops a Refresh under way on close, not waiting for its gh", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const views = () => pr.ghLog().match(/^pr view/gm)?.length ?? 0;
			const before = views();
			// GitHub answers the Refresh's pr view only once the test lets it.
			pr.scenario({ hold: ["prView"] });
			const refreshing = s.refresh();
			refreshing.catch(() => {});
			await vi.waitFor(() => expect(views()).toBeGreaterThan(before), {
				timeout: 10_000,
			});
			await s.close();
			await expect(refreshing).rejects.toThrow();
			release(process.env.CRB_FAKE_GH ?? "", "prView");
		});

		it("builds thread code from the clone, with rows after the range", async () => {
			const head = pr.head();
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: head, baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2, diffSide: "RIGHT" }, [
									threadComment({
										login: "rev1",
										text: "Why?",
										commit: head,
										// After the commits: the base then is the base now.
										createdAt: "2099-01-01T00:00:00Z",
										diffHunk:
											"@@ -1,2 +1,2 @@\n line 1\n-line 2\n+line 2 changed",
									}),
								]),
							],
						},
					},
				},
			});
			const s = await Session.open(pr.arg, process.cwd());
			const { threads } = await s.threads((await s.overview()).readId, "full");
			const code = threads[0]?.code;
			expect(code?.source).toBe("clone");
			expect(code?.rows.map((r) => `${r.marked ? ">" : " "}${r.text}`)).toEqual(
				[
					" line 1",
					" line 2",
					">line 2 changed",
					" line 3",
					" line 4",
					" line 5",
				],
			);
			// Checked against GitHub's hunk, read with the comment's text.
			expect(code?.snapshot).toEqual({ same: true });
		});
	});

	it("reads the timeline with the overview, its review comments tied to their threads", async () => {
		const head = pr.head();
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: head, baseRefName: "main" }),
					graphql: {
						reviewThreads: [
							reviewThread({ path: "a.txt", line: 1, isResolved: true }, [
								threadComment({ login: "rev", text: "Why?" }),
							]),
						],
						timelineItems: [
							timelineCommit({
								login: "ann",
								at: "2026-01-02T00:00:00Z",
								oid: head,
							}),
							timelineReview({
								login: "rev",
								at: "2026-01-03T09:00:00Z",
								comments: [
									{
										// The fake gh's id for thread 0's opening comment.
										id: "C12-0",
										path: "a.txt",
										line: 1,
										at: "2026-01-03T09:00:00Z",
										text: "Why?",
									},
								],
							}),
						],
					},
				},
			},
		});
		const s = await Session.open(pr.arg, process.cwd());
		const { readId } = await s.overview();
		const timeline = await s.timeline(readId);
		expect(timeline.gaps).toEqual([]);
		expect(timeline.events.map((e) => e.kind)).toEqual(["commits", "review"]);
		const review = timeline.events[1];
		expect(review?.kind === "review" && review.items[0]).toMatchObject({
			kind: "comment",
			path: "a.txt",
			threadId: "T12-0",
		});
		expect(() => s.timeline("gone")).toThrow(UnknownReadError);
	});

	it("shows a timeline that fails to read as its own error, the overview unaffected", async () => {
		pr.scenario({
			failGraphql: "timelineItems",
			prs: {
				12: { view: prView({ headRefOid: pr.head(), baseRefName: "main" }) },
			},
		});
		const s = await Session.open(pr.arg, process.cwd());
		const overview = await s.overview();
		expect(overview.title).toBeTruthy();
		await expect(s.timeline(overview.readId)).rejects.toThrow(GhError);
	});

	it("serves hunks and context of a file", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const rev = s.snapshot().revision;
		const hunks = await s.fileHunks(rev, 0);
		expect(hunks.newLineCount).toBe(30);
		expect(hunks.hunks).toHaveLength(2);
		const lines = await s.context(rev, 0, 10, 12);
		expect(lines.map((l) => l.text)).toEqual(["line 10", "line 11", "line 12"]);
	});

	describe("pinned on a head (--head)", () => {
		const user = (login: string) => ({ login, __typename: "User" });
		/** Octo_Cat reviewed `then` (and has a pending review on `now`). */
		const scenarioReviewed = (
			then: string,
			now: string,
			state = "OPEN",
			/** Later reviews, and other scenario fields. */
			later: {
				reviews?: unknown[];
				reviewComments?: Record<string, unknown[]>;
			} = {},
		) =>
			pr.scenario({
				reviewComments: later.reviewComments,
				prs: {
					12: {
						view: prView({ headRefOid: now, baseRefName: "main", state }),
						graphql: {
							commits: [
								{
									commit: { oid: then, committedDate: "2026-01-02T00:00:00Z" },
								},
								{ commit: { oid: now, committedDate: "2026-01-04T00:00:00Z" } },
							],
							reviews: [
								{
									author: user("Octo_Cat"),
									state: "CHANGES_REQUESTED",
									submittedAt: "2026-01-03T00:00:00Z",
									commit: { oid: then },
								},
								{
									author: user("rev1"),
									state: "APPROVED",
									submittedAt: "2026-01-05T00:00:00Z",
									commit: { oid: now },
								},
								{
									author: user("Octo_Cat"),
									state: "PENDING",
									submittedAt: null,
									commit: { oid: now },
								},
								...(later.reviews ?? []),
							],
							reviewThreads: [],
							comments: [],
						},
					},
				},
			});
		const openPinned = (head: string, viewer?: string) =>
			Session.open(pr.arg, process.cwd(), () => {}, {
				head: parseHead(head),
				...(viewer ? { viewer } : {}),
			});

		it("opens on the viewer's last submitted review's commit, against the current base, and says newer commits exist", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioReviewed(then, now);
			const s = await openPinned("reviewed");
			expect(s.info()).toMatchObject({
				snapshotHead: then,
				currentHead: now,
				headMoved: true,
				patchset: null,
				pinnedHead: then,
				asOf: null,
			});
			expect(s.snapshot().base).toBe(pr.mergeBase);
			expect(s.snapshot().files.map((f) => f.path)).toEqual([
				"a.txt",
				"new.txt",
			]);
			// Everything else is live: today's reviews, not those of then.
			const o = await s.overview();
			expect(o.asOf).toBeUndefined();
			expect(o.reviews.map((r) => r.author)).toContain("rev1");
		});

		it("takes --viewer's reviews", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioReviewed(then, now);
			const s = await openPinned("reviewed", "rev1");
			expect(s.info()).toMatchObject({
				snapshotHead: now,
				headMoved: false,
				pinnedHead: now,
			});
		});

		it("takes a full or abbreviated sha of the PR's commits", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioReviewed(then, now);
			expect((await openPinned(then.slice(0, 7))).info().snapshotHead).toBe(
				then,
			);
			expect((await openPinned(now)).info()).toMatchObject({
				snapshotHead: now,
				pinnedHead: now,
				headMoved: false,
			});
		});

		it("fails clearly: no submitted review, a commit not of the PR, with --as-of", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioReviewed(then, now);
			await expect(openPinned("reviewed", "nobody")).rejects.toThrow(
				"nobody has no submitted review on acme/widget#12",
			);
			await expect(openPinned("1234567")).rejects.toThrow(
				"1234567 is not a commit of acme/widget#12",
			);
			await expect(
				Session.open(pr.arg, process.cwd(), () => {}, {
					head: parseHead("reviewed"),
					asOf: "2026-01-03T00:00:00Z",
				}),
			).rejects.toThrow("--head can't be combined with --as-of");
		});

		it("never writes a split carry; its old marks read on the pieces (CAR-156, CAR-373)", async () => {
			const then = pr.moveHead({ "a.txt": splitA() });
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioReviewed(then, now);
			const s = await openPinned("reviewed");
			await markWholeHunk(s);
			const again = await openPinned("reviewed");
			const view = await again.review();
			expect(
				view.files
					.find((f) => f.path === "a.txt")
					?.clusters.filter((c) => c.split)
					.map((c) => c.state),
			).toEqual(["reviewed", "reviewed", "reviewed"]);
			expect(await splitCarried(s.id)).toEqual([]);
		});

		it("never moves off the pinned commit on refresh or a head check", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioReviewed(then, now);
			const s = await openPinned("reviewed");
			const newer = pr.moveHead({ "newer.txt": "newer\n" });
			scenarioReviewed(then, newer);
			expect(await s.checkHead()).toMatchObject({
				snapshotHead: then,
				currentHead: newer,
				headMoved: true,
			});
			expect(await s.refresh()).toMatchObject({
				snapshotHead: then,
				currentHead: newer,
				headMoved: true,
				pinnedHead: then,
			});
			expect(s.snapshot().files.map((f) => f.path)).toEqual([
				"a.txt",
				"new.txt",
			]);
		});

		it("follows the base branch on refresh: its own changes stay out, the merge base follows", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioReviewed(then, now);
			const s = await openPinned("reviewed");
			// main moves on with a change of its own.
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: pr.repo.path,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			writeFileSync(join(pr.repo.path, "base-only.txt"), "base\n");
			git("add", "base-only.txt");
			git("commit", "--quiet", "-m", "base moves on");
			const main = git("rev-parse", "HEAD");
			expect(await s.refresh()).toMatchObject({
				snapshotHead: then,
				pinnedHead: then,
			});
			expect(s.snapshot().files.map((f) => f.path)).toEqual([
				"a.txt",
				"new.txt",
			]);
			expect(s.snapshot().base).toBe(git("merge-base", main, then));
			expect(s.snapshot().base).toBe(pr.mergeBase);
			// Base landing the PR's reviewed commit: nothing of it is left to show.
			git("merge", "--quiet", "--no-ff", "-m", "land part", then);
			await s.refresh();
			expect(s.snapshot().base).toBe(then);
			expect(s.snapshot().files).toEqual([]);
		});

		it("doesn't count a later review that only replied to threads, all its pages read; one starting a thread counts", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			/** Octo_Cat's later COMMENTED review on `now`: no body, 2 pages of comments. */
			const replies = (secondIsReply: boolean) =>
				scenarioReviewed(then, now, "OPEN", {
					reviews: [
						{
							id: "R1",
							author: user("Octo_Cat"),
							state: "COMMENTED",
							submittedAt: "2026-01-06T00:00:00Z",
							body: "",
							commit: { oid: now },
							comments: {
								pageInfo: { hasNextPage: true, endCursor: "cursor:1" },
								nodes: [{ replyTo: { id: "C1" } }],
							},
						},
					],
					reviewComments: {
						R1: [
							{ replyTo: { id: "C1" } },
							{ replyTo: secondIsReply ? { id: "C2" } : null },
						],
					},
				});
			replies(true);
			expect((await openPinned("reviewed")).info().snapshotHead).toBe(then);
			replies(false);
			expect((await openPinned("reviewed")).info().snapshotHead).toBe(now);
			// The rest unreadable: no guess.
			pr.scenario({
				...JSON.parse(readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8")),
				reviewComments: {},
			});
			await expect(openPinned("reviewed")).rejects.toThrow(
				/Could not tell whether octo-cat's review of .* only replies to threads/,
			);
		});

		it("keeps its progress in a review of its own; the PR's own review is untouched", async () => {
			const normal = await Session.open(pr.arg, process.cwd());
			await normal.setStates(normal.snapshot().revision, [
				{ key: firstKey(normal), state: "reviewed" },
			]);
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioReviewed(then, now);
			// The same commit as the PR's patch set, still a review of its own.
			const s = await openPinned("reviewed");
			const view = await s.review();
			expect(view.patchset).toBeNull();
			expect(view.progress.clusters.reviewed).toBe(0);
			await s.setStates(s.snapshot().revision, [
				{ key: firstKey(s), state: "crossed-off" },
			]);
			const again = await Session.open(pr.arg, process.cwd());
			expect(again.info()).toMatchObject({ pinnedHead: null, patchset: 1 });
			expect((await again.review()).progress.clusters).toMatchObject({
				reviewed: 1,
				crossedOff: 0,
			});
			const pinnedAgain = await openPinned("reviewed");
			expect((await pinnedAgain.review()).progress.clusters).toMatchObject({
				reviewed: 0,
				crossedOff: 1,
			});
		});

		it("opens an unstarted pinned review of a merged PR (CAR-527)", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			pr.moveMain(now);
			scenarioReviewed(then, now, "MERGED");
			const s = await openPinned("reviewed");
			expect(s.info()).toMatchObject({
				pinnedHead: then,
				patchset: null,
				ended: { state: "MERGED" },
			});
		});
	});

	describe("as of a cutoff", () => {
		const CUTOFF = "2098-01-01T00:00:00Z";
		const user = (login: string) => ({ login, __typename: "User" });
		/** The PR moved on after the cutoff: `then` was its head, `now` is. */
		const scenarioAsOf = (then: string, now: string, threads: unknown[] = []) =>
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: now,
							baseRefName: "main",
							state: "MERGED",
						}),
						graphql: {
							commits: [
								{
									commit: { oid: then, committedDate: "2026-01-02T00:00:00Z" },
								},
								{ commit: { oid: now, committedDate: "2099-01-01T00:00:00Z" } },
							],
							reviews: [
								{
									author: user("Octo_Cat"),
									state: "APPROVED",
									submittedAt: "2026-01-03T00:00:00Z",
									commit: { oid: then },
								},
								{
									author: user("rev9"),
									state: "COMMENTED",
									submittedAt: "2099-01-02T00:00:00Z",
									commit: { oid: now },
								},
							],
							reviewThreads: threads as never,
							comments: [],
						},
					},
				},
				commits: {
					[then]: {
						contexts: [
							{
								__typename: "StatusContext",
								context: "ci",
								state: "SUCCESS",
								createdAt: "2026-01-02T01:00:00Z",
							},
						],
					},
				},
			});

		it("opens on the head of then, never reports it moved, and refreshes in place", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioAsOf(then, now);
			const s = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: CUTOFF,
			});
			expect(s.info()).toMatchObject({
				snapshotHead: then,
				currentHead: then,
				headMoved: false,
				asOf: CUTOFF,
			});
			expect(s.snapshot().files.map((f) => f.path)).not.toContain("later.txt");
			// Neither asks GitHub for the head (Refresh only reads the overview again).
			const metas = () =>
				(pr.ghLog().match(/^pr view .*headRefOid/gm) ?? []).length;
			const calls = metas();
			expect(await s.checkHead()).toMatchObject({ headMoved: false });
			expect(await s.refresh()).toMatchObject({ snapshotHead: then });
			expect(metas()).toBe(calls);
			const o = await s.overview();
			expect(o.asOf).toBe(CUTOFF);
			// The past can't be answered: no writes to GitHub.
			expect(o.writes).toBe("as-of");
			expect(s.writes()).toBe("as-of");
			expect(o.state).toBe("OPEN");
			expect(o.reviews.map((r) => r.author)).toEqual(["Octo_Cat"]);
			expect(o.checks).toEqual([{ name: "ci", status: "passing" }]);
			// Nothing moves as of a cutoff: the read is kept, gh isn't asked again.
			// The read's threads and timeline go on after its overview is in (on a
			// loaded machine their gh calls may log later): once they are in too,
			// any call is a new read's.
			await Promise.all([s.threads(o.readId, "full"), s.timeline(o.readId)]);
			const ghCalls = pr.ghLog().length;
			expect(await s.overview()).toEqual(o);
			expect(pr.ghLog().length).toBe(ghCalls);
		});

		it("never writes a split carry; its old marks read on the pieces (CAR-156, CAR-373)", async () => {
			const then = pr.moveHead({ "a.txt": splitA() });
			scenarioAsOf(then, pr.moveHead({ "later.txt": "later\n" }));
			const open = () =>
				Session.open(pr.arg, process.cwd(), () => {}, { asOf: CUTOFF });
			const s = await open();
			await markWholeHunk(s);
			const again = await open();
			const view = await again.review();
			expect(
				view.files
					.find((f) => f.path === "a.txt")
					?.clusters.filter((c) => c.split)
					.map((c) => c.state),
			).toEqual(["reviewed", "reviewed", "reviewed"]);
			expect(await splitCarried(s.id)).toEqual([]);
		});

		it("moves a review thread with no agent host (CAR-139): the reviewer's private ref, never GitHub", async () => {
			const then = pr.head();
			scenarioAsOf(then, pr.moveHead({ "later.txt": "later\n" }), [
				reviewThread({ path: "a.txt", line: 2, subjectType: "LINE" }, [
					threadComment({
						login: "rev",
						text: "Why?",
						commit: then,
						diffHunk: "",
					}),
				]),
			]);
			const s = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: CUTOFF,
			});
			expect(s.agent).toBeNull();
			const o = await s.overview();
			const { threads } = await s.threads(o.readId, "summary");
			const id = threads[0]?.id ?? "";
			await ghIdle();
			const calls = pr.ghLog().length;
			const anchor = {
				path: "a.txt",
				startSide: "RIGHT" as const,
				startLine: 5,
				side: "RIGHT" as const,
				line: 5,
			};
			const moved = await s.moveThread({
				thread: { source: "github", id },
				to: { head: then },
				anchor,
			});
			expect(moved.moved).toMatchObject({ on: { head: then }, here: true });
			for (;;) {
				const answer = await s.placements({ head: then }, o.readId);
				if (!("pending" in answer)) {
					expect(answer.threads.find((t) => t.id === id)).toMatchObject({
						placement: { kind: "placed", anchor },
						moved: { id: moved.move },
					});
					break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(pr.ghLog().length).toBe(calls);
		});

		describe("another server's move or undo between the check and the write (CAR-245)", () => {
			const anchor = (line: number) => ({
				path: "a.txt",
				startSide: "RIGHT" as const,
				startLine: line,
				side: "RIGHT" as const,
				line,
			});
			/** This server's session and another's on the same cache, and the GitHub thread both move. */
			async function twoServers() {
				const then = pr.head();
				scenarioAsOf(then, pr.moveHead({ "later.txt": "later\n" }), [
					reviewThread({ path: "a.txt", line: 2, subjectType: "LINE" }, [
						threadComment({
							login: "rev",
							text: "Why?",
							commit: then,
							diffHunk: "",
						}),
					]),
				]);
				const open = () =>
					Session.open(pr.arg, process.cwd(), () => {}, { asOf: CUTOFF });
				const mine = await open();
				const other = await open();
				const o = await mine.overview();
				const { threads } = await mine.threads(o.readId, "summary");
				const thread = { source: "github" as const, id: threads[0]?.id ?? "" };
				// The other server knows the thread too.
				const oo = await other.overview();
				await other.threads(oo.readId, "summary");
				return { then, mine, other, thread };
			}
			/** Runs `write` with `race` landing just before its first write to the agent threads ref. */
			async function racing<T>(
				race: () => Promise<unknown>,
				write: () => Promise<T>,
			): Promise<T> {
				const transaction = RefStore.prototype.transaction;
				let raced = false;
				const spy = vi
					.spyOn(RefStore.prototype, "transaction")
					.mockImplementation(async function (this: RefStore, updates) {
						if (
							!raced &&
							updates.some((u) => u.ref.endsWith("/agent/threads"))
						) {
							raced = true;
							await race();
						}
						return transaction.call(this, updates);
					});
				try {
					return await write();
				} finally {
					spy.mockRestore();
					expect(raced).toBe(true);
				}
			}

			it("an undo whose move another server undid after the check is refused as dead, and writes nothing", async () => {
				const { then, mine, other, thread } = await twoServers();
				const moved = await mine.moveThread({
					thread,
					to: { head: then },
					anchor: anchor(5),
				});
				const clone = clonePath("acme", "widget");
				const ref = execFileSync(
					"git",
					[
						"for-each-ref",
						"--format=%(refname)",
						"refs/crb/reviews/*/reviewers/*/agent/threads",
					],
					{ cwd: clone, encoding: "utf8", env: testGitEnv() },
				).trim();
				const store = new RefStore(clone);
				await expect(
					racing(
						() => other.undoMove(moved.move, { head: then }),
						() => mine.undoMove(moved.move, { head: then }),
					),
				).rejects.toBeInstanceOf(DeadMoveError);
				const undos = (await store.readEvents(ref)).filter(
					(e) => e.type === "thread-move-undone",
				);
				expect(undos).toHaveLength(1);
			});

			it("a move that another server's move took to the cap after the check is refused, and writes nothing", async () => {
				const { then, mine, other, thread } = await twoServers();
				await mine.moveThread({
					thread,
					to: { head: then },
					anchor: anchor(5),
				});
				const clone = clonePath("acme", "widget");
				const ref = execFileSync(
					"git",
					[
						"for-each-ref",
						"--format=%(refname)",
						"refs/crb/reviews/*/reviewers/*/agent/threads",
					],
					{ cwd: clone, encoding: "utf8", env: testGitEnv() },
				).trim();
				const store = new RefStore(clone);
				const [first] = (await store.readEvents(ref)).filter(
					(e) => e.type === "thread-moved",
				);
				if (first?.type !== "thread-moved") throw new Error("no move");
				// Up to one short of the cap, in one commit.
				const fill = Array.from({ length: MAX_MOVES_PER_THREAD - 2 }, () =>
					newEvent("thread-moved", first.actor, {
						thread: first.thread,
						on: first.on,
						anchor: first.anchor,
						engine: first.engine,
					}),
				);
				await store.appendEvents(ref, "crb: fill", fill, first.actor);
				await expect(
					racing(
						() =>
							other.moveThread({
								thread,
								to: { head: then },
								anchor: anchor(6),
							}),
						() =>
							mine.moveThread({
								thread,
								to: { head: then },
								anchor: anchor(7),
							}),
					),
				).rejects.toBeInstanceOf(MoveCapError);
				const moves = (await store.readEvents(ref)).filter(
					(e) => e.type === "thread-moved",
				);
				expect(moves).toHaveLength(MAX_MOVES_PER_THREAD);
				expect(
					moves.some((m) => m.type === "thread-moved" && m.anchor.line === 7),
				).toBe(false);
			});
		});

		it("reads anew in four calls with no threads: the snapshot head's checks come in the overview's one query", async () => {
			const then = pr.head();
			scenarioAsOf(then, pr.moveHead({ "later.txt": "later\n" }));
			const s = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: CUTOFF,
			});
			await ghIdle();
			const before = ghCallsOf(pr.ghLog()).length;
			const o = await s.overview(0);
			expect(o.checks).toEqual([{ name: "ci", status: "passing" }]);
			await Promise.all([s.threads(o.readId, "full"), s.timeline(o.readId)]);
			await ghIdle();
			expect(ghCallKinds(pr.ghLog(), before)).toEqual([
				"overview",
				"threads",
				"threads",
				"timeline",
			]);
		});

		it("treats --viewer as you, so the gh login shows as a third party", async () => {
			const then = pr.head();
			scenarioAsOf(then, pr.moveHead({ "later.txt": "later\n" }));
			const mine = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: CUTOFF,
			});
			expect((await mine.overview()).reviews[0]).toMatchObject({ you: true });
			const theirs = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: CUTOFF,
				viewer: "someone-else",
			});
			const o = await theirs.overview();
			expect(o.reviews[0]).toMatchObject({ author: "Octo_Cat", you: false });
			expect(o.humanStarted).toBe(true);
			// Refs still belong to the gh login.
			expect(theirs.info().viewer).toBe("octo-cat");
		});

		it("pages through the head's checks, and fails when GitHub lacks the commit", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioAsOf(then, now);
			const scenarioPath = process.env.CRB_FAKE_GH ?? "";
			const { readFileSync } = await import("node:fs");
			const sc = JSON.parse(readFileSync(scenarioPath, "utf8"));
			const ctx = (name: string) => ({
				__typename: "StatusContext",
				context: name,
				state: "PENDING",
				createdAt: "2026-01-02T01:00:00Z",
			});
			sc.pageSize = 1;
			sc.commits[then].contexts = [ctx("a"), ctx("b"), ctx("c")];
			writeFileAtomic(scenarioPath, JSON.stringify(sc));
			const s = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: CUTOFF,
			});
			expect((await s.overview()).checks.map((c) => c.name)).toEqual([
				"a",
				"b",
				"c",
			]);
			sc.commits = {};
			writeFileAtomic(scenarioPath, JSON.stringify(sc));
			// Read again (the last read is kept otherwise).
			await expect(s.overview(0)).rejects.toThrow(/is missing on GitHub/);
		});

		it("doesn't refuse a PR merged since", async () => {
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			pr.moveMain(now);
			scenarioAsOf(then, now);
			const s = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: CUTOFF,
			});
			expect(s.info().snapshotHead).toBe(then);
		});

		it("keeps its progress apart from the real review", async () => {
			const normal = await Session.open(pr.arg, process.cwd());
			await normal.setStates(normal.snapshot().revision, [
				{ key: firstKey(normal), state: "reviewed" },
			]);
			const then = pr.head();
			const now = pr.moveHead({ "later.txt": "later\n" });
			scenarioAsOf(then, now);
			const s = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: CUTOFF,
			});
			const view = await s.review();
			expect(view.patchset).toBeNull();
			expect(view.progress.clusters.reviewed).toBe(0);
			await s.setStates(s.snapshot().revision, [
				{ key: firstKey(s), state: "crossed-off" },
			]);
			const again = await Session.open(pr.arg, process.cwd());
			const real = await again.review();
			expect(real.progress.clusters).toMatchObject({
				reviewed: 1,
				crossedOff: 0,
			});
		});
	});

	describe("patch sets", () => {
		/** Starts PS2 for octo-cat on the PR's new head, as a later crb would. */
		const startSecond = async (s: Session) => {
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			// Fetches the new head into the clone; the session stays on PS1.
			await s.refresh();
			const clone = clonePath("acme", "widget");
			const reviews = new ReviewService(new RefStore(clone));
			const snap2 = await buildSnapshot(clone, pr.mergeBase, newHead);
			const key = snap2.files.find((f) => f.path === "later.txt")?.clusters[0]
				?.key;
			if (!key) throw new Error("no cluster in later.txt");
			await reviews.recordStates(
				s.id,
				"octo-cat",
				snap2,
				[{ key, state: "reviewed" }],
				{
					since: 1,
					shape: "S1",
					baseBranch: "main",
					interdiff: "available",
					carried: [],
				},
			);
			return { newHead, snap2 };
		};

		it("an old review's carry by cluster key reads carried on the latest patch set (CAR-373)", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			const key = firstKey(s);
			const path =
				ps1.files.find((f) => f.clusters.some((c) => c.key === key))?.path ??
				"";
			await oldClusterState(s.id, ps1, path, key);
			// PS2 started as that crb did: no mark on it yet, the carry next.
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			await s.refresh();
			const clone = clonePath("acme", "widget");
			const snap2 = await buildSnapshot(clone, pr.mergeBase, newHead);
			await new ReviewService(new RefStore(clone)).ensurePatchset(
				s.id,
				"octo-cat",
				snap2,
				{
					since: 1,
					shape: "S1",
					baseBranch: "main",
					interdiff: "available",
					carried: [],
				},
			);
			if (!snap2.files.some((f) => f.clusters.some((c) => c.key === key))) {
				throw new Error("the cluster isn't in PS2");
			}
			const store = new RefStore(clonePath("acme", "widget"));
			await store.appendEvent(
				`refs/crb/reviews/${s.id}/reviewers/octo-cat/progress`,
				"crb: old carry",
				newEvent(
					"carried",
					"octo-cat",
					{
						from: 1,
						to: 2,
						rule: "exact",
						states: [{ key, state: "reviewed" }],
					},
					"auto",
				),
				"octo-cat",
			);
			const again = await Session.open(pr.arg, process.cwd());
			const view = await again.review();
			expect(view.revision).toBe(snap2.revision);
			const shown = view.files
				.flatMap((f) => f.clusters)
				.find((c) => c.key === key);
			expect(shown).toMatchObject({
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
		});

		it("reads marks made on a whole hunk before it split on its pieces, in the latest patch set and an earlier one, writing nothing (CAR-156, CAR-373)", async () => {
			pr.moveHead({ "a.txt": splitA() });
			const s = await Session.open(pr.arg, process.cwd());
			expect(
				splitPieces(s.snapshot()).map((c) => c.whitespaceOnly === true),
			).toEqual([false, true, false]);
			await markWholeHunk(s);
			const { snap2 } = await startSecond(s);
			// PS2 is the latest: nothing there (its pieces were never marked);
			// PS1's pieces read the hunk's mark.
			const again = await Session.open(pr.arg, process.cwd());
			expect((await again.review()).revision).toBe(snap2.revision);
			const old = await again.reviewAt(1);
			const shown = old.files
				.find((f) => f.path === "a.txt")
				?.clusters.filter((c) => c.split);
			expect(shown?.map((c) => c.state)).toEqual([
				"reviewed",
				"reviewed",
				"reviewed",
			]);
			expect(await splitCarried(s.id)).toEqual([]);
		});

		it("remembers the head seen on the previous open", async () => {
			const first = await Session.open(pr.arg, process.cwd());
			expect(first.info().lastSeen).toBeNull();
			const head1 = pr.head();
			const head2 = pr.moveHead({ "later.txt": "later\n" });
			const second = await Session.open(pr.arg, process.cwd());
			expect(second.info().lastSeen?.head).toBe(head1);
			expect(second.info().currentHead).toBe(head2);
			const third = await Session.open(pr.arg, process.cwd());
			expect(third.info().lastSeen?.head).toBe(head2);
		});

		it("lists every patch set and serves an earlier one as reviewed, read-only", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			const key = firstKey(s);
			await s.setStates(ps1.revision, [{ key, state: "reviewed" }]);
			const { newHead, snap2 } = await startSecond(s);

			const again = await Session.open(pr.arg, process.cwd());
			const info = again.info();
			expect(info.patchset).toBe(2);
			expect(info.snapshotHead).toBe(newHead);
			expect(info.patchsets).toMatchObject([
				{ number: 1, head: ps1.head, mergeBase: ps1.base, since: null },
				{
					number: 2,
					head: newHead,
					mergeBase: pr.mergeBase,
					since: 1,
					shape: "S1",
				},
			]);
			expect(info.patchsets.map((p) => typeof p.startedAt)).toEqual([
				"number",
				"number",
			]);
			expect((await again.review()).revision).toBe(snap2.revision);

			const old = await again.reviewAt(1);
			expect(old.patchset).toBe(1);
			expect(old.revision).toBe(ps1.revision);
			expect(old.files.map((f) => f.path)).toEqual(["a.txt", "new.txt"]);
			expect(old.progress.clusters).toMatchObject({ total: 3, reviewed: 1 });
			// Its hunks and context load by its revision, as the current one's do.
			const hunks = await again.fileHunks(ps1.revision, 0);
			expect(hunks.hunks.length).toBeGreaterThan(0);
			expect(
				(await again.context(ps1.revision, 0, 10, 12)).map((l) => l.text),
			).toEqual(["line 10", "line 11", "line 12"]);
			// And it takes no writes.
			await expect(
				again.setStates(ps1.revision, [{ key, state: "unreviewed" }]),
			).rejects.toBeInstanceOf(StaleSnapshotError);
			expect((await again.reviewAt(1)).progress.clusters.reviewed).toBe(1);
			// The latest one is still the session's.
			expect(again.snapshot().revision).toBe(snap2.revision);
			await expect(again.reviewAt(9)).rejects.toBeInstanceOf(RangeError);
			await expect(again.reviewAt(0)).rejects.toBeInstanceOf(RangeError);
		});

		it("counts each patch set's commits over its merge base in the background, null until known", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			const { newHead } = await startSecond(s);
			const again = await Session.open(pr.arg, process.cwd());
			// The page read never waits for git: unknown at first.
			expect(again.info().patchsets.map((p) => p.commits)).toEqual([
				null,
				null,
			]);
			const clone = clonePath("acme", "widget");
			const count = (head: string) =>
				Number(
					execFileSync(
						"git",
						["-C", clone, "rev-list", "--count", `${pr.mergeBase}..${head}`],
						{ env: testGitEnv() },
					)
						.toString()
						.trim(),
				);
			const expected = [count(ps1.head), count(newHead)];
			expect(expected[0]).toBeGreaterThan(0);
			expect(expected[1]).toBe((expected[0] as number) + 1);
			// A real git process: up to 10 s on a loaded machine.
			await vi.waitFor(
				() =>
					expect(again.info().patchsets.map((p) => p.commits)).toEqual(
						expected,
					),
				{ timeout: 10_000 },
			);
		});

		it("before any patch set, counts the snapshot's commits over its merge base in the background, null until known", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			// The page read never waits for git: unknown at first.
			expect(s.info().patchsets).toEqual([]);
			expect(s.info().snapshotCommits).toBeNull();
			// Sent with its base: the page keys the count by both.
			expect(s.info().snapshotBase).toBe(pr.mergeBase);
			const clone = clonePath("acme", "widget");
			const expected = Number(
				execFileSync(
					"git",
					[
						"-C",
						clone,
						"rev-list",
						"--count",
						`${pr.mergeBase}..${s.snapshot().head}`,
					],
					{ env: testGitEnv() },
				)
					.toString()
					.trim(),
			);
			expect(expected).toBeGreaterThan(0);
			// A real git process: up to 10 s on a loaded machine.
			await vi.waitFor(() => expect(s.info().snapshotCommits).toBe(expected), {
				timeout: 10_000,
			});
			// Once a patch set exists, its own count stands for it.
			await s.setStates(s.snapshot().revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			expect(s.info().snapshotCommits).toBeUndefined();
			// The base stays: the snapshot's merge base, always sent.
			expect(s.info().snapshotBase).toBe(pr.mergeBase);
		});

		it("rebuilds an earlier patch set from its pins, with the recorded merge base when -base is missing", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			await startSecond(s);
			const clone = clonePath("acme", "widget");
			execFileSync(
				"git",
				[
					"-C",
					clone,
					"update-ref",
					"-d",
					`refs/crb/reviews/${s.id}/reviewers/octo-cat/patchsets/1-base`,
				],
				{ env: testGitEnv() },
			);
			const again = await Session.open(pr.arg, process.cwd());
			const old = await again.reviewAt(1);
			expect(old).toMatchObject({ patchset: 1, revision: ps1.revision });
			expect(old.progress.clusters.reviewed).toBe(1);
		});
	});

	describe("re-review", () => {
		const thread = () =>
			reviewThread({ path: "a.txt", line: 2, diffSide: "RIGHT" }, [
				threadComment({ login: "rev1", text: "Why?", commit: pr.head() }),
			]);
		const withThreads = () =>
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [thread()], reviews: [] },
					},
				},
			});
		const now = () => new Date().toISOString();
		/** The answer once the background job is done. */
		const settled = async (
			s: Session,
			from: number,
			to: { head: string } | { patchset: number },
		) => {
			for (;;) {
				const answer = await s.rereview(from, to);
				if (!("pending" in answer)) return answer;
				await new Promise((r) => setTimeout(r, 20));
			}
		};
		const kinds = (answer: Awaited<ReturnType<typeof settled>>) =>
			Object.fromEntries(
				answer.files.map((f) => [
					f.path,
					f.clusters.map((c) =>
						c.from === undefined ? c.kind : `${c.kind}:${c.from}`,
					),
				]),
			);

		describe("old-side threads and GitHub's hunk (CAR-8)", () => {
			const HUNK = "@@ -1,2 +1,2 @@\n line 1\n-line 2";
			const serve = (over: Partial<Parameters<typeof pr.scenario>[0]> = {}) =>
				pr.scenario({
					...over,
					prs: {
						12: {
							view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
							graphql: {
								reviewThreads: [
									reviewThread({ path: "a.txt", line: 2, diffSide: "LEFT" }, [
										threadComment({
											login: "rev1",
											text: "Old 2",
											commit: pr.head(),
											diffHunk: HUNK,
										}),
									]),
									reviewThread({ path: "a.txt", line: 2, diffSide: "RIGHT" }, [
										threadComment({
											login: "rev1",
											text: "New 2",
											commit: pr.head(),
										}),
									]),
								],
								reviews: [],
							},
						},
					},
				});
			const answerOf = async (
				s: Session,
				readId: string,
				done: (a: { complete?: boolean }) => boolean = () => true,
			) => {
				for (;;) {
					const answer = await s.placements({ head: pr.head() }, readId);
					if (!("pending" in answer) && done(answer)) return answer;
					await new Promise((r) => setTimeout(r, 20));
				}
			};
			const LEFT2 = {
				path: "a.txt",
				startSide: "LEFT" as const,
				startLine: 2,
				side: "LEFT" as const,
				line: 2,
			};

			it("waits for its hunk as pending (never on a line), the others placed meanwhile; a hand move wins in every phase", async () => {
				serve({ hold: ["threadContent"] });
				const s = await Session.open(pr.arg, process.cwd());
				const { readId } = await s.overview();
				const [left, right] = (await s.threads(readId, "summary")).threads;
				if (!left || !right) throw new Error("no threads");
				const first = await answerOf(s, readId);
				expect(first.complete).toBe(false);
				const of = (a: typeof first, id: string) =>
					a.threads.find((t) => t.id === id);
				expect(of(first, left.id)?.placement).toEqual({
					kind: "pending",
					path: "a.txt",
				});
				expect(of(first, right.id)?.placement.kind).toBe("placed");
				// A hand move on the waiting thread wins at once, and after.
				const to = {
					path: "a.txt",
					startSide: "RIGHT" as const,
					startLine: 5,
					side: "RIGHT" as const,
					line: 5,
				};
				await s.moveThread({
					thread: { source: "github", id: left.id },
					to: { head: pr.head() },
					anchor: to,
				});
				const moved = await answerOf(s, readId);
				expect(of(moved, left.id)?.placement).toMatchObject({
					kind: "placed",
					anchor: to,
				});
				release(process.env.CRB_FAKE_GH ?? "", "threadContent");
				const done = await answerOf(s, readId, (a) => a.complete === true);
				expect(of(done, left.id)?.placement).toMatchObject({
					kind: "placed",
					anchor: to,
				});
			});

			it("one git can't trace gets a final answer of its own (untraced), and the answer completes: never pending for good", async () => {
				serve();
				const original = ThreadPlacer.prototype.inputs;
				const spy = vi
					.spyOn(ThreadPlacer.prototype, "inputs")
					.mockImplementation(function (
						this: ThreadPlacer,
						...args: Parameters<ThreadPlacer["inputs"]>
					) {
						if (args[1].some((t) => t.anchor?.side === "LEFT")) {
							return Promise.reject(new Error("git failed"));
						}
						return original.apply(this, args);
					});
				try {
					const s = await Session.open(pr.arg, process.cwd());
					const { readId } = await s.overview();
					const [left, right] = (await s.threads(readId, "summary")).threads;
					const done = await answerOf(s, readId, (a) => a.complete === true);
					const of = (id: string | undefined) =>
						done.threads.find((t) => t.id === id)?.placement;
					expect(of(left?.id)).toMatchObject({
						kind: "unplaced",
						fate: "untraced",
					});
					expect(of(right?.id)?.kind).toBe("placed");
				} finally {
					spy.mockRestore();
				}
			});

			it("once its hunk is in, it is placed where the hunk shows it", async () => {
				serve();
				const s = await Session.open(pr.arg, process.cwd());
				const { readId } = await s.overview();
				const [left] = (await s.threads(readId, "summary")).threads;
				const done = await answerOf(s, readId, (a) => a.complete === true);
				expect(
					done.threads.find((t) => t.id === left?.id)?.placement,
				).toMatchObject({ kind: "placed", anchor: LEFT2 });
			});

			it("a comment text GitHub won't give, even read again, leaves it unplaced as couldn't check, never on its number", async () => {
				serve({ failGraphql: "diffHunk" });
				const s = await Session.open(pr.arg, process.cwd());
				const { readId } = await s.overview();
				const [left] = (await s.threads(readId, "summary")).threads;
				const done = await answerOf(s, readId, (a) => a.complete === true);
				expect(
					done.threads.find((t) => t.id === left?.id)?.placement,
				).toMatchObject({ kind: "unplaced", fate: "check-failed" });
				// Read again once after the background read failed.
				const reads = pr
					.ghLog()
					.split("\n")
					.filter((l) => l.includes("diffHunk"));
				expect(reads.length).toBeGreaterThanOrEqual(2);
			});
		});

		it("a thread with no commit sits on GitHub's line counted on the head of the same answer, never on a head checked later (CAR-116)", async () => {
			const noCommit = () =>
				reviewThread({ path: "a.txt", line: 20, diffSide: "RIGHT" }, [
					threadComment({ login: "rev1", text: "No commit" }),
				]);
			const serve = (head: string) =>
				pr.scenario({
					prs: {
						12: {
							view: prView({ headRefOid: head, baseRefName: "main" }),
							graphql: { reviewThreads: [noCommit()], reviews: [] },
						},
					},
				});
			const h2 = pr.head();
			serve(h2);
			const s = await Session.open(pr.arg, process.cwd());
			const { readId } = await s.overview();
			const [read] = (await s.threads(readId, "summary")).threads;
			expect(read).toMatchObject({
				commit: "",
				currentLine: 20,
				currentHead: h2,
			});
			const placed = async (head: string) => {
				for (;;) {
					const answer = await s.placements({ head }, readId);
					if (!("pending" in answer)) return answer.threads[0]?.placement;
					await new Promise((r) => setTimeout(r, 20));
				}
			};
			const on = (line: number) => ({
				kind: "placed",
				anchor: {
					path: "a.txt",
					startSide: "RIGHT",
					startLine: line,
					side: "RIGHT",
					line,
				},
				changed: false,
				source: "github",
			});
			expect(await placed(h2)).toEqual(on(20));
			// A push adds five lines on top; the head check sees it, the
			// threads aren't read again: line 20 is still H2's.
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			lines[1] = "line 2 changed";
			lines[25] = "line 26 changed";
			const top = Array.from({ length: 5 }, (_, i) => `top ${i + 1}`);
			const h3 = pr.moveHead({
				"a.txt": `${[...top, ...lines].join("\n")}\n`,
			});
			serve(h3);
			expect(await s.checkHead()).toMatchObject({ currentHead: h3 });
			expect(await placed(h3)).toEqual(on(25));
		});

		it("an added lock file stays one cluster; one mark finishes it, beside a cut source file (CAR-235)", async () => {
			pr.moveHead({
				"web/pnpm-lock.yaml": "a:\n  b: 1\n\nc:\n  d: 2\n",
				"web/src/x.ts": "one\n\ntwo\n",
			});
			const s = await Session.open(pr.arg, process.cwd());
			const fileOf = (path: string) =>
				s.snapshot().files.find((f) => f.path === path);
			expect(fileOf("web/src/x.ts")?.clusters).toHaveLength(2);
			const lock = fileOf("web/pnpm-lock.yaml");
			expect(lock?.clusters).toHaveLength(1);
			const key = lock?.clusters[0]?.key as string;
			const view = await s.setStates(s.snapshot().revision, [
				{ key, state: "crossed-off", reason: "generated" },
			]);
			expect(
				view.files
					.find((f) => f.path === "web/pnpm-lock.yaml")
					?.clusters.map((c) => c.state),
			).toEqual(["crossed-off"]);
		});

		it("an added file reviewed whole before the blank-line cut (one cluster, an older crb) reads reviewed on every piece, and its next patch set carries every piece and nothing more (CAR-235)", async () => {
			pr.moveHead({ "blocks.txt": "one\n\ntwo\n\nthree\n" });
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			const blocks = (snap: Snapshot) =>
				snap.files.find((f) => f.path === "blocks.txt")?.clusters ?? [];
			const pieces = blocks(ps1);
			expect(pieces.map((c) => c.added)).toEqual([
				["one", ""],
				["two", ""],
				["three"],
			]);
			// As an older crb wrote it: the whole file one cluster, reviewed.
			const whole = {
				key: pieces[0]?.split?.key as string,
				kind: "lines" as const,
				oldStart: 0,
				oldCount: 0,
				newStart: 1,
				newCount: 5,
				removed: [],
				added: pieces.flatMap((c) => c.added),
				lines: 5,
			};
			expect(pieces.every((c) => c.split?.key === whole.key)).toBe(true);
			await oldClusterState(s.id, ps1, "blocks.txt", whole.key);
			// The next open reads it on the pieces: every piece reviewed.
			const again = await Session.open(pr.arg, process.cwd());
			const view1 = await again.review();
			expect(
				view1.files
					.find((f) => f.path === "blocks.txt")
					?.clusters.map((c) => c.state),
			).toEqual(["reviewed", "reviewed", "reviewed"]);
			expect(await splitCarried(s.id)).toEqual([]);
			expect(view1.progress.clusters.reviewed).toBe(3);

			// A push: PS2's comparison carries the three pieces, exact.
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			await again.checkHead();
			const answer = await settled(again, 1, { head: newHead });
			expect(kinds(answer)["blocks.txt"]).toEqual([
				"carried:1",
				"carried:1",
				"carried:1",
			]);
			const view = await again.viewHead(newHead);
			const laterKey = view.files.find((f) => f.path === "later.txt")
				?.clusters[0]?.key;
			if (!laterKey) throw new Error("no cluster in later.txt");
			// The first mark starts PS2 with the carries.
			const after = await again.setStates(view.revision, [
				{ key: laterKey, state: "reviewed" },
			]);
			expect(after.patchset).toBe(2);
			expect(
				after.files
					.find((f) => f.path === "blocks.txt")
					?.clusters.map((c) => [c.state, c.carried?.from]),
			).toEqual([
				["reviewed", 1],
				["reviewed", 1],
				["reviewed", 1],
			]);
			// Nothing else reads reviewed: the PR's own a.txt and new.txt
			// were never marked.
			expect(after.progress.clusters).toEqual({
				total: blocks(again.snapshot()).length + 4,
				reviewed: 4,
				crossedOff: 0,
			});
		});

		it("answers pending at once, then the answer; the viewed head carries provisionally; the first mark starts PS2 with the carries", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			const checked = await s.checkHead();
			expect(checked).toMatchObject({
				headMoved: true,
				snapshotHead: ps1.head,
				head: {
					oid: newHead,
					mergeBase: pr.mergeBase,
					baseBranch: "main",
					commits: 1,
				},
			});
			// Pending before any git could answer: the first ask settles
			// ahead of an immediate, which no child process can.
			const first = await Promise.race([
				s.rereview(1, { head: newHead }),
				new Promise<"late">((r) => setImmediate(() => r("late"))),
			]);
			expect(first).toEqual({ pending: true });
			const answer = await settled(s, 1, { head: newHead });
			expect(answer).toMatchObject({
				from: 1,
				toHead: newHead,
				shape: { code: "S1", commits: 1 },
				interdiff: "available",
				// later.txt's line, new since PS1; a.txt's and new.txt's lines
				// left unreviewed at PS1 are the full diff's (CAR-444).
				toRead: { files: 1, clusters: 1 },
				threads: [],
			});
			expect(kinds(answer)).toEqual({
				"a.txt": ["carried:1", "new"],
				"new.txt": ["new"],
				"later.txt": ["new"],
			});
			// Served from memory now: the same answer, at once.
			expect(await s.rereview(1, { head: newHead })).toEqual(answer);
			// Nothing written yet.
			expect(s.info().patchsets).toHaveLength(1);

			const view = await s.viewHead(newHead);
			expect(view.patchset).toBeNull();
			expect(view.revision).toBe(answer.toRevision);
			expect(view.files[0]?.clusters[0]).toMatchObject({
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
			expect(view.progress.clusters).toEqual({
				total: 4,
				reviewed: 1,
				crossedOff: 0,
			});
			expect(s.info().patchsets).toHaveLength(1);

			// The since view's hunks: the old side numbered in H1', the new in H2.
			const later = view.files.find((f) => f.path === "later.txt");
			if (!later) throw new Error("no later.txt");
			const since = await s.interdiffHunks(1, view.revision, later.index);
			const laterKey = later.clusters[0]?.key;
			expect(since).toEqual({
				hunks: [
					{
						oldStart: 0,
						oldCount: 0,
						newStart: 1,
						newCount: 1,
						lines: [
							{ kind: "add", newNo: 1, text: "later", clusterKey: laterKey },
						],
					},
				],
				newLineCount: 1,
				// One piece, all of later.txt's cluster.
				pieces: [
					{
						hunk: 0,
						line: 0,
						key: laterKey,
						owns: [[0, 1]],
						old: [],
						new: [[1, 2]],
						// Its layout cluster's id (CAR-240): the default's.
						layout: "n1",
					},
				],
			});
			// a.txt is untouched since PS1: one whole-file gap, though its
			// line-26 cluster was never reviewed there (CAR-444: the full
			// diff's to read).
			expect(await s.interdiffHunks(1, view.revision, 0)).toEqual({
				hunks: [],
				newLineCount: 30,
				wholeGap: true,
			});

			// The first mark starts PS2, carrying PS1's mark.
			if (!laterKey) throw new Error("no cluster in later.txt");
			const after = await s.setStates(view.revision, [
				{ key: laterKey, state: "reviewed" },
			]);
			expect(after.patchset).toBe(2);
			expect(after.progress.clusters).toEqual({
				total: 4,
				reviewed: 2,
				crossedOff: 0,
			});
			expect(after.files[0]?.clusters[0]).toMatchObject({
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
			expect(s.info()).toMatchObject({
				patchset: 2,
				snapshotHead: newHead,
				headMoved: false,
				head: { oid: newHead, commits: 0 },
			});
			expect(
				s.info().patchsets.map((p) => [p.number, p.since, p.shape]),
			).toEqual([
				[1, null, null],
				[2, 1, "S1"],
			]);
			expect((await s.review()).revision).toBe(view.revision);
			// PS1 is read-only now; a fresh open lands on PS2 with the carry.
			await expect(
				s.setStates(ps1.revision, [{ key: firstKey(s), state: "unreviewed" }]),
			).rejects.toBeInstanceOf(StaleSnapshotError);
			const again = await Session.open(pr.arg, process.cwd());
			expect(again.info().patchset).toBe(2);
			expect((await again.review()).progress.clusters.reviewed).toBe(2);
			expect((await again.reviewAt(1)).progress.clusters.reviewed).toBe(1);
			await expect(s.rereview(9, { head: newHead })).rejects.toBeInstanceOf(
				RangeError,
			);
			await expect(s.rereview(1, { patchset: 9 })).rejects.toBeInstanceOf(
				RangeError,
			);
			await expect(s.rereview(1, { head: "main" })).rejects.toThrow(
				/Not an object id/,
			);
			// By patch set: PS2 against PS1, its pinned snapshot.
			const toPs2 = await settled(again, 1, { patchset: 2 });
			expect(toPs2).toMatchObject({
				from: 1,
				toHead: newHead,
				toRevision: view.revision,
				shape: { code: "S1" },
			});
			expect(kinds(toPs2)).toEqual(kinds(answer));
		});

		/**
		 * PS1 marked, PS2 started with its own mark, the head moved on: the
		 * next since job's trace (PS2 → h3) is taken as before PS1's mark
		 * reached this machine (keyed and traced with no earlier patch set
		 * holding a human state). `retrace` stands in for the trace after it.
		 */
		const staleJob = async (
			retrace?: (
				real: typeof traceRereview,
				...args: Parameters<typeof traceRereview>
			) => ReturnType<typeof traceRereview>,
		) => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			const h2 = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			await settled(s, 1, { head: h2 });
			const v2 = await s.viewHead(h2);
			const later = v2.files.find((f) => f.path === "later.txt");
			// PS2 starts with this mark; a.txt's first cluster carried from PS1.
			await s.setStates(v2.revision, [
				{ key: later?.clusters[0]?.key as string, state: "reviewed" },
			]);
			expect(s.info().patchset).toBe(2);
			const h3 = pr.moveHead({ "more.txt": "more\n" });
			await s.checkHead();
			vi.mocked(carryingEarlier).mockImplementationOnce(() => []);
			const real = vi.mocked(traceRereview).getMockImplementation();
			if (!real) throw new Error("traceRereview isn't wrapped");
			vi.mocked(traceRereview).mockImplementationOnce(
				async (repo, ps, earlier, ...rest) =>
					real(
						repo,
						ps,
						earlier.map((p) => ({ ...p, states: new Map() })),
						...rest,
					),
			);
			if (retrace) {
				vi.mocked(traceRereview).mockImplementationOnce((...args) =>
					retrace(real, ...args),
				);
			}
			return { s, h3 };
		};
		const fresh = {
			"a.txt": ["carried:1", "new"],
			"new.txt": ["new"],
			"later.txt": ["carried:2"],
			"more.txt": ["new"],
		};

		it("a job's trace older than the marks (an earlier patch set marked since, by sync) answers pending, then carries as a fresh trace does (CAR-418)", async () => {
			const { s, h3 } = await staleJob();
			const answer = await settled(s, 2, { head: h3 });
			expect(kinds(answer)).toEqual(fresh);
			// The viewed head's provisional carries agree.
			const v3 = await s.viewHead(h3);
			expect(v3.files[0]?.clusters[0]).toMatchObject({
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
		});

		it("while a stale job's retrace runs: the answer is pending and the viewed head shows no provisional carries; then both carry (CAR-418)", async () => {
			let release = () => {};
			const held = new Promise<void>((r) => {
				release = r;
			});
			let retracing = false;
			const { s, h3 } = await staleJob(async (real, ...args) => {
				retracing = true;
				await held;
				return real(...args);
			});
			// The page's polls: the job's (stale) trace, then its retrace, held.
			const asked: unknown[] = [];
			await vi.waitFor(
				async () => {
					asked.push(await s.rereview(2, { head: h3 }));
					if (!retracing) throw new Error("no retrace yet");
				},
				{ timeout: 20_000, interval: 20 },
			);
			expect(asked.every((a) => "pending" in (a as object))).toBe(true);
			expect(await s.rereview(2, { head: h3 })).toEqual({ pending: true });
			const plain = await s.viewHead(h3);
			expect(plain.files[0]?.clusters[0]?.carried).toBeUndefined();
			expect(plain.files[0]?.clusters[0]?.state).not.toBe("reviewed");
			release();
			expect(kinds(await settled(s, 2, { head: h3 }))).toEqual(fresh);
			const v3 = await s.viewHead(h3);
			expect(v3.files[0]?.clusters[0]).toMatchObject({
				carried: { from: 1, rule: "exact" },
			});
		});

		it("a stale job's retrace that fails is answered once as the error, then a new job answers (no pending loop) (CAR-418)", async () => {
			const { s, h3 } = await staleJob(async () => {
				throw new Error("retrace failed");
			});
			// The page's polls until an answer: pending, the error once, a new
			// job's pending, its answer.
			const errors: string[] = [];
			const answer = await vi.waitFor(
				async () => {
					const a = await s.rereview(2, { head: h3 }).catch((error) => {
						errors.push((error as Error).message);
						throw error;
					});
					if ("pending" in a) throw new Error("pending");
					return a;
				},
				{ timeout: 20_000, interval: 20 },
			);
			expect(errors).toEqual(["retrace failed"]);
			expect(kinds(answer)).toEqual(fresh);
		});

		it("the since view's context comes from the interdiff (PS1 numbering on the old side); a file it doesn't touch is one whole-file gap", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				...s
					.snapshot()
					.files.flatMap((f) =>
						f.clusters.map((c) => ({ key: c.key, state: "reviewed" as const })),
					),
			]);
			// PS2 changes a.txt's line 15 and adds a line after it (the new
			// side shifts by one below it); new.txt is untouched since PS1.
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			lines[1] = "line 2 changed";
			lines[25] = "line 26 changed";
			const ps2Lines = [...lines];
			ps2Lines[14] = "line 15 again";
			ps2Lines.splice(15, 0, "inserted");
			const newHead = pr.moveHead({
				"a.txt": `${ps2Lines.join("\n")}\n`,
				"new.txt": "new\n",
			});
			await s.checkHead();
			const answer = await settled(s, 1, { head: newHead });
			const view = await s.viewHead(newHead);
			expect(view.revision).toBe(answer.toRevision);
			const a = view.files.find((f) => f.path === "a.txt");
			const added = view.files.find((f) => f.path === "new.txt");
			if (!a || !added) throw new Error("no a.txt or new.txt");

			const since = await s.interdiffHunks(1, view.revision, a.index);
			expect(
				since.hunks.map((h) => [h.oldStart, h.newStart, h.newCount]),
			).toEqual([[12, 12, 8]]);
			// Lines 1–3 hold line 2, which the PR added at PS1 and left
			// unchanged since: the interdiff's context, PS1 and PS2 numbering.
			expect(await s.interdiffContext(1, view.revision, a.index, 1, 3)).toEqual(
				[
					{ kind: "context", oldNo: 1, newNo: 1, text: "line 1" },
					{ kind: "context", oldNo: 2, newNo: 2, text: "line 2 changed" },
					{ kind: "context", oldNo: 3, newNo: 3, text: "line 3" },
				],
			);
			// Below the change, the old side is PS1's (one line behind).
			expect(
				await s.interdiffContext(1, view.revision, a.index, 26, 27),
			).toEqual([
				{ kind: "context", oldNo: 25, newNo: 26, text: "line 25" },
				{ kind: "context", oldNo: 26, newNo: 27, text: "line 26 changed" },
			]);
			// The full diff's context for the same lines is unchanged: line 2
			// is its own change there.
			expect(await s.context(view.revision, a.index, 1, 3)).toEqual([
				{ kind: "context", oldNo: 1, newNo: 1, text: "line 1" },
				{ kind: "context", oldNo: 3, newNo: 3, text: "line 3" },
			]);

			// new.txt is untouched since PS1: no hunks, one whole-file gap.
			expect(await s.interdiffHunks(1, view.revision, added.index)).toEqual({
				hunks: [],
				newLineCount: 1,
				wholeGap: true,
			});
			expect(
				await s.interdiffContext(1, view.revision, added.index, 1, 1),
			).toEqual([{ kind: "context", oldNo: 1, newNo: 1, text: "new" }]);
		});

		/**
		 * A push made by hand on `from` (git commands in a worktree of the
		 * GitHub-side repo), the fake gh pointed at it (base `baseRefOid`).
		 */
		const pushByHand = (
			from: string,
			steps: (git: (...args: string[]) => string, dir: string) => void,
			baseRefOid?: string,
		) => {
			const dir = mkdtempSync(join(tmpdir(), "crb-push-"));
			const repoGit = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: pr.repo.path,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			repoGit("worktree", "add", "--quiet", "--detach", dir, from);
			const w = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: dir,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			steps(w, dir);
			const head = w("rev-parse", "HEAD");
			repoGit("worktree", "remove", "--force", dir);
			rmSync(dir, { recursive: true, force: true });
			repoGit("update-ref", "refs/pull/12/head", head);
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: head,
							baseRefName: "main",
							...(baseRefOid ? { baseRefOid } : {}),
						}),
					},
				},
			});
			return head;
		};
		/** PS1 marked, then `push()`: the since view of the new head. */
		const sinceAfter = async (push: () => string) => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			// All of it.
			await s.setStates(
				ps1.revision,
				ps1.files.flatMap((f) =>
					f.clusters.map((c) => ({ key: c.key, state: "reviewed" as const })),
				),
			);
			const newHead = push();
			await s.checkHead();
			const answer = await settled(s, 1, { head: newHead });
			expect(answer.interdiff).toBe("available");
			const view = await s.viewHead(newHead);
			const index = (path: string) => {
				const f = view.files.find((x) => x.path === path);
				if (!f) throw new Error(`no ${path}`);
				return f.index;
			};
			return { s, view, index };
		};
		const lines30 = () => {
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			lines[1] = "line 2 changed";
			lines[25] = "line 26 changed";
			return lines;
		};

		it("since view batch (the search's prefetch): the engine's answer once per batch, a gone file's interdiff, 404 for an index in neither", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			await s.setStates(
				ps1.revision,
				ps1.files.flatMap((f) =>
					f.clusters.map((c) => ({ key: c.key, state: "reviewed" as const })),
				),
			);
			// PS2 takes a.txt back to the base: gone from the PR, its
			// interdiff (PS1's changed lines removed) shown under the gone files.
			const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			const newHead = pr.moveHead({
				"a.txt": `${base.join("\n")}\n`,
				"later.txt": "later\n",
			});
			await s.checkHead();
			const answer = await settled(s, 1, { head: newHead });
			const view = await s.viewHead(newHead);
			expect(view.files.map((f) => f.path)).toEqual(["later.txt", "new.txt"]);
			const gone = answer.files.find((f) => f.path === "a.txt");
			if (!gone) throw new Error("a.txt isn't in the answer");
			expect(gone.index).toBe(view.files.length);
			const calls = vi.mocked(answerRereview).mock.calls.length;
			const two = await s.interdiffHunksBatch(1, view.revision, [0, 1]);
			expect(vi.mocked(answerRereview).mock.calls.length - calls).toBe(1);
			expect(two.files[1]?.hunks).toMatchObject({ wholeGap: true });
			const batch = await s.interdiffHunksBatch(1, view.revision, [
				1,
				gone.index,
			]);
			expect(batch.files.map((f) => f.index)).toEqual([1, gone.index]);
			expect(batch.files[1]?.hunks).toEqual(
				await s.interdiffHunks(1, view.revision, gone.index),
			);
			const removed = batch.files[1]?.hunks?.hunks
				.flatMap((h) => h.lines)
				.filter((l) => l.kind === "del")
				.map((l) => l.text);
			expect(removed).toEqual(["line 2 changed", "line 26 changed"]);
			await expect(
				s.interdiffHunksBatch(1, view.revision, [0, gone.index + 1]),
			).rejects.toThrow(RangeError);
		});

		it("since view, a file the interdiff only renames: one whole-file gap of its lines", async () => {
			const { s, view, index } = await sinceAfter(() =>
				pushByHand(pr.head(), (git) => {
					git("mv", "new.txt", "renamed.txt");
					git("commit", "--quiet", "-m", "rename");
				}),
			);
			const renamed = index("renamed.txt");
			expect(await s.interdiffHunks(1, view.revision, renamed)).toEqual({
				hunks: [],
				newLineCount: 1,
				wholeGap: true,
				// Its path at PS1 (CAR-268: a moved Markdown file's old images).
				oldPath: "new.txt",
				// Its rename is new since: its row is the since view's, with
				// the hunks (CAR-444, CAR-503).
				fileLevelShown: true,
			});
			expect(await s.interdiffContext(1, view.revision, renamed, 1, 1)).toEqual(
				[{ kind: "context", oldNo: 1, newNo: 1, text: "new" }],
			);
		});

		it("since view, an untouched file without a newline at its end: its last line says so", async () => {
			pr.moveHead({ "nonl.txt": "x\ny" });
			const { s, view, index } = await sinceAfter(() =>
				pr.moveHead({ "later.txt": "later\n" }),
			);
			const nonl = index("nonl.txt");
			expect(await s.interdiffHunks(1, view.revision, nonl)).toEqual({
				hunks: [],
				newLineCount: 2,
				wholeGap: true,
			});
			expect(await s.interdiffContext(1, view.revision, nonl, 1, 2)).toEqual([
				{ kind: "context", oldNo: 1, newNo: 1, text: "x" },
				{ kind: "context", oldNo: 2, newNo: 2, text: "y", noNewline: true },
			]);
		});

		it("since view after the base moved: gap lines are the head's on the new side, the rebased PS1's on the old", async () => {
			// main inserts 5 lines after base line 14; PS2 merges it and
			// changes line 10.
			const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			const mid = ["mid 1", "mid 2", "mid 3", "mid 4", "mid 5"];
			const insert = (lines: string[]) => [
				...lines.slice(0, 14),
				...mid,
				...lines.slice(14),
			];
			writeFileSync(
				join(pr.repo.path, "a.txt"),
				`${insert(base).join("\n")}\n`,
			);
			const main = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: pr.repo.path,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			main("commit", "--quiet", "-am", "main inserts mid lines");
			const b2 = main("rev-parse", "HEAD");
			const ps2 = insert(lines30());
			ps2[9] = "line 10 again";
			const { s, view, index } = await sinceAfter(() =>
				pushByHand(
					pr.head(),
					(git, dir) => {
						git("merge", "--quiet", "--no-edit", b2);
						writeFileSync(join(dir, "a.txt"), `${ps2.join("\n")}\n`);
						git("commit", "--quiet", "-am", "line 10 again");
					},
					b2,
				),
			);
			const a = index("a.txt");
			const since = await s.interdiffHunks(1, view.revision, a);
			expect(since.hunks.map((h) => [h.oldStart, h.newStart])).toEqual([
				[7, 7],
			]);
			// Below base's insertion: head 30–32 are base 25–27, line 26 the
			// PR's own (unchanged since PS1). The rebased PS1 has the mid
			// lines too, so its numbers are the head's.
			expect(await s.interdiffContext(1, view.revision, a, 30, 32)).toEqual([
				{ kind: "context", oldNo: 30, newNo: 30, text: "line 25" },
				{ kind: "context", oldNo: 31, newNo: 31, text: "line 26 changed" },
				{ kind: "context", oldNo: 32, newNo: 32, text: "line 27" },
			]);
			// The new side is the head's numbering, as a RIGHT anchor's is:
			// the full diff (base B2 → head) agrees on the line at 30.
			expect(await s.context(view.revision, a, 30, 30)).toEqual([
				{ kind: "context", oldNo: 30, newNo: 30, text: "line 25" },
			]);
		});

		describe("blob", () => {
			/** A commit on main (the GitHub-side repo's checkout) with `files`. */
			const commitMain = (files: Record<string, string | Buffer>) => {
				for (const [name, content] of Object.entries(files)) {
					writeFileSync(join(pr.repo.path, name), content);
				}
				git(pr.repo.path, "add", "--all");
				git(pr.repo.path, "commit", "--quiet", "-m", "main");
				return git(pr.repo.path, "rev-parse", "HEAD");
			};
			/** A push on `from` that merges `base` in (resolving to `files`), then commits `files`. */
			const mergeAndCommit = (
				from: string,
				base: string,
				files: Record<string, string | Buffer>,
			) =>
				pushByHand(
					from,
					(w, dir) => {
						try {
							w("merge", "--quiet", "--no-edit", base);
						} catch {
							// A conflict: `files` resolve it.
						}
						for (const [name, content] of Object.entries(files)) {
							writeFileSync(join(dir, name), content);
						}
						w("add", "--all");
						w("commit", "--quiet", "--no-edit", "-m", "update");
					},
					base,
				);
			const hashOf = (content: string | Buffer) =>
				execFileSync("git", ["hash-object", "--stdin"], {
					input: content,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			const svg = (changes: Record<number, string>) =>
				`${[1, 2, 3, 4, 5, 6].map((n) => changes[n] ?? `<!-- ${n} -->`).join("\n")}\n`;

			it("since: old side is the virtual rebase's blob", async () => {
				const main1 = commitMain({ "logo.svg": svg({}) });
				const ps1 = mergeAndCommit(pr.head(), main1, {
					"logo.svg": svg({ 2: "<!-- pr -->" }),
				});
				const { s, view, index } = await sinceAfter(() => {
					const main2 = commitMain({ "logo.svg": svg({ 5: "<!-- base -->" }) });
					return mergeAndCommit(ps1, main2, {
						"logo.svg": svg({
							2: "<!-- pr -->",
							3: "<!-- pr 2 -->",
							5: "<!-- base -->",
						}),
					});
				});
				const logo = index("logo.svg");
				// H1': PS1's change on the moved base.
				const rebased = svg({ 2: "<!-- pr -->", 5: "<!-- base -->" });
				expect(await s.blob(view.revision, logo, "old", 1)).toEqual({
					oid: hashOf(rebased),
					path: "logo.svg",
					size: Buffer.byteLength(rebased),
				});
				expect(hashOf(rebased)).not.toBe(
					git(pr.repo.path, "rev-parse", `${ps1}:logo.svg`),
				);
				const head = svg({
					2: "<!-- pr -->",
					3: "<!-- pr 2 -->",
					5: "<!-- base -->",
				});
				expect(await s.blob(view.revision, logo, "new", 1)).toMatchObject({
					oid: hashOf(head),
				});
				// The full diff's old side is the merge base's.
				expect(await s.blob(view.revision, logo, "old")).toMatchObject({
					oid: hashOf(svg({ 5: "<!-- base -->" })),
				});
			});

			it("since: a conflicted image's old side is the target's merge base blob", async () => {
				const png = (n: number) =>
					Buffer.from([
						0x89,
						0x50,
						0x4e,
						0x47,
						0x0d,
						0x0a,
						0x1a,
						0x0a,
						0,
						0,
						n,
					]);
				const main1 = commitMain({ "img.png": png(1) });
				const ps1 = mergeAndCommit(pr.head(), main1, { "img.png": png(2) });
				let main2 = "";
				let ps2 = "";
				const { s, view, index } = await sinceAfter(() => {
					main2 = commitMain({ "img.png": png(3) });
					ps2 = mergeAndCommit(ps1, main2, { "img.png": png(4) });
					return ps2;
				});
				const answer = await settled(s, 1, { head: ps2 });
				const img = index("img.png");
				expect(answer.files.find((f) => f.path === "img.png")?.conflict).toBe(
					true,
				);
				expect(await s.blob(view.revision, img, "old", 1)).toEqual({
					oid: git(pr.repo.path, "rev-parse", `${main2}:img.png`),
					path: "img.png",
					size: 11,
				});
				expect(await s.blob(view.revision, img, "new", 1)).toMatchObject({
					oid: hashOf(png(4)),
				});
			});

			it("since: interdiff unavailable gives no old side", async () => {
				const real = vi.mocked(traceRereview).getMockImplementation();
				if (!real) throw new Error("traceRereview isn't wrapped");
				vi.mocked(traceRereview).mockImplementationOnce(async (...args) => ({
					...(await real(...args)),
					interdiff: { status: "unavailable", reason: "shallow" },
				}));
				const s = await Session.open(pr.arg, process.cwd());
				const ps1 = s.snapshot();
				await s.setStates(ps1.revision, [
					{ key: firstKey(s), state: "reviewed" },
				]);
				const newHead = pr.moveHead({ "later.txt": "later\n" });
				await s.checkHead();
				const answer = await settled(s, 1, { head: newHead });
				expect(answer.interdiff).toBe("unavailable");
				const view = await s.viewHead(newHead);
				expect(await s.blob(view.revision, 0, "old", 1)).toBeNull();
				expect(await s.blob(view.revision, 0, "new", 1)).toMatchObject({
					path: "a.txt",
				});
			});

			it("since hunks, interdiff unavailable: a file-level change's row is the since view's, every change new (CAR-503)", async () => {
				const real = vi.mocked(traceRereview).getMockImplementation();
				if (!real) throw new Error("traceRereview isn't wrapped");
				vi.mocked(traceRereview).mockImplementationOnce(async (...args) => ({
					...(await real(...args)),
					interdiff: { status: "unavailable", reason: "shallow" },
				}));
				const s = await Session.open(pr.arg, process.cwd());
				const ps1 = s.snapshot();
				await s.setStates(ps1.revision, [
					{ key: firstKey(s), state: "reviewed" },
				]);
				// A mode change: a.txt's file-level cluster.
				const newHead = pr.moveHead({}, { executable: ["a.txt"] });
				await s.checkHead();
				const answer = await settled(s, 1, { head: newHead });
				expect(answer.interdiff).toBe("unavailable");
				const view = await s.viewHead(newHead);
				const a = view.files.find((f) => f.path === "a.txt");
				if (!a) throw new Error("no a.txt");
				expect(a.clusters.some((c) => c.kind === "file")).toBe(true);
				const hunks = await s.interdiffHunks(1, view.revision, a.index);
				expect(hunks.fileLevelShown).toBe(true);
			});

			it("since hunks (CAR-268): a file moved since the patch set carries its path there; one that didn't, none", async () => {
				const s = await Session.open(pr.arg, process.cwd());
				const ps1 = s.snapshot();
				await s.setStates(ps1.revision, [
					{ key: firstKey(s), state: "reviewed" },
				]);
				const text = git(pr.repo.path, "show", `${ps1.head}:a.txt`);
				const newHead = pr.moveHead({
					"moved.txt": `${text}\n`,
					"a.txt": null,
					"new.txt": "new, again\n",
				});
				await s.checkHead();
				const view = await s.viewHead(newHead);
				const index = (path: string) =>
					view.files.find((f) => f.path === path)?.index as number;
				const moved = await s.interdiffHunks(
					1,
					view.revision,
					index("moved.txt"),
				);
				expect(moved.oldPath).toBe("a.txt");
				const kept = await s.interdiffHunks(1, view.revision, index("new.txt"));
				expect(kept.oldPath).toBeUndefined();
			});

			it("treeBlob (CAR-268): the snapshot's head, or patch set `from`'s, never another commit; an unsafe path throws", async () => {
				const s = await Session.open(pr.arg, process.cwd());
				const ps1 = s.snapshot();
				await s.setStates(ps1.revision, [
					{ key: firstKey(s), state: "reviewed" },
				]);
				const png = Buffer.from([
					0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
				]);
				const newHead = pr.moveHead({ "later.png": png, "a.txt": null });
				await s.checkHead();
				const view = await s.viewHead(newHead);
				// At the head: the new image, and a.txt no more.
				expect(await s.treeBlob(view.revision, "later.png")).toMatchObject({
					size: png.length,
				});
				expect(await s.treeBlob(view.revision, "a.txt")).toBeNull();
				// At patch set 1's head: a.txt, and no later.png yet.
				expect(await s.treeBlob(view.revision, "later.png", 1)).toBeNull();
				expect(await s.treeBlob(view.revision, "a.txt", 1)).toMatchObject({
					oid: git(pr.repo.path, "rev-parse", `${ps1.head}:a.txt`),
				});
				await expect(s.treeBlob(view.revision, "a.txt", 2)).rejects.toThrow(
					"No patch set 2",
				);
				for (const bad of ["../a.txt", "/a.txt", "./a.txt", "a.txt\n"]) {
					await expect(s.treeBlob(view.revision, bad), bad).rejects.toThrow(
						"Not a tree path",
					);
				}
			});
		});

		it("a new thread and a verdict start a patch set; a reply, a resolve and an unresolve never do", async () => {
			withThreads();
			const s = await Session.open(pr.arg, process.cwd());
			await s.overview(0);
			expect(s.info().patchset).toBeNull();
			const reply = { attemptedAt: now(), retry: false, knownCommentIds: [] };
			await s.replyToThread("T12-0", { ...reply, body: "ok", clientId: "r1" });
			await s.setThreadResolved("T12-0", true);
			await s.setThreadResolved("T12-0", false);
			expect(s.info().patchset).toBeNull();
			expect(s.info().patchsets).toEqual([]);
			await s.startThread({
				clientId: "n1",
				body: "Why?",
				attemptedAt: now(),
				retry: false,
				path: "a.txt",
				commit: pr.head(),
				subject: "line",
				side: "RIGHT",
				line: 2,
			});
			expect(s.info()).toMatchObject({ patchset: 1, snapshotHead: pr.head() });
			expect(s.info().patchsets[0]).toMatchObject({ number: 1, since: null });

			// A verdict on a viewed head starts the next one, with the carries.
			const key = firstKey(s);
			const ps1Head = pr.head();
			await s.setStates(s.snapshot().revision, [{ key, state: "reviewed" }]);
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			await s.viewHead(newHead);
			await s.submitVerdict({
				clientId: "v1",
				event: "APPROVE",
				commit: newHead,
				attemptedAt: now(),
				retry: false,
			});
			expect(s.info()).toMatchObject({ patchset: 2, snapshotHead: newHead });
			expect(s.info().patchsets[1]).toMatchObject({
				number: 2,
				since: 1,
				shape: "S1",
			});
			const view = await s.review();
			expect(view.patchset).toBe(2);
			expect(view.files[0]?.clusters[0]).toMatchObject({
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
			// A thread on the earlier patch set's head is refused: read-only.
			const stale = await s
				.startThread({
					clientId: "n2",
					body: "Late",
					attemptedAt: now(),
					retry: false,
					path: "a.txt",
					commit: ps1Head,
					subject: "file",
				})
				.then(
					() => null,
					(e: unknown) => e,
				);
			expect(stale).toMatchObject({ code: "stale" });
		});

		it("viewing the head of an earlier patch set shows that patch set (a force-push back)", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			const view = await s.viewHead(newHead);
			const laterKey = view.files.find((f) => f.path === "later.txt")
				?.clusters[0]?.key;
			if (!laterKey) throw new Error("no cluster in later.txt");
			await s.setStates(view.revision, [{ key: laterKey, state: "reviewed" }]);
			expect(s.info().patchset).toBe(2);
			const back = await s.viewHead(ps1.head);
			expect(back).toMatchObject({ patchset: 1, revision: ps1.revision });
			expect(back.progress.clusters.reviewed).toBe(1);
			// The engine for PS2 → PS1's head: a move back, with what is gone.
			const answer = await settled(s, 2, { head: ps1.head });
			expect(answer.shape.code).toBe("S6");
			expect(kinds(answer)).toEqual({
				"a.txt": ["carried:1", "new"],
				"new.txt": ["new"],
				// Only PS2 had it: listed past the snapshot's files.
				"later.txt": ["gone:2"],
			});
			expect(answer.files.at(-1)).toMatchObject({
				index: 2,
				path: "later.txt",
			});
		});

		it("M2: a retarget under the same head gives a fresh answer by snapshot id, and viewHead overlays it", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			const before = await settled(s, 1, { head: newHead });
			// The base branch becomes one that holds the new head itself: the
			// merge base is the head, the comparison empty.
			execFileSync("git", ["branch", "develop", newHead], {
				cwd: pr.repo.path,
				env: testGitEnv(),
			});
			pr.scenario({
				prs: {
					12: { view: prView({ headRefOid: newHead, baseRefName: "develop" }) },
				},
			});
			const checked = await s.checkHead();
			expect(checked.head).toMatchObject({ oid: newHead, mergeBase: newHead });
			const after = await settled(s, 1, { head: newHead });
			expect(after.toRevision).not.toBe(before.toRevision);
			expect(after.files).toEqual([]);
			const view = await s.viewHead(newHead);
			expect(view.revision).toBe(after.toRevision);
			expect(view.files).toEqual([]);
		});

		it("the base taking in the PR's first commit under the same head moves the merge base; a mark starts PS2 on it", async () => {
			const first = pr.head();
			const view = (baseRefOid: string) =>
				pr.scenario({
					prs: {
						12: {
							view: prView({
								headRefOid: pr.head(),
								baseRefName: "main",
								baseRefOid,
							}),
						},
					},
				});
			const h2 = pr.moveHead({ "later.txt": "later\n" });
			view(pr.mergeBase);
			const s = await Session.open(pr.arg, process.cwd());
			const ps1 = s.snapshot();
			expect(ps1.base).toBe(pr.mergeBase);
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			// main takes in the PR's first commit (same sha); the head stays.
			pr.moveMain(first);
			view(first);
			const checked = await s.checkHead();
			expect(checked).toMatchObject({
				headMoved: false,
				snapshotHead: h2,
				head: { oid: h2, mergeBase: first, baseBranch: "main", commits: 0 },
			});
			const clone = clonePath("acme", "widget");
			const tracking = () =>
				execFileSync(
					"git",
					["-C", clone, "rev-parse", "refs/remotes/origin/main"],
					{ env: testGitEnv(), encoding: "utf8" },
				).trim();
			expect(tracking()).toBe(first);
			// Once per triple: main moves on the origin only (GitHub still
			// reports the same base oid), and nothing is fetched again.
			pr.moveMain(h2);
			await s.checkHead();
			expect(tracking()).toBe(first);
			expect(s.info().head).toMatchObject({ mergeBase: first });
			const answer = await settled(s, 1, { head: h2 });
			// PS1's first commit is in the base now: only later.txt is the PR's.
			// It is unchanged since PS1 (never marked there): the full diff's
			// to read, nothing of the since view's (CAR-444).
			expect(kinds(answer)).toEqual({ "later.txt": ["new"] });
			expect(answer.toRead).toEqual({ files: 0, clusters: 0 });
			const viewed = await s.viewHead(h2);
			expect(viewed.revision).toBe(answer.toRevision);
			expect(viewed.revision).not.toBe(ps1.revision);
			const later = viewed.files.find((f) => f.path === "later.txt");
			const laterKey = later?.clusters[0]?.key;
			if (!laterKey) throw new Error("no cluster in later.txt");
			const after = await s.setStates(viewed.revision, [
				{ key: laterKey, state: "reviewed" },
			]);
			expect(after.patchset).toBe(2);
			expect(s.info().patchsets.map((p) => [p.number, p.mergeBase])).toEqual([
				[1, pr.mergeBase],
				[2, first],
			]);
		});

		it("L2: a thread on a head two kept snapshots share goes to the patch set's: read-only", async () => {
			withThreads();
			const s = await Session.open(pr.arg, process.cwd());
			await s.overview(0);
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			const view = await s.viewHead(newHead);
			const laterKey = view.files.find((f) => f.path === "later.txt")
				?.clusters[0]?.key;
			if (!laterKey) throw new Error("no cluster in later.txt");
			await s.setStates(view.revision, [{ key: laterKey, state: "reviewed" }]);
			// Back on PS1's head with the base retargeted to it: another
			// snapshot with that head, kept after the patch set's.
			execFileSync("git", ["branch", "develop", ps1.head], {
				cwd: pr.repo.path,
				env: testGitEnv(),
			});
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: ps1.head, baseRefName: "develop" }),
						graphql: { reviewThreads: [thread()], reviews: [] },
					},
				},
			});
			await s.checkHead();
			const viewed = await s.viewHead(ps1.head);
			expect(viewed.revision).not.toBe(ps1.revision);
			expect(s.info().patchsets).toHaveLength(2);
			const refused = await s
				.startThread({
					clientId: "n9",
					body: "Late",
					attemptedAt: now(),
					retry: false,
					path: "a.txt",
					commit: ps1.head,
					subject: "file",
				})
				.then(
					() => null,
					(e: unknown) => e,
				);
			expect(refused).toMatchObject({ code: "stale" });
			expect(s.info().patchsets).toHaveLength(2);
		});

		it("S7: each patch set keeps its own base branch; after a retarget PS1 still says main, PS2 the new base", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			await s.overview(0);
			const ps1 = s.snapshot();
			await s.setStates(ps1.revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			// Retargeted to develop (at main's tip), then a push.
			execFileSync("git", ["branch", "develop", pr.mergeBase], {
				cwd: pr.repo.path,
				env: testGitEnv(),
			});
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: newHead, baseRefName: "develop" }),
						graphql: { reviewThreads: [], reviews: [] },
					},
				},
			});
			await s.checkHead();
			const view = await s.viewHead(newHead);
			const laterKey = view.files.find((f) => f.path === "later.txt")
				?.clusters[0]?.key;
			if (!laterKey) throw new Error("no cluster in later.txt");
			await s.setStates(view.revision, [{ key: laterKey, state: "reviewed" }]);
			expect(s.info().patchsets.map((p) => [p.number, p.baseBranch])).toEqual([
				[1, "main"],
				[2, "develop"],
			]);
			const again = await Session.open(pr.arg, process.cwd());
			expect(again.info().patchsets.map((p) => p.baseBranch)).toEqual([
				"main",
				"develop",
			]);
		});

		it("checkHead compares the triple: the same head costs no fetch; a base branch change fetches once and reports the merge base", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const clone = clonePath("acme", "widget");
			const git = (...args: string[]) =>
				execFileSync("git", ["-C", clone, ...args], {
					env: testGitEnv(),
					encoding: "utf8",
				}).trim();
			const origin = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: pr.repo.path,
					env: testGitEnv(),
					encoding: "utf8",
				}).trim();
			// main moves on without the merge base changing (S2).
			origin("checkout", "--quiet", "main");
			writeFileSync(join(pr.repo.path, "x.txt"), "x\n");
			origin("add", "--all");
			origin("commit", "--quiet", "-m", "base: x.txt");
			const mainNow = origin("rev-parse", "HEAD");
			expect((await s.checkHead()).head).toEqual({
				oid: pr.head(),
				mergeBase: pr.mergeBase,
				baseBranch: "main",
				commits: 0,
			});
			expect(git("rev-parse", "refs/remotes/origin/main")).toBe(pr.mergeBase);
			// Retargeted (S7): the new base branch is fetched, the merge base moves.
			origin("branch", "develop", pr.head());
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "develop" }),
					},
				},
			});
			expect((await s.checkHead()).head).toEqual({
				oid: pr.head(),
				mergeBase: pr.head(),
				baseBranch: "develop",
				commits: 0,
			});
			expect(git("rev-parse", "refs/remotes/origin/develop")).toBe(pr.head());
			// The same pair again: nothing fetched (develop moved on the origin only).
			origin("update-ref", "refs/heads/develop", mainNow);
			await s.checkHead();
			expect(git("rev-parse", "refs/remotes/origin/develop")).toBe(pr.head());
			// A merged PR reports no head.
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							state: "MERGED",
						}),
					},
				},
			});
			expect((await s.checkHead()).head).toBeNull();
		});
	});

	describe("agent", () => {
		let fake: ReturnType<typeof useFakeAcp>;
		beforeEach(() => {
			fake = useFakeAcp(pr.repo.path, {
				agent: { name: "fake-acp", version: "1.0.0" },
				hold: ["initialize"],
			});
		});
		afterEach(() => {
			fake.restore();
			setServerMcp(null);
		});

		/** crb's /mcp for session `s` alone, where its spawned agent attaches. */
		const serveMcp = async (s: Session) => {
			const app = Fastify();
			registerMcp(app, {
				registry: {
					get: async () => s,
					peek: () => s,
					touch: () => {},
				} as unknown as SessionRegistry,
				reviews: async () => [],
				accessKey: null,
				baseUrl: () => "http://127.0.0.1",
				joinedOnDisk: () => false,
			});
			await app.listen({ port: 0, host: "127.0.0.1" });
			const address = app.server.address();
			if (!address || typeof address === "string") throw new Error("no port");
			setServerMcp({ url: `http://127.0.0.1:${address.port}/mcp`, key: null });
			return app;
		};

		it("a --viewer session has no agent host; an as-of one neither", async () => {
			const theirs = await Session.open(pr.arg, process.cwd(), () => {}, {
				viewer: "someone-else",
			});
			expect(theirs.agent).toBeNull();
			const mine = await Session.open(pr.arg, process.cwd());
			expect(mine.agent).not.toBeNull();
		});

		it("agentPlacements traces each agent thread into a patch set or a head; an unknown patch set is a RangeError", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const host = s.agent;
			if (!host) throw new Error("no agent");
			await s.setStates((await s.review()).revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			const h1 = pr.head();
			await host.open({
				clientId: "q1",
				text: "Why?",
				span: {
					subject: "line",
					path: "a.txt",
					commit: h1,
					side: "RIGHT",
					line: 2,
					startSide: "RIGHT",
					startLine: 2,
				},
			});
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			lines[1] = "line 2 changed";
			lines[25] = "line 26 changed";
			const h2 = pr.moveHead({
				"a.txt": `top 1\ntop 2\n${lines.join("\n")}\n`,
			});
			const ps1 = (await s.reviewAt(1)).revision;
			const onHead = await s.agentPlacements(host, { head: h2 });
			expect(onHead.revision).toBe((await s.viewHead(h2)).revision);
			expect(onHead.revision).not.toBe(ps1);
			expect(onHead.threads).toEqual([
				{
					id: expect.any(String),
					placement: {
						kind: "placed",
						anchor: {
							path: "a.txt",
							startSide: "RIGHT",
							startLine: 4,
							side: "RIGHT",
							line: 4,
						},
						changed: false,
					},
				},
			]);
			const onPs1 = await s.agentPlacements(host, { patchset: 1 });
			expect(onPs1.revision).toBe(ps1);
			expect(onPs1.threads[0]?.placement).toMatchObject({
				kind: "placed",
				anchor: { line: 2 },
			});
			await expect(s.agentPlacements(host, { patchset: 9 })).rejects.toThrow(
				RangeError,
			);
			await s.close();
		});

		/** An approved outside join of session `s`'s agent host: its token. */
		const joinAgent = async (host: NonNullable<Session["agent"]>) => {
			const { request } = host.join.request({
				name: "carbonless · main",
				machine: "devbox",
				harness: "cc 2.1",
			});
			await host.join.answer(request, true);
			return ((await host.join.outcome(request, 0)) as { token: string }).token;
		};
		/** A RIGHT line anchor on a.txt at `commit`. */
		const onA = (commit: string, line: number) =>
			({
				subject: "line",
				path: "a.txt",
				commit,
				side: "RIGHT",
				line,
				startSide: "RIGHT",
				startLine: line,
			}) as const;
		/** The question, its answer, a follow-up: both questions. */
		const askTwice = async (
			host: NonNullable<Session["agent"]>,
			token: string,
			thread: string,
		) => {
			const q1 = await host.sessionNext(token);
			expect(q1?.thread).toBe(thread);
			await host.sessionReply(token, {
				thread,
				replyTo: q1?.replyTo as string,
				text: "Because.",
			});
			await host.message(thread, { clientId: "q2", text: "And now?" });
			const q2 = await host.sessionNext(token);
			expect(q2?.thread).toBe(thread);
			return [q1, q2] as const;
		};
		const originGit = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: pr.repo.path,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		/** A commit on origin with a.txt as `text` on `parent`'s tree. */
		const commitOnOrigin = (parent: string, text: string, msg: string) => {
			const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
				cwd: pr.repo.path,
				encoding: "utf8",
				env: testGitEnv(),
				input: text,
			}).trim();
			const entries = originGit("ls-tree", parent)
				.split("\n")
				.filter((l) => !l.endsWith("\ta.txt"));
			const tree = execFileSync("git", ["mktree"], {
				cwd: pr.repo.path,
				encoding: "utf8",
				env: testGitEnv(),
				input: `${[...entries, `100644 blob ${blob}\ta.txt`].join("\n")}\n`,
			}).trim();
			return originGit("commit-tree", tree, "-p", parent, "-m", msg);
		};
		const numbered = (edit: (lines: string[]) => void) => {
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			edit(lines);
			return `${lines.join("\n")}\n`;
		};
		/** A session's patch sets and where it is (not the counts filled in later). */
		const where = (s: Session) => ({
			patchset: s.info().patchset,
			patchsets: s.info().patchsets.map((p) => ({
				number: p.number,
				head: p.head,
				mergeBase: p.mergeBase,
				revision: p.revision,
			})),
			revision: s.snapshot().revision,
		});
		const inClone = (oid: string) => {
			try {
				execFileSync("git", ["cat-file", "-e", `${oid}^{commit}`], {
					cwd: clonePath("acme", "widget"),
					env: testGitEnv(),
					stdio: "ignore",
				});
				return true;
			} catch {
				return false;
			}
		};

		it("a follow-up in a conversation opened on patch set 1 gets patch set 1's hunk, after patch set 2 moved and changed its line and crb restarted (CAR-53)", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const host = s.agent;
			if (!host) throw new Error("no agent");
			await s.setStates((await s.review()).revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			const h1 = pr.head();
			const x = await host.open({
				clientId: "q1",
				text: "Why?",
				span: {
					subject: "line",
					path: "a.txt",
					commit: h1,
					side: "RIGHT",
					line: 2,
					startSide: "RIGHT",
					startLine: 2,
				},
			});
			// Patch set 2: two lines on top, line 2 changed again.
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			lines[1] = "line 2 changed again";
			lines[25] = "line 26 changed";
			const h2 = pr.moveHead({
				"a.txt": `top 1\ntop 2\n${lines.join("\n")}\n`,
			});
			await s.checkHead();
			const v2 = await s.viewHead(h2);
			const key = v2.files[0]?.clusters[0]?.key;
			if (!key) throw new Error("no cluster");
			await s.setStates(v2.revision, [{ key, state: "reviewed" }]);
			expect(s.info().patchset).toBe(2);
			await s.close();
			// A new server: patch set 1's snapshot isn't kept any more.
			const s2 = await Session.open(pr.arg, process.cwd());
			expect(s2.snapshot().head).toBe(h2);
			const agent = s2.agent;
			if (!agent) throw new Error("no agent");
			const before = where(s2);
			const [q1, q2] = await askTwice(agent, await joinAgent(agent), x.id);
			for (const q of [q1, q2]) {
				expect(q?.hunk?.split("\n")).toEqual([
					"@@ -1,5 +1,5 @@",
					" line 1",
					"-line 2",
					"+line 2 changed",
					" line 3",
					" line 4",
					" line 5",
				]);
				expect(q?.envelope).toMatchObject({
					thread: { anchor: { commit: h1, line: 2 } },
				});
			}
			// The agent's read built no snapshot and started nothing: the
			// session is where it was, and a write still lands on PS2.
			expect(where(s2)).toEqual(before);
			await expect(s2.reviewAt(2)).resolves.toMatchObject({
				revision: before.revision,
			});
			await s2.close();
		});

		it("after a rebase, a conversation on a viewed head no patch set has gets that head's own diff (its merge base with the base branch), and a mark there still starts the patch set on it (CAR-53)", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const host = s.agent;
			if (!host) throw new Error("no agent");
			await s.setStates((await s.review()).revision, [
				{ key: firstKey(s), state: "reviewed" },
			]);
			// main moves (line 6), the PR is rebased onto it: H2, merge base M2.
			const m2 = commitOnOrigin(
				pr.mergeBase,
				numbered((l) => {
					l[5] = "line 6 from main";
				}),
				"main moves",
			);
			pr.moveMain(m2);
			const h2 = commitOnOrigin(
				m2,
				numbered((l) => {
					l[1] = "line 2 rebased";
					l[5] = "line 6 from main";
					l[25] = "line 26 changed";
				}),
				"PR rebased",
			);
			originGit("update-ref", "refs/pull/12/head", h2);
			pr.scenario({
				prs: {
					12: { view: prView({ headRefOid: h2, baseRefName: "main" }) },
				},
			});
			await s.checkHead();
			const viewed = await s.viewHead(h2);
			const x = await host.open({
				clientId: "q1",
				text: "Why?",
				span: onA(h2, 2),
			});
			const before = where(s);
			const [q1, q2] = await askTwice(host, await joinAgent(host), x.id);
			for (const q of [q1, q2]) {
				// M2..H2, as the page showed it: main's line 6 is context, not
				// a change of the PR's (M1..H2 would show it removed and added).
				expect(q?.hunk?.split("\n")).toEqual([
					"@@ -1,5 +1,5 @@",
					" line 1",
					"-line 2",
					"+line 2 rebased",
					" line 3",
					" line 4",
					" line 5",
				]);
			}
			expect(where(s)).toEqual(before);
			// A mark on the viewed head starts patch set 2 on M2..H2.
			const key = viewed.files.find((f) => f.path === "a.txt")?.clusters[0]
				?.key;
			if (!key) throw new Error("no cluster");
			await s.setStates(viewed.revision, [{ key, state: "reviewed" }]);
			expect(s.info().patchsets.at(-1)).toMatchObject({
				number: 2,
				head: h2,
				mergeBase: m2,
			});
			await s.close();
		});

		/** A commit on origin with a.txt as `text` on `parents[0]`'s tree. */
		const commitWithParents = (
			parents: string[],
			text: string,
			msg: string,
		) => {
			const [first, ...rest] = parents;
			if (!first) throw new Error("no parent");
			const one = commitOnOrigin(first, text, msg);
			if (rest.length === 0) return one;
			const tree = originGit("rev-parse", `${one}^{tree}`);
			return originGit(
				"commit-tree",
				tree,
				...parents.flatMap((p) => ["-p", p]),
				"-m",
				msg,
			);
		};

		it.each([
			["a rebase onto the moved base", "rebase"],
			["a merge of the moved base into the PR", "merge"],
		] as const)(
			"after %s, a removed line on a viewed head nobody marked names that head's own merge base, in next, threads, the code window, a view and file (CAR-315)",
			async (_, how) => {
				const s = await Session.open(pr.arg, process.cwd());
				const host = s.agent;
				if (!host) throw new Error("no agent");
				await s.setStates((await s.review()).revision, [
					{ key: firstKey(s), state: "reviewed" },
				]);
				const h1 = pr.head();
				const m1 = pr.mergeBase;
				// main moves (line 6); the PR takes it: H2, merge base M2.
				const m2 = commitOnOrigin(
					m1,
					numbered((l) => {
						l[5] = "line 6 from main";
					}),
					"main moves",
				);
				pr.moveMain(m2);
				const h2 = commitWithParents(
					how === "rebase" ? [m2] : [h1, m2],
					numbered((l) => {
						l[1] = "line 2 rebased";
						l[5] = "line 6 from main";
						l[25] = "line 26 changed";
					}),
					"PR takes main",
				);
				originGit("update-ref", "refs/pull/12/head", h2);
				pr.scenario({
					prs: {
						12: { view: prView({ headRefOid: h2, baseRefName: "main" }) },
					},
				});
				await s.checkHead();
				await s.viewHead(h2);
				// The review's own merge base is still M1: H2 is no patch set.
				expect(s.snapshot().base).toBe(m1);
				expect(s.info().patchsets.map((p) => p.head)).not.toContain(h2);
				const x = await host.open({
					clientId: "q1",
					text: "Why removed?",
					span: { ...onA(h2, 2), side: "LEFT", startSide: "LEFT" },
					view: { target: { head: h2 }, from: { branch: true } },
				});
				// The view stored with the question: M2..H2, as the page showed it.
				expect(x.messages[0]?.view).toMatchObject({ left: m2, base: m2 });
				const token = await joinAgent(host);
				const q = await host.sessionNext(token);
				expect(q?.thread).toBe(x.id);
				expect(q?.envelope).toMatchObject({
					thread: { anchor: { commit: m2, side: "LEFT", line: 2 } },
				});
				// The file the anchor names is M2's: line 6 is main's.
				expect(q?.anchoredFile?.commit).toBe(m2);
				expect(q?.anchoredFile?.text).toContain("line 6 from main");
				expect(q?.hunk?.split("\n")).toContain("-line 2");
				const listed = (await host.sessionThreads(token)).find(
					(t) => t.id === x.id,
				);
				expect(listed?.anchor).toMatchObject({ commit: m2, side: "LEFT" });
				// The page builds no code window here yet (threadCode's tip
				// check compares the snapshot's merge base, M1; a follow-up
				// ticket). When it does, this fails: assert its anchor names M2
				// (host.test covers that mapping).
				expect(listed?.code).toBeUndefined();
				// The agent may read the commit it was told.
				await expect(
					host.sessionFile(token, { path: "a.txt", commit: m2 }),
				).resolves.toMatchObject({ commit: m2 });
				await s.close();
			},
		);

		it("a removed line on a head whose merge base can't be read says so, never the review's merge base (CAR-315)", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const host = s.agent;
			if (!host) throw new Error("no agent");
			const gone = "7".repeat(40);
			const y = await host.open({
				clientId: "q1",
				text: "And this?",
				span: { ...onA(gone, 2), side: "LEFT", startSide: "LEFT" },
			});
			const token = await joinAgent(host);
			const q = await host.sessionNext(token);
			expect(q?.thread).toBe(y.id);
			const envelope = q?.envelope as {
				thread: { anchor: { commit: string } };
				notice?: string;
			};
			expect(envelope.thread.anchor.commit).not.toBe(pr.mergeBase);
			expect(envelope.thread.anchor.commit).toBe("");
			expect(envelope.notice).toContain(
				`The merge base of ${gone} can't be read now`,
			);
			expect(q?.anchoredFile).toBeNull();
			const listed = (await host.sessionThreads(token)).find(
				(t) => t.id === y.id,
			);
			expect(listed?.anchor).toMatchObject({ commit: "" });
			await s.close();
		});

		it("a conversation on a commit a force-push dropped, missing from crb's clone: fetched by OID for its hunk; one that can't be fetched gives the notice and no hunk (CAR-53)", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const host = s.agent;
			if (!host) throw new Error("no agent");
			// Pushed and force-pushed away before crb ever fetched it: only
			// origin has it, by OID (GitHub keeps it).
			const dropped = commitOnOrigin(
				pr.mergeBase,
				numbered((l) => {
					l[1] = "line 2 then";
				}),
				"dropped",
			);
			originGit("update-ref", "refs/keep/dropped", dropped);
			originGit("config", "uploadpack.allowAnySHA1InWant", "true");
			expect(inClone(dropped)).toBe(false);
			const x = await host.open({
				clientId: "q1",
				text: "Why?",
				span: onA(dropped, 2),
			});
			const token = await joinAgent(host);
			const [q1, q2] = await askTwice(host, token, x.id);
			for (const q of [q1, q2]) {
				expect(q?.hunk?.split("\n")).toEqual([
					"@@ -1,5 +1,5 @@",
					" line 1",
					"-line 2",
					"+line 2 then",
					" line 3",
					" line 4",
					" line 5",
				]);
			}
			expect(inClone(dropped)).toBe(true);
			await host.sessionReply(token, {
				thread: x.id,
				replyTo: q2?.replyTo as string,
				text: "Done.",
			});

			// GitHub doesn't have this one: the notice, no hunk, never the
			// PR's current code; the follow-up doesn't fetch again.
			const gone = "7".repeat(40);
			const y = await host.open({
				clientId: "q3",
				text: "And this?",
				span: onA(gone, 2),
			});
			const r1 = await host.sessionNext(token);
			expect(r1?.thread).toBe(y.id);
			expect(r1?.hunk).toBeNull();
			const notice = (r1?.envelope as { notice?: string } | undefined)?.notice;
			expect(notice).toContain(
				`The diff this conversation was opened on (a.txt, its merge base..${gone}) can't be read now (commit ${gone} is not in crb's clone and can't be fetched)`,
			);
			await host.sessionReply(token, {
				thread: y.id,
				replyTo: r1?.replyTo as string,
				text: "Can't see it.",
			});
			await host.message(y.id, { clientId: "q4", text: "Try again?" });
			const r2 = await host.sessionNext(token);
			expect(r2?.hunk).toBeNull();
			expect(
				(r2?.envelope as { notice?: string } | undefined)?.notice,
			).toContain(`commit ${gone} can't be fetched (tried just now)`);
			await s.close();
		});

		it("a thread turn, a suggestion included, never resolves, replies to or writes to the GitHub thread", async () => {
			writeAcpScenario(pr.repo.path, {
				agent: { name: "fake-acp", version: "1.0.0" },
				answers: [{ text: "Fixed in the viewed head.\n[suggest-resolve]" }],
			});
			const head = pr.head();
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: head, baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									threadComment({
										login: "octo-author",
										text: "<!-- hidden -->Is line 2 right?",
										commit: head,
									}),
								]),
							],
						},
					},
				},
			});
			const writes = (
				[
					"setThreadResolved",
					"replyToThread",
					"editThreadComment",
					"deleteThreadComment",
				] as const
			).map((m) => vi.spyOn(Session.prototype, m));
			try {
				const s = await Session.open(pr.arg, process.cwd());
				const mcp = await serveMcp(s);
				const host = s.agent;
				if (!host) throw new Error("no agent");
				// The reviewer's Spawn: nothing starts by itself.
				await host.startAcp();
				const { readId } = await s.overview();
				const [rt] = (await s.threads(readId, "summary")).threads;
				if (!rt) throw new Error("no thread");
				await host.open({
					clientId: "q1",
					text: "Is it fixed?",
					thread: rt.id,
					view: { target: { head }, from: { branch: true } },
				});
				await vi.waitFor(
					async () =>
						expect((await host.threads())[0]?.messages).toHaveLength(2),
					{ timeout: 20_000, interval: 20 },
				);
				const [t] = await host.threads();
				expect(t?.messages[1]).toMatchObject({
					by: "ai",
					text: "Fixed in the viewed head.",
					suggests: "resolve",
					agent: { via: "acp" },
				});
				// The question came through next, never in a prompt.
				const next = acpLog(fake.log).find((e) => e.method === "mcp/next")
					?.response as { value: { envelope: Record<string, unknown> } };
				const env = next.value.envelope as {
					messages: { author: unknown }[];
				};
				expect(env).toMatchObject({
					kind: "github_thread_conversation",
					current: head,
					view: { right: head, left: pr.mergeBase },
					github: {
						path: "a.txt",
						openedOn: head,
						resolved: false,
						comments: [
							{
								author: { login: "octo-author", role: "pr_author" },
								body: "Is line 2 right?",
							},
						],
					},
					placement: { kind: "placed" },
				});
				expect(env.messages[0]?.author).toEqual({
					login: "octo-cat",
					role: "reviewer",
				});
				// The suggestion is data: nothing wrote to GitHub's thread.
				for (const w of writes) expect(w).not.toHaveBeenCalled();
				expect(pr.ghLog()).not.toMatch(
					/-X (POST|PATCH|PUT|DELETE)|--method|resolveReviewThread|unresolveReviewThread|addPullRequestReview|mutation/,
				);
				expect(t?.resolved).toBe(false);
				await s.close();
				await mcp.close();
			} finally {
				for (const w of writes) w.mockRestore();
			}
		});

		it("close() closes the host (checkout removed)", async () => {
			const s = await Session.open(pr.arg, process.cwd());
			const mcp = await serveMcp(s);
			const host = s.agent;
			if (!host) throw new Error("no agent");
			// The reviewer's Spawn: nothing starts by itself.
			await host.startAcp();
			await vi.waitFor(
				async () => expect((await host.status()).state).toBe("starting"),
				{ timeout: 20_000, interval: 20 },
			);
			releaseAcp(fake.scenario, "initialize");
			await vi.waitFor(
				async () =>
					expect(await host.status()).toMatchObject({
						state: "ready",
						via: "acp",
					}),
				{ timeout: 20_000, interval: 20 },
			);
			const tree = join(agentsDir(), s.id, "tree");
			expect(git(tree, "rev-parse", "HEAD")).toBe(pr.head());
			const pid = acpLog(fake.log)[0]?.pid as number;
			await s.close();
			expect(() => readFileSync(join(tree, "a.txt"))).toThrow();
			expect(() => process.kill(pid, 0)).toThrow();
			expect((await host.status()).state).toBe("off");
			await mcp.close();
		});
	});
});
