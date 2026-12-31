import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	checkRun,
	RUN_AGAIN,
	reviewThread,
	threadComment,
} from "../../test/fake-gh/scenario";
import { GhError } from "./errors";
import {
	currentChecks,
	mapCheck,
	mapComments,
	mapOverview,
	mapThreads,
	withContent,
} from "./overview";

/** The overview and its threads, as one read used to give them. */
const withThreads = (
	view: unknown,
	graph: unknown,
	viewer: string,
	asOf?: string,
) => ({
	...mapOverview(view, graph, viewer, asOf),
	threads: mapThreads((graph as { reviewThreads: unknown[] }).reviewThreads, {
		asOf,
		prAuthor: "octo-author",
		viewer,
	}),
});

interface Actor {
	login: string;
	__typename?: string;
}
interface Review {
	author: Actor;
	state: string;
	submittedAt: string;
}
interface Comment {
	author: Actor;
	createdAt: string;
}
interface Thread {
	isResolved: boolean;
	first: { nodes: { bodyText?: string; bodyHTML?: string; body?: string }[] };
	comments: { totalCount?: number; nodes: { author: Actor }[] };
}

const load = <T>(name: string): T =>
	JSON.parse(readFileSync(`test/fixtures/gh/${name}`, "utf8"));
const view = () => load("pr-view.json");
const graph = () => {
	const activity = load<{ comments: Comment[]; reviews: Review[] }>(
		"pr-activity.json",
	);
	return {
		bodyHTML: "<h2>Widget cache</h2><p>Caches widgets.</p>",
		reviewThreads: load<Thread[]>("review-threads.json"),
		comments: activity.comments,
		reviews: activity.reviews,
	};
};
// The viewer's login has an underscore; callers may pass the login or its slug.
const VIEWER = "jdoe_acme";
/** The threads' context with no PR author or viewer. */
const CTX = { prAuthor: "", viewer: "" };

