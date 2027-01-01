import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { monotonicFactory } from "ulid";
import type { AgentIdentity } from "../../shared/agent.js";
import { BOOK_LIMITS } from "../../shared/glossary.js";
import { cleanName } from "../../shared/text.js";
import { stampAfter } from "../agent/store.js";
import { GitError, runGit } from "../git.js";
import {
	type BookEvent,
	type CrbEvent,
	isChaptersEvent,
	isLowerUlid,
	isTriageEvent,
	newEvent,
} from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import {
	type Folded,
	fold,
	type GlossaryAuthor,
	GlossaryLimitError,
	GlossaryStore,
} from "./store.js";

/**
 * The reviewer's glossary books (CAR-377): one private bare repo per user
 * (`booksRepoDir()`, outside every clone: books are the user's, not a
 * repo's), one ref per book, `refs/crb/books/<book-id>`, holding the
 * glossary's own events plus `book-named`, `book-deleted` and
 * `book-restored`. Never pushed or fetched: the repo has no remote. See
 * docs/review-data-storage.md ("Books").
 */

export const bookRef = (id: string): string => `refs/crb/books/${id}`;

/**
 * The books repo can't be read (the app answers 503 `books-unavailable`).
 * Its message never carries git's, which names local paths: that stays
 * in `cause`, for the server's log.
 */
export class BooksUnavailableError extends Error {
	constructor(cause?: unknown) {
		super("Your glossary books can't be read right now", { cause });
	}
}

/** A book id that names no live book (the app answers 400 `no-book`). */
export class UnknownBookError extends Error {
	constructor(readonly book: string) {
		super(`No book ${book}`);
	}
}

/** One book as its ref holds it. */
export interface BookState {
	id: string;
	name: string;
	deleted: boolean;
	/** The ref's tip. */
	tip: string;
	/** Its glossary events' fold: entries are `folded.live`. */
	folded: Folded;
	/** The latest event's time (ms). */
	lastTs: number;
}

/** What the store read: every book with a ref, or the Error its read gave. */
export interface BooksRead {
	/** Every book whose ref was read, by id (deleted and dropped ones too). */
	all: Map<string, BookState | Error>;
	/** The live books: not deleted, within the name and count rules. Oldest first. */
	live: Map<string, BookState>;
	/** Entry id → the ids of every book (any state) where it is live. */
	holders: Map<string, string[]>;
}

/** How book names compare: case, width and runs of spaces don't count. */
export const bookKey = (name: string): string =>
	name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** Names the pseudo-book This review answers to (MCP resolves them to it). */
const RESERVED = new Set(["review", "this review"]);

/** Why `name` (already cleaned) can't be a book's name, or null. */
function bookNameProblem(name: string): string | null {
	if (RESERVED.has(bookKey(name)))
		return `"${name}" is This review's name; pick another`;
	if (name.length === 0)
		return `book name is empty; it must be 1–${BOOK_LIMITS.name} characters`;
	if (name.length > BOOK_LIMITS.name)
		return `book name is ${name.length} characters; the limit is ${BOOK_LIMITS.name}`;
	return null;
}

const isBookEvent = (e: CrbEvent): e is BookEvent =>
	e.type === "book-named" ||
	e.type === "book-deleted" ||
	e.type === "book-restored";

const order = (a: CrbEvent, b: CrbEvent) =>
	a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A book's name and deleted state, null before its first `book-named`. */
function foldBook(
	events: readonly CrbEvent[],
): { name: string; deleted: boolean; lastTs: number } | null {
	const seen = new Set<string>();
	let name: string | null = null;
	let deleted = false;
	let lastTs = 0;
	for (const e of [...events]
		// A chapters event is never a book's (CAR-536): dropped before the
		// dedupe, so one with a book event's id can't take its place.
		.filter((e) => !isChaptersEvent(e) && !isTriageEvent(e))
		.filter((e) => !seen.has(e.id) && seen.add(e.id))
		.sort(order)) {
		lastTs = Math.max(lastTs, e.ts);
		if (!isBookEvent(e)) continue;
		if (e.type === "book-named") {
			// Cleaned on read too: a ref another writer made (CAR-381's shared
			// books) reaches the page and the MCP only as one clean line.
			const clean = cleanName(e.name);
			if (clean !== "") name = clean;
		} else if (name !== null) deleted = e.type === "book-deleted";
	}
	return name === null ? null : { name, deleted, lastTs };
}

const nextUlid = monotonicFactory();

/**
 * The books of one user's repo. One per directory in a process
 * (`booksAt`): every review's session shares it, so a book's write is
 * seen at once by every review that uses it. Reads cache each book's fold
 * by its tip; the entry → books index is rebuilt from the refs on every
 * read, never trusted over them.
 */
