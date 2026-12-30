import { describe, expect, it } from "vitest";
import {
	assertPlayground,
	type CaseDef,
	caseProblems,
	cleanGitEnv,
	code,
	fillBody,
	flatten,
	playgroundRepo,
	pushArgs,
	pushPlan,
	readmeRow,
	text,
	upsertReadmeRow,
} from "./case";
import carriedLinesTick from "./cases/carried-lines-tick";
import chaptersMechanical from "./cases/chapters-mechanical";
import chaptersMixed from "./cases/chapters-mixed";
import chaptersPush from "./cases/chapters-push";
import splitLineCarry from "./cases/split-line-carry";

const def = (over: Partial<CaseDef> = {}): CaseDef => ({
	name: "probe",
	title: "probe: a title",
	body: "PS1 is {ps1}, PS2 is {ps2}.",
	readme: "A probe.",
	base: { message: "base", files: { "a.txt": text("a") } },
	patchsets: [
		{ message: "one", files: { "a.txt": text("a", "b") } },
		{ message: "two", files: { "b.txt": text("b") } },
	],
	...over,
});

describe("caseProblems", () => {
	it("passes the checked-in cases", () => {
		expect(caseProblems(carriedLinesTick)).toEqual([]);
		expect(caseProblems(splitLineCarry)).toEqual([]);
		expect(caseProblems(chaptersMixed)).toEqual([]);
		expect(caseProblems(chaptersMechanical)).toEqual([]);
		expect(caseProblems(chaptersPush)).toEqual([]);
	});

	it("names each problem", () => {
		const bad = def({
			name: "Bad Name",
			title: " ",
			patchsets: [
				{ message: "one", files: { "../x": "x" }, push: "amend" },
				{ message: "two", files: { "/abs": "x" }, push: "rebase" },
				{
					message: "three",
					files: { "a/./b": "x" },
					base: { message: "moved", files: {} },
				},
				{
					message: "",
					files: { ".git/config": "x", "a\nb": "x" },
					marks: [
						{ do: "tick", file: "a.txt", lines: [] },
						{ do: "review", file: "a.txt" } as never,
						{ do: "bogus" } as never,
					],
				},
			],
		});
		expect(caseProblems(bad)).toEqual([
			"name: lowercase letters, digits and dashes",
			"title: required",
			"PS1: the first patch set is an append",
			'PS1: "../x" must not have empty, . or .. parts',
			'PS2: "/abs" must be a relative path with forward slashes',
			"PS2: a rebase needs the base's move (base)",
			'PS3: "a/./b" must not have empty, . or .. parts',
			'PS3: a base move goes with push "rebase"',
			"PS4: a message is required",
			'PS4: ".git/config" must not be under .git',
			'PS4: "a\nb" must not have control characters',
			"PS4 mark 1: tick needs lines (their text)",
			"PS4 mark 2: review needs a cluster (a line's text)",
			'PS4 mark 3: unknown mark "bogus"',
		]);
	});

	it("wants a patch set", () => {
		expect(caseProblems(def({ patchsets: [] }))).toEqual([
			"patchsets: at least one",
		]);
	});
});

