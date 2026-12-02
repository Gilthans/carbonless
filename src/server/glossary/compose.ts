import { createHash } from "node:crypto";
import { monotonicFactory } from "ulid";
import type { AgentIdentity } from "../../shared/agent.js";
import {
	BOOK_LIMITS,
	type BookRef,
	type GlossaryEntry,
	type HiddenEntry,
	type UsedBook,
} from "../../shared/glossary.js";
import { isLowerUlid } from "../review/events.js";
import {
	type BookState,
	type BookStore,
	type BooksRead,
	UnknownBookError,
} from "./books.js";
import {
	byTerm,
	cleanEntry,
	type Folded,
	type GlossaryAuthor,
	GlossaryLimitError,
	type GlossaryStore,
	laterStamp,
	namesOf,
	type Stamp,
	type StoredEntry,
	UnknownGlossaryEntryError,
} from "./store.js";

/**
 * A review's glossary as the reviewer sees it (CAR-377): This review's
 * own entries (the review's glossary ref) plus every book the review uses,
 * merged by entry id, with clash precedence (This review, then books in
 * the order added) and the 2,000-entry cap. Every edit fans out to each
 * ref that holds the entry, books this review doesn't use included. See
 * docs/review-data-storage.md ("Books").
 */

/** This review's pseudo-book id. */
export const REVIEW_BOOK = "review";
export const THIS_REVIEW: BookRef = { id: REVIEW_BOOK, name: "This review" };

export interface ComposedGlossary {
	entries: GlossaryEntry[];
	/** The used books, in precedence order, without This review. */
	books: UsedBook[];
	hidden: HiddenEntry[];
	revision: string;
}

interface Merged {
	entry: StoredEntry;
	stamp: Stamp;
	agent: AgentIdentity | undefined;
	/** The first source (0: This review) that holds it: its precedence. */
	rank: number;
}

/** What a write needs: the refs read, merged. */
interface State {
	review: Folded;
	books: BooksRead;
	merged: Map<string, Merged>;
	composed: ComposedGlossary;
	/** Entries in the composition (shown, hidden): the cap counts these. */
	total: number;
}

const nextUlid = monotonicFactory();

/** The revision: This review's tip alone with no books, else a digest of every tip read. */
function revisionOf(
	reviewTip: string,
	used: readonly string[],
	tips: ReadonlyMap<string, string>,
): string {
	if (used.length === 0) return reviewTip;
	const hash = createHash("sha256");
	hash.update(reviewTip);
	for (const id of used) hash.update(`\n${id} ${tips.get(id) ?? "-"}`);
	return hash.digest("hex");
}

export class ReviewGlossary {
	constructor(
		/** This review's own ref. */
		readonly review: GlossaryStore,
		readonly bookStore: BookStore,
		private readonly slug: string,
	) {}

