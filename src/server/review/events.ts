import { monotonicFactory } from "ulid";
import {
	type ActivityKind,
	type AgentActivity,
	type AgentAnchor,
	type AgentIdentity,
	type AgentOrigin,
	type AgentStop,
	type AgentView,
	type AgentViewFrom,
	type AgentViewTarget,
	MAX_ACTIVITY_ENTRIES,
	MAX_AGENT_ERROR,
	MAX_AGENT_TEXT,
} from "../../shared/agent.js";
import {
	ARTIFACT_LIMITS,
	type ArtifactOrigin,
	isArtifactMediaType,
	isArtifactOrigin,
	isArtifactPath,
	isGithubArtifactName,
} from "../../shared/artifacts.js";
import {
	type ChapterEntry,
	type ChapterHolds,
	chaptersProblem,
	type FileHold,
	type FlowStep,
	OVERVIEW,
} from "../../shared/chapters.js";
import { isAssetId } from "../../shared/githubAssets.js";
import {
	BOOK_LIMITS,
	GLOSSARY_LIMITS,
	glossaryProblem,
} from "../../shared/glossary.js";
import {
	type LayoutCut,
	type LayoutJoin,
	type LayoutRow,
	MAX_LAYOUT_BY,
	MAX_LAYOUT_ENTRIES,
} from "../../shared/layout.js";
import { type LineRanges, parseRanges, size } from "../../shared/lineRanges.js";
import {
	MAX_GITHUB_THREAD_ID,
	MAX_MOVE_PATH,
	type MoveSnapshot,
	type ThreadRef,
} from "../../shared/rereview/moves.js";
import {
	cleanDefinition,
	cleanName,
	lengthProblem,
} from "../../shared/text.js";
import {
	type Analysis,
	type AskStatus,
	type Evidence,
	type Examples,
	PATHS,
	type Path,
	type Score,
	type Source,
	type SuggestionField,
	type Target,
	type TargetField,
} from "../../shared/triage.js";
import {
	analysisProblem,
	cleanValue,
	editProblem,
	isRemovable,
	suggestionProblem,
	TRIAGE_LIMITS,
	targetProblem,
} from "../../shared/triageLimits.js";
import type {
	ClusterState,
	DiffSide,
	ShapeCode,
	ThreadAnchorRef,
} from "../../shared/types.js";
import { oneLine } from "../agent/prompt.js";

export type { ShapeCode, ThreadAnchorRef };

/**
 * crb events, stored one JSON object per line in crb commit messages.
 * See docs/review-data-storage.md ("Commit format", "Events").
 */

/** Who wrote an event: the reviewer, an AI, or the deterministic engine. */
export type By = "human" | "ai" | "auto";

export interface EventBase {
	v: 1;
	/** Lowercase ULID. */
	id: string;
	/** Milliseconds since epoch. */
	ts: number;
	by: By;
	/** Reviewer slug. */
	actor: string;
	/** Informational only: never affects folding or coverage. */
	details?: Record<string, unknown>;
}

export interface ReviewCreatedEvent extends EventBase {
	type: "review-created";
	source: "github-pr";
	key: string;
	pr: {
		owner: string;
		repo: string;
		number: number;
		url: string;
		baseBranch: string;
		headBranch: string;
		headRepo: string;
	};
}

interface PatchsetStartedEvent extends EventBase {
	type: "patchset-started";
	patchset: number;
	/** The snapshot id. */
	revision: string;
	mergeBase: string;
	head: string;
	/** The patch set this one follows (its carries' source); none for PS1. */
	since?: number;
	shape?: ShapeCode;
	/** GitHub's base branch name when it started. */
	baseBranch?: string;
	interdiff?: "available" | "unavailable";
}

interface ClusterStateEvent extends EventBase {
	type: "cluster-state";
	/** The patch set's revision ID. */
	patchset: string;
	/** Cluster identity hash. */
	cluster: string;
	path: string;
	state: ClusterState;
	reason?: string;
}

/**
 * The reviewer marked part of a cluster: `lines` of it (lineRanges.ts: its
 * removed lines, then its added ones) reviewed or crossed off, one piece
 * of it in the since view. A new type, not a `cluster-state` field, so a
 * reader that predates it skips it and sees the cluster unreviewed (GitDB
 * 8: fails closed). The writer always puts a `cluster-state` unreviewed
 * for the whole cluster first, then these, in one commit: the cluster's
 * marks, whole. Only `by: "human"`. See docs/review-data-storage.md.
 */
interface LinesStateEvent extends EventBase {
	type: "lines-state";
	/** The patch set's snapshot id. */
	patchset: string;
	cluster: string;
	path: string;
	state: "reviewed" | "crossed-off";
	/** Normalized, non-empty. */
	lines: LineRanges;
}

/**
 * The reviewer's marks on the since view's pieces that own no line of the
 * patch set's snapshot (lines gone or reverted since patch set `since`),
 * in file `path`: every such line marked, by number on the since view's
 * sides (`old`: the compared head, or its rebase on the new base; `new`:
 * this head). The whole set for (since, path): the last one wins. They
 * never change a cluster's state, never carry. Only `by: "human"`.
 */
interface SinceLinesStateEvent extends EventBase {
	type: "since-lines-state";
	patchset: string;
	since: number;
	path: string;
	reviewed: { old: LineRanges; new: LineRanges };
	crossed: { old: LineRanges; new: LineRanges };
}

/** One cluster state carried from one patch set to the next. */
export interface CarriedEntry {
	/** The cluster in the `to` patch set. */
	key: string;
	/**
	 * The cluster in the `from` patch set it was carried from. Written only
	 * when it differs from `key` (the exact rule's usual case has them equal,
	 * and a key is 64 hex characters); a read entry always has it, parse
	 * fills in `key`.
	 */
	fromKey?: string;
	state: "reviewed" | "crossed-off";
}

/**
 * The engine's carry of human states from patch set `from` to patch set
 * `to` under one rule: one event per rule per start, never per cluster.
 * Only `by: "auto"`. The fold trusts an entry only when its source state
 * folds to a human state equal to it (fold.ts).
 */
export interface CarriedEvent extends EventBase {
	type: "carried";
	from: number;
	to: number;
	rule: "exact" | "rename";
	states: CarriedEntry[];
}

/**
 * Line marks carried into one cluster of the `to` patch set (CAR-195):
 * `lines` of it (its own line index) take `state` because the since view
 * doesn't show them (unchanged since the `from` patch set) and their
 * counterparts there, `fromLines` of cluster `fromKey` (as many, one to
 * one; the pairing isn't stored), held that human mark.
 */
export interface LinesCarriedEntry {
	key: string;
	fromKey: string;
	state: "reviewed" | "crossed-off";
	lines: LineRanges;
	fromLines: LineRanges;
}

/**
 * The engine's carry of line marks from patch set `from` to patch set
 * `to`: one event per start. Only `by: "auto"`. The fold trusts an entry
 * only when its source cluster holds a human mark (not itself carried)
 * that covers `fromLines` in that state, and fills only a target cluster
 * holding nothing but such carries (fold.ts).
 */
export interface LinesCarriedEvent extends EventBase {
	type: "lines-carried";
	from: number;
	to: number;
	states: LinesCarriedEntry[];
}

/**
 * One mark carried from a git hunk's key, as it was when the hunk was one
 * cluster, onto one of the pieces it is cut into now (CAR-156). Without
 * `from`, the hunk's whole mark; with `from` (the hunk's lines, in its own
 * line index), its line marks that cover them: the whole piece's when
 * `lines` is absent, else `lines` of the piece (in the piece's index, as
 * many as `from`).
 */
export interface SplitEntry {
	/** The piece. */
	key: string;
	/** The whole hunk's key before. */
	fromKey: string;
	state: "reviewed" | "crossed-off";
	from?: LineRanges;
	lines?: LineRanges;
}

/**
 * The engine's carry of a patch set's marks on whole hunks onto the pieces
 * its snapshot now cuts them into (whitespace-only runs, CAR-156), within
 * that patch set (`patchset`: its snapshot id). Written once, when the
 * pieces have no marks of their own. Only `by: "auto"`. The fold trusts an
 * entry only when the hunk's key holds that mark at that moment and the
 * piece holds nothing yet (fold.ts).
 */
interface SplitCarriedEvent extends EventBase {
	type: "split-carried";
	patchset: string;
	states: SplitEntry[];
}

/** One run of marks in a `line-marks` event: these lines take `state`. */
export interface LineMarksEntry {
	state: ClusterState;
	/** Old-side lines (the patch set's merge base; line 0: the file-level change). */
	old?: LineRanges;
	/** New-side lines (the patch set's head), from 1. */
	new?: LineRanges;
	/** Only on crossed-off. */
	reason?: string;
}

/**
 * The reviewer's marks by line (CAR-373): in patch set `patchset` (its
 * snapshot id), each entry's lines of file `path` take its state
 * (`unreviewed` clears them), in order; later events win. Never by
 * cluster: a cluster's state is derived from its lines. Only `by:
 * "human"`. See docs/review-data-storage.md, "Line marks".
 */
export interface LineMarksEvent extends EventBase {
	type: "line-marks";
	patchset: string;
	files: { path: string; marks: LineMarksEntry[] }[];
}

/**
 * Lines carried into file `path` of the `to` patch set: on each side, the
 * i-th line of `old`/`new` takes `state` from the i-th line of
 * `fromOld`/`fromNew` of file `fromPath` in the `from` patch set. Written
 * without the `from*` fields when they equal the target's (parse fills
 * them in). `rule`: a cluster's carry (`exact`, `rename`) or a line carry
 * (`lines`, CAR-195).
 */
export interface MarksCarriedEntry {
	path: string;
	fromPath?: string;
	rule: "exact" | "rename" | "lines";
	state: "reviewed" | "crossed-off";
	/**
	 * A short hash of the source lines' text (lineMarks.ts contentHash):
	 * a carried line counts only where the target lines read the same.
	 */
	check: string;
	old?: LineRanges;
	fromOld?: LineRanges;
	new?: LineRanges;
	fromNew?: LineRanges;
}

/**
 * The engine's carry of line marks from patch set `from` into `to`, in
 * the start's commit (CAR-373; replaces `carried` and `lines-carried`).
 * Only `by: "auto"`. The fold carries a line only when its source line
 * holds a mark in that state at that moment: the reviewer's own, or one
 * carried into it whose content check passes on the source's snapshot
 * (CAR-443, fold.ts).
 */
interface MarksCarriedEvent extends EventBase {
	type: "marks-carried";
	from: number;
	to: number;
	files: MarksCarriedEntry[];
}

/**
 * A reviewer's or agent's cluster layout of file `path` in patch set
 * `patchset` (its snapshot id): the cuts and joins that replace the default
 * clustering (CAR-240; spec 2026-11-22-cluster-layout-design.md). The latest
 * event for a (patchset, path) wins; both `null` returns the file to the
 * default layout. It holds boundaries before named rows, never lines or a
 * state: a layout cannot mark anything reviewed. `agent` is required when
 * `by` is "ai". Only `by: "human"` or `"ai"`.
 */
interface ClusterLayoutEvent extends EventBase {
	type: "cluster-layout";
	patchset: string;
	path: string;
	cuts: LayoutCut[] | null;
	joins: LayoutJoin[] | null;
	agent?: AgentIdentity;
}

/** One file's layout carried to a new patch set. */
export interface LayoutCarriedFile {
	path: string;
	cuts: LayoutCut[];
	joins: LayoutJoin[];
}

/**
 * The engine's carry of cluster layouts from patch set `from` to `to`
 * (CAR-240). Only `by: "auto"`. Packed across events under
 * MAX_LAYOUT_CARRIED_ENTRIES like `marks-carried`.
 */
export interface LayoutCarriedEvent extends EventBase {
	type: "layout-carried";
	from: number;
	to: number;
	files: LayoutCarriedFile[];
}

/**
 * A thread placed in a patch set by the reviewer (or an AI), overriding the
 * engine's own placement. `engine` is the tracer's version at the time.
 */
export interface ThreadPlacedEvent extends EventBase {
	type: "thread-placed";
	/** The thread's id (ReviewThread.id). */
	thread: string;
	/** The patch set number. */
	patchset: number;
	anchor: ThreadAnchorRef;
	engine: number;
}

/**
 * The reviewer moved a thread to lines of a snapshot (CAR-139), in their
 * private agent threads ref: `on` is the snapshot (filled in by the
 * server), `anchor` lines of it. Only a human moves a thread.
 */
interface ThreadMovedEvent extends EventBase {
	type: "thread-moved";
	thread: ThreadRef;
	on: MoveSnapshot;
	anchor: ThreadAnchorRef;
	engine: number;
}

/** The reviewer took back move `move` (a `thread-moved`, or a legacy `thread-placed`) of `thread`. */
interface ThreadMoveUndoneEvent extends EventBase {
	type: "thread-move-undone";
	thread: ThreadRef;
	move: string;
}

/** Parsed and validated only; not written in this milestone. */
interface ReviewClosedEvent extends EventBase {
	type: "review-closed";
	outcome: "merged" | "closed";
	mergeCommit?: string;
}

/**
 * The ref holding it was rewritten to one commit holding every event of its
 * history (docs/review-data-storage.md, "Compaction"): the old tip `from`,
 * of `commits` commits. Written by crb (`by: "auto"`), in every compacted
 * ref, last in that commit. A reader folds nothing from it; a client syncing
 * the ref replaces its copy with the compacted one instead of merging.
 */
interface CompactedEvent extends EventBase {
	type: "compacted";
	from: string;
	commits: number;
}

/**
 * Inbox events (`refs/crb/inbox/<reviewer>`, one ref per reviewer per repo):
 * the reviewer's own annotations of a PR on Home. Only a human writes them.
 * See docs/review-data-storage.md ("Inbox ref").
 */
