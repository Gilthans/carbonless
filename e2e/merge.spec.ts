import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import {
	MERGE_ARM_MS,
	MERGE_CLICK_GUARD_MS,
	MERGE_CONFIRM_MIN_MS,
} from "../src/shared/merge";
import {
	letThrough,
	release,
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import { testGitEnv } from "../test/git-fixture";
import { fileAction, fileSection, marksStored, openFiles } from "./files-ui";
import {
	advanceUntilVisible,
	expect,
	installClock,
	type Pr,
	type PrOptions,
	reviewPage,
	test,
} from "./fixtures";

/**
 * The merge banner (CAR-454): on every page of a review whenever GitHub
 * would let the viewer merge now; two clicks merge (the first arms);
 * methods the repo allows, remembered per repo; the commit message box;
 * the merge queue; GitHub's refusals; the in-flight spinner. The viewer
 * is Octo_Cat, the PR's author; the PR is MERGEABLE and CLEAN unless a
 * test says otherwise.
 */
function ready(more: Partial<PrOptions> = {}): PrOptions {
	return {
		...more,
		overview: {
			title: "Cache widgets",
			// The viewer's own PR: the block shows on every page.
			author: { login: "Octo_Cat" },
			headRefName: "feature/cache",
			mergeable: "MERGEABLE",
			mergeStateStatus: "CLEAN",
			...more.overview,
		},
	};
}

const stored = (p: Pr) =>
	JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
const writes = (p: Pr) => stored(p).mergeWrites ?? [];
const mutations = (p: Pr) =>
	(p.ghLog().match(/mutation Pr(Merge|Enqueue|Dequeue|DeleteBranch)\(/g) ?? [])
		.length;

/**
 * A merge block's element on the page showing (the kept pages hold theirs
 * hidden).
 */
const vis = (page: Page, testId: string) =>
	page.getByTestId(testId).filter({ visible: true });
const bar = (page: Page) => vis(page, "merge-block");
const mergeButton = (page: Page) => vis(page, "merge-button");

/**
 * Two deliberate clicks (the page's clock installed): the first arms once
 * its re-read of GitHub answers, the second confirms past the minimum
 * delay.
 */
async function confirmMerge(page: Page) {
	await mergeButton(page).click();
	await expect(mergeButton(page)).toHaveAttribute("data-armed", "true");
	await page.clock.fastForward(MERGE_CONFIRM_MIN_MS);
	await mergeButton(page).click();
}

/** Counts the page's merge writes (POST …/merge) from now on. */
function mergePosts(page: Page): () => number {
	let n = 0;
	page.on("request", (r) => {
		if (r.method() === "POST" && new URL(r.url()).pathname.endsWith("/merge")) {
			n++;
		}
	});
	return () => n;
}

/**
 * Stops the page's clock (a second ahead, so never in its past): app
 * timers and the page's own guards see only the time a test then moves
 * (`runFor`, advanceUntilVisible). Nothing may be armed when it jumps.
 */
async function pauseClock(page: Page) {
	await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
}

/** The armed Merge button (its re-read answered). */
const armedButton = (page: Page) =>
	page.locator('[data-testid="merge-button"][data-armed]:visible');

test("the block shows in each page's own place: above What it does, under the progress bar, instead of GitHub's line; no bar at the top", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(ready());
	const s = await startCrb();
	const below = async (
		upper: import("@playwright/test").Locator,
		lower: import("@playwright/test").Locator,
	) => {
		const u = await upper.boundingBox();
		const l = await lower.boundingBox();
		expect(u && l && l.y >= u.y + u.height - 1).toBe(true);
	};
	// Overview: right above What it does.
	await page.goto(s.url);
	await expect(bar(page)).toBeVisible();
	await below(bar(page), page.getByRole("heading", { name: /what it does/i }));
	// Files changed: under the progress bar.
	await page.goto(reviewPage(s.url, "files"));
	await expect(bar(page)).toBeVisible();
	await below(
		page.getByRole("progressbar", { name: "Review progress" }),
		bar(page),
	);
	// Final Verdict: GitHub's "ready to merge" line gives way to it.
	await page.goto(reviewPage(s.url, "verdict"));
	await expect(bar(page)).toBeVisible();
	await expect(vis(page, "github-status")).toHaveCount(0);
	for (const tab of ["", "files", "verdict"]) {
		await page.goto(reviewPage(s.url, tab));
		await expect(bar(page)).toHaveAccessibleName("Ready to merge");
		await expect(
			bar(page).getByRole("img", { name: "Ready to merge" }),
		).toBeVisible();
		await expect(mergeButton(page)).toHaveText("Merge");
		// A block in the page, never pinned at its top.
		await expect(
			page.locator("[data-pinned-top] [data-testid=merge-block]"),
		).toHaveCount(0);
		// A tap target of 40px.
		expect(
			(await mergeButton(page).boundingBox())?.height,
		).toBeGreaterThanOrEqual(40);
		// No horizontal page scroll (the phone too).
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			),
		).toBe(true);
	}
});

