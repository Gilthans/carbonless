import { monotonicFactory } from "ulid";
import type { AgentIdentity } from "../../shared/agent.js";
import {
	collision,
	GLOSSARY_LIMITS,
	type GlossaryEntry,
	glossaryProblem,
	normalizeTerm,
} from "../../shared/glossary.js";
import { stampAfter } from "../agent/store.js";
import {
	type CrbEvent,
	type GlossaryBookEvent,
	type GlossaryEvent,
	isLowerUlid,
	isSlug,
	newEvent,
} from "../review/events.js";
import type { RefStore } from "../review/refStore.js";

/**
 * The reviewer's personal glossary of a review (CAR-335), as events in
 * `refs/crb/reviews/<id>/reviewers/<reviewer>/glossary` of the cache clone.
 * Written only by this server on the reviewer's behalf; never pushed. See
 * docs/review-data-storage.md ("Glossary ref").
 */

export const glossaryRef = (reviewId: string, slug: string): string =>
	`refs/crb/reviews/${reviewId}/reviewers/${slug}/glossary`;

/** A write over a limit, or one that claims another entry's name (the app answers 400). */
export class GlossaryLimitError extends Error {}

/**
 * A human clientId already stored for another entry (the app answers 400):
 * a resend names the entry its first write did, so this one is a bug.
 */
export class GlossaryClientIdError extends Error {}

/** A restore (Undo) of an entry that isn't deleted: HTTP 400 `not-deleted`. */
export class GlossaryRestoreError extends Error {}

/**
 * A restore whose content isn't what was deleted (a restore brings the
 * entry back as it was, its author with it): HTTP 400 `restore-changed`.
 */
export class GlossaryRestoreContentError extends Error {}

/** Whether two contents are the same entry text: term, synonyms (in order), definition. */
const sameContent = (
	a: { term: string; synonyms: readonly string[]; definition: string },
	b: { term: string; synonyms: readonly string[]; definition: string },
) =>
	a.term === b.term &&
	a.definition === b.definition &&
	a.synonyms.length === b.synonyms.length &&
	a.synonyms.every((s, i) => s === b.synonyms[i]);

/** An entry id the glossary never held (the app answers 404). */
export class UnknownGlossaryEntryError extends Error {
	constructor(readonly entry: string) {
		super(`Unknown glossary entry: ${entry}`);
	}
}

/**
 * An entry as one ref holds it: GlossaryEntry without `books`, which only
 * the review's composition (compose.ts) knows.
 */
export type StoredEntry = Omit<GlossaryEntry, "books">;

export type GlossaryAuthor =
	| { kind: "human" }
	| { kind: "ai"; agent: AgentIdentity };

const isGlossaryEvent = (e: CrbEvent): e is GlossaryEvent =>
	e.type === "glossary-defined" ||
	e.type === "glossary-synonym-added" ||
	e.type === "glossary-synonym-removed" ||
	e.type === "glossary-deleted";

const clientIdOf = (e: CrbEvent): string | undefined => {
	const id = e.details?.clientId;
	return typeof id === "string" ? id : undefined;
};

export const byTerm = (a: StoredEntry, b: StoredEntry) =>
	a.term.localeCompare(b.term, undefined, { sensitivity: "base" }) ||
	(a.term < b.term ? -1 : a.term > b.term ? 1 : 0) ||
	(a.id < b.id ? -1 : 1);

/** An event's place in the fold's order: (ts, id). */
export interface Stamp {
	ts: number;
	id: string;
}

/** Whether stamp `a` is after `b` in the fold's order. */
export const laterStamp = (a: Stamp, b: Stamp): boolean =>
	a.ts !== b.ts ? a.ts > b.ts : a.id > b.id;

export interface Folded {
	/** Live entries, by id. */
	live: Map<string, StoredEntry>;
	/** Every entry id a define ever named (live or deleted). */
	known: Set<string>;
	/** Deleted entries as they were when deleted (what a restore brings back). */
	gone: Map<string, StoredEntry>;
	/** Each live entry's latest event kept (merging one entry across refs: the latest wins). */
	stamps: Map<string, Stamp>;
	/** Each live entry's latest define's agent, when by the agent (a copy into a book keeps it). */
	agents: Map<string, AgentIdentity>;
	/** The books the review's ref uses (CAR-377), in the order added (a re-add goes last). */
	books: string[];
}

/** An entry's normalized names: its term and synonyms. */
export const namesOf = (e: { term: string; synonyms: readonly string[] }) =>
	[e.term, ...e.synonyms].map(normalizeTerm).filter((n) => n !== "");

