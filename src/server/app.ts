import { existsSync } from "node:fs";
import { type FileHandle, open, readFile } from "node:fs/promises";
import { join } from "node:path";
// Its types (reply.sendFile); the plugin itself loads only with a web root.
import type {} from "@fastify/static";
import Fastify, {
	type FastifyInstance,
	type FastifyPluginAsync,
	type FastifyRequest,
} from "fastify";
import {
	type ActivityAnswer,
	MAX_ACTIVITY_IDS,
	REQUEST_ID,
	REQUEST_ID_HEADER,
} from "../shared/activity.js";
import {
	type AgentConfig,
	type AgentMessageRequest,
	type AgentPostedRequest,
	type AgentSkills,
	type AgentView,
	type ChaptersAsk,
	MAX_AGENT_TEXT,
	type OpenAgentThreadRequest,
	type TriageAsk,
} from "../shared/agent.js";
import {
	ARTIFACT_LIMITS,
	artifactContentMatches,
	artifactMediaTypeOf,
	isArtifactMediaType,
	isArtifactPath,
} from "../shared/artifacts.js";
import type { CloneState } from "../shared/firstClone.js";
import { assetImageType, isAssetId } from "../shared/githubAssets.js";
import type { MyBook } from "../shared/glossary.js";
import {
	IMAGE_AUTO_LOAD_BYTES,
	imageTypeOf,
	sniffRaster,
} from "../shared/imageTypes.js";
import {
	type LayoutEdit,
	type LayoutRow,
	MAX_LAYOUT_ENTRIES,
} from "../shared/layout.js";
import { type LineRanges, parseRanges } from "../shared/lineRanges.js";
import {
	type MergePrefs,
	type MergeRequest,
	mergePrefsProblem,
	mergeRequestProblem,
} from "../shared/merge.js";
import { isMermaidPath, MERMAID_MAX_BYTES } from "../shared/mermaidPath.js";
import { PAGE_BUILD_HEADER, pageEntryOf } from "../shared/pageBuild.js";
import { isSafePath } from "../shared/repoPath.js";
import { emptyTriage } from "../shared/triage.js";
import {
	type ClusterState,
	COMMENTS_BATCH,
	type EditRequest,
	HUNKS_BATCH,
	type NewThreadAnswer,
	type NewThreadRequest,
	type ReplyRequest,
	type ReviewView,
	type SinceMark,
	type StateChange,
	type ThreadsStage,
	type VerdictRequest,
	type WriteError,
} from "../shared/types.js";
import {
	type AutoInstallRequest,
	type BusyReport,
	type ChannelRequest,
	type CheckRequest,
	TAB_HEADER,
	TAB_ID,
	type UpdateInfo,
	type UpdateRequest,
} from "../shared/update.js";
import {
	isPublicIcon,
	registerAccessKey,
	registerHostCheck,
} from "./access.js";
import { activityOf, enterActivity, trackRequest } from "./activity.js";
import { checkAgent } from "./agent/acp.js";
import { agentsDir } from "./agent/checkout.js";
import {
	type AgentConfigInput,
	AgentConflictError,
	type AgentHost,
	AgentRequestError,
	agentConfig,
	agentConfigForPage,
	maskAgentEnv,
	noteAgentConfigSaved,
	restoreAgentEnv,
} from "./agent/host.js";
import { JoinElsewhereError, StaleJoinRequestError } from "./agent/join.js";
import { readLatestSkills } from "./agent/latestSkills.js";
import {
	AgentLinkError,
	UnknownAgentMessageError,
	UnknownAgentThreadError,
} from "./agent/store.js";
import { markSetupDone, readSetupDone } from "./agentSetupDone.js";
import { MultipartError, parseMultipart } from "./artifacts/multipart.js";
import {
	ArtifactLimitError,
	UnknownArtifactVersionError,
} from "./artifacts/store.js";
import { parseAsOf } from "./asOf.js";
import { stopAllKeeps } from "./attention/handoff.js";
import { registerAttentionRoutes } from "./attention/routes.js";
import { browserTraceOn, registerBrowserTrace } from "./browserTrace.js";
import type { ReviewChapters } from "./chapters/review.js";
import {
	ChaptersBehindError,
	ChaptersCarryError,
	ChaptersHeadError,
	ChaptersRefusedError,
} from "./chapters/types.js";
import { isCloning } from "./clone.js";
import { ConfigUnreadableError, updateConfig } from "./config.js";
import { FailureLog } from "./errorLog.js";
import { CommitGoneError, GhError, WriteRefusedError } from "./errors.js";
import { bundledExtensionNotes, registerExtensionRoutes } from "./extension.js";
import { NODE_ID, parsePrArg, validOwnerRepo } from "./gh.js";
import { GitError } from "./git.js";
import {
	type BookState,
	BooksUnavailableError,
	booksAt,
	UnknownBookError,
} from "./glossary/books.js";
import { REVIEW_BOOK, type ReviewGlossary } from "./glossary/compose.js";
import {
	GlossaryClientIdError,
	GlossaryLimitError,
	GlossaryRestoreContentError,
	GlossaryRestoreError,
	UnknownGlossaryEntryError,
} from "./glossary/store.js";
import type { HomeService } from "./home/homeService.js";
import { registerHomeRoutes } from "./home/routes.js";
import { HomeSearch } from "./home/search.js";
import { TriageSlotReader } from "./home/triageSlots.js";
import { lazyCompilers } from "./lazyCompilers.js";
import { MARKER_ID } from "./marker.js";
import { joinableDeps, listJoinable, registerMcp } from "./mcp/routes.js";
import { newThreadProblem } from "./newThreads.js";
import {
	readOverviewSettings,
	saveOverviewSettings,
} from "./overviewSettings.js";
import { booksRepoDir } from "./paths.js";
import { type HeadSpec, parseHead } from "./pinnedHead.js";
import {
	questionListParam,
	readQuestions,
	resetQuestions,
	saveQuestions,
} from "./questions.js";
import {
	type OpenRequest,
	RefusedReviewError,
	type SessionRegistry,
	UnknownReviewError,
} from "./registry.js";
import type { ReopenReads } from "./reopenReads.js";
import { parseMoveBody } from "./rereview/moveBody.js";
import {
	DeadMoveError,
	InvalidPlacementError,
	MoveCapError,
	UnknownMoveThreadError,
} from "./rereview/threads.js";
import { isLowerUlid } from "./review/events.js";
import {
	InvalidChangeError,
	LayoutRefusedError,
	RefusedChangeError,
	refusedMessage,
	StaleSnapshotError,
} from "./review/reviews.js";
import {
	NoArtifactsError,
	type Session,
	SessionClosedError,
	UnknownReadError,
} from "./session.js";
import { listenedAt } from "./startup.js";
import { defaultLimits, registerTestHooks, TestDoor } from "./testHooks.js";
import { editProblem, replyProblem } from "./threadWrites.js";
import { parseTraceparent, type Span, type Tracer, tracer } from "./trace.js";
import { treePath } from "./treePath.js";
import { type AutoAnalysis, AutoOffError } from "./triage/auto.js";
import type { TriageQueue } from "./triage/queue.js";
import {
	type ReviewTriage,
	TriageHeadError,
	TriagePinnedError,
	TriagePostError,
	TriageRefusedError,
} from "./triage/review.js";
import { ignoredRequest } from "./update/idle.js";
import {
	NotesError,
	type ParsedNotes,
	prepareOwnNotes,
	runningBuildNotes,
} from "./update/notes.js";
import { channelOf } from "./update/semver.js";
import {
	ChannelSaveError,
	UpdateRefusedError,
	type Updater,
} from "./update/updater.js";
import { verdictProblem } from "./verdict.js";
import {
	BOOT_ID,
	BUILD,
	mismatchMessage,
	parseBuildInfo,
	sameBuild,
	VERSION_HEADER,
} from "./version.js";

export interface AppOptions {
	/** Directory with the built web UI. Omit to serve only the API. */
	webRoot?: string;
	/**
	 * Required on every request when set (see access.ts). Without a key the
	 * server must be bound to loopback (`loopback`).
	 */
	accessKey: string | null;
	/**
	 * Bound to loopback, so only loopback Host headers (and `publicUrl`'s)
	 * are accepted. Default: when there is no key.
	 */
	loopback?: boolean;
	/** The origin a proxy in front serves it at (config `serve.publicUrl`). */
	publicUrl?: string;
	/**
	 * The server's own address (`http://<host>:<port>`, no key), for the
	 * review URLs it hands out. Default: the request's Host.
	 */
	baseUrl?: () => string;
	/** Startup steps of reviews being opened (crb serve logs them). */
	progress?: (message: string) => void;
	/** Home (`/api/home/*`); omit for a server without it (tests). */
	home?: HomeService;
	/** Its rows' triage slots, the queue Analyze adds to, and the setting that adds to it by itself. */
	triage?: HomeTriage;
	/** The MCP watcher's keep-alive period (tests; default JOIN.keepAliveMs). */
	mcpKeepAliveMs?: number;
	/**
	 * The test hooks' token ($CRB_TEST_HOOKS, testHooks.ts): with one, the
	 * `/api/_test/*` routes exist; without, they don't (404).
	 */
	testHooks?: string | null;
	/** Request spans go here; this process's tracer by default (tests). */
	tracer?: Tracer;
	/** crb's self-update (`/api/update`); omit: no update is ever offered. */
	updater?: Updater;
	/** The running build's own release notes (default: its package's file). */
	ownNotes?: () => Promise<ParsedNotes | null>;
	/** The Chrome extension's bundled notes (default: dist/extension-notes.json). */
	extensionNotesPath?: string;
	/**
	 * Where a server-side failure's line goes (failureLine): stderr by
	 * default, so the service's journal has it (tests).
	 */
	logFailure?: (line: string) => void;
}

/** What a server without an updater answers: nothing to offer. */
const noUpdate = (): UpdateInfo => ({
	current: BUILD.version,
	available: null,
	releaseUrl: null,
	oneClick: false,
	command: null,
	state: "idle",
	failed: null,
	commit: BUILD.commit,
	boot: BOOT_ID,
	// No updater: nothing is followed; the version's own, for the page.
	channel: channelOf(BUILD.version),
	channelOlder: null,
	autoInstall: false,
	autoWaiting: null,
	installed: null,
	install: null,
	byHand: false,
	byHandReason: null,
	byHandManager: null,
	lastChecked: null,
	checkError: null,
	checksOff: "unavailable",
	withdrawn: null,
});

/** A malformed request (HTTP 400). */
class BadRequestError extends Error {}

/** A review with no agent: --viewer, --as-of (HTTP 404, code "no-agent"). */
class NoAgentError extends Error {}

/** A review with no glossary: --viewer, --as-of (HTTP 404, code "no-glossary"). */
class NoGlossaryError extends Error {}

/** A review with no chapters: as of a cutoff, as someone else, an earlier review (HTTP 404, code "no-chapters"). */
class NoChaptersError extends Error {}

/** A write to a review with no triage: --viewer, --as-of, an earlier review (HTTP 409, code "no-triage"). */
class NoTriageError extends Error {}

/** What a review with no triage reads: it opens on Details. */
const NO_TRIAGE = emptyTriage("details");

/** The review a `/api/r/:id/...` request is for (set by its preHandler). */
const sessions = new WeakMap<FastifyRequest, Session>();
const sessionOf = (request: FastifyRequest): Session => {
	const session = sessions.get(request);
	if (!session) throw new Error("No review for this request");
	return session;
};

/** The review's triage, to write to (NoTriageError where it has none). */
const triageOf = (request: FastifyRequest): ReviewTriage => {
	const { triage } = sessionOf(request);
	if (!triage) {
		throw new NoTriageError(
			"No triage here: this review is as of a past moment, as someone else or an earlier one",
		);
	}
	return triage;
};

/** A multipart body's framing and text fields, on top of its one file. */
const MULTIPART_SLACK = 64 * 1024;

/** An error answered with `status` (Fastify's own 4xx path). */
const httpError = (status: number, message: string): Error =>
	Object.assign(new Error(message), { statusCode: status });

/**
 * A review read served while its review reopens (CAR-546): the
 * ReopenReads, and the open for what needs it after all.
 */
const reopenings = new WeakMap<
	FastifyRequest,
	{ reads: ReopenReads; session: Promise<Session> }
>();

/**
 * A review route that answers a reopening review's request from its
 * ReopenReads (registry.reopening) instead of waiting for the open.
 */
const REOPEN_READ = { config: { reopen: true } };

/** Head checks of a review closed as idle (registry.hasClosedHead): no open. */
const closedHeads = new WeakSet<FastifyRequest>();

/** The head check's route option: a closed review answers without its open. */
const CLOSED_HEAD_READ = { config: { closedHead: true } };

const VIEWER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/**
 * An SVG's (blob route): no script, no fetch, no navigation, whatever the
 * file holds; it replaces the app-wide policy, never adds to it.
 */
const SVG_CSP =
	"default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'";
/** A Mermaid file's text: plain text, never sniffed (nosniff) into HTML. */
const MERMAID_TYPE = "text/plain; charset=utf-8";
/** A blob is named by its oid: its bytes never change. */
const IMMUTABLE = "private, max-age=31536000, immutable";

