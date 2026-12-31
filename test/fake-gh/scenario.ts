import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import prViewFixture from "../fixtures/gh/pr-view.json" with { type: "json" };
import threadsFixture from "../fixtures/gh/review-threads.json" with {
	type: "json",
};
import { writeFileAtomic } from "./atomic.mjs";
import { fakeGhServer } from "./server.mjs";

/** Directory holding the fake `gh`; put it first on PATH (fakeGhEnv). */
export const FAKE_GH_DIR = resolve(import.meta.dirname);

/**
 * The environment that puts the fake gh first on PATH, served by this
 * process's fake gh server (server.mjs) rather than a Node process per call.
 */
export function fakeGhEnv(): { PATH: string; CRB_FAKE_GH_SERVER: string } {
	return {
		PATH: `${FAKE_GH_DIR}:${process.env.PATH ?? ""}`,
		CRB_FAKE_GH_SERVER: fakeGhServer(),
	};
}

/**
 * A PR's artifacts as GitHub holds them: each with its versions, oldest
 * first (the list shows the newest; a GET shows all, newest first).
 * `unavailable` answers every artifacts read with that status (the preview
 * is off for the viewer, or no access). A test changes it between reads:
 * a new version pushed on `versions`, `deleted: true` for a delete.
 */
export interface FakeArtifacts {
	unavailable?: 403 | 404;
	/** A 403 that is GitHub's rate limit (X-RateLimit-Remaining: 0), not "none for you". */
	rateLimited?: boolean;
	/** Its X-RateLimit-Reset, epoch seconds (default: 2030). */
	rateLimitReset?: number;
	/** Its Retry-After, seconds (a secondary limit's). */
	retryAfter?: number;
	/**
	 * Writes (PUT, CAR-613) answer 404 while reads work: a viewer with no
	 * write access, as GitHub says it.
	 */
	writeDenied?: boolean;
	items: {
		number: number;
		creator: string;
		name: string;
		type: "generic" | "embedded_html";
		deleted?: boolean;
		/** This artifact's own GET fails: a 502, or a 200 whose body isn't JSON. */
		failRead?: "http" | "json";
		versions: {
			commit_oid: string | null;
			body: string;
			actor: string;
			created_at: string;
		}[];
	}[];
}

