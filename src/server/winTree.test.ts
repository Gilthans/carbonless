import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { sweepOrphans } from "./winTree";

// Real processes (node, PowerShell's CIM look): see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const win = process.platform === "win32";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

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
			`const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { detached: true, stdio: "ignore", windowsHide: true }); c.unref(); console.log(c.pid); process.exit(0);`,
		],
		{ stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
	);
	let out = "";
	parent.stdout.on("data", (d: Buffer) => {
		out += d.toString();
	});
	await new Promise((r) => parent.once("close", r));
	return { parent: parent.pid as number, child: Number(out.trim()) };
}

describe.runIf(win)("sweepOrphans (Windows)", () => {
	const strays: number[] = [];
	afterEach(() => {
		for (const pid of strays.splice(0)) {
			try {
				process.kill(pid);
			} catch {
				// Gone.
			}
		}
	});

	it("kills a process left behind by a killed tree: its parent's pid is one taskkill named", async () => {
		const since = Date.now();
		const { parent, child } = await orphan();
		strays.push(child);
		expect(alive(child)).toBe(true);
		await sweepOrphans([parent], since, Date.now());
		await vi.waitFor(() => expect(alive(child)).toBe(false));
	});

	it("leaves a process started after the kill: a stranger's, under a reused pid", async () => {
		const since = Date.now();
		const { parent, child } = await orphan();
		strays.push(child);
		// As if the tree had gone long before this child started.
		await sweepOrphans([parent], since - 10_000, since - 5_000);
		expect(alive(child)).toBe(true);
	});

	it("leaves a process older than the tree", async () => {
		const { parent, child } = await orphan();
		strays.push(child);
		await sweepOrphans([parent], Date.now() + 5_000, Date.now() + 10_000);
		expect(alive(child)).toBe(true);
	});
});

it.skipIf(win)("sweepOrphans does nothing off Windows", async () => {
	const { parent, child } = await orphan();
	try {
		await sweepOrphans([parent], 0, Date.now());
		expect(alive(child)).toBe(true);
	} finally {
		process.kill(child);
	}
});
