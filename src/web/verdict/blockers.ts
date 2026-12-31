import type {
	BlockingRule,
	PrOverview,
	ReviewThread,
	VerdictFacts,
} from "../../shared/types";
import { threadLabel } from "../files/RefusedWrites";

/**
 * One row of the Final Verdict tab's blocker list (owner: "There should be
 * 1 list of blockers, but it should be clear which are mandatory by github
 * and which aren't"). Its kind picks the icon; its tone the color:
 * - `bad`: GitHub requires it and it's unmet (red);
 * - `warn`: still running, or not required (yellow, never red);
 * - `unknown`: carbonless can't tell (grey);
 * - `ok`: what's fine, folded into one muted row, or "Ready to merge".
 */
export interface BlockerRow {
	id: string;
	kind:
		| "check"
		| "thread"
		| "person"
		| "branch"
		| "more"
		| "loading"
		| "summary"
		| "ready";
	tone: "bad" | "warn" | "unknown" | "ok";
	/** Tagged "Required by GitHub": GitHub won't merge without it. */
	required: boolean;
	text: string;
	/** Second line, muted: a thread's file:line, a code owner. */
	detail?: string;
	/** A thread's opener. */
	who?: string;
	/** When it happened (a review, a thread). */
	at?: string;
	/** Where to deal with it on GitHub (a check's run, the PR). */
	href?: string;
	/** The thread on the Overview. */
	threadId?: string;
	/** `more`: the rows folded under "N more". */
	more?: BlockerRow[];
}

/** Unresolved threads listed one by one before the rest fold under "N more". */
export const THREADS_SHOWN = 5;

/** The rules crb can't check on the PR, in GitHub's words. */
const RULE_NAMES: Record<BlockingRule, string> = {
	code_quality: "code quality",
	code_scanning: "code scanning",
	commit_email: "commit emails",
	commit_message: "commit messages",
	deployments: "deployments",
	files: "restricted files",
	locked: "locked branch",
	push: "limited push access",
	reviewers: "a required reviewer",
	signatures: "signed commits",
	updates: "restricted updates",
	workflows: "required workflows",
};

/** `rows`, those past THREADS_SHOWN folded under one "N more". */
function folded(rows: BlockerRow[], id: string): BlockerRow[] {
	const more = rows.slice(THREADS_SHOWN);
	const first = more[0];
	if (!first) return rows;
	return [
		...rows.slice(0, THREADS_SHOWN),
		{
			id,
			kind: "more",
			tone: first.tone,
			required: first.required,
			text: `${more.length} more`,
			more,
		},
	];
}

/** Whether GitHub would merge the PR as far as its rules go. */
const mergeable = (state: VerdictFacts["mergeStateStatus"]) =>
	state === "CLEAN" || state === "HAS_HOOKS" || state === "UNSTABLE";

/** The row that says nothing explains the block. */
const UNEXPLAINED = "blocked";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Whether a GitHub login is the session's viewer, which is a slug
 * (`SessionInfo.viewer`: lowercase, other characters as "-", as the server's
 * slugify): "Octo_Cat" is "octo-cat".
 */
export const isViewer = (login: string, viewer: string) =>
	login
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.slice(0, 64) === viewer.toLowerCase();

/**
 * Everything between the PR and merging, as one list: GitHub's own
 * requirements first (tagged, red while unmet), then what a careful
 * reviewer would want settled (yellow), then one muted green row for
 * what's fine (checks passing, no conflicts; who approved is under Reviews).
 * A block none of GitHub's facts explain says so, never left out. `threads`
 * undefined: still loading, which a row says; null: they couldn't be
 * read. Nothing unmet and GitHub saying
 * CLEAN/HAS_HOOKS: one green "Ready to merge" row; an empty list alone
 * never says ready (the rule may be unreadable). Merged or closed: nothing.
 */
