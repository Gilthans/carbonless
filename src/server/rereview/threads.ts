/**
 * Thread placement on the server: for each unresolved thread, its own
 * snapshot `(Bx, Hx)` (ThreadCodeSource, as its code pane finds it), the
 * three diffs of its file into a target snapshot (`ac` = Bx → B2, `bd` =
 * Hx → H2 with git's rename pairs, `cd` = the target's own clusters), the
 * thread's own diff (Bx → Hx, for `reverted`) and the texts the tracer
 * reads; then the pure `placeThread` (src/shared/rereview/placement.ts).
 * Everything git answers is keyed by OIDs, so it is cached for the
 * session; only the reviewer's stored placements are read each time.
 */

import type { AgentSpanAnchor } from "../../shared/agent.js";
import {
	effectiveMove,
	type MoveChoice,
	type MovedInfo,
	type PlacedWithMove,
	placeWithMoves,
	type ThreadMove,
} from "../../shared/rereview/moves.js";
import { hunkOldRows, oldSideShift } from "../../shared/rereview/oldSide.js";
import {
	placeThread,
	type ThreadInput,
	type ThreadPlacement,
	validAnchor,
} from "../../shared/rereview/placement.js";
import {
	createLineMapper,
	IDENTITY,
	type LineMapper,
	type Position,
} from "../../shared/tracer/index.js";
import type {
	CodeAnchor,
	DiffSide,
	ReviewThread,
	Snapshot,
	ThreadAnchorRef,
} from "../../shared/types.js";
import { readObject } from "../catFile.js";
import { touchesOldSide } from "../codeWindow.js";
import { fileText } from "../diff/snapshot.js";
import type { DiffBase, ThreadCodeSource } from "../threadCode.js";
import { type DiffEntry, diffMap, linesMapper, NONE } from "./engine.js";

/** A placement the reviewer asked for that doesn't fit the patch set (400). */
export class InvalidPlacementError extends Error {}

/** A move of a thread the reviewer doesn't have (404). */
export class UnknownMoveThreadError extends Error {}

/** An undo of a move that isn't live (409): nothing changes. */
export class DeadMoveError extends Error {}

/** A move of a thread that already has MAX_MOVES_PER_THREAD live moves (409). */
export class MoveCapError extends Error {}

export interface PlacedThread {
	id: string;
	placement: ThreadPlacement;
	/** The reviewer's move it stands on (CAR-139). */
	moved?: MovedInfo;
}

/**
 * The reviewer's `thread-placed` events (their progress ref) read as moves
 * of GitHub threads (CAR-139), on their patch set's snapshot (pinned by
 * `patchsets/<n>` and `-base`); one naming an unknown patch set is
 * dropped. Nothing is written: they stay as they are.
 */
export function legacyMoves(progress: {
	patchsets: readonly { number: number; mergeBase: string; head: string }[];
	placed: readonly {
		id: string;
		ts: number;
		by: string;
		thread: string;
		patchset: number;
		anchor: ThreadAnchorRef;
		engine: number;
	}[];
}): ThreadMove[] {
	const out: ThreadMove[] = [];
	for (const e of progress.placed) {
		if (e.by !== "human") continue;
		const ps = progress.patchsets.find((p) => p.number === e.patchset);
		if (!ps) continue;
		out.push({
			id: e.id,
			ts: e.ts,
			thread: { source: "github", id: e.thread },
			on: { base: ps.mergeBase, head: ps.head, patchset: ps.number },
			anchor: e.anchor,
			engine: e.engine,
		});
	}
	return out;
}

/**
 * What the tracer reads of a thread: a review thread, or an agent thread
 * seen the same way (agentTraceable).
 */
export type TraceableThread = Pick<
	ReviewThread,
	"id" | "path" | "commit" | "anchor" | "createdAt"
> & {
	unavailable?: ReviewThread["unavailable"];
	resolved?: boolean;
	/** GitHub's line on `currentHead` (review threads only). */
	currentLine?: ReviewThread["currentLine"];
	/** The PR's head in the same GitHub answer as `currentLine`. */
	currentHead?: string;
	/** GitHub marks it outdated (review threads only). */
	outdated?: boolean;
	/**
	 * The snapshot to trace from instead of the one its commit's code
	 * pane finds (a move's, CAR-139): its base and head as given.
	 */
	ends?: { base: string; head: string };
	/**
	 * GitHub's diff hunk of its opening comment ("" when GitHub gave
	 * none; null when it couldn't be read): which old side its LEFT lines
	 * count on (CAR-8). Review threads only; without it, a thread is
	 * traced from its merge base.
	 */
	hunk?: () => Promise<string | null>;
	/**
	 * Whether the PR's base was changed (GitHub's base-change events, a
	 * retarget) after the comment: the base branch as it stood then is
	 * then not what the commenter's old side counted on (CAR-8).
	 */
	retargetedSince?: () => Promise<boolean>;
};

