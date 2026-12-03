import type { Person } from "../../shared/home.js";
import { phase } from "../activity.js";
import { GhError } from "../errors.js";
import { runGh } from "../gh.js";
import type { AttentionEvent, PrFacts, ReviewState } from "./facts.js";

/**
 * GitHub's facts about PRs for Home. A refresh of a repo lists its open PRs
 * and those closed recently cheaply (number and updatedAt, 100 a page), then
 * reads the full facts only of PRs it doesn't know at that updatedAt, 20 by
 * alias per query: a full page of 100 PRs with every field took over
 * GitHub's 10 s limit (HTTP 502) on a busy repo, and a quiet repo then costs
 * one point per refresh. Costs measured in the brief B report.
 */

const PERSON = "login avatarUrl(size: 40)";

/**
 * Review-request events and reviews read for the attention set (CAR-47):
 * the last this many of each, in two windows, so thread replies (each a
 * summary-less review) never push a request out. A pending request older
 * than that still holds (the fold seeds it from reviewRequests). A 20-PR
 * details batch cost 1 point on GitHub with and without them (CAR-47 brief
 * 01 report); `latestOpinionatedReviews` beside them made it 2, so opinions
 * come from the reviews window and latestReviews instead.
 */
export const ATTENTION_WINDOW = 50;
const REQUESTED =
	"requestedReviewer { __typename ... on User { login } ... on Mannequin { login } ... on Team { slug organization { login } } }";

/** The fields of one PR node (PR_NODE in test/fake-gh/scenario.ts serves them). */
const PR_FIELDS = `number title url isDraft state updatedAt closedAt mergedAt headRefOid
author { ${PERSON} }
reviewDecision
reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { ${PERSON} } ... on Mannequin { ${PERSON} } ... on Team { slug organization { login } avatarUrl(size: 40) } } } }
latestReviews(first: 30) { nodes { author { __typename ${PERSON} } state submittedAt } }
reviewThreads(first: 100) { totalCount nodes { isResolved } }
commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
timelineItems(last: 30, itemTypes: [PULL_REQUEST_COMMIT, ISSUE_COMMENT, PULL_REQUEST_REVIEW]) { nodes { __typename ... on PullRequestCommit { commit { committedDate author { user { ${PERSON} } } } } ... on IssueComment { createdAt author { ${PERSON} } } ... on PullRequestReview { submittedAt state author { __typename ${PERSON} } } } }
attentionRequests: timelineItems(last: ${ATTENTION_WINDOW}, itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT]) { nodes { __typename ... on ReviewRequestedEvent { createdAt actor { __typename login } ${REQUESTED} } ... on ReviewRequestRemovedEvent { createdAt actor { __typename login } ${REQUESTED} } } }
attentionReviews: timelineItems(last: ${ATTENTION_WINDOW}, itemTypes: [PULL_REQUEST_REVIEW]) { nodes { __typename ... on PullRequestReview { submittedAt state body author { __typename login } } } }`;

/** One query's worth of a repo's PR list: number and updatedAt only. */
const LIST_QUERY = `query($owner: String!, $name: String!, $openCursor: String, $closedCursor: String, $withOpen: Boolean!, $withClosed: Boolean!) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    open: pullRequests(states: OPEN, first: 100, after: $openCursor, orderBy: { field: UPDATED_AT, direction: DESC }) @include(if: $withOpen) {
      pageInfo { hasNextPage endCursor }
      nodes { number updatedAt }
    }
    closed: pullRequests(states: [MERGED, CLOSED], first: 50, after: $closedCursor, orderBy: { field: UPDATED_AT, direction: DESC }) @include(if: $withClosed) {
      pageInfo { hasNextPage endCursor }
      nodes { number updatedAt closedAt mergedAt }
    }
  }
}`;

/** PRs whose full facts one query reads (20 took about 4 s on GitHub). */
export const DETAILS_BATCH = 20;
/**
 * A progressive read's first query (onProgress): smaller, so the newest
 * rows land first and soonest. 20 took 2-5 s on GitHub, most of it per
 * PR; 10 is about a screen of rows in about half that, and costs at most
 * one more query per read (245 PRs: 13 queries either way).
 */
export const FIRST_BATCH = 10;
/** Detail queries in flight at once. */
const DETAILS_PARALLEL = 3;
/** List pages per repo at most (10,000 open PRs). */
const MAX_PAGES = 100;
/**
 * Known facts older than this are read again even if updatedAt didn't move:
 * checks finishing or re-running don't touch a PR's updatedAt.
 */
export const DETAILS_MAX_AGE_MS = 2 * 3_600_000;
/** How much of DETAILS_MAX_AGE_MS a PR's own max age may fall short by. */
const DETAILS_SPREAD = 0.25;
/**
 * PR `number`'s own max age in a repo read: from 3/4 of DETAILS_MAX_AGE_MS
 * to all of it, spread by the number (a multiplicative hash), so a repo's
 * facts read together expire over half an hour, a batch a read, never all
 * at once (CAR-415). Their next reads stay spread: each restarts its own
 * clock.
 */
