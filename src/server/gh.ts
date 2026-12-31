import { type ChildProcess, spawn } from "node:child_process";
import {
	type PresetMarker,
	parsePresetMarker,
} from "../shared/preset/marker.js";
import { MAX_PR_NUMBER, validOwnerRepo } from "../shared/repoPath.js";
import type { PrOverview } from "../shared/types.js";
import { beginCall } from "./activity.js";
import { headAsOf } from "./asOf.js";
import {
	GhError,
	LandedRefusedError,
	UnresolvedError,
	WriteRefusedError,
} from "./errors.js";
import { EXIT_DRAIN_MS, killTree, noteStallWatch, trackTree } from "./git.js";
import {
	AFTER_TRANSFER_STALL_MS,
	firstErrorLine,
	StderrReader,
} from "./gitStderr.js";
import { mapOverview } from "./overview.js";
import { type HeadSpec, needsCommentPages, pickHead } from "./pinnedHead.js";
import { slugify } from "./slug.js";
import { noteSpawn } from "./spawnWatch.js";
import { argsSummary, traceparent, tracer } from "./trace.js";

export { GhError, slugify, validOwnerRepo };

export interface PrRef {
	owner: string;
	repo: string;
	number: number;
}

export interface PrMeta {
	owner: string;
	repo: string;
	number: number;
	url: string;
	title: string;
	baseBranch: string;
	/**
	 * The commit GitHub takes the PR's base at (`baseRefOid`: the branch's
	 * base as of the PR's last update, kept once it's merged or closed); absent if GitHub gave
	 * none.
	 */
	baseOid?: string;
	headBranch: string;
	/** owner/repo of the head branch's repository. */
	headRepo: string;
	headOid: string;
	state: "OPEN" | "CLOSED" | "MERGED";
	/**
	 * When a merged or closed PR ended (GitHub's `mergedAt`, else
	 * `closedAt`), and who merged it (`mergedBy`); absent when GitHub gave
	 * none (CAR-527's banner).
	 */
	endedAt?: string;
	mergedBy?: string;
	/**
	 * The body's preset marker (CAR-334), when it has one; the body itself
	 * isn't kept.
	 */
	preset?: PresetMarker;
	/** The head repository is gone (a deleted fork): headRepo is the base's stand-in. */
	headRepoGone?: true;
}

const NOT_INSTALLED =
	"gh is not installed. Install it from https://cli.github.com";
const NOT_LOGGED_IN = "gh is not logged in. Run: gh auth login";

/**
 * GH_* variables (GH_HOST, GH_TOKEN, GH_CONFIG_DIR) pass through on purpose:
 * they are how the reviewer points gh at their account. Only what could make
 * gh prompt, page, colour or redirect `-R`-less commands is overridden.
 */
function ghEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	delete env.GH_REPO;
	delete env.GH_FORCE_TTY;
	delete env.CLICOLOR_FORCE;
	return {
		...env,
		GH_PROMPT_DISABLED: "1",
		GH_NO_UPDATE_NOTIFIER: "1",
		NO_COLOR: "1",
		GH_PAGER: "cat",
		PAGER: "cat",
	};
}

export interface GhResult {
	code: number | null;
	stdout: string;
	stderr: string;
	/** With `binary`: stdout's bytes (`stdout` then holds only its start). */
	raw?: Buffer;
}

/** How long a gh call, a read or a write, may take before crb kills it (0: no limit). */
export const GH_TIMEOUT_MS = 60_000;

/** How a gh call is run. */
interface GhRun {
	cwd?: string;
	/** Replaces process.env as the base environment for gh. */
	env?: NodeJS.ProcessEnv;
	/** Kills a gh that hangs (default GH_TIMEOUT_MS; 0 for no limit). */
	timeoutMs?: number;
	/** Kills gh when aborted (a session closing); it never starts once aborted. */
	signal?: AbortSignal;
	/** What is being read, for the messages ("the review threads"). */
	what?: string;
	/** Written to gh's stdin (a write's JSON body, `--input -`). */
	input?: string;
	/**
	 * Kills gh and what it started (git) once it has written nothing for
	 * this long (a `--progress` clone's updates; CAR-447), then fails with
	 * a GhStalledError once they are gone. Its stderr comes without the
	 * progress.
	 */
	stallMs?: number;
	/** A read's second try (spawnRead): on its span. */
	attempt?: number;
	/** stdout is bytes (GhResult.raw), not text. */
	binary?: boolean;
	/** Kills gh once its stdout is over this: GhTooLargeError. */
	maxBytes?: number;
}

/** A gh call killed for writing more than its `maxBytes`. */
export class GhTooLargeError extends GhError {}

/** A gh call killed for making no progress for its `stallMs`. */
export class GhStalledError extends GhError {}

/** The error an aborted gh call fails with. */
export class GhAbortedError extends GhError {}

/** Spans of each gh run, when $CRB_TRACE_DIR is set (trace.ts). */
const traced = tracer();

/** A gh call's name for its span: `pr view`, `api graphql`, `api repos/…`. */
function ghCommand(args: readonly string[]): string {
	const [a, b] = args;
	if (a !== "api") return b && !b.startsWith("-") ? `${a} ${b}` : (a ?? "?");
	const methods = new Set(["GET", "POST", "PATCH", "PUT", "DELETE"]);
	const path =
		args.slice(1).find((x) => !x.startsWith("-") && !methods.has(x)) ?? "";
	if (path === "graphql") return "api graphql";
	// Never a file's name or an asset's id (CAR-623).
	if (path.startsWith("https://uploads.github.com/")) return "api upload";
	if (path.startsWith("https://github.com/user-attachments/")) {
		return "api attachment";
	}
	const shape = path
		.replace(/^repos\/[^/]+\/[^/]+/, "repos")
		.replace(/\/compare\/.*/, "/compare")
		.replace(/\/\d+/g, "/N");
	return `api ${shape}`;
}

function spawnGh(args: string[], run: GhRun = {}): Promise<GhResult> {
	const { signal } = run;
	const timeoutMs = run.timeoutMs ?? 0;
	const what = run.what ?? `gh ${args.slice(0, 2).join(" ")}`;
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new GhAbortedError(`Stopped reading ${what}`));
			return;
		}
		const name = `gh ${ghCommand(args)}`;
		// What a request waiting on it says (activity.ts), always.
		const endStep = beginCall(name);
		const span = traced.enabled
			? traced.start(
					name,
					{
						args: argsSummary(args),
						...(run.attempt ? { attempt: run.attempt } : {}),
					},
					{
						kind: "client",
					},
				)
			: null;
		const env = ghEnv(run.env);
		// The fake gh's own span (tests) goes under this one.
		if (span?.context) env.TRACEPARENT = traceparent(span.context);
		noteSpawn("gh", args, name);
		const watched = run.stallMs !== undefined;
		const spawnedAt = Date.now();
		const child = spawn("gh", args, {
			cwd: run.cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			// Windows: no console window flashing up per call.
			windowsHide: true,
			// Stall-watched: its own process group, so its git goes with it.
			detached: watched,
		});
		if (watched) trackTree(child, spawnedAt);
		children.set(child, args);
		child.on("close", () => children.delete(child));
		child.on("error", () => children.delete(child));
		// Nothing to read but a write's body: gh sees its end at once.
		child.stdin.on("error", () => {});
		child.stdin.end(run.input ?? "");
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		const reader = watched ? new StderrReader() : null;
		// Its stderr as crb reads it: without a watched gh's progress, so
		// its error line (firstErrorLine: scrub.ts's errorLine) is a message.
		const stderrText = () =>
			reader ? reader.text() : Buffer.concat(err).toString("utf8");
		const bytes = () => (reader?.bytes == null ? {} : { bytes: reader.bytes });
		let stopped = false;
		const stop = (error: GhError) => {
			if (stopped) return;
			stopped = true;
			done();
			endStep();
			// What it printed before the kill says why it stalled.
			span?.end(
				{
					exit: "killed",
					...bytes(),
					stderr: firstErrorLine(stderrText()),
				},
				error.message,
			);
			child.stdout.destroy();
			child.stderr.destroy();
			if (!watched) {
				child.kill("SIGKILL");
				reject(error);
				return;
			}
			// Settles once gh and its tree are gone: a clone's partial dir
			// is removed next, which a live git would still hold (Windows).
			const exited =
				child.exitCode === null && child.signalCode === null
					? new Promise<void>((r) => {
							child.once("close", () => r());
							child.once("error", () => r());
						})
					: Promise.resolve();
			void Promise.all([exited, killTree(child)]).then(() => reject(error));
		};
		// A hung read fails rather than hold the page's data forever.
		const timer =
			timeoutMs > 0
				? setTimeout(
						() =>
							stop(
								new GhError(
									`GitHub took longer than ${timeoutMs / 1000} s to answer for ${what}`,
								),
							),
						timeoutMs,
					)
				: undefined;
		// Restarted by everything gh writes: only silence ends it.
		let stallTimer: ReturnType<typeof setTimeout> | undefined;
		const { stallMs } = run;
		// gh exited: no stall any more, whatever still holds its stderr.
		let exited = false;
		let drain: ReturnType<typeof setTimeout> | undefined;
		const watchStall = () => {
			if (stallMs === undefined || stopped || exited) return;
			noteStallWatch();
			clearTimeout(stallTimer);
			// Its own work once the transfer is done (gitStderr.ts).
			const ms = reader?.transferDone ? AFTER_TRANSFER_STALL_MS : stallMs;
			stallTimer = setTimeout(
				() =>
					stop(
						new GhStalledError(
							`GitHub sent nothing for ${ms / 1000} s for ${what}`,
						),
					),
				ms,
			);
		};
		watchStall();
		const onAbort = () => stop(new GhAbortedError(`Stopped reading ${what}`));
		signal?.addEventListener("abort", onAbort, { once: true });
		const done = () => {
			clearTimeout(timer);
			clearTimeout(stallTimer);
			clearTimeout(drain);
			signal?.removeEventListener("abort", onAbort);
		};
		let size = 0;
		child.stdout.on("data", (c: Buffer) => {
			size += c.length;
			if (run.maxBytes !== undefined && size > run.maxBytes) {
				stop(new GhTooLargeError(`Too large: ${what}`));
				return;
			}
			out.push(c);
			watchStall();
		});
		child.stderr.on("data", (c: Buffer) => {
			if (reader) reader.push(c.toString("utf8"));
			else err.push(c);
			watchStall();
		});
		child.on("error", (error: NodeJS.ErrnoException) => {
			endStep();
			span?.end(undefined, error.message);
			done();
			reject(
				new GhError(error.code === "ENOENT" ? NOT_INSTALLED : error.message),
			);
		});
		let finished = false;
		const finish = (code: number | null) => {
			if (stopped || finished) return; // Already settled (and its span ended).
			finished = true;
			endStep();
			const stderr = stderrText().trim();
			// A failure a read retries says so on its span (spawnRead).
			const t = code === 0 ? null : transientFailure(stderr);
			span?.end(
				code === 0
					? { exit: 0, ...bytes() }
					: {
							exit: code ?? -1,
							...bytes(),
							stderr: firstErrorLine(stderr),
							...(t
								? {
										"gh.failure": t.kind,
										...(t.kind === "unavailable"
											? { "http.status": t.status }
											: {}),
									}
								: {}),
						},
				// gh's line here, scrubbed (firstErrorLine); the reviewer's text is short.
				t
					? `${transientMessage(t)}: ${firstErrorLine(t.line) ?? ""}`
					: undefined,
			);
			done();
			const all = Buffer.concat(out);
			resolve({
				code,
				// Bytes: only their start as text (an `-i` answer's status).
				...(run.binary
					? { stdout: all.toString("latin1", 0, 8192), raw: all }
					: { stdout: all.toString("utf8") }),
				stderr,
			});
		};
		child.on("close", (code) => finish(code));
		// Stall-watched: settles from gh's exit code EXIT_DRAIN_MS after
		// its exit if something it started still holds its pipes (git.ts).
		if (watched) {
			child.once("exit", (code) => {
				exited = true;
				clearTimeout(stallTimer);
				if (stopped) return;
				drain = setTimeout(() => {
					child.stdout.destroy();
					child.stderr.destroy();
					finish(code);
				}, EXIT_DRAIN_MS);
			});
		}
	});
}

/** What `gh` says when there is no usable login. */
const LOGGED_OUT =
	/not logged in|not logged into|gh auth login|no oauth token|authentication failed|bad credentials|token .*(invalid|expired)/i;

/**
 * GitHub answered with a 5xx, in gh's forms only (a line of stderr each):
 * `gh api`'s "gh: HTTP 504" or "gh: <message> (HTTP 502)", other
 * commands' "HTTP 504: 504 Gateway Timeout (<url>)", and `gh auth
 * status`'s "- Error: HTTP 504: …" (under "The token … is invalid").
 */
const UNAVAILABLE = [
	/^(?:gh: )?HTTP (5\d\d)\b/,
	/\(HTTP (5\d\d)\)$/,
	/^- Error: HTTP (5\d\d)\b/,
];

/**
 * GitHub couldn't be reached: gh's "error connecting to <host>" (DNS), its
 * "Timeout trying to log in" (`gh auth status`), and Go's net errors as
 * they read on Linux and macOS ("read: connection reset by peer",
 * "connect: connection timed out", a dropped answer's bare ": EOF") and on
 * Windows, where Winsock's text follows "wsarecv:", "wsasend:" or
 * "connectex:" ("An existing connection was forcibly closed by the remote
 * host.", "…the connected party did not properly respond after a period of
 * time…", "…the target machine actively refused it.").
 */
const UNREACHABLE =
	/error connecting to |timeout trying to log in|i\/o timeout|connection timed out|did not properly respond|TLS handshake timeout|Client\.Timeout exceeded|context deadline exceeded|connection reset|forcibly closed by the remote host|broken pipe|connection refused|actively refused it|no route to host|network is unreachable|no such host|unexpected EOF|: EOF\.?$|\bwsarecv: |\bwsasend: |\bconnectex: |proxyconnect /i;

/**
 * A network failure's short cause for the reviewer (the whole line, with
 * addresses, stays on the span): first match wins.
 */