describe("mapOverview", () => {
	const o = withThreads(view(), graph(), VIEWER);

	it("maps the plain fields", () => {
		expect(o).toMatchObject({
			title: "Add widget cache",
			number: 12,
			author: "octo-author",
			state: "OPEN",
			isDraft: false,
			baseBranch: "main",
			headBranch: "feature/cache",
			mergeable: "MERGEABLE",
		});
		expect(o.requestedReviewers).toEqual([
			{ name: "rev2", team: false },
			{ name: "Core Team", team: true },
		]);
	});

	it("keeps the latest activity and the latest opinion per reviewer, newest first, and marks you", () => {
		expect(o.reviews).toEqual([
			{
				author: "rev1",
				state: "COMMENTED",
				opinion: "CHANGES_REQUESTED",
				submittedAt: "2026-01-04T09:00:00Z",
				you: false,
				bot: false,
			},
			{
				author: "jdoe_acme",
				state: "CHANGES_REQUESTED",
				opinion: "CHANGES_REQUESTED",
				submittedAt: "2026-01-03T10:00:00Z",
				you: true,
				bot: false,
			},
			{
				author: "github-actions",
				state: "COMMENTED",
				submittedAt: "2026-01-02T11:00:00Z",
				you: false,
				bot: true,
			},
		]);
	});

	it("a dismissed opinion followed by a comment of theirs: no opinion (Comment withdrew it); dismissed alone stays", () => {
		const g = graph();
		const at = (state: string, login: string, submittedAt: string) => ({
			author: { login },
			state,
			submittedAt,
		});
		g.reviews = [
			// The same second: still the comment after it.
			at("DISMISSED", "lee", "2026-01-05T00:00:00Z"),
			at("COMMENTED", "lee", "2026-01-05T00:00:00Z"),
			at("DISMISSED", "maya", "2026-01-05T00:00:00Z"),
			at("COMMENTED", "maya", "2026-01-06T00:00:00Z"),
			at("COMMENTED", "dima", "2026-01-05T00:00:00Z"),
			at("DISMISSED", "dima", "2026-01-06T00:00:00Z"),
		];
		const r = withThreads(view(), g, VIEWER).reviews;
		expect(r.find((x) => x.author === "maya")).toMatchObject({
			state: "COMMENTED",
		});
		expect(r.find((x) => x.author === "maya")?.opinion).toBeUndefined();
		expect(r.find((x) => x.author === "lee")).toMatchObject({
			state: "COMMENTED",
		});
		expect(r.find((x) => x.author === "lee")?.opinion).toBeUndefined();
		expect(r.find((x) => x.author === "dima")).toMatchObject({
			state: "DISMISSED",
			opinion: "DISMISSED",
		});
	});

	it("recognises the viewer by login or by slug", () => {
		for (const viewer of ["jdoe_acme", "jdoe-acme", "JDoe_Acme"]) {
			const r = withThreads(view(), graph(), viewer);
			expect(r.reviews.find((x) => x.you)?.author).toBe("jdoe_acme");
			expect(r.commenters.find((x) => x.you)?.author).toBe("jdoe_acme");
		}
	});

	it("lists commenters with last time, bot and you flags", () => {
		expect(o.commenters).toEqual([
			{
				author: "jdoe_acme",
				lastAt: "2026-01-04T10:00:00Z",
				bot: false,
				you: true,
			},
			{
				author: "codecov",
				lastAt: "2026-01-04T08:00:00Z",
				bot: true,
				you: false,
			},
			{
				author: "octo-author",
				lastAt: "2026-01-03T08:00:00Z",
				bot: false,
				you: false,
			},
		]);
	});

	it("orders checks failing, pending, passing", () => {
		expect(o.checks.map((c) => c.status)).toEqual([
			"failing",
			"pending",
			"passing",
			"passing",
		]);
		expect(o.checks[0]).toEqual({
			name: "lint",
			status: "failing",
			url: "https://ci.example/lint",
		});
		expect(o.checks[3]).toEqual({ name: "license/check", status: "passing" });
	});

	it("lists every thread, latest activity first, with bot, reply and resolved flags", () => {
		expect(o.threads).toEqual([
			{
				id: "",
				loaded: true,
				path: "src/cache.ts",
				anchor: {
					path: "src/cache.ts",
					commit: "",
					side: "RIGHT",
					line: 42,
					startSide: "RIGHT",
					startLine: 42,
					at: "2026-01-03T09:00:00Z",
				},
				// The author replied last: back to the reviewer.
				attention: ["rev1"],
				yourTurn: false,
				viewerCan: { reply: false, resolve: false, unresolve: false },
				commit: "",
				subject: "line",
				line: 42,
				currentLine: 42,
				excerpt: "Should this expire?",
				html: '<p dir="auto">Should this <strong>expire</strong>?</p>',
				body: "",
				createdAt: "2026-01-03T09:00:00Z",
				lastActivityAt: "2026-01-03T11:00:00Z",
				author: "rev1",
				bot: false,
				avatarUrl: "",
				participants: expect.any(Array),
				lastAuthor: expect.any(Object),
				commentCount: 2,
				hasReply: true,
				outdated: false,
				resolved: false,
				// GitHub's hunk, the fallback to the clone's (threadCode.ts).
				code: {
					anchor: {
						path: "src/cache.ts",
						commit: "",
						side: "RIGHT",
						line: 42,
						startSide: "RIGHT",
						startLine: 42,
						at: "2026-01-03T09:00:00Z",
					},
					rows: [
						expect.objectContaining({ newNo: 39, marked: false }),
						expect.objectContaining({ newNo: 40, marked: false }),
						expect.objectContaining({ newNo: 41, marked: false }),
						expect.objectContaining({ newNo: 42, marked: true }),
					],
					source: "github",
					snapshot: { same: true },
				},
			},
			{
				id: "",
				loaded: true,
				path: "src/self.ts",
				anchor: {
					path: "src/self.ts",
					commit: "",
					side: "RIGHT",
					line: 3,
					startSide: "RIGHT",
					startLine: 3,
					at: "2026-01-03T09:00:00Z",
				},
				attention: ["octo-author"],
				yourTurn: false,
				viewerCan: { reply: false, resolve: false, unresolve: false },
				commit: "",
				subject: "line",
				line: 3,
				currentLine: 3,
				excerpt: "First",
				html: '<p dir="auto">First</p>',
				body: "",
				createdAt: "2026-01-03T09:00:00Z",
				lastActivityAt: "2026-01-03T11:00:00Z",
				author: "rev1",
				bot: false,
				avatarUrl: "",
				participants: expect.any(Array),
				lastAuthor: expect.any(Object),
				commentCount: 2,
				hasReply: false,
				outdated: false,
				resolved: false,
				code: null,
			},
			{
				id: "",
				loaded: true,
				path: "src/done.ts",
				anchor: {
					path: "src/done.ts",
					commit: "",
					side: "RIGHT",
					line: 1,
					startSide: "RIGHT",
					startLine: 1,
					at: "2026-01-03T09:00:00Z",
				},
				// Resolved: nobody.
				attention: [],
				yourTurn: false,
				viewerCan: { reply: false, resolve: false, unresolve: false },
				commit: "",
				subject: "line",
				line: 1,
				currentLine: 1,
				excerpt: "Nit",
				html: '<p dir="auto">Nit</p>',
				body: "",
				createdAt: "2026-01-03T09:00:00Z",
				lastActivityAt: "2026-01-03T09:00:00Z",
				author: "rev1",
				bot: false,
				avatarUrl: "",
				participants: expect.any(Array),
				lastAuthor: expect.any(Object),
				commentCount: 1,
				hasReply: false,
				outdated: false,
				resolved: true,
				code: null,
			},
			{
				id: "",
				loaded: true,
				path: "src/old.ts",
				anchor: {
					path: "src/old.ts",
					commit: "",
					side: "LEFT",
					line: 7,
					startSide: "LEFT",
					startLine: 7,
					at: "2026-01-02T12:00:00Z",
				},
				// A bot never counts as the latest: the PR author.
				attention: ["octo-author"],
				yourTurn: false,
				viewerCan: { reply: false, resolve: false, unresolve: false },
				commit: "",
				subject: "line",
				// Outdated: where it was written.
				line: 7,
				currentLine: null,
				excerpt: "Coverage dropped",
				html: '<p dir="auto">Coverage dropped</p>',
				body: "",
				createdAt: "2026-01-02T12:00:00Z",
				lastActivityAt: "2026-01-02T12:00:00Z",
				author: "ci-bot",
				bot: true,
				avatarUrl: "",
				participants: expect.any(Array),
				lastAuthor: expect.any(Object),
				commentCount: 1,
				hasReply: false,
				outdated: true,
				resolved: false,
				code: {
					anchor: expect.objectContaining({
						side: "LEFT",
						line: 7,
						startSide: "LEFT",
						startLine: 7,
					}),
					rows: expect.arrayContaining([
						{
							kind: "del",
							oldNo: 7,
							newNo: null,
							text: "  // legacy path",
							marked: true,
						},
					]),
					source: "github",
					snapshot: { same: true },
				},
			},
		]);
	});

	it("takes last activity past the first 100 comments from the latest one", () => {
		const g = graph();
		const thread = g.reviewThreads[3] as unknown as {
			latest: { nodes: { createdAt: string }[] };
		};
		thread.latest = { nodes: [{ createdAt: "2026-01-09T00:00:00Z" }] };
		const r = withThreads(view(), g, VIEWER);
		expect(r.threads[0]).toMatchObject({
			path: "src/self.ts",
			lastActivityAt: "2026-01-09T00:00:00Z",
		});
	});

	it("takes the commented range from the original lines, multi-line and across sides", () => {
		const g = graph();
		const t = g.reviewThreads[0] as unknown as Record<string, unknown>;
		Object.assign(t, {
			line: null,
			originalLine: 42,
			originalStartLine: 41,
			startDiffSide: "RIGHT",
		});
		expect(withThreads(view(), g, VIEWER).threads[0]).toMatchObject({
			line: 42,
			code: {
				anchor: { side: "RIGHT", startSide: "RIGHT", startLine: 41, line: 42 },
			},
		});
		Object.assign(t, { originalStartLine: 39, startDiffSide: "LEFT" });
		expect(
			withThreads(view(), g, VIEWER).threads[0]?.code?.anchor,
		).toMatchObject({
			startSide: "LEFT",
			startLine: 39,
		});
		// A start after the end on the same side is nonsense: just the line.
		Object.assign(t, { originalStartLine: 50, startDiffSide: "RIGHT" });
		expect(
			withThreads(view(), g, VIEWER).threads[0]?.code?.anchor,
		).toMatchObject({
			startLine: 42,
			line: 42,
		});
		// Carried forward: the header follows the code's own numbering.
		Object.assign(t, {
			line: 17,
			originalLine: 42,
			originalStartLine: null,
			startLine: 42,
		});
		expect(withThreads(view(), g, VIEWER).threads[0]).toMatchObject({
			line: 42,
			code: { anchor: { startLine: 42, line: 42 } },
		});
		// GraphQL's thread-level startLine can name a line past the current
		// one (synthetic: line 120, startLine 124, no REST start_line): just
		// the line, never a range made backwards.
		Object.assign(t, { originalLine: null, line: 120, startLine: 124 });
		expect(
			withThreads(view(), g, VIEWER).threads[0]?.code?.anchor,
		).toMatchObject({
			startLine: 120,
			line: 120,
		});
		// No original line: the current pair, both ends of it.
		Object.assign(t, { originalLine: null, line: 42, startLine: 41 });
		expect(
			withThreads(view(), g, VIEWER).threads[0]?.code?.anchor,
		).toMatchObject({
			startLine: 41,
			line: 42,
		});
		// No code: the current line.
		const noHunk = structuredClone(g);
		const nt = noHunk.reviewThreads[0] as unknown as {
			first: { nodes: { diffHunk?: string }[] };
		};
		const firstNode = nt.first.nodes[0];
		if (firstNode) firstNode.diffHunk = "";
		Object.assign(nt, { line: 17, originalLine: 30 });
		expect(withThreads(view(), noHunk, VIEWER).threads[0]).toMatchObject({
			line: 17,
			code: null,
		});
		// GitHub kept no hunk for a line comment: no rows, but the anchor on
		// its original commit, for the clone's code (threadCode.ts).
		const oid = "a".repeat(40);
		if (firstNode) Object.assign(firstNode, { originalCommit: { oid } });
		expect(withThreads(view(), noHunk, VIEWER).threads[0]).toMatchObject({
			line: 30,
			code: {
				anchor: { commit: oid, side: "RIGHT", line: 30 },
				rows: [],
				source: "github",
			},
		});
		// A file comment by subject has no code, whatever its fields say.
		Object.assign(t, { subjectType: "FILE" });
		expect(withThreads(view(), g, VIEWER).threads[0]?.code).toBeNull();
		Object.assign(t, { subjectType: "LINE" });
		// A file comment: no line, no code.
		Object.assign(t, { line: null, originalLine: null });
		expect(withThreads(view(), g, VIEWER).threads[0]).toMatchObject({
			line: null,
			code: null,
		});
	});

	it("counts a thread's comments from the total, past the 100 authors listed", () => {
		const g = graph();
		const thread = g.reviewThreads[0];
		if (!thread) throw new Error("fixture has no thread");
		thread.comments.totalCount = 140;
		expect(withThreads(view(), g, VIEWER).threads[0]?.commentCount).toBe(140);
		const { totalCount: _, ...noTotal } = thread.comments;
		thread.comments = noTotal as typeof thread.comments;
		expect(withThreads(view(), g, VIEWER).threads[0]?.commentCount).toBe(2);
	});

	it("passes the opener's markdown on for suggested changes", () => {
		const g = graph();
		const t = g.reviewThreads[0] as unknown as {
			first: { nodes: { body?: string }[] };
		};
		const node = t.first.nodes[0];
		if (node) node.body = "```suggestion\r\nx\r\n```";
		expect(withThreads(view(), g, VIEWER).threads[0]?.body).toBe(
			"```suggestion\r\nx\r\n```",
		);
	});

	it("cuts thread excerpts at 200 characters", () => {
		const g = graph();
		const first = g.reviewThreads[0]?.first.nodes[0];
		if (first) first.bodyText = "x".repeat(300);
		expect(withThreads(view(), g, VIEWER).threads[0]?.excerpt).toHaveLength(
			200,
		);
	});

	it("builds the excerpt from bodyText with whitespace collapsed, else from the body", () => {
		const g = graph();
		const first = g.reviewThreads[0]?.first.nodes[0];
		if (!first) throw new Error("fixture has no thread");
		first.bodyText = "  Line one\n\n  line\ttwo  ";
		expect(withThreads(view(), g, VIEWER).threads[0]?.excerpt).toBe(
			"Line one line two",
		);
		delete first.bodyText;
		delete first.bodyHTML;
		first.body = "Should this **expire**?";
		const t = withThreads(view(), g, VIEWER).threads[0];
		expect(t?.excerpt).toBe("Should this **expire**?");
		expect(t?.html).toBe("");
	});

	it("takes the opener's text from the aliased first comment and replies from the author list", () => {
		const g = graph();
		const thread = g.reviewThreads[0];
		if (!thread) throw new Error("fixture has no thread");
		// Without the alias, the first node of the full list still names the opener.
		const { first: _, ...noAlias } = thread;
		g.reviewThreads[0] = noAlias as typeof thread;
		const t = withThreads(view(), g, VIEWER).threads[0];
		expect(t).toMatchObject({ author: "rev1", hasReply: true, html: "" });
	});

	it("passes the description as GitHub's HTML next to the markdown", () => {
		expect(o.body).toBe("Caches widgets.\n\nFixes a slow path.");
		expect(o.bodyHtml).toBe("<h2>Widget cache</h2><p>Caches widgets.</p>");
		const g = { ...graph(), bodyHTML: undefined };
		expect(withThreads(view(), g, VIEWER).bodyHtml).toBe("");
	});

	it("humanStarted ignores the author, the viewer and bots (by __typename)", () => {
		expect(o.humanStarted).toBe(true); // rev1
		const g = graph();
		g.reviews = g.reviews.filter((r) => r.author.login !== "rev1");
		expect(withThreads(view(), g, VIEWER).humanStarted).toBe(false);
		g.comments.push({
			author: { login: "rev3", __typename: "User" },
			createdAt: "2026-01-05T00:00:00Z",
		});
		expect(withThreads(view(), g, VIEWER).humanStarted).toBe(true);
	});

	it("flags when the viewer opened the PR", () => {
		expect(o.youAuthor).toBe(false);
		expect(withThreads(view(), graph(), "Octo-Author").youAuthor).toBe(true);
	});

	it("does not count the viewer's own underscore login as another human", () => {
		const g = graph();
		g.reviews = g.reviews.filter((r) => r.author.login !== "rev1");
		expect(withThreads(view(), g, "jdoe-acme").humanStarted).toBe(false);
	});

	it("falls back to login spellings for bots without a __typename", () => {
		const g = graph();
		g.reviews = [];
		g.comments = [
			{
				author: { login: "app/dependabot" },
				createdAt: "2026-01-05T00:00:00Z",
			},
			{ author: { login: "x[bot]" }, createdAt: "2026-01-05T00:00:00Z" },
		];
		const r = withThreads(view(), g, VIEWER);
		expect(r.commenters.every((c) => c.bot)).toBe(true);
		expect(r.humanStarted).toBe(false);
	});

	it("does not throw on missing optional fields", () => {
		const r = withThreads(
			{ number: 1, title: "t" },
			{ bodyHTML: "", reviewThreads: [], comments: [], reviews: [] },
			"me",
		);
		expect(r).toMatchObject({
			number: 1,
			title: "t",
			bodyHtml: "",
			reviews: [],
			checks: [],
			threads: [],
			mergeable: "UNKNOWN",
			state: "OPEN",
		});
	});

	it("fails closed when the GraphQL connections are missing", () => {
		expect(() => mapOverview(view(), null, VIEWER)).toThrow(GhError);
		expect(() => mapOverview(view(), {}, VIEWER)).toThrow(
			"unexpected response",
		);
		expect(() =>
			mapOverview(view(), { ...graph(), reviews: undefined }, VIEWER),
		).toThrow(GhError);
	});

	it("rejects a non-object view", () => {
		expect(() => mapOverview("nope", graph(), VIEWER)).toThrow(
			"unexpected response",
		);
	});
});

