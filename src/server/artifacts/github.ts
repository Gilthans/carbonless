import {
	ARTIFACT_LIMITS,
	type ArtifactOrigin,
	artifactContentMatches,
	displayLabel,
	type GithubArtifactsState,
	type GithubArtifactType,
	type GithubSkipped,
	githubArtifactPath,
	githubMediaType,
	isSafeLabel,
	ORIGIN_LIMITS,
	originKey,
} from "../../shared/artifacts.js";
import {
	githubImageTypeOf,
	singleAssetImage,
} from "../../shared/githubAssets.js";
import { GhError, type PrRef, runGh } from "../gh.js";
import { slugify } from "../slug.js";
import { type Download, downloadAsset } from "./assets.js";
import type { ArtifactStore, ImportItem } from "./store.js";
import { syncHash } from "./syncHash.js";

/**
 * GitHub's PR artifacts, pulled into the review (CAR-575, step 1 of the
 * two-way sync CAR-560; docs/superpowers/specs/2026-12-04-review-artifacts-design.md,
 * "GitHub artifacts (pull)"). Reads only: nothing here writes to GitHub.
 *
 * Everything GitHub sends is untrusted text. Names and logins reach paths
 * only through githubArtifactPath (isArtifactPath), the rest only as
 * text; argv is built as an array; numbers are checked integers.
 */

/** The API version the artifacts endpoints need (the spike's). */
export const API_VERSION = "2026-03-10";

/** Pulls come at least this far apart on their own (a Refresh forces one). */
const MIN_PULL_GAP_MS = 30_000;
/** After GitHub says it has no artifacts for this viewer, quiet for this long. */
const UNAVAILABLE_BACKOFF_MS = 10 * 60_000;
/** After a read of GitHub fails, when it names no time to come back. */
const FAILED_BACKOFF_MS = 10 * 60_000;
/** The longest a time GitHub names is waited (its limits reset hourly). */
const NAMED_BACKOFF_MAX_MS = 60 * 60_000;

/** The list's page size (more is said by the Link header). */
const LIST_PAGE = 100;

/** One artifact of the list: its latest version, as GitHub sends it. */
export interface ListedArtifact {
	number: number;
	name: string;
	creator: string;
	type: GithubArtifactType;
	/** GitHub's `updated_at`: changes with every new version. */
	updatedAt: string;
	commit: string | null;
	actor: string;
	/** The latest version's text, as the list sends it. */
	body: string;
}

/** One version of an artifact (the per-artifact GET). */
export interface ReadVersion {
	version: number;
	commit: string | null;
	actor: string;
	at: string;
	body: string;
}

type ListRead =
	| { kind: "unchanged" }
	| { kind: "unavailable"; status: number }
	| {
			kind: "ok";
			etag: string | null;
			artifacts: ListedArtifact[];
			/** Entries of the page the pull can't use, each said as skipped. */
			odd: GithubSkipped[];
			/** GitHub's `Link: rel="next"`: more exist, so a missing one proves nothing. */
			more: boolean;
	  };

interface Answer {
	status: number;
	etag: string | null;
	/** The response's header lines. */
	head: string;
	body: string;
}

/** GitHub's rate limit (a 403 that is not "none for you"): tried again later. */
export class RateLimited extends GhError {
	constructor(
		message: string,
		/** The answer's header lines: they say when to come back. */
		private readonly head: string,
	) {
		super(message);
	}

	/** When GitHub says to ask again (epoch ms), or null when it doesn't. */
	until(now: number): number | null {
		const after = /^retry-after:[ \t]*(\d+)/im.exec(this.head)?.[1];
		if (after) return now + Number(after) * 1000;
		if (!/^x-ratelimit-remaining:[ \t]*0[ \t]*$/im.test(this.head)) return null;
		const reset = /^x-ratelimit-reset:[ \t]*(\d+)/im.exec(this.head)?.[1];
		return reset ? Number(reset) * 1000 : null;
	}
}

/** Until when a failed read keeps the pull quiet. */
function quietAfter(error: GhError, now: number): number {
	const named = error instanceof RateLimited ? error.until(now) : null;
	return named !== null && named > now
		? Math.min(named, now + NAMED_BACKOFF_MAX_MS)
		: now + FAILED_BACKOFF_MS;
}