export function blockers(
	facts: VerdictFacts,
	overview: PrOverview,
	threads: readonly ReviewThread[] | null | undefined,
	viewer: string,
): BlockerRow[] {
	if (overview.state !== "OPEN") return [];
	const pr = overview.url;
	const base = overview.baseBranch;
	const required: BlockerRow[] = [];
	const rest: BlockerRow[] = [];

	// Checks: required first (failing, then running), then the others.
	const failing = facts.checks.filter((c) => c.status === "failing");
	const running = facts.checks.filter((c) => c.status === "pending");
	// A check's identity: its run, else its place (names repeat: matrix jobs).
	const checkId = new Map(
		facts.checks.map((c, i) => [c, c.url ? `check:${c.url}` : `check:#${i}`]),
	);
	const checkRow = (
		c: VerdictFacts["checks"][number],
		tone: BlockerRow["tone"],
		req: boolean,
	): BlockerRow => ({
		id: checkId.get(c) ?? `check:${c.name}`,
		kind: "check",
		tone,
		required: req,
		text: `${c.name} ${c.status === "failing" ? "failing" : "running"}`,
		...(c.url ? { href: c.url } : {}),
	});
	for (const c of failing.filter((c) => c.required === true)) {
		required.push(checkRow(c, "bad", true));
	}
	for (const c of running.filter((c) => c.required === true)) {
		required.push(checkRow(c, "warn", true));
	}
	const state = facts.mergeStateStatus;
	const requires = facts.requires;
	// Required, but nothing has reported them: GitHub lists no check for
	// them. Not on a conflict, where they can't run.
	if (state === "BLOCKED" || state === "BEHIND") {
		const missing = (requires?.checks ?? []).filter(
			(name) => !facts.checks.some((c) => same(c.name, name)),
		);
		required.push(
			...folded(
				missing.map((name) => ({
					id: `missing:${name}`,
					kind: "check",
					tone: "warn",
					required: true,
					text: `${name} hasn't reported`,
					href: pr,
				})),
				"checks:more",
			),
		);
	}

	// Approvals: GitHub's decision is the source of truth; the detail rows explain it.
	const approved = facts.reviews.filter((r) => r.state === "APPROVED");
	const owners = facts.codeOwnerRequests;
	const ownerName = (o: { name: string }) => `@${o.name.replace(/^@/, "")}`;
	// Once GitHub has its reviews, another owner's open request is a leftover.
	const ownersRequired =
		facts.rule?.codeOwners === true &&
		facts.reviewDecision === "REVIEW_REQUIRED";
	let ownersShown = false;
	if (facts.reviewDecision === "REVIEW_REQUIRED") {
		const need = facts.rule?.approvals;
		const unknownRule = facts.rule === null;
		const detail =
			unknownRule && owners.length > 0
				? owners.map((o) => `${ownerName(o)} · code owner`).join(", ")
				: undefined;
		if (detail) ownersShown = true;
		required.push({
			id: "review-required",
			kind: "person",
			tone: "bad",
			required: true,
			text:
				typeof need !== "number" || need === 0
					? "Review required"
					: approved.length < need
						? `${approved.length} of ${need} approvals`
						: // Enough of them, but not the ones GitHub asks for (a code
							// owner's, one after the last push).
							"Another approval required",
			...(detail ? { detail } : {}),
			href: pr,
		});
	}
	if (facts.reviewDecision === "CHANGES_REQUESTED") {
		const names = facts.reviews
			.filter((r) => r.state === "CHANGES_REQUESTED")
			.map((r) => (r.you ? "you" : r.author));
		const latest = facts.reviews.find((r) => r.state === "CHANGES_REQUESTED");
		required.push({
			id: "changes-requested",
			kind: "person",
			tone: "bad",
			required: true,
			text: names.length
				? `Changes requested by ${names.join(", ")}`
				: "Changes requested",
			...(latest ? { at: latest.submittedAt } : {}),
			href: pr,
		});
	}
	if (ownersRequired) {
		ownersShown = true;
		for (const o of owners) {
			required.push({
				id: `owner:${o.name}`,
				kind: "person",
				tone: "bad",
				required: true,
				text: `${ownerName(o)} · code owner`,
				href: pr,
			});
		}
	}

	// Threads: GitHub's requirement when the base asks for every
	// conversation resolved (bots' too), else what a reviewer would want.
	const unresolved = (threads ?? []).filter((t) => !t.resolved);
	const open = unresolved.filter(
		(t) => t.unavailable === undefined && t.id !== "",
	);
	const mustResolve = requires?.conversations === true && !mergeable(state);
	const human = open.filter((t) => !t.bot);
	const bots = open.filter((t) => t.bot);
	const threadRows = folded(
		[
			...human.filter((t) => isViewer(t.author, viewer)),
			...human.filter((t) => !isViewer(t.author, viewer)),
			...(mustResolve ? bots : []),
		].map((t) => ({
			id: `thread:${t.id}`,
			kind: "thread",
			tone: mustResolve ? "bad" : "warn",
			required: mustResolve,
			text: t.excerpt,
			detail: threadLabel(t),
			who: isViewer(t.author, viewer) ? "you" : t.author,
			at: t.lastActivityAt,
			threadId: t.id,
		})),
		"threads:more",
	);
	if (mustResolve) required.push(...threadRows);

	// Branch: GitHub's merge state.
	const branch = (id: string, text: string) =>
		required.push({
			id,
			kind: "branch",
			tone: "bad",
			required: true,
			text,
			href: pr,
		});
	if (state === "DIRTY") branch("conflicts", `Conflicts with ${base}`);
	if (state === "BEHIND") branch("behind", `Branch is behind ${base}`);
	// GitHub's merge state says CLEAN or BLOCKED for a draft, never DRAFT
	// (2026-12-31).
	if (facts.isDraft || state === "DRAFT") branch("draft", "Draft");
	if (state === "BLOCKED") {
		const other = requires?.other ?? [];
		// A ruleset's restricted updates hold for every PR: a fact, said
		// beside any other reason, so it doesn't turn up once those are gone.
		const restricted = other.includes("updates");
		const unread = requires?.unread === true;
		// Nothing above says why: say so rather than leave it out, with the
		// rules it may be (once the threads that may be it are in).
		const alone = required.length === 0;
		const maybe = [
			...(requires?.conversations !== false &&
			(unresolved.length > 0 || threads === null)
				? ["unresolved threads"]
				: []),
			...other
				.filter(
					(r) =>
						r !== "updates" &&
						// A required reviewer still missing leaves no decision.
						(r !== "reviewers" || facts.reviewDecision === null),
				)
				.map((r) => RULE_NAMES[r]),
			...(restricted && unread ? ["a rule crb couldn't read"] : []),
		];
		const waits = threads === undefined && requires?.conversations !== false;
		if (restricted || (alone && !waits)) {
			required.push({
				id: restricted ? "restricted" : UNEXPLAINED,
				kind: "branch",
				tone: "bad",
				required: true,
				text: restricted
					? `Only some people can merge into ${base}`
					: unread
						? "Blocked, crb couldn't read the rules"
						: "Blocked, GitHub doesn't say why",
				...(alone && maybe.length
					? {
							detail: `${restricted ? "Maybe also" : "Maybe"}: ${maybe.join(", ")}`,
						}
					: {}),
				href: pr,
			});
		}
	}
	if (threads === undefined) {
		rest.push({
			id: "threads:loading",
			kind: "loading",
			tone: "unknown",
			required: false,
			text: "Reading threads",
		});
	}

	// The rest: never red.
	for (const c of failing.filter((c) => c.required !== true)) {
		rest.push(checkRow(c, "warn", false));
	}
	for (const c of running.filter((c) => c.required !== true)) {
		rest.push(checkRow(c, "warn", false));
	}
	if (!mustResolve) {
		rest.push(...threadRows);
		if (bots.length > 0) {
			rest.push({
				id: "threads:bots",
				kind: "thread",
				tone: "warn",
				required: false,
				text: `${bots.length} unresolved bot ${bots.length === 1 ? "thread" : "threads"}`,
			});
		}
	}
	if (!ownersShown) {
		for (const o of owners) {
			rest.push({
				id: `owner:${o.name}`,
				kind: "person",
				tone: "warn",
				required: false,
				text: `${ownerName(o)} · code owner`,
				href: pr,
			});
		}
	}
	// Every reviewer GitHub still awaits (asked again after an earlier
	// review too), but one already named above (a code owner, a reviewer
	// asking for changes).
	const blocking = new Set(
		facts.reviewDecision === "CHANGES_REQUESTED"
			? facts.reviews
					.filter((r) => r.state === "CHANGES_REQUESTED")
					.map((r) => r.author.toLowerCase())
			: [],
	);
	for (const r of overview.requestedReviewers) {
		if (owners.some((o) => same(o.name, r.name))) continue;
		if (blocking.has(r.name.toLowerCase())) continue;
		rest.push({
			id: `requested:${r.name}`,
			kind: "person",
			tone: "warn",
			required: false,
			text: `Waiting on ${r.team ? ownerName(r) : r.name}`,
			href: pr,
		});
	}
	// GitHub doesn't say what the repo requires: unknown, never "none";
	// unless GitHub says it would merge now (its requirements are met).
	if (
		facts.rule === null &&
		facts.reviewDecision === null &&
		state !== "CLEAN" &&
		state !== "HAS_HOOKS"
	) {
		rest.push({
			id: "approvals:unknown",
			kind: "person",
			tone: "unknown",
			required: false,
			text: "Required approvals unknown",
		});
	}

	const unmet = [...required, ...rest].filter((r) => r.tone !== "unknown");
	const out: BlockerRow[] = [...required, ...rest];
	const fine: string[] = [];
	const passing = facts.checks.filter((c) => c.status === "passing").length;
	if (passing > 0) {
		fine.push(`${passing} ${passing === 1 ? "check" : "checks"} passing`);
	}
	// Who approved is listed under Reviews (VerdictPage), not here.
	if (overview.mergeable === "MERGEABLE" && state !== "DIRTY") {
		fine.push("no conflicts");
	}
	if (
		unmet.length === 0 &&
		threads !== undefined &&
		(state === "CLEAN" || state === "HAS_HOOKS")
	) {
		out.push({
			id: "ready",
			kind: "ready",
			tone: "ok",
			required: false,
			text: "Ready to merge",
			...(fine.length ? { detail: fine.join(" · ") } : {}),
			href: pr,
		});
	} else if (fine.length > 0) {
		out.push({
			id: "summary",
			kind: "summary",
			tone: "ok",
			required: false,
			text: fine.join(" · "),
		});
	}
	return out;
}