test("someone else's PR: the block shows on the Final Verdict only", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(ready({ overview: { author: { login: "alice" } } }));
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	await expect(bar(page)).toBeVisible();
	await expect(vis(page, "github-status")).toHaveCount(0);
	// The facts are in (the Verdict shows the block): the other tabs,
	// opened from it, show none.
	await page.getByRole("link", { name: "Overview" }).click();
	await expect(
		page.getByRole("heading", { name: /what it does/i }),
	).toBeVisible();
	await expect(bar(page)).toHaveCount(0);
	await page.getByRole("link", { name: "Files changed" }).click();
	await expect(
		page.getByRole("progressbar", { name: "Review progress" }),
	).toBeVisible();
	await expect(bar(page)).toHaveCount(0);
});

test("no banner where GitHub wouldn't merge: blocked, a draft, no permission", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(ready({ overview: { mergeStateStatus: "BLOCKED" } }));
	const s = await startCrb();
	await page.goto(s.url);
	await expect(page.getByTestId("header-title-row")).toBeVisible();
	await expect.poll(() => p.ghLog()).toMatch(/query PrMergeFacts/);
	await expect(bar(page)).toHaveCount(0);
	// Now it is clean, but a draft: still none after a Refresh.
	p.editScenario((s) => {
		const v = s.prs[p.number]?.view as Record<string, unknown>;
		v.mergeStateStatus = "CLEAN";
		v.isDraft = true;
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect
		.poll(() => (p.ghLog().match(/query PrMergeFacts/g) ?? []).length)
		.toBeGreaterThanOrEqual(2);
	await expect(bar(page)).toHaveCount(0);
	// Not a draft, but the viewer can only read.
	p.editScenario((s) => {
		(s.prs[p.number]?.view as Record<string, unknown>).isDraft = false;
		s.mergeRepo = { viewerPermission: "READ" };
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect
		.poll(() => (p.ghLog().match(/query PrMergeFacts/g) ?? []).length)
		.toBeGreaterThanOrEqual(3);
	await expect(bar(page)).toHaveCount(0);
	// The Final Verdict keeps GitHub's own line, as before.
	await page.goto(reviewPage(s.url, "verdict"));
	await expect(vis(page, "github-status")).toBeVisible();
	await expect(bar(page)).toHaveCount(0);
});

test("one click arms and doesn't merge; the arm lapses; two clicks merge; Delete branch ignores a click at once", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(ready());
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	await mergeButton(page).click();
	await expect(mergeButton(page)).toHaveAccessibleName("Confirm merge");
	await expect(mergeButton(page)).toHaveAttribute("data-armed", "true");
	// The window lapses: back to Merge, nothing sent.
	await page.clock.fastForward(MERGE_ARM_MS);
	await expect(mergeButton(page)).toHaveAccessibleName("Merge");
	// Escape disarms too.
	await mergeButton(page).click();
	await expect(mergeButton(page)).toHaveAttribute("data-armed", "true");
	await page.keyboard.press("Escape");
	await expect(mergeButton(page)).toHaveAccessibleName("Merge");
	// A click elsewhere too.
	await mergeButton(page).click();
	await expect(mergeButton(page)).toHaveAttribute("data-armed", "true");
	await page.getByTestId("header-title").click();
	await expect(mergeButton(page)).toHaveAccessibleName("Merge");
	expect(mutations(p)).toBe(0);
	// Two clicks merge, with GitHub's default method and message, on the
	// head the page shows. The clock stops: Delete branch, appearing where
	// Merge was, must still be inside its click guard.
	await pauseClock(page);
	await mergeButton(page).click();
	await advanceUntilVisible(page, armedButton(page));
	await page.clock.runFor(MERGE_CONFIRM_MIN_MS);
	await mergeButton(page).click();
	const del = vis(page, "merge-delete-branch");
	await advanceUntilVisible(page, del, { maxMs: MERGE_CLICK_GUARD_MS / 2 });
	// A click that lands at once (the merge's clicks, an impatient one): ignored.
	await del.click();
	await page.clock.resume();
	await expect
		.poll(() => writes(p))
		.toEqual([
			{ op: "merge", number: p.number, method: "MERGE", head: p.head() },
		]);
	// GitHub has it merged: the banner gives way, Delete branch offered
	// (branches are kept on merge), the overview says Merged.
	await expect(vis(page, "merge-branch")).toHaveText("feature/cache");
	await expect(mergeButton(page)).toHaveCount(0);
	await expect(page.getByText("Merged", { exact: true }).first()).toBeVisible();
	// A merged PR can't conflict: no conflicts chip (CAR-531).
	const readiness = page
		.getByRole("region", { name: "Is it ready" })
		.getByRole("list", { name: "Readiness" });
	await expect(readiness).toBeVisible();
	await expect(readiness).not.toContainText("onflicts");
	// Past the guard, one click deletes it (the ignored one wrote nothing:
	// the branch would be gone, and its bar with it).
	await page.clock.fastForward(MERGE_CLICK_GUARD_MS);
	await del.click();
	await expect(bar(page)).toHaveCount(0);
	expect(writes(p).map((w) => w.op)).toEqual(["merge", "deleteRef"]);
});

test("a double click or a held Enter never merges", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(ready());
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	const posts = mergePosts(page);
	// A double click from rest arms, no more.
	await mergeButton(page).dblclick();
	await expect(armedButton(page)).toBeVisible();
	await page.clock.fastForward(MERGE_ARM_MS);
	await expect(mergeButton(page)).toHaveAccessibleName("Merge");
	// Armed, a double click within the minimum delay (the clock stopped at
	// the arm): neither of its clicks confirms.
	await pauseClock(page);
	await mergeButton(page).click();
	await advanceUntilVisible(page, armedButton(page));
	await mergeButton(page).dblclick();
	await page.clock.resume();
	await page.clock.fastForward(MERGE_ARM_MS);
	await expect(mergeButton(page)).toHaveAccessibleName("Merge");
	// A held Enter: its first press arms; its repeats, past the minimum
	// delay, never confirm.
	await mergeButton(page).focus();
	await page.keyboard.down("Enter");
	await expect(mergeButton(page)).toHaveAttribute("data-armed", "true");
	await page.clock.fastForward(MERGE_CONFIRM_MIN_MS);
	await page.keyboard.down("Enter");
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(mergeButton(page)).toHaveAttribute("data-armed", "true");
	await page.clock.fastForward(MERGE_ARM_MS);
	await expect(mergeButton(page)).toHaveAccessibleName("Merge");
	expect(posts()).toBe(0);
	expect(mutations(p)).toBe(0);
});

test("the head the page shows: a newer head on GitHub offers View, not Merge", async ({
	page,
	pr,
	startCrb,
}) => {
	// It opens the review six times (four addresses, the Overview, the new
	// head): 15-27 s on a loaded machine, past the default's reach.
	test.setTimeout(60_000);
	const p = await pr(ready());
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	await expect(mergeButton(page)).toBeVisible();
	const seen = p.head();
	// The author pushes; the page's own reads (the 5-minute poll) see it,
	// no Refresh.
	p.moveHead({ message: "more", files: { "b.txt": "b\n" } });
	await page.clock.fastForward(300_000);
	await expect(vis(page, "merge-view-head")).toBeVisible();
	await expect(mergeButton(page)).toHaveCount(0);
	expect(mutations(p)).toBe(0);
	// A `?head=` the page doesn't show counts for nothing: on the Overview,
	// on the Final Verdict, a prefix or capitals on Files changed.
	const b = p.head();
	for (const [tab, head] of [
		["", b],
		["verdict", b],
		["files", b.slice(0, 7)],
		["files", b.toUpperCase()],
	] as const) {
		await page.goto(reviewPage(s.url, tab, `?head=${head}`));
		await expect(vis(page, "merge-view-head")).toBeVisible();
		await expect(mergeButton(page)).toHaveCount(0);
	}
	expect(mutations(p)).toBe(0);
	// Viewing the new head offers Merge on it, once its diff has loaded.
	await page.goto(s.url);
	let showDiff = () => {};
	const diffHeld = new Promise<void>((resolve) => {
		showDiff = resolve;
	});
	await page.route(
		(url) => /\/review$/.test(url.pathname) && url.searchParams.has("head"),
		async (route) => {
			await diffHeld;
			await route.continue();
		},
	);
	await vis(page, "merge-view-head").click();
	await expect(page).toHaveURL(new RegExp(`head=${b}`));
	// While its diff loads, no Merge (the block sits under the diff's
	// progress bar, and counts the head as shown only once it is in).
	await expect(mergeButton(page)).toHaveCount(0);
	showDiff();
	await confirmMerge(page);
	await expect.poll(() => writes(p).map((w) => w.head)).toEqual([b]);
	expect(b).not.toBe(seen);
});

test("the first click reads GitHub again: a PR no longer ready, or a moved head, doesn't arm", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(ready());
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	await expect(mergeButton(page)).toBeVisible();
	// A required check fails meanwhile: GitHub says BLOCKED.
	p.editScenario((sc) => {
		(sc.prs[p.number]?.view as Record<string, unknown>).mergeStateStatus =
			"BLOCKED";
	});
	await mergeButton(page).click();
	await expect(bar(page)).toHaveCount(0);
	// Ready again, then the head moves before the click: Head moved, no arm.
	p.editScenario((sc) => {
		(sc.prs[p.number]?.view as Record<string, unknown>).mergeStateStatus =
			"CLEAN";
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(mergeButton(page)).toBeVisible();
	p.moveHead({ message: "more", files: { "b.txt": "b\n" } });
	await mergeButton(page).click();
	await expect(vis(page, "merge-view-head")).toBeVisible();
	// Refresh moves an unstarted review to the new head: Merge on it.
	await vis(page, "merge-refresh-head").click();
	await confirmMerge(page);
	await expect.poll(() => writes(p).map((w) => w.head)).toEqual([p.head()]);
});

for (const [where, tab] of [
	["the Final Verdict", "verdict"],
	["the since view", "files"],
] as const) {
	test(`Merge asks to confirm at once on ${where}, and waits there for GitHub's answer (CAR-571)`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		const p = await pr(ready());
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		const s = await startCrb();
		let search = "";
		if (tab === "files") {
			// PS 1 reviewed in part, then a push: what is new since PS 1.
			await openFiles(page, s.url, "Lines");
			await fileAction(fileSection(page, "new.txt"), "Mark remaining reviewed");
			await marksStored(page);
			const head = p.moveHead({ message: "more", files: { "b.txt": "b\n" } });
			search = `?head=${head}&from=1`;
		}
		await installClock(page);
		await page.goto(reviewPage(s.url, tab, search));
		if (tab === "files") {
			await expect(fileSection(page, "b.txt")).toBeVisible();
			await expect(
				page
					.getByTestId("ps-node-ps1")
					.getByRole("button", { name: "comparison base", exact: true }),
			).toBeVisible();
		}
		await expect(mergeButton(page)).toHaveText("Merge");
		const before = await mergeButton(page).boundingBox();
		const posts = mergePosts(page);
		p.editScenario((sc) => {
			sc.hold = ["mergeFacts"];
		});
		await mergeButton(page).click();
		// GitHub hasn't answered: the confirmation is there, its button waiting.
		await expect(mergeButton(page)).toHaveAccessibleName("Confirm merge");
		const spinner = mergeButton(page).getByRole("status", { name: "Checking" });
		await expect(spinner).toBeVisible();
		await expect(bar(page)).toHaveAttribute("aria-busy", "true");
		await expect(mergeButton(page)).toBeDisabled();
		await expect(armedButton(page)).toHaveCount(0);
		expect(await mergeButton(page).boundingBox()).toEqual(before);
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			),
		).toBe(true);
		// However long GitHub takes it stays, and a click on it sends nothing.
		await page.clock.fastForward(MERGE_ARM_MS);
		await mergeButton(page).click({ force: true });
		await expect(mergeButton(page)).toHaveAccessibleName("Confirm merge");
		release(p.scenarioPath, "mergeFacts");
		await expect(armedButton(page)).toBeVisible();
		await expect(spinner).toHaveCount(0);
		expect(await mergeButton(page).boundingBox()).toEqual(before);
		expect(posts()).toBe(0);
		// The ignored click restarted the double-click guard.
		await page.clock.fastForward(MERGE_CONFIRM_MIN_MS);
		await mergeButton(page).click();
		await expect
			.poll(() => writes(p))
			.toEqual([
				{ op: "merge", number: p.number, method: "MERGE", head: p.head() },
			]);
		expect(posts()).toBe(1);
	});
}

