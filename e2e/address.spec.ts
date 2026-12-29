import type { Locator, Page } from "@playwright/test";
import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import {
	expectNoPageOverflow,
	fileAction,
	fileSection,
	marksStored,
	passLanding,
	pickInTree,
	withTree,
} from "./files-ui";
import { expect, installClock, reviewPage, test } from "./fixtures";

/**
 * CAR-449: the address follows the file being read and the picked lines,
 * by replacing its history entry, and a copied address opens the same
 * file with the same lines picked (no selection bar until a click).
 */

/** For steps that wait on git in crb's child processes (a head check, the engine). */
const GIT_WAIT = { timeout: 30_000 };

const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (l: string[]) => `${l.join("\n")}\n`;
/** `base` with the 1-based lines in `at` replaced. */
const edit = (base: string[], at: Record<number, string>) =>
	text(base.map((l, i) => at[i + 1] ?? l));

const A = "src/a.ts";
const B = "src/b.ts";
const a = lines(40, "a");
const b = lines(40, "b");

const fixture = {
	base: { [A]: text(a), [B]: text(b) },
	files: [
		{
			message: "PR change",
			files: {
				[A]: edit(a, { 5: "a 5 changed" }),
				[B]: edit(b, {
					20: "b 20 changed",
					21: "b 21 changed",
					22: "b 22 changed",
				}),
			},
		},
	],
};

/** The address's search params. */
const params = (page: Page) =>
	Object.fromEntries(new URL(page.url()).searchParams);

/** A line's number button (its pick), by side and number. */
const number = (section: Locator, side: "LEFT" | "RIGHT", n: number) =>
	section.locator(`button[data-pick="${side}:${n}"]`);

/** Picks the line: a click, or a tap on a phone. */
async function pick(target: Locator, isMobile: boolean) {
	if (isMobile) await target.tap();
	else await target.click();
}

/** Extends the pick to the line: shift-click, or a second tap on a phone. */
async function extend(target: Locator, isMobile: boolean) {
	if (isMobile) await target.tap();
	else await target.click({ modifiers: ["Shift"] });
}

const bar = (page: Page) => page.getByTestId("selection-bar");

test("the address follows the file and the picked lines without history entries; a reload lands there, picked, the bar closed", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr(fixture);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	await page.getByRole("link", { name: "Files changed" }).click();
	await expect(page).toHaveURL(/\/files(\?|$)/);
	// The file opened is in the address (the owner: "it should point at
	// the currently open file").
	await pickInTree(page, /a\.ts/);
	await expect.poll(() => params(page).path).toBe(A);
	await pickInTree(page, /b\.ts/);
	await expect.poll(() => params(page).path).toBe(B);
	// Scrolling to another file leaves it on the file opened: a.ts is the
	// file in view (the tree marks it), the address still says b.ts.
	await page.evaluate(() => window.scrollTo(0, 0));
	await withTree(page, async (tree) => {
		await expect(tree.getByRole("button", { name: /a\.ts/ })).toHaveAttribute(
			"aria-current",
			"true",
		);
	});
	expect(params(page).path).toBe(B);
	const section = fileSection(page, B);
	await pick(number(section, "RIGHT", 20), isMobile);
	await expect(number(section, "RIGHT", 20)).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect
		.poll(() => params(page))
		.toMatchObject({ path: B, line: "20", side: "RIGHT" });
	// A range: its first and last line.
	await extend(number(section, "RIGHT", 22), isMobile);
	await expect
		.poll(() => params(page))
		.toMatchObject({ path: B, line: "20", side: "RIGHT", end: "22" });

	// A reload (the link sent) lands on the range, picked, in view; the
	// bar waits for a click.
	await page.reload();
	const landed = fileSection(page, B);
	for (const n of [20, 21, 22]) {
		await expect(number(landed, "RIGHT", n)).toHaveAttribute(
			"aria-pressed",
			"true",
		);
	}
	await expect(landed.locator('tr[data-new-no="20"]')).toBeInViewport();
	await expect(bar(page)).toHaveCount(0);
	await expect
		.poll(() => params(page))
		.toMatchObject({ path: B, line: "20", side: "RIGHT", end: "22" });
	await expectNoPageOverflow(page);
	// A click on a picked number brings the bar, the pick kept.
	await pick(number(landed, "RIGHT", 21), isMobile);
	await expect(bar(page)).toBeVisible();
	await expect(number(landed, "RIGHT", 20)).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	// Escape clears the pick, and the line leaves the address.
	await page.keyboard.press("Escape");
	await expect(number(landed, "RIGHT", 20)).toHaveAttribute(
		"aria-pressed",
		"false",
	);
	await expect.poll(() => params(page).line).toBeUndefined();
	expect(params(page)).toMatchObject({ path: B });

	// Files read one after another add no history: Back leaves Files changed.
	for (const name of [/a\.ts/, /b\.ts/, /a\.ts/, /b\.ts/]) {
		await pickInTree(page, name);
	}
	await expect.poll(() => params(page).path).toBe(B);
	await page.goBack();
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}\/details$/);
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toBeVisible();
});