interface PrSnoozedEvent extends EventBase {
	type: "pr-snoozed";
	/** PR number. */
	pr: number;
	/** Ms since epoch. */
	until: number;
	/** Activity on the PR after the snooze (its `updatedAt`) wakes it too. */
	wakeOnActivity: boolean;
}

interface PrWaitingOnEvent extends EventBase {
	type: "pr-waiting-on";
	pr: number;
	/** A GitHub login; the reviewer's own means "me". */
	who: string;
}

interface PrNoteEvent extends EventBase {
	type: "pr-note";
	pr: number;
	/** Empty clears the note. */
	text: string;
}

interface PrClearedEvent extends EventBase {
	type: "pr-cleared";
	pr: number;
	kind: "snooze" | "waiting";
}

export type InboxEvent =
	PrSnoozedEvent | PrWaitingOnEvent | PrNoteEvent | PrClearedEvent;

/**
 * Agent thread events (`refs/crb/reviews/<id>/reviewers/<reviewer>/agent/threads`):
 * the reviewer's private threads with their own agent. The agent may open a
 * thread and answer in one, never resolve one. A human's opened and message
 * events carry `details: { clientId }` (the store's dedupe; the fold ignores
 * it). See docs/review-data-storage.md ("Agent threads ref").
 */
interface AgentThreadOpenedEvent extends EventBase {
	type: "agent-thread-opened";
	/** Lowercase ULID. */
	thread: string;
	anchor: AgentAnchor;
	text: string;
	/** The text was cut at MAX_AGENT_TEXT. */
	truncated?: boolean;
	/** Required when by === "ai". */
	agent?: AgentIdentity;
	/** ai only: the request the agent opened it from (its text is the first message). */
	origin?: AgentOrigin;
	/** ai only: its text suggests resolving the GitHub thread (MCP `open` on one). */
	suggests?: "resolve";
	/** human only: the comparison on screen. */
	view?: AgentView;
}

interface AgentMessageEvent extends EventBase {
	type: "agent-message";
	thread: string;
	text: string;
	truncated?: boolean;
	agent?: AgentIdentity;
	stop?: AgentStop;
	activity?: AgentActivity[];
	/**
	 * ai only: the event id of the last human message the prompt included.
	 * A human message after it still waits for an answer.
	 */
	replyTo?: string;
	/** ai only, with stop "error": why the agent failed the turn (one line, ≤ MAX_AGENT_ERROR). */
	error?: string;
	/** human only: the comparison on screen. */
	view?: AgentView;
	/** ai only: the OID of the checkout the answer came from. */
	head?: string;
	/** ai only: the answer suggests resolving the thread. */
	suggests?: "resolve";
	/** ai only: the request this message came from; it answers nothing. */
	origin?: AgentOrigin;
}

/** The reviewer has seen the thread up to a message (a lowercase ULID). */
interface AgentThreadSeenEvent extends EventBase {
	type: "agent-thread-seen";
	thread: string;
	upTo: string;
}

interface AgentThreadResolvedEvent extends EventBase {
	type: "agent-thread-resolved";
	thread: string;
	resolved: boolean;
}

/**
 * The reviewer posted a ```comment block of an agent message to GitHub
 * (CAR-83): block `block` (0-based, by order in the message) of message
 * `message`, as `text` (what the box held), under the deterministic
 * `clientId` (agentCommentClientId). Human only: the agent can't post.
 */
interface AgentCommentPostedEvent extends EventBase {
	type: "agent-comment-posted";
	thread: string;
	message: string;
	block: number;
	clientId: string;
	/** The GitHub thread and comment (node ids) and the comment's link. */
	github: { thread: string; comment: string; url: string };
	text: string;
}

/**
 * The reviewer started a GitHub thread from a span conversation: it becomes
 * that GitHub thread's conversation (`github`, its node id). Human only.
 */
interface AgentThreadLinkedEvent extends EventBase {
	type: "agent-thread-linked";
	thread: string;
	github: string;
}

/** Agent threads are a conversation: a human's or the agent's, never automatic. */
export type AgentEvent = (
	| AgentThreadOpenedEvent
	| AgentMessageEvent
	| AgentThreadResolvedEvent
	| AgentThreadSeenEvent
	| AgentCommentPostedEvent
	| AgentThreadLinkedEvent
) & { by: "human" | "ai" };

/**
 * The reviewer's personal glossary (CAR-335), in
 * `refs/crb/reviews/<id>/reviewers/<reviewer>/glossary`: never pushed. A
 * define sets an entry's whole content (new, update, or restore after a
 * delete); synonym events are the reviewer's edits on top of it. The
 * agent changes synonyms only through a define. A human's carry
 * `details: { clientId }` (the store's dedupe). See
 * docs/review-data-storage.md ("Glossary ref").
 */
interface GlossaryDefinedEvent extends EventBase {
	type: "glossary-defined";
	/** Lowercase ULID. */
	entry: string;
	term: string;
	synonyms: string[];
	definition: string;
	/** Required when by === "ai". */
	agent?: AgentIdentity;
	/**
	 * The reviewer's Undo of a delete (human only): brings the deleted
	 * entry back as it was, so the fold keeps its last author (`by`).
	 */
	restore?: true;
}

interface GlossarySynonymAddedEvent extends EventBase {
	type: "glossary-synonym-added";
	entry: string;
	synonym: string;
}

interface GlossarySynonymRemovedEvent extends EventBase {
	type: "glossary-synonym-removed";
	entry: string;
	synonym: string;
}

interface GlossaryDeletedEvent extends EventBase {
	type: "glossary-deleted";
	entry: string;
	/** Required when by === "ai". */
	agent?: AgentIdentity;
}

/** The glossary is the reviewer's and their agent's, never automatic. */
export type GlossaryEvent = (
	| GlossaryDefinedEvent
	| GlossarySynonymAddedEvent
	| GlossarySynonymRemovedEvent
	| GlossaryDeletedEvent
) & { by: "human" | "ai" };

/**
 * A file attached to the review (CAR-438), in
 * `refs/crb/reviews/<id>/reviewers/<reviewer>/artifacts`. The event's id is
 * the version's id; its bytes are the blob at `<id>/<path>` in the commit's
 * tree. Never automatic.
 */
interface ArtifactAttachedEvent extends EventBase {
	type: "artifact-attached";
	/** The PR commit the file is pinned to. */
	commit: string;
	side: "base" | "head";
	path: string;
	/** The file's blob OID. */
	blob: string;
	mediaType: string;
	size: number;
	/** Required when by === "ai". */
	agent?: AgentIdentity;
	/**
	 * Set on (and only on) a version crb imported from the PR's artifacts on
	 * GitHub (CAR-575), written by "auto": where it came from, and the key a
	 * pull never imports twice by. A reader before this field drops such an
	 * event (it does not take "auto"), so an old crb shows no imports.
	 */
	origin?: ArtifactOrigin;
}

/**
 * A glossary book (CAR-377), in `refs/crb/books/<book-id>` of the user's
 * private books repo: a `book-named` creates it (the first) or renames it;
 * `book-deleted` hides it everywhere until a `book-restored`. Its entries
 * are glossary events in the same ref. See docs/review-data-storage.md
 * ("Books").
 */
interface BookNamedEvent extends EventBase {
	type: "book-named";
	/** 1–60 characters (BOOK_LIMITS.name). */
	name: string;
	/** Required when by === "ai". */
	agent?: AgentIdentity;
}

/** Hides a version (its event stays in history). */
interface ArtifactRemovedEvent extends EventBase {
	type: "artifact-removed";
	/** The id of the `artifact-attached` event. */
	version: string;
	agent?: AgentIdentity;
}

export type ArtifactEvent = (ArtifactAttachedEvent | ArtifactRemovedEvent) & {
	by: "human" | "ai" | "auto";
};

/**
 * The reviewer's sync toggle on one artifact path (CAR-613), in the same
 * ref: on, it pushes the path's versions to the PR's GitHub artifacts as
 * `name` (and the base side as githubBaseName(name)); off, it stops. The
 * latest per path wins. Only ever the reviewer's own click (by "human"):
 * an agent never makes a file visible on GitHub.
 */
interface ArtifactSyncEvent extends EventBase {
	type: "artifact-sync";
	path: string;
	on: boolean;
	/** The GitHub name it syncs as (isGithubArtifactName), kept across toggles. */
	name: string;
}

/**
 * A synced name's artifact number on GitHub (CAR-613), learned from a push
 * or a read (by "auto"): the pull recognises that artifact as the link's
 * GitHub side, never imports it. The latest per name wins (an artifact
 * deleted on GitHub and pushed again gets a new number).
 */
interface ArtifactLinkedEvent extends EventBase {
	type: "artifact-linked";
	name: string;
	number: number;
}

/**
 * The GitHub user-attachments asset a synced image's bytes were uploaded
 * as (CAR-623), by "auto": an upload can't be deleted, so the same bytes
 * are never sent twice. The latest per blob wins.
 */
interface ArtifactAssetEvent extends EventBase {
	type: "artifact-asset";
	blob: string;
	/** The asset's id (isAssetId); its URL is built from it. */
	asset: string;
}

type ArtifactLinkEvent =
	| (ArtifactSyncEvent & { by: "human" })
	| (ArtifactLinkedEvent & { by: "auto" })
	| (ArtifactAssetEvent & { by: "auto" });

interface BookDeletedEvent extends EventBase {
	type: "book-deleted";
	agent?: AgentIdentity;
}

interface BookRestoredEvent extends EventBase {
	type: "book-restored";
	agent?: AgentIdentity;
}

export type BookEvent = (
	| BookNamedEvent
	| BookDeletedEvent
	| BookRestoredEvent
) & { by: "human" | "ai" };

/**
 * A review's glossary ref uses a book (CAR-377), or stops using it: the
 * fold's order of adds is the clash precedence.
 */
interface GlossaryBookAddedEvent extends EventBase {
	type: "glossary-book-added";
	/** The book's id: a lowercase ULID. */
	book: string;
	agent?: AgentIdentity;
}

interface GlossaryBookRemovedEvent extends EventBase {
	type: "glossary-book-removed";
	book: string;
	agent?: AgentIdentity;
}

export type GlossaryBookEvent = (
	| GlossaryBookAddedEvent
	| GlossaryBookRemovedEvent
) & { by: "human" | "ai" };

/**
 * Review chapters (CAR-34), in the private ref
 * `refs/crb/reviews/<id>/reviewers/<reviewer>/chapters`: never pushed.
 * Each names its patch set (the snapshot id, as `line-marks` does) and
 * rows only: a chapters event never carries a mark (a `state`, `lines` or
 * `reviewed` key drops it). An agent's names its agent. See
 * docs/review-data-storage.md ("Chapters ref").
 */
interface ChaptersSetEvent extends EventBase {
	type: "chapters-set";
	patchset: string;
	overview: string;
	flow: FlowStep[];
	chapters: ChapterEntry[];
	holds: ChapterHolds[];
	agent?: AgentIdentity;
}

interface ChapterTextEvent extends EventBase {
	type: "chapter-text";
	patchset: string;
	/** A chapter id: `title`, `intro`; OVERVIEW: `overview`, `flow`. */
	chapter: string;
	title?: string;
	intro?: string;
	overview?: string;
	flow?: FlowStep[];
	agent?: AgentIdentity;
}

interface ChaptersArrangedEvent extends EventBase {
	type: "chapters-arranged";
	patchset: string;
	/** The whole tree in its new order; a chapter left out is deleted. */
	chapters: (Omit<ChapterEntry, "title" | "intro"> & {
		title?: string;
		intro?: string;
	})[];
	agent?: AgentIdentity;
}

interface RowsPlacedEvent extends EventBase {
	type: "rows-placed";
	patchset: string;
	/** `chapter: null`: to no chapter (Unplaced). */
	moves: { chapter: string | null; files: FileHold[] }[];
	agent?: AgentIdentity;
}

interface ChaptersCarriedEvent extends EventBase {
	type: "chapters-carried";
	patchset: string;
	/** The predecessor's snapshot id. */
	from: string;
	holds: ChapterHolds[];
}

export type ChaptersEvent =
	| ((
			| ChaptersSetEvent
			| ChapterTextEvent
			| ChaptersArrangedEvent
			| RowsPlacedEvent
	  ) & { by: "human" | "ai" })
	| (ChaptersCarriedEvent & { by: "auto" });

const CHAPTERS_TYPES: ReadonlySet<string> = new Set<ChaptersEvent["type"]>([
	"chapters-set",
	"chapter-text",
	"chapters-arranged",
	"rows-placed",
	"chapters-carried",
]);

export const isChaptersEvent = (e: CrbEvent): e is ChaptersEvent =>
	CHAPTERS_TYPES.has(e.type);

/**
 * The triage Overview (CAR-604), in the private ref
 * `refs/crb/reviews/<id>/reviewers/<reviewer>/triage`: never pushed. The
 * agent's analyses, the reviewer's edits and decisions on top of them, the
 * path they chose and what it posted. `head` is the PR head an event is
 * about. No mark, ever: docs/review-data-storage.md ("Triage ref").
 */
interface TriageRequestedEvent extends EventBase {
	type: "triage-requested";
	/** `auto`: the setting asked. */
	by: "human" | "auto";
	head: string;
	/** The review conversation and the question it holds (lowercase ULIDs). */
	thread: string;
	message: string;
}

/** The analysis's id is the event's. */
interface TriageSetEvent extends EventBase, Analysis {
	type: "triage-set";
	by: "ai";
	agent: AgentIdentity;
}

/**
 * Exactly one of: `value` (the field is now this), `cleared` (the field is
 * the agent's again), `removed` or `restored` (the item, with no `field`),
 * or `added` with a `value` (a new ask of the reviewer's).
 */
