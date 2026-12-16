import {
	chmodSync,
	existsSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { settleGh } from "../../test/settle-gh";
import type { Attrs, Span, Tracer } from "./trace";

/*
 * A git or gh that exits non-zero says why on its span (CAR-548): its
 * error line, secrets removed. git.ts and gh.ts take this process's tracer
 * at import, so they are imported afresh under one that keeps its spans.
 */

const KEY = Symbol.for("carbonless.tracer");
const g = globalThis as { [KEY]?: Tracer };

interface Ended {
	name: string;
	attrs: Attrs;
	error?: string;
}
const ended: Ended[] = [];

function keeper(): Tracer {
	return {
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
		root() {
			return { context: null, set() {}, link() {}, end() {} };
		},
		now: () => Date.now(),
		flush() {},
		name() {},
		rotate() {},
	};
}

const TOKEN = `ghp_${"a1B2".repeat(9)}`;

let saved: Tracer | undefined;
let git: typeof import("./git");
let gh: typeof import("./gh");
let repo: string;

beforeAll(async () => {
	saved = g[KEY];
	g[KEY] = keeper();
	vi.resetModules();
	git = await import("./git");
	gh = await import("./gh");
	repo = mkdtempSync(join(tmpdir(), "crb-span-stderr-"));
	await git.runGit(repo, ["init", "--quiet"]);
});

afterAll(() => {
	g[KEY] = saved;
	vi.resetModules();
	rmSync(repo, { recursive: true, force: true });
});

const last = (name: string) => ended.filter((s) => s.name === name).at(-1);

describe("a failed git's span", () => {
	it("carries its error line, and a succeeding one none", async () => {
		await git.runGit(repo, ["cat-file", "-t", "nope"], { allowFailure: true });
		expect(last("git cat-file")?.attrs).toMatchObject({
			exit: 128,
			stderr: expect.stringMatching(/^fatal: .*nope/),
		});
		await git.runGit(repo, ["rev-parse", "--git-dir"]);
		expect(last("git rev-parse")?.attrs).toEqual(
			expect.not.objectContaining({ stderr: expect.anything() }),
		);
	});

	it("never carries a token or a URL's credentials", async () => {
		for (const name of [
			`${TOKEN}~1~`,
			`https://someone:hunter2pass@example.com/x`,
		]) {
			// Invalid names, echoed: "fatal: '<name>' is not a valid branch name".
			await git.runGit(repo, ["check-ref-format", "--branch", name], {
				allowFailure: true,
			});
			const line = String(last("git check-ref-format")?.attrs.stderr);
			expect(line).toMatch(/^fatal: .*\[removed\]/);
			expect(line).not.toContain("a1B2");
			expect(line).not.toContain("hunter2pass");
		}
	});

	it("streamed (spawnGitStream): the same", async () => {
		await expect(
			git.spawnGitStream(repo, ["cat-file", "blob", TOKEN]),
		).rejects.toThrow();
		// Its span ends in the close listener registered before the one
		// that rejects: already there.
		const line = String(last("git cat-file")?.attrs.stderr);
		expect(line).toMatch(/^fatal: .*\[removed\]/);
		expect(line).not.toContain("a1B2");
	});

	it.skipIf(process.platform === "win32")(
		"streamed: a fatal line after pages of warnings is still found",
		async () => {
			// ~10 KB of warnings, then the cause (a shell alias: POSIX sh).
			const noisy =
				"!f() { i=0; while [ $i -lt 300 ]; do echo \"warning: noise $i, padding padding\" >&2; i=$((i+1)); done; echo 'fatal: the late cause' >&2; exit 1; }; f";
			await expect(
				git.spawnGitStream(repo, ["-c", `alias.noisy=${noisy}`, "noisy"]),
			).rejects.toThrow(/fatal: the late cause/);
			expect(last("git noisy")?.attrs).toMatchObject({
				exit: 1,
				stderr: "fatal: the late cause",
			});
		},
	);

	it.skipIf(process.platform === "win32")(
		"stopped (an abort or its timeout): what it printed before the kill",
		async () => {
			const marker = join(repo, "stalled");
			const stall = `!echo "fatal: stalled on the remote" >&2; touch '${marker}'; exec sleep 60`;
			const stop = new AbortController();
			const run = git.runGitFull(
				repo,
				["-c", `alias.stall=${stall}`, "stall"],
				// A timeout: its own process group, so the kill takes the sleep.
				{ signal: stop.signal, timeoutMs: 120_000, allowFailure: true },
			);
			// Printed (before the marker); then a poll phase reads the pipe.
			await vi.waitFor(() => expect(existsSync(marker)).toBe(true), {
				timeout: 10_000,
				interval: 10,
			});
			await new Promise((r) => setImmediate(r));
			await new Promise((r) => setImmediate(r));
			stop.abort();
			expect((await run).code).toBe(-1);
			expect(last("git stall")).toMatchObject({
				attrs: { exit: "killed", stderr: "fatal: stalled on the remote" },
				error: "git was stopped",
			});
		},
	);
});

describe.skipIf(process.platform === "win32")("a failed gh's span", () => {
	let dir: string;
	let path: string | undefined;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-span-stderr-gh-"));
		const bin = join(dir, "gh");
		writeFileSync(
			bin,
			`#!/bin/sh\nif [ "$1" = stall ]; then echo "error: stalled on GitHub" >&2; touch '${join(dir, "stalled")}'; exec sleep 60; fi\necho "HTTP 504: Gateway Timeout (https://api.github.com/graphql?access_token=${TOKEN})" >&2\necho "second line" >&2\nexit 1\n`,
		);
		chmodSync(bin, 0o755);
		path = process.env.PATH;
		// Prepended: the real gh trap (test/real-gh-trap.ts) stays behind it.
		process.env.PATH = `${dir}:${path ?? ""}`;
	});
	afterAll(async () => {
		try {
			await settleGh();
		} finally {
			process.env.PATH = path;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("carries its first line, the token gone", async () => {
		await expect(gh.runGh(["api", "graphql"])).rejects.toThrow();
		const span = last("gh api graphql");
		expect(span?.attrs).toMatchObject({
			exit: 1,
			stderr: expect.stringMatching(/^HTTP 504: Gateway Timeout \(/),
		});
		expect(String(span?.attrs.stderr)).not.toContain("a1B2");
		expect(String(span?.attrs.stderr)).not.toContain("second line");
	});

	it("stopped (an abort or its timeout): what it printed before the kill", async () => {
		const stop = new AbortController();
		const run = gh.runGh(["stall"], { signal: stop.signal });
		run.catch(() => {});
		await vi.waitFor(
			() => expect(existsSync(join(dir, "stalled"))).toBe(true),
			{ timeout: 10_000, interval: 10 },
		);
		await new Promise((r) => setImmediate(r));
		await new Promise((r) => setImmediate(r));
		stop.abort();
		await expect(run).rejects.toThrow();
		expect(last("gh stall")?.attrs).toMatchObject({
			exit: "killed",
			stderr: "error: stalled on GitHub",
		});
	});
});