/** What the fake `gh` (test/fake-gh/gh) answers, read from `$CRB_FAKE_GH`. */
export interface Scenario {
	/** Local repository that `gh repo clone` clones from. */
	repoPath: string;
	/** The `gh` login; `avatarUrl` is GitHub's for it (REST `avatar_url`). */
	user: { login: string; avatarUrl?: string };
	/** Answer to `gh repo view --json nameWithOwner`; absent = not a GitHub repo. */
	nameWithOwner?: string;
	/** Every `gh` call fails as if no account were logged in. */
	loggedOut?: boolean;
	/** What `gh auth token` prints (default `gho_fakeToken0`). */
	authToken?: string;
	/** `gh repo clone` fails with this as git's last stderr line. */
	cloneError?: string;
	/** `gh pr view` answers only after this many milliseconds. */
	prViewDelayMs?: number;
	/** Each page of review threads (their summaries) answers this late. */
	threadsDelayMs?: number;
	/** A read of one thread by id (a write's re-read) answers this late. */
	threadDelayMs?: number;
	/** Each read of threads' comments by id answers this late. */
	threadContentDelayMs?: number;
	/**
	 * Each read of threads' comments by id (the first page, or the rest)
	 * answers this late, on top of threadContentDelayMs.
	 */
	commentsDelayMs?: number;
	/** Comments per page of a thread's comments (default 100, like GitHub). */
	commentPageSize?: number;
	/**
	 * Thread ids (`T<pr>-<index>`) deleted since their list was read: their
	 * content comes back null with a NOT_FOUND error, and gh exits 1.
	 */
	deletedThreads?: string[];
	/** Each page of the timeline answers this late. */
	timelineDelayMs?: number;
	/** The REST reads of a PR's artifacts answer this late (artifacts). */
	artifactsDelayMs?: number;
	/**
	 * The timeline's count grows by the page's position on every page read
	 * (as if items were added between the reads).
	 */
	timelineCountDrift?: boolean;
	/** Timeline items GitHub counts (`filteredCount`) but doesn't list. */
	timelineUnlisted?: number;
	/** Every GraphQL query containing this text fails (gh exits 1). */
	failGraphql?: string;
	/**
	 * GitHub unavailable (a 5xx, as gh prints it) or unreachable (`network`):
	 * calls whose args contain `match` (every
	 * call but `gh auth token` without one) fail so, `times` of them (default
	 * 1; then it is used up), or every one ("always"). `gh auth status`
	 * (when matched) fails as gh's does then, without using it up: a 5xx
	 * reads as an invalid token, the network as a timeout.
	 */
	unavailable?: {
		match?: string;
		times?: number | "always";
		/** The HTTP status (default 504). */
		status?: number;
		/**
		 * The network instead: true, DNS ("error connecting to"); "windows",
		 * a reset as Go prints it there ("wsarecv: An existing connection was
		 * forcibly closed by the remote host.").
		 */
		network?: boolean | "windows";
	};
	/**
	 * The next write of this kind fails with this HTTP status (used up once
	 * it has): a REST reply ("reply"), or resolving or unresolving
	 * ("resolve"; 403 fails as GraphQL's FORBIDDEN). `afterWrite` stores the
	 * write first, then fails: the ambiguous case (it landed, the answer
	 * didn't come back). Replies and resolving are written back into the
	 * scenario file, so later calls see them.
	 */
	failNext?: {
		/**
		 * Also a comment's REST edit ("edit") or delete ("delete"), a new
		 * thread's REST comment ("comment"), a verdict's REST review
		 * ("verdict"; stored as submitted with `afterWrite`), or a review's
		 * REST dismissal ("dismiss"; dismissed with `afterWrite`), or the
		 * REST list of a PR's reviews ("reviews", a read: `afterWrite` means
		 * nothing), or a hand-off's REST review request or withdrawal
		 * ("requested_reviewers"; logged in requestWrites either way), or
		 * its REST read of the PR's requests ("pull", a read).
		 */
		op:
			| "reply"
			| "resolve"
			| "edit"
			| "delete"
			| "comment"
			| "verdict"
			| "dismiss"
			| "reviews"
			| "requested_reviewers"
			| "pull"
			| "merge"
			| "artifacts"
			/** A PUT of a PR artifact's version (CAR-613); `afterWrite`: it lands, the answer is lost. */
			| "artifact-push";
		status?: number;
		afterWrite?: boolean;
		/** "requested_reviewers" only: fail only a POST, or only a DELETE. */
		method?: "POST" | "DELETE";
		/** Fail this many such calls in a row (default 1). */
		times?: number;
		/** GitHub's message (default: the status's usual one). */
		message?: string;
		/** Fail as GraphQL errors do instead: this error, its type only if given. */
		graphql?: { type?: string; message: string };
	};
	/** A posted reply's thread is deleted right after (deletedThreads). */
	replyDeletesThread?: boolean;
	/** A REST reply answers only after this many milliseconds (before it lands). */
	replyDelayMs?: number;
	/**
	 * A new thread's REST comment answers only after this many milliseconds
	 * (before it lands). New threads (REST `pulls/<n>/comments`) are checked
	 * against the PR's diff at their `commit_id` (merge base...commit, from
	 * the repository: a line or file outside it is GitHub's 422 "could not
	 * be resolved"), refused under the viewer's pending review (422), and
	 * written back into the scenario as GraphQL threads.
	 */
	commentDelayMs?: number;
	/**
	 * New threads started while this holds aren't listed by GitHub's
	 * GraphQL until it is cleared (listReplies); REST lists them at once.
	 */
	threadUnlisted?: boolean;
	/**
	 * GitHub's merge base of the PR's base branch and a commit (REST
	 * compare, and what a new comment's lines resolve against), by commit;
	 * else git's merge base in the repository.
	 */
	mergeBases?: Record<string, string>;
	/** The REST list of a PR's review comments answers this late. */
	restListDelayMs?: number;
	/** A REST compare (commentLeft's merge base) answers this late. */
	compareDelayMs?: number;
	/** A REST edit of a comment answers only after this many milliseconds (before it lands). */
	editDelayMs?: number;
	/** A REST delete of a comment answers only after this many milliseconds (before it lands). */
	deleteDelayMs?: number;
	/**
	 * Calls of these kinds wait (after their delay) until a test takes the
	 * kind out again (`release`): a gate on the test's cue, not the clock.
	 */
	hold?: HoldOp[];
	/** Held kinds whose new calls go at once; those already held still wait. */
	letThrough?: HoldOp[];
	/**
	 * An edit or a delete GitHub's GraphQL doesn't show for this many
	 * milliseconds after it was made (REST has it at once): the comment's
	 * text before, or the deleted comment, until then.
	 */
	writeUnlistedMs?: number;
	/**
	 * A reply GitHub's GraphQL doesn't list for this many milliseconds after
	 * it was posted (REST has it at once): the lag a write's re-read meets.
	 */
	replyUnlistedMs?: number;
	/**
	 * Replies posted while this holds aren't listed by GitHub's GraphQL
	 * until it is cleared (listReplies): the same lag, on a test's cue
	 * rather than the clock.
	 */
	replyUnlisted?: boolean;
	/**
	 * Fields merged into the REST review comment (`api repos/…/pulls/<n>/comments`)
	 * whose node id is the key; the fake derives the rest from the threads.
	 */
	restEdits?: Record<string, Record<string, unknown>>;
	/**
	 * One read of the base branch's rule fails (verdict.ts ruleOf): GitHub's
	 * HTTP `status` (default 500), or output that isn't JSON (`malformed`).
	 */
	ruleFail?: {
		read: "branch" | "protection" | "rules";
		status?: number;
		malformed?: boolean;
	};
	/** Nodes per GraphQL page (default 100, like gh.ts asks for; REST: 30). */
	pageSize?: number;
	/**
	 * Commits by OID, for `object(oid) { statusCheckRollup }` (as-of mode):
	 * `contexts` null means the commit has no rollup; a missing OID, no commit.
	 */
	commits?: Record<string, { contexts: unknown[] | null }>;
	/**
	 * Review node id → every comment of that review (`{ replyTo }` nodes),
	 * for the pages after its first (`node(id) { ... on PullRequestReview }`).
	 */
	reviewComments?: Record<string, unknown[]>;
	/**
	 * Home's repos, by `owner/repo` (any case): every PR as a GitHub
	 * pullRequest node (homePr builds one). The fake lists them (number and
	 * updatedAt, newest first, `homePageSize` a page) for prFacts.ts's list
	 * query and serves them whole to its details query. Independent of `prs`
	 * (the PR a review opens) and `repoPath`. To make a PR change between
	 * refreshes, rewrite the scenario (bumpHomePr).
	 */
	repos?: Record<string, { prs: HomePrNode[] }>;
	/**
	 * GitHub drops a requested reviewer's request seconds after their
	 * comment, not at once: with this, the author of a review, a reply or
	 * a new thread stays requested for this many more reads of REST
	 * `pulls/<n>` (absent: dropped at once).
	 */
	dropRequestOnComment?: number;
	/** The drops still due (the fake keeps them). */
	requestDrops?: { number: number; login: string; reads: number }[];
	/**
	 * Every hand-off write (REST `requested_reviewers`) the fake took, in
	 * order, as sent (refused ones too): written by the fake, for tests.
	 */
	requestWrites?: {
		method: "POST" | "DELETE";
		number: number;
		reviewers: string[];
		team_reviewers: string[];
	}[];
	/** PRs per page of Home's list query (default 100, like GitHub's). */
	homePageSize?: number;
	/** Home's list and details queries answer this late. */
	homeDelayMs?: number;
	/** Home's list and details queries fail as GitHub's rate limit does. */
	rateLimited?: boolean;
	/**
	 * PRs (by repo, then number) Home's list query leaves out, as if they
	 * slid to an already read page between two pages' reads.
	 */
	homeListSkip?: Record<string, number[]>;
	/** PRs whose details GitHub answers null, with an error (partial data). */
	homeDetailsNull?: Record<string, number[]>;
	/** A details query reading any of these PR numbers fails as a 502 does (no data). */
	homeDetailsFail?: number[];
	/**
	 * The viewer's teams (`org/slug`); null: reading them fails as with a
	 * token missing `read:org`. Absent: no teams.
	 */
	viewerTeams?: string[] | null;
	/**
	 * Repos as GitHub relates them to the viewer, most recently pushed
	 * first; "NONE" is a public repo they have no relation to. The fake's
	 * `viewer { repositories(affiliations, ownerAffiliations) }` answers those
	 * whose relation is in both lists, `viewerReposPageSize` a page (100).
	 */
	viewerRepos?: {
		name: string;
		relation: "OWNER" | "COLLABORATOR" | "ORGANIZATION_MEMBER" | "NONE";
	}[];
	viewerReposPageSize?: number;
	/** The viewer's repo list answers this late. */
	viewerReposDelayMs?: number;
	/** A path: the viewer's repo list answers once it exists (at most a minute). */
	viewerReposHold?: string;
	/** Members of the viewer's orgs, by org: Home's waiting-on suggestions. */
	orgMembers?: Record<string, string[]>;
	/** Orgs of `orgMembers` whose members GitHub refuses (SAML SSO not authorized): `organization: null`. */
	orgMembersForbidden?: string[];
	/** The same refusal with the org there and `membersWithRole: null`. */
	orgMembersForbiddenMembers?: string[];
	/** Orgs whose members read fails as a retry may fix (GitHub's rate limit). */
	orgMembersFlaky?: string[];
	/** Members per page of an org's member list (default 100). */
	orgMembersPageSize?: number;
	/**
	 * Who GitHub's user search finds (logins containing the text); an
	 * `{ login, org: true }` is an organization, which search returns too.
	 */
	githubUsers?: (string | { login: string; org: true })[];
	/** GitHub's user search fails with this as gh's message, or answers late. */
	userSearch?: { fail?: string; delayMs?: number };
	/**
	 * `gh search prs --repo` matches the PRs of `repos` (title words, any
	 * order, case-insensitive), newest activity first. Home never searches
	 * GitHub's repos: `gh search repos` is unsupported.
	 */
	search?: {
		/** The search fails with this as gh's message. */
		fail?: string;
		/** Answers this late. */
		delayMs?: number;
	};
	/**
	 * The repo's merge settings and the viewer's standing on it, for the
	 * merge banner's read (gh.ts MERGE_FACTS_QUERY). Absent: every method
	 * allowed, MERGE the viewer's default, WRITE permission, branches kept
	 * on merge, no merge queue. The PR's own facts come from its `view`:
	 * `state`, `isDraft`, `mergeable`, `mergeStateStatus` (default
	 * BLOCKED: no banner; UNKNOWN is GitHub still computing), `headRefName`, and the fake's own
	 * `isInMergeQueue`, `queuePosition` (default 1) and `headDeleted`.
	 */
	mergeRepo?: {
		mergeCommitAllowed?: boolean;
		squashMergeAllowed?: boolean;
		rebaseMergeAllowed?: boolean;
		viewerDefaultMergeMethod?: "MERGE" | "SQUASH" | "REBASE";
		viewerPermission?: string;
		deleteBranchOnMerge?: boolean;
		/** The base branch requires a merge queue. */
		mergeQueue?: boolean;
		/** How GitHub prefills a squash's title (the fake: the PR's title, #n). */
		squashMergeCommitTitle?: "PR_TITLE" | "COMMIT_OR_PR_TITLE";
		/** A squash's prefilled body: BLANK, PR_BODY, else the commits' list. */
		squashMergeCommitMessage?: "BLANK" | "PR_BODY" | "COMMIT_MESSAGES";
		/**
		 * The base requires conversation resolution: every read says BLOCKED
		 * while one of the PR's review threads is open (its `isResolved`, as
		 * resolving in the fake leaves it), else the view's merge state.
		 */
		requiresConversationResolution?: boolean;
	};
	/**
	 * Every merge write the fake took (written by the fake, for tests), in
	 * order: a merge sets the view's state MERGED (and `headDeleted` with
	 * deleteBranchOnMerge); an enqueue puts it in the queue; a dequeue
	 * takes it out; a branch delete sets `headDeleted`. A merge or enqueue
	 * whose `head` isn't the view's head is refused as GitHub does
	 * ("Head branch was modified"), and one on a PR GitHub wouldn't merge
	 * (not MERGEABLE, or a merge state other than CLEAN, HAS_HOOKS or
	 * UNSTABLE; an enqueue also BEHIND) with "Pull Request is not
	 * mergeable". viewerDidAuthor: the view's author is the gh login. For an
	 * enqueue that
	 * rule mirrors crb's own conservative one, not a verified GitHub
	 * behaviour (GitHub may enqueue a PR it reports BLOCKED, or one whose
	 * checks are pending: unchecked against a real merge queue).
	 */
	mergeWrites?: {
		op: "merge" | "enqueue" | "dequeue" | "deleteRef";
		number: number;
		method?: string;
		head?: string;
		title?: string;
		body?: string;
	}[];
	prs: Record<
		string,
		{
			/**
			 * `gh pr view --json` object; only the requested fields are printed.
			 * The Final Verdict's GraphQL read takes its `state`,
			 * `mergeStateStatus` (default BLOCKED), `reviewDecision` (default
			 * null), `reviewRequests` (each with `asCodeOwner`, default false)
			 * and `statusCheckRollup` (each with `required`, GitHub's
			 * isRequired, default false; checkRun below makes one of a
			 * workflow run) from here too.
			 */
			view: Record<string, unknown>;
			/**
			 * The base branch's review rule (verdict.ts ruleOf), as rulesets
			 * (or, `classic`, branch protection) an admin can read; absent:
			 * protected, the rule hidden (no admin access). All zero: an
			 * unprotected branch.
			 */
			/**
			 * The PR's artifacts on GitHub (REST `pulls/<n>/artifacts`, CAR-575);
			 * absent: the feature is on and there are none (an empty list).
			 */
			artifacts?: FakeArtifacts;
			rule?: {
				approvals: number;
				codeOwners: boolean;
				strict: boolean;
				classic?: boolean;
				/** Every conversation resolved before merging. */
				conversations?: boolean;
				/** The required checks' names. */
				contexts?: string[];
				/** Rulesets' other rules, by GitHub's type (`update`, `required_signatures`…). */
				other?: string[];
			};
			/** Full node lists of each PR connection; the fake pages them. */
			graphql?: {
				/** The description as GitHub renders it (`pullRequest { bodyHTML }`). */
				bodyHTML?: string;
				reviewThreads?: unknown[];
				comments?: unknown[];
				/**
				 * `reviews` nodes; one by the viewer (`user`) in state "PENDING"
				 * makes the fake refuse replies, new threads and verdicts as
				 * GitHub does (422). Each may carry its `commit: { oid }`, `body`,
				 * `id` (default `PRR_<pr>_<index>`), REST `databaseId` (default
				 * 9000 + index) and `url`; a verdict (REST `pulls/<n>/reviews`)
				 * is appended here, and to the timeline; a dismissal (REST
				 * `…/reviews/<id>/dismissals`) turns one DISMISSED. Either,
				 * when it changes what the standing opinions say, sets the
				 * view's `reviewDecision` as GitHub would where that can be
				 * told without the rule's count: CHANGES_REQUESTED, back to
				 * what it was before, or APPROVED to REVIEW_REQUIRED when the
				 * last approval goes; never to APPROVED.
				 */
				reviews?: unknown[];
				/** `commits` nodes: `{ commit: { oid, committedDate, pushedDate } }`. */
				commits?: unknown[];
				/**
				 * `timelineItems` nodes (gh.ts TIMELINE_NODE's shape), GitHub's
				 * order; see timelineCommit etc. below.
				 */
				timelineItems?: unknown[];
				/** `commits { totalCount }` for the timeline (default: its commits). */
				commitCount?: number;
				/**
				 * Review-request events hand-offs wrote (the fake keeps them
				 * here when Home has no node of the PR): Home's details query
				 * reads this PR from `view` and these when `repos` lacks it.
				 */
				attentionRequests?: unknown[];
			};
		}
	>;
}

