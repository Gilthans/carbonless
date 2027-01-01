import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OWNER_ENV, ownerToken } from "../scripts/owner.mjs";
import { isServiceFile } from "./server/trace";

/*
 * crb serve's startup is traced step by step (CAR-420): from the process's
 * start to listening, then to the first request served, in the trace files
 * the telemetry mailbox sends. This runs the real CLI with tracing on.
 */

interface Span {
	service: string;
	name: string;
	spanId: string;
	parent: string | null;
	startNs: bigint;
	endNs: bigint;
	attrs: Record<string, unknown>;
}

type OtlpValue = {
	stringValue?: string;
	intValue?: number | string;
	doubleValue?: number;
	boolValue?: boolean;
};

function readSpans(dir: string): { files: string[]; spans: Span[] } {
	const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
	const spans: Span[] = [];
	for (const file of files) {
		for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
			if (!line.trim()) continue;
			const req = JSON.parse(line) as {
				resourceSpans: {
					resource: { attributes: { key: string; value: OtlpValue }[] };
					scopeSpans: {
						spans: {
							name: string;
							spanId: string;
							parentSpanId?: string;
							startTimeUnixNano: string;
							endTimeUnixNano: string;
							attributes: { key: string; value: OtlpValue }[];
						}[];
					}[];
				}[];
			};
			for (const rs of req.resourceSpans) {
				const service = rs.resource.attributes.find(
					(a) => a.key === "service.name",
				)?.value.stringValue as string;
				for (const ss of rs.scopeSpans) {
					for (const s of ss.spans) {
						spans.push({
							service,
							name: s.name,
							spanId: s.spanId,
							parent: s.parentSpanId ?? null,
							startNs: BigInt(s.startTimeUnixNano),
							endNs: BigInt(s.endTimeUnixNano),
							attrs: Object.fromEntries(
								s.attributes.map((a) => [
									a.key,
									a.value.stringValue ??
										(a.value.intValue !== undefined
											? Number(a.value.intValue)
											: (a.value.doubleValue ?? a.value.boolValue)),
								]),
							),
						});
					}
				}
			}
		}
	}
	return { files, spans };
}