	/** The composed glossary: GET /glossary's answer. */
	async read(): Promise<ComposedGlossary> {
		return (await this.#state()).composed;
	}

	/**
	 * The revision only (the agent status's `glossaryRev`): This review's
	 * tip and each used book's, so an edit from another review reaches an
	 * open page on its next poll. One tip read and one for-each-ref.
	 */
	async revision(): Promise<string> {
		const { folded, tip } = await this.review.readFolded();
		const tips = await this.bookStore.tips(folded.books);
		return revisionOf(tip, folded.books, tips);
	}

	async #state(): Promise<State> {
		const first = await this.review.readFolded();
		// Tips before contents: a write between them moves the next poll's
		// revision, never hides itself behind this one.
		const tips = await this.bookStore.tips(first.folded.books);
		const books = await this.bookStore.read();
		const { folded: review, tip } = first;
		const sources: { id: string; folded: Folded }[] = [
			{ id: REVIEW_BOOK, folded: review },
		];
		const used: UsedBook[] = [];
		for (const id of review.books) {
			const book = books.all.get(id);
			if (book instanceof Error) {
				used.push({
					id,
					name: this.bookStore.lastName(id) ?? "Book",
					count: 0,
					state: "error",
				});
				continue;
			}
			// No ref, deleted, or dropped on read: absent from the review.
			const live = books.live.get(id);
			if (!book || !live) continue;
			sources.push({ id, folded: live.folded });
			used.push({
				id,
				name: live.name,
				count: live.folded.live.size,
				state: "ok",
			});
		}
		const merged = new Map<string, Merged>();
		sources.forEach((source, rank) => {
			for (const [id, entry] of source.folded.live) {
				const stamp = source.folded.stamps.get(id) ?? { ts: 0, id: "" };
				const agent = source.folded.agents.get(id);
				const seen = merged.get(id);
				if (!seen) merged.set(id, { entry, stamp, agent, rank });
				else if (laterStamp(stamp, seen.stamp))
					merged.set(id, { entry, stamp, agent, rank: seen.rank });
			}
		});
		// An entry's chips: This review, the used books in order, then the
		// other live books that hold it, by name.
		const rankOf = new Map(sources.map((s, i) => [s.id, i]));
		const refsOf = (id: string): BookRef[] => {
			const out: BookRef[] = review.live.has(id) ? [THIS_REVIEW] : [];
			const held = (books.holders.get(id) ?? [])
				.map((b) => books.live.get(b))
				.filter((b) => b !== undefined)
				.sort(
					(a, b) =>
						(rankOf.get(a.id) ?? sources.length) -
							(rankOf.get(b.id) ?? sources.length) ||
						a.name.localeCompare(b.name),
				);
			for (const b of held) out.push({ id: b.id, name: b.name });
			return out;
		};
		const ordered = [...merged.values()].sort(
			(a, b) => a.rank - b.rank || byTerm(a.entry, b.entry),
		);
		const claimed = new Map<string, string>();
		const entries: GlossaryEntry[] = [];
		const hidden: HiddenEntry[] = [];
		const dropped = new Map<string, number>();
		let total = 0;
		for (const m of ordered) {
			const source = sources[m.rank]?.id ?? REVIEW_BOOK;
			if (total >= BOOK_LIMITS.perReview) {
				dropped.set(source, (dropped.get(source) ?? 0) + 1);
				merged.delete(m.entry.id);
				continue;
			}
			total++;
			const entry: GlossaryEntry = { ...m.entry, books: refsOf(m.entry.id) };
			const names = namesOf(m.entry);
			const winner = names
				.map((n) => claimed.get(n))
				.find((w) => w !== undefined);
			if (winner !== undefined) {
				hidden.push({ ...entry, behind: winner });
				continue;
			}
			for (const n of names) claimed.set(n, m.entry.id);
			entries.push(entry);
		}
		for (const book of used) {
			const n = dropped.get(book.id);
			if (n) book.dropped = n;
		}
		return {
			review,
			books,
			merged,
			total,
			composed: {
				entries: entries.sort(byTerm),
				books: used,
				hidden: hidden.sort(byTerm),
				revision: revisionOf(tip, review.books, tips),
			},
		};
	}