const UNREACHABLE_REASONS: [RegExp, string][] = [
	[/proxyconnect /i, "proxy failed"],
	[
		/timeout trying to log in|i\/o timeout|timed out|did not properly respond|TLS handshake timeout|Client\.Timeout exceeded|context deadline exceeded/i,
		"timed out",
	],
	[/connection reset|forcibly closed|broken pipe/i, "connection reset"],
	[/refused/i, "connection refused"],
	[/no route to host|network is unreachable/i, "network unreachable"],
	[/error connecting to |no such host/i, "host not found"],
	[/EOF\.?$/i, "connection closed"],
];

/** A failure a second try may not have: GitHub unavailable or unreachable. */
export type Transient =
	| { kind: "unavailable"; status: number; line: string }
	| { kind: "unreachable"; reason: string; line: string };

/** What gh's output says of GitHub's state, when it failed as a retry may fix. */
export function transientFailure(text: string): Transient | null {
	const lines = text.split("\n").map((l) => l.trim());
	for (const line of lines) {
		for (const re of UNAVAILABLE) {
			const status = re.exec(line)?.[1];
			if (status) return { kind: "unavailable", status: Number(status), line };
		}
	}
	const line = lines.find((l) => UNREACHABLE.test(l));
	if (line === undefined) return null;
	// gh's own DNS line is short already: "error connecting to <host>".
	const own = /^(?:gh: )?(error connecting to \S+)$/.exec(line)?.[1];
	const reason =
		own ??
		UNREACHABLE_REASONS.find(([re]) => re.test(line))?.[1] ??
		"no connection";
	return { kind: "unreachable", reason, line };
}

/** The message of a read that failed as GitHub unavailable or unreachable. */
function transientMessage(t: Transient): string {
	return t.kind === "unavailable"
		? `GitHub is unavailable (HTTP ${t.status})`
		: `GitHub is unreachable (${t.reason})`;
}

/**
 * Whether `gh auth status`'s answer says the login is missing or invalid:
 * not when it couldn't ask GitHub (a 5xx, a network failure), which gh
 * reports as an invalid token too.
 */
function authSaysLoggedOut(auth: GhResult): boolean {
	const text = `${auth.stdout}\n${auth.stderr}`;
	return LOGGED_OUT.test(text) && transientFailure(text) === null;
}

/**
 * The pause before a read's one retry: `$CRB_GH_RETRY_MS` (tests shorten
 * it), else about a second.
 */
function retryPauseMs(): number {
	const raw = Number(process.env.CRB_GH_RETRY_MS);
	return Number.isFinite(raw) && raw >= 0 ? raw : 1000;
}

/** Reads not retried: a clone (long, git's own messages), gh's local auth. */
function retriable(args: readonly string[]): boolean {
	return !(args[0] === "auth" || (args[0] === "repo" && args[1] === "clone"));
}

/**
 * A read's gh run: one that fails as GitHub unavailable (a 5xx) or
 * unreachable (the network) runs once more after a short pause. Each try
 * is its own span (the failed one ends with its exit and `gh.failure`). Never
 * for writes (runWrite): one may have landed.
 */
async function spawnRead(args: string[], run: GhRun): Promise<GhResult> {
	const startMs = Date.now();
	const first = await spawnGh(args, run);
	if (first.code === 0 || !retriable(args)) return first;
	const t = transientFailure(first.stderr);
	if (!t) return first;
	// Both tries together keep the one read's limit: what the first used,
	// and the pause, come off the retry's; none left, no retry.
	const pauseMs = retryPauseMs();
	const limit = run.timeoutMs ?? 0;
	const left = limit > 0 ? limit - (Date.now() - startMs) - pauseMs : 0;
	if (limit > 0 && left <= 0) return first;
	const what = run.what ?? `gh ${args.slice(0, 2).join(" ")}`;
	await pause(pauseMs, run.signal, what);
	return spawnGh(args, { ...run, timeoutMs: left, attempt: 2 });
}

