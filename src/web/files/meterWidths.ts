import type { Counts } from "../../shared/types";

/** The gap a meter keeps open while anything is unreviewed, in percent. */
const OPEN_GAP = 6;

/**
 * The most of a meter crossed off may take, in percent, so the rest has room
 * to show progress toward done.
 */
const CROSSED_CAP = 20;

/**
 * How much of a meter (in percent) each part takes. Reviewed fills from the
 * left; crossed off is hatched at the right end, at
 * most `CROSSED_CAP` of the bar. The rest shows reviewed out of what isn't
 * crossed off, so it agrees with the percentage; below the cap that is just
 * reviewed ÷ total. With everything crossed off the bar is all hatch.
 * `incomplete`: something is still unreviewed even if the counts look full
 * (a rename weighs nothing in lines), so the meter is never shown full: both
 * segments shrink by the same factor to leave the gap, so neither vanishes
 * while its count is above zero (7 reviewed next to 395 crossed off is a
 * sliver of green, not none).
 */
export function meterWidths(
	counts: Counts,
	incomplete = false,
): { reviewed: number; crossed: number } {
	const { total, crossedOff } = counts;
	const left = total - crossedOff;
	let crossed =
		total === 0
			? 0
			: left <= 0
				? 100
				: Math.min((crossedOff / total) * 100, CROSSED_CAP);
	let reviewed = left <= 0 ? 0 : (counts.reviewed / left) * (100 - crossed);
	if (incomplete && reviewed + crossed > 100 - OPEN_GAP) {
		const scale = (100 - OPEN_GAP) / (reviewed + crossed);
		reviewed *= scale;
		crossed *= scale;
	}
	return { reviewed, crossed };
}
