import { Readable } from "node:stream";
import {
	type AgentPlacementsAnswer,
	type AgentThread,
	type AgentView,
	type AgentViewTarget,
	agentCommentOf,
} from "../shared/agent.js";
import {
	type ArtifactsResponse,
	type ArtifactVersion,
	type GithubArtifactsState,
	githubArtifactName,
	isArtifactPath,
} from "../shared/artifacts.js";
import { diffRows } from "../shared/chapterRows.js";
import { isGithubImageType, syncRefusal } from "../shared/githubAssets.js";
import type { LayoutEdit } from "../shared/layout.js";
import type { PresetMarker } from "../shared/preset/marker.js";
import { isSafePath } from "../shared/repoPath.js";
import {
	foldMoves,
	liveMove,
	MAX_MOVES_PER_THREAD,
	type MoveAnswer,
	movedInfo,
	type ThreadMove,
	type ThreadRef,
	threadKey,
	type UndoMoveAnswer,
	visibleBefore,
} from "../shared/rereview/moves.js";
import { overlayCarries } from "../shared/rereview/overlay.js";
import {
	type ThreadInput,
	type ThreadPlacement,
	validAnchor,
} from "../shared/rereview/placement.js";
import { sinceProgress, unitsOf } from "../shared/rereview/sinceProgress.js";
import type {
	CommentsView,
	DeleteAnswer,
	DiffLine,
	EditRequest,
	FileHunks,
	HunksBatch,
	NewThreadAnswer,
	NewThreadRequest,
	PlacementsAnswer,
	PresetInfo,
	PrOverview,
	ReplyRequest,
	RereviewAnswer,
	ReviewThread,
	ReviewView,
	SessionInfo,
	Snapshot,
	StateChange,
	ThreadAnchorRef,
	ThreadsStage,
	ThreadsView,
	ThreadUpdate,
	TimelineView,
	VerdictAnswer,
	VerdictFacts,
	VerdictRequest,
} from "../shared/types.js";
import {
	Activity,
	join,
	phase,
	runIn,
	shared,
	waitOn,
	workOf,
} from "./activity.js";
import { type AgentHost, fileClusters, reviewAgentHost } from "./agent/host.js";
import { fullDiff } from "./agent/otherPrs.js";
import {
	type AgentDiff,
	type AgentDiffRequest,
	AgentDiffRequestError,
	type AgentProgressRead,
	type AgentProgressRequest,
	type AgentSinceFile,
} from "./agent/reads.js";
import { AgentThreadStore, type MovesCheck } from "./agent/store.js";
import { withAges } from "./artifacts/age.js";
import { type Download, downloadAsset } from "./artifacts/assets.js";
import {
	fetchArtifactList,
	GithubArtifactPull,
	pullMemory,
} from "./artifacts/github.js";
import {
	type ArtifactsState,
	artifactsState,
	artifactWrite,
	foldArtifactMarks,
	withCarries,
} from "./artifacts/marks.js";
import { ownOnGithub, ownSyncHashes, syncHashes } from "./artifacts/own.js";
import {
	AGENT_ONLY,
	GithubArtifactPush,
	newestOwn,
	syncStates,
} from "./artifacts/push.js";
import {
	type ResolvedArtifacts,
	resolveArtifacts,
} from "./artifacts/resolve.js";
import {
	type ArtifactIo,
	type ArtifactSnapshot,
	artifactContext,
	artifactHunks,
	artifactHunksBatch,
	artifactSide,
	gitArtifactIo,
} from "./artifacts/snapshot.js";
import {
	type ArtifactAuthor,
	ArtifactLimitError,
	type ArtifactLinks,
	ArtifactStore,
} from "./artifacts/store.js";
import { syncHash } from "./artifacts/syncHash.js";
import {
	type HandoffDeps,
	holdKeeps,
	type KeepDeps,
	keepAfterComment,
} from "./attention/handoff.js";
import { readBlob } from "./catFile.js";
import { ReviewChapters } from "./chapters/review.js";
import { ChaptersStore } from "./chapters/store.js";
import {
	ensureClone,
	ensureCommit,
	fetchPr,
	lsRemoteBranch,
	prefetchPr,
} from "./clone.js";
import { type ClosedHead, headFacts } from "./closedHead.js";
import { touchesOldSide } from "./codeWindow.js";
import { contextLines, inDiffHunks } from "./diff/hunks.js";
import {
	blobName,
	buildSnapshot,
	fileSnapshot,
	loadContext,
	loadFileHunks,
	loadHunksBatch,
	loadNewText,
	snapshotId,
	statBlob,
} from "./diff/snapshot.js";
import { redact } from "./errorLog.js";
import { CommitGoneError, WriteRefusedError } from "./errors.js";
import {
	commitOnGithub,
	fetchHeadAsOf,
	fetchMergeBase,
	fetchPinnedHead,
	fetchPrCommits,
	fetchPrMeta,
	fetchReviews,
	fetchRuleReads,
	fetchVerdict,
	fetchVerdictAsOf,
	GhError,
	mergeWriteArgs,
	type PrMeta,
	type PrRef,
	postMergeWrite,
	resolvePrRef,
} from "./gh.js";
import { GitError, inBackground, runGit, spawnGitStream } from "./git.js";
import { booksAt } from "./glossary/books.js";
import { ReviewGlossary } from "./glossary/compose.js";
import { limiter } from "./limiter.js";
import { commitOfPr, type PrCommit } from "./prCommits.js";
import { applyPreset } from "./preset/apply.js";
import { loadPreset } from "./preset/fetch.js";
import {
	applyOnOpen,
	notePresetResult,
	presetApplies,
	presetFacts,
} from "./preset/open.js";
import { presetSources } from "./preset/sources.js";
import { presetTag } from "./preset/status.js";
import { readStack } from "./stack.js";

/**
 * Blobs up to this many bytes are read whole through the clone's shared
 * `cat-file --batch`; bigger ones stream from a git of their own. 1 MiB: the
 * whole read is a single pipe-sized round trip with no process to start
 * (Windows: ~90 ms), and a few of them held at once is ~a few MiB, nothing
 * next to the hundreds of MB a big image costs.
 */
export const STREAM_MIN_BYTES = 1024 * 1024;

import type { MergeFacts, MergePrefs, MergeRequest } from "../shared/merge.js";
import type { Source, SourceLink } from "../shared/triage.js";
import { GlossaryStore } from "./glossary/store.js";
import { mergeFactsAfter, noMerge, saveMergePrefs } from "./merge.js";
import {
	findThread,
	type NewThreadTarget,
	type StartedRecord,
	startThread,
} from "./newThreads.js";
import { oneError } from "./oneError.js";
import {
	type EarlyRead,
	OverviewRead,
	startEarlyRead,
} from "./overviewRead.js";
import { readOverviewSettings } from "./overviewSettings.js";
import { booksRepoDir } from "./paths.js";
import type { HeadSpec } from "./pinnedHead.js";
import {
	type MergeIds,
	type MergeRead,
	readMergeFacts,
} from "./reopenReads.js";
import {
	BackgroundCounts,
	type CountAnswer,
} from "./rereview/backgroundCounts.js";
import { RereviewCache } from "./rereview/cache.js";
import {
	answerRereview,
	carryingEarlier,
	type EarlierPatchset,
	interdiffBlobName,
	interdiffFileContext,
	interdiffFileFacts,
	interdiffFileHunks,
	rereviewKey,
	type SincePatchset,
	type TargetSnapshot,
	type Traced,
	traceRereview,
} from "./rereview/engine.js";
import { CommitCounter, checkOid, commitsSince } from "./rereview/shape.js";
import {
	DeadMoveError,
	failedInput,
	InvalidPlacementError,
	legacyMoves,
	MoveCapError,
	type PlacedThread,
	placeAgentThreads,
	ThreadPlacer,
	UnknownMoveThreadError,
	waitingInput,
} from "./rereview/threads.js";
import { buildReviewView } from "./review/coverage.js";
import { isSlug } from "./review/events.js";
import {
	clusterStates,
	type PatchsetRecord,
	type ProgressState,
} from "./review/fold.js";
import { RefStore } from "./review/refStore.js";
import {
	type LayoutAuthor,
	type PatchsetStart,
	prKey,
	progressRef,
	ReadOnlyPatchsetError,
	ReviewService,
	StaleSnapshotError,
} from "./review/reviews.js";
import {
	copySeen,
	readSeen,
	recordSeen,
	type Seen,
	seenSettled,
} from "./seen.js";
import { slugify } from "./slug.js";
import { ThreadCodeSource } from "./threadCode.js";
import {
	deleteThreadComment,
	editComment,
	openerRestId,
	type PostedRecord,
	replyToThread,
	setResolved,
	type ThreadNodes,
	type ThreadWriteTarget,
	writesOff,
} from "./threadWrites.js";
import { tracer } from "./trace.js";
import { treePath } from "./treePath.js";
import { type LinkFacts, type Read, resolveLinks } from "./triage/links.js";
import type { AsksPoster } from "./triage/post.js";
import { NotAskedError, ReviewTriage, type TriageAt } from "./triage/review.js";
import type { QueueState, RunFacts } from "./triage/runState.js";
import { readChecks, readComments, treeReads } from "./triage/sourceReads.js";
import type { SourceContext } from "./triage/sources.js";
import { TriageStore } from "./triage/store.js";
import {
	finishVerdict,
	mapVerdict,
	ruleOf,
	sinceOf,
	sinceTarget,
	submitVerdict,
	type VerdictRecord,
	type VerdictTarget,
} from "./verdict.js";
import { ViewerCache } from "./viewerCache.js";

/** Reads kept for pages still showing them (see Session.threads). */
/**
 * How long a reply GitHub's GraphQL doesn't list yet is carried onto new
 * reads and writes' re-reads (ThreadWriteTarget.carry): GraphQL's lag after
 * a REST write is seconds; a reply deleted on GitHub meanwhile shows no
 * longer than this.
 */
const CARRY_MS = 120_000;

const KEPT_READS = 3;

/**
 * How long after the open the first read may still take over GitHub's
 * part read while the review opened (EarlyRead): the page asks at once,
 * and a page opened later (a link printed by `crb <pr>`) reads anew.
 */
const EARLY_READ_MS = 10_000;

/**
 * How young the open's read of the PR's head must be to answer the page's
 * first head check (`GET /head`, checkHead's reuseOpen): the page asks
 * right after `crb <pr>` opened the review (about a second later with a
 * warm clone), which would repeat the
 * open's read. A third of the page's own 30 s staleTime for the head, so
 * that answer is never staler than what the page takes from a check
 * anyway; an open that cloned (often longer) asks again. Only the first
 * check: a reload after a push always asks, and so does an agent's turn.
 */
export const HEAD_REUSE_MS = 10_000;

/**
 * The clock HEAD_REUSE_MS is judged by (the open's read and the first
 * check): Date.now, a seam tests hold still so whether the first check
 * reuses never depends on how long the machine took to get there (CAR-577).
 */
export const headReuseClock = { now: (): number => Date.now() };

/** commentLeft for one snapshot: asked of GitHub, then known. */
interface CommentLeft {
	/** The snapshot's base and head. */
	key: string;
	left: Promise<boolean>;
	known?: boolean;
	/** When the compare failed (ms): asked again after COMMENT_LEFT_RETRY_MS. */
	failedAt?: number;
}

/** How long a failed compare stands before commentLeft asks again. */
const COMMENT_LEFT_RETRY_MS = 30_000;
/**
 * How long a commit an agent's file snapshot couldn't fetch is taken as gone
 * (CAR-53): its follow-ups answer at once with the notice, not after the
 * fetch's timeout each time; a later one tries again.
 */
const UNFETCHABLE_MS = 5 * 60_000;

/** The write queue new threads share (one PR's: one at a time). */
const NEW_THREADS = "new-threads";
/** A new thread's answer made whole once its id is known (Session.startThread). */
type Link = (answer: NewThreadAnswer) => Promise<NewThreadAnswer>;
/** The write queue verdicts share (one PR's: one at a time). */
const VERDICTS = "verdicts";
/** The merge banner's writes, one at a time (CAR-454). */
const MERGES = "merges";

/**
 * How long a merge read is trusted for a merge without reading GitHub
 * again first (CAR-598): the first click's check reads it at most
 * MERGE_ARM_MS before the confirm, so a merge from the banner always
 * finds one this recent; older (a page left open), it reads first.
 */
export const MERGE_FACTS_TRUST_MS = 60_000;

/** A merge read that answered: its facts, GitHub's ids and answer, when it started. */
interface MergeKnown {
	facts: MergeFacts;
	ids: MergeIds;
	read: MergeRead;
	at: number;
}

/** A merge read's answer: the banner's facts, and what a merge can go on. */
interface MergeReadAnswer {
	facts: MergeFacts;
	known: MergeKnown | null;
}

/** A read of what blocks the merge (Session.verdict). */
interface VerdictReadState {
	facts: Promise<VerdictFacts>;
	/** When it started, and came in (ms); null while under way. */
	started: number;
	ended: number | null;
}

/** A read of the overview that is no longer kept (HTTP 410). */
export class UnknownReadError extends Error {}

/** The session has closed (crb shutting down): HTTP 503. */
export class SessionClosedError extends Error {}

/**
 * Test hook: awaited by every placement job once it has taken its
 * threads, before it traces them, so a test can hold a job provably running
 * (CAR-233). Null outside tests.
 */
export const placingHooks: {
	afterRead:
		| ((job: { revision: string; readId: string }) => Promise<void>)
		| null;
	/**
	 * Test hook (POST /api/_test/placing): every placement job fails with a
	 * GitError of this message once it has read its threads. Null: none.
	 */
	fail: string | null;
} = {
	afterRead: null,
	fail: null,
};

/**
 * How long a failed placement job's error is answered again before an ask
 * starts a new job (CAR-271): a page asking again and again reruns the
 * job (git work) at most this often, per target and read.
 */
export const PLACING_FAILURE_KEPT_MS = 30_000;

/** crb --head and the hidden dev options (--as-of, --viewer). */
export interface SessionOptions {
	/**
	 * Show the PR as of this cutoff (canonical ISO, see parseAsOf): head and
	 * base as they were, overview filtered to it, its own review.
	 */
	asOf?: string;
	/** The GitHub login treated as "you" on the overview, in place of the gh login. */
	viewer?: string;
	/**
	 * Pin the snapshot's head on this commit (resolved once, at open): the
	 * three-dot diff of the current base branch and it, in a review of its
	 * own. Everything else stays live. Not with `asOf`.
	 */
	head?: HeadSpec;
	/** The server's gh login (one for every open); none: read it now. */
	viewers?: ViewerCache;
	/**
	 * The first head check answers from the open's read when it is younger
	 * than HEAD_REUSE_MS (the server's opens: a page loads right after).
	 */
	reuseOpenHead?: boolean;
	/**
	 * Opened with no reviewer looking (the queue of analyses): the head isn't
	 * noted as seen (seen.ts) until they come (Session.noteSeen).
	 */
	unattended?: boolean;
	/**
	 * Open this review of the PR (an earlier one a Reset to preset left
	 * behind, CAR-334), read-only.
	 */
	review?: string;
	/** What the server's queue of analyses says of the PR (triage/queue.ts). */
	triageState?: (pr: PrRef) => QueueState | null;
}

/** Comparison endpoints: merge-base(origin/<base>, head) → head. */
interface Endpoints {
	mergeBase: string;
	head: string;
}

/**
 * The cache key of the trace `since` → `target` under these earlier patch
 * sets: keyed by those the trace walks, the ones holding a human state
 * (CAR-418); one gaining one is another key.
 */
const traceKey = (
	since: PatchsetRecord,
	target: Snapshot,
	earlier: readonly EarlierPatchset[],
) =>
	rereviewKey(
		since.revision,
		target.revision,
		carryingEarlier(earlier).map((p) => `${p.number}@${p.revision}`),
	);

/** The progress and earlier patch sets a since answer reads (Session.#walkOf). */
interface SinceWalk {
	progress: ProgressState;
	earlier: EarlierPatchset[];
}

/**
 * The engine's work for one comparison (`Session.rereview`), started on
 * the first ask and never waited for: the answer says `pending` until
 * `done`, and a failure is reported once and the job forgotten.
 */
interface RereviewJob {
	done: { target: Snapshot; traced: Traced } | null;
	error: Error | null;
	/** When it failed (Date.now()): its error is answered until PLACING_FAILURE_KEPT_MS later. */
	failedAt?: number;
	settled: Promise<void>;
	/** The key of a retrace for marks newer than `done`'s trace, written into it when it settles (CAR-418). */
	refreshing?: string;
}

/**
 * Thread placement into one snapshot for one read (`Session.placements`):
 * git's part, started on the first ask and never waited for.
 */
interface PlacingJob {
	/**
	 * The unresolved threads' inputs as soon as they are in (those on the
	 * old side once their GitHub hunk is, CAR-8); the resolved ones'
	 * joined after (`complete`), so they never hold the others up.
	 */
	done: { target: Snapshot; inputs: ThreadInput[]; complete: boolean } | null;
	error: Error | null;
	/** When it failed (Date.now()): its error is answered until PLACING_FAILURE_KEPT_MS later. */
	failedAt?: number;
	/**
	 * Placing the resolved threads failed (why): the page shows them where
	 * made; the agent's `review` says so per thread (CAR-182).
	 */
	resolvedFailed?: string;
	settled: Promise<void>;
	/**
	 * Started before a thread on another commit joined the read (CAR-233):
	 * its answer lacks it, so it is filed nowhere; the next ask starts anew.
	 */
	stale?: boolean;
}

/**
 * Why a PR's review can't be opened: it couldn't be read (an earlier review
 * of another PR, or one with nothing started). A merged or closed PR is
 * never a reason (CAR-527).
 */
export function refusal(
	meta: Pick<PrMeta, "owner" | "repo" | "number">,
): string {
	return `Could not open the review of PR ${meta.owner}/${meta.repo}#${meta.number}`;
}

/** How long viewing a commit waits to be told whether it is the PR's. */
const COMMIT_WAIT_MS = 5_000;
/** How long that check may take in all (a slow fetch of the PR's new head). */
const COMMIT_CHECK_MS = 60_000;
/** How long an answer that may change (unknown, the newest push) is kept. */
const COMMIT_TOLD_MS = 30_000;

/** The artifacts view's snapshots kept for the Files routes (Session.#artifactSnapshots). */
const ARTIFACT_SNAPSHOTS_KEPT = 8;

/** The PR a preset is applied to, as its triage's sources are looked up in it. */
const presetOf = ({ owner, repo, number, url, headOid }: PrMeta) => ({
	ref: { owner, repo, number },
	url,
	head: headOid,
});

/** How old a read of GitHub an analysis's sources may be checked against. */
const SOURCE_READ_MS = 30_000;

/** A session that writes no artifacts: as of a cutoff, or as someone else (HTTP 404 no-artifacts). */
export class NoArtifactsError extends Error {
	constructor() {
		super(
			"No artifacts here: this review is as of a past moment or as someone else",
		);
	}
}

/**
 * One reviewer's review of one PR, as served by `crb`. The snapshot is the
 * reviewer's patch set once they started one, else the PR's head; it only
 * moves on an explicit refresh, and never off a started patch set.
 */
