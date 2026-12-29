import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	test as base,
	expect,
	type Locator,
	type Page,
	type TestInfo,
} from "@playwright/test";
import { TEST_HOOK_HEADER, TEST_HOOKS_ENV } from "../src/server/testHooks";
import { traceparent, tracer } from "../src/server/trace";
import type { GitFixture } from "../test/git-fixture";
import {
	collectUnits,
	isolationProblems,
	statesOf,
	type UnitReport,
	type UnitState,
	unitProblems,
} from "../test/markable";
import { testSpanContext } from "../test/trace-run";
import { type CrbClient, openOverHttp } from "./crb-open";
import {
	type CrbExit,
	CrbExitError,
	runCli,
	type Served,
	startServe,
	stopChild,
} from "./crb-process";
import { trackWrites, WRITES_SETTLE_MS } from "./open-writes";
import {
	crbEnv,
	createPr,
	OWNER_REPO,
	PR_NUMBER,
	type Pr,
	type PrOptions,
} from "./pr-setup";
import {
	FINISH_BOUND_MS,
	SharedServer,
	type SharedTest,
} from "./shared-server";

export { type CrbClient, clientRequest, NeedsCliError } from "./crb-open";
export {
	CrbExitError,
	CrbStartTimeout,
	runCli,
	type Served,
	startServe,
	stopChild,
} from "./crb-process";
export type { Pr, PrOptions } from "./pr-setup";
export { OWNER_REPO, PR_NUMBER, SharedServer };

/**
 * Which `crb serve` a test's startCrb opens on: "shared", its worker's
 * (e2e/shared-server.ts: a repo and PR number of the test's own, a reset
 * and leak checks after it), or "own", one for the test alone, as a test
 * that stops or restarts crb, passes serve flags, writes config or reads
 * the server's files needs.
 */
export type CrbServer = "shared" | "own";

export interface Crb {
	/** The review's URL, as `crb <pr>` printed it: `http://<host>:<port>/r/<id>`. */
	url: string;
	/** What crb serve logged since this `crb <pr>`, then the client's own output. */
	output(): string;
	/**
	 * SIGTERMs the test's crb serve; rejects unless it exits promptly with
	 * 0. On a shared server it rejects at once: the test needs its own.
	 */
	stop(): Promise<CrbExit | null>;
	/**
	 * Where this crb serve keeps its clone of `ownerRepo` (its
	 * `XDG_CACHE_HOME`; a shared server's, not `workdir`'s): a test that
	 * reads the review's refs reads them there.
	 */
	cloneOf(ownerRepo: string): string;
	/**
	 * The test's own crb serve's POST /api/_test/home-age: Home's facts of
	 * `repo` as if read `ms` earlier (only PRs `numbers`, if given), its
	 * next ask due. Answers how many it aged. Rejects on a shared server.
	 */
	homeAge(repo: string, ms: number, numbers?: number[]): Promise<number>;
	/**
	 * The test's own crb serve's POST /api/_test/turn-age: all of Home's
	 * data `ms` older, so the next turn read starts a refresh (CAR-413).
	 * Rejects on a shared server.
	 */
	turnAge(ms: number): Promise<void>;
}

/**
 * A page of the review at `url` (`crb <pr>`'s): "files", or "" for the
 * overview, with `search` ("?path=...") and the URL's own key kept.
 */
/**
 * Reloads the page as a fresh open of its comparison: without the
 * address's file and line (CAR-449), which a reload would land on (that
 * file opened, scrolled to), so every file starts closed as before.
 * History is as a reload leaves it (the entry replaced in place). Only
 * for a test that means a fresh open; one about what a reload keeps (the
 * tree's folds, say) reloads plainly.
 */
export async function reloadClosed(page: Page): Promise<void> {
	// Stripped and reloaded in one task: no address write of the page's
	// can come in between and put the file back.
	await Promise.all([
		page.waitForEvent("load"),
		page.evaluate(() => {
			const url = new URL(location.href);
			for (const k of ["path", "line", "side", "end", "endSide"]) {
				url.searchParams.delete(k);
			}
			history.replaceState(history.state, "", url);
			location.reload();
		}),
	]);
}