test("a link's pick stays quiet; Escape alone clears it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files", `path=${B}&line=21&side=RIGHT`));
	const section = fileSection(page, B);
	await expect(number(section, "RIGHT", 21)).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(section.locator('tr[data-new-no="21"]')).toBeInViewport();
	await expect(bar(page)).toHaveCount(0);
	// An Escape the find bar takes leaves the pick alone.
	if (isMobile) {
		await page.getByRole("button", { name: "Find in PR", exact: true }).click();
	} else await page.keyboard.press("ControlOrMeta+f");
	const box = page.getByTestId("find-box");
	await expect(box).toBeFocused();
	await box.press("Escape");
	await expect(page.getByTestId("find-bar")).toHaveCount(0);
	await expect(number(section, "RIGHT", 21)).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	expect(params(page).line).toBe("21");
	// Escape on the page clears it.
	await page.keyboard.press("Escape");
	await expect(number(section, "RIGHT", 21)).toHaveAttribute(
		"aria-pressed",
		"false",
	);
	await expect.poll(() => params(page).line).toBeUndefined();
	// A pick of the reader's own opens the bar, as ever.
	await pick(number(section, "RIGHT", 20), isMobile);
	await expect(bar(page)).toBeVisible();
});

test("a path not in the review leaves the address, nothing opened", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await page.goto(
		reviewPage(s.url, "files", "path=nope%2Fx.ts&line=3&side=RIGHT"),
	);
	await expect(page.getByTestId("landing-hint")).toBeVisible();
	await expect.poll(() => params(page).path).toBeUndefined();
	expect(params(page).line).toBeUndefined();
	await expect(fileSection(page, A)).toBeVisible();
});

test("a thread's link to the line already in the address lands again; Back to an earlier entry names what the page shows", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: B, line: 21 }, [
				threadComment({
					login: "rev1",
					text: "Here",
					diffHunk: "",
					commit: head,
				}),
			]),
		];
	});
	const s = await startCrb();
	await installClock(page);
	// Files changed first, a.ts opened: its entry names a.ts.
	await page.goto(reviewPage(s.url, "files"));
	await pickInTree(page, /a\.ts/);
	await expect.poll(() => params(page).path).toBe(A);
	await page.getByRole("link", { name: "Details" }).click();
	const link = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread")
		.first()
		.getByRole("link", { name: `${B}:21` });
	await link.click();
	const section = fileSection(page, B);
	const row = section.locator('tr[data-new-no="21"]');
	await expect(row).toHaveAttribute("data-landed");
	await expect(number(section, "RIGHT", 21)).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(bar(page)).toHaveCount(0);
	await expect
		.poll(() => params(page))
		.toMatchObject({ path: B, line: "21", side: "RIGHT" });
	await passLanding(page);
	await expect(row).not.toHaveAttribute("data-landed");
	// Away and the same link again: it lands again.
	await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
	await page.getByRole("link", { name: "Details" }).click();
	await link.click();
	await expect(row).toHaveAttribute("data-landed");
	await expect(row).toBeInViewport();
	// Back to the first entry (it said a.ts): it doesn't land, and names
	// what the page shows, b.ts's line.
	for (let i = 0; i < 4; i++) await page.goBack();
	await expect(row).toBeVisible();
	await expect
		.poll(() => params(page))
		.toMatchObject({ path: B, line: "21", side: "RIGHT" });
});

