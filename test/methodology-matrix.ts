import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { clonePath } from "../src/server/clone";
import { buildSnapshot } from "../src/server/diff/snapshot";
import { computeRereview } from "../src/server/rereview/engine";
import { clusterStates } from "../src/server/review/fold";
import { RefStore } from "../src/server/review/refStore";
import { ReviewService } from "../src/server/review/reviews";
import { Session } from "../src/server/session";
import { orderedRows, rowKey } from "../src/shared/displayOrder";
import { fileLayout } from "../src/shared/layout";
import {
	sinceOnlyPieces,
	sinceOnlyState,
	sincePieceChanges,
	sincePieceState,
	sinceToggleChange,
	sinceUnits,
} from "../src/shared/pieces";
import type { FileSummary, FileView, Snapshot } from "../src/shared/types";
import {
	fakeGhEnv,
	reviewThread,
	threadComment,
	writeScenario,
} from "./fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "./git-fixture";
import {
	BEFORE_LANDING,
	BEFORE_REVIEW,
	BEFORE_UPDATE,
	createMethodologyRepo,
	forcePushed,
	headMoves,
	METHODOLOGIES,
	type MethodologyRepo,
	mergesBase,
	type Stage,
	TIMES,
	type Update,
} from "./methodology-fixture";
import { settleGh } from "./settle-gh";

/**
 * The git-methodology matrix (docs/git-methodology.md): however the PR branch
 * was kept current and however the PR landed, carbonless shows the PR's own
 * changes, opens a merged one on its changes as it ended, and keeps a started
 * review pinned.
 *
 * One test file per way of keeping the branch current
 * (src/server/methodology-<update>.test.ts), so the matrix runs on several workers.
 */
const NUMBER = 12;
const ARG = `acme/widget#${NUMBER}`;

export function methodologyMatrix(update: Update) {
	// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
	vi.setConfig(GIT_TEST_TIMEOUTS);
	describe.each(METHODOLOGIES.filter((m) => m.update === update))(
		"$name",
		matrix,
	);
}

/**
 * What the engine must find moving from the opened head to the updated
 * one, every cluster of PS1 marked: the shape, the author's commits, the
 * conflicted files, and how many clusters carried, were reworked, are new
 * or gone (docs/git-methodology.md).
 */
const RE_REVIEW: Record<
	Update,
	{
		shape: string;
		commits: number;
		conflicts: string[];
		carried: number;
		reworked: number;
		fresh: number;
		gone: number;
		absorbed: number;
	}
> = {
	none: {
		shape: "S1",
		commits: 0,
		conflicts: [],
		carried: 3,
		reworked: 0,
		fresh: 0,
		gone: 0,
		absorbed: 0,
	},
	rebase: {
		shape: "S4a",
		commits: 2,
		conflicts: [],
		carried: 3,
		reworked: 0,
		fresh: 0,
		gone: 0,
		absorbed: 0,
	},
	"merge-base-in": {
		shape: "S3",
		commits: 1,
		conflicts: [],
		carried: 3,
		reworked: 0,
		fresh: 0,
		gone: 0,
		absorbed: 0,
	},
	"rebase-amend": {
		shape: "S4c",
		commits: 2,
		conflicts: [],
		carried: 2,
		reworked: 1,
		fresh: 1,
		gone: 0,
		absorbed: 0,
	},
	"merge-base-in-conflict": {
		shape: "S3",
		commits: 1,
		conflicts: ["a.txt"],
		carried: 1,
		reworked: 0,
		fresh: 2,
		gone: 0,
		absorbed: 0,
	},
	"stacked-squash": {
		shape: "S4a",
		commits: 2,
		conflicts: [],
		carried: 3,
		reworked: 0,
		fresh: 0,
		gone: 0,
		absorbed: 2,
	},
	"base-absorbs": {
		shape: "S3",
		commits: 0,
		conflicts: [],
		carried: 1,
		reworked: 0,
		fresh: 0,
		gone: 0,
		absorbed: 2,
	},
};

/**
 * The lines the since view (opened → updated head) shows removed: how many
 * name a line of the head's merge base (`based`), and how many only PS1
 * had (`earlier`: in neither that base nor the head). `rebase-amend`
 * amends PS1's line 30 (PS1's own) and changes base line 35 after the
 * rebase; a conflicted file's are its base's own lines.
 */
const SINCE_REMOVED: Partial<
	Record<Update, { based: number; earlier: number }>
> = {
	"rebase-amend": { based: 1, earlier: 1 },
	"merge-base-in-conflict": { based: 2, earlier: 0 },
};

