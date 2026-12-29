import type { ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { basename, dirname } from "node:path";
import { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type {
	ActiveSession,
	ClientConnection,
	ContentBlock,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
	AGENT_ENV_MASK,
	type AgentCheck,
	type AgentConfig,
	type AgentIdentity,
	type AgentStop,
} from "../../shared/agent.js";
import { inheritedEnv, killDetachedGits, takeDetachedTrees } from "../git.js";
import { lazyLoad } from "../lazyLoad.js";
import { bridgeCommand } from "../mcp/bridge.js";
import { BUILD } from "../version.js";
import {
	killTreesOnExit,
	killTreesSync,
	killWindowsTree,
	type SpawnWindow,
	type TreeRoot,
	type TreeToKill,
	TreeWatch,
} from "../winTree.js";
import { sanitizeText } from "./prompt.js";

type Sdk = typeof import("@agentclientprotocol/sdk");
/**
 * The ACP SDK, loaded on first use (an agent started or checked): it costs
 * ~140 ms of CPU, which every crb serve start would pay (CAR-105).
 */
const loadSdk = lazyLoad(
	(): Promise<Sdk> => import("@agentclientprotocol/sdk"),
);

/** cross-spawn (and which, isexe…), on an agent's first start too (CAR-433). */
const loadSpawn = lazyLoad(() => import("cross-spawn").then((m) => m.default));

/** How long spawn + initialize + session/new may take. */
const AGENT_START_MS = 60_000;
/** How long close() waits after SIGTERM before SIGKILL. */
const KILL_AFTER_MS = 5_000;
/** How long close() waits for session/close before signalling. */
const SESSION_CLOSE_MS = 1_000;
/** The stderr tail an error carries (characters, before stderrForPage). */
const STDERR_TAIL = 8192;
/** The most lines of it the page shows (stderrForPage). */
const STDERR_LINES = 40;
/** Shorter env values aren't redacted: they'd mangle ordinary output. */
const MIN_REDACTED = 8;
/** A secret's fragment cut at the tail's edge is dropped from this length on. */
const MIN_FRAGMENT = 4;
/** An absolute path (`/…`, `C:\…`): not a secret, and what a failed Check most likely needs shown. */
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/])/;

/** The env values redactSecrets masks: 8 or more characters, not a path. */
const redacted = (secrets: readonly string[]): string[] =>
	[...new Set(secrets)]
		.filter((v) => v.length >= MIN_REDACTED && !ABSOLUTE_PATH.test(v))
		.sort((a, b) => b.length - a.length);

/**
 * `text` with each of the config's env values (CAR-59: tokens) of
 * MIN_REDACTED or more characters, absolute paths aside, replaced by
 * AGENT_ENV_MASK; then at most the last `max` characters. A value's
 * fragment at the end is dropped (a tail read mid-write), and one at the
 * start only when the start was cut (`cut`: the text is a tail of more, or
 * `max` cut it). Values that overlap in the text are masked one after
 * another, so the second may stay partly visible (unlikely with real env
 * values). For the agent's stderr tail and error text, which reach the
 * page (Check, the status) and a stopped thread's ref.
 */
export function redactSecrets(
	text: string,
	secrets: readonly string[],
	opts: { max?: number; cut?: boolean } = {},
): string {
	const values = redacted(secrets);
	let out = text;
	for (const v of values) out = out.split(v).join(AGENT_ENV_MASK);
	let cut = opts.cut === true;
	// Cut to `max` before the edges are looked at: the cut is an edge too.
	if (opts.max !== undefined && out.length > opts.max) {
		out = out.slice(-opts.max);
		cut = true;
	}
	for (const v of values) {
		for (let k = v.length - 1; cut && k >= MIN_FRAGMENT; k--) {
			if (out.startsWith(v.slice(-k))) {
				out = out.slice(k);
				break;
			}
		}
		for (let k = v.length - 1; k >= MIN_FRAGMENT; k--) {
			if (out.endsWith(v.slice(0, k))) {
				out = out.slice(0, -k);
				break;
			}
		}
	}
	return out;
}

/**
 * The last STDERR_TAIL characters an agent wrote to stderr, redacted
 * (redactSecrets). Chunks are decoded as one stream: a character split
 * between two chunks (a non-ASCII value) stays whole.
 */
export class StderrTail {
	#tail = "";
	#cut = false;
	readonly #decoder = new StringDecoder("utf8");
	readonly #keep: number;

