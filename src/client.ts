import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	mkdir,
	open as openFile,
	readFile,
	rename,
	stat,
} from "node:fs/promises";
import { join } from "node:path";
import { parseAsOf } from "./server/asOf.js";
import { withRepoLock } from "./server/clone.js";
import { parsePrArg, resolvePrRef } from "./server/gh.js";
import { stateDir } from "./server/paths.js";
import { parseHead } from "./server/pinnedHead.js";
import {
	accessKey,
	readLiveServerState,
	type ServerState,
} from "./server/serverState.js";
import { parseTraceparent } from "./server/trace.js";
import {
	BUILD,
	type BuildInfo,
	mismatchMessage,
	sameBuild,
	VERSION_HEADER,
} from "./server/version.js";
import {
	type ActivityAnswer,
	activityPathOf,
	REQUEST_ID_HEADER,
} from "./shared/activity.js";
import {
	type CloneState,
	clonePathOf,
	firstCloneMessage,
} from "./shared/firstClone.js";

/**
 * `crb <pr>`, the thin client: finds this machine's `crb serve` through
 * server.json (starting one when there's none), asks it for the PR's
 * review and prints the review's URL, the only line on stdout.
 */

/** A review id (a ULID, lowercase). */
const REVIEW_ID = /^[0-9a-hjkmnp-tv-z]{26}$/;

/** Why the client gave up: printed as `crb: <message>`, exit 1. */
export class ClientError extends Error {}

export interface ClientRequest {
	pr: string;
	cwd: string;
	head?: string;
	asOf?: string;
	viewer?: string;
	/** `--review <id>` (hidden, CAR-334): an earlier review of the PR, read-only. */
	review?: string;
	/** Open the review in the browser (`--open`). */
	open?: boolean;
}

/** A started `crb serve`: when it exits, if it does. */
export interface SpawnedServer {
	exited: Promise<number | null>;
}

export interface ClientDeps {
	out?: (line: string) => void;
	/** stderr's lines (the first-clone notice); default process.stderr. */
	err?: (line: string) => void;
	/** How often a waiting open asks whether its repo is cloning (ms). */
	clonePollMs?: number;
	/** A waiting open prints its steps only after this long (ms; CAR-296). */
	stepAfterMs?: number;
	/** …asking the server this often (ms). */
	stepPollMs?: number;
	openUrl?: (url: string) => Promise<unknown>;
	/** Starts `crb serve` in the background (default: detached, logging to serve.log). */
	spawnServer?: () => SpawnedServer;
	/** This crb's build (tests pretend to be another). */
	build?: BuildInfo;
	/** How long to wait for a started server (ms). */
	startTimeoutMs?: number;
}

const START_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 3_000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

const serveLog = () => join(stateDir(), "serve.log");

/** The cookie that carries the key to a server beyond loopback (access.ts). */
async function authHeaders(s: ServerState): Promise<Record<string, string>> {
	if (LOOPBACK.has(s.host) && !s.keyed) return {};
	return { cookie: `crb_key_${s.port}=${await accessKey()}` };
}

/**
 * The server server.json names, if it is one: its pid is alive and it
 * answers as crb (a reused pid, or a server that hung, doesn't).
 */