export function detailsMaxAge(number: number): number {
	const spread = (Math.imul(number, 0x9e3779b1) >>> 0) / 2 ** 32;
	return DETAILS_MAX_AGE_MS * (1 - spread * DETAILS_SPREAD);
}
/** Clock skew allowed between GitHub's updatedAt and ours when listing since a moment. */
const LIST_MARGIN_MS = 5 * 60_000;
/** What a refresh of one repo cost, from GraphQL's `rateLimit`. */
export interface RefreshCost {
	calls: number;
	points: number;
	remaining: number | null;
	resetAt: string | null;
}

type Obj = Record<string, unknown>;
const rec = (v: unknown): Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {};
const list = (v: unknown): unknown[] => {
	const nodes = rec(v).nodes;
	return Array.isArray(nodes) ? nodes : [];
};
const str = (v: unknown): string | null =>
	typeof v === "string" && v.length > 0 ? v : null;

function person(v: unknown): Person | null {
	const login = str(rec(v).login);
	if (!login) return null;
	return { login, avatarUrl: str(rec(v).avatarUrl) ?? "" };
}

const CHECKS: Record<string, PrFacts["checks"]> = {
	SUCCESS: "passing",
	FAILURE: "failing",
	ERROR: "failing",
	PENDING: "running",
	EXPECTED: "running",
};

const later = (a: string | undefined, b: string) =>
	a === undefined || Date.parse(b) > Date.parse(a) ? b : a;

/**
 * One PR node as facts; null when it lacks what a row needs. Untrusted:
 * every field is checked, odd ones read as absent.
 */
export function mapPrNode(
	owner: string,
	repo: string,
	raw: unknown,
): PrFacts | null {
	const n = rec(raw);
	const number = n.number;
	const updatedAt = str(n.updatedAt);
	if (!Number.isSafeInteger(number) || (number as number) < 1 || !updatedAt) {
		return null;
	}
	// A deleted account has no author: GitHub's "ghost".
	const author = person(n.author) ?? { login: "ghost", avatarUrl: "" };
	const people: Record<string, Person> = {};
	const meet = (p: Person | null) => {
		if (p && !people[p.login.toLowerCase()]) people[p.login.toLowerCase()] = p;
		return p;
	};
	meet(author);
	const isAuthor = (login: string) =>
		login.toLowerCase() === author.login.toLowerCase();

	const users: string[] = [];
	const teams: string[] = [];
	for (const r of list(n.reviewRequests)) {
		const who = rec(rec(r).requestedReviewer);
		if (who.__typename === "Team") {
			const org = str(rec(who.organization).login);
			const slug = str(who.slug);
			if (!org || !slug) continue;
			const name = `${org}/${slug}`;
			teams.push(name);
			people[name.toLowerCase()] ??= {
				login: name,
				avatarUrl: str(who.avatarUrl) ?? "",
			};
		} else {
			const p = meet(person(who));
			if (p) users.push(p.login);
		}
	}

	const lastActivity: Record<string, string> = {};
	const acted = (p: Person | null, at: unknown) => {
		const when = str(at);
		if (!p || !when || !Number.isFinite(Date.parse(when))) return;
		const key = p.login.toLowerCase();
		lastActivity[key] = later(lastActivity[key], when);
	};
	const reviewers: string[] = [];
	const bots: string[] = [];
	/** Each reviewer's latest opinion, for a decision GitHub doesn't give. */
	const opinions = new Set<string>();
	const addReviewer = (p: Person | null, state: unknown, who: unknown) => {
		// A pending review is visible to its author only, never activity.
		if (!p || state === "PENDING" || isAuthor(p.login)) return;
		if (reviewers.some((r) => r.toLowerCase() === p.login.toLowerCase())) {
			return;
		}
		reviewers.push(p.login);
		if (rec(who).__typename === "Bot" || /\[bot\]$/i.test(p.login)) {
			bots.push(p.login);
		}
	};
	for (const r of list(n.latestReviews)) {
		const p = meet(person(rec(r).author));
		if (p && !isAuthor(p.login)) opinions.add(String(rec(r).state));
		addReviewer(p, rec(r).state, rec(r).author);
		if (rec(r).state !== "PENDING") acted(p, rec(r).submittedAt);
	}
	for (const item of list(n.timelineItems)) {
		const t = rec(item);
		if (t.__typename === "PullRequestCommit") {
			const c = rec(t.commit);
			// A commit by no known user is the PR author's push.
			acted(meet(person(rec(rec(c.author).user))) ?? author, c.committedDate);
		} else if (t.__typename === "IssueComment") {
			acted(meet(person(t.author)), t.createdAt);
		} else if (t.__typename === "PullRequestReview" && t.state !== "PENDING") {
			const p = meet(person(t.author));
			addReviewer(p, t.state, t.author);
			acted(p, t.submittedAt);
		}
	}
	const events = attentionEvents(n.attentionRequests, n.attentionReviews);
	const opinionsByLogin = opinionsOf(n.latestReviews, events, isAuthor);
	const lastCommit = rec(rec(list(n.commits)[0]).commit);
	// Credited to the author whoever pushed, at its commit date (which can
	// predate the push): a wait on a co-author who pushes doesn't clear.
	acted(author, lastCommit.committedDate);

	const threads = list(n.reviewThreads);
	const totalThreads = rec(n.reviewThreads).totalCount;
	// Past the first 100 threads GitHub isn't asked; those count as unresolved,
	// so the count can only be too high. Resolving a thread likely doesn't
	// move updatedAt: the count can be up to DETAILS_MAX_AGE_MS old.
	const unread =
		Number.isSafeInteger(totalThreads) &&
		(totalThreads as number) > threads.length
			? (totalThreads as number) - threads.length
			: 0;
	const unresolvedThreads =
		threads.filter((t) => rec(t).isResolved !== true).length + unread;

	const state = n.state === "MERGED" || n.state === "CLOSED" ? n.state : "OPEN";
	return {
		owner,
		repo,
		number: number as number,
		title: typeof n.title === "string" ? n.title : "",
		url: str(n.url) ?? `https://github.com/${owner}/${repo}/pull/${number}`,
		author,
		draft: n.isDraft === true,
		state,
		closedAt: state === "OPEN" ? null : (str(n.mergedAt) ?? str(n.closedAt)),
		headOid: str(n.headRefOid) ?? "",
		updatedAt,
		checks: CHECKS[String(rec(lastCommit.statusCheckRollup).state)] ?? null,
		decision: decisionOf(n.reviewDecision, opinions),
		unresolvedThreads,
		requested: { users, teams },
		reviewers,
		bots,
		lastActivity,
		attentionEvents: events,
		reviewsFrom: windowFrom(n.attentionReviews),
		opinions: opinionsByLogin,
		people,
	};
}

