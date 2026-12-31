import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	MERGE_METHODS,
	type MergeFacts,
	type MergeMessage,
	type MergeMethod,
	type MergePrefs,
} from "../shared/merge.js";
import { writeFileAtomic } from "./atomicFile.js";
import { stateDir } from "./paths.js";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Permissions GitHub lets merge (rules may still block: mergeStateStatus says). */
const CAN_MERGE = new Set(["ADMIN", "MAINTAIN", "WRITE"]);
/**
 * Merge states GitHub's merge box offers its button on: clean, with hooks,
 * or unstable (a check that isn't required failing). Blocked, behind,
 * dirty (conflicts), draft and unknown offer nothing.
 */
const READY_STATES = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);
/**
 * With a merge queue, a PR behind its base can be queued: GitHub's docs,
 * the queue "provides the same benefits as the Require branches to be up
 * to date before merging branch protection, but does not require a pull
 * request author to update their pull request branch" (it is merged onto
 * the latest base in the queue). But GitHub reports BEHIND ahead of other
 * unmet requirements (seen on a real queue repo: BEHIND PRs whose review
 * was still required and checks failing), and a PR joins the queue only
 * "once [it] has passed all required branch protection checks" (Merge
 * when ready before that is auto-merge, out of scope). So BEHIND offers
 * Merge when ready only with the review decision approved (or none
 * required) and the head's checks all passing (or none): conservative,
 * as a failing check that isn't required hides it too. BLOCKED never.
 * Sources: docs.github.com, "Managing a merge queue" (its overview) and
 * "Merging a pull request with a merge queue".
 */
function queueReady(pr: Json): boolean {
	const status = str(pr.mergeStateStatus);
	if (READY_STATES.has(status)) return true;
	if (status !== "BEHIND") return false;
	const decision = pr.reviewDecision;
	if (decision !== null && decision !== undefined && decision !== "APPROVED") {
		return false;
	}
	const nodes = obj(pr.headChecks).nodes;
	const commit = obj(obj(Array.isArray(nodes) ? nodes[0] : null).commit);
	const rollup = commit.statusCheckRollup;
	return (
		rollup === null || rollup === undefined || obj(rollup).state === "SUCCESS"
	);
}

/**
 * What GitHub says of an open PR that the reason its merge is blocked
 * hangs on, as one string to compare two reads by (CAR-573): the merge
 * state (BLOCKED for most reasons alike), the review decision, a draft,
 * the head, and how many of its checks are in each state. `commits`: the
 * read's `commits(last: 1)`.
 */
export function mergeSignal(pr: Json, commits: unknown): string {
	const nodes = obj(commits).nodes;
	const commit = obj(obj(Array.isArray(nodes) ? nodes[0] : null).commit);
	const contexts = obj(obj(commit.statusCheckRollup).contexts);
	const counts = (list: unknown) =>
		(Array.isArray(list) ? list : [])
			.map(obj)
			.filter((c) => typeof c.count === "number" && c.count > 0)
			.map((c) => `${str(c.state)}:${c.count}`)
			.sort()
			.join(",");
	return [
		str(pr.mergeStateStatus),
		str(pr.reviewDecision),
		pr.isDraft === true ? "draft" : "",
		str(pr.headRefOid),
		counts(contexts.checkRunCountsByState),
		counts(contexts.statusContextCountsByState),
	].join(" ");
}

const isMethod = (v: unknown): v is MergeMethod =>
	typeof v === "string" && (MERGE_METHODS as readonly string[]).includes(v);

/** Nothing to offer: no banner. */
export function noMerge(error?: string): MergeFacts {
	return {
		offer: null,
		computing: false,
		headOid: "",
		methods: [],
		method: null,
		edit: false,
		messages: {},
		queue: null,
		branch: null,
		final: false,
		merged: false,
		yours: false,
		...(error ? { error } : {}),
	};
}

/**
 * The banner's facts from GitHub's merge read (gh.ts fetchMergeRead: the
 * repository node) and the viewer's remembered choices on the repo. Only
 * GitHub's facts decide what is offered (principle 7): a PR that is
 * closed, a draft, conflicting, blocked, behind, still being worked out,
 * or that the viewer can't merge offers nothing; one in the queue offers
 * its state and Remove; a merged one whose head branch the viewer may
 * delete offers Delete branch.
 */