export function reviewPage(url: string, page: string, search = ""): string {
	const u = new URL(url);
	// Of the review's address or of one of its pages (`page.url()` after the
	// landing): either way the page asked for.
	const base = u.pathname.replace(
		/\/(overview|details|files|verdict)?\/?$/,
		"",
	);
	u.pathname = page ? `${base}/${page}` : base;
	const params = new URLSearchParams(search);
	for (const [k, v] of params) u.searchParams.set(k, v);
	return u.href;
}

/**
 * Fakes the page's clock from the real time now (relative dates read
 * right), before its first navigation: Date, timers, requestAnimationFrame
 * and idle callbacks of every page in its context, kept across reloads. Time
 * flows as usual until the test moves it past an app timer (a fade, an
 * undo window, a delayed-save hint, a poll) with `page.clock.fastForward`
 * (each due timer fires once) or `runFor` (every timer in order, those
 * they start too), instead of waiting it out. The app's own timer logic
 * still runs; only time moves. CSS animations and transitions keep real
 * time (check their computed values, not their run), and so do crb and the
 * fake gh: only the page's clock is faked.
 */
export async function installClock(page: Page): Promise<void> {
	await page.clock.install({ time: Date.now() });
}

/**
 * With the page's clock paused (`pauseAt`), moves it `stepMs` at a time
 * until `target` shows, giving the page real time between moves (its
 * fetches answer in real time; what follows them may wait on a timer, as
 * TanStack Query's notifications do). Fails once `maxMs` of page time has
 * passed: a test that must stay short of an app timer (CAR-296's step
 * line) bounds the page time it spends here. Each move first gives the
 * page up to 150 ms of real time (a short expect, not a sleep), so the
 * real time spent is at most `maxMs / stepMs × 150 ms` (15 s at the
 * defaults) before it throws.
 */
export async function advanceUntilVisible(
	page: Page,
	target: Locator,
	{ stepMs = 10, maxMs = 1_000 } = {},
): Promise<void> {
	for (let spent = 0; ; spent += stepMs) {
		const shown = await expect(target.first())
			.toBeVisible({ timeout: 150 })
			.then(
				() => true,
				() => false,
			);
		if (shown) return;
		if (spent >= maxMs) {
			throw new Error(`Not visible after ${maxMs} ms of page time: ${target}`);
		}
		await page.clock.runFor(stepMs);
	}
}

/**
 * Runs a test's setup step (a fixture repo, starting crb) and gives the test
 * back the time it took: on a loaded machine these take seconds, and the
 * test's own timeout is for its own steps. START_TIMEOUT_MS
 * (crb-process.ts) still bounds a start or an open that hangs: a CLI run
 * is killed, an open over HTTP aborted (crb-open.ts), and either fails as
 * CrbExitError with the server's log.
 */
export async function untimed<T>(info: TestInfo, step: () => T | Promise<T>) {
	const started = Date.now();
	try {
		return await step();
	} finally {
		if (info.timeout > 0) info.setTimeout(info.timeout + Date.now() - started);
	}
}

/** The options `crb serve` takes, with whether each takes a value. */
const SERVE_FLAGS: Record<string, boolean> = {
	"--host": true,
	"--port": true,
	"--new-key": false,
};

/** `args` split into crb serve's and the client's. */
function splitArgs(args: string[]): { serve: string[]; client: string[] } {
	const serve: string[] = [];
	const client: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		const takesValue = SERVE_FLAGS[arg];
		if (takesValue === undefined) client.push(arg);
		else serve.push(arg, ...(takesValue ? [args[++i] as string] : []));
	}
	return { serve, client };
}

export const test = base.extend<
	{
		/**
		 * How startCrb opens a review: "http" POSTs /api/reviews itself, as the
		 * client would (e2e/crb-open.ts), sparing the client process; "cli" runs
		 * the built `crb <pr>`, for tests of the client: its output and exit
		 * codes, PR resolution, flag checks, --open, finding or starting a server.
		 */
		crbClient: CrbClient;
		/** Which crb serve startCrb uses (CrbServer); serve flags always get the test's own. */
		crbServer: CrbServer;
		/**
		 * The test's own crb serve traces into `<workdir>/trace` with the
		 * page's spans on (browser-trace.spec.ts); needs crbServer "own".
		 */
		browserTrace: boolean;
		/** The test's PR on the fake GitHub: its own on a shared server, else acme/widget#7. */
		ownerRepo: string;
		prNumber: number;
		/**
		 * Declares a leak the shared server's checks must find after this test
		 * (fixtures.spec.ts's canaries): one not found fails the test.
		 */
		expectCrbLeak: (pattern: RegExp) => void;
		_prAt: { ownerRepo: string; number: number };
		_leaks: RegExp[];
		_trace: undefined;
		workdir: string;
		pr: (opts?: PrOptions) => Promise<Pr>;
		startCrb: (arg?: string, extraArgs?: string[]) => Promise<Crb>;
		/**
		 * Auto fixture: fails the test on browser console errors and uncaught page
		 * errors, except those matching a pattern declared with
		 * `expectConsoleError(/409/)` (Chromium logs "Failed to load resource"
		 * for every non-2xx fetch), seen from the declaration on. It returns
		 * the expectation's end, for an error only a known window may show.
		 */
		expectConsoleError: (pattern: RegExp) => () => void;
	},
	{
		/** The worker's shared crb serve, started by its first shared test. */
		sharedCrb: SharedServer;
	}