/** Waits `ms`, failing as aborted if `signal` aborts meanwhile. */
function pause(ms: number, signal: AbortSignal | undefined, what: string) {
	return new Promise<void>((resolve, reject) => {
		const aborted = () => new GhAbortedError(`Stopped reading ${what}`);
		if (signal?.aborted) {
			reject(aborted());
			return;
		}
		const endStep = beginCall("gh retry wait");
		const onAbort = () => {
			clearTimeout(timer);
			endStep();
			reject(aborted());
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			endStep();
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * The line that names the problem: git (run by gh) prints progress first and
 * its `fatal:`/`error:` line last; otherwise gh's own first line.
 */
function problemLine(text: string): string {
	const lines = text.split("\n").map((line) => line.trim());
	const fatal = lines.filter((line) => /^(fatal|error):/.test(line)).at(-1);
	return fatal ?? lines[0] ?? "";
}

/** gh processes started and not yet exited (a killed one until it is gone). */
const children = new Map<ChildProcess, readonly string[]>();

/**
 * gh calls still running and gh processes not yet exited (the test hook's
 * leak check), each as `gh <args>`.
 */
export function ghRunning(): { calls: string[]; children: string[] } {
	const show = (args: readonly string[]) =>
		`gh ${args.join(" ")}`.slice(0, 160);
	return {
		calls: [...inFlight].map((c) => show(c.args)),
		children: [...children.values()].map(show),
	};
}

/** gh calls (runGh, runWrite) started and not yet finished: their args. */
const inFlight = new Set<{ args: string[] }>();
let idleWaiters: (() => void)[] = [];

/** Counts a gh call from its start to its end, follow-up gh runs included. */
async function tracked<T>(args: string[], call: () => Promise<T>): Promise<T> {
	const entry = { args };
	inFlight.add(entry);
	try {
		return await call();
	} finally {
		inFlight.delete(entry);
		if (inFlight.size === 0) {
			const waiters = idleWaiters;
			idleWaiters = [];
			for (const w of waiters) w();
		}
	}
}

/**
 * Resolves once no gh call is running, nor starts within a timer tick of
 * the last one ending (a read's next page, a failed read's sibling).
 * Test fixtures await it before they take the fake gh off PATH: a call
 * still going would otherwise end on the real gh. With `timeoutMs`, fails
 * after that long naming the calls still running (a gate left held).
 */
export async function ghIdle(timeoutMs?: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const timedOut =
		timeoutMs === undefined
			? undefined
			: new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						const calls = [...inFlight].map(
							(c) => `gh ${c.args.join(" ").slice(0, 120)}`,
						);
						reject(
							new Error(
								`gh calls still running after ${timeoutMs / 1000} s:\n${calls.join("\n")}`,
							),
						);
					}, timeoutMs);
				});
	const idle = (async () => {
		for (;;) {
			if (inFlight.size > 0) {
				await new Promise<void>((resolve) => idleWaiters.push(resolve));
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			if (inFlight.size === 0) return;
		}
	})();
	try {
		await (timedOut !== undefined ? Promise.race([idle, timedOut]) : idle);
	} finally {
		clearTimeout(timer);
	}
}

/** Times a gh call found gh logged out (ViewerCache drops its login on one). */
let loggedOutSeen = 0;

/** How many gh calls so far found gh logged out. */
export function loggedOutCount(): number {
	return loggedOutSeen;
}

/** The error a call that found gh logged out fails with (counted). */
function loggedOut(): GhError {
	loggedOutSeen++;
	return new GhError(NOT_LOGGED_IN);
}

export function runGh(
	args: string[],
	opts: Parameters<typeof runGhNow>[1] = {},
): Promise<string> {
	return tracked(args, async () => (await runGhNow(args, opts)).stdout);
}

/**
 * A read whose stdout is bytes (a user-attachments asset, CAR-623), as
 * runGh reads; over `maxBytes` gh is killed (GhTooLargeError).
 */
export function runGhBytes(
	args: string[],
	opts: Parameters<typeof runGhNow>[1] & { maxBytes: number },
): Promise<Buffer> {
	return tracked(
		args,
		async () =>
			(await runGhNow(args, { ...opts, binary: true })).raw ?? Buffer.alloc(0),
	);
}

async function runGhNow(
	args: string[],
	opts: GhRun & {
		/**
		 * Takes a failed call's output anyway when this says it holds an
		 * answer (GraphQL's partial data, which gh exits 1 on).
		 */
		partial?: (stdout: string) => boolean;
	} = {},
): Promise<GhResult> {
	// The environment of the moment the call starts, for every gh it runs:
	// the logged-out check below starts later, when process.env (PATH, the
	// account) may have changed, and must ask the gh the call was made with.
	const env = { ...(opts.env ?? process.env) };
	const result = await spawnRead(args, {
		...opts,
		env,
		timeoutMs: opts.timeoutMs ?? GH_TIMEOUT_MS,
	});
	if (result.code === 0) return result;
	if (opts.partial?.(result.stdout)) return result;
	if (LOGGED_OUT.test(result.stderr)) throw loggedOut();
	// GitHub unavailable or unreachable: no login check (gh's would fail the
	// same way, and call the token invalid).
	const t = transientFailure(result.stderr);
	if (t) throw new GhError(transientMessage(t));
	// Whether gh is logged in (a failed `gh auth status` itself asks again:
	// one more local call, no branch on the call's args).
	const host = env.GH_HOST || "github.com";
	const auth = await spawnGh(
		["auth", "status", "--active", "--hostname", host],
		{ cwd: opts.cwd, env, signal: opts.signal },
	);
	if (auth.code !== 0 && authSaysLoggedOut(auth)) throw loggedOut();
	throw new GhError(
		problemLine(result.stderr) || `gh exited with code ${result.code}`,
	);
}

const PR_URL =
	/^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const PR_SHORT = /^([^/\s#]+)\/([^/\s#]+)#(\d+)$/;

export function parsePrArg(
	arg: string,
): { owner: string; repo: string; number: number } | { number: number } {
	const fail = () =>
		new GhError(`Not a PR: ${arg}. Use a PR URL, owner/repo#123 or a number`);
	const text = arg.trim();
	const full = PR_URL.exec(text) ?? PR_SHORT.exec(text);
	const raw = full ? full[3] : /^\d+$/.test(text) ? text : undefined;
	const number = Number(raw);
	if (!raw || number < 1 || number > MAX_PR_NUMBER) throw fail();
	if (!full) return { number };
	const [, owner, repo] = full;
	// Task 6 builds cache paths from these, so they must be plain path segments.
	if (!owner || !repo || !validOwnerRepo(owner, repo)) throw fail();
	return { owner, repo, number };
}

export async function resolvePrRef(arg: string, cwd: string): Promise<PrRef> {
	const parsed = parsePrArg(arg);
	if ("owner" in parsed) return parsed;
	const out = await runGh(["repo", "view", "--json", "nameWithOwner"], { cwd });
	const name = (safeJson(out) as { nameWithOwner?: unknown } | null)
		?.nameWithOwner;
	const [owner, repo, extra] = typeof name === "string" ? name.split("/") : [];
	// Plain path segments, as parsePrArg's: cache paths are built from them.
	if (!owner || !repo || extra !== undefined || !validOwnerRepo(owner, repo)) {
		throw new GhError(`Could not find the GitHub repository for ${cwd}`);
	}
	return { owner, repo, number: parsed.number };
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new GhError("gh returned output that is not JSON");
	}
}

function isNotFound(error: unknown): boolean {
	return (
		error instanceof GhError &&
		/could not resolve to a (pullrequest|repository)|no pull requests found|not found/i.test(
			error.message,
		)
	);
}

/** A read's way to stop its gh calls (Session.close). */
export interface ReadSignal {
	signal?: AbortSignal;
}

async function prView(
	ref: PrRef,
	fields: string,
	read: ReadSignal = {},
): Promise<unknown> {
	try {
		return safeJson(
			await runGh(
				[
					"pr",
					"view",
					String(ref.number),
					"-R",
					`${ref.owner}/${ref.repo}`,
					"--json",
					fields,
				],
				{ ...read, what: "the PR" },
			),
		);
	} catch (error) {
		if (isNotFound(error)) {
			throw new GhError(`PR ${ref.owner}/${ref.repo}#${ref.number} not found`);
		}
		throw error;
	}
}

function rec(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

const OID_FORM = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export async function fetchPrMeta(
	ref: PrRef,
	read: ReadSignal = {},
): Promise<PrMeta> {
	const v = rec(
		await prView(
			ref,
			"number,title,url,state,body,baseRefName,baseRefOid,headRefName,headRefOid,headRepository,headRepositoryOwner,mergedAt,mergedBy,closedAt",
			read,
		),
	);
	const { headRefOid, baseRefName, headRefName } = v;
	if (
		typeof headRefOid !== "string" ||
		typeof baseRefName !== "string" ||
		typeof headRefName !== "string"
	) {
		throw new GhError("gh returned an unexpected response for the PR");
	}
	const headOwner = rec(v.headRepositoryOwner).login;
	const headName = rec(v.headRepository).name;
	// A deleted fork has no head repository; the PR head still lives in the base repo.
	const headKnown =
		typeof headOwner === "string" && typeof headName === "string";
	const headRepo = headKnown
		? `${headOwner}/${headName}`
		: `${ref.owner}/${ref.repo}`;
	// The PR's own URL carries GitHub's canonical owner/repo spelling (and
	// follows renames); use it so every spelling maps to one cache dir and key.
	const url = typeof v.url === "string" ? v.url : "";
	const canonical = PR_URL.exec(url);
	const owner = canonical?.[1] ?? ref.owner;
	const repo = canonical?.[2] ?? ref.repo;
	if (!validOwnerRepo(owner, repo)) {
		throw new GhError("gh returned an unexpected response for the PR");
	}
	const preset = parsePresetMarker(typeof v.body === "string" ? v.body : null);
	const state: PrMeta["state"] =
		v.state === "CLOSED" || v.state === "MERGED" ? v.state : "OPEN";
	const isoOf = (t: unknown) =>
		typeof t === "string" && !Number.isNaN(Date.parse(t)) ? t : undefined;
	const endedAt =
		(state === "MERGED" ? isoOf(v.mergedAt) : undefined) ?? isoOf(v.closedAt);
	const mergedLogin = rec(v.mergedBy).login;
	const mergedBy =
		typeof mergedLogin === "string" && mergedLogin !== ""
			? mergedLogin
			: undefined;
	return {
		owner,
		repo,
		number: ref.number,
		url,
		title: typeof v.title === "string" ? v.title : "",
		baseBranch: baseRefName,
		...(typeof v.baseRefOid === "string" && OID_FORM.test(v.baseRefOid)
			? { baseOid: v.baseRefOid }
			: {}),
		headBranch: headRefName,
		headRepo,
		headOid: headRefOid,
		state,
		...(state !== "OPEN" && endedAt ? { endedAt } : {}),
		...(state === "MERGED" && mergedBy ? { mergedBy } : {}),
		...(preset ? { preset } : {}),
		...(headKnown ? {} : { headRepoGone: true as const }),
	};
}

/** Whether GitHub has commit `oid` in the PR's repo; throws when it can't be asked. */
export async function commitOnGithub(
	ref: PrRef,
	oid: string,
	read: ReadSignal = {},
): Promise<boolean> {
	const out = safeJson(
		await runGh(
			[
				"api",
				"graphql",
				"-f",
				"query=query CommitAt($owner: String!, $name: String!, $oid: GitObjectID!) { repository(owner: $owner, name: $name) { object(oid: $oid) { __typename } } }",
				"-f",
				`owner=${ref.owner}`,
				"-f",
				`name=${ref.repo}`,
				"-f",
				`oid=${oid}`,
			],
			{ ...read, what: "a commit" },
		),
	);
	const repo = rec(rec(out).data).repository;
	return rec(rec(repo).object).__typename === "Commit";
}

/** A page of a PR connection: from the start, or after a cursor. */
function connectionQuery(connection: string, nodeFields: string): string {
	return `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${connection}(first: 100, after: $endCursor) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { ${nodeFields} }
      }
    }
  }
}`;
}

const AUTHOR = "author { login __typename }";
/** A thread comment's author with their avatar (a 40px image: 20px at 2x). */
const COMMENT_AUTHOR = "author { login __typename avatarUrl(size: 40) }";
// A thread's summary: everything the lists need (grouping, sorting,
// counts, the card's header, the attention set) and the anchor of its
// code, without the comments' text and the opening one's diff hunk
// (threadContents reads those). Only authors and times for the comments
// (reply detection, the attention set and counting as of a cutoff), paged
// on past 100 (fetchThreadCommentPages), and the latest comment's author
// and time (last activity, and who spoke last, without the paging). The
// opener's original commit is where the clone takes its code from.
// Comment ids tie the timeline's review comments to their threads.
// Comments are dated by when they were published (commentTime.ts); `state`
// tells a pending one. Not their review's submission as well: on PR #99 it
// cost about 1 s more a page and never differed from `publishedAt`.
const COMMENT_TIMES = "createdAt publishedAt state";
/** A page of a thread's comments: where to read on from, past 100. */
const COMMENT_PAGE = "pageInfo { hasNextPage endCursor }";
const SUMMARY_COMMENT = `id ${COMMENT_AUTHOR} ${COMMENT_TIMES}`;
// What the viewer may do to it (reply, resolve, unresolve), and the
// opener's REST id, which a reply is posted to. `headOf`: the PR's head in
// the same answer, the commit its `line` counts on (thread placement).
const THREAD_PLACE = `id isResolved isOutdated path subjectType line originalLine startLine originalStartLine diffSide startDiffSide headOf: pullRequest { headRefOid } viewerCanReply viewerCanResolve viewerCanUnresolve`;
const THREAD_FIELDS = `${THREAD_PLACE} first: comments(first: 1) { nodes { id databaseId ${COMMENT_AUTHOR} ${COMMENT_TIMES} originalCommit { oid } } } latest: comments(last: 1) { nodes { ${COMMENT_AUTHOR} ${COMMENT_TIMES} } } comments(first: 100) { totalCount ${COMMENT_PAGE} nodes { ${SUMMARY_COMMENT} } }`;
/**
 * Each comment's text, and GitHub's diff hunk (the opening one's shows the
 * code); when it was last edited, what the viewer may do to it (only to
 * their own: viewerDidAuthor), and its
 * REST id (which an edit or a delete goes to; server-only).
 */
const CONTENT_COMMENT = `${SUMMARY_COMMENT} body bodyText bodyHTML diffHunk databaseId lastEditedAt viewerCanUpdate viewerCanDelete viewerDidAuthor`;
/** Every comment of a thread with its text, by thread id (paged on past 100). */
const CONTENT_FIELDS = `id comments(first: 100) { totalCount ${COMMENT_PAGE} nodes { ${CONTENT_COMMENT} } }`;
/** Threads whose content one query reads (about 1 s for 50). */
const CONTENT_BATCH = 50;
export const NODE_ID = /^[A-Za-z0-9_=-]{1,100}$/;
/**
 * The threads' last page, asked for alongside the first
 * (fetchThreadSummaries): up to 199 threads in one round trip. Two calls
 * at once, not one query: merged, GitHub answers about 0.24 s slower (a
 * real PR, 106 threads).
 */
const LAST_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(last: 100) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { ${THREAD_FIELDS} }
      }
    }
  }
}`;
/**
 * What the overview reads of each comment and review; the id joins the
 * first and last pages (joinEnds).
 */
const OVERVIEW_NODES = {
	comments: `id ${AUTHOR} createdAt`,
	// The commit a review was made on dates the PR's head (as-of mode).
	reviews: `id ${AUTHOR} state submittedAt url commit { oid }`,
};
const QUERIES = {
	reviewThreads: connectionQuery("reviewThreads", THREAD_FIELDS),
	comments: connectionQuery("comments", OVERVIEW_NODES.comments),
	reviews: connectionQuery("reviews", OVERVIEW_NODES.reviews),
	commits: connectionQuery(
		"commits",
		"commit { oid committedDate pushedDate }",
	),
};
/**
 * Reviews for `--head reviewed`: also whether a review only replied to
 * threads (pinnedHead.ts replyOnly), from its body and its comments' first
 * page; REVIEW_COMMENTS_QUERY reads the rest.
 */
const REVIEWED_QUERY = connectionQuery(
	"reviews",
	`id ${AUTHOR} state submittedAt body commit { oid } comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { replyTo { id } } }`,
);
/** One review's comments after the first page: replies or not. */
const REVIEW_COMMENTS_QUERY = `query($id: ID!, $endCursor: String) {
  node(id: $id) {
    ... on PullRequestReview {
      comments(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { replyTo { id } }
      }
    }
  }
}`;
/** Each connection as the messages name it. */
const CONNECTION_NAMES: Record<keyof typeof QUERIES, string> = {
	reviewThreads: "the review threads",
	comments: "the PR's comments",
	reviews: "the PR's reviews",
	commits: "the PR's commits",
};

/** A check context's fields; with `required`, GitHub's isRequired for PR `$number`. */
const checkFields = (required: boolean) => {
	const r = required ? " isRequired(pullRequestNumber: $number)" : "";
	return `__typename
              ... on CheckRun { name status conclusion detailsUrl startedAt completedAt${r} }
              ... on StatusContext { context state targetUrl createdAt${r} }`;
};

/**
 * One commit's check contexts (as-of mode; the verdict's pages past the
 * first), paged like the PR connections.
 */
const commitChecksQuery = (
	required: boolean,
) => `query($owner: String!, $name: String!, $oid: GitObjectID!${required ? ", $number: Int!" : ""}, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 100, after: $endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              ${checkFields(required)}
            }
          }
        }
      }
    }
  }
}`;

/**
 * What the Final Verdict tab reads of the PR in one round trip: GitHub's
 * merge state and review decision, the requested reviewers (which as code
 * owners), the first page of reviews (with their commits) and of the
 * head's checks (with isRequired, unless `required` is false).
 */
const verdictQuery = (
	required: boolean,
) => `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state mergeStateStatus reviewDecision headRefOid baseRefName
      reviewRequests(first: 100) {
        nodes {
          asCodeOwner
          requestedReviewer {
            __typename
            ... on User { login }
            ... on Bot { login }
            ... on Mannequin { login }
            ... on Team { name slug }
          }
        }
      }
      reviews(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes { ${AUTHOR} state submittedAt url body commit { oid } }
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                pageInfo { hasNextPage endCursor }
                nodes {
              ${checkFields(required)}
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/** A connection's first or last 100, under `alias`, as one page (pageOf). */
const endPage = (
	alias: string,
	connection: string,
	end: "first" | "last",
	nodeFields: string,
) =>
	`${alias}: ${connection}(${end}: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { ${nodeFields} } }`;

/** A commit's first 100 check contexts (fetchCommitChecks reads on). */
const COMMIT_CHECKS = `statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${checkFields(false)} } } }`;

/**
 * The overview's whole first paint in one round trip (fetchOverview): the
 * PR's fields, its description as GitHub renders it (HTML comments
 * dropped, emoji and images resolved), its requested reviewers (users
 * and teams, as `gh pr view --json` exports them), the first
 * and last 100 of its comments and reviews (joinEnds: up to 199 each in
 * this one call) and the checks: the head's, or as of a cutoff (`asOf`)
 * those of the snapshot head `$oid`. Light fields only: merging the review
 * threads or the timeline in would hold the first paint (they add up on
 * GitHub's side, about 1.4 s on a real PR).
 */
const overviewQuery = (
	asOf: boolean,
) => `query PrOverview($owner: String!, $name: String!, $number: Int!${asOf ? ", $oid: GitObjectID!" : ""}) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number title url ${AUTHOR} body bodyHTML state isDraft createdAt updatedAt baseRefName headRefName mergeable
      reviewRequests(first: 100) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name slug } } } }
      ${endPage("comments", "comments", "first", OVERVIEW_NODES.comments)}
      ${endPage("commentsLast", "comments", "last", OVERVIEW_NODES.comments)}
      ${endPage("reviews", "reviews", "first", OVERVIEW_NODES.reviews)}
      ${endPage("reviewsLast", "reviews", "last", OVERVIEW_NODES.reviews)}${asOf ? "" : `\n      headCommit: commits(last: 1) { nodes { commit { oid ${COMMIT_CHECKS} } } }`}
    }${asOf ? `\n    asOfHead: object(oid: $oid) { ... on Commit { ${COMMIT_CHECKS} } }` : ""}
  }
}`;

const MAX_PAGES = 200;

export interface Page {
	nodes: unknown[];
	/** The cursor to read on from; null at the end. */
	next: string | null;
	/** Nodes in the whole connection, when GitHub said. */
	total: number | null;
}

/** One page of a PR connection. */
async function fetchPage(
	ref: PrRef,
	connection: keyof typeof QUERIES,
	query: string,
	after: string | undefined,
	read: ReadSignal,
): Promise<Page> {
	const out = safeJson(
		await runGh(
			[
				"api",
				"graphql",
				"-f",
				`query=${query}`,
				// -f keeps a numeric-looking owner a string; only the number is typed.
				"-f",
				`owner=${ref.owner}`,
				"-f",
				`name=${ref.repo}`,
				"-F",
				`number=${ref.number}`,
				...(after ? ["-f", `endCursor=${after}`] : []),
			],
			{ ...read, what: CONNECTION_NAMES[connection] },
		),
	);
	const conn = rec(rec(rec(rec(out).data).repository).pullRequest)[connection];
	return pageOrFail(conn, connection);
}

/** A connection as GitHub answered it as a Page; null when it isn't one. */
function pageOf(conn: unknown): Page | null {
	const { nodes, pageInfo, totalCount } = rec(conn);
	if (!Array.isArray(nodes)) return null;
	const info = rec(pageInfo);
	return {
		nodes,
		next:
			info.hasNextPage !== true
				? null
				: typeof info.endCursor === "string"
					? info.endCursor
					: "",
		total:
			typeof totalCount === "number" && Number.isInteger(totalCount)
				? totalCount
				: null,
	};
}

/** pageOf, failing on what isn't a page of PR connection `connection`. */
function pageOrFail(conn: unknown, connection: string): Page {
	const page = pageOf(conn);
	if (!page) {
		throw new GhError(
			`gh returned an unexpected response for the PR ${connection}`,
		);
	}
	return page;
}

/**
 * The first and last pages as the whole connection, when together they
 * hold all of it: both count the same total, they overlap by at least one
 * node, and the overlap is the same nodes by id. Null otherwise: more than
 * two pages, or no overlap to show nothing moved between the two reads (a
 * thread deleted and another added keeps the total but shifts the pages,
 * which would drop one).
 */
export function joinEnds(first: Page, last: Page): unknown[] | null {
	const total = first.total;
	if (total === null || last.total !== total) return null;
	const skip = first.nodes.length + last.nodes.length - total;
	if (
		skip < 1 ||
		skip > last.nodes.length ||
		first.nodes.length > total ||
		last.nodes.length > total
	) {
		return null;
	}
	for (let j = 0; j < skip; j++) {
		const a = rec(first.nodes[total - last.nodes.length + j]).id;
		const b = rec(last.nodes[j]).id;
		if (typeof a !== "string" || a !== b) return null;
	}
	return [...first.nodes, ...last.nodes.slice(skip)];
}

/** Every node of one PR connection, following `pageInfo` until the end. */
async function fetchConnection(
	ref: PrRef,
	connection: keyof typeof QUERIES,
	read: ReadSignal = {},
	/** The connection's query with other node fields (same paging). */
	query: string = QUERIES[connection],
): Promise<unknown[]> {
	const first = await fetchPage(ref, connection, query, undefined, read);
	return restOf(ref, connection, first, null, read, query);
}

/**
 * Every node of a PR connection from its first page, and its last when
 * read with it: the two joined when they hold it all (joinEnds), else the
 * pages after the first read in turn.
 */
async function restOf(
	ref: PrRef,
	connection: keyof typeof QUERIES,
	first: Page,
	last: Page | null,
	read: ReadSignal,
	query: string = QUERIES[connection],
): Promise<unknown[]> {
	if (first.next === null) return first.nodes;
	const joined = last && joinEnds(first, last);
	if (joined) return joined;
	const nodes = [...first.nodes];
	let after = first.next;
	for (let page = 1; page < MAX_PAGES && after; page++) {
		const next = await fetchPage(ref, connection, query, after, read);
		nodes.push(...next.nodes);
		if (next.next === null) return nodes;
		after = next.next;
	}
	throw new GhError(`Too many ${connection} to read for this PR`);
}

/**
 * Every check context of commit `oid`; [] when it has none. With
 * `required`, each carries GitHub's isRequired for the PR (`ref.number`);
 * `after` and `nodes` go on from a page already read.
 */
export async function fetchCommitChecks(
	ref: PrRef,
	oid: string,
	read: ReadSignal = {},
	from: { required?: boolean; after?: string; nodes?: unknown[] } = {},
): Promise<unknown[]> {
	const nodes: unknown[] = [...(from.nodes ?? [])];
	const required = from.required === true;
	let after = from.after;
	for (let page = 0; page < MAX_PAGES; page++) {
		const out = safeJson(
			await runGh(
				[
					"api",
					"graphql",
					"-f",
					`query=${commitChecksQuery(required)}`,
					"-f",
					`owner=${ref.owner}`,
					"-f",
					`name=${ref.repo}`,
					"-f",
					`oid=${oid}`,
					...(required ? ["-F", `number=${ref.number}`] : []),
					...(after ? ["-f", `endCursor=${after}`] : []),
				],
				{ ...read, what: "the checks" },
			),
		);
		const object = rec(rec(rec(out).data).repository).object;
		if (object === null || typeof object !== "object") {
			throw new GhError(`Commit ${oid} is missing on GitHub`);
		}
		const rollup = rec(object).statusCheckRollup;
		// No checks ever reported for this commit.
		if (rollup === null) return nodes;
		const { nodes: pageNodes, pageInfo } = rec(rec(rollup).contexts);
		if (!Array.isArray(pageNodes)) {
			throw new GhError("gh returned an unexpected response for the checks");
		}
		nodes.push(...pageNodes);
		const info = rec(pageInfo);
		if (info.hasNextPage !== true) return nodes;
		if (typeof info.endCursor !== "string") break;
		after = info.endCursor;
	}
	throw new GhError("Too many checks to read for this commit");
}

/** What fetchPrTexts reads of a comment and of a review: their Markdown, whole. */
const COMMENT_TEXT_QUERY = connectionQuery("comments", "id body");
const REVIEW_TEXT_QUERY = connectionQuery("reviews", "id state body");

/**
 * The text of every conversation comment and submitted review of the PR,
 * with its node id (the overview and the timeline read who and when, and a
 * first line). Not the viewer's review still pending: nobody else sees it.
 * Comments on the code are the review threads' (fetchThreadContents).
 */
export async function fetchPrTexts(
	ref: PrRef,
	read: ReadSignal = {},
): Promise<{ id: string; body: string }[]> {
	return notFoundAsPr(ref, async () => {
		const [comments, reviews] = await Promise.all([
			fetchConnection(ref, "comments", read, COMMENT_TEXT_QUERY),
			fetchConnection(ref, "reviews", read, REVIEW_TEXT_QUERY),
		]);
		const sent = reviews.filter((r) => rec(r).state !== "PENDING");
		return [...comments, ...sent].flatMap((node) => {
			const { id, body } = rec(node);
			return typeof id === "string" && typeof body === "string"
				? [{ id, body }]
				: [];
		});
	});
}

/**
 * The PR's head commit at `cutoff` (as-of mode), from its commits and its
 * reviews' commits; see headAsOf.
 */
export async function fetchHeadAsOf(
	ref: PrRef,
	cutoff: string,
): Promise<string> {
	try {
		const [commits, reviews] = await Promise.all([
			fetchConnection(ref, "commits"),
			fetchConnection(ref, "reviews"),
		]);
		return headAsOf(commits, reviews, cutoff);
	} catch (error) {
		if (isNotFound(error)) {
			throw new GhError(`PR ${ref.owner}/${ref.repo}#${ref.number} not found`);
		}
		throw error;
	}
}

/**
 * The commit `spec` pins the view to (`crb --head`), from the PR's commits
 * and its reviews' commits, for `viewer` (a slug); see pickHead.
 */
export async function fetchPinnedHead(
	ref: PrRef,
	spec: HeadSpec,
	viewer: string,
): Promise<string> {
	const pr = `${ref.owner}/${ref.repo}#${ref.number}`;
	try {
		const [commits, reviews] = await Promise.all([
			spec.kind === "sha" ? fetchConnection(ref, "commits") : [],
			spec.kind === "reviewed"
				? fetchConnection(ref, "reviews", {}, REVIEWED_QUERY).then((rs) =>
						Promise.all(rs.map((r) => withAllComments(r, viewer))),
					)
				: fetchConnection(ref, "reviews"),
		]);
		return pickHead(spec, commits, reviews, viewer, pr);
	} catch (error) {
		if (isNotFound(error)) throw new GhError(`PR ${pr} not found`);
		throw error;
	}
}

/**
 * Review node `raw` with every one of its comments, when replyOnly needs
 * them (needsCommentPages); unchanged when it doesn't, or when they can't
 * be read (replyOnly then fails closed on the page still missing).
 */
async function withAllComments(raw: unknown, viewer: string): Promise<unknown> {
	if (!needsCommentPages(raw, viewer)) return raw;
	const review = rec(raw);
	const id = review.id;
	if (typeof id !== "string" || !NODE_ID.test(id)) return raw;
	const first = rec(review.comments);
	const nodes = [...(Array.isArray(first.nodes) ? first.nodes : [])];
	let after = rec(first.pageInfo).endCursor;
	for (let page = 1; page < MAX_PAGES; page++) {
		if (typeof after !== "string" || !after) return raw;
		const out = safeJson(
			await runGh(
				[
					"api",
					"graphql",
					"-f",
					`query=${REVIEW_COMMENTS_QUERY}`,
					"-f",
					`id=${id}`,
					"-f",
					`endCursor=${after}`,
				],
				{ what: "a review's comments" },
			),
		);
		const conn = rec(rec(rec(out).data).node).comments;
		const { nodes: more, pageInfo } = rec(conn);
		if (!Array.isArray(more)) return raw;
		nodes.push(...more);
		const info = rec(pageInfo);
		if (info.hasNextPage === false) {
			return {
				...review,
				comments: { pageInfo: { hasNextPage: false }, nodes },
			};
		}
		after = info.endCursor;
	}
	return raw;
}

/**
 * Every check context of a commit as overviewQuery read it (`commit`: its
 * `statusCheckRollup`), its pages past the first 100 read on; [] when it
 * has none.
 */
async function checksFrom(
	ref: PrRef,
	oid: string,
	commit: unknown,
	read: ReadSignal,
): Promise<unknown[]> {
	const unexpected = () =>
		new GhError("gh returned an unexpected response for the checks");
	const c = rec(commit);
	if (!("statusCheckRollup" in c)) throw unexpected();
	// No checks ever reported for this commit.
	if (c.statusCheckRollup === null) return [];
	const conn = rec(rec(c.statusCheckRollup).contexts);
	if (!Array.isArray(conn.nodes)) throw unexpected();
	const info = rec(conn.pageInfo);
	if (info.hasNextPage !== true) return conn.nodes;
	// More, but nowhere to read on from: as fetchCommitChecks, never fewer.
	if (typeof info.endCursor !== "string") {
		throw new GhError("Too many checks to read for this commit");
	}
	return fetchCommitChecks(ref, oid, read, {
		after: info.endCursor,
		nodes: conn.nodes,
	});
}

/** The overview's own fields, without the read's stamps. */
export type OverviewFields = Omit<
	PrOverview,
	"readId" | "fetchedAt" | "servedAt" | "writes" | "commentLeft"
>;

/**
 * The PR's overview but its review threads (fetchThreadSummaries,
 * fetchThreadContents): the fast part, one query (overviewQuery), and
 * more only past 199 comments or reviews, or 100 checks.
 */
export async function fetchOverview(
	ref: PrRef,
	viewer: string,
	/** As-of mode: the cutoff, and the snapshot head whose checks to show. */
	asOf?: { at: string; head: string },
	read: ReadSignal = {},
): Promise<OverviewFields> {
	return notFoundAsPr(ref, async () => {
		const out = safeJson(
			await runGh(
				[
					"api",
					"graphql",
					"-f",
					`query=${overviewQuery(asOf !== undefined)}`,
					// -f keeps a numeric-looking owner a string; only the number is typed.
					"-f",
					`owner=${ref.owner}`,
					"-f",
					`name=${ref.repo}`,
					"-F",
					`number=${ref.number}`,
					...(asOf ? ["-f", `oid=${asOf.head}`] : []),
				],
				{ ...read, what: "the PR" },
			),
		);
		const repo = rec(rec(rec(out).data).repository);
		const pr = repo.pullRequest;
		if (pr === null || typeof pr !== "object" || Array.isArray(pr)) {
			throw new GhError(`PR ${ref.owner}/${ref.repo}#${ref.number} not found`);
		}
		const p = rec(pr);
		if (typeof p.bodyHTML !== "string") {
			throw new GhError("gh returned an unexpected response for the PR body");
		}
		let checks: Promise<unknown[]>;
		if (asOf) {
			const object = repo.asOfHead;
			if (object === null || typeof object !== "object") {
				throw new GhError(`Commit ${asOf.head} is missing on GitHub`);
			}
			checks = checksFrom(ref, asOf.head, object, read);
		} else {
			const nodes = rec(p.headCommit).nodes;
			if (!Array.isArray(nodes)) {
				throw new GhError("gh returned an unexpected response for the checks");
			}
			// A PR without a commit has no checks; a head commit has an oid.
			const head = rec(nodes[0]).commit;
			const oid = rec(head).oid;
			if (
				nodes.length > 0 &&
				(typeof oid !== "string" || !OID_FORM.test(oid))
			) {
				throw new GhError("gh returned an unexpected response for the checks");
			}
			checks =
				typeof oid === "string"
					? checksFrom(ref, oid, head, read)
					: Promise.resolve([]);
		}
		const [comments, reviews, contexts] = await Promise.all([
			restOf(
				ref,
				"comments",
				pageOrFail(p.comments, "comments"),
				pageOf(p.commentsLast),
				read,
			),
			restOf(
				ref,
				"reviews",
				pageOrFail(p.reviews, "reviews"),
				pageOf(p.reviewsLast),
				read,
			),
			checks,
		]);
		// The PR's own fields as mapOverview reads them (`gh pr view`'s
		// shapes: requested reviewers and checks as plain lists, any author
		// but a user (a bot, a mannequin, an organization) as `app/<login>`,
		// which is how the attention sets know a bot PR).
		const author = rec(p.author);
		const view = {
			...p,
			author:
				author.__typename !== "User" && typeof author.login === "string"
					? { ...author, login: `app/${author.login}` }
					: p.author,
			// Users and teams only, as gh's export keeps (a bot's request isn't listed).
			reviewRequests: (
				(rec(p.reviewRequests).nodes as unknown[] | undefined) ?? []
			)
				.map((n) => rec(n).requestedReviewer)
				.filter((r) => ["User", "Team"].includes(String(rec(r).__typename))),
			statusCheckRollup: asOf ? [] : contexts,
		};
		return mapOverview(
			view,
			{
				bodyHTML: p.bodyHTML,
				comments,
				reviews,
				checks: asOf ? contexts : undefined,
			},
			viewer,
			asOf?.at,
		);
	});
}

async function notFoundAsPr<T>(ref: PrRef, read: () => Promise<T>) {
	try {
		return await read();
	} catch (error) {
		if (isNotFound(error)) {
			throw new GhError(`PR ${ref.owner}/${ref.repo}#${ref.number} not found`);
		}
		throw error;
	}
}

/**
 * Every review thread's summary node (THREAD_FIELDS): all a list needs,
 * without the opening comments' text, the slow part of the read.
 */
export function fetchThreadSummaries(
	ref: PrRef,
	read: ReadSignal = {},
): Promise<unknown[]> {
	return notFoundAsPr(ref, async () => {
		const [first, last] = await Promise.all([
			fetchPage(ref, "reviewThreads", QUERIES.reviewThreads, undefined, read),
			fetchPage(
				ref,
				"reviewThreads",
				LAST_THREADS_QUERY,
				undefined,
				read,
			).catch(() => null),
		]);
		const nodes = await restOf(ref, "reviewThreads", first, last, read);
		const paged = await withEveryComment(nodes, SUMMARY_COMMENT, read);
		// Deleted while paged: listed as read (its content read says gone).
		return paged.map((node, i) => node ?? nodes[i]);
	});
}

const ACTOR = "login __typename avatarUrl(size: 40)";
/** What the timeline shows of each kind of item (timeline.ts maps it). */
const TIMELINE_NODE = `__typename
... on PullRequestCommit { url commit { oid messageHeadline committedDate pushedDate author { name user { ${ACTOR} } } } }
... on PullRequestReview { id author { ${ACTOR} } state submittedAt bodyText url comments(first: 100) { totalCount nodes { id path line originalLine createdAt publishedAt state bodyText url replyTo { id } } } }
... on IssueComment { id author { ${ACTOR} } createdAt bodyText url }
... on HeadRefForcePushedEvent { actor { ${ACTOR} } createdAt beforeCommit { oid } afterCommit { oid } }
... on BaseRefChangedEvent { actor { ${ACTOR} } createdAt previousRefName currentRefName }
... on ReadyForReviewEvent { actor { ${ACTOR} } createdAt }
... on ConvertToDraftEvent { actor { ${ACTOR} } createdAt }
... on MergedEvent { actor { ${ACTOR} } createdAt commit { oid } }
... on ClosedEvent { actor { ${ACTOR} } createdAt }
... on ReopenedEvent { actor { ${ACTOR} } createdAt }`;
const TIMELINE_TYPES =
	"PULL_REQUEST_COMMIT, PULL_REQUEST_REVIEW, ISSUE_COMMENT, HEAD_REF_FORCE_PUSHED_EVENT, BASE_REF_CHANGED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT";
/** Timeline items per page. */
const TIMELINE_PAGE = 100;
/**
 * A page of the timeline by position (`skip`), so pages after the first are
 * read at once; `filteredCount` is the number of items of these types.
 */
const TIMELINE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $skip: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits { totalCount }
      timelineItems(first: ${TIMELINE_PAGE}, skip: $skip, itemTypes: [${TIMELINE_TYPES}]) {
        filteredCount
        nodes { ${TIMELINE_NODE} }
      }
    }
  }
}`;

/** The timeline's items as read (timeline.ts maps them). */
export interface TimelineRead {
	nodes: unknown[];
	/** The PR's commits as GitHub counts them; null if it didn't say. */
	commitCount: number | null;
	/**
	 * The items GitHub counts (`filteredCount`); more than `nodes` when it
	 * listed fewer than it counts (timeline.ts says so).
	 */
	itemCount: number;
}

async function fetchTimelinePage(
	ref: PrRef,
	skip: number,
	read: ReadSignal,
): Promise<{ nodes: unknown[]; count: number; commitCount: number | null }> {
	const out = safeJson(
		await runGh(
			[
				"api",
				"graphql",
				"-f",
				`query=${TIMELINE_QUERY}`,
				"-f",
				`owner=${ref.owner}`,
				"-f",
				`name=${ref.repo}`,
				"-F",
				`number=${ref.number}`,
				"-F",
				`skip=${skip}`,
			],
			{ ...read, what: "the PR's timeline" },
		),
	);
	const pr = rec(rec(rec(out).data).repository).pullRequest;
	const conn = rec(rec(pr).timelineItems);
	const count = conn.filteredCount;
	if (
		!Array.isArray(conn.nodes) ||
		typeof count !== "number" ||
		!Number.isInteger(count)
	) {
		throw new GhError("gh returned an unexpected response for the timeline");
	}
	const commits = rec(rec(pr).commits).totalCount;
	return {
		nodes: conn.nodes,
		count,
		commitCount: typeof commits === "number" ? commits : null,
	};
}

/**
 * Every item of the PR's timeline the Overview shows, in GitHub's order.
 * The first page says how many there are; the rest are read at once. The
 * pages must agree on the count (an item added or deleted between the
 * reads would shift them): if not, they are read again, and a second
 * disagreement is an error, never a timeline with a hole in it. Pages that
 * agree but hold fewer items than counted (items GitHub counts but doesn't
 * list, or the token can't see) are what GitHub gives: they are kept, and
 * `itemCount` lets the page say what's missing.
 */
export async function fetchTimeline(
	ref: PrRef,
	read: ReadSignal = {},
): Promise<TimelineRead> {
	return notFoundAsPr(ref, async () => {
		for (let attempt = 0; attempt < 2; attempt++) {
			const first = await fetchTimelinePage(ref, 0, read);
			const pages = Math.ceil(first.count / TIMELINE_PAGE);
			if (pages > MAX_PAGES) {
				throw new GhError("Too many timeline items to read for this PR");
			}
			const rest = await Promise.all(
				Array.from({ length: Math.max(0, pages - 1) }, (_, i) =>
					fetchTimelinePage(ref, (i + 1) * TIMELINE_PAGE, read),
				),
			);
			if (rest.every((p) => p.count === first.count)) {
				return {
					nodes: [first, ...rest].flatMap((p) => p.nodes),
					commitCount: first.commitCount,
					itemCount: first.count,
				};
			}
		}
		throw new GhError("The PR's timeline kept changing while it was read");
	});
}

/**
 * Whether a GraphQL answer gh failed on (exit 1) still holds the answer:
 * `data` with every error a NOT_FOUND of a `nodes(ids:)` entry (a thread
 * deleted since its id was read).
 */
export function onlyMissingNodes(stdout: string): boolean {
	let answer: unknown;
	try {
		answer = JSON.parse(stdout);
	} catch {
		return false;
	}
	const { data, errors } = rec(answer);
	if (!Array.isArray(rec(data).nodes) || !Array.isArray(errors)) return false;
	return (
		errors.length > 0 &&
		errors.every((e) => {
			const path = rec(e).path;
			// A missing entry itself (["nodes", i]); one inside a node that
			// came back is a real failure.
			return (
				rec(e).type === "NOT_FOUND" &&
				Array.isArray(path) &&
				path.length === 2 &&
				path[0] === "nodes" &&
				Number.isInteger(path[1])
			);
		})
	);
}

/**
 * Every comment's content (CONTENT_FIELDS) of the threads with these ids,
 * by id, read CONTENT_BATCH at a time, all at once, and paged on past 100
 * comments. A thread GitHub no longer has (deleted since its id was read)
 * maps to null.
 */
export async function fetchThreadContents(
	ids: string[],
	read: ReadSignal = {},
): Promise<Map<string, unknown>> {
	const wanted = ids.filter((id) => NODE_ID.test(id));
	const batches: string[][] = [];
	for (let i = 0; i < wanted.length; i += CONTENT_BATCH) {
		batches.push(wanted.slice(i, i + CONTENT_BATCH));
	}
	const found = new Map<string, unknown>();
	await Promise.all(
		batches.map(async (batch) => {
			// Ids are checked above: plain text in the query is safe.
			const query = `query { nodes(ids: [${batch.map((id) => `"${id}"`).join(", ")}]) { ... on PullRequestReviewThread { ${CONTENT_FIELDS} } } }`;
			const out = safeJson(
				await runGh(["api", "graphql", "-f", `query=${query}`], {
					...read,
					what: "the review threads' comments",
					partial: onlyMissingNodes,
				}),
			);
			const nodes = rec(out).data;
			const list = rec(nodes).nodes;
			if (!Array.isArray(list)) {
				throw new GhError("gh returned an unexpected response for the threads");
			}
			// In the order asked; null for a thread GitHub no longer has.
			list.forEach((node, i) => {
				const id = rec(node).id;
				if (typeof id === "string") found.set(id, node);
				else if (node === null && batch[i] !== undefined) {
					found.set(batch[i], null);
				}
			});
		}),
	);
	const long = [...found.entries()].filter(([, n]) => n !== null);
	const paged = await withEveryComment(
		long.map(([, n]) => n),
		CONTENT_COMMENT,
		read,
	);
	paged.forEach((node, i) => {
		const id = long[i]?.[0];
		if (id !== undefined) found.set(id, node);
	});
	return found;
}

/** A GraphQL cursor, safe as a string literal in a query. */
const CURSOR = /^[A-Za-z0-9+/=_.:-]{1,200}$/;

/**
 * Threads' nodes with the rest of their comments read in, for those with
 * more than they list (`comments.totalCount` past `comments.nodes`): their
 * `comments.nodes` are then every comment, `fields` of each past the
 * first page; null for one GitHub no longer has (deleted while paged).
 * The others come back as they are.
 */
async function withEveryComment(
	nodes: unknown[],
	fields: string,
	read: ReadSignal,
): Promise<unknown[]> {
	const from = new Map<string, string>();
	for (const node of nodes) {
		const t = rec(node);
		const c = rec(t.comments);
		const info = rec(c.pageInfo);
		if (
			typeof t.id === "string" &&
			NODE_ID.test(t.id) &&
			typeof c.totalCount === "number" &&
			Array.isArray(c.nodes) &&
			c.totalCount > c.nodes.length &&
			info.hasNextPage === true &&
			typeof info.endCursor === "string"
		) {
			from.set(t.id, info.endCursor);
		}
	}
	if (from.size === 0) return nodes;
	const rest = await fetchThreadCommentPages(
		[...from.keys()],
		fields,
		read,
		from,
	);
	return nodes.map((node) => {
		const t = rec(node);
		const more = typeof t.id === "string" ? rest.get(t.id) : undefined;
		// Deleted while it was paged: gone, not cut short.
		if (more === null) return null;
		if (!more) return node;
		const c = rec(t.comments);
		return {
			...t,
			comments: { ...c, nodes: [...(c.nodes as unknown[]), ...more] },
		};
	});
}

/**
 * Whether a GraphQL answer gh failed on (exit 1) still holds the answer to
 * an aliased `node(id:)` query: every error a NOT_FOUND of one alias (a
 * thread deleted since its id was read).
 */
function onlyMissingAliases(stdout: string): boolean {
	let answer: unknown;
	try {
		answer = JSON.parse(stdout);
	} catch {
		return false;
	}
	const { data, errors } = rec(answer);
	if (typeof data !== "object" || data === null || !Array.isArray(errors)) {
		return false;
	}
	return (
		errors.length > 0 &&
		errors.every((e) => {
			const path = rec(e).path;
			return (
				rec(e).type === "NOT_FOUND" &&
				Array.isArray(path) &&
				path.length === 1 &&
				typeof path[0] === "string" &&
				/^t\d+$/.test(path[0])
			);
		})
	);
}

/**
 * The comments (`fields` of each) of the threads with these ids, by id,
 * oldest first: from the start, or from `from`'s cursor on for a thread
 * that has one (what its first page didn't list). One query a round for up
 * to CONTENT_BATCH threads at once (aliases), round after round while any
 * has more; never a query per thread. A thread GitHub no longer has maps
 * to null.
 */
export async function fetchThreadCommentPages(
	threadIds: string[],
	fields: string,
	read: ReadSignal = {},
	from: Map<string, string> = new Map(),
): Promise<Map<string, unknown[] | null>> {
	const found = new Map<string, unknown[] | null>();
	let todo = threadIds
		.filter((id) => NODE_ID.test(id))
		.map((id) => ({ id, after: from.get(id) }));
	for (const id of new Set(todo.map((t) => t.id))) found.set(id, []);
	for (let page = 0; todo.length > 0; page++) {
		if (page >= MAX_PAGES) {
			throw new GhError("Too many comments to read for a review thread");
		}
		const batches: (typeof todo)[] = [];
		for (let i = 0; i < todo.length; i += CONTENT_BATCH) {
			batches.push(todo.slice(i, i + CONTENT_BATCH));
		}
		const next = await Promise.all(
			batches.map(async (batch) => {
				const aliases = batch.map(({ id, after }, i) => {
					if (after !== undefined && !CURSOR.test(after)) {
						throw new GhError(
							"gh returned an unexpected cursor for a thread's comments",
						);
					}
					// Ids and cursors are checked: plain text in the query is safe.
					const cursor = after === undefined ? "" : `, after: "${after}"`;
					return `t${i}: node(id: "${id}") { ... on PullRequestReviewThread { comments(first: 100${cursor}) { ${COMMENT_PAGE} nodes { ${fields} } } } }`;
				});
				const out = safeJson(
					await runGh(
						["api", "graphql", "-f", `query=query { ${aliases.join(" ")} }`],
						{
							...read,
							what: "the review threads' comments",
							partial: onlyMissingAliases,
						},
					),
				);
				const data = rec(rec(out).data);
				return batch.flatMap(({ id }, i) => {
					const node = data[`t${i}`];
					// Deleted since: null, never a thread cut short.
					if (node === null || node === undefined) {
						found.set(id, null);
						return [];
					}
					const conn = rec(rec(node).comments);
					if (!Array.isArray(conn.nodes)) {
						throw new GhError(
							"gh returned an unexpected response for a thread's comments",
						);
					}
					found.get(id)?.push(...conn.nodes);
					const info = rec(conn.pageInfo);
					return info.hasNextPage === true && typeof info.endCursor === "string"
						? [{ id, after: info.endCursor }]
						: [];
				});
			}),
		);
		todo = next.flat();
	}
	return found;
}

/** One thread's summary by id, and the PR it is on. */
const THREAD_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      ${THREAD_FIELDS}
      pullRequest { number repository { nameWithOwner } }
    }
  }
}`;

