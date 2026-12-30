import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Cluster, DiffLine, RereviewAnswer } from "../src/shared/types";
import { createSeedRepo } from "../test/fixtures/score-diff/seed";
import { GIT_TEST_TIMEOUTS, type GitFixture } from "../test/git-fixture";
import {
	type CaseRun,
	type Change,
	carriedClusters,
	comparedCount,
	compareRuns,
	corpusProblems,
	type DiffCorpus,
	type DiffRun,
	type DrawnHunk,
	exitCodeOf,
	main,
	markText,
	pieceReads,
	Replayer,
	renderFile,
	replayCorpus,
	report,
	type Stats,
	tally,
} from "./score-diff";
import {
	AROUND,
	changedHunks,
	changedLines,
	foldPair,
	htmlReport,
} from "./score-diff-html";

// Real git: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const CORPUS = join(
	import.meta.dirname,
	"../test/fixtures/score-diff/corpus.json",
);
const seed = JSON.parse(readFileSync(CORPUS, "utf8")) as DiffCorpus;

describe("score-diff: the format", () => {
	it("takes the seed corpus", () => {
		expect(corpusProblems(seed)).toEqual([]);
	});

	it("names each problem of a malformed corpus", () => {
		expect(corpusProblems(null)).toEqual(["not a JSON object"]);
		expect(corpusProblems({ version: 2, cases: [] })).toEqual([
			"version must be 1, not 2",
		]);
		expect(
			corpusProblems({
				version: 1,
				cases: [
					{ id: "a", head: "h" },
					{ id: "a", base: "b", head: "h" },
					{ id: "s", base: "b", head: "h", views: { diff: ["since"] } },
					{
						id: "m",
						base: "b",
						head: "h",
						earlier: "e",
						marks: { lines: { "a.ts": [[3, 1]] } },
					},
					{
						id: "x",
						base: "b",
						head: "h",
						paths: ["a.ts", "b.ts"],
						expect: [
							{ pair: [1, 2] },
							{ pair: [1], path: "a.ts" },
							{ pair: [1, 2], tilde: [1, 2], path: "a.ts" },
							{ words: { old: 1, new: 2, text: "x" }, path: "a.ts" },
							{ pair: [1, 2], path: "a.ts", views: { layout: "split" } },
							{ tilde: [1, 2], path: "a.ts" },
							{
								tilde: [1, 2],
								path: "a.ts",
								views: { ignoreWhitespace: true },
							},
							{ folded: { new: 2, lines: 2 }, path: "a.ts" },
							{
								folded: { new: 2, lines: -1 },
								path: "a.ts",
								views: { ignoreWhitespace: true },
							},
						],
						views: { ignoreWhitespace: ["yes"] },
						tags: [1],
					},
				],
			}),
		).toEqual([
			"cases[0] (a): no base: give the case's or the corpus's",
			"cases[1] (a): duplicate id",
			"cases[2] (s): the since view needs an earlier patch set",
			'cases[3] (m): marks: "none", "all" or { lines: { path: [[from, to], …] } }',
			"cases[4] (x): views: ignoreWhitespace: a list of booleans",
			"cases[4] (x): expect[0]: path: needed unless the case has exactly one path",
			"cases[4] (x): expect[1]: pair: [old line, new line]",
			"cases[4] (x): expect[2]: needs exactly one of pair, noPair, tilde, words, folded",
			"cases[4] (x): expect[3]: words: one of old or new, a line number",
			"cases[4] (x): expect[4]: views: layout: unified or side-by-side",
			'cases[4] (x): expect[5]: tilde: only in views with Ignore whitespace on (views: { "ignoreWhitespace": true })',
			'cases[4] (x): expect[7]: folded: only in views with Ignore whitespace on (views: { "ignoreWhitespace": true })',
			"cases[4] (x): expect[8]: folded: lines, a count",
			"cases[4] (x): tags must be strings",
		]);
	});

	it("refuses a malformed corpus before running anything (exit 2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "score-diff-bad-"));
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const file = join(dir, "c.json");
			writeFileSync(file, JSON.stringify({ version: 1, cases: [{ id: "a" }] }));
			expect(await main([file, "--repo", dir])).toBe(2);
			expect(err.mock.calls.flat().join("\n")).toContain(
				"cases[0] (a): head must be a revision",
			);
			expect(await main([CORPUS, "--html", join(dir, "x.html")])).toBe(2);
		} finally {
			err.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("marks words with ⟦…⟧ and shows a tab as ⇥", () => {
		expect(markText("\tconst MAX = 50;", [[13, 15]])).toBe(
			"⇥const MAX = ⟦50⟧;",
		);
		expect(markText("\t\tf();", [[1, 2]])).toBe("⇥⟦⇥⟧f();");
	});
});

describe("score-diff: the seed corpus, replayed through the page's code", () => {
	let repo: GitFixture;
	let run: DiffRun;
	const view = (id: string, v: string) =>
		run.cases.find((c) => c.id === id)?.views[v];

	beforeAll(async () => {
		repo = createSeedRepo();
		run = await replayCorpus(seed, repo.path);
	});
	afterAll(() => repo.cleanup());

	it("replays every case without an error and draws every changed line once", () => {
		expect(run.cases.map((c) => [c.id, c.error])).toEqual(
			seed.cases.map((c) => [c.id, undefined]),
		);
		for (const c of run.cases) {
			for (const s of Object.values(c.stats)) expect(s.lost).toBe(0);
		}
	});

	it("carries PS1's marks into the kept lines the page's way, and the edited line's piece still reads unreviewed", async () => {
		const c = seed.cases.find((k) => k.id === "tool/carried");
		if (!c) throw new Error("no tool/carried");
		const [file] = await new Replayer(repo.path, seed.base).files(c, "since");
		const [cluster] = [...(file?.clusters?.values() ?? [])];
		// L1 and L2 (unchanged since PS1, reviewed there) carry as reviewed.
		expect(cluster?.reviewedLines).toEqual([[0, 2]]);
		expect(cluster?.linesCarried).toEqual({ from: 1, lines: [[0, 2]] });
		// The piece owns the edited line (+4) and, with it on the since mark,
		// the removed line PS1 marked (rest 1): its tick covers both, so it
		// reads unreviewed until the reviewer ticks it (principle 2).
		expect(view("tool/carried", "since/nows/uni")).toContain(
			"── piece 1, of cluster 1, owns 1, rest 1 ──",
		);
		const stats = run.cases.find((k) => k.id === "tool/carried")?.stats;
		expect(stats?.["since/nows/uni"]?.readMarked).toBe(0);
	});

	it("draws CAR-442's pairs together, unified and side by side (none apart since CAR-442)", () => {
		const stats = run.cases.find((c) => c.id === "car-442/marked")?.stats;
		for (const v of ["since/nows/uni", "since/nows/sbs"] as const) {
			expect(stats?.[v]?.pairs).toBe(5);
			expect(stats?.[v]?.apart).toBe(0);
		}
	});

	it("draws a binary file as (binary), and lists a file PS2 put back in a since view without paths", () => {
		expect(view("tool/binary", "full/nows/uni")).toBe("(binary)");
		const since = view("tool/reverted", "since/nows/uni") ?? "";
		expect(since).toContain("=== revert/mode.ts ===");
		expect(since).toMatch(/-\s+1 .*│ export const MODE = "⟦safe⟧";/);
	});

	it("passes every expectation but the known-bad ones, which fail as their tickets track", () => {
		const knownBad = run.cases.flatMap((c) =>
			c.checks.filter((k) => k.knownBad).map((k) => [c.id, k.knownBad, k.ok]),
		);
		expect(knownBad.length).toBeGreaterThan(0);
		for (const [, , ok] of knownBad) expect(ok).toBe(false);
		const failing = run.cases.flatMap((c) =>
			c.checks
				.filter((k) => !k.knownBad && !k.ok)
				.map((k) => `${c.id} #${k.index} ${k.view}: ${k.detail}`),
		);
		expect(failing).toEqual([]);
		expect(new Set(knownBad.map(([, t]) => t))).toEqual(
			new Set(["CAR-220", "CAR-221", "CAR-88"]),
		);
		const t = tally(run);
		expect(t).toEqual({
			pass: t.pass,
			fail: 0,
			knownBad: knownBad.length,
			knownBadPassing: 0,
		});
		expect(report(run, { quiet: true }).split("\n").at(-1)).toBe(
			`${run.cases.length} case(s): expectations ${t.pass} pass, 0 fail, ${knownBad.length} known-bad (tracked), 0 known-bad now passing; 0 lost line(s)`,
		);
		expect(exitCodeOf(run)).toBe(0);
	});

	it("draws a re-indented line as a two-sided ~ row, its pieces and their folds (CAR-429, PS1 marked)", () => {
		expect(view("car-429/marked", "since/ws/uni")).toMatchInlineSnapshot(`
			"@@ -1,8 +1,10 @@
			     1   1 │ export function run(a: boolean, b: boolean) {
			     2   2 │ ⇥start();
			── piece 1, of cluster 1, owns 2, rest 1 ──
			-    3    ✓│ ⇥if (a⟦ && b⟧) {  ⇄+3
			+        3 │ ⇥if (a) {  ⇄-3
			+        4 │ ⇥⇥if (b) {
			── piece 2, of cluster 1, owns 2, rest 2, whitespace only, folded: 4 lines ──
			~    4   5✓│ ⇥⇥⇥f();
			~    5   6✓│ ⇥⇥⇥h();
			── piece 3, of cluster 1, owns 1 ──
			+        7 │ ⇥⇥}
			     6   8 │ ⇥}
			     7   9 │ ⇥done();
			     8  10 │ }"
		`);
	});

	it("draws two-sided ~ rows and a pair with its word marks (CAR-429, nothing marked)", () => {
		expect(view("car-429/unmarked", "since/ws/uni")).toMatchInlineSnapshot(`
			"@@ -1,8 +1,10 @@
			     1   1 │ export function run(a: boolean, b: boolean) {
			     2   2 │ ⇥start();
			── piece 1, of cluster 1, owns 5, rest 3 ──
			-    3     │ ⇥if (a⟦ && b⟧) {  ⇄+3
			+        3 │ ⇥if (a) {  ⇄-3
			+        4 │ ⇥⇥if (b) {
			~    4   5 │ ⇥⇥⇥f();
			~    5   6 │ ⇥⇥⇥h();
			+        7 │ ⇥⇥}
			     6   8 │ ⇥}
			     7   9 │ ⇥done();
			     8  10 │ }"
		`);
	});

	it("draws pairs together with their word marks, and side by side a row per table row (CAR-442)", () => {
		expect(view("car-442/marked", "since/nows/uni")).toMatchInlineSnapshot(`
			"@@ -1,7 +1,7 @@
			     1   1 │ export const config = {};
			── piece 1, of cluster 1, owns 1, rest 1 ──
			-    2    ✓│ const MAX = ⟦10⟧;  ⇄+2
			+        2 │ const MAX = ⟦50⟧;  ⇄-2
			── piece 2, of cluster 1, owns 1, rest 1, whitespace only ──
			-    3    ✓│   ⇄+3
			+        3 │ ⟦⇥⟧  ⇄-3
			── piece 3, of cluster 1, owns 3, rest 3 ──
			-    4    ✓│ // ⟦old⟧ note  ⇄+4
			-    5    ✓│ const ⟦A⟧ = new ⟦Map⟧([  ⇄+5
			-    6    ✓│ ⇥⟦[⟧1,⟦ "one"],⟧  ⇄+6
			+        4 │ // ⟦new⟧ note  ⇄-4
			+        5 │ const ⟦B⟧ = new ⟦Set⟧([  ⇄-5
			+        6 │ ⇥1,  ⇄-6
			     7   7 │ ]);"
		`);
		expect(view("car-442/marked", "since/nows/sbs")).toMatchInlineSnapshot(`
			"@@ -1,7 +1,7 @@
			   1   export const config = {}; │    1  export const config = {};
			── piece 1, of cluster 1, owns 1, rest 1 ──
			   2 -✓const MAX = ⟦10⟧;         │    2 + const MAX = ⟦50⟧;
			── piece 2, of cluster 1, owns 1, rest 1, whitespace only ──
			   3 -✓                          │    3 + ⟦⇥⟧
			── piece 3, of cluster 1, owns 3, rest 3 ──
			   4 -✓// ⟦old⟧ note             │    4 + // ⟦new⟧ note
			   5 -✓const ⟦A⟧ = new ⟦Map⟧([   │    5 + const ⟦B⟧ = new ⟦Set⟧([
			   6 -✓⇥⟦[⟧1,⟦ "one"],⟧          │    6 + ⇥1,
			   7   ]);                       │    7  ]);"
		`);
	});

	it("draws a split line's group (CAR-130) and whitespace-only clusters of the full diff", () => {
		expect(view("car-130/split", "full/nows/sbs")).toMatchInlineSnapshot(`
			"@@ -1,3 +1,4 @@
			   1   def scale(matrix, factor):                                               │    1  def scale(matrix, factor):
			── cluster 1 ──
			   2 -     # Scale each row by the factor, matrix rows first, then the columns. │    2 +     # Scale each row by the  {Line 2 split into 2–3}
			                                                                                │    3 +     # factor, matrix rows first, then the columns.  {Line 2 split into 2–3 last}
			   3       return [row * factor for row in matrix]                              │    4      return [row * factor for row in matrix]"
		`);
		expect(view("car-88/reindent", "full/ws/uni")).toMatchInlineSnapshot(`
			"@@ -1,14 +1,16 @@
			     1   1 │ import { app, load, log, save, transform } from "./deps";
			     2   2 │ 
			── cluster 1 ──
			-    3     │ app.on("job", ⟦async ⟧(job) => {  ⇄+3
			+        3 │ app.on("job", (job) => {  ⇄-3
			+        4 │ ⇥void (async () => {
			── cluster 2, whitespace only, folded: 20 lines ──
			~    4   5 │ ⇥⇥const id = job.id;
			~    5   6 │ ⇥⇥log("start", id);
			~    6   7 │ ⇥⇥const input = await load(id);
			~    7   8 │ ⇥⇥if (!input) {
			~    8   9 │ ⇥⇥⇥log("missing", id);
			~    9  10 │ ⇥⇥⇥return;
			~   10  11 │ ⇥⇥}
			~   11  12 │ ⇥⇥const result = transform(input);
			~   12  13 │ ⇥⇥await save(id, result);
			~   13  14 │ ⇥⇥log("done", id);
			── cluster 3 ──
			+       15 │ ⇥})();
			    14  16 │ });"
		`);
	});

	it("--out writes the run, and --compare lists each case whose rows changed, with both renderings", async () => {
		const out = mkdtempSync(join(tmpdir(), "score-diff-"));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const corpus = join(out, "corpus.json");
			const one = {
				...seed,
				cases: seed.cases.filter((c) =>
					["car-221", "car-130/split"].includes(c.id),
				),
			};
			writeFileSync(corpus, JSON.stringify(one));
			expect(
				await main([corpus, "--repo", repo.path, "--out", out, "--quiet"]),
			).toBe(0);
			const first = JSON.parse(
				readFileSync(join(out, "score-diff.json"), "utf8"),
			) as DiffRun;
			expect(first.cases.map((c) => c.id)).toEqual([
				"car-221",
				"car-130/split",
			]);
			// An earlier build that marked the wrapped continuation (CAR-221's
			// known-bad #2): the case now fails it.
			const earlier = structuredClone(first);
			const wrapped = earlier.cases[0] as CaseRun;
			wrapped.views["full/nows/uni"] = "(an earlier rendering)";
			for (const k of wrapped.checks) if (k.index === 2) k.ok = true;
			const previous = join(out, "previous.json");
			writeFileSync(previous, JSON.stringify(earlier));
			const html = join(out, "report.html");
			const labels = join(out, "labels.json");
			writeFileSync(
				labels,
				JSON.stringify({
					"car-221": {
						verdict: "improved",
						why: "a human's call",
						featured: true,
					},
				}),
			);
			log.mockClear();
			expect(
				await main([
					corpus,
					"--repo",
					repo.path,
					"--compare",
					previous,
					"--html",
					html,
					"--labels",
					labels,
					"--quiet",
				]),
			).toBe(0);
			const printed = log.mock.calls.map((c) => c.join(" ")).join("\n");
			expect(printed).toContain(
				"compared: 2 case(s), 1 changed (improved 0, worse 1, unclear 0, unlabelled 0)",
			);
			expect(printed).toContain(
				"== car-221: worse (now fails #2 full/nows/uni",
			);
			expect(printed).toContain(
				"--- full/nows/uni before\n(an earlier rendering)\n--- full/nows/uni after\n@@ -1,3 +1,4 @@",
			);
			const page = readFileSync(html, "utf8");
			expect(page).toContain("<title>Diff corpus comparison</title>");
			expect(page).toContain("car-221");
			expect(page).toContain(
				"# Scale rows first<mark>. Then the columns, which</mark>",
			);
			// --labels: the human's verdict, featured (open), and the run's lost lines.
			expect(page).toContain(
				'<details class="case improved" open>\n<summary><span class="dot" aria-hidden="true"></span><code>car-221</code>',
			);
			expect(page).toContain("a human&#39;s call");
			expect(page).toContain("<b>0</b><span>lost lines</span>");
		} finally {
			log.mockRestore();
			rmSync(out, { recursive: true, force: true });
		}
	});
});