/** Whether an If-None-Match header names the strong ETag `etag`. */
function etagMatches(header: string | string[] | undefined, etag: string) {
	const value = Array.isArray(header) ? header.join(",") : (header ?? "");
	return value
		.split(",")
		.map((tag) => tag.trim().replace(/^W\//, ""))
		.some((tag) => tag === "*" || tag === etag);
}

/**
 * No framing (clickjacking), no Referer leaking the access key, and no
 * content sniffing (a blob is only ever the type the server says).
 */
const SECURITY_HEADERS = {
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"content-security-policy": "frame-ancestors 'none'",
	"referrer-policy": "no-referrer",
};

const MAX_CHANGES = 1000;
const MAX_REASON = 500;
const STAGES: readonly string[] = [
	"summary",
	"first",
	"firstCode",
	"full",
] satisfies ThreadsStage[];
const STATES: readonly string[] = [
	"unreviewed",
	"reviewed",
	"crossed-off",
] satisfies ClusterState[];
const POSITIVE = /^[1-9]\d{0,8}$/;
const INDEX = /^(0|[1-9]\d{0,8})$/;
/** A full object id (the only form a route passes on to git). */
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** loadFileHunks/loadContext's error for an index the snapshot doesn't have. */
const NO_FILE = /^No file \d+ in this snapshot$/;
/** Session.reviewAt/rereview's error for a patch set the reviewer hasn't. */
const NO_PATCHSET = /^No patch set \d+$/;

/**
 * A span per request when tracing ($CRB_TRACE_DIR), current for its handler
 * so the git and gh it runs nest under it. A request with a W3C
 * `traceparent` header of another trace than the server's (crb's client
 * sends its $TRACEPARENT: a later test on a server another test started)
 * is a child of that span; any other, of the server's own span, as a
 * request in the trace the server already belongs to. A callback hook,
 * first: what follows runs in the context it enters.
 */
function traceRequests(app: FastifyInstance, traced: Tracer): void {
	if (!traced.enabled) return;
	const spans = new WeakMap<object, Span>();
	// The server's own span, the parent of its first request's (CAR-420).
	const serverSpan = traced.current();
	let firstServed = false;
	const started = new WeakMap<object, number>();
	app.addHook("onRequest", (request, _reply, done) => {
		// The page's own spans arriving (browserTrace.ts): a span each
		// would only trace the tracing.
		if (request.routeOptions.url === "/api/trace") return done();
		const header = request.headers.traceparent;
		const incoming = parseTraceparent(
			typeof header === "string" ? header : undefined,
		);
		const parent =
			incoming && incoming.traceId !== traced.current()?.traceId
				? incoming
				: null;
		const span = traced.start(
			`${request.method} ${request.routeOptions.url ?? "(no route)"}`,
			undefined,
			parent ? { kind: "server", parent } : { kind: "server" },
		);
		spans.set(request, span);
		if (!firstServed) {
			started.set(request, performance.timeOrigin + performance.now());
		}
		traced.enter(span);
		done();
	});
	app.addHook("onResponse", (request, reply, done) => {
		const span = spans.get(request);
		span?.end({ status: reply.statusCode });
		// From the process's start to its first answer (CAR-420), once per
		// server. Whoever asks first (crb <pr>'s handshake, a page polling
		// through a restart); `waited_ms` is the idle time between listening
		// and that request, not startup.
		if (span && !firstServed) {
			firstServed = true;
			const listened = listenedAt();
			const at = started.get(request);
			traced
				.start(
					"crb serve: first request",
					{
						request: `${request.method} ${request.routeOptions.url ?? "(no route)"}`,
						status: reply.statusCode,
						...(listened !== null && at !== undefined
							? { waited_ms: Math.max(0, Math.round(at - listened)) }
							: {}),
					},
					{ parent: serverSpan, startMs: performance.timeOrigin },
				)
				.end();
		}
		done();
	});
	app.addHook("onRequestAbort", (request, done) => {
		spans.get(request)?.end({ status: "aborted" });
		done();
	});
}

/**
 * What each tagged request waits on (CAR-296, activity.ts): a request
 * whose REQUEST_ID_HEADER is a well-formed id is tracked from its start to
 * its response or abort, its Activity current for its handler. A callback
 * hook, as traceRequests: what follows runs in the context it enters.
 */
function trackActivity(app: FastifyInstance): void {
	const ends = new WeakMap<object, () => void>();
	app.addHook("onRequest", (request, _reply, done) => {
		const raw = request.headers[REQUEST_ID_HEADER];
		const id = typeof raw === "string" ? raw : undefined;
		if (id && REQUEST_ID.test(id) && request.url.startsWith("/api/")) {
			const tracked = trackRequest(id);
			ends.set(request, tracked.done);
			enterActivity(tracked.activity);
		}
		done();
	});
	const end = (request: object) => {
		ends.get(request)?.();
		ends.delete(request);
	};
	app.addHook("onResponse", (request, _reply, done) => {
		end(request);
		done();
	});
	app.addHook("onRequestAbort", (request, done) => {
		end(request);
		done();
	});
}

/**
 * Feeds the updater's IdleWatch (CAR-423): every API request from its
 * start to its response or abort, but the pages' update polls and the
 * like (ignoredRequest), which never keep an auto-install waiting; and
 * every agent's MCP call (POST /mcp: a define, split or reply), so an
 * update's drain waits for it too (CAR-601).
 */
function watchIdle(
	app: FastifyInstance,
	idle: { request: () => () => void },
): void {
	const ends = new WeakMap<object, () => void>();
	app.addHook("onRequest", (request, reply, done) => {
		const url = request.url;
		if (url.startsWith("/api/") && !ignoredRequest(url)) {
			ends.set(request, idle.request());
		} else if (
			request.method === "POST" &&
			(url === "/mcp" || url.startsWith("/mcp?"))
		) {
			// Its route hijacks the reply (no onResponse): it ends with the
			// raw response, however that ends.
			const end = idle.request();
			reply.raw.once("finish", end);
			reply.raw.once("close", end);
		}
		done();
	});
	const end = (request: object) => {
		ends.get(request)?.();
		ends.delete(request);
	};
	app.addHook("onResponse", (request, _reply, done) => {
		end(request);
		done();
	});
	app.addHook("onRequestAbort", (request, done) => {
		end(request);
		done();
	});
}

/** Home's triage slots, forgotten with Home as the queue behind them is (the test hook's reset). */
export function triageSlots(
	registry: SessionRegistry,
	home: HomeService,
	queue: TriageQueue,
): TriageSlotReader {
	const slots = new TriageSlotReader({
		prs: () => home.slotPrs(),
		started: {
			refs: async (slug, name) =>
				(await home.startedSource().refs?.(slug, name)) ?? null,
		},
		queue,
		live: (id) => registry.peek(id)?.agent?.answerer() ?? null,
	});
	home.onReset(() => {
		queue.reset();
		slots.reset();
	});
	return slots;
}

/** What Home's rows, their Analyze and the automatic analysis share. */
interface HomeTriage {
	slots: TriageSlotReader;
	queue: TriageQueue;
	auto: AutoAnalysis;
}

export async function buildApp(
	registry: SessionRegistry,
	options: AppOptions,
): Promise<FastifyInstance> {
	const app = Fastify({
		// No logger: request URLs can carry the access key.
		logger: false,
		bodyLimit: 4 * 1024 * 1024,
		// close() must not wait for the browser to drop its keep-alive and
		// preconnected sockets. Every write is already an atomic git commit,
		// so there's nothing to drain.
		forceCloseConnections: true,
		// Its ajv and serializer compiler load only for a route with a
		// schema, not before crb listens (lazyCompilers.ts, CAR-433).
		schemaController: { compilersFactory: lazyCompilers() },
	});
	// The artifact upload's body, whole (its route's bodyLimit stops it as
	// it streams in); parsed by parseMultipart, which trusts nothing in it.
	app.addContentTypeParser(
		"multipart/form-data",
		{
			parseAs: "buffer",
			bodyLimit: ARTIFACT_LIMITS.fileBytes + MULTIPART_SLACK,
		},
		(_request, body, done) => done(null, body),
	);
	const traced = options.tracer ?? tracer();
	traceRequests(app, traced);
	trackActivity(app);
	if (options.updater) watchIdle(app, options.updater.idle);
	// The test hooks' only: a shared test server refuses requests between tests.
	const door = options.testHooks ? new TestDoor() : null;
	door?.guard(app);
	// Lowered only by a test (/api/_test/limits).
	const limits = defaultLimits();
	/**
	 * An image blob's answer, the blob and tree routes' alike: the size
	 * cap (413), its type from `blob.path`'s extension (with `sniff`, an
	 * unknown one's raster signature; else 415), a strong ETag (its oid)
	 * and an immutable cache on a 200 or 304 only, an SVG's sandbox CSP.
	 * HEAD reads no bytes.
	 */
	/**
	 * The artifacts tab's files on the Files routes (CAR-438) have no
	 * interdiff: its since view is a snapshot of its own (its revision).
	 */
	const noArtifactSince = (
		request: FastifyRequest,
		revision: string,
		from: unknown,
	) => {
		if (from !== undefined && sessionOf(request).isArtifactRevision(revision)) {
			throw new BadRequestError("The artifacts' files take no from");
		}
	};
	const sendImage = async (
		request: FastifyRequest,
		reply: import("fastify").FastifyReply,
		session: Session,
		blob: { oid: string; path: string; size: number },
		sniff: boolean,
		/** A Mermaid path is served as its text (the blob route, CAR-436). */
		diagrams = false,
	) => {
		const diagram = diagrams && isMermaidPath(blob.path);
		if (blob.size > (diagram ? MERMAID_MAX_BYTES : limits.imageMaxBytes)) {
			return reply.status(413).send({ error: "Too large to show" });
		}
		let type = diagram ? MERMAID_TYPE : imageTypeOf(blob.path);
		// Opened only when its first bytes are needed (the sniff here, the
		// send below): the bytes stream from git, never held whole
		// (CAR-189). A read that fails before its first byte rejects here,
		// so it answers with a status; one that fails after destroys the
		// response (Session.blobStream).
		let opened: Awaited<ReturnType<typeof session.blobStream>> | null = null;
		// Only on an explicit pick of Image, and raster types only.
		if (type === null && sniff) {
			opened = await session.blobStream(blob.oid, blob.size, 16);
			type = sniffRaster(opened.head.subarray(0, 16));
		}
		if (type === null) {
			opened?.stream.destroy();
			return reply.status(415).send({ error: "Not an image" });
		}
		const etag = `"${blob.oid}"`;
		// Only a 200 or 304 carries them: an error must never be cached.
		const found = {
			etag,
			"cache-control": IMMUTABLE,
			"content-type": type,
			...(type === "image/svg+xml"
				? { "content-security-policy": SVG_CSP }
				: {}),
		};
		if (etagMatches(request.headers["if-none-match"], etag)) {
			opened?.stream.destroy();
			return reply.status(304).headers(found).send();
		}
		// HEAD (the web's stale probe on an <img> error) reads no bytes.
		if (request.method === "HEAD") {
			opened?.stream.destroy();
			return reply.headers({ ...found, "content-length": blob.size }).send();
		}
		opened ??= await session.blobStream(blob.oid, blob.size);
		// Headers commit with the first byte in hand; the length is the
		// stat's, so a cut-off body is visible to the client.
		return reply
			.headers({ ...found, "content-length": blob.size })
			.send(opened.stream);
	};
	// First hook, so even the access checks' 401/403 replies carry them.
	app.addHook("onRequest", async (_request, reply) => {
		reply.headers(SECURITY_HEADERS);
	});
	// The page build this server serves, on every authorized API answer
	// (CAR-544): a page of another build reloads rather than misread them.
	// The index.html it serves now (read per request, as the page is): a
	// dist rebuilt under a running server names its new page, so a page
	// loaded from it is never refused, and an older one reloads into it.
	if (options.webRoot) {
		const entry = servedPageEntry(options.webRoot);
		app.addHook("onSend", async (request, reply, payload) => {
			const status = reply.statusCode;
			if (
				/^\/api(\/|\?|$)/.test(request.url) &&
				status !== 401 &&
				status !== 403
			) {
				const served = await entry();
				if (served !== null) reply.header(PAGE_BUILD_HEADER, served);
			}
			return payload;
		});
	}
	registerHostCheck(app, {
		loopback: options.loopback ?? options.accessKey === null,
		publicUrl: options.publicUrl,
	});
	await registerAccessKey(app, options.accessKey, options.publicUrl);
	// The page's own spans, only while the server traces (CAR-288).
	if (browserTraceOn(traced)) registerBrowserTrace(app, traced);
	// A crb of another build must not drive this server (the browser sends
	// no header and isn't checked: its page comes from this server).
	app.addHook("onRequest", async (request, reply) => {
		const raw = request.headers[VERSION_HEADER];
		if (raw === undefined) return;
		const client = parseBuildInfo(Array.isArray(raw) ? raw[0] : raw);
		if (client && sameBuild(BUILD, client)) return;
		return reply.status(409).send({
			error: client
				? mismatchMessage(BUILD, client)
				: `Unreadable ${VERSION_HEADER} header`,
			code: "version-mismatch",
			server: BUILD,
		});
	});

	const failures = new FailureLog(
		options.logFailure ?? ((line: string) => console.error(line)),
	);
	app.setErrorHandler((error, _request, reply) => {
		const send = (status: number, message: string, log = true) => {
			// A failure on the server's side (git, gh, a placement job, a
			// closed session): one line, no secret, deduped (CAR-271). A
			// read gone (410) is ordinary: not logged.
			if (log && status >= 500) {
				failures.log({
					method: _request.method,
					route: _request.routeOptions?.url,
					reviewId: (_request.params as { id?: unknown } | undefined)?.id,
					status,
					error,
					accessKey: options.accessKey,
				});
			}
			return reply.status(status).send({ error: message });
		};
		if (error instanceof StaleSnapshotError) return send(409, "stale");
		if (error instanceof UnknownReadError) return send(410, "read gone");
		if (error instanceof SessionClosedError) return send(503, error.message);
		if (error instanceof UnknownReviewError) {
			return reply
				.status(404)
				.send({ error: error.message, code: "unknown-review" });
		}
		if (error instanceof CommitGoneError) {
			return reply
				.status(404)
				.send({ error: error.message, code: "commit-gone" });
		}
		if (error instanceof RefusedReviewError) {
			return reply.status(409).send({ error: error.message, code: "refused" });
		}
		if (error instanceof LayoutRefusedError) {
			return reply.status(400).send({
				error: error.message,
				reason: error.reason,
				...(error.ids ? { ids: error.ids } : {}),
			});
		}
		if (error instanceof RefusedChangeError) {
			return reply.status(400).send({ error: error.message, keys: error.keys });
		}
		if (error instanceof BadRequestError) return send(400, error.message);
		if (error instanceof UpdateRefusedError) return send(409, error.message);
		if (error instanceof AutoOffError) return send(409, error.message);
		if (error instanceof ChannelSaveError) return send(500, error.message);
		// A save from Global settings over a config.json that doesn't read
		// (the one-tap questions): as the channel switch refuses it.
		if (error instanceof ConfigUnreadableError) {
			return send(409, error.message);
		}
		if (error instanceof NotesError) return send(502, error.message);
		if (error instanceof InvalidPlacementError) {
			return send(400, error.message);
		}
		if (error instanceof UnknownMoveThreadError)
			return send(404, error.message);
		if (error instanceof DeadMoveError || error instanceof MoveCapError) {
			return send(409, error.message);
		}
		// One sentence; the engine's error (a path, git's text), its cause,
		// goes to the failure log only (failureLine). Never `{ split: null }`,
		// which reads as no split.
		if (error instanceof ChaptersCarryError) return send(500, error.message);
		// The reviewer's chapters writes (CAR-539), as the tools mean them:
		// another head or a newer patch set is 409, with the head it is now;
		// a refused entry 400, with the check's text.
		if (error instanceof ChaptersHeadError) {
			return reply
				.status(409)
				.send({ error: error.message, code: "head", now: error.now });
		}
		if (error instanceof ChaptersBehindError) {
			return reply.status(409).send({
				error: error.message,
				code: "behind",
				latest: error.latest,
			});
		}
		if (error instanceof ChaptersRefusedError) {
			return send(400, error.message);
		}
		if (error instanceof NoChaptersError) {
			return reply
				.status(404)
				.send({ error: error.message, code: "no-chapters" });
		}
		if (error instanceof NoAgentError) {
			return reply.status(404).send({ error: error.message, code: "no-agent" });
		}
		if (error instanceof NoGlossaryError) {
			return reply
				.status(404)
				.send({ error: error.message, code: "no-glossary" });
		}
		if (error instanceof NoTriageError) {
			return reply
				.status(409)
				.send({ error: error.message, code: "no-triage" });
		}
		if (error instanceof TriageHeadError) {
			return reply.status(409).send({
				error: error.message,
				code: "triage-head",
				head: error.head,
			});
		}
		if (error instanceof TriageRefusedError) return send(400, error.message);
		if (error instanceof TriagePostError) {
			return reply
				.status(error.code === "triage-in-doubt" ? 502 : 409)
				.send({ error: error.message, code: error.code });
		}
		if (error instanceof TriagePinnedError) {
			return reply
				.status(409)
				.send({ error: error.message, code: "triage-pinned" });
		}
		if (error instanceof NoArtifactsError) {
			return reply
				.status(404)
				.send({ error: error.message, code: "no-artifacts" });
		}
		if (
			error instanceof ArtifactLimitError ||
			error instanceof MultipartError
		) {
			return send(400, error.message);
		}
		if (error instanceof UnknownArtifactVersionError) {
			return send(404, error.message);
		}
		if (error instanceof GlossaryLimitError) {
			return reply
				.status(400)
				.send({ error: error.message, code: "glossary-limit" });
		}
		if (error instanceof GlossaryRestoreContentError) {
			return reply
				.status(400)
				.send({ error: error.message, code: "restore-changed" });
		}
		if (error instanceof GlossaryRestoreError) {
			return reply
				.status(400)
				.send({ error: error.message, code: "not-deleted" });
		}
		if (error instanceof GlossaryClientIdError) {
			return reply
				.status(400)
				.send({ error: error.message, code: "client-id-reused" });
		}
		if (error instanceof BooksUnavailableError) {
			// A short message and a code: git's (with local paths) stays in the server.
			return reply
				.status(503)
				.send({ error: error.message, code: "books-unavailable" });
		}
		if (error instanceof UnknownBookError) {
			return reply.status(400).send({ error: error.message, code: "no-book" });
		}
		if (error instanceof UnknownGlossaryEntryError) {
			return reply
				.status(404)
				.send({ error: error.message, code: "unknown-entry" });
		}
		if (error instanceof JoinElsewhereError) {
			return reply.status(409).send({
				error: error.message,
				code: "elsewhere",
				port: error.holder.port,
			});
		}
		if (error instanceof StaleJoinRequestError) {
			return reply
				.status(409)
				.send({ error: error.message, code: "stale-join" });
		}
		if (error instanceof UnknownAgentThreadError) {
			return send(404, error.message);
		}
		if (
			error instanceof AgentRequestError ||
			error instanceof UnknownAgentMessageError
		) {
			return send(400, error.message);
		}
		if (error instanceof AgentConflictError) {
			return reply.status(409).send({
				error: error.message,
				...(error.thread !== undefined ? { thread: error.thread } : {}),
			});
		}
		if (
			error instanceof RangeError &&
			(NO_FILE.test(error.message) || NO_PATCHSET.test(error.message))
		) {
			return send(404, error.message);
		}
		if (error instanceof WriteRefusedError) {
			const body: WriteError = {
				error: error.message,
				code: error.code,
				...(error.url ? { url: error.url } : {}),
				...(error.current ? { current: error.current } : {}),
			};
			return reply.status(WRITE_STATUS[error.code]).send(body);
		}
		if (error instanceof GhError) return send(502, error.message);
		if (error instanceof GitError) return send(500, error.message);
		// Fastify's own client errors: bad JSON, body too large, ...
		const status = (error as { statusCode?: number }).statusCode;
		if (
			status &&
			status >= 400 &&
			status < 500 &&
			isThreadWrite(
				_request.method,
				_request.url.replace(REVIEW_PREFIX, "/api"),
			)
		) {
			const body: WriteError = {
				error: (error as Error).message,
				code: "invalid",
			};
			return reply.status(400).send(body);
		}
		if (status && status >= 400 && status < 500) {
			return send(status, (error as Error).message);
		}
		// Unmapped: the whole error, once (no failure line besides).
		console.error(error);
		return send(500, "Internal server error", false);
	});

	// A page that just got the update's state (its tab id, TAB_HEADER): an
	// update's restart waits only for the open pages yet to (CAR-601).
	const pagePolled = (request: FastifyRequest) => {
		const tab = request.headers[TAB_HEADER];
		if (typeof tab === "string" && TAB_ID.test(tab)) {
			options.updater?.idle.pagePolled(tab);
		}
	};
	// boot: which crb process answers (an updating page's wait, CAR-177).
	app.get("/api/version", async () => ({ ...BUILD, boot: BOOT_ID }));
	// A newer crb on npm, and an update's progress (src/server/update).
	app.get("/api/update", async (request, reply) => {
		reply.header("cache-control", "no-store");
		const info = options.updater?.info() ?? noUpdate();
		pagePolled(request);
		return info;
	});
	app.post("/api/update", async (request, reply) => {
		const body = request.body as Partial<UpdateRequest> | undefined;
		if (typeof body?.version !== "string") {
			throw new BadRequestError("Expected { version }");
		}
		if (!options.updater) throw new UpdateRefusedError("No updates here");
		const info = await options.updater.update(body.version);
		pagePolled(request);
		return reply.status(202).send(info);
	});
	// Global settings' channel switch (CAR-376): saved to config.json,
	// followed at once; its answer the fresh info, after the new channel's
	// check.
	app.post("/api/update/channel", async (request, reply) => {
		reply.header("cache-control", "no-store");
		const body = request.body as Partial<ChannelRequest> | undefined;
		if (body?.channel !== "rc" && body?.channel !== "latest") {
			throw new BadRequestError('Expected { channel: "rc" | "latest" }');
		}
		if (!options.updater) throw new UpdateRefusedError("Update checks are off");
		return options.updater.switchChannel(body.channel);
	});
	// Global settings' Auto-install (CAR-423): saved to config.json,
	// followed at once; its answer the fresh info.
	app.post("/api/update/auto", async (request, reply) => {
		reply.header("cache-control", "no-store");
		const body = request.body as Partial<AutoInstallRequest> | undefined;
		if (typeof body?.on !== "boolean") {
			throw new BadRequestError("Expected { on: true | false }");
		}
		if (!options.updater) throw new UpdateRefusedError("Update checks are off");
		return options.updater.setAutoInstall(body.on);
	});
	// A tab's "something typed and unsent here" (CAR-423): an auto-install
	// waits while any tab says so.
	app.post("/api/update/busy", async (request, reply) => {
		const body = request.body as Partial<BusyReport> | undefined;
		if (
			typeof body?.tab !== "string" ||
			!TAB_ID.test(body.tab) ||
			typeof body.busy !== "boolean"
		) {
			throw new BadRequestError("Expected { tab, busy }");
		}
		options.updater?.idle.report(body.tab, body.busy);
		return reply.status(204).send();
	});
	// What's new up to this crb, after an auto-install installed it.
	app.get("/api/update/installed-notes", async (_request, reply) => {
		reply.header("cache-control", "no-store");
		if (!options.updater)
			throw new UpdateRefusedError("Nothing auto-installed");
		return options.updater.installedNotes();
	});
	// What's new up to the version on offer (the toast's and Global
	// settings' modal): loaded when the update was found, kept per version.
	app.get("/api/update/notes", async (_request, reply) => {
		reply.header("cache-control", "no-store");
		if (!options.updater) throw new UpdateRefusedError("No update on offer");
		return options.updater.notes();
	});
	// Retry: loads them again after a failure.
	app.post("/api/update/notes", async (_request, reply) => {
		reply.header("cache-control", "no-store");
		if (!options.updater) throw new UpdateRefusedError("No update on offer");
		return options.updater.notes(true);
	});
	// The running version's own notes, from its package (Global settings).
	app.get("/api/release-notes", async () => {
		const own = await (options.ownNotes ?? runningBuildNotes)().catch(
			() => null,
		);
		return prepareOwnNotes(
			options.updater?.info().current ?? BUILD.version,
			own,
		);
	});
	// The Chrome extension's Connect, status and notes (CAR-370).
	registerExtensionRoutes(app, {
		accessKey: options.accessKey,
		notesPath: options.extensionNotesPath ?? bundledExtensionNotes(),
		home: options.home,
	});
	// Global settings' "Check for updates": a check now (sharing one under
	// way), its answer the fresh info. The hourly timer keeps its times.
	// `soft` (hovering or opening the offer, CAR-422): none when one
	// finished moments ago, for every tab.
	app.post("/api/update/check", async (request, reply) => {
		reply.header("cache-control", "no-store");
		const body = request.body as Partial<CheckRequest> | undefined | null;
		const info = options.updater?.info();
		if (!options.updater || !info || info.checksOff) {
			throw new UpdateRefusedError("Update checks are off");
		}
		await (body?.soft === true
			? options.updater.checkSoon()
			: options.updater.checkNow());
		return options.updater.info();
	});
	// The page strips ?key= from its address, so a home-screen install would
	// save a keyless URL and a shortcut with its own cookie jar would get 401.
	app.get("/manifest.webmanifest", async (_request, reply) => {
		const key = options.accessKey
			? `?${new URLSearchParams({ key: options.accessKey })}`
			: "";
		return reply
			.type("application/manifest+json")
			.header("cache-control", "no-store")
			.send({
				// The app's identity: start_url carries the key, so without an
				// id a new key would make a second app on the home screen.
				id: "/",
				name: "carbonless",
				short_name: "carbonless",
				start_url: `/${key}`,
				scope: "/",
				display: "standalone",
				// --color-surface (src/web/index.css), as the icons' background.
				background_color: "#12141f",
				theme_color: "#12141f",
				// Rendered by `pnpm icons`; served without the key (PUBLIC_ICONS).
				icons: [
					{ src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
					{
						src: "/icon-192.png",
						sizes: "192x192",
						type: "image/png",
						purpose: "any",
					},
					{
						src: "/icon-512.png",
						sizes: "512x512",
						type: "image/png",
						purpose: "any",
					},
					{
						src: "/icon-maskable-512.png",
						sizes: "512x512",
						type: "image/png",
						purpose: "maskable",
					},
				],
			});
	});
	// The setup modal's "Join from a session" line carries the key (the
	// page's own cookie is HttpOnly). Behind the key, as the manifest.
	// Same origin only: another port on this host (same-site) can't ask.
	app.get("/api/mcp/setup", async (request, reply) => {
		const site = request.headers["sec-fetch-site"];
		if (site !== undefined && site !== "same-origin" && site !== "none") {
			return reply.status(403).send({ error: "Same origin only" });
		}
		return reply
			.header("cache-control", "no-store")
			.header("cross-origin-resource-policy", "same-origin")
			.send({ key: options.accessKey });
	});
	// Whether crb is cloning owner/repo for the first time now: an open
	// waiting on it (the opening page, crb <pr>) polls this to say so.
	app.get<{ Params: { owner: string; repo: string } }>(
		"/api/clones/:owner/:repo",
		async (request, reply): Promise<CloneState> => {
			reply.header("cache-control", "no-store");
			const { owner, repo } = request.params;
			if (!validOwnerRepo(owner, repo)) {
				throw new BadRequestError(`Not a repository: ${owner}/${repo}`);
			}
			return { cloning: isCloning(owner, repo) };
		},
	);
	// What tagged requests wait on now (CAR-296): `req=<id>,…`, each id's
	// innermost step, null for one unknown or doing nothing. Never waits.
	app.get<{ Querystring: { req?: unknown } }>(
		"/api/activity",
		async (request, reply): Promise<ActivityAnswer> => {
			reply.header("cache-control", "no-store");
			const { req } = request.query;
			if (typeof req !== "string" || !req) {
				throw new BadRequestError("req is required");
			}
			const ids = req.split(",");
			if (ids.length > MAX_ACTIVITY_IDS) {
				throw new BadRequestError(
					`At most ${MAX_ACTIVITY_IDS} requests an ask`,
				);
			}
			if (!ids.every((id) => REQUEST_ID.test(id))) {
				throw new BadRequestError("Not a request id");
			}
			return { steps: activityOf(ids) };
		},
	);
	// Opens (or finds) the review of a PR: crb <pr>.
	app.post("/api/reviews", async (request) => {
		const req = parseOpenBody(request.body);
		const { id } = await openReview(registry, req, options.progress);
		const key = options.accessKey ? `?key=${options.accessKey}` : "";
		return { id, url: `${baseUrl(request)}/r/${id}${key}` };
	});
	const baseUrl = (request: FastifyRequest) =>
		options.baseUrl?.() ?? `http://${request.headers.host ?? "localhost"}`;

	// A hidden tab's poll: whether a session asks to join this review, or
	// left it. A pure lookup (registry.peek), outside the review routes'
	// preHandler: it never opens a review, never counts as a use (the idle
	// sweep still closes a forgotten one), and never reads or wakes its
	// agent. A review with a pending request is never idle-closed (the
	// broker is active), so a closed one has none: {}.
	app.get<{ Params: { id: string } }>(
		"/api/r/:id/agent/join",
		async (request) => {
			const agent = registry.peek(request.params.id)?.agent;
			if (!agent) return {};
			// A hidden tab is an open page: its spawned agent stays (no use).
			agent.pageSeen();
			const { joinRequest, left } = agent.join.view();
			return {
				...(joinRequest ? { joinRequest } : {}),
				...(left ? { left } : {}),
			};
		},
	);

	// A review's routes, by its id: /api/r/<id>/session, ...
	await app.register(
		(async (review) => {
			review.addHook<{ Params: { id: string } }>(
				"preHandler",
				async (request) => {
					// A read that needs nothing of a reopening review's open
					// answers without waiting for it (CAR-546).
					const { reopen, closedHead } = request.routeOptions.config as {
						reopen?: boolean;
						closedHead?: boolean;
					};
					// A closed review's head check (CAR-593): no open, no use.
					if (closedHead && registry.hasClosedHead(request.params.id)) {
						closedHeads.add(request);
						return;
					}
					const opening = reopen
						? registry.reopening(request.params.id)
						: undefined;
					const reads = opening ? await opening.reads : null;
					if (opening && reads) {
						// No pageSeen: a review still opening has no agent yet
						// (its open starts it), so no page clock to restart.
						reopenings.set(request, { reads, session: opening.session });
						return;
					}
					sessions.set(request, await registry.get(request.params.id));
					// The page is open: a spawned agent's idle clock restarts.
					registry.pageSeen(request.params.id);
				},
			);
			review.get("/session", async (request) => sessionOf(request).info());
			// The last overview read; `maxAge` (ms) asks for one read at most that long ago.
			review.get<{ Querystring: { maxAge?: string } }>(
				"/overview",
				async (request) => {
					const { maxAge } = request.query;
					if (maxAge !== undefined && !INDEX.test(maxAge)) {
						throw new BadRequestError(
							"maxAge must be a number of milliseconds",
						);
					}
					const overview = await sessionOf(request).overview(
						maxAge === undefined ? undefined : Number(maxAge),
						true,
					);
					// The server's clock: the page judges the age by it, not its own.
					return { ...overview, servedAt: new Date().toISOString() };
				},
			);
			// A read's review threads, once `stage` is in (OverviewRead).
			review.get<{ Querystring: { read?: string; stage?: string } }>(
				"/threads",
				(request) => {
					const { read, stage } = request.query;
					if (!read) throw new BadRequestError("read is required");
					if (!STAGES.includes(stage ?? "")) {
						throw new BadRequestError(`Unknown stage: ${String(stage)}`);
					}
					return sessionOf(request).threads(read, stage as ThreadsStage);
				},
			);
			// The comments of a read's threads, by id (OverviewRead.comments).
			review.get<{ Querystring: { read?: string; ids?: string } }>(
				"/comments",
				(request) => {
					const { read, ids } = request.query;
					if (!read) throw new BadRequestError("read is required");
					const list = (ids ?? "").split(",").filter(Boolean);
					if (list.length > COMMENTS_BATCH) {
						throw new BadRequestError(
							`At most ${COMMENTS_BATCH} threads a request`,
						);
					}
					return sessionOf(request).comments(read, list);
				},
			);
			// A read's timeline (OverviewRead).
			review.get<{ Querystring: { read?: string } }>("/timeline", (request) => {
				const { read } = request.query;
				if (!read) throw new BadRequestError("read is required");
				return sessionOf(request).timeline(read);
			});
			// The current patch set's review; `patchset=<n>` an earlier one as
			// reviewed (read-only); `head=<oid>` the snapshot of that head,
			// viewed (its first lasting action starts the patch set).
			review.get<{ Querystring: { patchset?: unknown; head?: unknown } }>(
				"/review",
				async (request): Promise<ReviewView> => {
					const { patchset, head } = request.query;
					if (patchset !== undefined && head !== undefined) {
						throw new BadRequestError("patchset and head can't be combined");
					}
					const session = sessionOf(request);
					// Beside the view: whether the review has artifacts, so the
					// page keeps their place only then (CAR-600).
					const [view, hasArtifacts] = await Promise.all([
						patchset !== undefined
							? session.reviewAt(patchsetParam(patchset))
							: head !== undefined
								? session.viewHead(oidParam("head", head))
								: session.review(),
						session.hasArtifacts(),
					]);
					return { ...view, hasArtifacts };
				},
			);
			// Whether a commit viewed is one of the PR's (CAR-267): asked again
			// by a page whose view came before the answer did.
			review.get<{ Querystring: { head?: unknown } }>("/commit", (request) =>
				sessionOf(request).commitStanding(oidParam("head", request.query.head)),
			);
			// The reviewer's split of what a review read shows (CAR-537),
			// addressed as /review is: `{ split: null }` with none, and where
			// there are no chapters (as of a cutoff, as someone else, an
			// earlier review). An unknown patch set is /review's 404 with or
			// without a chapters ref; a head is resolved only when there is
			// one (a review without a split pays no git process), so with no
			// ref any well-formed head is `{ split: null }`. Texts go as
			// stored: the page renders them safe.
			review.get<{ Querystring: { patchset?: unknown; head?: unknown } }>(
				"/chapters",
				async (request) => {
					const { patchset, head } = request.query;
					if (patchset !== undefined && head !== undefined) {
						throw new BadRequestError("patchset and head can't be combined");
					}
					const target =
						patchset !== undefined
							? { patchset: patchsetParam(patchset) }
							: head !== undefined
								? { head: oidParam("head", head) }
								: undefined;
					const chapters = sessionOf(request).chapters;
					return { split: chapters ? await chapters.page(target) : null };
				},
			);
			// The reviewer's own chapters writes (CAR-539), through the
			// functions the agent's tools call, as `human`: a move of a
			// file's lines to a chapter or to Unplaced (`chapter: null`),
			// and the removal of the split. Only on the review's head (409
			// otherwise); a write on a head that is no patch set yet starts
			// it, as the tools' does. Never a mark: the body's schema takes
			// no other key. Answers the split as the GET does.
			review.post("/chapters/place", async (request) => {
				const body = await parsePlaceBody(request.body);
				const chapters = chaptersWritesOf(request);
				await chapters.place(body, { kind: "human" });
				return { split: await chapters.page() };
			});
			review.delete("/chapters", async (request) => {
				const { head } = await parseRemoveBody(request.body);
				// A set with no chapters, no overview and no flow removes
				// the split; one with none to remove is refused.
				await chaptersWritesOf(request).set(
					{ head, overview: "", flow: [], chapters: [], replace: true },
					{ kind: "human" },
				);
				return { split: null };
			});
			// The engine's answer for patch set `from` to patch set `to` (its
			// pinned snapshot) or to `head` (its snapshot against the base
			// tip): `{ pending: true }` until it is computed (Session.rereview).
			review.get<{
				Querystring: { from?: unknown; to?: unknown; head?: unknown };
			}>("/rereview", (request) => {
				const { from, to, head } = request.query;
				if ((to === undefined) === (head === undefined)) {
					throw new BadRequestError(
						"to (a patch set) or head (a commit id), one of them",
					);
				}
				return sessionOf(request).rereview(
					patchsetParam(from),
					to !== undefined
						? { patchset: patchsetParam(to) }
						: { head: oidParam("head", head) },
				);
			});
			// Every unresolved thread of read `read` placed into a patch set
			// (`ps`) or a head's snapshot (`head`): `{ pending: true }` until
			// git's part is done (Session.placements).
			review.get<{
				Querystring: { read?: unknown; ps?: unknown; head?: unknown };
			}>("/placements", (request) => {
				const { read, ps, head } = request.query;
				if ((ps === undefined) === (head === undefined)) {
					throw new BadRequestError(
						"ps (a patch set) or head (a commit id), one of them",
					);
				}
				if (typeof read !== "string" || !read) {
					throw new BadRequestError("read is required");
				}
				return sessionOf(request).placements(
					ps !== undefined
						? { patchset: patchsetParam(ps) }
						: { head: oidParam("head", head) },
					read,
				);
			});
			// Several files' hunks at once (the search's prefetch); with
			// `from=<n>`, the since view's (Session.interdiffHunksBatch).
			review.get<{
				Querystring: { revision?: unknown; indexes?: unknown; from?: unknown };
			}>("/files/hunks", (request) => {
				const revision = revisionParam(request.query.revision);
				const { indexes: raw, from } = request.query;
				if (typeof raw !== "string" || !raw) {
					throw new BadRequestError("indexes is required");
				}
				const indexes = [...new Set(raw.split(",").map(fileIndex))];
				if (indexes.length > HUNKS_BATCH) {
					throw new BadRequestError(`At most ${HUNKS_BATCH} files a request`);
				}
				noArtifactSince(request, revision, from);
				if (from !== undefined) {
					return sessionOf(request).interdiffHunksBatch(
						patchsetParam(from),
						revision,
						indexes,
					);
				}
				return sessionOf(request).fileHunksBatch(revision, indexes);
			});
			// A file's hunks; with `from=<n>`, the since view's: the interdiff
			// from patch set n to the snapshot (Session.interdiffHunks).
			review.get<{
				Params: { index: string };
				Querystring: { revision?: unknown; from?: unknown };
			}>("/files/:index/hunks", (request) => {
				const revision = revisionParam(request.query.revision);
				const index = fileIndex(request.params.index);
				const { from } = request.query;
				noArtifactSince(request, revision, from);
				if (from !== undefined) {
					return sessionOf(request).interdiffHunks(
						patchsetParam(from),
						revision,
						index,
					);
				}
				return sessionOf(request).fileHunks(revision, index);
			});
			// One side's bytes of a file, for the image view. Which blob, and
			// the path its type comes from, are the snapshot's (with
			// `from=<n>`, the since view's interdiff's: Session.blob), never
			// the request's. HEAD is its own (Fastify's would answer
			// content-length 0) and reads no bytes.
			review.route<{
				Params: { index: string };
				Querystring: {
					revision?: unknown;
					side?: unknown;
					from?: unknown;
					sniff?: unknown;
				};
			}>({
				method: ["GET", "HEAD"],
				url: "/files/:index/blob",
				handler: async (request, reply) => {
					const revision = revisionParam(request.query.revision);
					const index = fileIndex(request.params.index);
					const { side, from, sniff } = request.query;
					if (side !== "old" && side !== "new") {
						throw new BadRequestError("side must be old or new");
					}
					if (sniff !== undefined && sniff !== "1") {
						throw new BadRequestError("sniff must be 1");
					}
					noArtifactSince(request, revision, from);
					const session = sessionOf(request);
					const blob = await session.blob(
						revision,
						index,
						side,
						from === undefined ? undefined : patchsetParam(from),
					);
					if (!blob) {
						return reply.status(404).send({ error: `No ${side} side` });
					}
					// A Mermaid file's text too, for its Rendered view (CAR-436).
					return sendImage(request, reply, session, blob, sniff === "1", true);
				},
			});
			// A path's bytes in one of the review's own commits, for an image
			// a rendered Markdown file embeds that the PR didn't change
			// (CAR-268): the one route that reads a repo path from the
			// request. The path is checked (treePath: relative, no climbing,
			// no control characters) and must name an image type and a blob
			// in the commit's tree; the commit is never the request's: the
			// snapshot's head, or with `from=<n>` patch set n's head (the
			// since view's old side). No sniffing: the extension alone says
			// the type, SVGs sandboxed as the blob route's.
			review.route<{
				Querystring: { revision?: unknown; path?: unknown; from?: unknown };
			}>({
				method: ["GET", "HEAD"],
				url: "/tree/blob",
				handler: async (request, reply) => {
					const revision = revisionParam(request.query.revision);
					const path = treePath(request.query.path);
					if (path === null) {
						throw new BadRequestError("path must be a relative repo path");
					}
					if (imageTypeOf(path) === null) {
						return reply.status(415).send({ error: "Not an image" });
					}
					const { from } = request.query;
					noArtifactSince(request, revision, from);
					const session = sessionOf(request);
					const blob = await session.treeBlob(
						revision,
						path,
						from === undefined ? undefined : patchsetParam(from),
					);
					if (!blob) {
						return reply.status(404).send({ error: "No such image" });
					}
					return sendImage(request, reply, session, { ...blob, path }, false);
				},
			});
			// An image of a review artifact's Markdown that is on GitHub
			// (CAR-623: a user-attachments asset, which a browser can't load
			// itself). Only an asset's id is taken: its URL is built from it,
			// and nothing else is ever asked for. Image types only, an SVG
			// sandboxed as the blob route's; an asset never changes.
			review.get<{ Params: { asset: string } }>(
				"/github-asset/:asset",
				async (request, reply) => {
					const { asset } = request.params;
					if (!isAssetId(asset)) {
						throw new BadRequestError("Not an asset id");
					}
					const found = { etag: `"${asset}"`, "cache-control": IMMUTABLE };
					if (etagMatches(request.headers["if-none-match"], found.etag)) {
						return reply.status(304).headers(found).send();
					}
					const got = await sessionOf(request).githubAsset(
						asset,
						Math.min(limits.imageMaxBytes, IMAGE_AUTO_LOAD_BYTES),
					);
					if (got.kind === "gone") {
						return reply.status(404).send({ error: "No such image" });
					}
					if (got.kind === "too-large") {
						return reply.status(413).send({ error: "Too large to show" });
					}
					const type = assetImageType(got.bytes);
					if (type === null) {
						return reply.status(415).send({ error: "Not an image" });
					}
					return reply
						.headers({
							...found,
							"content-type": type,
							...(type === "image/svg+xml"
								? { "content-security-policy": SVG_CSP }
								: {}),
						})
						.send(got.bytes);
				},
			);
			review.get<{
				Params: { index: string };
				Querystring: {
					revision?: unknown;
					newFrom?: string;
					newTo?: string;
					from?: unknown;
				};
			}>("/files/:index/context", (request) => {
				const index = fileIndex(request.params.index);
				const revision = revisionParam(request.query.revision);
				const { newFrom, newTo } = request.query;
				if (
					!POSITIVE.test(newFrom ?? "") ||
					!POSITIVE.test(newTo ?? "") ||
					Number(newFrom) > Number(newTo)
				) {
					throw new BadRequestError(
						"newFrom and newTo must be line numbers with newFrom <= newTo",
					);
				}
				// With `from=<n>`, the since view's: the interdiff's context
				// (Session.interdiffContext), numbered as its hunks are.
				const { from } = request.query;
				noArtifactSince(request, revision, from);
				if (from !== undefined) {
					return sessionOf(request).interdiffContext(
						patchsetParam(from),
						revision,
						index,
						Number(newFrom),
						Number(newTo),
					);
				}
				return sessionOf(request).context(
					revision,
					index,
					Number(newFrom),
					Number(newTo),
				);
			});
			review.post("/review/states", (request) => {
				const { revision, changes } = parseStatesBody(request.body);
				return sessionOf(request).setStates(revision, changes);
			});
			// A file's cluster layout: split, merge, reset (CAR-240).
			review.post("/review/layout", (request) => {
				const { revision, path, edit } = parseLayoutBody(request.body);
				return sessionOf(request).editLayout(revision, path, edit, {
					by: "human",
				});
			});
			// Thread writes, posted to GitHub at once (threadWrites.ts, newThreads.ts).
			review.post("/threads", async (request) => {
				const problem = newThreadProblem(request.body);
				if (problem) throw new WriteRefusedError(problem, "invalid");
				const r = request.body as NewThreadRequest;
				const line =
					r.subject === "line"
						? {
								...(r.startSide ? { startSide: r.startSide } : {}),
								...(r.startLine ? { startLine: r.startLine } : {}),
								side: r.side,
								line: r.line,
								startCol: r.startCol ?? null,
								endCol: r.endCol ?? null,
							}
						: {};
				// Started from an agent conversation: GitHub has the thread, so
				// the conversation becomes its (a resend links nothing new),
				// once its id is known (a just-posted one's after the answer,
				// CAR-603). A link that fails leaves the conversation on its
				// span, still shown, and the answer says why; GitHub's thread
				// stands either way.
				const link = async (
					answer: NewThreadAnswer,
				): Promise<NewThreadAnswer> => {
					const github = answer.thread.id;
					if (r.agentThread === undefined || github === "") return answer;
					try {
						await agentOf(request).link(r.agentThread, github, {
							path: r.path,
							commit: r.commit,
							subject: r.subject,
							...(r.subject === "line"
								? {
										side: r.side,
										line: r.line,
										startSide: r.startSide ?? r.side,
										startLine: r.startLine ?? r.line,
									}
								: {}),
						});
						return { ...answer, agentThread: r.agentThread };
					} catch (error) {
						request.log.warn(
							{ err: error },
							"agent conversation not linked to its new thread",
						);
						return {
							...answer,
							agentLinkProblem: {
								thread: r.agentThread,
								reason: linkProblemOf(error),
							},
						};
					}
				};
				return sessionOf(request).startThread(
					{
						clientId: r.clientId,
						body: r.body,
						attemptedAt: r.attemptedAt,
						retry: r.retry,
						path: r.path,
						commit: r.commit,
						subject: r.subject,
						...line,
						...(r.earlier === true ? { earlier: true } : {}),
					},
					options.home,
					link,
				);
			});
			// The thread a post under a client id started, found, never posted
			// (CAR-502): a box that can't post, for a press cut short.
			review.get<{ Params: { clientId: string } }>(
				"/threads/started/:clientId",
				async (request) => ({
					answer: await sessionOf(request).findThread(request.params.clientId),
				}),
			);
			review.post<{ Params: { threadId: string } }>(
				"/threads/:threadId/replies",
				(request) => {
					const problem = replyProblem(request.body);
					if (problem) throw new WriteRefusedError(problem, "invalid");
					const { body, attemptedAt, retry, clientId, knownCommentIds } =
						request.body as ReplyRequest;
					return sessionOf(request).replyToThread(
						threadIdParam(request.params.threadId),
						{
							body,
							attemptedAt,
							retry,
							clientId,
							knownCommentIds,
						},
						options.home,
					);
				},
			);
			review.post<{ Params: { threadId: string } }>(
				"/threads/:threadId/resolved",
				(request) => {
					const resolved = (request.body as { resolved?: unknown } | null)
						?.resolved;
					if (typeof resolved !== "boolean") {
						throw new WriteRefusedError(
							"resolved must be true or false",
							"invalid",
						);
					}
					return sessionOf(request).setThreadResolved(
						threadIdParam(request.params.threadId),
						resolved,
					);
				},
			);
			review.patch<{ Params: { threadId: string; commentId: string } }>(
				"/threads/:threadId/comments/:commentId",
				(request) => {
					const problem = editProblem(request.body);
					if (problem) throw new WriteRefusedError(problem, "invalid");
					const { body, from, force } = request.body as EditRequest;
					return sessionOf(request).editThreadComment(
						threadIdParam(request.params.threadId),
						commentIdParam(request.params.commentId),
						{ body, from, force },
					);
				},
			);
			review.delete<{ Params: { threadId: string; commentId: string } }>(
				"/threads/:threadId/comments/:commentId",
				(request) =>
					sessionOf(request).deleteThreadComment(
						threadIdParam(request.params.threadId),
						commentIdParam(request.params.commentId),
					),
			);
			// What blocks the merge (read only when asked); `maxAge` as for the overview.
			review.get<{ Querystring: { maxAge?: string } }>(
				"/verdict",
				REOPEN_READ,
				async (request) => {
					const { maxAge } = request.query;
					if (maxAge !== undefined && !INDEX.test(maxAge)) {
						throw new BadRequestError(
							"maxAge must be a number of milliseconds",
						);
					}
					const opening = reopenings.get(request);
					if (opening) {
						// GitHub's facts now; what changed since your verdict
						// needs the open's patch sets.
						const facts = await opening.reads.verdict();
						return facts.yourVerdict
							? (await opening.session).withSince(facts)
							: { ...facts, since: null };
					}
					return sessionOf(request).verdict(
						maxAge === undefined ? undefined : Number(maxAge),
					);
				},
			);
			// The reviewer's verdict, sent to GitHub at once (verdict.ts).
			review.post("/verdict", (request) => {
				const problem = verdictProblem(request.body);
				if (problem) throw new WriteRefusedError(problem, "invalid");
				const r = request.body as VerdictRequest;
				return sessionOf(request).submitVerdict(
					{
						clientId: r.clientId,
						event: r.event,
						...(r.body === undefined ? {} : { body: r.body }),
						commit: r.commit,
						attemptedAt: r.attemptedAt,
						retry: r.retry,
						...(r.next === undefined ? {} : { next: r.next }),
						...(r.removed === undefined ? {} : { removed: r.removed }),
					},
					options.home,
				);
			});
			// The merge banner (CAR-454): what GitHub would let the viewer do
			// now, one write on their click, and their choices on this repo.
			// `fresh=1`: a new read (the first click's check), never a shared one.
			review.get<{ Querystring: { fresh?: string } }>(
				"/merge",
				REOPEN_READ,
				(request) => {
					const fresh = request.query.fresh === "1";
					const opening = reopenings.get(request);
					if (opening) return opening.reads.merge(fresh);
					return sessionOf(request).mergeFacts(fresh);
				},
			);
			review.post("/merge", (request) => {
				const problem = mergeRequestProblem(request.body);
				if (problem) throw new WriteRefusedError(problem, "invalid");
				return sessionOf(request).merge(request.body as MergeRequest);
			});
			review.post("/merge/prefs", async (request, reply) => {
				const problem = mergePrefsProblem(request.body);
				if (problem) throw new WriteRefusedError(problem, "invalid");
				const { method, edit } = request.body as MergePrefs;
				await sessionOf(request).setMergePrefs({
					...(method ? { method } : {}),
					...(edit === undefined ? {} : { edit }),
				});
				return reply.status(204).send();
			});
			// The reviewer moves a thread (a review or agent thread) to lines
			// of the target they view, and takes a move back (CAR-139):
			// their private ref only, never GitHub.
			review.post("/moves", (request) =>
				sessionOf(request).moveThread(parseMoveBody(request.body)),
			);
			review.delete<{
				Params: { move: string };
				Querystring: { ps?: unknown; head?: unknown };
			}>("/moves/:move", (request) => {
				const id = request.params.move;
				if (!isLowerUlid(id)) throw new BadRequestError("Not a move id");
				// The target viewed, as for a move: an earlier patch set is
				// read-only, its moves too.
				const { ps, head } = request.query;
				if ((ps === undefined) === (head === undefined)) {
					throw new BadRequestError(
						"ps (a patch set) or head (a commit id), one of them",
					);
				}
				return sessionOf(request).undoMove(
					id,
					ps !== undefined
						? { patchset: patchsetParam(ps) }
						: { head: oidParam("head", head) },
				);
			});
			// The reviewer's own agent (review buddy): status, private threads.
			// While the review reopens: at once when its agent is at rest
			// (CAR-593); else once the open is in, as the session answers.
			review.get<{ Params: { id: string } }>(
				"/agent",
				REOPEN_READ,
				async (request) => {
					const opening = reopenings.get(request);
					if (!opening) return agentOf(request).status();
					const resting = await opening.reads.agent();
					if (resting) return resting;
					const session = await opening.session;
					// As the preHandler would have: the page is open.
					registry.pageSeen(request.params.id);
					return agentOfSession(session).status();
				},
			);
			// The agent's own skills (CAR-251): the list the status names by
			// its revision, read once the reviewer types `/`.
			// With `rev` (the revision the page's status named), 409 when that
			// list is no longer current: the page never files another answer
			// under it.
			review.get<{ Querystring: { rev?: unknown } }>(
				"/agent/skills",
				async (request, reply) => {
					const skills: AgentSkills = agentOf(request).skills() ?? {
						state: "unreported",
					};
					const { rev } = request.query;
					if (
						typeof rev === "string" &&
						(skills.state !== "listed" || skills.rev !== rev)
					) {
						return reply
							.status(409)
							.send({ error: "That skills list is no longer current" });
					}
					return skills;
				},
			);
			// A thread just posted from a conversation joins it once found
			// (CAR-603): a reload's read waits for that.
			review.get("/agent/threads", async (request) => {
				const agent = agentOf(request);
				await sessionOf(request).threadsFound();
				return agent.threadsRead();
			});
			// The agent threads placed into a patch set (`ps`) or a head's
			// snapshot (`head`), by the review threads' tracer.
			review.get<{ Querystring: { ps?: unknown; head?: unknown } }>(
				"/agent/placements",
				(request) => {
					const { ps, head } = request.query;
					if ((ps === undefined) === (head === undefined)) {
						throw new BadRequestError(
							"ps (a patch set) or head (a commit id), one of them",
						);
					}
					return sessionOf(request).agentPlacements(
						agentOf(request),
						ps !== undefined
							? { patchset: patchsetParam(ps) }
							: { head: oidParam("head", head) },
					);
				},
			);
			review.post("/agent/threads", (request) =>
				agentOf(request).open(parseAgentOpen(request.body)),
			);
			review.post<{ Params: { tid: string } }>(
				"/agent/threads/:tid/messages",
				(request) =>
					agentOf(request).message(
						agentThreadParam(request.params.tid),
						parseAgentMessage(request.body),
					),
			);
			review.post<{ Params: { tid: string } }>(
				"/agent/threads/:tid/resolved",
				(request) => {
					const resolved = (request.body as { resolved?: unknown } | null)
						?.resolved;
					if (typeof resolved !== "boolean") {
						throw new BadRequestError("resolved must be true or false");
					}
					return agentOf(request).setResolved(
						agentThreadParam(request.params.tid),
						resolved,
					);
				},
			);
			review.post<{ Params: { tid: string } }>(
				"/agent/threads/:tid/seen",
				(request) => {
					const upTo = (request.body as { upTo?: unknown } | null)?.upTo;
					if (typeof upTo !== "string" || !isLowerUlid(upTo)) {
						throw new BadRequestError("upTo must be a message id");
					}
					return agentOf(request).seen(
						agentThreadParam(request.params.tid),
						upTo,
					);
				},
			);
			// The reviewer posted an agent message's ```comment block (CAR-83):
			// recorded after GitHub took it, so it shows posted and never posts twice.
			review.post<{ Params: { tid: string } }>(
				"/agent/threads/:tid/posted",
				(request) =>
					agentOf(request).posted(
						agentThreadParam(request.params.tid),
						parseAgentPosted(request.body),
					),
			);
			review.post("/agent/cancel", async (request) => {
				await agentOf(request).cancel();
				return { ok: true };
			});
			// A session joining through MCP: the reviewer's Approve or Deny.
			review.post<{ Params: { request: string } }>(
				"/agent/join/:request",
				async (request) => {
					const approve = (request.body as { approve?: unknown } | null)
						?.approve;
					if (typeof approve !== "boolean") {
						throw new BadRequestError("approve must be true or false");
					}
					await agentOf(request).join.answer(
						joinRequestParam(request.params.request),
						approve,
					);
					// Invite's one-time setup works: the modal folds it.
					if (approve) await markSetupDone("invite");
					return { ok: true };
				},
			);
			// The setup modal's Spawn (CAR-599): its config started once, as
			// the real agent, and saved only once it is up; a start that fails
			// answers as a failed Check (its error and stderr), nothing saved.
			review.post("/agent/spawn", async (request) => {
				const sent = parseAgentConfig(request.body, false);
				if (!sent) throw new BadRequestError("Expected an agent");
				let agent: AgentConfig;
				try {
					agent = restoreAgentEnv(sent, (await agentConfig()).agent);
				} catch (error) {
					throw new BadRequestError((error as Error).message);
				}
				return agentOf(request).spawnWith(
					agent,
					async () => {
						const c = await updateConfig((config) => ({ ...config, agent }));
						noteAgentConfigSaved();
						// Spawn's one-time setup is behind it: the modal folds it
						// (a fold only: its write failing fails nothing).
						await markSetupDone("spawn").catch(() => {});
						if (!c.agent) throw new Error("The agent wasn't saved");
						return c.agent;
					},
					() => checkAgent(agent, agentsDir()),
				);
			});
			// The reviewer's Spawn (Start): this review's ACP buddy on.
			review.post("/agent/start", async (request) => {
				await agentOf(request).startAcp();
				// Spawn's one-time setup is behind it: the modal folds it.
				await markSetupDone("spawn");
				return { ok: true };
			});
			// The reviewer's Detach: a joined session disconnected, or the
			// ACP buddy off until the next Spawn.
			review.post("/agent/detach", async (request) => {
				await agentOf(request).detach();
				return { ok: true };
			});
			// The review artifacts tab (CAR-438): the viewer's own marks and
			// uploads. An error is an error (never `files: []`); as of a cutoff or
			// as someone else the tab reads (`writable: false`) and refuses writes.
			// `since=<n>`: the since view from the viewer's patch set n, its own
			// files, marks and progress (404 for no earlier patch set n).
			review.get<{ Querystring: { since?: unknown } }>(
				"/artifacts",
				(request) =>
					sessionOf(request).artifacts(sinceParam(request.query.since)),
			);
			review.post<{ Querystring: { since?: unknown } }>(
				"/artifacts/states",
				(request) => {
					const since = sinceParam(request.query.since);
					const { revision, changes } = parseStatesBody(request.body);
					return sessionOf(request).setArtifactStates(revision, changes, since);
				},
			);
			// An artifact's sync with the PR's GitHub artifacts (CAR-613): the
			// reviewer's toggle, after its confirm. `{ path, on }`; answers the
			// artifacts as GET does, with the path pushing.
			review.post("/artifacts/sync", (request) => {
				const body = request.body as { path?: unknown; on?: unknown } | null;
				const path = body?.path;
				const on = body?.on;
				if (!isArtifactPath(path) || typeof on !== "boolean") {
					throw new BadRequestError("path and on are required");
				}
				return sessionOf(request).setArtifactSync(path, on);
			});
			review.post(
				"/artifacts",
				{ bodyLimit: ARTIFACT_LIMITS.fileBytes + MULTIPART_SLACK },
				async (request) => {
					const session = sessionOf(request);
					// Before anything the client sent is looked at.
					if (!session.artifactStore) throw new NoArtifactsError();
					const body = request.body;
					if (!Buffer.isBuffer(body)) {
						throw new BadRequestError("multipart/form-data expected");
					}
					const { fields, file } = parseMultipart(
						request.headers["content-type"] ?? "",
						body,
					);
					const side = fields.get("side");
					if (side !== "base" && side !== "head") {
						throw new BadRequestError("side must be base or head");
					}
					const path = fields.get("path");
					if (!isArtifactPath(path)) {
						throw new BadRequestError(`Unsafe artifact path: ${path}`);
					}
					if (!file) throw new BadRequestError("file is required");
					if (file.content.byteLength > ARTIFACT_LIMITS.fileBytes) {
						throw httpError(413, "Too large");
					}
					// From the path's extension, then checked against the bytes.
					const mediaType = artifactMediaTypeOf(path);
					if (
						!mediaType ||
						!isArtifactMediaType(mediaType) ||
						!artifactContentMatches(mediaType, file.content)
					) {
						throw httpError(415, "Not a file type artifacts take");
					}
					const commit = fields.get("commit");
					return session.attachArtifact({
						side,
						path,
						...(commit ? { commit } : {}),
						content: file.content,
						mediaType,
					});
				},
			);
			// The reviewer's personal glossary (CAR-335): never pushed.
			// Books (CAR-377): This review plus the user's books it uses.
			review.get("/glossary", REOPEN_READ, (request) => {
				const opening = reopenings.get(request);
				if (opening) return opening.reads.glossary();
				return glossaryOf(request).read();
			});
			review.post("/glossary", (request) => {
				const { clientId, ...input } = parseGlossaryDefine(request.body);
				return glossaryOf(request).define(
					{ ...input, clientId },
					{ kind: "human" },
				);
			});
			review.post("/glossary/books", async (request, reply) => {
				await glossaryOf(request).addBook(parseBookBody(request.body), {
					kind: "human",
				});
				return reply.status(204).send();
			});
			review.delete<{ Params: { book: string } }>(
				"/glossary/books/:book",
				async (request, reply) => {
					await glossaryOf(request).removeBook(bookParam(request.params.book), {
						kind: "human",
					});
					return reply.status(204).send();
				},
			);
			review.post<{ Params: { entry: string } }>(
				"/glossary/:entry/books",
				(request) =>
					glossaryOf(request).file(
						glossaryEntryParam(request.params.entry),
						parseBookBody(request.body, true),
						{ kind: "human" },
					),
			);
			review.delete<{ Params: { entry: string; book: string } }>(
				"/glossary/:entry/books/:book",
				(request) =>
					glossaryOf(request).unfile(
						glossaryEntryParam(request.params.entry),
						bookParam(request.params.book, true),
						{ kind: "human" },
					),
			);
			review.post<{ Params: { entry: string } }>(
				"/glossary/:entry/synonyms",
				(request) => {
					const entry = glossaryEntryParam(request.params.entry);
					const { synonym, clientId } = parseGlossarySynonym(request.body);
					return glossaryOf(request).addSynonym(entry, synonym, clientId);
				},
			);
			review.delete<{ Params: { entry: string; synonym: string } }>(
				"/glossary/:entry/synonyms/:synonym",
				(request) =>
					glossaryOf(request).removeSynonym(
						glossaryEntryParam(request.params.entry),
						request.params.synonym,
					),
			);
			review.delete<{ Params: { entry: string } }>(
				"/glossary/:entry",
				async (request, reply) => {
					await glossaryOf(request).delete(
						glossaryEntryParam(request.params.entry),
						{ kind: "human" },
					);
					return reply.status(204).send();
				},
			);
			// The reviewer's triage (CAR-604): the agent's analysis with their
			// edits, the path they chose and the tab the review opens on. Never
			// pushed. While the review reopens: at once when its head doesn't
			// matter; else once the open is in.
			review.get("/triage", REOPEN_READ, async (request) => {
				const opening = reopenings.get(request);
				if (!opening) return sessionOf(request).triage?.read() ?? NO_TRIAGE;
				const headless = await opening.reads.triage();
				if (headless) return headless;
				return (await opening.session).triage?.read() ?? NO_TRIAGE;
			});
			// The tab alone, from the ref: the review's head doesn't change it, so
			// a reopening review's address goes on at once, whatever its triage
			// waits for, unless the open may bring a preset's triage.
			review.get("/triage/landing", REOPEN_READ, async (request) => {
				const opening = reopenings.get(request);
				const known = await opening?.reads.landing();
				const landing =
					known ??
					(await (opening
						? await opening.session
						: sessionOf(request)
					).triage?.landing());
				return { landing: landing ?? NO_TRIAGE.landing };
			});
			// What an ask's link may name, for its preview.
			review.get("/triage/files", (request) => triageOf(request).files());
			// The reviewer's edits and decisions: each answers the new triage.
			review.post("/triage/edit", async (request) => {
				const body = await parseTriageEdit(request.body);
				return triageOf(request).edit(body);
			});
			review.post("/triage/suggestion", async (request) => {
				const body = await parseTriageDecision(request.body);
				return triageOf(request).decide(body);
			});
			// The path they chose: its asks go to GitHub as one review, at once,
			// and Prepare asks their agent (ReviewTriage.choose).
			review.post("/triage/path", async (request) => {
				const body = await parseTriagePath(request.body);
				return triageOf(request).choose(body, options.home);
			});
			review.post("/refresh", (request) => sessionOf(request).refresh());
			// The preset banner's Try again (CAR-334).
			review.post("/preset/retry", (request) =>
				sessionOf(request).retryPreset(),
			);
			// Reset to preset (CAR-334): a new review; the page goes to its id.
			review.post("/preset/reset", (request) =>
				registry.resetToPreset(sessionOf(request).id),
			);
			// A review closed as idle answers from GitHub's PR read alone
			// while nothing moved (CAR-593): a background tab's check never
			// reopens it (a full fetch). A moved head opens it.
			review.get<{ Params: { id: string } }>(
				"/head",
				CLOSED_HEAD_READ,
				async (request) => {
					const { id } = request.params;
					if (!closedHeads.has(request)) {
						return sessionOf(request).checkHead({ reuseOpen: true });
					}
					const info = await registry.headWhileClosed(id);
					if (info) return info;
					const session = await registry.get(id);
					registry.pageSeen(id);
					return session.checkHead({ reuseOpen: true });
				},
			);
		}) satisfies FastifyPluginAsync,
		{ prefix: "/api/r/:id" },
	);

	// The user's glossary books (CAR-377): private, across every review.
	const books = () => booksAt(booksRepoDir());
	const myBook = (book: BookState, used: readonly string[]): MyBook => ({
		id: book.id,
		name: book.name,
		count: book.folded.live.size,
		lastUsed: book.lastTs || null,
		used: used.includes(book.id),
	});
	const usedIn = async (review: unknown): Promise<string[]> => {
		if (review === undefined) return [];
		if (typeof review !== "string" || !isLowerUlid(review))
			throw new BadRequestError("review must be a review id");
		return (await reviewGlossary(review)).usedBooks();
	};
	const reviewGlossary = async (id: string): Promise<ReviewGlossary> => {
		const glossary = (await registry.get(id)).glossary;
		if (!glossary)
			throw new NoGlossaryError(
				"No glossary here: this review is as of a past moment or as someone else",
			);
		return glossary;
	};
	const me = () => registry.viewers.slug();
	app.get<{ Querystring: { review?: string } }>(
		"/api/books",
		async (request) => {
			const used = await usedIn(request.query.review);
			const { live } = await books().read();
			return {
				books: [...live.values()]
					.map((b) => myBook(b, used))
					.sort(
						(a, b) =>
							(b.lastUsed ?? 0) - (a.lastUsed ?? 0) ||
							a.name.localeCompare(b.name),
					),
			};
		},
	);
	app.post("/api/books", async (request) => {
		const { name, review } = parseNewBook(request.body);
		const glossary = review ? await reviewGlossary(review) : undefined;
		const book = await books().create(name, { kind: "human" }, await me());
		if (glossary) await glossary.addBook(book.id, { kind: "human" });
		return myBook(book, glossary ? [book.id] : []);
	});
	app.patch<{ Params: { book: string } }>(
		"/api/books/:book",
		async (request) => {
			const { name } = parseNewBook(request.body);
			return myBook(
				await books().rename(
					bookParam(request.params.book),
					name,
					{ kind: "human" },
					await me(),
				),
				[],
			);
		},
	);
	app.delete<{ Params: { book: string } }>(
		"/api/books/:book",
		async (request, reply) => {
			await books().delete(
				bookParam(request.params.book),
				{ kind: "human" },
				await me(),
			);
			return reply.status(204).send();
		},
	);
	app.post<{ Params: { book: string } }>(
		"/api/books/:book/restore",
		async (request) =>
			myBook(
				await books().restore(
					bookParam(request.params.book),
					{ kind: "human" },
					await me(),
				),
				[],
			),
	);

	// The setup modal: what is configured, or save the agent (Spawn tries
	// it: POST /api/r/:id/agent/spawn).
	// The env's values never reach the page (they hold tokens): it gets
	// AGENT_ENV_MASK for each, and a Save or Spawn carrying the mask (or no
	// env) keeps the stored value (CAR-59).
	app.get("/api/config/agent", () => agentConfigForPage());
	app.put("/api/config/agent", async (request) => {
		const sent = parseAgentConfig(request.body, true);
		try {
			const c = await updateConfig((config) => ({
				...config,
				agent: sent && restoreAgentEnv(sent, config.agent),
			}));
			noteAgentConfigSaved();
			return { agent: maskAgentEnv(c.agent) };
		} catch (error) {
			throw new BadRequestError((error as Error).message);
		}
	});
	// Which one-time setups this machine has done (folded in the modal).
	app.get("/api/config/agent/setup", () => readSetupDone());

	// The one-tap questions (CAR-204): this machine's, every repo's.
	app.get("/api/questions", () => readQuestions());
	app.put<{ Params: { list: string } }>(
		"/api/questions/:list",
		async (request) => {
			const list = questionListParam(request.params.list);
			if (!list) throw new BadRequestError("No such list of questions");
			const saved = await saveQuestions(list, request.body);
			if ("error" in saved) throw new BadRequestError(saved.error);
			return saved;
		},
	);
	app.delete<{ Params: { list: string } }>(
		"/api/questions/:list",
		(request) => {
			const list = questionListParam(request.params.list);
			if (!list) throw new BadRequestError("No such list of questions");
			return resetQuestions(list);
		},
	);
	// The triage Overview's settings (CAR-604): this machine's, every repo's.
	const auto = options.triage?.auto;
	app.get("/api/overview-settings", () => readOverviewSettings());
	app.put("/api/overview-settings", async (request) => {
		const saved = await saveOverviewSettings(request.body, auto);
		if ("error" in saved) throw new BadRequestError(saved.error);
		return saved;
	});
	// "Analyze the N waiting": the PRs the automatic setting skipped. Settings
	// asks for them alone: the reviews' pages read the prompts, and never wait
	// for this.
	const backlog = async () => ({ backlog: (await auto?.backlog()) ?? null });
	app.get("/api/overview-settings/backlog", backlog);
	app.post("/api/overview-settings/backlog", async () => {
		await auto?.analyzeBacklog();
		return backlog();
	});
	// The latest skill list from any agent: the Settings picker's.
	app.get("/api/skills/latest", async () => ({
		latest: await readLatestSkills(),
	}));

	// A typed, pasted or clicked address: the PR's review, opened if need
	// be. With the web UI the page answers at once and opens the review
	// itself (POST /api/reviews, then on to /r/<id>), so the reviewer sees it
	// load; without it, the open and a redirect.
	app.get<{
		Params: { owner: string; repo: string; number: string };
		Querystring: { head?: string };
	}>("/pr/:owner/:repo/:number", async (request, reply) => {
		const { owner, repo, number } = request.params;
		try {
			const req: OpenRequest = { pr: `${owner}/${repo}#${number}` };
			const parsed = parsePrArg(req.pr);
			const { head } = request.query;
			if (head !== undefined) req.head = parseHead(head);
			if (webRoot && "owner" in parsed) {
				return openingPage(reply, prTitle(options.home, parsed));
			}
			const { id } = await openReview(registry, req, options.progress);
			return reply.redirect(`/r/${id}`, 302);
		} catch (error) {
			if (error instanceof GitError) throw error;
			return notFoundPage(reply, (error as Error).message);
		}
	});

	// A session joining a review as its buddy (MCP), and its watcher.
	const home = options.home;
	const joinable = joinableDeps(registry, home);
	registerMcp(app, {
		registry,
		reviews: (origin, query) => listJoinable(joinable, origin, query),
		accessKey: options.accessKey,
		joinedOnDisk: (id) => existsSync(join(agentsDir(), id, "joined.json")),
		...(home
			? {
					attention: (owner: string, repo: string, number: number) =>
						home.attentionOf(owner, repo, number),
				}
			: {}),
		...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
		baseUrl: () => options.baseUrl?.() ?? "http://localhost",
		...(options.mcpKeepAliveMs ? { keepAliveMs: options.mcpKeepAliveMs } : {}),
	});

	// A keep of a reviewer's turn (CAR-47) sleeping between reads stops
	// with the server: nothing writes after it closed.
	app.addHook("onClose", () => stopAllKeeps());
	if (options.home) {
		await registerHomeRoutes(
			app,
			options.home,
			new HomeSearch(options.home),
			options.triage ? { triage: options.triage } : {},
		);
		await registerAttentionRoutes(app, options.home);
	}
	if (options.testHooks && door) {
		await registerTestHooks(app, {
			token: options.testHooks,
			registry,
			door,
			home: options.home,
			auto: options.triage?.auto,
			limits,
		});
	}

	const isApi = (url: string) => /^\/api(\/|\?|$)/.test(url);
	const webRoot =
		options.webRoot && existsSync(options.webRoot) ? options.webRoot : null;
	/** The web 404 page, saying why (`reason`); JSON without the web UI. */
	const notFoundPage = async (
		reply: import("fastify").FastifyReply,
		reason: string,
	) => {
		if (!webRoot) return reply.status(404).send({ error: reason });
		const html = await readFile(join(webRoot, "index.html"), "utf8");
		const meta = `<meta name="crb-not-found" content="${escapeAttribute(reason)}">`;
		return reply
			.status(404)
			.type("text/html; charset=utf-8")
			.send(html.replace("</head>", `${meta}</head>`));
	};
	/** The web page for a /pr/... address, with the PR's title when Home knows it. */
	const openingPage = async (
		reply: import("fastify").FastifyReply,
		title: string | null,
	) => {
		const html = await readFile(join(webRoot as string, "index.html"), "utf8");
		return reply
			.type("text/html; charset=utf-8")
			.send(withPrTitle(html, title));
	};
	if (webRoot) {
		// Loaded here: crb serve --api-only (the dev server) never needs it.
		const { default: fastifyStatic } = await import("@fastify/static");
		await app.register(fastifyStatic, { root: webRoot });
		// Client routes (TanStack Router) all load the single page.
		app.setNotFoundHandler((request, reply) => {
			// A missing icon: never the page, which the key's check skipped.
			if (
				isApi(request.url) ||
				!["GET", "HEAD"].includes(request.method) ||
				isPublicIcon(request)
			) {
				return reply.status(404).send({ error: "Not found" });
			}
			return reply.sendFile("index.html");
		});
	} else {
		app.setNotFoundHandler((_request, reply) =>
			reply.status(404).send({ error: "Not found" }),
		);
	}

	return app;
}

/**
 * The entry of the page `webRoot` serves now (pageEntryOf); null without
 * one. Read again only when its index.html changed (its mtime and size).
 */
function servedPageEntry(webRoot: string): () => Promise<string | null> {
	const file = join(webRoot, "index.html");
	let known: { stamp: string; entry: string | null } | null = null;
	return async () => {
		// One open file: its stat and its text are the same file's.
		let handle: FileHandle | undefined;
		try {
			handle = await open(file, "r");
			const { mtimeMs, size } = await handle.stat();
			const stamp = `${mtimeMs} ${size}`;
			if (known?.stamp !== stamp) {
				known = { stamp, entry: pageEntryOf(await handle.readFile("utf8")) };
			}
			return known.entry;
		} catch {
			return null;
		} finally {
			await handle?.close().catch(() => {});
		}
	};
}

/** `/api/r/<id>`, before a review route's own path. */
const REVIEW_PREFIX = /^\/api\/r\/[^/?]+/;

const escapeAttribute = (text: string) =>
	text.replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			] ?? c,
	);

/**
 * The page `html` with the PR's `title` in its `crb-pr-title` meta (none
 * for null), escaped: a PR's title is anyone's text.
 */
export function withPrTitle(html: string, title: string | null): string {
	if (title === null) return html;
	const meta = `<meta name="crb-pr-title" content="${escapeAttribute(title)}">`;
	return html.replace("</head>", `${meta}</head>`);
}

/** `pr`'s title as Home last read it; null when Home doesn't know it. */
export function prTitle(
	home: HomeService | undefined,
	pr: { owner: string; repo: string; number: number },
): string | null {
	const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
	const known = home
		?.knownPrs()
		.find(
			(f) =>
				f.number === pr.number &&
				same(f.owner, pr.owner) &&
				same(f.repo, pr.repo),
		);
	return known?.title ?? null;
}

/** Opens the review; a refusal is a RefusedReviewError (registry.ts). */
const openReview = (
	registry: SessionRegistry,
	req: OpenRequest,
	progress?: (message: string) => void,
) => registry.open(req, progress);

/** POST /api/reviews' body: `{ pr, head?, asOf?, viewer? }`, all strings. */
function parseOpenBody(body: unknown): OpenRequest {
	const fail = (message: string) => new BadRequestError(message);
	if (typeof body !== "object" || body === null) {
		throw fail("Expected a JSON body");
	}
	const { pr, head, asOf, viewer, review } = body as Record<string, unknown>;
	if (typeof pr !== "string") throw fail("pr is required");
	const parsePr = () => {
		try {
			return parsePrArg(pr);
		} catch (error) {
			throw fail((error as Error).message);
		}
	};
	if (!("owner" in parsePr())) {
		throw fail("pr must be a PR URL or owner/repo#n");
	}
	const req: OpenRequest = { pr };
	const optional = (name: string, value: unknown) => {
		if (value !== undefined && typeof value !== "string") {
			throw fail(`${name} must be a string`);
		}
		return value as string | undefined;
	};
	const h = optional("head", head);
	const a = optional("asOf", asOf);
	const v = optional("viewer", viewer);
	try {
		if (h !== undefined) req.head = parseHead(h) satisfies HeadSpec;
		if (a !== undefined) req.asOf = parseAsOf(a);
	} catch (error) {
		throw fail((error as Error).message);
	}
	if (req.head && req.asOf) throw fail("--head can't be combined with --as-of");
	if (v !== undefined) {
		if (!VIEWER.test(v)) throw fail(`Invalid --viewer: ${v}`);
		req.viewer = v;
	}
	const r = optional("review", review);
	if (r !== undefined) {
		if (!/^[0-9a-hjkmnp-tv-z]{26}$/.test(r))
			throw fail(`Invalid --review: ${r}`);
		if (req.head || req.asOf) {
			throw fail("--review can't be combined with --head or --as-of");
		}
		req.review = r;
	}
	return req;
}

/** WriteError's HTTP statuses. */
const WRITE_STATUS: Record<WriteError["code"], number> = {
	invalid: 400,
	"writes-off": 403,
	forbidden: 403,
	gone: 404,
	"pending-review": 409,
	changed: 409,
	stale: 409,
	preset: 409,
	"read-only": 409,
};

const isThreadWrite = (method: string, url: string) =>
	/^\/api\/threads\/[^/?]+\/(replies|resolved|comments\/[^/?]+)(\?|$)/.test(
		url,
	) ||
	(method === "POST" && /^\/api\/(threads|verdict|merge)(\?|$)/.test(url));

/** Why a conversation didn't move onto its new thread, in a few words. */
function linkProblemOf(error: unknown): string {
	if (
		error instanceof AgentLinkError ||
		error instanceof AgentRequestError ||
		error instanceof NoAgentError
	) {
		return error.message;
	}
	if (error instanceof UnknownAgentThreadError) {
		return "The conversation is gone";
	}
	return "It couldn't be saved";
}

/** The review's agent; a NoAgentError for one that has none. */
function agentOf(request: FastifyRequest): AgentHost {
	return agentOfSession(sessionOf(request));
}

/** The session's agent; a NoAgentError for one that has none. */
function agentOfSession(session: Session): AgentHost {
	const agent = session.agent;
	if (!agent) {
		throw new NoAgentError(
			"No agent here: this review is as of a past moment or as someone else",
		);
	}
	return agent;
}

/** The review's chapters; a NoChaptersError for one that has none. */
function chaptersOf(request: FastifyRequest): ReviewChapters {
	const chapters = sessionOf(request).chapters;
	if (!chapters) {
		throw new NoChaptersError(
			"No chapters here: this review is as of a past moment, as someone else, or an earlier review",
		);
	}
	return chapters;
}

/**
 * The review's chapters for the reviewer's own writes: refused, as a mark
 * is, once the review stopped taking writes after it opened (a Reset to
 * preset moved the PR to a new review; `chapters` was made before).
 */
function chaptersWritesOf(request: FastifyRequest): ReviewChapters {
	const chapters = chaptersOf(request);
	if (sessionOf(request).writes() !== "on") {
		throw new WriteRefusedError(
			"This review is read-only now; reload",
			"read-only",
		);
	}
	return chapters;
}

/** The review's glossary; a NoGlossaryError for one that has none. */
function glossaryOf(request: FastifyRequest): ReviewGlossary {
	const glossary = sessionOf(request).glossary;
	if (!glossary) {
		throw new NoGlossaryError(
			"No glossary here: this review is as of a past moment or as someone else",
		);
	}
	return glossary;
}

/** A book id (a lowercase ULID; "review" too where `review`); 400 `no-book` otherwise. */
function bookParam(raw: string, review = false): string {
	if (isLowerUlid(raw) || (review && raw === REVIEW_BOOK)) return raw;
	throw new UnknownBookError(raw.slice(0, 100));
}

/** A body's `book`: a book id (bookParam). */
function parseBookBody(body: unknown, review = false): string {
	const b = (typeof body === "object" && body !== null ? body : {}) as Record<
		string,
		unknown
	>;
	if (typeof b.book !== "string")
		throw new BadRequestError("book must be a book id");
	return bookParam(b.book, review);
}

/** POST/PATCH /api/books' body: `name` (the store cleans and checks it), `review` optionally. */
function parseNewBook(body: unknown): { name: string; review?: string } {
	const b = (typeof body === "object" && body !== null ? body : {}) as Record<
		string,
		unknown
	>;
	if (typeof b.name !== "string" || b.name.length > 10_000)
		throw new BadRequestError("name must be text");
	if (
		b.review !== undefined &&
		(typeof b.review !== "string" || !isLowerUlid(b.review))
	)
		throw new BadRequestError("review must be a review id");
	return {
		name: b.name,
		...(typeof b.review === "string" ? { review: b.review } : {}),
	};
}

/** A glossary entry id (a lowercase ULID); 400 otherwise. */
function glossaryEntryParam(raw: string): string {
	if (!isLowerUlid(raw)) {
		throw new BadRequestError(`Not a glossary entry id: ${raw}`);
	}
	return raw;
}

/**
 * POST glossary's body: `term`, `synonyms` (strings), `definition` and a
 * `clientId`; `id` (an entry's) to update or restore one. Lengths are the
 * store's to refuse (400 glossary-limit, naming the limit).
 */
function parseGlossaryDefine(body: unknown): {
	id?: string;
	term: string;
	synonyms: string[];
	definition: string;
	restore?: true;
	books?: string[];
	clientId: string;
} {
	const b = (typeof body === "object" && body !== null ? body : {}) as Record<
		string,
		unknown
	>;
	const problem = clientIdProblem(b.clientId);
	if (problem) throw new BadRequestError(problem);
	const { id, term, synonyms, definition, restore, books } = b;
	if (
		books !== undefined &&
		(!Array.isArray(books) ||
			books.length > 200 ||
			!books.every((x): x is string => typeof x === "string"))
	) {
		throw new BadRequestError("books must be a list of book ids");
	}
	if (id !== undefined && (typeof id !== "string" || !isLowerUlid(id))) {
		throw new BadRequestError("id must be a glossary entry id");
	}
	if (restore !== undefined && typeof restore !== "boolean") {
		throw new BadRequestError("restore must be true or false");
	}
	if (restore === true && id === undefined) {
		throw new BadRequestError("restore needs the entry's id");
	}
	if (typeof term !== "string") throw new BadRequestError("term must be text");
	if (typeof definition !== "string") {
		throw new BadRequestError("definition must be text");
	}
	if (
		!Array.isArray(synonyms) ||
		!synonyms.every((x): x is string => typeof x === "string")
	) {
		throw new BadRequestError("synonyms must be a list of text");
	}
	return {
		...(id !== undefined ? { id } : {}),
		term,
		synonyms,
		definition,
		...(restore === true ? { restore: true } : {}),
		...(books !== undefined
			? { books: books.map((x) => bookParam(x, true)) }
			: {}),
		clientId: b.clientId as string,
	};
}

/** POST glossary/:entry/synonyms' body: `synonym` and a `clientId`. */
function parseGlossarySynonym(body: unknown): {
	synonym: string;
	clientId: string;
} {
	const b = (typeof body === "object" && body !== null ? body : {}) as Record<
		string,
		unknown
	>;
	const problem = clientIdProblem(b.clientId);
	if (problem) throw new BadRequestError(problem);
	if (typeof b.synonym !== "string") {
		throw new BadRequestError("synonym must be text");
	}
	return { synonym: b.synonym, clientId: b.clientId as string };
}

/** A join request id (a lowercase ULID); 400 otherwise. */
function joinRequestParam(raw: string): string {
	if (!isLowerUlid(raw)) {
		throw new BadRequestError("Not a join request id");
	}
	return raw;
}

function agentThreadParam(raw: string): string {
	if (!isLowerUlid(raw)) {
		throw new BadRequestError(`Not an agent thread id: ${raw}`);
	}
	return raw;
}

/** A question's or reply's text: not blank, at most MAX_AGENT_TEXT bytes. */
function agentTextProblem(text: unknown): string | null {
	if (typeof text !== "string" || !text.trim())
		return "A question can't be blank";
	if (Buffer.byteLength(text) > MAX_AGENT_TEXT) {
		return `A question is at most ${MAX_AGENT_TEXT} bytes`;
	}
	return null;
}

function clientIdProblem(clientId: unknown): string | null {
	return typeof clientId === "string" && MARKER_ID.test(clientId)
		? null
		: "clientId must be 1 to 100 letters, digits or _.:-";
}

/**
 * POST agent/threads' body: exactly one of `span` (checked like a new
 * comment's) and `thread` (a GitHub thread's id), and an optional `view`.
 */
function parseAgentOpen(body: unknown): OpenAgentThreadRequest {
	const b = (typeof body === "object" && body !== null ? body : {}) as Record<
		string,
		unknown
	>;
	const problem = clientIdProblem(b.clientId) ?? agentTextProblem(b.text);
	if (problem) throw new BadRequestError(problem);
	const given = [b.span, b.thread, b.review].filter(
		(x) => x !== undefined,
	).length;
	if (given !== 1) {
		throw new BadRequestError("span, thread or review, one of them");
	}
	const view = parseAgentView(b.view);
	const common = {
		clientId: b.clientId as string,
		text: b.text as string,
		...(view ? { view } : {}),
		...parseAsks(b),
	};
	if (b.review !== undefined) {
		if (b.review !== true) throw new BadRequestError("review must be true");
		return { ...common, review: true };
	}
	if (b.thread !== undefined) {
		const thread = b.thread;
		// GitHub node ids; the stored anchor takes at most 200 characters.
		if (typeof thread !== "string" || thread === "" || thread.length > 200) {
			throw new BadRequestError("thread must be a GitHub thread's id");
		}
		return { ...common, thread };
	}
	const span = (
		typeof b.span === "object" && b.span !== null ? b.span : {}
	) as Record<string, unknown>;
	const spanProblem = newThreadProblem({
		...span,
		clientId: b.clientId,
		body: b.text,
		attemptedAt: "",
		retry: false,
	});
	if (spanProblem) throw new BadRequestError(spanProblem);
	if (!isSafePath(span.path as string)) {
		throw new BadRequestError("path must be a file's path in the repository");
	}
	const line =
		span.subject === "line"
			? {
					subject: "line" as const,
					side: span.side,
					line: span.line,
					startSide: span.startSide ?? span.side,
					startLine: span.startLine ?? span.line,
					...(span.startCol !== undefined && span.startCol !== null
						? { startCol: span.startCol, endCol: span.endCol }
						: {}),
				}
			: { subject: "file" as const };
	return {
		...common,
		span: {
			...line,
			path: span.path,
			commit: span.commit,
		} as OpenAgentThreadRequest["span"],
	};
}

function parseAgentMessage(body: unknown): AgentMessageRequest {
	const b = (typeof body === "object" && body !== null ? body : {}) as Record<
		string,
		unknown
	>;
	const problem = clientIdProblem(b.clientId) ?? agentTextProblem(b.text);
	if (problem) throw new BadRequestError(problem);
	const view = parseAgentView(b.view);
	return {
		clientId: b.clientId as string,
		text: b.text as string,
		...(view ? { view } : {}),
		...parseAsks(b),
	};
}

/** What a question asks for, beside its text: chapters, a triage. */
function parseAsks(
	b: Record<string, unknown>,
): Pick<AgentMessageRequest, "chaptersAsk" | "triageAsk"> {
	const chaptersAsk = parseChaptersAsk(b.chaptersAsk);
	const triageAsk = parseTriageAsk(b.triageAsk);
	return {
		...(chaptersAsk ? { chaptersAsk } : {}),
		...(triageAsk ? { triageAsk } : {}),
	};
}

/** A question's `triageAsk` (CAR-604): absent, or `{head}`, the triage's head the reviewer saw. 400 otherwise. */
function parseTriageAsk(raw: unknown): TriageAsk | undefined {
	if (raw === undefined) return undefined;
	const { head, ...more } = Object(raw) as Record<string, unknown>;
	if (Object.keys(more).length > 0) {
		throw new BadRequestError("triageAsk must be {head}");
	}
	return { head: oidParam("triageAsk.head", head) };
}

/**
 * A question's `chaptersAsk` (CAR-539): absent, or `{revision}`, the page's
 * snapshot, a lookup key only (never a git argument). 400 otherwise.
 */
function parseChaptersAsk(raw: unknown): ChaptersAsk | undefined {
	if (raw === undefined) return undefined;
	const r = (typeof raw === "object" && raw !== null ? raw : null) as Record<
		string,
		unknown
	> | null;
	const revision = r?.revision;
	if (
		!r ||
		Object.keys(r).length !== 1 ||
		typeof revision !== "string" ||
		revision === "" ||
		revision.length > 200
	) {
		throw new BadRequestError("chaptersAsk must be {revision}");
	}
	return { revision };
}

/** POST agent/threads/:tid/posted's body; 400 when anything is off. */
function parseAgentPosted(body: unknown): AgentPostedRequest {
	const b = (typeof body === "object" && body !== null ? body : {}) as Record<
		string,
		unknown
	>;
	const { message, block, github, text } = b;
	if (typeof message !== "string" || !isLowerUlid(message)) {
		throw new BadRequestError("message must be a message id");
	}
	if (!Number.isSafeInteger(block) || (block as number) < 0) {
		throw new BadRequestError("block must be a block index");
	}
	if (typeof text !== "string" || !text.trim()) {
		throw new BadRequestError("text can't be blank");
	}
	if (Buffer.byteLength(text) > MAX_AGENT_TEXT) {
		throw new BadRequestError(`text is at most ${MAX_AGENT_TEXT} bytes`);
	}
	const g = (
		typeof github === "object" && github !== null ? github : {}
	) as Record<string, unknown>;
	const id = (v: unknown) =>
		typeof v === "string" && /^[A-Za-z0-9_=-]{1,200}$/.test(v);
	let https = false;
	try {
		https =
			typeof g.url === "string" &&
			g.url.length <= 2000 &&
			new URL(g.url).protocol === "https:";
	} catch {}
	if (!id(g.thread) || !id(g.comment) || !https) {
		throw new BadRequestError(
			"github must be { thread, comment, url } of the posted comment",
		);
	}
	return {
		message,
		block: block as number,
		github: {
			thread: g.thread as string,
			comment: g.comment as string,
			url: g.url as string,
		},
		text,
	};
}

/**
 * A message's comparison, `{ target: {patchset} | {head}, from: {branch:
 * true} | {patchset} }`, rebuilt from its known keys; undefined when
 * absent. The server fills in its commits (left, right).
 */
function parseAgentView(
	raw: unknown,
): Omit<AgentView, "left" | "right"> | undefined {
	if (raw === undefined) return undefined;
	const fail = () =>
		new BadRequestError(
			"view must be { target: {patchset} | {head}, from: {branch: true} | {patchset} }",
		);
	const obj = (v: unknown) =>
		typeof v === "object" && v !== null && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: null;
	const isPatchset = (n: unknown): n is number =>
		Number.isSafeInteger(n) && (n as number) >= 1;
	const v = obj(raw);
	const target = obj(v?.target);
	const from = obj(v?.from);
	if (!target || !from) throw fail();
	let t: AgentView["target"];
	if (isPatchset(target.patchset)) t = { patchset: target.patchset };
	else if (typeof target.head === "string" && OID.test(target.head)) {
		t = { head: target.head };
	} else throw fail();
	let f: AgentView["from"];
	if (from.branch === true) f = { branch: true };
	else if (isPatchset(from.patchset)) f = { patchset: from.patchset };
	else throw fail();
	return { target: t, from: f };
}

/**
 * The setup modal's agent: `{command, args, env, leash}` (null when
 * `nullable`, to remove it), checked as config.json's agent section is.
 * `env` stays absent when the body has none (restoreAgentEnv: the stored).
 */
function parseAgentConfig(
	body: unknown,
	nullable: boolean,
): AgentConfigInput | null {
	if (body === null && nullable) return null;
	const fail = (m: string) => new BadRequestError(m);
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw fail("agent must be an object or null");
	}
	const {
		command,
		args = [],
		env,
		leash = "open",
	} = body as Record<string, unknown>;
	if (
		typeof command !== "string" ||
		!command.trim() ||
		command.includes("\0")
	) {
		throw fail("agent.command must be a non-empty string");
	}
	if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
		throw fail("agent.args must be an array of strings");
	}
	if (
		env !== undefined &&
		(typeof env !== "object" ||
			env === null ||
			Array.isArray(env) ||
			!Object.values(env).every((v) => typeof v === "string"))
	) {
		throw fail("agent.env must be an object of strings");
	}
	if (leash !== "open") {
		throw fail(`agent.leash "${String(leash)}" is not available yet`);
	}
	return {
		command: command.trim(),
		args: args as string[],
		...(env === undefined ? {} : { env: env as Record<string, string> }),
		leash: "open",
	};
}