describe("currentChecks: a check run again counts once, by its newest run", () => {
	const run = (
		more: Partial<Parameters<typeof checkRun>[0]> & { id: number },
	) =>
		checkRun({
			name: "ci",
			conclusion: "SUCCESS",
			startedAt: `2026-01-03T0${more.id}:00:00Z`,
			run: more.id,
			workflow: 1,
			...more,
		});
	const states = (nodes: unknown[], cutoff?: string) =>
		currentChecks(nodes, cutoff).map((c) => {
			const check = mapCheck(c);
			return `${check?.name} ${check?.status}`;
		});
	const cancelled = run({ id: 1, conclusion: "CANCELLED" });

	it("cancelled then passed: passing; cancelled then failed: failing, once; whatever order GitHub lists them in", () => {
		for (const [conclusion, status] of [
			["SUCCESS", "ci passing"],
			["FAILURE", "ci failing"],
			["SKIPPED", "ci passing"],
		]) {
			const newer = run({ id: 2, conclusion: conclusion ?? null });
			expect(states([cancelled, newer])).toEqual([status]);
			expect(states([newer, cancelled])).toEqual([status]);
		}
		expect(states(RUN_AGAIN)).toEqual([
			"release-gate failing",
			"release-note passing",
		]);
	});

	it("failed, then running: running, though the older started later or the newer hasn't yet", () => {
		const failed = run({ id: 1, conclusion: "FAILURE" });
		expect(states([failed, run({ id: 2, conclusion: null })])).toEqual([
			"ci pending",
		]);
		const queued = { ...run({ id: 2, conclusion: null }), startedAt: null };
		expect(states([queued, failed])).toEqual(["ci pending"]);
	});

	it("keeps both where one isn't known to replace the other", () => {
		const both = ["ci failing", "ci passing"];
		// Another workflow, or the same one for another event.
		expect(states([cancelled, run({ id: 2, workflow: 2 })])).toEqual(both);
		expect(states([cancelled, run({ id: 2, event: "push" })])).toEqual(both);
		// Two jobs of one run, and only the older run's go.
		const jobs = [
			run({ id: 3, run: 9, conclusion: "FAILURE" }),
			run({ id: 4, run: 9 }),
		];
		expect(states([cancelled, ...jobs])).toEqual(both);
		// An app without workflow runs; a status.
		const { checkSuite: _, ...bare } = cancelled;
		expect(states([bare, { ...bare, conclusion: "SUCCESS" }])).toEqual(both);
		expect(
			states([
				cancelled,
				{ __typename: "StatusContext", context: "ci", state: "SUCCESS" },
			]),
		).toEqual(both);
		// Nothing says which is newer.
		const undated = (c: object, n: number) => ({
			...c,
			databaseId: undefined,
			startedAt: undefined,
			checkSuite: run({ id: n }).checkSuite,
		});
		expect(states([undated(cancelled, 1), undated(run({ id: 2 }), 2)])).toEqual(
			both,
		);
	});

	it("as of a cutoff: the newest run started by then, as it stood", () => {
		const later = run({
			id: 5,
			startedAt: "2026-01-03T05:00:00Z",
			completedAt: "2026-01-03T05:30:00Z",
		});
		const all = [cancelled, later];
		expect(states(all, "2026-01-03T04:00:00Z")).toEqual(["ci failing"]);
		expect(states(all, "2026-01-03T05:10:00Z")).toEqual(["ci pending"]);
		expect(states(all, "2026-01-03T06:00:00Z")).toEqual(["ci passing"]);
	});
});

