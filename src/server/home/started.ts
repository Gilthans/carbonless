import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { Coverage } from "../../shared/home.js";
import { shownCoverage } from "../../shared/progress.js";
import type { Snapshot } from "../../shared/types.js";
import { writeFileAtomic } from "../atomicFile.js";
import { clonePath } from "../clone.js";
import { buildSnapshot } from "../diff/snapshot.js";
import { cacheDir } from "../paths.js";
import { buildReviewView } from "../review/coverage.js";
import { type CrbEvent, isActivity } from "../review/events.js";
import {
	foldChecked,
	foldProgress,
	legacyPatchsets,
	type PatchsetRecord,
} from "../review/fold.js";
import { CarryVerdicts } from "../review/lineMarks.js";
import { refStamp } from "../review/refStamp.js";
import { RefStore } from "../review/refStore.js";
import { ReviewService, reviewCreated } from "../review/reviews.js";
import { BUILD, type BuildInfo } from "../version.js";
import type { StartedReview } from "./facts.js";

/**
 * The reviews the viewer has started (a patch set in their progress ref),
 * across every cache clone, with coverage read as the Files page reads it.
 * Home never writes review state. "Opening a PR doesn't count" (owner): a
 * patch set exists only after the reviewer's first action.
 */

/**
 * Snapshots kept (by repo, merge base and head), only so a review marked
 * further recounts without a new build: the memos keep counts, never
 * snapshots (CAR-324), and a snapshot of a big PR is several MB.
 */
const MAX_SNAPSHOTS = 4;

/** Snapshot builds at once: a cold count of many reviews queues the rest. */
const MAX_BUILDS = 4;

/**
 * A knob within one build: bumped to drop what this very build counted.
 * The coverage file is keyed by the build itself (version and commit), so
 * any change to the code that counts (the diff, clusters, the fold, split
 * carries, `coverageOf`) is never read with counts made by other code.
 */
const COVERAGE_VERSION = 2;

/**
 * The summaries' format and the code that makes them (`summary`: the
 * review's creation, its patch set's head, the reviewer's last action):
 * bumped whenever either changes. Unlike coverage, summaries aren't keyed
 * by the build, so they outlive an update (crb restarts on every RC):
 * a review whose refs didn't move costs no git after one (CAR-367).
 * `started.summary.test.ts` hashes what `summary` reads (here, in
 * events.ts, reviews.ts and fold.ts) and fails on any change until this
 * is bumped, or the change is judged not to alter a summary. And a kept
 * summary of a shown row is checked against a fresh fold whenever its
 * coverage is counted (`#cover`), so a stale head never hides a moved one.
 */
export const SUMMARY_VERSION = 1;

/** A summary file in use is marked so at most this often (its mtime), so pruning never takes it. */
const TOUCH_EVERY_MS = 60 * 60_000;

/** Coverage and summary files not written for this long are deleted (other builds', removed clones', crashed temp files). */
const PRUNE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * The key a build's coverage files carry, or null when the build's code
 * isn't named by its commit (a dev tree with changes, no git): then
 * nothing is read from disk or kept there, coverage or summaries (its
 * summary code may differ from what SUMMARY_VERSION names).
 */
export function buildKey(build: BuildInfo): string | null {
	if (build.commit === "unknown" || build.commit.endsWith("-dirty")) {
		return null;
	}
	return `${COVERAGE_VERSION}:${build.version}:${build.commit}`;
}

/** `<cache>/carbonless/repos`, where every clone lives. */
const reposDir = () => join(cacheDir(), "repos");

/** The clone of `owner/repo`, or null when that names none. */
function cloneOf(only: string): string | null {
	const [owner = "", repo = "", ...rest] = only.split("/");
	if (rest.length > 0) return null;
	try {
		return clonePath(owner, repo);
	} catch {
		return null;
	}
}

/** `<cache>/carbonless/coverage`: counted coverage, kept across restarts. */
const coverageDir = () => join(cacheDir(), "coverage");

/** `<cache>/carbonless/started`: review summaries, kept across restarts and updates (CAR-367). */
const summaryDir = () => join(cacheDir(), "started");

/** The key `withCoverage` names a PR by: `owner/repo#number`, lowercased. */
export const prKey = (owner: string, repo: string, number: number): string =>
	`${owner}/${repo}#${number}`.toLowerCase();

/**
 * One review's counted coverage on disk, valid only at these tips and for
 * a summary of this head: the head of the patch set the counting build's
 * fold chose (CAR-367). A summary another build kept (a rollback, two
 * builds on one cache) that says another head is a miss, so its row is
 * folded again and the summary corrected, never shown beside this count.
 */
interface DiskEntry {
	metaTip: string;
	progressTip: string;
	head: string;
	coverage: Coverage;
}

/** A kept `clusters` coverage (before CAR-532) is a miss: counted again. */
const UNITS = new Set<Coverage["unit"]>(["lines", "files"]);
const count = (n: unknown): n is number =>
	typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/**
 * A disk entry as read, or null when anything about it is off: a cache
 * that can't be trusted is a miss (recounted), never coverage (principle 2).
 */