for (const by of ["the pointer", "Space"] as const) {
	test(`a press of ${by} begun while GitHub is checked doesn't merge when released after its answer (CAR-571)`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		const p = await pr(ready());
		const s = await startCrb();
		await installClock(page);
		await page.goto(reviewPage(s.url, "verdict"));
		await expect(mergeButton(page)).toHaveText("Merge");
		const posts = mergePosts(page);
		p.editScenario((sc) => {
			sc.hold = ["mergeFacts"];
		});
		await mergeButton(page).click();
		await expect(mergeButton(page)).toHaveAccessibleName("Confirm merge");
		await page.clock.fastForward(MERGE_CONFIRM_MIN_MS);
		/** The browser's own events for the button, to see the click arrive. */
		await mergeButton(page).evaluate((el) => {
			el.addEventListener("click", () => {
				el.dataset.clicked = "";
			});
		});
		const box = await mergeButton(page).boundingBox();
		if (!box) throw new Error("no Merge button");
		const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
		let up: () => Promise<unknown>;
		if (by === "Space") {
			// The button kept the focus from its click.
			await expect(mergeButton(page)).toBeFocused();
			await page.keyboard.down(" ");
			up = () => page.keyboard.up(" ");
		} else if (isMobile) {
			const cdp = await page.context().newCDPSession(page);
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchStart",
				touchPoints: [at],
			});
			up = () =>
				cdp.send("Input.dispatchTouchEvent", {
					type: "touchEnd",
					touchPoints: [],
				});
		} else {
			await page.mouse.move(at.x, at.y);
			await page.mouse.down();
			up = () => page.mouse.up();
		}
		release(p.scenarioPath, "mergeFacts");
		await expect(armedButton(page)).toBeVisible();
		await page.clock.fastForward(MERGE_CONFIRM_MIN_MS);
		await up();
		// Held long, a touch is a long press, which clicks nothing.
		if (!(isMobile && by === "the pointer")) {
			await expect(mergeButton(page)).toHaveAttribute("data-clicked", "");
		}
		await expect(armedButton(page)).toBeVisible();
		expect(posts()).toBe(0);
		// A press of its own, past the guard, merges.
		await page.clock.fastForward(MERGE_CONFIRM_MIN_MS);
		await mergeButton(page).click();
		await expect.poll(() => writes(p).map((w) => w.op)).toEqual(["merge"]);
		expect(posts()).toBe(1);
	});
}

