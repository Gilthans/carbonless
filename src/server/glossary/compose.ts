import { createHash } from "node:crypto";
import { monotonicFactory } from "ulid";
import type { AgentIdentity } from "../../shared/agent.js";
import {
	BOOK_LIMITS,
	type BookRef,
	GLOSSARY_LIMITS,
	type GlossaryEntry,
	type HiddenEntry,
	normalizeTerm,
	type UsedBook,
} from "../../shared/glossary.js";
import { cleanName } from "../../shared/text.js";
import { isLowerUlid } from "../review/events.js";
import {
	type BookState,
	type BookStore,
	type BooksRead,
	BooksUnavailableError,
	UnknownBookError,
} from "./books.js";
import {
	byTerm,
	claimed,
	cleanEntry,
	collide,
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
	/** The books repo couldn't be read: its books show failed, writes refuse. */
	booksError?: Error;
}

const NO_BOOKS: BooksRead = {
	all: new Map(),
	live: new Map(),
	holders: new Map(),
};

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
		return (await this.#state(false)).composed;
	}

	/**
	 * The revision only (the agent status's `glossaryRev`): This review's
	 * tip and each used book's, so an edit from another review reaches an
	 * open page on its next poll. One tip read and one for-each-ref.
	 */
	async revision(): Promise<string> {
		const { folded, tip } = await this.review.readFolded();
		if (folded.books.length === 0) return tip;
		const tips = await this.bookStore.tips(folded.books);
		return revisionOf(tip, folded.books, tips);
	}

	/**
	 * The refs read and merged. A review that uses no book never touches
	 * the books repo to read (`forWrite`: a write needs the entry → books
	 * index). A books repo that can't be read leaves the review's own
	 * entries, and shows each used book as failed.
	 */
	async #state(forWrite: boolean): Promise<State> {
		const first = await this.review.readFolded();
		let tips = new Map<string, string>();
		let books = NO_BOOKS;
		let booksError: Error | undefined;
		if (forWrite || first.folded.books.length > 0) {
			try {
				// Tips before contents: a write between them moves the next
				// poll's revision, never hides itself behind this one.
				tips = await this.bookStore.tips(first.folded.books);
				books = await this.bookStore.read();
			} catch (error) {
				booksError = error instanceof Error ? error : new Error(String(error));
				books = NO_BOOKS;
			}
		}
		const { folded: review, tip } = first;
		const sources: { id: string; folded: Folded }[] = [
			{ id: REVIEW_BOOK, folded: review },
		];
		const used: UsedBook[] = [];
		for (const id of review.books) {
			const book = booksError ?? books.all.get(id);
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
			...(booksError ? { booksError } : {}),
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

	/** Ref `target`'s fold as read: This review's, or a book's (undefined: unreadable). */
	#folded(state: State, target: string): Folded | undefined {
		if (target === REVIEW_BOOK) return state.review;
		const book = state.books.all.get(target);
		return book && !(book instanceof Error) ? book.folded : undefined;
	}

	/** A write that needs the books: refused when the books repo couldn't be read. */
	#needBooks(state: State): void {
		if (state.booksError) throw new BooksUnavailableError(state.booksError);
	}

	/**
	 * With the books repo unreadable, an entry This review holds is still
	 * edited there (its copies in books, if a failed move left any, heal on
	 * read). Anything else needs the books.
	 */
	#reviewOnlyWhileBroken(state: State, id: string): boolean {
		if (!state.booksError) return false;
		if (state.review.live.has(id)) return true;
		this.#needBooks(state);
		return false;
	}

	/**
	 * Before anything is written: every ref of `targets` takes the entry
	 * (its 500 entries, no other entry's name there), and the books of
	 * `use` the review doesn't use yet fit its 2,000 (with the entry when
	 * `fresh`). So a refusal writes nothing, and only a transient failure
	 * can leave the refs apart (which a read heals).
	 */
	#check(
		state: State,
		entry: { id: string; term: string; synonyms: string[] },
		targets: readonly string[],
		use: readonly string[],
		fresh: boolean,
	): void {
		for (const t of targets) {
			const folded = this.#folded(state, t);
			if (!folded) continue;
			if (
				!folded.live.has(entry.id) &&
				folded.live.size >= GLOSSARY_LIMITS.entries
			)
				throw new GlossaryLimitError(
					`the glossary has ${folded.live.size} entries; the limit is ${GLOSSARY_LIMITS.entries}`,
				);
			const other = collide([...folded.live.values()], entry);
			if (other) throw new GlossaryLimitError(claimed(other));
		}
		const coming = new Set<string>();
		if (fresh && !state.merged.has(entry.id)) coming.add(entry.id);
		for (const b of this.#newUses(state, use)) {
			for (const id of state.books.live.get(b)?.folded.live.keys() ?? [])
				if (!state.merged.has(id)) coming.add(id);
		}
		if (coming.size > 0) this.#refuseOverCap(state, coming.size);
	}

	/** The live books of `use` this review doesn't use yet, in order. */
	#newUses(state: State, use: readonly string[]): string[] {
		return use.filter(
			(b, i) =>
				b !== REVIEW_BOOK &&
				use.indexOf(b) === i &&
				state.books.live.has(b) &&
				!state.review.books.includes(b),
		);
	}

	/**
	 * The books the caller named (`use`), used by this review from now on:
	 * before the entry is written there, so a failure after never leaves it
	 * where this review can't see it. Never the entry's other books.
	 */
	async #addUses(state: State, use: readonly string[], by: GlossaryAuthor) {
		for (const b of this.#newUses(state, use)) await this.review.addBook(b, by);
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

	/** A write that touched the books repo landed: its upkeep (BookStore.written). */
	#wrote(targets: readonly string[]): void {
		if (targets.some((t) => t !== REVIEW_BOOK)) this.bookStore.written();
	}

	/**
	 * Adds an entry or sets one's content (`id`), as GlossaryStore.define,
	 * across books. `books` (ids; "review" is This review): a new entry goes
	 * there (else to This review); an existing one ends up in exactly
	 * those (else keeps its own); a book named here that the review doesn't
	 * use is added to it (within its 2,000). With `restore`, the entry
	 * comes back in `books` (This review without), and no book is added
	 * to the review. An unknown book is
	 * UnknownBookError.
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
		const state = await this.#state(true);
		if (books) this.#needBooks(state);
		const targets = books ? this.#targets(state, books) : undefined;
		const use = targets ?? [];
		const reviewOnly =
			targets === undefined ||
			(targets.length === 1 && targets[0] === REVIEW_BOOK);
		if (input.restore) {
			const ts = targets ?? [REVIEW_BOOK];
			if (input.id === undefined) throw new UnknownGlossaryEntryError("");
			// An Undo brings it back to the same books, and adds none to this
			// review: it counts against the 2,000 only where it shows here.
			const shows = ts.some(
				(t) => t === REVIEW_BOOK || state.review.books.includes(t),
			);
			this.#check(state, { ...cleanEntry(rest), id: input.id }, ts, [], shows);
			let back: StoredEntry | undefined;
			for (const t of ts) back = await (await this.#store(t)).define(rest, by);
			this.#wrote(ts);
			if (!back) throw new UnknownGlossaryEntryError(input.id);
			return this.#entry(back.id, back);
		}
		if (input.id === undefined) {
			const resent =
				input.clientId !== undefined
					? await this.#resentId(targets ?? [REVIEW_BOOK], input.clientId)
					: undefined;
			if (reviewOnly && resent === undefined) {
				this.#refuseOverCap(state, 1);
				const e = await this.review.define(rest, by);
				return this.#entry(e.id, e);
			}
			const id = resent ?? nextUlid().toLowerCase();
			return this.#write(state, id, rest, targets ?? [REVIEW_BOOK], by, {
				fresh: resent === undefined,
				use,
			});
		}
		if (!books && this.#reviewOnlyWhileBroken(state, input.id)) {
			const e = await this.review.define(rest, by);
			return this.#entry(e.id, e);
		}
		this.#needBooks(state);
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
		return this.#write(state, input.id, rest, ts, by, { fresh: false, use });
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
	 * it out of every other live ref holding it: checked first, the named
	 * books (`use`) added to the review next, the new place written before
	 * the old is deleted, so a failure in between shows it twice, never
	 * zero times.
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
		{ fresh, use }: { fresh: boolean; use: readonly string[] },
	): Promise<GlossaryEntry> {
		if (!isLowerUlid(id)) throw new UnknownGlossaryEntryError(id);
		const content = cleanEntry(input);
		const entry: StoredEntry = { id, ...content, by: by.kind };
		const agent = by.kind === "ai" ? by.agent : undefined;
		this.#check(state, entry, targets, use, fresh);
		await this.#addUses(state, use, by);
		for (const t of targets)
			await (await this.#store(t)).adopt(entry, agent, by, input.clientId);
		if (!fresh) await this.#takeOut(state, id, targets, by);
		this.#wrote([...targets, ...this.#holders(state, id)]);
		return this.#entry(id, entry);
	}

	/**
	 * Deletes entry `id` from every ref holding it but `keep`: This review
	 * and live books. A deleted book keeps its copy, so its Undo brings the
	 * entry back with it.
	 */
	async #takeOut(
		state: State,
		id: string,
		keep: readonly string[],
		by: GlossaryAuthor,
	): Promise<void> {
		for (const h of this.#holders(state, id)) {
			if (keep.includes(h)) continue;
			if (h !== REVIEW_BOOK && !state.books.live.has(h)) continue;
			await (await this.#store(h)).delete(id, by);
		}
	}

	/** Puts the entry, as it is, in exactly `targets`: a file or unfile. */
	async #place(
		state: State,
		id: string,
		targets: readonly string[],
		by: GlossaryAuthor,
		use: readonly string[],
	): Promise<GlossaryEntry> {
		const current = this.#current(state, id);
		if (!current) throw new UnknownGlossaryEntryError(id);
		// `fresh`: counted when this review doesn't show it yet (filed by id
		// from a book it doesn't use).
		this.#check(state, current.entry, targets, use, true);
		await this.#addUses(state, use, by);
		for (const t of targets)
			await (await this.#store(t)).adopt(current.entry, current.agent, by);
		await this.#takeOut(state, id, targets, by);
		this.#wrote([...targets, ...this.#holders(state, id)]);
		return this.#entry(id, current.entry);
	}

	/** Puts entry `id` in book `book` too (out of This review: a move); "review" moves it back. */
	async file(
		id: string,
		book: string,
		by: GlossaryAuthor,
	): Promise<GlossaryEntry> {
		const state = await this.#state(true);
		this.#needBooks(state);
		const [target] = this.#targets(state, [book]);
		if (!this.#current(state, id)) throw new UnknownGlossaryEntryError(id);
		const targets =
			target === REVIEW_BOOK
				? [REVIEW_BOOK]
				: [
						...this.#liveBooks(state, state.books.holders.get(id) ?? []),
						target as string,
					].filter((b, i, all) => all.indexOf(b) === i);
		return this.#place(state, id, targets, by, [target as string]);
	}

	/** Takes entry `id` out of book `book`; out of its last book it goes back to This review. */
	async unfile(
		id: string,
		book: string,
		by: GlossaryAuthor,
	): Promise<GlossaryEntry> {
		const state = await this.#state(true);
		this.#needBooks(state);
		const current = this.#current(state, id);
		if (!current) throw new UnknownGlossaryEntryError(id);
		const inBooks = this.#liveBooks(state, state.books.holders.get(id) ?? []);
		const holds =
			book === REVIEW_BOOK ? state.review.live.has(id) : inBooks.includes(book);
		if (!holds) return this.#entry(id, current.entry);
		const left = inBooks.filter((b) => b !== book);
		return this.#place(
			state,
			id,
			left.length > 0 ? left : [REVIEW_BOOK],
			by,
			[],
		);
	}

	/**
	 * Adds a synonym in every ref holding the entry; refused up front when
	 * any of them would refuse it (20 synonyms, another entry's name there).
	 */
	async addSynonym(
		id: string,
		synonym: string,
		clientId?: string,
	): Promise<GlossaryEntry> {
		return this.#fanOut(
			id,
			(store) => store.addSynonym(id, synonym, clientId),
			(state, holders) => {
				const s = cleanName(synonym);
				const key = normalizeTerm(s);
				for (const h of holders) {
					const folded = this.#folded(state, h);
					const current = folded?.live.get(id);
					if (!folded || !current) continue;
					if (namesOf(current).includes(key)) continue;
					if (current.synonyms.length >= GLOSSARY_LIMITS.synonyms)
						throw new GlossaryLimitError(
							`${current.synonyms.length + 1} synonyms; the limit is ${GLOSSARY_LIMITS.synonyms}`,
						);
					const other = collide([...folded.live.values()], {
						id,
						term: s,
						synonyms: [],
					});
					if (other) throw new GlossaryLimitError(claimed(other));
				}
			},
		);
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
		check?: (state: State, holders: readonly string[]) => void,
	): Promise<GlossaryEntry> {
		const state = await this.#state(true);
		const holders = this.#reviewOnlyWhileBroken(state, id)
			? [REVIEW_BOOK]
			: this.#holders(state, id);
		if (holders.length === 0) throw new UnknownGlossaryEntryError(id);
		check?.(state, holders);
		let last: StoredEntry | undefined;
		for (const h of holders) last = await write(await this.#store(h));
		this.#wrote(holders);
		return this.#entry(id, last as StoredEntry);
	}

	/**
	 * Deletes the entry from every ref holding it, so from every review
	 * using those books (the reviewer's Undo restores it to the same
	 * books). An id no ref ever held is UnknownGlossaryEntryError; one
	 * already deleted writes nothing.
	 */
	async delete(id: string, by: GlossaryAuthor): Promise<void> {
		const state = await this.#state(true);
		if (this.#reviewOnlyWhileBroken(state, id)) {
			await this.review.delete(id, by);
			return;
		}
		// Live refs only: a deleted book keeps its copy, so its Undo brings
		// the entry back with it (as file and unfile do).
		const holders = this.#holders(state, id).filter(
			(h) => h === REVIEW_BOOK || state.books.live.has(h),
		);
		if (this.#holders(state, id).length === 0) {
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
		this.#wrote(holders);
	}

	/**
	 * The review uses book `book` from now on, last in precedence. Refused
	 * (GlossaryLimitError) when its entries would take the review past
	 * 2,000; an unknown book is UnknownBookError. The check isn't
	 * compare-and-swap: two adds at once may pass 2,000 together, and the
	 * read then leaves the extras out (counted as `dropped`).
	 */
	async addBook(book: string, by: GlossaryAuthor): Promise<void> {
		const state = await this.#state(true);
		this.#needBooks(state);
		if (!state.books.live.has(book)) throw new UnknownBookError(book);
		this.#check(state, { id: "", term: "", synonyms: [] }, [], [book], false);
		await this.#addUses(state, [book], by);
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
		return [...(await this.review.readFolded()).folded.books];
	}
}
