import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../test/cpu.js";
import { lineCount, meet, minus } from "./chapterRows";
import type { LineRanges } from "./lineRanges";

/**
 * minus, meet and lineCount exist beside lineRanges' subtract and
 * intersect for their cost on a side of many thousand runs (CAR-536): a
 * side of 20,000 runs against four of 5,000 (test/cpu.ts: linear ~1x,
 * quadratic ~4x).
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
		const whole = work(20_000);
		const quarter = work(5_000);
		const { ratio } = bestCpuRatio(whole, () => {
			for (let k = 0; k < 4; k++) quarter();
		});
		console.info(
			`minus, meet and lineCount over 20,000 runs: asserted ratio ${ratio.toFixed(2)}x against four runs of 5,000`,
		);
		expect(ratio).toBeLessThan(2);
	});
});
