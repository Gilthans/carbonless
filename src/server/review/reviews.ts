import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ulid } from "ulid";
import type { AgentIdentity } from "../../shared/agent.js";
import { orderedRows } from "../../shared/displayOrder.js";
import {
	editLayout,
	type LayoutEdit,
	type StoredLayout,
} from "../../shared/layout.js";
import { type LineRanges, parseRanges, size } from "../../shared/lineRanges.js";
import { fitRanges, sinceMarkKey } from "../../shared/pieces.js";
import type {
	Cluster,
	SinceMark,
	Snapshot,
	StateChange,
} from "../../shared/types.js";
import { ARTIFACT_MARKS, ARTIFACT_SINCE_MARKS } from "../artifacts/snapshot.js";
import { readBlob, readRef } from "../catFile.js";
import { clonePathIn } from "../clone.js";
import { buildSnapshot } from "../diff/snapshot.js";
import { runGit } from "../git.js";
import {
	type CompactResult,
	compactReview,
	convertProgress,
} from "./compact.js";
import {
	type CarriedEvent,
	type CrbEvent,
	type EventBase,
	isSlug,
	type LayoutCarriedEvent,
	type LineMarksEvent,
	type LinesCarriedEvent,
	type MarksCarriedEntry,
	newEvent,
	packCarries,
	packLayoutCarries,
	packLineMarks,
	parseEventLines,
	type ReviewCreatedEvent,
	type ShapeCode,
} from "./events.js";
import {
	foldChecked,
	foldLegacy,
	foldProgress,
	legacyPatchsets,
	type PatchsetRecord,
	type ProgressState,
} from "./fold.js";
import { CarryVerdicts } from "./lineMarks.js";
import { carriesOf, lineCarriesOf, lineWrite } from "./lineWrite.js";
import { pruneOlderThan, STAMP_MAX_AGE_MS } from "./refStamp.js";
import { RefConflictError, RefStore } from "./refStore.js";

/** The pull request fields a review records (Task 5's PrMeta fits this). */
export interface ReviewPr {
	owner: string;
	repo: string;
	number: number;
	url: string;
	baseBranch: string;
	headBranch: string;
	headRepo: string;
}

/**
 * State changes refused for what they say (HTTP 400, naming `keys`, the
 * refused changes' cluster keys, so a client can resend the rest).
 */
export class RefusedChangeError extends Error {
	constructor(
		message: string,
		readonly keys: string[],
	) {
		super(message);
	}
}

/** A state change names a cluster the snapshot doesn't have (HTTP 400). */
export class UnknownClusterError extends RefusedChangeError {}

/** A state change is malformed, e.g. an unknown state (HTTP 400). */
export class InvalidChangeError extends RefusedChangeError {}

/**
 * A cluster layout edit refused for what it says (HTTP 400): an unknown
 * path, a file with no line clusters, rows that aren't changed lines,
 * clusters that are unknown or not adjacent, too many entries. `reason`
 * says why; `ids`, when given, are the layout cluster ids at fault. Not a
 * RefusedChangeError: those name cluster keys of state changes.
 */
export class LayoutRefusedError extends Error {
	constructor(
		readonly reason: string,
		readonly ids?: string[],
	) {
		super(reason);
	}
}

/** Who edits a layout: the reviewer, or an agent (named in the event). */
export type LayoutAuthor = { by: "human" } | { by: "ai"; agent: AgentIdentity };

/**
 * The layout of file `path` that starting a patch set with `start` carries
 * in (its `layoutCarried`), so a layout edit on a snapshot that is no patch
 * set yet is checked against what the reviewer sees before it starts one.
 */
function layoutOnStart(
	start: PatchsetStart | undefined,
	path: string,
): StoredLayout | undefined {
	const file = start?.layoutCarried?.files.find((f) => f.path === path);
	return file ? { cuts: file.cuts, joins: file.joins } : undefined;
}

/** A layout edit that leaves the stored layout as it is: nothing to write. */
class UnchangedLayout extends Error {}

const LAYOUT_VERBS = {
	split: "split clusters",
	merge: "merged clusters",
	reset: "reset clusters",
} as const;

/**
 * The message for `refused` changes: the first one's, and how many more.
 */
export function refusedMessage(first: string, refused: number): string {
	return refused > 1 ? `${first} (and ${refused - 1} more)` : first;
}

/**
 * The write targets a snapshot that is no patch set of the reviewer's and
 * no start was given (HTTP 409): a stale tab, or another tab started a
 * patch set on a different snapshot.
 */
export class StaleSnapshotError extends Error {}

/** The write targets an earlier patch set: those are read-only (HTTP 409). */
export class ReadOnlyPatchsetError extends StaleSnapshotError {}

/**
 * What starting patch set n+1 records: the patch set it follows and how
 * the snapshot relates to it (null when unknown, or for PS1), and the
 * engine's carries into it (`to` is filled in; one event per rule).
 */
/**
 * Patch set `record`'s snapshot (of reviewer `slug` in review `reviewId`),
 * for reading its old-format marks (fold.ts, legacyPatchsets).
 */
export type SnapshotSource = (
	record: PatchsetRecord,
	reviewId: string,
	slug: string,
) => Promise<Snapshot>;

export interface PatchsetStart {
	since: number | null;
	shape: ShapeCode | null;
	baseBranch: string | null;
	interdiff: "available" | "unavailable" | null;
	carried: Omit<CarriedEvent, keyof EventBase | "to">[];
	/** The line carries (CAR-195), one event; none: nothing carried by line. */
	linesCarried?: Pick<LinesCarriedEvent, "from" | "states">;
	/**
	 * The cluster layouts carried in (CAR-240), as written: `layout-carried`
	 * by auto. None: no file carries a layout.
	 */
	layoutCarried?: Pick<LayoutCarriedEvent, "from" | "files">;
}

/** PS1's start: nothing before it, nothing carried. */
const FIRST_START: PatchsetStart = {
	since: null,
	shape: null,
	baseBranch: null,
	interdiff: null,
	carried: [],
};

/** Lost races on the progress ref a start retries before giving up. */
const START_TRIES = 8;

const REVIEW_ID = /^[0-9a-hjkmnp-tv-z]{26}$/;
const STATES = new Set(["unreviewed", "reviewed", "crossed-off"]);
const VERBS = {
	unreviewed: "reset",
	reviewed: "reviewed",
	"crossed-off": "crossed off",
} as const;

/** One part of a write, for its commit's subject (subjectOf). */
interface SummaryPart {
	/** What it did: "reviewed", "marked lines of", "marked pieces since PS1". */
	verb: string;
	/** Whether the verb is said of clusters ("reviewed 2 clusters"). */
	clusters: boolean;
	/** Its own wording when it is the write's only part. */
	alone?: string;
}

/** The longest commit subject subjectOf writes, "…" included. */
export const MAX_SUBJECT = 200;

