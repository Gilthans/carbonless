import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OWNER_ENV, ownerToken } from "../scripts/owner.mjs";

/*
 * crb serve listens before loading what no page needs (CAR-105, CAR-433):
 * the agent and MCP SDKs, zod, ajv, the telemetry mailbox... Each costs a
 * start CPU and, on Windows, a file read per module (an update's restart
 * took 11-12 s there). This runs the real CLI with a module log
 * (test/module-log.mjs, its stderr in order with its modules), checks what
 * loaded before it said it listens, then that each loads on first use.
 * Runs on Linux and in CI's Windows job.
 */

/**
 * What no page needs, by what it is: a mark in its module's URL. Packages
 * by their own folder (`/node_modules/<name>/`), which pnpm's layout and a
 * flat one (npm's install of crb) both have.
 */
const DEFERRED: Record<string, string> = {
	"agent SDK": "/node_modules/@agentclientprotocol/sdk/",
	"MCP SDK": "/node_modules/@modelcontextprotocol/sdk/",
	zod: "/node_modules/zod/",
	ajv: "/node_modules/ajv/",
	"fast-json-stringify's compiler":
		"/node_modules/@fastify/fast-json-stringify-compiler/",
	"cross-spawn": "/node_modules/cross-spawn/",
	"crb's MCP tools": "/src/server/mcp/server.ts",
	"the telemetry mailbox": "/src/server/telemetry/mailbox.ts",
	"cache upkeep": "/src/server/diskCaches.ts",
	maintenance: "/src/server/maintenance.ts",
	"the artifact sync": "/src/server/artifacts/tick.ts",
	"crb <pr>'s client": "/src/client.ts",
};

const STDERR = "stderr: ";

describe("crb serve's start", () => {
	let dir: string;
	const children: ChildProcess[] = [];
	const root = fileURLToPath(new URL("..", import.meta.url));

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-serve-start-"));
	});
	afterEach(async () => {
		// A test that failed before stopping it leaves no process behind.
		for (const child of children.splice(0)) {
			if (child.exitCode === null && child.signalCode === null) {
				const closed = new Promise((done) => child.once("close", done));
				child.kill("SIGKILL");
				await closed;
			}
		}
		rmSync(dir, { recursive: true, force: true });
	});

	it("listens before loading what no page needs, then loads each on first use", async () => {
		const log = join(dir, "modules.txt");
		/** The modules loaded so far (no stderr lines). */
		const modules = () =>
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.filter((line) => !line.startsWith(STDERR));
		const loaded = (mark: string) =>
			modules().some((url) => url.includes(mark));

		// crb stops as a test's crb does when the test process ends: its
		// $CRB_OWNER (a stand-in here) exits, and it shuts down cleanly. A
		// kill would be TerminateProcess on Windows, no clean exit.
		const owner = spawn(
			process.execPath,
			["-e", 'process.stdin.resume().on("end", () => process.exit(0))'],
			{ stdio: ["pipe", "ignore", "ignore"] },
		);
		children.push(owner);
		const server = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				"--import",
				"./test/module-log.mjs",
				"src/cli.ts",
				"serve",
				"--port",
				"0",
				"--host",
				"127.0.0.1",
				"--api-only",
			],
			{
				cwd: root,
				env: {
					...process.env,
					CRB_MODULE_LOG: log,
					CRB_MODULE_LOG_STDERR: "1",
					// No warm-up: the first /mcp call is what loads the SDK.
					CRB_MCP_WARM_MS: "off",
					XDG_STATE_HOME: join(dir, "state"),
					XDG_CONFIG_HOME: join(dir, "config"),
					XDG_CACHE_HOME: join(dir, "cache"),
					[OWNER_ENV]: ownerToken(owner.pid as number),
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		children.push(server);
		let output = "";
		const closed = new Promise((done) => server.once("close", done));
		try {
			const listening = await new Promise<string | null>((done) => {
				const scan = (chunk: Buffer) => {
					output += chunk;
					const url = output.match(/carbonless listening on (http:\/\/\S+?)\//);
					if (url?.[1]) done(url[1]);
				};
				server.stdout.on("data", scan);
				server.stderr.on("data", scan);
				void closed.then(() => done(null));
			});
			expect(listening, output).not.toBeNull();

			// What it loaded before it said so.
			const lines = readFileSync(log, "utf8").trim().split("\n");
			const said = lines.findIndex(
				(line) =>
					line.startsWith(STDERR) && line.includes("carbonless listening on"),
			);
			expect(said, lines.slice(-5).join("\n")).toBeGreaterThan(0);
			const before = lines
				.slice(0, said)
				.filter((line) => !line.startsWith(STDERR));
			// The log works: it saw the server and Fastify.
			expect(before.some((url) => url.endsWith("/src/server/app.ts"))).toBe(
				true,
			);
			expect(before.some((url) => url.includes("/node_modules/fastify/"))).toBe(
				true,
			);
			// The agent's own modules load (routes, the runner)...
			expect(
				before.some((url) => url.endsWith("/src/server/agent/acp.ts")),
			).toBe(true);
			// ...but nothing a page doesn't need.
			for (const [what, mark] of Object.entries(DEFERRED)) {
				expect(
					before.filter((url) => url.includes(mark)),
					what,
				).toEqual([]);
			}

			// What starts once it listens starts.
			for (const what of [
				"the telemetry mailbox",
				"cache upkeep",
				"maintenance",
				"the artifact sync",
			]) {
				await expect
					.poll(() => loaded(DEFERRED[what] as string), { timeout: 30_000 })
					.toBe(true);
			}
			// The MCP SDK still isn't loaded (no warm-up); the first /mcp call
			// loads it and answers.
			expect(loaded(DEFERRED["MCP SDK"] as string)).toBe(false);
			const init = await fetch(`${listening}/mcp`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-06-18",
						capabilities: {},
						clientInfo: { name: "serveStartup.test", version: "1" },
					},
				}),
			});
			const answer = (await init.json()) as {
				result?: { serverInfo?: { name?: string } };
			};
			expect(init.status, JSON.stringify(answer)).toBe(200);
			expect(answer.result?.serverInfo?.name).toBeTruthy();
			expect(loaded(DEFERRED["MCP SDK"] as string)).toBe(true);
			expect(loaded(DEFERRED["crb's MCP tools"] as string)).toBe(true);
		} finally {
			owner.stdin?.end();
		}
		expect(await closed, output).toBe(0);
	}, 90_000);
});
