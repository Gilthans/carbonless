import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	letThrough,
	prView,
	release,
	reviewThread,
	type Scenario,
} from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import {
	mergeBlockOn,
	mergePrefsProblem,
	mergeRequestProblem,
	shownHeadFor,
} from "../shared/merge";
import { WriteRefusedError } from "./errors";
import { mergeWriteArgs } from "./gh";
import { mergeFactsOf, readMergePrefs, saveMergePrefs } from "./merge";
import { Session } from "./session";

const HEAD = "a".repeat(40);

/** GitHub's merge read (the repository node) of a PR ready to merge, with `pr` over it. */
function read(
	pr: Record<string, unknown> = {},
	repo: Record<string, unknown> = {},
) {
	return {
		mergeCommitAllowed: true,
		squashMergeAllowed: true,
		rebaseMergeAllowed: true,
		viewerDefaultMergeMethod: "MERGE",
		viewerPermission: "WRITE",
		deleteBranchOnMerge: false,
		...repo,
		pullRequest: {
			id: "PR_1",
			state: "OPEN",
			isDraft: false,
			mergeable: "MERGEABLE",
			mergeStateStatus: "CLEAN",
			headRefOid: HEAD,
			isMergeQueueEnabled: false,
			isInMergeQueue: false,
			mergeQueueEntry: null,
			viewerCanDeleteHeadRef: false,
			headRef: { id: "REF_1", name: "feature" },
			mergeHeadline: "Merge pull request #1 from feature",
			mergeBody: "The title",
			squashHeadline: "The title (#1)",
			squashBody: "* one\n* two",
			...pr,
		},
	};
}