/** Whether a 403 is the rate limit: its headers or its message say so. */
export const isRateLimit = (head: string, body: string): boolean =>
	/^x-ratelimit-remaining:[ \t]*0[ \t]*$/im.test(head) ||
	/^retry-after:/im.test(head) ||
	/rate limit/i.test(body.slice(0, 2000));

/** An ETag as a header value: quoted, no control characters (never sent otherwise). */
const ETAG = /^(?:W\/)?"[\x20\x21\x23-\x7e]{0,200}"$/;

/**
 * One GET of `path` with `gh api -i` (status and headers first), a 304,
 * 403 or 404 answered, not thrown: those mean "unchanged" and "not for
 * you". Anything else that fails is a GhError.
 */
async function read(
	path: string,
	opts: { etag?: string | null; signal?: AbortSignal; what: string },
): Promise<Answer> {
	const args = [
		"api",
		path,
		"-i",
		"-H",
		`X-GitHub-Api-Version: ${API_VERSION}`,
	];
	if (opts.etag && ETAG.test(opts.etag)) {
		args.push("-H", `If-None-Match: ${opts.etag}`);
	}
	const out = await runGh(args, {
		what: opts.what,
		signal: opts.signal,
		partial: (stdout) => /^HTTP\/\S+ (?:304|403|404)\b/.test(stdout),
	});
	const split = /\r?\n\r?\n/.exec(out);
	const head = split ? out.slice(0, split.index) : out;
	const body = split ? out.slice(split.index + split[0].length) : "";
	const status = Number(/^HTTP\/\S+ (\d{3})/.exec(head)?.[1]);
	if (!Number.isInteger(status)) {
		throw new GhError("gh returned an unexpected answer for the artifacts");
	}
	const etag = /^etag:[ \t]*(.+?)[ \t]*$/im.exec(head)?.[1] ?? null;
	if (status === 403 && isRateLimit(head, body)) {
		throw new RateLimited(
			"GitHub's rate limit is reached; it is tried again later",
			head,
		);
	}
	return { status, etag, head, body };
}

const rec = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const login = (v: unknown): string => str(rec(v).login);

function json(text: string, what: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new GhError(`gh returned output that is not JSON (${what})`);
	}
}

/** The commit GitHub names: 40 or 64 lowercase hex, else none. */
const commitOf = (v: unknown): string | null =>
	typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v) ? v : null;

/**
 * The PR's artifacts, every one's latest version (`commit_oid=all`: also
 * those on commits other than the head), with the ETag of the answer.
 * With `etag`, a 304 answers `unchanged` and costs no rate limit.
 */
export async function fetchArtifactList(
	ref: PrRef,
	opts: { etag?: string | null; signal?: AbortSignal; page?: number } = {},
): Promise<ListRead> {
	const page = opts.page && opts.page > 1 ? `&page=${opts.page}` : "";
	const answer = await read(
		`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/artifacts?commit_oid=all&per_page=${LIST_PAGE}${page}`,
		{ ...opts, what: "the PR's artifacts" },
	);
	if (answer.status === 304) return { kind: "unchanged" };
	if (answer.status === 403 || answer.status === 404) {
		return { kind: "unavailable", status: answer.status };
	}
	const raw = json(answer.body, "the artifacts");
	if (!Array.isArray(raw)) {
		throw new GhError("gh returned an unexpected response for the artifacts");
	}
	const odd: GithubSkipped[] = [];
	const artifacts = raw.flatMap((item): ListedArtifact[] => {
		const a = rec(item);
		const who = {
			name: displayLabel(str(a.name)),
			creator: displayLabel(login(a.creator)),
		};
		if (
			typeof a.number !== "number" ||
			!Number.isSafeInteger(a.number) ||
			a.number <= 0
		) {
			odd.push({ ...who, number: 0, reason: ODD_ENTRY });
			return [];
		}
		const type = a.type;
		if (type !== "generic" && type !== "embedded_html") {
			odd.push({ ...who, number: a.number, reason: ODD_TYPE });
			return [];
		}
		return [
			{
				number: a.number,
				name: str(a.name),
				creator: login(a.creator),
				type,
				updatedAt: str(a.updated_at),
				commit: commitOf(a.commit_oid),
				actor: login(a.updated_by_actor) || login(a.creator),
				body: str(a.body),
			},
		];
	});
	return {
		kind: "ok",
		etag: answer.etag,
		artifacts,
		odd,
		more: /^link:.*rel="next"/im.test(answer.head),
	};
}

