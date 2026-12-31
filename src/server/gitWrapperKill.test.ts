import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runGit } from "./git";
import {
	type killWindowsTree,
	type LookAnswer,
	look,
	type Proc,
	type TreeMember,
	treeOf,
} from "./winTree";

// Real processes (git, sh, node, PowerShell's look). The limit is a net for
// a hang, above what a slow machine may take: two looks (LOOK_TIMEOUT_MS
// each) and the kill (KILL_BUDGET_MS).
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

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

/** Every process now, from a look that answered; fails saying `when`. */
async function processes(when: string): Promise<Proc[]> {
	const table = await look();
	if (table === null)
		throw new Error(`no answer from the look at every process ${when}`);
	return table;
}

/**
 * Those of `members` still running. Killed, a process has its exit code at
 * once, though it may take a while to be gone: only one without it runs.
 * Then a look, to tell it from a stranger that got the pid since.
 */
async function running(members: TreeMember[]): Promise<TreeMember[]> {
	const up = members.filter((m) => alive(m.pid));
	if (up.length === 0) return [];
	const table = await processes("after the kill");
	return up.filter((m) =>
		table.some((p) => p.pid === m.pid && Math.abs(p.born - m.born) <= 1),
	);
}

/** `pid`, and what tasklist says runs under it (its image name first). */
const named = (pid: number): string => {
	const args = ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"];
	const run = spawnSync("tasklist", args, {
		encoding: "utf8",
		windowsHide: true,
	});
	return `${pid}: ${`${run.stdout ?? ""}`.trim()}`;
};

let dir = "";
/** Stops the test's git and waits for its tree's kill. */
let stopGit = async () => {};
/** Every process of the test's git: the wrapper, its gits, shell, helpers. */
let tree: TreeMember[] = [];
afterEach(async () => {
	// A test that failed before its kill leaves git running.
	await stopGit();
	stopGit = async () => {};
	kills.length = 0;
	// What a failed test left running (it said which).
	for (const { pid } of await running(tree).catch(() => [])) {
		try {
			process.kill(pid);
		} catch {
			// Gone.
		}
	}
	tree = [];
	// The rm retries a moment: at the lowest priority, a killed process on a
	// loaded machine lets go of its working directory (this one) only once
	// it gets some CPU (CAR-648). One left running fails the test itself.
	if (dir)
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	dir = "";
});

const OWNER = new URL("../../scripts/owner.mjs", import.meta.url).href;
const HANG = `import(${JSON.stringify(OWNER)}).then((m) => m.watchOwner(() => process.exit(0))); setInterval(() => {}, 1000)`;

describe.runIf(win)("a low-priority git's tree kill (Windows, CAR-595)", () => {
	it("the wrapper's git is a root of its tree's sweep: killed first, the wrapper leaves no helper of git's running", async () => {
		dir = mkdtempSync(join(tmpdir(), "crb-wrapkill-"));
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
		const since = Date.now();
		const run = runGit(
			dir,
			[
				"-c",
				`alias.crbhang=!"${slash(process.execPath)}" "${slash(helper)}"`,
				"crbhang",
			],
			{ lowPriority: true, timeoutMs: 120_000, signal: stop.signal },
		).catch(() => "stopped");
		stopGit = async () => {
			stop.abort();
			await run;
			await Promise.all(kills.map((k) => k.result.swept));
		};
		await vi.waitFor(
			() => expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+ \d+$/),
			{ timeout: 60_000, interval: 100 },
		);
		const [node, grandchild] = readFileSync(pidFile, "utf8")
			.split(" ")
			.map(Number) as [number, number];
		tree = treeOf(await processes("before the kill"), process.pid, since);
		const pids = tree.map((m) => m.pid);
		expect(pids).toEqual(expect.arrayContaining([node, grandchild]));
		stop.abort();
		expect(await run).toBe("stopped");
		expect(kills).toHaveLength(1);
		const [kill] = kills as [(typeof kills)[number]];
		expect(kill.options).toMatchObject({
			wrapped: true,
			roots: [{ live: true }],
		});
		// The wrapper's git was in the tree looked at, and so its wrapper.
		expect(pids).toContain(kill.options?.roots?.[0]?.pid);
		expect(await kill.result.outcome).toMatchObject({
			fallback: "late-look",
			wrapped: "known",
		});
		// Up to 5 s for each to have its exit code; then whoever is up is
		// judged by a look of its own, however long that takes.
		await vi
			.waitFor(() => expect(tree.some((m) => alive(m.pid))).toBe(false), {
				timeout: 5_000,
			})
			.catch(() => {});
		const left = await running(tree);
		expect(
			left.map((m) => named(m.pid)),
			"of git's tree, still running",
		).toEqual([]);
	});
});
