import { timingSafeEqual } from "node:crypto";
import type {
	FastifyInstance,
	FastifyPluginAsync,
	FastifyReply,
	FastifyRequest,
} from "fastify";
import { IMAGE_MAX_BYTES } from "../shared/imageTypes.js";
import { clearSnapshotCaches } from "./diff/snapshot.js";
import { ghRunning } from "./gh.js";
import { gitChildren } from "./git.js";
import type { HomeService } from "./home/homeService.js";
import { presetTestHooks } from "./preset/fetch.js";
import type { SessionRegistry } from "./registry.js";
import { placingHooks } from "./session.js";
import { tracer } from "./trace.js";
import type { AutoAnalysis } from "./triage/auto.js";

/*
 * Test-only routes (CAR-106: one `crb serve` shared by a Playwright worker's
 * tests). They exist only when `crb serve` starts with $CRB_TEST_HOOKS set to
 * a 32-hex token, which nothing but the test harness sets: a normal server
 * has no such routes (404). Each request must carry the token in the
 * `x-crb-test-hook` header (else 403), and passes the server's host and
 * access-key checks like any other.
 *
 * POST /api/_test/reset: puts the server's memory back as a fresh process
 *   has it: every session closed (no gh or git of theirs runs after; an
 *   open under way closes what it lands with), the registry's request map
 *   forgotten, Home's caches and the snapshot caches dropped. Waits, all of
 *   it within one bounded wait, until no open, close, gh call, gh process
 *   or git process is left, and answers `{ closed, ghInFlight, ghChildren,
 *   gitChildren, leftovers }` (leftovers: what still ran at the deadline).
 *   Writes the trace spans buffered so far.
 *   With `{ close: true }` (a test's end) the door closes first (TestDoor):
 *   until POST /api/_test/open, no other request is served.
 * POST /api/_test/open: opens the door for the next test. Answers `{ late }`,
 *   as the state does.
 * GET /api/_test/state: open sessions, Home's cached repos, RSS, what gh
 *   and git run now, and the requests that knocked on the closed door since
 *   the last look with a client still waiting (`late`). Writes the trace
 *   spans buffered so far too.
 * POST /api/_test/limits `{ imageMaxBytes: n | null }`: lowers the blob
 *   route's size cap (so a test needs no 50 MB fixture); null, or a reset,
 *   puts the default back. Answers the limits now in force.
 * POST /api/_test/turn-age `{ ms: n }`: ages Home's data by n ms
 *   (HomeService.ageForTests), so a test needs no wait for the extension's
 *   turn refresh. 404 when crb runs without Home.
 * POST /api/_test/placing `{ fail: "message" | null }`: every placement
 *   job fails with that GitError (CAR-271: a real failure on the server,
 *   not a faked answer); null, or a reset, lets them run.
 * POST /api/_test/home-age `{ repo: "owner/name", ms, numbers? }`: Home's
 *   facts of that repo as if read `ms` earlier (only PRs `numbers`, if
 *   given), its next ask due (CAR-415's old rows). Answers `{ aged }`.
 * POST /api/_test/auto-poll: one poll of the automatic analysis (CAR-604),
 *   whose own timer doesn't run under the harness; answers once it is over.
 */

export const TEST_HOOKS_ENV = "CRB_TEST_HOOKS";
export const TEST_HOOK_HEADER = "x-crb-test-hook";
const TOKEN = /^[0-9a-f]{32}$/;

/** Lets every held preset load go on. */
function releasePresetHold(): void {
	presetTestHooks.release?.();
	presetTestHooks.hold = null;
	presetTestHooks.release = null;
}

/** The preset hooks as in a fresh process. */
function resetPresetHooks(): void {
	presetTestHooks.repos = [];
	releasePresetHold();
}

/** How long a reset waits for gh and git to end before answering with what's left. */
const RESET_SETTLE_MS = 5000;

/** The token in `value` ($CRB_TEST_HOOKS), or null when it isn't one. */
export function testHookToken(value: string | undefined): string | null {
	return value && TOKEN.test(value) ? value : null;
}

