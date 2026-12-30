import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../test/cpu.js";
import { lineCount, meet, minus } from "./chapterRows";
import type { LineRanges } from "./lineRanges";

/**
 * minus, meet and lineCount exist beside lineRanges' subtract and
 * intersect for their cost on a side of many thousand runs (CAR-536): a
 * side of 40,000 runs against eight of 5,000 (test/cpu.ts: the 8x check).
 *
 * It was 20,000 against four of 5,000 under a limit of 2, and CI failed
 * it once at 2.001 (CAR-620): linear reads above 1x here (the larger
 * side's arrays cost more per run), 1.11-1.24 over 20 runs on the loaded
 * dev machine, against 4.80-4.89 with lineRanges' quadratic `subtract`
 * put in for `minus`, so a limit had too little room on either side. At 8x linear
 * read 1.34-1.46 (12 runs) and that probe 11.1-13.0 (2 runs): the limit
 * of 4 is 2.7x from each, where CI's failing read was 1.6x the dev
 * machine's highest.
 */

/** `n` one-line runs, three lines apart, from `from`. */
const side = (n: number, from: number): LineRanges =>
	Array.from({ length: n }, (_, i): [number, number] => [
		3 * i + from,
		3 * i + from + 2,
	]);

function work(n: number) {
	// Interleaved: every run of `a` overlaps one of `b`.
	const a = side(n, 1);
	const b = side(n, 2);
	const old: LineRanges = [[0, 1], ...side(n, 1)];
	return () => {
		minus(a, b);
		meet(a, b);
		lineCount({ old, new: b });
	};
}

describe("chapterRows CPU (CAR-536)", () => {
	it("minus, meet and lineCount scale linearly with the runs of a side", () => {
		const whole = work(40_000);
		const eighth = work(5_000);
		const { ratio } = bestCpuRatio(whole, () => {
			for (let k = 0; k < 8; k++) eighth();
		});
		console.info(
			`minus, meet and lineCount over 40,000 runs: asserted ratio ${ratio.toFixed(2)}x against eight runs of 5,000`,
		);
		expect(ratio).toBeLessThan(4);
	});
});