/**
 * A write's commit subject: its parts, alike ones counted ("crb: reviewed
 * 2 clusters, reset 1 cluster in src/a.ts"), at most MAX_SUBJECT
 * characters. Informational only: readers use the JSON lines.
 */
export function subjectOf(parts: SummaryPart[], paths: string[]): string {
	const [only] = parts;
	let summary: string;
	if (parts.length === 1 && only?.alone) summary = only.alone;
	else {
		const counts = new Map<string, { part: SummaryPart; n: number }>();
		for (const part of parts) {
			const seen = counts.get(part.verb);
			if (seen) seen.n++;
			else counts.set(part.verb, { part, n: 1 });
		}
		summary = [...counts.values()]
			.map(({ part, n }) => {
				if (part.clusters)
					return `${part.verb} ${n} cluster${n === 1 ? "" : "s"}`;
				return n === 1 ? part.verb : `${part.verb} (${n} times)`;
			})
			.join(", ");
	}
	const subject = `crb: ${summary} in ${whereOf(paths)}`;
	return subject.length <= MAX_SUBJECT
		? subject
		: `${subject.slice(0, MAX_SUBJECT - 1)}…`;
}

/** Where a commit's changes are: the one path, or how many files. */
function whereOf(paths: string[]): string {
	const unique = new Set(paths);
	const [only] = unique;
	return unique.size === 1 && only !== undefined
		? only
		: `${unique.size} files`;
}

/** Which view of a PR a review is of (dev and pinned modes; see prKey). */
export interface PrView {
	/** As of this cutoff (canonical ISO). */
	asOf?: string;
	/** Pinned on this head commit (full OID, crb --head). */
	head?: string;
}

/**
 * The source key: `<owner>/<repo>#<number>`, lowercased. As of a cutoff
 * (dev mode), `@<cutoff>` follows; pinned on a head (crb --head),
 * `^<head>`. Each such view gets a review of its own and never touches the
 * PR's real one. (`^` never occurs in an ISO time, `@` never in an OID.)
 */
export const prKey = (
	pr: Pick<ReviewPr, "owner" | "repo" | "number">,
	view: PrView = {},
) =>
	`${pr.owner.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}${view.asOf ? `@${view.asOf}` : ""}${view.head ? `^${view.head}` : ""}`;
const lookupRef = (key: string) =>
	`refs/crb/lookup/github-pr/${createHash("sha256").update(key).digest("hex")}`;
const reviewRef = (id: string) => `refs/crb/reviews/${id}`;
const reviewerRef = (id: string, slug: string) =>
	`${reviewRef(id)}/reviewers/${slug}`;
export const progressRef = (id: string, slug: string) =>
	`${reviewerRef(id, slug)}/progress`;
/** The refs pinning patch set `n`'s head and merge base (storage doc, "Ref layout"). */
const patchsetRefs = (reviewer: string, n: number) => ({
	head: `${reviewer}/patchsets/${n}`,
	base: `${reviewer}/patchsets/${n}-base`,
});

/**
 * Reviews of GitHub pull requests and each reviewer's patch sets and cluster
 * states, stored in crb refs. See docs/review-data-storage.md.
 */
/** Folds a service keeps (by ref tip and what was asked). */
const MAX_FOLDS = 16;

/** The latest patch set's snapshot id in `events`, if any. */
function latestRevision(events: CrbEvent[]): [string] | undefined {
	const latest = foldProgress(events, undefined, []).patchset;
	return latest ? [latest.revision] : undefined;
}

/** A write's extras: `details` on every event it writes (informational). */
export interface WriteOpts {
	details?: Record<string, unknown>;
}

export class ReviewService {
	#source: SnapshotSource;
	/** Folds by ref tip and need (#fold). */
	readonly #folds = new Map<string, ProgressState>();
	/** Snapshots the default source built, by snapshot id. */
	readonly #built = new Map<string, Promise<Snapshot>>();
	/**
	 * Chained carries' content-check verdicts (CAR-443): an earlier patch
	 * set's snapshot is built once for them, never again for a fold.
	 */
	readonly #verdicts = new CarryVerdicts();

	constructor(
		private readonly store: RefStore,
		snapshots?: SnapshotSource,
	) {
		this.#source =
			snapshots ?? ((record, id, slug) => this.#build(record, id, slug));
	}

	/**
	 * Where the fold gets a patch set's snapshot to read its old-format
	 * marks (a session passes its own, cached ones).
	 */
	setSnapshotSource(source: SnapshotSource): void {
		this.#source = source;
	}

	/**
	 * Patch set `record`'s snapshot, from its pins (else its record), built
	 * once per service.
	 */
	patchsetSnapshot(
		reviewId: string,
		slug: string,
		record: PatchsetRecord,
	): Promise<Snapshot> {
		return this.#build(record, reviewId, slug);
	}

	/**
	 * The reviewer's patch sets, folded without any snapshot: right about
	 * patch sets, since marks and placements, not about old-format marks.
	 */
	async getPatchsets(reviewId: string, slug: string): Promise<ProgressState> {
		checkReviewId(reviewId);
		checkSlug(slug);
		return foldProgress(
			await this.store.readEvents(progressRef(reviewId, slug)),
			undefined,
			[],
		);
	}

	/** The reviewers with progress on the review (their slugs). */
	async reviewersWithProgress(reviewId: string): Promise<string[]> {
		checkReviewId(reviewId);
		const tips = await this.store.tips([
			`${reviewRef(reviewId)}/reviewers/*/progress`,
		]);
		const prefix = `${reviewRef(reviewId)}/reviewers/`;
		return [...tips.keys()]
			.map((r) => r.slice(prefix.length, -"/progress".length))
			.filter((slug) => slug !== "" && !slug.includes("/"));
	}

	/** The reviewer's progress events, as stored (CAR-334: the preset's tags). */
	async progressEvents(reviewId: string, slug: string): Promise<CrbEvent[]> {
		checkReviewId(reviewId);
		checkSlug(slug);
		return this.store.readEvents(progressRef(reviewId, slug));
	}

	#build(record: PatchsetRecord, reviewId: string, slug: string) {
		let built = this.#built.get(record.revision);
		if (!built) {
			built = (async () => {
				const pins = await this.patchsetPins(reviewId, slug, record.number);
				return buildSnapshot(
					this.store.repo,
					pins.base ?? record.mergeBase,
					pins.head ?? record.head,
				);
			})();
			built.catch(() => this.#built.delete(record.revision));
			this.#built.set(record.revision, built);
		}
		return built;
	}

	/**
	 * The snapshots folding `events` for `need` takes (legacyPatchsets),
	 * besides `known`, and those a chained carry's source needs while no
	 * verdict of its checks is kept (foldChecked, CAR-443): one that can't
	 * be built is left out (its old marks read unreviewed, its carried
	 * lines carry no further: fail closed). Built only when asked for: a
	 * review written since CAR-373 needs none beyond those.
	 */
	async #snapshotsFor(
		reviewId: string,
		slug: string,
		events: CrbEvent[],
		known: Snapshot[],
		need: string[] | undefined,
	): Promise<Map<string, Snapshot>> {
		const out = new Map(known.map((s) => [s.revision, s]));
		await Promise.all(
			legacyPatchsets(events, need)
				.filter((r) => !out.has(r.revision))
				.map(async (record) => {
					try {
						const snapshot = await this.#source(record, reviewId, slug);
						out.set(snapshot.revision, snapshot);
					} catch {
						// Fail closed: those marks read unreviewed.
					}
				}),
		);
		const { snapshots } = await foldChecked(
			events,
			out,
			need,
			this.#verdicts,
			(record) => this.#source(record, reviewId, slug),
		);
		return snapshots;
	}