describe("pushPlan", () => {
	it("appends a commit per patch set on the one base commit", () => {
		const plan = pushPlan(def());
		expect(plan.map((p) => p.head.map((c) => c.message))).toEqual([
			["one"],
			["one", "two"],
		]);
		expect(plan.every((p) => p.base.length === 1 && !p.baseMoved)).toBe(true);
		expect(plan.map((p) => p.rewrite)).toEqual([false, false]);
	});

	it("dates commits from the case's date, an hour per patch set: rebuilds make the same commits", () => {
		const plan = pushPlan(def({ date: "2026-03-01T00:00:00Z" }));
		expect(plan[1]?.base[0]?.date).toBe("2026-03-01T00:00:00Z");
		expect(plan[1]?.head.map((c) => c.date)).toEqual([
			"2026-03-01T01:00:00Z",
			"2026-03-01T02:00:00Z",
		]);
		expect(pushPlan(def())).toEqual(pushPlan(def()));
	});

	it("amends the last commit, squashes every one, and force-pushes both", () => {
		const plan = pushPlan(
			def({
				patchsets: [
					{ message: "one", files: { "a.txt": "1\n" } },
					{ message: "two", files: { "b.txt": "2\n" } },
					{ message: "two again", files: { "c.txt": "3\n" }, push: "amend" },
					{ message: "all", files: { "a.txt": null }, push: "squash" },
				],
			}),
		);
		expect(plan[2]?.head.map((c) => c.message)).toEqual(["one", "two again"]);
		expect(plan[2]?.head[1]?.files).toEqual({ "b.txt": "2\n", "c.txt": "3\n" });
		expect(plan[3]?.head).toHaveLength(1);
		expect(plan[3]?.head[0]?.files).toEqual({
			"a.txt": null,
			"b.txt": "2\n",
			"c.txt": "3\n",
		});
		expect(plan.map((p) => p.rewrite)).toEqual([false, false, true, true]);
	});

	it("rebases: the base moves on by a commit and the branch's commits are replayed on it", () => {
		const plan = pushPlan(
			def({
				patchsets: [
					{ message: "one", files: { "a.txt": "1\n" } },
					{
						message: "only the base",
						files: {},
						push: "rebase",
						base: { message: "base moves", files: { "z.txt": "z\n" } },
					},
					{
						message: "after",
						files: { "a.txt": "2\n" },
						push: "rebase",
						base: { message: "again", files: { "y.txt": "y\n" } },
					},
				],
			}),
		);
		expect(plan[1]?.base.map((c) => c.message)).toEqual(["base", "base moves"]);
		expect(plan[1]?.head.map((c) => c.message)).toEqual(["one"]);
		expect(plan[1]?.baseMoved).toBe(true);
		expect(plan[1]?.rewrite).toBe(true);
		expect(plan[2]?.base.map((c) => c.message)).toEqual([
			"base",
			"base moves",
			"again",
		]);
		expect(plan[2]?.head.map((c) => c.message)).toEqual(["one", "after"]);
		// The base's move is dated before the patch set's own commit.
		expect(
			Date.parse(plan[2]?.base[2]?.date ?? "") <
				Date.parse(plan[2]?.head[1]?.date ?? ""),
		).toBe(true);
	});

	it("stops at --upto N, leaving that patch set's marks to the reviewer", () => {
		const marked = def({
			patchsets: [
				{
					message: "one",
					files: { "a.txt": "1\n" },
					marks: [{ do: "review-remaining" }],
				},
				{
					message: "two",
					files: { "a.txt": "2\n" },
					marks: [{ do: "review-remaining" }],
				},
				{ message: "three", files: { "a.txt": "3\n" } },
			],
		});
		const upto = pushPlan(marked, 2);
		expect(upto.map((p) => p.patchset)).toEqual([1, 2]);
		expect(upto.map((p) => p.marks.length)).toEqual([1, 0]);
		// The whole case: every patch set's own marks.
		expect(pushPlan(marked).map((p) => p.marks.length)).toEqual([1, 1, 0]);
		expect(pushPlan(marked, 3).map((p) => p.marks.length)).toEqual([1, 1, 0]);
		expect(() => pushPlan(marked, 0)).toThrow("--upto must be 1 to 3");
		expect(() => pushPlan(marked, 4)).toThrow("--upto must be 1 to 3");
		expect(() => pushPlan(marked, 1.5)).toThrow("--upto must be 1 to 3");
	});

	it("refuses a case with problems", () => {
		expect(() => pushPlan(def({ name: "" }))).toThrow(/name: lowercase/);
	});

	it("flattens a chain into one change, later commits winning", () => {
		expect(
			flatten([
				{ message: "a", files: { x: "1", y: "1" }, date: "" },
				{ message: "b", files: { x: null, z: "2" }, date: "" },
			]),
		).toEqual({ x: null, y: "1", z: "2" });
	});

	it("plans the ported cases' pushes", () => {
		expect(pushPlan(carriedLinesTick).map((p) => p.marks.length)).toEqual([
			1, 2, 0,
		]);
		expect(pushPlan(splitLineCarry, 2).map((p) => p.marks.length)).toEqual([
			1, 0,
		]);
	});
});

describe("code", () => {
	it("keeps the code as typed, without the first newline", () => {
		const v = "x";
		expect(code`
a\n\`b\` \${c} ${v}
`).toBe(`a\\n\`b\` \${c} x\n`);
	});
});

describe("chapters-push (CAR-540)", () => {
	const [ps1, ps2] = pushPlan(chaptersPush).map((p) => flatten(p.head));
	const lines = (s: string | null | undefined) => (s ?? "").split("\n");

	it("adds one line inside TokenBucket.take and one inside the 429 branch: lines between kept lines", () => {
		for (const path of ["src/limit/bucket.ts", "src/api/middleware.ts"]) {
			const before = lines(ps1?.[path]);
			const after = lines(ps2?.[path]);
			expect(after.length, path).toBe(before.length + 1);
			const at = after.findIndex((l, i) => l !== before[i]);
			// Between two of PS1's lines, never appended at the end.
			expect(at, path).toBeGreaterThan(0);
			expect(at, path).toBeLessThan(before.length - 1);
			expect([...after.slice(0, at), ...after.slice(at + 1)], path).toEqual(
				before,
			);
		}
	});

	it("adds a file PS1 hadn't", () => {
		expect(ps1?.["src/limit/store.ts"]).toBeUndefined();
		expect(ps2?.["src/limit/store.ts"]).toContain("class RedisStore");
	});

	it("names no later head in its body: the first build stops at PS1", () => {
		expect(chaptersPush.body).toContain("{ps1}");
		expect(chaptersPush.body).not.toMatch(/\{ps[2-9]\}/);
	});
});