/** How many of GitHub's own requirements are unmet (red), folded ones counted. */
export const requiredCount = (rows: readonly BlockerRow[]): number =>
	rows
		.filter((r) => r.required && r.tone === "bad")
		.reduce((n, r) => n + (r.more?.length ?? 1), 0);

/** How many rows stand in the way (folded ones counted; summary, ready and unknown not). */
export function blockerCount(rows: readonly BlockerRow[]): number {
	let n = 0;
	for (const r of rows) {
		if (r.kind === "more") n += r.more?.length ?? 0;
		else if (r.tone === "bad" || r.tone === "warn") n++;
	}
	return n;
}

const CHECKING = "GitHub: checking…";

export type GithubStatus =
	| { tone: "ok"; text: "GitHub: ready to merge" }
	| { tone: "bad"; text: "GitHub: blocked" }
	| { tone: "warn"; text: "GitHub: waiting" }
	| { tone: "unknown"; text: typeof CHECKING | "GitHub: unknown" }
	| { tone: "asof"; text: "As of"; asOf: string }
	| { tone: "done"; text: "Merged" | "Closed" };

/**
 * GitHub's own verdict on merging, from its merge state: ready, blocked,
 * waiting (only required checks still running), checking (its answer is on
 * its way: always with a spinner), unknown. A draft is blocked. `unmet`:
 * whether the list has a red requirement (blockers), so a running check
 * isn't all it waits for; undefined: not known yet. As of a cutoff: "As of
 * <date>" (today's merge state isn't shown as then's).
 */