	constructor(
		private readonly secrets: readonly string[],
		private readonly max = STDERR_TAIL,
	) {
		// Long enough that a value cut at the raw tail's start is cut whole
		// once redacted (or dropped as a fragment).
		this.#keep = max + Math.max(0, ...secrets.map((v) => v.length));
	}

	push(chunk: Buffer): void {
		const joined = this.#tail + this.#decoder.write(chunk);
		if (joined.length > this.#keep) this.#cut = true;
		this.#tail = joined.slice(-this.#keep);
	}

	text(): string {
		return redactSecrets(this.#tail, this.secrets, {
			max: this.max,
			cut: this.#cut,
		});
	}
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: escapes are what it strips
const ANSI_STRING = /\u001b[P^_X][^\n]*?(?:\u001b\\|\u0007|(?=\n)|$)/g;
// An unterminated one (cut by a crash) ends at its line.
// biome-ignore lint/suspicious/noControlCharactersInRegex: escapes are what it strips
const ANSI_OSC = /\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?/g;
const C1_CSI = /\u009b[0-?]*[ -/]*[@-~]/g;
const C1 = /[\u0080-\u009f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: escapes are what it strips
const ANSI_OTHER = /\u001b(?:[()*+][0-9A-Za-z]|[@-Z\\^_])/g;

/**
 * Default-ignorable characters the page draws as nothing (CAR-346):
 * soft hyphen, combining grapheme joiner, Arabic letter mark, Hangul
 * fillers, Khmer inherent vowels, Mongolian variation selectors and vowel
 * separator, variation selectors (and their supplement). sanitizeText
 * takes the others (zero-width, bidi, tags); prompts keep these.
 */
const IGNORABLE =
	/\u00ad|\u034f|\u061c|\u115f|\u1160|\u17b4|\u17b5|[\u180b-\u180f]|\u3164|[\ufe00-\ufe0f]|\uffa0|[\u{e0100}-\u{e01ef}]/gu;

/**
 * An agent's text as plain text (CAR-143, CAR-346): escape sequences
 * (DCS/APC/PM/SOS and OSC with their payloads, CSI, 8-bit C1), controls
 * and invisible characters gone (sanitizeText and IGNORABLE: no HTML
 * rules, it is never HTML). A \r stays: its reader decides what it means.
 */
function cleanAgentText(text: string): string {
	return sanitizeText(
		text
			.replace(ANSI_STRING, "")
			.replace(ANSI_OSC, "")
			.replace(ANSI_OTHER, "")
			.replace(C1_CSI, "")
			.replace(C1, "")
			.replace(IGNORABLE, ""),
	);
}

/**
 * An agent's error reply as the page shows it (CAR-346): cleaned
 * (cleanAgentText), each \r a space, then `secrets` masked
 * (redactSecrets), so one split by an escape or an invisible character
 * is masked whole. What a failed turn stores and the MCP and status
 * show; no agent prompt carries it.
 */
function maskAgentText(text: string, secrets: readonly string[] = []): string {
	return redactSecrets(cleanAgentText(text).replace(/\r/g, " "), secrets);
}

/**
 * An agent's stderr as the page shows it (CAR-143): cleaned
 * (cleanAgentText); a lone \r rewrites its line (the last segment stays);
 * `secrets` masked after that, so one split by an escape is masked whole;
 * at most the last STDERR_LINES lines, trimmed. No agent prompt carries it.
 */
export function stderrForPage(
	text: string,
	secrets: readonly string[] = [],
): string {
	const clean = cleanAgentText(text)
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.split("\r").findLast((s) => s !== "") ?? "")
		.join("\n");
	return redactSecrets(clean, secrets)
		.trim()
		.split("\n")
		.slice(-STDERR_LINES)
		.join("\n");
}

/** A failed turn's reason, as stored on its reply and shown in the status. */
const MAX_TURN_ERROR = 300;

const WINDOWS = process.platform === "win32";

/**
 * Words that mark a secret anywhere in a name, even run together
 * (GITHUBTOKEN, clientSecret, OPENAI_APIKEY).
 */
const SECRET_WORDS =
	/TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|APIKEY|PRIVATEKEY|ACCESSKEY/i;

/**
 * Parts of a name (split on `_`, other separators and camelCase) that mark
 * a secret only as a whole part: API_KEY_ID and GH_PAT, but not KEYBOARD,
 * MONKEY, PATH or XAUTHORITY.
 */
const SECRET_PARTS = new Set([
	"KEY",
	"KEYS",
	"PAT",
	"PASS",
	"PWD",
	"AUTH",
	"CREDS",
	"COOKIE",
	"COOKIES",
	"DSN",
	"JWT",
	"BEARER",
]);

/** Parts that, together, name a connection string (DATABASE_URL). */
const CONNECTION_PARTS = [
	["DATABASE", "URL"],
	["DB", "URL"],
	["CONNECTION", "STRING"],
];

/** Live password-manager sessions (Bitwarden, 1Password's OP_SESSION_<account>). */
const SESSION_NAME = /^(?:BW_SESSION|OP_SESSION_.*)$/i;

/**
 * Names the agent needs as they are, whatever the rules above say.
 * SSH_AUTH_SOCK is a socket path: the checkout may fetch over SSH.
 */
const ALWAYS_KEPT = new Set(["HOME", "PATH", "PWD", "OLDPWD", "SSH_AUTH_SOCK"]);

/** A URL with a password in it: scheme://user:pass@host… */
const URL_WITH_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/i;

/**
 * Whether a name of the server's environment is a secret never passed to
 * the agent (GH_TOKEN, AWS_SECRET_ACCESS_KEY, ANTHROPIC_API_KEY, GH_PAT,
 * NPM_CONFIG__AUTH, DATABASE_URL, …). The agent's harness uses its own
 * login, which lives under HOME.
 */
function isSecretEnvName(name: string): boolean {
	if (ALWAYS_KEPT.has(name.toUpperCase())) return false;
	if (SECRET_WORDS.test(name) || SESSION_NAME.test(name)) return true;
	const parts = name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toUpperCase()
		.split(/[^A-Z0-9]+/)
		.filter(Boolean);
	if (parts.some((p) => SECRET_PARTS.has(p))) return true;
	return CONNECTION_PARTS.some((words) =>
		words.every((w) => parts.includes(w)),
	);
}

/**
 * The agent's environment: the server's (without the GIT_* variables that
 * redirect git, inheritedEnv) minus secrets (by name, or a value that is a
 * URL with a password), HOME and PATH as they are, and the config's `env`
 * on top, passed as written.
 */
export function agentEnv(
	extra: Record<string, string>,
): Record<string, string> {
	// Windows names are case-insensitive: the config's PATH replaces Path,
	// never sits beside it for the child to pick one of.
	const fold = (key: string) => (WINDOWS ? key.toUpperCase() : key);
	const replaced = new Set(Object.keys(extra).map(fold));
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(inheritedEnv())) {
		if (value === undefined || replaced.has(fold(key))) continue;
		if (isSecretEnvName(key) || URL_WITH_PASSWORD.test(value)) continue;
		env[key] = value;
	}
	return { ...env, ...extra };
}

