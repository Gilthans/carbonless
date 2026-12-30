import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { ActivityKind, AgentStop } from "../../src/shared/agent.js";
import { writeFileAtomic } from "../fake-gh/atomic.mjs";

/** The fake agent's bin dir: put it first on PATH; the executable is `claude-agent-acp`. */
export const FAKE_ACP_BIN = resolve(import.meta.dirname, "bin");

/** What a held step waits for: `release()` takes it out of `hold`. */
export type AcpHoldOp = "prompt" | "initialize" | "shell";

/**
 * What the fake agent (agent.mjs) does, read from $CRB_FAKE_ACP when it
 * starts (holds are re-read while they wait).
 */
export interface AcpScenario {
	agent: { name: string; version: string };
	/** Print to stderr and exit 1 instead of answering initialize. */
	initializeError?: string;
	/** session/new fails with this JSON-RPC error message (code -32000): crb's protocol error. */
	sessionNewError?: string;
	/** Writes `NAME=<value>` of this env variable to stderr at start (a leaky agent, CAR-59). */
	stderrEnv?: string;
	/** Written to stderr as is at start (a crash's log, CAR-143). */
	stderr?: string;
	/** Starts a long-lived child process at start, logged as `child` with its `pid` (CAR-359). */
	child?: boolean;
	/** Starts a long-lived child process during session/new, logged as `layer` (CAR-411). */
	layerOnSessionNew?: boolean;
	/**
	 * Answers to prompts: the first whose `match` is a substring of the
	 * latest message's text, else the last; by default one "ok". `chunks`
	 * splits the text into that many agent_message_chunk updates.
	 */
	answers?: Array<{
		match?: string;
		text: string;
		stop?: AgentStop;
		/** With stop "error": the message the prompt fails with (a JSON-RPC internal error). */
		error?: string;
		chunks?: number;
		/** With `mcp`: crb tools called in order after `next` (and the `prompt` hold), before `reply`. */
		tools?: { name: string; args?: Record<string, unknown> }[];
		/** A command (argv) run in the agent's cwd before it answers. */
		run?: string[];
		/**
		 * With `mcp`: crb `open` calls made after `next` and before `reply`,
		 * in order. `ghThread` is an index into `review`'s GitHub threads
		 * (called once, when needed) in place of a `thread` id. The reply's
		 * text may cite each by `{{cite:N}}` (N: its index here); a refused
		 * open's cite is `{{cite:N}}` left as is.
		 */
		open?: AcpOpenStep[];
	}>;
	/** Permission requests made before answering, each also a tool_call update. */
	requests?: Array<{ kind: ActivityKind; title: string; rawInput?: unknown }>;
	/** Exit 70 right after the first chunk. */
	crashOnPrompt?: boolean;
	/**
	 * Starts a long-lived tool at each prompt, detached (it outlives the
	 * agent, also on Windows), logged as `tool` with its `pid` (CAR-411).
	 */
	toolOnPrompt?: boolean;
	/**
	 * At a prompt (after `hold: ["shell"]`, if held), starts a shell that
	 * dies with the agent and a detached tool under it, logged as `shell`
	 * and `tool`, then exits 70 (CAR-411's known gap).
	 */
	shellOnPrompt?: boolean;
	/** Close stdout right after the first chunk and live on until killed. */
	lingerOnPrompt?: boolean;
	/**
	 * Gates on the test's cue, never the clock: `prompt` holds a turn after
	 * its first chunk (a cancel ends the wait, stop `cancelled`);
	 * `initialize` holds the handshake (the status stays `starting`).
	 */
	hold?: AcpHoldOp[];
	/**
	 * An available_commands_update sent right after the session/new
	 * response, before any turn (CAR-251).
	 */
	commands?: AcpCommand[];
	/** An available_commands_update sent between turns, after turn `afterPrompt` (1-based) ends. */
	commandsLater?: { afterPrompt: number; commands: AcpCommand[] };
	/** Advertise `mcpCapabilities.http` at initialize (default true): else crb gives a stdio server. */
	mcpHttp?: boolean;
	/**
	 * With a `crb` MCP server in session/new, every turn works through it
	 * as a joined session does: `attach` with the kickoff's request (a JSON
	 * line `{"review":…,"request":…}` in the prompt; `attach: false` never
	 * does), the `tools` named (e.g. `threads`, `progress`), then `next` → `reply`
	 * (the text from `answers`, matched against the question's latest
	 * message) until none waits. `replies: "none"` takes a question and
	 * ends the turn without replying. `strayReply` first replies to that
	 * thread id (one it wasn't handed). `detach` calls detach at the end.
	 * `requests` are made per question; `hold: ["prompt"]` holds after
	 * `next` handed one out; `crashOnPrompt` exits (and `lingerOnPrompt`
	 * closes its stdout) right after the first `next` hands one out. Every call is logged as `mcp/<tool>` (token redacted).
	 */
	mcp?: {
		attach?: boolean;
		replies?: "answer" | "none";
		/** A tool by name (called with the token alone), or with its arguments. */
		tools?: (string | { name: string; args?: Record<string, unknown> })[];
		detach?: boolean;
		strayReply?: string;
		/** false: attaches but never calls next (an agent that ignores crb). */
		next?: boolean;
		/** With a token: call crb's `skills` tool with this list right after attach (CAR-251). */
		skills?: unknown[];
		/** Report each crb tool call as a tool_call update first, as Claude Code does (`mcp__crb__<tool>`). */
		report?: boolean;
	};
}

