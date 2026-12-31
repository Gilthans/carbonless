import { describe, expect, it } from "vitest";
import type {
	PrOverview,
	ReviewThread,
	VerdictFacts,
} from "../../shared/types";
import {
	type BlockerRow,
	blockerCount,
	blockers,
	githubStatus,
	mergeView,
	requiredCount,
	THREADS_SHOWN,
} from "./blockers";

const PR = "https://github.com/acme/widget/pull/12";

const overview = (more: Partial<PrOverview> = {}): PrOverview => ({
	title: "t",
	number: 12,
	url: PR,
	author: "alice",
	body: "",
	bodyHtml: "",
	isDraft: false,
	state: "OPEN",
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	baseBranch: "main",
	headBranch: "f",
	mergeable: "MERGEABLE",
	requestedReviewers: [],
	reviews: [],
	commenters: [],
	humanStarted: false,
	youAuthor: false,
	checks: [],
	writes: "on",
	commentLeft: true,
	pendingReview: null,
	readId: "r1",
	fetchedAt: "2026-01-01T00:00:00Z",
	servedAt: "2026-01-01T00:00:00Z",
	...more,
});

const facts = (more: Partial<VerdictFacts> = {}): VerdictFacts => ({
	since: null,
	yourVerdict: null,
	mergeStateStatus: "CLEAN",
	reviewDecision: null,
	checks: [],
	rule: { approvals: 0, codeOwners: false, strict: false },
	requires: { conversations: false, checks: [], other: [], unread: false },
	isDraft: false,
	signal: null,
	codeOwnerRequests: [],
	reviews: [],
	head: "h".repeat(40),
	fetchedAt: "2026-01-01T00:00:00Z",
	readAt: "2026-01-01T00:00:00Z",
	...more,
});

const check = (
	name: string,
	status: "failing" | "pending" | "passing",
	required: boolean | null,
) => ({ name, status, required, url: `https://ci/${name}` });

const review = (
	author: string,
	state: VerdictFacts["reviews"][number]["state"],
	more: Partial<VerdictFacts["reviews"][number]> = {},
) => ({
	author,
	state,
	submittedAt: "2026-01-02T00:00:00Z",
	commitId: "h".repeat(40),
	you: false,
	bot: false,
	...more,
});

function thread(id: string, more: Partial<ReviewThread> = {}): ReviewThread {
	return {
		id,
		loaded: true,
		path: `src/${id}.ts`,
		line: 3,
		currentLine: 3,
		excerpt: `About ${id}`,
		html: "",
		body: "",
		createdAt: "2026-01-01T00:00:00Z",
		lastActivityAt: "2026-01-01T00:00:00Z",
		author: "maya",
		bot: false,
		avatarUrl: "",
		participants: [],
		lastAuthor: { login: "octo", avatarUrl: "", bot: false },
		commentCount: 1,
		hasReply: false,
		outdated: false,
		resolved: false,
		code: null,
		anchor: null,
		commit: "",
		subject: "line",
		attention: [],
		yourTurn: false,
		viewerCan: { reply: true, resolve: true, unresolve: true },
		...more,
	};
}

const texts = (rows: BlockerRow[]) => rows.map((r) => r.text);
const tagged = (rows: BlockerRow[]) =>
	rows.filter((r) => r.required).map((r) => r.text);

/** What a status needs beyond the facts: nothing unmet, nothing on its way. */
const AT_REST = { unmet: false, checking: false };

/** The Final Verdict's view, as the page asks for it. */
const viewOf = (
	f: VerdictFacts,
	threads: ReviewThread[] | null | undefined,
	more: Partial<{ checking: boolean; settling: boolean }> = {},
) =>
	mergeView({
		facts: f,
		overview: overview(),
		threads,
		viewer: "o",
		checking: false,
		settling: false,
		...more,
	});