function threadIdParam(raw: string): string {
	if (!NODE_ID.test(raw)) {
		throw new WriteRefusedError(`Not a thread id: ${raw}`, "invalid");
	}
	return raw;
}

function commentIdParam(raw: string): string {
	if (!NODE_ID.test(raw)) {
		throw new WriteRefusedError(`Not a comment id: ${raw}`, "invalid");
	}
	return raw;
}

function fileIndex(raw: string): number {
	if (!INDEX.test(raw)) throw new BadRequestError(`Invalid file index: ${raw}`);
	return Number(raw);
}

function revisionParam(raw: unknown): string {
	if (typeof raw !== "string" || !raw) {
		throw new BadRequestError("revision is required");
	}
	return raw;
}

/** An optional `since=<n>` (the artifacts tab's since view): absent, or a patch set number. */
function sinceParam(raw: unknown): number | undefined {
	return raw === undefined ? undefined : patchsetParam(raw);
}

function patchsetParam(raw: unknown): number {
	if (typeof raw !== "string" || !POSITIVE.test(raw)) {
		throw new BadRequestError("A patch set number is required");
	}
	return Number(raw);
}

function oidParam(name: string, raw: unknown): string {
	if (typeof raw !== "string" || !OID.test(raw)) {
		throw new BadRequestError(`${name} must be a commit id`);
	}
	return raw;
}

