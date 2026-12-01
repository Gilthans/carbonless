import { describe, expect, it } from "vitest";
import type { ClusterView, FileView, ReviewView } from "../../src/shared/types";
import {
	assertPlayground,
	type CaseDef,
	caseProblems,
	cleanGitEnv,
	fillBody,
	findLine,
	flatten,
	markChanges,
	playgroundRepo,
	privateCrbProblem,
	pushArgs,
	pushPlan,
	readmeRow,
	reviewLinkProblem,
	text,
	upsertReadmeRow,
} from "./case";
import carriedLinesTick from "./cases/carried-lines-tick";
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
			1, 3, 0,
		]);
		expect(pushPlan(splitLineCarry, 2).map((p) => p.marks.length)).toEqual([
			1, 0,
		]);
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

// ---- marks -----------------------------------------------------------------

const cluster = (
	key: string,
	removed: string[],
	added: string[],
	over: Partial<ClusterView> = {},
): ClusterView => ({
	key,
	kind: "lines",
	oldStart: 1,
	oldCount: removed.length,
	newStart: 1,
	newCount: added.length,
	removed,
	added,
	lines: removed.length + added.length,
	state: "unreviewed",
	...over,
});

const file = (path: string, clusters: ClusterView[]): FileView =>
	({
		index: 0,
		path,
		status: "modified",
		binary: false,
		submodule: false,
		additions: 0,
		deletions: 0,
		clusters,
		done: false,
		reviewed: false,
		crossedOff: false,
	}) as FileView;

const view = (files: FileView[]): ReviewView =>
	({
		revision: "rev",
		patchset: null,
		files,
		progress: {} as ReviewView["progress"],
	}) as ReviewView;

describe("findLine", () => {
	const f = file("a.ts", [
		cluster("c1", ["  old();"], ["  fresh();", "  keep();"]),
		cluster("c2", ["  dup();"], ["\tdup();"]),
	]);

	it("finds a line by its trimmed text, removed lines first", () => {
		expect(findLine(f, "fresh();")).toMatchObject({ index: 1 });
		expect(findLine(f, "old();")).toMatchObject({ index: 0 });
		expect(findLine(f, "keep();").cluster.key).toBe("c1");
	});

	it("takes a side, and refuses a name that matches none or several", () => {
		expect(findLine(f, "+ dup();")).toMatchObject({ index: 1 });
		expect(findLine(f, "- dup();")).toMatchObject({ index: 0 });
		expect(() => findLine(f, "dup();")).toThrow(
			'2 changed lines match "dup();" in a.ts',
		);
		expect(() => findLine(f, "nope")).toThrow('no changed line "nope"');
	});
});

