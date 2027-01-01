import { flushCompileCache } from "node:module";
import { join } from "node:path";
import { killHelpers } from "./agent/acp.js";
import { sweepStaleCheckouts } from "./agent/checkout.js";
import { setServerMcp, setServerPort } from "./agent/host.js";
import { buildApp, triageSlots } from "./app.js";
import {
	readConfig,
	saveUpdateAutoInstall,
	saveUpdateChannel,
	updateConfig,
} from "./config.js";
import { booksSettled } from "./glossary/books.js";
import { configAccess, HomeService } from "./home/homeService.js";
import { teamsFile, ViewerTeams } from "./home/teams.js";
import { loadMcp } from "./mcp/routes.js";
import { cacheDir } from "./paths.js";
import { SessionRegistry } from "./registry.js";
import {
	accessKey,
	newKey,
	removeServerState,
	rotateAccessKey,
	writeServerState,
} from "./serverState.js";
import { Session } from "./session.js";
import { runShutdown, type ShutdownStep } from "./shutdown.js";
import { startupStep } from "./startup.js";
import { startOwnLog } from "./telemetry/ownLog.js";
import { TEST_HOOKS_ENV, testHookToken } from "./testHooks.js";
import { tracer } from "./trace.js";
import { AutoAnalysis, autoPollOn, openWith } from "./triage/auto.js";
import { TriageQueue } from "./triage/queue.js";
import { openToAnalyze } from "./triage/queueReview.js";
import { serveChecksOff, updaterFor } from "./update/updater.js";
import { BUILD } from "./version.js";
import { ViewerCache, viewerFile } from "./viewerCache.js";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * How long after listening the MCP SDK loads (CAR-433): late enough that
 * the first page after a start (an update's restart) has the CPU, early
 * enough that an agent's first call rarely waits for it.
 * `$CRB_MCP_WARM_MS` sets another (`off`: none, so a test sees the first
 * /mcp call load it).
 */
const MCP_WARM_MS = 10_000;

/** The warm-up's delay from `$CRB_MCP_WARM_MS`; null: off. */
export function mcpWarmMs(value: string | undefined): number | null {
	if (value === undefined || value === "") return MCP_WARM_MS;
	if (value === "off") return null;
	return /^\d+$/.test(value) ? Number(value) : MCP_WARM_MS;
}

/** Stops what a background start started. */
type Stop = () => Promise<void> | void;

/**
 * Something crb serve starts once it listens (CAR-433): `load` imports it
 * (a startup step of `name`), and the function it returns starts it,
 * giving its stop, or null when it doesn't run here.
 */
export interface BackgroundStart {
	name: string;
	load: () => Promise<() => Stop | null>;
}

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
	 * maintenance, the artifact sync) has started; never rejects.
	 */
	background: Promise<void>;
	/**
	 * Closes every review and the listener, and removes server.json, each
	 * step bounded (serverShutdownSteps), then runs `after`'s steps (crb
	 * serve's: its gits, telemetry).
	 */
	close(opts?: { after?: ShutdownStep[] }): Promise<void>;
}

/** How long each shutdown step may take (CAR-601). */
export const SHUTDOWN_CAPS = {
	/** The background starts' stops (the mailbox, upkeep, maintenance). */
	background: 2_000,
	/** server.json and the listener (it drops its connections). */
	listener: 2_000,
	/** Each review's close: its reads, its agent (killed at exit after). */
	sessions: 3_000,
	/**
	 * Review data's writes under way. Long: a restart must not lose a
	 * mark; only a hung git or gh gets here.
	 */
	writes: 30_000,
	/**
	 * The agents a cut close left running, and the timed gits: killed. On
	 * Windows one blocking look (killHelpers), which no cap can cut: its
	 * own bound (winTree's EXIT_LOOK_MS, 3 s) is the real one.
	 */
	helpers: 5_000,
} as const;

/**
 * crb serve's shutdown (CAR-601), in order: what runs in the background,
 * the listener, the reviews (reads stopped, agents closed), then the
 * writes under way, waited for even when the reviews' close was cut short,
 * then the agents a cut close left running and the timed gits, killed.
 */