>({
	crbClient: ["http", { option: true }],
	browserTrace: [false, { option: true }],
	crbServer: ["shared", { option: true }],

	sharedCrb: [
		// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructuring pattern.
		async ({}, use, info) => {
			const shared = new SharedServer(info.workerIndex);
			await use(shared);
			await shared.close();
		},
		{ scope: "worker" },
	],

	_prAt: async ({ crbServer, sharedCrb }, use) => {
		await use(
			crbServer === "shared"
				? sharedCrb.nextPr()
				: { ownerRepo: OWNER_REPO, number: PR_NUMBER },
		);
	},
	ownerRepo: async ({ _prAt }, use) => use(_prAt.ownerRepo),
	prNumber: async ({ _prAt }, use) => use(_prAt.number),

	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructuring pattern.
	_leaks: async ({}, use) => use([]),
	expectCrbLeak: async ({ _leaks }, use, info) =>
		use((pattern) => {
			// The harness's own canaries only: no test declares a leak away.
			if (basename(info.file) !== "fixtures.spec.ts") {
				throw new Error("expectCrbLeak is for e2e/fixtures.spec.ts's canaries");
			}
			_leaks.push(pattern);
		}),

	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructuring pattern.
	workdir: async ({}, use) => {
		const dir = mkdtempSync(join(tmpdir(), "crb-e2e-"));
		await use(dir);
		rmSync(dir, { recursive: true, force: true });
	},

	_trace: [
		// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructuring pattern.
		async ({}, use, info) => {
			// The test's span (e2e/trace-reporter.ts writes it, with these ids)
			// parents what it runs: fixture gits here, crb and the fake gh below.
			const traced = tracer("playwright-worker");
			const run = process.env.CRB_TRACE_RUN;
			if (!traced.enabled || !run) return use(undefined);
			const context = testSpanContext(
				run,
				info.testId,
				info.retry,
				info.repeatEachIndex,
			);
			traced.setDefaultParent(context);
			process.env.TRACEPARENT = traceparent(context);
			await use(undefined);
			delete process.env.TRACEPARENT;
			traced.setDefaultParent(null);
			traced.flush();
		},
		{ auto: true, box: true },
	],

	pr: async ({ workdir, _prAt }, use, info) => {
		const repos: GitFixture[] = [];
		await use(async (opts = {}) => {
			const pr = await untimed(info, () =>
				base.step("setup: fixture repo", () => createPr(workdir, opts, _prAt), {
					box: true,
				}),
			);
			repos.push(pr.repo);
			return pr;
		});
		for (const repo of repos) repo.cleanup();
	},

	startCrb: async (
		{
			workdir,
			context,
			crbClient,
			crbServer,
			browserTrace,
			sharedCrb,
			ownerRepo,
			prNumber,
			_leaks,
		},
		use,
		info,
	) => {
		if (browserTrace && crbServer !== "own") {
			throw new Error(
				'browserTrace needs its own crb serve: test.use({ crbServer: "own", browserTrace: true })',
			);
		}
		// Page requests nest under the test in its trace, also on a server
		// another test started.
		const parent = process.env.TRACEPARENT;
		if (parent) await context.setExtraHTTPHeaders({ traceparent: parent });
		// The test's own crb serve, started by the first crb <pr> that needs
		// one (and again after a stop), as the CLI's auto-start would; or the
		// worker's shared one.
		const servers: Served[] = [];
		let current: Served | null = null;
		let currentFlags = "";
		const shared: SharedTest = {
			title: info.titlePath.join(" › "),
			scenario: join(workdir, "fake-gh-scenario.json"),
			log: join(workdir, "fake-gh.log"),
			repos: [ownerRepo],
		};
		let usedShared = false;
		// Before the server's first gh call: its calls for this test's repo
		// go to this test's scenario.
		if (crbServer === "shared") sharedCrb.begin(shared);
		// The page's writes to crb, for the wait before the reset (CAR-562).
		const writes = trackWrites(context);
		// The test hooks' token of the test's own crb serves.
		const ownHooks = randomBytes(16).toString("hex");
		const own = async (serve: string[]) => {
			const live =
				current &&
				current.child.exitCode === null &&
				current.child.signalCode === null;
			if (!current || !live) {
				current = await base.step(
					"setup: crb serve",
					() =>
						startServe(workdir, serve, {
							...crbEnv(workdir),
							// Its test hooks (Crb.homeAge, turnAge), on this token only.
							[TEST_HOOKS_ENV]: ownHooks,
							...(browserTrace && {
								CRB_TRACE_DIR: join(workdir, "trace"),
								CRB_TRACE_BROWSER: "1",
							}),
						}),
					{ box: true },
				);
				currentFlags = serve.join(" ");
				servers.push(current);
			} else if (serve.length > 0 && serve.join(" ") !== currentFlags) {
				throw new Error(
					`crb serve already runs with "${currentFlags}", not "${serve.join(" ")}": stop() it first`,
				);
			}
			return current;
		};
		await use((arg = `${ownerRepo}#${prNumber}`, extraArgs = []) =>
			untimed(info, async () => {
				const { serve, client } = splitArgs(extraArgs);
				const onShared = crbServer === "shared" && serve.length === 0;
				let server: Served;
				if (onShared) {
					usedShared = true;
					server = sharedCrb.idle
						? await base.step("setup: crb serve", () => sharedCrb.start(), {
								box: true,
							})
						: await sharedCrb.start();
				} else {
					server = await own(serve);
				}
				const from = server.output().length;
				let run: { code: number | null; stdout: string; output: string };
				try {
					run = await base.step(
						"setup: crb open",
						() =>
							crbClient === "cli"
								? runCli(
										workdir,
										[arg, ...client],
										onShared
											? { ...server.env, TRACEPARENT: process.env.TRACEPARENT }
											: undefined,
									)
								: openOverHttp(server, arg, client),
						{ box: true },
					);
				} catch (error) {
					// A client killed at its timeout may have started one too.
					if (onShared && crbClient === "cli") {
						strangerServer(server, (error as Error).message);
					}
					throw error;
				}
				if (onShared && crbClient === "cli") strangerServer(server, run.output);
				const output = () => `${server.output().slice(from)}${run.output}`;
				const url = run.stdout.trim().split("\n").at(-1) ?? "";
				if (run.code !== 0 || !/^http:\/\//.test(url)) {
					throw new CrbExitError(run.code, output());
				}
				const stop = onShared
					? () =>
							Promise.reject(
								new Error(
									"this test shares its worker's crb serve, which it can't stop: test.use({ crbServer: \"own\" })",
								),
							)
					: () => stopChild(server.child);
				const cloneOf = (ownerRepo: string) => {
					const [owner = "", repo = ""] = ownerRepo.toLowerCase().split("/");
					return join(
						server.env.XDG_CACHE_HOME as string,
						"carbonless",
						"repos",
						owner,
						`${repo}.git`,
					);
				};
				const homeAge = async (
					repo: string,
					ms: number,
					numbers?: number[],
				): Promise<number> => {
					if (onShared) {
						throw new Error(
							'homeAge needs the test\'s own crb serve: test.use({ crbServer: "own" })',
						);
					}
					const res = await fetch(
						`${new URL(server.url).origin}/api/_test/home-age`,
						{
							method: "POST",
							headers: {
								[TEST_HOOK_HEADER]: ownHooks,
								"content-type": "application/json",
							},
							body: JSON.stringify({ repo, ms, numbers }),
						},
					);
					if (!res.ok) throw new Error(`home-age answered ${res.status}`);
					return ((await res.json()) as { aged: number }).aged;
				};
				const turnAge = async (ms: number): Promise<void> => {
					if (onShared) {
						throw new Error(
							'turnAge needs the test\'s own crb serve: test.use({ crbServer: "own" })',
						);
					}
					const res = await fetch(
						`${new URL(server.url).origin}/api/_test/turn-age`,
						{
							method: "POST",
							headers: {
								[TEST_HOOK_HEADER]: ownHooks,
								"content-type": "application/json",
							},
							body: JSON.stringify({ ms }),
						},
					);
					if (!res.ok) throw new Error(`turn-age answered ${res.status}`);
				};
				return { url, output, stop, cloneOf, homeAge, turnAge };
			}),
		);
		// A test may end on a click whose save is still on its way: wait,
		// bounded, for the page's writes to land before the reset, so a
		// stalled runner's late save doesn't read as a leak (CAR-562). An
		// idle page goes on at once; the canaries (expectCrbLeak) skip it.
		let openWrites: string[] = [];
		if (usedShared && _leaks.length === 0 && writes.list().length > 0) {
			if (info.timeout > 0) info.setTimeout(info.timeout + WRITES_SETTLE_MS);
			const settled = await base.step(
				"teardown: settle writes",
				() => writes.settled(WRITES_SETTLE_MS),
				{ box: true },
			);
			if (!settled) openWrites = writes.list();
		}
		// Pages would keep polling the stopped server and log connection errors
		// (on a shared one, reopen the review after the reset): every page of
		// every context goes blank, or closes (a beforeunload prompt keeps it).
		const pages = (context.browser()?.contexts() ?? [context]).flatMap((c) =>
			c.pages(),
		);
		await Promise.all(
			pages.map(async (p) => {
				// Bounded: a beforeunload prompt, dismissed, cancels the navigation.
				await p.goto("about:blank", { timeout: 5_000 }).catch(() => {});
				if (p.url() !== "about:blank") await p.close().catch(() => {});
			}),
		);
		let problems: string[] = [];
		try {
			if (usedShared) {
				// Teardown runs on a slot of the test's timeout of its own; it
				// grows by the reset's bound first, so a hung reset still
				// reports the leak, not "Tearing down … exceeded the timeout".
				if (info.timeout > 0) info.setTimeout(info.timeout + FINISH_BOUND_MS);
				problems = await base.step(
					"teardown: crb reset",
					() => sharedCrb.finish(shared, _leaks),
					{ box: true },
				);
			} else if (crbServer === "shared") {
				sharedCrb.end(shared);
			}
		} finally {
			await base.step(
				"teardown: crb stop",
				() => Promise.all(servers.map((s) => stopChild(s.child))),
				{ box: true },
			);
		}
		if (_leaks.length > 0 && !usedShared) {
			problems.push(
				"expectCrbLeak in a test that never opened on the shared crb serve",
			);
		}
		if (problems.length > 0 && openWrites.length > 0) {
			problems.push(
				`the page's writes still open after ${WRITES_SETTLE_MS / 1000} s, at the reset: ${openWrites.join(", ")}`,
			);
		}
		if (problems.length > 0) {
			throw new Error(
				`the shared crb serve: this test leaked (e2e/shared-server.ts)\n- ${problems.join("\n- ")}`,
			);
		}
	},

	expectConsoleError: [
		async ({ page }, use) => {
			// The fake gh's avatars (test/fake-gh/scenario.ts) are on a host
			// that doesn't resolve: every page gets a plain disc for them (a
			// test's own route wins). Routing turns off the browser's HTTP
			// cache (Playwright), so every test's page loads without it: a
			// test of browser caching needs a page of its own, unrouted.
			await page.route("https://avatars.example/**", (route) =>
				route.fulfill({ contentType: "image/svg+xml", body: AVATAR_SVG }),
			);
			const watch = watchConsoleErrors(page);
			await use(watch.expect);
			expect(watch.unexpected(), "unexpected browser console errors").toEqual(
				[],
			);
		},
		{ auto: true },
	],
});

