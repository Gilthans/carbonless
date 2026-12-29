import type { Locator, Page } from "@playwright/test";
import { type FakeArtifacts, release } from "../test/fake-gh/scenario";
import {
	expectNoPageOverflow,
	openFiles,
	progress,
	tapHeight,
	withTree,
} from "./files-ui";
import {
	expect,
	expectLoadingThen,
	type Pr,
	reviewPage,
	test,
} from "./fixtures";

/*
 * GitHub's PR artifacts, pulled into Review Artifacts (CAR-575; step 1 of
 * the two-way sync CAR-560, docs/superpowers/specs/2026-12-04-review-
 * artifacts-design.md, "GitHub artifacts (pull)"): imported on their own,
 * read-only, unreviewed and counted, with where they came from; they keep
 * up with GitHub (a new version shows, a delete leaves "Removed on
 * GitHub"). Nothing is written to GitHub.
 */

const FOLDER = "Review Artifacts";
const GH_LOADING = "Loading GitHub artifacts";
const PERF = "github/perf-bot/Perf Report.md";
const VISUAL = "github/github-actions[bot]/Visual Diff.html";

type Items = FakeArtifacts["items"];

const onGithub = (p: Pr, artifacts: FakeArtifacts) =>
	p.editScenario((s) => {
		const entry = s.prs[String(p.number)];
		if (!entry) throw new Error("no PR");
		entry.artifacts = artifacts;
	});

const editGithub = (p: Pr, edit: (items: Items) => void) =>
	p.editScenario((s) => {
		const art = s.prs[String(p.number)]?.artifacts;
		if (!art) throw new Error("no artifacts");
		edit(art.items);
	});

const perf = (extra: Partial<Items[number]> = {}): Items[number] => ({
	number: 1,
	creator: "perf-bot",
	name: "Perf Report",
	type: "generic",
	versions: [
		{
			commit_oid: null,
			body: "# Perf\n\np95: 80 ms\nrps: 900\n",
			actor: "perf-bot",
			created_at: "2026-12-15T10:00:00Z",
		},
	],
	...extra,
});

const visual = (): Items[number] => ({
	number: 2,
	creator: "github-actions[bot]",
	name: "Visual Diff",
	type: "embedded_html",
	versions: [
		{
			commit_oid: null,
			body: "<h1>Visual</h1>\n<script>window.__pwned = 1</script>\n",
			actor: "github-actions[bot]",
			created_at: "2026-12-15T10:30:00Z",
		},
	],
});

/** File `path`'s section in Files changed: an artifact's is under FOLDER. */
const rowOf = (page: Page, path: string) =>
	page.getByRole("region", { name: `${FOLDER}/${path}` });

async function openRow(page: Page, path: string): Promise<Locator> {
	const row = rowOf(page, path);
	await expect(row).toBeVisible();
	const toggle = row.getByRole("button", { name: /^(Expand|Collapse) file$/ });
	if ((await toggle.getAttribute("aria-label")) === "Expand file") {
		await toggle.click();
	}
	await expect(
		row.getByRole("button", { name: "Collapse file" }),
	).toBeVisible();
	return row;
}

/** The bar's counts: reviewed and shown, in lines. */
async function counts(page: Page): Promise<[number, number]> {
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^\d+%/);
	const text = (await progress(page).getAttribute("aria-valuetext")) ?? "";
	const m = /(\d+) \/ (\d+) line/.exec(text);
	if (!m) throw new Error(`No counts in "${text}"`);
	return [Number(m[1]), Number(m[2])];
}

