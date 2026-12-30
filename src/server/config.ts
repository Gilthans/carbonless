import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentConfig } from "../shared/agent.js";
import {
	checkQuestions,
	QUESTION_LISTS,
	type QuestionList,
} from "../shared/quickQuestions.js";
import {
	checkPrompt,
	OVERVIEW_PROMPTS,
	type OverviewPrompt,
} from "../shared/triage.js";
import { writeFileAtomic } from "./atomicFile.js";
import { configDir } from "./paths.js";

/** A Home view: a name and the repos it lists. */
interface ViewConfig {
	name: string;
	/** "owner/repo", lowercased. */
	repos: string[];
}

/** The machine's config.json; see docs/superpowers/specs (Home, "Views and repos"). */
export interface CrbConfig {
	/**
	 * `publicUrl`: the origin people open crb at when a proxy (e.g. `tailscale
	 * serve` for HTTPS) sits in front of it; links use it, and the key is
	 * required even on a loopback bind.
	 */
	serve: { host: string; port: number; publicUrl?: string };
	views: ViewConfig[];
	refresh: { minutes: number };
	/** The reviewer's own ACP agent (review buddy); null: off. */
	agent: AgentConfig | null;
	/**
	 * `check: false`: never ask npm for a newer crb (no update toast).
	 * `channel`: the npm dist-tag to follow, over the one crb remembers
	 * (src/server/update/updater.ts); unset: remembered, else by version.
	 * `autoInstall`: install a newer version by itself once idle (CAR-423);
	 * unset: off.
	 */
	updates: { check: boolean; channel?: "rc" | "latest"; autoInstall?: boolean };
	/**
	 * The telemetry mailbox (docs/telemetry-mailbox.md): a git remote the
	 * reviewer owns that crb pushes its traces, logs and state to, on the
	 * device's own branch. Absent: off (the default; there is no default
	 * remote).
	 */
	telemetry?: TelemetryConfig;
	/**
	 * The one-tap questions the reviewer edited (CAR-204), per list; a list
	 * that is absent is the defaults (src/shared/quickQuestions.ts).
	 */
	questions?: QuestionsConfig;
	/**
	 * The triage Overview's settings (CAR-604): `auto` (analyze new PRs by
	 * itself, from `autoSince` on) and the reviewer's own two prompts; a
	 * prompt that is absent is the default (src/shared/triage.ts).
	 */
	overview?: OverviewConfig;
	/**
	 * More repos ("owner/repo", lowercased) where a PR's preset marker
	 * counts (CAR-334), beside the built-in playgrounds; absent: none.
	 */
	presets?: { repos: string[] };
}

function validatePresets(
	raw: unknown,
	problems: string[],
): CrbConfig["presets"] | undefined {
	if (raw === undefined) return undefined;
	if (!isObject(raw)) {
		problems.push("presets must be an object; using none");
		return undefined;
	}
	const list = raw.repos ?? [];
	if (!Array.isArray(list)) {
		problems.push("presets.repos must be an array; using none");
		return undefined;
	}
	const repos: string[] = [];
	for (const repo of list) {
		const r = typeof repo === "string" ? repo.trim().toLowerCase() : "";
		if (!REPO.test(r)) {
			problems.push(
				`presets.repos: ${JSON.stringify(repo)} is not owner/repo; dropped`,
			);
		} else if (!repos.includes(r)) repos.push(r);
	}
	return { repos };
}

/** The config's extra preset repos (CAR-334); none when absent. */
export const presetRepos = (c: CrbConfig): string[] => c.presets?.repos ?? [];

type QuestionsConfig = Partial<Record<QuestionList, string[]>>;

interface OverviewConfig {
	auto?: boolean;
	autoSince?: string;
	analysisPrompt?: string;
	prepPrompt?: string;
}

export interface TelemetryConfig {
	/** The git remote URL (a private repo of the reviewer's). */
	mailbox: string;
	/** This device's name: its branch is `device/<device>`. */
	device: string;
	/** Minutes between pushes. */
	every: number;
}

/** A device name: a branch path segment, safe on every OS. */
export const DEVICE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Minutes between pushes by default. */
export const TELEMETRY_EVERY = 15;

/** The config as read, and what was bad in the file and replaced by a default. */
export interface ConfigRead {
	config: CrbConfig;
	problems: string[];
}

