import { clusterLines, type SideRanges } from "../../shared/clusterLines.js";
import type { StoredLayout } from "../../shared/layout.js";
import {
	contains,
	intersect,
	type LineRanges,
	size,
	subtract,
	union,
} from "../../shared/lineRanges.js";
import type {
	Cluster,
	ClusterState,
	SinceMark,
	Snapshot,
} from "../../shared/types.js";
import {
	type CrbEvent,
	isChaptersEvent,
	isTriageEvent,
	newEvent,
	type ShapeCode,
	type ThreadPlacedEvent,
} from "./events.js";
import {
	type CarryCheck,
	type CarryVerdicts,
	checkedMarks,
	checkerOf,
	type FileMarks,
	fileMarksOf,
	type LineMark,
	marksOfEntry,
	type PatchsetMarks,
	realOf,
	SIDES,
	statesOf,
} from "./lineMarks.js";
import { splitCarries } from "./splitCarry.js";

/** One of the reviewer's patch sets, as its `patchset-started` recorded it. */
export interface PatchsetRecord {
	number: number;
	/** The snapshot id. */
	revision: string;
	mergeBase: string;
	head: string;
	/** The event's `ts` (ms since epoch). */
	startedAt: number;
	/** The patch set this one follows; null for PS1 (and older events). */
	since: number | null;
	shape: ShapeCode | null;
	baseBranch: string | null;
	interdiff: "available" | "unavailable" | null;
}

/** A cluster's folded state in one patch set. */
export interface StateEntry {
	state: ClusterState;
	reason?: string;
	/**
	 * The engine carried it from that patch set under that rule, and no
	 * human state has replaced it since. Absent on a human state.
	 */
	carried?: { from: number; rule: "exact" | "rename" };
	/**
	 * Only on `unreviewed`: the lines the reviewer marked one piece at a
	 * time (`lines-state`), reviewed and crossed off, not yet checked
	 * against the cluster's size (the coverage join does: buildReviewView).
	 */
	lines?: LineRanges;
	crossed?: LineRanges;
	/**
	 * Only on `unreviewed`: of `lines` and `crossed`, those the engine
	 * carried from that patch set (`lines-carried`, CAR-195), no human
	 * mark having replaced them since.
	 */
	linesCarried?: { from: number; lines: LineRanges };
}

/** What the old-format fold (foldLegacy) gives: states by cluster key. */
export interface LegacyProgress {
	/** Every patch set, in start order. */
	patchsets: PatchsetRecord[];
	/** The latest patch set, or null before the reviewer's first action. */
	patchset: PatchsetRecord | null;
	/** The latest patch set's states (cluster key → entry); empty without one. */
	states: Map<string, StateEntry>;
	/** Each patch set's states, by its snapshot id. */
	statesByRevision: Map<string, Map<string, StateEntry>>;
	/** Each patch set's marks on since-only pieces (`since-lines-state`), by its snapshot id. */
	sinceMarks: Map<string, SinceMark[]>;
	/**
	 * Every `thread-placed` by the reviewer, in order: read as moves
	 * (CAR-139), never written again.
	 */
	placed: ThreadPlacedEvent[];
}

/**
 * Folds one reviewer's progress events into state: drop duplicate ids, sort
 * by (ts, id), take every `patchset-started` as a patch set (a repeated
 * number or snapshot id is ignored), then replay the rest in order: a human
 * `cluster-state` sets the cluster's entry in the patch set on its
 * snapshot id (none: ignored); a human `lines-state` marks its lines of
 * an unreviewed cluster reviewed or crossed off, and a later
 * `cluster-state` replaces them all, except that lines the engine carried
 * stay carried through a reset and the `lines-state` after it while those
 * mark them the same way (CAR-333: only lines the reviewer changes, or
 * the whole-cluster box, become theirs); a human `since-lines-state` replaces
 * the patch set's mark on since-only pieces of its (since, path); a
 * `carried` entry sets the target's entry
 * only when, at that moment, its source cluster in `from` holds a human
 * state equal to it (CLAUDE.md principle 2: anything else leaves the
 * target unreviewed); a `lines-carried` entry marks its lines of a target
 * cluster holding nothing but line carries, only when its source cluster
 * holds a human mark (not carried; beside a line carry, its own lines)
 * covering its `fromLines` in that state (CAR-195, CAR-333); a `split-carried` entry fills a piece of a split
 * hunk that holds nothing yet with the hunk's mark (whole, or the lines it
 * names), only when the hunk's key holds that mark at that moment, a
 * carried one staying carried (a whole carry as `carried`, lines the
 * engine line-carried as `linesCarried`: CAR-308); a `thread-placed` replaces the thread's
 * placement in its patch set. Later events win. The result doesn't depend on the order
 * of `events` or on repeats.
 */
