import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	type ClientRequest,
	get as httpGet,
	type IncomingMessage,
	request,
} from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
} from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { quietFor } from "../../test/sleep";
import {
	AGENT_ENV_MASK,
	type AgentStatus,
	type AgentThread,
} from "../shared/agent";
import { IMAGE_MAX_BYTES } from "../shared/imageTypes";
import { MERMAID_MAX_BYTES } from "../shared/mermaidPath";
import { DEFAULT_QUESTIONS } from "../shared/quickQuestions";
import type {
	CommentsView,
	DiffLine,
	HunksBatch,
	ReviewThread,
	ReviewView,
	SessionInfo,
} from "../shared/types";
import { trackedRequests } from "./activity";
import { agentsDir } from "./agent/checkout";
import { AgentHost, agentConfigSaveCount, setServerMcp } from "./agent/host";
import { ACP_ON_FILE } from "./agent/join";
import { forgetLatestSkills, noteLatestSkills } from "./agent/latestSkills";
import { buildApp, prTitle, withPrTitle } from "./app";
import { clonePath } from "./clone";
import { GitError, gitChildren } from "./git";
import type { HomeService } from "./home/homeService";
import { SessionRegistry } from "./registry";
import { ThreadPlacer } from "./rereview/threads";
import { newEvent } from "./review/events";
import { RefStore } from "./review/refStore";
import { PLACING_FAILURE_KEPT_MS, Session, STREAM_MIN_BYTES } from "./session";
import { onSpawn } from "./spawnWatch";
import { TEST_HOOK_HEADER } from "./testHooks";
import { BOOT_ID, BUILD, VERSION_HEADER } from "./version";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