export class BookStore {
	readonly #dir: string;
	#refs: RefStore | null = null;
	#ready: Promise<RefStore | null> | null = null;
	/** `<id>@<tip>` → the book's state: a commit's history never changes. */
	readonly #folds = new Map<string, BookState>();
	/** Per book and author: its glossary writer (clientId memory, one write at a time). */
	readonly #stores = new Map<string, GlossaryStore>();
	#writes: Promise<unknown> = Promise.resolve();

	/**
	 * Once its writes queued so far, and any queued meanwhile, have ended,
	 * its books' glossary writes too (crb's shutdown waits for them:
	 * CAR-601).
	 */
	async settled(): Promise<void> {
		let writes: Promise<unknown>;
		do {
			writes = this.#writes;
			await Promise.all([
				writes,
				...[...this.#stores.values()].map((s) => s.settled()),
			]);
		} while (writes !== this.#writes);
	}
	/** Each book's name as last read: a book whose read fails still shows by name. */
	readonly #names = new Map<string, string>();

	readonly #maintainEvery: number;
	readonly #looseLimit: number;
	#writesSinceCheck = 0;

	/**
	 * `maintainEvery` writes, the repo's loose objects are counted; past
	 * `looseLimit` they are packed (`maintain`).
	 */
	constructor(
		dir: string,
		options: { maintainEvery?: number; looseLimit?: number } = {},
	) {
		this.#dir = dir;
		this.#maintainEvery = options.maintainEvery ?? 50;
		this.#looseLimit = options.looseLimit ?? 1000;
	}

	/**
	 * A write to the repo landed (a book's or an entry's): every
	 * `maintainEvery` of them, pack the loose objects once they pass
	 * `looseLimit` (each write leaves a few: a commit, its message). No
	 * clone's maintenance reaches this repo. It runs in the background,
	 * never in the write's request (`upkeep()` waits for it). Failures are
	 * ignored: the write itself has landed, and the next check tries again.
	 */
	written(): void {
		if (++this.#writesSinceCheck < this.#maintainEvery) return;
		this.#writesSinceCheck = 0;
		if (!this.#refs) return;
		this.#upkeep = this.#upkeep.then(() => this.#pack()).catch(() => {});
	}

	#upkeep: Promise<void> = Promise.resolve();

	/** The background upkeep `written` started, settled (tests, shutdown). */
	upkeep(): Promise<void> {
		return this.#upkeep;
	}

	async #pack(): Promise<void> {
		const out = await runGit(this.#dir, ["count-objects", "-v"], {
			allowFailure: true,
		});
		const count = Number(/^count: (\d+)$/m.exec(out)?.[1] ?? 0);
		if (count < this.#looseLimit) return;
		await runGit(this.#dir, ["repack", "-d", "-q"], { allowFailure: true });
		await runGit(this.#dir, ["prune-packed", "-q"], { allowFailure: true });
	}

	get dir(): string {
		return this.#dir;
	}

	/** The repo's RefStore, null while it doesn't exist (no book yet). Asked of git. */
	async #repo(create: boolean): Promise<RefStore | null> {
		if (this.#refs) return this.#refs;
		if (!create) {
			const bare = (
				await runGit(this.#dir, ["rev-parse", "--is-bare-repository"], {
					allowFailure: true,
				})
			).trim();
			if (bare !== "true") return null;
			this.#refs = new BooksRefStore(this.#dir);
			return this.#refs;
		}
		this.#ready ??= (async () => {
			await mkdir(dirname(this.#dir), { recursive: true });
			const bare = (
				await runGit(this.#dir, ["rev-parse", "--is-bare-repository"], {
					allowFailure: true,
				})
			).trim();
			if (bare !== "true") {
				await runGit(dirname(this.#dir), [
					"init",
					"--quiet",
					"--bare",
					this.#dir,
				]).catch((error: unknown) => {
					throw unavailable(error);
				});
			}
			this.#refs = new BooksRefStore(this.#dir);
			return this.#refs;
		})();
		try {
			return await this.#ready;
		} catch (error) {
			this.#ready = null;
			throw error;
		}
	}

	/**
	 * Every book: one `for-each-ref`, and one `git log` for the books whose
	 * tip moved since the last read. A book whose history can't be read is
	 * its Error (a review shows it as failed).
	 */
	async read(): Promise<BooksRead> {
		const refs = await this.#repo(false);
		const all = new Map<string, BookState | Error>();
		const live = new Map<string, BookState>();
		const holders = new Map<string, string[]>();
		if (!refs) return { all, live, holders };
		const tips = await refs.tips(["refs/crb/books/"], { strict: true });
		const wanted: { id: string; tip: string }[] = [];
		for (const [ref, tip] of tips) {
			const id = ref.slice("refs/crb/books/".length);
			if (!isLowerUlid(id)) continue;
			const kept = this.#folds.get(`${id}@${tip}`);
			if (kept) all.set(id, kept);
			else wanted.push({ id, tip });
		}
		if (wanted.length > 0) {
			const read = await refs.eventsOfTips(wanted.map((w) => w.tip));
			for (const { id, tip } of wanted) {
				const events = read.get(tip);
				if (!events || events instanceof Error) {
					all.set(id, events ?? new Error(`Book ${id} unreadable`));
					continue;
				}
				const book = foldBook(events);
				// A ref with no name yet isn't a book (a half-made one).
				if (!book) continue;
				const state: BookState = {
					id,
					tip,
					...book,
					folded: fold(events),
				};
				if (this.#folds.size > 400) this.#folds.clear();
				this.#folds.set(`${id}@${tip}`, state);
				all.set(id, state);
				this.#names.set(id, state.name);
			}
		}
		// Live books, oldest first: a name already taken, or a 101st, is
		// dropped on read as it is refused on write (a race between servers).
		const names = new Set<string>();
		for (const id of [...all.keys()].sort()) {
			const book = all.get(id);
			if (!book || book instanceof Error || book.deleted) continue;
			const key = bookKey(book.name);
			if (names.has(key) || live.size >= BOOK_LIMITS.books) continue;
			names.add(key);
			live.set(id, book);
		}
		for (const [id, book] of all) {
			if (book instanceof Error) continue;
			for (const entry of book.folded.live.keys()) {
				const list = holders.get(entry);
				if (list) list.push(id);
				else holders.set(entry, [id]);
			}
		}
		return { all, live, holders };
	}

	/** Book `id`'s name as last read, if any. */
	lastName(id: string): string | undefined {
		return this.#names.get(id);
	}

	/** The tips of `ids`' refs (absent: no ref), in one git: a review's revision. */
	async tips(ids: readonly string[]): Promise<Map<string, string>> {
		const out = new Map<string, string>();
		if (ids.length === 0) return out;
		const refs = await this.#repo(false);
		if (!refs) return out;
		const tips = await refs.tips(ids.map(bookRef));
		for (const id of ids) {
			const tip = tips.get(bookRef(id));
			if (tip) out.set(id, tip);
		}
		return out;
	}

	/** Book `id`'s glossary writer, for the reviewer `slug`. */
	async glossary(id: string, slug: string): Promise<GlossaryStore> {
		if (!isLowerUlid(id)) throw new UnknownBookError(id);
		const refs = await this.#repo(true);
		if (!refs) throw new Error("No books repo");
		const key = `${id} ${slug}`;
		let store = this.#stores.get(key);
		if (!store) {
			store = new GlossaryStore(refs, { ref: bookRef(id) }, slug);
			this.#stores.set(key, store);
		}
		return store;
	}

	/**
	 * A new book named `name` (cleaned: one line, no control or bidi
	 * characters). Refuses (GlossaryLimitError) a name over the limit, one
	 * another live book has (compared by `bookKey`), or a 101st book.
	 */
	create(name: string, by: GlossaryAuthor, slug: string): Promise<BookState> {
		const clean = cleanName(name);
		return this.#serial(async () => {
			const problem = bookNameProblem(clean);
			if (problem) throw new GlossaryLimitError(problem);
			const { live } = await this.read();
			this.#checkName(live, clean, undefined);
			if (live.size >= BOOK_LIMITS.books)
				throw new GlossaryLimitError(
					`you have ${live.size} books; the limit is ${BOOK_LIMITS.books}`,
				);
			const id = nextUlid().toLowerCase();
			await this.#append(id, slug, by, (events) => {
				if (events.length > 0) throw new Error(`Book ${id} exists`);
				return { type: "book-named", name: clean };
			});
			return this.#state(id);
		});
	}