	/**
	 * The fold of `events` (read at `tip`) for `need` (patch set snapshot
	 * ids; undefined: all), with the snapshots its old-format marks need,
	 * kept by tip: a page's many reads of an unchanged ref fold once.
	 */
	async #fold(
		reviewId: string,
		slug: string,
		tip: string | null,
		events: CrbEvent[],
		known: Snapshot[],
		need: string[] | undefined,
	): Promise<ProgressState> {
		const key = `${reviewId}\0${slug}\0${tip}\0${need === undefined ? "*" : [...need].sort().join(",")}\0${known
			.map((s) => s.revision)
			.sort()
			.join(",")}`;
		const kept = tip === null ? undefined : this.#folds.get(key);
		if (kept) return kept;
		const wanted = legacyPatchsets(events, need);
		const snapshots = await this.#snapshotsFor(
			reviewId,
			slug,
			events,
			known,
			need,
		);
		const folded = foldProgress(events, snapshots, need, this.#verdicts);
		// Kept only when every snapshot it needed was there: one that failed
		// to build is tried again on the next read.
		if (
			tip !== null &&
			folded.unchecked.size === 0 &&
			wanted.every((r) => snapshots.has(r.revision))
		) {
			if (this.#folds.size >= MAX_FOLDS) {
				const oldest = this.#folds.keys().next().value;
				if (oldest !== undefined) this.#folds.delete(oldest);
			}
			this.#folds.set(key, folded);
		}
		return folded;
	}

	/** The review of this PR (or of `view` of it), or null if nobody started one. */
	findReview(
		pr: Pick<ReviewPr, "owner" | "repo" | "number">,
		view: PrView = {},
	): Promise<string | null> {
		return this.#readLookup(lookupRef(prKey(pr, view)));
	}

	/**
	 * The review of this PR, created (meta and lookup refs) on first use.
	 * `view`: the separate review of the PR as of a cutoff, or pinned on a
	 * head; its `review-created` event records which in `details`.
	 */
	async findOrCreateReview(
		pr: ReviewPr,
		actor: string,
		view: PrView = {},
	): Promise<string> {
		checkSlug(actor);
		const key = prKey(pr, view);
		const lookup = lookupRef(key);
		const found = await this.#readLookup(lookup);
		if (found) return found;

		const id = ulid().toLowerCase();
		const { owner, repo, number, url, baseBranch, headBranch, headRepo } = pr;
		const event = newEvent("review-created", actor, {
			source: "github-pr",
			key,
			pr: { owner, repo, number, url, baseBranch, headBranch, headRepo },
			...(view.asOf || view.head
				? {
						details: {
							...(view.asOf ? { asOf: view.asOf } : {}),
							...(view.head ? { head: view.head } : {}),
						},
					}
				: {}),
		});
		const commit = await this.store.commit(
			null,
			`crb: created review of ${key}`,
			[event],
			actor,
		);
		const blob = await this.store.writeBlob(`${id}\n`);
		try {
			await this.store.transaction([
				{ ref: `${reviewRef(id)}/meta`, newOid: commit, oldOid: null },
				{ ref: lookup, newOid: blob, oldOid: null },
			]);
			return id;
		} catch (error) {
			if (!(error instanceof RefConflictError)) throw error;
			// Someone else created the review first: use theirs.
			const winner = await this.#readLookup(lookup);
			if (winner) return winner;
			throw error;
		}
	}

	/**
	 * Compacts the review's event refs (its PR is merged or closed): see
	 * compact.ts and docs/review-data-storage.md, "Compaction".
	 */
	compact(reviewId: string, actor: string): Promise<CompactResult> {
		return compactReview(this.store, reviewId, actor);
	}

	/**
	 * Rewrites the reviewer's progress ref from old-format marks to line
	 * marks, when it holds any and the result folds the same (CAR-383,
	 * compact.ts convertProgress). Its snapshots are its own, built from
	 * the pins, never this service's shared ones: a page's read never waits
	 * on a build started at background priority (an earlier patch set may
	 * be built twice). True when the ref was rewritten (converted, or a
	 * mismatch recorded).
	 */
	async convertOldMarks(reviewId: string, slug: string): Promise<boolean> {
		checkReviewId(reviewId);
		checkSlug(slug);
		const done = await convertProgress(this.store, reviewId, slug);
		return done !== null;
	}

	/**
	 * The reviewer's progress; `known`: snapshots already at hand. `need`:
	 * the patch sets (snapshot ids) whose marks the caller reads, "all", or
	 * by default the latest and those of `known`: old-format marks are read
	 * only for those (clusterStates refuses the others).
	 */
	async getProgress(
		reviewId: string,
		slug: string,
		known: Snapshot[] = [],
		need?: string[] | "all",
	): Promise<ProgressState> {
		checkReviewId(reviewId);
		checkSlug(slug);
		const { tip, events } = await this.store.readEventsAt(
			progressRef(reviewId, slug),
		);
		const wanted =
			need === "all"
				? undefined
				: (need ?? [
						...known.map((s) => s.revision),
						...(latestRevision(events) ?? []),
					]);
		return this.#fold(reviewId, slug, tip, events, known, wanted);
	}

	/**
	 * The OIDs patch set `n`'s pin refs hold (null for a missing ref: a
	 * patch set started before the -base ref existed has none).
	 */
	async patchsetPins(
		reviewId: string,
		slug: string,
		n: number,
	): Promise<{ head: string | null; base: string | null }> {
		checkReviewId(reviewId);
		checkSlug(slug);
		checkPatchsetNumber(n);
		const refs = patchsetRefs(reviewerRef(reviewId, slug), n);
		const [head, base] = await Promise.all([
			this.store.tip(refs.head),
			this.store.tip(refs.base),
		]);
		return { head, base };
	}

	/**
	 * Makes `snapshot` the reviewer's latest patch set, unless it already is
	 * one of theirs (then nothing is written, whatever `start` says): one
	 * commit holding `patchset-started` (n+1, since, shape) and the carried
	 * events, and one transaction moving the progress ref and creating the
	 * two pin refs (so a second start of the same number fails and reads
	 * again). A lost race on the progress ref is retried. `start.since` must
	 * be the latest patch set's number (null with none): a start computed
	 * against an older one is refused as stale, whenever it arrives.
	 */
	async ensurePatchset(
		reviewId: string,
		slug: string,
		snapshot: Snapshot,
		start: PatchsetStart,
		opts: WriteOpts = {},
	): Promise<ProgressState> {
		checkReviewId(reviewId);
		checkSlug(slug);
		const ref = progressRef(reviewId, slug);
		for (let attempt = 1; ; attempt++) {
			// The tip first, then the events: a fold newer than the parent only
			// makes the compare-and-swap fail and retry, never the reverse.
			const tip = await this.store.tip(ref);
			const existing = await this.store.readEvents(ref);
			const progress = foldProgress(existing, undefined, []);
			if (progress.patchsets.some((p) => p.revision === snapshot.revision)) {
				return this.getProgress(reviewId, slug, [snapshot]);
			}
			// `since` and the carries were computed against the latest patch
			// set as the caller saw it. If that is not the latest now (another
			// tab or process started one, or the caller believes in a PS1 that
			// isn't there), landing them would skip that patch set's human
			// states (principle 2): the caller computes the start again.
			const latest = progress.patchset?.number ?? null;
			if (start.since !== latest) {
				throw new StaleSnapshotError(
					latest === null
						? "No patch set yet; reload the review"
						: `Patch set ${latest} is the latest; reload the review`,
				);
			}
			try {
				const sources = await this.#sourcesOf(reviewId, slug, progress, start);
				await this.#startPatchset(
					reviewId,
					slug,
					snapshot,
					start,
					sources,
					tip,
					latest ?? 0,
					stamper(existing),
					opts.details,
				);
				return this.getProgress(reviewId, slug, [snapshot]);
			} catch (error) {
				if (!(error instanceof RefConflictError) || attempt >= START_TRIES) {
					throw error;
				}
			}
		}
	}

	/**
	 * Records the reviewer's cluster state changes against `snapshot`. The
	 * first change ever starts patch set 1 on the snapshot; a change against
	 * a snapshot that is no patch set yet starts the next one when `start`
	 * says how (ensurePatchset), else is stale. An earlier patch set is
	 * read-only. Every change is validated before anything is written.
	 */
	async recordStates(
		reviewId: string,
		slug: string,
		snapshot: Snapshot,
		changes: StateChange[],
		start?: PatchsetStart,
		opts: WriteOpts = {},
	): Promise<ProgressState> {
		checkReviewId(reviewId);
		checkSlug(slug);
		const pathOf = new Map<string, string>();
		const clusterOf = new Map<string, Cluster>();
		for (const file of snapshot.files) {
			for (const c of file.clusters) {
				pathOf.set(c.key, file.path);
				clusterOf.set(c.key, c);
			}
		}
		// A mark on since-only pieces goes by its own key (sinceMarkKey).
		const marks = changes.filter((c) => c.sinceMark !== undefined);
		const clusterChanges = changes.filter((c) => c.sinceMark === undefined);
		// Every refused change is named, not just the first.
		const unknown = clusterChanges.filter((c) => !pathOf.has(c.key));
		const [firstUnknown] = unknown;
		if (firstUnknown) {
			throw new UnknownClusterError(
				refusedMessage(
					`No cluster ${firstUnknown.key} in this snapshot`,
					unknown.length,
				),
				unknown.map((c) => c.key),
			);
		}
		const invalid = changes.filter((c) => !STATES.has(c.state));
		const [firstInvalid] = invalid;
		if (firstInvalid) {
			throw new InvalidChangeError(
				refusedMessage(
					`Unknown cluster state: ${firstInvalid.state}`,
					invalid.length,
				),
				invalid.map((c) => c.key),
			);
		}
		// Part of a cluster: only with unreviewed, and only lines it has
		// (principle 2: a mark never reaches past what the reviewer marked).
		const badLines = clusterChanges.filter((c) => {
			if (c.reviewedLines === undefined && c.crossedLines === undefined) {
				return false;
			}
			const cluster = clusterOf.get(c.key) as Cluster;
			return (
				c.state !== "unreviewed" ||
				c.reason !== undefined ||
				fitRanges(cluster, c.reviewedLines ?? []) === null ||
				fitRanges(cluster, c.crossedLines ?? []) === null
			);
		});
		const badMarks = marks.filter((c) => !sinceMarkOk(c));
		const refused = [...badLines, ...badMarks];
		const [firstBad] = refused;
		if (firstBad) {
			throw new InvalidChangeError(
				refusedMessage(
					`Lines past cluster ${firstBad.key}, or not a valid mark of part of it`,
					refused.length,
				),
				refused.map((c) => c.key),
			);
		}
		const payloads = clusterChanges.map((change) => {
			const { key, state, reason } = change;
			const path = pathOf.get(key) ?? "";
			// The reason is optional; a blank one isn't stored.
			const trimmed = state === "crossed-off" ? reason?.trim() : undefined;
			const cluster = clusterOf.get(key) as Cluster;
			const parted =
				change.reviewedLines !== undefined || change.crossedLines !== undefined;
			return {
				cluster,
				change,
				parted,
				payload: {
					patchset: snapshot.revision,
					cluster: key,
					path,
					...(trimmed && !parted ? { reason: trimmed } : {}),
				},
			};
		});
		const ref = progressRef(reviewId, slug);
		const read = await this.store.readEvents(ref);
		let progress = foldProgress(read, undefined, []);
		// The snapshots its old-format marks need, fetched before the
		// synchronous build below (a patch set started meanwhile has none).
		let lookup = await this.#snapshotsFor(
			reviewId,
			slug,
			read,
			[snapshot],
			[snapshot.revision],
		);
		const known = progress.patchsets.some(
			(p) => p.revision === snapshot.revision,
		);
		// A since mark names an earlier patch set of the reviewer's.
		const earlier = new Set(
			progress.patchsets
				.filter((p) => p.revision !== snapshot.revision)
				.map((p) => p.number),
		);
		const stale = marks.filter(
			(c) => !earlier.has((c.sinceMark as SinceMark).since),
		);
		const [firstStale] = stale;
		if (firstStale) {
			throw new InvalidChangeError(
				refusedMessage(
					`No earlier patch set ${firstStale.sinceMark?.since}`,
					stale.length,
				),
				stale.map((c) => c.key),
			);
		}
		if (known) checkWritable(progress, snapshot);
		else if (changes.length > 0) {
			// PS1 needs no start; a later one does (else the tab is stale).
			const how = start ?? (progress.patchset ? null : FIRST_START);
			if (!how) checkWritable(progress, snapshot);
			else {
				await this.ensurePatchset(reviewId, slug, snapshot, how, opts);
				const events = await this.store.readEvents(ref);
				progress = foldProgress(events, undefined, []);
				lookup = await this.#snapshotsFor(
					reviewId,
					slug,
					events,
					[snapshot],
					[snapshot.revision],
				);
				checkWritable(progress, snapshot);
			}
		}
		if (changes.length === 0)
			return this.getProgress(reviewId, slug, [snapshot]);
		// Built again on every try: if another writer moved the ref in between
		// (another tab or process started a patch set), the target must still
		// take writes and the stamps must follow the new tip's events. A mark
		// never lands silently on a patch set that became read-only (CAR-229).
		await this.store.appendBuilt(ref, slug, (current) => {
			const folded = foldProgress(
				current,
				lookup,
				[snapshot.revision],
				this.#verdicts,
			);
			checkWritable(folded, snapshot);
			const stamp = stamper(current);
			// Every change of the call in one commit: a reader (a reload, another
			// tab) sees all of them or none, never a reset half done (CAR-215).
			const { resets, files } = lineWrite(
				snapshot,
				folded.marks.get(snapshot.revision) ?? new Map(),
				foldLegacy(current).statesByRevision.get(snapshot.revision),
				payloads,
			);
			const events: CrbEvent[] = resets.map((key) =>
				newEvent(
					"cluster-state",
					slug,
					{
						patchset: snapshot.revision,
						cluster: key,
						path: pathOf.get(key) ?? hunkPathOf(snapshot, key),
						state: "unreviewed",
					},
					"human",
					stamp(),
					opts.details,
				),
			);
			for (const chunk of packLineMarks(files)) {
				events.push(
					newEvent(
						"line-marks",
						slug,
						{ patchset: snapshot.revision, files: chunk },
						"human",
						stamp(),
						opts.details,
					),
				);
			}
			const parts: SummaryPart[] = payloads.map(
				({ cluster, change, parted }) =>
					parted
						? {
								verb: "marked lines of",
								clusters: true,
								alone: `marked ${size(change.reviewedLines ?? []) + size(change.crossedLines ?? [])} of ${cluster.lines} lines of 1 cluster`,
							}
						: { verb: VERBS[change.state], clusters: true },
			);
			const paths = payloads.map((p) => p.payload.path);
			for (const change of marks) {
				const mark = change.sinceMark as SinceMark;
				events.push(
					newEvent(
						"since-lines-state",
						slug,
						{
							patchset: snapshot.revision,
							since: mark.since,
							path: mark.path,
							reviewed: sides(mark.reviewed),
							crossed: sides(mark.crossed),
						},
						"human",
						stamp(),
						opts.details,
					),
				);
				parts.push({
					verb: `marked pieces since PS${mark.since}`,
					clusters: false,
				});
				paths.push(mark.path);
			}
			return { summary: subjectOf(parts, paths), events };
		});
		return this.getProgress(reviewId, slug, [snapshot]);
	}

	/**
	 * Records the reviewer's marks on artifact lines (CAR-438,
	 * src/server/artifacts/marks.ts): `build` gives the `line-marks` files
	 * from the progress ref's events, again on every try. Written under
	 * ARTIFACT_MARKS (the since view's: ARTIFACT_SINCE_MARKS), never a
	 * patch set's snapshot id: no patch set starts and the Files fold never
	 * reads them. Nothing to write: no commit.
	 */
	async recordArtifactMarks(
		reviewId: string,
		slug: string,
		build: (existing: CrbEvent[]) => LineMarksEvent["files"],
		marksId: string = ARTIFACT_MARKS,
	): Promise<void> {
		checkReviewId(reviewId);
		checkSlug(slug);
		if (marksId !== ARTIFACT_MARKS && marksId !== ARTIFACT_SINCE_MARKS) {
			throw new Error(`Not an artifact marks id: ${marksId}`);
		}
		const nothing = new Error("nothing to write");
		try {
			await this.store.appendBuilt(
				progressRef(reviewId, slug),
				slug,
				(current) => {
					const files = build(current);
					if (files.length === 0) throw nothing;
					const stamp = stamper(current);
					const events = packLineMarks(files).map((chunk) =>
						newEvent(
							"line-marks",
							slug,
							{ patchset: marksId, files: chunk },
							"human",
							stamp(),
						),
					);
					const n = new Set(files.map((f) => f.path)).size;
					return {
						summary: `crb: marked lines of ${n} artifact${n === 1 ? "" : "s"}`,
						events,
					};
				},
			);
		} catch (error) {
			if (error !== nothing) throw error;
		}
	}

	/**
	 * Records an edit of file `path`'s cluster layout in `snapshot`'s patch
	 * set (CAR-240): one `cluster-layout` event holding the file's whole new
	 * layout, by the author. It never touches a mark (principle 2). A
	 * snapshot that is no patch set yet is started first, as recordStates
	 * does; an earlier patch set is read-only. The edit is computed again on
	 * the newest fold on every try, so racing writes compose; one that
	 * changes nothing writes nothing. Refused (LayoutRefusedError) before
	 * anything is written when the path, the rows or the ids don't fit.
	 */
	async recordLayout(
		reviewId: string,
		slug: string,
		snapshot: Snapshot,
		path: string,
		edit: LayoutEdit,
		author: LayoutAuthor,
		start?: PatchsetStart,
	): Promise<ProgressState> {
		checkReviewId(reviewId);
		checkSlug(slug);
		// `path` is only a key into the snapshot: never a git argument.
		const file = snapshot.files.find((f) => f.path === path);
		if (!file?.clusters.some((c) => c.kind === "lines")) {
			throw new LayoutRefusedError(
				file ? "No changed lines to lay out" : "No such file in this snapshot",
			);
		}
		const { clusters } = file;
		// The rows and the clusters from the same snapshot (orderedRows memo).
		const o = orderedRows(clusters);
		const by = author.by === "human" ? "h" : author.agent.name;
		const edited = (stored: StoredLayout | undefined) => {
			const result = editLayout(o, clusters, stored, edit, by);
			if (!result.ok) throw new LayoutRefusedError(result.reason, result.ids);
			return result;
		};
		const ref = progressRef(reviewId, slug);
		let progress = foldProgress(
			await this.store.readEvents(ref),
			undefined,
			[],
		);
		const known = progress.patchsets.some(
			(p) => p.revision === snapshot.revision,
		);
		// Checked before a start is written, so a refused edit (any kind)
		// starts nothing: against the stored layout, or on a snapshot that is
		// no patch set yet, the one its start would carry in.
		edited(
			known
				? progress.layouts.get(snapshot.revision)?.get(path)
				: layoutOnStart(start, path),
		);
		if (known) checkWritable(progress, snapshot);
		else {
			// PS1 needs no start; a later one does (else the tab is stale).
			const how = start ?? (progress.patchset ? null : FIRST_START);
			if (!how) checkWritable(progress, snapshot);
			else {
				await this.ensurePatchset(reviewId, slug, snapshot, how);
				progress = foldProgress(
					await this.store.readEvents(ref),
					undefined,
					[],
				);
				checkWritable(progress, snapshot);
			}
		}
		try {
			await this.store.appendBuilt(ref, slug, (current) => {
				const folded = foldProgress(current, undefined, []);
				checkWritable(folded, snapshot);
				const result = edited(folded.layouts.get(snapshot.revision)?.get(path));
				if (!result.changed) throw new UnchangedLayout();
				const event = newEvent(
					"cluster-layout",
					slug,
					{
						patchset: snapshot.revision,
						path,
						cuts: result.layout?.cuts ?? null,
						joins: result.layout?.joins ?? null,
						...(author.by === "ai" ? { agent: author.agent } : {}),
					},
					author.by,
					stamper(current)(),
				);
				return {
					summary: subjectOf(
						[{ verb: LAYOUT_VERBS[edit.op], clusters: false }],
						[path],
					),
					events: [event],
				};
			});
		} catch (error) {
			if (!(error instanceof UnchangedLayout)) throw error;
		}
		return this.getProgress(reviewId, slug, [snapshot]);
	}

	/** The snapshots of the patch sets `start`'s carries come from, by number. */
	async #sourcesOf(
		reviewId: string,
		slug: string,
		progress: ProgressState,
		start: PatchsetStart,
	): Promise<Map<number, Snapshot>> {
		const wanted = new Set([
			...start.carried.map((c) => c.from),
			...(start.linesCarried ? [start.linesCarried.from] : []),
		]);
		const out = new Map<number, Snapshot>();
		await Promise.all(
			progress.patchsets
				.filter((p) => wanted.has(p.number))
				.map(async (record) => {
					const built = await this.#source(record, reviewId, slug);
					// A pin that doesn't match gives another snapshot: no carry.
					if (built.revision === record.revision) out.set(record.number, built);
				}),
		);
		return out;
	}

	/**
	 * Writes patch set n+1 on the snapshot: the start and the carries in one
	 * commit on the progress ref's tip, and the ref moves with the two pin
	 * refs created in one transaction. A RefConflictError when the progress
	 * ref moved or a pin ref of that number already exists (another tab).
	 */
	async #startPatchset(
		reviewId: string,
		slug: string,
		snapshot: Snapshot,
		start: PatchsetStart,
		/** The snapshots of the patch sets the carries come from, by number. */
		sources: ReadonlyMap<number, Snapshot>,
		/** The progress ref's tip the start builds on (null: no ref yet). */
		tip: string | null,
		/** The latest patch set's number (0: none). */
		latest: number,
		stamp: () => number,
		details?: Record<string, unknown>,
	): Promise<void> {
		const ref = progressRef(reviewId, slug);
		const number = latest + 1;
		const { since, shape, baseBranch, interdiff } = start;
		const started = newEvent(
			"patchset-started",
			slug,
			{
				patchset: number,
				revision: snapshot.revision,
				mergeBase: snapshot.base,
				head: snapshot.head,
				...(since !== null ? { since } : {}),
				...(shape !== null ? { shape } : {}),
				...(baseBranch !== null ? { baseBranch } : {}),
				...(interdiff !== null ? { interdiff } : {}),
			},
			"human",
			stamp(),
			details,
		);
		// The engine's carries, by cluster key, as lines (CAR-373): one
		// marks-carried event per patch set they come from.
		const byFrom = new Map<number, MarksCarriedEntry[]>();
		const add = (from: number, entries: MarksCarriedEntry[]) => {
			if (entries.length === 0) return;
			byFrom.set(from, [...(byFrom.get(from) ?? []), ...entries]);
		};
		for (const { from, rule, states } of start.carried) {
			const source = sources.get(from);
			if (source) add(from, carriesOf(snapshot, source, rule, states));
		}
		if (start.linesCarried) {
			const { from, states } = start.linesCarried;
			const source = sources.get(from);
			if (source) add(from, lineCarriesOf(snapshot, source, states));
		}
		const carried = [...byFrom].flatMap(([from, files]) => {
			return packCarries(files).map((chunk) =>
				newEvent(
					"marks-carried",
					slug,
					{ from, to: number, files: chunk },
					"auto",
					stamp(),
					details,
				),
			);
		});
		// The carried cluster layouts (CAR-240): boundaries only, after the
		// marks, in the same commit.
		const layoutFrom = start.layoutCarried?.from;
		const layouts =
			layoutFrom === undefined
				? []
				: packLayoutCarries(start.layoutCarried?.files ?? []).map((files) =>
						newEvent(
							"layout-carried",
							slug,
							{ from: layoutFrom, to: number, files },
							"auto",
							stamp(),
						),
					);
		const total = start.carried.reduce((n, e) => n + e.states.length, 0);
		const lineTotal = (start.linesCarried?.states ?? []).reduce(
			(n, e) => n + size(e.lines),
			0,
		);
		const what = [
			...(total > 0 ? [`${total} cluster${total === 1 ? "" : "s"}`] : []),
			...(lineTotal > 0
				? [`${lineTotal} line${lineTotal === 1 ? "" : "s"}`]
				: []),
		];
		const summary =
			what.length > 0
				? `crb: started PS${number}, carried ${what.join(" and ")} from PS${since ?? "?"}`
				: `crb: started PS${number}`;
		const commit = await this.store.commit(
			tip,
			summary,
			[started, ...carried, ...layouts],
			slug,
		);
		const refs = patchsetRefs(reviewerRef(reviewId, slug), number);
		await this.store.transaction([
			{ ref, newOid: commit, oldOid: tip },
			{ ref: refs.head, newOid: snapshot.head, oldOid: null },
			{ ref: refs.base, newOid: snapshot.base, oldOid: null },
		]);
	}

	/** Review `id` as its meta records it, or null when this clone has none. */
	async storedReview(id: string): Promise<StoredReview | null> {
		checkReviewId(id);
		return storedReview(
			id,
			await this.store.readEvents(`${reviewRef(id)}/meta`).catch(() => []),
		);
	}

	/** Whether review `id` exists in this clone (its meta ref). */
	async hasReview(id: string): Promise<boolean> {
		checkReviewId(id);
		return (await this.store.tip(`${reviewRef(id)}/meta`)) !== null;
	}

	/**
	 * Reset to preset's new review of `pr` (CAR-334): its meta, with
	 * `details.resetFrom` and the preset's tag, and, for every reviewer of
	 * `fromId`, their agent threads and glossary as new refs pointing at the
	 * same commits (nothing rewritten), in one transaction. The PR's lookup
	 * is left as it is (moveLookup).
	 */
	async startResetReview(
		pr: ReviewPr,
		actor: string,
		fromId: string,
		details: { preset: string },
	): Promise<string> {
		checkSlug(actor);
		checkReviewId(fromId);
		const id = ulid().toLowerCase();
		const key = prKey(pr);
		const { owner, repo, number, url, baseBranch, headBranch, headRepo } = pr;
		const event = newEvent("review-created", actor, {
			source: "github-pr",
			key,
			pr: { owner, repo, number, url, baseBranch, headBranch, headRepo },
			details: { resetFrom: fromId, preset: details.preset },
		});
		const commit = await this.store.commit(
			null,
			`crb: created review of ${key}, reset to its preset`,
			[event],
			actor,
		);
		const from = `${reviewRef(fromId)}/reviewers/`;
		const kept = await this.store.tips([
			`${from}*/agent/threads`,
			`${from}*/glossary`,
		]);
		await this.store.transaction([
			{ ref: `${reviewRef(id)}/meta`, newOid: commit, oldOid: null },
			...[...kept].map(([ref, oid]) => ({
				ref: `${reviewRef(id)}/reviewers/${ref.slice(from.length)}`,
				newOid: oid,
				oldOid: null,
			})),
		]);
		return id;
	}

	/**
	 * Moves the PR's lookup from review `fromId` to `toId` with
	 * compare-and-swap: "moved", or the review it names now when that isn't
	 * `fromId` (another tab's reset won).
	 */
	async moveLookup(
		pr: ReviewPr,
		fromId: string,
		toId: string,
	): Promise<"moved" | { winner: string | null }> {
		checkReviewId(fromId);
		checkReviewId(toId);
		const lookup = lookupRef(prKey(pr));
		const old = await this.store.tip(lookup);
		const current = await this.#readLookup(lookup);
		if (old === null || current !== fromId) return { winner: current };
		const blob = await this.store.writeBlob(`${toId}\n`);
		try {
			await this.store.transaction([
				{ ref: lookup, newOid: blob, oldOid: old },
			]);
			return "moved";
		} catch (error) {
			if (!(error instanceof RefConflictError)) throw error;
			return { winner: await this.#readLookup(lookup) };
		}
	}

	/** Deletes every ref of review `id` (a reset that lost its race only). */
	async dropReview(id: string): Promise<void> {
		checkReviewId(id);
		const tips = await this.store.tips([reviewRef(id)]);
		if (tips.size === 0) return;
		// Through the store: its stamp tells Home's listing the refs moved.
		const zero = "0".repeat([...tips.values()][0]?.length ?? 40);
		await this.store.transaction(
			[...tips].map(([ref, oid]) => ({ ref, newOid: zero, oldOid: oid })),
		);
	}

	async #readLookup(ref: string): Promise<string | null> {
		const oid = await this.store.tip(ref);
		if (!oid) return null;
		const id = (await readBlob(this.store.repo, oid)).toString("utf8").trim();
		if (!REVIEW_ID.test(id)) {
			throw new Error(`Lookup ref ${ref} doesn't hold a review id`);
		}
		return id;
	}
}