for (const queue of [false, true]) {
	test(`armed, the ${queue ? "Merge when ready" : "Merge"} button keeps its place and width (360px too), and its tooltip says so`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		await pr(
			ready(queue ? { scenario: { mergeRepo: { mergeQueue: true } } } : {}),
		);
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		const s = await startCrb();
		await installClock(page);
		await page.goto(s.url);
		const before = await mergeButton(page).boundingBox();
		const barBefore = await bar(page).boundingBox();
		await mergeButton(page).click();
		await expect(mergeButton(page)).toHaveAttribute("data-armed", "true");
		const armed = await mergeButton(page).boundingBox();
		const barArmed = await bar(page).boundingBox();
		expect(armed).toEqual(before);
		expect(barArmed?.height).toBe(barBefore?.height);
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			),
		).toBe(true);
		// Focused anew (the keyboard's way in): the tooltip opens at once,
		// placed by its trigger's ref.
		await mergeButton(page).evaluate((el) => (el as HTMLElement).blur());
		await mergeButton(page).focus();
		// Its tooltip is aria-hidden (the name says the same): by its text.
		await expect(
			page.locator('[role="tooltip"]', {
				hasText: "Click again to merge",
			}),
		).toBeVisible();
	});
}

test("the method menu shows only with more than one method, and is remembered per repo", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(
		ready({
			scenario: {
				mergeRepo: {
					rebaseMergeAllowed: false,
					viewerDefaultMergeMethod: "SQUASH",
				},
			},
		}),
	);
	// A second PR of the same repo, on the same head.
	const other = p.number + 1000;
	execFileSync("git", ["update-ref", `refs/pull/${other}/head`, p.head()], {
		cwd: p.repo.path,
		env: testGitEnv(),
	});
	p.editScenario((s) => {
		const first = s.prs[p.number];
		if (!first) throw new Error("no PR");
		s.prs[other] = JSON.parse(
			JSON.stringify({
				...first,
				view: {
					...first.view,
					number: other,
					url: `https://github.com/${p.ownerRepo}/pull/${other}`,
				},
			}),
		);
	});
	const s = await startCrb();
	await page.goto(s.url);
	const menu = vis(page, "merge-method");
	// GitHub's default for the viewer first.
	await expect(menu).toHaveValue("SQUASH");
	await expect(menu.locator("option")).toHaveText(["Merge commit", "Squash"]);
	await Promise.all([
		page.waitForResponse((r) => r.url().includes("/merge/prefs")),
		menu.selectOption("MERGE"),
	]);
	await page.reload();
	await expect(menu).toHaveValue("MERGE");
	const second = await startCrb(`${p.ownerRepo}#${other}`);
	await page.goto(second.url);
	await expect(menu).toHaveValue("MERGE");
	// One method only: no menu, its name instead.
	p.editScenario((sc) => {
		sc.mergeRepo = { mergeCommitAllowed: false, rebaseMergeAllowed: false };
	});
	await page.reload();
	await expect(vis(page, "merge-method-only")).toHaveText("Squash");
	await expect(menu).toHaveCount(0);
});