export class AgentStartError extends Error {
	constructor(
		message: string,
		readonly reason: "not-found" | "exited" | "protocol" | "timeout",
		readonly stderr: string,
	) {
		super(message);
	}
}

export interface AcpSpawn {
	command: string;
	args: string[];
	env: Record<string, string>;
	/**
	 * The config's own env values: redacted from the stderr tail every
	 * error, Check and status carry (redactSecrets). The log file keeps them.
	 */
	secrets?: readonly string[];
	cwd: string;
	stderrFile: string;
	onUpdate(update: SessionUpdate): void;
	/**
	 * Every available_commands_update's list, as the agent sent it (not
	 * cleaned), whenever it comes: before the first turn, during one or
	 * between turns (CAR-251). Never also given to onUpdate.
	 */
	onCommands?(commands: unknown): void;
	onPermission(req: RequestPermissionRequest): RequestPermissionResponse;
	onExit(code: number | null, signal: string | null): void;
	/**
	 * Each stop's Windows sweep of the agent's tree (CAR-359), as it starts:
	 * it settles once what the tree was starting as it went is gone (at most
	 * winTree's 2 s settle plus its 20 s cut; never rejects). An exit crb
	 * didn't ask for (a crash) gets one too, as it exits, before onExit:
	 * what the tree left running (CAR-411). A stop doesn't wait for it;
	 * whoever hands back files or a claim an orphan could hold does.
	 * Elsewhere: already settled.
	 */
	onSweep?(swept: Promise<void>): void;
	/** Stops a start under way (the session closing): killed, AgentStartError "exited". */
	signal?: AbortSignal;
	/**
	 * crb's own `/mcp`, given to the agent at session/new as the server
	 * `crb`: over HTTP when the agent says it can, else the stdio bridge
	 * (`crb mcp-bridge`). `url` has no query: the key goes as `?key=` (HTTP)
	 * or in the bridge's environment, as do the headers. Null: no servers.
	 */
	mcp?: McpTarget | null;
	/** The bridge's command (tests); default bridgeCommand(). */
	bridge?: { command: string; args: string[] };
}