describe("crb serve's startup trace", () => {
	let dir: string;
	const root = fileURLToPath(new URL("..", import.meta.url));
	const children: ChildProcess[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-startup-trace-"));
	});
	afterEach(async () => {
		// A crb that hung before listening, and its stand-in owner.
		for (const child of children.splice(0)) {
			if (child.exitCode === null && child.signalCode === null) {
				const closed = new Promise((done) => child.once("close", done));
				child.kill("SIGKILL");
				await closed;
			}
		}
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * Starts crb serve, asks it two requests, stops it; its trace dir. It
	 * stops as a test's crb does when the test process ends: its $CRB_OWNER
	 * (a stand-in here) exits, and crb shuts down and writes its spans. A
	 * kill would lose them on Windows (no SIGTERM there: TerminateProcess).
	 */
	async function serveOnce(
		name: string,
		extraEnv: NodeJS.ProcessEnv = {},
	): Promise<string> {
		const traces = join(dir, `traces-${name}`);
		// Lives while its stdin is open: ends with this test process too.
		const owner = spawn(
			process.execPath,
			["-e", 'process.stdin.resume().on("end", () => process.exit(0))'],
			{ stdio: ["pipe", "ignore", "ignore"] },
		);
		children.push(owner);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			CRB_TRACE_DIR: traces,
			XDG_STATE_HOME: join(dir, "state"),
			XDG_CONFIG_HOME: join(dir, "config"),
			// Shared by both starts: the second finds the first's compile cache.
			XDG_CACHE_HOME: join(dir, "cache"),
			[OWNER_ENV]: ownerToken(owner.pid as number),
		};
		// Its own trace, not the test's.
		delete env.TRACEPARENT;
		delete env.NODE_COMPILE_CACHE;
		delete env.NODE_DISABLE_COMPILE_CACHE;
		delete env.CRB_SPAWNED_AT;
		Object.assign(env, extraEnv);
		const server = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				"src/cli.ts",
				"serve",
				"--port",
				"0",
				"--host",
				"127.0.0.1",
				"--api-only",
			],
			{ cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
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
			// Two: only the first is the first request.
			expect((await fetch(`${listening}/api/version`)).ok).toBe(true);
			expect((await fetch(`${listening}/api/version`)).ok).toBe(true);
		} finally {
			owner.stdin?.end();
		}
		expect(await closed, output).toBe(0);
		return traces;
	}

	it("has a span per step under listening, compile cache facts, and the first request", async () => {
		const first = readSpans(await serveOnce("first"));
		// The mailbox sends only crb's own files (telemetry/mailbox.ts).
		expect(first.files.length).toBeGreaterThan(0);
		for (const f of first.files) expect(isServiceFile("crb", f)).toBe(true);

		const crb = first.spans.filter((s) => s.service === "crb");
		const rootSpan = crb.find((s) => s.name === "crb serve");
		const listening = crb.find((s) => s.name === "crb serve: listening");
		expect(rootSpan).toBeDefined();
		expect(listening).toBeDefined();
		if (!rootSpan || !listening) return;
		expect(listening.parent).toBe(rootSpan.spanId);
		// From the process's start (performance.timeOrigin).
		expect(listening.startNs).toBe(rootSpan.startNs);

		const steps = crb.filter((s) => s.parent === listening.spanId);
		const names = steps.map((s) => s.name);
		for (const step of [
			"startup: node boot",
			"startup: entry imports",
			"startup: compile cache",
			"startup: mailbox tracing",
			"startup: load main",
			"startup: tracer",
			"startup: load fastify",
			"startup: load server",
			"startup: config",
			"startup: agent checkouts",
			"startup: services",
			"startup: app",
			"startup: listen",
			"startup: server state",
			"startup: update check",
			"startup: mailbox timer",
			"startup: cache upkeep",
			"startup: maintenance",
			"startup: artifact sync",
			"startup: automatic analysis",
			"startup: flush compile cache",
		]) {
			expect(names, step).toContain(step);
		}
		// The MCP SDK loads on first use, not as a step (CAR-433).
		expect(names).not.toContain("startup: load mcp sdk");
		// Started by hand, not by the update helper: no spawn step.
		expect(names).not.toContain("startup: spawn");
		const flush = steps.find((s) => s.name === "startup: flush compile cache");
		// Started once it listens (CAR-433), then the flush.
		const after = new Set([
			"startup: mailbox timer",
			"startup: cache upkeep",
			"startup: maintenance",
			"startup: artifact sync",
			"startup: automatic analysis",
			"startup: flush compile cache",
		]);
		for (const s of steps) {
			expect(s.endNs, s.name).toBeGreaterThanOrEqual(s.startNs);
			expect(s.startNs, s.name).toBeGreaterThanOrEqual(listening.startNs);
			if (after.has(s.name)) {
				expect(s.startNs, s.name).toBeGreaterThanOrEqual(listening.endNs);
			} else {
				expect(s.endNs, s.name).toBeLessThanOrEqual(listening.endNs);
			}
		}
		for (const name of after) {
			if (name !== flush?.name) {
				const s = steps.find((x) => x.name === name);
				expect(flush?.startNs, name).toBeGreaterThanOrEqual(s?.endNs ?? 0n);
			}
		}
		// In the order crb runs them.
		const at = (n: string) =>
			steps.find((s) => s.name === n)?.startNs ?? BigInt(-1);
		expect(at("startup: node boot")).toBeLessThan(at("startup: entry imports"));
		expect(at("startup: compile cache")).toBeLessThan(at("startup: load main"));
		expect(at("startup: load fastify")).toBeLessThan(
			at("startup: load server"),
		);
		expect(at("startup: load server")).toBeLessThan(at("startup: app"));
		expect(at("startup: app")).toBeLessThan(at("startup: listen"));

		// Never compiled before: nothing in its compile cache, until the
		// flush wrote what this start compiled.
		expect(listening.attrs["compile_cache.status"]).toBe("enabled");
		expect(listening.attrs["compile_cache.entries"]).toBe(0);
		expect(listening.attrs["compile_cache.hit"]).toBe(false);
		expect(flush?.attrs["compile_cache.entries"]).toBeGreaterThan(0);
		expect(listening.attrs["node.version"]).toBe(process.version);
		expect(listening.attrs["os.platform"]).toBe(process.platform);

		// Once per server, though it answered two.
		const firstRequests = crb.filter(
			(s) => s.name === "crb serve: first request",
		);
		expect(firstRequests).toHaveLength(1);
		const firstRequest = firstRequests[0];
		expect(firstRequest?.parent).toBe(rootSpan.spanId);
		expect(firstRequest?.startNs).toBe(rootSpan.startNs);
		expect(firstRequest?.attrs.request).toBe("GET /api/version");
		expect(firstRequest?.attrs.status).toBe(200);
		expect(firstRequest?.endNs).toBeGreaterThanOrEqual(listening.endNs);
		expect(firstRequest?.attrs.waited_ms).toBeGreaterThanOrEqual(0);

		// The second start finds what the first compiled, and, spawned as
		// the update helper does, shows the wait before Node's start.
		const second = readSpans(
			await serveOnce("second", { CRB_SPAWNED_AT: String(Date.now()) }),
		);
		const again = second.spans.find((s) => s.name === "crb serve: listening");
		expect(again?.attrs["compile_cache.hit"]).toBe(true);
		expect(again?.attrs["compile_cache.entries"]).toBeGreaterThan(0);
		const spawned = second.spans.find((s) => s.name === "startup: spawn");
		expect(spawned?.parent).toBe(again?.spanId);
		expect(spawned?.endNs).toBe(again?.startNs);
		expect(spawned?.startNs).toBeLessThanOrEqual(spawned?.endNs ?? BigInt(0));
	}, 120_000);
});
