/**
 * The reviewer's personal glossary over HTTP (CAR-335): one query for the
 * folded entries, and the writes (define, add or remove a synonym,
 * delete), each setting the query from the server's answer. The agent's
 * writes reach an open page through `glossaryRev` on the polled agent
 * status (AgentChip's useAgentSync invalidates GLOSSARY_KEY).
 */
import {
	queryOptions,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { GlossaryEntry } from "../../shared/glossary";
import { fetchJson, overviewQuery, reviewApiPath } from "../api";
import { newClientId } from "../threads/newThreads";

export interface GlossaryAnswer {
	entries: GlossaryEntry[];
	revision: string;
}

/** The glossary's key: apart from `["agent"]` (the agent's invalidations never reach it). */
export const GLOSSARY_KEY = ["glossary"] as const;

const path = (rest = "") => reviewApiPath(`/api/glossary${rest}`);

const json = (method: string, body?: unknown): RequestInit => ({
	method,
	headers: body === undefined ? {} : { "content-type": "application/json" },
	body: body === undefined ? undefined : JSON.stringify(body),
});

/** Read when the review opens and whenever its revision moves; never polled itself. */
const glossaryQuery = queryOptions({
	queryKey: GLOSSARY_KEY,
	queryFn: () => fetchJson<GlossaryAnswer>(path()),
	staleTime: Number.POSITIVE_INFINITY,
	refetchOnWindowFocus: false,
	retry: false,
	// A failed read stays failed until Retry: a pane mounting (the error's
	// own Retry among them) never reads again by itself.
	retryOnMount: false,
});

/**
 * Whether this review has a glossary: a session that writes (not
 * --viewer, not --as-of), once the overview says so.
 */
export function useGlossaryOn(): boolean {
	return useQuery({ ...overviewQuery, enabled: false }).data?.writes === "on";
}

/** The entries (A–Z), while loading `isPending`; never asked without a glossary. */
export function useGlossary(): {
	entries?: GlossaryEntry[];
	isPending: boolean;
	isError: boolean;
	/** A read under way (a Retry after a failed one, say). */
	isFetching: boolean;
	refetch: () => void;
} {
	const on = useGlossaryOn();
	const q = useQuery({ ...glossaryQuery, enabled: on });
	return {
		entries: q.data?.entries,
		isPending: q.isPending,
		isError: q.isError,
		isFetching: q.isFetching,
		refetch: () => void q.refetch(),
	};
}

/** A–Z by term, ignoring case: the server's fold order. */
const byTerm = (a: GlossaryEntry, b: GlossaryEntry) =>
	a.term.localeCompare(b.term, undefined, { sensitivity: "base" });

/** The answer with `entry` in it (replacing its old version), still A–Z. */
function withEntry(
	data: GlossaryAnswer | undefined,
	entry: GlossaryEntry,
): GlossaryAnswer {
	const rest = (data?.entries ?? []).filter((e) => e.id !== entry.id);
	return {
		revision: data?.revision ?? "",
		entries: [...rest, entry].sort(byTerm),
	};
}

/** Sets an entry the server answered into the query. */
function useSetEntry() {
	const client = useQueryClient();
	return (entry: GlossaryEntry) =>
		client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, (d) =>
			withEntry(d, entry),
		);
}

export interface DefineInput {
	id?: string;
	term: string;
	synonyms: string[];
	definition: string;
	/** Undo of a delete: back as it was, its author kept (the server's 400 unless deleted). */
	restore?: boolean;
}

/** Adds an entry, updates one by id, or brings a deleted one back (Undo). */
export function useDefine() {
	const set = useSetEntry();
	return useMutation({
		mutationFn: (input: DefineInput) =>
			fetchJson<GlossaryEntry>(
				path(),
				json("POST", { ...input, clientId: newClientId() }),
			),
		onSuccess: set,
	});
}

export function useAddSynonym() {
	const set = useSetEntry();
	return useMutation({
		mutationFn: (v: { id: string; synonym: string }) =>
			fetchJson<GlossaryEntry>(
				path(`/${encodeURIComponent(v.id)}/synonyms`),
				json("POST", { synonym: v.synonym, clientId: newClientId() }),
			),
		onSuccess: set,
	});
}

export function useRemoveSynonym() {
	const set = useSetEntry();
	return useMutation({
		mutationFn: (v: { id: string; synonym: string }) =>
			fetchJson<GlossaryEntry>(
				path(
					`/${encodeURIComponent(v.id)}/synonyms/${encodeURIComponent(v.synonym)}`,
				),
				json("DELETE"),
			),
		onSuccess: set,
	});
}

export function useDeleteEntry() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (id: string) =>
			fetchJson<null>(path(`/${encodeURIComponent(id)}`), json("DELETE")),
		onSuccess: (_, id) =>
			client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, (d) =>
				d ? { ...d, entries: d.entries.filter((e) => e.id !== id) } : d,
			),
	});
}