export function foldLegacy(events: CrbEvent[]): LegacyProgress {
	const ordered = orderEvents(events);

	const patchsets: PatchsetRecord[] = [];
	const byNumber = new Map<number, PatchsetRecord>();
	const statesByRevision: LegacyProgress["statesByRevision"] = new Map();
	const placed: ThreadPlacedEvent[] = [];
	const sinceMarks: LegacyProgress["sinceMarks"] = new Map();

	// Patch sets first, whatever their events' timestamps: a state stamped
	// before its patch set's start (a clock oddity) still belongs to it.
	for (const e of ordered) {
		if (e.type !== "patchset-started") continue;
		if (byNumber.has(e.patchset) || statesByRevision.has(e.revision)) {
			continue;
		}
		const record: PatchsetRecord = {
			number: e.patchset,
			revision: e.revision,
			mergeBase: e.mergeBase,
			head: e.head,
			startedAt: e.ts,
			since: e.since ?? null,
			shape: e.shape ?? null,
			baseBranch: e.baseBranch ?? null,
			interdiff: e.interdiff ?? null,
		};
		patchsets.push(record);
		byNumber.set(record.number, record);
		statesByRevision.set(record.revision, new Map());
		sinceMarks.set(record.revision, []);
	}

	// A line carry a reset put aside (CAR-333), by patch set and cluster:
	// the carried lines as they were marked just before the reset, which
	// stay carried as far as the lines-state that follow mark them the
	// same way. Any other entry set on the cluster drops it.
	const held = new Map<string, Held>();
	const heldKey = (revision: string, cluster: string) =>
		`${revision}\u0000${cluster}`;

	for (const e of ordered) {
		switch (e.type) {
			case "cluster-state": {
				// Fail safe: only a human changes a cluster's state.
				if (e.by !== "human") break;
				const states = statesByRevision.get(e.patchset);
				if (!states) break;
				const at = heldKey(e.patchset, e.cluster);
				held.delete(at);
				// The writer resets a cluster to unreviewed before its lines
				// (marking part of it): the lines the engine carried, as they
				// are marked now, wait for them. A whole mark (the box) makes
				// everything the reviewer's own.
				const prior = states.get(e.cluster);
				if (e.state === "unreviewed" && prior?.linesCarried) {
					const carry = heldOf(prior, prior.linesCarried);
					if (carry) held.set(at, carry);
				}
				states.set(
					e.cluster,
					e.reason !== undefined
						? { state: e.state, reason: e.reason }
						: { state: e.state },
				);
				break;
			}
			case "lines-state": {
				// Fail safe: only a human marks lines.
				if (e.by !== "human") break;
				const states = statesByRevision.get(e.patchset);
				if (!states) break;
				const prior = states.get(e.cluster);
				// The writer resets the cluster first: lines only add to an
				// unreviewed one (a whole mark stands as it is).
				if (prior && prior.state !== "unreviewed") break;
				const reviewed = prior?.lines ?? [];
				const crossed = prior?.crossed ?? [];
				const next =
					e.state === "reviewed"
						? {
								lines: union(reviewed, e.lines),
								crossed: subtract(crossed, e.lines),
							}
						: {
								lines: subtract(reviewed, e.lines),
								crossed: union(crossed, e.lines),
							};
				// Carried lines stay carried while marked as they were (from
				// the reset before, else as the entry holds them); the lines
				// this marks otherwise become the reviewer's own (CAR-333).
				const carry =
					held.get(heldKey(e.patchset, e.cluster)) ??
					(prior?.linesCarried ? heldOf(prior, prior.linesCarried) : undefined);
				const kept = carry
					? union(
							intersect(carry.reviewed, next.lines),
							intersect(carry.crossed, next.crossed),
						)
					: [];
				states.set(e.cluster, {
					state: "unreviewed",
					...(next.lines.length > 0 ? { lines: next.lines } : {}),
					...(next.crossed.length > 0 ? { crossed: next.crossed } : {}),
					...(carry && kept.length > 0
						? { linesCarried: { from: carry.from, lines: kept } }
						: {}),
				});
				break;
			}
			case "since-lines-state": {
				if (e.by !== "human") break;
				const marks = sinceMarks.get(e.patchset);
				if (!marks) break;
				const at = marks.findIndex(
					(m) => m.since === e.since && m.path === e.path,
				);
				const mark: SinceMark = {
					since: e.since,
					path: e.path,
					reviewed: e.reviewed,
					crossed: e.crossed,
				};
				if (at >= 0) marks[at] = mark;
				else marks.push(mark);
				break;
			}
			case "carried": {
				// Parse enforces both; the fold holds them on its own too.
				if (e.by !== "auto" || e.from >= e.to) break;
				const from = byNumber.get(e.from);
				const to = byNumber.get(e.to);
				if (!from || !to) break;
				const source = statesByRevision.get(from.revision);
				const target = statesByRevision.get(to.revision);
				if (!source || !target) break;
				for (const entry of e.states) {
					// Parse fills fromKey in; the fallback keeps the guard whole
					// for an event that didn't pass through it.
					const origin = source.get(entry.fromKey ?? entry.key);
					// Only a human reviewed or crossed-off state carries, and only
					// as what it is: a forged or stale entry leaves the target alone.
					if (
						!origin ||
						origin.carried !== undefined ||
						origin.state === "unreviewed" ||
						origin.state !== entry.state
					) {
						continue;
					}
					held.delete(heldKey(to.revision, entry.key));
					target.set(entry.key, {
						state: origin.state,
						...(origin.reason !== undefined ? { reason: origin.reason } : {}),
						carried: { from: e.from, rule: e.rule },
					});
				}
				break;
			}
			case "lines-carried": {
				// Parse enforces both; the fold holds them on its own too.
				if (e.by !== "auto" || e.from >= e.to) break;
				const from = byNumber.get(e.from);
				const to = byNumber.get(e.to);
				if (!from || !to) break;
				// Lines are unchanged since the patch set the target follows,
				// and only that one (unlike a cluster's carry, never one before).
				if (to.since !== e.from) break;
				const source = statesByRevision.get(from.revision);
				const target = statesByRevision.get(to.revision);
				if (!source || !target) break;
				for (const entry of e.states) {
					if (size(entry.lines) !== size(entry.fromLines)) continue;
					const origin = source.get(entry.fromKey);
					// Only a human mark carries (principle 2): one the engine
					// carried (the cluster's, or those lines'), or a mark that
					// doesn't hold every line, leaves the target alone. The
					// reviewer's own lines beside line carries do (CAR-333).
					if (!origin || origin.carried !== undefined) continue;
					// The lines whose counterparts hold it: all of a whole human
					// mark's; of marks by line, only when every counterpart is
					// one the reviewer marked that way by hand. An entry mixing
					// those with lines the engine carried (an older crb wrote
					// one per cluster) carries nothing: which line stands for
					// which isn't stored, so none can be told apart (fails
					// closed, CAR-333).
					const own = subtract(
						(entry.state === "reviewed" ? origin.lines : origin.crossed) ?? [],
						origin.linesCarried?.lines ?? [],
					);
					const lines =
						origin.state === entry.state ||
						(origin.state === "unreviewed" && contains(own, entry.fromLines))
							? entry.lines
							: [];
					if (lines.length === 0) continue;
					// Only into a cluster that holds nothing but line carries.
					const prior = target.get(entry.key);
					if (prior && (prior.state !== "unreviewed" || !prior.linesCarried)) {
						continue;
					}
					if (
						prior &&
						!contains(
							prior.linesCarried?.lines ?? [],
							union(prior.lines ?? [], prior.crossed ?? []),
						)
					) {
						continue;
					}
					const reviewed = prior?.lines ?? [];
					const crossed = prior?.crossed ?? [];
					const next =
						entry.state === "reviewed"
							? {
									lines: union(reviewed, subtract(lines, crossed)),
									crossed,
								}
							: {
									lines: reviewed,
									crossed: union(crossed, subtract(lines, reviewed)),
								};
					held.delete(heldKey(to.revision, entry.key));
					target.set(entry.key, {
						state: "unreviewed",
						...(next.lines.length > 0 ? { lines: next.lines } : {}),
						...(next.crossed.length > 0 ? { crossed: next.crossed } : {}),
						linesCarried: {
							from: e.from,
							lines: union(next.lines, next.crossed),
						},
					});
				}
				break;
			}
			case "split-carried": {
				// Parse enforces it; the fold holds it on its own too.
				if (e.by !== "auto") break;
				const states = statesByRevision.get(e.patchset);
				if (!states) break;
				// A piece that held anything before this event keeps it: a split
				// carry only fills pieces nobody has marked.
				const filled = new Set<string>();
				for (const entry of e.states) {
					if (states.has(entry.key) && !filled.has(entry.key)) continue;
					const origin = states.get(entry.fromKey);
					if (!origin) continue;
					if (entry.from === undefined) {
						// The hunk's whole mark, as it is (human, or carried).
						if (origin.state !== entry.state) continue;
						states.set(entry.key, {
							state: origin.state,
							...(origin.reason !== undefined ? { reason: origin.reason } : {}),
							...(origin.carried ? { carried: origin.carried } : {}),
						});
						held.delete(heldKey(e.patchset, entry.key));
						filled.add(entry.key);
						continue;
					}
					// The hunk's line marks: only lines it has in that state.
					if (origin.state !== "unreviewed") continue;
					const marked =
						entry.state === "reviewed" ? origin.lines : origin.crossed;
					if (!marked || !contains(marked, entry.from)) continue;
					// Lines the engine line-carried into the hunk stay the engine's
					// on the piece (CAR-308): an entry touching any of them is
					// carried as a whole (fails toward "not the reviewer's own").
					const engine = origin.linesCarried;
					const carried =
						engine !== undefined &&
						size(subtract(entry.from, engine.lines)) < size(entry.from);
					if (entry.lines === undefined) {
						// A whole mark can't say which piece lines are the carry's
						// (written before CAR-308): the piece stays unmarked, and the
						// next read's split carry writes it again, by lines.
						if (carried) continue;
						states.set(entry.key, { state: entry.state });
						held.delete(heldKey(e.patchset, entry.key));
						filled.add(entry.key);
						continue;
					}
					const prior = states.get(entry.key);
					if (prior && prior.state !== "unreviewed") continue;
					const reviewed = prior?.lines ?? [];
					const crossed = prior?.crossed ?? [];
					const next =
						entry.state === "reviewed"
							? {
									lines: union(reviewed, entry.lines),
									crossed: subtract(crossed, entry.lines),
								}
							: {
									lines: subtract(reviewed, entry.lines),
									crossed: union(crossed, entry.lines),
								};
					const tagged = carried
						? {
								from: engine.from,
								lines: union(prior?.linesCarried?.lines ?? [], entry.lines),
							}
						: prior?.linesCarried;
					states.set(entry.key, {
						state: "unreviewed",
						...(next.lines.length > 0 ? { lines: next.lines } : {}),
						...(next.crossed.length > 0 ? { crossed: next.crossed } : {}),
						...(tagged ? { linesCarried: tagged } : {}),
					});
					held.delete(heldKey(e.patchset, entry.key));
					filled.add(entry.key);
				}
				break;
			}
			case "thread-placed": {
				if (e.by === "human") placed.push(e);
				break;
			}
			default:
				break;
		}
	}

	const patchset = patchsets.at(-1) ?? null;
	return {
		patchsets,
		patchset,
		states: (patchset && statesByRevision.get(patchset.revision)) ?? new Map(),
		statesByRevision,
		sinceMarks,
		placed,
	};
}