	/** Where entry `id` is live: This review, and every book (deleted ones too). */
	#holders(state: State, id: string): string[] {
		return [
			...(state.review.live.has(id) ? [REVIEW_BOOK] : []),
			...(state.books.holders.get(id) ?? []),
		];
	}

	/** The live books among `ids`. */
	#liveBooks(state: State, ids: readonly string[]): string[] {
		return ids.filter((b) => state.books.live.has(b));
	}

	/**
	 * The entry as its holders have it, the latest edit winning (books the
	 * review doesn't use included), and its agent; undefined when no ref
	 * has it live.
	 */
	#current(
		state: State,
		id: string,
	): { entry: StoredEntry; agent: AgentIdentity | undefined } | undefined {
		let best:
			| { entry: StoredEntry; agent?: AgentIdentity; stamp: Stamp }
			| undefined;
		const consider = (folded: Folded) => {
			const entry = folded.live.get(id);
			if (!entry) return;
			const stamp = folded.stamps.get(id) ?? { ts: 0, id: "" };
			if (!best || laterStamp(stamp, best.stamp))
				best = { entry, agent: folded.agents.get(id), stamp };
		};
		consider(state.review);
		for (const b of state.books.holders.get(id) ?? []) {
			const book = state.books.all.get(b);
			if (book && !(book instanceof Error)) consider(book.folded);
		}
		const found = best as
			| { entry: StoredEntry; agent?: AgentIdentity; stamp: Stamp }
			| undefined;
		return found ? { entry: found.entry, agent: found.agent } : undefined;
	}

	/** `ids` checked: This review or live books (else UnknownBookError); This review only alone. */
	#targets(state: State, ids: readonly string[]): string[] {
		const out: string[] = [];
		for (const id of ids) {
			if (id !== REVIEW_BOOK && !state.books.live.has(id))
				throw new UnknownBookError(id);
			if (!out.includes(id)) out.push(id);
		}
		const books = out.filter((id) => id !== REVIEW_BOOK);
		return books.length > 0 ? books : [REVIEW_BOOK];
	}

	#store(target: string): Promise<GlossaryStore> {
		return target === REVIEW_BOOK
			? Promise.resolve(this.review)
			: this.bookStore.glossary(target, this.slug);
	}

	/** The books among `targets` this review doesn't use yet, now used (in order). */
	async #use(state: State, targets: readonly string[], by: GlossaryAuthor) {
		for (const t of targets) {
			if (t === REVIEW_BOOK || state.review.books.includes(t)) continue;
			if (!state.books.live.has(t)) continue;
			await this.review.addBook(t, by);
		}
	}

	/** Entry `id` as the composition now shows it (hidden ones too). */
	async #entry(id: string, fallback: StoredEntry): Promise<GlossaryEntry> {
		const { entries, hidden } = await this.read();
		const found =
			entries.find((e) => e.id === id) ?? hidden.find((e) => e.id === id);
		if (!found) return { ...fallback, books: [] };
		if ("behind" in found) {
			const { behind: _behind, ...entry } = found;
			return entry;
		}
		return found;
	}

	#refuseOverCap(state: State, adding: number): void {
		if (state.total + adding > BOOK_LIMITS.perReview)
			throw new GlossaryLimitError(
				`this review's glossary would have ${state.total + adding} entries; the limit is ${BOOK_LIMITS.perReview}`,
			);
	}

	/**
	 * Adds an entry or sets one's content (`id`), as GlossaryStore.define,
	 * across books. `books` (ids; "review" is This review): a new entry goes
	 * there (else to This review); an existing one ends up in exactly
	 * those (else keeps its own); a book the review doesn't use is added
	 * to it. With `restore`, the entry comes back in `books` (This review
	 * without). An unknown book is UnknownBookError.
	 */
	async define(
		input: {
			id?: string;
			term: string;
			synonyms: string[];
			definition: string;
			clientId?: string;
			restore?: boolean;
			books?: string[];
		},
		by: GlossaryAuthor,
	): Promise<GlossaryEntry> {
		const { books, ...rest } = input;
		const state = await this.#state();
		const targets = books ? this.#targets(state, books) : undefined;
		const reviewOnly =
			targets === undefined ||
			(targets.length === 1 && targets[0] === REVIEW_BOOK);
		if (input.restore) {
			const ts = targets ?? [REVIEW_BOOK];
			let back: StoredEntry | undefined;
			for (const t of ts) back = await (await this.#store(t)).define(rest, by);
			await this.#use(state, ts, by);
			if (!back) throw new UnknownGlossaryEntryError(input.id ?? "");
			return this.#entry(back.id, back);
		}
		if (input.id === undefined) {
			const resent =
				input.clientId !== undefined
					? await this.#resentId(targets ?? [REVIEW_BOOK], input.clientId)
					: undefined;
			if (resent === undefined) this.#refuseOverCap(state, 1);
			if (reviewOnly && resent === undefined) {
				const e = await this.review.define(rest, by);
				return this.#entry(e.id, e);
			}
			const id = resent ?? nextUlid().toLowerCase();
			return this.#write(state, id, rest, targets ?? [REVIEW_BOOK], by, true);
		}
		const holders = this.#holders(state, input.id);
		// Today's case: an entry only This review holds (or held), and no books asked.
		const onlyReview =
			holders.every((h) => h === REVIEW_BOOK) &&
			(holders.length > 0 || state.review.known.has(input.id));
		if (onlyReview && reviewOnly) {
			const e = await this.review.define(rest, by);
			return this.#entry(e.id, e);
		}
		// Without books: every ref holding it (deleted books too, so an
		// Undo of their delete shows the edit).
		let ts = targets ?? holders;
		if (ts.length === 0) {
			// Deleted everywhere: back where a ref knows it.
			const knew = [...state.books.live.values()]
				.filter((b) => b.folded.known.has(input.id ?? ""))
				.map((b) => b.id);
			if (knew.length === 0) throw new UnknownGlossaryEntryError(input.id);
			ts = knew;
		}
		return this.#write(state, input.id, rest, ts, by, false);
	}

	/** The entry a human write with `clientId` already made in one of `targets`. */
	async #resentId(
		targets: readonly string[],
		clientId: string,
	): Promise<string | undefined> {
		for (const t of targets) {
			const id = (await this.#store(t)).entryOfClientId(clientId);
			if (id !== undefined) return id;
		}
		return undefined;
	}

	/**
	 * Writes entry `id`'s new content to every ref of `targets`, then takes
	 * it out of every other ref holding it (a move shows twice on a failure
	 * in between, never zero times), then uses the target books here.
	 */
	async #write(
		state: State,
		id: string,
		input: {
			term: string;
			synonyms: string[];
			definition: string;
			clientId?: string;
		},
		targets: readonly string[],
		by: GlossaryAuthor,
		fresh: boolean,
	): Promise<GlossaryEntry> {
		if (!isLowerUlid(id)) throw new UnknownGlossaryEntryError(id);
		const content = cleanEntry(input);
		const entry: StoredEntry = { id, ...content, by: by.kind };
		const agent = by.kind === "ai" ? by.agent : undefined;
		for (const t of targets)
			await (await this.#store(t)).adopt(entry, agent, by, input.clientId);
		if (!fresh) await this.#takeOut(state, id, targets, by);
		await this.#use(state, targets, by);
		return this.#entry(id, entry);
	}

	/** Deletes entry `id` from every ref holding it but `keep`. */
	async #takeOut(
		state: State,
		id: string,
		keep: readonly string[],
		by: GlossaryAuthor,
	): Promise<void> {
		for (const h of this.#holders(state, id)) {
			if (keep.includes(h)) continue;
			await (await this.#store(h)).delete(id, by);
		}
	}

	/** Puts the entry, as it is, in exactly `targets`: a file or unfile. */
	async #place(
		state: State,
		id: string,
		targets: readonly string[],
		by: GlossaryAuthor,
	): Promise<GlossaryEntry> {
		const current = this.#current(state, id);
		if (!current) throw new UnknownGlossaryEntryError(id);
		for (const t of targets)
			await (await this.#store(t)).adopt(current.entry, current.agent, by);
		await this.#takeOut(state, id, targets, by);
		await this.#use(state, targets, by);
		return this.#entry(id, current.entry);
	}

	/** Puts entry `id` in book `book` too (out of This review: a move); "review" moves it back. */
	async file(
		id: string,
		book: string,
		by: GlossaryAuthor,
	): Promise<GlossaryEntry> {
		const state = await this.#state();
		const [target] = this.#targets(state, [book]);
		if (!this.#current(state, id)) throw new UnknownGlossaryEntryError(id);
		const targets =
			target === REVIEW_BOOK
				? [REVIEW_BOOK]
				: [
						...this.#liveBooks(state, state.books.holders.get(id) ?? []),
						target as string,
					].filter((b, i, all) => all.indexOf(b) === i);
		return this.#place(state, id, targets, by);
	}

	/** Takes entry `id` out of book `book`; out of its last book it goes back to This review. */
	async unfile(
		id: string,
		book: string,
		by: GlossaryAuthor,
	): Promise<GlossaryEntry> {
		const state = await this.#state();
		const current = this.#current(state, id);
		if (!current) throw new UnknownGlossaryEntryError(id);
		const inBooks = this.#liveBooks(state, state.books.holders.get(id) ?? []);
		const holds =
			book === REVIEW_BOOK ? state.review.live.has(id) : inBooks.includes(book);
		if (!holds) return this.#entry(id, current.entry);
		const left = inBooks.filter((b) => b !== book);
		return this.#place(state, id, left.length > 0 ? left : [REVIEW_BOOK], by);
	}

	/** Adds a synonym in every ref holding the entry. */
	async addSynonym(
		id: string,
		synonym: string,
		clientId?: string,
	): Promise<GlossaryEntry> {
		return this.#fanOut(id, (store) => store.addSynonym(id, synonym, clientId));
	}

	/** Removes a synonym in every ref holding the entry. */
	async removeSynonym(
		id: string,
		synonym: string,
		clientId?: string,
	): Promise<GlossaryEntry> {
		return this.#fanOut(id, (store) =>
			store.removeSynonym(id, synonym, clientId),
		);
	}

	async #fanOut(
		id: string,
		write: (store: GlossaryStore) => Promise<StoredEntry>,
	): Promise<GlossaryEntry> {
		const state = await this.#state();
		const holders = this.#holders(state, id);
		if (holders.length === 0) throw new UnknownGlossaryEntryError(id);
		let last: StoredEntry | undefined;
		for (const h of holders) last = await write(await this.#store(h));
		return this.#entry(id, last as StoredEntry);
	}

	/**
	 * Deletes the entry from every ref holding it, so from every review
	 * using those books (the reviewer's Undo restores it to the same
	 * books). An id no ref ever held is UnknownGlossaryEntryError; one
	 * already deleted writes nothing.
	 */
	async delete(id: string, by: GlossaryAuthor): Promise<void> {
		const state = await this.#state();
		const holders = this.#holders(state, id);
		if (holders.length === 0) {
			if (
				[...state.books.all.values()].some(
					(b) => !(b instanceof Error) && b.folded.known.has(id),
				)
			)
				return;
			await this.review.delete(id, by);
			return;
		}
		for (const h of holders) await (await this.#store(h)).delete(id, by);
	}

	/**
	 * The review uses book `book` from now on, last in precedence. Refused
	 * (GlossaryLimitError) when its entries would take the review past
	 * 2,000; an unknown book is UnknownBookError.
	 */
	async addBook(book: string, by: GlossaryAuthor): Promise<void> {
		const state = await this.#state();
		const live = state.books.live.get(book);
		if (!live) throw new UnknownBookError(book);
		if (state.review.books.includes(book)) return;
		let adding = 0;
		for (const id of live.folded.live.keys())
			if (!state.merged.has(id)) adding++;
		this.#refuseOverCap(state, adding);
		await this.review.addBook(book, by);
	}

	/** A new book named `name` (BookStore.create), used by this review. */
	async createBook(name: string, by: GlossaryAuthor): Promise<BookState> {
		const book = await this.bookStore.create(name, by, this.slug);
		await this.addBook(book.id, by);
		return book;
	}

	/** The review stops using book `book`; nothing is deleted. */
	async removeBook(book: string, by: GlossaryAuthor): Promise<void> {
		if (!isLowerUlid(book)) throw new UnknownBookError(book);
		await this.review.removeBook(book, by);
	}

	/** The ids of the books this review uses, in order (deleted ones included). */
	async usedBooks(): Promise<string[]> {
		return (await this.review.readFolded()).folded.books;
	}
}
