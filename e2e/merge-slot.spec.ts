import { execFileSync } from "node:child_process";
import type { Locator, Page } from "@playwright/test";
import { testGitEnv } from "../test/git-fixture";
import { fileSection, marksReady, marksStored, openFiles } from "./files-ui";
import { expect, type Pr, type PrOptions, reviewPage, test } from "./fixtures";
import {
	describeShifts,
	holdApi,
	layoutShifts,
	recordLayoutShifts,
	shiftPhase,
	shiftTotals,
} from "./layout-shift";

/*
 * The merge block keeps its place and is asked sooner (CAR-594): the
 * page asks `/merge` alongside `/session`, and while it is out the
 * overview (PrOverview.mergeHint: the server's last merge answer, else a
 * guess from the overview's own facts) says whether the block will likely
 * show, so its frame holds the place: its arrival moves nothing. The
 * empty place shows only once `/merge` said so, and a failed read leaves
 * no frame spinning.
 */

/** What the block's arrival may move the page: about nothing. */
const MAX_SHIFT = 0.005;

const LINES = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
const text = (changed: Record<number, string>) =>
	`${LINES.map((l, i) => changed[i + 1] ?? l).join("\n")}\n`;

/**
 * The viewer's (Octo_Cat's) own PR, ready to merge and approved (the
 * overview's guess: guessMergeHint), unless `over` says.
 */
function ready(over: PrOptions["overview"] = {}): PrOptions {
	return {
		reviews: [
			{
				author: { login: "rev1", __typename: "User" },
				state: "APPROVED",
				submittedAt: "2026-01-02T10:00:00Z",
			},
		],
		files: [
			{
				message: "Change two lines",
				files: {
					"a.txt": text({ 5: "line 5 changed", 20: "line 20 changed" }),
				},
			},
		],
		overview: {
			title: "Cache widgets",
			author: { login: "Octo_Cat" },
			headRefName: "feature/cache",
			mergeable: "MERGEABLE",
			mergeStateStatus: "CLEAN",
			statusCheckRollup: [],
			...over,
		},
	};
}

/** `p` merged (as merged-pr.spec's: main fast-forwarded onto its head). */
function merge(p: Pr, headDeleted: boolean) {
	execFileSync("git", ["update-ref", "refs/heads/main", p.head()], {
		cwd: p.repo.path,
		env: testGitEnv(),
	});
	const at = new Date(Date.now() - 3_600_000).toISOString();
	p.editScenario((sc) => {
		const entry = sc.prs[p.number];
		if (!entry) throw new Error(`no PR ${p.number}`);
		entry.view = {
			...entry.view,
			state: "MERGED",
			mergedAt: at,
			closedAt: at,
			mergedBy: { login: "maintainer" },
			baseRefOid: p.mergeBase,
			headDeleted,
		};
	});
}

/** The page shown's (the kept pages hold theirs hidden). */
const vis = (page: Page, testId: string) =>
	page.getByTestId(testId).filter({ visible: true });
const block = (page: Page) => vis(page, "merge-block");
const frame = (page: Page) => vis(page, "merge-block-loading");

/** A box's height, rounded to the pixel. */
const height = async (l: Locator) =>
	Math.round((await l.boundingBox())?.height ?? -1);

/** Waits for the page's web fonts: their swap is no late answer. */
const fontsReady = (page: Page) =>
	page.evaluate(() => document.fonts.ready.then(() => true));

/** The merge phase's shifts stay about nothing; the failure says what moved. */
async function expectSteady(page: Page) {
	const shifts = (await layoutShifts(page)).filter((x) => x.phase === "merge");
	const { total } = shiftTotals(shifts);
	test.info().annotations.push({
		type: "layout shift",
		description: total.toFixed(4),
	});
	expect(
		total,
		`layout shift ${total.toFixed(4)}\n${describeShifts(shifts)}`,
	).toBeLessThan(MAX_SHIFT);
}

