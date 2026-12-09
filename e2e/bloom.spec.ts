import type { Locator, Page } from "@playwright/test";
import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import {
	clicksReady,
	expectNoPageOverflow,
	fileAction,
	fileActionButton,
	fileSection,
	marksReady,
	marksStored,
	openFiles,
	pickInTree,
	progress,
	resetFile,
} from "./files-ui";
import { expect, installClock, type PrOptions, test } from "./fixtures";

/*
 * The marigold bloom (CAR-401): the reviewer's own mark finishing a file
 * opens a small one on its status icon; the mark that brings the review to
 * 100% opens a big one at the meter's end. Never on load or reload, never
 * with reduced motion. The page's clock is held over each mark (a bloom's
 * removal is a timer: nothing races it), then moved past the run (its CSS
 * animations run in real time).
 */

const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: Record<number, string>) =>
	text(ls.map((line, i) => at[i + 1] ?? line));

const a = lines(10, "a");
const b = lines(10, "b");
const fixture: PrOptions = {
	base: { "src/a.ts": text(a), "src/b.ts": text(b) },
	files: [
		{
			message: "change",
			files: {
				"src/a.ts": edit(a, { 3: "a 3 changed" }),
				"src/b.ts": edit(b, { 7: "b 7 changed" }),
			},
		},
	],
};

const fileBloom = (page: Page) => page.getByTestId("file-bloom");
const reviewBloom = (page: Page) => page.getByTestId("review-bloom");

/** Holds the page's clock (installClock) from now: only the test moves it. */
async function holdClock(page: Page) {
	// The page's time flows until then: on a loaded machine the moment read
	// can pass before the pause lands. Read it again then.
	for (let tries = 1; ; tries++) {
		const at = await page.evaluate(() => Date.now() + 50);
		const held = await page.clock.pauseAt(at).then(
			() => true,
			(error: unknown) => {
				if (tries >= 5 || !String(error).includes("to the past")) throw error;
				return false;
			},
		);
		if (held) return;
	}
}

/**
 * Lets the page finish what a click set off without moving its clock:
 * React's work is scheduled on a MessageChannel, which the clock doesn't
 * hold. Two round trips: the render, then the effects and what they set.
 */
async function settle(page: Page) {
	for (let i = 0; i < 2; i++) {
		await page.evaluate(
			() =>
				new Promise<void>((resolve) => {
					const channel = new MessageChannel();
					channel.port1.onmessage = () => resolve();
					channel.port2.postMessage(null);
				}),
		);
	}
}

test("a mark that finishes a file blooms on its status icon; the last one blooms the review; neither on reload", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await installClock(page);
	await openFiles(page, s.url);
	await expect(fileBloom(page)).toHaveCount(0);

	await holdClock(page);
	await fileAction(fileSection(page, "src/a.ts"), "Mark remaining reviewed");
	const bloom = fileBloom(page);
	await expect(bloom).toHaveCount(1);
	await expect(bloom).toHaveAttribute("data-path", "src/a.ts");
	await expect(bloom).toHaveAttribute("aria-hidden", "true");
	await expect(bloom).toHaveCSS("pointer-events", "none");
	// An overlay on the body, never in the header's layout.
	await expect(page.locator("body > [data-testid=file-bloom]")).toHaveCount(1);
	// Not the review's yet: b.ts is left.
	await expect(reviewBloom(page)).toHaveCount(0);
	await expectNoPageOverflow(page);
	await page.clock.fastForward(600);
	await expect(bloom).toHaveCount(0);

	// Finishing a.ts may have moved on to b.ts: its marks wait a moment.
	await page.clock.resume();
	const second = fileSection(page, "src/b.ts");
	await marksReady(page, second);
	await holdClock(page);
	await fileAction(second, "Mark remaining reviewed");
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(fileBloom(page)).toHaveAttribute("data-path", "src/b.ts");
	await expect(reviewBloom(page)).toHaveCount(1);
	await expect(reviewBloom(page)).toHaveAttribute("aria-hidden", "true");
	await expect(reviewBloom(page)).toHaveCSS("pointer-events", "none");
	await expectNoPageOverflow(page);
	await page.clock.fastForward(1_100);
	await expect(fileBloom(page)).toHaveCount(0);
	await expect(reviewBloom(page)).toHaveCount(0);

	// Loaded at done: nothing blooms.
	await page.clock.resume();
	await marksStored(page);
	await page.reload();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(fileSection(page, "src/a.ts")).toBeVisible();
	await expect(fileBloom(page)).toHaveCount(0);
	await expect(reviewBloom(page)).toHaveCount(0);
});

