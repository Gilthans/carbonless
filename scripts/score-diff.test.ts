import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DiffLine } from "../src/shared/types";
import { createSeedRepo } from "../test/fixtures/score-diff/seed";
import { GIT_TEST_TIMEOUTS, type GitFixture } from "../test/git-fixture";
import {
	type CaseRun,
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
	renderFile,
	replayCorpus,
	report,
	type Stats,
	tally,
} from "./score-diff";
import { changedHunks, changedLines, htmlReport } from "./score-diff-html";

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
			"cases[4] (x): expect[2]: needs exactly one of pair, noPair, tilde, words",
			"cases[4] (x): expect[3]: words: one of old or new, a line number",
			"cases[4] (x): expect[4]: views: layout: unified or side-by-side",
			'cases[4] (x): expect[5]: tilde: only in views with Ignore whitespace on (views: { "ignoreWhitespace": true })',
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

	it("counts a pair drawn apart once, side by side as unified (CAR-442's pairs sit in two runs)", () => {
		const stats = run.cases.find((c) => c.id === "car-442/marked")?.stats;
		expect(stats?.["since/nows/uni"]?.apart).toBe(5);
		expect(stats?.["since/nows/sbs"]?.apart).toBe(5);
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
			new Set(["CAR-429", "CAR-442", "CAR-220", "CAR-221", "CAR-88"]),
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

	it("draws one-sided ~ rows, pieces and their folds (CAR-429, PS1 marked)", () => {
		expect(view("car-429/marked", "since/ws/uni")).toMatchInlineSnapshot(`
			"@@ -1,8 +1,10 @@
			     1   1 │ export function run(a: boolean, b: boolean) {
			     2   2 │ ⇥start();
			── piece 1, since only, removed ──
			-    3    ✓│ ⇥if (a && b) {
			── piece 2, since only, removed, whitespace only, folded ──
			~-   4    ✓│ ⇥⇥f();
			~-   5    ✓│ ⇥⇥h();
			── piece 3, of cluster 1, owns 2 ──
			+        3 │ ⇥if (a) {
			+        4 │ ⇥⇥if (b) {
			── piece 4, of cluster 1, owns 2, whitespace only, folded ──
			~+       5 │ ⇥⇥⇥f();
			~+       6 │ ⇥⇥⇥h();
			── piece 5, of cluster 1, owns 1 ──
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
			── piece 1, of cluster 1, owns 5 ──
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

	it("draws pairs drawn apart, and side by side a row per table row (CAR-442)", () => {
		expect(view("car-442/marked", "since/nows/uni")).toMatchInlineSnapshot(`
			"@@ -1,7 +1,7 @@
			     1   1 │ export const config = {};
			── piece 1, since only, removed ──
			-    2    ✓│ const MAX = ⟦10⟧;  ⇄+2 apart
			── piece 2, since only, removed, whitespace only ──
			-    3    ✓│   ⇄+3 apart
			── piece 3, of cluster 1, owns 1 ──
			-    4    ✓│ // ⟦old⟧ note  ⇄+4 apart
			-    5    ✓│ const ⟦A⟧ = new ⟦Map⟧([  ⇄+5 apart
			-    6    ✓│ ⇥⟦[⟧1,⟦ "one"],⟧  ⇄+6 apart
			+        2 │ const MAX = ⟦50⟧;  ⇄-2 apart
			── piece 4, of cluster 1, owns 1, whitespace only ──
			+        3 │ ⟦⇥⟧  ⇄-3 apart
			── piece 5, of cluster 1, owns 3 ──
			+        4 │ // ⟦new⟧ note  ⇄-4 apart
			+        5 │ const ⟦B⟧ = new ⟦Set⟧([  ⇄-5 apart
			+        6 │ ⇥1,  ⇄-6 apart
			     7   7 │ ]);"
		`);
		expect(view("car-442/marked", "since/nows/sbs")).toMatchInlineSnapshot(`
			"@@ -1,7 +1,7 @@
			   1   export const config = {}; │    1  export const config = {};
			── piece 1, since only, removed ──
			   2 -✓const MAX = ⟦10⟧;         │   ⇄+2 apart
			── piece 2, since only, removed, whitespace only ──
			   3 -✓                          │   ⇄+3 apart
			── piece 3, of cluster 1, owns 1 ──
			   4 -✓// ⟦old⟧ note             │    2 + const MAX = ⟦50⟧;  ⇄+4 apart  ⇄-2 apart
			   5 -✓const ⟦A⟧ = new ⟦Map⟧([   │   ⇄+5 apart
			   6 -✓⇥⟦[⟧1,⟦ "one"],⟧          │   ⇄+6 apart
			── piece 4, of cluster 1, owns 1, whitespace only ──
			                                 │    3 + ⟦⇥⟧  ⇄-3 apart
			── piece 5, of cluster 1, owns 3 ──
			                                 │    4 + // ⟦new⟧ note  ⇄-4 apart
			                                 │    5 + const ⟦B⟧ = new ⟦Set⟧([  ⇄-5 apart
			                                 │    6 + ⇥1,  ⇄-6 apart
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
			── cluster 2, whitespace only, folded ──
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
				cases: seed.cases.filter((c) => c.id.startsWith("car-442/")),
			};
			writeFileSync(corpus, JSON.stringify(one));
			expect(
				await main([corpus, "--repo", repo.path, "--out", out, "--quiet"]),
			).toBe(0);
			const first = JSON.parse(
				readFileSync(join(out, "score-diff.json"), "utf8"),
			) as DiffRun;
			expect(first.cases.map((c) => c.id)).toEqual([
				"car-442/marked",
				"car-442/unmarked",
			]);
			// An earlier build that drew -2 and +2 together: the marked case now fails it.
			const earlier = structuredClone(first);
			const marked = earlier.cases[0] as CaseRun;
			marked.views["since/nows/uni"] = "(an earlier rendering)";
			for (const k of marked.checks) if (k.index === 0) k.ok = true;
			const previous = join(out, "previous.json");
			writeFileSync(previous, JSON.stringify(earlier));
			const html = join(out, "report.html");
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
					"--quiet",
				]),
			).toBe(0);
			const printed = log.mock.calls.map((c) => c.join(" ")).join("\n");
			expect(printed).toContain(
				"compared: 2 case(s), 1 changed (improved 0, worse 1, unclear 0, unlabelled 0)",
			);
			expect(printed).toContain(
				"== car-442/marked: worse (now fails #0 since/nows/uni",
			);
			expect(printed).toContain(
				"--- since/nows/uni before\n(an earlier rendering)\n--- since/nows/uni after\n@@ -1,7 +1,7 @@",
			);
			const page = readFileSync(html, "utf8");
			expect(page).toContain("<title>Diff corpus comparison</title>");
			expect(page).toContain("car-442/marked");
			expect(page).toContain("const MAX = <mark>50</mark>;");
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
	it("leaves out the hunks before and after share, saying how many", () => {
		const h = (n: number, body: string) => `@@ -${n},1 +${n},1 @@\n${body}`;
		const before = [h(1, "a"), h(5, "b"), h(9, "c"), h(12, "d")].join("\n");
		const after = [h(1, "a"), h(5, "B"), h(9, "c"), h(12, "d")].join("\n");
		expect(changedHunks(before, after)).toEqual([
			["… 1 unchanged hunk(s)", h(5, "b"), "… 2 unchanged hunk(s)"].join("\n"),
			["… 1 unchanged hunk(s)", h(5, "B"), "… 2 unchanged hunk(s)"].join("\n"),
		]);
		// Hunks that don't line up: all of it.
		expect(changedHunks(before, h(1, "a"))).toEqual([before, h(1, "a")]);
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
