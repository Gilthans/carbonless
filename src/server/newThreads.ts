import { asRegion } from "../shared/imageRegion.js";
import { escapeTags } from "../shared/markdownEscape.js";
import {
	type CodeAnchor,
	type CodeWindow,
	type DiffSide,
	MAX_REPLY,
	type NewThreadAnswer,
	type NewThreadRequest,
	pendingThreadId,
	SAME_AS_BASE,
} from "../shared/types.js";
import {
	GhError,
	LandedRefusedError,
	UnresolvedError,
	WriteRefusedError,
} from "./errors.js";
import {
	fetchReviewComments,
	findNewThread,
	findPostedThread,
	findThreadOf,
	type PostedComment,
	PR_COMMITS_LISTED,
	postThread,
	type ThreadPlace,
} from "./gh.js";
import { MARKER_ID, markerFor, parseMarker } from "./marker.js";
import { mapComments, mapThreads, openerOf, withContent } from "./overview.js";
import { isLowerUlid } from "./review/events.js";
import { slugify } from "./slug.js";

import {
	commentUrl,
	gone,
	LIST_WAITS_MS,
	lists,
	type Reread,
	rereadUntil,
	type ThreadNodes,
	type ThreadWriteTarget,
	withoutDeleted,
	writesOff,
	writeWaits,
} from "./threadWrites.js";

/** A thread this session started (or found started), by its client id. */
export interface StartedRecord {
	/** Its first comment's GraphQL node id. */
	nodeId: string;
	path: string;
	/** GitHub's REST answer (the post's, or the list's a retry found it in). */
	posted: PostedComment;
	/** The thread's id, once GitHub's GraphQL lists it. */
	threadId?: string;
}

/** What starting a thread needs of the session, on top of a thread write's. */
export interface NewThreadTarget extends ThreadWriteTarget {
	/** The snapshot's head: what a new comment's `commit` must be. */
	head: string;
	/**
	 * The heads of the review's patch sets: an `earlier` comment's
	 * `commit` must be one of them (CAR-233).
	 */
	patchsetHeads: () => readonly string[];
	/** The PR's commits as GitHub lists them now (fetchPrCommits). */
	prCommits: () => Promise<readonly string[]>;
	/**
	 * A thread made on another commit than the snapshot's joined the
	 * reads: their placements are computed again, so it is placed (shown)
	 * in every view, not only in the since view (CAR-233).
	 */
	placeAgain?: () => void;
	/** Whether LEFT lines take comments (PrOverview.commentLeft). */
	commentLeft: () => Promise<boolean>;
	/**
	 * Whether GitHub's diff of the head (the snapshot's) has RIGHT line
	 * `line` of `path`: a hunk's line, as the full diff shows it, within
	 * the file (CAR-293). Absent: not checked here (GitHub checks it).
	 */
	rightInDiff?: (path: string, line: number) => Promise<boolean>;
	started: (clientId: string) => StartedRecord | undefined;
	/**
	 * Whether a post under `clientId` is recorded as posted outside this
	 * session's memory (an agent block's record in the agent ref, CAR-550):
	 * then it is looked for on GitHub first, as a retry is. Absent: none.
	 */
	recorded?: (clientId: string) => Promise<boolean>;
	rememberStarted: (clientId: string, record: StartedRecord) => void;
	/**
	 * Puts a new thread, as a re-read started at `startedAt` (ms) found it,
	 * into every kept read that started no later: listed from then on.
	 */
	add: (id: string, nodes: ThreadNodes, seq: number, startedAt: number) => void;
	/** A thread's code from the clone, checked against GitHub's hunk. */
	code: (anchor: CodeAnchor, hunk: string) => Promise<CodeWindow | null>;
	/**
	 * Run once a post is cleared, before it goes to GitHub: a new thread is
	 * a lasting action on the snapshot, so the session starts the patch set
	 * when the snapshot is none yet (and refuses an earlier one, 409 stale).
	 */
	startPatchset?: () => Promise<void>;
	/**
	 * Takes a just-posted thread's full answer, on its way (CAR-603): the
	 * post then answers at once with what GitHub's answer to it has
	 * (`pending`), and the session serves the full answer when the page
	 * asks for it (findThread). Absent: the post's answer waits for it.
	 */
	identify?: (clientId: string, full: Promise<NewThreadAnswer>) => void;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};

