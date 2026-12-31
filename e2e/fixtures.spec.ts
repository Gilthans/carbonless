import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { readRequests, type Span, spansOf } from "../scripts/test-profile/load";
import { tracer } from "../src/server/trace";
import { release, reviewThread, threadComment } from "../test/fake-gh/scenario";
import { fakeDelay } from "../test/sleep";
import { testSpanContext } from "../test/trace-run";
import {
	CrbExitError,
	CrbStartTimeout,
	clientRequest,
	expect,
	NeedsCliError,
	OWNER_REPO,
	PR_NUMBER,
	reviewPage,
	runCli,
	startServe,
	stopChild,
	test,
	watchConsoleErrors,
} from "./fixtures";
import { crbEnv } from "./pr-setup";

/**
 * The spans of trace `traceId` under `dir`. readRequests keeps every line
 * (a flush of a process's buffer) that mentions the trace, and a shared
 * crb serve's flush holds other traces' spans too, e.g. a request with no
 * traceparent, in the server's own trace under its `crb serve` span (the
 * Review Buddy's hidden-tab join poll, which a page fires as it unloads).
 */
const traceSpans = (dir: string, traceId: string) =>
	spansOf(readRequests(dir, traceId)).filter((s) => s.traceId === traceId);

// The harness itself: console errors fail a test unless declared.

test("a declared console error passes", async ({
	page,
	expectConsoleError,
}) => {
	expectConsoleError(/expected boom/);
	await page.evaluate(() => console.error("expected boom"));
});

test("an undeclared console error is reported", async ({ context }) => {
	// A second page: the auto fixture watches only `page`, so this test sees
	// what the watcher reports without failing (no test.fail(), whose expected
	// failure prints a ✘ on every run).
	const other = await context.newPage();
	const watch = watchConsoleErrors(other);
	watch.expect(/expected boom/);
	await other.evaluate(() => {
		console.error("expected boom");
		console.error("surprise");
		setTimeout(() => {
			throw new Error("uncaught");
		});
	});
	await expect.poll(() => watch.unexpected()).toEqual(["surprise", "uncaught"]);
});

test("a console error declared for a window is expected only inside it", async ({
	context,
}) => {
	const other = await context.newPage();
	const watch = watchConsoleErrors(other);
	await other.evaluate(() => console.error("boom before"));
	await expect.poll(() => watch.unexpected()).toEqual(["boom before"]);
	const end = watch.expect(/boom/);
	await other.evaluate(() => console.error("boom during"));
	await expect.poll(() => watch.unexpected()).toEqual(["boom before"]);
	end();
	await other.evaluate(() => console.error("boom after"));
	await expect
		.poll(() => watch.unexpected())
		.toEqual(["boom before", "boom after"]);
});

// Test traces (docs/test-profiling.md): what a test starts lands under its
// span, whose ids the reporter derives the same way. The reporter's own
// spans (the test, its setup phases) come after the test: see
// scripts/test-profile/test-profile.test.ts.
test.describe("the client", () => {
	// The client process traces under the test too; its own server, to stop.
	test.use({ crbClient: "cli", crbServer: "own" });

	test("a test's crb, fake gh and fixture gits trace under its span", async ({
		pr,
		startCrb,
	}, info) => {
		const dir = process.env.CRB_TRACE_DIR;
		const run = process.env.CRB_TRACE_RUN;
		test.skip(!dir || !run, "test traces are off (CRB_TEST_TRACES=0)");
		const ctx = testSpanContext(
			run as string,
			info.testId,
			info.retry,
			info.repeatEachIndex,
		);
		await pr();
		const crb = await startCrb();
		// Its file is written as it exits; the worker's on flush.
		await crb.stop();
		tracer().flush();

		const spans = traceSpans(dir as string, ctx.traceId);
		const byId = new Map(spans.map((s) => [s.spanId, s]));
		const under = (s: Span, ancestor: string): boolean => {
			for (let p = s.parent; p; p = byId.get(p)?.parent ?? null) {
				if (p === ancestor) return true;
			}
			return false;
		};
		const serve = spans.find(
			(s) => s.service === "crb" && s.name === "crb serve",
		);
		expect(serve?.parent).toBe(ctx.spanId);
		expect(
			spans.find((s) => s.service === "crb-client" && s.name === "crb <pr>")
				?.parent,
		).toBe(ctx.spanId);
		const gits = spans.filter(
			(s) => s.service === "crb" && s.name.startsWith("git "),
		);
		expect(gits.length).toBeGreaterThan(0);
		for (const git of gits) expect(under(git, serve?.spanId ?? "")).toBe(true);
		const fakes = spans.filter((s) => s.service === "fake-gh");
		expect(fakes.length).toBeGreaterThan(0);
		for (const fake of fakes) {
			expect(byId.get(fake.parent ?? "")?.name).toMatch(/^gh /);
			expect(under(fake, serve?.spanId ?? "")).toBe(true);
		}
		const fixtureGits = spans.filter(
			(s) => s.service === "playwright-worker" && s.attrs["crb.fixture"],
		);
		expect(fixtureGits.map((s) => s.name)).toContain("git init");
		for (const git of fixtureGits) expect(git.parent).toBe(ctx.spanId);
	});
});

