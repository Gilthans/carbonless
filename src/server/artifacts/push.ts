import { createHash } from "node:crypto";
import {
	type ArtifactFileView,
	type ArtifactSync,
	type ArtifactSyncState,
	type ArtifactVersion,
	displayLabel,
	githubArtifactName,
	githubBaseName,
} from "../../shared/artifacts.js";
import { GhError, type PrRef, runGhOnce } from "../gh.js";
import { slugify } from "../slug.js";
import {
	API_VERSION,
	fetchArtifactList,
	fetchArtifactVersions,
	isRateLimit,
} from "./github.js";
import type { ArtifactLinks, ArtifactStore } from "./store.js";

/**
 * Pushing the reviewer's artifacts to the PR's GitHub artifacts (CAR-613,
 * step 2 of the two-way sync CAR-560; docs/superpowers/specs/2026-12-04-
 * review-artifacts-design.md, "GitHub artifacts (push)"). Only a path the
 * reviewer turned sync on for (their click, `artifact-sync`) is written,
 * only its Markdown, only as the viewer's own artifact (GitHub keys one by
 * creator and name), and never deleted from here.
 *
 * No outbox: each push reconciles against GitHub. It reads the linked
 * artifact's newest version first and writes only when GitHub lacks the
 * newest local version (by its text) and holds nothing newer of its own.
 * After a write that may have landed (a 5xx, a lost answer, the rate
 * limit) it reads back before anything is sent again, so a version is
 * never posted twice, and two crb servers of the same reviewer converge.
 */

/** The first wait after a push GitHub may take later, then doubled up to the max. */
export const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;

const NO_ACCESS = "No write access to the PR's artifacts";
const UNAVAILABLE = "GitHub is unavailable; tried again later";
const DELETED = "Deleted on GitHub; a new version pushes it again";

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

/** Why a path is pushed: a new version or the toggle (`change`), or a check (session start, Refresh). */
type Why = "change" | "check";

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
	/** A 5xx, the rate limit or no answer: it may have landed; read back. */
	| { kind: "unknown"; reason: string };

/** The text a hash compares: line ends and trailing blanks don't count (GitHub may change them). */
const norm = (text: string) => text.replace(/\r\n?/g, "\n").trimEnd();
const hashOf = (text: string) =>
	createHash("sha256").update(norm(text)).digest("hex");

/**
 * The newest local version of each side of `path`, the viewer's own (never
 * an import, never another reviewer's), from `versions` (oldest first).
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
		if (v.side === "head") head = v;
		else base = v;
	}
	return { head, base };
}

/**
 * Each of the viewer's own artifact paths in `files` (an artifacts view's)
 * and its sync: the toggle and what the pushes are doing (`push`), or why
 * it can't sync (not Markdown, no valid name). Another reviewer's files and
 * imports have none (an import is GitHub's own: the page locks its toggle).
 */
