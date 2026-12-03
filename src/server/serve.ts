import { flushCompileCache } from "node:module";
import { sweepStaleCheckouts } from "./agent/checkout.js";
import { setServerMcp, setServerPort } from "./agent/host.js";
import { buildApp } from "./app.js";
import {
	readConfig,
	saveUpdateAutoInstall,
	saveUpdateChannel,
	updateConfig,
} from "./config.js";
import { configAccess, HomeService } from "./home/homeService.js";
import { teamsFile, ViewerTeams } from "./home/teams.js";
import { loadMcp } from "./mcp/routes.js";
import { SessionRegistry } from "./registry.js";
import {
	accessKey,
	newKey,
	removeServerState,
	rotateAccessKey,
	writeServerState,
} from "./serverState.js";
import { startupStep } from "./startup.js";
import { startOwnLog } from "./telemetry/ownLog.js";
import { TEST_HOOKS_ENV, testHookToken } from "./testHooks.js";
import { tracer } from "./trace.js";
import { serveChecksOff, updaterFor } from "./update/updater.js";
import { BUILD } from "./version.js";
import { ViewerCache } from "./viewerCache.js";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * How long after listening the MCP SDK loads (CAR-433): late enough that
 * the first page after a start (an update's restart) has the CPU, early
 * enough that an agent's first call rarely waits for it.
 */
const MCP_WARM_MS = 10_000;

export interface StartedServer {
	/** Where it listens: `http://<host>:<port>`, no key. */
	url: string;
	/**
	 * The access key its pages need (a bind beyond loopback, or a public
	 * URL), else null.
	 */
	key: string | null;
	/** Where people open it, when a proxy serves it (`serve.publicUrl`). */
	publicUrl: string | null;
	/**
	 * Settles once what starts after listening (the mailbox, cache upkeep,
	 * maintenance) has started; never rejects.
	 */
	background: Promise<void>;
	/** Closes every review and the listener, and removes server.json. */
	close(): Promise<void>;
}

/**
 * `crb serve`: one server for every review of this machine. Host and port
 * come from config.json unless given; any host but loopback, or a
 * `serve.publicUrl` (a proxy in front), needs the access key (kept in the
 * state dir; `newKey` rotates it). Writes
 * server.json once listening, so a failed bind leaves another's alone.
 */
export async function startServer(opts: {
	host?: string;
	port?: number;
	webRoot?: string;
	newKey?: boolean;
	/** Startup steps and config problems (crb serve: stderr). */
	log?: (message: string) => void;
	/**
	 * Stops crb with this exit code (crb serve's shutdown), for an update's
	 * restart; omitted, the server offers no updates.
	 */
	exit?: (code: number) => void;
}): Promise<StartedServer> {
	const log = opts.log ?? (() => {});
	// Each step is a span of the startup trace (startup.ts, CAR-420).
	const { config, problems } = await startupStep("config", () => readConfig());
	// While the mailbox is on, what crb serve writes to stderr also goes to
	// serve-own.log, however it was started (telemetry/ownLog.ts).
	let mailboxOn = config.telemetry !== undefined;
	const stopOwnLog = startupStep("own log", () =>
		startOwnLog({ enabled: () => mailboxOn }),
	);
	for (const problem of problems) log(`config: ${problem}`);
	const host = opts.host ?? config.serve.host;
	const port = opts.port ?? config.serve.port;
	const loopback = LOOPBACK.has(host);
	const publicUrl = config.serve.publicUrl ?? null;
	if (publicUrl && port !== config.serve.port) {
		log(
			`serve.publicUrl is for port ${config.serve.port}; links from this server (port ${port}) may open another`,
		);
	}
	// A new key is kept only once this server listens: a failed start must
	// not change the key a running server checks.
	const fresh = opts.newKey ? newKey() : null;
	// A proxy reaches a loopback bind for anyone it serves: keyed too.
	const key =
		loopback && !publicUrl
			? null
			: (fresh ?? (await startupStep("access key", () => accessKey())));

	// Agent checkouts left by servers that stopped (none is open here yet).
	await startupStep("agent checkouts", () =>
		sweepStaleCheckouts(new Set()).catch(() => {}),
	);
	// Test-only routes, only with the harness's token (testHooks.ts).
	const hooksEnv = process.env[TEST_HOOKS_ENV];
	// Not passed on: no gh, git or agent this server runs may call them.
	delete process.env[TEST_HOOKS_ENV];
	const testHooks = testHookToken(hooksEnv);
	if (hooksEnv && !testHooks) {
		log(`${TEST_HOOKS_ENV} is not a 32-hex token: test hooks off`);
	}
	let url = "";
	let actualPort = port;
	const { registry, home, updater } = startupStep("services", () => {
		// One gh login for the server: every open and Home read it from here.
		const viewers = new ViewerCache();
		const registry = new SessionRegistry({ viewers });
		return {
			registry,
			// Home reads GitHub only when its page asks (no timer to stop).
			home: new HomeService({
				config: configAccess(readConfig, updateConfig),
				viewers,
				// Kept across restarts: Home's first load after one doesn't wait.
				teams: new ViewerTeams({ file: teamsFile() }),
			}),
			updater: updaterFor({
				build: BUILD,
				off: serveChecksOff({
					canRestart: opts.exit !== undefined,
					configCheck: config.updates.check,
				}),
				...(config.updates.channel ? { channel: config.updates.channel } : {}),
				// Global settings' switch: the same setting as a hand edit.
				saveChannel: saveUpdateChannel,
				// Auto-install (CAR-423): off unless config.json says so; it
				// waits for an agent's turn as for a request.
				...(config.updates.autoInstall ? { autoInstall: true } : {}),
				saveAutoInstall: saveUpdateAutoInstall,
				busyElsewhere: () =>
					registry.list().some(({ session }) => session.agent?.join.inTurn()),
				exit: (code) => opts.exit?.(code),
				port: () => actualPort,
			}),
		};
	});
	const app = await startupStep("app", () =>
		buildApp(registry, {
			updater,
			home,
			accessKey: key,
			loopback,
			...(publicUrl ? { publicUrl } : {}),
			webRoot: opts.webRoot,
			baseUrl: () => publicUrl ?? url,
			progress: log,
			testHooks,
		}),
	);
	try {
		await startupStep("listen", () => app.listen({ port, host }));
	} catch (error) {
		stopOwnLog();
		await registry.closeAll();
		if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
			throw new Error(`Port ${port} on ${host} is already in use`);
		}
		throw error;
	}
	const address = app.server.address();
	actualPort = typeof address === "object" && address ? address.port : port;
	setServerPort(actualPort);
	setServerMcp(selfMcp(host, actualPort, key));
	const urlHost = host.includes(":") ? `[${host}]` : host;
	url = `http://${urlHost}:${actualPort}`;
	await startupStep("server state", async () => {
		if (fresh) await rotateAccessKey(fresh);
		await writeServerState({
			url,
			host,
			port: actualPort,
			pid: process.pid,
			startedAt: new Date().toISOString(),
			version: BUILD,
			...(key ? { keyed: true } : {}),
			...(publicUrl ? { publicUrl } : {}),
			...(tracer().dir ? { traceDir: tracer().dir as string } : {}),
		});
	});

	// Asks npm in the background: never delays or fails a start.
	startupStep("update check", () => {
		void updater.start().catch(() => {});
	});

	// What no request needs loads once it listens, off the first page's
	// way (CAR-433): each is a module tree a start would otherwise load
	// before listening. Started in order, from the next turn of the loop:
	// crb serve says it listens first (main.ts). close() waits for them to
	// start, then stops them; once it began, none starts.
	let stopping = false;
	const background = (async () => {
		await new Promise((next) => setImmediate(next));
		if (stopping) return null;
		// The telemetry mailbox (docs/telemetry-mailbox.md): off unless config
		// names one; read anew each minute, so turning it on needs no restart.
		const mailbox = await startupStep("mailbox timer", async () => {
			const { startMailboxTimer } = await import("./telemetry/schedule.js");
			return startMailboxTimer({
				readConfig,
				traceDir: () => tracer().dir,
				log,
				onState: (on) => {
					mailboxOn = on;
				},
			});
		});
		// Keeps the derived disk caches bounded, off every request (CAR-338).
		const stopUpkeep = await startupStep("cache upkeep", async () => {
			const { startCacheUpkeep } = await import("./diskCaches.js");
			return stopping ? null : startCacheUpkeep();
		});
		// Packs each clone once a day while it is idle (maintenance.ts). Not
		// under the test harness: its gits would be a test's leftovers.
		const maintenance = await startupStep("maintenance", async () => {
			const { maintenanceOn, startMaintenance } = await import(
				"./maintenance.js"
			);
			return !stopping && maintenanceOn(testHooks)
				? startMaintenance({ log })
				: null;
		});
		return { mailbox, stopUpkeep, maintenance };
	})();
	// A start that can't load one runs without it (as a failed update check).
	background.catch((error: unknown) =>
		log(`background start failed: ${(error as Error).message}`),
	);
	// The MCP SDK, for an agent's first /mcp call: once the first page had
	// the CPU to itself (mcp/routes.ts's loadMcp). Its compiled code is
	// kept for the next start's warm-up, as main.ts keeps the start's.
	const warmMcp = setTimeout(() => {
		if (stopping) return;
		void loadMcp().then(
			() => {
				try {
					flushCompileCache();
				} catch {
					// Only the next warm-up is slower.
				}
			},
			() => {},
		);
	}, MCP_WARM_MS);
	warmMcp.unref();

	let closed: Promise<void> | null = null;
	return {
		url,
		key,
		publicUrl,
		background: background.then(
			() => {},
			() => {},
		),
		close: () => {
			closed ??= (async () => {
				stopping = true;
				clearTimeout(warmMcp);
				updater.stop();
				const started = await background.catch(() => null);
				await started?.mailbox.stop();
				stopOwnLog();
				await started?.stopUpkeep?.();
				await started?.maintenance?.stop();
				await removeServerState();
				await app.close();
				// Their background reads of GitHub and the clones stop with them.
				await registry.closeAll();
			})();
			return closed;
		},
	};
}

/**
 * crb's own /mcp as an agent it spawns reaches it: this machine, so the
 * bound address (loopback for a wildcard bind), never serve.publicUrl.
 */
export function selfMcp(
	host: string,
	port: number,
	key: string | null,
): { url: string; key: string | null } {
	const wildcard = host === "0.0.0.0" || host === "::" || host === "";
	const h = wildcard ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
	return { url: `http://${h}:${port}/mcp`, key };
}
