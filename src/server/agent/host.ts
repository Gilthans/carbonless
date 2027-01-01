import { join } from "node:path";
import { ulid } from "ulid";
import {
	AGENT_ENV_MASK,
	AGENT_PAGE_IDLE_MS,
	AGENT_TURN_MS,
	type AgentAnchor,
	type AgentCheck,
	type AgentConfig,
	type AgentIdentity,
	type AgentMessage,
	type AgentMessageRequest,
	type AgentOrigin,
	type AgentPostedRequest,
	type AgentSkills,
	type AgentSpanAnchor,
	type AgentStatus,
	type AgentThread,
	type AgentThreadsRead,
	type AgentView,
	type AgentViewTarget,
	type ChaptersAsk,
	COMMENT_POSTS,
	type CommentPosts,
	isAgentQuestion,
	isOpenToAgent,
	JOIN,
	JOINED_PREAMBLE,
	JOINED_THREAD_PREAMBLE,
	MAX_OPENED_PER_REQUEST,
	type OpenAgentThreadRequest,
	REVIEW_PREAMBLE,
	SUGGEST_RESOLVE,
	startedBy,
	type TriageAsk,
} from "../../shared/agent.js";
import type { PrAttention } from "../../shared/attention.js";
import {
	type CodeAddress,
	codeAddress,
	lineRange,
	prName,
} from "../../shared/codeRef.js";
import { inGitOrder } from "../../shared/diffHunk.js";
import { fileLayout, type LayoutEdit } from "../../shared/layout.js";
import {
	all,
	type LineRanges,
	normalize,
	size,
	subtract,
	union,
} from "../../shared/lineRanges.js";
import { marksOf, type SinceUnit } from "../../shared/pieces.js";
import { isSafePath, validOwnerRepo } from "../../shared/repoPath.js";
import type { ThreadPlacement } from "../../shared/rereview/placement.js";
import type { PrStack, StackPr } from "../../shared/stack.js";
import type {
	ClusterState,
	ClusterView,
	CodeAnchor,
	CodeWindow,
	Counts,
	DiffLine,
	DiffSide,
	FileHunks,
	FileStatus,
	FileView,
	ReviewThread,
	ReviewView,
	Snapshot,
	ThreadComment,
} from "../../shared/types.js";
import { chaptersGuide } from "../chapters/guide.js";
import {
	type ArrangeChaptersInput,
	ChaptersCarryError,
	type ChaptersCheck,
	ChaptersHeadError,
	ChaptersRefusedError,
	type ChaptersView,
	type EditChapterInput,
	type PlaceLinesInput,
	type ReviewChapters,
	type SetChaptersInput,
} from "../chapters/review.js";
import { missingCommits } from "../clone.js";
import { readConfig } from "../config.js";
import { loadFileHunks, readBlobs, statBlob } from "../diff/snapshot.js";
import { chooseEncoding, decodeLines } from "../diff/text.js";
import { GhError } from "../errors.js";
import type { PrMeta, PrRef } from "../gh.js";
import { GitError, runGitBuffer } from "../git.js";
import type { ReviewGlossary } from "../glossary/compose.js";
import { stripMarker } from "../marker.js";
import {
	type AgentAttentionHolder,
	agentAttention,
	attentionErrorText,
	NO_HOME_ATTENTION,
} from "../mcp/reviews.js";
import { oneError } from "../oneError.js";
import { RefStore } from "../review/refStore.js";
import { slugify } from "../slug.js";
import { prepareGuide, triageGuide } from "../triage/guide.js";
import {
	type AgentTriage,
	type ReviewTriage,
	type SetTriageInput,
	type TriageCheck,
	TriageHeadError,
	TriagePinnedError,
} from "../triage/review.js";
import type { RunFacts } from "../triage/runState.js";
import { agentsDir } from "./checkout.js";
import { ReviewClaim } from "./claim.js";
import type { FileLinesRead } from "./codeLinks.js";
import { joinRead, liveGithubThreads, resolveView } from "./githubJoin.js";
import { JoinBroker, type WatchLease } from "./join.js";
import { noteLatestSkills } from "./latestSkills.js";
import { type OtherPr, OtherPrs, StillReadingError } from "./otherPrs.js";
import {
	type AnchorPatchset,
	anchorFor,
	anchorOpened,
	type CommentRole,
	type GithubThreadFacts,
	type HeadBases,
	headBaseNotice,
	headBases,
	OID,
	type PromptCodeEnvelope,
	type PromptEnvelope,
	type PromptMessage,
	type PromptReview,
	type PromptReviewEnvelope,
	patchsetOpened,
	recordedBase,
	sanitizeEnvelope,
	sanitizeThirdParty,
	takeSuggestion,
	threadEnvelope,
} from "./prompt.js";
import {
	type AgentDiff,
	type AgentDiffRequest,
	AgentDiffRequestError,
	type AgentProgressRead,
	type AgentProgressRequest,
	type AgentSinceFile,
	type AtHead,
	analyse,
	atHead,
	type DiffFileOut,
	fileDiff,
	fileWindow,
	isReadablePath,
	MAX_DIFF_CHARS,
	MAX_FILE_BYTES,
	MIN_FILE_BUDGET,
	signsOf,
} from "./reads.js";
import {
	AgentRunner,
	type RunnerFacts,
	type SelfMcp,
	type SinceHunk,
	SPAWN_BUSY,
	type SpawnJoin,
	viewOf,
} from "./runner.js";
import { skillList, skillsState } from "./skills.js";
import {
	type AgentThreadFold,
	AgentThreadStore,
	ReviewConversationError,
	UnknownAgentThreadError,
} from "./store.js";

/** No review page request this long ends a spawned agent (the registry's idle time). */
const PAGE_IDLE_MS = AGENT_PAGE_IDLE_MS;

/** The port this server listens on (serve.ts sets it): the claim names it. */
let listeningPort = 0;
export const setServerPort = (port: number): void => {
	listeningPort = port;
};
const serverPort = (): number => listeningPort;

/** crb's own /mcp as this machine reaches it (serve.ts sets it once listening). */
let selfMcp: SelfMcp | null = null;
export const setServerMcp = (mcp: SelfMcp | null): void => {
	selfMcp = mcp;
};
const serverMcp = (): SelfMcp | null => selfMcp;

/** What the host asks of its ACP runner (an AgentRunner; a stub in tests). */
export type HostRunner = Pick<
	AgentRunner,
	| "status"
	| "asked"
	| "poke"
	| "stop"
	| "detach"
	| "cancel"
	| "close"
	| "handed"
	| "activity"
	| "replied"
	| "takeNotice"
	| "fenced"
	| "holdsAgent"
	| "pastLimit"
	| "touched"
	| "longTurn"
	| "skills"
	| "trial"
	| "trying"
	| "answerer"
>;

/** A joined session's token isn't (or is no longer) this review's (code unknown-token). */
export class SessionTokenError extends Error {
	constructor() {
		super(
			"This token isn't joined to the review (it left, was disconnected or replaced): call attach again",
		);
	}
}

/** A joined session's reply to a thread `next` didn't hand it (code not-handed). */
export class NotHandedError extends Error {
	constructor(readonly thread: string) {
		super(
			`Thread ${thread} isn't the one handed to you: call next and reply to the thread it gives`,
		);
	}
}

/** A joined session's reply that can't be stored as asked (code invalid). */
export class BadReplyError extends Error {}

/** `open` called with no question held, or one past its time limit (code not_answering). */
export class NotHoldingError extends Error {
	constructor(why?: string) {
		super(
			why ??
				"open works only while you answer a question: call next, open from that question, then reply",
		);
	}
}

/** `open` on code that isn't in the PR, or lines or columns out of range (code bad_anchor). */
export class BadAnchorError extends Error {}

/** `open` on a GitHub thread the reviewer couldn't ask on (code thread_unavailable). */
export class ThreadUnavailableError extends Error {}

/** `open` on the thread the request was asked on (code own_thread). */
export class OwnThreadError extends Error {
	constructor() {
		super(
			"That is the conversation the request was asked in: answer it with reply instead",
		);
	}
}

/** `open` past MAX_OPENED_PER_REQUEST conversations from one request (code too_many). */
export class TooManyOpenedError extends Error {
	constructor() {
		super(
			`This request already started ${MAX_OPENED_PER_REQUEST} conversations: say the rest in your reply`,
		);
	}
}

/** Where `open` puts a conversation: code (a file, or lines in it) or a GitHub thread. */
export type OpenTarget =
	| {
			code: {
				path: string;
				side?: "LEFT" | "RIGHT";
				line?: number;
				startLine?: number;
				startCol?: number;
				endCol?: number;
			};
			thread?: undefined;
	  }
	| { thread: string; code?: undefined };

/** What `open` answers: the conversation, whether it is new, and how to cite it in a reply. */
export interface OpenResult {
	thread: string;
	created: boolean;
	cite: string;
}

/** The citation token for an agent thread in a reply (the web links it). */
const citeOf = (thread: string): string => `crb:c/${thread}`;

/** What `next` hands a joined session. */
export interface SessionQuestion {
	/** First: what follows is data. */
	preamble: string;
	thread: string;
	/** The last human message: the reply's `replyTo`. */
	replyTo: string | undefined;
	envelope: PromptEnvelope;
	anchoredFile: { path: string; commit: string; text: string } | null;
	hunk: string | null;
}

/** The review as a joined session sees it (`review`, an approved `attach`). */
export interface SessionReviewFacts {
	repo: string;
	pr: number;
	url: string;
	base: { ref: string; commit: string };
	head: { ref: string; commit: string };
	mergeBase: string;
	title?: string;
	body?: string;
	files?: string[];
	/** The PR's GitHub review threads (the `review` tool): ids to `open` on. */
	threads?: SessionGithubThread[];
	/** More than MAX_SESSION_THREADS: the rest are left out. */
	threadsTruncated?: boolean;
	/** GitHub's threads couldn't be read (why, one line). */
	threadsError?: string;
	/** When the GitHub read the threads come from started (ISO). */
	threadsReadAt?: string;
	/** The threads' places on the review's head couldn't be read (why): each thread's `atHead` is then absent. */
	placementsError?: string;
	/** The reviewer's patch sets in order: each a head they reviewed (`startedAt` ISO). */
	patchsets?: SessionPatchset[];
	/** The newest patch set: the last head the reviewer marked lines on; null for none. */
	lastReviewed?: number | null;
	/**
	 * What `diff`'s `from: "last"` compares from: the newest patch set
	 * before the review's head (the page's default since view); null for
	 * none (only the full diff).
	 */
	sinceLast?: number | null;
	/** The review's head is this patch set; null: a head that is no patch set yet. */
	headPatchset?: number | null;
	/**
	 * The PR's head on GitHub as last read; `newer`: pushed past the
	 * review's head (the page's head dot): `diff` with `to: "head"` reads it.
	 */
	prHead?: { commit: string; newer: boolean };
	/** The reviewer's patch sets couldn't be read (why). */
	patchsetsError?: string;
	/**
	 * Who holds the PR's turn now and why (CAR-47; [] when merged or
	 * closed), sanitised. Absent when it couldn't be read: attentionError.
	 */
	attention?: AgentAttentionHolder[];
	attentionError?: string;
	/** The PRs this one is stacked on and under (CAR-267), titles sanitised. Absent when it couldn't be read: stackError. */
	stack?: PrStack;
	stackError?: string;
}

/** The review's PR's attention set for `review`: the set, or why not. */
async function sessionAttention(
	r: { repo: string; pr: number },
	read:
		| ((owner: string, repo: string, number: number) => Promise<PrAttention>)
		| undefined,
): Promise<Pick<SessionReviewFacts, "attention" | "attentionError">> {
	if (!read) return { attentionError: NO_HOME_ATTENTION };
	const [owner = "", repo = ""] = r.repo.split("/");
	try {
		return { attention: agentAttention(await read(owner, repo, r.pr)) };
	} catch (error) {
		return { attentionError: attentionErrorText(error) };
	}
}

/** A patch set as `review` lists it. */
interface SessionPatchset {
	number: number;
	head: string;
	mergeBase: string;
	startedAt: string;
}

/** A GitHub review thread as the `review` tool lists it (bodies sanitised and capped). */
interface SessionGithubThread {
	id: string;
	path: string;
	line: number | null;
	side: "LEFT" | "RIGHT" | null;
	resolved: boolean;
	outdated: boolean;
	comments: { author: string; body: string }[];
	/** Only the opening comment is listed: the others couldn't be read now. */
	commentsPartial?: boolean;
	/** Where crb shows it on the review's head, as the page places it, or why it can't say (`unknown`). */
	atHead: AtHead;
}

/**
 * How old a GitHub read `review` and `open`'s thread checks may use (ms):
 * a recent or running read is reused, an older one replaced, so "was it
 * resolved?" is answered from GitHub as of at most this long ago.
 */
const AGENT_GITHUB_MAX_AGE_MS = 30_000;

/** At most this many GitHub threads in `review`. */
const MAX_SESSION_THREADS = 200;
/** A comment body in `review`, in characters (cut with an ellipsis). */
const MAX_SESSION_COMMENT = 2048;

/** What a joined session's tools read of the review (reviewAgentHost's facts). */
export interface SessionFacts {
	facts: RunnerFacts;
	viewer?: string;
	/** The coverage the page shows for `target` (none: the review's default comparison). */
	coverage?(
		target?: AgentViewTarget,
		opts?: { carries?: boolean },
	): Promise<SessionCoverage>;
	/** A comparison's files and hunks for `diff` (Session.agentDiff). */
	diff?(c: AgentDiffRequest): Promise<AgentDiff>;
	/** A comparison's coverage for `progress` with from/to (Session.agentProgress, CAR-451). */
	progress?(c: AgentProgressRequest): Promise<AgentProgressRead>;
	/** The reviewer's patch sets, read now, and the review's head's (Session.agentPatchsets). */
	reviewPatchsets?(): Promise<ReviewPatchsets>;
	/** A text file's lines at `commit:path` from crb's clone, as the page decodes them. */
	fileLines?(commit: string, path: string): Promise<FileLinesRead>;
	/** The PR's stack, read from GitHub now (CAR-267). */
	stack?(): Promise<PrStack>;
	/** Another PR, from crb's clone of its repo (made first when there is none): a read, no review starts there. */
	otherPr?(ref: PrRef): Promise<OtherPr>;
	/** A text file's lines in another clone of crb's (OtherPr's `clone`), as `fileLines` reads them. */
	linesIn?(clone: string, commit: string, path: string): Promise<FileLinesRead>;
	/** The code links in these texts that crb knows can't open, with why. */
	badCodeLinks?(
		texts: readonly string[],
	): Promise<{ link: string; why: string }[]>;
	/** The reviewer's glossary: its revision rides on the status (`glossaryRev`). */
	glossary?: ReviewGlossary;
	/** The review's cluster layouts (CAR-240): `clusters`, `split`, `merge`, `reset`. */
	layout?: ReviewAgentSource["layout"];
	/** The reviewer's split into chapters (CAR-34): the chapters tools and `chaptersRev`. */
	chapters?: ReviewChapters;
	/** The reviewer's triage (CAR-604): the triage tools, `triageRev` and a triage ask's request. */
	triage?: ReviewTriage;
	/** Starts a snapshot's patch set for a chapters ask sent (Session.startPatchset): true when it started; never throws. */
	startPatchset?(revision: string): Promise<boolean>;
}

/** The reviewer's patch sets, which one the review's head is, and the PR's head. */
interface ReviewPatchsets {
	patchsets: readonly {
		number: number;
		head: string;
		mergeBase: string;
		startedAt: number;
	}[];
	current: number | null;
	/** The PR's head as last read; `newer`: past the review's head (the page's head dot). */
	prHead: { commit: string; newer: boolean };
}

/** What `diff` answers. */
export interface SessionDiff {
	/** Another PR's diff (`pr`): which. */
	pr?: string;
	comparison: {
		/** The full diff's merge base, or the since view's earlier patch set's head. */
		base: string;
		head: string;
		from: number | null;
		to: number | null;
		/**
		 * Without from/to: "message", the comparison of the question held
		 * (its since view too), as progress reads it (CAR-576); "default"
		 * the review's head: no question held, one without a view, or one
		 * whose view can't be read now (`notice` says).
		 */
		source?: "message" | "default";
	};
	/**
	 * One line on what was served instead of what was asked (a held
	 * question's view that can't be read now), or that the question's
	 * merge base moved since it was asked (CAR-576).
	 */
	notice?: string;
	files: DiffFileOut[];
	/** The since view: files it doesn't change (not listed). */
	unchanged?: number;
	/** Nothing was pushed since the reviewer's last pass (this patch set): no files. */
	nothingPushed?: number;
	/** Past the budget: these files' hunks were left out; ask for each by path. */
	omitted?: string[];
}

/** What `ref` is asked for (CAR-267): code of this PR, or of another. */
export interface RefRequest {
	/** `owner/name`; none: this PR's repo. */
	repo?: string;
	/** None: this PR. */
	pr?: number;
	path: string;
	side?: "LEFT" | "RIGHT";
	startLine?: number;
	line: number;
	/** The lines meant, as the agent read them. */
	expect: readonly string[];
}

/** What `file` answers. */
export interface SessionFile {
	/** Another PR's file (`pr`): which. */
	pr?: string;
	path: string;
	commit: string;
	lines: number;
	startLine: number;
	endLine: number;
	text: string;
	/** Past the budget: ask again from this line. */
	nextLine?: number;
}

/** Lines `ref` lists at most when they aren't the ones expected. */
const MAX_REF_LINES = 100;

const diffUnavailable = (why: string) =>
	new CoverageError(
		`The diff can't be read now (${why}): say so, don't guess it`,
	);

/** A `diff` or `file` request the tool refuses as made. */
export class BadReadError extends Error {}
/** A `file` read of a path the commit hasn't, or not as text. */
export class NotFoundError extends Error {}

/** One comparison's coverage, as the page reads it (Session.coverage). */
interface SessionCoverage {
	/** The comparison's merge base and head. */
	base: string;
	head: string;
	view: ReviewView;
	/** A head past the newest patch set whose engine failed: the view without its carries. */
	carries?: "unavailable";
}

/** The reviewer's progress couldn't be read (code unavailable): never an empty or all-reviewed answer. */
export class CoverageError extends Error {}

/** Line ranges by side, inclusive: LEFT in the base's numbering, RIGHT in the head's. */
interface SideRanges {
	LEFT: [number, number][];
	RIGHT: [number, number][];
}

/** One changed file's lines in `progress`: each changed line in exactly one of the three. */
export interface SessionProgressFile {
	path: string;
	oldPath?: string;
	status: FileStatus;
	reviewed: SideRanges;
	unreviewed: SideRanges;
	crossedOff: SideRanges;
	/** File-level changes (a rename, a mode, a binary file): their state. */
	whole?: { label?: string; state: ClusterState }[];
}

/**
 * One file of the since view in `progress` (CAR-451): its lines as the
 * since view's bar counts them, and what is still to read there by kind
 * (units: a piece of what changed since, or a cluster's rest).
 */
interface SessionSinceFile {
	path: string;
	lines: Counts;
	/** Unmarked: their lines, and how many units of each kind. */
	toRead?: {
		lines: number;
		units: Partial<Record<SinceUnit["kind"], number>>;
	};
}

/** One cluster as `clusters` lists it (CAR-240): ranges inclusive. */
interface LayoutClusterOut {
	id: string;
	old: [number, number][];
	new: [number, number][];
	/** Its changed lines. */
	lines: number;
	reviewed: number;
	crossedOff: number;
}

/** A changed file's clusters as `clusters` lists them. */
export interface FileClustersOut {
	path: string;
	layout: "default" | "custom";
	clusters: LayoutClusterOut[];
}

/** The comparison a `progress` answer describes. */
interface ProgressComparison<K extends "full" | "since"> {
	/** The full diff against the merge base, or the since view from patch set `from`. */
	kind: K;
	/** The full view's merge base (LEFT lines' numbering), or the since view's earlier patch set's head. */
	base: string;
	head: string;
	/** The since view's earlier patch set; null for the full view. */
	from: number | null;
	/** The compared head's patch set; null for a head that is none yet. */
	patchset: number | null;
	/**
	 * `request`: the from/to asked for; else the view of the question
	 * held, or of the reviewer's latest message in the review
	 * conversation (`message`), or the review's default.
	 */
	source: "request" | "message" | "default";
}

/** What `progress` answers: the comparison and its coverage, by its kind. */
export type SessionProgress =
	| {
			comparison: ProgressComparison<"full">;
			/** Lines by range. */
			files: SessionProgressFile[];
			/** The page's line counts for this comparison. */
			lines: Counts;
			/** The page's cluster counts: layout clusters under a custom layout (CAR-240). */
			clusters: Counts;
			/**
			 * A head past the newest patch set whose carried marks crb
			 * couldn't compute: counted without them, as the page shows it
			 * then (so fewer lines read as reviewed).
			 */
			carries?: "unavailable";
	  }
	| {
			comparison: ProgressComparison<"since">;
			/** Counts per file, as the since view's bar counts them. */
			files: SessionSinceFile[];
			/** The since view's bar. */
			lines: Counts;
			/**
			 * Nothing pushed since the reviewer's last patch set (this one):
			 * no since view to count, not "nothing left to review".
			 */
			nothingPushed?: number;
			/** The since view couldn't be built as an interdiff: it counts whole clusters, as the page does then. */
			interdiff?: "unavailable";
	  };

/** A request the agent host refuses as made (the app answers 400). */
export class AgentRequestError extends Error {}

/** A new comment's span as posted (NewThreadRequest's fields). */
export interface PostedSpan {
	path: string;
	commit: string;
	subject: "line" | "file";
	side?: DiffSide;
	line?: number;
	startSide?: DiffSide;
	startLine?: number;
}

