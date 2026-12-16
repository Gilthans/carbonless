import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
	testGitEnv,
} from "../test/git-fixture";
import {
	type ChangedTest,
	changedLines,
	changedTests,
	checkRuns,
	escapeRegex,
	planRuns,
	playwrightLayout,
	scanSpec,
} from "./changed-tests.mjs";
import { isFullRun, joinLine, writeWorkers } from "./queue-line.mjs";

/** Playwright's grep title for a test, as the runner builds it. */
const grepTitle = (project: string, file: string, titles: string[]) =>
	["", project, file, ...titles].join(" ");
/** Playwright's -g: case-insensitive, unanchored (util.js forceRegExp). */
const matches = (grep: string, title: string) =>
	new RegExp(grep, "gi").test(title);

describe("scanSpec", () => {
	it("finds tests with their describe path and line range", () => {
		const src = [
			'import { test } from "./fixtures";', // 1
			"", // 2
			'test("top level", async ({ page }) => {', // 3
			"\tawait page.goto('/');", // 4
			"});", // 5
			'test.describe("Group", () => {', // 6
			"\ttest(`inner one`, async () => {});", // 7
			'\ttest.describe("Nested", () => {', // 8
			"\t\ttest('deep', async () => {", // 9
			"\t\t\tconst re = /[({]/;", // 10
			'\t\t\tconst s = "a ) } ]";', // 11
			"\t\t\t// a comment with ( and {", // 12
			"\t\t});", // 13
			"\t});", // 14
			"});", // 15
		].join("\n");
		const { tests } = scanSpec(src);
		expect(tests.map((t) => [t.title, t.start, t.end])).toEqual([
			["top level", 3, 5],
			["Group › inner one", 7, 7],
			["Group › Nested › deep", 9, 13],
		]);
	});

	it("reads titles' escapes and template substitutions", () => {
		const src = [
			"test('it\\'s \"quoted\" (a.b)', async () => {});",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a spec's source
			"for (const k of ['a', 'b']) test(`marks ${k} lines`, async () => {});",
			"test(name, async () => {});",
		].join("\n");
		const { tests } = scanSpec(src);
		expect(tests.map((t) => t.titles)).toEqual([
			[escapeRegex(`it's "quoted" (a.b)`)],
			["marks .* lines"],
			[".*"],
		]);
	});

	it("knows tests declared on a test.extend", () => {
		const src = [
			"const ownTest = test.extend({ crbServer: 'own' });",
			"ownTest('own server', async () => {});",
			"other('not a test', async () => {});",
		].join("\n");
		expect(scanSpec(src).tests.map((t) => t.title)).toEqual(["own server"]);
	});

	it("knows which tests skip the phone or the desktop", () => {
		const src = [
			'test.describe("phone only", () => {',
			"\ttest.skip(({ isMobile }) => !isMobile, 'the phone layout');",
			"\ttest('a', async () => {});",
			"});",
			"test('b', async ({ isMobile }) => {",
			"\ttest.skip(isMobile, 'keyboard');",
			"});",
			"test('c', async ({ isMobile }) => {",
			"\ttest.skip(isMobile && slow, 'unknown');",
			"});",
			"test.skip('d', async () => {});",
			"test.describe.skip('off', () => { test('e', async () => {}); });",
		].join("\n");
		const { tests } = scanSpec(src);
		expect(
			tests.map((t) => [t.title, t.skipsPhone, t.skipsDesktop, t.skipped]),
		).toEqual([
			["phone only › a", false, true, false],
			["b", true, false, false],
			["c", false, false, false],
			["d", false, false, true],
			["off › e", false, false, true],
		]);
	});
});