const SIDES: readonly unknown[] = ["LEFT", "RIGHT"] satisfies DiffSide[];
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_LINE = 999_999_999;
const MAX_PATH = 4096;

const absent = (v: unknown) => v === undefined || v === null;
const lineNo = (v: unknown) =>
	typeof v === "number" && Number.isInteger(v) && v > 0 && v <= MAX_LINE;
const col = (v: unknown) =>
	typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_LINE;

/** Why a new thread can't be started as asked; null when it can. */
export function newThreadProblem(req: unknown): string | null {
	const r = obj(req);
	if (typeof r.clientId !== "string" || !MARKER_ID.test(r.clientId)) {
		return "clientId must be 1 to 100 letters, digits or _.:-";
	}
	if (typeof r.body !== "string" || !r.body.trim()) {
		return "A comment can't be blank";
	}
	if (typeof r.attemptedAt !== "string") return "attemptedAt must be a string";
	if (typeof r.retry !== "boolean") return "retry must be true or false";
	if (
		typeof r.path !== "string" ||
		!r.path ||
		r.path.length > MAX_PATH ||
		r.path.includes("\0")
	) {
		return "path must be a file's path";
	}
	if (typeof r.commit !== "string" || !OID.test(r.commit)) {
		return "commit must be a commit id";
	}
	if (
		r.agentThread !== undefined &&
		(typeof r.agentThread !== "string" || !isLowerUlid(r.agentThread))
	) {
		return "agentThread must be an agent conversation's id";
	}
	if (!absent(r.earlier) && typeof r.earlier !== "boolean") {
		return "earlier must be true or false";
	}
	if (
		r.earlier === true &&
		(r.subject !== "line" ||
			r.side !== "RIGHT" ||
			(!absent(r.startSide) && r.startSide !== "RIGHT"))
	) {
		return "A comment on an earlier patch set is on its new lines";
	}
	const lineFields = [r.startSide, r.startLine, r.side, r.line];
	const cols = [r.startCol, r.endCol];
	// A box on an image (CAR-165): a file comment's, exactly one.
	if (!absent(r.region)) {
		if (r.subject !== "file") return "Only a file comment has a region";
		if (!asRegion(r.region)) {
			return "region must be old or new, a commit id and a box of whole pixels";
		}
	}
	if (r.subject === "file") {
		if (!lineFields.every(absent) || !cols.every(absent)) {
			return "A file comment has no lines or columns";
		}
		return null;
	}
	if (r.subject !== "line") return 'subject must be "line" or "file"';
	if (!SIDES.includes(r.side) || !lineNo(r.line)) {
		return "A line comment needs side and line";
	}
	if (absent(r.startSide) !== absent(r.startLine)) {
		return "startSide and startLine go together";
	}
	if (
		!absent(r.startSide) &&
		(!SIDES.includes(r.startSide) || !lineNo(r.startLine))
	) {
		return "startSide and startLine must be a side and a line";
	}
	const startSide = r.startSide ?? r.side;
	const startLine = (r.startLine ?? r.line) as number;
	const line = r.line as number;
	if (startSide === r.side && startLine > line) {
		return "A range's start comes before its end";
	}
	if (absent(r.startCol) !== absent(r.endCol)) {
		return "startCol and endCol go together";
	}
	if (!absent(r.startCol)) {
		if (!col(r.startCol) || !col(r.endCol)) {
			return "startCol and endCol must be offsets";
		}
		if (
			startSide === r.side &&
			startLine === line &&
			(r.startCol as number) >= (r.endCol as number)
		) {
			return "A span ends after it starts";
		}
	}
	return null;
}

/** Where `req` goes on GitHub: one line has no start (GitHub's own form). */
export function placeOf(req: NewThreadRequest): ThreadPlace {
	if (req.subject === "file") return { subject: "file", path: req.path };
	const side = req.side as DiffSide;
	const line = req.line as number;
	const startSide = req.startSide ?? side;
	const startLine = req.startLine ?? line;
	const single = startSide === side && startLine === line;
	return {
		subject: "line",
		path: req.path,
		side,
		line,
		...(single ? {} : { start: { side: startSide, line: startLine } }),
	};
}

/**
 * The body posted for `req`: as typed (the tags GitHub would drop
 * escaped, markdownEscape.ts), with the marker (marker.ts).
 */