/** One ACP available command, as an agent advertises it (any shape, for hostile lists). */
type AcpCommand =
	| { name: string; description: string; input?: { hint: string } }
	| Record<string, unknown>;

/** One `open` call of the fake agent (AcpScenario.answers[].open). */
interface AcpOpenStep {
	text: string;
	key?: string;
	code?: {
		path: string;
		side?: "LEFT" | "RIGHT";
		line?: number;
		startLine?: number;
		startCol?: number;
		endCol?: number;
	};
	thread?: string;
	ghThread?: number;
}

/** Writes `<dir>/fake-acp-scenario.json` atomically; its path goes in CRB_FAKE_ACP. */
export function writeAcpScenario(dir: string, s: AcpScenario): string {
	const path = join(dir, "fake-acp-scenario.json");
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
	return path;
}

/** Lets held `op` calls (and later ones) through. */
export function releaseAcp(path: string, op: AcpHoldOp): void {
	const s = JSON.parse(readFileSync(path, "utf8")) as AcpScenario;
	s.hold = (s.hold ?? []).filter((h) => h !== op);
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
}

/**
 * Holds `op` calls again after a release(). The fake reads whether to wait
 * at all from the scenario it started with: only an agent that started
 * with `op` in `hold` waits for it again.
 */
export function holdAcp(path: string, op: AcpHoldOp): void {
	const s = JSON.parse(readFileSync(path, "utf8")) as AcpScenario;
	if (!s.hold?.includes(op)) s.hold = [...(s.hold ?? []), op];
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
}

/** One line of CRB_FAKE_ACP_LOG: a request the fake got, or a permission answer it was given. */
export interface AcpLogEntry {
	/** The fake process that logged it. */
	pid: number;
	/** `spawn` (its cwd, argv and env names), an ACP method, or `session/cancel`. */
	method: string;
	params: unknown;
	response?: unknown;
}

/**
 * The log at `path` (CRB_FAKE_ACP_LOG), oldest first; [] before anything was
 * logged. Only whole lines: a read while the fake's append is under way can
 * see part of its line (one write() isn't atomic to a reader; CAR-305), and
 * that entry isn't logged until its newline is.
 */
export function acpLog(path: string): AcpLogEntry[] {
	if (!existsSync(path)) return [];
	const text = readFileSync(path, "utf8");
	return text
		.slice(0, text.lastIndexOf("\n") + 1)
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as AcpLogEntry);
}

/**
 * Every process a fake agent logged to `paths`: each agent itself and the
 * ones it started (`child`, `layer`, `shell`, `tool`).
 */
export function acpPids(...paths: string[]): number[] {
	const pids = new Set<number>();
	for (const e of paths.flatMap(acpLog)) {
		pids.add(e.pid);
		const own = (e.params as { pid?: unknown } | null)?.pid;
		if (
			["child", "layer", "shell", "tool"].includes(e.method) &&
			typeof own === "number"
		)
			pids.add(own);
	}
	return [...pids];
}

/**
 * Puts the fake agent on PATH (first) with scenario `s` and writes a
 * config.json naming `claude-agent-acp` under $XDG_CONFIG_HOME, for unit
 * tests that open real sessions. Returns the scenario and log paths and a
 * restore() that puts the env back.
 */
export function useFakeAcp(
	dir: string,
	s: AcpScenario,
): { scenario: string; log: string; restore: () => void } {
	const scenario = writeAcpScenario(dir, s);
	const log = join(dir, "fake-acp.log");
	const saved = {
		PATH: process.env.PATH,
		CRB_FAKE_ACP: process.env.CRB_FAKE_ACP,
		CRB_FAKE_ACP_LOG: process.env.CRB_FAKE_ACP_LOG,
	};
	process.env.PATH = `${FAKE_ACP_BIN}${delimiter}${process.env.PATH}`;
	process.env.CRB_FAKE_ACP = scenario;
	process.env.CRB_FAKE_ACP_LOG = log;
	const configDir = join(process.env.XDG_CONFIG_HOME as string, "carbonless");
	mkdirSync(configDir, { recursive: true });
	const configFile = join(configDir, "config.json");
	writeFileAtomic(
		configFile,
		JSON.stringify({
			agent: { command: "claude-agent-acp", args: [], env: {}, leash: "open" },
		}),
	);
	return {
		scenario,
		log,
		restore: () => {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			rmSync(configFile, { force: true });
		},
	};
}
