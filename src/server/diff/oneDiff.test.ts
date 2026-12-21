import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDiffFixture } from "../../../test/diff-fixture";
import { createSeedRepo } from "../../../test/fixtures/score-diff/seed";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
	testGitEnv,
} from "../../../test/git-fixture";
import {
	legacyBuildAllClusters,
	legacyListChangedFiles,
} from "../../../test/legacy-diff";
import {
	createMethodologyRepo,
	METHODOLOGIES,
} from "../../../test/methodology-fixture";
import {
	REINDENT_NEW,
	REINDENT_OLD,
	WRAP_NEW,
	WRAP_OLD,
} from "../../../test/whitespace-fixture";
import { runGitBuffer } from "../git";
import { comparisonClusters } from "./clusters";
import { DIFF_ARGS, diffComparison, parseComparison } from "./files";

// Real git processes: see GIT_TEST_TIMEOUTS. The matrix's repos take a while.
vi.setConfig({ ...GIT_TEST_TIMEOUTS, testTimeout: 120_000 });

/*
 * CAR-602: a comparison's listing, line counts and patch come from ONE
 * `git diff --raw --numstat --patch -z` instead of three processes. The
 * output must be identical to the three's for every case (principle 2: no
 * change may go missing): the files (every field), the -U0 patch's bytes
 * and the clusters cut from it, on the edge cases below, the methodology
 * matrix's histories (docs/git-methodology.md) and the diff corpus's
 * (docs/diff-corpus.md). The Ignore whitespace setting doesn't reach git
 * (the page cuts whitespace-only runs from the same patch), so whitespace
 * shows here as whitespace-only changes, which must come through as they
 * were.
 */

/** Old (three processes) and new (one) agree on `base`..`head` exactly. */
async function expectSame(
	repo: string,
	base: string,
	head: string,
	paths: string[] = [],
): Promise<number> {
	const label = `${base.slice(0, 7)}..${head.slice(0, 7)} ${paths.join(" ")}`;
	const files = await legacyListChangedFiles(repo, base, head, paths);
	const clusters = await legacyBuildAllClusters(
		repo,
		base,
		head,
		files,
		[],
		paths,
	);
	const patch = await runGitBuffer(repo, [
		...DIFF_ARGS,
		"-U0",
		base,
		head,
		"--",
		...paths,
	]);
	const now = await diffComparison(repo, base, head, paths);
	expect(now.files, label).toStrictEqual(files);
	expect(now.patch.equals(patch), `${label}: patch bytes`).toBe(true);
	expect(comparisonClusters(now), label).toStrictEqual(clusters);
	return files.length;
}

const gitIn = (repo: string) => (args: string[]) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