export function postedBody(req: NewThreadRequest): string {
	const span =
		req.subject === "line" &&
		typeof req.startCol === "number" &&
		typeof req.endCol === "number"
			? {
					startLine: req.startLine ?? (req.line as number),
					startCol: req.startCol,
					line: req.line as number,
					endCol: req.endCol,
				}
			: null;
	const region =
		req.subject === "file" && req.region ? asRegion(req.region) : null;
	return escapeTags(req.body) + markerFor(req.clientId, span, region);
}

/**
 * Starts a thread on GitHub, at once, as the gh login: REST
 * `pulls/{n}/comments` (never GraphQL's addPullRequestReviewThread, which
 * joins a pending review), with carbonless's marker (marker.ts) on the
 * body. Never twice: a thread this session started under `req.clientId`
 * isn't posted again, and a retry (`req.retry`), or any post under a
 * client id this session's attempt left in doubt or recorded as posted
 * (`target.recorded`), first looks for the
 * viewer's comment carrying the client id among the PR's (findStarted);
 * either is answered as it is. Only a post is checked: on the snapshot's
 * head ("stale" otherwise), LEFT lines only where GitHub's merge base is
 * the snapshot's (commentLeft), and the length with the marker. The answer is the
 * thread as GitHub's GraphQL lists it (a just-posted one's comment as
 * GitHub's answer to the post has it), mapped as the overview read maps
 * it, and it joins the session's kept reads. Posted but not listed yet:
 * a GhError (502), whose resend finds it. With `target.identify`, a
 * just-posted thread is answered at once from GitHub's answer to the post
 * (`pending`, postedAnswer) and that full answer goes to identify, read
 * off the request's path (CAR-603). The session runs these one at a time
 * per PR (Session.startThread).
 */