/**
 * One artifact's versions, oldest first (at most
 * `ARTIFACT_LIMITS.importVersions`; `more` says older ones exist), or
 * null when it is gone (404) or not readable (403).
 */
async function fetchArtifactVersions(
	ref: PrRef,
	number: number,
	signal?: AbortSignal,
	perPage: number = ARTIFACT_LIMITS.importVersions,
): Promise<{ versions: ReadVersion[]; more: boolean } | null> {
	const got = await readArtifactVersions(ref, number, signal, perPage);
	return got.kind === "ok" ? got : null;
}

/**
 * fetchArtifactVersions, saying why there are none: `gone` (a 404, or no
 * such number), `unavailable` (a 403: permissions, SSO, a blip; it proves
 * nothing about the artifact).
 */
export async function readArtifactVersions(
	ref: PrRef,
	number: number,
	signal?: AbortSignal,
	perPage: number = ARTIFACT_LIMITS.importVersions,
): Promise<
	| { kind: "ok"; versions: ReadVersion[]; more: boolean }
	| { kind: "gone" }
	| { kind: "unavailable" }
> {
	if (!Number.isSafeInteger(number) || number <= 0) return { kind: "gone" };
	const answer = await read(
		`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/artifacts/${number}?per_page=${perPage}`,
		{ signal, what: "a PR artifact's versions" },
	);
	if (answer.status === 404) return { kind: "gone" };
	if (answer.status === 403) return { kind: "unavailable" };
	const raw = rec(json(answer.body, "the artifact's versions"));
	const list = Array.isArray(raw.versions) ? raw.versions : [];
	const versions = list.flatMap((item): ReadVersion[] => {
		const v = rec(item);
		if (
			typeof v.version !== "number" ||
			!Number.isSafeInteger(v.version) ||
			v.version <= 0
		) {
			return [];
		}
		return [
			{
				version: v.version,
				commit: commitOf(v.commit_oid),
				actor: login(v.actor),
				at: str(v.created_at),
				body: str(v.body),
			},
		];
	});
	// By version number, whatever order GitHub sends them in.
	versions.sort((x, y) => x.version - y.version);
	return { kind: "ok", versions, more: raw.has_next_page === true };
}

/** The first wait before an image that couldn't be read is asked for again; then doubled. */
export const IMAGE_RETRY_FIRST_MS = 60_000;
const IMAGE_RETRY_MAX_MS = 60 * 60_000;

/**
 * What a review's pulls remember of its images for as long as crb serves
 * (CAR-623), so a new session doesn't transfer them again.
 */
export interface PullMemory {
	/** Per asset: it has more bytes than this (not fetched while no more can be taken). */
	over: Map<string, number>;
	/** `<asset> <media type>` whose bytes turned out not to be that image. */
	wrong: Set<string>;
	/**
	 * Per artifact number with an image that couldn't be read: not read again
	 * before `until` (unless GitHub's changes, or a Refresh); `rows` says so
	 * meanwhile.
	 */
	retries: Map<
		number,
		{ tries: number; until: number; updatedAt: string; rows: GithubSkipped[] }
	>;
}

export const newPullMemory = (): PullMemory => ({
	over: new Map(),
	wrong: new Set(),
	retries: new Map(),
});

const memories = new Map<string, PullMemory>();

/** The memory of the review and reviewer `key`, this process's. */
export function pullMemory(key: string): PullMemory {
	let memory = memories.get(key);
	if (!memory) {
		memory = newPullMemory();
		memories.set(key, memory);
	}
	return memory;
}

/** What the pull needs of its surroundings. */
export interface PullIo {
	ref: PrRef;
	store: ArtifactStore;
	/** The review's head now: where a version with no usable commit is attached. */
	head: () => string;
	/** Whether the review's repository holds this commit. */
	hasCommit: (oid: string) => Promise<boolean>;
	/** The PR's page on GitHub (the artifacts' link is under it). */
	prUrl: () => string;
	signal: AbortSignal;
	now?: () => number;
	/**
	 * The viewer's synced artifacts (CAR-613): GitHub's artifacts of the
	 * viewer's (`viewer`, their slug) by these names, or with these numbers,
	 * are the GitHub side of the viewer's own toggles. A version of one is
	 * imported only when its text (`syncHash`) is none of `hashes`, the
	 * viewer's own versions of their synced paths: what the toggle pushed
	 * never comes back, an edit made on GitHub does (it is shown, never
	 * hidden or overwritten).
	 */
	own?: () => Promise<{
		names: ReadonlySet<string>;
		numbers: ReadonlySet<number>;
		hashes: ReadonlySet<string>;
	}>;
	viewer?: string;
	/** Kept past this session (pullMemory); else this pull's own. */
	memory?: PullMemory;
}