/**
 * Writes the scenario as JSON into `dir` and returns its path for
 * `$CRB_FAKE_GH`. Every write of the file is atomic (writeFileAtomic): gh
 * processes read it whole at any moment, and must never see it half-written.
 * A `hold` (and `letThrough`) already in the file stays unless `s` has its
 * own: a gate opens only on release(), never because the scenario was
 * rewritten (moveHead).
 */
export function writeScenario(dir: string, s: Scenario): string {
	const path = join(dir, "fake-gh-scenario.json");
	const before = existsSync(path)
		? (JSON.parse(readFileSync(path, "utf8")) as Scenario)
		: undefined;
	const next = { ...s };
	if (before?.hold?.length && !("hold" in s)) next.hold = before.hold;
	if (before?.letThrough?.length && !("letThrough" in s)) {
		next.letThrough = before.letThrough;
	}
	writeFileAtomic(path, JSON.stringify(next, null, "\t"));
	return path;
}

/**
 * A router file for `$CRB_FAKE_GH` (route.mjs): one server's gh calls, of
 * many tests in turn, each to its own test's scenario and log by repo.
 * Paths relative to the router's directory.
 */
export interface FakeGhRouter {
	router: 1;
	/** The test running now; absent between tests (every call a stray). */
	current?: {
		test: string;
		/** Its scenario file (writeScenario's path). */
		scenario: string;
		/** Its gh log (what `$CRB_FAKE_GH_LOG` is to a plain scenario). */
		log?: string;
		/** Its repos (owner/repo), besides its scenario's own names. */
		repos?: string[];
	};
	/** Repos of tests that ended, with their titles: a call for one is a stray. */
	finished?: Record<string, string>;
	/** Where strays are logged; `$CRB_FAKE_GH_LOG` by default. */
	strays?: string;
}