export function githubStatus(
	facts: Pick<
		VerdictFacts,
		"mergeStateStatus" | "checks" | "reviewDecision" | "isDraft"
	>,
	overview: Pick<PrOverview, "state" | "asOf">,
	more: { unmet: boolean | undefined; checking: boolean },
): GithubStatus {
	if (overview.state === "MERGED") return { tone: "done", text: "Merged" };
	if (overview.state === "CLOSED") return { tone: "done", text: "Closed" };
	if (overview.asOf)
		return { tone: "asof", text: "As of", asOf: overview.asOf };
	const requiredFailing = facts.checks.some(
		(c) => c.required === true && c.status === "failing",
	);
	const requiredRunning = facts.checks.some(
		(c) => c.required === true && c.status === "pending",
	);
	const reviewsBlock =
		facts.reviewDecision === "REVIEW_REQUIRED" ||
		facts.reviewDecision === "CHANGES_REQUESTED";
	const ready = { tone: "ok", text: "GitHub: ready to merge" } as const;
	const blocked = { tone: "bad", text: "GitHub: blocked" } as const;
	const waiting = { tone: "warn", text: "GitHub: waiting" } as const;
	const checking = { tone: "unknown", text: CHECKING } as const;
	if (facts.isDraft) return blocked;
	switch (facts.mergeStateStatus) {
		case "CLEAN":
		case "HAS_HOOKS":
			return ready;
		case "BLOCKED":
			if (!requiredRunning || requiredFailing || reviewsBlock) return blocked;
			if (more.unmet === undefined) return checking;
			return more.unmet ? blocked : waiting;
		case "DIRTY":
		case "BEHIND":
		case "DRAFT":
			return blocked;
		case "UNSTABLE":
			if (requiredFailing) return blocked;
			return requiredRunning ? waiting : ready;
		case "UNKNOWN":
			return more.checking
				? checking
				: { tone: "unknown", text: "GitHub: unknown" };
		default:
			return { tone: "unknown", text: "GitHub: unknown" };
	}
}

