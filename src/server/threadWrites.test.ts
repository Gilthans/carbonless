import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../../test/fake-gh/atomic.mjs";
import {
	type HoldOp,
	listReplies,
	prView,
	release,
	reviewThread,
	type Scenario,
	threadComment,
} from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import type { AttentionKind, PrAttention } from "../shared/attention";
import { MAX_REPLY, type ReplyRequest } from "../shared/types";
import { type KeepDeps, keepsSettled, keepWaits } from "./attention/handoff";
import { GhError, WriteRefusedError } from "./errors";
import { OverviewRead } from "./overviewRead";
import { Session } from "./session";
import type { ThreadCodeSource } from "./threadCode";
import {
	editProblem,
	findReply,
	LIST_WAITS_MS,
	replyProblem,
	replyToThread,
	setResolved,
	type ThreadWriteTarget,
	writesOff,
	writeWaits,
} from "./threadWrites";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** T12-0's comment ids before any reply. */
const KNOWN = ["C12-0", "C12-0-1"];

/**
 * The viewer is the fake's gh login, Octo_Cat; the PR author octo-author.
 * Thread T12-0 was opened by the viewer and answered by the author; T12-1
 * was opened by rev.
 */
describe("thread writes", () => {
	let pr: PrFixture;
	let session: Session;
	let ids = 0;

	const said = (login: string, text: string, m: number) =>
		threadComment({
			login,
			text,
			createdAt: `2026-01-03T10:0${m}:00Z`,
			commit: pr.head(),
		});
	const threads = (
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
							reviewThread({ path: "a.txt", line: 2 }, [
								said("Octo_Cat", "Should this expire?", 1),
								said("octo-author", "Why would it?", 2),
							]),
							reviewThread({ path: "a.txt", line: 26 }, [
								said("rev", "Typo", 3),
							]),
						],
						reviews,
					},
				},
			},
			...over,
		});
	/** The scenario as the fake gh has stored it (its writes included). */
	const stored = () =>
		JSON.parse(readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8")) as {
			prs: Record<
				string,
				{
					graphql: {
						reviewThreads: {
							isResolved: boolean;
							comments: { nodes: { body?: string }[] };
						}[];
					};
				}
			>;
		};
	const bodies = (i: number) =>
		stored().prs[12]?.graphql.reviewThreads[i]?.comments.nodes.map(
			(c) => c.body,
		);
	const log = () => pr.ghLog().split("\n");
	const writeCalls = () =>
		log().filter((l) => /^api -X POST|resolveReviewThread/.test(l));
	/** Reads of one thread by id (a write's re-read). */
	const threadReads = () =>
		(
			pr
				.ghLog()
				.match(/node\(id: \$id\) \{\s*\.\.\. on PullRequestReviewThread/g) ?? []
		).length;
	const request = (body: string, more: Partial<ReplyRequest> = {}) => ({
		body,
		attemptedAt: new Date().toISOString(),
		retry: false,
		clientId: `c${++ids}`,
		knownCommentIds: KNOWN,
		...more,
	});
	const reply = (
		body: string,
		more: Partial<ReplyRequest> = {},
		s: Session = session,
	) => s.replyToThread("T12-0", request(body, more));
	const thread0 = async (s: Session = session) =>
		(await s.threads((await s.overview()).readId, "full")).threads.find(
			(t) => t.id === "T12-0",
		);

	/** The waits a write took (writeWaits), none of them real. */
	let waited: number[] = [];
	/** GitHub's GraphQL lists the replies held back after this many waits. */
	let catchUp = Number.POSITIVE_INFINITY;
	const catchUpAfter = (n: number) => {
		catchUp = n;
	};
	const realSleep = writeWaits.sleep;

	beforeEach(async () => {
		waited = [];
		catchUp = Number.POSITIVE_INFINITY;
		writeWaits.sleep = async (ms) => {
			waited.push(ms);
			if (waited.length >= catchUp) listReplies(process.env.CRB_FAKE_GH ?? "");
		};
		pr = createPrFixture();
		threads();
		session = await Session.open(pr.arg, process.cwd());
		// The page has the threads before it writes to one.
		await session.threads((await session.overview()).readId, "summary");
	});
	afterEach(async () => {
		writeWaits.sleep = realSleep;
		// Never the GraphQL reply, which would join a pending review.
		expect(pr.ghLog()).not.toContain("addPullRequestReviewThreadReply");
		await pr.cleanup();
	});

	it("reply posts via REST to the thread's first comment and returns the new comment and attention", async () => {
		const { readId } = await session.overview();
		expect(await thread0()).toMatchObject({
			attention: ["Octo_Cat"],
			yourTurn: true,
			commentCount: 2,
			viewerCan: { reply: true, resolve: true, unresolve: false },
		});
		const answer = await reply("It's a cache.\n");
		expect(writeCalls()).toHaveLength(1);
		expect(writeCalls()[0]).toMatch(
			/^api -X POST repos\/acme\/widget\/pulls\/12\/comments\/1000\/replies /,
		);
		expect(answer).toMatchObject({
			threadId: "T12-0",
			resolved: false,
			commentCount: 3,
			attention: ["octo-author"],
			yourTurn: false,
			viewerCan: { reply: true, resolve: true, unresolve: false },
			comment: { author: "Octo_Cat", body: "It's a cache.\n", pending: false },
		});
		expect(answer.comments.comments.map((c) => c.author)).toEqual([
			"Octo_Cat",
			"octo-author",
			"Octo_Cat",
		]);
		expect(answer.comments.comments.at(-1)?.id).toBe(answer.comment?.id);
		// The posted comment's link on GitHub (an agent-suggested comment shows it, CAR-83).
		expect(answer.url).toMatch(
			/^https:\/\/github\.com\/acme\/widget\/pull\/12#discussion_r\d+$/,
		);
		// The kept read agrees until the next Refresh.
		expect(await thread0()).toMatchObject({
			commentCount: 3,
			attention: ["octo-author"],
		});
		const { threads: view } = await session.comments(readId, ["T12-0"]);
		expect(view[0]?.comments).toHaveLength(3);
	});

	it("a held reply left unreleased (a test failing first) doesn't hang the fixture's cleanup", async () => {
		threads({ hold: ["reply"] });
		const fixtureScenario = process.env.CRB_FAKE_GH;
		const first = reply("Done").catch((e: unknown) => e);
		await vi.waitFor(() => expect(writeCalls()).toHaveLength(1), {
			timeout: 10_000,
		});
		// Cleanup opens the gate and waits for the write, within its bound.
		await pr.cleanup();
		expect(process.env.CRB_FAKE_GH).not.toBe(fixtureScenario);
		await first;
	});

	it("a resend while the first attempt still runs waits for it and doesn't post again", async () => {
		// The first attempt's post is held until the resend is in.
		threads({ hold: ["reply"] });
		const clientId = "same";
		const first = reply("Done", { clientId });
		await vi.waitFor(() => expect(writeCalls()).toHaveLength(1), {
			timeout: 10_000,
		});
		// The connection dropped: the client resends.
		const again = reply("Done", { clientId, retry: true });
		release(process.env.CRB_FAKE_GH ?? "", "reply");
		const [a, b] = await Promise.all([first, again]);
		expect(bodies(0)).toEqual(["Should this expire?", "Why would it?", "Done"]);
		expect(writeCalls()).toHaveLength(1);
		expect(b.comment?.id).toBe(a.comment?.id);
		expect(b.commentCount).toBe(3);
	});

	it("a resend after a reload finds the reply posted: in this session, and on GitHub for a new one", async () => {
		const clientId = "reloaded";
		const first = await reply("Done", { clientId });
		// The answer never reached the page; after a reload it resends.
		const again = await reply("Done", { clientId, retry: true });
		expect(again.comment?.id).toBe(first.comment?.id);
		expect(writeCalls()).toHaveLength(1);
		// crb restarted too: GitHub's comments say it's there.
		const fresh = await Session.open(pr.arg, process.cwd());
		await fresh.threads((await fresh.overview()).readId, "summary");
		const found = await reply("Done", { clientId, retry: true }, fresh);
		expect(found.comment?.id).toBe(first.comment?.id);
		expect(found.url).toBe(first.url);
		expect(first.url).toEqual(expect.any(String));
		expect(writeCalls()).toHaveLength(1);
		expect(bodies(0)).toHaveLength(3);
	});

	it("a resend of a reply GitHub doesn't list yet is answered from what this session posted", async () => {
		threads({ replyUnlisted: true });
		const first = await reply("Done", { clientId: "unlisted" });
		const again = await reply("Done", { clientId: "unlisted", retry: true });
		expect(writeCalls()).toHaveLength(1);
		expect(again.comment?.id).toBe(first.comment?.id);
		expect(bodies(0)).toHaveLength(3);
	});

	it("a retry after an unknown outcome looks again while GitHub lags, then doesn't post twice", async () => {
		threads({
			replyUnlisted: true,
			failNext: { op: "reply", status: 502, afterWrite: true },
		});
		await expect(reply("Done", { clientId: "doubt" })).rejects.toBeInstanceOf(
			GhError,
		);
		// GitHub lists it only after the retry's first wait.
		catchUpAfter(1);
		const answer = await reply("Done", { clientId: "doubt", retry: true });
		expect(waited).toEqual([LIST_WAITS_MS[0]]);
		expect(writeCalls()).toHaveLength(1);
		expect(bodies(0)).toEqual(["Should this expire?", "Why would it?", "Done"]);
		expect(answer.comment?.body).toBe("Done");
	});

	it("a reply found by the dedupe leaves the pending-review warning as it was", async () => {
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
					graphql: {
						reviewThreads: [
							reviewThread({ path: "a.txt", line: 2 }, [
								said("Octo_Cat", "Should this expire?", 1),
								said("octo-author", "Why would it?", 2),
								said("Octo_Cat", "Done", 3),
							]),
						],
						reviews: [{ author: { login: "Octo_Cat" }, state: "PENDING" }],
					},
				},
			},
		});
		const { readId } = await session.overview(0);
		await session.threads(readId, "summary");
		expect((await session.overview()).pendingReview).not.toBeNull();
		const answer = await reply("Done", { retry: true });
		expect(answer.comment?.id).toBe("C12-0-2");
		expect(writeCalls()).toEqual([]);
		expect((await session.overview()).pendingReview).not.toBeNull();
	});

	it("a retried reply that already landed is not posted again", async () => {
		threads({ failNext: { op: "reply", status: 502, afterWrite: true } });
		const clientId = "lost";
		const first = await reply("Done", { clientId }).catch((e) => e);
		expect(first).toBeInstanceOf(GhError);
		expect(first).not.toBeInstanceOf(WriteRefusedError);
		expect(bodies(0)).toEqual(["Should this expire?", "Why would it?", "Done"]);
		const answer = await reply("Done  ", { clientId, retry: true });
		expect(bodies(0)).toEqual(["Should this expire?", "Why would it?", "Done"]);
		expect(writeCalls()).toHaveLength(1);
		expect(answer.comment).toMatchObject({ id: "C12-0-2", body: "Done" });
		expect(answer.commentCount).toBe(3);
		// The re-read that found it is in the kept read with the answer: a
		// reload from here lists it.
		const { readId } = await session.overview();
		const kept = await session.comments(readId, ["T12-0"]);
		expect(kept.threads[0]?.comments.map((c) => c.body)).toEqual([
			"Should this expire?",
			"Why would it?",
			"Done",
		]);
		expect(await thread0()).toMatchObject({ commentCount: 3 });
	});

	it("a reply's tags GitHub would drop go escaped; the comment reads as typed, and its retry finds it", async () => {
		threads({ failNext: { op: "reply", status: 502, afterWrite: true } });
		const clientId = "lt";
		const typed = "List<String> and <T>, `Map<K>`, a < b";
		await expect(reply(typed, { clientId })).rejects.toBeInstanceOf(GhError);
		expect(bodies(0)?.at(-1)).toBe("List\\<String> and \\<T>, `Map<K>`, a < b");
		const answer = await reply(typed, { clientId, retry: true });
		expect(writeCalls()).toHaveLength(1);
		expect(answer.comment).toMatchObject({ id: "C12-0-2", body: typed });
	});

	it("a retry whose first attempt didn't land posts it", async () => {
		threads({ failNext: { op: "reply", status: 502 } });
		const clientId = "failed";
		await expect(reply("Done", { clientId })).rejects.toBeInstanceOf(GhError);
		expect(bodies(0)).toHaveLength(2);
		const answer = await reply("Done", { clientId, retry: true });
		expect(bodies(0)).toEqual(["Should this expire?", "Why would it?", "Done"]);
		expect(answer.comment?.body).toBe("Done");
	});

	it("a retry doesn't take an identical comment the client knew, or another reply's, for this one", async () => {
		const first = await reply("Same");
		const id = first.comment?.id ?? "";
		// Known when this one was first sent.
		await reply("Same", { retry: true, knownCommentIds: [...KNOWN, id] });
		expect(bodies(0)?.filter((b) => b === "Same")).toHaveLength(2);
		// Unknown to the client, but another reply this session posted.
		const ids3 = (await thread0())?.commentCount;
		expect(ids3).toBe(4);
		await reply("Same", { retry: true });
		expect(bodies(0)?.filter((b) => b === "Same")).toHaveLength(3);
	});

	it("GitHub not listing the reply yet: re-read, then the posted comment is added", async () => {
		threads({ replyUnlisted: true });
		const before = threadReads();
		const answer = await reply("Later <b>");
		// The first re-read and one after each wait (in the background once
		// the kept read has the thread's comments, CAR-419).
		await session.writeFollowUps();
		expect(threadReads() - before).toBe(3);
		expect(waited).toEqual(LIST_WAITS_MS);
		expect(answer).toMatchObject({
			commentCount: 3,
			attention: ["octo-author"],
			comment: {
				body: "Later <b>",
				// GitHub keeps <b> (closing it): no escape for a tag it keeps.
				html: '<p dir="auto">Later <b></b></p>',
				author: "Octo_Cat",
			},
		});
		const { readId } = await session.overview();
		const { threads: view } = await session.comments(readId, ["T12-0"]);
		expect(
			view[0]?.comments.filter((c) => c.body === "Later <b>"),
		).toHaveLength(1);
		expect((await thread0())?.commentCount).toBe(3);
	});

	it("GitHub listing it after a moment: no more re-reads than needed", async () => {
		threads({ replyUnlisted: true });
		catchUpAfter(1);
		const before = threadReads();
		const answer = await reply("Soon");
		await session.writeFollowUps();
		expect(threadReads() - before).toBe(2);
		expect(answer.commentCount).toBe(3);
	});

	it("posted, then the thread is gone: 200 with the reply, from the kept copy", async () => {
		await session.comments((await session.overview()).readId, ["T12-0"]);
		threads({ replyDeletesThread: true });
		const answer = await reply("Bye");
		expect(answer).toMatchObject({ commentCount: 3, comment: { body: "Bye" } });
	});

	it("pending review → 409 pending-review with url ending /files, nothing stored; it shows until a reply posts", async () => {
		expect((await session.overview()).pendingReview).toBeNull();
		threads({}, [
			{ author: { login: "Octo_Cat" }, state: "PENDING", submittedAt: null },
		]);
		const refused = await reply("Hi").catch((e) => e);
		expect(refused).toBeInstanceOf(WriteRefusedError);
		expect(refused).toMatchObject({
			code: "pending-review",
			url: "https://github.com/acme/widget/pull/12/files",
		});
		expect(bodies(0)).toHaveLength(2);
		expect((await session.overview()).pendingReview).toEqual({
			url: "https://github.com/acme/widget/pull/12/files",
		});
		// Discarded on GitHub: the next reply posts, and the warning goes.
		threads();
		await reply("Hi");
		expect((await session.overview()).pendingReview).toBeNull();
	});

	it("resolve and unresolve flip resolved; resolved empties attention", async () => {
		const resolved = await session.setThreadResolved("T12-0", true);
		expect(resolved).toMatchObject({
			resolved: true,
			attention: [],
			yourTurn: false,
			viewerCan: { reply: true, resolve: false, unresolve: true },
		});
		expect(stored().prs[12]?.graphql.reviewThreads[0]?.isResolved).toBe(true);
		expect((await thread0())?.resolved).toBe(true);
		const open = await session.setThreadResolved("T12-0", false);
		expect(open).toMatchObject({
			resolved: false,
			attention: ["Octo_Cat"],
			yourTurn: true,
		});
		// Idempotent.
		await expect(
			session.setThreadResolved("T12-0", false),
		).resolves.toMatchObject({ resolved: false });
	});

	describe("keeping a replying reviewer's request (CAR-47)", () => {
		const asked = {
			reviewRequests: [{ __typename: "User", login: "Octo_Cat" }],
		};
		const requestWrites = () =>
			(
				JSON.parse(
					readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8"),
				) as Scenario
			).requestWrites;
		const pullReads = () =>
			log().filter((l) => l === "api repos/acme/widget/pulls/12").length;
		/** Home's cached set, with the viewer holding it as `kind`. */
		const home = (
			kind: AttentionKind | null,
			author = "octo-author",
		): KeepDeps & { refreshed: number } => {
			const deps = {
				refreshed: 0,
				knownAttention: (): PrAttention => ({
					holders:
						kind === null
							? [
									{
										login: author,
										kind: "author",
										reason: "author",
										since: null,
									},
								]
							: [{ login: "Octo_Cat", kind, reason: "", since: null }],
					author,
					reviewers: [],
					state: "OPEN",
					draft: false,
				}),
				refreshPr: async () => {
					deps.refreshed++;
				},
			};
			return deps;
		};
		const replyKeeping = (body: string, keep: KeepDeps) =>
			session.replyToThread("T12-0", request(body), keep);
		const realKeepSleep = keepWaits.sleep;
		beforeEach(() => {
			keepWaits.sleep = async () => {};
		});
		afterEach(async () => {
			await keepsSettled();
			keepWaits.sleep = realKeepSleep;
		});

		it("a holder's reply re-requests their review once GitHub drops it", async () => {
			// GitHub still lists the viewer for two reads after the reply.
			threads({ dropRequestOnComment: 2 }, [], asked);
			const keep = home("requested");
			await replyKeeping("It's a cache.", keep);
			await keepsSettled();
			expect(requestWrites()).toEqual([
				{
					method: "POST",
					number: 12,
					reviewers: ["Octo_Cat"],
					team_reviewers: [],
				},
			]);
			// Two reads still listed the viewer, the third didn't.
			expect(pullReads()).toBe(3);
			expect(keep.refreshed).toBe(1);
		});

		it("each request kind keeps the request: requested, rerequested, kept, pending", async () => {
			for (const kind of ["rerequested", "kept", "pending"] as const) {
				threads({ dropRequestOnComment: 1 }, [], asked);
				await replyKeeping(`As ${kind}`, home(kind));
				await keepsSettled();
				expect(requestWrites(), kind).toHaveLength(1);
			}
		});

		it("a reply by someone not holding as a reviewer writes nothing", async () => {
			// Holding as a commenter's author would, or not holding at all.
			for (const keep of [
				home(null),
				home("commented"),
				home("requested", "Octo_Cat"),
			]) {
				threads({}, [], asked);
				await replyKeeping("Thanks", keep);
				await keepsSettled();
				expect(requestWrites()).toBeUndefined();
			}
			expect(pullReads()).toBe(0);
		});

		it("without Home's cached facts, GitHub isn't read for it and nothing is written", async () => {
			threads({}, [], asked);
			let asked2 = 0;
			await replyKeeping("Thanks", {
				knownAttention: () => {
					asked2++;
					return null;
				},
				refreshPr: async () => {},
			});
			await keepsSettled();
			expect(asked2).toBe(1);
			expect(pullReads()).toBe(0);
			expect(requestWrites()).toBeUndefined();
		});

		it("not pending at the keep's first read (a stale cache): no write, one read", async () => {
			// Never asked on GitHub, though Home's cached set says so; or
			// dropped before the keep's first read could see it.
			for (const [over, view] of [
				[{}, {}],
				[{}, asked],
			] as const) {
				threads(over, [], view);
				const before = pullReads();
				await replyKeeping("Thanks", home("requested"));
				await keepsSettled();
				expect(pullReads() - before).toBe(1);
				expect(requestWrites()).toBeUndefined();
			}
		});

		/** Between the keep's first read and its next, `by` takes the viewer out on github.com (an event, unlike GitHub's drop). */
		const withdrawnBy = (by: string) => {
			const path = process.env.CRB_FAKE_GH ?? "";
			const state = { withdrawn: false };
			keepWaits.sleep = async () => {
				if (state.withdrawn) return;
				state.withdrawn = true;
				const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
				const pr12 = s.prs[12] as {
					view: { reviewRequests?: unknown[] };
					graphql: { attentionRequests?: unknown[] };
				};
				pr12.view.reviewRequests = [];
				pr12.graphql.attentionRequests = [
					{
						__typename: "ReviewRequestRemovedEvent",
						createdAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
						actor: { __typename: "User", login: by },
						requestedReviewer: { __typename: "User", login: "Octo_Cat" },
					},
				];
				s.requestDrops = [];
				writeFileAtomic(path, JSON.stringify(s, null, "\t"));
			};
			return state;
		};

		it("a withdrawal by someone else while the keep waits is never undone", async () => {
			threads({ dropRequestOnComment: 5 }, [], asked);
			const state = withdrawnBy("octo-author");
			await replyKeeping("It's a cache.", home("requested"));
			await keepsSettled();
			expect(state.withdrawn).toBe(true);
			expect(log().some((l) => l.includes("query RequestRemovals"))).toBe(true);
			expect(requestWrites()).toBeUndefined();
		});

		it("a reviewer withdrawing themselves on github.com while the keep waits is not re-requested", async () => {
			threads({ dropRequestOnComment: 5 }, [], asked);
			const state = withdrawnBy("Octo_Cat");
			await replyKeeping("It's a cache.", home("requested"));
			await keepsSettled();
			expect(state.withdrawn).toBe(true);
			expect(requestWrites()).toBeUndefined();
		});

		it("a request GitHub never drops is not re-sent", async () => {
			// Still listed after every one of keepRequest's reads.
			threads({ dropRequestOnComment: 100 }, [], asked);
			await replyKeeping("It's a cache.", home("requested"));
			await keepsSettled();
			expect(pullReads()).toBe(10);
			expect(requestWrites()).toBeUndefined();
		});

		it("the reply's answer doesn't wait for the keep", async () => {
			threads({ hold: ["pull"], dropRequestOnComment: 1 }, [], asked);
			const answer = await replyKeeping("It's a cache.", home("requested"));
			expect(answer.comment?.body).toBe("It's a cache.");
			// The keep's read is out, held: nothing written yet.
			await vi.waitFor(() => expect(pullReads()).toBe(1), { timeout: 10_000 });
			expect(requestWrites()).toBeUndefined();
			release(process.env.CRB_FAKE_GH ?? "", "pull");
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

		it("a failed reply keeps nothing", async () => {
			threads({ failNext: { op: "reply", status: 403 } }, [], asked);
			await expect(replyKeeping("No", home("requested"))).rejects.toThrow();
			await keepsSettled();
			expect(pullReads()).toBe(0);
			expect(requestWrites()).toBeUndefined();
		});
	});

	describe("a write GitHub took shows in the kept read at once, its re-read still out", () => {
		/** Reads of threads' comments by id (a write's re-read has one). */
		const contentReads = () =>
			(pr.ghLog().match(/nodes\(ids: \[/g) ?? []).length;
		const gh = () => process.env.CRB_FAKE_GH ?? "";
		/** Sets the fake gh's `hold`, the rest of what it stored kept. */
		const hold = (ops: HoldOp[]) => {
			const s = stored() as unknown as Scenario;
			s.hold = ops;
			writeFileAtomic(gh(), JSON.stringify(s, null, "\t"));
		};
		/**
		 * Runs `write` with its re-read held (the test releases it), once
		 * that re-read is out. A write that reads the thread first (an edit,
		 * a delete) is held at GitHub (`op`) until that read is done.
		 */
		const holdReread = async (
			write: () => Promise<unknown>,
			op?: "edit" | "delete",
		) => {
			const { readId } = await session.overview();
			// The read's own comments are in: only the re-read is held.
			await session.threads(readId, "full");
			const writes = () =>
				(pr.ghLog().match(/^api -X (PATCH|DELETE) /gm) ?? []).length;
			const sent = writes();
			hold(op ? [op] : ["threadContent"]);
			const written = write();
			written.catch(() => {});
			if (op) {
				await vi.waitFor(() => expect(writes()).toBe(sent + 1), {
					timeout: 10_000,
				});
				// Only `hold` changes: the held write keeps it once released.
				hold(["threadContent"]);
			}
			const before = contentReads();
			await vi.waitFor(() => expect(contentReads()).toBe(before + 1), {
				timeout: 10_000,
			});
			return { readId, written };
		};
		const thread = async (readId: string) =>
			(await session.threads(readId, "summary")).threads.find(
				(x) => x.id === "T12-0",
			);
		const bodiesIn = async (readId: string) =>
			(await session.comments(readId, ["T12-0"])).threads[0]?.comments.map(
				(c) => c.body,
			);

		it("a resolve, then an unresolve: the threads say so while the re-read is held", async () => {
			const { readId, written } = await holdReread(() =>
				session.setThreadResolved("T12-0", true),
			);
			expect(stored().prs[12]?.graphql.reviewThreads[0]?.isResolved).toBe(true);
			// A reload asks while GitHub has it: answered now, not after the re-read.
			expect(await thread(readId)).toMatchObject({
				resolved: true,
				attention: [],
				viewerCan: { resolve: false, unresolve: true },
			});
			release(gh(), "threadContent");
			await written;
			const back = await holdReread(() =>
				session.setThreadResolved("T12-0", false),
			);
			expect(await thread(readId)).toMatchObject({
				resolved: false,
				viewerCan: { resolve: true, unresolve: false },
			});
			release(gh(), "threadContent");
			await back.written;
			expect(await thread(readId)).toMatchObject({ resolved: false });
		});

		it("a reply: the comments and the count have it", async () => {
			const { readId, written } = await holdReread(() => reply("Landed"));
			expect(await bodiesIn(readId)).toEqual([
				"Should this expire?",
				"Why would it?",
				"Landed",
			]);
			expect(await thread(readId)).toMatchObject({ commentCount: 3 });
			release(gh(), "threadContent");
			await written;
			expect(await bodiesIn(readId)).toHaveLength(3);
		});

		it("an edit and a delete: the comments have the new text, then lose it", async () => {
			const posted = await reply("Mine");
			const id = posted.comment?.id ?? "";
			const edit = await holdReread(
				() =>
					session.editThreadComment("T12-0", id, {
						body: "Mine, edited",
						from: "Mine",
						force: false,
					}),
				"edit",
			);
			expect(await bodiesIn(edit.readId)).toContain("Mine, edited");
			release(gh(), "threadContent");
			await edit.written;
			const del = await holdReread(
				() => session.deleteThreadComment("T12-0", id),
				"delete",
			);
			expect(await bodiesIn(del.readId)).toEqual([
				"Should this expire?",
				"Why would it?",
			]);
			expect(await thread(del.readId)).toMatchObject({ commentCount: 2 });
			release(gh(), "threadContent");
			await del.written;
		});

		it("a Refresh's read whose summaries come in after a resolve shows it resolved", async () => {
			const { readId: first } = await session.overview();
			await session.threads(first, "full");
			const summaries = () =>
				(pr.ghLog().match(/reviewThreads\(first:/g) ?? []).length;
			const before = summaries();
			hold(["threads"]);
			// The new read's summaries are read before the resolve, held.
			const refreshed = session.refresh();
			refreshed.catch(() => {});
			await vi.waitFor(() => expect(summaries()).toBe(before + 1), {
				timeout: 10_000,
			});
			hold(["threads", "thread"]);
			const reads = threadReads();
			const written = session.setThreadResolved("T12-0", true);
			written.catch(() => {});
			// GitHub has it; the re-read is held.
			await vi.waitFor(() => expect(threadReads()).toBe(reads + 1), {
				timeout: 10_000,
			});
			release(gh(), "threads");
			const { readId } = await session.overview();
			expect(readId).not.toBe(first);
			expect(await thread(readId)).toMatchObject({
				resolved: true,
				attention: [],
			});
			release(gh(), "thread");
			await written;
			await refreshed;
			expect(await thread(readId)).toMatchObject({ resolved: true });
		});

		it("a Refresh's read whose comments come in after a reply has it", async () => {
			const { readId: first } = await session.overview();
			await session.threads(first, "full");
			hold(["threadContent"]);
			const before = contentReads();
			// The new read's comments are read before the reply, held.
			const refreshed = session.refresh();
			refreshed.catch(() => {});
			await vi.waitFor(() => expect(contentReads()).toBe(before + 1), {
				timeout: 10_000,
			});
			const { readId } = await session.overview();
			expect(readId).not.toBe(first);
			hold(["threadContent", "thread"]);
			const reads = threadReads();
			const written = reply("Landed");
			written.catch(() => {});
			await vi.waitFor(() => expect(threadReads()).toBe(reads + 1), {
				timeout: 10_000,
			});
			// The read's comments, as GitHub had them before the reply, come in.
			release(gh(), "threadContent");
			expect(await bodiesIn(readId)).toEqual([
				"Should this expire?",
				"Why would it?",
				"Landed",
			]);
			expect(await thread(readId)).toMatchObject({ commentCount: 3 });
			release(gh(), "thread");
			await written;
			await refreshed;
		});

		it("deleting a thread's last comment drops it at once, one deleted before that GitHub still lists left out", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									said("Octo_Cat", "One", 1),
									said("Octo_Cat", "Two", 2),
								]),
							],
							reviews: [],
						},
					},
				},
				// GraphQL keeps listing a deleted comment a while.
				writeUnlistedMs: 600_000,
			});
			const s2 = await Session.open(pr.arg, process.cwd());
			const r1 = (await s2.overview()).readId;
			await s2.threads(r1, "full");
			await s2.deleteThreadComment("T12-0", "C12-0-1");
			// A Refresh's read: GitHub still lists "Two".
			await s2.refresh();
			const r2 = (await s2.overview()).readId;
			expect(r2).not.toBe(r1);
			await s2.threads(r2, "full");
			const listed = async (readId: string) =>
				(await s2.threads(readId, "summary")).threads.map((t) => t.id);
			const deletes = () =>
				(pr.ghLog().match(/^api -X DELETE /gm) ?? []).length;
			const sent = deletes();
			hold(["delete"]);
			const written = s2.deleteThreadComment("T12-0", "C12-0");
			written.catch(() => {});
			await vi.waitFor(() => expect(deletes()).toBe(sent + 1), {
				timeout: 10_000,
			});
			// The delete's re-read is held once GitHub has it.
			hold(["threadContent"]);
			const before = contentReads();
			await vi.waitFor(() => expect(contentReads()).toBe(before + 1), {
				timeout: 10_000,
			});
			expect(await listed(r2)).toEqual([]);
			expect(await listed(r1)).toEqual([]);
			release(gh(), "threadContent");
			await expect(written).resolves.toEqual({
				threadId: "T12-0",
				gone: true,
			});
			expect(await listed(r2)).toEqual([]);
		});

		it("a re-read that fails leaves the write shown, and reads never wait on it", async () => {
			const { readId } = await session.overview();
			await session.threads(readId, "full");
			// The write goes through; every read of threads' comments fails:
			// answered from GitHub's answer to it all the same (CAR-419).
			threads({ failGraphql: "nodes(ids:" });
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			await expect(
				session.setThreadResolved("T12-0", true),
			).resolves.toMatchObject({ resolved: true });
			await session.writeFollowUps();
			// The background re-read's failure is logged, once.
			expect(
				warn.mock.calls.filter(([line]) =>
					/^crb: a thread write's re-read failed: /.test(String(line)),
				),
			).toHaveLength(1);
			warn.mockRestore();
			expect(stored().prs[12]?.graphql.reviewThreads[0]?.isResolved).toBe(true);
			expect(await thread(readId)).toMatchObject({ resolved: true });
			expect(await bodiesIn(readId)).toHaveLength(2);
		});
	});

	it("a reply then a resolve on one thread land in that order", async () => {
		threads({ replyDelayMs: 800 });
		const replied = reply("First");
		const resolved = session.setThreadResolved("T12-0", true);
		await Promise.all([replied, resolved]);
		const order = writeCalls().map((l) =>
			l.startsWith("api -X") ? "reply" : "resolve",
		);
		expect(order).toEqual(["reply", "resolve"]);
		expect(await thread0()).toMatchObject({ resolved: true, commentCount: 3 });
	});

	describe("answered from the write's own result (CAR-419)", () => {
		/** Every read of GitHub's threads a write or a page could make. */
		const READS: HoldOp[] = ["thread", "threadContent", "threads", "comments"];
		const releaseAll = (ops: HoldOp[]) => {
			for (const op of ops) release(process.env.CRB_FAKE_GH ?? "", op);
		};
		/**
		 * `write`'s answer, which must come while the reads are held: a
		 * bounded wait (the hold never lets a read through), so a write
		 * that waits on one fails here rather than hangs.
		 */
		const unheld = async <T>(write: Promise<T>): Promise<T> => {
			let answer: { value: T } | undefined;
			let failed: unknown;
			write.then(
				(value) => {
					answer = { value };
				},
				(e: unknown) => {
					failed = e;
				},
			);
			await vi.waitFor(
				() => {
					if (failed) throw failed;
					expect(answer).toBeDefined();
				},
				{ timeout: 10_000 },
			);
			return (answer as { value: T }).value;
		};
		const shown = async (readId: string, body: string) =>
			(await session.comments(readId, ["T12-0"])).threads[0]?.comments.filter(
				(c) => c.body === body,
			) ?? [];

		it("a reply: the post only, while every read of GitHub is held; GitHub's copy lands after, the reply once", async () => {
			const { readId } = await session.overview();
			await session.comments(readId, ["T12-0"]);
			threads({ hold: READS });
			const reads = threadReads();
			const answer = await unheld(reply("Quick"));
			expect(answer).toMatchObject({
				threadId: "T12-0",
				commentCount: 3,
				attention: ["octo-author"],
				yourTurn: false,
				comment: { author: "Octo_Cat", body: "Quick", pending: false },
			});
			expect(answer.comments.comments.map((c) => c.body)).toEqual([
				"Should this expire?",
				"Why would it?",
				"Quick",
			]);
			expect(answer.url).toMatch(/#discussion_r\d+$/);
			expect(writeCalls()).toHaveLength(1);
			releaseAll(READS);
			await session.writeFollowUps();
			// GitHub's copy, read in the background, replaced the answer's.
			expect(threadReads()).toBeGreaterThan(reads);
			expect(await shown(readId, "Quick")).toHaveLength(1);
			expect((await thread0())?.commentCount).toBe(3);
		});

		it("a resolve and an unresolve: the mutation only, while every read is held; GitHub's copy agrees after", async () => {
			const { readId } = await session.overview();
			await session.comments(readId, ["T12-0"]);
			threads({ hold: READS });
			const resolved = await unheld(session.setThreadResolved("T12-0", true));
			expect(resolved).toMatchObject({
				resolved: true,
				attention: [],
				viewerCan: { reply: true, resolve: false, unresolve: true },
			});
			expect(resolved.comments.comments).toHaveLength(2);
			expect(writeCalls()).toHaveLength(1);
			expect((await thread0())?.resolved).toBe(true);
			const open = await unheld(session.setThreadResolved("T12-0", false));
			expect(open).toMatchObject({ resolved: false, attention: ["Octo_Cat"] });
			releaseAll(READS);
			await session.writeFollowUps();
			expect(stored().prs[12]?.graphql.reviewThreads[0]?.isResolved).toBe(
				false,
			);
			expect((await thread0())?.resolved).toBe(false);
		});

		it("a read started while GitHub doesn't list the reply yet keeps it; once listed, every read has it once", async () => {
			const { readId } = await session.overview();
			await session.comments(readId, ["T12-0"]);
			// The write's re-read held: still under way when the new read starts.
			threads({ replyUnlisted: true, hold: ["thread"] });
			await unheld(reply("Laggy"));
			// A Refresh (or an agent's read) meanwhile: GitHub lacks the reply.
			const fresh = await session.overview(0);
			expect(fresh.readId).not.toBe(readId);
			expect(await shown(fresh.readId, "Laggy")).toHaveLength(1);
			expect(await shown(readId, "Laggy")).toHaveLength(1);
			// GitHub lists it; the re-read lands: once, on every read.
			listReplies(process.env.CRB_FAKE_GH ?? "");
			release(process.env.CRB_FAKE_GH ?? "", "thread");
			await session.writeFollowUps();
			expect(await shown(readId, "Laggy")).toHaveLength(1);
			expect(await shown(fresh.readId, "Laggy")).toHaveLength(1);
			const later = await session.overview(0);
			expect(await shown(later.readId, "Laggy")).toHaveLength(1);
		});

		it("the background re-read never lands on a closed session's reads, nor starts after close", async () => {
			const { readId } = await session.overview();
			await session.comments(readId, ["T12-0"]);
			threads({ hold: ["thread", "threadContent"] });
			await unheld(reply("Bye"));
			const reads = threadReads();
			// close() waits for the follow-up (its reads aborted), then returns.
			await session.close();
			releaseAll(["thread", "threadContent"]);
			await session.writeFollowUps();
			expect(threadReads()).toBe(reads);
		});

		it("close() doesn't wait out a re-read's pause while GitHub lags", async () => {
			const { readId } = await session.overview();
			await session.comments(readId, ["T12-0"]);
			threads({ replyUnlisted: true });
			// The pause between re-reads never ends by itself.
			let parked = false;
			writeWaits.sleep = () => {
				parked = true;
				return new Promise(() => {});
			};
			await reply("Lagging");
			await vi.waitFor(() => expect(parked).toBe(true), { timeout: 10_000 });
			await session.close();
			await session.writeFollowUps();
		});

		it("a reply GitHub doesn't list yet stays when a later resolve's re-read lands", async () => {
			const { readId } = await session.overview();
			await session.comments(readId, ["T12-0"]);
			threads({ replyUnlisted: true });
			await reply("Stays");
			// Its own re-reads gave up: GitHub still doesn't list it.
			await session.writeFollowUps();
			await session.setThreadResolved("T12-0", true);
			// The resolve's re-read: GitHub's copy, resolved, without the reply.
			await session.writeFollowUps();
			expect(await thread0()).toMatchObject({
				resolved: true,
				commentCount: 3,
			});
			expect(await shown(readId, "Stays")).toHaveLength(1);
			// Listed at last: once, on a read started now too.
			listReplies(process.env.CRB_FAKE_GH ?? "");
			const fresh = await session.overview(0);
			expect(await shown(fresh.readId, "Stays")).toHaveLength(1);
		});

		it("two quick replies GitHub doesn't list yet: the second's re-read keeps the first", async () => {
			const { readId } = await session.overview();
			await session.comments(readId, ["T12-0"]);
			threads({ replyUnlisted: true });
			await reply("One");
			await session.writeFollowUps();
			await reply("Two");
			await session.writeFollowUps();
			expect((await thread0())?.commentCount).toBe(4);
			expect(await shown(readId, "One")).toHaveLength(1);
			expect(await shown(readId, "Two")).toHaveLength(1);
		});
	});

	it("deleted thread → 404 gone", async () => {
		threads({ deletedThreads: ["T12-0"] });
		await expect(reply("Hi")).rejects.toMatchObject({ code: "gone" });
		await expect(
			session.setThreadResolved("T12-0", true),
		).rejects.toMatchObject({ code: "gone" });
		// A thread of another PR is not this one's to write to.
		await expect(
			session.setThreadResolved("T13-0", true),
		).rejects.toMatchObject({ code: "gone" });
		// The cached thread was tried (GitHub said gone); the other PR's never.
		expect(writeCalls()).toHaveLength(2);
	});

	it("GitHub's 404 for a thread that is still there: forbidden, not gone", async () => {
		threads({ failNext: { op: "reply", status: 404 } });
		await expect(reply("Hi")).rejects.toMatchObject({
			code: "forbidden",
			message: "GitHub refused the reply: Not Found",
		});
	});

	it("GitHub 403 → 403 forbidden with GitHub's message", async () => {
		threads({ failNext: { op: "resolve", status: 403 } });
		await expect(
			session.setThreadResolved("T12-0", true),
		).rejects.toMatchObject({
			code: "forbidden",
			message:
				"Octo_Cat does not have permission to resolve this review thread.",
		});
		threads({
			prs: {
				12: {
					view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
					graphql: {
						reviewThreads: [
							reviewThread({ path: "a.txt", line: 2, viewerCanReply: false }, [
								said("rev", "Hm", 1),
							]),
						],
					},
				},
			},
		});
		await expect(reply("Hi")).rejects.toMatchObject({
			code: "forbidden",
			message: "Resource not accessible by integration",
		});
	});

	it("--viewer other → 403 writes-off, no gh write call made", async () => {
		const theirs = await Session.open(pr.arg, process.cwd(), () => {}, {
			viewer: "someone-else",
		});
		expect(theirs.writes()).toBe("viewer");
		const o = await theirs.overview();
		expect(o.writes).toBe("viewer");
		const { threads: list } = await theirs.threads(o.readId, "summary");
		expect(list[0]?.viewerCan).toEqual({
			reply: false,
			resolve: false,
			unresolve: false,
		});
		await expect(reply("Hi", {}, theirs)).rejects.toMatchObject({
			code: "writes-off",
		});
		await expect(theirs.setThreadResolved("T12-0", true)).rejects.toMatchObject(
			{ code: "writes-off" },
		);
		expect(writeCalls()).toEqual([]);
		// The gh login under another spelling is the viewer.
		const self = await Session.open(pr.arg, process.cwd(), () => {}, {
			viewer: "octo-cat",
		});
		expect(self.writes()).toBe("on");
	});

	it("a closed session refuses writes as closed (503)", async () => {
		await session.close();
		await expect(reply("Hi")).rejects.toMatchObject({
			name: "Error",
			message: "The session is closed",
		});
		expect(writeCalls()).toEqual([]);
	});

	describe("a write's re-read in a kept read", () => {
		const nodes = (text: string) => ({
			summary: reviewThread({ path: "a.txt", line: 2 }, [said("rev", text, 1)]),
			content: {
				comments: {
					nodes: [{ ...said("rev", text, 1), id: "C12-0" }],
				},
			},
		});
		const read = () =>
			new OverviewRead({
				ref: { owner: "acme", repo: "widget", number: 12 },
				viewer: "octo-cat",
				writes: "on",
				code: {
					prefetch: () => {},
					window: async () => null,
					code: async () => null,
				} as unknown as ThreadCodeSource,
				base: async () => ({ snapshot: "", ref: "" }),
			});
		const text = async (r: OverviewRead) =>
			(await r.comments(["T12-0"])).threads[0]?.comments[0]?.text;
		const withId = (n: ReturnType<typeof nodes>) => ({
			...n,
			summary: { ...n.summary, id: "T12-0" },
		});

		it("a later re-read wins over an earlier one, whichever is applied last", async () => {
			const r = read();
			await r.threads("full");
			r.applyWrite("T12-0", withId(nodes("newer")), 2, Date.now());
			r.applyWrite("T12-0", withId(nodes("older")), 1, Date.now());
			expect(await text(r)).toBe("newer");
			await r.settled;
		});

		it("is ignored by a read that started after it, and waits for a summary still to come", async () => {
			const startedAt = Date.now() - 1000;
			const late = read();
			late.applyWrite("T12-0", withId(nodes("re-read")), 1, startedAt);
			expect(await text(late)).toBe("Should this expire?");
			await late.settled;
			const early = new OverviewRead({
				ref: { owner: "acme", repo: "widget", number: 12 },
				viewer: "octo-cat",
				writes: "on",
				code: {
					prefetch: () => {},
					window: async () => null,
					code: async () => null,
				} as unknown as ThreadCodeSource,
				base: async () => ({ snapshot: "", ref: "" }),
			});
			// Before its summary is in.
			early.applyWrite("T12-0", withId(nodes("re-read")), 1, Date.now());
			expect(await text(early)).toBe("re-read");
			await early.settled;
		});
	});
});

