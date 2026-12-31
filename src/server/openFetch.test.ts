import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	prView,
	release,
	reviewThread,
	threadComment,
} from "../../test/fake-gh/scenario";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
	testGitEnv,
} from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { countSpawns } from "../../test/spawn-count";
import type { RereviewAnswer } from "../shared/types";
import { Activity, runIn } from "./activity";
import { closeCatFiles } from "./catFile";
import {
	clonePath,
	ensureClone,
	ensureCommit,
	FetchStallError,
	fetchPr,
	forgetFetchHistory,
	localPr,
	noteReview,
	pendingPrAsks,
	prefetchPr,
	queuedPrAsks,
	runningPrFetches,
	withRepoLock,
} from "./clone";
import { clearSnapshotCaches } from "./diff/snapshot";
import { fetchAuthEnv, forgetFetchToken, resetFetchAuth } from "./fetchAuth";
import { ghRunning, type PrMeta } from "./gh";
import { gitChildren } from "./git";
import { Session } from "./session";
import { createTracer, type Tracer } from "./trace";

/*
 * CAR-416: opening a review fetches beside GitHub's lookup, sends only the
 * project's branches as haves, doesn't start gh per fetch, and opens of
 * one repo's PRs at once share fetches rather than queue for one each.
 */

// Every git call, and a gate a fetch waits at.
const calls = vi.hoisted(() => ({
	log: [] as {
		args: string[];
		env?: Record<string, string>;
		signal?: AbortSignal;
	}[],
	gate: null as Promise<void> | null,
	gated: null as (() => void) | null,
	/** The gate holds a fetch once its git has run (its answer), not before. */
	after: false,
	/** Fetches fail like this (without running) while it is set. */
	failFetch: null as
		| ((env?: Record<string, string>, args?: string[]) => string | null)
		| null,
	/** Fetches it picks stall (no progress for the window), without running. */
	stallFetch: null as ((args: string[]) => boolean) | null,
}));
vi.mock("./git", async (original) => {
	const real = await original<typeof import("./git")>();
	const wrap =
		<F extends (repo: string, args: string[], ...rest: never[]) => unknown>(
			f: F,
		) =>
		async (repo: string, args: string[], ...rest: never[]) => {
			const opts = rest[0] as
				| { env?: Record<string, string>; signal?: AbortSignal }
				| undefined;
			calls.log.push({
				args,
				...(opts?.env ? { env: opts.env } : {}),
				...(opts?.signal ? { signal: opts.signal } : {}),
			});
			if (args.includes("fetch") && calls.gate && !calls.after) {
				calls.gated?.();
				await calls.gate;
			}
			if (args.includes("fetch") && calls.gate && calls.after) {
				const gate = calls.gate;
				const ran = await f(repo, args, ...rest);
				calls.gated?.();
				await gate;
				return ran;
			}
			const failure = args.includes("fetch")
				? calls.failFetch?.(opts?.env, args)
				: null;
			if (failure) {
				return { code: 128, stdout: Buffer.alloc(0), stderr: failure };
			}
			if (args.includes("fetch") && calls.stallFetch?.(args)) {
				return {
					code: 1,
					stdout: Buffer.alloc(0),
					stderr: "",
					stalled: true as const,
				};
			}
			return f(repo, args, ...rest);
		};
	return {
		...real,
		runGit: wrap(real.runGit),
		runGitFull: wrap(real.runGitFull),
	};
});

// Real git (and the fake gh's processes): see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

const fetches = () => calls.log.filter((c) => c.args.includes("fetch"));

/** Holds every fetch until the returned release; `waiting` once one waits. */
const holdFetches = () => {
	let open = () => {};
	let reached = () => {};
	const waiting = new Promise<void>((r) => {
		reached = r;
	});
	calls.gate = new Promise<void>((r) => {
		open = r;
	});
	calls.gated = reached;
	return {
		waiting,
		/** Lets the fetches held so far go; later ones wait at the next hold. */
		open: () => open(),
		release: () => {
			calls.gate = null;
			open();
		},
	};
};

const meta = (
	number: number,
	headOid: string,
	baseBranch = "main",
): PrMeta => ({
	owner: "acme",
	repo: "widget",
	number,
	url: `https://github.com/acme/widget/pull/${number}`,
	title: `PR ${number}`,
	baseBranch,
	headBranch: `pr-${number}`,
	headRepo: "acme/widget",
	headOid,
	state: "OPEN",
});

beforeEach(() => {
	calls.log.length = 0;
	calls.gate = null;
	calls.gated = null;
	calls.after = false;
	calls.failFetch = null;
	calls.stallFetch = null;
	resetFetchAuth();
});

