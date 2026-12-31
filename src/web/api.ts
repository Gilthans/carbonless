import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { ArtifactsResponse, ArtifactVersion } from "../shared/artifacts";
import type { LayoutEdit } from "../shared/layout";
import type { MergeFacts, MergePrefs, MergeRequest } from "../shared/merge";
import type {
	MoveAnswer,
	MoveRequest,
	UndoMoveAnswer,
} from "../shared/rereview/moves";
import {
	type DecideInput,
	type EditInput,
	type Landing,
	landingAfter,
	type Path,
	type PathAnswer,
	type PathInput,
	type TriageFiles,
	type TriageView,
} from "../shared/triage";
import {
	COMMENTS_BATCH,
	type CommentsView,
	type CommitStanding,
	type DiffLine,
	type EditRequest,
	type FileHunks,
	type HunksBatch,
	type NewThreadAnswer,
	type NewThreadRequest,
	type PlacementsAnswer,
	type PrOverview,
	type ReplyRequest,
	type RereviewAnswer,
	type ResolveRequest,
	type ReviewView,
	type SessionInfo,
	type StateChange,
	type ThreadComment,
	type ThreadComments,
	type ThreadGone,
	type ThreadsStage,
	type ThreadsView,
	type ThreadUpdate,
	type TimelineView,
	type VerdictAnswer,
	type VerdictFacts,
	type VerdictRequest,
	type WriteError,
} from "../shared/types";
import { STALE_PAGE_CODE, STALE_PAGE_STATUS } from "./stalePage";

/**
 * A failed API call: the HTTP status, the server's `error` message and, for
 * refused state changes, their cluster `keys`; for refused thread writes,
 * the server's `code` and `url` (WriteError).
 */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly keys?: string[],
		readonly write?: {
			code?: WriteError["code"];
			url?: string;
			/** An edit refused as `changed`: the comment as GitHub has it now. */
			current?: ThreadComment;
		},
		/** The answer's JSON as it came (a 409's `thread`, say). */
		readonly body?: unknown,
	) {
		super(message);
		this.name = "ApiError";
	}
}

/**
 * A read answered by a server of another build than this page's (CAR-544,
 * stalePage.ts): never its answer. The page reloads; meanwhile what it
 * shows stays (no handler takes it for a refusal, a gone read or a stale
 * snapshot: its status is no other answer's).
 */
export class StalePageError extends ApiError {
	constructor(message: string) {
		super(STALE_PAGE_STATUS, message);
		this.name = "StalePageError";
	}
}

/**
 * A read the server no longer keeps (410: a Refresh, a restart, another
 * session): the overview is read again and the query follows the new read,
 * so it is still loading, never failed.
 */
export const readGone = (error: unknown): boolean =>
	error instanceof ApiError && error.status === 410;

const WRITE_CODES: readonly string[] = [
	"pending-review",
	"writes-off",
	"forbidden",
	"gone",
	"invalid",
	"changed",
	"stale",
] satisfies WriteError["code"][];

/** Enough of a ThreadComment to show it (an edit's 409 `current`). */
function isComment(value: unknown): value is ThreadComment {
	if (typeof value !== "object" || value === null) return false;
	const c = value as Partial<ThreadComment>;
	return (
		typeof c.id === "string" &&
		typeof c.body === "string" &&
		typeof c.html === "string"
	);
}

/**
 * The review this page shows (its id, from `/r/<id>`): bound once per page
 * load by the review's route (ReviewRoot), so a request still under way for
 * it can never reach another review. Unbound (component tests), the
 * review routes are asked as `/api/<x>`.
 */
let boundReview: string | null = null;

/**
 * Binds the page to review `id`; false when it already shows another (the
 * caller loads the page anew).
 */
export function bindReview(id: string): boolean {
	boundReview ??= id;
	return boundReview === id;
}

/** The review this page is bound to (null: unbound, as in component tests). */
export const boundReviewId = (): string | null => boundReview;