describe("API", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;
	/** A review route's path for review `of` (this test's by default). */
	const r = (url: string, of = id) =>
		/^\/api\/(?!r\/|version|reviews)/.test(url)
			? url.replace(/^\/api\//, `/api/r/${of}/`)
			: url;

	beforeEach(async () => {
		pr = createPrFixture();
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		app = await buildApp(registry, { accessKey: null });
		// The loopback Host check needs the real listening port.
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
	});
	afterEach(async () => {
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const inject = (url: string, extra: Record<string, unknown> = {}) =>
		app.inject({ method: "GET", url: r(url), headers: { host }, ...extra });
	const get = async (url: string) => {
		const res = await inject(url);
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const post = (url: string, payload?: unknown) =>
		inject(url, { method: "POST", payload: payload as object });
	/**
	 * POST threads, then a just-posted thread's full answer (CAR-603: the
	 * post answers `pending` at once) as the page finds it.
	 */
	const postThread = async (
		payload: { clientId: string } & Record<string, unknown>,
	) => {
		const res = await post("/api/threads", payload);
		if (res.statusCode !== 200 || res.json().pending !== true) return res;
		const found = await inject(
			`/api/threads/started/${encodeURIComponent(payload.clientId)}`,
		);
		return {
			statusCode: found.statusCode,
			body: found.body,
			json: () => found.json().answer,
		};
	};
	/**
	 * The page's first head check, which the open's read may answer
	 * (HEAD_REUSE_MS): the checks after it ask GitHub.
	 */
	const firstHeadCheck = () => get("/api/head");
	const revision = async (): Promise<string> =>
		(await get("/api/review")).revision;
	const keys = (view: ReviewView) =>
		view.files.flatMap((f) => f.clusters.map((c) => c.key));

	it("serves the review for the PR head before any check-off", async () => {
		const info: SessionInfo = await get("/api/session");
		expect(info.patchset).toBeNull();
		expect(info.snapshotHead).toBe(pr.head());
		const view: ReviewView = await get("/api/review");
		expect(view.patchset).toBeNull();
		expect(view.progress.clusters.total).toBe(3);
		expect(await get("/api/overview")).toMatchObject({
			title: "Add widget cache",
			number: 12,
		});
	});

	it("serves the kept overview, or one read at most maxAge ms ago", async () => {
		const first = await get("/api/overview");
		const same = (o: { readId: string; fetchedAt: string }) => [
			o.readId,
			o.fetchedAt,
		];
		expect(same(await get("/api/overview"))).toEqual(same(first));
		expect(same(await get("/api/overview?maxAge=600000"))).toEqual(same(first));
		// Its age, by the server's clock.
		expect(Date.parse(first.servedAt)).toBeGreaterThanOrEqual(
			Date.parse(first.fetchedAt),
		);
		const fresh = await get("/api/overview?maxAge=0");
		expect(fresh.readId).not.toBe(first.readId);
		expect(Date.parse(fresh.fetchedAt)).toBeGreaterThanOrEqual(
			Date.parse(first.fetchedAt),
		);
		for (const bad of ["-1", "1.5", "soon", ""]) {
			const res = await inject(`/api/overview?maxAge=${bad}`);
			expect(res.statusCode, bad).toBe(400);
		}
	});

	it("serves a read's threads by stage; a read no longer kept is gone (410)", async () => {
		const { readId } = await get("/api/overview");
		for (const stage of ["summary", "first", "firstCode", "full"]) {
			const view = await get(
				`/api/threads?${new URLSearchParams({ read: readId, stage })}`,
			);
			expect(Array.isArray(view.threads), stage).toBe(true);
		}
		const full = await get(
			`/api/threads?${new URLSearchParams({ read: readId, stage: "full" })}`,
		);
		expect(full.complete).toBe(true);
		expect((await inject("/api/threads?read=nope&stage=full")).statusCode).toBe(
			410,
		);
		expect(
			(await inject(`/api/threads?read=${readId}&stage=soon`)).statusCode,
		).toBe(400);
		expect((await inject("/api/threads?stage=full")).statusCode).toBe(400);
	});

	it("serves a read's timeline; 410 for a read no longer kept", async () => {
		const { readId } = await get("/api/overview");
		const view = await get(
			`/api/timeline?${new URLSearchParams({ read: readId })}`,
		);
		expect(Array.isArray(view.events)).toBe(true);
		expect(Array.isArray(view.gaps)).toBe(true);
		expect((await inject("/api/timeline?read=nope")).statusCode).toBe(410);
		expect((await inject("/api/timeline")).statusCode).toBe(400);
	});

	describe("/api/comments", () => {
		/** Threads on the PR (`T12-<i>`). */
		const threads = (over: Partial<Scenario> = {}) => {
			const head = pr.head();
			const said = (login: string, m: number, bot = false) =>
				threadComment({
					login,
					bot,
					text: `${login} at ${m}`,
					createdAt: `2026-01-03T10:0${m}:00Z`,
					commit: head,
				});
			pr.scenario({
				...over,
				prs: {
					12: {
						view: prView({ headRefOid: head, baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									said("rev", 1),
									said("ci", 2, true),
									said("octo-author", 3),
								]),
								reviewThread({ path: "a.txt", line: 26 }, [said("rev", 4)]),
								reviewThread({ path: "new.txt", line: 1 }, [
									said("Octo_Cat", 5),
									said("octo-author", 6),
								]),
							],
						},
					},
				},
			});
		};
		/** The threads on the PR, and the overview read again to see them. */
		const withThreads = async (over: Partial<Scenario> = {}) => {
			threads(over);
			const { readId } = await get("/api/overview?maxAge=0");
			return readId as string;
		};
		const comments = (read: string, ids: string[]) =>
			`/api/comments?${new URLSearchParams({ read, ids: ids.join(",") })}`;
		const contentReads = () =>
			pr
				.ghLog()
				.split("\n")
				.filter((l) => l.includes("nodes(ids:")).length;

		it("serves every comment of the threads asked for, in the order asked", async () => {
			const readId = await withThreads();
			const view: CommentsView = await get(
				comments(readId, ["T12-1", "T12-0"]),
			);
			expect(view.threads.map((t) => t.threadId)).toEqual(["T12-1", "T12-0"]);
			expect(
				view.threads[1]?.comments.map((c) => [c.author, c.bot, c.text]),
			).toEqual([
				["rev", false, "rev at 1"],
				["ci", true, "ci at 2"],
				["octo-author", false, "octo-author at 3"],
			]);
			expect(view.threads[0]?.comments).toHaveLength(1);
		});

		it("gives each thread its attention set and anchor from the summary on", async () => {
			// The comments' text is held: the summary comes without it.
			const readId = await withThreads({ hold: ["threadContent"] });
			const { threads } = await get(
				`/api/threads?read=${readId}&stage=summary`,
			);
			release(process.env.CRB_FAKE_GH ?? "", "threadContent");
			const byPath = (path: string, line: number) =>
				(threads as ReviewThread[]).find(
					(t) => t.path === path && t.anchor?.line === line,
				);
			expect(byPath("a.txt", 2)).toMatchObject({
				loaded: false,
				attention: ["rev"],
				yourTurn: false,
				anchor: { commit: pr.head(), side: "RIGHT", line: 2, startLine: 2 },
			});
			// The author answered the viewer (gh's Octo_Cat): their turn.
			expect(byPath("new.txt", 1)).toMatchObject({
				attention: ["Octo_Cat"],
				yourTurn: true,
			});
			// The PR author's turn.
			expect(byPath("a.txt", 26)?.attention).toEqual(["octo-author"]);
		});

		it("rejects a missing read or more than 50 ids; 410 for a read no longer kept", async () => {
			expect((await inject("/api/comments?ids=T12-0")).statusCode).toBe(400);
			const { readId } = await get("/api/overview");
			const many = Array.from({ length: 51 }, (_, i) => `T12-${i}`);
			expect((await inject(comments(readId, many))).statusCode).toBe(400);
			expect((await inject(comments("nope", ["T12-0"]))).statusCode).toBe(410);
		});

		it("says which threads' comments will never come: deleted, or not readable", async () => {
			const readId = await withThreads({ deletedThreads: ["T12-1"] });
			const view: CommentsView = await get(
				comments(readId, ["T12-1", "bad id!", "T12-2"]),
			);
			expect(
				view.threads.map((t) => [t.threadId, t.unavailable, t.comments.length]),
			).toEqual([
				["T12-1", "deleted", 0],
				["bad id!", "unreadable", 0],
				["T12-2", undefined, 2],
			]);
		});

		it("fails rather than give fewer comments, and reads again when asked again", async () => {
			const readId = await withThreads({ failGraphql: "nodes(ids:" });
			// The background read fails too.
			expect(
				(await inject(`/api/threads?read=${readId}&stage=full`)).statusCode,
			).toBe(502);
			const failed = await inject(comments(readId, ["T12-0"]));
			expect(failed.statusCode).toBe(502);
			threads();
			const view: CommentsView = await get(comments(readId, ["T12-0"]));
			expect(view.threads[0]?.comments).toHaveLength(3);
		});

		it("two requests after a failed background read make one read again, not two", async () => {
			const readId = await withThreads({ failGraphql: "nodes(ids:" });
			expect(
				(await inject(`/api/threads?read=${readId}&stage=full`)).statusCode,
			).toBe(502);
			threads({ threadContentDelayMs: 300 });
			const before = contentReads();
			const [a, b] = await Promise.all([
				get(comments(readId, ["T12-0", "T12-1"])),
				get(comments(readId, ["T12-1", "T12-0"])),
			]);
			expect(a.threads[0].comments).toHaveLength(3);
			expect(b.threads[1].comments).toHaveLength(3);
			expect(contentReads() - before).toBe(1);
		});

		it("joins the background read for ids on their way: one gh call, not two", async () => {
			const readId = await withThreads({ threadContentDelayMs: 800 });
			await get(`/api/threads?read=${readId}&stage=summary`);
			const view: CommentsView = await get(
				comments(readId, ["T12-0", "T12-1", "T12-2"]),
			);
			expect(view.threads.every((t) => t.comments.length > 0)).toBe(true);
			expect(contentReads()).toBe(1);
			// In by now: served without another read.
			await get(comments(readId, ["T12-2"]));
			expect(contentReads()).toBe(1);
		});
	});

	it("records a state and returns updated progress", async () => {
		const [key = ""] = keys(await get("/api/review"));
		const res = await post("/api/review/states", {
			revision: await revision(),
			changes: [{ key, state: "reviewed" }],
		});
		expect(res.statusCode, res.body).toBe(200);
		const view: ReviewView = res.json();
		expect(view.patchset).toBe(1);
		expect(view.progress.clusters.reviewed).toBe(1);
		expect((await get("/api/session")).patchset).toBe(1);
		expect((await get("/api/review")).progress.clusters.reviewed).toBe(1);
	});

	it("rejects a state for an unknown cluster with 400", async () => {
		const res = await post("/api/review/states", {
			revision: await revision(),
			changes: [{ key: "nope", state: "reviewed" }],
		});
		expect(res.statusCode).toBe(400);
		expect(res.json().error).toContain("nope");
	});

	it.each([
		["no body", undefined],
		["no changes", { revision: "x" }],
		["changes not an array", { revision: "x", changes: {} }],
		["non-string key", { revision: "x", changes: [{ key: 1 }] }],
		[
			"unknown state",
			{ revision: "x", changes: [{ key: "k", state: "done" }] },
		],
		[
			"non-string reason",
			{
				revision: "x",
				changes: [{ key: "k", state: "crossed-off", reason: 5 }],
			},
		],
		[
			"reason too long",
			{
				revision: "x",
				changes: [{ key: "k", state: "crossed-off", reason: "r".repeat(501) }],
			},
		],
		[
			"too many changes",
			{
				revision: "x",
				changes: Array.from({ length: 1001 }, () => ({
					key: "k",
					state: "reviewed",
				})),
			},
		],
	])("rejects a bad body (%s) with 400", async (_, body) => {
		const res = await post("/api/review/states", body);
		expect(res.statusCode).toBe(400);
		expect(res.json().error).toBeTruthy();
	});

	it("names every refused change's key in a 400, storing none", async () => {
		const [key = ""] = keys(await get("/api/review"));
		const res = await post("/api/review/states", {
			revision: await revision(),
			changes: [
				{ key, state: "reviewed" },
				{ key: "ghost1", state: "reviewed" },
				{ key: "ghost2", state: "reviewed" },
			],
		});
		expect(res.statusCode).toBe(400);
		expect(res.json()).toEqual({
			error: "No cluster ghost1 in this snapshot (and 1 more)",
			keys: ["ghost1", "ghost2"],
		});
		const bad = await post("/api/review/states", {
			revision: await revision(),
			changes: [
				{ key, state: "done" },
				{ key: "k2", state: "crossed-off", reason: "x".repeat(10_000) },
			],
		});
		expect(bad.statusCode).toBe(400);
		expect(bad.json().keys).toEqual([key, "k2"]);
		const view: ReviewView = await get("/api/review");
		expect(view.progress.clusters.reviewed).toBe(0);
	});

	describe("POST /review/layout (CAR-240)", () => {
		/** a.txt's two clusters: lines 2 and 26, each a removed and an added line. */
		const aRows = async () => {
			const view: ReviewView = await get("/api/review");
			const a = view.files.find((f) => f.path === "a.txt");
			if (!a) throw new Error("no a.txt");
			return { view, a };
		};
		/** The types of the events in the reviewer's progress ref (none: no ref). */
		const progressTypes = async () => {
			const info: SessionInfo = await get("/api/session");
			const clone = clonePath(info.pr.owner, info.pr.repo);
			const ref = execFileSync(
				"git",
				[
					"for-each-ref",
					"--format=%(refname)",
					`refs/crb/reviews/${id}/reviewers/`,
				],
				{ cwd: clone, encoding: "utf8", env: testGitEnv() },
			)
				.split("\n")
				.find((r) => r.endsWith("/progress"));
			if (!ref) return [];
			return (await new RefStore(clone).readEvents(ref)).map((e) => e.type);
		};

		it("splits a cluster: the view has the layout and one more cluster; marks untouched", async () => {
			const { view } = await aRows();
			const total = view.progress.clusters.total;
			const res = await post("/api/review/layout", {
				revision: view.revision,
				path: "a.txt",
				edit: { op: "split", from: ["o", 2], to: ["o", 2] },
			});
			expect(res.statusCode, res.body).toBe(200);
			const after: ReviewView = res.json();
			expect(after.patchset).toBe(1);
			expect(after.files.find((f) => f.path === "a.txt")?.layout).toEqual({
				cuts: expect.arrayContaining([{ o: null, n: 2, by: "h" }]),
				joins: [],
			});
			expect(after.progress.clusters.total).toBe(total + 1);
			expect(after.progress.clusters.reviewed).toBe(0);
			expect((await get("/api/review")).progress.clusters.total).toBe(
				total + 1,
			);
		});

		it("400 refused naming ids, writing nothing", async () => {
			const { view } = await aRows();
			const res = await post("/api/review/layout", {
				revision: view.revision,
				path: "a.txt",
				edit: { op: "merge", ids: ["o2", "o999"] },
			});
			expect(res.statusCode).toBe(400);
			expect(res.json()).toMatchObject({
				error: expect.stringContaining("o999"),
				reason: expect.stringContaining("o999"),
				ids: ["o999"],
			});
			const unknown = await post("/api/review/layout", {
				revision: view.revision,
				path: "nope.txt",
				edit: { op: "reset" },
			});
			expect(unknown.statusCode).toBe(400);
			expect(unknown.json().reason).toBeTruthy();
			// Nothing started: no patch set, no layout in the progress ref.
			const types = await progressTypes();
			expect(types).not.toContain("patchset-started");
			expect(types).not.toContain("cluster-layout");
			expect((await get("/api/session")).patchset).toBeNull();
		});

		it("409 stale on a revision the session isn't on", async () => {
			const res = await post("/api/review/layout", {
				revision: "f".repeat(64),
				path: "a.txt",
				edit: { op: "reset" },
			});
			expect(res.statusCode).toBe(409);
			expect(res.json()).toEqual({ error: "stale" });
		});

		const row = (r: unknown) => ({
			revision: "x",
			path: "a.txt",
			edit: { op: "split", from: r, to: ["n", 2] },
		});
		it.each([
			["no body", undefined],
			["no revision", { path: "a.txt", edit: { op: "reset" } }],
			["no path", { revision: "x", edit: { op: "reset" } }],
			["path not a string", { revision: "x", path: 5, edit: { op: "reset" } }],
			[
				"path over 4096",
				{ revision: "x", path: "p".repeat(4097), edit: { op: "reset" } },
			],
			["no edit", { revision: "x", path: "a.txt" }],
			["unknown op", { revision: "x", path: "a.txt", edit: { op: "undo" } }],
			["a row not an array", row("n2")],
			["a row of three", row(["n", 2, 3])],
			["a row's side", row(["x", 2])],
			["a row's line a fraction", row(["n", 1.5])],
			["a row's line a string", row(["n", "2"])],
			["a row's line zero", row(["n", 0])],
			[
				"ids not an array",
				{ revision: "x", path: "a.txt", edit: { op: "merge", ids: "o2" } },
			],
			[
				"an id not a string",
				{ revision: "x", path: "a.txt", edit: { op: "merge", ids: [2, 3] } },
			],
			[
				"an id over 100",
				{
					revision: "x",
					path: "a.txt",
					edit: { op: "merge", ids: ["o2", "o".repeat(101)] },
				},
			],
			[
				"over 2000 ids",
				{
					revision: "x",
					path: "a.txt",
					edit: {
						op: "merge",
						ids: Array.from({ length: 2001 }, (_, i) => `n${i + 1}`),
					},
				},
			],
		])("400 on a bad body (%s)", async (_, body) => {
			const res = await post("/api/review/layout", body);
			expect(res.statusCode).toBe(400);
			expect(res.json().error).toBeTruthy();
		});
	});

	it("records part of a cluster reviewed: the cluster stays unreviewed with those lines", async () => {
		const view: ReviewView = await get("/api/review");
		const cluster = view.files
			.flatMap((f) => f.clusters)
			.find((c) => c.kind === "lines" && c.lines >= 2);
		if (!cluster) throw new Error("the fixture has no cluster of 2 lines");
		const res = await post("/api/review/states", {
			revision: view.revision,
			changes: [
				{ key: cluster.key, state: "unreviewed", reviewedLines: [[0, 1]] },
			],
		});
		expect(res.statusCode, res.body).toBe(200);
		const after: ReviewView = await get("/api/review");
		expect(
			after.files.flatMap((f) => f.clusters).find((c) => c.key === cluster.key),
		).toMatchObject({ state: "unreviewed", reviewedLines: [[0, 1]] });
		expect(after.progress.clusters.reviewed).toBe(0);
		expect(after.progress.lines.reviewed).toBe(1);
	});

	it.each([
		["not a list", "0-1"],
		["not pairs", [[0]]],
		["an empty range", [[1, 1]]],
		["a backward range", [[2, 1]]],
		["a negative line", [[-1, 1]]],
		["a fraction", [[0, 0.5]]],
		["past the cluster's lines", [[0, 10_000]]],
	])(
		"refuses a partial mark with %s, naming its key, storing nothing",
		async (_, lines) => {
			const view: ReviewView = await get("/api/review");
			const [key = ""] = keys(view);
			const res = await post("/api/review/states", {
				revision: view.revision,
				changes: [{ key, state: "unreviewed", reviewedLines: lines }],
			});
			expect(res.statusCode).toBe(400);
			expect(res.json().keys).toEqual([key]);
			expect((await get("/api/review")).patchset).toBeNull();
		},
	);

	it.each([
		["crossed lines not ranges", { crossedLines: [[1, 0]] }],
		[
			"a since mark without its sides",
			{ sinceMark: { since: 1, path: "a.ts" } },
		],
		[
			"a since mark with bad ranges",
			{
				sinceMark: {
					since: 1,
					path: "a.ts",
					reviewed: { old: [[-1, 2]], new: [] },
					crossed: { old: [], new: [] },
				},
			},
		],
		[
			"a since mark with lines too",
			{
				reviewedLines: [[0, 1]],
				sinceMark: {
					since: 1,
					path: "a.ts",
					reviewed: { old: [], new: [] },
					crossed: { old: [], new: [] },
				},
			},
		],
		[
			"a since mark naming no earlier patch set",
			{
				sinceMark: {
					since: 1,
					path: "a.ts",
					reviewed: { old: [[1, 2]], new: [] },
					crossed: { old: [], new: [] },
				},
			},
		],
	])("refuses %s, naming its key, storing nothing", async (_, extra) => {
		const view: ReviewView = await get("/api/review");
		const [cluster = ""] = keys(view);
		const key = "sinceMark" in extra ? "since:1:a.ts" : cluster;
		const res = await post("/api/review/states", {
			revision: view.revision,
			changes: [{ key, state: "unreviewed", ...extra }],
		});
		expect(res.statusCode).toBe(400);
		expect(res.json().keys).toEqual([key]);
		expect((await get("/api/review")).patchset).toBeNull();
	});

	it("refuses reviewed lines with a state other than unreviewed", async () => {
		const view: ReviewView = await get("/api/review");
		const [key = ""] = keys(view);
		for (const state of ["reviewed", "crossed-off"]) {
			const res = await post("/api/review/states", {
				revision: view.revision,
				changes: [{ key, state, reviewedLines: [[0, 1]] }],
			});
			expect(res.statusCode).toBe(400);
			expect(res.json().keys).toEqual([key]);
		}
		expect((await get("/api/review")).patchset).toBeNull();
	});

	it("crosses off without a reason", async () => {
		const [key = ""] = keys(await get("/api/review"));
		const res = await post("/api/review/states", {
			revision: await revision(),
			changes: [{ key, state: "crossed-off" }],
		});
		expect(res.statusCode).toBe(200);
		const view: ReviewView = res.json();
		const cluster = view.files
			.flatMap((f) => f.clusters)
			.find((c) => c.key === key);
		expect(cluster?.state).toBe("crossed-off");
		expect(cluster).not.toHaveProperty("reason");
		expect(view.progress.clusters.reviewed).toBe(0);
	});

	it("rejects a write from a review the PR has moved off with 409", async () => {
		// The tab loaded the review, then a refresh moved it to a new head on
		// which the same cluster key still exists.
		const view: ReviewView = await get("/api/review");
		const [key = ""] = keys(view);
		const newHead = pr.moveHead({ "later.txt": "later\n" });
		const refreshed = await post("/api/refresh");
		expect(refreshed.statusCode).toBe(200);
		expect(refreshed.json()).toMatchObject({ snapshotHead: newHead });
		expect(keys(await get("/api/review"))).toContain(key);
		const res = await post("/api/review/states", {
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		});
		expect(res.statusCode).toBe(409);
		expect(res.json()).toEqual({ error: "stale" });
		expect((await get("/api/review")).patchset).toBeNull();
	});

	it("rejects a write after only the base moved with 409", async () => {
		const first = pr.head();
		pr.moveHead({ "later.txt": "later\n" });
		await post("/api/refresh");
		const view: ReviewView = await get("/api/review");
		const [key = ""] = keys(view);
		pr.moveMain(first);
		const info = (await post("/api/refresh")).json();
		expect(info).toMatchObject({ snapshotHead: pr.head(), headMoved: false });
		const res = await post("/api/review/states", {
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		});
		expect(res.statusCode).toBe(409);
		expect((await get("/api/review")).patchset).toBeNull();
	});

	it("keeps a started review on its snapshot after the PR moves", async () => {
		const oldHead = pr.head();
		const [key = ""] = keys(await get("/api/review"));
		await post("/api/review/states", {
			revision: await revision(),
			changes: [{ key, state: "reviewed" }],
		});
		// The page's first check answers from the open (HEAD_REUSE_MS).
		await firstHeadCheck();
		const newHead = pr.moveHead({ "later.txt": "later\n" });
		expect(await get("/api/head")).toMatchObject({
			headMoved: true,
			currentHead: newHead,
		});
		const info = (await post("/api/refresh")).json();
		expect(info).toMatchObject({
			headMoved: true,
			snapshotHead: oldHead,
			currentHead: newHead,
			patchset: 1,
		});
		expect((await get("/api/review")).progress.clusters.reviewed).toBe(1);
	});

	it("serves hunks and context lines of the client's revision", async () => {
		const rev = await revision();
		const hunks = await get(`/api/files/0/hunks?revision=${rev}`);
		expect(hunks.hunks).toHaveLength(2);
		const lines = await get(
			`/api/files/0/context?revision=${rev}&newFrom=10&newTo=11`,
		);
		expect(lines).toEqual([
			{ kind: "context", oldNo: 10, newNo: 10, text: "line 10" },
			{ kind: "context", oldNo: 11, newNo: 11, text: "line 11" },
		]);
	});

	it("serves several files' hunks in one request, each equal to the single-file route's", async () => {
		pr.moveHead({ "bin.dat": "a\0b\n" });
		await post("/api/refresh");
		const view: ReviewView = await get("/api/review");
		const rev = view.revision;
		const indexes = ["new.txt", "bin.dat", "a.txt"].map((path) => {
			const file = view.files.find((f) => f.path === path);
			if (!file) throw new Error(`no ${path}`);
			return file.index;
		});
		const batch: HunksBatch = await get(
			`/api/files/hunks?revision=${rev}&indexes=${indexes.join(",")}`,
		);
		expect(batch.files.map((f) => f.index)).toEqual(indexes);
		for (const file of batch.files) {
			expect(file.hunks).toEqual(
				await get(`/api/files/${file.index}/hunks?revision=${rev}`),
			);
		}
		const binary = view.files.find((f) => f.path === "bin.dat")?.index;
		expect(batch.files.find((f) => f.index === binary)?.hunks).toEqual({
			hunks: [],
			newLineCount: 0,
		});
	});

	it("answers a duplicate index once", async () => {
		const batch: HunksBatch = await get(
			`/api/files/hunks?revision=${await revision()}&indexes=0,0`,
		);
		expect(batch.files.map((f) => f.index)).toEqual([0]);
	});

	it("answers a batch of another revision with 409", async () => {
		const old = await revision();
		pr.moveHead({ "later.txt": "later\n" });
		await post("/api/refresh");
		const res = await inject(`/api/files/hunks?revision=${old}&indexes=0`);
		expect(res.statusCode).toBe(409);
		expect(res.json()).toEqual({ error: "stale" });
	});

	it.each([
		["/api/files/hunks?revision=R", 400, "indexes is required"],
		["/api/files/hunks?revision=R&indexes=", 400, "indexes is required"],
		["/api/files/hunks?revision=R&indexes=1,x", 400, "Invalid file index"],
		["/api/files/hunks?revision=R&indexes=1.5", 400, "Invalid file index"],
		["/api/files/hunks?revision=R&indexes=-1", 400, "Invalid file index"],
		["/api/files/hunks?revision=R&indexes=,", 400, "Invalid file index"],
		[
			"/api/files/hunks?revision=R&indexes=1&indexes=2",
			400,
			"indexes is required",
		],
		[
			`/api/files/hunks?revision=R&indexes=${Array.from({ length: 26 }, (_, i) => i).join(",")}`,
			400,
			"At most 25 files a request",
		],
		["/api/files/hunks?indexes=0", 400, "revision is required"],
		["/api/files/hunks?revision=R&indexes=0,99", 404, "No file 99"],
	])("answers a batch %s with %i", async (url, status, message) => {
		const res = await inject(url.replace("R", await revision()));
		expect(res.statusCode).toBe(status);
		expect(res.json().error).toContain(message);
	});

	it("answers hunks and context of another revision with 409", async () => {
		const old = await revision();
		pr.moveHead({ "later.txt": "later\n" });
		await post("/api/refresh");
		for (const url of [
			`/api/files/0/hunks?revision=${old}`,
			`/api/files/0/context?revision=${old}&newFrom=1&newTo=2`,
		]) {
			const res = await inject(url);
			expect(res.statusCode).toBe(409);
			expect(res.json()).toEqual({ error: "stale" });
		}
	});

	it.each([
		["/api/files/-1/hunks?revision=R", 400],
		["/api/files/1.5/hunks?revision=R", 400],
		["/api/files/x/hunks?revision=R", 400],
		["/api/files/0/hunks", 400],
		["/api/files/99/hunks?revision=R", 404],
		["/api/files/0/context?revision=R", 400],
		["/api/files/0/context?newFrom=1&newTo=3", 400],
		["/api/files/0/context?revision=R&newFrom=0&newTo=3", 400],
		["/api/files/0/context?revision=R&newFrom=5&newTo=3", 400],
		["/api/files/0/context?revision=R&newFrom=a&newTo=3", 400],
		["/api/files/99/context?revision=R&newFrom=1&newTo=3", 404],
		["/api/nope", 404],
	])("answers %s with %i", async (url, status) => {
		const res = await inject(url.replace("R", await revision()));
		expect(res.statusCode).toBe(status);
		expect(res.json().error).toBeTruthy();
	});

	it.each([
		["a foreign host", { host: "evil.example:80" }],
		["loopback on another port", { host: "127.0.0.1:1" }],
		["no host", { host: "" }],
	])("refuses %s with 403 (DNS rebinding)", async (_, headers) => {
		const res = await app.inject({ url: r("/api/session"), headers });
		expect(res.statusCode).toBe(403);
		expect(res.json().error).toBeTruthy();
	});

	it("accepts every loopback spelling of its own host", async () => {
		const port = host.split(":")[1];
		for (const h of ["127.0.0.1", "localhost", "LOCALHOST", "[::1]"]) {
			const res = await app.inject({
				url: r("/api/session"),
				headers: { host: `${h}:${port}` },
			});
			expect(res.statusCode, h).toBe(200);
		}
	});

	it("refuses writes from another origin with 403", async () => {
		const evil = await inject("/api/refresh", {
			method: "POST",
			headers: { host, origin: "http://evil.example" },
		});
		expect(evil.statusCode).toBe(403);
		const own = await inject("/api/refresh", {
			method: "POST",
			headers: { host, origin: `http://${host}` },
		});
		expect(own.statusCode).toBe(200);
		// Reads don't need an Origin check: the Host check covers them.
		const read = await inject("/api/session", {
			headers: { host, origin: "http://evil.example" },
		});
		expect(read.statusCode).toBe(200);
	});

	const SECURITY_HEADERS = {
		"x-frame-options": "DENY",
		"content-security-policy": "frame-ancestors 'none'",
		"referrer-policy": "no-referrer",
	};

	it("sends security headers on every response", async () => {
		const responses = [
			await inject("/api/session"),
			await inject("/api/nope"),
			await inject("/api/files/x/hunks"),
			await inject("/api/session", { headers: { host: "evil.example" } }),
		];
		expect(responses.map((r) => r.statusCode)).toEqual([200, 404, 400, 403]);
		for (const res of responses)
			expect(res.headers).toMatchObject(SECURITY_HEADERS);
	});

	it("closes without waiting for an open browser connection", async () => {
		// A browser keeps preconnected and keep-alive sockets open; a socket
		// stuck mid-request is the worst case.
		const [hostname, port] = host.split(":");
		const socket = connect(Number(port), hostname);
		await new Promise<void>((done) => socket.once("connect", () => done()));
		socket.write(`GET /api/session HTTP/1.1\r\nHost: ${host}\r\n`);
		socket.on("error", () => {});
		const dropped = new Promise((done) => socket.once("close", done));
		// The client never lets go: a close() that waited for it would hang
		// until the test times out.
		await app.close();
		await dropped;
	});

	it("maps a gh failure to 502", async () => {
		await firstHeadCheck();
		pr.scenario({ prs: {} });
		const res = await inject("/api/head");
		expect(res.statusCode).toBe(502);
		expect(res.json()).toEqual({ error: "PR acme/widget#12 not found" });
	});

	describe("thread writes", () => {
		const setup = async (
			over: Partial<Scenario> = {},
			reviews: unknown[] = [],
		) => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									threadComment({
										login: "rev",
										text: "Why?",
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
			const { readId } = await get("/api/overview?maxAge=0");
			await get(`/api/threads?read=${readId}&stage=summary`);
		};
		const replyTo = (id: string, payload: unknown) =>
			post(`/api/threads/${id}/replies`, payload);
		const ok = {
			body: "Because.",
			attemptedAt: new Date().toISOString(),
			retry: false,
			clientId: "r1",
			knownCommentIds: ["C12-0"],
		};

		it("200: a reply and resolving answer with the thread's new state", async () => {
			await setup();
			const replied = await replyTo("T12-0", ok);
			expect(replied.statusCode, replied.body).toBe(200);
			expect(replied.json()).toMatchObject({
				threadId: "T12-0",
				commentCount: 2,
				attention: ["rev", "octo-author"],
				comment: { body: "Because.", author: "Octo_Cat" },
			});
			const resolved = await post("/api/threads/T12-0/resolved", {
				resolved: true,
			});
			expect(resolved.statusCode, resolved.body).toBe(200);
			expect(resolved.json()).toMatchObject({ resolved: true, attention: [] });
			expect((await get("/api/overview")).writes).toBe("on");
		});

		it("400 invalid: blank or too long a body, bad fields, bad JSON, a bad id", async () => {
			await setup();
			const bad = [
				await replyTo("T12-0", { ...ok, body: "  \n" }),
				await replyTo("T12-0", { ...ok, body: "x".repeat(65537) }),
				await replyTo("T12-0", { ...ok, clientId: 7 }),
				await replyTo("T12-0", { ...ok, knownCommentIds: "C12-0" }),
				await replyTo("T12-0", { body: "Hi" }),
				await inject("/api/threads/T12-0/replies", {
					method: "POST",
					payload: "{nope",
					headers: { host, "content-type": "application/json" },
				}),
				await post("/api/threads/T12-0/resolved", { resolved: "yes" }),
				await replyTo("bad%20id!", ok),
			];
			for (const res of bad) {
				expect(res.statusCode, res.body).toBe(400);
				expect(res.json().code, res.body).toBe("invalid");
			}
			expect(pr.ghLog()).not.toMatch(/-X POST|resolveReviewThread/);
		});

		it("403 writes-off as someone else (--viewer); 403 forbidden with GitHub's message", async () => {
			await setup({ failNext: { op: "resolve", status: 403 } });
			const forbidden = await post("/api/threads/T12-0/resolved", {
				resolved: true,
			});
			expect(forbidden.statusCode).toBe(403);
			expect(forbidden.json()).toEqual({
				code: "forbidden",
				error:
					"Octo_Cat does not have permission to resolve this review thread.",
			});
			const theirs = new SessionRegistry();
			const { id: theirId } = await theirs.open({
				pr: pr.arg,
				viewer: "someone-else",
			});
			const other = await buildApp(theirs, { accessKey: null });
			try {
				await other.listen({ port: 0, host: "127.0.0.1" });
				const address = other.server.address();
				if (!address || typeof address === "string") throw new Error("no port");
				const res = await other.inject({
					method: "POST",
					url: r("/api/threads/T12-0/replies", theirId),
					payload: ok,
					headers: { host: `127.0.0.1:${address.port}` },
				});
				expect(res.statusCode, res.body).toBe(403);
				expect(res.json().code).toBe("writes-off");
			} finally {
				await other.close();
				await theirs.closeAll();
			}
		});

		it("404 gone: the thread no longer exists", async () => {
			await setup();
			await setup({ deletedThreads: ["T12-0"] });
			const res = await replyTo("T12-0", ok);
			expect(res.statusCode).toBe(404);
			expect(res.json().code).toBe("gone");
		});

		it("409 pending-review with the link; 502 for other gh failures", async () => {
			await setup({}, [{ author: { login: "Octo_Cat" }, state: "PENDING" }]);
			expect((await get("/api/overview")).pendingReview).toEqual({
				url: "https://github.com/acme/widget/pull/12/files",
			});
			const pending = await replyTo("T12-0", ok);
			expect(pending.statusCode).toBe(409);
			expect(pending.json()).toMatchObject({
				code: "pending-review",
				url: "https://github.com/acme/widget/pull/12/files",
			});
			await setup({ failNext: { op: "reply", status: 502 } });
			const failed = await replyTo("T12-0", ok);
			expect(failed.statusCode).toBe(502);
			expect(failed.json().error).toMatch(/HTTP 502/);
		});

		it("GitHub's other refusals are refusals, not retried: 400, 401, 410, a GraphQL error without a type", async () => {
			const cases: [Partial<Scenario>, number, string][] = [
				[{ failNext: { op: "reply", status: 400 } }, 400, "invalid"],
				[{ failNext: { op: "reply", status: 401 } }, 403, "forbidden"],
				[{ failNext: { op: "reply", status: 410 } }, 400, "invalid"],
			];
			for (const [over, status, code] of cases) {
				await setup(over);
				const res = await replyTo("T12-0", { ...ok, clientId: code + status });
				expect(res.statusCode, res.body).toBe(status);
				expect(res.json().code).toBe(code);
			}
			await setup({
				failNext: {
					op: "resolve",
					graphql: { message: "Thread can't be resolved right now" },
				},
			});
			const res = await post("/api/threads/T12-0/resolved", { resolved: true });
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual({
				code: "invalid",
				error: "Thread can't be resolved right now",
			});
		});

		it("rate limits stay transient (502), a rate-limit 403 too", async () => {
			await setup({
				failNext: {
					op: "reply",
					status: 403,
					message: "You have exceeded a secondary rate limit.",
				},
			});
			const res = await replyTo("T12-0", ok);
			expect(res.statusCode).toBe(502);
			await setup({ failNext: { op: "reply", status: 429 } });
			expect(
				(await replyTo("T12-0", { ...ok, clientId: "r2" })).statusCode,
			).toBe(502);
		});

		it("a closed session answers 503", async () => {
			await setup();
			// crb shutting down.
			await registry.closeAll();
			const res = await replyTo("T12-0", ok);
			expect(res.statusCode).toBe(503);
		});
	});

	describe("new threads", () => {
		const setup = async (
			over: Partial<Scenario> = {},
			reviews: unknown[] = [],
		) => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [], reviews },
					},
				},
				...over,
			});
			await get("/api/overview?maxAge=0");
		};
		const start = (payload: unknown) =>
			postThread(payload as { clientId: string } & Record<string, unknown>);
		const ok = () => ({
			clientId: "n1",
			body: "Why?",
			attemptedAt: new Date().toISOString(),
			retry: false,
			path: "a.txt",
			commit: pr.head(),
			subject: "line",
			side: "RIGHT",
			line: 2,
			startCol: 1,
			endCol: 4,
		});

		it("GET threads/started/:clientId finds the thread a post under that id started (an id with . and :), null for none, 400 for a bad id; it never posts (CAR-502)", async () => {
			await setup();
			const clientId = "ag.T1.M1:0";
			const res = await start({ ...ok(), clientId });
			expect(res.statusCode, res.body).toBe(200);
			const started = (id: string) =>
				inject(`/api/threads/started/${encodeURIComponent(id)}`);
			const found = await started(clientId);
			expect(found.statusCode, found.body).toBe(200);
			expect(found.json().answer.thread.id).toBe(res.json().thread.id);
			const none = await started("ag.T1.M1:1");
			expect(none.statusCode, none.body).toBe(200);
			expect(none.json()).toEqual({ answer: null });
			expect((await started("no spaces")).statusCode).toBe(400);
			expect(
				pr
					.ghLog()
					.split("\n")
					.filter((l) => /^api -X POST \S+\/pulls\/12\/comments /.test(l)),
			).toHaveLength(1);
		});

		it("200: the new thread with its span, and its comments; the overview says LEFT lines take comments", async () => {
			await setup();
			expect((await get("/api/overview")).commentLeft).toBe(true);
			const res = await start(ok());
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json()).toMatchObject({
				thread: {
					id: "T12-0",
					path: "a.txt",
					anchor: { side: "RIGHT", line: 2, startCol: 1, endCol: 4 },
					body: "Why?",
				},
				comments: { threadId: "T12-0", comments: [{ body: "Why?" }] },
			});
		});

		it("400 invalid, 409 stale, 404 gone, 409 pending-review, 502", async () => {
			await setup();
			for (const bad of [
				{ ...ok(), body: " " },
				{ ...ok(), subject: "file" },
				{ ...ok(), startSide: "RIGHT", startLine: 9 },
				{ body: "Hi" },
			]) {
				const res = await start(bad);
				expect(res.statusCode, res.body).toBe(400);
				expect(res.json().code).toBe("invalid");
			}
			const json = await inject("/api/threads", {
				method: "POST",
				payload: "{nope",
				headers: { host, "content-type": "application/json" },
			});
			expect(json.statusCode).toBe(400);
			expect(json.json().code).toBe("invalid");
			const stale = await start({ ...ok(), commit: "f".repeat(40) });
			expect(stale.statusCode).toBe(409);
			expect(stale.json().code).toBe("stale");
			// A LEFT line between hunks: GitHub's 422 (a RIGHT one is refused
			// before gh, 400: CAR-293).
			const gone = await start({
				...ok(),
				clientId: "n2",
				side: "LEFT",
				line: 15,
			});
			expect(gone.statusCode, gone.body).toBe(404);
			expect(gone.json().code).toBe("gone");
			expect(pr.ghLog()).toMatch(
				/-X POST repos\/acme\/widget\/pulls\/12\/comments /,
			);
			await setup({}, [{ author: { login: "Octo_Cat" }, state: "PENDING" }]);
			const pending = await start({ ...ok(), clientId: "n3" });
			expect(pending.statusCode).toBe(409);
			expect(pending.json()).toMatchObject({
				code: "pending-review",
				url: "https://github.com/acme/widget/pull/12/files",
			});
			await setup({ failNext: { op: "comment", status: 502 } });
			const failed = await start({ ...ok(), clientId: "n4" });
			expect(failed.statusCode).toBe(502);
		});
	});

	describe("comment edits and deletes", () => {
		/** T12-0: the viewer's opener and rev's reply; T12-1: the viewer's only comment. */
		const setup = async (over: Partial<Scenario> = {}) => {
			const said = (login: string, text: string) =>
				threadComment({ login, text, commit: pr.head() });
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									said("Octo_Cat", "Why?"),
									said("rev", "Because."),
								]),
								reviewThread({ path: "a.txt", line: 26 }, [
									said("Octo_Cat", "Nit"),
								]),
							],
						},
					},
				},
				...over,
			});
			const { readId } = await get("/api/overview?maxAge=0");
			await get(`/api/threads?read=${readId}&stage=summary`);
		};
		const url = (thread: string, comment: string) =>
			`/api/threads/${thread}/comments/${comment}`;
		const patch = (thread: string, comment: string, payload: unknown) =>
			inject(url(thread, comment), {
				method: "PATCH",
				payload: payload as object,
			});
		const del = (thread: string, comment: string) =>
			inject(url(thread, comment), { method: "DELETE" });
		const edit = { body: "Why, though?", from: "Why?", force: false };

		it("200: an edit answers with the edited comment; a delete with the thread or ThreadGone", async () => {
			await setup();
			const edited = await patch("T12-0", "C12-0", edit);
			expect(edited.statusCode, edited.body).toBe(200);
			expect(edited.json()).toMatchObject({
				threadId: "T12-0",
				commentCount: 2,
				comment: {
					id: "C12-0",
					body: "Why, though?",
					viewerCan: { update: true, delete: true },
					deleted: false,
				},
			});
			expect(edited.json().comment.editedAt).toEqual(expect.any(String));
			const blanked = await del("T12-0", "C12-0");
			expect(blanked.statusCode, blanked.body).toBe(200);
			expect(blanked.json()).toMatchObject({
				commentCount: 2,
				comment: { id: "C12-0", body: "[deleted]", deleted: true },
			});
			const gone = await del("T12-1", "C12-1");
			expect(gone.statusCode, gone.body).toBe(200);
			expect(gone.json()).toEqual({ threadId: "T12-1", gone: true });
			const { readId } = await get("/api/overview");
			const view = await get(`/api/threads?read=${readId}&stage=summary`);
			expect(view.threads.map((t: ReviewThread) => t.id)).toEqual(["T12-0"]);
		});

		it("400 invalid: a blank, long or malformed edit, bad JSON, bad ids", async () => {
			await setup();
			const bad = [
				await patch("T12-0", "C12-0", { ...edit, body: " \n" }),
				await patch("T12-0", "C12-0", { ...edit, body: "x".repeat(65537) }),
				await patch("T12-0", "C12-0", { ...edit, from: 1 }),
				await patch("T12-0", "C12-0", { body: "x", from: "Why?" }),
				await inject(url("T12-0", "C12-0"), {
					method: "PATCH",
					payload: "{nope",
					headers: { host, "content-type": "application/json" },
				}),
				await patch("bad%20id!", "C12-0", edit),
				await patch("T12-0", "bad%20id!", edit),
				await del("T12-0", "bad%20id!"),
			];
			for (const res of bad) {
				expect(res.statusCode, res.body).toBe(400);
				expect(res.json().code, res.body).toBe("invalid");
			}
			expect(pr.ghLog()).not.toMatch(/-X (PATCH|DELETE)/);
		});

		it("200: a blanked opener deleted again is done, and an edit writes it back", async () => {
			await setup();
			expect((await del("T12-0", "C12-0")).statusCode).toBe(200);
			const again = await del("T12-0", "C12-0");
			expect(again.statusCode).toBe(200);
			expect(again.json().comment).toMatchObject({
				deleted: true,
				viewerCan: { update: true, delete: false },
			});
			const edited = await patch("T12-0", "C12-0", {
				...edit,
				from: "[deleted]",
			});
			expect(edited.statusCode, edited.body).toBe(200);
			expect(edited.json().comment).toMatchObject({
				body: edit.body,
				deleted: false,
			});
		});

		it("403 writes-off as someone else; 403 forbidden for another's comment", async () => {
			await setup();
			const theirs = await patch("T12-0", "C12-0-1", {
				...edit,
				from: "Because.",
			});
			expect(theirs.statusCode, theirs.body).toBe(403);
			expect(theirs.json().code).toBe("forbidden");
			const as = new SessionRegistry();
			const { id: theirId } = await as.open({
				pr: pr.arg,
				viewer: "someone-else",
			});
			const other = await buildApp(as, { accessKey: null });
			try {
				await other.listen({ port: 0, host: "127.0.0.1" });
				const address = other.server.address();
				if (!address || typeof address === "string") throw new Error("no port");
				const headers = { host: `127.0.0.1:${address.port}` };
				for (const res of [
					await other.inject({
						method: "PATCH",
						url: r(url("T12-0", "C12-0"), theirId),
						payload: edit,
						headers,
					}),
					await other.inject({
						method: "DELETE",
						url: r(url("T12-0", "C12-0"), theirId),
						headers,
					}),
				]) {
					expect(res.statusCode, res.body).toBe(403);
					expect(res.json().code).toBe("writes-off");
				}
			} finally {
				await other.close();
				await as.closeAll();
			}
		});

		it("404 gone: a thread gone, a comment gone (an edit)", async () => {
			await setup();
			const missing = await patch("T12-0", "C12-0-7", edit);
			expect(missing.statusCode).toBe(404);
			expect(missing.json().code).toBe("gone");
			await setup({ deletedThreads: ["T12-0"] });
			for (const res of [
				await patch("T12-0", "C12-0", edit),
				await del("T13-0", "C13-0"),
			]) {
				expect(res.statusCode, res.body).toBe(404);
				expect(res.json().code).toBe("gone");
			}
		});

		it("409 changed with the comment as GitHub has it now", async () => {
			await setup();
			const res = await patch("T12-0", "C12-0", { ...edit, from: "Huh?" });
			expect(res.statusCode).toBe(409);
			expect(res.json()).toMatchObject({
				code: "changed",
				error: "Changed on GitHub since you opened it",
				current: { id: "C12-0", body: "Why?" },
			});
			const forced = await patch("T12-0", "C12-0", {
				...edit,
				from: "Huh?",
				force: true,
			});
			expect(forced.statusCode).toBe(200);
		});

		it("502 for GitHub's trouble; 503 once the session is closed", async () => {
			await setup({ failNext: { op: "edit", status: 502 } });
			expect((await patch("T12-0", "C12-0", edit)).statusCode).toBe(502);
			await setup({ failNext: { op: "delete", status: 500 } });
			expect((await del("T12-1", "C12-1")).statusCode).toBe(502);
			// crb shutting down.
			await registry.closeAll();
			expect((await patch("T12-0", "C12-0", edit)).statusCode).toBe(503);
			expect((await del("T12-1", "C12-1")).statusCode).toBe(503);
		});
	});

	describe("the agent", () => {
		let fake: ReturnType<typeof useFakeAcp>;
		beforeEach(async () => {
			fake = useFakeAcp(pr.repo.path, {
				agent: { name: "fake-acp", version: "1.0.0" },
				answers: [{ text: "Two writers race." }],
			});
			// The spawned agent answers through this server's /mcp.
			setServerMcp({ url: `http://${host}/mcp`, key: null });
			// Nothing spawns by itself: the reviewer's Spawn, in this review.
			const start = await post("/api/agent/start");
			expect(start.statusCode, start.body).toBe(200);
		});
		afterEach(async () => {
			// The agent goes with its session, before the env it ran in.
			await registry.closeAll();
			fake.restore();
			setServerMcp(null);
		});
		const span = () => ({
			subject: "line",
			path: "a.txt",
			commit: pr.head(),
			side: "RIGHT",
			line: 2,
			startSide: "RIGHT",
			startLine: 2,
		});
		const ask = (over: Record<string, unknown> = {}) =>
			post("/api/agent/threads", {
				clientId: "q1",
				text: "Why?",
				span: span(),
				...over,
			});
		const answeredThreads = async (n: number): Promise<AgentThread[]> => {
			let threads: AgentThread[] = [];
			await vi.waitFor(
				async () => {
					({ threads } = await get("/api/agent/threads"));
					expect(threads.filter((t) => !t.waiting)).toHaveLength(n);
				},
				{ timeout: 20_000, interval: 20 },
			);
			return threads;
		};

		it("asks, streams nothing held, answers, follows up, resolves, cancels", async () => {
			const res = await ask();
			expect(res.statusCode, res.body).toBe(200);
			const opened: AgentThread = res.json();
			expect(opened).toMatchObject({
				anchor: span(),
				openedBy: "human",
				waiting: true,
				resolved: false,
				messages: [{ by: "human", text: "Why?" }],
			});
			expect(opened).not.toHaveProperty("clientId");
			const [t] = await answeredThreads(1);
			expect(t?.messages[1]).toMatchObject({
				by: "ai",
				text: "Two writers race.",
				stop: "end_turn",
			});
			expect(t?.code?.rows.length).toBeGreaterThan(0);
			// Ready once its turn (next found none) ends.
			await vi.waitFor(
				async () => {
					const status: AgentStatus = await get("/api/agent");
					expect(status).toMatchObject({
						state: "ready",
						configured: true,
						agent: { name: "fake-acp", version: "1.0.0", via: "acp" },
						waiting: 0,
					});
				},
				{ timeout: 20_000, interval: 20 },
			);
			const more = await post(`/api/agent/threads/${t?.id}/messages`, {
				clientId: "m1",
				text: "Both?",
			});
			expect(more.statusCode, more.body).toBe(200);
			expect(more.json().waiting).toBe(true);
			await vi.waitFor(
				async () => {
					const { threads } = await get("/api/agent/threads");
					expect(threads[0].messages).toHaveLength(4);
				},
				{ timeout: 20_000, interval: 20 },
			);
			const resolved = await post(`/api/agent/threads/${t?.id}/resolved`, {
				resolved: true,
			});
			expect(resolved.statusCode).toBe(200);
			expect(resolved.json().resolved).toBe(true);
			const cancel = await post("/api/agent/cancel");
			expect(cancel.statusCode).toBe(200);
			expect(cancel.json()).toEqual({ ok: true });
		});

		it("POST agent/threads twice with one clientId → one thread", async () => {
			const [a, b] = await Promise.all([ask(), ask()]);
			expect(a.json().id).toBe(b.json().id);
			expect((await get("/api/agent/threads")).threads).toHaveLength(1);
		});

		it("POST agent/threads takes review: true", async () => {
			const bad = await post("/api/agent/threads", {
				clientId: "r0",
				text: "Overall?",
				review: true,
				span: span(),
			});
			expect(bad.statusCode, bad.body).toBe(400);
			for (const review of [false, "yes", 1]) {
				const res = await post("/api/agent/threads", {
					clientId: "r0",
					text: "Overall?",
					review,
				});
				expect(res.statusCode, JSON.stringify(review)).toBe(400);
			}
			expect((await get("/api/agent/threads")).threads).toHaveLength(0);
			const res = await post("/api/agent/threads", {
				clientId: "r1",
				text: "Overall?",
				review: true,
			});
			expect(res.statusCode, res.body).toBe(200);
			const t: AgentThread = res.json();
			expect(t.anchor).toEqual({ subject: "review" });
			expect(t).toMatchObject({ openedBy: "human", resolved: false });
			const second = await post("/api/agent/threads", {
				clientId: "r2",
				text: "And?",
				review: true,
			});
			expect(second.statusCode).toBe(409);
			expect(second.json()).toMatchObject({
				error: expect.any(String),
				thread: t.id,
			});
			const resolve = await post(`/api/agent/threads/${t.id}/resolved`, {
				resolved: true,
			});
			expect(resolve.statusCode).toBe(409);
			expect((await get("/api/agent/threads")).threads).toHaveLength(1);
		});

		it("400 on a bad span, a blank or too long text, a bad clientId, an unsafe path", async () => {
			for (const bad of [
				{ span: { ...span(), side: undefined } },
				{ span: { ...span(), commit: "nope" } },
				{ span: { ...span(), path: "../x" } },
				{ span: { ...span(), path: "/etc/passwd" } },
				{ text: " " },
				{ text: "x".repeat(32769) },
				{ clientId: "no spaces" },
			]) {
				const res = await ask(bad);
				expect(res.statusCode, JSON.stringify(bad)).toBe(400);
				expect(res.json().error).toEqual(expect.any(String));
			}
			expect((await get("/api/agent/threads")).threads).toHaveLength(0);
		});

		it("404 for a thread that isn't there", async () => {
			const res = await post(
				"/api/agent/threads/01k9e6m2q8x4v7c3n5b0h1j2t6/messages",
				{ clientId: "m1", text: "Hi" },
			);
			expect(res.statusCode).toBe(404);
		});

		it("POST threads with agentThread: GitHub's new thread takes the conversation; a refused post links nothing", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [], reviews: [] },
					},
				},
			});
			await get("/api/overview?maxAge=0");
			const opened: AgentThread = (await ask()).json();
			const comment = {
				clientId: "n1",
				body: "Why a lock?",
				attemptedAt: new Date().toISOString(),
				retry: false,
				path: "a.txt",
				commit: pr.head(),
				subject: "line",
				side: "RIGHT",
				line: 2,
				agentThread: opened.id,
			};
			const anchorNow = async () =>
				((await get("/api/agent/threads")).threads as AgentThread[]).map(
					(t) => [t.id, t.anchor],
				);
			// Refused (the PR moved on): no link.
			const stale = await postThread({
				...comment,
				clientId: "n0",
				commit: "f".repeat(40),
			});
			expect(stale.statusCode).toBe(409);
			expect(await anchorNow()).toEqual([[opened.id, span()]]);
			const bad = await postThread({
				...comment,
				agentThread: "NOT-A-ULID",
			});
			expect(bad.statusCode).toBe(400);
			const res = await postThread(comment);
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json()).toMatchObject({
				thread: { id: "T12-0" },
				agentThread: opened.id,
			});
			const linked = [
				opened.id,
				{ ...span(), subject: "thread", thread: "T12-0" },
			];
			expect(await anchorNow()).toEqual([linked]);
			// A resend finds the thread posted and links nothing new.
			const again = await postThread({ ...comment, retry: true });
			expect(again.statusCode, again.body).toBe(200);
			expect(again.json().agentThread).toBe(opened.id);
			expect(await anchorNow()).toEqual([linked]);
			// The thread's agent button finds this conversation.
			const there = await post("/api/agent/threads", {
				clientId: "g1",
				text: "Fixed?",
				thread: "T12-0",
			});
			expect(there.statusCode).toBe(409);
			expect(there.json()).toMatchObject({ thread: opened.id });
		});

		it("POST threads answers once GitHub took the comment, its thread's id read after (held): the conversation joins once it's in, a reload's reads wait for it (CAR-603)", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [], reviews: [] },
					},
				},
			});
			const { readId } = await get("/api/overview?maxAge=0");
			await get(`/api/threads?read=${readId}&stage=summary`);
			const opened: AgentThread = (await ask()).json();
			const path = process.env.CRB_FAKE_GH ?? "";
			// GitHub's GraphQL list of threads (where the new one's id is) held.
			const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
			writeFileAtomic(path, JSON.stringify({ ...s, hold: ["threads"] }));
			const comment = {
				clientId: "n1",
				body: "Why a lock?",
				attemptedAt: new Date().toISOString(),
				retry: false,
				path: "a.txt",
				commit: pr.head(),
				subject: "line",
				side: "RIGHT",
				line: 2,
				agentThread: opened.id,
			};
			const res = await post("/api/threads", comment);
			expect(res.statusCode, res.body).toBe(200);
			// GitHub's answer to the post: the comment, its thread a stand-in.
			expect(res.json()).toMatchObject({
				pending: true,
				thread: {
					id: "posted:n1",
					path: "a.txt",
					line: 2,
					body: "Why a lock?",
					resolved: false,
				},
				comments: {
					threadId: "posted:n1",
					comments: [{ body: "Why a lock?" }],
				},
				url: expect.stringMatching(/#discussion_r\d+$/),
			});
			expect(res.json()).not.toHaveProperty("agentThread");
			// Asked while held: each waits, none answers yet.
			let found: { statusCode: number; json: () => unknown } | null = null;
			const finding = inject("/api/threads/started/n1").then((r) => {
				found = r;
				return r;
			});
			let listed = false;
			const threads = inject(`/api/threads?read=${readId}&stage=summary`).then(
				(r) => {
					listed = true;
					return r;
				},
			);
			let read = false;
			const agentRead = inject("/api/agent/threads").then((r) => {
				read = true;
				return r;
			});
			// A resend while it's being found answers with it, posting nothing.
			const resend = post("/api/threads", { ...comment, retry: true });
			await vi.waitFor(() =>
				expect(pr.ghLog()).toMatch(/reviewThreads\(last:/),
			);
			expect(found).toBeNull();
			expect(listed).toBe(false);
			expect(read).toBe(false);
			release(path, "threads");
			const answer = (await finding).json() as {
				answer: { thread: { id: string }; agentThread?: string };
			};
			expect(answer.answer).toMatchObject({
				thread: { id: "T12-0" },
				agentThread: opened.id,
			});
			expect((await resend).json()).toMatchObject({
				thread: { id: "T12-0" },
				agentThread: opened.id,
			});
			expect(
				((await threads).json() as { threads: { id: string }[] }).threads.map(
					(t) => t.id,
				),
			).toEqual(["T12-0"]);
			expect(
				((await agentRead).json() as { threads: AgentThread[] }).threads.map(
					(t) => t.anchor,
				),
			).toEqual([{ ...span(), subject: "thread", thread: "T12-0" }]);
			expect(
				pr
					.ghLog()
					.split("\n")
					.filter((l) => /^api -X POST \S+\/pulls\/12\/comments /.test(l)),
			).toHaveLength(1);
		});

		it("crb's shutdown waits for a just-posted thread's id read and its agent link (CAR-601, CAR-603): a restart never leaves the conversation unjoined", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [], reviews: [] },
					},
				},
			});
			const { readId } = await get("/api/overview?maxAge=0");
			await get(`/api/threads?read=${readId}&stage=summary`);
			const opened: AgentThread = (await ask()).json();
			// The link, once the id is in, waits for the test's cue: only the
			// just-posted thread's answer on its way holds it.
			let reached = false;
			let open = () => {};
			const held = new Promise<void>((r) => {
				open = r;
			});
			const real = AgentHost.prototype.link;
			vi.spyOn(AgentHost.prototype, "link").mockImplementation(async function (
				this: AgentHost,
				...args
			) {
				reached = true;
				await held;
				return real.apply(this, args);
			});
			const res = await post("/api/threads", {
				clientId: "n1",
				body: "Why a lock?",
				attemptedAt: new Date().toISOString(),
				retry: false,
				path: "a.txt",
				commit: pr.head(),
				subject: "line",
				side: "RIGHT",
				line: 2,
				agentThread: opened.id,
			});
			expect(res.statusCode, res.body).toBe(200);
			await vi.waitFor(() => expect(reached).toBe(true));
			let settled = false;
			const writes = Session.writesSettled().then(() => {
				settled = true;
			});
			// Past every other write: only the link holds it.
			await quietFor(300, "the shutdown's wait ending before the link");
			expect(settled).toBe(false);
			open();
			await writes;
			vi.mocked(AgentHost.prototype.link).mockRestore();
			expect(
				(
					(await inject("/api/agent/threads")).json() as {
						threads: AgentThread[];
					}
				).threads.map((t) => t.anchor),
			).toEqual([{ ...span(), subject: "thread", thread: "T12-0" }]);
		});

		it("the background read of a just-posted thread's id fails: the find answers it unlinked, and a resend with the conversation (the page's) links it, posting nothing (CAR-603)", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [], reviews: [] },
					},
				},
				failGraphql: "reviewThreads(last:",
			});
			await get("/api/overview?maxAge=0");
			const opened: AgentThread = (await ask()).json();
			const comment = {
				clientId: "n1",
				body: "Why a lock?",
				attemptedAt: new Date().toISOString(),
				retry: false,
				path: "a.txt",
				commit: pr.head(),
				subject: "line",
				side: "RIGHT",
				line: 2,
				agentThread: opened.id,
			};
			const res = await post("/api/threads", comment);
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json().pending).toBe(true);
			// The id read fails: so does a find meanwhile (a 5xx, asked again).
			const failed = await inject("/api/threads/started/n1");
			expect(failed.statusCode).toBeGreaterThanOrEqual(500);
			const path = process.env.CRB_FAKE_GH ?? "";
			const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
			delete s.failGraphql;
			writeFileAtomic(path, JSON.stringify(s));
			// Found now, but the find never links.
			const found = await inject("/api/threads/started/n1");
			expect(found.json().answer.thread.id).toBe("T12-0");
			expect(found.json().answer).not.toHaveProperty("agentThread");
			// The page's resend: the post found, the conversation linked.
			const again = await post("/api/threads", { ...comment, retry: true });
			expect(again.statusCode, again.body).toBe(200);
			expect(again.json()).toMatchObject({
				thread: { id: "T12-0" },
				agentThread: opened.id,
			});
			expect(
				((await get("/api/agent/threads")).threads as AgentThread[]).map(
					(t) => t.anchor,
				),
			).toEqual([{ ...span(), subject: "thread", thread: "T12-0" }]);
			expect(
				pr
					.ghLog()
					.split("\n")
					.filter((l) => /^api -X POST \S+\/pulls\/12\/comments /.test(l)),
			).toHaveLength(1);
		});

		it("POST threads whose link fails: GitHub keeps the thread (200), the conversation stays where it was, the answer says why", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [], reviews: [] },
					},
				},
			});
			await get("/api/overview?maxAge=0");
			const opened: AgentThread = (await ask()).json();
			const anchors = async () =>
				((await get("/api/agent/threads")).threads as AgentThread[]).map(
					(t) => t.anchor,
				);
			const base = {
				body: "Why a lock?",
				attemptedAt: new Date().toISOString(),
				retry: false,
				path: "a.txt",
				commit: pr.head(),
				agentThread: opened.id,
			};
			// Another span than the conversation's (a whole-file comment).
			const other = await postThread({
				...base,
				clientId: "n1",
				subject: "file",
			});
			expect(other.statusCode, other.body).toBe(200);
			expect(other.json()).not.toHaveProperty("agentThread");
			expect(other.json().agentLinkProblem).toEqual({
				thread: opened.id,
				reason: "The comment is on another span than the conversation",
			});
			expect(await anchors()).toEqual([span()]);
			// Moved already: a second thread from it can't take it.
			const line = { ...base, subject: "line", side: "RIGHT", line: 2 };
			const first = await postThread({ ...line, clientId: "n2" });
			expect(first.json().agentThread).toBe(opened.id);
			const firstId = first.json().thread.id;
			const second = await postThread({ ...line, clientId: "n3" });
			expect(second.statusCode, second.body).toBe(200);
			expect(second.json().agentLinkProblem).toEqual({
				thread: opened.id,
				reason: "This conversation is already on a GitHub thread",
			});
			expect(await anchors()).toEqual([
				{ ...span(), subject: "thread", thread: firstId },
			]);
		});

		/**
		 * PS1 (a check-off on the head), a conversation asked on PS1's line
		 * RIGHT 2, then the PR moves on and PS2 starts on the new head: PS1
		 * is an earlier patch set, read-only (CAR-264).
		 */
		const earlierConversation = async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: { reviewThreads: [], reviews: [] },
					},
				},
			});
			await get("/api/overview?maxAge=0");
			const ps1: ReviewView = await get("/api/review");
			const [key = ""] = keys(ps1);
			await post("/api/review/states", {
				revision: ps1.revision,
				changes: [{ key, state: "reviewed" }],
			});
			const h1 = pr.head();
			const opened: AgentThread = (await ask()).json();
			await firstHeadCheck();
			const h2 = pr.moveHead({ "later.txt": "later\n" });
			expect((await get("/api/head")).head).toMatchObject({ oid: h2 });
			const head: ReviewView = await get(`/api/review?head=${h2}`);
			const later =
				head.files.find((f) => f.path === "later.txt")?.clusters[0]?.key ?? "";
			const marked = await post("/api/review/states", {
				revision: head.revision,
				changes: [{ key: later, state: "reviewed" }],
			});
			expect(marked.statusCode, marked.body).toBe(200);
			const info: SessionInfo = await get("/api/session");
			expect(info.patchsets.map((p) => p.head)).toEqual([h1, h2]);
			// As the page sends it (targetOf of the card's earlier span): the
			// conversation's span on PS1's commit, marked earlier.
			const comment = {
				clientId: "e1",
				body: "Why add it, then drop it?",
				attemptedAt: new Date().toISOString(),
				retry: false,
				path: "a.txt",
				commit: h1,
				subject: "line",
				side: "RIGHT",
				line: 2,
				earlier: true,
				agentThread: opened.id,
			};
			return { h1, h2, opened, comment };
		};
		/** The threads the fake gh stores for PR 12 (with what it removed). */
		const storedThreads = () =>
			(
				JSON.parse(readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8")) as {
					prs: Record<
						string,
						{
							graphql?: {
								reviewThreads: {
									line: number | null;
									diffSide: string;
									removed?: boolean;
									first: {
										nodes: { originalCommit: { oid: string } }[];
									};
								}[];
							};
						}
					>;
				}
			).prs[12]?.graphql?.reviewThreads ?? [];
		const commentPosts = () =>
			pr
				.ghLog()
				.split("\n")
				.filter((l) =>
					/^api -X POST repos\/acme\/widget\/pulls\/12\/comments /.test(l),
				);

		/**
		 * A force-push: the PR's head becomes a new commit on the merge base,
		 * so the earlier heads are no longer among its commits. The fake gh's
		 * scenario keeps what it stored.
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
			editScenario((s) => {
				const pr12 = s.prs[12];
				if (!pr12?.view) throw new Error("no PR 12");
				pr12.view = { ...pr12.view, headRefOid: rewritten };
			});
		};
		const editScenario = (edit: (s: Scenario) => void) => {
			const path = process.env.CRB_FAKE_GH ?? "";
			const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
			edit(s);
			writeFileAtomic(path, JSON.stringify(s, null, "\t"));
		};

		it("POST threads from a conversation on an earlier patch set's line: posted on that patch set's commit as a direct comment there is (its checks), the conversation joins it (CAR-264)", async () => {
			const { h1, opened, comment } = await earlierConversation();
			const res = await postThread(comment);
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json().agentThread).toBe(opened.id);
			// On PS1's commit, its RIGHT line, as an earlier comment: the
			// PR's commits were checked first, no patch set started.
			expect(storedThreads().at(-1)).toMatchObject({
				line: 2,
				diffSide: "RIGHT",
				first: {
					nodes: [expect.objectContaining({ originalCommit: { oid: h1 } })],
				},
			});
			expect(pr.ghLog()).toMatch(/pulls\/12\/commits/);
			expect(
				((await get("/api/session")) as SessionInfo).patchsets,
			).toHaveLength(2);
			const [t] = (await get("/api/agent/threads")).threads as AgentThread[];
			expect(t?.anchor).toMatchObject({ subject: "thread", commit: h1 });
		});

		it("POST threads from a conversation on an earlier patch set's line whose commit a force-push dropped: refused before GitHub, nothing posted, the conversation stays (CAR-264)", async () => {
			const { comment } = await earlierConversation();
			forcePush();
			const before = storedThreads().length;
			const sent = commentPosts().length;
			const res = await postThread(comment);
			expect(res.statusCode, res.body).toBe(400);
			expect(res.json().error).toMatch(/no longer in the PR/);
			expect(commentPosts()).toHaveLength(sent);
			expect(storedThreads()).toHaveLength(before);
			const [t] = (await get("/api/agent/threads")).threads as AgentThread[];
			expect(t?.anchor).toMatchObject({ subject: "line", line: 2 });
		});

		it("POST threads from a conversation on an earlier patch set's line, a force-push while the post is out: GitHub moves it onto the new head, so it is removed again, refused with why, the conversation stays (CAR-264)", async () => {
			const { comment } = await earlierConversation();
			const before = storedThreads().length;
			editScenario((s) => {
				s.hold = ["comment"];
			});
			const out = postThread(comment);
			// The post is out (held at GitHub): the PR is force-pushed meanwhile.
			await vi.waitFor(() => expect(commentPosts()).toHaveLength(1), {
				timeout: 10_000,
			});
			forcePush();
			release(process.env.CRB_FAKE_GH ?? "", "comment");
			const res = await out;
			expect(res.statusCode, res.body).toBe(409);
			expect(res.json()).toMatchObject({ code: "stale" });
			expect(res.json().error).toMatch(/force-push/);
			// Removed again: nothing of it left on GitHub.
			expect(pr.ghLog()).toMatch(
				/-X DELETE repos\/acme\/widget\/pulls\/comments\//,
			);
			expect(storedThreads()).toHaveLength(before + 1);
			expect(storedThreads().at(-1)).toMatchObject({ removed: true });
			const [t] = (await get("/api/agent/threads")).threads as AgentThread[];
			expect(t?.anchor).toMatchObject({ subject: "line", line: 2 });
		});

		it("join: Approve and Deny race, the second is 409; Detach; start", async () => {
			const { session } = await registry.open({ pr: pr.arg });
			const host = session.agent;
			if (!host) throw new Error("no agent");
			const who = { name: "carbonless · main", machine: "devbox" };
			const { request } = host.join.request(who);
			const pending: AgentStatus = await get("/api/agent");
			expect(pending.joinRequest).toMatchObject({ id: request, ...who });
			const [a, b] = await Promise.all([
				post(`/api/agent/join/${request}`, { approve: true }),
				post(`/api/agent/join/${request}`, { approve: false }),
			]);
			expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
			const loser = a.statusCode === 409 ? a : b;
			expect(loser.json()).toMatchObject({ code: "stale-join" });
			// Whichever came first: Approve gives one token, Deny none.
			const outcome = await host.join.outcome(request, 0);
			if (a.statusCode === 409) {
				expect(outcome.state).toBe("denied");
				return;
			}
			expect(outcome.state).toBe("approved");
			const joined: AgentStatus = await get("/api/agent");
			expect(joined).toMatchObject({
				via: "mcp",
				joined: who,
				agent: { name: who.name, via: "mcp", machine: who.machine },
			});
			expect(joined.spawned).toBeUndefined();
			expect(joined.joinRequest).toBeUndefined();
			const off = await post("/api/agent/detach");
			expect(off.statusCode, off.body).toBe(200);
			const left: AgentStatus = await get("/api/agent");
			expect(left.left).toMatchObject({ ...who, why: "disconnected" });
			expect(left.state).toBe("off");
			expect(left.spawned).toBeUndefined();
			const start = await post("/api/agent/start");
			expect(start.statusCode, start.body).toBe(200);
			expect((await get("/api/agent")).spawned).toBe(true);
		});

		it("the one-time setups done (CAR-160): Invite on an approved join only, Spawn on a start, each its own", async () => {
			const done = async () => {
				const res = await app.inject({
					method: "GET",
					url: "/api/config/agent/setup",
					headers: { host },
				});
				expect(res.statusCode, res.body).toBe(200);
				return res.json();
			};
			// The state dir is the file's: start from none done.
			rmSync(
				join(process.env.XDG_STATE_HOME as string, "carbonless", "agent-setup"),
				{ recursive: true, force: true },
			);
			expect(await done()).toEqual({ invite: false, spawn: false });
			const { session } = await registry.open({ pr: pr.arg });
			const agent = session.agent;
			if (!agent) throw new Error("no agent");
			const who = { name: "carbonless · main", machine: "devbox" };
			// Declined: not done.
			const first = agent.join.request(who).request;
			const deny = await post(`/api/agent/join/${first}`, { approve: false });
			expect(deny.statusCode, deny.body).toBe(200);
			expect(await done()).toEqual({ invite: false, spawn: false });
			// A stale answer (nothing pending) records nothing.
			const stale = await post(`/api/agent/join/${first}`, { approve: true });
			expect(stale.statusCode).toBe(409);
			expect(await done()).toEqual({ invite: false, spawn: false });
			const second = agent.join.request(who).request;
			const ok = await post(`/api/agent/join/${second}`, { approve: true });
			expect(ok.statusCode, ok.body).toBe(200);
			expect(await done()).toEqual({ invite: true, spawn: false });
			const start = await post("/api/agent/start");
			expect(start.statusCode, start.body).toBe(200);
			expect(await done()).toEqual({ invite: true, spawn: true });
		});

		it("POST /agent/detach answers ok and the status says off", async () => {
			expect((await get("/api/agent")).spawned).toBe(true);
			const res = await post("/api/agent/detach");
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json()).toEqual({ ok: true });
			const s: AgentStatus = await get("/api/agent");
			expect(s.state).toBe("off");
			expect(s.spawned).toBeUndefined();
			// A joined session: Detach ends its join (disconnected).
			const { session } = await registry.open({ pr: pr.arg });
			const host = session.agent;
			if (!host) throw new Error("no agent");
			const who = { name: "carbonless · main", machine: "devbox" };
			const { request } = host.join.request(who);
			await host.join.answer(request, true);
			expect((await get("/api/agent")).joined).toMatchObject(who);
			const again = await post("/api/agent/detach");
			expect(again.statusCode, again.body).toBe(200);
			const left: AgentStatus = await get("/api/agent");
			expect(left.joined).toBeUndefined();
			expect(left.left).toMatchObject({ ...who, why: "disconnected" });
		});

		it("a hidden tab's join poll: the pending request, without opening, keeping or waking the review", async () => {
			const { session } = await registry.open({ pr: pr.arg });
			const agent = session.agent;
			if (!agent) throw new Error("no agent");
			const runner = (agent as unknown as { runner: { status(): unknown } })
				.runner;
			const runnerStatus = vi.spyOn(runner, "status");
			const hostStatus = vi.spyOn(agent, "status");
			const lookup = vi.spyOn(registry, "get");
			const touch = vi.spyOn(registry, "touch");
			const open = vi.spyOn(registry, "open");
			const used = () =>
				registry.list().find((e) => e.session.id === id)?.lastUsed;
			const before = used();
			const poll = async () => {
				const res = await app.inject({
					url: `/api/r/${id}/agent/join`,
					headers: { host },
				});
				expect(res.statusCode, res.body).toBe(200);
				return res.json();
			};
			expect(await poll()).toEqual({});
			const who = { name: "carbonless · main", machine: "devbox" };
			const { request } = agent.join.request(who);
			const pending = await poll();
			expect(pending).toEqual({
				joinRequest: expect.objectContaining({ id: request, ...who }),
			});
			// Nothing else of the status: no state, no threads count.
			expect(Object.keys(pending)).toEqual(["joinRequest"]);
			// Not a use, no status read, no lookup that opens.
			expect(runnerStatus).not.toHaveBeenCalled();
			expect(hostStatus).not.toHaveBeenCalled();
			expect(lookup).not.toHaveBeenCalled();
			expect(touch).not.toHaveBeenCalled();
			expect(used()).toBe(before);
			// A review that isn't open stays closed.
			await registry.closeAll();
			expect(await poll()).toEqual({});
			expect(open).not.toHaveBeenCalled();
			expect(lookup).not.toHaveBeenCalled();
			expect(registry.list()).toHaveLength(0);
		});

		it("join answers: 400 on a bad body or id", async () => {
			for (const [url, body] of [
				["/api/agent/join/01k9e6m2q8x4v7c3n5b0h1j2t6", {}],
				["/api/agent/join/01k9e6m2q8x4v7c3n5b0h1j2t6", { approve: "yes" }],
				["/api/agent/join/not-an-id", { approve: true }],
			] as const) {
				const res = await post(url, body);
				expect(res.statusCode, url).toBe(400);
			}
			const stale = await post("/api/agent/join/01k9e6m2q8x4v7c3n5b0h1j2t6", {
				approve: true,
			});
			expect(stale.statusCode).toBe(409);
		});

		it("GET agent/placements: by head or patch set; 400 for both, neither or a bad oid; 404 for an unknown patch set", async () => {
			expect((await ask()).statusCode).toBe(200);
			const h1 = pr.head();
			const byHead = await get(`/api/agent/placements?head=${h1}`);
			expect(byHead).toMatchObject({
				revision: await revision(),
				threads: [
					{
						placement: {
							kind: "placed",
							anchor: { path: "a.txt", line: 2 },
						},
					},
				],
			});
			const ps1: ReviewView = await get("/api/review");
			const [key = ""] = keys(ps1);
			await post("/api/review/states", {
				revision: ps1.revision,
				changes: [{ key, state: "reviewed" }],
			});
			expect(await get("/api/agent/placements?ps=1")).toMatchObject({
				revision: ps1.revision,
				threads: [{ placement: { kind: "placed" } }],
			});
			for (const bad of [
				"",
				`ps=1&head=${h1}`,
				"head=main",
				"head=abc",
				"ps=0",
			]) {
				expect(
					(await inject(`/api/agent/placements?${bad}`)).statusCode,
					bad,
				).toBe(400);
			}
			expect((await inject("/api/agent/placements?ps=9")).statusCode).toBe(404);
		});

		it("a viewer session has no agent: 404 no-agent", async () => {
			const viewer = await registry.open({
				pr: pr.arg,
				viewer: "someone-else",
			});
			for (const [method, url] of [
				["GET", "/api/agent"],
				["GET", "/api/agent/threads"],
				["GET", `/api/agent/placements?head=${pr.head()}`],
				["POST", "/api/agent/cancel"],
				["POST", "/api/agent/start"],
				["POST", "/api/agent/detach"],
			] as const) {
				const res = await inject(r(url, viewer.id), { method });
				expect(res.statusCode).toBe(404);
				expect(res.json()).toMatchObject({ code: "no-agent" });
			}
		});

		it("refuses agent writes from another origin like other writes", async () => {
			for (const [method, url, payload] of [
				[
					"POST",
					"/api/agent/threads",
					{ clientId: "q", text: "x", span: span() },
				],
				[
					"POST",
					"/api/agent/join/01k9e6m2q8x4v7c3n5b0h1j2t6",
					{ approve: true },
				],
				["POST", "/api/agent/start", {}],
				["POST", "/api/agent/spawn", { command: "x" }],
				["POST", "/api/agent/detach", {}],
				["PUT", "/api/config/agent", null],
				["PUT", "/api/questions/span", { questions: ["x"] }],
				["DELETE", "/api/questions/span", null],
			] as const) {
				const res = await app.inject({
					method,
					url:
						url.startsWith("/api/config") || url.startsWith("/api/questions")
							? url
							: r(url),
					payload: JSON.stringify(payload),
					headers: {
						host,
						origin: "http://evil.example",
						"content-type": "application/json",
					},
				});
				expect(res.statusCode, url).toBe(403);
			}
		});

		describe("on GitHub threads", () => {
			/** Two GitHub threads on a.txt (T12-0 on line 2, T12-1 on line 26), read again. */
			const github = async (
				over: Partial<Scenario> = {},
				{ resolved = false, only }: { resolved?: boolean; only?: number } = {},
			) => {
				const head = pr.head();
				// Fixed ids: dropping one thread doesn't rename the other.
				const all = [
					Object.assign(
						reviewThread({ path: "a.txt", line: 2, isResolved: resolved }, [
							threadComment({ login: "rev", text: "Why?", commit: head }),
						]),
						{ id: "T12-0" },
					),
					Object.assign(
						reviewThread({ path: "a.txt", line: 26 }, [
							threadComment({ login: "rev", text: "And?", commit: head }),
						]),
						{ id: "T12-1" },
					),
				];
				pr.scenario({
					...over,
					prs: {
						12: {
							view: prView({ headRefOid: head, baseRefName: "main" }),
							graphql: {
								reviewThreads:
									only === undefined ? all : all.slice(only, only + 1),
								// An --as-of review finds the head by them.
								commits: [
									{
										commit: {
											oid: head,
											committedDate: "2026-01-01T00:00:00Z",
										},
									},
								],
							},
						},
					},
				});
				await get("/api/overview?maxAge=0");
			};
			/** Patch set 1, made by a check-off. */
			const patchset1 = async () => {
				const view: ReviewView = await get("/api/review");
				const [key = ""] = keys(view);
				await post("/api/review/states", {
					revision: view.revision,
					changes: [{ key, state: "reviewed" }],
				});
				const info: SessionInfo = await get("/api/session");
				const ps = info.patchsets[0];
				if (!ps) throw new Error("no patch set");
				return ps;
			};
			const askThread = (over: Record<string, unknown> = {}) =>
				post("/api/agent/threads", {
					clientId: "g1",
					text: "Fixed?",
					thread: "T12-0",
					...over,
				});
			const threadAnchor = () => ({
				subject: "thread",
				thread: "T12-0",
				path: "a.txt",
				commit: pr.head(),
				side: "RIGHT",
				line: 2,
				startSide: "RIGHT",
				startLine: 2,
			});
			/** Drops T12-0 from GitHub (T12-1 alone is listed), read again. */
			const goneFromGithub = () => github({}, { only: 1 });

			it("POST agent/threads with thread opens a thread conversation", async () => {
				await github();
				const ps = await patchset1();
				const res = await askThread({
					view: { target: { patchset: 1 }, from: { branch: true } },
				});
				expect(res.statusCode, res.body).toBe(200);
				const t: AgentThread = res.json();
				expect(t.anchor).toEqual(threadAnchor());
				expect(t).toMatchObject({ resolved: false, openedBy: "human" });
				expect(t).not.toHaveProperty("orphaned");
				expect(t.messages[0]).toMatchObject({
					by: "human",
					text: "Fixed?",
					view: {
						target: { patchset: 1 },
						from: { branch: true },
						left: ps.mergeBase,
						right: ps.head,
					},
				});
			});

			it("POST agent/threads for a thread that has one answers 409 with its id", async () => {
				await github();
				const first: AgentThread = (await askThread()).json();
				// A resend of the same opening is that thread, not a conflict.
				const resend = await askThread();
				expect(resend.statusCode, resend.body).toBe(200);
				expect(resend.json().id).toBe(first.id);
				const other = await askThread({ clientId: "g2" });
				expect(other.statusCode).toBe(409);
				expect(other.json()).toMatchObject({ thread: first.id });
				expect((await get("/api/agent/threads")).threads).toHaveLength(1);
			});

			it("POST agent/threads with an unknown, empty or deleted thread id answers 400", async () => {
				await github({ deletedThreads: ["T12-1"] });
				for (const bad of [
					{ thread: "T12-9" },
					{ thread: "" },
					{ thread: "T12-1" },
					{ thread: "x".repeat(201) },
					{ thread: 7 },
					// Both a span and a thread, or neither.
					{ span: span() },
					{ thread: undefined },
					// A view of a patch set that isn't one, or a head that isn't an OID.
					{ view: { target: { patchset: 9 }, from: { branch: true } } },
					{ view: { target: { head: "main" }, from: { branch: true } } },
					{ view: { target: { patchset: 1 } } },
				]) {
					const res = await askThread(bad);
					expect(res.statusCode, JSON.stringify(bad)).toBe(400);
					expect(res.json().error).toEqual(expect.any(String));
				}
				expect((await get("/api/agent/threads")).threads).toHaveLength(0);
			});

			it("POST agent/threads/:tid/messages stores view", async () => {
				await github();
				const ps = await patchset1();
				const t: AgentThread = (await askThread()).json();
				const head = pr.head();
				const res = await post(`/api/agent/threads/${t.id}/messages`, {
					clientId: "m1",
					text: "And now?",
					view: { target: { head }, from: { patchset: 1 } },
				});
				expect(res.statusCode, res.body).toBe(200);
				const sent = res
					.json()
					.messages.find(
						(m: AgentThread["messages"][0]) => m.text === "And now?",
					);
				expect(sent?.view).toEqual({
					target: { head },
					from: { patchset: 1 },
					left: ps.head,
					right: head,
					// The merge base its old lines name (CAR-276).
					base: ps.mergeBase,
				});
				const bad = await post(`/api/agent/threads/${t.id}/messages`, {
					clientId: "m2",
					text: "?",
					view: { target: { patchset: 4 }, from: { branch: true } },
				});
				expect(bad.statusCode).toBe(400);
			});

			it("POST agent/threads/:tid/seen marks seen; a second identical call writes nothing", async () => {
				await github();
				const t: AgentThread = (await askThread()).json();
				const [answered] = await answeredThreads(1);
				expect(answered?.unread).toBe(true);
				const ai = answered?.messages.find((m) => m.by === "ai");
				// Ref writes: a no-op never gets as far as one.
				const appends = vi.spyOn(RefStore.prototype, "transaction");
				const seen = await post(`/api/agent/threads/${t.id}/seen`, {
					upTo: ai?.id,
				});
				expect(seen.statusCode, seen.body).toBe(200);
				expect(seen.json()).toMatchObject({ unread: false, seenUpTo: ai?.id });
				expect(appends).toHaveBeenCalledTimes(1);
				const again = await post(`/api/agent/threads/${t.id}/seen`, {
					upTo: ai?.id,
				});
				expect(again.statusCode).toBe(200);
				expect(appends).toHaveBeenCalledTimes(1);
				for (const upTo of [undefined, "nope", "01k9e6m2q8x4v7c3n5b0h1j2t6"]) {
					const bad = await post(`/api/agent/threads/${t.id}/seen`, { upTo });
					expect(bad.statusCode, String(upTo)).toBe(400);
				}
				appends.mockRestore();
			});

			it("POST agent/threads/:tid/posted records a posted comment block once; bad bodies are 400", async () => {
				await github();
				const t: AgentThread = (await askThread()).json();
				const [answered] = await answeredThreads(1);
				const ai = answered?.messages.find((m) => m.by === "ai");
				const body = {
					message: ai?.id,
					block: 0,
					github: {
						thread: "PRRT_1",
						comment: "PRRC_1",
						url: "https://github.com/o/r/pull/1#discussion_r1",
					},
					text: "Why one retry?",
				};
				// Ref writes: a no-op never gets as far as one.
				const appends = vi.spyOn(RefStore.prototype, "transaction");
				const res = await post(`/api/agent/threads/${t.id}/posted`, body);
				expect(res.statusCode, res.body).toBe(200);
				const msg = (res.json() as AgentThread).messages.find(
					(m) => m.id === ai?.id,
				);
				expect(msg?.posted).toEqual([
					{
						block: 0,
						url: body.github.url,
						at: expect.any(String),
						text: "Why one retry?",
					},
				]);
				const again = await post(`/api/agent/threads/${t.id}/posted`, body);
				expect(again.statusCode).toBe(200);
				expect(appends).toHaveBeenCalledTimes(1);
				for (const bad of [
					{ ...body, message: "nope" },
					{ ...body, message: "01k9e6m2q8x4v7c3n5b0h1j2t6" },
					{ ...body, block: -1 },
					{ ...body, block: "0" },
					{ ...body, github: { ...body.github, url: "http://x" } },
					{ ...body, github: undefined },
					{ ...body, text: "" },
				]) {
					const r = await post(`/api/agent/threads/${t.id}/posted`, bad);
					expect(r.statusCode, JSON.stringify(bad)).toBe(400);
				}
				appends.mockRestore();
			});

			it("POST agent/threads/:tid/resolved answers 409 for a live thread conversation and works for an orphan", async () => {
				await github();
				const t: AgentThread = (await askThread()).json();
				const live = await post(`/api/agent/threads/${t.id}/resolved`, {
					resolved: true,
				});
				expect(live.statusCode).toBe(409);
				await goneFromGithub();
				const orphan = await post(`/api/agent/threads/${t.id}/resolved`, {
					resolved: true,
				});
				expect(orphan.statusCode, orphan.body).toBe(200);
				expect(orphan.json()).toMatchObject({ resolved: true, orphaned: true });
			});

			it("GET agent/threads returns unread on span and thread conversations, and orphans as span threads", async () => {
				await github();
				const conv: AgentThread = (await askThread()).json();
				await answeredThreads(1);
				const spanThread: AgentThread = (await ask()).json();
				const threads = await answeredThreads(2);
				const byId = new Map(threads.map((t) => [t.id, t]));
				expect(byId.get(conv.id)).toMatchObject({
					unread: true,
					anchor: threadAnchor(),
				});
				expect(byId.get(spanThread.id)?.unread).toBe(true);
				await goneFromGithub();
				const after: AgentThread[] = (await get("/api/agent/threads")).threads;
				expect(after.find((t) => t.id === conv.id)).toMatchObject({
					orphaned: true,
					anchor: { ...span(), subject: "line" },
				});
			});

			it("GET agent/placements leaves live thread conversations out and traces orphans", async () => {
				await github();
				const conv: AgentThread = (await askThread()).json();
				const spanThread: AgentThread = (await ask()).json();
				const placed = await get(`/api/agent/placements?head=${pr.head()}`);
				expect(placed.threads.map((p: { id: string }) => p.id)).toEqual([
					spanThread.id,
				]);
				await goneFromGithub();
				const after = await get(`/api/agent/placements?head=${pr.head()}`);
				expect(
					new Map(
						after.threads.map((p: { id: string; placement: unknown }) => [
							p.id,
							p.placement,
						]),
					).get(conv.id),
				).toMatchObject({ kind: "placed", anchor: { path: "a.txt", line: 2 } });
			});

			it("--viewer and --as-of reviews refuse a thread open", async () => {
				await github();
				for (const req of [
					{ pr: pr.arg, viewer: "someone-else" },
					{ pr: pr.arg, asOf: "2099-01-01T00:00:00Z" },
				]) {
					const other = await registry.open(req);
					const res = await inject(r("/api/agent/threads", other.id), {
						method: "POST",
						payload: { clientId: "g1", text: "Fixed?", thread: "T12-0" },
					});
					expect(res.statusCode, JSON.stringify(req)).toBe(404);
					expect(res.json()).toMatchObject({ code: "no-agent" });
				}
			});

			it("a resent message after the GitHub thread was resolved returns the stored message", async () => {
				await github();
				const t: AgentThread = (await askThread()).json();
				const send = () =>
					post(`/api/agent/threads/${t.id}/messages`, {
						clientId: "m1",
						text: "Still?",
					});
				expect((await send()).statusCode).toBe(200);
				const resolve = await post("/api/threads/T12-0/resolved", {
					resolved: true,
				});
				expect(resolve.statusCode, resolve.body).toBe(200);
				const again = await send();
				expect(again.statusCode, again.body).toBe(200);
				const texts = (again.json() as AgentThread).messages
					.filter((m) => m.by === "human")
					.map((m) => m.text);
				expect(texts).toEqual(["Fixed?", "Still?"]);
			});

			it("a resent open after the thread was deleted returns the stored thread", async () => {
				await github();
				const first: AgentThread = (await askThread()).json();
				await github({ deletedThreads: ["T12-0"] });
				const again = await askThread();
				expect(again.statusCode, again.body).toBe(200);
				expect(again.json().id).toBe(first.id);
				expect((await get("/api/agent/threads")).threads).toHaveLength(1);
			});

			it("GET agent/threads with gh failing marks thread conversations githubUnknown, and a message answers 502", async () => {
				await github();
				const t: AgentThread = (await askThread()).json();
				const spanThread: AgentThread = (await ask()).json();
				// GitHub's review threads can't be read any more: a new read, kept.
				await github({ failGraphql: "reviewThreads" }).catch(() => {});
				const { threads } = await get("/api/agent/threads");
				const byId = new Map((threads as AgentThread[]).map((x) => [x.id, x]));
				expect(byId.get(t.id)).toMatchObject({
					githubUnknown: true,
					resolved: false,
					anchor: threadAnchor(),
				});
				expect(byId.get(t.id)).not.toHaveProperty("orphaned");
				expect(byId.get(spanThread.id)).not.toHaveProperty("githubUnknown");
				const before = byId.get(t.id)?.messages.length;
				const res = await post(`/api/agent/threads/${t.id}/messages`, {
					clientId: "m9",
					text: "Now?",
				});
				expect(res.statusCode, res.body).toBe(502);
				const after: AgentThread[] = (await get("/api/agent/threads")).threads;
				expect(after.find((x) => x.id === t.id)?.messages).toHaveLength(
					before ?? -1,
				);
			});

			it("POST agent/threads/:tid/messages answers 409 while the GitHub thread is resolved", async () => {
				await github();
				const t: AgentThread = (await askThread()).json();
				// Resolved through carbonless: the kept read knows at once.
				const resolve = await post("/api/threads/T12-0/resolved", {
					resolved: true,
				});
				expect(resolve.statusCode, resolve.body).toBe(200);
				const ask2 = () =>
					post(`/api/agent/threads/${t.id}/messages`, {
						clientId: "m1",
						text: "Still?",
					});
				expect((await ask2()).statusCode).toBe(409);
				expect((await get("/api/agent/threads")).threads[0]).toMatchObject({
					resolved: true,
				});
				// Unresolved (on GitHub, say): asking works again.
				await github();
				expect((await ask2()).statusCode).toBe(200);
			});
		});

		/** A route outside the review scope (r() would move it in). */
		const raw = (url: string, extra: Record<string, unknown> = {}) =>
			app.inject({ method: "GET", url, headers: { host }, ...extra });

		describe("/api/config/agent", () => {
			const file = () =>
				join(
					process.env.XDG_CONFIG_HOME as string,
					"carbonless",
					"config.json",
				);
			const put = (payload: unknown) =>
				raw("/api/config/agent", {
					method: "PUT",
					payload: JSON.stringify(payload),
					headers: { host, "content-type": "application/json" },
				});

			it("GET says what is configured, with the agent's problems", async () => {
				rmSync(file(), { force: true });
				const read = async () => {
					const res = await raw("/api/config/agent");
					expect(res.statusCode, res.body).toBe(200);
					return res.json();
				};
				expect(await read()).toEqual({ agent: null, problems: [] });
				const agent = {
					command: "claude-agent-acp",
					args: [],
					env: {},
					leash: "open",
				};
				writeFileSync(file(), JSON.stringify({ agent }));
				expect(await read()).toEqual({ agent, problems: [] });
				writeFileSync(
					file(),
					JSON.stringify({
						serve: { port: "x" },
						agent: { ...agent, leash: "strict" },
					}),
				);
				expect(await read()).toEqual({
					agent,
					problems: ['agent.leash "strict" is not available yet; using "open"'],
				});
				writeFileSync(file(), JSON.stringify({ agent: "claude" }));
				expect(await read()).toEqual({
					agent: null,
					problems: ["agent must be an object or null; agent disabled"],
				});
			});

			it("writes the agent and keeps unknown keys", async () => {
				writeFileSync(
					file(),
					JSON.stringify({ mine: 1, agent: { command: "old", note: "keep" } }),
				);
				const agent = {
					command: "claude-agent-acp",
					args: ["--x"],
					env: { A: "b" },
					leash: "open",
				};
				const res = await put(agent);
				expect(res.statusCode, res.body).toBe(200);
				expect(res.json()).toEqual({
					agent: { ...agent, env: { A: AGENT_ENV_MASK } },
				});
				expect(JSON.parse(readFileSync(file(), "utf8"))).toMatchObject({
					mine: 1,
					agent: { ...agent, note: "keep" },
				});
				const off = await put(null);
				expect(off.json()).toEqual({ agent: null });
				expect(JSON.parse(readFileSync(file(), "utf8")).agent).toBeNull();
			});

			// CAR-59: an agent's env holds tokens; the page never gets them.
			const SECRET = "sk-ant-api03-very-secret-value";
			const stored = {
				command: "claude-agent-acp",
				args: [],
				env: { ANTHROPIC_API_KEY: SECRET, PLAIN: "x" },
				leash: "open",
			};
			const masked = {
				...stored,
				env: { ANTHROPIC_API_KEY: AGENT_ENV_MASK, PLAIN: AGENT_ENV_MASK },
			};
			const storedEnv = () =>
				JSON.parse(readFileSync(file(), "utf8")).agent.env;

			it("GET gives the env's names, never its values", async () => {
				writeFileSync(file(), JSON.stringify({ agent: stored }));
				const res = await raw("/api/config/agent");
				expect(res.statusCode, res.body).toBe(200);
				expect(res.body).not.toContain(SECRET);
				expect(res.json()).toEqual({ agent: masked, problems: [] });
			});

			it("a Save of what GET gave keeps the stored env; the PUT's answer is masked too", async () => {
				writeFileSync(file(), JSON.stringify({ agent: stored }));
				const read = (await raw("/api/config/agent")).json();
				const res = await put(read.agent);
				expect(res.statusCode, res.body).toBe(200);
				expect(res.body).not.toContain(SECRET);
				expect(res.json()).toEqual({ agent: masked });
				expect(storedEnv()).toEqual(stored.env);
				expect(readFileSync(file(), "utf8")).not.toContain(AGENT_ENV_MASK);
				// No env at all: the stored one stays.
				const { env: _, ...bare } = stored;
				expect((await put(bare)).statusCode).toBe(200);
				expect(storedEnv()).toEqual(stored.env);
				// A typed value replaces its own; a name left out goes.
				expect(
					(
						await put({
							...stored,
							env: { ANTHROPIC_API_KEY: AGENT_ENV_MASK, NEW: "y" },
						})
					).statusCode,
				).toBe(200);
				expect(storedEnv()).toEqual({ ANTHROPIC_API_KEY: SECRET, NEW: "y" });
			});

			it("a mask with nothing stored under its name is refused, config.json untouched", async () => {
				writeFileSync(file(), JSON.stringify({ agent: stored }));
				const res = await put({ ...stored, env: { OTHER: AGENT_ENV_MASK } });
				expect(res.statusCode).toBe(400);
				expect(res.json()).toEqual({
					error: "agent.env.OTHER has no stored value to keep; enter it again",
				});
				expect(storedEnv()).toEqual(stored.env);
			});

			/** A Spawn from the setup modal, the review's agent off first. */
			const spawn = async (payload: unknown) => {
				expect((await post("/api/agent/detach")).statusCode).toBe(200);
				return post("/api/agent/spawn", payload);
			};

			it("Spawn runs with the stored value behind a mask", async () => {
				// The stored CRB_FAKE_ACP names a scenario of its own: the
				// agent says its name only if it got the stored path, not the mask.
				const dir = join(pr.repo.path, "stored-acp");
				mkdirSync(dir, { recursive: true });
				const path = writeAcpScenario(dir, {
					agent: { name: "stored-acp", version: "2.0.0" },
				});
				writeFileSync(
					file(),
					JSON.stringify({ agent: { ...stored, env: { CRB_FAKE_ACP: path } } }),
				);
				const check = (env: Record<string, string>) =>
					spawn({ ...stored, env });
				expect((await check({ CRB_FAKE_ACP: AGENT_ENV_MASK })).json()).toEqual({
					ok: true,
					agent: { name: "stored-acp", version: "2.0.0" },
				});
				const refused = await check({ OTHER: AGENT_ENV_MASK });
				expect(refused.statusCode).toBe(400);
				expect(refused.json()).toEqual({
					error: "agent.env.OTHER has no stored value to keep; enter it again",
				});
			});

			it("POST agent/spawn: a start that fails answers as a failed check (env masked); config.json and the flag untouched (CAR-599)", async () => {
				expect((await post("/api/agent/detach")).statusCode).toBe(200);
				const dir = join(pr.repo.path, "leaky-spawn");
				mkdirSync(dir, { recursive: true });
				const path = writeAcpScenario(dir, {
					agent: { name: "leaky", version: "1.0.0" },
					initializeError: "Invalid API key",
					stderrEnv: "ANTHROPIC_API_KEY",
				});
				const env = { ANTHROPIC_API_KEY: SECRET, CRB_FAKE_ACP: path };
				writeFileSync(file(), JSON.stringify({ agent: { ...stored, env } }));
				const before = readFileSync(file(), "utf8");
				const res = await post("/api/agent/spawn", {
					...stored,
					args: ["--fresh"],
					env: {
						ANTHROPIC_API_KEY: AGENT_ENV_MASK,
						CRB_FAKE_ACP: AGENT_ENV_MASK,
					},
				});
				expect(res.statusCode, res.body).toBe(200);
				expect(res.body).not.toContain(SECRET);
				expect(res.json()).toMatchObject({
					ok: false,
					error: expect.stringContaining("while starting"),
				});
				expect(res.json().stderr).toContain(
					`ANTHROPIC_API_KEY=${AGENT_ENV_MASK}`,
				);
				expect(readFileSync(file(), "utf8")).toBe(before);
				const status = await get("/api/agent");
				expect(status.spawned).toBeUndefined();
				expect(status.state).toBe("off");
			});

			it("GET agent during a Spawn's start: starting (not at rest, though no flag is set yet), then ready with the flag (CAR-599, CAR-593)", async () => {
				expect((await post("/api/agent/detach")).statusCode).toBe(200);
				writeAcpScenario(pr.repo.path, {
					agent: { name: "fake-acp", version: "1.0.0" },
					hold: ["initialize"],
				});
				const spawning = post("/api/agent/spawn", {
					command: "claude-agent-acp",
					args: [],
					env: {},
					leash: "open",
				});
				let during: AgentStatus | undefined;
				await vi.waitFor(
					async () => {
						during = await get("/api/agent");
						expect(during?.state).toBe("starting");
					},
					{ timeout: 20_000, interval: 50 },
				);
				expect(during?.spawned).toBeUndefined();
				releaseAcp(fake.scenario, "initialize");
				const res = await spawning;
				expect(res.statusCode, res.body).toBe(200);
				expect(res.json().ok).toBe(true);
				const after: AgentStatus = await get("/api/agent");
				expect(after.spawned).toBe(true);
				expect(after.state).not.toBe("off");
			});

			it("POST agent/spawn: up, the config is saved and the flag set; a mask refused", async () => {
				expect((await post("/api/agent/detach")).statusCode).toBe(200);
				rmSync(file(), { force: true });
				const agent = {
					command: "claude-agent-acp",
					args: [],
					env: {},
					leash: "open",
				};
				const masked = await post("/api/agent/spawn", {
					...agent,
					env: { X: AGENT_ENV_MASK },
				});
				expect(masked.statusCode).toBe(400);
				const res = await post("/api/agent/spawn", agent);
				expect(res.statusCode, res.body).toBe(200);
				expect(res.json()).toEqual({
					ok: true,
					agent: { name: "fake-acp", version: "1.0.0" },
				});
				expect(JSON.parse(readFileSync(file(), "utf8")).agent).toEqual(agent);
				expect((await get("/api/agent")).spawned).toBe(true);
			});

			it("another command starts with no env: none kept, a mask refused", async () => {
				writeFileSync(file(), JSON.stringify({ agent: stored }));
				const other = { command: "other-acp", args: [], leash: "open" };
				const masked = await put({
					...other,
					env: { ANTHROPIC_API_KEY: AGENT_ENV_MASK },
				});
				expect(masked.statusCode).toBe(400);
				expect(masked.json()).toEqual({
					error:
						"agent.env.ANTHROPIC_API_KEY has no stored value to keep; enter it again",
				});
				expect(storedEnv()).toEqual(stored.env);
				const checked = await spawn({
					...other,
					env: { ANTHROPIC_API_KEY: AGENT_ENV_MASK },
				});
				expect(checked.statusCode).toBe(400);
				expect((await put(other)).statusCode).toBe(200);
				expect(storedEnv()).toEqual({});
			});

			it("a hand edit between GET and Save: the Save keeps the edited value", async () => {
				writeFileSync(file(), JSON.stringify({ agent: stored }));
				const read = (await raw("/api/config/agent")).json();
				const edited = {
					...stored.env,
					ANTHROPIC_API_KEY: "sk-ant-edited-by-hand",
				};
				writeFileSync(
					file(),
					JSON.stringify({ agent: { ...stored, env: edited } }),
				);
				expect((await put(read.agent)).statusCode).toBe(200);
				expect(storedEnv()).toEqual(edited);
			});

			it("each Save counts, the same config too (a crashed agent may start again); a bad one doesn't", async () => {
				const agent = {
					command: "claude-agent-acp",
					args: [],
					env: {},
					leash: "open",
				};
				const before = agentConfigSaveCount();
				expect((await put(agent)).statusCode).toBe(200);
				expect((await put(agent)).statusCode).toBe(200);
				expect(agentConfigSaveCount()).toBe(before + 2);
				expect((await put({ command: "" })).statusCode).toBe(400);
				expect(agentConfigSaveCount()).toBe(before + 2);
			});

			it("400 with the problem for a bad body", async () => {
				for (const [bad, problem] of [
					[{ command: "" }, "agent.command must be a non-empty string"],
					[
						{ command: "x", args: [1] },
						"agent.args must be an array of strings",
					],
					[
						{ command: "x", leash: "strict" },
						'agent.leash "strict" is not available yet',
					],
					["claude", "agent must be an object or null"],
				] as const) {
					const res = await put(bad);
					expect(res.statusCode).toBe(400);
					expect(res.json()).toEqual({ error: problem });
				}
			});

			it("Spawn names the agent, or says why not", async () => {
				const check = (command: string) =>
					spawn({ command, args: [], env: {}, leash: "open" });
				expect((await check("claude-agent-acp")).json()).toEqual({
					ok: true,
					agent: { name: "fake-acp", version: "1.0.0" },
				});
				writeAcpScenario(pr.repo.path, {
					agent: { name: "fake-acp", version: "1.0.0" },
					initializeError: "Not logged in",
				});
				const failed = (await check("claude-agent-acp")).json();
				expect(failed).toMatchObject({ ok: false });
				expect(failed.stderr).toContain("Not logged in");
				expect((await check("crb-no-such-agent")).json()).toEqual({
					ok: false,
					error: "crb-no-such-agent was not found on PATH",
					stderr: "",
				});
			});
		});
	});

	describe("the agent while its review reopens (CAR-593)", () => {
		let fake: ReturnType<typeof useFakeAcp>;
		beforeEach(() => {
			fake = useFakeAcp(pr.repo.path, {
				agent: { name: "fake-acp", version: "1.0.0" },
				answers: [{ text: "Two writers race." }],
			});
			setServerMcp({ url: `http://${host}/mcp`, key: null });
		});
		afterEach(async () => {
			await registry.closeAll();
			fake.restore();
			setServerMcp(null);
		});
		/** As a restart does: the next request reopens the review, its PR read held. */
		const reopenHeld = async () => {
			await registry.reset();
			pr.scenario({ hold: ["prView"] });
			let done = false;
			const session = inject("/api/session").then((res) => {
				done = true;
				return res;
			});
			return { session, done: () => done };
		};
		const releaseOpen = () => release(process.env.CRB_FAKE_GH ?? "", "prView");

		it("an agent at rest: its status answers at once, as the session does once open", async () => {
			// A question waiting (nothing spawns it), so the count and the
			// threads' rev say something.
			const asked = await post("/api/agent/threads", {
				clientId: "q1",
				text: "Why?",
				span: {
					subject: "line",
					path: "a.txt",
					commit: pr.head(),
					side: "RIGHT",
					line: 2,
					startSide: "RIGHT",
					startLine: 2,
				},
			});
			expect(asked.statusCode, asked.body).toBe(200);
			const before: AgentStatus = await get("/api/agent");
			expect(before).toMatchObject({
				state: "off",
				configured: true,
				waiting: 1,
				threadsRev: expect.stringMatching(/^[0-9a-f]{40}$/),
			});
			const open = await reopenHeld();
			let during: AgentStatus;
			try {
				during = await get("/api/agent");
				// Answered while the open still waits for GitHub.
				expect(open.done()).toBe(false);
			} finally {
				releaseOpen();
			}
			expect((await open.session).statusCode).toBe(200);
			const after: AgentStatus = await get("/api/agent");
			// The same answer (`since` is when each was made).
			const { since: _d, ...sameDuring } = during;
			const { since: _a, ...sameAfter } = after;
			const { since: _b, ...sameBefore } = before;
			expect(sameDuring).toEqual(sameAfter);
			expect(sameAfter).toEqual(sameBefore);
		});

		it("an agent to start (its spawn flag set): its status waits for the open", async () => {
			const open = await reopenHeld();
			const dir = join(agentsDir(), id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, ACP_ON_FILE), new Date().toISOString());
			let agentDone = false;
			let status: Promise<{ statusCode: number; json: () => AgentStatus }>;
			try {
				status = inject("/api/agent").then((res) => {
					agentDone = true;
					return res;
				});
				// A reopen read asked after it answers; the status still waits.
				expect(await get("/api/glossary")).toBeTruthy();
				expect(agentDone).toBe(false);
				expect(open.done()).toBe(false);
			} finally {
				releaseOpen();
			}
			const res = await status;
			expect(res.statusCode).toBe(200);
			expect(res.json()).toMatchObject({ spawned: true, configured: true });
			expect((await open.session).statusCode).toBe(200);
		});
	});

	describe("the head check of a review closed as idle (CAR-593)", () => {
		let now = 1_000_000;
		/** A registry whose clock the test moves: its idle close is the test's to make. */
		const useRegistry = async (closedHeads?: number) => {
			await app.close();
			await registry.closeAll();
			now = 1_000_000;
			registry = new SessionRegistry({
				idleMs: 60_000,
				now: () => now,
				...(closedHeads === undefined ? {} : { closedHeads }),
			});
			({ id } = await registry.open({ pr: pr.arg }));
			app = await buildApp(registry, { accessKey: null });
			await app.listen({ port: 0, host: "127.0.0.1" });
			const address = app.server.address();
			if (!address || typeof address === "string") throw new Error("no port");
			host = `127.0.0.1:${address.port}`;
			await firstHeadCheck();
		};
		/**
		 * Its commit count in, then 30 idle minutes (here, 61 s). A count
		 * still being made keeps nothing: that answer needs the session.
		 */
		const idleClose = async () => {
			await expect
				.poll(async () => {
					const info: SessionInfo = await get("/api/session");
					return [
						info.snapshotCommits,
						...info.patchsets.map((p) => p.commits),
					].includes(null);
				})
				.toBe(false);
			now += 61_000;
			await registry.sweep();
			expect(registry.peek(id)).toBeUndefined();
		};
		/** The PR as GitHub answers it now, with `over` on its view. */
		const ghView = (over: Record<string, unknown>) =>
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							...over,
						}),
					},
				},
			});
		beforeEach(async () => {
			await useRegistry();
			await idleClose();
			expect(registry.hasClosedHead(id)).toBe(true);
		});
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it("answers from GitHub's PR read, without reopening it; a moved head reopens it", async () => {
			const opens = vi.spyOn(Session, "open");
			const info: SessionInfo = await get("/api/head");
			expect(info).toMatchObject({
				currentHead: pr.head(),
				snapshotHead: pr.head(),
				headMoved: false,
				head: { oid: pr.head(), commits: 0 },
			});
			expect(opens).not.toHaveBeenCalled();
			expect(registry.peek(id)).toBeUndefined();
			// Again: still no open (nor a use that would keep one).
			expect(await get("/api/head")).toEqual(info);
			expect(opens).not.toHaveBeenCalled();
			// A new head needs its fetch: the check opens the review.
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			const moved: SessionInfo = await get("/api/head");
			expect(opens).toHaveBeenCalledTimes(1);
			// No patch set started: the reopened review is on the new head.
			expect(moved).toMatchObject({
				currentHead: newHead,
				snapshotHead: newHead,
			});
			expect(registry.peek(id)).toBeDefined();
		});

		it("answers while a reopen of it is held, without waiting for it", async () => {
			let release = () => {};
			const gate = new Promise<void>((done) => {
				release = done;
			});
			const open = Session.open.bind(Session);
			const opens = vi
				.spyOn(Session, "open")
				.mockImplementation(async (...args) => {
					await gate;
					return open(...args);
				});
			let sessionDone = false;
			let session: Promise<{ statusCode: number }> | null = null;
			try {
				session = inject("/api/session").then((res) => {
					sessionDone = true;
					return res;
				});
				await expect.poll(() => opens.mock.calls.length).toBe(1);
				const info: SessionInfo = await get("/api/head");
				expect(info).toMatchObject({
					currentHead: pr.head(),
					headMoved: false,
				});
				expect(sessionDone).toBe(false);
				// Only the held reopen: the check started none.
				expect(opens).toHaveBeenCalledTimes(1);
			} finally {
				release();
			}
			expect((await session)?.statusCode).toBe(200);
		});

		// Each fact the kept answer stands on: one that moved opens the
		// review (its merge base, commits or ended banner need the session).
		it.each<[string, () => Record<string, unknown>]>([
			["a base retarget", () => ({ baseRefName: "release" })],
			[
				"a base oid moved under the same name",
				() => ({ baseRefOid: pr.mergeBase }),
			],
			["merged", () => ({ state: "MERGED", mergedAt: "2026-01-06T10:00:00Z" })],
			["closed", () => ({ state: "CLOSED", closedAt: "2026-01-06T10:00:00Z" })],
		])("%s opens it", async (_what, over) => {
			ghView(over());
			const opens = vi.spyOn(Session, "open");
			await inject("/api/head");
			expect(opens).toHaveBeenCalledTimes(1);
		});

		it("an ended PR closed again at another time opens it", async () => {
			// A patch set started: an ended review keeps it (an unstarted one
			// reopens as it ended, so keeps nothing).
			const [key = ""] = keys(await get("/api/review"));
			const marked = await post("/api/review/states", {
				revision: await revision(),
				changes: [{ key, state: "reviewed" }],
			});
			expect(marked.statusCode, marked.body).toBe(200);
			// The reopen's own check (the open's read answers it).
			await firstHeadCheck();
			ghView({ state: "CLOSED", closedAt: "2026-01-06T10:00:00Z" });
			expect((await get("/api/head")).ended).toMatchObject({
				at: "2026-01-06T10:00:00Z",
			});
			await idleClose();
			expect(registry.hasClosedHead(id)).toBe(true);
			const opens = vi.spyOn(Session, "open");
			await get("/api/head");
			expect(opens).not.toHaveBeenCalled();
			// Reopened and closed again on the same head: only the time moved.
			ghView({ state: "CLOSED", closedAt: "2026-01-08T10:00:00Z" });
			expect((await get("/api/head")).ended).toMatchObject({
				at: "2026-01-08T10:00:00Z",
			});
			expect(opens).toHaveBeenCalledTimes(1);
		});

		it("an unstarted review whose head moved while open opens on its next check", async () => {
			// Open again, on this head; the PR moves on; the open session's
			// check sees it (it never moves an open snapshot).
			await get("/api/session");
			await firstHeadCheck();
			const oldHead = pr.head();
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			expect(await get("/api/head")).toMatchObject({
				snapshotHead: oldHead,
				currentHead: newHead,
				headMoved: true,
				head: { oid: newHead },
			});
			await idleClose();
			// A reopen lands on the new head: answering the old snapshot would
			// leave the page's marks refused as stale.
			const opens = vi.spyOn(Session, "open");
			expect(await get("/api/head")).toMatchObject({
				snapshotHead: newHead,
				headMoved: false,
			});
			expect(opens).toHaveBeenCalledTimes(1);
		});

		it("a check whose read lands after the review opened answers from the session", async () => {
			pr.scenario({ hold: ["prView"] });
			const views = () => (pr.ghLog().match(/^pr view /gm) ?? []).length;
			const before = views();
			let check: Promise<{ statusCode: number; json: () => SessionInfo }>;
			try {
				check = inject("/api/head");
				await expect.poll(views).toBeGreaterThan(before);
				// The reviewer acts meanwhile: the review opens (its own reads
				// go through) and a mark starts patch set 1.
				letThrough(process.env.CRB_FAKE_GH ?? "", "prView");
				const [key = ""] = keys(await get("/api/review"));
				const marked = await post("/api/review/states", {
					revision: await revision(),
					changes: [{ key, state: "reviewed" }],
				});
				expect(marked.statusCode, marked.body).toBe(200);
			} finally {
				release(process.env.CRB_FAKE_GH ?? "", "prView");
			}
			const res = await check;
			expect(res.statusCode).toBe(200);
			// Never the closed-time info (no patch set): it would undo the mark's.
			expect(res.json().patchset).toBe(1);
		});

		it("keeps none past its cap, and none after a reset or closeAll", async () => {
			await registry.reset();
			expect(registry.hasClosedHead(id)).toBe(false);
			const opens = vi.spyOn(Session, "open");
			await get("/api/head");
			expect(opens).toHaveBeenCalledTimes(1);
			await idleClose();
			expect(registry.hasClosedHead(id)).toBe(true);
			await registry.closeAll();
			expect(registry.hasClosedHead(id)).toBe(false);
			// A cap of 0: the oldest close (this one) goes at once.
			await useRegistry(0);
			await idleClose();
			expect(registry.hasClosedHead(id)).toBe(false);
		});
	});

	describe("the verdict", () => {
		const setup = async (
			over: Partial<Scenario> = {},
			view: Record<string, unknown> = {},
			reviews: unknown[] = [],
		) => {
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							mergeStateStatus: "BLOCKED",
							reviewDecision: "REVIEW_REQUIRED",
							...view,
						}),
						graphql: { reviewThreads: [], reviews },
					},
				},
				...over,
			});
		};
		const ok = () => ({
			clientId: "v1",
			event: "APPROVE",
			commit: pr.head(),
			attemptedAt: new Date().toISOString(),
			retry: false,
		});

		it("GET: what blocks the merge, kept; maxAge as for the overview", async () => {
			await setup();
			const facts = await get("/api/verdict");
			expect(facts).toMatchObject({
				mergeStateStatus: "BLOCKED",
				reviewDecision: "REVIEW_REQUIRED",
				rule: null,
				head: pr.head(),
			});
			expect(await get("/api/verdict")).toEqual(facts);
			expect(await get("/api/verdict?maxAge=600000")).toEqual(facts);
			for (const bad of ["-1", "1.5", "soon", ""]) {
				const res = await inject(`/api/verdict?maxAge=${bad}`);
				expect(res.statusCode, bad).toBe(400);
			}
			expect((await inject("/api/verdict?after=soon")).statusCode).toBe(400);
			const after = encodeURIComponent(new Date().toISOString());
			expect((await get(`/api/verdict?after=${after}`)).readAt).not.toBe(
				facts.readAt,
			);
			await setup({ failGraphql: "mergeStateStatus" });
			expect((await inject("/api/verdict?maxAge=0")).statusCode).toBe(502);
		});

		it("a reopening review answers its merge, verdict facts and glossary without its open; what changed since your verdict waits for it (CAR-546)", async () => {
			await setup();
			// As a restart does: the next request reopens the review, and its
			// PR read is held, so the open waits.
			await registry.reset();
			await setup({ hold: ["prView"] });
			let session: Promise<{ statusCode: number }> | null = null;
			let withVerdict: Promise<{
				statusCode: number;
				json: () => unknown;
			}> | null = null;
			let sessionDone = false;
			let verdictDone = false;
			try {
				// No verdict of yours: GitHub's facts at once, nothing since.
				expect(await get("/api/verdict")).toMatchObject({
					mergeStateStatus: "BLOCKED",
					yourVerdict: null,
					since: null,
				});
				expect((await get("/api/merge")).error).toBeUndefined();
				expect(await get("/api/glossary")).toBeTruthy();
				// A route without the option waits for the open.
				session = inject("/api/session").then((res) => {
					sessionDone = true;
					return res;
				});
				// Your approval: what changed since it needs the open's patch sets.
				await setup({ hold: ["prView"] }, {}, [
					{
						author: { login: "Octo_Cat" },
						state: "APPROVED",
						submittedAt: "2026-01-01T00:00:00Z",
						body: "",
						commit: { oid: pr.head() },
					},
				]);
				const verdictReads = () =>
					(pr.ghLog().match(/mergeStateStatus reviewDecision/g) ?? []).length;
				const before = verdictReads();
				withVerdict = inject("/api/verdict").then((res) => {
					verdictDone = true;
					return res;
				});
				// GitHub's part is read; the answer still waits for the open.
				await expect.poll(verdictReads).toBeGreaterThan(before);
				expect(await get("/api/glossary")).toBeTruthy();
				expect(sessionDone).toBe(false);
				expect(verdictDone).toBe(false);
			} finally {
				release(process.env.CRB_FAKE_GH ?? "", "prView");
			}
			expect((await session)?.statusCode).toBe(200);
			const answered = await withVerdict;
			expect(answered?.statusCode).toBe(200);
			expect(answered?.json()).toMatchObject({
				yourVerdict: { state: "APPROVED" },
			});
			// An unknown review: no reads to answer from, the open's 404.
			const unknown = await app.inject({
				method: "GET",
				url: "/api/r/00000000000000000000000000/verdict",
				headers: { host },
			});
			expect(unknown.statusCode).toBe(404);
		});

		it("POST 200: the review as GitHub recorded it, without the marker", async () => {
			await setup();
			const res = await post("/api/verdict", {
				...ok(),
				event: "COMMENT",
				body: "Fine.",
			});
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json()).toEqual({
				review: {
					id: "PRR_12_0",
					state: "COMMENTED",
					submittedAt: expect.any(String),
					commitId: pr.head(),
					body: "Fine.",
					url: "https://github.com/acme/widget/pull/12#pullrequestreview-9000",
				},
			});
			expect((await get("/api/overview")).reviews[0]).toMatchObject({
				author: "Octo_Cat",
				state: "COMMENTED",
			});
		});

		it("POST 400 invalid, 409 stale, 409 pending-review, 403 forbidden, 502", async () => {
			await setup();
			for (const bad of [
				{ ...ok(), event: "MERGE" },
				{ ...ok(), event: "REQUEST_CHANGES" },
				{ ...ok(), event: "COMMENT", body: " " },
				{ ...ok(), body: "x".repeat(65536) },
				{ ...ok(), clientId: "a b" },
				{ event: "APPROVE" },
			]) {
				const res = await post("/api/verdict", bad);
				expect(res.statusCode, res.body).toBe(400);
				expect(res.json().code).toBe("invalid");
			}
			const json = await inject("/api/verdict", {
				method: "POST",
				payload: "{nope",
				headers: { host, "content-type": "application/json" },
			});
			expect(json.statusCode).toBe(400);
			expect(json.json().code).toBe("invalid");
			const stale = await post("/api/verdict", {
				...ok(),
				commit: "f".repeat(40),
			});
			expect(stale.statusCode).toBe(409);
			expect(stale.json().code).toBe("stale");
			expect(pr.ghLog()).not.toMatch(/pulls\/12\/reviews/);
			await setup({}, {}, [
				{ author: { login: "Octo_Cat" }, state: "PENDING" },
			]);
			const pending = await post("/api/verdict", ok());
			expect(pending.statusCode).toBe(409);
			expect(pending.json()).toMatchObject({
				code: "pending-review",
				url: "https://github.com/acme/widget/pull/12/files",
			});
			await setup({}, { author: { login: "Octo_Cat" } });
			const own = await post("/api/verdict", { ...ok(), clientId: "v2" });
			expect(own.statusCode).toBe(403);
			expect(own.json()).toEqual({
				code: "forbidden",
				error: "Can not approve your own pull request",
			});
			await setup({ failNext: { op: "verdict", status: 502 } });
			const failed = await post("/api/verdict", { ...ok(), clientId: "v3" });
			expect(failed.statusCode).toBe(502);
		});

		it("POST 403 writes-off as someone else (--viewer)", async () => {
			await setup();
			const theirs = new SessionRegistry();
			const { id: theirId } = await theirs.open({
				pr: pr.arg,
				viewer: "someone-else",
			});
			const other = await buildApp(theirs, { accessKey: null });
			try {
				await other.listen({ port: 0, host: "127.0.0.1" });
				const address = other.server.address();
				if (!address || typeof address === "string") throw new Error("no port");
				const res = await other.inject({
					method: "POST",
					url: r("/api/verdict", theirId),
					payload: ok(),
					headers: { host: `127.0.0.1:${address.port}` },
				});
				expect(res.statusCode, res.body).toBe(403);
				expect(res.json().code).toBe("writes-off");
				// Reading what blocks is fine.
				const read = await other.inject({
					method: "GET",
					url: r("/api/verdict", theirId),
					headers: { host: `127.0.0.1:${address.port}` },
				});
				expect(read.statusCode, read.body).toBe(200);
			} finally {
				await other.close();
				await theirs.closeAll();
			}
			expect(pr.ghLog()).not.toMatch(/-X POST .*reviews/);
		});
	});

	describe("the server's routes", () => {
		const commits = () => ({
			commits: [
				{
					commit: {
						oid: pr.head(),
						committedDate: "2026-01-02T10:00:00Z",
						pushedDate: null,
					},
				},
			],
		});

		it("GET /api/version is this build", async () => {
			expect(await get("/api/version")).toEqual({ ...BUILD, boot: BOOT_ID });
		});

		it("refuses a crb of another build, naming both; takes its own", async () => {
			const other = { version: BUILD.version, commit: "f".repeat(40) };
			for (const url of ["/api/version", "/api/reviews", r("/api/session")]) {
				const res = await inject(url, {
					headers: { host, [VERSION_HEADER]: JSON.stringify(other) },
				});
				expect(res.statusCode, url).toBe(409);
				expect(res.json()).toEqual({
					error: `server runs ${BUILD.version} (${BUILD.commit.slice(0, 7)}), this crb is ${BUILD.version} (fffffff). Restart the server (crb serve) or run the matching crb`,
					code: "version-mismatch",
					server: BUILD,
				});
			}
			const garbled = await inject("/api/version", {
				headers: { host, [VERSION_HEADER]: "nope" },
			});
			expect(garbled.statusCode).toBe(409);
			const own = await inject(r("/api/session"), {
				headers: { host, [VERSION_HEADER]: JSON.stringify(BUILD) },
			});
			expect(own.statusCode).toBe(200);
			// The browser sends none.
			expect((await inject(r("/api/session"))).statusCode).toBe(200);
		});

		describe("one-tap questions (CAR-204)", () => {
			const file = () =>
				join(
					process.env.XDG_CONFIG_HOME as string,
					"carbonless",
					"config.json",
				);
			/** Outside the review scope: app-wide routes. */
			const at = (url: string, extra: Record<string, unknown> = {}) =>
				app.inject({ method: "GET", url, headers: { host }, ...extra });
			const get = async (url: string) => {
				const res = await at(url);
				expect(res.statusCode, res.body).toBe(200);
				return res.json();
			};
			const send = (method: "PUT" | "DELETE", url: string, body?: unknown) =>
				at(url, {
					method,
					...(body === undefined
						? {}
						: {
								payload: JSON.stringify(body),
								headers: { host, "content-type": "application/json" },
							}),
				});
			beforeEach(() => rmSync(file(), { force: true }));

			it("GET is the defaults until a list is edited", async () => {
				const res = await get("/api/questions");
				expect(res.lists.span).toEqual([...DEFAULT_QUESTIONS.span]);
				expect(res.lists.rereview).toEqual([...DEFAULT_QUESTIONS.rereview]);
				expect(res.edited).toEqual({
					span: false,
					newPr: false,
					rereview: false,
				});
			});

			it("PUT replaces one list (trimmed, newlines kept); DELETE resets it", async () => {
				const put = await send("PUT", "/api/questions/rereview", {
					questions: [" /rereview ", "Line one\nline two"],
				});
				expect(put.statusCode, put.body).toBe(200);
				expect(put.json().lists.rereview).toEqual([
					"/rereview",
					"Line one\nline two",
				]);
				expect(put.json().edited.rereview).toBe(true);
				expect(JSON.parse(readFileSync(file(), "utf8")).questions).toEqual({
					rereview: ["/rereview", "Line one\nline two"],
				});
				expect((await get("/api/questions")).lists.rereview).toEqual([
					"/rereview",
					"Line one\nline two",
				]);
				// Emptied: a list, not the defaults.
				await send("PUT", "/api/questions/span", { questions: [] });
				expect((await get("/api/questions")).lists.span).toEqual([]);
				const reset = await send("DELETE", "/api/questions/rereview");
				expect(reset.statusCode, reset.body).toBe(200);
				expect(reset.json().lists.rereview).toEqual([
					...DEFAULT_QUESTIONS.rereview,
				]);
				expect(reset.json().edited).toMatchObject({
					rereview: false,
					span: true,
				});
			});

			it("a hand-edited list that doesn't read shows the defaults, marked edited so Reset clears it", async () => {
				mkdirSync(join(file(), ".."), { recursive: true });
				writeFileSync(
					file(),
					JSON.stringify({ questions: { span: ["a", "a"], newPr: ["ok"] } }),
				);
				const read = await get("/api/questions");
				expect(read.lists.span).toEqual([...DEFAULT_QUESTIONS.span]);
				expect(read.edited).toEqual({
					span: true,
					newPr: true,
					rereview: false,
				});
				const reset = await send("DELETE", "/api/questions/span");
				expect(reset.json().edited.span).toBe(false);
				expect(JSON.parse(readFileSync(file(), "utf8")).questions).toEqual({
					newPr: ["ok"],
				});
				// A whole section that doesn't read: every list offers Reset.
				writeFileSync(file(), JSON.stringify({ questions: "oops" }));
				expect((await get("/api/questions")).edited).toEqual({
					span: true,
					newPr: true,
					rereview: true,
				});
			});

			it("a config.json that doesn't read is never rewritten: PUT and DELETE leave it byte for byte and say why (as the channel switch, CAR-376)", async () => {
				mkdirSync(join(file(), ".."), { recursive: true });
				for (const text of ['{"questions": {"span": ["a"]', "[1, 2]"]) {
					writeFileSync(file(), text);
					for (const res of [
						await send("PUT", "/api/questions/span", { questions: ["x"] }),
						await send("DELETE", "/api/questions/span"),
					]) {
						expect(res.statusCode, res.body).toBe(409);
						expect(res.json()).toEqual({
							error: expect.stringMatching(/^config\.json is not/),
						});
					}
					expect(readFileSync(file(), "utf8")).toBe(text);
				}
			});

			it("refuses what breaks the limits, an unknown list and a bad body", async () => {
				for (const [url, body] of [
					["/api/questions/span", { questions: ["a", " a "] }],
					["/api/questions/span", { questions: [""] }],
					["/api/questions/span", { questions: ["x".repeat(2001)] }],
					[
						"/api/questions/span",
						{ questions: Array.from({ length: 13 }, (_, i) => `q${i}`) },
					],
					["/api/questions/span", { questions: "a" }],
					["/api/questions/span", ["a"]],
					["/api/questions/other", { questions: ["a"] }],
				] as const) {
					const res = await send("PUT", url, body);
					expect(res.statusCode, JSON.stringify(body)).toBe(400);
				}
				expect((await send("DELETE", "/api/questions/other")).statusCode).toBe(
					400,
				);
				expect((await get("/api/questions")).edited.span).toBe(false);
			});

			it("GET /api/skills/latest: none, then the last one an agent reported", async () => {
				forgetLatestSkills();
				rmSync(
					join(
						process.env.XDG_STATE_HOME as string,
						"carbonless",
						"latest-skills.json",
					),
					{ force: true },
				);
				expect(await get("/api/skills/latest")).toEqual({ latest: null });
				await noteLatestSkills(
					"claude",
					{ skills: [{ name: "rereview", description: "Again" }], rev: "r" },
					new Date("2026-11-30T10:00:00Z"),
				);
				expect(await get("/api/skills/latest")).toEqual({
					latest: {
						agent: "claude",
						at: "2026-11-30T10:00:00.000Z",
						skills: [{ name: "rereview", description: "Again" }],
					},
				});
				forgetLatestSkills();
			});
		});

		it("POST /api/reviews opens a review and answers its URL", async () => {
			const res = await post("/api/reviews", { pr: pr.arg });
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json()).toEqual({ id, url: `http://${host}/r/${id}` });
			const url = await post("/api/reviews", {
				pr: "https://github.com/acme/widget/pull/12",
			});
			expect(url.json().id).toBe(id);
		});

		it("POST /api/reviews: the server's own URL and key when it has them", async () => {
			const keyed = await buildApp(registry, {
				accessKey: "k3y",
				baseUrl: () => "http://100.1.2.3:4800",
			});
			try {
				const res = await keyed.inject({
					method: "POST",
					url: "/api/reviews?key=k3y",
					payload: { pr: pr.arg },
				});
				expect(res.json()).toEqual({
					id,
					url: `http://100.1.2.3:4800/r/${id}?key=k3y`,
				});
			} finally {
				await keyed.close();
			}
		});

		it("GET /manifest.webmanifest starts a home-screen install with the key", async () => {
			const keyed = await buildApp(registry, { accessKey: "k3y" });
			try {
				expect((await keyed.inject("/manifest.webmanifest")).statusCode).toBe(
					401,
				);
				const res = await keyed.inject({
					url: "/manifest.webmanifest",
					cookies: { crb_key: "k3y" },
				});
				expect(res.headers["content-type"]).toContain(
					"application/manifest+json",
				);
				expect(res.headers["cache-control"]).toBe("no-store");
				expect(res.json().start_url).toBe("/?key=k3y");
			} finally {
				await keyed.close();
			}
			const open = await inject("/manifest.webmanifest");
			expect(open.json().start_url).toBe("/");
		});

		it("GET /api/clones/<owner>/<repo>: whether its first clone runs, behind the key; a bad name is a 400 (CAR-291)", async () => {
			// Not a review's route (inject() would put it under /api/r/<id>).
			const clones = (url: string) =>
				app.inject({ method: "GET", url, headers: { host } });
			const ok = await clones("/api/clones/acme/widget");
			expect(ok.statusCode).toBe(200);
			expect(ok.headers["cache-control"]).toBe("no-store");
			expect(ok.json()).toEqual({ cloning: false });
			// `..` as a segment never reaches the route (the router's 404).
			for (const dots of ["/api/clones/acme/%2E%2E", "/api/clones/%2E%2E/w"]) {
				expect((await clones(dots)).statusCode, dots).not.toBe(200);
			}
			for (const bad of [
				"/api/clones/a.b%2F..%2Fc/widget",
				"/api/clones/acme/..%2Fwidget",
				"/api/clones/acme/wid%2Fget",
				"/api/clones/ac%20me/widget",
				"/api/clones/acme/wid%3Cget",
				`/api/clones/${"a".repeat(60)}/widget`,
			]) {
				const res = await clones(bad);
				expect(res.statusCode, bad).toBe(400);
				expect(res.json().error, bad).toMatch(/^Not a repository/);
			}
			const keyed = await buildApp(registry, { accessKey: "k3y" });
			try {
				expect((await keyed.inject("/api/clones/acme/widget")).statusCode).toBe(
					401,
				);
				const res = await keyed.inject({
					url: "/api/clones/acme/widget",
					cookies: { crb_key: "k3y" },
				});
				expect(res.json()).toEqual({ cloning: false });
			} finally {
				await keyed.close();
			}
		});

		it("GET /api/activity: validated ids, at most 16, an unknown one null; behind the key (CAR-296)", async () => {
			const ask = (url: string) =>
				app.inject({ method: "GET", url, headers: { host } });
			const ok = await ask("/api/activity?req=abcdefgh,unknown-id-1");
			expect(ok.statusCode).toBe(200);
			expect(ok.headers["cache-control"]).toBe("no-store");
			expect(ok.json()).toEqual({
				steps: { abcdefgh: null, "unknown-id-1": null },
			});
			for (const bad of [
				"/api/activity",
				"/api/activity?req=",
				"/api/activity?req=short",
				"/api/activity?req=abcdefgh,has%20space1",
				`/api/activity?req=${"a".repeat(33)}`,
				`/api/activity?req=${Array.from({ length: 17 }, (_, i) => `request-${i}x`).join(",")}`,
			]) {
				expect((await ask(bad)).statusCode, bad).toBe(400);
			}
			const keyed = await buildApp(registry, { accessKey: "k3y" });
			try {
				expect(
					(await keyed.inject("/api/activity?req=abcdefgh")).statusCode,
				).toBe(401);
			} finally {
				await keyed.close();
			}
		});

		it("says what a tagged request waits on while GitHub holds it, through the read it joined; nothing once it answered (CAR-296)", async () => {
			const scenarioFile = process.env.CRB_FAKE_GH ?? "";
			pr.scenario({ hold: ["threads"] });
			const tagged = (url: string, req: string) =>
				app.inject({
					method: "GET",
					url: r(url),
					headers: { host, "x-crb-req": req },
				});
			const { readId } = await get("/api/overview?maxAge=0");
			// The threads' summary is held: the request waits on the read,
			// which another request started.
			const threads = tagged(
				`/api/threads?read=${readId}&stage=summary`,
				"threads-req-1",
			);
			const step = async () =>
				(
					await app.inject({
						method: "GET",
						url: "/api/activity?req=threads-req-1",
						headers: { host },
					})
				).json().steps["threads-req-1"];
			await vi.waitFor(async () =>
				expect(await step()).toMatchObject({
					name: "gh api graphql",
					label: "GitHub: api graphql",
				}),
			);
			const seen = await step();
			expect(typeof seen.ms).toBe("number");
			expect(Number.isNaN(Date.parse(seen.since))).toBe(false);
			release(scenarioFile, "threads");
			expect((await threads).statusCode).toBe(200);
			expect(await step()).toBeNull();
		});

		it("a tagged request's entry goes when it ends: answered, failed, refused by the key, or aborted by the client (CAR-296)", async () => {
			const scenarioFile = process.env.CRB_FAKE_GH ?? "";
			const before = trackedRequests();
			// Failed: a 400 and a 404.
			for (const [url, status] of [
				["/api/threads?read=nope&stage=bogus", 400],
				["/api/nothing-here", 404],
			] as const) {
				const res = await app.inject({
					method: "GET",
					url: r(url),
					headers: { host, "x-crb-req": `failed-${status}-req` },
				});
				expect(res.statusCode, url).toBe(status);
			}
			expect(trackedRequests()).toBe(before);
			// Refused by the access key.
			const keyed = await buildApp(registry, { accessKey: "k3y" });
			try {
				const res = await keyed.inject({
					url: "/api/session",
					headers: { "x-crb-req": "refused-req-1" },
				});
				expect(res.statusCode).toBe(401);
			} finally {
				await keyed.close();
			}
			expect(trackedRequests()).toBe(before);
			// Aborted: held in GitHub's answer, the client goes away.
			pr.scenario({ hold: ["threads"] });
			const { readId } = await get("/api/overview?maxAge=0");
			const port = Number(host.split(":")[1]);
			const aborted = request({
				host: "127.0.0.1",
				port,
				path: r(`/api/threads?read=${readId}&stage=summary`),
				headers: { host, "x-crb-req": "aborted-req-1" },
			});
			aborted.on("error", () => {});
			aborted.end();
			try {
				await vi.waitFor(() => expect(trackedRequests()).toBe(before + 1));
				aborted.destroy();
				await vi.waitFor(() => expect(trackedRequests()).toBe(before));
			} finally {
				aborted.destroy();
				release(scenarioFile, "threads");
			}
		});

		it("GET /api/mcp/setup gives the key behind the key, null without one", async () => {
			const keyed = await buildApp(registry, { accessKey: "k3y" });
			try {
				expect((await keyed.inject("/api/mcp/setup")).statusCode).toBe(401);
				const res = await keyed.inject({
					url: "/api/mcp/setup",
					cookies: { crb_key: "k3y" },
				});
				expect(res.headers["cache-control"]).toBe("no-store");
				expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
				expect(res.json()).toEqual({ key: "k3y" });
				// Another port on this host (same-site, not same-origin): refused.
				for (const site of ["same-site", "cross-site"]) {
					const other = await keyed.inject({
						url: "/api/mcp/setup",
						cookies: { crb_key: "k3y" },
						headers: { "sec-fetch-site": site },
					});
					expect(other.statusCode, site).toBe(403);
					expect(other.body).not.toContain("k3y");
				}
				for (const site of ["same-origin", "none"]) {
					const own = await keyed.inject({
						url: "/api/mcp/setup",
						cookies: { crb_key: "k3y" },
						headers: { "sec-fetch-site": site },
					});
					expect(own.json(), site).toEqual({ key: "k3y" });
				}
			} finally {
				await keyed.close();
			}
			const open = await app.inject({
				url: "/api/mcp/setup",
				headers: { host },
			});
			expect(open.json()).toEqual({ key: null });
		});

		it("POST /api/reviews refuses a bad body (400) and an unreviewable PR (409)", async () => {
			for (const body of [
				undefined,
				{},
				{ pr: 12 },
				{ pr: "12" },
				{ pr: "not a pr" },
				{ pr: pr.arg, head: "xyz" },
				{ pr: pr.arg, asOf: "2026-01-03" },
				{ pr: pr.arg, head: "reviewed", asOf: "2026-01-03T10:00:00Z" },
				{ pr: pr.arg, viewer: "../x" },
				{ pr: pr.arg, head: 7 },
			]) {
				const res = await post("/api/reviews", body);
				expect(res.statusCode, JSON.stringify(body)).toBe(400);
			}
			const missing = await post("/api/reviews", { pr: "acme/widget#99" });
			expect(missing.statusCode).toBe(409);
			expect(missing.json()).toMatchObject({ code: "refused" });
			expect(missing.json().error).toMatch(/not found/);
			pr.scenario({
				prs: {
					12: {
						view: {
							...prView({ headRefOid: pr.head(), baseRefName: "main" }),
							state: "MERGED",
						},
					},
				},
			});
			// Asked another way than the open review was: read anew. Merged,
			// it opens all the same (CAR-527).
			const merged = await post("/api/reviews", {
				pr: "https://github.com/acme/widget/pull/12",
			});
			expect(merged.statusCode, merged.body).toBe(200);
			expect(merged.json().id).toBe(id);
		});

		it("serves two reviews on one app, each by its id", async () => {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: commits(),
					},
				},
			});
			const pinned = await post("/api/reviews", {
				pr: pr.arg,
				head: pr.head().slice(0, 8),
			});
			expect(pinned.statusCode, pinned.body).toBe(200);
			const other: string = pinned.json().id;
			expect(other).not.toBe(id);
			const plain: SessionInfo = await get(r("/api/session"));
			const theirs: SessionInfo = await get(r("/api/session", other));
			expect(plain.pinnedHead).toBeNull();
			expect(theirs.pinnedHead).toBe(pr.head());
		});

		it("a review whose PR merged since, reopened by id, opens with its ended state (CAR-527)", async () => {
			await app.close();
			await registry.closeAll();
			pr.scenario({
				prs: {
					12: {
						view: {
							...prView({ headRefOid: pr.head(), baseRefName: "main" }),
							state: "MERGED",
						},
					},
				},
			});
			// A restart: a server that never opened it.
			registry = new SessionRegistry();
			app = await buildApp(registry, { accessKey: null });
			await app.listen({ port: 0, host: "127.0.0.1" });
			const address = app.server.address();
			if (!address || typeof address === "string") throw new Error("no port");
			host = `127.0.0.1:${address.port}`;
			const res = await inject(r("/api/session"));
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json().ended).toMatchObject({ state: "MERGED" });
		});

		it("refuses what another site's page sets off: /pr/..., /api/reviews and a review's writes", async () => {
			const site = (value: string, more: Record<string, string> = {}) => ({
				headers: { host, "sec-fetch-site": value, ...more },
			});
			for (const value of ["cross-site", "same-site"]) {
				const open = await inject("/pr/acme/widget/12", site(value));
				expect(open.statusCode, value).toBe(403);
				const reviews = await inject("/api/reviews", {
					method: "POST",
					payload: { pr: pr.arg },
					...site(value),
				});
				expect(reviews.statusCode, value).toBe(403);
				const refresh = await inject(r("/api/refresh"), {
					method: "POST",
					...site(value),
				});
				expect(refresh.statusCode, value).toBe(403);
			}
			// Without Sec-Fetch-Site (older browsers), the Origin says.
			const evil = await inject("/api/reviews", {
				method: "POST",
				payload: { pr: pr.arg },
				headers: { host, origin: "http://evil.example" },
			});
			expect(evil.statusCode).toBe(403);
			// Typed or bookmarked (none), from its own pages (same-origin), or
			// a link the reviewer clicked on another site: opens.
			for (const headers of [
				{ "sec-fetch-site": "none" },
				{ "sec-fetch-site": "same-origin" },
				{
					"sec-fetch-site": "cross-site",
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
					"sec-fetch-user": "?1",
				},
				{},
			]) {
				const res = await inject("/pr/acme/widget/12", {
					headers: { host, ...headers },
				});
				expect(res.statusCode, JSON.stringify(headers)).toBe(302);
			}
			// A script's navigation, no click: refused.
			const scripted = await inject("/pr/acme/widget/12", {
				headers: {
					host,
					"sec-fetch-site": "cross-site",
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
				},
			});
			expect(scripted.statusCode).toBe(403);
			// Reads of a review stay open to its own pages and to crb.
			const read = await inject(r("/api/session"), site("same-origin"));
			expect(read.statusCode).toBe(200);
			const own = await inject("/api/reviews", {
				method: "POST",
				payload: { pr: pr.arg },
			});
			expect(own.statusCode).toBe(200);
		});

		it("an unknown review id is a 404 with its code", async () => {
			for (const bad of ["01zzzzzzzzzzzzzzzzzzzzzzzz", "nope"]) {
				const res = await inject(`/api/r/${bad}/session`);
				expect(res.statusCode).toBe(404);
				expect(res.json()).toMatchObject({ code: "unknown-review" });
			}
		});

		it("GET /pr/<owner>/<repo>/<n> redirects to the review", async () => {
			const res = await inject("/pr/acme/widget/12");
			expect(res.statusCode).toBe(302);
			expect(res.headers.location).toBe(`/r/${id}`);
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: commits(),
					},
				},
			});
			const pinned = await inject(`/pr/acme/widget/12?head=${pr.head()}`);
			expect(pinned.statusCode).toBe(302);
			expect(pinned.headers.location).not.toBe(`/r/${id}`);
		});

		it("every authorized API answer names the page build it serves now; none without a built page (CAR-544)", async () => {
			const web = mkdtempSync(join(tmpdir(), "crb-web-"));
			const page = (entry: string) =>
				writeFileSync(
					join(web, "index.html"),
					`<html><head></head><body><script type="module" crossorigin src="${entry}"></script></body></html>`,
				);
			page("/assets/index-Ab12.js");
			const built = await buildApp(registry, {
				webRoot: web,
				accessKey: "k3y",
			});
			const unbuilt = await buildApp(registry, { accessKey: "k3y" });
			try {
				for (const url of ["/api/version?key=k3y", "/api/nope?key=k3y"]) {
					const res = await built.inject({ url });
					expect(res.headers["x-crb-page"], url).toBe("/assets/index-Ab12.js");
				}
				// Not to whoever lacks the key.
				const refused = await built.inject({ url: "/api/version" });
				expect([401, 403]).toContain(refused.statusCode);
				expect(refused.headers["x-crb-page"]).toBeUndefined();
				// The page itself carries none: it names its build in its script.
				const html = await built.inject({ url: "/?key=k3y" });
				expect(html.headers["x-crb-page"]).toBeUndefined();
				// The dist rebuilt under the running server: the page it serves now.
				page("/assets/index-NewBuild99.js");
				const rebuilt = await built.inject({ url: "/api/version?key=k3y" });
				expect(rebuilt.headers["x-crb-page"]).toBe(
					"/assets/index-NewBuild99.js",
				);
				const res = await unbuilt.inject({ url: "/api/version?key=k3y" });
				expect(res.statusCode).toBe(200);
				expect(res.headers["x-crb-page"]).toBeUndefined();
			} finally {
				await built.close();
				await unbuilt.close();
				rmSync(web, { recursive: true, force: true });
			}
		});

		it("GET /pr/... with the web UI answers the page at once; the page opens the review", async () => {
			const web = mkdtempSync(join(tmpdir(), "crb-web-"));
			writeFileSync(join(web, "index.html"), "<html><head></head><p>spa</p>");
			const withWeb = await buildApp(registry, {
				webRoot: web,
				accessKey: "k3y",
			});
			const open = vi.spyOn(registry, "open");
			try {
				// A PR GitHub doesn't know: the page, which asks and says why.
				for (const url of [
					"/pr/acme/widget/12?key=k3y",
					"/pr/acme/widget/99?key=k3y",
					`/pr/acme/widget/12?key=k3y&head=${pr.head()}`,
				]) {
					const page = await withWeb.inject({ url });
					expect(page.statusCode, url).toBe(200);
					expect(page.headers["content-type"]).toMatch(/text\/html/);
					expect(page.body).toContain("<p>spa</p>");
					expect(page.body).not.toContain("crb-not-found");
				}
				expect(open).not.toHaveBeenCalled();
				// An address that names no PR: the 404 page saying why, at once.
				const bad = await withWeb.inject({
					url: "/pr/acme/widget/0?key=k3y",
				});
				expect(bad.statusCode).toBe(404);
				expect(bad.body).toMatch(
					/<meta name="crb-not-found" content="[^"]*Not a PR[^"]*"><\/head>/,
				);
				const quote = await withWeb.inject({
					url: `/pr/acme/widget/12?key=k3y&head=${encodeURIComponent('"><script>')}`,
				});
				expect(quote.statusCode).toBe(404);
				expect(quote.body).not.toContain("<script>");
				expect(quote.body).toContain("&quot;&gt;&lt;script&gt;");
			} finally {
				open.mockRestore();
				await withWeb.close();
				rmSync(web, { recursive: true, force: true });
			}
			// Without the web UI: the open, then JSON saying why.
			const json = await inject("/pr/acme/widget/99");
			expect(json.statusCode).toBe(404);
			expect(json.json().error).toMatch(/not found/);
		});
	});

	describe("re-review routes", () => {
		const mark = async (rev: string, key: string) => {
			const res = await post("/api/review/states", {
				revision: rev,
				changes: [{ key, state: "reviewed" }],
			});
			expect(res.statusCode, res.body).toBe(200);
			return res.json() as ReviewView;
		};
		/** PS1 with one mark, then a newer head. */
		const setup = async () => {
			const ps1: ReviewView = await get("/api/review");
			const [key = ""] = keys(ps1);
			await mark(ps1.revision, key);
			await firstHeadCheck();
			const newHead = pr.moveHead({ "later.txt": "later\n" });
			expect((await get("/api/head")).head).toMatchObject({
				oid: newHead,
				commits: 1,
			});
			return { ps1, key, newHead };
		};
		const answered = async (from: number, to: string) => {
			for (;;) {
				const answer = await get(`/api/rereview?from=${from}&head=${to}`);
				if (!answer.pending) return answer;
				await new Promise((r) => setTimeout(r, 20));
			}
		};

		it("GET /rereview: pending, then the answer; 400 for bad params, 404 for a patch set the reviewer hasn't", async () => {
			const { newHead } = await setup();
			const first = await get(`/api/rereview?from=1&head=${newHead}`);
			expect(first).toEqual({ pending: true });
			const answer = await answered(1, newHead);
			expect(answer).toMatchObject({
				from: 1,
				toHead: newHead,
				shape: { code: "S1", commits: 1 },
				interdiff: "available",
				// later.txt's line, new since PS1; a.txt's and new.txt's lines
				// left unreviewed at PS1 are the full diff's (CAR-444).
				toRead: { files: 1, clusters: 1 },
			});
			for (const bad of [
				`from=0&head=${newHead}`,
				"from=1&head=main",
				"from=1&to=x",
				"from=1",
				`head=${newHead}`,
				`from=1&to=1&head=${newHead}`,
			]) {
				expect((await inject(`/api/rereview?${bad}`)).statusCode, bad).toBe(
					400,
				);
			}
			expect(
				(await inject(`/api/rereview?from=9&head=${newHead}`)).statusCode,
			).toBe(404);
			expect((await inject("/api/rereview?from=1&to=9")).statusCode).toBe(404);
		});

		it("POST /review/layout on the viewed head starts PS2; on PS1 is 409 stale (CAR-240)", async () => {
			const { ps1, newHead } = await setup();
			await answered(1, newHead);
			const view: ReviewView = await get(`/api/review?head=${newHead}`);
			const started = await post("/api/review/layout", {
				revision: view.revision,
				path: "a.txt",
				edit: { op: "split", from: ["o", 2], to: ["o", 2] },
			});
			expect(started.statusCode, started.body).toBe(200);
			expect((started.json() as ReviewView).patchset).toBe(2);
			const stale = await post("/api/review/layout", {
				revision: ps1.revision,
				path: "a.txt",
				edit: { op: "reset" },
			});
			expect(stale.statusCode).toBe(409);
			expect(stale.json()).toEqual({ error: "stale" });
		});

		it("GET /review?head= views the head; ?patchset= an earlier one read-only; hunks?from= the since view; writes against PS1 are 409 stale", async () => {
			const { ps1, key, newHead } = await setup();
			await answered(1, newHead);
			const view: ReviewView = await get(`/api/review?head=${newHead}`);
			expect(view.patchset).toBeNull();
			expect(view.files.map((f) => f.path)).toEqual([
				"a.txt",
				"later.txt",
				"new.txt",
			]);
			// The engine's provisional carry, laid over.
			expect(view.files[0]?.clusters[0]).toMatchObject({
				key,
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
			const later = view.files[1];
			if (!later) throw new Error("no later.txt");
			const since = await get(
				`/api/files/${later.index}/hunks?revision=${view.revision}&from=1`,
			);
			expect(since.hunks[0]?.lines).toEqual([
				{
					kind: "add",
					newNo: 1,
					text: "later",
					clusterKey: later.clusters[0]?.key,
				},
			]);
			expect(
				(await inject(`/api/files/0/hunks?revision=${view.revision}&from=x`))
					.statusCode,
			).toBe(400);
			expect(
				(await inject(`/api/files/0/hunks?revision=${view.revision}&from=9`))
					.statusCode,
			).toBe(404);
			// context?from= is the since view's: a.txt is untouched since PS1,
			// so line 2 (the PR's own, unchanged) loads; the full diff skips it.
			const context = (from: string) =>
				get(
					`/api/files/0/context?revision=${view.revision}&newFrom=1&newTo=3${from}`,
				);
			expect((await context("&from=1")).map((l: DiffLine) => l.newNo)).toEqual([
				1, 2, 3,
			]);
			expect((await context("")).map((l: DiffLine) => l.newNo)).toEqual([1, 3]);
			expect(
				(
					await inject(
						`/api/files/0/context?revision=${view.revision}&newFrom=1&newTo=3&from=x`,
					)
				).statusCode,
			).toBe(400);
			expect(
				(
					await inject(
						`/api/files/0/context?revision=${view.revision}&newFrom=1&newTo=3&from=9`,
					)
				).statusCode,
			).toBe(404);
			// files/hunks?from= (the search's prefetch) batches the since
			// view's hunks: a.txt is untouched since PS1 (one gap, no lines),
			// later.txt is new. Without from, the full diff's, as before.
			const batch = (from: string) =>
				get(
					`/api/files/hunks?revision=${view.revision}&indexes=0,${later.index}${from}`,
				);
			const sinceBatch = await batch("&from=1");
			expect(sinceBatch.files.map((f: { index: number }) => f.index)).toEqual([
				0,
				later.index,
			]);
			// Untouched since PS1: nothing shown, its line-26 cluster (never
			// reviewed on PS1) included (CAR-444).
			expect(sinceBatch.files[0].hunks.hunks).toEqual([]);
			expect(sinceBatch.files[1].hunks).toEqual(since);
			const fullBatch = await batch("");
			expect(fullBatch.files[0].hunks).toEqual(
				await get(`/api/files/0/hunks?revision=${view.revision}`),
			);
			expect(fullBatch.files[0].hunks.hunks.length).toBeGreaterThan(0);
			expect(
				(
					await inject(
						`/api/files/hunks?revision=${view.revision}&indexes=0&from=x`,
					)
				).statusCode,
			).toBe(400);
			expect(
				(
					await inject(
						`/api/files/hunks?revision=${view.revision}&indexes=0&from=9`,
					)
				).statusCode,
			).toBe(404);
			// Nothing written by viewing.
			expect((await get("/api/session")).patchsets).toHaveLength(1);
			// The first mark on the viewed head starts PS2 with the carry.
			const started = await mark(view.revision, later.clusters[0]?.key ?? "");
			expect(started.patchset).toBe(2);
			expect(started.progress.clusters.reviewed).toBe(2);
			expect(
				(await get("/api/session")).patchsets.map(
					(p: { number: number; since: number | null }) => [p.number, p.since],
				),
			).toEqual([
				[1, null],
				[2, 1],
			]);
			// PS1 as reviewed, read-only.
			const old: ReviewView = await get("/api/review?patchset=1");
			expect(old).toMatchObject({ patchset: 1, revision: ps1.revision });
			expect(old.progress.clusters.reviewed).toBe(1);
			const stale = await post("/api/review/states", {
				revision: ps1.revision,
				changes: [{ key, state: "unreviewed" }],
			});
			expect(stale.statusCode).toBe(409);
			expect(stale.json()).toEqual({ error: "stale" });
			expect((await inject("/api/review?patchset=9")).statusCode).toBe(404);
			expect((await inject("/api/review?patchset=0")).statusCode).toBe(400);
			expect((await inject("/api/review?head=main")).statusCode).toBe(400);
			expect(
				(await inject(`/api/review?head=${newHead}&patchset=1`)).statusCode,
			).toBe(400);
			expect((await get("/api/review")).patchset).toBe(2);
			// By patch set: PS2 against PS1.
			for (;;) {
				const answer = await get("/api/rereview?from=1&to=2");
				if (answer.pending) {
					await new Promise((r) => setTimeout(r, 20));
					continue;
				}
				expect(answer).toMatchObject({ from: 1, toRevision: view.revision });
				break;
			}
		});
	});

	describe("thread placement routes", () => {
		/** The fake gh's scenario with these threads (moveHead resets it). */
		const withThreads = (threads: unknown[]) =>
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: {
							bodyHTML: "",
							reviewThreads: threads as never,
							reviews: [],
							comments: [],
							timelineItems: [],
						},
					},
				},
			} as Partial<Scenario>);
		/** A thread on a.txt line 2 (PS1's "line 2 changed") and one on new.txt. */
		const threadsOn = (commit: string, resolved: boolean) => [
			reviewThread({ path: "a.txt", line: 2, subjectType: "LINE" }, [
				threadComment({ login: "rev", text: "Why?", commit, diffHunk: "" }),
			]),
			reviewThread(
				{ path: "new.txt", line: 1, subjectType: "LINE", isResolved: resolved },
				[threadComment({ login: "rev", text: "Hm", commit, diffHunk: "" })],
			),
		];
		/** The placements once in (`whole`: the resolved threads' too). */
		const placementsOf = async (query: string, whole = true) => {
			for (;;) {
				const answer = await get(`/api/placements?${query}`);
				if (!answer.pending && (!whole || answer.complete)) return answer;
				await new Promise((r) => setTimeout(r, 20));
			}
		};
		const byId = (answer: { threads: { id: string; placement: unknown }[] }) =>
			Object.fromEntries(answer.threads.map((t) => [t.id, t.placement]));
		/** PS1 started, the threads made on it, then a push rewriting line 2. */
		const setup = async (resolved = true) => {
			const ps1: ReviewView = await get("/api/review");
			const [key = ""] = keys(ps1);
			const marked = await post("/api/review/states", {
				revision: ps1.revision,
				changes: [{ key, state: "reviewed" }],
			});
			expect(marked.statusCode, marked.body).toBe(200);
			const h1 = pr.head();
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			lines[1] = "line 2 reworked";
			lines[25] = "line 26 changed";
			const h2 = pr.moveHead({ "a.txt": `${lines.join("\n")}\n` });
			withThreads(threadsOn(h1, resolved));
			const { readId } = await get("/api/overview?maxAge=0");
			return { h1, h2, readId: readId as string };
		};

		it("GET /placements: pending, then every thread placed, resolved ones too (a quiet line when unplaced); 400, 404, 410", async () => {
			const { h1, h2, readId } = await setup();
			const first = await get(`/api/placements?read=${readId}&head=${h2}`);
			expect(first).toEqual({ pending: true });
			const answer = await placementsOf(`read=${readId}&head=${h2}`);
			expect(answer).toMatchObject({ readId, patchset: null });
			expect(byId(answer)).toEqual({
				"T12-0": {
					kind: "changed",
					anchor: {
						path: "a.txt",
						startSide: "RIGHT",
						startLine: 2,
						side: "RIGHT",
						line: 2,
					},
					old: {
						side: "RIGHT",
						startLine: 2,
						line: 2,
						text: ["line 2 changed"],
					},
					now: ["line 2 reworked"],
				},
				// Resolved: placed all the same.
				"T12-1": expect.objectContaining({ kind: expect.any(String) }),
			});
			// On PS1 itself: placed, as made.
			expect(byId(await placementsOf(`read=${readId}&ps=1`))).toEqual({
				"T12-0": expect.objectContaining({ kind: "placed" }),
				"T12-1": expect.objectContaining({ kind: "placed" }),
			});
			// Unresolved on GitHub: the next read places it the same.
			withThreads(threadsOn(h1, false));
			const { readId: next } = await get("/api/overview?maxAge=0");
			expect(
				Object.keys(byId(await placementsOf(`read=${next}&head=${h2}`))),
			).toEqual(["T12-0", "T12-1"]);
			for (const bad of [
				`read=${next}`,
				`head=${h2}`,
				`read=${next}&ps=0`,
				`read=${next}&head=main`,
				`read=${next}&ps=1&head=${h2}`,
			]) {
				expect((await inject(`/api/placements?${bad}`)).statusCode, bad).toBe(
					400,
				);
			}
			expect(
				(await inject(`/api/placements?read=${next}&ps=9`)).statusCode,
			).toBe(404);
			expect(
				(await inject(`/api/placements?read=nope&head=${h2}`)).statusCode,
			).toBe(410);
		});

		it("unresolved threads are answered while the resolved ones are still being placed", async () => {
			let release: () => void = () => {};
			const gate = new Promise<void>((r) => {
				release = r;
			});
			const inputs = ThreadPlacer.prototype.inputs;
			const held = vi
				.spyOn(ThreadPlacer.prototype, "inputs")
				.mockImplementation(async function (this: ThreadPlacer, ...args) {
					const [, threads] = args;
					if (threads.length > 0 && threads.every((t) => t.resolved)) {
						await gate;
					}
					return inputs.apply(this, args);
				});
			try {
				const { h2, readId } = await setup();
				const first = await placementsOf(`read=${readId}&head=${h2}`, false);
				expect(first.complete).toBe(false);
				expect(Object.keys(byId(first))).toEqual(["T12-0"]);
				release();
				for (;;) {
					const next = await placementsOf(`read=${readId}&head=${h2}`, false);
					if (next.complete) {
						expect(Object.keys(byId(next))).toEqual(["T12-0", "T12-1"]);
						break;
					}
					await new Promise((r) => setTimeout(r, 20));
				}
			} finally {
				release();
				held.mockRestore();
			}
		});

		it("a failure placing the resolved threads leaves the unresolved ones answered, complete", async () => {
			const inputs = ThreadPlacer.prototype.inputs;
			const failing = vi
				.spyOn(ThreadPlacer.prototype, "inputs")
				.mockImplementation(async function (this: ThreadPlacer, ...args) {
					const [, threads] = args;
					if (threads.length > 0 && threads.every((t) => t.resolved)) {
						throw new Error("diff failed on an old commit");
					}
					return inputs.apply(this, args);
				});
			try {
				const { h2, readId } = await setup();
				const answer = await placementsOf(`read=${readId}&head=${h2}`);
				expect(answer.complete).toBe(true);
				expect(Object.keys(byId(answer))).toEqual(["T12-0"]);
				// Asked again: the same answer, never pending again.
				const again = await get(`/api/placements?read=${readId}&head=${h2}`);
				expect(again.pending).toBeUndefined();
				expect(Object.keys(byId(again))).toEqual(["T12-0"]);
			} finally {
				failing.mockRestore();
			}
		});

		it("an unmapped error is logged once, whole, with no failure line besides (CAR-271)", async () => {
			const logged: string[] = [];
			const keyed = await buildApp(registry, {
				accessKey: "s3cr3tk3y",
				logFailure: (line) => logged.push(line),
			});
			const printed = vi.spyOn(console, "error").mockImplementation(() => {});
			const failing = vi
				.spyOn(ThreadPlacer.prototype, "inputs")
				.mockRejectedValue(new TypeError("a bug"));
			try {
				const { h2, readId } = await setup();
				const ask = () =>
					keyed.inject({
						method: "GET",
						url: `/api/r/${id}/placements?read=${readId}&head=${h2}&key=s3cr3tk3y`,
					});
				let res = await ask();
				while (res.statusCode === 200) {
					await new Promise((r) => setTimeout(r, 20));
					res = await ask();
				}
				expect(res.statusCode).toBe(500);
				expect(printed).toHaveBeenCalledTimes(1);
				expect(logged).toEqual([]);
			} finally {
				failing.mockRestore();
				printed.mockRestore();
				await keyed.close();
			}
		});

		it("a failed placement job logs one line to the server's log: route, review, status, class, message; never the key, a URL or a token (CAR-271)", async () => {
			const logged: string[] = [];
			const keyed = await buildApp(registry, {
				accessKey: "s3cr3tk3y",
				logFailure: (line) => logged.push(line),
			});
			const failing = vi
				.spyOn(ThreadPlacer.prototype, "inputs")
				.mockRejectedValue(
					new GitError(
						"git fetch failed: https://x-access-token:ghs_abcdef123456@github.com/acme/widget.git?key=s3cr3tk3y\nsecond line with file content",
					),
				);
			try {
				const { h2, readId } = await setup();
				const ask = () =>
					keyed.inject({
						method: "GET",
						url: `/api/r/${id}/placements?read=${readId}&head=${h2}&key=s3cr3tk3y`,
					});
				let res = await ask();
				while (res.statusCode === 200) {
					expect(res.json()).toEqual({ pending: true });
					await new Promise((r) => setTimeout(r, 20));
					res = await ask();
				}
				expect(res.statusCode).toBe(500);
				const runs = failing.mock.calls.length;
				// Asked again within PLACING_FAILURE_KEPT_MS: the same error,
				// the job not run again, and the log not written again.
				expect((await ask()).statusCode).toBe(500);
				expect((await ask()).statusCode).toBe(500);
				expect(failing.mock.calls.length).toBe(runs);
				expect(logged).toHaveLength(1);
				const [line = ""] = logged;
				expect(line).toContain("/api/r/:id/placements");
				expect(line).toContain(`review ${id}`);
				expect(line).toContain("500 GitError");
				expect(line).toContain("git fetch failed: <url>");
				for (const secret of [
					"s3cr3tk3y",
					"ghs_",
					"github.com",
					"https://",
					"read=",
					"second line",
				]) {
					expect(line).not.toContain(secret);
				}
				// Past it: the next ask starts the job anew.
				const later = Date.now() + PLACING_FAILURE_KEPT_MS;
				const clock = vi.spyOn(Date, "now").mockReturnValue(later);
				try {
					expect((await ask()).json()).toEqual({ pending: true });
				} finally {
					clock.mockRestore();
				}
				// A read gone (410) is ordinary: never logged.
				const gone = await keyed.inject({
					method: "GET",
					url: `/api/r/${id}/placements?read=nope&head=${h2}&key=s3cr3tk3y`,
				});
				expect(gone.statusCode).toBe(410);
				expect(logged).toHaveLength(1);
			} finally {
				failing.mockRestore();
				await keyed.close();
			}
		});

		it("the engine's answer carries the placements of the newest read once they are in", async () => {
			const { h2, readId } = await setup();
			await placementsOf(`read=${readId}&head=${h2}`);
			for (;;) {
				const answer = await get(`/api/rereview?from=1&head=${h2}`);
				if (answer.pending) {
					await new Promise((r) => setTimeout(r, 20));
					continue;
				}
				expect(answer.threads).toEqual([
					{
						id: "T12-0",
						placement: expect.objectContaining({ kind: "changed" }),
					},
					{ id: "T12-1", placement: expect.any(Object) },
				]);
				break;
			}
		});

		/** PS2 started on `h2` (a mark starts it). */
		const startPs2 = async (h2: string) => {
			const view: ReviewView = await get(`/api/review?head=${h2}`);
			const started = await post("/api/review/states", {
				revision: view.revision,
				changes: [
					{ key: view.files[0]?.clusters[0]?.key ?? "", state: "reviewed" },
				],
			});
			expect(started.statusCode, started.body).toBe(200);
		};
		const line = (n: number, path = "a.txt") => ({
			path,
			startSide: "RIGHT" as const,
			startLine: n,
			side: "RIGHT" as const,
			line: n,
		});
		const gh = { source: "github", id: "T12-0" };
		/** carbonless's own clone of the PR's repo (where review data lives). */
		const cacheClone = async () => {
			const info: SessionInfo = await get("/api/session");
			return clonePath(info.pr.owner, info.pr.repo);
		};

		it("POST /moves writes a thread-moved on the target viewed, `on` from the session; the placements then have it with `moved`; DELETE /moves/:id takes it back; neither calls gh", async () => {
			const { h1, h2, readId } = await setup();
			await startPs2(h2);
			await placementsOf(`read=${readId}&ps=2`);
			const log = pr.ghLog();
			const anchor = line(20);
			const ok = await post("/api/moves", {
				thread: gh,
				to: { patchset: 2 },
				anchor,
				// Never taken from the body.
				on: { base: h1, head: h1, patchset: 1 },
			});
			expect(ok.statusCode, ok.body).toBe(200);
			const moved = ok.json();
			expect(moved).toMatchObject({
				thread: gh,
				placement: { kind: "placed", anchor, changed: false },
				moved: { id: moved.move, on: { patchset: 2 }, here: true },
			});
			const after = await placementsOf(`read=${readId}&ps=2`);
			expect(
				after.threads.find((t: { id: string }) => t.id === "T12-0"),
			).toEqual({
				id: "T12-0",
				placement: { kind: "placed", anchor, changed: false },
				moved: moved.moved,
			});
			// The event in the reviewer's private ref, on PS2's own snapshot.
			const raw = execFileSync(
				"git",
				["log", "--format=%B", "--all", "--grep=moved a thread"],
				{ cwd: await cacheClone(), encoding: "utf8", env: testGitEnv() },
			);
			const event = JSON.parse(
				raw.split("\n").find((l) => l.startsWith("{")) ?? "{}",
			);
			expect(event).toMatchObject({
				type: "thread-moved",
				by: "human",
				thread: gh,
				on: { head: h2, patchset: 2 },
				anchor,
			});
			expect(event.on.head).not.toBe(h1);
			// Undo: back to the tracer's place, the move gone.
			const undone = await inject(`/api/moves/${moved.move}?ps=2`, {
				method: "DELETE",
			});
			expect(undone.statusCode, undone.body).toBe(200);
			expect(undone.json()).toMatchObject({ undone: moved.move, thread: gh });
			const back = await placementsOf(`read=${readId}&ps=2`);
			const t = back.threads.find((x: { id: string }) => x.id === "T12-0");
			expect(t?.moved).toBeUndefined();
			expect(t?.placement.kind).toBe("changed");
			// A second undo of the same move: 409, nothing written.
			const again = await inject(`/api/moves/${moved.move}?ps=2`, {
				method: "DELETE",
			});
			expect(again.statusCode).toBe(409);
			const nope = await inject("/api/moves/nope?ps=2", { method: "DELETE" });
			expect(nope.statusCode).toBe(400);
			expect(pr.ghLog()).toBe(log);
		});

		it("refuses what doesn't fit: 404 an unknown thread, 400 a file thread or bad lines, 409 an earlier patch set; nothing lands", async () => {
			const { h2, readId } = await setup();
			await startPs2(h2);
			await placementsOf(`read=${readId}&ps=2`);
			const refused = async (body: unknown, status: number) => {
				const res = await post("/api/moves", body);
				expect(res.statusCode, JSON.stringify(body)).toBe(status);
			};
			const ok = { thread: gh, to: { patchset: 2 }, anchor: line(20) };
			await refused({ ...ok, thread: { source: "github", id: "T99" } }, 404);
			await refused(
				{
					...ok,
					thread: { source: "agent", id: "01jzzzzzzzzzzzzzzzzzzzzzzz" },
				},
				404,
			);
			await refused({ ...ok, to: { patchset: 9 } }, 400);
			await refused({ ...ok, to: { patchset: 1 } }, 409);
			await refused({ ...ok, anchor: line(2, "nope.txt") }, 400);
			await refused({ ...ok, anchor: line(2, "<b>x</b>.txt") }, 400);
			await refused({ ...ok, anchor: line(31) }, 400);
			await refused({ ...ok, anchor: { ...line(20), startLine: 25 } }, 400);
			await refused({ ...ok, anchor: { ...line(20), side: "UP" } }, 400);
			await refused({ thread: gh, anchor: line(20) }, 400);
			// A head that is an earlier patch set's snapshot is read-only too.
			const ps1 = await get("/api/session");
			const h1 = ps1.patchsets[0]?.head as string;
			await refused({ ...ok, to: { head: h1 } }, 409);
			// A GitHub thread on a file has no lines to move: 400.
			withThreads([
				...threadsOn(h1, true),
				reviewThread({ path: "a.txt", subjectType: "FILE", line: null }, [
					threadComment({
						login: "rev",
						text: "File",
						commit: h1,
						diffHunk: "",
					}),
				]),
			]);
			const fileRead = (await get("/api/overview?maxAge=0")).readId as string;
			await get(`/api/threads?read=${fileRead}&stage=summary`);
			await refused({ ...ok, thread: { source: "github", id: "T12-2" } }, 400);
			const after = await placementsOf(`read=${readId}&ps=2`);
			expect(
				after.threads.find((t: { id: string }) => t.id === "T12-0")?.moved,
			).toBeUndefined();
		});

		it("an old thread-placed reads as a move with Undo, followed into a later head; reading writes nothing (CAR-139)", async () => {
			const { h1, h2, readId } = await setup();
			await startPs2(h2);
			const clone = await cacheClone();
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: clone,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			const progressRef = git(
				"for-each-ref",
				"--format=%(refname)",
				`refs/crb/reviews/${id}/reviewers/`,
			)
				.split("\n")
				.find((r) => r.endsWith("/progress")) as string;
			const slug = progressRef.split("/").at(-2) as string;
			const placed = (by: "human" | "ai", patchset: number, n: number) =>
				newEvent(
					"thread-placed",
					slug,
					{ thread: "T12-0", patchset, anchor: line(n), engine: 1 },
					by,
				);
			const human = placed("human", 2, 20);
			await new RefStore(clone).appendEvents(
				progressRef,
				"crb: placed",
				[placed("ai", 2, 21), placed("human", 9, 22), human],
				slug,
			);
			const tips = () =>
				git("for-each-ref", "--format=%(objectname) %(refname)", "refs/crb");
			const before = tips();
			const answer = await placementsOf(`read=${readId}&ps=2`);
			expect(
				answer.threads.find((t: { id: string }) => t.id === "T12-0"),
			).toEqual({
				id: "T12-0",
				placement: { kind: "placed", anchor: line(20), changed: false },
				moved: {
					id: human.id,
					on: { patchset: 2 },
					at: new Date(human.ts).toISOString(),
					here: true,
					path: "a.txt",
				},
			});
			// Followed into a later head: from PS2's line 20.
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			lines[1] = "line 2 reworked";
			lines[25] = "line 26 changed";
			const h3 = pr.moveHead({ "a.txt": `top\n${lines.join("\n")}\n` });
			withThreads(threadsOn(h1, true));
			const read3 = (await get("/api/overview?maxAge=0")).readId as string;
			const later = await placementsOf(`read=${read3}&head=${h3}`);
			expect(
				later.threads.find((t: { id: string }) => t.id === "T12-0"),
			).toMatchObject({
				placement: { kind: "placed", anchor: line(21) },
				moved: { id: human.id, here: false },
			});
			// Reading wrote nothing.
			expect(tips()).toBe(before);
			// Undo names the legacy event's id.
			const undone = await inject(`/api/moves/${human.id}?head=${h3}`, {
				method: "DELETE",
			});
			expect(undone.statusCode, undone.body).toBe(200);
			const back = await placementsOf(`read=${read3}&head=${h3}`);
			expect(
				back.threads.find((t: { id: string }) => t.id === "T12-0")?.moved,
			).toBeUndefined();
		});

		it("an undo names the target viewed: none is a 400, an earlier patch set a 409, nothing written", async () => {
			const { h2, readId } = await setup();
			await startPs2(h2);
			await placementsOf(`read=${readId}&ps=2`);
			const moved = (
				await post("/api/moves", {
					thread: gh,
					to: { patchset: 2 },
					anchor: line(20),
				})
			).json();
			for (const [query, status] of [
				["", 400],
				["?ps=1", 409],
			] as const) {
				const res = await inject(`/api/moves/${moved.move}${query}`, {
					method: "DELETE",
				});
				expect(res.statusCode, query).toBe(status);
			}
			const after = await placementsOf(`read=${readId}&ps=2`);
			expect(
				after.threads.find((t: { id: string }) => t.id === "T12-0")?.moved?.id,
			).toBe(moved.move);
		});

		it("a thread with 200 live moves refuses another (409, saying why); an undo makes room", async () => {
			const { h1, h2, readId } = await setup();
			await startPs2(h2);
			await placementsOf(`read=${readId}&ps=2`);
			const clone = await cacheClone();
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: clone,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			const progressRef = git(
				"for-each-ref",
				"--format=%(refname)",
				`refs/crb/reviews/${id}/reviewers/`,
			)
				.split("\n")
				.find((r) => r.endsWith("/progress")) as string;
			const agentRef = progressRef.replace(/progress$/, "agent/threads");
			const slug = progressRef.split("/").at(-2) as string;
			const base = git("merge-base", h1, h2);
			const many = Array.from({ length: 200 }, () =>
				newEvent("thread-moved", slug, {
					thread: { source: "github", id: "T12-0" },
					on: { base, head: h2, patchset: 2 },
					anchor: line(20),
					engine: 1,
				}),
			);
			await new RefStore(clone).appendEvents(
				agentRef,
				"crb: moves",
				many,
				slug,
			);
			const body = { thread: gh, to: { patchset: 2 }, anchor: line(21) };
			const full = await post("/api/moves", body);
			expect(full.statusCode).toBe(409);
			expect(full.json().error).toMatch(/moved 200 times: undo a move first/);
			const last = many.at(-1)?.id ?? "";
			const undo = await inject(`/api/moves/${last}?ps=2`, {
				method: "DELETE",
			});
			expect(undo.statusCode, undo.body).toBe(200);
			const room = await post("/api/moves", body);
			expect(room.statusCode, room.body).toBe(200);
			const after = await placementsOf(`read=${readId}&ps=2`);
			expect(
				after.threads.find((t: { id: string }) => t.id === "T12-0"),
			).toMatchObject({
				placement: { anchor: line(21) },
				moved: { id: room.json().move },
			});
		});

		it("a move never holds marks up while it waits on GitHub's threads", async () => {
			const { h2, readId } = await setup();
			await startPs2(h2);
			await placementsOf(`read=${readId}&ps=2`);
			// A newer read whose summary is held: the move waits on it.
			const scenario = process.env.CRB_FAKE_GH ?? "";
			const sc = JSON.parse(readFileSync(scenario, "utf8"));
			writeFileSync(scenario, JSON.stringify({ ...sc, hold: ["threads"] }));
			const summaries = () =>
				pr
					.ghLog()
					.split("\n")
					.filter((l) => l.includes("reviewThreads")).length;
			const before = summaries();
			void inject("/api/overview?maxAge=0");
			await vi.waitFor(() => expect(summaries()).toBeGreaterThan(before), {
				timeout: 20_000,
				interval: 20,
			});
			let settled = false;
			const move = post("/api/moves", {
				thread: gh,
				to: { patchset: 2 },
				anchor: line(20),
			}).finally(() => {
				settled = true;
			});
			// A mark goes through while the move waits.
			const view: ReviewView = await get("/api/review");
			const mark = await post("/api/review/states", {
				revision: view.revision,
				changes: [
					{ key: view.files[0]?.clusters[0]?.key ?? "", state: "unreviewed" },
				],
			});
			expect(mark.statusCode, mark.body).toBe(200);
			expect(settled).toBe(false);
			release(scenario, "threads");
			expect((await move).statusCode).toBe(200);
		});

		it("a head that is no patch set yet takes a move without starting one", async () => {
			const { h2, readId } = await setup();
			await placementsOf(`read=${readId}&head=${h2}`);
			const res = await post("/api/moves", {
				thread: gh,
				to: { head: h2 },
				anchor: line(20),
			});
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json().moved.on).toEqual({ head: h2 });
			const session = await get("/api/session");
			expect(session.patchsets).toHaveLength(1);
			const answer = await placementsOf(`read=${readId}&head=${h2}`);
			expect(
				answer.threads.find((t: { id: string }) => t.id === "T12-0")?.placement,
			).toEqual({ kind: "placed", anchor: line(20), changed: false });
		});

		it("agent threads: a line thread moves; a file thread is refused (400)", async () => {
			const { h2, readId } = await setup();
			await placementsOf(`read=${readId}&head=${h2}`);
			const ask = async (span: Record<string, unknown>, clientId: string) => {
				const res = await post("/api/agent/threads", {
					clientId,
					text: "Why?",
					span,
				});
				expect(res.statusCode, res.body).toBe(200);
				return res.json().id as string;
			};
			const onLine = await ask(
				{
					subject: "line",
					path: "a.txt",
					commit: pr.head(),
					side: "RIGHT",
					line: 2,
					startSide: "RIGHT",
					startLine: 2,
				},
				"q1",
			);
			const onFile = await ask(
				{ subject: "file", path: "a.txt", commit: pr.head() },
				"q2",
			);
			const log = pr.ghLog();
			const moved = await post("/api/moves", {
				thread: { source: "agent", id: onLine },
				to: { head: h2 },
				anchor: line(7),
			});
			expect(moved.statusCode, moved.body).toBe(200);
			const placed = await get(`/api/agent/placements?head=${h2}`);
			expect(
				placed.threads.find((t: { id: string }) => t.id === onLine),
			).toMatchObject({
				placement: { kind: "placed", anchor: line(7) },
				moved: { id: moved.json().move, here: true },
			});
			const file = await post("/api/moves", {
				thread: { source: "agent", id: onFile },
				to: { head: h2 },
				anchor: line(7),
			});
			expect(file.statusCode).toBe(400);
			expect(pr.ghLog()).toBe(log);
		});
	});

	describe("with a web root and an access key", () => {
		let web: string;
		let keyed: FastifyInstance;

		beforeEach(async () => {
			web = mkdtempSync(join(tmpdir(), "crb-web-"));
			mkdirSync(join(web, "assets"));
			writeFileSync(join(web, "index.html"), "<p>spa</p>");
			writeFileSync(join(web, "assets", "app.js"), "js();");
			keyed = await buildApp(registry, { webRoot: web, accessKey: "k3y" });
		});
		afterEach(async () => {
			await keyed.close();
			rmSync(web, { recursive: true, force: true });
		});

		it("checks the key on API and static requests", async () => {
			for (const url of [
				"/",
				`/r/${id}/files`,
				"/assets/app.js",
				r("/api/session"),
				"/api/version",
				"/pr/acme/widget/12",
			]) {
				expect((await keyed.inject(url)).statusCode).toBe(401);
			}
			const cookies = { crb_key: "k3y" };
			const page = await keyed.inject({ url: "/assets/app.js", cookies });
			expect(page.body).toBe("js();");
			const api = await keyed.inject({ url: r("/api/session"), cookies });
			expect(api.statusCode).toBe(200);
		});

		it("the manifest lists Android's 192/512 and maskable icons; each is a PNG of its size, served without the key (CAR-18)", async () => {
			const icons = await buildApp(registry, {
				webRoot: join(import.meta.dirname, "../web/public"),
				accessKey: "k3y",
			});
			try {
				const manifest = await icons.inject({
					url: "/manifest.webmanifest",
					cookies: { crb_key: "k3y" },
				});
				const listed = manifest.json().icons as {
					src: string;
					sizes: string;
					type: string;
					purpose?: string;
				}[];
				const byPurpose = (purpose: string) =>
					listed
						.filter((icon) => (icon.purpose ?? "any") === purpose)
						.map((icon) => icon.sizes);
				expect(byPurpose("any")).toEqual(
					expect.arrayContaining(["192x192", "512x512"]),
				);
				expect(byPurpose("maskable")).toEqual(["512x512"]);
				expect(manifest.json().id).toBe("/");
				expect(manifest.json().theme_color).toBe("#12141f");
				expect(manifest.json().background_color).toBe("#12141f");
				for (const icon of listed) {
					// No cookie, no key: Android fetches icons on its own.
					const res = await icons.inject(icon.src);
					expect(res.statusCode, icon.src).toBe(200);
					expect(res.headers["content-type"], icon.src).toBe("image/png");
					const png = res.rawPayload;
					expect(png.subarray(1, 4).toString("latin1"), icon.src).toBe("PNG");
					// IHDR: width and height, big-endian, at bytes 16 and 20.
					const [w, h] = icon.sizes.split("x").map(Number);
					expect(
						[png.readUInt32BE(16), png.readUInt32BE(20)],
						icon.src,
					).toEqual([w, h]);
				}
				// Only those fixed raw paths, GET/HEAD, go without the key.
				for (const url of [
					"/manifest.webmanifest",
					"/icon-192.png.bak",
					"/icon%2D192.png",
					"/ICON-192.png",
					"/icon-192.png/",
				]) {
					expect((await icons.inject(url)).statusCode, url).toBe(401);
				}
				expect(
					(await icons.inject({ method: "HEAD", url: "/icon-192.png" }))
						.statusCode,
				).toBe(200);
				expect(
					(await icons.inject({ method: "POST", url: "/icon-192.png" }))
						.statusCode,
				).toBe(401);
				// Another site's page can't probe for a server through them.
				const probe = await icons.inject({
					url: "/icon-192.png",
					headers: {
						"sec-fetch-site": "cross-site",
						"sec-fetch-mode": "no-cors",
						"sec-fetch-dest": "image",
					},
				});
				expect(probe.statusCode).toBe(403);
			} finally {
				await icons.close();
			}
		});

		it("a missing icon is a 404 without the key, never the page (CAR-18)", async () => {
			for (const url of ["/icon-192.png", "/favicon-16.png"]) {
				const res = await keyed.inject(url);
				expect(res.statusCode, url).toBe(404);
				expect(res.body, url).not.toContain("spa");
			}
			// Behind the key, an unknown path is still the page.
			expect((await keyed.inject("/settings?key=k3y")).body).toBe("<p>spa</p>");
		});

		it("with the cookie, another site's page opens nothing without a click, on any path, and writes nothing", async () => {
			const cookies = { crb_key: "k3y" };
			const open = vi.spyOn(registry, "open");
			try {
				// A script's `location = ...` (or a redirect it started): a
				// top-level navigation the Lax cookie rides along with, no click.
				const nav = {
					"sec-fetch-site": "cross-site",
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
				};
				const paths = [
					"/pr/acme/widget/12",
					"/PR/acme/widget/12",
					"/Pr/acme/widget/12",
					"/%70r/acme/widget/12",
					"/%2fpr/acme/widget/12",
					`/r/${id}`,
					`/r/${id}/files`,
					"/",
					"/settings",
					r("/api/head"),
				];
				for (const site of ["cross-site", "same-site"]) {
					for (const url of paths) {
						const res = await keyed.inject({
							url,
							cookies,
							headers: { ...nav, "sec-fetch-site": site },
						});
						expect(res.statusCode, `${site} ${url}`).toBe(403);
						expect(res.body, url).not.toContain("spa");
					}
				}
				// Neither a frame, an image or a fetch, even with a click.
				for (const [mode, dest] of [
					["navigate", "iframe"],
					["no-cors", "image"],
					["cors", "empty"],
				]) {
					const res = await keyed.inject({
						url: "/pr/acme/widget/12",
						cookies,
						headers: {
							"sec-fetch-site": "cross-site",
							"sec-fetch-mode": mode,
							"sec-fetch-dest": dest,
							"sec-fetch-user": "?1",
						},
					});
					expect(res.statusCode, dest).toBe(403);
				}
				// A link the reviewer clicked on GitHub: the page.
				for (const url of ["/pr/acme/widget/12", `/r/${id}`, "/"]) {
					const res = await keyed.inject({
						url,
						cookies,
						headers: { ...nav, "sec-fetch-user": "?1" },
					});
					expect(res.statusCode, url).toBe(200);
					expect(res.body, url).toContain("spa");
				}
				// The setup line's key stays same-origin only, click or not.
				const setup = await keyed.inject({
					url: "/api/mcp/setup",
					cookies,
					headers: { ...nav, "sec-fetch-user": "?1" },
				});
				expect(setup.statusCode).toBe(403);
				expect(setup.body).not.toContain("k3y");
				// A form post or fetch from another site: refused, nothing opens.
				for (const headers of [
					{ "sec-fetch-site": "cross-site", origin: "https://evil.example" },
					{ ...nav, "sec-fetch-user": "?1" },
				]) {
					const post = await keyed.inject({
						method: "POST",
						url: "/api/reviews",
						cookies,
						headers,
						payload: { pr: "acme/widget#12" },
					});
					expect(post.statusCode, JSON.stringify(headers)).toBe(403);
				}
				expect(open).not.toHaveBeenCalled();
				// The reviewer's own: typed or bookmarked, the page's own
				// requests, and clients without Fetch Metadata (crb, an agent).
				for (const headers of [
					{ "sec-fetch-site": "none" },
					{ "sec-fetch-site": "same-origin" },
					{},
				]) {
					const page = await keyed.inject({
						url: `/r/${id}`,
						cookies,
						headers,
					});
					expect(page.statusCode, JSON.stringify(headers)).toBe(200);
					const api = await keyed.inject({
						url: r("/api/session"),
						cookies,
						headers,
					});
					expect(api.statusCode, JSON.stringify(headers)).toBe(200);
				}
			} finally {
				open.mockRestore();
			}
		});

		it("sends security headers on static, 401 and SPA responses", async () => {
			const cookies = { crb_key: "k3y" };
			const responses = [
				await keyed.inject("/files"),
				await keyed.inject({ url: "/assets/app.js", cookies }),
				await keyed.inject({ url: "/files", cookies }),
			];
			expect(responses.map((r) => r.statusCode)).toEqual([401, 200, 200]);
			for (const res of responses) {
				expect(res.headers).toMatchObject(SECURITY_HEADERS);
			}
		});

		it("serves index.html for client routes and 404 JSON for unknown API paths", async () => {
			const cookies = { crb_key: "k3y" };
			for (const url of [
				"/",
				`/r/${id}`,
				`/r/${id}/files`,
				`/r/${id}/files?path=a.txt`,
			]) {
				const res = await keyed.inject({ url, cookies });
				expect(res.statusCode).toBe(200);
				expect(res.body).toBe("<p>spa</p>");
			}
			const api = await keyed.inject({ url: "/api/nope", cookies });
			expect(api.statusCode).toBe(404);
			expect(api.json()).toEqual({ error: "Not found" });
		});

		it("accepts any Host but refuses writes from another origin", async () => {
			const cookies = { crb_key: "k3y" };
			const headers = { host: "192.168.1.5:4747" };
			const read = await keyed.inject({
				url: r("/api/session"),
				cookies,
				headers,
			});
			expect(read.statusCode).toBe(200);
			const evil = await keyed.inject({
				method: "POST",
				url: r("/api/refresh"),
				cookies,
				headers: { ...headers, origin: "http://evil.example" },
			});
			expect(evil.statusCode).toBe(403);
			const own = await keyed.inject({
				method: "POST",
				url: r("/api/refresh"),
				cookies,
				headers: { ...headers, origin: "http://192.168.1.5:4747" },
			});
			expect(own.statusCode).toBe(200);
		});
	});

	describe("on loopback behind a public URL", () => {
		const publicUrl = "https://box.tail0.ts.net:8443";
		let proxied: FastifyInstance;
		let local: string;

		beforeEach(async () => {
			proxied = await buildApp(registry, {
				accessKey: "k3y",
				loopback: true,
				publicUrl,
			});
			await proxied.listen({ port: 0, host: "127.0.0.1" });
			const address = proxied.server.address();
			if (!address || typeof address === "string") throw new Error("no port");
			local = `127.0.0.1:${address.port}`;
		});
		afterEach(async () => {
			await proxied.close();
		});

		const call = (host: string, extra: Record<string, unknown> = {}) => {
			const port = local.split(":")[1];
			return proxied.inject({
				url: r("/api/session"),
				cookies: { [`crb_key_${port}`]: "k3y" },
				headers: { host },
				...extra,
			});
		};

		it("accepts its loopback and public Hosts only", async () => {
			expect((await call(local)).statusCode).toBe(200);
			expect((await call("box.tail0.ts.net:8443")).statusCode).toBe(200);
			for (const host of [
				"evil.example",
				"box.tail0.ts.net",
				"100.1.2.3:4747",
			]) {
				expect((await call(host)).statusCode, host).toBe(403);
			}
		});

		it("takes writes from the public origin, refuses others", async () => {
			const write = (origin: string) =>
				call("box.tail0.ts.net:8443", {
					method: "POST",
					url: r("/api/refresh"),
					headers: { host: "box.tail0.ts.net:8443", origin },
				});
			expect((await write(publicUrl)).statusCode).toBe(200);
			for (const origin of [
				"http://box.tail0.ts.net:8443",
				"https://box.tail0.ts.net",
				"https://evil.example",
			]) {
				expect((await write(origin)).statusCode, origin).toBe(403);
			}
		});
	});
});