/**
 * The reviewer's chapters write bodies, checked by their own module, loaded
 * on the first write: zod is among what no page needs at start
 * (serveStartup.test.ts). A BadRequestError names the first problem.
 */
async function parsePlaceBody(body: unknown) {
	const { checkPlaceBody } = await import("./chapters/bodies.js");
	const checked = checkPlaceBody(body);
	if (!checked.ok) throw new BadRequestError(checked.error);
	return checked.body;
}
async function parseRemoveBody(body: unknown) {
	const { checkRemoveBody } = await import("./chapters/bodies.js");
	const checked = checkRemoveBody(body);
	if (!checked.ok) throw new BadRequestError(checked.error);
	return checked.body;
}

/** The bodies of POST triage/path, triage/edit and triage/suggestion, their schemas loaded as the chapters' are. */
async function parseTriagePath(body: unknown) {
	const { checkPathBody } = await import("./triage/bodies.js");
	const checked = checkPathBody(body);
	if (!checked.ok) throw new BadRequestError(checked.error);
	return checked.body;
}
async function parseTriageEdit(body: unknown) {
	const { checkEditBody } = await import("./triage/bodies.js");
	const checked = checkEditBody(body);
	if (!checked.ok) throw new BadRequestError(checked.error);
	return checked.body;
}
async function parseTriageDecision(body: unknown) {
	const { checkDecisionBody } = await import("./triage/bodies.js");
	const checked = checkDecisionBody(body);
	if (!checked.ok) throw new BadRequestError(checked.error);
	return checked.body;
}