const REVIEW_STATES: readonly string[] = [
	"APPROVED",
	"CHANGES_REQUESTED",
	"COMMENTED",
	"DISMISSED",
];
const reviewState = (v: unknown): ReviewState | null =>
	typeof v === "string" && REVIEW_STATES.includes(v)
		? (v as ReviewState)
		: null;
const isBot = (who: unknown) =>
	rec(who).__typename === "Bot" || /\[bot\]$/i.test(String(rec(who).login));
const time = (v: unknown): string | null => {
	const at = str(v);
	return at && Number.isFinite(Date.parse(at)) ? at : null;
};

/**
 * Each reviewer's opinion (not the author's), as verdict.ts reads one:
 * their latest opinionated review (approved, changes requested or
 * dismissed), else their latest comment. A reply after an approval (a
 * summary-less COMMENTED review) leaves the approval standing; a comment
 * after a dismissed review reads as that comment. Their latest review is
 * latestReviews'; the opinionated ones are the reviews window's and
 * latestReviews' (an approval past the window, followed by 50 replies,
 * reads as commented: never a missed person, only a missed "merge").
 */
function opinionsOf(
	latestReviews: unknown,
	events: readonly AttentionEvent[],
	isAuthor: (login: string) => boolean,
): Record<string, ReviewState> {
	type Seen = { state: ReviewState; at: string };
	const latest = new Map<string, Seen>();
	const opinionated = new Map<string, Seen>();
	const later = (map: Map<string, Seen>, key: string, seen: Seen) => {
		const prev = map.get(key);
		if (!prev || Date.parse(prev.at) <= Date.parse(seen.at)) map.set(key, seen);
	};
	for (const r of list(latestReviews)) {
		const login = str(rec(rec(r).author).login);
		const state = reviewState(rec(r).state);
		const at = time(rec(r).submittedAt);
		if (!login || !state || !at || isAuthor(login)) continue;
		later(latest, login.toLowerCase(), { state, at });
		if (state !== "COMMENTED")
			later(opinionated, login.toLowerCase(), { state, at });
	}
	for (const e of events) {
		if (e.type !== "review" || isAuthor(e.by)) continue;
		const key = e.by.toLowerCase();
		const seen = { state: e.state, at: e.at };
		// latestReviews names everyone who reviewed; the window may add later.
		later(latest, key, seen);
		if (e.state !== "COMMENTED") later(opinionated, key, seen);
	}
	const out: Record<string, ReviewState> = {};
	for (const [key, last] of latest) {
		const opinion = opinionated.get(key);
		out[key] =
			!opinion ||
			(opinion.state === "DISMISSED" &&
				last.state === "COMMENTED" &&
				Date.parse(last.at) >= Date.parse(opinion.at))
				? last.state
				: opinion.state;
	}
	return out;
}

/** A full reviews window's oldest submittedAt; null when it holds them all. */
function windowFrom(conn: unknown): string | null {
	const nodes = list(conn);
	if (nodes.length < ATTENTION_WINDOW) return null;
	const times = nodes
		.map((n) => time(rec(n).submittedAt))
		.filter((t): t is string => t !== null)
		.sort((a, b) => Date.parse(a) - Date.parse(b));
	return times[0] ?? null;
}

/**
 * The request and review windows as events, oldest first. Untrusted: an
 * event without an actor, a reviewer or a time is skipped; a pending
 * review (its author's alone) and a bot requested as reviewer (no login
 * asked) too.
 */