function matrix(m: (typeof METHODOLOGIES)[number]) {
	let repo: MethodologyRepo;
	/** The PR's intended change set at each stage: what every comparison must show. */
	let references: { opened: Snapshot; updated: Snapshot };
	let tmp: string;
	const saved: Record<string, string | undefined> = {};

	beforeAll(async () => {
		repo = createMethodologyRepo(m, NUMBER);
		const build = (r: { base: string; head: string }) =>
			buildSnapshot(repo.path, r.base, r.head);
		references = {
			opened: await build(repo.references.opened),
			updated: await build(repo.references.updated),
		};
	});
	afterAll(() => repo.cleanup());

	const stage = (s: Stage) => {
		repo.setStage(s);
		process.env.CRB_FAKE_GH = writeScenario(tmp, {
			repoPath: repo.path,
			user: { login: "Octo_Cat" },
			nameWithOwner: "acme/widget",
			prs: { [NUMBER]: repo.prEntry(s) },
		});
	};

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "crb-matrix-"));
		for (const k of [
			"PATH",
			"CRB_FAKE_GH_SERVER",
			"XDG_CACHE_HOME",
			"CRB_FAKE_GH",
		]) {
			saved[k] = process.env[k];
		}
		Object.assign(process.env, fakeGhEnv());
		process.env.XDG_CACHE_HOME = join(tmp, "cache");
		stage("opened");
	});
	afterEach(async () => {
		// Background reads stop before the fake gh and the cache go.
		await Session.closeAll();
		try {
			await settleGh(process.env.CRB_FAKE_GH);
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	/**
	 * A file's summary without what follows the content's bytes: the
	 * reference repo's base differs from the PR's (that's its point), so the
	 * old side's byte size does too, and so could an LFS flag read from the
	 * old side, or whether both sides are the same blob. None is a fact
	 * about how the team uses git.
	 */
	const methodologyFacts = ({
		oldSize: _old,
		newSize: _new,
		lfs: _lfs,
		sameBlob: _same,
		...facts
	}: FileSummary) => facts;

	/** The snapshot shows exactly the PR's own changes of that stage. */
	const expectPrOwnChanges = (
		s: Session,
		stage: "opened" | "updated" = "opened",
	) => {
		expect(s.snapshot().files.map((f) => f.path)).toEqual(
			repo.references[stage].paths,
		);
		expect(s.snapshot().files.map(methodologyFacts)).toEqual(
			references[stage].files.map(methodologyFacts),
		);
	};
	const open = (asOf?: string) =>
		Session.open(ARG, process.cwd(), () => {}, asOf ? { asOf } : {});

	it("shows only the PR's own changes while it is open, through its update", async () => {
		const s = await open();
		expect(s.info().snapshotHead).toBe(repo.heads.opened);
		expectPrOwnChanges(s);
		stage("updated");
		expect(await s.refresh()).toMatchObject({
			snapshotHead: repo.heads.updated,
			headMoved: false,
			patchset: null,
		});
		expectPrOwnChanges(s, "updated");
		const again = await open();
		expect(again.info().snapshotHead).toBe(repo.heads.updated);
		expectPrOwnChanges(again, "updated");
	});

	it("the updated head opened by its commit, before crb fetched anything of the update: the PR's own changes, whatever the methodology (CAR-646)", async () => {
		const s = await open();
		// The clone of a local repo takes every object there, the update's
		// too; GitHub's has only what its refs hold by then.
		execFileSync("git", ["prune", "--expire=now", repo.heads.opened], {
			cwd: clonePath("acme", "widget"),
			env: testGitEnv(),
		});
		stage("updated");
		const head = repo.heads.updated;
		const view = await s.viewHead(head);
		// A head that didn't move is as crb had it until GitHub names its new
		// base (the head check).
		const at = headMoves(m.update) ? "updated" : "opened";
		expect(view.files.map((f) => f.path)).toEqual(repo.references[at].paths);
		expect(view.files.map((f) => f.clusters.map((c) => c.key))).toEqual(
			references[at].files.map((f) => f.clusters.map((c) => c.key)),
		);
		await s.checkHead();
		const checked = await s.viewHead(head);
		expect(checked.files.map((f) => f.clusters.map((c) => c.key))).toEqual(
			references.updated.files.map((f) => f.clusters.map((c) => c.key)),
		);
		if (headMoves(m.update)) expect(checked.revision).toBe(view.revision);
		expect(s.info().patchsets).toEqual([]);
	});

	it("a head opened by its commit once the PR landed: its own changes against GitHub's frozen base, whether crb was told or not, and in a fresh open; the first head too (CAR-646)", async () => {
		const s = await open();
		execFileSync("git", ["prune", "--expire=now", repo.heads.opened], {
			cwd: clonePath("acme", "widget"),
			env: testGitEnv(),
		});
		stage("landed");
		const keys = async (on: Session, head: string) =>
			(await on.viewHead(head)).files.map((f) => f.clusters.map((c) => c.key));
		const want = (at: "opened" | "updated") =>
			references[at].files.map((f) => f.clusters.map((c) => c.key));
		// Not told: a head that didn't move is as crb had it.
		expect(await keys(s, repo.heads.updated)).toEqual(
			want(headMoves(m.update) ? "updated" : "opened"),
		);
		await s.checkHead();
		const fresh = await open();
		for (const on of [s, fresh]) {
			expect(await keys(on, repo.heads.updated)).toEqual(want("updated"));
			expect(await keys(on, repo.heads.opened)).toEqual(
				want(headMoves(m.update) ? "opened" : "updated"),
			);
		}
	});

	it(
		m.landing === "open"
			? "keeps showing a PR that is still open"
			: "opens an unstarted review once GitHub says merged, on the PR's own changes against GitHub's frozen base; an open session keeps its snapshot",
		async () => {
			stage("updated");
			const s = await open();
			stage("landed");
			expect(await s.refresh()).toMatchObject({
				snapshotHead: repo.heads.updated,
				currentHead: repo.heads.updated,
				headMoved: false,
				patchset: null,
			});
			expectPrOwnChanges(s, "updated");
			const again = await open();
			expectPrOwnChanges(again, "updated");
			expect(again.info().ended?.state ?? null).toBe(
				m.landing === "open" ? null : "MERGED",
			);
		},
	);

	it("keeps a started review pinned through the update and the landing, and gc", async () => {
		const s = await open();
		const key = s.snapshot().files[0]?.clusters[0]?.key ?? "";
		await s.setStates(s.snapshot().revision, [{ key, state: "reviewed" }]);
		stage("updated");
		await s.refresh();
		stage("landed");
		await s.refresh();
		expect(s.info()).toMatchObject({
			snapshotHead: repo.heads.opened,
			patchset: 1,
		});
		const clone = clonePath("acme", "widget");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", clone, ...args], { env: testGitEnv() });
		git("reflog", "expire", "--expire=now", "--all");
		git("gc", "--quiet", "--prune=now");
		const again = await open();
		expect(again.info()).toMatchObject({
			snapshotHead: repo.heads.opened,
			currentHead: repo.heads.updated,
			headMoved: headMoves(m.update),
			patchset: 1,
		});
		expectPrOwnChanges(again);
		expect((await again.review()).progress.clusters.reviewed).toBe(1);
	});

	it("pinned on the reviewed head (--head reviewed): that head's own changes against today's base, though a force-push dropped it, through the landing and gc", async () => {
		// The clone first sees the PR updated: a rebase's first head is
		// fetched by OID.
		stage("updated");
		// Against today's base: one that took in the PR's first commit leaves
		// the updated stage's change.
		const pinnedStage = m.update === "base-absorbs" ? "updated" : "opened";
		const pinned = () =>
			Session.open(ARG, process.cwd(), () => {}, {
				head: { kind: "reviewed" },
				viewer: "rev1",
			});
		const s = await pinned();
		expect(s.info()).toMatchObject({
			snapshotHead: repo.heads.opened,
			currentHead: repo.heads.updated,
			pinnedHead: repo.heads.opened,
			headMoved: headMoves(m.update),
		});
		expectPrOwnChanges(s, pinnedStage);
		const key = s.snapshot().files[0]?.clusters[0]?.key ?? "";
		await s.setStates(s.snapshot().revision, [{ key, state: "reviewed" }]);
		stage("landed");
		await s.refresh();
		expect(s.info()).toMatchObject({
			snapshotHead: repo.heads.opened,
			patchset: 1,
		});
		expectPrOwnChanges(s, pinnedStage);
		const clone = clonePath("acme", "widget");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", clone, ...args], { env: testGitEnv() });
		git("reflog", "expire", "--expire=now", "--all");
		git("gc", "--quiet", "--prune=now");
		// Started, so it opens once landed too; the PR's own review never started.
		const again = await pinned();
		expect(again.info()).toMatchObject({
			snapshotHead: repo.heads.opened,
			patchset: 1,
		});
		expectPrOwnChanges(again, pinnedStage);
		expect((await again.review()).progress.clusters.reviewed).toBe(1);
		// The PR's own review, never started, opens too, merged or not.
		const own = await open();
		expect(own.info().patchset).toBeNull();
		expectPrOwnChanges(own, "updated");
	});

	it("builds thread code from the clone: the PR's own diff at each comment's commit, through the update and the landing", async () => {
		/** A RIGHT line comment on a.txt, on `commit`, made `at`. */
		const thread = (
			line: number,
			commit: string,
			at: string,
			diffHunk?: string,
		) =>
			reviewThread({ path: "a.txt", line, diffSide: "RIGHT" }, [
				threadComment({
					login: "rev1",
					text: `On ${line}`,
					commit,
					createdAt: at,
					diffHunk,
				}),
			]);
		const threads = [
			// On the first head, before the base moved, with the PR's own hunk.
			thread(
				30,
				repo.heads.opened,
				TIMES.review,
				"@@ -27,4 +27,4 @@\n line 27\n line 28\n line 29\n-line 30\n+line 30 changed",
			),
			// On the updated head, after the update: next to the base's line 15.
			thread(14, repo.heads.updated, "2026-01-04T12:00:00Z"),
		];
		const withThreads = (s: Stage) => {
			repo.setStage(s);
			const entry = repo.prEntry(s);
			process.env.CRB_FAKE_GH = writeScenario(tmp, {
				repoPath: repo.path,
				user: { login: "Octo_Cat" },
				nameWithOwner: "acme/widget",
				prs: {
					[NUMBER]: {
						...entry,
						graphql: { ...entry.graphql, reviewThreads: threads },
					},
				},
			});
		};
		const rows = async (s: Session) =>
			(await s.threads((await s.overview(0)).readId, "full")).threads.map(
				(t) => ({
					source: t.code?.source,
					snapshot: t.code?.snapshot,
					rows: t.code?.rows.map(
						(r) =>
							`${r.marked ? ">" : " "}${r.kind[0]} ${r.oldNo ?? "."}/${r.newNo ?? "."} ${r.text}`,
					),
				}),
			);
		// The updated head holds the base's line 15 only if it moved onto it.
		const base15 = headMoves(m.update) ? "line 15 base" : "line 15";
		// A stacked parent's line 10 is in the base too, past the window.
		const firstRows = [
			" c 27/27 line 27",
			" c 28/28 line 28",
			" c 29/29 line 29",
			" d 30/. line 30",
			">a ./30 line 30 changed",
			" c 31/31 line 31",
			" c 32/32 line 32",
			" c 33/33 line 33",
		].slice(1);
		const want = [
			// The commenter's view, whatever happened to the branch since: an
			// absorbing base gives the head another merge base than at the
			// comment's time, so the clone can't vouch for the old side and
			// GitHub's own hunk is shown.
			m.update === "base-absorbs"
				? {
						source: "github",
						snapshot: { same: true },
						rows: firstRows.slice(0, 4),
					}
				: { source: "clone", snapshot: { same: true }, rows: firstRows },
			{
				// The base's own change is context on both sides: never the PR's.
				source: "clone",
				// No hunk to check it against.
				snapshot: { same: false, reason: "no-host-diff" },
				rows: [
					" c 11/11 line 11",
					" c 12/12 line 12",
					" c 13/13 line 13",
					">c 14/14 line 14",
					` c 15/15 ${base15}`,
					" c 16/16 line 16",
					" c 17/17 line 17",
				],
			},
		];
		withThreads("updated");
		const s = await open();
		// Most recent activity first.
		expect((await rows(s)).reverse()).toEqual(want);
		withThreads("landed");
		await s.refresh();
		expect((await rows(s)).reverse()).toEqual(want);
	});

	it("a review thread and an agent thread moved to a.txt line 2 on the opened stage are followed from that line to the updated stage, and survive gc (CAR-139)", async () => {
		const threads = [
			reviewThread({ path: "a.txt", line: 30, diffSide: "RIGHT" }, [
				threadComment({
					login: "rev1",
					text: "On 30",
					commit: repo.heads.opened,
					createdAt: TIMES.review,
				}),
			]),
		];
		const withThreads = (st: Stage) => {
			repo.setStage(st);
			const entry = repo.prEntry(st);
			process.env.CRB_FAKE_GH = writeScenario(tmp, {
				repoPath: repo.path,
				user: { login: "Octo_Cat" },
				nameWithOwner: "acme/widget",
				prs: {
					[NUMBER]: {
						...entry,
						graphql: { ...entry.graphql, reviewThreads: threads },
					},
				},
			});
		};
		withThreads("opened");
		const s = await open();
		const ps1 = s.snapshot();
		const key = ps1.files[0]?.clusters[0]?.key ?? "";
		await s.setStates(ps1.revision, [{ key, state: "reviewed" }]);
		const readId = (await s.overview(0)).readId;
		const [github] = (await s.threads(readId, "summary")).threads;
		const agent = s.agent;
		if (!github || !agent) throw new Error("no thread or no agent");
		const asked = await agent.open({
			clientId: "q1",
			text: "Why?",
			span: {
				subject: "line",
				path: "a.txt",
				commit: repo.heads.opened,
				side: "RIGHT",
				line: 30,
				startSide: "RIGHT",
				startLine: 30,
			},
		});
		const line2 = {
			path: "a.txt",
			startSide: "RIGHT" as const,
			startLine: 2,
			side: "RIGHT" as const,
			line: 2,
		};
		for (const thread of [
			{ source: "github" as const, id: github.id },
			{ source: "agent" as const, id: asked.id },
		]) {
			await s.moveThread({ thread, to: { patchset: 1 }, anchor: line2 });
		}
		withThreads("updated");
		await s.refresh();
		const placed = async (session: Session) => {
			const read = (await session.overview(0)).readId;
			const to = { head: repo.heads.updated };
			let answer = await session.placements(to, read);
			while ("pending" in answer) {
				await new Promise((r) => setTimeout(r, 20));
				answer = await session.placements(to, read);
			}
			const agentAnswer = await session.agentPlacements(
				session.agent as NonNullable<typeof session.agent>,
				to,
			);
			// The updated stage's snapshot is PS1's own when neither its head
			// nor its merge base moved: the moves are then made on it (rule 1).
			const here = answer.revision === ps1.revision;
			return [
				answer.threads.find((t) => t.id === github.id),
				agentAnswer.threads.find((t) => t.id === asked.id),
			].map((t) => ({
				placement: t?.placement,
				here: t?.moved?.here === here,
			}));
		};
		// However the branch was kept current, line 2 is the same text on
		// the updated head (for base-absorbs it is the base's own by then,
		// context in the comparison): both are followed onto it, from PS1's
		// snapshot (or placed as moved, on PS1's own snapshot).
		const want = {
			placement: { kind: "placed", anchor: line2, changed: false },
			here: true,
		};
		expect(await placed(s)).toEqual([want, want]);
		// PS1's pins keep the move's snapshot through gc.
		const clone = clonePath("acme", "widget");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", clone, ...args], { env: testGitEnv() });
		git("reflog", "expire", "--expire=now", "--all");
		git("gc", "--quiet", "--prune=now");
		await Session.closeAll();
		expect(await placed(await open())).toEqual([want, want]);
	});

	it("a LEFT thread on the opened head is placed by GitHub's hunk on the updated stage: on its base line, never on a line the hunk contradicts (CAR-8)", async () => {
		const left = (text: string, diffHunk: string) =>
			reviewThread({ path: "a.txt", line: 30, diffSide: "LEFT" }, [
				threadComment({
					login: "rev1",
					text,
					commit: repo.heads.opened,
					createdAt: TIMES.review,
					diffHunk,
				}),
			]);
		const threads = [
			left("Seen", "@@ -28,3 +28,3 @@\n line 28\n line 29\n-line 30"),
			left("Other", "@@ -28,3 +28,3 @@\n other 28\n other 29\n-other 30"),
			// No hunk: traced from the base as it stood at the review.
			left("Empty", ""),
		];
		repo.setStage("updated");
		const entry = repo.prEntry("updated");
		process.env.CRB_FAKE_GH = writeScenario(tmp, {
			repoPath: repo.path,
			user: { login: "Octo_Cat" },
			nameWithOwner: "acme/widget",
			prs: {
				[NUMBER]: {
					...entry,
					graphql: { ...entry.graphql, reviewThreads: threads },
				},
			},
		});
		const s = await open();
		const readId = (await s.overview(0)).readId;
		const listed = (await s.threads(readId, "summary")).threads;
		const to = { head: repo.heads.updated };
		let answer = await s.placements(to, readId);
		// The old-side threads join once their hunks are in (complete).
		while ("pending" in answer || !answer.complete) {
			await new Promise((r) => setTimeout(r, 20));
			answer = await s.placements(to, readId);
		}
		// The summary lists them in GitHub's order (its text comes later).
		const ids: Record<string, string | undefined> = {
			Seen: listed[0]?.id,
			Other: listed[1]?.id,
			Empty: listed[2]?.id,
		};
		expect(listed).toHaveLength(3);
		const of = (text: string) =>
			answer.threads.find((t) => t.id === ids[text])?.placement;
		// The base changed line 30 itself only where it conflicted.
		expect(of("Seen")).toMatchObject(
			m.update === "merge-base-in-conflict"
				? { kind: "unplaced", fate: "base-changed" }
				: {
						kind: "placed",
						anchor: { path: "a.txt", side: "LEFT", line: 30 },
					},
		);
		expect(of("Other")).toMatchObject({
			kind: "unplaced",
			fate: "base-unknown",
		});
		// The empty hunk: the same line, from the base at the review's
		// time. Where today's merge base isn't that one (the base absorbed
		// the PR's first commit), it says so: unchecked.
		expect(of("Empty")).toMatchObject(
			m.update === "merge-base-in-conflict"
				? { kind: "unplaced", fate: "base-changed" }
				: {
						kind: "placed",
						anchor: { path: "a.txt", side: "LEFT", line: 30 },
					},
		);
		const unchecked = (of("Empty") as { unchecked?: true } | undefined)
			?.unchecked;
		expect(unchecked === true).toBe(m.update === "base-absorbs");
	});

	it("orders the timeline by GitHub's facts: a rebase's commits by their new times, then its force-push; the merge, not the close", async () => {
		const shape = async (s: Session) =>
			(await s.timeline((await s.overview(0)).readId)).events.map((e) =>
				e.kind === "commits"
					? `commits:${e.actor.login}:${e.items.map((c) => c.oid.slice(0, 7)).join(",")}`
					: e.kind === "force-push"
						? `force-push:${e.before.slice(0, 7)}>${e.after.slice(0, 7)}`
						: `${e.kind}:${e.actor.login}`,
			);
		const short = (oid: string) => oid.slice(0, 7);
		const own = repo.prEntry("updated").graphql?.commits as {
			commit: { oid: string };
		}[];
		const ownOids = own.map((c) => short(c.commit.oid)).join(",");
		const updated = forcePushed(m.update)
			? [
					// The rebased commits replace the first ones, after the review.
					"review:rev1",
					`commits:dev:${ownOids}`,
					`force-push:${short(repo.heads.opened)}>${short(repo.heads.updated)}`,
				]
			: mergesBase(m.update)
				? [
						`commits:dev:${own
							.slice(0, 2)
							.map((c) => short(c.commit.oid))
							.join(",")}`,
						"review:rev1",
						`commits:dev:${short(repo.heads.updated)}`,
					]
				: [`commits:dev:${ownOids}`, "review:rev1"];
		stage("updated");
		const s = await open();
		expect(await shape(s)).toEqual(updated);
		stage("landed");
		await s.refresh();
		expect(await shape(s)).toEqual(
			m.landing === "open" ? updated : [...updated, "merged:maintainer"],
		);
	});

	it("as of before any review, the head is the last of the commits sharing a second", async () => {
		stage("opened");
		const beforeReview = await open(BEFORE_REVIEW);
		expect(beforeReview.info().snapshotHead).toBe(repo.heads.opened);
		expectPrOwnChanges(beforeReview);
	});

	it("as of before the update and before the landing shows those snapshots", async () => {
		stage("landed");
		const beforeUpdate = await open(BEFORE_UPDATE);
		expect(beforeUpdate.info().snapshotHead).toBe(repo.heads.opened);
		expectPrOwnChanges(beforeUpdate);
		const beforeLanding = await open(BEFORE_LANDING);
		expect(beforeLanding.info().snapshotHead).toBe(repo.heads.updated);
		expectPrOwnChanges(beforeLanding, "updated");
	});

	it("the since view's removed lines name their line in the head's merge base, GitHub's LEFT line on the head; a line only PS1 had names none (CAR-217)", async () => {
		const s = await open();
		const ps1 = s.snapshot();
		await s.setStates(
			ps1.revision,
			ps1.files.flatMap((f) =>
				f.clusters.map((c) => ({ key: c.key, state: "reviewed" as const })),
			),
		);
		stage("updated");
		await s.refresh();
		const mergeBase = execFileSync(
			"git",
			["merge-base", "main", repo.heads.updated],
			{ cwd: repo.path, env: testGitEnv(), encoding: "utf8" },
		).trim();
		const view = await s.viewHead(repo.heads.updated);
		const baseText = (path: string) =>
			execFileSync("git", ["show", `${mergeBase}:${path}`], {
				cwd: repo.path,
				env: testGitEnv(),
				encoding: "utf8",
			}).split("\n");
		const removed: { path: string; text: string; baseNo: number | null }[] = [];
		for (const f of view.files) {
			const { hunks } = await s.interdiffHunks(1, view.revision, f.index);
			for (const l of hunks.flatMap((h) => h.lines)) {
				if (l.kind !== "del") continue;
				// Never left unset: the page would refuse it (fails closed).
				expect(l.baseNo).not.toBeUndefined();
				removed.push({ path: f.path, text: l.text, baseNo: l.baseNo ?? null });
			}
		}
		for (const r of removed) {
			if (r.baseNo === null) continue;
			// The base's own line, the one GitHub shows on the head's LEFT.
			expect(baseText(r.path)[r.baseNo - 1]).toBe(r.text);
		}
		expect({
			based: removed.filter((r) => r.baseNo !== null).length,
			earlier: removed.filter((r) => r.baseNo === null).length,
		}).toEqual(SINCE_REMOVED[m.update] ?? { based: 0, earlier: 0 });
	});

	it("an agent conversation on a removed line of the updated head, before any mark there, names that head's own merge base and its line, through the landing (CAR-315)", async () => {
		const s = await open();
		const ps1 = s.snapshot();
		const key = ps1.files[0]?.clusters[0]?.key ?? "";
		await s.setStates(ps1.revision, [{ key, state: "reviewed" }]);
		stage("updated");
		await s.refresh();
		const inRepo = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: repo.path,
				env: testGitEnv(),
				encoding: "utf8",
			});
		const head = repo.heads.updated;
		// What the page diffs the updated head against: PS1's merge base
		// when the head didn't move (none, base-absorbs: PS1 is that head),
		// else GitHub's three-dot one.
		const mergeBase =
			s.info().patchsets.find((p) => p.head === head)?.mergeBase ??
			inRepo("merge-base", "main", head).trim();
		await s.viewHead(head);
		// a.txt's first removed line in that diff, by its base line number.
		const hunk = inRepo("diff", "-U0", mergeBase, head, "--", "a.txt")
			.split("\n")
			.map((l) => /^@@ -(\d+)(?:,(\d+))? /.exec(l))
			.find((h) => h && h[2] !== "0");
		const line = Number(hunk?.[1]);
		expect(line).toBeGreaterThan(0);
		const text = inRepo("show", `${mergeBase}:a.txt`).split("\n")[line - 1];
		const agent = s.agent;
		if (!agent) throw new Error("no agent");
		const asked = await agent.open({
			clientId: "q1",
			text: "Why removed?",
			span: {
				subject: "line",
				path: "a.txt",
				commit: head,
				side: "LEFT",
				line,
				startSide: "LEFT",
				startLine: line,
			},
			view: { target: { head }, from: { branch: true } },
		});
		const { request } = agent.join.request({
			name: "matrix",
			machine: "box",
			harness: "test",
		});
		await agent.join.answer(request, true);
		const { token } = (await agent.join.outcome(request, 0)) as {
			token: string;
		};
		/** next and threads: the merge base, its line n, never the head. */
		const expectTold = async () => {
			const q = await agent.sessionNext(token);
			expect(q?.thread).toBe(asked.id);
			expect(q?.envelope).toMatchObject({
				thread: { anchor: { commit: mergeBase, side: "LEFT", line } },
			});
			expect(q?.anchoredFile?.commit).toBe(mergeBase);
			expect(q?.anchoredFile?.text.split("\n")[line - 1]).toBe(text);
			expect(q?.hunk?.split("\n")).toContain(`-${text}`);
			const listed = (await agent.sessionThreads(token)).find(
				(t) => t.id === asked.id,
			);
			expect(listed?.anchor).toMatchObject({ commit: mergeBase, line });
			return q;
		};
		const q1 = await expectTold();
		await agent.sessionReply(token, {
			thread: asked.id,
			replyTo: q1?.replyTo as string,
			text: "Because.",
		});
		// The PR lands (a merge commit puts the head itself on main; a
		// stacked parent has landed already): the follow-up still names
		// the base it was asked in, never `{commit: head, side: LEFT}`.
		stage("landed");
		await s.refresh();
		await agent.message(asked.id, { clientId: "q2", text: "And now?" });
		await expectTold();
	});

	it("the since view: ticking every box finishes its count, whatever the methodology (CAR-216, CAR-444)", async () => {
		const s = await open();
		const ps1 = s.snapshot();
		await s.setStates(
			ps1.revision,
			ps1.files.flatMap((f) =>
				f.clusters.map((c) => ({ key: c.key, state: "reviewed" as const })),
			),
		);
		stage("updated");
		await s.refresh();
		if (m.update === "none") return;
		let answer = await s.rereview(1, { head: repo.heads.updated });
		while ("pending" in answer) {
			await new Promise((r) => setTimeout(r, 20));
			answer = await s.rereview(1, { head: repo.heads.updated });
		}
		let view = await s.viewHead(repo.heads.updated);
		for (const f of answer.files) {
			const { pieces = [] } = await s.interdiffHunks(1, view.revision, f.index);
			// The engine's answer and the page's hunks agree on the pieces.
			expect(pieces).toEqual(f.pieces ?? []);
			const clusterOf = (key: string | undefined) =>
				view.files
					.find((v) => v.index === f.index)
					?.clusters.find((c) => c.key === key);
			for (const p of pieces) {
				const cluster = clusterOf(p.key);
				if (!cluster || !p.owns) continue;
				if (
					sincePieceState(cluster, p, view.sinceMarks, 1, f.path) !==
					"unreviewed"
				) {
					continue;
				}
				// As the page does: a piece's rest with it (CAR-429).
				view = await s.setStates(
					view.revision,
					sincePieceChanges(cluster, p, view.sinceMarks, 1, f.path),
				);
			}
			const keys = new Set(
				view.files.find((v) => v.index === f.index)?.clusters.map((c) => c.key),
			);
			for (const p of sinceOnlyPieces(pieces, keys)) {
				if (sinceOnlyState(view.sinceMarks, 1, f.path, p) !== "unreviewed") {
					continue;
				}
				view = await s.setStates(view.revision, [
					sinceToggleChange(view.sinceMarks, 1, f.path, p),
				]);
			}
		}
		// Every unit the since view counts is marked. A line git aligns
		// another way since PS1 (unchanged, so no row of the since view)
		// stays to read in the full diff (CAR-444, principle 2).
		const left = sinceUnits(
			answer.files,
			1,
			(i) => view.files.find((v) => v.index === i)?.clusters ?? [],
			view.sinceMarks,
		).filter((u) => u.open > 0);
		expect(left).toEqual([]);
	});

	it("a cut carries to the next patch set", async () => {
		const s = await open();
		const ps1 = s.snapshot();
		/** a.txt's layout clusters in a view, and how many it has by default. */
		const aTxtOf = (view: { files: FileView[] }) => {
			const file = view.files.find((f) => f.path === "a.txt");
			if (!file) throw new Error("no a.txt");
			return {
				shown: fileLayout(file.clusters, file.layout).clusters.length,
				byDefault: fileLayout(file.clusters, undefined).clusters.length,
				rows: new Set(orderedRows(file.clusters).rows.map(rowKey)),
			};
		};
		// Line 2's change cut between its removed and its added line.
		const split = await s.editLayout(
			ps1.revision,
			"a.txt",
			{ op: "split", from: ["o", 2], to: ["o", 2] },
			{ by: "human" },
		);
		const at1 = aTxtOf(split);
		expect(at1.shown).toBe(at1.byDefault + 1);
		stage("updated");
		await s.refresh();
		let answer = await s.rereview(1, { head: repo.heads.updated });
		while ("pending" in answer) {
			await new Promise((r) => setTimeout(r, 20));
			answer = await s.rereview(1, { head: repo.heads.updated });
		}
		const view = await s.viewHead(repo.heads.updated);
		if (m.update === "none") {
			// The head is PS1's own snapshot: PS1's layout.
			expect(view.patchset).toBe(1);
			expect(aTxtOf(view).shown).toBe(at1.shown);
			return;
		}
		expect(view.patchset).toBeNull();
		const preview = aTxtOf(view);
		// The cut holds wherever line 2 is still a changed line on both sides
		// (a base that took it in leaves no row to cut at).
		const survives = preview.rows.has("o2") && preview.rows.has("n2");
		expect(preview.shown).toBe(preview.byDefault + (survives ? 1 : 0));
		// The first write starts PS2 with the carry: nothing reshapes, no
		// count moves.
		const first = view.files.flatMap((f) => f.clusters)[0];
		if (!first) throw new Error("no cluster");
		const started = await s.setStates(view.revision, [
			{ key: first.key, state: "crossed-off", reason: "matrix" },
		]);
		expect(started.patchset).toBe(2);
		expect(aTxtOf(started).shown).toBe(preview.shown);
		expect(started.progress.clusters.total).toBe(view.progress.clusters.total);
		expect(aTxtOf(await (await open()).review()).shown).toBe(preview.shown);
	});

	it("re-review from the opened head to the updated one: the shape, the interdiff and the carry; the first action on the viewed head starts PS2 with them", async () => {
		const want = RE_REVIEW[m.update];
		const s = await open();
		const ps1 = s.snapshot();
		await s.setStates(
			ps1.revision,
			ps1.files.flatMap((f) =>
				f.clusters.map((c) => ({ key: c.key, state: "reviewed" as const })),
			),
		);
		stage("updated");
		// The head check (no refresh) finds GitHub's three-dot merge base,
		// also when only the base moved (and took in some of the PR).
		const mergeBase = execFileSync(
			"git",
			["merge-base", "main", repo.heads.updated],
			{ cwd: repo.path, env: testGitEnv(), encoding: "utf8" },
		).trim();
		expect((await s.checkHead()).head).toEqual({
			oid: repo.heads.updated,
			mergeBase,
			baseBranch: "main",
			commits: want.commits,
		});
		const info = await s.refresh();
		expect(info).toMatchObject({
			snapshotHead: repo.heads.opened,
			patchset: 1,
			head: { oid: repo.heads.updated, commits: want.commits },
		});
		let answer = await s.rereview(1, { head: repo.heads.updated });
		while ("pending" in answer) {
			await new Promise((r) => setTimeout(r, 20));
			answer = await s.rereview(1, { head: repo.heads.updated });
		}
		expect(answer.shape).toMatchObject({
			code: want.shape,
			commits: want.commits,
			conflicts: want.conflicts,
		});
		expect(answer.interdiff).toBe("available");
		const clusters = answer.files.flatMap((f) => f.clusters);
		const count = (kind: string) =>
			clusters.filter((c) => c.kind === kind).length;
		expect({
			carried: count("carried"),
			reworked: count("reworked"),
			fresh: count("new"),
			gone: count("gone"),
		}).toEqual({
			carried: want.carried,
			reworked: want.reworked,
			fresh: want.fresh,
			gone: want.gone,
		});
		expect(answer.toRead).toEqual({
			files: new Set(
				answer.files
					.filter(
						(f) =>
							f.conflict ||
							f.clusters.some((c) => c.kind === "reworked" || c.kind === "new"),
					)
					.map((f) => f.path),
			).size,
			clusters: want.reworked + want.fresh,
		});
		// Absorbed clusters (a landed stacked parent's) are neither shown nor
		// counted: the engine's own result says so.
		const clone = clonePath("acme", "widget");
		const progress = await new ReviewService(new RefStore(clone)).getProgress(
			s.id,
			"octo-cat",
		);
		const head = info.head;
		if (!head) throw new Error("no head");
		const record = progress.patchsets[0];
		if (!record) throw new Error("no PS1");
		const direct = await computeRereview(
			clone,
			{
				...record,
				baseBranch: "main",
				snapshot: ps1,
				states: clusterStates(progress, ps1),
				layouts: progress.layouts.get(ps1.revision) ?? new Map(),
			},
			[],
			{
				...(await buildSnapshot(clone, head.mergeBase, head.oid)),
				baseBranch: "main",
			},
		);
		expect(direct.absorbed).toHaveLength(want.absorbed);
		expect(direct.answer.files).toEqual(answer.files);
		// Nothing written by asking or viewing.
		const view = await s.viewHead(repo.heads.updated);
		expect(s.info().patchsets).toHaveLength(1);
		if (m.update === "none") {
			// The head is PS1's own snapshot: it shows PS1.
			expect(view).toMatchObject({ patchset: 1, revision: ps1.revision });
			return;
		}
		expect(view.patchset).toBeNull();
		expect(view.progress.clusters.reviewed).toBe(want.carried);
		const first = view.files[0]?.clusters[0];
		if (!first) throw new Error("no cluster");
		await s.setStates(view.revision, [
			{ key: first.key, state: "crossed-off", reason: "matrix" },
		]);
		expect(s.info()).toMatchObject({
			patchset: 2,
			snapshotHead: repo.heads.updated,
			headMoved: false,
		});
		const again = await open();
		expect(again.info()).toMatchObject({
			patchset: 2,
			snapshotHead: repo.heads.updated,
		});
		expect(again.info().patchsets[1]).toMatchObject({
			number: 2,
			since: 1,
			shape: want.shape,
		});
		expectPrOwnChanges(again, "updated");
		const review = await again.review();
		const carriedKeys = new Set(
			clusters.filter((c) => c.kind === "carried").map((c) => c.key),
		);
		expect(review.progress.clusters).toEqual({
			total: references.updated.files.flatMap((f) => f.clusters).length,
			reviewed: carriedKeys.size - (carriedKeys.has(first.key) ? 1 : 0),
			crossedOff: 1,
		});
		expect((await again.reviewAt(1)).progress.clusters.reviewed).toBe(
			ps1.files.flatMap((f) => f.clusters).length,
		);
	});
}
