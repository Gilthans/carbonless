import {
	ARTIFACT_LIMITS,
	type ArtifactFileView,
	type ArtifactSync,
	type ArtifactSyncState,
	type ArtifactVersion,
	artifactContentMatches,
	displayLabel,
	githubArtifactName,
	githubBaseName,
} from "../../shared/artifacts.js";
import {
	githubImageBody,
	isGithubImageType,
	singleAssetImage,
	syncRefusal,
} from "../../shared/githubAssets.js";
import { GhError, type PrRef, runGhOnce } from "../gh.js";
import { fetchViewer } from "../home/prFacts.js";
import { slugify } from "../slug.js";
import {
	downloadAsset,
	fetchRepoId,
	retryAfter,
	type Upload,
	uploadAsset,
} from "./assets.js";
import {
	API_VERSION,
	fetchArtifactList,
	isRateLimit,
	RateLimited,
	readArtifactVersions,
} from "./github.js";
import type { ArtifactLinks, ArtifactStore } from "./store.js";
import { syncHash as hashOf } from "./syncHash.js";

/**
 * Pushing the reviewer's artifacts to the PR's GitHub artifacts (CAR-613,
 * step 2 of the two-way sync CAR-560; docs/superpowers/specs/2026-12-04-
 * review-artifacts-design.md, "GitHub artifacts (push)"). Only a path the
 * reviewer turned sync on for (their click, `artifact-sync`) is written,
 * only Markdown and images (an image is uploaded, then the artifact is that
 * one image, CAR-623), only versions the reviewer attached (never their
 * agent's: AI text goes public only on a click), only as the viewer's own
 * artifact (GitHub keys one by creator and name), and never deleted from
 * here.
 *
 * An upload can't be deleted, so the asset each blob was uploaded as is
 * recorded before the artifact is written (`artifact-asset`), bytes
 * GitHub's artifact already shows are never uploaded again, and after
 * UPLOAD_TRIES unanswered uploads of the same bytes (each may have been
 * stored) it waits for the reviewer.
 *
 * Every write is as the session's viewer: the gh login is asked right before
 * it, never a kept one (CAR-617: a retry or a background tick can write long
 * after the reviewer looked, and after a `gh auth switch`).
 *
 * No outbox: each push reconciles against GitHub. It reads the linked
 * artifact's newest version first and writes only when GitHub lacks the
 * newest local version (by its text) and holds nothing newer of its own
 * (an edit on GitHub is never overwritten by an older version: the toggle
 * says "changed", and the pull imports that text). After a write that may
 * have landed (a 5xx, a lost answer, the rate limit) it reads back before
 * anything is sent again, so a retry never posts a version twice. Two crb
 * servers of the same reviewer converge, but a narrow window remains, not
 * closed (GitHub has no conditional write): both reading GitHub's newest
 * before either writes, both post the same new version.
 */

/** The first wait after a push GitHub may take later, then doubled up to the max. */
export const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
/** The longest a time GitHub names is waited (its limits reset hourly). */
const RETRY_NAMED_MAX_MS = 60 * 60_000;
/** How many pages of 100 the search for an artifact by name reads at most. */
const FIND_PAGES = 20;

const NO_ACCESS = "No write access to the PR's artifacts";
const UNAVAILABLE = "GitHub is unavailable; tried again later";
const DELETED = "Deleted on GitHub; a new version pushes it again";
const OTHER_ACCOUNT = "gh is signed in as another account";
const NOT_THE_IMAGE = "The file isn't the image its name says";
/** Unanswered uploads of the same bytes before waiting for the reviewer. */
export const UPLOAD_TRIES = 3;
const UNCONFIRMED = "GitHub didn't confirm the upload; Refresh tries again";
/** Only what the reviewer attaches syncs: an agent's file waits for theirs. */
export const AGENT_ONLY = "Only files you attach sync, not your agent's";

/**
 * Per review, viewer and path: the versions a PUT was denied (404) for, in
 * this process. A session that starts again doesn't send them again; a new
 * version or a toggle does. A restart of crb serve forgets it: one PUT
 * then, answered 404 again.
 */
const deniedVersions = new Map<string, string>();

/**
 * Per artifacts ref and blob: its unanswered uploads, in this process, until
 * a Refresh, a new version or a toggle.
 */
const lostUploads = new Map<string, number>();

