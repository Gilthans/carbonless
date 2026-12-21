import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionRegistry } from "./registry";
import { startServer } from "./serve";
import { Session } from "./session";
import { Updater } from "./update/updater";

/** What the shutdown did, in order. */
const order = vi.hoisted(() => [] as string[]);
vi.mock("./agent/acp.js", async (original) => ({
	...(await original<typeof import("./agent/acp.js")>()),
	killHelpers: () => order.push("stop helpers"),
}));

describe("crb serve's close (CAR-601)", () => {
	let dir: string;
	const saved = {
		state: process.env.XDG_STATE_HOME,
		config: process.env.XDG_CONFIG_HOME,
	};
	beforeEach(() => {
		order.length = 0;
		dir = mkdtempSync(join(tmpdir(), "crb-serve-shutdown-"));
		process.env.XDG_STATE_HOME = join(dir, "state");
		process.env.XDG_CONFIG_HOME = join(dir, "config");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		process.env.XDG_STATE_HOME = saved.state;
		process.env.XDG_CONFIG_HOME = saved.config;
		rmSync(dir, { recursive: true, force: true });
	});

	it("a hung reviews' close is cut; the writes are waited for, then agents and timed gits are killed, then crb serve's own steps; each step reaches the update's trace", async () => {
		// An agent that never closes.
		vi.spyOn(SessionRegistry.prototype, "closeAll").mockImplementation(
			() => new Promise<void>(() => {}),
		);
		vi.spyOn(Session, "writesSettled").mockImplementation(async () => {
			order.push("flush writes");
		});
		const traced: [string, boolean | undefined][] = [];
		vi.spyOn(Updater.prototype, "shutdownStep").mockImplementation((step) => {
			traced.push([step.name, step.attrs?.["shutdown.cut"] as boolean]);
		});
		const s = await startServer({
			port: 0,
			background: [],
			mcpWarmUp: { afterMs: null, load: async () => {} },
			shutdownCaps: { sessions: 0 },
		});
		await s.close({
			after: [
				{
					name: "flush telemetry",
					capMs: 1_000,
					run: () => {
						order.push("flush telemetry");
					},
				},
			],
		});
		expect(order).toEqual(["flush writes", "stop helpers", "flush telemetry"]);
		expect(traced).toEqual([
			["stop background", false],
			["close listener", false],
			["close sessions", true],
			["flush writes", false],
			["stop helpers", false],
			["flush telemetry", false],
		]);
	});
});