/**
 * The threads placement covers: those still on GitHub, with an id.
 * Resolved ones too (owner, 2026-11-08): an unplaced resolved thread
 * shows as one quiet line, never vanishing, and one resolved on the page
 * keeps its place.
 */
export const placeable = <T extends TraceableThread>(threads: readonly T[]) =>
	threads.filter((t) => t.id !== "" && t.unavailable !== "deleted");

/** What placeAgentThreads reads of an agent thread (its stored fold). */
export interface AgentAsked {
	id: string;
	anchor: AgentSpanAnchor;
	at: string;
}

/** An agent thread as the tracer reads it: asked on its anchor's commit. */
function agentTraceable(t: AgentAsked): TraceableThread {
	const a = t.anchor;
	return {
		id: t.id,
		path: a.path,
		commit: a.commit,
		createdAt: t.at,
		anchor:
			a.subject === "line"
				? {
						path: a.path,
						commit: a.commit,
						side: a.side,
						line: a.line,
						startSide: a.startSide,
						startLine: a.startLine,
						at: t.at,
					}
				: null,
	};
}

/**
 * The reviewer's agent threads placed into `target` by the same tracer as
 * review threads, with the reviewer's moves laid over (`movesOf`, by
 * thread id; ThreadPlacer.placeMoved). Each is traced on its own, so one
 * whose tracing fails is left out, never the rest: the page then shows it
 * where it was asked (on an earlier head, its file's lead, outdated),
 * never nowhere. A thread conversation (a `thread` anchor) is never
 * traced: it goes where its GitHub thread goes (AgentHost.asked() gives
 * an orphan its span anchor).
 */
export async function placeAgentThreads(
	placer: ThreadPlacer,
	target: Snapshot,
	threads: readonly AgentAsked[],
	base: DiffBase,
	movesOf: (id: string) => readonly ThreadMove[] | undefined = () => undefined,
	visible: (m: ThreadMove) => boolean = () => true,
): Promise<PlacedThread[]> {
	const spans = threads.filter((t) => t.anchor.subject !== "thread");
	const placed = await Promise.all(
		spans.map(async (t) => {
			try {
				const inputs = await placer.inputs(target, [agentTraceable(t)], base);
				return await placer.placeMoved(target, inputs, movesOf, base, visible);
			} catch {
				return [];
			}
		}),
	);
	return placed.flat();
}

/**
 * A moved thread as the tracer reads it: on the move's lines, traced from
 * the move's own snapshot (never from GitHub's line).
 */
function movedTraceable(id: string, m: ThreadMove): TraceableThread {
	const at = new Date(m.ts).toISOString();
	return {
		id,
		path: m.anchor.path,
		commit: m.on.head,
		createdAt: at,
		anchor: {
			path: m.anchor.path,
			commit: m.on.head,
			side: m.anchor.side,
			line: m.anchor.line,
			startSide: m.anchor.startSide,
			startLine: m.anchor.startLine,
			at,
		},
		ends: { base: m.on.base, head: m.on.head },
	};
}

const EMPTY = Buffer.alloc(0);

/**
 * A thread still waiting for what places it (an old-side thread for its
 * GitHub hunk, CAR-8): placed as `pending` until its own input replaces
 * it. The reviewer's moves still win over it (placeWithMoves).
 */
export function waitingInput(
	target: Snapshot,
	t: TraceableThread,
): ThreadInput {
	return { ...standIn(target, t), pending: true };
}

/**
 * A thread whose trace failed (git couldn't give what it needs): a final
 * answer, `untraced` under its file, never a spinner left for good.
 */
export function failedInput(target: Snapshot, t: TraceableThread): ThreadInput {
	return { ...standIn(target, t), untraced: "untraced" };
}