test("in the since view too: the address names the view, the file and old lines by their base numbers; a reload picks the same rows", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	// Past the 30 s default: a push, then GIT_WAIT (30 s) waits on crb's
	// git (the new head, the engine's since view) on a loaded machine.
	test.setTimeout(120_000);
	const core = lines(40, "core");
	const C = "src/core.ts";
	// PS1 adds two lines on top: its line 22 is the base's line 20.
	const ps1 = ["top 1", "top 2", ...core];
	const p = await pr({
		base: { [C]: text(core) },
		files: [{ message: "PS1", files: { [C]: text(ps1) } }],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	await fileAction(fileSection(page, C), "Mark remaining reviewed");
	await marksStored(page);
	// PS2 changes base lines 20 and 21 (PS1's 22 and 23).
	p.moveHead({
		message: "PS2",
		files: { [C]: edit(ps1, { 22: "core 20 new", 23: "core 21 new" }) },
	});
	await page.reload();
	const toast = page.getByTestId("head-toast");
	await toast.getByRole("button", { name: "View" }).click(GIT_WAIT);
	const section = fileSection(page, C);
	await expect(
		section
			.locator('[data-testid="since-chips"] [data-testid="kind-chip"]')
			.first(),
	).toBeVisible(GIT_WAIT);
	// Another comparison's snapshot: every file starts closed.
	await section.getByRole("button", { name: "Expand file" }).click();
	// The since view numbers its old side in PS1: rows 22 and 23.
	await expect(number(section, "LEFT", 22)).toBeVisible(GIT_WAIT);
	// The since view as the address names it (a head or a patch set).
	const { ps, head, from } = params(page);
	const view = Object.fromEntries(
		Object.entries({ ps, head, from }).filter(([, v]) => v !== undefined),
	);
	expect(Object.keys(view).length).toBeGreaterThan(0);
	// The removed rows: old lines, named by their base numbers.
	await pick(number(section, "LEFT", 22), isMobile);
	await expect
		.poll(() => params(page))
		.toMatchObject({ ...view, path: C, line: "20", side: "LEFT" });
	await extend(number(section, "LEFT", 23), isMobile);
	await expect
		.poll(() => params(page))
		.toMatchObject({ ...view, path: C, line: "20", side: "LEFT", end: "21" });
	await page.reload();
	const landed = fileSection(page, C);
	for (const n of [22, 23]) {
		await expect(number(landed, "LEFT", n)).toHaveAttribute(
			"aria-pressed",
			"true",
			GIT_WAIT,
		);
	}
	await expect(landed.locator('tr[data-old-no="22"]')).toBeInViewport();
	await expect(bar(page)).toHaveCount(0);
	await expect
		.poll(() => params(page))
		.toMatchObject({ ...view, path: C, line: "20", side: "LEFT", end: "21" });
	// Another comparison (the base on the branch): its numbering differs,
	// so the pick goes, and the line with it; the file stays.
	await page.keyboard.press("Control+Shift+[");
	await expect(
		page
			.getByTestId("ps-node-branch")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible(GIT_WAIT);
	await expect.poll(() => params(page).line).toBeUndefined();
	expect(params(page)).toMatchObject({ path: C });
	expect(params(page).end).toBeUndefined();
});

/** Long files: their pages scroll well past the landing. */
const long = lines(60, "b");
const longFixture = {
	base: { [B]: text(long) },
	files: [
		{
			message: "PR change",
			files: {
				[B]: text(long.map((l, i) => (i % 2 ? `${l} changed` : l))),
			},
		},
	],
};

const scrollY = (page: Page) => page.evaluate(() => Math.round(window.scrollY));
/** Two frames: a scroll that didn't wait has run by then. */
const twoFrames = (page: Page) =>
	page.evaluate(
		() =>
			new Promise((done) =>
				requestAnimationFrame(() => requestAnimationFrame(done)),
			),
	);

/** Opens b.ts by its link, its lines held: `arrive` lets them in and waits for them. */
async function heldLanding(page: Page, url: string, search: string) {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(/\/files\/\d+\/hunks/, async (route) => {
		await held;
		await route.continue();
	});
	await page.goto(reviewPage(url, "files", search));
	const section = fileSection(page, B);
	await expect(section).toBeVisible();
	return {
		section,
		arrive: async () => {
			release();
			await expect(section.getByTestId("diff-line").first()).toBeAttached();
			await twoFrames(page);
		},
	};
}

test("a press under way as a reload lands isn't lost: the page moves to the file only after it (CAR-628)", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const { arrive } = await heldLanding(page, s.url, `path=${B}`);
	const gear = page.getByRole("button", { name: "Settings", exact: true });
	await gear.hover();
	expect(await scrollY(page)).toBe(0);
	await page.mouse.down();
	await arrive();
	await page.mouse.up();
	await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
	// Then it lands.
	await expect.poll(() => scrollY(page)).toBeGreaterThan(0);
});

test("a press begun before the Files page's own code has loaded counts too (CAR-628)", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(longFixture);
	const s = await startCrb();
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/assets/FilesPage-*.js", async (route) => {
		await held;
		await route.continue();
	});
	// Asked for by the app itself: it is up.
	const asked = page.waitForRequest("**/assets/FilesPage-*.js");
	await page.goto(reviewPage(s.url, "files", `path=${B}&line=40&side=RIGHT`));
	await asked;
	await page.mouse.move(200, 300);
	await page.mouse.down();
	release();
	const section = fileSection(page, B);
	await expect(section.getByTestId("diff-line").first()).toBeAttached();
	await twoFrames(page);
	expect(await scrollY(page)).toBe(0);
	await page.mouse.up();
	await expect(section.locator('tr[data-new-no="40"]')).toBeInViewport();
});