	/** Renames a live book; the same name writes nothing. */
	rename(
		id: string,
		name: string,
		by: GlossaryAuthor,
		slug: string,
	): Promise<BookState> {
		const clean = cleanName(name);
		return this.#serial(async () => {
			const problem = bookNameProblem(clean);
			if (problem) throw new GlossaryLimitError(problem);
			const { live } = await this.read();
			const book = live.get(id);
			if (!book) throw new UnknownBookError(id);
			if (book.name === clean) return book;
			this.#checkName(live, clean, id);
			await this.#append(id, slug, by, () => ({
				type: "book-named",
				name: clean,
			}));
			return this.#state(id);
		});
	}

	/** Deletes a live book from every review (its entries stay in its ref, for an Undo). */
	delete(id: string, by: GlossaryAuthor, slug: string): Promise<void> {
		return this.#serial(async () => {
			const { live } = await this.read();
			if (!live.has(id)) throw new UnknownBookError(id);
			await this.#append(id, slug, by, () => ({ type: "book-deleted" }));
		});
	}

	/**
	 * Undoes a delete. Refused (GlossaryLimitError) when another live book
	 * took its name meanwhile, or there are 100 books; one not deleted
	 * writes nothing.
	 */
	restore(id: string, by: GlossaryAuthor, slug: string): Promise<BookState> {
		return this.#serial(async () => {
			const { all, live } = await this.read();
			const book = all.get(id);
			if (!book || book instanceof Error) throw new UnknownBookError(id);
			if (!book.deleted) return book;
			this.#checkName(live, book.name, id);
			if (live.size >= BOOK_LIMITS.books)
				throw new GlossaryLimitError(
					`you have ${live.size} books; the limit is ${BOOK_LIMITS.books}`,
				);
			await this.#append(id, slug, by, () => ({ type: "book-restored" }));
			return this.#state(id);
		});
	}

	#checkName(
		live: ReadonlyMap<string, BookState>,
		name: string,
		self: string | undefined,
	): void {
		const key = bookKey(name);
		for (const book of live.values()) {
			if (book.id !== self && bookKey(book.name) === key)
				throw new GlossaryLimitError(
					`you already have a book named "${book.name}"`,
				);
		}
	}

	async #state(id: string): Promise<BookState> {
		const book = (await this.read()).all.get(id);
		if (!book || book instanceof Error) throw new UnknownBookError(id);
		return book;
	}

	async #append(
		id: string,
		slug: string,
		by: GlossaryAuthor,
		build: (
			events: CrbEvent[],
		) =>
			| { type: "book-named"; name: string }
			| { type: "book-deleted" | "book-restored" },
	): Promise<void> {
		const refs = await this.#repo(true);
		if (!refs) throw new Error("No books repo");
		const agent: { agent?: AgentIdentity } =
			by.kind === "ai" ? { agent: by.agent } : {};
		await refs.appendBuilt(bookRef(id), slug, (events) => {
			const b = build(events);
			const event =
				b.type === "book-named"
					? newEvent(
							"book-named",
							slug,
							{ name: b.name, ...agent },
							by.kind,
							stampAfter(events),
						)
					: newEvent(b.type, slug, { ...agent }, by.kind, stampAfter(events));
			return { summary: `crb: ${b.type}`, events: [event] };
		});
		this.written();
	}

	/** Book-level writes one at a time in this process: names and the count hold. */
	#serial<T>(run: () => Promise<T>): Promise<T> {
		const next = this.#writes.then(run);
		this.#writes = next.catch(() => {});
		return next;
	}
}

