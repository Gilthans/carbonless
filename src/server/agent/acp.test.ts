import { spawn as spawnChild } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type {
	RequestPermissionRequest,
	SessionUpdate,
} from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerToken } from "../../../scripts/owner.mjs";
import {
	type AcpScenario,
	acpLog,
	acpPids,
	FAKE_ACP_BIN,
	releaseAcp,
	writeAcpScenario,
} from "../../../test/fake-acp/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { AGENT_ENV_MASK } from "../../shared/agent.js";
import { serverShutdownSteps } from "../serve.js";
import { runShutdown } from "../shutdown.js";
import { killTreesSync, killWindowsTree, TreeWatch } from "../winTree.js";
import {
	AcpAgent,
	type AcpSpawn,
	AgentStartError,
	agentEnv,
	checkAgent,
	killAgents,
	killHelpers,
	liveAgents,
	redactSecrets,
	StderrTail,
	stderrForPage,
	turnError,
} from "./acp.js";

// spawn as it is, watched: a start stopped in time spawns nothing.
const spawned = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:child_process", async (original) => {
	const actual = await original<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: ((...args: Parameters<typeof actual.spawn>) => {
			spawned.count++;
			return actual.spawn(...args);
		}) as typeof actual.spawn,
	};
});

// killWindowsTree watched: a Windows stop takes the whole tree through it
// (CAR-359), not a bare taskkill. The sweep itself is winTree.test's: here
// it is a plain taskkill /t, its sweep already done, unless a test asks for
// the real tree kill (`winTree.real`; one per stop path).
const winTree = vi.hoisted(() => ({ real: false }));
vi.mock("../winTree.js", async (original) => {
	const actual = await original<typeof import("../winTree.js")>();
	const { spawnSync } = await import("node:child_process");
	return {
		...actual,
		// Watched, run as they are: how many blocking looks crb's way out takes.
		killTreesSync: vi.fn(actual.killTreesSync),
		killWindowsTree: vi.fn(
			(...args: Parameters<typeof actual.killWindowsTree>) => {
				if (winTree.real) return actual.killWindowsTree(...args);
				const [child] = args;
				if (child.pid === undefined || child.exitCode !== null)
					return { killed: true, swept: Promise.resolve() };
				const r = spawnSync(
					"taskkill",
					["/pid", String(child.pid), "/t", "/f"],
					{ stdio: "ignore", windowsHide: true },
				);
				return { killed: !r.error, swept: Promise.resolve() };
			},
		),
	};
});

/** Runs `test` with the real tree kill (and its sweep) on Windows. */
async function realTreeKill<T>(test: () => Promise<T>): Promise<T> {
	winTree.real = true;
	try {
		return await test();
	} finally {
		winTree.real = false;
	}
}

// Real agent processes (node + the SDK): see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

let dir: string;
let scenarioPath: string;
let logPath: string;
const agents: AcpAgent[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-acp-"));
	logPath = join(dir, "acp.log");
});
/** Every stop's sweep (onSweep): none runs on into the next test. */
const sweeps: Promise<void>[] = [];
const allSwept = () => Promise.all(sweeps.splice(0)).then(() => {});
// Its own timeout: close, the sweeps and the 20 s wait below, with room
// left for the wait's pid message (never a bare "Hook timed out").
afterEach(async () => {
	const pids = () => acpPids(logPath, join(dir, "check.log"));
	// The first failure is the one reported: a pid left running, never
	// the rm's EPERM it then causes.
	let failure: unknown = null;
	try {
		await Promise.all(agents.splice(0).map((a) => a.close()));
		await allSwept();
		// Windows won't remove a directory a process still runs in, and a
		// stop through the stand-in tree kill (a plain taskkill /t, its
		// sweep "done" at once) doesn't wait for the agent's own processes
		// to go (CAR-530: a layer, run in `dir`, still dying). Each one the
		// fakes logged is waited for: one left running fails here by its pid.
		await vi.waitFor(
			() => {
				for (const pid of pids())
					expect(alive(pid), `fake agent process ${pid} alive`).toBe(false);
			},
			{ timeout: 20_000, interval: 50 },
		);
	} catch (error) {
		failure = error;
		// Nothing left running into the next test.
		for (const pid of pids()) {
			try {
				process.kill(pid);
			} catch {
				// Gone.
			}
		}
	}
	// The rm retries a moment, for the handles Windows releases just after
	// a process is gone.
	try {
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	} catch (error) {
		failure ??= error;
	}
	if (failure !== null) throw failure;
}, 60_000);

const scenario = (s: Partial<AcpScenario> = {}) => {
	scenarioPath = writeAcpScenario(dir, {
		agent: { name: "fake-acp", version: "1.2.3" },
		...s,
	});
};

interface Seen {
	updates: SessionUpdate[];
	permissions: RequestPermissionRequest[];
	exits: Array<[number | null, string | null]>;
}

function options(over: Partial<AcpSpawn> = {}): AcpSpawn & { seen: Seen } {
	const seen: Seen = { updates: [], permissions: [], exits: [] };
	return {
		seen,
		command: "claude-agent-acp",
		args: [],
		env: agentEnv({
			PATH: `${FAKE_ACP_BIN}${delimiter}${process.env.PATH}`,
			CRB_FAKE_ACP: scenarioPath,
			CRB_FAKE_ACP_LOG: logPath,
		}),
		cwd: dir,
		stderrFile: join(dir, "agent.stderr.log"),
		onUpdate: (u) => seen.updates.push(u),
		onPermission: (req) => {
			seen.permissions.push(req);
			return { outcome: { outcome: "selected", optionId: "allow" } };
		},
		onExit: (code, signal) => seen.exits.push([code, signal]),
		onSweep: (swept) => sweeps.push(swept),
		...over,
	};
}

async function spawn(over: Partial<AcpSpawn> = {}) {
	const opts = options(over);
	const agent = await AcpAgent.spawn(opts);
	agents.push(agent);
	return { agent, seen: opts.seen };
}