function diskEntry(value: unknown): DiskEntry | null {
	if (typeof value !== "object" || value === null) return null;
	const { metaTip, progressTip, head, coverage } = value as Record<
		string,
		unknown
	>;
	// Tips and head are only ever compared for equality with ones git
	// listed or a fold read: any string that isn't one of them is a miss.
	if (
		typeof metaTip !== "string" ||
		typeof progressTip !== "string" ||
		typeof head !== "string"
	) {
		return null;
	}
	if (typeof coverage !== "object" || coverage === null) return null;
	const { done, total, unit } = coverage as Record<string, unknown>;
	if (!count(done) || !count(total) || done > total) return null;
	if (typeof unit !== "string" || !UNITS.has(unit as Coverage["unit"])) {
		return null;
	}
	return {
		metaTip,
		progressTip,
		head,
		coverage: { done, total, unit: unit as Coverage["unit"] },
	};
}

type Summary = Omit<StartedReview, "coverage">;

/**
 * One started review's summary on disk, valid only at these tips. Reviews
 * not started aren't kept: a restart reads them again, so a stale or
 * forged "not started" can never hide one (they're few, and small).
 */
interface SummaryEntry {
	metaTip: string;
	progressTip: string;
	review: Summary;
}

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** A pinned head as `crb --head` takes it (pinnedHead.ts): 7+ hex digits. */
const PINNED = /^[0-9a-f]{7,64}$/;
/** An owner or repo name as clone.ts accepts it. */
const NAME = /^[A-Za-z0-9._-]+$/;
const name = (v: unknown): v is string =>
	typeof v === "string" && NAME.test(v) && v !== "." && v !== "..";

/**
 * A summary entry as read for review `id`, or null when anything about it
 * is off: read fresh from the refs instead, never believed (principle 2).
 */
function summaryEntry(id: string, value: unknown): SummaryEntry | null {
	if (typeof value !== "object" || value === null) return null;
	const { metaTip, progressTip, review } = value as Record<string, unknown>;
	if (typeof metaTip !== "string" || typeof progressTip !== "string") {
		return null;
	}
	if (typeof review !== "object" || review === null) return null;
	const r = review as Record<string, unknown>;
	const { owner, repo, number, head, pinnedHead, asOf, lastActedAt } = r;
	if (r.id !== id || !name(owner) || !name(repo)) return null;
	if (typeof number !== "number" || !Number.isSafeInteger(number)) return null;
	if (number <= 0 || typeof head !== "string" || !OID.test(head)) return null;
	if (
		pinnedHead !== null &&
		(typeof pinnedHead !== "string" || !PINNED.test(pinnedHead))
	) {
		return null;
	}
	// As-of reviews are never started: a summary that says one is is off.
	if (asOf !== null || typeof lastActedAt !== "string") return null;
	const at = Date.parse(lastActedAt);
	if (Number.isNaN(at) || new Date(at).toISOString() !== lastActedAt) {
		return null;
	}
	return {
		metaTip,
		progressTip,
		review: {
			owner,
			repo,
			number,
			id,
			pinnedHead: pinnedHead as string | null,
			head,
			asOf: null,
			lastActedAt,
		},
	};
}

/** The share a row shows: lines, or files while only lineless changes are left (shownCoverage). */
export function coverageOf(
	snapshot: Snapshot,
	progress: ReturnType<typeof foldProgress>,
): Coverage {
	return shownCoverage(buildReviewView(snapshot, progress).progress);
}

/** A count: the coverage, and the head of the patch set it's of. */
interface Counted {
	coverage: Coverage;
	head: string;
}

/**
 * What a review's two refs said at their tips: its summary (null: not
 * started, as-of, or its history unreadable), and its coverage once read. Kept per review while
 * both tips stay where they were.
 */
interface Memo {
	metaTip: string;
	progressTip: string;
	review: Summary | null;
	/**
	 * Its history couldn't be read: not started until a tip moves, and
	 * never kept on disk (read again after a restart).
	 */
	broken?: true;
	/**
	 * Its summary came from disk and no fold has confirmed it yet: the next
	 * fold of its progress events (`#cover`) checks it.
	 */
	unconfirmed?: true;
	/** The coverage for these tips, once a caller wanted it. */
	coverage?: Coverage;
	/** The head of the patch set `coverage` was counted for (DiskEntry). */
	coverageHead?: string;
	/**
	 * The progress events, kept only while coverage couldn't be read (its
	 * commits not fetched yet), so the next try needs no git log.
	 */
	events?: CrbEvent[];
}

/**
 * How long a clone's listing stands while its ref stamp hasn't changed
 * (refStamp.ts): a ref write that never stamped (crb killed between the
 * update and the stamp, a hand-run `git update-ref`) shows within this.
 */
export const TRUST_MS = 5 * 60_000;

/** A clone's last listing of a viewer's refs, and the stamp it was read under. */
interface Listing {
	stamp: string;
	at: number;
	tips: Map<string, string>;
}

/**
 * The reviewer's refs a listing holds. Only `progress` makes a review
 * started; the others are the triage slots' (triageSlots.ts).
 */
const LISTED = ["progress", "triage", "agent/threads"];

const PROGRESS_REF =
	/^refs\/crb\/reviews\/([0-9a-z]{26})\/reviewers\/([^/]+)\/progress$/;