export function serverShutdownSteps(o: {
	stopBackground: () => Promise<void>;
	closeListener: () => Promise<void>;
	closeSessions: () => Promise<void>;
	writesSettled: () => Promise<void>;
	killHelpers: () => void;
	caps?: Partial<Record<keyof typeof SHUTDOWN_CAPS, number>>;
}): ShutdownStep[] {
	const cap = (k: keyof typeof SHUTDOWN_CAPS) =>
		o.caps?.[k] ?? SHUTDOWN_CAPS[k];
	return [
		{
			name: "stop background",
			capMs: cap("background"),
			run: o.stopBackground,
		},
		{ name: "close listener", capMs: cap("listener"), run: o.closeListener },
		{ name: "close sessions", capMs: cap("sessions"), run: o.closeSessions },
		{ name: "flush writes", capMs: cap("writes"), run: o.writesSettled },
		{ name: "stop helpers", capMs: cap("helpers"), run: o.killHelpers },
	];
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
	/** What starts once it listens; default defaultBackground's (tests). */
	background?: BackgroundStart[];
	/** The MCP SDK's warm-up (tests); default loadMcp after `$CRB_MCP_WARM_MS`. */
	mcpWarmUp?: { afterMs: number | null; load: () => Promise<unknown> };
	/** Other caps for the shutdown's steps (tests); default SHUTDOWN_CAPS. */
	shutdownCaps?: Partial<Record<keyof typeof SHUTDOWN_CAPS, number>>;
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
	const { registry, home, triage, updater } = startupStep("services", () => {
		// One gh login for the server: every open and Home read it from here.
		// Its last login kept across restarts: Home's first load after one
		// doesn't wait for it (CAR-462).
		const viewers = new ViewerCache({ file: viewerFile() });
		const registry = new SessionRegistry({ viewers });
		// Home reads GitHub only when its page asks (no timer to stop).
		const home = new HomeService({
			config: configAccess(readConfig, updateConfig),
			viewers,
			// Kept across restarts: Home's first load after one doesn't wait.
			teams: new ViewerTeams({ file: teamsFile() }),
		});
		// Beside the clones, as the agents' claims are: servers that share the
		// one share the other.
		const self = () => ({ pid: process.pid, port: actualPort });
		const queue = new TriageQueue({
			dir: join(cacheDir(), "triage-queue"),
			self,
			open: (pr, by) => openWith(auto, openToAnalyze(home, registry))(pr, by),
		});
		registry.triageQueue = queue;
		const slots = triageSlots(registry, home, queue);
		const auto = new AutoAnalysis({ home, slots, queue, self });
		return {
			registry,
			triage: { slots, queue, auto },
			home,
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
			triage,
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
	// before listening. From the next turn of the loop (crb serve says it
	// listens first: main.ts), one after another, each on its own: one
	// that fails is logged and the rest still start. close() waits for the
	// one under way, then stops every one that started; none starts after.
	let stopping = false;
	const stops: Stop[] = [];
	const starts =
		opts.background ??
		defaultBackground({
			log,
			testHooks,
			registry,
			auto: triage.auto,
			mailboxOn: (on) => {
				mailboxOn = on;
			},
		});
	const background = (async () => {
		await new Promise((next) => setImmediate(next));
		for (const { name, load } of starts) {
			if (stopping) return;
			try {
				await startupStep(name, async () => {
					const begin = await load();
					if (stopping) return;
					const stop = begin();
					if (stop) stops.push(stop);
				});
			} catch (error) {
				log(`${name} failed to start: ${(error as Error).message}`);
			}
		}
	})();
	// The MCP SDK, for an agent's first /mcp call: once the first page had
	// the CPU to itself (mcp/routes.ts's loadMcp). Its compiled code is
	// kept for the next start's warm-up, as main.ts keeps the start's.
	const warmUp = opts.mcpWarmUp ?? {
		afterMs: mcpWarmMs(process.env.CRB_MCP_WARM_MS),
		load: loadMcp,
	};
	const warmMcp =
		warmUp.afterMs === null
			? null
			: setTimeout(() => {
					if (stopping) return;
					warmUp.load().then(
						() => {
							try {
								flushCompileCache();
							} catch {
								// Only the next warm-up is slower.
							}
						},
						(error: unknown) =>
							log(`mcp warm-up failed: ${(error as Error).message}`),
					);
				}, warmUp.afterMs);
	warmMcp?.unref();

	let closed: Promise<void> | null = null;
	return {
		url,
		key,
		publicUrl,
		background,
		close: (closeOpts = {}) => {
			closed ??= (async () => {
				stopping = true;
				if (warmMcp) clearTimeout(warmMcp);
				updater.stop();
				const steps = serverShutdownSteps({
					stopBackground: async () => {
						// Not waited for: a poll may be on a slow read of Home, and
						// does nothing more once that is over.
						void triage.auto.stop();
						await triage.queue.close();
						await background;
						for (const stop of stops.splice(0).reverse()) {
							try {
								await stop();
							} catch (error) {
								log(`stopping failed: ${(error as Error).message}`);
							}
						}
					},
					closeListener: async () => {
						await removeServerState();
						await app.close();
					},
					// Their background reads of GitHub and the clones stop with them.
					closeSessions: () => registry.closeAll(),
					// The books are every review's: one store per process.
					writesSettled: async () => {
						await Promise.all([Session.writesSettled(), booksSettled()]);
					},
					killHelpers,
					...(opts.shutdownCaps ? { caps: opts.shutdownCaps } : {}),
				});
				await runShutdown([...steps, ...(closeOpts.after ?? [])], {
					log,
					// A restart's: in the update's trace (the next crb's).
					onStep: (t) =>
						updater.shutdownStep({
							name: t.name,
							startMs: t.startMs,
							endMs: t.endMs,
							attrs: { "shutdown.cut": t.cut },
							...(t.error ? { error: t.error } : {}),
						}),
				});
				stopOwnLog();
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

/**
 * crb serve's background starts (CAR-433): the mailbox, cache upkeep,
 * maintenance, the artifact sync, the automatic analysis.
 */
function defaultBackground(o: {
	log: (message: string) => void;
	testHooks: string | null;
	registry: SessionRegistry;
	auto: AutoAnalysis;
	mailboxOn: (on: boolean) => void;
}): BackgroundStart[] {
	return [
		{
			// The telemetry mailbox (docs/telemetry-mailbox.md): off unless
			// config names one; read anew each minute, so turning it on needs
			// no restart.
			name: "mailbox timer",
			load: async () => {
				const { startMailboxTimer } = await import("./telemetry/schedule.js");
				return () => {
					const timer = startMailboxTimer({
						readConfig,
						traceDir: () => tracer().dir,
						log: o.log,
						onState: o.mailboxOn,
					});
					return () => timer.stop();
				};
			},
		},
		{
			// Keeps the derived disk caches bounded, off every request (CAR-338).
			name: "cache upkeep",
			load: async () => {
				const { startCacheUpkeep } = await import("./diskCaches.js");
				return () => startCacheUpkeep();
			},
		},
		{
			// Packs each clone once a day while it is idle (maintenance.ts).
			// Not under the test harness: its gits would be a test's leftovers.
			name: "maintenance",
			load: async () => {
				const { maintenanceOn, startMaintenance } = await import(
					"./maintenance.js"
				);
				return () => {
					if (!maintenanceOn(o.testHooks)) return null;
					const m = startMaintenance({ log: o.log });
					return () => m.stop();
				};
			},
		},
		{
			// The open reviews' GitHub artifacts kept in step with no page
			// (CAR-617, artifacts/tick.ts). Not under the test harness: its gh
			// calls would be a test's leftovers.
			name: "artifact sync",
			load: async () => {
				const { artifactSyncOn, startArtifactSync } = await import(
					"./artifacts/tick.js"
				);
				return () => {
					if (!artifactSyncOn(o.testHooks)) return null;
					const sync = startArtifactSync({
						open: () => o.registry.list(),
						log: o.log,
					});
					return () => sync.stop();
				};
			},
		},
		{
			// The automatic analysis's poll (CAR-604): it reads only config.json
			// while the setting is off.
			name: "automatic analysis",
			load: async () => () => {
				// close() stops it, with what a page's switch started.
				if (autoPollOn(o.testHooks)) o.auto.start();
				return null;
			},
		},
	];
}