describe("the opening page's title", () => {
	const evil = '"><script>alert(1)</script>&amp; <b>';
	it("is escaped in its meta: GitHub's title is anyone's text", () => {
		const html = withPrTitle("<html><head></head><p>spa</p></html>", evil);
		expect(html).not.toContain("<script>");
		expect(html).not.toContain("<b>");
		expect(html).toContain(
			'<meta name="crb-pr-title" content="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;amp; &lt;b&gt;"></head>',
		);
		// Read back (as an HTML parser decodes it), it is the title as it was.
		const content = /content="([^"]*)"/.exec(html)?.[1] ?? "";
		const decoded = content.replace(
			/&(quot|gt|lt|#39|amp);/g,
			(_, e: string) =>
				({ quot: '"', gt: ">", lt: "<", "#39": "'", amp: "&" })[e] ?? "",
		);
		expect(decoded).toBe(evil);
		expect(withPrTitle("<head></head>", null)).toBe("<head></head>");
	});

	it("is Home's for that PR, by any case of its name; none when Home doesn't know it", () => {
		const home = {
			knownPrs: () => [
				{ owner: "Acme", repo: "Widget", number: 7, title: evil },
			],
		} as unknown as HomeService;
		expect(prTitle(home, { owner: "acme", repo: "widget", number: 7 })).toBe(
			evil,
		);
		expect(prTitle(home, { owner: "acme", repo: "widget", number: 8 })).toBe(
			null,
		);
		expect(prTitle(undefined, { owner: "a", repo: "b", number: 1 })).toBe(null);
	});
});