const ODD_ENTRY = "Not a valid artifact";
const ODD_TYPE = "Type not supported";
const MORE_ARTIFACTS =
	"More than 100 artifacts on GitHub: the rest aren't read";
const UNREADABLE = "Couldn't be read, tried again later";

/** Reasons the list pass gives (said again on every full read). */
const LIST_PASS = new Set([
	"Name can't be a path",
	"Too many artifacts",
	ODD_ENTRY,
	ODD_TYPE,
	MORE_ARTIFACTS,
]);

const MiB = (n: number) => `${n / (1024 * 1024)} MiB`;

/**
 * The review's pull of GitHub's artifacts: one per session, run in the
 * background (start) on the review's refresh cycle. State lives here
 * (the answer's ETag, what was seen, what was skipped); what is imported
 * lives in the reviewer's artifacts ref, which is also what makes a pull
 * idempotent: a version is imported once, by (number, version).
 */
export class GithubArtifactPull {
	#state: GithubArtifactsState["state"] = "pending";
	#error: string | null = null;
	#skipped: GithubSkipped[] = [];
	#removed = new Set<number>();
	#etag: string | null = null;
	/**
	 * The ETag of the last list GitHub answered, kept or not (`changes`);
	 * undefined before the first.
	 */
	#listed: string | null | undefined;
	/** A list failed or was unavailable before the first answer. */
	#missed = false;
	#changes = 0;
	/** Per artifact number: the `updated_at` fully dealt with this session. */
	#settled = new Map<number, string>();
	#running: Promise<void> | null = null;
	#isRunning = false;
	#lastStart = Number.NEGATIVE_INFINITY;
	#quietUntil = 0;
	#again = false;
	/** A forced pull is coming (expect): busy until it has run. */
	#expected = false;
	/** The pull under way was asked for with `force`. */
	#forced = false;
	readonly #memory: PullMemory;
	constructor(private readonly io: PullIo) {
		this.#memory = io.memory ?? newPullMemory();
	}

	#now = () => (this.io.now ?? Date.now)();

	get state(): GithubArtifactsState {
		const url = this.io.prUrl();
		return {
			state: this.#state,
			busy: this.#isRunning || this.#expected,
			error: this.#state === "error" ? this.#error : null,
			url: url ? url.replace(/\/+$/, "") : null,
			skipped: this.#skipped,
		};
	}

	/**
	 * How many times GitHub's list has read changed this session, whoever
	 * asked for the pull: an answer (not a 304) with another ETag than the
	 * last one's. A list asked again in full for an artifact that couldn't
	 * be read is not a change, and nor is the first answer (the push checks
	 * then anyway), unless one failed before it.
	 */
	get changes(): number {
		return this.#changes;
	}

	/** The numbers of imported artifacts GitHub no longer lists. */
	get removed(): ReadonlySet<number> {
		return this.#removed;
	}

	/**
	 * Says a forced pull will start soon (a Refresh, once the snapshot has
	 * moved): until then the state reads busy, so a page that asks in
	 * between keeps asking instead of stopping on the answer from before.
	 */
	expect(): void {
		if (!this.io.signal.aborted) this.#expected = true;
	}

	/**
	 * Starts a pull unless one is running (it then reads once more after
	 * it, with `force`), or the last was under MIN_PULL_GAP_MS ago, or
	 * GitHub said a while ago there are none for this viewer, or a read
	 * failed (until the time its rate limit names, else 10 minutes).
	 * `force` (a Refresh) ignores the waits.
	 */
	start(force = false): void {
		if (force) this.#expected = false;
		if (this.io.signal.aborted) return;
		if (this.#isRunning) {
			if (force) this.#again = true;
			return;
		}
		const now = this.#now();
		if (!force && now < this.#quietUntil) return;
		if (!force && now - this.#lastStart < MIN_PULL_GAP_MS) return;
		this.#lastStart = now;
		this.#forced = force;
		this.#isRunning = true;
		this.#running = this.#run().finally(() => {
			this.#isRunning = false;
			this.#running = null;
			if (this.#again && !this.io.signal.aborted) {
				this.#again = false;
				this.start(true);
			}
		});
	}

