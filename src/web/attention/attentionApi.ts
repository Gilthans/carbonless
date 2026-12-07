import {
	type UseQueryResult,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { PrAttention } from "../../shared/attention";
import { fetchJson } from "../api";

/** A PR's path under `/api/attention`. */
const path = (owner: string, repo: string, number: number) =>
	`/api/attention/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;

/** The attention set's query key for a PR (`setQueryData` after a hand-off). */
export const attentionKey = (owner: string, repo: string, number: number) =>
	["attention", owner.toLowerCase(), repo.toLowerCase(), number] as const;

/**
 * A PR's attention set (`GET /api/attention/…`), for the Next line and the
 * review header. An answer from old details (`refreshing`, CAR-463) shows
 * at once; the fresh one replaces it when its read lands, unless a newer
 * answer (a Pass to…, a refetch that wasn't old) took its place first.
 */
export function useAttention(
	owner: string,
	repo: string,
	number: number,
	enabled = true,
): UseQueryResult<PrAttention> {
	const client = useQueryClient();
	const key = attentionKey(owner, repo, number);
	return useQuery({
		queryKey: key,
		queryFn: async ({ signal }) => {
			const a = await fetchJson<PrAttention>(path(owner, repo, number), {
				signal,
			});
			if (a.refreshing) {
				fetchJson<PrAttention>(`${path(owner, repo, number)}?fresh=1`)
					.then((fresh) => {
						if (client.getQueryData<PrAttention>(key)?.refreshing) {
							client.setQueryData(key, fresh);
						}
					})
					// The old answer stays; the next refetch reads again.
					.catch(() => {});
			}
			return a;
		},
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