test("with reduced motion nothing blooms", async ({ page, pr, startCrb }) => {
	await pr(fixture);
	const s = await startCrb();
	await page.emulateMedia({ reducedMotion: "reduce" });
	await installClock(page);
	await openFiles(page, s.url);
	// The clock held over each mark: a bloom that mounted would stay.
	await holdClock(page);
	const first = fileSection(page, "src/a.ts");
	await fileAction(first, "Mark remaining reviewed");
	await expect(fileActionButton(first, "Unmark reviewed")).toBeVisible();
	await settle(page);
	await expect(fileBloom(page)).toHaveCount(0);
	// Finishing a.ts may have moved on to b.ts: its marks wait a moment.
	await page.clock.resume();
	const second = fileSection(page, "src/b.ts");
	await marksReady(page, second);
	await holdClock(page);
	await fileAction(second, "Mark remaining reviewed");
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await settle(page);
	await expect(fileBloom(page)).toHaveCount(0);
	await expect(reviewBloom(page)).toHaveCount(0);
});

/** Long files (three clusters far apart), so finishing the first moves the page on. */
const long = lines(90, "long");
const longB = lines(90, "b");
const movingFixture: PrOptions = {
	base: { "src/a.ts": text(long), "src/b.ts": text(longB) },
	files: [
		{
			message: "change",
			files: {
				"src/a.ts": edit(long, {
					3: "long 3 changed",
					45: "long 45 changed",
					85: "long 85 changed",
				}),
				// Long too: the page can scroll b.ts's header to the top.
				"src/b.ts": edit(longB, {
					7: "b 7 changed",
					50: "b 50 changed",
					88: "b 88 changed",
				}),
			},
		},
	],
};

/** Opens a.ts (if it isn't) and scrolls its lines into the page, as a reader would. */
async function readFirstFile(page: Page) {
	const first = fileSection(page, "src/a.ts");
	const expand = first.getByRole("button", { name: "Expand file" });
	if ((await expand.count()) > 0) await expand.click();
	await expect(first.getByTestId("diff-line").first()).toBeVisible();
	return first;
}

/**
 * How many points of the bars (`bars`: selectors) show the bloom
 * (`testId`) on top: `shown` with the bars as they are, and `hidden` with
 * them hidden, which proves the bloom is under those points at all. Hit
 * tests need the bloom to take them, so it does for this one look.
 */
function bloomOverBars(page: Page, testId: string, bars: string[]) {
	return page.evaluate(
		([id, selectors]) => {
			const bloom = document.querySelector<HTMLElement>(
				`[data-testid="${id}"]`,
			);
			if (!bloom) return null;
			const els = [
				bloom,
				...bloom.querySelectorAll<SVGElement | HTMLElement>("*"),
			];
			for (const el of els) el.style.pointerEvents = "auto";
			const barEls = selectors
				.map((sel) => document.querySelector<HTMLElement>(sel))
				.filter((el): el is HTMLElement => el !== null);
			const hits = () => {
				let n = 0;
				for (const bar of barEls) {
					const r = bar.getBoundingClientRect();
					for (
						let y = Math.max(r.top, 0) + 1;
						y < Math.min(r.bottom, innerHeight);
						y += 3
					) {
						for (
							let x = Math.max(r.left, 0) + 1;
							x < Math.min(r.right, innerWidth);
							x += 3
						) {
							if (bloom.contains(document.elementFromPoint(x, y))) n++;
						}
					}
				}
				return n;
			};
			const shown = hits();
			for (const bar of barEls) bar.style.visibility = "hidden";
			const hidden = hits();
			for (const bar of barEls) bar.style.visibility = "";
			for (const el of els) el.style.pointerEvents = "";
			return { shown, hidden, bars: barEls.length };
		},
		[testId, bars] as const,
	);
}