/** A line carry a reset put aside: its lines by the state they were carried in. */
interface Held {
	from: number;
	reviewed: LineRanges;
	crossed: LineRanges;
}

/** An entry's carried lines as it marks them, or undefined when none is. */
function heldOf(
	entry: StateEntry,
	carry: NonNullable<StateEntry["linesCarried"]>,
): Held | undefined {
	const reviewed = intersect(carry.lines, entry.lines ?? []);
	const crossed = intersect(carry.lines, entry.crossed ?? []);
	return reviewed.length > 0 || crossed.length > 0
		? { from: carry.from, reviewed, crossed }
		: undefined;
}

/**
 * Events in fold order: duplicate ids dropped, sorted by (ts, id). Sorting
 * on the full JSON as a last tie-break keeps the fold deterministic even
 * if two different events share an id (forged data). Chapters events are
 * no progress (CAR-536): they are dropped first, so one forged into this
 * ref with a real event's id can't take that event's place.
 */
function orderEvents(events: CrbEvent[]): CrbEvent[] {
	const keyed = events
		.filter((e) => !isChaptersEvent(e) && !isTriageEvent(e))
		.map((e) => ({ e, json: JSON.stringify(e) }));
	keyed.sort(
		(a, b) =>
			a.e.ts - b.e.ts || compare(a.e.id, b.e.id) || compare(a.json, b.json),
	);
	const seen = new Set<string>();
	return keyed
		.map(({ e }) => e)
		.filter((e) => !seen.has(e.id) && seen.add(e.id));
}

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Old-format mark events (before CAR-373): read, never written again (but the reset, see reviews.ts). */
const LEGACY_MARKS: ReadonlySet<string> = new Set([
	"cluster-state",
	"lines-state",
	"carried",
	"lines-carried",
	"split-carried",
]);

