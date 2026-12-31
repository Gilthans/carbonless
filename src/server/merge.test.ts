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
import {
	mergeFactsAfter,
	mergeFactsOf,
	readMergePrefs,
	saveMergePrefs,
} from "./merge";
import { MERGE_FACTS_TRUST_MS, Session } from "./session";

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

describe("mergeFactsAfter: the facts from GitHub's answer to a write (CAR-598)", () => {
	const merged = (pr: Record<string, unknown>) => ({
		pullRequest: { state: "MERGED", headRefOid: HEAD, ...pr },
	});
	it("a merge GitHub says merged: merged, Delete branch while it may", () => {
		expect(
			mergeFactsAfter(
				read(),
				{},
				"merge",
				merged({
					viewerCanDeleteHeadRef: true,
					headRef: { id: "REF_1", name: "feature" },
				}),
			),
		).toMatchObject({
			offer: "delete-branch",
			branch: "feature",
			merged: true,
			final: false,
			yours: false,
		});
		// The branch gone with the merge (or not the viewer's to delete): final.
		expect(
			mergeFactsAfter(
				read(),
				{},
				"merge",
				merged({ viewerCanDeleteHeadRef: false, headRef: null }),
			),
		).toMatchObject({ offer: null, merged: true, final: true });
	});

	it("an answer that doesn't say merged, or none: null (read GitHub again)", () => {
		expect(
			mergeFactsAfter(read(), {}, "merge", {
				pullRequest: { state: "OPEN" },
			}),
		).toBeNull();
		expect(mergeFactsAfter(read(), {}, "merge", null)).toBeNull();
		expect(mergeFactsAfter(read(), {}, "merge", {})).toBeNull();
		expect(mergeFactsAfter(read(), {}, "dequeue", {})).toBeNull();
		expect(mergeFactsAfter(read(), {}, "delete-branch", {})).toBeNull();
	});

	it("an enqueue: queued at GitHub's position", () => {
		expect(
			mergeFactsAfter(read({ isMergeQueueEnabled: true }), {}, "enqueue", {
				mergeQueueEntry: { position: 3, state: "QUEUED" },
			}),
		).toMatchObject({
			offer: "queued",
			queue: { position: 3, state: "QUEUED" },
			merged: false,
		});
		expect(
			mergeFactsAfter(read({ isMergeQueueEnabled: true }), {}, "enqueue", {}),
		).toBeNull();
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

	it("the overview's merge hint: a guess from its facts, then the last merge answer, never a merge read of its own (CAR-594)", async () => {
		const reads = () =>
			(pr.ghLog().match(/query PrMergeFacts\(/g) ?? []).length;
		const overview = await session.overview();
		// No approval yet: guessed blocked (the fake's PR isn't the viewer's).
		expect(session.mergeHintFor(overview)).toEqual({
			mergeHint: { offer: null, yours: false },
		});
		expect(reads()).toBe(0);
		// The page's merge read answered: the next overview says what it said.
		await session.mergeFacts();
		expect(session.mergeHintFor(overview)).toEqual({
			mergeHint: { offer: "merge", yours: false },
		});
		// A merge's answer counts too.
		await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "MERGE",
		});
		expect(session.mergeHintFor(overview).mergeHint?.offer).toBe(
			"delete-branch",
		);
		// As of a cutoff: none.
		expect(session.mergeHintFor({ ...overview, asOf: "2026-01-01" })).toEqual(
			{},
		);
	});

	it("an answer that says GitHub is still computing isn't kept as the hint: the earlier one, or the guess, stays (CAR-594)", async () => {
		const overview = await session.overview();
		const computing = {
			...(await session.mergeFacts()),
			offer: null,
			computing: true,
		};
		// The earlier answer stays.
		session.rememberMerge(computing);
		expect(session.mergeHintFor(overview).mergeHint?.offer).toBe("merge");
		// With none before it, the guess.
		const fresh = await Session.open(pr.arg, process.cwd());
		fresh.rememberMerge(computing);
		expect(fresh.mergeHintFor(overview)).toEqual({
			mergeHint: { offer: null, yours: false },
		});
		fresh.rememberMerge({ ...computing, computing: false, offer: "merge" });
		expect(fresh.mergeHintFor(overview).mergeHint?.offer).toBe("merge");
		await fresh.close();
	});

	it("an answer that couldn't read GitHub isn't kept as the hint (CAR-594)", async () => {
		await session.mergeFacts();
		session.rememberMerge({
			...(await session.mergeFacts()),
			offer: null,
			error: "GitHub couldn't be read",
		});
		expect(
			session.mergeHintFor(await session.overview()).mergeHint?.offer,
		).toBe("merge");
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

	/**
	 * The gh calls logged, in order: one line each, but a GraphQL query's
	 * own lines (indented, or its closing brace) go on the call's.
	 */
	const calls = () =>
		pr
			.ghLog()
			.split("\n")
			.filter((l) => /^[a-z]/i.test(l));
	const isRead = (l: string) => l.includes("query PrMergeFacts");
	const isMerge = (l: string) => l.includes("mutation PrMerge");

	it("merges on the page's last read: the merge is its one gh call before the answer, the read after runs behind (CAR-598)", async () => {
		const path = process.env.CRB_FAKE_GH ?? "";
		expect((await session.mergeFacts(true)).offer).toBe("merge");
		// The read after the merge is held: the answer never waits for it.
		pr.scenario({ ...stored(), hold: ["mergeFacts"] });
		const from = calls().length;
		const after = await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "MERGE",
		});
		expect(after).toMatchObject({
			offer: "delete-branch",
			branch: "feature/cache",
			merged: true,
		});
		const made = calls().slice(from);
		expect(made.length).toBeGreaterThan(0);
		expect(isMerge(made[0] ?? "")).toBe(true);
		// Nothing but the held read after it.
		expect(made.slice(1).every(isRead)).toBe(true);
		expect(stored().mergeWrites?.map((w) => w.op)).toEqual(["merge"]);
		// The read behind it starts on its own; the banner's next ask joins it.
		await vi.waitFor(() =>
			expect(calls().slice(from).filter(isRead)).toHaveLength(1),
		);
		const next = session.mergeFacts();
		release(path, "mergeFacts");
		expect(await next).toMatchObject({
			offer: "delete-branch",
			merged: true,
		});
		expect(calls().slice(from).filter(isRead)).toHaveLength(1);
	});

	it("a head moved since the page's read: GitHub refuses it as stale, nothing merges, nothing read first (CAR-598)", async () => {
		const seen = pr.head();
		expect(await session.mergeFacts(true)).toMatchObject({
			offer: "merge",
			headOid: seen,
		});
		pr.moveHead({ "b.txt": "b\n" });
		ready();
		const from = calls().length;
		const err = await session
			.merge({ action: "merge", headOid: seen, method: "MERGE" })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(WriteRefusedError);
		expect((err as WriteRefusedError).code).toBe("stale");
		expect(stored().mergeWrites ?? []).toEqual([]);
		expect(stored().prs[12]?.view.state).toBe("OPEN");
		const made = calls().slice(from);
		expect(made).toHaveLength(1);
		expect(isMerge(made[0] ?? "")).toBe(true);
		// The next try reads GitHub first: the refusal spent the last read.
		const again = calls().length;
		await session
			.merge({ action: "merge", headOid: seen, method: "MERGE" })
			.catch(() => {});
		expect(isRead(calls()[again] ?? "")).toBe(true);
	});

	it("no read of the page's to go on: reads GitHub first, then merges (CAR-598)", async () => {
		const from = calls().length;
		const after = await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "MERGE",
		});
		expect(after.merged).toBe(true);
		const made = calls().slice(from);
		expect(isRead(made[0] ?? "")).toBe(true);
		expect(isMerge(made[1] ?? "")).toBe(true);
	});

	it("a read too old, or one that didn't offer a merge: reads GitHub first (CAR-598)", async () => {
		// Didn't offer it (blocked then); GitHub would now.
		ready({}, { mergeStateStatus: "BLOCKED" });
		expect((await session.mergeFacts(true)).offer).toBeNull();
		ready();
		let from = calls().length;
		await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "MERGE",
		});
		expect(isRead(calls()[from] ?? "")).toBe(true);
		expect(stored().mergeWrites?.map((w) => w.op)).toEqual(["merge"]);
		// Offered it, but longer ago than it's trusted.
		ready({ mergeWrites: [] }, { state: "OPEN" });
		expect((await session.mergeFacts(true)).offer).toBe("merge");
		const now = Date.now.bind(Date);
		const clock = vi
			.spyOn(Date, "now")
			.mockImplementation(() => now() + MERGE_FACTS_TRUST_MS + 1_000);
		try {
			from = calls().length;
			await session.merge({
				action: "merge",
				headOid: pr.head(),
				method: "MERGE",
			});
		} finally {
			clock.mockRestore();
		}
		expect(isRead(calls()[from] ?? "")).toBe(true);
		expect(isMerge(calls()[from + 1] ?? "")).toBe(true);
	});

	it("a verdict since the page's read: the merge reads GitHub first (CAR-598)", async () => {
		expect((await session.mergeFacts(true)).offer).toBe("merge");
		await session.submitVerdict({
			clientId: "v598",
			event: "APPROVE",
			commit: pr.head(),
			attemptedAt: new Date().toISOString(),
			retry: false,
		});
		const from = calls().length;
		await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "MERGE",
		});
		const made = calls().slice(from);
		expect(made.findIndex(isRead)).toBeLessThan(made.findIndex(isMerge));
		expect(made.findIndex(isRead)).toBeGreaterThanOrEqual(0);
	});

	it("a read that started before a resolve landed is never the one a merge goes on (CAR-598)", async () => {
		const path = process.env.CRB_FAKE_GH ?? "";
		const sc = stored();
		const thread = { ...reviewThread({ isResolved: false }), id: "RT_598" };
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
		const before = calls().filter(isRead).length;
		// A poll's read is out at GitHub when the resolve lands.
		const early = session.mergeFacts();
		await vi.waitFor(() =>
			expect(calls().filter(isRead)).toHaveLength(before + 1),
		);
		await session.setThreadResolved("RT_598", true);
		release(path, "mergeFacts");
		expect((await early).offer).toBe("merge");
		const from = calls().length;
		await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "MERGE",
		});
		// A read of GitHub before the merge (the resolve's own re-reads may
		// land among these calls too).
		const made = calls().slice(from);
		const read = made.findIndex(isRead);
		expect(read).toBeGreaterThanOrEqual(0);
		expect(made.findIndex(isMerge)).toBeGreaterThan(read);
	});

	it("an older read landing after a newer one never replaces it (CAR-598)", async () => {
		const path = process.env.CRB_FAKE_GH ?? "";
		// A poll reads while GitHub still says blocked, and is held there.
		ready({}, { mergeStateStatus: "BLOCKED" });
		pr.scenario({ ...stored(), hold: ["mergeFacts"] });
		const before = calls().filter(isRead).length;
		const poll = session.mergeFacts();
		await vi.waitFor(() =>
			expect(calls().filter(isRead)).toHaveLength(before + 1),
		);
		// GitHub would merge now: the first click's check reads it and lands first.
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
		expect((await session.mergeFacts(true)).offer).toBe("merge");
		release(path, "mergeFacts");
		expect((await poll).offer).toBeNull();
		// The merge goes on the newer read: no read first.
		const from = calls().length;
		await session.merge({
			action: "merge",
			headOid: pr.head(),
			method: "MERGE",
		});
		expect(isMerge(calls()[from] ?? "")).toBe(true);
	});

	it("after a merge that may have landed, the next ask never joins a read from before it (CAR-598)", async () => {
		const path = process.env.CRB_FAKE_GH ?? "";
		expect((await session.mergeFacts(true)).offer).toBe("merge");
		pr.scenario({
			...stored(),
			hold: ["mergeFacts"],
			failNext: { op: "merge", status: 502 },
		});
		const reads = () => calls().filter(isRead).length;
		const before = reads();
		// A poll's read is out at GitHub, from before the merge.
		const early = session.mergeFacts();
		await vi.waitFor(() => expect(reads()).toBe(before + 1));
		const err = await session
			.merge({ action: "merge", headOid: pr.head(), method: "MERGE" })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(WriteRefusedError);
		// The page's ask after the failure reads GitHub anew.
		letThrough(path, "mergeFacts");
		await session.mergeFacts();
		expect(reads()).toBe(before + 2);
		release(path, "mergeFacts");
		await early;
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