/** Writes a router file to `path`, atomically, as gh calls read it at any moment. */
export function writeRouter(path: string, router: FakeGhRouter): string {
	writeFileAtomic(path, JSON.stringify(router, null, "\t"));
	return path;
}

/** A `gh pr view` object: the synthetic fixture plus what fetchPrMeta reads. */
export function prView(
	partial: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		...prViewFixture,
		headRefOid: "0".repeat(40),
		headRepository: { name: "widget" },
		headRepositoryOwner: { login: "acme" },
		...partial,
	};
}

/** A review comment with its text, as the aliased `first` query returns it. */
export interface CommentNode {
	author: { login: string; __typename: string; avatarUrl?: string };
	/** The markdown (suggested changes are read from it). */
	body?: string;
	bodyText: string;
	bodyHTML: string;
	/** When it was written (also while its review was pending). */
	createdAt: string;
	/** When its review was submitted; null while pending (or unknown). */
	publishedAt?: string | null;
	/** "PENDING" in the viewer's unsubmitted review, else "SUBMITTED". */
	state?: "PENDING" | "SUBMITTED";
	/** GitHub's diff hunk ending at the commented line; "" for a file comment. */
	diffHunk?: string;
	/** The commit the comment was written on. */
	originalCommit?: { oid: string };
	/** When its text was last edited; none or null, never. */
	lastEditedAt?: string | null;
	/**
	 * Whether the viewer may edit or delete it (the fake's default: their
	 * own comments, as GitHub's for a writer).
	 */
	viewerCanUpdate?: boolean;
	viewerCanDelete?: boolean;
}

/** A review comment's times, as gh.ts queries them (COMMENT_TIMES). */
type CommentTimes = Pick<CommentNode, "createdAt" | "publishedAt" | "state">;

const timesOf = (c: CommentNode): CommentTimes => ({
	createdAt: c.createdAt,
	...("publishedAt" in c ? { publishedAt: c.publishedAt } : {}),
	...(c.state ? { state: c.state } : {}),
});

/** A reviewThreads node, as gh.ts queries it. */
export interface ThreadNode {
	isResolved: boolean;
	/**
	 * What the viewer may do (gh.ts THREAD_FIELDS). The fake's defaults are
	 * GitHub's for a writer: reply, and resolve an open thread or unresolve a
	 * resolved one.
	 */
	viewerCanReply?: boolean;
	viewerCanResolve?: boolean;
	viewerCanUnresolve?: boolean;
	/** "LINE" or "FILE"; missing in older fixtures (taken from the line). */
	subjectType?: string;
	isOutdated: boolean;
	path: string;
	line: number | null;
	originalLine: number | null;
	startLine?: number | null;
	originalStartLine: number | null;
	diffSide: string;
	startDiffSide: string | null;
	first: { nodes: CommentNode[] };
	latest: { nodes: ({ author?: CommentNode["author"] } & CommentTimes)[] };
	comments: {
		totalCount: number;
		/**
		 * Every comment, opener first: authors and times (the summary), and
		 * their text (the fake serves it only to a query by id).
		 */
		nodes: ({ author: CommentNode["author"] } & CommentTimes &
			Partial<
				Pick<
					CommentNode,
					| "body"
					| "bodyText"
					| "bodyHTML"
					| "lastEditedAt"
					| "viewerCanUpdate"
					| "viewerCanDelete"
				>
			>)[];
	};
}