describe("score-diff: the comparison", () => {
	const stats = (): Stats => ({
		rows: 1,
		runs: 1,
		pairs: 0,
		apart: 0,
		tildeTwo: 0,
		tildeOne: 0,
		groups: 0,
		marked: 0,
		lost: 0,
		readMarked: 0,
	});
	const caseRun = (id: string, text: string, oks: boolean[]): CaseRun => ({
		id,
		tags: [],
		views: { "full/nows/uni": text },
		stats: { "full/nows/uni": stats() },
		checks: oks.map((ok, index) => ({
			index,
			view: "full/nows/uni",
			ok,
			detail: "",
			kind: "pair",
		})),
	});
	const runOf = (...cases: CaseRun[]): DiffRun => ({ version: 1, cases });

	it("labels a changed case by its expectations, and leaves one without them to a human", () => {
		const before = runOf(
			caseRun("same", "a", [true]),
			caseRun("better", "a", [false, true]),
			caseRun("worse", "a", [true]),
			caseRun("mixed", "a", [true, false]),
			caseRun("quiet", "a", [true]),
			caseRun("none", "a", []),
		);
		const after = runOf(
			caseRun("same", "a", [true]),
			caseRun("better", "b", [true, true]),
			caseRun("worse", "b", [false]),
			caseRun("mixed", "b", [false, true]),
			caseRun("quiet", "b", [true]),
			caseRun("none", "b", []),
			caseRun("new", "b", []),
		);
		expect(
			compareRuns(after, before).map((c) => [c.id, c.verdict, c.why]),
		).toEqual([
			["better", "improved", "now passes #0 full/nows/uni"],
			["worse", "worse", "now fails #0 full/nows/uni"],
			[
				"mixed",
				"unclear",
				"now passes #1 full/nows/uni; now fails #0 full/nows/uni",
			],
			["quiet", "unclear", "no expectation changed"],
			["none", "unlabelled", ""],
		]);
	});

	it("judges a case that now fails to replay worse, one that replays again improved, and shows the error", () => {
		const broken = { ...caseRun("e", "a", [true]), error: "boom <x>" };
		const ok = caseRun("e", "a", [true]);
		const [worse] = compareRuns(runOf(broken), runOf(ok));
		expect(worse).toMatchObject({
			verdict: "worse",
			why: "now fails to replay: boom <x>",
			errorAfter: "boom <x>",
		});
		expect(compareRuns(runOf(ok), runOf(broken))[0]).toMatchObject({
			verdict: "improved",
			errorBefore: "boom <x>",
		});
		const page = htmlReport(worse ? [worse] : [], { compared: 1 });
		expect(page).toContain("<b>Error after:</b> <code>boom &lt;x&gt;</code>");
		expect(
			report(runOf(broken), { previous: runOf(ok), quiet: true }),
		).toContain("--- error after: boom <x>");
	});

	it("judges a case that loses a line worse, whatever its expectations", () => {
		const lossy = caseRun("l", "b", [false, true]);
		(lossy.stats["full/nows/uni"] as Stats).lost = 1;
		const [change] = compareRuns(
			runOf(lossy),
			runOf(caseRun("l", "a", [false, false])),
		);
		expect(change).toMatchObject({ verdict: "worse", why: "lost lines 0→1" });
	});

	it("counts the cases both runs had as compared", () => {
		expect(
			comparedCount(
				runOf(caseRun("a", "x", []), caseRun("new", "x", [])),
				runOf(caseRun("a", "x", []), caseRun("gone", "x", [])),
			),
		).toBe(1);
	});

	it("escapes the corpus's text in the page and lists none found when nothing is worse", () => {
		const page = htmlReport(
			[
				{
					id: '<img src=x onerror="1">',
					verdict: "improved",
					why: "<b>",
					tags: ["<i>"],
					note: "a & b",
					views: [
						{
							view: "full/nows/uni",
							before: "-    1     │ <script>⟦x⟧",
							after: "+        1 │ </pre>",
						},
					],
					statsBefore: stats(),
					statsAfter: { ...stats(), pairs: 1 },
				},
			],
			{ compared: 7 },
		);
		expect(page).not.toContain("<img");
		expect(page).not.toContain("<script>");
		expect(page).not.toContain("</pre>\n</span>");
		expect(page).toContain("&lt;img src=x onerror=&quot;1&quot;&gt;");
		expect(page).toContain("&lt;script&gt;<mark>x</mark>");
		expect(page).toContain("None found (7 compared).");
		expect(page).toContain("pairs 0→1");
		expect(page).toMatch(/prefers-color-scheme: dark/);
	});

	it("outlines the rows a rendering changed", () => {
		expect([...changedLines(["a", "b", "c"], ["a", "x", "c", "d"])]).toEqual([
			1, 3,
		]);
	});
});