/**
 * One thread's summary node (THREAD_FIELDS, every comment listed) by id,
 * for a write: null when GitHub no longer has it or it isn't on PR `ref`.
 */
export async function fetchThread(
	ref: PrRef,
	id: string,
	read: ReadSignal = {},
): Promise<unknown | null> {
	if (!NODE_ID.test(id)) return null;
	const out = safeJson(
		await runGh(
			["api", "graphql", "-f", `query=${THREAD_QUERY}`, "-f", `id=${id}`],
			{
				...read,
				what: "the review thread",
				partial: (stdout) => writeAnswer(stdout, "").type === "NOT_FOUND",
			},
		),
	);
	const node = rec(rec(out).data).node;
	if (node === null || node === undefined) return null;
	const pr = rec(rec(node).pullRequest);
	const name = rec(pr.repository).nameWithOwner;
	if (
		pr.number !== ref.number ||
		typeof name !== "string" ||
		name.toLowerCase() !== `${ref.owner}/${ref.repo}`.toLowerCase()
	) {
		return null;
	}
	const [paged] = await withEveryComment([node], SUMMARY_COMMENT, read);
	return paged ?? null;
}

/** What GitHub answered a failed write, as gh printed it on stdout. */
interface WriteAnswer {
	/** HTTP status: gh's "(HTTP 422)" on stderr, or the answer's own; null for none. */
	status: number | null;
	/** GitHub's message (REST: the top-level one with its details; GraphQL: the errors'). */
	message: string;
	/** GraphQL: the first error's type, when it has one. */
	type: string | null;
	/** Whether GitHub answered at all (a parseable answer on stdout). */
	answered: boolean;
}

