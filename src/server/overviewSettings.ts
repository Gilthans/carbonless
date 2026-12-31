import {
	checkPrompt,
	DEFAULT_OVERVIEW_PROMPTS,
	OVERVIEW_PROMPTS,
	type OverviewPrompt,
	type OverviewSettings,
} from "../shared/triage.js";
import { type CrbConfig, readConfig, updateConfig } from "./config.js";

/**
 * The triage Overview's settings (CAR-604): this machine's config.json
 * `overview` section over the shared defaults, for every repo and every
 * page that opens this crb. Routes: GET and PUT /api/overview-settings.
 * `auto` switches the automatic analysis (triage/auto.ts), which hears of it
 * through an AutoSwitch.
 */

/** Hears of the setting going on and off (AutoAnalysis). */
export interface AutoSwitch {
	/** Before it is on: rejects, and it stays off. */
	begin(since: string): Promise<void>;
	/** Once it is on. */
	began(): void;
	/** Once it is off. */
	end(): Promise<void>;
}

const EXPECTED = "Expected { auto?, analysisPrompt?, prepPrompt? }";

function settingsOf(config: CrbConfig, problems: string[]): OverviewSettings {
	const own = config.overview;
	const sectionBad = problems.some((p) => p.startsWith("overview must"));
	const isOwn = (key: OverviewPrompt) =>
		own?.[key] !== undefined ||
		sectionBad ||
		problems.some((p) => p.startsWith(`overview.${key} `));
	return {
		auto: own?.auto ?? false,
		agent: config.agent !== null,
		analysisPrompt:
			own?.analysisPrompt ?? DEFAULT_OVERVIEW_PROMPTS.analysisPrompt,
		prepPrompt: own?.prepPrompt ?? DEFAULT_OVERVIEW_PROMPTS.prepPrompt,
		own: {
			analysisPrompt: isOwn("analysisPrompt"),
			prepPrompt: isOwn("prepPrompt"),
		},
	};
}

export async function readOverviewSettings(): Promise<OverviewSettings> {
	const { config, problems } = await readConfig();
	return settingsOf(config, problems);
}

/**
 * Saves what `body` names. `auto`: true or false; on needs an agent, and
 * `automatic` notes the start before config.json says it is on. The prompts
 * (checked here: the page's checks are only quick feedback): text of 1 to
 * 8,000 characters once trimmed, or `null` or blank to go back to the default
 * (and follow later ones). The default's own text counts as no prompt of the
 * reviewer's. A message on a bad body. A config.json that doesn't read is refused
 * (ConfigUnreadableError), never replaced.
 */
export async function saveOverviewSettings(
	body: unknown,
	automatic?: AutoSwitch,
): Promise<OverviewSettings | { error: string }> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return { error: EXPECTED };
	}
	const sent = body as Record<string, unknown>;
	const { auto } = sent;
	if (auto !== undefined && typeof auto !== "boolean") {
		return { error: "auto must be true or false" };
	}
	const set: Partial<Record<OverviewPrompt, string>> = {};
	const drop: OverviewPrompt[] = [];
	for (const key of OVERVIEW_PROMPTS) {
		const value = sent[key];
		if (value === undefined) continue;
		if (value === null || (typeof value === "string" && !value.trim())) {
			drop.push(key);
			continue;
		}
		const checked = checkPrompt(value);
		if ("error" in checked) return { error: `${key} ${checked.error}` };
		if (checked.prompt === DEFAULT_OVERVIEW_PROMPTS[key]) drop.push(key);
		else set[key] = checked.prompt;
	}
	if (
		auto === undefined &&
		drop.length === 0 &&
		Object.keys(set).length === 0
	) {
		return { error: EXPECTED };
	}
	const { config: was } = await readConfig();
	if (auto && !was.agent) return { error: "No agent is configured" };
	// On already: what it noted stands.
	const since =
		auto && !was.overview?.auto ? new Date().toISOString() : undefined;
	if (since) await automatic?.begin(since);
	await updateConfig(
		(config) => {
			const next = { ...config.overview, ...set };
			for (const key of drop) delete next[key];
			if (since) Object.assign(next, { auto: true, autoSince: since });
			if (auto === false) {
				next.auto = false;
				delete next.autoSince;
			}
			return { ...config, overview: next };
		},
		{ keepUnreadable: true, resetOverview: drop },
	);
	if (since) automatic?.began();
	if (auto === false) await automatic?.end();
	return readOverviewSettings();
}
