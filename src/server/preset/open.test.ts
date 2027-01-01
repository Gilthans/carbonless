import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	prView,
	reviewThread,
	threadComment,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import { countSpawns } from "../../../test/spawn-count.js";
import { dimension } from "../../../test/triage.js";
import type { PresetFile } from "../../shared/preset/file.js";
import { resolveMark } from "../../shared/preset/marks.js";
import { resolveSinceMark } from "../../shared/preset/sinceMarks.js";
import { closeCatFiles } from "../catFile.js";
import { clonePath } from "../clone.js";
import { runGit } from "../git.js";
import { SessionRegistry } from "../registry.js";
import { ReopenReads } from "../reopenReads.js";
import { RefStore } from "../review/refStore.js";
import { ReviewService } from "../review/reviews.js";
import { Session } from "../session.js";
import type { SetTriageInput } from "../triage/review.js";
import { applyPreset, applyTestHooks, presetApplying } from "./apply.js";
import { presetTestHooks } from "./fetch.js";
import { presetApplies } from "./open.js";

vi.setConfig(GIT_TEST_TIMEOUTS);

const MARKER = "<!-- crb-preset: crb-preset/demo -->";
let pr: PrFixture;
let heads: [string, string];

const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: pr.repo.path,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

/** The preset branch in the fake GitHub repo: `file` pinned by `parents`. */
function presetBranch(file: unknown, parents: string[]): string {
	const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
		cwd: pr.repo.path,
		input: JSON.stringify(file),
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();
	const tree = execFileSync("git", ["mktree"], {
		cwd: pr.repo.path,
		input: `100644 blob ${blob}\tcrb-preset.json\n`,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();
	const commit = git(
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"commit-tree",
		tree,
		...parents.flatMap((p) => ["-p", p]),
		"-m",
		"preset",
	);
	git("update-ref", "refs/heads/crb-preset/demo", commit);
	return commit;
}

const good = () => ({
	v: 1,
	patchsets: [
		{
			head: heads[0],
			base: pr.mergeBase,
			marks: [{ do: "review-remaining", file: "new.txt" }],
		},
		{ head: heads[1], base: pr.mergeBase, marks: [] },
	],
});

const withBody = (body: string, state = "OPEN", head = pr.head()) =>
	pr.scenario({
		prs: {
			12: {
				view: prView({
					headRefOid: head,
					baseRefName: "main",
					body,
					state,
				}),
			},
		},
	});

beforeEach(() => {
	pr = createPrFixture();
	const first = pr.head();
	const second = pr.moveHead({ "later.txt": "later\n" });
	heads = [first, second];
	withBody(`A case.\n\n${MARKER}`);
	presetTestHooks.repos = ["acme/widget"];
});
afterEach(async () => {
	presetTestHooks.repos = [];
	await pr.cleanup();
});

const progressTip = async (s: Session) =>
	runGit(clonePath("acme", "widget"), [
		"rev-parse",
		`refs/crb/reviews/${s.id}/reviewers/octo-cat/progress`,
	]);

describe("a preset on open (CAR-334)", () => {
	it("applies on an allowed repo: the reviewer opens on its last patch set", async () => {
		const commit = presetBranch(good(), [...heads, pr.mergeBase]);
		const s = await Session.open(pr.arg, process.cwd());
		const info = s.info();
		expect(info.patchsets.map((p) => p.head)).toEqual(heads);
		expect(info.patchset).toBe(2);
		expect(info.preset).toMatchObject({
			name: "demo",
			state: "applied",
			commit: commit.slice(0, 7),
			patchsets: { applied: 2, of: 2 },
			changed: false,
			dropped: [],
			error: null,
		});
	});

	it("ignores the marker on a repo off the list, fetching nothing", async () => {
		presetBranch(good(), [...heads, pr.mergeBase]);
		presetTestHooks.repos = [];
		const spawns = countSpawns();
		let s: Session;
		try {
			s = await Session.open(pr.arg, process.cwd());
		} finally {
			spawns.stop();
		}
		expect(s.info().preset).toBeUndefined();
		expect(s.info().patchsets).toEqual([]);
		expect(spawns.calls.filter((c) => /ls-remote|crb-preset/.test(c))).toEqual(
			[],
		);
	});

	it("never counts on another view of the PR (--as-of, --head, an old review) or a PR that's over", async () => {
		const marker = { name: "crb-preset/demo" };
		const at = { marker, owner: "acme", repo: "widget" };
		expect(await presetApplies({ ...at, open: true, ownView: true })).toBe(
			true,
		);
		expect(await presetApplies({ ...at, open: true, ownView: false })).toBe(
			false,
		);
		expect(await presetApplies({ ...at, open: false, ownView: true })).toBe(
			false,
		);
		expect(
			await presetApplies({
				...at,
				marker: undefined,
				open: true,
				ownView: true,
			}),
		).toBe(false);
	});

	it("a second fresh crb (its own clone) opens on the same patch sets and marks", async () => {
		presetBranch(good(), [...heads, pr.mergeBase]);
		const first = await Session.open(pr.arg, process.cwd());
		const a = await first.review();
		await Session.closeAll();
		const saved = process.env.XDG_CACHE_HOME;
		const fresh = mkdtempSync(join(tmpdir(), "crb-fresh-"));
		process.env.XDG_CACHE_HOME = fresh;
		try {
			const second = await Session.open(pr.arg, process.cwd());
			expect(second.info().patchsets.map((p) => p.head)).toEqual(heads);
			expect((await second.review()).progress).toEqual(a.progress);
			await Session.closeAll();
		} finally {
			process.env.XDG_CACHE_HOME = saved;
			await closeCatFiles();
			rmSync(fresh, { recursive: true, force: true });
		}
	});

	it("a broken preset opens as a plain PR that says why", async () => {
		const [, second] = heads;
		// PS2's head isn't pinned by the preset commit.
		presetBranch(good(), [heads[0], pr.mergeBase]);
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.info().patchsets).toEqual([]);
		expect(s.info().preset).toMatchObject({
			state: "error",
			error: `commit ${second.slice(0, 7)} not found`,
		});
	});

	it("a second open doesn't apply it again; a mark makes it changed", async () => {
		presetBranch(good(), [...heads, pr.mergeBase]);
		const s = await Session.open(pr.arg, process.cwd());
		const tip = await progressTip(s);
		await Session.closeAll();
		const again = await Session.open(pr.arg, process.cwd());
		expect(await progressTip(again)).toBe(tip);
		expect(again.info().preset?.changed).toBe(false);
		const key = again.snapshot().files.find((f) => f.path === "a.txt")
			?.clusters[0]?.key as string;
		await again.setStates(again.snapshot().revision, [
			{ key, state: "reviewed" },
		]);
		expect(again.info().preset?.changed).toBe(true);
	});

	it("Try again applies once the branch is fixed", async () => {
		presetBranch(good(), [heads[0], pr.mergeBase]);
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.info().preset?.state).toBe("error");
		presetBranch(good(), [...heads, pr.mergeBase]);
		const info = await s.retryPreset();
		expect(info.preset).toMatchObject({ state: "applied" });
		expect(info.patchset).toBe(2);
		expect(s.snapshot().head).toBe(heads[1]);
	});

	it("a merged PR with a marker and no review opens (CAR-527), its preset not applied", async () => {
		presetBranch(good(), [...heads, pr.mergeBase]);
		withBody(MARKER, "MERGED");
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.info()).toMatchObject({
			patchset: null,
			patchsets: [],
			ended: { state: "MERGED" },
		});
	});

	describe("Reset to preset", () => {
		const firstOpen = async (s: Session) => ({
			heads: s.info().patchsets.map((p) => p.head),
			progress: (await s.review()).progress,
		});

		it("after a mark and a newer patch set, brings back exactly the first open's state; the old review stays", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			const fresh = await firstOpen(s);
			const oldId = s.id;
			const key = s.snapshot().files.find((f) => f.path === "a.txt")
				?.clusters[0]?.key as string;
			await s.setStates(s.snapshot().revision, [{ key, state: "reviewed" }]);
			const later = pr.moveHead({ "more.txt": "more\n" });
			withBody(MARKER);
			await s.refresh();
			const head = s.snapshot();
			expect(head.head).toBe(heads[1]);
			const oldTip = await progressTip(s);
			const { id } = await s.resetToPreset();
			expect(id).not.toBe(oldId);
			await Session.closeAll();
			const again = await Session.open(pr.arg, process.cwd());
			expect(again.id).toBe(id);
			expect(await firstOpen(again)).toEqual(fresh);
			expect(again.info().preset).toMatchObject({
				state: "applied",
				changed: false,
			});
			// The old review's progress is as it was.
			expect(
				await runGit(clonePath("acme", "widget"), [
					"rev-parse",
					`refs/crb/reviews/${oldId}/reviewers/octo-cat/progress`,
				]),
			).toBe(oldTip);
			void later;
		});

		it("writes nothing when the preset no longer loads", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			git("update-ref", "-d", "refs/heads/crb-preset/demo");
			await expect(s.resetToPreset()).rejects.toThrow(
				"preset branch not found",
			);
			await Session.closeAll();
			const again = await Session.open(pr.arg, process.cwd());
			expect(again.id).toBe(s.id);
		});

		it("two resets at once leave one new review, and both answer it", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			const [a, b] = await Promise.all([s.resetToPreset(), s.resetToPreset()]);
			expect(a.id).toBe(b.id);
			const reviews = (
				await runGit(clonePath("acme", "widget"), [
					"for-each-ref",
					"--format=%(refname)",
					"refs/crb/reviews/*/meta",
				])
			)
				.trim()
				.split("\n");
			expect(reviews).toHaveLength(2);
		});

		it("the old review opens read-only: a mark is refused", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			const oldId = s.id;
			await s.resetToPreset();
			await Session.closeAll();
			const old = await Session.open(pr.arg, process.cwd(), () => {}, {
				review: oldId,
			});
			expect(old.id).toBe(oldId);
			expect(old.writes()).toBe("old-review");
			const key = old.snapshot().files[0]?.clusters[0]?.key as string;
			await expect(
				old.setStates(old.snapshot().revision, [{ key, state: "reviewed" }]),
			).rejects.toThrow("read-only");
		});
	});

	describe("fix round 1", () => {
		const keyOf = (s: Session, path: string) =>
			s.snapshot().files.find((f) => f.path === path)?.clusters[0]
				?.key as string;

		it("S1: a review holding a preset's tags keeps its banner once the PR is closed or the marker is gone", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			await Session.open(pr.arg, process.cwd());
			await Session.closeAll();
			withBody("A case, no marker now.");
			const plain = await Session.open(pr.arg, process.cwd());
			expect(plain.info().preset).toMatchObject({
				state: "applied",
				name: "demo",
				actions: false,
			});
			await Session.closeAll();
			withBody(MARKER, "CLOSED");
			const closed = await Session.open(pr.arg, process.cwd());
			expect(closed.info().preset).toMatchObject({
				state: "applied",
				actions: false,
			});
			await expect(closed.resetToPreset()).rejects.toThrow();
		});

		it("S1/W1: the review a Reset replaced keeps its banner, names the current review, refuses marks", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			const oldId = s.id;
			const { id } = await s.resetToPreset();
			await Session.closeAll();
			const old = await Session.open(pr.arg, process.cwd(), () => {}, {
				review: oldId,
			});
			expect(old.info().preset).toMatchObject({
				state: "applied",
				actions: false,
				replacedBy: id,
			});
			expect(old.info().earlierReview).toEqual({ current: id });
		});

		it("S2: a Reset whose apply writes nothing leaves the lookup and drops its review", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			applyTestHooks.failAt = 1;
			try {
				await expect(s.resetToPreset()).rejects.toThrow();
			} finally {
				applyTestHooks.failAt = null;
			}
			const metas = (
				await runGit(clonePath("acme", "widget"), [
					"for-each-ref",
					"--format=%(refname)",
					"refs/crb/reviews/*/meta",
				])
			)
				.trim()
				.split("\n");
			expect(metas).toHaveLength(1);
			await Session.closeAll();
			expect((await Session.open(pr.arg, process.cwd())).id).toBe(s.id);
		});

		it("S5: a failure while marking the last patch set reads as applied in part", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			applyTestHooks.failMarksAt = 2;
			try {
				const s = await Session.open(pr.arg, process.cwd());
				expect(s.info().preset).toMatchObject({
					state: "applied",
					patchsets: { applied: 1, of: 2 },
				});
			} finally {
				applyTestHooks.failMarksAt = null;
			}
		});

		it("S7: viewing as someone else never applies, resets or retries", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd(), () => {}, {
				viewer: "someone-else",
			});
			expect(s.info().patchsets).toEqual([]);
			await expect(s.resetToPreset()).rejects.toThrow();
			await expect(s.retryPreset()).rejects.toThrow();
		});

		it("S8: --review of another PR's review is refused", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			await Session.open(pr.arg, process.cwd());
			const reviews = new ReviewService(
				new RefStore(clonePath("acme", "widget")),
			);
			const other = await reviews.findOrCreateReview(
				{
					owner: "acme",
					repo: "widget",
					number: 99,
					url: "https://github.com/acme/widget/pull/99",
					baseBranch: "main",
					headBranch: "x",
					headRepo: "acme/widget",
				},
				"octo-cat",
			);
			await Session.closeAll();
			await expect(
				Session.open(pr.arg, process.cwd(), () => {}, { review: other }),
			).rejects.toThrow();
		});

		it("S9: a mark sent to a session after its Reset is refused, never written to the old review", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			const tip = await progressTip(s);
			await s.resetToPreset();
			await expect(
				s.setStates(s.snapshot().revision, [
					{ key: keyOf(s, "a.txt"), state: "reviewed" },
				]),
			).rejects.toThrow("read-only");
			expect(await progressTip(s)).toBe(tip);
		});

		it("S15: a fork's PR never counts (its head repo isn't the base repo)", async () => {
			const marker = { name: "crb-preset/demo" };
			expect(
				await presetApplies({
					marker,
					owner: "acme",
					repo: "widget",
					headRepo: "fork/widget",
					open: true,
					ownView: true,
				}),
			).toBe(false);
		});

		it("S4: the registry closes the old session on Reset; the old id opens read-only, through a chain of resets", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const registry = new SessionRegistry();
			try {
				const { id: first } = await registry.open({ pr: pr.arg });
				const { id: second } = await registry.resetToPreset(first);
				const { id: third } = await registry.resetToPreset(second);
				expect(new Set([first, second, third]).size).toBe(3);
				expect((await registry.get(third)).writes()).toBe("on");
				const old = await registry.get(first);
				expect(old.id).toBe(first);
				expect(old.writes()).toBe("old-review");
				expect(old.info().earlierReview).toEqual({ current: third });
			} finally {
				await registry.closeAll();
			}
		});

		it("S14: the preset writes what a reviewer walking the case through the page's path writes", async () => {
			// The walk: PS1 on the first head, a since tick on the second.
			presetTestHooks.repos = [];
			withBody(MARKER, "OPEN", heads[0]);
			const s = await Session.open(pr.arg, process.cwd());
			const view1 = await s.review();
			const r1 = resolveMark(view1, {
				do: "review-remaining",
				file: "new.txt",
			});
			if (!("changes" in r1)) throw new Error(r1.dropped);
			await s.setStates(view1.revision, r1.changes);
			withBody(MARKER, "OPEN", heads[1]);
			await s.refresh();
			const view2 = await s.viewHead(heads[1]);
			const index = s.info().patchsets.length;
			expect(index).toBe(1);
			const later = view2.files.find((f) => f.path === "later.txt");
			const hunks = await s.interdiffHunks(
				1,
				view2.revision,
				later?.index as number,
			);
			const r2 = resolveSinceMark(
				{ path: "later.txt", hunks, clusters: later?.clusters ?? [] },
				{ do: "tick", since: 1, file: "later.txt", lines: ["later"] },
				view2.sinceMarks,
				"available",
			);
			if (!("changes" in r2)) throw new Error(r2.dropped);
			await s.setStates(view2.revision, r2.changes);
			// The preset of the same case, applied by Reset into a new review.
			const file = good();
			file.patchsets[1] = {
				head: heads[1],
				base: pr.mergeBase,
				marks: [
					{ do: "tick", since: 1, file: "later.txt", lines: ["later"] },
				] as never,
			};
			presetBranch(file, [...heads, pr.mergeBase]);
			presetTestHooks.repos = ["acme/widget"];
			await Session.closeAll();
			const again = await Session.open(pr.arg, process.cwd());
			const { id } = await again.resetToPreset();
			const reviews = new ReviewService(
				new RefStore(clonePath("acme", "widget")),
			);
			const norm = async (rid: string) =>
				(await reviews.progressEvents(rid, "octo-cat")).map(
					({ id: _id, ts: _ts, details: _d, ...rest }) => rest,
				);
			expect(await norm(id)).toEqual(await norm(again.id));
		});
	});

	describe("fix round 2", () => {
		it("R1: a failure before patch set 3's start leaves PS1 and PS2 whole: 2 of 3", async () => {
			const third = pr.moveHead({ "more.txt": "more\n" });
			withBody(MARKER);
			const file = good();
			file.patchsets.push({ head: third, base: pr.mergeBase, marks: [] });
			presetBranch(file, [...heads, third, pr.mergeBase]);
			applyTestHooks.failAt = 3;
			try {
				const s = await Session.open(pr.arg, process.cwd());
				expect(s.info().preset).toMatchObject({
					state: "applied",
					patchsets: { applied: 2, of: 3 },
				});
			} finally {
				applyTestHooks.failAt = null;
			}
		});

		it("R2: a deleted fork's PR never counts", async () => {
			expect(
				await presetApplies({
					marker: { name: "crb-preset/demo" },
					owner: "acme",
					repo: "widget",
					headRepo: null,
					open: true,
					ownView: true,
				}),
			).toBe(false);
		});

		it("R4: once reset away, the session writes nothing to GitHub either", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			expect(s.writes()).toBe("on");
			await s.resetToPreset();
			expect(s.writes()).toBe("old-review");
		});

		it("R5: a PR with no marker and no tags reads no reviewer list", async () => {
			withBody("plain");
			const spawns = countSpawns();
			try {
				const s = await Session.open(pr.arg, process.cwd());
				expect(s.info().preset).toBeUndefined();
			} finally {
				spawns.stop();
			}
			expect(
				spawns.calls.filter((c) => c.includes("reviewers/*/progress")),
			).toEqual([]);
		});

		it("Refresh reads the marker again: one added after the open counts", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			withBody("plain");
			const s = await Session.open(pr.arg, process.cwd());
			expect(s.info().preset).toBeUndefined();
			withBody(MARKER);
			expect((await s.refresh()).preset).toMatchObject({
				state: "available",
				actions: true,
			});
		});
	});

	describe("a preset's triage (CAR-604)", () => {
		const evidence = (title: string, sources: object[]) => ({
			id: "kept",
			title,
			details: "",
			sources,
		});
		const triage = (sources: object[] = [{ file: "new.txt" }]) => ({
			agent: "claude",
			analysis: {
				summary: "Adds a thing.",
				dimensions: [dimension("blast-radius", 4)],
				value: [evidence("Nothing else changes", sources)],
				safety: [],
				asks: [{ text: "Please add a test" }],
				recommendation: { path: "quick", reason: "It is small" },
			},
			edits: [
				{
					target: { kind: "dimension", id: "blast-radius" },
					field: "score",
					value: 2,
				},
			],
			path: "quick",
		});
		/** The preset with this triage on its last patch set. */
		const withTriage = (sources?: object[]) => {
			const file = good();
			return presetBranch(
				{
					...file,
					patchsets: file.patchsets.map((ps, i) =>
						i === 1 ? { ...ps, triage: triage(sources) } : ps,
					),
				},
				[...heads, pr.mergeBase],
			);
		};
		const read = async (s: Session) => {
			if (!s.triage) throw new Error("no triage");
			return s.triage.read();
		};
		const score = async (s: Session) =>
			(await read(s)).analysis?.dimensions[0]?.score.value;
		const setScore = async (s: Session, value: 1 | 2 | 3 | 4 | 5) =>
			s.triage?.edit({
				head: s.snapshot().head,
				analysis: (await read(s)).analysis?.id ?? null,
				target: { kind: "dimension", id: "blast-radius" },
				field: "score",
				value,
			});
		const later = async () => {
			await Session.closeAll();
			return Session.open(pr.arg, process.cwd());
		};

		it("a first open is triaged, with its edits and its path", async () => {
			withTriage();
			const s = await Session.open(pr.arg, process.cwd());
			expect(s.info().preset).toMatchObject({ changed: false, dropped: [] });
			expect(await read(s)).toMatchObject({
				landing: "files",
				path: { path: "quick", head: heads[1] },
				analysis: {
					agent: { name: "claude", version: "preset" },
					older: false,
					patchset: 2,
					dimensions: [{ score: { value: 2, by: "human", agent: 4 } }],
				},
			});
			// The marks are the preset's alone.
			expect((await s.review()).progress.lines.reviewed).toBe(1);
		});

		it("Reset brings it back as it was: a later edit, a path and an analysis are gone", async () => {
			withTriage();
			const s = await Session.open(pr.arg, process.cwd());
			await setScore(s, 5);
			// The banner offers Reset at once, and after a restart.
			expect(s.info().preset?.changed).toBe(true);
			const again = await later();
			expect(again.info().preset?.changed).toBe(true);
			expect(await score(again)).toBe(5);
			await again.triage?.recordPath(heads[1], "prepare");
			const { id } = await again.resetToPreset();
			const reset = await later();
			expect(reset.id).toBe(id);
			expect(reset.info().preset?.changed).toBe(false);
			expect(await read(reset)).toMatchObject({
				path: { path: "quick" },
				analysis: { dimensions: [{ score: { value: 2 } }] },
			});
		});

		it.each<[string, (s: Session) => Promise<unknown> | undefined]>([
			["a path", (s) => s.triage?.recordPath(heads[1], "prepare")],
			[
				"an analysis of the agent's",
				async (s) => {
					const { edits: _, path: __, agent: ___, ...sent } = triage();
					return s.triage?.set(
						{
							...(sent.analysis as unknown as SetTriageInput),
							value: [],
							head: heads[1],
							base: pr.mergeBase,
							dimensions: [dimension("blast-radius", 2)],
						},
						{ name: "claude", version: "1" },
					);
				},
			],
		])("%s makes it changed", async (_, change) => {
			withTriage();
			const s = await Session.open(pr.arg, process.cwd());
			await change(s);
			expect(s.info().preset?.changed).toBe(true);
			expect((await later()).info().preset?.changed).toBe(true);
		});

		it("Reset to a preset without one clears the review's own", async () => {
			presetBranch(good(), [...heads, pr.mergeBase]);
			const s = await Session.open(pr.arg, process.cwd());
			await s.triage?.recordPath(heads[1], "quick");
			expect(s.info().preset?.changed).toBe(true);
			await s.resetToPreset();
			expect(await read(await later())).toMatchObject({
				rev: "",
				landing: "overview",
				path: null,
				analysis: null,
			});
		});

		it("its sources are read from GitHub before the review is open: checks, the description, comments, artifacts", async () => {
			const artifact = (commit: string) => ({
				commit_oid: commit,
				body: "# Report\n",
				actor: "bob",
				created_at: "2026-01-01T00:00:00Z",
			});
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							body: `It keeps the old behaviour.\n\n${MARKER}`,
							statusCheckRollup: [
								{
									__typename: "CheckRun",
									name: "build",
									status: "COMPLETED",
									conclusion: "SUCCESS",
								},
							],
						}),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									threadComment({
										login: "bob",
										text: "See https://ci.example.com/run/4",
										commit: pr.head(),
									}),
								]),
							],
						},
						artifacts: {
							items: [
								{
									number: 1,
									creator: "bob",
									name: "Report",
									type: "generic",
									versions: [artifact(heads[1])],
								},
							],
						},
					},
				},
			});
			withTriage([
				{ check: "build" },
				{ description: "keeps the old behaviour" },
				{ link: "https://ci.example.com/run/4" },
				{ artifact: "github/bob/Report.md", side: "head" },
			]);
			const s = await Session.open(pr.arg, process.cwd());
			expect(s.info().preset?.dropped).toEqual([]);
			expect((await read(s)).analysis?.value[0]?.sources).toHaveLength(4);
		});

		it("GitHub not answering drops the triage alone, named in the banner; Reset tries again", async () => {
			withTriage([{ check: "build" }]);
			const checked = {
				view: prView({
					headRefOid: pr.head(),
					baseRefName: "main",
					body: MARKER,
					statusCheckRollup: [
						{
							__typename: "CheckRun",
							name: "build",
							status: "COMPLETED",
							conclusion: "SUCCESS",
						},
					],
				}),
			};
			pr.scenario({ prs: { 12: checked }, failGraphql: "object(oid: $oid)" });
			const s = await Session.open(pr.arg, process.cwd());
			expect(s.info().patchset).toBe(2);
			expect(s.info().preset).toMatchObject({
				state: "applied",
				patchsets: { applied: 2, of: 2 },
				dropped: [
					{
						triage: true,
						patchset: 2,
						why: expect.stringMatching(
							/^value 1: source 1: couldn't be checked, try again: /,
						),
					},
				],
			});
			expect((await read(s)).analysis).toBeNull();
			pr.scenario({ prs: { 12: checked } });
			await s.resetToPreset();
			const reset = await later();
			expect(reset.info().preset?.dropped).toEqual([]);
			expect(await score(reset)).toBe(2);
		});

		it("Try again keeps the triage the reviewer started without it, and Reset gives the preset's", async () => {
			withTriage();
			git("update-ref", "refs/heads/kept", "refs/heads/crb-preset/demo");
			git("update-ref", "-d", "refs/heads/crb-preset/demo");
			const s = await Session.open(pr.arg, process.cwd());
			expect(s.info().preset?.state).toBe("error");
			await s.triage?.recordPath(s.snapshot().head, "prepare");
			git("update-ref", "refs/heads/crb-preset/demo", "refs/heads/kept");
			expect((await s.retryPreset()).preset).toMatchObject({
				state: "applied",
				changed: true,
				dropped: [{ triage: true, why: "this review has a triage of its own" }],
			});
			expect((await read(s)).path?.path).toBe("prepare");
			await s.resetToPreset();
			expect(await score(await later())).toBe(2);
		});

		describe("while a review reopens", () => {
			const reads = (s: Session) =>
				new ReopenReads(
					{ owner: "acme", repo: "widget", number: 12 },
					clonePath("acme", "widget"),
					s.id,
					Promise.resolve("octo-cat"),
				);

			it("its triage and landing wait for the open while a preset may still apply", async () => {
				withBody("plain");
				const s = await Session.open(pr.arg, process.cwd());
				await Session.closeAll();
				expect(await reads(s).triage()).toBeNull();
				expect(await reads(s).landing()).toBeNull();
				// Elsewhere no preset counts: they answer at once, as ever.
				presetTestHooks.repos = [];
				expect(await reads(s).triage()).toMatchObject({ analysis: null });
				expect(await reads(s).landing()).toBe("overview");
			});

			it("while one is being applied they wait too; once applied, the landing answers", async () => {
				withTriage();
				const s = await Session.open(pr.arg, process.cwd());
				expect(await reads(s).landing()).toBe("files");
				const reviewId = s.id;
				// An apply of another tab's, held as it looks at the review.
				const reviews = new ReviewService(
					new RefStore(clonePath("acme", "widget")),
				);
				let go = () => {};
				const held = new Promise<void>((resolve) => {
					go = resolve;
				});
				const patchsets = reviews.getPatchsets.bind(reviews);
				vi.spyOn(reviews, "getPatchsets").mockImplementation(async (...a) => {
					await held;
					return patchsets(...a);
				});
				const applying = applyPreset(
					{
						repo: clonePath("acme", "widget"),
						reviews,
						reviewId,
						viewer: "octo-cat",
						baseBranch: "main",
						sources: () => {
							throw new Error("never asked: the review is started");
						},
					},
					{
						ok: true,
						name: "crb-preset/demo",
						commit: "0".repeat(40),
						preset: good() as PresetFile,
					},
				);
				expect(await reads(s).landing()).toBeNull();
				expect(await reads(s).triage()).toBeNull();
				go();
				await applying;
				expect(presetApplying(reviewId)).toBe(false);
				expect(await reads(s).landing()).toBe("files");
			});
		});
	});
});