/** Reads a failed write's gh output (WriteAnswer). */
function writeAnswer(stdout: string, stderr: string): WriteAnswer {
	let answer: Record<string, unknown> | null = null;
	try {
		const parsed = JSON.parse(stdout);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed)
		) {
			answer = parsed as Record<string, unknown>;
		}
	} catch {
		answer = null;
	}
	const said = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];
	const own = answer?.status;
	const status = said
		? Number(said)
		: typeof own === "string" && /^\d{3}$/.test(own)
			? Number(own)
			: typeof own === "number"
				? own
				: null;
	const errors = Array.isArray(answer?.errors) ? answer.errors : [];
	const details = errors
		.map((e) => (typeof e === "string" ? e : rec(e).message))
		.filter((m): m is string => typeof m === "string" && m !== "");
	const top = typeof answer?.message === "string" ? answer.message : "";
	const type = rec(errors[0]).type;
	return {
		status,
		message: [top, ...details].filter(Boolean).join(": "),
		type: typeof type === "string" ? type : null,
		answered: answer !== null && (top !== "" || errors.length > 0),
	};
}

const RATE_LIMITED = /rate limit/i;
/** GraphQL errors GitHub gives for its own trouble, not the request's. */
const GITHUB_TROUBLE = /something went wrong|timed? ?out|try again/i;