export async function startThread(
	target: NewThreadTarget,
	req: NewThreadRequest,
): Promise<NewThreadAnswer> {
	writesOff(target);
	const problem = newThreadProblem(req);
	if (problem) throw new WriteRefusedError(problem, "invalid");
	const place = placeOf(req);
	const body = postedBody(req);
	// Landed already (an answer lost, crb restarted): answered as it is,
	// whatever moved since. Only a post is checked against the head.
	let record = target.started(req.clientId);
	const earlier = req.earlier === true;
	// A retry looks for it on GitHub first, and so does any post under a
	// client id whose attempt this session left in doubt, or recorded as
	// posted (an agent block's record: another device's press, a page
	// older than the record, after a restart too; CAR-550). A first press
	// posts without listing the PR's comments. A record that can't be
	// read: looked for all the same, never posted blind.
	const look =
		!record &&
		(req.retry ||
			target.inDoubt(req.clientId) ||
			((await target.recorded?.(req.clientId).catch(() => true)) ?? false));
	// That look and an earlier commit's check of the PR's commits (below)
	// are both reads before the post: at once (CAR-464).
	const listed = look && earlier ? target.prCommits() : undefined;
	listed?.catch(() => {});
	if (look) record = await findStarted(target, req.clientId);
	if (record && record.path !== req.path) {
		throw new WriteRefusedError(
			"This comment was posted on another file",
			"invalid",
		);
	}
	// On an earlier patch set's commit on purpose (CAR-233): one of the
	// review's patch sets, RIGHT lines (newThreadProblem); GitHub checks
	// the lines are in that commit's diff. It starts no patch set.
	if (!record && earlier && !target.patchsetHeads().includes(req.commit)) {
		throw new WriteRefusedError(
			"Not a patch set of this review: refresh to comment",
			"stale",
		);
	}
	// Every end checked against the snapshot's diff, that diff GitHub's.
	let checked = false;
	if (!record && !earlier) {
		if (req.commit !== target.head) {
			throw new WriteRefusedError(
				"The PR moved on since: refresh to comment on its new head",
				"stale",
			);
		}
		const left =
			place.subject === "line" &&
			(place.side === "LEFT" || place.start?.side === "LEFT");
		if (left && !(await target.commentLeft())) {
			throw new WriteRefusedError(
				"GitHub's base for this commit differs from the one shown: no comments on old lines",
				"invalid",
			);
		}
		// A RIGHT end GitHub's diff hasn't (one the since view shows that
		// reads as the base): GitHub would refuse it, so it never goes
		// (CAR-293). Only where GitHub's diff is the snapshot's (its merge
		// base is the snapshot's base, commentLeft): else GitHub decides.
		// GitHub still checks: see the 422 below.
		if (place.subject === "line" && target.rightInDiff) {
			const ends = [place.start, place].filter((e) => e !== undefined);
			if (
				ends.some((e) => e.side === "RIGHT") &&
				(await target.commentLeft())
			) {
				for (const end of ends) {
					if (
						end.side === "RIGHT" &&
						!(await target.rightInDiff(place.path, end.line))
					) {
						throw new WriteRefusedError(SAME_AS_BASE, "invalid");
					}
				}
				checked = ends.every((e) => e.side === "RIGHT");
			}
		}
	}
	if (!record && body.length > MAX_REPLY) {
		const room = MAX_REPLY - (body.length - req.body.length);
		throw new WriteRefusedError(
			`A comment is at most ${room} characters`,
			"invalid",
		);
	}
	// GitHub doesn't refuse a commit_id that is no longer one of the PR's
	// commits (a head a force-push dropped): it puts the comment on the
	// PR's head at the same numbers, silently (probed, CAR-233). So that
	// commit must still be one of them, as GitHub lists them now. GitHub
	// lists at most PR_COMMITS_LISTED: past that a commit not among them
	// may still be one, so it goes, and the post's own check (postThread:
	// where GitHub put it) removes it again if GitHub moved it.
	if (!record && earlier) {
		const commits = await (listed ?? target.prCommits());
		if (commits.length < PR_COMMITS_LISTED && !commits.includes(req.commit)) {
			throw new WriteRefusedError(
				"That patch set's commit is no longer in the PR: GitHub would put the comment on the head",
				"invalid",
			);
		}
	}
	// Posted by this call: its answer is GitHub's answer to the post.
	let fresh = false;
	if (!record) {
		// The patch set first, in its own transaction: the thread then lands
		// on a started snapshot. Not for a comment on an earlier one.
		if (!earlier) await target.startPatchset?.();
		let posted: PostedComment;
		try {
			posted = await postThread(
				target.ref,
				req.commit,
				place,
				body,
				target.prUrl,
			);
		} catch (error) {
			// Lines checked against the snapshot's diff (GitHub's then), yet
			// GitHub's 422 says its diff hasn't them: its diff moved on (a
			// push to the base or the head since), so a Refresh shows where
			// the lines are now. Other refusals keep their own answer.
			if (error instanceof UnresolvedError && checked) {
				throw new WriteRefusedError(
					"The PR moved on since: refresh to comment on its new head",
					"stale",
				);
			}
			if (
				error instanceof WriteRefusedError &&
				error.code === "pending-review" &&
				error.url
			) {
				target.setPendingReview({ url: error.url });
			}
			// It may be on GitHub (or is, a refusal of one that landed):
			// a later press looks first, never posting it twice.
			if (
				!(error instanceof WriteRefusedError) ||
				error instanceof LandedRefusedError
			) {
				target.setInDoubt(req.clientId, true);
			}
			throw error;
		}
		record = { nodeId: posted.nodeId, path: req.path, posted };
		fresh = true;
		target.rememberStarted(req.clientId, record);
		target.setInDoubt(req.clientId, false);
		// It posted: no pending review stands in the way (any more).
		target.setPendingReview(null);
		// GitHub drops a requested reviewer's request after their comment.
		target.commented?.();
	}
	const full = answer(target, req.clientId, record, fresh).then((out) => {
		// In the reads now: placed anew from here on.
		if (earlier) target.placeAgain?.();
		return out;
	});
	// Just posted: answered with GitHub's answer to the post, the thread's
	// id read off the request's path (CAR-603).
	if (fresh && target.identify) {
		target.identify(req.clientId, full);
		return postedAnswer(target, req, record, place);
	}
	return full;
}

/**
 * A thread just posted, before GitHub's GraphQL lists it (CAR-603): its
 * place from the request (where GitHub took it, postThread checks), its
 * one comment from GitHub's answer to the post, under the stand-in id
 * pendingThreadId. Open, the viewer's to reply to and resolve once its
 * id is in; its comment theirs to edit or delete from then on too.
 */