// startCrb opens over HTTP unless a test asks for the CLI (e2e/crb-open.ts):
// it must open what `crb <pr>` would, and fail as it would. The CLI beside
// it (runCli(workdir, …)) finds the test's own server.
const ownTest = test.extend({ crbServer: "own" as const });

ownTest(
	"startCrb over HTTP opens the review crb <pr> opens, flags and all",
	async ({ pr, request, startCrb, workdir }) => {
		// Dated before the cutoff (as in comment-edits.spec.ts).
		const p = await pr({
			baseDate: "2026-01-01T00:00:00Z",
			files: [
				{
					message: "PR change",
					files: { "new.txt": "new\n" },
					date: "2026-01-02T00:00:00Z",
				},
			],
		});
		const head = p.repo.shas.at(-1) ?? "";
		p.editScenario((sc) => {
			const graphql = sc.prs[p.number]?.graphql;
			if (!graphql) throw new Error("no graphql");
			graphql.commits = [
				{ commit: { oid: head, committedDate: "2026-01-02T00:00:00Z" } },
			];
			sc.commits = { [head]: { contexts: null } };
		});
		const pr7 = `${OWNER_REPO}#${PR_NUMBER}`;
		// What reached the server: the session's cutoff and pinned head, and
		// whether it has an agent (none as of a cutoff or as --viewer someone
		// else; the viewer is in neither the review's id nor the session's info).
		const plain = { asOf: null, pinnedHead: null, agent: 200 };
		const cases = [
			{ arg: pr7, args: [], seen: plain },
			{
				arg: pr7,
				args: ["--viewer", "someone-else"],
				body: { pr: pr7, viewer: "someone-else" },
				seen: { ...plain, agent: 404 },
			},
			{
				arg: pr7,
				args: [
					"--as-of",
					"2026-01-05T00:00:00+00:00",
					"--viewer",
					"someone-else",
				],
				// The client sends the cutoff normalized.
				body: { pr: pr7, asOf: "2026-01-05T00:00:00Z", viewer: "someone-else" },
				seen: { asOf: "2026-01-05T00:00:00Z", pinnedHead: null, agent: 404 },
			},
			{
				arg: pr7,
				args: ["--head", head.slice(0, 7)],
				body: { pr: pr7, head: head.slice(0, 7) },
				seen: { asOf: null, pinnedHead: head, agent: 200 },
			},
			// A URL goes to the server as given, as the client sends it.
			{
				arg: `https://github.com/${OWNER_REPO}/pull/${PR_NUMBER}`,
				args: [],
				seen: plain,
			},
		];
		const urls: string[] = [];
		for (const c of cases) {
			if (c.body) expect(clientRequest(c.arg, c.args)).toEqual(c.body);
			const http = await startCrb(c.arg, c.args);
			const api = `${new URL(http.url).origin}/api/r/${new URL(http.url).pathname.split("/").at(-1)}`;
			const session = await (await request.get(`${api}/session`)).json();
			const agent = (await request.get(`${api}/agent`)).status();
			expect({
				asOf: session.asOf,
				pinnedHead: session.pinnedHead,
				agent,
			}).toEqual(c.seen);
			// The CLI against the same server (it finds it through server.json).
			const cli = await runCli(workdir, [c.arg, ...c.args]);
			expect(cli.code).toBe(0);
			expect(cli.stdout).toBe(`${http.url}\n`);
			urls.push(http.url);
		}
		// The cutoff and the head make reviews of their own; the viewer and the
		// URL form are #7's.
		const [first, viewer, asOf, pinned, url] = urls;
		expect(new Set([first, asOf, pinned]).size).toBe(3);
		expect(viewer).toBe(first);
		expect(url).toBe(first);
	},
);