const numbered = (n: number, tag = "line") =>
	`${Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`).join("\n")}\n`;

const windows = process.platform === "win32";

/**
 * Two commits with the edge cases one comparison must carry through: a
 * rename with edits, a pure rename, a copy (an addition under -M), binary
 * added, changed, renamed and deleted, mode-only, a deleted and an empty
 * file, file ↔ symlink, file → directory, a submodule added, whitespace-only
 * edits, CRLF, Latin-1 content, no newline at the end, and paths with
 * spaces, unicode, quotes, a backslash, a leading colon, a tab and a
 * newline (the last three not on Windows).
 */
function createEdgeFixture(): GitFixture {
	const odd: Record<string, string> = windows
		? {}
		: {
				"new\nline.txt": "one\n",
				"tab\tname.txt": "one\n",
				":colon.txt": "one\n",
				"back\\slash.txt": "one\n",
			};
	const oddHead = Object.fromEntries(Object.keys(odd).map((k) => [k, "two\n"]));
	const fx = createGitFixture([
		{
			message: "base",
			files: {
				"orig.ts": numbered(30, "orig"),
				"renamed-edit.ts": numbered(25, "ren"),
				"pure-rename.txt": numbered(12, "pure"),
				"gone.txt": "bye\n",
				"empty-gone.txt": "",
				"mode-only.sh": "echo hi\n",
				"link.txt": "target\n",
				dirlike: "a file\n",
				"ws.ts": REINDENT_OLD,
				"wrap.ts": WRAP_OLD,
				"crlf.txt": "a\r\nb\r\nc\r\n",
				"latin1.txt": "caf\xe9\n",
				"no-eol.txt": "last",
				"dir with space/ünï cödé.txt": "eins\n",
				'q"uote.txt': "x\n",
				...odd,
			},
			binary: {
				"keep.bin": new Uint8Array([0, 1, 2, 3]),
				"move.bin": new Uint8Array([0, 5, 5, 5, 5, 5, 5, 5, 5]),
				"drop.bin": new Uint8Array([0, 7]),
			},
		},
		{
			message: "head",
			files: {
				"copy.ts": numbered(30, "orig"),
				"dirlike/inner.txt": "inside\n",
				"ws.ts": REINDENT_NEW,
				"wrap.ts": WRAP_NEW,
				"crlf.txt": "a\r\nB\r\nc\r\n",
				"latin1.txt": "caf\xe9 cr\xe8me\n",
				"no-eol.txt": "last, changed",
				"dir with space/ünï cödé.txt": "zwei\n",
				'q"uote.txt': "y\n",
				"empty-new.txt": "",
				...oddHead,
			},
			rename: {
				"renamed-edit.ts": "moved/renamed-edit.ts",
				"pure-rename.txt": "moved/pure-rename.txt",
				"move.bin": "moved.bin",
			},
			delete: ["gone.txt", "empty-gone.txt", "drop.bin", "link.txt", "dirlike"],
			chmod: { "mode-only.sh": "755" },
			binary: {
				"keep.bin": new Uint8Array([0, 9, 9]),
				"new.bin": new Uint8Array([0, 0, 1]),
			},
			symlink: { "link.txt": "orig.ts" },
			submodule: { vendor: "c".repeat(40) },
		},
	]);
	// The renamed file's edit (kept similar enough for rename detection).
	const git = gitIn(fx.path);
	writeFileSync(
		join(fx.path, "moved/renamed-edit.ts"),
		numbered(25, "ren").replace("ren 4\n", "REN 4\n"),
	);
	git(["add", "--all"]);
	if (!windows) {
		// A path that isn't UTF-8 (git keeps the bytes; listing decodes them).
		writeFileSync(
			Buffer.concat([
				Buffer.from(`${fx.path}/`),
				Buffer.from([0x6e, 0xe9, 0x2e, 0x74, 0x78, 0x74]),
			]),
			"latin\n",
		);
		git(["add", "--all"]);
	}
	// `add --all` drops the gitlink (no checkout on disk): put it back.
	git([
		"update-index",
		"--add",
		"--cacheinfo",
		`160000,${"c".repeat(40)},vendor`,
	]);
	git(["commit", "--quiet", "--amend", "--no-edit"]);
	fx.shas[1] = git(["rev-parse", "HEAD"]);
	return fx;
}

describe("one git diff per comparison: identical to the three (CAR-602)", () => {
	it("on every kind of file change, both ways, and limited to paths", async () => {
		const fx = createEdgeFixture();
		try {
			const [base, head] = fx.shas as [string, string];
			const n = await expectSame(fx.path, base, head);
			expect(n).toBeGreaterThan(20);
			const now = await diffComparison(fx.path, base, head);
			const statuses = new Set(now.files.map((f) => f.status));
			for (const s of [
				"added",
				"deleted",
				"modified",
				"renamed",
				"type-changed",
			]) {
				expect(statuses, s).toContain(s);
			}
			expect(now.files.some((f) => f.binary)).toBe(true);
			expect(now.files.some((f) => f.submodule)).toBe(true);
			if (!windows) {
				expect(now.files.map((f) => f.path)).toContain("new\nline.txt");
				expect(now.files.map((f) => f.path)).toContain(":colon.txt");
			}
			await expectSame(fx.path, head, base);
			// A pathspec of renamed pairs and odd names (as fileSnapshot and the
			// rereview engine limit it).
			const literal = (p: string) => `:(literal)${p}`;
			await expectSame(
				fx.path,
				base,
				head,
				[
					"renamed-edit.ts",
					"moved/renamed-edit.ts",
					"move.bin",
					"moved.bin",
					"ws.ts",
					"dir with space/ünï cödé.txt",
					...(windows ? [] : ["new\nline.txt", ":colon.txt"]),
				].map(literal),
			);
			// A pathspec that matches nothing.
			expect(await expectSame(fx.path, base, head, [literal("nope")])).toBe(0);
		} finally {
			fx.cleanup();
		}
	});

	it("on the diff fixture (submodule moved, chmod, binary, quotes)", async () => {
		const fx = createDiffFixture();
		try {
			const [base, head] = fx.shas as [string, string];
			await expectSame(fx.path, base, head);
			await expectSame(fx.path, head, base);
		} finally {
			fx.cleanup();
		}
	});

	it("on an empty diff: no files, no patch", async () => {
		const fx = createGitFixture([
			{ message: "a", files: { "a.txt": "one\n" } },
			{ message: "b (same tree)", files: {} },
		]);
		try {
			const [a, b] = fx.shas as [string, string];
			expect(await expectSame(fx.path, a, b)).toBe(0);
			expect(await expectSame(fx.path, a, a)).toBe(0);
			const now = await diffComparison(fx.path, a, b);
			expect(now.patch.length).toBe(0);
		} finally {
			fx.cleanup();
		}
	});

	it("on the diff corpus's histories (base, ps1, ps2, every pair)", async () => {
		const fx = createSeedRepo();
		try {
			const [base, ps1, ps2] = fx.shas as [string, string, string];
			for (const [a, b] of [
				[base, ps1],
				[base, ps2],
				[ps1, ps2],
				[ps2, ps1],
				[ps1, base],
			] as const) {
				await expectSame(fx.path, a, b);
			}
		} finally {
			fx.cleanup();
		}
	});

	describe.each(METHODOLOGIES)("on the methodology matrix: $name", (m) => {
		it("every commit against its parents, and the comparisons the review makes", async () => {
			const repo = createMethodologyRepo(m, 12);
			try {
				const git = gitIn(repo.path);
				repo.setStage("landed");
				const { opened, updated } = repo.references;
				const tips = [
					repo.heads.opened,
					repo.heads.updated,
					git(["rev-parse", "refs/heads/main"]),
				];
				const pairs = new Set<string>();
				// Every commit with its parents (merges both ways).
				const lines = git(["rev-list", "--parents", ...new Set(tips)]).split(
					"\n",
				);
				for (const line of lines) {
					const [c, ...parents] = line.split(" ") as [string, ...string[]];
					for (const p of parents) pairs.add(`${p} ${c}`);
				}
				// The review's comparisons: the base diffs, the interdiffs between
				// patch sets both ways, and across stages.
				for (const [a, b] of [
					[opened.base, opened.head],
					[updated.base, updated.head],
					[repo.heads.opened, repo.heads.updated],
					[repo.heads.updated, repo.heads.opened],
					[opened.base, repo.heads.updated],
					[updated.base, repo.heads.opened],
					[opened.head, updated.head],
				] as const) {
					if (a !== b) pairs.add(`${a} ${b}`);
				}
				let compared = 0;
				for (const pair of pairs) {
					const [a, b] = pair.split(" ") as [string, string];
					compared += await expectSame(repo.path, a, b);
				}
				expect(compared).toBeGreaterThan(0);
				// The PR's own paths, limited, as the rereview engine does.
				await expectSame(
					repo.path,
					repo.heads.opened,
					repo.heads.updated,
					repo.prPaths.map((p) => `:(literal)${p}`),
				);
			} finally {
				repo.cleanup();
			}
		});
	});
});

describe("parseComparison fails closed (principle 2)", () => {
	const raw = (path: string) =>
		`:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0${path}\0`;
	const numstat = (path: string) => `1\t1\t${path}\0`;
	const patch = (path: string) =>
		`diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-x\n+y\n`;
	const parse = (text: string) => parseComparison(Buffer.from(text, "utf8"));

	it("parses a listing and its patch", () => {
		const out = parse(
			`${raw("a.txt")}${raw("b.txt")}${numstat("a.txt")}${numstat("b.txt")}\0${patch("a.txt")}${patch("b.txt")}`,
		);
		expect(out.files.map((f) => [f.path, f.additions, f.deletions])).toEqual([
			["a.txt", 1, 1],
			["b.txt", 1, 1],
		]);
		expect(out.patch.toString()).toBe(patch("a.txt") + patch("b.txt"));
		expect(comparisonClusters(out)).toHaveLength(2);
	});

	it("throws when the counts miss a file, gain one, or no patch follows", () => {
		expect(() =>
			parse(
				`${raw("a.txt")}${raw("b.txt")}${numstat("a.txt")}\0${patch("a.txt")}`,
			),
		).toThrow(/disagree/);
		expect(() =>
			parse(
				`${raw("a.txt")}${numstat("a.txt")}${numstat("b.txt")}\0${patch("a.txt")}`,
			),
		).toThrow(/disagree/);
		expect(() => parse(`${raw("a.txt")}${numstat("a.txt")}`)).toThrow(
			/disagree|no patch/,
		);
		expect(() => parse(`${raw("a.txt")}`)).toThrow(/disagree/);
		expect(() => parse(patch("a.txt"))).toThrow(/git diff/);
	});

	it("a patch that lost a file's section throws when its clusters are cut", () => {
		const out = parse(
			`${raw("a.txt")}${raw("b.txt")}${numstat("a.txt")}${numstat("b.txt")}\0${patch("a.txt")}`,
		);
		expect(() => comparisonClusters(out)).toThrow(/no section for b\.txt/);
	});

	it("a path that looks like a record stays a path", () => {
		const out = parse(
			`${raw(":100644 x")}${numstat(":100644 x")}\0${patch(":100644 x")}`,
		);
		expect(out.files.map((f) => f.path)).toEqual([":100644 x"]);
	});
});