async function postedAnswer(
	target: NewThreadTarget,
	req: NewThreadRequest,
	record: StartedRecord,
	place: ThreadPlace,
): Promise<NewThreadAnswer> {
	const id = pendingThreadId(req.clientId);
	const line = place.subject === "line" ? place.line : null;
	const start = place.subject === "line" ? (place.start ?? null) : null;
	// On an earlier patch set's commit (CAR-233): where it is on the head
	// is GitHub's to say; the placements read it again once it's listed.
	const now = req.earlier !== true;
	const spot: Json = {
		id,
		isResolved: false,
		isOutdated: false,
		path: req.path,
		subjectType: place.subject === "file" ? "FILE" : "LINE",
		line: now ? line : null,
		originalLine: line,
		startLine: now ? (start?.line ?? null) : null,
		originalStartLine: start?.line ?? null,
		diffSide: place.subject === "line" ? place.side : null,
		startDiffSide: start?.side ?? null,
		viewerCanReply: true,
		viewerCanResolve: true,
		viewerCanUnresolve: false,
	};
	const nodes = postedNodes(spot, record.posted, false);
	return { ...(await shaped(target, id, nodes, record)), pending: true };
}

/**
 * The thread a post under `clientId` started, found and never posted
 * (CAR-502): one this session started, else the viewer's opener on
 * GitHub carrying the client id (findStarted); null when GitHub has none.
 * A box that can't post (its lines gone or untraced) asks it for a press
 * a page left before its answer, so it shows Posted rather than the box.
 */
export async function findThread(
	target: NewThreadTarget,
	clientId: string,
): Promise<NewThreadAnswer | null> {
	writesOff(target);
	if (!MARKER_ID.test(clientId)) {
		throw new WriteRefusedError(
			"clientId must be 1 to 100 letters, digits or _.:-",
			"invalid",
		);
	}
	const record =
		target.started(clientId) ?? (await findStarted(target, clientId));
	return record ? answer(target, clientId, record, false) : null;
}

/**
 * The viewer's thread opener on GitHub carrying `clientId` in its marker
 * (REST: no GraphQL lag), remembered once found; undefined if none. After
 * an attempt whose outcome is unknown (gh killed mid-call, GitHub may
 * still make it), listed again after each of LIST_WAITS_MS, as replies are.
 */
async function findStarted(
	target: NewThreadTarget,
	clientId: string,
): Promise<StartedRecord | undefined> {
	const waits = target.inDoubt(clientId) ? LIST_WAITS_MS : [];
	for (let i = 0; ; i++) {
		const mine = (await fetchReviewComments(target.ref)).find(
			(c) =>
				c.inReplyTo === null &&
				slugify(c.login) === slugify(target.viewer) &&
				parseMarker(c.body)?.id === clientId,
		);
		if (mine) {
			const record = {
				nodeId: mine.nodeId,
				path: mine.path,
				posted: mine.posted,
			};
			target.rememberStarted(clientId, record);
			target.setInDoubt(clientId, false);
			return record;
		}
		const wait = waits[i];
		if (wait === undefined) return undefined;
		await writeWaits.sleep(wait);
	}
}

/**
 * A thread just started as GitHub has it: `place` (GitHub's GraphQL
 * thread, findPostedThread: id, lines, state, what the viewer may do) with
 * its one comment from GitHub's REST answer to the post, in the shapes a
 * summary (THREAD_FIELDS) and a content read (CONTENT_FIELDS) have.
 */
function postedNodes(
	place: Json,
	posted: PostedComment,
	/** Its id known: the viewer's to edit or delete (by the thread's id). */
	known = true,
): ThreadNodes {
	const author = {
		login: posted.author,
		__typename: posted.authorType,
		avatarUrl: posted.avatarUrl,
	};
	const times = {
		createdAt: posted.createdAt,
		publishedAt: posted.createdAt,
		state: "SUBMITTED",
	};
	const databaseId = posted.restId > 0 ? { databaseId: posted.restId } : {};
	const page = { hasNextPage: false, endCursor: null };
	return {
		summary: {
			...place,
			first: {
				nodes: [
					{
						id: posted.nodeId,
						...databaseId,
						author,
						...times,
						originalCommit: { oid: posted.originalCommit },
					},
				],
			},
			latest: { nodes: [{ author, ...times }] },
			comments: {
				totalCount: 1,
				pageInfo: page,
				nodes: [{ id: posted.nodeId, author, ...times }],
			},
		},
		content: {
			id: place.id,
			comments: {
				totalCount: 1,
				pageInfo: page,
				nodes: [
					{
						id: posted.nodeId,
						author,
						...times,
						body: posted.body,
						bodyText: posted.bodyText,
						bodyHTML: posted.bodyHtml,
						diffHunk: posted.diffHunk,
						...databaseId,
						lastEditedAt: null,
						// The viewer's own, just posted: theirs to edit or delete.
						viewerCanUpdate: known,
						viewerCanDelete: known,
						viewerDidAuthor: true,
					},
				],
			},
		},
	};
}