/** `/api/<x>` of the bound review: `/api/r/<id>/<x>`. */
export const reviewApiPath = (path: string): string =>
	boundReview === null
		? path
		: path.replace(/^\/api\//, `/api/r/${encodeURIComponent(boundReview)}/`);

/** A request to the review's API (`/api/<x>`, see reviewApiPath). */
const request = <T>(path: string, init?: RequestInit): Promise<T> =>
	fetchJson<T>(reviewApiPath(path), init);

/**
 * GETs (or `init`s) `path` and returns its JSON; an ApiError for a failure,
 * with the server's message.
 */
export async function fetchJson<T>(
	path: string,
	init?: RequestInit,
): Promise<T> {
	let response: Response;
	try {
		response = await fetch(path, init);
	} catch (error) {
		// Cancelled (a Refresh supersedes a re-read): not a lost server.
		if (init?.signal?.aborted) throw error;
		throw new ApiError(0, "Could not reach carbonless. Is crb still running?");
	}
	const body: unknown = await response.json().catch(() => null);
	if (!response.ok) {
		if (
			response.status === STALE_PAGE_STATUS &&
			(body as { code?: unknown } | null)?.code === STALE_PAGE_CODE
		) {
			throw new StalePageError(
				String((body as { error?: unknown }).error ?? "Reload this page"),
			);
		}
		const { error, keys, code, url, current } = (body ?? {}) as {
			error?: unknown;
			keys?: unknown;
			code?: unknown;
			url?: unknown;
			current?: unknown;
		};
		throw new ApiError(
			response.status,
			typeof error === "string" ? error : `Request failed: ${response.status}`,
			Array.isArray(keys) && keys.every((k) => typeof k === "string")
				? keys
				: undefined,
			typeof code === "string" && WRITE_CODES.includes(code)
				? {
						code: code as WriteError["code"],
						...(typeof url === "string" ? { url } : {}),
						...(isComment(current) ? { current } : {}),
					}
				: undefined,
			body,
		);
	}
	return body as T;
}

const post = <T>(path: string, body?: unknown) =>
	request<T>(path, {
		method: "POST",
		headers: body === undefined ? {} : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});

const fetchSession = () => request<SessionInfo>("/api/session");
/**
 * The server's last overview read, or with `maxAge` (ms) one read from
 * GitHub at most that long ago.
 */
const fetchOverview = (maxAge?: number, signal?: AbortSignal) =>
	request<PrOverview>(
		maxAge === undefined
			? "/api/overview"
			: `/api/overview?${new URLSearchParams({ maxAge: String(maxAge) })}`,
		{ signal },
	);
/**
 * Which review to read: the session's own (the latest patch set, or the
 * snapshot before any), an earlier patch set's as reviewed (read-only), or
 * the snapshot of a head viewed before it is a patch set (files/comparison.ts).
 */
export type ReviewTarget =
	| { kind: "current" }
	| { kind: "patchset"; number: number }
	| { kind: "head"; oid: string };

export const CURRENT_REVIEW: ReviewTarget = { kind: "current" };

const reviewPath = (target: ReviewTarget) =>
	target.kind === "current"
		? "/api/review"
		: `/api/review?${new URLSearchParams(
				target.kind === "patchset"
					? { patchset: String(target.number) }
					: { head: target.oid },
			)}`;

const fetchReview = (target: ReviewTarget = CURRENT_REVIEW) =>
	request<ReviewView>(reviewPath(target));

/** With `from`, the since view's hunks: the interdiff from patch set `from`. */
const fetchHunks = (
	revision: string,
	index: number,
	from?: number,
	signal?: AbortSignal,
) =>
	request<FileHunks>(
		`/api/files/${index}/hunks?${new URLSearchParams({
			revision,
			...(from === undefined ? {} : { from: String(from) }),
		})}`,
		signal ? { signal } : undefined,
	);

/**
 * One side's bytes of file `index` (the blob route), for an `<img>`: the
 * since view's interdiff with `from`; `sniff` for an extension crb doesn't
 * know, shown as Image (the server checks raster signatures).
 */
export const blobUrl = (
	revision: string,
	index: number,
	side: "old" | "new",
	from?: number,
	sniff?: boolean,
): string =>
	reviewApiPath(
		`/api/files/${index}/blob?${new URLSearchParams({
			revision,
			side,
			...(from === undefined ? {} : { from: String(from) }),
			...(sniff ? { sniff: "1" } : {}),
		})}`,
	);

/**
 * The bytes at repo path `path` (the tree route, CAR-268), for an image a
 * rendered Markdown file embeds that the PR didn't change: at the head of
 * the snapshot with this `revision`, or with `from`, patch set `from`'s
 * head (the since view's old side). The server checks the path.
 */
export const treeBlobUrl = (
	revision: string,
	path: string,
	from?: number,
): string =>
	reviewApiPath(
		`/api/tree/blob?${new URLSearchParams({
			revision,
			path,
			...(from === undefined ? {} : { from: String(from) }),
		})}`,
	);

/** The engine's answer for patch set `from` to a patch set or a head (RereviewAnswer). */
const fetchRereview = (from: number, to: RereviewTo) =>
	request<RereviewAnswer | { pending: true }>(
		`/api/rereview?${new URLSearchParams({
			from: String(from),
			...("patchset" in to ? { to: String(to.patchset) } : { head: to.head }),
		})}`,
	);

export type RereviewTo = { patchset: number } | { head: string };
/** Several files' hunks (the search's prefetch); with `from`, the since view's. */
export const fetchHunksBatch = (
	revision: string,
	indexes: readonly number[],
	from?: number,
) =>
	request<HunksBatch>(
		`/api/files/hunks?${new URLSearchParams({
			revision,
			indexes: indexes.join(","),
			...(from === undefined ? {} : { from: String(from) }),
		})}`,
	);

/** A revision's hunks and context never change; kept this long unobserved, so a search's prefetch outlives the bar. */
export const HUNKS_KEPT_MS = 60 * 60_000;

/** Every unresolved thread of read `readId` placed into a patch set or a head. */
const fetchPlacements = (readId: string, to: RereviewTo) =>
	request<PlacementsAnswer | { pending: true }>(
		`/api/placements?${new URLSearchParams({
			read: readId,
			...("patchset" in to ? { ps: String(to.patchset) } : { head: to.head }),
		})}`,
	);

/** The reviewer moves a thread to lines of the target viewed (CAR-139). */
export const postMove = (req: MoveRequest) =>
	post<MoveAnswer>("/api/moves", req);

/** The reviewer takes a move back; with `to`, the thread's placement there. */
export const deleteMove = (id: string, to: RereviewTo) =>
	request<UndoMoveAnswer>(
		`/api/moves/${encodeURIComponent(id)}?${new URLSearchParams(
			"patchset" in to ? { ps: String(to.patchset) } : { head: to.head },
		)}`,
		{ method: "DELETE" },
	);

/**
 * Unchanged lines `from..to` of a file; with `since`, the since view's (the
 * interdiff's from that patch set, numbered as its hunks are).
 */
const fetchContext = (
	revision: string,
	index: number,
	from: number,
	to: number,
	since?: number,
	signal?: AbortSignal,
) =>
	request<DiffLine[]>(
		`/api/files/${index}/context?${new URLSearchParams({
			revision,
			newFrom: String(from),
			newTo: String(to),
			...(since === undefined ? {} : { from: String(since) }),
		})}`,
		signal ? { signal } : undefined,
	);

/**
 * `revision` must be the ReviewView.revision the changes were made on: the
 * server answers 409 `stale` when the snapshot has moved since.
 */
export const postStates = (revision: string, changes: StateChange[]) =>
	post<ReviewView>("/api/review/states", { revision, changes });

/**
 * Splits, merges or resets file `path`'s clusters (CAR-240) on the
 * ReviewView.revision shown: 409 `stale` when the snapshot moved or is an
 * earlier patch set, 400 with `reason` (and `ids`) when the edit doesn't fit.
 */
export const postLayout = (revision: string, path: string, edit: LayoutEdit) =>
	post<ReviewView>("/api/review/layout", { revision, path, edit });

/** Posts a reply to GitHub now (REST, never into a pending review). */
export const postReply = (threadId: string, req: ReplyRequest) =>
	post<ThreadUpdate>(
		`/api/threads/${encodeURIComponent(threadId)}/replies`,
		req,
	);

/** Starts a thread on GitHub (REST, never into a pending review). */
export const postThread = (req: NewThreadRequest) =>
	post<NewThreadAnswer>("/api/threads", req);

/**
 * The thread a post under `clientId` started, found on GitHub, never
 * posted (CAR-502); null when GitHub has none.
 */
export const findThread = (clientId: string) =>
	request<{ answer: NewThreadAnswer | null }>(
		`/api/threads/started/${encodeURIComponent(clientId)}`,
	);

/** Resolves or unresolves the thread on GitHub. */
export const postResolved = (threadId: string, req: ResolveRequest) =>
	post<ThreadUpdate>(
		`/api/threads/${encodeURIComponent(threadId)}/resolved`,
		req,
	);

const commentPath = (threadId: string, commentId: string) =>
	`/api/threads/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}`;

/** Edits the viewer's comment on GitHub (409 `changed` if it changed there since `from`). */
export const patchComment = (
	threadId: string,
	commentId: string,
	req: EditRequest,
) =>
	request<ThreadUpdate>(commentPath(threadId, commentId), {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(req),
	});

/**
 * Deletes the viewer's comment on GitHub; a thread's opener with replies
 * after it is blanked to "[deleted]" instead (the server decides).
 */
export const deleteComment = (threadId: string, commentId: string) =>
	request<ThreadUpdate | ThreadGone>(commentPath(threadId, commentId), {
		method: "DELETE",
	});

/** Submits the reviewer's verdict to GitHub: one review (Final Verdict). */
export const postVerdict = (req: VerdictRequest) =>
	post<VerdictAnswer>("/api/verdict", req);

const fetchVerdict = () => request<VerdictFacts>("/api/verdict");

export const postRefresh = () => post<SessionInfo>("/api/refresh");

/** The preset banner's Try again (CAR-334): the session as it is after. */
export const postPresetRetry = () => post<SessionInfo>("/api/preset/retry");
/** Reset to preset (CAR-334): the new review's id. */
export const postPresetReset = () => post<{ id: string }>("/api/preset/reset");
/** Both under this key: while one is out, a preset is being applied. */
export const PRESET_WRITE_KEY = ["preset-write"];

/**
 * The PR's preset facts (CAR-334), read again on every mount (a mark made
 * on the Files page shows as "changed" on the Overview) and every 5 s
 * while the rebuilt check runs (`updated` null; the server's ls-remote
 * ends within 15 s).
 */
export const presetQuery = queryOptions({
	queryKey: ["preset"],
	queryFn: async () => (await fetchSession()).preset ?? null,
	staleTime: 0,
	refetchInterval: (query) =>
		query.state.data?.updated === null && query.state.data.state === "applied"
			? 5000
			: false,
});
/**
 * The preset's facts read again where the banner shows (nothing without a
 * preset): the triage changed, so the review may differ from the preset.
 */
export const rereadPreset = (client: QueryClient) =>
	client.invalidateQueries({ queryKey: presetQuery.queryKey });
const fetchHead = () => request<SessionInfo>("/api/head");

/**
 * Session and overview change only through Refresh (and the head check,
 * which writes its own answer), and each overview read costs several gh
 * calls, so neither refetches on remount or tab switches.
 */
export const sessionQuery = queryOptions({
	queryKey: ["session"],
	queryFn: fetchSession,
	staleTime: Number.POSITIVE_INFINITY,
	// A failed load stays failed, with its Retry (App), until the reviewer
	// retries: each page that mounts (a lazy one, late) would otherwise ask
	// again, the header flickering between the error and loading (CAR-432).
	retryOnMount: false,
});

/** The snapshot's count's key: by base and head, as the server counts it. */
export const snapshotKey = (
	info: Pick<SessionInfo, "snapshotBase" | "snapshotHead">,
) => `snapshot ${info.snapshotBase} ${info.snapshotHead}`;

/**
 * The patch sets' commit counts (`SessionInfo.patchsets[].commits`, and
 * `snapshotCommits` before any patch set, under snapshotKey), which
 * the server counts in the background: the session read again every
 * REREVIEW_POLL_MS until every count is in, under its own key, so the
 * polls never touch the session the page runs on (the graph merges them).
 */
export const patchsetCommitsQuery = (missing: string[]) =>
	queryOptions({
		// By the counts still missing: a newly started patch set asks anew.
		queryKey: ["patchset-commits", ...missing],
		queryFn: async () => {
			const info = await fetchSession();
			// Before any patch set, the snapshot's count too, by base and head
			// (snapshotKey): a retarget asks anew.
			const snapshot =
				info.snapshotCommits === undefined
					? []
					: [[snapshotKey(info), info.snapshotCommits]];
			return Object.fromEntries([
				...info.patchsets.map((p) => [`${p.number} ${p.head}`, p.commits]),
				...snapshot,
			]) as Record<string, SessionInfo["patchsets"][number]["commits"]>;
		},
		staleTime: Number.POSITIVE_INFINITY,
		refetchInterval: (query) => {
			const data = query.state.data;
			// Asked again only while a count is still being made: one that
			// failed for good, or a patch set no longer there, stops it.
			if (query.state.status === "error") return false;
			return !data || missing.some((k) => data[k] === null)
				? REREVIEW_POLL_MS
				: false;
		},
	});

/**
 * The head check: polled every 5 minutes and on window focus, and each answer
 * is the new session info, so it goes straight into the session cache (the
 * banner reads it from there).
 */
export const headQuery = queryOptions({
	queryKey: ["head"],
	queryFn: async ({ client }) => {
		const info = await fetchHead();
		client.setQueryData(sessionQuery.queryKey, info);
		// The artifacts on GitHub move with the PR: asked on the same cycle
		// (the server reads them at most every 30 s, and a 304 is free).
		void client.invalidateQueries({ queryKey: ARTIFACTS_KEY });
		return info;
	},
	// Focus switching must not spam gh.
	staleTime: 30_000,
	refetchInterval: 300_000,
	refetchOnWindowFocus: true,
});

/**
 * The overview as the server last read it from GitHub (fast: it keeps it),
 * without its review threads (threadsQuery). Its age is `servedAt -
 * fetchedAt`, both the server's clock; see revalidateOverviewQuery.
 */
export const overviewQuery = queryOptions({
	queryKey: ["overview"],
	queryFn: ({ signal }) => fetchOverview(undefined, signal),
	staleTime: Number.POSITIVE_INFINITY,
});

/** How old a read is, by the server's clock (never the browser's). */
export const overviewAge = (o: Pick<PrOverview, "fetchedAt" | "servedAt">) =>
	Date.parse(o.servedAt) - Date.parse(o.fetchedAt);

/** An overview read longer ago than this is read again on load (not as of a cutoff). */
export const OVERVIEW_FRESH_MS = 15_000;

/** The stages the page asks for at once; it shows the furthest in. */
export const THREAD_STAGES: ThreadsStage[] = [
	"summary",
	"first",
	"firstCode",
	"full",
];

const fetchThreads = (
	readId: string,
	stage: ThreadsStage,
	signal?: AbortSignal,
) =>
	request<ThreadsView>(
		`/api/threads?${new URLSearchParams({ read: readId, stage })}`,
		{ signal },
	);

/**
 * Read `readId`'s review threads once `stage` is in. A read the server no
 * longer keeps (410) reads the overview again, so the page moves to a
 * kept one.
 */
export const threadsQuery = (readId: string, stage: ThreadsStage) =>
	queryOptions({
		queryKey: ["threads", readId, stage],
		queryFn: async ({ client, signal }) => {
			try {
				return await fetchThreads(readId, stage, signal);
			} catch (error) {
				if (readGone(error)) {
					void client.invalidateQueries({ queryKey: overviewQuery.queryKey });
				}
				throw error;
			}
		},
		staleTime: Number.POSITIVE_INFINITY,
	});

const fetchComments = (readId: string, ids: string[]) =>
	request<CommentsView>(
		`/api/comments?${new URLSearchParams({ read: readId, ids: ids.join(",") })}`,
	);

/** Comment requests out at once; an opened thread's may take one more. */
const COMMENT_REQUESTS = 2;
/** A read's comments no one shows are kept this long (a newer read drops them at once). */
const COMMENTS_KEPT_MS = 60 * 60_000;

interface Wanted {
	readId: string;
	threadId: string;
	/** Opened (someone waits on it), not only prefetched: goes first. */
	opened: boolean;
	done: Promise<ThreadComments>;
	resolve: (comments: ThreadComments) => void;
	reject: (error: unknown) => void;
}

const keyOf = (readId: string, threadId: string) => `${readId}\n${threadId}`;

/**
 * Gathers the threads whose comments are asked for in one tick into one
 * request (COMMENTS_BATCH at most), COMMENT_REQUESTS at a time, the rest
 * queued: opened threads ahead, on their own (they may take one more
 * request), then prefetched ones in the latest order asked for (`order`).
 * One asked for again while queued or on its way shares that. A read gone
 * (410), or superseded by a newer one, sends nothing more.
 */
class CommentsBatcher {
	#queue: Wanted[] = [];
	readonly #sent = new Map<string, Promise<ThreadComments>>();
	/** Prefetch order: the latest `order` call first, by position in it. */
	readonly #rank = new Map<string, { call: number; at: number }>();
	#calls = 0;
	/** Reads the server no longer keeps, with the error it said so with. */
	readonly #gone = new Map<string, unknown>();
	#current: string | undefined;
	#out = 0;
	#scheduled = false;

	load(
		readId: string,
		threadId: string,
		opened: boolean,
	): Promise<ThreadComments> {
		if (this.#gone.has(readId)) return Promise.reject(this.#gone.get(readId));
		const sent = this.#sent.get(keyOf(readId, threadId));
		if (sent !== undefined) return sent;
		const queued = this.#queue.find(
			(w) => w.readId === readId && w.threadId === threadId,
		);
		if (queued) {
			if (opened && !queued.opened) {
				this.#queue = this.#queue.filter((w) => w !== queued);
				this.#enqueue({ ...queued, opened: true });
			}
			return queued.done;
		}
		let resolve!: Wanted["resolve"];
		let reject!: Wanted["reject"];
		const done = new Promise<ThreadComments>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		this.#enqueue({ readId, threadId, opened, done, resolve, reject });
		return done;
	}

	/**
	 * Prefetched threads of `readId` go in this order, ahead of those
	 * ordered before (also those already queued).
	 */
	order(readId: string, threadIds: string[]): void {
		const call = ++this.#calls;
		threadIds.forEach((id, at) => {
			this.#rank.set(keyOf(readId, id), { call, at });
		});
	}

	/**
	 * `readId` is the read shown now: the queue of any other is dropped
	 * (each rejected), and so are its comments in `client`.
	 */
	show(client: QueryClient, readId: string): void {
		if (this.#current === readId) return;
		this.#current = readId;
		const stale = this.#queue.filter((w) => w.readId !== readId);
		this.#queue = this.#queue.filter((w) => w.readId === readId);
		// Not a 410: the overview is already the newer read.
		const error = new Error("A newer read is shown");
		for (const w of stale) w.reject(error);
		for (const key of [...this.#rank.keys()]) {
			if (!key.startsWith(`${readId}\n`)) this.#rank.delete(key);
		}
		for (const gone of [...this.#gone.keys()]) {
			if (gone !== readId) this.#gone.delete(gone);
		}
		client.removeQueries({
			queryKey: ["comments"],
			predicate: (q) => q.queryKey[1] !== readId,
		});
	}

	/** Opened ones after those opened before, ahead of the rest. */
	#enqueue(wanted: Wanted): void {
		const at = wanted.opened
			? this.#queue.findIndex((w) => !w.opened)
			: this.#queue.length;
		this.#queue.splice(at === -1 ? this.#queue.length : at, 0, wanted);
		this.#schedule();
	}

	#schedule(): void {
		if (this.#scheduled) return;
		this.#scheduled = true;
		// Whatever else is asked for in this tick joins the request.
		setTimeout(() => {
			this.#scheduled = false;
			this.#flush();
		}, 0);
	}

	/** Prefetched ones by the latest order asked for; unordered ones last. */
	#sortPrefetched(): void {
		const rank = (w: Wanted) =>
			this.#rank.get(keyOf(w.readId, w.threadId)) ?? {
				call: 0,
				at: Number.POSITIVE_INFINITY,
			};
		const opened = this.#queue.filter((w) => w.opened);
		const rest = this.#queue
			.filter((w) => !w.opened)
			.sort((a, b) => {
				const ra = rank(a);
				const rb = rank(b);
				return rb.call - ra.call || ra.at - rb.at;
			});
		this.#queue = [...opened, ...rest];
	}

	#flush(): void {
		this.#sortPrefetched();
		for (;;) {
			const head = this.#queue[0];
			if (!head) return;
			if (this.#out >= COMMENT_REQUESTS + (head.opened ? 1 : 0)) return;
			const batch = this.#queue
				.filter((w) => w.readId === head.readId && w.opened === head.opened)
				.slice(0, COMMENTS_BATCH);
			this.#queue = this.#queue.filter((w) => !batch.includes(w));
			this.#send(head.readId, batch);
		}
	}

	#send(readId: string, batch: Wanted[]): void {
		const keys = batch.map((w) => keyOf(readId, w.threadId));
		for (const [i, w] of batch.entries()) this.#sent.set(keys[i] ?? "", w.done);
		this.#out++;
		fetchComments(
			readId,
			batch.map((w) => w.threadId),
		)
			.then(
				(view) => {
					const byId = new Map(view.threads.map((t) => [t.threadId, t]));
					for (const w of batch) {
						const found = byId.get(w.threadId);
						// Left out of the answer: an error, never an empty thread.
						if (found) w.resolve(found);
						else
							w.reject(new ApiError(502, "The thread's comments are missing"));
					}
				},
				(error: unknown) => {
					for (const w of batch) w.reject(error);
					// The whole read is gone: nothing queued for it is sent.
					if (readGone(error)) {
						this.#gone.set(readId, error);
						const queued = this.#queue.filter((w) => w.readId === readId);
						this.#queue = this.#queue.filter((w) => w.readId !== readId);
						for (const w of queued) w.reject(error);
					}
				},
			)
			.finally(() => {
				for (const key of keys) this.#sent.delete(key);
				this.#out--;
				this.#flush();
			});
	}
}