/** Whether `e` is an old-format mark event (cluster-keyed). */
export const isLegacyMark = (e: CrbEvent): boolean => LEGACY_MARKS.has(e.type);

/** A patch set's snapshot by its id, for reading old-format marks. */
export type SnapshotLookup =
	ReadonlyMap<string, Snapshot> | ((revision: string) => Snapshot | undefined);

/** One reviewer's progress: patch sets, and each one's marks by line. */
export interface ProgressState {
	/** Every patch set, in start order. */
	patchsets: PatchsetRecord[];
	/** The latest patch set, or null before the reviewer's first action. */
	patchset: PatchsetRecord | null;
	/** Each patch set's marks by line (lineMarks.ts), by its snapshot id. */
	marks: Map<string, PatchsetMarks>;
	/**
	 * Patch sets whose old-format marks this fold didn't read (not
	 * needed): their marks are incomplete, and clusterStates refuses them.
	 */
	unresolved: ReadonlySet<string>;
	/**
	 * Patch sets (snapshot ids) a chained carry read carried lines of with
	 * neither their snapshot nor a kept verdict (CAR-443): those lines
	 * didn't carry on (fail closed). Fold again with their snapshots for
	 * the whole answer (`withCarrySources`).
	 */
	unchecked: ReadonlySet<string>;
	/** Each patch set's marks on since-only pieces (`since-lines-state`), by its snapshot id. */
	sinceMarks: Map<string, SinceMark[]>;
	/**
	 * Every `thread-placed` by the reviewer, in order: read as moves
	 * (CAR-139), never written again.
	 */
	placed: ThreadPlacedEvent[];
	/**
	 * Each patch set's stored cluster layouts (CAR-240), by its snapshot
	 * id, then by path: the latest `cluster-layout` or `layout-carried`
	 * of each file. Raw: read against the diff by layout.ts. Never a mark.
	 */
	layouts: Map<string, Map<string, StoredLayout>>;
}

/**
 * The patch sets whose snapshot foldProgress needs to read `events`: those
 * holding old-format marks (by cluster key). None for a review written
 * since CAR-373 only. (A chained carry's source is checked on its snapshot
 * too, but only when no verdict is kept: ProgressState.unchecked.)
 */
export function legacyPatchsets(
	events: CrbEvent[],
	/** Only those a fold that needs these patch sets reads (foldProgress `need`). */
	need?: Iterable<string>,
): PatchsetRecord[] {
	if (!events.some(isLegacyMark)) return [];
	const { patchsets } = foldLegacy(events.filter((e) => !isLegacyMark(e)));
	const wanted = new Set<string>();
	const byNumber = new Map(patchsets.map((p) => [p.number, p.revision]));
	for (const e of events) {
		const target = legacyTarget(e, byNumber);
		if (target) wanted.add(target);
	}
	const closure =
		need === undefined
			? undefined
			: closureOf(orderEvents(events), new Set(need), byNumber);
	return patchsets.filter(
		(p) => wanted.has(p.revision) && (!closure || closure.has(p.revision)),
	);
}

