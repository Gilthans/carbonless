import { queryOptions } from "@tanstack/react-query";
import type {
	AutoBacklog,
	OverviewPrompt,
	OverviewSettings,
} from "../../shared/triage";
import { fetchJson } from "../api";

/**
 * The triage Overview's settings (CAR-604): the automatic analysis and the
 * two prompts, read by Settings and by the pages that send them; saved from
 * Settings. Read
 * again when the tab comes back into focus, so a prompt saved in another
 * tab reaches the page that sends it.
 */
export const OVERVIEW_SETTINGS_KEY = ["overview-settings"] as const;

export const overviewSettingsQuery = queryOptions({
	queryKey: OVERVIEW_SETTINGS_KEY,
	queryFn: async () => {
		const answer = await fetchJson<OverviewSettings>("/api/overview-settings");
		// Never a crash on an answer of another shape: an error, with Retry.
		if (
			typeof answer?.analysisPrompt !== "string" ||
			typeof answer.prepPrompt !== "string" ||
			typeof answer.own?.analysisPrompt !== "boolean" ||
			typeof answer.own.prepPrompt !== "boolean" ||
			typeof answer.auto !== "boolean" ||
			typeof answer.agent !== "boolean"
		) {
			throw new Error("Unexpected answer");
		}
		return answer;
	},
	refetchOnWindowFocus: true,
	retry: false,
});

export type OverviewChange = Partial<Record<OverviewPrompt, string | null>> & {
	auto?: boolean;
};

/** Saves a prompt (`null`: back to the default) or the automatic setting; the answer is every setting as saved. */
export const saveOverviewSettings = (change: OverviewChange) =>
	fetchJson<OverviewSettings>("/api/overview-settings", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(change),
	});

const BACKLOG_URL = "/api/overview-settings/backlog";
export const BACKLOG_KEY = ["overview-backlog"] as const;
type BacklogAnswer = { backlog: AutoBacklog | null };

/** How often what waits is asked for until it is counted. */
const COUNTING_MS = 1_500;
/** How often after a read that failed, crb's of Home (its next one is within 5 minutes) or the page's. */
const FAILED_MS = 30_000;

/** The PRs that waited when the automatic setting went on; null: it is off by now, or has no agent. */
export const backlogQuery = queryOptions({
	queryKey: BACKLOG_KEY,
	queryFn: async () =>
		(await fetchJson<BacklogAnswer>(BACKLOG_URL)).backlog ?? null,
	refetchInterval: ({ state: { data, status } }) =>
		status === "error" || data?.error
			? FAILED_MS
			: data?.counting
				? COUNTING_MS
				: false,
	refetchOnWindowFocus: true,
	retry: false,
});

/** Analyzes them; the answer is what is left. */
export const analyzeBacklog = async () =>
	(await fetchJson<BacklogAnswer>(BACKLOG_URL, { method: "POST" })).backlog;