export function fold(events: readonly CrbEvent[]): Folded {
	const seen = new Set<string>();
	const books: string[] = [];
	const sorted = events
		.filter(
			(e): e is GlossaryEvent | GlossaryBookEvent =>
				isGlossaryEvent(e) ||
				e.type === "glossary-book-added" ||
				e.type === "glossary-book-removed",
		)
		.filter((e) => !seen.has(e.id) && seen.add(e.id))
		.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const live = new Map<string, StoredEntry>();
	const known = new Set<string>();
	/** Each deleted entry as it was when deleted: a restore of that very content keeps its author. */
	const gone = new Map<string, StoredEntry>();
	const stamps = new Map<string, Stamp>();
	const agents = new Map<string, AgentIdentity>();
	/** Each live entry's normalized names → its id: a collision is one lookup, not a pass over the entries. */
	const claimed = new Map<string, string>();
	const free = (names: readonly string[], id: string) =>
		names.every((n) => (claimed.get(n) ?? id) === id);
	let at: Stamp = { ts: 0, id: "" };
	const put = (entry: StoredEntry) => {
		const old = live.get(entry.id);
		if (old) for (const n of namesOf(old)) claimed.delete(n);
		live.set(entry.id, entry);
		stamps.set(entry.id, at);
		for (const n of namesOf(entry)) claimed.set(n, entry.id);
	};
	for (const e of sorted) {
		at = { ts: e.ts, id: e.id };
		if (
			e.type === "glossary-book-added" ||
			e.type === "glossary-book-removed"
		) {
			const i = books.indexOf(e.book);
			if (i >= 0) books.splice(i, 1);
			if (e.type === "glossary-book-added") books.push(e.book);
			continue;
		}
		const current = live.get(e.entry);
		switch (e.type) {
			case "glossary-defined": {
				// A restore brings a deleted entry back as it was (its author
				// too); one of a live or unknown entry is dropped, as the
				// store refuses it on write.
				if (e.restore && (current || !known.has(e.entry))) break;
				const next: StoredEntry = {
					id: e.entry,
					term: e.term,
					synonyms: [...e.synonyms],
					definition: e.definition,
					by: e.by,
				};
				// Dropped on read like the store refuses on write: a 501st live
				// entry, or a name another live entry claims.
				if (!current && live.size >= GLOSSARY_LIMITS.entries) break;
				if (!free(namesOf(next), e.entry)) break;
				// Back as it was: the author of what was deleted. A restore
				// carrying other text is the reviewer's text (the store refuses
				// one on write: 400 restore-changed).
				const was = e.restore ? gone.get(e.entry) : undefined;
				if (was && sameContent(was, next)) next.by = was.by;
				put(next);
				if (next.by === "ai" && e.agent) agents.set(e.entry, e.agent);
				else agents.delete(e.entry);
				known.add(e.entry);
				gone.delete(e.entry);
				break;
			}
			case "glossary-synonym-added": {
				if (!current) break;
				const key = normalizeTerm(e.synonym);
				if (namesOf(current).includes(key)) break;
				if (current.synonyms.length >= GLOSSARY_LIMITS.synonyms) break;
				if (!free([key], e.entry)) break;
				put({ ...current, synonyms: [...current.synonyms, e.synonym] });
				break;
			}
			case "glossary-synonym-removed": {
				if (!current) break;
				const key = normalizeTerm(e.synonym);
				put({
					...current,
					synonyms: current.synonyms.filter((s) => normalizeTerm(s) !== key),
				});
				break;
			}
			case "glossary-deleted":
				if (current) {
					for (const n of namesOf(current)) claimed.delete(n);
					gone.set(e.entry, current);
				}
				live.delete(e.entry);
				stamps.delete(e.entry);
				break;
		}
	}
	return { live, known, gone, stamps, agents, books };
}

/**
 * The live entries, A–Z by term (case-insensitive): events deduplicated by
 * id and sorted by (ts, id). The latest define of an entry sets its term,
 * synonyms, definition and `by`; synonym events add or remove on top of it,
 * in order; a delete hides it until a later define. Events for an entry
 * not live are dropped, and so is a define that would make a 501st live
 * entry or claim another live entry's name.
 */
export function foldGlossary(events: readonly CrbEvent[]): StoredEntry[] {
	return [...fold(events).live.values()].sort(byTerm);
}