test("an edited commit title and message are sent, and the open box is remembered", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(
		ready({ scenario: { mergeRepo: { viewerDefaultMergeMethod: "SQUASH" } } }),
	);
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	await expect(vis(page, "merge-message")).toHaveCount(0);
	await Promise.all([
		page.waitForResponse((r) => r.url().includes("/merge/prefs")),
		vis(page, "merge-edit").click(),
	]);
	// GitHub's own prefill for a squash.
	await expect(vis(page, "merge-title")).toHaveValue(
		`Cache widgets (#${p.number})`,
	);
	await page.reload();
	await expect(vis(page, "merge-message")).toBeVisible();
	const title = 'Cache "widgets" <b>now</b> $(id)';
	await vis(page, "merge-title").fill(title);
	await vis(page, "merge-body").fill("Line one\n\nLine=two");
	await confirmMerge(page);
	await expect
		.poll(() => writes(p))
		.toEqual([
			{
				op: "merge",
				number: p.number,
				method: "SQUASH",
				head: p.head(),
				title,
				body: "Line one\n\nLine=two",
			},
		]);
});

test("a merge queue: Merge when ready enqueues, the queued state shows, Remove dequeues", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(
		ready({
			// Behind its base: the queue merges onto the latest base anyway.
			// approved, its checks passing (none reported).
			overview: {
				queuePosition: 2,
				mergeStateStatus: "BEHIND",
				reviewDecision: "APPROVED",
				statusCheckRollup: [],
			},
			scenario: { mergeRepo: { mergeQueue: true } },
		}),
	);
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	await expect(mergeButton(page)).toHaveAccessibleName("Merge when ready");
	// The queue picks the method: no menu.
	await expect(vis(page, "merge-method")).toHaveCount(0);
	await mergeButton(page).click();
	await expect(mergeButton(page)).toHaveAccessibleName("Confirm");
	expect(mutations(p)).toBe(0);
	await page.clock.fastForward(MERGE_CONFIRM_MIN_MS);
	await mergeButton(page).click();
	await expect(vis(page, "merge-queue-state")).toContainText("Queued #2");
	// Remove from queue takes its clicks only past the guard; held, its
	// spinner takes its icon's place.
	await page.clock.fastForward(MERGE_CLICK_GUARD_MS);
	p.editScenario((sc) => {
		sc.hold = ["merge"];
	});
	const dequeue = vis(page, "merge-dequeue");
	const before = await dequeue.boundingBox();
	await dequeue.click();
	await expect(
		dequeue.getByRole("status", { name: "Removing from the queue" }),
	).toBeVisible();
	expect(await dequeue.boundingBox()).toEqual(before);
	release(p.scenarioPath, "merge");
	await expect(mergeButton(page)).toHaveAccessibleName("Merge when ready");
	expect(writes(p).map((w) => w.op)).toEqual(["enqueue", "dequeue"]);
});

