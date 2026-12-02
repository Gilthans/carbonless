/**
 * The reviewer's personal glossary (CAR-335,
 * docs/superpowers/specs/2026-11-29-glossary-design.md): the entry model,
 * its limits, and the matcher that finds entries' terms in a line of code
 * or prose. Shared by the server (limits and collisions, refused on write)
 * and the browser (underlines, links in definitions, similar terms).
 *
 * Matching works on words, never on raw text: a term, a synonym and a line
 * are each split into lowercase words (`words`), so `EnrichmentWorker`,
 * `enrichment_worker` and "enrichment worker" are one name, and a term with
 * regex or HTML characters (`<T>`, `a.b`, `C++`) is only its words.
 */

export interface GlossaryEntry {
	/** Lowercase ULID. */
	id: string;
	term: string;
	synonyms: string[];
	definition: string;
	/** Who wrote the entry's latest definition. */
	by: "human" | "ai";
	/** The books the entry is in (CAR-377); This review is `{ id: "review", name: "This review" }`. */
	books: BookRef[];
}

/** A glossary book (CAR-377); id "review" = This review. */
export interface BookRef {
	id: string;
	name: string;
}

/** A book the review uses, in precedence order (CAR-377). */
export interface UsedBook extends BookRef {
	count: number;
	state: "ok" | "error";
	/** Entries left out past the review's 2,000. */
	dropped?: number;
}

/** An entry a clash hides behind another (CAR-377). */
export interface HiddenEntry extends GlossaryEntry {
	/** The winning entry's id. */
	behind: string;
}

/** One of the reviewer's books (CAR-377). */
export interface MyBook extends BookRef {
	count: number;
	lastUsed: number | null;
	used: boolean;
}

/** Books' limits (CAR-377): name length, live books, a review's composed glossary. */
export const BOOK_LIMITS = { name: 60, books: 100, perReview: 2000 } as const;

/** Refused on write, dropped on read (lengths in UTF-16 code units). */
export const GLOSSARY_LIMITS = {
	term: 100,
	synonyms: 20,
	definition: 2000,
	entries: 500,
} as const;

/**
 * Why an entry can't be stored, naming the limit and the length sent, or
 * null when it can. Collisions and the entry count need the other entries:
 * `collision`, and the store.
 */
export function glossaryProblem(input: {
	term: string;
	synonyms: string[];
	definition: string;
}): string | null {
	const name = (kind: "term" | "synonym", text: string): string | null => {
		const max = GLOSSARY_LIMITS.term;
		if (text.length === 0)
			return `${kind} is empty; it must be 1–${max} characters`;
		if (text.length > max)
			return `${kind} is ${text.length} characters; the limit is ${max}`;
		if (normalizeTerm(text) === "") return `${kind} has no letters or digits`;
		return null;
	};
	const term = name("term", input.term);
	if (term) return term;
	if (input.synonyms.length > GLOSSARY_LIMITS.synonyms)
		return `${input.synonyms.length} synonyms; the limit is ${GLOSSARY_LIMITS.synonyms}`;
	for (const synonym of input.synonyms) {
		const problem = name("synonym", synonym);
		if (problem) return problem;
	}
	if (input.definition.length > GLOSSARY_LIMITS.definition)
		return `definition is ${input.definition.length} characters; the limit is ${GLOSSARY_LIMITS.definition}`;
	return null;
}

export interface GlossaryWord {
	word: string;
	/** UTF-16 offsets into the text. */
	from: number;
	to: number;
}

/**
 * Runs of letters (any script) or of digits; within a run of letters, a
 * word starts at a lower→upper change (`roleMap`) and before the last
 * capital of a run of capitals followed by a lowercase letter (`HTTPServer`
 * → HTTP, Server), except an acronym's plural `s` (`userIDs` → user, IDs;
 * `getURLs` → get, URLs), so the plural rule matches it. Everything else
 * (`_ - . /`, spaces, punctuation) separates words.
 */
const WORD =
	/\p{Lu}{2,}s(?!\p{Ll})|\p{Lu}+(?!\p{Ll})|\p{Lu}?[\p{Ll}\p{Lo}\p{Lm}\p{Lt}\p{M}]+|\p{Lu}|\p{N}+/gu;

/** Lowercased words of `text`, with their offsets in it. */
export function words(text: string): GlossaryWord[] {
	const out: GlossaryWord[] = [];
	for (const m of text.matchAll(WORD))
		out.push({
			word: m[0].toLowerCase(),
			from: m.index,
			to: m.index + m[0].length,
		});
	return out;
}

/** A term's words, joined by single spaces: the form entries compare in. */
export const normalizeTerm = (text: string): string =>
	words(text)
		.map((w) => w.word)
		.join(" ");

interface TrieNode {
	children: Map<string, TrieNode>;
	/** The entry whose term or synonym ends here, exactly. */
	exact?: string;
	/** An entry whose term or synonym ends here as a plural of its last word. */
	plural?: string;
}

/** Built once per glossary; `matchText` walks it per line. */
export interface GlossaryIndex {
	readonly root: TrieNode;
}

const child = (node: TrieNode, word: string): TrieNode => {
	let next = node.children.get(word);
	if (!next) {
		next = { children: new Map() };
		node.children.set(word, next);
	}
	return next;
};