describe("score-diff: principle 2, a line not drawn exactly once", () => {
	it("counts a dropped and a doubled line as lost, says so even quietly, and fails the run", async () => {
		const del: DiffLine = {
			kind: "del",
			oldNo: 1,
			text: "old",
			clusterKey: "k",
		};
		const add: DiffLine = {
			kind: "add",
			newNo: 1,
			text: "new",
			clusterKey: "k",
		};
		const add2: DiffLine = {
			kind: "add",
			newNo: 2,
			text: "more",
			clusterKey: "k",
		};
		const hunk = {
			oldStart: 1,
			oldCount: 1,
			newStart: 1,
			newCount: 2,
			lines: [del, add, add2],
		};
		// A broken layout: the removed line is gone, an added one drawn twice.
		const drawn: DrawnHunk[] = [
			{
				hunk,
				layout: {
					runs: [
						{
							key: "k",
							lines: hunk.lines,
							rows: [
								{ kind: "line", line: add },
								{ kind: "line", line: add },
								{ kind: "line", line: add2 },
							],
							side: null,
						},
					],
					items: { pairs: [], groups: [] },
					groups: new Map(),
				},
				words: new Map(),
			},
		];
		const file = {
			path: "a.ts",
			hunks: [hunk],
			pieces: null,
			wsOnly: new Set<string>(),
			marked: new Set<DiffLine>(),
			prose: false,
		};
		const view = {
			diff: "full",
			ignoreWhitespace: false,
			layout: "unified",
		} as const;
		const { stats } = await renderFile(file, view, drawn);
		expect(stats.lost).toBe(2);
		const run: DiffRun = {
			version: 1,
			cases: [
				{
					id: "broken",
					tags: [],
					views: { "full/nows/uni": "" },
					stats: { "full/nows/uni": stats },
					checks: [],
				},
			],
		};
		const printed = report(run, { quiet: true });
		expect(printed).toContain(
			"broken full/nows/uni: LOST 2 line(s) not drawn exactly once",
		);
		expect(printed.split("\n").at(-1)).toMatch(/; 2 lost line\(s\)$/);
		expect(exitCodeOf(run)).toBe(1);
	});
});

