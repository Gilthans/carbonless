/*
 * PR presets (CAR-334): a preset mark made in the since view of a patch set
 * against an earlier one (principle 9), as the page's since view makes it.
 * A mark names the interdiff's lines; the page's unit there is a piece
 * (pieces.ts), so a piece is marked only when every changed line of it is
 * named, never more than named (principle 2). An owned piece's change goes
 * by its cluster (`line-marks`), a since-only piece's by the file's since
 * mark (`since-lines-state`): the existing write path decides.
 */
import {
	contains,
	fromIndexes,
	type LineRanges,
	size,
	subtract,
	union,
} from "../lineRanges.js";
import {
	changeFor,
	marksOf,
	type SincePiece,
	sinceFileChange,
	sinceMarkKey,
	sinceMarkRest,
	sinceOnlyPieces,
	sinceOnlyState,
} from "../pieces.js";
import type {
	ClusterState,
	ClusterView,
	DiffLine,
	FileHunks,
	SinceMark,
	StateChange,
} from "../types.js";
import type { PresetMark } from "./file.js";
import type { Resolved } from "./marks.js";

/** One file of a since view, as the page has it. */
export interface SinceFile {
	path: string;
	/** As `Session.interdiffHunks` serves the page (with its pieces). */
	hunks: FileHunks;
	/** The target file's clusters in the current view; [] for a gone file. */
	clusters: ClusterView[];
	/** A file-level change new since (the page's `sinceInfo.fileLevelSince`). */
	fileLevelSince?: boolean;
}

type Sides = { old: LineRanges; new: LineRanges };

/** Where a named line sits: its piece. */
function pieceOfLine(
	pieces: readonly SincePiece[],
	hunk: number,
	line: DiffLine,
): SincePiece | undefined {
	return pieces.find(
		(p) =>
			p.hunk === hunk &&
			(line.kind === "del"
				? line.oldNo !== undefined && contains(p.old, fromIndexes([line.oldNo]))
				: line.newNo !== undefined &&
					contains(p.new, fromIndexes([line.newNo]))),
	);
}

/** The one changed line named `name`, with its hunk, or why there is none. */
function findSinceLine(
	file: SinceFile,
	name: string,
): { hunk: number; line: DiffLine } | string {
	const side = /^([+-]) /.exec(name)?.[1];
	const want = (side ? name.slice(2) : name).trim();
	const found: { hunk: number; line: DiffLine }[] = [];
	file.hunks.hunks.forEach((h, hunk) => {
		for (const line of h.lines) {
			if (line.kind === "context") continue;
			if (side === "+" && line.kind !== "add") continue;
			if (side === "-" && line.kind !== "del") continue;
			if (line.text.trim() === want) found.push({ hunk, line });
		}
	});
	const what = `"${name}" in ${file.path} since`;
	if (found.length === 0) return `no changed line ${what}`;
	if (found.length > 1) return `${found.length} changed lines match ${what}`;
	return found[0] as { hunk: number; line: DiffLine };
}

/** `mark`'s sides with `pieces` moved to `target`. */
function sinceMarkWith(
	marks: readonly SinceMark[] | undefined,
	since: number,
	path: string,
	pieces: readonly Sides[],
	target: ClusterState,
): StateChange | null {
	const mark = marks?.find((m) => m.since === since && m.path === path);
	let reviewed: Sides = mark?.reviewed ?? { old: [], new: [] };
	let crossed: Sides = mark?.crossed ?? { old: [], new: [] };
	let moved = false;
	for (const piece of pieces) {
		if (sinceOnlyState(marks, since, path, piece) === target) continue;
		moved = true;
		const without = (s: Sides): Sides => ({
			old: subtract(s.old, piece.old),
			new: subtract(s.new, piece.new),
		});
		const plus = (s: Sides): Sides => ({
			old: union(s.old, piece.old),
			new: union(s.new, piece.new),
		});
		reviewed = target === "reviewed" ? plus(reviewed) : without(reviewed);
		crossed = target === "crossed-off" ? plus(crossed) : without(crossed);
	}
	if (!moved) return null;
	return {
		key: sinceMarkKey(since, path),
		state: target,
		sinceMark: { since, path, reviewed, crossed },
	};
}

