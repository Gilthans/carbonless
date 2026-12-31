import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { VerdictFacts } from "../../shared/types";
import { mergeQuery, verdictOutdated, verdictQuery } from "../api";

/**
 * GitHub's verdict facts, kept in step with the merge facts (CAR-573).
 * The merge facts are read again on focus, after a resolve and while
 * GitHub works out whether it can merge; when they say another merge
 * state than the verdict facts, those are old: read again (once per merge
 * read), their merge state unknown until they are back. So the reason a
 * merge is blocked is never one from before.
 */
export function useVerdictFacts(enabled = true): {
	/** The facts to show; undefined while none were read. */
	facts: VerdictFacts | undefined;
	/** GitHub's merge state is on its way: a new read, or GitHub computing. */
	checking: boolean;
	error: Error | null;
	isPending: boolean;
} {
	const client = useQueryClient();
	const { data, dataUpdatedAt, error, isPending } = useQuery({
		...verdictQuery,
		enabled,
	});
	const merge = useQuery({ ...mergeQuery, enabled: false });
	const outdated = verdictOutdated(
		{ data, dataUpdatedAt },
		{ data: merge.data, dataUpdatedAt: merge.dataUpdatedAt },
	);
	const mergeReadAt = merge.dataUpdatedAt;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each merge read that disagrees asks once more.
	useEffect(() => {
		if (enabled && outdated) {
			void client.invalidateQueries({ queryKey: verdictQuery.queryKey });
		}
	}, [client, enabled, outdated, mergeReadAt]);
	const reading = outdated && !error;
	return {
		facts: data && reading ? { ...data, mergeStateStatus: "UNKNOWN" } : data,
		checking:
			reading ||
			(data?.mergeStateStatus === "UNKNOWN" && merge.data?.computing === true),
		error,
		isPending,
	};
}
