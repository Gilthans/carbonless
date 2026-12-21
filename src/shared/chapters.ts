/**
 * Review chapters (CAR-34, docs/superpowers/specs/2026-12-14-review-chapters-design.md):
 * the shapes a split is stored in, its limits, and the tree rules that the
 * writer refuses and the reader drops. A chapter names rows only: it never
 * holds a mark (principle 2).
 */
import type { LineRanges } from "./lineRanges.js";

/**
 * Safety limits, refused on write (naming the limit and what was sent) and
 * dropped on read, never truncated. Lengths in UTF-16 code units
 * (`.length`), as the glossary's are. `ranges`: in one event.
 */
export const CHAPTER_LIMITS = {
	chapters: 100,
	title: 120,
	intro: 2000,
	overview: 3000,
	flowSteps: 30,
	flowStep: 120,
	ranges: 20_000,
} as const;

/** `chapter-text`'s `chapter` for the overview and the flow. */
export const OVERVIEW = "overview";

/** A chapter as a `chapters-set` stores it: in order, `parent` for a subchapter. */
export interface ChapterEntry {
	/** Lowercase ULID, minted by crb. */
	id: string;
	parent?: string;
	title: string;
	/** Markdown. */
	intro: string;
	/** The closed view. */
	closed?: true;
	/** At most one, top level, shown last. */
	housekeeping?: true;
}

/**
 * Rows of one file a chapter holds: `old` lines numbered in the patch set's
 * merge base (line 0: the file-level change), `new` lines in its head,
 * half-open ranges. A path may repeat in one chapter's files (a side over
 * MAX_RANGES ranges is spread over several holds): readers union them.
 */
export interface FileHold {
	path: string;
	old?: LineRanges;
	new?: LineRanges;
	test?: true;
}

export interface ChapterHolds {
	chapter: string;
	files: FileHold[];
}

/** One step of the flow: a short text and, optionally, a chapter id. */
export interface FlowStep {
	step: string;
	chapter?: string;
}

/** A text of a split as the page reads it, and who wrote it on which patch set. */
export interface TextOf {
	text: string;
	by: "human" | "ai";
	/** The patch set it was written on. */
	patchset: number;
}

/** A chapter as the page reads it (CAR-537). */
export interface PageChapter {
	id: string;
	/** "1", "2.3"; none for the housekeeping chapter and its subchapters. */
	number?: string;
	title: string;
	intro: TextOf;
	closed?: true;
	housekeeping?: true;
	/** Its own rows by file, in reading order: half-open ranges, changed rows of this patch set only. */
	files: FileHold[];
	/**
	 * A leaf that holds no row here, held one when the previous patch set
	 * ended and held none as the carry left this one: the push emptied it
	 * (CAR-538). Never on PS1, a parent, a chapter written with no rows, or
	 * one this patch set's own events emptied. Computed on read, never
	 * stored.
	 */
	emptied?: true;
	/** Top level only. */
	chapters?: PageChapter[];
}

/** A split as the page reads it (CAR-537): no Unplaced and no counts, which the page computes. */
export interface SplitPage {
	/** The snapshot this is the split of: the review's `revision`. */
	revision: string;
	/** Its patch set; null for a head that is none yet. */
	patchset: number | null;
	by: "human" | "ai";
	/** The patch set the split was made on, and when (ms). */
	madeOn: number;
	at: number;
	overview: TextOf;
	/** `chapter` is an id. */
	flow: FlowStep[];
	chapters: PageChapter[];
	corrections: number;
}

/**
 * On the review's answer (CAR-537): whether the snapshot it shows has a
 * split, so the page knows whether to ask for it. `rev` is the chapters
 * ref's tip ("" with no ref); `splitting`, the agent status's.
 */
export interface ReviewChaptersInfo {
	rev: string;
	split: boolean;
	splitting?: true;
}

/**
 * A file entry as a tool or a route takes it: exactly one of whole, rest, or
 * line ranges (numbers as `diff` shows them, both ends included) with
 * `fileChange`, the file-level row (a rename, mode or binary change), alone
 * or beside them.
 */
export interface FileEntry {
	path: string;
	whole?: boolean;
	rest?: boolean;
	old?: [number, number][];
	new?: [number, number][];
	fileChange?: boolean;
	test?: boolean;
}

/**
 * `POST /api/r/:id/chapters/place` (CAR-539): the reviewer moves lines, as
 * `place_lines` does; `chapter: null` is Unplaced. `head` is the commit
 * the page read the split of. Answers `{ split }`, as the GET does.
 */
export interface PlaceBody {
	head: string;
	moves: { chapter: string | null; files: FileEntry[] }[];
}

