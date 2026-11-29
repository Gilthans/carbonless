/** Unified diff hunks (git's, and GitHub's review-comment ones) as numbered lines. */

import type { CodeRow, DiffSide } from "./types.js";

/** A diff line, numbered on each side it is on. */
export type HunkLine = Omit<CodeRow, "marked">;

const HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * GitHub's diff hunk as numbered lines. A hunk header (re)starts the
 * numbering; lines before any header are dropped, and a "\ No newline"
 * marker flags the line before it. An empty line is context (some tools
 * strip its leading space). Lines split on "\n" only: a CR stays in the
 * text, so the invisibles renderer shows CRLF endings and lone CRs as the
 * Files page does.
 */
export function parseDiffHunk(hunk: string): HunkLine[] {
	const out: HunkLine[] = [];
	let oldNo: number | null = null;
	let newNo: number | null = null;
	for (const raw of hunk.split("\n")) {
		const header = HEADER.exec(raw);
		if (header) {
			oldNo = Number(header[1]);
			newNo = Number(header[2]);
			continue;
		}
		if (oldNo === null || newNo === null) continue;
		if (raw.startsWith("\\")) {
			const before = out.at(-1);
			if (before) before.noNewline = true;
			continue;
		}
		const sign = raw[0];
		const text = raw.slice(1);
		if (sign === "+") {
			out.push({ kind: "add", oldNo: null, newNo: newNo++, text });
		} else if (sign === "-") {
			out.push({ kind: "del", oldNo: oldNo++, newNo: null, text });
		} else {
			out.push({ kind: "context", oldNo: oldNo++, newNo: newNo++, text });
		}
	}
	// A trailing newline leaves one empty "context" line past the end.
	const last = out.at(-1);
	if (
		last &&
		last.kind === "context" &&
		last.text === "" &&
		hunk.endsWith("\n")
	) {
		out.pop();
	}
	return out;
}

/** A line's number on one side of the diff ("LEFT" is the old side). */
export function numberOn(line: HunkLine, side: DiffSide): number | null {
	return side === "LEFT" ? line.oldNo : line.newNo;
}

/**
 * A since-view row "not reviewed in PSn" (DiffLine.orphan, CAR-216) that
 * stands for a line unchanged since that patch set: an added orphan with
 * the old number of the unchanged row it took the place of (CAR-332). It
 * is one line on both sides: the old side keeps it, and it aligns as an
 * unchanged line (a stretch of changes ends at it); only its new side
 * reads as the change still to review.
 */
export const keptOnBothSides = (line: {
	kind: "context" | "del" | "add";
	orphan?: true;
	oldNo?: number | null;
}): boolean =>
	line.kind === "add" &&
	line.orphan === true &&
	line.oldNo !== undefined &&
	line.oldNo !== null;

/**
 * A hunk's lines in git's (and GitHub's) order: each run of changed lines
 * between context lines lists its removed lines, then its added ones. The
 * Files page's hunks hold each cluster's lines together (a git hunk cut at
 * its whitespace-only runs is several clusters, each removed-then-added),
 * which within such a run is another order; a range comment's ends, and a
 * draft's surrounding lines, go by this one.
 */
export function inGitOrder<
	L extends {
		kind: "context" | "del" | "add";
		orphan?: true;
		oldNo?: number | null;
	},
>(lines: readonly L[]): L[] {
	const out: L[] = [];
	let added: L[] = [];
	for (const line of lines) {
		if (keptOnBothSides(line)) {
			out.push(...added, line);
			added = [];
		} else if (line.kind === "add") added.push(line);
		else if (line.kind === "del") out.push(line);
		else {
			out.push(...added, line);
			added = [];
		}
	}
	// Removed lines go out as they come, added ones wait for the run's end.
	out.push(...added);
	return out;
}
