import {
	ARTIFACT_LIMITS,
	type ArtifactOrigin,
	type GithubArtifactsState,
	type GithubArtifactType,
	type GithubSkipped,
	githubArtifactPath,
	githubMediaType,
	isSafeLabel,
	ORIGIN_LIMITS,
	originKey,
} from "../../shared/artifacts.js";
import { GhError, type PrRef, runGh } from "../gh.js";
import type { ArtifactStore, ImportItem } from "./store.js";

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
const API_VERSION = "2026-03-10";

/** Pulls come at least this far apart on their own (a Refresh forces one). */
const MIN_PULL_GAP_MS = 30_000;
/** After GitHub says it has no artifacts for this viewer, quiet for this long. */
const UNAVAILABLE_BACKOFF_MS = 10 * 60_000;

/** The list's page size; a full page means there may be more. */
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
			/** A full page: more may exist, so a missing one proves nothing. */
			truncated: boolean;
	  };

interface Answer {
	status: number;
	etag: string | null;
	body: string;
}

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
	return { status, etag, body };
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
async function fetchArtifactList(
	ref: PrRef,
	opts: { etag?: string | null; signal?: AbortSignal } = {},
): Promise<ListRead> {
	const answer = await read(
		`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/artifacts?commit_oid=all&per_page=${LIST_PAGE}`,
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
	const artifacts = raw.flatMap((item): ListedArtifact[] => {
		const a = rec(item);
		const type = a.type;
		if (
			typeof a.number !== "number" ||
			!Number.isSafeInteger(a.number) ||
			a.number <= 0 ||
			(type !== "generic" && type !== "embedded_html")
		) {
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
		truncated: raw.length >= LIST_PAGE,
	};
}

/**
 * One artifact's versions, newest first as GitHub sends them (at most
 * `ARTIFACT_LIMITS.importVersions`; `more` says older ones exist), or
 * null when it is gone (404).
 */
async function fetchArtifactVersions(
	ref: PrRef,
	number: number,
	signal?: AbortSignal,
): Promise<{ versions: ReadVersion[]; more: boolean } | null> {
	if (!Number.isSafeInteger(number) || number <= 0) return null;
	const answer = await read(
		`repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/artifacts/${number}?per_page=${ARTIFACT_LIMITS.importVersions}`,
		{ signal, what: "a PR artifact's versions" },
	);
	if (answer.status === 403 || answer.status === 404) return null;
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
	return { versions, more: raw.has_next_page === true };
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
}

/** Reasons the list pass gives (said again on every full read). */
const LIST_PASS = new Set(["Name can't be a path", "Too many artifacts"]);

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
	/** Per artifact number: the `updated_at` fully dealt with this session. */
	#settled = new Map<number, string>();
	#running: Promise<void> | null = null;
	#isRunning = false;
	#lastStart = Number.NEGATIVE_INFINITY;
	#quietUntil = 0;
	#again = false;
	constructor(private readonly io: PullIo) {}

	#now = () => (this.io.now ?? Date.now)();

	get state(): GithubArtifactsState {
		const url = this.io.prUrl();
		return {
			state: this.#state,
			busy: this.#isRunning,
			error: this.#state === "error" ? this.#error : null,
			url: url ? `${url.replace(/\/+$/, "")}/artifacts` : null,
			skipped: this.#skipped,
		};
	}

	/** The numbers of imported artifacts GitHub no longer lists. */
	get removed(): ReadonlySet<number> {
		return this.#removed;
	}

	/**
	 * Starts a pull unless one is running (it then reads once more after
	 * it, with `force`), or the last was under MIN_PULL_GAP_MS ago, or
	 * GitHub said there are none for this viewer a while ago. `force` (a
	 * Refresh) ignores both waits.
	 */
	start(force = false): void {
		if (this.io.signal.aborted) return;
		if (this.#isRunning) {
			if (force) this.#again = true;
			return;
		}
		const now = this.#now();
		if (!force && now < this.#quietUntil) return;
		if (!force && now - this.#lastStart < MIN_PULL_GAP_MS) return;
		this.#lastStart = now;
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
		}
	}

	async #pull(): Promise<void> {
		const { ref, signal } = this.io;
		const list = await fetchArtifactList(ref, { etag: this.#etag, signal });
		if (list.kind === "unchanged") {
			// Nothing moved: keep what was shown (never a first answer: no ETag then).
			if (this.#state === "pending") this.#state = "ok";
			return;
		}
		if (list.kind === "unavailable") {
			// The feature isn't there for this viewer: not an error, and not
			// asked again soon. A copy kept from before stays as it was.
			this.#state = "unavailable";
			this.#etag = null;
			this.#quietUntil = this.#now() + UNAVAILABLE_BACKOFF_MS;
			return;
		}
		this.#quietUntil = 0;
		const imported = await this.#import(list.artifacts);
		// GitHub's list is whole (not a full page): what it lacks was deleted.
		if (!list.truncated) {
			const listed = new Set(list.artifacts.map((a) => a.number));
			this.#removed = new Set(
				[...imported.numbers].filter((n) => !listed.has(n)),
			);
		}
		// Only now: a read that failed halfway is read again in full.
		this.#etag = list.etag;
		this.#error = null;
		this.#state = "ok";
	}

	/** Imports what the list says is new; returns the numbers ever imported and whether any version was added. */
	async #import(
		listed: readonly ListedArtifact[],
	): Promise<{ numbers: Set<number>; changed: boolean }> {
		const { store, signal } = this.io;
		const have = await store.importState();
		const skipped: GithubSkipped[] = [];
		const items: (ImportItem & { sort: [string, number] })[] = [];
		let budget = ARTIFACT_LIMITS.importBytes - have.bytes;
		let taken = 0;
		const work: ListedArtifact[] = [];
		for (const a of listed) {
			const who = { name: a.name, creator: a.creator, number: a.number };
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
			const done = have.newestAt.get(a.number) === a.updatedAt;
			if (done || this.#settled.get(a.number) === a.updatedAt) continue;
			work.push(a);
		}
		// A few at a time: each is one GET, and the machine is shared.
		const reads = new Map<
			number,
			Awaited<ReturnType<typeof fetchArtifactVersions>>
		>();
		for (let i = 0; i < work.length; i += 3) {
			await Promise.all(
				work.slice(i, i + 3).map(async (a) => {
					reads.set(
						a.number,
						await fetchArtifactVersions(this.io.ref, a.number, signal),
					);
				}),
			);
		}
		const settled: [number, string][] = [];
		for (const a of work) {
			const who = { name: a.name, creator: a.creator, number: a.number };
			const got = reads.get(a.number);
			// Deleted between the list and this read: it shows as removed next time.
			if (!got) continue;
			const path = githubArtifactPath(a.creator, a.name, a.type);
			if (!path) continue;
			let all = true;
			if (got.more) {
				skipped.push({ ...who, reason: "Older versions left out" });
			}
			// Newest first: when the import cap bites, the newest versions win.
			for (const v of [...got.versions].sort((x, y) => y.version - x.version)) {
				const origin = await this.#origin(a, v);
				if (!origin) {
					skipped.push({ ...who, reason: "Not a safe name or time" });
					all = false;
					continue;
				}
				if (have.keys.has(originKey(origin))) continue;
				const content = new TextEncoder().encode(v.body);
				if (content.byteLength > ARTIFACT_LIMITS.fileBytes) {
					skipped.push({
						...who,
						reason: `Over ${MiB(ARTIFACT_LIMITS.fileBytes)} (version ${v.version})`,
					});
					continue;
				}
				if (content.byteLength > budget) {
					skipped.push({
						...who,
						reason: `Over the import limit (version ${v.version})`,
					});
					continue;
				}
				budget -= content.byteLength;
				const commit = await this.#commitFor(v.commit);
				items.push({
					path,
					content,
					mediaType: githubMediaType(a.type),
					commit,
					origin,
					sort: [origin.at, origin.version],
				});
			}
			if (all) settled.push([a.number, a.updatedAt]);
		}
		// Oldest first: the order GitHub made them in is the order they are newest in.
		items.sort(
			(x, y) => x.sort[0].localeCompare(y.sort[0]) || x.sort[1] - y.sort[1],
		);
		const result = await store.importVersions(items);
		for (const r of result.refused) {
			skipped.push({
				name: r.item.origin.name,
				creator: r.item.origin.creator,
				number: r.item.origin.number,
				reason: r.reason,
			});
		}
		for (const [n, at] of settled) this.#settled.set(n, at);
		this.#skipped = this.#mergeSkipped(skipped, work, listed);
		const numbers = new Set<number>([
			...have.newestAt.keys(),
			...result.added.flatMap((v) => (v.origin ? [v.origin.number] : [])),
		]);
		return { numbers, changed: result.added.length > 0 };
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
	async #commitFor(claimed: string | null): Promise<string> {
		if (claimed && (await this.io.hasCommit(claimed))) return claimed;
		return this.io.head();
	}
}
