/**
 * A chapter's since page (CAR-538, plan Task 4): what a card that shows a
 * SincePart draws of a since hunk, and what its header marks and finishes.
 * Pure, as partRuns.ts is for the full diff's parts.
 *
 * Drawing: a since piece wholly in this part is drawn as on All (its run,
 * its own box). A piece cut over chapters draws here only the lines this
 * part holds (their own box, marking those lines alone) and, when this
 * part carries it, its `rest` (a box of its own on the since mark). Every
 * other changed line is in exactly one "elsewhere" row naming where it is
 * (its part's chapter, or Unplaced): never just absent (principle 2).
 *
 * A removed line's row in the full diff is its `baseNo` (the line's number
 * in the head's merge base), never its `oldNo`, which numbers the compared
 * patch set (`rowOf`).
 */

import {
	contains,
	fromIndexes,
	intersect,
	type LineRanges,
	normalize,
	union,
} from "../../shared/lineRanges";
import {
	clustersAfter,
	lineIndex,
	partReset,
	type SincePiece,
	settleSinceMark,
	sinceFileChange,
	sinceMarkKey,
	sinceMarkRest,
} from "../../shared/pieces";
import type {
	ClusterView,
	DiffLine,
	DisplayHunk,
	SinceMark,
	StateChange,
} from "../../shared/types";
import { type PartPiece, UNPLACED } from "./model";
import type { PartRun, RunStart } from "./partRuns";
import type { SincePart } from "./sinceModel";

type Sides = { old: LineRanges; new: LineRanges };

/** A changed line's row in the full diff (removed: `baseNo`), or undefined when it has none. */
export function rowOf(line: DiffLine): number | undefined {
	if (line.kind === "del") return line.baseNo ?? undefined;
	if (line.kind === "add") return line.newNo;
	return undefined;
}

/** Where an elsewhere row's first line is, as GitHub names it. */
function startOf(line: DiffLine): RunStart {
	return line.kind === "del"
		? { side: "LEFT", line: line.baseNo ?? 0 }
		: { side: "RIGHT", line: line.newNo ?? 0 };
}

/** Whether a since line is one of the piece's (its run's sides, the since view's numbers). */
function inPiece(piece: SincePiece, line: DiffLine): boolean {
	if (line.kind === "del") {
		return (
			line.oldNo !== undefined && contains(piece.old, fromIndexes([line.oldNo]))
		);
	}
	return (
		line.kind === "add" &&
		line.newNo !== undefined &&
		contains(piece.new, fromIndexes([line.newNo]))
	);
}

/** Whether a since line is one of the piece's rest (lines none of its cluster's). */
function inRest(piece: SincePiece, line: DiffLine): boolean {
	const rest = piece.rest;
	if (!rest) return false;
	if (line.kind === "del") {
		return (
			line.oldNo !== undefined && contains(rest.old, fromIndexes([line.oldNo]))
		);
	}
	return (
		line.kind === "add" &&
		line.newNo !== undefined &&
		contains(rest.new, fromIndexes([line.newNo]))
	);
}

/** A piece standing for the rest a part carries: marked on the since mark alone. */
export const restPiece = (piece: SincePiece): SincePiece => {
	const { key: _k, rest: _r, owns: _o, ...plain } = piece;
	return {
		...plain,
		owns: null,
		old: piece.rest?.old ?? [],
		new: piece.rest?.new ?? [],
	};
};

/** The since hunk as the card draws it. */
export interface SinceDraw {
	/** Each run by its first line, as partRuns gives them (partLayout draws them). */
	runs: Map<DiffLine, PartRun>;
	/** The pieces drawn with their own box, by their run's first line: whole ones as on All, a carried rest as a piece of its own. */
	pieces: Map<DiffLine, SincePiece>;
}

/**
 * The runs of one since hunk (`hunk`, the `index`th) on the card of
 * `chapter`'s part, with the file's since pieces and every part of the
 * file (SinceModel.partsOf). Linear in the hunk's lines times the pieces
 * of the hunk.
 */
