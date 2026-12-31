import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quietFor } from "../../test/sleep";
import { type BackgroundStart, mcpWarmMs, startServer } from "./serve";
import { accessKey, readLiveServerState } from "./serverState";
import { AutoAnalysis } from "./triage/auto";
import { BUILD } from "./version";

describe("startServer", () => {
	let dir: string;
	const saved = {
		state: process.env.XDG_STATE_HOME,
		config: process.env.XDG_CONFIG_HOME,
	};
	const closers: (() => Promise<void>)[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-serve-"));
		process.env.XDG_STATE_HOME = join(dir, "state");
		process.env.XDG_CONFIG_HOME = join(dir, "config");
	});
	afterEach(async () => {
		await Promise.all(closers.splice(0).map((c) => c()));
		process.env.XDG_STATE_HOME = saved.state;
		process.env.XDG_CONFIG_HOME = saved.config;
		rmSync(dir, { recursive: true, force: true });
	});

	const start = async (opts: Parameters<typeof startServer>[0] = {}) => {
		const s = await startServer({ port: 0, ...opts });
		closers.push(s.close);
		return s;
	};

	it("listens, records itself in server.json, and removes it on close", async () => {
		const s = await start();
		expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(s.key).toBeNull();
		const state = await readLiveServerState();
		expect(state).toMatchObject({
			url: s.url,
			host: "127.0.0.1",
			pid: process.pid,
			version: BUILD,
		});
		expect(state?.port).toBe(Number(new URL(s.url).port));
		// The build alone: the boot id is the process's, never on disk.
		expect(state?.version).toEqual(BUILD);
		const res = await fetch(`${s.url}/api/version`);
		// This build, and which crb process answers (CAR-177).
		const { boot, ...build } = (await res.json()) as typeof BUILD & {
			boot: unknown;
		};
		expect(build).toEqual(BUILD);
		expect(boot).toEqual(expect.stringMatching(/./));
		await s.close();
		expect(await readLiveServerState()).toBeNull();
	});

	it("a taken port fails and leaves the running server's file alone", async () => {
		const first = await start();
		const port = Number(new URL(first.url).port);
		await expect(start({ port })).rejects.toThrow(
			`Port ${port} on 127.0.0.1 is already in use`,
		);
		expect((await readLiveServerState())?.url).toBe(first.url);
	});

	it("beyond loopback, needs the stable key; --new-key rotates it", async () => {
		const key = await accessKey();
		const s = await start({ host: "0.0.0.0" });
		expect(s.key).toBe(key);
		const port = new URL(s.url).port;
		const bare = await fetch(`http://127.0.0.1:${port}/api/version`);
		expect(bare.status).toBe(401);
		const keyed = await fetch(
			`http://127.0.0.1:${port}/api/version?key=${key}`,
		);
		expect(keyed.status).toBe(200);
		await s.close();
		const again = await start({ host: "0.0.0.0", newKey: true });
		expect(again.key).not.toBe(key);
		expect(await accessKey()).toBe(again.key);
	});

	it("--new-key on a taken port keeps the key the running server checks", async () => {
		const first = await start({ host: "0.0.0.0" });
		const port = Number(new URL(first.url).port);
		await expect(
			start({ host: "0.0.0.0", port, newKey: true }),
		).rejects.toThrow(/already in use/);
		expect(await accessKey()).toBe(first.key);
		const keyed = await fetch(
			`http://127.0.0.1:${port}/api/version?key=${first.key}`,
		);
		expect(keyed.status).toBe(200);
	});

	it("behind a public URL: keyed on loopback too, and records it", async () => {
		const { updateConfig } = await import("./config");
		const publicUrl = "https://box.tail0.ts.net:8443";
		await updateConfig((c) => ({ ...c, serve: { ...c.serve, publicUrl } }));
		const logged: string[] = [];
		const s = await start({ log: (m) => logged.push(m) });
		expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(s.publicUrl).toBe(publicUrl);
		// Its links lead to the proxy, which serves config's port, not this one.
		expect(logged).toEqual([
			"serve.publicUrl is for port 4747; links from this server (port 0) may open another",
		]);
		expect(s.key).toBe(await accessKey());
		expect(await readLiveServerState()).toMatchObject({
			url: s.url,
			keyed: true,
			publicUrl,
		});
		expect((await fetch(`${s.url}/api/version`)).status).toBe(401);
		const keyed = await fetch(`${s.url}/api/version?key=${s.key}`);
		expect(keyed.status).toBe(200);
	});

	it("takes host and port from config.json", async () => {
		// A free port, then let go of it.
		const port = await new Promise<number>((done) => {
			const probe = createServer().listen(0, "127.0.0.1", () => {
				const address = probe.address();
				probe.close(() =>
					done(typeof address === "object" && address ? address.port : 0),
				);
			});
		});
		const { updateConfig } = await import("./config");
		await updateConfig((c) => ({ ...c, serve: { host: "127.0.0.1", port } }));
		const s = await startServer({});
		closers.push(s.close);
		expect(s.url).toBe(`http://127.0.0.1:${port}`);
	});

	/*
	 * What starts once it listens (CAR-433): each from the next turn of the
	 * loop, on its own; close() lets none start after it and stops every
	 * one that started. Fakes record what ran.
	 */
	it("starts the automatic analysis's poll and stops it on close; under the test harness its hook polls instead", async () => {
		const begun = vi.spyOn(AutoAnalysis.prototype, "start");
		const stopped = vi.spyOn(AutoAnalysis.prototype, "stop");
		const polled = vi
			.spyOn(AutoAnalysis.prototype, "poll")
			.mockResolvedValue(undefined);
		const token = "0123456789abcdef0123456789abcdef";
		const hook = (s: { url: string }) =>
			fetch(`${s.url}/api/_test/auto-poll`, {
				method: "POST",
				headers: { "x-crb-test-hook": token },
			});
		try {
			const s = await start();
			await s.background;
			expect(begun).toHaveBeenCalledTimes(1);
			expect((await hook(s)).status).toBe(404);
			expect(polled).not.toHaveBeenCalled();
			await s.close();
			expect(stopped).toHaveBeenCalledTimes(1);

			process.env.CRB_TEST_HOOKS = token;
			const t = await start();
			await t.background;
			expect(begun).toHaveBeenCalledTimes(1);
			expect((await hook(t)).status).toBe(200);
			expect(polled).toHaveBeenCalledTimes(1);
		} finally {
			delete process.env.CRB_TEST_HOOKS;
			vi.restoreAllMocks();
		}
	});

	it("serves the overview settings: on only with an agent; the backlog is a 409 while it is off", async () => {
		const s = await start();
		const call = async (method: string, path = "", body?: unknown) => {
			const res = await fetch(`${s.url}/api/overview-settings${path}`, {
				method,
				...(body
					? {
							headers: { "content-type": "application/json" },
							body: JSON.stringify(body),
						}
					: {}),
			});
			return { status: res.status, ...((await res.json()) as object) };
		};
		expect(await call("GET")).toMatchObject({
			status: 200,
			auto: false,
			agent: false,
		});
		expect(await call("GET", "/backlog")).toEqual({
			status: 200,
			backlog: null,
		});
		expect(await call("PUT", "", { auto: true })).toEqual({
			status: 400,
			error: "No agent is configured",
		});
		expect(await call("POST", "/backlog")).toEqual({
			status: 409,
			error: "Automatic analysis is off",
		});
		const config = join(dir, "config", "carbonless");
		mkdirSync(config, { recursive: true });
		writeFileSync(
			join(config, "config.json"),
			JSON.stringify({ agent: { command: "claude-agent-acp" } }),
		);
		// No repo on Home: nothing to count.
		expect(await call("PUT", "", { auto: true })).toMatchObject({
			status: 200,
			auto: true,
			agent: true,
		});
		expect(await call("GET", "/backlog")).toEqual({
			status: 200,
			backlog: { waiting: 0, counting: false, error: null },
		});
		const note = join(dir, "state", "carbonless", "triage-auto.json");
		expect(existsSync(note)).toBe(true);
		expect(await call("PUT", "", { auto: false })).toMatchObject({
			auto: false,
		});
		expect(existsSync(note)).toBe(false);
	});

	describe("background starts", () => {
		interface Fake {
			start: BackgroundStart;
			loads: number;
			starts: number;
			stops: number;
		}
		const fake = (
			name: string,
			how: {
				load?: () => Promise<void>;
				start?: () => void;
			} = {},
		): Fake => {
			const f: Fake = {
				loads: 0,
				starts: 0,
				stops: 0,
				start: {
					name,
					load: async () => {
						f.loads++;
						await how.load?.();
						return () => {
							f.starts++;
							how.start?.();
							return () => {
								f.stops++;
							};
						};
					},
				},
			};
			return f;
		};
		const noWarmUp = { afterMs: null, load: async () => {} };

		it("closed before the next turn of the loop: none starts, nor the MCP warm-up", async () => {
			const a = fake("a");
			const b = fake("b");
			const warm = vi.fn(async () => {});
			const s = await start({
				background: [a.start, b.start],
				mcpWarmUp: { afterMs: 0, load: warm },
			});
			await s.close();
			await s.background;
			await quietFor(100, "a background start or the warm-up after close");
			expect([a.loads, b.loads, a.starts, b.starts]).toEqual([0, 0, 0, 0]);
			expect(warm).not.toHaveBeenCalled();
		});

		it("closed while one loads: what started stops, the one loading and the rest never start", async () => {
			let release: () => void = () => {};
			const held = new Promise<void>((done) => {
				release = done;
			});
			const a = fake("a");
			const b = fake("b", { load: () => held });
			const c = fake("c");
			const s = await start({
				background: [a.start, b.start, c.start],
				mcpWarmUp: noWarmUp,
			});
			await expect.poll(() => b.loads).toBe(1);
			const closing = s.close();
			release();
			await closing;
			expect([a.starts, a.stops]).toEqual([1, 1]);
			expect(b.starts).toBe(0);
			expect(c.loads).toBe(0);
		});

		it("closed once they started: each stops once", async () => {
			const a = fake("a");
			const b = fake("b");
			const s = await start({
				background: [a.start, b.start],
				mcpWarmUp: noWarmUp,
			});
			await s.background;
			expect([a.starts, b.starts]).toEqual([1, 1]);
			await s.close();
			await s.close();
			expect([a.stops, b.stops]).toEqual([1, 1]);
		});

		it("one that fails is logged; the others still start and stop", async () => {
			const logs: string[] = [];
			const a = fake("a", {
				load: async () => {
					throw new Error("no module");
				},
			});
			const b = fake("b", {
				start: () => {
					throw new Error("no timer");
				},
			});
			const c = fake("c");
			const s = await start({
				background: [a.start, b.start, c.start],
				mcpWarmUp: noWarmUp,
				log: (m) => logs.push(m),
			});
			await s.background;
			expect(logs).toContain("a failed to start: no module");
			expect(logs).toContain("b failed to start: no timer");
			expect(c.starts).toBe(1);
			await s.close();
			expect(c.stops).toBe(1);
		});

		it("logs a failed MCP warm-up", async () => {
			const logs: string[] = [];
			await start({
				background: [],
				mcpWarmUp: {
					afterMs: 0,
					load: async () => {
						throw new Error("SDK missing");
					},
				},
				log: (m) => logs.push(m),
			});
			await expect
				.poll(() => logs)
				.toContain("mcp warm-up failed: SDK missing");
		});

		it("takes the warm-up's delay from the environment", () => {
			expect(mcpWarmMs(undefined)).toBe(10_000);
			expect(mcpWarmMs("off")).toBeNull();
			expect(mcpWarmMs("250")).toBe(250);
			expect(mcpWarmMs("soon")).toBe(10_000);
		});
	});
});

describe("selfMcp", () => {
	it("is the bound address (loopback for a wildcard), with the key apart from the URL", async () => {
		const { selfMcp } = await import("./serve.js");
		expect(selfMcp("127.0.0.1", 4800, null)).toEqual({
			url: "http://127.0.0.1:4800/mcp",
			key: null,
		});
		expect(selfMcp("0.0.0.0", 4800, "k").url).toBe("http://127.0.0.1:4800/mcp");
		expect(selfMcp("::", 4800, "k").url).toBe("http://127.0.0.1:4800/mcp");
		expect(selfMcp("100.64.0.1", 4800, "k")).toEqual({
			url: "http://100.64.0.1:4800/mcp",
			key: "k",
		});
		expect(selfMcp("::1", 4800, null).url).toBe("http://[::1]:4800/mcp");
	});
});