/** The longest path a layout write names (a lookup key, never a git argument). */
const MAX_LAYOUT_PATH = 4096;
/** The longest layout cluster id ("o<n>" / "n<n>") a merge names. */
const MAX_LAYOUT_ID = 100;

/**
 * POST /review/layout's body, checked for shape and caps (HTTP 400): the
 * edit's rows are `[side, line]` with a positive integer line, a merge's
 * ids short strings and at most MAX_LAYOUT_ENTRIES of them. Whether they
 * fit the file is the store's check (LayoutRefusedError).
 */
function parseLayoutBody(body: unknown): {
	revision: string;
	path: string;
	edit: LayoutEdit;
} {
	const fail = (message: string) => new BadRequestError(message);
	if (typeof body !== "object" || body === null) {
		throw fail("Expected a JSON body");
	}
	const { revision, path, edit } = body as Record<string, unknown>;
	if (typeof revision !== "string") throw fail("revision is required");
	if (typeof path !== "string" || path === "") throw fail("path is required");
	if (path.length > MAX_LAYOUT_PATH) {
		throw fail(`path must be at most ${MAX_LAYOUT_PATH} characters`);
	}
	if (typeof edit !== "object" || edit === null) throw fail("edit is required");
	const { op, from, to, ids, rows, before, after } = edit as Record<
		string,
		unknown
	>;
	const row = (r: unknown, name: string): LayoutRow => {
		if (
			!Array.isArray(r) ||
			r.length !== 2 ||
			(r[0] !== "o" && r[0] !== "n") ||
			!Number.isSafeInteger(r[1]) ||
			(r[1] as number) < 1
		) {
			throw fail(`${name} must be ["o" or "n", a line number]`);
		}
		return [r[0], r[1] as number];
	};
	if (op === "split" && rows !== undefined) {
		const list = (x: unknown, name: string): LayoutRow[] => {
			if (!Array.isArray(x)) throw fail(`${name} must be an array`);
			// A pick's changed lines, a file's at most.
			if (x.length > MAX_SPLIT_ROWS) {
				throw fail(`At most ${MAX_SPLIT_ROWS} ${name}`);
			}
			return x.map((r) => row(r, name));
		};
		const picked = list(rows, "rows");
		if (picked.length === 0) throw fail("rows must not be empty");
		return {
			revision,
			path,
			edit: {
				op,
				rows: picked,
				...(before === undefined ? {} : { before: list(before, "before") }),
				...(after === undefined ? {} : { after: list(after, "after") }),
			},
		};
	}
	if (op === "split") {
		return {
			revision,
			path,
			edit: { op, from: row(from, "from"), to: row(to, "to") },
		};
	}
	if (op === "merge") {
		if (!Array.isArray(ids)) throw fail("ids must be an array");
		if (ids.length > MAX_LAYOUT_ENTRIES) {
			throw fail(`At most ${MAX_LAYOUT_ENTRIES} ids`);
		}
		for (const id of ids) {
			if (typeof id !== "string" || id.length > MAX_LAYOUT_ID) {
				throw fail(`Each id must be a string of at most ${MAX_LAYOUT_ID}`);
			}
		}
		return { revision, path, edit: { op, ids: ids as string[] } };
	}
	if (op === "reset") return { revision, path, edit: { op } };
	throw fail("op must be split, merge or reset");
}