test("the reviewer's own wheel during a press stands: the landing never pulls the page back (CAR-628)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "a wheel");
	await installClock(page);
	await pr(longFixture);
	const s = await startCrb();
	const { section, arrive } = await heldLanding(
		page,
		s.url,
		`path=${B}&line=10&side=RIGHT`,
	);
	await page.mouse.move(700, 300);
	await page.mouse.down();
	await arrive();
	expect(await scrollY(page)).toBe(0);
	await page.mouse.wheel(0, 900);
	await expect.poll(() => scrollY(page)).toBe(900);
	await page.mouse.up();
	// Past the wait for the click, when the landing would have run.
	await page.clock.runFor(500);
	await twoFrames(page);
	expect(await scrollY(page)).toBe(900);
	// The line was landed on all the same: picked, though not scrolled to.
	await expect(number(section, "RIGHT", 10)).toHaveAttribute(
		"aria-pressed",
		"true",
	);
});

test("a wheel that moves nothing (at the page's top, sideways) during a press doesn't lose the landing (CAR-628)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "a wheel");
	await pr(longFixture);
	const s = await startCrb();
	const { section, arrive } = await heldLanding(
		page,
		s.url,
		`path=${B}&line=40&side=RIGHT`,
	);
	await page.evaluate(() => {
		window.addEventListener("wheel", () => {
			const { dataset } = document.documentElement;
			dataset.wheels = `${Number(dataset.wheels ?? 0) + 1}`;
		});
	});
	await page.mouse.move(700, 300);
	await page.mouse.down();
	await arrive();
	await page.mouse.wheel(0, -30);
	await expect(page.locator("html")).toHaveAttribute("data-wheels", "1");
	await page.mouse.wheel(4, 0);
	await expect(page.locator("html")).toHaveAttribute("data-wheels", "2");
	await twoFrames(page);
	expect(await scrollY(page)).toBe(0);
	await page.mouse.up();
	await expect(section.locator('tr[data-new-no="40"]')).toBeInViewport();
	expect(await scrollY(page)).toBeGreaterThan(500);
});

test("a pan begun before the lines are in stands: the page doesn't jump under the finger (CAR-628)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(!isMobile, "a finger");
	await installClock(page);
	await pr(longFixture);
	const s = await startCrb();
	const { arrive } = await heldLanding(
		page,
		s.url,
		`path=${B}&line=40&side=RIGHT`,
	);
	const cdp = await page.context().newCDPSession(page);
	const touch = (
		type: "touchStart" | "touchMove" | "touchEnd",
		...points: { x: number; y: number }[]
	) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
	await touch("touchStart", { x: 200, y: 600 });
	await arrive();
	expect(await scrollY(page)).toBe(0);
	for (let i = 1; i <= 20; i++) {
		await touch("touchMove", { x: 200, y: 600 - i * 10 });
	}
	await expect.poll(() => scrollY(page)).toBeGreaterThan(50);
	// Past the wait for a click, when the landing (over 1000 px down) would
	// have run, the finger still down; then lifted.
	await page.clock.runFor(500);
	await twoFrames(page);
	expect(await scrollY(page)).toBeLessThanOrEqual(200);
	await touch("touchEnd");
	await page.clock.runFor(500);
	await twoFrames(page);
	expect(await scrollY(page)).toBeLessThan(600);
});
