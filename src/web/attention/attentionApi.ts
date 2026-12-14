import {
	type UseQueryResult,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { type PrAttention, sameLogin } from "../../shared/attention";
import type { Person } from "../../shared/home";
import { fetchJson } from "../api";

/** A PR's path under `/api/attention`. */
const path = (owner: string, repo: string, number: number) =>
	`/api/attention/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;

/** The attention set's query key for a PR (`setQueryData` after a hand-off). */
export const attentionKey = (owner: string, repo: string, number: number) =>
	["attention", owner.toLowerCase(), repo.toLowerCase(), number] as const;

/**
 * The attention set as the page holds it: an answer from old details
 * (`refreshing`, CAR-463) carries the id of the fresh read it waits for,
 * and `refreshFailed` once that read failed (the old turn, never passed
 * off as current).
 */
export type HeldAttention = PrAttention & {
	refreshId?: number;
	refreshFailed?: true;
};

/** Ids of the fresh reads asked: each old answer names its own. */
let refreshIds = 0;

/**
 * The set to build a line from (Pass to…, the verdict's Next line): none
 * while the answer is old (`refreshing`), so they show their loading state
 * until the fresh one lands; none after a failed refresh either (with
 * `refreshFailed`, shown as an error).
 */
export const settledAttention = (
	a: HeldAttention | undefined,
): PrAttention | undefined => (a?.refreshing ? undefined : a);

/**
 * A PR's attention set (`GET /api/attention/…`), for the Next line and the
 * review header. An answer from old details (`refreshing`, CAR-463) shows
 * at once; the fresh one (`?fresh=1`) replaces that very answer when its
 * read lands, never one that took its place since (a Pass to…, a refetch).
 * A fresh read that fails marks it `refreshFailed`.
 */
export function useAttention(
	owner: string,
	repo: string,
	number: number,
	enabled = true,
): UseQueryResult<HeldAttention> {
	const client = useQueryClient();
	const key = attentionKey(owner, repo, number);
	return useQuery({
		queryKey: key,
		queryFn: async ({ signal }): Promise<HeldAttention> => {
			const a = await fetchJson<PrAttention>(path(owner, repo, number), {
				signal,
			});
			if (!a.refreshing) return a;
			const refreshId = ++refreshIds;
			const mine = () =>
				client.getQueryData<HeldAttention>(key)?.refreshId === refreshId;
			fetchJson<PrAttention>(`${path(owner, repo, number)}?fresh=1`, {
				signal,
			}).then(
				(fresh) => {
					if (mine()) client.setQueryData(key, fresh);
				},
				() => {
					const held = client.getQueryData<HeldAttention>(key);
					if (!signal.aborted && held && mine()) {
						client.setQueryData(key, { ...held, refreshFailed: true });
					}
				},
			);
			return { ...a, refreshId };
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

/**
 * Avatars for a PR's attention set on its review page (CAR-529): Home's
 * row when Home read the PR, the set's own (GitHub's, with every read),
 * and the viewer's from the session. A login none of them knows draws its
 * initial.
 */
export function prPeople(
	home: Record<string, Person> | undefined,
	attention: Pick<PrAttention, "people"> | undefined,
	viewer: Person | undefined,
): Record<string, Person> {
	const out: Record<string, Person> = { ...home, ...attention?.people };
	if (!viewer?.login || !viewer.avatarUrl) return out;
	let known = false;
	for (const [k, p] of Object.entries(out)) {
		if (!sameLogin(k, viewer.login)) continue;
		known = true;
		if (!p.avatarUrl) out[k] = { ...p, avatarUrl: viewer.avatarUrl };
	}
	if (!known) out[viewer.login.toLowerCase()] = viewer;
	return out;
}