/** Whether a conversation's span anchor is the posted span (columns aside: GitHub has none). */
function sameSpan(a: AgentAnchor, s: PostedSpan): boolean {
	if (a.subject === "thread" || a.subject === "review") return false;
	if (a.path !== s.path || a.commit !== s.commit || a.subject !== s.subject) {
		return false;
	}
	if (a.subject === "file") return true;
	return (
		a.side === s.side &&
		a.line === s.line &&
		a.startSide === (s.startSide ?? s.side) &&
		a.startLine === (s.startLine ?? s.line)
	);
}

/**
 * A request that conflicts with what is there (the app answers 409): a
 * conversation already on that GitHub thread (`thread` names it), a
 * question on a resolved GitHub thread, a resolve of a thread conversation.
 */
export class AgentConflictError extends Error {
	constructor(
		message: string,
		readonly thread?: string,
	) {
		super(message);
	}
}

/** What the host reads of the review's GitHub threads and patch sets. */
export type AgentGithub = Pick<
	ReviewAgentSource,
	"threads" | "thread" | "patchsets" | "threadsAt"
> & {
	/** The snapshot's merge base (a viewed head's, unless it is a patch set's). */
	base(): string;
	/**
	 * A viewed head's own merge base with the base branch (RunnerFacts
	 * headBase): a view on a head no patch set has is numbered in it
	 * (CAR-315). Absent: base().
	 */
	headBase?(head: string): Promise<string>;
	/** Every thread of a read placed on the review's head, by id (Session.agentPlacedAtHead). */
	placedAtHead?(
		readId: string,
		current?: number | null,
	): Promise<{
		placed: Map<string, ThreadPlacement>;
		resolvedFailed?: string;
	}>;
	/** The comments (author, markdown) of these threads, by id; absent: openers only. */
	comments?(
		ids: string[],
		maxAgeMs?: number,
	): Promise<Map<string, { author: string; body: string }[]>>;
};

/** What a turn's calls to crb's tools say it is doing, as the status has them. */
type TurnMarks = Pick<AgentStatus, "splitting" | "triaging">;

/**
 * The errors a chapters tool answers as they are (the MCP maps each to its
 * code; ChaptersBehindError is a ChaptersRefusedError); anything else
 * becomes one sentence (AgentHost #chaptersCall).
 */
const CHAPTERS_ANSWERS: readonly (abstract new (...args: never[]) => Error)[] =
	[
		ChaptersHeadError,
		ChaptersRefusedError,
		ChaptersCarryError,
		SessionTokenError,
		CoverageError,
	];

/**
 * A private ref's tip ("" before the first write), which the status
 * carries so the page reads the glossary, the split or the triage again
 * when the agent (or another server) writes it. Undefined with no store,
 * or while git can't read the ref (as `threadsRev`).
 */
async function revisionOf(
	store: { revision(): Promise<string> } | undefined,
): Promise<string | undefined> {
	try {
		return await store?.revision();
	} catch (error) {
		if (!(error instanceof GitError)) throw error;
		return undefined;
	}
}

/** As CHAPTERS_ANSWERS, for a triage tool (AgentHost #triageCall). */
const TRIAGE_ANSWERS: typeof CHAPTERS_ANSWERS = [
	TriageHeadError,
	TriagePinnedError,
	SessionTokenError,
	CoverageError,
];

/**
 * A review's agent as its Session owns it: the ACP runner, the join broker
 * (a session joined through MCP answers instead while it is joined), and
 * the one store of the reviewer's agent threads every route goes through
 * (its dedupe of clientIds holds within one store). Thread conversations
 * are joined with GitHub's threads on every read (githubJoin.ts).
 */
export class AgentHost {
	readonly #restored: Promise<void>;

	constructor(
		private readonly runner: HostRunner,
		private readonly store: AgentThreadStore,
		private readonly code: (
			anchor: AgentAnchor,
			at: string,
		) => Promise<CodeWindow | undefined>,
		private readonly github: AgentGithub,
		readonly join: JoinBroker,
		private readonly session?: SessionFacts,
		opts: { now?: () => number; pageIdleMs?: number; idleTurnMs?: number } = {},
	) {
		this.#restored = join.restore().catch(() => {});
		this.#now = opts.now ?? Date.now;
		this.#pageIdleMs = opts.pageIdleMs ?? PAGE_IDLE_MS;
		this.#idleTurnMs = opts.idleTurnMs ?? AGENT_TURN_MS;
		this.#pageSeenAt = this.#now();
		join.onTurnEnd(() => this.#turnEnded());
		this.#armPage();
	}

	readonly #now: () => number;
	readonly #pageIdleMs: number;
	/** The longest a closed page's agent waits for its turn to end. */
	readonly #idleTurnMs: number;
	/** The review page's last request (ms), the review's opening before the first: its status polls count, MCP doesn't. */
	#pageSeenAt: number;
	/** A page asked for something. */
	#hadPage = false;
	#pageTimer: ReturnType<typeof setTimeout> | null = null;
	/** The page went idle during a turn: the spawned agent ends at its end. */
	#idleDue = false;
	#closed = false;

	/**
	 * A request from the review's page (its routes, its status polls):
	 * the page is open. A spawned agent ends once none came for
	 * pageIdleMs, between turns ("Closing the review page ends it").
	 */
	pageSeen(): void {
		this.#pageSeenAt = this.#now();
		this.#hadPage = true;
		this.#idleDue = false;
		this.#armPage();
	}

	/**
	 * Whether the reviewer may have the review open: a page of it asked for
	 * something within the time after which a page counts as closed. A review
	 * the queue opened (triage/queueReview.ts) has none until they do.
	 */
	pageLately(): boolean {
		return this.#hadPage && !this.#pageStale();
	}

	#armPage(): void {
		if (this.#pageTimer) clearTimeout(this.#pageTimer);
		this.#pageTimer = null;
		if (this.#closed) return;
		const left = this.#pageSeenAt + this.#pageIdleMs - this.#now();
		this.#pageTimer = setTimeout(() => this.#pageIdle(), Math.max(0, left));
		this.#pageTimer.unref?.();
	}

	#pageStale(): boolean {
		return this.#now() - this.#pageSeenAt >= this.#pageIdleMs;
	}

	#pageIdle(): void {
		this.#pageTimer = null;
		if (this.#closed) return;
		if (!this.#pageStale()) {
			this.#armPage();
			return;
		}
		// Only the agent this server runs: its spawned join, or its runner
		// holding the claim. Not the shared spawn flag alone: that may be
		// another server's agent (this runner `elsewhere`), or set beside
		// an outside session joined here.
		if (!this.runsSpawned()) return;
		// An answer in progress still lands: it ends at the turn's end, or
		// at the latest after idleTurnMs (a turn that never ends, or a
		// long turn that outlasts it: it is ended then; what it stored
		// stays, and the question waits again).
		if (this.join.inTurn()) {
			this.#idleDue = true;
			this.#pageTimer = setTimeout(() => {
				this.#pageTimer = null;
				if (!this.#idleDue || this.#closed) return;
				this.#idleDue = false;
				if (this.#pageStale() && this.runsSpawned()) {
					void this.detach().catch(() => {});
				}
			}, this.#idleTurnMs);
			this.#pageTimer.unref?.();
			return;
		}
		void this.detach().catch(() => {});
	}

	/** This server runs the review's spawned agent (not just the shared flag). */
	runsSpawned(): boolean {
		// An outside session joined here: whatever the runner still holds
		// (its claim until a status winds it down), the timer leaves it be.
		if (this.join.isJoined() && !this.join.isSpawned()) return false;
		return this.join.isSpawned() || this.runner.holdsAgent();
	}

	#turnEnded(): void {
		if (!this.#idleDue || this.#closed) return;
		this.#idleDue = false;
		if (this.#pageStale() && this.runsSpawned()) {
			void this.detach().catch(() => {});
		} else this.#armPage();
	}

	/** The joined session (by `since`) and the head its last `next` saw. */
	#seen: { since: string; head: string; mergeBase: string } | null = null;

	/** The runner's status, with a joined session (or a request to join) laid over it. */
	async status(): Promise<AgentStatus> {
		return this.#withMarks(await this.#status());
	}

	async #status(): Promise<AgentStatus> {
		await this.#restored;
		const { seen: acpSeen, ...base } = await this.runner.status();
		const { presence, ...view } = this.join.view();
		const joinSeen = this.join.seen();
		const seen = Math.max(
			acpSeen ? Date.parse(acpSeen) : Number.NEGATIVE_INFINITY,
			joinSeen ?? Number.NEGATIVE_INFINITY,
		);
		const { glossary, chapters, triage } = this.session ?? {};
		const [glossaryRev, chaptersRev, triageRev] = await Promise.all([
			revisionOf(glossary),
			revisionOf(chapters),
			revisionOf(triage),
		]);
		const { skills: _runnerSkills, ...rest0 } = base;
		const joined = view.joined;
		const via = view.via ?? "mcp";
		const skills = this.skills();
		const out: AgentStatus = {
			...rest0,
			...view,
			...this.#spawnedFields(),
			...(Number.isFinite(seen) ? { seen: new Date(seen).toISOString() } : {}),
			...(glossaryRev !== undefined ? { glossaryRev } : {}),
			...(chaptersRev !== undefined ? { chaptersRev } : {}),
			...(triageRev !== undefined ? { triageRev } : {}),
			...(this.#layoutRev > 0 ? { layoutRev: String(this.#layoutRev) } : {}),
			...(skills ? { skills: skillsState(skills) } : {}),
		};
		if (!joined) return out;
		const handed = this.join.handedOut();
		if (via === "acp") {
			// crb's own agent: the page shows it as spawned (no `joined`,
			// which means an invited session there), with its live activity.
			// A failed turn keeps its reason up (red) until the next one.
			const { joined: _, elsewhere: __, ...rest } = out;
			return {
				...rest,
				state:
					presence === "busy"
						? "busy"
						: out.state === "error"
							? "error"
							: "ready",
				agent: { name: joined.name, version: joined.harness ?? "", via },
			};
		}
		// An invited session: its presence, the question it holds.
		const {
			answering: _,
			error: __,
			errorAt: _____,
			stderr: ____,
			elsewhere: ___,
			...rest
		} = out;
		return {
			...rest,
			connected: true,
			state:
				presence === "listening"
					? "ready"
					: presence === "busy"
						? "busy"
						: presence === "away"
							? "away"
							: "reconnecting",
			agent: {
				name: joined.name,
				version: joined.harness ?? "",
				via,
				machine: joined.machine,
			},
			since: joined.since,
			// Away: no "answering" on its thread (the hand-out stays, so
			// `next` gives it back on reconnect).
			...(handed && presence !== "away"
				? {
						answering: {
							thread: handed.thread,
							text: "",
							activity: [],
							...(handed.asked ? { asked: handed.asked } : {}),
						},
					}
				: {}),
		};
	}

	/** Who answers a question here, as the status says it, without reading that (AgentRunner.answerer). */
	answerer(): Omit<RunFacts, "thread"> {
		const { joined, presence } = this.join.view();
		const away = presence === "away";
		const handed = away ? null : this.join.handedOut();
		return {
			...(joined && !this.join.isSpawned()
				? { connected: !away }
				: this.runner.answerer()),
			...(handed ? { answering: handed.thread } : {}),
		};
	}

	/**
	 * The agent's skills (CAR-251): a spawned agent's from ACP (also before
	 * its join), else what it reported with the `skills` tool; an invited
	 * session's from its `skills` tool. Undefined with no agent.
	 */
	skills(): AgentSkills | undefined {
		const { joined, via } = this.join.view();
		if (joined && (via ?? "mcp") === "mcp") return this.join.skills();
		const acp = this.runner.skills();
		if (acp?.state === "listed" || !joined) return acp;
		const told = this.join.skills();
		return told?.state === "listed" ? told : acp;
	}

	/** `spawned` and `spawnedAt` while this review's spawn flag is set. */
	#spawnedFields(): Pick<AgentStatus, "spawned" | "spawnedAt"> {
		const at = this.join.spawnedAt();
		return at === null
			? {}
			: { spawned: true, spawnedAt: new Date(at).toISOString() };
	}

	/** The thread a replaced spawned agent may still answer (JOIN.acpStopMs after an Approve): `next` skips it. */
	busyThread(): string | null {
		return this.join.replaceGrace()?.thread ?? null;
	}

