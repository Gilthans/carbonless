import { readFileSync } from "node:fs";
import type { Locator, Page, Route } from "@playwright/test";
import {
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import {
	expectNoPageOverflow,
	fileActionButton,
	fileProgress,
	fileSection,
	openFiles,
	progress,
	sideBySide,
	tapHeight,
} from "./files-ui";
import {
	expect,
	installClock,
	type Pr,
	reloadClosed,
	reviewPage,
	test,
} from "./fixtures";
import { BLUE, GREEN, png, RED } from "./images";

/*
 * Comments on an image (CAR-165, spec "Region comments"; owner QA
 * 2026-12-30): Comment opens the composer at once and waits for a box or
 * for its text (then it is on the whole file). A comment on a box posts as
 * a GitHub file comment whose hidden marker carries the box, and lies over
 * the image as a bubble that closes to its numbered badge. Every other
 * comment is in the file's list: a thread is in exactly one of the two.
 */

const PNG = "img/logo.png";
const NOTICE = "Select region to comment on, or comment on whole file";
/** Before 200×100 red, after 200×100 green. */
const changed = {
	baseBinary: { [PNG]: png(200, 100, RED) },
	files: [
		{ message: "recolor", files: {}, binary: { [PNG]: png(200, 100, GREEN) } },
	],
};
/** Waits on git in crb's children (a new head's fetch): see markable.spec. */
const GIT_WAIT = { timeout: 30_000 };

const stageOf = (section: Locator) => section.getByTestId("image-stage");
const commentButton = (section: Locator) =>
	section.getByTestId("image-comment");
const composerOf = (section: Locator) => section.getByTestId("new-thread");
const textOf = (section: Locator) =>
	composerOf(section).getByRole("textbox", { name: "Comment" });
const noticeOf = (section: Locator) =>
	section.getByRole("status").filter({ hasText: NOTICE });
const layerOf = (section: Locator) => section.getByTestId("image-draw-layer");
const hideButton = (section: Locator) =>
	section.getByTestId("image-hide-comments");
/** The bubbles over the image, or the one holding `text`. */
const bubbles = (section: Locator, text?: string) =>
	section
		.getByTestId("image-bubble")
		.filter(text === undefined ? {} : { hasText: text });
const badge = (section: Locator, n: number) =>
	section.getByRole("button", { name: new RegExp(`^Region comment ${n}\\b`) });
/** The file's own list under the image, or its thread holding `text`. */
const inList = (section: Locator, text: string) =>
	section
		.getByTestId("file-threads")
		.getByTestId("files-thread")
		.filter({ hasText: text });
/** Boxes drawn on a side's image. */
const boxesOn = (section: Locator, side: "old" | "new") =>
	section.locator(
		`[data-testid="image-regions"][data-side="${side}"] [data-testid="image-region"]`,
	);
/** Where `el` is on the page, whatever the scroll. */
const pageTop = (el: Locator) =>
	el.evaluate((n) => Math.round(n.getBoundingClientRect().top + scrollY));

/** Seeds the PR's threads. */
function seed(p: Pr, threads: ReturnType<typeof reviewThread>[]) {
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = threads;
	});
}

async function openImage(page: Page, path = PNG) {
	const section = fileSection(page, path);
	await section.getByRole("button", { name: "Expand file" }).click();
	await expect(stageOf(section).first()).toBeVisible();
	await expect(section.locator('[aria-busy="true"]')).toHaveCount(0);
	return section;
}

/** Drags on `stage` from one fraction of it to another (0..1 each way). */
async function drag(
	page: Page,
	stage: Locator,
	from: [number, number],
	to: [number, number],
) {
	// Never scrolled to: starting a comment leaves the image in sight.
	const box = await stage.boundingBox();
	if (!box) throw new Error("no stage");
	const at = ([x, y]: [number, number]) =>
		[box.x + x * box.width, box.y + y * box.height] as const;
	await page.mouse.move(...at(from));
	await page.mouse.down();
	await page.mouse.move(...at([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]));
	await page.mouse.move(...at(to));
	await page.mouse.up();
}

/** The opener bodies the fake gh stores for the PR's threads. */
function stored(p: Pr) {
	const s = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	return (
		(s.prs[p.number]?.graphql?.reviewThreads ?? []) as {
			path: string;
			subjectType: string;
			comments: { nodes: { body: string }[] };
		}[]
	).map((t) => ({ ...t, body: t.comments.nodes[0]?.body ?? "" }));
}

/** A file thread whose opener carries crb's marker with `region`. */
function regionThread(
	text: string,
	region: string,
	commit: string,
	more: { isResolved?: boolean } = {},
) {
	return reviewThread({ path: PNG, line: null, subjectType: "FILE", ...more }, [
		threadComment({
			login: "rev1",
			text,
			body: `${text}\n\n<!-- crb:v1 id=${text.replace(/\W/g, "")} region=${region} -->`,
			commit,
		}),
	]);
}

/** A box's place in percent of its stage, as drawn. */
const placeOf = (box: Locator) =>
	box.evaluate((el) => {
		const s = (el as HTMLElement).style;
		return [s.left, s.top, s.width, s.height].map((v) =>
			Math.round(Number.parseFloat(v)),
		);
	});

