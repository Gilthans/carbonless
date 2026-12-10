import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu";
import {
	pairingCluster,
	pairingClusters,
} from "../../../test/pairing-fixtures";
import { plainWordSteps, punctuation } from "../../../test/word-steps";
import {
	ALIGN_CAP,
	ALIGN_CHARS,
	ALIGN_WORD_OPS,
	alignCluster,
	alignGroups,
	GROUP_MAX_LINES,
	joinedLength,
	lineSimilarity,
	PAIR_MIN_SIMILARITY,
} from "./linePairing";
import { tokenize, WORD_DIFF_MAX } from "./wordDiff";

describe("lineSimilarity", () => {
	it("scores word tokens, ignoring whitespace", () => {
		expect(
			lineSimilarity("  const timeout = 30;", "  const timeout = 60;"),
		).toBeCloseTo(2 / 3);
		expect(lineSimilarity("sendEmail(user);", "queue.push(job);")).toBe(0);
		expect(lineSimilarity("  'beta'", "  'beta',")).toBe(1);
	});
	it("counts every token when a side has no word", () => {
		expect(lineSimilarity("}", "},")).toBeCloseTo(2 / 3);
		expect(lineSimilarity("}", "  return err")).toBe(0);
	});
	it("scores 0 for a line of WORD_DIFF_MAX characters", () => {
		expect(lineSimilarity("x".repeat(1024), "x".repeat(1024))).toBe(0);
	});
});

describe("lineSimilarity against a plain token LCS", () => {
	const word = fc.constantFrom("a", "b", "c", "d", "e", "f");
	const line = fc
		.array(word, { maxLength: 200, size: "max" })
		.map((t) => t.join(" "));
	it("carries between 32-token words (71 and 40 tokens)", () => {
		const a = Array.from({ length: 71 }, (_, i) => (i % 3 ? "a" : "b"));
		const b = Array.from({ length: 40 }, (_, i) => (i % 5 ? "b" : "a"));
		expect(lineSimilarity(a.join(" "), b.join(" "))).toBeCloseTo(62 / 111);
	});
	it("property", () => {
		fc.assert(
			fc.property(line, line, (x, y) => {
				const a = x.split(" ").filter(Boolean);
				const b = y.split(" ").filter(Boolean);
				const dp = Array.from({ length: a.length + 1 }, () =>
					new Array<number>(b.length + 1).fill(0),
				);
				for (let i = 1; i <= a.length; i++)
					for (let j = 1; j <= b.length; j++)
						(dp[i] as number[])[j] =
							a[i - 1] === b[j - 1]
								? ((dp[i - 1] as number[])[j - 1] as number) + 1
								: Math.max(
										(dp[i - 1] as number[])[j] as number,
										(dp[i] as number[])[j - 1] as number,
									);
				const l = (dp[a.length] as number[])[b.length] as number;
				const total = a.length + b.length;
				const want = total === 0 ? 0 : (2 * l) / total;
				const got = lineSimilarity(x, y);
				// Below the pairing threshold a bound may cut the score to 0.
				if (want >= PAIR_MIN_SIMILARITY) expect(got).toBeCloseTo(want);
				else expect(got === 0 || Math.abs(got - want) < 1e-9).toBe(true);
			}),
		);
	});
});