describe("mapOverview as of a cutoff", () => {
	const CUTOFF = "2026-01-03T10:30:00Z";
	const checks = [
		{
			__typename: "CheckRun",
			name: "done-before",
			status: "COMPLETED",
			conclusion: "FAILURE",
			startedAt: "2026-01-03T08:00:00Z",
			completedAt: "2026-01-03T08:05:00Z",
		},
		{
			__typename: "CheckRun",
			name: "running-then",
			status: "COMPLETED",
			conclusion: "SUCCESS",
			startedAt: "2026-01-03T10:00:00Z",
			completedAt: "2026-01-03T11:00:00Z",
		},
		{
			__typename: "CheckRun",
			name: "started-later",
			status: "COMPLETED",
			conclusion: "SUCCESS",
			startedAt: "2026-01-04T00:00:00Z",
			completedAt: "2026-01-04T00:05:00Z",
		},
		{
			__typename: "StatusContext",
			context: "status-before",
			state: "SUCCESS",
			createdAt: "2026-01-03T09:00:00Z",
		},
		{
			__typename: "StatusContext",
			context: "status-later",
			state: "SUCCESS",
			createdAt: "2026-01-05T09:00:00Z",
		},
	];
	const merged = () => ({
		...(view() as object),
		state: "MERGED",
		mergeable: "MERGEABLE",
	});
	const o = withThreads(merged(), { ...graph(), checks }, VIEWER, CUTOFF);

	it("keeps only reviews and comments made by then", () => {
		expect(o.reviews.map((r) => [r.author, r.state, r.submittedAt])).toEqual([
			["jdoe_acme", "CHANGES_REQUESTED", "2026-01-03T10:00:00Z"],
			["rev1", "CHANGES_REQUESTED", "2026-01-03T09:00:00Z"],
			["github-actions", "COMMENTED", "2026-01-02T11:00:00Z"],
		]);
		expect(o.commenters.map((c) => [c.author, c.lastAt])).toEqual([
			["octo-author", "2026-01-03T08:00:00Z"],
			["codecov", "2026-01-02T11:30:00Z"],
		]);
	});

	it("shows every thread opened by then as unresolved, counting only comments made by then", () => {
		expect(
			o.threads.map((t) => [
				t.path,
				t.commentCount,
				t.hasReply,
				t.outdated,
				t.resolved,
				t.lastActivityAt,
			]),
		).toEqual([
			// The author's reply came at 11:00, after the cutoff.
			["src/cache.ts", 1, false, false, false, "2026-01-03T09:00:00Z"],
			// Resolved today; when isn't known, so it shows.
			["src/done.ts", 1, false, false, false, "2026-01-03T09:00:00Z"],
			["src/self.ts", 1, false, false, false, "2026-01-03T09:00:00Z"],
			["src/old.ts", 1, false, false, false, "2026-01-02T12:00:00Z"],
		]);
		const g = { ...graph(), checks };
		const later = structuredClone(g.reviewThreads[0]);
		if (!later) throw new Error("no thread");
		const first = later.first.nodes[0] as { createdAt?: string };
		first.createdAt = "2026-01-03T10:31:00Z";
		g.reviewThreads.push(later);
		expect(withThreads(view(), g, VIEWER, CUTOFF).threads).toHaveLength(4);
	});

	it("never shows today's line as of a cutoff: where it was written, and no current line", () => {
		const g = { ...graph(), checks };
		// Carried forward since, no code pane.
		const head = "a".repeat(40);
		Object.assign(g.reviewThreads[3] as object, {
			line: 17,
			originalLine: 3,
			headOf: { headRefOid: head },
		});
		const t = withThreads(view(), g, VIEWER, CUTOFF).threads.find(
			(x) => x.path === "src/self.ts",
		);
		expect(t).toMatchObject({ line: 3, currentLine: null, code: null });
		expect(t?.currentHead).toBeUndefined();
		const g2 = graph();
		Object.assign(g2.reviewThreads[3] as object, {
			headOf: { headRefOid: head },
		});
		const now = withThreads(view(), g2, VIEWER).threads.find(
			(x) => x.path === "src/self.ts",
		);
		expect(now?.currentLine).toBe(3);
		// The head GitHub's line counts on, from the same answer.
		expect(now?.currentHead).toBe(head);
	});

	it("shows the PR open, mergeability unknown, and updated at its last activity by then", () => {
		expect(o.state).toBe("OPEN");
		expect(o.mergeable).toBe("UNKNOWN");
		expect(o.updatedAt).toBe("2026-01-03T10:00:00Z");
		expect(o.asOf).toBe(CUTOFF);
	});

	it("takes the snapshot head's checks as they stood then", () => {
		expect(o.checks.map((c) => [c.name, c.status])).toEqual([
			["done-before", "failing"],
			["running-then", "pending"],
			["status-before", "passing"],
		]);
	});

	it("fails closed without the head's checks", () => {
		expect(() => withThreads(view(), graph(), VIEWER, CUTOFF)).toThrow(GhError);
	});
});

