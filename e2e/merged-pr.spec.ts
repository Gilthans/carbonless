import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { homePr } from "../test/fake-gh/scenario";
import { testGitEnv } from "../test/git-fixture";
import { expectNoPageOverflow, fileSection, openFiles } from "./files-ui";
import { expect, type Pr, startServe, stopChild, test } from "./fixtures";

/**
 * A merged or closed PR stays viewable (CAR-527): its review opens from
 * `crb <pr>` and from Home, its files there, under a big banner that says
 * Merged, by whom and when, in the page under the header.
 */

const MERGED_AT = new Date(Date.now() - 2 * 3_600_000).toISOString();

/**
 * `p` merged by maintainer two hours ago: main moved onto its head (as a
 * fast-forward landing would, so the base tip's comparison is empty), and
 * GitHub's baseRefOid where its last push saw the base (its fork point).
 */
function merge(p: Pr) {
	execFileSync("git", ["update-ref", "refs/heads/main", p.head()], {
		cwd: p.repo.path,
		env: testGitEnv(),
	});
	p.editScenario((s) => {
		const entry = s.prs[p.number];
		if (!entry) throw new Error(`no PR ${p.number}`);
		entry.view = {
			...entry.view,
			state: "MERGED",
			mergedAt: MERGED_AT,
			closedAt: MERGED_AT,
			mergedBy: { login: "maintainer" },
			baseRefOid: p.mergeBase,
		};
	});
}

const banner = (page: Page) =>
	page.getByRole("region", { name: "PR merged" }).filter({ visible: true });

/** The banner says who merged it and when; it sits under the header, no page overflow. */
async function expectBanner(page: Page) {
	const b = banner(page);
	await expect(b).toBeVisible();
	await expect(b).toContainText("Merged");
	await expect(b.getByTestId("pr-ended-by")).toHaveText("maintainer");
	await expect(b.locator("time")).toHaveText("2 hours ago");
	await expect(b.locator("time")).toHaveAttribute("datetime", MERGED_AT);
	const header = await page.locator("[data-app-header]").boundingBox();
	const box = await b.boundingBox();
	expect(header && box && box.y >= header.y + header.height).toBe(true);
	await expectNoPageOverflow(page);
}

test.describe("crb <pr>", () => {
	test.use({ crbClient: "cli" });

	test("crb <pr> on a merged PR prints a link that opens its review: the Merged banner and its files (CAR-527)", async ({
		page,
		pr,
		startCrb,
	}) => {
		const p = await pr();
		merge(p);
		const crb = await startCrb();
		expect(crb.url).toMatch(/\/r\/[0-9a-z]+$/);
		await openFiles(page, crb.url);
		await expect(fileSection(page, "a.txt")).toBeVisible();
		await expect(fileSection(page, "new.txt")).toBeVisible();
		await expectBanner(page);
		// On every page of the review: the Overview too.
		await page.getByRole("link", { name: "Overview" }).first().click();
		await expect(banner(page)).toBeVisible();
	});
});

test.describe("Home", () => {
	// Its own crb serve: Home reads the config's views.
	test.use({ crbServer: "own" });

	test("a merged PR's row on Home opens its review, never GitHub: the Merged banner and its files (CAR-527)", async ({
		page,
		pr,
		workdir,
	}) => {
		const p = await pr({ overview: { title: "Cache widgets" } });
		merge(p);
		p.editScenario((s) => {
			s.repos = {
				[p.ownerRepo]: {
					prs: [
						homePr({
							repo: p.ownerRepo,
							number: p.number,
							title: "Cache widgets",
							author: "alice",
							state: "MERGED",
							closedAt: MERGED_AT,
						}),
					],
				},
			};
		});
		const config = join(workdir, "config", "carbonless");
		mkdirSync(config, { recursive: true });
		writeFileSync(
			join(config, "config.json"),
			JSON.stringify({ views: [{ name: "My PRs", repos: [p.ownerRepo] }] }),
		);
		// The fake avatars' host doesn't resolve: serve each a plain disc.
		await page.route("https://avatars.example/**", (route) =>
			route.fulfill({
				contentType: "image/svg+xml",
				body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle cx="1" cy="1" r="1"/></svg>',
			}),
		);
		const served = await startServe(workdir);
		try {
			await page.goto(served.url);
			const row = page
				.getByRole("region", { name: /^Recently closed/ })
				.getByRole("link", { name: /Cache widgets/ });
			await expect(row).toHaveAttribute(
				"href",
				`/pr/${p.ownerRepo}/${p.number}`,
			);
			await row.click();
			await expect(page).toHaveURL(/\/r\/[0-9a-z]+/);
			await expectBanner(page);
			await page.getByRole("link", { name: "Files changed" }).first().click();
			await expect(fileSection(page, "a.txt")).toBeVisible();
			await expect(fileSection(page, "new.txt")).toBeVisible();
			await expect(banner(page)).toBeVisible();
		} finally {
			await page.goto("about:blank");
			await stopChild(served.child);
		}
	});
});