/** `DELETE /api/r/:id/chapters` (CAR-539): the reviewer removes the split. Answers `{ split: null }`. */
export interface RemoveBody {
	head: string;
}

const LOWER_ULID = /^[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * A chapter id: a string that is a lowercase ULID (26 Crockford
 * characters). The store refuses any other, the page places none other,
 * and the address names only these.
 */
export const isChapterId = (value: unknown): value is string =>
	typeof value === "string" && LOWER_ULID.test(value);

const n = (count: number): string => count.toLocaleString("en-US");

/**
 * Untrusted text in a message: its first 40 characters, quoted; control
 * characters (C0 by JSON, DEL and C1 here), zero-width and bidirectional
 * characters and the byte-order mark escaped.
 */
const quoted = (text: string): string =>
	JSON.stringify(text.slice(0, 40)).replace(
		/[\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

/** Characters that draw nothing (beside what trim removes): Unicode's default-ignorable ones (zero-width, bidirectional, variation selectors, tags, fillers…) and controls. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu;

/** "a title of 121 characters: at most 120", or null. */
function length(
	what: string,
	text: string,
	max: number,
	min = 0,
): string | null {
	// Only bidi, zero-width or control characters show nothing: empty.
	if (min > 0 && text.replace(INVISIBLE, "").trim().length === 0) {
		return `an empty ${what}: ${n(min)} to ${n(max)} characters`;
	}
	if (text.length > max) {
		return `a${/^[aeiou]/.test(what) ? "n" : ""} ${what} of ${n(text.length)} characters: at most ${n(max)}`;
	}
	return null;
}

/**
 * The first limit or tree rule broken, as a sentence that names the limit
 * and what was sent; null when fine. Tree rules: ids are unique lowercase
 * ULIDs; a `parent` names another entry of the same list that has no
 * parent itself (two levels); `housekeeping` is on at most one entry,
 * which has no parent. `ranges`: the event's total of `old` and `new`
 * ranges.
 */
export function chaptersProblem(input: {
	chapters?: readonly {
		id: string;
		parent?: string;
		title?: string;
		intro?: string;
		housekeeping?: true;
	}[];
	overview?: string;
	flow?: readonly FlowStep[];
	ranges?: number;
}): string | null {
	const { chapters, overview, flow, ranges } = input;
	if (chapters) {
		if (chapters.length > CHAPTER_LIMITS.chapters) {
			return `${n(chapters.length)} chapters: at most ${n(CHAPTER_LIMITS.chapters)}`;
		}
		const byId = new Map<string, (typeof chapters)[number]>();
		for (const c of chapters) {
			if (!isChapterId(c.id)) {
				return `a chapter id that is not a lowercase ULID: ${quoted(c.id)}`;
			}
			if (byId.has(c.id)) return `the chapter id ${c.id} twice`;
			byId.set(c.id, c);
		}
		let housekeeping = 0;
		for (const c of chapters) {
			if (c.title !== undefined) {
				const p = length("title", c.title, CHAPTER_LIMITS.title, 1);
				if (p) return p;
			}
			if (c.intro !== undefined) {
				const p = length("intro", c.intro, CHAPTER_LIMITS.intro);
				if (p) return p;
			}
			if (c.parent !== undefined) {
				const parent = byId.get(c.parent);
				if (!parent || c.parent === c.id) {
					return `chapter ${c.id} under ${quoted(c.parent)}, which is not in the list`;
				}
				if (parent.parent !== undefined) {
					return `chapter ${c.id} under ${c.parent}, itself a subchapter: two levels at most`;
				}
			}
			if (c.housekeeping) {
				if (c.parent !== undefined) {
					return `housekeeping chapter ${c.id} is a subchapter: it must be top level`;
				}
				housekeeping++;
			}
		}
		if (housekeeping > 1) {
			return `${housekeeping} housekeeping chapters: at most 1`;
		}
	}
	if (overview !== undefined) {
		const p = length("overview", overview, CHAPTER_LIMITS.overview);
		if (p) return p;
	}
	if (flow) {
		if (flow.length > CHAPTER_LIMITS.flowSteps) {
			return `${n(flow.length)} flow steps: at most ${n(CHAPTER_LIMITS.flowSteps)}`;
		}
		for (const s of flow) {
			const p = length("flow step", s.step, CHAPTER_LIMITS.flowStep, 1);
			if (p) return p;
		}
	}
	if (ranges !== undefined && ranges > CHAPTER_LIMITS.ranges) {
		return `${n(ranges)} ranges in one event: at most ${n(CHAPTER_LIMITS.ranges)}`;
	}
	return null;
}