export function sinceRuns(
	hunk: Pick<DisplayHunk, "lines">,
	index: number,
	clusters: readonly ClusterView[],
	pieces: readonly SincePiece[],
	parts: readonly SincePart[],
	chapter: string,
): SinceDraw {
	const byKey = new Map(clusters.map((c) => [c.key, c]));
	const mine = parts.find((p) => p.chapter === chapter);
	const here = (k: number) =>
		mine !== undefined && (mine.whole.includes(k) || mine.rests.includes(k));
	// Each part's owned lines by cluster key.
	const ownsOf = (p: SincePart) => {
		const out = new Map<string, LineRanges>();
		for (const x of p.pieces) {
			out.set(x.key, union(out.get(x.key) ?? [], normalize(x.owns)));
		}
		return out;
	};
	const owned = parts.map((p) => ({ chapter: p.chapter, owns: ownsOf(p) }));
	const ownerOf = (key: string, at: number) =>
		owned.find((o) => {
			const r = o.owns.get(key);
			return r !== undefined && contains(r, [[at, at + 1]]);
		})?.chapter;
	const wholeIn = (k: number) =>
		parts.find((p) => p.whole.includes(k))?.chapter;
	const restIn = (k: number) => parts.find((p) => p.rests.includes(k))?.chapter;
	// Where a piece is when nothing finer says (sinceModel: a whole piece's
	// part, else the part carrying its rest, else Unplaced's): an owning
	// piece the model placed whole (no cluster in the view) is in `whole`.
	const pieceIn = (k: number) => wholeIn(k) ?? restIn(k) ?? UNPLACED;
	// The part holding a piece's first owned line (the one that carries its
	// rest): where an owned line that can't be placed by row is drawn.
	const firstIn = (piece: SincePiece, k: number): string => {
		const first = normalize(piece.owns ?? [])[0]?.[0];
		const owner =
			piece.key !== undefined && first !== undefined
				? ownerOf(piece.key, first)
				: undefined;
		return owner ?? pieceIn(k);
	};
	// A piece wholly on this card: in `whole`, or every line of it owned here.
	const onlyHere = new Map<number, boolean>();
	const wholly = (k: number, piece: SincePiece): boolean => {
		let hit = onlyHere.get(k);
		if (hit !== undefined) return hit;
		if (mine?.whole.includes(k)) hit = true;
		else if (!piece.owns || piece.key === undefined) hit = false;
		else {
			const own = mine ? ownsOf(mine).get(piece.key) : undefined;
			const all = normalize(piece.owns);
			hit =
				own !== undefined &&
				contains(own, all) &&
				(!piece.rest || mine?.rests.includes(k) === true);
		}
		onlyHere.set(k, hit);
		return hit;
	};
	const inHunk = pieces
		.map((p, k) => ({ p, k }))
		.filter(({ p }) => p.hunk === index);

	const runs = new Map<DiffLine, PartRun>();
	const drawn = new Map<DiffLine, SincePiece>();
	let open: (PartRun & { id: string }) | null = null;
	let ownsOfRun: number[] = [];
	const close = () => {
		if (open?.kind === "here") open.owns = toRanges(ownsOfRun);
		open = null;
		ownsOfRun = [];
	};
	const hereRun = (line: DiffLine, id: string, key: string, at?: number) => {
		const run = open as (PartRun & { id: string }) | null;
		if (run?.kind === "here" && run.id === id) {
			if (at !== undefined) ownsOfRun.push(at);
			return false;
		}
		close();
		const next = { kind: "here" as const, key, owns: [], id };
		open = next;
		ownsOfRun = at === undefined ? [] : [at];
		runs.set(line, next);
		return true;
	};
	const away = (line: DiffLine, where: string) => {
		const run = open as (PartRun & { id: string }) | null;
		if (run?.kind === "elsewhere" && run.chapter === where) {
			run.lines += 1;
			return;
		}
		close();
		const next = {
			kind: "elsewhere" as const,
			chapter: where,
			lines: 1,
			first: startOf(line),
			id: `away:${where}`,
		};
		open = next;
		runs.set(line, next);
	};

	for (const line of hunk.lines) {
		if (line.kind === "context") {
			close();
			continue;
		}
		const found = inHunk.find(({ p }) => inPiece(p, line));
		const key = line.clusterKey;
		const cluster = key === undefined ? undefined : byKey.get(key);
		const row = rowOf(line);
		const at =
			cluster && row !== undefined
				? lineIndex(cluster, { kind: line.kind, oldNo: row, newNo: row })
				: undefined;
		if (found) {
			const { p, k } = found;
			if (wholly(k, p)) {
				// As on All: the piece's run, its own box.
				if (hereRun(line, `p${k}`, p.key ?? `p${k}`)) drawn.set(line, p);
				continue;
			}
			const ownedLine =
				p.owns !== null &&
				p.key !== undefined &&
				key === p.key &&
				at !== undefined &&
				contains(normalize(p.owns), [[at, at + 1]]);
			if (ownedLine) {
				const owner = ownerOf(p.key as string, at as number);
				if (owner === chapter) hereRun(line, `c${k}`, p.key as string, at);
				else away(line, owner ?? UNPLACED);
				continue;
			}
			// An owned line with no row (no `baseNo`: the engine had no map
			// for the file) can't be placed by row: it is drawn with the
			// piece's first owned line, and named there on every other card
			// (fails closed: on a card, never on none).
			if (
				p.owns !== null &&
				p.key !== undefined &&
				key === p.key &&
				row === undefined &&
				!inRest(p, line)
			) {
				const owner = firstIn(p, k);
				if (owner === chapter) hereRun(line, `c${k}`, p.key);
				else away(line, owner);
				continue;
			}
			// Not an owned line: the piece's rest, or a since-only piece's.
			if (here(k) && p.owns !== null) {
				if (hereRun(line, `r${k}`, `r${k}`)) drawn.set(line, restPiece(p));
				continue;
			}
			away(line, pieceIn(k));
			continue;
		}
		// A line no since piece draws (no interdiff: whole clusters): its
		// part's, as partRuns places it.
		const owner =
			key !== undefined && at !== undefined ? ownerOf(key, at) : undefined;
		if (owner === chapter && key !== undefined && at !== undefined) {
			hereRun(line, `k${key}`, key, at);
		} else away(line, owner ?? UNPLACED);
	}
	close();
	// The runs as partRuns gives them: no ids.
	for (const run of runs.values()) delete (run as { id?: string }).id;
	return { runs, pieces: drawn };
}