/** `+s`, `+es`, `y → ies`, for a word ending in a letter. */
const plurals = (word: string): string[] => {
	if (!/\p{L}$/u.test(word)) return [];
	const out = [`${word}s`, `${word}es`];
	if (word.endsWith("y") && word.length > 1)
		out.push(`${word.slice(0, -1)}ies`);
	return out;
};

export function buildGlossaryIndex(
	entries: readonly GlossaryEntry[],
): GlossaryIndex {
	const root: TrieNode = { children: new Map() };
	for (const entry of entries) {
		for (const name of [entry.term, ...entry.synonyms]) {
			const ws = words(name).map((w) => w.word);
			if (ws.length === 0) continue;
			let node = root;
			for (const w of ws.slice(0, -1)) node = child(node, w);
			const last = ws[ws.length - 1] as string;
			const end = child(node, last);
			end.exact ??= entry.id;
			for (const p of plurals(last)) {
				const pl = child(node, p);
				pl.plural ??= entry.id;
			}
		}
	}
	return { root };
}

export interface GlossaryMatch {
	from: number;
	to: number;
	/** The entry's id. */
	entry: string;
}

/**
 * Two words follow each other in a term when they sit in one identifier
 * (`roleMap`, nothing between them) or are joined only by the identifier
 * joiners `_ - . /` (`role_map`, `role.map`), or are two tokens separated
 * by exactly one space ("role map"). Never across other punctuation
 * (`f(role,map)`, `role=map`), a newline, a tab, two spaces or
 * punctuation plus a space ("role, map").
 */
const JOINERS = /^[_\-./]*$/;
const consecutive = (text: string, a: GlossaryWord, b: GlossaryWord) => {
	const gap = text.slice(a.to, b.from);
	return gap === " " || JOINERS.test(gap);
};

/**
 * Entries' terms in `text`: left to right, at each word the longest term
 * starting there; matches never overlap. `exclude` is an entry never
 * matched (links in its own definition). Cost: the line's words times the
 * longest term's word count, whatever the glossary's size.
 */
export function matchText(
	index: GlossaryIndex,
	text: string,
	opts: { exclude?: string } = {},
): GlossaryMatch[] {
	if (index.root.children.size === 0) return [];
	const ws = words(text);
	const out: GlossaryMatch[] = [];
	const pick = (node: TrieNode) =>
		node.exact !== undefined && node.exact !== opts.exclude
			? node.exact
			: node.plural !== undefined && node.plural !== opts.exclude
				? node.plural
				: undefined;
	let i = 0;
	while (i < ws.length) {
		let node: TrieNode | undefined = index.root;
		let best: { end: number; entry: string } | undefined;
		for (let j = i; j < ws.length; j++) {
			const w = ws[j] as GlossaryWord;
			if (j > i && !consecutive(text, ws[j - 1] as GlossaryWord, w)) break;
			node = node.children.get(w.word);
			if (!node) break;
			const entry = pick(node);
			if (entry !== undefined) best = { end: j, entry };
		}
		if (best) {
			out.push({
				from: (ws[i] as GlossaryWord).from,
				to: (ws[best.end] as GlossaryWord).to,
				entry: best.entry,
			});
			i = best.end + 1;
		} else i++;
	}
	return out;
}

/** The normalized names an entry claims: its term and synonyms. */
const names = (input: { term: string; synonyms: readonly string[] }) =>
	[input.term, ...input.synonyms].map(normalizeTerm).filter((n) => n !== "");

/**
 * Another entry (not `input.id`) that already claims one of the input's
 * normalized names, or null.
 */
export function collision(
	entries: readonly GlossaryEntry[],
	input: { id?: string; term: string; synonyms: string[] },
): GlossaryEntry | null {
	const wanted = new Set(names(input));
	for (const entry of entries) {
		if (entry.id === input.id) continue;
		if (names(entry).some((n) => wanted.has(n))) return entry;
	}
	return null;
}

const commonPrefix = (a: string, b: string) => {
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	return i;
};

/** Levenshtein distance, two rows. */
const editDistance = (a: string, b: string) => {
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++)
			row[j] = Math.min(
				(prev[j] as number) + 1,
				(row[j - 1] as number) + 1,
				(prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		prev = row;
	}
	return prev[b.length] as number;
};

/**
 * Up to `limit` entries most like `text`, best first: per entry, the best
 * of its term and synonyms by shared normalized words ×10 plus the common
 * prefix of the normalized names; ties by edit distance, then term A–Z.
 */
export function similarEntries(
	entries: readonly GlossaryEntry[],
	text: string,
	limit = 5,
): GlossaryEntry[] {
	const wanted = normalizeTerm(text);
	const wantedWords = new Set(wanted.split(" ").filter(Boolean));
	const scored = entries.map((entry) => {
		let score = 0;
		let closest = entry.term;
		for (const name of names(entry)) {
			const shared = name.split(" ").filter((w) => wantedWords.has(w)).length;
			const s = shared * 10 + commonPrefix(name, wanted);
			if (s > score) {
				score = s;
				closest = name;
			}
		}
		return { entry, score, closest, distance: -1 };
	});
	const distance = (s: (typeof scored)[number]) => {
		if (s.distance < 0)
			s.distance = editDistance(normalizeTerm(s.closest), wanted);
		return s.distance;
	};
	scored.sort(
		(a, b) =>
			b.score - a.score ||
			distance(a) - distance(b) ||
			a.entry.term.localeCompare(b.entry.term, undefined, {
				sensitivity: "base",
			}),
	);
	return scored.slice(0, limit).map((s) => s.entry);
}