// No seed case draws a pair apart since CAR-442's fix: a stand-in layout
// keeps the count (and the `apart` note) that would catch it coming back.
describe("score-diff: a pair drawn apart", () => {
	it("counts one in two runs once in either layout, and side by side one on two rows of a run too", async () => {
		const line = (kind: "del" | "add", no: number, text: string): DiffLine =>
			kind === "del"
				? { kind, oldNo: no, text, clusterKey: "k" }
				: { kind, newNo: no, text, clusterKey: "k" };
		const del1 = line("del", 1, "const MAX = 10;");
		const del2 = line("del", 2, "const MIN = 1;");
		const add1 = line("add", 1, "const MAX = 50;");
		const add2 = line("add", 2, "const MIN = 2;");
		const add3 = line("add", 3, "const MID = 3;");
		const hunk = {
			oldStart: 1,
			oldCount: 2,
			newStart: 1,
			newCount: 3,
			lines: [del1, del2, add1, add2, add3],
		};
		const row = (l: DiffLine) => ({ kind: "line" as const, line: l });
		// -1 sits in a run of its own, +1 in the next: apart (two runs).
		// -2 and +2 share the second run; side by side +3 is drawn beside
		// -2 and +2 on a row below: apart there (two rows of one run) only.
		const drawn = (sbs: boolean): DrawnHunk[] => [
			{
				hunk,
				layout: {
					runs: [
						{
							key: "k",
							lines: [del1],
							rows: [row(del1)],
							side: sbs ? [{ kind: "pair", del: del1, ws: false }] : null,
						},
						{
							key: "k",
							lines: [del2, add1, add2, add3],
							rows: [row(del2), row(add1), row(add2), row(add3)],
							side: sbs
								? [
										{ kind: "pair", del: del2, add: add3, ws: false },
										{ kind: "pair", add: add1, ws: false },
										{ kind: "pair", add: add2, ws: false },
									]
								: null,
						},
					],
					items: {
						pairs: [
							[del1, add1],
							[del2, add2],
						],
						groups: [],
					},
					groups: new Map(),
				},
				words: new Map(),
			},
		];
		const file = {
			path: "a.ts",
			hunks: [hunk],
			pieces: null,
			wsOnly: new Set<string>(),
			marked: new Set<DiffLine>(),
			prose: false,
		};
		const uni = await renderFile(
			file,
			{ diff: "full", ignoreWhitespace: false, layout: "unified" },
			drawn(false),
		);
		expect(uni.stats).toMatchObject({ pairs: 2, apart: 1, lost: 0 });
		expect(uni.text).toContain("const MAX = 10;  ⇄+1 apart");
		expect(uni.text).toContain("const MIN = 1;  ⇄+2\n");
		const sbs = await renderFile(
			file,
			{ diff: "full", ignoreWhitespace: false, layout: "side-by-side" },
			drawn(true),
		);
		expect(sbs.stats).toMatchObject({ pairs: 2, apart: 2, lost: 0 });
		expect(sbs.text).toContain("⇄+1 apart");
	});
});

