import { flushCompileCache, getCompileCacheDir } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compileCacheEntries } from "./server/compileCache.js";
import { killDetachedGits } from "./server/git.js";
import { watchOwner } from "./server/owner.js";
import { stateDir } from "./server/paths.js";
import {
	endStartup,
	listenedAt,
	noteListening,
	recordStartup,
	startupFacts,
	startupStep,
} from "./server/startup.js";
import { rotationFromEnv, tracer } from "./server/trace.js";
import { BUILD, formatVersion } from "./server/version.js";

const USAGE = `Usage: crb <pr> [options]
       crb serve [options]
       crb telemetry on|off|status|send   (crb telemetry --help)

crb <pr> prints the link to the pull request's review, served by this
machine's crb serve (started in the background when none is running).

Arguments:
  pr      https://github.com/<owner>/<repo>/pull/<n>, <owner>/<repo>#<n>,
          or <n> for a PR of the GitHub repository in the current directory

Options:
  --head <sha|reviewed>
               View the PR's changes up to this commit of it (reviewed: the
               one your last GitHub review was on, replies aside), in a
               review of its own
  --open       Also open it in the browser
  --version    Print crb's version
  -h, --help   Show this help

crb serve runs the server in the foreground, for every review. Host and
port default to config.json's serve (~/.config/carbonless; else
127.0.0.1:4747). Behind a proxy (e.g. tailscale serve for HTTPS), set
serve.publicUrl to the address it serves: links use it, and the access
key is required.

Serve options:
  --host <h>   Host to bind. Any other than 127.0.0.1, ::1 or localhost
               requires the access key, printed in the URL
  --port <n>   Port to listen on (0: any free port)
  --new-key    Replace the access key (old links stop working)
  --api-only   Serve only the API (used by the dev server)`;

// A shutdown for a gone owner that hangs (an open stream, an agent) ends here.
const OWNER_GONE_EXIT_MS = 10_000;
// Every shutdown ends by here, whatever its steps do (each has its own cap,
// serve.ts's SHUTDOWN_CAPS: these are their sum and a margin).
const SHUTDOWN_EXIT_MS = 45_000;
// The timed gits' (and on Windows, their trees') kill: one blocking look.
const STOP_GITS_MS = 5_000;

const SERVE_ONLY = ["port", "host", "api-only", "new-key"] as const;
const CLIENT_ONLY = ["open", "head", "as-of", "viewer"] as const;

async function main(): Promise<void> {
	// src/cli.ts began it: this module and its imports are loaded.
	endStartup("load main");
	// A spawned agent's stdio MCP server (bridge.ts): crb's /mcp over stdio.
	if (process.argv[2] === "mcp-bridge") return mcpBridge(process.argv.slice(3));
	// The telemetry mailbox (docs/telemetry-mailbox.md).
	if (process.argv[2] === "telemetry") {
		const { telemetryCli } = await import("./server/telemetry/cli.js");
		process.exitCode = await telemetryCli(process.argv.slice(3));
		return;
	}
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		allowNegative: true,
		options: {
			port: { type: "string" },
			host: { type: "string" },
			open: { type: "boolean", default: false },
			"api-only": { type: "boolean", default: false },
			"new-key": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
			version: { type: "boolean", default: false },
			head: { type: "string" },
			// Hidden dev flags, not in the usage: view the PR as of a past
			// moment, with another login as "you".
			"as-of": { type: "string" },
			viewer: { type: "string" },
			// Hidden (CAR-334): an earlier review of the PR, read-only.
			review: { type: "string" },
		},
	});

	if (values.help) {
		console.log(USAGE);
		return;
	}
	if (values.version) {
		console.log(formatVersion(BUILD));
		return;
	}
	const [first, ...extra] = positionals;
	// Opt-in ($CRB_TRACE_DIR): this process's span, from its start to its exit.
	startupStep("tracer", () => {
		const traced = tracer(first === "serve" ? "crb" : "crb-client");
		traced.root(first === "serve" ? "crb serve" : "crb <pr>");
		// A server runs for weeks: its files roll and old ones go
		// ($CRB_TRACE_FILE_MB, $CRB_TRACE_KEEP_DAYS, $CRB_TRACE_MAX_MB).
		if (first === "serve") traced.rotate(rotationFromEnv());
	});
	if (first === "serve") {
		if (extra.length > 0) throw new Error("crb serve takes no arguments");
		for (const option of CLIENT_ONLY) {
			if (values[option] !== undefined && values[option] !== false) {
				throw new Error(`--${option} belongs to crb <pr>`);
			}
		}
		return serve(values);
	}
	if (!first || extra.length > 0) {
		throw new Error("Expected one PR argument. Run crb --help for usage");
	}
	for (const option of SERVE_ONLY) {
		if (values[option] !== undefined && values[option] !== false) {
			throw new Error(`--${option} belongs to crb serve`);
		}
	}
	const viewer = values.viewer;
	if (
		viewer !== undefined &&
		!/^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/.test(viewer)
	) {
		throw new Error(`Invalid --viewer: ${viewer}`);
	}
	// Only crb <pr> needs it: crb serve never loads it.
	const { runClient } = await import("./client.js");
	await runClient({
		pr: first,
		cwd: process.cwd(),
		head: values.head,
		asOf: values["as-of"],
		viewer,
		...(values.review !== undefined ? { review: values.review } : {}),
		open: values.open,
	});
}