/**
 * A reviewThreads node shaped like the synthetic fixture's first thread.
 * `comments` (opener first) fills the aliased `first` comment (with the
 * opener's diff hunk, if any), the aliased `latest` one and the list of
 * every comment (its text kept for the fake's read by id). A `line`
 * without an `originalLine` is taken as both.
 */
export function reviewThread(
	partial: Partial<Omit<ThreadNode, "first" | "comments">> = {},
	comments?: CommentNode[],
): ThreadNode {
	const base: ThreadNode | undefined = threadsFixture[0];
	if (!base) throw new Error("review-threads.json is empty");
	const opener = comments?.[0];
	const last = comments?.at(-1);
	return {
		...base,
		...partial,
		...("line" in partial && !("originalLine" in partial)
			? { originalLine: partial.line ?? null }
			: {}),
		...(comments && opener && last
			? {
					first: { nodes: [{ ...opener, diffHunk: opener.diffHunk ?? "" }] },
					latest: { nodes: [{ author: last.author, ...timesOf(last) }] },
					comments: {
						totalCount: comments.length,
						nodes: comments.map((c) => ({
							author: c.author,
							...timesOf(c),
							...(c.body === undefined ? {} : { body: c.body }),
							bodyText: c.bodyText,
							bodyHTML: c.bodyHTML,
							...(c.lastEditedAt === undefined
								? {}
								: { lastEditedAt: c.lastEditedAt }),
							...(c.viewerCanUpdate === undefined
								? {}
								: { viewerCanUpdate: c.viewerCanUpdate }),
							...(c.viewerCanDelete === undefined
								? {}
								: { viewerCanDelete: c.viewerCanDelete }),
						})),
					},
				}
			: {}),
	};
}

/** GitHub's rendering of the synthetic fixture's description. */
export const FIXTURE_BODY_HTML =
	'<p dir="auto">Caches widgets.</p>\n<p dir="auto">Fixes a slow path.</p>';

/**
 * A CheckRun of a workflow run, as GitHub lists every run of a check:
 * `run` numbers the workflow run, `workflow` names its workflow, `id`
 * grows with each check made. `conclusion` null: still running.
 */
export function checkRun(c: {
	id: number;
	name: string;
	conclusion: string | null;
	startedAt: string;
	completedAt?: string;
	run: number;
	workflow: number;
	event?: string;
	required?: boolean;
}) {
	return {
		__typename: "CheckRun",
		databaseId: c.id,
		name: c.name,
		status: c.conclusion === null ? "IN_PROGRESS" : "COMPLETED",
		conclusion: c.conclusion,
		detailsUrl: `https://ci.example/${c.name}/${c.id}`,
		startedAt: c.startedAt,
		completedAt: c.conclusion === null ? null : (c.completedAt ?? c.startedAt),
		required: c.required ?? true,
		checkSuite: {
			workflowRun: {
				databaseId: c.run,
				event: c.event ?? "pull_request",
				workflow: { databaseId: c.workflow },
			},
		},
	};
}

/**
 * This repo's PR #507 as GitHub listed its head's checks (2026-12-31):
 * release-gate cancelled, then failed; release-note cancelled, then passed.
 */
export const RUN_AGAIN = [
	checkRun({
		id: 163386051132,
		name: "release-gate",
		conclusion: "FAILURE",
		startedAt: "2026-12-30T15:56:43Z",
		completedAt: "2026-12-30T15:56:49Z",
		run: 52750968916,
		workflow: 420053311,
	}),
	checkRun({
		id: 163267526699,
		name: "release-gate",
		conclusion: "CANCELLED",
		startedAt: "2026-12-30T12:34:21Z",
		completedAt: "2026-12-30T12:34:22Z",
		run: 52750966888,
		workflow: 420053311,
	}),
	checkRun({
		id: 163267523367,
		name: "release-note",
		conclusion: "CANCELLED",
		startedAt: "2026-12-30T12:34:20Z",
		completedAt: "2026-12-30T12:34:22Z",
		run: 52750965802,
		workflow: 422823073,
		event: "pull_request_target",
	}),
	checkRun({
		id: 163267544834,
		name: "release-note",
		conclusion: "SUCCESS",
		startedAt: "2026-12-30T12:35:49Z",
		completedAt: "2026-12-30T12:36:13Z",
		run: 52750969053,
		workflow: 422823073,
		event: "pull_request_target",
	}),
];

/**
 * A review comment node: `text` is the plain text, `html` GitHub's rendering
 * (defaults to `text` in one paragraph).
 */
export function threadComment(c: {
	login: string;
	bot?: boolean;
	/** Their avatar (GitHub's avatarUrl); none given, none listed. */
	avatarUrl?: string;
	text: string;
	html?: string;
	/** When it was written. */
	createdAt?: string;
	/**
	 * When its review was submitted (default: when written); null, not
	 * reported. GitHub dates what others saw by it.
	 */
	publishedAt?: string | null;
	/** In the viewer's unsubmitted review: no publishedAt. */
	pending?: boolean;
	diffHunk?: string;
	/** The commit it was written on (GitHub's originalCommit). */
	commit?: string;
	/** The markdown, when it differs from `text`. */
	body?: string;
	/** When its text was last edited (GitHub's lastEditedAt). */
	editedAt?: string;
}): CommentNode {
	const escaped = c.text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
	return {
		author: {
			login: c.login,
			__typename: c.bot ? "Bot" : "User",
			...(c.avatarUrl === undefined ? {} : { avatarUrl: c.avatarUrl }),
		},
		body: c.body ?? c.text,
		bodyText: c.text,
		bodyHTML: c.html ?? `<p dir="auto">${escaped}</p>`,
		createdAt: c.createdAt ?? "2026-01-03T09:00:00Z",
		publishedAt: c.pending
			? null
			: c.publishedAt === undefined
				? (c.createdAt ?? "2026-01-03T09:00:00Z")
				: c.publishedAt,
		state: c.pending ? "PENDING" : "SUBMITTED",
		...(c.diffHunk === undefined ? {} : { diffHunk: c.diffHunk }),
		...(c.commit === undefined ? {} : { originalCommit: { oid: c.commit } }),
		...(c.editedAt === undefined ? {} : { lastEditedAt: c.editedAt }),
	};
}