/** The path of the file whose clusters were cut from hunk or piece `key`. */
function hunkPathOf(snapshot: Snapshot, key: string): string {
	for (const file of snapshot.files) {
		if (
			file.clusters.some((c) => c.split?.key === key || c.split?.piece === key)
		) {
			return file.path;
		}
	}
	return "";
}

/**
 * The fold orders by (ts, id): a stamper gives every new event a time after
 * everything already stored, so a backward clock step can't put a reset
 * before the state it undoes.
 */
/** Normalized `{ old, new }` ranges (checked by sinceMarkOk). */
const sides = (s: { old: LineRanges; new: LineRanges }) => ({
	old: parseRanges(s.old) ?? [],
	new: parseRanges(s.new) ?? [],
});

/** Longest path a since mark may name. */
const MAX_PATH = 4096;

/**
 * A since mark as the store can take it: its key its own, a positive
 * patch set number, a path of printable characters, and ranges.
 */
function sinceMarkOk(change: StateChange): boolean {
	const mark = change.sinceMark;
	if (!mark || change.reviewedLines || change.crossedLines) return false;
	const { since, path } = mark;
	return (
		Number.isSafeInteger(since) &&
		since > 0 &&
		typeof path === "string" &&
		path.length > 0 &&
		path.length <= MAX_PATH &&
		// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them.
		!/[\u0000-\u001f\u007f]/.test(path) &&
		change.key === sinceMarkKey(since, path) &&
		[
			mark.reviewed?.old,
			mark.reviewed?.new,
			mark.crossed?.old,
			mark.crossed?.new,
		].every((r) => parseRanges(r) !== null)
	);
}

