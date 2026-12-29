import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settleGh } from "../../test/settle-gh";
import {
	avatar40,
	fetchOverview,
	fetchPrMeta,
	fetchRuleReads,
	fetchThreadCommentPages,
	fetchThreadContents,
	fetchThreadSummaries,
	GhAbortedError,
	GhError,
	ghIdle,
	joinEnds,
	onlyMissingNodes,
	parsePrArg,
	runGh,
	slugify,
} from "./gh";

describe("parsePrArg", () => {
	it.each([
		[
			"https://github.com/Acme/Widget/pull/12",
			{ owner: "Acme", repo: "Widget", number: 12 },
		],
		[
			"https://github.com/Acme/Widget/pull/12/",
			{ owner: "Acme", repo: "Widget", number: 12 },
		],
		[
			"https://github.com/Acme/Widget/pull/12/files",
			{ owner: "Acme", repo: "Widget", number: 12 },
		],
		[
			"http://www.github.com/a-b/c.d_e/pull/7?diff=split#x",
			{ owner: "a-b", repo: "c.d_e", number: 7 },
		],
		["  acme/widget#12 ", { owner: "acme", repo: "widget", number: 12 }],
		["a-b/c.d#1", { owner: "a-b", repo: "c.d", number: 1 }],
		["12", { number: 12 }],
	])("parsePrArg(%s)", (arg, expected) => {
		expect(parsePrArg(arg)).toEqual(expected);
	});

	it.each([
		"main",
		"",
		"0",
		"acme/widget",
		"https://gitlab.com/a/b/pull/1",
		"https://github.com/a/b/issues/1",
		"-5",
		"1.5",
		"99999999999999999999",
		"../x#1",
		"-x/y#1",
		"x/.#1",
		"x/..#1",
		"acme/widget#2147483648",
		"a_b/c#1",
		"https://github.com/../x/pull/1",
	])("rejects %j", (arg) => {
		expect(() => parsePrArg(arg)).toThrow(GhError);
	});

	it("names the input in the error", () => {
		expect(() => parsePrArg("main")).toThrow(
			"Not a PR: main. Use a PR URL, owner/repo#123 or a number",
		);
	});
});

describe("slugify", () => {
	it("slugifies logins", () => {
		expect(slugify("Dan_O.Riyan")).toBe("dan-o-riyan");
	});
	it("caps at 64 characters", () => {
		expect(slugify("a".repeat(100))).toHaveLength(64);
	});
});

describe("runGh", () => {
	it("reports a missing gh binary", async () => {
		const saved = process.env.PATH;
		// Replacing PATH drops the real gh trap too; safe here only because a
		// gh that can't start runs no follow-up (no logged-out check).
		process.env.PATH = "/nonexistent-dir";
		try {
			await expect(runGh(["auth", "status"])).rejects.toThrow(
				"gh is not installed. Install it from https://cli.github.com",
			);
		} finally {
			process.env.PATH = saved;
		}
	});
});

/**
 * A tiny fake `gh` on PATH. Behaviour comes from env vars:
 * FAKE_AUTH=out (auth status fails logged out), FAKE_AUTH=net (fails offline),
 * FAKE_AUTH_SLEEP (auth status answers after that long, then logs "auth answered"),
 * FAKE_HOLD (a path: every call waits until it exists, or its parent is gone),
 * FAKE_PRVIEW_ERR / FAKE_GQL_ERR (stderr of a failing call), FAKE_VIEW (stdout
 * of `pr view`), FAKE_GQL_DIR (dir with <connection>-<page>.json responses,
 * and overview-1.json for the overview's one query).
 * Every call's arguments are appended to FAKE_LOG.
 */
const FAKE_GH = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
[ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"
[ -n "$FAKE_HOLD" ] && while [ ! -e "$FAKE_HOLD" ] && kill -0 $PPID 2>/dev/null; do sleep 0.05; done
case "$1 $2" in
"auth status")
  [ -n "$FAKE_AUTH_SLEEP" ] && { sleep "$FAKE_AUTH_SLEEP"; echo "auth answered" >> "$FAKE_LOG"; }
  [ "$FAKE_AUTH" = out ] && { echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2; exit 1; }
  [ "$FAKE_AUTH" = net ] && { echo "error connecting to api.github.com" >&2; exit 1; }
  exit 0 ;;
"pr view")
  [ -n "$FAKE_PRVIEW_ERR" ] && { printf '%s\\n' "$FAKE_PRVIEW_ERR" >&2; exit 1; }
  printf '%s' "$FAKE_VIEW"; exit 0 ;;