describe("mapThreads on a summary, then with its content", () => {
	const node = () => {
		const t = load<Thread[]>("review-threads.json")[0] as unknown as Record<
			string,
			unknown
		>;
		const first = (t.first as { nodes: Record<string, unknown>[] }).nodes[0];
		const { body, bodyText, bodyHTML, diffHunk, ...rest } = first ?? {};
		return {
			summary: {
				...t,
				id: "T1",
				first: {
					nodes: [{ ...rest, originalCommit: { oid: "a".repeat(40) } }],
				},
			},
			content: {
				id: "T1",
				first: { nodes: [{ body, bodyText, bodyHTML, diffHunk }] },
			},
		};
	};

	it("lists a summarised thread whole but its text and code, which are pending", () => {
		const [t] = mapThreads([node().summary], CTX);
		expect(t).toMatchObject({
			id: "T1",
			path: "src/cache.ts",
			loaded: false,
			excerpt: "",
			html: "",
			body: "",
			commentCount: 2,
			hasReply: true,
			code: {
				anchor: { path: "src/cache.ts", line: 42, commit: "a".repeat(40) },
				rows: [],
				source: "pending",
			},
		});
	});

	it("fills its text and GitHub's rows once the content is merged in", () => {
		const { summary, content } = node();
		const [t] = mapThreads([withContent(summary, content)], CTX);
		expect(t?.loaded).toBe(true);
		expect(t?.html).toContain("expire");
		expect(t?.code?.source).toBe("github");
		expect(t?.code?.rows.some((r) => r.marked)).toBe(true);
	});
});