describe("mergeFactsOf: when the banner shows, from GitHub's facts", () => {
	it.each([
		["CLEAN", "merge"],
		["HAS_HOOKS", "merge"],
		["UNSTABLE", "merge"],
		["BLOCKED", null],
		["BEHIND", null],
		["DIRTY", null],
		["DRAFT", null],
		["UNKNOWN", null],
	])("mergeStateStatus %s → %s", (status, offer) => {
		expect(mergeFactsOf(read({ mergeStateStatus: status }), {}).offer).toBe(
			offer,
		);
	});

	it("offers nothing on a draft, a closed PR, a conflict or without permission", () => {
		expect(mergeFactsOf(read({ isDraft: true }), {}).offer).toBeNull();
		expect(mergeFactsOf(read({ state: "CLOSED" }), {}).offer).toBeNull();
		expect(mergeFactsOf(read({ mergeable: "CONFLICTING" }), {}).offer).toBe(
			null,
		);
		for (const p of ["READ", "TRIAGE", null]) {
			expect(
				mergeFactsOf(read({}, { viewerPermission: p }), {}).offer,
				String(p),
			).toBeNull();
		}
		for (const p of ["WRITE", "MAINTAIN", "ADMIN"]) {
			expect(mergeFactsOf(read({}, { viewerPermission: p }), {}).offer).toBe(
				"merge",
			);
		}
	});

	it("says GitHub is still computing while mergeable is UNKNOWN, offering nothing", () => {
		const f = mergeFactsOf(read({ mergeable: "UNKNOWN" }), {});
		expect(f).toMatchObject({ offer: null, computing: true });
	});

	it("a merged PR offers nothing, or Delete branch while the viewer may delete it", () => {
		expect(mergeFactsOf(read({ state: "MERGED" }), {}).offer).toBeNull();
		expect(
			mergeFactsOf(read({ state: "MERGED", viewerCanDeleteHeadRef: true }), {}),
		).toMatchObject({ offer: "delete-branch", branch: "feature" });
		// Deleted already (deleteBranchOnMerge, or by hand): no ref.
		expect(
			mergeFactsOf(
				read({ state: "MERGED", viewerCanDeleteHeadRef: true, headRef: null }),
				{},
			).offer,
		).toBeNull();
	});

	it("a base with a merge queue: Merge when ready, no method menu", () => {
		const f = mergeFactsOf(read({ isMergeQueueEnabled: true }), {
			method: "SQUASH",
		});
		expect(f).toMatchObject({ offer: "enqueue", methods: [], method: null });
		// Not ready yet: nothing to enqueue.
		expect(
			mergeFactsOf(
				read({ isMergeQueueEnabled: true, mergeStateStatus: "BLOCKED" }),
				{},
			).offer,
		).toBeNull();
	});

	it("a queue base takes a BEHIND PR (the queue merges onto the latest base) once its review and checks pass; never a BLOCKED one", () => {
		const checks = (state: string | null) => ({
			nodes: [{ commit: { statusCheckRollup: state && { state } } }],
		});
		const queue = (pr: Record<string, unknown>) =>
			mergeFactsOf(read({ isMergeQueueEnabled: true, ...pr }), {}).offer;
		for (const status of ["CLEAN", "HAS_HOOKS", "UNSTABLE"]) {
			expect(queue({ mergeStateStatus: status }), status).toBe("enqueue");
		}
		const behind = {
			mergeStateStatus: "BEHIND",
			reviewDecision: "APPROVED",
			headChecks: checks("SUCCESS"),
		};
		expect(queue(behind)).toBe("enqueue");
		// No review rule, no checks at all: ready too.
		expect(
			queue({ ...behind, reviewDecision: null, headChecks: checks(null) }),
		).toBe("enqueue");
		// GitHub says BEHIND ahead of what else is missing (a real queue
		// repo's BEHIND PRs: review required, checks failing): not ready.
		expect(queue({ ...behind, reviewDecision: "REVIEW_REQUIRED" })).toBeNull();
		expect(
			queue({ ...behind, reviewDecision: "CHANGES_REQUESTED" }),
		).toBeNull();
		expect(queue({ ...behind, headChecks: checks("FAILURE") })).toBeNull();
		expect(queue({ ...behind, headChecks: checks("PENDING") })).toBeNull();
		// Required reviews or checks not met (Merge when ready would be
		// auto-merge), conflicts, a draft: nothing.
		for (const status of ["BLOCKED", "DIRTY", "DRAFT"]) {
			expect(queue({ mergeStateStatus: status }), status).toBeNull();
		}
		expect(queue({ ...behind, mergeable: "CONFLICTING" })).toBeNull();
		// Without a queue, BEHIND still waits for the branch to be updated.
		expect(mergeFactsOf(read(behind), {}).offer).toBeNull();
	});

	it("says whether the viewer authored the PR (GitHub's viewerDidAuthor)", () => {
		expect(mergeFactsOf(read({ viewerDidAuthor: true }), {}).yours).toBe(true);
		expect(mergeFactsOf(read({ viewerDidAuthor: false }), {}).yours).toBe(
			false,
		);
		expect(mergeFactsOf(read(), {}).yours).toBe(false);
	});

	it("a queued PR shows its queue state, whatever its merge state", () => {
		const f = mergeFactsOf(
			read({
				isMergeQueueEnabled: true,
				isInMergeQueue: true,
				mergeStateStatus: "BLOCKED",
				mergeQueueEntry: { position: 3, state: "AWAITING_CHECKS" },
			}),
			{},
		);
		expect(f).toMatchObject({
			offer: "queued",
			queue: { position: 3, state: "AWAITING_CHECKS" },
		});
	});

	it("keeps GitHub's own commit title and message for a merge and a squash", () => {
		expect(mergeFactsOf(read(), {}).messages).toEqual({
			MERGE: { title: "Merge pull request #1 from feature", body: "The title" },
			SQUASH: { title: "The title (#1)", body: "* one\n* two" },
		});
	});
});

describe("mergeFactsOf: final facts stop the page asking", () => {
	it("is final once closed, or merged with no branch to delete", () => {
		expect(mergeFactsOf(read(), {}).final).toBe(false);
		expect(mergeFactsOf(read({ state: "CLOSED" }), {}).final).toBe(true);
		expect(mergeFactsOf(read({ state: "MERGED" }), {}).final).toBe(true);
		expect(
			mergeFactsOf(read({ state: "MERGED", viewerCanDeleteHeadRef: true }), {})
				.final,
		).toBe(false);
	});
});

