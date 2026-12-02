import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-startup-trace-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	/** Starts crb serve, asks it one request, stops it; its trace dir. */
	async function serveOnce(name: string): Promise<string> {
		const traces = join(dir, `traces-${name}`);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			CRB_TRACE_DIR: traces,
			XDG_STATE_HOME: join(dir, "state"),
			XDG_CONFIG_HOME: join(dir, "config"),
			// Shared by both starts: the second finds the first's compile cache.
			XDG_CACHE_HOME: join(dir, "cache"),
		};
		// Its own trace, not the test's.
		delete env.TRACEPARENT;
		delete env.NODE_COMPILE_CACHE;
		delete env.NODE_DISABLE_COMPILE_CACHE;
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
			expect((await fetch(`${listening}/api/version`)).ok).toBe(true);
		} finally {
			if (server.exitCode === null && server.signalCode === null) {
				server.kill("SIGTERM");
			}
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
			"startup: node",
			"startup: compile cache",
			"startup: mailbox tracing",
			"startup: load main",
			"startup: tracer",
			"startup: load server",
			"startup: config",
			"startup: agent checkouts",
			"startup: services",
			"startup: app",
			"startup: listen",
			"startup: server state",
		]) {
			expect(names, step).toContain(step);
		}
		for (const s of steps) {
			expect(s.startNs, s.name).toBeGreaterThanOrEqual(listening.startNs);
			expect(s.endNs, s.name).toBeLessThanOrEqual(listening.endNs);
			expect(s.endNs, s.name).toBeGreaterThanOrEqual(s.startNs);
		}
		// In the order crb runs them.
		const at = (n: string) =>
			steps.find((s) => s.name === n)?.startNs ?? BigInt(-1);
		expect(at("startup: compile cache")).toBeLessThan(at("startup: load main"));
		expect(at("startup: load server")).toBeLessThan(at("startup: app"));
		expect(at("startup: app")).toBeLessThan(at("startup: listen"));

		// Never compiled before: nothing in its compile cache.
		expect(listening.attrs["compile_cache.status"]).toBe("enabled");
		expect(listening.attrs["compile_cache.entries"]).toBe(0);
		expect(listening.attrs["compile_cache.hit"]).toBe(false);
		expect(listening.attrs["node.version"]).toBe(process.version);

		const firstRequest = crb.find((s) => s.name === "crb serve: first request");
		expect(firstRequest).toBeDefined();
		expect(firstRequest?.parent).toBe(rootSpan.spanId);
		expect(firstRequest?.startNs).toBe(rootSpan.startNs);
		expect(firstRequest?.attrs.request).toBe("GET /api/version");
		expect(firstRequest?.attrs.status).toBe(200);
		expect(firstRequest?.endNs).toBeGreaterThanOrEqual(listening.endNs);
		// Once per server.
		expect(
			crb.filter((s) => s.name === "crb serve: first request"),
		).toHaveLength(1);

		// The second start finds what the first compiled.
		const second = readSpans(await serveOnce("second"));
		const again = second.spans.find((s) => s.name === "crb serve: listening");
		expect(again?.attrs["compile_cache.hit"]).toBe(true);
		expect(again?.attrs["compile_cache.entries"]).toBeGreaterThan(0);
	}, 120_000);
});