describe("score-diff: a since piece's state", () => {
	it("reads its cluster's carried marks over the lines it owns, and a since-only piece unreviewed", () => {
		const cluster = {
			key: "k",
			kind: "lines" as const,
			oldStart: 1,
			oldCount: 1,
			newStart: 1,
			newCount: 2,
			removed: ["a"],
			added: ["b", "c"],
			lines: 3,
			state: "unreviewed" as const,
			reviewedLines: [[0, 2]] as [number, number][],
		};
		const file = {
			path: "a.ts",
			hunks: [],
			pieces: null,
			wsOnly: new Set<string>(),
			marked: new Set<DiffLine>(),
			prose: false,
			clusters: new Map([["k", cluster]]),
		};
		const piece = (owns: [number, number][] | null) => ({
			hunk: 0,
			line: 0,
			key: "k",
			owns,
			old: [],
			new: [],
		});
		expect(pieceReads(file, piece([[0, 2]]))).toBe("reviewed");
		expect(pieceReads(file, piece([[0, 3]]))).toBe("unreviewed");
		expect(pieceReads(file, piece(null))).toBe("unreviewed");
	});
});

describe("score-diff: the page's hunks", () => {
	const h = (n: number, body: string) => `@@ -${n},1 +${n},1 @@\n${body}`;

	it("leaves out the hunks before and after share, saying how many", () => {
		const before = [h(1, "a"), h(5, "b"), h(9, "c"), h(12, "d")].join("\n");
		const after = [h(1, "a"), h(5, "B"), h(9, "c"), h(12, "d")].join("\n");
		expect(changedHunks(before, after)).toEqual([
			["⋯ 1 unchanged hunk", h(5, "b"), "⋯ 2 unchanged hunks"].join("\n"),
			["⋯ 1 unchanged hunk", h(5, "B"), "⋯ 2 unchanged hunks"].join("\n"),
		]);
		// Nothing alike: all of it.
		expect(changedHunks(h(1, "a"), h(1, "A"))).toEqual([h(1, "a"), h(1, "A")]);
	});

	it("keeps both sides of a hunk split or merged, leaving out only the hunks alike around it", () => {
		// After splits before's second hunk in two: neither part is alike,
		// so both sides keep them; the first and last hunks are alike.
		const before = [h(1, "a"), h(5, "b\nc"), h(20, "z")].join("\n");
		const after = [h(1, "a"), h(5, "b"), h(6, "c"), h(20, "z")].join("\n");
		expect(changedHunks(before, after)).toEqual([
			["⋯ 1 unchanged hunk", h(5, "b\nc"), "⋯ 1 unchanged hunk"].join("\n"),
			["⋯ 1 unchanged hunk", h(5, "b"), h(6, "c"), "⋯ 1 unchanged hunk"].join(
				"\n",
			),
		]);
		// Merged back: the mirror image.
		expect(changedHunks(after, before)).toEqual([
			["⋯ 1 unchanged hunk", h(5, "b"), h(6, "c"), "⋯ 1 unchanged hunk"].join(
				"\n",
			),
			["⋯ 1 unchanged hunk", h(5, "b\nc"), "⋯ 1 unchanged hunk"].join("\n"),
		]);
		// A hunk only one side has stays, the rest alike left out.
		expect(changedHunks([h(1, "a"), h(9, "c")].join("\n"), h(1, "a"))).toEqual([
			["⋯ 1 unchanged hunk", h(9, "c")].join("\n"),
			"⋯ 1 unchanged hunk",
		]);
	});

	it("takes a hunk whose headings differ only by a piece's number as alike, and keeps a file's heading", () => {
		const piece = (n: number) =>
			`@@ -1,1 +1,1 @@\n── piece ${n} ──\n-    1     │ x`;
		const before = ["=== a.ts ===", piece(1), h(9, "c")].join("\n");
		const after = ["=== a.ts ===", piece(2), h(9, "C")].join("\n");
		expect(changedHunks(before, after)).toEqual([
			["=== a.ts ===", "⋯ 1 unchanged hunk", h(9, "c")].join("\n"),
			["=== a.ts ===", "⋯ 1 unchanged hunk", h(9, "C")].join("\n"),
		]);
	});

	it("draws the left-out note as a quiet row on the page, and only the changed hunks", () => {
		const page = htmlReport(
			[
				{
					id: "c",
					verdict: "improved",
					why: "",
					tags: [],
					views: [
						{
							view: "full/nows/uni",
							before: [h(1, "same one"), h(5, "old"), h(9, "same two")].join(
								"\n",
							),
							after: [h(1, "same one"), h(5, "new"), h(9, "same two")].join(
								"\n",
							),
						},
					],
					statsBefore: zeroStats(),
					statsAfter: zeroStats(),
				},
			],
			{ compared: 1 },
		);
		expect(page).toContain('<span class="row r">⋯ 1 unchanged hunk</span>');
		expect(page).not.toContain("same one");
		expect(page).not.toContain("same two");
		expect(page).toContain(">old<");
		expect(page).toContain(">new<");
	});
});

