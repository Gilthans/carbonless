import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PERMISSIONS } from "../extension/scripts/manifest.mjs";
import { GIT_TEST_TIMEOUTS } from "../test/git-fixture";
import {
	EXTENSION_CHANGELOG_TITLE,
	EXTENSION_NOTES_DIR,
	EXTENSION_PERMISSIONS,
	extensionManifestProblems,
	extensionPlan,
	extensionRange,
	extensionReleaseBody,
	newestExtensionTag,
	planOutput,
	releaseExtension,
	withExtensionVersion,
} from "./release-extension.js";
import type { Io } from "./release-lib.js";
import {
	type Linear,
	readNotesFile,
	renderNotesBody,
} from "./release-notes.js";

const ID = "abcdefghijklmnopabcdefghijklmnop";
const pkg = (version: string) =>
	`{\n\t"name": "carbonless-extension",\n\t"private": true,\n\t"version": "${version}"\n}\n`;
/** A notes file listing `prs` (as none entries, one per PR). */
const notesFile = (version: string, ...prs: number[]) =>
	`${JSON.stringify(
		{
			version,
			date: null,
			notes: [],
			none: prs.map((n) => ({ id: `#${n}`, prs: [n], why: "tests" })),
		},
		null,
		"\t",
	)}\n`;

type Issue = { labels?: string[]; comments?: string[] };

/** A fake Linear that answers issue reads (any write fails). */
function fakeLinear(issues: Record<string, Issue>): Linear {
	return {
		query: async <T>(query: string, variables?: Record<string, unknown>) => {
			if (/^\s*mutation/.test(query)) throw new Error("a Linear write");
			const id = String(variables?.id);
			const i = issues[id];
			return {
				issue: i
					? {
							id: `uuid-${id}`,
							identifier: id,
							title: `${id} title`,
							state: { name: "Done", type: "completed" },
							labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
							comments: {
								nodes: (i.comments ?? []).map((body) => ({
									body,
									updatedAt: "2026-11-30T00:00:00Z",
								})),
							},
							attachments: { nodes: [] },
						}
					: null,
			} as T;
		},
	};
}

describe("extension releases (CAR-370)", {
	timeout: GIT_TEST_TIMEOUTS.testTimeout,
}, () => {
	let dir: string;
	let repo: string;
	let origin: string;
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	const commit = (subject: string, files: Record<string, string> = {}) => {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(repo, path)), { recursive: true });
			writeFileSync(join(repo, path), text);
			git("add", path);
		}
		git("commit", "--allow-empty", "-q", "-m", subject);
		return git("rev-parse", "HEAD");
	};

	/**
	 * Real git in the clone (origin a local bare repo), except pushes, which
	 * are recorded; gh answers from `gh`, anything else fails.
	 */
	const io = (gh: Record<string, string> = {}, tags: Io["tags"] = "origin") => {
		const calls: string[] = [];
		const lines: string[] = [];
		const value: Io = {
			repo: "owner/repo",
			tags,
			log: (l) => lines.push(l),
			now: () => new Date("2026-11-30T10:00:00Z"),
			sleep: async () => {},
			run: (cmd, args, opts) => {
				const line = [cmd, ...args].join(" ");
				calls.push(line);
				if (cmd === "git" && args[0] === "push") {
					return Promise.resolve({ code: 0, stdout: "", stderr: "" });
				}
				if (cmd === "git" || cmd === "unzip") {
					return new Promise((resolve) => {
						const child = spawn(cmd, args, { cwd: opts?.cwd ?? repo });
						let stdout = "";
						let stderr = "";
						child.stdout.on("data", (d) => {
							stdout += d;
						});
						child.stderr.on("data", (d) => {
							stderr += d;
						});
						child.on("close", (code) =>
							resolve({ code: code ?? 1, stdout, stderr }),
						);
					});
				}
				const key = Object.keys(gh).find((k) => line.startsWith(`gh ${k}`));
				return Promise.resolve(
					key === undefined
						? { code: 127, stdout: "", stderr: `unexpected: ${line}` }
						: { code: 0, stdout: gh[key] ?? "", stderr: "" },
				);
			},
		};
		return { io: value, calls, lines };
	};
	const publish = () => {
		git("push", "-q", "--force", "origin", "master", "--tags");
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-ext-release-"));
		origin = join(dir, "origin.git");
		repo = join(dir, "repo");
		execFileSync("git", ["init", "-q", "--bare", "-b", "master", origin]);
		mkdirSync(repo);
		git("init", "-q", "-b", "master");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		git("config", "commit.gpgsign", "false");
		git("remote", "add", "origin", origin);
		commit("start", { "package.json": '{\n\t"version": "0.6.0"\n}\n' });
		commit("crb thing (CAR-10) (#10)", { "src/a.ts": "a\n" });
		// The extension begins: 0.1.0 with its notes (CAR-370), released.
		commit("Chrome extension (CAR-370) (#20)", {
			"extension/package.json": pkg("0.1.0"),
			"extension/src/background.ts": "x\n",
			"extension/release-notes/0.1.0.json": notesFile("0.1.0"),
			"src/shared/extension.ts": `export const EXTENSION_ID = "${ID}";\n`,
		});
		git("tag", "extension-v0.1.0");
		commit("crb only (CAR-11) (#21)", { "src/b.ts": "b\n" });
		commit("Icon fix (CAR-30) (#22)", { "extension/src/background.ts": "y\n" });
		commit("Extension e2e only (#23)", {
			"extension/e2e/link.spec.ts": "t\n",
			"src/c.ts": "c\n",
		});
		commit("Extension tests alone (#24)", {
			"extension/src/a.test.ts": "t\n",
		});
		commit("Settings and extension (CAR-31) (#25)", {
			"extension/src/connect.ts": "c\n",
			"src/web/x.tsx": "x\n",
		});
		commit("Merge branch 'x' into master", {
			"extension/src/merge.ts": "m\n",
		});
		publish();
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("the range: PRs since the newest extension tag that needed the extension's decision", async () => {
		const { io: i } = io({}, "local");
		const range = await extensionRange(i, "refs/tags/extension-v0.1.0", "HEAD");
		expect(range.prs.map((p) => [p.number, p.tickets, p.exempt])).toEqual([
			[22, ["CAR-30"], false],
			// Tests alone still say something (a none): as the merge gate asks.
			[24, [], false],
			[25, ["CAR-31"], false],
		]);
		expect(range.other).toEqual(["Merge branch 'x' into master"]);
		// No tag yet: since the extension began.
		expect(
			(await extensionRange(i, null, "HEAD")).prs.map((p) => p.number),
		).toEqual([20, 22, 24, 25]);
	});

	it("the newest extension tag, by version; crb's tags and RCs don't count", () => {
		expect(
			newestExtensionTag([
				"v0.9.0",
				"extension-v0.2.0",
				"extension-v0.10.0",
				"extension-v1.0.0-rc.1",
				"extension-vx",
			])?.tag,
		).toBe("extension-v0.10.0");
		expect(
			newestExtensionTag(["extension-v0.2.0", "extension-v0.3.0"], {
				major: 0,
				minor: 3,
				patch: 0,
			})?.tag,
		).toBe("extension-v0.2.0");
		expect(newestExtensionTag(["v1.0.0"])).toBeNull();
	});

	describe("pnpm release extension", () => {
		const linear = fakeLinear({
			"CAR-30": {
				labels: ["Bug"],
				comments: [
					"Release note (extension): Lights up on /files. Also on `<b>` pages & more.",
				],
			},
			"CAR-31": {
				labels: ["Feature"],
				comments: [
					"Release note (new): Settings section.\nRelease note (extension): Connects from settings.",
				],
			},
		});
		const PR_URL = "https://github.com/owner/repo/pull/99";

		it("bumps from master's (released) version on extension/A.B.C, pushes it and opens the PR, then cleans up", async () => {
			const wt = join(dir, "wt");
			const {
				io: i,
				calls,
				lines,
			} = io({
				"api repos/owner/repo/pulls/24":
					"Release note (extension): none (tests)",
				"pr create": `${PR_URL}\n`,
			});
			expect(await releaseExtension(i, linear, "minor", wt)).toBe(PR_URL);
			expect(calls).toContain("git fetch origin master --tags");
			expect(calls).toContain(
				`git worktree add -b extension/0.2.0 ${wt} origin/master`,
			);
			expect(calls).toContain("git push -u origin extension/0.2.0");
			const create = calls.find((c) => c.startsWith("gh pr create")) ?? "";
			expect(create).toContain("--title extension: 0.2.0 ");
			expect(create).toContain("--head extension/0.2.0 ");
			expect(create).toContain("--base master ");
			expect(lines).toContain(PR_URL);
			expect(lines).toContain("#24 none: tests");
			// The worktree and the local branch are gone (pushed).
			expect(existsSync(wt)).toBe(false);
			expect(() =>
				git("rev-parse", "--verify", "-q", "refs/heads/extension/0.2.0"),
			).toThrow();
			expect(calls.filter((c) => c.startsWith("gh "))).toEqual([
				'gh api repos/owner/repo/pulls/24 --jq .body // ""',
				create,
			]);
		});

		it("the files it writes", async () => {
			const wt = join(dir, "wt");
			let committed: Record<string, string> = {};
			const { io: i } = io({
				"api repos/owner/repo/pulls/24":
					"Release note (extension): none (tests)",
				"pr create": `${PR_URL}\n`,
			});
			// Read the worktree right before the PR (it is removed after).
			const run = i.run;
			i.run = async (cmd, args, opts) => {
				if (cmd === "gh" && args[0] === "pr") {
					committed = Object.fromEntries(
						[
							"extension/package.json",
							"extension/release-notes/0.2.0.json",
							"extension/CHANGELOG.md",
						].map((p) => [p, readFileSync(join(wt, p), "utf8")]),
					);
					committed.files = execFileSync(
						"git",
						["show", "--name-only", "--format=%s", "HEAD"],
						{ cwd: wt, encoding: "utf8" },
					);
				}
				return run(cmd, args, opts);
			};
			await releaseExtension(i, linear, "minor", wt);
			expect(committed["extension/package.json"]).toBe(pkg("0.2.0"));
			const notes = readNotesFile(
				committed["extension/release-notes/0.2.0.json"] ?? "",
				"0.2.0.json",
			);
			expect(notes).toEqual({
				version: "0.2.0",
				date: null,
				notes: [
					{
						id: "CAR-31",
						kind: "new",
						prs: [25],
						text: "Connects from settings.",
					},
					{
						id: "CAR-30",
						kind: "fixed",
						prs: [22],
						text: "Lights up on /files. Also on `<b>` pages & more.",
					},
				],
				none: [{ id: "#24", prs: [24], why: "tests" }],
			});
			const changelog = committed["extension/CHANGELOG.md"] ?? "";
			expect(
				changelog.startsWith(
					`${EXTENSION_CHANGELOG_TITLE}\n\n## 0.2.0\n\n### New\n\n- Connects from settings. (CAR-31, #25)`,
				),
			).toBe(true);
			// Escaped as crb's changelog is (mdNoteText), details collapsed.
			expect(changelog).toContain(
				"- Lights up on /files. (CAR-30, #22)\n  <details><summary>More</summary>\n\n  Also on `<b>` pages &amp; more.",
			);
			expect(changelog).toContain("<details><summary>Every PR (3)</summary>");
			expect(committed.files).toBe(
				"extension: 0.2.0\n\nextension/CHANGELOG.md\nextension/package.json\nextension/release-notes/0.2.0.json\n",
			);
			expect(existsSync(wt)).toBe(false);
		});

		it("a second release puts its section on top, replacing nothing else", async () => {
			const wt = join(dir, "wt");
			writeFileSync(
				join(repo, "extension/CHANGELOG.md"),
				`${EXTENSION_CHANGELOG_TITLE}\n\n## 0.1.0\n\n- First.\n`,
			);
			git("add", "extension/CHANGELOG.md");
			git("commit", "-q", "-m", "extension: 0.1.0 (#19)");
			publish();
			let changelog = "";
			const { io: i } = io({
				"api repos/owner/repo/pulls/24":
					"Release note (extension): none (tests)",
				"pr create": `${PR_URL}\n`,
			});
			const run = i.run;
			i.run = async (cmd, args, opts) => {
				if (cmd === "gh" && args[0] === "pr") {
					changelog = readFileSync(join(wt, "extension/CHANGELOG.md"), "utf8");
				}
				return run(cmd, args, opts);
			};
			await releaseExtension(i, linear, "patch", wt);
			expect(changelog).toMatch(
				new RegExp(
					`^${EXTENSION_CHANGELOG_TITLE}\\n\\n## 0\\.1\\.1\\n[\\s\\S]*\\n\\n## 0\\.1\\.0\\n\\n- First\\.\\n$`,
				),
			);
		});

		it("refuses with a change lacking its extension decision, listing the fix, and pushes nothing", async () => {
			const {
				io: i,
				calls,
				lines,
			} = io({
				"api repos/owner/repo/pulls/24": "Release note: none (tests)",
			});
			await expect(
				releaseExtension(i, linear, "minor", join(dir, "wt")),
			).rejects.toThrow(/1 extension change\(s\) without a decision/);
			expect(lines).toContainEqual(
				expect.stringMatching(
					/^missing: #24 \(#24\): no extension Release note: add a "Release note \(extension, kind\)/,
				),
			);
			expect(calls.some((c) => /^git (push|worktree)|^gh pr/.test(c))).toBe(
				false,
			);
		});

		it("refuses while master's version is untagged, and with no extension change that no notes file lists", async () => {
			const notes = commit("extension: 0.2.0 (#30)", {
				"extension/package.json": pkg("0.2.0"),
				"extension/release-notes/0.2.0.json": notesFile("0.2.0", 22, 24, 25),
			});
			publish();
			await expect(
				releaseExtension(io().io, linear, "minor", join(dir, "a")),
			).rejects.toThrow(
				/the extension's 0\.2\.0 on master isn't released yet \(no tag extension-v0\.2\.0\)/,
			);
			commit("crb only (CAR-12) (#31)", { "src/d.ts": "d\n" });
			git("tag", "extension-v0.2.0", notes);
			publish();
			await expect(
				releaseExtension(io().io, linear, "minor", join(dir, "b")),
			).rejects.toThrow(
				/no extension changes since 0\.1\.0's notes \([0-9a-f]{7}\) not in a notes file/,
			);
		});

		/** Runs pnpm release extension minor; returns the notes file it wrote. */
		const releaseNotesOf = async (
			version: string,
			issues: Record<string, Issue>,
			gh: Record<string, string> = {},
		) => {
			const wt = join(dir, "wt");
			let text = "";
			const { io: i } = io({ ...gh, "pr create": `${PR_URL}\n` });
			const run = i.run;
			i.run = async (cmd, args, opts) => {
				if (cmd === "gh" && args[0] === "pr") {
					text = readFileSync(
						join(wt, `extension/release-notes/${version}.json`),
						"utf8",
					);
				}
				return run(cmd, args, opts);
			};
			await releaseExtension(i, fakeLinear(issues), "minor", wt);
			return readNotesFile(text, `${version}.json`);
		};
		const CAR_40 = {
			"CAR-40": {
				labels: ["Bug"],
				comments: ["Release note (extension): Late fix."],
			},
		};

		it("a PR merged while the extension: A.B.C PR waited (after its notes were collected) gets its note in the next version", async () => {
			// 0.2.0's notes were collected before #31 merged; #31 lands before
			// the "extension: 0.2.0" merge and ships in 0.2.0.
			commit("Late fix (CAR-40) (#31)", { "extension/src/late.ts": "l\n" });
			const bump = commit("extension: 0.2.0 (#32)", {
				"extension/package.json": pkg("0.2.0"),
				"extension/release-notes/0.2.0.json": notesFile("0.2.0", 22, 24, 25),
			});
			git("tag", "extension-v0.2.0", bump);
			publish();
			const file = await releaseNotesOf("0.3.0", CAR_40);
			expect(file.notes).toEqual([
				{ id: "CAR-40", kind: "fixed", prs: [31], text: "Late fix." },
			]);
			expect(file.none).toEqual([]);
		});

		it("a PR merged between the bump and its CI (released from it, tagged there) gets its note in the next version", async () => {
			commit("extension: 0.2.0 (#30)", {
				"extension/package.json": pkg("0.2.0"),
				"extension/release-notes/0.2.0.json": notesFile("0.2.0", 22, 24, 25),
			});
			// #30's run is skipped (no longer master's tip); #31's releases
			// 0.2.0 and tags #31: its note is in no file yet.
			const late = commit("Late fix (CAR-40) (#31)", {
				"extension/src/late.ts": "l\n",
			});
			git("tag", "extension-v0.2.0", late);
			publish();
			expect((await releaseNotesOf("0.3.0", CAR_40)).notes).toEqual([
				{ id: "CAR-40", kind: "fixed", prs: [31], text: "Late fix." },
			]);
		});

		it("a PR an older notes file lists is never collected again", async () => {
			// 0.2.0 listed #22 and #24 only; #25 is new to 0.3.0.
			const bump = commit("extension: 0.2.0 (#30)", {
				"extension/package.json": pkg("0.2.0"),
				"extension/release-notes/0.2.0.json": notesFile("0.2.0", 22, 24),
			});
			git("tag", "extension-v0.2.0", bump);
			publish();
			const file = await releaseNotesOf("0.3.0", {
				"CAR-31": {
					labels: ["Feature"],
					comments: ["Release note (extension): Connects."],
				},
			});
			expect(file.notes.map((n) => n.prs)).toEqual([[25]]);
			expect(file.none).toEqual([]);
		});
	});

	describe("ci:extension-plan (the workflow, git only)", () => {
		it("an untagged version with its notes file: release, with the store item", async () => {
			commit("extension: 0.2.0 (#30)", {
				"extension/package.json": pkg("0.2.0"),
				"extension/release-notes/0.2.0.json": notesFile("0.2.0"),
			});
			const plan = await extensionPlan(io({}, "local").io);
			expect(plan).toEqual({
				action: "release",
				version: "0.2.0",
				tag: "extension-v0.2.0",
				item: ID,
			});
			expect(planOutput(plan)).toBe(
				`action=release\nversion=0.2.0\ntag=extension-v0.2.0\nitem=${ID}`,
			);
		});

		it("the version as its numbers: stray spaces never reach the tag or paths", async () => {
			commit("extension: 0.2.0 (#30)", {
				"extension/package.json": pkg(" 0.2.0 "),
				"extension/release-notes/0.2.0.json": notesFile("0.2.0"),
			});
			expect(await extensionPlan(io({}, "local").io)).toMatchObject({
				action: "release",
				version: "0.2.0",
				tag: "extension-v0.2.0",
			});
			commit("bad (#31)", { "extension/package.json": pkg("0.2") });
			await expect(extensionPlan(io({}, "local").io)).rejects.toThrow(
				/has no X\.Y\.Z version: "0\.2"/,
			);
		});

		it("before the extension exists: skip", async () => {
			expect(await extensionPlan(io({}, "local").io, "HEAD~7")).toEqual({
				action: "skip",
				version: "",
				tag: "",
			});
		});

		it("a tagged version: skip", async () => {
			const plan = await extensionPlan(io({}, "local").io);
			expect(plan).toEqual({
				action: "skip",
				version: "0.1.0",
				tag: "extension-v0.1.0",
			});
			expect(planOutput(plan)).toBe(
				"action=skip\nversion=0.1.0\ntag=extension-v0.1.0",
			);
		});

		it("fails with no notes file, one for another version, a version not after the tags, or no extension ID", async () => {
			const local = () => io({}, "local").io;
			commit("bump by hand (#31)", { "extension/package.json": pkg("0.2.0") });
			await expect(extensionPlan(local())).rejects.toThrow(
				/no extension\/release-notes\/0\.2\.0\.json for the extension's 0\.2\.0/,
			);
			commit("wrong notes (#32)", {
				"extension/release-notes/0.2.0.json": notesFile("0.3.0"),
			});
			await expect(extensionPlan(local())).rejects.toThrow(
				/0\.2\.0\.json is for version 0\.3\.0/,
			);
			git("tag", "extension-v0.5.0");
			await expect(extensionPlan(local())).rejects.toThrow(
				/0\.2\.0 isn't after extension-v0\.5\.0/,
			);
			git("tag", "-d", "extension-v0.5.0");
			commit("fix notes, lose the ID (#33)", {
				"extension/release-notes/0.2.0.json": notesFile("0.2.0"),
				"src/shared/extension.ts": "export const EXTENSION_ID = null;\n",
			});
			await expect(extensionPlan(local())).rejects.toThrow(/no EXTENSION_ID/);
		});
	});

	it("ci:extension-notes: the GitHub release's text from the notes file and the PRs since the tag before", async () => {
		commit("extension: 0.2.0 (#30)", {
			"extension/package.json": pkg("0.2.0"),
			"extension/release-notes/0.2.0.json": `${JSON.stringify(
				{
					version: "0.2.0",
					date: null,
					notes: [
						{
							id: "CAR-30",
							kind: "fixed",
							prs: [22],
							text: "Lights up. Twice `<i>` & more.",
						},
					],
					none: [],
				},
				null,
				"\t",
			)}\n`,
		});
		const body = await extensionReleaseBody(
			io({}, "local").io,
			"0.2.0",
			git("rev-parse", "HEAD"),
		);
		expect(body).toBe(
			[
				"### Fixed",
				"",
				"- Lights up. (CAR-30, #22)",
				"  <details><summary>More</summary>",
				"",
				"  Twice `<i>` &amp; more.",
				"",
				"  </details>",
				"",
				"<details><summary>Every PR (3)</summary>",
				"",
				"- Icon fix (CAR-30) (#22)",
				"- Extension tests alone (#24)",
				"- Settings and extension (CAR-31) (#25)",
				"</details>",
			].join("\n"),
		);
	});

	it("ci:extension-zip: the store zip's manifest is MV3, this version, exactly the permissions, no host permissions, no key", () => {
		const ok = {
			manifest_version: 3,
			name: "carbonless",
			version: "0.2.0",
			permissions: [
				"storage",
				"activeTab",
				"declarativeContent",
				"contextMenus",
				"alarms",
			],
		};
		expect(extensionManifestProblems(JSON.stringify(ok), "0.2.0")).toEqual([]);
		expect(
			extensionManifestProblems(
				JSON.stringify({
					...ok,
					manifest_version: 2,
					version: "0.1.0",
					key: "MIIB…",
					permissions: [...ok.permissions, "tabs"],
					host_permissions: ["<all_urls>"],
				}),
				"0.2.0",
			),
		).toEqual([
			"manifest_version isn't 3",
			"version is 0.1.0, not 0.2.0",
			"it has a key (the store refuses one)",
			'permissions are ["activeTab","alarms","contextMenus","declarativeContent","storage","tabs"], not exactly activeTab, alarms, contextMenus, declarativeContent, storage',
			"it has host_permissions",
		]);
		expect(extensionManifestProblems("{", "0.2.0")[0]).toMatch(/isn't JSON/);
	});

	it("ci:extension-zip allows exactly the permissions the extension's build asks for", () => {
		expect([...EXTENSION_PERMISSIONS]).toEqual([...PERMISSIONS].sort());
	});

	it("bumps extension/package.json's version, keeping its formatting", () => {
		expect(withExtensionVersion(pkg("0.1.0"), "0.2.0")).toBe(pkg("0.2.0"));
		expect(
			withExtensionVersion(
				'{\n  "name": "x",\n  "version": "1.0.0"\n}\n',
				"1.1.0",
			),
		).toBe('{\n  "name": "x",\n  "version": "1.1.0"\n}\n');
		expect(() => withExtensionVersion("{}", "1.0.0")).toThrow(/no "version"/);
	});
});