describe("blob route", () => {
	const TOKEN = "0123456789abcdef0123456789abcdef";
	/**
	 * PNG-signed bytes, `n` varying one of them: the same `fill`, similar
	 * enough to be a rename; another, not.
	 */
	const png = (n: number, fill = n) =>
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, n]),
			Buffer.alloc(200, fill),
		]);
	const SVG =
		'<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>\n';
	const MMD_OLD = "graph TD\n  A --> B\n";
	/** HTML in a label: served as text, never as markup. */
	const MMD_NEW = 'graph TD\n  A --> C["<script>x()</script>"]\n';
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;
	let revision: string;
	let files: ReviewView["files"];

	beforeEach(async () => {
		pr = createPrFixture({
			base: {
				binary: { "pic.png": png(1), "old.png": png(2, 42) },
				files: { "flow.mmd": MMD_OLD },
			},
			pr: {
				rename: { "old.png": "moved.png" },
				binary: {
					"pic.png": png(3),
					"moved.png": png(4, 42),
					"added.png": png(5),
					"sig.dat": png(6),
				},
				files: {
					"logo.svg": SVG,
					"svg.dat": SVG,
					"page.dat": "<!DOCTYPE html><html><body>hi</body></html>\n",
					"flow.mmd": MMD_NEW,
					"big.mermaid": `graph TD\n${"%% x\n".repeat(MERMAID_MAX_BYTES / 4)}`,
				},
			},
		});
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		app = await buildApp(registry, { accessKey: null, testHooks: TOKEN });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
		const view: ReviewView = (await inject("/review")).json();
		revision = view.revision;
		files = view.files;
	});
	afterEach(async () => {
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const inject = (
		url: string,
		extra: { method?: "GET" | "HEAD"; headers?: Record<string, string> } = {},
	) =>
		app.inject({
			method: extra.method ?? "GET",
			url: `/api/r/${id}${url}`,
			headers: { host, ...extra.headers },
		});
	const indexOf = (path: string) => {
		const f = files.find((x) => x.path === path);
		if (!f) throw new Error(`no ${path}`);
		return f.index;
	};
	const blob = (path: string, query = "side=new", extra = {}) =>
		inject(`/files/${indexOf(path)}/blob?revision=${revision}&${query}`, extra);
	const oid = (rev: string) =>
		execFileSync("git", ["rev-parse", rev], {
			cwd: pr.repo.path,
			encoding: "utf8",
		}).trim();

	it("serves a modified PNG's old and new bytes with type, nosniff, ETag and immutable cache", async () => {
		for (const [side, bytes, rev] of [
			["old", png(1), `${pr.mergeBase}:pic.png`],
			["new", png(3), `${pr.head()}:pic.png`],
		] as const) {
			const res = await blob("pic.png", `side=${side}`);
			expect(res.statusCode, res.body).toBe(200);
			expect(res.rawPayload.equals(bytes)).toBe(true);
			expect(res.headers).toMatchObject({
				"content-type": "image/png",
				"x-content-type-options": "nosniff",
				etag: `"${oid(rev)}"`,
				"cache-control": "private, max-age=31536000, immutable",
				"content-length": String(bytes.length),
				// The app-wide CSP stays on a raster image.
				"content-security-policy": "frame-ancestors 'none'",
				"x-frame-options": "DENY",
				"referrer-policy": "no-referrer",
			});
		}
	});

	it("HEAD answers the headers without reading the bytes", async () => {
		const read = vi.spyOn(Session.prototype, "blobStream");
		try {
			const head = await blob("pic.png", "side=new", { method: "HEAD" });
			expect(head.statusCode).toBe(200);
			expect(head.headers).toMatchObject({
				"content-type": "image/png",
				"content-length": String(png(3).length),
				etag: `"${oid(`${pr.head()}:pic.png`)}"`,
				"cache-control": "private, max-age=31536000, immutable",
				"x-content-type-options": "nosniff",
			});
			expect(head.body).toBe("");
			expect(read).not.toHaveBeenCalled();
			// A stale tab's probe: 409, as a GET.
			const stale = await inject(
				`/files/${indexOf("pic.png")}/blob?revision=old-one&side=new`,
				{ method: "HEAD" },
			);
			expect(stale.statusCode).toBe(409);
			expect(read).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
		}
	});

	it("an error after the blob is found is never cached", async () => {
		const read = vi
			.spyOn(Session.prototype, "blobStream")
			.mockRejectedValue(new GitError("cat-file failed"));
		try {
			for (const query of ["side=new", "side=new&sniff=1"]) {
				const res = await blob(
					query.includes("sniff") ? "sig.dat" : "pic.png",
					query,
				);
				expect(res.statusCode, query).toBe(500);
				expect(res.headers["cache-control"], query).toBeUndefined();
				expect(res.headers.etag, query).toBeUndefined();
				expect(res.headers["content-type"], query).toContain(
					"application/json",
				);
				expect(res.headers["x-content-type-options"]).toBe("nosniff");
			}
			const svg = await blob("logo.svg");
			expect(svg.statusCode).toBe(500);
			// The app-wide CSP, not the image's.
			expect(svg.headers["content-security-policy"]).toBe(
				"frame-ancestors 'none'",
			);
		} finally {
			read.mockRestore();
		}
	});

	it("blob: renamed file reads old side at oldPath", async () => {
		const file = files.find((f) => f.path === "moved.png");
		expect(file?.oldPath).toBe("old.png");
		const old = await blob("moved.png", "side=old");
		expect(old.statusCode, old.body).toBe(200);
		expect(old.rawPayload.equals(png(2, 42))).toBe(true);
		const fresh = await blob("moved.png", "side=new");
		expect(fresh.rawPayload.equals(png(4, 42))).toBe(true);
	});

	it("svg gets the sandbox CSP", async () => {
		const res = await blob("logo.svg");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.headers["content-type"]).toBe("image/svg+xml");
		// Replaces the app-wide one: one header, not two.
		expect(res.headers["content-security-policy"]).toBe(
			"default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
		);
		expect(res.headers["x-frame-options"]).toBe("DENY");
		expect(res.headers["referrer-policy"]).toBe("no-referrer");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.body).toBe(SVG);
	});

	it("a Mermaid file's sides as plain text, nosniff, cached by oid; over its cap 413 (CAR-436)", async () => {
		for (const [side, text] of [
			["old", MMD_OLD],
			["new", MMD_NEW],
		] as const) {
			const res = await blob("flow.mmd", `side=${side}`);
			expect(res.statusCode, res.body).toBe(200);
			expect(res.body).toBe(text);
			expect(res.headers).toMatchObject({
				"content-type": "text/plain; charset=utf-8",
				"x-content-type-options": "nosniff",
				"cache-control": "private, max-age=31536000, immutable",
				"content-security-policy": "frame-ancestors 'none'",
			});
		}
		const big = await blob("big.mermaid");
		expect(big.statusCode).toBe(413);
		expect(big.headers["cache-control"]).toBeUndefined();
	});

	it("unknown extension: 415 without sniff=1; with sniff=1 a PNG signature serves image/png; an SVG or HTML body is 415 even with sniff=1", async () => {
		expect((await blob("sig.dat")).statusCode).toBe(415);
		const sniffed = await blob("sig.dat", "side=new&sniff=1");
		expect(sniffed.statusCode, sniffed.body).toBe(200);
		expect(sniffed.headers["content-type"]).toBe("image/png");
		expect(sniffed.rawPayload.equals(png(6))).toBe(true);
		for (const path of ["svg.dat", "page.dat"]) {
			const res = await blob(path, "side=new&sniff=1");
			expect(res.statusCode, path).toBe(415);
			expect(res.headers["content-type"]).toContain("application/json");
			expect(res.headers["x-content-type-options"]).toBe("nosniff");
		}
		expect((await blob("sig.dat", "side=new&sniff=yes")).statusCode).toBe(400);
	});

	it("If-None-Match with the oid answers 304 with no body", async () => {
		const etag = `"${oid(`${pr.head()}:pic.png`)}"`;
		for (const sent of [etag, `W/${etag}`, `"x", ${etag}`]) {
			const res = await blob("pic.png", "side=new", {
				headers: { "if-none-match": sent },
			});
			expect(res.statusCode, sent).toBe(304);
			expect(res.body).toBe("");
			expect(res.headers.etag).toBe(etag);
		}
		const other = await blob("pic.png", "side=new", {
			headers: { "if-none-match": '"nope"' },
		});
		expect(other.statusCode).toBe(200);
	});

	it('stale revision answers 409 {error:"stale"}', async () => {
		const res = await inject(
			`/files/${indexOf("pic.png")}/blob?revision=old-one&side=new`,
		);
		expect(res.statusCode).toBe(409);
		expect(res.json()).toEqual({ error: "stale" });
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
	});

	it("no old side for an added file is 404; bad side is 400", async () => {
		const added = await blob("added.png", "side=old");
		expect(added.statusCode).toBe(404);
		expect(added.headers["x-content-type-options"]).toBe("nosniff");
		expect(added.headers["cache-control"]).toBeUndefined();
		for (const query of [
			"side=both",
			"",
			"side=new&from=x",
			"side=new&from=0",
		]) {
			expect((await blob("pic.png", query)).statusCode, query).toBe(400);
		}
		expect(
			(await inject(`/files/999/blob?revision=${revision}&side=new`))
				.statusCode,
		).toBe(404);
		expect(
			(await inject(`/files/x/blob?revision=${revision}&side=new`)).statusCode,
		).toBe(400);
		// No patch set 1 yet.
		expect((await blob("pic.png", "side=new&from=1")).statusCode).toBe(404);
	});

	it("over IMAGE_MAX_BYTES is 413", async () => {
		const limits = (body: unknown) =>
			app.inject({
				method: "POST",
				url: "/api/_test/limits",
				headers: { host, [TEST_HOOK_HEADER]: TOKEN },
				payload: body as object,
			});
		const size = png(3).length;
		const set = await limits({ imageMaxBytes: size - 1 });
		expect(set.statusCode, set.body).toBe(200);
		expect(set.json()).toEqual({ imageMaxBytes: size - 1 });
		const res = await blob("pic.png");
		expect(res.statusCode).toBe(413);
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		// Exactly the cap is served.
		await limits({ imageMaxBytes: size });
		expect((await blob("pic.png")).statusCode).toBe(200);
		// Bad bodies; null puts the default back, and so does a reset.
		for (const bad of [{ imageMaxBytes: -1 }, { imageMaxBytes: "1" }, {}]) {
			expect((await limits(bad)).statusCode, JSON.stringify(bad)).toBe(400);
		}
		expect((await limits({ imageMaxBytes: null })).json()).toEqual({
			imageMaxBytes: IMAGE_MAX_BYTES,
		});
		await limits({ imageMaxBytes: 1 });
		const reset = await app.inject({
			method: "POST",
			url: "/api/_test/reset",
			headers: { host, [TEST_HOOK_HEADER]: TOKEN },
		});
		expect(reset.statusCode).toBe(200);
		({ id } = await registry.open({ pr: pr.arg }));
		revision = ((await inject("/review")).json() as ReviewView).revision;
		expect((await blob("pic.png")).statusCode).toBe(200);
	});

	it("the path is never read from the request", async () => {
		// The blob route reads its file by index: a path, a commit or an oid
		// beside it change nothing (the tree route is the one that reads a
		// path, CAR-268, below).
		for (const query of [
			"side=new&path=../a.txt&oid=x",
			"side=new&path=docs/still.png&commit=HEAD",
		]) {
			const res = await blob("pic.png", query);
			expect(res.statusCode, query).toBe(200);
			expect(res.rawPayload.equals(png(3)), query).toBe(true);
		}
	});

	it("with an access key, the route answers 401 without the cookie", async () => {
		const keyed = await buildApp(registry, { accessKey: "k3y" });
		try {
			const url = `/api/r/${id}/files/${indexOf("pic.png")}/blob?revision=${revision}&side=new`;
			const refused = await keyed.inject({ url });
			expect(refused.statusCode).toBe(401);
			// Answered before any handler, still nosniff.
			expect(refused.headers["x-content-type-options"]).toBe("nosniff");
			const res = await keyed.inject({ url, cookies: { crb_key: "k3y" } });
			expect(res.statusCode).toBe(200);
			expect(res.rawPayload.equals(png(3))).toBe(true);
		} finally {
			await keyed.close();
		}
	});
});

