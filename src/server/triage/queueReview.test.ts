import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AcpScenario,
	acpLog,
	releaseAcp,
	useFakeAcp,
} from "../../../test/fake-acp/scenario";
import { prView } from "../../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture";
import { dimension } from "../../../test/triage";
import { DEFAULT_ANALYSIS_PROMPT } from "../../shared/triage";
import { agentsDir } from "../agent/checkout";
import { setServerMcp } from "../agent/host";
import { buildApp } from "../app";
import { SessionRegistry } from "../registry";
import { newEvent, type TriageEvent } from "../review/events";
import { RefStore } from "../review/refStore";
import { progressRef } from "../review/reviews";
import type { Session } from "../session";
import { type AddOptions, type QueueState, TriageQueue } from "./queue";
import { reviewToAnalyze } from "./queueReview";
import { TriageStore } from "./store";

// Real git, fake gh and fake agent processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** The queue on a real review, with the fake agent working through crb's MCP. */
describe("the queue's runs (CAR-604)", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let app: FastifyInstance;
	let queue: TriageQueue;
	let fake: ReturnType<typeof useFakeAcp> | undefined;
	/** Each run's review, once it is open. */
	let runs: Awaited<ReturnType<typeof reviewToAnalyze>>[];

	const KEY = "acme/widget#12";
	const PR = { owner: "acme", repo: "widget", number: 12 };
	const alone: AddOptions = { by: "human", endAfter: false, front: true };
	const several: AddOptions = { by: "human", endAfter: true };

	const input = (head: string) => ({
		head,
		base: pr.mergeBase,
		summary: "Changes two lines of a file.",
		dimensions: [dimension("blast-radius", 2)],
		value: [],
		safety: [],
		asks: [],
		recommendation: { path: "quick", reason: "Two lines of text" },
	});
	/** The fake agent, configured: it stores an analysis unless `scenario` says otherwise. */
	const agent = (scenario: Partial<AcpScenario> = {}) => {
		fake = useFakeAcp(pr.repo.path, {
			agent: { name: "Fake Agent", version: "1.0.0" },
			answers: [
				{
					text: "Stored.",
					tools: [{ name: "set_triage", args: input(pr.head()) }],
				},
			],
			...scenario,
		});
	};

	beforeEach(async () => {
		pr = createPrFixture();
		registry = new SessionRegistry();
		runs = [];
		queue = new TriageQueue({
			dir: `${pr.repo.path}-queue`,
			self: () => ({ pid: process.pid, port: 1 }),
			open: async ({ owner, repo, number }) => {
				const { session } = await registry.openUnattended({
					pr: `${owner}/${repo}#${number}`,
				});
				const run = reviewToAnalyze(session);
				runs.push(run);
				return run;
			},
			pollMs: 10,
			graceMs: 5_000,
		});
		registry.triageQueue = queue;
		app = await buildApp(registry, { accessKey: null, mcpKeepAliveMs: 50 });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		setServerMcp({ url: `http://127.0.0.1:${address.port}/mcp`, key: null });
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await queue.close();
		await app.close();
		await registry.closeAll();
		setServerMcp(null);
		fake?.restore();
		fake = undefined;
		await pr.cleanup();
	});

	const session = async (): Promise<Session> =>
		(await registry.open({ pr: pr.arg })).session;
	const events = async (): Promise<TriageEvent[]> => {
		const s = (await session()) as unknown as {
			repo: string;
			viewer: string;
			id: string;
		};
		const store = new TriageStore(new RefStore(s.repo), s.id, s.viewer);
		return (await store.events()) as TriageEvent[];
	};
	const types = async () => (await events()).map((e) => e.type);
	/** Once the queue has nothing to say of the PR, and nothing left to do. */
	const done = async () => {
		await vi.waitFor(() => expect(queue.idle()).toBe(true), {
			timeout: 30_000,
			interval: 20,
		});
		expect(queue.stateOf(KEY)).toBeNull();
	};
	const asked = async () => {
		const [t] = (await (await session()).agent?.threads()) ?? [];
		return t?.messages.filter((m) => m.by === "human") ?? [];
	};
	const spawns = () =>
		acpLog(fake?.log ?? "").filter((e) => e.method === "initialize").length;

	it("one of several: asks, starts the agent, and ends it once it stored and answered; no patch set, no path", async () => {
		agent();
		queue.add(PR, several);
		await done();
		const s = await session();
		expect(await types()).toEqual(["triage-requested", "triage-set"]);
		const view = await s.triage?.read();
		expect(view).toMatchObject({
			run: null,
			path: null,
			landing: "overview",
			analysis: { head: pr.head(), older: false },
		});
		expect(await asked()).toMatchObject([{ text: DEFAULT_ANALYSIS_PROMPT }]);
		const status = await s.agent?.status();
		expect(status).toMatchObject({ state: "off", waiting: 0 });
		expect(status?.spawned).toBeUndefined();
		// Nothing of it is the reviewer's work.
		expect(s.info().patchset).toBeNull();
		expect(await s.progressTip()).toBe("");
		expect(pr.ghLog()).not.toMatch(/mutation|--method|-X /);
	});

	it("a single one's agent stays ready", async () => {
		agent();
		queue.add(PR, alone);
		await done();
		const s = await session();
		await vi.waitFor(async () =>
			expect(await s.agent?.status()).toMatchObject({
				state: "ready",
				connected: true,
				waiting: 0,
			}),
		);
	});

	it("never ends the agent while the reviewer has the review open", async () => {
		agent({ hold: ["prompt"] });
		queue.add(PR, several);
		await vi.waitFor(async () => expect(await asked()).toHaveLength(1));
		registry.pageSeen((await session()).id);
		releaseAcp(fake?.scenario ?? "", "prompt");
		await done();
		expect((await (await session()).agent?.status())?.connected).toBe(true);
	});

	it("nor once they wrote to it, through another server too: a question, an edit, a mark", async () => {
		agent({ hold: ["prompt"] });
		queue.add(PR, several);
		await vi.waitFor(() => expect(spawns()).toBe(1));
		const [run] = runs;
		const s = await session();
		const { snapshotHead: head } = s.info();
		const wrote = () => run?.reviewerThere();
		expect(await wrote()).toBe(false);
		await s.triage?.edit({
			head,
			analysis: null,
			target: { kind: "ask" },
			added: true,
			value: "Add a test",
		});
		expect(await wrote()).toBe(true);
		releaseAcp(fake?.scenario ?? "", "prompt");
		await done();
		expect((await s.agent?.status())?.connected).toBe(true);
	});

	it("whatever they wrote counts, with no page here: another question, or a mark", async () => {
		const s = await session();
		const refs = new RefStore((s as unknown as { repo: string }).repo);
		const run = reviewToAnalyze(s);
		await run.ask("human", new AbortController().signal);
		expect(await run.reviewerThere()).toBe(false);
		await s.agent?.askReview("And why is it slow?");
		expect(await run.reviewerThere()).toBe(true);

		// The same question, found waiting by a later run.
		const next = reviewToAnalyze(s);
		await vi.waitFor(async () => {
			await next.ask("human", new AbortController().signal);
			expect(await next.reviewerThere()).toBe(false);
		});
		await refs.appendEvent(
			progressRef(s.id, s.info().viewer),
			"crb: started PS1",
			newEvent("patchset-started", s.info().viewer, {
				patchset: 1,
				revision: "a".repeat(40),
				mergeBase: pr.mergeBase,
				head: pr.head(),
			}),
			s.info().viewer,
		);
		expect(await next.reviewerThere()).toBe(true);
	});

	it.each([
		["its spawned agent", true],
		["the reviewer's own session, joined there", false],
	])(
		"another server has %s: the question is left for it, and nothing there is touched",
		async (_, spawned) => {
			agent();
			const s = await session();
			const dir = join(agentsDir(), s.id);
			mkdirSync(dir, { recursive: true });
			const flag = join(dir, "acp-on");
			if (spawned) writeFileSync(flag, new Date().toISOString());
			writeFileSync(
				join(dir, "claim.json"),
				JSON.stringify({ pid: process.pid, port: 4999, token: "theirs" }),
			);
			queue.add(PR, several);
			await done();
			expect(await types()).toEqual(["triage-requested"]);
			expect(spawns()).toBe(0);
			// Set by this run, it would start an agent once that session leaves.
			expect(existsSync(flag)).toBe(spawned);
			expect((await s.triage?.read())?.run?.state).toBe("waiting");
		},
	);

	it("a review whose agent another server takes as it is started here: that server's agent and its question stay", async () => {
		agent();
		const s = await session();
		const dir = join(agentsDir(), s.id);
		const theirs = JSON.stringify({
			pid: process.pid,
			port: 4999,
			token: "theirs",
		});
		const { join: broker } = s.agent ?? {};
		if (!broker) throw new Error("no agent");
		const check = broker.claimCheck.bind(broker);
		vi.spyOn(broker, "claimCheck").mockImplementation(async () => {
			const free = await check();
			// Its page was open there: it takes the claim first.
			writeFileSync(join(dir, "claim.json"), theirs);
			return free;
		});
		queue.add(PR, several);
		await done();
		expect(existsSync(join(dir, "acp-on"))).toBe(true);
		expect(readFileSync(join(dir, "claim.json"), "utf8")).toBe(theirs);
		const [t] = (await s.agent?.threads()) ?? [];
		expect(t).toMatchObject({ waiting: true, messages: [{ by: "human" }] });
		expect((await s.triage?.read())?.run?.state).toBe("waiting");
	});

	it("told to stop, it asks nothing and starts no agent", async () => {
		agent();
		const s = await session();
		const early = new AbortController();
		early.abort(new Error("closing"));
		await expect(reviewToAnalyze(s).ask("human", early.signal)).rejects.toThrow(
			"closing",
		);
		expect(await types()).toEqual([]);

		const late = new AbortController();
		const { agent: host } = s;
		if (!host) throw new Error("no agent");
		const ask = host.askReview.bind(host);
		vi.spyOn(host, "askReview").mockImplementation(async (...args) => {
			const asked = await ask(...args);
			late.abort(new Error("closing"));
			return asked;
		});
		await expect(reviewToAnalyze(s).ask("human", late.signal)).rejects.toThrow(
			"closing",
		);
		expect(await types()).toEqual(["triage-requested"]);
		expect(host.join.spawned()).toBe(false);
	});

	it("a question that waits since an earlier push is the new push's request, not asked twice", async () => {
		const s = await session();
		queue.add(PR, alone);
		await done();
		const pushed = pr.moveHead({ "later.txt": "later\n" });
		agent({ answers: [{ text: "Looks fine." }] });
		queue.add(PR, alone);
		await done();
		expect(await asked()).toHaveLength(1);
		expect(await events()).toMatchObject([
			{ type: "triage-requested", head: expect.not.stringMatching(pushed) },
			{ type: "triage-requested", head: pushed },
		]);
		// What came of it is of the push: it shows.
		expect((await s.triage?.read())?.run).toEqual({ state: "unfinished" });
	});

	it("the reviewer's own joined session answers, and stays joined; the configured agent never replaces it", async () => {
		agent();
		const s = await session();
		const host = s.agent;
		if (!host) throw new Error("no agent");
		const { request } = host.join.request({ name: "mine", machine: "here" });
		await host.join.answer(request, true);
		const { token } = (await host.join.outcome(request, 0)) as {
			token: string;
		};
		queue.add(PR, several);
		await vi.waitFor(async () =>
			expect((await host.sessionNext(token))?.thread).toBeTruthy(),
		);
		await host.sessionSetTriage(token, input(pr.head()) as never);
		await done();
		expect(host.join.isJoined()).toBe(true);
		expect(host.join.isSpawned()).toBe(false);
		expect(spawns()).toBe(0);
	});

	it("an agent that was there before is asked, never started again nor ended", async () => {
		agent();
		const s = await session();
		await s.agent?.startAcp();
		await vi.waitFor(async () =>
			expect(await s.agent?.status()).toMatchObject({ state: "ready" }),
		);
		queue.add(PR, several);
		await done();
		expect(await types()).toEqual(["triage-requested", "triage-set"]);
		expect((await s.agent?.status())?.connected).toBe(true);
		expect(spawns()).toBe(1);
	});

	it("with no agent configured the question waits, and the queue goes on", async () => {
		queue.add(PR, alone);
		await done();
		expect(await types()).toEqual(["triage-requested"]);
		const s = await session();
		expect((await s.triage?.read())?.run?.state).toBe("waiting");
		// Pressed again: the same question, never a second one.
		queue.add(PR, alone);
		await done();
		expect(await asked()).toHaveLength(1);
		// With an agent by then, that question is answered.
		agent();
		queue.add(PR, alone);
		await done();
		expect(await types()).toEqual(["triage-requested", "triage-set"]);
		expect(await asked()).toHaveLength(1);
	});

	it("a version analyzed already isn't asked about again", async () => {
		agent();
		queue.add(PR, several);
		await done();
		queue.add(PR, several);
		await done();
		expect(await types()).toEqual(["triage-requested", "triage-set"]);
		expect(spawns()).toBe(1);
	});

	it("an agent that ends its turn with nothing stored, or can't start: the run is over and says so", async () => {
		agent({ answers: [{ text: "Looks fine." }] });
		queue.add(PR, several);
		await done();
		const s = await session();
		expect((await s.triage?.read())?.run).toEqual({ state: "unfinished" });
		expect((await s.agent?.status())?.connected).toBeUndefined();

		fake?.restore();
		agent({ initializeError: "no login" });
		queue.add(PR, several);
		await done();
		// Its agent is gone, why it failed isn't.
		expect(await s.agent?.status()).toMatchObject({ state: "off", waiting: 0 });
		expect((await s.triage?.read())?.run).toMatchObject({
			state: "failed",
			error: expect.stringMatching(/./),
		});
		expect(await asked()).toHaveLength(2);
	});

	it("an agent that takes the question and never ends is stopped at the limit; the question doesn't wait again", async () => {
		agent({ hold: ["prompt"] });
		await queue.close();
		const runLimitMs = 1_234_567;
		queue = new TriageQueue({
			dir: `${pr.repo.path}-queue`,
			self: () => ({ pid: process.pid, port: 1 }),
			open: async () => reviewToAnalyze(await session()),
			pollMs: 10,
			runLimitMs,
		});
		// The limit passes on the test's cue: once the agent has the question.
		const timers = vi.spyOn(globalThis, "setTimeout");
		queue.add(PR, several);
		await vi.waitFor(
			() =>
				expect(acpLog(fake?.log ?? "").map((e) => e.method)).toContain(
					"mcp/next",
				),
			{ timeout: 20_000 },
		);
		const limit = timers.mock.calls.find(([, ms]) => ms === runLimitMs)?.[0];
		if (!limit) throw new Error("no limit");
		(limit as () => void)();
		await done();
		const s = await session();
		expect((await s.triage?.read())?.run).toEqual({ state: "unfinished" });
		expect(await s.agent?.status()).toMatchObject({ state: "off", waiting: 0 });
	});

	it("an agent detached meanwhile: the run ends, and the question waits", async () => {
		agent({ hold: ["prompt"] });
		queue.add(PR, alone);
		await vi.waitFor(async () => expect(await asked()).toHaveLength(1));
		const s = await session();
		// It has the question: running says less, from the opening on.
		await vi.waitFor(() =>
			expect(acpLog(fake?.log ?? "").map((e) => e.method)).toContain(
				"mcp/next",
			),
		);
		await s.agent?.detach();
		await done();
		expect((await s.triage?.read())?.run?.state).toBe("waiting");
	});

	it("a review open since an earlier push moves to the PR's head, unless its page is open; it is analyzed on it either way", async () => {
		const s = await session();
		const pushed = pr.moveHead({ "later.txt": "later\n" });
		agent();
		queue.add(PR, alone);
		await done();
		expect(s.info().snapshotHead).toBe(pushed);
		expect((await events())[0]).toMatchObject({ head: pushed });

		registry.pageSeen(s.id);
		const again = pr.moveHead({ "more.txt": "more\n" });
		await reviewToAnalyze(s).ask("human", new AbortController().signal);
		expect(s.info().snapshotHead).toBe(pushed);
		expect((await events()).at(-1)).toMatchObject({
			type: "triage-requested",
			head: again,
		});
	});

	it("a review on a patch set is analyzed on the PR's head after a push, and stays on the patch set", async () => {
		const s = await session();
		const key = (await s.review()).files[0]?.clusters[0]?.key ?? "";
		await s.setStates(s.snapshot().revision, [{ key, state: "reviewed" }]);
		const first = pr.head();
		const pushed = pr.moveHead({ "later.txt": "later\n" });
		agent();
		queue.add(PR, alone);
		await done();
		expect(await types()).toEqual(["triage-requested", "triage-set"]);
		expect((await events()).map((e) => "head" in e && e.head)).toEqual([
			pushed,
			pushed,
		]);
		expect(await s.triage?.read()).toMatchObject({
			head: pushed,
			run: null,
			analysis: { head: pushed, older: false, patchset: null },
		});
		expect(s.info()).toMatchObject({ patchset: 1, snapshotHead: first });
		// Pressed again: it is analyzed.
		const { signal } = new AbortController();
		expect(await reviewToAnalyze(s).ask("human", signal)).toBe("done");
	});

	describe("the setting's own", () => {
		const auto: AddOptions = { by: "auto", endAfter: true };
		const { signal } = new AbortController();
		const asks = async (mayAsk: (head: string) => Promise<boolean>) =>
			reviewToAnalyze(await session(), undefined, mayAsk).ask("auto", signal);

		it("asks once for a head, in the setting's name; its agent ends, and no patch set, path or GitHub write comes of it", async () => {
			agent();
			queue.add(PR, auto);
			await done();
			const all = await events();
			expect(all.map((e) => [e.type, e.by])).toEqual([
				["triage-requested", "auto"],
				["triage-set", "ai"],
			]);
			const s = await session();
			expect(await s.agent?.status()).toMatchObject({ state: "off" });
			expect(s.info().patchset).toBeNull();
			expect((await s.triage?.read())?.path).toBeNull();
			expect(await s.progressTip()).toBe("");
			expect(pr.ghLog()).not.toMatch(/mutation|--method|-X /);
			queue.add(PR, auto);
			await done();
			expect(await types()).toHaveLength(2);
			expect(spawns()).toBe(1);
		});

		it("asks nothing where a person's question for that head waits, or came to nothing", async () => {
			agent({ answers: [{ text: "", stop: "error", error: "Out of credit" }] });
			const s = await session();
			await s.agent?.askReview("Triage this", {
				triage: { head: pr.head(), by: "human" },
			});
			queue.add(PR, auto);
			await done();
			expect(await types()).toEqual(["triage-requested"]);
			expect(spawns()).toBe(0);
			await s.agent?.startAcp();
			await vi.waitFor(async () =>
				expect((await s.triage?.read())?.run?.state).toBe("failed"),
			);
			queue.add(PR, auto);
			await done();
			expect(await types()).toEqual(["triage-requested"]);
			expect(await asked()).toHaveLength(1);
		});

		it("asks only for a head it may, the one GitHub has now", async () => {
			agent();
			const heads: string[] = [];
			await session();
			const pushed = pr.moveHead({ "later.txt": "later\n" });
			const answer = await asks(async (head) => {
				heads.push(head);
				return false;
			});
			expect(answer).toBe("done");
			expect(heads).toEqual([pushed]);
			expect(await types()).toEqual([]);
			expect(await asked()).toEqual([]);
			expect(spawns()).toBe(0);
		});
	});

	it("a merged PR is refused, whatever Home still thought", async () => {
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: pr.head(),
						baseRefName: "main",
						state: "MERGED",
					}),
				},
			},
		});
		queue.add(PR, alone);
		await vi.waitFor(() =>
			expect(queue.stateOf(KEY)).toMatchObject({
				state: "failed",
				error: "The PR is merged",
			}),
		);
		expect(await types()).toEqual([]);
	});

	it("queued shows on the review's own page, before anything is asked", async () => {
		const s = await session();
		const before = await s.agent?.status();
		vi.spyOn(queue, "stateOf").mockReturnValue({ state: "queued" });
		const view = await s.triage?.read();
		expect(view?.run).toEqual({ state: "queued" });
		const status = await s.agent?.status();
		expect(status?.triageRev).toBe(view?.rev);
		expect(status?.triageRev).not.toBe(before?.triageRev);
	});

	it("a queued review still opening never answers from its ref alone, which can't say so", async () => {
		const { id } = await session();
		const read = async (state: QueueState | null) => {
			const other = new SessionRegistry();
			try {
				other.triageQueue = { stateOf: () => state };
				const opening = other.reopening(id);
				const reads = await opening?.reads;
				if (!reads) throw new Error("not reopening");
				const view = await reads.triage();
				await opening?.session;
				return view;
			} finally {
				await other.closeAll();
			}
		};
		expect(await read(null)).toMatchObject({ run: null });
		expect(await read({ state: "queued" })).toBeNull();
	});
});