/** GitHub's merge reads so far (gh.ts MERGE_FACTS_QUERY). */
const mergeReads = (p: Pr) =>
	(p.ghLog().match(/query PrMergeFacts\(/g) ?? []).length;

/**
 * Opens the Overview at `url` with `/session`, `/overview` and `/merge`
 * held: the merge read is asked while the session's is still out. Then
 * the session and the overview go: the overview comes with its hint.
 */
async function openOverview(page: Page, url: string) {
	await recordLayoutShifts(page);
	const session = await holdApi(page, /^\/session$/);
	const overview = await holdApi(page, /^\/overview$/);
	const merge = await holdApi(page, /^\/merge$/);
	await page.goto(url);
	await fontsReady(page);
	await expect.poll(session.held).toBeGreaterThan(0);
	// Asked alongside the session (and before any page that shows the
	// block is up), not after it.
	await expect.poll(merge.held).toBeGreaterThan(0);
	expect(session.held()).toBe(1);
	await session.release();
	await overview.release();
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toBeVisible();
	return merge;
}

const VARIANTS = [
	{ name: "", width: 0 },
	// The phone's floor (principle 5).
	{ name: ", 360px wide", width: 360, phoneOnly: true },
];

for (const v of VARIANTS) {
	test(`the overview keeps the merge block's place while it loads${v.name} (CAR-594)`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		test.skip(Boolean(v.phoneOnly) && !isMobile, "the phone's width");
		const p = await pr(ready());
		if (v.width) await page.setViewportSize({ width: v.width, height: 780 });
		const s = await startCrb();
		const merge = await openOverview(page, s.url);
		// Its frame, where the block comes, until the merge read answers.
		await expect(frame(page)).toBeVisible();
		await expect(frame(page)).toHaveAttribute("aria-busy", "true");
		await expect(block(page)).toHaveCount(0);
		const kept = await height(frame(page));
		await shiftPhase(page, "merge");
		await merge.release();
		await expect(block(page)).toBeVisible();
		await expect(frame(page)).toHaveCount(0);
		expect(await height(block(page))).toBe(kept);
		await expectSteady(page);
		// One GitHub merge read for the load (CAR-598).
		expect(mergeReads(p)).toBe(1);
	});
}

for (const deleted of [false, true]) {
	test(`a merged PR ${deleted ? "whose branch is gone keeps no place" : "whose branch is left keeps Delete branch's place"} (CAR-594)`, async ({
		page,
		pr,
		startCrb,
	}) => {
		const p = await pr(ready());
		merge(p, deleted);
		const s = await startCrb();
		const held = await openOverview(page, s.url);
		if (deleted) {
			// No place is kept, before or after the answer.
			await expect(frame(page)).toHaveCount(0);
			await shiftPhase(page, "merge");
			await held.release();
			await expect.poll(() => mergeReads(p)).toBe(1);
			await expect(frame(page)).toHaveCount(0);
			await expect(block(page)).toHaveCount(0);
		} else {
			// The overview's facts guess no block (most merged branches go):
			// this first answer moves the page once.
			await expect(frame(page)).toHaveCount(0);
			await held.release();
			await expect(block(page)).toHaveAttribute("aria-label", "Merged");
			// Opened again, the server's last answer keeps the place.
			await page.unrouteAll({ behavior: "wait" });
			const again = await openOverview(page, s.url);
			await expect(frame(page)).toBeVisible();
			const kept = await height(frame(page));
			await shiftPhase(page, "merge");
			await again.release();
			await expect(block(page)).toHaveAttribute("aria-label", "Merged");
			await expect(frame(page)).toHaveCount(0);
			expect(await height(block(page))).toBe(kept);
		}
		await expectSteady(page);
	});
}

