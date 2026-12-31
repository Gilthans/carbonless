import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, spawn } from "node:child_process";
import { type Readable, Transform } from "node:stream";
import { beginCall } from "./activity.js";
import {
	defaultGitSlots,
	type GitPriority,
	GitSlots,
	type SlotStats,
} from "./gitSlots.js";
import {
	AFTER_TRANSFER_STALL_MS,
	firstErrorLine,
	StderrReader,
} from "./gitStderr.js";
import { BoundedText, errorLine } from "./scrub.js";
import { noteSpawn } from "./spawnWatch.js";
import { argsSummary, tracer } from "./trace.js";
import {
	killTreesOnExit,
	killTreesSync,
	killWindowsTree,
	type SpawnWindow,
	type TreeRoot,
	type TreeToKill,
} from "./winTree.js";

export class GitError extends Error {}

export interface RunGitOptions {
	env?: Record<string, string>;
	input?: string | Uint8Array;
	/** Return "" instead of throwing when git exits non-zero. */
	allowFailure?: boolean;
	/** Kill git after this long; that counts as a failure. */
	timeoutMs?: number;
	/**
	 * Kill git when aborted (a session closing), a failure too; once
	 * aborted, git isn't started.
	 */
	signal?: AbortSignal;
	/**
	 * A timed git that stays in crb's session (not detached), so it can
	 * prompt on the terminal (`crb telemetry on|send`); its timeout kills it
	 * alone, not its children.
	 */
	attached?: boolean;
	/**
	 * Runs git (and what it starts) at the lowest CPU priority: background
	 * work no request waits on (clone maintenance). Queued as background
	 * too (gitSlots.ts).
	 */
	lowPriority?: boolean;
	/**
	 * Which queue it waits in for a slot (gitSlots.ts): by default
	 * background when lowPriority or run under `inBackground`, else
	 * foreground.
	 */
	priority?: GitPriority;
	/**
	 * On a timeout or an abort, settle only once git has exited: for a
	 * holder of the repo lock, which must not hand it over while its git
	 * still runs. With a `signal`, what git started (a hook) is killed too,
	 * as a timed git's is (CAR-625): waited for as well on Windows, where it
	 * holds the folder; elsewhere only git itself is waited for.
	 */
	waitForExit?: boolean;
	/**
	 * Kill git once it has written nothing (stdout or stderr: a `--progress`
	 * git's updates) for this long, however long it has run (CAR-447): a
	 * stall, never a slow transfer that keeps going. A failure with
	 * `stalled`, its tree killed as a timeout's. Its stderr comes without
	 * its progress, and its span records the bytes and objects received,
	 * the refs it changed (CAR-597) and, on a failure or a stall, git's
	 * first error line (gitStderr.ts).
	 */
	stallMs?: number;
}

/**
 * Inherited GIT_* variables that only affect transport, diagnostics and where
 * the user keeps their git config (GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM,
 * GIT_CONFIG_NOSYSTEM: a relocated config is still the user's config). Every
 * other GIT_* variable is dropped: GIT_DIR, GIT_NAMESPACE, GIT_OBJECT_DIRECTORY
 * and friends would redirect reads and writes to another repository (for
 * example when crb runs from a git hook or alias), and GIT_AUTHOR_*,
 * GIT_COMMITTER_*, GIT_CONFIG_COUNT/KEY_<n>/VALUE_<n> and
 * GIT_CONFIG_PARAMETERS (config injected by a parent git process) would
 * change what we write.
 */
const INHERITED_GIT_VARS = new Set([
	"GIT_ASKPASS",
	"GIT_TERMINAL_PROMPT",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_SSH_VARIANT",
	"GIT_PROXY_COMMAND",
	"GIT_SSL_CAINFO",
	"GIT_SSL_CAPATH",
	"GIT_SSL_CERT",
	"GIT_SSL_KEY",
	"GIT_SSL_CERT_PASSWORD_PROTECTED",
	"GIT_HTTP_PROXY_AUTHMETHOD",
	"GIT_HTTP_USER_AGENT",
	"GIT_HTTP_LOW_SPEED_LIMIT",
	"GIT_HTTP_LOW_SPEED_TIME",
	"GIT_EXEC_PATH",
	"GIT_CURL_VERBOSE",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_SYSTEM",
	"GIT_CONFIG_NOSYSTEM",
]);