/** Where a spawned agent reaches crb's `/mcp`. */
interface McpTarget {
	url: string;
	key: string | null;
	headers: { name: string; value: string }[];
}

/** session/new's `crb` server for `mcp`: HTTP when `http`, else the stdio bridge. */
function crbMcpServer(
	mcp: McpTarget,
	http: boolean,
	bridge: { command: string; args: string[] } = bridgeCommand(),
) {
	if (http) {
		const url = new URL(mcp.url);
		if (mcp.key) url.searchParams.set("key", mcp.key);
		return {
			type: "http" as const,
			name: "crb",
			url: url.href,
			headers: mcp.headers.map((h) => ({ ...h })),
		};
	}
	return {
		name: "crb",
		command: bridge.command,
		args: [...bridge.args, "--url", mcp.url],
		env: [
			...(mcp.key ? [{ name: "CRB_MCP_KEY", value: mcp.key }] : []),
			{ name: "CRB_MCP_HEADERS", value: JSON.stringify(mcp.headers) },
		],
	};
}

/** Live agents' process groups: killed when crb exits. */
const live = new Set<ChildProcess>();
/** When each agent started: its Windows tree's spawn window (winTree.ts). */
const startedAt = new WeakMap<ChildProcess, SpawnWindow>();
/** Each agent's TreeWatch (Windows): its members, swept on crb's exit too. */
const watches = new WeakMap<ChildProcess, TreeWatch>();
let killOnExit = false;
/** `at`: taken before the spawn; called once spawn() returned. */
function track(child: ChildProcess, at: number): void {
	startedAt.set(child, { since: at, bornBy: Date.now() });
	live.add(child);
	child.on("close", () => live.delete(child));
	if (!killOnExit) {
		killOnExit = true;
		// crb is on its way out. Windows: one blocking look with the timed
		// gits' trees, then every agent by its handle (killTreesSync).
		if (WINDOWS) killTreesOnExit(liveTrees);
		else process.on("exit", () => killAgents());
	}
}

/** Every live agent's tree (Windows), with its members as known. */
const liveTrees = (): TreeToKill[] =>
	[...live].map((c) => {
		const roots = watches.get(c)?.roots();
		return {
			child: c,
			spawned: startedAt.get(c) ?? Date.now(),
			...(roots ? { roots } : {}),
		};
	});

/**
 * Kills every live agent now, with its own processes (its group; on
 * Windows its tree, by one blocking look: killTreesSync), as crb's exit
 * does, and forgets them: the exit looks for them no more. `also`:
 * other trees (Windows) taken by the same look.
 */
export function killAgents(also: TreeToKill[] = []): void {
	const agents = [...live];
	if (WINDOWS) {
		const trees = [...liveTrees(), ...also];
		if (trees.length > 0) killTreesSync(trees);
	} else for (const c of agents) void signalGroup(c, "SIGKILL");
	for (const c of agents) live.delete(c);
}

/** Agents still live and not yet killed (tests). */
export const liveAgents = (): number => live.size;

/**
 * crb's shutdown, once it stops waiting for the reviews' close (CAR-601):
 * every live agent and timed git killed, with their own processes. On
 * Windows one blocking look for all of them (at most winTree's
 * EXIT_LOOK_MS; no step's cap can cut a synchronous look), and the exit
 * looks for none of them again.
 */
export function killHelpers(): void {
	if (WINDOWS) killAgents(takeDetachedTrees());
	else {
		killAgents();
		killDetachedGits();
	}
}

/**
 * Signals the child's process group (its own tools too), else the child.
 * On Windows (no process groups or signals) the whole tree goes, else
 * killing a .cmd shim's cmd.exe would orphan the agent under it: found by
 * a look, checked by start times, then what it was starting as it went
 * (winTree.ts, CAR-359, CAR-499). The promise settles once that is done
 * (at once elsewhere).
 */