function stamper(existing: CrbEvent[]): () => number {
	// A loop, not Math.max(...): spreading ~100k events overflows the stack.
	let lastTs = -1;
	for (const e of existing) if (e.ts > lastTs) lastTs = e.ts;
	return () => {
		lastTs = Math.max(Date.now(), lastTs + 1);
		return lastTs;
	};
}

/**
 * Whether the snapshot takes writes: it must be the reviewer's latest
 * patch set. An earlier one is read-only; a snapshot that is none of
 * theirs is stale (another tab moved on, or no start was given).
 */
function checkWritable(progress: ProgressState, snapshot: Snapshot): void {
	const { patchset } = progress;
	if (!patchset || patchset.revision === snapshot.revision) return;
	const old = progress.patchsets.find((p) => p.revision === snapshot.revision);
	if (old) {
		throw new ReadOnlyPatchsetError(
			`Patch set ${old.number} is read-only; patch set ${patchset.number} is the latest`,
		);
	}
	throw new StaleSnapshotError(
		`Patch set ${patchset.number} is on another snapshot; reload the review`,
	);
}

function checkPatchsetNumber(n: number): void {
	if (!Number.isSafeInteger(n) || n < 1) {
		throw new Error(`Invalid patch set number: ${n}`);
	}
}

function checkSlug(slug: string): void {
	if (!isSlug(slug)) throw new Error(`Invalid reviewer slug: ${slug}`);
}