/**
 * Whether a failed write may succeed if sent again unchanged (HTTP 408,
 * 429 or 5xx, a rate limit, GitHub's own trouble, or no answer at all: a
 * timeout or a network failure); otherwise GitHub refused it for good.
 */
function transientWrite(a: WriteAnswer): boolean {
	if (!a.answered) return true;
	if (a.status === 408 || a.status === 429) return true;
	if (a.status !== null && a.status >= 500) return true;
	if (RATE_LIMITED.test(a.message) || a.type === "RATE_LIMITED") return true;
	return a.status === null && a.type === null && GITHUB_TROUBLE.test(a.message);
}

/**
 * The refusal a failed write is, by GitHub's answer: 401/403 or FORBIDDEN
 * → "forbidden", 404 or NOT_FOUND → "gone", anything else → "invalid",
 * with GitHub's message; null when it is transient (transientWrite).
 */
function writeRefusal(
	a: WriteAnswer,
	fallback: string,
): WriteRefusedError | null {
	if (transientWrite(a)) return null;
	const message = a.message || fallback;
	if (a.status === 401 || a.status === 403 || a.type === "FORBIDDEN") {
		return new WriteRefusedError(message, "forbidden");
	}
	if (a.status === 404 || a.type === "NOT_FOUND") {
		return new WriteRefusedError(message, "gone");
	}
	return new WriteRefusedError(message, "invalid");
}

/**
 * A write's gh call: its answer, the refusal it is (WriteRefusedError,
 * `special` first), or a GhError when it may land if sent again.
 */
function runWrite(
	args: string[],
	what: string,
	special: (a: WriteAnswer) => WriteRefusedError | null,
	input?: string,
): Promise<string> {
	return tracked(args, () => runWriteNow(args, what, special, input));
}

async function runWriteNow(
	args: string[],
	what: string,
	special: (a: WriteAnswer) => WriteRefusedError | null,
	input?: string,
): Promise<string> {
	const result = await spawnGh(args, { timeoutMs: GH_TIMEOUT_MS, what, input });
	if (result.code === 0) return result.stdout;
	const answer = writeAnswer(result.stdout, result.stderr);
	const refused =
		special(answer) ?? writeRefusal(answer, `GitHub refused ${what}`);
	if (refused) throw refused;
	if (LOGGED_OUT.test(result.stderr)) throw new GhError(NOT_LOGGED_IN);
	// Not retried: it may have landed. Named all the same.
	const t = transientFailure(result.stderr);
	if (t) throw new GhError(transientMessage(t));
	throw new GhError(
		problemLine(result.stderr) || `gh exited with code ${result.code}`,
	);
}

/**
 * One gh call that may write, run once and never again on its own (a write
 * that failed may have landed): its exit code and output, whatever they
 * are, for a caller that reads GitHub's answer itself (`-i`). Logged out
 * is a GhError. Counted as any gh call (ghIdle).
 */
export function runGhOnce(
	args: string[],
	opts: {
		input?: string;
		what: string;
		signal?: AbortSignal;
		/** Longer than GH_TIMEOUT_MS for a large transfer (an image upload). */
		timeoutMs?: number;
	},
): Promise<GhResult> {
	return tracked(args, async () => {
		const result = await spawnGh(args, {
			timeoutMs: opts.timeoutMs ?? GH_TIMEOUT_MS,
			what: opts.what,
			input: opts.input,
			signal: opts.signal,
		});
		if (result.code !== 0 && LOGGED_OUT.test(result.stderr)) {
			throw loggedOut();
		}
		return result;
	});
}

/** GitHub's REST answer to a reply: the new comment. */
export interface PostedReply {
	/** Its GraphQL node id. */
	nodeId: string;
	/** Its REST id (an edit or a delete goes to it before GraphQL lists it). */
	restId: number;
	body: string;
	bodyText: string;
	bodyHtml: string;
	author: string;
	/** The author's avatar, at 40px ("" when GitHub gave none). */
	avatarUrl: string;
	createdAt: string;
}

/** A REST avatar URL asked for at 40px, like GraphQL's avatarUrl(size: 40). */
export function avatar40(url: string): string {
	if (!url) return "";
	try {
		const u = new URL(url);
		u.searchParams.set("s", "40");
		return u.toString();
	} catch {
		return "";
	}
}

/**
 * Posts `body` as a reply to the thread whose first comment has REST id
 * `commentId`, at once (REST, never GraphQL's addPullRequestReviewThreadReply,
 * which would put it into a pending review). A pending review of the
 * viewer's (GitHub's 422) → "pending-review" with the PR's files page;
 * other refusals by writeRefusal. A GhError when it may land if sent again
 * (it may also have landed already).
 */
export async function postReply(
	ref: PrRef,
	commentId: number,
	body: string,
	prUrl: string,
): Promise<PostedReply> {
	const out = await runWrite(
		[
			"api",
			"-X",
			"POST",
			`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/comments/${commentId}/replies`,
			"-H",
			"Accept: application/vnd.github.full+json",
			// The body on stdin: as an argument a long one could pass the
			// system's limit for one.
			"--input",
			"-",
		],
		"the reply",
		(a) =>
			a.status === 422 && /pending review/i.test(a.message)
				? new WriteRefusedError(
						"A pending review on GitHub blocks replies: submit or discard it",
						"pending-review",
						`${prUrl.replace(/\/+$/, "")}/files`,
					)
				: null,
		JSON.stringify({ body }),
	);
	const c = rec(safeJson(out));
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	if (!str(c.node_id)) {
		throw new GhError("gh returned an unexpected response for the reply");
	}
	return {
		nodeId: str(c.node_id),
		restId: typeof c.id === "number" ? c.id : 0,
		body: str(c.body),
		bodyText: str(c.body_text),
		bodyHtml: str(c.body_html),
		author: str(rec(c.user).login),
		avatarUrl: avatar40(str(rec(c.user).avatar_url)),
		createdAt: str(c.created_at),
	};
}

/**
 * Resolves or unresolves thread `id` (GraphQL; idempotent): whether
 * GitHub's answer has it resolved (`resolved` when the answer doesn't
 * say). Refusals by writeRefusal (no such thread: "gone").
 */
export async function postResolved(
	id: string,
	resolved: boolean,
): Promise<boolean> {
	const mutation = resolved ? "resolveReviewThread" : "unresolveReviewThread";
	const query = `mutation($id: ID!) { ${mutation}(input: { threadId: $id }) { thread { id isResolved } } }`;
	const out = await runWrite(
		["api", "graphql", "-f", `query=${query}`, "-f", `id=${id}`],
		resolved ? "resolving the thread" : "unresolving the thread",
		() => null,
	);
	const is = rec(rec(rec(rec(safeJson(out)).data)[mutation]).thread).isResolved;
	return typeof is === "boolean" ? is : resolved;
}

/** GitHub's REST answer to an edit: the comment's new text. */
export interface EditedComment {
	body: string;
	bodyText: string;
	bodyHtml: string;
	/** When GitHub says it changed (REST `updated_at`). */
	updatedAt: string;
}

/**
 * Review comment `commentId` (its REST id) of PR `ref` as GitHub's REST
 * API has it now (no GraphQL lag after a write); null when it has none
 * (404). Other failures as a write's (runWrite): it is read for one.
 */
export async function fetchComment(
	ref: PrRef,
	commentId: number,
): Promise<EditedComment | null> {
	let out: string;
	try {
		out = await runWrite(
			[
				"api",
				`repos/${ref.owner}/${ref.repo}/pulls/comments/${commentId}`,
				"-H",
				"Accept: application/vnd.github.full+json",
			],
			"reading the comment",
			() => null,
		);
	} catch (error) {
		if (error instanceof WriteRefusedError && error.code === "gone") {
			return null;
		}
		throw error;
	}
	return editedFrom(out, "the comment");
}

/** A REST review comment's text (an edit's answer, or a read). */
function editedFrom(out: string, what: string): EditedComment {
	const c = rec(safeJson(out));
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	if (typeof c.body !== "string") {
		throw new GhError(`gh returned an unexpected response for ${what}`);
	}
	return {
		body: c.body,
		bodyText: str(c.body_text),
		bodyHtml: str(c.body_html),
		updatedAt: str(c.updated_at),
	};
}

/**
 * Edits review comment `commentId` (its REST id) of PR `ref` to `body`
 * (REST PATCH; a pending review doesn't block it). Refusals by
 * writeRefusal (404: "gone"); a GhError when it may land if sent again.
 */
export async function patchComment(
	ref: PrRef,
	commentId: number,
	body: string,
): Promise<EditedComment> {
	const out = await runWrite(
		[
			"api",
			"-X",
			"PATCH",
			`repos/${ref.owner}/${ref.repo}/pulls/comments/${commentId}`,
			"-H",
			"Accept: application/vnd.github.full+json",
			"--input",
			"-",
		],
		"the edit",
		() => null,
		JSON.stringify({ body }),
	);
	return editedFrom(out, "the edit");
}

/**
 * Deletes review comment `commentId` (its REST id) of PR `ref` (REST
 * DELETE). Refusals by writeRefusal (404: "gone", which a caller may count
 * as done); a GhError when it may land if sent again.
 */
export async function deleteComment(
	ref: PrRef,
	commentId: number,
): Promise<void> {
	await runWrite(
		[
			"api",
			"-X",
			"DELETE",
			`repos/${ref.owner}/${ref.repo}/pulls/comments/${commentId}`,
		],
		"the delete",
		() => null,
	);
}

/** Where a new thread goes: GitHub's REST fields for it (postThread). */
export type ThreadPlace =
	| { subject: "file"; path: string }
	| {
			subject: "line";
			path: string;
			side: "LEFT" | "RIGHT";
			line: number;
			/** The range's first line; absent for a single line. */
			start?: { side: "LEFT" | "RIGHT"; line: number };
	  };

/** GitHub's REST answer to a new thread's comment. */
export interface PostedComment extends PostedReply {
	/** GitHub's diff hunk up to its line (GraphQL's diffHunk). */
	diffHunk: string;
	/** The commit it was made on (GraphQL's originalCommit.oid). */
	originalCommit: string;
	/** "Bot" for an app's comment, else "User" (GraphQL's author.__typename). */
	authorType: "User" | "Bot";
}

/** A REST review comment's fields a new thread's answer needs. */
function postedFrom(out: string, what: string): PostedComment {
	const c = rec(safeJson(out));
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	if (!str(c.node_id)) {
		throw new GhError(`gh returned an unexpected response for ${what}`);
	}
	return {
		nodeId: str(c.node_id),
		restId: typeof c.id === "number" ? c.id : 0,
		body: str(c.body),
		bodyText: str(c.body_text),
		bodyHtml: str(c.body_html),
		author: str(rec(c.user).login),
		avatarUrl: avatar40(str(rec(c.user).avatar_url)),
		createdAt: str(c.created_at),
		diffHunk: str(c.diff_hunk),
		originalCommit: str(c.original_commit_id),
		authorType: rec(c.user).type === "Bot" ? "Bot" : "User",
	};
}

/**
 * Starts a review thread on PR `ref` at `place` on commit `commit`, with
 * `body`, at once (REST `pulls/{n}/comments`, never GraphQL's
 * addPullRequestReviewThread, which would put it into a pending review).
 * A single line is `line` + `side` only; a range adds `start_line` +
 * `start_side`; a file is `subject_type: "file"`. A pending review of the
 * viewer's (GitHub's 422) → "pending-review" with the PR's files page;
 * a line or file not in GitHub's diff (422 "could not be resolved") →
 * "gone"; other refusals by writeRefusal. A GhError when it may land if
 * sent again (it may also have landed already).
 */
export async function postThread(
	ref: PrRef,
	commit: string,
	place: ThreadPlace,
	body: string,
	prUrl: string,
): Promise<PostedComment> {
	const where =
		place.subject === "file"
			? { path: place.path, subject_type: "file" }
			: {
					path: place.path,
					...(place.start
						? { start_line: place.start.line, start_side: place.start.side }
						: {}),
					line: place.line,
					side: place.side,
				};
	const out = await runWrite(
		[
			"api",
			"-X",
			"POST",
			`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/comments`,
			"-H",
			"Accept: application/vnd.github.full+json",
			"--input",
			"-",
		],
		"the comment",
		(a) => {
			if (a.status !== 422) return null;
			if (/pending review/i.test(a.message)) {
				return new WriteRefusedError(
					"A pending review on GitHub blocks new comments: submit or discard it",
					"pending-review",
					`${prUrl.replace(/\/+$/, "")}/files`,
				);
			}
			if (/could not be resolved/i.test(a.message)) {
				return new UnresolvedError(
					place.subject === "file"
						? "GitHub's diff doesn't have this file"
						: "GitHub's diff doesn't have these lines",
				);
			}
			return null;
		},
		JSON.stringify({ body, commit_id: commit, ...where }),
	);
	const posted = postedFrom(out, "the comment");
	// GitHub doesn't refuse a commit_id that is no longer one of the PR's
	// commits (a force-push dropped it, after the check or before a
	// Refresh): it puts the comment on the PR's new head at the same line
	// numbers, silently (probed, CAR-233). Never left there: removed again.
	const landed = rec(safeJson(out)).original_commit_id;
	if (typeof landed === "string" && landed !== "" && landed !== commit) {
		try {
			await deleteComment(ref, posted.restId);
		} catch {
			throw new LandedRefusedError(
				"GitHub put it on the PR's new head (a force-push), on another line, and removing it failed: delete it on GitHub",
				"invalid",
			);
		}
		throw new WriteRefusedError(
			"The PR moved on (a force-push): GitHub would have put it on another line; refresh",
			"stale",
		);
	}
	return posted;
}

/** A PR review comment as REST lists it: what a retry looks for. */
export interface ListedComment {
	restId: number;
	nodeId: string;
	body: string;
	login: string;
	path: string;
	/** A reply's opener (REST id); null for a thread's first comment. */
	inReplyTo: number | null;
	posted: PostedComment;
}

/**
 * Every review comment of PR `ref` by REST (no GraphQL lag after a
 * write), oldest first, pages and all.
 */