describe("tree route (CAR-268)", () => {
	const TOKEN = "0123456789abcdef0123456789abcdef";
	/** An image outside every repo, a symlink's target: never served. */
	let OUTSIDE = "";
	const png = (n: number) =>
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, n]),
			Buffer.alloc(200, n),
		]);
	const SVG =
		'<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>\n';
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;
	let revision: string;

	beforeEach(async () => {
		OUTSIDE = join(mkdtempSync(join(tmpdir(), "crb-tree-outside-")), "t.png");
		writeFileSync(OUTSIDE, png(9));
		pr = createPrFixture({
			base: {
				binary: {
					"docs/still.png": png(1),
					"gone.png": png(2),
					"dir.png/inner.png": png(3),
					"pic.png": png(4),
				},
				files: { "docs/still.svg": SVG, "docs/notes.txt": "notes\n" },
				submodule: { "mod.png": "1".repeat(40) },
				// Symlinks are tree entries, never followed (CAR-268 review).
				symlink: {
					"docs/alias.png": "still.png",
					"docs/outside.png": OUTSIDE,
					linkdir: "docs",
					up: "..",
				},
			},
			pr: {
				delete: ["gone.png"],
				binary: { "pic.png": png(5) },
				files: { "README.md": "![](docs/still.png)\n" },
			},
		});
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		app = await buildApp(registry, { accessKey: null, testHooks: TOKEN });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
		revision = ((await inject("/review")).json() as ReviewView).revision;
	});
	afterEach(async () => {
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
		rmSync(dirname(OUTSIDE), { recursive: true, force: true });
	});

	const inject = (
		url: string,
		extra: { method?: "GET" | "HEAD"; headers?: Record<string, string> } = {},
	) =>
		app.inject({
			method: extra.method ?? "GET",
			url: `/api/r/${id}${url}`,
			headers: { host, ...extra.headers },
		});
	/** The tree route for `path` (encoded), `query` added as is. */
	const tree = (path: string | null, query = "", extra = {}) =>
		inject(
			`/tree/blob?revision=${revision}${
				path === null ? "" : `&path=${encodeURIComponent(path)}`
			}${query}`,
			extra,
		);
	const oid = (rev: string) =>
		execFileSync("git", ["rev-parse", rev], {
			cwd: pr.repo.path,
			encoding: "utf8",
		}).trim();

	it("serves an image the PR didn't change, at the head, with the blob route's headers", async () => {
		const res = await tree("docs/still.png");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.rawPayload.equals(png(1))).toBe(true);
		expect(res.headers).toMatchObject({
			"content-type": "image/png",
			"x-content-type-options": "nosniff",
			etag: `"${oid(`${pr.head()}:docs/still.png`)}"`,
			"cache-control": "private, max-age=31536000, immutable",
			"content-security-policy": "frame-ancestors 'none'",
			"x-frame-options": "DENY",
			"referrer-policy": "no-referrer",
		});
		// A changed one too: its head side.
		const changed = await tree("pic.png");
		expect(changed.rawPayload.equals(png(5))).toBe(true);
		const again = await tree("docs/still.png", "", {
			headers: { "if-none-match": res.headers.etag as string },
		});
		expect(again.statusCode).toBe(304);
	});

	it("HEAD answers the headers without reading the bytes", async () => {
		const read = vi.spyOn(Session.prototype, "blobStream");
		try {
			const head = await tree("docs/still.png", "", { method: "HEAD" });
			expect(head.statusCode).toBe(200);
			expect(head.headers["content-length"]).toBe(String(png(1).length));
			expect(head.body).toBe("");
			expect(read).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
		}
	});

	it("an SVG gets the sandbox CSP", async () => {
		const res = await tree("docs/still.svg");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.headers["content-type"]).toBe("image/svg+xml");
		expect(res.headers["content-security-policy"]).toBe(
			"default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
		);
		expect(res.body).toBe(SVG);
	});

	it("refuses a path that is absolute, climbs, has an alias segment, a backslash or a control character, before reading git", async () => {
		const stat = vi.spyOn(Session.prototype, "treeBlob");
		try {
			for (const path of [
				null,
				"",
				"/docs/still.png",
				"../docs/still.png",
				"docs/../docs/still.png",
				"./docs/still.png",
				"docs/./still.png",
				"docs//still.png",
				"docs/still.png/",
				"docs\\still.png",
				"docs/still.png\n",
				"docs/\0still.png",
				"docs/\u007fstill.png",
				`${"a/".repeat(2048)}x.png`,
			]) {
				const res = await tree(path);
				expect(res.statusCode, JSON.stringify(path)).toBe(400);
				expect(res.headers["cache-control"]).toBeUndefined();
				expect(res.headers["x-content-type-options"]).toBe("nosniff");
			}
			// path given twice: an array, not a string.
			const twice = await inject(
				`/tree/blob?revision=${revision}&path=pic.png&path=docs/still.png`,
			);
			expect(twice.statusCode).toBe(400);
			expect(stat).not.toHaveBeenCalled();
		} finally {
			stat.mockRestore();
		}
	});

	it("refuses a path that isn't an image type (415), before reading git", async () => {
		const stat = vi.spyOn(Session.prototype, "treeBlob");
		try {
			for (const path of ["docs/notes.txt", "README.md", "docs/still"]) {
				const res = await tree(path);
				expect(res.statusCode, path).toBe(415);
			}
			expect(stat).not.toHaveBeenCalled();
		} finally {
			stat.mockRestore();
		}
	});

	it("serves only a blob of the head's tree: a missing path, a directory, a gitlink, a file only the base has are 404", async () => {
		for (const path of [
			"docs/missing.png",
			"dir.png",
			"mod.png",
			"gone.png",
			// Read from cat-file's stdin, never argv: an option is a name.
			"--batch-all-objects.png",
		]) {
			const res = await tree(path);
			expect(res.statusCode, path).toBe(404);
			expect(res.headers["cache-control"], path).toBeUndefined();
			expect(res.headers.etag, path).toBeUndefined();
		}
		// The directory's own file is served.
		expect((await tree("dir.png/inner.png")).statusCode).toBe(200);
	});

	it("a file symlink is never followed: it serves its link text, in the repo or out of it", async () => {
		// In the repo: still.png's bytes would be png(1).
		const alias = await tree("docs/alias.png");
		expect(alias.statusCode, alias.body).toBe(200);
		expect(alias.rawPayload.toString("utf8")).toBe("still.png");
		// Outside the repo, by an absolute path: its text, never its bytes.
		const outside = await tree("docs/outside.png");
		expect(outside.statusCode, outside.body).toBe(200);
		expect(outside.rawPayload.toString("utf8")).toBe(OUTSIDE);
	});

	it("a directory symlink is never followed: a path through it is no entry (404)", async () => {
		// Followed, linkdir/still.png would be docs/still.png's png(1).
		for (const path of ["linkdir/still.png", "up/docs/still.png"]) {
			const res = await tree(path);
			expect(res.statusCode, path).toBe(404);
		}
	});

	it("a percent-encoded climb is decoded before the check; a ':' in the path is part of the path, never another commit", async () => {
		const stat = vi.spyOn(Session.prototype, "treeBlob");
		try {
			for (const raw of [
				"%2e%2e%2fpic.png",
				"docs%2F%2E%2E%2Fpic.png",
				"%2Fpic.png",
			]) {
				const res = await inject(`/tree/blob?revision=${revision}&path=${raw}`);
				expect(res.statusCode, raw).toBe(400);
			}
			expect(stat).not.toHaveBeenCalled();
		} finally {
			stat.mockRestore();
		}
		// The base's pic.png is png(4): `<base>:pic.png` as a path is a
		// missing name in the head's tree, never the base's file.
		for (const path of [`${pr.mergeBase}:pic.png`, "a:b.png", ":pic.png"]) {
			const res = await tree(path);
			expect(res.statusCode, path).toBe(404);
		}
	});

	it("with an access key, the route answers 401 without the cookie", async () => {
		const keyed = await buildApp(registry, { accessKey: "k3y" });
		try {
			const url = `/api/r/${id}/tree/blob?revision=${revision}&path=docs/still.png`;
			const refused = await keyed.inject({ url });
			expect(refused.statusCode).toBe(401);
			expect(refused.headers["x-content-type-options"]).toBe("nosniff");
			const res = await keyed.inject({ url, cookies: { crb_key: "k3y" } });
			expect(res.statusCode).toBe(200);
			expect(res.rawPayload.equals(png(1))).toBe(true);
		} finally {
			await keyed.close();
		}
	});

	it("never reads a commit the request names: only the snapshot's head, or a patch set's", async () => {
		// The base's pic.png is png(4): a rev, commit or oid beside the path
		// change nothing.
		for (const query of [
			`&rev=${pr.mergeBase}`,
			`&commit=${pr.mergeBase}`,
			`&oid=${pr.mergeBase}`,
			`&side=old`,
		]) {
			const res = await tree("pic.png", query);
			expect(res.statusCode, query).toBe(200);
			expect(res.rawPayload.equals(png(5)), query).toBe(true);
		}
		const gone = await tree("gone.png", `&commit=${pr.mergeBase}`);
		expect(gone.statusCode).toBe(404);
		// The revision names a snapshot, not a commit.
		const byCommit = await inject(
			`/tree/blob?revision=${pr.mergeBase}&path=gone.png`,
		);
		expect(byCommit.statusCode).toBe(409);
		expect((await inject("/tree/blob?path=pic.png")).statusCode).toBe(400);
		// `from` is a patch set number: none yet; a commit is refused.
		expect((await tree("pic.png", "&from=1")).statusCode).toBe(404);
		for (const from of ["x", "0", pr.mergeBase]) {
			expect((await tree("pic.png", `&from=${from}`)).statusCode, from).toBe(
				400,
			);
		}
	});

	it("over IMAGE_MAX_BYTES is 413", async () => {
		const set = await app.inject({
			method: "POST",
			url: "/api/_test/limits",
			headers: { host, [TEST_HOOK_HEADER]: TOKEN },
			payload: { imageMaxBytes: png(1).length - 1 },
		});
		expect(set.statusCode, set.body).toBe(200);
		const res = await tree("docs/still.png");
		expect(res.statusCode).toBe(413);
		expect(res.headers["cache-control"]).toBeUndefined();
	});
});