describe("thread writes off and refused before GitHub", () => {
	const target = (writes: ThreadWriteTarget["writes"]): ThreadWriteTarget => ({
		ref: { owner: "acme", repo: "widget", number: 12 },
		prUrl: "https://github.com/acme/widget/pull/12",
		viewer: "octo-cat",
		writes,
		prAuthor: () => Promise.reject(new Error("no gh")),
		summaryOf: () => {
			throw new Error("no read");
		},
		cached: () => undefined,
		nextSeq: () => 1,
		apply: () => {},
		drop: () => {},
		dropped: () => false,
		deletedHere: () => false,
		markDeleted: () => {},
		posted: () => undefined,
		remember: () => {},
		inDoubt: () => false,
		setInDoubt: () => {},
		claimedIds: () => new Set(),
		setPendingReview: () => {},
		known: () => {},
	});
	const req: ReplyRequest = {
		body: "Hi",
		attemptedAt: "2026-01-03T10:00:00Z",
		retry: false,
		clientId: "c1",
		knownCommentIds: [],
	};

	it("as-of session → 403 writes-off", async () => {
		await expect(
			replyToThread(target("as-of"), "T1", req),
		).rejects.toMatchObject({ code: "writes-off" });
		await expect(
			setResolved(target("as-of"), "T1", true),
		).rejects.toMatchObject({ code: "writes-off" });
	});

	it("a blank or oversized reply, or one without its ids → invalid", async () => {
		const bad = [
			{ ...req, body: "" },
			{ ...req, body: " \n\t" },
			{ ...req, body: "x".repeat(65537) },
			{ ...req, clientId: "" },
			{ ...req, knownCommentIds: [1] },
			{ ...req, retry: true, knownCommentIds: [] },
		];
		for (const r of bad) {
			await expect(
				replyToThread(target("on"), "T1", r as ReplyRequest),
			).rejects.toMatchObject({ code: "invalid" });
		}
	});
});