function signalGroup(
	child: ChildProcess,
	signal: NodeJS.Signals,
	/** Windows: its tree's members as known (TreeWatch.roots), swept too. */
	roots: TreeRoot[] = [],
): Promise<void> {
	if (WINDOWS) {
		const { killed, swept } = killWindowsTree(
			child,
			startedAt.get(child) ?? Date.now(),
			roots.length > 0 ? { roots } : {},
		);
		if (!killed) child.kill(signal);
		return swept;
	}
	try {
		if (child.pid === undefined) throw new Error("not started");
		process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
	return Promise.resolve();
}

const STOPS: readonly string[] = [
	"end_turn",
	"max_tokens",
	"max_turn_requests",
	"refusal",
	"cancelled",
] satisfies AgentStop[];

/**
 * A command the spawn takes as given (no shell, but on Windows cross-spawn
 * runs a .cmd/.bat shim through cmd.exe with its args escaped): a non-empty
 * string without NUL.
 */
function checkCommand(command: string, args: string[]): void {
	if (!command || command.includes("\0") || args.some((a) => a.includes("\0")))
		throw new AgentStartError(
			"The agent command is empty or invalid",
			"not-found",
			"",
		);
}

interface Started {
	methods: Sdk["methods"];
	child: ChildProcess;
	conn: ClientConnection;
	info: AgentIdentity;
	/** initialize said it can reach MCP servers over HTTP. */
	mcpHttp: boolean;
	exited: Promise<{ code: number | null; signal: string | null }>;
	stderr: () => string;
	/** The agent's own text cleaned, then its secrets masked (maskAgentText). */
	redact: (text: string) => string;
	/** Signals its group; the Windows sweep goes to `onSweep`. */
	kill: (signal: NodeJS.Signals) => void;
	/** Windows: its tree's members, for the sweep after a crash (CAR-411). */
	watch: TreeWatch | null;
}

/**
 * Spawns `opts.command` in its own process group and runs `initialize`; an
 * AgentStartError when it isn't found, exits, answers wrongly or takes
 * longer than `timeoutMs` (then it is killed).
 */
async function start(
	opts: Omit<AcpSpawn, "stderrFile" | "onExit"> & { stderrFile?: string },
	timeoutMs: number,
	then: (s: Started) => Promise<void>,
	/** Windows: snapshot the tree before it's handed out (TreeWatch.learn). */
	learn = false,
): Promise<Started> {
	checkCommand(opts.command, opts.args);
	const [{ client, methods, ndJsonStream }, spawn] = await Promise.all([
		loadSdk(),
		loadSpawn(),
	]);
	// Stopped (the session closing, crb exiting) while the SDK loaded: no
	// process to start, and none to kill.
	if (opts.signal?.aborted)
		throw new AgentStartError("Stopped while starting", "exited", "");
	let file: WriteStream | null = null;
	if (opts.stderrFile) {
		mkdirSync(dirname(opts.stderrFile), { recursive: true });
		const stream = createWriteStream(opts.stderrFile, { flags: "a" });
		// A log that can't be written is dropped, never the server.
		stream.on("error", () => {
			if (file === stream) file = null;
		});
		file = stream;
	}
	const secrets = opts.secrets ?? [];
	const tail = new StderrTail(secrets);
	// Cleaned, then masked again (stderrForPage): what every error carries.
	const stderr = () => stderrForPage(tail.text(), secrets);
	// The agent's error replies: cleaned before they're masked, as stderr is.
	const redact = (text: string) => maskAgentText(text, secrets);
	// Before the spawn: the lower bound of its tree's start (winTree.ts).
	const spawnedAt = Date.now();
	const child = spawn(opts.command, opts.args, {
		cwd: opts.cwd,
		env: opts.env,
		stdio: ["pipe", "pipe", "pipe"],
		// On Windows `detached` means a console window of its own, not a group.
		detached: !WINDOWS,
		windowsHide: true,
	});
	track(child, spawnedAt);
	// Windows: an exit crb didn't ask for (a crash) leaves the tools the
	// agent started running; they are swept as a kill's are (CAR-411).
	const watch =
		WINDOWS && child.pid !== undefined
			? new TreeWatch(child.pid, spawnedAt)
			: null;
	if (watch) watches.set(child, watch);
	child.once("exit", () => {
		const swept = watch?.exited();
		if (swept !== null && swept !== undefined) opts.onSweep?.(swept);
	});
	const kill = (signal: NodeJS.Signals) => {
		watch?.signalled();
		// Killed whether or not anyone takes the sweep.
		const swept = signalGroup(child, signal, watch?.roots());
		opts.onSweep?.(swept);
	};
	child.stderr?.on("data", (chunk: Buffer) => {
		file?.write(chunk);
		tail.push(chunk);
	});
	child.stdin?.on("error", () => {});
	const exited = new Promise<{ code: number | null; signal: string | null }>(
		(resolve) => {
			child.on("close", (code, signal) => {
				file?.end();
				resolve({ code, signal });
			});
		},
	);
	const failed = new Promise<never>((_, reject) => {
		child.on("error", (error: NodeJS.ErrnoException) => {
			file?.end();
			reject(
				error.code === "ENOENT"
					? new AgentStartError(
							`${opts.command} was not found on PATH`,
							"not-found",
							"",
						)
					: new AgentStartError(error.message, "exited", stderr()),
			);
		});
		void exited.then(({ code, signal }) =>
			reject(
				new AgentStartError(
					`${opts.command} exited ${signal ? `on ${signal}` : `with code ${code}`} while starting`,
					"exited",
					stderr(),
				),
			),
		);
	});
	failed.catch(() => {});
	let timer: NodeJS.Timeout | undefined;
	const stopped = new Promise<never>((_, reject) => {
		const stop = () =>
			reject(new AgentStartError("Stopped while starting", "exited", stderr()));
		if (opts.signal?.aborted) stop();
		else opts.signal?.addEventListener("abort", stop, { once: true });
	});
	stopped.catch(() => {});
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() =>
				reject(
					new AgentStartError(
						`${opts.command} did not start within ${Math.round(timeoutMs / 1000)} s`,
						"timeout",
						stderr(),
					),
				),
			timeoutMs,
		);
	});
	timeout.catch(() => {});
	const app = client({ name: "carbonless" })
		.onRequest(methods.client.session.requestPermission, (cx) =>
			opts.onPermission(cx.params),
		)
		// The SDK's session router queues every update for the session's
		// nextUpdate (read only during a turn) and lets it on to here: the
		// agent's commands are read at once, between turns too.
		.onNotification(methods.client.session.update, (cx) => {
			const u = cx.params.update;
			if (u.sessionUpdate !== "available_commands_update") return;
			try {
				opts.onCommands?.(u.availableCommands);
			} catch {
				// The listener's trouble is not the connection's.
			}
		});
	const stdin = child.stdin;
	const stdout = child.stdout;
	if (!stdin || !stdout) throw new Error("agent stdio missing");
	const conn = app.connect(
		ndJsonStream(
			Writable.toWeb(stdin) as WritableStream<Uint8Array>,
			Readable.toWeb(stdout) as ReadableStream<Uint8Array>,
		),
	);
	try {
		const handshake = (async () => {
			const init = await conn.agent
				.request(methods.agent.initialize, {
					protocolVersion: 1,
					clientInfo: { name: "carbonless", version: BUILD.version },
					clientCapabilities: {
						fs: { readTextFile: false, writeTextFile: false },
						terminal: false,
					},
				})
				.catch((error: unknown) => afterBreak(conn, error, stderr, redact));
			// A nameless agent goes by its command's name (a stored reply
			// must name its agent).
			const named = init.agentInfo?.name;
			const info: AgentIdentity = {
				name:
					typeof named === "string" && named.trim()
						? named
						: basename(opts.command) || opts.command,
				version: String(init.agentInfo?.version ?? ""),
			};
			const started: Started = {
				methods,
				child,
				conn,
				info,
				mcpHttp: init.agentCapabilities?.mcpCapabilities?.http === true,
				exited,
				stderr,
				redact,
				kill,
				watch,
			};
			// Windows: it answered, so its layers (a .cmd shim, npx) are up.
			// Their snapshot, for the sweep after an exit crb didn't ask for
			// (CAR-411), is taken beside `then` and done before any turn;
			// every turn takes another (prompt).
			const learned = learn ? watch?.learn() : undefined;
			await then(started);
			await learned;
			return started;
		})();
		return await Promise.race([handshake, failed, timeout, stopped]);
	} catch (error) {
		conn.close();
		kill("SIGKILL");
		// Gone (reaped) before the caller goes on.
		await Promise.race([exited, wait(KILL_AFTER_MS)]);
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * A failed request: a protocol error, unless the connection broke (the
 * process exiting): then never settles, so the exit (or the timeout) says
 * what happened, with the stderr it left.
 */
function afterBreak(
	conn: ClientConnection,
	error: unknown,
	stderr: () => string,
	redact: (text: string) => string,
): Promise<never> {
	if (conn.signal.aborted) return new Promise<never>(() => {});
	return Promise.reject(protocolError(error, stderr, redact));
}

function protocolError(
	error: unknown,
	stderr: () => string,
	redact: (text: string) => string,
): AgentStartError {
	const message = error instanceof Error ? error.message : String(error);
	return new AgentStartError(
		`The agent answered with an error: ${redact(message)}`,
		"protocol",
		stderr(),
	);
}

/**
 * The reviewer's agent over ACP (stdio JSON-RPC): one process, one session.
 * See docs/superpowers/specs/2026-11-04-review-buddy-design.md ("The runner").
 */
export class AcpAgent {
	#closing: Promise<void> | null = null;

	private constructor(
		private readonly started: Started,
		private readonly session: ActiveSession,
		private readonly onUpdate: (update: SessionUpdate) => void,
	) {}

	/**
	 * Spawns the agent (PATH lookup), `initialize` and `session/new` with
	 * `cwd`; AgentStartError on failure ("not-found", "exited" with the
	 * stderr tail, "protocol", "timeout" after AGENT_START_MS).
	 */
	static async spawn(
		opts: AcpSpawn,
		timeoutMs = AGENT_START_MS,
	): Promise<AcpAgent> {
		let session: ActiveSession | null = null;
		const started = await start(
			opts,
			timeoutMs,
			async (s) => {
				const mcpServers = opts.mcp
					? [crbMcpServer(opts.mcp, s.mcpHttp, opts.bridge)]
					: [];
				session = await s.conn.agent
					.buildSession({ cwd: opts.cwd, mcpServers })
					.start()
					.catch((error: unknown) =>
						afterBreak(s.conn, error, s.stderr, s.redact),
					);
			},
			true,
		);
		if (!session) throw new Error("no session");
		const agent = new AcpAgent(started, session, opts.onUpdate);
		void started.exited.then(({ code, signal }) => {
			started.conn.close(new Error("The agent exited"));
			opts.onExit(code, signal);
		});
		return agent;
	}

	/** From initialize's agentInfo, else the command's name. */
	get info(): AgentIdentity {
		return this.started.info;
	}

	/** Whether its process runs and the connection holds. */
	get alive(): boolean {
		const { child, conn } = this.started;
		return (
			!conn.signal.aborted &&
			child.exitCode === null &&
			child.signalCode === null
		);
	}

	/** Whether its process exits within `ms` (it may have already). */
	exitsWithin(ms: number): Promise<boolean> {
		return Promise.race([
			this.started.exited.then(() => true),
			wait(ms).then(() => false),
		]);
	}

	/** Windows: the pids its crash sweep knows as members, once the look under way is done (tests). */
	async treeMembers(): Promise<number[]> {
		const members = (await this.started.watch?.members()) ?? [];
		return members.filter((m) => m.gone === undefined).map((m) => m.pid);
	}

	/** The last lines the agent wrote to stderr, as the page shows them (stderrForPage). */
	stderrTail(): string {
		return this.started.stderr();
	}

	/**
	 * One turn: the agent_message_chunk text until the stop; every update
	 * goes to onUpdate. A broken connection or an exit mid-turn resolves
	 * with stop "error" and the text so far: it never rejects. A turn the
	 * agent fails (rate limit, overload, expired login) also carries its
	 * reason (`error`, one line, at most MAX_TURN_ERROR characters).
	 */
	async prompt(
		blocks: ContentBlock[],
	): Promise<{ text: string; stop: AgentStop; error?: string }> {
		let text = "";
		// Windows: what session/new and earlier turns left running is in
		// the crash sweep's members (CAR-411). The turn doesn't wait for it.
		void this.started.watch?.learn();
		try {
			void this.session.prompt(blocks).catch(() => {});
			for (;;) {
				const m = await this.session.nextUpdate();
				if (m.kind === "stop") {
					const stop = STOPS.includes(m.stopReason)
						? (m.stopReason as AgentStop)
						: "error";
					return { text, stop };
				}
				const u = m.update;
				// Read as it arrived (start's onNotification): not twice.
				if (u.sessionUpdate === "available_commands_update") continue;
				if (
					u.sessionUpdate === "agent_message_chunk" &&
					u.content.type === "text"
				) {
					text += u.content.text;
				}
				try {
					this.onUpdate(u);
				} catch {
					// The listener's trouble is not the turn's.
				}
			}
		} catch (error) {
			// The connection broke (an exit): the exit says why.
			if (this.started.conn.signal.aborted) return { text, stop: "error" };
			const reason = turnError(error, this.started.redact);
			return reason
				? { text, stop: "error", error: reason }
				: { text, stop: "error" };
		}
	}

	/** Asks the agent to stop the current turn (session/cancel). */
	async cancel(): Promise<void> {
		const { conn, methods } = this.started;
		await conn.agent
			.notify(methods.agent.session.cancel, {
				sessionId: this.session.sessionId,
			})
			.catch(() => {});
	}

	/** session/close (errors ignored), then SIGTERM, then SIGKILL after 5 s. */
	close(): Promise<void> {
		this.#closing ??= (async () => {
			const { child, conn, exited, methods, kill } = this.started;
			const gone = exited.then(() => true);
			if (child.exitCode === null && child.signalCode === null) {
				await Promise.race([
					conn.agent
						.request(methods.agent.session.close, {
							sessionId: this.session.sessionId,
						})
						.catch(() => {}),
					gone,
					wait(SESSION_CLOSE_MS),
				]);
			}
			this.session.dispose();
			conn.close();
			kill("SIGTERM");
			if (!(await Promise.race([gone, wait(KILL_AFTER_MS).then(() => false)])))
				kill("SIGKILL");
			await exited;
		})();
		return this.#closing;
	}
}