const text = (t: string) => [{ type: "text" as const, text: t }];
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const methodsLogged = () => acpLog(logPath).map((e) => e.method);

describe("AcpAgent", () => {
	it("spawn + initialize + session/new reports the agent's name", async () => {
		scenario();
		const { agent } = await spawn();
		expect(agent.info).toEqual({ name: "fake-acp", version: "1.2.3" });
		expect(methodsLogged()).toEqual(["spawn", "initialize", "session/new"]);
		const [spawned, init, session] = acpLog(logPath);
		expect(spawned?.params).toMatchObject({ cwd: dir });
		expect(init?.params).toMatchObject({
			protocolVersion: 1,
			clientInfo: { name: "carbonless" },
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
		});
		expect(session?.params).toEqual({ cwd: dir, mcpServers: [] });
	});

	it("session/new carries crb's MCP server over http when the agent advertises it (the key in the URL, the secret as a header)", async () => {
		scenario();
		const { agent } = await spawn({
			mcp: {
				url: "http://127.0.0.1:4800/mcp",
				key: "k3y",
				headers: [{ name: "X-Crb-Spawn", value: "s3cret" }],
			},
		});
		expect(agent.alive).toBe(true);
		const session = acpLog(logPath).find((e) => e.method === "session/new");
		expect(session?.params).toEqual({
			cwd: dir,
			mcpServers: [
				{
					type: "http",
					name: "crb",
					url: "http://127.0.0.1:4800/mcp?key=k3y",
					headers: [{ name: "X-Crb-Spawn", value: "s3cret" }],
				},
			],
		});
	});

	it("without http, the stdio bridge: crb's own command with --url and no secret in argv; the key and headers in its env", async () => {
		scenario({ mcpHttp: false });
		const { agent } = await spawn({
			mcp: {
				url: "http://127.0.0.1:4800/mcp",
				key: "k3y",
				headers: [{ name: "X-Crb-Spawn", value: "s3cret" }],
			},
			bridge: { command: "/usr/bin/node", args: ["/crb/cli.js", "mcp-bridge"] },
		});
		expect(agent.alive).toBe(true);
		const session = acpLog(logPath).find((e) => e.method === "session/new");
		const servers =
			(session?.params as { mcpServers: unknown[] } | undefined)?.mcpServers ??
			[];
		expect(servers).toEqual([
			{
				name: "crb",
				command: "/usr/bin/node",
				args: [
					"/crb/cli.js",
					"mcp-bridge",
					"--url",
					"http://127.0.0.1:4800/mcp",
				],
				env: [
					{ name: "CRB_MCP_KEY", value: "k3y" },
					{
						name: "CRB_MCP_HEADERS",
						value: '[{"name":"X-Crb-Spawn","value":"s3cret"}]',
					},
				],
			},
		]);
		expect(JSON.stringify((servers[0] as { args: string[] }).args)).not.toMatch(
			/k3y|s3cret/,
		);
	});

	it("args reach the agent as given, shell metacharacters too (a Windows .cmd shim runs through cmd.exe)", async () => {
		scenario();
		const args = [
			"two words",
			'a "quoted" arg',
			"100%PATH%",
			"a&echo injected",
			"^caret",
			"<in> | out",
			"!bang!",
			"trailing\\",
			"",
		];
		await spawn({ args });
		expect(acpLog(logPath)[0]?.params).toMatchObject({ argv: args });
	});

	it("a prompt streams chunks and stops end_turn", async () => {
		scenario({ answers: [{ text: "Two writers race.", chunks: 3 }] });
		const { agent, seen } = await spawn();
		const reply = await agent.prompt(text("why?"));
		expect(reply).toEqual({ text: "Two writers race.", stop: "end_turn" });
		const chunks = seen.updates.filter(
			(u) => u.sessionUpdate === "agent_message_chunk",
		);
		expect(chunks).toHaveLength(3);
	});

	it("permission requests reach onPermission and the response is logged", async () => {
		scenario({
			requests: [
				{ kind: "execute", title: "node -e 1", rawInput: { command: "node" } },
			],
		});
		const { agent, seen } = await spawn();
		await agent.prompt(text("run it"));
		expect(seen.permissions.map((p) => p.toolCall.kind)).toEqual(["execute"]);
		expect(
			seen.updates.some(
				(u) => u.sessionUpdate === "tool_call" && u.title === "node -e 1",
			),
		).toBe(true);
		const logged = acpLog(logPath).find(
			(e) => e.method === "session/request_permission",
		);
		expect(logged?.response).toEqual({
			outcome: { outcome: "selected", optionId: "allow" },
		});
	});

	it("initializeError → AgentStartError exited with the stderr", async () => {
		scenario({ initializeError: "Please log in: run claude /login" });
		const failure = await AcpAgent.spawn(options()).catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(AgentStartError);
		expect(failure).toMatchObject({ reason: "exited" });
		expect((failure as AgentStartError).stderr).toContain("Please log in");
		expect((failure as AgentStartError).message).toContain("code 1");
		expect(readFileSync(join(dir, "agent.stderr.log"), "utf8")).toContain(
			"Please log in",
		);
	});

	it("a stderr log that can't be opened is dropped, the agent still runs", async () => {
		scenario();
		// A directory: opening it for append fails (EISDIR).
		const { agent } = await spawn({ stderrFile: dir });
		expect((await agent.prompt(text("hi"))).text).toBe("ok");
	});

	it("ENOENT → not-found", async () => {
		scenario();
		const failure = await AcpAgent.spawn(
			options({ command: "crb-no-such-agent" }),
		).catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(AgentStartError);
		expect(failure).toMatchObject({ reason: "not-found" });
	});

	it("crashOnPrompt → stop error with the text so far", async () => {
		scenario({
			crashOnPrompt: true,
			answers: [{ text: "partial and the rest", chunks: 2 }],
		});
		const { agent, seen } = await spawn();
		const reply = await agent.prompt(text("go"));
		expect(reply.stop).toBe("error");
		expect(reply.text).toBe("partial an");
		// The exit says why (the runner's error), not the broken connection.
		expect(reply.error).toBeUndefined();
		await vi.waitFor(() => expect(seen.exits).toEqual([[70, null]]), {
			timeout: 20_000,
		});
	});

	it("a prompt that fails carries the agent's reason, sanitised and capped", async () => {
		scenario({
			answers: [
				{
					text: "half",
					stop: "error",
					error: `Rate limited\u0000\n\tby the API ${"x".repeat(600)}`,
				},
			],
		});
		const { agent } = await spawn();
		const reply = await agent.prompt(text("go"));
		expect(reply.stop).toBe("error");
		expect(reply.text).toBe("half");
		expect(reply.error).toMatch(
			/^Internal error: Rate limited by the API x+…$/,
		);
		expect(reply.error?.length).toBeLessThanOrEqual(300);
		expect(agent.alive).toBe(true);
	});

	// Each kind of secret the runner masks (CAR-346): a config env value,
	// crb's key raw and URL-encoded, the spawn's own secret.
	const KEY = "crb+key/0123456789=";
	const SECRETS = {
		env: "sk-ant-api03-abcdefgh",
		key: KEY,
		encoded: encodeURIComponent(KEY),
		spawn: "Zm9vYmFyYmF6cXV4LXNwYXduLXNlY3JldC0wMTIzNDU2",
	};
	const CUTS = {
		CSI: "\u001b[0m",
		OSC: "\u001b]8;;\u0007",
		ZWSP: "\u200b",
		NUL: "\u0000",
	};
	const split = (cut: string) =>
		Object.entries(SECRETS)
			.map(([name, v]) => `${name}=${v.slice(0, 6)}${cut}${v.slice(6)}`)
			.join(" ");
	const leaks = (text: string) =>
		Object.values(SECRETS).filter((v) =>
			[v.slice(0, 6), v.slice(6)].some((part) => text.includes(part)),
		);

	for (const [name, cut] of Object.entries(CUTS)) {
		it(`a turn error masks a secret split by ${name} (CAR-346)`, async () => {
			scenario({ answers: [{ text: "", stop: "error", error: split(cut) }] });
			const { agent } = await spawn({ secrets: Object.values(SECRETS) });
			const reply = await agent.prompt(text("go"));
			expect(reply.error).toBe(
				`Internal error: ${Object.keys(SECRETS)
					.map((k) => `${k}=${AGENT_ENV_MASK}`)
					.join(" ")}`,
			);
			expect(leaks(reply.error ?? "")).toEqual([]);
		});

		it(`a protocol error masks a secret split by ${name} (CAR-346)`, async () => {
			scenario({ sessionNewError: split(cut) });
			const failure = await AcpAgent.spawn(
				options({ secrets: Object.values(SECRETS) }),
			).catch((e: unknown) => e);
			expect(failure).toBeInstanceOf(AgentStartError);
			expect(failure).toMatchObject({ reason: "protocol" });
			const message = (failure as AgentStartError).message;
			expect(message).toContain(
				Object.keys(SECRETS)
					.map((k) => `${k}=${AGENT_ENV_MASK}`)
					.join(" "),
			);
			expect(leaks(message)).toEqual([]);
		});
	}

	// Default-ignorable characters the page draws as nothing (review N1).
	const IGNORABLES = {
		SHY: "\u00ad",
		CGJ: "\u034f",
		ALM: "\u061c",
		HF: "\u115f",
		KIV: "\u17b4",
		MVS: "\u180e",
		FVS: "\u180b",
		HWF: "\uffa0",
		VS1: "\ufe00",
		VS16: "\ufe0f",
		VS17: "\u{e0100}",
	};
	const ignorableSplits = Object.values(IGNORABLES)
		.map((cut) => split(cut))
		.join(" ");

	it("a turn error masks a secret split by a default-ignorable character (CAR-346, N1)", async () => {
		scenario({
			answers: [{ text: "", stop: "error", error: ignorableSplits }],
		});
		const { agent } = await spawn({ secrets: Object.values(SECRETS) });
		const reply = await agent.prompt(text("go"));
		expect(reply.error).toContain(`env=${AGENT_ENV_MASK}`);
		expect(leaks(reply.error ?? "")).toEqual([]);
	});

	it("a protocol error masks a secret split by a default-ignorable character, and a \\r is a space (CAR-346, N1, N2)", async () => {
		scenario({ sessionNewError: `Rate limited\r: details ${ignorableSplits}` });
		const failure = await AcpAgent.spawn(
			options({ secrets: Object.values(SECRETS) }),
		).catch((e: unknown) => e);
		const message = (failure as AgentStartError).message;
		expect(message).toMatch(
			/^The agent answered with an error: Rate limited : details env=/,
		);
		expect(leaks(message)).toEqual([]);
	});

	it("a turn error keeps the text before a \\r: it is a space (CAR-346, N2)", async () => {
		scenario({
			answers: [{ text: "", stop: "error", error: "Rate limited\r: details" }],
		});
		const { agent } = await spawn();
		const reply = await agent.prompt(text("go"));
		expect(reply.error).toBe("Internal error: Rate limited : details");
	});

	it('an agent that names itself "" is known by its command\'s name', async () => {
		scenario({ agent: { name: "", version: "2.0.0" } });
		const { agent } = await spawn({
			command: join(FAKE_ACP_BIN, "claude-agent-acp"),
		});
		expect(agent.info).toEqual({ name: "claude-agent-acp", version: "2.0.0" });
	});

	it("cancel → stop cancelled", async () => {
		scenario({
			hold: ["prompt"],
			answers: [{ text: "first second", chunks: 2 }],
		});
		const { agent, seen } = await spawn();
		const turn = agent.prompt(text("go"));
		await vi.waitFor(
			() =>
				expect(
					seen.updates.some((u) => u.sessionUpdate === "agent_message_chunk"),
				).toBe(true),
			{ timeout: 20_000, interval: 20 },
		);
		await agent.cancel();
		expect(await turn).toEqual({ text: "first ", stop: "cancelled" });
		expect(methodsLogged()).toContain("session/cancel");
	});

	it("reports available commands sent before any turn", async () => {
		scenario({ commands: [{ name: "rereview", description: "d" }] });
		const got: unknown[] = [];
		let started: Promise<unknown> = Promise.resolve();
		const listed = new Promise<void>((resolve) => {
			started = spawn({
				onCommands: (c) => {
					got.push(c);
					resolve();
				},
			});
		});
		await listed;
		// Started too, so afterEach closes it (on Windows the start also
		// waits for the tree's snapshot, CAR-411).
		await started;
		expect(got).toEqual([[{ name: "rereview", description: "d" }]]);
		expect(methodsLogged()).not.toContain("session/prompt");
	});

	it("reports a list sent between turns, once, and not as a turn's update", async () => {
		scenario({
			commandsLater: {
				afterPrompt: 1,
				commands: [{ name: "later", description: "d" }],
			},
		});
		const got: unknown[] = [];
		let arrived: () => void = () => {};
		const later = new Promise<void>((r) => {
			arrived = r;
		});
		const { agent, seen } = await spawn({
			onCommands: (c) => {
				got.push(c);
				arrived();
			},
		});
		await agent.prompt(text("one"));
		await later;
		expect(methodsLogged().filter((m) => m === "session/prompt")).toHaveLength(
			1,
		);
		expect(got).toEqual([[{ name: "later", description: "d" }]]);
		// The queued update drains into the next turn: still reported once.
		await agent.prompt(text("two"));
		expect(got).toHaveLength(1);
		expect(
			seen.updates.filter(
				(u) => u.sessionUpdate === "available_commands_update",
			),
		).toEqual([]);
	});

	it("close kills the process", async () => {
		scenario({ hold: ["prompt"] });
		const { agent, seen } = await spawn();
		const pid = acpLog(logPath)[0]?.pid as number;
		const turn = agent.prompt(text("go"));
		await agent.close();
		expect(() => process.kill(pid, 0)).toThrow();
		expect(seen.exits).toHaveLength(1);
		expect((await turn).stop).toBe("error");
		releaseAcp(scenarioPath, "prompt");
	});

	it("close kills the agent's own processes (Windows: through killWindowsTree, its sweep given to onSweep)", () =>
		realTreeKill(async () => {
			scenario({ child: true });
			const { agent } = await spawn();
			const child = acpLog(logPath).find((e) => e.method === "child")
				?.params as {
				pid: number;
			};
			expect(alive(child.pid)).toBe(true);
			const kills = vi.mocked(killWindowsTree);
			kills.mockClear();
			await agent.close();
			expect(sweeps.length).toBeGreaterThan(0);
			await allSwept();
			await vi.waitFor(() => expect(alive(child.pid)).toBe(false), {
				timeout: 20_000,
				interval: 20,
			});
			if (process.platform === "win32") {
				// The checked tree kill (CAR-359, CAR-499), run as crb's child:
				// never a bare taskkill /t.
				expect(kills).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						since: expect.any(Number),
						bornBy: expect.any(Number),
					}),
					expect.not.objectContaining({ detached: true }),
				);
			}
		}));

	it("killAgents (crb's shutdown, CAR-601) kills the agent and its own processes now, in one look on Windows, and the exit looks for it no more", () =>
		realTreeKill(async () => {
			scenario({ child: true });
			const { agent, seen } = await spawn();
			const child = acpLog(logPath).find((e) => e.method === "child")
				?.params as { pid: number };
			expect(alive(child.pid)).toBe(true);
			const looks = vi.mocked(killTreesSync);
			looks.mockClear();
			expect(liveAgents()).toBe(1);
			killAgents();
			// Forgotten at once: crb's exit, right after, has nothing to look for.
			expect(liveAgents()).toBe(0);
			killAgents();
			expect(looks).toHaveBeenCalledTimes(process.platform === "win32" ? 1 : 0);
			await vi.waitFor(() => expect(seen.exits).toHaveLength(1), {
				timeout: 20_000,
				interval: 20,
			});
			await vi.waitFor(() => expect(alive(child.pid)).toBe(false), {
				timeout: 20_000,
				interval: 20,
			});
			// Its close after finds it gone.
			await agent.close();
		}));

	it("a hung agent at crb's shutdown (CAR-601): the reviews' close is cut at its cap, then stop helpers kills it and its own processes", () =>
		realTreeKill(async () => {
			scenario({ child: true });
			const { agent, seen } = await spawn();
			const child = acpLog(logPath).find((e) => e.method === "child")
				?.params as { pid: number };
			const timings = await runShutdown(
				serverShutdownSteps({
					stopBackground: async () => {},
					closeListener: async () => {},
					// Its close never ends.
					closeSessions: () => new Promise<void>(() => {}),
					writesSettled: async () => {},
					killHelpers,
					caps: { sessions: 0 },
				}),
			);
			expect(timings.map((t) => [t.name, t.cut])).toEqual([
				["stop background", false],
				["close listener", false],
				["close sessions", true],
				["flush writes", false],
				["stop helpers", false],
			]);
			await vi.waitFor(() => expect(seen.exits).toHaveLength(1), {
				timeout: 20_000,
				interval: 20,
			});
			await vi.waitFor(() => expect(alive(child.pid)).toBe(false), {
				timeout: 20_000,
				interval: 20,
			});
			await agent.close();
		}));

	it("a start stopped mid-handshake kills the agent's own processes (Windows: through killWindowsTree, its sweep given to onSweep)", () =>
		realTreeKill(async () => {
			scenario({ child: true, hold: ["initialize"] });
			const controller = new AbortController();
			const kills = vi.mocked(killWindowsTree);
			kills.mockClear();
			const starting = AcpAgent.spawn(
				options({ signal: controller.signal }),
			).catch((e: unknown) => e);
			await vi.waitFor(() => expect(methodsLogged()).toContain("initialize"), {
				timeout: 20_000,
				interval: 20,
			});
			const child = acpLog(logPath).find((e) => e.method === "child")
				?.params as { pid: number };
			controller.abort();
			const error = await starting;
			expect((error as AgentStartError).message).toBe("Stopped while starting");
			expect(sweeps.length).toBeGreaterThan(0);
			await allSwept();
			await vi.waitFor(() => expect(alive(child.pid)).toBe(false), {
				timeout: 20_000,
				interval: 20,
			});
			if (process.platform === "win32") {
				expect(kills).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						since: expect.any(Number),
						bornBy: expect.any(Number),
					}),
					expect.not.objectContaining({ detached: true }),
				);
			}
			releaseAcp(scenarioPath, "initialize");
		}));

	it.runIf(process.platform === "win32")(
		"a crash leaves no tool of the agent's running: its exit's sweep goes to onSweep, before onExit (CAR-411)",
		async () => {
			scenario({ crashOnPrompt: true, toolOnPrompt: true });
			let sweptAtExit = -1;
			const { agent, seen } = await spawn({
				onExit: (code, signal) => {
					sweptAtExit = sweeps.length;
					seen.exits.push([code, signal]);
				},
			});
			const tools = () =>
				acpLog(logPath)
					.filter((e) => e.method === "tool")
					.map((e) => (e.params as { pid: number }).pid);
			try {
				const kills = vi.mocked(killWindowsTree);
				kills.mockClear();
				expect((await agent.prompt(text("go"))).stop).toBe("error");
				await vi.waitFor(() => expect(seen.exits).toHaveLength(1), {
					timeout: 20_000,
					interval: 20,
				});
				// crb didn't stop it: no kill, the exit's sweep instead.
				expect(kills).not.toHaveBeenCalled();
				expect(sweptAtExit).toBeGreaterThan(0);
				const [tool] = tools();
				expect(tool).toBeDefined();
				await allSwept();
				await vi.waitFor(() => expect(alive(tool as number)).toBe(false), {
					timeout: 20_000,
					interval: 20,
				});
			} finally {
				for (const pid of tools()) {
					try {
						process.kill(pid);
					} catch {
						// Gone.
					}
				}
			}
		},
	);

	it.runIf(process.platform === "win32")(
		"a process spawned during session/new and still alive at the first turn is in the crash sweep's members (CAR-411)",
		async () => {
			scenario({ layerOnSessionNew: true });
			const { agent } = await spawn();
			const layer = acpLog(logPath).find((e) => e.method === "layer")
				?.params as { pid: number };
			expect(alive(layer.pid)).toBe(true);
			expect((await agent.prompt(text("go"))).stop).toBe("end_turn");
			// The turn's look, done (whether or not the start's saw it).
			expect(await agent.treeMembers()).toContain(layer.pid);
		},
	);

	it.runIf(process.platform === "win32")(
		"every turn takes a look at the tree, and doesn't wait for it (CAR-411)",
		async () => {
			scenario();
			const { agent } = await spawn();
			const learn = vi
				.spyOn(TreeWatch.prototype, "learn")
				.mockReturnValue(new Promise<void>(() => {}));
			try {
				expect((await agent.prompt(text("one"))).stop).toBe("end_turn");
				expect((await agent.prompt(text("two"))).stop).toBe("end_turn");
				expect(learn).toHaveBeenCalledTimes(2);
			} finally {
				learn.mockRestore();
			}
		},
	);

	it.runIf(process.platform === "win32")(
		"KNOWN GAP (CAR-411): a tool under a shell born in a turn after its look, which dies in the crash, is left running",
		async () => {
			scenario({ shellOnPrompt: true, hold: ["shell"] });
			const { agent, seen } = await spawn();
			const tools = () =>
				acpLog(logPath)
					.filter((e) => e.method === "tool")
					.map((e) => (e.params as { pid: number }).pid);
			try {
				const turn = agent.prompt(text("go"));
				await vi.waitFor(
					() => expect(methodsLogged()).toContain("session/prompt"),
					{ timeout: 20_000, interval: 20 },
				);
				// The turn's look is done before the shell is born.
				await agent.treeMembers();
				releaseAcp(scenarioPath, "shell");
				expect((await turn).stop).toBe("error");
				await vi.waitFor(() => expect(seen.exits).toHaveLength(1), {
					timeout: 20_000,
					interval: 20,
				});
				const shell = acpLog(logPath).find((e) => e.method === "shell")
					?.params as { pid: number };
				const [tool] = tools();
				expect(tool).toBeDefined();
				// The shell went with the agent (its job); its pid no look saw.
				await vi.waitFor(() => expect(alive(shell.pid)).toBe(false), {
					timeout: 20_000,
					interval: 20,
				});
				expect(await agent.treeMembers()).not.toContain(shell.pid);
				await allSwept();
				// The gap as it stands: the sweep can't reach the tool. A fix
				// (a job object for the agent's tree) flips this to false.
				expect(alive(tool as number)).toBe(true);
			} finally {
				for (const pid of tools()) {
					try {
						process.kill(pid);
					} catch {
						// Gone.
					}
				}
				// Gone before afterEach removes the dir it runs in.
				await vi.waitFor(
					() => {
						for (const pid of tools()) expect(alive(pid)).toBe(false);
					},
					{ timeout: 20_000, interval: 20 },
				);
			}
		},
	);

	it.runIf(process.platform === "win32")(
		"close doesn't wait for the tree's sweep; onSweep has it (CAR-359)",
		async () => {
			scenario();
			const { agent } = await spawn();
			const kills = vi.mocked(killWindowsTree);
			const real = (
				await vi.importActual<typeof import("../winTree.js")>("../winTree.js")
			).killWindowsTree;
			let release = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			kills.mockImplementationOnce((...args) => {
				const r = real(...args);
				return { ...r, swept: r.swept.then(() => held) };
			});
			try {
				await agent.close();
				let swept = false;
				const all = allSwept().then(() => {
					swept = true;
				});
				await Promise.resolve();
				expect(swept).toBe(false);
				release();
				await all;
				expect(swept).toBe(true);
			} finally {
				release();
			}
		},
	);
});