/** A plain disc: what every fake avatar shows. */
const AVATAR_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle cx="1" cy="1" r="1" fill="#5f6a8a"/></svg>';

/**
 * After a CLI client on the shared server: the server.json it read must be
 * that server's. A client that found none (the server died meanwhile)
 * starts one of its own, detached: it is killed, and the test fails.
 */
function strangerServer(server: Served, clientOutput: string): void {
	const file = join(
		server.env.XDG_STATE_HOME as string,
		"carbonless",
		"server.json",
	);
	let pid: number | undefined;
	try {
		pid = (JSON.parse(readFileSync(file, "utf8")) as { pid?: number }).pid;
	} catch {
		return;
	}
	if (pid === undefined || pid === server.child.pid) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
	throw new Error(
		`crb <pr> started a crb serve of its own (pid ${pid}, killed) instead of the shared one (pid ${server.child.pid}); the client said:\n${clientOutput}`,
	);
}

export interface ConsoleErrorWatch {
	/**
	 * Declares errors matching `pattern`, seen from now on, as expected.
	 * Returns its end: errors seen after it are unexpected again (an error
	 * only a known window may show, e.g. while crb restarts).
	 */
	expect: (pattern: RegExp) => () => void;
	/** Console and uncaught page errors seen so far, minus the expected ones. */
	unexpected: () => string[];
}