describe("score-diff: the page's counts", () => {
	it("link each verdict shown to its section, and leave a hidden one and the other counts plain", () => {
		const change = (id: string, verdict: Change["verdict"]): Change => ({
			id,
			verdict,
			why: "",
			tags: [],
			views: [],
			statsBefore: zeroStats(),
			statsAfter: zeroStats(),
		});
		const page = htmlReport(
			[
				change("a", "improved"),
				change("b", "unclear"),
				change("c", "improved"),
			],
			{ compared: 5, counts: [["lost lines", 0]] },
		);
		expect(page).toContain(
			'<a class="count" href="#improved"><b>2</b><span>improved</span></a>',
		);
		expect(page).toContain(
			'<a class="count" href="#unclear"><b>1</b><span>unclear</span></a>',
		);
		// Worse has no cases but its section says none found: it links there.
		expect(page).toContain(
			'<a class="count" href="#worse"><b>0</b><span>worse</span></a>',
		);
		expect(page).toMatch(/<h2 class="worse" id="worse">[\s\S]*?None found/);
		// Unlabelled has no section: a plain count.
		expect(page).toContain(
			'<div class="count"><b>0</b><span>unlabelled</span></div>',
		);
		expect(page).not.toContain('id="unlabelled"');
		for (const v of ["improved", "unclear"])
			expect(page).toContain(`<h2 class="${v}" id="${v}">`);
		expect(page).toContain(
			'<div class="count"><b>5</b><span>compared</span></div>',
		);
		expect(page).toContain(
			'<div class="count"><b>0</b><span>lost lines</span></div>',
		);
		expect(page).toContain("a.count:focus-visible");
	});
});