describe("agentEnv", () => {
	it("drops secrets, keeps HOME and PATH, adds the config's env last", () => {
		const saved = { ...process.env };
		try {
			process.env.GH_TOKEN = "t";
			process.env.AWS_SECRET_ACCESS_KEY = "s";
			process.env.ANTHROPIC_API_KEY = "k";
			process.env.DB_PASSWORD = "p";
			process.env.KEYBOARD_LAYOUT = "us";
			process.env.GIT_DIR = "/elsewhere";
			const env = agentEnv({ CLAUDE_CODE_EXECUTABLE: "/bin/claude" });
			for (const name of [
				"GH_TOKEN",
				"AWS_SECRET_ACCESS_KEY",
				"ANTHROPIC_API_KEY",
				"DB_PASSWORD",
				"GIT_DIR",
			]) {
				expect(env[name]).toBeUndefined();
			}
			expect(env.KEYBOARD_LAYOUT).toBe("us");
			expect(env.HOME).toBe(process.env.HOME);
			expect(env.PATH).toBe(process.env.PATH);
			expect(env.CLAUDE_CODE_EXECUTABLE).toBe("/bin/claude");
		} finally {
			for (const k of Object.keys(process.env))
				if (!(k in saved)) delete process.env[k];
			Object.assign(process.env, saved);
		}
	});
});