describe("alignCluster", () => {
	// The gallery's step 2 cases (test/fixtures/pairing, mirrored by
	// scripts/pairing-fixtures.mjs): each cluster of a case, git's own diff.
	it("case 1: list item added", () => {
		const { dels, adds } = pairingCluster("01-list-item.ts");
		expect(alignCluster(dels, adds)).toEqual([[0, 0]]);
	});
	it("case 2: comment above a change", () => {
		const { dels, adds } = pairingCluster("02-comment-above.ts");
		expect(alignCluster(dels, adds)).toEqual([[0, 1]]);
	});
	it("case 3: line removed from the middle", () => {
		const { dels, adds } = pairingCluster("03-removed-middle.ts");
		expect(alignCluster(dels, adds)).toEqual([
			[0, 0],
			[2, 1],
		]);
	});
	it("case 4: nothing similar", () => {
		const { dels, adds } = pairingCluster("04-nothing-similar.ts");
		expect(alignCluster(dels, adds)).toEqual([]);
	});
	it("case 5: helper above a renamed function", () => {
		const [helper, equal] = pairingClusters("05-helper-above.go");
		expect(helper?.dels).toHaveLength(1);
		expect(helper?.adds).toHaveLength(8);
		expect(alignCluster(helper?.dels ?? [], helper?.adds ?? [])).toEqual([
			[0, 7],
		]);
		// The signature and body of the renamed function: equal counts, so
		// hunkPairs pairs them by position and alignCluster agrees.
		expect(equal?.dels).toHaveLength(2);
		expect(equal?.adds).toHaveLength(2);
		expect(alignCluster(equal?.dels ?? [], equal?.adds ?? [])).toEqual([
			[0, 0],
			[1, 1],
		]);
	});
	it("case 6: Clear's old signature pairs with Touch's, past the new functions", () => {
		const clusters = pairingClusters("06-clear-touch.go");
		expect(clusters.map((c) => [c.dels.length, c.adds.length])).toEqual([
			[1, 15],
			[3, 5],
			[3, 1],
		]);
		const [first, second, third] = clusters.map((c) =>
			alignCluster(c.dels, c.adds),
		);
		// Provisional: these exact pairs are pinned as a regression detector
		// until the owner's pass over the real-PR comparison; a different
		// answer from the owner changes them.
		// Clear's old signature pairs with Touch's (the 15th added line, the
		// same parameters), past GetFingerprint and SetFingerprint; the new
		// Clear is in the next cluster.
		expect(first).toEqual([[0, 14]]);
		expect(second).toEqual([
			[0, 0],
			[2, 4],
		]);
		expect(third).toEqual([[1, 0]]);
	});
	it("case 7: extract method pairs one partner per line, never crossing", () => {
		// What step 2 makes of it today; the line the extraction draws on two
		// old ones (the owner's example) is a later step.
		const { dels, adds } = pairingCluster("07-extract-method.ts");
		expect(dels).toHaveLength(8);
		expect(adds).toHaveLength(5);
		expect(alignCluster(dels, adds)).toEqual([
			[0, 0],
			[1, 1],
			[2, 2],
			[3, 3],
		]);
	});
	it("ties keep position pairs, then the earliest", () => {
		expect(alignCluster(["}"], ["}", "}"])).toEqual([[0, 0]]);
		expect(alignCluster(["return err", "return err"], ["return err"])).toEqual([
			[0, 0],
		]);
	});
	it("ties with no position pair go to the earliest", () => {
		expect(alignCluster(["x"], ["a", "x", "x"])).toEqual([[0, 1]]);
		expect(alignCluster(["}", "}"], ["a", "b", "}"])).toEqual([[0, 2]]);
	});
	// CPU budgets (CLAUDE.md: a ratio to a reference measured in the same
	// test, test/cpu.ts, never an absolute time). alignCluster is O(n*m)
	// scoring by design inside ALIGN_CAP, and a score is a bit-parallel token
	// LCS, about tokens*tokens/32 word steps, so no scaling check (4x the
	// input against a quarter) can read 1x: each reference below is of
	// comparable intended cost instead, and a cost beyond it shows as a
	// ratio that grows. The two scoring tests' references share no code
	// with the LCS (plainWordSteps), so swapping the LCS shows. Measured idle, and with a busy loop per core
	// (`pnpm flake-check ... --load 16`): the ratios in the comments.
	const LOADED = 60_000;
	const chars = (lines: readonly string[]) =>
		lines.reduce((sum, l) => sum + l.length, 0);
	it(
		"lineSimilarity of lines just inside WORD_DIFF_MAX costs about tokens x tokens/32",
		() => {
			// 1,000 tokens a side is 1,000 x 1,000/32 = 31,250 word steps. The
			// yardstick shares no code with the LCS: tokenizing both lines and
			// the same number of word steps in a plain loop (plainWordSteps),
			// so a correct implementation reads about 3x, limit 12 (a typed-array
			// yardstick against Map-heavy code may drift 2-2.5x between machines;
			// the mutant reads 39x) (the line
			// preparation and masks come on top). An LCS of another kind (a
			// plain table, 1,000,000 cells for 31,250 steps) reads about 39x,
			// one that grows faster than tokens x tokens/32 more.
			const [a, b] = punctuation(2, 1000, 1) as [string, string];
			const { best, ref, ratio } = bestCpuRatio(
				() => lineSimilarity(a, b),
				() => {
					tokenize(a);
					tokenize(b);
					plainWordSteps(31_250);
				},
			);
			console.info(
				`lineSimilarity 1000 tokens: ${best} µs against ${ref} µs for tokenizing and 31,250 plain word steps (bests); asserted ratio ${ratio.toFixed(2)}x`,
			);
			expect(ratio).toBeLessThan(12);
		},
		LOADED,
	);
	it(
		"lineSimilarity of lines past WORD_DIFF_MAX costs linear in their length",
		() => {
			// They score 0 after being tokenized: 4x the length against four
			// runs of the quarter, the same work in all (1.0-1.1x; quadratic
			// would read 4x).
			const [a, b] = punctuation(2, 100_000, 3) as [string, string];
			const quarter = punctuation(8, 25_000, 4);
			const { best, ref, ratio } = bestCpuRatio(
				() => expect(lineSimilarity(a, b)).toBe(0),
				() => {
					for (let i = 0; i < quarter.length; i += 2)
						lineSimilarity(quarter[i] as string, quarter[i + 1] as string);
				},
			);
			console.info(
				`lineSimilarity 100,000 chars: ${best} µs against ${ref} µs for four of 25,000 (bests); asserted ratio ${ratio.toFixed(2)}x`,
			);
			expect(ratio).toBeLessThan(2);
		},
		LOADED,
	);
	it(
		"alignCluster 50 x 50 lines of 192 tokens, just inside ALIGN_WORD_OPS, stays near its yardstick",
		() => {
			// The most expensive shape ALIGN_WORD_OPS lets through: the lines
			// of 192 punctuation tokens share enough with every line on the
			// other side to pass score()'s bound, so all 2,500 scores run
			// their LCS (2.88 million word steps, ALIGN_WORD_OPS is 3
			// million). Lines that share too little skip the LCS and measure
			// nothing here. The yardstick shares no code with the LCS: the
			// 100 lines tokenized plus 2,880,000 word steps in a plain loop
			// (plainWordSteps), so a correct implementation reads about 3x, limit 12 (a
			// typed-array yardstick against Map-heavy code may drift 2-2.5x on CI;
			// the mutant reads 55x)
			// (the line preparation and masks come on top) and an LCS of
			// another kind, a plain table of 192 x 192 cells a pair, reads
			// about 55x. Extra work per cell or per pair on top shows too.
			const dels = punctuation(50, 192, 7);
			const adds = punctuation(50, 192, 8);
			expect(chars([...dels, ...adds])).toBeLessThanOrEqual(ALIGN_CHARS);
			expect(Math.max(...[...dels, ...adds].map((l) => l.length))).toBeLessThan(
				WORD_DIFF_MAX,
			);
			expect(50 * 6 * 50 * 192).toBeLessThanOrEqual(ALIGN_WORD_OPS);
			// Every pair clears score()'s bound (2 x shared / 384 >= 0.5, so at
			// least 96 shared tokens, counted with repeats): checked for all
			// 2,500 pairs from the lines' token counts.
			const counts = (l: string) => {
				const m = new Map<string, number>();
				for (const c of l) m.set(c, (m.get(c) ?? 0) + 1);
				return m;
			};
			const addCounts = adds.map(counts);
			for (const d of dels) {
				const dc = counts(d);
				for (const ac of addCounts) {
					let shared = 0;
					for (const [t, n] of dc) shared += Math.min(n, ac.get(t) ?? 0);
					expect(shared).toBeGreaterThanOrEqual(96);
				}
			}
			const { best, ref, ratio } = bestCpuRatio(
				() => alignCluster(dels, adds),
				() => {
					for (const l of [...dels, ...adds]) tokenize(l);
					plainWordSteps(50 * 6 * 50 * 192);
				},
			);
			console.info(
				`alignCluster 50x50 of 192 tokens: ${best} µs against ${ref} µs for tokenizing and 2.88M plain word steps (bests); asserted ratio ${ratio.toFixed(2)}x`,
			);
			expect(ratio).toBeLessThan(12);
		},
		LOADED,
	);
	it(
		"alignCluster 1 x 2,500 lines just inside ALIGN_CHARS costs what the same lines in 50 clusters do",
		() => {
			// Tokenizing the lines is most of it (about 20 ms). The yardstick is
			// the same removed line against the same added lines in 50 clusters
			// of 50: the same lines read and the same cells, and each cluster
			// keeps the removed line's table. Linear in the lines both ways, so
			// it reads about 1x: 0.98-1.14 on the devbox under load, 0.86-1.23
			// on CI where both sides took 20 ms or more (CAR-188; CI's 1.4-2.06
			// came from sides of 11-18 ms, before bestCpuRatio sized them
			// warm). A cost per cell that grows with the cluster's width reads
			// above 2: one compare per cell against the rest of its row (the
			// cheapest quadratic step but one) measured 2.39-3.04. Reading the
			// lines is most of the cost, so the cheapest, the rest of the row
			// copied per cell (3 million pointers), reads 1.13-1.28: below
			// what this can see.
			const del = "w1 x2 y z q0 (3);";
			const adds = Array.from({ length: 2500 }, (_, i) =>
				`w${i % 7} x${i % 5} y z q${i % 3} (${i % 11}); // item ${i}`
					.padEnd(47, ".")
					.slice(0, 47),
			);
			expect(chars([del, ...adds])).toBeLessThanOrEqual(ALIGN_CHARS);
			expect(chars([del, ...adds])).toBeGreaterThan(ALIGN_CHARS * 0.9);
			expect(alignCluster([del], adds)).toHaveLength(1);
			const { best, ref, ratio } = bestCpuRatio(
				() => alignCluster([del], adds),
				() => {
					for (let k = 0; k < 50; k++)
						alignCluster([del], adds.slice(k * 50, k * 50 + 50));
				},
			);
			console.info(
				`alignCluster 1x2500: ${best} µs against ${ref} µs for as 50 clusters of 1x50 (bests); asserted ratio ${ratio.toFixed(2)}x`,
			);
			expect(ratio).toBeLessThan(2);
		},
		LOADED,
	);
	it(
		"alignCluster just over ALIGN_WORD_OPS costs about reading its lines, not scoring them",
		() => {
			// 50 x 50 lines of 1,021 tokens (51,050 characters a side): over the
			// word-step guard, so no pair is scored. Reading the lines is all it
			// costs: the yardstick is tokenizing each line once (measured 3.3x:
			// the code per token, the filters and the join come on top). Without
			// the guard these 2,500 scores are about 80 million word steps,
			// well over 100x.
			const wide = punctuation(50, 1021, 5);
			expect(alignCluster(wide, wide)).toEqual([]);
			const { best, ref, ratio } = bestCpuRatio(
				() => alignCluster(wide, wide),
				() => {
					for (const l of [...wide, ...wide]) tokenize(l);
				},
			);
			console.info(
				`alignCluster over ALIGN_WORD_OPS: ${best} µs against ${ref} µs for tokenizing the lines (bests); asserted ratio ${ratio.toFixed(2)}x`,
			);
			expect(ratio).toBeLessThan(12);
		},
		LOADED,
	);
	it(
		"alignCluster over ALIGN_CHARS costs less than reading its lines",
		() => {
			// 1 x 2,501 lines, 120,000 characters and more: the guard sums the
			// lengths and returns, so it costs less than tokenizing even once
			// (measured 0).
			const adds = punctuation(2501, 48, 6);
			expect(chars(adds)).toBeGreaterThan(ALIGN_CHARS);
			expect(alignCluster(["x"], adds)).toEqual([]);
			const { best, ref, ratio } = bestCpuRatio(
				() => alignCluster(["x"], adds),
				() => {
					for (const l of adds) tokenize(l);
				},
			);
			console.info(
				`alignCluster over ALIGN_CHARS: ${best} µs against ${ref} µs for tokenizing the lines (bests); asserted ratio ${ratio.toFixed(3)}x`,
			);
			expect(ratio).toBeLessThan(0.5);
		},
		LOADED,
	);
	it("a cluster just inside ALIGN_CHARS pairs, just over has none", () => {
		const pad = (n: number) => `x${" ".repeat(n - 1)}`;
		const dels = Array.from({ length: 119 }, () => pad(1000));
		const inside = [...dels, pad(1000)]; // 120 x 1000 chars: dels + 1 add
		expect(ALIGN_CHARS).toBe(120_000);
		expect(alignCluster(inside.slice(0, 119), inside.slice(119))).toEqual([
			[0, 0],
		]);
		expect(alignCluster(inside.slice(0, 119), [pad(1001)])).toEqual([]);
	});
	it("a cluster just inside ALIGN_WORD_OPS pairs, just over has none", () => {
		// 50 x 50 equal lines of t tokens: 50·⌈t/32⌉ · 50·t steps.
		const line = (t: number) => "(".repeat(t);
		const mk = (t: number) => Array.from({ length: 50 }, () => line(t));
		expect(ALIGN_WORD_OPS).toBe(3_000_000);
		expect(50 * 6 * 50 * 192).toBeLessThanOrEqual(ALIGN_WORD_OPS);
		expect(50 * 7 * 50 * 193).toBeGreaterThan(ALIGN_WORD_OPS);
		expect(alignCluster(mk(192), mk(192))).toEqual(
			Array.from({ length: 50 }, (_, i) => [i, i]),
		);
		expect(alignCluster(mk(193), mk(193))).toEqual([]);
	});
	it("pairs nothing above the cap", () => {
		const line = (i: number) => `same ${i}`;
		const mk = (n: number) => Array.from({ length: n }, (_, i) => line(i));
		expect(ALIGN_CAP).toBe(2500);
		expect(alignCluster(mk(51), mk(50))).toEqual([]);
		expect(alignCluster(mk(50), mk(50))).toEqual(
			Array.from({ length: 50 }, (_, i) => [i, i]),
		);
	});

	const vocab = fc.constantFrom("a", "b", "c", "d", "(", ")", ";", "=", " ");
	const lines = fc.array(
		fc.array(vocab, { minLength: 0, maxLength: 6 }).map((t) => t.join(" ")),
		{ maxLength: 7 },
	);
	it("property: increasing, allowed, one partner each", () => {
		fc.assert(
			fc.property(lines, lines, (dels, adds) => {
				const pairs = alignCluster(dels, adds);
				for (let k = 0; k < pairs.length; k++) {
					const [i, j] = pairs[k] as [number, number];
					expect(
						lineSimilarity(dels[i] as string, adds[j] as string),
					).toBeGreaterThanOrEqual(PAIR_MIN_SIMILARITY);
					if (k > 0) {
						const [pi, pj] = pairs[k - 1] as [number, number];
						expect(i).toBeGreaterThan(pi);
						expect(j).toBeGreaterThan(pj);
					}
				}
			}),
		);
	});
	it("property: equal sizes with every position pair allowed give the identity", () => {
		fc.assert(
			fc.property(lines, (dels) => {
				const adds = dels.map((l) => `${l} x`);
				const ok = dels.every(
					(l, i) => lineSimilarity(l, adds[i] as string) >= PAIR_MIN_SIMILARITY,
				);
				fc.pre(ok);
				expect(alignCluster(dels, adds)).toEqual(dels.map((_, i) => [i, i]));
			}),
		);
	});
});