/** The snapshot id an old-format mark event writes to. */
function legacyTarget(
	e: CrbEvent,
	byNumber: ReadonlyMap<number, string>,
): string | undefined {
	switch (e.type) {
		case "cluster-state":
		case "lines-state":
		case "split-carried":
			return e.patchset;
		case "carried":
		case "lines-carried":
			return byNumber.get(e.to);
		default:
			return undefined;
	}
}

/**
 * Folds one reviewer's progress events into marks by line (CAR-373,
 * docs/review-data-storage.md, "Line marks"). Patch sets, since marks and
 * placements as foldLegacy reads them. Then, per patch set P:
 *
 * 1. Its old-format marks (cluster-state, lines-state, carries by
 *    cluster) up to the first new-format event on P (its cut) fold as
 *    they always did (foldLegacy, plus the split carry onto pieces a
 *    snapshot now cuts, in memory), and become P's line marks through P's
 *    snapshot (`snapshots`; none, or one of another revision: they give
 *    nothing, fail closed). An old carry out of a patch set that holds
 *    new-format events is dropped (its old state may be stale: fail
 *    closed).
 * 2. Then, in (ts, id) order: a human `line-marks` sets its lines; a
 *    `marks-carried` sets each target line only when its source line
 *    holds, at that moment, a mark in that state (the reviewer's own or
 *    one carried into it: CAR-443, carries go on hop by hop; the engine
 *    names only lines whose carry passed its content check, and each hop
 *    has its own), a line carry (`lines`) only from the patch set P
 *    follows; an old `cluster-state` or `lines-state` on P
 *    after its cut (an older crb writing after the upgrade, or the reset
 *    in front of a write, reviews.ts) sets the lines of its cluster
 *    (by key, or the hunk its pieces were cut from); old carries after
 *    the cut are dropped.
 *
 * The result doesn't depend on the order of `events` or on repeats.
 */