describe("agentEnv secret names", () => {
	// Names that look like a key, token, password or credential, in any
	// part (split on `_`, other separators and camelCase).
	const dropped = [
		"GH_TOKEN",
		"GITHUB_TOKEN",
		"CLAUDE_CODE_OAUTH_TOKEN",
		"AWS_SECRET_ACCESS_KEY",
		"AWS_ACCESS_KEY_ID",
		"ANTHROPIC_API_KEY",
		"OPENAI_APIKEY",
		"API_KEY_ID",
		"API_KEYS",
		"STRIPE_KEY_LIVE",
		"DB_PASSWORD",
		"MYSQL_PWD",
		"DB_PASSWD",
		"REDIS_PASS",
		"SSH_PASSPHRASE",
		"GH_PAT",
		"MY_GITHUB_PAT",
		"REGISTRY_AUTH",
		"BASIC_AUTH_HEADER",
		"NPM_CONFIG__AUTH",
		"npm_config__auth",
		"npm_config_//registry.npmjs.org/:_authToken",
		"GOOGLE_APPLICATION_CREDENTIALS",
		"AZURE_CREDENTIAL",
		"DOCKER_CREDS",
		"SESSION_COOKIE",
		"AUTH_COOKIES",
		"DATABASE_URL",
		"DB_URL",
		"SENTRY_DSN",
		"PG_CONNECTION_STRING",
		"SIGNING_PRIVATE_KEY",
		"GITHUBTOKEN",
		"clientSecret",
		"apiKey",
		"ID_JWT",
		"API_BEARER",
		"BW_SESSION",
		"OP_SESSION_my",
	];
	const kept = [
		"HOME",
		"PATH",
		"PWD",
		"OLDPWD",
		"USER",
		"SHELL",
		"LANG",
		"TERM",
		"TMPDIR",
		"KEYBOARD",
		"KEYBOARD_LAYOUT",
		"MONKEY",
		"XKB_DEFAULT_KEYMAP",
		"LESSKEY",
		"XAUTHORITY",
		"AUTHOR_NAME",
		"AUTHOR_EMAIL",
		"PASSENGER_ENV",
		"PATHEXT",
		"NODE_OPTIONS",
		"XDG_SESSION_ID",
		"DBUS_SESSION_BUS_ADDRESS",
		"HTTP_PROXY",
		"URL_BASE",
		"SSH_AUTH_SOCK",
		"KUBECONFIG",
		"NETRC",
		"GNUPGHOME",
		"SALT",
	];

	it("drops every secret-looking name and keeps the rest", () => {
		const saved = { ...process.env };
		try {
			for (const name of [...dropped, ...kept]) process.env[name] = "v";
			const env = agentEnv({});
			expect(dropped.filter((n) => n in env)).toEqual([]);
			expect(kept.filter((n) => !(n in env))).toEqual([]);
		} finally {
			for (const k of Object.keys(process.env))
				if (!(k in saved)) delete process.env[k];
			Object.assign(process.env, saved);
		}
	});

	it("drops a value that is a URL with a password, keeps one without", () => {
		const withPassword = {
			REDIS_URL: "redis://:hunter2@cache:6379/0",
			MONGODB_URI: "mongodb+srv://app:hunter2@cluster0.example.net/db",
			HTTPS_PROXY: "http://me:hunter2@proxy:3128",
		};
		const without = {
			PLAIN_URL: "https://example.com:8443/path@v1",
			USER_ONLY_URL: "ssh://git@example.com/repo.git",
			NOT_A_URL: "a:b@c",
		};
		const saved = { ...process.env };
		try {
			Object.assign(process.env, withPassword, without);
			const env = agentEnv({});
			for (const name of Object.keys(withPassword))
				expect(env[name], name).toBeUndefined();
			for (const [name, value] of Object.entries(without))
				expect(env[name], name).toBe(value);
		} finally {
			for (const k of Object.keys(process.env))
				if (!(k in saved)) delete process.env[k];
			Object.assign(process.env, saved);
		}
	});

	it("the config's own env passes as written, secret names and values too", () => {
		const env = agentEnv({
			CLAUDE_CODE_OAUTH_TOKEN: "t",
			MY_PAT: "p",
			REDIS_URL: "redis://:pw@cache",
		});
		expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("t");
		expect(env.MY_PAT).toBe("p");
		expect(env.REDIS_URL).toBe("redis://:pw@cache");
	});
});