/**
 * Hazards of the gate, for test authors:
 * - release() and letThrough() rewrite the scenario file. A gh write that
 *   isn't held (a reply, a resolve) saves the whole scenario it read at its
 *   start; landing after the test's edit, it puts the old `hold` back. Don't
 *   release while an unheld write is still out; wait for it first.
 * - A held write saves, once released, the scenario it read at its start
 *   (only `hold` is refreshed): test edits made while it was held, other
 *   than release(), are lost. Edit the scenario before the write starts or
 *   after it answers.
 *
 * The calls `hold` can stop, each where its `…DelayMs` waits: `comments`
 * and `threadContent` are reads of threads' comments, `threads` their
 * summaries, `thread` one thread's summary by id (a write's re-read),
 * `restList` the REST review comments, `comment` a new thread's REST
 * comment, `verdict` a verdict's REST review, `dismiss` a review's REST
 * dismissal, `home` Home's PR list and details queries (a refresh),
 * `home:<owner/repo>` (lowercased) those of that one repo only,
 * `homePr:<number>` a details query that reads that PR (one batch), `clone`
 * a `gh repo clone` (crb's first clone of a repo), `teams` the viewer's
 * orgs and teams (Home's teams list, the waiting-on suggestions' orgs).
 */
export type HoldOp =
	| "home"
	| "clone"
	| "teams"
	| `home:${string}`
	| `homePr:${number}`
	| "prView"
	| "threads"
	| "thread"
	| "threadContent"
	| "comments"
	| "timeline"
	| "restList"
	| "compare"
	| "reply"
	| "comment"
	| "edit"
	| "delete"
	| "verdict"
	| "dismiss"
	| "requested_reviewers"
	/** A PR's artifacts: the REST list and each artifact's versions (CAR-575). */
	| "artifacts"
	/** A PUT of a PR artifact's version (CAR-613), before it lands. */
	| "artifact-push"
	/** REST `pulls/<n>` (a hand-off's or keepRequest's read of the requests). */
	| "pull"
	/** The merge banner's read (gh.ts MERGE_FACTS_QUERY). */
	| "mergeFacts"
	/** A merge write: merge, enqueue, dequeue or a branch delete. */
	| "merge";

/** Lets the held calls of kind `op` go (the scenario file at `path`, its writes kept). */
export function release(path: string, op: HoldOp): void {
	const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
	s.hold = s.hold?.filter((o) => o !== op);
	s.letThrough = s.letThrough?.filter((o) => o !== op);
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
}

/**
 * New calls of kind `op` go at once, while those already held keep waiting
 * for release(): a later call overtakes an earlier one, on the test's cue.
 */
export function letThrough(path: string, op: HoldOp): void {
	const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
	s.letThrough = [...(s.letThrough ?? []), op];
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
}

/**
 * GitHub's GraphQL catches up: replies posted under `replyUnlisted`, and
 * threads started under `threadUnlisted`, are listed from now on (the
 * scenario file at `path`, its writes kept).
 */
export function listReplies(path: string): void {
	const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
	s.replyUnlisted = false;
	s.threadUnlisted = false;
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
}

/**
 * Edits a comment in the scenario file at `path` as if someone did on
 * GitHub (its UI, another tab): the next read sees `body`, edited now.
 * `thread` is its index in PR `pr`'s reviewThreads, `comment` its
 * position there (0: the opener).
 */
export function editElsewhere(
	path: string,
	at: { pr: number | string; thread: number; comment: number },
	body: string,
): void {
	const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
	const t = s.prs[String(at.pr)]?.graphql?.reviewThreads?.[at.thread] as
		| Partial<ThreadNode>
		| undefined;
	const listed = t?.comments?.nodes?.[at.comment];
	if (!t || (!listed && at.comment !== 0)) {
		throw new Error(`No comment ${at.comment} in thread ${at.thread}`);
	}
	const text = {
		body,
		bodyText: body,
		bodyHTML: `<p dir="auto">${body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p>`,
		lastEditedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
	};
	if (listed) Object.assign(listed, text);
	const opener = t.first?.nodes?.[0];
	if (at.comment === 0 && opener) Object.assign(opener, text);
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
}

/**
 * A "suggested change" block as GitHub's bodyHTML draws one (its structure
 * and classes, synthetic text): `removed` lines as deletions, `added` as
 * additions, each cell's text escaped.
 */
export function suggestionHtml(removed: string[], added: string[]): string {
	const esc = (t: string) =>
		t.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
	const row = (kind: "deletion" | "addition", text: string, n: number) =>
		`<tr class="border-0"><td class="blob-num blob-num-${kind} text-right border-0 px-2 py-1 lh-default" data-line-number="${n}"></td><td class="border-0 px-2 py-1 blob-code-inner blob-code-${kind} js-blob-code-${kind} blob-code-marker-${kind}">${esc(text)}</td></tr>`;
	return `<div class="my-2 border rounded-2 js-suggested-changes-blob diff-view js-check-hidden-unicode" id="">
    <div class="f6 p-2 lh-condensed border-bottom d-flex"><div class="flex-auto flex-items-center color-fg-muted">
        Suggested change
      </div></div>
    <div itemprop="text" class="blob-wrapper data file rounded-0"><table class="d-table tab-size mb-0 width-full" data-paste-markdown-skip=""><tbody>${removed.map((t, i) => row("deletion", t, i + 1)).join("")}${added.map((t, i) => row("addition", t, i + 1)).join("")}</tbody></table></div>
    <div class="js-apply-changes"></div>
  </div>`;
}

const actorNode = (login: string, bot = false) => ({
	login,
	__typename: bot ? "Bot" : "User",
	avatarUrl: "",
});