describe("alignGroups", () => {
	/** Every line in view run 0. */
	const one = (n: number) => new Array<number>(n).fill(0);
	/** alignGroups with today's pairs (alignCluster) and one view run. */
	const groups = (dels: string[], adds: string[]) =>
		alignGroups(
			dels,
			adds,
			alignCluster(dels, adds),
			one(dels.length),
			one(adds.length),
		);
	const split = [
		"def load(",
		"    path,",
		"    retries=3,",
		"    timeout=30,",
		"):",
	];
	it("a pure split is one group of five", () => {
		const dels = ["def load(path, retries=3, timeout=30):"];
		expect(alignCluster(dels, split)).toEqual([]);
		expect(groups(dels, split)).toEqual({
			pairs: [],
			groups: [{ one: "del", at: 0, from: 0, to: 5 }],
		});
	});
	it("a wrapped comment groups over today's 0.55 pair", () => {
		// CAR-221's shape, made-up text: the comment grew and wrapped; today
		// its first line pairs at 0.556 and the second reads as plain added.
		const dels = ["// Scale each row by the factor, matrix rows first"];
		const adds = [
			"// Scale each input row and each column by the",
			"// factor, matrix rows first, then the columns",
		];
		expect(lineSimilarity(dels[0] as string, adds[0] as string)).toBeCloseTo(
			0.556,
			3,
		);
		expect(alignCluster(dels, adds)).toEqual([[0, 0]]);
		expect(groups(dels, adds)).toEqual({
			pairs: [],
			groups: [{ one: "del", at: 0, from: 0, to: 2 }],
		});
	});
	it("a join is one group", () => {
		const dels = ["const total = items", "  .map(price)", "  .reduce(sum, 0);"];
		const adds = ["const total = items.map(price).reduce(sum, 1);"];
		expect(alignCluster(dels, adds)).toEqual([[0, 0]]);
		expect(groups(dels, adds)).toEqual({
			pairs: [],
			groups: [{ one: "add", at: 0, from: 0, to: 3 }],
		});
	});
	it("a split next to a pair", () => {
		// Unequal (2 removed, 6 added), so groups are looked for. The closing
		// `):` could also start a group with the return line (it holds its
		// `)`); the split holding it instead keeps the return line's pair.
		const dels = [
			"def load(path, retries=3, timeout=30):",
			"    return open(path)",
		];
		const adds = [...split, "    return open(path, 'r')"];
		expect(alignCluster(dels, adds)).toEqual([[1, 5]]);
		expect(groups(dels, adds)).toEqual({
			pairs: [[1, 5]],
			groups: [{ one: "del", at: 0, from: 0, to: 5 }],
		});
	});
	// CAR-354: a split that also adds an argument, made-up code.
	it("a signature split that adds a parameter is one group to its closing line", () => {
		const dels = ["def resize(self, image: Image) -> None:"];
		const adds = [
			"def resize(",
			"    self,",
			"    image: Image,",
			"    quality: int = DEFAULT_QUALITY,",
			") -> None:",
		];
		expect(groups(dels, adds)).toEqual({
			pairs: [],
			groups: [{ one: "del", at: 0, from: 0, to: 5 }],
		});
	});
	it("a call split that adds an argument is one group to its closing `); err != nil {`", () => {
		const dels = ["\tif err := save(ctx, a, b); err != nil {"];
		const adds = [
			"\tif err := save(",
			"\t\tctx,",
			"\t\ta,",
			"\t\tb,",
			"\t\tstore.WithRetryPolicy(defaultRetryPolicy, maxAttempts),",
			"\t); err != nil {",
		];
		expect(groups(dels, adds)).toEqual({
			pairs: [],
			groups: [{ one: "del", at: 0, from: 0, to: 6 }],
		});
	});
	it("a new argument sharing a token with the old line still ends the group at the closing line", () => {
		const dels = ["\tif err := save(ctx, a, b); err != nil {"];
		const adds = [
			"\tif err := save(",
			"\t\tctx,",
			"\t\ta,",
			"\t\tb,",
			"\t\tctx.WithTimeout(defaultTimeoutForSaving, maxSaveAttempts),",
			"\t); err != nil {",
		];
		expect(groups(dels, adds)).toEqual({
			pairs: [],
			groups: [{ one: "del", at: 0, from: 0, to: 6 }],
		});
	});
	it("inner lines holding nothing of the one line stay in the group inside open brackets", () => {
		const dels = ["def connect(self, host):"];
		// `timeout,` finds nothing `self,` and `host,` left (the one comma
		// is taken); `*extra` shares no token at all.
		for (const extra of [
			["    timeout,"],
			["    *extra"],
			["    timeout,", "    *extra"],
		]) {
			const adds = ["def connect(", "    self,", "    host,", ...extra, "):"];
			expect(groups(dels, adds), extra.join(" ")).toEqual({
				pairs: [],
				groups: [{ one: "del", at: 0, from: 0, to: adds.length }],
			});
		}
	});
	it("a join that drops a clause starts at the statement's first line", () => {
		const dels = [
			"    var shipsFree =",
			"        (",
			"            order.tier == Tier.Gold &&",
			'            order.region == "domestic"',
			"        ) ||",
			"        (",
			"            hasCoupon &&",
			"            qualifiesFor(order)",
			"        );",
		];
		const adds = ["    var shipsFree = hasCoupon && qualifiesFor(order);"];
		expect(groups(dels, adds)).toEqual({
			pairs: [],
			groups: [{ one: "add", at: 0, from: 0, to: 9 }],
		});
	});
	it("an unrelated statement between two lines sharing words with a removed line is no part of a group", () => {
		// Ends anchored, but nothing is left open before `audit(order);`.
		const dels = ["total = price + tax"];
		const adds = ["total = price", "audit(order)", "total += tax"];
		for (const pairs of [alignCluster(dels, adds), []]) {
			expect(alignGroups(dels, adds, pairs, [0], one(3)).groups).toEqual([]);
		}
	});
	it("a run at another start never borrows the weight of the split before it", () => {
		// The split is adds 0-1; a later statement holds more of the removed
		// line's words but scores low: it wins only on its own weight.
		const dels = ["total = compute(alpha, beta, gamma)"];
		for (const adds of [
			[
				"total = compute(alpha,",
				"    beta)",
				"print(total)",
				"total = compute(",
				"    alpha, w1, w2, w3, w4,",
				"    beta, w5, w6, w7,",
				"    gamma)",
			],
			[
				"total = compute(alpha,",
				"    beta)",
				"assert(",
				"    total, compute, w1, w2, w3, w4,",
				"    alpha, beta, gamma, w5, w6, w7)",
			],
		]) {
			expect(groups(dels, adds).groups, adds[2]).toEqual([
				{ one: "del", at: 0, from: 0, to: 2 },
			]);
		}
	});
	it("a split doesn't take the next statement at its first line's indentation", () => {
		for (const [dels, adds] of [
			[
				["def area(self): return self.width * self.height"],
				["def area(self):", "    return self.width", "self.cache = None"],
			],
			[
				["if user.active: notify(user, message)"],
				["if user.active:", "    notify(user)", "audit.record(message)"],
			],
			[
				["def area(self): return self.width * self.height"],
				[
					"def area(self):",
					"    return self.width",
					"(self.cache, self.hits) = (self.height, 0)",
				],
			],
			[
				["if (ready) start(app, config);"],
				["if (ready)", "  start(app);", "(config.hooks || []).forEach(run);"],
			],
		] as [string[], string[]][]) {
			for (const pairs of [alignCluster(dels, adds), []]) {
				expect(
					alignGroups(dels, adds, pairs, [0], one(3)).groups,
					adds[2],
				).toEqual([{ one: "del", at: 0, from: 0, to: 2 }]);
			}
		}
	});
	it("an inner line closing a bracket of another kind is no part of the run", () => {
		// `}` doesn't close the run's `(`: it ends the code around it.
		expect(groups(["fn(a, b)"], ["  fn(a,", "  }", "  b)"]).groups).toEqual([]);
	});
	it("near miss: a list item added (step 2's case 1) is no group", () => {
		// `'beta'` → `'beta',` + `'gamma'`: the joined text scores 0.67, but
		// `'gamma'` holds nothing `'beta',` left of the old line.
		const { dels, adds } = pairingCluster("01-list-item.ts");
		expect(groups(dels, adds)).toEqual({ pairs: [[0, 0]], groups: [] });
	});
	it("near miss: a `}` added after a changed line is no group", () => {
		expect(groups(["if (ready) {"], ["if (isReady) {", "}"])).toEqual({
			pairs: [[0, 0]],
			groups: [],
		});
	});
	it("step 2's seven cases keep their pairs and get no group", () => {
		for (const file of [
			"01-list-item.ts",
			"02-comment-above.ts",
			"03-removed-middle.ts",
			"04-nothing-similar.ts",
			"05-helper-above.go",
			"06-clear-touch.go",
			"07-extract-method.ts",
		]) {
			for (const { dels, adds } of pairingClusters(file)) {
				expect(groups(dels, adds), file).toEqual({
					pairs: alignCluster(dels, adds),
					groups: [],
				});
			}
		}
	});

	/** `call(a0, a1, …)` and its split: one argument a line. */
	const call = (args: number) => {
		const names = Array.from({ length: args }, (_, i) => `arg${i}`);
		return {
			line: `call(${names.join(", ")});`,
			run: [
				"call(",
				...names.map((x, i) => `  ${x}${i < args - 1 ? "," : ");"}`),
			],
		};
	};
	it("a split into GROUP_MAX_LINES lines groups; into one more, none", () => {
		expect(GROUP_MAX_LINES).toBe(20);
		const at20 = call(19);
		expect(at20.run).toHaveLength(20);
		expect(groups([at20.line], at20.run).groups).toEqual([
			{ one: "del", at: 0, from: 0, to: 20 },
		]);
		// 21 lines: no group at all (not one of the first 20, in doubt).
		const at21 = call(20);
		expect(at21.run).toHaveLength(21);
		expect(groups([at21.line], at21.run)).toEqual({
			pairs: alignCluster([at21.line], at21.run),
			groups: [],
		});
		// The same for a join.
		expect(groups(at21.run, [at21.line]).groups).toEqual([]);
		expect(groups(at20.run, [at20.line]).groups).toEqual([
			{ one: "add", at: 0, from: 0, to: 20 },
		]);
	});
	it("a wrap followed by more than GROUP_MAX_LINES token-sharing added lines still groups", () => {
		// New code after the wrap takes tokens the one line still has (its
		// field names), running past 20 lines from later starts: that run
		// doesn't score, so it vetoes nothing, and never the wrap's lines.
		const fields = Array.from({ length: 24 }, (_, i) => `field${i}: ${i}`);
		const line = `const config = makeConfig({ ${fields.join(", ")} });`;
		const wrap = [
			`const config = makeConfig({ ${fields.slice(0, 8).join(", ")},`,
			`  ${fields.slice(8, 16).join(", ")},`,
			`  ${fields.slice(16).join(", ")} });`,
		];
		expect(groups([line], wrap).groups).toEqual([
			{ one: "del", at: 0, from: 0, to: 3 },
		]);
		const more = Array.from(
			{ length: 24 },
			(_, i) => `validate(config.field${i});`,
		);
		expect(groups([line], [...wrap, ...more]).groups).toEqual([
			{ one: "del", at: 0, from: 0, to: 3 },
		]);
	});
	it("a joined text of WORD_DIFF_MAX characters is no group; one less groups", () => {
		// The run's lines joined with a line end between each two.
		expect(joinedLength(["ab", "cde"])).toBe(6);
		const head = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
		const tail = Array.from({ length: 40 }, (_, i) => `v${i}`).join(" ");
		const line = `${head} ${tail}`;
		const run = (len: number) => {
			const second = tail.padStart(len - head.length - 1, " ");
			const out = [head, second];
			expect(joinedLength(out)).toBe(len);
			return out;
		};
		expect(groups([line], run(WORD_DIFF_MAX - 1)).groups).toEqual([
			{ one: "del", at: 0, from: 0, to: 2 },
		]);
		expect(groups([line], run(WORD_DIFF_MAX)).groups).toEqual([]);
	});
	it("a group stops at its view run's end", () => {
		const dels = ["def load(path, retries=3, timeout=30):"];
		// The run's last two lines are in the next view run: the group is the
		// part in the removed line's run.
		expect(alignGroups(dels, split, [], [0], [0, 0, 0, 1, 1])).toEqual({
			pairs: [],
			groups: [{ one: "del", at: 0, from: 0, to: 3 }],
		});
		// Only its first line in the removed line's run: no group.
		expect(alignGroups(dels, split, [], [0], [0, 1, 1, 1, 1])).toEqual({
			pairs: [],
			groups: [],
		});
	});
	it("with a budget, takes its estimate out; none once it doesn't fit", () => {
		const dels = ["def load(path, retries=3, timeout=30):"];
		// One removed line of 14 tokens (1 word step) against the windows
		// from added lines 0-3, of 15, 12, 10 and 6 tokens (line 4's window
		// is one line, never a group; one removed line, so no join).
		const cost = 15 + 12 + 10 + 6;
		const fit = { left: cost };
		expect(alignGroups(dels, split, [], [0], one(5), fit).groups).toHaveLength(
			1,
		);
		expect(fit.left).toBe(0);
		const short = { left: cost - 1 };
		expect(alignGroups(dels, split, [], [0], one(5), short).groups).toEqual([]);
		expect(short.left).toBeLessThan(0);
		// Once below 0, nothing more.
		expect(
			alignGroups(dels, split, [], [0], one(5), { left: -1 }).groups,
		).toEqual([]);
	});
	it("with a budget, counts a run's inner lines that share no token (CAR-354)", () => {
		const dels = ["def connect(self, host):"];
		const adds = ["def connect(", "    self,", "    host,", "    *extra", "):"];
		// 8 tokens (1 word step) against the windows from added lines 0-2,
		// each on to `):` past `*extra` (in an open bracket, or after a
		// line ending in a comma): 3+2+2+2+2, 2+2+2+2 and 2+2+2 tokens.
		const cost = 11 + 8 + 6;
		const fit = { left: cost };
		expect(alignGroups(dels, adds, [], [0], one(5), fit).groups).toEqual([
			{ one: "del", at: 0, from: 0, to: 5 },
		]);
		expect(fit.left).toBe(0);
		const short = { left: cost - 1 };
		expect(alignGroups(dels, adds, [], [0], one(5), short).groups).toEqual([]);
	});

	// Properties over random stretches of a small vocabulary.
	const vocab = fc.constantFrom("a", "b", "c", "d", "(", ")", ",", "=", " ");
	const text = fc
		.array(vocab, { minLength: 0, maxLength: 8 })
		.map((t) => t.join(""));
	/** Non-decreasing view-run indices, one per line. */
	const runsFor = (n: number) =>
		fc.array(fc.boolean(), { minLength: n, maxLength: n }).map((cuts) => {
			let r = 0;
			return cuts.map((cut, i) => (i > 0 && cut ? ++r : r));
		});
	const stretch = fc
		.tuple(
			fc.array(text, { minLength: 1, maxLength: 6 }),
			fc.array(text, { minLength: 1, maxLength: 24 }),
			fc.boolean(),
		)
		.chain(([x, y, flip]) => {
			const [dels, adds] = flip ? [y, x] : [x, y];
			return fc.tuple(
				fc.constant(dels),
				fc.constant(adds),
				runsFor(dels.length).map((r) => r.map((v) => v % 2)),
				runsFor(adds.length).map((r) => r.map((v) => v % 2)),
			);
		});
	const words = (t: string) => tokenize(t).filter((x) => !/^\s+$/u.test(x));
	it("property: non-crossing, one item a line, groups well formed, pairs from today's", () => {
		fc.assert(
			fc.property(stretch, ([dels, adds, runDel, runAdd]) => {
				const today = alignCluster(dels, adds);
				const got = alignGroups(dels, adds, today, runDel, runAdd);
				// Each item as its del range and add range.
				const spans = [
					...got.pairs.map(([i, j]) => [i, i + 1, j, j + 1]),
					...got.groups.map((g) =>
						g.one === "del"
							? [g.at, g.at + 1, g.from, g.to]
							: [g.from, g.to, g.at, g.at + 1],
					),
				].sort((x, y) => (x[0] as number) - (y[0] as number)) as [
					number,
					number,
					number,
					number,
				][];
				for (let k = 1; k < spans.length; k++) {
					const [, de, , ae] = spans[k - 1] as [number, number, number, number];
					const [ds, , as] = spans[k] as [number, number, number, number];
					expect(ds).toBeGreaterThanOrEqual(de); // one item a line,
					expect(as).toBeGreaterThanOrEqual(ae); // never crossing
				}
				const inGroup = (side: "del" | "add", i: number) =>
					got.groups.some((g) =>
						g.one === side ? g.at === i : i >= g.from && i < g.to,
					);
				for (const [i, j] of today) {
					const kept = got.pairs.some(([p, q]) => p === i && q === j);
					// A pair of today's is dropped only for a group holding a line of it.
					if (!kept) expect(inGroup("del", i) || inGroup("add", j)).toBe(true);
				}
				for (const [i, j] of got.pairs) expect(today).toContainEqual([i, j]);
				for (const g of got.groups) {
					const [oneTexts, runTexts, runOne, runRun] =
						g.one === "del"
							? [dels, adds, runDel, runAdd]
							: [adds, dels, runAdd, runDel];
					const n = g.to - g.from;
					expect(n).toBeGreaterThanOrEqual(2);
					expect(n).toBeLessThanOrEqual(GROUP_MAX_LINES);
					const lines = runTexts.slice(g.from, g.to);
					for (let k = g.from; k < g.to; k++)
						expect(runRun[k]).toBe(runOne[g.at]);
					const oneText = oneTexts[g.at] as string;
					expect(
						lineSimilarity(oneText, lines.join("\n")),
					).toBeGreaterThanOrEqual(PAIR_MIN_SIMILARITY);
					expect(joinedLength(lines)).toBeLessThan(WORD_DIFF_MAX);
					// Its first and last lines hold part of it, in order, from what
					// is left; a line between that holds none (CAR-354) is inside
					// the run (a bracket open before it, or the line before ending
					// open, closing none the run didn't open), and there are no
					// more of those than lines holding part.
					const left = new Map<string, number>();
					for (const t of words(oneText)) left.set(t, (left.get(t) ?? 0) + 1);
					const depth = (l: string) =>
						["()", "[]", "{}"].map(
							([o, c]) =>
								[...l].filter((x) => x === o).length -
								[...l].filter((x) => x === c).length,
						);
					let open = [0, 0, 0];
					let holding = 0;
					let inner = 0;
					lines.forEach((l, k) => {
						let took = 0;
						for (const t of words(l)) {
							const c = left.get(t) ?? 0;
							if (c > 0) {
								left.set(t, c - 1);
								took++;
							}
						}
						if (k === 0 || k === lines.length - 1)
							expect(took).toBeGreaterThan(0);
						if (took > 0) holding++;
						else {
							inner++;
							const before = lines[k - 1] as string;
							const after = depth(l).map((d, i) => (open[i] as number) + d);
							expect(
								open.some((d) => d > 0) || /[([{,=+\-|&\\]\s*$/u.test(before),
							).toBe(true);
							expect(Math.min(...after)).toBeGreaterThanOrEqual(0);
						}
						open = depth(l).map((d, i) => (open[i] as number) + d);
					});
					expect(inner).toBeLessThanOrEqual(holding);
				}
			}),
			{ numRuns: 500 },
		);
	});
	it("property: with no group, the pairs are today's", () => {
		fc.assert(
			fc.property(stretch, ([dels, adds, runDel, runAdd]) => {
				const today = alignCluster(dels, adds);
				const got = alignGroups(dels, adds, today, runDel, runAdd);
				if (got.groups.length === 0) expect(got.pairs).toEqual(today);
			}),
		);
	});

	// CPU (CLAUDE.md, test/cpu.ts): ratios to a reference measured in the
	// same test, never an absolute time.
	const LOADED = 60_000;
	/**
	 * The costliest stretch the group guard lets through: removed lines of
	 * 1,000 punctuation tokens (32 word steps each), added lines that are
	 * their 50-token pieces, cycled, so every start has a 20-line window
	 * (1,019 characters joined, every line holding part of it, the 21st
	 * finding nothing left). `adds` added lines.
	 */
	const worst = (adds: number, seed = 11) => {
		const line = punctuation(1, 1000, seed)[0] as string;
		const pieces = Array.from({ length: 20 }, (_, k) =>
			line.slice(50 * k, 50 * k + 50),
		);
		return {
			dels: [line, line],
			adds: Array.from({ length: adds }, (_, k) => pieces[k % 20] as string),
		};
	};
	/** The group estimate of `worst(adds)`: 2 lines × 32 × the windows' tokens. */
	const worstOps = (adds: number) => {
		let tokens = 0;
		for (let s = 0; s < adds; s++) {
			const len = Math.min(20, adds - s);
			if (len >= 2) tokens += 50 * len;
		}
		return 2 * 32 * tokens;
	};
	it("the costliest stretch inside ALIGN_WORD_OPS groups; one line more, none", () => {
		expect(worstOps(56)).toBeLessThanOrEqual(ALIGN_WORD_OPS);
		expect(worstOps(57)).toBeGreaterThan(ALIGN_WORD_OPS);
		const inside = worst(56);
		const got = alignGroups(inside.dels, inside.adds, [], one(2), one(56));
		expect(got.groups.length).toBeGreaterThan(0);
		const over = worst(57);
		expect(
			alignGroups(over.dels, over.adds, [], one(2), one(57)).groups,
		).toEqual([]);
	});
	it(
		"alignGroups on the costliest stretch inside its guard stays near its yardstick",
		() => {
			// 2 removed lines x 56 starts, each streamed once over its 20-line
			// window (2.97 million word steps). The yardstick shares no code
			// with the LCS: the lines tokenized plus the same word steps in a
			// plain loop (plainWordSteps), as the alignCluster 50 x 50 test.
			// Scoring each window length afresh instead of streaming is about
			// 10x the word steps.
			const { dels, adds } = worst(56);
			const ops = worstOps(56);
			const { best, ref, ratio } = bestCpuRatio(
				() => alignGroups(dels, adds, [], one(2), one(56)),
				() => {
					for (const l of [...dels, ...adds]) tokenize(l);
					plainWordSteps(ops);
				},
			);
			console.info(
				`alignGroups worst stretch: ${best} µs against ${ref} µs for tokenizing and ${ops} plain word steps (bests); asserted ratio ${ratio.toFixed(2)}x`,
			);
			expect(ratio).toBeLessThan(12);
		},
		LOADED,
	);
	it(
		"alignGroups on a run 4x as long costs what four of a quarter do",
		() => {
			// One removed line of 5 pieces of 10 words; the added lines cycle
			// its pieces, so every start's window holds 5 lines (the 6th finds
			// nothing left). 80 added lines against four stretches of 20: the
			// same windows but for the ends, so linear reads about 1x; work
			// per start that grows with the stretch reads about 4x.
			const words = Array.from({ length: 50 }, (_, i) => `w${i}`);
			const line = words.join(" ");
			const pieces = Array.from({ length: 5 }, (_, k) =>
				words.slice(10 * k, 10 * k + 10).join(" "),
			);
			const run = (n: number) =>
				Array.from({ length: n }, (_, k) => pieces[k % 5] as string);
			const long = run(80);
			const quarter = run(20);
			expect(alignGroups([line], long, [], [0], one(80)).groups).toHaveLength(
				1,
			);
			const { best, ref, ratio } = bestCpuRatio(
				() => alignGroups([line], long, [], [0], one(80)),
				() => {
					for (let k = 0; k < 4; k++)
						alignGroups([line], quarter, [], [0], one(20));
				},
			);
			console.info(
				`alignGroups 1x80: ${best} µs against ${ref} µs for four of 1x20 (bests); asserted ratio ${ratio.toFixed(2)}x`,
			);
			expect(ratio).toBeLessThan(2);
		},
		LOADED,
	);
});