/**
 * A JSON-RPC error's message (with its `data.details` or `data.message`)
 * on one line: cleaned and its secrets masked (`redact`, maskAgentText),
 * control characters out, whitespace collapsed, cut at MAX_TURN_ERROR. The
 * agent's text, never trusted: shown as plain text.
 */
export function turnError(
	error: unknown,
	redact: (text: string) => string = (t) => maskAgentText(t),
): string | undefined {
	if (!(error instanceof Error)) return undefined;
	const data = (error as { data?: unknown }).data;
	const extra =
		data && typeof data === "object"
			? [
					(data as Record<string, unknown>).details,
					(data as Record<string, unknown>).message,
				].find((v): v is string => typeof v === "string" && v.trim() !== "")
			: typeof data === "string"
				? data
				: undefined;
	// Redacted before the cut: a cut value would no longer match.
	const raw = redact([error.message, extra].filter(Boolean).join(": "));
	const line = raw
		.replace(/\p{Cc}+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!line) return undefined;
	return line.length > MAX_TURN_ERROR
		? `${line.slice(0, MAX_TURN_ERROR - 1)}…`
		: line;
}

const wait = (ms: number) =>
	new Promise<void>((r) => {
		const t = setTimeout(r, ms);
		t.unref();
	});

/**
 * Runs `cfg`'s command once through `initialize` (the setup modal's Check),
 * then stops it.
 */
export async function checkAgent(
	cfg: AgentConfig,
	cwd: string,
	timeoutMs = AGENT_START_MS,
	/** The stop's Windows sweep (AcpSpawn.onSweep); none waits for it by default. */
	onSweep?: (swept: Promise<void>) => void,
): Promise<AgentCheck> {
	try {
		mkdirSync(cwd, { recursive: true });
		const s = await start(
			{
				command: cfg.command,
				args: cfg.args,
				env: agentEnv(cfg.env),
				secrets: Object.values(cfg.env),
				cwd,
				onUpdate: () => {},
				onPermission: () => ({ outcome: { outcome: "cancelled" } }),
				...(onSweep ? { onSweep } : {}),
			},
			timeoutMs,
			async () => {},
		);
		s.conn.close();
		s.kill("SIGTERM");
		const gone = await Promise.race([
			s.exited.then(() => true),
			wait(KILL_AFTER_MS).then(() => false),
		]);
		if (!gone) s.kill("SIGKILL");
		return { ok: true, agent: s.info };
	} catch (error) {
		if (error instanceof AgentStartError) {
			return {
				ok: false,
				error: error.message,
				stderr: error.stderr,
			};
		}
		return { ok: false, error: (error as Error).message, stderr: "" };
	}
}