/**
 * The new thread as GitHub's GraphQL lists it: found by its first
 * comment among the newest threads (again after each of LIST_WAITS_MS
 * while GitHub lags). Just posted (`fresh`): its place from that read
 * (findPostedThread) and its comment from GitHub's answer to the post
 * (postedNodes, CAR-464), no comments read. Else (a resend that found it,
 * which may have replies by now) its summary and content in that same
 * read (findNewThread, CAR-419). Not there (another thread started since,
 * a long one): found among all of them, then read like a write's re-read.
 * Added to the kept reads and mapped as the overview read maps it.
 */
async function answer(
	target: NewThreadTarget,
	clientId: string,
	record: StartedRecord,
	fresh: boolean,
): Promise<NewThreadAnswer> {
	let threadId = record.threadId ?? null;
	let read: Reread | null = null;
	for (let i = 0; !threadId; i++) {
		const seq = target.nextSeq();
		const startedAt = Date.now();
		const posted = fresh
			? await findPostedThread(target.ref, record.nodeId)
			: null;
		if (posted && typeof posted.id === "string") {
			threadId = posted.id;
			// Only its opener, and a REST id to reply to: from the post's
			// answer. Else (a reply came already) read in full below.
			const count = (posted.comments as { totalCount?: unknown } | undefined)
				?.totalCount;
			if (count === 1 && record.posted.restId > 0) {
				read = { nodes: postedNodes(posted, record.posted), seq, startedAt };
			}
			break;
		}
		// Just posted, a place read is all it takes to find it; not found,
		// all threads are looked among below, and the thread read in full.
		const found = fresh ? null : await findNewThread(target.ref, record.nodeId);
		if (found) {
			threadId = found.id;
			read = {
				nodes: { summary: found.summary, content: found.content },
				seq,
				startedAt,
			};
			break;
		}
		const wait = LIST_WAITS_MS[i];
		if (wait === undefined) break;
		await writeWaits.sleep(wait);
	}
	threadId ??= await findThreadOf(target.ref, record.nodeId, true);
	if (!threadId) {
		throw new GhError(
			"Posted, but GitHub doesn't list the new thread yet: try again",
		);
	}
	record.threadId = threadId;
	target.rememberStarted(clientId, record);
	const id = threadId;
	if (!read?.nodes || !lists(read.nodes, record.nodeId)) {
		read = await rereadUntil(target, id, (n) => lists(n, record.nodeId));
	}
	if (!read.nodes || !lists(read.nodes, record.nodeId)) {
		throw gone("Posted, but the thread is gone from GitHub");
	}
	const nodes = withoutDeleted(target, read.nodes);
	target.add(id, nodes, read.seq, read.startedAt);
	return shaped(target, id, nodes, record);
}

/** `nodes` (thread `id`) mapped as the overview read maps it, with its code. */
async function shaped(
	target: NewThreadTarget,
	id: string,
	nodes: ThreadNodes,
	record: StartedRecord,
): Promise<NewThreadAnswer> {
	const [thread] = mapThreads([withContent(nodes.summary, nodes.content)], {
		prAuthor: await target.prAuthor(),
		viewer: target.viewer,
		writes: true,
	});
	if (!thread) {
		throw new GhError("gh returned an unexpected response for the thread");
	}
	const hunk = openerOf(nodes.content).diffHunk;
	const code = thread.anchor
		? await target.code(thread.anchor, typeof hunk === "string" ? hunk : "")
		: null;
	return {
		thread: { ...thread, code },
		comments: {
			threadId: id,
			...mapComments(nodes.summary, nodes.content, undefined, true),
		},
		...(record.posted.restId > 0
			? { url: commentUrl(target.prUrl, record.posted.restId) }
			: {}),
	};
}