	/**
	 * Threads `next` skips: the one a replaced spawned agent may still
	 * answer, and those whose stop message the runner is storing.
	 */
	#skipped(): Set<string> {
		const busy = this.busyThread();
		return new Set([...(busy ? [busy] : []), ...this.runner.fenced()]);
	}

	/**
	 * In use by a joined session (or a request to join): the registry
	 * doesn't evict it. A spawned agent counts only while its page was
	 * seen within pageIdleMs, or while it is in a turn: its own MCP calls
	 * never keep the review open.
	 */
	active(): boolean {
		if (this.join.isSpawned()) {
			return (
				this.join.inTurn() ||
				this.join.view().joinRequest !== undefined ||
				!this.#pageStale()
			);
		}
		return this.join.active();
	}

	/** The threads in opened order, joined with GitHub; a line anchor's carries its code window. */
	async threads(): Promise<AgentThread[]> {
		const folds = await this.#joined(await this.store.read());
		return Promise.all(folds.map((t) => this.#view(t)));
	}

	/** threads(), with the revision they were read at (the status's `threadsRev`). */
	async threadsRead(): Promise<AgentThreadsRead> {
		const read = await this.store.readWithRevision();
		const folds = await this.#joined(read.threads);
		return {
			threads: await Promise.all(folds.map((t) => this.#view(t))),
			revision: read.revision,
		};
	}

	/**
	 * Each span thread's id, anchor and when it was asked (what placement
	 * reads): a live thread conversation goes where its GitHub thread goes,
	 * so it is left out (one joined to the thread its comment started is
	 * in, where it was asked: CAR-236); an orphan comes with its span anchor. The review
	 * conversation has no code to place on: left out.
	 */
	async asked(): Promise<
		{ id: string; anchor: AgentSpanAnchor; at: string }[]
	> {
		const out: { id: string; anchor: AgentSpanAnchor; at: string }[] = [];
		for (const { id, anchor, at, joins } of await this.#joined(
			await this.store.read(),
		)) {
			// One joined to a thread (CAR-236) is placed where it was asked
			// too: a view that doesn't list its thread shows it there.
			if (anchor.subject === "thread" && joins) {
				out.push({ id, anchor: joins.asked, at });
				continue;
			}
			if (anchor.subject === "thread" || anchor.subject === "review") continue;
			out.push({ id, anchor, at });
		}
		return out;
	}

	/**
	 * Opens a thread on a span, on a GitHub thread (`req.thread`): one
	 * listed, with an id and not deleted (else AgentRequestError), and with
	 * no conversation yet (else AgentConflictError naming it), or the review
	 * conversation (`req.review`: one per review, else AgentConflictError
	 * naming it). A resend of an opening already written returns its thread.
	 */
	async open(req: OpenAgentThreadRequest): Promise<AgentThread> {
		// A resend of an opening already stored: its thread, whatever GitHub says now.
		const known = await this.store.openedWith(req.clientId);
		if (known !== undefined) {
			return this.#view(await this.#joinedOne(await this.store.find(known)));
		}
		const given = [req.span, req.thread, req.review].filter(
			(x) => x !== undefined,
		).length;
		if (given !== 1) {
			throw new AgentRequestError(
				"A span, a thread or the review, one of them",
			);
		}
		// After the cheap checks: a view on a head may read git (CAR-315).
		const view = req.view ? await this.#resolveView(req.view) : undefined;
		let anchor: AgentAnchor;
		if (req.span) anchor = req.span;
		else if (req.thread !== undefined) {
			anchor = await this.#threadAnchor(req.thread);
		} else anchor = { subject: "review" };
		await this.#startAsked(req.chaptersAsk);
		const t = await this.store
			.open({
				anchor,
				text: req.text,
				by: "human",
				clientId: req.clientId,
				...(view ? { view } : {}),
			})
			.catch((error: unknown) => {
				if (error instanceof ReviewConversationError) {
					throw new AgentConflictError(error.message, error.thread);
				}
				throw error;
			});
		await this.#sent(t, req.triageAsk);
		return this.#view(await this.#joinedOne(t));
	}

	/**
	 * Puts a question of crb's own making in the review conversation, the
	 * reviewer's words sent for them (CAR-604: an automatic triage, a
	 * preparation), opening it when there is none. `triage` records the
	 * request it is, `by` the reviewer or their setting. Answers where the
	 * question is. With `clientId`, a question already stored under it isn't
	 * asked again: the answer names the conversation's latest question.
	 */
	async askReview(
		text: string,
		opts: {
			triage?: TriageAsk & { by: "human" | "auto" };
			clientId?: string;
		} = {},
	): Promise<{ thread: string; message: string }> {
		const clientId = opts.clientId ?? `crb.${ulid().toLowerCase()}`;
		const talk = (await this.store.read()).find(
			(t) => t.anchor.subject === "review",
		);
		const there = talk?.id;
		const last = talk && lastAsk(talk);
		if (
			there &&
			last &&
			((await this.store.openedWith(clientId)) === there ||
				(await this.store.messagedWith(there, clientId)))
		) {
			return { thread: there, message: last };
		}
		const ask = { by: "human" as const, text, clientId };
		const t = there
			? await this.store.message(there, ask)
			: await this.store
					.open({ anchor: { subject: "review" }, ...ask })
					.catch((error: unknown) => {
						// Opened meanwhile: the question joins it.
						if (!(error instanceof ReviewConversationError)) throw error;
						const { thread } = error;
						if (thread === undefined) throw error;
						return this.store.message(thread, ask);
					});
		const message = await this.#sent(t, opts.triage);
		if (message === undefined) throw new Error("The question wasn't stored");
		return { thread: t.id, message };
	}

	/**
	 * A question is stored: records the triage it asks for, then tells the
	 * agent, in that order, so an answer never comes before its request.
	 * The question's id.
	 */
	async #sent(
		t: Parameters<typeof lastAsk>[0] & { id: string; anchor: AgentAnchor },
		triage: (TriageAsk & { by?: "human" | "auto" }) | undefined,
	): Promise<string | undefined> {
		const message = lastAsk(t);
		if (triage && message && t.anchor.subject === "review") {
			const { head, by = "human" } = triage;
			await this.session?.triage
				?.request({ head, thread: t.id, message, by })
				.catch((error: unknown) => {
					// The review moved on, or can't write: a question like any other.
					if (error instanceof TriageHeadError) return;
					if (error instanceof TriagePinnedError) return;
					console.warn(
						`crb: a triage request wasn't recorded: ${oneError(error)}`,
					);
				});
		}
		await this.#asked(message);
		return message;
	}

	/**
	 * A question in a thread; refused (AgentConflictError) while its GitHub
	 * thread is resolved, and failing (the read's error, 502) while GitHub
	 * can't be read. A resend of a message already stored returns the
	 * thread before either check.
	 */
	async message(
		thread: string,
		req: AgentMessageRequest,
	): Promise<AgentThread> {
		if (await this.store.messagedWith(thread, req.clientId)) {
			return this.#view(await this.#joinedOne(await this.store.find(thread)));
		}
		const view = req.view ? await this.#resolveView(req.view) : undefined;
		const current = await this.store.find(thread);
		if (current.anchor.subject === "thread") {
			// Fails closed: an unread GitHub never lets a question through.
			const live = liveGithubThreads(await this.github.threads());
			const rt = githubThreadsOf(current)
				.map((id) => live.get(id))
				.find((x) => x !== undefined);
			if (rt?.resolved) {
				throw new AgentConflictError(
					"The GitHub thread is resolved: unresolve it to ask again",
				);
			}
		}
		await this.#startAsked(req.chaptersAsk);
		const t = await this.store.message(thread, {
			by: "human",
			text: req.text,
			clientId: req.clientId,
			...(view ? { view } : {}),
		});
		await this.#sent(t, req.triageAsk);
		return this.#view(await this.#joinedOne(t));
	}

	/**
	 * A chapters ask sent (CAR-539, design call 10): starts the page's
	 * snapshot's patch set when it is none yet, before the question is
	 * stored and so before the agent can be handed it, so the agent's
	 * chapters write lands on the head the reviewer is on. A start moves
	 * `layoutRev`, as a chapters write that started one does, so open
	 * pages read the patch sets again. A refused start sends the
	 * question all the same. A store write that fails after it (the open's
	 * 409 when the review conversation exists, a lost ref race) leaves the
	 * patch set started: harmless to coverage (a start carries marks as a
	 * first mark does), and `layoutRev` has already moved, so open pages
	 * learn of it. Kept first so the agent is never handed the question
	 * before the patch set it is about.
	 */
	async #startAsked(ask: ChaptersAsk | undefined): Promise<void> {
		if (!ask || !this.session?.startPatchset) return;
		if (await this.session.startPatchset(ask.revision)) this.#layoutRev++;
	}

	/** A patch set was started for a question asked here: open pages read them again (`layoutRev`). */
	patchsetStarted(): void {
		this.#layoutRev++;
	}

	/**
	 * Resolves a span thread or an orphan; a live thread conversation has
	 * no resolved state of its own (AgentConflictError: resolve the GitHub
	 * thread, a human action on its card), and the review conversation is
	 * never resolved (AgentConflictError).
	 */
	async setResolved(thread: string, resolved: boolean): Promise<AgentThread> {
		const current = await this.store.find(thread);
		if (current.anchor.subject === "review") {
			throw new AgentConflictError("The review conversation is never resolved");
		}
		if (current.anchor.subject === "thread") {
			// Unknown GitHub threads fail the write (502), never resolve it here.
			const live = liveGithubThreads(await this.github.threads());
			if (githubThreadsOf(current).some((id) => live.has(id))) {
				throw new AgentConflictError(
					"A thread conversation resolves with its GitHub thread",
				);
			}
		}
		const t = await this.store.setResolved(thread, resolved);
		return this.#view(await this.#joinedOne(t));
	}

	/**
	 * The reviewer posted GitHub thread `github` on `span` from span
	 * conversation `thread` (POST threads' `agentThread`): the
	 * conversation becomes that thread's (store.link). A comment on
	 * another span than the conversation's (file, commit, sides, lines)
	 * is refused (AgentRequestError); a resend links nothing new.
	 */
	async link(
		thread: string,
		github: string,
		span: PostedSpan,
	): Promise<AgentThread> {
		const current = await this.store.find(thread);
		// On a GitHub thread already (a resend, or another): store.link decides.
		if (
			current.anchor.subject !== "thread" &&
			!sameSpan(current.anchor, span)
		) {
			throw new AgentRequestError(
				"The comment is on another span than the conversation",
			);
		}
		const t = await this.store.link(current.id, github);
		return this.#view(await this.#joinedOne(t));
	}

	/** The reviewer has seen the thread up to a message (no write when already seen). */
	async seen(thread: string, upTo: string): Promise<AgentThread> {
		const t = await this.store.seen(thread, upTo);
		return this.#view(await this.#joinedOne(t));
	}

	/**
	 * The reviewer posted a ```comment block of an agent message (after
	 * GitHub took it): recorded once per block.
	 */
	async posted(thread: string, req: AgentPostedRequest): Promise<AgentThread> {
		const t = await this.store.posted(thread, req);
		return this.#view(await this.#joinedOne(t));
	}

	/**
	 * Whether block `block` of agent message `message` (conversation
	 * `thread`) has its posted record in the agent ref: a press of it may
	 * then be a second one (another device's, a page older than the
	 * record), so the new-thread post looks on GitHub first (CAR-550).
	 * Kept in git: it outlives a restart and a session's close.
	 */
	async postedBlock(
		thread: string,
		message: string,
		block: number,
	): Promise<boolean> {
		const t = (await this.store.read()).find((x) => x.id === thread);
		const m = t?.messages.find((x) => x.id === message);
		return m?.posted?.some((p) => p.block === block) ?? false;
	}

	cancel(): Promise<void> {
		return this.runner.cancel();
	}

	/**
	 * Ends the wait of the question `message` with why nobody answered it, as
	 * a crash does for one the agent held; nothing where it has its answer.
	 */
	async failQuestion(message: string, error: string): Promise<void> {
		const thread = (await this.store.read()).find((t) =>
			t.messages.some((m) => m.id === message),
		);
		if (!thread?.waiting) return;
		const { agent } = await this.runner.status();
		await this.store.message(thread.id, {
			by: "ai",
			text: "",
			agent: { ...(agent ?? { name: "agent", version: "" }), via: "acp" },
			stop: "error",
			activity: [],
			replyTo: message,
			error,
		});
	}

	/** Spawns the agent if one is configured and answers the backlog (never awaited). */
	start(): void {
		this.runner.poke();
	}

	/** The reviewer's Spawn (Start): this review's spawn flag set, the ACP buddy on (a joined session leaves first). */
	async startAcp(): Promise<void> {
		await this.#restored;
		// A spawned agent already in place stays.
		if (!this.join.isSpawned()) this.join.leave("disconnected");
		await this.join.setSpawned(true);
		this.runner.asked();
	}

	/**
	 * The setup modal's Spawn with `agent` (CAR-599): the agent starts
	 * once, as the real one, before anything is saved. Up: `save` stores
	 * the config (and the setup's fold), the flag is set, and it answers
	 * as it would have after a Check and a Start. Failed: the error and
	 * stderr a Check shows, and nothing saved, no flag, nothing running.
	 * With the flag already set or a session joined (or the review's agent
	 * held by another server), as before: `check` once, then saved and
	 * started (a joined session leaves only on success).
	 */
	async spawnWith(
		agent: AgentConfig,
		save: () => Promise<AgentConfig>,
		check: () => Promise<AgentCheck>,
	): Promise<AgentCheck> {
		await this.#restored;
		// Another Spawn being tried (another tab): this one waits for nothing
		// and runs nothing, so what is saved is what that one ran.
		if (this.runner.trying()) {
			return { ok: false, error: SPAWN_BUSY.error, stderr: "" };
		}
		if (!this.join.spawned() && !this.join.isJoined()) {
			const outcome = await this.runner.trial(agent, async () => {
				const saved = await save();
				try {
					await this.join.setSpawned(true);
				} catch (error) {
					// Said as it is: config.json has it, the review doesn't.
					throw new Error(
						`The agent started and its config was saved, but this review's spawn flag couldn't be set: ${(error as Error).message}`,
					);
				}
				return saved;
			});
			if (outcome.kind === "started") return { ok: true, agent: outcome.agent };
			if (outcome.kind === "failed") {
				return { ok: false, error: outcome.error, stderr: outcome.stderr };
			}
		}
		const checked = await check();
		if (!checked.ok) return checked;
		await save();
		await this.startAcp();
		return checked;
	}

	/**
	 * The reviewer's Detach: a joined session is disconnected; else the
	 * spawn flag is cleared (review-wide: another server holding the agent
	 * stops it on its next status) and the ACP buddy here is detached (its
	 * turn cancelled, its process stopped, its checkout and claim gone).
	 */
	async detach(): Promise<void> {
		await this.#restored;
		if (this.join.isJoined() && !this.join.isSpawned()) {
			// The spawn flag is left as it is: set while joined (Spawn pressed
			// on another server), the ACP buddy starts once the session leaves.
			this.join.leave("disconnected");
			return;
		}
		// A spawned agent has no life outside the review: Detach ends it
		// (its token revoked first, then its process).
		this.join.spawnedGone("disconnected");
		await this.join.setSpawned(false);
		await this.runner.detach();
	}

	async close(): Promise<void> {
		this.#closed = true;
		if (this.#pageTimer) clearTimeout(this.#pageTimer);
		await this.#restored;
		this.join.close();
		await this.runner.close();
	}

	/** Who answers here besides ACP: a joined session, or one asking to join. */
	buddy(): "joined" | "pending" | null {
		const v = this.join.view();
		return v.joined ? "joined" : v.joinRequest ? "pending" : null;
	}

	/**
	 * Whether `secret` is the joined session's token (after a restart's
	 * restore), or a replaced spawned agent's in its grace (reply only).
	 * It counts as the session's tool call (it moves the turn's or the busy
	 * timer): the token tools' check only, never a plain check.
	 */
	async sessionAllowed(secret: string): Promise<boolean> {
		await this.#restored;
		if (this.join.check(secret)) {
			// A tool call by the live session: its timer hears of it (the
			// runner's for the spawned agent, the join's for an invited
			// one). A replaced agent's grace token moves nothing.
			if (this.join.isSpawned()) this.runner.touched();
			else this.join.toolCalled();
			return true;
		}
		return this.join.graceAllows(secret);
	}

	/**
	 * The hand-out whose turn made a chapters or a triage call, and which.
	 * The mark lasts while that hand-out is held. It is in memory only: a
	 * restart forgets it, and an invited session holds nothing after a
	 * restart until `next` hands its question back, so its calls mark
	 * nothing until then.
	 */
	#mark: ({ thread: string; asked: string | undefined } & TurnMarks) | null =
		null;

	/**
	 * A chapters call by the session that holds a question: marks its turn
	 * (the status says `splitting`, or `triaging` for a triage call until its
	 * analysis is stored; the
	 * spawned agent's limit counts from its last crb call). Only for the
	 * live joined token, checked here in the same tick: a replaced agent's
	 * grace token, a wrong one, or a session holding nothing marks nothing.
	 */
	noteChaptersCall(secret: string): void {
		this.#noteCall(secret, { splitting: true });
	}

	#noteCall(secret: string, mark: TurnMarks): void {
		if (!this.join.check(secret)) return;
		const handed = this.join.handedOut();
		if (!handed) return;
		if (this.join.isSpawned()) this.runner.longTurn();
		this.#mark = { ...(this.#marked() ?? handed), ...mark };
	}

	/**
	 * The mark while its hand-out is still the one held; null with none, or
	 * once it outlived it (answered, handed back or failed). The one rule
	 * `splitting()` and the status share.
	 */
	#marked() {
		const mark = this.#mark;
		const handed = this.join.handedOut();
		return handed?.thread === mark?.thread && handed?.asked === mark?.asked
			? mark
			: null;
	}

	/**
	 * `splitting` as the status says it now, read without the rest of the
	 * status (which reads the config and the threads ref, and can start
	 * the agent), and clearing nothing: for the review's answer (CAR-537).
	 * The status answers the hand-out while a spawned agent holds it, or
	 * an invited session that isn't away.
	 */
	splitting(): boolean {
		if (!this.#marked()?.splitting) return false;
		return this.join.isSpawned() || this.join.view().presence !== "away";
	}

	/** The status with the turn's marks while the marked hand-out is still the one answered. */
	#withMarks(s: AgentStatus): AgentStatus {
		// A stale mark goes with its hand-out.
		this.#mark = this.#marked();
		if (!this.#mark) return s;
		const { thread, asked: _, ...marks } = this.#mark;
		return s.answering?.thread === thread ? { ...s, ...marks } : s;
	}

	/** The watcher's lease for `secret`; null for a token not joined here. */
	async sessionWatch(secret: string): Promise<WatchLease | null> {
		await this.#restored;
		return this.join.watcher(secret);
	}

	/**
	 * The joined session's identity, as its replies store it (sessionReply):
	 * the agent a glossary write names. A live token only.
	 */
	async sessionAgent(secret: string): Promise<AgentIdentity> {
		await this.#token(secret);
		const joined = this.join.view().joined;
		if (!joined) throw new SessionTokenError();
		return this.join.isSpawned()
			? { name: joined.name, version: joined.harness ?? "", via: "acp" }
			: {
					name: joined.name,
					version: joined.harness ?? "",
					via: "mcp",
					machine: joined.machine,
				};
	}

	async #token(secret: string): Promise<void> {
		await this.#restored;
		if (!this.join.check(secret)) throw new SessionTokenError();
	}

	#facts(): SessionFacts {
		if (!this.session)
			throw new Error("This review has no facts for a joined session");
		return this.session;
	}

	/** Waiting questions a joined session can take (not the one the ACP buddy still answers). */
	async sessionWaiting(): Promise<number> {
		const skipped = this.#skipped();
		// Joined with GitHub: an orphan is a span thread (its resolve counts).
		return (await this.#joined(await this.store.read())).filter(
			(t) => isAgentQuestion(t) && !skipped.has(t.id),
		).length;
	}

	/** The review's facts for a joined session, sanitised; `withPr` adds the PR's title, body and files. */
	async sessionReview(
		secret: string,
		withPr: boolean,
		withThreads = false,
		opts: {
			/**
			 * The PR's attention set (HomeService.attentionOf, which reads
			 * GitHub when Home hasn't): `attention` or `attentionError` is
			 * added; none given, attentionError says so.
			 */
			attention?:
				| ((
						owner: string,
						repo: string,
						number: number,
				  ) => Promise<PrAttention>)
				| undefined;
		} = {},
	): Promise<SessionReviewFacts> {
		await this.#token(secret);
		const { facts } = this.#facts();
		const r = facts.review();
		const s = sanitizeThirdParty;
		const out: SessionReviewFacts = {
			...r,
			base: { ...r.base, ref: s(r.base.ref) },
			head: { ...r.head, ref: s(r.head.ref) },
		};
		if (!withPr) return out;
		const pr = await facts.prFacts().catch(() => null);
		const withFacts = pr
			? { ...out, title: s(pr.title), body: s(pr.body), files: pr.files.map(s) }
			: out;
		// One read of the patch sets per call: the placing reuses it.
		const { current, ...sets } = await this.#sessionPatchsets();
		const withSets = { ...withFacts, ...sets };
		// The set, the threads and the stack are separate GitHub reads: run together.
		const [attention, threads, stack] = await Promise.all([
			"attention" in opts ? sessionAttention(r, opts.attention) : {},
			withThreads ? this.#sessionThreads(current) : {},
			withThreads ? this.#sessionStack() : {},
		]);
		return { ...withSets, ...attention, ...stack, ...threads };
	}

	/** The PR's stack for `review`: its titles and branches are GitHub's text, sanitised. */
	async #sessionStack(): Promise<
		Pick<SessionReviewFacts, "stack" | "stackError">
	> {
		const read = this.session?.stack;
		if (!read) return {};
		const s = sanitizeThirdParty;
		const row = (p: StackPr): StackPr => ({
			...p,
			title: s(p.title),
			head: { ...p.head, branch: s(p.head.branch) },
			base: s(p.base),
		});
		try {
			const stack = await read();
			return {
				stack: {
					...stack,
					trunk: s(stack.trunk),
					below: stack.below.map(row),
					above: stack.above.map(row),
					...(stack.stopped ? { stopped: s(stack.stopped) } : {}),
				},
			};
		} catch (error) {
			// Unknown is never "no stack".
			return { stackError: s(oneError(error)) };
		}
	}

	/**
	 * Refuses texts (a reply, a definition, a chapter's intro, a triage) with a
	 * `crb:code` link crb knows can't open, naming each and why: the agent
	 * fixes them before the reviewer sees any. What can't be checked now
	 * goes through (codeLinks.ts).
	 */
	async checkCodeLinks(texts: readonly (string | undefined)[]): Promise<void> {
		const bad = await this.session?.badCodeLinks?.(
			texts.filter((t) => t !== undefined),
		);
		if (!bad?.length) return;
		const s = sanitizeThirdParty;
		const listed = bad
			.slice(0, 20)
			.map((b) => `${s(b.link).slice(0, 300)}: ${s(b.why)}`)
			.join("; ");
		throw new BadReplyError(
			`Nothing was stored: ${bad.length === 1 ? "a code link doesn't" : `${bad.length} code links don't`} open (${listed}). Make each link with ref, then send the text again.`,
		);
	}

	/** The other PR `pr`/`repo` name, read now; undefined for this one's. */
	async #otherPr(args: {
		repo?: string;
		pr?: number;
	}): Promise<OtherPr | undefined> {
		if (args.repo === undefined && args.pr === undefined) return undefined;
		const review = this.#facts().facts.review();
		const [owner = "", repo = "", more] = (args.repo ?? review.repo).split("/");
		if (more !== undefined || !validOwnerRepo(owner, repo)) {
			throw new BadReadError('repo must be a GitHub repository, "owner/name"');
		}
		const sameRepo =
			`${owner}/${repo}`.toLowerCase() === review.repo.toLowerCase();
		if (args.pr === undefined) {
			if (sameRepo) return undefined;
			throw new BadReadError("repo needs pr: the pull request to read there");
		}
		if (sameRepo && args.pr === review.pr) return undefined;
		const name = `${owner}/${repo}#${args.pr}`;
		const read = this.#facts().otherPr;
		if (!read) {
			throw new CoverageError(
				"Other pull requests can't be read for this review",
			);
		}
		try {
			return await read({ owner, repo, number: args.pr });
		} catch (error) {
			if (error instanceof StillReadingError) throw error;
			const why = sanitizeThirdParty(oneError(error));
			if (error instanceof GhError && /not found$/.test(error.message)) {
				throw new NotFoundError(
					`${why}: there is no such pull request, or the reviewer can't read it`,
				);
			}
			throw new CoverageError(`${name} can't be read now (${why})`);
		}
	}

	/**
	 * `ref` (CAR-267): the finished link to code the agent read, once crb
	 * finds the lines it means there: in this PR, the comparison of the
	 * question held (its since view too, as `diff` serves it); in another,
	 * its current head. It writes nothing.
	 */
	async sessionRef(
		secret: string,
		args: RefRequest,
	): Promise<{ link: string; notice?: string }> {
		await this.#token(secret);
		const session = this.#facts();
		const side = args.side ?? "RIGHT";
		const start = args.startLine ?? args.line;
		if (start > args.line) {
			throw new BadReadError("startLine is after line");
		}
		if (!isReadablePath(args.path)) {
			throw new BadReadError(
				"path must be a file of the pull request, as diff lists it",
			);
		}
		const other = await this.#otherPr(args);
		const review = session.facts.review();
		const [hereOwner = "", hereRepo = ""] = review.repo.split("/");
		const here = { owner: hereOwner, repo: hereRepo, number: review.pr };
		const pr = other ?? here;
		const name = `${pr.owner}/${pr.repo}#${pr.number}`;
		const { c, notice } = other
			? { c: other.diff, notice: undefined }
			: await this.#askedDiff();
		const s = sanitizeThirdParty;
		const named = (path: string | undefined) =>
			path !== undefined && (path === args.path || s(path) === args.path);
		const file =
			(side === "LEFT" ? c.files.find((f) => named(f.basePath)) : undefined) ??
			c.files.find((f) => named(f.path)) ??
			// The since view's old name, as its diff gives it to the agent.
			(side === "LEFT" ? c.files.find((f) => named(f.oldPath)) : undefined);
		if (!file) {
			throw new BadReadError(
				`${name} doesn't change ${args.path}: ref links only to files the pull request changes (diff lists them)`,
			);
		}
		const base = c.mergeBase ?? c.base;
		const commit = side === "LEFT" ? base : c.head;
		const path = side === "LEFT" ? (file.basePath ?? file.path) : file.path;
		const read = other
			? await session.linesIn?.(other.clone, commit, path)
			: await session.fileLines?.(commit, path);
		if (read === undefined) {
			throw new CoverageError("Files can't be read for this review");
		}
		const where = `${args.path} ${side === "LEFT" ? "on the old side" : "on the new side"} (${commit})`;
		if (read === "missing") {
			throw new NotFoundError(`There is no ${where}`);
		}
		if (read === "binary" || "tooLarge" in read) {
			throw new NotFoundError(`${where} has no text to link to`);
		}
		if (args.line > read.lines.length) {
			throw new BadReadError(
				`${where} has only ${read.lines.length} lines: line ${args.line} doesn't exist`,
			);
		}
		const lines = read.lines.slice(start - 1, args.line);
		const expect = args.expect.flatMap((l) => l.split("\n"));
		if (
			expect.length !== lines.length ||
			expect.some((l, i) => l.trim() !== lines[i]?.trim())
		) {
			const shown = lines
				.slice(0, MAX_REF_LINES)
				.map((l) => (l.length > 500 ? `${l.slice(0, 500)}…` : l));
			throw new BadReadError(
				`Those aren't the lines you expect: lines ${start}-${args.line} of ${where} are ${JSON.stringify(shown)}${lines.length > shown.length ? ` and ${lines.length - shown.length} more` : ""}. Find the lines you mean (file reads them), then call ref again.`,
			);
		}
		const address: CodeAddress = {
			owner: pr.owner,
			repo: pr.repo,
			number: pr.number,
			commit: c.head,
			path,
			start,
			end: args.line,
			side,
			...(side === "LEFT" ? { base } : {}),
			// The since view, unless it leaves the file out (unchanged since):
			// the full diff shows its lines then.
			...(c.from !== null && file.shown !== false ? { from: c.base } : {}),
		};
		const href = codeAddress(address);
		if (!href) {
			throw new BadReadError(`${args.path} can't be named in a link`);
		}
		const label = `${other ? `${prName(address, here)} ` : ""}${s(path.split("/").at(-1) ?? path)}:${lineRange(address)}`;
		return {
			link: `[${label.replace(/[\\`*_[\]<>~|&]/g, "\\$&")}](${href})`,
			...(notice ? { notice: s(notice) } : {}),
		};
	}

	/**
	 * The reviewer's patch sets for `review`: each in order, the last one
	 * reviewed, and what "since your last pass" compares from (the page's
	 * default since view of the review's head). Read-only.
	 */
	async #sessionPatchsets(): Promise<
		Pick<
			SessionReviewFacts,
			| "patchsets"
			| "lastReviewed"
			| "sinceLast"
			| "headPatchset"
			| "prHead"
			| "patchsetsError"
		> & { current?: number | null }
	> {
		const read = this.session?.reviewPatchsets;
		if (!read) return {};
		let got: ReviewPatchsets;
		try {
			got = await read();
		} catch (error) {
			return { patchsetsError: sanitizeThirdParty(oneError(error)) };
		}
		const patchsets = [...got.patchsets]
			.sort((a, b) => a.number - b.number)
			.map((p) => ({
				number: p.number,
				head: p.head,
				mergeBase: p.mergeBase,
				startedAt: new Date(p.startedAt).toISOString(),
			}));
		return {
			patchsets,
			lastReviewed: patchsets.at(-1)?.number ?? null,
			sinceLast: sinceOf(patchsets, got.current),
			headPatchset: got.current,
			prHead: got.prHead,
			current: got.current,
		};
	}

	/** The PR's live GitHub threads for `review`, sanitised and capped. */
	async #sessionThreads(
		current?: number | null,
	): Promise<
		Pick<
			SessionReviewFacts,
			| "threads"
			| "threadsTruncated"
			| "threadsError"
			| "threadsReadAt"
			| "placementsError"
		>
	> {
		let listed: ReviewThread[];
		let at: string | undefined;
		let readId: string | undefined;
		try {
			// At most AGENT_GITHUB_MAX_AGE_MS old: "resolved" is GitHub's now.
			const read = this.github.threadsAt
				? await this.github.threadsAt(AGENT_GITHUB_MAX_AGE_MS)
				: { threads: await this.github.threads(AGENT_GITHUB_MAX_AGE_MS) };
			listed = [...liveGithubThreads(read.threads).values()];
			at = "at" in read ? read.at : undefined;
			readId = "readId" in read ? read.readId : undefined;
		} catch (error) {
			return { threadsError: oneError(error) };
		}
		const kept = listed.slice(0, MAX_SESSION_THREADS);
		const s = sanitizeThirdParty;
		// Where the page shows each on the review's head, by the same read.
		let placed: Map<string, ThreadPlacement> | null = null;
		let placementsError: string | undefined;
		let resolvedFailed: string | undefined;
		if (readId && this.github.placedAtHead) {
			try {
				const got = await this.github.placedAtHead(readId, current);
				placed = got.placed;
				resolvedFailed = got.resolvedFailed;
			} catch (error) {
				placementsError = sanitizeThirdParty(oneError(error));
			}
		} else placementsError = "crb can't place threads for this review";
		// Every thread gets its place or why none: never silently absent.
		const placeOf = (t: ReviewThread): AtHead => {
			const p = placed?.get(t.id);
			if (p) return atHead(p, s);
			const why =
				placementsError ??
				(t.resolved && resolvedFailed
					? `resolved threads couldn't be placed (${sanitizeThirdParty(resolvedFailed)})`
					: "crb didn't place this thread");
			return { kind: "unknown", why };
		};
		const all = await (
			this.github.comments?.(
				kept.map((t) => t.id),
				AGENT_GITHUB_MAX_AGE_MS,
			) ?? Promise.resolve(null)
		).catch(() => null);
		const cap = (body: string) => {
			const clean = s(body);
			return clean.length > MAX_SESSION_COMMENT
				? `${clean.slice(0, MAX_SESSION_COMMENT - 1)}…`
				: clean;
		};
		const threads = kept.map((t): SessionGithubThread => {
			const comments = all?.get(t.id);
			return {
				id: s(t.id),
				path: s(t.path),
				line: t.anchor?.line ?? t.line,
				side: t.anchor?.side ?? null,
				resolved: t.resolved,
				outdated: t.outdated,
				comments: (comments ?? [{ author: t.author, body: t.body }]).map(
					(c) => ({ author: s(c.author), body: cap(c.body) }),
				),
				...(comments ? {} : { commentsPartial: true }),
				atHead: placeOf(t),
			};
		});
		return {
			threads,
			...(placementsError ? { placementsError } : {}),
			...(at ? { threadsReadAt: at } : {}),
			...(listed.length > kept.length ? { threadsTruncated: true } : {}),
		};
	}

	/**
	 * The question for a joined session: the thread handed to it and not
	 * yet answered (again, with what was added since), else the oldest
	 * waiting one (not the ACP buddy's last turn), handed to it; null when
	 * none waits.
	 */
	async sessionNext(secret: string): Promise<SessionQuestion | null> {
		await this.#token(secret);
		// It says it's ready: no skills list by now reads as none.
		this.join.nexted();
		const { facts, viewer } = this.#facts();
		const threads = await this.#joined(await this.store.read());
		const handed = this.join.handedOut();
		const skipped = this.#skipped();
		const thread =
			(handed &&
				threads.find((t) => t.id === handed.thread && isOpenToAgent(t))) ||
			threads.find((t) => isAgentQuestion(t) && !skipped.has(t.id));
		if (!thread) {
			// A question delivered before is gone: the session stays busy to
			// the end of its window, but the delivery no longer counts for its
			// tool calls. Only if the session is still the joined one: a
			// replaced session's read must not touch the new one's delivery.
			if (this.join.check(secret)) this.join.nextFoundNone();
			return null;
		}
		// The read took a while: the session may have left meanwhile.
		if (!this.join.check(secret)) throw new SessionTokenError();
		const joined = this.join.view().joined;
		if (!joined) throw new SessionTokenError();
		const asked = thread.messages.findLast((m) => m.by === "human")?.id;
		// The thread the session still holds keeps its mark (the same
		// question, or a newer `asked` the reviewer added); a hand-out that
		// starts after the last one ended, or for another session, starts
		// unmarked.
		const held = this.join.handedOut();
		if (held?.thread !== thread.id) this.#mark = null;
		else if (this.#mark?.thread === thread.id) {
			this.#mark = { ...this.#mark, asked };
		}
		this.join.handOut(thread.id, asked);
		// The spawned agent's hand-out: its activity and time limit start.
		const spawned = this.join.isSpawned();
		const rejected = spawned ? this.runner.takeNotice(thread.id) : undefined;
		if (spawned) this.runner.handed(thread.id, asked);
		const role = viewer ? await facts.authorOf(viewer) : undefined;
		const requestText = (o: AgentOrigin) =>
			threads
				.find((t) => t.id === o.thread)
				?.messages.find((m) => m.id === o.message)?.text;
		const messages = thread.messages.map(
			(m): PromptMessage =>
				m.by === "ai"
					? {
							author: { role: "agent" },
							at: m.at,
							text: m.text,
							...(m.origin && requestText(m.origin) !== undefined
								? { re: requestText(m.origin) as string }
								: {}),
							...(m.posted?.length
								? {
										posted: m.posted.map((p) => ({
											block: p.block,
											text: p.text,
										})),
									}
								: {}),
						}
					: {
							author:
								viewer && role ? { login: viewer, role } : { role: "reviewer" },
							at: m.at,
							text: m.text,
						},
		);
		// The review conversation: generic instructions and its own messages,
		// no review data (no PR facts, head, file or hunk); the head this
		// session saw stays as it was.
		if (thread.anchor.subject === "review") {
			return {
				preamble: REVIEW_PREAMBLE,
				thread: thread.id,
				replyTo: asked,
				envelope: sessionReviewTurn(thread, messages, rejected),
				anchoredFile: null,
				hunk: null,
			};
		}
		const head = facts.review().head.commit;
		const seen = this.#seen?.since === joined.since ? this.#seen : null;
		const moved =
			joinNotices([
				rejected,
				seen && seen.head !== head
					? `The PR's head moved from ${seen.head} to ${head} since your last question.`
					: undefined,
			]) ?? undefined;
		let pr: PromptCodeEnvelope["pr"];
		if (!seen) {
			pr = await facts.prFacts().then(
				(p) => ({ title: p.title, body: p.body, files: p.files }),
				() => undefined,
			);
		}
		const turn =
			thread.anchor.subject === "thread"
				? await sessionThreadTurn(facts, thread, messages, moved, pr)
				: await sessionSpanTurn(facts, thread, messages, moved, pr);
		const envelope = await withMissingCommits(facts, turn.envelope);
		const anchor = envelope.thread.anchor;
		// The head this question showed.
		this.#seen = {
			since: joined.since,
			head: envelope.review.head.commit,
			mergeBase: envelope.review.mergeBase,
		};
		// Where its ```comment blocks post, as of this read (CAR-237): a
		// conversation that joined a thread since its last question replies.
		const posts = commentPostsOf(thread);
		const where = posts ? ` ${COMMENT_POSTS[posts]}` : "";
		return {
			preamble:
				envelope.kind === "github_thread_conversation"
					? `${JOINED_PREAMBLE} ${JOINED_THREAD_PREAMBLE} Here \`hunk\` is the code the thread was opened on.${where}`
					: `${JOINED_PREAMBLE}${where}`,
			thread: thread.id,
			replyTo: asked,
			envelope,
			anchoredFile:
				turn.anchored && anchor.subject !== "review"
					? {
							path: anchor.path,
							commit: anchor.commit,
							text: turn.anchored.text,
						}
					: null,
			hunk: turn.hunk,
		};
	}

	/**
	 * A joined session's answer to the thread `next` handed it, answering
	 * human message `replyTo` (a newer one still waits: the fold).
	 */
	async sessionReply(
		secret: string,
		r: { thread: string; replyTo: string; text: string },
	): Promise<AgentThread> {
		await this.#restored;
		// A spawned agent replaced by an approved join may still land the
		// answer it was on (JOIN.acpStopMs): that thread only.
		const live = this.join.check(secret);
		if (!live && !this.join.graceAllows(secret)) throw new SessionTokenError();
		if (!live && !this.join.graceAllows(secret, r.thread)) {
			throw new NotHandedError(r.thread);
		}
		const handed = this.join.handedOut();
		if (live && handed?.thread !== r.thread) throw new NotHandedError(r.thread);
		const found = (await this.store.read()).find((t) => t.id === r.thread);
		if (!found) throw new UnknownAgentThreadError(r.thread);
		// As next gave it: an orphan is a span thread (no suggestion).
		const thread = await this.#joinedOne(found);
		// A GitHub thread conversation's answer may end with the suggestion
		// marker: data on the message, as the ACP buddy's (only a human
		// resolves).
		const { text, suggests } =
			thread.anchor.subject === "thread"
				? takeSuggestion(r.text)
				: { text: r.text, suggests: false };
		if (!text.trim()) throw new BadReplyError("The reply's text is empty");
		if (!thread.messages.some((m) => m.by === "human" && m.id === r.replyTo)) {
			throw new BadReplyError(
				`replyTo ${r.replyTo} isn't a reviewer's message in thread ${r.thread}: pass the replyTo next gave`,
			);
		}
		await this.checkCodeLinks([text]);
		// Checked again after the reads: a leave meanwhile stores nothing.
		let agent: AgentMessage["agent"];
		let spawned: boolean;
		if (live) {
			const joined = this.join.view().joined;
			if (!joined || !this.join.check(secret)) throw new SessionTokenError();
			if (this.join.handedOut()?.thread !== r.thread) {
				throw new NotHandedError(r.thread);
			}
			spawned = this.join.isSpawned();
			agent = spawned
				? { name: joined.name, version: joined.harness ?? "", via: "acp" }
				: {
						name: joined.name,
						version: joined.harness ?? "",
						via: "mcp",
						machine: joined.machine,
					};
		} else {
			const grace = this.join.replaceGrace();
			if (!grace || !this.join.graceAllows(secret, r.thread)) {
				throw new NotHandedError(r.thread);
			}
			spawned = true;
			agent = {
				name: grace.who.name,
				version: grace.who.harness ?? "",
				via: "acp",
			};
		}
		const stored = await this.store.message(r.thread, {
			by: "ai",
			text,
			agent,
			stop: "end_turn",
			// The spawned agent's tool calls while it held the question.
			activity: spawned ? this.runner.activity(r.thread) : [],
			replyTo: r.replyTo,
			...(suggests ? { suggests: "resolve" as const } : {}),
		});
		if (live) this.join.replied(r.thread);
		else this.join.endGrace();
		if (spawned) this.runner.replied(r.thread);
		return this.#view(await this.#joinedOne(stored));
	}

	/**
	 * The agent's `open`, while it answers the question `next` handed it:
	 * a conversation on code (at the head that question showed, its merge
	 * base for LEFT) or on a GitHub thread (continued, when it already has
	 * one), whose message records that question as its origin. It writes
	 * only that agent-thread event: no answer, no wake-up, nothing on
	 * GitHub. A `key` seen before for the same request returns what it wrote.
	 */
	async sessionOpen(
		secret: string,
		r: OpenTarget & { text: string; key?: string },
	): Promise<OpenResult> {
		await this.#token(secret);
		const handed = this.join.handedOut();
		if (!handed?.asked) throw new NotHoldingError();
		if (this.join.isSpawned() && this.runner.pastLimit(handed.thread)) {
			throw new NotHoldingError(
				"The question you hold is past its time limit: open nothing more for it",
			);
		}
		const origin: AgentOrigin = {
			thread: handed.thread,
			message: handed.asked,
		};
		// One open at a time: the 25 cap and a thread's conversation are
		// read and written in one step, so parallel calls can't pass either.
		const run = this.#opens.then(() => this.#open(secret, r, origin));
		this.#opens = run.catch(() => {});
		return run;
	}

	/** Serialises the agent's `open` calls (sessionOpen). */
	#opens: Promise<unknown> = Promise.resolve();

	async #open(
		secret: string,
		r: OpenTarget & { text: string; key?: string },
		origin: AgentOrigin,
	): Promise<OpenResult> {
		if (r.key !== undefined) {
			const known = await this.store.keyed(origin, r.key);
			if (known) {
				return {
					thread: known.thread,
					created: known.opened,
					cite: citeOf(known.thread),
				};
			}
		}
		// On a GitHub thread a final marker line suggests resolving it, as
		// reply's does (CAR-265); code has nothing to resolve: refused, so
		// the agent learns it and the marker never shows as text.
		const { text, suggests } = takeSuggestion(r.text);
		if (suggests && r.thread === undefined) {
			throw new BadReplyError(
				`${SUGGEST_RESOLVE} suggests resolving a GitHub thread: code has none, so drop that line`,
			);
		}
		if (!text.trim()) throw new BadReplyError("The text is empty");
		await this.checkCodeLinks([text]);
		const threads = await this.store.read();
		const request = threads.find((t) => t.id === origin.thread);
		if (
			!request?.messages.some(
				(m) => m.by === "human" && m.id === origin.message,
			)
		) {
			throw new NotHoldingError();
		}
		const started = startedBy(threads).get(origin.message) ?? [];
		const atLimit = started.length >= MAX_OPENED_PER_REQUEST;
		let existing: AgentThreadFold | undefined;
		let anchor: AgentAnchor | undefined;
		if (r.thread !== undefined) {
			existing = await this.#openThreadTarget(r.thread, threads);
			if (!existing) {
				try {
					anchor = await this.#threadAnchor(r.thread, AGENT_GITHUB_MAX_AGE_MS);
				} catch (error) {
					// The reviewer asked there meanwhile: one conversation per
					// thread, so the agent's message continues theirs.
					if (error instanceof AgentConflictError && error.thread) {
						existing = await this.store.find(error.thread);
					} else if (error instanceof AgentRequestError) {
						throw new ThreadUnavailableError(
							`${error.message}: use an id from review's threads`,
						);
					} else throw error;
				}
			}
			if (existing?.id === origin.thread) throw new OwnThreadError();
		} else if (r.code) {
			// A review question showed no head: the review's, not an older question's.
			anchor = await this.#codeAnchor(
				r.code,
				request.anchor.subject === "review",
			);
		} else throw new BadAnchorError("Give code or thread, one of them");
		if (atLimit && !(existing && started.includes(existing.id))) {
			throw new TooManyOpenedError();
		}
		// Checked again after the reads: a leave or a new hand-out meanwhile stores nothing.
		const agent = this.#liveAgent(secret);
		const now = this.join.handedOut();
		if (now?.thread !== origin.thread || now.asked !== origin.message) {
			throw new NotHoldingError();
		}
		// It may have waited behind other opens (#opens) past the limit.
		if (this.join.isSpawned() && this.runner.pastLimit(origin.thread)) {
			throw new NotHoldingError(
				"The question you hold is past its time limit: open nothing more for it",
			);
		}
		const key = r.key !== undefined ? { key: r.key } : {};
		const suggestion = suggests ? { suggests: "resolve" as const } : {};
		const t = existing
			? await this.store.message(existing.id, {
					by: "ai",
					text,
					agent,
					origin,
					...key,
					...suggestion,
				})
			: await this.store.open({
					anchor: anchor as AgentAnchor,
					text,
					by: "ai",
					agent,
					origin,
					...key,
					...suggestion,
				});
		// An opening that folded into a conversation the reviewer started
		// meanwhile (one per GitHub thread) continued it.
		const created = !existing && t.messages.length === 1;
		return { thread: t.id, created, cite: citeOf(t.id) };
	}

	/** The joined (or spawned) session's identity, as its messages carry it. */
	#liveAgent(secret: string): NonNullable<AgentMessage["agent"]> {
		const joined = this.join.view().joined;
		if (!joined || !this.join.check(secret)) throw new SessionTokenError();
		return this.join.isSpawned()
			? { name: joined.name, version: joined.harness ?? "", via: "acp" }
			: {
					name: joined.name,
					version: joined.harness ?? "",
					via: "mcp",
					machine: joined.machine,
				};
	}

	/**
	 * GitHub thread `id` for `open`: listed, not deleted, open, and GitHub
	 * readable (else ThreadUnavailableError, as the reviewer's ask fails
	 * closed); its conversation when it has one.
	 */
	async #openThreadTarget(
		id: string,
		threads: readonly AgentThreadFold[],
	): Promise<AgentThreadFold | undefined> {
		let listed: ReviewThread[];
		try {
			listed = await this.github.threads(AGENT_GITHUB_MAX_AGE_MS);
		} catch (error) {
			throw new ThreadUnavailableError(
				`GitHub's threads can't be read now (${oneError(error)}): don't open on a thread; mention it in your reply`,
			);
		}
		const rt = liveGithubThreads(listed).get(id);
		if (!rt) {
			throw new ThreadUnavailableError(
				`No GitHub thread ${id} on this PR (unknown or deleted): use an id from review's threads`,
			);
		}
		if (rt.resolved) {
			throw new ThreadUnavailableError(
				`GitHub thread ${id} is resolved: the reviewer can't ask there, so neither can you`,
			);
		}
		return threads.find((t) => githubThreadsOf(t).includes(id));
	}

	/**
	 * A code anchor for `open`, pinned to the head the held question showed
	 * (its merge base for LEFT lines): the path must be one of the PR's
	 * files, the lines must exist in that version and the columns within
	 * their lines.
	 */
	async #codeAnchor(
		c: Extract<OpenTarget, { code: object }>["code"],
		reviewQuestion = false,
	) {
		const { facts } = this.#facts();
		const joined = this.join.view().joined;
		const seen =
			!reviewQuestion && joined && this.#seen?.since === joined.since
				? this.#seen
				: null;
		const review = facts.review();
		// The comparison progress reads (#comparisonView): a review
		// question's, or (CAR-576) the view a code question was asked in,
		// a head no patch set has too. The very coverage read progress
		// numbers its lines in (head and merge base), so LEFT lines match
		// it, and its files.
		let pinned: { head: string; base: string; files: string[] } | null = null;
		const { coverage } = this.#facts();
		const view = await this.#comparisonView();
		if (coverage && (reviewQuestion || view)) {
			pinned = await Promise.resolve()
				// Only the commits: never the engine's carries (CAR-451).
				.then(() => coverage(view?.target, { carries: false }))
				.then(
					(c) =>
						OID.test(c.head) && OID.test(c.base)
							? {
									head: c.head,
									base: c.base,
									files: c.view.files.map((f) => f.path),
								}
							: null,
					() => null,
				);
		}
		// The coverage unread: the view's own commits, as it recorded them
		// (its files are then the review head's: a file new only in the
		// viewed head is refused, saying so).
		const recorded =
			!reviewQuestion &&
			view &&
			OID.test(view.right) &&
			view.base !== undefined &&
			OID.test(view.base)
				? { head: view.right, base: view.base }
				: null;
		const head =
			pinned?.head ?? recorded?.head ?? seen?.head ?? review.head.commit;
		const mergeBase =
			pinned?.base ?? recorded?.base ?? seen?.mergeBase ?? review.mergeBase;
		const files = pinned
			? pinned.files
			: await facts.prFacts().then(
					(p) => p.files,
					() => null,
				);
		if (!files) {
			throw new BadAnchorError(
				"The PR's files can't be read now: mention the code in your reply",
			);
		}
		if (!files.includes(c.path)) {
			throw new BadAnchorError(
				`${c.path} isn't one of the PR's changed files: open only on those (review's files)`,
			);
		}
		if (c.line === undefined) {
			if (
				c.startLine !== undefined ||
				c.startCol !== undefined ||
				c.endCol !== undefined
			) {
				throw new BadAnchorError("startLine and columns need line");
			}
			return { subject: "file", path: c.path, commit: head } as AgentAnchor;
		}
		const side = c.side ?? "RIGHT";
		const startLine = c.startLine ?? c.line;
		const bad = (why: string): never => {
			throw new BadAnchorError(
				`${why} (${c.path} ${side === "LEFT" ? `at the merge base ${mergeBase}` : `at ${head}`})`,
			);
		};
		if (!Number.isInteger(c.line) || !Number.isInteger(startLine)) {
			bad("Lines are whole numbers");
		}
		if (startLine < 1 || startLine > c.line) {
			bad(`startLine ${startLine} must be from 1 to line ${c.line}`);
		}
		const hasCols = c.startCol !== undefined || c.endCol !== undefined;
		if (hasCols && (c.startCol === undefined || c.endCol === undefined)) {
			bad("Give startCol and endCol together");
		}
		const file = await facts
			.anchored({
				subject: "file",
				path: c.path,
				commit: side === "LEFT" ? mergeBase : head,
			})
			.catch(() => null);
		if (!file) {
			bad(
				side === "LEFT"
					? "The file isn't readable on the LEFT side (new, binary or too large)"
					: "The file isn't readable on the RIGHT side (deleted, binary or too large)",
			);
		}
		const lines = (file as { text: string }).text.split("\n");
		if (lines.at(-1) === "") lines.pop();
		if (c.line > lines.length) {
			bad(`line ${c.line} is past the file's ${lines.length} lines`);
		}
		if (hasCols) {
			const startCol = c.startCol as number;
			const endCol = c.endCol as number;
			const first = lines[startLine - 1] ?? "";
			const last = lines[c.line - 1] ?? "";
			if (
				!Number.isInteger(startCol) ||
				!Number.isInteger(endCol) ||
				startCol < 0 ||
				startCol > first.length ||
				endCol < 0 ||
				endCol > last.length ||
				(startLine === c.line && endCol <= startCol)
			) {
				bad(
					`Columns ${startCol}–${endCol} aren't within the lines (UTF-16 offsets; endCol exclusive)`,
				);
			}
		}
		return {
			subject: "line",
			path: c.path,
			commit: head,
			side,
			line: c.line,
			startSide: side,
			startLine,
			...(hasCols ? { startCol: c.startCol, endCol: c.endCol } : {}),
		} as AgentAnchor;
	}

	/**
	 * The reviewer's progress for `progress`, read-only. With `from` or
	 * `to` (CAR-451), the comparison `diff` reads for them, whatever
	 * question is held (none needed): the full view of a patch set or the
	 * PR's head, or the since view as its bar counts it. Without, the
	 * comparison the view of the question held (else of the reviewer's
	 * latest message in the review conversation) names, else the
	 * review's default, read with the page's own coverage join. A request
	 * it can't serve as made (an unknown patch set) is a BadReadError; a
	 * read that fails is a CoverageError, never an empty or all-reviewed
	 * answer.
	 */
	async sessionProgress(
		secret: string,
		args: { from?: number | "last"; to?: number | "head" } = {},
	): Promise<SessionProgress> {
		await this.#token(secret);
		const fail = (why: string) =>
			new CoverageError(
				`The reviewer's progress can't be read now (${why}): say so, don't guess it`,
			);
		if (args.from !== undefined || args.to !== undefined) {
			return this.#requestedProgress(args, fail, "request");
		}
		const { coverage, progress } = this.#facts();
		const view = await this.#comparisonView();
		// A question asked in the since view: that since view (principle 9).
		if (view && "patchset" in view.from && progress) {
			return this.#requestedProgress(
				{ view: { target: view.target, since: view.from.patchset } },
				fail,
				"message",
			);
		}
		if (!coverage) throw fail("this review has no coverage");
		let read: SessionCoverage;
		try {
			read = await coverage(view?.target);
		} catch (error) {
			throw fail(sanitizeThirdParty(oneError(error)));
		}
		if (!OID.test(read.base) || !OID.test(read.head)) {
			throw fail("no commit ids");
		}
		const { total, reviewed, crossedOff } = read.view.progress.lines;
		return {
			comparison: {
				kind: "full",
				base: read.base,
				head: read.head,
				from: null,
				patchset: read.view.patchset,
				source: view ? "message" : "default",
			},
			files: read.view.files.map(progressFile),
			lines: { total, reviewed, crossedOff },
			clusters: { ...read.view.progress.clusters },
			...(read.carries ? { carries: read.carries } : {}),
		};
	}

	/** `progress` read by the session's agentProgress (from/to, or a question's since view), mapped. */
	async #requestedProgress(
		args: AgentProgressRequest,
		fail: (why: string) => CoverageError,
		source: "request" | "message",
	): Promise<SessionProgress> {
		const { progress } = this.#facts();
		if (!progress) throw fail("this review has no comparisons for agents");
		let read: AgentProgressRead;
		try {
			read = await progress(args);
		} catch (error) {
			// Only the request's own faults are the agent's: a stored
			// question's view it can't serve is ours (a no-args call).
			if (error instanceof AgentDiffRequestError && source === "request") {
				throw new BadReadError(sanitizeThirdParty(error.message));
			}
			throw fail(sanitizeThirdParty(oneError(error)));
		}
		if (!OID.test(read.base) || !OID.test(read.head)) {
			throw fail("no commit ids");
		}
		const comparison = {
			base: read.base,
			head: read.head,
			from: read.from,
			patchset: read.to,
			source,
		};
		if (!read.since) {
			const { total, reviewed, crossedOff } = read.view.progress.lines;
			return {
				comparison: { kind: "full" as const, ...comparison },
				files: read.view.files.map(progressFile),
				lines: { total, reviewed, crossedOff },
				clusters: { ...read.view.progress.clusters },
				...(read.carries ? { carries: read.carries } : {}),
			};
		}
		const { total, reviewed, crossedOff } = read.since.progress.lines;
		return {
			comparison: { kind: "since" as const, ...comparison },
			files: sinceFiles(read.since.units),
			lines: { total, reviewed, crossedOff },
			...(read.nothingPushed !== undefined
				? { nothingPushed: read.nothingPushed }
				: {}),
			...(read.since.interdiff === "unavailable"
				? { interdiff: "unavailable" as const }
				: {}),
		};
	}

	/**
	 * The `clusters` read (CAR-240), read-only: every changed file of the
	 * review's latest head with its clusters as the page shows them there.
	 * A read that fails is a CoverageError, never an empty answer.
	 */
	async sessionClusters(secret: string): Promise<FileClustersOut[]> {
		await this.#token(secret);
		const layout = this.#facts().layout;
		const fail = (why: string) =>
			new CoverageError(
				`The review's clusters can't be read now (${why}): say so, don't guess them`,
			);
		if (!layout) throw fail("this review has no layouts");
		try {
			return await layout.clusters();
		} catch (error) {
			throw fail(sanitizeThirdParty(oneError(error)));
		}
	}

	/**
	 * The agent's `split`, `merge` or `reset` of file `path`'s clusters
	 * (CAR-240), stored by it (`by: "ai"`), on the review's latest head;
	 * never a mark. The file's clusters after it. A refused edit throws
	 * the source's refusal (LayoutRefusedError) and writes nothing.
	 * Bumps `layoutRev`, so an open page reads the review again.
	 */
	async sessionLayout(
		secret: string,
		path: string,
		edit: LayoutEdit,
	): Promise<FileClustersOut> {
		const agent = await this.sessionAgent(secret);
		const layout = this.#facts().layout;
		if (!layout) {
			throw new CoverageError("This review's clusters can't be edited here");
		}
		await layout.edit(path, edit, agent);
		this.#layoutRev++;
		const files = await layout.clusters();
		return (
			files.find((f) => f.path === sanitizeThirdParty(path)) ?? {
				path: sanitizeThirdParty(path),
				layout: "default",
				clusters: [],
			}
		);
	}

	/**
	 * Layout writes through the MCP, and chapters writes that started the
	 * head's patch set (`layoutRev` on the status).
	 */
	#layoutRev = 0;

	/**
	 * The review's chapters for a chapters tool, after the session's own
	 * token check (`#token`, a live token only: a replaced agent's grace
	 * token is refused as every write tool refuses it). A call that is a
	 * chapters call (all but the read `chapters`) marks the turn after
	 * that check (`noteChaptersCall`), refused or dry run alike.
	 */
	async #chaptersFor(secret: string, note: boolean): Promise<ReviewChapters> {
		await this.#token(secret);
		const chapters = this.session?.chapters;
		if (!chapters) {
			throw new CoverageError(
				"This review has no chapters: it is a view as of a past moment, as another reviewer, or of an earlier review",
			);
		}
		if (note) this.noteChaptersCall(secret);
		return chapters;
	}

	/**
	 * A chapters call's own refusals as they are; anything else (git, a
	 * read that failed) as one sentence, never the system's text or a
	 * local path. The cause is logged. A write (`write`) that started the
	 * head's patch set moves `layoutRev` once, whether it then stored,
	 * was refused or failed: an open page reads the patch sets again.
	 */
	async #chaptersCall<T>(fn: () => Promise<T>, write = false): Promise<T> {
		const before = write ? this.github.patchsets().length : 0;
		try {
			return await fn();
		} catch (error) {
			if (CHAPTERS_ANSWERS.some((known) => error instanceof known)) throw error;
			console.warn(`crb: a chapters call failed: ${oneError(error)}`);
			throw new CoverageError(
				"The chapters couldn't be read or written just now: read chapters again before you go on",
			);
		} finally {
			if (write && this.github.patchsets().length > before) this.#layoutRev++;
		}
	}

	/** `chapters_guide`: the reviewer's own guide, else crb's default. A chapters call. */
	async sessionChaptersGuide(
		secret: string,
	): Promise<{ guide: string; source: "default" | "own"; note?: string }> {
		await this.#chaptersFor(secret, true);
		return this.#chaptersCall(() => chaptersGuide());
	}

	/** `chapters`: the split of the review's head. Not a chapters call: it marks nothing. */
	async sessionChapters(secret: string): Promise<ChaptersView> {
		const chapters = await this.#chaptersFor(secret, false);
		return this.#chaptersCall(() => chapters.read());
	}

	/**
	 * `set_chapters`, by the joined agent. `started` is the store's, never
	 * the agent's (#chaptersCall moves `layoutRev`).
	 */
	async sessionSetChapters(
		secret: string,
		input: SetChaptersInput,
	): Promise<ChaptersCheck> {
		const agent = await this.sessionAgent(secret);
		const chapters = await this.#chaptersFor(secret, true);
		await this.checkCodeLinks([
			input.overview,
			...input.chapters.flatMap((ch) => [
				ch.intro,
				...(ch.chapters ?? []).map((sub) => sub.intro),
			]),
		]);
		const { started: _, ...check } = await this.#chaptersCall(
			() => chapters.set(input, { kind: "ai", agent }),
			true,
		);
		return check;
	}

	/** `place_lines`, by the joined agent. */
	async sessionPlaceLines(
		secret: string,
		input: PlaceLinesInput,
	): Promise<ChaptersCheck> {
		const agent = await this.sessionAgent(secret);
		const chapters = await this.#chaptersFor(secret, true);
		const { started: _, ...check } = await this.#chaptersCall(
			() => chapters.place(input, { kind: "ai", agent }),
			true,
		);
		return check;
	}

	/** `edit_chapter`, by the joined agent: the split as it now is (the tool answers its outline). */
	async sessionEditChapter(
		secret: string,
		input: EditChapterInput,
	): Promise<ChaptersView> {
		const agent = await this.sessionAgent(secret);
		const chapters = await this.#chaptersFor(secret, true);
		await this.checkCodeLinks([input.intro, input.overview]);
		return this.#chaptersCall(
			() => chapters.editText(input, { kind: "ai", agent }),
			true,
		);
	}

	/** `arrange_chapters`, by the joined agent: the split as it now is (the tool answers its outline). */
	async sessionArrangeChapters(
		secret: string,
		input: ArrangeChaptersInput,
	): Promise<ChaptersView> {
		const agent = await this.sessionAgent(secret);
		const chapters = await this.#chaptersFor(secret, true);
		await this.checkCodeLinks(
			input.chapters.flatMap((ch) => [
				ch.intro,
				...(ch.chapters ?? []).map((sub) => sub.intro),
			]),
		);
		return this.#chaptersCall(
			() => chapters.arrange(input, { kind: "ai", agent }),
			true,
		);
	}

	/** The comparison `diff` is asked for, by from/to. */
	async #requestedDiff(c: {
		from?: number | "last";
		to?: number | "head" | "triage";
	}): Promise<AgentDiff> {
		const { diff } = this.#facts();
		if (!diff) throw diffUnavailable("this review has no diff for agents");
		try {
			return await diff(c as AgentDiffRequest);
		} catch (error) {
			// Only the request's own faults are the agent's: the rest is ours.
			if (error instanceof AgentDiffRequestError) {
				throw new BadReadError(sanitizeThirdParty(error.message));
			}
			throw diffUnavailable(sanitizeThirdParty(oneError(error)));
		}
	}

	/**
	 * The comparison of the question held, as progress reads it (CAR-576:
	 * a head no patch set has too, which no from/to can name); with none
	 * held, the review's head. What `diff` and `ref` read by default.
	 */
	async #askedDiff(): Promise<{
		c: AgentDiff;
		notice?: string;
		source: "message" | "default";
	}> {
		const { diff } = this.#facts();
		const view = (await this.#heldQuestion())?.view;
		if (!view || !diff) {
			return { c: await this.#requestedDiff({}), source: "default" };
		}
		let c: AgentDiff;
		try {
			c = await diff({
				view: {
					target: view.target,
					since: "patchset" in view.from ? view.from.patchset : null,
				},
			});
		} catch (error) {
			// A stored view that can't be served now: the default, and
			// the answer says so (never an error the agent can't act on).
			return {
				c: await this.#requestedDiff({}),
				source: "default",
				notice: `The comparison the question was asked in (${viewName(view)}) can't be read now (${oneError(error)}): this is the review's head instead; diff with from/to reads another.`,
			};
		}
		// The head's merge base moved since the question (a retarget, a
		// base that took the head's parent): this diff is the page's now,
		// numbered in another merge base than the question's view.
		const moved =
			view.base !== undefined &&
			OID.test(view.base) &&
			c.mergeBase !== undefined &&
			c.mergeBase !== view.base;
		return {
			c,
			source: "message",
			...(moved
				? {
						notice: `The merge base of ${c.head} moved since the question was asked (then ${view.base}, now ${c.mergeBase}): this is the diff as the page shows it now; the question's LEFT lines are numbered in ${view.base}.`,
					}
				: {}),
		};
	}

	/**
	 * The review's triage for a triage tool, after the session's own token
	 * check. Every one but the read `triage` makes the turn a long one, as a
	 * chapters call does (`marks`), and those that triage mark it so.
	 */
	async #triageFor(
		secret: string,
		marks: TurnMarks | null,
	): Promise<ReviewTriage> {
		await this.#token(secret);
		const triage = this.session?.triage;
		if (!triage) {
			throw new CoverageError(
				"This review has no triage: it is a view as of a past moment, as another reviewer, or of an earlier review",
			);
		}
		if (marks) this.#noteCall(secret, marks);
		return triage;
	}

	/** A triage call's own refusals as they are; anything else logged, and one sentence (as #chaptersCall). */
	async #triageCall<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (error) {
			if (TRIAGE_ANSWERS.some((known) => error instanceof known)) throw error;
			console.warn(`crb: a triage call failed: ${oneError(error)}`);
			throw new CoverageError(
				"The triage couldn't be read or written just now: read triage again before you go on",
			);
		}
	}

	/** `triage_guide`: crb's instructions for a triage. */
	async sessionTriageGuide(secret: string): Promise<{ guide: string }> {
		await this.#triageFor(secret, { triaging: true });
		return this.#triageCall(triageGuide);
	}

	/** `prepare_guide`: crb's instructions for preparing the review, which isn't triaging it. */
	async sessionPrepareGuide(secret: string): Promise<{ guide: string }> {
		await this.#triageFor(secret, {});
		return this.#triageCall(prepareGuide);
	}

	/** `triage`: what is stored for the review's head, and what to triage it from. */
	async sessionTriage(secret: string): Promise<AgentTriage> {
		const triage = await this.#triageFor(secret, null);
		return this.#triageCall(() => triage.forAgent());
	}

	/** `set_triage`, by the joined agent. Once it stored, the rest of the turn is its reply: no longer triaging. */
	async sessionSetTriage(
		secret: string,
		input: SetTriageInput,
	): Promise<TriageCheck> {
		const agent = await this.sessionAgent(secret);
		const triage = await this.#triageFor(secret, { triaging: true });
		// Its Markdown, and the asks, whose links go to GitHub (asksBody).
		await this.checkCodeLinks([
			input.summary,
			...[...input.dimensions, ...input.value, ...input.safety].map(
				(item) => item.details,
			),
			...input.asks.map((ask) => ask.text),
		]);
		const check = await this.#triageCall(() => triage.set(input, agent));
		const mark = check.stored ? this.#marked() : null;
		if (mark) {
			const { triaging: _, ...rest } = mark;
			this.#mark = rest;
		}
		return check;
	}

	/**
	 * The `diff` read (CAR-182), read-only towards review state: the full
	 * diff of the review's head (or of patch set `to`, or of the PR's head:
	 * `to: "head"`; `to: "triage"`: of what the triage is of), or with
	 * `from` the since view from that patch set
	 * ("last": the reviewer's last pass before the compared head), from
	 * crb's clone with the page's own hunks and analysis. Whole hunks
	 * within MAX_DIFF_CHARS: once it is spent, the remaining files are
	 * named (`omitted`) without being read; a long file stops at
	 * `nextHunk`. A read that fails is an error, never an empty diff; the
	 * since view lists every file its engine says it changes, file-level
	 * changes (a mode, a binary file) with the page's labels.
	 */
	async sessionDiff(
		secret: string,
		args: {
			repo?: string;
			pr?: number;
			path?: string;
			from?: number | "last";
			to?: number | "head" | "triage";
			fromHunk?: number;
		},
	): Promise<SessionDiff> {
		await this.#token(secret);
		if (args.path !== undefined && !isReadablePath(args.path)) {
			throw new BadReadError(
				"path must be a file of the comparison, as diff or review lists it",
			);
		}
		if (args.fromHunk !== undefined && args.path === undefined) {
			throw new BadReadError("fromHunk needs a path");
		}
		const other = await this.#otherPr(args);
		if (other && (args.from !== undefined || args.to !== undefined)) {
			throw new BadReadError(
				"from and to are the reviewer's patch sets of this pull request: another one (pr) is read as its full diff",
			);
		}
		// Without from/to: the comparison of the question held, as
		// progress reads it (CAR-576: a head no patch set has too, which
		// no from/to can name); with none held, the review's head.
		const requested = args.from !== undefined || args.to !== undefined;
		const {
			c,
			notice,
			source,
		}: { c: AgentDiff; notice?: string; source?: "message" | "default" } = other
			? { c: other.diff }
			: requested
				? {
						c: await this.#requestedDiff({
							...(args.from !== undefined ? { from: args.from } : {}),
							...(args.to !== undefined ? { to: args.to } : {}),
						}),
					}
				: await this.#askedDiff();
		if (c.interdiff === "unavailable") {
			throw diffUnavailable(
				`crb couldn't build what changed since patch set ${c.from}; compare the full diffs of the two patch sets (diff with to) instead`,
			);
		}
		const s = sanitizeThirdParty;
		const files = args.path
			? c.files.filter((f) => f.path === args.path || s(f.path) === args.path)
			: c.files;
		// Nothing pushed since the newest patch set: that's the answer, with
		// or without a path (no file is in a comparison of nothing, CAR-442).
		if (
			args.path !== undefined &&
			files.length === 0 &&
			c.nothingPushed === undefined
		) {
			throw new BadReadError(
				"path isn't a file of this comparison: call diff without path for its files",
			);
		}
		const since = c.from !== null;
		const out: DiffFileOut[] = [];
		const omitted: string[] = [];
		let unchanged = 0;
		let left = MAX_DIFF_CHARS;
		for (const f of files) {
			// The since view: a file its engine says it doesn't change is counted.
			if (since && f.shown === false && !args.path) {
				unchanged++;
				continue;
			}
			const meta = {
				path: s(f.path),
				...(f.oldPath !== undefined ? { oldPath: s(f.oldPath) } : {}),
				...(f.status ? { status: f.status } : {}),
				...(f.binary ? { binary: true as const } : {}),
				...(f.changes?.length ? { changes: f.changes.map(s) } : {}),
			};
			// The budget is spent: the rest are named, not read.
			if (!args.path && left < MIN_FILE_BUDGET) {
				omitted.push(meta.path);
				// Unread: no hunk count or analysis it doesn't have.
				out.push({ ...meta, diff: "", unread: true, nextHunk: 0 });
				continue;
			}
			let hunks: FileHunks;
			try {
				hunks = await c.hunks(f.index);
			} catch {
				// Not git's message: it can carry the clone cache's path.
				out.push({
					...meta,
					diff: "",
					error: "Couldn't read this file's diff",
				});
				continue;
			}
			const start = args.fromHunk ?? 0;
			if (start > hunks.hunks.length) {
				throw new BadReadError(
					`fromHunk past the file's ${hunks.hunks.length} hunks`,
				);
			}
			const part = fileDiff(hunks, start, left, args.path !== undefined, since);
			left -= part.used;
			if (part.given.length === 0 && start < hunks.hunks.length) {
				omitted.push(meta.path);
			}
			// A file that didn't fit whole spends the budget: no more reads.
			if (!args.path && part.nextHunk !== undefined) left = 0;
			out.push({
				...meta,
				...(since && f.changed !== undefined ? { changed: f.changed } : {}),
				diff: part.text,
				hunks: hunks.hunks.length,
				...analyse(part.given, part.shown),
				...(part.nextHunk !== undefined ? { nextHunk: part.nextHunk } : {}),
			});
		}
		return {
			...(other ? { pr: `${other.owner}/${other.repo}#${other.number}` } : {}),
			comparison: {
				base: c.base,
				head: c.head,
				from: c.from,
				to: c.to,
				...(source ? { source } : {}),
			},
			...(notice ? { notice: sanitizeThirdParty(notice) } : {}),
			...(c.nothingPushed !== undefined
				? { nothingPushed: c.nothingPushed }
				: {}),
			files: out,
			...(unchanged > 0 ? { unchanged } : {}),
			...(omitted.length > 0 ? { omitted } : {}),
		};
	}

	/**
	 * The `file` read (CAR-182), read-only: a file's text at one of the
	 * review's commits (its head by default) from crb's clone, a window of
	 * lines within MAX_FILE_CHARS, decoded as the page decodes (UTF-8, else
	 * latin1; git's lines). The commit must be one `review` names (its
	 * base, merge base, head, the PR's head, a patch set's head or merge
	 * base): never another object of the clone. A file over the size cap
	 * is refused before it is read.
	 */
	async sessionFile(
		secret: string,
		args: {
			repo?: string;
			pr?: number;
			path: string;
			commit?: string;
			startLine?: number;
			endLine?: number;
		},
	): Promise<SessionFile> {
		await this.#token(secret);
		const { facts, fileLines, linesIn, reviewPatchsets } = this.#facts();
		if (!fileLines) {
			throw new CoverageError("Files can't be read for this review");
		}
		if (!isReadablePath(args.path)) {
			throw new BadReadError(
				"path must be relative to the repository's root (no leading / or -, no ..)",
			);
		}
		if (
			args.startLine !== undefined &&
			args.endLine !== undefined &&
			args.endLine < args.startLine
		) {
			throw new BadReadError("endLine is before startLine");
		}
		const other = await this.#otherPr(args);
		if (other) {
			const commit = args.commit ?? other.head;
			// Its own commits only, as for this PR: never another object of a clone.
			if (![other.head, other.base, other.mergeBase].includes(commit)) {
				throw new BadReadError(
					`commit must be the head, base or merge base of ${other.owner}/${other.repo}#${other.number} (diff with the same pr names its head and merge base)`,
				);
			}
			return {
				pr: `${other.owner}/${other.repo}#${other.number}`,
				...this.#fileWindow(
					args,
					commit,
					await (linesIn?.(other.clone, commit, args.path) ?? "missing"),
				),
			};
		}
		const review = facts.review();
		// The head of the question held (CAR-576: a head no patch set has
		// too), else the review's.
		const held = await this.#heldQuestion();
		const asked = held?.view;
		const commit =
			args.commit ??
			(asked && OID.test(asked.right) ? asked.right : review.head.commit);
		if (!OID.test(commit)) {
			throw new BadReadError("commit must be a full commit id");
		}
		const sets = await reviewPatchsets?.().catch(() => null);
		const known = new Set<string>([
			review.base.commit,
			review.mergeBase,
			review.head.commit,
			sets?.prHead.commit ?? facts.views().current,
			...(sets?.patchsets ?? this.github.patchsets()).flatMap((p) => [
				p.head,
				p.mergeBase,
			]),
		]);
		if (!known.has(commit)) {
			// The merge base a LEFT anchor on a head no patch set has names
			// (anchorFor's heads, CAR-315): a commit the agent was told. The
			// unjoined folds' anchors keep the commits `threads` gives
			// (joinedAnchor and orphanAnchor keep `commit`): keep them in step.
			const stored = (await this.store.read()).map((t) => ({
				anchor: t.anchor,
				opened: anchorOpened(t),
			}));
			// The question held (CAR-576): the comparison it was asked in (its
			// head, left side and merge base, as the page showed them: a head
			// no patch set has too) and the head its anchor names.
			const a = held?.thread.anchor;
			if (a && a.subject !== "review" && OID.test(a.commit))
				known.add(a.commit);
			for (const oid of asked ? [asked.left, asked.right, asked.base] : []) {
				if (oid && OID.test(oid)) known.add(oid);
			}
			// The opening views' recorded bases (no git), then the rest read.
			for (const { anchor, opened } of stored) {
				if (anchor.subject === "review") continue;
				const recorded = recordedBase(anchor, opened);
				if (recorded) known.add(recorded);
			}
			const { heads } = await headBases(
				stored,
				review,
				sets?.patchsets ?? this.github.patchsets(),
				(head) => facts.headBase(head),
			);
			for (const base of heads.values()) if (base) known.add(base);
		}
		if (!known.has(commit)) {
			throw new BadReadError(
				"commit must be one review names: its base, merge base or head, prHead, or a patch set's head or merge base; or one the question you hold names (its view or anchor)",
			);
		}
		return this.#fileWindow(args, commit, await fileLines(commit, args.path));
	}

	/** A `file` answer: the window asked for, or why there is no text. */
	#fileWindow(
		args: { path: string; startLine?: number; endLine?: number },
		commit: string,
		read: FileLinesRead,
	): SessionFile {
		if (read === "missing") {
			throw new NotFoundError(
				"No such file at that commit (or crb's clone hasn't the commit)",
			);
		}
		if (read === "binary") {
			throw new NotFoundError("A binary file: no text to read");
		}
		if ("tooLarge" in read) {
			throw new NotFoundError(
				`The file is ${read.tooLarge} bytes, over the ${MAX_FILE_BYTES}-byte cap for file: read its diff instead`,
			);
		}
		const w = fileWindow(read.lines, args.startLine ?? 1, args.endLine);
		return { path: sanitizeThirdParty(args.path), commit, ...w };
	}

	/**
	 * "The comparison" for `progress` and a review question's `open`: the
	 * view of the reviewer's message the held question answers (none: the
	 * default); with no question held, the view of the latest human
	 * message in the review conversation; else none (the default).
	 */
	/**
	 * The question the session holds (its thread, and the view of the
	 * reviewer's message it answers, if that recorded one); undefined
	 * when none is held. `diff` and `file` default to it (CAR-576), never
	 * to the review conversation's last view.
	 */
	async #heldQuestion(): Promise<
		{ thread: AgentThreadFold; view?: AgentView } | undefined
	> {
		const handed = this.join.handedOut();
		if (!handed?.asked) return undefined;
		const thread = (await this.store.read()).find(
			(t) => t.id === handed.thread,
		);
		const asked = thread?.messages.find((m) => m.id === handed.asked);
		if (!thread || !asked) return undefined;
		return { thread, ...(asked.view ? { view: asked.view } : {}) };
	}

	async #comparisonView(): Promise<AgentView | undefined> {
		const threads = await this.store.read();
		const handed = this.join.handedOut();
		if (handed?.asked) {
			const asked = threads
				.find((t) => t.id === handed.thread)
				?.messages.find((m) => m.id === handed.asked);
			if (asked) return asked.view;
		}
		return threads
			.find((t) => t.anchor.subject === "review")
			?.messages.findLast((m) => m.by === "human")?.view;
	}

	/**
	 * Every thread, for a joined session: each anchor (and its code
	 * window's) as an agent gets it, a LEFT one on its patch set's merge
	 * base (anchorFor; the stored anchors keep their head).
	 */
	async sessionThreads(
		secret: string,
	): Promise<(AgentThread & { notice?: string })[]> {
		await this.#token(secret);
		const { facts } = this.#facts();
		const review = facts.review();
		const { patchsets } = facts.views();
		const threads = await this.threads();
		// Each head no patch set has: its own merge base, read once (CAR-315).
		const { heads, errors } = await headBases(
			threads.flatMap((t) => {
				const opened = anchorOpened(t);
				const code = t.code?.anchor;
				return [
					{ anchor: t.anchor, opened },
					...(code
						? [{ anchor: { subject: "line" as const, ...code }, opened }]
						: []),
				];
			}),
			review,
			patchsets,
			(head) => facts.headBase(head),
		);
		return threads.map((t) => {
			const out = threadForAgent(t, review, patchsets, heads);
			// An anchor that names no commit says why (as next's notice).
			const unread = new Map(
				[t.anchor, t.code?.anchor].flatMap((a) =>
					a && "commit" in a && errors.has(a.commit)
						? [[a.commit, errors.get(a.commit) ?? ""] as const]
						: [],
				),
			);
			const notice = headBaseNotice(unread);
			return notice ? { ...out, notice: sanitizeThirdParty(notice) } : out;
		});
	}

	/**
	 * The joined session's skills (the `skills` tool, CAR-251), cleaned;
	 * the list replaces its last one, in server memory only.
	 */
	async sessionSkills(
		secret: string,
		raw: unknown,
	): Promise<{ ok: true; count: number }> {
		await this.#token(secret);
		const list = skillList(raw);
		this.join.setSkills(list);
		// The Settings picker's list (CAR-204).
		void noteLatestSkills(this.join.view().joined?.name ?? "agent", list);
		return { ok: true, count: list.skills.length };
	}

	/**
	 * The session's own detach. A spawned agent's ends it like Detach
	 * (process stopped, spawn flag cleared, checkout removed, claim
	 * released), after this call answers: it comes from inside its turn.
	 */
	async sessionDetach(secret: string): Promise<void> {
		await this.#token(secret);
		const spawned = this.join.isSpawned();
		this.join.leave("detached");
		if (!spawned) return;
		await this.join.setSpawned(false);
		void this.runner.detach().catch(() => {});
	}

	/** A human asked: a joined session's watcher wakes, else the spawned agent (spawned, or woken over ACP). */
	async #asked(question?: string): Promise<void> {
		await this.#restored;
		if (this.join.view().joined && !this.join.isSpawned()) {
			// A message to the thread the ACP buddy still answers waits for
			// that turn to end (buildAgentHost wakes the session then).
			if ((await this.sessionWaiting()) > 0) this.join.wake();
		} else this.runner.asked(question);
	}

	/**
	 * left/right of a view (resolveView). A view on a head no patch set has
	 * is numbered in that head's own merge base (CAR-315: after a rebase or
	 * a merge of the base, not the snapshot's); one that can't be read
	 * refuses the request, never another diff's merge base in its place.
	 */
	async #resolveView(
		view: Omit<AgentView, "left" | "right">,
	): Promise<AgentView> {
		const patchsets = this.github.patchsets();
		let headBase: string | undefined;
		const target = view.target;
		if (
			"head" in target &&
			OID.test(target.head) &&
			!patchsets.some((p) => p.head === target.head) &&
			this.github.headBase
		) {
			try {
				headBase = await this.github.headBase(target.head);
			} catch (error) {
				throw new AgentRequestError(
					`The merge base of the viewed head ${target.head} can't be read now (${oneError(error)})`,
				);
			}
		}
		const v = resolveView(view, patchsets, this.github.base(), headBase);
		if (!v) throw new AgentRequestError("view names no patch set or commit");
		return v;
	}

	/** The anchor of a new conversation on GitHub thread `id`; see open(). */
	async #threadAnchor(id: string, maxAgeMs?: number): Promise<AgentAnchor> {
		// The agent's open reads GitHub fresh; the reviewer's ask any read.
		const rt = await this.github.thread(id, maxAgeMs);
		if (!rt || rt.id === "" || rt.unavailable === "deleted") {
			throw new AgentRequestError(`No GitHub thread ${id} to ask about`);
		}
		const anchor: AgentAnchor = {
			subject: "thread",
			thread: rt.id,
			path: rt.path,
			// One GitHub gave unreadably: on no known commit, like "".
			commit: OID.test(rt.commit) ? rt.commit : "",
			...(rt.anchor
				? {
						side: rt.anchor.side,
						line: rt.anchor.line,
						startSide: rt.anchor.startSide,
						startLine: rt.anchor.startLine,
					}
				: {}),
		};
		const existing = (await this.store.read()).find((f) =>
			githubThreadsOf(f).includes(rt.id),
		);
		if (existing) {
			throw new AgentConflictError(
				"This thread already has a conversation",
				existing.id,
			);
		}
		return anchor;
	}

	/** The folds joined with GitHub's threads (joinRead). */
	#joined(folds: AgentThreadFold[]): Promise<AgentThreadFold[]> {
		return joinRead(folds, () => this.github.threads());
	}

	async #joinedOne(t: AgentThreadFold): Promise<AgentThreadFold> {
		return (await this.#joined([t]))[0] ?? t;
	}

	async #view(t: AgentThreadFold): Promise<AgentThread> {
		const { clientId: _, joins, ...rest } = t;
		// Joined (CAR-236): the thread it's on and where it was asked, so the
		// page shows it there when that thread isn't in its view.
		const thread: AgentThread = joins
			? {
					...rest,
					joined: {
						thread:
							t.anchor.subject === "thread"
								? t.anchor.thread
								: (joins.threads[0] as string),
						asked: joins.asked,
					},
				}
			: rest;
		if (t.anchor.subject !== "line") return thread;
		const code = await this.code(t.anchor, t.at).catch(() => undefined);
		return code ? { ...thread, code } : thread;
	}
}