export function syncStates(
	files: readonly ArtifactFileView[],
	viewer: string,
	links: ArtifactLinks,
	push: Pick<GithubArtifactPush, "stateOf" | "notice">,
): ArtifactSync[] {
	// Per path: the media type of the viewer's newest version shown.
	const types = new Map<string, { type: string; at: string }>();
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
			const was = types.get(v.path);
			if (!was || was.at < v.at)
				types.set(v.path, { type: v.mediaType, at: v.at });
		}
	}
	return [...types].map(([path, { type }]): ArtifactSync => {
		const link = links.paths.get(path);
		const name = link?.name ?? null;
		const number = link ? (links.numbers.get(link.name) ?? null) : null;
		const at = { path, name, number };
		if (type !== "text/markdown") {
			return {
				...at,
				state: "unsupported",
				reason: "Only Markdown syncs to GitHub",
			};
		}
		if (link?.on) {
			push.notice(path);
			return { ...at, ...push.stateOf(path) };
		}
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
async function putArtifact(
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
		return { kind: "unknown", reason: UNAVAILABLE };
	}
	if (status === 404 || status === 403) return { kind: "denied" };
	if (status === 429 || status >= 500) {
		return { kind: "unknown", reason: UNAVAILABLE };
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

/** A push's outcome on one side. */
type Outcome =
	| { kind: "ok" }
	| { kind: "failed"; reason: string; retrying: boolean };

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
	#checked = false;
	constructor(private readonly io: PushIo) {}

	/** Whether a push or check of `path` is waiting or under way. */
	#busy(path: string): boolean {
		return this.#dirty.has(path) || this.#current === path;
	}

	/**
	 * What `path` (synced on) is doing: pushing (or not yet checked this
	 * session: never "in sync" before GitHub said so), in sync, or failed.
	 */
	stateOf(path: string): ArtifactSyncState {
		if (this.#busy(path)) return { state: "pushing" };
		const s = this.#status.get(path);
		if (!s) return { state: "pushing" };
		return s.kind === "ok"
			? { state: "ok" }
			: { state: "failed", reason: s.reason, retrying: s.retrying };
	}

	/**
	 * Checks every synced path once this session (the first read of the
	 * artifacts): a restart finds where each stands, and pushes a version
	 * a server that stopped never sent.
	 */
	async start(): Promise<void> {
		if (this.#checked || this.io.signal.aborted) return;
		this.#checked = true;
		await this.check();
	}

	/**
	 * Checks every synced path (a Refresh): one that failed for good (no
	 * write access, refused) waits for a new version or a toggle instead.
	 */
	async check(): Promise<void> {
		const links = await this.io.store.links();
		for (const [path, link] of links.paths) {
			if (!link.on) continue;
			// Under way already: its own outcome says.
			if (this.#busy(path)) continue;
			const s = this.#status.get(path);
			if (s?.kind === "failed" && !s.retrying) continue;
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

	/** `path` has a new version, or was just turned on: push it (after the one running). */
	changed(path: string): void {
		this.#cancelRetry(path);
		this.#status.delete(path);
		this.#dirty.set(path, "change");
		this.#kick();
	}

	/** `path` was turned off: nothing more is pushed for it (GitHub's copy stays). */
	forget(path: string): void {
		this.#cancelRetry(path);
		this.#dirty.delete(path);
		this.#status.delete(path);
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
				outcome = {
					kind: "failed",
					reason:
						error instanceof GhError
							? UNAVAILABLE
							: `Couldn't push: ${error instanceof Error ? error.message : String(error)}`,
					retrying: true,
				};
			}
			this.#current = null;
			// Changed again while it ran: the next round says.
			if (this.#dirty.has(path)) continue;
			if (!outcome) {
				this.#status.delete(path);
				continue;
			}
			this.#status.set(path, outcome);
			if (outcome.kind === "ok") this.#cancelRetry(path);
			else if (outcome.retrying) this.#scheduleRetry(path);
			else this.#cancelRetry(path);
		}
	}

	#scheduleRetry(path: string): void {
		const tries = (this.#retry.get(path)?.tries ?? 0) + 1;
		this.#retry.get(path)?.cancel();
		const ms = Math.min(RETRY_FIRST_MS * 2 ** (tries - 1), RETRY_MAX_MS);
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
		const links = await store.links();
		const link = links.paths.get(path);
		if (!link?.on) return null;
		const versions = await store.read();
		const newest = newestOwn(versions, path, viewer);
		const sides: [ArtifactVersion | null, string][] = [
			[newest.head, link.name],
			[newest.base, githubBaseName(link.name)],
		];
		let result: Outcome = { kind: "ok" };
		for (const [version, name] of sides) {
			if (!version) continue;
			if (version.mediaType !== "text/markdown") {
				return {
					kind: "failed",
					reason: "Only Markdown syncs to GitHub",
					retrying: false,
				};
			}
			const earlier = versions.filter(
				(v) =>
					v.path === path &&
					!v.origin &&
					v.reviewer === viewer &&
					v.side === version.side &&
					v.id !== version.id,
			);
			const side = await this.#side(name, version, earlier, links, why);
			// The worse of the two: a retry waiting beats a failure for good.
			if (side.kind === "failed" && (result.kind === "ok" || side.retrying)) {
				result = side;
			}
		}
		return result;
	}

	/** One side: GitHub's newest version of `name`, then a write when it lacks `version`. */
	async #side(
		name: string,
		version: ArtifactVersion,
		/** The side's other local versions: GitHub's newest may be one of them. */
		earlier: readonly ArtifactVersion[],
		links: ArtifactLinks,
		why: Why,
	): Promise<Outcome> {
		const { ref, signal, store } = this.io;
		const body = new TextDecoder().decode(await this.io.blob(version.blob));
		const known = links.numbers.get(name) ?? null;
		let number = known;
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
			const there = hashOf(latest.body);
			if (there === hashOf(body)) return { kind: "ok" };
			// GitHub's newest is an earlier one of ours: ours is newer, sent.
			// One that is none of ours (another server of the reviewer's with
			// a version not here yet, or an edit on GitHub) is not overwritten
			// by an older one: it stays unless ours is from a later second
			// (GitHub's times have no milliseconds).
			if (!(await this.#isOurs(there, earlier))) {
				const ours = Math.floor(Date.parse(version.at) / 1000) * 1000;
				if (!(ours > Date.parse(latest.at))) return { kind: "ok" };
			}
		}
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
		return { kind: "failed", reason: put.reason, retrying: true };
	}

	/** Whether text with hash `hash` is one of `versions`' (their blobs read). */
	async #isOurs(
		hash: string,
		versions: readonly ArtifactVersion[],
	): Promise<boolean> {
		for (const v of [...versions].reverse()) {
			const text = new TextDecoder().decode(await this.io.blob(v.blob));
			if (hashOf(text) === hash) return true;
		}
		return false;
	}

	/** GitHub's newest version of artifact `number`, or null when it is gone. */
	async #latest(number: number): Promise<Latest | null> {
		const got = await fetchArtifactVersions(
			this.io.ref,
			number,
			this.io.signal,
			1,
		);
		const v = got?.versions.at(-1);
		return v ? { body: v.body, at: v.at } : null;
	}

	/** The number of the viewer's own artifact named `name` on the PR, or null. */
	async #find(name: string): Promise<number | null> {
		const list = await fetchArtifactList(this.io.ref, {
			signal: this.io.signal,
		});
		if (list.kind !== "ok") return null;
		const mine = list.artifacts.find(
			(a) => a.name === name && slugify(a.creator) === this.io.viewer,
		);
		return mine?.number ?? null;
	}
}