/** A timeline commit (PullRequestCommit) by `login`. */
export function timelineCommit(c: {
	login: string;
	at: string;
	oid: string;
	headline?: string;
}): unknown {
	return {
		__typename: "PullRequestCommit",
		url: `https://github.com/acme/widget/pull/1/commits/${c.oid}`,
		commit: {
			oid: c.oid,
			messageHeadline: c.headline ?? `Commit ${c.oid.slice(0, 7)}`,
			committedDate: c.at,
			pushedDate: null,
			author: { name: c.login, user: actorNode(c.login) },
		},
	};
}

/** A timeline review (PullRequestReview) with its review comments. */
export function timelineReview(r: {
	login: string;
	bot?: boolean;
	at: string;
	state?: string;
	text?: string;
	comments?: {
		id: string;
		path: string;
		line: number | null;
		/** When it was written (default: when the review was submitted). */
		at?: string;
		/** When it was published (default: the review's time); null, not reported. */
		publishedAt?: string | null;
		text: string;
		replyTo?: string;
	}[];
	/** `comments.totalCount`, when more than listed. */
	totalComments?: number;
}): unknown {
	const comments = r.comments ?? [];
	return {
		__typename: "PullRequestReview",
		author: actorNode(r.login, r.bot),
		state: r.state ?? "COMMENTED",
		submittedAt: r.at,
		bodyText: r.text ?? "",
		url: "https://github.com/acme/widget/pull/1#pullrequestreview-1",
		comments: {
			totalCount: r.totalComments ?? comments.length,
			nodes: comments.map((c) => ({
				id: c.id,
				path: c.path,
				line: c.line,
				originalLine: c.line,
				createdAt: c.at ?? r.at,
				publishedAt: c.publishedAt === undefined ? r.at : c.publishedAt,
				state: "SUBMITTED",
				bodyText: c.text,
				url: `https://github.com/acme/widget/pull/1#discussion_${c.id}`,
				replyTo: c.replyTo ? { id: c.replyTo } : null,
			})),
		},
	};
}

/** A conversation comment (IssueComment). */
export function timelineComment(c: {
	login: string;
	bot?: boolean;
	at: string;
	text: string;
}): unknown {
	return {
		__typename: "IssueComment",
		author: actorNode(c.login, c.bot),
		createdAt: c.at,
		bodyText: c.text,
		url: "https://github.com/acme/widget/pull/1#issuecomment-1",
	};
}

/** A history event: force-push, base change, ready, draft, merged, closed, reopened. */
export function timelineFact(
	kind:
		| "HeadRefForcePushedEvent"
		| "BaseRefChangedEvent"
		| "ReadyForReviewEvent"
		| "ConvertToDraftEvent"
		| "MergedEvent"
		| "ClosedEvent"
		| "ReopenedEvent",
	e: { login: string; at: string } & Record<string, unknown>,
): unknown {
	const { login, at, ...rest } = e;
	return {
		__typename: kind,
		actor: actorNode(login),
		createdAt: at,
		...rest,
	};
}

/** A PR as Home's GraphQL queries read it (prFacts.ts PR_FIELDS). */
export interface HomePrNode {
	number: number;
	title: string;
	url: string;
	isDraft: boolean;
	state: "OPEN" | "MERGED" | "CLOSED";
	createdAt: string;
	updatedAt: string;
	closedAt: string | null;
	mergedAt: string | null;
	headRefOid: string;
	author: { login: string; avatarUrl: string } | null;
	reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
	reviewRequests: { nodes: { requestedReviewer: Record<string, unknown> }[] };
	latestReviews: {
		nodes: {
			author: { login: string; avatarUrl: string };
			state: string;
			submittedAt: string;
		}[];
	};
	reviewThreads: { totalCount: number; nodes: { isResolved: boolean }[] };
	commits: {
		nodes: {
			commit: {
				committedDate: string;
				statusCheckRollup: { state: string } | null;
			};
		}[];
	};
	timelineItems: { nodes: Record<string, unknown>[] };
	/** Review-request events (prFacts.ts PR_FIELDS' `attentionRequests`). */
	attentionRequests: { nodes: unknown[] };
	/** Reviews, with their bodies (PR_FIELDS' `attentionReviews`). */
	attentionReviews: { nodes: unknown[] };
}

const avatar = (login: string) => `https://avatars.example/${login}`;

/**
 * A Home PR node from the facts a test cares about. Activity (`reviews`,
 * `comments`, `commits`) goes into the timeline, reviews also into
 * latestReviews (the latest per login); `updatedAt` defaults to the
 * latest of them, else `created`.
 */