interface TriageEditEvent extends EventBase {
	type: "triage-edit";
	by: "human";
	head: string;
	/** The analysis on screen; null with none. */
	analysis: string | null;
	target: Target;
	field?: TargetField;
	value?: string | Score;
	cleared?: true;
	removed?: true;
	restored?: true;
	added?: true;
}

interface TriageSuggestionEvent extends EventBase {
	type: "triage-suggestion";
	by: "human";
	/** The analysis that made it. */
	analysis: string;
	target: Target;
	field: SuggestionField;
	decision: "accepted" | "dismissed";
	/** The suggested value decided on; true for `presence`. */
	value: string | Score | true;
}

interface TriagePathEvent extends EventBase {
	type: "triage-path";
	by: "human";
	head: string;
	path: Path;
	/** What is about to post; never on `quick`. `next`: whose turn it is after. */
	post?: {
		/** `tri.<lowercase ULID>`. */
		clientId: string;
		asks: { id: string; text: string }[];
		next: "author" | "kept";
	};
}

/** What became of a path's `post`: GitHub's review, or why there certainly is none. */
interface TriagePostedEvent extends EventBase {
	type: "triage-posted";
	by: "human";
	clientId: string;
	/** GitHub's node id for the review; with its link where GitHub gave one. */
	review?: string;
	url?: string;
	/**
	 * With `review`: the steps after it (a Comment's dismissal of the
	 * reviewer's own verdict, their turn kept) aren't all done. A later one
	 * without it: they are.
	 */
	unfinished?: true;
	failed?: string;
}

export type TriageEvent =
	| TriageRequestedEvent
	| TriageSetEvent
	| TriageEditEvent
	| TriageSuggestionEvent
	| TriagePathEvent
	| TriagePostedEvent;

/** Who writes each type. */
const TRIAGE_BY: Record<TriageEvent["type"], readonly By[]> = {
	"triage-requested": ["human", "auto"],
	"triage-set": ["ai"],
	"triage-edit": ["human"],
	"triage-suggestion": ["human"],
	"triage-path": ["human"],
	"triage-posted": ["human"],
};
const TRIAGE_TYPES: ReadonlySet<string> = new Set(Object.keys(TRIAGE_BY));

export const isTriageEvent = (e: CrbEvent): e is TriageEvent =>
	TRIAGE_TYPES.has(e.type);

/**
 * Whether `e` changes the review's triage: an analysis, an edit, a decision,
 * a path or what it posted. Asking for an analysis alone changes nothing.
 */
export const isTriageChange = (e: CrbEvent): e is TriageEvent =>
	isTriageEvent(e) && e.type !== "triage-requested";

export type CrbEvent =
	| ReviewCreatedEvent
	| PatchsetStartedEvent
	| ClusterStateEvent
	| LinesStateEvent
	| SinceLinesStateEvent
	| CarriedEvent
	| LinesCarriedEvent
	| SplitCarriedEvent
	| LineMarksEvent
	| MarksCarriedEvent
	| ClusterLayoutEvent
	| LayoutCarriedEvent
	| ThreadPlacedEvent
	| ThreadMovedEvent
	| ThreadMoveUndoneEvent
	| ReviewClosedEvent
	| CompactedEvent
	| InboxEvent
	| AgentEvent
	| GlossaryEvent
	| ArtifactEvent
	| ArtifactLinkEvent
	| BookEvent
	| GlossaryBookEvent
	| ChaptersEvent
	| TriageEvent;

export type CrbEventType = CrbEvent["type"];
export type EventOf<T extends CrbEventType> = Extract<CrbEvent, { type: T }>;
export type EventPayload<T extends CrbEventType> = Omit<
	EventOf<T>,
	keyof EventBase | "type"
> & { details?: Record<string, unknown> };

const SLUG = /^[a-z0-9-]{1,64}$/;
/** A GitHub login. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** The latest moment a JS Date holds (ms): later `until`s are skipped on read. */
const MAX_DATE_MS = 8.64e15;
/** Longest note a reader keeps (the API's write limit is lower). */
const MAX_NOTE_READ = 2000;
const INBOX_TYPES: readonly string[] = [
	"pr-snoozed",
	"pr-waiting-on",
	"pr-note",
	"pr-cleared",
] satisfies InboxEvent["type"][];
const LOWER_ULID = /^[0-9a-hjkmnp-tv-z]{26}$/;
const CLUSTER_STATES: readonly string[] = [
	"unreviewed",
	"reviewed",
	"crossed-off",
] satisfies ClusterState[];
const CARRIED_STATES: readonly string[] = [
	"reviewed",
	"crossed-off",
] satisfies CarriedEntry["state"][];
const SHAPES: readonly string[] = [
	"S1",
	"S3",
	"S4a",
	"S4b",
	"S4c",
	"S5",
	"S6",
	"S7",
] satisfies ShapeCode[];
/** A cluster key: sha256 hex, repeats suffixed `:2`, `:3`… (diff/identity.ts). */
const CLUSTER_KEY = /^[0-9a-f]{64}(?::[1-9][0-9]*)?$/;
/** At most this many files in one `line-marks` or `marks-carried` event (writers split). */
export const MAX_EVENT_FILES = 2000;
/** At most this many marks for one file of a `line-marks` event. */
export const MAX_FILE_MARKS = 4000;
/** At most this many line ranges in one `line-marks` or `marks-carried` event. */
const MAX_EVENT_RANGES = 200_000;

/** A `line-marks` entry's or `marks-carried` entry's ranges, every side. */
function rangeCount(item: LineMarksEntry | MarksCarriedEntry): number {
	return (
		(item.old?.length ?? 0) +
		(item.new?.length ?? 0) +
		("fromOld" in item ? (item.fromOld?.length ?? 0) : 0) +
		("fromNew" in item ? (item.fromNew?.length ?? 0) : 0)
	);
}

/**
 * Items packed into events under the caps: at most MAX_EVENT_FILES items,
 * MAX_EVENT_RANGES ranges and a quarter of MAX_EVENT_BYTES of JSON each
 * (the rest of an event is small), in order.
 */
function pack<T>(items: T[], ranges: (item: T) => number): T[][] {
	const out: T[][] = [];
	let current: T[] = [];
	let r = 0;
	let bytes = 0;
	for (const item of items) {
		const ir = ranges(item);
		const ib = Buffer.byteLength(JSON.stringify(item)) + 1;
		if (
			current.length > 0 &&
			(current.length >= MAX_EVENT_FILES ||
				r + ir > MAX_EVENT_RANGES ||
				bytes + ib > MAX_EVENT_BYTES / 4)
		) {
			out.push(current);
			current = [];
			r = 0;
			bytes = 0;
		}
		current.push(item);
		r += ir;
		bytes += ib;
	}
	if (current.length > 0) out.push(current);
	return out;
}

/**
 * A write's `line-marks` files as the `files` of one event or more, each
 * under the caps (a file's marks split across entries of its path where
 * they don't fit one: later entries apply after, and the marks of one
 * write never overlap).
 */
export function packLineMarks(
	files: LineMarksEvent["files"],
): LineMarksEvent["files"][] {
	const pieces: LineMarksEvent["files"] = [];
	for (const file of files) {
		for (const marks of pack(file.marks, rangeCount)) {
			for (let i = 0; i < marks.length; i += MAX_FILE_MARKS) {
				pieces.push({
					path: file.path,
					marks: marks.slice(i, i + MAX_FILE_MARKS),
				});
			}
		}
	}
	return pack(pieces, (f) => f.marks.reduce((n, m) => n + rangeCount(m), 0));
}

/** Carry entries as the `files` of one `marks-carried` event or more, each under the caps. */
export function packCarries(
	entries: MarksCarriedEntry[],
): MarksCarriedEntry[][] {
	return pack(entries, rangeCount);
}
/**
 * At most this many cuts and joins in all the files of one `layout-carried`
 * event (a file holds at most MAX_LAYOUT_ENTRIES); writers split with
 * `packLayoutCarries`.
 */
export const MAX_LAYOUT_CARRIED_ENTRIES = 20_000;

/** Carried layout files as the `files` of one `layout-carried` event or more, each under the caps. */
export function packLayoutCarries(
	files: LayoutCarriedFile[],
): LayoutCarriedFile[][] {
	return pack(files, (f) => f.cuts.length + f.joins.length).flatMap((group) => {
		// `pack` caps by ranges against MAX_EVENT_RANGES; this cap is smaller.
		const out: LayoutCarriedFile[][] = [];
		let current: LayoutCarriedFile[] = [];
		let n = 0;
		for (const f of group) {
			const c = f.cuts.length + f.joins.length;
			if (current.length > 0 && n + c > MAX_LAYOUT_CARRIED_ENTRIES) {
				out.push(current);
				current = [];
				n = 0;
			}
			current.push(f);
			n += c;
		}
		if (current.length > 0) out.push(current);
		return out;
	});
}
/** A carry's content check (lineMarks.ts contentHash). */
const CHECK = /^[0-9a-f]{16}$/;
const SIDES: readonly string[] = ["LEFT", "RIGHT"];
/** A full commit ID (SHA-1 or SHA-256). */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ACTIVITY_KINDS: readonly string[] = [
	"read",
	"edit",
	"delete",
	"move",
	"search",
	"execute",
	"think",
	"fetch",
	"switch_mode",
	"other",
] satisfies ActivityKind[];
const AGENT_STOPS: readonly string[] = [
	"end_turn",
	"max_tokens",
	"max_turn_requests",
	"refusal",
	"cancelled",
	"error",
] satisfies AgentStop[];

export function isSlug(value: string): boolean {
	return SLUG.test(value);
}

/** A lowercase ULID: event ids, review ids, agent thread ids. */
export function isLowerUlid(value: string): boolean {
	return LOWER_ULID.test(value);
}

const nextUlid = monotonicFactory();

/** The largest time a ULID encodes (48 bits of milliseconds). */
const MAX_ULID_TIME = 2 ** 48 - 1;

export function newEvent<T extends CrbEventType>(
	type: T,
	actor: string,
	payload: EventPayload<T>,
	by: By = "human",
	/** Milliseconds since epoch; defaults to now. */
	ts: number = Date.now(),
	/**
	 * Informational only (the fold ignores it), merged over the payload's
	 * own: e.g. a preset's tag (CAR-334).
	 */
	details?: Record<string, unknown>,
): EventOf<T> {
	// Before the factory sees it: a time it can't encode would stay its
	// latest, and every later id, of any type, would fail to encode.
	if (!Number.isInteger(ts) || ts < 0 || ts > MAX_ULID_TIME) {
		throw new Error(
			`An event's time must be an integer from 0 to ${MAX_ULID_TIME} ms, not ${ts}`,
		);
	}
	const own = (payload as { details?: Record<string, unknown> }).details;
	return {
		v: 1,
		id: nextUlid(ts).toLowerCase(),
		type,
		ts,
		by,
		actor,
		...payload,
		...(details ? { details: { ...own, ...details } } : {}),
	} as unknown as EventOf<T>;
}

/** Throws unless the event follows the write rules and readers would keep it. */
/**
 * The longest `line-marks`, `marks-carried`, `cluster-layout`,
 * `layout-carried` or chapters event (CAR-34) a writer writes (JSON
 * bytes).
 */
export const MAX_EVENT_BYTES = 4 * 1024 * 1024;
const SIZE_CAPPED = new Set<CrbEvent["type"]>([
	"line-marks",
	"marks-carried",
	"cluster-layout",
	"layout-carried",
	"chapters-set",
	"chapter-text",
	"chapters-arranged",
	"rows-placed",
	"chapters-carried",
]);

export function validateForWrite(e: CrbEvent): void {
	if (
		SIZE_CAPPED.has(e.type) &&
		Buffer.byteLength(JSON.stringify(e)) > MAX_EVENT_BYTES
	) {
		throw new Error(`Refusing to write a ${e.type} event over its size cap`);
	}
	if (e.type === "cluster-state" && e.by !== "human") {
		throw new Error("cluster-state events must be written by a human");
	}
	if (
		(e.type === "lines-state" ||
			e.type === "since-lines-state" ||
			e.type === "line-marks") &&
		e.by !== "human"
	) {
		throw new Error(`${e.type} events must be written by a human`);
	}
	if (INBOX_TYPES.includes(e.type) && e.by !== "human") {
		throw new Error(`${e.type} events must be written by a human`);
	}
	if (
		(e.type === "carried" ||
			e.type === "split-carried" ||
			e.type === "lines-carried" ||
			e.type === "marks-carried") &&
		e.by !== "auto"
	) {
		throw new Error(`${e.type} events must be written by auto (the engine)`);
	}
	if (e.type === "cluster-layout" && e.by !== "human" && e.by !== "ai") {
		throw new Error("cluster-layout events must be written by a human or ai");
	}
	if (e.type === "cluster-layout" && e.by === "ai" && !e.agent) {
		throw new Error("cluster-layout events by ai must name their agent");
	}
	if (e.type === "layout-carried" && e.by !== "auto") {
		throw new Error(
			"layout-carried events must be written by auto (the engine)",
		);
	}
	if (e.type === "thread-placed" && e.by === "auto") {
		throw new Error("thread-placed events must be written by a human or ai");
	}
	if (
		(e.type === "thread-moved" || e.type === "thread-move-undone") &&
		e.by !== "human"
	) {
		throw new Error(`${e.type} events must be written by a human`);
	}
	if (e.type === "compacted" && e.by !== "auto") {
		throw new Error("compacted events must be written by auto (crb)");
	}
	if (e.type === "agent-thread-resolved" && e.by !== "human") {
		throw new Error("agent-thread-resolved events must be written by a human");
	}
	if (e.type === "agent-thread-seen" && e.by !== "human") {
		throw new Error("agent-thread-seen events must be written by a human");
	}
	if (e.type === "agent-comment-posted" && e.by !== "human") {
		throw new Error("agent-comment-posted events must be written by a human");
	}
	if (e.type === "agent-thread-linked" && e.by !== "human") {
		throw new Error("agent-thread-linked events must be written by a human");
	}
	if (
		(e.type === "glossary-synonym-added" ||
			e.type === "glossary-synonym-removed") &&
		e.by !== "human"
	) {
		throw new Error(`${e.type} events must be written by a human`);
	}
	if (isChaptersEvent(e)) {
		const problem = chaptersWriteProblem(e);
		if (problem) throw new Error(problem);
	}
	if (isTriageEvent(e)) {
		const problem = triageWriteProblem(e);
		if (problem) throw new Error(problem);
	}
	if (parseEvent(JSON.parse(JSON.stringify(e))) === null) {
		throw new Error(`Refusing to write an invalid ${e.type} event`);
	}
}