test("one click on Comment: the composer is open with the notice and a box can be drawn; its text box makes it a comment on the whole file", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(changed);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	const button = commentButton(section);
	// The app's comment icon, named as its other buttons are.
	await expect(button).toHaveAccessibleName("Comment");
	await expect(button.locator("svg.octicon-comment")).toBeVisible();
	if (isMobile) expect(await tapHeight(button)).toBeGreaterThanOrEqual(40);
	await expect(button).toHaveAttribute("aria-pressed", "false");
	await button.click();
	await expect(button).toHaveAttribute("aria-pressed", "true");
	await expect(noticeOf(section)).toBeVisible();
	await expect(layerOf(section)).toHaveCSS("cursor", "crosshair");
	// Its text box is a choice (the whole file): it doesn't take the focus.
	await expect(textOf(section)).toBeVisible();
	await expect(textOf(section)).not.toBeFocused();
	await expect(button).toBeFocused();
	// In sight together with the image.
	await expect(composerOf(section)).toBeInViewport({ ratio: 0.9 });
	await expect(stageOf(section)).toBeInViewport({ ratio: 0.5 });
	await expectNoPageOverflow(page);

	await textOf(section).click();
	await expect(noticeOf(section)).toHaveCount(0);
	await expect(layerOf(section)).toHaveCount(0);
	await expect(button).toHaveAttribute("aria-pressed", "false");
	await textOf(section).fill("All of it");
	// Pressed again: back to picking a box, the same comment, its text kept.
	await button.click();
	await expect(noticeOf(section)).toBeVisible();
	await expect(composerOf(section)).toHaveCount(1);
	await expect(textOf(section)).toHaveValue("All of it");
	// Escape with text typed ends the picking only.
	await page.keyboard.press("Escape");
	await expect(noticeOf(section)).toHaveCount(0);
	await expect(textOf(section)).toHaveValue("All of it");
	await composerOf(section).getByTestId("new-thread-post").click();
	await expect(composerOf(section)).toHaveCount(0);
	expect(stored(p)).toMatchObject([{ path: PNG, subjectType: "FILE" }]);
	expect(stored(p)[0]?.body).toMatch(/^All of it\n\n<!-- crb:v1 id=\S+ -->$/);
	// On the whole file: in the file's list, with no bubble.
	await expect(inList(section, "All of it")).toBeVisible();
	await expect(bubbles(section)).toHaveCount(0);

	// Escape with nothing typed takes the composer away too.
	await button.click();
	await expect(composerOf(section)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(composerOf(section)).toHaveCount(0);
	await expect(button).toHaveAttribute("aria-pressed", "false");
});

test("the file's own Comment on file starts the same comment on an image, and a plain one where no image is drawn", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(changed);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	const bubble = section.getByRole("button", { name: "Comment on file" });
	await bubble.click();
	await expect(noticeOf(section)).toBeVisible();
	await expect(layerOf(section)).toBeVisible();
	await expect(composerOf(section)).toHaveCount(1);
	await expect(stageOf(section)).toBeInViewport({ ratio: 0.5 });
	await page.keyboard.press("Escape");
	await expect(composerOf(section)).toHaveCount(0);
	await section.getByRole("button", { name: "Binary", exact: true }).click();
	await bubble.click();
	await expect(composerOf(section)).toHaveCount(1);
	await expect(noticeOf(section)).toHaveCount(0);
	await expect(textOf(section)).toBeFocused();
});

test("a drawn box turns the comment into a bubble at it, posted with the box in its marker; the bubble closes to its badge and opens again, moving nothing", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	const s = await startCrb();
	await openFiles(page, s.url);
	let section = await openImage(page);
	const under = section.getByText("Binary file changed");
	const before = [await pageTop(stageOf(section)), await pageTop(under)];
	await commentButton(section).click();
	// The slider's handle sits at 50%: the right half is the after image.
	await drag(page, stageOf(section), [0.6, 0.2], [0.8, 0.6]);
	await expect(noticeOf(section)).toHaveCount(0);
	const draft = bubbles(section);
	await expect(draft).toHaveCount(1);
	await expect(draft).toContainText("region 40×40, after");
	await expect(textOf(section)).toBeFocused();
	await expect(draft).toBeInViewport({ ratio: 1 });
	// Over the page: the image and the rows are where they were.
	expect([await pageTop(stageOf(section)), await pageTop(under)]).toEqual(
		before,
	);
	await textOf(section).fill("Too bright");
	await expectNoPageOverflow(page);
	await composerOf(section).getByTestId("new-thread-post").click();
	await expect(composerOf(section)).toHaveCount(0);
	await expect(bubbles(section, "Too bright")).toBeVisible();
	expect(stored(p)).toMatchObject([{ path: PNG, subjectType: "FILE" }]);
	expect(stored(p)[0]?.body).toMatch(
		new RegExp(
			`^Too bright\\n\\n<!-- crb:v1 id=\\S+ region=new@${head}:120,20,40,40 -->$`,
		),
	);
	await expect(fileProgress(section)).toHaveText(/^not done/);
	await expect(
		fileActionButton(section, "Mark remaining reviewed"),
	).toBeVisible();

	await reloadClosed(page);
	section = await openImage(page);
	const box = boxesOn(section, "new");
	await expect(box).toHaveCount(1);
	expect(await placeOf(box)).toEqual([60, 20, 20, 40]);
	// Unresolved: open from the start, once (not in the list too).
	const thread = bubbles(section, "Too bright");
	await expect(thread).toBeVisible();
	await expect(thread.getByTestId("thread-region")).toHaveAccessibleName(
		"Region 1 on the after image",
	);
	await expect(section.getByTestId("files-thread")).toHaveCount(1);
	const open = [await pageTop(stageOf(section)), await pageTop(under)];
	const close = thread.getByRole("button", {
		name: "Close region 1 on the after image",
	});
	expect(await tapHeight(close)).toBeGreaterThanOrEqual(40);
	await close.click();
	await expect(thread).toHaveCount(0);
	await expect(badge(section, 1)).toBeFocused();
	await expect(badge(section, 1)).toHaveAttribute("aria-expanded", "false");
	expect([await pageTop(stageOf(section)), await pageTop(under)]).toEqual(open);
	// Nothing resolved by closing.
	expect(p.ghLog()).not.toContain("resolveReviewThread(");
	// Still counted; the file's bubble opens it too.
	await badge(section, 1).click();
	await expect(thread).toBeVisible();
	await expect(thread).toBeFocused();
	await close.click();
	await section
		.getByRole("button", { name: /^1 comment on this file/ })
		.click();
	await expect(thread).toBeVisible();
	if (!isMobile) {
		await thread.hover();
		await expect(box).toHaveAttribute("data-lit", "true");
	}
	await expectNoPageOverflow(page);
	// Resolve closes it to its badge as well, and it stays closed.
	await thread.getByRole("button", { name: "Resolve", exact: true }).click();
	await expect(thread).toHaveCount(0);
	await expect(badge(section, 1)).toBeVisible();
	await badge(section, 1).click();
	await expect(thread).toContainText("Resolved");
});