const batchers = new WeakMap<QueryClient, CommentsBatcher>();
const batcherOf = (client: QueryClient) => {
	let batcher = batchers.get(client);
	if (!batcher) {
		batcher = new CommentsBatcher();
		batchers.set(client, batcher);
	}
	return batcher;
};

/**
 * A thread someone opened: its comments go ahead of the queue (also when
 * a prefetch already queued them).
 */
export const openComments = (
	client: QueryClient,
	readId: string,
	threadId: string,
) => batcherOf(client).load(readId, threadId, true);

/**
 * Prefetches go in this order, ahead of those ordered before, also those
 * already queued (the open file first, say).
 */
export const orderComments = (
	client: QueryClient,
	readId: string,
	threadIds: string[],
) => batcherOf(client).order(readId, threadIds);

/**
 * `readId` is the read on screen: another read's queued comment requests
 * are dropped, and its comments with them.
 */
export const showCommentsOf = (client: QueryClient, readId: string) =>
	batcherOf(client).show(client, readId);

/**
 * Read `readId`'s comments of thread `threadId`, batched with the others
 * asked for (CommentsBatcher): opened by default, `prefetch` to queue in
 * order behind them. A read no longer kept (410) reads the overview again,
 * as threadsQuery does. A read's comments never change; kept an hour with
 * no one showing them, and dropped once a newer read is shown.
 */
