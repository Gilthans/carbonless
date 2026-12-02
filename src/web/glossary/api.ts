/**
 * The reviewer's personal glossary over HTTP (CAR-335): one query for the
 * folded entries, and the writes (define, add or remove a synonym,
 * delete), each setting the query from the server's answer. The agent's
 * writes reach an open page through `glossaryRev` on the polled agent
 * status (AgentChip's useAgentSync invalidates GLOSSARY_KEY).
 *
 * Books (CAR-377): the answer is the server's composition of This review
 * and the books the review uses (`books`, in precedence order), with the
 * entries a clash hides (`hidden`). The reviewer's own books are their own
 * query, BOOKS_KEY, apart from any review's.
 */
import {
	queryOptions,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type {
	BookRef,
	GlossaryEntry,
	HiddenEntry,
	MyBook,
	UsedBook,
} from "../../shared/glossary";
import { boundReviewId, fetchJson, overviewQuery, reviewApiPath } from "../api";
import { newClientId } from "../threads/newThreads";

export interface GlossaryAnswer {
	entries: GlossaryEntry[];
	/** The books the review uses, in precedence order, without This review. */
	books?: UsedBook[];
	/** Entries a clash hides, each naming the winner (`behind`). */
	hidden?: HiddenEntry[];
	revision: string;
}

/** This review's pseudo-book id. */
export const REVIEW_BOOK = "review";
export const THIS_REVIEW: BookRef = { id: REVIEW_BOOK, name: "This review" };

/** Whether `entry` is in book `id`. */
export const inBook = (entry: GlossaryEntry, id: string): boolean =>
	entry.books.some((b) => b.id === id);

/** The books it's in other than This review. */
export const otherBooks = (entry: GlossaryEntry): BookRef[] =>
	entry.books.filter((b) => b.id !== REVIEW_BOOK);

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
	/** The used books (precedence order); undefined while loading. */
	books?: UsedBook[];
	/** Entries a clash hides; undefined while loading. */
	hidden?: HiddenEntry[];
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
		books: q.data ? (q.data.books ?? NO_BOOKS) : undefined,
		hidden: q.data ? (q.data.hidden ?? NO_HIDDEN) : undefined,
		isPending: q.isPending,
		isError: q.isError,
		isFetching: q.isFetching,
		refetch: () => void q.refetch(),
	};
}

const NO_BOOKS: UsedBook[] = [];
const NO_HIDDEN: HiddenEntry[] = [];

/** An entry by id, shown or hidden by a clash. */
export function findEntry(
	g: { entries?: GlossaryEntry[]; hidden?: HiddenEntry[] },
	id: string,
): GlossaryEntry | undefined {
	return (
		g.entries?.find((e) => e.id === id) ?? g.hidden?.find((e) => e.id === id)
	);
}

/** A–Z by term, ignoring case: the server's fold order. */
const byTerm = (a: GlossaryEntry, b: GlossaryEntry) =>
	a.term.localeCompare(b.term, undefined, { sensitivity: "base" });

/** The answer with `entry` in it (replacing its old version), still A–Z. */
function withEntry(
	data: GlossaryAnswer | undefined,
	entry: GlossaryEntry,
): GlossaryAnswer {
	// A hidden entry (opened from "Also in") stays hidden, updated.
	const hidden = data?.hidden?.find((e) => e.id === entry.id);
	if (data && hidden) {
		return {
			...data,
			hidden: data.hidden?.map((e) =>
				e.id === entry.id ? { ...entry, behind: hidden.behind } : e,
			),
		};
	}
	const rest = (data?.entries ?? []).filter((e) => e.id !== entry.id);
	return {
		...data,
		revision: data?.revision ?? "",
		entries: [...rest, entry].sort(byTerm),
	};
}

/**
 * Sets an entry the server answered into the query, then reads the
 * composition again when it may have changed: `recompose` (its books
 * changed), or a review that uses books (a rename, a synonym or a new
 * term can start or end a clash, so change which entry wins).
 */
function useSetEntry(recompose = false) {
	const client = useQueryClient();
	return (entry: GlossaryEntry) => {
		client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, (d) =>
			withEntry(d, entry),
		);
		const d = client.getQueryData<GlossaryAnswer>(GLOSSARY_KEY);
		if (
			recompose ||
			(d?.books?.length ?? 0) > 0 ||
			(d?.hidden?.length ?? 0) > 0
		)
			void recomposed(client);
	};
}

/** The review's glossary and the reviewer's books, read again after a book write. */
const recomposed = (client: ReturnType<typeof useQueryClient>) =>
	Promise.all([
		client.invalidateQueries({ queryKey: GLOSSARY_KEY, exact: true }),
		client.invalidateQueries({ queryKey: BOOKS_KEY }),
	]);

export interface DefineInput {
	id?: string;
	term: string;
	synonyms: string[];
	definition: string;
	/** Undo of a delete: back as it was, its author kept (the server's 400 unless deleted). */
	restore?: boolean;
	/** Book ids; none: a new entry goes to This review, an existing one keeps its books. */
	books?: string[];
}

/**
 * The `books` a define sends for an entry in `books`: none for This review
 * alone (the server's default), else the books' ids.
 */