describe("mapThreads: the attention set and the anchor", () => {
	const at = (m: number) => `2026-01-03T10:${String(m).padStart(2, "0")}:00Z`;
	const said = (login: string, m: number, extra = {}) =>
		threadComment({ login, text: `${login} ${m}`, createdAt: at(m), ...extra });
	const ctx = { prAuthor: "octo-author", viewer: "octo-cat" };
	const one = (
		node: unknown,
		over: Partial<typeof ctx> & { asOf?: string } = {},
	) => mapThreads([node], { ...ctx, ...over })[0];

	it("leaves a pending reply out of the set", () => {
		const t = one(
			reviewThread({ path: "a.ts" }, [
				said("rev", 1),
				said("octo-author", 2, { pending: true }),
			]),
		);
		expect(t?.attention).toEqual(["octo-author"]);
	});

	it("as of a cutoff, uses only the comments published by then", () => {
		const node = reviewThread({ path: "a.ts" }, [
			said("rev", 1),
			said("octo-author", 2),
			said("third", 30),
		]);
		expect(one(node, { asOf: at(10) })?.attention).toEqual(["rev"]);
		expect(one(node)?.attention.sort()).toEqual(["octo-author", "rev"]);
	});

	it("is the viewer's turn by slug: octo-cat is Octo_Cat", () => {
		const t = one(
			reviewThread({ path: "a.ts" }, [
				said("Octo_Cat", 1),
				said("octo-author", 2),
			]),
		);
		expect(t?.attention).toEqual(["Octo_Cat"]);
		expect(t?.yourTurn).toBe(true);
		const mine = one(reviewThread({ path: "a.ts" }, [said("Octo_Cat", 1)]));
		expect(mine?.attention).toEqual(["octo-author"]);
		expect(mine?.yourTurn).toBe(false);
	});

	it("a viewer who is the PR author: their turn once someone else comments", () => {
		const t = one(reviewThread({ path: "a.ts" }, [said("rev", 1)]), {
			viewer: "octo-author",
		});
		expect(t?.yourTurn).toBe(true);
	});

	it("lists who spoke, each once, in the order they first did, with avatars", () => {
		const url = "https://avatars.githubusercontent.com/u/1?s=40";
		const t = one(
			reviewThread({ path: "a.ts" }, [
				said("rev", 1, { avatarUrl: url }),
				said("octo-author", 3),
				said("rev", 4, { avatarUrl: url }),
				said("Octo_Cat", 5, { pending: true }),
				said("ci", 2, { bot: true }),
			]),
		);
		expect(t?.avatarUrl).toBe(url);
		expect(t?.participants).toEqual([
			{ login: "rev", avatarUrl: url, at: at(1) },
			{ login: "ci", avatarUrl: "", at: at(2) },
			{ login: "octo-author", avatarUrl: "", at: at(3) },
		]);
		// As of a cutoff, only those who had spoken by then.
		expect(
			one(reviewThread({ path: "a.ts" }, [said("rev", 1), said("late", 30)]), {
				asOf: at(10),
			})?.participants.map((p) => p.login),
		).toEqual(["rev"]);
	});

	it("a resolved thread waits on nobody", () => {
		const t = one(
			reviewThread({ path: "a.ts", isResolved: true }, [said("rev", 1)]),
		);
		expect(t?.attention).toEqual([]);
		expect(t?.yourTurn).toBe(false);
	});

	it("a file comment has no anchor", () => {
		const t = one(
			reviewThread({ path: "a.ts", subjectType: "FILE", line: null }, [
				said("rev", 1, { commit: "a".repeat(40) }),
			]),
		);
		expect(t?.anchor).toBeNull();
	});

	it("every thread carries its opener's commit and whether it's on a line or the file", () => {
		const file = one(
			reviewThread({ path: "a.ts", subjectType: "FILE", line: null }, [
				said("rev", 1, { commit: "a".repeat(40) }),
			]),
		);
		expect(file?.commit).toBe("a".repeat(40));
		expect(file?.subject).toBe("file");
		const line = one(
			reviewThread({ path: "a.ts", subjectType: "LINE", line: 3 }, [
				said("rev", 1, { commit: "nope" }),
			]),
		);
		// Not an oid: unknown, never a commit to match.
		expect(line?.commit).toBe("");
		expect(line?.subject).toBe("line");
		// A line thread GitHub gave no line for is still a line thread.
		const lost = one(
			reviewThread(
				{ path: "a.ts", subjectType: "LINE", line: null, originalLine: null },
				[said("rev", 1)],
			),
		);
		expect(lost?.anchor).toBeNull();
		expect(lost?.subject).toBe("line");
	});

	it("a line comment's anchor is the code's: GitHub's original range on the opener's commit", () => {
		const node = reviewThread(
			{
				path: "a.ts",
				line: 12,
				originalLine: 9,
				startLine: 10,
				originalStartLine: 7,
				diffSide: "LEFT",
				startDiffSide: "LEFT",
			},
			[said("rev", 1, { commit: "b".repeat(40), diffHunk: "@@ -1 +1 @@\n-x" })],
		);
		const summary = one(node);
		expect(summary?.anchor).toEqual({
			path: "a.ts",
			commit: "b".repeat(40),
			side: "LEFT",
			line: 9,
			startSide: "LEFT",
			startLine: 7,
			at: at(1),
		});
		expect(summary?.anchor).toEqual(summary?.code?.anchor);
	});

	it("uses every comment's author past the first 100 (paged in)", () => {
		const comments = [
			said("rev", 0),
			...Array.from({ length: 148 }, (_, i) =>
				said(i % 2 ? "octo-author" : "third", 1 + (i % 50)),
			),
			said("late", 59),
		];
		const node = reviewThread({ path: "a.ts" }, comments);
		expect(node.comments.totalCount).toBe(150);
		expect(one(node)?.attention.sort()).toEqual([
			"octo-author",
			"rev",
			"third",
		]);
		expect(one(node)?.commentCount).toBe(150);
	});

	it("the latest is who published last: a reply drafted early, submitted after another", () => {
		const node = reviewThread({ path: "a.ts" }, [
			said("rev", 0),
			// Drafted at 10:01 in a review submitted at 10:30.
			threadComment({
				login: "rev",
				text: "drafted",
				createdAt: at(1),
				publishedAt: at(30),
			}),
			said("octo-author", 10),
		]);
		expect(one(node)?.attention).toEqual(["octo-author"]);
	});

	it("names who published the latest comment, as lastActivityAt dates it", () => {
		const url = "https://avatars.githubusercontent.com/u/2?s=40";
		const t = one(
			reviewThread({ path: "a.ts" }, [
				said("rev", 1),
				said("octo-author", 3, { avatarUrl: url }),
				said("ci", 2, { bot: true }),
			]),
		);
		expect(t?.lastAuthor).toEqual({
			login: "octo-author",
			avatarUrl: url,
			bot: false,
		});
		expect(t?.lastActivityAt).toBe(at(3));
		// A bot can be the latest.
		const bot = one(
			reviewThread({ path: "a.ts" }, [
				said("rev", 1),
				said("ci", 2, { bot: true }),
			]),
		);
		expect(bot?.lastAuthor).toEqual({ login: "ci", avatarUrl: "", bot: true });
		// Only the opener: they spoke last.
		expect(
			one(reviewThread({ path: "a.ts" }, [said("rev", 1)]))?.lastAuthor.login,
		).toBe("rev");
	});

	it("leaves the viewer's pending reply out of who spoke last", () => {
		const t = one(
			reviewThread({ path: "a.ts" }, [
				said("rev", 1),
				said("octo-author", 2),
				said("Octo_Cat", 5, { pending: true }),
			]),
		);
		expect(t?.lastAuthor.login).toBe("octo-author");
	});

	it("as of a cutoff, who spoke last by then", () => {
		const node = reviewThread({ path: "a.ts" }, [
			said("rev", 1),
			said("octo-author", 2),
			said("late", 30),
		]);
		const then = one(node, { asOf: at(10) });
		expect(then?.lastAuthor.login).toBe("octo-author");
		expect(then?.lastActivityAt).toBe(at(2));
		expect(one(node)?.lastAuthor.login).toBe("late");
	});

	it("who spoke last is who published last: a reply drafted early, submitted late", () => {
		const node = reviewThread({ path: "a.ts" }, [
			said("rev", 0),
			threadComment({
				login: "drafter",
				text: "drafted",
				createdAt: at(1),
				publishedAt: at(30),
			}),
			said("octo-author", 10),
		]);
		expect(one(node)?.lastAuthor.login).toBe("drafter");
	});

	it("past 100 not paged in, who spoke last is the latest comment's author", () => {
		const node = reviewThread({ path: "a.ts" }, [said("rev", 1)]);
		node.comments.totalCount = 150;
		node.latest = {
			nodes: [
				{
					...said("octo-author", 50),
					author: { login: "octo-author", __typename: "User" },
				},
			],
		};
		expect(one(node)?.lastAuthor.login).toBe("octo-author");
		// As of a cutoff, the unlisted latest is past it: not counted.
		expect(one(node, { asOf: at(59) })?.lastAuthor.login).toBe("rev");
	});

	it("a bot PR author never joins the set", () => {
		const node = reviewThread({ path: "a.ts" }, [said("rev", 1)]);
		expect(one(node, { prAuthor: "app/dependabot" })?.attention).toEqual([]);
		expect(one(node, { prAuthor: "renovate[bot]" })?.attention).toEqual([]);
		expect(
			one(reviewThread({ path: "a.ts" }, [said("rev", 1), said("third", 2)]), {
				prAuthor: "app/dependabot",
			})?.attention,
		).toEqual(["rev"]);
	});

	it("past 100 not paged in, the latest comment still counts as the latest", () => {
		const node = reviewThread({ path: "a.ts" }, [said("rev", 1)]);
		node.comments.totalCount = 150;
		node.latest = {
			nodes: [
				{
					...said("octo-author", 50),
					author: { login: "octo-author", __typename: "User" },
				},
			],
		};
		expect(one(node)?.attention).toEqual(["rev"]);
	});
});

