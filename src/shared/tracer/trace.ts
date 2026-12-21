/**
 * Where a position of an old snapshot sits in a new one: GitLab's
 * three-diff trace over `LineMapper`s.
 *
 * The old snapshot is `(B1, H1)`, the new one `(B2, H2)`; a RIGHT line
 * lives in `H1`, a LEFT one in `B1`. Three diffs of one file carry a line
 * across: `ac` (B1 to B2), `bd` (H1 to H2) and `cd` (the new snapshot's
 * own diff, B2 to H2). Nothing here assumes H2 descends from H1 or B2 from
 * B1: the diffs are all that is used. Lines pair by position in those
 * diffs; inside a hunk that replaced the line, by similarity alone (the
 * side-by-side view's pairing, src/shared/linePairing.ts: whitespace
 * doesn't count), never by searching text across hunks. So a position is
 * never placed on a line whose text differs without saying so
 * (`changed`), never on a replacing line that doesn't resemble it, and
 * never dropped: every input yields a placement, unplaced ones with a
 * reason.
 *
 * Pure: no git, no I/O, nothing from `src/server/`.
 */

import {
	alignOrOver,
	lineSimilarity,
	PAIR_MIN_SIMILARITY,
	similarityTo,
} from "../linePairing.js";
import { HAS_WORD, WORD_DIFF_MAX } from "../tokenize.js";
import type { DiffSide } from "../types.js";
import type { LineMapper, MapHunk } from "./lineMapper.js";
import {
	alnum,
	claimedByMove,
	contested,
	hasTwin,
	movedTo,
	onlyCopyAt,
	sameFileTexts,
	TUNING,
	tellingLine,
} from "./moved.js";

/**
 * Bumped when a placement for the same inputs could change. 2: a line in a
 * replaced hunk goes to its similar partner, else unplaced (was: the same
 * offset in the replacement). 3: a line moved with its block follows it
 * elsewhere in the file (`moved`); a partner that a line elsewhere
 * resembles as much is `rewritten`. 4: two look-alike lines swapped around
 * a kept line follow their text across (a crossing by less, `rewritten`).
 * 5: and further apart in their block (CAR-294). 6: a line edited in place
 * behind a block moved up in its own hunk stays, as one edited in order
 * does: it no longer helps a copy elsewhere carry its neighbour away, and
 * a copy of the hunk's other lines can carry those; a range split by a move
 * whose part crossed collapses onto the part's last line (CAR-431). 7: and
 * so when its hunk is cut off by a boundary (its partner "unknown"): it no
 * longer helps a copy carry its neighbour away (CAR-522). 8: and so when
 * its edited version is in another hunk of its block (CAR-563).
 */
export const TRACER_VERSION = 8;

export interface Position {
	side: DiffSide;
	line: number;
}

export interface TraceDiffs {
	/** Old base to new base, this file. */
	ac: LineMapper;
	/**
	 * Old head to new head, this file (through its rename pair). The
	 * pairings of its replaced hunks are memoized on this object, shared by
	 * every thread traced through it; a memo read from other texts than the
	 * caller's is dropped, never answered from.
	 */
	bd: LineMapper;
	/** The new snapshot's own diff, this file. */
	cd: LineMapper;
	/** Text in the old snapshot, for `changed` and for pairing a replaced hunk. */
	oldLineText?: (pos: Position) => string | null;
	/**
	 * Text in the new snapshot (`bd`'s new side on RIGHT), for pairing a
	 * replaced hunk's lines. Without both texts a replaced line is
	 * `rewritten`: nothing tells which replacing line carries it.
	 */
	newLineText?: (pos: Position) => string | null;
	/** File lengths in the new snapshot, for "outside". */
	newLineCount?: { LEFT: number; RIGHT: number };
}

export type Placement =
	/** Same text, at this line; `became: "context"`: the new snapshot no longer changes it. */
	| { kind: "placed"; side: DiffSide; line: number; became?: "context" }
	/**
	 * The line was edited in place: its replacement, with the text as it
	 * was; `moved`: it went elsewhere in the file with its block (moved.ts),
	 * edited or not.
	 */
	| {
			kind: "changed";
			side: DiffSide;
			line: number;
			oldText: string | null;
			moved?: true;
	  }
	/**
	 * Gone; `nearest`: the closest surviving line above, in the new
	 * snapshot. `rewritten`: replaced, but which replacing line carries it
	 * can't be told (too large to pair, or the text unknown).
	 */
	| {
			kind: "unplaced";
			reason: "deleted" | "rewritten" | "base-changed" | "outside";
			nearest: Position | null;
	  };

const OUTSIDE: Placement = {
	kind: "unplaced",
	reason: "outside",
	nearest: null,
};

/** The image of the last line above `line` that the mapper keeps, or null. */
function nearestAbove(
	mapper: LineMapper,
	line: number,
	side: DiffSide,
): Position | null {
	let n = line - 1;
	while (n >= 1) {
		const mapped = mapper.oldToNew(n);
		if (mapped !== null) return { side, line: mapped };
		// Skip the whole removed range this line is in.
		const hunk = mapper.hunkRemovingOld(n);
		n = hunk ? hunk.oldStart - 1 : n - 1;
	}
	return null;
}

function traceRight(pos: Position, diffs: TraceDiffs): Placement {
	const { bd, cd } = diffs;
	const mapped = bd.oldToNew(pos.line);
	if (mapped !== null) {
		return cd.newToOld(mapped) === null
			? { kind: "placed", side: "RIGHT", line: mapped }
			: { kind: "placed", side: "RIGHT", line: mapped, became: "context" };
	}
	const hunk = bd.hunkRemovingOld(pos.line);
	const partner = hunk ? partnerIn(hunk, pos.line, diffs) : null;
	if (partner !== null && typeof partner === "object") {
		return {
			kind: "changed",
			side: "RIGHT",
			line: partner.line,
			oldText: diffs.oldLineText?.(pos) ?? null,
			...(partner.moved ? { moved: true as const } : {}),
		};
	}
	return {
		kind: "unplaced",
		reason: partner === "unknown" ? "rewritten" : "deleted",
		nearest: nearestAbove(bd, pos.line, "RIGHT"),
	};
}

/**
 * A run of hunks the tracer pairs as one replacement: neighbours with at
 * most `REGION_GAP` old lines between them, at most `REGION_GAP_WORDS` of
 * those with a word and none of those opening a block (the rest a `}`, a
 * blank line). git's diff often splits one rewritten block at such a line,
 * leaving a statement's new place in the hunk next door. One word line lets
 * a run join across a kept statement inside the block (the corpus's
 * rewrites split around one kept call or log line); a line opening a block
 * (`func b() {`, `def b():`) is a boundary between two pieces of code, so
 * it never joins: a generic line (`return nil`) would find its twin in the
 * next function. Wider runs, or more word lines, measured no better on a
 * real review's threads: they hit the pairing's caps (CAR-95).
 */
const REGION_GAP = 5;
const REGION_GAP_WORDS = 1;

/**
 * A line the pairing left without a partner still goes to the replacing
 * line it most resembles, between its neighbours' partners (shared with
 * them: two lines merged into one), when they are this alike. Below the
 * pairing's own PAIR_MIN_SIMILARITY: a line merged into another keeps only
 * part of its tokens, and the window between the neighbours' partners is
 * narrow. Above every unrelated replacing line measured on a real review's
 * threads (CAR-95), with a margin.
 */