test("Remove selection takes the box away and picks again, its text and Preview kept; at the image's very corner it is still on screen", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await commentButton(section).click();
	// A tap is no box: still picking.
	await drag(page, stageOf(section), [0.3, 0.3], [0.3, 0.3]);
	await expect(noticeOf(section)).toBeVisible();
	await drag(page, stageOf(section), [0.8, 0], [0.999, 0.3]);
	await textOf(section).fill("**Here**");
	await composerOf(section).getByRole("button", { name: "Preview" }).click();
	await expect(
		composerOf(section).getByTestId("comment-preview"),
	).toBeVisible();
	const remove = section.getByRole("button", { name: "Remove selection" });
	expect(await tapHeight(remove)).toBeGreaterThanOrEqual(40);
	await expect(remove).toBeInViewport({ ratio: 1 });
	await remove.click();
	await expect(section.getByTestId("image-region-draft")).toHaveCount(0);
	await expect(bubbles(section)).toHaveCount(0);
	await expect(noticeOf(section)).toBeVisible();
	await expect(composerOf(section)).toHaveCount(1);
	await expect(
		composerOf(section).getByTestId("comment-preview"),
	).toContainText("Here");
	// Drawn again, on the before image; a thin drag is a thin box.
	await drag(page, stageOf(section), [0.05, 0.5], [0.35, 0.5]);
	await expect(bubbles(section)).toContainText("region 60×1, before");
	await expect(
		composerOf(section).getByTestId("comment-preview"),
	).toContainText("Here");
	await composerOf(section).getByTestId("new-thread-post").click();
	await expect(composerOf(section)).toHaveCount(0);
	expect(stored(p)).toHaveLength(1);
	expect(stored(p)[0]?.body).toMatch(/region=old@[0-9a-f]{40}:10,50,60,1 -->$/);
	expect(stored(p)[0]?.body).not.toContain(head);
	// Cancel takes the whole comment away.
	await commentButton(section).click();
	await drag(page, stageOf(section), [0.6, 0.7], [0.8, 0.9]);
	await composerOf(section).getByRole("button", { name: "Cancel" }).click();
	await expect(composerOf(section)).toHaveCount(0);
	await expect(section.getByTestId("image-region-draft")).toHaveCount(0);
	await expect(noticeOf(section)).toHaveCount(0);
});

test("a comment on a box, not sent, is back at its box after a reload; one on the whole file under the toolbar", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(changed);
	const s = await startCrb();
	await openFiles(page, s.url);
	let section = await openImage(page);
	await commentButton(section).click();
	await drag(page, stageOf(section), [0.6, 0.2], [0.8, 0.6]);
	await textOf(section).fill("Later");
	await reloadClosed(page);
	section = await openImage(page);
	await expect(bubbles(section)).toContainText("region 40×40, after");
	await expect(textOf(section)).toHaveValue("Later");
	await section.getByRole("button", { name: "Remove selection" }).click();
	await textOf(section).click();
	await reloadClosed(page);
	section = await openImage(page);
	await expect(bubbles(section)).toHaveCount(0);
	await expect(noticeOf(section)).toHaveCount(0);
	await expect(composerOf(section)).toContainText("whole file");
	await expect(textOf(section)).toHaveValue("Later");
});