describe("mapComments", () => {
	const node = (
		comments: { id: string; login: string; bot?: boolean; at: string | null }[],
		extra: Record<string, unknown>[] = [],
	) => {
		const c = (x: (typeof comments)[number]) => ({
			id: x.id,
			author: { login: x.login, __typename: x.bot ? "Bot" : "User" },
			createdAt: x.at ?? "2026-01-03T23:00:00Z",
			publishedAt: x.at,
			state: x.at === null ? "PENDING" : "SUBMITTED",
		});
		return {
			summary: {
				id: "T1",
				comments: { totalCount: comments.length, nodes: comments.map(c) },
			},
			content: {
				id: "T1",
				comments: {
					totalCount: comments.length + extra.length,
					nodes: [
						...comments.map((x) => ({
							...c(x),
							body: `**${x.id}**`,
							bodyText: x.id,
							bodyHTML: `<p><strong>${x.id}</strong></p>`,
						})),
						...extra,
					],
				},
			},
		};
	};
	const thread = node([
		{ id: "c1", login: "rev", at: "2026-01-03T09:00:00Z" },
		{ id: "c2", login: "ci", bot: true, at: "2026-01-03T10:00:00Z" },
		{ id: "c3", login: "octo-author", at: "2026-01-03T12:00:00Z" },
		{ id: "c4", login: "Octo_Cat", at: null },
	]);

	it("gives every comment oldest first, a bot flagged, the pending one marked", () => {
		const comments = mapComments(thread.summary, thread.content).comments;
		expect(comments.map((c) => [c.id, c.author, c.bot, c.pending])).toEqual([
			["c1", "rev", false, false],
			["c2", "ci", true, false],
			["c3", "octo-author", false, false],
			["c4", "Octo_Cat", false, true],
		]);
		expect(comments[0]).toEqual({
			id: "c1",
			author: "rev",
			bot: false,
			avatarUrl: "",
			publishedAt: "2026-01-03T09:00:00Z",
			pending: false,
			html: "<p><strong>c1</strong></p>",
			body: "**c1**",
			text: "c1",
			editedAt: null,
			viewerCan: { update: false, delete: false },
			deleted: false,
		});
		expect(comments[3]?.publishedAt).toBeNull();
	});

	describe("edits and what the viewer may do", () => {
		/** `thread` with these fields on its comments' content, by index. */
		const withFields = (
			fields: Record<number, Record<string, unknown>>,
			t = thread,
		) => ({
			summary: t.summary,
			content: {
				...t.content,
				comments: {
					...t.content.comments,
					nodes: t.content.comments.nodes.map((n, i) => ({
						...n,
						...(fields[i] ?? {}),
					})),
				},
			},
		});
		const can = {
			viewerCanUpdate: true,
			viewerCanDelete: true,
			viewerDidAuthor: true,
		};

		it("maps lastEditedAt to editedAt, anyone's", () => {
			const t = withFields({ 0: { lastEditedAt: "2026-01-04T00:00:00Z" } });
			const [first, second] = mapComments(t.summary, t.content).comments;
			expect(first?.editedAt).toBe("2026-01-04T00:00:00Z");
			expect(second?.editedAt).toBeNull();
		});

		it("viewerCan from GitHub's viewerCanUpdate/Delete only where writes are on", () => {
			const t = withFields({
				0: can,
				1: { ...can, viewerCanDelete: false },
				// GitHub lets a maintainer, but it isn't the viewer's.
				2: { ...can, viewerDidAuthor: false },
				3: can,
			});
			const on = mapComments(t.summary, t.content, undefined, true).comments;
			expect(on.map((c) => c.viewerCan)).toEqual([
				{ update: true, delete: true },
				{ update: true, delete: false },
				{ update: false, delete: false },
				// Pending: both off, whatever GitHub says.
				{ update: false, delete: false },
			]);
			const off = mapComments(t.summary, t.content).comments;
			expect(off.every((c) => !c.viewerCan.update && !c.viewerCan.delete)).toBe(
				true,
			);
			const asOf = mapComments(
				t.summary,
				t.content,
				"2026-01-03T11:00:00Z",
				true,
			).comments;
			expect(asOf[0]?.viewerCan).toEqual({ update: false, delete: false });
		});

		it("an opener whose body is [deleted] is deleted, editable but not deleted again while replies follow; a reply saying so is not", () => {
			const t = withFields({
				0: { ...can, body: "  [deleted]\n" },
				1: { ...can, body: "[deleted]" },
			});
			const [first, second] = mapComments(
				t.summary,
				t.content,
				undefined,
				true,
			).comments;
			expect(first).toMatchObject({
				deleted: true,
				viewerCan: { update: true, delete: false },
			});
			expect(second).toMatchObject({
				deleted: false,
				viewerCan: { update: true, delete: true },
			});
			// Left alone (only pending comments after it): it may be deleted.
			const alone = withFields({
				0: { ...can, body: "[deleted]" },
				1: { publishedAt: null, state: "PENDING" },
				2: { publishedAt: null, state: "PENDING" },
			});
			expect(
				mapComments(alone.summary, alone.content, undefined, true).comments[0]
					?.viewerCan,
			).toEqual({ update: true, delete: true });
			const other = withFields({ 0: { body: "[deleted] or not" } });
			expect(
				mapComments(other.summary, other.content).comments[0]?.deleted,
			).toBe(false);
		});
	});

	it("as of a cutoff: only those published by then, none pending", () => {
		const { comments } = mapComments(
			thread.summary,
			thread.content,
			"2026-01-03T11:00:00Z",
		);
		expect(comments.map((c) => c.id)).toEqual(["c1", "c2"]);
	});

	it("leaves out a comment added after the summary: the count agrees", () => {
		const t = node(
			[{ id: "c1", login: "rev", at: "2026-01-03T09:00:00Z" }],
			[
				{
					id: "late",
					author: { login: "x", __typename: "User" },
					createdAt: "2026-01-04T00:00:00Z",
					publishedAt: "2026-01-04T00:00:00Z",
					state: "SUBMITTED",
					bodyText: "late",
				},
			],
		);
		const shown = mapComments(t.summary, t.content);
		expect(shown.comments.map((c) => c.id)).toEqual(["c1"]);
		expect(shown.missing).toBeUndefined();
	});

	it("counts the listed comments the content didn't bring (deleted since)", () => {
		const { summary, content } = thread;
		const gone = {
			...content,
			comments: {
				...content.comments,
				nodes: content.comments.nodes.filter((c) => c.id !== "c2"),
			},
		};
		const shown = mapComments(summary, gone);
		expect(shown.comments.map((c) => c.id)).toEqual(["c1", "c3", "c4"]);
		expect(shown.missing).toBe(1);
		// As of a cutoff, only those published by then are owed.
		expect(mapComments(summary, gone, "2026-01-03T09:30:00Z").missing).toBe(
			undefined,
		);
		expect(mapComments(summary, gone, "2026-01-03T10:30:00Z").missing).toBe(1);
	});
});