export class Session {
	#meta: PrMeta;
	#snapshot: Snapshot;
	#patchset: number | null;
	/** The reviewer's patch sets as last folded (info().patchsets). */
	#patchsets: PatchsetRecord[];
	/** The PR's head on the previous open of this review here; null on the first. */
	readonly #lastSeen: Seen | null;
	/** The head of this open is noted as seen (noteSeen). */
	#seenNoted = false;
	/**
	 * Earlier patch sets' snapshots, rebuilt from their pins on request
	 * (reviewAt), and heads viewed, by snapshot id: their hunks and context
	 * serve like the current one's. Few per reviewer, so never evicted: a
	 * head only the triage reads isn't kept here (#triaged).
	 */
	readonly #snapshots = new Map<string, Snapshot>();
	/**
	 * Each patch set's commits over its merge base (info().patchsets'
	 * `commits`), by "<merge base> <head>": counted in the background on
	 * the first ask, null until known, retried with a backoff, and a
	 * failure for good after a few tries (BackgroundCounts).
	 */
	readonly #commitCounts = new BackgroundCounts((key) => {
		const [mergeBase = "", head = ""] = key.split(" ");
		this.#counter ??= new CommitCounter(this.repo, this.#stop.signal);
		return this.#counter.count(mergeBase, head);
	});
	/** Batches the counts asked together into one git (CAR-320). */
	#counter: CommitCounter | undefined;
	/** Order of PR metadata requests, by start; see #setMeta. */
	#metaSeq = 0;
	#metaSeqApplied = 0;
	/**
	 * When the open read the PR's head, until the page's first head check
	 * or a Refresh (checkHead's reuseOpen; opens through the server only).
	 */
	#openHeadAt: number | null = null;
	/**
	 * GitHub's part of the first read, started while the review opened
	 * (CAR-459), and until when a read may take it over; null once taken
	 * or dropped.
	 */
	#early: { read: EarlyRead; until: number } | null = null;
	/** Early reads dropped and still running: close() waits for them. */
	readonly #droppedEarly = new Set<Promise<void>>();
	/** Thread code from the clone; a Refresh retries what failed. */
	readonly #threadCode: ThreadCodeSource;
	/** Reads of GitHub, oldest first; see overview(). */
	#reads: OverviewRead[] = [];
	/** Why the last overview read failed, until one succeeds (the triage's source links). */
	#overviewFailure: string | null = null;
	/** Every read not settled yet, kept or not: close() stops them all. */
	readonly #live = new Set<OverviewRead>();
	/** The read overview() last served the page (its route): never pushed out by newer reads. */
	#served: OverviewRead | null = null;
	/** Reads a Refresh replaced: their threads still serve, their overview not. */
	readonly #superseded = new WeakSet<OverviewRead>();
	/** Serializes everything that writes or swaps the snapshot. */
	#queue: Promise<unknown> = Promise.resolve();
	/** Orders thread writes' re-reads (OverviewRead.applyWrite). */
	#writeSeq = 0;
	/** Each thread's writes, one at a time (#threadExclusive). */
	readonly #threadWrites = new Map<string, Promise<void>>();
	/** Writes' follow-up re-reads, off the request path (CAR-419). */
	readonly #writeFollowUps = new Set<Promise<void>>();
	/**
	 * Replies GitHub's GraphQL may not list yet, by their node id
	 * (ThreadWriteTarget.carry): reads started from now on and writes'
	 * re-reads get them, until a re-read lists them or `until` (ms) passes.
	 */
	readonly #carried = new Map<
		string,
		{ id: string; edit: (nodes: ThreadNodes) => ThreadNodes; until: number }
	>();
	/**
	 * Replies this session posted, by the client's id for each: a resend
	 * (while the first attempt runs, or after a reload) finds it here.
	 */
	readonly #posted = new Map<string, PostedRecord>();
	/** Client ids whose last attempt failed with its outcome unknown. */
	readonly #inDoubt = new Set<string>();
	/** Just-posted threads being found, by client id (CAR-603). */
	readonly #identifying = new Map<string, Promise<NewThreadAnswer>>();
	/** Comments this session deleted (GraphQL may list them a while yet). */
	readonly #deletedComments = new Set<string>();
	/** Threads this session started, by the client's id for each. */
	readonly #started = new Map<string, StartedRecord>();
	/** commentLeft for one snapshot (its base and head): asked, then known. */
	#commentLeft: CommentLeft | null = null;
	/** The last read of what blocks the merge (verdict()); a Refresh drops it. */
	#verdictRead: VerdictReadState | null = null;
	/** Verdicts this session sent, by the client's id for each. */
	readonly #verdicts = new Map<string, VerdictRecord>();
	/** When this server first tried to post each verdict, by client id (ms). */
	readonly #verdictAttempts = new Map<string, number>();
	/** The PR's head on GitHub as last checked (info().head). */
	#head: SessionInfo["head"];
	/** The headKey of the meta #head was made for (closedHead checks it). */
	#headFor: string | null = null;
	/** The base branch name the snapshot was compared against (the triple's third). */
	#snapshotBase: string;
	/** Merge bases by (head, base oid, base branch): one fetch per triple (#noteHead). */
	readonly #fetchedHeads = new Map<string, Promise<{ mergeBase: string }>>();
	/** The engine's state-free results, in memory and on disk. */
	readonly #cache = new RereviewCache<Traced>();
	/** Comparisons being traced, by cache key (one computation per key). */
	readonly #tracing = new Map<string, Promise<Traced>>();
	/** Background engine jobs, by `${from}:${toHead}` (rereview). */
	readonly #jobs = new Map<string, RereviewJob>();
	/** Snapshots of viewed heads being built, by snapshot id. */
	readonly #building = new Map<string, Promise<Snapshot>>();
	/** Thread placement's git work, cached by OIDs. */
	readonly #placer: ThreadPlacer;
	/** Placement jobs, by `${target}|${readId}` (placements). */
	readonly #placing = new Map<string, PlacingJob>();
	/** Placement jobs placeAgain left running (stale): close waits for them. */
	readonly #retiredPlacing = new Set<PlacingJob>();
	/** The gh login's GitHub avatar, as read at open; "" when unknown. */
	#viewerAvatarUrl = "";
	/** The gh login as GitHub spells it, as read at open. */
	#viewerLogin = "";
	/** Converting the reviewer's old-format marks (#convertOldMarks): close waits for it. */
	#conversion: Promise<void> = Promise.resolve();
	/** Compacting the review's refs once its PR is over (#compact): close waits for it. */
	#compaction: Promise<void> = Promise.resolve();

	private constructor(
		private readonly repo: string,
		private readonly viewer: string,
		private readonly reviewId: string,
		private readonly reviews: ReviewService,
		meta: PrMeta,
		snapshot: Snapshot,
		progress: ProgressState,
		lastSeen: Seen | null,
		private readonly options: SessionOptions,
		/** The commit `options.head` named; null without one. */
		private readonly pinned: string | null,
		head: SessionInfo["head"],
	) {
		this.#meta = meta;
		this.#snapshot = snapshot;
		// The fold reads old-format marks through this session's snapshots.
		reviews.setSnapshotSource((record) => this.#snapshotOf(record));
		this.#patchset = progress.patchset?.number ?? null;
		this.#patchsets = progress.patchsets;
		this.#lastSeen = lastSeen;
		this.#head = head;
		this.#headFor = head ? Session.headKey(meta) : null;
		this.#snapshotBase = progress.patchset?.baseBranch ?? meta.baseBranch;
		if (head) this.#fetched(meta, head.mergeBase);
		this.#threadCode = new ThreadCodeSource(repo);
		this.#placer = new ThreadPlacer(repo, this.#threadCode);
		// The reviewer's private ref: agent threads and every thread move
		// (CAR-139), opened whether or not there is an agent host.
		this.#threadStore = new AgentThreadStore(
			new RefStore(repo),
			reviewId,
			viewer,
		);
		// The reviewer's private glossary (CAR-335): none where there is no
		// agent either (as of a cutoff, as someone else).
		this.#glossary =
			this.writes() === "on"
				? new ReviewGlossary(
						new GlossaryStore(new RefStore(repo), reviewId, viewer),
						// The user's books (CAR-377): one store per process, every review's.
						booksAt(booksRepoDir()),
						viewer,
					)
				: null;
		// The reviewer's split into chapters (CAR-34): none where there is no
		// glossary (as of a cutoff, as someone else, an earlier review).
		this.#chapters =
			this.writes() === "on"
				? this.#makeChapters(repo, reviewId, viewer)
				: null;
		// The reviewer's artifacts (CAR-438), attached by them or their agent:
		// none where there is no glossary either.
		this.#artifactStore =
			this.writes() === "on"
				? new ArtifactStore(new RefStore(repo), reviewId, viewer)
				: null;
		// The reviewer's triage (CAR-604): none where there is no glossary.
		this.#triage =
			this.writes() === "on"
				? new ReviewTriage({
						store: new TriageStore(new RefStore(repo), reviewId, viewer),
						slug: viewer,
						pinned,
						at: () => this.#triageAt(),
						follow: () => this.#followHead(),
						ended: () =>
							pinned || this.#meta.state === "OPEN" ? null : this.#meta.headOid,
						patchset: (head, base) => {
							const at = this.#patchsets.filter((p) => p.head === head);
							const exact = at.findLast((p) => p.mergeBase === base);
							return (exact ?? at.at(-1))?.number ?? null;
						},
						links: (sources) => this.triageLinks(sources),
						sources: (at) => this.#triageSources(at),
						run: (message) => this.#triageRun(message),
						question: (message) => this.#questionThread(message),
						queue: () => options.triageState?.(this.#meta) ?? null,
						poster: this.#asksPoster(),
						filesAt: (head) => this.#filesAt(head),
						prepare: (head, clientId) => this.#askToPrepare(head, clientId),
						changed: () => this.#presetChanged(),
					})
				: null;
		this.#agent = this.writes() === "on" ? this.#makeAgent() : null;
		Session.#open.add(this);
		Session.#unsettled.add(this);
	}

	/** The reviewer's artifacts ref's store; none as of a cutoff or as --viewer someone else. */
	readonly #artifactStore: ArtifactStore | null;

	get artifactStore(): ArtifactStore | null {
		return this.#artifactStore;
	}

	/** The reviewer's glossary ref's store; none as of a cutoff or as --viewer someone else. */
	readonly #glossary: ReviewGlossary | null;

	get glossary(): ReviewGlossary | null {
		return this.#glossary;
	}

	/** The reviewer's chapters; none where there is no glossary. */
	readonly #chapters: ReviewChapters | null;

	get chapters(): ReviewChapters | null {
		return this.#chapters;
	}

	/** The reviewer's triage; none where there is no glossary. */
	readonly #triage: ReviewTriage | null;

	get triage(): ReviewTriage | null {
		return this.#triage;
	}

	/**
	 * The snapshot the triage was last on, for while a newer head's isn't
	 * made. One made for the triage alone is only here, so the next push lets
	 * it go; whoever else asks for it has it kept (#snapshotOn).
	 */
	#triaged: Snapshot | null = null;
	/** The files at the head an ended PR's evidence opens at (#filesAt), until when (ms). */
	#evidence: {
		key: string;
		until: number;
		files: Promise<Snapshot["files"] | null>;
	} | null = null;
	/** The head snapshot that couldn't be made, by its id, and until when it isn't tried again (ms). */
	#unfollowed: { id: string; until: number } | null = null;

	/**
	 * What the triage is of (TriageSource.at): the PR's head as last fetched
	 * (`#head`, only set once its commits and merge base are here), read
	 * from a snapshot beside the review's own, which stays on its patch set.
	 * With no such head (the PR is over, a pinned view), the review's.
	 */
	#triageAt(): Snapshot {
		const head = this.#head;
		if (!head) return this.#snapshot;
		const id = snapshotId(head.mergeBase, head.oid);
		const kept =
			this.#snapshot.revision === id ? this.#snapshot : this.#snapshots.get(id);
		if (kept) this.#triaged = kept;
		return this.#triaged ?? this.#snapshot;
	}

	/**
	 * Makes that head's snapshot when the triage is read or written, and
	 * only then: a page that never looks at it pays for none. One that
	 * can't be made leaves the triage on what it has (#triageAt).
	 */
	async #followHead(): Promise<void> {
		const head = this.#head;
		if (!head) return;
		const { oid, mergeBase } = head;
		const id = snapshotId(mergeBase, oid);
		if (this.#triageAt().revision === id) return;
		const failed = this.#unfollowed;
		if (failed?.id === id && Date.now() < failed.until) return;
		try {
			const made = await this.#built(mergeBase, oid);
			// Another push may have come, and its diff be ready first.
			const now = this.#head;
			const wanted = now && snapshotId(now.mergeBase, now.oid);
			if (wanted === id || this.#triaged?.revision !== wanted) {
				this.#triaged = made;
			}
		} catch (error) {
			if (this.closed) return;
			this.#unfollowed = { id, until: Date.now() + UNFETCHABLE_MS };
			console.warn(
				`crb: the triage stays on an earlier push: ${oneError(error)}`,
			);
		}
	}

	/**
	 * The files Files changed shows at `head` (TriageSource.filesAt): its
	 * patch set's, or the head's as it is viewed (#headSnapshot: against the
	 * base GitHub recorded once the PR is over; with none, against the base
	 * branch, so none once that took it in); null when they can't be read,
	 * tried again after a while. Asked at every read of an ended
	 * PR's triage, so looked up once while GitHub's head and base stand.
	 */
	#filesAt(head: string): Promise<Snapshot["files"] | null> {
		const key = `${head} ${Session.headKey(this.#meta)}`;
		const known = this.#evidence;
		if (known?.key === key && Date.now() < known.until) return known.files;
		const record = this.#patchsets.findLast((p) => p.head === head);
		const entry = {
			key,
			until: Number.POSITIVE_INFINITY,
			files: (record
				? this.#snapshotOf(record)
				: this.#headSnapshot(checkOid(head))
			).then(
				(snapshot): Snapshot["files"] | null => snapshot.files,
				(error: unknown) => {
					entry.until = Date.now() + UNFETCHABLE_MS;
					console.warn(
						`crb: the files of a triage's evidence weren't read: ${oneError(error)}`,
					);
					return null;
				},
			),
		};
		this.#evidence = entry;
		return entry.files;
	}

	/**
	 * The review at `head` and `base`, as an analysis's sources are looked
	 * up in it (triage/sources.ts). GitHub's texts are at most
	 * SOURCE_READ_MS old: the agent may cite a comment just posted.
	 */
	#triageSources({ head, base, files }: TriageAt): SourceContext {
		const signal = this.#stop.signal;
		return {
			...treeReads(this.repo, head, signal),
			head,
			base,
			files,
			artifacts: () => this.#artifactVersions(),
			checks: () => readChecks(this.#ref(), head, signal),
			description: async () => (await this.overview(SOURCE_READ_MS)).body,
			comments: () => {
				const read = this.#agentGithub(SOURCE_READ_MS).then((g) => g.read);
				return readComments(this.#ref(), read, signal);
			},
		};
	}

	/**
	 * What the latest read of the PR holds for the sources the page can't
	 * resolve (triage/links.ts). Never waits for GitHub: a part not read
	 * yet is pending, and the page asks again.
	 */
	async triageLinks(
		sources: readonly Source[],
	): Promise<Record<string, SourceLink>> {
		const live = this.#reads.filter((r) => !this.#superseded.has(r));
		// Any finished read, a superseded one too: its parts stand in (stale)
		// for those a newer read hasn't brought yet.
		const done = this.#reads.some((r) => r.ended !== null);
		const pending: Read<never> = { state: "pending" };
		const none: LinkFacts = {
			overview: pending,
			timeline: pending,
			threads: pending,
		};
		// Only a part that is in: a turn of the timer lets an answered
		// promise's chain finish, and no more.
		const peek = <T, U>(
			promise: Promise<T>,
			use: (value: T) => U,
		): Promise<Read<U>> =>
			Promise.race([
				promise.then(
					(value): Read<U> => ({ state: "ready", value: use(value) }),
					(error: unknown): Read<U> => ({
						state: "failed",
						reason: oneError(error),
					}),
				),
				new Promise<Read<U>>((r) => setTimeout(() => r(pending), 0)),
			]);
		if (!done) {
			// Nothing finished: a read under way is waited for by the page's
			// next ask; a failed one says why; none at all is started now
			// (and not waited for: this answers pending).
			if (!live.some((r) => r.ended === null)) {
				if (this.#overviewFailure !== null) {
					const failed = {
						state: "failed",
						reason: this.#overviewFailure,
					} as const;
					return resolveLinks(sources, {
						overview: failed,
						timeline: failed,
						threads: failed,
					});
				}
				if (!this.closed) {
					this.#pickRead(Number.POSITIVE_INFINITY).overview.catch(() => {});
				}
			}
			return resolveLinks(sources, none);
		}
		// Each part from the newest read that has it: a Refresh's read
		// brings its threads and timeline late, and the chips keep what the
		// last one found (marked stale, so the page asks again) until then.
		// A part that failed in the newest read says failed.
		const reads = [...this.#reads].reverse();
		const newest = reads[0];
		const pick = async <T, U>(
			get: (r: OverviewRead) => Promise<T>,
			use: (value: T) => U,
		): Promise<Read<U>> => {
			// Newest first, and no further than the first that answers.
			for (const r of reads) {
				const p = await peek(get(r), use);
				if (p.state === "ready") {
					return r === newest ? p : { ...p, stale: true };
				}
				if (p.state === "failed" && r === newest) return p;
			}
			return pending;
		};
		const facts: LinkFacts = {
			overview: await pick(
				(r) => r.overview,
				(o) => ({ checks: o.checks, bodyHtml: o.bodyHtml }),
			),
			timeline: await pick(
				(r) => r.timeline,
				(t) =>
					t.events.flatMap((e) =>
						e.kind === "review"
							? e.items.flatMap((i) => [
									...(i.id
										? [
												{
													id: i.id,
													...(i.kind === "comment"
														? { threadId: i.threadId }
														: {}),
												},
											]
										: []),
									// A textless COMMENTED review has no item of its own:
									// its id finds the thread of its comment.
									...(i.kind === "comment" && i.review
										? [{ id: i.review, threadId: i.threadId }]
										: []),
								])
							: [],
					),
			),
			threads: await pick(
				(r) => r.threads("summary"),
				(t) => t.threads.map((x) => x.id),
			),
		};
		return resolveLinks(sources, facts);
	}

	/** The conversation that holds the question `message`; null when none does. */
	async #questionThread(message: string): Promise<AgentThread | null> {
		const threads = await this.#threadStore.read();
		return (
			threads.find((t) => t.messages.some((m) => m.id === message)) ?? null
		);
	}

	/** Whether the reviewer asked anything here from `since` (ms) on, beside the question `message`. */
	async askedSince(since: number, message: string): Promise<boolean> {
		const threads = await this.#threadStore.read();
		return threads.some((t) =>
			t.messages.some(
				(m) =>
					m.by === "human" && m.id !== message && Date.parse(m.at) >= since,
			),
		);
	}

	/** The tip of the reviewer's progress ref, "" with none: every mark moves it. */
	async progressTip(): Promise<string> {
		const ref = progressRef(this.reviewId, this.viewer);
		return (await new RefStore(this.repo).tip(ref)) ?? "";
	}

	/** What a triage's asks post through: the reviewer's verdicts (triage/post.ts). */
	#asksPoster(): AsksPoster {
		return {
			check: () => {
				if (this.closed) throw new SessionClosedError("The session is closed");
				writesOff({ writes: this.writes() });
			},
			over: () => this.#meta.state !== "OPEN",
			pr: () => this.#ref(),
			viewer: this.viewer,
			// Read at the open, after the triage is made.
			login: () => this.#viewerLogin,
			send: (req, beforePost, handoff) =>
				this.submitVerdict(req, handoff, beforePost),
			holdKeeps: () => holdKeeps(this.#ref()),
			reviews: async () => {
				if (this.closed) throw new SessionClosedError("The session is closed");
				return fetchReviews(this.#ref());
			},
			finish: (req, id, reviews, handoff) =>
				this.#mergeAffecting(
					this.#threadExclusive(VERDICTS, async () =>
						finishVerdict(
							{
								// Its commit may be an older push's: nothing is posted on it.
								...this.#verdictTarget(this.#snapshot.head),
								...(handoff ? { handoff } : {}),
							},
							req,
							id,
							reviews,
						),
					),
				),
			found: () => this.#verdictLanded(),
			landed: (clientId) => this.#verdicts.get(clientId)?.answer,
		};
	}

	/**
	 * Asks the reviewer's agent to prepare the review (CAR-604), as a
	 * chapters ask does: on `head`, the one the triage showed, its patch set
	 * started first, as its Comment starts it. With no agent connected the
	 * question waits. The question's id. Asks nothing (NotAskedError) when
	 * that leaves the review on another: the agent would prepare that one.
	 */
	async #askToPrepare(head: string, clientId?: string): Promise<string> {
		if (!this.#agent) throw new Error("This review has no agent");
		// Pushed since the press: its Comment has the review on `head`.
		const on = [this.#triageAt(), this.#snapshot].find((x) => x.head === head);
		if (!on) throw new NotAskedError("The PR moved on");
		const { revision } = await this.#snapshotOn(on.base, head);
		const was = this.#patchset;
		let failed: unknown;
		await this.#startChapters(revision).catch((error) => {
			failed = error;
		});
		// It may have landed before it failed: open pages read them again.
		if (this.#patchset !== was) this.#agent.patchsetStarted();
		if (this.#snapshot.revision !== revision) {
			const of = this.#patchsets.find((p) => p.revision === revision);
			throw new NotAskedError(
				of
					? `Patch set ${of.number} is read-only, as patch set ${this.#patchset} is the latest`
					: `This push's patch set couldn't be started: ${oneError(failed)}`,
				of !== undefined && of.number !== this.#patchset,
			);
		}
		const { prepPrompt } = await readOverviewSettings();
		const { message } = await this.#agent.askReview(prepPrompt, {
			...(clientId === undefined ? {} : { clientId: `prep.${clientId}` }),
		});
		return message;
	}

	/** That conversation, and who answers it (triage/runState.ts). */
	async #triageRun(message: string): Promise<RunFacts> {
		const [thread, status] = await Promise.all([
			this.#questionThread(message),
			this.#agent?.status(),
		]);
		return {
			thread,
			// An invited session that went away takes nothing until it is back.
			connected: status?.connected === true && status.state !== "away",
			...(status?.answering ? { answering: status.answering.thread } : {}),
			// Only the agent's own failure: `error` holds config problems too.
			...(status?.state === "error"
				? {
						failed: {
							error: status.error ?? "The agent failed",
							at: status.errorAt ?? status.since,
						},
					}
				: {}),
		};
	}

	#makeChapters(
		repo: string,
		reviewId: string,
		viewer: string,
	): ReviewChapters {
		return new ReviewChapters({
			store: new ChaptersStore(new RefStore(repo), reviewId, viewer),
			slug: viewer,
			head: () => ({
				revision: this.#snapshot.revision,
				commit: this.#snapshot.head,
				patchset:
					this.#patchsets.find((p) => p.revision === this.#snapshot.revision)
						?.number ?? null,
			}),
			view: async () => {
				const [{ head, view }, { prHead }] = await Promise.all([
					this.coverage(),
					this.agentPatchsets(),
				]);
				return { commit: head, view, newer: prHead.newer };
			},
			patchsets: async () => (await this.#progress()).patchsets,
			start: (revision) => this.#startChapters(revision),
			rows: async (record) => diffRows((await this.#snapshotOf(record)).files),
			// The engine's trace alone (cached per pair): no marks are needed.
			maps: async (from, to) => {
				const traced = await this.#traced(from, await this.#snapshotOf(to));
				return traced.interdiff.status === "available"
					? traced.layoutMaps
					: null;
			},
			// Kept (#snapshots), so rows and maps find it by its id.
			viewed: async (oid) => {
				const snapshot = await this.#headSnapshot(oid);
				return { revision: snapshot.revision, commit: snapshot.head };
			},
		});
	}

	/**
	 * Makes the snapshot `revision` a patch set when it is none, as a first
	 * mark does (#writeOn): a chapters write that stores starts it (CAR-34).
	 * True when this call started it.
	 */
	async #startChapters(revision: string): Promise<boolean> {
		let started = false;
		await this.#writeOn(revision, async (snapshot, start) => {
			if (!start) return this.#progress();
			started = true;
			return this.reviews.ensurePatchset(
				this.reviewId,
				this.viewer,
				snapshot,
				start,
			);
		});
		return started;
	}

	/**
	 * Starts the snapshot `revision`'s patch set when it is none yet, as a
	 * chapters write does (#startChapters): a chapters ask was sent
	 * (CAR-539, design call 10). True when this call started it, or when
	 * it threw after its start landed (a race #writeOn adopts): either way
	 * the review has a patch set open pages must learn of. Never throws: a
	 * refusal (an earlier review, no chapters here, a revision the review
	 * has moved off) starts nothing.
	 */
	async startPatchset(revision: string): Promise<boolean> {
		if (!this.#chapters) return false;
		try {
			return await this.#startChapters(revision);
		} catch (error) {
			if (
				!(error instanceof WriteRefusedError) &&
				!(error instanceof StaleSnapshotError)
			) {
				console.warn(
					`crb: a chapters ask's patch set wasn't started: ${(error as Error).message}`,
				);
			}
			// The start may have landed before the throw: then it is one.
			try {
				return (await this.#progress()).patchsets.some(
					(p) => p.revision === revision,
				);
			} catch {
				return false;
			}
		}
	}

	/** The reviewer's agent; none as of a cutoff or as --viewer someone else. */
	readonly #agent: AgentHost | null;
	/** The reviewer's agent threads ref's store (the agent host's too). */
	readonly #threadStore: AgentThreadStore;

	get agent(): AgentHost | null {
		return this.#agent;
	}

	#makeAgent(): AgentHost {
		return reviewAgentHost({
			store: this.#threadStore,
			...(this.#glossary ? { glossary: this.#glossary } : {}),
			...(this.#chapters ? { chapters: this.#chapters } : {}),
			...(this.#triage ? { triage: this.#triage } : {}),
			startPatchset: (revision) => this.startPatchset(revision),
			repo: this.repo,
			reviewId: this.reviewId,
			viewer: this.viewer,
			meta: () => this.#meta,
			snapshot: () => this.#snapshot,
			fileSnapshot: (base, head, path) =>
				this.#agentFileSnapshot(base, head, path),
			headMergeBase: (head) => this.#agentHeadBase(head),
			prFacts: async () => {
				const o = await this.overview();
				return { title: o.title, body: o.body };
			},
			code: (anchor) =>
				this.#threadCode.code(
					anchor,
					{
						snapshot: this.#snapshot.base,
						ref: `refs/remotes/origin/${this.#meta.baseBranch}`,
					},
					async () => "",
				),
			threads: async (maxAgeMs) => (await this.#agentGithub(maxAgeMs)).threads,
			threadsAt: async (maxAgeMs) => {
				const { read, threads } = await this.#agentGithub(maxAgeMs);
				return {
					threads,
					at: new Date(read.started).toISOString(),
					readId: read.id,
				};
			},
			placedAtHead: (readId, current) =>
				this.agentPlacedAtHead(readId, current),
			diff: (c) => this.agentDiff(c),
			stack: () => readStack(this.#meta, this.#stop.signal),
			sinceFile: (view) => this.agentSinceFile(view),
			progress: (c) => this.agentProgress(c),
			reviewPatchsets: () => this.agentPatchsets(),
			thread: async (id, maxAgeMs) => {
				const { read, threads } = await this.#agentGithub(maxAgeMs);
				const found = threads.find((t) => t.id === id);
				if (!found) return null;
				// Deleted since the list was read: its comments say so.
				const [c] = (await read.comments([id])).threads;
				return c?.unavailable
					? { ...found, unavailable: c.unavailable }
					: found;
			},
			patchsets: () => this.#patchsets,
			currentHead: () => this.#meta.headOid,
			// As #noteHead decides whether to fetch it.
			fetchesHead: () => !this.pinned && this.#meta.state === "OPEN",
			checkHead: async () => {
				await this.checkHead();
			},
			prAuthor: async () => (await this.overview()).author,
			comments: async (ids, maxAgeMs) => {
				const { read } = await this.#agentGithub(maxAgeMs);
				const out = new Map<string, { author: string; body: string }[]>();
				for (const t of (await read.comments(ids)).threads) {
					if (t.unavailable) continue;
					out.set(
						t.threadId,
						t.comments.map((c) => ({ author: c.author, body: c.body })),
					);
				}
				return out;
			},
			coverage: (target, opts) => this.coverage(target, opts),
			// The head the page offers (spec "MCP", ruling PF12): the session's
			// snapshot, the latest patch set (or the head, before the first).
			layout: {
				clusters: async () => {
					const snapshot = this.#snapshot;
					const view = buildReviewView(
						snapshot,
						await this.#progress([snapshot.revision]),
					);
					return view.files.flatMap((f) => fileClusters(f) ?? []);
				},
				edit: async (path, edit, agent) => {
					await this.editLayout(this.#snapshot.revision, path, edit, {
						by: "ai",
						agent,
					});
				},
			},
			githubThread: async (id, view) => {
				const { read, threads } = await this.#agentGithub();
				const thread = threads.find((t) => t.id === id);
				if (!thread || thread.unavailable === "deleted") return null;
				const [c] = (await read.comments([id])).threads;
				if (c?.unavailable === "deleted") return null;
				const placement = await this.#agentPlacement(id, view, read.id).catch(
					() => undefined,
				);
				return {
					thread,
					comments: c?.comments ?? [],
					openerRestId: openerRestId(read.summaryOf(id)),
					...(placement ? { placement } : {}),
				};
			},
		});
	}

	/**
	 * Thread `id`'s placement on a thread turn's view (its target: a patch
	 * set or a head), by read `readId`: waits for git's part once if it is
	 * still running; undefined when the thread isn't placed there.
	 */
	async #agentPlacement(
		id: string,
		view: AgentView,
		readId: string,
	): Promise<ThreadPlacement | undefined> {
		const to =
			"patchset" in view.target
				? { patchset: view.target.patchset }
				: { head: checkOid(view.right) };
		let answer = await this.placements(to, readId);
		if ("pending" in answer) {
			const key =
				"patchset" in to
					? this.#patchsets.find((p) => p.number === to.patchset)?.revision
					: `head:${to.head}`;
			await this.#placing.get(`${key}|${readId}`)?.settled;
			answer = await this.placements(to, readId);
		}
		if ("pending" in answer) return undefined;
		return answer.threads.find((t) => t.id === id)?.placement;
	}

	/**
	 * The review threads of a read at most `maxAgeMs` old (their summaries,
	 * this session's own writes applied), as the agent joins them; by
	 * default the read the overview serves, of any age.
	 */
	async #agentGithub(maxAgeMs = Number.POSITIVE_INFINITY): Promise<{
		read: OverviewRead;
		threads: ReviewThread[];
	}> {
		if (this.closed) throw new SessionClosedError("The session is closed");
		// A recent or running read is reused (#pickRead): a burst reads once.
		const read = this.#pickRead(maxAgeMs);
		return { read, threads: (await read.threads("summary")).threads };
	}

	/** Sessions not closed yet (closeAll). */
	static readonly #open = new Set<Session>();
	/** Sessions whose close hasn't finished: their writes may still run. */
	static readonly #unsettled = new Set<Session>();
	#closed: Promise<void> | null = null;
	/** Stops the session's own reads (Refresh, head check) on close. */
	readonly #stop = new AbortController();

	/**
	 * Stops its background reads of GitHub and the clone and waits until
	 * nothing of them runs: after this no gh or git starts for it.
	 */
	close(): Promise<void> {
		this.#closed ??= (async () => {
			Session.#open.delete(this);
			for (const read of this.#live) read.abort();
			this.#dropEarly();
			// A Refresh or head check under way: its gh and fetch too.
			this.#stop.abort();
			this.#threadCode.close();
			await Promise.all([
				...[...this.#live].map((r) => r.settled),
				...this.#droppedEarly,
				...[...this.#jobs.values()].map((j) => j.settled),
				...[...this.#placing.values()].map((j) => j.settled),
				...[...this.#retiredPlacing].map((j) => j.settled),
				this.#queue,
				this.#compaction,
				this.#conversion,
				this.writeFollowUps(),
				// Their gh calls (aborted above): none runs once closed.
				this.githubArtifactsIdle(),
				// Its process, checkout and claim.
				this.#agent?.close(),
			]);
			// Then the saves the answers didn't wait for: only now, as a job
			// that ended above may just have started one.
			await Promise.all([this.#cache.settled(), seenSettled(this.id)]);
		})().finally(() => {
			// Closed, but writes it never waited for (a GitHub write, an
			// agent's define or reply) may still run: crb's shutdown still
			// waits for them (writesSettled), until they end.
			void this.#writesSettled().finally(() => Session.#unsettled.delete(this));
		});
		return this.#closed;
	}

	/**
	 * Once the review data writes under way have ended (CAR-601): marks
	 * and every other write of the queue, GitHub writes by thread, the
	 * old marks' conversion, compaction, the seen note, and the agent
	 * threads', glossary's, chapters', triage's and artifacts' stores, and a new
	 * thread's id read with its agent link (CAR-603). Writes started
	 * while it waits are waited for too. crb's shutdown waits for these
	 * whatever else of a close (an agent, a read) it cuts short.
	 */
	async #writesSettled(): Promise<void> {
		for (;;) {
			const queue = this.#queue;
			const threads = [...this.#threadWrites.values()];
			const compaction = this.#compaction;
			const conversion = this.#conversion;
			await Promise.allSettled([
				queue,
				...threads,
				compaction,
				conversion,
				seenSettled(this.id),
				// The stores that keep their own write chains: an agent's
				// define, split, artifact and reply land here, not in #queue.
				this.#threadStore.settled(),
				this.#glossary?.review.settled(),
				this.#chapters?.settled(),
				this.#triage?.settled(),
				this.#artifactStore?.settled(),
				// A just-posted thread's id read, and the agent link after it
				// (CAR-603): cut, the conversation would stay unjoined.
				this.threadsFound(),
			]);
			if (
				queue === this.#queue &&
				compaction === this.#compaction &&
				conversion === this.#conversion &&
				[...this.#threadWrites.values()].every((t) => threads.includes(t))
			) {
				return;
			}
		}
	}

	/** Every session's writes under way, open or closing (#writesSettled). */
	static async writesSettled(): Promise<void> {
		await Promise.all([...Session.#unsettled].map((s) => s.#writesSettled()));
	}

	/** Closes every open session (crb's shutdown; test fixtures' cleanup). */
	static async closeAll(): Promise<void> {
		await Promise.all([...Session.#open].map((s) => s.close()));
	}

	/**
	 * Opens the PR's review. `progress` gets one line per slow startup step
	 * (crb prints them to stderr).
	 */
	static async open(
		arg: string,
		cwd: string,
		progress: (message: string) => void = () => {},
		options: SessionOptions = {},
	): Promise<Session> {
		if (options.asOf && options.head) {
			throw new Error("--head can't be combined with --as-of");
		}
		// Opt-in ($CRB_TRACE_DIR): the open, with its slow steps under it.
		const traced = tracer();
		if (!traced.enabled) {
			return Session.openReview(arg, cwd, progress, options);
		}
		const span = traced.start("crb: open review");
		try {
			return await traced.run(span, () =>
				Session.openReview(arg, cwd, progress, options),
			);
		} catch (error) {
			span.end(undefined, (error as Error).message);
			throw error;
		} finally {
			span.end();
		}
	}

	// TS-private statics, not `static #…`: V8 in Node 24 reads a static
	// private method back wrong from Node's compile cache (cli.ts) in a
	// class with this many private names: the next start crashes
	// ("Receiver must be class #…", or a segfault). Lint forbids them
	// (biome-plugins/no-static-private-method.grit).
	private static async openReview(
		arg: string,
		cwd: string,
		progress: (message: string) => void,
		options: SessionOptions,
	): Promise<Session> {
		// No `gh auth status` first: a logged-out gh fails the first call
		// below as "not logged in" all the same (runGh), and that check was
		// 0.7 s before anything else on a real open.
		const ref = await resolvePrRef(arg, cwd);
		// The PR's refs are fetched beside GitHub's lookup, against a
		// guessed base (CAR-416): fetchPr uses the fetch when the guess was
		// right, and fetches again itself when it wasn't.
		// The PR's review negotiates with its patch set heads (CAR-416).
		const findReview = (path: string) =>
			new ReviewService(new RefStore(path)).findReview(ref);
		const prefetch = prefetchPr(ref.owner, ref.repo, ref.number, {
			review: findReview,
		}).catch(() => null);
		// The login is the server's (ViewerCache), read only when it has none.
		const viewerRead = (options.viewers ?? new ViewerCache()).me();
		// GitHub's part of the page's first read needs neither the clone nor
		// the fetch: it starts now, beside them (CAR-459), where it used to
		// wait for the open to end and the page to ask. Not as of a cutoff
		// (its checks are the snapshot head's of then).
		const early = options.asOf
			? Promise.resolve(null)
			: viewerRead.then(
					(v) => startEarlyRead(ref, options.viewer ?? v.slug),
					() => null,
				);
		try {
			const session = await Session.openFetched(
				ref,
				findReview,
				prefetch,
				viewerRead,
				progress,
				options,
			);
			const read = await early;
			if (read) session.#offerEarly(read);
			return session;
		} catch (error) {
			// Nobody will take it over: its gh calls stop, and the open ends
			// only once none runs.
			const read = await early;
			read?.abort();
			await read?.settled;
			throw error;
		}
	}

	/** openReview's part after the PR's ref is known (see there). */
	private static async openFetched(
		ref: PrRef,
		findReview: (path: string) => Promise<string | null>,
		prefetch: ReturnType<typeof prefetchPr>,
		viewerRead: Promise<{ login: string; slug: string; avatarUrl: string }>,
		progress: (message: string) => void,
		options: SessionOptions,
	): Promise<Session> {
		// Named phases: a span each when tracing, and the step a request
		// waiting on the open shows (activity.ts).
		const step = <T>(name: string, run: () => Promise<T>): Promise<T> =>
			phase(name, {}, run);
		// Independent reads: at once (each gh call is a few hundred ms).
		let metaAt = 0;
		// The slug and avatar from one read: the same account's, no second call.
		const [{ login, slug: viewer, avatarUrl: viewerAvatarUrl }, prMeta] =
			await Promise.all([
				viewerRead,
				fetchPrMeta(ref).then((m) => {
					metaAt = headReuseClock.now();
					return m;
				}),
			]);
		const { asOf } = options;
		let meta = prMeta;
		if (asOf) {
			// The PR as it was: open, at its head of then.
			const headOid = await fetchHeadAsOf(meta, asOf);
			meta = { ...meta, headOid, state: "OPEN" };
		}
		const [repo, pinned] = await Promise.all([
			ensureClone(meta.owner, meta.repo, () =>
				progress(`cloning ${meta.owner}/${meta.repo}…`),
			),
			// The head is resolved once: the session keeps it for its life.
			options.head
				? fetchPinnedHead(
						meta,
						options.head,
						options.viewer ? slugify(options.viewer) : viewer,
					)
				: null,
		]);
		progress(`fetching PR #${meta.number}…`);
		// Its phase (crb: fetch pr) is the shared fetch's, under the repo lock.
		// The review's lookup (a ref read) beside the early fetch's end.
		const [earlyFetch, ownReview] = await Promise.all([
			prefetch,
			findReview(repo).catch(() => null),
		]);
		// Into this clone only (a renamed repo's gh answer names another).
		const prefetched = earlyFetch?.path === repo ? earlyFetch : undefined;
		// Whether the PR is over comes from GitHub's PR state, never from
		// history shape: squash and rebase merges leave the head outside the
		// base (docs/git-methodology.md). As of a cutoff, meta says OPEN.
		const over = meta.state !== "OPEN";
		const reviews = new ReviewService(new RefStore(repo));
		// A merged or closed PR's review opens like an open one's (CAR-527):
		// a started one on its patch set, an unstarted one on the PR as it
		// ended (fetchPr's frozen base). A pinned head has a review of its
		// own: progress on the PR's review is pinned on its own patch set's
		// head.
		const view = { asOf, head: pinned ?? undefined };
		const fetching = fetchPr(repo, meta, {
			asOf,
			pinned: pinned ?? undefined,
			prefetched,
			review: prefetched?.review ?? ownReview,
		});
		// A started review's patch set is in the clone already: its reads
		// and snapshot need nothing of the fetch, so they run beside it
		// (CAR-459), where they used to wait for it. An open that fails
		// still waits for them: nothing of it runs on after.
		// An earlier review a Reset to preset left behind (CAR-334) is read
		// after the fetch, as before. In an Activity of its own: a request
		// waiting on the open shows the fetch's step meanwhile, this work's
		// only once the fetch is in.
		const side = new Activity();
		const started = runIn(side, async () => {
			if (options.review) return null;
			const found = await reviews.findReview(meta, view);
			if (found === null) return null;
			const state = await reviews.getPatchsets(found, viewer);
			const record = state.patchset;
			if (!record) return { reviewId: found, state, built: null };
			const snapshot = await step("crb: snapshot", () =>
				buildSnapshot(repo, record.mergeBase, record.head),
			);
			const progress = await step("crb: progress", () =>
				reviews.getProgress(found, viewer, [snapshot]),
			);
			return { reviewId: found, state, built: { snapshot, progress } };
		});
		const seen = started.then(
			(s) => (s ? readSeen(s.reviewId) : null),
			() => null,
		);
		const [fetchedAt] = await Promise.allSettled([fetching]);
		const [startedAt] = await Promise.allSettled([waitOn(started, () => side)]);
		if (fetchedAt.status === "rejected") throw fetchedAt.reason;
		const fetched = fetchedAt.value;
		const beside = startedAt.status === "fulfilled" ? startedAt.value : null;
		// An earlier review a Reset to preset left behind (CAR-334): read-only.
		const reviewId =
			beside?.reviewId ??
			(options.review
				? (await reviews.storedReview(options.review))?.key === prKey(meta)
					? options.review
					: null
				: await reviews.findOrCreateReview(meta, viewer, view));
		let state =
			beside?.reviewId === reviewId
				? beside.state
				: reviewId === null
					? null
					: await reviews.getPatchsets(reviewId, viewer);
		if (
			reviewId === null ||
			state === null ||
			(options.review && !state.patchset)
		) {
			throw new Error(refusal(meta));
		}
		// The PR's preset (CAR-334): a reviewer with no patch set opens on it.
		// Never from a view that doesn't write (as of, pinned, an earlier
		// review, --viewer someone else).
		const viewingOther =
			options.viewer !== undefined && slugify(options.viewer) !== viewer;
		const presetOn = await presetApplies({
			marker: meta.preset,
			owner: meta.owner,
			repo: meta.repo,
			headRepo: meta.headRepoGone ? null : meta.headRepo,
			open: !over,
			ownView: !asOf && !pinned && !options.review && !viewingOther,
		});
		const presetCtx = {
			repo,
			reviews,
			reviewId,
			viewer,
			baseBranch: meta.baseBranch,
			sources: () =>
				presetSources({ ...presetOf(meta), repo, reviewId, viewer }),
		};
		let presetError: PresetInfo | null = null;
		if (presetOn && meta.preset) {
			presetError = await applyOnOpen(presetCtx, meta.preset, progress);
			state = await reviews.getPatchsets(reviewId, viewer);
		}
		// What the reviewer saw last time, then this time's head in its place.
		// Losing the note (an unwritable state dir) costs the toast its
		// "since you last looked", never the review; the open never waits on
		// writing it. An unattended open leaves the note for the reviewer's.
		const lastSeen =
			beside?.reviewId === reviewId ? await seen : await readSeen(reviewId);
		if (!options.unattended) recordSeen(reviewId, meta.headOid);
		const { mergeBase, head } = state.patchset ?? fetched;
		const built =
			beside?.reviewId === reviewId && beside.state === state
				? beside.built
				: null;
		const snapshot =
			built?.snapshot ??
			(await step("crb: snapshot", () => buildSnapshot(repo, mergeBase, head)));
		// Marks on whole hunks the snapshot now cuts at whitespace-only runs
		// read on their pieces (CAR-156; fold.ts, in memory since CAR-373).
		const progressNow =
			built?.progress ??
			(state.patchset
				? await step("crb: progress", () =>
						reviews.getProgress(reviewId, viewer, [snapshot]),
					)
				: state);
		// The PR's head as fetched: the graph's head dot, with its commits
		// over the patch set (none for a view that never moves on).
		const headInfo =
			over || asOf || pinned
				? null
				: {
						oid: fetched.head,
						mergeBase: fetched.mergeBase,
						baseBranch: meta.baseBranch,
						commits: await commitsSince(
							repo,
							head,
							fetched.head,
							fetched.mergeBase,
						),
					};
		const session = new Session(
			repo,
			viewer,
			reviewId,
			reviews,
			meta,
			snapshot,
			progressNow,
			lastSeen,
			options,
			pinned,
			headInfo,
		);
		session.#seenNoted = !options.unattended;
		if (options.reuseOpenHead && !asOf) session.#openHeadAt = metaAt;
		session.#viewerAvatarUrl = viewerAvatarUrl;
		session.#viewerLogin = login;
		// The banner's facts: from the tags whenever the review holds any,
		// whatever the marker, the PR's state or the config say now.
		session.#presetMarker = presetOn && meta.preset ? meta.preset : null;
		session.#preset =
			presetError ??
			(await presetFacts(presetCtx, session.#presetMarker).catch(() => null));
		if (options.review) {
			const current = await reviews.findReview(meta).catch(() => null);
			session.#currentReview = current && current !== reviewId ? current : null;
			if (session.#preset) {
				session.#preset.actions = false;
				session.#preset.updated = false;
				session.#preset.replacedBy = session.#currentReview;
			}
		}
		session.#checkPresetUpdated();
		// Merged or closed on GitHub (never as of a cutoff): its refs are
		// compacted in the background, after the open's own writes.
		if (over) session.#compact();
		// Still open: old-format marks become line marks in the background
		// (CAR-383; compaction converts a review that is over). Never in a
		// view of the past or a pinned head (dev modes).
		else if (!asOf && !pinned) session.#convertOldMarks();
		return session;
	}

	/**
	 * The reviewer is here, on a review that may have been opened without
	 * them (SessionOptions.unattended): the head they get is noted as seen,
	 * once per open, as their own open notes it. `info().lastSeen` stays what
	 * they saw before, so the new commits' toast still shows.
	 */
	noteSeen(): void {
		if (this.#seenNoted) return;
		this.#seenNoted = true;
		recordSeen(this.reviewId, this.#head?.oid ?? this.#meta.headOid);
	}

	/**
	 * Converts the reviewer's old-format marks to line marks (CAR-383) off
	 * the open's path, at low git priority, under an activity of its own:
	 * the page reads the unconverted ref meanwhile, the same marks either
	 * way. Its snapshots are built apart from the session's (ReviewService
	 * convertOldMarks), so no page read waits on a background build. A
	 * failure only leaves it for the next open.
	 */
	#convertOldMarks(): void {
		this.#conversion = inBackground(() =>
			runIn(new Activity(), () =>
				this.reviews.convertOldMarks(this.reviewId, this.viewer),
			),
		).then(
			() => {},
			(error: unknown) => {
				console.warn(
					`crb: old marks not converted: ${(error as Error).message}`,
				);
			},
		);
	}

	/**
	 * Compacts the review's refs (docs/review-data-storage.md, "Compaction"),
	 * never waited for by the open: the page reads the refs as they are
	 * either way, and a failure only leaves them as they were.
	 */
	#compact(): void {
		this.#compaction = this.reviews.compact(this.reviewId, this.viewer).then(
			(r) => {
				for (const s of r.skipped) {
					console.warn(`crb: not compacted: ${s.ref}: ${s.reason}`);
				}
			},
			(error: unknown) => {
				console.warn(`crb: compaction failed: ${(error as Error).message}`);
			},
		);
	}

	/** The review's id (its `/r/<id>` URL). */
	get id(): string {
		return this.reviewId;
	}

	/** Whether close() has been called. */
	get closed(): boolean {
		return this.#closed !== null;
	}

	/** The PR's facts as last read (no read of GitHub). */
	prMeta(): PrMeta {
		return this.#meta;
	}

	/** info().ended: GitHub's state, never history; as of a cutoff, open. */
	#ended(): SessionInfo["ended"] {
		const { state, endedAt, mergedBy } = this.#meta;
		if (state === "OPEN" || this.options.asOf) return null;
		return { state, at: endedAt ?? null, by: mergedBy ?? null };
	}

	info(): SessionInfo {
		const { owner, repo, number, title, url, headOid } = this.#meta;
		const { baseBranch, headBranch } = this.#meta;
		return {
			pr: { owner, repo, number, title, url, baseBranch, headBranch },
			ended: this.#ended(),
			viewer: this.viewer,
			viewerAvatarUrl: this.#viewerAvatarUrl,
			snapshotHead: this.#snapshot.head,
			snapshotBase: this.#snapshot.base,
			currentHead: headOid,
			// As of a cutoff the PR has obviously moved on since: never say so.
			headMoved: !this.options.asOf && headOid !== this.#snapshot.head,
			patchset: this.#patchset,
			asOf: this.options.asOf ?? null,
			pinnedHead: this.pinned,
			patchsets: this.#patchsets.map(
				({
					number,
					head,
					mergeBase,
					revision,
					startedAt,
					since,
					shape,
					baseBranch,
				}) => ({
					number,
					head,
					mergeBase,
					revision,
					// One started before the name was recorded: the current one
					// (as #sinceOf takes it; a retarget before it can't be told).
					baseBranch: baseBranch ?? this.#snapshotBase,
					startedAt,
					since,
					shape,
					commits: this.#commitsOf(mergeBase, head),
				}),
			),
			...(this.#patchsets.length === 0
				? {
						snapshotCommits: this.#commitsOf(
							this.#snapshot.base,
							this.#snapshot.head,
						),
					}
				: {}),
			lastSeen: this.#lastSeen,
			head: this.#head,
			...(this.options.review
				? { earlierReview: { current: this.#currentReview } }
				: {}),
			...(this.#preset
				? {
						preset: {
							...this.#preset,
							...(this.#preset.patchsets
								? { patchsets: { ...this.#preset.patchsets } }
								: {}),
						},
					}
				: {}),
		};
	}

	/**
	 * What its page's head check answers once this review is closed as
	 * idle (CAR-593): null when that answer needs the session (as of a
	 * cutoff, an earlier review, a count still being made, a head check
	 * whose fetch hadn't answered).
	 */
	closedHead(): ClosedHead | null {
		if (this.options.asOf || this.options.review) return null;
		const meta = this.#meta;
		const head = this.#head;
		const open = !this.pinned && meta.state === "OPEN";
		// info().head stands on this meta's head and base (a moved base oid
		// whose fetch failed left it on the old one).
		if (open && (!head || this.#headFor !== Session.headKey(meta))) {
			return null;
		}
		// The reopen must land where this review is: an unstarted review
		// opens on the PR's head and base now, so one that moved (or one
		// that ended, which reopens as it ended) answers from the session.
		if (this.#patchsets.length === 0) {
			if (!open) return null;
			if (
				meta.headOid !== this.#snapshot.head ||
				head?.mergeBase !== this.#snapshot.base ||
				meta.baseBranch !== this.#snapshotBase
			) {
				return null;
			}
		}
		const info = this.info();
		if (
			info.snapshotCommits === null ||
			info.patchsets.some((p) => p.commits === null)
		) {
			return null;
		}
		return { info, ref: this.#ref(), facts: headFacts(meta) };
	}

	/** The PR's preset marker when it counts here (CAR-334). */
	#presetMarker: PresetMarker | null = null;
	/** An earlier review's: the PR's review now (CAR-334). */
	#currentReview: string | null = null;
	/** A Reset to preset moved the PR to another review: writes refused. */
	#resetAway = false;
	/** The banner's facts (CAR-334); null without a preset. */
	#preset: PresetInfo | null = null;

	/** The review's marks, or its triage, now differ from the preset's. */
	#presetChanged(): void {
		if (this.#preset?.state === "applied") this.#preset.changed = true;
	}

	/**
	 * Whether the preset branch moved on since the applied preset (one
	 * `ls-remote`, never waited for): `updated` is null until it answers.
	 */
	#checkPresetUpdated(): void {
		const p = this.#preset;
		const m = this.#presetMarker;
		if (
			p?.state !== "applied" ||
			!p.actions ||
			!p.commit ||
			!m ||
			!("name" in m)
		) {
			return;
		}
		const commit = p.commit;
		p.updated = null;
		lsRemoteBranch(this.repo, m.name, this.#stop.signal).then(
			(tip) => {
				// A deleted branch isn't a rebuilt preset.
				if (this.#preset === p)
					p.updated = tip !== null && !tip.startsWith(commit);
			},
			() => {
				if (this.#preset === p) p.updated = false;
			},
		);
	}

	/**
	 * The preset's marker read again with the PR (Refresh): one added, or
	 * a repo allowed, since the open counts now (never an earlier review's).
	 */
	async #rereadPreset(meta: PrMeta): Promise<void> {
		if (this.options.review || this.#resetAway) return;
		const on = await presetApplies({
			marker: meta.preset,
			owner: meta.owner,
			repo: meta.repo,
			headRepo: meta.headRepoGone ? null : meta.headRepo,
			open: meta.state === "OPEN",
			ownView: !this.options.asOf && !this.pinned && this.writes() === "on",
		});
		this.#presetMarker = on && meta.preset ? meta.preset : null;
		const facts = await presetFacts(
			this.#presetContext(),
			this.#presetMarker,
		).catch(() => this.#preset);
		// The facts' own `changed` and `updated` come again from the tags.
		this.#preset = facts;
	}

	/** `reviewId`: the review a preset is applied to (a Reset's new one). */
	#presetContext(reviewId = this.reviewId) {
		const { repo, viewer } = this;
		const signal = this.#stop.signal;
		return {
			repo,
			reviews: this.reviews,
			reviewId,
			viewer,
			baseBranch: this.#meta.baseBranch,
			sources: () =>
				presetSources({
					...presetOf(this.#meta),
					repo,
					reviewId,
					viewer,
					signal,
				}),
			signal,
		};
	}

	/**
	 * The banner's Try again (CAR-334): loads the preset again and applies
	 * it when the reviewer still has no patch set (then the session moves
	 * onto its last patch set); else only reads the facts again.
	 */
	retryPreset(): Promise<SessionInfo> {
		return this.#exclusive(async () => {
			const marker = this.#presetMarker;
			if (!marker || this.writes() !== "on") {
				throw new WriteRefusedError(
					"This review can't load its preset",
					"preset",
				);
			}
			const error = await applyOnOpen(this.#presetContext(), marker);
			const progress = await this.#progress();
			if (progress.patchset) {
				await this.#moveTo(progress, {
					mergeBase: this.#snapshot.base,
					head: this.#snapshot.head,
				});
			}
			this.#preset =
				error ?? (await presetFacts(this.#presetContext(), marker));
			this.#checkPresetUpdated();
			return this.info();
		});
	}

	/**
	 * Reset to preset (CAR-334): a new review of the PR with the preset
	 * applied, as a first open makes it; the agent threads, glossary and
	 * last-seen note carried over; the PR's lookup moved to it with
	 * compare-and-swap. This review stays as it is. Nothing is written when
	 * the preset can't load (a 409 with why). A reset that loses to
	 * another's drops its own and answers the winner.
	 */
	resetToPreset(): Promise<{ id: string }> {
		return this.#exclusive(async () => {
			// Another tab's Reset got here first: go where it went.
			if (this.#resetAway) {
				const current = await this.reviews.findReview(this.#meta);
				return { id: current ?? this.reviewId };
			}
			const marker = this.#presetMarker;
			if (!marker || !("name" in marker) || this.writes() !== "on") {
				throw new WriteRefusedError("This review has no preset", "preset");
			}
			const current = await this.reviews.findReview(this.#meta);
			if (current !== this.reviewId) return { id: current ?? this.reviewId };
			const loaded = await loadPreset(
				this.repo,
				marker.name,
				this.#stop.signal,
			);
			if (!loaded.ok) throw new WriteRefusedError(loaded.error, "preset");
			const id = await this.reviews.startResetReview(
				this.#meta,
				this.viewer,
				this.reviewId,
				{ preset: presetTag(loaded.name, loaded.commit) },
			);
			const result = await applyPreset(this.#presetContext(id), loaded);
			// Nothing written: the new review goes, the lookup stays.
			if (result.stopped === "failed" && result.applied === 0) {
				await this.reviews.dropReview(id).catch(() => {});
				throw new WriteRefusedError(
					result.error ?? "the preset couldn't apply",
					"preset",
				);
			}
			await notePresetResult(id, this.viewer, result);
			await copySeen(this.reviewId, id).catch(() => {});
			const moved = await this.reviews.moveLookup(
				this.#meta,
				this.reviewId,
				id,
			);
			if (moved !== "moved") {
				await this.reviews.dropReview(id).catch(() => {});
				return { id: moved.winner ?? this.reviewId };
			}
			// A save queued behind the reset would land in this old review.
			this.#resetAway = true;
			return { id };
		});
	}

	snapshot(): Snapshot {
		return this.#snapshot;
	}

	/**
	 * `git rev-list --count <mergeBase>..<head>` once known; null while it
	 * runs (started here, never waited for: info() stays instant); why it
	 * failed once it has failed for good.
	 */
	#commitsOf(mergeBase: string, head: string): CountAnswer {
		return this.#commitCounts.get(`${mergeBase} ${head}`);
	}

	/**
	 * The engine's answer for patch set `from` to a target: another patch
	 * set (its pinned snapshot) or a head (its snapshot against the base
	 * branch's tip, as `GET /head` last found it). `pending` at once while
	 * it is computed in the background (started on the first ask, once per
	 * target snapshot; nothing of git is waited for here), then the answer
	 * under the marks as they stand. Jobs are keyed by the target's
	 * snapshot id, so a head whose merge base moved (a retarget, a base
	 * move) gets a fresh answer. A RangeError for a patch set that is none
	 * of the reviewer's; a failed computation is thrown once and tried
	 * again on the next ask.
	 */
	async rereview(
		from: number,
		to: { patchset: number } | { head: string },
	): Promise<RereviewAnswer | { pending: true }> {
		if (this.closed) throw new SessionClosedError("The session is closed");
		const since = this.#patchsets.find((p) => p.number === from);
		if (!since) throw new RangeError(`No patch set ${from}`);
		let key: string;
		let snapshot: () => Promise<Snapshot>;
		if ("patchset" in to) {
			const record = this.#patchsets.find((p) => p.number === to.patchset);
			if (!record) throw new RangeError(`No patch set ${to.patchset}`);
			key = `${since.revision}:${record.revision}`;
			snapshot = () => this.#snapshotOf(record);
		} else {
			const head = checkOid(to.head);
			// The snapshot id when the head's merge base is known (the PR's
			// head as last checked); the head alone until then, and the job
			// is filed under its snapshot id once built.
			key =
				this.#head?.oid === head
					? `${since.revision}:${snapshotId(this.#head.mergeBase, head)}`
					: `${since.revision}:head:${head}`;
			snapshot = () => this.#headSnapshot(head);
		}
		let job = this.#jobs.get(key);
		if (!job) {
			const started: RereviewJob = {
				done: null,
				error: null,
				settled: Promise.resolve(),
			};
			started.settled = (async () => {
				try {
					const target = await snapshot();
					this.#jobs.set(`${since.revision}:${target.revision}`, started);
					const traced = await this.#traced(since, target);
					started.done = { target, traced };
				} catch (error) {
					started.error = error as Error;
				}
			})();
			this.#jobs.set(key, started);
			job = started;
		}
		if (job.error) {
			for (const [k, j] of this.#jobs) if (j === job) this.#jobs.delete(k);
			throw job.error;
		}
		if (!job.done) return { pending: true };
		const { target, traced } = job.done;
		// Never waits on the engine: a trace older than the marks is traced
		// again into the job, and the answer is pending until then.
		const answered = await this.#answerFor(since, target, traced, {
			refresh: (fresh, key) => this.#refreshJob(job, fresh, key),
		});
		if (!answered) return { pending: true };
		const { answer } = answered;
		return { ...answer, threads: await this.#placedNow(target) };
	}

	/**
	 * The threads' placements in `target` for the newest read, when its
	 * placement job is done; else none yet (started, never waited for:
	 * the page reads them by read, `placements`).
	 */
	async #placedNow(target: Snapshot): Promise<PlacedThread[]> {
		const read = this.#reads.findLast((r) => !this.#superseded.has(r));
		if (!read) return [];
		const job = this.#placingJob(target.revision, async () => target, read.id);
		if (!job.done) return [];
		return (await this.#placedFor(job.done.target, job.done.inputs)).threads;
	}

	/**
	 * Every unresolved thread of read `readId` placed into a target: a
	 * patch set (its pinned snapshot) or a head. `pending` at once while
	 * git's part runs in the background (started on the first ask, once per
	 * target and read); then the placements with the reviewer's stored ones
	 * of the target's patch set laid over, as they stand. An
	 * UnknownReadError when the read is no longer kept; a RangeError for a
	 * patch set that is none of the reviewer's.
	 */
	async placements(
		to: { patchset: number } | { head: string },
		readId: string,
	): Promise<PlacementsAnswer | { pending: true }> {
		if (this.closed) throw new SessionClosedError("The session is closed");
		if (!this.#reads.some((r) => r.id === readId)) {
			throw new UnknownReadError(`No read ${readId}`);
		}
		let key: string;
		let snapshot: () => Promise<Snapshot>;
		if ("patchset" in to) {
			const record = this.#patchsets.find((p) => p.number === to.patchset);
			if (!record) throw new RangeError(`No patch set ${to.patchset}`);
			key = record.revision;
			snapshot = () => this.#snapshotOf(record);
		} else {
			const head = checkOid(to.head);
			key = `head:${head}`;
			snapshot = () => this.#headSnapshot(head);
		}
		let job = this.#placingJob(key, snapshot, readId);
		if (job.error) {
			// Answered again for a while, never rerun on every ask (CAR-271);
			// then dropped: the next ask starts it anew.
			if (Date.now() - (job.failedAt ?? 0) < PLACING_FAILURE_KEPT_MS) {
				throw job.error;
			}
			for (const [k, j] of this.#placing)
				if (j === job) this.#placing.delete(k);
			job = this.#placingJob(key, snapshot, readId);
		}
		if (!job.done) return { pending: true };
		const { complete } = job.done;
		return {
			...(await this.#placedFor(job.done.target, job.done.inputs, readId)),
			complete,
		};
	}

	/**
	 * The reviewer's agent threads placed into a target (a patch set or a
	 * head) by the same tracer as review threads: what the page shows them
	 * by. A thread whose tracing fails is left out (the page shows it where
	 * it was asked). A RangeError for a patch set that is none of the
	 * reviewer's.
	 */
	async agentPlacements(
		agent: AgentHost,
		to: { patchset: number } | { head: string },
	): Promise<AgentPlacementsAnswer> {
		return this.#agentPlaced(to, agent);
	}

	async #agentPlaced(
		to: { patchset: number } | { head: string },
		agent: AgentHost | null = this.#agent,
	): Promise<AgentPlacementsAnswer> {
		if (this.closed) throw new SessionClosedError("The session is closed");
		const progress = await this.#progress();
		let target: Snapshot;
		let record: PatchsetRecord | undefined;
		if ("patchset" in to) {
			record = this.#patchsets.find((p) => p.number === to.patchset);
			if (!record) throw new RangeError(`No patch set ${to.patchset}`);
			target = await this.#snapshotOf(record);
		} else {
			target = await this.#headSnapshot(checkOid(to.head));
			record = progress.patchsets.find((p) => p.revision === target.revision);
		}
		const threads = agent ? await agent.asked() : [];
		const folded = await this.#foldedMoves(progress);
		return {
			revision: target.revision,
			threads: await placeAgentThreads(
				this.#placer,
				target,
				threads,
				this.#diffBase(),
				(id) => folded.get(threadKey({ source: "agent", id })),
				this.#visibleAt(progress, record),
			),
		};
	}

	#placingJob(
		key: string,
		snapshot: () => Promise<Snapshot>,
		readId: string,
	): PlacingJob {
		const id = `${key}|${readId}`;
		const known = this.#placing.get(id);
		if (known) return known;
		const job: PlacingJob = {
			done: null,
			error: null,
			settled: Promise.resolve(),
		};
		job.settled = (async () => {
			try {
				const read = this.#reads.find((r) => r.id === readId);
				if (!read) throw new UnknownReadError(`No read ${readId}`);
				const [target, view] = await Promise.all([
					snapshot(),
					read.threads("summary"),
				]);
				// The threads as read now: the tracing below takes them as they
				// are (a thread joining the read meanwhile isn't among them).
				// Each with GitHub's hunk, which tells an old-side line's base (CAR-8).
				// And whether the PR's base was retargeted since it was written
				// (GitHub's base-change events; unknown when the timeline fails).
				const retargets = read.timeline.then(
					(tl) =>
						tl.events.flatMap((e) =>
							e.kind === "base-change" ? [Date.parse(e.at)] : [],
						),
					() => null,
				);
				const withHunks = view.threads.map((t) => ({
					...t,
					hunk: () => read.hunk(t.id),
					retargetedSince: async () => {
						const times = await retargets;
						if (times === null) return true;
						const made = Date.parse(t.anchor?.at ?? t.createdAt);
						return times.some((at) => !(at <= made));
					},
				}));
				// An old-side thread waits for its hunk (the opener's text): it
				// joins after the others, so slow text never holds them up.
				const unresolvedThreads = withHunks.filter(
					(t) => !t.resolved && !(t.anchor && touchesOldSide(t.anchor)),
				);
				const oldSideThreads = withHunks.filter(
					(t) => !t.resolved && t.anchor && touchesOldSide(t.anchor),
				);
				const resolvedThreads = withHunks.filter((t) => t.resolved);
				await placingHooks.afterRead?.({ revision: target.revision, readId });
				if (placingHooks.fail !== null) throw new GitError(placingHooks.fail);
				// Filed under its snapshot id too: a head and its patch set share it.
				if (!job.stale) this.#placing.set(`${target.revision}|${readId}`, job);
				// When GitHub gave the threads' current lines (each with the
				// head it counts on): one time per read.
				const at = new Date(read.started).toISOString();
				const open = await this.#placer.inputs(
					target,
					unresolvedThreads,
					this.#diffBase(),
					at,
				);
				// Each phase's inputs a new array: an answer being made from
				// the last one never sees it change.
				job.done = {
					target,
					// Old-side ones as pending meanwhile: a spinner, never a line.
					inputs: [
						...open,
						...oldSideThreads.map((t) => waitingInput(target, t)),
					],
					complete: false,
				};
				// Each on its own: one git can't trace gets a final answer of
				// its own (untraced), never a spinner left for good.
				const oldSide = (
					await Promise.all(
						oldSideThreads.map((t) =>
							this.#placer
								.inputs(target, [t], this.#diffBase(), at)
								.catch(() => [failedInput(target, t)]),
						),
					)
				).flat();
				const unresolved = [...open, ...oldSide];
				job.done = { target, inputs: unresolved, complete: false };
				// The resolved threads join after; their failure never takes
				// the unresolved placements back (they then show where made).
				const resolved = await this.#placer
					.inputs(target, resolvedThreads, this.#diffBase(), at)
					.catch((error: unknown) => {
						job.resolvedFailed =
							error instanceof Error ? error.message : String(error);
						return [];
					});
				job.done = {
					target,
					inputs: [...unresolved, ...resolved],
					complete: true,
				};
			} catch (error) {
				job.failedAt = Date.now();
				job.error = error as Error;
			}
		})();
		this.#placing.set(id, job);
		return job;
	}

	/** The comparison's diff base, as the threads' code panes take it. */
	#diffBase() {
		return {
			snapshot: this.#snapshot.base,
			ref: `refs/remotes/origin/${this.#meta.baseBranch}`,
		};
	}

	/**
	 * Placements of `inputs` with the reviewer's moves laid over (CAR-139):
	 * their `thread-moved` events and their old `thread-placed` ones.
	 */
	async #placedFor(
		target: Snapshot,
		inputs: readonly ThreadInput[],
		readId = "",
	): Promise<PlacementsAnswer> {
		const progress = await this.#progress();
		const record = progress.patchsets.find(
			(p) => p.revision === target.revision,
		);
		const folded = await this.#foldedMoves(progress);
		return {
			readId,
			revision: target.revision,
			patchset: record?.number ?? null,
			threads: await this.#placer.placeMoved(
				target,
				inputs,
				(id) => folded.get(threadKey({ source: "github", id })),
				this.#diffBase(),
				this.#visibleAt(progress, record),
			),
		};
	}

	/** Every live move of the reviewer's, by thread (threadKey). */
	async #foldedMoves(
		progress?: ProgressState,
	): Promise<Map<string, ThreadMove[]>> {
		const p = progress ?? (await this.#progress());
		const { moves, undos } = await this.#threadStore.moves();
		return foldMoves([...moves, ...legacyMoves(p)], undos);
	}

	/**
	 * Which moves count on a target: on an earlier patch set those made
	 * before the next one started; all on the latest or a head.
	 */
	#visibleAt(
		progress: ProgressState,
		record: PatchsetRecord | undefined,
	): (m: ThreadMove) => boolean {
		const next = record
			? progress.patchsets.find((p) => p.number === record.number + 1)
			: undefined;
		return visibleBefore(next?.startedAt ?? null);
	}

	/**
	 * The snapshot a move writes into: the latest patch set, or a head that
	 * is no earlier patch set (409, ReadOnlyPatchsetError; an unknown patch
	 * set is a 400). Its number when it is one of the reviewer's.
	 */
	async #moveTarget(
		to: { patchset: number } | { head: string },
		progress: ProgressState,
	): Promise<{ target: Snapshot; patchset: number | null }> {
		const latest = progress.patchset?.number ?? null;
		if ("patchset" in to) {
			const record = progress.patchsets.find((p) => p.number === to.patchset);
			if (!record)
				throw new InvalidPlacementError(`No patch set ${to.patchset}`);
			if (record.number !== latest) {
				throw new ReadOnlyPatchsetError(
					`Patch set ${to.patchset} is read-only: a later one exists`,
				);
			}
			return {
				target: await this.#snapshotOf(record),
				patchset: record.number,
			};
		}
		const target = await this.#headSnapshot(checkOid(to.head));
		const record = progress.patchsets.find(
			(p) => p.revision === target.revision,
		);
		if (record && record.number !== latest) {
			throw new ReadOnlyPatchsetError(
				`Patch set ${record.number} is read-only: a later one exists`,
			);
		}
		return { target, patchset: record?.number ?? null };
	}

	/**
	 * Checks that the reviewer has thread `ref` and that it can be moved: an
	 * agent thread of theirs opened on lines, or a GitHub thread the
	 * newest read lists, with an id, not deleted and on lines. 404 for an
	 * unknown one, 400 (InvalidPlacementError) for a file thread, a thread
	 * conversation or the review conversation. Never calls gh.
	 */
	async #movable(ref: ThreadRef): Promise<void> {
		if (ref.source === "agent") {
			const thread = await this.#threadStore.find(ref.id).catch(() => null);
			if (!thread || thread.id !== ref.id) {
				throw new UnknownMoveThreadError(`No thread ${ref.id}`);
			}
			if (thread.anchor.subject !== "line") {
				throw new InvalidPlacementError("Only a thread on lines moves");
			}
			return;
		}
		const read = this.#reads.findLast((r) => !this.#superseded.has(r));
		const found = read
			? (await read.threads("summary")).threads.find((t) => t.id === ref.id)
			: undefined;
		if (!found || found.id === "" || found.unavailable === "deleted") {
			throw new UnknownMoveThreadError(`No thread ${ref.id}`);
		}
		if (!found.anchor) {
			throw new InvalidPlacementError("Only a thread on lines moves");
		}
	}

	/**
	 * The reviewer moves thread `req.thread` to `req.anchor` in the target
	 * they view (CAR-139): checked (the thread, the target, the lines
	 * against its snapshot), then a `thread-moved` in their private ref,
	 * `on` filled in from the session's snapshot. Never calls gh, never
	 * starts a patch set. Answers the move and the thread's placement.
	 */
	async moveThread(req: {
		thread: ThreadRef;
		to: { patchset: number } | { head: string };
		anchor: ThreadAnchorRef;
	}): Promise<MoveAnswer> {
		// Checked before the lock: finding a GitHub thread may wait on the
		// read's summary, and marks must never queue behind that.
		await this.#movable(req.thread);
		return this.#exclusive(async () => {
			const progress = await this.#progress();
			const { target, patchset } = await this.#moveTarget(req.to, progress);
			// Checked again on the write's every try: another server may move
			// the thread in between (CAR-245).
			const underCap: MovesCheck = ({ moves, undos }) => {
				const live =
					foldMoves([...moves, ...legacyMoves(progress)], undos).get(
						threadKey(req.thread),
					)?.length ?? 0;
				if (live >= MAX_MOVES_PER_THREAD) {
					throw new MoveCapError(
						`This thread has been moved ${MAX_MOVES_PER_THREAD} times: undo a move first`,
					);
				}
			};
			underCap(await this.#threadStore.moves());
			const { anchor } = req;
			const counts = new Map<string, number | null>();
			for (const side of ["LEFT", "RIGHT"] as const) {
				counts.set(
					side,
					await this.#placer.lineCount(target, anchor.path, side),
				);
			}
			if (
				!validAnchor(anchor, (path, side) =>
					path === anchor.path ? (counts.get(side) ?? null) : null,
				)
			) {
				throw new InvalidPlacementError(
					"The place is not a line of a file in this snapshot",
				);
			}
			const { path, startSide, startLine, side, line } = anchor;
			const clean = { path, startSide, startLine, side, line };
			const move = await this.#threadStore.move(
				{
					thread: req.thread,
					on: {
						base: target.base,
						head: target.head,
						...(patchset !== null ? { patchset } : {}),
					},
					anchor: clean,
				},
				underCap,
			);
			return {
				move: move.id,
				thread: req.thread,
				placement: { kind: "placed", anchor: clean, changed: false },
				moved: movedInfo(move, true),
			};
		});
	}

	/**
	 * The reviewer takes back move `id` (a `thread-moved`, or a legacy
	 * `thread-placed`): a `thread-move-undone` naming it. A move that isn't
	 * live is a DeadMoveError (409) and writes nothing. With `to` (the
	 * target viewed), the thread's placement there now, when known
	 * without waiting. Never calls gh.
	 */
	async undoMove(
		id: string,
		to: { patchset: number } | { head: string },
	): Promise<UndoMoveAnswer> {
		const move = await this.#exclusive(async () => {
			const progress = await this.#progress();
			await this.#moveTarget(to, progress);
			const isLive: MovesCheck = ({ moves, undos }) => {
				const live = liveMove(
					foldMoves([...moves, ...legacyMoves(progress)], undos),
					id,
				);
				if (!live) throw new DeadMoveError(`No live move ${id}`);
			};
			const live = liveMove(await this.#foldedMoves(progress), id);
			if (!live) throw new DeadMoveError(`No live move ${id}`);
			// Checked again on the write's every try: another server may undo
			// it in between (CAR-245).
			await this.#threadStore.undoMove(live.thread, id, isLive);
			return live;
		});
		// The thread's place now, after the lock: a trace of the review's
		// threads never holds marks up.
		const placed = await this.#placedThread(move.thread, to).catch(
			() => undefined,
		);
		return {
			undone: id,
			thread: move.thread,
			...(placed
				? {
						placement: placed.placement,
						...(placed.moved ? { moved: placed.moved } : {}),
					}
				: {}),
		};
	}

	/** A thread's placement in `to` as it stands, when known without waiting. */
	async #placedThread(
		ref: ThreadRef,
		to: { patchset: number } | { head: string },
	): Promise<PlacedThread | undefined> {
		if (ref.source === "agent") {
			const answer = await this.#agentPlaced(to);
			return answer.threads.find((t) => t.id === ref.id);
		}
		const read = this.#reads.findLast((r) => !this.#superseded.has(r));
		if (!read) return undefined;
		const answer = await this.placements(to, read.id);
		if ("pending" in answer) return undefined;
		return answer.threads.find((t) => t.id === ref.id);
	}

	/**
	 * The review of the snapshot of `oid` against the base branch as it
	 * stands: a patch set of the reviewer's when its snapshot is one (a
	 * force-push back to an earlier head shows that patch set), else an
	 * unreviewed view with the engine's provisional carries laid over it
	 * when its answer is in (never waited for). The snapshot is kept, so
	 * its hunks and context load by its revision and a first mark, thread
	 * or verdict on it starts the patch set.
	 */
	async viewHead(oid: string): Promise<ReviewView> {
		// The commit is in the clone then, for the check to place it.
		const snapshot = await this.#headSnapshot(oid);
		const [view, commit] = await Promise.all([
			this.#viewSnapshot(snapshot),
			this.commitStanding(oid),
		]);
		return { ...view, commit };
	}

	/** Whether commits viewed are the PR's, as last told (`commitStanding`). */
	readonly #commitTold = new Map<
		string,
		{ at: number; told: Promise<PrCommit>; done: boolean }
	>();

	/**
	 * Whether `oid`, a commit viewed, is one of this PR's (prCommits.ts),
	 * for the page to say when it isn't, or may not be: a link can name any
	 * commit, and a mark on it would start a patch set here. The clone
	 * answers for what the PR's head reaches; else GitHub is asked for the
	 * PR's heads, and those the clone lacks are fetched. Waits a few seconds
	 * at most: `pending` then, while the check goes on, for the next ask.
	 * Only "the PR's, and older" is kept for good: GitHub's list of heads can
	 * lag a push, so any other answer is told anew after a while.
	 */
	async commitStanding(
		oid: string,
	): Promise<NonNullable<ReviewView["commit"]>> {
		checkOid(oid);
		let known = this.#commitTold.get(oid);
		if (known?.done) {
			const last = await known.told;
			const kept = last.of === true && last.older;
			if (!kept && Date.now() - known.at > COMMIT_TOLD_MS) known = undefined;
		}
		if (!known) {
			const signal = AbortSignal.any([
				this.#stop.signal,
				AbortSignal.timeout(COMMIT_CHECK_MS),
			]);
			const told = commitOfPr(
				this.repo,
				this.#meta,
				oid,
				[this.#snapshot.head, ...this.#patchsets.map((p) => p.head)],
				this.#meta.headOid,
				signal,
				(head) => ensureCommit(this.repo, head, signal),
			);
			const made = { at: Date.now(), told, done: false };
			this.#commitTold.set(oid, made);
			void told.then(() => {
				made.at = Date.now();
				made.done = true;
			});
			known = made;
		}
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), COMMIT_WAIT_MS);
		});
		const answer = await Promise.race([known.told, late]);
		clearTimeout(timer);
		return answer
			? { oid, ...answer }
			: { oid, of: null, older: false, pending: true };
	}

	/** viewHead's review of `snapshot`, without what is known of its commit. */
	async #viewSnapshot(snapshot: Snapshot): Promise<ReviewView> {
		const progress = await this.#progress([snapshot.revision]);
		// A head that is no patch set: whether the latest has a split,
		// which the carry then gives it.
		const view = await this.#answer(snapshot, progress);
		const since = progress.patchset;
		if (view.patchset !== null || !since) return view;
		const job = this.#jobs.get(`${since.revision}:${snapshot.revision}`);
		if (!job?.done || job.done.target.revision !== snapshot.revision) {
			return view;
		}
		const answered = await this.#answerFor(since, snapshot, job.done.traced, {
			refresh: (fresh, key) => this.#refreshJob(job, fresh, key),
		});
		// A trace older than the marks: no provisional carries until the
		// job holds the new one.
		return answered ? overlayCarries(view, answered.answer) : view;
	}

	/**
	 * The since view's hunks of file `index` of the snapshot with this
	 * `revision`: the interdiff from patch set `from` (engine.ts,
	 * interdiffFileHunks). Waits for the engine (cached if the page asked
	 * for the answer already).
	 */
	async interdiffHunks(
		from: number,
		revision: string,
		index: number,
	): Promise<FileHunks> {
		return (await this.#interdiffOf(from, revision)).hunks(index);
	}

	/**
	 * One side's blob of file `index` of the snapshot with this `revision`
	 * (the blob route's: its oid, the path it is at, its byte size), or null
	 * for a side the file hasn't. Without `from`, the full diff's sides (the
	 * old one at the merge base); with `from`, the since view's from patch
	 * set `from`, named by the same interdiff its hunks come from
	 * (engine.ts, interdiffBlobName). Never reads the bytes.
	 */
	async blob(
		revision: string,
		index: number,
		side: "old" | "new",
		from?: number,
	): Promise<{ oid: string; path: string; size: number } | null> {
		// An artifact's: the version's blob, by its attached path.
		const art = this.#artifactSnapshots.get(revision);
		if (art) {
			if (from !== undefined) throw new RangeError("No since view here");
			const version = artifactSide(art, index, side);
			return (
				version && { oid: version.blob, path: version.path, size: version.size }
			);
		}
		const name =
			from === undefined
				? blobName(this.#current(revision), index, side)
				: await this.#interdiffBlobName(from, revision, index, side);
		if (name === null) return null;
		// A missing side or a submodule's gitlink: null.
		const blob = await statBlob(this.repo, name);
		// The path is after the first ':' (a tree or commit id has none).
		return blob && { ...blob, path: name.slice(name.indexOf(":") + 1) };
	}

	/**
	 * A blob's bytes as a stream, by the oid `blob` gave. Past
	 * STREAM_MIN_BYTES, from a `git cat-file` of its own: memory stays flat
	 * however big the blob is. Smaller, from the clone's long-lived
	 * `cat-file --batch` (a process per image would cost a Markdown file's
	 * dozens of icons ~90 ms each on Windows, CAR-320). Resolves once git
	 * has written `prefix` bytes (`head`: what arrived), so a failed read
	 * rejects here, before any status is sent. A failure later destroys the
	 * stream; destroying it kills git. `size` (what `blob` gave) is checked
	 * against what git wrote.
	 */
	async blobStream(
		oid: string,
		size: number,
		prefix = 1,
	): Promise<{ stream: Readable; head: Buffer }> {
		if (size <= STREAM_MIN_BYTES) {
			const bytes = await readBlob(this.repo, checkOid(oid));
			if (bytes.length !== size) {
				throw new GitError(`git gave ${bytes.length} bytes, expected ${size}`);
			}
			return {
				stream: Readable.from([bytes], { objectMode: false }),
				head: bytes.subarray(0, Math.max(prefix, 1)),
			};
		}
		return spawnGitStream(this.repo, ["cat-file", "blob", checkOid(oid)], {
			prefix,
			expected: size,
		});
	}

	/** Asset reads under way (both sides of a view ask at once), and their limit. */
	#assetReads = new Map<string, Promise<Download>>();
	#assetLimit = limiter(4);

	/**
	 * A user-attachments asset an artifact's Markdown shows (CAR-623), read
	 * with `gh`, at most `maxBytes`. Never stored: the browser caches it.
	 */
	githubAsset(id: string, maxBytes: number): Promise<Download> {
		let read = this.#assetReads.get(id);
		if (!read) {
			read = this.#assetLimit(() =>
				downloadAsset(id, { maxBytes, signal: this.#stop.signal }),
			);
			const done = () => this.#assetReads.delete(id);
			read.then(done, done);
			this.#assetReads.set(id, read);
		}
		return read;
	}

	/**
	 * The blob at repo path `path` (the tree route's, CAR-268: an image a
	 * rendered Markdown file embeds) in one of this review's own commits:
	 * the head of the snapshot with this `revision`, or with `from`, patch
	 * set `from`'s head (the since view's old side). Never a commit the
	 * request names. Null when the path isn't a blob there (missing, a
	 * tree, a submodule's gitlink). `<oid>:<path>` goes to cat-file's
	 * stdin, both parts checked here; never argv. Never reads the bytes.
	 */
	async treeBlob(
		revision: string,
		path: string,
		from?: number,
	): Promise<{ oid: string; size: number } | null> {
		const checked = treePath(path);
		if (checked === null) throw new Error("Not a tree path");
		// An artifact's Markdown has no tree: its relative images show none.
		if (this.#artifactSnapshots.has(revision)) return null;
		let commit = this.#current(revision).head;
		if (from !== undefined) {
			const since = (await this.#progress()).patchsets.find(
				(p) => p.number === from,
			);
			if (!since) throw new RangeError(`No patch set ${from}`);
			commit = since.head;
		}
		return statBlob(this.repo, `${checkOid(commit)}:${checked}`);
	}

	async #interdiffBlobName(
		from: number,
		revision: string,
		index: number,
		side: "old" | "new",
	): Promise<string | null> {
		const snapshot = this.#current(revision);
		const since = (await this.#progress()).patchsets.find(
			(p) => p.number === from,
		);
		if (!since) throw new RangeError(`No patch set ${from}`);
		const { answer, traced } = await this.#sinceAnswer(since, snapshot);
		return interdiffBlobName(traced, snapshot, answer, index, side);
	}

	/**
	 * The since view's hunks of several files, for the search's prefetch:
	 * the engine's answer computed once for the batch. As fileHunksBatch, a
	 * file that fails answers with `error`; an unknown patch set, or an
	 * index neither in the snapshot nor one of the answer's files (a gone
	 * file the since view shows), throws (404).
	 */
	async interdiffHunksBatch(
		from: number,
		revision: string,
		indexes: readonly number[],
	): Promise<HunksBatch> {
		const interdiff = await this.#interdiffOf(from, revision);
		for (const index of indexes) {
			if (!interdiff.has(index)) {
				throw new RangeError(`No file ${index} in this comparison`);
			}
		}
		const files: HunksBatch["files"] = [];
		for (const index of indexes) {
			try {
				files.push({ index, hunks: await interdiff.hunks(index) });
			} catch {
				// Not git's message: it can carry the clone cache's path.
				files.push({ index, error: "Couldn't read this file" });
			}
		}
		return { files };
	}

	/**
	 * The since view from patch set `from` to the snapshot with this
	 * `revision`: the engine's answer and the states, read once, and each
	 * file's hunks from them (interdiffHunks).
	 */
	async #interdiffOf(
		from: number,
		revision: string,
	): Promise<{
		has: (index: number) => boolean;
		hunks: (index: number) => Promise<FileHunks>;
		/** The interdiff's own hunks of a file: none when it doesn't change it (no gap read). */
		changed: (index: number) => FileHunks;
		/** Whether the since view changes a file, its file-level labels and old path. */
		facts: (index: number) => ReturnType<typeof interdiffFileFacts>;
		answer: RereviewAnswer;
	}> {
		const snapshot = this.#current(revision);
		const since = (await this.#progress()).patchsets.find(
			(p) => p.number === from,
		);
		if (!since) throw new RangeError(`No patch set ${from}`);
		// `sources`: the patch set's marks (own and carried in) the answer
		// judged its pieces' whitespace by; the page's pieces take the same, so they agree.
		// `laidOut`: the snapshot with the layouts the answer's pieces were
		// cut at (CAR-240); the hunks' pieces take the same, so they agree.
		const {
			answer,
			sources,
			traced,
			target: laidOut,
		} = await this.#sinceAnswer(since, snapshot);
		const known = new Set([
			...snapshot.files.map((f) => f.index),
			...answer.files.map((f) => f.index),
		]);
		return {
			answer,
			has: (index) => known.has(index),
			changed: (index) =>
				interdiffFileHunks(traced, laidOut, answer, index, sources),
			facts: (index) => interdiffFileFacts(traced, answer, index),
			hunks: async (index) => {
				const hunks = interdiffFileHunks(
					traced,
					laidOut,
					answer,
					index,
					sources,
				);
				if (hunks.hunks.length > 0) return hunks;
				// A file the interdiff doesn't change (or only renames): its
				// lines are one gap, so they and the threads on them can be
				// opened; nothing of it is a change since (CAR-444).
				const context = interdiffFileContext(traced, answer, index, 1, 1);
				if (context === "none") return hunks;
				// A gone file no interdiff file is at (a rename PS1 made, undone
				// since: CAR-297): no lines of its own, only its pieces.
				if (
					context === "untouched" &&
					!snapshot.files.some((f) => f.index === index)
				) {
					return hunks;
				}
				const newLineCount =
					context === "untouched"
						? (await loadNewText(this.repo, snapshot, index)).newLines.length
						: hunks.newLineCount;
				// A file-level piece (CAR-297) stays: it has no line to show.
				return newLineCount > 0
					? {
							hunks: [],
							newLineCount,
							wholeGap: true,
							...(hunks.pieces ? { pieces: hunks.pieces } : {}),
							...(hunks.oldPath ? { oldPath: hunks.oldPath } : {}),
							...(hunks.fileLevelShown ? { fileLevelShown: true } : {}),
						}
					: { ...hunks, newLineCount };
			},
		};
	}

	/**
	 * The comparison a `diff` or `progress` read names (CAR-182, CAR-451):
	 * the review's snapshot (`to` omitted), patch set `to`, or the PR's
	 * head (`to: "head"`, the page's head dot: #headSnapshot, only when the
	 * PR moved past the review's head), or what the triage is of (`to:
	 * "triage"`, #triageAt: also where only the merge base moved); with
	 * `from`, the patch set the since view compares from ("last": the newest
	 * patch set before the compared head, the page's defaultBase).
	 * `nothingPushed`: "since my
	 * last pass" with nothing pushed since it. An AgentDiffRequestError for
	 * a request it can't serve as made (an unknown patch set, a `from` not
	 * before the head). Or a question's own view (`view`, CAR-576): its
	 * patch set, or its head as the page shows it (#headSnapshot: that
	 * head's own merge base, a head no patch set has too), and the patch
	 * set its since view compares from. Nothing is written.
	 */
	async #agentComparison(c: AgentDiffRequest): Promise<{
		target: Snapshot;
		to: number | null;
		since: PatchsetRecord | null;
		nothingPushed?: PatchsetRecord;
	}> {
		const progress = await this.#progress();
		const bad = (message: string) => new AgentDiffRequestError(message);
		const recordOf = (n: number) => {
			const r = progress.patchsets.find((p) => p.number === n);
			if (!r) throw bad(`No patch set ${n}`);
			return r;
		};
		if ("view" in c) {
			const at = c.view.target;
			const target =
				"patchset" in at
					? await this.#snapshotOf(recordOf(at.patchset))
					: await this.#headSnapshot(checkOid(at.head));
			const to =
				"patchset" in at
					? at.patchset
					: (progress.patchsets.find((p) => p.revision === target.revision)
							?.number ?? null);
			if (c.view.since === null) return { target, to, since: null };
			const since = recordOf(c.view.since);
			if (
				since.revision === target.revision ||
				(to !== null && since.number >= to)
			) {
				throw bad(`Patch set ${since.number} isn't before the compared head`);
			}
			return { target, to, since };
		}
		if (c.to === "triage") {
			if (c.from !== undefined) {
				throw bad('"triage" is a full diff: leave from out');
			}
			await this.#followHead();
			const target = this.#triageAt();
			const at = progress.patchsets.find((p) => p.revision === target.revision);
			return { target, to: at?.number ?? null, since: null };
		}
		// The head dot only when the PR moved past the review's head; else
		// the review's own snapshot, as the page shows no head dot then.
		const headMoved =
			!this.options.asOf && this.#meta.headOid !== this.#snapshot.head;
		// A `from` that is none of the reviewer's is refused before any read.
		if (typeof c.from === "number") recordOf(c.from);
		const target =
			c.to === "head"
				? headMoved
					? await this.#headSnapshot(checkOid(this.#meta.headOid))
					: this.#snapshot
				: c.to !== undefined
					? await this.#snapshotOf(recordOf(c.to))
					: this.#snapshot;
		const to =
			typeof c.to === "number"
				? c.to
				: (progress.patchsets.find((p) => p.revision === target.revision)
						?.number ?? null);
		if (c.from === undefined) return { target, to, since: null };
		const newest = [...progress.patchsets].sort(
			(a, b) => b.number - a.number,
		)[0];
		// "Since my last pass" with nothing pushed: say so, never the pass itself.
		if (
			c.from === "last" &&
			c.to === "head" &&
			newest &&
			newest.revision === target.revision
		) {
			return { target, to, since: newest, nothingPushed: newest };
		}
		let since: PatchsetRecord;
		if (c.from === "last") {
			const before = [...progress.patchsets]
				.sort((a, b) => a.number - b.number)
				.filter(
					(p) =>
						p.revision !== target.revision && (to === null || p.number < to),
				)
				.at(-1);
			if (!before) {
				throw bad(
					"The reviewer has no pass before this head: there is only the full diff (call without from)",
				);
			}
			since = before;
		} else since = recordOf(c.from);
		if (
			(to !== null && since.number >= to) ||
			since.revision === target.revision
		) {
			throw bad(`Patch set ${since.number} isn't before the compared head`);
		}
		return { target, to, since };
	}

	/**
	 * A comparison for the agent's `diff` read (CAR-182): the full diff of
	 * the comparison #agentComparison names, or its since view, by the
	 * same reads the page's hunks come from (loadFileHunks,
	 * interdiffFileHunks, interdiffFileFacts). Nothing is written. An
	 * AgentDiffRequestError for a request it can't serve as made.
	 */
	async agentDiff(c: AgentDiffRequest): Promise<AgentDiff> {
		const { target, to, since, nothingPushed } = await this.#agentComparison(c);
		if (since === null) {
			return fullDiff(this.repo, target, to);
		}
		if (nothingPushed) {
			return {
				base: target.head,
				head: target.head,
				mergeBase: target.base,
				from: nothingPushed.number,
				to: nothingPushed.number,
				nothingPushed: nothingPushed.number,
				files: [],
				hunks: async () => {
					throw new Error("nothing pushed: no hunks");
				},
			};
		}
		const interdiff = await this.#interdiffOf(since.number, target.revision);
		const indexes = new Set([
			...target.files.map((f) => f.index),
			...interdiff.answer.files.map((f) => f.index),
		]);
		const pathOf = new Map([
			...interdiff.answer.files.map((f) => [f.index, f.path] as const),
			...target.files.map((f) => [f.index, f.path] as const),
		]);
		// Where LEFT lines are: the head's own full diff says, never the
		// interdiff, whose old side is the earlier patch set's.
		const basePaths = new Map(
			target.files.map((f) => [f.index, f.oldPath ?? f.path] as const),
		);
		const binary = new Set(
			target.files.filter((f) => f.binary).map((f) => f.index),
		);
		const files: AgentDiff["files"] = [...indexes]
			.sort((a, b) => a - b)
			.map((index) => {
				const path = pathOf.get(index) as string;
				const basePath = basePaths.get(index);
				const base = basePath === undefined ? {} : { basePath };
				let facts: ReturnType<typeof interdiff.facts>;
				try {
					facts = interdiff.facts(index);
				} catch {
					// Not known to the answer: listed as changed, never as unchanged.
					return { index, path, ...base, changed: true };
				}
				// What the page's since view shows of it: its changes since
				// (CAR-444). Listed whenever it shows something.
				let shown = false;
				try {
					shown = interdiff.changed(index).hunks.length > 0;
				} catch {
					shown = true;
				}
				return {
					index,
					path,
					...base,
					...(facts.oldPath !== undefined ? { oldPath: facts.oldPath } : {}),
					...(binary.has(index) ? { binary: true } : {}),
					changed: facts.changed,
					shown: facts.changed || shown,
					...(facts.labels.length > 0 ? { changes: facts.labels } : {}),
				};
			});
		return {
			base: since.head,
			head: target.head,
			mergeBase: target.base,
			from: since.number,
			to,
			interdiff: interdiff.answer.interdiff,
			files,
			hunks: async (index) => interdiff.changed(index),
		};
	}

	/**
	 * The since view a question was asked in (its target and earlier patch
	 * set), for the agent's hunk (CAR-590): the commits and merge bases the
	 * anchor is placed by, and one file's since hunks, the page's
	 * (#interdiffOf's `changed`, as `diff` reads them), computed for that
	 * file only. Nothing is written. Throws when it can't be served.
	 */
	async agentSinceFile(view: {
		target: AgentViewTarget;
		since: number;
	}): Promise<AgentSinceFile> {
		const { target, since } = await this.#agentComparison({ view });
		if (since === null) throw new Error("not a since view");
		const interdiff = await this.#interdiffOf(since.number, target.revision);
		const answered = interdiff.answer.files;
		const indexOf = (path: string, on: "head" | "earlier"): number | null => {
			if (on === "head") {
				return (
					target.files.find((f) => f.path === path)?.index ??
					answered.find((f) => f.path === path)?.index ??
					null
				);
			}
			// Its path at the earlier patch set: the interdiff's old path, else its own.
			const indexes = new Set([
				...target.files.map((f) => f.index),
				...answered.map((f) => f.index),
			]);
			const pathOf = new Map([
				...answered.map((f) => [f.index, f.path] as const),
				...target.files.map((f) => [f.index, f.path] as const),
			]);
			for (const index of [...indexes].sort((a, b) => a - b)) {
				let oldPath: string | undefined;
				try {
					oldPath = interdiff.facts(index).oldPath;
				} catch {
					continue;
				}
				if ((oldPath ?? pathOf.get(index)) === path) return index;
			}
			return null;
		};
		return {
			head: target.head,
			base: since.head,
			mergeBase: target.base,
			sinceMergeBase: since.mergeBase,
			interdiff: interdiff.answer.interdiff,
			hunks: async (path, on) => {
				const index = indexOf(path, on);
				return index === null ? null : interdiff.changed(index);
			},
		};
	}

	/**
	 * The reviewer's coverage of a comparison, for the agent's `progress`
	 * (CAR-451): the one `diff` would read for the same from/to
	 * (#agentComparison), or a question's own view (`view`: its target,
	 * and the patch set its since view compares from, if any). The full
	 * view as the page serves it (coverage: /review, ?patchset=, ?head=
	 * with the engine's carries), or the since view as the page counts
	 * it: the engine's answer (#interdiffOf, the /rereview one), its
	 * carries laid over a head that is no patch set yet (shownView), its
	 * units (unitsOf) and its bar (sinceProgress). Nothing is written.
	 */
	async agentProgress(c: AgentProgressRequest): Promise<AgentProgressRead> {
		let at: AgentViewTarget | undefined;
		let to: number | null;
		let since: PatchsetRecord | null;
		let nothingPushed: PatchsetRecord | undefined;
		if ("view" in c) {
			const { patchsets } = await this.#progress();
			const bad = (message: string) => new AgentDiffRequestError(message);
			const recordOf = (n: number) => {
				const r = patchsets.find((p) => p.number === n);
				if (!r) throw bad(`No patch set ${n}`);
				return r;
			};
			at = c.view.target;
			to =
				"patchset" in at
					? recordOf(at.patchset).number
					: (patchsets.find((p) => p.head === (at as { head: string }).head)
							?.number ?? null);
			since = c.view.since === null ? null : recordOf(c.view.since);
		} else {
			const read = await this.#agentComparison(c);
			({ to, since, nothingPushed } = read);
			at =
				read.target === this.#snapshot
					? undefined
					: to !== null
						? { patchset: to }
						: { head: checkOid(read.target.head) };
		}
		const { base, head, view, carries } = await this.coverage(at);
		if (since === null) {
			return {
				base,
				head,
				from: null,
				to,
				view,
				...(carries ? { carries } : {}),
			};
		}
		if (nothingPushed) {
			return {
				base: head,
				head,
				from: nothingPushed.number,
				to: nothingPushed.number,
				nothingPushed: nothingPushed.number,
				view,
				since: {
					units: [],
					progress: sinceProgress([]),
					interdiff: "available",
				},
			};
		}
		if (
			since.revision === view.revision ||
			(to !== null && since.number >= to)
		) {
			throw new AgentDiffRequestError(
				`Patch set ${since.number} isn't before the compared head`,
			);
		}
		const { answer } = await this.#interdiffOf(since.number, view.revision);
		const shown = view.patchset === null ? overlayCarries(view, answer) : view;
		const units = unitsOf(answer, shown);
		return {
			base: since.head,
			head,
			from: since.number,
			to,
			view: shown,
			since: {
				units,
				progress: sinceProgress(units),
				interdiff: answer.interdiff,
			},
		};
	}

	/**
	 * The reviewer's patch sets, read now, which one the review's snapshot
	 * is (null: a head that is no patch set yet), and the PR's head as last
	 * read (the page's head dot when it is newer than the snapshot's).
	 */
	async agentPatchsets(): Promise<{
		patchsets: PatchsetRecord[];
		current: number | null;
		prHead: { commit: string; newer: boolean };
	}> {
		const { patchsets } = await this.#progress();
		const revision = this.#snapshot.revision;
		const headOid = this.#meta.headOid;
		return {
			patchsets,
			current: patchsets.find((p) => p.revision === revision)?.number ?? null,
			prHead: {
				commit: headOid,
				newer: !this.options.asOf && headOid !== this.#snapshot.head,
			},
		};
	}

	/**
	 * Every thread of read `readId` placed on the review's snapshot (its
	 * patch set `current`, else its head), as the page places them there:
	 * waits for the placing, resolved threads included; `resolvedFailed`
	 * says why the resolved ones couldn't be placed.
	 */
	async agentPlacedAtHead(
		readId: string,
		current?: number | null,
	): Promise<{
		placed: Map<string, ThreadPlacement>;
		resolvedFailed?: string;
	}> {
		const ps =
			current !== undefined ? current : (await this.agentPatchsets()).current;
		const to =
			ps !== null ? { patchset: ps } : { head: checkOid(this.#snapshot.head) };
		const jobOf = () => {
			const key =
				"patchset" in to
					? this.#patchsets.find((p) => p.number === to.patchset)?.revision
					: `head:${to.head}`;
			return this.#placing.get(`${key}|${readId}`);
		};
		let answer = await this.placements(to, readId);
		if ("pending" in answer || !answer.complete) {
			await jobOf()?.settled;
			answer = await this.placements(to, readId);
		}
		if ("pending" in answer) throw new Error("The threads aren't placed yet");
		const failed = jobOf()?.resolvedFailed;
		return {
			placed: new Map(answer.threads.map((t) => [t.id, t.placement])),
			...(failed ? { resolvedFailed: failed } : {}),
		};
	}

	/**
	 * The since view's unchanged lines `newFrom..newTo` of file `index` of
	 * the snapshot with this `revision`: the interdiff's from patch set
	 * `from` (engine.ts, interdiffFileContext), numbered as its hunks are.
	 */
	async interdiffContext(
		from: number,
		revision: string,
		index: number,
		newFrom: number,
		newTo: number,
	): Promise<DiffLine[]> {
		const snapshot = this.#current(revision);
		const since = (await this.#progress()).patchsets.find(
			(p) => p.number === from,
		);
		if (!since) throw new RangeError(`No patch set ${from}`);
		const { answer, traced } = await this.#sinceAnswer(since, snapshot);
		const context = interdiffFileContext(traced, answer, index, newFrom, newTo);
		if (context === "none") return [];
		if (context !== "untouched") return context;
		const text = await loadNewText(this.repo, snapshot, index);
		return contextLines(
			text.newLines,
			text.newLines,
			[],
			newFrom,
			newTo,
			text.noNewlineAtEnd,
		);
	}

	/**
	 * What a viewed head is compared with: the base branch's tip, or a
	 * landed or closed PR's base as GitHub recorded it (fetchPr's frozen
	 * base, CAR-527), which the tip has moved past: against the tip a
	 * merged head would show no changes at all.
	 */
	async #baseTip(): Promise<string> {
		const { state, baseOid, baseBranch } = this.#meta;
		const frozen =
			state !== "OPEN" &&
			baseOid !== undefined &&
			(await ensureCommit(this.repo, baseOid, this.#stop.signal));
		return frozen ? baseOid : `refs/remotes/origin/${baseBranch}`;
	}

	/**
	 * The snapshot of `oid` against the base branch's tip: the current
	 * one, a kept one, or built now and kept (by snapshot id, so two asks
	 * build once). A commit the clone lacks is fetched by OID.
	 */
	async #headSnapshot(oid: string): Promise<Snapshot> {
		checkOid(oid);
		const signal = this.#stop.signal;
		const tip = await this.#baseTip();
		const mergeBase = async () =>
			(
				await runGit(this.repo, ["merge-base", tip, oid], {
					signal,
				})
			).trim();
		let base: string;
		try {
			base = await mergeBase();
		} catch (error) {
			if (!(await ensureCommit(this.repo, oid, signal))) {
				if (signal.aborted) throw error;
				// Not fetched: gone from GitHub, or GitHub couldn't be read
				// (which throws, to try again).
				throw (await commitOnGithub(this.#meta, oid, { signal }))
					? error
					: new CommitGoneError(oid);
			}
			base = await mergeBase();
		}
		return this.#snapshotOn(base, oid);
	}

	/** The snapshot of `base`..`oid`: the current one, a kept one, or built now and kept. */
	async #snapshotOn(base: string, oid: string): Promise<Snapshot> {
		const revision = snapshotId(base, oid);
		if (this.#snapshot.revision === revision) return this.#snapshot;
		const kept = this.#snapshots.get(revision);
		if (kept) return kept;
		const snapshot =
			this.#triaged?.revision === revision
				? this.#triaged
				: await this.#built(base, oid);
		// Another ask may have kept it meanwhile: one object for all.
		const same = this.#snapshots.get(revision);
		if (same) return same;
		this.#snapshots.set(revision, snapshot);
		return snapshot;
	}

	/** The snapshot of `base`..`oid`, built once for those asking together, and not kept. */
	#built(base: string, oid: string): Promise<Snapshot> {
		const revision = snapshotId(base, oid);
		let building = this.#building.get(revision);
		if (!building) {
			building = buildSnapshot(this.repo, base, oid).finally(() =>
				this.#building.delete(revision),
			);
			this.#building.set(revision, building);
		}
		return building;
	}

	/**
	 * A snapshot of `base`..`head` holding only `path`'s file, for an agent
	 * conversation opened on an earlier comparison (CAR-53): fileSnapshot,
	 * the page's renames, diff options and encoding for that one file;
	 * `base` null: `head`'s merge base with the base branch, as a viewed
	 * head's snapshot takes it (#headSnapshot). A commit the clone lacks
	 * (a force-push dropped it) is fetched by OID (ensureCommit); one that
	 * can't be is remembered for a while, so follow-ups don't each wait out
	 * the fetch. Never kept (#snapshots, #building): an agent's read never
	 * becomes a patch set or a write's target. Throws when it can't be read.
	 */
	async #agentFileSnapshot(
		base: string | null,
		head: string,
		path: string,
	): Promise<Snapshot> {
		checkOid(head);
		if (base !== null) checkOid(base);
		if (!isSafePath(path)) throw new Error("its path isn't a safe one");
		const from = base ?? (await this.#agentHeadBase(head));
		await this.#agentCommit(head);
		checkOid(from);
		await this.#agentCommit(from);
		return fileSnapshot(this.repo, from, head, path);
	}

	/**
	 * `head`'s own merge base with the base branch, as a viewed head's
	 * snapshot takes it (#headSnapshot): what the page diffs a head no
	 * patch set has against, so what an agent's LEFT anchor there names
	 * (CAR-315). A commit the clone lacks is fetched by OID (#agentCommit).
	 * A checked OID; throws when it can't be read.
	 */
	async #agentHeadBase(head: string): Promise<string> {
		checkOid(head);
		await this.#agentCommit(head);
		const base = (
			await runGit(this.repo, ["merge-base", await this.#baseTip(), head], {
				signal: this.#stop.signal,
			})
		).trim();
		checkOid(base);
		return base;
	}

	/** Commits an agent's file snapshot couldn't fetch, until when (ms). */
	readonly #unfetchable = new Map<string, number>();

	/** Throws unless `oid` is in the clone, fetched by OID if need be. */
	async #agentCommit(oid: string): Promise<void> {
		const until = this.#unfetchable.get(oid);
		if (until !== undefined && Date.now() < until) {
			throw new Error(`commit ${oid} can't be fetched (tried just now)`);
		}
		const signal = this.#stop.signal;
		const present = await ensureCommit(this.repo, oid, signal);
		if (present) {
			this.#unfetchable.delete(oid);
			return;
		}
		if (signal.aborted) throw new Error("this review is closing");
		this.#unfetchable.set(oid, Date.now() + UNFETCHABLE_MS);
		throw new Error(`commit ${oid} is not in crb's clone and can't be fetched`);
	}

	/**
	 * What a since answer reads of the patch sets up to `since`, folded
	 * once per request: the progress and the earlier patch sets with their
	 * states (latest first).
	 */
	async #walkOf(since: PatchsetRecord): Promise<SinceWalk> {
		// The patch sets' snapshots first: the fold reads their old-format
		// marks through them (fold.ts), kept for the walk back.
		await Promise.all(
			(await this.#progress()).patchsets
				.filter((record) => record.number <= since.number)
				.map((record) => this.#snapshotOf(record)),
		);
		const progress = await this.#progress("all");
		return { progress, earlier: await this.#earlierOf(since, progress) };
	}

	/** The engine's state-free result for `since` → `target`: cached, or computed once. */
	async #traced(
		since: PatchsetRecord,
		target: Snapshot,
		walk?: SinceWalk,
	): Promise<Traced> {
		const { progress, earlier } = walk ?? (await this.#walkOf(since));
		// Keyed by the earlier patch sets the trace walks: those with a
		// human state (CAR-418); one gaining one is another key.
		const pair = `${since.revision}:${target.revision}:`;
		const key = traceKey(since, target, earlier);
		let pending = this.#tracing.get(key);
		if (!pending) {
			// One trace per comparison held: a newer walk replaces the older.
			for (const k of this.#tracing.keys()) {
				if (k.startsWith(pair)) this.#tracing.delete(k);
			}
			// Shared: whoever waits on it shows its step (activity.ts).
			pending = shared(async () => {
				const cached = await this.#cache.get(key);
				if (cached) return cached;
				let done: Traced | undefined;
				const traced = await phase("crb: since", {}, async () =>
					traceRereview(
						this.repo,
						await this.#sinceOf(since, progress),
						earlier,
						this.#targetOf(target),
						this.#stop.signal,
						{
							// Headings that came after the answer (CAR-559): kept
							// again, with them, for the next restart.
							// Never after close: its writes are settled by then.
							onLateHeadings: () => {
								if (done && !this.#stop.signal.aborted) {
									this.#cache.setInBackground(key, done);
								}
							},
						},
					),
				);
				done = traced;
				// A cache that can't be written costs the next restart a
				// computation, never the answer, which doesn't wait on it.
				this.#cache.setInBackground(key, traced);
				return traced;
			});
			this.#tracing.set(key, pending);
			pending.catch(() => this.#tracing.delete(key));
		}
		return join(pending);
	}

	/**
	 * A done job's trace replaced by `fresh` once it settles (a retrace for
	 * marks newer than the job's trace, #answerFor); a failed one fails the
	 * job, reported once. Each retrace (by its trace key) is hooked once,
	 * however often the page polls meanwhile.
	 */
	#refreshJob(job: RereviewJob, fresh: Promise<Traced>, key: string): void {
		if (job.refreshing === key) return;
		job.refreshing = key;
		const settle = () => {
			if (job.refreshing === key) job.refreshing = undefined;
		};
		const done = fresh.then(
			(traced) => {
				if (job.done) job.done = { target: job.done.target, traced };
				settle();
			},
			(error: unknown) => {
				job.error = error as Error;
				settle();
			},
		);
		job.settled = Promise.all([job.settled, done]).then(() => {});
	}

	/**
	 * The answer and the start the traced result gives under the marks of
	 * now, with the trace it used. A trace that didn't walk a patch set
	 * holding a human state now (marks of a later moment, e.g. synced from
	 * another machine) is traced again: awaited, or with `refresh` (a read
	 * that never waits on the engine) handed to it and no answer (null), so
	 * the caller says pending rather than answer short.
	 */
	async #answerFor(
		since: PatchsetRecord,
		target: Snapshot,
		traced: Traced,
		opts?: { walk?: SinceWalk },
	): Promise<
		ReturnType<typeof answerRereview> & {
			traced: Traced;
			target: TargetSnapshot;
		}
	>;
	async #answerFor(
		since: PatchsetRecord,
		target: Snapshot,
		traced: Traced,
		opts: {
			walk?: SinceWalk;
			refresh: (fresh: Promise<Traced>, key: string) => void;
		},
	): Promise<
		| (ReturnType<typeof answerRereview> & {
				traced: Traced;
				target: TargetSnapshot;
		  })
		| null
	>;
	async #answerFor(
		since: PatchsetRecord,
		target: Snapshot,
		traced: Traced,
		{
			walk,
			refresh,
		}: {
			walk?: SinceWalk;
			refresh?: (fresh: Promise<Traced>, key: string) => void;
		} = {},
	): Promise<
		| (ReturnType<typeof answerRereview> & {
				traced: Traced;
				target: TargetSnapshot;
		  })
		| null
	> {
		const { progress, earlier } = walk ?? (await this.#walkOf(since));
		const walked = new Set(traced.earlier);
		let current = traced;
		if (!carryingEarlier(earlier).every((p) => walked.has(p.number))) {
			const fresh = this.#traced(since, target, { progress, earlier });
			if (!refresh) current = await fresh;
			else {
				refresh(fresh, traceKey(since, target, earlier));
				return null;
			}
		}
		// The target with its layouts (CAR-240): the answer's pieces are cut
		// at them, and the hunks' pieces take the same.
		const laidOut = this.#targetOf(target, progress);
		return {
			...answerRereview(
				current,
				await this.#sinceOf(since, progress),
				earlier,
				laidOut,
			),
			traced: current,
			target: laidOut,
		};
	}

	/** `#traced` then `#answerFor`, the patch sets folded once. */
	async #sinceAnswer(
		since: PatchsetRecord,
		target: Snapshot,
	): Promise<
		ReturnType<typeof answerRereview> & {
			traced: Traced;
			target: TargetSnapshot;
		}
	> {
		const walk = await this.#walkOf(since);
		const traced = await this.#traced(since, target, walk);
		return this.#answerFor(since, target, traced, { walk });
	}

	async #sinceOf(
		record: PatchsetRecord,
		progress: ProgressState,
	): Promise<SincePatchset> {
		return {
			...record,
			// A patch set started before the name was recorded: taken as
			// the current one (a retarget before it can't be told).
			baseBranch: record.baseBranch ?? this.#snapshotBase,
			snapshot: await this.#snapshotOf(record),
			states: clusterStates(progress, await this.#snapshotOf(record)),
			layouts: progress.layouts.get(record.revision) ?? new Map(),
		};
	}

	/** The patch sets before `since`, latest first, for the carry's walk back. */
	async #earlierOf(
		since: PatchsetRecord,
		progress: ProgressState,
	): Promise<EarlierPatchset[]> {
		const earlier = progress.patchsets
			.filter((p) => p.number < since.number)
			.sort((a, b) => b.number - a.number);
		return Promise.all(
			earlier.map(async (record) => ({
				...record,
				snapshot: await this.#snapshotOf(record),
				states: clusterStates(progress, await this.#snapshotOf(record)),
			})),
		);
	}

	/**
	 * The engine's target: with `progress`, its own cluster layouts when it
	 * is a patch set already (CAR-240: the since view's pieces cut at them;
	 * a head that is none yet takes the carried ones, sinceLayout).
	 */
	#targetOf(snapshot: Snapshot, progress?: ProgressState): TargetSnapshot {
		const target: TargetSnapshot = {
			...snapshot,
			baseBranch: this.#meta.baseBranch,
		};
		if (progress?.patchsets.some((p) => p.revision === snapshot.revision)) {
			target.layouts = progress.layouts.get(snapshot.revision) ?? new Map();
		}
		return target;
	}

	/** PS1's start: nothing before it, nothing carried; the base branch's name. */
	#firstStart(): PatchsetStart {
		return {
			since: null,
			shape: null,
			baseBranch: this.#meta.baseBranch,
			interdiff: null,
			carried: [],
		};
	}

	/**
	 * The start of the next patch set on `snapshot`: the engine's carries
	 * from the latest patch set (awaited; cached if the page asked already).
	 */
	async #startFor(
		snapshot: Snapshot,
		progress: ProgressState,
	): Promise<PatchsetStart> {
		const since = progress.patchset;
		if (!since) return this.#firstStart();
		return (await this.#sinceAnswer(since, snapshot)).start;
	}

	/**
	 * Puts the session on `snapshot`, just started as the latest patch set:
	 * the one left behind stays readable, and the head dot, if it is this
	 * head, has nothing newer.
	 */
	#adopt(snapshot: Snapshot, progress: ProgressState): void {
		this.#noted(progress);
		if (this.#snapshot !== snapshot) {
			this.#snapshots.set(this.#snapshot.revision, this.#snapshot);
			this.#snapshot = snapshot;
			this.#snapshotBase = this.#meta.baseBranch;
			this.#commentLeft = null;
			if (this.#head?.oid === snapshot.head) {
				this.#head = { ...this.#head, mergeBase: snapshot.base, commits: 0 };
			}
		}
		this.#patchset = progress.patchset?.number ?? null;
		// A patch set past the preset's: a local change (the banner's Reset).
		const p = this.#preset;
		if (p?.patchsets && progress.patchsets.length > p.patchsets.of) {
			p.changed = true;
		}
	}

	/**
	 * What a new thread or a verdict on `snapshot` runs before its GitHub
	 * write: the start of the patch set when the snapshot is none yet (a
	 * lasting action), nothing when it is the latest. On an earlier one
	 * (read-only: the head moved back onto it, S6) a new thread is refused
	 * (409 "stale"); a verdict writes no patch set and goes on: it is
	 * GitHub's, about a commit, not a write into the patch set (`verdict`).
	 */
	#startHook(
		snapshot: Snapshot,
		{ verdict = false }: { verdict?: boolean } = {},
	): () => Promise<void> {
		return () =>
			this.#exclusive(async () => {
				try {
					const before = await this.#progress();
					const record = before.patchsets.find(
						(p) => p.revision === snapshot.revision,
					);
					if (record) {
						if (before.patchset?.revision !== snapshot.revision && !verdict) {
							throw new ReadOnlyPatchsetError(
								`Patch set ${record.number} is read-only; patch set ${before.patchset?.number} is the latest`,
							);
						}
						return;
					}
					const start = await this.#startFor(snapshot, before);
					const progress = await this.reviews.ensurePatchset(
						this.reviewId,
						this.viewer,
						snapshot,
						start,
					);
					this.#adopt(snapshot, progress);
					await this.#chapters?.carried();
				} catch (error) {
					if (error instanceof StaleSnapshotError) {
						throw new WriteRefusedError(error.message, "stale");
					}
					throw error;
				}
			});
	}

	/**
	 * The snapshot a write names by its head: the current one, else a kept
	 * one with that head (a viewed head, an earlier patch set); the current
	 * one when none has it (the write's own check refuses it as stale).
	 */
	#snapshotForWrite(commit: string): Snapshot {
		if (this.#snapshot.head === commit) return this.#snapshot;
		const kept = [...this.#snapshots.values()].filter((s) => s.head === commit);
		// By snapshot id, never by head alone: a patch set's snapshot first
		// (read-only once superseded), else the head as viewed against the
		// base branch's tip.
		const patchsets = new Set(this.#patchsets.map((p) => p.revision));
		const record = kept.find((s) => patchsets.has(s.revision));
		if (record) return record;
		const viewed =
			this.#head?.oid === commit
				? kept.find(
						(s) =>
							s.revision === snapshotId(this.#head?.mergeBase ?? "", commit),
					)
				: undefined;
		return viewed ?? kept.at(-1) ?? this.#snapshot;
	}

	/**
	 * The PR's overview from a read of GitHub (OverviewRead; its review
	 * threads come apart, `threads`). Reads take seconds, so the last one is
	 * kept: its overview is served while it is at most `maxAgeMs` old,
	 * counted from when it came in (by default at any age: it moves on with
	 * a Refresh); else a read under way that started at most that long ago;
	 * else a new read. A read whose overview failed isn't kept.
	 */
	overview(
		maxAgeMs = Number.POSITIVE_INFINITY,
		/** The page asks (its route): the read is kept while newer ones come. */
		forPage = false,
	): Promise<Omit<PrOverview, "servedAt">> {
		if (this.closed) {
			return Promise.reject(new SessionClosedError("The session is closed"));
		}
		// Asked at once, never waited for: it is in by the time GitHub's
		// overview is, or the next one says (true until it is known).
		this.#commentLeftNow();
		const read = this.#pickRead(maxAgeMs);
		if (forPage) this.#served = read;
		return read.waitFor("overview", read.overview).then((o) => ({
			...o,
			commentLeft: this.#commentLeftNow(),
		}));
	}

	/** The read overview() serves (see there). */
	#pickRead(maxAgeMs: number): OverviewRead {
		const now = Date.now();
		// 0: a new read, even if the last came in this very millisecond.
		if (maxAgeMs <= 0) return this.#read();
		const current = this.#reads.filter((r) => !this.#superseded.has(r));
		const done = current.findLast(
			(r) => r.ended !== null && now - r.ended <= maxAgeMs,
		);
		if (done) return done;
		const reading = current.findLast(
			(r) => r.ended === null && now - r.started <= maxAgeMs,
		);
		return reading ?? this.#read(undefined, this.#takeEarly(maxAgeMs));
	}

	/**
	 * Keeps `read` (GitHub's part of a read, started while the review
	 * opened) for the first read asked for within EARLY_READ_MS.
	 */
	#offerEarly(read: EarlyRead): void {
		const ref = this.#ref();
		const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
		if (
			this.closed ||
			!same(read.ref.owner, ref.owner) ||
			!same(read.ref.repo, ref.repo) ||
			read.ref.number !== ref.number ||
			read.viewer !== (this.options.viewer ?? this.viewer)
		) {
			// Another repo's name (gh answered with a renamed one's).
			this.#stopEarly(read);
			return;
		}
		this.#early = { read, until: Date.now() + EARLY_READ_MS };
	}

	/**
	 * The early read, for a read that may be `maxAgeMs` old: only the
	 * first one asked within EARLY_READ_MS of the open, and only while no
	 * part of it failed (a new read tries GitHub again); dropped otherwise.
	 */
	#takeEarly(maxAgeMs: number): EarlyRead | undefined {
		const early = this.#early;
		if (!early) return undefined;
		this.#early = null;
		const now = Date.now();
		if (
			now <= early.until &&
			now - early.read.started <= maxAgeMs &&
			!early.read.failed()
		) {
			return early.read;
		}
		this.#stopEarly(early.read);
		return undefined;
	}

	/** Stops and drops the early read, if no read took it. */
	#dropEarly(): void {
		if (this.#early) this.#stopEarly(this.#early.read);
		this.#early = null;
	}

	/** Stops `read`'s gh calls; close() waits until none runs. */
	#stopEarly(read: EarlyRead): void {
		read.abort();
		const settled = read.settled;
		this.#droppedEarly.add(settled);
		void settled.then(() => this.#droppedEarly.delete(settled));
	}

	/**
	 * The review threads of read `readId` (the overview's), once `stage` is
	 * in. An UnknownReadError when the read is no longer kept (the page
	 * reads the overview again).
	 */
	threads(readId: string, stage: ThreadsStage): Promise<ThreadsView> {
		const read = this.#reads.find((r) => r.id === readId);
		if (!read) throw new UnknownReadError(`No read ${readId}`);
		// A thread just posted is added once found (a reload's read lists it).
		if (this.#identifying.size === 0) return read.threads(stage);
		return this.threadsFound().then(() => read.threads(stage));
	}

	/**
	 * The comments of read `readId`'s threads with these ids
	 * (OverviewRead.comments). An UnknownReadError when the read is no
	 * longer kept.
	 */
	comments(readId: string, ids: string[]): Promise<CommentsView> {
		const read = this.#reads.find((r) => r.id === readId);
		if (!read) throw new UnknownReadError(`No read ${readId}`);
		return read.comments(ids);
	}

	/**
	 * The timeline of read `readId` (the overview's). An UnknownReadError
	 * when the read is no longer kept.
	 */
	timeline(readId: string): Promise<TimelineView> {
		const read = this.#reads.find((r) => r.id === readId);
		if (!read) throw new UnknownReadError(`No read ${readId}`);
		return read.waitFor("timeline", read.timeline);
	}

	/**
	 * Whether this session writes to GitHub: never as of a cutoff (the past
	 * can't be answered), nor as `--viewer` someone else (the write would be
	 * the gh login's, not theirs).
	 */
	writes(): PrOverview["writes"] {
		if (this.options.asOf) return "as-of";
		// An earlier review, or this one once a Reset moved the PR on.
		if (this.options.review || this.#resetAway) return "old-review";
		const { viewer } = this.options;
		if (viewer !== undefined && slugify(viewer) !== this.viewer)
			return "viewer";
		return "on";
	}

	/**
	 * Replies to a thread on GitHub (threadWrites.ts), after any write to
	 * the same thread still running: a resend waits for the first attempt,
	 * then finds it posted.
	 */
	replyToThread(
		threadId: string,
		req: ReplyRequest,
		keep?: KeepDeps,
	): Promise<ThreadUpdate> {
		return this.#threadExclusive(threadId, () =>
			replyToThread(
				this.#commentTarget(this.#writeTarget(), keep),
				threadId,
				req,
			),
		);
	}

	/** Resolves or unresolves a thread on GitHub (threadWrites.ts), in turn. */
	setThreadResolved(
		threadId: string,
		resolved: boolean,
	): Promise<ThreadUpdate> {
		return this.#mergeAffecting(
			this.#threadExclusive(threadId, () =>
				setResolved(this.#writeTarget(), threadId, resolved),
			),
		);
	}

	/** Edits a comment of a thread on GitHub (threadWrites.ts), in turn. */
	editThreadComment(
		threadId: string,
		commentId: string,
		req: EditRequest,
	): Promise<ThreadUpdate> {
		return this.#threadExclusive(threadId, () =>
			editComment(this.#writeTarget(), threadId, commentId, req),
		);
	}

	/** Deletes a comment of a thread on GitHub (threadWrites.ts), in turn. */
	deleteThreadComment(
		threadId: string,
		commentId: string,
	): Promise<DeleteAnswer> {
		// The last comment takes its thread along: one conversation fewer.
		return this.#mergeAffecting(
			this.#threadExclusive(threadId, () =>
				deleteThreadComment(this.#writeTarget(), threadId, commentId),
			),
		);
	}

	/**
	 * Starts a thread on GitHub (newThreads.ts), after any new thread
	 * still being started: a resend waits for the first attempt, then
	 * finds it posted.
	 */
	startThread(
		req: NewThreadRequest,
		keep?: KeepDeps,
		/**
		 * The answer once its thread's id is known, made whole (the route's
		 * agent link): a post's at once, a just-posted one's when found.
		 */
		link: Link = async (answer) => answer,
	): Promise<NewThreadAnswer> {
		// Posted already, its thread being found: a resend is answered by
		// that, never waiting for the posts behind it (nor posting).
		const known = this.#identifying.get(req.clientId);
		if (known !== undefined) {
			return known.catch(() => this.#startThread(req, keep, link));
		}
		return this.#startThread(req, keep, link);
	}

	#startThread(
		req: NewThreadRequest,
		keep: KeepDeps | undefined,
		link: Link,
	): Promise<NewThreadAnswer> {
		return this.#mergeAffecting(
			this.#threadExclusive(NEW_THREADS, async () => {
				const target = this.#commentTarget(
					this.#newThreadTarget(req.commit),
					keep,
				);
				const out = await startThread(
					{
						...target,
						identify: (clientId, full) =>
							this.#identify(clientId, full.then(link)),
					},
					req,
				);
				return out.pending ? out : link(out);
			}),
		);
	}

	/**
	 * A just-posted thread's full answer on its way (CAR-603): served to
	 * the page's findThread and to a resend until it settles; the session
	 * closes after it. A failure leaves the next ask to find it again.
	 */
	#identify(clientId: string, full: Promise<NewThreadAnswer>): void {
		this.#identifying.set(clientId, full);
		const done = () => {
			if (this.#identifying.get(clientId) === full) {
				this.#identifying.delete(clientId);
			}
		};
		void full.then(done, done);
		this.#followUp(() => full);
	}

	/**
	 * Once every just-posted thread being found is (or failed): a read of
	 * the threads, or of the agent conversations, that a reload asks for
	 * meanwhile lists it, its conversation joined (CAR-603).
	 */
	async threadsFound(): Promise<void> {
		while (this.#identifying.size > 0) {
			await Promise.allSettled([...this.#identifying.values()]);
		}
	}

	/**
	 * The thread a post under `clientId` started, or null (newThreads.ts,
	 * findThread): after any new thread still being started, so a post
	 * still on its way is found once it lands. It never posts. One just
	 * posted: its full answer once its id is in (CAR-603).
	 */
	findThread(clientId: string): Promise<NewThreadAnswer | null> {
		const find = () =>
			this.#threadExclusive(NEW_THREADS, () => {
				const known = this.#identifying.get(clientId);
				if (known !== undefined) {
					return known.catch(() => this.#find(clientId));
				}
				return this.#find(clientId);
			});
		const known = this.#identifying.get(clientId);
		return known !== undefined ? known.catch(find) : find();
	}

	#find(clientId: string): Promise<NewThreadAnswer | null> {
		return findThread(this.#newThreadTarget(this.#snapshot.head), clientId);
	}

	/**
	 * `target`, keeping the viewer's review request after their comment
	 * posts (keepAfterComment, from Home's cached set `keep`).
	 */
	#commentTarget<T extends ThreadWriteTarget>(target: T, keep?: KeepDeps): T {
		if (!keep) return target;
		return {
			...target,
			commented: () => keepAfterComment(keep, target.ref, target.viewer),
		};
	}

	/**
	 * What GitHub says about merging the PR (VerdictFacts), read only when
	 * asked (the Final Verdict tab; never on first open): its GraphQL read
	 * and the base branch's rule at once, a failed rule read giving none.
	 * Kept like the overview: served while at most `maxAgeMs` old (by
	 * default at any age), else a read under way that started no longer
	 * ago, else a new read. A Refresh or a verdict landing drops it; a
	 * failed read isn't kept.
	 */
	verdict(maxAgeMs = Number.POSITIVE_INFINITY): Promise<VerdictFacts> {
		if (this.closed) {
			return Promise.reject(new SessionClosedError("The session is closed"));
		}
		return this.#verdictFacts(maxAgeMs).then((facts) => this.#withSince(facts));
	}

	/**
	 * `facts` with what changed since the reviewer's verdict (sinceTarget,
	 * sinceOf): the engine's answer from the verdict's patch set to the
	 * head a verdict goes on now, asked now (pending while it computes,
	 * never waited for; a failure says so). Public for a reopening
	 * review's own read of the facts (reopenReads.ts, CAR-546).
	 */
	withSince(facts: VerdictFacts): Promise<VerdictFacts> {
		if (this.closed) {
			return Promise.reject(new SessionClosedError("The session is closed"));
		}
		return this.#withSince(facts);
	}

	async #withSince(facts: VerdictFacts): Promise<VerdictFacts> {
		const target = sinceTarget({
			verdict: facts.yourVerdict,
			patchsets: this.#patchsets,
			head: this.#head
				? { oid: this.#head.oid, mergeBase: this.#head.mergeBase }
				: null,
		});
		if (!target) return { ...facts, since: null };
		let answer: Parameters<typeof sinceOf>[1];
		try {
			answer = await this.rereview(
				target.patchset,
				target.to.patchset === null
					? { head: target.to.head }
					: { patchset: target.to.patchset },
			);
		} catch (error) {
			if (error instanceof SessionClosedError) throw error;
			answer = {
				error:
					error instanceof Error && error.message
						? error.message
						: "The comparison failed",
			};
		}
		return { ...facts, since: sinceOf(target, answer) };
	}

	/** The kept read of GitHub's verdict facts, or a new one (see verdict). */
	#verdictFacts(maxAgeMs: number): Promise<VerdictFacts> {
		const now = Date.now();
		const last = this.#verdictRead;
		if (
			last &&
			maxAgeMs > 0 &&
			now - (last.ended ?? last.started) <= maxAgeMs
		) {
			return last.facts;
		}
		const read: VerdictReadState = {
			started: now,
			ended: null,
			facts: this.#readVerdict(),
		};
		this.#verdictRead = read;
		read.facts.then(
			() => {
				read.ended = Date.now();
			},
			() => {
				if (this.#verdictRead === read) this.#verdictRead = null;
			},
		);
		return read.facts;
	}

	async #readVerdict(): Promise<VerdictFacts> {
		const { asOf, viewer } = this.options;
		const ref = this.#ref();
		const signal = this.#stop.signal;
		const [read, rule] = await Promise.all([
			asOf
				? fetchVerdictAsOf(ref, this.#meta.headOid, { signal })
				: fetchVerdict(ref, { signal }),
			// Present-only: not read as of a cutoff. Any failure is no rule.
			asOf
				? null
				: fetchRuleReads(ref, this.#meta.baseBranch, { signal }).then(
						ruleOf,
						() => null,
					),
		]);
		return mapVerdict({
			read,
			rule,
			viewer: viewer ?? this.viewer,
			asOf,
			fetchedAt: new Date().toISOString(),
		});
	}

	/**
	 * Sends the reviewer's verdict to GitHub (verdict.ts), after any
	 * verdict still being sent: a resend waits for the first attempt, then
	 * finds it sent. `handoff`: Home's set, for `req.next`'s hand-off.
	 * `beforePost`: VerdictTarget's.
	 */
	submitVerdict(
		req: VerdictRequest,
		handoff?: HandoffDeps,
		beforePost?: () => Promise<void>,
	): Promise<VerdictAnswer> {
		// A review can unblock the merge (a required approval), or block it.
		return this.#mergeAffecting(
			this.#threadExclusive(VERDICTS, async () => {
				// A verdict on the PR's head past the latest patch set (Approve
				// again on it): its snapshot, built if no view or answer has yet,
				// so the verdict starts its patch set.
				// Null as of a cutoff or pinned. A failed build leaves the
				// verdict's own check to refuse it (stale).
				if (this.#head?.oid === req.commit) {
					await this.#headSnapshot(req.commit).catch(() => {});
				}
				return submitVerdict(
					{
						...this.#verdictTarget(req.commit),
						...(handoff ? { handoff } : {}),
						...(beforePost ? { beforePost } : {}),
					},
					req,
				);
			}),
		);
	}

	/**
	 * What the merge banner offers now (merge.ts mergeFactsOf), from a new
	 * GitHub read each time it is asked (the page asks on load, on Refresh
	 * and with the head check). Nothing where this session doesn't write
	 * (as of a cutoff, as --viewer someone else); a failed read offers
	 * nothing either, with why (never an HTTP failure: the banner is extra).
	 */
	mergeFacts(fresh = false): Promise<MergeFacts> {
		return this.#mergeReadShared(fresh).then((r) => r.facts);
	}

	#mergeReadShared(fresh: boolean): Promise<MergeReadAnswer> {
		if (this.closed) {
			return Promise.reject(new SessionClosedError("The session is closed"));
		}
		// Shared by every page of the review asking at once (tabs, a focus,
		// a poll): one GitHub read while one is out. `fresh` never joins
		// one that started before (the first click's check, after a write).
		const out = this.#mergeRead;
		if (out && !fresh) return out;
		const read = this.#readMergeFacts();
		this.#mergeRead = read;
		const done = () => {
			if (this.#mergeRead === read) this.#mergeRead = null;
		};
		void read.then(done, done);
		return read;
	}

	#mergeRead: Promise<MergeReadAnswer> | null = null;

	/**
	 * A write that can change whether the PR may merge (a required
	 * conversation resolution or approval, CAR-526): once it's settled, the page's next
	 * merge read asks GitHub anew instead of joining one that started
	 * before GitHub had it, and a merge reads GitHub first (CAR-598).
	 */
	#mergeAffecting<T>(write: Promise<T>): Promise<T> {
		const settled = () => {
			this.#mergeRead = null;
			this.#forgetMergeRead();
		};
		void write.then(settled, settled);
		return write;
	}

	async #readMergeFacts(): Promise<MergeReadAnswer> {
		if (this.writes() !== "on") return { facts: noMerge(), known: null };
		const generation = this.#mergeGeneration;
		const at = Date.now();
		// The same read a reopening review answers with (reopenReads.ts).
		const { facts, ids, read } = await readMergeFacts(
			this.#ref(),
			this.viewer,
			this.#stop.signal,
		).catch((error: unknown) => {
			throw this.closed
				? new SessionClosedError("The session is closed")
				: error;
		});
		const known =
			ids?.pr && read && !facts.error ? { facts, ids, read, at } : null;
		// Only a read that started after the last merge-affecting write
		// counts as what GitHub says now, and never over one that started
		// after it (a poll landing after the first click's check).
		if (
			known &&
			generation === this.#mergeGeneration &&
			(this.#mergeKnown === null || this.#mergeKnown.at <= at)
		) {
			this.#mergeKnown = known;
		}
		return { facts, known };
	}

	/**
	 * The last merge read's facts, ids and GitHub's answer (CAR-598): what
	 * the page was shown, which a merge may go on without reading again.
	 */
	#mergeKnown: MergeKnown | null = null;
	/** Bumped by every write that may change the merge facts. */
	#mergeGeneration = 0;

	#forgetMergeRead() {
		this.#mergeKnown = null;
		this.#mergeGeneration++;
	}

	/**
	 * The last merge read, when a merge request may go on it without
	 * reading GitHub first (CAR-598): it started at most
	 * MERGE_FACTS_TRUST_MS ago, after any write that could change it, and
	 * offered exactly this request's action on exactly its head. GitHub
	 * still checks the head (expectedHeadOid) and whether it may merge; a
	 * branch delete always reads first (GitHub checks no head for it).
	 */
	#trustedMergeRead(req: MergeRequest): MergeKnown | null {
		const known = this.#mergeKnown;
		if (!known || Date.now() - known.at > MERGE_FACTS_TRUST_MS) return null;
		const offer =
			req.action === "merge"
				? "merge"
				: req.action === "enqueue"
					? "enqueue"
					: req.action === "dequeue"
						? "queued"
						: null;
		if (offer === null || known.facts.offer !== offer) return null;
		if ("headOid" in req && known.facts.headOid !== req.headOid) return null;
		return known;
	}

	/** Remembers the viewer's merge choices on this repo (merge.ts). */
	async setMergePrefs(prefs: MergePrefs): Promise<void> {
		if (this.writes() !== "on") {
			throw new WriteRefusedError("This view doesn't write", "writes-off");
		}
		const { owner, repo } = this.#ref();
		await saveMergePrefs(this.viewer, owner, repo, prefs);
	}

	/**
	 * One merge write on the reviewer's click (CAR-454): merge (with the
	 * head the page shows as GitHub's expectedHeadOid, so it never merges
	 * a head they haven't seen), add to or remove from the merge queue, or
	 * delete the merged head branch. Ids come from GitHub's merge read,
	 * never from the page: the last one when it is recent and offered this
	 * on this head (#trustedMergeRead), else a fresh one first. Nothing is
	 * retried. Answers the facts after it: a merge or an enqueue from
	 * GitHub's answer to it, with a new read started behind (CAR-598);
	 * the others from a new read.
	 */
	merge(req: MergeRequest): Promise<MergeFacts> {
		return this.#threadExclusive(MERGES, async () => {
			if (this.closed) throw new SessionClosedError("The session is closed");
			if (this.writes() !== "on") {
				throw new WriteRefusedError("This view doesn't write", "writes-off");
			}
			let known = this.#trustedMergeRead(req);
			if (!known) {
				const fresh = await this.#mergeReadShared(true);
				if (!fresh.known) {
					throw new GhError(fresh.facts.error ?? "GitHub couldn't be read");
				}
				known = fresh.known;
			}
			const { facts: before, ids, read } = known;
			const { owner, repo } = this.#ref();
			let answer: Record<string, unknown> | null = null;
			let prefs = read.prefs;
			try {
				switch (req.action) {
					case "merge":
						answer = await postMergeWrite(
							mergeWriteArgs.merge(
								ids.pr,
								req.headOid,
								req.method,
								req.message,
							),
							"the merge",
						);
						prefs = {
							...prefs,
							method: req.method,
							edit: req.message !== undefined,
						};
						await saveMergePrefs(this.viewer, owner, repo, prefs).catch(
							() => {},
						);
						break;
					case "enqueue":
						answer = await postMergeWrite(
							mergeWriteArgs.enqueue(ids.pr, req.headOid),
							"adding the PR to the merge queue",
						);
						break;
					case "dequeue":
						await postMergeWrite(
							mergeWriteArgs.dequeue(ids.pr),
							"removing the PR from the merge queue",
						);
						break;
					case "delete-branch":
						if (before.offer !== "delete-branch" || !ids.headRef) {
							throw new WriteRefusedError(
								"The branch can't be deleted",
								"gone",
							);
						}
						await postMergeWrite(
							mergeWriteArgs.deleteRef(ids.headRef),
							"deleting the branch",
						);
						break;
				}
			} finally {
				// Refused (the head moved, …), landed or maybe landed: the next
				// merge reads GitHub first, and the next ask never joins a read
				// that started before the write.
				this.#forgetMergeRead();
				this.#mergeRead = null;
			}
			this.#verdictRead = null;
			// What GitHub says now: merged, queued, or the branch gone.
			const after = mergeFactsAfter(read.repository, prefs, req.action, answer);
			if (!after) return this.mergeFacts(true);
			// GitHub's answer says it: the page has it at once, and the
			// banner's next ask joins this read (never waited for here).
			this.mergeFacts(true).catch(() => {});
			return after;
		});
	}

	#verdictTarget(commit: string): VerdictTarget {
		const write = this.#writeTarget();
		// The snapshot the verdict is checked against (the one its head
		// names: the session's, or a viewed head's), even if a Refresh moves
		// the session's while it runs. On the PR's head, the head as it is
		// against the base now (what the since line compared with): a patch
		// set's snapshot only when it is that one, so a head moved back onto
		// a patch set's after the base moved (or retargeted, S7) starts its
		// own patch set.
		const viewed =
			this.#head?.oid === commit
				? (this.#snapshots.get(snapshotId(this.#head.mergeBase, commit)) ??
					(this.#snapshot.revision === snapshotId(this.#head.mergeBase, commit)
						? this.#snapshot
						: undefined))
				: undefined;
		const snapshot = viewed ?? this.#snapshotForWrite(commit);
		return {
			ref: write.ref,
			prUrl: write.prUrl,
			viewer: write.viewer,
			writes: write.writes,
			head: snapshot.head,
			startPatchset: this.#startHook(snapshot, { verdict: true }),
			sent: (clientId) => this.#verdicts.get(clientId),
			rememberSent: (clientId, record) => this.#verdicts.set(clientId, record),
			firstAttempt: (clientId) => this.#verdictAttempts.get(clientId),
			setFirstAttempt: (clientId, at) =>
				this.#verdictAttempts.set(clientId, at),
			inDoubt: write.inDoubt,
			setInDoubt: write.setInDoubt,
			claimedIds: (except) =>
				new Set(
					[...this.#verdicts]
						.filter(([clientId]) => clientId !== except)
						.map(([, r]) => r.answer.review.id),
				),
			setPendingReview: write.setPendingReview,
			landed: () => this.#verdictLanded(),
		};
	}

	/** GitHub has a review the kept reads lack: read again when next asked, not now (no answer waits for it). */
	#verdictLanded(): void {
		this.#verdictRead = null;
		for (const read of this.#reads) this.#superseded.add(read);
	}

	/**
	 * Whether new comments may go on LEFT lines (PrOverview.commentLeft):
	 * whether GitHub's merge base for the snapshot's head (its compare of
	 * the base branch and it, which a LEFT line resolves against) is the
	 * snapshot's left side. They differ when the base moved on past what
	 * the snapshot shows: a pinned head, a started patch set.
	 * One compare per snapshot, asked lazily; a failed one is asked again
	 * after COMMENT_LEFT_RETRY_MS (a POST meanwhile gets its failure, a
	 * 502). Where nothing is written (as of a cutoff, --viewer someone
	 * else) it isn't asked: true.
	 */
	commentLeft(snapshot: Snapshot = this.#snapshot): Promise<boolean> {
		if (this.writes() !== "on") return Promise.resolve(true);
		// A write asks again at once rather than take a failure as the answer.
		if (this.#commentLeft?.failedAt !== undefined) this.#commentLeft = null;
		return this.#askCommentLeft(snapshot).left;
	}

	/** commentLeft's entry for `snapshot`'s base and head (cached, or asked now). */
	#askCommentLeft(snapshot: Snapshot): CommentLeft {
		const { base, head } = snapshot;
		const from = this.#meta.baseOid ?? this.#meta.baseBranch;
		// GitHub's base for the PR too: a Refresh may move it under a
		// snapshot that stays (a started patch set).
		const key = `${from} ${base}...${head}`;
		const last = this.#commentLeft;
		if (
			last?.key === key &&
			(last.failedAt === undefined ||
				Date.now() - last.failedAt <= COMMENT_LEFT_RETRY_MS)
		) {
			return last;
		}
		const entry: CommentLeft = {
			key,
			// The PR's own base commit: a merged PR's stays where it was
			// (gallery #11: GitHub still resolves its LEFT lines there).
			left: fetchMergeBase(this.#ref(), from, head, {
				signal: this.#stop.signal,
			}).then((mergeBase) => {
				entry.known = mergeBase === base;
				return entry.known;
			}),
		};
		entry.left.catch(() => {
			entry.failedAt = Date.now();
		});
		this.#commentLeft = entry;
		return entry;
	}

	/** commentLeft as known now, asking GitHub if no one has: true until it says. */
	#commentLeftNow(): boolean {
		if (this.writes() !== "on" || this.closed) return true;
		return this.#askCommentLeft(this.#snapshot).known ?? true;
	}

	/**
	 * Once the follow-up re-reads of the writes answered so far (and of
	 * those they start) have settled: the kept reads have GitHub's copy.
	 */
	async writeFollowUps(): Promise<void> {
		while (this.#writeFollowUps.size > 0) {
			await Promise.all([...this.#writeFollowUps]);
		}
	}

	/** The carried replies still due (#carried), the expired ones dropped. */
	#carriedNow(): [
		string,
		{ id: string; edit: (n: ThreadNodes) => ThreadNodes },
	][] {
		const now = Date.now();
		for (const [nodeId, c] of this.#carried) {
			if (c.until <= now) this.#carried.delete(nodeId);
		}
		return [...this.#carried];
	}

	/**
	 * Runs a write's follow-up re-read (`work`) off the request path, in a
	 * trace of its own (not the answered request's); a failure is logged
	 * once, unless the session closing stopped it. close() waits for it.
	 */
	#followUp(work: () => Promise<unknown>): void {
		if (this.closed) return;
		const traced = tracer();
		const span = traced.start("crb: thread write re-read", undefined, {
			parent: null,
		});
		const run = traced.run(span, work).then(
			() => span.end(),
			(error: unknown) => {
				const message = redact(
					error instanceof Error ? error.message : String(error),
				);
				span.end(undefined, message);
				if (!this.#stop.signal.aborted) {
					console.warn(`crb: a thread write's re-read failed: ${message}`);
				}
			},
		);
		this.#writeFollowUps.add(run);
		void run.then(() => this.#writeFollowUps.delete(run));
	}

	/** Runs thread writes one at a time per thread, in the order asked. */
	#threadExclusive<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
		const before = this.#threadWrites.get(threadId) ?? Promise.resolve();
		const run = before.then(fn, fn);
		const settled = run.then(
			() => {},
			() => {},
		);
		this.#threadWrites.set(threadId, settled);
		void settled.then(() => {
			if (this.#threadWrites.get(threadId) === settled) {
				this.#threadWrites.delete(threadId);
			}
		});
		return run;
	}

	#writeTarget(): ThreadWriteTarget {
		if (this.closed) throw new SessionClosedError("The session is closed");
		// A write to GitHub: the early read may miss it (its edits go only to
		// the kept reads), so the next read reads anew.
		this.#dropEarly();
		const kept = () => [...this.#reads].reverse();
		return {
			ref: this.#ref(),
			prUrl: this.#meta.url,
			viewer: this.viewer,
			writes: this.writes(),
			prAuthor: async () => (await this.overview()).author,
			summaryOf: (id) => {
				for (const read of kept()) {
					const node = read.summaryOf(id);
					if (node !== undefined) return node;
				}
				return undefined;
			},
			cached: (id) => {
				for (const read of kept()) {
					const nodes = read.cached(id);
					if (nodes) return nodes;
				}
				return undefined;
			},
			nextSeq: () => ++this.#writeSeq,
			apply: (id, nodes, seq, startedAt) => {
				for (const read of this.#reads) {
					read.applyWrite(id, nodes, seq, startedAt);
				}
			},
			drop: (id, seq, startedAt) => {
				for (const read of this.#reads) read.dropThread(id, seq, startedAt);
			},
			dropped: (id) => this.#reads.some((read) => read.dropped(id)),
			deletedHere: (nodeId) => this.#deletedComments.has(nodeId),
			markDeleted: (nodeId) => this.#deletedComments.add(nodeId),
			posted: (clientId) => this.#posted.get(clientId),
			remember: (clientId, record) => this.#posted.set(clientId, record),
			inDoubt: (clientId) => this.#inDoubt.has(clientId),
			setInDoubt: (clientId, doubt) => {
				if (doubt) this.#inDoubt.add(clientId);
				else this.#inDoubt.delete(clientId);
			},
			claimedIds: (except) =>
				new Set(
					[...this.#posted]
						.filter(([clientId]) => clientId !== except)
						.map(([, r]) => r.nodeId),
				),
			setPendingReview: (pending) => {
				for (const read of this.#reads) read.setPendingReview(pending);
			},
			known: (id, edit) => {
				const seq = ++this.#writeSeq;
				const startedAt = Date.now();
				for (const read of this.#reads) {
					read.applyKnown(id, edit, seq, startedAt);
				}
			},
			signal: this.#stop.signal,
			background: (work) => this.#followUp(work),
			carry: (id, nodeId, edit) => {
				if (this.closed) return;
				this.#carried.set(nodeId, {
					id,
					edit,
					until: Date.now() + CARRY_MS,
				});
			},
			carried: (id) =>
				this.#carriedNow()
					.filter(([, c]) => c.id === id)
					.map(([nodeId, c]) => ({ nodeId, edit: c.edit })),
			uncarry: (nodeId) => {
				this.#carried.delete(nodeId);
			},
		};
	}

	#newThreadTarget(commit: string): NewThreadTarget {
		// The snapshot the post is checked against (the one its head names:
		// the session's, or a viewed head's), even if a Refresh moves the
		// session's while it runs.
		const snapshot = this.#snapshotForWrite(commit);
		// A patch set's head (a comment on an earlier one, CAR-233): its own
		// merge base, whatever snapshot is kept for it.
		const codeBase =
			this.#patchsets.find((p) => p.head === commit)?.mergeBase ??
			snapshot.base;
		return {
			...this.#writeTarget(),
			head: snapshot.head,
			patchsetHeads: () => this.#patchsets.map((p) => p.head),
			prCommits: () => fetchPrCommits(this.#ref()),
			placeAgain: () => {
				// Started again on the next ask, a running one too (it read
				// the threads before this one joined); the page keeps what it
				// shows meanwhile (placementsQuery).
				const reads = new Set(this.#reads.map((r) => r.id));
				for (const [k, job] of this.#placing) {
					const readId = k.slice(k.lastIndexOf("|") + 1);
					if (!reads.has(readId)) continue;
					if (!job.done && !job.error) {
						// Still running: waited for on close all the same.
						job.stale = true;
						this.#retiredPlacing.add(job);
						void job.settled.finally(() => this.#retiredPlacing.delete(job));
					}
					this.#placing.delete(k);
				}
			},
			commentLeft: () => this.commentLeft(snapshot),
			// GitHub's diff of the head: the snapshot's clusters, with the
			// full diff's context (CAR-293).
			rightInDiff: async (path, line) => {
				const file = snapshot.files.find((f) => f.path === path);
				if (!file || !inDiffHunks(file.clusters, line)) return false;
				// Within the file: its end clips the last hunk's context.
				const { newLines } = await loadNewText(this.repo, snapshot, file.index);
				return inDiffHunks(file.clusters, line, newLines.length);
			},
			startPatchset: this.#startHook(snapshot),
			started: (clientId) => this.#started.get(clientId),
			recorded: async (clientId) => {
				const block = agentCommentOf(clientId);
				if (!block || !this.#agent) return false;
				return this.#agent.postedBlock(
					block.thread,
					block.message,
					block.block,
				);
			},
			rememberStarted: (clientId, record) =>
				this.#started.set(clientId, record),
			add: (id, nodes, seq, startedAt) => {
				for (const read of this.#reads) {
					read.addThread(id, nodes, seq, startedAt);
				}
			},
			code: (anchor, hunk) =>
				this.#threadCode.code(
					anchor,
					{
						snapshot: codeBase,
						ref: `refs/remotes/origin/${this.#meta.baseBranch}`,
					},
					async () => hunk,
				),
		};
	}

	/**
	 * Starts a read of GitHub; its thread code waits for `ready` (a Refresh
	 * moving the snapshot) to know the diff base.
	 */
	#read(ready?: Promise<unknown>, early?: EarlyRead): OverviewRead {
		if (this.closed) throw new SessionClosedError("The session is closed");
		// Any other read reads GitHub anew: the early one is nobody's then.
		if (!early) this.#dropEarly();
		// Opt-in ($CRB_TRACE_DIR): the read until its overview is in.
		const traced = tracer();
		if (!traced.enabled) return this.#newRead(ready, early);
		const span = traced.start("crb: overview read", {
			first: this.#reads.length === 0,
			early: early !== undefined,
		});
		const read = traced.run(span, () => this.#newRead(ready, early));
		read.overview.then(
			() => span.end(),
			(error: unknown) => span.end(undefined, (error as Error)?.message),
		);
		return read;
	}

	#newRead(ready?: Promise<unknown>, early?: EarlyRead): OverviewRead {
		const { asOf, viewer } = this.options;
		const read = new OverviewRead({
			early,
			ref: this.#ref(),
			viewer: viewer ?? this.viewer,
			writes: this.writes(),
			asOf: asOf ? { at: asOf, head: this.#meta.headOid } : undefined,
			code: this.#threadCode,
			base: async () => {
				// The Refresh's move (shared): the code shows its step meanwhile,
				// never another part's (activity.ts).
				const moving = ready?.catch(() => {});
				if (moving !== undefined) {
					await waitOn(moving, () => ready && workOf(ready));
				}
				return {
					snapshot: this.#snapshot.base,
					ref: `refs/remotes/origin/${this.#meta.baseBranch}`,
				};
			},
		});
		// A reply GitHub's GraphQL may not list yet stays on it (carry).
		for (const [, { id, edit }] of this.#carriedNow()) {
			read.applyKnown(id, edit, ++this.#writeSeq, read.started);
		}
		// Until it has settled, whether kept or not (close() stops it).
		this.#live.add(read);
		void read.settled.then(() => this.#live.delete(read));
		// The newest few, so a page still showing an older one gets its threads;
		// and the one the page was last served, which an agent's fresh reads
		// (a burst every 30 s) must not push out.
		const all = [...this.#reads, read];
		const kept = all.slice(-KEPT_READS);
		const page = this.#served;
		if (page && all.includes(page) && !kept.includes(page)) kept.unshift(page);
		this.#reads = kept;
		read.overview.then(
			() => {
				this.#overviewFailure = null;
			},
			(error: unknown) => {
				this.#reads = this.#reads.filter((r) => r !== read);
				// Kept until a newer read comes in: the triage's chips say why.
				this.#overviewFailure = oneError(error);
			},
		);
		return read;
	}

	/** Reads GitHub again (after `ready`); older reads aren't served any more. */
	#rereadOverview(ready?: Promise<unknown>): void {
		if (this.closed) return;
		for (const read of this.#reads) this.#superseded.add(read);
		this.#read(ready);
	}

	async review(): Promise<ReviewView> {
		const snapshot = this.#snapshot;
		const view = await this.#answer(
			snapshot,
			this.#progress([snapshot.revision]),
		);
		if (snapshot === this.#snapshot) this.#patchset = view.patchset;
		return view;
	}

	/**
	 * A ReviewView as every answer of one gives it: the three reads and the
	 * two writes the page keeps as its review (CAR-537). `chapters` says
	 * whether `snapshot` (the one the view is built from) has a split, and
	 * whether the agent is splitting, read together; absent only where the
	 * session has no chapters. With no chapters ref: one read of its tip.
	 */
	async #answer(
		snapshot: Snapshot,
		progress: ProgressState | Promise<ProgressState>,
	): Promise<ReviewView> {
		const chapters = this.#chapters;
		const [state, info] = await Promise.all([
			progress,
			chapters?.info({ revision: snapshot.revision, commit: snapshot.head }),
		]);
		const view = buildReviewView(snapshot, state);
		if (!info) return view;
		const splitting = this.#agent?.splitting() === true;
		return {
			...view,
			chapters: { ...info, ...(splitting ? { splitting: true } : {}) },
		};
	}

	/**
	 * The coverage the page shows for a comparison, with its merge base and
	 * head (the agent's `progress`): patch set `target.patchset` as reviewAt
	 * reads it, head `target.head` as the page shows it (viewHead's view
	 * with the newest patch set's carries, waited for; without them,
	 * flagged `carries: "unavailable"`, when the engine fails), else the
	 * review as review() does. `carries: false`: never the engine (a
	 * caller that needs only the commits, like `open`'s pin). It writes nothing: no patch set starts.
	 */
	async coverage(
		target?: AgentViewTarget,
		opts: { carries?: boolean } = {},
	): Promise<{
		base: string;
		head: string;
		view: ReviewView;
		carries?: "unavailable";
	}> {
		if (target && "patchset" in target) {
			const progress = await this.#progress();
			const record = progress.patchsets.find(
				(p) => p.number === target.patchset,
			);
			if (!record) throw new RangeError(`No patch set ${target.patchset}`);
			const snapshot = await this.#snapshotOf(record);
			const view = buildReviewView(
				snapshot,
				await this.#progress([snapshot.revision]),
			);
			return { base: snapshot.base, head: snapshot.head, view };
		}
		if (target) {
			// As the page shows a viewed head: its view with the engine's
			// carries from the reviewer's newest patch set laid over
			// (useSince's overlay, shownView), computed now rather than only
			// once the page has asked for them (viewHead), so the numbers are
			// the page's whenever they are read (CAR-451).
			const snapshot = await this.#headSnapshot(target.head);
			const progress = await this.#progress([snapshot.revision]);
			let view = buildReviewView(snapshot, progress);
			const latest = [...(await this.#progress()).patchsets]
				.sort((a, b) => a.number - b.number)
				.at(-1);
			if (
				opts.carries !== false &&
				view.patchset === null &&
				latest &&
				latest.revision !== snapshot.revision
			) {
				let answer: RereviewAnswer;
				try {
					({ answer } = await this.#interdiffOf(
						latest.number,
						snapshot.revision,
					));
				} catch {
					// The engine failed: the view without carries, as the page
					// shows it then (shownView with no answer), flagged.
					return {
						base: snapshot.base,
						head: snapshot.head,
						view,
						carries: "unavailable",
					};
				}
				view = overlayCarries(view, answer);
			}
			return { base: snapshot.base, head: snapshot.head, view };
		}
		const snapshot = this.#snapshot;
		const view = buildReviewView(
			snapshot,
			await this.#progress([snapshot.revision]),
		);
		return { base: snapshot.base, head: snapshot.head, view };
	}

	/**
	 * The review of the reviewer's patch set `patchset` as they left it:
	 * its snapshot rebuilt from the pin refs (the recorded merge base when
	 * the -base pin is missing: a patch set older than that ref) with its
	 * own states. A RangeError for a number that is none of theirs. The
	 * snapshot is kept, so its hunks and context load by its revision.
	 */
	async reviewAt(patchset: number): Promise<ReviewView> {
		const record = (await this.#progress()).patchsets.find(
			(p) => p.number === patchset,
		);
		if (!record) throw new RangeError(`No patch set ${patchset}`);
		const snapshot = await this.#snapshotOf(record);
		return this.#answer(snapshot, this.#progress([snapshot.revision]));
	}

	/** The patch set's snapshot: the current one, a kept one, or rebuilt. */
	async #snapshotOf(record: PatchsetRecord): Promise<Snapshot> {
		const built =
			this.#snapshot.revision === record.revision
				? this.#snapshot
				: this.#snapshots.get(record.revision);
		if (built) return built;
		const snapshot = await this.reviews.patchsetSnapshot(
			this.reviewId,
			this.viewer,
			record,
		);
		// Keyed by what was built: a pin that doesn't match the record gives
		// another snapshot id, and the record's states never apply to it.
		this.#snapshots.set(snapshot.revision, snapshot);
		return snapshot;
	}

	/** Display hunks of a file of the snapshot with this `revision`. */
	async fileHunks(revision: string, index: number): Promise<FileHunks> {
		const art = this.#artifactSnapshots.get(revision);
		if (art) return artifactHunks(art, index, this.#artifactIoOf());
		return loadFileHunks(this.repo, this.#current(revision), index);
	}

	/** Display hunks of several files of the snapshot with this `revision`. */
	async fileHunksBatch(
		revision: string,
		indexes: readonly number[],
	): Promise<HunksBatch> {
		const art = this.#artifactSnapshots.get(revision);
		if (art) return artifactHunksBatch(art, indexes, this.#artifactIoOf());
		return loadHunksBatch(this.repo, this.#current(revision), indexes);
	}

	/** Unchanged lines of a file of the snapshot with this `revision`. */
	async context(
		revision: string,
		index: number,
		newFrom: number,
		newTo: number,
	): Promise<DiffLine[]> {
		const art = this.#artifactSnapshots.get(revision);
		if (art) {
			return artifactContext(art, index, newFrom, newTo, this.#artifactIoOf());
		}
		const snapshot = this.#current(revision);
		return loadContext(this.repo, snapshot, index, newFrom, newTo);
	}

	/**
	 * Records state changes made against the snapshot with this `revision`
	 * (ReviewView.revision). A tab still showing a snapshot the session has
	 * moved off, by head or by base, gets a StaleSnapshotError, so no state
	 * lands on a snapshot the reviewer never saw.
	 */
	setStates(revision: string, changes: StateChange[]): Promise<ReviewView> {
		return this.#writeOn(revision, async (snapshot, start) => {
			const progress = await this.reviews.recordStates(
				this.reviewId,
				this.viewer,
				snapshot,
				changes,
				start,
			);
			this.#presetChanged();
			return progress;
		});
	}

	/**
	 * Records an edit of file `path`'s cluster layout (CAR-240) made against
	 * the snapshot with this `revision`, as setStates does marks. `author` is
	 * the reviewer, or an agent.
	 */
	editLayout(
		revision: string,
		path: string,
		edit: LayoutEdit,
		author: LayoutAuthor,
	): Promise<ReviewView> {
		return this.#writeOn(revision, (snapshot, start) =>
			this.reviews.recordLayout(
				this.reviewId,
				this.viewer,
				snapshot,
				path,
				edit,
				author,
				start,
			),
		);
	}

	/**
	 * A progress write (`write`) against the snapshot with this `revision`,
	 * the view after it. A snapshot that is no patch set yet starts the next
	 * one (the first with nothing before it; a later one with the engine's
	 * carries from the latest, awaited) inside the write. A tab still
	 * showing a snapshot the session has moved off, by head or by base, or
	 * an earlier patch set, gets a StaleSnapshotError.
	 */
	#writeOn(
		revision: string,
		write: (
			snapshot: Snapshot,
			start: PatchsetStart | undefined,
		) => Promise<ProgressState>,
	): Promise<ReviewView> {
		if (this.options.review || this.#resetAway) {
			return Promise.reject(
				new WriteRefusedError(
					"An earlier review of this PR is read-only",
					"read-only",
				),
			);
		}
		return this.#exclusive(async () => {
			if (this.#resetAway) {
				throw new WriteRefusedError(
					"This review was reset to its preset; reload",
					"read-only",
				);
			}
			const snapshot = this.#current(revision);
			let known = false;
			try {
				const before = await this.#progress();
				known = before.patchsets.some((p) => p.revision === snapshot.revision);
				const start = known
					? undefined
					: await this.#startFor(snapshot, before);
				const progress = this.#noted(await write(snapshot, start));
				if (!known) {
					this.#adopt(snapshot, progress);
					// The split's carry into the patch set just started (CAR-34):
					// never fails the write.
					await this.#chapters?.carried();
				}
				// After the carry (stored above): the answer says what the
				// review read after it says.
				const view = await this.#answer(snapshot, progress);
				if (snapshot === this.#snapshot) this.#patchset = view.patchset;
				return view;
			} catch (error) {
				// Another crb started a patch set on another revision: move onto it
				// so the reloaded review shows it.
				if (error instanceof StaleSnapshotError) {
					await this.#moveTo(await this.#progress(), {
						mergeBase: snapshot.base,
						head: snapshot.head,
					});
				} else if (!known) {
					// Refused after its start landed (a race): the session still
					// takes the patch set it started.
					const progress = await this.#progress();
					if (
						progress.patchsets.some((p) => p.revision === snapshot.revision)
					) {
						this.#adopt(snapshot, progress);
						await this.#chapters?.carried();
					}
				}
				throw error;
			}
		});
	}

	/**
	 * The review artifacts (CAR-438): every attacher's versions resolved
	 * on the current snapshot (the carry rule, resolve.ts), as a synthetic
	 * snapshot with the viewer's own marks and their carries (marks.ts).
	 * Its progress is artifact lines only, never the Files numbers.
	 */
	async artifacts(since?: number): Promise<ArtifactsResponse> {
		// GitHub's artifacts are read in the background (CAR-575), on the
		// review's refresh cycle: this read answers with what is imported,
		// and says whether a read is under way (the page asks again).
		this.#githubPull()?.start();
		// The synced ones are checked against GitHub once per session
		// (CAR-613): each reads "pushing" until GitHub has said.
		this.#githubPusher()
			?.start()
			.catch(() => {});
		// GitHub's state before the files: a pull that ends between the two
		// then reads as busy (the page asks again), never as done with files
		// that were read before its import.
		const github = this.#githubState();
		return this.#artifactsResponse(
			(await this.#artifactsState(since)).view,
			github,
		);
	}

	#githubState(): GithubArtifactsState {
		return (
			this.#githubPull()?.state ?? {
				// As of a cutoff or as someone else nothing is read: what is
				// imported shows, and nothing is pending.
				state: "ok",
				busy: false,
				error: null,
				url: null,
				skipped: [],
			}
		);
	}

	async #artifactsResponse(
		view: ArtifactsState["view"],
		github: GithubArtifactsState,
	): Promise<ArtifactsResponse> {
		const push = this.#githubPusher();
		const sync =
			push && this.#artifactStore
				? syncStates(
						view.files,
						this.viewer,
						await this.#artifactStore.links(),
						push,
					)
				: [];
		return {
			...view,
			attacher: this.viewer,
			shared: false,
			writable: this.#artifactStore !== null,
			github,
			sync,
		};
	}

	#githubArtifacts: GithubArtifactPull | null = null;
	#githubPush: GithubArtifactPush | null = null;

	/**
	 * The viewer's artifacts on the PR now (CAR-613), every page; none when
	 * GitHub can't say (offline, no access): the imports then are what is
	 * known.
	 */
	async #githubArtifactsOfViewer(): Promise<{ name: string; body: string }[]> {
		const out: { name: string; body: string }[] = [];
		try {
			for (let page = 1; page <= 20; page++) {
				const list = await fetchArtifactList(this.#ref(), {
					signal: this.#stop.signal,
					page,
				});
				if (list.kind !== "ok") break;
				for (const a of list.artifacts) {
					if (slugify(a.creator) === this.viewer) {
						out.push({ name: a.name, body: a.body });
					}
				}
				if (!list.more) break;
			}
		} catch {
			// Not known: the imports say what they can.
		}
		return out;
	}

	/**
	 * The review's pushes to GitHub's PR artifacts (CAR-613): none where
	 * the session writes no artifacts (as of a cutoff, as someone else).
	 */
	#githubPusher(): GithubArtifactPush | null {
		const store = this.#artifactStore;
		if (!store) return null;
		this.#githubPush ??= new GithubArtifactPush({
			ref: this.#ref(),
			store,
			viewer: this.viewer,
			head: () => this.#snapshot.head,
			blob: (oid) => this.#artifactIoOf().read(oid),
			signal: this.#stop.signal,
		});
		return this.#githubPush;
	}

	/**
	 * Turns the sync of the viewer's artifact `path` with the PR's GitHub
	 * artifacts on or off (CAR-613): the reviewer's explicit action (the
	 * toggle, after its confirm). On, its versions are pushed from now on,
	 * the first at once; off, nothing more is pushed and GitHub's copy
	 * stays. Only Markdown, only a path the viewer has versions of, and a
	 * name GitHub takes (ArtifactLimitError otherwise, said on the toggle).
	 */
	async setArtifactSync(path: string, on: boolean): Promise<ArtifactsResponse> {
		const store = this.#artifactStore;
		const push = this.#githubPusher();
		if (!store || !push) throw new NoArtifactsError();
		if (!isArtifactPath(path)) {
			throw new ArtifactLimitError(`Unsafe artifact path: ${path}`);
		}
		const links = await store.links();
		const was = links.paths.get(path);
		if (on) {
			const versions = await store.read();
			const { head, base } = newestOwn(versions, path, this.viewer);
			const newest = head ?? base;
			if (!newest) {
				const any = versions.some(
					(v) => v.path === path && !v.origin && v.reviewer === this.viewer,
				);
				throw new ArtifactLimitError(
					any ? AGENT_ONLY : `No artifact at ${path}`,
				);
			}
			const refusal = syncRefusal(newest.mediaType);
			if (refusal !== null) throw new ArtifactLimitError(refusal);
			let name = was?.name;
			if (!name) {
				// Names taken: other links', and the viewer's own on GitHub
				// (imported, and listed there now: one not imported yet), so
				// a push never adds to an artifact made by hand.
				const taken = new Set(links.names);
				for (const v of versions) {
					if (v.origin && slugify(v.origin.creator) === this.viewer) {
						taken.add(v.origin.name);
					}
				}
				// One with this path's own text is ours (another machine of the
				// reviewer's pushed it): adopted, not avoided.
				const mine = await this.#ownSyncHashes(
					{ paths: new Map([[path, { on: true, name: "" }]]) },
					versions,
				);
				for (const a of await this.#githubArtifactsOfViewer()) {
					if (!mine.has(syncHash(a.body))) taken.add(a.name);
				}
				const made = githubArtifactName(path, taken);
				if ("refused" in made) throw new ArtifactLimitError(made.refused);
				name = made.name;
			}
			await store.setSync(path, true, name);
			push.changed(path);
		} else if (was) {
			await store.setSync(path, false, was.name);
			push.forget(path);
		}
		return this.artifacts();
	}

	/**
	 * The review's pull of GitHub's PR artifacts (CAR-575): none where the
	 * session writes no artifacts (as of a cutoff, as someone else).
	 */
	#githubPull(): GithubArtifactPull | null {
		if (!this.#artifactStore) return null;
		this.#githubArtifacts ??= new GithubArtifactPull({
			ref: this.#ref(),
			store: this.#artifactStore,
			head: () => this.#snapshot.head,
			hasCommit: (oid) =>
				runGit(this.repo, ["cat-file", "-e", `${oid}^{commit}`]).then(
					() => true,
					() => false,
				),
			prUrl: () => this.#meta.url,
			signal: this.#stop.signal,
			viewer: this.viewer,
			memory: pullMemory(`${this.reviewId}/${this.viewer}`),
			own: ownOnGithub(this.#artifactStore, this.viewer, this.#syncHashOf),
		});
		return this.#githubArtifacts;
	}

	/** Per blob: its text's syncHash. */
	readonly #syncHashOf = syncHashes((oid) => this.#artifactIoOf().read(oid));

	/** ownSyncHashes of the viewer's. */
	#ownSyncHashes(
		links: Pick<ArtifactLinks, "paths"> & Partial<ArtifactLinks>,
		versions: readonly ArtifactVersion[],
	): Promise<Set<string>> {
		return ownSyncHashes(links, versions, this.viewer, this.#syncHashOf);
	}

	/** The list changes (GithubArtifactPull.changes) a tick has checked for. */
	#listChecked = 0;

	/**
	 * One tick of crb serve's background sync (CAR-617, artifacts/tick.ts),
	 * with no page: GitHub's artifacts are pulled (an unchanged list is one
	 * conditional GET), the synced ones checked once per session, and again
	 * when the list has changed. Not a use of the session, and no read of the
	 * PR or fetch: a PR that isn't open, as last read, is left alone, as is a
	 * session that writes no artifacts. Once `stop` aborts (crb stopping),
	 * nothing more is started.
	 */
	async syncArtifacts(stop?: AbortSignal): Promise<void> {
		const over = () => stop?.aborted === true || this.closed;
		if (over() || this.writes() !== "on" || this.#meta.state !== "OPEN") return;
		const pull = this.#githubPull();
		const push = this.#githubPusher();
		if (!pull || !push) return;
		pull.start();
		await pull.idle();
		if (over()) return;
		const changes = pull.changes;
		// The session's first check covers whatever the list says by now.
		if (!(await push.start()) && changes !== this.#listChecked) {
			if (over()) return;
			await push.check();
		}
		this.#listChecked = changes;
	}

	/** Whether an artifact push is under way or waits to retry (registry.sweep). */
	get pushPending(): boolean {
		return this.#githubPush?.pending ?? false;
	}

	/** The pull of GitHub's artifacts has run (tests): resolves once none is under way. */
	async githubArtifactsIdle(): Promise<void> {
		await (this.#githubArtifacts?.idle() ?? Promise.resolve());
		await (this.#githubPush?.idle() ?? Promise.resolve());
	}

	/**
	 * Records the viewer's marks on artifact lines, against the tab with
	 * this `revision` (ArtifactsView.revision): a tab showing other
	 * versions gets a StaleSnapshotError. No patch set starts. Only the
	 * viewer's own session writes (never as of a cutoff or as someone
	 * else): the marks are stored as the human's. With `since`, on the
	 * since view from that patch set: its own marks (ARTIFACT_SINCE_MARKS).
	 */
	setArtifactStates(
		revision: string,
		changes: StateChange[],
		since?: number,
	): Promise<ArtifactsResponse> {
		if (!this.#artifactStore) return Promise.reject(new NoArtifactsError());
		return this.#exclusive(async () => {
			const github = this.#githubState();
			const state = await this.#artifactsState(since);
			if (state.view.revision !== revision) {
				throw new StaleSnapshotError("The artifacts changed; reload them");
			}
			if (changes.length === 0) {
				return this.#artifactsResponse(state.view, github);
			}
			// Refused before anything is written (every bad change named).
			artifactWrite(state.snapshot, state.marks, changes);
			await this.reviews.recordArtifactMarks(
				this.reviewId,
				this.viewer,
				(current) =>
					artifactWrite(
						state.snapshot,
						// The ref's own marks now, with the carries just read.
						withCarries(
							foldArtifactMarks(current, state.snapshot.marks).marks,
							state.marks,
						),
						changes,
					),
				state.snapshot.marks,
			);
			return this.#artifactsResponse(
				(await this.#artifactsState(since)).view,
				github,
			);
		});
	}

	/**
	 * Attaches a file as the viewer (never as another reviewer): the commit
	 * defaults to the snapshot's head or base. NoArtifactsError where the
	 * session doesn't write.
	 */
	async attachArtifact(
		input: {
			side: "base" | "head";
			path: string;
			commit?: string;
			content: Uint8Array;
			mediaType: string;
		},
		by?: ArtifactAuthor,
	): Promise<ArtifactVersion> {
		if (!this.#artifactStore) throw new NoArtifactsError();
		const { commit, side, ...rest } = input;
		const version = await this.#artifactStore.attach(
			{
				...rest,
				side,
				commit: commit ?? this.#snapshot[side],
			},
			by,
		);
		// A new version of a synced path goes to GitHub on its own (CAR-613),
		// the reviewer's only: an agent's waits for theirs (AI text goes
		// public only on a click).
		if (version.attacher === "human") {
			const link = (await this.#artifactStore.links()).paths.get(version.path);
			if (link?.on) this.#githubPusher()?.changed(version.path, "version");
		}
		return version;
	}

	#artifactIo: ArtifactIo | null = null;

	#artifactIoOf(): ArtifactIo {
		this.#artifactIo ??= gitArtifactIo(this.repo);
		return this.#artifactIo;
	}

	/**
	 * The tab's snapshots last served, by revision (a few: the full view and
	 * since views): the Files routes read their files' hunks, context and
	 * blobs by it (CAR-438). A revision names its version pairs, whose blobs
	 * never change, so a kept one is never wrong; an unknown one is stale
	 * (409), as an unknown Files revision is.
	 */
	readonly #artifactSnapshots = new Map<string, ArtifactSnapshot>();

	/** Whether `revision` is the artifacts view's (the routes refuse `from` on one). */
	isArtifactRevision(revision: string): boolean {
		return this.#artifactSnapshots.has(revision);
	}

	/**
	 * The tab's state: the full view, or with `since` the since view from
	 * the viewer's patch set of that number (an earlier one than the
	 * snapshot's; else a RangeError "No patch set n", 404).
	 */
	async #artifactsState(since?: number): Promise<ArtifactsState> {
		const [versions, patchsets, events] = await Promise.all([
			this.#artifactVersions(),
			this.reviews.getPatchsets(this.reviewId, this.viewer),
			this.reviews.progressEvents(this.reviewId, this.viewer),
		]);
		const snapshot = this.#snapshot;
		const current = { base: snapshot.base, head: snapshot.head };
		const from =
			since === undefined
				? undefined
				: patchsets.patchsets.find((p) => p.number === since);
		if (since !== undefined && (!from || from.revision === snapshot.revision)) {
			throw new RangeError(`No patch set ${since}`);
		}
		const earlier = [
			...patchsets.patchsets
				.filter((p) => p.revision !== snapshot.revision)
				.map((p) => ({ base: p.mergeBase, head: p.head, patchset: p.number })),
			...(await this.#otherReviewersPatchsets()),
			// A version's own commit counts as a commit this review saw, so an
			// attach before any patch set still reads "possibly outdated" after a
			// push (patch set null: nobody's number). Real patch sets come first
			// and win; resolve.ts keeps exact matches first.
			...versions.map((v) => ({
				base: v.side === "base" ? v.commit : "",
				head: v.side === "head" ? v.commit : "",
				patchset: null,
			})),
		];
		const state = await artifactsState({
			resolved: await withAges(resolveArtifacts(versions, earlier, current), {
				repo: this.repo,
				current,
				patchsets: patchsets.patchsets,
			}),
			versions,
			at: current,
			events,
			io: this.#artifactIoOf(),
			...(from
				? {
						since: {
							from: from.number,
							old: this.#shownAt(from, patchsets.patchsets, versions),
						},
					}
				: {}),
		});
		// Kept for the Files routes; the newest last, the oldest dropped.
		const revision = state.snapshot.snapshot.revision;
		this.#artifactSnapshots.delete(revision);
		this.#artifactSnapshots.set(revision, state.snapshot);
		while (this.#artifactSnapshots.size > ARTIFACT_SNAPSHOTS_KEPT) {
			const [oldest] = this.#artifactSnapshots.keys();
			if (oldest === undefined) break;
			this.#artifactSnapshots.delete(oldest);
		}
		return state;
	}

	/**
	 * What patch set `at` showed, for the since view's old end: resolved on
	 * its snapshot from the versions attached before the viewer's next
	 * patch set started (the reviewer read patch set `at` until then; a
	 * report attached during it counts), carrying from the viewer's earlier
	 * patch sets and those versions' own commits. A version attached later
	 * is never in it, even one naming patch set `at`'s commit: the reviewer
	 * never saw it there. Other reviewers' patch sets carry no start time
	 * and are left out, so the old end is not guaranteed to be exactly
	 * what the reviewer read then, nor a superset of it. That only moves
	 * which pairs the since view diffs: its marks are its own
	 * (ARTIFACT_SINCE_MARKS) and never mark the full view, so nothing it
	 * shows here hides a line there.
	 */
	#shownAt(
		at: {
			number: number;
			mergeBase: string;
			head: string;
		},
		patchsets: readonly {
			number: number;
			mergeBase: string;
			head: string;
			startedAt: number;
		}[],
		versions: readonly ArtifactVersion[],
	): ResolvedArtifacts {
		const next = patchsets
			.filter((p) => p.number > at.number)
			.sort((x, y) => x.number - y.number)[0];
		const cutoff = next?.startedAt ?? Number.POSITIVE_INFINITY;
		const then = versions.filter((v) => Date.parse(v.at) < cutoff);
		return resolveArtifacts(
			then,
			[
				...patchsets
					.filter((p) => p.number < at.number)
					.map((p) => ({
						base: p.mergeBase,
						head: p.head,
						patchset: p.number,
					})),
				...then.map((v) => ({
					base: v.side === "base" ? v.commit : "",
					head: v.side === "head" ? v.commit : "",
					patchset: null,
				})),
			],
			{ base: at.mergeBase, head: at.head },
		);
	}

	/**
	 * The patch sets every other reviewer pinned (their `patchsets/<n>` and
	 * `-base` refs), so an artifact attached by one reviewer on an earlier
	 * head still reads "possibly outdated" for a reviewer who has not
	 * started: it is carried by what this review saw, not by who saw it.
	 */
	async #otherReviewersPatchsets(): Promise<
		{ base: string; head: string; patchset: null }[]
	> {
		const prefix = `refs/crb/reviews/${this.reviewId}/reviewers/`;
		const tips = await new RefStore(this.repo).tips([`${prefix}*/patchsets/*`]);
		const pairs = new Map<string, { base?: string; head?: string }>();
		for (const [ref, oid] of tips) {
			const m = /^([^/]+)\/patchsets\/(\d+)(-base)?$/.exec(
				ref.slice(prefix.length),
			);
			if (!ref.startsWith(prefix) || !m?.[1] || !m[2] || !isSlug(m[1]))
				continue;
			if (m[1] === this.viewer) continue;
			const key = `${m[1]}/${Number(m[2])}`;
			const pair = pairs.get(key) ?? {};
			pair[m[3] ? "base" : "head"] = oid;
			pairs.set(key, pair);
		}
		return [...pairs.values()].flatMap((p) =>
			p.base && p.head ? [{ base: p.base, head: p.head, patchset: null }] : [],
		);
	}

	/** Every attacher's live versions of this review (one ref each). */
	/**
	 * Whether any reviewer's artifacts ref exists for this review: the
	 * Files page's cue (the review's answer, `hasArtifacts`) to keep the
	 * list's place for them until they load, and not to wait without any
	 * (CAR-600). One ref listing, nothing read.
	 */
	async hasArtifacts(): Promise<boolean> {
		const prefix = `refs/crb/reviews/${this.reviewId}/reviewers/`;
		const tips = await new RefStore(this.repo).tips([prefix]);
		return [...tips.keys()].some((ref) => {
			const m = /^([^/]+)\/artifacts$/.exec(ref.slice(prefix.length));
			return ref.startsWith(prefix) && Boolean(m?.[1] && isSlug(m[1]));
		});
	}

	async #artifactVersions(): Promise<ArtifactVersion[]> {
		const refs = new RefStore(this.repo);
		const prefix = `refs/crb/reviews/${this.reviewId}/reviewers/`;
		const tips = await refs.tips([prefix]);
		const slugs = [...tips.keys()].flatMap((ref) => {
			const m = /^([^/]+)\/artifacts$/.exec(ref.slice(prefix.length));
			return ref.startsWith(prefix) && m?.[1] && isSlug(m[1]) ? [m[1]] : [];
		});
		const all = await Promise.all(
			slugs.map((slug) => new ArtifactStore(refs, this.reviewId, slug).read()),
		);
		// An import is the viewer's own: their pull wrote it, from GitHub's
		// answer to them. Another reviewer's `auto` attach (their ref reaches
		// this one from the shared remote) is a claim nothing here has
		// checked, and it would read as GitHub's, with GitHub's mark and
		// link; it is not shown. (Their own pull shows the same artifacts
		// to them.)
		const gone = this.#githubArtifacts?.removed;
		// The viewer's own synced artifacts on GitHub (CAR-613) are their
		// files' GitHub side: an import of one made before the link was
		// known here (another machine of theirs pushed it) whose text is one
		// of the viewer's own versions is that same text twice, and is not
		// shown beside the file it came from. Any other text there (an edit
		// on GitHub) is shown, as any import.
		const mine = slugs.indexOf(this.viewer);
		const hidden = new Set<string>();
		if (mine >= 0) {
			const links = await new ArtifactStore(
				refs,
				this.reviewId,
				this.viewer,
			).links();
			const linkedNumbers = new Set(links.numbers.values());
			const synced = (o: NonNullable<ArtifactVersion["origin"]>) =>
				linkedNumbers.has(o.number) ||
				(slugify(o.creator) === this.viewer && links.names.has(o.name));
			const versions = all[mine] ?? [];
			const candidates = versions.filter((v) => v.origin && synced(v.origin));
			if (candidates.length > 0) {
				const own = await this.#ownSyncHashes(links, versions);
				// An imported image is its bytes (CAR-623): the same blob.
				const images = new Set(
					versions
						.filter(
							(v) =>
								!v.origin &&
								v.reviewer === this.viewer &&
								links.paths.has(v.path) &&
								isGithubImageType(v.mediaType),
						)
						.map((v) => v.blob),
				);
				for (const v of candidates) {
					const same = isGithubImageType(v.mediaType)
						? images.has(v.blob)
						: own.has(await this.#syncHashOf(v.blob));
					if (same) hidden.add(v.id);
				}
			}
		}
		const replaced =
			mine >= 0
				? await new ArtifactStore(
						refs,
						this.reviewId,
						this.viewer,
					).replacedImports()
				: new Set<string>();
		const out: ArtifactVersion[] = [];
		slugs.forEach((slug, i) => {
			for (const v of all[i] ?? []) {
				if (!v.origin) {
					out.push(v);
				} else if (slug === this.viewer && !hidden.has(v.id)) {
					// Gone from GitHub, or text there now: ours stays, marked.
					const mark = gone?.has(v.origin.number)
						? { removed: true as const }
						: replaced.has(v.id)
							? { replaced: true as const }
							: null;
					out.push(mark ? { ...v, origin: { ...v.origin, ...mark } } : v);
				}
			}
		});
		return out;
	}

	/**
	 * Fetches the PR again. A review without a patch set moves to the new
	 * head (unless the PR is merged or closed), or, pinned on a head, stays
	 * on it against the base branch's new tip; a started one stays on its
	 * patch set.
	 */
	refresh(): Promise<SessionInfo> {
		// Always asks GitHub, and no head check answers from the open's after it.
		this.#openHeadAt = null;
		// Commits and code that couldn't be had may be there now.
		this.#threadCode.forgetFailures();
		this.#verdictRead = null;
		// As of a cutoff nothing moves but the overview is read again.
		if (this.options.asOf) {
			this.#rereadOverview();
			return Promise.resolve(this.info());
		}
		// A pull of GitHub's artifacts follows the move (below): the page's next
		// read of them already says busy, so it keeps asking until it ends.
		this.#githubArtifacts?.expect();
		// GitHub is read while the snapshot moves; its code once it has.
		// Shared: the read's code waits on it, showing its step (activity.ts).
		const moved = shared(() =>
			this.#exclusive(async () => {
				const seq = ++this.#metaSeq;
				const signal = this.#stop.signal;
				// The PR's refs beside GitHub's lookup, against the base it had
				// (CAR-416).
				const ref = this.#ref();
				const early = prefetchPr(ref.owner, ref.repo, ref.number, {
					signal,
					review: async () => this.reviewId,
				}).catch(() => null);
				const meta = await fetchPrMeta(ref, { signal });
				const prefetched = await early;
				const fetched = await fetchPr(this.repo, meta, {
					signal,
					pinned: this.pinned ?? undefined,
					prefetched: prefetched?.path === this.repo ? prefetched : undefined,
					review: this.reviewId,
				});
				this.#setMeta(seq, meta);
				// With the facts: a head check from now on fetches none of it again.
				this.#fetched(meta, fetched.mergeBase);
				// The base branch as fetched now may have taken the head in.
				this.#evidence = null;
				const progress = await this.#progress();
				// An unstarted review of a merged or closed PR keeps the snapshot it
				// opened on (headMoved tells the UI): the PR is over, its head no
				// longer moves the review. An open PR always moves, even to an
				// empty comparison.
				if (!progress.patchset && meta.state !== "OPEN") {
					this.#patchset = null;
					this.#head = null;
					this.#headFor = null;
					return this.info();
				}
				await this.#moveTo(progress, fetched);
				await this.#noteNewestHead();
				await this.#rereadPreset(meta);
				this.#checkPresetUpdated();
				return this.info();
			}),
		);
		this.#rereadOverview(moved);
		// GitHub's artifacts too, whatever the waits (CAR-575): once the
		// snapshot has moved, so a version with no commit lands on the new head.
		const settled = () => this.#githubArtifacts?.start(true);
		moved.then(settled, settled);
		// And where each synced artifact stands there (CAR-613).
		this.#githubPush?.check({ refresh: true }).catch(() => {});
		return join(moved);
	}

	/**
	 * Asks GitHub for the PR's head and base, and fetches once per triple
	 * (head, base oid, base branch) for its merge base and commit count
	 * (info().head): a triple the open or a Refresh already fetched costs
	 * no fetch; the same head under a moved base oid does (its merge base
	 * may have moved).
	 */
	async checkHead(
		/**
		 * The page's own check (`GET /head`): its first, right after `crb <pr>`,
		 * would ask what the open just read, so the open's answer serves it,
		 * once, if young enough. Any other caller (an agent's turn) asks.
		 */
		options: { reuseOpen?: boolean } = {},
	): Promise<SessionInfo> {
		if (this.options.asOf) return this.info();
		if (options.reuseOpen) {
			const openAt = this.#openHeadAt;
			this.#openHeadAt = null;
			if (openAt !== null && headReuseClock.now() - openAt <= HEAD_REUSE_MS) {
				return this.info();
			}
		}
		const seq = ++this.#metaSeq;
		const meta = await fetchPrMeta(this.#ref(), { signal: this.#stop.signal });
		this.#setMeta(seq, meta);
		await this.#noteNewestHead();
		return this.info();
	}

	/**
	 * Sets info().head for the newest answer of GitHub's. Another check's, or
	 * a Refresh's, may take the caller's place, also while this fetches: that
	 * one's head is noted then, so info() never has the head GitHub has now
	 * beside an older `head`.
	 */
	async #noteNewestHead(): Promise<void> {
		for (let noted: PrMeta | null = null; noted !== this.#meta; ) {
			noted = this.#meta;
			await this.#noteHead(noted);
		}
	}

	/** info().head for `meta`'s head once its merge base is known. */
	async #headInfo(
		meta: PrMeta,
		mergeBase: string,
	): Promise<SessionInfo["head"]> {
		if (this.pinned || this.options.asOf || meta.state !== "OPEN") return null;
		return {
			oid: meta.headOid,
			mergeBase,
			baseBranch: meta.baseBranch,
			commits: await commitsSince(
				this.repo,
				this.#patchsets.at(-1)?.head ?? this.#snapshot.head,
				meta.headOid,
				mergeBase,
				this.#stop.signal,
			),
		};
	}

	/** The (head, base oid, base branch) triple #fetchedHeads files a fetch under. */
	// Not `static #headKey`: see openReview.
	private static headKey(meta: PrMeta): string {
		return `${meta.headOid} ${meta.baseOid ?? ""} ${meta.baseBranch}`;
	}

	/**
	 * Sets info().head for `meta`, fetching the head when the triple
	 * differs: the same head against another base oid (the base took in
	 * some of the PR's commits) has another merge base.
	 */
	async #noteHead(meta: PrMeta): Promise<void> {
		if (this.pinned || meta.state !== "OPEN") {
			this.#head = null;
			this.#headFor = null;
			return;
		}
		const key = Session.headKey(meta);
		let pending = this.#fetchedHeads.get(key);
		if (!pending) {
			pending = fetchPr(this.repo, meta, {
				signal: this.#stop.signal,
				review: this.reviewId,
			}).then(({ mergeBase }) => ({ mergeBase }));
			this.#fetchedHeads.set(key, pending);
			pending.catch(() => this.#fetchedHeads.delete(key));
		}
		const { mergeBase } = await pending;
		const snapshot = this.#snapshot;
		const head =
			meta.headOid === snapshot.head &&
			meta.baseBranch === this.#snapshotBase &&
			mergeBase === snapshot.base
				? {
						oid: meta.headOid,
						mergeBase,
						baseBranch: meta.baseBranch,
						commits: 0,
					}
				: await this.#headInfo(meta, mergeBase);
		// A newer check may have answered meanwhile.
		if (this.#meta === meta) {
			// Or a Refresh moved the review: counted from where it is now.
			if (this.#snapshot !== snapshot) return this.#noteHead(meta);
			this.#head = head;
			this.#headFor = Session.headKey(meta);
		}
	}

	/** Notes a fetch the session made anyway (open, refresh) under its triple. */
	#fetched(meta: PrMeta, mergeBase: string): void {
		this.#fetchedHeads.set(
			Session.headKey(meta),
			Promise.resolve({ mergeBase }),
		);
	}

	/** Keeps the newest answer: a slow check started earlier can't undo a refresh. */
	#setMeta(seq: number, meta: PrMeta): void {
		if (seq < this.#metaSeqApplied) return;
		this.#metaSeqApplied = seq;
		this.#meta = meta;
	}

	/** The snapshot the client is on: the current one, or a kept patch set's. */
	#current(revision: string): Snapshot {
		const snapshot = this.#snapshot;
		if (revision === snapshot.revision) return snapshot;
		const kept = this.#snapshots.get(revision);
		if (kept) return kept;
		throw new StaleSnapshotError("The review moved to another snapshot");
	}

	#ref(): PrRef {
		const { owner, repo, number } = this.#meta;
		return { owner, repo, number };
	}

	/**
	 * The reviewer's progress. `need`: the patch sets whose marks will be
	 * read (snapshot ids, or "all"; default the latest): old-format marks
	 * are read, building snapshots, only for those (fold.ts).
	 */
	async #progress(need?: string[] | "all"): Promise<ProgressState> {
		return this.#noted(
			await this.reviews.getProgress(this.reviewId, this.viewer, [], need),
		);
	}

	/** Keeps the fold's patch sets for info(). */
	#noted(progress: ProgressState): ProgressState {
		this.#patchsets = progress.patchsets;
		return progress;
	}

	/** Puts the session on the latest patch set if there is one, else on `fallback`. */
	async #moveTo(progress: ProgressState, fallback: Endpoints): Promise<void> {
		this.#noted(progress);
		const { mergeBase, head } = progress.patchset ?? fallback;
		const current = this.#snapshot;
		if (current.base !== mergeBase || current.head !== head) {
			// A patch set left behind stays readable (an old one's tab).
			if (progress.patchsets.some((p) => p.revision === current.revision)) {
				this.#snapshots.set(current.revision, current);
			}
			this.#snapshot =
				this.#snapshots.get(snapshotId(mergeBase, head)) ??
				(await buildSnapshot(this.repo, mergeBase, head));
			this.#snapshotBase =
				progress.patchset?.baseBranch ?? this.#meta.baseBranch;
		}
		this.#patchset = progress.patchset?.number ?? null;
	}

	#exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(fn, fn);
		this.#queue = run.catch(() => {});
		return run;
	}
}