"api graphql")
  [ -n "$FAKE_GQL_ERR" ] && { printf '%s\\n' "$FAKE_GQL_ERR" >&2; exit 1; }
  case "$*" in *"node(id:"*) c=pages-$(printf '%s' "$*" | sed -n 's/.*after: "\\([^"]*\\)".*/\\1/p');;
  *"nodes(ids:"*) c=content;; *"query PrOverview("*) c=overview;; *"reviewThreads(last"*) c=reviewThreadsLast;; *"reviewThreads("*) c=reviewThreads;; *"comments(first: 100, after"*) c=comments;; *) c=reviews;; esac
  case "$*" in *endCursor=*) p=2;; *) p=1;; esac
  cat "$FAKE_GQL_DIR/$c-$p.json" || exit 1; exit 0 ;;
esac
echo "unexpected: $*" >&2; exit 2
`;

describe("runGh with a fake gh", () => {
	let dir: string;
	const saved: Record<string, string | undefined> = {};
	const setEnv = (vars: Record<string, string>) => {
		for (const [k, v] of Object.entries(vars)) {
			if (!(k in saved)) saved[k] = process.env[k];
			process.env[k] = v;
		}
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
		const bin = join(dir, "gh");
		writeFileSync(bin, FAKE_GH);
		chmodSync(bin, 0o755);
		setEnv({
			// The real gh trap (test/real-gh-trap.ts) stays behind the fake.
			PATH: `${dir}:${process.env.PATH ?? ""}`,
			FAKE_LOG: join(dir, "log"),
			FAKE_AUTH: "",
			FAKE_PRVIEW_ERR: "",
			FAKE_GQL_ERR: "",
		});
		writeFileSync(join(dir, "log"), "");
	});

	afterEach(async () => {
		// A failed read's sibling calls end on this fake gh, not the real one.
		try {
			writeFileSync(join(dir, "released"), "");
			await settleGh();
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	const ref = { owner: "Acme", repo: "Widget", number: 12 };
	const log = () => readFileSync(join(dir, "log"), "utf8");

	it("reports a logged out gh", async () => {
		setEnv({
			FAKE_AUTH: "out",
			FAKE_PRVIEW_ERR:
				"gh: To get started with GitHub CLI, please run:  gh auth login",
		});
		await expect(fetchPrMeta(ref)).rejects.toThrow(
			new GhError("gh is not logged in. Run: gh auth login"),
		);
		await expect(runGh(["auth", "status"])).rejects.toThrow(
			"gh is not logged in. Run: gh auth login",
		);
	});

	it("checks the active account on the right host, not every account", async () => {
		setEnv({
			GH_HOST: "ghe.example.com",
			FAKE_PRVIEW_ERR: "boom",
			FAKE_AUTH: "out",
		});
		await expect(fetchPrMeta(ref)).rejects.toThrow("gh is not logged in");
		expect(log()).toContain("auth status --active --hostname ghe.example.com");
	});

	it("checks the login with the gh and account the call started with", async () => {
		// A test fixture restoring PATH, or the reviewer switching accounts,
		// while a failed call is about to run its logged-out check.
		setEnv({ FAKE_PRVIEW_ERR: "boom", FAKE_AUTH: "out", GH_HOST: "" });
		const other = mkdtempSync(join(tmpdir(), "other-gh-"));
		writeFileSync(join(other, "gh"), FAKE_GH);
		chmodSync(join(other, "gh"), 0o755);
		try {
			const call = runGh(["pr", "view", "12"]);
			setEnv({
				PATH: `${other}:${saved.PATH ?? ""}`,
				FAKE_LOG: join(other, "log"),
				FAKE_AUTH: "",
				GH_HOST: "other.example.com",
			});
			await expect(call).rejects.toThrow("gh is not logged in");
			expect(log()).toBe(
				"pr view 12\nauth status --active --hostname github.com\n",
			);
			expect(existsSync(join(other, "log"))).toBe(false);
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	it("ghIdle waits for a call's logged-out check, not just its first gh", async () => {
		// The check answers well after the first gh: only a ghIdle that waits
		// for it sees "auth answered".
		setEnv({ FAKE_PRVIEW_ERR: "boom", FAKE_AUTH_SLEEP: "0.5", GH_HOST: "" });
		const call = runGh(["pr", "view", "12"]).catch((e: Error) => e.message);
		await ghIdle();
		expect(log()).toBe(
			"pr view 12\nauth status --active --hostname github.com\nauth answered\n",
		);
		await expect(call).resolves.toBe("boom");
	});

	it("a bounded ghIdle names the gh calls still running", async () => {
		setEnv({ FAKE_SLEEP: "1", FAKE_VIEW: "{}" });
		const call = runGh(["pr", "view", "12"]);
		await expect(ghIdle(50)).rejects.toThrow(
			"gh calls still running after 0.05 s:\ngh pr view 12",
		);
		await call;
	});

	it("ghIdle counts the verdict's rule reads (REST answers, not runGh)", async () => {
		setEnv({ FAKE_SLEEP: "1" });
		const reads = fetchRuleReads(ref, "main");
		await expect(ghIdle(50)).rejects.toThrow(
			/gh calls still running after 0\.05 s:\ngh api repos\/Acme\/Widget\/branches\/main/,
		);
		// The fake knows no REST path: each read is GitHub's refusal.
		expect((await reads).branch.ok).toBe(false);
	});

	it("does not call an offline failure 'not logged in'", async () => {
		setEnv({
			FAKE_AUTH: "net",
			FAKE_PRVIEW_ERR: "error connecting to api.github.com\nsecond line",
		});
		await expect(fetchPrMeta(ref)).rejects.toThrow(
			new GhError("GitHub is unreachable (error connecting to api.github.com)"),
		);
	});

	it("maps a missing PR to a one-line message", async () => {
		setEnv({
			FAKE_PRVIEW_ERR:
				"GraphQL: Could not resolve to a PullRequest with the number of 12. (repository.pullRequest)",
		});
		await expect(fetchPrMeta(ref)).rejects.toThrow(
			new GhError("PR Acme/Widget#12 not found"),
		);
	});

	it("maps a missing PR the same way when the GraphQL call fails first", async () => {
		setEnv({
			FAKE_VIEW: readFileSync("test/fixtures/gh/pr-view.json", "utf8"),
			FAKE_GQL_ERR:
				"GraphQL: Could not resolve to a PullRequest with the number of 12.",
		});
		await expect(fetchOverview(ref, "me")).rejects.toThrow(
			new GhError("PR Acme/Widget#12 not found"),
		);
	});

	it("passes any other failure through as gh's first stderr line", async () => {
		setEnv({ FAKE_PRVIEW_ERR: "HTTP 418: I'm a teapot\nmore detail" });
		await expect(fetchPrMeta(ref)).rejects.toThrow(
			new GhError("HTTP 418: I'm a teapot"),
		);
	});

	it("names a 5xx that a retry didn't fix as GitHub unavailable (CAR-547)", async () => {
		setEnv({ FAKE_PRVIEW_ERR: "HTTP 502: Bad Gateway\nmore detail" });
		await expect(fetchPrMeta(ref)).rejects.toThrow(
			new GhError("GitHub is unavailable (HTTP 502)"),
		);
		expect(log().match(/^pr view/gm)).toHaveLength(2);
	});

	it("takes canonical owner/repo from the PR url", async () => {
		setEnv({
			FAKE_VIEW: JSON.stringify({
				number: 12,
				title: "t",
				url: "https://github.com/acme/widget/pull/12",
				state: "OPEN",
				baseRefName: "main",
				headRefName: "f",
				headRefOid: "abc",
				headRepository: { name: "widget" },
				headRepositoryOwner: { login: "fork" },
			}),
		});
		const meta = await fetchPrMeta({
			owner: "ACME",
			repo: "Widget",
			number: 12,
		});
		expect(meta).toMatchObject({
			owner: "acme",
			repo: "widget",
			headRepo: "fork/widget",
			headOid: "abc",
		});
	});

	it("reads the preset marker from the body, never keeping the body (CAR-334)", async () => {
		const view = {
			number: 12,
			title: "t",
			url: "https://github.com/acme/widget/pull/12",
			state: "OPEN",
			baseRefName: "main",
			headRefName: "f",
			headRefOid: "abc",
		};
		setEnv({
			FAKE_VIEW: JSON.stringify({
				...view,
				body: "hi\n<!-- crb-preset: crb-preset/x -->",
			}),
		});
		const meta = await fetchPrMeta(ref);
		expect(meta.preset).toEqual({ name: "crb-preset/x" });
		expect(JSON.stringify(meta)).not.toContain("hi");
		setEnv({ FAKE_VIEW: JSON.stringify(view) });
		expect((await fetchPrMeta(ref)).preset).toBeUndefined();
		// The view has no head repository: a deleted fork's PR (CAR-334 R2).
		expect((await fetchPrMeta(ref)).headRepoGone).toBe(true);
		expect(log()).toContain("body");
	});

	it("reads when a merged or closed PR ended, and who merged it (CAR-527)", async () => {
		const view = {
			number: 12,
			title: "t",
			url: "https://github.com/acme/widget/pull/12",
			baseRefName: "main",
			headRefName: "f",
			headRefOid: "abc",
			closedAt: "2026-12-01T10:00:05Z",
		};
		const read = async (more: Record<string, unknown>) => {
			setEnv({ FAKE_VIEW: JSON.stringify({ ...view, ...more }) });
			const { endedAt, mergedBy } = await fetchPrMeta(ref);
			return { endedAt, mergedBy };
		};
		expect(
			await read({
				state: "MERGED",
				mergedAt: "2026-12-01T10:00:00Z",
				mergedBy: { login: "maintainer" },
			}),
		).toEqual({ endedAt: "2026-12-01T10:00:00Z", mergedBy: "maintainer" });
		expect(log()).toContain("mergedAt,mergedBy,closedAt");
		// Closed: when it closed; nobody merged it.
		expect(await read({ state: "CLOSED", mergedBy: { login: "x" } })).toEqual({
			endedAt: "2026-12-01T10:00:05Z",
			mergedBy: undefined,
		});
		// Open: none, whatever GitHub says.
		expect(
			await read({ state: "OPEN", mergedAt: "2026-12-01T10:00:00Z" }),
		).toEqual({ endedAt: undefined, mergedBy: undefined });
		// Neither given, or not a date: none.
		expect(
			await read({
				state: "MERGED",
				mergedAt: "soon",
				closedAt: null,
				mergedBy: null,
			}),
		).toEqual({ endedAt: undefined, mergedBy: undefined });
	});

	it("rejects a PR url with an unsafe owner", async () => {
		setEnv({
			FAKE_VIEW: JSON.stringify({
				number: 12,
				url: "https://github.com/../widget/pull/12",
				state: "OPEN",
				baseRefName: "main",
				headRefName: "f",
				headRefOid: "abc",
			}),
		});
		await expect(fetchPrMeta(ref)).rejects.toThrow(GhError);
	});

	/** The overview query's answer (overviewQuery): an empty PR with `over`. */
	const overviewAnswer = (over: Record<string, unknown> = {}) => {
		const none = {
			totalCount: 0,
			pageInfo: { hasNextPage: false, endCursor: null },
			nodes: [],
		};
		return JSON.stringify({
			data: {
				repository: {
					pullRequest: {
						number: 12,
						title: "T",
						url: "https://github.com/Acme/Widget/pull/12",
						author: { login: "octo-author", __typename: "User" },
						body: "",
						bodyHTML: "",
						state: "OPEN",
						reviewRequests: { nodes: [] },
						comments: none,
						commentsLast: none,
						reviews: none,
						reviewsLast: none,
						headCommit: { nodes: [] },
						...over,
					},
				},
			},
		});
	};

	it("follows pagination for review threads", async () => {
		const page = (nodes: unknown[], next: boolean) => ({
			pageInfo: { hasNextPage: next, endCursor: "c1" },
			nodes,
		});
		const thread = (path: string) => ({
			isResolved: false,
			isOutdated: false,
			path,
			line: 1,
			first: {
				nodes: [
					{
						author: { login: "a", __typename: "User" },
						bodyText: "b",
						bodyHTML: "<p>b</p>",
						createdAt: "",
					},
				],
			},
			comments: {
				totalCount: 1,
				nodes: [{ author: { login: "a", __typename: "User" } }],
			},
		});
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		writeFileSync(
			join(gql, "reviewThreads-1.json"),
			JSON.stringify({
				data: {
					repository: {
						pullRequest: { reviewThreads: page([thread("one.ts")], true) },
					},
				},
			}),
		);
		writeFileSync(
			join(gql, "reviewThreads-2.json"),
			JSON.stringify({
				data: {
					repository: {
						pullRequest: { reviewThreads: page([thread("two.ts")], false) },
					},
				},
			}),
		);
		writeFileSync(
			join(gql, "overview-1.json"),
			overviewAnswer({ bodyHTML: "<p>Hi</p>" }),
		);
		setEnv({ FAKE_GQL_DIR: gql });
		const o = await fetchOverview(ref, "me");
		expect(o.bodyHtml).toBe("<p>Hi</p>");
		// The overview reads no threads: they come apart.
		expect(log()).not.toContain("reviewThreads");
		const nodes = await fetchThreadSummaries(ref);
		expect(nodes.map((t) => (t as { path: string }).path)).toEqual([
			"one.ts",
			"two.ts",
		]);
		// One overview query; the threads' last page asked for alongside the
		// first (it had no answer here), then the second page.
		expect(log().match(/query PrOverview\(/g)).toHaveLength(1);
		expect(log().match(/reviewThreads\(first: 100, after/g)).toHaveLength(2);
		expect(log().match(/reviewThreads\(last: 100\)/g)).toHaveLength(1);
		// A summary: no comment's text or hunk (threadContents), the opener's
		// author, time and commit; the latest one's author and time; authors
		// and times for the rest, with where to page on from.
		expect(log()).toContain(
			"id isResolved isOutdated path subjectType line originalLine startLine originalStartLine diffSide startDiffSide headOf: pullRequest { headRefOid } viewerCanReply viewerCanResolve viewerCanUnresolve first: comments(first: 1) { nodes { id databaseId author { login __typename avatarUrl(size: 40) } createdAt publishedAt state originalCommit { oid } } }",
		);
		expect(log()).not.toContain("bodyText");
		expect(log()).toContain(
			"latest: comments(last: 1) { nodes { author { login __typename avatarUrl(size: 40) } createdAt publishedAt state } }",
		);
		expect(log()).toContain(
			"comments(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { id author { login __typename avatarUrl(size: 40) } createdAt publishedAt state } }",
		);
	});

	it("reads up to 199 threads in one round trip: the first and last pages together, overlapping", async () => {
		const page = (paths: string[], next: boolean) => ({
			totalCount: 3,
			pageInfo: { hasNextPage: next, endCursor: "c1" },
			nodes: paths.map((path) => ({
				id: path,
				path,
				line: 1,
				first: { nodes: [{ author: { login: "a" }, createdAt: "" }] },
				comments: { totalCount: 1, nodes: [] },
			})),
		});
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		const answer = (conn: unknown) =>
			JSON.stringify({
				data: { repository: { pullRequest: { reviewThreads: conn } } },
			});
		writeFileSync(
			join(gql, "reviewThreads-1.json"),
			answer(page(["a", "b"], true)),
		);
		// The last page overlaps the first by one thread.
		writeFileSync(
			join(gql, "reviewThreadsLast-1.json"),
			answer(page(["b", "c"], false)),
		);
		setEnv({ FAKE_GQL_DIR: gql });
		const nodes = await fetchThreadSummaries(ref);
		expect(nodes.map((t) => (t as { path: string }).path)).toEqual([
			"a",
			"b",
			"c",
		]);
		expect(log().match(/^api graphql/gm)).toHaveLength(2);
		expect(log()).not.toContain("endCursor=");
	});

	it("reads the overview in one call: up to 199 comments and reviews, the rest paged on", async () => {
		const review = (i: number) => ({
			id: `R${i}`,
			author: { login: `rev${i}`, __typename: "User" },
			state: "COMMENTED",
			submittedAt: `2026-01-03T10:${String(i % 60).padStart(2, "0")}:00Z`,
		});
		const comment = (i: number) => ({
			id: `C${i}`,
			author: { login: `c${i}`, __typename: "User" },
			createdAt: "2026-01-03T10:00:00Z",
		});
		const ends = (all: unknown[]) => ({
			first: {
				totalCount: all.length,
				pageInfo: { hasNextPage: all.length > 100, endCursor: "c100" },
				nodes: all.slice(0, 100),
			},
			last: {
				totalCount: all.length,
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: all.slice(Math.max(0, all.length - 100)),
			},
		});
		const reviews = ends(Array.from({ length: 150 }, (_, i) => review(i)));
		// 250 comments: the two ends don't meet, so the pages after the
		// first are read in turn.
		const all = Array.from({ length: 250 }, (_, i) => comment(i));
		const comments = ends(all);
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		writeFileSync(
			join(gql, "overview-1.json"),
			overviewAnswer({
				comments: comments.first,
				commentsLast: comments.last,
				reviews: reviews.first,
				reviewsLast: reviews.last,
			}),
		);
		writeFileSync(
			join(gql, "comments-2.json"),
			JSON.stringify({
				data: {
					repository: {
						pullRequest: {
							comments: {
								totalCount: 250,
								pageInfo: { hasNextPage: false, endCursor: null },
								nodes: all.slice(100),
							},
						},
					},
				},
			}),
		);
		setEnv({ FAKE_GQL_DIR: gql });
		const o = await fetchOverview(ref, "me");
		expect(o.reviews).toHaveLength(150);
		expect(o.commenters).toHaveLength(250);
		// What it asks for: every field the overview maps, and the comments'
		// and reviews' ids (without them the ends never join).
		expect(log()).toContain(
			"number title url author { login __typename } body bodyHTML state isDraft createdAt updatedAt baseRefName headRefName mergeable",
		);
		expect(log()).toContain(
			"reviewRequests(first: 100) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name slug } } } }",
		);
		for (const alias of ["comments", "commentsLast"]) {
			expect(log()).toMatch(
				new RegExp(
					`${alias}: comments\\((first|last): 100\\) \\{ totalCount pageInfo \\{ hasNextPage endCursor \\} nodes \\{ id author \\{ login __typename \\} createdAt \\}`,
				),
			);
		}
		for (const alias of ["reviews", "reviewsLast"]) {
			expect(log()).toMatch(
				new RegExp(
					`${alias}: reviews\\((first|last): 100\\) \\{ totalCount pageInfo \\{ hasNextPage endCursor \\} nodes \\{ id author \\{ login __typename \\} state submittedAt url commit \\{ oid \\} \\}`,
				),
			);
		}
		// The overview's own query, then the comments from their cursor.
		expect(log().match(/^api graphql/gm)).toHaveLength(2);
		expect(log()).toContain("endCursor=c100");
		expect(log()).not.toContain("reviews(first: 100, after");
	});

	it("reads threads' content by id, fifty a query, all at once, and only well-formed ids", async () => {
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		writeFileSync(
			join(gql, "content-1.json"),
			JSON.stringify({
				data: {
					nodes: [
						{ id: "T0", first: { nodes: [{ bodyHTML: "<p>zero</p>" }] } },
						null,
					],
				},
			}),
		);
		setEnv({ FAKE_GQL_DIR: gql });
		const ids = [
			...Array.from({ length: 120 }, (_, i) => `T${i}`),
			'x"]) { evil }',
		];
		const found = await fetchThreadContents(ids);
		expect(found.get("T0")).toMatchObject({ id: "T0" });
		const queries = log()
			.split("\n")
			.filter((l) => l.includes("nodes(ids:"));
		expect(queries).toHaveLength(3);
		expect(queries[0]?.match(/"T\d+"/g)).toHaveLength(50);
		expect(log()).not.toContain("evil");
	});

	it("pages threads' comments past 100: every long thread in one query a round, from its cursor", async () => {
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		const comment = (id: string) => ({
			id,
			author: { login: id, __typename: "User" },
		});
		const page = (nodes: unknown[], next: string | null) =>
			JSON.stringify({
				data: {
					t0: {
						comments: {
							pageInfo: { hasNextPage: next !== null, endCursor: next },
							nodes: nodes.map((n, i) => comment(`${n}${i}`)),
						},
					},
					// Deleted since its first page was read.
					t1: null,
				},
			});
		writeFileSync(
			join(gql, "pages-c100-1.json"),
			page(Array(100).fill("a"), "c200"),
		);
		writeFileSync(join(gql, "pages-c200-1.json"), page(["b", "b"], null));
		setEnv({ FAKE_GQL_DIR: gql });
		const found = await fetchThreadCommentPages(
			["T1", "T2", 'x"]) { evil }'],
			"id author { login __typename }",
			{},
			new Map([
				["T1", "c100"],
				["T2", "c100"],
			]),
		);
		expect(found.get("T1")?.map((c) => (c as { id: string }).id)).toEqual([
			...Array.from({ length: 100 }, (_, i) => `a${i}`),
			"b0",
			"b1",
		]);
		// Deleted while paged: gone, never cut short.
		expect(found.get("T2")).toBeNull();
		const queries = log()
			.split("\n")
			.filter((l) => l.includes("node(id:"));
		// Both threads in the first round's query, one in the second.
		expect(queries).toHaveLength(2);
		expect(queries[0]).toContain(
			't0: node(id: "T1") { ... on PullRequestReviewThread { comments(first: 100, after: "c100") { pageInfo { hasNextPage endCursor } nodes { id author { login __typename } } } } } t1: node(id: "T2")',
		);
		expect(queries[1]).toContain('after: "c200"');
		expect(queries[1]).not.toContain("T2");
		expect(log()).not.toContain("evil");
	});

	it("reads a long thread's comments to the end with its content", async () => {
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		const c = (id: string) => ({ id, bodyHTML: `<p>${id}</p>` });
		writeFileSync(
			join(gql, "content-1.json"),
			JSON.stringify({
				data: {
					nodes: [
						{
							id: "T1",
							comments: {
								totalCount: 3,
								pageInfo: { hasNextPage: true, endCursor: "c2" },
								nodes: [c("one"), c("two")],
							},
						},
					],
				},
			}),
		);
		writeFileSync(
			join(gql, "pages-c2-1.json"),
			JSON.stringify({
				data: {
					t0: {
						comments: {
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [c("three")],
						},
					},
				},
			}),
		);
		setEnv({ FAKE_GQL_DIR: gql });
		const found = await fetchThreadContents(["T1"]);
		const node = found.get("T1") as {
			comments: { totalCount: number; nodes: { id: string }[] };
		};
		expect(node.comments.totalCount).toBe(3);
		expect(node.comments.nodes.map((n) => n.id)).toEqual([
			"one",
			"two",
			"three",
		]);
		expect(log()).toContain("body bodyText bodyHTML diffHunk");
	});

	it("a thread deleted while its comments are paged is gone, not cut short", async () => {
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		writeFileSync(
			join(gql, "content-1.json"),
			JSON.stringify({
				data: {
					nodes: [
						{
							id: "T1",
							comments: {
								totalCount: 3,
								pageInfo: { hasNextPage: true, endCursor: "c2" },
								nodes: [{ id: "one" }, { id: "two" }],
							},
						},
					],
				},
			}),
		);
		writeFileSync(
			join(gql, "pages-c2-1.json"),
			JSON.stringify({ data: { t0: null } }),
		);
		setEnv({ FAKE_GQL_DIR: gql });
		const found = await fetchThreadContents(["T1"]);
		expect(found.has("T1")).toBe(true);
		expect(found.get("T1")).toBeNull();
	});

	it("names the read that took too long, and stops a read that is aborted", async () => {
		// gh answers only once released (afterEach): a read that waited for
		// it, rather than stopping, fails on the test's timeout.
		setEnv({ FAKE_HOLD: join(dir, "released") });
		await expect(
			runGh(["api", "graphql"], { timeoutMs: 200, what: "the review threads" }),
		).rejects.toThrow(
			"GitHub took longer than 0.2 s to answer for the review threads",
		);
		const stop = new AbortController();
		const read = runGh(["api", "graphql"], { signal: stop.signal });
		setTimeout(() => stop.abort(), 100);
		await expect(read).rejects.toBeInstanceOf(GhAbortedError);
		// Once aborted, gh isn't started at all.
		const before = log();
		await expect(
			runGh(["api", "graphql"], { signal: stop.signal }),
		).rejects.toBeInstanceOf(GhAbortedError);
		expect(log()).toBe(before);
	});

	it("maps any author but a user to gh's app/<name>, and fails rather than show fewer checks", async () => {
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		const head = "a".repeat(40);
		const checks = (pageInfo: unknown) => ({
			headCommit: {
				nodes: [
					{
						commit: {
							oid: head,
							statusCheckRollup: {
								contexts: {
									pageInfo,
									nodes: [
										{
											__typename: "StatusContext",
											context: "ci",
											state: "SUCCESS",
										},
									],
								},
							},
						},
					},
				],
			},
		});
		writeFileSync(
			join(gql, "overview-1.json"),
			overviewAnswer({
				author: { login: "dependabot", __typename: "Bot" },
				...checks({ hasNextPage: false, endCursor: null }),
			}),
		);
		setEnv({ FAKE_GQL_DIR: gql });
		const o = await fetchOverview(ref, "me");
		expect(o.author).toBe("app/dependabot");
		expect(o.checks).toEqual([{ name: "ci", status: "passing" }]);
		// Any author but a user, as gh: a mannequin, an organization.
		for (const __typename of ["Mannequin", "Organization"]) {
			writeFileSync(
				join(gql, "overview-1.json"),
				overviewAnswer({ author: { login: "old-acct", __typename } }),
			);
			expect((await fetchOverview(ref, "me")).author).toBe("app/old-acct");
		}
		// A user stays as is.
		writeFileSync(
			join(gql, "overview-1.json"),
			overviewAnswer({ author: { login: "octo", __typename: "User" } }),
		);
		expect((await fetchOverview(ref, "me")).author).toBe("octo");
		// More checks, but no cursor to read on from.
		writeFileSync(
			join(gql, "overview-1.json"),
			overviewAnswer(checks({ hasNextPage: true, endCursor: null })),
		);
		await expect(fetchOverview(ref, "me")).rejects.toThrow(
			"Too many checks to read for this commit",
		);
		// No rollup field at all: not "no checks".
		writeFileSync(
			join(gql, "overview-1.json"),
			overviewAnswer({
				headCommit: { nodes: [{ commit: { oid: head } }] },
			}),
		);
		await expect(fetchOverview(ref, "me")).rejects.toThrow(
			"unexpected response for the checks",
		);
	});

	it("fails rather than show an empty description when bodyHTML is missing", async () => {
		const gql = join(dir, "gql");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(gql);
		writeFileSync(
			join(gql, "overview-1.json"),
			overviewAnswer({ bodyHTML: undefined }),
		);
		setEnv({ FAKE_GQL_DIR: gql });
		await expect(fetchOverview(ref, "me")).rejects.toThrow(
			"unexpected response for the PR body",
		);
	});
});

describe("joinEnds", () => {
	const page = (ids: string[], total: number | null) => ({
		nodes: ids.map((id) => ({ id })),
		next: "c",
		total,
	});
	const ids = (nodes: unknown[] | null) =>
		nodes?.map((n) => (n as { id: string }).id) ?? null;

	it("joins the first and last pages when they overlap and cover the connection", () => {
		expect(ids(joinEnds(page(["a", "b"], 3), page(["b", "c"], 3)))).toEqual([
			"a",
			"b",
			"c",
		]);
		const t = (from: number, to: number) =>
			Array.from({ length: to - from }, (_, i) => `t${from + i}`);
		expect(ids(joinEnds(page(t(0, 100), 199), page(t(99, 199), 199)))).toEqual(
			t(0, 199),
		);
	});

	it("refuses two pages that just meet: nothing shows the list didn't shift between them", () => {
		const t = (from: number, to: number) =>
			Array.from({ length: to - from }, (_, i) => `t${from + i}`);
		// 200 threads, read as they are: no overlap to check, so not joined.
		expect(joinEnds(page(t(0, 100), 200), page(t(100, 200), 200))).toBeNull();
		// t50 deleted and t200 added between the reads: same total, and joining
		// would silently drop t100.
		expect(joinEnds(page(t(0, 100), 200), page(t(101, 201), 200))).toBeNull();
		expect(joinEnds(page(["a", "b"], 4), page(["c", "d"], 4))).toBeNull();
	});

	it("refuses an overlap without ids", () => {
		const bare = (n: number, total: number) => ({
			nodes: Array.from({ length: n }, () => ({})),
			next: "c",
			total,
		});
		expect(joinEnds(bare(2, 3), bare(2, 3))).toBeNull();
	});

	it("refuses a gap, a changed total, an unknown total or a mismatched overlap", () => {
		expect(joinEnds(page(["a", "b"], 5), page(["d", "e"], 5))).toBeNull();
		expect(joinEnds(page(["a", "b"], 3), page(["b", "c"], 4))).toBeNull();
		expect(joinEnds(page(["a", "b"], null), page(["b", "c"], null))).toBeNull();
		expect(joinEnds(page(["a", "b"], 3), page(["x", "c"], 3))).toBeNull();
		expect(joinEnds(page(["a", "b", "c"], 2), page(["b", "c"], 2))).toBeNull();
	});
});

describe("onlyMissingNodes", () => {
	const answer = (errors: unknown[], data: unknown = { nodes: [null] }) =>
		JSON.stringify({ data, errors });
	const missing = (path: unknown[]) => ({
		type: "NOT_FOUND",
		path,
		message: "Could not resolve to a node",
	});

	it("takes data whose every error is a nodes entry GitHub doesn't have", () => {
		expect(onlyMissingNodes(answer([missing(["nodes", 0])]))).toBe(true);
		expect(
			onlyMissingNodes(answer([missing(["nodes", 0]), missing(["nodes", 2])])),
		).toBe(true);
	});

	it("refuses any other failure", () => {
		expect(onlyMissingNodes(answer([]))).toBe(false);
		expect(
			onlyMissingNodes(answer([{ type: "FORBIDDEN", path: ["nodes", 0] }])),
		).toBe(false);
		expect(onlyMissingNodes(answer([missing(["repository"])]))).toBe(false);
		// Inside a node that came back: a real failure, not a missing thread.
		expect(
			onlyMissingNodes(answer([missing(["nodes", 0, "first", "nodes", 0])])),
		).toBe(false);
		expect(onlyMissingNodes(answer([missing(["nodes", "0"])]))).toBe(false);
		expect(onlyMissingNodes(answer([missing(["nodes"])]))).toBe(false);
		expect(onlyMissingNodes(answer([missing(["nodes", 0])], null))).toBe(false);
		expect(onlyMissingNodes("gh: not json")).toBe(false);
	});
});

describe("avatar40", () => {
	it("asks REST's avatar for 40px, like GraphQL's avatarUrl(size: 40)", () => {
		expect(avatar40("https://avatars.githubusercontent.com/u/9?v=4")).toBe(
			"https://avatars.githubusercontent.com/u/9?v=4&s=40",
		);
		expect(avatar40("")).toBe("");
		expect(avatar40("not a url")).toBe("");
	});
});