/** One summary line, a blank line, then one JSON event per line. */
export function serializeCommitMessage(
	summary: string,
	events: CrbEvent[],
): string {
	const line = summary.replace(/\s*[\r\n]+\s*/g, " ").trim() || "crb";
	return `${line}\n\n${events.map((e) => `${JSON.stringify(e)}\n`).join("")}`;
}

/**
 * Whether an event is something someone did (a mark, a start, a message):
 * false for crb's own bookkeeping (compaction's `compacted` marker), whose
 * `ts` is when crb wrote it, and for a chapters event (a split is no
 * progress). Every "last acted" or "latest activity" reads
 * only these.
 */
export function isActivity(e: CrbEvent): boolean {
	// A chapters or triage event is in its own ref: one forged into another
	// ref must not read as the reviewer's activity.
	return e.type !== "compacted" && !isChaptersEvent(e) && !isTriageEvent(e);
}

/**
 * Reads the events from a commit message. The message is untrusted: the
 * summary line, blank or invalid lines, unknown types and versions, and
 * malformed events are skipped, and so is any cluster-state not written by a
 * human. Duplicate ids are kept; the fold deduplicates.
 */
export function parseEventLines(message: string): CrbEvent[] {
	const events: CrbEvent[] = [];
	for (const line of message.split(/\r?\n/).slice(1)) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			continue;
		}
		const event = parseEvent(value);
		if (event) events.push(event);
	}
	return events;
}

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isStr = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0;
const isPosInt = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) > 0;
const isSide = (value: unknown): value is DiffSide =>
	value === "LEFT" || value === "RIGHT";

/** `{ old, new }` line ranges, or null. */
function parseSides(
	value: unknown,
): { old: LineRanges; new: LineRanges } | null {
	if (!isObj(value)) return null;
	const old = parseRanges(value.old);
	const fresh = parseRanges(value.new);
	return old && fresh ? { old, new: fresh } : null;
}

/**
 * An entry's `old` and `new` real line ranges: each absent or a non-empty
 * range list (new-side lines start at 1; old-side line 0 is the file-level
 * change), at least one present; null when not.
 */
function parseLineSides(
	value: Obj,
): { old?: LineRanges; new?: LineRanges } | null {
	const out: { old?: LineRanges; new?: LineRanges } = {};
	for (const side of ["old", "new"] as const) {
		if (value[side] === undefined) continue;
		const ranges = parseRanges(value[side]);
		if (!ranges || ranges.length === 0) return null;
		const [first] = ranges as [[number, number]];
		// New-side lines start at 1; old-side line 0 (the file-level
		// change) only alone, never merged into a run of lines.
		if (side === "new" && first[0] < 1) return null;
		if (side === "old" && first[0] === 0 && first[1] !== 1) return null;
		out[side] = ranges;
	}
	return out.old || out.new ? out : null;
}

/** A layout never holds a state: any of these fields drops the event. */
const hasMarkField = (o: Obj): boolean =>
	"state" in o || "lines" in o || "reviewed" in o;

/** A layout row: `["o"|"n", positive safe integer]`. */
function parseLayoutRow(raw: unknown): LayoutRow | null {
	if (
		!Array.isArray(raw) ||
		raw.length !== 2 ||
		(raw[0] !== "o" && raw[0] !== "n") ||
		!isPosInt(raw[1])
	) {
		return null;
	}
	return [raw[0], raw[1]];
}

/** A cut's side: a line number, or null (the run's end on that side). */
const parseCutSide = (raw: unknown): number | null | undefined =>
	raw === null ? null : isPosInt(raw) ? raw : undefined;

/** A cut's or join's author: non-empty, at most MAX_LAYOUT_BY code points. */
const isLayoutBy = (by: unknown): by is string =>
	isStr(by) && [...by].length <= MAX_LAYOUT_BY;

/**
 * The `cuts` and `joins` of a layout, ≤ MAX_LAYOUT_ENTRIES in all, or null
 * when anything is malformed. (Both `null` is the caller's reset.)
 */
function parseLayoutEntries(
	cuts: unknown,
	joins: unknown,
): { cuts: LayoutCut[]; joins: LayoutJoin[] } | null {
	if (!Array.isArray(cuts) || !Array.isArray(joins)) return null;
	if (cuts.length + joins.length > MAX_LAYOUT_ENTRIES) return null;
	const outCuts: LayoutCut[] = [];
	for (const c of cuts) {
		if (!isObj(c) || hasMarkField(c)) return null;
		const o = parseCutSide(c.o);
		const n = parseCutSide(c.n);
		if (o === undefined || n === undefined || (o === null && n === null))
			return null;
		if (!isLayoutBy(c.by)) return null;
		outCuts.push({ o, n, by: c.by });
	}
	const outJoins: LayoutJoin[] = [];
	for (const j of joins) {
		if (!isObj(j) || hasMarkField(j)) return null;
		const after = parseLayoutRow(j.after);
		const before = parseLayoutRow(j.before);
		if (!after || !before || !isLayoutBy(j.by)) return null;
		outJoins.push({ after, before, by: j.by });
	}
	return { cuts: outCuts, joins: outJoins };
}