test("Hide comments leaves the image clean and says how many it hides; a new comment, and a jump to a thread, show them again", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	seed(p, [
		regionThread("First here", `new@${head}:110,10,30,20`, head),
		regionThread("Then here", `new@${head}:150,60,30,20`, head),
	]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await expect(bubbles(section)).toHaveCount(2);
	const hide = hideButton(section);
	await expect(hide).toHaveAccessibleName("Hide comments");
	await expect(hide).toHaveAttribute("aria-pressed", "false");
	if (isMobile) expect(await tapHeight(hide)).toBeGreaterThanOrEqual(40);
	await hide.click();
	await expect(hide).toHaveAttribute("aria-pressed", "true");
	await expect(hide).toHaveAccessibleName("Show comments (2)");
	await expect(hide).toHaveText("2");
	await expect(bubbles(section)).toHaveCount(0);
	await expect(section.getByTestId("image-region-badge")).toHaveCount(0);
	await expect(section.getByTestId("image-regions")).toHaveCount(0);
	await hide.click();
	await expect(bubbles(section)).toHaveCount(2);
	// A new comment shows them (its composer never hidden with them).
	await hide.click();
	await commentButton(section).click();
	await expect(hide).toHaveAttribute("aria-pressed", "false");
	// Bubbles step aside while a box is picked, so all of the image can be
	// drawn on: this one starts on a badge.
	await expect(bubbles(section, "First here")).toBeHidden();
	await expect(section.getByTestId("image-region")).toHaveCount(2);
	await drag(page, stageOf(section), [0.57, 0.13], [0.7, 0.4]);
	await expect(bubbles(section)).toHaveCount(3);
	await textOf(section).fill("Third");
	await hide.click();
	await expect(bubbles(section)).toHaveCount(1);
	await expect(textOf(section)).toHaveValue("Third");
	await expect(section.getByTestId("image-region-draft")).toHaveCount(1);
	// A row of the Threads tab: shown again, open, in view.
	if (isMobile) return;
	await page
		.getByRole("tablist", { name: "Sidebar" })
		.getByRole("tab", { name: /^Threads/ })
		.click();
	await page
		.getByTestId("threads-row")
		.filter({ hasText: "Then here" })
		.getByTestId("threads-row-name")
		.click();
	await expect(hide).toHaveAttribute("aria-pressed", "false");
	await expect(bubbles(section, "Then here")).toBeInViewport({ ratio: 0.5 });
});

/** Where each bubble lies over the image, as styled. */
const placesOf = (section: Locator) =>
	bubbles(section).evaluateAll((all) =>
		all.map((n) => {
			const { left, top, width } = (n as HTMLElement).style;
			return `${left} ${top} ${width}`;
		}),
	);

test("hidden while the image is laid out anew (Fade), the bubbles are back at their boxes when shown", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	seed(p, [
		regionThread("First here", `new@${head}:20,10,30,20`, head),
		regionThread("Then here", `new@${head}:150,60,30,20`, head),
	]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	const view = (name: string) =>
		section.getByRole("button", { name, exact: true }).click();
	await expect(bubbles(section)).toHaveCount(2);
	const slider = await placesOf(section);
	expect(new Set(slider).size).toBe(2);
	// As they are in Fade when never hidden.
	await view("Fade");
	await expect.poll(() => placesOf(section)).not.toEqual(slider);
	const fade = await placesOf(section);
	await view("Slider");
	await expect.poll(() => placesOf(section)).toEqual(slider);
	await hideButton(section).click();
	await view("Fade");
	await expect(
		section.getByRole("slider", { name: "Fade before to after" }),
	).toBeVisible();
	await hideButton(section).click();
	await expect(bubbles(section)).toHaveCount(2);
	await expect.poll(() => placesOf(section)).toEqual(fade);
});

test("hidden while the page changes width (a turned phone), the bubbles are back at their boxes when shown", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	seed(p, [
		regionThread("First here", `new@${head}:20,10,30,20`, head),
		regionThread("Then here", `new@${head}:150,60,30,20`, head),
	]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await expect(bubbles(section)).toHaveCount(2);
	const wide = await placesOf(section);
	expect(new Set(wide).size).toBe(2);
	const size = page.viewportSize();
	if (!size) throw new Error("no viewport");
	const narrower = { width: size.width - 40, height: size.height };
	await page.setViewportSize(narrower);
	await expect.poll(() => placesOf(section)).not.toEqual(wide);
	const narrow = await placesOf(section);
	await page.setViewportSize(size);
	await expect.poll(() => placesOf(section)).toEqual(wide);
	await hideButton(section).click();
	await page.setViewportSize(narrower);
	await hideButton(section).click();
	await expect(bubbles(section)).toHaveCount(2);
	await expect.poll(() => placesOf(section)).toEqual(narrow);
});

/**
 * A link to a resolved region thread, its image held: the page is loaded,
 * the thread's card in the file's list, scrolled to. `load` lets the
 * image go.
 */