describe("fetches of a clone", () => {
	let origin: GitFixture;
	let clone: string;
	let base: string;

	/** A new commit on PR `n`'s head in origin (refs/pull/<n>/head). */
	const pushPr = (n: number, text = `pr ${n} ${Math.random()}`) => {
		const oid = git(
			origin.path,
			"commit-tree",
			`${base}^{tree}`,
			"-p",
			git(origin.path, "rev-parse", "main"),
			"-m",
			text,
		);
		git(origin.path, "update-ref", `refs/pull/${n}/head`, oid);
		return oid;
	};

	beforeEach(() => {
		origin = createGitFixture([{ message: "c0", files: { "a.txt": "a\n" } }]);
		base = origin.shas[0] ?? "";
		// The cache's clone of acme/widget, as ensureClone would find it.
		clone = clonePath("acme", "widget");
		rmSync(clone, { recursive: true, force: true });
		git(tmpdir(), "clone", "--quiet", "--bare", origin.path, clone);
	});
	afterEach(async () => {
		calls.gate = null;
		await closeCatFiles();
		rmSync(clone, { recursive: true, force: true });
		origin.cleanup();
	});

	it("negotiation sends no more haves with 4x the review refs in the clone (principle 3)", async () => {
		/** `n` crb refs, each a commit GitHub doesn't have. */
		const seed = (from: number, n: number) => {
			// Newer than the project's commits, as review data written today
			// is: git sends its newest tips as haves first.
			const at = Math.floor(Date.now() / 1000) + 3600;
			let s = "";
			for (let i = from; i < from + n; i++) {
				s += `commit refs/crb/test/${i}\ncommitter c <c@c> ${at + i} +0000\ndata 6\nrev ${String(i).padStart(2, "0")}\n\n`;
			}
			execFileSync("git", ["fast-import", "--quiet"], {
				cwd: clone,
				input: s,
				env: testGitEnv(),
			});
		};
		const trace = mkdtempSync(join(tmpdir(), "crb-haves-"));
		/** The haves of one fetchPr of a new head of PR 1. */
		const haves = async (name: string) => {
			const head = pushPr(1);
			const file = join(trace, name);
			const before = process.env.GIT_TRACE_PACKET;
			process.env.GIT_TRACE_PACKET = file;
			try {
				await fetchPr(clone, meta(1, head));
			} finally {
				if (before === undefined) delete process.env.GIT_TRACE_PACKET;
				else process.env.GIT_TRACE_PACKET = before;
			}
			return readFileSync(file, "utf8")
				.split("\n")
				.filter((l) => /> have [0-9a-f]{40}/.test(l)).length;
		};
		try {
			// Fetched once already: both fetches below negotiate with its
			// last head too.
			await fetchPr(clone, meta(1, pushPr(1)));
			seed(0, 25);
			const few = await haves("few");
			seed(25, 75);
			const many = await haves("many");
			expect(few).toBeGreaterThan(0);
			expect(many).toBe(few);
		} finally {
			rmSync(trace, { recursive: true, force: true });
		}
	});

	it("4 PRs fetched while a fetch runs: the next fetch starts at once, beside it (CAR-546)", async () => {
		const heads = [1, 2, 3, 4].map((n) => pushPr(n));
		const held = holdFetches();
		const first = fetchPr(clone, meta(1, heads[0] ?? ""));
		await held.waiting;
		const rest = [2, 3, 4].map((n) =>
			fetchPr(clone, meta(n, heads[n - 1] ?? "")),
		);
		// Their fetch's git starts while the first's is still held: no
		// wait for it to end (before CAR-546, they queued behind it).
		await expect.poll(() => fetches().length).toBe(2);
		expect(runningPrFetches(clone)).toBe(2);
		held.release();
		const all = await Promise.all([first, ...rest]);
		expect(all.map((f) => f.head)).toEqual(heads);
		expect(fetches()).toHaveLength(2);
		// The second fetches the three PRs' heads together; their base comes
		// with the first (two gits never update one ref).
		const second = fetches()[1]?.args ?? [];
		for (const n of [2, 3, 4]) expect(second).toContain(`refs/pull/${n}/head`);
		expect(second).not.toContain("+refs/heads/main:refs/remotes/origin/main");
	});

	it("PRs asked together, or before the fetch's git starts: one fetch for all (CAR-546)", async () => {
		const heads = [1, 2, 3].map((n) => pushPr(n));
		// The repo lock held elsewhere: the fetch waits for it, its git not
		// started, so later asks still go in it.
		let letGo = () => {};
		const holding = new Promise<void>((r) => {
			letGo = r;
		});
		let entered = () => {};
		const inside = new Promise<void>((r) => {
			entered = r;
		});
		const lock = withRepoLock(clone, async () => {
			entered();
			await holding;
		});
		await inside;
		const together = [1, 2].map((n) =>
			fetchPr(clone, meta(n, heads[n - 1] ?? "")),
		);
		await expect.poll(() => runningPrFetches(clone)).toBe(1);
		const later = fetchPr(clone, meta(3, heads[2] ?? ""));
		await expect.poll(() => queuedPrAsks(clone)).toBe(3);
		letGo();
		await lock;
		const all = await Promise.all([...together, later]);
		expect(all.map((f) => f.head)).toEqual(heads);
		expect(fetches()).toHaveLength(1);
		for (const n of [1, 2, 3]) {
			expect(fetches()[0]?.args).toContain(`refs/pull/${n}/head`);
		}
	});

	it("an ask for a running fetch's refs joins it; one whose head that fetch missed fetches again (CAR-546)", async () => {
		const head = pushPr(1);
		const held = holdFetches();
		const first = fetchPr(clone, meta(1, head));
		await held.waiting;
		const same = fetchPr(clone, meta(1, head));
		// It joins: no second git while the first runs.
		await expect.poll(() => pendingPrAsks(clone)).toBe(2);
		expect(runningPrFetches(clone)).toBe(1);
		expect(fetches()).toHaveLength(1);
		held.release();
		await expect(Promise.all([first, same])).resolves.toMatchObject([
			{ head },
			{ head },
		]);
		expect(fetches()).toHaveLength(1);

		// A push after the running fetch started: the joined ask lacks the
		// new head, and fetches it with a fetch of its own.
		calls.log.length = 0;
		// Held once its git has fetched: what it brought is fixed.
		calls.after = true;
		const h2 = holdFetches();
		const again = fetchPr(clone, meta(1, head));
		await h2.waiting;
		const moved = pushPr(1, "pushed while a fetch ran");
		const late = fetchPr(clone, meta(1, moved));
		await expect.poll(() => pendingPrAsks(clone)).toBe(2);
		expect(fetches()).toHaveLength(1);
		h2.release();
		await again;
		await expect(late).resolves.toMatchObject({ head: moved });
		expect(fetches()).toHaveLength(2);
	});

	it("an ask whose base a running fetch brings waits for that fetch too (CAR-546)", async () => {
		const heads = [1, 2].map((n) => pushPr(n));
		const h0 = holdFetches();
		const first = fetchPr(clone, meta(1, heads[0] ?? ""));
		await h0.waiting;
		// Later fetches run ungated; the first stays held.
		calls.gate = null;
		let answered = false;
		const second = fetchPr(clone, meta(2, heads[1] ?? "")).then((r) => {
			answered = true;
			return r;
		});
		// Its own fetch (PR 2's head only) ends; the first still runs.
		await expect.poll(() => fetches().length).toBe(2);
		await expect.poll(() => runningPrFetches(clone)).toBe(1);
		expect(fetches()[1]?.args).not.toContain(
			"+refs/heads/main:refs/remotes/origin/main",
		);
		expect(answered).toBe(false);
		h0.open();
		await expect(Promise.all([first, second])).resolves.toMatchObject([
			{ head: heads[0] },
			{ head: heads[1] },
		]);
	});

	it("an ask whose base a failed fetch was to bring fetches the base itself, never answering on a stale one (CAR-546)", async () => {
		// The clone knows main as it was; then main moves on GitHub.
		await fetchPr(clone, meta(1, pushPr(1)));
		const moved = git(
			origin.path,
			"commit-tree",
			`${base}^{tree}`,
			"-p",
			git(origin.path, "rev-parse", "main"),
			"-m",
			"main moved on",
		);
		git(origin.path, "update-ref", "refs/heads/main", moved);
		const [head9, head2] = [pushPr(9), pushPr(2)];
		calls.log.length = 0;
		const h0 = holdFetches();
		const failing = fetchPr(clone, meta(9, head9)).then(
			() => null,
			(error: Error) => error,
		);
		await h0.waiting;
		// Later fetches run ungated; the first stays held.
		calls.gate = null;
		const second = fetchPr(clone, meta(2, head2));
		// PR 2's own fetch (its head only: main comes with the first) ends.
		await expect.poll(() => fetches().length).toBe(2);
		await expect.poll(() => runningPrFetches(clone)).toBe(1);
		// The first fails once let go: main never came with it.
		calls.failFetch = (_env, args) =>
			args?.includes("refs/pull/9/head") ? "fatal: refused by test" : null;
		// PR 2's own fetch of main, held: the clone's batcher has it (the
		// first's ended with it, the last running, and went idle).
		const h1 = holdFetches();
		h0.open();
		expect((await failing)?.message).toMatch(/refused by test/);
		await h1.waiting;
		expect(pendingPrAsks(clone)).toBe(1);
		expect(runningPrFetches(clone)).toBe(1);
		h1.release();
		await expect(second).resolves.toMatchObject({ head: head2 });
		// PR 2 fetched main itself: the new tip, not the one from before.
		expect(fetches()).toHaveLength(3);
		expect(fetches()[2]?.args).toContain(
			"+refs/heads/main:refs/remotes/origin/main",
		);
		expect(git(clone, "rev-parse", "refs/remotes/origin/main")).toBe(moved);
	});

	it("an ask whose base a stalled fetch was to bring fails as that one did: one retry for the shared fetch, no second wait (CAR-546, CAR-447)", async () => {
		const [head9, head2] = [pushPr(9), pushPr(2)];
		const h0 = holdFetches();
		const stalled = fetchPr(clone, meta(9, head9)).then(
			() => null,
			(error: Error) => error,
		);
		await h0.waiting;
		calls.gate = null;
		const second = fetchPr(clone, meta(2, head2)).then(
			() => null,
			(error: Error) => error,
		);
		await expect.poll(() => fetches().length).toBe(2);
		await expect.poll(() => runningPrFetches(clone)).toBe(1);
		calls.stallFetch = (args) => args.includes("refs/pull/9/head");
		h0.open();
		expect(await stalled).toBeInstanceOf(FetchStallError);
		expect(await second).toBeInstanceOf(FetchStallError);
		// The stalled fetch ran once more (one retry for all it served), and
		// no fetch of main again for PR 2.
		expect(fetches()).toHaveLength(3);
		expect(
			fetches().filter((f) => f.args.includes("refs/pull/9/head")),
		).toHaveLength(2);
	});

	it("an ask whose base a fetch with all its own asks stopped was to bring fetches the base itself (CAR-546)", async () => {
		const [head9, head8, head2] = [pushPr(9), pushPr(8), pushPr(2)];
		const h0 = holdFetches();
		const stop = new AbortController();
		// Asked together: one fetch, which fails on the missing base "gone".
		const own = [
			fetchPr(clone, meta(9, head9), { signal: stop.signal }),
			fetchPr(clone, meta(8, head8, "gone"), { signal: stop.signal }),
		].map((p) =>
			p.then(
				() => null,
				(error: Error) => error,
			),
		);
		await h0.waiting;
		calls.gate = null;
		const second = fetchPr(clone, meta(2, head2));
		await expect.poll(() => fetches().length).toBe(2);
		await expect.poll(() => runningPrFetches(clone)).toBe(1);
		// Its own asks stop: it runs on for PR 2's base, then fails.
		stop.abort();
		for (const e of await Promise.all(own)) {
			expect(e?.message).toBe("git was stopped");
		}
		expect(fetches()[0]?.signal?.aborted).toBe(false);
		h0.open();
		await expect(second).resolves.toMatchObject({ head: head2 });
		// No per-PR retry for asks gone; PR 2 fetched main itself.
		expect(fetches()).toHaveLength(3);
		expect(fetches()[2]?.args).toContain(
			"+refs/heads/main:refs/remotes/origin/main",
		);
	});

	it("a waiter on the repo lock in this process gets it before the next fetch's hold (CAR-546)", async () => {
		const heads = [1, 2].map((n) => pushPr(n));
		const order: string[] = [];
		const held = holdFetches();
		const first = fetchPr(clone, meta(1, heads[0] ?? ""));
		await held.waiting;
		// A commit fetch, a clone check: waits for the hold's lock.
		const waiting = new Activity();
		const waiter = runIn(waiting, () =>
			withRepoLock(clone, async () => {
				order.push("waiter");
			}),
		);
		// Seen waiting (its step starts right after the hold hears of it).
		await expect.poll(() => waiting.size).toBe(1);
		const second = fetchPr(clone, meta(2, heads[1] ?? "")).then((r) => {
			order.push("second");
			return r;
		});
		// Its fetch doesn't join the hold the waiter waits for.
		await expect.poll(() => pendingPrAsks(clone)).toBe(2);
		expect(fetches()).toHaveLength(1);
		held.release();
		await Promise.all([first, waiter, second]);
		expect(order).toEqual(["waiter", "second"]);
		expect(fetches()).toHaveLength(2);
	});

	it("at most two fetches of a clone run at once; later asks gather in the next (CAR-546)", async () => {
		const heads = [1, 2, 3, 4].map((n) => pushPr(n));
		const held = holdFetches();
		const a = fetchPr(clone, meta(1, heads[0] ?? ""));
		await held.waiting;
		const b = fetchPr(clone, meta(2, heads[1] ?? ""));
		// The second's git started beside the first's.
		await expect.poll(() => fetches().length).toBe(2);
		const rest = [3, 4].map((n) => fetchPr(clone, meta(n, heads[n - 1] ?? "")));
		await expect.poll(() => queuedPrAsks(clone)).toBe(2);
		expect(runningPrFetches(clone)).toBe(2);
		expect(fetches()).toHaveLength(2);
		held.release();
		const all = await Promise.all([a, b, ...rest]);
		expect(all.map((f) => f.head)).toEqual(heads);
		// The two that waited, in one fetch.
		expect(fetches()).toHaveLength(3);
		for (const n of [3, 4]) {
			expect(fetches()[2]?.args).toContain(`refs/pull/${n}/head`);
		}
	});

	it("each waiting open's trace has its wait, linked to the fetch that served it (CAR-546)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-fetch-wait-"));
		const KEY = Symbol.for("carbonless.tracer");
		const g = globalThis as { [KEY]?: Tracer };
		const saved = g[KEY];
		const traced = createTracer({
			dir,
			service: "fetch-wait",
			flushOnExit: false,
			flushAfterMs: 0,
		});
		g[KEY] = traced;
		try {
			const head = pushPr(1);
			const held = holdFetches();
			const a = traced.start("open a", {}, { parent: null });
			const b = traced.start("open b", {}, { parent: null });
			const first = traced.run(a, () => fetchPr(clone, meta(1, head)));
			await held.waiting;
			const joined = traced.run(b, () => fetchPr(clone, meta(1, head)));
			await expect.poll(() => pendingPrAsks(clone)).toBe(2);
			held.release();
			await Promise.all([first, joined]);
			a.end();
			b.end();
			traced.flush();
			const spans = readdirSync(dir).flatMap((f) =>
				readFileSync(join(dir, f), "utf8")
					.trim()
					.split("\n")
					.flatMap(
						(line) =>
							JSON.parse(line).resourceSpans[0].scopeSpans[0].spans as {
								name: string;
								traceId: string;
								spanId: string;
								links?: { traceId: string; spanId: string }[];
							}[],
					),
			);
			const fetch = spans.filter((s) => s.name === "crb: fetch pr");
			expect(fetch).toHaveLength(1);
			// The fetch runs in the trace of the open that started it.
			expect(fetch[0]?.traceId).toBe(a.context?.traceId);
			const waitB = spans.find(
				(s) => s.name === "crb: fetch wait" && s.traceId === b.context?.traceId,
			);
			expect(waitB?.links).toEqual([
				{ traceId: fetch[0]?.traceId, spanId: fetch[0]?.spanId },
			]);
		} finally {
			g[KEY] = saved;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a stalled shared fetch's one retry answers every open in it, and one that joins during the retry (CAR-447)", async () => {
		const heads = [1, 2].map((n) => pushPr(n));
		// The repo lock held elsewhere: PRs 1 and 2 go in one fetch.
		let letGo = () => {};
		const holding = new Promise<void>((r) => {
			letGo = r;
		});
		let entered = () => {};
		const inside = new Promise<void>((r) => {
			entered = r;
		});
		const lock = withRepoLock(clone, async () => {
			entered();
			await holding;
		});
		await inside;
		const together = [1, 2].map((n) =>
			fetchPr(clone, meta(n, heads[n - 1] ?? "")),
		);
		await expect.poll(() => queuedPrAsks(clone)).toBe(2);
		// Its first try stalls; the retry is held at its start.
		let retry: ReturnType<typeof holdFetches> | null = null;
		calls.stallFetch = () => {
			if (retry) return false;
			retry = holdFetches();
			return true;
		};
		letGo();
		await lock;
		await expect.poll(() => retry !== null).toBe(true);
		await (retry as unknown as ReturnType<typeof holdFetches>).waiting;
		// PR 1 asked again while the retry runs: it joins the retry.
		const joined = fetchPr(clone, meta(1, heads[0] ?? ""));
		await expect.poll(() => pendingPrAsks(clone)).toBe(3);
		expect(runningPrFetches(clone)).toBe(1);
		(retry as unknown as ReturnType<typeof holdFetches>).release();
		const all = await Promise.all([...together, joined]);
		expect(all.map((f) => f.head)).toEqual([heads[0], heads[1], heads[0]]);
		// One try and one retry for all three: never a fetch per open.
		expect(fetches()).toHaveLength(2);
		for (const f of fetches()) {
			expect(f.args).toContain("refs/pull/1/head");
			expect(f.args).toContain("refs/pull/2/head");
		}
	});

	it("a failed fetch's message on an open's wait span is scrubbed (errorLine)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-fetch-wait-"));
		const KEY = Symbol.for("carbonless.tracer");
		const g = globalThis as { [KEY]?: Tracer };
		const saved = g[KEY];
		const traced = createTracer({
			dir,
			service: "fetch-wait-error",
			flushOnExit: false,
			flushAfterMs: 0,
		});
		g[KEY] = traced;
		const secret = `ghp_${"Ab1".repeat(12)}`;
		try {
			calls.failFetch = () =>
				`warning: a hint first\nfatal: unable to access 'https://someone:${secret}@github.com/acme/widget.git/?access_token=hunter2hunter2': The requested URL returned error: 403`;
			const open = traced.start("open", {}, { parent: null });
			const failed = await traced
				.run(open, () => fetchPr(clone, meta(1, pushPr(1))))
				.then(
					() => null,
					(error: Error) => error,
				);
			expect(failed?.message).toContain("fatal: unable to access");
			open.end();
			traced.flush();
			const spans = readdirSync(dir).flatMap((f) =>
				readFileSync(join(dir, f), "utf8")
					.trim()
					.split("\n")
					.flatMap(
						(line) =>
							JSON.parse(line).resourceSpans[0].scopeSpans[0].spans as {
								name: string;
								status?: { message?: string };
							}[],
					),
			);
			const wait = spans.find((s) => s.name === "crb: fetch wait");
			const said = wait?.status?.message ?? "";
			// Its fatal line, never the hint before it, nor a credential.
			expect(said).toMatch(/^fatal: unable to access 'https:\/\//);
			for (const leak of [secret, "someone", "hunter2hunter2", "a hint"]) {
				expect(said).not.toContain(leak);
			}
		} finally {
			g[KEY] = saved;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("one PR's missing base branch fails it alone, not the others sharing its fetch", async () => {
		const heads = [1, 2].map((n) => pushPr(n));
		const held = holdFetches();
		const first = fetchPr(clone, meta(9, pushPr(9)));
		await held.waiting;
		const good = fetchPr(clone, meta(1, heads[0] ?? ""));
		const bad = fetchPr(clone, meta(2, heads[1] ?? "", "gone")).then(
			() => null,
			(error: Error) => error,
		);
		// Their shared fetch starts beside the held one.
		await expect.poll(() => fetches().length).toBe(2);
		held.release();
		await first;
		await expect(good).resolves.toMatchObject({ head: heads[0] });
		expect(await bad).toBeInstanceOf(Error);
	});

	it("ensureClone of a checked clone doesn't wait behind a running fetch", async () => {
		await ensureClone("acme", "widget");
		const held = holdFetches();
		const running = fetchPr(clone, meta(1, pushPr(1)));
		await held.waiting;
		// Before CAR-416 this waited on the repo lock until the fetch ended.
		await expect(ensureClone("acme", "widget")).resolves.toBe(clone);
		held.release();
		await running;
	});

	it("a prefetch against the right base stands in for fetchPr's own fetch", async () => {
		const head = pushPr(1);
		const early = await prefetchPr("acme", "widget", 1);
		expect(early).toMatchObject({ path: clone, base: "main" });
		await fetchPr(clone, meta(1, head), {
			prefetched: early ?? undefined,
		});
		expect(fetches()).toHaveLength(1);
	});

	it("a prefetch against another base, or before the head moved: fetchPr fetches again", async () => {
		git(origin.path, "branch", "release", "main");
		const head = pushPr(1);
		const early = await prefetchPr("acme", "widget", 1);
		// The guess's fetch is done first: fetchPr's ask can't join it.
		await early?.done;
		await fetchPr(clone, meta(1, head, "release"), {
			prefetched: early ?? undefined,
		});
		expect(fetches()).toHaveLength(2);
		expect(fetches()[0]?.args).not.toContain(
			"+refs/heads/release:refs/remotes/origin/release",
		);
		expect(fetches()[1]?.args).toContain(
			"+refs/heads/release:refs/remotes/origin/release",
		);

		calls.log.length = 0;
		const stale = await prefetchPr("acme", "widget", 1);
		// The base it guesses now is the one fetched last.
		expect(stale?.base).toBe("release");
		await stale?.done;
		const moved = pushPr(1, "pushed after the prefetch");
		const got = await fetchPr(clone, meta(1, moved, "release"), {
			prefetched: stale ?? undefined,
		});
		expect(got.head).toBe(moved);
		expect(fetches()).toHaveLength(2);
	});

	/** Bytes of the packs in the clone (every fetch keeps one: fetch.unpackLimit=1). */
	const packBytes = () =>
		readdirSync(join(clone, "objects", "pack"))
			.filter((f) => f.endsWith(".pack"))
			.reduce(
				(n, f) => n + statSync(join(clone, "objects", "pack", f)).size,
				0,
			);

	/**
	 * A fork-like PR `pr`: `n` commits of 64 KB random files off main,
	 * only under refs/pull/<pr>/head (no branch of it in the clone).
	 */
	const bigPr = (pr: number, n: number) => {
		git(origin.path, "checkout", "--quiet", "--detach", "main");
		for (let i = 0; i < n; i++) {
			writeFileSync(join(origin.path, `big${pr}-${i}.bin`), randomBytes(65536));
			git(origin.path, "add", "--all");
			git(origin.path, "commit", "--quiet", "-m", `big ${i}`);
		}
		git(origin.path, "update-ref", `refs/pull/${pr}/head`, "HEAD");
		git(origin.path, "checkout", "--quiet", "main");
		return git(origin.path, "rev-parse", `refs/pull/${pr}/head`);
	};

	/** One small commit pushed onto PR `pr`. */
	const smallPush = (pr: number) => {
		git(origin.path, "checkout", "--quiet", "--detach", `refs/pull/${pr}/head`);
		writeFileSync(join(origin.path, `small${pr}.txt`), "small\n");
		git(origin.path, "add", "--all");
		git(origin.path, "commit", "--quiet", "-m", "small");
		git(origin.path, "update-ref", `refs/pull/${pr}/head`, "HEAD");
		git(origin.path, "checkout", "--quiet", "main");
		return git(origin.path, "rev-parse", `refs/pull/${pr}/head`);
	};

	it("a small push to a fork-like PR fetches the push, not the PR again", async () => {
		git(clone, "config", "fetch.unpackLimit", "1");
		const first = bigPr(5, 5);
		await fetchPr(clone, meta(5, first));
		const before = packBytes();
		await fetchPr(clone, meta(5, smallPush(5)));
		// The PR is 320 KB of random bytes; the push a few hundred.
		expect(packBytes() - before).toBeLessThan(32 * 1024);
	});

	it("after a restart, the PR's review's patch set heads negotiate its fetch", async () => {
		git(clone, "config", "fetch.unpackLimit", "1");
		const first = bigPr(6, 5);
		// What an earlier crb fetched and pinned as patch set 1.
		git(clone, "fetch", "--quiet", "origin", "refs/pull/6/head");
		git(
			clone,
			"update-ref",
			"refs/crb/reviews/r6/reviewers/me/patchsets/1",
			first,
		);
		const before = packBytes();
		await fetchPr(clone, meta(6, smallPush(6)), { review: "r6" });
		expect(packBytes() - before).toBeLessThan(32 * 1024);
	});

	it("after a restart, a force-push's dropped commit is fetched against the review's patch sets", async () => {
		git(clone, "config", "fetch.unpackLimit", "1");
		git(origin.path, "config", "uploadpack.allowAnySHA1InWant", "true");
		const first = bigPr(7, 5);
		// An earlier crb fetched it and pinned it as patch set 1 of review r7.
		git(clone, "fetch", "--quiet", "origin", "refs/pull/7/head");
		git(
			clone,
			"update-ref",
			"refs/crb/reviews/r7/reviewers/me/patchsets/1",
			first,
		);
		// A small commit on it that a force-push then dropped: GitHub keeps
		// it, by OID only.
		const dropped = smallPush(7);
		git(origin.path, "update-ref", "refs/keep/7", dropped);
		git(
			origin.path,
			"update-ref",
			"refs/pull/7/head",
			git(origin.path, "rev-parse", "main"),
		);
		// A new process: nothing fetched yet but the open noting its review.
		forgetFetchHistory();
		noteReview(clone, "r7");
		const before = packBytes();
		expect(await ensureCommit(clone, dropped)).toBe(true);
		// The PR is 320 KB of random bytes; the dropped commit a few hundred.
		expect(packBytes() - before).toBeLessThan(32 * 1024);
	});

	it("one open stopping while it shares a running fetch: the others still get it", async () => {
		const heads = [1, 2].map((n) => pushPr(n));
		const h0 = holdFetches();
		const first = fetchPr(clone, meta(9, pushPr(9)));
		await h0.waiting;
		const stop = new AbortController();
		const a = fetchPr(clone, meta(1, heads[0] ?? ""), {
			signal: stop.signal,
		}).then(
			() => null,
			(error: Error) => error,
		);
		const b = fetchPr(clone, meta(2, heads[1] ?? ""));
		// Their shared fetch's git started, beside the first's.
		await expect.poll(() => fetches().length).toBe(2);
		stop.abort();
		expect((await a)?.message).toBe("git was stopped");
		h0.release();
		await first;
		await expect(b).resolves.toMatchObject({ head: heads[1] });
		expect(fetches()).toHaveLength(2);
		expect(fetches()[1]?.signal?.aborted).toBe(false);
	});

	it("every open sharing a fetch stopping stops its git; the next fetch still runs", async () => {
		const heads = [1, 2].map((n) => pushPr(n));
		const h0 = holdFetches();
		const first = fetchPr(clone, meta(9, pushPr(9)));
		await h0.waiting;
		const stop = new AbortController();
		const asked = [1, 2].map((n) =>
			fetchPr(clone, meta(n, heads[n - 1] ?? ""), {
				signal: stop.signal,
			}).then(
				() => null,
				(error: Error) => error,
			),
		);
		await expect.poll(() => fetches().length).toBe(2);
		stop.abort();
		for (const e of await Promise.all(asked)) {
			expect(e?.message).toBe("git was stopped");
		}
		expect(fetches()[1]?.signal?.aborted).toBe(true);
		h0.release();
		await first;
		await expect(
			fetchPr(clone, meta(1, heads[0] ?? "")),
		).resolves.toMatchObject({ head: heads[0] });
	});

	it("a stop during the per-PR retry ends that PR only", async () => {
		const heads = [1, 2].map((n) => pushPr(n));
		const h0 = holdFetches();
		const first = fetchPr(clone, meta(9, pushPr(9)));
		await h0.waiting;
		const stop = new AbortController();
		// PR 1's ask first: its own fetch is the first of the retry. Both
		// asked in one turn: one shared fetch.
		const a = fetchPr(clone, meta(1, heads[0] ?? ""), {
			signal: stop.signal,
		}).then(
			() => null,
			(error: Error) => error,
		);
		const b = fetchPr(clone, meta(2, heads[1] ?? "", "gone")).then(
			() => null,
			(error: Error) => error,
		);
		// The shared fetch (it fails on the missing branch) beside the first…
		await expect.poll(() => fetches().length).toBe(2);
		// …then PR 1's own, held.
		const h2 = holdFetches();
		h0.open();
		await h2.waiting;
		stop.abort();
		expect((await a)?.message).toBe("git was stopped");
		h2.release();
		await first;
		const error = await b;
		expect(error?.message).toMatch(/gone/);
		expect(error?.message).not.toMatch(/^warning/);
		// The shared fetch, then each PR's own.
		expect(fetches()).toHaveLength(4);
		expect(fetches()[2]?.args).toContain("refs/pull/1/head");
	});

	it("no prefetch before the repo is cloned", async () => {
		rmSync(clone, { recursive: true, force: true });
		await expect(prefetchPr("acme", "widget", 1)).resolves.toBeNull();
		expect(fetches()).toHaveLength(0);
	});
});