/** Collects `page`'s console errors and uncaught errors (see expectConsoleError). */
export function watchConsoleErrors(page: Page): ConsoleErrorWatch {
	const errors: string[] = [];
	// Each covers the errors seen in [from, to).
	const expected: { pattern: RegExp; from: number; to: number }[] = [];
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	page.on("pageerror", (error) => errors.push(error.message));
	return {
		expect: (pattern) => {
			const entry = { pattern, from: errors.length, to: Infinity };
			expected.push(entry);
			return () => {
				entry.to = Math.min(entry.to, errors.length);
			};
		},
		unexpected: () =>
			errors.filter(
				(text, i) =>
					!expected.some(
						(e) => i >= e.from && i < e.to && e.pattern.test(text),
					),
			),
	};
}

/**
 * Opens a file's section unless it is open, and waits until it is open.
 * The page opens files itself too (a landing on load or reload, a move-on
 * after a mark finishes a file), possibly just after the section drew
 * collapsed: an "Expand file" seen a moment ago can be "Collapse file" by
 * the time a click comes, and a click on a button that went away waits out
 * the test (CAR-567). So a click is bounded, and only one that didn't go
 * through (its button gone) is followed by another look. At most one click
 * goes through: the file then opens, or the test fails (a lost click, a
 * file that closes itself), never hidden by a second click.
 * `wait.timeout`: how long the section may take to draw and open (default
 * 10 s).
 */