async function linkBeforeImage(
	page: Page,
	p: Pr,
	startCrb: () => Promise<{ url: string }>,
) {
	const head = p.repo.shas.at(-1) ?? "";
	seed(p, [
		regionThread("Long done", `new@${head}:20,10,30,20`, head, {
			isResolved: true,
		}),
	]);
	const { url } = await startCrb();
	const held: Route[] = [];
	let holding = true;
	await page.route("**/files/*/blob?*", (route) => {
		if (holding) held.push(route);
		else void route.continue();
	});
	await page.goto(
		reviewPage(url, "files", `path=${PNG}&thread=T${p.number}-0`),
	);
	// The page's first load has its own wait, as in openFiles.
	await expect(progress(page)).toBeVisible();
	const section = fileSection(page, PNG);
	// Not loaded: its card is in the list, and took the link.
	await expect(inList(section, "Long done")).toBeVisible();
	await expect(inList(section, "Long done")).toBeInViewport();
	await expect.poll(() => held.length).toBeGreaterThanOrEqual(2);
	return {
		section,
		load: async () => {
			holding = false;
			for (const route of held.splice(0)) void route.continue();
			await expect(section.locator('[aria-busy="true"]')).toHaveCount(0);
			await expect(bubbles(section, "Long done")).toHaveCount(1);
			await expect(inList(section, "Long done")).toHaveCount(0);
		},
	};
}

/** The page's scroll once it has held still for ten frames. */
const restedAt = (page: Page) =>
	page.evaluate(async () => {
		let at = scrollY;
		for (let still = 0; still < 10; still++) {
			await new Promise((r) => requestAnimationFrame(r));
			if (scrollY !== at) still = -1;
			at = scrollY;
		}
		return at;
	});

/** Room to scroll well past the file. */
const roomBelow = (page: Page) =>
	page.evaluate(() => {
		document.body.style.paddingBottom = "4000px";
	});

test("a link to a resolved thread opens its bubble however long the image takes to load", async ({
	page,
	pr,
	startCrb,
}) => {
	await installClock(page);
	const p = await pr(changed);
	const { section, load } = await linkBeforeImage(page, p, startCrb);
	// Past what a card that moves at once is followed for (3 s).
	await page.clock.fastForward(10_000);
	await load();
	await expect(bubbles(section, "Long done")).toBeInViewport({ ratio: 0.5 });
});

test("the reviewer who wheels on after a link is left where they are when its image loads", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const { load } = await linkBeforeImage(page, p, startCrb);
	await roomBelow(page);
	const landed = await restedAt(page);
	await page.mouse.move(100, 300);
	await page.mouse.wheel(0, 2000);
	await expect
		.poll(() => page.evaluate(() => scrollY))
		.toBeGreaterThan(landed + 1000);
	const at = await restedAt(page);
	await load();
	expect(await restedAt(page)).toBe(at);
});

test("a scroll with no input (a screen reader's) after a link counts as moving on too", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const { load } = await linkBeforeImage(page, p, startCrb);
	await roomBelow(page);
	const landed = await restedAt(page);
	await page.evaluate(() =>
		scrollTo({ top: scrollY + 2000, behavior: "instant" }),
	);
	const at = await restedAt(page);
	expect(at).toBeGreaterThan(landed + 1000);
	await load();
	expect(await restedAt(page)).toBe(at);
});

test("a comment typed in Binary is on the whole file: back on the image, nothing is picked", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(changed);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await commentButton(section).click();
	await expect(noticeOf(section)).toBeVisible();
	await section.getByRole("button", { name: "Binary", exact: true }).click();
	await textOf(section).fill("All of it");
	await section.getByRole("button", { name: "Slider", exact: true }).click();
	await expect(stageOf(section)).toBeVisible();
	await expect(textOf(section)).toHaveValue("All of it");
	await expect(noticeOf(section)).toHaveCount(0);
	await expect(layerOf(section)).toHaveCount(0);
});

test("a comment on a box posted from Binary shows in the file's list", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(changed);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await commentButton(section).click();
	await drag(page, stageOf(section), [0.6, 0.3], [0.8, 0.7]);
	await textOf(section).fill("Posted in Binary");
	await section.getByRole("button", { name: "Binary", exact: true }).click();
	await composerOf(section).getByTestId("new-thread-post").click();
	await expect(composerOf(section)).toHaveCount(0);
	await expect(inList(section, "Posted in Binary")).toBeVisible();
});

test("a comment on a box posted while comments are hidden shows them again", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	seed(p, [regionThread("Before it", `new@${head}:20,10,30,20`, head)]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await commentButton(section).click();
	await drag(page, stageOf(section), [0.1, 0.6], [0.3, 0.9]);
	await textOf(section).fill("Posted hidden");
	await hideButton(section).click();
	await expect(bubbles(section)).toHaveCount(1);
	await composerOf(section).getByTestId("new-thread-post").click();
	await expect(composerOf(section)).toHaveCount(0);
	await expect(hideButton(section)).toHaveAttribute("aria-pressed", "false");
	await expect(
		bubbles(section, "Posted hidden").getByTestId("files-thread"),
	).toBeVisible();
	await expect(bubbles(section, "Before it")).toBeVisible();
});