describe("fillBody", () => {
	it("puts each patch set's short SHA in", () => {
		expect(fillBody(def().body, ["a".repeat(40), "b".repeat(40)])).toBe(
			"PS1 is aaaaaaa, PS2 is bbbbbbb.",
		);
		expect(fillBody("{ps9} stays", ["a".repeat(40)])).toBe("{ps9} stays");
	});
});

describe("playgrounds", () => {
	it("writes only to the gallery and scratch repos", () => {
		expect(playgroundRepo(undefined)).toBe("Gilthans/carbonless-gallery");
		expect(playgroundRepo("scratch")).toBe("Gilthans/carbonless-scratch");
		expect(() => playgroundRepo("carbonless")).toThrow(
			"--repo must be gallery or scratch",
		);
		expect(() => playgroundRepo("toString")).toThrow(
			"--repo must be gallery or scratch",
		);
		expect(assertPlayground("gilthans/Carbonless-Gallery")).toBe(
			"gilthans/Carbonless-Gallery",
		);
		for (const repo of [
			"Gilthans/carbonless",
			"Gilthans/carbonless-gallery-x",
			"someone/carbonless-gallery",
			"",
		]) {
			expect(() => assertPlayground(repo)).toThrow(/refusing to write/);
		}
	});
});

describe("the README row", () => {
	const readme = [
		"# gallery",
		"",
		"| Case | PR | What it shows |",
		"|---|---|---|",
		"| one | #1 | First. |",
		"| two | #2 | Second. |",
		"",
		"More text.",
	].join("\n");

	it("is added after the table's last row, or replaces the case's own", () => {
		expect(upsertReadmeRow(readme, "three", 9, "Third | with a pipe.")).toBe(
			readme.replace(
				"| two | #2 | Second. |",
				"| two | #2 | Second. |\n| three | #9 | Third \\| with a pipe. |",
			),
		);
		expect(upsertReadmeRow(readme, "one", 7, "First,\n  again.")).toBe(
			readme.replace("| one | #1 | First. |", "| one | #7 | First, again. |"),
		);
		expect(upsertReadmeRow("no table", "x", 1, "y")).toBe("no table");
		expect(readmeRow("x", 3, "y")).toBe("| x | #3 | y |");
		// A backslash is escaped too, so `\|` can't unescape the pipe.
		expect(readmeRow("x", 3, "a\\|b")).toBe("| x | #3 | a\\\\\\|b |");
	});
});

describe("git never goes elsewhere", () => {
	it("drops every GIT_* variable that could point git at another repo", () => {
		expect(
			cleanGitEnv(
				{
					PATH: "/bin",
					HOME: "/h",
					GIT_DIR: "/caller/.git",
					GIT_WORK_TREE: "/caller",
					GIT_INDEX_FILE: "/caller/.git/index",
					GIT_OBJECT_DIRECTORY: "/o",
					GIT_ALTERNATE_OBJECT_DIRECTORIES: "/a",
					UNSET: undefined,
				},
				{ GIT_INDEX_FILE: "/case/index" },
			),
		).toEqual({ PATH: "/bin", HOME: "/h", GIT_INDEX_FILE: "/case/index" });
	});

	it("pushes to the playground's URL with its own git dir, never a remote's name", () => {
		expect(
			pushArgs("/tmp/c/repo.git", "Gilthans/carbonless-scratch", {
				"base/x": "a1",
				"case/x": "b2",
			}),
		).toEqual([
			"--git-dir=/tmp/c/repo.git",
			"push",
			"--quiet",
			"--force",
			"--atomic",
			"https://github.com/Gilthans/carbonless-scratch.git",
			"a1:refs/heads/base/x",
			"b2:refs/heads/case/x",
		]);
		expect(
			pushArgs("/g", "Gilthans/carbonless-gallery", { main: "c3" }, false),
		).toEqual([
			"--git-dir=/g",
			"push",
			"--quiet",
			"https://github.com/Gilthans/carbonless-gallery.git",
			"c3:refs/heads/main",
		]);
		expect(() =>
			pushArgs("/g", "Gilthans/carbonless", { "base/x": "a1" }),
		).toThrow(/refusing to write/);
	});
});