/** Returns a clean copy holding only known fields, or null to skip it. */
function parseEvent(raw: unknown): CrbEvent | null {
	if (!isObj(raw) || raw.v !== 1) return null;
	const { id, ts, by, actor, details } = raw;
	if (typeof id !== "string" || !LOWER_ULID.test(id)) return null;
	if (!Number.isSafeInteger(ts) || (ts as number) < 0) return null;
	if (by !== "human" && by !== "ai" && by !== "auto") return null;
	if (typeof actor !== "string" || !isSlug(actor)) return null;
	const base = {
		v: 1 as const,
		id,
		ts: ts as number,
		by: by as By,
		actor,
		...(isObj(details) ? { details } : {}),
	};

	switch (raw.type) {
		case "review-created": {
			const { source, key, pr } = raw;
			if (source !== "github-pr" || !isStr(key) || !isObj(pr)) return null;
			const { owner, repo, number, url, baseBranch, headBranch, headRepo } = pr;
			if (
				!isStr(owner) ||
				!isStr(repo) ||
				!isPosInt(number) ||
				!isStr(url) ||
				!isStr(baseBranch) ||
				!isStr(headBranch) ||
				!isStr(headRepo)
			) {
				return null;
			}
			return {
				...base,
				type: "review-created",
				source,
				key,
				pr: { owner, repo, number, url, baseBranch, headBranch, headRepo },
			};
		}
		case "patchset-started": {
			const { patchset, revision, mergeBase, head } = raw;
			const { since, shape, baseBranch, interdiff } = raw;
			if (
				!isPosInt(patchset) ||
				!isStr(revision) ||
				!isStr(mergeBase) ||
				!isStr(head)
			) {
				return null;
			}
			// The optional fields: absent (older events), or well-formed.
			if (since !== undefined && (!isPosInt(since) || since >= patchset)) {
				return null;
			}
			if (
				shape !== undefined &&
				(typeof shape !== "string" || !SHAPES.includes(shape))
			) {
				return null;
			}
			if (baseBranch !== undefined && !isStr(baseBranch)) return null;
			if (
				interdiff !== undefined &&
				interdiff !== "available" &&
				interdiff !== "unavailable"
			) {
				return null;
			}
			return {
				...base,
				type: "patchset-started",
				patchset,
				revision,
				mergeBase,
				head,
				...(since !== undefined ? { since } : {}),
				...(shape !== undefined ? { shape: shape as ShapeCode } : {}),
				...(baseBranch !== undefined ? { baseBranch } : {}),
				...(interdiff !== undefined ? { interdiff } : {}),
			};
		}
		case "carried": {
			// Fail safe: only the engine carries, and only human states.
			if (base.by !== "auto") return null;
			const { from, to, rule, states } = raw;
			if (!isPosInt(from) || !isPosInt(to) || from >= to) return null;
			if (rule !== "exact" && rule !== "rename") return null;
			if (!Array.isArray(states)) return null;
			const entries: CarriedEntry[] = [];
			for (const entry of states) {
				if (!isObj(entry)) return null;
				const { key, state } = entry;
				// Absent: carried from the same key.
				const fromKey = entry.fromKey === undefined ? key : entry.fromKey;
				if (
					typeof key !== "string" ||
					!CLUSTER_KEY.test(key) ||
					typeof fromKey !== "string" ||
					!CLUSTER_KEY.test(fromKey) ||
					typeof state !== "string" ||
					!CARRIED_STATES.includes(state)
				) {
					return null;
				}
				entries.push({
					key,
					fromKey,
					state: state as CarriedEntry["state"],
				});
			}
			return { ...base, type: "carried", from, to, rule, states: entries };
		}
		case "lines-carried": {
			// Fail safe: only the engine carries, and only human marks.
			if (base.by !== "auto") return null;
			const { from, to, states } = raw;
			if (!isPosInt(from) || !isPosInt(to) || from >= to) return null;
			if (!Array.isArray(states)) return null;
			const entries: LinesCarriedEntry[] = [];
			for (const entry of states) {
				if (!isObj(entry)) return null;
				const { key, fromKey, state } = entry;
				const lines = parseRanges(entry.lines);
				const fromLines = parseRanges(entry.fromLines);
				if (
					typeof key !== "string" ||
					!CLUSTER_KEY.test(key) ||
					typeof fromKey !== "string" ||
					!CLUSTER_KEY.test(fromKey) ||
					typeof state !== "string" ||
					!CARRIED_STATES.includes(state) ||
					!lines ||
					!fromLines ||
					lines.length === 0 ||
					size(lines) !== size(fromLines)
				) {
					return null;
				}
				entries.push({
					key,
					fromKey,
					state: state as LinesCarriedEntry["state"],
					lines,
					fromLines,
				});
			}
			return { ...base, type: "lines-carried", from, to, states: entries };
		}
		case "split-carried": {
			// Fail safe: only the engine carries, and only marks a hunk had.
			if (base.by !== "auto") return null;
			const { patchset, states } = raw;
			if (!isStr(patchset) || !Array.isArray(states)) return null;
			const entries: SplitEntry[] = [];
			for (const entry of states) {
				if (!isObj(entry)) return null;
				const { key, fromKey, state } = entry;
				const from =
					entry.from === undefined ? undefined : parseRanges(entry.from);
				const lines =
					entry.lines === undefined ? undefined : parseRanges(entry.lines);
				if (
					typeof key !== "string" ||
					!CLUSTER_KEY.test(key) ||
					typeof fromKey !== "string" ||
					!CLUSTER_KEY.test(fromKey) ||
					typeof state !== "string" ||
					!CARRIED_STATES.includes(state) ||
					from === null ||
					lines === null ||
					(from !== undefined && from.length === 0) ||
					(lines !== undefined &&
						(from === undefined ||
							lines.length === 0 ||
							size(lines) !== size(from)))
				) {
					return null;
				}
				entries.push({
					key,
					fromKey,
					state: state as SplitEntry["state"],
					...(from ? { from } : {}),
					...(lines ? { lines } : {}),
				});
			}
			return { ...base, type: "split-carried", patchset, states: entries };
		}
		case "line-marks": {
			// Fail safe: only a human marks lines.
			if (base.by !== "human") return null;
			const { patchset, files } = raw;
			if (
				!isStr(patchset) ||
				!Array.isArray(files) ||
				files.length === 0 ||
				files.length > MAX_EVENT_FILES
			) {
				return null;
			}
			const out: LineMarksEvent["files"] = [];
			let ranges = 0;
			for (const file of files) {
				if (!isObj(file) || !isStr(file.path)) return null;
				if (
					!Array.isArray(file.marks) ||
					file.marks.length === 0 ||
					file.marks.length > MAX_FILE_MARKS
				) {
					return null;
				}
				const marks: LineMarksEntry[] = [];
				for (const entry of file.marks) {
					if (!isObj(entry)) return null;
					const { state, reason } = entry;
					const sides = parseLineSides(entry);
					ranges += (sides?.old?.length ?? 0) + (sides?.new?.length ?? 0);
					if (
						!sides ||
						ranges > MAX_EVENT_RANGES ||
						typeof state !== "string" ||
						!CLUSTER_STATES.includes(state) ||
						(reason !== undefined &&
							(typeof reason !== "string" || state !== "crossed-off"))
					) {
						return null;
					}
					marks.push({
						state: state as ClusterState,
						...sides,
						...(reason !== undefined ? { reason } : {}),
					});
				}
				out.push({ path: file.path, marks });
			}
			return { ...base, type: "line-marks", patchset, files: out };
		}
		case "marks-carried": {
			// Fail safe: only the engine carries, and only human marks.
			if (base.by !== "auto") return null;
			const { from, to, files } = raw;
			if (!isPosInt(from) || !isPosInt(to) || from >= to) return null;
			if (!Array.isArray(files) || files.length > MAX_EVENT_FILES) return null;
			const out: MarksCarriedEntry[] = [];
			let ranges = 0;
			for (const entry of files) {
				if (!isObj(entry)) return null;
				const { path, rule, state, check } = entry;
				const fromPath = entry.fromPath === undefined ? path : entry.fromPath;
				const sides = parseLineSides(entry);
				const fromSides = parseLineSides({
					old: entry.fromOld === undefined ? entry.old : entry.fromOld,
					new: entry.fromNew === undefined ? entry.new : entry.fromNew,
				});
				ranges +=
					(sides?.old?.length ?? 0) +
					(sides?.new?.length ?? 0) +
					(fromSides?.old?.length ?? 0) +
					(fromSides?.new?.length ?? 0);
				if (
					ranges > MAX_EVENT_RANGES ||
					!isStr(path) ||
					!isStr(fromPath) ||
					typeof check !== "string" ||
					!CHECK.test(check) ||
					(rule !== "exact" && rule !== "rename" && rule !== "lines") ||
					typeof state !== "string" ||
					!CARRIED_STATES.includes(state) ||
					!sides ||
					!fromSides ||
					size(sides.old ?? []) !== size(fromSides.old ?? []) ||
					size(sides.new ?? []) !== size(fromSides.new ?? [])
				) {
					return null;
				}
				out.push({
					path,
					fromPath,
					rule,
					state: state as MarksCarriedEntry["state"],
					check,
					...(sides.old ? { old: sides.old, fromOld: fromSides.old } : {}),
					...(sides.new ? { new: sides.new, fromNew: fromSides.new } : {}),
				});
			}
			return { ...base, type: "marks-carried", from, to, files: out };
		}
		case "cluster-layout": {
			// Fail safe: a layout is a decision, a human's or an AI's.
			if (base.by === "auto" || hasMarkField(raw)) return null;
			const { patchset, path, cuts, joins, agent } = raw;
			if (!isStr(patchset) || !isStr(path)) return null;
			const identity = agent === undefined ? undefined : parseIdentity(agent);
			if (identity === null || (base.by === "ai" && !identity)) return null;
			let outCuts: LayoutCut[] | null = null;
			let outJoins: LayoutJoin[] | null = null;
			if (cuts !== null || joins !== null) {
				const parsed = parseLayoutEntries(cuts, joins);
				if (!parsed) return null;
				outCuts = parsed.cuts;
				outJoins = parsed.joins;
			}
			return {
				...base,
				type: "cluster-layout",
				patchset,
				path,
				cuts: outCuts,
				joins: outJoins,
				...(identity ? { agent: identity } : {}),
			};
		}
		case "layout-carried": {
			// Fail safe: only the engine carries.
			if (base.by !== "auto" || hasMarkField(raw)) return null;
			const { from, to, files } = raw;
			if (!isPosInt(from) || !isPosInt(to) || from >= to) return null;
			if (!Array.isArray(files) || files.length > MAX_EVENT_FILES) return null;
			const out: LayoutCarriedFile[] = [];
			let total = 0;
			for (const file of files) {
				if (!isObj(file) || hasMarkField(file) || !isStr(file.path)) {
					return null;
				}
				const parsed = parseLayoutEntries(file.cuts, file.joins);
				if (!parsed) return null;
				total += parsed.cuts.length + parsed.joins.length;
				if (total > MAX_LAYOUT_CARRIED_ENTRIES) return null;
				out.push({ path: file.path, cuts: parsed.cuts, joins: parsed.joins });
			}
			return { ...base, type: "layout-carried", from, to, files: out };
		}
		case "thread-placed": {
			// A placement is a decision: the reviewer's or an AI's, never automatic.
			if (base.by === "auto") return null;
			const { thread, patchset, anchor, engine } = raw;
			if (!isStr(thread) || !isPosInt(patchset) || !isPosInt(engine)) {
				return null;
			}
			if (!isObj(anchor)) return null;
			const { path, startSide, startLine, side, line } = anchor;
			if (
				!isStr(path) ||
				!isSide(startSide) ||
				!isSide(side) ||
				!isPosInt(startLine) ||
				!isPosInt(line)
			) {
				return null;
			}
			return {
				...base,
				type: "thread-placed",
				thread,
				patchset,
				anchor: { path, startSide, startLine, side, line },
				engine,
			};
		}
		case "thread-moved":
		case "thread-move-undone":
			// A move is the reviewer's own view: never an AI's, never automatic.
			return base.by === "human" ? parseMoveEvent(raw, base) : null;
		case "cluster-state": {
			// Fail safe: only a human can change a cluster's state.
			if (base.by !== "human") return null;
			const { patchset, cluster, path, state, reason } = raw;
			if (
				!isStr(patchset) ||
				!isStr(cluster) ||
				!isStr(path) ||
				typeof state !== "string" ||
				!CLUSTER_STATES.includes(state) ||
				(reason !== undefined && typeof reason !== "string")
			) {
				return null;
			}
			return {
				...base,
				type: "cluster-state",
				patchset,
				cluster,
				path,
				state: state as ClusterState,
				...(reason !== undefined ? { reason } : {}),
			};
		}
		case "lines-state": {
			// Fail safe: only a human marks lines.
			if (base.by !== "human") return null;
			const { patchset, cluster, path, state } = raw;
			const lines = parseRanges(raw.lines);
			if (
				!isStr(patchset) ||
				!isStr(cluster) ||
				!isStr(path) ||
				(state !== "reviewed" && state !== "crossed-off") ||
				!lines ||
				lines.length === 0
			) {
				return null;
			}
			return {
				...base,
				type: "lines-state",
				patchset,
				cluster,
				path,
				state,
				lines,
			};
		}
		case "since-lines-state": {
			if (base.by !== "human") return null;
			const { patchset, since, path } = raw;
			const reviewed = parseSides(raw.reviewed);
			const crossed = parseSides(raw.crossed);
			if (
				!isStr(patchset) ||
				!isPosInt(since) ||
				!isStr(path) ||
				!reviewed ||
				!crossed
			) {
				return null;
			}
			return {
				...base,
				type: "since-lines-state",
				patchset,
				since,
				path,
				reviewed,
				crossed,
			};
		}
		case "review-closed": {
			const { outcome, mergeCommit } = raw;
			if (outcome !== "merged" && outcome !== "closed") return null;
			if (mergeCommit !== undefined && !isStr(mergeCommit)) return null;
			return {
				...base,
				type: "review-closed",
				outcome,
				...(mergeCommit !== undefined ? { mergeCommit } : {}),
			};
		}
		case "compacted": {
			const { from, commits } = raw;
			if (base.by !== "auto") return null;
			if (
				typeof from !== "string" ||
				!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(from)
			) {
				return null;
			}
			if (!isPosInt(commits)) return null;
			return { ...base, type: "compacted", from, commits };
		}
		case "pr-snoozed":
		case "pr-waiting-on":
		case "pr-note":
		case "pr-cleared":
			// Fail safe: only a human annotates a PR (nothing automatic hides one).
			return base.by === "human" ? parseInboxEvent(raw, base) : null;
		case "agent-thread-opened":
		case "agent-message":
		case "agent-thread-resolved":
		case "agent-thread-seen":
		case "agent-comment-posted":
		case "agent-thread-linked":
			// A conversation's words are a human's or the agent's, never auto's.
			return base.by === "auto"
				? null
				: parseAgentEvent(raw, { ...base, by: base.by });
		case "glossary-defined":
		case "glossary-synonym-added":
		case "glossary-synonym-removed":
		case "glossary-deleted":
			return base.by === "auto"
				? null
				: parseGlossaryEvent(raw, { ...base, by: base.by });
		case "artifact-attached":
		case "artifact-removed":
			return parseArtifactEvent(raw, base);
		case "artifact-sync": {
			// Fail safe: only the reviewer's own toggle shares a file.
			if (base.by !== "human") return null;
			const { path, on, name } = raw;
			if (!isArtifactPath(path) || typeof on !== "boolean") return null;
			if (!isGithubArtifactName(name)) return null;
			return { ...base, by: "human", type: "artifact-sync", path, on, name };
		}
		case "artifact-linked": {
			if (base.by !== "auto") return null;
			const { name, number } = raw;
			if (!isGithubArtifactName(name) || !isPosInt(number)) return null;
			return { ...base, by: "auto", type: "artifact-linked", name, number };
		}
		case "artifact-asset": {
			if (base.by !== "auto") return null;
			const { blob, asset } = raw;
			if (typeof blob !== "string" || !OID.test(blob)) return null;
			if (!isAssetId(asset)) return null;
			return { ...base, by: "auto", type: "artifact-asset", blob, asset };
		}
		case "book-named":
		case "book-deleted":
		case "book-restored":
		case "glossary-book-added":
		case "glossary-book-removed":
			return base.by === "auto"
				? null
				: parseBookEvent(raw, { ...base, by: base.by });
		case "chapters-set":
		case "chapter-text":
		case "chapters-arranged":
		case "rows-placed":
		case "chapters-carried":
			return parseChaptersEvent(raw, base);
		case "triage-requested":
		case "triage-set":
		case "triage-edit":
		case "triage-suggestion":
		case "triage-path":
		case "triage-posted":
			return parseTriageEvent(raw, base);
		default:
			return null;
	}
}

/**
 * A book event or a review's use of a book (CAR-377), or null. The
 * agent's names its agent; a name over BOOK_LIMITS.name, or empty, is
 * dropped, never truncated.
 */
function parseBookEvent(
	raw: Obj,
	base: Omit<BookEvent, "type">,
): BookEvent | GlossaryBookEvent | null {
	const extras = parseExtras(raw);
	if (!extras) return null;
	if (base.by === "ai" && !extras.agent) return null;
	const agent = base.by === "ai" && extras.agent ? { agent: extras.agent } : {};
	switch (raw.type) {
		case "book-named": {
			const { name } = raw;
			if (
				typeof name !== "string" ||
				name.trim() === "" ||
				name.length > BOOK_LIMITS.name
			)
				return null;
			return { ...base, type: "book-named", name, ...agent };
		}
		case "book-deleted":
		case "book-restored":
			return { ...base, type: raw.type, ...agent };
		case "glossary-book-added":
		case "glossary-book-removed": {
			const { book } = raw;
			if (typeof book !== "string" || !LOWER_ULID.test(book)) return null;
			return { ...base, type: raw.type, book, ...agent };
		}
		default:
			return null;
	}
}

/** A move's thread: a known source and its id; null for anything else (an unknown source is skipped). */
function parseThreadRef(raw: unknown): ThreadRef | null {
	if (!isObj(raw)) return null;
	const { source, id } = raw;
	if (typeof id !== "string") return null;
	if (source === "agent") return LOWER_ULID.test(id) ? { source, id } : null;
	if (source === "github") {
		return id !== "" && id.length <= MAX_GITHUB_THREAD_ID
			? { source, id }
			: null;
	}
	return null;
}

/** A move's lines: as `thread-placed`'s, plus a capped path and start not after end on one side. */
function parseMoveAnchor(raw: unknown): ThreadAnchorRef | null {
	if (!isObj(raw)) return null;
	const { path, startSide, startLine, side, line } = raw;
	if (
		!isStr(path) ||
		Buffer.byteLength(path) > MAX_MOVE_PATH ||
		!isSide(startSide) ||
		!isSide(side) ||
		!isPosInt(startLine) ||
		!isPosInt(line) ||
		(startSide === side && startLine > line)
	) {
		return null;
	}
	return { path, startSide, startLine, side, line };
}

function parseMoveEvent(
	raw: Obj,
	base: Omit<ThreadMovedEvent, "type" | "thread" | "on" | "anchor" | "engine">,
): ThreadMovedEvent | ThreadMoveUndoneEvent | null {
	const thread = parseThreadRef(raw.thread);
	if (!thread) return null;
	if (raw.type === "thread-move-undone") {
		const { move } = raw;
		if (typeof move !== "string" || !LOWER_ULID.test(move)) return null;
		return { ...base, type: "thread-move-undone", thread, move };
	}
	const { on, engine } = raw;
	const anchor = parseMoveAnchor(raw.anchor);
	if (!anchor || !isPosInt(engine) || !isObj(on)) return null;
	const { base: b, head, patchset } = on;
	if (!isCommit(b) || !isCommit(head)) return null;
	if (patchset !== undefined && !isPosInt(patchset)) return null;
	return {
		...base,
		type: "thread-moved",
		thread,
		on: { base: b, head, ...(patchset !== undefined ? { patchset } : {}) },
		anchor,
		engine,
	};
}

function parseInboxEvent(
	raw: Obj,
	base: Omit<InboxEvent, "type" | "pr">,
): InboxEvent | null {
	const { pr } = raw;
	if (!isPosInt(pr)) return null;
	switch (raw.type) {
		case "pr-snoozed": {
			const { until, wakeOnActivity } = raw;
			if (
				!Number.isSafeInteger(until) ||
				(until as number) < 0 ||
				(until as number) > MAX_DATE_MS
			) {
				return null;
			}
			if (typeof wakeOnActivity !== "boolean") return null;
			return {
				...base,
				type: "pr-snoozed",
				pr,
				until: until as number,
				wakeOnActivity,
			};
		}
		case "pr-waiting-on": {
			const { who } = raw;
			if (typeof who !== "string" || !LOGIN.test(who)) return null;
			return { ...base, type: "pr-waiting-on", pr, who };
		}
		case "pr-note": {
			const { text } = raw;
			if (typeof text !== "string" || text.length > MAX_NOTE_READ) return null;
			return { ...base, type: "pr-note", pr, text };
		}
		case "pr-cleared": {
			const { kind } = raw;
			if (kind !== "snooze" && kind !== "waiting") return null;
			return { ...base, type: "pr-cleared", pr, kind };
		}
		default:
			return null;
	}
}

/** A comment marker's id (server/marker.ts MARKER_ID). */
const MARKER_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const isGithubId = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Za-z0-9_=-]{1,200}$/.test(value);
const isHttpsUrl = (value: string): boolean => {
	if (value.length > 2000) return false;
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
};
const isText = (value: unknown): value is string =>
	typeof value === "string" && Buffer.byteLength(value) <= MAX_AGENT_TEXT;
