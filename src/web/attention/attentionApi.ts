import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import type { PrAttention } from "../../shared/attention";
import { fetchJson } from "../api";

/** A PR's path under `/api/attention`. */
const path = (owner: string, repo: string, number: number) =>
	`/api/attention/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;

/** The attention set's query key for a PR (`setQueryData` after a hand-off). */
export const attentionKey = (owner: string, repo: string, number: number) =>
	["attention", owner.toLowerCase(), repo.toLowerCase(), number] as const;

/** A PR's attention set (`GET /api/attention/…`), for the Next line and the review header. */
export function useAttention(
	owner: string,
	repo: string,
	number: number,
	enabled = true,
): UseQueryResult<PrAttention> {
	return useQuery({
		queryKey: attentionKey(owner, repo, number),
		queryFn: ({ signal }) =>
			fetchJson<PrAttention>(path(owner, repo, number), { signal }),
		staleTime: 30_000,
		enabled,
	});
}

/**
 * Pass to…: hands the PR's turn to `next` (`POST …/pass`), withdrawing the
 * chips `removed` from it; `viewer`: whom the line was built for (the
 * server refuses a line built for anyone but the gh login). The set after.
 */
export function passTurn(
	owner: string,
	repo: string,
	number: number,
	line: { next: string[]; removed: string[]; viewer: string },
): Promise<{ attention: PrAttention; failed?: string }> {
	return fetchJson(`${path(owner, repo, number)}/pass`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(line),
	});
}
