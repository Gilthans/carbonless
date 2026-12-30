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
 * `auto` and `autoSince` are read and kept through a save; the automatic
 * toggle (a later task) writes them.
 */

function settingsOf(config: CrbConfig, problems: string[]): OverviewSettings {
	const own = config.overview;
	const sectionBad = problems.some((p) => p.startsWith("overview must"));
	const isOwn = (key: OverviewPrompt) =>
		own?.[key] !== undefined ||
		sectionBad ||
		problems.some((p) => p.startsWith(`overview.${key} `));
	return {
		auto: own?.auto ?? false,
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
 * Saves the prompts `body` names (checked here: the page's checks are
 * only quick feedback): text of 1 to 8,000 characters once trimmed, or
 * `null` or blank to go back to the default (and follow later ones). The
 * default's own text counts as no prompt of the reviewer's. A message on
 * a bad body. A config.json that doesn't read is refused
 * (ConfigUnreadableError), never replaced.
 */
export async function saveOverviewSettings(
	body: unknown,
): Promise<OverviewSettings | { error: string }> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return { error: "Expected { analysisPrompt?, prepPrompt? }" };
	}
	const sent = body as Record<string, unknown>;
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
	if (drop.length === 0 && Object.keys(set).length === 0) {
		return { error: "Expected { analysisPrompt?, prepPrompt? }" };
	}
	await updateConfig(
		(config) => {
			const next = { ...config.overview, ...set };
			for (const key of drop) delete next[key];
			return { ...config, overview: next };
		},
		{ keepUnreadable: true, resetOverview: drop },
	);
	return readOverviewSettings();
}