/** Per artifacts ref, asset and blob: the asset was read and isn't those bytes. */
const otherBytes = new Set<string>();

/** What the push needs of its surroundings. */
export interface PushIo {
	ref: PrRef;
	store: ArtifactStore;
	/** The viewer's slug: GitHub's artifacts of theirs are the links' GitHub side. */
	viewer: string;
	/** The review's head now: the version's `commit_oid`, a label (principle 7). */
	head: () => string;
	/** A blob's bytes (a version's text). */
	blob: (oid: string) => Promise<Uint8Array>;
	signal: AbortSignal;
	/** Runs `run` after `ms`; returns its cancel (tests: no real timer). */
	later?: (run: () => void, ms: number) => () => void;
}

/**
 * Why a path is pushed: the reviewer attached a new version (`version`:
 * their newest word, sent even over an edit on GitHub), turned it on
 * (`change`), or a check (session start, Refresh, a retry).
 */
type Why = "version" | "change" | "check";
const WEIGHT: Record<Why, number> = { version: 2, change: 1, check: 0 };

/** A 404 on the artifacts list: no artifacts for this viewer here at all. */
class NoArtifactsAccess extends Error {}

/** One side's GitHub artifact as last read: its newest version. */
interface Latest {
	body: string;
	at: string;
}

type Put =
	| { kind: "ok"; number: number | null }
	/** A 404 or a plain 403: no write access, or the preview isn't the viewer's. */
	| { kind: "denied" }
	/** GitHub refused the content (a 4xx with a reason): not sent again as is. */
	| { kind: "refused"; reason: string }
	/**
	 * A 408, 429, 5xx, the rate limit or no answer: it may have landed; read
	 * back. Not tried before `after` (epoch ms) when GitHub named a time.
	 */
	| { kind: "unknown"; reason: string; after?: number };

/**
 * The newest local version of each side of `path` that syncs: the viewer's
 * own (never an import, never another reviewer's), attached by the
 * reviewer themselves (never their agent's), from `versions` (oldest
 * first).
 */
export function newestOwn(
	versions: readonly ArtifactVersion[],
	path: string,
	viewer: string,
): { head: ArtifactVersion | null; base: ArtifactVersion | null } {
	let head: ArtifactVersion | null = null;
	let base: ArtifactVersion | null = null;
	for (const v of versions) {
		if (v.path !== path || v.origin || v.reviewer !== viewer) continue;
		if (v.attacher !== "human") continue;
		if (v.side === "head") head = v;
		else base = v;
	}
	return { head, base };
}

/**
 * Each of the viewer's own artifact paths in `files` (an artifacts view's)
 * and its sync: the toggle and what the pushes are doing (`push`), or why
 * it can't sync (not Markdown or an image GitHub takes, only their agent's,
 * no valid name). Another
 * reviewer's files and imports have none (an import is GitHub's own: the
 * page locks its toggle).
 */
export function syncStates(
	files: readonly ArtifactFileView[],
	viewer: string,
	links: ArtifactLinks,
	push: Pick<GithubArtifactPush, "stateOf" | "notice">,
): ArtifactSync[] {
	// Per path: the viewer's newest version shown (its media type, whether
	// it is their agent's), and whether any shown is the reviewer's own.
	const paths = new Map<
		string,
		{ type: string; at: string; agent: boolean; human: boolean }
	>();
	for (const file of files) {
		const a = file.artifact;
		const shown = [
			a.before,
			a.after,
			...(a.row?.before?.versions ?? []),
			...(a.row?.after?.versions ?? []),
			...(a.since?.old?.versions ?? []),
			...(a.since?.new?.versions ?? []),
		];
		for (const v of shown) {
			if (!v || v.origin || v.reviewer !== viewer) continue;
			const was = paths.get(v.path);
			const human = (was?.human ?? false) || v.attacher === "human";
			if (!was || was.at < v.at) {
				paths.set(v.path, {
					type: v.mediaType,
					at: v.at,
					agent: v.attacher !== "human",
					human,
				});
			} else {
				was.human = human;
			}
		}
	}
	return [...paths].map(([path, { type, agent, human }]): ArtifactSync => {
		const link = links.paths.get(path);
		const name = link?.name ?? null;
		const number = link ? (links.numbers.get(link.name) ?? null) : null;
		const at = { path, name, number, ...(agent ? { agentNewer: true } : {}) };
		const refusal = syncRefusal(type);
		if (refusal !== null) {
			return { ...at, state: "unsupported", reason: refusal };
		}
		if (link?.on) {
			push.notice(path);
			return { ...at, ...push.stateOf(path) };
		}
		if (!human) return { ...at, state: "unsupported", reason: AGENT_ONLY };
		if (!link) {
			const made = githubArtifactName(path, links.names);
			if ("refused" in made) {
				return { ...at, state: "unsupported", reason: made.refused };
			}
		}
		return { ...at, state: "off" };
	});
}