test("someone else's PR keeps no merge block's place on the Overview (CAR-594)", async ({
	page,
	pr,
	startCrb,
}) => {
	// Ready to merge, but not the viewer's: the block is the Final Verdict's.
	const p = await pr(ready({ author: { login: "alice" } }));
	const s = await startCrb();
	const merge = await openOverview(page, s.url);
	await expect(frame(page)).toHaveCount(0);
	await shiftPhase(page, "merge");
	await merge.release();
	await expect.poll(() => mergeReads(p)).toBe(1);
	await expect(block(page)).toHaveCount(0);
	await expect(frame(page)).toHaveCount(0);
	await expectSteady(page);
});

test("a failed merge read leaves no merge frame spinning (CAR-594)", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/500|Failed to load/);
	await pr(ready());
	const s = await startCrb();
	let fail: () => void = () => {};
	const failed = new Promise<void>((r) => {
		fail = r;
	});
	await page.route(
		(url) => /^\/api\/r\/[^/]+\/merge$/.test(url.pathname),
		async (route) => {
			await failed;
			await route.fulfill({
				status: 500,
				contentType: "application/json",
				body: JSON.stringify({ error: "Internal Server Error" }),
			});
		},
	);
	await page.goto(s.url);
	await expect(frame(page)).toBeVisible();
	fail();
	await expect(frame(page)).toHaveCount(0);
	await expect(block(page)).toHaveCount(0);
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toBeVisible();
});

/**
 * Opens Files changed with `/review` and `/merge` held until the overview
 * (with its hint) is in, then lets the review go: the block's frame comes
 * with the bar, under it; then the merge read: the block in its place.
 */
async function filesInTurn(page: Page, url: string, p: Pr) {
	await recordLayoutShifts(page);
	const review = await holdApi(page, /^\/review$/);
	const merge = await holdApi(page, /^\/merge$/);
	const overview = page.waitForResponse((r) =>
		/^\/api\/r\/[^/]+\/overview$/.test(new URL(r.url()).pathname),
	);
	await page.goto(reviewPage(url, "files"));
	await fontsReady(page);
	await overview;
	await expect.poll(merge.held).toBeGreaterThan(0);
	await review.release();
	await expect(fileSection(page, "a.txt")).toBeVisible();
	await expect(frame(page)).toBeVisible();
	await expect(block(page)).toHaveCount(0);
	const kept = await height(frame(page));
	await shiftPhase(page, "merge");
	await merge.release();
	await expect(block(page)).toBeVisible();
	await expect(frame(page)).toHaveCount(0);
	expect(await height(block(page))).toBe(kept);
	await expectSteady(page);
	expect(mergeReads(p)).toBeGreaterThan(0);
}

for (const v of VARIANTS) {
	test(`Files changed keeps the merge block's place under its bar${v.name} (CAR-594)`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		test.skip(Boolean(v.phoneOnly) && !isMobile, "the phone's width");
		const p = await pr(ready());
		if (v.width) await page.setViewportSize({ width: v.width, height: 780 });
		const s = await startCrb();
		await filesInTurn(page, s.url, p);
	});
}

test("the since view keeps the merge block's place under its bar (CAR-594)", async ({
	page,
	pr,
	startCrb,
}) => {
	// A mark, a push, the since view and a second mark before the measure.
	test.slow();
	const p = await pr(ready());
	const s = await startCrb();
	await openFiles(page, s.url);
	const a = fileSection(page, "a.txt");
	await a.getByRole("button", { name: "Expand file" }).click();
	await marksReady(page, a);
	await a
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await marksStored(page);
	p.moveHead({
		message: "Rework line 5",
		files: { "a.txt": text({ 5: "line 5 reworked", 20: "line 20 changed" }) },
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		// The head check's fetch on a loaded machine (rereview.spec's GIT_WAIT).
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	const since = fileSection(page, "a.txt");
	await since.getByRole("button", { name: "Expand file" }).click();
	await expect(since.getByTestId("diff-line").first()).toBeVisible();
	await marksReady(page, since);
	await since
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await marksStored(page);
	// Files opened afresh on the since view (PS1 → PS2).
	await filesInTurn(page, s.url, p);
	await expect(
		page
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
});