test("GitHub's artifacts show on open without a click: unreviewed, counted in the bar, with a GitHub mark and link; HTML is text, never run", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	onGithub(p, { items: [perf(), visual()] });
	const s = await startCrb();
	await openFiles(page, s.url);
	// Both are there with no click, the section's title first.
	await expect(page.getByTestId("artifacts-heading")).toBeVisible();
	await expect(rowOf(page, PERF)).toBeVisible();
	await expect(rowOf(page, VISUAL)).toBeVisible();
	// Unreviewed, and counted with the PR's files: 4 + 2 lines on top of a.txt's and new.txt's.
	const [reviewed, shown] = await counts(page);
	expect(reviewed).toBe(0);
	expect(shown).toBeGreaterThanOrEqual(6);
	// Where they came from: the GitHub mark, named, a link to that artifact's page.
	const mark = rowOf(page, PERF).getByRole("link", {
		name: "From GitHub: perf-bot, version 1",
	});
	await expect(mark).toBeVisible();
	await expect(mark).toHaveAttribute("href", /\/pull\/\d+\/artifacts\/1$/);
	// Not "Not shared": an import is on GitHub already.
	await expect(
		rowOf(page, PERF).getByRole("img", { name: "Not shared" }),
	).toHaveCount(0);
	// Markdown is read as text and rendered by the sanitizing renderer.
	const md = await openRow(page, PERF);
	await expect(md.getByText("p95: 80 ms").first()).toBeVisible();
	// The HTML artifact is source text: its tags are on screen as characters,
	// nothing in it runs, and there is no frame or element made from it.
	const html = await openRow(page, VISUAL);
	await expect(html.getByText("window.__pwned = 1").first()).toBeVisible();
	await expect(html.getByText("<h1>Visual</h1>").first()).toBeVisible();
	await expect(html.locator("iframe, h1, script")).toHaveCount(0);
	expect(
		await page.evaluate(() => (window as { __pwned?: number }).__pwned),
	).toBe(undefined);
	// The tree names them too.
	await withTree(page, async (tree) => {
		await expect(tree.getByTestId("tree-artifacts-title")).toBeVisible();
		await expect(tree.getByText("Perf Report.md")).toBeVisible();
	});
	await expectNoPageOverflow(page);
	// Only reads: nothing was written to GitHub.
	expect(p.ghLog()).not.toMatch(/-X (POST|PUT|PATCH|DELETE)/);
});

