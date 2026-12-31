import type { Snapshot } from "../../shared/types.js";
import { Activity, runIn } from "../activity.js";
import { buildSnapshot } from "../diff/snapshot.js";
import { inBackground, runGit } from "../git.js";
import { tracer } from "../trace.js";
import { conversionPatchsets, convertLegacy, parseLine } from "./convert.js";
import { type CrbEvent, isSlug, newEvent, parseEventLines } from "./events.js";
import { isLegacyMark, type PatchsetRecord } from "./fold.js";
import { RefConflictError, RefStore } from "./refStore.js";

/*
 * Compaction (docs/review-data-storage.md, "Compaction"): once a review's PR
 * is merged or closed (GitHub's state, principle 7), each of its event refs
 * is rewritten to one root commit holding every event line of its history
 * (each message's lines past its summary that start with `{`, trimmed: all
 * a reader can parse; nothing else is kept), verbatim and in the order
 * readers see them now, plus a `compacted` event.
 * The old commits become unreachable; git drops them only when something
 * prunes (crb never does; same doc). Nothing a reader folds can change: the
 * lines are the same lines in the same order, so every fold (coverage,
 * marks, carries, placements, agent threads) gives the same answer.
 */

/** The refs holding events: meta, and each reviewer's progress, agent threads, glossary, chapters, triage and artifacts. Never a patch set's or an artifact's pins. */
const EVENT_REF =
	/^refs\/crb\/reviews\/[0-9a-hjkmnp-tv-z]{26}\/(?:meta|reviewers\/([a-z0-9-]{1,64})\/(?:progress|agent\/threads|glossary|chapters|triage|artifacts))$/;
const REVIEW_ID = /^[0-9a-hjkmnp-tv-z]{26}$/;

/** Tries per ref: each lost compare-and-swap race reads the new tip and builds again. */
const MAX_TRIES = 5;

/**
 * A ref compacted before is compacted again only once this many commits
 * sit on its compacted root: each compaction leaves a full copy of the
 * history unreachable (kept until a prune), so a few marks made after the
 * merge don't each cost one.
 */
export const RECOMPACT_AFTER = 20;

interface CompactedRef {
	ref: string;
	/** The tip before. */
	from: string;
	/** The compacted commit now at the ref. */
	to: string;
	/** Commits folded into it. */
	commits: number;
	/** Event lines carried over (exact duplicates dropped). */
	lines: number;
}

export interface CompactOptions {
	/** Test hook: runs after the compacted commit is built, before the ref is swapped. */
	beforeSwap?: (ref: string) => Promise<void>;
	/** Commits on a compacted root that make it compact again (default RECOMPACT_AFTER). */
	recompactAfter?: number;
}

export interface CompactResult {
	compacted: CompactedRef[];
	/** Refs left as they were because a write kept racing, or their history couldn't be read. */
	skipped: { ref: string; reason: string }[];
}

/**
 * Compacts review `reviewId`'s event refs that hold more than one commit.
 * `actor` (a slug) authors the meta ref's commit; a reviewer's ref keeps
 * its reviewer as author. Each ref is its own compare-and-swap: a write
 * that lands meanwhile makes it build again on the new tip, so no write is
 * lost; past MAX_TRIES the ref is left uncompacted (skipped), never half
 * done. Its git processes don't grow with the review's events, nor with
 * the other reviews in the clone: one for-each-ref, then per ref a log, a
 * commit-tree and an update-ref.
 */
export function compactReview(
	store: RefStore,
	reviewId: string,
	actor: string,
	options: CompactOptions = {},
): Promise<CompactResult> {
	if (options.beforeSwap) return compactNow(store, reviewId, actor, options);
	// One compaction per review at a time in this process (a Session's and
	// Home's of one review): a second ask shares the first's work.
	const key = `${store.repo}\0${reviewId}`;
	const running = inFlight.get(key);
	if (running !== undefined) return running;
	const run = compactNow(store, reviewId, actor, options).finally(() =>
		inFlight.delete(key),
	);
	inFlight.set(key, run);
	return run;
}

/** Compactions under way, by `<repo>\0<review id>`. */
const inFlight = new Map<string, Promise<CompactResult>>();