describe("blockers", () => {
	it("lists GitHub's requirements first, tagged and red, then the rest in yellow", () => {
		const rows = blockers(
			facts({
				mergeStateStatus: "BLOCKED",
				reviewDecision: "CHANGES_REQUESTED",
				checks: [
					check("e2e", "pending", false),
					check("jira", "failing", true),
					check("lint", "failing", false),
					check("deploy", "pending", true),
					check("unit", "passing", true),
				],
				reviews: [review("ravi", "CHANGES_REQUESTED")],
			}),
			overview(),
			[thread("a")],
			"octo",
		);
		expect(texts(rows)).toEqual([
			"jira failing",
			"deploy running",
			"Changes requested by ravi",
			"lint failing",
			"e2e running",
			"About a",
			"1 check passing · no conflicts",
		]);
		expect(tagged(rows)).toEqual([
			"jira failing",
			"deploy running",
			"Changes requested by ravi",
		]);
		const tone = (t: string) => rows.find((r) => r.text === t)?.tone;
		expect(tone("jira failing")).toBe("bad");
		// Running, required: tagged, still yellow.
		expect(tone("deploy running")).toBe("warn");
		// Not required: never red.
		expect(tone("lint failing")).toBe("warn");
		expect(rows.find((r) => r.text === "jira failing")?.href).toBe(
			"https://ci/jira",
		);
		expect(rows.find((r) => r.text === "About a")).toMatchObject({
			kind: "thread",
			threadId: "a",
			detail: "src/a.ts:3",
			who: "maya",
		});
	});

	it("lists a failing required check once, as a required row", () => {
		const rows = blockers(
			facts({
				mergeStateStatus: "BLOCKED",
				checks: [check("jira", "failing", true)],
			}),
			overview(),
			[],
			"octo",
		);
		expect(rows.filter((r) => r.text.includes("jira"))).toHaveLength(1);
		expect(blockerCount(rows)).toBe(1);
	});

	it("tags no check GitHub's flag isn't known for (as of a cutoff), and claims none not required", () => {
		const rows = blockers(
			facts({
				mergeStateStatus: null,
				rule: null,
				checks: [check("jira", "failing", null)],
			}),
			overview({ asOf: "2026-01-03T00:00:00Z" }),
			[],
			"octo",
		);
		const row = rows.find((r) => r.text === "jira failing");
		expect(row?.required).toBe(false);
		expect(row?.tone).toBe("warn");
	});

	it("says review required, or N of M approvals when the rule is known", () => {
		const unknown = blockers(
			facts({
				mergeStateStatus: "BLOCKED",
				reviewDecision: "REVIEW_REQUIRED",
				rule: null,
			}),
			overview(),
			[],
			"octo",
		);
		expect(tagged(unknown)).toEqual(["Review required"]);
		const known = blockers(
			facts({
				mergeStateStatus: "BLOCKED",
				reviewDecision: "REVIEW_REQUIRED",
				rule: { approvals: 2, codeOwners: false, strict: false },
				reviews: [review("maya", "APPROVED")],
			}),
			overview(),
			[],
			"octo",
		);
		expect(tagged(known)).toEqual(["1 of 2 approvals"]);
		// Who approved is listed under Reviews, not in the summary row.
		expect(known.map((r) => r.text).join(" ")).not.toContain("maya");
	});

	it("tags code owners only when the rule requires them; unknown, a detail of review required", () => {
		const owners = [{ name: "acme/platform", team: true }];
		const required = blockers(
			facts({
				mergeStateStatus: "BLOCKED",
				reviewDecision: "REVIEW_REQUIRED",
				rule: { approvals: 1, codeOwners: true, strict: false },
				codeOwnerRequests: owners,
			}),
			overview({ requestedReviewers: [{ name: "acme/platform", team: true }] }),
			[],
			"octo",
		);
		expect(tagged(required)).toEqual([
			"0 of 1 approvals",
			"@acme/platform · code owner",
		]);
		// Once: not again as a requested reviewer.
		expect(texts(required).filter((t) => t.includes("platform"))).toHaveLength(
			1,
		);
		const unknown = blockers(
			facts({
				mergeStateStatus: "BLOCKED",
				reviewDecision: "REVIEW_REQUIRED",
				rule: null,
				codeOwnerRequests: owners,
			}),
			overview(),
			[],
			"octo",
		);
		expect(unknown[0]).toMatchObject({
			text: "Review required",
			detail: "@acme/platform · code owner",
			required: true,
		});
		expect(texts(unknown).filter((t) => t.includes("platform"))).toHaveLength(
			0,
		);
		const notRequired = blockers(
			facts({ codeOwnerRequests: owners }),
			overview(),
			[],
			"octo",
		);
		expect(notRequired[0]).toMatchObject({
			text: "@acme/platform · code owner",
			required: false,
			tone: "warn",
		});
	});

	it("lists the branch's states: conflicts, behind, draft", () => {
		const of = (state: VerdictFacts["mergeStateStatus"]) =>
			tagged(blockers(facts({ mergeStateStatus: state }), overview(), [], "o"));
		expect(of("DIRTY")).toEqual(["Conflicts with main"]);
		expect(of("BEHIND")).toEqual(["Branch is behind main"]);
		expect(of("DRAFT")).toEqual(["Draft"]);
		// Blocked with no reason given: said, not left out.
		expect(of("BLOCKED")).toEqual(["Blocked, GitHub doesn't say why"]);
		const dirty = blockers(
			facts({ mergeStateStatus: "DIRTY" }),
			overview(),
			[],
			"o",
		);
		expect(dirty[0]).toMatchObject({ kind: "branch", href: PR, tone: "bad" });
	});

	const requires = (
		more: Partial<NonNullable<VerdictFacts["requires"]>>,
	): Partial<VerdictFacts> => ({
		mergeStateStatus: "BLOCKED",
		requires: {
			conversations: false,
			checks: [],
			other: [],
			unread: false,
			...more,
		},
	});

	it("a draft is never ready, whatever merge state GitHub gives it and however old the overview is", () => {
		for (const state of ["CLEAN", "UNSTABLE", "BLOCKED"] as const) {
			const v = viewOf(facts({ mergeStateStatus: state, isDraft: true }), []);
			expect(tagged(v.rows), state).toEqual(["Draft"]);
			expect(v.rows.some((r) => r.kind === "ready")).toBe(false);
			expect(v.status.text).toBe("GitHub: blocked");
		}
		// Marked ready since the overview was read: not a draft any more.
		const ready = blockers(facts(), overview({ isDraft: true }), [], "o");
		expect(ready.map((r) => r.kind)).toEqual(["ready"]);
	});

	it("another code owner's open request is GitHub's requirement only while a review is", () => {
		const approved = facts({
			reviewDecision: "APPROVED",
			rule: { approvals: 1, codeOwners: true, strict: false },
			reviews: [review("maya", "APPROVED")],
			codeOwnerRequests: [{ name: "docs", team: true }],
		});
		const clean = blockers(approved, overview(), [], "o");
		expect(tagged(clean)).toEqual([]);
		expect(clean[0]).toMatchObject({
			text: "@docs · code owner",
			tone: "warn",
		});
		// Blocked by something else: it neither takes the blame nor hides it.
		const signed = blockers(
			{ ...approved, ...requires({ other: ["signatures"] }) },
			overview(),
			[],
			"o",
		);
		expect(tagged(signed)).toEqual(["Blocked, GitHub doesn't say why"]);
	});

	it("names a required check nothing has reported, on a blocked or behind PR only", () => {
		const f = facts({
			...requires({ checks: ["unit", "License/CLA"] }),
			checks: [check("unit", "passing", true)],
		});
		const rows = blockers(f, overview(), [], "o");
		expect(tagged(rows)).toEqual(["License/CLA hasn't reported"]);
		expect(rows[0]).toMatchObject({ kind: "check", tone: "warn", href: PR });
		for (const state of ["DIRTY", "CLEAN", "UNKNOWN"] as const) {
			expect(
				texts(
					blockers({ ...f, mergeStateStatus: state }, overview(), [], "o"),
				).join(),
				state,
			).not.toContain("hasn't reported");
		}
		const many = blockers(
			facts(requires({ checks: ["a", "b", "c", "d", "e", "f", "g"] })),
			overview(),
			[],
			"o",
		);
		expect(many.find((r) => r.kind === "more")?.text).toBe("2 more");
		expect(blockerCount(many)).toBe(7);
	});

	it("unresolved threads are GitHub's requirement when the base asks for it, bots' too, each linked", () => {
		const list = [
			thread("b1", { bot: true, author: "ci-bot" }),
			thread("m1"),
			thread("m2", { resolved: true }),
		];
		const f = facts(requires({ conversations: true }));
		const rows = blockers(f, overview(), list, "octo");
		expect(tagged(rows)).toEqual(["About m1", "About b1"]);
		expect(rows.slice(0, 2).map((r) => [r.tone, r.threadId])).toEqual([
			["bad", "m1"],
			["bad", "b1"],
		]);
		expect(requiredCount(rows)).toBe(2);
		// Folded ones count too.
		const seven = Array.from({ length: 7 }, (_, i) => thread(`t${i}`));
		expect(requiredCount(blockers(f, overview(), seven, "octo"))).toBe(7);
		// GitHub would merge: not required.
		expect(
			tagged(
				blockers({ ...f, mergeStateStatus: "CLEAN" }, overview(), list, "o"),
			),
		).toEqual([]);
		// Beside a running required check: blocked, not only waiting.
		const running = { ...f, checks: [check("e2e", "pending", true)] };
		expect(viewOf(running, list).status.text).toBe("GitHub: blocked");
	});

	it("threads still loading: a row says so, no reason or readiness is claimed yet", () => {
		const f = facts(requires({ conversations: true }));
		const v = viewOf(f, undefined);
		expect(v.rows.map((r) => r.id)).toEqual(["threads:loading", "summary"]);
		expect(v.rows[0]).toMatchObject({ kind: "loading", required: false });
		expect(v.status.text).toBe("GitHub: blocked");
		// How many stand in the way isn't known: never a 0.
		expect(v.count).toBeNull();
		// Whether threads must be resolved can't be read: they may be why.
		const hidden = viewOf(facts(requires({ conversations: null })), undefined);
		expect(hidden.rows.some((r) => r.id === "blocked")).toBe(false);
		// A running check: only waiting, or blocked by threads too, isn't known.
		const running = { ...f, checks: [check("e2e", "pending", true)] };
		expect(viewOf(running, undefined).status.text).toBe("GitHub: checking…");
		expect(viewOf(running, undefined).checking).toBe(true);
		expect(viewOf(running, []).status.text).toBe("GitHub: waiting");
		// GitHub would merge: not "Ready to merge" before the threads are in.
		expect(viewOf(facts(), undefined).rows.map((r) => r.kind)).toEqual([
			"loading",
			"summary",
		]);
	});

	it("the last thread just resolved: checking, not unexplained, until GitHub is read again", () => {
		const f = facts(requires({ conversations: true }));
		const done = [thread("a", { resolved: true })];
		const v = viewOf(f, done, { settling: true });
		expect(tagged(v.rows)).toEqual([]);
		expect(v.status.text).toBe("GitHub: checking…");
		expect(v.checking).toBe(true);
		expect(v.count).toBeNull();
		// Read, and still blocked: then it says so.
		expect(tagged(viewOf(f, done).rows)).toEqual([
			"Blocked, GitHub doesn't say why",
		]);
		// A reason still there stays said meanwhile.
		const failing = { ...f, checks: [check("jira", "failing", true)] };
		expect(tagged(viewOf(failing, done, { settling: true }).rows)).toEqual([
			"jira failing",
		]);
	});

	it("restricted updates are a fact, the other rules a maybe beside it", () => {
		const row = (
			more: Partial<NonNullable<VerdictFacts["requires"]>>,
			f: Partial<VerdictFacts> = {},
		) =>
			blockers(facts({ ...requires(more), ...f }), overview(), [], "o").find(
				(r) => r.required,
			);
		const only = "Only some people can merge into main";
		expect(row({ other: ["updates"] })?.text).toBe(only);
		expect(row({ other: ["updates"] })?.detail).toBeUndefined();
		expect(row({ other: ["code_scanning", "updates"] })).toMatchObject({
			text: only,
			detail: "Maybe also: code scanning",
			tone: "bad",
		});
		// Classic protection's: who may push there, not that it is why.
		expect(row({ other: ["push"] })).toMatchObject({
			text: "Blocked, GitHub doesn't say why",
			detail: "Maybe: limited push access",
		});
		// A required reviewer still missing leaves no review decision.
		expect(row({ other: ["reviewers"] })?.detail).toBe(
			"Maybe: a required reviewer",
		);
		expect(
			row({ other: ["reviewers"] }, { reviewDecision: "APPROVED" })?.detail,
		).toBeUndefined();
	});

	it("restricted updates are said beside any other reason too: never waiting, then suddenly blocked", () => {
		const running = facts({
			...requires({ other: ["code_scanning", "updates"] }),
			checks: [check("e2e", "pending", true)],
		});
		const v = viewOf(running, []);
		expect(tagged(v.rows)).toEqual([
			"e2e running",
			"Only some people can merge into main",
		]);
		// What else it may be is for when nothing else is said.
		expect(v.rows[1]?.detail).toBeUndefined();
		expect(v.status.text).toBe("GitHub: blocked");
		// Threads still loading hold a guess back, not a fact.
		const loading = viewOf(
			facts(requires({ conversations: true, other: ["updates"] })),
			undefined,
		);
		expect(tagged(loading.rows)).toEqual([
			"Only some people can merge into main",
		]);
		// Only what GitHub blocks.
		const clean = { ...running, mergeStateStatus: "CLEAN" } as const;
		expect(tagged(viewOf(clean, []).rows)).toEqual(["e2e running"]);
	});

	it("threads that couldn't be read may be why, when they must be resolved or that isn't known", () => {
		const detail = (conversations: boolean | null) => {
			const v = viewOf(facts(requires({ conversations })), null);
			// Some may be open: no count.
			expect(v.count).toBeNull();
			return v.rows.find((r) => r.id === "blocked")?.detail;
		};
		expect(detail(true)).toBe("Maybe: unresolved threads");
		expect(detail(null)).toBe("Maybe: unresolved threads");
		expect(detail(false)).toBeUndefined();
	});

	it("rules crb failed to read: crb's failure, not GitHub's silence", () => {
		const row = (more: Partial<NonNullable<VerdictFacts["requires"]>>) =>
			blockers(
				facts(requires({ unread: true, ...more })),
				overview(),
				[],
				"o",
			).find((r) => r.required);
		expect(row({})?.text).toBe("Blocked, crb couldn't read the rules");
		expect(row({ other: ["updates"] })?.detail).toBe(
			"Maybe also: a rule crb couldn't read",
		);
	});

	it("a block nothing explains says so, with the rules it may be", () => {
		const row = (
			more: Partial<NonNullable<VerdictFacts["requires"]>>,
			list: ReviewThread[] = [],
		) =>
			blockers(facts(requires(more)), overview(), list, "o").find(
				(r) => r.id === "blocked",
			);
		expect(row({})).toMatchObject({ required: true, tone: "bad", href: PR });
		expect(row({})?.detail).toBeUndefined();
		expect(row({ other: ["code_scanning", "signatures"] })?.detail).toBe(
			"Maybe: code scanning, signed commits",
		);
		// Whether threads must be resolved can't be read.
		expect(row({ conversations: null }, [thread("a")])?.detail).toBe(
			"Maybe: unresolved threads",
		);
		expect(row({ conversations: null })?.detail).toBeUndefined();
		// One that must be, but crb couldn't read it.
		expect(
			row({ conversations: true }, [thread("a", { unavailable: "unreadable" })])
				?.detail,
		).toBe("Maybe: unresolved threads");
	});

	it("enough approvals, but GitHub still wants one: never 1 of 1", () => {
		const rows = blockers(
			facts({
				mergeStateStatus: "BLOCKED",
				reviewDecision: "REVIEW_REQUIRED",
				rule: { approvals: 1, codeOwners: false, strict: false },
				reviews: [review("maya", "APPROVED")],
			}),
			overview(),
			[],
			"octo",
		);
		expect(tagged(rows)).toEqual(["Another approval required"]);
	});

	it("lists requested reviewers who haven't answered, not those in a required row", () => {
		const rows = blockers(
			facts({
				mergeStateStatus: "BLOCKED",
				reviewDecision: "CHANGES_REQUESTED",
				reviews: [
					review("ravi", "CHANGES_REQUESTED"),
					review("li", "COMMENTED"),
				],
			}),
			overview({
				requestedReviewers: [
					{ name: "ravi", team: false },
					{ name: "maya", team: false },
					{ name: "li", team: false },
					{ name: "acme/core", team: true },
				],
			}),
			[],
			"octo",
		);
		// li reviewed an earlier push and was asked again: still awaited.
		expect(texts(rows).filter((t) => t.startsWith("Waiting"))).toEqual([
			"Waiting on maya",
			"Waiting on li",
			"Waiting on @acme/core",
		]);
	});

	it("lists the reviewer's own threads first, bots counted apart, and folds after five", () => {
		const list = [
			thread("b1", { bot: true, author: "ci-bot" }),
			thread("m1"),
			thread("m2"),
			thread("o1", { author: "Octo_Cat" }),
			thread("m3"),
			thread("m4"),
			thread("m5"),
			thread("o2", { author: "octo-cat" }),
			thread("r1", { resolved: true }),
			thread("u1", { unavailable: "unreadable" }),
			thread("b2", { bot: true, author: "ci-bot" }),
		];
		// The viewer is a slug: "Octo_Cat" is "octo-cat".
		const rows = blockers(facts(), overview(), list, "octo-cat");
		const threadRows = rows.filter((r) => r.kind === "thread");
		expect(threadRows.map((r) => r.threadId ?? r.text)).toEqual([
			"o1",
			"o2",
			"m1",
			"m2",
			"m3",
			"2 unresolved bot threads",
		]);
		expect(threadRows[0]?.who).toBe("you");
		const more = rows.find((r) => r.kind === "more");
		expect(more?.text).toBe("2 more");
		expect(more?.more?.map((r) => r.threadId)).toEqual(["m4", "m5"]);
		expect(THREADS_SHOWN).toBe(5);
		// Folded ones still count.
		expect(blockerCount(rows)).toBe(8);
	});

	it("says the approvals requirement is unknown when GitHub doesn't tell, unless it would merge now", () => {
		const rows = blockers(
			facts({ mergeStateStatus: "UNKNOWN", rule: null, reviewDecision: null }),
			overview(),
			[],
			"octo",
		);
		expect(rows.find((r) => r.tone === "unknown")?.text).toBe(
			"Required approvals unknown",
		);
		expect(blockerCount(rows)).toBe(0);
		// CLEAN: GitHub's requirements are met; ready, no unknown beside it.
		const clean = blockers(
			facts({ mergeStateStatus: "CLEAN", rule: null, reviewDecision: null }),
			overview(),
			[],
			"octo",
		);
		expect(clean.map((r) => r.kind)).toEqual(["ready"]);
	});

	it("keeps checks of the same name and state apart", () => {
		const rows = blockers(
			facts({
				checks: [
					{
						name: "test",
						status: "failing",
						required: false,
						url: "https://ci/1",
					},
					{
						name: "test",
						status: "failing",
						required: false,
						url: "https://ci/2",
					},
					{ name: "test", status: "failing", required: false },
					{ name: "test", status: "failing", required: false },
				],
			}),
			overview(),
			[],
			"octo",
		);
		const ids = rows.filter((r) => r.kind === "check").map((r) => r.id);
		expect(ids).toHaveLength(4);
		expect(new Set(ids).size).toBe(4);
	});

	it("says ready to merge only when nothing is unmet and GitHub says CLEAN or HAS_HOOKS", () => {
		const fine = facts({
			checks: [check("unit", "passing", true), check("lint", "passing", false)],
			reviews: [review("maya", "APPROVED")],
		});
		for (const state of ["CLEAN", "HAS_HOOKS"] as const) {
			const rows = blockers(
				{ ...fine, mergeStateStatus: state },
				overview(),
				[],
				"o",
			);
			expect(rows).toEqual([
				expect.objectContaining({
					kind: "ready",
					tone: "ok",
					text: "Ready to merge",
					href: PR,
					detail: "2 checks passing · no conflicts",
				}),
			]);
		}
		// The rule unreadable and nothing listed as required: not ready by
		// an empty list alone.
		for (const state of ["UNKNOWN", null] as const) {
			const rows = blockers(
				{ ...fine, mergeStateStatus: state, rule: null },
				overview(),
				[],
				"o",
			);
			expect(rows.some((r) => r.kind === "ready")).toBe(false);
			expect(rows.at(-1)?.kind).toBe("summary");
		}
		// Something not required unmet: not ready either.
		const thread1 = blockers(fine, overview(), [thread("a")], "o");
		expect(thread1.some((r) => r.kind === "ready")).toBe(false);
	});

	it("lists nothing for a merged or closed PR", () => {
		const all = facts({
			mergeStateStatus: null,
			checks: [check("jira", "failing", true)],
		});
		expect(
			blockers(all, overview({ state: "MERGED" }), [thread("a")], "o"),
		).toEqual([]);
		expect(
			blockers(all, overview({ state: "CLOSED" }), [thread("a")], "o"),
		).toEqual([]);
	});
});