export function foldProgress(
	events: CrbEvent[],
	snapshots?: SnapshotLookup,
	/**
	 * The patch sets (snapshot ids) whose marks the caller reads: only
	 * their old-format marks, and those of the patch sets they carry from,
	 * are read through snapshots (the rest are `unresolved`). All when
	 * absent.
	 */
	need?: Iterable<string>,
	/**
	 * Content-check verdicts kept across folds (CAR-443): a chained carry's
	 * source is checked through them when its snapshot isn't given, and
	 * every check judged on a given snapshot is kept in them.
	 */
	verdicts?: CarryVerdicts,
): ProgressState {
	const ordered = orderEvents(events);
	const unchecked = new Set<string>();
	const read = foldLegacy(ordered.filter((e) => !isLegacyMark(e)));
	const { patchsets } = read;
	const byNumber = new Map(patchsets.map((p) => [p.number, p]));
	const revisions = new Map(patchsets.map((p) => [p.number, p.revision]));
	const lookup = (record: PatchsetRecord): Snapshot | undefined => {
		const found =
			typeof snapshots === "function"
				? snapshots(record.revision)
				: snapshots?.get(record.revision);
		return found?.revision === record.revision ? found : undefined;
	};

	// Each patch set's cut: the first new-format event on it.
	const cut = new Map<string, number>();
	const fresh = new Set<number>();
	ordered.forEach((e, i) => {
		const target =
			e.type === "line-marks"
				? e.patchset
				: e.type === "marks-carried"
					? revisions.get(e.to)
					: undefined;
		if (target === undefined) return;
		if (!cut.has(target)) cut.set(target, i);
		const record = patchsets.find((p) => p.revision === target);
		if (record) fresh.add(record.number);
	});

	// The patch sets whose old marks are read: `need`, and the patch sets
	// their line carries come from, on and on.
	const unresolved = new Set<string>();
	if (need !== undefined) {
		const closure = closureOf(ordered, new Set(need), revisions);
		for (const e of ordered) {
			const target = isLegacyMark(e) ? legacyTarget(e, revisions) : undefined;
			if (target !== undefined && !closure.has(target)) unresolved.add(target);
		}
	}

	const before: CrbEvent[] = [];
	const after: CrbEvent[] = [];
	let legacyCount = 0;
	ordered.forEach((e, i) => {
		if (!isLegacyMark(e)) {
			if (
				e.type === "line-marks" ||
				e.type === "marks-carried" ||
				e.type === "cluster-layout" ||
				e.type === "layout-carried"
			) {
				after.push(e);
			} else before.push(e);
			return;
		}
		if (
			(e.type === "carried" || e.type === "lines-carried") &&
			fresh.has(e.from)
		) {
			return;
		}
		const target = legacyTarget(e, revisions);
		const at = target === undefined ? undefined : cut.get(target);
		if (at !== undefined && i > at) {
			// Read by key through the snapshot: only for a patch set read.
			if (
				(e.type === "cluster-state" || e.type === "lines-state") &&
				!unresolved.has(target as string)
			) {
				after.push(e);
			}
			return;
		}
		// Every old mark folds by key (no snapshot needed), so an old carry
		// out of a patch set not read still finds its source's state; only
		// the reading as lines is skipped for those (below).
		legacyCount++;
		before.push(e);
	});

	// Phase 1: the old fold, the split carry in memory, then by line
	// (nothing to do for a review with no old mark).
	let legacy = legacyCount > 0 ? foldLegacy(before) : read;
	const splits: CrbEvent[] = [];
	let last = 0;
	for (const e of ordered) if (e.ts > last) last = e.ts;
	for (const record of patchsets) {
		if (unresolved.has(record.revision)) continue;
		const states = legacy.statesByRevision.get(record.revision);
		if (!states || states.size === 0) continue;
		const snapshot = lookup(record);
		if (!snapshot) continue;
		const entries = splitCarries(snapshot, states);
		if (entries.length === 0) continue;
		splits.push(
			newEvent(
				"split-carried",
				"crb",
				{ patchset: record.revision, states: entries },
				"auto",
				last + 1,
			),
		);
	}
	if (splits.length > 0) legacy = foldLegacy([...before, ...splits]);

	const marks = new Map<string, PatchsetMarks>();
	for (const record of patchsets) {
		marks.set(record.revision, new Map());
		if (unresolved.has(record.revision)) continue;
		const states = legacy.statesByRevision.get(record.revision);
		if (!states || states.size === 0) continue;
		const snapshot = lookup(record);
		if (snapshot) marks.set(record.revision, marksFromStates(snapshot, states));
	}

	// Phase 2: in order.
	const layouts = new Map<string, Map<string, StoredLayout>>();
	const layoutsOf = (revision: string) => {
		let out = layouts.get(revision);
		if (!out) {
			out = new Map();
			layouts.set(revision, out);
		}
		return out;
	};
	for (const e of after) {
		switch (e.type) {
			// Layouts set boundaries only, never a mark (principle 2): the
			// latest per (patch set, path) wins, a reset (both null) deletes.
			case "cluster-layout": {
				if (e.by !== "human" && e.by !== "ai") break;
				if (!marks.has(e.patchset)) break;
				if (e.cuts === null && e.joins === null) {
					layouts.get(e.patchset)?.delete(e.path);
				} else {
					layoutsOf(e.patchset).set(e.path, {
						cuts: e.cuts ?? [],
						joins: e.joins ?? [],
					});
				}
				break;
			}
			case "layout-carried": {
				if (e.by !== "auto" || e.from >= e.to) break;
				const from = byNumber.get(e.from);
				const to = byNumber.get(e.to);
				if (!from || !to) break;
				const target = layoutsOf(to.revision);
				for (const file of e.files) {
					target.set(file.path, { cuts: file.cuts, joins: file.joins });
				}
				break;
			}
			case "line-marks": {
				if (e.by !== "human") break;
				const target = marks.get(e.patchset);
				if (!target) break;
				for (const file of e.files) {
					const fm = fileMarksOf(target, file.path);
					for (const entry of file.marks) {
						const mark: LineMark = {
							state: entry.state,
							...(entry.reason !== undefined ? { reason: entry.reason } : {}),
						};
						fm.old.assign(entry.old ?? [], mark);
						fm.new.assign(entry.new ?? [], mark);
					}
				}
				break;
			}
			case "marks-carried": {
				if (e.by !== "auto" || e.from >= e.to) break;
				const from = byNumber.get(e.from);
				const to = byNumber.get(e.to);
				if (!from || !to) break;
				const source = marks.get(from.revision);
				const target = marks.get(to.revision);
				if (!source || !target) break;
				// A carried source line carries on only once its own carry
				// passes its content check on the source's text (as the
				// source's view reads it: statesOf), judged on its snapshot or
				// read from a kept verdict; neither: not carried (fail closed,
				// principle 2), and the source is named `unchecked`.
				const sourceSnapshot = lookup(from);
				const checked = new Map<string, FileMarks>();
				const sourceOf = (path: string): FileMarks | undefined => {
					const raw = source.get(path);
					if (!raw) return undefined;
					let out = checked.get(path);
					if (!out) {
						const file = sourceSnapshot?.files.find((f) => f.path === path);
						const judge = file
							? checkerOf(file.clusters)
							: sourceSnapshot
								? () => false
								: undefined;
						out = checkedMarks(raw, (check) => {
							if (judge) {
								const ok = judge(check);
								verdicts?.set(from.revision, path, check, ok);
								return ok;
							}
							const kept = verdicts?.get(from.revision, path, check);
							if (kept === undefined) unchecked.add(from.revision);
							return kept === true;
						});
						checked.set(path, out);
					}
					return out;
				};
				for (const entry of e.files) {
					// Lines are unchanged since the patch set the target follows,
					// and only that one (a cluster's carry may walk further back).
					if (entry.rule === "lines" && to.since !== e.from) continue;
					// Parse enforces it; the fold holds it on its own too.
					const paired = SIDES.every(
						(side) =>
							size(entry[side] ?? []) ===
							size(
								(side === "old" ? entry.fromOld : entry.fromNew) ??
									entry[side] ??
									[],
							),
					);
					const sf = paired && sourceOf(entry.fromPath ?? entry.path);
					if (!sf) continue;
					const tf = fileMarksOf(target, entry.path);
					// What the target lines must read for the carry to count
					// (checked against the snapshot: lineMarks.ts verifiedMarks).
					const check: CarryCheck = {
						hash: entry.check,
						old: entry.old ?? [],
						new: entry.new ?? [],
					};
					for (const side of SIDES) {
						const lines = entry[side] ?? [];
						const fromLines =
							(side === "old" ? entry.fromOld : entry.fromNew) ?? lines;
						for (const { at, from: start, length } of align(lines, fromLines)) {
							for (const seg of sf[side].within([[start, start + length]])) {
								// The source line's mark as it stands, own or carried
								// into it (CAR-443: a mark carries hop by hop), only in
								// the entry's state: an untick there carries nothing.
								if (seg.mark.state !== entry.state) continue;
								tf[side].assign(
									[[at + seg.start - start, at + seg.end - start]],
									{
										state: entry.state,
										...(seg.mark.reason !== undefined
											? { reason: seg.mark.reason }
											: {}),
										carried: { from: e.from, rule: entry.rule, check },
									},
								);
							}
						}
					}
				}
				break;
			}
			case "cluster-state":
			case "lines-state": {
				if (e.by !== "human") break;
				const record = patchsets.find((p) => p.revision === e.patchset);
				const target = marks.get(e.patchset);
				const snapshot = record && lookup(record);
				if (!target || !snapshot) break;
				let found: { path: string; lines: SideRanges } | undefined;
				if (e.type === "cluster-state") found = keyLines(snapshot, e.cluster);
				else {
					const hunk = resolveKey(snapshot, e.cluster);
					if (hunk) {
						found = { path: hunk.path, lines: realOf(hunk.cluster, e.lines) };
					}
				}
				if (!found) break;
				const fm = fileMarksOf(target, found.path);
				const { lines } = found;
				const mark: LineMark = {
					state: e.state,
					...(e.type === "cluster-state" && e.reason !== undefined
						? { reason: e.reason }
						: {}),
				};
				fm.old.assign(lines.old, mark);
				fm.new.assign(lines.new, mark);
				break;
			}
			default:
				break;
		}
	}

	return {
		patchsets,
		patchset: read.patchset,
		marks,
		unresolved,
		unchecked,
		sinceMarks: read.sinceMarks,
		placed: read.placed,
		layouts,
	};
}