export function homePr(p: {
	repo: string;
	number: number;
	title?: string;
	author: string;
	draft?: boolean;
	state?: "OPEN" | "MERGED" | "CLOSED";
	/** When it was merged or closed. */
	closedAt?: string;
	updatedAt?: string;
	created?: string;
	/** Logins, or `org/slug` for a team. */
	requested?: string[];
	/**
	 * `bot`: the author is a GitHub App (`__typename` Bot); `body`: the
	 * review's summary (default none).
	 */
	reviews?: {
		login: string;
		state?: string;
		at: string;
		bot?: boolean;
		body?: string;
	}[];
	/**
	 * Review requests made (or, `removed`, withdrawn) for `who` (a login, or
	 * `org/slug` with `team`) by `by` (a GitHub App with `byBot`), in the
	 * attention timeline only: `requested` stays what GitHub lists now.
	 * Absent: each of `requested` was asked by the author, before anything
	 * else on the PR (GitHub's timeline has an event per pending request);
	 * `[]` models a request older than the window.
	 */
	requestEvents?: {
		who: string;
		by: string;
		at: string;
		removed?: boolean;
		team?: boolean;
		byBot?: boolean;
	}[];
	comments?: { login: string; at: string }[];
	commits?: { login?: string; at: string }[];
	checks?: "SUCCESS" | "FAILURE" | "PENDING" | null;
	decision?: "APPROVED" | "CHANGES_REQUESTED" | null;
	threads?: { resolved?: number; unresolved?: number };
	/** The head commit (default: one per number). */
	head?: string;
}): HomePrNode {
	const state = p.state ?? "OPEN";
	const times = [
		...(p.reviews ?? []).map((r) => r.at),
		...(p.comments ?? []).map((c) => c.at),
		...(p.commits ?? []).map((c) => c.at),
		...(p.closedAt ? [p.closedAt] : []),
	].sort();
	const updatedAt =
		p.updatedAt ?? times.at(-1) ?? p.created ?? "2026-10-01T00:00:00Z";
	const person = (login: string) => ({ login, avatarUrl: avatar(login) });
	const reviewer = (r: { login: string; bot?: boolean }) => ({
		__typename: r.bot ? "Bot" : "User",
		...person(r.login),
	});
	const latest = new Map<
		string,
		{ login: string; state: string; at: string; bot?: boolean }
	>();
	for (const r of [...(p.reviews ?? [])].sort((a, b) =>
		a.at.localeCompare(b.at),
	)) {
		latest.set(r.login.toLowerCase(), { ...r, state: r.state ?? "COMMENTED" });
	}
	const timeline = [
		...(p.commits ?? []).map((c) => ({
			at: c.at,
			node: {
				__typename: "PullRequestCommit",
				commit: {
					committedDate: c.at,
					author: { user: c.login ? person(c.login) : null },
				},
			},
		})),
		...(p.comments ?? []).map((c) => ({
			at: c.at,
			node: {
				__typename: "IssueComment",
				createdAt: c.at,
				author: person(c.login),
			},
		})),
		...(p.reviews ?? []).map((r) => ({
			at: r.at,
			node: {
				__typename: "PullRequestReview",
				submittedAt: r.at,
				state: r.state ?? "COMMENTED",
				author: reviewer(r),
			},
		})),
	].sort((a, b) => a.at.localeCompare(b.at));
	const requestedReviewer = (who: string, team?: boolean) => {
		const [org, slug] = who.split("/");
		return team
			? { __typename: "Team", slug, organization: { login: org } }
			: { __typename: "User", login: who };
	};
	const first =
		[p.created, ...times, p.updatedAt]
			.filter((t): t is string => !!t)
			.sort()[0] ?? "2026-10-01T00:00:00Z";
	const requestEvents =
		p.requestEvents ??
		(p.requested ?? []).map((who) => {
			// After their last review, if they reviewed: GitHub lists a
			// reviewer again only once re-requested.
			const last = (p.reviews ?? [])
				.filter((r) => r.login.toLowerCase() === who.toLowerCase())
				.map((r) => r.at)
				.sort()
				.at(-1);
			const at = last
				? new Date(
						Math.max(Date.parse(first), Date.parse(last) + 1000),
					).toISOString()
				: first;
			return { who, by: p.author, at, team: who.includes("/") };
		});
	const byTime = <T extends { at: string }>(list: T[]) =>
		[...list].sort((a, b) => a.at.localeCompare(b.at));
	const requestNodes = byTime(requestEvents).map((e) => ({
		__typename:
			"removed" in e && e.removed
				? "ReviewRequestRemovedEvent"
				: "ReviewRequestedEvent",
		createdAt: e.at,
		actor: {
			__typename: "byBot" in e && e.byBot ? "Bot" : "User",
			login: e.by,
		},
		requestedReviewer: requestedReviewer(e.who, e.team),
	}));
	const reviewNodes = byTime(p.reviews ?? []).map((r) => ({
		__typename: "PullRequestReview",
		submittedAt: r.at,
		state: r.state ?? "COMMENTED",
		body: r.body ?? "",
		author: { __typename: r.bot ? "Bot" : "User", login: r.login },
	}));
	const lastCommit = [...(p.commits ?? [])]
		.sort((a, b) => a.at.localeCompare(b.at))
		.at(-1);
	const [owner = "", name = ""] = p.repo.split("/");
	return {
		number: p.number,
		title: p.title ?? `PR ${p.number}`,
		url: `https://github.com/${owner}/${name}/pull/${p.number}`,
		isDraft: p.draft ?? false,
		state,
		createdAt: p.created ?? first,
		updatedAt,
		closedAt: state === "OPEN" ? null : (p.closedAt ?? updatedAt),
		mergedAt: state === "MERGED" ? (p.closedAt ?? updatedAt) : null,
		headRefOid: p.head ?? p.number.toString(16).padStart(40, "0"),
		author: person(p.author),
		reviewDecision: p.decision ?? null,
		reviewRequests: {
			nodes: (p.requested ?? []).map((r) => {
				const [org, slug] = r.split("/");
				return {
					requestedReviewer: slug
						? {
								__typename: "Team",
								slug,
								organization: { login: org },
								avatarUrl: avatar(r),
							}
						: { __typename: "User", ...person(r) },
				};
			}),
		},
		latestReviews: {
			nodes: [...latest.values()].map((r) => ({
				author: reviewer(r),
				state: r.state,
				submittedAt: r.at,
			})),
		},
		reviewThreads: {
			totalCount: (p.threads?.resolved ?? 0) + (p.threads?.unresolved ?? 0),
			nodes: [
				...Array.from({ length: p.threads?.resolved ?? 0 }, () => ({
					isResolved: true,
				})),
				...Array.from({ length: p.threads?.unresolved ?? 0 }, () => ({
					isResolved: false,
				})),
			],
		},
		commits: {
			nodes: lastCommit
				? [
						{
							commit: {
								committedDate: lastCommit.at,
								statusCheckRollup: p.checks ? { state: p.checks } : null,
							},
						},
					]
				: [],
		},
		timelineItems: { nodes: timeline.slice(-30).map((t) => t.node) },
		// prFacts.ts ATTENTION_WINDOW, each window its own.
		attentionRequests: { nodes: requestNodes.slice(-50) },
		attentionReviews: { nodes: reviewNodes.slice(-50) },
	};
}

/**
 * Activity on a Home PR between refreshes: its updatedAt moves to `at`,
 * and with `by`, that login's comment at `at` joins its timeline. Writes
 * the scenario at `path` (as $CRB_FAKE_GH) back.
 */
export function bumpHomePr(
	path: string,
	repo: string,
	number: number,
	at: string,
	by?: string,
): void {
	const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
	const key = Object.keys(s.repos ?? {}).find(
		(k) => k.toLowerCase() === repo.toLowerCase(),
	);
	const pr = key
		? s.repos?.[key]?.prs.find((p) => p.number === number)
		: undefined;
	if (!pr) throw new Error(`No Home PR ${repo}#${number} in the scenario`);
	pr.updatedAt = at;
	if (by) {
		pr.timelineItems.nodes.push({
			__typename: "IssueComment",
			createdAt: at,
			author: { login: by, avatarUrl: avatar(by) },
		});
	}
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
}