const MAX_SPLIT_ROWS = 50_000;

function parseStatesBody(body: unknown): {
	revision: string;
	changes: StateChange[];
} {
	const fail = (message: string) => new BadRequestError(message);
	if (typeof body !== "object" || body === null) {
		throw fail("Expected a JSON body");
	}
	const { revision, changes } = body as Record<string, unknown>;
	if (typeof revision !== "string") throw fail("revision is required");
	if (!Array.isArray(changes)) throw fail("changes must be an array");
	if (changes.length > MAX_CHANGES) {
		throw fail(`At most ${MAX_CHANGES} changes per request`);
	}
	// A change with a key but a bad state or reason is refused by its key, with
	// every other one like it; one without a key fails the whole body.
	const refused: { key: string; message: string }[] = [];
	const parsed = changes.map((change: unknown): StateChange | undefined => {
		if (typeof change !== "object" || change === null) {
			throw fail("Each change must be an object");
		}
		const { key, state, reason, reviewedLines, crossedLines, sinceMark } =
			change as Record<string, unknown>;
		if (typeof key !== "string") throw fail("A change's key must be a string");
		if (typeof state !== "string" || !STATES.includes(state)) {
			refused.push({ key, message: `Unknown cluster state: ${String(state)}` });
			return undefined;
		}
		if (sinceMark !== undefined) {
			// Since-only pieces: a mark of its own, checked whole (shape,
			// path, key, patch set, no lines with it) by the store against the
			// review (sinceMarkOk), which refuses it by key.
			return {
				key,
				state: state as ClusterState,
				sinceMark: sinceMark as SinceMark,
				// Lines with it are refused there too.
				...(reviewedLines === undefined
					? {}
					: { reviewedLines: reviewedLines as LineRanges }),
				...(crossedLines === undefined
					? {}
					: { crossedLines: crossedLines as LineRanges }),
			};
		}
		if (reviewedLines !== undefined || crossedLines !== undefined) {
			// Part of a cluster: ranges of its lines, with unreviewed only;
			// whether they fit the cluster is checked against the snapshot.
			const r = reviewedLines === undefined ? [] : parseRanges(reviewedLines);
			const x = crossedLines === undefined ? [] : parseRanges(crossedLines);
			if (!r || !x || state !== "unreviewed" || reason !== undefined) {
				refused.push({
					key,
					message:
						"reviewedLines and crossedLines must be [start, end) pairs of line indexes, with unreviewed",
				});
				return undefined;
			}
			return {
				key,
				state: "unreviewed",
				...(reviewedLines === undefined ? {} : { reviewedLines: r }),
				...(crossedLines === undefined ? {} : { crossedLines: x }),
			};
		}
		if (reason === undefined) return { key, state: state as ClusterState };
		if (typeof reason !== "string" || reason.length > MAX_REASON) {
			refused.push({
				key,
				message: `A reason must be a string of at most ${MAX_REASON} characters`,
			});
			return undefined;
		}
		return { key, state: state as ClusterState, reason };
	});
	const [first] = refused;
	if (first) {
		throw new InvalidChangeError(
			refusedMessage(first.message, refused.length),
			refused.map((r) => r.key),
		);
	}
	return {
		revision,
		changes: parsed.filter((c): c is StateChange => c !== undefined),
	};
}