/**
 * Where a move on brings the next file's header (FilesPage `topOf`): under
 * the app header and the files bar, their heights as the page keeps them
 * (`--app-header`, `--files-bar`).
 */
const filesTop = (page: Page) =>
	page.evaluate(() => {
		const el = document.querySelector("section[data-path]");
		if (!el) return Number.NaN;
		const css = getComputedStyle(el);
		const px = (name: string) =>
			Number.parseFloat(css.getPropertyValue(name)) || 0;
		return px("--app-header") + px("--files-bar") - 1;
	});
const topOf = (page: Page, path: string) =>
	page.evaluate(
		(p) =>
			document
				.querySelector(`section[data-path="${p}"]`)
				?.getBoundingClientRect().top ?? Number.NaN,
		path,
	);

test("as the page moves on, the bloom goes under the top bars; the review's goes under the app header", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(movingFixture);
	const s = await startCrb();
	await installClock(page);
	await openFiles(page, s.url);
	const first = await readFirstFile(page);
	await holdClock(page);
	await fileAction(first, "Mark remaining reviewed");
	await expect(fileBloom(page)).toHaveCount(1);
	// The move on: the scroll done, the bloom still up (FILE_BLOOM_MS 450).
	await page.clock.runFor(400);
	await expect(fileBloom(page)).toHaveCount(1);
	const file = await bloomOverBars(page, "file-bloom", [
		"[data-app-header]",
		"[data-page-bar]",
	]);
	expect(file?.bars).toBe(2);
	// Under the bars' points, it would show there…
	expect(file?.hidden).toBeGreaterThan(0);
	// …but the bars are on top.
	expect(file?.shown).toBe(0);
	await page.clock.fastForward(600);

	// The last file: the review's bloom, over its own bar, under the app header.
	await page.clock.resume();
	const second = fileSection(page, "src/b.ts");
	await marksReady(page, second);
	await holdClock(page);
	await fileAction(second, "Mark remaining reviewed");
	await expect(reviewBloom(page)).toHaveCount(1);
	await page.clock.runFor(300);
	const review = await bloomOverBars(page, "review-bloom", [
		"[data-app-header]",
	]);
	expect(review?.bars).toBe(1);
	expect(review?.hidden).toBeGreaterThan(0);
	expect(review?.shown).toBe(0);
});

test("finishing a file scrolls smoothly on to the next, landing where the jump did; the reviewer's scroll wins", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(movingFixture);
	const s = await startCrb();
	await installClock(page);
	await openFiles(page, s.url);
	const first = await readFirstFile(page);
	const from = await page.evaluate(() => scrollY);
	await holdClock(page);
	await fileAction(first, "Mark remaining reviewed");
	// Under way: part of the way there (MOVE_SCROLL_MS 320, ease-out).
	await page.clock.runFor(80);
	const mid = await page.evaluate(() => scrollY);
	await page.clock.runFor(400);
	const end = await page.evaluate(() => scrollY);
	expect(end).toBeGreaterThan(from);
	expect(mid).toBeGreaterThan(from);
	expect(mid).toBeLessThan(end);
	// Where the jump landed: b's header right under the bars.
	expect(
		Math.abs((await topOf(page, "src/b.ts")) - (await filesTop(page))),
	).toBeLessThanOrEqual(1);
	// The keyboard goes on from the file it opened.
	await expect(
		fileSection(page, "src/b.ts").getByRole("button", {
			name: "Collapse file",
		}),
	).toBeFocused();

	// Back to a.ts, and once more: a wheel during the move stops it there.
	await page.clock.resume();
	await resetFile(page, fileSection(page, "src/a.ts"), "Unmark reviewed");
	const again = await readFirstFile(page);
	await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
	// The action swapped back in after the reset: it takes clicks a moment later.
	await clicksReady(page, fileActionButton(again, "Mark remaining reviewed"));
	await holdClock(page);
	await fileAction(again, "Mark remaining reviewed");
	await expect(again.getByTestId("diff-line")).toHaveCount(0);
	await page.clock.runFor(50);
	const beforeWheel = await page.evaluate(() => scrollY);
	expect(beforeWheel).toBeGreaterThan(0);
	await page.mouse.move(400, 400);
	await page.mouse.wheel(0, -40);
	await expect
		.poll(() => page.evaluate(() => scrollY))
		.toBeLessThan(beforeWheel);
	// The move doesn't take over again: b.ts's header is left short of the top.
	await page.clock.runFor(400);
	expect(
		(await topOf(page, "src/b.ts")) - (await filesTop(page)),
	).toBeGreaterThan(20);
});