describe("blob route streams (CAR-189)", () => {
	const SIZE = 4_000_000;
	// Binary to git, as a real PNG is (its IHDR length starts with NULs):
	// filled with text bytes, git diffed the images as text, and the
	// session's background headings run (snapshot.ts) read all of them
	// into one ~30 MB buffer, sometimes while a test below measured
	// buffers (CAR-522).
	const sized = (n: number) =>
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			Buffer.alloc(n - 8, 0),
		]);
	const big = sized(SIZE);
	// Well past what the socket buffers (loopback autotunes to ~6 MB) can
	// hold, so a git the client left can't finish by itself.
	const HUGE = 24_000_000;
	/** A git is gone: generous, for a loaded machine and Windows. */
	const GONE_MS = 20_000;
	/** The `cat-file blob` gits started while `fn` runs. */
	const streamsDuring = async (fn: () => Promise<unknown>) => {
		let n = 0;
		const off = onSpawn((note) => {
			if (note.args[0] === "cat-file" && note.args.includes("blob")) n++;
		});
		try {
			await fn();
		} finally {
			off();
		}
		return n;
	};
	let pr: PrFixture;
	let registry: SessionRegistry;
	let app: FastifyInstance;
	let url: string;
	let urlOf: (path: string) => string;
	let port: number;

	beforeEach(async () => {
		pr = createPrFixture({
			pr: {
				binary: {
					"big.png": big,
					"huge.png": sized(HUGE),
					"small.png": sized(1000),
					"at.png": sized(STREAM_MIN_BYTES),
					"over.png": sized(STREAM_MIN_BYTES + 1),
				},
			},
		});
		registry = new SessionRegistry();
		const { id } = await registry.open({ pr: pr.arg });
		app = await buildApp(registry, { accessKey: null });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		port = address.port;
		const view: ReviewView = (
			await app.inject({
				url: `/api/r/${id}/review`,
				headers: { host: `127.0.0.1:${port}` },
			})
		).json();
		urlOf = (path) => {
			const file = view.files.find((f) => f.path === path);
			if (!file) throw new Error(`no ${path}`);
			return `/api/r/${id}/files/${file.index}/blob?revision=${view.revision}&side=new`;
		};
		url = urlOf("big.png");
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	/** A GET over a real socket, handing the response to `onResponse`. */
	const get = (
		onResponse: (res: IncomingMessage, req: ClientRequest) => void,
		path = url,
	) =>
		new Promise<{ ended: boolean }>((resolve) => {
			const req = httpGet({ host: "127.0.0.1", port, path }, (res) => {
				let ended = false;
				res.on("end", () => {
					ended = true;
				});
				res.on("error", () => {});
				res.on("close", () => resolve({ ended }));
				onResponse(res, req);
			});
			req.on("error", () => resolve({ ended: false }));
		});

	it("sends every byte without ever building a buffer of the blob's size", async () => {
		// The route's code path: any Buffer made or joined while the request
		// runs is measured; none may come near the blob's size. (The client
		// below counts bytes, never joins them.)
		const made: number[] = [];
		for (const fn of [
			"concat",
			"alloc",
			"allocUnsafe",
			"allocUnsafeSlow",
		] as const) {
			const original = Buffer[fn] as (...a: unknown[]) => Buffer;
			vi.spyOn(Buffer, fn).mockImplementation(((...a: unknown[]) => {
				const out = original.apply(Buffer, a);
				made.push(out.length);
				return out;
			}) as never);
		}
		let received = 0;
		let length = "";
		const { ended } = await get((res) => {
			length = String(res.headers["content-length"]);
			res.on("data", (c: Buffer) => {
				received += c.length;
			});
		});
		expect(ended).toBe(true);
		expect(received).toBe(SIZE);
		expect(length).toBe(String(SIZE));
		expect(Math.max(0, ...made)).toBeLessThan(SIZE / 8);
	});

	it("a read that fails part way aborts the response: never a clean 200", async () => {
		let source: PassThrough | undefined;
		vi.spyOn(Session.prototype, "blobStream").mockImplementation(async () => {
			source = new PassThrough();
			source.write(Buffer.alloc(1000, 1));
			return { stream: source, head: Buffer.alloc(0) };
		});
		let received = 0;
		const { ended } = await get((res) => {
			res.on("data", (c: Buffer) => {
				received += c.length;
				// The failure comes once the client has the first bytes (a 200
				// already sent): no timer.
				source?.destroy(new GitError("cat-file failed"));
			});
		});
		expect(ended).toBe(false);
		expect(received).toBeLessThan(SIZE);
	});

	it("a client that hangs up stops the git that was blocked writing to it", async () => {
		await get((res, req) => {
			// Not reading: git fills the socket and pipes, far short of the end.
			res.pause();
			void vi
				.waitFor(
					() => {
						expect(gitChildren().some((c) => c.includes("cat-file blob"))).toBe(
							true,
						);
					},
					{ timeout: GONE_MS },
				)
				.then(() => req.destroy());
		}, urlOf("huge.png"));
		await vi.waitFor(() => expect(gitChildren()).toEqual([]), {
			timeout: GONE_MS,
		});
	});

	it("streams from its own git past 1 MiB; up to it, the clone's shared reader", async () => {
		for (const [path, streams] of [
			["small.png", 0],
			["at.png", 0],
			["over.png", 1],
		] as const) {
			let received = 0;
			const n = await streamsDuring(() =>
				get((res) => {
					res.on("data", (c: Buffer) => {
						received += c.length;
					});
				}, urlOf(path)),
			);
			expect(n, path).toBe(streams);
			expect(received, path).toBe(
				{
					"small.png": 1000,
					"at.png": STREAM_MIN_BYTES,
					"over.png": STREAM_MIN_BYTES + 1,
				}[path],
			);
		}
	});

	it("a 304 and a HEAD open no stream", async () => {
		const open = vi.spyOn(Session.prototype, "blobStream");
		const first = await app.inject({
			url,
			method: "HEAD",
			headers: { host: `127.0.0.1:${port}` },
		});
		expect(first.statusCode).toBe(200);
		const again = await app.inject({
			url,
			headers: {
				host: `127.0.0.1:${port}`,
				"if-none-match": first.headers.etag as string,
			},
		});
		expect(again.statusCode).toBe(304);
		expect(open).not.toHaveBeenCalled();
	});
});