/**
 * foldProgress with the chained carries' sources checked (CAR-443): folds
 * with `snapshots` and the kept `verdicts`, then, only when a source had
 * neither (`unchecked`), builds those sources' snapshots (`build`; one
 * that fails stays unchecked: its carried lines don't carry on) and folds
 * again, keeping their verdicts. A source is built once per verdict
 * cache: its text never changes. Returns the fold and the snapshots it
 * had (the given ones and those built).
 */
export async function foldChecked(
	events: CrbEvent[],
	snapshots: ReadonlyMap<string, Snapshot>,
	need: Iterable<string> | undefined,
	verdicts: CarryVerdicts,
	build: (record: PatchsetRecord) => Promise<Snapshot | undefined>,
): Promise<{ progress: ProgressState; snapshots: Map<string, Snapshot> }> {
	const wanted = need === undefined ? undefined : [...need];
	const out = new Map(snapshots);
	const tried = new Set<string>();
	// A source checked may let more lines carry on, so a later source holds
	// carried lines it didn't before: again until none is new (at most once
	// per patch set; with the verdicts kept, one fold).
	for (;;) {
		const progress = foldProgress(events, out, wanted, verdicts);
		const records = progress.patchsets.filter(
			(p) => progress.unchecked.has(p.revision) && !tried.has(p.revision),
		);
		if (records.length === 0) return { progress, snapshots: out };
		for (const record of records) tried.add(record.revision);
		const built = await Promise.all(
			records.map((record) => build(record).catch(() => undefined)),
		);
		for (const snapshot of built) {
			if (snapshot) out.set(snapshot.revision, snapshot);
		}
	}
}

/**
 * `need` and every patch set a `marks-carried` into one of them comes
 * from, on and on (their marks are what the carries' guards read).
 */
function closureOf(
	ordered: CrbEvent[],
	need: Set<string>,
	revisions: ReadonlyMap<number, string>,
): Set<string> {
	// The carries' sources by target, then a walk from `need`: one pass
	// over the events and one visit per patch set, however long the chain
	// (CAR-443: chained carries make long chains common).
	const sourcesOf = new Map<string, string[]>();
	for (const e of ordered) {
		if (e.type !== "marks-carried") continue;
		const to = revisions.get(e.to);
		const from = revisions.get(e.from);
		if (!to || !from) continue;
		const list = sourcesOf.get(to);
		if (list) list.push(from);
		else sourcesOf.set(to, [from]);
	}
	const out = new Set(need);
	const queue = [...out];
	for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
		for (const from of sourcesOf.get(next) ?? []) {
			if (out.has(from)) continue;
			out.add(from);
			queue.push(from);
		}
	}
	return out;
}

/**
 * Cluster states (by key, as the old fold gives them) as line marks on
 * `snapshot`, under the coverage join's rules: keys two clusters share,
 * or no cluster has, give nothing.
 */