export function checkReviewId(id: string): void {
	if (!REVIEW_ID.test(id)) throw new Error(`Invalid review id: ${id}`);
}

/** A review as its meta ref records it: which PR, and which view of it. */
export interface StoredReview {
	id: string;
	/** The source key (prKey). */
	key: string;
	pr: ReviewPr;
	/** As of this cutoff (dev mode). */
	asOf?: string;
	/** Pinned on this head (crb --head). */
	head?: string;
	/** The review a Reset to preset replaced (CAR-334). */
	resetFrom?: string;
}

const META = /^refs\/crb\/reviews\/([0-9a-hjkmnp-tv-z]{26})\/meta$/;

/**
 * The meta ref's review-created event: the earliest by (ts, id) when a merge
 * of two copies holds more than one, so every reader picks the same one
 * whatever order it read the commits in.
 */
export function reviewCreated(
	events: readonly CrbEvent[],
): ReviewCreatedEvent | undefined {
	let first: ReviewCreatedEvent | undefined;
	for (const e of events) {
		if (e.type !== "review-created") continue;
		if (!first || e.ts < first.ts || (e.ts === first.ts && e.id < first.id)) {
			first = e;
		}
	}
	return first;
}

function storedReview(id: string, events: CrbEvent[]): StoredReview | null {
	const created = reviewCreated(events);
	if (!created) return null;
	const { asOf, head, resetFrom } = created.details ?? {};
	return {
		id,
		key: created.key,
		pr: created.pr,
		...(typeof asOf === "string" ? { asOf } : {}),
		...(typeof head === "string" ? { head } : {}),
		...(typeof resetFrom === "string" && REVIEW_ID.test(resetFrom)
			? { resetFrom }
			: {}),
	};
}