/** The changes that put every one of `pieces` whole in `target`. */
function piecesTo(
	file: SinceFile,
	since: number,
	sinceMarks: readonly SinceMark[] | undefined,
	pieces: readonly SincePiece[],
	target: ClusterState,
): StateChange[] {
	const keys = new Set(file.clusters.map((c) => c.key));
	const byKey = new Map<string, LineRanges>();
	const only: SincePiece[] = [];
	for (const p of pieces) {
		if (p.owns && p.key !== undefined && keys.has(p.key)) {
			byKey.set(p.key, union(byKey.get(p.key) ?? [], p.owns));
		} else only.push(p);
	}
	const out: StateChange[] = [];
	for (const [key, owns] of byKey) {
		const c = file.clusters.find((x) => x.key === key) as ClusterView;
		const { reviewed, crossed } = marksOf(c);
		const change =
			target === "reviewed"
				? changeFor(c, union(reviewed, owns), subtract(crossed, owns))
				: target === "crossed-off"
					? changeFor(c, subtract(reviewed, owns), union(crossed, owns))
					: changeFor(c, subtract(reviewed, owns), subtract(crossed, owns));
		out.push(change);
	}
	const sm = sinceMarkWith(sinceMarks, since, file.path, only, target);
	if (sm) out.push(sm);
	return out;
}

/** A cross-off's reason on each whole crossed-off cluster, as the page sends it. */
const withReason = (
	changes: StateChange[],
	reason: { reason?: string },
): StateChange[] =>
	changes.map((c) =>
		c.state === "crossed-off" && !c.sinceMark ? { ...c, ...reason } : c,
	);

const targetOf = (d: PresetMark["do"]): ClusterState =>
	d === "review" || d === "tick" || d === "review-remaining"
		? "reviewed"
		: d === "cross-off" || d === "cross" || d === "cross-remaining"
			? "crossed-off"
			: "unreviewed";

/**
 * The changes that make `mark` in the since view against PS `mark.since`,
 * or why it is dropped. `file` is the since view's file (undefined: the
 * since view has no such file).
 */
export function resolveSinceMark(
	file: SinceFile | undefined,
	mark: PresetMark & { since: number },
	sinceMarks: readonly SinceMark[] | undefined,
	interdiff: "available" | "unavailable",
): Resolved {
	const since = mark.since;
	if (!file) {
		return { dropped: `no file ${mark.file ?? "?"} in the since view` };
	}
	const pieces = file.hunks.pieces ?? [];
	const target = targetOf(mark.do);
	switch (mark.do) {
		case "review-remaining":
		case "cross-remaining": {
			// It draws no line: the page's bulk marks are off for a file with
			// any (CAR-608); a file-level change alone is shown, and marked.
			const noInterdiff = interdiff === "unavailable";
			if (noInterdiff && !file.clusters.every((c) => c.kind === "file")) {
				return { dropped: "no since view" };
			}
			const state = target as "reviewed" | "crossed-off";
			const unreviewed = file.clusters.filter((c) => c.state === "unreviewed");
			const keys = new Set(file.clusters.map((c) => c.key));
			const rest = sinceFileChange(
				sinceMarks,
				since,
				file.path,
				sinceOnlyPieces(pieces, keys),
				state,
			);
			const level =
				noInterdiff || file.fileLevelSince
					? unreviewed.filter((c) => c.kind === "file")
					: [];
			const reason =
				mark.do === "cross-remaining" && mark.reason
					? { reason: mark.reason }
					: {};
			const changes: StateChange[] = [
				...sinceMarkRest(unreviewed, pieces, state),
				...level.map((c) => ({ key: c.key, state })),
				...(rest ? [rest] : []),
			];
			return { changes: withReason(changes, reason) };
		}
		case "review":
		case "cross-off":
		case "unreview":
		case "tick":
		case "cross":
		case "untick": {
			if (interdiff === "unavailable") return { dropped: "no since view" };
			const names = "cluster" in mark ? [mark.cluster] : mark.lines;
			const chosen = new Map<SincePiece, Set<DiffLine>>();
			for (const name of names) {
				const found = findSinceLine(file, name);
				if (typeof found === "string") return { dropped: found };
				const piece = pieceOfLine(pieces, found.hunk, found.line);
				if (!piece) {
					return { dropped: `"${name}" in ${file.path} is in no piece` };
				}
				const set = chosen.get(piece) ?? new Set<DiffLine>();
				set.add(found.line);
				chosen.set(piece, set);
			}
			// A cluster mark (`review`…) takes its line's piece whole, as its
			// box does; a line mark only a piece it names every line of.
			if (!("cluster" in mark)) {
				for (const [piece, lines] of chosen) {
					const total = size(piece.old) + size(piece.new);
					if (lines.size !== total) {
						return {
							dropped: `names part of a piece in ${file.path} (${lines.size} of ${total} lines)`,
						};
					}
				}
			}
			const changes = piecesTo(
				file,
				since,
				sinceMarks,
				[...chosen.keys()],
				target,
			);
			const reason =
				mark.do === "cross-off" && mark.reason ? { reason: mark.reason } : {};
			return { changes: withReason(changes, reason) };
		}
	}
}
