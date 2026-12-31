import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { overviewQuery } from "../api";

/**
 * Asks the triage again when the Overview's read of the PR changes
 * (Refresh, a revalidation): the chips' checks, comments and images come
 * from the server's latest read, which is the header's too. The old answer
 * stays on screen until the new one is in, so nothing flashes pending and
 * the reviewer's drafts (kept apart, fieldEdits.ts) are never touched.
 */
export function useRefetchOnRead(query: Pick<UseQueryResult, "refetch">): void {
	const readId = useQuery({ ...overviewQuery, enabled: false }).data?.readId;
	const seen = useRef(readId);
	useEffect(() => {
		const before = seen.current;
		seen.current = readId;
		// The first read the page sees is the one the triage was asked after.
		if (before !== undefined && readId !== undefined && before !== readId) {
			void query.refetch();
		}
	}, [readId, query]);
}