export interface ResetAnswer {
	/** Sessions it closed. */
	closed: number;
	/** gh calls still running (gh.ts), when it answered. */
	ghInFlight: number;
	/** gh processes not yet exited. */
	ghChildren: number;
	/** git processes not yet exited. */
	gitChildren: number;
	/** What was still running when the wait ran out: `gh …`, `git …`. */
	leftovers: string[];
}

/** Limits a test may lower (POST /api/_test/limits); one object per server. */
export interface ServerLimits {
	/** The blob route refuses a larger blob (413). */
	imageMaxBytes: number;
}

export const defaultLimits = (): ServerLimits => ({
	imageMaxBytes: IMAGE_MAX_BYTES,
});

/**
 * How long a refused request's client has to be seen gone. One whose page
 * went away has hung up already: only the server's read of it is late.
 */
const HANG_UP_MS = 2000;
/** How long opening the door waits for refused requests to be judged. */
const OPEN_SETTLE_MS = 5000;

/**
 * Shut between two tests of a shared server (CAR-622). A page's request sent
 * just before it went blank can be read after the reset; served, it would
 * reopen the review it names (a bookmark after a restart does) with no test
 * running. So a closed door serves nothing but the test hooks. A refused
 * request whose client has hung up is such a leftover, and harmless; one
 * whose client still waits for the answer is a real leak (a page or a loop
 * the test left running), kept for the harness to report (takeLate).
 *
 * The limit: hung up means within HANG_UP_MS (2 s) of the request. A client
 * the test left running that gives up sooner (a fetch with a 1 s timeout)
 * looks like a page that went away: refused, but never reported.
 */
export class TestDoor {
	#closed = false;
	#late: string[] = [];
	/** Refused requests not yet known to be either, to their verdicts. */
	readonly #judging = new Map<FastifyRequest, Promise<void>>();
	readonly #hangUpMs: number;
	readonly #openSettleMs: number;

	constructor(options: { hangUpMs?: number; openSettleMs?: number } = {}) {
		this.#hangUpMs = options.hangUpMs ?? HANG_UP_MS;
		this.#openSettleMs = options.openSettleMs ?? OPEN_SETTLE_MS;
	}

