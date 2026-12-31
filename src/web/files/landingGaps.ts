import type { DisplayHunk } from "../../shared/types";
import type { Gap } from "./gaps";
import type { Landing } from "./landing";
import { endOf, type SinceLeft } from "./threadPlacement";

/** Context lines loaded around a landing's, as the landing keeps some in view. */
const AROUND = 3;
/** Lines one landing loads at most: an address can name any range. */
const MOST = 10_000;

/**
 * The unchanged lines a landing needs that no hunk shows (CAR-267), as the
 * ranges to load, new-side numbers: the part of its line or range in each
 * gap, with a little context. [] when the hunks show it all, for a moved
 * line (its number isn't this view's) and for a thread's or conversation's
 * link, whose bubble opens on the hidden row, the lines left hidden (the
 * owner, 2026-11-14). `left`: the since view's base lines (landingRow).
 */
export function landingGaps(
	landing: Landing | undefined,
	gaps: readonly Gap[],
	hunks: readonly Pick<
		DisplayHunk,
		"oldStart" | "oldCount" | "newStart" | "newCount"
	>[],
	left: SinceLeft | undefined,
): [from: number, to: number][] {
	if (landing?.line === undefined || landing.moved) return [];
	if (landing.thread !== undefined || landing.conversation !== undefined) {
		return [];
	}
	const side = landing.side ?? "RIGHT";
	const endSide = landing.endSide ?? side;
	const end = landing.end ?? landing.line;
	// Across sides the numbers don't compare: each end on its own.
	const spans =
		side === endSide
			? [{ side, from: landing.line, to: end }]
			: [
					{ side, from: landing.line, to: landing.line },
					{ side: endSide, from: end, to: end },
				];
	// The since view: the head lines its base lines became, once for every gap.
	const became = left
		? spans.flatMap((s) => {
				if (s.side === "RIGHT") return [];
				const lines: number[] = [];
				for (let n = s.from; n <= Math.min(s.to, s.from + MOST); n++) {
					const at = left(n);
					if (at?.side === "RIGHT") lines.push(at.line);
				}
				return lines;
			})
		: [];
	const out: [number, number][] = [];
	for (const gap of gaps) {
		let first = Number.POSITIVE_INFINITY;
		let last = 0;
		const take = (from: number, to: number) => {
			const f = Math.max(from, gap.from);
			const t = Math.min(to, gap.to);
			if (f > t) return;
			first = Math.min(first, f);
			last = Math.max(last, t);
		};
		for (const n of became) take(n, n);
		for (const s of spans) {
			if (s.side === "RIGHT") take(s.from, s.to);
			else if (!left) {
				// A gap's lines are the same distance apart on both sides.
				const above = hunks[gap.index - 1];
				const shift = above
					? endOf(above.newStart, above.newCount) -
						endOf(above.oldStart, above.oldCount)
					: 0;
				take(s.from + shift, s.to + shift);
			}
		}
		if (last === 0) continue;
		const to = Math.min(last, first + MOST);
		out.push([
			Math.max(gap.from, first - AROUND),
			Math.min(gap.to, to + AROUND),
		]);
	}
	return out;
}
