import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../../test/fake-gh/atomic.mjs";
import {
	listReplies,
	prView,
	release,
	reviewThread,
	type Scenario,
	threadComment,
} from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import type { AttentionKind } from "../shared/attention";
import {
	type NewThreadAnswer,
	type NewThreadRequest,
	SAME_AS_BASE,
} from "../shared/types";
import { AgentHost } from "./agent/host";
import { type KeepDeps, keepsSettled, keepWaits } from "./attention/handoff";
import { GhError, LandedRefusedError, WriteRefusedError } from "./errors";
import { postThread } from "./gh";
import { newThreadProblem, placeOf, postedBody } from "./newThreads";
import { mapThreads } from "./overview";
import { parseHead } from "./pinnedHead";
import { placingHooks, Session } from "./session";
import { writeWaits } from "./threadWrites";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/**
 * A post's full answer: a just-posted thread's (answered `pending` at
 * once, CAR-603) once the session finds it, as the page asks for it.
 */
async function full(
	s: Session,
	req: NewThreadRequest,
	keep?: KeepDeps,
): Promise<NewThreadAnswer> {
	const out = await s.startThread(req, keep);
	if (!out.pending) return out;
	const found = await s.findThread(req.clientId);
	if (!found) throw new Error(`No thread for ${req.clientId}`);
	return found;
}

/** A thread as the fake gh stores it (scenario.ts ThreadNode, plus a new one's own fields). */
interface Stored {
	path: string;
	subjectType: string;
	line: number | null;
	originalLine: number | null;
	startLine: number | null;
	originalStartLine: number | null;
	diffSide: string;
	startDiffSide: string | null;
	first: { nodes: { body: string; diffHunk: string }[] };
	comments: { nodes: { body: string }[] };
}

/**
 * PR acme/widget#12 (test/pr-fixture.ts): a.txt's lines 2 and 26 changed,
 * new.txt added. The viewer is Octo_Cat; T12-0 is an older thread by rev.
 */