export const DEFAULT_CONFIG: CrbConfig = Object.freeze({
	serve: Object.freeze({ host: "127.0.0.1", port: 4747 }),
	views: Object.freeze([]) as unknown as ViewConfig[],
	refresh: Object.freeze({ minutes: 2 }),
	agent: null,
	updates: Object.freeze({ check: true }),
}) as CrbConfig;

const DEFAULT_VIEW = "My PRs";
const REPO = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

const configFile = () => join(configDir(), "config.json");

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** An http(s) origin as written (no path, query or credentials), else null. */
function parsePublicUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return null;
	}
	const bare =
		(url.protocol === "http:" || url.protocol === "https:") &&
		url.pathname === "/" &&
		!url.search &&
		!url.hash &&
		!url.username &&
		!url.password;
	return bare ? url.origin : null;
}

/** A view's name as read: trimmed, "My PRs" when it has none. */
const viewName = (view: Json): string =>
	typeof view.name === "string" && view.name.trim()
		? view.name.trim()
		: DEFAULT_VIEW;

/** The file's JSON object; null when missing; a problem when it isn't one. */
async function readRaw(): Promise<{ raw: Json | null; problem?: string }> {
	let text: string;
	try {
		text = await readFile(configFile(), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { raw: null };
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return {
			raw: null,
			problem: `config.json is not valid JSON (${(error as Error).message}); using the defaults`,
		};
	}
	if (!isObject(parsed)) {
		return { raw: null, problem: "config.json is not a JSON object" };
	}
	return { raw: parsed };
}

/** `raw` as a config: every bad part replaced by its default, with a problem. */
function validate(raw: Json | null): ConfigRead {
	const problems: string[] = [];
	const d = DEFAULT_CONFIG;
	const serve = { ...d.serve };
	if (raw?.serve !== undefined) {
		if (!isObject(raw.serve)) {
			problems.push("serve must be an object; using the defaults");
		} else {
			const { host, port, publicUrl } = raw.serve;
			if (host !== undefined) {
				if (typeof host === "string" && host.trim()) serve.host = host.trim();
				else {
					problems.push(
						`serve.host must be a non-empty string; using ${d.serve.host}`,
					);
				}
			}
			if (port !== undefined) {
				if (
					Number.isInteger(port) &&
					(port as number) >= 0 &&
					(port as number) <= 65535
				) {
					serve.port = port as number;
				} else {
					problems.push(
						`serve.port must be a port number; using ${d.serve.port}`,
					);
				}
			}
			if (publicUrl !== undefined) {
				const origin = parsePublicUrl(publicUrl);
				if (origin) serve.publicUrl = origin;
				else {
					problems.push(
						"serve.publicUrl must be an http(s) URL with no path; ignored",
					);
				}
			}
		}
	}
	const views: ViewConfig[] = [];
	if (raw?.views !== undefined) {
		if (!Array.isArray(raw.views)) {
			problems.push("views must be an array; using none");
		} else {
			raw.views.forEach((view: unknown, i) => {
				if (!isObject(view)) {
					problems.push(`views[${i}] is not an object; dropped`);
					return;
				}
				const name = viewName(view);
				const repos: string[] = [];
				const list = view.repos ?? [];
				if (!Array.isArray(list)) {
					problems.push(`views[${i}].repos must be an array; using none`);
				} else {
					for (const repo of list) {
						const r = typeof repo === "string" ? repo.trim().toLowerCase() : "";
						if (!REPO.test(r)) {
							problems.push(
								`views[${i}].repos: ${JSON.stringify(repo)} is not owner/repo; dropped`,
							);
						} else if (!repos.includes(r)) repos.push(r);
					}
				}
				views.push({ name, repos });
			});
		}
	}
	const refresh = { ...d.refresh };
	if (raw?.refresh !== undefined) {
		const minutes = isObject(raw.refresh) ? raw.refresh.minutes : undefined;
		if (!isObject(raw.refresh)) {
			problems.push("refresh must be an object; using the defaults");
		} else if (minutes !== undefined) {
			if (typeof minutes === "number" && minutes > 0 && minutes <= 1440) {
				refresh.minutes = minutes;
			} else {
				problems.push(
					`refresh.minutes must be a positive number; using ${d.refresh.minutes}`,
				);
			}
		}
	}
	const agent = validateAgent(raw?.agent, problems);
	const updates: CrbConfig["updates"] = { ...d.updates };
	if (raw?.updates !== undefined) {
		const check = isObject(raw.updates) ? raw.updates.check : undefined;
		const channel = isObject(raw.updates) ? raw.updates.channel : undefined;
		const auto = isObject(raw.updates) ? raw.updates.autoInstall : undefined;
		if (!isObject(raw.updates)) {
			problems.push("updates must be an object; using the defaults");
		} else {
			if (check !== undefined) {
				if (typeof check === "boolean") updates.check = check;
				else problems.push("updates.check must be true or false; using true");
			}
			if (channel !== undefined) {
				if (channel === "rc" || channel === "latest") {
					updates.channel = channel;
				} else {
					problems.push('updates.channel must be "rc" or "latest"; ignored');
				}
			}
			if (auto !== undefined) {
				if (typeof auto === "boolean") updates.autoInstall = auto;
				else {
					problems.push(
						"updates.autoInstall must be true or false; using false",
					);
				}
			}
		}
	}
	const telemetry = validateTelemetry(raw?.telemetry, problems);
	const questions = validateQuestions(raw?.questions, problems);
	const overview = validateOverview(raw?.overview, problems);
	const presets = validatePresets(raw?.presets, problems);
	return {
		config: {
			serve,
			views,
			refresh,
			agent,
			updates,
			...(telemetry ? { telemetry } : {}),
			...(questions ? { questions } : {}),
			...(overview ? { overview } : {}),
			...(presets ? { presets } : {}),
		},
		problems,
	};
}

/** The telemetry section: undefined (off) when absent, null or unusable. */
function validateTelemetry(
	raw: unknown,
	problems: string[],
): TelemetryConfig | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isObject(raw)) {
		problems.push("telemetry must be an object or null; telemetry off");
		return undefined;
	}
	const { mailbox, device, every } = raw;
	// Never an option to git (it goes in config, not argv, but still).
	if (typeof mailbox !== "string" || !mailbox.trim() || /^-/.test(mailbox)) {
		problems.push("telemetry.mailbox must be a git remote URL; telemetry off");
		return undefined;
	}
	if (typeof device !== "string" || !DEVICE_NAME.test(device)) {
		problems.push(
			"telemetry.device must be lowercase letters, digits, - or _; telemetry off",
		);
		return undefined;
	}
	let minutes = TELEMETRY_EVERY;
	if (every !== undefined) {
		if (typeof every === "number" && every >= 1 && every <= 1440) {
			minutes = every;
		} else {
			problems.push(
				`telemetry.every must be minutes from 1 to 1440; using ${TELEMETRY_EVERY}`,
			);
		}
	}
	return { mailbox: mailbox.trim(), device, every: minutes };
}

