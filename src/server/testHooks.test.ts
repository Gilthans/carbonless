import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import {
	letThrough,
	prView,
	release,
	reviewThread,
} from "../../test/fake-gh/scenario";
import { fakeGhServerCalls } from "../../test/fake-gh/server.mjs";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { quietFor } from "../../test/sleep";
import { buildApp } from "./app";
import { ghRunning, runGh } from "./gh";
import { gitChildren } from "./git";
import { HomeService } from "./home/homeService";
import { presetTestHooks } from "./preset/fetch";
import { SessionRegistry } from "./registry";
import { startServer } from "./serve";
import { placingHooks, Session } from "./session";
import {
	type ResetAnswer,
	registerTestHooks,
	TEST_HOOK_HEADER,
	TestDoor,
	type TestState,
	testHookToken,
} from "./testHooks";
import { createTracer } from "./trace";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const TOKEN = "0123456789abcdef0123456789abcdef";

describe("test hooks", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let app: FastifyInstance | undefined;
	let host: string;

	const serve = async (testHooks: string | null, webRoot?: string) => {
		app = await buildApp(registry, {
			accessKey: null,
			testHooks,
			...(webRoot ? { webRoot } : {}),
		});
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
		return app;
	};
	const call = (
		method: "GET" | "POST",
		url: string,
		token: string | null = TOKEN,
		extra: Record<string, string> = {},
	) =>
		(app as FastifyInstance).inject({
			method,
			url,
			headers: {
				host,
				...(token === null ? {} : { [TEST_HOOK_HEADER]: token }),
				...extra,
			},
		});
	const reset = async (): Promise<ResetAnswer> => {
		const res = await call("POST", "/api/_test/reset");
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};

	beforeEach(() => {
		pr = createPrFixture();
		registry = new SessionRegistry();
	});
	afterEach(async () => {
		await app?.close();
		app = undefined;
		await registry.closeAll();
		await pr.cleanup();
	});

	it("takes only a 32-hex token from the environment", () => {
		expect(testHookToken(TOKEN)).toBe(TOKEN);
		for (const bad of [undefined, "", "1", TOKEN.toUpperCase(), `${TOKEN}0`]) {
			expect(testHookToken(bad)).toBeNull();
		}
	});

	it("without a token the routes don't exist (404)", async () => {
		await serve(null);
		await registry.open({ pr: pr.arg });
		expect((await call("POST", "/api/_test/reset")).statusCode).toBe(404);
		expect((await call("GET", "/api/_test/state")).statusCode).toBe(404);
		expect((await call("POST", "/api/_test/open")).statusCode).toBe(404);
		expect((await call("POST", "/api/_test/limits")).statusCode).toBe(404);
		expect((await call("POST", "/api/_test/turn-age")).statusCode).toBe(404);
		expect((await call("POST", "/api/_test/placing")).statusCode).toBe(404);
		expect((await call("POST", "/api/_test/home-age")).statusCode).toBe(404);
		expect((await call("POST", "/api/_test/auto-poll")).statusCode).toBe(404);
		expect(registry.openIds()).toHaveLength(1);
	});

	it("a wrong or missing token is refused (403) and resets nothing", async () => {
		await serve(TOKEN);
		const { session } = await registry.open({ pr: pr.arg });
		for (const token of [null, "", "f".repeat(32), TOKEN.slice(1)]) {
			for (const [method, url] of [
				["POST", "/api/_test/reset"],
				["GET", "/api/_test/state"],
				["POST", "/api/_test/open"],
				["POST", "/api/_test/limits"],
				["POST", "/api/_test/turn-age"],
				["POST", "/api/_test/placing"],
				["POST", "/api/_test/home-age"],
				["POST", "/api/_test/auto-poll"],
			] as const) {
				const res = await call(method, url, token);
				expect(res.statusCode, `${method} ${url} ${token}`).toBe(403);
			}
		}
		expect(session.closed).toBe(false);
		expect(registry.openIds()).toHaveLength(1);
	});

	it("POST /placing makes every placement job fail (a message) or run (null); 400 for anything else; a reset lets them run", async () => {
		await serve(TOKEN);
		const placing = (fail: unknown) =>
			(app as FastifyInstance).inject({
				method: "POST",
				url: "/api/_test/placing",
				headers: { host, [TEST_HOOK_HEADER]: TOKEN },
				payload: { fail },
			});
		try {
			expect((await placing("git failed")).statusCode).toBe(200);
			expect(placingHooks.fail).toBe("git failed");
			expect((await placing(3)).statusCode).toBe(400);
			expect(placingHooks.fail).toBe("git failed");
			expect((await placing(null)).statusCode).toBe(200);
			expect(placingHooks.fail).toBeNull();
			await placing("again");
			await reset();
			expect(placingHooks.fail).toBeNull();
		} finally {
			placingHooks.fail = null;
		}
	});

	it("POST /preset sets the extra repos and holds or releases preset loads; a reset clears both (CAR-334)", async () => {
		await serve(TOKEN);
		const preset = (payload: unknown) =>
			(app as FastifyInstance).inject({
				method: "POST",
				url: "/api/_test/preset",
				headers: { host, [TEST_HOOK_HEADER]: TOKEN },
				payload: payload as Record<string, unknown>,
			});
		try {
			expect((await preset({ repos: ["Acme/W"] })).json()).toEqual({
				repos: ["acme/w"],
				held: false,
			});
			expect(presetTestHooks.repos).toEqual(["acme/w"]);
			expect((await preset({ repos: "x" })).statusCode).toBe(400);
			expect((await preset({ hold: 1 })).statusCode).toBe(400);
			await preset({ hold: true });
			const gate = presetTestHooks.hold;
			expect(gate).not.toBeNull();
			let passed = false;
			void gate?.then(() => {
				passed = true;
			});
			await preset({ hold: false });
			await gate;
			expect(passed).toBe(true);
			expect(presetTestHooks.hold).toBeNull();
			await preset({ hold: true });
			await reset();
			expect(presetTestHooks.repos).toEqual([]);
			expect(presetTestHooks.hold).toBeNull();
		} finally {
			presetTestHooks.repos = [];
			presetTestHooks.release?.();
			presetTestHooks.hold = null;
		}
	});

	it("POST /home-age refuses a malformed body (400); a repo Home doesn't hold ages nothing", async () => {
		await serve(TOKEN);
		const age = (body: unknown) =>
			(app as FastifyInstance).inject({
				method: "POST",
				url: "/api/_test/home-age",
				headers: { host, [TEST_HOOK_HEADER]: TOKEN },
				payload: body as object,
			});
		for (const bad of [
			{},
			{ repo: "acme/api" },
			{ repo: "acme/api", ms: -1 },
			{ repo: "acme/api", ms: 1.5 },
			{ repo: "acme/api", ms: 1, numbers: ["1"] },
		]) {
			expect((await age(bad)).statusCode, JSON.stringify(bad)).toBe(400);
		}
		const res = await age({ repo: "acme/api", ms: 1000 });
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ aged: 0 });
	});

	it("sits behind the host check", async () => {
		await serve(TOKEN);
		await registry.open({ pr: pr.arg });
		const res = await call("POST", "/api/_test/reset", TOKEN, {
			host: "evil.example",
		});
		expect(res.statusCode).toBe(403);
		expect(registry.openIds()).toHaveLength(1);
	});

	it("reset closes a session whose background gh read is held: it stops, and a fresh open works", async () => {
		await serve(TOKEN);
		const { id, session } = await registry.open({ pr: pr.arg });
		// A read whose threads GitHub holds: it runs on in the background.
		pr.scenario({
			hold: ["threads"],
			prs: {
				12: {
					view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
					graphql: { reviewThreads: [reviewThread({ path: "a.txt" })] },
				},
			},
		});
		await session.overview(0);
		// Held once the fake gh has logged it: the log is written inside the
		// call, before its hold. (crb's own count goes up at the spawn, before
		// the fake gh has the call: not yet running there.)
		await vi.waitFor(
			() => expect(pr.ghLog()).toMatch(/reviewThreads[\s\S]*viewerCanResolve/),
			{ timeout: 10_000 },
		);
		expect(ghRunning().calls).not.toHaveLength(0);
		expect(fakeGhServerCalls().running).toBeGreaterThan(0);

		const answer = await reset();
		expect(answer).toEqual({
			closed: 1,
			ghInFlight: 0,
			ghChildren: 0,
			gitChildren: 0,
			leftovers: [],
		});
		expect(session.closed).toBe(true);
		expect(gitChildren()).toEqual([]);
		// The held gh was killed: the fake gh serves nothing more of it.
		await vi.waitFor(() => expect(fakeGhServerCalls().running).toBe(0), {
			timeout: 10_000,
		});
		const calls = pr.ghLog();
		release(process.env.CRB_FAKE_GH ?? "", "threads");
		await quietFor(300, "the killed gh serving more");
		expect(pr.ghLog()).toBe(calls);

		// The registry still works: the same PR opens a new session.
		const again = await registry.open({ pr: pr.arg });
		expect(again.id).toBe(id);
		expect(again.session).not.toBe(session);
		expect(again.session.closed).toBe(false);
		expect((await again.session.overview()).title).toBe("Add widget cache");
	});

	/** A bare server with the hooks and a short wait (no host check). */
	const quickHooks = async (settleMs: number, home?: HomeService) => {
		const quick = Fastify();
		await registerTestHooks(quick, {
			token: TOKEN,
			registry,
			door: new TestDoor(),
			settleMs,
			...(home ? { home } : {}),
		});
		return {
			reset: async (): Promise<ResetAnswer> => {
				const res = await quick.inject({
					method: "POST",
					url: "/api/_test/reset",
					headers: { [TEST_HOOK_HEADER]: TOKEN },
				});
				expect(res.statusCode, res.body).toBe(200);
				return res.json();
			},
			close: () => quick.close(),
		};
	};
	/** Sessions closed so far (close() calls, by session). */
	const closes = () => {
		const spy = vi.spyOn(Session.prototype, "close");
		return {
			sessions: () => spy.mock.contexts as Session[],
			restore: () => spy.mockRestore(),
		};
	};
	const views = () => (pr.ghLog().match(/^pr view /gm) ?? []).length;

	it("a reset doesn't wait past its deadline for an open GitHub holds: it names it, and the open closes what it lands with", async () => {
		const hooks = await quickHooks(300);
		const closed = closes();
		try {
			pr.scenario({ hold: ["prView"] });
			const before = views();
			const opening = registry.open({ pr: pr.arg });
			opening.catch(() => {});
			await vi.waitFor(() => expect(views()).toBeGreaterThan(before), {
				timeout: 10_000,
			});
			const answer = await hooks.reset();
			expect(answer.closed).toBe(0);
			expect(answer.leftovers).toContain(`open ${pr.arg} (pending)`);
			expect(answer.ghInFlight).toBeGreaterThan(0);

			release(process.env.CRB_FAKE_GH ?? "", "prView");
			await expect(opening).rejects.toThrow("The server was reset");
			expect(registry.openIds()).toEqual([]);
			const late = closed.sessions();
			expect(late).toHaveLength(1);
			await vi.waitFor(() => expect(late[0]?.closed).toBe(true));
			// The next reset finds nothing left.
			const again = await hooks.reset();
			expect(again).toMatchObject({ closed: 0, leftovers: [] });
		} finally {
			closed.restore();
			await hooks.close();
		}
	});

	it("a Home read that lands while the reset waits leaves nothing cached", async () => {
		// Home's config read answers only when the test says so.
		let answer: (() => void) | undefined;
		const config = {
			views: [{ name: "My PRs", repos: ["acme/api"] }],
			refresh: { minutes: 5 },
		};
		const home = new HomeService({
			config: {
				read: () =>
					new Promise((resolve) => {
						answer = () => resolve({ config, problems: [] });
					}),
				update: async () => config,
			},
		});
		const hooks = await quickHooks(20_000, home);
		const homeResets = vi.spyOn(home, "reset");
		try {
			const reading = home.repo("acme", "api");
			reading.catch(() => {});
			await vi.waitFor(() => expect(answer).toBeDefined());
			// A gh call the reset waits for (no session's: it stops for none).
			pr.scenario({ hold: ["prView"] });
			const view = runGh([
				"pr",
				"view",
				"12",
				"-R",
				"acme/widget",
				"--json",
				"title",
			]);
			view.catch(() => {});
			await vi.waitFor(() => expect(ghRunning().calls).not.toHaveLength(0));
			const resetting = hooks.reset();
			// Home was cleared; its read, past that await, writes meanwhile.
			await vi.waitFor(() => expect(homeResets).toHaveBeenCalledTimes(1));
			answer?.();
			await vi.waitFor(() => expect(home.cachedRepos()).toEqual(["acme/api"]));
			release(process.env.CRB_FAKE_GH ?? "", "prView");
			expect((await resetting).leftovers).toEqual([]);
			expect(home.cachedRepos()).toEqual([]);
			await reading;
		} finally {
			homeResets.mockRestore();
			await hooks.close();
		}
	});

	it("an open or reopen while a reset runs is refused; the reset leaves nothing open", async () => {
		const { id } = await registry.open({ pr: pr.arg });
		// The reset is held up by an open GitHub holds.
		pr.scenario({ hold: ["prView"] });
		const before = views();
		const held = registry.open({ pr: pr.arg, viewer: "someone" });
		held.catch(() => {});
		await vi.waitFor(() => expect(views()).toBeGreaterThan(before), {
			timeout: 10_000,
		});
		const resetting = registry.reset(20_000);
		// A straggler of the test that ended: a reopen by id, another form of
		// the open. GitHub would answer them (letThrough).
		letThrough(process.env.CRB_FAKE_GH ?? "", "prView");
		await expect(registry.get(id)).rejects.toThrow("The server is resetting");
		await expect(
			registry.open({ pr: "https://github.com/acme/widget/pull/12" }),
		).rejects.toThrow("The server is resetting");
		release(process.env.CRB_FAKE_GH ?? "", "prView");
		expect(await resetting).toEqual({ closed: 1, pending: [] });
		await expect(held).rejects.toThrow("The server was reset");
		expect(registry.openIds()).toEqual([]);
		// After it, opens work again.
		expect((await registry.open({ pr: pr.arg })).id).toBe(id);
	});

	it("a reopen by id begun before a reset opens nothing after it", async () => {
		const { id } = await registry.open({ pr: pr.arg });
		await registry.reset();
		// Reopened by id (a bookmark): its pr view is held.
		pr.scenario({ hold: ["prView"] });
		const before = views();
		const reopening = registry.get(id);
		reopening.catch(() => {});
		await vi.waitFor(() => expect(views()).toBeGreaterThan(before), {
			timeout: 10_000,
		});
		const resetting = registry.reset(20_000);
		release(process.env.CRB_FAKE_GH ?? "", "prView");
		expect(await resetting).toEqual({ closed: 0, pending: [] });
		await expect(reopening).rejects.toThrow("The server was reset");
		expect(registry.openIds()).toEqual([]);
	});

	it("after a reset, a request form opened before reads GitHub again, as in a fresh process", async () => {
		await registry.open({ pr: pr.arg });
		await registry.reset();
		// Another form of the same PR opens the review again.
		await registry.open({ pr: "https://github.com/acme/widget/pull/12" });
		const before = views();
		// The first form: no memory of it, so a fresh open (its pr view).
		await registry.open({ pr: pr.arg });
		expect(views()).toBeGreaterThan(before);
	});

	/** The review `id` with its test over: the door closed. */
	const testEnded = async (webRoot?: string) => {
		await serve(TOKEN, webRoot);
		const { id } = await registry.open({ pr: pr.arg });
		const end = await (app as FastifyInstance).inject({
			method: "POST",
			url: "/api/_test/reset",
			headers: { host, [TEST_HOOK_HEADER]: TOKEN },
			payload: { close: true },
		});
		expect(end.json()).toMatchObject({ closed: 1, leftovers: [] });
		return { id, path: `/api/r/${id}/session` };
	};
	const state = async (): Promise<TestState> =>
		(await call("GET", "/api/_test/state")).json();
	/** A whole request to `at`, once the server has it; the client, to hang up. */
	const ask = async (server: FastifyInstance, at: string, path: string) => {
		const arrived = new Promise<void>((resolve) => {
			server.server.once("request", () => resolve());
		});
		const [name, port] = at.split(":") as [string, string];
		const socket = connect(Number(port), name);
		socket.on("error", () => {});
		socket.write(`GET ${path}?key=k HTTP/1.1\r\nHost: ${at}\r\n\r\n`);
		await arrived;
		return socket;
	};

	it("after a test's end, a leftover request whose client has gone never asks for the review (CAR-622)", async () => {
		// With the page's files, as crb serve has: an async onSend hook.
		const webRoot = mkdtempSync(join(tmpdir(), "crb-web-"));
		onTestFinished(() => rmSync(webRoot, { recursive: true, force: true }));
		writeFileSync(
			join(webRoot, "index.html"),
			'<script type="module" src="/assets/index-abc.js"></script>',
		);
		const { path } = await testEnded(webRoot);
		// What would reopen it, called as the review's route begins.
		const get = vi.spyOn(registry, "get");
		onTestFinished(() => get.mockRestore());
		(await ask(app as FastifyInstance, host, path)).destroy();
		await quietFor(300, "the request reopening the review");
		expect(get).not.toHaveBeenCalled();
		expect(await state()).toMatchObject({ sessions: [], late: [] });
	});

	it("after a test's end, a request whose client still waits is late, named without its key; the next test's open lets requests in (CAR-622)", async () => {
		const { id, path } = await testEnded();
		const before = views();
		const live = await fetch(`http://${host}${path}?key=k`);
		expect(live.status).toBe(503);
		expect(await state()).toMatchObject({
			sessions: [],
			late: [`GET ${path}`],
		});
		// Reported once.
		expect((await state()).late).toEqual([]);
		expect(views()).toBe(before);

		expect((await call("POST", "/api/_test/open")).json()).toEqual({
			late: [],
		});
		expect((await fetch(`http://${host}${path}`)).status).toBe(200);
		expect((await state()).sessions).toEqual([id]);
	});

	describe("the door, opening", () => {
		/** A closed door before one route; a client hangs up only when told to. */
		const closedDoor = async (openSettleMs: number) => {
			const door = new TestDoor({ hangUpMs: 60_000, openSettleMs });
			const guarded = Fastify();
			onTestFinished(async () => {
				guarded.server.closeAllConnections();
				await guarded.close();
			});
			door.guard(guarded);
			guarded.get("/x", async () => "in");
			await guarded.listen({ port: 0, host: "127.0.0.1" });
			const address = guarded.server.address();
			if (!address || typeof address === "string") throw new Error("no port");
			const at = `127.0.0.1:${address.port}`;
			door.close();
			return { door, at, ask: () => ask(guarded, at, "/x") };
		};

		it("waits for a request refused while it waits: none is judged in the next test", async () => {
			const { door, at, ask } = await closedDoor(60_000);
			const first = await ask();
			let opened = false;
			const opening = door.open().then((late) => {
				opened = true;
				return late;
			});
			const second = await ask();
			first.destroy();
			await quietFor(200, "the door opening with a request still unjudged");
			expect(opened).toBe(false);
			second.destroy();
			expect(await opening).toEqual([]);
			expect((await fetch(`http://${at}/x`)).status).toBe(200);
		});

		it("doesn't wait past its bound: what isn't judged by then is late, by name, and only once", async () => {
			const { door, at, ask } = await closedDoor(50);
			const held = await ask();
			expect(await door.open()).toEqual(["GET /x (not yet seen to hang up)"]);
			held.destroy();
			expect((await fetch(`http://${at}/x`)).status).toBe(200);
			expect(await door.takeLate()).toEqual([]);
		});
	});

	it("a reset in mid-test leaves the door open: the page's next request reopens the review", async () => {
		await serve(TOKEN);
		const { id } = await registry.open({ pr: pr.arg });
		await reset();
		expect((await call("GET", `/api/r/${id}/session`)).statusCode).toBe(200);
		expect(registry.openIds()).toEqual([id]);
	});

	it("after a reset, the same PR opened again is a new session; state shows it", async () => {
		await serve(TOKEN);
		const first = await registry.open({ pr: pr.arg });
		const state = async (): Promise<TestState> =>
			(await call("GET", "/api/_test/state")).json();
		expect((await state()).sessions).toEqual([first.id]);
		expect((await reset()).closed).toBe(1);
		const after = await state();
		expect(after.sessions).toEqual([]);
		expect(after.homeRepos).toEqual([]);
		expect(after.rss).toBeGreaterThan(0);
		expect(after.gh).toEqual([]);
		expect(after.git).toEqual([]);
		const second = await registry.open({ pr: pr.arg });
		expect(second.session).not.toBe(first.session);
		expect(first.session.closed).toBe(true);
		// An empty server resets to the same.
		expect(await reset()).toMatchObject({ closed: 1 });
		expect(await reset()).toMatchObject({ closed: 0 });
	});
});