/**
 * A thread as a joined session's `threads` gives it: its anchor, and its
 * code window's, through anchorFor (a LEFT one on the merge base of the
 * patch set it was opened on), the rest as stored.
 */
function threadForAgent(
	t: AgentThread,
	review: Pick<PromptReview, "mergeBase">,
	patchsets: readonly AnchorPatchset[],
	heads: HeadBases,
): AgentThread {
	const opened = anchorOpened(t);
	const anchor = anchorFor(t.anchor, review, patchsets, opened, heads);
	if (!t.code) return { ...t, anchor };
	const a = t.code.anchor;
	const { commit } = anchorFor(
		{
			subject: "line",
			path: a.path,
			commit: a.commit,
			side: a.side,
			line: a.line,
			startSide: a.startSide,
			startLine: a.startLine,
		},
		review,
		patchsets,
		opened,
		heads,
	);
	return { ...t, anchor, code: { ...t.code, anchor: { ...a, commit } } };
}

/**
 * The GitHub threads a thread conversation is on, first first: its own,
 * or for one joined to the threads its comments started (CAR-236), those.
 */
/** The id of the thread's latest human message: the question just asked. */
function lastAsk(t: {
	messages: readonly { by: string; id: string }[];
}): string | undefined {
	return t.messages.findLast((m) => m.by === "human")?.id;
}