describe("what the viewer may write", () => {
	const node = (over: Record<string, unknown> = {}) =>
		reviewThread({ path: "a.ts", line: 1, ...over }, [
			threadComment({ login: "rev", text: "Hm" }),
		]);
	const can = (
		n: unknown,
		ctx: { writes?: boolean; asOf?: string } = { writes: true },
	) =>
		mapThreads([n], { prAuthor: "octo-author", viewer: "octo-cat", ...ctx })[0]
			?.viewerCan;

	it("passes on GitHub's viewerCan flags when writing is on", () => {
		expect(
			can(
				node({
					viewerCanReply: true,
					viewerCanResolve: false,
					viewerCanUnresolve: true,
				}),
			),
		).toEqual({ reply: true, resolve: false, unresolve: true });
	});

	it("is all false when writing is off, as of a cutoff, or GitHub didn't say", () => {
		const all = node({
			viewerCanReply: true,
			viewerCanResolve: true,
			viewerCanUnresolve: true,
		});
		const none = { reply: false, resolve: false, unresolve: false };
		expect(can(all, {})).toEqual(none);
		expect(can(all, { writes: false })).toEqual(none);
		expect(can(all, { writes: true, asOf: "2099-01-01T00:00:00Z" })).toEqual(
			none,
		);
		expect(can(node())).toEqual(none);
	});

	it("finds the viewer's pending review, linking the PR's files page", () => {
		const pendingBy = (login: string) => ({
			...graph(),
			reviews: [
				...graph().reviews,
				{ author: { login }, state: "PENDING", submittedAt: null },
			],
		});
		expect(mapOverview(view(), graph(), VIEWER).pendingReview).toBeNull();
		expect(mapOverview(view(), pendingBy("JDoe_Acme"), VIEWER)).toMatchObject({
			pendingReview: { url: "https://github.com/acme/widget/pull/12/files" },
		});
		// Its slug, as the session passes it.
		expect(
			mapOverview(view(), pendingBy("jdoe_acme"), "jdoe-acme").pendingReview,
		).not.toBeNull();
		// Someone else's (GitHub shows it only to them anyway), and never as of a cutoff.
		expect(
			mapOverview(view(), pendingBy("rev2"), VIEWER).pendingReview,
		).toBeNull();
		expect(
			mapOverview(
				view(),
				{ ...pendingBy("jdoe_acme"), checks: [] },
				VIEWER,
				"2099-01-01T00:00:00Z",
			).pendingReview,
		).toBeNull();
	});
});
