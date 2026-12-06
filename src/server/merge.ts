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
	};
	const state = pr.state;
	if (state === "MERGED") {
		const deletable =
			pr.viewerCanDeleteHeadRef === true &&
			typeof headRef.id === "string" &&
			headRef.id !== "";
		return deletable
			? { ...base, offer: "delete-branch", branch: str(headRef.name) }
			: { ...base, final: true };
	}
	if (state === "CLOSED") return { ...base, final: true };
	if (state !== "OPEN" || pr.isDraft !== false) return base;
	if (!CAN_MERGE.has(str(repo.viewerPermission))) return base;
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
	// Still being worked out (after a push, or the base moving): either
	// field says UNKNOWN for a while.
	if (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN") {
		return { ...base, computing: true };
	}
	if (pr.mergeable !== "MERGEABLE") return base;
	if (!READY_STATES.has(str(pr.mergeStateStatus))) return base;
	if (pr.isMergeQueueEnabled === true) {
		// The queue's settings pick the method: no menu.
		return { ...base, offer: "enqueue", methods: [], method: null };
	}
	if (methods.length === 0 || !base.headOid) return base;
	return { ...base, offer: "merge" };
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