/**
 * Writes one version of the artifact `name` (a PUT adds a version; the
 * first creates it). The name is URL-encoded into the path and the body is
 * JSON on stdin: neither reaches a shell, a URL unescaped or argv as text.
 */
export async function putArtifact(
	ref: PrRef,
	name: string,
	body: string,
	commit: string,
	signal?: AbortSignal,
): Promise<Put> {
	let result: Awaited<ReturnType<typeof runGhOnce>>;
	try {
		result = await runGhOnce(
			[
				"api",
				"-X",
				"PUT",
				`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/artifacts/${encodeURIComponent(name)}`,
				"-i",
				"-H",
				`X-GitHub-Api-Version: ${API_VERSION}`,
				"--input",
				"-",
			],
			{
				what: "a PR artifact",
				signal,
				input: JSON.stringify({ type: "generic", body, commit_oid: commit }),
			},
		);
	} catch (error) {
		if (signal?.aborted) throw error;
		// Logged out, or gh didn't run: nothing GitHub answered.
		return {
			kind: "unknown",
			reason: error instanceof Error ? error.message : String(error),
		};
	}
	const out = result.stdout;
	const split = /\r?\n\r?\n/.exec(out);
	const head = split ? out.slice(0, split.index) : out;
	const text = split ? out.slice(split.index + split[0].length) : "";
	const status = Number(/^HTTP\/\S+ (\d{3})/.exec(head)?.[1]);
	if (!Number.isInteger(status)) {
		// Killed, timed out, the network: the write may have landed.
		return { kind: "unknown", reason: UNAVAILABLE };
	}
	if (status >= 200 && status < 300) {
		let number: number | null = null;
		try {
			const n = (JSON.parse(text) as { number?: unknown }).number;
			if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) number = n;
		} catch {
			// No number in the answer: it is read back.
		}
		return { kind: "ok", number };
	}
	if (status === 403 && isRateLimit(head, text)) {
		return { kind: "unknown", reason: UNAVAILABLE, ...retryAfter(head) };
	}
	if (status === 404 || status === 403) return { kind: "denied" };
	// 408 (GitHub stopped waiting), 429 and 5xx: tried again, as runWrite does.
	if (status === 408 || status === 429 || status >= 500) {
		return { kind: "unknown", reason: UNAVAILABLE, ...retryAfter(head) };
	}
	let message = "";
	try {
		const m = (JSON.parse(text) as { message?: unknown }).message;
		if (typeof m === "string") message = m;
	} catch {
		// No message: the status says it.
	}
	return {
		kind: "refused",
		reason: `GitHub refused it: ${displayLabel(message || `HTTP ${status}`, 120)}`,
	};
}

/** A push's outcome on one side, or the path's. */
type Outcome =
	| { kind: "ok" }
	/** GitHub's newest is newer text none of ours: not overwritten. */
	| { kind: "changed" }
	| {
			kind: "failed";
			reason: string;
			retrying: boolean;
			/** GitHub said not before then (epoch ms). */
			after?: number;
			/** Not retried on its own, but a check tries it (gh signed in elsewhere). */
			recheck?: boolean;
			/** Uploads went unanswered (UPLOAD_TRIES): a Refresh tries it. */
			gaveUp?: boolean;
	  };

/** An upload's outcome, or why it wasn't made. */
type Uploaded =
	| Upload
	| { kind: "off" }
	| { kind: "other-account" }
	| { kind: "gave-up" };

const otherAccount: Outcome = {
	kind: "failed",
	reason: OTHER_ACCOUNT,
	retrying: false,
	recheck: true,
};

/** What a write finds right before it: go, turned off, or gh signed in elsewhere. */
type May = "write" | "off" | "other-account";