function githubThreadsOf(t: AgentThreadFold): string[] {
	if (t.joins) return t.joins.threads;
	return t.anchor.subject === "thread" ? [t.anchor.thread] : [];
}

/**
 * Where a conversation's ```comment blocks post, as the page's
 * commentPlace decides (src/web/agent/agentComments.ts), from the fold as
 * GitHub-joined now: a thread conversation, or one joined to the thread
 * its comment started (CAR-236), replies; one on lines or a file (an
 * orphan back on its lines too) starts a new thread there; the review
 * conversation posts none. GitHub unread (`githubUnknown`): a thread
 * conversation still replies, and a joined one shown where it was asked
 * is still that thread's (the page never starts a second one), so it is
 * told reply too.
 *
 * Known to the browser only: a block GitHub took as a new thread whose
 * record (`agent-comment-posted`) failed. Until the page writes it on a
 * later load, the server has no `joins` and says new here while the page's
 * next block replies (commentPlace's sibling). That's short-lived and
 * unknowable here; don't "fix" it by guessing a thread.
 */
export function commentPostsOf(
	t: Pick<AgentThreadFold, "anchor" | "joins" | "githubUnknown">,
): CommentPosts | null {
	const a = t.anchor;
	if (a.subject === "review") return null;
	if (a.subject === "thread") return "reply";
	if (t.joins && t.githubUnknown) return "reply";
	return a.subject;
}