/** A git failure on the books repo as BooksUnavailableError (no path reaches the page). */
const unavailable = (error: unknown): unknown =>
	error instanceof GitError ? new BooksUnavailableError(error) : error;

/**
 * The books repo's RefStore: its git failures (which name local paths)
 * become BooksUnavailableError, for every reader and writer of a book.
 */
class BooksRefStore extends RefStore {
	override async readEventsAt(
		ref: string,
	): Promise<{ tip: string | null; events: CrbEvent[] }> {
		try {
			return await super.readEventsAt(ref);
		} catch (error) {
			throw unavailable(error);
		}
	}

	override async tips(
		patterns: readonly string[],
		options: { strict?: boolean } = {},
	): Promise<Map<string, string>> {
		try {
			return await super.tips(patterns, options);
		} catch (error) {
			throw unavailable(error);
		}
	}

	override async appendBuilt(
		ref: string,
		author: string,
		build: (existing: CrbEvent[]) => { summary: string; events: CrbEvent[] },
	): Promise<string> {
		try {
			return await super.appendBuilt(ref, author, build);
		} catch (error) {
			throw unavailable(error);
		}
	}
}

const stores = new Map<string, BookStore>();

/** Every BookStore's writes under way, ended (crb's shutdown: CAR-601). */
export async function booksSettled(): Promise<void> {
	await Promise.all([...stores.values()].map((s) => s.settled()));
}

/** The process's BookStore for `dir` (`booksRepoDir()` in the server). */
export function booksAt(dir: string): BookStore {
	let store = stores.get(dir);
	if (!store) {
		store = new BookStore(dir);
		stores.set(dir, store);
	}
	return store;
}