const META_REF = /^refs\/crb\/reviews\/([0-9a-z]{26})\/meta$/;

export class StartedReviews {
	readonly #build: typeof buildSnapshot;
	readonly #stores = new Map<string, RefStore>();
	readonly #snapshots = new Map<string, Promise<Snapshot>>();
	/**
	 * Chained carries' content-check verdicts, by patch set (CAR-443): an
	 * earlier patch set never changes, so its snapshot is built once for
	 * them per server, not on every recount (the snapshot LRU is small).
	 */
	#verdicts = new CarryVerdicts();
	/**
	 * By clone, then review id. Holds only reviews whose refs the clone's
	 * last scan listed, so it is bounded by the started reviews that exist.
	 */
	readonly #memos = new Map<string, Map<string, Memo>>();
	/** By clone and viewer: the refs' last listing (CAR-326). */
	readonly #listings = new Map<string, Listing>();
	readonly #now: () => number;
	/** By clone and slug: the coverage file as read, by review id. */
	readonly #disk = new Map<string, Promise<Map<string, DiskEntry>>>();
	/** The coverage files' key (buildKey); null: none read or written. */
	readonly #buildKey: string | null;
	/** By clone and slug: the summary file as read, by review id (CAR-367). */
	readonly #summaries = new Map<string, Promise<Map<string, SummaryEntry>>>();
	/** Old coverage files deleted once per server, on its first write. */
	#pruned = false;
	/** Old summary files deleted once per server, on its first write. */
	#prunedSummaries = false;
	/**
	 * Counts under way, by clone, review and progress tip: a scan running
	 * beside another (two tabs, Home and the MCP tool) waits for the same
	 * count instead of building again.
	 */
	readonly #counting = new Map<string, Promise<Counted | undefined>>();
	#buildsRunning = 0;
	readonly #buildsWaiting: (() => void)[] = [];

	constructor(
		options: {
			build?: typeof buildSnapshot;
			now?: () => number;
			buildInfo?: BuildInfo;
		} = {},
	) {
		this.#build = options.build ?? buildSnapshot;
		this.#now = options.now ?? Date.now;
		this.#buildKey = buildKey(options.buildInfo ?? BUILD);
	}

	/** Forgets its ref stores, snapshots and summaries (the test hook's reset). */
	reset(): void {
		this.#stores.clear();
		this.#snapshots.clear();
		this.#verdicts = new CarryVerdicts();
		this.#memos.clear();
		this.#listings.clear();
		this.#disk.clear();
		this.#summaries.clear();
	}