const isLine = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 1;
const isCol = (value: unknown): boolean =>
	value === undefined ||
	value === null ||
	(Number.isSafeInteger(value) && (value as number) >= 0);

function parseAnchor(raw: unknown): AgentAnchor | null {
	if (!isObj(raw)) return null;
	const { subject, path, commit } = raw;
	// The review conversation has no path: any other key is dropped.
	if (subject === "review") return { subject };
	if (!isStr(path) || typeof commit !== "string") return null;
	if (commit !== "" && !COMMIT.test(commit)) return null;
	if (subject === "file") return { subject, path, commit };
	if (subject === "thread") return parseThreadAnchor(raw, path, commit);
	if (subject !== "line") return null;
	const { side, line, startSide, startLine, startCol, endCol } = raw;
	if (
		typeof side !== "string" ||
		!SIDES.includes(side) ||
		typeof startSide !== "string" ||
		!SIDES.includes(startSide) ||
		!isLine(line) ||
		!isLine(startLine) ||
		(side === startSide && startLine > line) ||
		!isCol(startCol) ||
		!isCol(endCol)
	) {
		return null;
	}
	return {
		subject,
		path,
		commit,
		side: side as DiffSide,
		line,
		startSide: startSide as DiffSide,
		startLine,
		...(startCol !== undefined ? { startCol: startCol as number | null } : {}),
		...(endCol !== undefined ? { endCol: endCol as number | null } : {}),
	};
}

/** A joined session's machine as read back from a ref: one line, capped (join.ts writes it so). */
const MAX_MACHINE = 80;

/** A GitHub review thread's node id as stored: 1 to 200 characters. */
const isGithubThreadId = (value: unknown): value is string =>
	typeof value === "string" && value !== "" && value.length <= 200;

function parseThreadAnchor(
	raw: Obj,
	path: string,
	commit: string,
): AgentAnchor | null {
	const { thread, side, line, startSide, startLine } = raw;
	// GitHub node ids are not ULIDs.
	if (!isGithubThreadId(thread)) return null;
	if (
		side !== undefined &&
		(typeof side !== "string" || !SIDES.includes(side))
	) {
		return null;
	}
	if (
		startSide !== undefined &&
		(typeof startSide !== "string" || !SIDES.includes(startSide))
	) {
		return null;
	}
	if (line !== undefined && !isLine(line)) return null;
	if (startLine !== undefined && !isLine(startLine)) return null;
	if (
		side !== undefined &&
		side === startSide &&
		line !== undefined &&
		startLine !== undefined &&
		startLine > line
	) {
		return null;
	}
	return {
		subject: "thread",
		thread,
		path,
		commit,
		...(side !== undefined ? { side: side as DiffSide } : {}),
		...(line !== undefined ? { line: line as number } : {}),
		...(startSide !== undefined ? { startSide: startSide as DiffSide } : {}),
		...(startLine !== undefined ? { startLine: startLine as number } : {}),
	};
}

const isPatchset = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 1;
const isCommit = (value: unknown): value is string =>
	typeof value === "string" && COMMIT.test(value);

function parseView(raw: unknown): AgentView | null {
	if (!isObj(raw) || !isObj(raw.target) || !isObj(raw.from)) return null;
	const { target, from, left, right, base } = raw;
	if (!isCommit(left) || !isCommit(right)) return null;
	let t: AgentViewTarget;
	if (isPatchset(target.patchset)) t = { patchset: target.patchset };
	else if (isCommit(target.head)) t = { head: target.head };
	else return null;
	let f: AgentViewFrom;
	if (from.branch === true) f = { branch: true };
	else if (isPatchset(from.patchset)) f = { patchset: from.patchset };
	else return null;
	return {
		target: t,
		from: f,
		left,
		right,
		// Optional, and it only ever turns Comment on GitHub on: a bad one is
		// dropped, the message kept (CAR-276).
		...(isCommit(base) ? { base } : {}),
	};
}

/** Two lowercase ULIDs; anything else (the old `{request}` shape too) is null. */
function parseOrigin(raw: unknown): AgentOrigin | null {
	if (!isObj(raw)) return null;
	const { thread, message } = raw;
	if (typeof thread !== "string" || !LOWER_ULID.test(thread)) return null;
	if (typeof message !== "string" || !LOWER_ULID.test(message)) return null;
	return { thread, message };
}

function parseIdentity(raw: unknown): AgentIdentity | null {
	if (!isObj(raw)) return null;
	const { name, version, via, machine } = raw;
	if (!isStr(name) || typeof version !== "string") return null;
	// Optional, informational: a bad value is dropped, the event kept.
	return {
		name,
		version,
		...(via === "acp" || via === "mcp" ? { via } : {}),
		...(typeof machine === "string" && oneLine(machine, MAX_MACHINE)
			? { machine: oneLine(machine, MAX_MACHINE) }
			: {}),
	};
}

function parseActivity(raw: unknown): AgentActivity[] | null {
	if (!Array.isArray(raw) || raw.length > MAX_ACTIVITY_ENTRIES) return null;
	const out: AgentActivity[] = [];
	for (const item of raw) {
		if (!isObj(item)) return null;
		const { kind, title, decision } = item;
		if (typeof kind !== "string" || !ACTIVITY_KINDS.includes(kind)) {
			return null;
		}
		if (typeof title !== "string") return null;
		if (
			decision !== undefined &&
			decision !== "allowed" &&
			decision !== "rejected"
		) {
			return null;
		}
		out.push({
			kind: kind as ActivityKind,
			title,
			...(decision !== undefined ? { decision } : {}),
		});
	}
	return out;
}

/** The optional fields an opened thread and a message share, or null if one is bad. */
function parseExtras(raw: Obj): {
	truncated?: boolean;
	agent?: AgentIdentity;
} | null {
	const { truncated, agent } = raw;
	if (truncated !== undefined && typeof truncated !== "boolean") return null;
	const identity = agent === undefined ? undefined : parseIdentity(agent);
	if (identity === null) return null;
	return {
		...(truncated !== undefined ? { truncated } : {}),
		...(identity ? { agent: identity } : {}),
	};
}