test("opening a file during the move stops it: that file's header stays where it was opened (CAR-465)", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(movingFixture);
	const s = await startCrb();
	await installClock(page);
	await openFiles(page, s.url);
	const first = await readFirstFile(page);
	await holdClock(page);
	await fileAction(first, "Mark remaining reviewed");
	await expect(first.getByTestId("diff-line")).toHaveCount(0);
	// The move under way (MOVE_SCROLL_MS 320), then a.ts opened again.
	await page.clock.runFor(50);
	await first.getByRole("button", { name: "Expand file" }).click();
	await settle(page);
	await expect(first.getByTestId("diff-line").first()).toBeAttached();
	const opened = await topOf(page, "src/a.ts");
	// Past the move's end: it took a.ts's header nowhere.
	await page.clock.runFor(400);
	expect(Math.abs((await topOf(page, "src/a.ts")) - opened)).toBeLessThan(1);
	expect(opened).toBeGreaterThanOrEqual((await filesTop(page)) - 1);
	// Its first row takes a press: nothing sticky covers it (the symptom).
	expect(await uncovered(first.getByTestId("diff-line").first())).toBe(true);
});

/** A press at `el`'s center reaches it: in view and under nothing. */
const uncovered = (el: Locator) =>
	el.evaluate((node) => {
		const r = node.getBoundingClientRect();
		const x = r.left + Math.min(r.width / 2, 40);
		const y = r.top + r.height / 2;
		if (y < 0 || y > innerHeight) return false;
		const hit = document.elementFromPoint(x, y);
		return hit !== null && node.contains(hit);
	});

test("picking a file in the tree during the move stops it: the picked file's header lands at the top (CAR-465)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "the tree's column: desktop (a phone's sheet animates)");
	await pr(movingFixture);
	const s = await startCrb();
	await installClock(page);
	await openFiles(page, s.url);
	const first = await readFirstFile(page);
	await holdClock(page);
	await fileAction(first, "Mark remaining reviewed");
	await expect(first.getByTestId("diff-line")).toHaveCount(0);
	// The move under way, then a.ts picked in the tree.
	await page.clock.runFor(50);
	await pickInTree(page, /a\.ts/);
	await settle(page);
	await expect(first.getByTestId("diff-line").first()).toBeAttached();
	// Past the move's end: a.ts's header is where the pick put it.
	await page.clock.runFor(400);
	expect(
		Math.abs((await topOf(page, "src/a.ts")) - (await filesTop(page))),
	).toBeLessThanOrEqual(1);
	expect(await uncovered(first.getByTestId("diff-line").first())).toBe(true);
});

test("a jump to a thread (j) during the move stops it: the card stays in view, under the pointer (CAR-465)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "keyboard shortcuts: desktop");
	const p = await pr(movingFixture);
	const on = { commit: p.head(), diffHunk: "" };
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "src/a.ts", line: 45, subjectType: "LINE" }, [
				threadComment({ login: "rev1", text: "Why 45?", ...on }),
			]),
		];
	});
	const s = await startCrb();
	await installClock(page);
	await openFiles(page, s.url);
	const threadsTab = page
		.getByRole("tablist", { name: "Sidebar" })
		.getByRole("tab", { name: /^Threads/ });
	await threadsTab.click();
	await expect(page.getByTestId("threads-row")).toHaveCount(1);
	const first = await readFirstFile(page);
	await holdClock(page);
	await fileAction(first, "Mark remaining reviewed");
	await expect(first.getByTestId("diff-line")).toHaveCount(0);
	// The move under way, then j: the thread on a.ts, its card opened.
	await page.clock.runFor(50);
	await page.keyboard.press("j");
	await settle(page);
	const card = page.getByTestId("files-thread").filter({ hasText: "Why 45?" });
	await expect(card).toBeAttached();
	// Past the move's end (and the card's own scroll in): the card is in
	// view and takes a press; the move on took the page nowhere else.
	await page.clock.runFor(400);
	await settle(page);
	expect(await uncovered(card)).toBe(true);
	const at = await card.evaluate((el) => el.getBoundingClientRect().top);
	await page.clock.runFor(400);
	expect(
		Math.abs(
			(await card.evaluate((el) => el.getBoundingClientRect().top)) - at,
		),
	).toBeLessThan(1);
});