/** A thread's input with nothing traced: under its file, by its path now (through a rename). */
function standIn(target: Snapshot, t: TraceableThread): ThreadInput {
	const renamed = target.files.find((f) => f.oldPath === t.path)?.path;
	return {
		id: t.id,
		path: t.path,
		anchor: t.anchor && {
			side: t.anchor.side,
			line: t.anchor.line,
			startSide: t.anchor.startSide,
			startLine: t.anchor.startLine,
		},
		diffs: null,
		newPath: renamed ?? t.path,
		inComparison: target.files.some(
			(f) => f.path === t.path || f.oldPath === t.path,
		),
	};
}

/** A thread's range as the tracer reads it, or a stand-in for a file comment. */
function anchorOf(t: TraceableThread): CodeAnchor {
	return (
		t.anchor ?? {
			path: t.path,
			commit: t.commit,
			side: "RIGHT",
			line: 1,
			startSide: "RIGHT",
			startLine: 1,
			at: t.createdAt,
		}
	);
}

/** What a thread is traced from: its own snapshot, or GitHub's line now. */
interface Source {
	/**
	 * Never traced (CAR-8): no old side matches GitHub's hunk
	 * ("base-unknown"), or the hunk couldn't be read ("check-failed").
	 */
	lost?: "base-unknown" | "check-failed";
	/** Traced from the base then, nothing to check it by (CAR-8). */
	unchecked?: true;
	/** The range traced; null for a file comment. */
	anchor: CodeAnchor | null;
	ends: { base: string; head: string };
	source?: "github";
}

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Where GitHub puts a thread now, as an anchor on `currentHead`, the PR's
 * head in the same answer as its line: its current line, new side only
 * (one line: GitHub's current start line isn't kept); a file comment's
 * stand-in line, which only follows its file. Null when GitHub gives no
 * head, no line (outdated, or as of a cutoff), or an old-side one: GitHub
 * numbers that against its own merge base, which can differ from ours
 * (a base merged in since). `at`: when GitHub said so.
 */
function githubAnchor(t: TraceableThread, at: string): CodeAnchor | null {
	const head = t.currentHead;
	if (typeof head !== "string" || !OID.test(head)) return null;
	if (!t.anchor) return { ...anchorOf(t), commit: head, at };
	const line = t.currentLine;
	if (typeof line !== "number" || !Number.isInteger(line) || line < 1) {
		return null;
	}
	if (t.anchor.side !== "RIGHT") return null;
	return {
		path: t.path,
		commit: head,
		side: "RIGHT",
		line,
		startSide: "RIGHT",
		startLine: line,
		at,
	};
}

/** The entry of a diff that a path at its old side became, and its new path. */
function entryFrom(
	map: Map<string, DiffEntry>,
	path: string,
): { path: string; entry: DiffEntry } | null {
	for (const [key, entry] of map) {
		if (entry.oldPath === path) return { path: key, entry };
	}
	const entry = map.get(path);
	return entry ? { path, entry } : null;
}

/**
 * One mapper per diff entry and old path, so every thread traced through
 * the same diff shares the tracer's pairings (memoized on the mapper,
 * CAR-95): an entry is one file between two commits, and with the path
 * the thread reads it from, its texts are the same for every thread.
 */
const mappers = new WeakMap<DiffEntry, Map<string, LineMapper>>();

function mapperOf(entry: DiffEntry | undefined, path = ""): LineMapper {
	if (entry === undefined) return IDENTITY;
	if (entry.status === "deleted") return NONE;
	let byPath = mappers.get(entry);
	if (!byPath) {
		byPath = new Map();
		mappers.set(entry, byPath);
	}
	let mapper = byPath.get(path);
	if (!mapper) {
		mapper = createLineMapper(entry.hunks);
		byPath.set(path, mapper);
	}
	return mapper;
}

/**
 * One session's placer: memos of git's answers by OIDs (diffs between two
 * commits over a set of paths, file texts at a commit).
 */
export class ThreadPlacer {
	readonly #diffs = new Map<string, Promise<Map<string, DiffEntry>>>();
	readonly #texts = new Map<string, Promise<string[] | null>>();
	/**
	 * One reader per pair of file texts, shared by every thread of the
	 * file: the tracer checks its memos against a reader once, not once
	 * per thread (CAR-95).
	 */
	readonly #readers = new Map<string, (pos: Position) => string | null>();

	constructor(
		private readonly repo: string,
		private readonly code: ThreadCodeSource,
	) {}

