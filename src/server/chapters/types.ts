/** ReviewChapters' views, checks, inputs, errors and source. */
import type { AgentIdentity } from "../../shared/agent.js";
import type { DiffRows } from "../../shared/chapterRows.js";
import type { FlowStep } from "../../shared/chapters.js";
import type { LayoutMap } from "../../shared/layout.js";
import type { ReviewView } from "../../shared/types.js";
import type { ChaptersEvent, CrbEvent } from "../review/events.js";
import type { PatchsetRecord } from "../review/fold.js";
import type {
	Contested,
	FileEntry,
	FileLines,
	Twice,
	Unmatched,
} from "./entries.js";
import type { foldChapters } from "./fold.js";
import type { ChaptersStore } from "./store.js";

export type ChaptersAuthor =
	| { kind: "human" }
	| { kind: "ai"; agent: AgentIdentity };

/** The review's head: the session's snapshot. */
export interface ChaptersHead {
	/** The snapshot id. */
	revision: string;
	/** Its head commit. */
	commit: string;
	/** Its patch set's number; null before the first. */
	patchset: number | null;
}

/** A write on another head than the review's. */
export class ChaptersHeadError extends Error {
	override name = "ChaptersHeadError";
	constructor(readonly now: { commit: string; patchset: number | null }) {
		super(
			`That is not the review's head: it is now ${now.commit} (${
				now.patchset === null ? "no patch set yet" : `patch set ${now.patchset}`
			}). Read the chapters again before writing.`,
		);
	}
}

/**
 * A split that can't be carried into the head (a predecessor's rows or
 * the line maps failed to read): fails the read, and a write that owes the
 * carry, which stores nothing. The engine's error is the `cause`, never
 * part of the message.
 */
export class ChaptersCarryError extends Error {
	override name = "ChaptersCarryError";
	constructor(
		/** The patch set the split can't be carried to (the message's number). */
		readonly patchset: number,
		cause: unknown,
	) {
		super(`The split can't be carried to patch set ${patchset}.`, { cause });
	}
}

/** A refused write: `message` names every fault; `check` is what a dry run would answer. */
export class ChaptersRefusedError extends Error {
	override name = "ChaptersRefusedError";
	constructor(
		message: string,
		readonly check?: ChaptersCheck,
	) {
		super(message);
	}
}

/**
 * A write from a session that is behind: another crb on the clone started
 * a newer patch set, so the one this review shows is read-only (as marks
 * are there). Whatever head the caller names: reading again answers the
 * same head, so the way on is to reload the review.
 */
export class ChaptersBehindError extends ChaptersRefusedError {
	override name = "ChaptersBehindError";
	constructor(
		readonly shown: number,
		readonly latest: number,
	) {
		super(
			`This review shows patch set ${shown}, which is read-only now: patch set ${latest} is the latest. Reload the review before changing its chapters.`,
		);
	}
}

/** Who wrote a text last, on which patch set, when. */
export interface TextAuthorView {
	by: "human" | "ai";
	agent?: AgentIdentity;
	patchset: number;
	/** ISO 8601. */
	at: string;
}

export interface ChapterView {
	id: string;
	number?: string;
	title: string;
	intro: string;
	closed?: true;
	housekeeping?: true;
	/** Lines as progress counts them: a file-level change counts none. */
	lines: number;
	reviewed: number;
	crossedOff: number;
	files: FileLines[];
	chapters?: ChapterView[];
	titleBy: TextAuthorView;
	introBy: TextAuthorView;
}

export interface LineCounts {
	lines: number;
	reviewed: number;
	crossedOff: number;
}

export interface ChaptersView {
	head: { commit: string; patchset: number | null; newer?: true };
	split: null | {
		by: "human" | "ai";
		agent?: AgentIdentity;
		patchset: number;
		at: string;
		overview: string;
		flow: FlowStep[];
		overviewBy: TextAuthorView;
		flowBy: TextAuthorView;
		chapters: ChapterView[];
		unplaced: FileLines[];
		/** Unplaced's counts: with the top-level chapters', progress's. */
		unplacedLines: LineCounts;
		lines: {
			placed: number;
			total: number;
			reviewed: number;
			crossedOff: number;
		};
		corrections: number;
		/** The carry was computed for this read and is not stored (Task 5). */
		computed?: true;
	};
}

export interface ChaptersCheck {
	stored: boolean;
	chapters: { id: string; number?: string; title: string; lines: number }[];
	lines: { placed: number; total: number };
	unplaced: FileLines[];
	/** Rows two chapters take, per pair and file: the first TWICE_LISTED. */
	twice: Twice[];
	/** Every row two chapters take, counted exactly. */
	contested: Contested;
	unmatched: Unmatched[];
	/** Every other reason the call is refused, one sentence each: each broken limit, a chapter with files and subchapters, a chapter the split lacks, "send replace: true", "Nothing to change". */
	faults: string[];
	/** This write made the head a patch set: for the host, not part of a tool's answer. */
	started?: true;
}