describe("length once escaped", () => {
	it("a body that fits as typed but not once escaped is refused with the limit on the text as typed", () => {
		// 21,000 escapes: 21,000 characters less room for the typed text.
		const body = `${"<T>".repeat(21_000)}${"x".repeat(MAX_REPLY - 63_000)}`;
		const limit = `at most ${MAX_REPLY - 21_000} characters`;
		expect(
			replyProblem({
				body,
				attemptedAt: "",
				retry: false,
				clientId: "c",
				knownCommentIds: [],
			}),
		).toBe(`A reply is ${limit}`);
		expect(editProblem({ body, from: "", force: false })).toBe(
			`A comment is ${limit}`,
		);
		// As typed, with no escapes: the plain limit.
		expect(
			editProblem({ body: "x".repeat(MAX_REPLY + 1), from: "", force: false }),
		).toBe(`A comment is at most ${MAX_REPLY} characters`);
	});
});

describe("findReply", () => {
	const node = (id: string, login: string, body: string, pending = false) => ({
		id,
		author: { login },
		body,
		createdAt: "2026-01-03T10:00:00Z",
		publishedAt: pending ? null : "2026-01-03T10:00:00Z",
		state: pending ? "PENDING" : "SUBMITTED",
	});
	const content = (...nodes: unknown[]) => ({ comments: { nodes } });

	it("matches the viewer's comment with the same body, line ends and trailing space aside", () => {
		expect(
			findReply(
				content(node("a", "Octo_Cat", "Fine\r\nthanks  \n")),
				"octo-cat",
				"Fine\nthanks",
				[],
			)?.id,
		).toBe("a");
	});

	it("only a comment new to the client and not another reply's; never another's or a pending one", () => {
		const c = content(
			node("old", "Octo_Cat", "A"),
			node("theirs", "rev", "A"),
			node("pending", "Octo_Cat", "A", true),
			node("other", "Octo_Cat", "A"),
			node("new", "Octo_Cat", "A"),
		);
		expect(findReply(c, "octo-cat", "A", ["old"], new Set(["other"]))?.id).toBe(
			"new",
		);
		expect(findReply(c, "octo-cat", "A", ["old", "new", "other"])).toBeNull();
		expect(findReply(c, "octo-cat", " A", [])).toBeNull();
	});
});

describe("writesOff (CAR-334)", () => {
	it("an earlier review says so, not 'viewing as someone else'", () => {
		expect(() => writesOff({ writes: "old-review" })).toThrow(
			"Writing to GitHub is off in an earlier review",
		);
		expect(() => writesOff({ writes: "on" })).not.toThrow();
	});
});