export const SHARE_MIN_SIMILARITY = 0.45;

/** Two scores this close are a tie (a wider region's partner isn't unique). */
const EPS = 1e-9;

/** A line that opens a block: never a line two hunks join across. */
const OPENS_BLOCK = /[{([:]\s*$/u;

/** One region's lines and their pairing; "unknown": it can't be paired. */
type Region =
	| {
			oldLines: number[];
			newLines: number[];
			dels: string[];
			adds: string[];
			/** Index in `dels` to index in `adds`. */
			partner: Map<number, number>;
			/** lineSimilarity of an old text to `adds[j]` (made when first needed). */
			scorer?: (oldText: string, j: number) => number;
			/** The new lines `partner` pairs (made when first needed). */
			pairedNew?: Set<number>;
	  }
	| "unknown";

/** A replacing line found; `moved`: elsewhere, with its block (moved.ts). */
type Found = { line: number; moved?: true };
type Partner = Found | null | "unknown";

/**
 * Per `bd` mapper (TraceDiffs.bd), shared by every thread traced through
 * it: each hunk's pairings with the texts they read, and each old line's
 * partner.
 */
interface Memo {
	regions: Map<MapHunk, Region[]>;
	/**
	 * Per hunk, its joined run (shared by every hunk of it): the run's
	 * pairing and the texts its pairings read, checked on every lookup.
	 */
	runs: Map<MapHunk, Run>;
	/** Each hunk's index in `bd.hunks`. */
	index?: Map<MapHunk, number>;
	partners: Map<number, Partner>;
	/** `editedInBlock`'s per-line and per-block answers (made when first needed). */
	blocks?: Blocks;
}

/** A run of joined hunks: its first and last index, its pairing, its texts. */
interface Run {
	first: number;
	last: number;
	/**
	 * A boundary (joinOf) cut it from a neighbouring hunk that adds lines:
	 * a line that finds nothing alike may have gone there, so it isn't
	 * "deleted" (rewritten: can't tell).
	 */
	blocked: boolean;
	/** The run's pairing; null for a run of one hunk. */
	wide: Region | null;
	read: Read;
}
const memos = new WeakMap<LineMapper, Memo>();

/** The texts a hunk's pairings read: old lines from `from`, new from `newFrom`. */
interface Read {
	from: number;
	old: (string | null)[];
	newFrom: number;
	fresh: (string | null)[];
	/** Readers already found to read these texts (checked once each). */
	checked: WeakSet<(pos: Position) => string | null>;
}

function memoOf(diffs: TraceDiffs): Memo {
	let memo = memos.get(diffs.bd);
	if (!memo) {
		memo = { regions: new Map(), runs: new Map(), partners: new Map() };
		memos.set(diffs.bd, memo);
	}
	return memo;
}

/**
 * The texts `hunk`'s pairings depend on: its joined run's old lines with
 * REGION_GAP more on each side (the gaps `joins` reads) and its new lines.
 */
function readFor(
	all: readonly MapHunk[],
	first: number,
	last: number,
	diffs: TraceDiffs,
): Read {
	const a = all[first] as MapHunk;
	const b = all[last] as MapHunk;
	const from = Math.max(1, a.oldStart - REGION_GAP);
	const to = b.oldStart + Math.max(b.oldCount, 1) + REGION_GAP;
	const old: (string | null)[] = [];
	for (let n = from; n <= to; n++) old.push(read(diffs.oldLineText, n));
	const fresh: (string | null)[] = [];
	for (let n = a.newStart; n < b.newStart + b.newCount; n++) {
		fresh.push(read(diffs.newLineText, n));
	}
	const checked = new WeakSet<(pos: Position) => string | null>();
	if (diffs.oldLineText) checked.add(diffs.oldLineText);
	if (diffs.newLineText) checked.add(diffs.newLineText);
	return { from, old, newFrom: a.newStart, fresh, checked };
}

/**
 * Whether `diffs` still reads the texts `r` was read from: each reader
 * checked once (the server hands every thread of a file the same ones).
 */
function sameTexts(r: Read, diffs: TraceDiffs): boolean {
	const old = diffs.oldLineText;
	if (old && !r.checked.has(old)) {
		for (let i = 0; i < r.old.length; i++) {
			if (read(old, r.from + i) !== r.old[i]) return false;
		}
		r.checked.add(old);
	}
	const fresh = diffs.newLineText;
	if (fresh && !r.checked.has(fresh)) {
		for (let i = 0; i < r.fresh.length; i++) {
			if (read(fresh, r.newFrom + i) !== r.fresh[i]) return false;
		}
		r.checked.add(fresh);
	}
	return true;
}

/**
 * The memo of `diffs.bd`, unless `hunk`'s pairings in it were read from
 * other texts (the mapper reused with another pair of files): then a fresh
 * one, so a memo never answers for texts it didn't read.
 */
function checkedMemo(hunk: MapHunk, diffs: TraceDiffs): Memo {
	const memo = memoOf(diffs);
	const r = memo.runs.get(hunk)?.read;
	if (!r || sameTexts(r, diffs)) return memo;
	memos.delete(diffs.bd);
	return memoOf(diffs);
}

const read = (
	reader: ((pos: Position) => string | null) | undefined,
	line: number,
) => reader?.({ side: "RIGHT", line }) ?? null;

/** The old lines between two neighbouring hunks (first, last inclusive). */
function between(a: MapHunk, b: MapHunk): [number, number] {
	const from = a.oldCount > 0 ? a.oldStart + a.oldCount : a.oldStart + 1;
	const to = b.oldCount > 0 ? b.oldStart - 1 : b.oldStart;
	return [from, to];
}

/** Whether `a` and `b` join one region (old text read through `diffs`). */
function joins(a: MapHunk, b: MapHunk, diffs: TraceDiffs): boolean {
	return joinOf(a, b, diffs) === "join";
}

/** A lone closer at the left margin: the end of a top-level block. */
const TOP_CLOSER = /^(?:[)\]}]+[;,]?|end)\s*$/u;

/**
 * Whether `a` and `b` join one region ("join"), are cut by a boundary
 * between two pieces of code ("boundary": a line opening a block, or a
 * lone closer at the left margin such as a function's `}`), or are just
 * too far apart ("apart"). Text at the left margin that closes nothing
 * (Markdown, YAML, a top-level Python line) is no boundary.
 */
function joinOf(
	a: MapHunk,
	b: MapHunk,
	diffs: TraceDiffs,
): "join" | "boundary" | "apart" {
	const [from, to] = between(a, b);
	if (to - from + 1 > REGION_GAP) return "apart";
	let words = 0;
	for (let n = from; n <= to; n++) {
		const t = read(diffs.oldLineText, n);
		if (t === null) return "apart";
		if (TOP_CLOSER.test(t)) return "boundary";
		if (!HAS_WORD.test(t)) continue;
		if (OPENS_BLOCK.test(t)) return "boundary";
		words++;
	}
	return words <= REGION_GAP_WORDS ? "join" : "apart";
}