describe("the extension's committed release notes", () => {
	it("every extension/release-notes/*.json parses strictly and is named for its version; the changelog has its heading and each version's notes", () => {
		const root = join(import.meta.dirname, "..");
		const dir = join(root, EXTENSION_NOTES_DIR);
		const names = readdirSync(dir).filter((n) => n.endsWith(".json"));
		expect(names.length).toBeGreaterThan(0);
		const changelog = readFileSync(
			join(root, "extension/CHANGELOG.md"),
			"utf8",
		);
		expect(changelog.startsWith(`${EXTENSION_CHANGELOG_TITLE}\n`)).toBe(true);
		const sections = new Map(
			changelog
				.split(/^(?=## )/m)
				.slice(1)
				.map((s) => [s.split("\n")[0] ?? "", s.trim()]),
		);
		for (const name of names) {
			const file = readNotesFile(readFileSync(join(dir, name), "utf8"), name);
			expect(`${file.version}.json`).toBe(name);
			// The section `pnpm release extension` writes, its notes first (the
			// "Every PR" list after them needs git); 0.1.0's was written by
			// hand with the same renderer, as nothing bumps to the first version.
			const section = sections.get(`## ${file.version}`);
			expect(
				section,
				`## ${file.version} in extension/CHANGELOG.md`,
			).toBeDefined();
			expect(
				section?.startsWith(
					`## ${file.version}\n\n${renderNotesBody(file, { from: null, prs: [], other: [] })}`,
				),
				`## ${file.version}'s notes`,
			).toBe(true);
		}
	});
});