describe("markChanges", () => {
	const v = view([
		file("a.ts", [
			cluster("c1", ["old"], ["new", "more"]),
			cluster("c2", [], ["done"], { state: "reviewed" }),
			cluster("c3", [], ["half", "other"], { reviewedLines: [[0, 1]] }),
		]),
		file("b.ts", [cluster("d1", [], ["b"])]),
	]);

	it("marks the remaining clusters of a file, or of every file", () => {
		expect(markChanges(v, { do: "review-remaining", file: "a.ts" })).toEqual([
			{ key: "c1", state: "reviewed" },
			{ key: "c3", state: "reviewed" },
		]);
		expect(
			markChanges(v, { do: "cross-remaining", reason: "generated" }).map(
				(c) => [c.key, c.state, c.reason],
			),
		).toEqual([
			["c1", "crossed-off", "generated"],
			["c3", "crossed-off", "generated"],
			["d1", "crossed-off", "generated"],
		]);
	});

	it("marks a whole cluster named by one of its lines", () => {
		expect(
			markChanges(v, { do: "review", file: "a.ts", cluster: "more" }),
		).toEqual([{ key: "c1", state: "reviewed" }]);
		expect(
			markChanges(v, {
				do: "cross-off",
				file: "a.ts",
				cluster: "old",
				reason: "moved",
			}),
		).toEqual([{ key: "c1", state: "crossed-off", reason: "moved" }]);
		expect(
			markChanges(v, { do: "unreview", file: "a.ts", cluster: "done" }),
		).toEqual([{ key: "c2", state: "unreviewed" }]);
	});

	it("ticks lines as a piece's box does, keeping the cluster's other marks", () => {
		expect(
			markChanges(v, { do: "tick", file: "a.ts", lines: ["new"] }),
		).toEqual([{ key: "c1", state: "unreviewed", reviewedLines: [[1, 2]] }]);
		// The last unread line of a partly reviewed cluster: reviewed whole.
		expect(
			markChanges(v, { do: "tick", file: "a.ts", lines: ["other"] }),
		).toEqual([{ key: "c3", state: "reviewed" }]);
		expect(
			markChanges(v, { do: "untick", file: "a.ts", lines: ["half"] }),
		).toEqual([{ key: "c3", state: "unreviewed" }]);
		expect(
			markChanges(v, { do: "cross", file: "a.ts", lines: ["half", "old"] }),
		).toEqual([
			{ key: "c3", state: "unreviewed", crossedLines: [[0, 1]] },
			{ key: "c1", state: "unreviewed", crossedLines: [[0, 1]] },
		]);
	});

	it("refuses a file the review doesn't have", () => {
		expect(() =>
			markChanges(v, { do: "review-remaining", file: "nope.ts" }),
		).toThrow("no file nope.ts in the review (it has: a.ts, b.ts)");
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

describe("never the owner's crb", () => {
	const wt = "/w/.worktrees/x/.crb-dev";
	const env = {
		XDG_STATE_HOME: `${wt}/state`,
		XDG_CONFIG_HOME: `${wt}/config`,
	};
	const config = (port: unknown) => JSON.stringify({ serve: { port } });

	it("passes a worktree's .envrc with a port of its own (0: any free one)", () => {
		expect(privateCrbProblem(env, config(0))).toBeNull();
		expect(privateCrbProblem(env, config(4760))).toBeNull();
	});

	it("refuses a state dir that isn't private: crb would find the owner's server.json", () => {
		expect(
			privateCrbProblem({ XDG_CONFIG_HOME: env.XDG_CONFIG_HOME }, config(0)),
		).toMatch(/XDG_STATE_HOME isn't a worktree's/);
		expect(
			privateCrbProblem(
				{ ...env, XDG_STATE_HOME: "/home/u/.local/state" },
				config(0),
			),
		).toMatch(/XDG_STATE_HOME/);
	});

	it("refuses relative XDG dirs: crb ignores them and finds the owner's server.json", () => {
		expect(
			privateCrbProblem(
				{ ...env, XDG_STATE_HOME: "x/.crb-dev/state" },
				config(0),
			),
		).toMatch(/XDG_STATE_HOME/);
		expect(
			privateCrbProblem(
				{ ...env, XDG_CONFIG_HOME: ".crb-dev/config" },
				config(0),
			),
		).toMatch(/XDG_CONFIG_HOME/);
	});

	it("refuses a config dir that isn't private", () => {
		expect(
			privateCrbProblem({ XDG_STATE_HOME: env.XDG_STATE_HOME }, config(0)),
		).toMatch(/XDG_CONFIG_HOME isn't a worktree's/);
	});

	it("refuses a config without a port of its own: crb would use 4747", () => {
		expect(privateCrbProblem(env, null)).toMatch(/config is missing/);
		expect(privateCrbProblem(env, "{}")).toMatch(/no serve.port/);
		expect(privateCrbProblem(env, config("4760"))).toMatch(/no serve.port/);
		expect(privateCrbProblem(env, "{nope")).toMatch(/isn't JSON/);
		expect(privateCrbProblem(env, config(4747))).toMatch(/the owner's/);
		// crb's config check puts 4747 in place of a port past 65535.
		expect(privateCrbProblem(env, config(65536))).toMatch(/no serve.port/);
		expect(privateCrbProblem(env, config(65535))).toBeNull();
	});

	it("refuses a review link on the owner's port", () => {
		expect(reviewLinkProblem("http://h:43481/r/abc?key=k")).toBeNull();
		expect(reviewLinkProblem("http://h:4747/r/abc?key=k")).toMatch(
			/owner's crb/,
		);
		expect(reviewLinkProblem("https://h.ts.net:4747/r/abc")).toMatch(
			/owner's crb/,
		);
		for (const bad of [
			"crb: not running",
			"ftp://h:1/r/x",
			"http://h:1/review",
		]) {
			expect(reviewLinkProblem(bad)).toMatch(/not a review link/);
		}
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