function parseAgentEvent(
	raw: Obj,
	base: Omit<AgentEvent, "type" | "thread">,
): AgentEvent | null {
	const { thread } = raw;
	if (typeof thread !== "string" || !LOWER_ULID.test(thread)) return null;
	switch (raw.type) {
		case "agent-thread-opened": {
			const anchor = parseAnchor(raw.anchor);
			const extras = parseExtras(raw);
			if (!anchor || !extras || !isText(raw.text)) return null;
			// An agent-opened thread names its agent.
			if (base.by === "ai" && !extras.agent) return null;
			// The review conversation is opened by the reviewer, never the agent.
			if (base.by === "ai" && anchor.subject === "review") return null;
			const { origin, view, suggests } = raw;
			// Fail safe: an origin and a suggestion are the agent's, a view the human's.
			if (
				suggests !== undefined &&
				(base.by !== "ai" || suggests !== "resolve")
			) {
				return null;
			}
			let parsedOrigin: AgentOrigin | undefined;
			if (origin !== undefined) {
				const o = base.by === "ai" ? parseOrigin(origin) : null;
				if (!o) return null;
				parsedOrigin = o;
			}
			let parsedView: AgentView | undefined;
			if (view !== undefined) {
				const v = base.by === "human" ? parseView(view) : null;
				if (!v) return null;
				parsedView = v;
			}
			return {
				...(parsedOrigin ? { origin: parsedOrigin } : {}),
				...(parsedView ? { view: parsedView } : {}),
				...base,
				type: "agent-thread-opened",
				thread,
				anchor,
				text: raw.text,
				...extras,
				// Only a GitHub thread has something to resolve: on code the
				// field goes (the message stays), so a span conversation
				// later linked to a thread never inherits a suggestion.
				...(suggests !== undefined && anchor.subject === "thread"
					? { suggests: "resolve" as const }
					: {}),
			};
		}
		case "agent-message": {
			const extras = parseExtras(raw);
			if (!extras || !isText(raw.text)) return null;
			const { stop } = raw;
			if (
				stop !== undefined &&
				(typeof stop !== "string" || !AGENT_STOPS.includes(stop))
			) {
				return null;
			}
			const activity =
				raw.activity === undefined ? undefined : parseActivity(raw.activity);
			if (activity === null) return null;
			const { replyTo } = raw;
			if (
				replyTo !== undefined &&
				(base.by !== "ai" ||
					typeof replyTo !== "string" ||
					!LOWER_ULID.test(replyTo))
			) {
				return null;
			}
			const { error } = raw;
			if (
				error !== undefined &&
				(base.by !== "ai" ||
					stop !== "error" ||
					typeof error !== "string" ||
					error.length > MAX_AGENT_ERROR)
			) {
				return null;
			}
			const { view, head, suggests, origin } = raw;
			let parsedOrigin: AgentOrigin | undefined;
			if (origin !== undefined) {
				const o = base.by === "ai" ? parseOrigin(origin) : null;
				if (!o) return null;
				parsedOrigin = o;
			}
			let parsedView: AgentView | undefined;
			if (view !== undefined) {
				const v = base.by === "human" ? parseView(view) : null;
				if (!v) return null;
				parsedView = v;
			}
			if (head !== undefined && (base.by !== "ai" || !isCommit(head))) {
				return null;
			}
			if (
				suggests !== undefined &&
				(base.by !== "ai" || suggests !== "resolve")
			) {
				return null;
			}
			return {
				...base,
				type: "agent-message",
				thread,
				text: raw.text,
				...extras,
				...(stop !== undefined ? { stop: stop as AgentStop } : {}),
				...(activity ? { activity } : {}),
				...(replyTo !== undefined ? { replyTo } : {}),
				...(error !== undefined ? { error } : {}),
				...(parsedView ? { view: parsedView } : {}),
				...(head !== undefined ? { head } : {}),
				...(suggests !== undefined ? { suggests: "resolve" as const } : {}),
				...(parsedOrigin ? { origin: parsedOrigin } : {}),
			};
		}
		case "agent-thread-resolved": {
			// Fail safe: only the reviewer resolves or reopens a thread.
			if (base.by !== "human") return null;
			const { resolved } = raw;
			if (typeof resolved !== "boolean") return null;
			return { ...base, type: "agent-thread-resolved", thread, resolved };
		}
		case "agent-thread-seen": {
			// Fail safe: only the reviewer has seen things.
			if (base.by !== "human") return null;
			const { upTo } = raw;
			if (typeof upTo !== "string" || !LOWER_ULID.test(upTo)) return null;
			return { ...base, type: "agent-thread-seen", thread, upTo };
		}
		case "agent-comment-posted": {
			// Fail safe: only the reviewer posts to GitHub.
			if (base.by !== "human") return null;
			const { message, block, clientId, github, text } = raw;
			if (typeof message !== "string" || !LOWER_ULID.test(message)) {
				return null;
			}
			if (!Number.isSafeInteger(block) || (block as number) < 0) return null;
			if (typeof clientId !== "string" || !MARKER_ID.test(clientId)) {
				return null;
			}
			if (!isText(text) || !isObj(github)) return null;
			const { thread: gt, comment, url } = github;
			if (!isGithubId(gt) || !isGithubId(comment)) return null;
			if (typeof url !== "string" || !isHttpsUrl(url)) return null;
			return {
				...base,
				type: "agent-comment-posted",
				thread,
				message,
				block: block as number,
				clientId,
				github: { thread: gt, comment, url },
				text,
			};
		}
		case "agent-thread-linked": {
			// Fail safe: only the reviewer's own Comment press links a conversation.
			if (base.by !== "human") return null;
			const { github } = raw;
			if (!isGithubThreadId(github)) return null;
			return { ...base, type: "agent-thread-linked", thread, github };
		}
		default:
			return null;
	}
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** An artifact event, or null (a path, type or size the store refuses on write is dropped here too). */
function parseArtifactEvent(
	raw: Obj,
	base: Omit<ArtifactEvent, "type" | "commit" | "version">,
): ArtifactEvent | null {
	const extras = parseExtras(raw);
	if (!extras) return null;
	if (base.by === "ai" && !extras.agent) return null;
	const agent = base.by === "ai" && extras.agent ? { agent: extras.agent } : {};
	if (raw.type === "artifact-removed") {
		// The engine never removes a version: only the reviewer or their agent.
		if (base.by === "auto") return null;
		const { version } = raw;
		if (typeof version !== "string" || !LOWER_ULID.test(version)) return null;
		return { ...base, type: "artifact-removed", version, ...agent };
	}
	// "auto" writes an import and nothing else; an import is always "auto"
	// (a human's or agent's attach never claims to come from GitHub).
	const imported = raw.origin !== undefined;
	if (imported !== (base.by === "auto")) return null;
	if (imported && !isArtifactOrigin(raw.origin)) return null;
	const { commit, side, path, blob, mediaType, size } = raw;
	if (typeof commit !== "string" || !OID.test(commit)) return null;
	if (side !== "base" && side !== "head") return null;
	if (!isArtifactPath(path)) return null;
	if (typeof blob !== "string" || !OID.test(blob)) return null;
	if (typeof mediaType !== "string" || !isArtifactMediaType(mediaType))
		return null;
	if (
		typeof size !== "number" ||
		!Number.isInteger(size) ||
		size < 0 ||
		size > ARTIFACT_LIMITS.fileBytes
	)
		return null;
	return {
		...base,
		type: "artifact-attached",
		commit,
		side,
		path,
		blob,
		mediaType,
		size,
		...agent,
		...(imported ? { origin: raw.origin as ArtifactOrigin } : {}),
	};
}

/**
 * A glossary event, or null. The limits the store refuses on write are
 * checked here too (GLOSSARY_LIMITS, glossaryProblem): an event over one is
 * dropped, never truncated.
 */
function parseGlossaryEvent(
	raw: Obj,
	base: Omit<GlossaryEvent, "type" | "entry">,
): GlossaryEvent | null {
	const { entry } = raw;
	if (typeof entry !== "string" || !LOWER_ULID.test(entry)) return null;
	switch (raw.type) {
		case "glossary-defined": {
			const { term, synonyms, definition } = raw;
			const extras = parseExtras(raw);
			if (!extras || typeof term !== "string") return null;
			if (typeof definition !== "string") return null;
			if (
				!Array.isArray(synonyms) ||
				synonyms.length > GLOSSARY_LIMITS.synonyms ||
				!synonyms.every((s): s is string => typeof s === "string")
			) {
				return null;
			}
			if (glossaryProblem({ term, synonyms, definition })) return null;
			// The agent's entry names its agent; a human's names none.
			if (base.by === "ai" && !extras.agent) return null;
			// A restore is the reviewer's Undo: never the agent's, never anything but true.
			if (
				raw.restore !== undefined &&
				(raw.restore !== true || base.by !== "human")
			)
				return null;
			return {
				...base,
				type: "glossary-defined",
				entry,
				term,
				synonyms: [...synonyms],
				definition,
				...(base.by === "ai" && extras.agent ? { agent: extras.agent } : {}),
				...(raw.restore === true ? { restore: true as const } : {}),
			};
		}
		case "glossary-synonym-added":
		case "glossary-synonym-removed": {
			// Fail safe: the agent edits synonyms only through a define.
			if (base.by !== "human") return null;
			const { synonym } = raw;
			if (typeof synonym !== "string") return null;
			if (glossaryProblem({ term: synonym, synonyms: [], definition: "" })) {
				return null;
			}
			return { ...base, type: raw.type, entry, synonym };
		}
		case "glossary-deleted": {
			const extras = parseExtras(raw);
			if (!extras) return null;
			if (base.by === "ai" && !extras.agent) return null;
			return {
				...base,
				type: "glossary-deleted",
				entry,
				...(base.by === "ai" && extras.agent ? { agent: extras.agent } : {}),
			};
		}
		default:
			return null;
	}
}

const MARK_KEYS = ["state", "lines", "reviewed"] as const;

/** The first mark key on an object, or null. */
const markKeyOf = (o: unknown): string | null =>
	isObj(o) ? (MARK_KEYS.find((k) => k in o) ?? null) : null;

/**
 * The first mark key anywhere a chapters event has objects: the event,
 * its chapters, flow steps, holds, moves and file entries (never
 * `details` or `agent`, which aren't the event's data); null when none.
 */
function chaptersMarkKey(raw: Obj): string | null {
	const top = markKeyOf(raw);
	if (top) return top;
	const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
	for (const item of [...list(raw.chapters), ...list(raw.flow)]) {
		const k = markKeyOf(item);
		if (k) return k;
	}
	for (const group of [...list(raw.holds), ...list(raw.moves)]) {
		const k = markKeyOf(group);
		if (k) return k;
		if (!isObj(group)) continue;
		for (const file of list(group.files)) {
			const f = markKeyOf(file);
			if (f) return f;
		}
	}
	return null;
}

/**
 * The latest `ts` a chapters event may carry: 2^47 ms, well inside what a
 * ULID holds (2^48 - 1) and what a Date holds. So an id stamped after an
 * event at the ceiling still encodes, and no read that formats a date can
 * throw. An event at the ceiling is the last its ref takes: a write stamps
 * after the latest event (`stampAfter`), past the ceiling, so every later
 * chapters write is refused; reads go on. Only a hand-written event gets
 * there (the store stamps from the clock).
 */
export const MAX_CHAPTERS_TS = 2 ** 47;

/** A chapters event's `ts`: an integer from 0 to MAX_CHAPTERS_TS. */
const isChaptersTs = (ts: unknown): boolean =>
	Number.isInteger(ts) &&
	(ts as number) >= 0 &&
	(ts as number) <= MAX_CHAPTERS_TS;

/**
 * The first mark key on `raw` or anything inside it (`details` too), or
 * null. A loop, not a recursion: the ref is untrusted, and JSON nests as
 * deep as it likes.
 */
function deepMarkKey(raw: unknown): string | null {
	const left: unknown[] = [raw];
	while (left.length > 0) {
		const o = left.pop();
		if (typeof o !== "object" || o === null) continue;
		const mark = markKeyOf(o);
		if (mark) return mark;
		for (const inner of Object.values(o)) left.push(inner);
	}
	return null;
}

/** Why a triage event can't be written, worded as validateForWrite's; null when it can. */
function triageWriteProblem(e: TriageEvent): string | null {
	const writers = TRIAGE_BY[e.type];
	if (!writers.includes(e.by)) {
		const who = writers[0] === "ai" ? "an ai" : `a ${writers.join(" or ")}`;
		return `${e.type} events must be written by ${who}`;
	}
	if (e.type === "triage-set" && !e.agent) {
		return "triage-set events must name their agent";
	}
	if (!isChaptersTs(e.ts)) {
		return `${e.type} events need a ts from 0 to ${MAX_CHAPTERS_TS}`;
	}
	const mark = deepMarkKey(e);
	if (mark) return `triage events never carry a mark (${mark})`;
	const json = JSON.stringify(e);
	if (Buffer.byteLength(json) > TRIAGE_LIMITS.eventBytes) {
		return `Refusing to write a ${e.type} event over its size cap (256 KiB)`;
	}
	// A bad shape is validateForWrite's to refuse; a limit is named here.
	const payload = parseTriagePayload(JSON.parse(json));
	const problem = payload && triageLimitProblem(payload);
	return problem ? `Refusing to write a ${e.type} event: ${problem}` : null;
}

/** An event's own fields, without the base ones. */
type TriagePayload = TriageEvent extends infer E
	? E extends TriageEvent
		? Omit<E, keyof EventBase>
		: never
	: never;

/**
 * A triage event (CAR-604), or null: a clean copy of the fields it knows,
 * its texts cleaned. Dropped: a writer who isn't its type's, a `ts` past
 * MAX_CHAPTERS_TS, a mark key anywhere, a shape that isn't its type's
 * (parseTriagePayload) or a limit passed (triageLimitProblem).
 */
function parseTriageEvent(
	raw: Obj,
	base: Omit<EventBase, "details"> & { details?: Record<string, unknown> },
): TriageEvent | null {
	const payload = parseTriagePayload(raw);
	if (!payload || !TRIAGE_BY[payload.type].includes(base.by)) return null;
	if (!isChaptersTs(base.ts) || deepMarkKey(raw)) return null;
	if (triageLimitProblem(payload)) return null;
	return { ...base, ...payload } as TriageEvent;
}

/** The limit a payload of the right shape passes, naming it and what was sent; null when none. */
function triageLimitProblem(e: TriagePayload): string | null {
	switch (e.type) {
		case "triage-set":
			return analysisProblem(e);
		case "triage-edit":
			return e.value === undefined
				? targetProblem(e.target)
				: editProblem(e.target, e.field ?? "", e.value);
		case "triage-suggestion":
			return e.field === "presence"
				? suggestionProblem(e.target, e.field)
				: editProblem(e.target, e.field, e.value);
		case "triage-path": {
			const asks = e.post?.asks ?? [];
			if (asks.length > TRIAGE_LIMITS.pageAsks) {
				return `${asks.length} asks: at most ${TRIAGE_LIMITS.pageAsks}`;
			}
			for (const { id, text } of asks) {
				const problem = editProblem({ kind: "ask", id }, "text", text);
				if (problem) return problem;
			}
			return null;
		}
		case "triage-posted":
			return e.failed === undefined
				? null
				: lengthProblem("reason", e.failed, TRIAGE_LIMITS.failure, 1);
		default:
			return null;
	}
}

/** A list with every item parsed; null when it isn't one, or an item is bad. */
function parseList<T>(raw: unknown, item: (raw: Obj) => T | null): T[] | null {
	if (!Array.isArray(raw)) return null;
	const out: T[] = [];
	for (const r of raw) {
		const parsed = isObj(r) ? item(r) : null;
		if (parsed === null) return null;
		out.push(parsed);
	}
	return out;
}

/** The shape of a triage event's own fields, its texts cleaned; null when it isn't its type's. */
function parseTriagePayload(raw: Obj): TriagePayload | null {
	const { type, head } = raw;
	const headed = typeof head === "string" && OID.test(head);
	switch (type) {
		case "triage-requested": {
			const at = parseOrigin(raw);
			return headed && at ? { type, head, ...at } : null;
		}
		case "triage-set": {
			const agent = parseIdentity(raw.agent);
			const analysis = headed ? parseAnalysis(raw, head) : null;
			return agent && analysis ? { type, ...analysis, agent } : null;
		}
		case "triage-edit":
			return headed ? parseTriageEdit(raw, head) : null;
		case "triage-suggestion": {
			const { analysis, decision, field, value } = raw;
			const target = parseTarget(raw.target);
			if (typeof analysis !== "string" || !LOWER_ULID.test(analysis)) {
				return null;
			}
			if (decision !== "accepted" && decision !== "dismissed") return null;
			if (!target || !isStr(field)) return null;
			const add = field === "presence";
			if (add ? value !== true : !isEditValue(value)) return null;
			return {
				type,
				analysis,
				target,
				field: field as SuggestionField,
				decision,
				value: add ? true : cleanValue(target, field, value as string | Score),
			};
		}
		case "triage-path": {
			const path = PATHS.find((p) => p === raw.path);
			if (!headed || !path) return null;
			if (raw.post === undefined) return { type, head, path };
			const post = path === "quick" ? null : parseTriagePost(raw.post);
			return post ? { type, head, path, post } : null;
		}
		case "triage-posted": {
			const { clientId, review, url, failed, unfinished } = raw;
			if (!isTriageClientId(clientId)) return null;
			if (typeof failed === "string") {
				if ([review, url, unfinished].some((x) => x !== undefined)) return null;
				return { type, clientId, failed: cleanName(failed) };
			}
			if (failed !== undefined || !isGithubId(review)) return null;
			if (unfinished !== undefined && unfinished !== true) return null;
			const posted = {
				type,
				clientId,
				review,
				...(unfinished ? { unfinished: true as const } : {}),
			};
			if (url === undefined) return posted;
			if (typeof url !== "string" || !isHttpsUrl(url)) return null;
			return { ...posted, url };
		}
		default:
			return null;
	}
}

/** A post's client id: `tri.` and a lowercase ULID. */
const isTriageClientId = (value: unknown): value is string =>
	typeof value === "string" &&
	value.startsWith("tri.") &&
	LOWER_ULID.test(value.slice(4));

function parseTriagePost(raw: unknown): TriagePathEvent["post"] | null {
	if (!isObj(raw) || !isTriageClientId(raw.clientId)) return null;
	const { clientId, next } = raw;
	if (next !== "author" && next !== "kept") return null;
	const asks = parseList(raw.asks, ({ id, text }) =>
		typeof id === "string" && typeof text === "string"
			? { id, text: cleanName(text) }
			: null,
	);
	return asks && asks.length > 0 ? { clientId, asks, next } : null;
}

/** A field's value, by its type alone: editProblem says whether it fits the field. */
const isEditValue = (value: unknown): value is string | Score =>
	typeof value === "string" || typeof value === "number";

/** `{kind, id?}`; which kinds there are, and what their ids look like, is targetProblem's. */
function parseTarget(raw: unknown): Target | null {
	if (!isObj(raw) || typeof raw.kind !== "string") return null;
	const { kind, id } = raw;
	if (id !== undefined && typeof id !== "string") return null;
	return { kind, ...(id !== undefined ? { id } : {}) } as Target;
}

function parseTriageEdit(
	raw: Obj,
	head: string,
): Extract<TriagePayload, { type: "triage-edit" }> | null {
	const { analysis, field, value, cleared, removed, restored, added } = raw;
	const target = parseTarget(raw.target);
	if (!target) return null;
	if (
		analysis !== null &&
		(typeof analysis !== "string" || !LOWER_ULID.test(analysis))
	) {
		return null;
	}
	if (![cleared, removed, restored, added].every(isOptTrue)) return null;
	const changes = [value, cleared, removed, restored];
	if (changes.filter((c) => c !== undefined).length !== 1) return null;
	const base = { type: "triage-edit" as const, head, analysis, target };
	if (removed || restored) {
		if (field !== undefined || added || !isRemovable(target.kind)) return null;
		return { ...base, ...(removed ? { removed: true } : { restored: true }) };
	}
	// A field its target has; a value's limits are editProblem's.
	if (!isStr(field) || field === "presence") return null;
	if (suggestionProblem(target, field)) return null;
	const named = { ...base, field: field as TargetField };
	if (cleared) return added ? null : { ...named, cleared: true };
	if (!isEditValue(value) || (added && target.kind !== "ask")) return null;
	return {
		...named,
		value: cleanValue(target, field, value),
		...(added ? { added: true } : {}),
	};
}

/** A source's shape: one kind, its text or path a string. Its limits are sourceProblem's. */
function parseSource(raw: Obj): Source | null {
	const { artifact, side, file, range, check, description, comment, link } =
		raw;
	const kinds = [artifact, file, check, description, comment, link];
	const [text, ...more] = kinds.filter((k) => k !== undefined);
	if (typeof text !== "string" || more.length > 0) return null;
	if (artifact !== undefined) {
		if (side !== undefined && side !== "base" && side !== "head") return null;
		return { artifact: text, ...(side ? { side } : {}) };
	}
	if (file !== undefined) {
		if (range === undefined) return { file: text };
		if (!Array.isArray(range) || range.length !== 2) return null;
		const [from, to] = range;
		if (typeof from !== "number" || typeof to !== "number") return null;
		return { file: text, range: [from, to] };
	}
	if (check !== undefined) return { check: text };
	if (description !== undefined) return { description: cleanDefinition(text) };
	return comment !== undefined ? { comment: text } : { link: text };
}

function parseEvidence({
	id,
	title,
	details,
	sources: raw,
}: Obj): Evidence | null {
	const sources = parseList(raw, parseSource);
	if (typeof id !== "string" || typeof title !== "string") return null;
	if (typeof details !== "string" || !sources) return null;
	return {
		id,
		title: cleanName(title),
		details: cleanDefinition(details),
		sources,
	};
}

/** All three texts, or null. */
function parseExamples(raw: unknown): Examples | null {
	if (!isObj(raw)) return null;
	const { low, mid, high } = raw;
	if (typeof low !== "string" || typeof mid !== "string") return null;
	if (typeof high !== "string") return null;
	return { low: cleanName(low), mid: cleanName(mid), high: cleanName(high) };
}

const ASK_STATUSES: readonly AskStatus[] = ["answered", "partly", "open"];

/** An analysis's shape, a clean copy (spec, "Model"); its limits and ids are analysisProblem's. */
function parseAnalysis(raw: Obj, head: string): Analysis | null {
	const { base, request, summary, recommendation } = raw;
	if (typeof base !== "string" || !OID.test(base)) return null;
	if (
		request !== undefined &&
		(typeof request !== "string" || !LOWER_ULID.test(request))
	) {
		return null;
	}
	if (typeof summary !== "string" || !isObj(recommendation)) return null;
	const path = PATHS.find((p) => p === recommendation.path);
	const { reason } = recommendation;
	if (!path || typeof reason !== "string") return null;
	const dimensions = parseList(raw.dimensions, (d) => {
		const { id, name, question, score, headline, details } = d;
		if (typeof id !== "string" || typeof score !== "number") return null;
		if (typeof name !== "string" || typeof question !== "string") return null;
		if (typeof headline !== "string" || typeof details !== "string") {
			return null;
		}
		const examples =
			d.examples === undefined ? undefined : parseExamples(d.examples);
		if (examples === null) return null;
		return {
			id,
			name: cleanName(name),
			question: cleanName(question),
			score: score as Score,
			headline: cleanName(headline),
			details: cleanDefinition(details),
			...(examples ? { examples } : {}),
		};
	});
	const value = parseList(raw.value, parseEvidence);
	const safety = parseList(raw.safety, parseEvidence);
	const asks = parseList(raw.asks, ({ id, text, why, dimension }) => {
		if (typeof id !== "string" || typeof text !== "string") return null;
		if (why !== undefined && typeof why !== "string") return null;
		if (dimension !== undefined && typeof dimension !== "string") return null;
		return {
			id,
			text: cleanName(text),
			...(why !== undefined ? { why: cleanName(why) } : {}),
			...(dimension !== undefined ? { dimension } : {}),
		};
	});
	const suggestions =
		raw.suggestions === undefined
			? undefined
			: parseList(raw.suggestions, ({ target: t, field, why }) => {
					const target = parseTarget(t);
					if (!target || !isStr(field) || typeof why !== "string") return null;
					return {
						target,
						field: field as SuggestionField,
						why: cleanName(why),
					};
				});
	const previousAsks =
		raw.previousAsks === undefined
			? undefined
			: parseList(raw.previousAsks, (p) => {
					const status = ASK_STATUSES.find((x) => x === p.status);
					const sources = parseList(p.sources, parseSource);
					if (typeof p.ask !== "string" || typeof p.why !== "string") {
						return null;
					}
					if (!status || !sources) return null;
					return { ask: p.ask, status, why: cleanName(p.why), sources };
				});
	if (!dimensions || !value || !safety || !asks) return null;
	if (suggestions === null || previousAsks === null) return null;
	return {
		head,
		base,
		...(request !== undefined ? { request } : {}),
		summary: cleanDefinition(summary),
		dimensions,
		value,
		safety,
		asks,
		recommendation: { path, reason: cleanName(reason) },
		...(suggestions ? { suggestions } : {}),
		...(previousAsks ? { previousAsks } : {}),
	};
}

/** Why a chapters event can't be written, worded as validateForWrite's; null when it can. */
function chaptersWriteProblem(e: ChaptersEvent): string | null {
	if (!isChaptersTs(e.ts)) {
		return `${e.type} events need a ts from 0 to ${MAX_CHAPTERS_TS}`;
	}
	const mark = chaptersMarkKey(e as unknown as Obj);
	if (mark) return `chapters events never carry a mark (${mark})`;
	if (e.type === "chapters-carried") {
		if (e.by !== "auto") {
			return "chapters-carried events must be written by auto (the engine)";
		}
	} else if (e.by !== "human" && e.by !== "ai") {
		return `${e.type} events must be written by a human or ai`;
	} else if (e.by === "ai" && !e.agent) {
		return `${e.type} events by ai must name their agent`;
	}
	const problem = (() => {
		switch (e.type) {
			case "chapters-set":
				return chaptersProblem({
					chapters: e.chapters,
					overview: e.overview,
					flow: e.flow,
					ranges: holdRanges(e.holds),
				});
			case "chapter-text":
				return chaptersProblem({
					...(e.chapter === OVERVIEW
						? { overview: e.overview, flow: e.flow }
						: {
								chapters: [{ id: e.chapter, title: e.title, intro: e.intro }],
							}),
				});
			case "chapters-arranged":
				return chaptersProblem({ chapters: e.chapters });
			case "rows-placed":
				return chaptersProblem({ ranges: holdRanges(e.moves) });
			case "chapters-carried":
				return chaptersProblem({ ranges: holdRanges(e.holds) });
		}
	})();
	return problem ? `Refusing to write a ${e.type} event: ${problem}` : null;
}

/** The `old` and `new` ranges of every file of `groups`. */
const holdRanges = (groups: readonly { files: readonly FileHold[] }[]) =>
	groups.reduce(
		(n, g) =>
			n +
			g.files.reduce(
				(m, f) => m + (f.old?.length ?? 0) + (f.new?.length ?? 0),
				0,
			),
		0,
	);

const isOptTrue = (v: unknown): v is true | undefined =>
	v === undefined || v === true;

/** A flow: `[{step, chapter?}]`, `chapter` a lowercase ULID; null when not. */
function parseFlow(raw: unknown): FlowStep[] | null {
	if (!Array.isArray(raw)) return null;
	const out: FlowStep[] = [];
	for (const s of raw) {
		if (!isObj(s) || typeof s.step !== "string") return null;
		const { chapter } = s;
		if (
			chapter !== undefined &&
			(typeof chapter !== "string" || !LOWER_ULID.test(chapter))
		) {
			return null;
		}
		out.push({ step: s.step, ...(chapter !== undefined ? { chapter } : {}) });
	}
	return out;
}

/**
 * A chapter list (tree rules and limits are chaptersProblem's, checked by
 * the caller). `texts`: required (a set) or optional (an arrange).
 */
function parseChapterList(
	raw: unknown,
	texts: "required" | "optional",
): ChaptersArrangedEvent["chapters"] | null {
	if (!Array.isArray(raw)) return null;
	const out: ChaptersArrangedEvent["chapters"] = [];
	for (const c of raw) {
		if (!isObj(c) || typeof c.id !== "string") return null;
		const { id, parent, title, intro, closed, housekeeping } = c;
		if (parent !== undefined && typeof parent !== "string") return null;
		for (const t of [title, intro]) {
			if (typeof t === "string") continue;
			if (texts === "required" || t !== undefined) return null;
		}
		if (!isOptTrue(closed) || !isOptTrue(housekeeping)) return null;
		out.push({
			id,
			...(parent !== undefined ? { parent } : {}),
			...(title !== undefined ? { title: title as string } : {}),
			...(intro !== undefined ? { intro: intro as string } : {}),
			...(closed ? { closed } : {}),
			...(housekeeping ? { housekeeping } : {}),
		});
	}
	return out;
}

/**
 * File entries as stored: a path (as `line-marks` takes one), and at
 * least one of `old` and `new`, each a non-empty set `parseRanges` takes
 * (new-side lines from 1); `test` only true. Null when any is bad.
 */
function parseHoldFiles(raw: unknown): FileHold[] | null {
	if (!Array.isArray(raw)) return null;
	const out: FileHold[] = [];
	for (const f of raw) {
		if (!isObj(f) || !isStr(f.path) || !isOptTrue(f.test)) return null;
		const hold: FileHold = { path: f.path };
		for (const side of ["old", "new"] as const) {
			if (f[side] === undefined) continue;
			const ranges = parseRanges(f[side]);
			if (!ranges || ranges.length === 0) return null;
			if (side === "new" && (ranges[0] as [number, number])[0] < 1) return null;
			hold[side] = ranges;
		}
		if (!hold.old && !hold.new) return null;
		if (f.test) hold.test = true;
		out.push(hold);
	}
	return out;
}

/**
 * `[{chapter, files}]`, `chapter` a lowercase ULID. A move (`"move"`)
 * may name null (to none) and names at least one file.
 */
function parseGroups(
	raw: unknown,
	kind: "hold" | "move",
): { chapter: string | null; files: FileHold[] }[] | null {
	if (!Array.isArray(raw)) return null;
	const out: { chapter: string | null; files: FileHold[] }[] = [];
	for (const g of raw) {
		if (!isObj(g)) return null;
		const { chapter } = g;
		if (
			!(chapter === null && kind === "move") &&
			(typeof chapter !== "string" || !LOWER_ULID.test(chapter))
		) {
			return null;
		}
		const files = parseHoldFiles(g.files);
		if (!files || (kind === "move" && files.length === 0)) return null;
		out.push({ chapter, files });
	}
	return out;
}

/**
 * A chapters event (CAR-34), or null: a clean copy of the fields it
 * knows. Dropped: a `ts` past MAX_CHAPTERS_TS, a mark field anywhere, a limit or tree rule broken
 * (chaptersProblem), a `chapters-carried` not by auto or any other by
 * auto, an agent's without its agent.
 */
function parseChaptersEvent(
	raw: Obj,
	base: Omit<EventBase, "details"> & { details?: Record<string, unknown> },
): ChaptersEvent | null {
	if (!isChaptersTs(base.ts)) return null;
	if (chaptersMarkKey(raw)) return null;
	const { patchset } = raw;
	if (!isStr(patchset)) return null;
	if (raw.type === "chapters-carried") {
		if (base.by !== "auto" || !isStr(raw.from)) return null;
		const holds = parseGroups(raw.holds, "hold") as ChapterHolds[] | null;
		if (!holds || chaptersProblem({ ranges: holdRanges(holds) })) return null;
		return {
			...base,
			by: "auto",
			type: "chapters-carried",
			patchset,
			from: raw.from,
			holds,
		};
	}
	if (base.by === "auto") return null;
	const by = base.by;
	const extras = parseExtras(raw);
	if (!extras) return null;
	if (by === "ai" && !extras.agent) return null;
	const agent = by === "ai" && extras.agent ? { agent: extras.agent } : {};
	switch (raw.type) {
		case "chapters-set": {
			const { overview } = raw;
			const flow = parseFlow(raw.flow);
			const chapters = parseChapterList(raw.chapters, "required") as
				| ChapterEntry[]
				| null;
			const holds = parseGroups(raw.holds, "hold") as ChapterHolds[] | null;
			if (typeof overview !== "string" || !flow || !chapters || !holds) {
				return null;
			}
			if (
				chaptersProblem({
					chapters,
					overview,
					flow,
					ranges: holdRanges(holds),
				})
			) {
				return null;
			}
			// No chapters: the split is removed, and nothing else is said.
			if (
				chapters.length === 0 &&
				(overview !== "" || flow.length > 0 || holds.length > 0)
			) {
				return null;
			}
			return {
				...base,
				by,
				type: "chapters-set",
				patchset,
				overview,
				flow,
				chapters,
				holds,
				...agent,
			};
		}
		case "chapter-text": {
			const { chapter, title, intro, overview } = raw;
			if (typeof chapter !== "string") return null;
			const flow = raw.flow === undefined ? undefined : parseFlow(raw.flow);
			if (flow === null) return null;
			const out = { ...base, by, type: "chapter-text" as const, patchset };
			if (chapter === OVERVIEW) {
				if (title !== undefined || intro !== undefined) return null;
				if (overview !== undefined && typeof overview !== "string") return null;
				if (overview === undefined && flow === undefined) return null;
				if (chaptersProblem({ overview, flow })) return null;
				return {
					...out,
					chapter,
					...(overview !== undefined ? { overview } : {}),
					...(flow !== undefined ? { flow } : {}),
					...agent,
				};
			}
			if (!LOWER_ULID.test(chapter)) return null;
			if (overview !== undefined || flow !== undefined) return null;
			if (title !== undefined && typeof title !== "string") return null;
			if (intro !== undefined && typeof intro !== "string") return null;
			if (title === undefined && intro === undefined) return null;
			if (chaptersProblem({ chapters: [{ id: chapter, title, intro }] })) {
				return null;
			}
			return {
				...out,
				chapter,
				...(title !== undefined ? { title } : {}),
				...(intro !== undefined ? { intro } : {}),
				...agent,
			};
		}
		case "chapters-arranged": {
			const chapters = parseChapterList(raw.chapters, "optional");
			if (!chapters || chaptersProblem({ chapters })) return null;
			return {
				...base,
				by,
				type: "chapters-arranged",
				patchset,
				chapters,
				...agent,
			};
		}
		case "rows-placed": {
			const moves = parseGroups(raw.moves, "move");
			if (!moves || moves.length === 0) return null;
			if (chaptersProblem({ ranges: holdRanges(moves) })) return null;
			return { ...base, by, type: "rows-placed", patchset, moves, ...agent };
		}
		default:
			return null;
	}
}