/**
 * Bidi embeddings, overrides and isolates: they make a term show as
 * another string (Trojan Source). Stripped from every name and definition,
 * the reviewer's and the agent's.
 */
const BIDI = /[\u202a-\u202e\u2066-\u2069]/g;

/** One line, no control or bidi characters, trimmed: a term, a synonym or a book's name. */
export const cleanName = (text: string) =>
	text
		.replace(BIDI, "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
		.trim();

/**
 * No control or bidi characters but newlines and tabs; line ends
 * normalized, trimmed: a definition (and a chapter's intro or a split's
 * overview, CAR-34).
 */
export const cleanDefinition = (text: string) =>
	text
		.replace(BIDI, "")
		.replace(/\r\n?|[\u2028\u2029]/g, "\n")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
		.trim();

/** Synonyms in order, without repeats or the term's own name (normalized). */
function cleanSynonyms(term: string, synonyms: readonly string[]): string[] {
	const seen = new Set([normalizeTerm(term)]);
	const out: string[] = [];
	for (const raw of synonyms) {
		const s = cleanName(raw);
		const key = normalizeTerm(s);
		// An empty or letterless one is kept for glossaryProblem to name.
		if (key !== "" && seen.has(key)) continue;
		seen.add(key);
		out.push(s);
	}
	return out;
}

/**
 * An entry's text as the writer stores it (names trimmed, control and
 * bidi characters stripped, synonyms deduplicated); GlossaryLimitError
 * over a limit.
 */
export function cleanEntry(input: {
	term: string;
	synonyms: readonly string[];
	definition: string;
}): { term: string; synonyms: string[]; definition: string } {
	const term = cleanName(input.term);
	const synonyms = cleanSynonyms(term, input.synonyms);
	const definition = cleanDefinition(input.definition);
	const problem = glossaryProblem({ term, synonyms, definition });
	if (problem) throw new GlossaryLimitError(problem);
	return { term, synonyms, definition };
}

/** Thrown out of a write's build: write nothing, answer `value`. */
class Unchanged {
	constructor(readonly value: StoredEntry | undefined) {}
}

const nextUlid = monotonicFactory();

export class GlossaryStore {
	readonly #ref: string;
	/** Human clientIds seen (in memory, or in details.clientId of stored events) → their entry. */
	readonly #clientIds = new Map<string, string>();
	#writes: Promise<unknown> = Promise.resolve();

	/**
	 * Once its writes queued so far, and any queued meanwhile, have ended
	 * (crb's shutdown waits for them: CAR-601).
	 */
	async settled(): Promise<void> {
		let writes: Promise<unknown>;
		do {
			writes = this.#writes;
			await writes;
		} while (writes !== this.#writes);
	}

	/**
	 * A review's glossary ref (`reviewId`), or any glossary-format ref
	 * (`{ ref }`: a book's, CAR-377) the caller has checked.
	 */
	constructor(
		private readonly store: RefStore,
		reviewId: string | { ref: string },
		private readonly slug: string,
	) {
		if (!isSlug(slug)) throw new Error(`Invalid reviewer slug: ${slug}`);
		if (typeof reviewId !== "string") {
			this.#ref = reviewId.ref;
			return;
		}
		// The id is a ref path segment: anything else could leave the review's refs.
		if (!isLowerUlid(reviewId))
			throw new Error(`Invalid review id: ${reviewId}`);
		this.#ref = glossaryRef(reviewId, slug);
	}

	get ref(): string {
		return this.#ref;
	}

	/**
	 * The live entries, and a revision that changes with every write to the
	 * ref (any server's): the tip commit they were read from, "" before the
	 * first write.
	 */
	async readWithRevision(): Promise<{
		entries: StoredEntry[];
		revision: string;
	}> {
		const { tip, events } = await this.store.readEventsAt(this.#ref);
		for (const e of events) this.#remember(e);
		return { entries: foldGlossary(events), revision: tip ?? "" };
	}

	/** The ref's fold and tip ("" before the first write). */
	async readFolded(): Promise<{ folded: Folded; tip: string }> {
		const { tip, events } = await this.store.readEventsAt(this.#ref);
		const at = tip ?? "";
		// The poll (glossaryRev) reads it every few seconds: fold once per tip.
		if (this.#folded?.tip === at) return this.#folded;
		for (const e of events) this.#remember(e);
		this.#folded = { folded: fold(events), tip: at };
		return this.#folded;
	}

	/** The last readFolded, by tip (callers never change it). */
	#folded: { folded: Folded; tip: string } | undefined;

	/** The entry a human write with `clientId` wrote here, if this process has seen it. */
	entryOfClientId(clientId: string): string | undefined {
		return this.#clientIds.get(clientId);
	}

	/** The ref's tip, "" before the first write (the agent status's `glossaryRev`). */
	async revision(): Promise<string> {
		return (await this.store.tip(this.#ref)) ?? "";
	}

	/**
	 * Adds an entry (no `id`: a new lowercase ULID), or sets one's whole
	 * content: an `id` the glossary holds, live or deleted (a restore).
	 * Refuses (GlossaryLimitError) a limit, a name another live entry
	 * claims, or a 501st live entry; an `id` never defined is
	 * UnknownGlossaryEntryError. A human clientId already seen, or the same
	 * content by the same author, writes nothing.
	 */
	define(
		input: {
			id?: string;
			term: string;
			synonyms: string[];
			definition: string;
			clientId?: string;
			/**
			 * The reviewer's Undo of a delete: `id` must be a deleted entry
			 * (else GlossaryRestoreError); it comes back with its author.
			 */
			restore?: boolean;
		},
		by: GlossaryAuthor,
	): Promise<StoredEntry> {
		const term = cleanName(input.term);
		const synonyms = cleanSynonyms(term, input.synonyms);
		const definition = cleanDefinition(input.definition);
		const problem = glossaryProblem({ term, synonyms, definition });
		if (problem) return Promise.reject(new GlossaryLimitError(problem));
		if (input.id !== undefined && !isLowerUlid(input.id))
			return Promise.reject(new UnknownGlossaryEntryError(input.id));
		return this.#write((events) => {
			const { live, known, gone } = fold(events);
			const human = by.kind === "human";
			const resent = human ? this.#resent(input.clientId, input.id) : undefined;
			if (resent) return { unchanged: this.#live(events, resent) };
			if (input.id !== undefined && !known.has(input.id))
				throw new UnknownGlossaryEntryError(input.id);
			const current = input.id ? live.get(input.id) : undefined;
			if (input.restore) {
				if (by.kind !== "human" || input.id === undefined)
					throw new GlossaryRestoreError(
						"Only the reviewer restores an entry, by its id",
					);
				if (current)
					throw new GlossaryRestoreError(
						`Glossary entry ${input.id} isn't deleted: nothing to restore`,
					);
				const was = gone.get(input.id);
				if (was && !sameContent(was, { term, synonyms, definition }))
					throw new GlossaryRestoreContentError(
						`A restore brings back glossary entry ${input.id} as it was deleted; its content differs (define it instead)`,
					);
			}
			if (
				current &&
				current.term === term &&
				current.definition === definition &&
				current.by === by.kind &&
				current.synonyms.length === synonyms.length &&
				current.synonyms.every((s, i) => s === synonyms[i])
			) {
				return { unchanged: current };
			}
			if (!current && live.size >= GLOSSARY_LIMITS.entries) {
				throw new GlossaryLimitError(
					`the glossary has ${live.size} entries; the limit is ${GLOSSARY_LIMITS.entries}`,
				);
			}
			const other = collide([...live.values()], {
				...(input.id ? { id: input.id } : {}),
				term,
				synonyms,
			});
			if (other) throw new GlossaryLimitError(claimed(other));
			const event = newEvent(
				"glossary-defined",
				this.slug,
				{
					entry: input.id ?? nextUlid().toLowerCase(),
					term,
					synonyms,
					definition,
					...(by.kind === "ai"
						? { agent: by.agent }
						: input.clientId
							? { details: { clientId: input.clientId } }
							: {}),
					...(input.restore ? { restore: true as const } : {}),
				},
				by.kind,
				stampAfter(events),
			);
			return { summary: "crb: glossary entry defined", event };
		}) as Promise<StoredEntry>;
	}

	/**
	 * Puts entry `entry` here as it is elsewhere (CAR-377: filed into a
	 * book, moved back to This review, or an edit's fan-out to a ref that
	 * lacks it): a define of its id, new to this ref or not, keeping its
	 * author (the agent's entry stays the agent's: `agent` names it). Live
	 * here with the same content and author writes nothing. Refuses
	 * (GlossaryLimitError) a 501st entry or a name another entry here
	 * claims.
	 */
	adopt(
		entry: StoredEntry,
		agent: AgentIdentity | undefined,
		actor: GlossaryAuthor,
		clientId?: string,
	): Promise<StoredEntry> {
		if (!isLowerUlid(entry.id))
			return Promise.reject(new UnknownGlossaryEntryError(entry.id));
		const problem = glossaryProblem(entry);
		if (problem) return Promise.reject(new GlossaryLimitError(problem));
		// The agent's text stays the agent's only with its identity.
		const author: GlossaryAuthor =
			entry.by === "ai"
				? agent
					? { kind: "ai", agent }
					: actor.kind === "ai"
						? actor
						: { kind: "human" }
				: { kind: "human" };
		return this.#write((events) => {
			const { live } = fold(events);
			const current = live.get(entry.id);
			if (actor.kind === "human" && this.#resent(clientId, entry.id))
				return { unchanged: current };
			if (current && sameContent(current, entry) && current.by === author.kind)
				return { unchanged: current };
			if (!current && live.size >= GLOSSARY_LIMITS.entries) {
				throw new GlossaryLimitError(
					`the glossary has ${live.size} entries; the limit is ${GLOSSARY_LIMITS.entries}`,
				);
			}
			const other = collide([...live.values()], entry);
			if (other) throw new GlossaryLimitError(claimed(other));
			const event = newEvent(
				"glossary-defined",
				this.slug,
				{
					entry: entry.id,
					term: entry.term,
					synonyms: [...entry.synonyms],
					definition: entry.definition,
					...(author.kind === "ai"
						? { agent: author.agent }
						: clientId
							? { details: { clientId } }
							: {}),
				},
				author.kind,
				stampAfter(events),
			);
			return { summary: "crb: glossary entry defined", event };
		}) as Promise<StoredEntry>;
	}

	/** The review uses book `book` (CAR-377); one it uses writes nothing. */
	async addBook(book: string, by: GlossaryAuthor): Promise<void> {
		await this.#bookUse("glossary-book-added", book, by);
	}

	/** The review stops using book `book`; one it doesn't use writes nothing. */
	async removeBook(book: string, by: GlossaryAuthor): Promise<void> {
		await this.#bookUse("glossary-book-removed", book, by);
	}

	#bookUse(
		type: "glossary-book-added" | "glossary-book-removed",
		book: string,
		by: GlossaryAuthor,
	) {
		if (!isLowerUlid(book)) throw new Error(`Invalid book id: ${book}`);
		return this.#write((events) => {
			const uses = fold(events).books.includes(book);
			if (uses === (type === "glossary-book-added"))
				return { unchanged: undefined };
			const event = newEvent(
				type,
				this.slug,
				{ book, ...(by.kind === "ai" ? { agent: by.agent } : {}) },
				by.kind,
				stampAfter(events),
			);
			return {
				summary:
					type === "glossary-book-added"
						? "crb: glossary book added"
						: "crb: glossary book removed",
				event,
			};
		});
	}

	/** The reviewer adds a synonym to a live entry; one it already has writes nothing. */
	addSynonym(
		id: string,
		synonym: string,
		clientId?: string,
	): Promise<StoredEntry> {
		const s = cleanName(synonym);
		const problem = glossaryProblem({ term: s, synonyms: [], definition: "" });
		if (problem)
			return Promise.reject(
				new GlossaryLimitError(problem.replace(/^term/, "synonym")),
			);
		return this.#write((events) => {
			const current = this.#live(events, id);
			if (this.#resent(clientId, id)) return { unchanged: current };
			const key = normalizeTerm(s);
			if (
				[current.term, ...current.synonyms].some(
					(n) => normalizeTerm(n) === key,
				)
			)
				return { unchanged: current };
			if (current.synonyms.length >= GLOSSARY_LIMITS.synonyms) {
				throw new GlossaryLimitError(
					`${current.synonyms.length + 1} synonyms; the limit is ${GLOSSARY_LIMITS.synonyms}`,
				);
			}
			const other = collide([...fold(events).live.values()], {
				id,
				term: s,
				synonyms: [],
			});
			if (other) throw new GlossaryLimitError(claimed(other));
			const event = newEvent(
				"glossary-synonym-added",
				this.slug,
				{
					entry: id,
					synonym: s,
					...(clientId ? { details: { clientId } } : {}),
				},
				"human",
				stampAfter(events),
			);
			return { summary: "crb: glossary synonym added", event };
		}) as Promise<StoredEntry>;
	}

	/** The reviewer removes a synonym (matched normalized); one the entry lacks writes nothing. */
	removeSynonym(
		id: string,
		synonym: string,
		clientId?: string,
	): Promise<StoredEntry> {
		return this.#write((events) => {
			const current = this.#live(events, id);
			if (this.#resent(clientId, id)) return { unchanged: current };
			const key = normalizeTerm(synonym);
			const stored = current.synonyms.find((s) => normalizeTerm(s) === key);
			if (stored === undefined) return { unchanged: current };
			const event = newEvent(
				"glossary-synonym-removed",
				this.slug,
				{
					entry: id,
					synonym: stored,
					...(clientId ? { details: { clientId } } : {}),
				},
				"human",
				stampAfter(events),
			);
			return { summary: "crb: glossary synonym removed", event };
		}) as Promise<StoredEntry>;
	}

	/**
	 * Deletes an entry (a define on its id brings it back). An id never
	 * defined is UnknownGlossaryEntryError; one already deleted writes
	 * nothing.
	 */
	async delete(id: string, by: GlossaryAuthor): Promise<void> {
		if (!isLowerUlid(id)) throw new UnknownGlossaryEntryError(id);
		await this.#write((events) => {
			const { live, known } = fold(events);
			if (!known.has(id)) throw new UnknownGlossaryEntryError(id);
			if (!live.has(id)) return { unchanged: undefined };
			const event = newEvent(
				"glossary-deleted",
				this.slug,
				{ entry: id, ...(by.kind === "ai" ? { agent: by.agent } : {}) },
				by.kind,
				stampAfter(events),
			);
			return { summary: "crb: glossary entry deleted", event };
		});
	}

	/** The live entry `id`; UnknownGlossaryEntryError if none. */
	#live(events: readonly CrbEvent[], id: string): StoredEntry {
		const found = isLowerUlid(id) ? fold(events).live.get(id) : undefined;
		if (!found) throw new UnknownGlossaryEntryError(id);
		return found;
	}

	/**
	 * The entry a human write with `clientId` already wrote (a resend),
	 * undefined for a new clientId. One stored for an entry other than
	 * `id` is GlossaryClientIdError, never that other entry.
	 */
	#resent(clientId: string | undefined, id: string | undefined) {
		const stored = clientId ? this.#clientIds.get(clientId) : undefined;
		if (stored === undefined) return undefined;
		if (id !== undefined && id !== stored) {
			throw new GlossaryClientIdError(
				`clientId ${clientId} was already used for another glossary entry`,
			);
		}
		return stored;
	}

	#remember(e: CrbEvent): void {
		if (e.by !== "human" || !isGlossaryEvent(e)) return;
		const clientId = clientIdOf(e);
		if (clientId !== undefined && !this.#clientIds.has(clientId))
			this.#clientIds.set(clientId, e.entry);
	}

	/**
	 * Appends the event `build` makes from the ref's events, in one commit,
	 * one write at a time in this process. On a moved ref each try reads the
	 * new tip and builds again (RefStore.appendBuilt), so an event never
	 * lands checked against a tip another server has since moved. `build`
	 * throws to refuse, or returns `unchanged` to write nothing. Returns the
	 * entry as the write left it (undefined for a delete).
	 */
	#write(
		build: (
			events: CrbEvent[],
		) =>
			| { summary: string; event: GlossaryEvent | GlossaryBookEvent }
			| { unchanged: StoredEntry | undefined },
	): Promise<StoredEntry | undefined> {
		const run = async () => {
			let built:
				| { events: CrbEvent[]; event: GlossaryEvent | GlossaryBookEvent }
				| undefined;
			try {
				await this.store.appendBuilt(this.#ref, this.slug, (events) => {
					for (const e of events) this.#remember(e);
					const b = build(events);
					if ("unchanged" in b) throw new Unchanged(b.unchanged);
					built = { events, event: b.event };
					return { summary: b.summary, events: [b.event] };
				});
			} catch (error) {
				if (error instanceof Unchanged) return error.value;
				throw error;
			}
			if (!built) throw new Error("appendBuilt landed nothing built");
			const { event } = built;
			this.#remember(event);
			if (!("entry" in event)) return undefined;
			// Folded from what the landing try read plus what it wrote.
			return fold([...built.events, event]).live.get(event.entry);
		};
		const next = this.#writes.then(run);
		this.#writes = next.catch(() => {});
		return next;
	}
}

/** `collision` over one ref's entries (it reads only id, term and synonyms). */
export const collide = (
	entries: readonly StoredEntry[],
	input: { id?: string; term: string; synonyms: string[] },
): StoredEntry | null => collision(entries as readonly GlossaryEntry[], input);

export const claimed = (other: StoredEntry) =>
	`already a term or synonym of "${other.term}"`;