export function marksFromStates(
	snapshot: Snapshot,
	states: ReadonlyMap<string, StateEntry>,
): PatchsetMarks {
	const out: PatchsetMarks = new Map();
	const keyCount = new Map<string, number>();
	for (const file of snapshot.files) {
		for (const c of file.clusters) {
			keyCount.set(c.key, (keyCount.get(c.key) ?? 0) + 1);
		}
	}
	for (const file of snapshot.files) {
		for (const c of file.clusters) {
			const entry = states.get(c.key);
			if (!entry || keyCount.get(c.key) !== 1) continue;
			const fm = fileMarksOf(out, file.path);
			for (const { lines, mark } of marksOfEntry(c, entry)) {
				fm.old.assign(lines.old, mark);
				fm.new.assign(lines.new, mark);
			}
		}
	}
	return out;
}

/** Two equal-sized range lists paired line by line in order: runs of `length` from `at` (target) and `from` (source). */
function align(
	target: LineRanges,
	source: LineRanges,
): { at: number; from: number; length: number }[] {
	const out: { at: number; from: number; length: number }[] = [];
	let i = 0;
	let j = 0;
	let ti = target[0]?.[0] ?? 0;
	let sj = source[0]?.[0] ?? 0;
	while (i < target.length && j < source.length) {
		const t = target[i] as [number, number];
		const s = source[j] as [number, number];
		const length = Math.min(t[1] - ti, s[1] - sj);
		out.push({ at: ti, from: sj, length });
		ti += length;
		sj += length;
		if (ti >= t[1]) ti = target[++i]?.[0] ?? 0;
		if (sj >= s[1]) sj = source[++j]?.[0] ?? 0;
	}
	return out;
}

/**
 * The cluster an old-format key names in `snapshot`: the one cluster
 * with that key, or the whole hunk its pieces were cut from (CAR-156,
 * `split.key`) as one cluster spanning them; none when two clusters share
 * the key or nothing has it.
 */
export function resolveKey(
	snapshot: Snapshot,
	key: string,
): { path: string; cluster: Cluster } | undefined {
	let found: { path: string; cluster: Cluster } | undefined;
	let count = 0;
	for (const file of snapshot.files) {
		for (const c of file.clusters) {
			if (c.key !== key) continue;
			count++;
			found = { path: file.path, cluster: c };
		}
	}
	if (count === 1) return found;
	if (count > 1) return undefined;
	for (const file of snapshot.files) {
		const pieces = file.clusters.filter((c) => c.split?.key === key);
		if (pieces.length === 0) continue;
		const [first] = pieces as [Cluster];
		const removed = first.split?.removed ?? 0;
		let oldStart = 0;
		let newStart = 0;
		let added = 0;
		for (const p of pieces) {
			const split = p.split as NonNullable<Cluster["split"]>;
			if (p.removed.length > 0) oldStart = p.oldStart - split.removedAt;
			if (p.added.length > 0) newStart = p.newStart - split.addedAt;
			added = Math.max(added, split.addedAt + p.added.length);
		}
		const hasOld = pieces.some((p) => p.removed.length > 0);
		const r = hasOld ? removed : 0;
		return {
			path: file.path,
			cluster: {
				key,
				kind: "lines",
				oldStart,
				oldCount: r,
				newStart,
				newCount: added,
				removed: Array.from({ length: r }, () => ""),
				added: Array.from({ length: added }, () => ""),
				lines: r + added,
			},
		};
	}
	return undefined;
}

/**
 * The lines an old-format key names in `snapshot` (resolveKey; or, for the
 * key of a CAR-156 piece the Markdown block cut split again, every
 * cluster cut from it, `split.piece`); none when nothing has it.
 */
export function keyLines(
	snapshot: Snapshot,
	key: string,
): { path: string; lines: SideRanges } | undefined {
	const found = resolveKey(snapshot, key);
	if (found) return { path: found.path, lines: clusterLines(found.cluster) };
	for (const file of snapshot.files) {
		const pieces = file.clusters.filter((c) => c.split?.piece === key);
		if (pieces.length === 0) continue;
		const lines: SideRanges = { old: [], new: [] };
		for (const p of pieces) {
			const own = clusterLines(p);
			lines.old = union(lines.old, own.old);
			lines.new = union(lines.new, own.new);
		}
		return { path: file.path, lines };
	}
	return undefined;
}

/**
 * The states of `snapshot`'s clusters as `progress` marks their lines
 * (entryOf): what the coverage join, the engine and the writers read by
 * cluster key. Empty unless the snapshot is one of the patch sets.
 */
export function clusterStates(
	progress: Pick<ProgressState, "patchsets" | "marks"> &
		Partial<Pick<ProgressState, "unresolved">>,
	snapshot: Snapshot,
): Map<string, StateEntry> {
	if (!progress.patchsets.some((p) => p.revision === snapshot.revision)) {
		return new Map();
	}
	// A fold that didn't read this patch set's old marks can't say (a
	// caller's bug: never guess, never show less or more than stored).
	if (progress.unresolved?.has(snapshot.revision)) {
		throw new Error(`Patch set ${snapshot.revision} wasn't folded`);
	}
	return statesOf(snapshot, progress.marks.get(snapshot.revision));
}
