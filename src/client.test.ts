import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { release } from "../test/fake-gh/scenario";
import { createPrFixture, type PrFixture } from "../test/pr-fixture";
import { fakeDelay } from "../test/sleep";
import { ClientError, ensureServer, runClient, trimLog } from "./client";
import { activityOf } from "./server/activity";
import { type StartedServer, startServer } from "./server/serve";
import { readLiveServerState, writeServerState } from "./server/serverState";
import { BUILD } from "./server/version";

describe("the client", () => {
	let dir: string;
	let pr: PrFixture;
	const saved = {
		state: process.env.XDG_STATE_HOME,
		config: process.env.XDG_CONFIG_HOME,
	};
	let servers: StartedServer[];

	/** `crb serve` in this process, counting the starts. */
	const spawner = (delayMs = 0) => {
		const spawn = vi.fn(() => {
			void (async () => {
				await fakeDelay(delayMs);
				servers.push(await startServer({ port: 0 }));
			})();
			return { exited: new Promise<number | null>(() => {}) };
		});
		return spawn;
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-client-"));
		process.env.XDG_STATE_HOME = join(dir, "state");
		process.env.XDG_CONFIG_HOME = join(dir, "config");
		pr = createPrFixture();
		servers = [];
	});
	afterEach(async () => {
		await Promise.all(servers.map((s) => s.close()));
		await pr.cleanup();
		process.env.XDG_STATE_HOME = saved.state;
		process.env.XDG_CONFIG_HOME = saved.config;
		rmSync(dir, { recursive: true, force: true });
	});

	it("uses the running server and starts none; stdout is only the URL", async () => {
		const server = await startServer({ port: 0 });
		servers.push(server);
		const spawnServer = spawner();
		const out: string[] = [];
		const openUrl = vi.fn(async () => {});
		const url = await runClient(
			{ pr: pr.arg, cwd: process.cwd() },
			{ out: (l) => out.push(l), spawnServer, openUrl },
		);
		expect(url).toMatch(new RegExp(`^${server.url}/r/[0-9a-hjkmnp-tv-z]{26}$`));
		expect(out).toEqual([url]);
		expect(spawnServer).not.toHaveBeenCalled();
		expect(openUrl).not.toHaveBeenCalled();
		// Asked again: the same review.
		expect(
			await runClient({ pr: pr.arg, cwd: process.cwd() }, { out: () => {} }),
		).toBe(url);
	});

	it("says on stderr, once, when the server clones the repo for the first time; a later open says nothing (CAR-291)", async () => {
		servers.push(await startServer({ port: 0 }));
		const scenarioFile = process.env.CRB_FAKE_GH as string;
		// The clone is held until the client has said so.
		pr.scenario({ hold: ["clone"] });
		const err: string[] = [];
		const out: string[] = [];
		const url = await runClient(
			{ pr: pr.arg, cwd: process.cwd() },
			{
				out: (l) => out.push(l),
				clonePollMs: 5,
				// Only the clone's line here (the steps: CAR-296's test).
				stepAfterMs: 600_000,
				err: (line) => {
					err.push(line);
					release(scenarioFile, "clone");
				},
			},
		);
		expect(err).toEqual([
			"Cloning acme/widget for the first time, this might take a while",
		]);
		expect(out).toEqual([url]);

		// Another open of the repo (another viewer: a session of its own)
		// fetches into the clone: held in GitHub's answer while the client
		// asks several times, it says nothing.
		pr.scenario({ hold: ["prView"] });
		const polls = vi.spyOn(globalThis, "fetch");
		const again: string[] = [];
		const second = runClient(
			{ pr: pr.arg, cwd: process.cwd(), viewer: "someone-else" },
			{
				out: () => {},
				clonePollMs: 5,
				stepAfterMs: 600_000,
				err: (l) => again.push(l),
			},
		);
		const openId = await vi.waitFor(() => {
			const call = polls.mock.calls.find(([u]) =>
				String(u).endsWith("/api/reviews"),
			);
			const id = new Headers(call?.[1]?.headers).get("x-crb-req");
			expect(id).toMatch(/^[\w-]{8,32}$/);
			return id as string;
		});
		try {
			await vi.waitFor(
				() =>
					expect(activityOf([openId])[openId]?.label).toBe("GitHub: pr view"),
				{ timeout: 10_000 },
			);
		} finally {
			release(scenarioFile, "prView");
		}
		await second;
		polls.mockRestore();
		expect(again).toEqual([]);
	});

	it("a slow open prints the step it waits on, once per change, on stderr; none before the threshold (CAR-296)", async () => {
		const server = await startServer({ port: 0 });
		servers.push(server);
		const scenarioFile = process.env.CRB_FAKE_GH as string;
		// GitHub's PR view is held until the client has printed its step.
		pr.scenario({ hold: ["prView"] });
		const err: string[] = [];
		const open = runClient(
			{ pr: pr.arg, cwd: process.cwd() },
			{
				out: () => {},
				stepAfterMs: 0,
				stepPollMs: 5,
				err: (line) => err.push(line),
			},
		);
		try {
			// Fails here, not at the test's timeout, when no step is printed.
			await vi.waitFor(() => expect(err).toContain("GitHub: pr view"), {
				timeout: 10_000,
			});
		} finally {
			release(scenarioFile, "prView");
		}
		const url = await open;
		expect(url).toMatch(/\/r\//);
		expect(err).toContain("GitHub: pr view");
		// One line per step: never the same twice in a row.
		expect(err.filter((l, i) => l === err[i - 1])).toEqual([]);
		// No paths, OIDs or args: crb's own words only.
		for (const line of err) {
			expect(line).toMatch(
				/^(GitHub: |git |Fetching|Reading|Carrying|Working)/,
			);
		}

		// Before the threshold: nothing, though the server has a step to
		// say (asked directly, by the open's own id, until it says it).
		pr.scenario({ hold: ["prView"] });
		const quiet: string[] = [];
		const polls = vi.spyOn(globalThis, "fetch");
		const second = runClient(
			{ pr: pr.arg, cwd: process.cwd(), viewer: "someone-else" },
			{
				out: () => {},
				stepAfterMs: 600_000,
				stepPollMs: 5,
				err: (l) => quiet.push(l),
			},
		);
		const openId = await vi.waitFor(() => {
			const call = polls.mock.calls.find(([u]) =>
				String(u).endsWith("/api/reviews"),
			);
			const id = new Headers(call?.[1]?.headers).get("x-crb-req");
			expect(id).toMatch(/^[\w-]{8,32}$/);
			return id as string;
		});
		try {
			await vi.waitFor(
				() =>
					expect(activityOf([openId])[openId]?.label).toBe("GitHub: pr view"),
				{ timeout: 10_000 },
			);
		} finally {
			release(scenarioFile, "prView");
		}
		await second;
		expect(
			polls.mock.calls.filter(([u]) => String(u).includes("/api/activity")),
		).toEqual([]);
		polls.mockRestore();
		expect(quiet).toEqual([]);
	});

	it("behind a public URL: reaches the keyed loopback server, prints the public link", async () => {
		const { updateConfig } = await import("./server/config");
		const publicUrl = "https://box.tail0.ts.net:8443";
		await updateConfig((c) => ({ ...c, serve: { ...c.serve, publicUrl } }));
		const server = await startServer({ port: 0 });
		servers.push(server);
		const spawnServer = spawner();
		const url = await runClient(
			{ pr: pr.arg, cwd: process.cwd() },
			{ out: () => {}, spawnServer },
		);
		expect(spawnServer).not.toHaveBeenCalled();
		expect(url).toMatch(
			new RegExp(`^${publicUrl}/r/[0-9a-hjkmnp-tv-z]{26}\\?key=${server.key}$`),
		);
	});

	it("--open opens the review's URL", async () => {
		servers.push(await startServer({ port: 0 }));
		const openUrl = vi.fn(async () => {});
		const url = await runClient(
			{ pr: pr.arg, cwd: process.cwd(), open: true },
			{ out: () => {}, openUrl },
		);
		expect(openUrl).toHaveBeenCalledWith(url);
	});

	it("starts a server when none runs", async () => {
		const spawnServer = spawner();
		const out: string[] = [];
		await runClient(
			{ pr: pr.arg, cwd: process.cwd() },
			{ out: (l) => out.push(l), spawnServer },
		);
		expect(spawnServer).toHaveBeenCalledTimes(1);
		expect(out[0]).toContain(`${servers[0]?.url}/r/`);
	});

	it("replaces a stale server.json: a dead pid, or a live pid that isn't crb", async () => {
		const dead = spawnSync(process.execPath, ["-e", "0"]).pid ?? 0;
		for (const pid of [dead, 1]) {
			await writeServerState({
				url: "http://127.0.0.1:9",
				host: "127.0.0.1",
				port: 9,
				pid,
				startedAt: "2026-10-01T00:00:00Z",
				version: BUILD,
			});
			const spawnServer = spawner();
			const server = await ensureServer({ spawnServer });
			expect(spawnServer).toHaveBeenCalledTimes(1);
			expect(server.url).toBe(servers.at(-1)?.url);
			expect((await readLiveServerState())?.url).toBe(server.url);
			await servers.pop()?.close();
		}
	});

	it("concurrent auto-start: two clients end with one server", async () => {
		const spawnServer = spawner(200);
		const [a, b] = await Promise.all([
			ensureServer({ spawnServer }),
			ensureServer({ spawnServer }),
		]);
		expect(spawnServer).toHaveBeenCalledTimes(1);
		expect(a.url).toBe(b.url);
		expect(servers).toHaveLength(1);
	});

	it("a server that exits at once: says so", async () => {
		await expect(
			ensureServer({
				spawnServer: () => ({ exited: Promise.resolve(1) }),
			}),
		).rejects.toThrow(/crb serve exited \(1\)/);
	});

	it("refuses a server of another build, naming both sides", async () => {
		servers.push(await startServer({ port: 0 }));
		const other = { version: "9.9.9", commit: "d".repeat(40) };
		const run = runClient(
			{ pr: pr.arg, cwd: process.cwd() },
			{ out: () => {}, build: other },
		);
		await expect(run).rejects.toBeInstanceOf(ClientError);
		await expect(run).rejects.toThrow(
			`server runs ${BUILD.version} (${BUILD.commit.slice(0, 7)}), this crb is 9.9.9 (ddddddd)`,
		);
	});

	it("serve.log past its limit moves aside before the next start", async () => {
		const logs = join(dir, "state", "carbonless");
		mkdirSync(logs, { recursive: true });
		writeFileSync(join(logs, "serve.log"), "x".repeat(20));
		await trimLog(100);
		expect(existsSync(join(logs, "serve.log.1"))).toBe(false);
		await trimLog(10);
		expect(existsSync(join(logs, "serve.log"))).toBe(false);
		expect(readFileSync(join(logs, "serve.log.1"), "utf8")).toHaveLength(20);
		await trimLog(10);
	});

	it("checks its arguments before any server starts", async () => {
		const spawnServer = spawner();
		for (const [req, message] of [
			[{ pr: "nope" }, /Not a PR/],
			[{ pr: pr.arg, head: "xyz" }, /Invalid --head/],
			[{ pr: pr.arg, asOf: "2026-01-03" }, /Invalid --as-of/],
			[
				{ pr: pr.arg, head: "reviewed", asOf: "2026-01-03T00:00:00Z" },
				/can't be combined/,
			],
			[{ pr: pr.arg, review: "../01hz" }, /Invalid --review/],
		] as const) {
			await expect(
				runClient({ cwd: process.cwd(), ...req }, { spawnServer }),
			).rejects.toThrow(message);
		}
		expect(spawnServer).not.toHaveBeenCalled();
	});

	it("passes the server's refusal on", async () => {
		servers.push(await startServer({ port: 0 }));
		await expect(
			runClient(
				{ pr: "acme/widget#99", cwd: process.cwd() },
				{ out: () => {} },
			),
		).rejects.toThrow(/not found/);
	});

	it("sends its $TRACEPARENT with the open, so the server's span goes under it", async () => {
		servers.push(await startServer({ port: 0 }));
		const parent = "00-0123456789abcdef0123456789abcdef-0011223344556677-01";
		const sent: (string | null)[] = [];
		const realFetch = globalThis.fetch;
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation((input, init) => {
				if (String(input).endsWith("/api/reviews")) {
					sent.push(new Headers(init?.headers).get("traceparent"));
				}
				return realFetch(input, init);
			});
		const saved = process.env.TRACEPARENT;
		try {
			for (const value of [parent, undefined, "nonsense"]) {
				if (value === undefined) delete process.env.TRACEPARENT;
				else process.env.TRACEPARENT = value;
				await runClient({ pr: pr.arg, cwd: process.cwd() }, { out: () => {} });
			}
		} finally {
			spy.mockRestore();
			if (saved === undefined) delete process.env.TRACEPARENT;
			else process.env.TRACEPARENT = saved;
		}
		expect(sent).toEqual([parent, null, null]);
	});
});
