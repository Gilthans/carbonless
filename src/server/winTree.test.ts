import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import {
	killWindowsTree,
	namedPids,
	runBounded,
	settleDead,
	sweepOrphans,
	sweepScript,
} from "./winTree";

// Real processes (node, PowerShell's CIM look): see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const win = process.platform === "win32";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

const HANG = "setTimeout(() => {}, 600000)";

/** Pids the test started, killed after each test whatever happened. */
const strays: number[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const pid of strays.splice(0)) {
		try {
			process.kill(pid);
		} catch {
			// Gone.
		}
	}
});

/** A long-lived child of the test process (as crb's other children are). */
function sibling(options: { detached?: boolean } = {}): ChildProcess {
	const child = spawn(process.execPath, ["-e", HANG], {
		stdio: "ignore",
		windowsHide: true,
		...options,
	});
	strays.push(child.pid as number);
	return child;
}

/** Reads the first line a child prints. */
const firstLine = (child: ChildProcess) =>
	new Promise<string>((resolve) => {
		let out = "";
		child.stdout?.on("data", (d: Buffer) => {
			out += d.toString();
			if (out.includes("\n")) resolve(out.split("\n")[0] as string);
		});
	});

/**
 * A parent that starts a long-lived child, says both pids and exits: the
 * child is left an orphan of a dead pid, as a process a killed tree was
 * starting is. Detached: else Node's job object takes it with its parent.
 */
async function orphan(): Promise<{ parent: number; child: number }> {
	const parent = spawn(
		process.execPath,
		[
			"-e",
			`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { detached: true, stdio: "ignore", windowsHide: true }); c.unref(); console.log(c.pid); process.exit(0);`,
		],
		{ stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
	);
	const line = firstLine(parent);
	await new Promise((r) => parent.once("close", r));
	const child = Number(await line);
	strays.push(child);
	return { parent: parent.pid as number, child };
}

describe.runIf(win)("killing a tree (Windows)", () => {
	it("kills a process left behind by a killed tree: its parent's pid is one taskkill named", async () => {
		const since = Date.now();
		const { parent, child } = await orphan();
		expect(alive(child)).toBe(true);
		await sweepOrphans([parent], since, Date.now());
		await vi.waitFor(() => expect(alive(child)).toBe(false));
	});

	it("leaves a process started after the kill: a stranger's, under a reused pid", async () => {
		const since = Date.now();
		const { parent, child } = await orphan();
		// As if the tree had gone long before this child started.
		await sweepOrphans([parent], since - 10_000, since - 5_000);
		expect(alive(child)).toBe(true);
	});

	it("leaves a process older than the tree", async () => {
		const { parent, child } = await orphan();
		await sweepOrphans([parent], Date.now() + 5_000, Date.now() + 10_000);
		expect(alive(child)).toBe(true);
	});

	it("killWindowsTree takes the tree and never crb's other children, though taskkill names crb as the root's parent", async () => {
		const startedAt = Date.now();
		// crb's other child, started while the tree runs (a reader, an agent).
		const other = sibling();
		// The tree: a detached root (as a timed git is) with a child of its own.
		const root = spawn(
			process.execPath,
			[
				"-e",
				`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: "ignore", windowsHide: true }); console.log(c.pid); ${HANG}`,
			],
			{
				stdio: ["ignore", "pipe", "ignore"],
				windowsHide: true,
				detached: true,
			},
		);
		strays.push(root.pid as number);
		const grandchild = Number(await firstLine(root));
		strays.push(grandchild);

		const { killed, swept } = killWindowsTree(root, startedAt);
		expect(killed).toBe(true);
		await swept;
		await vi.waitFor(() => {
			expect(alive(root.pid as number)).toBe(false);
			expect(alive(grandchild)).toBe(false);
		});
		expect(alive(other.pid as number)).toBe(true);
	});

	it("runs the same under Constrained Language Mode (no .NET calls it refuses)", () => {
		const since = Date.now();
		return orphan().then(({ parent, child }) => {
			const run = spawnSync(
				"powershell",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${sweepScript([parent], since, Date.now())}\nexit 7`,
				],
				{ encoding: "utf8", windowsHide: true },
			);
			// 7: it ran to its end; 1 would be an error it stopped on.
			expect(run.status).toBe(7);
			return vi.waitFor(() => expect(alive(child)).toBe(false));
		});
	});
});

describe("killing a tree (any platform)", () => {
	it("never names crb itself, though taskkill's line for the root does", () => {
		const out = `SUCCESS: The process with PID 4321 (child process of PID ${process.pid}) has been terminated.\r\nSUCCESS: The process with PID 8765 (child process of PID 4321) has been terminated.\r\n`;
		expect(namedPids(4321, out).sort()).toEqual([4321, 8765]);
	});

	it("keeps only the named pids that are gone: a live one is outside the tree", async () => {
		const live = sibling();
		const dead = spawnSync(process.execPath, ["-e", ""]).pid;
		expect(await settleDead([dead, live.pid as number])).toEqual([dead]);
	});

	it("a sweep that hangs is cut short, killed and logged; the caller goes on", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const dir = mkdtempSync(join(tmpdir(), "crb-wintree-"));
		try {
			const pidFile = join(dir, "pid");
			const lines: string[] = [];
			let settled = false;
			const run = runBounded(
				process.execPath,
				[
					"-e",
					`require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${HANG}`,
				],
				{ timeoutMs: 20_000, log: (l) => lines.push(l) },
			).then(() => {
				settled = true;
			});
			// A process start: on a loaded runner, past waitFor's default 1 s.
			// Fake time moves 50 ms per check, so even 10 s of looking stays
			// under the 20 s cut-off.
			await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), {
				timeout: 10_000,
			});
			const pid = Number(readFileSync(pidFile, "utf8"));
			strays.push(pid);
			expect(settled).toBe(false);
			vi.advanceTimersByTime(20_000);
			await run;
			expect(lines).toEqual([
				"crb: the sweep for a killed git's processes was cut short after 20000 ms",
			]);
			await vi.waitFor(() => expect(alive(pid)).toBe(false));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(win)("sweepOrphans does nothing off Windows", async () => {
		const { parent, child } = await orphan();
		await sweepOrphans([parent], 0, Date.now());
		expect(alive(child)).toBe(true);
	});
});