	/** Resolves when no pull is running (tests, and a caller that must see its result). */
	async idle(): Promise<void> {
		while (this.#isRunning && this.#running) await this.#running;
	}

	async #run(): Promise<void> {
		try {
			await this.#pull();
		} catch (error) {
			if (this.io.signal.aborted) return;
			this.#state = "error";
			this.#error = error instanceof Error ? error.message : String(error);
			if (this.#listed === undefined) this.#missed = true;
			// GitHub's reads only: a store that failed is tried next cycle.
			if (error instanceof GhError) {
				this.#quietUntil = quietAfter(error, this.#now());
			}
		}
	}

	async #pull(): Promise<void> {
		const { ref, signal } = this.io;
		// An image due to be asked for again: the list in full (a 304 would
		// end the pull before it).
		const due = [...this.#memory.retries.values()].some(
			(r) => this.#forced || this.#now() >= r.until,
		);
		const list = await fetchArtifactList(ref, {
			etag: due ? null : this.#etag,
			signal,
		});
		this.#quietUntil = 0;
		if (list.kind === "unchanged") {
			// The 304 proves the last good answer still holds: an error since
			// (a read that failed) is over, whatever it was.
			this.#state = "ok";
			this.#error = null;
			return;
		}
		if (list.kind === "unavailable") {
			// The feature isn't there for this viewer: not an error, and not
			// asked again soon. A copy kept from before stays as it was.
			this.#state = "unavailable";
			this.#etag = null;
			this.#quietUntil = this.#now() + UNAVAILABLE_BACKOFF_MS;
			if (this.#listed === undefined) this.#missed = true;
			return;
		}
		const changed =
			this.#listed === undefined
				? this.#missed
				: !list.etag || list.etag !== this.#listed;
		if (changed) this.#changes++;
		this.#listed = list.etag;
		const imported = await this.#import(list);
		// With no next page the list is whole: what it lacks was deleted.
		if (!list.more) {
			const listed = new Set([
				...list.artifacts.map((a) => a.number),
				...list.odd.map((o) => o.number),
			]);
			this.#removed = new Set(
				[...imported.numbers].filter((n) => !listed.has(n)),
			);
			for (const n of this.#memory.retries.keys()) {
				if (!listed.has(n)) this.#memory.retries.delete(n);
			}
		}
		// The rate limit met among the images: what was read is kept, and
		// GitHub is left until the time it names.
		if (imported.limited) {
			this.#etag = null;
			throw imported.limited;
		}
		// Only now, and only when every artifact was read: one that wasn't is
		// asked for again (a 304 would skip it) on the next cycle.
		this.#etag = imported.complete ? list.etag : null;
		this.#error = null;
		this.#state = "ok";
	}