export async function expandFile(
	section: Locator,
	wait: { timeout?: number } = {},
): Promise<void> {
	const toggle = section
		.getByRole("button", { name: /^(Expand|Collapse) file$/ })
		.first();
	await expect(toggle).toBeVisible(wait);
	let clicked = false;
	await expect(async () => {
		if (clicked) return;
		const open = await toggle.getAttribute("aria-expanded", { timeout: 1_000 });
		if (open === "true") return;
		// Times out when the page opened the file itself: look again.
		await section
			.getByRole("button", { name: "Expand file", exact: true })
			.click({ timeout: 1_000 });
		clicked = true;
	}).toPass({ timeout: wait.timeout ?? 10_000 });
	await expect(toggle).toHaveAttribute("aria-expanded", "true", wait);
}

/**
 * Loading never looks empty (design principle 8), on a page: while the
 * answer is held (the fake gh's `hold`), `loading` is visible and none of
 * `empty` (nor `result`) is; once `release()` lets it go (`release(path,
 * op)`), `result` shows and `loading` is gone. `release` may assert more
 * while still held before it lets the answer go.
 */
export async function expectLoadingThen(opts: {
	loading: Locator;
	empty?: Locator[];
	release: () => void | Promise<void>;
	result: Locator;
	/** For the result, after the release (a slow machine). */
	timeout?: number;
}): Promise<void> {
	await expect(opts.loading).toBeVisible();
	for (const empty of opts.empty ?? []) await expect(empty).toHaveCount(0);
	await expect(opts.result).toHaveCount(0);
	await opts.release();
	await expect(opts.result.first()).toBeVisible({
		timeout: opts.timeout ?? 15_000,
	});
	await expect(opts.loading).toHaveCount(0);
}

/**
 * The "every visible cluster is individually markable" invariant on a live
 * page (docs/product-rules.md; the units as test/markable.ts reads them):
 * every unit in `scope` (a file's section) has its own enabled reviewed
 * checkbox and cross-off; ticking, unticking, crossing off and undoing each
 * one changes that unit alone; the states left are there again after a
 * reload (`reopen` opens the file again). `cycle: "tick"` only ticks and
 * unticks each unit (fewer writes, for the repeat runs of a file).
 * `readOnly`: an earlier patch set: every control is locked and the
 * read-only chip shows.
 */
