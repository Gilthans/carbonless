import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import type { Attrs, Span, Tracer } from "./trace";

/*
 * A stall-watched git (a PR fetch, CAR-447) says on its span how much it
 * received and, when it fails, git's first error line with no credential
 * in it; its stderr comes back without its progress. git.ts takes this
 * process's tracer at import, so it is imported afresh under one that
 * keeps its spans.
 */

vi.setConfig(GIT_TEST_TIMEOUTS);

const KEY = Symbol.for("carbonless.tracer");
const g = globalThis as { [KEY]?: Tracer };

interface Ended {
	name: string;
	attrs: Attrs;
	error?: string;
}
const ended: Ended[] = [];

const keeper = (): Tracer => ({
	enabled: true,
	dir: null,
	start(name: string, attrs?: Attrs): Span {
		let all: Attrs = { ...attrs };
		return {
			context: null,
			set(more) {
				all = { ...all, ...more };
			},
			link() {},
			end(more, error) {
				ended.push({ name, attrs: { ...all, ...more }, error });
			},
		};
	},
	record() {},
	run: (_span, fn) => fn(),
	enter() {},
	current: () => null,
	setDefaultParent() {},
	root: () => ({ context: null, set() {}, link() {}, end() {} }),
	now: () => Date.now(),
	flush() {},
	name() {},
	rotate() {},
});

const TOKEN = `ghp_${"a1B2".repeat(9)}`;

let saved: Tracer | undefined;
let git: typeof import("./git");
let src: string;
let dst: string;

const sh = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, env: testGitEnv(), encoding: "utf8" });

beforeAll(async () => {
	saved = g[KEY];
	g[KEY] = keeper();
	vi.resetModules();
	git = await import("./git");
	src = mkdtempSync(join(tmpdir(), "crb-fetch-span-src-"));
	dst = mkdtempSync(join(tmpdir(), "crb-fetch-span-dst-"));
	sh(src, "init", "--quiet", "-b", "main");
	// Incompressible, so the pack says its size in KiB.
	const bytes = randomBytes(64 * 1024);
	writeFileSync(join(src, "blob.bin"), bytes);
	sh(src, "add", ".");
	sh(
		src,
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@example.com",
		"commit",
		"--quiet",
		"-m",
		"c0",
	);
	sh(dst, "init", "--quiet", "--bare");
});

afterAll(() => {
	g[KEY] = saved;
	vi.resetModules();
	rmSync(src, { recursive: true, force: true });
	rmSync(dst, { recursive: true, force: true });
});

const lastFetch = () => ended.filter((s) => s.name === "git fetch").at(-1);

describe("a stall-watched fetch's span (CAR-447)", () => {
	it("records the bytes received; its stderr comes without progress", async () => {
		const result = await git.runGitFull(
			dst,
			[
				// index-pack (whose "Receiving objects" says the bytes) for any size.
				"-c",
				"fetch.unpackLimit=1",
				"fetch",
				"--progress",
				"--no-tags",
				src,
				"+refs/heads/*:refs/remotes/o/*",
			],
			{ stallMs: 30_000, allowFailure: true },
		);
		expect(result.code).toBe(0);
		expect(result.stderr).not.toMatch(/Receiving objects|remote:|From /);
		const span = lastFetch();
		expect(span?.attrs.exit).toBe(0);
		expect(span?.attrs.bytes).toBeGreaterThanOrEqual(60 * 1024);
		expect(span?.attrs).not.toHaveProperty("stderr");
		// What it brought (CAR-597): its commit, tree and blob; one new ref.
		expect(span?.attrs.objects).toBe(3);
		expect(span?.attrs.refs).toBe(1);
	});

	it("a fetch that brings nothing says so: 0 objects, 0 refs (CAR-597)", async () => {
		const again = () =>
			git.runGitFull(
				dst,
				[
					"fetch",
					"--progress",
					"--no-tags",
					src,
					"+refs/heads/*:refs/remotes/o/*",
				],
				{ stallMs: 30_000, allowFailure: true },
			);
		expect((await again()).code).toBe(0);
		expect((await again()).code).toBe(0);
		expect(lastFetch()?.attrs).toMatchObject({ exit: 0, objects: 0, refs: 0 });
	});

	it("records git's first error line on a failure", async () => {
		const result = await git.runGitFull(
			dst,
			["fetch", "--progress", src, "refs/heads/nope"],
			{ stallMs: 30_000, allowFailure: true },
		);
		expect(result.code).toBe(128);
		expect(lastFetch()?.attrs).toMatchObject({
			exit: 128,
			stderr: "fatal: couldn't find remote ref refs/heads/nope",
		});
	});

	it("never records a credential: a URL's user and token are cut out", async () => {
		// Port 1: refused at once, and git names the URL it tried.
		const result = await git.runGitFull(
			dst,
			["fetch", "--progress", `http://someone:${TOKEN}@127.0.0.1:1/x.git`],
			{
				stallMs: 30_000,
				allowFailure: true,
				env: { GIT_TERMINAL_PROMPT: "0" },
			},
		);
		expect(result.code).not.toBe(0);
		const line = String(lastFetch()?.attrs.stderr);
		expect(line).toMatch(
			/^fatal: unable to access 'http:\/\/(\[removed\]@)?127\.0\.0\.1:1\/x\.git\/'/,
		);
		expect(line).not.toContain("a1B2");
		expect(line).not.toContain("someone");
	});
});
