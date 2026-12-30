import { queryOptions } from "@tanstack/react-query";
import type { OverviewPrompt, OverviewSettings } from "../../shared/triage";
import { fetchJson } from "../api";

/**
 * The triage Overview's settings (CAR-604): the two prompts, read by
 * Settings and by the pages that send them; saved from Settings. Read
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
			typeof answer.own.prepPrompt !== "boolean"
		) {
			throw new Error("Unexpected answer");
		}
		return answer;
	},
	refetchOnWindowFocus: true,
	retry: false,
});

/** Saves a prompt (`null`: back to the default); the answer is every setting as saved. */
export const saveOverviewSettings = (
	change: Partial<Record<OverviewPrompt, string | null>>,
) =>
	fetchJson<OverviewSettings>("/api/overview-settings", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(change),
	});