export async function expectEveryUnitMarkable(
	scope: Locator,
	opts: {
		readOnly?: boolean;
		cycle?: "full" | "tick";
		reopen?: () => Promise<void>;
	} = {},
): Promise<void> {
	const page = scope.page();
	const units = await scope.evaluate(collectUnits);
	expect(units.length, "the file shows no unit").toBeGreaterThan(0);
	expect(unitProblems(units, opts)).toEqual([]);
	await expectDisabledSayWhy(scope);
	if (opts.readOnly) {
		await expect(page.getByTestId("read-only-note")).toBeVisible();
		return;
	}
	const states = async () => statesOf(await scope.evaluate(collectUnits));
	const use = async (i: number, control: "box" | "cross", want: UnitState) => {
		const now = await scope.evaluate(collectUnits);
		const before = statesOf(now);
		const unit = now[i];
		if (!unit) throw new Error(`no unit ${i}`);
		await clickPlaced(
			unitBody(scope, unit)
				.locator(
					control === "box"
						? 'input[type="checkbox"]'
						: 'button[aria-label="Cross off cluster"]',
				)
				.first(),
		);
		// A mark that finished the file closes it (the page moves on), in
		// the since view only once its saves are stored: wait for them
		// (files-ui's marksStored), then open it again to read its units.
		// Its rows are new: collectUnits finds them again (states()).
		await expect(scope.page().getByTestId("sync-notices")).toHaveCount(0);
		await expandFile(scope);
		await expect(scope.locator('input[type="checkbox"]').first()).toBeVisible();
		await expect
			.poll(async () =>
				isolationProblems(i, before, await states(), want).join("\n"),
			)
			.toBe("");
		// In its new state too, every control is there, live or saying why.
		expect(unitProblems(await scope.evaluate(collectUnits))).toEqual([]);
		await expectDisabledSayWhy(scope, i);
	};
	for (const u of units) {
		const now = (await states())[u.index];
		if (now === "reviewed") {
			await use(u.index, "box", "unreviewed");
			await use(u.index, "box", "reviewed");
		} else if (now === "mixed") {
			// Partly reviewed: the box marks the whole unit, then unmarks it.
			await use(u.index, "box", "reviewed");
			await use(u.index, "box", "unreviewed");
		} else if (now === "partly-crossed") {
			// Partly crossed off: the box crosses off the rest, then undoes it.
			await use(u.index, "box", "crossed-off");
			await use(u.index, "box", "unreviewed");
		} else if (now === "crossed-off") {
			await use(u.index, "box", "unreviewed");
			await use(u.index, "cross", "crossed-off");
		} else {
			await use(u.index, "box", "reviewed");
			await use(u.index, "box", "unreviewed");
			if (opts.cycle !== "tick") {
				await use(u.index, "cross", "crossed-off");
				await use(u.index, "box", "unreviewed");
			}
		}
	}
	if (!opts.reopen) return;
	// Every other unit ticked, then a reload: each keeps its own state.
	for (const u of units) {
		if (u.index % 2 === 0 && (await states())[u.index] === "unreviewed") {
			await use(u.index, "box", "reviewed");
		}
	}
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	const left = await states();
	await reloadClosed(page);
	await opts.reopen();
	await expect.poll(states).toEqual(left);
}

/**
 * Clicks a cluster's checkbox or cross-off once it rests where the page
 * places it. The controls float (stickyControls.ts), placed a frame after
 * each scroll: right after the click's own scroll they still sit where the
 * old scroll put them, and they move under the pointer between the press
 * and the release (the release lands on the row, so no click reaches the
 * control; CAR-205). Scrolled into view first, their box must hold still
 * across three frames before the click, so the click scrolls no more:
 * three, as a placement that a ResizeObserver or the layout effect's kick
 * starts queues its rAF behind our second frame. It relies on real
 * animation frames, so it isn't meant for a page with a paused clock
 * (`installClock` + `pauseAt`).
 */
async function clickPlaced(control: Locator): Promise<void> {
	await placedBox(control);
	await control.click();
}

type Box = { x: number; y: number; width: number; height: number };

/**
 * `control`'s box once it rests where a press reaches it: scrolled into
 * view, the same across three animation frames (see clickPlaced), and the
 * point a press will land on (`pressAt`, the box's center by default) hits
 * the control or a child of it. Two reads with no frame between them agree
 * even while a scroll still moves the control, and a fling that outlasts
 * the scroll into view can come to rest with the control off screen
 * (CAR-238): the hit test catches both, and each try scrolls it into view
 * again. Real animation frames: not for a page with a paused clock.
 */