export const commentsQuery = (
	readId: string,
	threadId: string,
	prefetch = false,
) =>
	queryOptions({
		queryKey: ["comments", readId, threadId],
		queryFn: async ({ client }) => {
			try {
				return await batcherOf(client).load(readId, threadId, !prefetch);
			} catch (error) {
				if (readGone(error)) {
					void client.invalidateQueries(
						{ queryKey: overviewQuery.queryKey },
						{ cancelRefetch: false },
					);
				}
				throw error;
			}
		},
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: COMMENTS_KEPT_MS,
	});

const fetchTimeline = (readId: string, signal?: AbortSignal) =>
	request<TimelineView>(
		`/api/timeline?${new URLSearchParams({ read: readId })}`,
		{ signal },
	);

/**
 * Read `readId`'s timeline (its own read on the server, alongside the
 * threads). A read no longer kept (410) reads the overview again.
 */
export const timelineQuery = (readId: string) =>
	queryOptions({
		queryKey: ["timeline", readId],
		queryFn: async ({ client, signal }) => {
			try {
				return await fetchTimeline(readId, signal);
			} catch (error) {
				if (readGone(error)) {
					void client.invalidateQueries({ queryKey: overviewQuery.queryKey });
				}
				throw error;
			}
		},
		staleTime: Number.POSITIVE_INFINITY,
	});

/**
 * Brings the overview read at `fetchedAt` up to date: asks for one read at
 * most `maxAge` ago (the server reads GitHub again if its own is older),
 * waits for all its threads, then puts both in the cache at once, so the
 * page swaps from the old read to the new one whole. The timeline isn't
 * waited for: its own query reads the new read's, keeping the old one on
 * screen meanwhile. Keyed by the read it replaces, so it runs once per
 * read; its own key is apart from the overview's so a Refresh doesn't
 * rerun it, and a Refresh cancels it.
 */
export const revalidateOverviewQuery = (fetchedAt: string, maxAge: number) =>
	queryOptions({
		queryKey: ["overview-revalidate", fetchedAt, maxAge],
		queryFn: async ({ client, signal }) => {
			const fresh = await fetchOverview(maxAge, signal);
			const threads = await fetchThreads(fresh.readId, "full", signal);
			// A Refresh may have brought a newer one meanwhile: keep that.
			const shown = client.getQueryData(overviewQuery.queryKey);
			if (
				!shown ||
				!(Date.parse(shown.fetchedAt) > Date.parse(fresh.fetchedAt))
			) {
				client.setQueryData(
					threadsQuery(fresh.readId, "full").queryKey,
					threads,
				);
				client.setQueryData(overviewQuery.queryKey, fresh);
				// A thread the new read finds gone moves to an orphan span.
				void invalidateAgentThreads(client);
			}
			return fresh.fetchedAt;
		},
		staleTime: Number.POSITIVE_INFINITY,
	});