/** process.env minus the GIT_* variables that could redirect or change git. */
export function inheritedEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (
			!key.startsWith("GIT_") ||
			INHERITED_GIT_VARS.has(key) ||
			key.startsWith("GIT_TRACE")
		) {
			env[key] = value;
		}
	}
	return env;
}

/**
 * Kills a detached child's whole process group (the child alone if that
 * fails). On Windows the tree goes, checked by start times (winTree.ts):
 * the promise settles once a look finds nothing of it.
 */
function killGroup(child: ChildProcess): Promise<void> {
	if (process.platform === "win32") {
		// No process groups: the tree goes (a repack's pack-objects, an
		// alias's shell), else they outlive git holding the clone's files.
		// A low-priority wrapper's git is a root too, once it said its pid.
		const wrapper = wrappers.get(child);
		const { killed, swept } = killWindowsTree(
			child,
			startedAt.get(child) ?? Date.now(),
			wrapper
				? {
						wrapped: true,
						...(wrapper.git ? { roots: [wrapper.git] } : {}),
					}
				: {},
		);
		if (!killed) child.kill("SIGKILL");
		return swept;
	}
	try {
		if (child.pid === undefined) throw new Error("not started");
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
	return Promise.resolve();
}

/** When each timed git started: its Windows tree's spawn window. */
const startedAt = new WeakMap<ChildProcess, SpawnWindow>();

/**
 * Windows' low-priority wrappers (lowPriorityCommand), with their git once
 * the wrapper reported its pid (WRAPPER_PID_FD): a root of the tree's
 * sweep, live, started by the time the report came. Killed first, the
 * wrapper's job takes git, and git's children are found under its pid.
 */
const wrappers = new WeakMap<ChildProcess, { git?: TreeRoot }>();

/**
 * Timed gits still running. They are in their own process groups, so a
 * Ctrl-C to crb no longer reaches them: crb kills them on its way out.
 */
const detached = new Set<ChildProcess>();
let killOnExit = false;

/**
 * How many gits run at once (CAR-368): every runGit waits for a slot,
 * foreground first. A long-running git (spawnLongGit), an `attached` one
 * (which may wait on the terminal) and a network one (NETWORK) take none:
 * holding one for their whole life, or a stalled remote's, would starve
 * the rest, or deadlock.
 */
let slots = new GitSlots(defaultGitSlots());

/** The slots' counts now (tests, traces). */
export const gitSlotStats = (): SlotStats => slots.stats();

/** Swaps the slots (tests): returns the restore. */
export function useGitSlots(next: GitSlots): () => void {
	const before = slots;
	slots = next;
	return () => {
		slots = before;
	};
}

const background = new AsyncLocalStorage<true>();

/**
 * Runs `fn` as background work (compaction, telemetry's scheduled push):
 * its gits, and those of what it starts, queue behind every request's.
 */
export const inBackground = <T>(fn: () => T): T => background.run(true, fn);

/** Whether a git started now queues as background (tests). */
export const inBackgroundNow = (): boolean => background.getStore() === true;

/** Gits waiting for a slot: their args (the leak check counts them too). */
const queued = new Set<{ args: readonly string[] }>();

/** Every git this process started and that hasn't exited yet: its args. */
const running = new Map<ChildProcess, readonly string[]>();

/**
 * The gits still running (the test hook's leak check), as `git <args>`,
 * then those waiting for a slot, as `(queued) git <args>`.
 */
export function gitChildren(): string[] {
	return [
		...[...running.values()].map((args) =>
			`git ${args.join(" ")}`.slice(0, 160),
		),
		...[...queued].map(({ args }) =>
			`(queued) git ${args.join(" ")}`.slice(0, 160),
		),
	];
}

/**
 * Kills every git still running and waits until each has exited (tests: a
 * git one test left behind never reaches the next).
 */
export async function killRunningGits(): Promise<void> {
	await Promise.all(
		[...running.keys()].map(async (child) => {
			const closed = new Promise<void>((r) => child.once("close", () => r()));
			if (detached.has(child)) void killGroup(child);
			else child.kill("SIGKILL");
			// Its pipes may be held by what it started.
			child.stdout?.destroy();
			child.stderr?.destroy();
			await closed;
		}),
	);
}

/**
 * Kills every timed git still running, with its children. On crb's way
 * out on Windows: one blocking look for all of them, then each git by its
 * handle whatever it found (killTreesSync): none outlives crb.
 */
export function killDetachedGits(): void {
	if (process.platform === "win32") killTreesSync(takeDetachedTrees());
	else for (const child of detached) void killGroup(child);
	detached.clear();
}

/**
 * The timed gits' trees, forgotten here (crb's exit looks for them no
 * more): for a caller that kills them in its own look, with the agents'
 * (killHelpers, Windows: CAR-601).
 */
export function takeDetachedTrees(): TreeToKill[] {
	const trees = [...detached].map(exitTree);
	detached.clear();
	return trees;
}

/**
 * A timed git's tree for a blocking look (killTreesSync): a low-priority
 * wrapper's git a root too, once the wrapper said its pid (CAR-595).
 */
function exitTree(child: ChildProcess): TreeToKill {
	const git = wrappers.get(child)?.git;
	return {
		child,
		spawned: startedAt.get(child) ?? Date.now(),
		...(git ? { roots: [git] } : {}),
	};
}

/**
 * Another module's child spawned `detached` (gh's first clone): killed
 * with its tree as a timed git is (killTree), and when crb exits.
 */
export const trackTree = (child: ChildProcess, at: number): void =>
	trackDetached(child, at);

/** Kills a trackTree child's tree: settles once nothing of it is left. */
export const killTree = (child: ChildProcess): Promise<void> =>
	killGroup(child);

/** `at`: taken before the spawn, so a Windows sweep's window opens before
 * the first process of the tree (a low-priority git's wrapper) starts;
 * called once spawn() returned, which bounds the root's own start. */
function trackDetached(child: ChildProcess, at: number): void {
	startedAt.set(child, { since: at, bornBy: Date.now() });
	detached.add(child);
	child.on("close", () => detached.delete(child));
	if (!killOnExit) {
		killOnExit = true;
		// However crb ends (a signal handler's exit, an uncaught error). On
		// Windows one look for these and the agents' trees together.
		if (process.platform === "win32")
			killTreesOnExit(() => [...detached].map(exitTree));
		else process.on("exit", killDetachedGits);
	}
}

/**
 * The wrapper's fd that crb reads its git's pid from (one line), when crb
 * opened it; written once git started, then closed.
 */
export const WRAPPER_PID_FD = 3;

/**
 * Reads the git pid a wrapper says (WRAPPER_PID_FD) into `wrappers`: a
 * live root from the wrapper's spawn, started by the time it was read.
 */
function trackWrapper(child: ChildProcess, since: number): void {
	const entry: { git?: TreeRoot } = {};
	wrappers.set(child, entry);
	const fd = child.stdio[WRAPPER_PID_FD] as Readable | null | undefined;
	if (!fd) return;
	let text = "";
	fd.on("data", (d: Buffer) => {
		text += d.toString();
		const m = /^(\d+)\r?\n/.exec(text);
		if (m && !entry.git)
			entry.git = {
				pid: Number(m[1]),
				since,
				live: true,
				bornBy: Date.now(),
			};
	});
	fd.on("error", () => {});
}

/**
 * Windows: sets its own priority, then runs the command it is given with
 * this process's stdio and exits with its code (lowPriorityCommand). Says
 * its child's pid on WRAPPER_PID_FD when crb opened one (CAR-595).
 */
const LOW_PRIORITY_WRAPPER = [
	'try { require("node:os").setPriority(19); } catch {}',
	"const [command, ...args] = process.argv.slice(1);",
	'const c = require("node:child_process").spawn(command, args, { stdio: "inherit", windowsHide: true });',
	`if (c.pid !== undefined) try { const fs = require("node:fs"); fs.writeSync(${WRAPPER_PID_FD}, c.pid + "\\n"); fs.closeSync(${WRAPPER_PID_FD}); } catch {}`,
	'c.on("error", (e) => { process.stderr.write(e.message + "\\n"); process.exit(127); });',
	'c.on("exit", (code) => process.exit(code ?? 1));',
].join("\n");

/** Set once `nice` was found missing (ENOENT): low priority then runs plain git. */
let niceMissing = false;

/**
 * How to start `git <args>` at the lowest CPU priority from its first
 * process on (CAR-353): what it starts (pack-objects, an alias's shell)
 * inherits it. Setting it on the pid after spawn came too late: git could
 * have started a child at normal priority by then. POSIX: under `nice`
 * (plain git if there is none). Windows has none, so a node wrapper lowers
 * its own priority class first (a child's class follows a below-normal
 * parent's), then starts git; without NODE_OPTIONS, which is crb's, not
 * the wrapper's (a broken one would stop it before git starts). CPU only:
 * no I/O priority.
 */
export function lowPriorityCommand(
	gitArgs: string[],
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = {},
): {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	/** The wrapper's: where it says its git's pid, when opened. */
	pidFd?: number;
} {
	if (platform === "win32") {
		const { NODE_OPTIONS: _crbs, ...rest } = env;
		return {
			command: process.execPath,
			args: ["-e", LOW_PRIORITY_WRAPPER, "--", "git", ...gitArgs],
			env: rest,
			pidFd: WRAPPER_PID_FD,
		};
	}
	if (niceMissing) return { command: "git", args: gitArgs, env };
	return { command: "nice", args: ["-n", "19", "git", ...gitArgs], env };
}

/** Spans of each git run, when $CRB_TRACE_DIR is set (trace.ts). */
const traced = tracer();

/**
 * Subcommands that talk to a remote. They take no slot (CAR-368): their
 * cost is the network's, not the machine's, and one stalled on it (a fetch
 * has no timeout of its own) must never hold up a local git.
 */
const NETWORK = new Set([
	"fetch",
	"pull",
	"push",
	"ls-remote",
	"clone",
	"fetch-pack",
	"send-pack",
]);

/** git's subcommand in `args` (after its global options and their values). */
export function gitCommand(args: readonly string[]): string {
	for (let i = 0; i < args.length; i++) {
		const a = args[i] as string;
		if (VALUED.has(a)) i++;
		else if (!a.startsWith("-")) return a;
	}
	return "?";
}

/** git's global options whose value is the next argument (`--git-dir <p>`). */
const VALUED = new Set([
	"-c",
	"-C",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--attr-source",
]);

/**
 * Starts a git that keeps running (a `cat-file --batch` that answers many
 * reads, catFile.ts): the same environment as runGit's, counted as a spawn,
 * but not one of the gits a request waits on (gitChildren), since it
 * outlives requests on purpose. Killed when crb exits, however it ends.
 */
export function spawnLongGit(repoPath: string, args: string[]): ChildProcess {
	noteSpawn("git", args, `git ${gitCommand(args)}`);
	const child = spawn("git", ["-C", repoPath, ...args], {
		env: inheritedEnv(),
		stdio: ["pipe", "pipe", "pipe"],
		// No console window flashing up on Windows.
		windowsHide: true,
	});
	long.add(child);
	child.on("close", () => long.delete(child));
	child.on("error", () => long.delete(child));
	if (!killLongOnExit) {
		killLongOnExit = true;
		process.on("exit", () => {
			for (const c of long) c.kill("SIGKILL");
		});
	}
	return child;
}

/** Long-running gits (spawnLongGit) still alive. */
const long = new Set<ChildProcess>();
let killLongOnExit = false;

export async function runGit(
	repoPath: string,
	args: string[],
	opts: RunGitOptions = {},
): Promise<string> {
	return (await runGitBuffer(repoPath, args, opts)).toString("utf8");
}

/** Like `runGit`, but returns stdout as raw bytes. */
export async function runGitBuffer(
	repoPath: string,
	args: string[],
	opts: RunGitOptions = {},
): Promise<Buffer> {
	const result = await runGitFull(repoPath, args, opts).catch((error) => {
		if (opts.allowFailure) return null;
		throw error;
	});
	if (result === null) return Buffer.alloc(0);
	if (result.code === 0) return result.stdout;
	if (opts.allowFailure) return Buffer.alloc(0);
	const stderr = result.stderr.trim();
	throw new GitError(stderr || `git exited with code ${result.code}`);
}

/** What a git that ran to the end gave: its exit code, stdout and stderr. */
export interface GitResult {
	code: number;
	stdout: Buffer;
	stderr: string;
	/** With `allowFailure`: its `timeoutMs` ran out and it was killed. */
	timedOut?: true;
	/** With `allowFailure`: it made no progress for `stallMs` and was killed. */
	stalled?: true;
}

/** How a git that didn't run to the end ended, beyond its message. */
type Ending = "timeout" | "stall" | undefined;

/**
 * Runs git and reports its exit code with its output, for commands whose
 * non-zero exit is an answer, not a failure (`merge-tree --write-tree`
 * exits 1 with the tree and the conflicted paths, `diff-tree --quiet` 1
 * for a difference). A git that could not run, timed out or was stopped
 * still rejects with a GitError (`allowFailure` makes those an exit of -1).
 */
export function runGitFull(
	repoPath: string,
	args: string[],
	opts: RunGitOptions = {},
): Promise<GitResult> {
	return new Promise((resolve, reject) => {
		const fail = (message: string, ending?: Ending) => {
			if (opts.allowFailure) {
				resolve({
					code: -1,
					stdout: Buffer.alloc(0),
					stderr: message,
					...(ending === "timeout" ? { timedOut: true as const } : {}),
					...(ending === "stall" ? { stalled: true as const } : {}),
				});
			} else reject(new GitError(message));
		};
		if (opts.signal?.aborted) {
			fail("git was stopped");
			return;
		}
		if (opts.attached || NETWORK.has(gitCommand(args))) {
			startGit(repoPath, args, opts, resolve, reject, fail, () => {}, 0);
			return;
		}
		const priority =
			opts.priority ??
			(opts.lowPriority || background.getStore() ? "background" : "foreground");
		const queuedAt = Date.now();
		// What a request waiting on it says (activity.ts) until it starts.
		const endWait = beginCall(`git ${gitCommand(args)} (queued)`);
		// A slot may come free in another git's exit: this git's request,
		// span and background mark are the ones it was queued in.
		const inContext = AsyncLocalStorage.snapshot();
		const entry = { args };
		queued.add(entry);
		let started = false;
		const onAbort = () => {
			leave();
			queued.delete(entry);
			endWait();
			fail("git was stopped");
		};
		const leave = slots.acquire(priority, (release) => {
			started = true;
			queued.delete(entry);
			opts.signal?.removeEventListener("abort", onAbort);
			endWait();
			// Never throws: it may run in another git's exit listener.
			inContext(() =>
				startGit(
					repoPath,
					args,
					opts,
					resolve,
					reject,
					fail,
					release,
					Date.now() - queuedAt,
				),
			);
		});
		if (!started)
			opts.signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * How long a stall-watched git's output may still come after it exited
 * before it settles from its exit code (startGit): what it started may
 * hold its stderr open for ever, and a finished fetch is not a stall.
 */
export const EXIT_DRAIN_MS = 2000;

/** Times a stall watch was (re)started: at its git's (or gh's) start and per output. */
let stallWatchOutputs = 0;

/**
 * How many times stall watches were (re)started so far. Tests only: a
 * test on a fake clock must know crb has read a remote's progress before
 * it moves the clock, and nothing a caller sees says so (the watch is
 * internal by design). Exported rather than a trace event: the stall
 * tests run without a tracer.
 */
export const stallWatchCount = (): number => stallWatchOutputs;

/** Counts a stall watch's (re)start elsewhere (gh's clone). */
export const noteStallWatch = (): void => {
	stallWatchOutputs++;
};

/**
 * Spawns the git runGitFull queued, once it holds a slot; `release` frees
 * it when git has exited (or could not start). Its timeout counts from
 * here, not from the queue.
 */
function startGit(
	repoPath: string,
	args: string[],
	opts: RunGitOptions,
	resolve: (result: GitResult) => void,
	reject: (error: unknown) => void,
	fail: (message: string, ending?: Ending) => void,
	release: () => void,
	queuedMs: number,
): void {
	if (opts.signal?.aborted) {
		release();
		fail("git was stopped");
		return;
	}
	const name = `git ${gitCommand(args)}`;
	// A timed or stall-watched git, or one whose stop is waited for: its own
	// process group, its tree killed.
	const watched =
		(opts.timeoutMs !== undefined ||
			opts.stallMs !== undefined ||
			(opts.waitForExit === true && opts.signal !== undefined)) &&
		!opts.attached;
	let endStep = () => {};
	let span: ReturnType<typeof traced.start> | null = null;
	let run: ReturnType<typeof lowPriorityCommand>;
	let spawnedAt = 0;
	let child: ChildProcess & {
		stdin: NonNullable<ChildProcess["stdin"]>;
		stdout: NonNullable<ChildProcess["stdout"]>;
		stderr: NonNullable<ChildProcess["stderr"]>;
	};
	// Up to the spawn, a throw (a spawn listener's, a bad env) fails this
	// git alone and frees its slot: it may run in another git's exit
	// listener, where it would crash crb.
	try {
		// What a request waiting on it says (activity.ts), always.
		endStep = beginCall(name);
		span = traced.enabled
			? traced.start(
					name,
					{
						args: argsSummary(args),
						...(queuedMs > 0 ? { queuedMs } : {}),
					},
					{
						kind: "client",
					},
				)
			: null;
		noteSpawn("git", args, name);
		const gitArgs = ["-C", repoPath, ...args];
		const env = { ...inheritedEnv(), ...opts.env };
		run = opts.lowPriority
			? lowPriorityCommand(gitArgs, process.platform, env)
			: { command: "git", args: gitArgs, env };
		spawnedAt = Date.now();
		// A watched wrapper's git is a root of its tree's sweep (Windows).
		const pidFd = watched && run.pidFd !== undefined;
		child = spawn(run.command, run.args, {
			env: run.env,
			stdio: pidFd
				? ["pipe", "pipe", "pipe", "pipe"]
				: ["pipe", "pipe", "pipe"],
			// A timed git gets its own process group, so the timeout kills its
			// children too (a credential helper, an alias, a remote helper).
			// An untimed one stays in ours and goes with a Ctrl-C; a timed one
			// is killed when crb exits (killDetachedGits).
			detached: watched,
			// Windows: a detached console child would get a window of its own.
			windowsHide: true,
		});
	} catch (error) {
		release();
		endStep();
		span?.end(undefined, (error as Error).message);
		fail((error as Error).message);
		return;
	}
	// The slot is free once git itself has exited (or never started),
	// whatever its pipes or its children still do.
	child.once("exit", release);
	child.once("error", release);
	if (watched) trackDetached(child, spawnedAt);
	if (watched && run.pidFd !== undefined) trackWrapper(child, spawnedAt);
	running.set(child, args);
	child.on("close", () => running.delete(child));
	child.on("error", () => running.delete(child));
	const out: Buffer[] = [];
	const err: Buffer[] = [];
	// A stall-watched git's stderr, its progress apart (gitStderr.ts).
	const reader = opts.stallMs === undefined ? null : new StderrReader();
	// What it brought (CAR-597: how many fetches are no-ops): its objects
	// and the refs it changed, 0 when it said none.
	const progress = () =>
		reader
			? {
					...(reader.bytes == null ? {} : { bytes: reader.bytes }),
					objects: reader.objects,
					refs: reader.refs,
				}
			: {};
	// Its stderr as crb reads it: without a watched git's progress, so its
	// error line (firstErrorLine: scrub.ts's errorLine) is a message.
	const stderrText = () =>
		reader ? reader.text() : Buffer.concat(err).toString("utf8");
	// A timeout, a stall or an abort settles at once, without waiting for
	// the pipes to close.
	let stopped = false;
	// A stall-watched git that has exited: no stall any more, whatever
	// still holds its stderr (EXIT_DRAIN_MS).
	let exited = false;
	let drain: ReturnType<typeof setTimeout> | undefined;
	const stop = (message: string, ending?: Ending) => {
		// Once: a timer and an abort (or a settled git) never kill twice.
		if (stopped) return;
		stopped = true;
		clearTimeout(timer);
		clearTimeout(stallTimer);
		opts.signal?.removeEventListener("abort", onAbort);
		endStep();
		// What it printed before the kill says why it stalled.
		span?.end(
			{
				exit: "killed",
				...progress(),
				...(ending === "stall" ? { stalled: true } : {}),
				stderr: firstErrorLine(stderrText()),
			},
			message,
		);
		let swept = Promise.resolve();
		if (watched) swept = killGroup(child);
		else child.kill("SIGKILL");
		child.stdout.destroy();
		child.stderr.destroy();
		if (opts.waitForExit) {
			// Its tree too: what git was starting as it went (Windows).
			const exited =
				child.exitCode === null
					? new Promise<void>((r) => {
							child.once("close", () => r());
							child.once("error", () => r());
						})
					: Promise.resolve();
			void Promise.all([exited, swept]).then(() => fail(message, ending));
		} else fail(message, ending);
	};
	const timer =
		opts.timeoutMs === undefined
			? undefined
			: setTimeout(
					() => stop(`git timed out after ${opts.timeoutMs} ms`, "timeout"),
					opts.timeoutMs,
				);
	// Restarted by everything git writes: only silence ends it. Once the
	// transfer is done, the window is AFTER_TRANSFER_STALL_MS (gitStderr.ts).
	let stallTimer: ReturnType<typeof setTimeout> | undefined;
	const watchStall = () => {
		if (opts.stallMs === undefined || stopped || exited) return;
		stallWatchOutputs++;
		clearTimeout(stallTimer);
		const ms = reader?.transferDone ? AFTER_TRANSFER_STALL_MS : opts.stallMs;
		stallTimer = setTimeout(
			() => stop(`git made no progress for ${ms} ms`, "stall"),
			ms,
		);
	};
	watchStall();
	const onAbort = () => stop("git was stopped");
	opts.signal?.addEventListener("abort", onAbort, { once: true });
	child.stdout.on("data", (chunk: Buffer) => {
		out.push(chunk);
		watchStall();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		if (reader) reader.push(chunk.toString("utf8"));
		else err.push(chunk);
		watchStall();
	});
	child.stdin.on("error", () => {});
	child.on("error", (error) => {
		endStep();
		span?.end(undefined, error.message);
		clearTimeout(timer);
		clearTimeout(stallTimer);
		opts.signal?.removeEventListener("abort", onAbort);
		if (
			run.command === "nice" &&
			(error as NodeJS.ErrnoException).code === "ENOENT" &&
			!stopped
		) {
			// No `nice` here: git at normal priority, as before CAR-353,
			// rather than no maintenance at all.
			niceMissing = true;
			// Settled by the retry: the failed spawn's close says nothing.
			stopped = true;
			process.stderr.write(
				"crb: no `nice` on PATH: maintenance's git runs at normal priority\n",
			);
			release();
			runGitFull(repoPath, args, opts).then(resolve, reject);
			return;
		}
		fail(error.message);
	});
	// Settles from git's exit code: at its pipes' close, or (stall-watched)
	// EXIT_DRAIN_MS after its exit when something it started (an ssh
	// ControlPersist master, a credential daemon) still holds them open.
	let finished = false;
	const finish = (code: number | null) => {
		clearTimeout(timer);
		clearTimeout(stallTimer);
		clearTimeout(drain);
		opts.signal?.removeEventListener("abort", onAbort);
		if (stopped || finished) return; // Already settled (and its span ended).
		finished = true;
		endStep();
		const stderr = stderrText();
		span?.end(
			code === 0
				? { exit: 0, ...progress() }
				: { exit: code ?? -1, ...progress(), stderr: firstErrorLine(stderr) },
		);
		resolve({
			// A signal kill reports no code; it is a failure like any other.
			code: code ?? -1,
			stdout: Buffer.concat(out),
			stderr,
		});
	};
	child.on("close", (code) => finish(code));
	if (opts.stallMs !== undefined) {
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
	child.stdin.end(opts.input ?? "");
}

/**
 * A git's stdout as a stream, for output too big to hold (a blob's bytes,
 * CAR-189). Resolves once git has written at least `prefix` bytes, or
 * ended: the stream still carries every byte, and `head` is what has
 * arrived so far (at least `prefix` of them unless the output is shorter).
 * A git that fails before then rejects (GitError, its stderr), so a caller
 * can still answer with a status. One that fails after (or whose output is
 * not `expected` bytes long) destroys the stream with a GitError, never
 * ends it cleanly: a reader sees a failure, not a short success.
 * Destroying the stream kills git, and the child counts in `gitChildren`
 * until it has exited. Not detached: it is in crb's own process group.
 */
export function spawnGitStream(
	repoPath: string,
	args: string[],
	opts: { prefix?: number; expected?: number } = {},
): Promise<{ stream: Readable; head: Buffer }> {
	const prefix = Math.max(1, opts.prefix ?? 1);
	const name = `git ${gitCommand(args)}`;
	// As runGitFull: the activity step and span last until git has exited.
	const endStep = beginCall(name);
	const span = traced.enabled
		? traced.start(name, { args: argsSummary(args) }, { kind: "client" })
		: null;
	let ended = false;
	const end = (exit?: number | null, error?: string) => {
		if (ended) return;
		ended = true;
		endStep();
		if (error !== undefined) span?.end(undefined, error);
		else if (exit === 0) span?.end({ exit });
		else span?.end({ exit: exit ?? -1, stderr: errorLine(stderr.text()) });
	};
	noteSpawn("git", args, name);
	const child = spawn("git", ["-C", repoPath, ...args], {
		env: inheritedEnv(),
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	running.set(child, args);
	long.add(child);
	const gone = () => {
		running.delete(child);
		long.delete(child);
	};
	child.on("close", (code) => {
		gone();
		end(code);
	});
	child.on("error", (e) => {
		gone();
		end(null, e.message);
	});
	const stdout = child.stdout;
	// Its head and its tail: a late fatal: line after pages of warnings
	// is still there.
	const stderr = new BoundedText();
	child.stderr.on("data", (c: Buffer) => stderr.push(c));
	const exited = new Promise<number | string>((resolve) => {
		child.once("close", (code) => resolve(code ?? -1));
		child.once("error", (e) => resolve(e.message));
	});
	const failure = (code: number | string): GitError => {
		const text = stderr.text().trim();
		return new GitError(text || `git exited with code ${code}`);
	};
	let handedOver = false;
	let bytes = 0;
	// Counts as it passes: the only reader of stdout beside the pipe, so a
	// reader that stops reading stops git (backpressure), never drains it.
	const out = new Transform({
		transform(chunk: Buffer, _enc, done) {
			bytes += chunk.length;
			done(null, chunk);
		},
	});
	stdout.pipe(out, { end: false });
	/** Git has exited and its output is all here: end the stream, or fail it. */
	const finish = (code: number | string) => {
		if (out.destroyed) return;
		if (code !== 0) out.destroy(failure(code));
		else if (opts.expected !== undefined && bytes !== opts.expected) {
			out.destroy(
				new GitError(`git gave ${bytes} bytes, expected ${opts.expected}`),
			);
		} else out.end();
	};
	// A reader that goes (a client hanging up) stops git.
	out.once("close", () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
		// As runGitFull's stop: ours end of the pipe too, so a git the kill
		// didn't reach (a launcher's child on Windows) isn't left blocked
		// writing to a pipe nobody reads.
		stdout.destroy();
	});
	return new Promise((resolve, reject) => {
		const head: Buffer[] = [];
		let have = 0;
		const settle = () => {
			// Reading `out` is the reader's; the head is a copy of its start.
			handedOver = true;
			resolve({ stream: out, head: Buffer.concat(head) });
		};
		const onData = (c: Buffer) => {
			head.push(c);
			have += c.length;
			if (have >= prefix) {
				stdout.off("data", onData);
				settle();
			}
		};
		stdout.on("data", onData);
		stdout.once("end", () => {
			stdout.off("data", onData);
			void exited.then((code) => {
				if (!handedOver) {
					// Failed before the caller had the stream: it rejects, the
					// stream goes quietly (nobody listens for its error).
					if (code !== 0) {
						out.destroy();
						reject(failure(code));
						return;
					}
					// Clean exit, but not the length the caller was promised: a
					// failure, before the caller has a stream to see it on.
					if (opts.expected !== undefined && bytes !== opts.expected) {
						out.destroy();
						reject(
							new GitError(
								`git gave ${bytes} bytes, expected ${opts.expected}`,
							),
						);
						return;
					}
					settle();
				}
				finish(code);
			});
		});
		child.once("error", (e) => {
			out.destroy();
			reject(new GitError(e.message));
		});
	});
}
