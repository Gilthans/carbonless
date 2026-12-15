import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
			return { context: null, set() {}, end() {} };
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
		await vi.waitFor(() => {
			const line = String(last("git cat-file")?.attrs.stderr);
			expect(line).toMatch(/^fatal: .*\[removed\]/);
			expect(line).not.toContain("a1B2");
		});
	});
});

describe.skipIf(process.platform === "win32")("a failed gh's span", () => {
	let dir: string;
	let path: string | undefined;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-span-stderr-gh-"));
		const bin = join(dir, "gh");
		writeFileSync(
			bin,
			`#!/bin/sh\necho "HTTP 504: Gateway Timeout (https://api.github.com/graphql?access_token=${TOKEN})" >&2\necho "second line" >&2\nexit 1\n`,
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
});