describe("score-diff: a base line put back", () => {
	it("gets its piece's heading though no cluster keys it", async () => {
		const add: DiffLine = { kind: "add", newNo: 4, text: "restored" };
		const hunk = {
			oldStart: 3,
			oldCount: 0,
			newStart: 4,
			newCount: 1,
			lines: [add],
		};
		const piece = {
			hunk: 0,
			line: 0,
			owns: null,
			old: [],
			new: [[4, 5]] as [number, number][],
			kind: "reverted" as const,
		};
		const file = {
			path: "a.ts",
			hunks: [hunk],
			pieces: new Map([[add, piece]]),
			wsOnly: new Set<string>(),
			marked: new Set<DiffLine>(),
			prose: false,
		};
		const view = {
			diff: "since",
			ignoreWhitespace: false,
			layout: "unified",
		} as const;
		const { text } = await renderFile(file, view);
		expect(text.split("\n").slice(0, 2)).toEqual([
			"@@ -3,0 +4,1 @@",
			"── piece 1, since only, reverted ──",
		]);
	});
});

describe("score-diff: carried marks, as the page lays them over (overlayCarries)", () => {
	const cluster: Cluster = {
		key: "k",
		kind: "lines",
		oldStart: 1,
		oldCount: 0,
		newStart: 1,
		newCount: 3,
		removed: [],
		added: ["a", "b", "c"],
		lines: 3,
	};
	const answer = (
		entry: RereviewAnswer["files"][number]["clusters"][number],
	): RereviewAnswer =>
		({
			from: 1,
			files: [{ index: 0, path: "a.ts", conflict: false, clusters: [entry] }],
		}) as unknown as RereviewAnswer;
	const piece = {
		hunk: 0,
		line: 0,
		key: "k",
		owns: [[0, 3]] as [number, number][],
		old: [],
		new: [],
	};
	const file = (clusters: Map<string, unknown>) => ({
		path: "a.ts",
		hunks: [],
		pieces: null,
		wsOnly: new Set<string>(),
		marked: new Set<DiffLine>(),
		prose: false,
		clusters: clusters as never,
	});

	it("reads carried lines that fit the cluster, and fails closed on lines past it", () => {
		const fits = carriedClusters(
			[cluster],
			answer({ key: "k", kind: "new", lines: { reviewed: [[0, 3]] } }),
		);
		// Every line carried: the cluster reads reviewed, the carry kept.
		expect(fits.get("k")).toMatchObject({
			state: "reviewed",
			linesCarried: { from: 1, lines: [[0, 3]] },
		});
		expect(pieceReads(file(fits), piece)).toBe("reviewed");
		const some = carriedClusters(
			[cluster],
			answer({ key: "k", kind: "new", lines: { reviewed: [[0, 2]] } }),
		);
		expect(some.get("k")?.reviewedLines).toEqual([[0, 2]]);
		expect(pieceReads(file(some), piece)).toBe("unreviewed");
		expect(pieceReads(file(some), { ...piece, owns: [[0, 2]] })).toBe(
			"reviewed",
		);
		const past = carriedClusters(
			[cluster],
			answer({ key: "k", kind: "new", lines: { reviewed: [[0, 10]] } }),
		);
		expect(past.get("k")?.state).toBe("unreviewed");
		expect(past.get("k")?.reviewedLines).toBeUndefined();
		expect(pieceReads(file(past), piece)).toBe("unreviewed");
	});

	it("takes a carried state only with its source and rule", () => {
		const whole = carriedClusters(
			[cluster],
			answer({
				key: "k",
				kind: "carried",
				from: 1,
				state: "reviewed",
				rule: "exact",
			}),
		);
		expect(whole.get("k")?.state).toBe("reviewed");
		const bare = carriedClusters(
			[cluster],
			answer({ key: "k", kind: "carried", state: "reviewed" }),
		);
		expect(bare.get("k")?.state).toBe("unreviewed");
	});
});