	#diff(
		old: string,
		fresh: string,
		paths: Set<string>,
	): Promise<Map<string, DiffEntry>> {
		const key = `${old} ${fresh} ${JSON.stringify([...paths].sort())}`;
		let made = this.#diffs.get(key);
		if (!made) {
			made = diffMap(this.repo, old, fresh, paths);
			this.#diffs.set(key, made);
			made.catch(() => this.#diffs.delete(key));
		}
		return made;
	}

	/** A reader of two texts (RIGHT, LEFT), the same function for the same key. */
	#reader(
		key: unknown[],
		right: string[] | null,
		left: string[] | null,
	): (pos: Position) => string | null {
		const k = JSON.stringify(key);
		let made = this.#readers.get(k);
		if (!made) {
			made = (pos) =>
				(pos.side === "RIGHT" ? right : left)?.[pos.line - 1] ?? null;
			this.#readers.set(k, made);
		}
		return made;
	}

	/** A file's lines at a commit; null when it isn't there (or git fails). */
	text(commit: string, path: string): Promise<string[] | null> {
		const key = JSON.stringify([commit, path]);
		let made = this.#texts.get(key);
		if (!made) {
			// Kept only when git answered: a file that isn't there (or isn't a
			// blob) stays null; a read that failed (a git that died with
			// others' reads) is asked again next time.
			made = readObject(this.repo, `${commit}:${path}`).then(
				(object) =>
					object?.type === "blob"
						? fileText(EMPTY, object.content).newLines
						: null,
				() => {
					this.#texts.delete(key);
					return null;
				},
			);
			this.#texts.set(key, made);
		}
		return made;
	}

	/**
	 * A target file's length on a side: the head's lines for RIGHT, the
	 * base's (its old path) for LEFT; null for a path that is no file of
	 * the snapshot, or a side the file doesn't have.
	 */
	async lineCount(
		target: Snapshot,
		path: string,
		side: DiffSide,
	): Promise<number | null> {
		const file = target.files.find((f) => f.path === path);
		if (!file || file.binary || file.submodule) return null;
		if (side === "RIGHT" && file.status === "deleted") return null;
		if (side === "LEFT" && file.status === "added") return null;
		const lines =
			side === "RIGHT"
				? await this.text(target.head, path)
				: await this.text(target.base, file.oldPath ?? path);
		return lines?.length ?? null;
	}

	/**
	 * Each placeable thread's input for `placeThread` into `target`, with
	 * no stored placement yet: git's work, cached by OIDs. `base` is the
	 * session's diff base (the code panes' own). A thread with no own
	 * snapshot to trace from is traced from GitHub's line on the head of
	 * the same answer (githubAnchor), else left untraced. `at`: when the
	 * threads were read (default now).
	 */
	async inputs(
		target: Snapshot,
		threads: readonly TraceableThread[],
		base: DiffBase,
		at: string = new Date().toISOString(),
	): Promise<ThreadInput[]> {
		const list = placeable(threads);
		const threadPaths = new Set(list.map((t) => t.path));
		const own = await Promise.all(
			list.map(async (t): Promise<Source | null> => {
				const anchor = anchorOf(t);
				// A move's own snapshot: traced from it alone.
				if (t.ends) return { anchor: t.anchor && anchor, ends: t.ends };
				const left = await this.#oldSide(t, base, threadPaths);
				if (left) return left;
				const ends = await this.code.endpoints(anchor, base);
				if (ends) return { anchor: t.anchor && anchor, ends };
				const github = githubAnchor(t, at);
				if (!github) return null;
				const there = await this.code.endpoints(github, base);
				return there
					? { anchor: t.anchor && github, ends: there, source: "github" }
					: null;
			}),
		);
		const paths = new Set<string>();
		for (const f of target.files) {
			paths.add(f.path);
			if (f.oldPath !== undefined) paths.add(f.oldPath);
		}
		for (const t of list) paths.add(t.path);
		const inTarget = (p: string) =>
			target.files.some((f) => f.path === p || f.oldPath === p);
		return Promise.all(
			list.map(async (t, i): Promise<ThreadInput> => {
				const found = own[i];
				const lost = found?.lost;
				const src = lost ? null : found;
				const from = src ? src.anchor : t.anchor;
				const anchor = from
					? {
							side: from.side,
							line: from.line,
							startSide: from.startSide,
							startLine: from.startLine,
						}
					: null;
				if (!src) {
					// Nothing to trace from, its own snapshot nor GitHub's
					// line: never traced, never placed (under its file, with
					// GitHub's outdated flag when it gave one).
					return {
						id: t.id,
						path: t.path,
						anchor,
						diffs: null,
						newPath: t.path,
						inComparison: inTarget(t.path),
						untraced: lost ? lost : t.outdated ? "outdated" : "untraced",
					};
				}
				const { ends } = src;
				const source = {
					...(src.source ? { source: src.source } : {}),
					...(src.unchecked ? { unchecked: true as const } : {}),
				};
				const [ownDiff, bd] = await Promise.all([
					this.#diff(ends.base, ends.head, threadPaths),
					this.#diff(ends.head, target.head, paths),
				]);
				// The file in its own snapshot's base (the PR may have renamed it).
				const ownEntry = ownDiff.get(t.path);
				const basePath = ownEntry?.oldPath ?? t.path;
				const ac = await this.#diff(
					ends.base,
					target.base,
					new Set([...paths, basePath]),
				);
				const head = entryFrom(bd, t.path);
				const gone = head?.entry.status === "deleted";
				const newPath = gone ? null : (head?.path ?? t.path);
				const inComparison = inTarget(newPath ?? t.path);
				if (newPath === null) {
					return {
						id: t.id,
						path: t.path,
						anchor,
						diffs: null,
						newPath: null,
						inComparison,
						...source,
					};
				}
				const baseEntry = entryFrom(ac, basePath);
				const targetFile = target.files.find((f) => f.path === newPath);
				const [oldRight, oldLeft, newRight, newLeft] = await Promise.all([
					this.text(ends.head, t.path),
					this.text(ends.base, basePath),
					this.text(target.head, newPath),
					this.text(target.base, targetFile?.oldPath ?? newPath),
				]);
				return {
					id: t.id,
					path: t.path,
					anchor,
					newPath,
					inComparison,
					...source,
					own: mapperOf(ownEntry),
					newLineText: this.#reader(
						[target.head, newPath, target.base, targetFile?.oldPath ?? newPath],
						newRight,
						newLeft,
					),
					diffs: {
						ac: mapperOf(baseEntry?.entry),
						bd: mapperOf(head?.entry, t.path),
						cd: targetFile ? linesMapper(targetFile.clusters) : IDENTITY,
						oldLineText: this.#reader(
							[ends.head, t.path, ends.base, basePath],
							oldRight,
							oldLeft,
						),
						newLineCount: {
							LEFT: newLeft?.length ?? 0,
							RIGHT: newRight?.length ?? 0,
						},
					},
				};
			}),
		);
	}

	/**
	 * A review thread's old side by GitHub's hunk (CAR-8), for a range
	 * touching the old side: GitHub keeps no commit for it, so its LEFT
	 * numbers may count on another merge base than ours. The candidates
	 * are the merge base of its commit with the base branch then (`then`:
	 * unknown when that can't be told, or the PR's base was retargeted
	 * since) and with the snapshot's base now (`now`).
	 *
	 * - A hunk: the candidate whose text holds the hunk's old-side rows
	 *   where the hunk numbers them; else the one holding that run of rows
	 *   at one place (a run telling enough, oldSideShift), the range's LEFT
	 *   ends shifted to it; else none (`lost` base-unknown). A hunk with
	 *   text but no rows (no header) is base-unknown too.
	 * - A hunk that couldn't be read: `lost` check-failed.
	 * - No hunk (no evidence): `then`, `unchecked` when it isn't `now`;
	 *   undefined when `then` is unknown: traced as before, from `now`.
	 *
	 * Never placed on a guessed line. Undefined too for every other thread,
	 * and a commit git can't give.
	 */
	async #oldSide(
		t: TraceableThread,
		base: DiffBase,
		threadPaths: Set<string>,
	): Promise<Source | undefined> {
		const anchor = t.anchor;
		if (!anchor || !t.hunk || !touchesOldSide(anchor)) return undefined;
		const [sides, hunk, retargeted] = await Promise.all([
			this.code.oldSides(anchor, base),
			t.hunk().catch(() => null),
			t.retargetedSince?.().catch(() => true) ?? false,
		]);
		if (!sides) return undefined;
		const lost = (why: "base-unknown" | "check-failed"): Source => ({
			lost: why,
			anchor,
			ends: { base: "", head: anchor.commit },
		});
		if (hunk === null) return lost("check-failed");
		const then = retargeted ? null : sides.then;
		const at = (b: string, a: CodeAnchor = anchor): Source => ({
			anchor: a,
			ends: { base: b, head: anchor.commit },
		});
		if (!hunk.trim()) {
			if (then) {
				return then === sides.now ? at(then) : { ...at(then), unchecked: true };
			}
			// The base then not taken (a retarget since, or no timeline to
			// tell): today's merge base, flagged when the two old sides are
			// known to differ.
			if (sides.then && sides.now && sides.then !== sides.now) {
				return { ...at(sides.now), unchecked: true };
			}
			return undefined;
		}
		const rows = hunkOldRows(hunk);
		if (rows.length === 0) return lost("base-unknown");
		const candidates = [
			...new Set([then, sides.now].filter((c) => c !== null)),
		];
		const texts = await Promise.all(
			candidates.map(async (c) => {
				// The same diff the trace reads of its own snapshot: shared.
				const entry = (await this.#diff(c, anchor.commit, threadPaths)).get(
					t.path,
				);
				return this.text(c, entry?.oldPath ?? t.path);
			}),
		);
		const leftLine = anchor.side === "LEFT" ? anchor.line : anchor.startLine;
		const shifts = texts.map((text) => oldSideShift(rows, text, leftLine));
		const exact = shifts.indexOf(0);
		const pick = exact !== -1 ? exact : shifts.findIndex((s) => s !== null);
		const by = shifts[pick];
		const chosen = candidates[pick];
		if (by === undefined || by === null || chosen === undefined) {
			return lost("base-unknown");
		}
		const shift = (side: DiffSide, line: number) =>
			side === "LEFT" ? line + by : line;
		const moved = {
			...anchor,
			line: shift(anchor.side, anchor.line),
			startLine: shift(anchor.startSide, anchor.startLine),
		};
		if (moved.line < 1 || moved.startLine < 1) return lost("base-unknown");
		return at(chosen, moved);
	}

	/**
	 * The placements of `inputs` in `target` with the reviewer's moves laid
	 * over (moves.ts: a move made on the target, else the last visible one
	 * traced from its snapshot, else the thread's own trace). `movesOf`
	 * gives a thread's live moves, oldest first. A move's trace that git
	 * can't make (its commits gone) leaves the thread `rewritten`; every
	 * input is placed exactly once.
	 */
	async placeMoved(
		target: Snapshot,
		inputs: readonly ThreadInput[],
		movesOf: (id: string) => readonly ThreadMove[] | undefined,
		base: DiffBase,
		visible: (m: ThreadMove) => boolean = () => true,
	): Promise<PlacedWithMove[]> {
		const here = (m: ThreadMove) =>
			m.on.base === target.base && m.on.head === target.head;
		// Every line count a move made here needs, all in before any is
		// read: a count still on its way never reads as "no such file".
		const wanted = new Map<string, { path: string; side: DiffSide }>();
		for (const input of inputs) {
			for (const m of movesOf(input.id) ?? []) {
				if (!here(m) || !visible(m)) continue;
				for (const side of [m.anchor.side, m.anchor.startSide]) {
					wanted.set(`${side}:${m.anchor.path}`, { path: m.anchor.path, side });
				}
			}
		}
		const counts = new Map<string, number | null>(
			await Promise.all(
				[...wanted].map(
					async ([key, { path, side }]) =>
						[key, await this.lineCount(target, path, side)] as const,
				),
			),
		);
		const lineCount = (path: string, side: DiffSide) =>
			counts.get(`${side}:${path}`) ?? null;
		const choices = new Map<string, MoveChoice>();
		await Promise.all(
			inputs.map(async (input) => {
				const moves = movesOf(input.id);
				if (!moves || moves.length === 0) return;
				const chosen = effectiveMove(moves, target, {
					visible,
					fits: (m) => validAnchor(m.anchor, lineCount),
				});
				if (!chosen) return;
				if (chosen.here) {
					choices.set(input.id, { move: chosen.move, here: true });
					return;
				}
				const m = chosen.move;
				const inComparison = target.files.some(
					(f) => f.path === m.anchor.path || f.oldPath === m.anchor.path,
				);
				const traced = await this.inputs(
					target,
					[movedTraceable(input.id, m)],
					base,
				)
					.then((list) => list[0] ?? null)
					// git can't read the move's snapshot: its commits are gone.
					.catch(() => null);
				choices.set(input.id, {
					move: m,
					here: false,
					input: traced,
					inComparison,
				});
			}),
		);
		return placeWithMoves(inputs, choices, lineCount, (input) =>
			placeThread(input, lineCount),
		);
	}
}