/**
 * The repo's reviews whose meta refs match `pattern`, read in one git call
 * from the tips' messages (the meta ref's tip is its review-created commit);
 * a tip that isn't falls back to reading the whole ref.
 */
async function readMetas(
	repoDir: string,
	pattern: string,
): Promise<StoredReview[]> {
	const out = await runGit(repoDir, [
		"-c",
		"i18n.logOutputEncoding=UTF-8",
		"for-each-ref",
		"--format=%(refname)%00%(contents)%00",
		pattern,
	]);
	const parts = out.split("\0");
	const found: (StoredReview | null | Promise<StoredReview | null>)[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const ref = (parts[i] ?? "").trim();
		const id = META.exec(ref)?.[1];
		if (!id) continue;
		const tip = storedReview(id, parseEventLines(parts[i + 1] ?? ""));
		found.push(
			tip ??
				new RefStore(repoDir).readEvents(ref).then((e) => storedReview(id, e)),
		);
	}
	return (await Promise.all(found)).filter(
		(r): r is StoredReview => r !== null,
	);
}

/** Every review in a clone, from its meta refs (Home's started scan). */
export function listReviews(repoDir: string): Promise<StoredReview[]> {
	return readMetas(repoDir, "refs/crb/reviews/*/meta");
}

/** `<cacheRoot>/review-clones/<id>`: which clone holds the review (a hint); null for no review id. */
function hintFile(cacheRoot: string, id: string): string | null {
	const dir = resolve(cacheRoot, "review-clones");
	const file = resolve(dir, id);
	return REVIEW_ID.test(id) && file.startsWith(dir + sep) ? file : null;
}