	/** Guards every route of `app` registered after this. */
	guard(app: FastifyInstance): void {
		app.addHook("preHandler", async (request, reply) => {
			if (!this.#closed || request.url.startsWith("/api/_test/")) return;
			const judged = this.#judge(request, reply);
			this.#judging.set(request, judged);
			await judged;
			this.#judging.delete(request);
			// Hijacked, not sent: with its client gone, a sent reply counts as
			// over before the app's async onSend hook is done with it, and
			// Fastify would go on to the route's own preHandler (the reopen).
			reply.hijack();
			if (!reply.raw.destroyed) {
				reply.raw
					.writeHead(503, { "content-type": "application/json" })
					.end(JSON.stringify({ error: "No test is running" }));
			}
		});
	}

	close(): void {
		this.#closed = true;
	}

	/**
	 * Opens the door once no refused request is still being judged, those
	 * that come meanwhile too: judged later, one would be the next test's.
	 * Answers the late ones since the last look. Bounded (a client that asks
	 * again and again never lets it settle): what isn't judged by then is
	 * answered as late, by name.
	 */
	async open(): Promise<string[]> {
		let over = false;
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<void>((resolve) => {
			timer = setTimeout(() => {
				over = true;
				resolve();
			}, this.#openSettleMs);
		});
		while (this.#judging.size > 0 && !over) {
			await Promise.race([Promise.all(this.#judging.values()), deadline]);
		}
		clearTimeout(timer);
		// In one turn: nothing is refused between the last look and the opening.
		for (const request of this.#judging.keys()) {
			this.#late.push(`${nameOf(request)} (not yet seen to hang up)`);
		}
		this.#judging.clear();
		this.#closed = false;
		return this.#late.splice(0);
	}

	/**
	 * The late requests since the last look, once every one refused so far
	 * is judged.
	 */
	async takeLate(): Promise<string[]> {
		await Promise.all(this.#judging.values());
		return this.#late.splice(0);
	}

	/** Waits for the client to hang up; one that hasn't in time is late. */
	#judge(request: FastifyRequest, reply: FastifyReply): Promise<void> {
		const gone = () => reply.raw.destroyed || request.raw.socket.destroyed;
		return new Promise((resolve) => {
			if (gone()) return resolve();
			const timer = setTimeout(() => {
				// After a stall the timer is due before the hang-up is read:
				// the loop's next turns read it first.
				setTimeout(() => {
					// Not one open() has already named.
					if (!gone() && this.#judging.has(request)) {
						this.#late.push(nameOf(request));
					}
					resolve();
				}, 100);
			}, this.#hangUpMs);
			reply.raw.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}

/** A request's method and path: no query (the access key is in it). */
const nameOf = (request: FastifyRequest) =>
	`${request.method} ${request.url.split("?")[0]}`;

export interface TestState {
	/** Requests refused since the last look whose client still waited (TestDoor). */
	late: string[];
	sessions: string[];
	homeRepos: string[];
	rss: number;
	gh: string[];
	ghChildren: string[];
	git: string[];
}

/**
 * Waits until no gh call, gh process or git process runs (and none starts
 * within a tick after), at most `timeoutMs`; returns what still runs.
 */
async function settle(deadline: number) {
	const now = () => ({ ...ghRunning(), git: gitChildren() });
	const idle = (r: ReturnType<typeof now>) =>
		r.calls.length + r.children.length + r.git.length === 0;
	for (;;) {
		let r = now();
		if (idle(r)) {
			// A read's next step starts in a later tick: look again after one.
			await new Promise((resolve) => setTimeout(resolve, 0));
			r = now();
			if (idle(r)) return r;
		}
		if (Date.now() >= deadline) return r;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

export async function registerTestHooks(
	app: FastifyInstance,
	options: {
		token: string;
		registry: SessionRegistry;
		door: TestDoor;
		home?: HomeService;
		auto?: Pick<AutoAnalysis, "poll">;
		settleMs?: number;
		/** The server's limits, which /api/_test/limits changes in place. */
		limits?: ServerLimits;
	},
): Promise<void> {
	const limits = options.limits;
	const resetLimits = () => {
		if (limits) Object.assign(limits, defaultLimits());
	};
	const expected = Buffer.from(options.token);
	const allowed = (request: FastifyRequest) => {
		const raw = request.headers[TEST_HOOK_HEADER];
		const given = Buffer.from(typeof raw === "string" ? raw : "");
		return given.length === expected.length && timingSafeEqual(given, expected);
	};
	await app.register((async (scope) => {
		scope.addHook("onRequest", async (request, reply) => {
			if (!allowed(request)) {
				return reply.status(403).send({ error: "Not allowed" });
			}
		});
		scope.post<{ Body: unknown }>("/api/_test/open", async () => {
			return { late: await options.door.open() };
		});
		scope.post<{ Body: unknown }>(
			"/api/_test/reset",
			async (request): Promise<ResetAnswer> => {
				// Before anything closes: a leftover request reopens nothing.
				if ((request.body as { close?: unknown } | null)?.close === true) {
					options.door.close();
				}
				const settleMs = options.settleMs ?? RESET_SETTLE_MS;
				const deadline = Date.now() + settleMs;
				// One deadline for it all: a held open or close is a leftover, never a hang.
				const { closed, pending } = await options.registry.reset(settleMs);
				// Home's reads started before this drop their answers (its generation).
				options.home?.reset();
				// A compaction it began (CAR-13) ends before the clones go; queued
				// ones were dropped by the reset. Within the same deadline.
				if (options.home) {
					let timer: NodeJS.Timeout | undefined;
					await Promise.race([
						options.home.compactionsIdle(),
						new Promise((resolve) => {
							timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
						}),
					]);
					clearTimeout(timer);
				}
				// Per snapshot, not content alone: a fresh process has none.
				clearSnapshotCaches();
				resetLimits();
				placingHooks.fail = null;
				resetPresetHooks();
				const left = await settle(deadline);
				// Again: a read that was past an await when they were cleared
				// (Home's config read, a blob's cat-file) may have written since.
				options.home?.reset();
				clearSnapshotCaches();
				// A shared server lives as long as its worker: the test's spans go
				// to disk now (a test reads them; a killed server loses no more).
				tracer().flush();
				return {
					closed,
					ghInFlight: left.calls.length,
					ghChildren: left.children.length,
					gitChildren: left.git.length,
					leftovers: [
						...pending,
						...left.calls,
						...left.children.map((c) => `${c} (process)`),
						...left.git,
					],
				};
			},
		);
		scope.post<{ Body: unknown }>(
			"/api/_test/turn-age",
			async (request, reply) => {
				const ms = (request.body as { ms?: unknown } | null)?.ms;
				if (!options.home) return reply.status(404).send({ error: "No Home" });
				if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
					return reply.status(400).send({ error: "ms must be a number" });
				}
				options.home.ageForTests(ms);
				return { ok: true };
			},
		);
		scope.post<{ Body: unknown }>(
			"/api/_test/limits",
			async (request, reply) => {
				const body = request.body as { imageMaxBytes?: unknown } | null;
				const max = body?.imageMaxBytes;
				if (!limits) return reply.status(404).send({ error: "No limits" });
				if (max === null) {
					resetLimits();
				} else if (
					typeof max === "number" &&
					Number.isSafeInteger(max) &&
					max >= 0
				) {
					limits.imageMaxBytes = max;
				} else {
					return reply
						.status(400)
						.send({ error: "imageMaxBytes must be a byte count or null" });
				}
				return { ...limits };
			},
		);
		scope.post<{ Body: unknown }>(
			"/api/_test/preset",
			async (request, reply) => {
				const body = (request.body ?? {}) as {
					repos?: unknown;
					hold?: unknown;
				};
				const { repos, hold } = body;
				if (
					(repos !== undefined &&
						(!Array.isArray(repos) ||
							!repos.every((r) => typeof r === "string"))) ||
					(hold !== undefined && typeof hold !== "boolean")
				) {
					return reply
						.status(400)
						.send({ error: "repos must be strings, hold a boolean" });
				}
				if (repos !== undefined) {
					presetTestHooks.repos = repos.map((r: string) => r.toLowerCase());
				}
				if (hold === true && !presetTestHooks.hold) {
					presetTestHooks.hold = new Promise<void>((resolve) => {
						presetTestHooks.release = resolve;
					});
				} else if (hold === false) releasePresetHold();
				return { repos: presetTestHooks.repos, held: !!presetTestHooks.hold };
			},
		);
		scope.post<{ Body: unknown }>(
			"/api/_test/placing",
			async (request, reply) => {
				const fail = (request.body as { fail?: unknown } | null)?.fail;
				if (fail !== null && typeof fail !== "string") {
					return reply
						.status(400)
						.send({ error: "fail must be a message or null" });
				}
				placingHooks.fail = fail;
				return { fail };
			},
		);
		scope.post<{ Body: unknown }>(
			"/api/_test/home-age",
			async (request, reply) => {
				const body = (request.body ?? {}) as {
					repo?: unknown;
					ms?: unknown;
					numbers?: unknown;
				};
				const { repo, ms, numbers } = body;
				if (
					typeof repo !== "string" ||
					typeof ms !== "number" ||
					!Number.isSafeInteger(ms) ||
					ms < 0 ||
					(numbers !== undefined &&
						!(
							Array.isArray(numbers) &&
							numbers.every((n) => Number.isSafeInteger(n))
						))
				) {
					return reply
						.status(400)
						.send({ error: "repo, ms (ms >= 0) and numbers? expected" });
				}
				const aged =
					options.home?.ageForTest(repo, ms, numbers as number[] | undefined) ??
					0;
				return { aged };
			},
		);
		scope.post("/api/_test/auto-poll", async (_request, reply) => {
			if (!options.auto) return reply.status(404).send({ error: "No Home" });
			await options.auto.poll();
			return { ok: true };
		});
		scope.get("/api/_test/state", async (): Promise<TestState> => {
			const late = await options.door.takeLate();
			tracer().flush();
			const gh = ghRunning();
			return {
				late,
				sessions: options.registry.openIds(),
				homeRepos: options.home?.cachedRepos() ?? [],
				rss: process.memoryUsage().rss,
				gh: gh.calls,
				ghChildren: gh.children,
				git: gitChildren(),
			};
		});
	}) satisfies FastifyPluginAsync);
}