describe("agentEnv PATH", () => {
	it("the config's PATH is the only PATH (Windows names ignore case)", () => {
		const env = agentEnv({ PATH: "/only" });
		const paths = Object.keys(env).filter((k) => k.toUpperCase() === "PATH");
		expect(paths).toEqual(["PATH"]);
		expect(env.PATH).toBe("/only");
	});
});

describe("checkAgent", () => {
	const withFake = async <T>(run: () => Promise<T>) => {
		const saved = {
			PATH: process.env.PATH,
			CRB_FAKE_ACP: process.env.CRB_FAKE_ACP,
		};
		process.env.PATH = `${FAKE_ACP_BIN}${delimiter}${process.env.PATH}`;
		process.env.CRB_FAKE_ACP = scenarioPath;
		try {
			return await run();
		} finally {
			process.env.PATH = saved.PATH;
			if (saved.CRB_FAKE_ACP === undefined) delete process.env.CRB_FAKE_ACP;
			else process.env.CRB_FAKE_ACP = saved.CRB_FAKE_ACP;
		}
	};
	const cfg = (command = "claude-agent-acp") => ({
		command,
		args: [],
		env: {},
		leash: "open" as const,
	});

	it("names the agent", async () => {
		scenario();
		expect(await withFake(() => checkAgent(cfg(), dir))).toEqual({
			ok: true,
			agent: { name: "fake-acp", version: "1.2.3" },
		});
	});

	it("stops the agent it checked, with its own processes (Windows: through killWindowsTree)", () =>
		realTreeKill(async () => {
			scenario({ child: true });
			const kills = vi.mocked(killWindowsTree);
			kills.mockClear();
			const logFile = join(dir, "check.log");
			const saved = process.env.CRB_FAKE_ACP_LOG;
			process.env.CRB_FAKE_ACP_LOG = logFile;
			try {
				await withFake(() =>
					checkAgent(cfg(), dir, undefined, (swept) => sweeps.push(swept)),
				);
			} finally {
				if (saved === undefined) delete process.env.CRB_FAKE_ACP_LOG;
				else process.env.CRB_FAKE_ACP_LOG = saved;
			}
			expect(sweeps.length).toBeGreaterThan(0);
			await allSwept();
			const log = acpLog(logFile);
			const agentPid = log.find((e) => e.method === "spawn")?.pid as number;
			const child = log.find((e) => e.method === "child")?.params as {
				pid: number;
			};
			await vi.waitFor(
				() => {
					expect(alive(agentPid)).toBe(false);
					expect(alive(child.pid)).toBe(false);
				},
				{ timeout: 20_000, interval: 20 },
			);
			if (process.platform === "win32") {
				expect(kills).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						since: expect.any(Number),
						bornBy: expect.any(Number),
					}),
					expect.not.objectContaining({ detached: true }),
				);
			}
		}));

	it("an initialize failure carries its stderr", async () => {
		scenario({ initializeError: "not logged in" });
		const check = await withFake(() => checkAgent(cfg(), dir));
		expect(check).toMatchObject({ ok: false });
		expect(check.ok === false && check.stderr).toContain("not logged in");
	});

	it("the config's env values are masked in its stderr (CAR-59)", async () => {
		const secret = "sk-ant-api03-leaked-token";
		scenario({ initializeError: "not logged in", stderrEnv: "MY_KEY" });
		const check = await withFake(() =>
			checkAgent({ ...cfg(), env: { MY_KEY: secret } }, dir),
		);
		expect(check).toMatchObject({ ok: false });
		expect(JSON.stringify(check)).not.toContain(secret);
		expect(check.ok === false && check.stderr).toContain(
			`MY_KEY=${AGENT_ENV_MASK}`,
		);
	});

	it("a missing command is not found", async () => {
		scenario();
		const check = await withFake(() => checkAgent(cfg("crb-no-such"), dir));
		expect(check).toMatchObject({
			ok: false,
			error: "crb-no-such was not found on PATH",
		});
	});
});