/** Line indexes (each once) as normalized half-open ranges. */
function toRanges(indexes: number[]): PartPiece["owns"] {
	return normalize(indexes.map((i) => [i, i + 1] as [number, number]));
}

/** What a part's header marks, finishes and resets, given the file. */
export interface SincePartFile {
	clusters: readonly ClusterView[];
	/** The file's since pieces (the answer's, in its order: SincePart's positions). */
	pieces: readonly SincePiece[];
	marks: readonly SinceMark[] | undefined;
	since: number;
	path: string;
	/** Whether the answer has the interdiff: without, the part's pieces are whole clusters' cuts. */
	interdiff: boolean;
	/** The file's parts as the since model has them now (SinceModel.partsOf). */
	parts: readonly SincePart[];
	/** The file's parts placed again under other clusters and since marks (SinceModel.partsAfter). */
	after: (
		clusters: readonly ClusterView[],
		marks: readonly SinceMark[] | undefined,
	) => readonly SincePart[];
}

/**
 * The part's owned lines the card can show: with an interdiff, those of
 * its pieces that some since piece draws (never a line only the full
 * diff shows, CAR-333); without, every line of its pieces (whole
 * clusters, as the since view shows them).
 */
function shownPieces(file: SincePartFile, part: SincePart): PartPiece[] {
	if (!file.interdiff) return part.pieces;
	const drawn = new Map<string, LineRanges>();
	for (const p of file.pieces) {
		if (p.key === undefined || !p.owns) continue;
		drawn.set(p.key, union(drawn.get(p.key) ?? [], normalize(p.owns)));
	}
	return part.pieces
		.map((p) => ({
			key: p.key,
			owns: intersect(normalize(p.owns), drawn.get(p.key) ?? []),
		}))
		.filter((p) => p.owns.length > 0);
}

/** The since-mark sides the part holds: its whole pieces, the rests it carries. */
function partSides(file: SincePartFile, part: SincePart): Sides[] {
	const out: Sides[] = [];
	for (const k of part.whole) {
		const p = file.pieces[k];
		if (p) out.push(p);
	}
	for (const k of part.rests) {
		const r = file.pieces[k]?.rest;
		if (r) out.push(r);
	}
	return out;
}