/**
 * The head a verdict goes on, as the page knows it (the head check's head,
 * the patch set): the server works out VerdictFacts.since against its own,
 * so an answer asked under another key may be out of date.
 */
export const sinceHeadKey = (session: SessionInfo | undefined) =>
	`${session?.head?.oid ?? ""}:${session?.patchset ?? ""}`;

/** Per client, the sinceHeadKey its last verdict answer was asked under. */
const verdictAskedUnder = new WeakMap<QueryClient, string>();

/** The sinceHeadKey the verdict answer in `client` was asked under. */
export const verdictHeadKey = (client: QueryClient) =>
	verdictAskedUnder.get(client);

/**
 * What GitHub says about merging, for the Final Verdict tab: read the first
 * time something shows it (never on first open), again on Refresh and once
 * a verdict lands.
 */
export const verdictQuery = queryOptions({
	queryKey: ["verdict"],
	queryFn: async ({ client, signal }) => {
		const under = sinceHeadKey(client.getQueryData(sessionQuery.queryKey));
		const facts = await fetchVerdict();
		// A read cancelled by a newer one (the head moved again) keeps out:
		// its answer never shows, so neither does the key it was asked under.
		if (!signal.aborted) verdictAskedUnder.set(client, under);
		return facts;
	},
	staleTime: Number.POSITIVE_INFINITY,
	// What changed since the reviewer's verdict comes from the engine:
	// asked again while it computes (the server keeps its GitHub read).
	refetchInterval: (query) =>
		query.state.data?.since?.changes.status === "pending"
			? REREVIEW_POLL_MS
			: false,
});

/** Every review query's key starts with this (invalidate them all at once). */
export const REVIEW_KEY = ["review"] as const;

/** The agent threads' key (agentThreadsQuery). */
export const AGENT_THREADS_KEY = ["agent", "threads"] as const;
/** Every agent placements query's key starts with this (agentPlacementsQuery). */
export const AGENT_PLACEMENTS_KEY = ["agent-placements"] as const;

/**
 * Reads the agent threads and their placements again: a new GitHub read
 * can delete a thread, and its conversation then shows as an orphan span
 * (the server's join), not under a card that is gone.
 */
const invalidateAgentThreads = (client: QueryClient) =>
	Promise.all([
		client.invalidateQueries({ queryKey: AGENT_THREADS_KEY }),
		client.invalidateQueries({ queryKey: AGENT_PLACEMENTS_KEY }),
	]);

/**
 * The review to show: the session's own (key `["review"]`, which a stored
 * write replaces at once), an earlier patch set's, or a viewed head's.
 */
export const reviewQuery = (target: ReviewTarget = CURRENT_REVIEW) =>
	queryOptions({
		queryKey:
			target.kind === "current"
				? [...REVIEW_KEY]
				: target.kind === "patchset"
					? [...REVIEW_KEY, "ps", target.number]
					: [...REVIEW_KEY, "head", target.oid],
		queryFn: () => fetchReview(target),
	});

/** How soon a page asks again whether a commit viewed is the PR's: while the check runs, and once it couldn't be told. */
const COMMIT_CHECKING_MS = 2_000;
const COMMIT_UNKNOWN_MS = 30_000;
const COMMIT_ASKS = 20;

/** Whether a commit viewed is one of the PR's (CAR-267), asked until crb can tell. */
export const commitQuery = (oid: string) =>
	queryOptions({
		queryKey: ["commit", oid],
		queryFn: () =>
			request<CommitStanding>(
				`/api/commit?${new URLSearchParams({ head: oid })}`,
			),
		// A few times, not for as long as the page is open.
		refetchInterval: ({ state: { data, dataUpdateCount } }) =>
			data?.of === true || dataUpdateCount >= COMMIT_ASKS
				? false
				: data?.pending
					? COMMIT_CHECKING_MS
					: COMMIT_UNKNOWN_MS,
	});

/** A per-revision read answered 409: the review's session doesn't know that revision. */
const staleAnswer = (error: unknown): boolean =>
	error instanceof ApiError && error.status === 409;

/**
 * After a per-revision read answered 409 (the review's session no longer
 * knows the revision: a restart or another session replaced the one that
 * built it), reads every review shown again: the new session builds the
 * viewed snapshot (a viewed head, a patch set) as it answers, or the page
 * moves to the review's new revision. The session and overview are read
 * again too. One read for a burst: a 409 while one is out joins it
 * (`cancelRefetch: false`). Never rejects (a failed read leaves the next
 * ask to fail as it would have) (CAR-489).
 */
export async function rereadReview(client: QueryClient): Promise<void> {
	for (const queryKey of [sessionQuery.queryKey, overviewQuery.queryKey]) {
		void client.invalidateQueries({ queryKey }, { cancelRefetch: false });
	}
	await client.refetchQueries(
		{ queryKey: REVIEW_KEY, type: "active" },
		{ cancelRefetch: false },
	);
}

/**
 * Asks for a snapshot's lines; a 409 reads the review again (rereadReview),
 * then asks once more, so the lines recover by themselves and the file
 * shows loading meanwhile, never failed (CAR-489). A second 409 fails.
 * When the review moved to another revision the page follows it to the
 * new key; the old key's query, unobserved, is cancelled (`signal`), so
 * it makes no read of its own.
 */
async function followingSnapshot<T>(
	client: QueryClient,
	signal: AbortSignal,
	ask: () => Promise<T>,
): Promise<T> {
	try {
		return await ask();
	} catch (error) {
		if (!staleAnswer(error) || signal.aborted) throw error;
		await rereadReview(client);
		if (signal.aborted) throw error;
		return ask();
	}
}

/**
 * A byte read by url (the blob and tree routes, which answer 409 as the
 * lines do): once more after rereadReview when it answered 409. The
 * second answer is the caller's, a 409 included.
 */
export async function fetchFollowing(
	client: QueryClient,
	url: string,
	init?: RequestInit,
): Promise<Response> {
	const first = await fetch(url, init);
	if (first.status !== 409 || init?.signal?.aborted) return first;
	await rereadReview(client);
	return fetch(url, init);
}

/**
 * An `<img>` that failed: whether its url answered 409 and the review has
 * been read again (rereadReview), so the image is worth asking once more
 * (`againUrl`). A HEAD: no bytes.
 */
export async function staleThenReread(
	client: QueryClient,
	url: string,
): Promise<boolean> {
	try {
		const response = await fetch(url, { method: "HEAD" });
		if (response.status !== 409) return false;
	} catch {
		return false;
	}
	await rereadReview(client);
	return true;
}

/** Marks a byte url's second ask, so the browser asks anew (the server ignores it). */
export const againUrl = (url: string): string =>
	`${url}${url.includes("?") ? "&" : "?"}again=1`;

export const hunksQuery = (revision: string, index: number, from?: number) =>
	queryOptions({
		queryKey: ["hunks", revision, index, from ?? null],
		queryFn: ({ client, signal }) =>
			followingSnapshot(client, signal, () =>
				fetchHunks(revision, index, from, signal),
			),
		// A revision's hunks never change.
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: HUNKS_KEPT_MS,
	});

/** How often the page asks again while the engine is still computing. */
export const REREVIEW_POLL_MS = 2000;

/**
 * A comparison's failures in a row (by its query key), until an answer
 * lands: the last failure, and whether a job the server started anew
 * after it is still out (answered pending since).
 */
const rereviewRuns = new Map<
	string,
	{ inARow: number; error: Error; retrying: boolean }
>();
/** Bumped when a comparison is left or answered: an ask out then writes no run. */
const rereviewEpochs = new Map<string, number>();
/** The clients whose cache ends a run when its comparison is left. */
const watchedClients = new WeakSet<QueryClient>();

/** Forgets every run of failures (tests: each starts clean). */
export const resetRereviewRuns = () => {
	rereviewRuns.clear();
	rereviewEpochs.clear();
};