test("a read of GitHub that started before a write never lands over its answer", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(
		ready({
			overview: { isInMergeQueue: true, queuePosition: 1 },
			scenario: { mergeRepo: { mergeQueue: true } },
		}),
	);
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	await expect(vis(page, "merge-queue-state")).toBeVisible();
	await page.clock.fastForward(MERGE_CLICK_GUARD_MS);
	// A Refresh's re-read of the merge facts is out, held at GitHub: it
	// read the PR still queued.
	p.editScenario((sc) => {
		sc.hold = ["mergeFacts"];
	});
	const before = (p.ghLog().match(/query PrMergeFacts/g) ?? []).length;
	const staleRead = page.waitForRequest(
		(r) => r.method() === "GET" && new URL(r.url()).pathname.endsWith("/merge"),
	);
	await page.getByRole("button", { name: "Refresh" }).click();
	const stale = await staleRead;
	const settled = new Promise<void>((resolve) => {
		const done = (r: import("@playwright/test").Request) => {
			if (r === stale) resolve();
		};
		page.on("requestfinished", done);
		page.on("requestfailed", done);
	});
	await expect
		.poll(() => (p.ghLog().match(/query PrMergeFacts/g) ?? []).length)
		.toBe(before + 1);
	// The dequeue's own reads go at once; it lands.
	letThrough(p.scenarioPath, "mergeFacts");
	await vis(page, "merge-dequeue").click();
	await expect(mergeButton(page)).toHaveAccessibleName("Merge when ready");
	// The old read answers now (still queued): it changes nothing.
	release(p.scenarioPath, "mergeFacts");
	await settled;
	await page.clock.runFor(100);
	await expect(mergeButton(page)).toHaveAccessibleName("Merge when ready");
	await expect(vis(page, "merge-queue-state")).toHaveCount(0);
});

