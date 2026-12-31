import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePresetFile } from "../../src/shared/preset/file";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { dimension } from "../../test/triage";
import {
	type CaseDef,
	defineCase,
	type PlannedCommit,
	pushPlan,
	text,
} from "./case";
import carriedLinesTick from "./cases/carried-lines-tick";
import splitLineCarry from "./cases/split-line-carry";
import triageOverview from "./cases/triage-overview";
import {
	checkPreset,
	prBody,
	presetFile,
	presetMarker,
	uncheckedSources,
	withMarker,
} from "./preset";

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

/** A case whose patch sets open with a triage each. */
const triaged = defineCase({
	...three,
	name: "triaged",
	body: "It keeps the old behaviour.",
	patchsets: three.patchsets.slice(0, 2).map((ps, i) => ({
		...ps,
		triage: {
			agent: "claude",
			analysis: {
				summary: "Adds a line.",
				dimensions: [dimension("blast-radius", i === 0 ? 4 : 2)],
				value: [
					{
						id: "kept",
						title: "Nothing else changes",
						details: "",
						sources: [
							{ description: "keeps the old behaviour" },
							{ file: "a.txt", range: [1, 2] },
						],
					},
				],
				safety: [
					{
						title: "CI runs it",
						details: "",
						sources: [{ check: "build" }, { artifact: "github/bot/Report.md" }],
					},
				],
				asks: [],
				recommendation: { path: "quick", reason: "It is small" },
				...(i === 0
					? {}
					: {
							suggestions: [
								{
									target: { kind: "dimension", id: "blast-radius" },
									field: "score",
									why: "Only one caller is left",
								},
							],
						}),
			},
			...(i === 0
				? {
						edits: [
							{
								target: { kind: "dimension", id: "blast-radius" },
								field: "score",
								value: 5,
							},
						],
						path: "quick",
					}
				: {}),
		},
	})),
});

const built = (n: number) =>
	Array.from({ length: n }, (_, i) => ({
		head: String(i + 1).repeat(40),
		base: "b".repeat(40),
	}));

describe("presetFile", () => {
	it("lists each head and base in order with its marks", async () => {
		const f = presetFile(three, built(3));
		expect(f.patchsets.map((p) => [p.head[0], p.marks.length])).toEqual([
			["1", 1],
			["2", 1],
			["3", 1],
		]);
		expect(
			await parsePresetFile(new TextEncoder().encode(JSON.stringify(f))),
		).toEqual({ preset: f });
	});

	it("--upto 2 drops PS3, and PS2's marks", () => {
		const f = presetFile(three, built(3), 2);
		expect(f.patchsets).toHaveLength(2);
		expect(f.patchsets[1]?.marks).toEqual([]);
	});

	it("carries each patch set's triage, and crb reads it (CAR-604)", async () => {
		const f = presetFile(triaged, built(2));
		expect(f.patchsets.map((p) => p.triage)).toEqual(
			triaged.patchsets.map((p) => p.triage),
		);
		expect(
			await parsePresetFile(new TextEncoder().encode(JSON.stringify(f))),
		).toEqual({ preset: f });
		// --upto leaves the last one's for the reviewer, with its marks.
		const upto = presetFile(triaged, built(1), 1);
		expect(upto.patchsets.map((p) => "triage" in p)).toEqual([false]);
	});

	it("names the sources only GitHub can vouch for", () => {
		const f = presetFile(triaged, built(2));
		expect(uncheckedSources(f, triaged.body)).toEqual(
			[1, 2].flatMap((n) => [
				`PS${n} {"check":"build"}`,
				`PS${n} {"artifact":"github/bot/Report.md"}`,
			]),
		);
		expect(uncheckedSources(presetFile(three, built(3)), three.body)).toEqual(
			[],
		);
	});

	it("names a link the body doesn't have: a comment may, as crb takes it", () => {
		const f = structuredClone(presetFile(triaged, built(2)));
		const item = f.patchsets[0]?.triage?.analysis.value[0];
		const link = "https://ci.example.com/run/7";
		if (item) item.sources = [{ link }];
		const line = `PS1 {"link":"${link}"}`;
		expect(uncheckedSources(f, "No link.")).toContain(line);
		expect(uncheckedSources(f, `See ${link}.`)).not.toContain(line);
		expect(uncheckedSources(f, `See ${link}0.`)).toContain(line);
	});

	it("the PR's body: the case's, or the one it keeps, with the marker", () => {
		const heads = ["1".repeat(40)];
		const def = { ...three, body: "At {ps1}." };
		const marker = presetMarker(def);
		expect(prBody(def, heads, null)).toBe(`${marker}\n\nAt 1111111.`);
		expect(prBody(def, heads, "Kept.")).toBe(`${marker}\n\nKept.`);
		expect(prBody(def, heads, `${marker}\n\nKept.`)).toBe(`${marker}\n\nKept.`);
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
					git(["update-index", "--force-remove", "--", path], env);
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

	it.each([carriedLinesTick, splitLineCarry, triageOverview, three])(
		"applies the shipped case $name whole, nothing left to check by hand",
		async (def) => {
			const file = presetFile(def, build(def));
			expect(
				await checkPreset(join(dir, "r.git"), file, "main", def.body),
			).toEqual([]);
			expect(uncheckedSources(file, def.body)).toEqual([]);
		},
	);

	it("applies a case's triages whole, quotes looked up in its body (CAR-604)", async () => {
		const f = presetFile(triaged, build(triaged));
		const repo = join(dir, "r.git");
		expect(await checkPreset(repo, f, "main", triaged.body)).toEqual([]);
		// The body no longer says it.
		expect(await checkPreset(repo, f, "main", "Another body.")).toEqual(
			[1, 2].map((patchset) => ({
				triage: true,
				patchset,
				file: null,
				line: null,
				why: expect.stringContaining("isn't in the PR's description"),
			})),
		);
	});

	it("a link that isn't in the body doesn't fail the case", async () => {
		const f = structuredClone(presetFile(triaged, build(triaged)));
		const first = f.patchsets[0]?.triage?.analysis.value[0];
		if (first) first.sources = [{ link: "https://ci.example.com/run/7" }];
		expect(
			await checkPreset(join(dir, "r.git"), f, "main", triaged.body),
		).toEqual([]);
	});

	it("lists a triage whose file has no such line", async () => {
		const f = structuredClone(presetFile(triaged, build(triaged)));
		const first = f.patchsets[0]?.triage?.analysis.value[0];
		if (first) first.sources = [{ file: "a.txt", range: [1, 9] }];
		const got = await checkPreset(join(dir, "r.git"), f, "main", triaged.body);
		expect(got).toMatchObject([
			{
				triage: true,
				patchset: 1,
				why: 'value 1: source 1: lines 1 to 9 of "a.txt": it has 2 lines',
			},
		]);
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