describe("new threads", () => {
	let pr: PrFixture;
	let session: Session;
	let ids = 0;

	const scenario = (
		over: Partial<Scenario> = {},
		reviews: unknown[] = [],
		view: Record<string, unknown> = {},
	) =>
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: pr.head(),
						baseRefName: "main",
						...view,
					}),
					graphql: {
						reviewThreads: [
							reviewThread({ path: "a.txt", line: 26 }, [
								threadComment({
									login: "rev",
									text: "Typo",
									commit: pr.head(),
								}),
							]),
						],
						reviews,
					},
				},
			},
			...over,
		});
	/** Sets scenario fields, keeping what the fake gh stored (its writes). */
	const tweak = (over: Partial<Scenario>) => {
		const path = process.env.CRB_FAKE_GH ?? "";
		const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
		writeFileAtomic(path, JSON.stringify({ ...s, ...over }, null, "\t"));
	};
	const stored = (): Stored[] =>
		(
			JSON.parse(readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8")) as {
				prs: Record<string, { graphql: { reviewThreads: Stored[] } }>;
			}
		).prs[12]?.graphql.reviewThreads ?? [];
	const posts = () =>
		pr
			.ghLog()
			.split("\n")
			.filter((l) =>
				/^api -X POST repos\/acme\/widget\/pulls\/12\/comments /.test(l),
			);
	const request = (more: Partial<NewThreadRequest> = {}): NewThreadRequest => ({
		clientId: `n${++ids}`,
		body: "Why not a map?",
		attemptedAt: new Date().toISOString(),
		retry: false,
		path: "a.txt",
		commit: pr.head(),
		subject: "line",
		side: "RIGHT",
		line: 2,
		...more,
	});
	const refused = async (p: Promise<unknown>) => {
		const error = await p.then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(WriteRefusedError);
		return error as WriteRefusedError;
	};

	/** The waits a write took (writeWaits), none of them real. */
	let waited: number[] = [];
	/** GitHub's GraphQL lists held-back threads after this many waits. */
	let catchUp = Number.POSITIVE_INFINITY;
	const realSleep = writeWaits.sleep;

	beforeEach(async () => {
		waited = [];
		catchUp = Number.POSITIVE_INFINITY;
		writeWaits.sleep = async (ms) => {
			waited.push(ms);
			if (waited.length >= catchUp) listReplies(process.env.CRB_FAKE_GH ?? "");
		};
		pr = createPrFixture();
		scenario();
		session = await Session.open(pr.arg, process.cwd());
		await session.threads((await session.overview()).readId, "summary");
	});
	afterEach(async () => {
		writeWaits.sleep = realSleep;
		// Never GraphQL's, which would put the comment into a pending review.
		expect(pr.ghLog()).not.toContain("addPullRequestReviewThread");
		await pr.cleanup();
	});

	describe("keeping a commenting reviewer's request (CAR-47)", () => {
		const asked = {
			reviewRequests: [{ __typename: "User", login: "Octo_Cat" }],
		};
		const requestWrites = () =>
			(
				JSON.parse(
					readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8"),
				) as Scenario
			).requestWrites;
		const home = (kind: AttentionKind): KeepDeps => ({
			knownAttention: () => ({
				holders: [{ login: "Octo_Cat", kind, reason: "", since: null }],
				author: "octo-author",
				reviewers: [],
				state: "OPEN",
				draft: false,
			}),
			refreshPr: async () => {},
		});
		const realKeepSleep = keepWaits.sleep;
		beforeEach(() => {
			keepWaits.sleep = async () => {};
		});
		afterEach(async () => {
			await keepsSettled();
			keepWaits.sleep = realKeepSleep;
		});

		it("a holder's new thread re-requests their review once GitHub drops it", async () => {
			scenario({ dropRequestOnComment: 1 }, [], asked);
			await full(session, request(), home("requested"));
			await keepsSettled();
			expect(requestWrites()).toEqual([
				{
					method: "POST",
					number: 12,
					reviewers: ["Octo_Cat"],
					team_reviewers: [],
				},
			]);
		});

		it("a new thread by someone not holding as a reviewer writes nothing", async () => {
			scenario({}, [], asked);
			await full(session, request(), home("commented"));
			await keepsSettled();
			expect(requestWrites()).toBeUndefined();
			expect(pr.ghLog().split("\n")).not.toContain(
				"api repos/acme/widget/pulls/12",
			);
		});
	});

	it("a span on one line: REST line + side only, the marker on the body, and the thread GitHub reads back carries the span", async () => {
		const req = request({ startCol: 5, endCol: 12 });
		const { thread, comments, url } = await full(session, req);
		expect(posts()).toHaveLength(1);
		const [t] = stored().slice(-1);
		// What was sent: one line, no start.
		expect(t).toMatchObject({
			path: "a.txt",
			subjectType: "LINE",
			line: 2,
			originalLine: 2,
			// GitHub's own: a single line's startLine is the line.
			startLine: 2,
			originalStartLine: null,
			diffSide: "RIGHT",
			startDiffSide: null,
		});
		expect(t?.comments.nodes[0]?.body).toBe(
			`Why not a map?\n\n<!-- crb:v1 id=${req.clientId} span=2:5-2:12 -->`,
		);
		// What is read back: those lines, with the span; no marker shown.
		expect(thread.anchor).toEqual({
			path: "a.txt",
			commit: pr.head(),
			side: "RIGHT",
			line: 2,
			startSide: "RIGHT",
			startLine: 2,
			startCol: 5,
			endCol: 12,
			at: expect.any(String),
		});
		expect(thread).toMatchObject({
			id: "T12-1",
			subject: "line",
			author: "Octo_Cat",
			body: "Why not a map?",
			excerpt: "Why not a map?",
			commit: pr.head(),
			loaded: true,
		});
		// The fake's hunk (GitHub's view) agrees with the clone's rows.
		expect(thread.code).toMatchObject({
			source: "clone",
			snapshot: { same: true },
		});
		expect(
			thread.code?.rows.filter((r) => r.marked).map((r) => r.newNo),
		).toEqual([2]);
		expect(comments.comments.map((c) => c.body)).toEqual(["Why not a map?"]);
		// The opener's link on GitHub (an agent-suggested comment shows it, CAR-83).
		expect(url).toMatch(
			/^https:\/\/github\.com\/acme\/widget\/pull\/12#discussion_r\d+$/,
		);
		expect(comments.comments[0]?.viewerCan).toEqual({
			update: true,
			delete: true,
		});
	});

	it("joins the kept reads: the overview's threads and comments show it before any Refresh", async () => {
		const { readId } = await session.overview();
		const { thread } = await full(session, request({ startCol: 2, endCol: 7 }));
		expect(thread.code?.anchor).toMatchObject({ startCol: 2, endCol: 7 });
		const view = await session.threads(readId, "full");
		const listed = view.threads.find((t) => t.id === thread.id);
		expect(listed?.anchor).toEqual(thread.anchor);
		expect(listed?.code?.anchor).toEqual(thread.anchor);
		expect(listed?.code?.source).toBe("clone");
		const { threads } = await session.comments(readId, [thread.id]);
		expect(threads[0]?.comments.map((c) => c.body)).toEqual(["Why not a map?"]);
		// A new read (a reload's Refresh) has it from GitHub, the same.
		const fresh = await session.overview(0);
		const again = (await session.threads(fresh.readId, "full")).threads.find(
			(t) => t.id === thread.id,
		);
		expect(again?.anchor).toEqual(thread.anchor);
		expect(again?.body).toBe("Why not a map?");
		// The code window's anchor too: the span is painted after a reload.
		expect(again?.code?.source).toBe("clone");
		expect(again?.code?.anchor).toEqual(thread.anchor);
	});

	it("answered after the post and one read of where the PR's newest threads are: no comments read, its own from the post's answer (CAR-419, CAR-464)", async () => {
		const { readId } = await session.overview();
		await session.threads(readId, "full");
		const from = pr.ghLog().length;
		const { thread, comments } = await full(session, request());
		const calls = pr
			.ghLog()
			.slice(from)
			// One call a line, a query's own lines indented or a brace.
			.split(/\n(?=[a-z])/)
			.filter((l) => l.trim());
		// The post, then one read of the newest threads' places and first
		// comment ids: no comments' text or lists, no thread by id, never
		// all the PR's threads.
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatch(
			/^api -X POST repos\/acme\/widget\/pulls\/12\/comments /,
		);
		const read = calls[1] ?? "";
		expect(read.match(/reviewThreads\(\w+: \d+\)/g)).toEqual([
			"reviewThreads(last: 5)",
		]);
		expect(read).toContain("first: comments(first: 1) { nodes { id } }");
		expect(read).not.toMatch(
			/body|author|comments\(first: 100\)|comments\(last: /,
		);
		expect(posts()).toHaveLength(1);
		expect(thread).toMatchObject({ id: "T12-1", resolved: false });
		expect(comments.comments).toMatchObject([
			{
				body: "Why not a map?",
				author: "Octo_Cat",
				viewerCan: { update: true, delete: true },
			},
		]);
		// In the kept reads as GitHub listed it.
		const { threads } = await session.comments(readId, [thread.id]);
		expect(threads[0]?.comments.map((c) => c.body)).toEqual(["Why not a map?"]);
	});

	it("another thread on the same line, same text, posted at the same moment (listed first, while GitHub lagged): the answer is its own thread, by its comment (a regression guard, CAR-464)", async () => {
		tweak({ threadUnlisted: true });
		const req = request();
		writeWaits.sleep = async (ms) => {
			waited.push(ms);
			if (waited.length > 1) return;
			// Another tab's post of the same text on the same line lands
			// right after this one, before GitHub lists either.
			execFileSync(
				"gh",
				[
					"api",
					"-X",
					"POST",
					"repos/acme/widget/pulls/12/comments",
					"-H",
					"Accept: application/vnd.github.full+json",
					"--input",
					"-",
				],
				{
					// Someone else's: the same text, its own client id.
					input: JSON.stringify({
						body: postedBody({ ...req, clientId: "other" }),
						commit_id: req.commit,
						path: req.path,
						line: req.line,
						side: req.side,
					}),
				},
			);
			listReplies(process.env.CRB_FAKE_GH ?? "");
		};
		const { thread, comments, url } = await full(session, req);
		// Its own (T12-1), not the newest one on the same line (T12-2).
		expect(stored()).toHaveLength(3);
		expect(thread).toMatchObject({ id: "T12-1", author: "Octo_Cat" });
		expect(thread.anchor).toMatchObject({
			path: "a.txt",
			side: "RIGHT",
			line: 2,
		});
		expect(comments.threadId).toBe("T12-1");
		expect(comments.comments.map((c) => c.id)).toEqual(["C12-1"]);
		const rest = JSON.parse(
			execFileSync("gh", [
				"api",
				"repos/acme/widget/pulls/12/comments",
				"--paginate",
				"--slurp",
			]).toString(),
		) as { id: number; node_id: string }[][];
		const mine = rest.flat().find((c) => c.node_id === "C12-1");
		expect(url).toBe(
			`https://github.com/acme/widget/pull/12#discussion_r${mine?.id}`,
		);
		// The kept reads list both, each once.
		const { readId } = await session.overview();
		const listed = (await session.threads(readId, "full")).threads.map(
			(t) => t.id,
		);
		expect(listed.filter((id) => id === "T12-1")).toHaveLength(1);
	});

	it("a reply landed before GitHub listed the new thread: the answer reads it in full and keeps the reply, never the opener alone (CAR-464)", async () => {
		tweak({ threadUnlisted: true });
		writeWaits.sleep = async (ms) => {
			waited.push(ms);
			if (waited.length > 1) return;
			// A bot answers the new comment at once, before GitHub's GraphQL
			// lists the thread.
			const rest = JSON.parse(
				execFileSync("gh", [
					"api",
					"repos/acme/widget/pulls/12/comments",
					"--paginate",
					"--slurp",
				]).toString(),
			) as { id: number; node_id: string }[][];
			const opener = rest.flat().find((c) => c.node_id === "C12-1");
			execFileSync(
				"gh",
				[
					"api",
					"-X",
					"POST",
					`repos/acme/widget/pulls/12/comments/${opener?.id}/replies`,
					"-H",
					"Accept: application/vnd.github.full+json",
					"--input",
					"-",
				],
				{ input: JSON.stringify({ body: "Done already" }) },
			);
			listReplies(process.env.CRB_FAKE_GH ?? "");
		};
		const { thread, comments } = await full(session, request());
		expect(thread.id).toBe("T12-1");
		expect(comments.comments.map((c) => c.body)).toEqual([
			"Why not a map?",
			"Done already",
		]);
		expect(thread.commentCount).toBe(2);
		const { readId } = await session.overview();
		const kept = await session.comments(readId, [thread.id]);
		expect(kept.threads[0]?.comments.map((c) => c.body)).toEqual([
			"Why not a map?",
			"Done already",
		]);
	});

	it("not among the PR's newest threads (five started since, while GitHub lagged): found among all of them, then read (CAR-419)", async () => {
		tweak({ threadUnlisted: true });
		writeWaits.sleep = async (ms) => {
			waited.push(ms);
			if (waited.length > 1) return;
			// GitHub lists it now, and five threads others started after it.
			const path = process.env.CRB_FAKE_GH ?? "";
			listReplies(path);
			const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
			const graph = s.prs[12]?.graphql as { reviewThreads: unknown[] };
			for (let i = 0; i < 5; i++) {
				graph.reviewThreads.push(
					reviewThread({ path: "a.txt", line: 26 }, [
						threadComment({
							login: "rev",
							text: `Later ${i}`,
							commit: pr.head(),
						}),
					]),
				);
			}
			writeFileAtomic(path, JSON.stringify(s, null, "\t"));
		};
		const from = pr.ghLog().length;
		const { thread, comments } = await full(session, request());
		const calls = pr.ghLog().slice(from);
		expect(thread.id).toBe("T12-1");
		expect(comments.comments.map((c) => c.body)).toEqual(["Why not a map?"]);
		// The newest five, after each wait; then all of them, and its re-read.
		expect(calls.match(/reviewThreads\(last: 5\)/g)).toHaveLength(3);
		expect(calls).toMatch(/reviewThreads\(first: /);
		expect(calls).toMatch(
			/node\(id: \$id\) \{\s*\.\.\. on PullRequestReviewThread/,
		);
		expect(posts()).toHaveLength(1);
	});

	it("a range across lines, a range from LEFT to RIGHT, and a LEFT line: GitHub's exact lines", async () => {
		const cases: [Partial<NewThreadRequest>, Partial<Stored>][] = [
			[
				{
					startSide: "RIGHT",
					startLine: 1,
					side: "RIGHT",
					line: 3,
					startCol: 2,
					endCol: 4,
				},
				{ startLine: 1, line: 3, diffSide: "RIGHT", startDiffSide: "RIGHT" },
			],
			[
				{ startSide: "LEFT", startLine: 2, side: "RIGHT", line: 2 },
				{ startLine: 2, line: 2, diffSide: "RIGHT", startDiffSide: "LEFT" },
			],
			[
				{ side: "LEFT", line: 2 },
				{
					startLine: 2,
					originalStartLine: null,
					line: 2,
					diffSide: "LEFT",
					startDiffSide: null,
				},
			],
		];
		for (const [where, sent] of cases) {
			const { thread } = await full(session, request(where));
			expect(stored().at(-1)).toMatchObject(sent);
			const side = where.side ?? "RIGHT";
			expect(thread.anchor).toMatchObject({
				side,
				line: where.line,
				startSide: where.startSide ?? side,
				startLine: where.startLine ?? where.line,
			});
			expect(thread.anchor?.startCol ?? null).toBe(where.startCol ?? null);
			expect(thread.anchor?.endCol ?? null).toBe(where.endCol ?? null);
		}
		// A range starting on LEFT and ending on RIGHT on the same number is
		// a range, not one line.
		expect(
			placeOf(
				request({ startSide: "LEFT", startLine: 2, side: "RIGHT", line: 2 }),
			),
		).toMatchObject({ start: { side: "LEFT", line: 2 } });
	});

	it("a range from RIGHT to LEFT goes to GitHub as asked (it takes one whose start comes first in the diff)", async () => {
		const { thread } = await full(
			session,
			request({ startSide: "RIGHT", startLine: 1, side: "LEFT", line: 2 }),
		);
		expect(stored().at(-1)).toMatchObject({
			startDiffSide: "RIGHT",
			originalStartLine: 1,
			diffSide: "LEFT",
			originalLine: 2,
		});
		expect(thread.anchor).toMatchObject({
			startSide: "RIGHT",
			startLine: 1,
			side: "LEFT",
			line: 2,
		});
	});

	it("a range starting LEFT on a context line: the anchor is the old number, though GitHub's startLine reads back the new one", async () => {
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		lines[1] = "line 2 changed";
		lines[25] = "line 26 changed";
		// Two lines on top: old line 1 is new line 3.
		const now = pr.moveHead({
			"a.txt": `${["top 1", "top 2", ...lines].join("\n")}\n`,
		});
		const s = await Session.open(pr.arg, process.cwd());
		const { thread } = await full(
			s,
			request({
				commit: now,
				startSide: "LEFT",
				startLine: 1,
				side: "LEFT",
				line: 2,
			}),
		);
		// GitHub's quirk, reproduced by the fake.
		expect(stored().at(-1)).toMatchObject({
			startLine: 3,
			originalStartLine: 1,
			startDiffSide: "LEFT",
		});
		expect(thread.anchor).toMatchObject({
			startSide: "LEFT",
			startLine: 1,
			side: "LEFT",
			line: 2,
		});
		expect(
			thread.code?.rows.filter((r) => r.marked).map((r) => r.oldNo),
		).toEqual([1, 2]);
	});

	it("with no original line, a LEFT start is never GitHub's current startLine (the new number there)", () => {
		const node = {
			...reviewThread({
				path: "a.txt",
				line: 5,
				originalLine: null,
				startLine: 3,
				originalStartLine: null,
				diffSide: "LEFT",
				startDiffSide: "LEFT",
			}),
			id: "T1",
		};
		const [t] = mapThreads([node], { prAuthor: "rev", viewer: "Octo_Cat" });
		expect(t?.anchor).toMatchObject({
			startSide: "LEFT",
			startLine: 5,
			side: "LEFT",
			line: 5,
		});
	});

	it("a range across two hunks goes as asked (GitHub takes it); a line between hunks is refused before GitHub (CAR-293)", async () => {
		const { thread } = await full(
			session,
			request({ startSide: "RIGHT", startLine: 2, side: "RIGHT", line: 26 }),
		);
		expect(thread.anchor).toMatchObject({ startLine: 2, line: 26 });
		const sent = posts().length;
		const between = await refused(
			full(session, request({ side: "RIGHT", line: 15 })),
		);
		expect(between.code).toBe("invalid");
		expect(between.message).toBe(SAME_AS_BASE);
		expect(posts()).toHaveLength(sent);
	});

	it("a RIGHT line GitHub's diff hasn't (the since view can show one: a line put back as the base had it) is refused before gh, with why; the hunk's own context lines are taken (CAR-293)", async () => {
		// a.txt line 2 changed: GitHub's hunk is lines 1–5 (three of context).
		const before = stored().length;
		for (const req of [
			request({ line: 6 }),
			// A range with one end outside: refused as well, whichever end.
			request({ startSide: "RIGHT", startLine: 6, line: 26 }),
			request({ startSide: "RIGHT", startLine: 2, line: 6 }),
		]) {
			const e = await refused(full(session, req));
			expect(e.code).toBe("invalid");
			expect(e.message).toBe(SAME_AS_BASE);
		}
		expect(posts()).toHaveLength(0);
		expect(stored()).toHaveLength(before);
		// Line 5, the hunk's last context line: taken.
		const { thread } = await full(session, request({ line: 5 }));
		expect(thread.anchor).toMatchObject({ side: "RIGHT", line: 5 });
		expect(posts()).toHaveLength(1);
	});

	it("GitHub's 422 on RIGHT lines the snapshot's diff has: its diff moved on, so the PR moved on (stale, refresh); on LEFT lines it stays gone (CAR-293)", async () => {
		const unresolved = {
			op: "comment" as const,
			status: 422,
			message: "pull_request_review_thread.line could not be resolved",
		};
		tweak({ failNext: unresolved });
		const right = await refused(full(session, request({ line: 2 })));
		expect(right.code).toBe("stale");
		expect(right.message).toMatch(/moved on/);
		tweak({ failNext: unresolved });
		const left = await refused(
			full(session, request({ side: "LEFT", line: 26 })),
		);
		expect(left.code).toBe("gone");
		// Another refusal on checked RIGHT lines (a 404: the PR gone from
		// reach) isn't the PR moving on: it keeps its own answer.
		tweak({ failNext: { op: "comment", status: 404 } });
		const missing = await refused(full(session, request({ line: 2 })));
		expect(missing.code).toBe("gone");
		expect(missing.message).not.toMatch(/moved on/);
	});

	it("a RIGHT line past the file's end is refused before gh, though within three lines of its last change (CAR-293)", async () => {
		// new.txt is one line, all added: GitHub's hunk ends at line 1.
		const e = await refused(
			full(session, request({ path: "new.txt", line: 2 })),
		);
		expect(e.code).toBe("invalid");
		expect(posts()).toHaveLength(0);
		const { thread } = await full(
			session,
			request({ path: "new.txt", line: 1 }),
		);
		expect(thread.anchor).toMatchObject({ side: "RIGHT", line: 1 });
	});

	/**
	 * A force-push on GitHub: the PR's head becomes a new commit on the
	 * merge base (the current head's tree), so the old head is no longer
	 * one of the PR's commits. Its oid.
	 */
	const forcePush = () => {
		const repoGit = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: pr.repo.path,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		const rewritten = repoGit(
			"commit-tree",
			`${pr.head()}^{tree}`,
			"-p",
			pr.mergeBase,
			"-m",
			"rewritten",
		);
		repoGit("update-ref", "refs/pull/12/head", rewritten);
		const path = process.env.CRB_FAKE_GH ?? "";
		const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
		const pr12 = s.prs[12];
		if (!pr12?.view) throw new Error("no PR 12");
		pr12.view = { ...pr12.view, headRefOid: rewritten };
		writeFileAtomic(path, JSON.stringify(s, null, "\t"));
		return rewritten;
	};

	it("a thread posted on an earlier commit while its read's placements are being computed is placed all the same, without a Refresh (CAR-233)", async () => {
		const review = await session.review();
		const key = review.files[0]?.clusters[0]?.key ?? "";
		await session.setStates(review.revision, [{ key, state: "reviewed" }]);
		const ps1 = pr.head();
		const { readId } = await session.overview();
		// The job is held once it has read the threads: provably running,
		// without the new one, when the post lands.
		const ps1Revision = session.info().patchsets[0]?.revision;
		let entered = false;
		let open = () => {};
		const gate = new Promise<void>((r) => {
			open = r;
		});
		placingHooks.afterRead = async (job) => {
			if (job.revision !== ps1Revision || job.readId !== readId) return;
			entered = true;
			await gate;
		};
		try {
			expect(await session.placements({ patchset: 1 }, readId)).toEqual({
				pending: true,
			});
			await vi.waitFor(() => expect(entered).toBe(true));
			const { thread } = await full(
				session,
				request({ earlier: true, commit: ps1, line: 2 }),
			);
			placingHooks.afterRead = null;
			open();
			await vi.waitFor(
				async () => {
					const answer = await session.placements({ patchset: 1 }, readId);
					expect("pending" in answer).toBe(false);
					if ("pending" in answer) return;
					expect(answer.threads.map((t) => t.id)).toContain(thread.id);
				},
				{ timeout: 20_000, interval: 50 },
			);
		} finally {
			placingHooks.afterRead = null;
			open();
		}
	});

	for (const earlier of [false, true]) {
		it(`a force-push while the post is on its way (${earlier ? "an earlier patch set's commit" : "the head"}): GitHub moves it onto the new head, so it is removed again and refused, nothing left on GitHub (CAR-233)`, async () => {
			const review = await session.review();
			const key = review.files[0]?.clusters[0]?.key ?? "";
			await session.setStates(review.revision, [{ key, state: "reviewed" }]);
			const before = stored().length;
			const path = process.env.CRB_FAKE_GH ?? "";
			tweak({ hold: ["comment"] });
			const out = session
				.startThread(
					request({ ...(earlier ? { earlier: true } : {}), line: 2 }),
				)
				.then(
					() => null,
					(e: unknown) => e,
				);
			// The post is out (held at GitHub): the head moves meanwhile.
			await vi.waitFor(() => expect(posts()).toHaveLength(1), {
				timeout: 10_000,
			});
			forcePush();
			release(path, "comment");
			const error = await out;
			expect(error).toBeInstanceOf(WriteRefusedError);
			expect((error as WriteRefusedError).code).toBe("stale");
			expect((error as WriteRefusedError).message).toMatch(/force-push/);
			// Removed again: nothing of it left on GitHub.
			expect(pr.ghLog()).toMatch(
				/-X DELETE repos\/acme\/widget\/pulls\/comments\//,
			);
			expect(stored()).toHaveLength(before + 1);
			expect(stored().at(-1)).toMatchObject({ removed: true });
		});
	}

	it("a force-push moved the post and removing it failed: refused, yet its id is in doubt, so a first press again finds it on GitHub and posts nothing (CAR-550)", async () => {
		const review = await session.review();
		const key = review.files[0]?.clusters[0]?.key ?? "";
		await session.setStates(review.revision, [{ key, state: "reviewed" }]);
		const path = process.env.CRB_FAKE_GH ?? "";
		tweak({ hold: ["comment"], failNext: { op: "delete", status: 500 } });
		const req = request({ line: 2 });
		const out = full(session, req).then(
			() => null,
			(e: unknown) => e,
		);
		await vi.waitFor(() => expect(posts()).toHaveLength(1), {
			timeout: 10_000,
		});
		forcePush();
		release(path, "comment");
		const error = await out;
		expect(error).toBeInstanceOf(LandedRefusedError);
		expect((error as Error).message).toMatch(/removing it failed/);
		const from = pr.ghLog().length;
		const second = await full(session, { ...req, retry: false });
		expect(pr.ghLog().slice(from)).toMatch(/pulls\/12\/comments --paginate/);
		// Answered with the comment GitHub has, where it landed.
		expect(second.thread.id).toBe("T12-1");
		expect(second.comments.comments[0]?.body).toBe("Why not a map?");
		expect(posts()).toHaveLength(1);
	});

	it("an agent block's posted record that can't be read: looked for on GitHub all the same, then posted once (CAR-550)", async () => {
		expect(session.agent).not.toBeNull();
		const read = vi
			.spyOn(AgentHost.prototype, "postedBlock")
			.mockRejectedValue(new Error("the agent ref can't be read"));
		try {
			const from = pr.ghLog().length;
			const { thread } = await full(
				session,
				request({ clientId: "ag.t1.m1.0" }),
			);
			expect(read).toHaveBeenCalledWith("t1", "m1", 0);
			expect(pr.ghLog().slice(from)).toMatch(/pulls\/12\/comments --paginate/);
			expect(thread.id).toBe("T12-1");
			expect(posts()).toHaveLength(1);
		} finally {
			read.mockRestore();
		}
	});

	it("an earlier patch set's commit a force-push dropped from the PR: refused before GitHub, which would silently put it on the head (CAR-233)", async () => {
		const review = await session.review();
		const key = review.files[0]?.clusters[0]?.key ?? "";
		await session.setStates(review.revision, [{ key, state: "reviewed" }]);
		const ps1 = pr.head();
		const rewritten = forcePush();
		const sent = posts().length;
		const gone = await refused(
			full(session, request({ earlier: true, commit: ps1, line: 2 })),
		);
		expect(gone.code).toBe("invalid");
		expect(gone.message).toMatch(/no longer in the PR/);
		expect(posts()).toHaveLength(sent);
		// What GitHub does with such a commit_id (the fake models it): the
		// comment lands on the head, not on PS1's commit; postThread sees
		// that and removes it again.
		const direct = await postThread(
			{ owner: "acme", repo: "widget", number: 12 },
			ps1,
			{ subject: "line", path: "a.txt", side: "RIGHT", line: 2 },
			"direct",
			"https://github.com/acme/widget/pull/12",
		).then(
			() => null,
			(e: unknown) => e,
		);
		expect((direct as WriteRefusedError).code).toBe("stale");
		expect(stored().at(-1)).toMatchObject({
			removed: true,
			first: {
				nodes: [
					expect.objectContaining({ originalCommit: { oid: rewritten } }),
				],
			},
		});
	});

	it("on an earlier patch set's commit on purpose: RIGHT lines of that commit's diff, a patch set's head only, starting none (CAR-233)", async () => {
		// No patch set yet: no commit is one.
		const none = await refused(full(session, request({ earlier: true })));
		expect(none.code).toBe("stale");
		// PS1 on the head; then a comment marked earlier on it is taken.
		const review = await session.review();
		const key = review.files[0]?.clusters[0]?.key ?? "";
		await session.setStates(review.revision, [{ key, state: "reviewed" }]);
		expect(session.info().patchsets).toHaveLength(1);
		// The PR moves on: PS1's head is an older commit of it now.
		const ps1 = pr.head();
		const later = pr.moveHead({ "later.txt": "one\ntwo\n" });
		const { thread } = await full(
			session,
			request({ earlier: true, commit: ps1, line: 2 }),
		);
		expect(thread.anchor).toMatchObject({ side: "RIGHT", line: 2 });
		expect(stored().at(-1)).toMatchObject({
			line: 2,
			diffSide: "RIGHT",
			first: {
				nodes: [expect.objectContaining({ originalCommit: { oid: ps1 } })],
			},
		});
		expect(session.info().patchsets).toHaveLength(1);
		// Not in that commit's diff against its base, though in the head's
		// (later.txt), or between its hunks: GitHub's 422 (the fake checks
		// it) → gone.
		for (const req of [
			request({ earlier: true, commit: ps1, path: "later.txt", line: 1 }),
			request({ earlier: true, commit: ps1, line: 15 }),
		]) {
			expect((await refused(full(session, req))).code).toBe("gone");
		}
		// The new head isn't a patch set: no earlier comment goes there.
		expect(
			(
				await refused(
					full(
						session,
						request({
							earlier: true,
							commit: later,
							path: "later.txt",
							line: 1,
						}),
					),
				)
			).code,
		).toBe("stale");
		// Old lines, or not a patch set's head: refused, nothing posted.
		const sent = posts().length;
		const left = await refused(
			full(session, request({ earlier: true, side: "LEFT", line: 26 })),
		);
		expect(left.code).toBe("invalid");
		const stray = await refused(
			full(session, request({ earlier: true, commit: pr.mergeBase })),
		);
		expect(stray.code).toBe("stale");
		expect(posts()).toHaveLength(sent);
		expect(none.code).toBe("stale");
	});

	it("a LEFT line counts in the base: one in a hunk is taken, one between hunks is GitHub's 422 → gone (CAR-217)", async () => {
		// a.txt's base line 26 is removed (inside a hunk); base 15 is between hunks.
		const { thread } = await full(session, request({ side: "LEFT", line: 26 }));
		expect(thread.anchor).toMatchObject({ side: "LEFT", line: 26 });
		expect(stored().at(-1)).toMatchObject({ line: 26, diffSide: "LEFT" });
		const before = stored().length;
		const between = await refused(
			full(session, request({ side: "LEFT", line: 15 })),
		);
		expect(between.code).toBe("gone");
		expect(stored()).toHaveLength(before);
	});

	it("a file comment: subject_type file, no lines, on any file of the diff", async () => {
		const { thread } = await full(
			session,
			request({
				subject: "file",
				path: "new.txt",
				side: undefined,
				line: undefined,
			}),
		);
		// GitHub reports a file thread on line 1; carbonless on none.
		expect(stored().at(-1)).toMatchObject({
			path: "new.txt",
			subjectType: "FILE",
			line: 1,
			originalLine: 1,
			diffSide: "RIGHT",
		});
		expect(thread).toMatchObject({
			line: null,
			currentLine: null,
			subject: "file",
			path: "new.txt",
			anchor: null,
			code: null,
			body: "Why not a map?",
		});
		expect(stored().at(-1)?.comments.nodes[0]?.body).toMatch(
			/\n\n<!-- crb:v1 id=n\d+ -->$/,
		);
	});

	it("GitHub's 422 for a line or a file not in its diff → gone (404), nothing posted", async () => {
		const before = stored().length;
		// A RIGHT line is checked here first (CAR-293); a LEFT one by GitHub.
		expect((await refused(full(session, request({ line: 15 })))).code).toBe(
			"invalid",
		);
		expect(
			(await refused(full(session, request({ side: "LEFT", line: 15 })))).code,
		).toBe("gone");
		expect(
			(
				await refused(
					full(
						session,
						request({
							subject: "file",
							path: "nope.txt",
							side: undefined,
							line: undefined,
						}),
					),
				)
			).code,
		).toBe("gone");
		expect(stored()).toHaveLength(before);
	});

	it("a pending review → 409 pending-review with the files link; nothing pending made; the warning shows", async () => {
		scenario({}, [{ author: { login: "Octo_Cat" }, state: "PENDING" }]);
		const before = stored().length;
		const error = await refused(full(session, request()));
		expect(error.code).toBe("pending-review");
		expect(error.url).toBe("https://github.com/acme/widget/pull/12/files");
		expect(stored()).toHaveLength(before);
		expect((await session.overview()).pendingReview).toEqual({
			url: "https://github.com/acme/widget/pull/12/files",
		});
	});

	it("a selection made on another head → 409 stale, nothing sent", async () => {
		const error = await refused(
			full(session, request({ commit: "f".repeat(40) })),
		);
		expect(error.code).toBe("stale");
		expect(posts()).toHaveLength(0);
	});

	it("invalid requests are refused before GitHub", async () => {
		const bad: Partial<NewThreadRequest>[] = [
			{ body: "  \n" },
			{ body: "x".repeat(65536) },
			{ clientId: "has space" },
			{ clientId: "x-->" },
			{ side: "UP" as "LEFT" },
			{ line: 0 },
			{ startSide: "RIGHT", startLine: 5, line: 2 },
			{ startSide: "RIGHT" },
			{ startCol: 3 },
			{ startCol: 4, endCol: 4 },
			{ startCol: -1, endCol: 4 },
			{ subject: "file", startCol: 1, endCol: 2 },
			{ subject: "file" },
			// A region (CAR-165): a file comment's, exactly one.
			{ region: { side: "new", commit: pr.head(), x: 0, y: 0, w: 1, h: 1 } },
			...[
				{ side: "left", commit: pr.head(), x: 0, y: 0, w: 1, h: 1 },
				{ side: "new", commit: "HEAD", x: 0, y: 0, w: 1, h: 1 },
				{ side: "new", commit: pr.head(), x: -1, y: 0, w: 1, h: 1 },
				{ side: "new", commit: pr.head(), x: 0, y: 0, w: 0, h: 1 },
				{ side: "new", commit: pr.head(), x: 0.5, y: 0, w: 1, h: 1 },
				{ side: "new", commit: pr.head(), x: "1", y: 0, w: 1, h: 1 },
				"new@x:1,2,3,4",
			].map((region) => ({
				subject: "file" as const,
				side: undefined,
				line: undefined,
				region: region as unknown as NewThreadRequest["region"],
			})),
			{ commit: "HEAD" },
			{ path: "" },
		];
		for (const more of bad) {
			const error = await refused(full(session, request(more)));
			expect(error.code, JSON.stringify(more)).toBe("invalid");
		}
		expect(posts()).toHaveLength(0);
		expect(newThreadProblem(request())).toBeNull();
		expect(newThreadProblem(null)).not.toBeNull();
	});

	it("the post lands but the answer is lost: the retry returns the same thread, nothing posted twice, after a restart too", async () => {
		tweak({ failNext: { op: "comment", status: 502, afterWrite: true } });
		const req = request({ startCol: 0, endCol: 3 });
		const lost = await full(session, req).then(
			() => null,
			(e: unknown) => e,
		);
		expect(lost).toBeInstanceOf(GhError);
		expect(lost).not.toBeInstanceOf(WriteRefusedError);
		expect(stored()).toHaveLength(2);
		const again = await full(session, { ...req, retry: true });
		expect(again.thread.id).toBe("T12-1");
		expect(again.thread.anchor).toMatchObject({ startCol: 0, endCol: 3 });
		// crb restarted: the new session finds it on GitHub by its client id.
		const restarted = await Session.open(pr.arg, process.cwd());
		const third = await full(restarted, { ...req, retry: true });
		expect(third.thread.id).toBe("T12-1");
		expect(third.url).toBe(again.url);
		expect(again.url).toEqual(expect.any(String));
		expect(posts()).toHaveLength(1);
		expect(stored()).toHaveLength(2);
	});

	it("a post left in doubt, then the same client id's first press (another device's, no retry): looked for on GitHub first, answered as it is, never posted twice (CAR-550)", async () => {
		tweak({ failNext: { op: "comment", status: 502, afterWrite: true } });
		const req = request();
		await expect(full(session, req)).rejects.toBeInstanceOf(GhError);
		expect(posts()).toHaveLength(1);
		const from = pr.ghLog().length;
		const again = await full(session, { ...req, retry: false });
		expect(again.thread.id).toBe("T12-1");
		expect(pr.ghLog().slice(from)).toMatch(/pulls\/12\/comments --paginate/);
		expect(posts()).toHaveLength(1);
	});

	it("a lost answer, then the head moves: the retry still returns the thread, not stale, and posts nothing", async () => {
		tweak({ failNext: { op: "comment", status: 502, afterWrite: true } });
		const req = request();
		await expect(full(session, req)).rejects.toBeInstanceOf(GhError);
		const path = process.env.CRB_FAKE_GH ?? "";
		const before = JSON.parse(readFileSync(path, "utf8")) as Scenario;
		const now = pr.moveHead({ "later.txt": "later\n" });
		const prs = before.prs;
		const pr12 = prs[12];
		if (!pr12) throw new Error("no PR 12");
		pr12.view = prView({ headRefOid: now, baseRefName: "main" });
		tweak({ prs });
		// The thread started PS1 on the old head before it posted: the review
		// stays pinned there, the retry finds the thread.
		const restarted = await Session.open(pr.arg, process.cwd());
		expect(restarted.info()).toMatchObject({
			snapshotHead: req.commit,
			currentHead: now,
			patchset: 1,
		});
		const again = await full(restarted, { ...req, retry: true });
		expect(again.thread.id).toBe("T12-1");
		// A fresh one on the new head, not viewed, is stale.
		const stale = await refused(full(restarted, request({ commit: now })));
		expect(stale.code).toBe("stale");
		expect(posts()).toHaveLength(1);
	});

	it("an unknown outcome: the retry lists again after each wait before posting, as GitHub may make it late", async () => {
		tweak({ failNext: { op: "comment", status: 502 } });
		const req = request();
		await expect(full(session, req)).rejects.toBeInstanceOf(GhError);
		// GitHub makes it while the retry waits (its first wait).
		writeWaits.sleep = async (ms) => {
			waited.push(ms);
			if (waited.length === 1) {
				execFileSync(
					"gh",
					[
						"api",
						"-X",
						"POST",
						"repos/acme/widget/pulls/12/comments",
						"-H",
						"Accept: application/vnd.github.full+json",
						"--input",
						"-",
					],
					{
						input: JSON.stringify({
							body: postedBody(req),
							commit_id: req.commit,
							path: req.path,
							line: req.line,
							side: req.side,
						}),
					},
				);
			}
		};
		const { thread } = await full(session, { ...req, retry: true });
		expect(thread.id).toBe("T12-1");
		expect(waited[0]).toBe(300);
		// The failed attempt and GitHub's late one; no third.
		expect(posts()).toHaveLength(2);
		expect(stored()).toHaveLength(2);
	});

	it("a resend while the first attempt runs waits for it; a resend after it is answered without posting", async () => {
		tweak({ commentDelayMs: 300 });
		const req = request();
		const [first, second] = await Promise.all([
			full(session, req),
			full(session, { ...req, retry: true }),
		]);
		expect(second.thread.id).toBe(first.thread.id);
		const third = await full(session, req);
		expect(third.thread.id).toBe(first.thread.id);
		expect(posts()).toHaveLength(1);
	});

	it("findThread (CAR-502): waits for a post still on its way and finds it, after a restart too; GitHub having none, null; never posts", async () => {
		tweak({ commentDelayMs: 300 });
		const req = request();
		const posting = full(session, req);
		const found = await session.findThread(req.clientId);
		const first = await posting;
		expect(found?.thread.id).toBe(first.thread.id);
		expect(found?.comments.comments[0]?.id).toBe(
			first.comments.comments[0]?.id,
		);
		const restarted = await Session.open(pr.arg, process.cwd());
		expect((await restarted.findThread(req.clientId))?.thread.id).toBe(
			first.thread.id,
		);
		// Another client id: GitHub has none under it.
		expect(await restarted.findThread(request().clientId)).toBeNull();
		expect(posts()).toHaveLength(1);
		const bad = await refused(session.findThread("no spaces"));
		expect(bad.code).toBe("invalid");
	});

	it("a retry whose first attempt didn't land posts it; one carrying another client id doesn't count", async () => {
		const other = await full(session, request());
		tweak({ failNext: { op: "comment", status: 502 } });
		const req = request();
		await expect(full(session, req)).rejects.toBeInstanceOf(GhError);
		const { thread } = await full(session, { ...req, retry: true });
		expect(posts()).toHaveLength(3);
		expect(other.thread.id).toBe("T12-1");
		expect(thread.id).toBe("T12-2");
		expect(stored()).toHaveLength(3);
	});

	it("GitHub's GraphQL lagging: re-read until it lists the thread; never listed, a 502 whose resend doesn't post again", async () => {
		tweak({ threadUnlisted: true });
		catchUp = 2;
		const { thread } = await full(session, request());
		expect(thread.id).toBe("T12-1");
		expect(waited).toEqual([300, 1000]);

		tweak({ threadUnlisted: true });
		catchUp = Number.POSITIVE_INFINITY;
		const req = request();
		const error = await full(session, req).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(GhError);
		expect(error).not.toBeInstanceOf(WriteRefusedError);
		listReplies(process.env.CRB_FAKE_GH ?? "");
		const later = await full(session, { ...req, retry: true });
		expect(later.thread.id).toBe("T12-2");
		expect(posts()).toHaveLength(2);
	});

	it("an edit keeps the marker and its span; from and the dedupe compare without it", async () => {
		const { thread, comments } = await full(
			session,
			request({ startCol: 1, endCol: 6 }),
		);
		const id = comments.comments[0]?.id ?? "";
		const edited = await session.editThreadComment(thread.id, id, {
			body: "Why not a Map?",
			from: "Why not a map?",
			force: false,
		});
		expect(edited.comment?.body).toBe("Why not a Map?");
		expect(stored().at(-1)?.comments.nodes[0]?.body).toMatch(
			/^Why not a Map\?\n\n<!-- crb:v1 id=n\d+ span=2:1-2:6 -->$/,
		);
		// The same text again: done, nothing sent.
		const log = pr.ghLog();
		await session.editThreadComment(thread.id, id, {
			body: "Why not a Map?",
			from: "Why not a map?",
			force: false,
		});
		expect(pr.ghLog().slice(log.length)).not.toContain("-X PATCH");
		const fresh = await session.overview(0);
		const again = (await session.threads(fresh.readId, "full")).threads.find(
			(t) => t.id === thread.id,
		);
		expect(again?.anchor).toMatchObject({ startCol: 1, endCol: 6 });
		expect(again?.body).toBe("Why not a Map?");
	});

	it("as of a cutoff or as someone else: writes-off, nothing sent", async () => {
		const other = await Session.open(pr.arg, process.cwd(), () => {}, {
			viewer: "someone-else",
		});
		expect((await refused(full(other, request()))).code).toBe("writes-off");
		expect(posts()).toHaveLength(0);
	});

	it("a new thread's tags GitHub would drop go escaped, before the marker; it reads back as typed", async () => {
		const req = request({ body: "Why not List<String>?" });
		const { thread, comments } = await full(session, req);
		expect(stored().at(-1)?.comments.nodes[0]?.body).toBe(
			`Why not List\\<String>?\n\n<!-- crb:v1 id=${req.clientId} -->`,
		);
		expect(thread.body).toBe("Why not List<String>?");
		expect(comments.comments[0]?.body).toBe("Why not List<String>?");
		expect(postedBody(request({ clientId: "a1", body: "<T>" }))).toBe(
			"\\<T>\n\n<!-- crb:v1 id=a1 -->",
		);
	});

	it("postedBody: the marker with the posted lines, only with a span", () => {
		expect(postedBody(request({ clientId: "a1" }))).toBe(
			"Why not a map?\n\n<!-- crb:v1 id=a1 -->",
		);
		expect(
			postedBody(
				request({
					clientId: "a1",
					startLine: 1,
					startSide: "LEFT",
					line: 3,
					startCol: 0,
					endCol: 9,
				}),
			),
		).toBe("Why not a map?\n\n<!-- crb:v1 id=a1 span=1:0-3:9 -->");
	});

	it("a file comment on an image region: the marker carries the box, and the answer's thread has it (CAR-165)", async () => {
		const region = {
			side: "new" as const,
			commit: pr.head(),
			x: 3,
			y: 4,
			w: 20,
			h: 10,
		};
		const req = request({
			subject: "file",
			side: undefined,
			line: undefined,
			region,
		});
		expect(newThreadProblem(req)).toBeNull();
		expect(postedBody({ ...req, clientId: "a1" })).toBe(
			`Why not a map?\n\n<!-- crb:v1 id=a1 region=new@${pr.head()}:3,4,20,10 -->`,
		);
		const { thread } = await session.startThread(req);
		expect(thread).toMatchObject({
			subject: "file",
			region,
			body: "Why not a map?",
		});
		expect(stored().at(-1)?.comments.nodes[0]?.body).toContain(
			`region=new@${pr.head()}:3,4,20,10 -->`,
		);
	});
});

describe("commentLeft", () => {
	let pr: PrFixture;
	afterEach(async () => {
		await pr.cleanup();
	});

	const compares = () => pr.ghLog().match(/compare\//g)?.length ?? 0;
	const scenario12 = (over: Partial<Scenario> = {}, head = pr.head()) =>
		pr.scenario({
			...over,
			prs: {
				12: {
					view: prView({ headRefOid: head, baseRefName: "main" }),
					graphql: {
						commits: [
							{
								commit: {
									oid: pr.mergeBase,
									committedDate: "2026-01-01T00:00:00Z",
								},
							},
						],
						reviews: [],
						reviewThreads: [],
						comments: [],
					},
				},
			},
		});
	const line = (
		commit: string,
		clientId: string,
		more: Partial<NewThreadRequest> = {},
	): NewThreadRequest => ({
		clientId,
		body: "Here",
		attemptedAt: new Date().toISOString(),
		retry: false,
		path: "a.txt",
		commit,
		subject: "line",
		side: "LEFT",
		line: 2,
		...more,
	});

	it("GitHub's merge base is the snapshot's left side: true, one compare per snapshot, a LEFT comment posted", async () => {
		pr = createPrFixture();
		scenario12();
		const s = await Session.open(pr.arg, process.cwd());
		await s.overview();
		expect(await s.commentLeft()).toBe(true);
		expect((await s.overview(0)).commentLeft).toBe(true);
		expect(compares()).toBe(1);
		// Its smallest answer: no files.
		expect(pr.ghLog()).toContain(
			`compare/main...${pr.head()}?per_page=1&page=2 --jq .merge_base_commit.sha`,
		);
		const { thread } = await full(s, line(pr.head(), "l0"));
		expect(thread.anchor).toMatchObject({ side: "LEFT", line: 2 });
	});

	it("never held up: the overview answers at once, true until GitHub says; then false, LEFT lines refused (400), RIGHT posted", async () => {
		pr = createPrFixture();
		// GitHub's merge base isn't the snapshot's left side.
		// GitHub's answer waits until the overview is in: an overview that
		// waited for it would never come.
		scenario12({
			mergeBases: { [pr.head()]: "e".repeat(40) },
			hold: ["compare"],
		});
		const s = await Session.open(pr.arg, process.cwd());
		const first = await s.overview();
		expect(first.commentLeft).toBe(true);
		release(process.env.CRB_FAKE_GH ?? "", "compare");
		expect(await s.commentLeft()).toBe(false);
		expect(compares()).toBe(1);
		expect((await s.overview()).commentLeft).toBe(false);
		scenario12();
		for (const req of [
			line(pr.head(), "l1"),
			line(pr.head(), "l2", {
				startSide: "LEFT",
				startLine: 2,
				side: "RIGHT",
				line: 2,
			}),
		]) {
			const error = await full(s, req).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(WriteRefusedError);
			expect((error as WriteRefusedError).code).toBe("invalid");
			expect((error as WriteRefusedError).message).toMatch(/base/);
		}
		expect(pr.ghLog()).not.toMatch(/-X POST/);
		const right = await full(s, line(pr.head(), "l3", { side: "RIGHT" }));
		expect(right.thread.anchor).toMatchObject({ side: "RIGHT", line: 2 });
		expect(compares()).toBe(1);
		// GitHub's diff isn't the snapshot's here: a RIGHT line outside the
		// snapshot's diff isn't refused as "same as the base" (it may be in
		// GitHub's); GitHub decides, and its 422 stays gone, never "moved
		// on" (CAR-293).
		const posted = (pr.ghLog().match(/-X POST/g) ?? []).length;
		const outside = await s
			.startThread(line(pr.head(), "l4", { side: "RIGHT", line: 15 }))
			.catch((e: unknown) => e);
		expect(outside).toBeInstanceOf(WriteRefusedError);
		expect((outside as WriteRefusedError).message).not.toBe(SAME_AS_BASE);
		expect((outside as WriteRefusedError).code).toBe("gone");
		expect((pr.ghLog().match(/-X POST/g) ?? []).length).toBe(posted + 1);
	});

	it("a started review of a PR then merged: asked against the PR's own base commit, where GitHub still puts its LEFT lines (gallery #11)", async () => {
		pr = createPrFixture();
		scenario12();
		const first = await Session.open(pr.arg, process.cwd());
		const review = await first.review();
		const key = review.files[0]?.clusters[0]?.key ?? "";
		await first.setStates(review.revision, [{ key, state: "reviewed" }]);
		await first.close();
		// Merged by a merge commit: main now holds the head.
		pr.moveMain();
		const merged = (baseRefOid?: string) =>
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							state: "MERGED",
							...(baseRefOid ? { baseRefOid } : {}),
						}),
						graphql: { reviews: [], reviewThreads: [], comments: [] },
					},
				},
			});
		merged(pr.mergeBase);
		const s = await Session.open(pr.arg, process.cwd());
		expect(s.snapshot().base).toBe(pr.mergeBase);
		expect(await s.commentLeft()).toBe(true);
		expect(pr.ghLog()).toContain(`compare/${pr.mergeBase}...${pr.head()}`);
		// Without GitHub's base commit, the branch: fails closed.
		merged();
		const t = await Session.open(pr.arg, process.cwd());
		expect(await t.commentLeft()).toBe(false);
	});

	it("a post checks LEFT lines against the snapshot it started on, though a Refresh moves the session meanwhile", async () => {
		pr = createPrFixture();
		scenario12({ hold: ["restList"] });
		const s = await Session.open(pr.arg, process.cwd());
		const then = pr.head();
		// A retry: it lists the PR's comments first (held), then posts.
		const posting = full(s, line(then, "l9", { retry: true }));
		await vi.waitFor(
			() => expect(pr.ghLog()).toMatch(/pulls\/12\/comments --paginate/),
			{
				timeout: 10_000,
			},
		);
		// Meanwhile the PR moves on, to a head GitHub has another base for.
		const now = pr.moveHead({ "later.txt": "later\n" });
		scenario12(
			{ mergeBases: { [now]: "e".repeat(40) }, hold: ["restList"] },
			now,
		);
		await s.refresh();
		expect(s.snapshot().head).toBe(now);
		release(process.env.CRB_FAKE_GH ?? "", "restList");
		const { thread } = await posting;
		expect(thread.anchor).toMatchObject({
			side: "LEFT",
			line: 2,
			commit: then,
		});
	});

	it("asked again when a Refresh brings another base commit under a snapshot that stays", async () => {
		pr = createPrFixture();
		const withBase = (baseRefOid: string) =>
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							baseRefOid,
						}),
						graphql: { reviews: [], reviewThreads: [], comments: [] },
					},
				},
			});
		withBase(pr.mergeBase);
		const s = await Session.open(pr.arg, process.cwd());
		const review = await s.review();
		const key = review.files[0]?.clusters[0]?.key ?? "";
		await s.setStates(review.revision, [{ key, state: "reviewed" }]);
		expect(await s.commentLeft()).toBe(true);
		// GitHub's base for the PR now holds the head.
		withBase(pr.head());
		await s.refresh();
		expect(s.snapshot().base).toBe(pr.mergeBase);
		expect(await s.commentLeft()).toBe(false);
	});

	it("where nothing is written (--viewer someone else) it isn't asked", async () => {
		pr = createPrFixture();
		scenario12();
		const s = await Session.open(pr.arg, process.cwd(), () => {}, {
			viewer: "someone-else",
		});
		expect((await s.overview()).commentLeft).toBe(true);
		expect(await s.commentLeft()).toBe(true);
		expect(compares()).toBe(0);
	});

	it("a pinned head: asked for the pinned commit", async () => {
		pr = createPrFixture();
		const then = pr.head();
		const now = pr.moveHead({ "later.txt": "later\n" });
		pr.scenario({
			mergeBases: { [then]: "e".repeat(40) },
			prs: {
				12: {
					view: prView({ headRefOid: now, baseRefName: "main" }),
					graphql: {
						commits: [
							{ commit: { oid: then, committedDate: "2026-01-02T00:00:00Z" } },
							{ commit: { oid: now, committedDate: "2026-01-04T00:00:00Z" } },
						],
						reviews: [],
						reviewThreads: [],
						comments: [],
					},
				},
			},
		});
		const s = await Session.open(pr.arg, process.cwd(), () => {}, {
			head: parseHead(then),
		});
		expect(await s.commentLeft()).toBe(false);
		expect(pr.ghLog()).toContain(`...${then}`);
	});

	it("a failed compare: true meanwhile; a write asks again", async () => {
		pr = createPrFixture();
		scenario12({ mergeBases: { [pr.head()]: "nope" } });
		const s = await Session.open(pr.arg, process.cwd());
		expect((await s.overview()).commentLeft).toBe(true);
		await expect(s.commentLeft()).rejects.toBeInstanceOf(GhError);
		scenario12();
		const before = compares();
		const { thread } = await full(s, line(pr.head(), "l4"));
		expect(thread.anchor).toMatchObject({ side: "LEFT" });
		// The write asked again rather than take the failure as the answer.
		expect(compares()).toBe(before + 1);
	});
});