/**
 * The questions section: each list that reads, trimmed; a bad one is left
 * out (its defaults), with a problem. Unknown keys (a later crb's lists)
 * are no problem.
 */
function validateQuestions(
	raw: unknown,
	problems: string[],
): QuestionsConfig | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isObject(raw)) {
		problems.push("questions must be an object; using the defaults");
		return undefined;
	}
	const out: QuestionsConfig = {};
	for (const list of QUESTION_LISTS) {
		if (raw[list] === undefined) continue;
		const checked = checkQuestions(raw[list]);
		if ("error" in checked) {
			problems.push(`questions.${list} ${checked.error}; using the defaults`);
		} else out[list] = checked.questions;
	}
	return out;
}

/**
 * The overview section: each key that reads (prompts trimmed); a bad one
 * is left out (its default), with a problem. Unknown keys are no problem.
 */
function validateOverview(
	raw: unknown,
	problems: string[],
): OverviewConfig | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isObject(raw)) {
		problems.push("overview must be an object; using the defaults");
		return undefined;
	}
	const out: OverviewConfig = {};
	if (raw.auto !== undefined) {
		if (typeof raw.auto === "boolean") out.auto = raw.auto;
		else problems.push("overview.auto must be true or false; using false");
	}
	if (raw.autoSince !== undefined) {
		if (typeof raw.autoSince === "string") out.autoSince = raw.autoSince;
		else problems.push("overview.autoSince must be text; ignored");
	}
	for (const key of OVERVIEW_PROMPTS) {
		if (raw[key] === undefined) continue;
		const checked = checkPrompt(raw[key]);
		if ("error" in checked) {
			problems.push(`overview.${key} ${checked.error}; using the default`);
		} else out[key] = checked.prompt;
	}
	return out;
}