/**
 * A comparison no reader observes any more ends its run of failures: one
 * come back to starts afresh, a spinner while its job computes, never
 * the failure it was left at (principle 8; CAR-504). A failed query is
 * dropped from the cache (the next reader asks anew); an answer in, or
 * still computing, is kept as it is.
 */
function endRunsOnLeave(client: QueryClient) {
	if (watchedClients.has(client)) return;
	watchedClients.add(client);
	client.getQueryCache().subscribe((event) => {
		if (event.query.queryKey[0] !== "rereview") return;
		if (event.type !== "observerRemoved" && event.type !== "removed") return;
		// After the change settles: a reader that only moved (a re-render
		// that resubscribes) is back by then.
		queueMicrotask(() => {
			const query = event.query;
			if (event.type === "observerRemoved" && query.getObserversCount() > 0)
				return;
			const id = query.queryHash;
			if (!rereviewRuns.has(id)) return;
			rereviewRuns.delete(id);
			rereviewEpochs.set(id, (rereviewEpochs.get(id) ?? 0) + 1);
			if (query.state.status === "error")
				client.removeQueries({ queryKey: query.queryKey, exact: true });
		});
	});
}

/**
 * The failure comparison `from` → `to` stands at, the same for every
 * reader (CAR-504): the query's own error, else, while a failed
 * comparison with no data yet is asked again, its run's last failure (a
 * query with no data drops its error on each new ask; the failure stays
 * shown meanwhile, never a spinner between two failures).
 */
export const rereviewError = (
	from: number,
	to: RereviewTo,
	result: { error: Error | null; isFetching: boolean },
): Error | null =>
	result.error ??
	(result.isFetching
		? (rereviewRuns.get(JSON.stringify(rereviewQuery(from, to).queryKey))
				?.error ?? null)
		: null);

/** Whether a failed comparison is asked again at once (focus, reconnect). */
const askAgainAfterFailure = (state: { status: string; error: unknown }) =>
	state.status === "error" && !refusal(state.error)
		? ("always" as const)
		: false;

/**
 * The engine's answer for patch set `from` to `to`: polled every
 * REREVIEW_POLL_MS while `pending`, then kept (a mark on the compared
 * patch set invalidates it: the carries follow the marks). A failed ask
 * (a server or network failure, never a refusal) is asked again by
 * itself: the server drops a failed job and starts it anew on the next
 * ask, and a viewed head's marks wait for the answer (CAR-488), so a
 * failed first ask must not leave them waiting until a reload. It backs
 * off as placements do (1 s, 2 s, 4 s … up to 30 s by the failures in a
 * row), so an engine that keeps failing isn't restarted every 2 s, and is
 * asked again at once on window focus or reconnect. While the restarted
 * job is out (answered pending) it is asked every REREVIEW_POLL_MS, and
 * the query keeps standing at the failure, so the failure's sign never
 * flickers to a spinner and back (CAR-504); only an answer ends the run,
 * or leaving the comparison (endRunsOnLeave). Read the failure with
 * rereviewError.
 */
export const rereviewQuery = (from: number, to: RereviewTo) =>
	queryOptions({
		queryKey: [
			"rereview",
			from,
			...("patchset" in to ? ["ps", to.patchset] : ["head", to.head]),
		],
		queryFn: async ({ client, queryKey }) => {
			endRunsOnLeave(client);
			const id = JSON.stringify(queryKey);
			const epoch = rereviewEpochs.get(id);
			const left = () => rereviewEpochs.get(id) !== epoch;
			let next: RereviewAnswer | { pending: true };
			try {
				next = await fetchRereview(from, to);
			} catch (error) {
				if (left()) throw error;
				const inARow = (rereviewRuns.get(id)?.inARow ?? 0) + 1;
				rereviewRuns.set(id, {
					inARow,
					error: error as Error,
					retrying: false,
				});
				throw error;
			}
			const run = left() ? undefined : rereviewRuns.get(id);
			if (!("pending" in next)) {
				rereviewRuns.delete(id);
				// An ask still out from before (cancelled, its fetch not)
				// writes no failure over this answer.
				rereviewEpochs.set(id, (rereviewEpochs.get(id) ?? 0) + 1);
			} else if (run) {
				// The job started anew: still the failure until it answers.
				run.retrying = true;
				throw run.error;
			}
			return next;
		},
		staleTime: Number.POSITIVE_INFINITY,
		refetchInterval: (query) => {
			if (query.state.status === "error") {
				if (refusal(query.state.error)) return false;
				const run = rereviewRuns.get(query.queryHash);
				return run?.retrying
					? REREVIEW_POLL_MS
					: placementsBackoff(run?.inARow ?? 1);
			}
			return query.state.data && "pending" in query.state.data
				? REREVIEW_POLL_MS
				: false;
		},
		// Only after a failure: an answer in is kept (staleTime).
		refetchOnWindowFocus: (query) => askAgainAfterFailure(query.state),
		refetchOnReconnect: (query) => askAgainAfterFailure(query.state),
	});

/**
 * Failed asks in a row before the placements read as failed (CAR-271),
 * counted across the server's job restarts (each starts `pending`).
 */
export const PLACEMENTS_TRIES = 3;
/** The longest wait between two asks after placements failures. */
export const PLACEMENTS_BACKOFF_MAX_MS = 30_000;

/**
 * The wait before asking for the placements again after `failures`
 * failures in a row: 1 s, 2 s, 4 s … up to PLACEMENTS_BACKOFF_MAX_MS.
 */
export const placementsBackoff = (failures: number) =>
	Math.min(PLACEMENTS_BACKOFF_MAX_MS, 1000 * 2 ** Math.max(0, failures - 1));

/** A failed placements ask, with the failures in a row it ends (placementsQuery). */
type PlacementsFailure = Error & { inARow?: number };

/** The failures in a row a failed ask ends; `fallback` for one that doesn't say. */
const inARow = (error: unknown, fallback = 1) =>
	(error as PlacementsFailure | null)?.inARow ?? fallback;

/**
 * Whether a failed placements ask is tried again at once: until
 * PLACEMENTS_TRIES failures in a row (a pending answer between them, a job
 * the server started anew, doesn't end the run: only an answer does). A
 * server or network failure is; a refusal (a 4xx: a bad ask, a read gone)
 * never.
 */
export const retryPlacements = (failureCount: number, error: Error) =>
	inARow(error, failureCount + 1) < PLACEMENTS_TRIES && !refusal(error);

/** A 4xx: asking again the same way gets the same answer. */
const refusal = (error: unknown) =>
	error instanceof ApiError && error.status >= 400 && error.status < 500;

/**
 * When to ask for the placements again by itself: every REREVIEW_POLL_MS
 * while pending or still completing; after a failure, with backoff by the
 * failures in a row (the third: 4 s, then 8 s, 16 s, then every 30 s),
 * until an answer lands; never after a refusal (a 4xx), nor once in.
 */
export function placementsPoll(state: {
	status: "pending" | "error" | "success";
	error: unknown;
	data: PlacementsAnswer | { pending: true } | undefined;
}): number | false {
	if (state.status === "error")
		return refusal(state.error)
			? false
			: placementsBackoff(Math.max(PLACEMENTS_TRIES, inARow(state.error)));
	return state.data &&
		("pending" in state.data || state.data.complete === false)
		? REREVIEW_POLL_MS
		: false;
}

/** Each placements query's failures in a row (by its key), until an answer. */
const failuresInARow = new Map<string, number>();