test("GitHub's refusal shows its message in red, and nothing is retried", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/400/);
	const p = await pr(
		ready({
			scenario: {
				failNext: {
					op: "merge",
					graphql: { message: "Repository rule violations found" },
				},
			},
		}),
	);
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	await confirmMerge(page);
	await expect(vis(page, "merge-error")).toHaveText(
		"Repository rule violations found",
	);
	await expect(mergeButton(page)).toHaveAccessibleName("Merge");
	expect(mutations(p)).toBe(1);
	expect(writes(p)).toEqual([]);
});

test("a held merge shows the spinner in place of the icon, the bar busy", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(ready({ scenario: { hold: ["merge"] } }));
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	const before = await mergeButton(page).boundingBox();
	await confirmMerge(page);
	const spinner = mergeButton(page).getByRole("status", { name: "Merging" });
	await expect(spinner).toBeVisible();
	await expect(bar(page)).toHaveAttribute("aria-busy", "true");
	await expect(mergeButton(page)).toBeDisabled();
	// In place: the button keeps its spot.
	const during = await mergeButton(page).boundingBox();
	expect(during?.x).toBeCloseTo(before?.x ?? 0, 0);
	expect(during?.y).toBeCloseTo(before?.y ?? 0, 0);
	expect(writes(p)).toEqual([]);
	release(p.scenarioPath, "merge");
	await expect(vis(page, "merge-delete-branch")).toBeVisible();
	await expect(spinner).toHaveCount(0);
});

test("after a merge, the Final Verdict says Merged at once, never GitHub's line from before it, while the PR's read catches up (CAR-572)", async ({
	page,
	pr,
	startCrb,
}) => {
	// The branch goes with the merge: nothing left to offer, GitHub's line shows.
	const p = await pr(
		ready({ scenario: { mergeRepo: { deleteBranchOnMerge: true } } }),
	);
	const s = await startCrb();
	await installClock(page);
	await page.goto(reviewPage(s.url, "verdict"));
	await expect(mergeButton(page)).toHaveText("Merge");
	// The PR's read after the merge (the page's Refresh) is held at GitHub:
	// its overview still says open.
	p.editScenario((sc) => {
		sc.hold = ["prView"];
	});
	await confirmMerge(page);
	await expect.poll(() => writes(p).map((w) => w.op)).toEqual(["merge"]);
	const status = vis(page, "github-status");
	await expect(status).toHaveAttribute("data-tone", "done");
	await expect(status).toHaveText("Merged");
	await expect(bar(page)).toHaveCount(0);
	release(p.scenarioPath, "prView");
	await expect(page.getByText("Merged", { exact: true }).first()).toBeVisible();
	await expect(status).toHaveText("Merged");
});