describe("scanSpec, past what used to lose it", () => {
	it("a regex with a quote, backtick or brace inside a title's substitution", () => {
		const src = [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a spec's source
			'test(`a ${s.replace(/\'/g, "")} z`, async () => {});',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a spec's source
			"test(`q ${s.replace(/`/g, '')} z`, async () => {});",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a spec's source
			"test(`r ${s.replace(/}/g, '')} z`, async () => {});",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a spec's source
			"test(`n ${`in ${x / 2}`} z`, async () => {});",
			'test("b", async () => {});',
			'test("c", async () => {});',
		].join("\n");
		expect(scanSpec(src).tests.map((t) => t.titles)).toEqual([
			["a .* z"],
			["q .* z"],
			["r .* z"],
			["n .* z"],
			["b"],
			["c"],
		]);
	});

	it("test.fail(name, fn) with a variable title is a test; test.skip(cond, why) isn't", () => {
		const src = [
			"test.fail(name, async () => {});",
			"test.fixme(other, async () => {});",
			"test.skip(cond, 'why');",
			"test('t', async () => {});",
		].join("\n");
		expect(scanSpec(src).tests.map((t) => [t.titles, t.skipped])).toEqual([
			[[".*"], false],
			[[".*"], true],
			[["t"], false],
		]);
	});

	it("knows tests on an import alias of test and its extend", () => {
		const src = [
			'import { expect, test as base } from "./fixtures";',
			"const t = base.extend({ x: 1 });",
			"base('on the alias', async () => {});",
			"t('on its extend', async () => {});",
		].join("\n");
		expect(scanSpec(src).tests.map((t) => t.title)).toEqual([
			"on the alias",
			"on its extend",
		]);
	});
});

describe("escapeRegex", () => {
	it("makes a title match itself, and not one it is a prefix of", () => {
		const titles = [
			'a title (with parens) and a.dot, "quotes" and $1 [x] {y} a|b *?+^\\/',
			"Pass to… suggests",
		];
		for (const t of titles) {
			const grep = ` x\\.spec\\.ts ${escapeRegex(t)}(?: @\\S+)*$`;
			expect(matches(grep, grepTitle("chromium", "x.spec.ts", [t]))).toBe(true);
			expect(
				matches(grep, grepTitle("chromium", "x.spec.ts", [`${t} too`])),
			).toBe(false);
			expect(matches(grep, grepTitle("chromium", "y.spec.ts", [t]))).toBe(
				false,
			);
		}
	});
});

describe("changedLines", () => {
	it("reads added lines and deletion gaps from -U0 hunks", () => {
		const diff = ["@@ -3 +3 @@", "@@ -10,2 +10,0 @@", "@@ -20,0 +19,3 @@"].join(
			"\n",
		);
		const { lines, gaps } = changedLines(diff);
		expect([...lines]).toEqual([3, 19, 20, 21]);
		expect(gaps).toEqual([10]);
	});
});

/**
 * The fixture repo's config below, as playwrightLayout reads it; the
 * fixture mirrors the real config, so this is the real one's layout too.
 * A project with a testDir of its own added to playwright.config.ts fails
 * "reads the repo's real playwright.config.ts" by design: add it here.
 */
const FIXTURE_LAYOUT = {
	rootDir: "e2e",
	dirs: [
		{ dir: "extension/e2e/", project: "extension" },
		{ dir: "e2e/", project: null },
	],
};