describe("redactSecrets (CAR-59)", () => {
	const KEY = "sk-ant-api03-abcdefgh";
	it("masks each value of 8 or more characters, every time; shorter ones stay", () => {
		expect(
			redactSecrets(`bad key ${KEY}; again ${KEY} (x=short)`, [KEY, "short"]),
		).toBe(`bad key ${AGENT_ENV_MASK}; again ${AGENT_ENV_MASK} (x=short)`);
	});
	it("a value cut at the tail's start or end is dropped, the cut by `max` too", () => {
		expect(redactSecrets(`${KEY.slice(5)} then`, [KEY], { cut: true })).toBe(
			" then",
		);
		expect(redactSecrets(`key: ${KEY.slice(0, 9)}`, [KEY])).toBe("key: ");
		// The last 15 characters cut what was left of KEY: none of it stays.
		const text = `${KEY.slice(3)}${"y".repeat(10)}`;
		expect(redactSecrets(text, [KEY], { max: 15 })).toBe("y".repeat(10));
		expect(redactSecrets(`${KEY}ok`, [KEY], { max: 9 })).toBe(
			`${AGENT_ENV_MASK.slice(-7)}ok`,
		);
	});
	it("an uncut start that is a value's end stays whole", () => {
		// A relative command path (absolute ones aren't masked at all).
		const exe = "node_modules/.bin/claude";
		expect(redactSecrets("claude: not logged in", [exe])).toBe(
			"claude: not logged in",
		);
		expect(redactSecrets("claude: not logged in", [exe], { max: 100 })).toBe(
			"claude: not logged in",
		);
	});
	it("absolute paths aren't masked: a wrong one is what Check must show", () => {
		for (const path of ["/home/u/.local/bin/claude", "C:\\tools\\claude.exe"]) {
			expect(redactSecrets(`spawn ${path} ENOENT`, [path])).toBe(
				`spawn ${path} ENOENT`,
			);
		}
		expect(redactSecrets(`key ${KEY}`, ["/home/u/bin", KEY])).toBe(
			`key ${AGENT_ENV_MASK}`,
		);
	});
	it("a longer value is masked before one it contains", () => {
		const long = `${KEY}-more`;
		expect(redactSecrets(`[${long}]`, [KEY, long])).toBe(`[${AGENT_ENV_MASK}]`);
	});
});