async function mcpBridge(argv: string[]): Promise<void> {
	const { bridgeArgs, bridgeHeaders, bridgeUrl, runBridge } = await import(
		"./server/mcp/bridge.js"
	);
	const { url } = bridgeArgs(argv);
	await runBridge({
		url: bridgeUrl(url, process.env.CRB_MCP_KEY),
		headers: bridgeHeaders(process.env.CRB_MCP_HEADERS),
	});
	process.exit(0);
}

async function serve(values: {
	port?: string;
	host?: string;
	"api-only": boolean;
	"new-key": boolean;
}): Promise<void> {
	let port: number | undefined;
	if (values.port !== undefined) {
		port = Number(values.port);
		if (!/^\d+$/.test(values.port) || port > 65535) {
			throw new Error(`Invalid port: ${values.port}`);
		}
	}
	// Loaded here, not at the top: crb <pr> is only a client, and the server
	// (Fastify and all under it) costs it ~0.4 s of CPU to load.
	// The biggest package first, a step of its own, so the trace says what
	// the load costs by part (CAR-420); serve.js then finds it loaded. The
	// MCP SDK (with zod and ajv) loads only once crb listens (CAR-433:
	// mcp/routes.ts's loadMcp), as do the mailbox, cache upkeep and
	// maintenance (serve.ts).
	await startupStep("load fastify", () => import("fastify"));
	const { startServer } = await startupStep(
		"load server",
		() => import("./server/serve.js"),
	);
	let closing = false;
	let server: Awaited<ReturnType<typeof startServer>> | null = null;
	const shutdown = async (code = 0) => {
		// A second Ctrl-C means "now": don't wait for anything.
		if (closing) process.exit(1);
		closing = true;
		setTimeout(() => {
			console.error("crb: shutdown took too long; exiting");
			process.exit(code);
		}, SHUTDOWN_EXIT_MS).unref();
		try {
			await server?.close({
				after: [
					{
						// Timed gits run in their own process groups: Ctrl-C missed
						// them. After the writes: none of theirs is cut.
						name: "stop gits",
						capMs: STOP_GITS_MS,
						run: killDetachedGits,
					},
					{
						name: "flush telemetry",
						capMs: STOP_GITS_MS,
						run: () => tracer().flush(),
					},
				],
			});
			process.exit(code);
		} catch (error) {
			console.error(`crb: shutdown failed: ${(error as Error).message}`);
			process.exit(1);
		}
	};
	server = await startServer({
		host: values.host,
		port,
		newKey: values["new-key"],
		webRoot: values["api-only"]
			? undefined
			: fileURLToPath(new URL("./web/", import.meta.url)),
		log: (message) => console.error(`crb: ${message}`),
		// An update's restart (src/server/update).
		exit: (code) => {
			console.error(`crb: restarting for an update`);
			void shutdown(code);
		},
	});

	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());
	watchOwner(() => {
		console.error("crb: the test process that started it is gone");
		setTimeout(() => process.exit(1), OWNER_GONE_EXIT_MS).unref();
		void shutdown();
	});
	// Tests and agents parse this line to find the server.
	const key = server.key ? `?key=${server.key}` : "";
	const traced = tracer();
	// From the process's start; each startup step a span under it (CAR-420).
	const listening = traced.start(
		"crb serve: listening",
		{
			...startupFacts(),
			"node.version": process.version,
			"os.platform": process.platform,
		},
		{ startMs: performance.timeOrigin },
	);
	recordStartup(traced, listening.context);
	listening.end();
	noteListening();
	console.error(`carbonless listening on ${server.url}/${key}`);
	if (server.publicUrl)
		console.error(`carbonless open at ${server.publicUrl}/${key}`);
	// An update's steps, left by the crb before and its helper (CAR-460):
	// one trace, `crb update`, linked to this start's. Read once listening,
	// so it never delays a start.
	const listenedMs = listenedAt() ?? Date.now();
	void import("./server/update/updateTrace.js")
		.then((m) =>
			m.traceLastUpdate(traced, listening.context, {
				dir: stateDir(),
				startedMs: performance.timeOrigin,
				listenedMs,
				version: BUILD.version,
			}),
		)
		.catch(() => {});
	// The compile cache is written at exit (src/cli.ts); a server may never
	// exit cleanly (killed, a crash): what it compiled to start, now.
	// It blocks the loop (a build's first start writes every module's
	// entry), often before the first request: a span of its own (CAR-420).
	// Once what starts after listening has (serve.ts, CAR-433): its steps
	// go under listening too, its modules into the cache.
	void server.background.then(() => {
		recordStartup(traced, listening.context);
		const span = traced.start("startup: flush compile cache", undefined, {
			parent: listening.context,
		});
		try {
			flushCompileCache();
		} catch {
			// Only the next start is slower.
		}
		// Node's folder for this Node, inside the one cli.ts gave it.
		const dir = traced.enabled ? getCompileCacheDir() : undefined;
		span.end(
			dir ? { "compile_cache.entries": compileCacheEntries(dirname(dir)) } : {},
		);
	});
}

main().catch((error: unknown) => {
	console.error(
		`crb: ${error instanceof Error ? error.message : String(error)}`,
	);
	// Not process.exit(1): on Windows, exiting at once after a fetch with an
	// AbortSignal.timeout and a second one on the same connection aborts
	// Node (libuv assertion in src\win\async.c, exit 0xC0000409).
	process.exitCode = 1;
});