/** The agent section: null when absent, null, or without a usable command. */
function validateAgent(raw: unknown, problems: string[]): AgentConfig | null {
	if (raw === undefined || raw === null) return null;
	if (!isObject(raw)) {
		problems.push("agent must be an object or null; agent disabled");
		return null;
	}
	const { command, args, env, leash } = raw;
	if (typeof command !== "string" || !command.trim()) {
		problems.push("agent.command must be a non-empty string; agent disabled");
		return null;
	}
	const agent: AgentConfig = {
		command: command.trim(),
		args: [],
		env: {},
		leash: "open",
	};
	if (args !== undefined) {
		if (Array.isArray(args) && args.every((a) => typeof a === "string")) {
			agent.args = [...args];
		} else problems.push("agent.args must be an array of strings; using []");
	}
	if (env !== undefined) {
		if (
			isObject(env) &&
			Object.values(env).every((v) => typeof v === "string")
		) {
			agent.env = { ...(env as Record<string, string>) };
		} else problems.push("agent.env must be an object of strings; using {}");
	}
	if (leash !== undefined && leash !== "open") {
		problems.push(
			`agent.leash "${String(leash)}" is not available yet; using "open"`,
		);
	}
	return agent;
}

/**
 * The config, `$XDG_CONFIG_HOME/carbonless/config.json`. A missing file is
 * the defaults; a bad part (or a file that isn't JSON) is replaced by its
 * default and named in `problems`. Read anew each call: a hand edit counts.
 */
export async function readConfig(): Promise<ConfigRead> {
	const { raw, problem } = await readRaw();
	const read = validate(raw);
	if (problem) read.problems.unshift(problem);
	return read;
}

/**
 * config.json exists but doesn't read (not JSON, not an object): a write
 * that would replace it with the defaults is refused instead. The message
 * is short (the page shows it).
 */
export class ConfigUnreadableError extends Error {}

/**
 * The questions section to write: the lists `next` has, and, like
 * telemetry, a list (or a whole section) that doesn't read kept as
 * written, so a hand edit is never wiped by an unrelated save; only its
 * own save or Reset (`reset`) replaces it. A valid list `next` lacks is
 * reset. The file's unknown lists are kept. Undefined: no section.
 */
function mergeQuestions(
	raw: unknown,
	before: QuestionsConfig | undefined,
	next: QuestionsConfig | undefined,
	reset: QuestionList | undefined,
): unknown {
	if (raw !== undefined && !isObject(raw) && !next) return raw;
	const old = isObject(raw) ? raw : {};
	const out: Json = {};
	for (const [key, value] of Object.entries(old)) {
		if (!(QUESTION_LISTS as readonly string[]).includes(key)) out[key] = value;
	}
	for (const list of QUESTION_LISTS) {
		const set = next?.[list];
		if (set) out[list] = set;
		else if (
			old[list] !== undefined &&
			before?.[list] === undefined &&
			reset !== list
		) {
			out[list] = old[list];
		}
	}
	return raw === undefined && Object.keys(out).length === 0 ? undefined : out;
}

const OVERVIEW_KEYS = ["auto", "autoSince", ...OVERVIEW_PROMPTS] as const;

/**
 * The overview section to write, as `mergeQuestions` does it: the keys
 * `next` has; a key that doesn't read stays as written through other
 * saves (only its own save or `reset` replaces it); a valid key `next`
 * lacks is gone; the file's unknown keys stay.
 */
function mergeOverview(
	raw: unknown,
	before: OverviewConfig | undefined,
	next: OverviewConfig | undefined,
	reset: readonly OverviewPrompt[],
): unknown {
	if (raw !== undefined && !isObject(raw) && !next) return raw;
	const old = isObject(raw) ? raw : {};
	const out: Json = {};
	for (const [key, value] of Object.entries(old)) {
		if (!(OVERVIEW_KEYS as readonly string[]).includes(key)) out[key] = value;
	}
	for (const key of OVERVIEW_KEYS) {
		const set = next?.[key];
		if (set !== undefined) out[key] = set;
		else if (
			old[key] !== undefined &&
			before?.[key] === undefined &&
			!(reset as readonly string[]).includes(key)
		) {
			out[key] = old[key];
		}
	}
	return raw === undefined && Object.keys(out).length === 0 ? undefined : out;
}

/** One update at a time in this process: each reads the last one's file. */
let updates: Promise<unknown> = Promise.resolve();

/**
 * Applies `change` to the config and writes it, atomically. Keys the file
 * has that carbonless doesn't know (top level, in `serve`, `refresh`,
 * `agent` and each view) are kept; parts that were bad are written valid;
 * no agent is written as `"agent": null`. Throws when `change` returns an
 * invalid config.
 */