describe("StderrTail (CAR-59)", () => {
	it("a non-ASCII value split between two chunks is still masked", () => {
		const secret = "пароль-секрет-42";
		const bytes = Buffer.from(`key ${secret}\n`, "utf8");
		// Inside the second letter's two bytes.
		const at = Buffer.byteLength("key п", "utf8") + 1;
		const tail = new StderrTail([secret]);
		tail.push(bytes.subarray(0, at));
		tail.push(bytes.subarray(at));
		expect(tail.text()).toBe(`key ${AGENT_ENV_MASK}\n`);
	});
	it("an uncut stderr that starts with a value's end stays whole", () => {
		const tail = new StderrTail(["node_modules/.bin/claude"]);
		tail.push(Buffer.from("claude: not logged in"));
		expect(tail.text()).toBe("claude: not logged in");
	});
});

describe("stderrForPage (CAR-143)", () => {
	it("strips CSI, OSC and other escapes and controls; keeps tags as text", () => {
		expect(
			stderrForPage(
				"\u001b]0;title\u0007\u001b[1;31merror\u001b[0m\u001b(B: <b>x</b>\u0000\r\n",
			),
		).toBe("error: <b>x</b>");
	});
	it("a secret split by an escape or an invisible character stays masked (review L1)", () => {
		const env = "sk-ant-api03-abcdefgh";
		const key = "crb-access-key-0123456789";
		for (const cut of ["\u001b[0m", "\u200b", "\u001b]8;;\u0007", "\u0000"]) {
			const page = stderrForPage(
				`env=${env.slice(0, 6)}${cut}${env.slice(6)} key=${key.slice(0, 9)}${cut}${key.slice(9)}`,
				[env, key],
			);
			expect(page).toBe(`env=${AGENT_ENV_MASK} key=${AGENT_ENV_MASK}`);
		}
	});
	it("an unterminated OSC ends at its line (review L2)", () => {
		expect(
			stderrForPage("a\n\u001b]8;;http://x\nError: real cause\nstack\n"),
		).toBe("a\n\nError: real cause\nstack");
	});
	it("keeps HTML-looking text: it is shown as text (review L3)", () => {
		expect(
			stderrForPage(
				"fetch failed: <!-- body\nError: ECONNREFUSED <img src=x>\n at x",
			),
		).toBe("fetch failed: <!-- body\nError: ECONNREFUSED <img src=x>\n at x");
	});
	it("strips DCS/APC/PM/SOS payloads and C1 controls (review L4)", () => {
		expect(
			stderrForPage(
				"\u001bPq#0;2;0\u001b\\ok \u001b_apc\u0007\u009b31mred\u009b0m\u0085!",
			),
		).toBe("ok red!");
	});
	it("a secret split by a default-ignorable character stays masked (CAR-346, N1)", () => {
		const env = "sk-ant-api03-abcdefgh";
		for (const cut of [
			"\u00ad",
			"\u034f",
			"\u061c",
			"\u115f",
			"\u1160",
			"\u17b4",
			"\u17b5",
			"\u180b",
			"\u180e",
			"\u180f",
			"\u3164",
			"\ufe00",
			"\ufe0f",
			"\uffa0",
			"\u{e0100}",
			"\u{e01ef}",
		]) {
			expect(
				stderrForPage(`env=${env.slice(0, 6)}${cut}${env.slice(6)}`, [env]),
			).toBe(`env=${AGENT_ENV_MASK}`);
		}
	});
	it("a lone \\r rewrites its line: the last segment stays", () => {
		expect(stderrForPage("10%\r50%\r100%\r\nnext\rnow\ndone\r")).toBe(
			"100%\nnow\ndone",
		);
	});
	it("keeps the last 40 lines", () => {
		const text = Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n");
		const lines = stderrForPage(`${text}\n\n`).split("\n");
		expect(lines).toHaveLength(40);
		expect(lines[0]).toBe("l10");
		expect(lines.at(-1)).toBe("l49");
	});
	it("a tail holds at most 8 KiB", () => {
		const tail = new StderrTail([]);
		tail.push(Buffer.from("y".repeat(20_000)));
		expect(tail.text()).toHaveLength(8192);
	});
});