/** The file-level clusters the part's units name (a change new since). */
function levelKeys(file: SincePartFile, part: SincePart): string[] {
	const named = new Set(part.units.map((u) => u.cluster));
	return file.clusters
		.filter((c) => c.kind === "file" && named.has(c.key))
		.map((c) => c.key);
}

/**
 * The pieces with a rest whose every owned line is this part's (in
 * `rests`, its cut holding all of its `owns`): the card shows all of
 * them, so its mark may settle them (settleSinceMark). A piece cut over
 * chapters is never one: settling it would mark another chapter's lines.
 */
function settled(file: SincePartFile, part: SincePart): SincePiece[] {
	const here = new Map<string, LineRanges>();
	for (const x of part.pieces) {
		here.set(x.key, union(here.get(x.key) ?? [], normalize(x.owns)));
	}
	return part.rests.flatMap((k) => {
		const p = file.pieces[k];
		if (!p?.owns || !p.rest || p.key === undefined) return [];
		return contains(here.get(p.key) ?? [], normalize(p.owns)) ? [p] : [];
	});
}

/**
 * The card's "mark all" (the box, the header's actions): the part's own
 * lines of its pieces (an owning piece cut over two chapters: only this
 * one's), each whole piece entirely, the rest of each piece it carries,
 * and the file-level changes it names. Nothing outside the part. A piece
 * wholly on the card is left in one state, never its owned lines one way
 * and its rest another (CAR-429, as All's header settles it).
 */
export function sincePartMarks(
	file: SincePartFile,
	part: SincePart,
	state: "reviewed" | "crossed-off",
): StateChange[] {
	const unreviewed = file.clusters.filter((c) => c.state === "unreviewed");
	const level = new Set(levelKeys(file, part));
	const since = sinceFileChange(
		file.marks,
		file.since,
		file.path,
		partSides(file, part),
		state,
	);
	const changes = [
		...sinceMarkRest(unreviewed, shownPieces(file, part), state),
		...unreviewed
			.filter((c) => level.has(c.key))
			.map((c) => ({ key: c.key, state })),
		...(since ? [since] : []),
	];
	if (!file.interdiff) return changes;
	return settleSinceMark(
		file.clusters,
		settled(file, part),
		changes,
		file.marks,
		file.since,
		file.path,
		state,
	);
}

/**
 * The part as the since model places it once `changes` apply (its
 * clusters and since mark), at its position among the file's parts;
 * undefined should the placement no longer have it there.
 */
function partAfter(
	file: SincePartFile,
	part: SincePart,
	changes: readonly StateChange[],
): SincePart | undefined {
	const at = file.parts.indexOf(part);
	if (at === -1) return undefined;
	const key = sinceMarkKey(file.since, file.path);
	const last = [...changes].reverse().find((c) => c.key === key)?.sinceMark;
	const marks = last
		? [
				...(file.marks ?? []).filter(
					(m) => !(m.since === file.since && m.path === file.path),
				),
				last,
			]
		: file.marks;
	const next = file.after(clustersAfter(file.clusters, changes), marks)[at];
	return next?.chapter === part.chapter ? next : undefined;
}

/**
 * Whether nothing of the part is left once `changes` apply: every unit
 * the since model gives the part then reads reviewed or crossed off. The
 * very units the bar and the strip count (SinceModel.progress), so a card
 * never reads finished, nor folds, while its part reads open there
 * (principle 2); a part the model can't find again is left.
 */
export function sincePartFinishes(
	file: SincePartFile,
	part: SincePart,
	changes: readonly StateChange[],
): boolean {
	const now = changes.length === 0 ? part : partAfter(file, part, changes);
	return now?.units.every((u) => u.state !== "unreviewed") === true;
}

/** The reset of one kind of mark on the part (nothing else): empty while anything of it is left. */
export function sincePartReset(
	file: SincePartFile,
	part: SincePart,
	kind: "reviewed" | "crossed-off",
): StateChange[] {
	if (!sincePartFinishes(file, part, [])) return [];
	const since = sinceFileChange(
		file.marks,
		file.since,
		file.path,
		partSides(file, part),
		kind === "reviewed" ? "reset-reviewed" : "reset-crossed-off",
	);
	return [
		...partReset(
			file.clusters,
			shownPieces(file, part),
			levelKeys(file, part),
			kind,
		),
		...(since ? [since] : []),
	];
}