function linesOf(hunks: readonly MapHunk[], diffs: TraceDiffs): Region {
	const oldLines: number[] = [];
	const newLines: number[] = [];
	for (const h of hunks) {
		for (let n = h.oldStart; n < h.oldStart + h.oldCount; n++) oldLines.push(n);
		for (let n = h.newStart; n < h.newStart + h.newCount; n++) newLines.push(n);
	}
	const dels: string[] = [];
	const adds: string[] = [];
	// Nothing replaced them: deleted, whatever their text.
	if (newLines.length === 0) {
		return { oldLines, newLines, dels, adds, partner: new Map() };
	}
	for (const n of oldLines) {
		const t = read(diffs.oldLineText, n);
		if (t === null) return "unknown";
		dels.push(t);
	}
	for (const n of newLines) {
		const t = read(diffs.newLineText, n);
		if (t === null) return "unknown";
		adds.push(t);
	}
	const pairs = alignOrOver(dels, adds);
	if (!pairs) return "unknown";
	return {
		oldLines,
		newLines,
		dels,
		adds,
		partner: new Map(pairs),
	};
}

/**
 * The pairings `hunk` is looked up in, nearest first: the hunk alone (git's
 * own alignment wins a tie: a twin elsewhere in the region never takes
 * the line from its own hunk), then with its joined neighbours.
 */
function regionsOf(hunk: MapHunk, diffs: TraceDiffs): Region[] {
	const memo = memoOf(diffs);
	const known = memo.regions.get(hunk);
	if (known) return known;
	const run = runOf(hunk, diffs, memo);
	const out = [linesOf([hunk], diffs)];
	if (run.wide !== null) out.push(run.wide);
	memo.regions.set(hunk, out);
	return out;
}

/**
 * `hunk`'s joined run, found once for all its hunks (a long run of hunks
 * joined end to end is walked and paired once, not once per hunk).
 */
function runOf(hunk: MapHunk, diffs: TraceDiffs, memo: Memo): Run {
	const known = memo.runs.get(hunk);
	if (known) return known;
	const all = diffs.bd.hunks;
	memo.index ??= new Map(all.map((h, i) => [h, i]));
	const i = memo.index.get(hunk) ?? all.indexOf(hunk);
	let first = i;
	let last = i;
	while (
		first > 0 &&
		joins(all[first - 1] as MapHunk, all[first] as MapHunk, diffs)
	)
		first--;
	while (
		last < all.length - 1 &&
		joins(all[last] as MapHunk, all[last + 1] as MapHunk, diffs)
	)
		last++;
	const cut = (a: number, b: number) => {
		const x = all[a];
		const y = all[b];
		if (!x || !y || joinOf(x, y, diffs) !== "boundary") return false;
		return (a < first ? x : y).newCount > 0;
	};
	const run: Run = {
		first,
		last,
		blocked: cut(first - 1, first) || cut(last, last + 1),
		wide: first === last ? null : linesOf(all.slice(first, last + 1), diffs),
		read: readFor(all, first, last, diffs),
	};
	for (let k = first; k <= last; k++) memo.runs.set(all[k] as MapHunk, run);
	return run;
}

/** lineSimilarity of the region's old line `k` to its added line `j`. */
function scoreIn(
	region: Exclude<Region, "unknown">,
	k: number,
	j: number,
): number {
	region.scorer ??= similarityTo(region.adds);
	return region.scorer(region.dels[k] as string, j);
}

/**
 * The replacing line that carries old line `line` (removed by `hunk`),
 * memoized per line for every thread on the same diff.
 */
function partnerIn(hunk: MapHunk, line: number, diffs: TraceDiffs): Partner {
	// A partner also depends on the whole file's changed lines (moved.ts).
	if (!sameFileTexts(diffs)) memos.delete(diffs.bd);
	const memo = checkedMemo(hunk, diffs).partners;
	let partner = memo.get(line);
	if (partner === undefined) {
		partner = findPartner(hunk, line, diffs);
		memo.set(line, partner);
	}
	return partner;
}

/**
 * The replacing line that carries old line `line`: its partner nearby
 * (`localPartner`) when equal ignoring whitespace; the look-alike's
 * partner when the two swapped (`swappedWith`); its own when the line was
 * edited in place (`anchored`); else the partner, where it went with its
 * moved block (moved.ts) and the file's look-alikes compete on likeness
 * plus context (`contested`), or, with no partner nearby, the moved
 * block's line (`moved` when outside its own hunk). An ambiguous move or
 * contest is "unknown". null: nothing resembles it.
 */
function findPartner(hunk: MapHunk, line: number, diffs: TraceDiffs): Partner {
	const readers = {
		...diffs,
		stays: (n: number, image: number) => {
			const h = diffs.bd.hunkRemovingOld(n);
			if (!h) return false;
			const p = localPartner(h, n, diffs);
			if (p !== null && p !== "unknown") return p.line !== image;
			// A partner that can't be told (a boundary cut the hunk off from
			// code added past it) only ever counts against a move (CAR-522):
			// with an edited version left out of order at home, not gone
			// with a run; still among the lines a pure deletion's run must
			// carry (-1).
			if (p === "unknown" && image === -1) return false;
			if (editedOutOfOrder(h, n, image, diffs)) return true;
			// An edited version in another hunk of its block, too, counts
			// against a move only (CAR-563): never among the lines a pure
			// deletion's run no longer needs.
			return image !== -1 && editedInBlock(h, n, image, diffs);
		},
	};
	let local = localPartner(hunk, line, diffs);
	const plain = (p: Local): Partner =>
		p === null || p === "unknown" ? p : { line: p.line };
	// Equal, ignoring whitespace, in its own region: it stayed. Found equal
	// only across kept lines, with another removed line of the same text:
	// which of the two it is can't be told.
	if (local !== null && local !== "unknown" && local.score >= 1 - EPS) {
		if (local.wide && diffs.newLineText && hasTwin(line, readers)) {
			return "unknown";
		}
		return plain(local);
	}
	const own = read(diffs.oldLineText, line);
	if (own === null || !HAS_WORD.test(own) || !diffs.newLineText) {
		return plain(local);
	}
	// Found again in its own hunk (a re-indented block too large to pair):
	// rewritten there, not moved.
	const away = (at: number): Found =>
		diffs.bd.hunkAddingNew(at) === hunk
			? { line: at }
			: { line: at, moved: true };
	if (local !== null && local !== "unknown") {
		// Swapped with a look-alike nearby: decided here, for both lines of
		// the pair alike, whether or not a neighbour's deletion unanchors one.
		const swap = swappedWith(hunk, line, local, diffs);
		if (swap === "unknown") return swap;
		if (swap !== null) {
			// A block moved elsewhere, or one claiming the crossed line, is
			// other evidence of where either line went: can't tell.
			const elsewhere = (o: number, to: number) => {
				const m = movedTo(o, readers, false);
				// Found again as it was only on the crossed line: the swap.
				const there =
					m === null ||
					(m === "copies" && onlyCopyAt(o, to, readers)) ||
					(typeof m === "object" && m.line === to);
				return !there || claimedByMove(o, to, readers);
			};
			if (elsewhere(line, swap.line) || elsewhere(swap.other, local.line)) {
				return "unknown";
			}
			return away(swap.line);
		}
		if (anchored(hunk, line, local.line, diffs)) return plain(local);
	}
	// Its partner nearby is where another line moved with its block: that
	// line's, not this one's.
	if (
		local !== null &&
		local !== "unknown" &&
		claimedByMove(line, local.line, readers)
	) {
		local = null;
	}
	// No partner nearby: a move must carry its whole hunk.
	const moved = movedTo(line, readers, local === null || local === "unknown");
	if (moved === "ambiguous") return "unknown";
	if (local === null || local === "unknown") {
		// Its text is among the added lines as it was, but no move was
		// decided: "deleted" would be a false claim.
		if (moved === "copies") return "unknown";
		return moved ? away(moved.line) : local;
	}
	const won = contested(
		line,
		local.line,
		local.score,
		diffs,
		moved === null || moved === "copies" ? null : moved.line,
	);
	return won === "unknown" ? won : won.moved ? away(won.line) : won;
}