export async function placedBox(
	control: Locator,
	pressAt: (box: Box) => { x: number; y: number } = (b) => ({
		x: b.x + b.width / 2,
		y: b.y + b.height / 2,
	}),
): Promise<Box> {
	const page = control.page();
	const placed: { box: Box | null } = { box: null };
	await expect(async () => {
		await control.scrollIntoViewIfNeeded();
		const before = await control.boundingBox();
		// A hidden control has no box: null === null would pass.
		expect(before).not.toBeNull();
		await page.evaluate(
			() =>
				new Promise<void>((done) =>
					requestAnimationFrame(() =>
						requestAnimationFrame(() => requestAnimationFrame(() => done())),
					),
				),
		);
		placed.box = await control.boundingBox();
		expect(placed.box).toEqual(before);
		if (!placed.box) return;
		const at = pressAt(placed.box);
		expect(
			await control.evaluate((el, { x, y }) => {
				const hit = document.elementFromPoint(x, y);
				return hit !== null && el.contains(hit);
			}, at),
		).toBe(true);
	}).toPass({ timeout: 10_000 });
	if (!placed.box) throw new Error("no box");
	return placed.box;
}

/**
 * A unit's `<tbody>` as a locator, by its place among `scope`'s tbodies
 * (collectUnits only reads the page: there is no attribute to select it
 * by, since a write per poll wakes every MutationObserver). A locator,
 * not a handle: it finds the tbody again when React remounts it.
 */
const unitBody = (scope: Locator, unit: UnitReport): Locator =>
	scope.locator("tbody").nth(unit.body);

/**
 * Every disabled cluster control in `scope` (or in its unit `only`) gives
 * its reason: an accessible description, else a tooltip on hover (its
 * wrapper takes the hover: a disabled control gets none).
 */
async function expectDisabledSayWhy(scope: Locator, only?: number) {
	const units = (await scope.evaluate(collectUnits)).filter(
		(u) => only === undefined || u.index === only,
	);
	for (const unit of units) {
		const disabled = unitBody(scope, unit).locator(
			'input[type="checkbox"]:disabled, button[aria-label="Cross off cluster"]:disabled',
		);
		for (const control of await disabled.all()) {
			const described = await control.evaluate((el) =>
				(el.getAttribute("aria-describedby") ?? "")
					.split(/\s+/)
					.some((id) => id && document.getElementById(id)?.textContent?.trim()),
			);
			if (described) continue;
			await control.locator("xpath=..").hover();
			await expect(
				scope.page().locator('[role="tooltip"]:not([hidden])'),
				"a disabled control with no reason",
			).toHaveText(/\S/);
			await scope.page().mouse.move(0, 0);
		}
	}
}

export { expect };

/**
 * A dialog title (or heading) with the filigree (CAR-390): its label
 * between two hidden flourishes, the name the label alone and on one line,
 * and, when `close` is given, the right flourish short of it.
 */
export async function expectFiligree(
	heading: Locator,
	name: string,
	close?: Locator,
): Promise<void> {
	await expect(heading).toHaveAccessibleName(name);
	const flourishes = heading.getByTestId("flourish");
	await expect(flourishes).toHaveCount(2);
	for (const f of await flourishes.all()) {
		await expect(f).toBeVisible();
		await expect(f).toHaveAttribute("aria-hidden", "true");
	}
	const label = heading.getByText(name, { exact: true });
	expect(await label.evaluate((el) => el.getClientRects().length)).toBe(1);
	const [l, t, r] = await Promise.all(
		[flourishes.first(), label, flourishes.last()].map((x) => x.boundingBox()),
	);
	if (!l || !t || !r) throw new Error("the filigree isn't laid out");
	expect(l.x + l.width).toBeLessThanOrEqual(t.x + 0.5);
	expect(t.x + t.width).toBeLessThanOrEqual(r.x + 0.5);
	if (close) {
		const c = await close.boundingBox();
		if (!c) throw new Error("no close button");
		expect(r.x + r.width).toBeLessThanOrEqual(c.x + 0.5);
		// The close button keeps its whole tap target.
		expect(c.height).toBeGreaterThanOrEqual(40);
	}
}