	#store(repo: string): RefStore {
		let store = this.#stores.get(repo);
		if (!store) {
			store = new RefStore(repo);
			this.#stores.set(repo, store);
		}
		return store;
	}

	/** Runs `build` once fewer than MAX_BUILDS others run. */
	async #limited<T>(build: () => Promise<T>): Promise<T> {
		if (this.#buildsRunning >= MAX_BUILDS) {
			await new Promise<void>((go) => this.#buildsWaiting.push(go));
		}
		this.#buildsRunning++;
		try {
			return await build();
		} finally {
			this.#buildsRunning--;
			this.#buildsWaiting.shift()?.();
		}
	}

	#snapshot(repo: string, base: string, head: string): Promise<Snapshot> {
		const key = `${repo}\0${base}\0${head}`;
		let snap = this.#snapshots.get(key);
		if (!snap) {
			if (this.#snapshots.size >= MAX_SNAPSHOTS) {
				const oldest = this.#snapshots.keys().next().value;
				if (oldest !== undefined) this.#snapshots.delete(oldest);
			}
			snap = this.#limited(() => this.#build(repo, base, head));
			// A failure is asked again next time.
			snap.catch(() => this.#snapshots.delete(key));
			this.#snapshots.set(key, snap);
		}
		return snap;
	}

	/**
	 * Every review `slug` has started, in any clone, as-of reviews left out.
	 * Coverage only for the PRs `withCoverage` names (prKey; all when not
	 * given): Home asks for its rows' PRs alone, so a review of a PR merged
	 * months ago costs nothing. `only` (`owner/repo`): that repo's clone
	 * alone, no other is scanned.
	 *
	 * Git processes per clone, however many reviews it holds (CAR-307): one
	 * for-each-ref of the meta and progress refs' tips, plus, only when a tip
	 * moved since the last scan (or coverage is newly wanted and not on
	 * disk), one git log of the moved tips. The for-each-ref only when the
	 * clone's ref stamp changed since its last one (refStamp.ts, CAR-326), or
	 * TRUST_MS passed: every crb ref write (this server, another tab, the crb
	 * CLI) stamps, so a scan with nothing written starts no git at all.
	 * Coverage counted once is kept on disk by the tips git listed (CAR-324),
	 * so a restart builds no snapshot for a review that didn't move.
	 */
	async list(
		slug: string,
		withCoverage?: ReadonlySet<string>,
		only?: string,
	): Promise<StartedReview[]> {
		const root = reposDir();
		const repos = only
			? [cloneOf(only)].filter((r): r is string => r !== null && existsSync(r))
			: (
					await Promise.all(
						(
							await readdir(root).catch(() => [] as string[])
						).map(async (o) =>
							(
								await readdir(join(root, o)).catch(() => [] as string[])
							)
								.filter((r) => r.endsWith(".git"))
								.map((r) => join(root, o, r)),
						),
					)
				).flat();
		const found = await Promise.all(
			repos.map((r) =>
				this.#inRepo(r, slug, withCoverage).catch((error) => {
					// A broken clone costs its own reviews, never the scan.
					console.error(
						`crb: skipped started reviews in ${r}: ${String(error)}`,
					);
					return [];
				}),
			),
		);
		return found.flat();
	}

	/**
	 * The coverage of `reviews` (as the last list() of `slug` gave them),
	 * by review id, with no new scan: for a caller that picks which reviews
	 * it shows only after listing them all (the MCP `reviews` tool). Null:
	 * not counted (a review the last scan didn't hold, or its commits not
	 * readable).
	 */
	async coverage(
		slug: string,
		reviews: readonly StartedReview[],
	): Promise<Map<string, Coverage | null>> {
		const ids = new Set(reviews.map((r) => r.id));
		const byRepo = new Map<string, Memo[]>();
		for (const [key, memos] of this.#memos) {
			const [repo = "", memoSlug] = key.split("\0");
			if (memoSlug !== slug) continue;
			for (const [id, memo] of memos) {
				if (!ids.has(id) || !memo.review) continue;
				byRepo.set(repo, [...(byRepo.get(repo) ?? []), memo]);
			}
		}
		await Promise.all(
			[...byRepo].map(([repo, memos]) =>
				this.#cover(repo, slug, memos).catch((error) => {
					console.error(`crb: no coverage in ${repo}: ${String(error)}`);
				}),
			),
		);
		const out = new Map<string, Coverage | null>();
		for (const memos of byRepo.values()) {
			for (const memo of memos) {
				if (memo.review) out.set(memo.review.id, memo.coverage ?? null);
			}
		}
		return out;
	}

	/**
	 * `owner/repo`'s clone with the tips of `slug`'s refs the last listing
	 * holds (LISTED), for another reader of them (Home's triage slots): no git
	 * of its own while nothing was written, and the same map then. Null: no
	 * clone of it here.
	 */
	async refs(
		slug: string,
		name: string,
	): Promise<{ store: RefStore; tips: ReadonlyMap<string, string> } | null> {
		const repo = cloneOf(name);
		if (repo === null || !existsSync(repo)) return null;
		return { store: this.#store(repo), tips: await this.#tips(repo, slug) };
	}

	/** The tips of `slug`'s refs in a clone: listed anew only once a crb ref was written there (refStamp.ts), or after TRUST_MS. */
	async #tips(repo: string, slug: string): Promise<Map<string, string>> {
		const memoKey = `${repo}\0${slug}`;
		// Read before the listing it vouches for (refStamp.ts).
		const stamp = await refStamp(repo);
		const now = this.#now();
		const listed = this.#listings.get(memoKey);
		if (
			stamp !== null &&
			listed?.stamp === stamp &&
			now - listed.at >= 0 &&
			now - listed.at < TRUST_MS
		) {
			return listed.tips;
		}
		// The viewer's refs Home reads and every meta ref, tips only: one git.
		const tips = await this.#store(repo).tips(
			[
				...LISTED.map((ref) => `refs/crb/reviews/*/reviewers/${slug}/${ref}`),
				"refs/crb/reviews/*/meta",
			],
			// A listing that failed is never kept as an empty one.
			{ strict: true },
		);
		if (stamp === null) this.#listings.delete(memoKey);
		else this.#listings.set(memoKey, { stamp, at: now, tips });
		return tips;
	}

	async #inRepo(
		repo: string,
		slug: string,
		withCoverage: ReadonlySet<string> | undefined,
	): Promise<StartedReview[]> {
		const store = this.#store(repo);
		const memoKey = `${repo}\0${slug}`;
		const tips = await this.#tips(repo, slug);
		const metas = new Map<string, string>();
		const progresses = new Map<string, string>();
		for (const [ref, tip] of tips) {
			const meta = META_REF.exec(ref)?.[1];
			if (meta) metas.set(meta, tip);
			const progress = PROGRESS_REF.exec(ref);
			if (progress?.[1] && progress[2] === slug) {
				progresses.set(progress[1], tip);
			}
		}
		const before = this.#memos.get(memoKey) ?? new Map<string, Memo>();
		const memos = new Map<string, Memo>();
		// Each review whose tips moved, and what it needs read.
		const stale: { id: string; metaTip: string; progressTip: string }[] = [];
		const toCover: Memo[] = [];
		for (const [id, progressTip] of progresses) {
			const metaTip = metas.get(id);
			// No meta (yet): not a review to show.
			if (!metaTip) continue;
			const memo = before.get(id);
			if (memo?.metaTip === metaTip && memo.progressTip === progressTip) {
				memos.set(id, memo);
				if (
					memo.review &&
					memo.coverage === undefined &&
					this.#wants(memo.review, withCoverage)
				) {
					toCover.push(memo);
				}
			} else stale.push({ id, metaTip, progressTip });
		}
		// Summaries kept on disk at the same tips need no git (CAR-367): a
		// restart reads only the reviews whose refs moved.
		const saved =
			stale.length > 0
				? await this.#readSummaries(repo, slug)
				: new Map<string, SummaryEntry>();
		const savedAt = (s: (typeof stale)[number]) => {
			const hit = saved.get(s.id);
			return hit &&
				hit.metaTip === s.metaTip &&
				hit.progressTip === s.progressTip
				? hit
				: undefined;
		};
		const unread = stale.filter((s) => !savedAt(s));
		const read =
			unread.length > 0
				? await store.eventsOfTips(
						unread.flatMap((s) => [s.metaTip, s.progressTip]),
					)
				: new Map<string, CrbEvent[] | Error>();
		let summarized = false;
		// A scan beside this one may have stored these tips' memos while this
		// one read: its memos (and their counts, done or under way) are kept,
		// never replaced by fresh ones that would count again.
		const current = this.#memos.get(memoKey);
		for (const { id, metaTip, progressTip } of stale) {
			const theirs = current?.get(id);
			if (
				theirs &&
				theirs.metaTip === metaTip &&
				theirs.progressTip === progressTip
			) {
				memos.set(id, theirs);
				if (
					theirs.review &&
					theirs.coverage === undefined &&
					this.#wants(theirs.review, withCoverage)
				) {
					toCover.push(theirs);
				}
				continue;
			}
			const kept = savedAt({ id, metaTip, progressTip });
			if (kept) {
				const memo: Memo = {
					metaTip,
					progressTip,
					review: kept.review,
					unconfirmed: true,
				};
				memos.set(id, memo);
				if (memo.review && this.#wants(memo.review, withCoverage)) {
					toCover.push(memo);
				}
				continue;
			}
			try {
				const meta = eventsOf(read, metaTip);
				const events = eventsOf(read, progressTip);
				const memo: Memo = {
					metaTip,
					progressTip,
					review: summary(id, meta, events),
				};
				memos.set(id, memo);
				// Only started ones are kept (SummaryEntry): a fresh read of
				// one not started leaves the file as it was.
				if (memo.review) summarized = true;
				if (memo.review && this.#wants(memo.review, withCoverage)) {
					memo.events = events;
					toCover.push(memo);
				}
			} catch (error) {
				// Kept as not started until a tip moves: a broken history is
				// neither read nor logged again on every load.
				memos.set(id, { metaTip, progressTip, review: null, broken: true });
				console.error(`crb: skipped review ${id} in ${repo}: ${String(error)}`);
			}
		}
		// Reviews gone from the clone leave the memo with it.
		this.#memos.set(memoKey, memos);
		if (summarized || [...saved.keys()].some((id) => !memos.has(id))) {
			await this.#writeSummaries(repo, slug);
		}
		await this.#cover(repo, slug, toCover);
		const out: StartedReview[] = [];
		for (const memo of memos.values()) {
			if (!memo.review) continue;
			out.push(
				this.#wants(memo.review, withCoverage)
					? // Null: couldn't count (tried again next scan), never 0 / 0.
						{ ...memo.review, coverage: memo.coverage ?? null }
					: memo.review,
			);
		}
		return this.#currentOnly(store, out);
	}

	/**
	 * One review per PR (CAR-334): a Reset to preset leaves the PR's earlier
	 * review beside the new one; only the review the PR's lookup names is
	 * listed. Reads a lookup only for a PR listed twice.
	 */
	async #currentOnly(
		store: RefStore,
		out: StartedReview[],
	): Promise<StartedReview[]> {
		const byPr = new Map<string, StartedReview[]>();
		for (const r of out) {
			if (r.pinnedHead !== null) continue;
			const key = `${r.owner}/${r.repo}#${r.number}`.toLowerCase();
			byPr.set(key, [...(byPr.get(key) ?? []), r]);
		}
		const hidden = new Set<string>();
		for (const list of byPr.values()) {
			const [first] = list;
			if (!first || list.length < 2) continue;
			const current = await new ReviewService(store)
				.findReview(first)
				.catch(() => null);
			if (!current || !list.some((r) => r.id === current)) continue;
			for (const r of list) if (r.id !== current) hidden.add(r.id);
		}
		return hidden.size === 0 ? out : out.filter((r) => !hidden.has(r.id));
	}

	#wants(
		review: { owner: string; repo: string; number: number },
		withCoverage: ReadonlySet<string> | undefined,
	): boolean {
		return (
			!withCoverage ||
			withCoverage.has(prKey(review.owner, review.repo, review.number))
		);
	}

	/**
	 * Fills each memo's coverage (those without one): from the disk cache
	 * when it was counted at the same tips, else counted from a snapshot
	 * (its events read in one git log when not kept), then kept on disk.
	 */
	async #cover(repo: string, slug: string, memos: Memo[]): Promise<void> {
		const wanted = memos.filter((m) => m.review && m.coverage === undefined);
		if (wanted.length === 0) return;
		const disk = await this.#readDisk(repo, slug);
		const misses: Memo[] = [];
		for (const memo of wanted) {
			const hit = disk.get(memo.review?.id ?? "");
			if (
				hit &&
				hit.metaTip === memo.metaTip &&
				hit.progressTip === memo.progressTip &&
				hit.head === memo.review?.head
			) {
				memo.coverage = hit.coverage;
				memo.coverageHead = hit.head;
				// This build's fold chose this head at these tips.
				memo.unconfirmed = undefined;
				memo.events = undefined;
			} else misses.push(memo);
		}
		if (misses.length === 0) return;
		const keyOf = (m: Memo) => `${repo}\0${m.review?.id}\0${m.progressTip}`;
		// Counted already by a scan beside this one: wait for it.
		const own = misses.filter((m) => !this.#counting.has(keyOf(m)));
		const unread = own.filter((m) => !m.events).map((m) => m.progressTip);
		const read =
			unread.length > 0
				? await this.#store(repo).eventsOfTips(unread)
				: new Map<string, CrbEvent[] | Error>();
		let counted = false;
		// A kept summary the fold contradicts (CAR-367).
		let changed = false;
		await Promise.all(
			misses.map(async (memo) => {
				const key = keyOf(memo);
				let counting = this.#counting.get(key);
				if (!counting) {
					try {
						memo.events ??= eventsOf(read, memo.progressTip);
					} catch (error) {
						console.error(
							`crb: no coverage for ${memo.review?.id} in ${repo}: ${String(error)}`,
						);
						return;
					}
					const events = memo.events;
					if (this.#confirm(memo, events)) {
						changed = true;
						if (!memo.review) {
							memo.events = undefined;
							return;
						}
					}
					counting = this.#count(repo, slug, memo.review?.id, events).finally(
						() => this.#counting.delete(key),
					);
					this.#counting.set(key, counting);
				}
				const done = await counting;
				if (done) {
					memo.coverage = done.coverage;
					memo.coverageHead = done.head;
					memo.events = undefined;
					counted = true;
				}
			}),
		);
		if (changed) await this.#writeSummaries(repo, slug);
		if (counted) await this.#writeDisk(repo, slug);
	}

	/**
	 * Checks a summary kept on disk against `events`, the progress history
	 * at its tip, folded by this build: what the progress half says (the
	 * patch set's head, the last action, started at all) replaces what was
	 * kept when they differ, so a summary made by other code can never say
	 * a head the fold doesn't (Home's "head moved" reads it). True when it
	 * changed. The meta half (the PR, a pinned head) comes from the
	 * review's creation, which no build reads differently.
	 */
	#confirm(memo: Memo, events: CrbEvent[]): boolean {
		if (!memo.unconfirmed || !memo.review) return false;
		memo.unconfirmed = undefined;
		const now = progressSummary(events);
		const kept = memo.review;
		if (now?.head === kept.head && now.lastActedAt === kept.lastActedAt) {
			return false;
		}
		console.error(
			`crb: the kept summary of ${kept.id} differed from its refs; read again`,
		);
		memo.review = now ? { ...kept, ...now } : null;
		return true;
	}

	/**
	 * The coverage of a progress ref's `events`; undefined when the patch
	 * set's commits aren't readable: no coverage to claim (shown as not
	 * counted),
	 * tried again next time from the memo's kept events.
	 */
	async #count(
		repo: string,
		slug: string,
		reviewId: string | undefined,
		events: CrbEvent[],
	): Promise<Counted | undefined> {
		const patchset = foldProgress(events, undefined, []).patchset;
		if (!patchset) return undefined;
		let snapshot: Snapshot;
		try {
			snapshot = await this.#snapshot(repo, patchset.mergeBase, patchset.head);
		} catch {
			return undefined;
		}
		// Old-format marks read through their patch sets' snapshots (fold.ts:
		// marks on hunks now cut at whitespace-only runs count on their
		// pieces, CAR-156): only those the latest patch set's marks read
		// (its own, and those its line carries come from), from their pins.
		// One that can't be built reads unreviewed (fail closed), never
		// costing the review its coverage.
		const known = new Map([[snapshot.revision, snapshot]]);
		const need = [patchset.revision];
		const earlier = async (record: PatchsetRecord) => {
			const pins = await this.#pins(repo, slug, reviewId, record.number);
			return this.#snapshot(
				repo,
				pins.base ?? record.mergeBase,
				pins.head ?? record.head,
			);
		};
		await Promise.all(
			legacyPatchsets(events, need)
				.filter((record) => record.revision !== patchset.revision)
				.map(async (record) => {
					try {
						const built = await earlier(record);
						known.set(built.revision, built);
					} catch {
						// Fail closed: its old marks read unreviewed.
					}
				}),
		);
		// A chained carry's source is built only while no verdict of its
		// checks is kept (CAR-443), past the snapshot LRU: it is read once,
		// for its verdicts, and must not push out the latest patch set's
		// snapshot that every recount reads. One that can't be built
		// carries no further (fail closed).
		const { progress } = await foldChecked(
			events,
			known,
			need,
			this.#verdicts,
			async (record) => {
				const pins = await this.#pins(repo, slug, reviewId, record.number);
				return this.#limited(() =>
					this.#build(
						repo,
						pins.base ?? record.mergeBase,
						pins.head ?? record.head,
					),
				);
			},
		);
		return {
			coverage: coverageOf(snapshot, progress),
			head: patchset.head,
		};
	}

	/** Patch set `n`'s pin refs (null each when missing or unreadable). */
	async #pins(
		repo: string,
		slug: string,
		reviewId: string | undefined,
		n: number,
	): Promise<{ head: string | null; base: string | null }> {
		if (!reviewId) return { head: null, base: null };
		const ref = `refs/crb/reviews/${reviewId}/reviewers/${slug}/patchsets/${n}`;
		const store = this.#store(repo);
		const [head, base] = await Promise.all([
			store.tip(ref).catch(() => null),
			store.tip(`${ref}-base`).catch(() => null),
		]);
		return { head, base };
	}

	/**
	 * The coverage file of `repo`, `slug` and this build (hashed: no path or
	 * slug in its name); two builds running at once (main and a branch
	 * instance on the same cache) keep files of their own.
	 */
	#diskPath(repo: string, slug: string): string {
		const name = createHash("sha256")
			.update(`${repo}\0${slug}\0${this.#buildKey}`)
			.digest("hex");
		return join(coverageDir(), `${name}.json`);
	}

	/**
	 * The clone's coverage file for `slug`, read once per server. A file
	 * that can't be read or parsed, of another version, or of another clone
	 * or slug is empty; an entry that doesn't check out is dropped alone.
	 */
	#readDisk(repo: string, slug: string): Promise<Map<string, DiskEntry>> {
		const key = `${repo}\0${slug}`;
		let disk = this.#disk.get(key);
		if (!disk) {
			disk = (async () => {
				const entries = new Map<string, DiskEntry>();
				if (this.#buildKey === null) return entries;
				let parsed: unknown;
				try {
					parsed = JSON.parse(
						await readFile(this.#diskPath(repo, slug), "utf8"),
					);
				} catch {
					return entries;
				}
				if (typeof parsed !== "object" || parsed === null) return entries;
				const file = parsed as Record<string, unknown>;
				if (
					file.version !== this.#buildKey ||
					file.repo !== repo ||
					file.slug !== slug ||
					typeof file.reviews !== "object" ||
					file.reviews === null
				) {
					return entries;
				}
				for (const [id, value] of Object.entries(file.reviews)) {
					const entry = diskEntry(value);
					if (entry) entries.set(id, entry);
				}
				return entries;
			})();
			this.#disk.set(key, disk);
		}
		return disk;
	}

	/**
	 * Keeps the counted coverage of the clone's reviews (as the last scan
	 * holds them) on disk: one small file per clone and slug, bounded by the
	 * started reviews that exist. A failed write keeps the memory copy.
	 */
	async #writeDisk(repo: string, slug: string): Promise<void> {
		if (this.#buildKey === null) return;
		if (!this.#pruned) {
			this.#pruned = true;
			await prune(coverageDir());
		}
		const key = `${repo}\0${slug}`;
		const disk = await this.#readDisk(repo, slug);
		const memos = this.#memos.get(key);
		const next = new Map<string, DiskEntry>();
		for (const [id, memo] of memos ?? []) {
			if (memo.review && memo.coverage && memo.coverageHead) {
				next.set(id, {
					metaTip: memo.metaTip,
					progressTip: memo.progressTip,
					head: memo.coverageHead,
					coverage: memo.coverage,
				});
			} else {
				// Not counted this time: what disk had at the same tips stays.
				const kept = disk.get(id);
				if (
					kept &&
					kept.metaTip === memo.metaTip &&
					kept.progressTip === memo.progressTip
				) {
					next.set(id, kept);
				}
			}
		}
		this.#disk.set(key, Promise.resolve(next));
		try {
			await writeFileAtomic(
				this.#diskPath(repo, slug),
				JSON.stringify({
					version: this.#buildKey,
					repo,
					slug,
					reviews: Object.fromEntries(next),
				}),
			);
		} catch (error) {
			console.error(`crb: coverage not kept for ${repo}: ${String(error)}`);
		}
	}

	/**
	 * The summary file of `repo` and `slug` (hashed: no path or slug in its
	 * name). Keyed by SUMMARY_VERSION, not the build: an update keeps it.
	 */
	#summaryPath(repo: string, slug: string): string {
		const name = createHash("sha256")
			.update(`${repo}\0${slug}\0${SUMMARY_VERSION}`)
			.digest("hex");
		return join(summaryDir(), `${name}.json`);
	}

	/**
	 * The clone's summary file for `slug`, read once per server. A file that
	 * can't be read or parsed, of another version, clone or slug is empty;
	 * an entry that doesn't check out is dropped alone. A build its commit
	 * doesn't name (a dev tree) reads none: its summary code may differ.
	 */
	#readSummaries(
		repo: string,
		slug: string,
	): Promise<Map<string, SummaryEntry>> {
		const key = `${repo}\0${slug}`;
		let saved = this.#summaries.get(key);
		if (!saved) {
			saved = (async () => {
				const entries = new Map<string, SummaryEntry>();
				if (this.#buildKey === null) return entries;
				let parsed: unknown;
				try {
					parsed = JSON.parse(
						await readFile(this.#summaryPath(repo, slug), "utf8"),
					);
				} catch {
					return entries;
				}
				if (typeof parsed !== "object" || parsed === null) return entries;
				const file = parsed as Record<string, unknown>;
				if (
					file.version !== SUMMARY_VERSION ||
					file.repo !== repo ||
					file.slug !== slug ||
					typeof file.reviews !== "object" ||
					file.reviews === null
				) {
					return entries;
				}
				for (const [id, value] of Object.entries(file.reviews)) {
					const entry = summaryEntry(id, value);
					if (entry) entries.set(id, entry);
				}
				await this.#touch(this.#summaryPath(repo, slug));
				return entries;
			})();
			this.#summaries.set(key, saved);
		}
		return saved;
	}

	/**
	 * Marks a file in use (its mtime) when it's older than TOUCH_EVERY_MS,
	 * so a clone whose reviews don't move keeps its file past pruning
	 * (which goes by mtime). Best effort: a failure costs a read later.
	 */
	async #touch(path: string): Promise<void> {
		try {
			const now = this.#now();
			if (now - (await stat(path)).mtimeMs < TOUCH_EVERY_MS) return;
			const at = new Date(now);
			await utimes(path, at, at);
		} catch {
			// Gone or not ours: read again at worst.
		}
	}

	/**
	 * Keeps the summaries of the clone's reviews (as the last scan holds
	 * them, broken ones left out) on disk: one small file per clone and
	 * slug, bounded by the reviews that exist. A failed write keeps the
	 * memory copy. Two crb processes on one cache (main and a branch
	 * instance) may overwrite each other's: every entry is checked against
	 * the tips git lists, so that costs at most a miss. Written on the
	 * request path, only after a git log read something fresh: one small
	 * atomic write beside that log (and, once per server, the prune).
	 */
	async #writeSummaries(repo: string, slug: string): Promise<void> {
		if (this.#buildKey === null) return;
		if (!this.#prunedSummaries) {
			this.#prunedSummaries = true;
			await prune(summaryDir());
		}
		const key = `${repo}\0${slug}`;
		const next = new Map<string, SummaryEntry>();
		for (const [id, memo] of this.#memos.get(key) ?? []) {
			// Not started (or broken): read again after a restart (SummaryEntry).
			if (memo.broken || !memo.review) continue;
			next.set(id, {
				metaTip: memo.metaTip,
				progressTip: memo.progressTip,
				review: memo.review,
			});
		}
		this.#summaries.set(key, Promise.resolve(next));
		try {
			await writeFileAtomic(
				this.#summaryPath(repo, slug),
				JSON.stringify({
					version: SUMMARY_VERSION,
					repo,
					slug,
					reviews: Object.fromEntries(next),
				}),
			);
		} catch (error) {
			console.error(`crb: summaries not kept for ${repo}: ${String(error)}`);
		}
	}
}

