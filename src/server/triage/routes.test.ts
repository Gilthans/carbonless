import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	prView,
	release,
	reviewThread,
	threadComment,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import { dimension, itemId } from "../../../test/triage.js";
import { emptyTriage, type Source } from "../../shared/triage.js";
import type { ReviewView } from "../../shared/types.js";
import { AgentThreadStore } from "../agent/store.js";
import { buildApp } from "../app.js";
import { clonePath } from "../clone.js";
import { presetTestHooks } from "../preset/fetch.js";
import { type OpenRequest, SessionRegistry } from "../registry.js";
import { RefStore } from "../review/refStore.js";
import { slugify } from "../slug.js";
import type { SetTriageInput } from "./review.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** What the review's session adds to what the ref holds. */
const OF_HEAD = {
	head: expect.stringMatching(/^[0-9a-f]{40}$/),
	sourcesHead: expect.stringMatching(/^[0-9a-f]{40}$/),
	size: { files: 2, additions: 3, deletions: 2 },
};
const NEW = { ...emptyTriage("overview"), writable: true, ...OF_HEAD };
const NONE = emptyTriage("details");

describe("triage routes", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;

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

	const call = (
		method: "GET" | "POST",
		path: string,
		payload?: unknown,
		of = id,
	) =>
		app.inject({
			method,
			url: `/api/r/${of}${path}`,
			headers: { host },
			...(payload !== undefined ? { payload: payload as object } : {}),
		});
	const triage = async (of = id) => {
		const res = await call("GET", "/triage", undefined, of);
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const choose = (path: string, head = pr.head(), of = id) =>
		call("POST", "/triage/path", { head, path }, of);
	/** Send Back with one ask of the reviewer's, added first. */
	const sendBack = async (text = "Please split it") => {
		const ask = (await added(text)).json().asks.at(-1);
		return call("POST", "/triage/path", {
			head: pr.head(),
			path: "send-back",
			asks: [{ id: ask.id, text }],
			clientId: `tri.${ask.id}`,
		});
	};
	/** The page's own ask, added. */
	const added = (value: string, of = id, head = pr.head()) =>
		call(
			"POST",
			"/triage/edit",
			{ head, analysis: null, target: { kind: "ask" }, added: true, value },
			of,
		);
	const AGENT = { name: "claude", version: "1.0.0" };
	const BLAST = { kind: "dimension" as const, id: "blast-radius" };
	const input = (extra: Partial<SetTriageInput> = {}): SetTriageInput => ({
		head: pr.head(),
		base: pr.mergeBase,
		summary: "Adds a thing.",
		dimensions: [dimension("blast-radius", 4)],
		value: [],
		safety: [],
		asks: [{ text: "Please add a test" }],
		recommendation: { path: "prepare", reason: "It is large" },
		...extra,
	});
	/** The agent's analysis, as its tool will store it. */
	const analyze = async (extra: Partial<SetTriageInput> = {}) => {
		const { triage: of } = await registry.get(id);
		if (!of) throw new Error("no triage");
		return of.set(input(extra), AGENT);
	};
	/** The PR on GitHub, with its commits' dates (an --as-of or --head review reads them). */
	const dated = () =>
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
					graphql: {
						commits: [
							{
								commit: {
									oid: pr.head(),
									committedDate: "2026-01-01T00:00:00Z",
								},
							},
						],
					},
				},
			},
		});
	const reads = async (req: OpenRequest) => {
		dated();
		return (await registry.open(req)).id;
	};

	it("GET /triage of a new review lands on the overview", async () => {
		expect(await triage()).toEqual(NEW);
	});

	it("POST quick, then GET lands on files", async () => {
		const res = await choose("quick");
		expect(res.statusCode, res.body).toBe(200);
		const view = {
			...NEW,
			rev: expect.stringMatching(/^[0-9a-f]{40}$/),
			landing: "files",
			path: { path: "quick", head: pr.head(), at: expect.any(String) },
		};
		expect(res.json()).toEqual({ view });
		expect(await triage()).toEqual(view);
	});

	it("POST send-back posts its asks and answers with the review and the triage", async () => {
		const res = await sendBack();
		expect(res.statusCode, res.body).toBe(200);
		const url = expect.stringContaining("#pullrequestreview-");
		expect(res.json()).toEqual({ review: { url }, view: await triage() });
		expect(await triage()).toMatchObject({
			landing: "overview",
			path: { path: "send-back", post: { state: "posted", url } },
		});
	});

	it("POST prepare says the agent has the question", async () => {
		const res = await choose("prepare");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json()).toMatchObject({
			asked: true,
			view: { landing: "files", path: { path: "prepare" } },
		});
		expect((await call("GET", "/agent/threads")).body).toContain(
			"prepare_guide",
		);
	});

	it("POST send-back that GitHub refuses, or whose end nobody knows, says which", async () => {
		const failing = (over: object) =>
			pr.scenario({
				prs: {
					12: { view: prView({ headRefOid: pr.head(), baseRefName: "main" }) },
				},
				...over,
			});
		failing({ failNext: { op: "verdict", status: 422, message: "Nope" } });
		const refused = await sendBack("One");
		expect(refused.statusCode, refused.body).toBe(400);
		expect(refused.json()).toMatchObject({ code: "invalid" });
		expect((await triage()).path.post).toMatchObject({ state: "failed" });
		failing({
			failNext: { op: "verdict", status: 502 },
			unavailable: { match: "reviews --paginate", times: "always" },
		});
		// GitHub can't say whether the first is there after all: nothing is sent.
		const waiting = await sendBack("One");
		expect(waiting.statusCode, waiting.body).toBe(409);
		expect(waiting.json()).toMatchObject({ code: "triage-posting" });
		// Another one goes, and nobody knows whether it got there.
		const doubt = await sendBack("Two");
		expect([doubt.statusCode, doubt.json().code]).toEqual([
			502,
			"triage-in-doubt",
		]);
		expect((await triage()).path.post).toEqual({
			state: "posting",
			clientId: expect.stringMatching(/^tri\./),
		});
	});

	it("the last path chosen wins", async () => {
		expect((await choose("quick")).statusCode).toBe(200);
		expect((await sendBack()).statusCode).toBe(200);
		expect(await triage()).toMatchObject({
			landing: "overview",
			path: { path: "send-back" },
		});
	});

	it("choosing the path already chosen on this head writes nothing", async () => {
		expect((await choose("quick")).statusCode).toBe(200);
		const first = await triage();
		const again = await choose("quick");
		expect(again.statusCode, again.body).toBe(200);
		// The path's `at` is its event's stamp: a new commit would move it.
		expect(await triage()).toEqual(first);
		// Another path is a new choice, and the same path again after it too.
		expect((await choose("prepare")).statusCode).toBe(200);
		const second = (await triage()).path;
		expect(second.path).toBe("prepare");
		expect((await choose("quick")).statusCode).toBe(200);
		expect((await triage()).path.path).toBe("quick");
		expect((await triage()).path.at).not.toBe(first.path.at);
	});

	it("POST refuses a short head, an unknown path and asks that can't post", async () => {
		const head = pr.head();
		const asks = [{ id: itemId(1), text: "Split it" }];
		const clientId = `tri.${itemId(2)}`;
		for (const body of [
			{ head, path: "send-back" },
			{ head, path: "send-back", asks: [], clientId },
			{ head, path: "send-back", asks },
			{ head, path: "send-back", asks, clientId: itemId(2) },
			{ head, path: "send-back", asks, clientId: `tri.${itemId(2)} -->` },
			{ head, path: "send-back", asks, clientId, lines: [] },
			{ head, path: "send-back", asks: [{ ...asks[0], why: "x" }], clientId },
			{ head, path: "quick", asks, clientId },
			{ head: head.slice(0, 8), path: "quick" },
			{ head: head.toUpperCase().replace(/^./, "A"), path: "quick" },
			{ head: 7, path: "quick" },
			{ path: "quick" },
			{ head, path: "approve" },
			{ head, path: ["quick"] },
			{ head },
			[],
			undefined,
		]) {
			const res = await call("POST", "/triage/path", body);
			expect(res.statusCode, JSON.stringify(body)).toBe(400);
		}
		expect(await triage()).toEqual(NEW);
	});

	it("POST with a head that isn't the triage's is 409, names the head it is now, and writes nothing", async () => {
		// A 64-hex head is an OID too: past the parser, refused as another head.
		for (const head of ["1".repeat(40), "1".repeat(64)]) {
			const res = await choose("quick", head);
			expect(res.statusCode, res.body).toBe(409);
			expect(res.json()).toMatchObject({
				code: "triage-head",
				head: pr.head(),
			});
			// Words for the reviewer's toast: no OID in them (it is in `head`).
			expect(res.json().error).toBe(
				"The PR moved on. Look at what changed, then try again.",
			);
		}
		expect(await triage()).toEqual(NEW);
	});

	it("a session pinned on a head reads its triage, and POST is 409 and writes nothing", async () => {
		const pinned = await reads({
			pr: pr.arg,
			head: { kind: "sha", prefix: pr.head() },
		});
		expect(pinned).not.toBe(id);
		const READ_ONLY = { ...emptyTriage("overview"), ...OF_HEAD };
		expect(await triage(pinned)).toEqual(READ_ONLY);
		// Its own head, right for any other session.
		const res = await choose("quick", pr.head(), pinned);
		expect(res.statusCode, res.body).toBe(409);
		expect(res.json()).toMatchObject({ code: "triage-pinned" });
		expect((await added("Mine", pinned)).json()).toMatchObject({
			code: "triage-pinned",
		});
		expect(await triage(pinned)).toEqual(READ_ONLY);
	});

	it("as of a cutoff: lands on details, and POST is 409", async () => {
		const other = await reads({ pr: pr.arg, asOf: "2099-01-01T00:00:00Z" });
		expect(await triage(other)).toEqual(NONE);
		for (const res of [
			await choose("quick", pr.head(), other),
			await added("Mine", other),
		]) {
			expect(res.statusCode, res.body).toBe(409);
			expect(res.json()).toMatchObject({ code: "no-triage" });
		}
	});

	it("as someone else: lands on details whatever you chose, and POST is 409", async () => {
		expect((await choose("quick")).statusCode).toBe(200);
		const other = await reads({ pr: pr.arg, viewer: "someone-else" });
		expect(await triage(other)).toEqual(NONE);
		const res = await choose("quick", pr.head(), other);
		expect(res.statusCode, res.body).toBe(409);
		expect(res.json()).toMatchObject({ code: "no-triage" });
	});

	it("an earlier review of the PR: lands on details, and POST is 409", async () => {
		// Started: an earlier review opens on its patch set.
		const view: ReviewView = (await call("GET", "/review")).json();
		const key = view.files[0]?.clusters[0]?.key;
		const marked = await call("POST", "/review/states", {
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		});
		expect(marked.statusCode, marked.body).toBe(200);
		expect((await choose("quick")).statusCode).toBe(200);
		await registry.reset();
		expect(await reads({ pr: pr.arg, review: id })).toBe(id);
		expect(await triage()).toEqual(NONE);
		const res = await choose("quick");
		expect(res.statusCode, res.body).toBe(409);
		expect(res.json()).toMatchObject({ code: "no-triage" });
	});

	it("a reopening review answers its triage without its open", async () => {
		expect((await choose("quick")).statusCode).toBe(200);
		// As a restart does: the next request reopens the review, and its PR
		// read is held, so the open waits.
		await registry.reset();
		pr.scenario({
			prs: {
				12: { view: prView({ headRefOid: pr.head(), baseRefName: "main" }) },
			},
			hold: ["prView"],
		});
		let opened = false;
		const session = call("GET", "/session").then((res) => {
			opened = true;
			return res;
		});
		try {
			expect(await triage()).toMatchObject({
				landing: "files",
				path: { path: "quick", head: pr.head() },
			});
			expect(opened).toBe(false);
		} finally {
			release(process.env.CRB_FAKE_GH ?? "", "prView");
		}
		expect((await session).statusCode).toBe(200);
		expect(await triage()).toMatchObject({ landing: "files" });
	});

	it("GET /triage/landing says the tab alone, as the triage does", async () => {
		const landing = async (of = id) => {
			const res = await call("GET", "/triage/landing", undefined, of);
			expect(res.statusCode, res.body).toBe(200);
			return res.json();
		};
		expect(await landing()).toEqual({ landing: "overview" });
		expect((await choose("quick")).statusCode).toBe(200);
		expect(await landing()).toEqual({ landing: "files" });
		// None here: Details, as the triage says.
		const other = await reads({ pr: pr.arg, viewer: "someone-else" });
		expect(await landing(other)).toEqual({ landing: "details" });
	});

	it("a reopening review with an analysis: its landing answers at once, the analysis waits for the open (only the head tells whether it is older)", async () => {
		expect((await analyze()).stored).toBe(true);
		expect((await choose("quick")).statusCode).toBe(200);
		await registry.reset();
		const next = pr.moveHead({ "new.txt": "newer\n" });
		pr.scenario({
			prs: {
				12: { view: prView({ headRefOid: next, baseRefName: "main" }) },
			},
			hold: ["prView"],
		});
		let answered = false;
		const reading = triage().then((view) => {
			answered = true;
			return view;
		});
		try {
			const res = await call("GET", "/triage/landing");
			expect(res.json()).toEqual({ landing: "files" });
			await vi.waitFor(() => expect(pr.ghLog()).toMatch(/pr view/));
			expect(answered).toBe(false);
		} finally {
			release(process.env.CRB_FAKE_GH ?? "", "prView");
		}
		expect(await reading).toMatchObject({
			writable: true,
			analysis: { older: true, summary: { value: "Adds a thing." } },
		});
	});

	it("a reopening review a preset may still apply to: neither answers before its open (never an empty triage first)", async () => {
		presetTestHooks.repos = ["acme/widget"];
		await registry.reset();
		pr.scenario({
			prs: {
				12: { view: prView({ headRefOid: pr.head(), baseRefName: "main" }) },
			},
			hold: ["prView"],
		});
		const answered: string[] = [];
		const all = Promise.all(
			["/triage", "/triage/landing"].map(async (path) => {
				const res = await call("GET", path);
				answered.push(path);
				return res.json();
			}),
		);
		try {
			await vi.waitFor(() => expect(pr.ghLog()).toMatch(/pr view/));
			// A read that needs nothing of the open is in: these aren't.
			expect((await call("GET", "/glossary")).statusCode).toBe(200);
			expect(answered).toEqual([]);
			release(process.env.CRB_FAKE_GH ?? "", "prView");
			expect(await all).toEqual([NEW, { landing: "overview" }]);
		} finally {
			release(process.env.CRB_FAKE_GH ?? "", "prView");
			// Only once both answered: a request may look at the allowed repos
			// late, and would then answer from the ref.
			await Promise.allSettled([all]);
			presetTestHooks.repos = [];
		}
	});

	it("POST edit and suggestion answer the new triage", async () => {
		const first = await analyze();
		const head = pr.head();
		const edited = await call("POST", "/triage/edit", {
			head,
			analysis: first.analysis,
			target: BLAST,
			field: "score",
			value: 2,
		});
		expect(edited.statusCode, edited.body).toBe(200);
		expect(edited.json()).toEqual(await triage());
		expect(edited.json().analysis.dimensions[0].score).toEqual({
			value: 2,
			by: "human",
			agent: 4,
		});
		const second = await analyze({
			summary: "Again.",
			suggestions: [{ target: BLAST, field: "score", why: "Billing" }],
		});
		const decided = await call("POST", "/triage/suggestion", {
			head,
			analysis: second.analysis,
			target: BLAST,
			field: "score",
			decision: "accepted",
			value: 4,
		});
		expect(decided.statusCode, decided.body).toBe(200);
		expect(decided.json()).toEqual(await triage());
		expect(decided.json().analysis.dimensions[0].score).toEqual({
			value: 4,
			by: "ai",
		});
	});

	it("POST edit and suggestion refuse a bad body with 400, and write nothing", async () => {
		const { analysis } = await analyze();
		const { rev } = await triage();
		const head = pr.head();
		const edit = { head, analysis, target: BLAST, field: "score", value: 2 };
		const ask = { kind: "ask", id: itemId(3) };
		for (const body of [
			undefined,
			[],
			{ ...edit, head: head.slice(0, 8) },
			{ ...edit, analysis: "x" },
			{ ...edit, analysis: undefined },
			{ ...edit, target: { kind: "line", id: "a" } },
			{ ...edit, target: { kind: "summary", id: "a" } },
			{ ...edit, value: 9 },
			{ ...edit, value: null },
			{ ...edit, field: "recommendation" },
			{ ...edit, cleared: true },
			// No mark's key, nor any other, is ever dropped in silence.
			{ ...edit, state: "reviewed" },
			{ ...edit, lines: [1] },
			{ head, analysis, target: BLAST, removed: true },
			{ head, analysis, target: ask, removed: false },
			{ head, analysis, target: ask, removed: true },
			{ head, analysis, target: ask, added: true, value: "Mine" },
		]) {
			const res = await call("POST", "/triage/edit", body);
			expect(res.statusCode, JSON.stringify(body)).toBe(400);
			expect(res.json().error).toMatch(/./);
		}
		const decision = {
			head,
			analysis,
			target: BLAST,
			field: "score",
			decision: "accepted",
			value: 4,
		};
		for (const body of [
			undefined,
			{ ...decision, decision: "maybe" },
			{ ...decision, analysis: null },
			{ ...decision, analysis: itemId(9) },
			{ ...decision, value: 5 },
			{ ...decision, field: "presence", value: true },
			{ ...decision, reviewed: true },
		]) {
			const res = await call("POST", "/triage/suggestion", body);
			expect(res.statusCode, JSON.stringify(body)).toBe(400);
		}
		expect((await triage()).rev).toBe(rev);
	});

	it("POST edit and suggestion on another head are 409 with the head it is now", async () => {
		const { analysis } = await analyze();
		const head = "1".repeat(40);
		for (const res of [
			await added("Mine", id, head),
			await call("POST", "/triage/suggestion", {
				head,
				analysis,
				target: BLAST,
				field: "score",
				decision: "dismissed",
				value: 4,
			}),
		]) {
			expect(res.statusCode, res.body).toBe(409);
			expect(res.json()).toMatchObject({
				code: "triage-head",
				head: pr.head(),
			});
		}
	});

	it("an analysis starts no patch set and changes no line's state", async () => {
		const review = async () => (await call("GET", "/review")).json();
		const session = async () => (await call("GET", "/session")).json();
		const before = await review();
		const { patchsets } = await session();
		expect((await analyze()).stored).toBe(true);
		expect((await added("Mine")).statusCode).toBe(200);
		expect(await review()).toEqual(before);
		expect((await session()).patchsets).toEqual(patchsets);
		expect((await triage()).analysis.patchset).toBeNull();
	});

	describe("sources, as the session reads them", () => {
		/** Why each of `sources` was refused (null: it resolved). */
		const check = async (...sources: Source[]) => {
			const { refused } = await analyze({
				dryRun: true,
				value: sources.map((source, i) => ({
					title: `Item ${i}`,
					details: "",
					sources: [source],
				})),
			});
			return sources.map(
				(_, i) => refused.find((r) => r.item === `value ${i + 1}`)?.why ?? null,
			);
		};

		it("a file of the diff or the tree, a deleted one, and lines past the end", async () => {
			await call("GET", "/review");
			pr.moveHead({ "a.txt": null, "b.txt": "one\ntwo" });
			expect((await call("POST", "/refresh")).statusCode).toBe(200);
			expect(
				await check(
					{ file: "b.txt", range: [1, 2] },
					{ file: "b.txt", range: [2, 3] },
					{ file: "a.txt" },
					{ file: "a.txt", range: [1, 1] },
					{ file: "none.txt" },
				),
			).toEqual([
				null,
				expect.stringMatching(/2 lines/),
				null,
				expect.stringMatching(/deleted/),
				expect.stringMatching(/no file/),
			]);
		});

		it("an artifact at the head, and not once the head moved", async () => {
			const session = await registry.get(id);
			await session.attachArtifact({
				side: "head",
				path: "report.md",
				content: Buffer.from("# Report\n"),
				mediaType: "text/markdown",
			});
			expect(await check({ artifact: "report.md" })).toEqual([null]);
			pr.moveHead({ "new.txt": "newer\n" });
			expect((await call("POST", "/refresh")).statusCode).toBe(200);
			expect(await check({ artifact: "report.md" })).toEqual([
				expect.stringMatching(/only/),
			]);
		});

		it("the head's checks, the description, and every comment but one not sent yet", async () => {
			const url = (n: number) => `https://ci.example.com/run/${n}`;
			const node = (nid: string, login: string, body: string) => ({
				id: nid,
				author: { login, __typename: "User" },
				createdAt: "2026-01-01T00:00:00Z",
				submittedAt: "2026-01-01T00:00:00Z",
				body,
			});
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							body: `Tested with\n10k rows, see ${url(1)}`,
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
							comments: [node("IC_1", "bob", `Look: ${url(2)}`)],
							reviews: [
								{
									...node("PRR_1", "bob", `And ${url(3)}`),
									state: "COMMENTED",
								},
								// The viewer's own, not submitted: nobody else sees it.
								{
									...node("PRR_2", "Octo_Cat", `Draft ${url(5)}`),
									state: "PENDING",
									submittedAt: null,
								},
							],
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									threadComment({
										login: "bob",
										text: `On the code ${url(4)}`,
										commit: pr.head(),
									}),
									threadComment({
										login: "Octo_Cat",
										text: `Draft ${url(6)}`,
										pending: true,
									}),
								]),
							],
						},
					},
				},
			});
			expect((await call("POST", "/refresh")).statusCode).toBe(200);
			expect(
				await check(
					{ check: "build" },
					{ check: "deploy" },
					{ description: "Tested with 10k rows" },
					{ description: "Tested with 1M rows" },
				),
			).toEqual([
				null,
				expect.stringMatching(/no check "deploy"/),
				null,
				expect.stringMatching(/description/),
			]);
			const mine = expect.stringMatching(/comment/);
			expect(
				await check(...[1, 2, 3, 4, 5].map((n) => ({ link: url(n) }))),
			).toEqual([null, null, null, null, mine]);
			const session = await registry.get(id);
			const { readId } = await session.overview();
			const [thread] = (await session.threads(readId, "full")).threads;
			const tid = thread?.id ?? "";
			const [texts] = (await session.comments(readId, [tid])).threads;
			const [sent, draft] = texts?.comments ?? [];
			expect(draft?.pending).toBe(true);
			expect(
				await check(
					{ comment: "IC_1" },
					{ comment: "PRR_1" },
					{ comment: tid },
					{ comment: sent?.id ?? "" },
					{ comment: "PRR_2" },
				),
			).toEqual([null, null, null, null, mine]);
			expect(
				await check({ comment: draft?.id ?? "" }, { link: url(6) }),
			).toEqual([mine, mine]);
		});
	});

	it("the run follows the conversation: waiting, then what its turn came to", async () => {
		const head = pr.head();
		const asked = await call("POST", "/agent/threads", {
			clientId: "c1",
			review: true,
			text: "Triage this PR",
		});
		expect(asked.statusCode, asked.body).toBeLessThan(300);
		const thread = asked.json();
		const session = await registry.get(id);
		await session.triage?.request({
			head,
			thread: thread.id,
			message: thread.messages[0].id,
			by: "human",
		});
		expect((await triage()).run).toEqual({
			state: "waiting",
			message: thread.messages[0].id,
		});
		const store = new AgentThreadStore(
			new RefStore(clonePath("acme", "widget")),
			id,
			slugify("Octo_Cat"),
		);
		await store.message(thread.id, {
			by: "ai",
			text: "",
			agent: AGENT,
			stop: "error",
			error: "Out of credit",
			activity: [],
			replyTo: thread.messages[0].id,
		});
		expect((await triage()).run).toEqual({
			state: "failed",
			error: "Out of credit",
		});
		expect((await analyze()).stored).toBe(true);
		expect((await triage()).run).toBeNull();
	});
});