test("a thread is over the image or in the file's list, never in neither: off the image, its side not shown, forged, Binary, loading, failed", async ({
	page,
	pr,
	startCrb,
}) => {
	const ADDED = "img/added.png";
	const p = await pr({
		...changed,
		files: [
			{
				message: "recolor",
				files: {},
				binary: {
					[PNG]: png(200, 100, GREEN),
					[ADDED]: png(200, 100, GREEN),
				},
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	const older = "1".repeat(40);
	seed(p, [
		regionThread("New here", `new@${head}:20,10,40,20`, head),
		regionThread("Older base", `old@${older}:100,50,50,25`, head),
		regionThread("Forged", "new@HEAD:1,2,3,4", head),
		regionThread("Off it", `new@${head}:900,900,10,10`, head),
		{
			...regionThread("No before", `old@${older}:1,2,30,40`, head),
			path: ADDED,
		},
	]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const held: Route[] = [];
	let answer: "hold" | "fail" | "go" = "hold";
	await page.route("**/files/*/blob?*", (route) => {
		if (answer === "hold") held.push(route);
		else if (answer === "fail")
			void route.fulfill({ status: 200, contentType: "image/png", body: "no" });
		else void route.continue();
	});
	const section = fileSection(page, PNG);
	await section.getByRole("button", { name: "Expand file" }).click();
	const count = section.getByRole("button", {
		name: /^4 comments on this file/,
	});
	// Loading: all in the list.
	await expect(
		section.getByRole("status", { name: "Loading image" }),
	).toBeVisible();
	await count.click();
	const all = ["New here", "Older base", "Forged", "Off it"];
	for (const text of all) await expect(inList(section, text)).toBeVisible();
	await expect(bubbles(section)).toHaveCount(0);
	// Loaded: those with a box on it go over it, the others stay.
	answer = "go";
	for (const route of held.splice(0)) void route.continue();
	await expect(bubbles(section)).toHaveCount(2);
	await expect(bubbles(section, "New here")).toBeVisible();
	await expect(bubbles(section, "Older base")).toBeVisible();
	await expect(section.getByTestId("files-thread")).toHaveCount(4);
	await expect(inList(section, "Forged")).toBeVisible();
	await expect(inList(section, "Off it")).toBeVisible();
	await expect(
		inList(section, "Off it").getByTestId("thread-region"),
	).toHaveCount(1);
	await expect(
		inList(section, "Forged").getByTestId("thread-region"),
	).toHaveCount(0);
	await expect(count).toBeVisible();
	// A box from a commit neither side shows: dashed, on its own side.
	await expect(boxesOn(section, "old")).toHaveAttribute(
		"data-outdated",
		"true",
	);
	await expect(
		section.getByRole("button", { name: "Region comment 2, may be outdated" }),
	).toBeVisible();
	await expect(boxesOn(section, "new")).not.toHaveAttribute(
		"data-outdated",
		"true",
	);
	// Closed to its badge, then Binary: the list has it again.
	await bubbles(section, "New here").getByTestId("image-bubble-close").click();
	await section.getByRole("button", { name: "Binary", exact: true }).click();
	for (const text of all) await expect(inList(section, text)).toBeVisible();
	await expect(bubbles(section)).toHaveCount(0);
	// An image that can't be drawn.
	answer = "fail";
	await reloadClosed(page);
	await section.getByRole("button", { name: "Expand file" }).click();
	await section.getByRole("button", { name: "Slider", exact: true }).click();
	await expect(section.locator('[data-image-state="fallback"]')).toBeVisible();
	await count.click();
	for (const text of all) await expect(inList(section, text)).toBeVisible();
	await expect(hideButton(section)).toHaveCount(0);
	// An added image has no before: its thread is in the list.
	answer = "go";
	const added = await openImage(page, ADDED);
	await added.getByRole("button", { name: /^1 comment on this file/ }).click();
	await expect(inList(added, "No before")).toBeVisible();
	await expect(bubbles(added)).toHaveCount(0);
});

test("the slider and the fade never take a comment away: its badge stays, and opening it brings its image back; both stay in reach under open bubbles", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	seed(p, [regionThread("On after", `new@${head}:120,20,40,20`, head)]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	const split = section.getByRole("slider", { name: "Before/after split" });
	await expect(bubbles(section)).toBeVisible();
	// Dragged on the image beside the bubble, all the way over the box.
	await stageOf(section).scrollIntoViewIfNeeded();
	const stage = await stageOf(section).boundingBox();
	if (!stage) throw new Error("no stage");
	await page.mouse.move(stage.x + stage.width / 2, stage.y + 5);
	await page.mouse.down();
	await page.mouse.move(stage.x + stage.width - 2, stage.y + 5, { steps: 4 });
	await page.mouse.up();
	await expect
		.poll(async () => Number(await split.inputValue()))
		.toBeGreaterThan(90);
	const box = boxesOn(section, "new");
	await expect(box).toHaveAttribute("data-covered", "true");
	await expect(bubbles(section, "On after")).toBeVisible();
	await bubbles(section).getByTestId("image-bubble-close").click();
	await expect(badge(section, 1)).toBeVisible();
	await badge(section, 1).click();
	await expect(box).not.toHaveAttribute("data-covered", "true");
	await expect.poll(async () => Number(await split.inputValue())).toBe(60);
	// Fade: above the image, where no bubble reaches.
	await section.getByRole("button", { name: "Fade", exact: true }).click();
	const fade = section.getByRole("slider", { name: "Fade before to after" });
	await expect(bubbles(section, "On after")).toBeVisible();
	await fade.click({ position: { x: 4, y: 20 } });
	await expect
		.poll(async () => Number(await fade.inputValue()))
		.toBeLessThan(20);
	await expect(box).toHaveAttribute("data-covered", "true");
	await badge(section, 1).click();
	await expect(fade).toHaveValue("100");
});

test("an unsent reply in a bubble survives its close, Hide comments, and Fade, side by side and Binary", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	seed(p, [regionThread("Why?", `new@${head}:120,20,40,20`, head)]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	const reply = section.getByRole("textbox", { name: "Reply" });
	await expect(bubbles(section)).toBeVisible();
	await reply.click();
	await reply.fill("Because");
	await bubbles(section).getByTestId("image-bubble-close").click();
	await expect(reply).toHaveCount(0);
	await badge(section, 1).click();
	await expect(reply).toHaveValue("Because");
	await hideButton(section).click();
	await hideButton(section).click();
	await expect(reply).toHaveValue("Because");
	await section.getByRole("button", { name: "Fade", exact: true }).click();
	await expect(reply).toHaveValue("Because");
	if (!isMobile) {
		await sideBySide(page, true);
		await expect(section.getByTestId("image-side-by-side")).toBeVisible();
		await expect(reply).toHaveValue("Because");
	}
	await section.getByRole("button", { name: "Binary", exact: true }).click();
	await section
		.getByRole("button", { name: /^1 comment on this file/ })
		.click();
	await expect(reply).toHaveValue("Because");
});

test("side by side and in the since view: each comment is over the image of its commit, and a box drawn there names that commit", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const ps1 = p.repo.shas.at(-1) ?? "";
	seed(p, [regionThread("On PS1", `new@${ps1}:0,0,20,20`, ps1)]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const first = await openImage(page);
	await fileActionButton(first, "Mark remaining reviewed").click();
	await expect(fileActionButton(first, "Unmark reviewed")).toBeVisible();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	const ps2 = p.moveHead({
		message: "recolor again",
		files: {},
		binary: { [PNG]: png(200, 100, BLUE) },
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
		page
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible(GIT_WAIT);
	const section = fileSection(page, PNG);
	const toggle = section.getByRole("button", {
		name: /^(Expand|Collapse) file$/,
	});
	if ((await toggle.getAttribute("aria-expanded")) === "false") {
		await toggle.click();
	}
	await expect(stageOf(section).first()).toBeVisible();
	await expect(section.locator('[aria-busy="true"]')).toHaveCount(0);
	// PS1's box, drawn on its after image: on the before image, PS1's, solid.
	await expect(boxesOn(section, "old")).toHaveCount(1);
	await expect(boxesOn(section, "new")).toHaveCount(0);
	await expect(boxesOn(section, "old")).not.toHaveAttribute(
		"data-outdated",
		"true",
	);
	await expect(
		bubbles(section, "On PS1").getByTestId("thread-region"),
	).toHaveAccessibleName("Region 1 on the before image");
	await sideBySide(page, true);
	await expect(section.getByTestId("image-side-by-side")).toBeVisible();
	await expect(bubbles(section, "On PS1")).toBeVisible();
	await commentButton(section).click();
	await drag(page, stageOf(section).first(), [0.1, 0.1], [0.3, 0.3]);
	await expect(
		bubbles(section).filter({ has: page.getByTestId("new-thread") }),
	).toContainText("region 40×20, before");
	await textOf(section).fill("Before");
	await composerOf(section).getByTestId("new-thread-post").click();
	await expect(
		bubbles(section, "Before").getByTestId("files-thread"),
	).toBeVisible();
	await commentButton(section).click();
	const after = stageOf(section).nth(1);
	await drag(page, after, [0.6, 0.5], [0.9, 0.9]);
	await textOf(section).fill("Since");
	await composerOf(section).getByTestId("new-thread-post").click();
	await expect(
		bubbles(section, "Since").getByTestId("files-thread"),
	).toBeVisible();
	const bodies = stored(p).map((t) => t.body);
	expect(bodies).toContainEqual(
		expect.stringContaining(`region=old@${ps1}:20,10,40,20 -->`),
	);
	expect(bodies).toContainEqual(
		expect.stringContaining(`region=new@${ps2}:120,50,60,40 -->`),
	);
	await expectNoPageOverflow(page);
});

test("an image taller than the screen, read from its middle: Comment opens in sight over it, and the drawn box stays under the pointer", async ({
	page,
	pr,
	startCrb,
}) => {
	const tall = (c: typeof RED) => png(300, 2400, c);
	await pr({
		baseBinary: { [PNG]: tall(RED) },
		files: [{ message: "recolor", files: {}, binary: { [PNG]: tall(GREEN) } }],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await stageOf(section).evaluate((n) =>
		scrollTo(0, n.getBoundingClientRect().top + scrollY + 900),
	);
	const top = () =>
		stageOf(section).evaluate((n) => Math.round(n.getBoundingClientRect().top));
	const was = await top();
	await commentButton(section).click();
	await expect(composerOf(section)).toBeInViewport({ ratio: 0.9 });
	await expect.poll(top).toBe(was);
	const view = page.viewportSize();
	const frame = await stageOf(section).boundingBox();
	if (!view || !frame) throw new Error("no page");
	const y = view.height - 160;
	await page.mouse.move(frame.x + frame.width * 0.6, y);
	await page.mouse.down();
	await page.mouse.move(frame.x + frame.width * 0.8, y + 50, { steps: 3 });
	await page.mouse.up();
	await expect(textOf(section)).toBeFocused();
	await expect(textOf(section)).toBeInViewport({ ratio: 0.9 });
	await expect(section.getByTestId("image-region-draft")).toBeInViewport();
	await expectNoPageOverflow(page);
});

test("at 1:1 a bubble stays in the page's width as the image scrolls in its frame", async ({
	page,
	pr,
	startCrb,
}) => {
	const wide = (c: typeof RED) => png(2400, 200, c);
	const p = await pr({
		baseBinary: { [PNG]: wide(RED) },
		files: [{ message: "recolor", files: {}, binary: { [PNG]: wide(GREEN) } }],
	});
	const head = p.repo.shas.at(-1) ?? "";
	seed(p, [regionThread("Far right", `new@${head}:2300,40,60,40`, head)]);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await section.getByRole("button", { name: "Actual size" }).click();
	const bubble = bubbles(section, "Far right");
	await expect(bubble).toBeInViewport({ ratio: 0.9 });
	await expectNoPageOverflow(page);
	const frame = section.getByTestId("image-stage-frame");
	await frame.evaluate((n) => n.scrollTo({ left: 9999, behavior: "instant" }));
	await expect(badge(section, 1)).toBeInViewport();
	await expect(bubble).toBeInViewport({ ratio: 0.9 });
	await expectNoPageOverflow(page);
});

/** A one-finger swipe on the page from `from` to `to` (CSS px), as a phone sends it. */
async function swipe(page: Page, from: [number, number], to: [number, number]) {
	const cdp = await page.context().newCDPSession(page);
	const steps = 12;
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchStart",
		touchPoints: [{ x: from[0], y: from[1] }],
	});
	for (let i = 1; i <= steps; i++) {
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchMove",
			touchPoints: [
				{
					x: from[0] + ((to[0] - from[0]) * i) / steps,
					y: from[1] + ((to[1] - from[1]) * i) / steps,
				},
			],
		});
	}
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchEnd",
		touchPoints: [],
	});
	await cdp.detach();
}

test("on a phone, a finger pans the page over the image, and in draw mode draws a box there instead", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(!isMobile, "touch: the phone's");
	await pr(changed);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	// Room to pan either way, wherever the image sits.
	await page.evaluate(() => {
		document.body.style.paddingBottom = "3000px";
	});
	const stage = stageOf(section);
	await stage.evaluate((n) => n.scrollIntoView({ block: "center" }));
	const box = await stage.boundingBox();
	if (!box) throw new Error("no stage");
	const top = () =>
		page.evaluate(() => document.scrollingElement?.scrollTop ?? 0);
	const at = (x: number, y: number): [number, number] => [
		box.x + x * box.width,
		box.y + y * box.height,
	];
	// Not drawing: a vertical swipe on the image pans the page.
	let before = await top();
	// (Its touch also moves the slider's handle to 90%: the left is before.)
	await swipe(page, at(0.9, 0.9), [at(0.9, 0.9)[0], at(0.9, 0.9)[1] - 150]);
	await expect.poll(top).toBeGreaterThan(before + 20);
	// The fling has stopped: the page holds still for ten frames.
	await expect
		.poll(() =>
			page.evaluate(async () => {
				const el = document.scrollingElement;
				const start = el?.scrollTop ?? 0;
				for (let i = 0; i < 10; i++) {
					await new Promise((r) => requestAnimationFrame(r));
				}
				return (el?.scrollTop ?? 0) === start;
			}),
		)
		.toBe(true);
	// Picking: the same kind of swipe draws a box and leaves the page where it is.
	await commentButton(section).click();
	await expect(noticeOf(section)).toBeVisible();
	const box2 = await stage.boundingBox();
	if (!box2) throw new Error("no stage");
	const at2 = (x: number, y: number): [number, number] => [
		box2.x + x * box2.width,
		box2.y + y * box2.height,
	];
	before = box2.y;
	await swipe(page, at2(0.2, 0.2), at2(0.4, 0.6));
	await expect(bubbles(section)).toContainText("region 40×40, before");
	await expect(textOf(section)).toBeInViewport({ ratio: 0.9 });
	await expectNoPageOverflow(page);
});

test("a size-changed image: a box drawn on the smaller after image is in its pixels, placed in the larger stage pinned top-left", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({
		baseBinary: { [PNG]: png(200, 100, RED) },
		files: [
			{ message: "shrink", files: {}, binary: { [PNG]: png(100, 50, GREEN) } },
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	// Fade at 50%: the after image takes the drag.
	await section.getByRole("button", { name: "Fade", exact: true }).click();
	await commentButton(section).click();
	// Across the after image's right edge (it is the stage's left half): clipped there.
	await drag(page, stageOf(section), [0.1, 0.1], [0.7, 0.4]);
	const composer = section.getByTestId("new-thread");
	await expect(composer).toContainText("region 80×30, after");
	await textOf(section).fill("Edge");
	await composer.getByTestId("new-thread-post").click();
	await expect(section.getByTestId("new-thread")).toHaveCount(0);
	expect(stored(p)[0]?.body ?? "").toMatch(
		new RegExp(`region=new@${head}:20,10,80,30 -->$`),
	);
	const region = section.locator(
		'[data-testid="image-regions"][data-side="new"] [data-testid="image-region"]',
	);
	expect(await placeOf(region)).toEqual([10, 10, 40, 30]);
});
