import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import type { Page, TestInfo } from "@playwright/test";
import { release } from "../test/fake-gh/scenario";
import { testGitEnv } from "../test/git-fixture";
import {
	fileActionButton,
	fileSection,
	marksReady,
	openFiles,
	progress,
} from "./files-ui";
import {
	type Crb,
	expandFile,
	expect,
	expectLoadingThen,
	type Pr,
	reviewPage,
	test,
} from "./fixtures";

/*
 * CAR-646: a link to a commit crb hasn't fetched, made after the base moved
 * and was merged into the PR. The page waits for the base; it never shows
 * the diff against the old one, which draws the base's lines as the PR's
 * and leaves out a base line the PR puts back.
 */

const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
const aTxt = (changes: Record<number, string>) =>
	`${lines.map((l, i) => changes[i + 1] ?? l).join("\n")}\n`;

const git = (cwd: string, args: string[], input?: string) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: testGitEnv(),
		...(input === undefined ? {} : { input }),
	}).trim();

/**
 * main changes line 20 and adds base.txt; the PR (line 2, new.txt) merges
 * it in, puts line 20 back and changes line 11. GitHub names them; its
 * answer to a head check is held, so only the page's own read can fetch.
 */
function pushBaseMergedIn(p: Pr): { base: string; head: string } {
	const commit = (files: Record<string, string>, parents: string[]) => {
		const entries = Object.entries(files).map(
			([name, text]) =>
				`100644 blob ${git(p.repo.path, ["hash-object", "-w", "--stdin"], text)}\t${name}`,
		);
		const tree = git(p.repo.path, ["mktree"], `${entries.join("\n")}\n`);
		return git(p.repo.path, [
			"commit-tree",
			tree,
			...parents.flatMap((c) => ["-p", c]),
			"-m",
			"by hand",
		]);
	};
	const base = commit(
		{ "a.txt": aTxt({ 20: "line 20 from main" }), "base.txt": "base\n" },
		[p.mergeBase],
	);
	git(p.repo.path, ["update-ref", "refs/heads/main", base]);
	const head = commit(
		{
			"a.txt": aTxt({ 2: "line 2 changed", 11: "line 11 pushed" }),
			"base.txt": "base\n",
			"new.txt": "new\n",
		},
		[p.head(), base],
	);
	p.pushHead(head);
	p.editScenario((s) => {
		const view = s.prs?.[p.number]?.view as Record<string, unknown>;
		view.baseRefOid = base;
		s.hold = ["prView"];
	});
	return { base, head };
}

/**
 * GitHub's side of this clone's fetches, by git's own setting for it:
 * `hold` keeps them waiting, `fail` refuses them, `answer` lets them by. A
 * held one ends by itself after a minute (a killed test).
 */
function fetchesOf(crb: Crb, p: Pr, info: TestInfo) {
	const held = info.outputPath("fetches-held");
	const failing = info.outputPath("fetches-fail");
	const script = info.outputPath("upload-pack.sh");
	writeFileSync(
		script,
		`#!/bin/sh
n=0
while [ -e '${held}' ] && [ $n -lt 600 ]; do sleep 0.1; n=$((n + 1)); done
if [ -e '${failing}' ]; then echo 'GitHub is unreachable (test)' >&2; exit 1; fi
exec git-upload-pack "$@"
`,
		{ mode: 0o755 },
	);
	git(crb.cloneOf(p.ownerRepo), [
		"config",
		"remote.origin.uploadpack",
		`'${script}'`,
	]);
	return {
		hold: () => writeFileSync(held, ""),
		fail: () => writeFileSync(failing, ""),
		answer: () => {
			rmSync(failing, { force: true });
			rmSync(held, { force: true });
		},
	};
}

/** a.txt's removed and added rows. */
const changed = (page: Page) =>
	fileSection(page, "a.txt")
		.getByTestId("diff-line")
		.and(page.locator('[data-kind="del"], [data-kind="add"]'));

/** The review's patch sets, as the server has them: [head, merge base]. */
async function patchsets(page: Page, url: string): Promise<string[][]> {
	const u = new URL(url);
	const res = await page.request.get(
		`${u.origin}/api${u.pathname.replace(/\/$/, "")}/session${u.search}`,
	);
	const info = (await res.json()) as {
		patchsets: { head: string; mergeBase: string }[];
	};
	return info.patchsets.map((s) => [s.head, s.mergeBase]);
}

test("a link to a head that merged a moved base in: loading while GitHub is asked, then the PR's own diff, the base line it puts back included; its first mark starts one patch set", async ({
	page,
	pr,
	startCrb,
}, info) => {
	const p = await pr();
	const s = await startCrb();
	await openFiles(page, s.url);
	const fetches = fetchesOf(s, p, info);
	fetches.hold();
	const { base, head } = pushBaseMergedIn(p);
	await page.goto(reviewPage(s.url, "files", `?head=${head}&from=branch`));
	const a = fileSection(page, "a.txt");
	await expectLoadingThen({
		loading: page.getByTestId("files-loading"),
		empty: [progress(page), page.getByRole("alert")],
		release: fetches.answer,
		result: a,
	});
	// The base's own file isn't the PR's.
	await expect(fileSection(page, "new.txt")).toBeVisible();
	await expect(fileSection(page, "base.txt")).toHaveCount(0);
	await expandFile(a);
	await expect(changed(page)).toHaveCount(6);
	for (const text of [
		"line 2 changed",
		"line 11 pushed",
		"line 20 from main",
	]) {
		await expect(changed(page).filter({ hasText: text })).toHaveCount(1);
	}

	await marksReady(page, a);
	await fileActionButton(a, "Mark remaining reviewed").click();
	const unmark = a.getByRole("button", {
		name: "Unmark reviewed",
		exact: true,
	});
	await expect(unmark).toBeVisible();
	await expect.poll(() => patchsets(page, s.url)).toEqual([[head, base]]);
	// GitHub's own news of the head, late, moves nothing.
	release(p.scenarioPath, "prView");
	await page.reload();
	await expect(unmark).toBeVisible();
	expect(await patchsets(page, s.url)).toEqual([[head, base]]);
});

test("a link to a head whose base can't be fetched: the error, no diff; a reload once GitHub answers shows it", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}, info) => {
	const p = await pr();
	const s = await startCrb();
	await openFiles(page, s.url);
	const fetches = fetchesOf(s, p, info);
	fetches.fail();
	const { head } = pushBaseMergedIn(p);
	expectConsoleError(/500 \(Internal Server Error\)/);
	await page.goto(reviewPage(s.url, "files", `?head=${head}&from=branch`));
	await expect(
		page.getByRole("alert").filter({ hasText: "GitHub is unreachable" }),
	).toBeVisible();
	await expect(progress(page)).toHaveCount(0);
	await expect(fileSection(page, "a.txt")).toHaveCount(0);
	fetches.answer();
	release(p.scenarioPath, "prView");
	await page.reload();
	await expect(fileSection(page, "a.txt")).toBeVisible();
	await expect(fileSection(page, "base.txt")).toHaveCount(0);
});
