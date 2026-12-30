import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePresetFile } from "../../src/shared/preset/file";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import {
	type CaseDef,
	defineCase,
	type PlannedCommit,
	pushPlan,
	text,
} from "./case";
import carriedLinesTick from "./cases/carried-lines-tick";
import chaptersMechanical from "./cases/chapters-mechanical";
import chaptersMixed from "./cases/chapters-mixed";
import chaptersPush from "./cases/chapters-push";
import splitLineCarry from "./cases/split-line-carry";
import { checkPreset, presetFile, presetMarker, withMarker } from "./preset";

vi.setConfig(GIT_TEST_TIMEOUTS);

const three = defineCase({
	name: "three",
	title: "three: a title",
	body: "Body.",
	readme: "A probe.",
	base: { message: "base", files: { "a.txt": text("a") } },
	patchsets: [
		{
			message: "one",
			files: { "a.txt": text("a", "b") },
			marks: [{ do: "review-remaining" }],
		},
		{
			message: "two",
			files: { "a.txt": text("a", "b", "c") },
			marks: [{ do: "tick", since: 1, file: "a.txt", lines: ["c"] }],
		},
		{
			message: "three",
			files: { "b.txt": text("x") },
			marks: [{ do: "review-remaining", file: "b.txt" }],
		},
	],
});

const built = (n: number) =>
	Array.from({ length: n }, (_, i) => ({
		head: String(i + 1).repeat(40),
		base: "b".repeat(40),
	}));

describe("presetFile", () => {
	it("lists each head and base in order with its marks", () => {
		const f = presetFile(three, built(3));
		expect(f.patchsets.map((p) => [p.head[0], p.marks.length])).toEqual([
			["1", 1],
			["2", 1],
			["3", 1],
		]);
		expect(
			parsePresetFile(new TextEncoder().encode(JSON.stringify(f))),
		).toEqual({ preset: f });
	});

	it("--upto 2 drops PS3, and PS2's marks", () => {
		const f = presetFile(three, built(3), 2);
		expect(f.patchsets).toHaveLength(2);
		expect(f.patchsets[1]?.marks).toEqual([]);
	});

	it("has the marker the PR body carries", () => {
		expect(presetMarker(three)).toBe("<!-- crb-preset: crb-preset/three -->");
	});
});

describe("withMarker", () => {
	const m = "<!-- crb-preset: crb-preset/three -->";
	it("puts the marker first when the body has none", () => {
		expect(withMarker("Body.", m)).toBe(`${m}\n\nBody.`);
	});
	it("keeps a body whose marker is already this one", () => {
		const body = `${m}\n\nBody.`;
		expect(withMarker(body, m)).toBe(body);
	});
	it("replaces the first marker only (the one crb reads)", () => {
		const body =
			"x <!-- crb-preset: crb-preset/old --> y <!-- crb-preset: crb-preset/two -->";
		expect(withMarker(body, m)).toBe(
			`x ${m} y <!-- crb-preset: crb-preset/two -->`,
		);
	});
});

describe("checkPreset", () => {
	let dir: string;
	const git = (
		args: string[],
		env: Record<string, string> = {},
		input?: string,
	) =>
		execFileSync("git", ["--git-dir", join(dir, "r.git"), ...args], {
			encoding: "utf8",
			env: testGitEnv(env),
			...(input === undefined ? {} : { input }),
		}).trim();
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-preset-test-"));
		execFileSync("git", ["init", "--quiet", "--bare", join(dir, "r.git")], {
			env: testGitEnv(),
		});
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** The case's commits, as gallery-case makes them: each push's base and head. */
	function build(def: CaseDef) {
		const index = join(dir, "index");
		const commit = (parent: string | null, c: PlannedCommit) => {
			const env = { GIT_INDEX_FILE: index };
			if (parent) git(["read-tree", parent], env);
			else git(["read-tree", "--empty"], env);
			for (const [path, content] of Object.entries(c.files)) {
				if (content === null) {
					git(
						["update-index", "--index-info"],
						env,
						`0 ${"0".repeat(40)}\t${path}\n`,
					);
					continue;
				}
				const blob = git(["hash-object", "-w", "--stdin"], {}, content);
				git(
					["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`],
					env,
				);
			}
			const tree = git(["write-tree"], env);
			const who = {
				GIT_AUTHOR_NAME: "t",
				GIT_AUTHOR_EMAIL: "t@t",
				GIT_COMMITTER_NAME: "t",
				GIT_COMMITTER_EMAIL: "t@t",
				GIT_AUTHOR_DATE: c.date,
				GIT_COMMITTER_DATE: c.date,
			};
			return git(
				[
					"commit-tree",
					tree,
					...(parent ? ["-p", parent] : []),
					"-m",
					c.message,
				],
				who,
			);
		};
		const chain = (parent: string | null, cs: readonly PlannedCommit[]) =>
			cs.reduce<string | null>((at, c) => commit(at, c), parent) as string;
		return pushPlan(def).map((p) => {
			const base = chain(null, p.base);
			return { base, head: chain(base, p.head) };
		});
	}

	it.each([
		carriedLinesTick,
		splitLineCarry,
		chaptersMixed,
		chaptersMechanical,
		chaptersPush,
		three,
	])("applies the shipped case $name whole", async (def) => {
		const shas = build(def);
		expect(
			await checkPreset(join(dir, "r.git"), presetFile(def, shas), "main"),
		).toEqual([]);
	});

	it("lists a mark edited to name a missing line", async () => {
		const shas = build(three);
		const f = presetFile(three, shas);
		f.patchsets[1] = {
			...(f.patchsets[1] as (typeof f.patchsets)[number]),
			marks: [{ do: "tick", since: 1, file: "a.txt", lines: ["nope"] }],
		};
		expect(await checkPreset(join(dir, "r.git"), f, "main")).toEqual([
			{
				patchset: 2,
				file: "a.txt",
				line: "nope",
				why: 'no changed line "nope" in a.txt since',
			},
		]);
	});
});