async function compactNow(
	store: RefStore,
	reviewId: string,
	actor: string,
	options: CompactOptions,
): Promise<CompactResult> {
	if (!REVIEW_ID.test(reviewId)) {
		throw new Error(`Invalid review id: ${reviewId}`);
	}
	if (!isSlug(actor)) throw new Error(`Invalid slug: ${actor}`);
	const traced = tracer();
	const span = traced.enabled
		? traced.start("crb: compact review", { review: reviewId })
		: null;
	const result: CompactResult = { compacted: [], skipped: [] };
	try {
		for (const { ref, tip, parents } of await eventRefs(store, reviewId)) {
			const progress = ref.endsWith("/progress");
			// A single commit has nothing to compact, unless it is a progress
			// ref still holding old-format marks to convert (CAR-373).
			if (parents === 0 && !progress) continue;
			const author = EVENT_REF.exec(ref)?.[1] ?? actor;
			const convert = progress
				? (lines: string[]) => convertRef(store, ref, lines, author)
				: undefined;
			try {
				const done = await compactRef(
					store,
					ref,
					tip,
					author,
					options,
					convert,
				);
				if (done) result.compacted.push(done);
			} catch (error) {
				result.skipped.push({
					ref,
					reason: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return result;
	} finally {
		span?.end({
			compacted: result.compacted.length,
			skipped: result.skipped.length,
		});
	}
}

/** The review's event refs, with their tips and how many parents each tip has. */
async function eventRefs(
	store: RefStore,
	reviewId: string,
): Promise<{ ref: string; tip: string; parents: number }[]> {
	const out = await runGit(
		store.repo,
		[
			"for-each-ref",
			"--format=%(objectname) %(refname) %(parent)",
			"--end-of-options",
			`refs/crb/reviews/${reviewId}/`,
		],
		{ allowFailure: true },
	);
	const refs: { ref: string; tip: string; parents: number }[] = [];
	for (const line of out.split("\n")) {
		const [tip, ref, ...parents] = line.split(" ").filter(Boolean);
		if (!tip || !ref || !EVENT_REF.test(ref)) continue;
		refs.push({ ref, tip, parents: parents.length });
	}
	return refs;
}

/**
 * The event lines of `tip`'s history as readers see them: oldest commit
 * first, the summary line skipped. `compactedRoot`: its first commit is a
 * compaction's.
 */
async function historyOf(
	store: RefStore,
	tip: string,
): Promise<{
	commits: number;
	lines: string[];
	compactedRoot: boolean;
	/** The root's compaction found its old marks couldn't be converted. */
	unconverted: boolean;
	/** A commit after the root holds an old-format mark (an older crb wrote). */
	legacyOnTop: boolean;
}> {
	const out = await runGit(store.repo, [
		"--no-replace-objects",
		"-c",
		"log.showSignature=false",
		"-c",
		"i18n.logOutputEncoding=UTF-8",
		"log",
		"-z",
		"--reverse",
		"--no-color",
		"--format=%H%n%B",
		"--end-of-options",
		tip,
	]);
	// Each record is its commit's OID, then its message; `-z` ends the last
	// one with nothing after it.
	const records: string[] = [];
	for (const record of out.split("\0")) {
		const oid = /^[0-9a-f]{40,64}(?:\n|$)/.exec(record);
		if (oid) records.push(record.slice(oid[0].length));
	}
	const lines: string[] = [];
	const seen = new Set<string>();
	for (const body of records) {
		// As parseEventLines reads a message: past the summary, each line that
		// may be an event. Kept whether this version understands it or not.
		for (const raw of body.split(/\r?\n/).slice(1)) {
			const text = raw.trim();
			if (!text.startsWith("{") || seen.has(text)) continue;
			seen.add(text);
			lines.push(text);
		}
	}
	const marker = parseEventLines(records[0] ?? "").find(
		(e) => e.type === "compacted",
	);
	return {
		commits: records.length,
		lines,
		compactedRoot: marker !== undefined,
		unconverted: marker?.details?.unconverted === true,
		legacyOnTop: records
			.slice(1)
			.some((body) => parseEventLines(body).some(isLegacyMark)),
	};
}

async function compactRef(
	store: RefStore,
	ref: string,
	firstTip: string,
	author: string,
	options: CompactOptions,
	convert?: (lines: string[]) => Promise<ConvertOutcome>,
	/**
	 * Only to convert old-format marks (CAR-383, an open review): nothing
	 * is written unless the conversion succeeds or a mismatch is recorded.
	 */
	convertOnly = false,
): Promise<CompactedRef | null> {
	let tip: string | null = firstTip;
	for (let attempt = 1; ; attempt++) {
		const history = await historyOf(store, tip);
		const { commits, compactedRoot } = history;
		if (convertOnly) {
			// No old mark, or a mismatch recorded with no old mark since.
			if (!convert || !history.lines.some(isLegacyLine)) return null;
			if (history.unconverted && !history.legacyOnTop) return null;
		}
		// Old-format marks become line marks when the result folds the same
		// (convert.ts); else the lines stay as they are. A conversion that
		// failed is recorded in the marker (one rewrite) and not tried again
		// until the ref is compacted again anyway.
		const after = options.recompactAfter ?? RECOMPACT_AFTER;
		const tryConvert =
			convert !== undefined &&
			history.lines.some(isLegacyLine) &&
			(convertOnly ||
				!(history.unconverted && (commits <= 1 || commits - 1 < after)));
		const outcome = tryConvert ? await convert(history.lines) : null;
		const converted = Array.isArray(outcome) ? outcome : null;
		// Only a conversion that can't fold the same is recorded; one whose
		// snapshots couldn't be built (a transient git failure) is tried
		// again by the next process.
		const failed = outcome === "mismatch";
		const lines = converted ?? history.lines;
		if (convertOnly && !converted && !failed) return null;
		// Already one commit (another compaction won the race): done.
		if (commits <= 1 && !converted && !failed) return null;
		// Compacted before, and too little on top yet to be worth a copy,
		// unless it still holds old-format marks to convert (once).
		if (compactedRoot && commits - 1 < after && !converted && !failed) {
			return null;
		}
		const marker = newEvent(
			"compacted",
			author,
			{
				from: tip,
				commits,
				// Read by compaction only (never by a fold): see historyOf.
				...(failed ? { details: { unconverted: true } } : {}),
			},
			"auto",
		);
		const message = `crb: compacted ${commits} commits\n\n${[
			...lines,
			JSON.stringify(marker),
		]
			.map((l) => `${l}\n`)
			.join("")}`;
		// The artifacts ref's commits carry a tree (every version's blobs):
		// the root keeps the tip's. Every other ref's is empty.
		const tree = ref.endsWith("/artifacts")
			? (await runGit(store.repo, ["rev-parse", `${tip}^{tree}`])).trim()
			: undefined;
		const oid = await store.commitMessage(null, message, author, tree);
		await options.beforeSwap?.(ref);
		try {
			await store.transaction([{ ref, newOid: oid, oldOid: tip }]);
			return { ref, from: tip, to: oid, commits, lines: lines.length };
		} catch (error) {
			if (!(error instanceof RefConflictError)) throw error;
			if (attempt >= MAX_TRIES) {
				throw new Error(`${ref} kept moving; left uncompacted`);
			}
			tip = await store.tip(ref);
			// Deleted meanwhile: nothing to compact.
			if (!tip) return null;
		}
	}
}

/** A patch set's snapshot, as the caller builds them (a session's, cached). */
export type PatchsetSnapshots = (record: PatchsetRecord) => Promise<Snapshot>;

/** Patch set `record`'s snapshot from its pins (else its record). */
async function pinnedSnapshot(
	store: RefStore,
	reviewer: string,
	record: PatchsetRecord,
): Promise<Snapshot> {
	const [head, base] = await Promise.all([
		store.tip(`${reviewer}/patchsets/${record.number}`),
		store.tip(`${reviewer}/patchsets/${record.number}-base`),
	]);
	return buildSnapshot(
		store.repo,
		base ?? record.mergeBase,
		head ?? record.head,
	);
}

/**
 * Converts reviewer `slug`'s progress ref of review `reviewId` from
 * old-format marks to line marks when a review is opened (CAR-383), by
 * compaction's rewrite (compactRef: compare-and-swap, a write landing
 * meanwhile makes it read and convert again, up to MAX_TRIES, else left
 * as it was): only when the conversion folds the same; a mismatch is
 * recorded in the marker (not tried again until an older crb writes an
 * old mark on top); a snapshot that can't be built writes nothing (tried
 * on the next open). Null when nothing was written.
 */
export async function convertProgress(
	store: RefStore,
	reviewId: string,
	slug: string,
	options: {
		/** Test hook: the patch sets' snapshots (default: built from the pins). */
		snapshots?: PatchsetSnapshots;
		/** Test hook: as CompactOptions.beforeSwap. */
		beforeSwap?: (ref: string) => Promise<void>;
	} = {},
): Promise<CompactedRef | null> {
	if (!REVIEW_ID.test(reviewId)) {
		throw new Error(`Invalid review id: ${reviewId}`);
	}
	if (!isSlug(slug)) throw new Error(`Invalid slug: ${slug}`);
	const ref = `refs/crb/reviews/${reviewId}/reviewers/${slug}/progress`;
	// The events as read for the page (cached by tip): no history walk
	// unless there is something to convert, so opening a converted review
	// costs nothing more.
	const { tip, events } = await store.readEventsAt(ref);
	if (!tip || !hasOldMarksToConvert(events)) return null;
	return compactRef(
		store,
		ref,
		tip,
		slug,
		{ beforeSwap: options.beforeSwap },
		(lines) => convertRef(store, ref, lines, slug, options.snapshots),
		true,
	);
}

/**
 * Whether `events` (oldest first) hold an old-format mark to convert: any,
 * unless a recorded mismatch (a `compacted` marker with
 * `details.unconverted`) came after every one of them.
 */
function hasOldMarksToConvert(events: CrbEvent[]): boolean {
	let lastOld = -1;
	let lastRefused = -1;
	events.forEach((e, i) => {
		if (isLegacyMark(e)) lastOld = i;
		else if (e.type === "compacted" && e.details?.unconverted === true) {
			lastRefused = i;
		}
	});
	return lastOld >= 0 && lastOld > lastRefused;
}

/** An event line a crb before CAR-373 wrote: a mark by cluster key. */
function isLegacyLine(line: string): boolean {
	const event = parseLine(line);
	return event !== null && isLegacyMark(event);
}

/**
 * A conversion's outcome: the converted lines; "mismatch" when it can't
 * fold the same (or a pin names another snapshot: lasting); "unavailable"
 * when a snapshot couldn't be built (maybe transient).
 */
type ConvertOutcome = string[] | "mismatch" | "unavailable";

/**
 * A progress ref's lines with its old-format marks converted
 * (convertLegacy), each patch set's snapshot from `source`, else built
 * from its pins (else its record): "unavailable" when a snapshot can't be
 * built, "mismatch" when the conversion doesn't fold the same.
 */
async function convertRef(
	store: RefStore,
	ref: string,
	lines: string[],
	author: string,
	source?: PatchsetSnapshots,
): Promise<ConvertOutcome> {
	const events = lines.map(parseLine).filter((e): e is CrbEvent => e !== null);
	const reviewer = ref.slice(0, -"/progress".length);
	const snapshots = new Map<string, Snapshot>();
	try {
		for (const record of conversionPatchsets(events)) {
			const snapshot = source
				? await source(record)
				: await pinnedSnapshot(store, reviewer, record);
			if (snapshot.revision !== record.revision) return "mismatch";
			snapshots.set(snapshot.revision, snapshot);
		}
	} catch {
		return "unavailable";
	}
	return convertLegacy(lines, snapshots, author) ?? "mismatch";
}

type RunCompaction = (
	repoDir: string,
	reviewId: string,
	actor: string,
) => Promise<CompactResult>;

/**
 * Home's compactions: a review whose PR Home sees merged or closed is
 * compacted once per process, in the background, one review at a time, off
 * every request's path. reset() (the test hook's) drops what is queued.
 */
export class Compactions {
	readonly #tried = new Set<string>();
	#queue: Promise<void> = Promise.resolve();
	#generation = 0;

	constructor(
		private readonly run: RunCompaction = (repoDir, id, actor) =>
			compactReview(new RefStore(repoDir), id, actor),
	) {}

	/** Queues review `reviewId` of clone `repoDir`, unless tried before. */
	schedule(repoDir: string, reviewId: string, actor: string): void {
		const key = `${repoDir}\0${reviewId}`;
		if (this.#tried.has(key)) return;
		this.#tried.add(key);
		const generation = this.#generation;
		this.#queue = this.#queue.then(async () => {
			if (generation !== this.#generation) return;
			try {
				// Its gits queue behind every request's (CAR-368), in an
				// Activity of its own: never shown as the Home request's that
				// scheduled it.
				const result = await inBackground(() =>
					runIn(new Activity(), () => this.run(repoDir, reviewId, actor)),
				);
				for (const s of result.skipped) {
					console.warn(`crb: not compacted: ${s.ref}: ${s.reason}`);
				}
			} catch (error) {
				console.warn(`crb: compaction failed: ${(error as Error).message}`);
			}
		});
	}

	/** Resolves once nothing queued runs (the test hook's reset waits for it). */
	idle(): Promise<void> {
		return this.#queue;
	}

	/** Drops what is queued and forgets what was tried (a fresh process's state). */
	reset(): void {
		this.#generation++;
		this.#tried.clear();
	}
}