ownTest(
	"a failed open over HTTP carries the server's error, in the client's words",
	async ({ pr, startCrb, workdir }) => {
		await pr();
		const error = await startCrb(`${OWNER_REPO}#99`).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(CrbExitError);
		const exit = error as CrbExitError;
		expect(exit.code).toBe(1);
		const cli = await runCli(workdir, [`${OWNER_REPO}#99`]);
		expect(cli.code).toBe(1);
		expect(cli.output).toMatch(/^crb: .*not found/);
		// The server's log of this open, then what the client would print.
		expect(exit.output.endsWith(cli.output)).toBe(true);
	},
);

test("startCrb over HTTP refuses what only the CLI does, naming crbClient", async ({
	pr,
	startCrb,
}) => {
	await pr();
	for (const [arg, args] of [
		[`${PR_NUMBER}`, []],
		[`${OWNER_REPO}#0`, []],
		[undefined, ["--open"]],
		[undefined, ["--head", "tip"]],
		[undefined, ["--head", "reviewed", "--as-of", "2026-01-01T00:00Z"]],
	] as const) {
		const error = await startCrb(arg, [...args]).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeedsCliError);
		expect((error as Error).message).toContain('crbClient: "cli"');
	}
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("a crb serve that prints no URL in time is killed, not left running", async ({
	workdir,
}) => {
	// A stand-in that stays up and never prints: the start timer fires,
	// however fast a real crb would have started.
	const cli = join(workdir, "silent-crb.cjs");
	writeFileSync(cli, "setInterval(() => {}, 1000);\n");
	const error = await startServe(workdir, [], crbEnv(workdir), cli, 1).catch(
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(CrbStartTimeout);
	const pid = (error as CrbStartTimeout).pid as number;
	try {
		await expect.poll(() => alive(pid)).toBe(false);
	} finally {
		if (alive(pid)) process.kill(pid, "SIGKILL");
	}
});

test("a crb serve that printed its URL while the test process was frozen past the start deadline counts as started", async ({
	workdir,
}) => {
	// A stand-in for crb: prints the line, then (once it is in the pipe)
	// leaves a mark, and stays up like a server.
	const mark = join(workdir, "printed");
	const cli = join(workdir, "fake-crb.cjs");
	writeFileSync(
		cli,
		`process.stdout.write("carbonless listening on http://127.0.0.1:1/\\n", () => {
	require("node:fs").writeFileSync(${JSON.stringify(mark)}, "");
});
setInterval(() => {}, 1000);
`,
	);
	const started = Date.now();
	const served = startServe(workdir, [], crbEnv(workdir), cli, 200).catch(
		(e: unknown) => e,
	);
	// Frozen (as a swapped-out process is): no timer, no read, until the
	// line is in the pipe and the deadline long past.
	while (!existsSync(mark) || Date.now() < started + 1000) {
		if (Date.now() > started + 20_000) throw new Error("no mark in 20 s");
	}
	const result = await served;
	expect(result).not.toBeInstanceOf(Error);
	const { child, url } = result as Awaited<ReturnType<typeof startServe>>;
	child.kill("SIGKILL");
	expect(url).toBe("http://127.0.0.1:1/");
});

/** Files under `dir`, 0 when it doesn't exist. */
const filesIn = (dir: string) => {
	try {
		return readdirSync(dir, { recursive: true }).length;
	} catch {
		return 0;
	}
};

test("crb's compile cache: the run's shared one (global-setup.ts), else its own under XDG_CACHE_HOME", async ({
	workdir,
}) => {
	const shared = process.env.NODE_COMPILE_CACHE;
	expect(shared).toBeTruthy();
	const own = (dir: string) =>
		join(dir, "cache", "carbonless", "compile-cache");
	const start = async (dir: string, env: NodeJS.ProcessEnv) => {
		mkdirSync(dir);
		const served = await startServe(dir, [], env);
		return served;
	};
	// The harness's crb: the shared cache, none of its own.
	const a = join(workdir, "a");
	const first = await start(a, crbEnv(a));
	await stopChild(first.child);
	expect(filesIn(own(a))).toBe(0);
	expect(filesIn(shared as string)).toBeGreaterThan(0);
	// Without the variable (as it ships): crb's own default path fills.
	const b = join(workdir, "b");
	const env = crbEnv(b);
	delete env.NODE_COMPILE_CACHE;
	const second = await start(b, env);
	try {
		await expect.poll(() => filesIn(own(b))).toBeGreaterThan(0);
	} finally {
		await stopChild(second.child);
	}
});

// The worker's shared crb serve (e2e/shared-server.ts): a later test's
// requests trace under that test, and its leak checks fire. Desktop only:
// they test the harness, not a layout.
test.describe("the shared crb serve", () => {
	test.use({ crbServer: "shared" });
	test.skip(({ isMobile }) => isMobile, "harness checks: desktop only");

	test.describe("traces", () => {
		test.describe.configure({ mode: "serial" });
		let firstPid: number | undefined;

		test("a first test starts the shared server", async ({
			pr,
			startCrb,
			sharedCrb,
		}) => {
			await pr();
			await startCrb();
			firstPid = sharedCrb.served?.child.pid;
			expect(firstPid).toBeDefined();
		});

		test("a second test's crb requests, gits and fake gh trace under its own span", async ({
			page,
			pr,
			startCrb,
			sharedCrb,
		}, info) => {
			const dir = process.env.CRB_TRACE_DIR;
			const run = process.env.CRB_TRACE_RUN;
			test.skip(!dir || !run, "test traces are off (CRB_TEST_TRACES=0)");
			const ctx = testSpanContext(
				run as string,
				info.testId,
				info.retry,
				info.repeatEachIndex,
			);
			await pr();
			const crb = await startCrb();
			// The first test's server, not one this test started.
			expect(sharedCrb.served?.child.pid).toBe(firstPid);
			await page.goto(crb.url);
			await expect(page.getByRole("heading", { level: 1 })).toHaveText(
				"Add widget cache",
			);
			// Every request and read of this test ends (a reset closes the
			// sessions and waits for their gh and git), and the server writes
			// its spans: none is left open to break a chain.
			await page.goto("about:blank");
			expect((await sharedCrb.reset()).leftovers).toEqual([]);
			tracer().flush();

			const spans = traceSpans(dir as string, ctx.traceId);
			const byId = new Map(spans.map((s) => [s.spanId, s]));
			const under = (s: Span, ancestor: string): boolean => {
				for (let p = s.parent; p; p = byId.get(p)?.parent ?? null) {
					if (p === ancestor) return true;
				}
				return false;
			};
			// The server's own span is in the worker's trace, not this test's.
			expect(
				spans.filter((s) => s.service === "crb" && s.name === "crb serve"),
			).toEqual([]);
			const open = spans.find(
				(s) => s.service === "crb" && s.name === "POST /api/reviews",
			);
			expect(open?.parent).toBe(ctx.spanId);
			// The page's requests (context.setExtraHTTPHeaders).
			const pageReads = spans.filter(
				(s) => s.service === "crb" && /^GET \/api\/r\//.test(s.name),
			);
			expect(pageReads.length).toBeGreaterThan(0);
			for (const read of pageReads) expect(read.parent).toBe(ctx.spanId);
			const gits = spans.filter(
				(s) => s.service === "crb" && s.name.startsWith("git "),
			);
			expect(gits.length).toBeGreaterThan(0);
			for (const git of gits) expect(under(git, ctx.spanId)).toBe(true);
			// A gh killed by the reset writes no fake span, its crb span all
			// the same: every fake span has its gh's.
			const fakes = spans.filter((s) => s.service === "fake-gh");
			expect(fakes.length).toBeGreaterThan(0);
			for (const fake of fakes) {
				expect(byId.get(fake.parent ?? "")?.name).toMatch(/^gh /);
				expect(under(fake, ctx.spanId)).toBe(true);
			}
		});
	});

	// Canaries: each leaks on purpose, and the checks after it must say so
	// (expectCrbLeak; one not found fails the test). The server goes with
	// the leak, so the next test starts a clean one.
	test("canary: an open GitHub holds outlives the reset, and fails its test", async ({
		pr,
		startCrb,
		expectCrbLeak,
	}) => {
		const p = await pr({ scenario: { hold: ["prView"] } });
		expectCrbLeak(/the reset left these running: open .*\(pending\)/);
		expectCrbLeak(/the fake gh still runs \d+ call/);
		// Never answers: the held open ends with the server, after the checks.
		void startCrb().catch(() => {});
		await expect.poll(() => p.ghLog()).toContain("pr view");
	});

	test("canary: a test that writes config fails", async ({
		pr,
		startCrb,
		request,
		expectCrbLeak,
	}) => {
		await pr();
		const crb = await startCrb();
		expectCrbLeak(/config dir changed/);
		const res = await request.put(
			`${new URL(crb.url).origin}/api/config/agent`,
			{ data: { command: "true" } },
		);
		expect(res.status()).toBe(200);
	});

	// No expectCrbLeak: an undeclared leak fails its test (the throw in
	// startCrb's teardown), which is what every other test relies on.
	test("canary: an undeclared leak fails its test", async ({
		pr,
		startCrb,
		request,
	}) => {
		await pr();
		const crb = await startCrb();
		const res = await request.put(
			`${new URL(crb.url).origin}/api/config/agent`,
			{ data: { command: "true" } },
		);
		expect(res.status()).toBe(200);
		// Only now, with the leak in place: a failure before this is a real one.
		test.fail(
			true,
			"wrote config on the shared server: its teardown must fail it",
		);
	});

	// CAR-562: a test that ends on a click whose save is still on its way
	// (on a stalled runner, past the reset's own 5 s) isn't a leak. Its
	// last reply is held by the fake gh until well after the body ends:
	// without the teardown's wait for the page's writes, the reset finds
	// it running and fails the test.
	test("a test whose last save lands after its body ends passes", async ({
		page,
		pr,
		startCrb,
	}) => {
		const p = await pr({
			files: [{ message: "PR change", files: { "new.txt": "new\n" } }],
		});
		const head = p.repo.shas.at(-1) ?? "";
		p.editScenario((s) => {
			const graph = s.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: "new.txt", line: 1, subjectType: "LINE" }, [
					threadComment({
						login: "rev1",
						text: "Why new?",
						commit: head,
						diffHunk: "@@ -0,0 +1 @@\n+new",
					}),
				]),
			];
			s.hold = ["reply"];
		});
		const crb = await startCrb();
		await page.goto(reviewPage(crb.url, "details"));
		const card = page
			.getByRole("region", { name: "Human reviews" })
			.getByTestId("thread")
			.filter({ hasText: "new.txt" });
		await card.getByTestId("thread-more").click();
		const box = card.getByRole("textbox", { name: "Reply" });
		await box.fill("Late save");
		await box.press("Control+Enter");
		await expect(card.getByTestId("thread-comment-sending")).toBeVisible();
		// GitHub answers late: past the reset's own settle window (5 s,
		// from the body's end at the earliest), within the teardown's wait
		// for the page's writes (WRITES_SETTLE_MS, 10 s).
		void fakeDelay(6_000)
			.then(() => release(p.scenarioPath, "reply"))
			.catch(() => {});
	});

	// CAR-622: a page's request sent just before it went blank can be read
	// by the server only after the reset, its client gone. It used to reopen
	// the review: "sessions open after the reset", or a stray gh call.
	test("requests whose client has gone, read after the test's end, aren't a leak", async ({
		pr,
		startCrb,
	}) => {
		await pr();
		const { url } = await startCrb();
		const at = new URL(url);
		// From here through the teardown, every few ms, until the server or
		// 3 s are gone: some are read after the reset, whenever that is.
		const until = Date.now() + 3_000;
		const leave = () => {
			const socket = connect(Number(at.port), at.hostname);
			socket.on("error", () => {});
			socket.write(
				`GET /api${at.pathname}/merge${at.search} HTTP/1.1\r\nHost: ${at.host}\r\n\r\n`,
				() => socket.destroy(),
			);
			if (Date.now() < until) setTimeout(leave, 5).unref();
		};
		leave();
	});

	test("canary: a client still asking for the review after the test's end fails its test", async ({
		pr,
		startCrb,
		sharedCrb,
		expectCrbLeak,
	}) => {
		await pr();
		const { url } = await startCrb();
		const at = new URL(url);
		expectCrbLeak(
			/a request after the test's end, .*: GET \/api\/r\/\w+\/merge$/,
		);
		// Asked after the reset, before the harness looks: a loop here could
		// be between two requests just then.
		const state = sharedCrb.state;
		sharedCrb.state = async () => {
			sharedCrb.state = state;
			const res = await fetch(
				`${at.origin}/api${at.pathname}/merge${at.search}`,
			);
			// Answered only once the door has judged it.
			expect(res.status).toBe(503);
			return await sharedCrb.state();
		};
	});

	test.describe("a server that dies", () => {
		test.describe.configure({ mode: "serial" });
		let deadPid: number | undefined;

		test("canary: a shared server that dies mid-test fails that test", async ({
			pr,
			startCrb,
			sharedCrb,
			expectCrbLeak,
		}) => {
			await pr();
			await startCrb();
			const child = sharedCrb.served?.child;
			deadPid = child?.pid;
			expect(deadPid).toBeDefined();
			expectCrbLeak(/the shared crb serve died; its output:/);
			const exited = new Promise((r) => child?.once("exit", r));
			child?.kill("SIGKILL");
			await exited;
		});

		test("the next test opens on a new shared server", async ({
			page,
			pr,
			startCrb,
			sharedCrb,
		}) => {
			// Undefined when this test runs alone (CI's rerun of a failure): the
			// canary before it checks it is set.
			await pr();
			const crb = await startCrb();
			expect(sharedCrb.served?.child.pid).toBeDefined();
			expect(sharedCrb.served?.child.pid).not.toBe(deadPid);
			await page.goto(crb.url);
			await expect(page.getByRole("heading", { level: 1 })).toHaveText(
				"Add widget cache",
			);
		});
	});

	test("canary: an open on a shared server found dead fails with its output, on a new server", async ({
		pr,
		startCrb,
		sharedCrb,
	}) => {
		await pr();
		await startCrb();
		const child = sharedCrb.served?.child;
		const exited = new Promise((r) => child?.once("exit", r));
		child?.kill("SIGKILL");
		await exited;
		await expect(startCrb()).rejects.toThrow(
			/the worker's shared crb serve had died \(a new one runs now\); its output:\n[\s\S]*carbonless listening on/,
		);
		// The new one serves the next open, and this test's checks pass on it.
		expect(sharedCrb.served?.child.pid).not.toBe(child?.pid);
		await startCrb();
	});

	test.describe("a late gh call", () => {
		test.describe.configure({ mode: "serial" });
		let earlier = "";

		test("a test's repo", async ({ pr, startCrb, ownerRepo }) => {
			await pr();
			await startCrb();
			earlier = ownerRepo;
		});

		test("canary: a gh call for a finished test's repo is a stray, and fails the test it lands in", async ({
			pr,
			startCrb,
			sharedCrb,
			ownerRepo,
			expectCrbLeak,
		}) => {
			expect(earlier).not.toBe("");
			expect(ownerRepo).not.toBe(earlier);
			await pr();
			await startCrb();
			expectCrbLeak(
				new RegExp(
					`stray call for ${earlier} \\(test '.*a test's repo', finished\\)`,
				),
			);
			const late = spawnSync(
				"gh",
				["pr", "view", "101", "-R", earlier, "--json", "number"],
				{ env: sharedCrb.ghEnv(), encoding: "utf8" },
			);
			expect(late.status).toBe(1);
			expect(late.stderr).toContain(`stray call for ${earlier}`);
		});
	});
});