/** A joined session's turn: the envelope, the anchored file and the code block. */
interface SessionTurn {
	envelope: PromptCodeEnvelope;
	anchored: { text: string } | null;
	hunk: string | null;
}

/**
 * The review conversation's question for a joined (or spawned) session:
 * the thread and its own messages, nothing about the review (owner,
 * 2026-11-15); `notice` only a refused tool call's reason.
 */
function sessionReviewTurn(
	thread: AgentThreadFold,
	messages: PromptMessage[],
	notice: string | undefined,
): PromptReviewEnvelope {
	return sanitizeEnvelope({
		kind: "review_conversation",
		thread: { id: thread.id, anchor: { subject: "review" } },
		messages,
		...(notice ? { notice } : {}),
	});
}

/**
 * A span thread's question for a joined session (the runner's span turn,
 * without the checkout): the review, the anchor, the messages, the
 * anchored file and the hunk around it.
 */
async function sessionSpanTurn(
	facts: RunnerFacts,
	thread: AgentThreadFold,
	messages: PromptMessage[],
	moved: string | undefined,
	pr: PromptCodeEnvelope["pr"],
): Promise<SessionTurn> {
	const review = facts.review();
	const a = thread.anchor as AgentSpanAnchor;
	const { patchsets } = facts.views();
	const opened = anchorOpened(thread);
	// The anchor with its LEFT end, if any, as its side: a range from a
	// removed line to an added one has LEFT lines too (CAR-590).
	const leftish =
		a.subject === "line" && a.startSide === "LEFT"
			? { ...a, side: "LEFT" as const }
			: a;
	// A head no patch set has: its own merge base (CAR-315).
	const { heads, errors } = await headBases(
		[{ anchor: leftish, opened }],
		review,
		patchsets,
		(head) => facts.headBase(head),
	);
	// As the agent is told: a LEFT side on its patch set's merge base, or
	// that head's own.
	const told = anchorFor(a, review, patchsets, opened, heads);
	// The hunk of the comparison it was opened on (its head, its patch
	// set's merge base; a head no patch set has: that head's own merge
	// base, as the page showed it), whatever was pushed since (CAR-53).
	const base =
		patchsetOpened(a, patchsets, opened)?.mergeBase ??
		recordedBase(a, opened) ??
		heads.get(a.commit) ??
		null;
	// The comparison the reviewer asked in (CAR-576): the view of their
	// latest message, as diff, progress and file read it by default.
	const asked = thread.messages.findLast((m) => m.by === "human")?.view;
	const view = asked ? numberedView(asked, patchsets) : undefined;
	const fullHunk = () =>
		facts.hunk(a, base).then(
			(text): { text: string | null; error?: string } => ({ text }),
			(error: unknown) => ({ text: null, error: oneError(error) }),
		);
	const full = `${base ?? "its merge base"}..${a.commit || "an unknown commit"}`;
	// The merge base the anchor's LEFT lines are numbered in (as told);
	// unknown for one opened in a since view recorded before CAR-276 (no
	// `base`: its LEFT lines may be a patch set's).
	const openedIn = thread.messages.find((m) => m.by === "human")?.view;
	const leftBase =
		openedIn && "patchset" in openedIn.from && openedIn.base === undefined
			? null
			: (() => {
					const left = anchorFor(leftish, review, patchsets, opened, heads);
					return left.subject === "line" &&
						left.side === "LEFT" &&
						OID.test(left.commit)
						? left.commit
						: null;
				})();
	// Asked in a since view: that view's hunk (CAR-590, principle 9); the
	// full diff's only when it has none there or can't be read, and then
	// the notice says so.
	const [anchored, { hunk, sinceNotice }] = await Promise.all([
		facts.anchored(told).catch(() => null),
		(async () => {
			const since =
				asked && "patchset" in asked.from ? asked.from.patchset : null;
			if (!asked || since === null || a.subject !== "line") {
				return { hunk: await fullHunk(), sinceNotice: undefined };
			}
			let got: SinceHunk;
			try {
				if (!facts.sinceHunk) {
					throw new Error("only the full diff can be read here");
				}
				got = await facts.sinceHunk(a, {
					target: asked.target,
					since,
					leftBase,
				});
			} catch (error) {
				// Never fails the turn: the full diff's hunk, said so.
				return {
					hunk: await fullHunk(),
					sinceNotice: `What changed since patch set ${since} can't be read now (${oneError(error)}): \`hunk\` is the full diff's (${full}) instead.`,
				};
			}
			if ("text" in got) {
				return {
					hunk: { text: got.text },
					sinceNotice: got.cut
						? `The anchored range touches ${got.cut.of} hunks of the since view: \`hunk\` has the first ${got.cut.shown}; diff reads them all.`
						: undefined,
				};
			}
			return {
				hunk: await fullHunk(),
				sinceNotice:
					"unchanged" in got
						? `The anchored lines didn't change since patch set ${since} (the since view the reviewer asked in shows none of them): \`hunk\` is the full diff's (${full}) instead.`
						: "unplaced" in got
							? `These lines can't be placed in the since view from patch set ${since} that the reviewer asked in: \`hunk\` is the full diff's (${full}) instead.`
							: `The question was asked in the since view of ${asked?.right}, which this conversation's anchor isn't on: \`hunk\` is the full diff's it was opened on (${full}).`,
			};
		})(),
	]);
	const notice = joinNotices([
		unmarkedNotice(view),
		sinceNotice,
		thread.orphaned
			? `The GitHub thread this conversation was about is gone (deleted, or no longer listed): it is a regular conversation on the thread's last known lines (${a.path} at ${a.commit || "an unknown commit"}).`
			: undefined,
		"error" in hunk && a.subject === "line"
			? `The diff this conversation was opened on (${a.path}, ${base ?? "its merge base"}..${a.commit || "an unknown commit"}) can't be read now (${hunk.error}): \`hunk\` is missing; don't take the PR's current code for it.`
			: undefined,
		headBaseNotice(errors),
		moved,
	]);
	const envelope = sanitizeEnvelope({
		kind: "agent_thread",
		review,
		thread: {
			id: thread.id,
			anchor: told,
		},
		...(view ? { view } : {}),
		messages,
		...(notice ? { notice } : {}),
		...(pr ? { pr } : {}),
	});
	return { envelope, anchored, hunk: hunk.text };
}

/**
 * The notice for a question asked on a head that isn't a patch set yet
 * (CAR-576): span and thread conversations alike. Undefined for a view
 * on a patch set, or none.
 */
function unmarkedNotice(
	view: { right: string; targetPatchset?: number } | undefined,
): string | undefined {
	if (!view || view.targetPatchset !== undefined || !OID.test(view.right)) {
		return undefined;
	}
	return `The reviewer asked while viewing ${view.right}, which isn't a patch set yet (nothing marked on it): \`view\` is the comparison they saw; diff, progress and file read it by default.`;
}

/** A view as a notice names it: its patch set or head, and its since view's earlier side. */
function viewName(view: AgentView): string {
	const target =
		"patchset" in view.target
			? `patch set ${view.target.patchset}`
			: `head ${OID.test(view.target.head) ? view.target.head : "(no commit id)"}`;
	return "patchset" in view.from
		? `${target} since patch set ${view.from.patchset}`
		: target;
}

/**
 * A stored view with the patch set numbers of its head and its since
 * view's earlier side (threadEnvelope's), for a span thread's envelope.
 */
function numberedView(
	view: AgentView,
	patchsets: readonly AnchorPatchset[],
): NonNullable<PromptCodeEnvelope["view"]> {
	const numberOf = (head: string) =>
		patchsets.find((p) => p.head === head)?.number;
	const targetPatchset =
		"patchset" in view.target ? view.target.patchset : numberOf(view.right);
	const fromPatchset = "patchset" in view.from ? view.from.patchset : undefined;
	return {
		...view,
		...(targetPatchset !== undefined ? { targetPatchset } : {}),
		...(fromPatchset !== undefined ? { fromPatchset } : {}),
	};
}

/**
 * A GitHub thread conversation's question for a joined session (the
 * runner's thread turn, without the checkout): GitHub's newest head
 * checked first, the view of the last human message, GitHub's thread read
 * now (none when it can't be: never a made-up resolved), and the code the
 * thread was opened on.
 */
