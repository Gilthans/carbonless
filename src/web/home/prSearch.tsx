/**
 * Home's PR search, shared by the open box (OpenBox.tsx) and the
 * glossary's "Use in another review…" picker (CAR-377): what's typed read
 * as a PR to open, a scoped or bare-number or free-text search, debounced
 * against `/api/home/search`, grouped for a SuggestionList, with the typed
 * words highlighted. `prsOnly` leaves repos out: no Repos group, and the
 * viewer's repo list loading (or failing) is nothing pending.
 */
import { GitMergeIcon, GitPullRequestClosedIcon } from "@primer/octicons-react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import type { SearchResult } from "../../shared/home";
import { searchQuery } from "./homeApi";
import { type OpenInput, parseOpenInput } from "./openInput";
import { Sign } from "./PrRow";
import {
	DEBOUNCE_MS,
	type SuggestionGroup,
	stillComing,
	useDebounced,
} from "./Suggestions";

export type SearchPr = SearchResult["prs"][number];
export type SearchOption =
	| { kind: "repo"; repo: SearchResult["repos"][number] }
	// `numbered`: a bare number's row, its repo up front (the group says the number).
	| { kind: "pr"; pr: SearchPr; numbered?: boolean }
	| { kind: "open"; owner: string; repo: string; number: number };

type Group = SuggestionGroup<SearchOption>;

/** The title with the typed words bolded (in any order, any case). Text only. */
export function Marked({ text, words }: { text: string; words: string[] }) {
	const ws = words.filter(Boolean).map((w) => w.toLowerCase());
	if (ws.length === 0) return <>{text}</>;
	const escaped = ws.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const parts = text.split(new RegExp(`(${escaped.join("|")})`, "gi"));
	return (
		<>
			{parts.map((p, i) =>
				ws.includes(p.toLowerCase()) ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: a fixed split.
					<mark key={i} className="bg-transparent font-semibold text-link">
						{p}
					</mark>
				) : (
					p
				),
			)}
		</>
	);
}

export function searchGroups(
	q: string,
	data: SearchResult | undefined,
	options: { prsOnly?: boolean } = {},
): { groups: Group[]; words: string[] } {
	const parsed = parseOpenInput(q);
	if (parsed.kind === "pr") {
		return {
			groups: [{ label: "Open", options: [{ ...parsed, kind: "open" }] }],
			words: [],
		};
	}
	if (!data || !q.trim()) return { groups: [], words: [] };
	// A bare number shows only its own answer: an older text's (kept while
	// the new one comes) could open another number's PR on Enter.
	const numbered =
		parsed.kind === "number" && data.numbered?.number === parsed.number
			? data.numbered
			: undefined;
	if (parsed.kind === "number" && !numbered) return { groups: [], words: [] };
	const words = (parsed.kind === "scoped" ? parsed.words : parsed.text).split(
		/\s+/,
	);
	const prs: SearchOption[] = data.prs.map((pr) => ({ kind: "pr", pr }));
	if (data.scope) {
		const rest = parsed.kind === "scoped" ? parsed.words : "";
		return {
			groups: [
				{
					label: `${data.scope} · ${rest ? `"${rest}"` : "latest activity"}`,
					options: prs,
					loading: data.pending && !data.error,
				},
			],
			words,
		};
	}
	const groups: Group[] = [];
	const numberPending = !!numbered?.pending && !data.error;
	if (numbered && (numbered.prs.length > 0 || numberPending)) {
		groups.push({
			label: `#${numbered.number}`,
			options: numbered.prs.map((pr) => ({ kind: "pr", pr, numbered: true })),
			loading: numberPending,
		});
	}
	if (!options.prsOnly && (data.repos.length > 0 || data.reposPending)) {
		groups.push({
			label: "Repos",
			options: data.repos.map((repo) => ({ kind: "repo", repo })),
			loading: data.reposPending,
		});
	}
	// Title matches wait for the number's PRs: Enter never takes one while
	// the PR typed may still come, and none moves when it does.
	if (prs.length > 0 && !numberPending)
		groups.push({ label: "Pull requests", options: prs });
	return { groups, words };
}

