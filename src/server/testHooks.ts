import { timingSafeEqual } from "node:crypto";
import type {
	FastifyInstance,
	FastifyPluginAsync,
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
 * GET /api/_test/state: open sessions, Home's cached repos, RSS, and what
 *   gh and git run now. Writes the trace spans buffered so far too.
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

export interface TestState {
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
		home?: HomeService;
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
		scope.post("/api/_test/reset", async (): Promise<ResetAnswer> => {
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
		});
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
		scope.get("/api/_test/state", async (): Promise<TestState> => {
			tracer().flush();
			const gh = ghRunning();
			return {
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