/**
 * The threads' placements in a snapshot for one read: polled every
 * REREVIEW_POLL_MS while `pending`, then kept (a placement write updates
 * it; a new read is another key). A failure is tried again, and reads as
 * failed after PLACEMENTS_TRIES in a row (pending answers between them
 * included: the server answers a failed job's error for a while, then
 * starts it anew); it is then asked again by itself with backoff, and on
 * window focus or reconnect, so a passing failure clears without a Retry
 * (CAR-271). A read no longer kept (410) reads the overview again; its
 * users show it as loading (readGone), never as failed.
 */
export const placementsQuery = (readId: string, to: RereviewTo) =>
	queryOptions({
		queryKey: [
			"placements",
			readId,
			...("patchset" in to ? ["ps", to.patchset] : ["head", to.head]),
		],
		queryFn: async ({ client, queryKey }) => {
			const id = JSON.stringify(queryKey);
			let next: PlacementsAnswer | { pending: true };
			try {
				next = await fetchPlacements(readId, to);
			} catch (error) {
				// The read is gone: the overview is read again, as threadsQuery
				// does, and the placements follow the new read (CAR-446).
				if (readGone(error)) {
					void client.invalidateQueries(
						{ queryKey: overviewQuery.queryKey },
						{ cancelRefetch: false },
					);
				}
				const n = (failuresInARow.get(id) ?? 0) + 1;
				failuresInARow.set(id, n);
				if (error instanceof Error) (error as PlacementsFailure).inARow = n;
				throw error;
			}
			// Only an answer ends a run of failures, never "still placing".
			if (!("pending" in next)) failuresInARow.delete(id);
			// Placements once shown never go back to spinners (a job the
			// server started again answers pending for a while).
			if ("pending" in next) {
				const shown = client.getQueryData<PlacementsAnswer | { pending: true }>(
					queryKey,
				);
				// Still asked again until the new answer is in (a thread made
				// on an earlier commit placed anew, CAR-233).
				if (shown && !("pending" in shown))
					return { ...shown, complete: false };
			}
			return next;
		},
		staleTime: Number.POSITIVE_INFINITY,
		retry: retryPlacements,
		retryDelay: (failureCount, error) =>
			placementsBackoff(inARow(error, failureCount + 1)),
		refetchInterval: (query) =>
			placementsPoll({
				status: query.state.status,
				error: query.state.error,
				data: query.state.data,
			}),
		// Only after a failure: an answer in is kept (staleTime).
		refetchOnWindowFocus: (query) =>
			query.state.status === "error" && !refusal(query.state.error)
				? "always"
				: false,
		refetchOnReconnect: (query) =>
			query.state.status === "error" && !refusal(query.state.error)
				? "always"
				: false,
	});

export const contextQuery = (
	revision: string,
	index: number,
	from: number,
	to: number,
	/** The since view's patch set (hunksQuery's `from`): its own lines. */
	since?: number,
) =>
	queryOptions({
		queryKey: ["context", revision, index, from, to, since ?? null],
		queryFn: ({ client, signal }) =>
			followingSnapshot(client, signal, () =>
				fetchContext(revision, index, from, to, since, signal),
			),
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: HUNKS_KEPT_MS,
	});

/** Review artifacts' answer (CAR-438): their own files and progress. */
export const ARTIFACTS_KEY = ["artifacts"] as const;

/** `?since=<n>` for the since view from patch set n; nothing for the full view. */
const sinceSearch = (since: number | null) =>
	since === null ? "" : `?${new URLSearchParams({ since: String(since) })}`;

/** The artifacts' key: the full view's (`since` null) or the since view's. */
export const artifactsKey = (since: number | null) =>
	[...ARTIFACTS_KEY, since ?? "full"] as const;

/** The full view, or with `since` the since view from that patch set (principle 9). */
export const artifactsQuery = (since: number | null) =>
	queryOptions({
		queryKey: artifactsKey(since),
		queryFn: () =>
			request<ArtifactsResponse>(`/api/artifacts${sinceSearch(since)}`),
		// GitHub's artifacts are read in the background (CAR-575), and the
		// synced ones pushed there (CAR-613): asked again while a read or a
		// push is under way, more slowly while a failed push waits to be
		// tried again on its own (its outcome then shows), and then not at all.
		refetchInterval: (query) => {
			const data = query.state.data;
			const busy =
				data?.github.busy ||
				data?.sync?.some((s) => s.state === "pushing") === true;
			if (busy) return GITHUB_ARTIFACTS_POLL_MS;
			const retrying = data?.sync?.some(
				(s) => s.state === "failed" && s.retrying,
			);
			return retrying ? SYNC_RETRY_POLL_MS : false;
		},
	});

/** How often the artifacts are asked again while GitHub's are being read. */
const GITHUB_ARTIFACTS_POLL_MS = 1000;
/** How often while a failed push waits for its retry (30 s at first, up to 10 min). */
const SYNC_RETRY_POLL_MS = 15_000;

/**
 * Marks on artifact lines; `revision` is ArtifactsResponse.revision (409
 * `stale` once other versions show), `since` the view's (its own marks).
 */
export const postArtifactStates = (
	revision: string,
	changes: StateChange[],
	since: number | null,
) =>
	post<ArtifactsResponse>(`/api/artifacts/states${sinceSearch(since)}`, {
		revision,
		changes,
	});

/**
 * Turns the sync of the viewer's artifact `path` with the PR's GitHub
 * artifacts on or off (CAR-613): the toggle, after its confirm.
 */
export const postArtifactSync = (path: string, on: boolean) =>
	post<ArtifactsResponse>("/api/artifacts/sync", { path, on });

/** Attaches `file` at `path` on the base or head side (multipart). */
export const postArtifact = (req: {
	side: "base" | "head";
	path: string;
	file: Blob;
}) => {
	const form = new FormData();
	form.set("side", req.side);
	form.set("path", req.path);
	form.set("file", req.file, req.path.slice(req.path.lastIndexOf("/") + 1));
	return request<ArtifactVersion>("/api/artifacts", {
		method: "POST",
		body: form,
	});
};

/** How long a merge read waits before asking again while GitHub computes. */
const MERGE_COMPUTING_MS = 5_000;
/** How many times it asks again while GitHub computes (then the head check's pace). */
const MERGE_COMPUTING_TRIES = 6;

/**
 * What the merge banner offers (CAR-454), read on the head check's pace
 * (on load, every 5 minutes and on focus) and again on Refresh; a few
 * times more, briefly, while GitHub is still working out mergeability.
 */
/** The merge banner's facts; `fresh`: a new GitHub read, not the server's shared one. */
export const fetchMergeFacts = (fresh = false) =>
	request<MergeFacts>(fresh ? "/api/merge?fresh=1" : "/api/merge");

export const mergeQuery = queryOptions({
	queryKey: ["merge"],
	queryFn: () => fetchMergeFacts(),
	staleTime: 30_000,
	// Its own pace asks again; retries would only knock on a crb that is
	// down (an update's restart) for seconds after.
	retry: false,
	// Closed, or merged with nothing left to do: nothing can change.
	refetchOnWindowFocus: (query) => !query.state.data?.final,
	refetchInterval: (query) => {
		if (query.state.data?.final) return false;
		// Answers in a row that said "computing" (a settled one starts over).
		if (!query.state.data?.computing) computingAnswers = 0;
		else if (query.state.dataUpdatedAt !== computingAt) {
			computingAt = query.state.dataUpdatedAt;
			computingAnswers++;
		}
		return query.state.data?.computing &&
			computingAnswers <= MERGE_COMPUTING_TRIES
			? MERGE_COMPUTING_MS
			: 300_000;
	},
});
// Module state: a page shows one review for its life (bindReview).
let computingAnswers = 0;
let computingAt = 0;

/** One merge write on the reviewer's click: the facts after it. */
export const postMerge = (req: MergeRequest) =>
	post<MergeFacts>("/api/merge", req);