	/** Puts off `a`, whose images couldn't all be read, longer each time. */
	#postpone(a: ListedArtifact, rows: GithubSkipped[], named?: number): void {
		const was = this.#memory.retries.get(a.number);
		const tries = was?.updatedAt === a.updatedAt ? was.tries + 1 : 1;
		const wait = Math.min(
			IMAGE_RETRY_FIRST_MS * 2 ** (tries - 1),
			IMAGE_RETRY_MAX_MS,
		);
		this.#memory.retries.set(a.number, {
			tries,
			until: Math.max(this.#now() + wait, named ?? 0),
			updatedAt: a.updatedAt,
			rows,
		});
	}

	/** Imports what the list says is new; returns the numbers ever imported, whether every artifact was read, and the rate limit if it stopped the images. */
	async #import(page: Extract<ListRead, { kind: "ok" }>): Promise<{
		numbers: Set<number>;
		complete: boolean;
		limited?: RateLimited;
	}> {
		const { store, signal } = this.io;
		// Read after the list: a push that landed before it was answered had
		// its name recorded before it was sent (the toggle writes it), so
		// the viewer's own synced artifacts are known here, never imported.
		const own = (await this.io.own?.()) ?? {
			names: new Set<string>(),
			numbers: new Set<number>(),
			hashes: new Set<string>(),
		};
		const linked = (a: ListedArtifact) =>
			own.numbers.has(a.number) ||
			(this.io.viewer !== undefined &&
				slugify(a.creator) === this.io.viewer &&
				own.names.has(a.name));
		const listed = page.artifacts;
		const have = await store.importState();
		const skipped: GithubSkipped[] = [...page.odd];
		if (page.more) {
			skipped.push({
				name: "",
				creator: "",
				number: 0,
				reason: MORE_ARTIFACTS,
			});
		}
		const items: (ImportItem & { sort: [string, number] })[] = [];
		let budget = ARTIFACT_LIMITS.importBytes - have.bytes;
		let room = ARTIFACT_LIMITS.importTotal - have.keys.size;
		const pins = new Set(have.claimedPins);
		let taken = 0;
		const work: ListedArtifact[] = [];
		const shown = (a: ListedArtifact) => ({
			name: displayLabel(a.name),
			creator: displayLabel(a.creator),
			number: a.number,
		});
		for (const a of listed) {
			const who = shown(a);
			const path = isSafeLabel(a.creator, ORIGIN_LIMITS.login)
				? githubArtifactPath(a.creator, a.name, a.type)
				: null;
			if (!path || !isSafeLabel(a.name, ORIGIN_LIMITS.name)) {
				skipped.push({ ...who, reason: "Name can't be a path" });
				continue;
			}
			// What is imported already never counts against the cap of new ones.
			if (
				!have.newestAt.has(a.number) &&
				++taken > ARTIFACT_LIMITS.importArtifacts
			) {
				skipped.push({ ...who, reason: "Too many artifacts" });
				continue;
			}
			// Imported already: the newest version we hold is not older than
			// the artifact's last update (compared as times: the two are
			// written differently), so nothing new is there to fetch.
			const stored = have.newestAt.get(a.number);
			const updated = Date.parse(a.updatedAt);
			// Nor is one with a newer version left out, so each session says it
			// (CAR-651).
			const done =
				stored !== undefined &&
				!have.behind.has(a.number) &&
				Number.isFinite(updated) &&
				Date.parse(stored) >= updated;
			// One with an image still to read is read whatever we hold of it,
			// once its wait is over.
			const retry = this.#memory.retries.get(a.number);
			if (retry) {
				if (
					!this.#forced &&
					retry.updatedAt === a.updatedAt &&
					this.#now() < retry.until
				) {
					skipped.push(...retry.rows);
					continue;
				}
			} else if (done || this.#settled.get(a.number) === a.updatedAt) {
				continue;
			}
			work.push(a);
		}
		// A few at a time: each is one GET, and the machine is shared. One
		// that fails doesn't stop the rest: it is said, and tried again.
		const reads = new Map<
			number,
			Awaited<ReturnType<typeof fetchArtifactVersions>>
		>();
		const unreadable = new Set<number>();
		for (let i = 0; i < work.length; i += 3) {
			await Promise.all(
				work.slice(i, i + 3).map(async (a) => {
					try {
						reads.set(
							a.number,
							await fetchArtifactVersions(this.io.ref, a.number, signal),
						);
					} catch (error) {
						// The whole pull is over (stopped, or rate limited): not this one's.
						if (signal.aborted || error instanceof RateLimited) throw error;
						unreadable.add(a.number);
					}
				}),
			);
		}
		const settled: [number, string][] = [];
		/** Per artifact number: the newest version left out for good. */
		const leftOut = new Map<number, number>();
		/** The viewer's own images imported: their asset, per version (originKey). */
		const ownImages = new Map<string, string>();
		let limited: RateLimited | undefined;
		for (const a of work) {
			const who = shown(a);
			if (unreadable.has(a.number)) {
				// What was left out for good still is, while the artifact stands
				// as it did (CAR-651).
				const was = this.#memory.retries.get(a.number);
				const rows = [
					...(was?.updatedAt === a.updatedAt ? was.rows : []).filter(
						(r) => r.reason !== UNREADABLE,
					),
					{ ...who, reason: UNREADABLE },
				];
				skipped.push(...rows);
				if (was) this.#postpone(a, rows);
				continue;
			}
			const got = reads.get(a.number);
			// Deleted between the list and this read: it shows as removed next time.
			if (!got) continue;
			// Its newest version is one image and its name an image's: an image
			// file (CAR-623). One held as Markdown stays Markdown.
			const imageType =
				a.type === "generic" && !have.asMarkdown.has(a.number)
					? githubImageTypeOf(a.name)
					: null;
			const newest = got.versions.at(-1);
			const isImage =
				imageType !== null && singleAssetImage(newest?.body ?? "") !== null;
			const textPath = githubArtifactPath(a.creator, a.name, a.type);
			const imagePath = isImage
				? githubArtifactPath(a.creator, a.name, "image")
				: null;
			if (!textPath) continue;
			let all = true;
			/** Rows of the images that couldn't be read: asked for again later. */
			const failed: GithubSkipped[] = [];
			// The newest image isn't in: the older text waits, as alone it would
			// make the artifact Markdown for good.
			let newestPending = false;
			/** Where this artifact's rows start in `skipped`. */
			const from = skipped.length;
			const first = got.versions[0];
			// Older ones are "left out" only when GitHub holds more than was
			// sent and the one just before the oldest sent isn't ours yet.
			if (
				got.more &&
				first &&
				first.version > 1 &&
				!have.keys.has(
					originKey({ number: a.number, version: first.version - 1 }),
				)
			) {
				skipped.push({ ...who, reason: "Older versions left out" });
			}
			const ours = linked(a);
			// Newest first, so the first one said here is the newest.
			const leave = (version: number) => {
				if (!leftOut.has(a.number)) leftOut.set(a.number, version);
			};
			// Newest first: when a cap bites, the newest versions win.
			for (const v of [...got.versions].reverse()) {
				// The viewer's own push of a synced path: theirs already.
				if (ours && own.hashes.has(syncHash(v.body))) continue;
				const origin = await this.#origin(a, v);
				if (!origin) {
					skipped.push({ ...who, reason: "Not a safe name or time" });
					leave(v.version);
					all = false;
					continue;
				}
				if (have.keys.has(originKey(origin))) continue;
				// An image artifact's version that isn't an image is Markdown,
				// in the artifact's `.md` file.
				const asset = isImage ? singleAssetImage(v.body) : null;
				if (isImage && asset === null && newestPending) continue;
				const path = asset === null ? textPath : imagePath;
				if (!path) continue;
				const skip = (reason: string) => {
					leave(v.version);
					skipped.push({
						...who,
						reason: `${reason} (version ${v.version})`,
					});
				};
				const tooLarge = `Over ${MiB(ARTIFACT_LIMITS.fileBytes)}`;
				let content: Uint8Array = new TextEncoder().encode(v.body);
				if (asset === null && content.byteLength > ARTIFACT_LIMITS.fileBytes) {
					skip(tooLarge);
					continue;
				}
				if (room <= 0) {
					skip("Over the import version limit");
					continue;
				}
				if (asset !== null) {
					// Never more than can still be taken, and nothing that is
					// known not to be taken.
					const cap = Math.min(ARTIFACT_LIMITS.fileBytes, budget);
					const over = this.#memory.over.get(asset);
					const overCap =
						cap < ARTIFACT_LIMITS.fileBytes
							? "Over the import limit"
							: tooLarge;
					const wrong = `${asset} ${imageType}`;
					const notIt = "Not the image its name says";
					if (cap <= 0 || (over !== undefined && cap <= over)) {
						skip(overCap);
						continue;
					}
					if (this.#memory.wrong.has(wrong)) {
						skip(notIt);
						continue;
					}
					let image: Download;
					try {
						image = await downloadAsset(asset, { maxBytes: cap, signal });
					} catch (error) {
						if (signal.aborted) throw error;
						// This version alone: the others are read and kept.
						failed.push({ ...who, reason: UNREADABLE });
						if (v === newest) newestPending = true;
						if (error instanceof RateLimited) {
							limited = error;
							break;
						}
						continue;
					}
					if (image.kind === "gone") {
						skip("Image not found");
						continue;
					}
					if (image.kind === "too-large") {
						this.#memory.over.set(asset, cap);
						skip(overCap);
						continue;
					}
					if (!artifactContentMatches(imageType ?? "", image.bytes)) {
						this.#memory.wrong.add(wrong);
						skip(notIt);
						continue;
					}
					content = image.bytes;
					if (slugify(a.creator) === this.io.viewer) {
						ownImages.set(originKey(origin), asset);
					}
				}
				if (content.byteLength > budget) {
					skip("Over the import limit");
					continue;
				}
				room--;
				budget -= content.byteLength;
				const commit = await this.#commitFor(v.commit, pins);
				items.push({
					path,
					content,
					mediaType:
						asset !== null && imageType !== null
							? imageType
							: githubMediaType(a.type),
					commit,
					origin,
					sort: [origin.at, origin.version],
				});
			}
			if (failed.length > 0) {
				const named = limited?.until(this.#now()) ?? undefined;
				// With what is left out for good: a new session in the wait lists
				// that too (CAR-651).
				this.#postpone(
					a,
					[...skipped.slice(from), ...failed],
					named && Math.min(named, this.#now() + NAMED_BACKOFF_MAX_MS),
				);
				skipped.push(...failed);
			} else {
				this.#memory.retries.delete(a.number);
				if (all) settled.push([a.number, a.updatedAt]);
			}
			if (limited) break;
		}
		// Oldest first. An artifact's versions go by version number, whatever
		// their times say; artifacts go by when each first appears.
		const firstAt = new Map<number, string>();
		for (const it of items) {
			const was = firstAt.get(it.origin.number);
			if (was === undefined || it.origin.at < was) {
				firstAt.set(it.origin.number, it.origin.at);
			}
		}
		items.sort(
			(x, y) =>
				(firstAt.get(x.origin.number) ?? "").localeCompare(
					firstAt.get(y.origin.number) ?? "",
				) ||
				x.origin.number - y.origin.number ||
				x.origin.version - y.origin.version,
		);
		const result = await store.importVersions(items, leftOut);
		for (const r of result.refused) {
			skipped.push({
				name: displayLabel(r.item.origin.name),
				creator: displayLabel(r.item.origin.creator),
				number: r.item.origin.number,
				reason: r.reason,
			});
		}
		// The viewer's own image, imported: the asset is known for these bytes,
		// so turning their sync on never uploads them again.
		for (const v of result.added) {
			const asset = v.origin && ownImages.get(originKey(v.origin));
			if (asset) await store.recordAsset(v.blob, asset);
		}
		for (const [n, at] of settled) this.#settled.set(n, at);
		this.#skipped = this.#mergeSkipped(skipped, work, listed);
		const numbers = new Set<number>([
			...have.newestAt.keys(),
			...result.added.flatMap((v) => (v.origin ? [v.origin.number] : [])),
		]);
		return {
			numbers,
			complete: unreadable.size === 0,
			...(limited ? { limited } : {}),
		};
	}

	/**
	 * What the last full read skipped, with what an unchanged artifact
	 * skipped before still listed (its reason stands until it changes).
	 */
	#mergeSkipped(
		fresh: GithubSkipped[],
		read: readonly ListedArtifact[],
		listed: readonly ListedArtifact[],
	): GithubSkipped[] {
		const reread = new Set(read.map((a) => a.number));
		const there = new Set(listed.map((a) => a.number));
		// What the list pass says is said afresh every time; an artifact
		// gone from GitHub's list has nothing left to say.
		const kept = this.#skipped.filter(
			(s) =>
				there.has(s.number) &&
				!reread.has(s.number) &&
				!LIST_PASS.has(s.reason),
		);
		const out = [...kept, ...fresh];
		const seen = new Set<string>();
		return out.filter((s) => {
			const key = `${s.number}\0${s.reason}`;
			return !seen.has(key) && seen.add(key);
		});
	}

	/** The origin of version `v` of `a`, or null when its text can't be shown safely. */
	async #origin(
		a: ListedArtifact,
		v: ReadVersion,
	): Promise<ArtifactOrigin | null> {
		const at = new Date(v.at);
		const actor = v.actor || a.creator;
		if (Number.isNaN(at.getTime())) return null;
		if (!isSafeLabel(actor, ORIGIN_LIMITS.login)) return null;
		return {
			source: "github",
			number: a.number,
			creator: a.creator,
			version: v.version,
			actor,
			at: at.toISOString(),
			name: a.name,
			type: a.type,
			commit: v.commit,
		};
	}

	/**
	 * The commit a version is attached to: the one GitHub names when this
	 * review's repository holds it (GitHub never checks it), else the head
	 * now (the version is as of when the review first saw it).
	 */
	async #commitFor(claimed: string | null, pins: Set<string>): Promise<string> {
		if (claimed && (await this.io.hasCommit(claimed))) {
			// Each commit imports are placed on has a pin ref: only so many
			// distinct ones (the head is pinned already), then the head.
			if (pins.has(claimed)) return claimed;
			if (pins.size < ARTIFACT_LIMITS.importPins) {
				pins.add(claimed);
				return claimed;
			}
		}
		return this.io.head();
	}
}
