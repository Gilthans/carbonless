import { useQuery } from "@tanstack/react-query";
import type { PrOverview } from "../../shared/types";
import { mergeQuery } from "../api";

/**
 * The PR's overview as the page shows it: merged as soon as GitHub's
 * answer to a merge says so (`MergeFacts.merged`), before the overview's
 * own read catches up, so the Final Verdict never shows the state from
 * before the merge ("blocked") in between (CAR-572). Reads the merge
 * facts only from the cache (never a read of its own).
 */
export function useMergedOverview(
	overview: PrOverview | undefined,
): PrOverview | undefined {
	const merged = useQuery({ ...mergeQuery, enabled: false }).data?.merged;
	return merged && overview?.state === "OPEN"
		? { ...overview, state: "MERGED" }
		: overview;
}