async function sessionThreadTurn(
	facts: RunnerFacts,
	thread: AgentThreadFold,
	messages: PromptMessage[],
	moved: string | undefined,
	pr: PromptCodeEnvelope["pr"],
): Promise<SessionTurn> {
	const anchor = thread.anchor as Extract<AgentAnchor, { subject: "thread" }>;
	const checked = await facts.checkHead().then(
		() => undefined,
		(error: unknown) => oneError(error),
	);
	const review = facts.review();
	const { patchsets, current } = facts.views();
	const view = viewOf(thread, patchsets, review);
	const opened = anchorOpened(thread);
	// A head no patch set has: its own merge base (CAR-315).
	const { heads, errors } = await headBases(
		[{ anchor, opened }],
		review,
		patchsets,
		(head) => facts.headBase(head),
	);
	let github: GithubThreadFacts | null = null;
	let unread: string | undefined;
	let gone = false;
	if (thread.githubUnknown) unread = "";
	else {
		try {
			github = await facts.github(anchor.thread, view);
			gone = github === null;
		} catch (error) {
			unread = oneError(error);
		}
	}
	const notice = joinNotices([
		unmarkedNotice(numberedView(view, patchsets)),
		unread !== undefined
			? `GitHub couldn't be read${unread ? ` (${unread})` : ""}: the thread's comments and whether it is resolved are not in this prompt.`
			: undefined,
		gone
			? `The GitHub thread (${anchor.path}) is gone: it is no longer listed on GitHub.`
			: undefined,
		checked
			? `carbonless couldn't check GitHub for the PR's newest head (${checked}): \`current\` is the head as last read.`
			: undefined,
		headBaseNotice(errors),
		moved,
	]);
	const env = sanitizeEnvelope(
		threadEnvelope({
			review,
			thread: { id: thread.id, anchor, opened },
			heads,
			github,
			view,
			current,
			patchsets,
			messages,
			...(notice ? { notice } : {}),
			...(pr ? { pr } : {}),
		}),
	);
	const envelope: PromptCodeEnvelope = env;
	// The file at the commit the envelope names (anchorFor, as there).
	const told = anchorFor(anchor, review, patchsets, opened, heads);
	const anchored = await facts.anchored(told).catch(() => null);
	return { envelope, anchored, hunk: github?.code ?? null };
}

/**
 * The commits a code envelope names that carbonless keeps in its clone
 * (full OIDs, each once, with where the envelope first names it): the
 * review's head and merge base, the anchor's commit, a thread
 * conversation's openedOn, view, its patch sets' heads and merge bases,
 * and `current` while carbonless fetches GitHub's head (`fetchesHead`;
 * not for a pinned review or a PR that isn't open). Never the base
 * branch's tip (`review.base`): carbonless diffs against the merge base
 * and saves GitHub's base tip before (or without) fetching it.
 */
function envelopeCommits(
	env: PromptCodeEnvelope,
	fetchesHead: boolean,
): [string, string][] {
	const anchor = env.thread.anchor;
	const named: [string | undefined, string][] = [
		[env.review.head.commit, "review.head"],
		[env.review.mergeBase, "review.mergeBase"],
		[anchor.subject === "review" ? undefined : anchor.commit, "thread.anchor"],
		[env.github?.openedOn, "github.openedOn"],
		[env.view?.right, "view.right"],
		[env.view?.left, "view.left"],
		[fetchesHead ? env.current : undefined, "current"],
		...(env.patchsets ?? []).flatMap((p): [string, string][] => [
			[p.head, `patch set ${p.number}'s head`],
			[p.mergeBase, `patch set ${p.number}'s mergeBase`],
		]),
	];
	const out = new Map<string, string>();
	for (const [oid, what] of named) {
		if (oid && OID.test(oid) && !out.has(oid)) out.set(oid, what);
	}
	return [...out];
}

/**
 * The notice for commits missing from the review's clone (CAR-140), the
 * same for a joined and a spawned session: one line, their OIDs and where
 * the envelope names them, never a path; undefined when none is missing.
 * It claims only what the check knows: not in the clone now.
 */
export function missingCommitsNotice(
	missing: readonly [string, string][],
): string | undefined {
	if (missing.length === 0) return undefined;
	const list = missing.map(([oid, what]) => `${oid} (${what})`).join(", ");
	return `Not in carbonless's clone, so it can't read or diff them (a force-push may have dropped them): ${list}.`;
}

/**
 * The envelope with the missing-commit notice added after its own: one
 * git read for all its commits (RunnerFacts.missing). A failed check adds
 * nothing (the turn goes on). The envelope was sanitised before; the
 * notice holds only checked OIDs and fixed labels, and is sanitised the
 * same way all the same, so a label taken from PR text later can't slip
 * past.
 */
async function withMissingCommits(
	facts: RunnerFacts,
	env: PromptCodeEnvelope,
): Promise<PromptCodeEnvelope> {
	const named = envelopeCommits(env, facts.fetchesHead());
	if (named.length === 0) return env;
	const gone = new Set(
		await facts.missing(named.map(([oid]) => oid)).catch(() => []),
	);
	const missing = missingCommitsNotice(named.filter(([oid]) => gone.has(oid)));
	if (!missing) return env;
	const notice = joinNotices([env.notice, sanitizeThirdParty(missing)]);
	return notice ? { ...env, notice } : env;
}

/**
 * The since view's units by file for `progress` (CAR-451): each file's
 * lines as sinceProgress counts them, and its unmarked units by kind. A
 * unit in a state it doesn't know counts as unreviewed (fails closed).
 */
function sinceFiles(units: readonly SinceUnit[]): SessionSinceFile[] {
	const byIndex = new Map<number, SessionSinceFile>();
	for (const u of units) {
		let f = byIndex.get(u.index);
		if (!f) {
			f = {
				path: sanitizeThirdParty(u.path),
				lines: { total: 0, reviewed: 0, crossedOff: 0 },
			};
			byIndex.set(u.index, f);
		}
		f.lines.total += u.lines;
		if (u.state === "reviewed") f.lines.reviewed += u.lines;
		else if (u.state === "crossed-off") f.lines.crossedOff += u.lines;
		else {
			const toRead = f.toRead ?? { lines: 0, units: {} };
			toRead.lines += u.state === "unreviewed" ? u.open : u.lines;
			toRead.units[u.kind] = (toRead.units[u.kind] ?? 0) + 1;
			f.toRead = toRead;
		}
	}
	return [...byIndex.entries()].sort(([a], [b]) => a - b).map(([, f]) => f);
}

/**
 * A file's coverage by line for `progress`: its clusters' reviewed,
 * crossed-off and unreviewed lines on each side (pieces.ts marksOf, as
 * the page counts them). Fails closed: a state it doesn't know is
 * unreviewed whatever lines it names, marks are cut to the cluster's
 * lines, and a line both reviewed and crossed off counts crossed off.
 * Paths and labels are sanitised.
 */
function progressFile(f: FileView): SessionProgressFile {
	const s = sanitizeThirdParty;
	const half = () => ({ LEFT: [] as LineRanges, RIGHT: [] as LineRanges });
	const sets = { reviewed: half(), unreviewed: half(), crossedOff: half() };
	const whole: { label?: string; state: ClusterState }[] = [];
	const known = (c: ClusterView) =>
		c.state === "reviewed" ||
		c.state === "crossed-off" ||
		c.state === "unreviewed";
	for (const c of f.clusters) {
		const state: ClusterState = known(c) ? c.state : "unreviewed";
		if (c.kind !== "lines") {
			whole.push({ ...(c.label ? { label: s(c.label) } : {}), state });
			continue;
		}
		const removed = c.removed.length;
		const n = removed + c.added.length;
		const every = all(n);
		const within = (r: LineRanges) => subtract(every, subtract(every, r));
		const marks = known(c) ? marksOf(c) : { reviewed: [], crossed: [] };
		const crossed = within(marks.crossed);
		const reviewed = subtract(within(marks.reviewed), crossed);
		const rest = subtract(every, union(reviewed, crossed));
		const place = (r: LineRanges, into: ReturnType<typeof half>) => {
			for (const [a, b] of r) {
				if (a < removed) {
					into.LEFT.push([c.oldStart + a, c.oldStart + Math.min(b, removed)]);
				}
				if (b > removed) {
					const from = Math.max(a, removed) - removed;
					into.RIGHT.push([c.newStart + from, c.newStart + b - removed]);
				}
			}
		};
		place(reviewed, sets.reviewed);
		place(crossed, sets.crossedOff);
		place(rest, sets.unreviewed);
	}
	const out = (h: ReturnType<typeof half>): SideRanges => ({
		LEFT: normalize(h.LEFT).map(([a, b]) => [a, b - 1]),
		RIGHT: normalize(h.RIGHT).map(([a, b]) => [a, b - 1]),
	});
	return {
		path: s(f.path),
		...(f.oldPath !== undefined ? { oldPath: s(f.oldPath) } : {}),
		status: f.status,
		reviewed: out(sets.reviewed),
		unreviewed: out(sets.unreviewed),
		crossedOff: out(sets.crossedOff),
		...(whole.length > 0 ? { whole } : {}),
	};
}

/**
 * A file's clusters for `clusters` (CAR-240): its layout clusters (the
 * default layout's are its clusters) in display order, each with its id,
 * old and new lines (inclusive ranges), changed lines, and reviewed and
 * crossed-off lines read from its lines' marks as progressFile reads them
 * (fails closed: an unknown state marks nothing, a line both reviewed and
 * crossed off counts crossed off). Null for a file with no changed lines.
 * The path is sanitised.
 */
export function fileClusters(f: FileView): FileClustersOut | null {
	if (!f.clusters.some((c) => c.kind === "lines")) return null;
	const layout = fileLayout(f.clusters, f.layout ?? null);
	const byKey = new Map(
		f.clusters.filter((c) => c.kind === "lines").map((c) => [c.key, c]),
	);
	const known = (c: ClusterView) =>
		c.state === "reviewed" ||
		c.state === "crossed-off" ||
		c.state === "unreviewed";
	const inclusive = (r: LineRanges): [number, number][] =>
		normalize(r).map(([a, b]) => [a, b - 1]);
	const clusters = layout.clusters.map((lc): LayoutClusterOut => {
		const old: LineRanges = [];
		const added: LineRanges = [];
		let reviewed = 0;
		let crossedOff = 0;
		for (const part of lc.parts) {
			const c = byKey.get(part.key);
			if (!c) continue;
			const every = all(c.removed.length + c.added.length);
			const and = (a: LineRanges, b: LineRanges) => subtract(a, subtract(a, b));
			// Marks cut to the cluster's lines, then to this part's.
			const within = (r: LineRanges) => and(part.lines, and(every, r));
			const marks = known(c) ? marksOf(c) : { reviewed: [], crossed: [] };
			const crossed = within(marks.crossed);
			crossedOff += size(crossed);
			reviewed += size(subtract(within(marks.reviewed), crossed));
			const removed = c.removed.length;
			for (const [a, b] of part.lines) {
				if (a < removed) {
					old.push([c.oldStart + a, c.oldStart + Math.min(b, removed)]);
				}
				if (b > removed) {
					const from = Math.max(a, removed) - removed;
					added.push([c.newStart + from, c.newStart + b - removed]);
				}
			}
		}
		return {
			id: lc.id,
			old: inclusive(old),
			new: inclusive(added),
			lines: lc.lines,
			reviewed,
			crossedOff,
		};
	});
	return {
		path: sanitizeThirdParty(f.path),
		layout: layout.custom ? "custom" : "default",
		clusters,
	};
}

/** The notices that are set, one per line; undefined when none is. */
function joinNotices(parts: (string | undefined)[]): string | undefined {
	return parts.filter(Boolean).join("\n") || undefined;
}

/** An error's message on one line, cut to 300 characters. */
/**
 * The host with its join broker on `dir` (`<agentsDir()>/<review-id>`):
 * the runner runs only while the broker's spawn flag is set and no session
 * is joined, and approving a join clears the flag and stops the runner
 * (its running turn gets JOIN.acpStopMs, then is cancelled).
 */
export function buildAgentHost(o: {
	dir: string;
	store: AgentThreadStore;
	code: (anchor: AgentAnchor, at: string) => Promise<CodeWindow | undefined>;
	github: AgentGithub;
	runner: (
		acpOff: () => boolean,
		claim: ReviewClaim | undefined,
		join: SpawnJoin,
	) => HostRunner;
	/** The review's agent claim, shared by the runner and the joined session. */
	claim?: ReviewClaim;
	now?: () => number;
	/** What a joined session's tools read (none: those tools fail). */
	session?: SessionFacts;
	/** How long no page request ends a spawned agent (default PAGE_IDLE_MS). */
	pageIdleMs?: number;
	/** The longest that end waits for a turn (default AGENT_TURN_MS). */
	idleTurnMs?: number;
}): AgentHost {
	let runner: HostRunner | undefined;
	// The thread a replaced spawned agent still answers isn't the session's.
	const waiting = async () => {
		const skipped = new Set(
			[join.replaceGrace()?.thread, ...(runner?.fenced() ?? [])].filter(
				(t): t is string => typeof t === "string",
			),
		);
		// Joined with GitHub, as sessionNext reads them: an orphan is a span thread.
		const folds = await joinRead(await o.store.read(), () =>
			o.github.threads(),
		);
		return folds.some((t) => isAgentQuestion(t) && !skipped.has(t.id));
	};
	const join: JoinBroker = new JoinBroker({
		dir: o.dir,
		...(o.now ? { now: o.now } : {}),
		...(o.claim ? { claim: o.claim } : {}),
		// The broker already cleared the spawn flag (before joined.json).
		// Once the ACP buddy's last turn ends (or is cancelled), what it
		// left waiting is the session's: wake its watcher.
		onApproved: async () => {
			void runner
				?.stop(JOIN.acpStopMs)
				.then(async () => {
					if (await waiting()) join.wake();
				})
				.catch(() => {});
		},
		onLeft: () => {},
		waiting: () => waiting(),
	});
	// Off until the reviewer's Spawn; an outside joined session keeps it
	// off even with the flag set (the spawned agent is a joined one too).
	runner = o.runner(
		() => !join.spawned() || (join.isJoined() && !join.isSpawned()),
		o.claim,
		join,
	);
	return new AgentHost(runner, o.store, o.code, o.github, join, o.session, {
		...(o.now ? { now: o.now } : {}),
		...(o.pageIdleMs !== undefined ? { pageIdleMs: o.pageIdleMs } : {}),
		...(o.idleTurnMs !== undefined ? { idleTurnMs: o.idleTurnMs } : {}),
	});
}

/** How long a turn's missing-commit check may take (one `cat-file --batch-check`); past it, no notice. */
const MISSING_CHECK_MS = 10_000;

/**
 * The hunks of `anchor.path` in `mergeBase`..`anchor.commit` (anchorHunk),
 * as the page builds them (loadFileHunks): from the current snapshot when
 * it is that comparison, else from a snapshot of that one file
 * (src.fileSnapshot: never kept); null when the comparison doesn't change it.
 */
async function comparisonHunks(
	src: Pick<ReviewAgentSource, "repo" | "snapshot"> &
		Partial<Pick<ReviewAgentSource, "fileSnapshot">>,
	anchor: Extract<AgentAnchor, { subject: "line" }>,
	mergeBase: string | null | undefined,
): Promise<{ lines: DiffLine[] }[] | null> {
	const current = src.snapshot();
	const head = anchor.commit;
	let snapshot: Snapshot;
	if (
		current.head === head &&
		(mergeBase == null || mergeBase === current.base)
	) {
		snapshot = current;
	} else {
		if (!OID.test(head)) throw new Error("its commit is unknown");
		if (mergeBase != null && !OID.test(mergeBase)) {
			throw new Error("its merge base is unknown");
		}
		if (!src.fileSnapshot) {
			throw new Error("only the current diff can be read");
		}
		snapshot = await src.fileSnapshot(mergeBase ?? null, head, anchor.path);
	}
	const file = snapshot.files.find(
		(f) => f.path === anchor.path || f.oldPath === anchor.path,
	);
	if (!file) return null;
	return (
		await loadFileHunks(src.repo, snapshot, file.index, { headings: false })
	).hunks;
}

/**
 * The newest patch set before `head` (a patch set's number; null: a head
 * after them all): the page's default since view (defaultBase), what
 * "since your last pass" compares from. Null when none is before it.
 */
function sinceOf(
	patchsets: readonly { number: number }[],
	head: number | null,
): number | null {
	const before = patchsets.filter((p) => head === null || p.number < head);
	return before.at(-1)?.number ?? null;
}

/** The anchored file is sent up to this size (bytes); past it, or binary, not at all. */
const MAX_ANCHORED = 256 * 1024;
/** Lines of the hunk kept on each side of the anchor. */
const HUNK_CONTEXT = 20;
/** A since-view range's hunks are cut past this many lines (all together), said so. */
const SINCE_HUNK_LINES = 400;

/** What a Session hands its agent: its clone, its review and its live views. */
export interface ReviewAgentSource {
	/** The reviewer's agent threads store, when the session holds one (one per review and reviewer). */
	store?: AgentThreadStore;
	/** The reviewer's glossary store (one per review and reviewer): the agent's MCP tools and `glossaryRev`. */
	glossary?: ReviewGlossary;
	/** The reviewer's split into chapters (CAR-34): the agent's chapters tools and `chaptersRev`. */
	chapters?: ReviewChapters;
	/** The reviewer's triage (CAR-604): the agent's triage tools, `triageRev` and a triage ask's request. */
	triage?: ReviewTriage;
	/** A chapters ask's start of the viewed head's patch set (Session.startPatchset, CAR-539). */
	startPatchset?(revision: string): Promise<boolean>;
	repo: string;
	reviewId: string;
	viewer: string;
	meta(): PrMeta;
	snapshot(): Snapshot;
	/**
	 * A snapshot of `base`..`head` holding only the file whose path or old
	 * path is `path` (diff/snapshot.ts fileSnapshot: the page's renames,
	 * diff options and encoding), an earlier comparison an agent
	 * conversation was opened on (CAR-53); `base` null: `head`'s own merge
	 * base with the base branch. Fetches a commit the clone lacks (a
	 * force-push dropped it). Never kept, so it never becomes a patch set or
	 * a write's target. Throws when it can't be read.
	 */
	fileSnapshot(
		base: string | null,
		head: string,
		path: string,
	): Promise<Snapshot>;
	/**
	 * `head`'s own merge base with the base branch, as a viewed head's
	 * snapshot takes it (CAR-315); fetches a commit the clone lacks. A
	 * checked OID; throws when it can't be read.
	 */
	headMergeBase?(head: string): Promise<string>;
	prFacts(): Promise<{ title: string; body: string }>;
	code(anchor: CodeAnchor): Promise<CodeWindow | null>;
	/** The PR's review threads as read from GitHub (their summaries), at most `maxAgeMs` old (default: any). */
	threads(maxAgeMs?: number): Promise<ReviewThread[]>;
	/** As threads, with when that read started (ISO). */
	threadsAt?(
		maxAgeMs: number,
	): Promise<{ threads: ReviewThread[]; at: string; readId?: string }>;
	/** Every thread of read `readId` placed on the review's head, as the page places them. */
	placedAtHead?(
		readId: string,
		current?: number | null,
	): Promise<{
		placed: Map<string, ThreadPlacement>;
		resolvedFailed?: string;
	}>;
	/** A comparison's files and hunks for `diff`. */
	diff?(c: AgentDiffRequest): Promise<AgentDiff>;
	/** The PR's stack, read from GitHub now. */
	stack?(): Promise<PrStack>;
	/** The since view a question was asked in, for its hunk (Session.agentSinceFile, CAR-590). */
	sinceFile?(view: {
		target: AgentViewTarget;
		since: number;
	}): Promise<AgentSinceFile>;
	/** A comparison's coverage for `progress` with from/to (Session.agentProgress, CAR-451). */
	progress?(c: AgentProgressRequest): Promise<AgentProgressRead>;
	/** The reviewer's patch sets, read now, and the review's head's. */
	reviewPatchsets?(): Promise<ReviewPatchsets>;
	/** One review thread, null when GitHub doesn't list it; a deleted one says so (`unavailable`). */
	thread(id: string, maxAgeMs?: number): Promise<ReviewThread | null>;
	/** The reviewer's patch sets (`startedAt` in ms). */
	patchsets(): readonly {
		number: number;
		head: string;
		mergeBase: string;
		startedAt: number;
	}[];
	/** The PR's head on GitHub as last read (it may be past the snapshot's). */
	currentHead(): string;
	/**
	 * Whether carbonless fetches GitHub's head (`currentHead`) into the
	 * clone: false for a pinned review or a PR that isn't open.
	 */
	fetchesHead(): boolean;
	/** Asks GitHub for the PR's head, fetching a new one into the clone (Session.checkHead). */
	checkHead(): Promise<void>;
	/** The PR author's login. */
	prAuthor(): Promise<string>;
	/**
	 * GitHub thread `id` from the current read, for a thread turn: its
	 * summary, its comments and its placement on `view`; null when GitHub
	 * no longer lists it (or it was deleted).
	 */
	githubThread(id: string, view: AgentView): Promise<AgentThreadRead | null>;
	/** These threads' comments (author, markdown) from a read at most `maxAgeMs` old (default: any), by id. */
	comments?(
		ids: string[],
		maxAgeMs?: number,
	): Promise<Map<string, { author: string; body: string }[]>>;
	/** The coverage the page shows for a comparison (`progress`). */
	coverage?(
		target?: AgentViewTarget,
		opts?: { carries?: boolean },
	): Promise<SessionCoverage>;
	/**
	 * The review's cluster layouts on its latest head, the one the page
	 * offers (CAR-240): `clusters` lists every changed file's clusters
	 * there (fileClusters); `edit` stores an agent's edit of one file's
	 * layout there (starting its patch set when it is none yet), never a
	 * mark, and throws LayoutRefusedError for one that doesn't fit.
	 */
	layout?: {
		clusters(): Promise<FileClustersOut[]>;
		edit(path: string, edit: LayoutEdit, agent: AgentIdentity): Promise<void>;
	};
}