/** An option's identity across answers. */
export const optionKey = (o: SearchOption | undefined): string | null =>
	!o
		? null
		: o.kind === "repo"
			? `repo:${o.repo.name}`
			: o.kind === "pr"
				? `pr:${o.pr.owner}/${o.pr.repo}#${o.pr.number}`
				: `open:${o.owner}/${o.repo}#${o.number}`;

export const STATE_ICON: Record<SearchPr["state"], ReactNode> = {
	OPEN: null,
	MERGED: (
		<Sign label="Merged" className="text-done">
			<GitMergeIcon size={12} aria-hidden />
		</Sign>
	),
	CLOSED: (
		<Sign label="Closed" className="text-bad">
			<GitPullRequestClosedIcon size={12} aria-hidden />
		</Sign>
	),
};

export interface PrSearch {
	parsed: OpenInput;
	groups: Group[];
	words: string[];
	options: SearchOption[];
	/** A failed GitHub search: said in the list, and nothing is pending. */
	error: string | undefined;
	/** The first answer for what's typed now is still on its way. */
	coming: boolean;
	/** Anything for what's typed still coming (the box's spinner). */
	pending: boolean;
	/** What's pending is the viewer's repo list (never with `prsOnly`). */
	reposPending: boolean;
	/** Nothing found, and nothing still coming. */
	none: boolean;
}

/**
 * Home's search for `q`: debounced, the older answer kept while the new
 * one comes, polled while GitHub's search runs. `drop` leaves PRs out of
 * the answer (the picker's own review); it never counts toward `none`'s
 * "something found".
 */
export function usePrSearch(
	q: string,
	options: {
		prsOnly?: boolean;
		drop?: (pr: { owner: string; repo: string; number: number }) => boolean;
	} = {},
): PrSearch {
	const prsOnly = !!options.prsOnly;
	const parsed = parseOpenInput(q);
	const debounced = useDebounced(q, DEBOUNCE_MS);
	const search = useQuery({
		...searchQuery(debounced),
		enabled: parsed.kind !== "pr" && debounced.trim() !== "",
		placeholderData: keepPreviousData,
	});
	const found = searchGroups(q, search.data, { prsOnly });
	const { drop } = options;
	const groups = drop
		? found.groups.map((g) => ({
				...g,
				options: g.options.filter((o) =>
					o.kind === "pr" ? !drop(o.pr) : o.kind === "open" ? !drop(o) : true,
				),
			}))
		: found.groups;
	const flat = groups.flatMap((g) => g.options);
	const data = search.data;
	// The free-text answer's error and pending are the viewer's repo list's:
	// nothing of PRs' when repos are left out.
	const reposOnlyNews = prsOnly && parsed.kind === "text";
	const error =
		parsed.kind !== "pr" && !reposOnlyNews ? data?.error : undefined;
	const coming =
		parsed.kind !== "pr" && stillComing(q.trim(), debounced.trim(), search);
	const pending =
		parsed.kind !== "pr" &&
		(coming || (!!data?.pending && !error && !reposOnlyNews));
	const reposPending = pending && !prsOnly && !!data?.reposPending;
	const none = !pending && !error && !!data && flat.length === 0;
	return {
		parsed,
		groups,
		words: found.words,
		options: flat,
		error,
		coming,
		pending,
		reposPending,
		none,
	};
}

/**
 * Rows that come in for the same text (a pending group filling in above)
 * keep the highlight on its option, never on whatever moved under it.
 * Before paint, so Enter never sees the moved index.
 */
export function useKeepHighlight(
	q: string,
	search: Pick<PrSearch, "options" | "coming">,
	keys: { current: number; setActive: (i: number) => void },
) {
	const { options, coming } = search;
	const { current } = keys;
	const sig = options.map(optionKey).join("\n");
	const seen = useRef<{ q: string; sig: string; key: string | null }>({
		q: "",
		sig: "",
		key: null,
	});
	useLayoutEffect(() => {
		const before = seen.current;
		if (before.q === q && before.sig !== sig && before.key !== null) {
			const i = options.findIndex((o) => optionKey(o) === before.key);
			if (i >= 0 && i !== current) {
				seen.current = { q, sig, key: before.key };
				keys.setActive(i);
				return;
			}
		}
		// An older text's answer (still shown) gives no key: the new text's
		// answer starts at its own first option.
		seen.current = { q, sig, key: coming ? null : optionKey(options[current]) };
	});
}