export async function findServer(): Promise<ServerState | null> {
	const s = await readLiveServerState();
	if (!s) return null;
	try {
		const res = await fetch(`${s.url}/api/version`, {
			headers: await authHeaders(s),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		const body = (await res.json()) as Partial<BuildInfo>;
		return res.ok && typeof body.version === "string" ? s : null;
	} catch {
		return null;
	}
}

/** `crb serve`, detached, its output to serve.log. */
async function spawnDetached(): Promise<SpawnedServer> {
	await mkdir(stateDir(), { recursive: true });
	await trimLog();
	const log = await openFile(serveLog(), "a", 0o600);
	try {
		const script = process.argv[1];
		if (!script) throw new ClientError("Can't tell how crb was started");
		const child = spawn(
			process.execPath,
			[...process.execArgv, script, "serve"],
			// Not the caller's cwd: the server outlives it (a removed worktree).
			{ detached: true, stdio: ["ignore", log.fd, log.fd], cwd: stateDir() },
		);
		const exited = new Promise<number | null>((done) => {
			child.once("exit", (code) => done(code));
			child.once("error", () => done(-1));
		});
		child.unref();
		return { exited };
	} finally {
		await log.close();
	}
}

/** serve.log grows with every start: past 1 MB it moves to serve.log.1. */
const LOG_LIMIT = 1024 * 1024;
export async function trimLog(limit = LOG_LIMIT): Promise<void> {
	const size = await stat(serveLog()).then(
		(s) => s.size,
		() => 0,
	);
	if (size > limit) await rename(serveLog(), `${serveLog()}.1`);
}

async function logTail(): Promise<string> {
	const text = await readFile(serveLog(), "utf8").catch(() => "");
	return text.trim().split("\n").slice(-5).join("\n");
}

/**
 * The running server; none running (no server.json, a dead pid, no crb
 * there) starts one and waits for it. A lock in the state dir makes two
 * clients starting at once end up with one server.
 */
export async function ensureServer(
	deps: ClientDeps = {},
): Promise<ServerState> {
	const running = await findServer();
	if (running) return running;
	const timeoutMs = deps.startTimeoutMs ?? START_TIMEOUT_MS;
	return withRepoLock(
		join(stateDir(), "serve"),
		async () => {
			const again = await findServer();
			if (again) return again;
			const { exited } = deps.spawnServer
				? deps.spawnServer()
				: await spawnDetached();
			let exitCode: number | null | undefined;
			void exited.then((code) => {
				exitCode = code;
			});
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				const started = await findServer();
				if (started) return started;
				if (exitCode !== undefined) {
					throw new ClientError(
						`crb serve exited (${exitCode}); ${serveLog()} says:\n${await logTail()}`,
					);
				}
				if (Date.now() > deadline) {
					throw new ClientError(
						`crb serve did not start in ${timeoutMs / 1000} s; see ${serveLog()}`,
					);
				}
				await new Promise((r) => setTimeout(r, 100));
			}
		},
		{ timeoutMs: timeoutMs + 10_000 },
	);
}

/** The request's PR as the server takes it: a URL or owner/repo#n. */
async function prForServer(pr: string, cwd: string): Promise<string> {
	const parsed = parsePrArg(pr);
	if ("owner" in parsed) return pr;
	const ref = await resolvePrRef(pr, cwd);
	return `${ref.owner}/${ref.repo}#${ref.number}`;
}

const CLONE_POLL_MS = 500;

/**
 * Asks the server, until stop(), whether it is cloning `owner/repo` for the
 * first time, and says so on stderr once when it is. A poll, not a stream
 * of the open's progress: the server's answer is the repo's (an open that
 * joined another's, or waits on another's clone, learns it too), and the
 * open's own request stays one JSON answer. A clone shorter than a poll
 * goes unsaid, as it should. A failed poll says nothing.
 */
function watchFirstClone(
	server: ServerState,
	owner: string,
	repo: string,
	deps: ClientDeps,
): { stop: () => Promise<void> } {
	const err = deps.err ?? ((line) => process.stderr.write(`${line}\n`));
	const every = deps.clonePollMs ?? CLONE_POLL_MS;
	const stopped = new AbortController();
	const loop = (async () => {
		const headers = {
			[VERSION_HEADER]: JSON.stringify(deps.build ?? BUILD),
			...(await authHeaders(server)),
		};
		while (!stopped.signal.aborted) {
			try {
				const res = await fetch(`${server.url}${clonePathOf(owner, repo)}`, {
					headers,
					signal: stopped.signal,
				});
				const state = (await res.json()) as Partial<CloneState>;
				if (res.ok && state.cloning === true && !stopped.signal.aborted) {
					err(firstCloneMessage(`${owner}/${repo}`));
					return;
				}
			} catch {
				// Stopped, or the server is busy: the open itself reports failures.
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, every);
				stopped.signal.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						resolve();
					},
					{ once: true },
				);
			});
		}
	})();
	return {
		stop: async () => {
			stopped.abort();
			await loop;
		},
	};
}

/** An open's steps are printed only once it has taken this long (ms). */
const STEP_AFTER_MS = 2_000;
/** …asked for this often. */
const STEP_POLL_MS = 500;

/** Waits `ms`, or less when `signal` stops it. */
const pause = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});

/**
 * Once the open (request `id`) has waited STEP_AFTER_MS, prints the step
 * it waits on, one line on stderr each time it changes (CAR-296), until
 * stop(). The first clone's step is CAR-291's line (watchFirstClone),
 * not printed twice. A failed ask prints nothing.
 */