export function bookIds(books: readonly BookRef[]): string[] | undefined {
	const ids = books.map((b) => b.id).filter((id) => id !== REVIEW_BOOK);
	return ids.length > 0 ? ids : undefined;
}

/** Adds an entry, updates one by id, or brings a deleted one back (Undo). */
export function useDefine() {
	const set = useSetEntry();
	const recompose = useSetEntry(true);
	return useMutation({
		mutationFn: (input: DefineInput) =>
			fetchJson<GlossaryEntry>(
				path(),
				json("POST", { ...input, clientId: newClientId() }),
			),
		// Into books (Add with books, an Undo to its books): they may have
		// been added to the review, and clashes may differ.
		onSuccess: (entry, input) =>
			(input.books || input.restore ? recompose : set)(entry),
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
		onSuccess: (_, id) => {
			client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, (d) =>
				d ? { ...d, entries: d.entries.filter((e) => e.id !== id) } : d,
			);
			// An entry it hid in a clash may show now.
			if (
				client
					.getQueryData<GlossaryAnswer>(GLOSSARY_KEY)
					?.hidden?.some((e) => e.behind === id || e.id === id)
			)
				void recomposed(client);
		},
	});
}

/**
 * Puts an entry in a book (out of This review, if it was there; a book
 * the review doesn't use yet is added to it); "review" moves it back to
 * This review, out of every book.
 */
export function useFileEntry() {
	const set = useSetEntry(true);
	return useMutation({
		mutationFn: (v: { id: string; book: string }) =>
			fetchJson<GlossaryEntry>(
				path(`/${encodeURIComponent(v.id)}/books`),
				json("POST", { book: v.book }),
			),
		onSuccess: (entry) => set(entry),
	});
}

/** Takes an entry out of a book (back to This review from its last). */
export function useUnfileEntry() {
	const set = useSetEntry(true);
	return useMutation({
		mutationFn: (v: { id: string; book: string }) =>
			fetchJson<GlossaryEntry>(
				path(
					`/${encodeURIComponent(v.id)}/books/${encodeURIComponent(v.book)}`,
				),
				json("DELETE"),
			),
		onSuccess: (entry) => set(entry),
	});
}

/** `POST <glossary>/books`: a book used in a review (this one, or `glossary` another's). */
const postUseBook = (glossary: string, book: string) =>
	fetchJson<null>(`${glossary}/books`, json("POST", { book }));

/** Adds one of the reviewer's books to this review. */
export function useAddBook() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (book: string) => postUseBook(path(), book),
		onSuccess: () => recomposed(client),
	});
}

/** Uses a book in another of the reviewer's reviews (nothing is copied). */
export function useBookInReview() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (v: { book: string; review: string }) =>
			postUseBook(`/api/r/${encodeURIComponent(v.review)}/glossary`, v.book),
		onSuccess: () => client.invalidateQueries({ queryKey: BOOKS_KEY }),
	});
}

/** Stops showing a book's terms in this review; nothing is deleted. */
export function useRemoveBook() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (book: string) =>
			fetchJson<null>(
				path(`/books/${encodeURIComponent(book)}`),
				json("DELETE"),
			),
		onSuccess: () => recomposed(client),
	});
}

/** The reviewer's books: their own key, read apart from any review's glossary. */
const BOOKS_KEY = ["books"] as const;

/** `GET /api/books`, newest used first; `used` relative to this review. */
export function useMyBooks(enabled = true) {
	const review = boundReviewId();
	return useQuery({
		queryKey: BOOKS_KEY,
		queryFn: () =>
			fetchJson<{ books: MyBook[] }>(
				review === null
					? "/api/books"
					: `/api/books?${new URLSearchParams({ review })}`,
			).then((a) => a.books),
		enabled,
		retry: false,
		refetchOnWindowFocus: false,
	});
}

/** Creates a book; with `use`, adds it to this review too. */
export function useCreateBook() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (v: { name: string; use?: boolean }) => {
			const review = v.use ? boundReviewId() : null;
			return fetchJson<MyBook>(
				"/api/books",
				json(
					"POST",
					review === null ? { name: v.name } : { name: v.name, review },
				),
			).then(async (book) => {
				// Unbound (component tests): added through the review's route.
				if (v.use && review === null) await postUseBook(path(), book.id);
				return book;
			});
		},
		onSuccess: (_, v) =>
			v.use
				? recomposed(client)
				: client.invalidateQueries({ queryKey: BOOKS_KEY }),
	});
}

export function useRenameBook() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (v: { book: string; name: string }) =>
			fetchJson<MyBook>(
				`/api/books/${encodeURIComponent(v.book)}`,
				json("PATCH", { name: v.name }),
			),
		onSuccess: () => recomposed(client),
	});
}

/** Deletes a book from every review; Undo is useRestoreBook. */
export function useDeleteBook() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (book: string) =>
			fetchJson<null>(`/api/books/${encodeURIComponent(book)}`, json("DELETE")),
		onSuccess: () => recomposed(client),
	});
}

export function useRestoreBook() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (book: string) =>
			fetchJson<null>(
				`/api/books/${encodeURIComponent(book)}/restore`,
				json("POST"),
			),
		onSuccess: () => recomposed(client),
	});
}