function attentionEvents(
	requests: unknown,
	reviews: unknown,
): AttentionEvent[] {
	const events: AttentionEvent[] = [];
	for (const item of [...list(requests), ...list(reviews)]) {
		const t = rec(item);
		if (t.__typename === "PullRequestReview") {
			const by = str(rec(t.author).login);
			const state = reviewState(t.state);
			const at = time(t.submittedAt);
			if (!by || !state || !at) continue;
			const summary = typeof t.body === "string" && t.body.trim() !== "";
			events.push({
				type: "review",
				by,
				byBot: isBot(t.author),
				state,
				summary,
				at,
			});
			continue;
		}
		const type =
			t.__typename === "ReviewRequestedEvent"
				? "requested"
				: t.__typename === "ReviewRequestRemovedEvent"
					? "request-removed"
					: null;
		const by = str(rec(t.actor).login);
		const at = time(t.createdAt);
		if (!type || !by || !at) continue;
		const r = rec(t.requestedReviewer);
		let who: string | null;
		const team = r.__typename === "Team";
		if (team) {
			const org = str(rec(r.organization).login);
			const slug = str(r.slug);
			who = org && slug ? `${org}/${slug}` : null;
		} else {
			who = r.__typename === "Bot" ? null : str(r.login);
		}
		if (!who) continue;
		events.push({ type, who, team, by, byBot: isBot(t.actor), at });
	}
	// Each window comes in order; merged by time, a stable sort keeping a
	// request before a review of the same second.
	return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/**
 * GitHub's review decision; when it gives none (the base branch doesn't
 * require reviews), the reviewers' latest opinions: any changes requested,
 * else any approval.
 */
function decisionOf(
	given: unknown,
	opinions: ReadonlySet<string>,
): PrFacts["decision"] {
	if (given === "APPROVED") return "approved";
	if (given === "CHANGES_REQUESTED") return "changes-requested";
	if (given === "REVIEW_REQUIRED") return null;
	if (opinions.has("CHANGES_REQUESTED")) return "changes-requested";
	if (opinions.has("APPROVED")) return "approved";
	return null;
}

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/** Takes GraphQL's partial data (nodes it couldn't resolve come back null). */
const hasData = (stdout: string) => {
	try {
		return rec(JSON.parse(stdout)).data !== undefined;
	} catch {
		return false;
	}
};

async function graphql(
	args: string[],
	what: string,
	cost: RefreshCost,
	signal?: AbortSignal,
	partial?: (stdout: string) => boolean,
): Promise<Obj> {
	const out = await runGh(["api", "graphql", ...args], {
		signal,
		what,
		partial,
	});
	let json: unknown;
	try {
		json = JSON.parse(out);
	} catch {
		throw new GhError("gh returned output that is not JSON");
	}
	const data = rec(rec(json).data);
	const rate = rec(data.rateLimit);
	cost.calls++;
	if (typeof rate.cost === "number") cost.points += rate.cost;
	if (typeof rate.remaining === "number") cost.remaining = rate.remaining;
	cost.resetAt = str(rate.resetAt) ?? cost.resetAt;
	return data;
}

export const newCost = (): RefreshCost => ({
	calls: 0,
	points: 0,
	remaining: null,
	resetAt: null,
});

/** A listed PR: enough to tell whether known facts are current. */
interface Listed {
	number: number;
	updatedAt: string;
}

/**
 * Every open PR of `owner/repo` and every one merged or closed at or after
 * `closedSince` (ms), as numbers and updatedAt. With `openSince` (ms), open
 * PRs are listed only down to the first page reaching back past it (the
 * caller knows the rest).
 */
async function listRepoPrs(
	owner: string,
	repo: string,
	closedSince: number,
	cost: RefreshCost = newCost(),
	signal?: AbortSignal,
	openSince?: number,
): Promise<{ listed: Listed[]; complete: boolean }> {
	const listed: Listed[] = [];
	let openCursor: string | null = null;
	let closedCursor: string | null = null;
	let withOpen = true;
	let withClosed = true;
	let complete = true;
	for (let page = 0; page < MAX_PAGES && (withOpen || withClosed); page++) {
		const data = await phase("crb: home list", { n: page + 1 }, () =>
			graphql(
				[
					"-f",
					`query=${LIST_QUERY}`,
					"-f",
					`owner=${owner}`,
					"-f",
					`name=${repo}`,
					"-F",
					`withOpen=${withOpen}`,
					"-F",
					`withClosed=${withClosed}`,
					...(openCursor ? ["-f", `openCursor=${openCursor}`] : []),
					...(closedCursor ? ["-f", `closedCursor=${closedCursor}`] : []),
				],
				`the PRs of ${owner}/${repo}`,
				cost,
				signal,
			),
		);
		if (data.repository === null || typeof data.repository !== "object") {
			throw new GhError(`Repository ${owner}/${repo} not found`);
		}
		const r = rec(data.repository);
		if (withOpen) {
			const conn = rec(r.open);
			if (!Array.isArray(conn.nodes)) {
				throw new GhError(
					`gh returned an unexpected response for ${owner}/${repo}`,
				);
			}
			let reachedBack = false;
			for (const n of conn.nodes) {
				const item = asListed(n);
				if (!item) continue;
				listed.push(item);
				if (openSince !== undefined && Date.parse(item.updatedAt) < openSince) {
					reachedBack = true;
				}
			}
			const info = rec(conn.pageInfo);
			openCursor = str(info.endCursor);
			const more = info.hasNextPage === true && openCursor !== null;
			if (more && reachedBack) complete = false;
			withOpen = more && !reachedBack;
		}
		if (withClosed) {
			const conn = rec(r.closed);
			if (!Array.isArray(conn.nodes)) {
				throw new GhError(
					`gh returned an unexpected response for ${owner}/${repo}`,
				);
			}
			let older = conn.nodes.length === 0;
			for (const n of conn.nodes) {
				const item = asListed(n);
				if (!item) continue;
				const closed = str(rec(n).mergedAt) ?? str(rec(n).closedAt);
				if (closed && Date.parse(closed) >= closedSince) listed.push(item);
				// By updatedAt, which a close also sets: past the cutoff,
				// nothing later closed recently.
				if (Date.parse(item.updatedAt) < closedSince) older = true;
			}
			const info = rec(conn.pageInfo);
			closedCursor = str(info.endCursor);
			withClosed = !older && info.hasNextPage === true && closedCursor !== null;
		}
	}
	if (withOpen || withClosed) {
		throw new GhError(`Too many PRs to read in ${owner}/${repo}`);
	}
	return { listed, complete };
}

function asListed(raw: unknown): Listed | null {
	const n = rec(raw);
	const updatedAt = str(n.updatedAt);
	if (!Number.isSafeInteger(n.number) || (n.number as number) < 1) return null;
	if (!updatedAt || !Number.isFinite(Date.parse(updatedAt))) return null;
	return { number: n.number as number, updatedAt };
}

export interface PrId {
	owner: string;
	repo: string;
	number: number;
}

/** Whether `id` is one fetchPrDetails accepts (a checked owner, repo and number). */
export const validPrId = (id: PrId): boolean =>
	OWNER.test(id.owner) && REPO.test(id.repo) && Number.isSafeInteger(id.number);

/**
 * The full facts of these PRs, in any repos, DETAILS_BATCH a query (repos
 * and PRs by alias), in `ids`' order. A PR GitHub doesn't know is left
 * out. `onProgress`: called as the batches land, in order (a batch that
 * lands before an earlier one waits for it), with every fact read so far,
 * but for the last (the answer is all of them); its first batch is
 * FIRST_BATCH.
 */
export async function fetchPrDetails(
	ids: readonly PrId[],
	cost: RefreshCost = newCost(),
	signal?: AbortSignal,
	onProgress?: (read: PrFacts[]) => void,
): Promise<PrFacts[]> {
	for (const id of ids) {
		if (!validPrId(id)) {
			throw new GhError(`Not a PR: ${id.owner}/${id.repo}#${id.number}`);
		}
	}
	const batches: PrId[][] = [];
	const first = onProgress ? FIRST_BATCH : DETAILS_BATCH;
	for (let i = 0; i < ids.length; ) {
		const size = i === 0 ? first : DETAILS_BATCH;
		batches.push(ids.slice(i, i + size));
		i += size;
	}
	const results: (PrFacts[] | undefined)[] = batches.map(() => undefined);
	let published = 0;
	let next = 0;
	// One batch failed: the read has, so the others take no more batches and
	// a batch landing after it shows nothing (the caller has its answer).
	let failed = false;
	const worker = async () => {
		while (next < batches.length && !failed) {
			const at = next++;
			try {
				results[at] = await phase(
					"crb: home details",
					{ n: at + 1, of: batches.length },
					() => fetchBatch(batches[at] ?? [], cost, signal),
				);
			} catch (error) {
				failed = true;
				throw error;
			}
			if (failed || !onProgress || results[published] === undefined) continue;
			while (results[published] !== undefined) published++;
			// The last one is the answer itself.
			if (published < batches.length) {
				onProgress(results.slice(0, published).flat() as PrFacts[]);
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(DETAILS_PARALLEL, batches.length) }, worker),
	);
	return results.flat() as PrFacts[];
}

/** The details query for one batch: `r<i>` per repo, `p<number>` per PR. */
function detailsQuery(batch: readonly PrId[]): string {
	const repos = new Map<string, PrId[]>();
	for (const id of batch) {
		const key = `${id.owner}/${id.repo}`.toLowerCase();
		repos.set(key, [...(repos.get(key) ?? []), id]);
	}
	const parts = [...repos.values()].map((prs, i) => {
		const [{ owner, repo }] = prs as [PrId];
		const fields = prs
			.map((p) => `p${p.number}: pullRequest(number: ${p.number}) { ...F }`)
			.join(" ");
		return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { ${fields} }`;
	});
	return `query {\n  rateLimit { cost remaining resetAt }\n  ${parts.join("\n  ")}\n}\nfragment F on PullRequest { ${PR_FIELDS} }`;
}

async function fetchBatch(
	batch: readonly PrId[],
	cost: RefreshCost,
	signal?: AbortSignal,
): Promise<PrFacts[]> {
	const repos = [
		...new Map(
			batch.map((b) => [`${b.owner}/${b.repo}`.toLowerCase(), b]),
		).values(),
	];
	// A PR or repo GitHub doesn't resolve comes back null, with an error.
	const data = await graphql(
		["-f", `query=${detailsQuery(batch)}`],
		"the PRs' details",
		cost,
		signal,
		hasData,
	);
	const facts: PrFacts[] = [];
	repos.forEach(({ owner, repo }, i) => {
		const r = rec(data[`r${i}`]);
		for (const id of batch) {
			if (
				`${id.owner}/${id.repo}`.toLowerCase() !==
				`${owner}/${repo}`.toLowerCase()
			)
				continue;
			const pr = mapPrNode(owner, repo, r[`p${id.number}`]);
			if (pr) facts.push(pr);
		}
	});
	return facts;
}

export interface Known {
	facts: PrFacts;
	/** When these facts were read (ms). */
	readAt: number;
}

/**
 * Every open PR of `owner/repo` plus every one merged or closed at or after
 * `closedSince`, reusing `known` facts (by number) when the PR's updatedAt
 * is unchanged, its checks weren't running and they're younger than
 * their detailsMaxAge. `listedSince` (ms): `known` holds every PR updated
 * before it, so the open list stops there (LIST_MARGIN_MS earlier); known
 * open PRs it didn't reach are kept, or read again once too old. A PR
 * closing moves its updatedAt, so the closed list (always complete) still
 * catches it.
 */
export async function fetchRepoPrs(
	owner: string,
	repo: string,
	closedSince: number,
	options: {
		known?: ReadonlyMap<number, Known>;
		listedSince?: number;
		now?: number;
		cost?: RefreshCost;
		signal?: AbortSignal;
		/** Filled with the numbers of listed PRs whose details GitHub didn't give. */
		missing?: number[];
		/**
		 * Called as details land (fetchPrDetails' onProgress, newest
		 * updatedAt first), with every PR known so far: the kept ones and
		 * those read.
		 */
		onProgress?: (prs: PrFacts[]) => void;
	} = {},
): Promise<PrFacts[]> {
	const {
		known = new Map(),
		now = Date.now(),
		cost = newCost(),
		signal,
	} = options;
	const openSince =
		options.listedSince === undefined
			? undefined
			: options.listedSince - LIST_MARGIN_MS;
	const { listed } = await listRepoPrs(
		owner,
		repo,
		closedSince,
		cost,
		signal,
		openSince,
	);
	const fresh = (k: Known | undefined): k is Known =>
		k !== undefined &&
		k.facts.checks !== "running" &&
		now - k.readAt < detailsMaxAge(k.facts.number);
	let kept: PrFacts[] = [];
	const stale: (PrId & { updatedAt: string })[] = [];
	const seen = new Set<number>();
	// Some PR is read again only for its age (unchanged, checks done).
	let aged = false;
	const old = (k: Known) => k.facts.checks !== "running" && !fresh(k);
	for (const { number, updatedAt } of listed) {
		if (seen.has(number)) continue;
		seen.add(number);
		const k = known.get(number);
		if (fresh(k) && k.facts.updatedAt === updatedAt) kept.push(k.facts);
		else {
			if (k && k.facts.updatedAt === updatedAt && old(k)) aged = true;
			stale.push({ owner, repo, number, updatedAt });
		}
	}
	// Known open PRs the list didn't reach (it stopped at known history) or
	// skipped (a PR updated between two pages' reads moves to a page already
	// read) stay: a PR never drops off for a refresh. One that closed shows
	// in the closed list, which is always complete.
	for (const [number, k] of known) {
		if (seen.has(number) || k.facts.state !== "OPEN") continue;
		if (fresh(k)) kept.push(k.facts);
		else {
			if (old(k)) aged = true;
			stale.push({ owner, repo, number, updatedAt: k.facts.updatedAt });
		}
	}
	// A PR read again for its age: the last batch takes the kept PRs nearest
	// their own max age (past the spread's start), so PRs expire a batch at
	// a time, never a query for a PR or two each read (CAR-415). Read
	// together, they're due together again. Only then: a read of PRs that
	// moved alone (a busy repo, most reads) tops up nothing, or each would
	// read the ripe ones early, about a fifth more PR nodes a day.
	const room =
		aged && stale.length % DETAILS_BATCH
			? DETAILS_BATCH - (stale.length % DETAILS_BATCH)
			: 0;
	if (room > 0) {
		const ripe = (f: PrFacts) => {
			const k = known.get(f.number);
			return k ? (now - k.readAt) / detailsMaxAge(f.number) : 0;
		};
		const near = kept
			.map((f) => ({ f, ripe: ripe(f) }))
			.filter(({ ripe }) => ripe >= 1 - DETAILS_SPREAD)
			.sort((a, b) => b.ripe - a.ripe || a.f.number - b.f.number)
			.slice(0, room)
			.map(({ f }) => f);
		if (near.length > 0) {
			const topped = new Set(near);
			kept = kept.filter((f) => !topped.has(f));
			for (const f of near) {
				stale.push({ owner, repo, number: f.number, updatedAt: f.updatedAt });
			}
		}
	}
	// Newest first, open and closed together: the rows a reviewer most
	// likely wants land first (owner, 2026-11-24), and each batch's rows
	// are older than those already shown.
	stale.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
	const recent = (pr: PrFacts) =>
		pr.closedAt === null || Date.parse(pr.closedAt) >= closedSince;
	const { onProgress } = options;
	const read = await fetchPrDetails(
		stale.map(({ owner, repo, number }) => ({ owner, repo, number })),
		cost,
		signal,
		onProgress &&
			((got) => {
				// Known facts of PRs not read yet stay meanwhile (a retry of a
				// first read that failed keeps the rows it had).
				const read = new Set(got.map((pr) => pr.number));
				const waiting = stale.flatMap(({ number }) => {
					const k = read.has(number) ? undefined : known.get(number);
					return k ? [k.facts] : [];
				});
				onProgress([...kept, ...waiting, ...got.filter(recent)]);
			}),
	);
	const got = new Set(read.map((pr) => pr.number));
	// Details GitHub didn't give (a null node in partial data): the known
	// facts stay, and the caller hears of it.
	for (const { number } of stale) {
		if (got.has(number)) continue;
		options.missing?.push(number);
		const k = known.get(number);
		if (k) kept.push(k.facts);
	}
	// A PR listed open but read closed (it closed in between) stays only if
	// it closed recently.
	return [...kept, ...read.filter(recent)];
}

/** The `gh` user, with their avatar. */
export async function fetchViewer(signal?: AbortSignal): Promise<Person> {
	const data = await graphql(
		["-f", "query=query { viewer { login avatarUrl(size: 40) } }"],
		"your GitHub login",
		newCost(),
		signal,
	);
	const viewer = person(data.viewer);
	if (!viewer) throw new GhError("Could not determine your GitHub login");
	return viewer;
}

/**
 * The viewer's teams as `org/slug`; null when they can't be read (a token
 * without `read:org`): a team's review request then isn't counted as the
 * viewer's.
 */
export async function fetchViewerTeams(
	login: string,
	signal?: AbortSignal,
): Promise<string[] | null> {
	if (!OWNER.test(login)) return null;
	try {
		const data = await graphql(
			[
				"-f",
				`query=query { viewer { organizations(first: 100) { nodes { login teams(first: 100, userLogins: [${JSON.stringify(login)}]) { nodes { slug } } } } } }`,
			],
			"your teams",
			newCost(),
			signal,
		);
		const teams: string[] = [];
		for (const org of list(rec(data.viewer).organizations)) {
			const name = str(rec(org).login);
			if (!name) continue;
			for (const t of list(rec(org).teams)) {
				const slug = str(rec(t).slug);
				if (slug) teams.push(`${name}/${slug}`);
			}
		}
		return teams;
	} catch (error) {
		// Only a missing scope means "unknown"; other failures keep what
		// the caller knew.
		if (error instanceof GhError && /scope|read:org/i.test(error.message)) {
			return null;
		}
		throw error;
	}
}

/** Relations to a repo that make it the viewer's (never a public stranger's). */
const RELATIONS = "[OWNER, COLLABORATOR, ORGANIZATION_MEMBER]";
const VIEWER_REPOS_QUERY = `query($cursor: String) { viewer { repositories(first: 100, after: $cursor, affiliations: ${RELATIONS}, ownerAffiliations: ${RELATIONS}, orderBy: { field: PUSHED_AT, direction: DESC }) { pageInfo { hasNextPage endCursor } nodes { nameWithOwner } } } rateLimit { cost remaining resetAt } }`;
/** At most this many pages (100 each) of the viewer's repos. */
const VIEWER_REPOS_MAX_PAGES = 50;

/**
 * Every repo the viewer owns, collaborates on or reaches as an org member,
 * most recently pushed first, as lowercased `owner/repo` (owner, 2026-10-30:
 * "search results should be my repos only, not public repos from github").
 */
export async function fetchViewerRepos(
	options: { maxPages?: number; signal?: AbortSignal } = {},
): Promise<{ names: string[]; truncated: boolean }> {
	const { maxPages = VIEWER_REPOS_MAX_PAGES, signal } = options;
	const names: string[] = [];
	let cursor: string | null = null;
	for (let page = 0; page < maxPages; page++) {
		const data = await graphql(
			[
				"-f",
				`query=${VIEWER_REPOS_QUERY}`,
				...(cursor ? ["-f", `cursor=${cursor}`] : []),
			],
			"your repos",
			newCost(),
			signal,
		);
		const repos = rec(rec(data.viewer).repositories);
		for (const node of list(repos)) {
			const name = str(rec(node).nameWithOwner);
			if (name && /^[^/\s]+\/[^/\s]+$/.test(name)) {
				names.push(name.toLowerCase());
			}
		}
		const info = rec(repos.pageInfo);
		cursor = info.hasNextPage === true ? (str(info.endCursor) ?? null) : null;
		if (!cursor) break;
	}
	// Stopped at the cap with pages left: the least recently pushed are missing.
	return { names, truncated: cursor !== null };
}

const ORGS_QUERY =
	"query { viewer { organizations(first: 100) { nodes { login } } } rateLimit { cost remaining resetAt } }";
const MEMBERS_QUERY = `query($org: String!, $cursor: String) { organization(login: $org) { membersWithRole(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { login avatarUrl } } } rateLimit { cost remaining resetAt } }`;
/** At most this many pages (100 each) of one org's members. */
const ORG_MEMBERS_MAX_PAGES = 10;

/**
 * The members of the viewer's orgs (one query for the orgs, one per page
 * of 100 members, each 1 point). Without `read:org` GitHub refuses the
 * orgs: none. An org GitHub refuses (SAML SSO the token isn't authorized
 * for, forbidden: no org, or no members, in its partial answer) is
 * answered and named in `skipped`; one that fails as a retry may fix (no
 * answer: offline, a 5xx, a rate limit) is named in `failed`, the rest
 * kept. Only when every org failed that way does it throw. `truncated`
 * when an org stopped at the page cap.
 */
export async function fetchOrgMembers(
	options: { maxPages?: number; signal?: AbortSignal } = {},
): Promise<{
	people: Person[];
	truncated: boolean;
	skipped: string[];
	failed: string[];
}> {
	const { maxPages = ORG_MEMBERS_MAX_PAGES, signal } = options;
	let orgs: string[];
	try {
		// An org GitHub won't show comes back null in partial data: left out.
		const data = await graphql(
			["-f", `query=${ORGS_QUERY}`],
			"your organizations",
			newCost(),
			signal,
			(out) => hasData(out) && rec(rec(JSON.parse(out)).data).viewer != null,
		);
		orgs = list(rec(data.viewer).organizations)
			.map((o) => str(rec(o).login))
			.filter((o): o is string => o !== null && OWNER.test(o));
	} catch (error) {
		if (error instanceof GhError && /scope|read:org/i.test(error.message)) {
			return { people: [], truncated: false, skipped: [], failed: [] };
		}
		throw error;
	}
	const people = new Map<string, Person>();
	let truncated = false;
	const skipped: string[] = [];
	const failed: string[] = [];
	let lastError: unknown;
	for (const org of orgs) {
		let cursor: string | null = null;
		try {
			for (let page = 0; page < maxPages; page++) {
				// GitHub's refusal comes with data (the org, or its members, null);
				// any other failure (a rate limit too) throws.
				const data = await graphql(
					[
						"-f",
						`query=${MEMBERS_QUERY}`,
						"-f",
						`org=${org}`,
						...(cursor ? ["-f", `cursor=${cursor}`] : []),
					],
					`the members of ${org}`,
					newCost(),
					signal,
					onlyRefusals,
				);
				const members = rec(data.organization).membersWithRole;
				if (data.organization == null || members == null) {
					skipped.push(org);
					cursor = null;
					break;
				}
				for (const node of list(members)) {
					const p = person(node);
					if (p && !people.has(p.login.toLowerCase())) {
						people.set(p.login.toLowerCase(), p);
					}
				}
				const info = rec(rec(members).pageInfo);
				cursor =
					info.hasNextPage === true ? (str(info.endCursor) ?? null) : null;
				if (!cursor) break;
			}
		} catch (error) {
			failed.push(org);
			lastError = error;
			continue;
		}
		if (cursor) truncated = true;
	}
	if (orgs.length > 0 && failed.length === orgs.length) throw lastError;
	return { people: [...people.values()], truncated, skipped, failed };
}

/**
 * An answer whose every error is GitHub refusing access (FORBIDDEN, SAML
 * SSO the token isn't authorized for), with data: partial, taken.
 */
function onlyRefusals(stdout: string): boolean {
	let answer: Obj;
	try {
		answer = rec(JSON.parse(stdout));
	} catch {
		return false;
	}
	const errors = answer.errors;
	return (
		answer.data !== undefined &&
		Array.isArray(errors) &&
		errors.length > 0 &&
		errors.every(
			(e) =>
				rec(e).type === "FORBIDDEN" ||
				/SAML|SSO/.test(String(rec(e).message ?? "")),
		)
	);
}

const USERS_QUERY = `query($q: String!) { search(query: $q, type: USER, first: 10) { nodes { __typename ... on User { login avatarUrl } } } rateLimit { cost remaining resetAt } }`;

/** GitHub's user search for `text` (1 point): users only, never orgs. */
export async function searchUsers(
	text: string,
	signal?: AbortSignal,
): Promise<Person[]> {
	const data = await graphql(
		["-f", `query=${USERS_QUERY}`, "-f", `q=${text} type:user`],
		"the user search",
		newCost(),
		signal,
	);
	const out: Person[] = [];
	for (const node of list(data.search)) {
		if (rec(node).__typename !== "User") continue;
		const p = person(node);
		if (p) out.push(p);
	}
	return out;
}