/**
 * How much more each of two lines a hunk apart must resemble the other's
 * replacement than its own for the two to have swapped places (CAR-279),
 * on lineSimilarity's scale. A look-alike line differs from its sibling
 * in a word or two: the closest swap measured (two Markdown items of
 * eight words each, swapped and each given one more word) crosses by
 * 0.118; YAML keys swapped with their values edited cross by 0.25, Go
 * calls by 0.29. Lines edited in place beside a look-alike, not swapped,
 * don't cross at all (the corpus's, CAR-95's, and the tests'). Below
 * this, a crossing is too close to say which way the lines went:
 * "unknown", never a guess (ten-word items one word apart, given a word
 * each, cross by 0.087: unplaced, never wrong). A tie is no crossing.
 */
const SWAP_MARGIN = 0.1;

/**
 * Letters and digits each line of a swap needs to move (CAR-279): generic
 * statements swapped between branches have 9 to 12 (`return nil` 9,
 * `return true` 10, `return false` 11, `return nil, err` 12) and are
 * `unknown`; the shortest real swaps measured have 16 and more
 * (`value = compute(beta)` 16, `buildPackage("web", opts)` 19). Two clear
 * of each side. A single line falls short of git's --color-moved minimum
 * (20, TUNING.minAlnum, which is for a block): a swap is two lines that
 * cross-check each other.
 */
const SWAP_MIN_ALNUM = 14;

/**
 * How far apart, in old lines, two look-alike lines of one block may sit
 * and still be checked for a swap past the few lines around a hunk
 * (CAR-294), on SWAP_MARGIN and every other check of a swap nearby. The
 * block (sameBlock) keeps coincidence down; this keeps the cost per line
 * fixed: a whole-block window measured 4.3 ms a line on a 250-line
 * function of look-alike edits and 15 ms at 1000 (quadratic), this one
 * 0.6-0.7 ms at both. Thirty lines hold a function's or a list's swaps (the
 * corpus has none further apart, and none of its placements changed
 * either way).
 */
export const WIDE_SWAP_LINES = 30;

const indentOf = (t: string) => t.length - t.trimStart().length;

