import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { runGit } from "./git";
import type { killWindowsTree, LookAnswer } from "./winTree";

// Real processes (git, sh, node, PowerShell's look).
vi.setConfig(GIT_TEST_TIMEOUTS);

/**
 * Every tree kill git.ts asks for: its options, and what it did. The first
 * look of each is made to time out (a slow machine's, CAR-595), so the
 * root (the low-priority wrapper) is killed first; later looks are real.
 */
const kills = vi.hoisted(
	() =>
		[] as {
			options: Parameters<typeof killWindowsTree>[2];
			result: ReturnType<typeof killWindowsTree>;
		}[],
);
vi.mock("./winTree.js", async (original) => {
	const actual = await original<typeof import("./winTree.js")>();
	return {
		...actual,
		killWindowsTree: (...args: Parameters<typeof actual.killWindowsTree>) => {
			const [child, spawned, options = {}] = args;
			let looks = 0;
			const result = actual.killWindowsTree(child, spawned, {
				...options,
				look: (): Promise<LookAnswer> =>
					++looks === 1 ? Promise.resolve("timeout") : actual.look(),
			});
			kills.push({ options, result });
			return result;
		},
	};
});

const win = process.platform === "win32";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

const strays: number[] = [];
afterEach(() => {
	kills.length = 0;
	for (const pid of strays.splice(0)) {
		try {
			process.kill(pid);
		} catch {
			// Gone.
		}
	}
});

const OWNER = new URL("../../scripts/owner.mjs", import.meta.url).href;
const HANG = `import(${JSON.stringify(OWNER)}).then((m) => m.watchOwner(() => process.exit(0))); setInterval(() => {}, 1000)`;

describe.runIf(win)("a low-priority git's tree kill (Windows, CAR-595)", () => {
	it("the wrapper's git is a root of its tree's sweep: killed first, the wrapper leaves no helper of git's running", async () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-wrapkill-"));
		try {
			const pidFile = join(dir, "pids");
			// git's alias: a helper (under git's shell) with a child of its
			// own outside its job, as pack-objects and remote helpers are.
			const helper = join(dir, "helper.cjs");
			writeFileSync(
				helper,
				`const g = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { detached: true, stdio: "ignore", windowsHide: true });
g.unref();
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + g.pid);
${HANG}`,
			);
			const slash = (p: string) => p.replaceAll("\\", "/");
			const stop = new AbortController();
			const run = runGit(
				dir,
				[
					"-c",
					`alias.crbhang=!"${slash(process.execPath)}" "${slash(helper)}"`,
					"crbhang",
				],
				{ lowPriority: true, timeoutMs: 120_000, signal: stop.signal },
			).catch(() => "stopped");
			await vi.waitFor(
				() => expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+ \d+$/),
				{ timeout: 60_000, interval: 100 },
			);
			const [node, grandchild] = readFileSync(pidFile, "utf8")
				.split(" ")
				.map(Number) as [number, number];
			strays.push(node, grandchild);
			stop.abort();
			expect(await run).toBe("stopped");
			expect(kills).toHaveLength(1);
			const [kill] = kills as [(typeof kills)[number]];
			expect(kill.options).toMatchObject({
				wrapped: true,
				roots: [{ live: true }],
			});
			expect(kill.options?.roots?.[0]?.pid).toBeGreaterThan(0);
			expect(await kill.result.outcome).toMatchObject({
				fallback: "late-look",
				wrapped: "known",
			});
			await vi.waitFor(() => {
				expect(alive(node)).toBe(false);
				expect(alive(grandchild)).toBe(false);
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