export function mergeFactsOf(
	repository: unknown,
	prefs: MergePrefs,
): MergeFacts {
	const repo = obj(repository);
	const pr = obj(repo.pullRequest);
	const methods = MERGE_METHODS.filter(
		(m) =>
			repo[
				m === "MERGE"
					? "mergeCommitAllowed"
					: m === "SQUASH"
						? "squashMergeAllowed"
						: "rebaseMergeAllowed"
			] === true,
	);
	const gitHubDefault = repo.viewerDefaultMergeMethod;
	const method =
		prefs.method && methods.includes(prefs.method)
			? prefs.method
			: isMethod(gitHubDefault) && methods.includes(gitHubDefault)
				? gitHubDefault
				: (methods[0] ?? null);
	const messages: Partial<Record<MergeMethod, MergeMessage>> = {};
	if (typeof pr.mergeHeadline === "string") {
		messages.MERGE = { title: pr.mergeHeadline, body: str(pr.mergeBody) };
	}
	if (typeof pr.squashHeadline === "string") {
		messages.SQUASH = { title: pr.squashHeadline, body: str(pr.squashBody) };
	}
	const headRef = obj(pr.headRef);
	const base: MergeFacts = {
		...noMerge(),
		headOid: str(pr.headRefOid),
		methods,
		method,
		edit: prefs.edit === true,
		messages,
		yours: pr.viewerDidAuthor === true,
	};
	const state = pr.state;
	if (state === "MERGED") {
		base.merged = true;
		const deletable =
			pr.viewerCanDeleteHeadRef === true &&
			typeof headRef.id === "string" &&
			headRef.id !== "";
		return deletable
			? { ...base, offer: "delete-branch", branch: str(headRef.name) }
			: { ...base, final: true };
	}
	if (state === "CLOSED") return { ...base, final: true };
	if (state !== "OPEN") return base;
	// Still being worked out (after a push, or the base moving): either
	// field says UNKNOWN for a while. Said to every viewer: the Final
	// Verdict waits for it too.
	const computing =
		pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN";
	base.signal = mergeSignal(pr, pr.headChecks);
	if (pr.isDraft !== false || !CAN_MERGE.has(str(repo.viewerPermission))) {
		return { ...base, computing };
	}
	if (pr.isInMergeQueue === true) {
		const entry = obj(pr.mergeQueueEntry);
		const position = entry.position;
		return {
			...base,
			offer: "queued",
			methods: [],
			method: null,
			queue: {
				position: typeof position === "number" ? position : null,
				state: str(entry.state),
			},
		};
	}
	if (computing) return { ...base, computing: true };
	if (pr.mergeable !== "MERGEABLE") return base;
	const status = str(pr.mergeStateStatus);
	// The queue is the PR's base's: enabled or not per PR.
	if (pr.isMergeQueueEnabled === true) {
		if (!queueReady(pr)) return base;
		// The queue's settings pick the method: no menu.
		return { ...base, offer: "enqueue", methods: [], method: null };
	}
	if (!READY_STATES.has(status)) return base;
	if (methods.length === 0 || !base.headOid) return base;
	return { ...base, offer: "merge" };
}

/**
 * The banner's facts right after a merge write, from GitHub's answer to it
 * (CAR-598) over the merge read the write went on: a merge's answer
 * carries the PR's state, head and branch; an enqueue's, its queue entry.
 * Null when the answer doesn't say enough (then the caller reads GitHub
 * again) or for a write whose answer says nothing of the PR.
 */
export function mergeFactsAfter(
	repository: unknown,
	prefs: MergePrefs,
	action: "merge" | "enqueue" | "dequeue" | "delete-branch",
	payload: Record<string, unknown> | null,
): MergeFacts | null {
	const repo = obj(repository);
	const before = obj(repo.pullRequest);
	if (action === "merge") {
		const after = obj(payload?.pullRequest);
		// Only GitHub's word that it merged: anything else, read again.
		if (after.state !== "MERGED") return null;
		return mergeFactsOf(
			{
				...repo,
				pullRequest: {
					...before,
					state: "MERGED",
					...(typeof after.headRefOid === "string"
						? { headRefOid: after.headRefOid }
						: {}),
					viewerCanDeleteHeadRef: after.viewerCanDeleteHeadRef === true,
					headRef: after.headRef ?? null,
					isInMergeQueue: false,
					mergeQueueEntry: null,
				},
			},
			prefs,
		);
	}
	if (action === "enqueue") {
		const entry = payload?.mergeQueueEntry;
		if (entry === null || typeof entry !== "object") return null;
		return mergeFactsOf(
			{
				...repo,
				pullRequest: {
					...before,
					isInMergeQueue: true,
					mergeQueueEntry: entry,
				},
			},
			prefs,
		);
	}
	return null;
}

/**
 * The viewer's merge choices, per GitHub login and repo, in
 * `$XDG_STATE_HOME/carbonless/merge-prefs.json`: a personal preference
 * on this machine, never review data in git.
 */
const prefsFile = () => join(stateDir(), "merge-prefs.json");

const prefsKey = (viewer: string, owner: string, repo: string) =>
	`${viewer}@${owner}/${repo}`.toLowerCase();

async function readAll(): Promise<Record<string, MergePrefs>> {
	try {
		const all = obj(JSON.parse(await readFile(prefsFile(), "utf8")));
		return all as Record<string, MergePrefs>;
	} catch {
		return {};
	}
}

/** One read-modify-write at a time (two choices in a row both land). */
let writing: Promise<unknown> = Promise.resolve();

/** The viewer's remembered choices on `owner/repo` (none: {}). */
export async function readMergePrefs(
	viewer: string,
	owner: string,
	repo: string,
): Promise<MergePrefs> {
	await writing.catch(() => {});
	const p = obj((await readAll())[prefsKey(viewer, owner, repo)]);
	return {
		...(isMethod(p.method) ? { method: p.method } : {}),
		...(typeof p.edit === "boolean" ? { edit: p.edit } : {}),
	};
}

/** Remembers `prefs` (those given) as the viewer's choices on `owner/repo`. */
export function saveMergePrefs(
	viewer: string,
	owner: string,
	repo: string,
	prefs: MergePrefs,
): Promise<void> {
	const next = writing
		.catch(() => {})
		.then(async () => {
			const all = await readAll();
			const key = prefsKey(viewer, owner, repo);
			all[key] = {
				...obj(all[key]),
				...(prefs.method ? { method: prefs.method } : {}),
				...(prefs.edit === undefined ? {} : { edit: prefs.edit }),
			};
			await writeFileAtomic(
				prefsFile(),
				`${JSON.stringify(all, null, "\t")}\n`,
				0o600,
			);
		});
	writing = next;
	return next;
}