describe("gh's login for fetches", () => {
	let pr: PrFixture;
	let bare: string;
	beforeEach(() => {
		pr = createPrFixture();
		bare = mkdtempSync(join(tmpdir(), "crb-auth-"));
		git(bare, "init", "--quiet", "--bare");
	});
	afterEach(async () => {
		rmSync(bare, { recursive: true, force: true });
		await pr.cleanup();
	});

	const tokenCalls = () =>
		pr
			.ghLog()
			.split("\n")
			.filter((l) => l.includes("auth token"));

	it("an https origin: the token as a header for its host, read from gh once for many fetches", async () => {
		git(bare, "remote", "add", "origin", "https://github.com/acme/widget.git");
		const envs = [];
		for (let i = 0; i < 3; i++) envs.push(await fetchAuthEnv(bare));
		const basic = Buffer.from("x-access-token:gho_fakeToken0").toString(
			"base64",
		);
		for (const env of envs) {
			expect(env).toEqual({
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
				GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
			});
		}
		expect(tokenCalls()).toHaveLength(1);
		forgetFetchToken(bare);
		await fetchAuthEnv(bare);
		expect(tokenCalls()).toHaveLength(2);
	});

	it.each([
		["ssh", "git@github.com:acme/widget.git"],
		["a local path", "/tmp/elsewhere.git"],
		["credentials in the URL", "https://me:pw@github.com/acme/widget.git"],
	])("%s origin: no header, no gh", async (_name, url) => {
		git(bare, "remote", "add", "origin", url);
		expect(await fetchAuthEnv(bare)).toEqual({});
		expect(tokenCalls()).toHaveLength(0);
	});

	it("past its TTL, a fetch gets the token read last while gh reads the new one for the next", async () => {
		git(bare, "remote", "add", "origin", "https://github.com/acme/widget.git");
		const header = (token: string) =>
			`AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			expect((await fetchAuthEnv(bare)).GIT_CONFIG_VALUE_0).toBe(
				header("gho_fakeToken0"),
			);
			pr.scenario({ authToken: "gho_newToken1" });
			vi.setSystemTime(Date.now() + 11 * 60_000);
			// Before CAR-459 this fetch waited for `gh auth token`.
			expect((await fetchAuthEnv(bare)).GIT_CONFIG_VALUE_0).toBe(
				header("gho_fakeToken0"),
			);
			await expect.poll(() => tokenCalls().length).toBe(2);
			expect((await fetchAuthEnv(bare)).GIT_CONFIG_VALUE_0).toBe(
				header("gho_newToken1"),
			);
			expect(tokenCalls()).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("the token reaches git through its environment only: never argv, never the clone's config", async () => {
		const origin = createGitFixture([
			{ message: "c0", files: { "a.txt": "a\n" } },
		]);
		const clone = clonePath("acme", "widget");
		try {
			git(tmpdir(), "clone", "--quiet", "--bare", origin.path, clone);
			const head = origin.shas[0] ?? "";
			git(origin.path, "update-ref", "refs/pull/1/head", head);
			git(
				clone,
				"remote",
				"set-url",
				"origin",
				"https://github.com/acme/widget.git",
			);
			git(
				clone,
				"config",
				`url.${origin.path}.insteadOf`,
				"https://github.com/acme/widget.git",
			);
			const spawns = countSpawns();
			try {
				await fetchPr(clone, meta(1, head));
				await fetchPr(clone, meta(1, head));
			} finally {
				spawns.stop();
			}
			// Two fetches, gh's token read once, handed over as a header.
			expect(fetches()).toHaveLength(2);
			expect(fetches().every((f) => f.env?.GIT_CONFIG_COUNT === "1")).toBe(
				true,
			);
			expect(tokenCalls()).toHaveLength(1);
			const secrets = [
				"gho_fakeToken0",
				Buffer.from("x-access-token:gho_fakeToken0").toString("base64"),
			];
			const argv = spawns.calls.join("\n");
			const config = readFileSync(join(clone, "config"), "utf8");
			for (const secret of secrets) {
				expect(argv).not.toContain(secret);
				expect(config).not.toContain(secret);
			}
		} finally {
			await closeCatFiles();
			rmSync(clone, { recursive: true, force: true });
			origin.cleanup();
		}
	});

	it("past its TTL, a token gh didn't give isn't served: the fetch waits for the new read", async () => {
		pr.scenario({ authToken: "gho_x\r\nX-Evil: 1" });
		git(bare, "remote", "add", "origin", "https://github.com/acme/widget.git");
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			expect(await fetchAuthEnv(bare)).toEqual({});
			pr.scenario({ authToken: "gho_newToken1" });
			vi.setSystemTime(Date.now() + 11 * 60_000);
			const basic = Buffer.from("x-access-token:gho_newToken1").toString(
				"base64",
			);
			expect((await fetchAuthEnv(bare)).GIT_CONFIG_VALUE_0).toBe(
				`AUTHORIZATION: basic ${basic}`,
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a token that could break the header is never used", async () => {
		pr.scenario({ authToken: "gho_x\r\nX-Evil: 1" });
		git(bare, "remote", "add", "origin", "https://github.com/acme/widget.git");
		expect(await fetchAuthEnv(bare)).toEqual({});
	});

	it("a fetch the header fails runs again through the credential helper, the token read anew next time", async () => {
		const origin = createGitFixture([
			{ message: "c0", files: { "a.txt": "a\n" } },
		]);
		const clone = clonePath("acme", "widget");
		try {
			git(tmpdir(), "clone", "--quiet", "--bare", origin.path, clone);
			const head = origin.shas[0] ?? "";
			git(origin.path, "update-ref", "refs/pull/1/head", head);
			// A pushurl keeps the fetch local; the https url gets the header.
			git(
				clone,
				"remote",
				"set-url",
				"origin",
				"https://github.com/acme/widget.git",
			);
			git(
				clone,
				"config",
				`url.${origin.path}.insteadOf`,
				"https://github.com/acme/widget.git",
			);
			calls.failFetch = (env) =>
				env?.GIT_CONFIG_COUNT
					? "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/acme/widget.git/'"
					: null;
			await fetchPr(clone, meta(1, head));
			const runs = fetches();
			expect(runs).toHaveLength(2);
			expect(runs[0]?.env?.GIT_CONFIG_COUNT).toBe("1");
			expect(runs[1]?.env?.GIT_CONFIG_COUNT).toBeUndefined();
			calls.failFetch = null;
			await fetchPr(clone, meta(1, head));
			expect(tokenCalls()).toHaveLength(2);
		} finally {
			rmSync(clone, { recursive: true, force: true });
			origin.cleanup();
		}
	});
});

describe("a fetch's failure that isn't the login's", () => {
	let pr: PrFixture;
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(async () => {
		await closeCatFiles();
		await pr.cleanup();
	});

	it("a missing refs/pull/401/head keeps the token and isn't fetched again through the helper", async () => {
		const origin = createGitFixture([
			{ message: "c0", files: { "a.txt": "a\n" } },
		]);
		const clone = clonePath("acme", "widget");
		try {
			git(tmpdir(), "clone", "--quiet", "--bare", origin.path, clone);
			git(
				clone,
				"remote",
				"set-url",
				"origin",
				"https://github.com/acme/widget.git",
			);
			git(
				clone,
				"config",
				`url.${origin.path}.insteadOf`,
				"https://github.com/acme/widget.git",
			);
			const failed = await fetchPr(clone, meta(401, origin.shas[0] ?? "")).then(
				() => null,
				(error: Error) => error,
			);
			expect(failed?.message).toMatch(/refs\/pull\/401\/head/);
			expect(fetches()).toHaveLength(1);
			await fetchAuthEnv(clone);
			expect(
				pr
					.ghLog()
					.split("\n")
					.filter((l) => l.includes("auth token")),
			).toHaveLength(1);
		} finally {
			rmSync(clone, { recursive: true, force: true });
			origin.cleanup();
		}
	});
});

describe("opening a review", () => {
	let pr: PrFixture;
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(async () => {
		await pr.cleanup();
	});

	it("fetches the PR while gh pr view is held", async () => {
		// A first open clones and checks the clone.
		await (await Session.open(pr.arg, process.cwd())).close();
		const head = pr.moveHead({ "later.txt": "later\n" });
		calls.log.length = 0;
		pr.scenario({ hold: ["prView"] });
		const opening = Session.open(pr.arg, process.cwd());
		try {
			// Before CAR-416 the fetch started only once gh pr view answered.
			await expect.poll(() => fetches().length).toBeGreaterThan(0);
		} finally {
			release(process.env.CRB_FAKE_GH ?? "", "prView");
		}
		const s = await opening;
		expect(s.info().currentHead).toBe(head);
		// The early fetch stood in for the open's own.
		expect(fetches()).toHaveLength(1);
		await s.close();
	});

	/** gh calls of the overview's query so far. */
	const overviewReads = () =>
		pr
			.ghLog()
			.split("\n")
			.filter((l) => l.includes("query PrOverview")).length;

	it("reads GitHub's part of the page's first read while the fetch is held, and only then", async () => {
		// close() waits for its early read's gh calls (dropped): none lands
		// in the log after it.
		await (await Session.open(pr.arg, process.cwd())).close();
		expect(ghRunning().calls).toEqual([]);
		pr.moveHead({ "later.txt": "later\n" });
		const before = overviewReads();
		const held = holdFetches();
		const opening = Session.open(pr.arg, process.cwd());
		try {
			await held.waiting;
			// Before CAR-459 it started once the open had ended and the page asked.
			await expect.poll(overviewReads).toBe(before + 1);
		} finally {
			held.release();
		}
		const s = await opening;
		const overview = await s.overview(Number.POSITIVE_INFINITY, true);
		expect(overview.title).toBeTruthy();
		const threads = await s.threads(overview.readId, "summary");
		expect(threads.threads).toEqual(expect.any(Array));
		// The page's first read took it over: no second read of GitHub.
		expect(overviewReads()).toBe(before + 1);
		await s.close();
	});

	it("a read asked for long after the open, or a fresh one, reads GitHub anew", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const before = overviewReads();
			const s = await Session.open(pr.arg, process.cwd());
			// Its early read's call has reached gh (nothing stops it yet).
			await expect.poll(overviewReads).toBe(before + 1);
			// The page opened later (a link `crb <pr>` printed).
			vi.setSystemTime(Date.now() + 60_000);
			await s.overview(Number.POSITIVE_INFINITY, true);
			expect(overviewReads()).toBe(before + 2);
			await s.close();

			const then = overviewReads();
			const t = await Session.open(pr.arg, process.cwd());
			await expect.poll(overviewReads).toBe(then + 1);
			// maxAge 0: a new read whatever was read while it opened.
			await t.overview(0, true);
			expect(overviewReads()).toBe(then + 2);
			await t.close();
		} finally {
			vi.useRealTimers();
		}
	});

	it("close() returns once the early read nobody took has stopped: no gh of it runs on", async () => {
		pr.scenario({ hold: ["threads"] });
		const s = await Session.open(pr.arg, process.cwd());
		try {
			// The early read's summaries are held at the fake gh.
			await expect
				.poll(() => ghRunning().calls.some((c) => c.includes("graphql")))
				.toBe(true);
			await s.close();
			expect(ghRunning().calls).toEqual([]);
		} finally {
			release(process.env.CRB_FAKE_GH ?? "", "threads");
		}
	});

	it("a started review's patch set snapshot is built while the fetch is held; after it, no git but the head's", async () => {
		// A started review: a mark starts patch set 1.
		const first = await Session.open(pr.arg, process.cwd());
		const view = await first.review();
		const cluster = view.files[0]?.clusters[0];
		if (!cluster) throw new Error("no cluster");
		await first.setStates(view.revision, [
			{ key: cluster.key, state: "reviewed" },
		]);
		await first.close();
		clearSnapshotCaches();
		await closeCatFiles();
		const head = pr.moveHead({ "later.txt": "later\n" });
		const held = holdFetches();
		const spawns = countSpawns();
		let after: ReturnType<typeof countSpawns> | undefined;
		const opening = Session.open(pr.arg, process.cwd());
		try {
			await held.waiting;
			// Before CAR-459 the snapshot waited for the fetch.
			await expect
				.poll(() => spawns.shapes.filter((x) => x === "git diff").length)
				.toBeGreaterThan(0);
		} finally {
			after = countSpawns();
			held.release();
		}
		const s = await opening;
		after.stop();
		spawns.stop();
		expect(s.info().currentHead).toBe(head);
		expect(s.info().patchset).toBe(1);
		// After the fetch, fetchPr's own gits: one merge-base, its checks of
		// the head and the base's tip through the shared cat-file (before
		// CAR-459: two `cat-file -e` and a `rev-parse`), the branch name's
		// check without git (it was a `check-ref-format`).
		expect(
			after.shapes.filter((x) =>
				[
					"git cat-file",
					"git rev-parse",
					"git rev-parse --verify",
					"git check-ref-format",
				].includes(x),
			),
		).toEqual([]);
		expect(after.shapes.filter((x) => x === "git merge-base")).toHaveLength(1);
		expect(spawns.shapes).not.toContain("git check-ref-format");
		await s.close();
	});

	describe("from what's in the clone (CAR-597)", () => {
		/** GitHub's facts: the head, `baseRefOid` and the rest of the view. */
		const facts = (baseRefOid: string, more: Record<string, unknown> = {}) =>
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: pr.head(),
							baseRefName: "main",
							baseRefOid,
							...more,
						}),
					},
				},
			});
		const g = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: pr.repo.path,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		/** A commit on main in the PR's repo only (a push the clone hasn't). */
		const pushMain = () => {
			const oid = g(
				"commit-tree",
				`${pr.mergeBase}^{tree}`,
				"-p",
				pr.mergeBase,
				"-m",
				"main moved on",
			);
			g("update-ref", "refs/heads/main", oid);
			return oid;
		};
		/** The spans a tracer wrote to `dir`. */
		const spansIn = (dir: string) =>
			readdirSync(dir).flatMap((f) =>
				readFileSync(join(dir, f), "utf8")
					.trim()
					.split("\n")
					.flatMap(
						(line) =>
							JSON.parse(line).resourceSpans[0].scopeSpans[0].spans as {
								name: string;
								attributes?: { key: string; value: Record<string, unknown> }[];
								status?: { message?: string };
							}[],
					),
			);
		const attr = (
			span: { attributes?: { key: string; value: Record<string, unknown> }[] },
			key: string,
		) => {
			const v = span.attributes?.find((a) => a.key === key)?.value;
			return v ? Object.values(v)[0] : undefined;
		};
		const prViews = () =>
			pr
				.ghLog()
				.split("\n")
				.filter((l) => l.startsWith("pr view")).length;
		/** Opens and closes the review, a mark starting patch set 1 when `start`. */
		const visit = async (start: boolean) => {
			const s = await Session.open(pr.arg, process.cwd());
			if (start) {
				const view = await s.review();
				const cluster = view.files[0]?.clusters[0];
				if (!cluster) throw new Error("no cluster");
				await s.setStates(view.revision, [
					{ key: cluster.key, state: "reviewed" },
				]);
			}
			await s.close();
			calls.log.length = 0;
		};
		/** Opens while every fetch is held; `opened()` says whether it has resolved. */
		const openHeld = (options = {}) => {
			const held = holdFetches();
			let done = false;
			const opening = Session.open(
				pr.arg,
				process.cwd(),
				() => {},
				options,
			).then((s) => {
				done = true;
				return s;
			});
			return { held, opening, opened: () => done };
		};
		/**
		 * Asserts the open waited for the held fetch (it never took the
		 * clone's answer: no `crb: open fetch` span), then lets it go.
		 */
		const waitsForFetch = async (
			make: () => ReturnType<typeof openHeld>,
			started = true,
		) => {
			const dir = mkdtempSync(join(tmpdir(), "crb-open-waits-"));
			const KEY = Symbol.for("carbonless.tracer");
			const gl = globalThis as { [KEY]?: Tracer };
			const saved = gl[KEY];
			const traced = createTracer({
				dir,
				service: "open-waits",
				flushOnExit: false,
				flushAfterMs: 0,
			});
			gl[KEY] = traced;
			// The started review's snapshot build: it starts once the open
			// has read the clone (localPr, beside the fetch), so released
			// after it, the fetch can't land before that read.
			clearSnapshotCaches();
			const spawns = countSpawns();
			try {
				const o = make();
				try {
					await o.held.waiting;
					if (started) {
						await expect
							.poll(() => spawns.shapes.includes("git diff"))
							.toBe(true);
					}
					await expect
						.poll(() => pendingPrAsks(clonePath("acme", "widget")))
						.toBeGreaterThan(0);
					expect(o.opened()).toBe(false);
				} finally {
					o.held.release();
				}
				const s = await o.opening;
				spawns.stop();
				traced.flush();
				const names = readdirSync(dir).length
					? spansIn(dir).map((x) => x.name)
					: [];
				expect(names).not.toContain("crb: open fetch");
				return s;
			} finally {
				spawns.stop();
				gl[KEY] = saved;
				rmSync(dir, { recursive: true, force: true });
			}
		};

		beforeEach(() => {
			facts(pr.mergeBase);
		});

		it("a started review with the head and base in the clone reopens while its fetch is held; released, nothing moves", async () => {
			await visit(true);
			const o = openHeld({ reuseOpenHead: true });
			let s: Session | undefined;
			try {
				s = await o.opening;
				// The fetch still runs, held: the open didn't wait for it.
				await o.held.waiting;
				expect(fetches()).toHaveLength(1);
			} finally {
				o.held.release();
			}
			const opened = s.info();
			expect(opened.patchset).toBe(1);
			expect(opened.snapshotHead).toBe(pr.head());
			expect(opened.snapshotBase).toBe(pr.mergeBase);
			expect(opened.head).toMatchObject({
				oid: pr.head(),
				mergeBase: pr.mergeBase,
				commits: 0,
			});
			const views = prViews();
			const checked = await s.checkHead({ reuseOpen: true });
			expect(checked.head).toEqual(opened.head);
			expect(checked.headMoved).toBe(false);
			// Confirmed by its fetch: a closed review's head check may answer.
			expect(s.closedHead()).not.toBeNull();
			// A head check of the same facts doesn't fetch again.
			await s.checkHead();
			expect(fetches()).toHaveLength(1);
			expect(prViews()).toBe(views + 1);
			const view = await s.review();
			expect(view.files.map((f) => f.path).sort()).toEqual([
				"a.txt",
				"new.txt",
			]);
			await s.close();
		});

		it("an unstarted open PR waits for the fetch even with its head and base in the clone: a lagging base oid never decides its comparison", async () => {
			// As methodology base-absorbs: main took in the PR's head, its
			// head didn't move, and GitHub's base oid still says the old main.
			await visit(false);
			pr.moveMain();
			const s = await waitsForFetch(() => openHeld(), false);
			// references.updated: the merge base as fetched, not the stale one.
			expect(s.info().snapshotHead).toBe(pr.head());
			expect(s.info().snapshotBase).toBe(pr.head());
			await s.close();
		});

		it("a merged PR with the head and base in the clone opens while its fetch is held, as it ended", async () => {
			await visit(false);
			facts(pr.mergeBase, {
				state: "MERGED",
				mergedAt: "2026-12-01T00:00:00Z",
			});
			const o = openHeld();
			let s: Session | undefined;
			try {
				s = await o.opening;
			} finally {
				o.held.release();
			}
			expect(s.info().snapshotBase).toBe(pr.mergeBase);
			expect(s.info().snapshotHead).toBe(pr.head());
			await s.close();
		});

		it("a started review waits for the fetch on a moved head, a base oid the clone lacks, or a base branch never fetched", async () => {
			await visit(true);
			const head = pr.moveHead({ "later.txt": "later\n" });
			facts(pr.mergeBase);
			const s = await waitsForFetch(() => openHeld());
			expect(s.info().currentHead).toBe(head);
			await s.close();
			calls.log.length = 0;

			// The head in the clone now; main moved on GitHub past it.
			facts(pushMain());
			const t = await waitsForFetch(() => openHeld());
			expect(t.info().currentHead).toBe(head);
			await t.close();
			calls.log.length = 0;

			// Retargeted to a branch the clone never fetched: its base oid is
			// in the clone, its ref isn't.
			g("update-ref", "refs/heads/other", pr.mergeBase);
			facts(pr.mergeBase, { baseRefName: "other" });
			const u = await waitsForFetch(() => openHeld());
			expect(u.info().currentHead).toBe(head);
			await u.close();
		});

		it("a fetch that finds another merge base for a started review: info().head says so, the review stays on its patch set", async () => {
			await visit(true);
			// GitHub's base oid lags: main took in the PR's head meanwhile.
			pr.moveMain();
			const s = await Session.open(pr.arg, process.cwd(), () => {}, {
				reuseOpenHead: true,
			});
			expect(s.info().snapshotBase).toBe(pr.mergeBase);
			const checked = await s.checkHead({ reuseOpen: true });
			expect(checked.patchset).toBe(1);
			expect(checked.snapshotBase).toBe(pr.mergeBase);
			expect(checked.head).toMatchObject({
				oid: pr.head(),
				mergeBase: pr.head(),
			});
			await s.close();
		});

		it("a failed fetch after the open leaves the review usable; its error is traced without credentials, and the next head check fetches again", async () => {
			await visit(true);
			const dir = mkdtempSync(join(tmpdir(), "crb-open-fetch-"));
			const KEY = Symbol.for("carbonless.tracer");
			const gl = globalThis as { [KEY]?: Tracer };
			const saved = gl[KEY];
			const traced = createTracer({
				dir,
				service: "open-fetch",
				flushOnExit: false,
				flushAfterMs: 0,
			});
			gl[KEY] = traced;
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const secret = "SECRETtok3nSECRET";
			try {
				calls.failFetch = () =>
					`fatal: unable to access 'https://x-access-token:${secret}@github.com/acme/widget.git/': The requested URL returned error: 500`;
				const s = await Session.open(pr.arg, process.cwd(), () => {}, {
					reuseOpenHead: true,
				});
				const checked = await s.checkHead({ reuseOpen: true });
				expect(checked.currentHead).toBe(pr.head());
				expect(checked.patchset).toBe(1);
				const view = await s.review();
				expect(view.files.length).toBe(2);
				const warned = warn.mock.calls.map((c) => String(c[0])).join("\n");
				expect(warned).toContain("fatal: unable to access");
				expect(warned).not.toContain(secret);
				// Unconfirmed: a closed review's head check must reopen it, once
				// its counts are in too (closedHead's other wait).
				await expect
					.poll(() => s.info().patchsets.every((p) => p.commits !== null))
					.toBe(true);
				expect(s.closedHead()).toBeNull();
				// The next check fetches again, and fails as any head check would.
				const before = fetches().length;
				await expect(s.checkHead()).rejects.toThrow(/unable to access/);
				expect(fetches().length).toBeGreaterThan(before);
				calls.failFetch = null;
				await expect(s.checkHead()).resolves.toMatchObject({
					currentHead: pr.head(),
				});
				await s.close();
				traced.flush();
				const span = spansIn(dir).find((x) => x.name === "crb: open fetch");
				expect(span?.status?.message).toMatch(/^fatal: unable to access/);
				expect(span?.status?.message).not.toContain(secret);
				expect(attr(span ?? {}, "moved")).toBe(false);
			} finally {
				warn.mockRestore();
				gl[KEY] = saved;
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("close() stops the open's fetch it didn't wait for, within crb's shutdown: no wait on its git, not a write, no git of it runs on (CAR-601)", async () => {
			await visit(true);
			const held = holdFetches();
			const s = await Session.open(pr.arg, process.cwd());
			await held.waiting;
			const fetch = fetches()[0];
			try {
				// Its git is held at the gate: close stops it, and neither the
				// close nor the shutdown's wait for writes waits for that git.
				await s.close();
				expect(fetch?.signal?.aborted).toBe(true);
				await Session.writesSettled();
				expect(pendingPrAsks(clonePath("acme", "widget"))).toBe(0);
			} finally {
				held.release();
			}
			// Let go, the stopped git ends at once: none left running.
			await expect
				.poll(() => gitChildren().filter((c) => c.includes(" fetch ")))
				.toEqual([]);
		});

		it("a closed PR opened from the clone, then reopened on GitHub: its head check fetches for the merge base, never the frozen one", async () => {
			await visit(false);
			// main took in the PR's head; GitHub's base oid lags.
			pr.moveMain();
			facts(pr.mergeBase, {
				state: "CLOSED",
				closedAt: "2026-12-01T00:00:00Z",
			});
			const s = await Session.open(pr.arg, process.cwd());
			expect(s.info().snapshotBase).toBe(pr.mergeBase);
			await s.checkHead();
			const before = fetches().length;
			// Reopened on GitHub.
			facts(pr.mergeBase);
			const info = await s.checkHead();
			expect(fetches().length).toBeGreaterThan(before);
			expect(info.head).toMatchObject({
				oid: pr.head(),
				mergeBase: pr.head(),
			});
			await s.close();
		});

		it("a thread's old-side code read while the fetch behind the open is held stays pending, then is built on the fetched base: the same read as a new one", async () => {
			const withThread = () =>
				pr.scenario({
					prs: {
						12: {
							view: prView({
								headRefOid: pr.head(),
								baseRefName: "main",
								baseRefOid: pr.mergeBase,
							}),
							graphql: {
								reviews: [],
								reviewThreads: [
									reviewThread({ path: "a.txt", line: 2, diffSide: "LEFT" }, [
										threadComment({
											login: "rev1",
											text: "Old 2",
											commit: pr.head(),
											createdAt: "2027-01-01T00:00:00Z",
											diffHunk: "@@ -1,2 +1,2 @@\n line 1\n-line 2",
										}),
									]),
								],
							},
						},
					},
				});
			withThread();
			await visit(true);
			// main took in the PR's head; GitHub's base oid lags.
			pr.moveMain();
			const o = openHeld({ reuseOpenHead: true });
			const s = await o.opening;
			const spawns = countSpawns();
			let full: Promise<unknown> | undefined;
			try {
				await o.held.waiting;
				const { readId } = await s.overview();
				let settled = false;
				full = s.threads(readId, "full").then((v) => {
					settled = true;
					return v;
				});
				// The pane's build reached the base: its merge base is read
				// first, then (without the wait) the base's tip at once.
				await expect
					.poll(
						() =>
							settled ||
							spawns.calls.some(
								(c) => c.includes("merge-base") && c.includes(pr.head()),
							),
					)
					.toBe(true);
				const during = await s.threads(readId, "summary");
				expect(during.threads[0]?.code?.source).toBe("pending");
			} finally {
				spawns.stop();
				o.held.release();
			}
			await full;
			await s.checkHead({ reuseOpen: true });
			const same = await s.overview();
			const sameCode = (await s.threads(same.readId, "full")).threads.map(
				(t) => t.code?.source,
			);
			const fresh = await s.overview(0);
			expect(fresh.readId).not.toBe(same.readId);
			const freshCode = (await s.threads(fresh.readId, "full")).threads.map(
				(t) => t.code?.source,
			);
			expect(sameCode).toEqual(freshCode);
			await s.close();
		});

		it("a head compared while the fetch behind the open is held never answers for a patch set: the later patch set comparison keeps every file", async () => {
			await visit(true);
			pr.moveHead({ "later.txt": "later\n" });
			facts(pr.mergeBase);
			const a = await Session.open(pr.arg, process.cwd());
			const v = await a.viewHead(pr.head());
			const key = v.files.find((f) => f.path === "later.txt")?.clusters[0]?.key;
			if (!key) throw new Error("no cluster");
			await a.setStates(v.revision, [{ key, state: "reviewed" }]);
			expect(a.info().patchsets.map((p) => p.number)).toEqual([1, 2]);
			await a.close();
			calls.log.length = 0;
			/** The answer once it isn't pending (no timers: polled). */
			const answer = async (
				s: Session,
				to: { patchset: number } | { head: string },
			) => {
				let got: RereviewAnswer | undefined;
				await expect
					.poll(async () => {
						const r = await s.rereview(1, to);
						if ("pending" in r) return false;
						got = r;
						return true;
					})
					.toBe(true);
				if (!got) throw new Error("no answer");
				return got;
			};
			// The base took in the PR's first commit; GitHub's base oid lags.
			pr.moveMain(g("rev-parse", `${pr.head()}~1`));
			const o = openHeld({ reuseOpenHead: true });
			const s = await o.opening;
			try {
				await o.held.waiting;
				// Its key from the clone's merge base: patch set 2's.
				await s.rereview(1, { head: pr.head() });
			} finally {
				o.held.release();
			}
			await s.checkHead({ reuseOpen: true });
			const got = await answer(s, { patchset: 2 });
			await s.close();
			const t = await Session.open(pr.arg, process.cwd());
			const right = await answer(t, { patchset: 2 });
			await t.close();
			expect(got.toRevision).toBe(right.toRevision);
			expect(got.files.map((f) => f.path)).toEqual(
				right.files.map((f) => f.path),
			);
			expect(got.files.map((f) => f.path)).toContain("a.txt");
		});

		it("after a failed fetch behind the open, a head check whose fetch succeeds confirms it: closedHead answers again", async () => {
			await visit(true);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				calls.failFetch = () => "fatal: refused by test";
				const s = await Session.open(pr.arg, process.cwd(), () => {}, {
					reuseOpenHead: true,
				});
				await s.checkHead({ reuseOpen: true });
				await expect
					.poll(() => s.info().patchsets.every((p) => p.commits !== null))
					.toBe(true);
				expect(s.closedHead()).toBeNull();
				calls.failFetch = null;
				await s.checkHead();
				await expect
					.poll(() => s.info().patchsets.every((p) => p.commits !== null))
					.toBe(true);
				expect(s.closedHead()).not.toBeNull();
				await s.close();
			} finally {
				warn.mockRestore();
			}
		});

		it("localPr gives nothing for a base name fetchPr refuses, or a missing head", async () => {
			await visit(false);
			const clone = clonePath("acme", "widget");
			const at = (baseBranch: string, headOid = pr.head()) =>
				localPr(clone, {
					...meta(12, headOid, baseBranch),
					baseOid: pr.mergeBase,
				});
			await expect(at("main")).resolves.toMatchObject({
				mergeBase: pr.mergeBase,
			});
			for (const bad of ["a:b", "main.lock", "-main", "a..b"]) {
				await expect(at(bad)).resolves.toBeNull();
			}
			await expect(at("main", "f".repeat(40))).resolves.toBeNull();
		});
	});
});
