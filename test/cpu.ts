/**
 * Relative CPU checks (CLAUDE.md: a speed property is measured in CPU time,
 * against a reference measured in the same test). An absolute budget holds
 * on the machine it was measured on and fails on a slower or contended CPU
 * (a CI runner); a ratio to a reference run in the same test, in turn with
 * it, moves much less, because both slow down together (CAR-115, CAR-67).
 *
 * A scaling check runs the input 4x as large against four runs of the
 * quarter: the same work in all, so linear is about 1x and quadratic 4x.
 * Their limit of 2 sits between the two: the ratios measured 0.77–1.23 on
 * the dev machine, idle and with a busy loop per core (CAR-67), and a
 * quadratic step put back (one pass per file) measured 4.6x. CI is
 * noisier: caretAfterTyping, markdownEscape and colorPieces (2.5) and the
 * editorconfig globs (2.25) read 1.76-1.88 there over 78 runs, before the
 * sides were sized warm, and take a wider limit, each between CI's noise
 * and a probe's quadratic (CAR-188; the readings are in each test's
 * comment). The others keep 2. Where linear itself reads well above 1x
 * (more rows cost more each, in memory), the check grows to 8x, so the
 * limit can sit between them with room on both sides (CAR-300 measured
 * 3.5 as such a limit).
 *
 * The ratio asserted is the lesser of two estimates of the same thing:
 * the median of each round's pair (the two sides measured back to back,
 * in alternating order) and the best of one side over the best of the
 * other. Each fails in its own load: best over best when one side
 * catches a quiet stretch the other never does (CI failed linear checks
 * that way, 2.07-2.17 against 2, on a reference read at half its usual
 * CPU: sinceWhitespaceCpu's hunks, 11.0 ms where its rerun read 22.0 ms
 * against the same 23.6-29.0 ms of the large side; CAR-498); the median
 * when load flips faster than a pair, so each pair's two sides see
 * different load. In a model of 2x busy stretches flipping with
 * probability p per measurement and a true ratio of 1.3, best over best
 * failed a bound of 2 in 2-5% of runs, the median in 0.02% (p 0.05) to
 * 10% (p 0.5, independent), the lesser of the two in 0.01-1.6% at every
 * p, while a true 2.5 still failed in 88-98% (CAR-498's review). A
 * check fails only when both estimates exceed its bound. Over 20 loaded
 * local runs (`--load 2`) the median spread 0.97-1.26 where best over
 * best spread 0.85-1.64, on the same rounds.
 */

/** CPU µs (user + system) this thread spends in `run`. */
export function cpuOf(run: () => void): number {
	const before = process.threadCpuUsage();
	run();
	const spent = process.threadCpuUsage(before);
	return spent.user + spent.system;
}

/** As `cpuOf`, for work that awaits (only this thread's CPU counts). */
async function cpuOfAsync(run: () => Promise<unknown>): Promise<number> {
	const before = process.threadCpuUsage();
	await run();
	const spent = process.threadCpuUsage(before);
	return spent.user + spent.system;
}

export type CpuRatio = {
	/** Best CPU µs of `run`. */
	best: number;
	/** Best CPU µs of `reference`. */
	ref: number;
	/**
	 * The ratio asserted: the lesser of `best / ref` and the median of the
	 * rounds' `run / reference`, each round's two measured back to back
	 * (top of this file).
	 */
	ratio: number;
	/** How many runs `best` and `ref` are each of (the floor's repeats). */
	times: number;
};

/**
 * The least CPU µs a measured side of `bestCpuRatio` spends: below a few
 * milliseconds the clock's grain and one interruption decide the ratio.
 */
const MIN_SIDE_MICROS = 20_000;

/**
 * CPU of `run` against `reference`, after a warm-up of each: the lesser
 * of the median of `rounds` paired ratios (the two taken back to back)
 * and best over best (top of this file). A cheap pair runs both the same
 * number of times over, until the warm reference takes `MIN_SIDE_MICROS`
 * (the less of two reads: one slowed by load would size it too small);
 * `best` and `ref` are then of that many runs. Sized on a cold first run instead, a reference sped up
 * once warm ran under the floor: CI read a 2.06x ratio of 22.7 ms to 11.0 ms
 * where its other runs read 0.84-1.6x (CAR-188).
 */
export function bestCpuRatio(
	run: () => void,
	reference: () => void,
	rounds = 5,
): CpuRatio {
	run();
	reference();
	let times = 1;
	const sized = () =>
		Math.min(cpuOf(repeat(times, reference)), cpuOf(repeat(times, reference)));
	while (sized() < MIN_SIDE_MICROS) times *= 2;
	const runs = repeat(times, run);
	const references = repeat(times, reference);
	const pairs: [number, number][] = [];
	for (let round = 0; round < rounds; round++) {
		// Alternating which goes first: neither side always follows the other.
		if (round % 2 === 0) {
			const a = cpuOf(runs);
			pairs.push([a, cpuOf(references)]);
		} else {
			const b = cpuOf(references);
			pairs.push([cpuOf(runs), b]);
		}
	}
	return { ...ofPairs(pairs), times };
}

/** As `bestCpuRatio` (sized the same way), for work that awaits. */
export async function bestCpuRatioAsync(
	run: () => Promise<unknown>,
	reference: () => Promise<unknown>,
	rounds = 5,
): Promise<CpuRatio> {
	await run();
	await reference();
	let times = 1;
	const sized = async () =>
		Math.min(
			await cpuOfAsync(repeatAsync(times, reference)),
			await cpuOfAsync(repeatAsync(times, reference)),
		);
	while ((await sized()) < MIN_SIDE_MICROS) times *= 2;
	const runs = repeatAsync(times, run);
	const references = repeatAsync(times, reference);
	const pairs: [number, number][] = [];
	for (let round = 0; round < rounds; round++) {
		if (round % 2 === 0) {
			const a = await cpuOfAsync(runs);
			pairs.push([a, await cpuOfAsync(references)]);
		} else {
			const b = await cpuOfAsync(references);
			pairs.push([await cpuOfAsync(runs), b]);
		}
	}
	return { ...ofPairs(pairs), times };
}

/**
 * The rounds' `[run, reference]` CPU: each side's best, and the lesser of
 * best over best and the median of the pairs' ratios (of an even count,
 * the mean of the middle two: neither one favoured). Exported for pairs
 * measured elsewhere (another process's CPU: compileCache.test).
 */
export function ofPairs(pairs: [number, number][]): Omit<CpuRatio, "times"> {
	const ratios = pairs.map(([a, b]) => a / b).sort((x, y) => x - y);
	const mid = ratios.length / 2;
	const median =
		ratios.length % 2 === 1
			? (ratios[Math.floor(mid)] as number)
			: ((ratios[mid - 1] as number) + (ratios[mid] as number)) / 2;
	const best = Math.min(...pairs.map(([a]) => a));
	const ref = Math.min(...pairs.map(([, b]) => b));
	return { best, ref, ratio: Math.min(median, best / ref) };
}

/** `body`, `times` times over, one after the other. */
const repeatAsync =
	(times: number, body: () => Promise<unknown>) => async () => {
		for (let i = 0; i < times; i++) await body();
	};

/** `body`, `times` times over. */
export const repeat = (times: number, body: () => void) => () => {
	for (let i = 0; i < times; i++) body();
};