describe("mergeBlockOn: where the block shows", () => {
	it("the author sees it on every page, anyone else on the Final Verdict only", () => {
		for (const page of ["overview", "files", "verdict"] as const) {
			expect(mergeBlockOn(page, true), page).toBe(true);
		}
		expect(mergeBlockOn("overview", false)).toBe(false);
		expect(mergeBlockOn("files", false)).toBe(false);
		expect(mergeBlockOn("verdict", false)).toBe(true);
	});
});

describe("shownHeadFor: the head a merge expects", () => {
	const A = "a".repeat(40);
	const B = "b".repeat(40);
	it("is the snapshot's head, never GitHub's just because it was read", () => {
		expect(shownHeadFor(A, null, B)).toBe(A);
		expect(shownHeadFor(A, null, A)).toBe(A);
	});
	it("is GitHub's head only when Files shows exactly it", () => {
		expect(shownHeadFor(A, B, B)).toBe(B);
		// A prefix, another case or another head never names it.
		expect(shownHeadFor(A, B.slice(0, 7), B)).toBe(A);
		expect(shownHeadFor(A, B.slice(0, 39), B)).toBe(A);
		const upper = "B".repeat(40);
		expect(shownHeadFor(A, upper, B)).toBe(A);
		expect(shownHeadFor(A, upper, upper)).toBe(A);
		expect(shownHeadFor(A, "c".repeat(40), B)).toBe(A);
	});
});

describe("mergeFactsOf: the method shown first", () => {
	it("is GitHub's default for the viewer at first", () => {
		expect(
			mergeFactsOf(read({}, { viewerDefaultMergeMethod: "SQUASH" }), {}).method,
		).toBe("SQUASH");
	});

	it("is the remembered one while the repo allows it", () => {
		expect(mergeFactsOf(read(), { method: "REBASE" }).method).toBe("REBASE");
		expect(
			mergeFactsOf(
				read(
					{},
					{ rebaseMergeAllowed: false, viewerDefaultMergeMethod: "SQUASH" },
				),
				{ method: "REBASE" },
			).method,
		).toBe("SQUASH");
	});

	it("falls back to the first allowed when GitHub's default isn't allowed", () => {
		const f = mergeFactsOf(
			read(
				{},
				{
					mergeCommitAllowed: false,
					viewerDefaultMergeMethod: "MERGE",
				},
			),
			{},
		);
		expect(f.methods).toEqual(["SQUASH", "REBASE"]);
		expect(f.method).toBe("SQUASH");
	});

	it("offers nothing when the repo allows no method", () => {
		expect(
			mergeFactsOf(
				read(
					{},
					{
						mergeCommitAllowed: false,
						squashMergeAllowed: false,
						rebaseMergeAllowed: false,
					},
				),
				{},
			).offer,
		).toBeNull();
	});

	it("carries the remembered edit choice", () => {
		expect(mergeFactsOf(read(), {}).edit).toBe(false);
		expect(mergeFactsOf(read(), { edit: true }).edit).toBe(true);
	});
});

describe("merge preferences", () => {
	it("are kept per login and repo, merging what is given", async () => {
		await saveMergePrefs("me", "acme", "widget-prefs", { method: "SQUASH" });
		await saveMergePrefs("me", "acme", "widget-prefs", { edit: true });
		await saveMergePrefs("me", "acme", "other-prefs", { method: "REBASE" });
		expect(await readMergePrefs("me", "Acme", "Widget-Prefs")).toEqual({
			method: "SQUASH",
			edit: true,
		});
		expect(await readMergePrefs("someone", "acme", "widget-prefs")).toEqual({});
		expect(await readMergePrefs("me", "acme", "other-prefs")).toEqual({
			method: "REBASE",
		});
	});
});