/** A Markdown heading, an INI/TOML table header: a section of its own. */
const HEADING = /^(?:#{1,6}\s|\[[^\]]+\]\s*$)/u;

/**
 * The old lines a swap of `line` (text `own`) may be with past the lines
 * around its hunk: removed lines within WIDE_SWAP_LINES at its indentation,
 * in its block. A line between them less indented closes the block (a
 * function's `}`, a YAML parent key, a Python `def` of the class); at the
 * left margin, a lone closer, a line opening a block or a Markdown heading
 * ends a top-level piece of code or text, as does a Markdown heading or an
 * INI table header. Both lines of a pair see each other, or neither does.
 */
function sameBlock(line: number, own: string, diffs: TraceDiffs): number[] {
	const depth = indentOf(own);
	const out: number[] = [];
	for (const step of [-1, 1]) {
		for (let k = 1; k <= WIDE_SWAP_LINES; k++) {
			const n = line + step * k;
			if (n < 1) break;
			const t = read(diffs.oldLineText, n);
			if (t === null) break;
			if (t.trim() === "") continue;
			const d = indentOf(t);
			if (d === depth && diffs.bd.hunkRemovingOld(n)) out.push(n);
			if (d < depth) break;
			if (
				d === 0 &&
				depth === 0 &&
				(TOP_CLOSER.test(t) || OPENS_BLOCK.test(t) || HEADING.test(t))
			) {
				break;
			}
		}
	}
	return out;
}

/**
 * Whether old line `line` (text `t`) heads a block: it ends opening one
 * (`{`, `(`, `[`, `:`), or the next line with text is indented deeper.
 */
function opensBlock(line: number, t: string, diffs: TraceDiffs): boolean {
	if (OPENS_BLOCK.test(t)) return true;
	for (let n = line + 1; n <= line + WIDE_SWAP_LINES; n++) {
		const next = read(diffs.oldLineText, n);
		if (next === null) return false;
		if (next.trim() === "") continue;
		return indentOf(next) > indentOf(t);
	}
	return false;
}

/** A line's words (letters, digits, `_`), for what tells two lines apart. */
const words = (t: string) => new Set(t.match(/[\p{L}\p{N}_]+/gu) ?? []);

/** Whether `a` and `b` differ, and every word only one of them has is a number. */
function onlyNumbersApart(a: string, b: string): boolean {
	const x = words(a);
	const y = words(b);
	let any = false;
	for (const [p, q] of [
		[x, y],
		[y, x],
	] as const) {
		for (const w of p) {
			if (q.has(w)) continue;
			if (!/^\p{N}+$/u.test(w)) return false;
			any = true;
		}
	}
	return any;
}

/**
 * Whether replacement `mine` kept a word that told old `own` apart from its
 * look-alike `other` (a key, a call's subject: `primary_host`, `primary` in
 * `expect(primary)`), one the look-alike's replacement `theirs` lacks.
 */
function keepsOwn(
	own: string,
	other: string,
	mine: string,
	theirs: string,
): boolean {
	const o = words(other);
	const m = words(mine);
	const t = words(theirs);
	for (const w of words(own))
		if (!o.has(w) && m.has(w) && !t.has(w)) return true;
	return false;
}

/**
 * A line's lead: its text before the first `=`, `:` or `(`, trimmed (a
 * key, an assignment's target, a call); null without one.
 */
function leadOf(t: string): string | null {
	const at = t.search(/[=:(]/u);
	if (at <= 0) return null;
	const lead = t.slice(0, at).trim();
	return HAS_WORD.test(lead) ? lead : null;
}

/**
 * Whether replacement `mine` kept old `own`'s lead, one that differs from
 * its look-alike `other`'s (`handlers["users"]` against
 * `handlers["teams"]`): a key that stayed, whatever words its value shares
 * with the other key (CAR-294).
 */
function keepsLead(own: string, other: string, mine: string): boolean {
	const lead = leadOf(own);
	return lead !== null && lead !== leadOf(other) && leadOf(mine) === lead;
}

/**
 * Whether `line`, edited in place onto `local` by its own hunk's pairing,
 * swapped with a look-alike: another removed line nearby (in a hunk of its
 * joined run, or within TUNING.contextLines), or further in its block at
 * its indentation (sameBlock, WIDE_SWAP_LINES; not one told apart from it
 * only by a number), whose own replacement it
 * resembles more, while that line resembles `line`'s replacement more than
 * its own. Both crossed by SWAP_MARGIN: the look-alike's replacement, the
 * new line it went to, and the look-alike's old line. Crossed one way
 * only, by less, with more than one look-alike, between generic lines, or
 * with only one of the two keeping what told it apart: "unknown"; a far
 * look-alike counts only when it swapped cleanly (one that didn't is
 * passed over). null: nothing crossed, or both kept their key and only
 * values swapped: it stayed. A window of WIDE_SWAP_LINES each way: no whole-file work.
 */
function swappedWith(
	hunk: MapHunk,
	line: number,
	local: { line: number; score: number },
	diffs: TraceDiffs,
): { line: number; other: number } | "unknown" | null {
	const own = read(diffs.oldLineText, line);
	const mine = read(diffs.newLineText, local.line);
	if (own === null || mine === null) return null;
	const memo = memoOf(diffs);
	const run = runOf(hunk, diffs, memo);
	const index = memo.index;
	let found: { line: number; other: number } | null = null;
	let unsure = false;
	// A run joins hunks at most REGION_GAP old lines apart.
	const reach = REGION_GAP + 1;
	const near = (n: number) => {
		if (Math.abs(n - line) <= TUNING.contextLines) return true;
		if (Math.abs(n - line) > reach) return false;
		const i = index?.get(diffs.bd.hunkRemovingOld(n) as MapHunk);
		return i !== undefined && i >= run.first && i <= run.last;
	};
	const candidates: number[] = [];
	for (let n = Math.max(1, line - reach); n <= line + reach; n++) {
		if (near(n)) candidates.push(n);
	}
	// Further apart, lines told apart only by a number (a status code, a
	// timeout) are look-alikes by chance more often than swapped, and a
	// block's header renamed (a test's title, a `case` label fixed onto
	// its body) leaves the block where it was: no evidence either way, so
	// the edit in place stands.
	const far = new Set(
		opensBlock(line, own, diffs)
			? []
			: sameBlock(line, own, diffs).filter((n) => {
					if (near(n)) return false;
					const other = read(diffs.oldLineText, n);
					return (
						other !== null &&
						!onlyNumbersApart(own, other) &&
						!opensBlock(n, other, diffs)
					);
				}),
	);
	for (const n of [...candidates, ...far]) {
		if (n === line) continue;
		const theirs = diffs.bd.hunkRemovingOld(n);
		if (!theirs || theirs === hunk) continue;
		const other = read(diffs.oldLineText, n);
		if (other === null || !HAS_WORD.test(other)) continue;
		const p = localPartner(theirs, n, diffs);
		if (p === null || p === "unknown" || p.line === local.line) continue;
		const their = read(diffs.newLineText, p.line);
		if (their === null) continue;
		const ahead = lineSimilarity(own, their) - local.score;
		const back = lineSimilarity(other, mine) - p.score;
		if (ahead <= EPS && back <= EPS) continue;
		// Each kept what told it from the other (its key, its subject): the
		// values swapped, the lines stayed. Only one did: can't tell.
		const keptMine =
			keepsOwn(own, other, mine, their) || keepsLead(own, other, mine);
		const keptTheirs =
			keepsOwn(other, own, their, mine) || keepsLead(other, own, their);
		if (keptMine && keptTheirs) continue;
		const clean =
			!keptMine &&
			!keptTheirs &&
			// Generic lines (`return err`, `return nil`): too little text
			// to say they moved.
			Math.min(alnum(own), alnum(other)) >= SWAP_MIN_ALNUM &&
			ahead >= SWAP_MARGIN - EPS &&
			back >= SWAP_MARGIN - EPS;
		// Further apart, only a clean swap counts: a weak or one-way
		// crossing there is as often a chain of edits under one subject
		// (`"pending"`→`"active"`, then `"active"`→`"archived"`), so the
		// edit in place stands and nothing far away ever unplaces a thread
		// (the owner's call, CAR-294).
		if (far.has(n) && !clean) continue;
		if (found === null && clean) {
			found = { line: p.line, other: n };
		} else {
			unsure = true;
		}
	}
	if (unsure) return "unknown";
	return found;
}

/**
 * Whether `line` was edited in place, onto `partner`: every line with a
 * word within TUNING.contextLines of it either stayed (git kept it) or has
 * a partner in a hunk's pairing (its own, joined, or the neighbour's own),
 * landing on the same side of
 * `partner` and within as many lines of it; and there is one. Its partner
 * nearby then carries it, whatever looks like it elsewhere: a line copied
 * into new code and edited at home, a version bumped, an assertion
 * changed, never jump to the copy.
 */
function anchored(
	hunk: MapHunk,
	line: number,
	partner: number,
	diffs: TraceDiffs,
): boolean {
	const regions = regionsOf(hunk, diffs).filter(
		(r): r is Exclude<Region, "unknown"> => r !== "unknown",
	);
	if (regions.length === 0) return false;
	/**
	 * A removed neighbour's partner: in this hunk's pairing or the joined
	 * one's, else in its own hunk's (a table edited row by row is a run of
	 * small hunks, too large to pair joined).
	 */
	const pairedOf = (n: number): number | null => {
		const theirs = diffs.bd.hunkRemovingOld(n);
		const own =
			theirs && theirs !== hunk ? regionsOf(theirs, diffs)[0] : undefined;
		for (const region of [
			...regions,
			...(own && own !== "unknown" ? [own] : []),
		]) {
			const at = region.oldLines.indexOf(n);
			const j = at === -1 ? undefined : region.partner.get(at);
			if (j !== undefined) return region.newLines[j] ?? null;
		}
		return null;
	};
	const k = TUNING.contextLines;
	let any = false;
	for (let i = -k; i <= k; i++) {
		const n = line + i;
		if (i === 0 || n < 1) continue;
		const t = read(diffs.oldLineText, n);
		if (t === null || !HAS_WORD.test(t)) continue;
		any = true;
		const image = diffs.bd.oldToNew(n) ?? pairedOf(n);
		if (image === null) return false;
		const d = image - partner;
		if (Math.sign(d) !== Math.sign(i) || Math.abs(d) > k) return false;
	}
	return any;
}

/** A partner found nearby, its likeness, and the new lines searched. */
type Local =
	| {
			line: number;
			score: number;
			from: number;
			to: number;
			/** Found only in the region joined across kept lines, not its own hunk. */
			wide?: true;
	  }
	| null
	| "unknown";

/**
 * The replacing line nearby that carries old line `line`: its partner in
 * the similarity pairing of the hunk's old and new lines (whitespace
 * doesn't count, so a re-indented line is its own partner), or of the hunk
 * with its joined neighbours when that partner is closer ("unknown" when
 * another line there is as close); else the line it most resembles
 * between its neighbours' partners at SHARE_MIN_SIMILARITY or more. null:
 * nothing replacing it resembles it; "unknown": it can't be told (a
 * pairing too large, a text missing, a line past the pairing's length
 * cut, a line without a word).
 */
function localPartner(hunk: MapHunk, line: number, diffs: TraceDiffs): Local {
	const regions = regionsOf(hunk, diffs);
	// Nothing at all replaced it: deleted, whatever its text (unless a
	// boundary cut it off from code added beside it: can't tell).
	if (regions.every((r) => r !== "unknown" && r.newLines.length === 0)) {
		return cutOff(hunk, line, diffs) ? "unknown" : null;
	}
	// A line without a word (a `}`, a blank line) is like every other one:
	// its likeness says nothing about where it went, nor whether it did.
	const own = read(diffs.oldLineText, line);
	if (own === null || !HAS_WORD.test(own)) return "unknown";
	let widest: Exclude<Region, "unknown"> | null = null;
	let best: { line: number; score: number; wide?: true } | null = null;
	let twins = false;
	regions.forEach((region, i) => {
		if (region === "unknown") return;
		widest = region;
		const k = region.oldLines.indexOf(line);
		const partner = region.partner.get(k);
		if (partner === undefined) return;
		const score = scoreIn(region, k, partner);
		// Nearest first: a wider region wins only with a closer likeness,
		// and only when its partner is the one line there that close.
		if (best && score <= best.score) return;
		if (i > 0) {
			for (let j = 0; j < region.adds.length; j++) {
				if (j !== partner && scoreIn(region, k, j) >= score - EPS) {
					twins = true;
					return;
				}
			}
		}
		best = {
			line: region.newLines[partner] as number,
			score,
			...(i > 0 ? { wide: true as const } : {}),
		};
	});
	const span = widest as Exclude<Region, "unknown"> | null;
	const from = span?.newLines[0] ?? 0;
	const to = span?.newLines.at(-1) ?? -1;
	const found = best as { line: number; score: number; wide?: true } | null;
	if (found) return { ...found, from, to };
	// Two lines as like it, past its own hunk: which one carries it can't
	// be told.
	if (twins) return "unknown";
	const shared = span ? sharedIn(span, line) : null;
	if (shared !== null && typeof shared === "object") {
		return { ...shared, from, to };
	}
	if (shared !== null) return shared;
	// No likeness here, but a pairing that couldn't be made might have one.
	if (regions.includes("unknown")) return "unknown";
	return cutOff(hunk, line, diffs) ? "unknown" : null;
}

/**
 * Whether old line `line`, with no partner in its hunk's pairing (null; or
 * "unknown", for a run's line only, CAR-522), still has an edited version
 * there other than `image`: an added line of its own hunk, at least
 * PAIR_MIN_SIMILARITY alike, that no removed line pairs with, neither in
 * the hunk alone nor in its joined run (one paired there is another
 * hunk's line). The pairing keeps order, so a
 * block moved up past a line edited in place leaves that line's partner
 * behind it, unpaired (CAR-431).
 *
 * For moved.ts's `stays` only; it never places `line` itself. Not one-way:
 * a line that stays leaves a moved run (`carries`'s `gone`) without it, so
 * fewer runs carry (the CAR-431 case: a copy no longer takes the deleted
 * neighbour), but it also leaves the lines a pure deletion's run must carry
 * (`needed`), so a copy of the hunk's other lines can carry them (as it
 * does when the edit is in order). Either way the tracer's own answer
 * follows: the move claimed or not, a partner nearby, a swap, the contest.
 * The swap's `elsewhere()` reads a move through `gone` only, as
 * claimedByMove does; its case isn't pinned by a test of its own.
 */
function editedOutOfOrder(
	hunk: MapHunk,
	line: number,
	image: number,
	diffs: TraceDiffs,
): boolean {
	const regions = regionsOf(hunk, diffs);
	const own = regions[0];
	if (!own || own === "unknown") return false;
	const k = own.oldLines.indexOf(line);
	if (k === -1) return false;
	const paired = (n: number) =>
		regions.some((r) => {
			if (r === "unknown") return false;
			r.pairedNew ??= new Set(
				[...r.partner.values()].map((j) => r.newLines[j] as number),
			);
			return r.pairedNew.has(n);
		});
	for (let j = 0; j < own.adds.length; j++) {
		const n = own.newLines[j] as number;
		if (n === image || paired(n)) continue;
		if (scoreIn(own, k, j) >= PAIR_MIN_SIMILARITY) return true;
	}
	return false;
}

/**
 * Most old lines a block (`blockAround`) may span, and most hunks in it
 * `editedInBlock` reads: past either, nothing is read (the check before
 * CAR-563), so a file-long block (a YAML document under one key) costs no
 * more than a function does.
 */
const BLOCK_MAX_LINES = 400;
const BLOCK_MAX_HUNKS = 40;

/** An added line `editedInBlock` may read as an edited version. */
interface BlockAdd {
	line: number;
	hunk: MapHunk;
	region: Exclude<Region, "unknown">;
	j: number;
}

/**
 * Per `bd` mapper, `editedInBlock`'s work, so a thread on a long function
 * reads each block once, not once per line of every run (CAR-563).
 */
interface Blocks {
	/** Old line (with a word) to its block's opener; null: no block. */
	opener: Map<number, number | null>;
	/** Opener to its block's last line; null: longer than BLOCK_MAX_LINES. */
	end: Map<number, number | null>;
	/** `${opener}:${indent}` to the block's added lines at that indent. */
	adds: Map<string, BlockAdd[] | null>;
	/** Old line to the added lines in other hunks of its block alike to it. */
	alike: Map<number, number[]>;
}

function blocksOf(diffs: TraceDiffs): Blocks {
	const memo = memoOf(diffs);
	memo.blocks ??= {
		opener: new Map(),
		end: new Map(),
		adds: new Map(),
		alike: new Map(),
	};
	return memo.blocks;
}

/**
 * The opener of old line `line`'s innermost block, by indentation alone:
 * the nearest line above it with a word and less indent (`func f() {`,
 * `def f():`, `if x {`). null: the line is at the left margin, the opener
 * is more than BLOCK_MAX_LINES above, or a text can't be read. A line
 * with a word at the left margin inside a block (a C preprocessor line, an
 * unindented comment) ends the block there: a smaller block, read as
 * before CAR-563. Siblings passed on the way (lines with a word at the
 * same indent) share the opener: each is walked past once.
 */
function openerOf(
	line: number,
	depth: number,
	diffs: TraceDiffs,
	b: Blocks,
): number | null {
	const known = b.opener.get(line);
	if (known !== undefined) return known;
	const siblings: number[] = [];
	let open: number | null = null;
	let capped = false;
	for (let n = line - 1; ; n--) {
		if (n < 1) break;
		if (line - n > BLOCK_MAX_LINES) {
			capped = true;
			break;
		}
		const t = read(diffs.oldLineText, n);
		if (t === null) break;
		if (!HAS_WORD.test(t)) continue;
		const d = indentOf(t);
		if (d < depth) {
			open = n;
			break;
		}
		if (d !== depth) continue;
		const sibling = b.opener.get(n);
		if (sibling !== undefined) {
			// A sibling's opener past the cap from here: none for this line.
			open =
				sibling !== null && line - sibling > BLOCK_MAX_LINES ? null : sibling;
			capped = sibling !== null && open === null;
			break;
		}
		siblings.push(n);
	}
	b.opener.set(line, open);
	// Capped, a sibling nearer the opener may still reach it: left to walk.
	if (!capped) for (const s of siblings) b.opener.set(s, open);
	return open;
}

/**
 * The last line of the block opened at old line `open`: the line before
 * the next line with a word at the opener's indent or less (a `}` has no
 * word, so a closer stays in), trailing blank lines left out. null: the
 * block is longer than BLOCK_MAX_LINES. Braces aren't read, so a language
 * without them (Python, YAML) reads the same.
 */
function endOf(open: number, diffs: TraceDiffs, b: Blocks): number | null {
	const known = b.end.get(open);
	if (known !== undefined) return known;
	const top = indentOf(read(diffs.oldLineText, open) ?? "");
	let end: number | null = null;
	for (let n = open + 1; n - open <= BLOCK_MAX_LINES; n++) {
		const t = read(diffs.oldLineText, n);
		// The file's end.
		if (t === null || (HAS_WORD.test(t) && indentOf(t) <= top)) {
			end = n - 1;
			break;
		}
	}
	while (end !== null && end > open) {
		if ((read(diffs.oldLineText, end) ?? "").trim() !== "") break;
		end--;
	}
	b.end.set(open, end);
	return end;
}

/**
 * The added lines at `indent` in the hunks starting inside the block from
 * `open` to `end` (an insertion after its opener up to its last line),
 * that no removed line pairs with in their hunk's pairings. null: more
 * than BLOCK_MAX_HUNKS hunks (nothing read).
 */
function blockAdds(
	open: number,
	end: number,
	indent: number,
	diffs: TraceDiffs,
	b: Blocks,
): BlockAdd[] | null {
	const key = `${open}:${indent}`;
	const known = b.adds.get(key);
	if (known !== undefined) return known;
	const all = diffs.bd.hunks;
	const starts = (h: MapHunk) =>
		h.oldCount > 0
			? h.oldStart > open && h.oldStart <= end
			: h.oldStart >= open && h.oldStart <= end;
	// The first hunk starting inside: hunks are in order.
	let lo = 0;
	let hi = all.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((all[mid] as MapHunk).oldStart < open) lo = mid + 1;
		else hi = mid;
	}
	const inside: MapHunk[] = [];
	for (let k = lo; k < all.length; k++) {
		const h = all[k] as MapHunk;
		if (h.oldStart > end) break;
		if (starts(h)) inside.push(h);
	}
	let out: BlockAdd[] | null = null;
	if (inside.length <= BLOCK_MAX_HUNKS) {
		out = [];
		for (const h of inside) {
			const regions = regionsOf(h, diffs);
			const region = regions[0];
			if (!region || region === "unknown") continue;
			const paired = (n: number) =>
				regions.some((r) => {
					if (r === "unknown") return false;
					r.pairedNew ??= new Set(
						[...r.partner.values()].map((j) => r.newLines[j] as number),
					);
					return r.pairedNew.has(n);
				});
			for (let j = 0; j < region.adds.length; j++) {
				const n = region.newLines[j] as number;
				if (indentOf(region.adds[j] as string) !== indent || paired(n)) {
					continue;
				}
				out.push({ line: n, hunk: h, region, j });
			}
		}
	}
	b.adds.set(key, out);
	return out;
}

/**
 * Whether old line `line`, removed by `hunk`, has an edited version in
 * another hunk of its innermost block (`openerOf`, `endOf`) other than
 * `image`: an added line at the line's own indent (in the block itself,
 * not a block nested in it: a field moved out of a class isn't kept by a
 * like parameter added to one of its methods), at least
 * PAIR_MIN_SIMILARITY alike, that no removed line pairs with in that
 * hunk's pairings (`blockAdds`). The `editedOutOfOrder` check for a line
 * moved within its function past kept lines, so git put its edited
 * version in a hunk of its own (CAR-563). Found once per line (`Blocks`).
 *
 * For moved.ts's `stays` only, and there only against a move (an image,
 * never -1): it never lets a pure deletion's run carry fewer lines. In
 * `carries` it only leaves a run without the line, so fewer runs carry: a
 * copy elsewhere no longer carries its neighbour away. Not one-way past
 * that: the run it drops is the one away from the edit (the run whose
 * image is the edit keeps the line), so where that run tied with one
 * inside the block (`bestRun`'s "ambiguous", a move claiming a partner, a
 * contest), the one inside the block now wins and the thread is placed
 * on it. Measured on the move property's draws (CAR-563 review): about 7
 * threads newly placed per 1,000 draws and 2 newly unplaced, none on a
 * wrong line in 40,000.
 */
function editedInBlock(
	hunk: MapHunk,
	line: number,
	image: number,
	diffs: TraceDiffs,
): boolean {
	const b = blocksOf(diffs);
	let alike = b.alike.get(line);
	if (alike === undefined) {
		alike = findAlikeInBlock(hunk, line, diffs, b);
		b.alike.set(line, alike);
	}
	return alike.some((n) => n !== image);
}

function findAlikeInBlock(
	hunk: MapHunk,
	line: number,
	diffs: TraceDiffs,
	b: Blocks,
): number[] {
	const own = read(diffs.oldLineText, line);
	if (own === null || !HAS_WORD.test(own)) return [];
	const indent = indentOf(own);
	if (indent === 0) return [];
	const open = openerOf(line, indent, diffs, b);
	if (open === null) return [];
	const end = endOf(open, diffs, b);
	if (end === null || end < line) return [];
	const adds = blockAdds(open, end, indent, diffs, b);
	if (adds === null) return [];
	const out: number[] = [];
	for (const a of adds) {
		if (a.hunk === hunk) continue;
		a.region.scorer ??= similarityTo(a.region.adds);
		if (a.region.scorer(own, a.j) >= PAIR_MIN_SIMILARITY) out.push(a.line);
	}
	return out;
}

/**
 * Whether `line`, finding nothing alike, may have gone past a boundary its
 * hunk's run was cut at (Run.blocked), into code added there: then not
 * "deleted" but can't tell, when its text says something on its own
 * (moved.ts `tellingLine`; a generic `t.Parallel()` stays deleted).
 */
function cutOff(hunk: MapHunk, line: number, diffs: TraceDiffs): boolean {
	return (
		runOf(hunk, diffs, memoOf(diffs)).blocked &&
		diffs.newLineText !== undefined &&
		tellingLine(line, diffs)
	);
}

/** SHARE_MIN_SIMILARITY's step: the unpaired line's likeliest replacement. */
function sharedIn(
	region: Exclude<Region, "unknown">,
	line: number,
): { line: number; score: number } | "unknown" | null {
	if (region.newLines.length === 0) return null;
	const k = region.oldLines.indexOf(line);
	// A line the pairing can't score never pairs: that says nothing about
	// whether it survived.
	if ((region.dels[k] ?? "").length >= WORD_DIFF_MAX) return "unknown";
	let lo = 0;
	let hi = region.adds.length - 1;
	for (const [d, a] of region.partner) {
		if (d < k && a > lo) lo = a;
		if (d > k && a < hi) hi = a;
	}
	// A line another old line pairs with exactly was not merged into: it is
	// that line, as it was.
	const taken = new Set<number>();
	for (const [d, a] of region.partner) {
		if (d !== k && scoreIn(region, d, a) >= 1 - EPS) taken.add(a);
	}
	let best = -1;
	let score = SHARE_MIN_SIMILARITY;
	for (let j = lo; j <= hi; j++) {
		if (taken.has(j)) continue;
		const s = scoreIn(region, k, j);
		if (s > score || (s === score && best === -1)) {
			best = j;
			score = s;
		}
	}
	const at = region.newLines[best];
	return best === -1 || at === undefined ? null : { line: at, score };
}

function traceLeft(pos: Position, diffs: TraceDiffs): Placement {
	const { ac, cd } = diffs;
	const mapped = ac.oldToNew(pos.line);
	if (mapped === null) {
		return {
			kind: "unplaced",
			reason: "base-changed",
			nearest: nearestAbove(ac, pos.line, "LEFT"),
		};
	}
	const kept = cd.oldToNew(mapped);
	return kept === null
		? { kind: "placed", side: "LEFT", line: mapped }
		: { kind: "placed", side: "RIGHT", line: kept, became: "context" };
}

/** A line below 1 or, when the new file's lengths are known, past the end. */
function outside(placement: Placement, diffs: TraceDiffs): boolean {
	if (placement.kind === "unplaced") return false;
	const count = diffs.newLineCount?.[placement.side];
	return count !== undefined && placement.line > count;
}

export function tracePosition(pos: Position, diffs: TraceDiffs): Placement {
	if (!Number.isInteger(pos.line) || pos.line < 1) return OUTSIDE;
	const placement =
		pos.side === "LEFT" ? traceLeft(pos, diffs) : traceRight(pos, diffs);
	return outside(placement, diffs) ? OUTSIDE : placement;
}

/**
 * The first line from `from` towards `to` (one side, inclusive) that
 * places, marked changed (the range lost its end there), with the text
 * `from` had; null when none does.
 */
function inward(
	from: Position,
	to: Position,
	diffs: TraceDiffs,
): Placement | null {
	const step = to.line > from.line ? 1 : -1;
	for (
		let n = from.line + step;
		step > 0 ? n <= to.line : n >= to.line;
		n += step
	) {
		const p = tracePosition({ side: from.side, line: n }, diffs);
		if (p.kind !== "unplaced") {
			return {
				kind: "changed",
				side: p.side,
				line: p.line,
				oldText: diffs.oldLineText?.(from) ?? null,
				...(p.kind === "changed" && p.moved ? { moved: true as const } : {}),
			};
		}
	}
	return null;
}

/**
 * When a range has a line with a word and none of those places, the last
 * one's unplaced placement; else null (one places, or none has a word).
 */
function wordsGone(
	start: Position,
	end: Position,
	diffs: TraceDiffs,
): Placement | null {
	let gone: Placement | null = null;
	for (let n = start.line; n <= end.line; n++) {
		const t = diffs.oldLineText?.({ side: start.side, line: n });
		if (t === null || t === undefined) return null;
		if (!HAS_WORD.test(t)) continue;
		const p = tracePosition({ side: start.side, line: n }, diffs);
		if (p.kind !== "unplaced") return null;
		gone = p;
	}
	return gone;
}

/**
 * A range split by a move (one-side): the first and last placement of the
 * part, moved or stayed, with more of its lines with a word (`movedWins`
 * on a tie); null when it can't be read.
 */
function majority(
	start: Position,
	end: Position,
	diffs: TraceDiffs,
	movedWins: boolean,
): [Placement, Placement] | null {
	if (start.side !== end.side) return null;
	const parts: { moved: Placement[]; stayed: Placement[] } = {
		moved: [],
		stayed: [],
	};
	for (let n = start.line; n <= end.line; n++) {
		const t = diffs.oldLineText?.({ side: start.side, line: n });
		if (t === null || t === undefined) return null;
		if (!HAS_WORD.test(t)) continue;
		const p = tracePosition({ side: start.side, line: n }, diffs);
		if (p.kind === "unplaced") continue;
		(p.kind === "changed" && p.moved ? parts.moved : parts.stayed).push(p);
	}
	const { moved, stayed } = parts;
	const part =
		moved.length > stayed.length ||
		(moved.length === stayed.length && movedWins)
			? moved
			: stayed;
	const a = part[0];
	const b = part.at(-1);
	if (!a || !b) return null;
	// Its lines crossed (a swap): the part collapses onto its last line, as
	// a range whose end precedes its start does. (Both are placed: the
	// `kind` checks only satisfy the type checker.)
	const crossed =
		a.kind !== "unplaced" &&
		b.kind !== "unplaced" &&
		a.side === b.side &&
		b.line < a.line;
	return crossed ? [b, b] : [a, b];
}

/**
 * Both ends of a range. An end that doesn't place, on a one-side range,
 * moves inwards to the nearest line of the range that does (marked
 * changed): a range maps to the span its surviving lines landed on. When
 * the traced end precedes the start on the same side, or the start landed
 * on the new side and the end on the old one, the range collapses: both
 * ends are the end line, marked changed. A range split by a move follows
 * the part holding more of its lines (`majority`); when that part's lines
 * crossed, it collapses onto the part's last line.
 */
export function traceRange(
	start: Position,
	end: Position,
	diffs: TraceDiffs,
): { start: Placement; end: Placement; collapsed: boolean } {
	let first = tracePosition(start, diffs);
	let last = tracePosition(end, diffs);
	if (start.side === end.side && start.line < end.line) {
		const lost = first.kind === "unplaced";
		if (lost) first = inward(start, end, diffs) ?? first;
		// When no line from the start on placed, none from the end does.
		if (last.kind === "unplaced" && !(lost && first.kind === "unplaced")) {
			last = inward(end, start, diffs) ?? last;
		}
		// Its statements all gone, a range doesn't live on in a `}` or a
		// blank line that stayed: those say nothing about where it went.
		const gone = start.side === "RIGHT" ? wordsGone(start, end, diffs) : null;
		if (gone) return { start: gone, end: gone, collapsed: false };
	}
	const moved = (p: Placement) => p.kind === "changed" && p.moved === true;
	// One end moved with its block and the other didn't: the span between
	// them is no range of the thread's. It follows the part holding more of
	// its lines with a word (the end's part on a tie), each end as traced.
	if (
		first.kind !== "unplaced" &&
		last.kind !== "unplaced" &&
		moved(first) !== moved(last)
	) {
		const part = majority(start, end, diffs, moved(last));
		if (part) return { start: part[0], end: part[1], collapsed: true };
		const collapsed: Placement = {
			kind: "changed",
			side: last.side,
			line: last.line,
			oldText: diffs.oldLineText?.(end) ?? null,
			...(moved(last) ? { moved: true as const } : {}),
		};
		return { start: collapsed, end: collapsed, collapsed: true };
	}
	if (
		first.kind !== "unplaced" &&
		last.kind !== "unplaced" &&
		((first.side === last.side && last.line < first.line) ||
			// A new-side start can't precede an old-side end.
			(first.side === "RIGHT" && last.side === "LEFT"))
	) {
		const collapsed: Placement = {
			kind: "changed",
			side: last.side,
			line: last.line,
			oldText: diffs.oldLineText?.(end) ?? null,
		};
		return { start: collapsed, end: collapsed, collapsed: true };
	}
	return { start: first, end: last, collapsed: false };
}

/**
 * The span's text, re-found in the new line: its new columns when it occurs
 * exactly once there, else null (the caller falls back to whole lines).
 */
export function traceSpan(
	span: { startCol: number; endCol: number },
	oldLineText: string,
	newLineText: string,
): { startCol: number; endCol: number } | null {
	if (span.endCol <= span.startCol) return null;
	const text = oldLineText.slice(span.startCol, span.endCol);
	if (text === "") return null;
	const at = newLineText.indexOf(text);
	if (at === -1 || newLineText.indexOf(text, at + 1) !== -1) return null;
	return { startCol: at, endCol: at + text.length };
}