describe("score-diff: the page's folding", () => {
	const rows = (n: number, tag = "") =>
		Array.from(
			{ length: n },
			(_, i) => `     ${i + 1}  ${i + 1} │ line ${i + 1}${tag}`,
		);
	const text = (r: readonly unknown[]) =>
		r.map((x) =>
			"fold" in (x as object)
				? `⋯${(x as { fold: number }).fold}`
				: (x as { line: string }).line,
		);

	it("folds a long stretch both share, keeping AROUND rows each side of a change and every heading", () => {
		const base = ["@@ -1,30 +1,30 @@", ...rows(30)];
		const after = [...base];
		after[16] = "+       16 │ changed";
		const [b, a] = foldPair(base.join("\n"), after.join("\n"));
		expect(text(b)[0]).toBe("@@ -1,30 +1,30 @@");
		expect(text(b)[1]).toBe(`⋯${15 - AROUND}`);
		expect(text(a).at(-1)).toBe(`⋯${14 - AROUND}`);
		expect(
			a
				.filter((r) => "line" in r && r.changed)
				.map((r) => (r as { line: string }).line),
		).toEqual(["+       16 │ changed"]);
		const page = htmlReport(
			[
				{
					id: "x",
					verdict: "unclear",
					why: "",
					tags: [],
					views: [
						{
							view: "full/nows/uni",
							before: base.join("\n"),
							after: after.join("\n"),
						},
					],
					statsBefore: zeroStats(),
					statsAfter: zeroStats(),
				},
			],
			{ compared: 1 },
		);
		expect(page).toContain(`⋯ ${15 - AROUND} unchanged row(s)`);
	});

	it("never folds a single row, a heading or a left-out hunks note", () => {
		const shared = rows(AROUND + 1);
		const before = [
			"⋯ 3 unchanged hunks",
			"── piece 1 ──",
			...shared,
			"-  99     │ gone",
		].join("\n");
		const after = ["⋯ 3 unchanged hunks", "── piece 1 ──", ...shared].join(
			"\n",
		);
		const [b, a] = foldPair(before, after);
		expect(text(b).slice(0, 2)).toEqual([
			"⋯ 3 unchanged hunks",
			"── piece 1 ──",
		]);
		// The first shared row is AROUND + 1 from the change: one row alone stays a row.
		expect(text(a)[2]).toBe(shared[0]);
		expect(a.some((r) => "fold" in r)).toBe(false);
	});

	it("folds a spot only where both sides are unchanged", () => {
		const before = [...rows(20)].join("\n");
		const after = [...rows(10), "+       99 │ new", ...rows(20).slice(10)].join(
			"\n",
		);
		const [b, a] = foldPair(before, after);
		// Before keeps the rows around the spot where after has its new row.
		expect(text(b)).toContain(rows(20)[9]);
		expect(text(b)).toContain(rows(20)[10]);
		expect(b.length).toBe(a.length - 1);
	});

	it("ignores a renumbered piece on a heading, not on a code row", () => {
		const [, h] = foldPair(
			"── piece 3, of cluster 2 ──",
			"── piece 4, of cluster 5 ──",
		);
		expect(h).toEqual([
			{ line: "── piece 4, of cluster 5 ──", changed: false },
		]);
		const [, c] = foldPair("+        1 │ piece 3", "+        1 │ piece 4");
		expect(c).toEqual([{ line: "+        1 │ piece 4", changed: true }]);
	});
});

describe("score-diff: featured cases and extra counts", () => {
	const ch = (id: string) => ({
		id,
		verdict: "improved" as const,
		why: "",
		tags: [],
		views: [],
		statsBefore: zeroStats(),
		statsAfter: zeroStats(),
	});
	it("puts featured cases first and open, the other improved ones collapsed, and shows extra counts", () => {
		const page = htmlReport([ch("plain"), ch("star")], {
			compared: 2,
			featured: new Set(["star"]),
			counts: [["lost lines", 0]],
		});
		expect(page.indexOf("<code>star</code>")).toBeLessThan(
			page.indexOf("<code>plain</code>"),
		);
		expect(page).toMatch(
			/<details class="case improved" open>\n<summary><span class="dot" aria-hidden="true"><\/span><code>star/,
		);
		expect(page).toMatch(
			/<details class="case improved">\n<summary><span class="dot" aria-hidden="true"><\/span><code>plain/,
		);
		expect(page).toContain("<b>0</b><span>lost lines</span>");
		// None featured: every case open.
		expect(
			htmlReport([ch("plain")], { compared: 1, featured: new Set() }),
		).toContain('<details class="case improved" open>');
	});
});

function zeroStats() {
	return {
		rows: 0,
		runs: 0,
		pairs: 0,
		apart: 0,
		tildeTwo: 0,
		tildeOne: 0,
		groups: 0,
		marked: 0,
		lost: 0,
		readMarked: 0,
	};
}

describe("score-diff: a piece's rest", () => {
	it("says how many lines a piece shows beyond its cluster's, on a build whose pieces carry a rest", async () => {
		const del: DiffLine = {
			kind: "del",
			oldNo: 3,
			text: "old",
			clusterKey: "k",
		};
		const add: DiffLine = {
			kind: "add",
			newNo: 3,
			text: "new",
			clusterKey: "k",
		};
		const hunk = {
			oldStart: 3,
			oldCount: 1,
			newStart: 3,
			newCount: 1,
			lines: [del, add],
		};
		const piece = {
			hunk: 0,
			line: 0,
			key: "k",
			owns: [[0, 1]] as [number, number][],
			old: [[3, 4]] as [number, number][],
			new: [[3, 4]] as [number, number][],
			rest: { old: [[3, 4]] as [number, number][], new: [] },
		};
		const file = {
			path: "a.ts",
			hunks: [hunk],
			pieces: new Map([[del, piece]]),
			wsOnly: new Set<string>(),
			marked: new Set<DiffLine>(),
			prose: false,
		};
		const view = {
			diff: "since",
			ignoreWhitespace: false,
			layout: "unified",
		} as const;
		const { text } = await renderFile(file, view);
		expect(text.split("\n")[1]).toBe(
			"── piece 1, of cluster 1, owns 1, rest 1 ──",
		);
	});
});