describe("githubStatus", () => {
	const of = (
		state: VerdictFacts["mergeStateStatus"],
		more: Partial<VerdictFacts> = {},
	) =>
		githubStatus(
			facts({ mergeStateStatus: state, ...more }),
			overview(),
			AT_REST,
		).text;

	it("maps every merge state", () => {
		expect(of("CLEAN")).toBe("GitHub: ready to merge");
		expect(of("HAS_HOOKS")).toBe("GitHub: ready to merge");
		expect(of("BLOCKED")).toBe("GitHub: blocked");
		expect(of("DIRTY")).toBe("GitHub: blocked");
		expect(of("BEHIND")).toBe("GitHub: blocked");
		expect(of("DRAFT")).toBe("GitHub: blocked");
		// Checking only while an answer is on its way, else unknown.
		expect(of("UNKNOWN")).toBe("GitHub: unknown");
		expect(
			viewOf(facts({ mergeStateStatus: "UNKNOWN" }), [], { checking: true })
				.status.text,
		).toBe("GitHub: checking…");
		expect(of(null)).toBe("GitHub: unknown");
		expect(of("UNSTABLE")).toBe("GitHub: ready to merge");
		expect(of("UNSTABLE", { checks: [check("jira", "failing", true)] })).toBe(
			"GitHub: blocked",
		);
	});

	it("waits when only required checks still run", () => {
		const running = [check("e2e", "pending", true)];
		expect(of("BLOCKED", { checks: running })).toBe("GitHub: waiting");
		expect(of("UNSTABLE", { checks: running })).toBe("GitHub: waiting");
		expect(
			of("BLOCKED", { checks: running, reviewDecision: "REVIEW_REQUIRED" }),
		).toBe("GitHub: blocked");
		expect(
			of("BLOCKED", {
				checks: [...running, check("jira", "failing", true)],
			}),
		).toBe("GitHub: blocked");
	});

	it("says merged, closed, or as of the cutoff", () => {
		const f = facts({ mergeStateStatus: null });
		expect(githubStatus(f, overview({ state: "MERGED" }), AT_REST).text).toBe(
			"Merged",
		);
		expect(githubStatus(f, overview({ state: "CLOSED" }), AT_REST).text).toBe(
			"Closed",
		);
		expect(
			githubStatus(f, overview({ asOf: "2026-01-03T00:00:00Z" }), AT_REST),
		).toEqual({ tone: "asof", text: "As of", asOf: "2026-01-03T00:00:00Z" });
	});
});