function watchSteps(
	server: ServerState,
	id: string,
	deps: ClientDeps,
): { stop: () => Promise<void> } {
	const err = deps.err ?? ((line) => process.stderr.write(`${line}\n`));
	const stopped = new AbortController();
	const loop = (async () => {
		await pause(deps.stepAfterMs ?? STEP_AFTER_MS, stopped.signal);
		// A fast open: nothing to read (not even the key), nothing to say.
		if (stopped.signal.aborted) return;
		let headers: Record<string, string>;
		try {
			headers = {
				[VERSION_HEADER]: JSON.stringify(deps.build ?? BUILD),
				...(await authHeaders(server)),
			};
		} catch {
			// No key to ask with: the open itself says what went wrong.
			return;
		}
		let last = "";
		while (!stopped.signal.aborted) {
			try {
				const res = await fetch(`${server.url}${activityPathOf([id])}`, {
					headers,
					signal: stopped.signal,
				});
				const body = (await res.json()) as Partial<ActivityAnswer>;
				const step = res.ok ? body.steps?.[id] : null;
				if (
					step &&
					step.name !== "crb: clone" &&
					step.label !== last &&
					!stopped.signal.aborted
				) {
					last = step.label;
					err(step.label);
				}
			} catch {
				// Stopped, or the server is busy: the open itself reports failures.
			}
			await pause(deps.stepPollMs ?? STEP_POLL_MS, stopped.signal);
		}
	})();
	return {
		stop: async () => {
			stopped.abort();
			await loop;
		},
	};
}

/** `crb <pr>`: prints the review's URL; ClientError when it can't. */
export async function runClient(
	req: ClientRequest,
	deps: ClientDeps = {},
): Promise<string> {
	// Checked here, so a typo fails before any server starts.
	const head = req.head;
	if (head !== undefined) parseHead(head);
	const asOf = req.asOf === undefined ? undefined : parseAsOf(req.asOf);
	if (head && asOf)
		throw new ClientError("--head can't be combined with --as-of");
	if (req.review !== undefined && !REVIEW_ID.test(req.review)) {
		throw new ClientError(`Invalid --review: ${req.review}`);
	}
	const pr = await prForServer(req.pr, req.cwd);

	const server = await ensureServer(deps);
	const build = deps.build ?? BUILD;
	// Its build, from server.json: a mismatch fails before any request (the
	// request's header is checked by the server too).
	if (!sameBuild(server.version, build)) {
		throw new ClientError(mismatchMessage(server.version, build));
	}
	let res: Response;
	// While the open waits: one line on stderr if it is crb's first clone of
	// the repo (CAR-291), which can take long.
	const parsed = parsePrArg(pr);
	const watch =
		"owner" in parsed
			? watchFirstClone(server, parsed.owner, parsed.repo, deps)
			: null;
	// …and, once it is slow, what it waits on (CAR-296).
	const requestId = randomBytes(12).toString("base64url");
	const steps = watchSteps(server, requestId, deps);
	try {
		res = await fetch(`${server.url}/api/reviews`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[VERSION_HEADER]: JSON.stringify(build),
				[REQUEST_ID_HEADER]: requestId,
				// The server's span of this open goes under the caller's (a test's).
				...(parseTraceparent(process.env.TRACEPARENT)
					? { traceparent: process.env.TRACEPARENT }
					: {}),
				...(await authHeaders(server)),
			},
			body: JSON.stringify({
				pr,
				...(head !== undefined ? { head } : {}),
				...(asOf !== undefined ? { asOf } : {}),
				...(req.viewer !== undefined ? { viewer: req.viewer } : {}),
				...(req.review !== undefined ? { review: req.review } : {}),
			}),
		});
	} catch (error) {
		throw new ClientError(
			`Could not reach crb serve at ${server.url}: ${(error as Error).message}`,
		);
	} finally {
		await Promise.all([watch?.stop(), steps.stop()]);
	}
	const body = (await res.json().catch(() => ({}))) as {
		url?: unknown;
		error?: unknown;
	};
	if (!res.ok || typeof body.url !== "string") {
		throw new ClientError(
			typeof body.error === "string"
				? body.error
				: `crb serve answered ${res.status}`,
		);
	}
	const url = body.url;
	(deps.out ?? ((line) => process.stdout.write(`${line}\n`)))(url);
	if (req.open) {
		const openUrl =
			deps.openUrl ?? (async (u: string) => (await import("open")).default(u));
		await openUrl(url).catch((error: unknown) => {
			console.error(`crb: could not open the browser: ${String(error)}`);
		});
	}
	return url;
}