/** Remembers the reviewer's merge choices on this repo. */
export const postMergePrefs = (prefs: MergePrefs) =>
	post<null>("/api/merge/prefs", prefs);

/**
 * The reviewer's triage (CAR-604): the tab `/r/<id>` opens on and the path
 * they last chose. Read once; patchTriage keeps what changes here.
 */
export const triageQuery = queryOptions({
	queryKey: ["triage"],
	queryFn: () => request<TriageView>("/api/triage"),
	staleTime: Number.POSITIVE_INFINITY,
});

/**
 * The files an ask's link to `path:line` may name at `head` (the triage's):
 * what Preview needs to show the asks as they post. Asked again each time,
 * with the last answer meanwhile: a retarget moves them and not the head.
 */
export const triageFilesQuery = (head: string) =>
	queryOptions({
		queryKey: ["triage-files", head],
		queryFn: () => request<TriageFiles>("/api/triage/files"),
		staleTime: 0,
	});

/**
 * Where the review lands while triageQuery holds no answer: the ref's word,
 * read at once even while the review opens, or a path chosen here since,
 * which takes its place (patchTriage). triageQuery stays unread (an
 * analysis there may be is never taken for none), and an answer it holds
 * came later, and goes first. Under triageQuery's key, so a reset of that
 * one forgets this too.
 */
export const landingQuery = queryOptions({
	queryKey: [...triageQuery.queryKey, "landing"],
	queryFn: async () =>
		(await request<{ landing: Landing }>("/api/triage/landing")).landing,
	staleTime: Number.POSITIVE_INFINITY,
});

/**
 * Records a path that posts nothing, chosen on `head`, the head they saw
 * (triageHead; 409 on any other), and keeps it (patchTriage),
 * so a later landing follows it without asking.
 */
export function recordPath(
	client: QueryClient,
	body: { head: string; path: Path },
): Promise<void> {
	return inTriageTurn(client, async () => {
		await post<null>("/api/triage/path", body);
		const { queryKey } = triageQuery;
		const cut = await cutTriageRead(client);
		patchTriage(client, {
			landing: landingAfter(body.path),
			path: { ...body, at: new Date().toISOString() },
		});
		void rereadPreset(client);
		// Cut short with nothing read before it, a page waiting on it would wait
		// for good: it is read anew, after the write.
		if (cut && client.getQueryData(queryKey) === undefined) {
			void client.refetchQueries({ queryKey, exact: true, type: "active" });
		}
	});
}

/**
 * A path as the reviewer pressed it (PathInput): its asks posted to GitHub,
 * and with `prepare` the agent asked. Keeps the triage answered with it.
 * A refused one, or one with no answer, leaves what was read, then reads it
 * again: the path holds what became of it.
 */
export const choosePath = (
	client: QueryClient,
	body: PathInput,
): Promise<PathAnswer> =>
	inTriageTurn(client, async () => {
		try {
			const answer = await post<PathAnswer>("/api/triage/path", body);
			if (answer.view) await keepTriage(client, answer.view);
			else rereadTriage(client);
			return answer;
		} catch (error) {
			rereadTriage(client);
			throw error;
		}
	});

/** Has the triage read again: what the page holds is older than a write. */
function rereadTriage(client: QueryClient): void {
	const { queryKey } = triageQuery;
	void client.invalidateQueries({ queryKey, exact: true });
}

/** Each client's last triage write, settled or not. */
const triageWrites = new WeakMap<QueryClient, Promise<unknown>>();

/**
 * Runs a triage write once the one before it has its answer: sent side by
 * side, two answers could come back in either order, and the older one
 * would take the newer one's place.
 */
function inTriageTurn<T>(
	client: QueryClient,
	write: () => Promise<T>,
): Promise<T> {
	const before = triageWrites.get(client) ?? Promise.resolve();
	const turn = before.then(write);
	triageWrites.set(
		client,
		turn.catch(() => {}),
	);
	return turn;
}

/** Stops a read of the triage still out: it may have been answered before a write. Whether there was one. */
async function cutTriageRead(client: QueryClient): Promise<boolean> {
	const { queryKey } = triageQuery;
	const cut = client.isFetching({ queryKey, exact: true }) > 0;
	await client.cancelQueries({ queryKey, exact: true });
	return cut;
}

/**
 * A write that answers the triage as it is after it: triageQuery then holds
 * that answer. A refused one rejects and leaves what was read, which is
 * read again when it was of a head the PR has left.
 */
const writeTriage = (client: QueryClient, path: string, body: unknown) =>
	inTriageTurn(client, async () => {
		const view = await post<TriageView>(path, body).catch((error) => {
			const body = error instanceof ApiError ? error.body : null;
			const { code } = (body ?? {}) as { code?: unknown };
			if (code === "triage-head") rereadTriage(client);
			throw error;
		});
		await keepTriage(client, view);
		return view;
	});

/** Keeps the triage a write answered. */
async function keepTriage(
	client: QueryClient,
	view: TriageView,
): Promise<void> {
	const cut = await cutTriageRead(client);
	const { queryKey } = triageQuery;
	client.setQueryData(queryKey, view);
	client.removeQueries({ queryKey: landingQuery.queryKey, exact: true });
	void rereadPreset(client);
	// The read cut short was after something newer (the agent's, say).
	if (cut) {
		void client.refetchQueries({ queryKey, exact: true, type: "active" });
	}
}

/** Saves an edit of the reviewer's to the triage; `head` as recordPath's. */
export const editTriage = (client: QueryClient, body: EditInput) =>
	writeTriage(client, "/api/triage/edit", body);

/** Saves what the reviewer decided on a suggestion of the agent's. */
export const decideTriage = (client: QueryClient, body: DecideInput) =>
	writeTriage(client, "/api/triage/suggestion", body);

/**
 * Keeps where the review lands and the path chosen in triageQuery's answer,
 * beside what was read. With nothing read, only the landing is kept, apart
 * (landingQuery): triageQuery goes on loading, or saying why it can't be
 * read, and never shows a triage nobody read.
 */
export function patchTriage(
	client: QueryClient,
	known: Pick<TriageView, "landing" | "path">,
): void {
	const read = client.getQueryData(triageQuery.queryKey);
	const { queryKey } = landingQuery;
	if (read) {
		client.setQueryData(triageQuery.queryKey, { ...read, ...known });
		client.removeQueries({ queryKey, exact: true });
	} else {
		// A read of the ref still out is from before this path. Its cancel
		// takes effect at once; the promise is only its end.
		void client.cancelQueries({ queryKey, exact: true });
		client.setQueryData(queryKey, known.landing);
	}
}

/**
 * Reads the PR from GitHub again, as the header's Refresh does: the
 * session, then the overview, the review and the verdict.
 */
export async function refreshReview(client: QueryClient): Promise<SessionInfo> {
	await client.cancelQueries({ queryKey: ["overview-revalidate"] });
	const info = await postRefresh();
	client.setQueryData(sessionQuery.queryKey, info);
	await afterRefresh(client);
	return info;
}

/** What a Refresh reads again once the session is back (App's and refreshReview). */
export function afterRefresh(client: QueryClient) {
	// A thread deleted on GitHub shows its conversation as a span. Not
	// waited for: placements can take a while.
	void invalidateAgentThreads(client);
	return Promise.all([
		client.invalidateQueries({ queryKey: overviewQuery.queryKey }),
		client.invalidateQueries({ queryKey: REVIEW_KEY }),
		// GitHub's artifacts too: the server reads them again at once.
		client.invalidateQueries({ queryKey: ARTIFACTS_KEY }),
		// Read only once the tab has shown (refetched only if so).
		client.invalidateQueries({ queryKey: verdictQuery.queryKey }),
		client.invalidateQueries({ queryKey: mergeQuery.queryKey }),
	]);
}