describe("turnError (CAR-59)", () => {
	it("masks the config's env values before the cut", () => {
		const secret = "sk-ant-api03-abcdefgh";
		const error = Object.assign(new Error("Internal error"), {
			data: { details: `401 for key ${secret}${" pad".repeat(100)}` },
		});
		const reason = turnError(error, (t) => redactSecrets(t, [secret]));
		expect(reason).toContain(`401 for key ${AGENT_ENV_MASK}`);
		expect(reason).not.toContain(secret.slice(0, 8));
	});
});

describe("a start stopped before it spawns", () => {
	it("spawns no process (the SDK loads first, CAR-105)", async () => {
		scenario();
		const controller = new AbortController();
		controller.abort();
		const before = spawned.count;
		const error = await AcpAgent.spawn(
			options({ signal: controller.signal }),
		).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(AgentStartError);
		expect((error as AgentStartError).reason).toBe("exited");
		expect((error as AgentStartError).message).toBe("Stopped while starting");
		expect(spawned.count).toBe(before);
	});
});

describe("the fake agent", () => {
	it("exits once its owner is gone, its stdin still open", async () => {
		// Node for both, not sleep and the sh shim: this file runs on Windows too.
		const owner = spawnChild(process.execPath, [
			"-e",
			"setTimeout(() => {}, 60_000)",
		]);
		const agent = spawnChild(
			process.execPath,
			[join(FAKE_ACP_BIN, "..", "agent.mjs")],
			{
				env: { ...process.env, CRB_OWNER: ownerToken(owner.pid as number) },
				stdio: ["pipe", "ignore", "ignore"],
			},
		);
		try {
			const exited = new Promise<number | null>((done) =>
				agent.once("exit", (code) => done(code)),
			);
			owner.kill("SIGKILL");
			expect(await exited).toBe(0);
		} finally {
			owner.kill("SIGKILL");
			agent.kill("SIGKILL");
		}
	});
});