/**
 * What the Final Verdict says of the merge, its list and status agreeing.
 * `checking`: GitHub's answer is on its way. `settling`: so is a write that
 * can change it (a resolve) or the read after one; a block nothing explains
 * is then being checked, not unexplained (the thread just resolved was why).
 */
export function mergeView(input: {
	facts: VerdictFacts;
	overview: PrOverview;
	threads: readonly ReviewThread[] | null | undefined;
	viewer: string;
	checking: boolean;
	settling: boolean;
}): {
	rows: BlockerRow[];
	status: GithubStatus;
	/** The status is on its way: a spinner beside it. */
	checking: boolean;
	required: number;
	/** How many rows stand in the way; null while that isn't known yet. */
	count: number | null;
} {
	const { overview, threads, viewer } = input;
	let { facts, checking } = input;
	let rows = blockers(facts, overview, threads, viewer);
	if (input.settling && rows.some((r) => r.id === UNEXPLAINED)) {
		facts = { ...facts, mergeStateStatus: "UNKNOWN" };
		checking = true;
		rows = blockers(facts, overview, threads, viewer);
	}
	const required = requiredCount(rows);
	const pending =
		threads === undefined && facts.requires?.conversations === true;
	const status = githubStatus(facts, overview, {
		unmet: required > 0 || (pending ? undefined : false),
		checking,
	});
	const onItsWay = status.text === CHECKING;
	return {
		rows,
		status,
		checking: onItsWay,
		required,
		count: onItsWay || !threads ? null : blockerCount(rows),
	};
}