describe("playwrightLayout", () => {
	vi.setConfig(GIT_TEST_TIMEOUTS);
	const root = join(import.meta.dirname, "..");

	// CAR-554: the real config's testDir became a constant, and reading its
	// text broke `--changed`. This reads the repo's own config, whatever its
	// shape.
	it("reads the repo's real playwright.config.ts", () => {
		expect(playwrightLayout(root)).toEqual(FIXTURE_LAYOUT);
	});

	it("--changed works against the real config", () => {
		expect(() => changedTests({ cwd: root, base: "HEAD" })).not.toThrow();
	});

	it("leaves the queue's held run's ticket alone", () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-layout-queue-"));
		const me = joinLine(dir, { full: false });
		try {
			writeWorkers(me.path, 99);
			const before = readFileSync(me.path, "utf8");
			playwrightLayout(root, {
				...process.env,
				CRB_QUEUE_HELD: "1",
				CRB_QUEUE_MY_TICKET: me.path,
			});
			expect(readFileSync(me.path, "utf8")).toBe(before);
		} finally {
			me.leave();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("an inherited PLAYWRIGHT_JSON_OUTPUT_*: still reads, never writes there", () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-layout-json-"));
		const file = join(dir, "report.json");
		try {
			writeFileSync(file, '{"vitest":"report"}');
			expect(
				playwrightLayout(root, {
					...process.env,
					PLAYWRIGHT_JSON_OUTPUT_FILE: file,
					PLAYWRIGHT_JSON_OUTPUT_NAME: "named.json",
					PLAYWRIGHT_JSON_OUTPUT_DIR: dir,
				}),
			).toEqual(FIXTURE_LAYOUT);
			expect(readFileSync(file, "utf8")).toBe('{"vitest":"report"}');
			expect(existsSync(join(dir, "named.json"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a config Playwright can't load: fails loudly", () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-layout-test-"));
		try {
			writeFileSync(
				join(dir, "playwright.config.ts"),
				'throw new Error("broken config");\n',
			);
			expect(() => playwrightLayout(dir)).toThrow(/broken config/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("changedTests", () => {
	vi.setConfig(GIT_TEST_TIMEOUTS);
	let repo: GitFixture | undefined;
	afterEach(() => repo?.cleanup());

	const spec = (bodies: Record<string, string>, extra = "") =>
		[
			'import { test } from "./fixtures";',
			"",
			"const helper = () => 1;",
			"",
			'test.describe("D", () => {',
			"\ttest.beforeEach(async () => {});",
			...Object.entries(bodies).flatMap(([title, body]) => [
				`\ttest(${JSON.stringify(title)}, async () => {`,
				`\t\t${body}`,
				"\t\texpect(helper()).toBe(1);",
				"\t});",
			]),
			"});",
			extra,
		].join("\n");
	const base = { a: "const x = 1;", b: "const y = 2;", "c (x.y)": "go();" };

	const setup = () => {
		repo = createGitFixture([
			{
				message: "base",
				files: {
					"e2e/fixtures.ts": "export const test = 1;\n",
					"e2e/x.spec.ts": spec(base),
					"e2e/y.spec.ts": spec({ other: "1;" }),
					"extension/e2e/ext.spec.ts": spec({ ext: "1;" }),
					// The shape of the real config: specs named from the top
					// testDir (a constant, as there: CAR-554), a project with
					// its own. Playwright loads it (no imports to resolve).
					"playwright.config.ts": [
						'const TEST_DIR = "e2e";',
						"export default {",
						"\ttestDir: TEST_DIR,",
						"\tprojects: [",
						'\t\t{ name: "chromium" },',
						'\t\t{ name: "extension", testDir: "extension/e2e" },',
						"\t],",
						"};",
					].join("\n"),
					"src/app.ts": "1\n",
				},
			},
		]);
		const git = (...a: string[]) =>
			execFileSync("git", a, { cwd: repo?.path, env: testGitEnv() });
		git("branch", "base");
		git("checkout", "-q", "-b", "work");
		return git;
	};
	const titles = (tests: ChangedTest[]) =>
		tests.map((t) => `${t.file} › ${t.title}`);
	const changed = () =>
		titles(
			changedTests({
				cwd: repo?.path,
				base: "base",
				env: testGitEnv(),
				layout: FIXTURE_LAYOUT,
			}),
		);
	const write = (file: string, content: string) =>
		writeFileSync(join(repo?.path ?? "", file), content);

	it("the fixture's config, through Playwright: its layout", () => {
		setup();
		expect(playwrightLayout(repo?.path ?? "", testGitEnv())).toEqual(
			FIXTURE_LAYOUT,
		);
	});

	it("nothing changed: no tests", () => {
		setup();
		expect(changed()).toEqual([]);
	});

	it("a body changed but not its title: that test, uncommitted too", () => {
		setup();
		write("e2e/x.spec.ts", spec({ ...base, b: "const y = 3;" }));
		expect(changed()).toEqual(["e2e/x.spec.ts › D › b"]);
	});

	it("a line deleted inside a test: that test", () => {
		setup();
		write("e2e/x.spec.ts", spec(base).replace("\t\tgo();\n", ""));
		expect(changed()).toEqual(["e2e/x.spec.ts › D › c (x.y)"]);
	});

	it("a new test, committed: only it", () => {
		const git = setup();
		write("e2e/x.spec.ts", spec({ ...base, "new one": "1;" }));
		git("commit", "-qam", "new test");
		expect(changed()).toEqual(["e2e/x.spec.ts › D › new one"]);
	});

	it("a helper, a shared fixture or source changed: no test", () => {
		setup();
		write("e2e/x.spec.ts", spec(base).replace("=> 1;", "=> 2;"));
		write("e2e/fixtures.ts", "export const test = 2;\n");
		write("src/app.ts", "2\n");
		expect(changed()).toEqual([]);
	});

	it("a describe's hook changed: every test in that describe", () => {
		setup();
		write(
			"e2e/x.spec.ts",
			spec(base).replace(
				"beforeEach(async () => {})",
				"beforeEach(async () => { go(); })",
			),
		);
		expect(changed()).toEqual([
			"e2e/x.spec.ts › D › a",
			"e2e/x.spec.ts › D › b",
			"e2e/x.spec.ts › D › c (x.y)",
		]);
	});

	it("an untracked spec: all its tests", () => {
		setup();
		write("e2e/z.spec.ts", spec({ fresh: "1;", also: "2;" }));
		expect(changed()).toEqual([
			"e2e/z.spec.ts › D › fresh",
			"e2e/z.spec.ts › D › also",
		]);
	});

	it("diffs against the merge-base: what the base gained since isn't ours", () => {
		const git = setup();
		git("checkout", "-q", "base");
		write("e2e/y.spec.ts", spec({ other: "2;" }));
		git("commit", "-qam", "base moves on");
		git("checkout", "-q", "work");
		write("e2e/x.spec.ts", spec({ ...base, a: "const x = 9;" }));
		expect(changed()).toEqual(["e2e/x.spec.ts › D › a"]);
	});

	it("warns when the scanner finds fewer tests than a plain search", () => {
		setup();
		// A regex after `)` reads as a division here: its backtick swallows
		// the rest of the file.
		write(
			"e2e/x.spec.ts",
			`${spec({ ...base, a: "if (ok) /\\`/.test(s);" })}\ntest("after", async () => {});\n`,
		);
		const warnings: string[] = [];
		changedTests({
			cwd: repo?.path,
			base: "base",
			env: testGitEnv(),
			layout: FIXTURE_LAYOUT,
			onWarn: (m) => warnings.push(m),
		});
		expect(warnings).toEqual([
			expect.stringMatching(
				/found \d+ of at least 4 tests in e2e\/x\.spec\.ts/,
			),
		]);
	});

	it("flake-check --changed plans for itself outside a held slot, whatever CRB_FLAKE_PLAN says", () => {
		setup();
		write("e2e/x.spec.ts", spec({ ...base, b: "const y = 3;" }));
		const out = execFileSync(
			process.execPath,
			[
				join(import.meta.dirname, "flake-check.mjs"),
				"--changed",
				"base",
				"--list",
			],
			{
				cwd: repo?.path,
				encoding: "utf8",
				env: testGitEnv({
					CRB_FLAKE_PLAN: join(repo?.path ?? "", "stale-plan.json"),
					CRB_QUEUE_HELD: "",
					CRB_NO_PHONE: "1",
				}),
			},
		);
		expect(out).toContain("1 new or changed e2e test(s)");
		expect(out).toContain("CRB_NO_PHONE=1 is ignored");
		expect(out).toContain("chromium + phone:\n    e2e/x.spec.ts › D › b");
	});

	it("an extension test: its project, named from the config's top testDir", () => {
		setup();
		write("extension/e2e/ext.spec.ts", spec({ ext: "2;" }));
		const [t, ...rest] = changedTests({
			cwd: repo?.path,
			base: "base",
			env: testGitEnv(),
			layout: FIXTURE_LAYOUT,
		});
		expect(rest).toEqual([]);
		expect(t).toMatchObject({
			file: "extension/e2e/ext.spec.ts",
			project: "extension",
			title: "D › ext",
		});
		// Playwright's grep title for it (checked against --list).
		const title = " extension ../extension/e2e/ext.spec.ts D ext";
		expect(matches(t?.grep ?? "", title)).toBe(true);
		expect(matches(t?.grep ?? "", " extension ext.spec.ts D ext")).toBe(false);
	});

	it("each test's grep matches it alone", () => {
		setup();
		write("e2e/x.spec.ts", spec({ ...base, a: "2;", "c (x.y)": "3;" }));
		const tests = changedTests({
			cwd: repo?.path,
			base: "base",
			env: testGitEnv(),
			layout: FIXTURE_LAYOUT,
		});
		const all = Object.keys(base);
		for (const t of tests) {
			const own = t.title.replace("D › ", "");
			for (const other of all) {
				expect(
					matches(t.grep, grepTitle("chromium", "x.spec.ts", ["D", other])),
					`${t.title} vs ${other}`,
				).toBe(other === own);
			}
		}
	});
});

describe("planRuns", () => {
	const t = (title: string, over: Partial<ChangedTest> = {}): ChangedTest => ({
		file: "e2e/x.spec.ts",
		project: null,
		title,
		grep: ` x\\.spec\\.ts ${escapeRegex(title)}$`,
		skipsPhone: false,
		skipsDesktop: false,
		...over,
	});

	it("groups by projects: both, desktop only, phone only, the extension's", () => {
		const runs = planRuns([
			t("a"),
			t("b", { skipsPhone: true }),
			t("c", { skipsDesktop: true, file: "e2e/y.spec.ts" }),
			t("d"),
			t("e", { project: "extension", file: "extension/e2e/ext.spec.ts" }),
		]);
		expect(runs.map((r) => [r.projects, r.specs, r.tests.length])).toEqual([
			[["chromium", "phone"], ["e2e/x.spec.ts"], 2],
			[["chromium"], ["e2e/x.spec.ts"], 1],
			[["phone"], ["e2e/y.spec.ts"], 1],
			[["extension"], ["extension/e2e/ext.spec.ts"], 1],
		]);
		const both = runs[0]?.grep ?? "";
		expect(matches(both, " chromium x.spec.ts d")).toBe(true);
		expect(matches(both, " chromium x.spec.ts b")).toBe(false);
	});

	it("ignores CRB_NO_PHONE; a test that seems to skip both runs on both, noted", () => {
		process.env.CRB_NO_PHONE = "1";
		try {
			const runs = planRuns([
				t("a"),
				t("c", { skipsDesktop: true }),
				t("both", { skipsDesktop: true, skipsPhone: true }),
			]);
			expect(
				runs.map((r) => [r.projects, r.tests.map((x) => x.note ?? "")]),
			).toEqual([
				[
					["chromium", "phone"],
					["", expect.stringContaining("skip both")],
				],
				[["phone"], [""]],
			]);
		} finally {
			delete process.env.CRB_NO_PHONE;
		}
	});

	it("splits a group whose grep would be too long for argv, by spec", () => {
		const long = "x".repeat(1000);
		const tests = Array.from({ length: 80 }, (_, i) =>
			t(`${long} ${i}`, { file: `e2e/${i % 4}.spec.ts` }),
		);
		const runs = planRuns(tests);
		expect(runs.length).toBeGreaterThan(1);
		for (const r of runs) {
			expect(r.grep.length).toBeLessThanOrEqual(32 * 1024);
			expect(r.specs).toHaveLength(1);
		}
		expect(runs.flatMap((r) => r.tests).length).toBe(80);
	});
});

describe("checkRuns", () => {
	const grep = (file: string, title: string) =>
		` ${escapeRegex(file)} ${escapeRegex(title)}(?: @\\S+)*$`;
	const run = {
		projects: ["chromium", "phone"],
		specs: ["e2e/x.spec.ts"],
		grep: "",
		tests: [
			{ name: "e2e/x.spec.ts › a", grep: grep("x.spec.ts", "a") },
			{ name: "e2e/x.spec.ts › b", grep: grep("x.spec.ts", "b") },
		],
	};
	const result = (projectName: string, status: string) => ({
		projectName,
		status,
	});
	const report = {
		suites: [
			{
				title: "x.spec.ts",
				specs: [
					{
						title: "a",
						tests: [
							result("chromium", "expected"),
							result("chromium", "unexpected"),
							result("phone", "skipped"),
						],
					},
					// b: its grep missed it on the phone.
					{ title: "b", tests: [result("chromium", "expected")] },
					// A title ending in "@@": Playwright's tag "@@", "@" in JSON.
					{
						title: "c its @@",
						tags: ["@"],
						tests: [result("chromium", "expected")],
					},
				],
			},
		],
	};

	it("counts each planned test's runs per project, a skip apart", () => {
		expect(checkRuns(report, run).rows).toEqual([
			{
				name: "e2e/x.spec.ts › a",
				note: undefined,
				cells: {
					chromium: { passed: 1, runs: 2, skipped: 0 },
					phone: { passed: 0, runs: 0, skipped: 1 },
				},
			},
			{
				name: "e2e/x.spec.ts › b",
				note: undefined,
				cells: {
					chromium: { passed: 1, runs: 1, skipped: 0 },
					phone: { passed: 0, runs: 0, skipped: 0 },
				},
			},
		]);
	});

	it("reads tags as the JSON report gives them, without their @", () => {
		const c = {
			...run,
			projects: ["chromium"],
			tests: [{ name: "c", grep: grep("x.spec.ts", "c its @@") }],
		};
		expect(checkRuns(report, c).missing).toEqual([]);
	});

	it("names a planned test with no run on a planned project; no report misses all", () => {
		expect(checkRuns(report, run).missing).toEqual([
			{ name: "e2e/x.spec.ts › b", project: "phone" },
		]);
		expect(checkRuns(null, run).missing).toHaveLength(4);
	});
});

describe("the queue's count for --changed", () => {
	const node = process.execPath;
	const flake = [
		node,
		"/t/scripts/flake-check.mjs",
		"--changed",
		"origin/master",
	];
	const dir = mkdtempSync(join(tmpdir(), "crb-plan-test-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	let n = 0;
	/** A plan file with runs of these many specs; its path. */
	const plan = (...specCounts: number[]) => {
		const path = join(dir, `plan-${n++}.json`);
		writeFileSync(
			path,
			JSON.stringify(
				specCounts.map((k) => ({
					projects: ["chromium"],
					specs: Array.from({ length: k }, (_, i) => `e2e/${i}.spec.ts`),
					grep: "x",
					tests: [],
				})),
			),
		);
		return path;
	};
	const full = ([cmd, ...args]: string[], env: NodeJS.ProcessEnv) =>
		isFullRun(cmd ?? "", args, { env });

	it("counts the planned runs' spec files × runs", () => {
		expect(full([...flake, "--runs", "10"], { CRB_FLAKE_PLAN: plan(1) })).toBe(
			false,
		);
		expect(
			full([...flake, "--runs", "10"], { CRB_FLAKE_PLAN: plan(1, 1) }),
		).toBe(true);
		expect(full([...flake, "--runs", "5"], { CRB_FLAKE_PLAN: plan(2) })).toBe(
			false,
		);
		expect(full([...flake, "--runs", "5"], { CRB_FLAKE_PLAN: plan(3) })).toBe(
			true,
		);
	});

	it("no plan to read: full", () => {
		expect(full([...flake, "--runs", "1"], {})).toBe(true);
		expect(
			full([...flake, "--runs", "1"], { CRB_FLAKE_PLAN: join(dir, "none") }),
		).toBe(true);
	});
});