/** What the session reads of one GitHub thread for a thread turn. */
export interface AgentThreadRead {
	thread: Pick<
		ReviewThread,
		| "path"
		| "line"
		| "commit"
		| "createdAt"
		| "outdated"
		| "resolved"
		| "anchor"
		| "code"
	>;
	comments: Pick<ThreadComment, "author" | "publishedAt" | "body">[];
	/** The opening comment's REST id (its `#discussion_r` link); null when GitHub gave none. */
	openerRestId: number | null;
	placement?: ThreadPlacement;
}

/**
 * Who `login` is in a thread: the reviewer (the viewer: first, so your own
 * PR's threads read as yours), the PR's author, or someone else. Logins
 * compare as slugs, as the viewer is one.
 */
export function authorOf(
	login: string,
	people: { viewer: string; prAuthor: string },
): CommentRole {
	const who = slugify(login);
	if (who === "") return "other";
	if (who === slugify(people.viewer)) return "reviewer";
	if (who === slugify(people.prAuthor)) return "pr_author";
	return "other";
}

/**
 * A GitHub thread as a thread turn gives it to the prompt: its lines and
 * span columns (both or neither), a link to its first comment (the PR's
 * when GitHub gave no id), the comments with their roles (bodies without
 * a crb marker; a pending one undated) and its code window as diff text.
 */
export function threadFacts(
	read: AgentThreadRead,
	prUrl: string,
	roleOf: (login: string) => CommentRole,
): GithubThreadFacts {
	const { thread: t, comments, openerRestId, placement } = read;
	const a = t.anchor;
	const cols =
		typeof a?.startCol === "number" && typeof a?.endCol === "number"
			? { startCol: a.startCol, endCol: a.endCol }
			: {};
	return {
		url:
			openerRestId !== null && Number.isSafeInteger(openerRestId)
				? `${prUrl}#discussion_r${openerRestId}`
				: prUrl,
		path: t.path,
		startLine: a ? a.startLine : t.line,
		line: t.line,
		...cols,
		openedOn: OID.test(t.commit) ? t.commit : "",
		createdAt: t.createdAt,
		outdated: t.outdated,
		resolved: t.resolved,
		comments: comments.map((c) => ({
			login: c.author,
			role: roleOf(c.author),
			at: c.publishedAt ?? "",
			body: stripMarker(c.body),
		})),
		...(placement ? { placement } : {}),
		code: windowText(t.code),
	};
}

/** A code window's rows as unified diff text; null with none (a file thread, pending). */
function windowText(code: CodeWindow | null): string | null {
	const rows = code?.rows ?? [];
	if (rows.length === 0) return null;
	const start = (no: "oldNo" | "newNo") =>
		rows.find((r) => r[no] !== null)?.[no] ?? 0;
	const count = (kind: "add" | "del") =>
		rows.filter((r) => r.kind === "context" || r.kind === kind).length;
	const header = `@@ -${start("oldNo")},${count("del")} +${start("newNo")},${count("add")} @@`;
	const sign = { context: " ", add: "+", del: "-" } as const;
	return [header, ...rows.map((r) => `${sign[r.kind]}${r.text}`)].join("\n");
}

/** The setup modal's Saves since the server started (PUT /api/config/agent). */
let agentConfigSaves = 0;
/** A Save, even of the same config: every review's crashed agent may start again. */
export const noteAgentConfigSaved = (): void => {
	agentConfigSaves++;
};
/** How many Saves this server has seen (each review's runner compares). */
export const agentConfigSaveCount = (): number => agentConfigSaves;

/** The agent config from config.json, with the problems that concern it. */
export async function agentConfig(): Promise<{
	agent: AgentConfig | null;
	problems: string[];
}> {
	const { config, problems } = await readConfig();
	return {
		agent: config.agent,
		problems: problems.filter((p) => /^(agent|config\.json)\b/.test(p)),
	};
}

/** The agent with every env value masked: what the page may see (CAR-59). */
export function maskAgentEnv(agent: AgentConfig | null): AgentConfig | null {
	if (!agent) return null;
	const env = Object.fromEntries(
		Object.keys(agent.env).map((name) => [name, AGENT_ENV_MASK]),
	);
	return { ...agent, env };
}

/** agentConfig for the page: the env's names, never its values. */
export async function agentConfigForPage(): Promise<{
	agent: AgentConfig | null;
	problems: string[];
}> {
	const read = await agentConfig();
	return { ...read, agent: maskAgentEnv(read.agent) };
}

/** A Save's or Check's agent; `env` absent means "as stored". */
export type AgentConfigInput = Omit<AgentConfig, "env"> & {
	env?: Record<string, string>;
};

/**
 * The agent a Save or Check means, against the stored one. For the stored
 * command, a masked value (AGENT_ENV_MASK, as GET gave it) is the stored
 * value and a missing env the stored env; another command starts with none
 * (as SpawnTab's configOf). A mask with no stored value to stand for
 * throws: the mask never runs or reaches config.json.
 */
export function restoreAgentEnv(
	sent: AgentConfigInput,
	stored: AgentConfig | null,
): AgentConfig {
	const kept =
		stored && stored.command === sent.command.trim() ? stored.env : {};
	if (!sent.env) return { ...sent, env: { ...kept } };
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(sent.env)) {
		if (value !== AGENT_ENV_MASK) env[name] = value;
		else if (Object.hasOwn(kept, name)) env[name] = kept[name] as string;
		else {
			throw new Error(
				`agent.env.${name} has no stored value to keep; enter it again`,
			);
		}
	}
	return { ...sent, env };
}

/** The lines of the text file at `commit:path` in a clone of crb's, as the page decodes them. Throws when git can't say. */
async function linesIn(
	clone: string,
	commit: string,
	path: string,
): Promise<FileLinesRead> {
	// The object's name goes on cat-file's stdin, never in argv; its size
	// is checked before a byte is read.
	const stat = await statBlob(clone, `${commit}:${path}`);
	if (!stat) return "missing";
	if (stat.size > MAX_FILE_BYTES) return { tooLarge: stat.size };
	// The page's blob cache and decoding (UTF-8, else latin1).
	const bytes = (await readBlobs(clone, [stat.oid])).get(stat.oid);
	if (!bytes) return "missing";
	// Binary as git (and so the page) decides: a NUL in the first 8000 bytes.
	if (bytes.subarray(0, 8000).includes(0)) return "binary";
	return { lines: decodeLines(bytes, chooseEncoding(bytes)).lines };
}

/** The review's agent host: one thread store, one runner, the session's facts. */
export function reviewAgentHost(src: ReviewAgentSource): AgentHost {
	const store =
		src.store ??
		new AgentThreadStore(new RefStore(src.repo), src.reviewId, src.viewer);
	/** The PR author's login; "" when it can't be read (nobody is then). */
	const prAuthor = () => src.prAuthor().catch(() => "");
	const facts: RunnerFacts = {
		review: () => {
			const m = src.meta();
			const s = src.snapshot();
			return {
				repo: `${m.owner}/${m.repo}`,
				pr: m.number,
				url: m.url,
				base: { ref: m.baseBranch, commit: m.baseOid ?? s.base },
				head: { ref: m.headBranch, commit: s.head },
				mergeBase: s.base,
			};
		},
		prFacts: async () => ({
			...(await src.prFacts()),
			files: src.snapshot().files.map((f) => f.path),
		}),
		anchored: (anchor) => anchoredFile(src, anchor),
		hunk: (anchor, mergeBase) => anchorHunk(src, anchor, mergeBase),
		sinceHunk: (anchor, ask) => sinceAnchorHunk(src, anchor, ask),
		headBase: async (head) => {
			const s = src.snapshot();
			if (head === s.head) return s.base;
			if (!src.headMergeBase) {
				throw new Error("only the review's own head's merge base can be read");
			}
			return src.headMergeBase(head);
		},
		authorOf: async (login) =>
			authorOf(login, { viewer: src.viewer, prAuthor: await prAuthor() }),
		join: (folds) => joinRead(folds, () => src.threads()),
		github: async (id, view) => {
			const read = await src.githubThread(id, view);
			if (!read) return null;
			const author = await prAuthor();
			return threadFacts(read, src.meta().url, (login) =>
				authorOf(login, { viewer: src.viewer, prAuthor: author }),
			);
		},
		views: () => ({
			patchsets: src.patchsets().map((p) => ({
				number: p.number,
				head: p.head,
				mergeBase: p.mergeBase,
				startedAt: new Date(p.startedAt).toISOString(),
			})),
			current: src.currentHead(),
		}),
		// Read-only towards GitHub: it asks for the head and fetches.
		checkHead: () => src.checkHead(),
		fetchesHead: () => src.fetchesHead(),
		missing: (oids) =>
			missingCommits(src.repo, oids, AbortSignal.timeout(MISSING_CHECK_MS)),
	};
	const code = async (anchor: AgentAnchor, at: string) => {
		if (anchor.subject !== "line") return undefined;
		const window = await src.code({
			path: anchor.path,
			commit: anchor.commit,
			side: anchor.side,
			line: anchor.line,
			startSide: anchor.startSide,
			startLine: anchor.startLine,
			at,
			startCol: anchor.startCol ?? null,
			endCol: anchor.endCol ?? null,
		});
		return window ?? undefined;
	};
	const dir = join(agentsDir(), src.reviewId);
	const others = new OtherPrs();
	return buildAgentHost({
		dir,
		store,
		code,
		github: {
			threads: (maxAgeMs) => src.threads(maxAgeMs),
			thread: (id, maxAgeMs) => src.thread(id, maxAgeMs),
			...(src.threadsAt ? { threadsAt: src.threadsAt.bind(src) } : {}),
			...(src.placedAtHead ? { placedAtHead: src.placedAtHead.bind(src) } : {}),
			patchsets: () => src.patchsets(),
			base: () => src.snapshot().base,
			headBase: (head) => facts.headBase(head),
			...(src.comments ? { comments: src.comments } : {}),
		},
		session: {
			facts,
			viewer: src.viewer,
			...(src.glossary ? { glossary: src.glossary } : {}),
			...(src.chapters ? { chapters: src.chapters } : {}),
			...(src.triage ? { triage: src.triage } : {}),
			...(src.startPatchset ? { startPatchset: src.startPatchset } : {}),
			...(src.coverage ? { coverage: src.coverage } : {}),
			...(src.layout ? { layout: src.layout } : {}),
			...(src.diff ? { diff: src.diff } : {}),
			...(src.progress ? { progress: src.progress } : {}),
			...(src.reviewPatchsets ? { reviewPatchsets: src.reviewPatchsets } : {}),
			...(src.stack ? { stack: src.stack } : {}),
			fileLines: (commit, path) =>
				linesIn(src.repo, commit, path).catch(() => "missing"),
			linesIn: (clone, commit, path) =>
				linesIn(clone, commit, path).catch(() => "missing"),
			otherPr: (ref) => others.read(ref),
			// Loaded with the first text: nothing at start needs the parser.
			badCodeLinks: async (texts) =>
				(await import("./codeLinks.js")).badCodeLinks(texts, {
					here: src.meta(),
					clone: src.repo,
					patchsetHeads: async () =>
						new Set(
							(
								(await src.reviewPatchsets?.().catch(() => null))?.patchsets ??
								src.patchsets()
							).map((p) => p.head),
						),
					head: src.currentHead(),
					fileLines: linesIn,
					others,
				}),
		},
		claim: new ReviewClaim(dir, () => ({
			pid: process.pid,
			port: serverPort(),
		})),
		runner: (acpOff, claim, join) =>
			new AgentRunner({
				join,
				mcp: serverMcp,
				reviewId: src.reviewId,
				config: async () => ({
					...(await agentConfig()),
					saves: agentConfigSaveCount(),
				}),
				store,
				cacheClone: src.repo,
				head: src.snapshot().head,
				port: serverPort(),
				viewer: src.viewer,
				facts,
				acpOff,
				...(claim ? { claim } : {}),
			}),
	});
}

/**
 * The anchored file's text at the anchor's commit, read from the clone
 * with a checked OID and a relative path; null when it can't be read, is
 * binary or large, and for the review conversation (no path). The anchor
 * is the one the agent is told (anchorFor: a LEFT side's merge base
 * already), so the file is the one its commit names.
 */
export async function anchoredFile(
	src: Pick<ReviewAgentSource, "repo">,
	anchor: AgentAnchor,
): Promise<{ text: string } | null> {
	// The review conversation has no file.
	if (anchor.subject === "review" || !isSafePath(anchor.path)) return null;
	const commit = anchor.commit;
	if (!OID.test(commit)) return null;
	const blob = await runGitBuffer(
		src.repo,
		["cat-file", "blob", `${commit}:${anchor.path}`],
		{ allowFailure: true },
	);
	if (blob.length === 0 || blob.length > MAX_ANCHORED || blob.includes(0)) {
		return null;
	}
	return { text: blob.toString("utf8") };
}

/**
 * The diff hunk around a stored line anchor, as unified diff text,
 * HUNK_CONTEXT lines each side of the anchored range, from the comparison
 * it was opened on (CAR-53): `mergeBase`..`anchor.commit`, `mergeBase`
 * null for the head's own merge base. The current snapshot when that is
 * it (as on a first question, or `mergeBase` undefined); else that one
 * file's snapshot (src.fileSnapshot). Null for a file anchor, an unsafe path or a
 * file that comparison doesn't change. Throws, without a git read for a
 * commit that isn't an OID, when that comparison can't be read: never the
 * current snapshot's code in its place, whose lines may be other lines.
 */
export async function anchorHunk(
	src: Pick<ReviewAgentSource, "repo" | "snapshot"> &
		Partial<Pick<ReviewAgentSource, "fileSnapshot">>,
	anchor: AgentAnchor,
	mergeBase?: string | null,
): Promise<string | null> {
	if (anchor.subject !== "line" || !isSafePath(anchor.path)) return null;
	const hunks = await comparisonHunks(src, anchor, mergeBase);
	if (!hunks) return null;
	const numberOf = (l: DiffLine, side: "LEFT" | "RIGHT") =>
		side === "LEFT" ? l.oldNo : l.newNo;
	const touches = (l: DiffLine) => {
		const no = numberOf(l, anchor.side);
		const from = anchor.startSide === anchor.side ? anchor.startLine : 1;
		return no !== undefined && no >= from && no <= anchor.line;
	};
	return hunkAround(hunks, touches);
}

/**
 * The first of `hunks` with a line `touches` picks, as unified diff text:
 * HUNK_CONTEXT lines each side of the picked ones (hunkSlice); null when
 * no hunk has such a line.
 */
function hunkAround(
	hunks: readonly { lines: DiffLine[] }[],
	touches: (l: DiffLine) => boolean,
): string | null {
	const hunk = hunks.find((h) => h.lines.some(touches));
	if (!hunk) return null;
	// GitHub's order: a cut hunk's clusters each list removed-then-added.
	const ordered = inGitOrder(hunk.lines);
	return hunkSlice(
		ordered,
		ordered.findIndex(touches),
		ordered.findLastIndex(touches),
	);
}

/**
 * Lines `first`..`last` of a hunk (in git's order) and HUNK_CONTEXT lines
 * each side, as unified diff text numbered as the lines are (oldNo, newNo).
 */
function hunkSlice(
	ordered: readonly DiffLine[],
	first: number,
	last: number,
): string {
	const lines = ordered.slice(
		Math.max(0, first - HUNK_CONTEXT),
		last + HUNK_CONTEXT + 1,
	);
	const start = (side: "LEFT" | "RIGHT") =>
		lines.find((l) => (side === "LEFT" ? l.oldNo : l.newNo) !== undefined)?.[
			side === "LEFT" ? "oldNo" : "newNo"
		] ?? 0;
	const count = (side: "LEFT" | "RIGHT") =>
		lines.filter((l) => (side === "LEFT" ? l.kind !== "add" : l.kind !== "del"))
			.length;
	const header = `@@ -${start("LEFT")},${count("LEFT")} +${start("RIGHT")},${count("RIGHT")} @@`;
	const signs = signsOf(lines);
	return [header, ...lines.map((l, i) => `${signs[i]}${l.text}`)].join("\n");
}

/**
 * How one side of an anchor is found among the since view's rows: the
 * number a row has there (none: not a line of that side), and what it
 * means when no row has the anchored ones: `unchanged` only where the
 * since view's absence proves it, else `unplaced`.
 */
interface SinceSide {
	numberOf: (l: DiffLine) => number | undefined;
	absent: "unchanged" | "unplaced";
}

/**
 * The since view's hunk around a stored line anchor (CAR-590), for a
 * question asked in it: the hunk the page shows for the anchor in the
 * interdiff from patch set `ask.since` to `ask.target` (Session.agentSinceFile:
 * the page's own hunks, as `diff` reads them), with its numbers (old side
 * in the earlier patch set rebased onto the head's base, new side in the
 * head). Each end of the anchor is found by its own side, as the page
 * names lines:
 * - on the since view's head, a RIGHT line by its number there; a LEFT
 *   one (a base line removed since) by its base number (`baseNo`), only
 *   when the anchor's LEFT lines are numbered in the head's merge base
 *   (`ask.leftBase`; null: not known, e.g. a view recorded before
 *   CAR-276), and none found there is `unplaced`, never `unchanged` (a
 *   base line the patch set replaced shows as its line, not the base's);
 * - on the earlier patch set's head (its RIGHT side), with no rebase
 *   between the two (one merge base) by the old number, which is that
 *   commit's; after one, only a line no base has (`psNo`, CAR-233) or a
 *   gone file's (`psKept`).
 * Anything else can't be placed (`unplaced`). A range on one side gives
 * every since hunk it touches (past SINCE_HUNK_LINES, the first ones,
 * `cut`); a range from one side to the other, the
 * hunk holding both ends, else `unplaced`. `unchanged` only when the
 * since view proves it (no row has the lines where it would show them);
 * `elsewhere` for an anchor on neither commit. Throws when the since view
 * can't be read (no source, the engine failed, an unknown patch set):
 * never another comparison's hunk.
 */
export async function sinceAnchorHunk(
	src: Pick<ReviewAgentSource, "sinceFile">,
	anchor: AgentAnchor,
	ask: { target: AgentViewTarget; since: number; leftBase: string | null },
): Promise<SinceHunk> {
	if (anchor.subject !== "line" || !isSafePath(anchor.path)) {
		return { unplaced: true };
	}
	if (!src.sinceFile) throw new Error("only the full diff can be read here");
	const c = await src.sinceFile({ target: ask.target, since: ask.since });
	if (c.interdiff === "unavailable") {
		throw new Error(
			`crb couldn't build what changed since patch set ${ask.since}`,
		);
	}
	const on =
		anchor.commit === c.head
			? "head"
			: anchor.commit === c.base
				? "earlier"
				: null;
	if (on === null) return { elsewhere: true };
	const rebased = c.sinceMergeBase !== c.mergeBase;
	const sideOf = (side: "LEFT" | "RIGHT"): SinceSide | null => {
		if (on === "head") {
			if (side === "RIGHT") {
				return {
					numberOf: (l) => (l.kind === "del" ? undefined : l.newNo),
					absent: "unchanged",
				};
			}
			// Numbered in another merge base (a retarget), or not known.
			if (ask.leftBase === null || ask.leftBase !== c.mergeBase) return null;
			return {
				numberOf: (l) =>
					l.kind === "del" ? (l.baseNo ?? undefined) : undefined,
				// No proof: a base line the patch set had already replaced, and
				// the head replaced again, shows only as the patch set's line
				// (`baseNo` null), so its absence says nothing.
				absent: "unplaced",
			};
		}
		// The earlier patch set's LEFT side is none of the since view's.
		if (side === "LEFT") return null;
		if (!rebased) {
			return {
				numberOf: (l) => (l.kind === "add" ? undefined : l.oldNo),
				absent: "unchanged",
			};
		}
		return {
			numberOf: (l) =>
				l.kind === "del" ? l.psNo : l.kind === "context" ? l.psKept : undefined,
			absent: "unplaced",
		};
	};
	const end = sideOf(anchor.side);
	const start = sideOf(anchor.startSide);
	if (!end || !start) return { unplaced: true };
	const file = await c.hunks(anchor.path, on);
	if (!file) {
		// A head the since view has no file for at that path: none of it
		// changed since. The earlier head's path may be one the head moved.
		return on === "head" &&
			end.absent === "unchanged" &&
			start.absent === "unchanged"
			? { unchanged: true }
			: { unplaced: true };
	}
	const hunks = file.hunks.map((h) => inGitOrder(h.lines));
	if (anchor.startSide === anchor.side) {
		const touches = (l: DiffLine) => {
			const no = end.numberOf(l);
			return no !== undefined && no >= anchor.startLine && no <= anchor.line;
		};
		// Every since hunk the range touches, up to SINCE_HUNK_LINES lines.
		const texts = hunks
			.filter((lines) => lines.some(touches))
			.map((lines) =>
				hunkSlice(
					lines,
					lines.findIndex(touches),
					lines.findLastIndex(touches),
				),
			);
		if (texts.length > 0) {
			const kept: string[] = [];
			let size = 0;
			for (const t of texts) {
				const n = t.split("\n").length;
				if (kept.length > 0 && size + n > SINCE_HUNK_LINES) break;
				kept.push(t);
				size += n;
			}
			return {
				text: kept.join("\n"),
				...(kept.length < texts.length
					? { cut: { shown: kept.length, of: texts.length } }
					: {}),
			};
		}
		return end.absent === "unchanged"
			? { unchanged: true }
			: { unplaced: true };
	}
	// One end on each side: the hunk holding both, each by its own side.
	for (const lines of hunks) {
		const first = lines.findIndex(
			(l) => start.numberOf(l) === anchor.startLine,
		);
		const last = lines.findLastIndex((l) => end.numberOf(l) === anchor.line);
		if (first >= 0 && last >= first) {
			return { text: hunkSlice(lines, first, last) };
		}
	}
	return { unplaced: true };
}