describe("crb serve's test hooks", () => {
	let dir: string;
	const saved = {
		state: process.env.XDG_STATE_HOME,
		config: process.env.XDG_CONFIG_HOME,
		hooks: process.env.CRB_TEST_HOOKS,
	};
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-hooks-"));
		process.env.XDG_STATE_HOME = join(dir, "state");
		process.env.XDG_CONFIG_HOME = join(dir, "config");
	});
	afterEach(() => {
		for (const [k, v] of Object.entries({
			XDG_STATE_HOME: saved.state,
			XDG_CONFIG_HOME: saved.config,
			CRB_TEST_HOOKS: saved.hooks,
		})) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	});
	const reset = async (env: string | undefined) => {
		if (env === undefined) delete process.env.CRB_TEST_HOOKS;
		else process.env.CRB_TEST_HOOKS = env;
		const log: string[] = [];
		const s = await startServer({ port: 0, log: (m) => log.push(m) });
		// Read once, then gone: no gh, git or agent child inherits it.
		expect(process.env.CRB_TEST_HOOKS).toBeUndefined();
		try {
			const res = await fetch(`${s.url}/api/_test/reset`, {
				method: "POST",
				headers: { [TEST_HOOK_HEADER]: TOKEN },
			});
			return { status: res.status, log };
		} finally {
			await s.close();
		}
	};

	it("has none unless $CRB_TEST_HOOKS holds a token", async () => {
		expect((await reset(undefined)).status).toBe(404);
		const bad = await reset("not-a-token");
		expect(bad.status).toBe(404);
		expect(bad.log).toContain(
			"CRB_TEST_HOOKS is not a 32-hex token: test hooks off",
		);
		expect((await reset(TOKEN)).status).toBe(200);
	});
});

