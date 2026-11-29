import {
	contains,
	fromIndexes,
	has,
	intersect,
	type LineRanges,
	normalize,
	size,
	subtract,
	union,
} from "../../shared/lineRanges.js";
import type { ClusterState, SinceMark } from "../../shared/types.js";
import type { CrbEvent, ShapeCode, ThreadPlacedEvent } from "./events.js";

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

export interface ProgressState {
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
export function foldProgress(events: CrbEvent[]): ProgressState {
	// Sorting on the full JSON as a last tie-break keeps the fold deterministic
	// even if two different events share an id (forged data).
	const keyed = events.map((e) => ({ e, json: JSON.stringify(e) }));
	keyed.sort(
		(a, b) =>
			a.e.ts - b.e.ts || compare(a.e.id, b.e.id) || compare(a.json, b.json),
	);
	const seen = new Set<string>();
	const ordered = keyed
		.map(({ e }) => e)
		.filter((e) => !seen.has(e.id) && seen.add(e.id));

	const patchsets: PatchsetRecord[] = [];
	const byNumber = new Map<number, PatchsetRecord>();
	const statesByRevision: ProgressState["statesByRevision"] = new Map();
	const placed: ThreadPlacedEvent[] = [];
	const sinceMarks: ProgressState["sinceMarks"] = new Map();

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
					// mark's; of marks by line, those the reviewer marked that
					// way by hand, pair by pair (an entry an older crb wrote can
					// mix those with lines the engine carried: CAR-333). Any
					// other line is left alone (fails closed).
					const lines =
						origin.state === entry.state
							? entry.lines
							: origin.state === "unreviewed"
								? ownPairs(
										entry,
										subtract(
											(entry.state === "reviewed"
												? origin.lines
												: origin.crossed) ?? [],
											origin.linesCarried?.lines ?? [],
										),
									)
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

/**
 * Of a line carry's `lines`, those whose counterpart (the one at the same
 * place in `fromLines`: the engine pairs them in order, one to one) lies
 * in `own`.
 */
function ownPairs(
	entry: { lines: LineRanges; fromLines: LineRanges },
	own: LineRanges,
): LineRanges {
	if (contains(own, entry.fromLines)) return entry.lines;
	const to = indexesOf(entry.lines);
	const from = indexesOf(entry.fromLines);
	const kept: number[] = [];
	for (const [k, line] of to.entries()) {
		const source = from[k];
		if (source !== undefined && has(own, source)) kept.push(line);
	}
	return fromIndexes(kept);
}

/** Every line of `ranges`, in order. */
function indexesOf(ranges: LineRanges): number[] {
	const out: number[] = [];
	for (const [s, e] of normalize(ranges))
		for (let i = s; i < e; i++) out.push(i);
	return out;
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

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