export function updateConfig(
	change: (c: CrbConfig) => CrbConfig,
	/**
	 * `removeTelemetry`: drop the section even when it doesn't read (crb
	 * telemetry off). `keepUnreadable`: refuse (ConfigUnreadableError) when
	 * the file doesn't read, rather than write the defaults over it.
	 * `resetQuestions`: drop that list even when it doesn't read (Reset).
	 */
	options: {
		removeTelemetry?: boolean;
		keepUnreadable?: boolean;
		resetQuestions?: QuestionList;
		/** The overview prompts to drop even when they don't read. */
		resetOverview?: readonly OverviewPrompt[];
	} = {},
): Promise<CrbConfig> {
	const run = updates.then(async () => {
		const { raw, problem } = await readRaw();
		if (problem && options.keepUnreadable) {
			// "config.json is not valid JSON (…); using the defaults": the gist.
			throw new ConfigUnreadableError(
				problem.replace(/ \(.*$/, "").replace(/; using the defaults$/, ""),
			);
		}
		const before = validate(raw).config;
		const next = change(before);
		const checked = validate(next as unknown as Json);
		if (checked.problems.length > 0) {
			throw new Error(checked.problems.join("; "));
		}
		const c = checked.config;
		const keep = (v: unknown): Json => (isObject(v) ? v : {});
		// A view's unknown keys stay with that view: matched by its name as
		// read, never by its place (bad views are dropped, views move).
		const rawViews = (Array.isArray(raw?.views) ? raw.views : []).filter(
			isObject,
		);
		const unused = rawViews.map((v) => ({ v, name: viewName(v) }));
		const rawOf = (name: string): Json => {
			const i = unused.findIndex((u) => u.name === name);
			return i < 0 ? {} : (unused.splice(i, 1)[0]?.v ?? {});
		};
		const {
			telemetry: oldTelemetry,
			questions: oldQuestions,
			overview: oldOverview,
			...rest
		} = raw ?? {};
		// A section that doesn't read (hand-edited, a typo) stays as written
		// through an unrelated update: it was off already, and a fix to it
		// shouldn't be lost. Only turning a valid one off removes it.
		const keptBad =
			!c.telemetry &&
			!before.telemetry &&
			!options.removeTelemetry &&
			oldTelemetry !== undefined
				? { telemetry: oldTelemetry }
				: {};
		const questions = mergeQuestions(
			oldQuestions,
			before.questions,
			c.questions,
			options.resetQuestions,
		);
		const overview = mergeOverview(
			oldOverview,
			before.overview,
			c.overview,
			options.resetOverview ?? [],
		);
		const out = {
			...rest,
			serve: { ...keep(raw?.serve), ...c.serve },
			views: c.views.map((v) => ({ ...rawOf(v.name), ...v })),
			refresh: { ...keep(raw?.refresh), ...c.refresh },
			agent: c.agent === null ? null : { ...keep(raw?.agent), ...c.agent },
			updates: { ...keep(raw?.updates), ...c.updates },
			// Off is no section at all.
			...(c.telemetry
				? { telemetry: { ...keep(raw?.telemetry), ...c.telemetry } }
				: keptBad),
			...(questions === undefined ? {} : { questions }),
			...(overview === undefined ? {} : { overview }),
		};
		await writeFileAtomic(configFile(), `${JSON.stringify(out, null, "\t")}\n`);
		return c;
	});
	updates = run.catch(() => {});
	return run;
}

/**
 * Global settings' channel switch (CAR-376): config.json's
 * `updates.channel`, the same setting as a hand edit; every other key
 * (`updates.check`, unknown ones) kept. A file that doesn't read is left
 * as written (ConfigUnreadableError), never replaced by the defaults.
 */
export async function saveUpdateChannel(
	channel: "rc" | "latest",
): Promise<void> {
	await updateConfig((c) => ({ ...c, updates: { ...c.updates, channel } }), {
		keepUnreadable: true,
	});
}

/**
 * Global settings' Auto-install switch (CAR-423): config.json's
 * `updates.autoInstall`, the same setting as a hand edit; every other key
 * kept. A file that doesn't read is left as written
 * (ConfigUnreadableError), never replaced by the defaults.
 */
export async function saveUpdateAutoInstall(on: boolean): Promise<void> {
	await updateConfig(
		(c) => ({ ...c, updates: { ...c.updates, autoInstall: on } }),
		{ keepUnreadable: true },
	);
}