describe("request spans", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-req-trace-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const spans = () =>
		readdirSync(dir).flatMap((f) =>
			readFileSync(join(dir, f), "utf8")
				.trim()
				.split("\n")
				.flatMap(
					(line) =>
						JSON.parse(line).resourceSpans[0].scopeSpans[0].spans as {
							name: string;
							traceId: string;
							parentSpanId?: string;
						}[],
				),
		);

	it("go under an incoming traceparent of another trace; in the server's own trace, or without one, as before", async () => {
		const tracer = createTracer({
			dir,
			service: "crb",
			flushOnExit: false,
		});
		const parent = tracer.start("server root");
		tracer.setDefaultParent(parent.context);
		const registry = new SessionRegistry();
		const app = await buildApp(registry, { accessKey: null, tracer });
		try {
			const headers = { host: "127.0.0.1" };
			await app.inject({
				url: "/api/version",
				headers: {
					...headers,
					traceparent:
						"00-0123456789abcdef0123456789abcdef-0011223344556677-01",
				},
			});
			await app.inject({ url: "/api/version", headers });
			// The server's own trace (the test that started it): under the
			// server's span, where its own gits and gh already are.
			await app.inject({
				url: "/api/version",
				headers: {
					...headers,
					traceparent: `00-${parent.context?.traceId}-8899aabbccddeeff-01`,
				},
			});
			// Not a traceparent: as without one.
			await app.inject({
				url: "/api/version",
				headers: { ...headers, traceparent: "nonsense" },
			});
		} finally {
			await app.close();
			await registry.closeAll();
		}
		tracer.flush();
		const requests = spans().filter((s) => s.name === "GET /api/version");
		expect(requests).toHaveLength(4);
		expect(requests[0]).toMatchObject({
			traceId: "0123456789abcdef0123456789abcdef",
			parentSpanId: "0011223344556677",
		});
		for (const s of requests.slice(1)) {
			expect(s).toMatchObject({
				traceId: parent.context?.traceId,
				parentSpanId: parent.context?.spanId,
			});
		}
	});
});