test("loading: a spinner where they will appear while GitHub's answer is held, never 'none' or a final count; then the result", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({ scenario: { hold: ["artifacts"] } });
	onGithub(p, { items: [perf()] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	const counted = progress(page).and(page.locator("[aria-valuenow]"));
	await expectLoadingThen({
		// The bar is busy and counts nothing (the section is not made for a
		// first read: it would push the files down, and away again).
		loading: progress(page).and(page.locator('[aria-busy="true"]')),
		// No empty answer meanwhile: no complete-looking bar, no "no files".
		empty: [counted, page.getByText("This PR changes no files.")],
		// The tree has a spinner of its own meanwhile, and still no section.
		release: () =>
			withTree(page, async (tree) => {
				await expect(
					tree.getByRole("status", { name: GH_LOADING }),
				).toBeVisible();
				await expect(tree).toHaveAttribute("aria-busy", "true");
				await expect(tree.getByTestId("tree-artifacts-title")).toHaveCount(0);
				release(p.scenarioPath, "artifacts");
				// The answer: the section is made, the spinner is gone.
				await expect(tree.getByTestId("tree-artifacts-title")).toBeVisible();
				await expect(
					tree.getByRole("status", { name: GH_LOADING }),
				).toHaveCount(0);
			}),
		result: rowOf(page, PERF),
	});
	await expect(progress(page)).toBeVisible();
	await expect(counted).toBeVisible();
});

test("loading: the tree's spinner moves nothing, with or without artifacts on GitHub", async ({
	page,
	pr,
	startCrb,
}) => {
	// GitHub has none: the section never appears, so the files stay put.
	const p = await pr({ scenario: { hold: ["artifacts"] } });
	onGithub(p, { items: [] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	await withTree(page, async (tree) => {
		await expect(tree.getByRole("status", { name: GH_LOADING })).toBeVisible();
		await expect(tree.getByTestId("tree-artifacts-title")).toHaveCount(0);
		const first = tree.locator("ul li").first();
		await expect(first).toBeVisible();
		const before = await first.boundingBox();
		release(p.scenarioPath, "artifacts");
		await expect(tree.getByRole("status", { name: GH_LOADING })).toHaveCount(0);
		// No answer ever made the files move: not down for a section that
		// never came, nor back up.
		await expect(tree.getByTestId("tree-artifacts-title")).toHaveCount(0);
		const after = await first.boundingBox();
		expect(after?.y).toBe(before?.y);
		expect(after?.x).toBe(before?.x);
	});
});

test("a new version on GitHub shows after a refresh, and a delete on GitHub leaves 'Removed on GitHub'", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	onGithub(p, { items: [perf()] });
	const s = await startCrb();
	await openFiles(page, s.url);
	const row = await openRow(page, PERF);
	await expect(row.getByText("p95: 80 ms").first()).toBeVisible();
	await expect(row.getByRole("img", { name: "Removed on GitHub" })).toHaveCount(
		0,
	);
	// A new version on GitHub, then Refresh.
	editGithub(p, (items) => {
		items[0]?.versions.push({
			commit_oid: null,
			body: "# Perf\n\np95: 70 ms\nrps: 900\n",
			actor: "perf-bot",
			created_at: "2026-12-15T11:00:00Z",
		});
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(
		rowOf(page, PERF).getByRole("link", {
			name: "From GitHub: perf-bot, version 2",
		}),
	).toBeVisible();
	// The new version remounts the file, closed.
	await expect(
		(await openRow(page, PERF)).getByText("p95: 70 ms").first(),
	).toBeVisible();
	// Deleted on GitHub: ours stays, and says so.
	editGithub(p, (items) => {
		const item = items[0];
		if (item) item.deleted = true;
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	const removed = rowOf(page, PERF).getByRole("img", {
		name: "Removed on GitHub",
	});
	await expect(removed).toBeVisible();
	// A header icon like the rest (the mark's hit area is the same size).
	const markNow = rowOf(page, PERF).getByRole("link", {
		name: "From GitHub: perf-bot, version 2",
	});
	expect(await tapHeight(markNow)).toBeGreaterThanOrEqual(
		await tapHeight(removed),
	);
	await expect(
		(await openRow(page, PERF)).getByText("p95: 70 ms").first(),
	).toBeVisible();
	const [, shown] = await counts(page);
	expect(shown).toBeGreaterThanOrEqual(4);
});

test("preview not available: nothing is shown, nothing is wrong", async ({
	page,
	pr,
	startCrb,
}) => {
	// Held, so the page is seen waiting before the answer: the negative
	// checks below run after the answer, never before it.
	const p = await pr({ scenario: { hold: ["artifacts"] } });
	onGithub(p, { unavailable: 404, items: [perf()] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	const counted = progress(page).and(page.locator("[aria-valuenow]"));
	await expectLoadingThen({
		// The bar is busy and counts nothing (the section is not made for a
		// first read: it would push the files down, and away again).
		loading: progress(page).and(page.locator('[aria-busy="true"]')),
		empty: [counted],
		release: () => release(p.scenarioPath, "artifacts"),
		result: counted,
	});
	// Settled: no spinner left, no titles, no alert, the bar counts the PR's files.
	await expect(page.getByTestId("github-artifacts-status")).toHaveCount(0);
	await expect(page.getByTestId("artifacts-heading")).toHaveCount(0);
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(rowOf(page, PERF)).toHaveCount(0);
});

test("an import over the cap is skipped with its reason on the section, never silently; the rest shows", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	onGithub(p, {
		items: [
			perf(),
			{
				number: 3,
				creator: "perf-bot",
				name: `Huge ${"very-long-name ".repeat(6)}`,
				type: "generic",
				versions: [
					{
						commit_oid: null,
						body: "x".repeat(5 * 1024 * 1024 + 1),
						actor: "perf-bot",
						created_at: "2026-12-15T10:00:00Z",
					},
				],
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	await expect(rowOf(page, PERF)).toBeVisible();
	const skipped = page.getByTestId("github-artifacts-skipped");
	await expect(skipped).toHaveCount(1);
	await expect(skipped).toContainText("perf-bot/Huge");
	await expect(skipped).toContainText("Over 5 MiB");
	await expect(page.getByTestId("artifacts-heading")).toBeVisible();
	// The long name and reason wrap or cut inside the row: no sideways scroll
	// (the phone project runs this too).
	await expectNoPageOverflow(page);
});