/** `<cacheRoot>/repos/<owner>/<repo>.git` (clone.ts's rules), or null for names that aren't a clone's. */
function cloneDir(
	cacheRoot: string,
	owner: string,
	repo: string,
): string | null {
	try {
		return clonePathIn(resolve(cacheRoot, "repos"), owner, repo);
	} catch {
		return null;
	}
}

/** Hints untouched this long are dropped (a review's next lookup scans once). */
const HINT_MAX_AGE_MS = STAMP_MAX_AGE_MS;
let hintsPruned = false;

/**
 * Notes that clone `<owner>/<repo>` holds review `id`, so findReviewById
 * finds it with no scan of every clone (CAR-326). A file crb owns, outside
 * git; only a hint: the review is still read from the clone's refs, through
 * git. Never fails.
 */
export async function rememberReviewClone(
	cacheRoot: string,
	id: string,
	owner: string,
	repo: string,
): Promise<void> {
	const name = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
	const file = hintFile(cacheRoot, id);
	if (!file || !cloneDir(cacheRoot, owner, repo)) return;
	if (!hintsPruned) {
		hintsPruned = true;
		void pruneOlderThan(join(cacheRoot, "review-clones"), HINT_MAX_AGE_MS);
	}
	try {
		const known = await readFile(file, "utf8").catch(() => null);
		if (known === name) return;
		await mkdir(join(cacheRoot, "review-clones"), { recursive: true });
		const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
		await writeFile(tmp, name);
		await rename(tmp, file);
	} catch {
		// Only a hint: the next lookup scans.
	}
}

/**
 * The review `id` in the clone its hint names, its meta ref read through
 * the clone's shared `git cat-file` (no process of its own); null when the
 * hint is missing, odd or wrong.
 */
async function findByHint(
	cacheRoot: string,
	id: string,
): Promise<{ repoDir: string; review: StoredReview } | null> {
	const file = hintFile(cacheRoot, id);
	if (!file) return null;
	const name = (await readFile(file, "utf8").catch(() => "")).trim();
	const [owner = "", repo = "", ...rest] = name.split("/");
	const repoDir = rest.length === 0 ? cloneDir(cacheRoot, owner, repo) : null;
	if (!repoDir) return null;
	try {
		const tip = await readRef(repoDir, `refs/crb/reviews/${id}/meta`);
		if (tip?.type !== "commit") return null;
		const text = tip.content.toString("utf8");
		const body = text.indexOf("\n\n");
		const review =
			storedReview(id, parseEventLines(body < 0 ? "" : text.slice(body + 2))) ??
			storedReview(
				id,
				await new RefStore(repoDir).readEvents(`refs/crb/reviews/${id}/meta`),
			);
		return review ? { repoDir, review } : null;
	} catch {
		return null;
	}
}

/**
 * The review `id` and the clone that holds it: the clone its hint names
 * (rememberReviewClone), else searched among the cache's clones
 * (`<cacheRoot>/repos/<owner>/<repo>.git`, a git each): how a server that
 * never opened it (a restart, a bookmark) finds it. Null when none has it.
 */
export async function findReviewById(
	cacheRoot: string,
	id: string,
): Promise<{ repoDir: string; review: StoredReview } | null> {
	if (!REVIEW_ID.test(id)) return null;
	const hinted = await findByHint(cacheRoot, id);
	if (hinted) return hinted;
	const repos = join(cacheRoot, "repos");
	const dirs = async (dir: string) =>
		(await readdir(dir, { withFileTypes: true }).catch(() => []))
			.filter((d) => d.isDirectory())
			.map((d) => join(dir, d.name));
	const clones = (await Promise.all((await dirs(repos)).map(dirs)))
		.flat()
		.filter((d) => d.endsWith(".git"));
	const hits = await Promise.all(
		clones.map(async (repoDir) => {
			const [review] = await readMetas(
				repoDir,
				`refs/crb/reviews/${id}/meta`,
			).catch(() => []);
			return review ? { repoDir, review } : null;
		}),
	);
	const hit = hits.find((h) => h !== null) ?? null;
	if (hit) {
		await rememberReviewClone(
			cacheRoot,
			id,
			basename(dirname(hit.repoDir)),
			basename(hit.repoDir).replace(/\.git$/, ""),
		);
	}
	return hit;
}
