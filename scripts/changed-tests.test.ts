import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
	escapeRegex,
	planRuns,
	scanSpec,
} from "./changed-tests.mjs";
import { isFullRun } from "./queue-line.mjs";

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
		titles(changedTests({ cwd: repo?.path, base: "base", env: testGitEnv() }));
	const write = (file: string, content: string) =>
		writeFileSync(join(repo?.path ?? "", file), content);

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

	it("each test's grep matches it alone", () => {
		setup();
		write("e2e/x.spec.ts", spec({ ...base, a: "2;", "c (x.y)": "3;" }));
		const tests = changedTests({
			cwd: repo?.path,
			base: "base",
			env: testGitEnv(),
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

	it("CRB_NO_PHONE: no phone runs; a phone-only test has none", () => {
		const runs = planRuns([t("a"), t("c", { skipsDesktop: true })], {
			noPhone: true,
		});
		expect(runs.map((r) => r.projects)).toEqual([["chromium"]]);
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
	const plan = (...specCounts: number[]) =>
		JSON.stringify(
			specCounts.map((n) => ({
				projects: ["chromium"],
				specs: Array.from({ length: n }, (_, i) => `e2e/${i}.spec.ts`),
				grep: "x",
				tests: [],
			})),
		);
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
	});
});