/** How many of a PR's commits GitHub lists at most (REST `pulls/{n}/commits`). */
export const PR_COMMITS_LISTED = 250;

/**
 * The PR's commits as GitHub lists them now (REST, every page; GitHub
 * lists at most PR_COMMITS_LISTED): their oids, oldest first. A comment's
 * commit_id outside them GitHub puts on the head instead (CAR-233).
 */
export async function fetchPrCommits(ref: PrRef): Promise<string[]> {
	const out = await runGh(
		[
			"api",
			`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/commits`,
			"--paginate",
			"--jq",
			".[].sha",
		],
		{ what: "the PR's commits" },
	);
	return out
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(l));
}

export async function fetchReviewComments(
	ref: PrRef,
): Promise<ListedComment[]> {
	const out = safeJson(
		await runGh(
			[
				"api",
				`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/comments`,
				"--paginate",
				"--slurp",
			],
			{ what: "the PR's review comments" },
		),
	);
	if (!Array.isArray(out)) {
		throw new GhError("gh returned an unexpected response for the comments");
	}
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	return out.flat().flatMap((raw): ListedComment[] => {
		const c = rec(raw);
		if (typeof c.id !== "number" || !str(c.node_id)) return [];
		return [
			{
				restId: c.id,
				nodeId: str(c.node_id),
				body: str(c.body),
				login: str(rec(c.user).login),
				path: str(c.path),
				inReplyTo:
					typeof c.in_reply_to_id === "number" ? c.in_reply_to_id : null,
				posted: postedFrom(JSON.stringify(c), "the comment"),
			},
		];
	});
}

/** How many of the PR's newest threads a new thread is looked for among. */
const NEWEST_FULL_THREADS = 5;
/** The PR's newest threads, by the id of each one's first comment. */
const NEWEST_THREADS = 20;
const NEWEST_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(last: ${NEWEST_THREADS}) { nodes { id first: comments(first: 1) { nodes { id } } } }
    }
  }
}`;

/**
 * The id of the thread whose first comment is `commentId` (a GraphQL node
 * id; GitHub's comments don't name their thread): among the PR's newest
 * threads, where a thread just started is, or, with `everywhere`, among
 * all of them. Null when GitHub's GraphQL doesn't list it (yet).
 */
export async function findThreadOf(
	ref: PrRef,
	commentId: string,
	everywhere = false,
): Promise<string | null> {
	let nodes: unknown[];
	if (everywhere) {
		nodes = await fetchThreadSummaries(ref);
	} else {
		const out = safeJson(
			await runGh(
				[
					"api",
					"graphql",
					"-f",
					`query=${NEWEST_THREADS_QUERY}`,
					"-f",
					`owner=${ref.owner}`,
					"-f",
					`name=${ref.repo}`,
					"-F",
					`number=${ref.number}`,
				],
				{ what: "the review threads" },
			),
		);
		const conn = rec(
			rec(rec(rec(out).data).repository).pullRequest,
		).reviewThreads;
		const list = rec(conn).nodes;
		if (!Array.isArray(list)) {
			throw new GhError("gh returned an unexpected response for the threads");
		}
		nodes = list;
	}
	for (const node of nodes) {
		const t = rec(node);
		const first = rec((rec(t.first).nodes as unknown[] | undefined)?.[0]);
		if (first.id === commentId && typeof t.id === "string" && t.id) {
			return t.id;
		}
	}
	return null;
}

/**
 * The PR's newest threads, each with where it is and what the viewer may
 * do to it (THREAD_PLACE), its first comment's id and how many comments
 * it has (a reply may have come already): no comments' text, authors or
 * pages (CAR-464: about 0.4 s less than NEWEST_FULL_QUERY on
 * GitHub, scratch PR #1, 15 runs). GitHub's comments don't name their
 * thread (no field on PullRequestReviewComment, nor in the REST answer),
 * so a thread just started is looked for among the newest.
 */
const NEWEST_PLACES_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(last: ${NEWEST_FULL_THREADS}) { nodes { ${THREAD_PLACE} first: comments(first: 1) { nodes { id } } comments { totalCount } } }
    }
  }
}`;

/**
 * The thread whose first comment is `commentId` (a GraphQL node id), as
 * NEWEST_PLACES_QUERY reads it: its id, place, state and what the viewer
 * may do, without its comments (a just-posted thread's are the post's
 * own answer). Null when GitHub's GraphQL doesn't list it among the
 * newest (yet).
 */
export async function findPostedThread(
	ref: PrRef,
	commentId: string,
): Promise<Record<string, unknown> | null> {
	const out = safeJson(
		await runGh(
			[
				"api",
				"graphql",
				"-f",
				`query=${NEWEST_PLACES_QUERY}`,
				"-f",
				`owner=${ref.owner}`,
				"-f",
				`name=${ref.repo}`,
				"-F",
				`number=${ref.number}`,
			],
			{ what: "the new thread" },
		),
	);
	const list = rec(
		rec(rec(rec(rec(out).data).repository).pullRequest).reviewThreads,
	).nodes;
	if (!Array.isArray(list)) {
		throw new GhError("gh returned an unexpected response for the threads");
	}
	for (const node of list) {
		const t = rec(node);
		const first = rec((rec(t.first).nodes as unknown[] | undefined)?.[0]);
		if (first.id === commentId && typeof t.id === "string" && t.id) return t;
	}
	return null;
}

const NEWEST_FULL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(last: ${NEWEST_FULL_THREADS}) { nodes { ${THREAD_FIELDS} ${CONTENT_FIELDS} } }
    }
  }
}`;

/**
 * The thread whose first comment is `commentId` (a GraphQL node id), with
 * its summary and content, from one read of the PR's newest threads
 * (CAR-419: a thread just started is among them): the id, the summary
 * (THREAD_FIELDS) and the content (CONTENT_FIELDS) in one answer, where
 * findThreadOf and a write's re-read took three. Null when GitHub's
 * GraphQL doesn't list it among them (yet), or lists more comments than
 * one page (read it the long way).
 */
export async function findNewThread(
	ref: PrRef,
	commentId: string,
): Promise<{ id: string; summary: unknown; content: unknown } | null> {
	const out = safeJson(
		await runGh(
			[
				"api",
				"graphql",
				"-f",
				`query=${NEWEST_FULL_QUERY}`,
				"-f",
				`owner=${ref.owner}`,
				"-f",
				`name=${ref.repo}`,
				"-F",
				`number=${ref.number}`,
			],
			{ what: "the new thread" },
		),
	);
	const list = rec(
		rec(rec(rec(rec(out).data).repository).pullRequest).reviewThreads,
	).nodes;
	if (!Array.isArray(list)) {
		throw new GhError("gh returned an unexpected response for the threads");
	}
	for (const node of list) {
		const t = rec(node);
		const first = rec((rec(t.first).nodes as unknown[] | undefined)?.[0]);
		if (first.id !== commentId || typeof t.id !== "string" || !t.id) continue;
		const comments = rec(t.comments);
		if (
			!Array.isArray(comments.nodes) ||
			rec(comments.pageInfo).hasNextPage === true
		) {
			return null;
		}
		return {
			id: t.id,
			summary: t,
			content: { id: t.id, comments: t.comments },
		};
	}
	return null;
}

/**
 * GitHub's merge base of `base` (the PR's base commit, or its branch) and
 * commit `head` (its REST compare), which a LEFT line of a comment on
 * `head` resolves against.
 */
export async function fetchMergeBase(
	ref: PrRef,
	base: string,
	head: string,
	read: ReadSignal = {},
): Promise<string> {
	const out = await runGh(
		[
			"api",
			// A branch name's own slashes stay; anything else is escaped.
			// The second page of one commit: GitHub leaves the files out of
			// any page past the first, and keeps merge_base_commit on every
			// one (gallery #7, 60 files: 261 kB → 10 kB; a 1-commit PR too).
			`repos/${ref.owner}/${ref.repo}/compare/${base.split("/").map(encodeURIComponent).join("/")}...${head}?per_page=1&page=2`,
			"--jq",
			".merge_base_commit.sha",
		],
		{ ...read, what: "the merge base" },
	);
	const sha = out.trim();
	if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) {
		throw new GhError("gh returned an unexpected response for the merge base");
	}
	return sha;
}

/** What `GET /api/r/<id>/verdict` reads of GitHub, before verdict.ts maps it. */
export interface VerdictRead {
	/** GitHub's pullRequest node (verdictQuery); null as of a cutoff (not read). */
	pr: Record<string, unknown> | null;
	/** Every review node, oldest first. */
	reviews: unknown[];
	/** Every check context of the head (as of a cutoff: the cutoff's head). */
	checks: unknown[];
	/** The head the checks are of. */
	head: string;
}

/**
 * The Final Verdict's read of PR `ref`: one GraphQL call (verdictQuery),
 * and more only for reviews or checks past their first 100. Should GitHub
 * refuse `isRequired` (a field error fails the whole call), it is read
 * again without it: the checks then carry no isRequired (required null).
 */
export async function fetchVerdict(
	ref: PrRef,
	read: ReadSignal = {},
): Promise<VerdictRead> {
	try {
		return await fetchVerdictWith(ref, read, true);
	} catch (error) {
		if (error instanceof GhAbortedError || !(error instanceof GhError)) {
			throw error;
		}
		return fetchVerdictWith(ref, read, false);
	}
}

async function fetchVerdictWith(
	ref: PrRef,
	read: ReadSignal,
	required: boolean,
): Promise<VerdictRead> {
	return notFoundAsPr(ref, async () => {
		const out = safeJson(
			await runGh(
				[
					"api",
					"graphql",
					"-f",
					`query=${verdictQuery(required)}`,
					"-f",
					`owner=${ref.owner}`,
					"-f",
					`name=${ref.repo}`,
					"-F",
					`number=${ref.number}`,
				],
				{ ...read, what: "what blocks the merge" },
			),
		);
		const pr = rec(rec(rec(out).data).repository).pullRequest;
		if (pr === null || typeof pr !== "object" || Array.isArray(pr)) {
			throw new GhError(`PR ${ref.owner}/${ref.repo}#${ref.number} not found`);
		}
		const p = rec(pr);
		const unexpected = () =>
			new GhError("gh returned an unexpected response for the verdict");
		const reviewConn = rec(p.reviews);
		if (!Array.isArray(reviewConn.nodes)) throw unexpected();
		const commit = rec(
			(rec(p.commits).nodes as unknown[] | undefined)?.[0],
		).commit;
		const head = rec(commit).oid;
		if (typeof head !== "string" || !OID_FORM.test(head)) throw unexpected();
		const rollup = rec(commit).statusCheckRollup;
		const checkConn = rec(rec(rollup).contexts);
		if (rollup !== null && !Array.isArray(checkConn.nodes)) throw unexpected();
		const firstChecks = rollup === null ? [] : (checkConn.nodes as unknown[]);
		const checkInfo = rec(checkConn.pageInfo);
		const [reviews, checks] = await Promise.all([
			rec(reviewConn.pageInfo).hasNextPage === true
				? fetchConnection(ref, "reviews", read)
				: reviewConn.nodes,
			checkInfo.hasNextPage === true && typeof checkInfo.endCursor === "string"
				? fetchCommitChecks(ref, head, read, {
						required,
						after: checkInfo.endCursor,
						nodes: firstChecks,
					})
				: firstChecks,
		]);
		return { pr: p, reviews, checks, head };
	});
}

/**
 * The Final Verdict's read as of a cutoff: the PR's reviews and the
 * cutoff's head's checks, as the overview's as-of read has them; nothing
 * GitHub only knows of now.
 */
export async function fetchVerdictAsOf(
	ref: PrRef,
	head: string,
	read: ReadSignal = {},
): Promise<VerdictRead> {
	return notFoundAsPr(ref, async () => {
		const [reviews, checks] = await Promise.all([
			fetchConnection(ref, "reviews", read),
			fetchCommitChecks(ref, head, read),
		]);
		return { pr: null, reviews, checks, head };
	});
}

/** A REST read's answer: its JSON, or GitHub's refusal (status null: none given). */
export type RestAnswer =
	| { ok: true; json: unknown }
	| { ok: false; status: number | null; message: string };

/** A REST GET, its refusal an answer rather than an error (rule reads). */
function restRead(
	path: string,
	what: string,
	read: ReadSignal,
	paginate = false,
): Promise<RestAnswer> {
	const args = ["api", path, ...(paginate ? ["--paginate", "--slurp"] : [])];
	// Counted like runGh's (ghIdle), with the environment of its start.
	return tracked(args, () =>
		restReadNow(args, what, { ...read, env: { ...process.env } }),
	);
}

async function restReadNow(
	args: string[],
	what: string,
	read: ReadSignal & { env: NodeJS.ProcessEnv },
): Promise<RestAnswer> {
	const result = await spawnRead(args, {
		...read,
		timeoutMs: GH_TIMEOUT_MS,
		what,
	});
	if (result.code === 0) {
		try {
			return { ok: true, json: JSON.parse(result.stdout) };
		} catch {
			return { ok: false, status: null, message: "not JSON" };
		}
	}
	const a = writeAnswer(result.stdout, result.stderr);
	return { ok: false, status: a.status, message: a.message };
}

/** The base branch's rule as GitHub lets the viewer read it (verdict.ts ruleOf). */
export interface RuleReads {
	/** `GET branches/{b}`: `protected`, among others. */
	branch: RestAnswer;
	/** `GET branches/{b}/protection`: the classic protection (admin only). */
	protection: RestAnswer;
	/** `GET rules/branches/{b}`, every page: the rulesets' rules. */
	rules: RestAnswer;
}

/** Reads branch `branch`'s rule three ways at once (RuleReads). */
export async function fetchRuleReads(
	ref: PrRef,
	branch: string,
	read: ReadSignal = {},
): Promise<RuleReads> {
	// A branch name's own slashes stay (GitHub takes them); anything else is escaped.
	const b = branch.split("/").map(encodeURIComponent).join("/");
	const repo = `repos/${ref.owner}/${ref.repo}`;
	const [branchAnswer, protection, rules] = await Promise.all([
		restRead(`${repo}/branches/${b}`, "the base branch", read),
		restRead(`${repo}/branches/${b}/protection`, "the branch protection", read),
		restRead(`${repo}/rules/branches/${b}`, "the branch rules", read, true),
	]);
	return { branch: branchAnswer, protection, rules };
}