export interface ChapterInput {
	title: string;
	intro: string;
	files?: FileEntry[];
	closed?: boolean;
	housekeeping?: boolean;
	chapters?: ChapterInput[];
}
export interface SetChaptersInput {
	head: string;
	overview: string;
	flow: { step: string; chapter?: string }[];
	chapters: ChapterInput[];
	dryRun?: boolean;
	replace?: boolean;
}
export interface PlaceLinesInput {
	head: string;
	moves: { chapter: string | null; files: FileEntry[] }[];
	dryRun?: boolean;
}
export interface EditChapterInput {
	head: string;
	chapter: string;
	title?: string;
	intro?: string;
	overview?: string;
	flow?: FlowStep[];
}
export interface ArrangeItem {
	id?: string;
	title?: string;
	intro?: string;
	closed?: boolean;
	housekeeping?: boolean;
	chapters?: ArrangeItem[];
}
export interface ArrangeChaptersInput {
	head: string;
	chapters: ArrangeItem[];
	delete?: string[];
}

/** What ReviewChapters takes from the session, as functions. */
export interface ChaptersSource {
	store: ChaptersStore;
	/** The reviewer's slug (the events' actor). */
	slug: string;
	/** The review's head now (synchronous: the session's snapshot). */
	head(): ChaptersHead;
	/**
	 * The head's review as `progress` reads it (its files and marks), its
	 * commit, and whether the PR has a newer head that is no patch set.
	 */
	view(): Promise<{ commit: string; view: ReviewView; newer: boolean }>;
	/** The reviewer's patch sets, read now. */
	patchsets(): Promise<PatchsetRecord[]>;
	/**
	 * Makes the head with snapshot id `revision` a patch set when it is
	 * none (as a first mark does); true when this call started it. A
	 * StaleSnapshotError when the review moved off it.
	 */
	start(revision: string): Promise<boolean>;
	/** A patch set's changed rows (its full diff). */
	rows(record: PatchsetRecord): Promise<DiffRows>;
	/**
	 * The line maps from patch set `from` to patch set `to`, by `to`'s
	 * paths (the layout carry's, Traced.layoutMaps); null with no interdiff.
	 */
	maps(
		from: PatchsetRecord,
		to: PatchsetRecord,
	): Promise<Readonly<Record<string, LayoutMap>> | null>;
	/**
	 * A viewed head's snapshot (the page's `?head=`), against the base
	 * branch as it stands: its id and commit. Kept, so `rows` and `maps`
	 * read it by a record with its id (a stand-in when it is no patch set).
	 */
	viewed(oid: string): Promise<{ revision: string; commit: string }>;
}

/**
 * What a page read is of: an earlier patch set (as it was when it ended),
 * or a viewed head (a patch set's, or one that is none yet). None: the
 * review's head.
 */
export type ChaptersTarget = { patchset: number } | { head: string };

/** A snapshot in hand: its id and its head commit. */
export interface ChaptersAt {
	revision: string;
	commit: string;
}

/** What a split is read against: a snapshot, its rows and the patch sets its fold runs over. */
export interface SplitContext {
	head: ChaptersHead;
	rows: DiffRows;
	/** The patch sets, the head included (as the next one when it is none yet). */
	records: PatchsetRecord[];
	/** What a carry owed into the head needs, read ahead (#owed is synchronous). */
	carry: {
		rows: Map<string, DiffRows>;
		maps: Map<string, Readonly<Record<string, LayoutMap>> | null>;
		/**
		 * The carry couldn't be read (a set, which owes none, goes on): each
		 * owed carry holds no row, and is never stored.
		 */
		broken?: true;
	};
	/** The chapters fold of `events` over `records` (cached for the ref's tip). */
	fold(events: readonly CrbEvent[]): ReturnType<typeof foldChapters>;
}

/** What a write is built against: read before the store, checked again inside it. */
export interface Context extends SplitContext {
	view: ReviewView;
	newer: boolean;
}

/** One write: the events it stores and its check, or a refusal (thrown). */
export interface Built {
	events: ChaptersEvent[];
	summary: string;
	check?: ChaptersCheck;
	/** A set: it replaces the split, so no owed carry is stored before it. */
	replaces?: true;
}

/** The faults of one write, collected. */
export interface Faults {
	twice: Twice[];
	contested: Contested;
	unmatched: Unmatched[];
	faults: string[];
}