describe("merge requests", () => {
	it("checks a request's shape", () => {
		expect(
			mergeRequestProblem({ action: "merge", headOid: HEAD, method: "SQUASH" }),
		).toBeNull();
		expect(
			mergeRequestProblem({
				action: "merge",
				headOid: "main",
				method: "SQUASH",
			}),
		).toMatch(/headOid/);
		expect(
			mergeRequestProblem({ action: "merge", headOid: HEAD, method: "FAST" }),
		).toMatch(/method/);
		expect(
			mergeRequestProblem({
				action: "merge",
				headOid: HEAD,
				method: "REBASE",
				message: { title: "t", body: "" },
			}),
		).toMatch(/rebase/i);
		expect(
			mergeRequestProblem({
				action: "merge",
				headOid: HEAD,
				method: "MERGE",
				message: { title: "  ", body: "" },
			}),
		).toMatch(/empty/);
		expect(mergeRequestProblem({ action: "dequeue" })).toBeNull();
		expect(mergeRequestProblem({ action: "close" })).toMatch(/action/);
		expect(mergePrefsProblem({ method: "SQUASH", edit: true })).toBeNull();
		expect(mergePrefsProblem({ edit: "yes" })).toMatch(/edit/);
	});

	it("sends the title and message as GraphQL variables, never in the query", () => {
		const title =
			'"} ) { x } mutation Evil { deleteRef(input: {refId: "R"}) { a } } #';
		const body = "@/etc/passwd\nline two\n$(rm -rf /)";
		const args = mergeWriteArgs.merge("PR_1", HEAD, "SQUASH", { title, body });
		const query = args[3] ?? "";
		expect(query.startsWith("query=")).toBe(true);
		expect(query).not.toContain("Evil");
		expect(query).not.toContain("passwd");
		// Raw string fields (-f: never a file read like -F's @), one argv each.
		expect(args.slice(4)).toEqual([
			"-f",
			"id=PR_1",
			"-f",
			`head=${HEAD}`,
			"-f",
			"method=SQUASH",
			"-f",
			`title=${title}`,
			"-f",
			`body=${body}`,
		]);
		expect(query).toContain("expectedHeadOid: $head");
		expect(query).toContain("commitHeadline: $title");
		// Without a message: GitHub's own.
		expect(mergeWriteArgs.merge("PR_1", HEAD, "MERGE").join(" ")).not.toMatch(
			/commitHeadline|title=/,
		);
	});
});

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
describe("merging through the session (fake gh)", () => {
	vi.setConfig(GIT_TEST_TIMEOUTS);
	let pr: PrFixture;
	let session: Session;
	const ready = (over: Partial<Scenario> = {}, view = {}) =>
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: pr.head(),
						baseRefName: "main",
						title: "Cache widgets",
						headRefName: "feature/cache",
						mergeable: "MERGEABLE",
						mergeStateStatus: "CLEAN",
						...view,
					}),
				},
			},
			...over,
		});
	const stored = () =>
		JSON.parse(readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8")) as Scenario;

	beforeEach(async () => {
		pr = createPrFixture();
		ready();
		session = await Session.open(pr.arg, process.cwd());
	});
	afterEach(async () => {
		await pr.cleanup();
	});

	it("merges with the expected head, the method and the reviewer's message, then reads merged", async () => {
		const title = 'Ship it "now" `x` $(id)';
		const facts = await session.mergeFacts();
		expect(facts).toMatchObject({ offer: "merge", headOid: pr.head() });
		const after = await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "SQUASH",
			message: { title, body: "line 1\n\nline=2" },
		});
		expect(stored().mergeWrites).toEqual([
			{
				op: "merge",
				number: 12,
				method: "SQUASH",
				head: pr.head(),
				title,
				body: "line 1\n\nline=2",
			},
		]);
		// GitHub has it merged, the branch kept: Delete branch.
		expect(after).toMatchObject({
			offer: "delete-branch",
			branch: "feature/cache",
		});
		// The method and the open box are remembered for the repo.
		expect(await session.mergeFacts()).toMatchObject({
			method: "SQUASH",
			edit: true,
		});
		await session.merge({ action: "delete-branch" });
		expect(stored().mergeWrites?.map((w) => w.op)).toEqual([
			"merge",
			"deleteRef",
		]);
		expect((await session.mergeFacts()).offer).toBeNull();
	});

	it("refuses a head the reviewer hasn't seen as stale, writing nothing", async () => {
		const seen = pr.head();
		pr.moveHead({ "b.txt": "b\n" });
		ready();
		const err = await session
			.merge({ action: "merge", headOid: seen, method: "MERGE" })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(WriteRefusedError);
		expect((err as WriteRefusedError).code).toBe("stale");
		expect(stored().mergeWrites ?? []).toEqual([]);
		expect(stored().prs[12]?.view.state).toBe("OPEN");
	});

	it("passes GitHub's refusal on, as is, and retries nothing", async () => {
		ready({}, { mergeStateStatus: "CLEAN" });
		pr.scenario({
			...stored(),
			failNext: {
				op: "merge",
				graphql: { message: "Repository rule violations found" },
			},
		});
		const err = await session
			.merge({ action: "merge", headOid: pr.head(), method: "MERGE" })
			.catch((e: unknown) => e);
		expect((err as Error).message).toBe("Repository rule violations found");
		expect(
			pr
				.ghLog()
				.split("\n")
				.filter((l) => l.includes("mutation PrMerge")),
		).toHaveLength(1);
	});

	it("shares one GitHub read between pages asking at once; a fresh ask, or a later one, reads anew", async () => {
		const reads = () => (pr.ghLog().match(/query PrMergeFacts/g) ?? []).length;
		const before = reads();
		await Promise.all([
			session.mergeFacts(),
			session.mergeFacts(),
			session.mergeFacts(),
		]);
		expect(reads() - before).toBe(1);
		await Promise.all([session.mergeFacts(), session.mergeFacts(true)]);
		expect(reads() - before).toBe(3);
	});

	it("a read asked once a thread's resolve landed never joins one that started before it (CAR-526)", async () => {
		const path = process.env.CRB_FAKE_GH ?? "";
		ready({ mergeRepo: { requiresConversationResolution: true } });
		const sc = stored();
		const thread = { ...reviewThread({ isResolved: false }), id: "RT_open" };
		pr.scenario({
			...sc,
			prs: {
				12: {
					...(sc.prs[12] as NonNullable<Scenario["prs"][string]>),
					graphql: { reviewThreads: [thread] },
				},
			},
			hold: ["mergeFacts"],
		});
		const reads = () => (pr.ghLog().match(/query PrMergeFacts/g) ?? []).length;
		const before = reads();
		// A read out at GitHub (a poll, a focus) while the thread is open.
		const early = session.mergeFacts();
		await vi.waitFor(() => expect(reads()).toBe(before + 1));
		await session.setThreadResolved("RT_open", true);
		letThrough(path, "mergeFacts");
		// The page's read after the resolve: GitHub's answer since it.
		expect((await session.mergeFacts()).offer).toBe("merge");
		release(path, "mergeFacts");
		expect((await early).offer).toBeNull();
	});

	it("a read asked once a verdict landed never joins one that started before it (CAR-526)", async () => {
		const path = process.env.CRB_FAKE_GH ?? "";
		// GitHub would merge it only once approved (a required review).
		ready({}, { mergeStateStatus: "BLOCKED" });
		pr.scenario({ ...stored(), hold: ["mergeFacts"] });
		const reads = () => (pr.ghLog().match(/query PrMergeFacts/g) ?? []).length;
		const before = reads();
		// A read out at GitHub (a poll, a focus) before the approval.
		const early = session.mergeFacts();
		await vi.waitFor(() => expect(reads()).toBe(before + 1));
		await session.submitVerdict({
			clientId: "v526",
			event: "APPROVE",
			commit: pr.head(),
			attemptedAt: new Date().toISOString(),
			retry: false,
		});
		// GitHub has it now: the approval made it mergeable.
		pr.scenario({
			...stored(),
			prs: {
				12: {
					...(stored().prs[12] as NonNullable<Scenario["prs"][string]>),
					view: { ...stored().prs[12]?.view, mergeStateStatus: "CLEAN" },
				},
			},
		});
		letThrough(path, "mergeFacts");
		// The page's read after the verdict: GitHub's answer since it.
		expect((await session.mergeFacts()).offer).toBe("merge");
		expect(reads()).toBe(before + 2);
		release(path, "mergeFacts");
		expect((await early).offer).toBeNull();
	});

	it("shows GitHub's own words for a refusal that only mentions a head", async () => {
		pr.scenario({
			...stored(),
			failNext: {
				op: "merge",
				graphql: { message: "Head ref changed protection settings" },
			},
		});
		const err = await session
			.merge({ action: "merge", headOid: pr.head(), method: "MERGE" })
			.catch((e: unknown) => e);
		expect((err as WriteRefusedError).code).toBe("invalid");
		expect((err as Error).message).toBe("Head ref changed protection settings");
	});

	it("a squash-only repo, its squash title PR_TITLE and message BLANK, branches deleted on merge: no menu, squash with GitHub's prefill", async () => {
		const shaped = {
			mergeRepo: {
				mergeCommitAllowed: false,
				squashMergeAllowed: true,
				rebaseMergeAllowed: false,
				viewerDefaultMergeMethod: "SQUASH" as const,
				squashMergeCommitTitle: "PR_TITLE" as const,
				squashMergeCommitMessage: "BLANK" as const,
				deleteBranchOnMerge: true,
			},
		};
		ready(shaped);
		const facts = await session.mergeFacts(true);
		expect(facts).toMatchObject({
			offer: "merge",
			methods: ["SQUASH"],
			method: "SQUASH",
			messages: { SQUASH: { title: "Cache widgets (#12)", body: "" } },
		});
		const after = await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "SQUASH",
		});
		expect(stored().mergeWrites).toEqual([
			{ op: "merge", number: 12, method: "SQUASH", head: pr.head() },
		]);
		// GitHub deleted the branch: nothing left to offer.
		expect(after).toMatchObject({ offer: null, final: true });
		// The same repo's queue base, a PR behind it: Merge when ready.
		ready(
			{ mergeRepo: { ...shaped.mergeRepo, mergeQueue: true } },
			{
				mergeStateStatus: "BEHIND",
				reviewDecision: "APPROVED",
				statusCheckRollup: [],
			},
		);
		expect(await session.mergeFacts(true)).toMatchObject({
			offer: "enqueue",
			methods: [],
		});
	});

	it("enqueues and dequeues on a base with a merge queue", async () => {
		ready({ mergeRepo: { mergeQueue: true } }, { queuePosition: 2 });
		expect((await session.mergeFacts()).offer).toBe("enqueue");
		const queued = await session.merge({
			action: "enqueue",
			headOid: pr.head(),
		});
		expect(queued).toMatchObject({
			offer: "queued",
			queue: { position: 2, state: "QUEUED" },
		});
		const out = await session.merge({ action: "dequeue" });
		expect(out.offer).toBe("enqueue");
		expect(stored().mergeWrites?.map((w) => w.op)).toEqual([
			"enqueue",
			"dequeue",
		]);
	});

	it("offers and writes nothing viewing as someone else (no write is theirs)", async () => {
		const past = await Session.open(pr.arg, process.cwd(), () => {}, {
			viewer: "someone-else",
		});
		expect((await past.mergeFacts()).offer).toBeNull();
		await expect(
			past.merge({ action: "merge", headOid: pr.head(), method: "MERGE" }),
		).rejects.toMatchObject({ code: "writes-off" });
		expect(pr.ghLog()).not.toMatch(/PrMerge/);
	});
});