/** A pull request review as REST answers or lists it. */
export interface RestReview {
	/** Its GraphQL node id. */
	nodeId: string;
	/** Its REST id (what a dismissal goes to); 0 when GitHub gave none. */
	restId: number;
	login: string;
	state: string;
	body: string;
	/** "" while pending. */
	submittedAt: string;
	commitId: string;
	/** The review on GitHub (`html_url`); "" when GitHub gave none. */
	url: string;
}

function restReviewFrom(raw: unknown): RestReview | null {
	const r = rec(raw);
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	if (!str(r.node_id)) return null;
	return {
		nodeId: str(r.node_id),
		restId: typeof r.id === "number" ? r.id : 0,
		login: str(rec(r.user).login),
		state: str(r.state),
		body: str(r.body),
		submittedAt: str(r.submitted_at),
		commitId: str(r.commit_id),
		url: str(r.html_url),
	};
}

/**
 * Submits a review with `event` on commit `commit` of PR `ref`, at once
 * (REST `pulls/{n}/reviews`; no `comments`, `body` only when given). A
 * pending review of the viewer's (GitHub's 422) → "pending-review" with
 * the PR's files page; approving or requesting changes on one's own PR
 * (422) → "forbidden" with GitHub's message; other refusals by
 * writeRefusal. A GhError when it may land if sent again (it may also
 * have landed already).
 */
export async function postReview(
	ref: PrRef,
	review: { event: string; commit: string; body?: string },
	prUrl: string,
): Promise<RestReview> {
	const out = await runWrite(
		[
			"api",
			"-X",
			"POST",
			`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews`,
			"--input",
			"-",
		],
		"the verdict",
		(a) => {
			if (a.status !== 422) return null;
			if (/pending review/i.test(a.message)) {
				return new WriteRefusedError(
					"A pending review on GitHub blocks the verdict: submit or discard it",
					"pending-review",
					`${prUrl.replace(/\/+$/, "")}/files`,
				);
			}
			const own =
				/can ?not (approve|request changes on) your own pull request/i.exec(
					a.message,
				);
			if (own) {
				const said = own[0];
				return new WriteRefusedError(
					said.charAt(0).toUpperCase() + said.slice(1),
					"forbidden",
				);
			}
			return null;
		},
		JSON.stringify({
			event: review.event,
			commit_id: review.commit,
			...(review.body === undefined ? {} : { body: review.body }),
		}),
	);
	const posted = restReviewFrom(safeJson(out));
	if (!posted) {
		throw new GhError("gh returned an unexpected response for the verdict");
	}
	return posted;
}

/** What a dismissal of the reviewer's own opinion says on GitHub. */
const DISMISS_MESSAGE = "Changed to a comment";

/**
 * Dismisses review `restId` of PR `ref` (REST `PUT …/reviews/{id}/dismissals`,
 * `event: DISMISS`, DISMISS_MESSAGE): how Comment withdraws the viewer's
 * standing approval or change request. One already dismissed is done
 * (GitHub's 422 "Can not dismiss a dismissed pull request review", checked
 * on carbonless-scratch 2026-11-01); other refusals by writeRefusal, a
 * GhError when it may land if sent again.
 */
export async function dismissReview(ref: PrRef, restId: number): Promise<void> {
	try {
		await runWrite(
			[
				"api",
				"-X",
				"PUT",
				`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews/${restId}/dismissals`,
				"--input",
				"-",
			],
			"the dismissal",
			() => null,
			JSON.stringify({ message: DISMISS_MESSAGE, event: "DISMISS" }),
		);
	} catch (error) {
		if (
			error instanceof WriteRefusedError &&
			/dismiss a dismissed/i.test(error.message)
		) {
			return;
		}
		throw error;
	}
}

/** Every review of PR `ref` by REST (what a verdict's retry looks among), oldest first. */
export async function fetchReviews(ref: PrRef): Promise<RestReview[]> {
	const out = safeJson(
		await runGh(
			[
				"api",
				`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews`,
				"--paginate",
				"--slurp",
			],
			{ what: "the PR's reviews" },
		),
	);
	if (!Array.isArray(out)) {
		throw new GhError("gh returned an unexpected response for the reviews");
	}
	return out.flat().flatMap((raw) => {
		const r = restReviewFrom(raw);
		return r ? [r] : [];
	});
}

/**
 * PR `ref`'s author and pending review requests, by REST `pulls/<n>`
 * (no GraphQL lag after a hand-off write): `user.login`,
 * `requested_reviewers` (logins) and `requested_teams` (as `owner/slug`:
 * a PR's teams are its repo owner's).
 */
export async function fetchPullRequests(ref: PrRef): Promise<{
	author: string;
	users: string[];
	teams: string[];
	/** REST's `state`: "open" or "closed" (merged too). */
	open: boolean;
}> {
	const out = rec(
		safeJson(
			await runGh(
				["api", `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`],
				{
					what: "the PR's review requests",
				},
			),
		),
	);
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	const list = (v: unknown) => (Array.isArray(v) ? v : []);
	return {
		author: str(rec(out.user).login),
		users: list(out.requested_reviewers)
			.map((u) => str(rec(u).login))
			.filter(Boolean),
		teams: list(out.requested_teams)
			.map((t) => str(rec(t).slug))
			.filter(Boolean)
			.map((slug) => `${ref.owner}/${slug}`),
		open: out.state === "open",
	};
}

const REQUEST_REMOVALS_QUERY =
	"query RequestRemovals($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { timelineItems(last: 10, itemTypes: [REVIEW_REQUEST_REMOVED_EVENT]) { nodes { ... on ReviewRequestRemovedEvent { createdAt actor { login } requestedReviewer { ... on User { login } ... on Mannequin { login } } } } } } } }";

/**
 * PR `ref`'s last 10 withdrawn review requests of users (GraphQL
 * `REVIEW_REQUEST_REMOVED_EVENT`s), oldest first: whose request, who
 * withdrew it (null: unknown), when. Teams' are left out.
 */
export async function fetchRequestRemovals(
	ref: PrRef,
): Promise<{ who: string; by: string | null; at: string }[]> {
	const out = rec(
		safeJson(
			await runGh(
				[
					"api",
					"graphql",
					"-f",
					`query=${REQUEST_REMOVALS_QUERY}`,
					"-f",
					`owner=${ref.owner}`,
					"-f",
					`name=${ref.repo}`,
					"-F",
					`number=${ref.number}`,
				],
				{ what: "the PR's withdrawn review requests" },
			),
		),
	);
	const nodes = rec(
		rec(rec(rec(rec(out.data).repository).pullRequest).timelineItems),
	).nodes;
	const str = (v: unknown) => (typeof v === "string" ? v : "");
	return (Array.isArray(nodes) ? nodes : []).flatMap((n) => {
		const who = str(rec(rec(n).requestedReviewer).login);
		const at = str(rec(n).createdAt);
		if (!who || !at) return [];
		return [{ who, by: str(rec(rec(n).actor).login) || null, at }];
	});
}

/** `org/slug` teams as REST's `team_reviewers` takes them: the slug alone. */
const teamSlugs = (teams: string[]) =>
	teams.map((t) => t.slice(t.indexOf("/") + 1));

/**
 * Requests reviews of PR `ref` from `users` and `teams` (`org/slug`), at
 * once (REST `POST …/requested_reviewers`, a JSON body). A refusal is a
 * WriteRefusedError with GitHub's message, a GhError when it may land if
 * sent again.
 */
export async function requestReviewers(
	ref: PrRef,
	users: string[],
	teams: string[],
): Promise<void> {
	await reviewRequestsWrite(ref, "POST", users, teams, "the review request");
}

/** Withdraws PR `ref`'s review requests of `users` and `teams` (REST `DELETE …/requested_reviewers`). */
export async function removeRequestedReviewers(
	ref: PrRef,
	users: string[],
	teams: string[],
): Promise<void> {
	await reviewRequestsWrite(
		ref,
		"DELETE",
		users,
		teams,
		"withdrawing the review request",
	);
}

async function reviewRequestsWrite(
	ref: PrRef,
	method: "POST" | "DELETE",
	users: string[],
	teams: string[],
	what: string,
): Promise<void> {
	await runWrite(
		[
			"api",
			"-X",
			method,
			`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/requested_reviewers`,
			"--input",
			"-",
		],
		what,
		() => null,
		JSON.stringify({ reviewers: users, team_reviewers: teamSlugs(teams) }),
	);
}

/**
 * What the merge banner reads of PR `ref` (CAR-454), in one GraphQL call:
 * the repo's allowed methods, the viewer's default and permission, the
 * PR's merge facts and queue entry, and GitHub's own commit title and
 * message for a merge and a squash (viewerMergeHeadlineText/BodyText:
 * the repo's settings applied, as GitHub's merge box prefills them).
 */
const MERGE_FACTS_QUERY = `query PrMergeFacts($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
    viewerDefaultMergeMethod viewerPermission deleteBranchOnMerge
    pullRequest(number: $number) {
      id state isDraft mergeable mergeStateStatus headRefOid viewerDidAuthor
      reviewDecision
      headChecks: commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      isMergeQueueEnabled isInMergeQueue
      mergeQueueEntry { position state }
      viewerCanDeleteHeadRef
      headRef { id name }
      mergeHeadline: viewerMergeHeadlineText(mergeType: MERGE)
      mergeBody: viewerMergeBodyText(mergeType: MERGE)
      squashHeadline: viewerMergeHeadlineText(mergeType: SQUASH)
      squashBody: viewerMergeBodyText(mergeType: SQUASH)
    }
  }
}`;

/** The merge read's answer: the repository node, its pullRequest inside. */
export async function fetchMergeRead(
	ref: PrRef,
	read: ReadSignal = {},
): Promise<Record<string, unknown>> {
	return notFoundAsPr(ref, async () => {
		const out = safeJson(
			await runGh(
				[
					"api",
					"graphql",
					"-f",
					`query=${MERGE_FACTS_QUERY}`,
					"-f",
					`owner=${ref.owner}`,
					"-f",
					`name=${ref.repo}`,
					"-F",
					`number=${ref.number}`,
				],
				{ ...read, what: "whether the PR can merge" },
			),
		);
		const repository = rec(rec(out).data).repository;
		const pr = rec(repository).pullRequest;
		if (pr === null || typeof pr !== "object" || Array.isArray(pr)) {
			throw new GhError(`PR ${ref.owner}/${ref.repo}#${ref.number} not found`);
		}
		return rec(repository);
	});
}

/**
 * GitHub's refusal of a merge whose expectedHeadOid isn't the PR's head
 * ("Head branch was modified. Review and try the merge again.",
 * carbonless-scratch 2026-12-06). Only that: any other refusal shows
 * GitHub's own words.
 */
const HEAD_MOVED = /\bhead branch was modified\b/i;

/** A merge write's refusals: a moved head is "stale" (refresh), others as writeRefusal. */
const mergeRefusal = (a: WriteAnswer): WriteRefusedError | null =>
	!transientWrite(a) && HEAD_MOVED.test(a.message)
		? new WriteRefusedError("The head moved: refresh to see it", "stale")
		: null;

/**
 * The GraphQL arguments of a merge write: the query, then each variable as
 * a raw string field (`-f`: never read as a file or a number, and sent as
 * GraphQL variables, never into the query text).
 */
function graphqlArgs(query: string, vars: Record<string, string>): string[] {
	const args = ["api", "graphql", "-f", `query=${query}`];
	for (const [k, v] of Object.entries(vars)) args.push("-f", `${k}=${v}`);
	return args;
}

/**
 * What a merge's answer carries of the PR (CAR-598): enough for the
 * banner's facts after it (merge.ts mergeFactsAfter) without another read.
 */
const MERGED_PR =
	"pullRequest { state headRefOid viewerCanDeleteHeadRef headRef { id name } }";
const MERGE_MUTATION = `mutation PrMerge($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!) {
  mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method }) { ${MERGED_PR} }
}`;
const MERGE_MESSAGE_MUTATION = `mutation PrMerge($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!, $title: String!, $body: String!) {
  mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method, commitHeadline: $title, commitBody: $body }) { ${MERGED_PR} }
}`;
const ENQUEUE_MUTATION = `mutation PrEnqueue($id: ID!, $head: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { position state } }
}`;
const DEQUEUE_MUTATION = `mutation PrDequeue($id: ID!) {
  dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { id } }
}`;
const DELETE_REF_MUTATION = `mutation PrDeleteBranch($ref: ID!) {
  deleteRef(input: { refId: $ref }) { clientMutationId }
}`;

/** gh's arguments for each merge write (exported for tests). */
export const mergeWriteArgs = {
	merge: (
		prId: string,
		head: string,
		method: string,
		message?: { title: string; body: string },
	) =>
		message
			? graphqlArgs(MERGE_MESSAGE_MUTATION, {
					id: prId,
					head,
					method,
					title: message.title,
					body: message.body,
				})
			: graphqlArgs(MERGE_MUTATION, { id: prId, head, method }),
	enqueue: (prId: string, head: string) =>
		graphqlArgs(ENQUEUE_MUTATION, { id: prId, head }),
	dequeue: (prId: string) => graphqlArgs(DEQUEUE_MUTATION, { id: prId }),
	deleteRef: (refId: string) =>
		graphqlArgs(DELETE_REF_MUTATION, { ref: refId }),
};

/**
 * One merge write (merge, enqueue, dequeue, delete the branch), as the gh
 * login: GitHub's refusal is a WriteRefusedError with its message (a moved
 * head "stale"); a GhError when it may have landed (never retried here).
 * Answers the mutation's payload (`mergePullRequest`'s, …), or null when
 * GitHub's answer can't be read (the write landed all the same).
 */
export async function postMergeWrite(
	args: string[],
	what: string,
): Promise<Record<string, unknown> | null> {
	const out = await runWrite(args, what, mergeRefusal);
	try {
		const data = rec(rec(JSON.parse(out)).data);
		const payload = Object.values(data)[0];
		return payload !== null &&
			typeof payload === "object" &&
			!Array.isArray(payload)
			? (payload as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}