test("resolving the last open conversation shows the block without a reload; unresolving takes it away (CAR-526)", async ({
	page,
	pr,
	startCrb,
}) => {
	// GitHub would merge it but for one open thread: its base requires
	// conversations resolved.
	const p = await pr(
		ready({
			baseDate: "2026-01-01T00:00:00Z",
			files: [
				{
					message: "PR change",
					files: { "new.txt": "new\n" },
					date: "2026-01-02T00:00:00Z",
				},
			],
			scenario: { mergeRepo: { requiresConversationResolution: true } },
		}),
	);
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "new.txt", line: 1, subjectType: "LINE" }, [
				threadComment({
					login: "rev1",
					text: "Why new?",
					createdAt: "2026-01-02T09:00:00Z",
					commit: head,
					diffHunk: "@@ -0,0 +1 @@\n+new",
				}),
			]),
		];
	});
	const reads = () => (p.ghLog().match(/query PrMergeFacts/g) ?? []).length;
	const isResolved = () =>
		(
			stored(p).prs[p.number]?.graphql?.reviewThreads as
				| { isResolved: boolean }[]
				| undefined
		)?.[0]?.isResolved;
	const s = await startCrb();
	await openFiles(page, s.url);
	await expect.poll(reads).toBeGreaterThanOrEqual(1);
	await expect(bar(page)).toHaveCount(0);
	const section = fileSection(page, "new.txt");
	const thread = section.getByTestId("files-thread");
	await section.getByRole("button", { name: "Expand file" }).click();
	await section.getByRole("button", { name: /^1 comment on line 1/ }).click();
	// The merge read after the resolve is held at GitHub: no block yet, and
	// none flashes in empty while it's out.
	p.editScenario((sc) => {
		sc.hold = ["mergeFacts"];
	});
	const before = reads();
	await thread.getByRole("button", { name: "Resolve" }).click();
	await expect.poll(isResolved).toBe(true);
	await expect.poll(reads).toBeGreaterThan(before);
	await expect(bar(page)).toHaveCount(0);
	release(p.scenarioPath, "mergeFacts");
	await expect(bar(page)).toHaveAccessibleName("Ready to merge");
	await expect(mergeButton(page)).toHaveText("Merge");
	// And back: the block stays as it was while the re-read is out, then goes.
	p.editScenario((sc) => {
		sc.hold = ["mergeFacts"];
	});
	const again = reads();
	await section
		.getByRole("button", { name: /^1 comment on line 1, resolved/ })
		.click();
	await thread.getByRole("button", { name: "Unresolve" }).click();
	await expect.poll(isResolved).toBe(false);
	await expect.poll(reads).toBeGreaterThan(again);
	await expect(bar(page)).toHaveAccessibleName("Ready to merge");
	await expect(mergeButton(page)).toBeVisible();
	release(p.scenarioPath, "mergeFacts");
	await expect(bar(page)).toHaveCount(0);
});

test("a review reopening (closed as idle, or crb restarted): the block's next read answers while the open waits (CAR-546)", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
	expectConsoleError,
}) => {
	// The reopened review doesn't know the old session's overview read: the
	// page's next read of it is gone (410), as after any restart.
	expectConsoleError(/410/);
	const p = await pr(ready());
	const s = await startCrb();
	await installClock(page);
	// The page's requests out now: the reset below waits for none of them
	// (one the reset's close cut off would fail, as across a restart).
	let out = 0;
	page.on("request", () => {
		out++;
	});
	page.on("requestfinished", () => {
		out--;
	});
	page.on("requestfailed", () => {
		out--;
	});
	await page.goto(s.url);
	await expect(mergeButton(page)).toBeVisible();
	await expect.poll(() => out).toBe(0);
	// The server closes every session, as a restart would: the page's next
	// read reopens the review. Its PR read is held, so the open waits.
	await sharedCrb.reset();
	p.editScenario((sc) => {
		(sc.prs[p.number]?.view as Record<string, unknown>).mergeStateStatus =
			"BLOCKED";
		sc.hold = ["prView"];
	});
	// The review's own read of itself waits for the open.
	const opened = page.evaluate(() =>
		fetch(`${location.pathname.replace(/^\/r\//, "/api/r/")}/session`).then(
			(r) => r.status,
		),
	);
	let open = false;
	void opened.then(() => {
		open = true;
	});
	// The block's own pace (5 minutes): its read answers, the open still held.
	const read = page.waitForResponse(
		(r) =>
			r.request().method() === "GET" &&
			new URL(r.url()).pathname.endsWith("/merge"),
	);
	await page.clock.fastForward(300_000);
	// GitHub's new facts, read: nothing to merge, and no error in their place.
	const facts = (await (await read).json()) as {
		offer: unknown;
		error?: string;
	};
	expect(facts.error).toBeUndefined();
	expect(facts.offer).toBeNull();
	await expect(bar(page)).toHaveCount(0);
	expect(open).toBe(false);
	release(p.scenarioPath, "prView");
	expect(await opened).toBe(200);
	await expect(page.getByTestId("header-title-row")).toBeVisible();
});
