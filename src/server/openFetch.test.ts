import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { release } from "../../test/fake-gh/scenario";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
	testGitEnv,
} from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { clonePath, ensureClone, fetchPr, prefetchPr } from "./clone";
import { fetchAuthEnv, forgetFetchToken, resetFetchAuth } from "./fetchAuth";
import type { PrMeta } from "./gh";
import { Session } from "./session";

/*
 * CAR-416: opening a review fetches beside GitHub's lookup, sends only the
 * project's branches as haves, doesn't start gh per fetch, and opens of
 * one repo's PRs at once share fetches rather than queue for one each.
 */

// Every git call, and a gate a fetch waits at.
const calls = vi.hoisted(() => ({
	log: [] as { args: string[]; env?: Record<string, string> }[],
	gate: null as Promise<void> | null,
	gated: null as (() => void) | null,
	/** Fetches fail like this (without running) while it is set. */
	failFetch: null as ((env?: Record<string, string>) => string | null) | null,
}));
vi.mock("./git", async (original) => {
	const real = await original<typeof import("./git")>();
	const wrap =
		<F extends (repo: string, args: string[], ...rest: never[]) => unknown>(
			f: F,
		) =>
		async (repo: string, args: string[], ...rest: never[]) => {
			const opts = rest[0] as { env?: Record<string, string> } | undefined;
			calls.log.push({ args, ...(opts?.env ? { env: opts.env } : {}) });
			if (args.includes("fetch") && calls.gate) {
				calls.gated?.();
				await calls.gate;
			}
			const failure = args.includes("fetch")
				? calls.failFetch?.(opts?.env)
				: null;
			if (failure) {
				return { code: 128, stdout: Buffer.alloc(0), stderr: failure };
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
	calls.failFetch = null;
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
	afterEach(() => {
		calls.gate = null;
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

	it("4 PRs fetched at once while a fetch runs: 2 fetches, not 4", async () => {
		const heads = [1, 2, 3, 4].map((n) => pushPr(n));
		const held = holdFetches();
		const first = fetchPr(clone, meta(1, heads[0] ?? ""));
		await held.waiting;
		const rest = [2, 3, 4].map((n) =>
			fetchPr(clone, meta(n, heads[n - 1] ?? "")),
		);
		// The others' asks are in before the first fetch ends.
		await new Promise((r) => setImmediate(r));
		held.release();
		const all = await Promise.all([first, ...rest]);
		expect(all.map((f) => f.head)).toEqual(heads);
		expect(fetches()).toHaveLength(2);
		// The second fetches the three PRs' refs together.
		const second = fetches()[1]?.args ?? [];
		for (const n of [2, 3, 4]) expect(second).toContain(`refs/pull/${n}/head`);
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
		await new Promise((r) => setImmediate(r));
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
		await fetchPr(clone, meta(1, head, "release"), {
			prefetched: early ?? undefined,
		});
		expect(fetches()).toHaveLength(2);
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
				env?.GIT_CONFIG_COUNT ? "fatal: Authentication failed" : null;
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
});