/**
 * Deletes the files in `dir` (coverage or summaries, and temp files a crash
 * left) not written for PRUNE_AFTER_MS: other builds' files, removed
 * clones'. One still in use is at worst counted or read again.
 */
async function prune(dir: string): Promise<void> {
	const names = await readdir(dir).catch(() => [] as string[]);
	const before = Date.now() - PRUNE_AFTER_MS;
	await Promise.all(
		names.map(async (name) => {
			const path = join(dir, name);
			try {
				if ((await stat(path)).mtimeMs < before)
					await rm(path, { force: true });
			} catch {
				// Gone already, or another crb's: nothing to do.
			}
		}),
	);
}

/** A tip's events as `read` has them; throws when it hasn't, or failed. */
function eventsOf(
	read: Map<string, CrbEvent[] | Error>,
	tip: string,
): CrbEvent[] {
	const events = read.get(tip);
	if (events === undefined) throw new Error(`not read: ${tip}`);
	if (events instanceof Error) throw events;
	return events;
}

/**
 * A review's summary from its meta and progress events; null: not started.
 * What it reads is pinned by SUMMARY_VERSION (and its test).
 */
export function summary(
	id: string,
	meta: CrbEvent[],
	events: CrbEvent[],
): Summary | null {
	const created = reviewCreated(meta);
	if (!created) return null;
	const details = created.details ?? {};
	const asOf = typeof details.asOf === "string" ? details.asOf : null;
	// Dev mode views of the past never count as started.
	if (asOf !== null) return null;
	const progress = progressSummary(events);
	if (!progress) return null;
	const { owner, repo: name, number } = created.pr;
	return {
		owner,
		repo: name,
		number,
		id,
		pinnedHead: typeof details.head === "string" ? details.head : null,
		head: progress.head,
		asOf,
		lastActedAt: progress.lastActedAt,
	};
}

/**
 * The part of a summary the reviewer's progress history makes: its patch
 * set's head and their last action; null: not started (no patch set).
 */
function progressSummary(
	events: CrbEvent[],
): { head: string; lastActedAt: string } | null {
	const { patchset } = foldProgress(events, undefined, []);
	if (!patchset) return null;
	let last = 0;
	// Only what the reviewer did: never compaction's marker (CAR-13).
	for (const e of events) if (isActivity(e) && e.ts > last) last = e.ts;
	return { head: patchset.head, lastActedAt: new Date(last).toISOString() };
}