/**
 * The review's pushes: one per session. One push runs at a time; paths
 * changed meanwhile are pushed once after it (their newest version only:
 * versions saved in quick succession may never reach GitHub, whose history
 * is not a copy of ours). State lives here (what each path is doing);
 * links live in the reviewer's artifacts ref.
 */
export class GithubArtifactPush {
	/** Per path: the last outcome this session. */
	#status = new Map<string, Outcome>();
	/** Paths to push, and why (a change beats a check). */
	#dirty = new Map<string, Why>();
	/** The path being pushed now. */
	#current: string | null = null;
	#running: Promise<void> | null = null;
	/** Per path: the retry waiting, and how many tries have failed in a row. */
	#retry = new Map<string, { cancel: () => void; tries: number }>();
	/** Paths with something owed to GitHub (`pending`). */
	#owed = new Set<string>();
	#checked = false;
	/** Per blob: an asset uploaded or seen here (the store may lag). */
	#assets = new Map<string, string>();
	#repoId: number | null = null;
	/** Per path: bumped by each toggle off, so a push under way sees it. */
	#generation = new Map<string, number>();
	constructor(private readonly io: PushIo) {}

	/** Whether a push or check of `path` is waiting or under way. */
	#busy(path: string): boolean {
		return this.#dirty.has(path) || this.#current === path;
	}

	/** `path`'s key in deniedVersions. */
	#deniedKey(path: string): string {
		const { ref, viewer } = this.io;
		return JSON.stringify([ref.owner, ref.repo, ref.number, viewer, path]);
	}

	/**
	 * What `path` (synced on) is doing: pushing (or not yet checked this
	 * session: never "in sync" before GitHub said so), in sync, changed on
	 * GitHub, or failed.
	 */
	stateOf(path: string): ArtifactSyncState {
		if (this.#busy(path)) return { state: "pushing" };
		const s = this.#status.get(path);
		if (!s) return { state: "pushing" };
		if (s.kind === "failed") {
			return { state: "failed", reason: s.reason, retrying: s.retrying };
		}
		return { state: s.kind };
	}

	/**
	 * Checks every synced path once this session (the first read of the
	 * artifacts, or the first background tick): a restart finds where each
	 * stands, and pushes a version a server that stopped never sent. True
	 * when this call was that check.
	 */
	async start(): Promise<boolean> {
		if (this.#checked || this.io.signal.aborted) return false;
		this.#checked = true;
		await this.check();
		return true;
	}

	/**
	 * Whether something is owed to GitHub (CAR-617: the session is held open
	 * for it): a version attached or a sync turned on and not dealt with
	 * yet, or one a check found GitHub lacks, until it lands or fails for
	 * good. A check that only failed to read GitHub owes nothing.
	 */
	get pending(): boolean {
		return this.#owed.size > 0;
	}

	/**
	 * Checks every synced path: one that failed for good (no write access,
	 * refused) waits for a new version or a toggle instead; one gh's other
	 * account stopped is tried again, and with `refresh` (the reviewer's
	 * Refresh) one whose uploads went unanswered too.
	 */
	async check({ refresh = false } = {}): Promise<void> {
		if (refresh) {
			for (const key of lostUploads.keys()) {
				if (key.startsWith(`${this.io.store.ref}\0`)) lostUploads.delete(key);
			}
		}
		const links = await this.io.store.links();
		for (const [path, link] of links.paths) {
			if (!link.on) continue;
			// Under way already: its own outcome says.
			if (this.#busy(path)) continue;
			const s = this.#status.get(path);
			if (s?.kind === "failed" && !s.retrying && !s.recheck) {
				if (!(refresh && s.gaveUp)) continue;
			}
			// GitHub named a time: its retry is waiting for it.
			if (s?.kind === "failed" && (s.after ?? 0) > Date.now()) continue;
			this.#dirty.set(path, "check");
		}
		this.#kick();
	}

	/**
	 * `path` reads as synced on: checked once when this session hasn't yet
	 * (turned on by another machine of the reviewer's since this session's
	 * first check), so its "pushing" always ends.
	 */
	notice(path: string): void {
		if (this.io.signal.aborted || this.#busy(path)) return;
		if (this.#status.has(path) || !this.#checked) return;
		this.#dirty.set(path, "check");
		this.#kick();
	}

	/**
	 * `path` was just turned on (`change`), or the reviewer attached a new
	 * version of it (`version`): push it (after the one running).
	 */
	changed(path: string, why: "change" | "version" = "change"): void {
		deniedVersions.delete(this.#deniedKey(path));
		this.#cancelRetry(path);
		this.#status.delete(path);
		this.#owed.add(path);
		const was = this.#dirty.get(path);
		if (!was || WEIGHT[was] < WEIGHT[why]) this.#dirty.set(path, why);
		this.#kick();
	}

	/** `path` was turned off: nothing more is pushed for it (GitHub's copy stays). */
	forget(path: string): void {
		this.#generation.set(path, (this.#generation.get(path) ?? 0) + 1);
		this.#cancelRetry(path);
		this.#dirty.delete(path);
		this.#status.delete(path);
		this.#owed.delete(path);
	}

	/** Resolves once nothing is being pushed (tests, and a caller that must see the result). */
	async idle(): Promise<void> {
		for (let run = this.#running; run !== null; run = this.#running) {
			await run;
		}
	}

	#cancelRetry(path: string): void {
		this.#retry.get(path)?.cancel();
		this.#retry.delete(path);
	}

	#kick(): void {
		if (this.#running || this.#dirty.size === 0 || this.io.signal.aborted) {
			return;
		}
		this.#running = this.#drain().finally(() => {
			this.#running = null;
			this.#current = null;
			this.#kick();
		});
	}

	async #drain(): Promise<void> {
		while (this.#dirty.size > 0 && !this.io.signal.aborted) {
			const [path, why] = this.#dirty.entries().next().value as [string, Why];
			this.#dirty.delete(path);
			this.#current = path;
			let outcome: Outcome | null;
			try {
				outcome = await this.#push(path, why);
			} catch (error) {
				if (this.io.signal.aborted) return;
				outcome =
					error instanceof NoArtifactsAccess
						? { kind: "failed", reason: NO_ACCESS, retrying: false }
						: {
								kind: "failed",
								reason:
									error instanceof GhError
										? UNAVAILABLE
										: `Couldn't push: ${error instanceof Error ? error.message : String(error)}`,
								retrying: true,
							};
				// GitHub's rate limit: not before the time it names.
				const named =
					error instanceof RateLimited ? error.until(Date.now()) : null;
				if (named !== null && outcome.kind === "failed") outcome.after = named;
			}
			// A failure for good may be another account's answer (its 404 on a
			// read): said as that, so switching back and a Refresh tries it.
			if (outcome?.kind === "failed" && !outcome.retrying) {
				const mine = await this.#asViewer().catch(() => true);
				if (this.io.signal.aborted) return;
				if (!mine) {
					deniedVersions.delete(this.#deniedKey(path));
					outcome = otherAccount;
				}
			}
			this.#current = null;
			// Changed again while it ran: the next round says.
			if (this.#dirty.has(path)) continue;
			if (!outcome) {
				// Turned off elsewhere: nothing of it waits or is owed any more.
				this.#cancelRetry(path);
				this.#status.delete(path);
				this.#owed.delete(path);
				continue;
			}
			this.#status.set(path, outcome);
			if (outcome.kind === "failed" && outcome.retrying) {
				this.#scheduleRetry(path, outcome.after);
			} else {
				this.#cancelRetry(path);
				this.#owed.delete(path);
			}
		}
	}

	/** Whether gh is signed in as the viewer now: asked, never a kept login. */
	async #asViewer(): Promise<boolean> {
		const { login } = await fetchViewer(this.io.signal);
		return slugify(login) === this.io.viewer;
	}

	#scheduleRetry(path: string, after?: number): void {
		const tries = (this.#retry.get(path)?.tries ?? 0) + 1;
		this.#retry.get(path)?.cancel();
		// The backoff, or longer when GitHub named a time to come back.
		const ms = Math.max(
			Math.min(RETRY_FIRST_MS * 2 ** (tries - 1), RETRY_MAX_MS),
			Math.min((after ?? 0) - Date.now(), RETRY_NAMED_MAX_MS),
		);
		const later =
			this.io.later ??
			((run: () => void, wait: number) => {
				const timer = setTimeout(run, wait);
				timer.unref?.();
				return () => clearTimeout(timer);
			});
		const cancel = later(() => {
			if (this.io.signal.aborted) return;
			// Still waiting for this retry (not turned off or changed since).
			if (this.#retry.get(path)?.cancel !== cancel) return;
			if (!this.#dirty.has(path)) this.#dirty.set(path, "check");
			this.#kick();
		}, ms);
		this.#retry.set(path, { cancel, tries });
	}

	/** Pushes `path`'s sides; null when it is no longer synced. */
	async #push(path: string, why: Why): Promise<Outcome | null> {
		const { store, viewer } = this.io;
		const generation = this.#generation.get(path) ?? 0;
		const links = await store.links();
		const link = links.paths.get(path);
		if (!link?.on) return null;
		const versions = await store.read();
		const newest = newestOwn(versions, path, viewer);
		const ids = [newest.head?.id, newest.base?.id].join();
		// Denied for these very versions before (this process): a check
		// doesn't send them again; a new version or a toggle does.
		if (why === "check" && deniedVersions.get(this.#deniedKey(path)) === ids) {
			return { kind: "failed", reason: NO_ACCESS, retrying: false };
		}
		// Right before a write, which GitHub lacks: owed from here. gh signed
		// in as the viewer, and still on: a toggle off since (here, or in the
		// ref from another session of the reviewer's) stops it.
		const mayWrite = async (): Promise<May> => {
			this.#owed.add(path);
			const mine = await this.#asViewer();
			const on =
				(this.#generation.get(path) ?? 0) === generation &&
				(await store.links()).paths.get(path)?.on === true;
			if (!on) return "off";
			return mine ? "write" : "other-account";
		};
		const sides: [ArtifactVersion | null, string][] = [
			[newest.head, link.name],
			[newest.base, githubBaseName(link.name)],
		];
		let result: Outcome = { kind: "ok" };
		/** Uploads of this push that went unanswered: the other side's waits. */
		const unanswered = new Map<string, Upload>();
		for (const [version, name] of sides) {
			if (!version) continue;
			// A new version or a toggle: tried again however often it failed.
			if (why !== "check") lostUploads.delete(this.#lostKey(version.blob));
			const refusal = syncRefusal(version.mediaType);
			if (refusal !== null) {
				return { kind: "failed", reason: refusal, retrying: false };
			}
			const earlier = versions.filter(
				(v) =>
					v.path === path &&
					!v.origin &&
					v.reviewer === viewer &&
					v.side === version.side &&
					v.id !== version.id,
			);
			const side = await this.#side(
				name,
				version,
				earlier,
				links,
				why,
				mayWrite,
				unanswered,
			);
			if (side === null) return null;
			// The worse of the two: a failure (a retry waiting the worst),
			// then a change on GitHub, then in sync.
			if (
				(side.kind === "failed" &&
					(result.kind !== "failed" || side.retrying)) ||
				(side.kind === "changed" && result.kind === "ok")
			) {
				result = side;
			}
		}
		if (result.kind === "failed" && result.reason === NO_ACCESS) {
			deniedVersions.set(this.#deniedKey(path), ids);
		}
		return result;
	}

	/**
	 * One side: GitHub's newest version of `name`, then a write when it
	 * lacks `version`. Null when the path was turned off before the write.
	 */
	async #side(
		name: string,
		version: ArtifactVersion,
		/** The side's other local versions: GitHub's newest may be one of them. */
		earlier: readonly ArtifactVersion[],
		links: ArtifactLinks,
		why: Why,
		/** Asked right before the write. */
		mayWrite: () => Promise<May>,
		unanswered: Map<string, Upload>,
	): Promise<Outcome | null> {
		const { ref, signal, store } = this.io;
		const image = isGithubImageType(version.mediaType);
		/** The assets known to be `blob`'s bytes, the latest last. */
		const assetsOf = (blob: string): string[] => {
			const here = this.#assets.get(blob);
			return [...(links.assets.get(blob) ?? []), ...(here ? [here] : [])];
		};
		/** A version's text as pushed; null for an image never uploaded. */
		const textOf = async (v: ArtifactVersion): Promise<string | null> => {
			if (!isGithubImageType(v.mediaType)) {
				return new TextDecoder().decode(await this.io.blob(v.blob));
			}
			const id = assetsOf(v.blob).at(-1);
			return id === undefined ? null : githubImageBody(name, id);
		};
		/**
		 * Whether GitHub's `text` is version `v`: its text, or for an image
		 * one image that is its bytes, however GitHub's text writes it.
		 */
		const isVersion = async (text: string, v: ArtifactVersion) => {
			const own = await textOf(v);
			if (own !== null && hashOf(own) === hashOf(text)) return true;
			const id = isGithubImageType(v.mediaType) ? singleAssetImage(text) : null;
			return id !== null && assetsOf(v.blob).includes(id);
		};
		const isOurs = async (text: string) => {
			for (const v of [...earlier].reverse()) {
				if (await isVersion(text, v)) return true;
			}
			return false;
		};
		let body = await textOf(version);
		const known = links.numbers.get(name) ?? null;
		let number = known;
		// A 403 on either read throws (GhError): tried again later, never
		// taken for "deleted".
		let latest = number === null ? null : await this.#latest(number);
		if (latest === null) {
			// Not linked yet, or gone: an artifact of ours by this name may
			// be there all the same (pushed by another server of ours, or a
			// write whose answer was lost).
			const found = await this.#find(name);
			if (found !== null && found !== number) {
				number = found;
				await store.link(name, found);
				latest = await this.#latest(found);
			} else if (found === null && known !== null && why === "check") {
				// Ours was there and was deleted on GitHub: not pushed again
				// by a check (the reviewer's copy stays as it is).
				return { kind: "failed", reason: DELETED, retrying: false };
			}
		}
		if (latest) {
			if (await isVersion(latest.body, version)) return { kind: "ok" };
			// GitHub may show these very bytes already, uploaded elsewhere or
			// its record lost: then nothing is uploaded again.
			if (image) {
				const recorded = new Set([
					...[...links.assets.values()].flat(),
					...this.#assets.values(),
				]);
				if (await this.#adopts(latest.body, version, recorded)) {
					return { kind: "ok" };
				}
			}
			// GitHub's newest is an earlier one of ours: ours is newer, sent.
			// One that is none of ours (an edit on GitHub, or another server
			// of the reviewer's with a version not here yet) is not
			// overwritten by an older one: it stays, said ("changed"), until
			// the reviewer attaches a new version, or unless ours is from a
			// later second (GitHub's times have no milliseconds).
			if (why !== "version" && !(await isOurs(latest.body))) {
				const ours = Math.floor(Date.parse(version.at) / 1000) * 1000;
				if (!(ours > Date.parse(latest.at))) return { kind: "changed" };
			}
		}
		if (body === null && image) {
			const up = await this.#upload(name, version, unanswered, mayWrite);
			if (up.kind === "off") return null;
			if (up.kind === "other-account") return otherAccount;
			if (up.kind === "denied") {
				return { kind: "failed", reason: NO_ACCESS, retrying: false };
			}
			if (up.kind === "refused") {
				return { kind: "failed", reason: up.reason, retrying: false };
			}
			if (up.kind === "gave-up") {
				return {
					kind: "failed",
					reason: UNCONFIRMED,
					retrying: false,
					gaveUp: true,
				};
			}
			if (up.kind === "unknown") {
				return {
					kind: "failed",
					reason: up.reason,
					retrying: true,
					...(up.after === undefined ? {} : { after: up.after }),
				};
			}
			body = githubImageBody(name, up.id);
		}
		// Right before the write (an upload takes a while).
		const may = await mayWrite();
		if (may === "off") return null;
		if (may === "other-account") return otherAccount;
		if (body === null) return { kind: "ok" };
		const put = await putArtifact(ref, name, body, this.io.head(), signal);
		if (put.kind === "ok") {
			const n = put.number ?? (await this.#find(name));
			if (n !== null) await store.link(name, n);
			return { kind: "ok" };
		}
		if (put.kind === "denied") {
			return { kind: "failed", reason: NO_ACCESS, retrying: false };
		}
		if (put.kind === "refused") {
			return { kind: "failed", reason: put.reason, retrying: false };
		}
		// It may have landed: read back before anything is sent again.
		const n = number ?? (await this.#find(name).catch(() => null));
		if (n !== null) {
			const back = await this.#latest(n).catch(() => null);
			if (back && hashOf(back.body) === hashOf(body)) {
				await store.link(name, n);
				return { kind: "ok" };
			}
		}
		return {
			kind: "failed",
			reason: put.reason,
			retrying: true,
			...(put.after === undefined ? {} : { after: put.after }),
		};
	}

	#lostKey(blob: string): string {
		return `${this.io.store.ref}\0${blob}`;
	}

	/**
	 * Uploads `version`'s bytes, only its own (the blob the toggled path's
	 * version names), and records the asset before anything shows it.
	 * Everything read from GitHub or git comes before `mayWrite`, so a
	 * toggle off or another account then uploads nothing.
	 */
	async #upload(
		name: string,
		version: ArtifactVersion,
		/** This push's uploads that went unanswered, by blob. */
		unanswered: Map<string, Upload>,
		mayWrite: () => Promise<May>,
	): Promise<Uploaded> {
		const key = this.#lostKey(version.blob);
		if ((lostUploads.get(key) ?? 0) >= UPLOAD_TRIES) return { kind: "gave-up" };
		const before = unanswered.get(version.blob);
		if (before) return before;
		const bytes = await this.io.blob(version.blob);
		if (!artifactContentMatches(version.mediaType, bytes)) {
			return { kind: "refused", reason: NOT_THE_IMAGE };
		}
		this.#repoId ??= await fetchRepoId(this.io.ref, this.io.signal);
		const may = await mayWrite();
		if (may === "off") return { kind: "off" };
		if (may === "other-account") return { kind: "other-account" };
		const up = await uploadAsset(
			this.#repoId,
			{ name, mediaType: version.mediaType, bytes },
			this.io.signal,
		);
		if (up.kind === "unknown") {
			unanswered.set(version.blob, up);
			if (up.lost) {
				const tries = (lostUploads.get(key) ?? 0) + 1;
				lostUploads.set(key, tries);
				if (tries >= UPLOAD_TRIES) return { kind: "gave-up" };
			}
		}
		if (up.kind === "ok") {
			lostUploads.delete(key);
			// Kept here first: a record that fails to write never uploads twice.
			this.#assets.set(version.blob, up.id);
			await this.io.store.recordAsset(version.blob, up.id);
		}
		return up;
	}

	/**
	 * Whether `body` is one image holding `version`'s bytes, by an asset
	 * not recorded for any blob: read once, and recorded when it is.
	 */
	async #adopts(
		body: string,
		version: ArtifactVersion,
		recorded: ReadonlySet<string>,
	): Promise<boolean> {
		const id = singleAssetImage(body);
		if (id === null || recorded.has(id)) return false;
		const seen = `${this.#lostKey(version.blob)}\0${id}`;
		if (otherBytes.has(seen)) return false;
		const got = await downloadAsset(id, {
			maxBytes: ARTIFACT_LIMITS.fileBytes,
			signal: this.io.signal,
		});
		if (
			got.kind !== "ok" ||
			!got.bytes.equals(await this.io.blob(version.blob))
		) {
			otherBytes.add(seen);
			return false;
		}
		this.#assets.set(version.blob, id);
		await this.io.store.recordAsset(version.blob, id);
		return true;
	}

	/**
	 * GitHub's newest version of artifact `number`, or null when it is gone
	 * (404). Not readable (a 403) throws: it proves nothing, tried again.
	 */
	async #latest(number: number): Promise<Latest | null> {
		const got = await readArtifactVersions(
			this.io.ref,
			number,
			this.io.signal,
			1,
		);
		if (got.kind === "unavailable") {
			throw new GhError("GitHub didn't let us read the artifact (403)");
		}
		const v = got.kind === "ok" ? got.versions.at(-1) : undefined;
		return v ? { body: v.body, at: v.at } : null;
	}

	/**
	 * The number of the viewer's own artifact named `name` on the PR, or
	 * null, every page of the list read (at most FIND_PAGES). A 403 throws
	 * (tried again); a 404 is no artifacts for this viewer here at all.
	 */
	async #find(name: string): Promise<number | null> {
		for (let page = 1; page <= FIND_PAGES; page++) {
			const list = await fetchArtifactList(this.io.ref, {
				signal: this.io.signal,
				page,
			});
			if (list.kind === "unavailable") {
				if (list.status === 404) throw new NoArtifactsAccess();
				throw new GhError("GitHub didn't let us read the artifacts (403)");
			}
			if (list.kind !== "ok") return null;
			const mine = list.artifacts.find(
				(a) => a.name === name && slugify(a.creator) === this.io.viewer,
			);
			if (mine) return mine.number;
			if (!list.more) return null;
		}
		return null;
	}
}