test("leaving the Files page during the move stops it: the Overview keeps its place (CAR-465)", async ({
	page,
	pr,
	startCrb,
}) => {
	// A description long enough to scroll: the Overview left part way down.
	await pr({
		...movingFixture,
		bodyHTML: Array.from(
			{ length: 80 },
			(_, i) => `<p dir="auto">Paragraph ${i + 1} of the description.</p>`,
		).join("\n"),
	});
	const s = await startCrb();
	await installClock(page);
	await openFiles(page, s.url);
	const overview = page.getByRole("link", { name: "Overview" }).first();
	await overview.click();
	await expect(
		page.getByText("Paragraph 80 of the description."),
	).toBeVisible();
	await page.evaluate(() => scrollTo({ top: 600, behavior: "instant" }));
	await page.getByRole("link", { name: "Files changed" }).first().click();
	const first = await readFirstFile(page);
	await holdClock(page);
	await fileAction(first, "Mark remaining reviewed");
	await expect(first.getByTestId("diff-line")).toHaveCount(0);
	// The move under way, then the Overview, back where it was left.
	await page.clock.runFor(50);
	await overview.click();
	await settle(page);
	await expect(page.locator("section[data-path]").first()).toBeHidden();
	// Where the Overview keeps it (part way down, as left).
	const left = await page.evaluate(() => scrollY);
	expect(left).toBeGreaterThan(300);
	await page.clock.runFor(400);
	expect(await page.evaluate(() => scrollY)).toBe(left);
});

test("with reduced motion the move on is at once", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(movingFixture);
	const s = await startCrb();
	await page.emulateMedia({ reducedMotion: "reduce" });
	await installClock(page);
	await openFiles(page, s.url);
	const first = await readFirstFile(page);
	await holdClock(page);
	await fileAction(first, "Mark remaining reviewed");
	// One frame (the files close first), and it is there.
	await page.clock.runFor(20);
	expect(
		Math.abs((await topOf(page, "src/b.ts")) - (await filesTop(page))),
	).toBeLessThanOrEqual(1);
});

/** For steps that wait on git in crb's child processes (a head check, the engine). */
const GIT_WAIT = { timeout: 30_000 };

test("in the since view, the mark that finishes the file blooms too", async ({
	page,
	pr,
	startCrb,
}) => {
	const core = lines(40, "core");
	const p = await pr({
		base: { "src/core.ts": text(core) },
		files: [
			{
				message: "PS1",
				files: { "src/core.ts": edit(core, { 5: "core 5 v1" }) },
			},
		],
	});
	const s = await startCrb();
	await installClock(page);
	await openFiles(page, s.url);
	const section = fileSection(page, "src/core.ts");
	await fileAction(section, "Mark remaining reviewed");
	await marksStored(page);
	p.moveHead({
		message: "PS2",
		files: { "src/core.ts": edit(core, { 5: "core 5 v2", 20: "core 20 new" }) },
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		GIT_WAIT,
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(
		section
			.locator('[data-testid="since-chips"] [data-testid="kind-chip"]')
			.first(),
	).toBeVisible(GIT_WAIT);
	// Viewing the new patch set (a load) blooms nothing.
	await expect(fileBloom(page)).toHaveCount(0);
	await holdClock(page);
	await fileAction(section, "Mark remaining reviewed");
	await expect(fileBloom(page)).toHaveAttribute("data-path", "src/core.ts");
	await page.clock.fastForward(600);
	await expect(fileBloom(page)).toHaveCount(0);
});
