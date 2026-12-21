import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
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
	sideBySide,
	tapHeight,
} from "./files-ui";
import { expect, type Pr, reloadClosed, test } from "./fixtures";
import { BLUE, GREEN, png, RED } from "./images";

/*
 * Region comments on an image (CAR-165, spec "Later: region comments"):
 * draw mode drags a box on one side of the image; it posts as a GitHub
 * file comment whose hidden marker carries the box; crb draws each
 * thread's box again, numbered, on the side it was drawn on, dashed when
 * drawn on another commit. Nothing reviewable changes.
 */

const PNG = "img/logo.png";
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
const drawButton = (section: Locator) =>
	section.getByRole("button", { name: "Comment on a region" });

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
	await stage.scrollIntoViewIfNeeded();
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
function regionThread(text: string, region: string, commit: string) {
	return reviewThread({ path: PNG, line: null, subjectType: "FILE" }, [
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

test("draw a box on the after side, comment, and it posts a file comment whose marker carries the box; after a reload it shows on the after side, its badge brings up its thread", async ({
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
	const button = drawButton(section);
	if (isMobile) expect(await tapHeight(button)).toBeGreaterThanOrEqual(40);
	await expect(button).toHaveAttribute("aria-pressed", "false");
	await button.click();
	await expect(button).toHaveAttribute("aria-pressed", "true");
	// Esc leaves draw mode; the button turns it on again.
	await page.keyboard.press("Escape");
	await expect(button).toHaveAttribute("aria-pressed", "false");
	await expect(section.getByTestId("image-draw-layer")).toHaveCount(0);
	await button.click();
	// The slider's handle sits at 50%: the right half is the after image.
	await drag(page, stageOf(section), [0.6, 0.2], [0.8, 0.6]);
	await expect(button).toHaveAttribute("aria-pressed", "false");
	const composer = section.getByTestId("new-thread");
	await expect(composer).toContainText("region 40×40, after");
	// The box shows while it is written.
	await expect(section.getByTestId("image-region-draft")).toBeVisible();
	await composer.getByRole("textbox", { name: "Comment" }).fill("Too bright");
	await expectNoPageOverflow(page);
	await composer.getByRole("button", { name: "Comment" }).click();
	await expect(section.getByTestId("new-thread")).toHaveCount(0);
	await expect(section.getByTestId("image-region-draft")).toHaveCount(0);
	expect(stored(p)).toMatchObject([{ path: PNG, subjectType: "FILE" }]);
	const body = stored(p)[0]?.body ?? "";
	expect(body).toMatch(
		new RegExp(
			`^Too bright\\n\\n<!-- crb:v1 id=\\S+ region=new@${head}:120,20,40,40 -->$`,
		),
	);
	// Nothing reviewed by it.
	await expect(fileProgress(section)).toHaveText(/^not done/);
	await expect(
		fileActionButton(section, "Mark remaining reviewed"),
	).toBeVisible();

	await reloadClosed(page);
	section = await openImage(page);
	const region = section.locator(
		'[data-testid="image-regions"][data-side="new"] [data-testid="image-region"]',
	);
	await expect(region).toHaveCount(1);
	expect(await placeOf(region)).toEqual([60, 20, 20, 40]);
	await expect(region).not.toHaveAttribute("data-outdated", "true");
	// Its badge brings up the thread, marked as a region's.
	await region.getByRole("button", { name: "Region comment 1" }).click();
	const thread = section
		.getByTestId("file-threads")
		.getByTestId("files-thread");
	await expect(thread).toBeVisible();
	await expect(thread).toContainText("Too bright");
	await expect(thread.getByTestId("thread-region")).toHaveAccessibleName(
		"Region 1 on the after image",
	);
	// Pointing at the thread lights its box.
	if (!isMobile) {
		await thread.hover();
		await expect(region).toHaveAttribute("data-lit", "true");
	}
	await expectNoPageOverflow(page);
});

test("cancel removes the box being written; a tap in draw mode draws none", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(changed);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	await drawButton(section).click();
	// A tap: no box, still drawing.
	await drag(page, stageOf(section), [0.3, 0.3], [0.3, 0.3]);
	await expect(section.getByTestId("new-thread")).toHaveCount(0);
	await expect(drawButton(section)).toHaveAttribute("aria-pressed", "true");
	// Left of the handle: the before image.
	await drag(page, stageOf(section), [0.1, 0.1], [0.3, 0.5]);
	const composer = section.getByTestId("new-thread");
	await expect(composer).toContainText("region 40×40, before");
	await expect(
		section.locator(
			'[data-testid="image-regions"][data-side="old"] [data-testid="image-region-draft"]',
		),
	).toBeVisible();
	await composer.getByRole("button", { name: "Cancel" }).click();
	await expect(section.getByTestId("new-thread")).toHaveCount(0);
	await expect(section.getByTestId("image-region-draft")).toHaveCount(0);
});

test("seeded region threads: each on its side, side by side too; one from an older commit dashed and flagged; a forged region stays a plain file comment", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(changed);
	const head = p.repo.shas.at(-1) ?? "";
	const older = "1".repeat(40);
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			regionThread("New here", `new@${head}:20,10,40,20`, head),
			regionThread("Old one", `old@${older}:100,50,50,25`, head),
			// Forged: not a region (no commit), and one wholly off the image.
			regionThread("Forged", "new@HEAD:1,2,3,4", head),
			regionThread("Off it", `new@${head}:900,900,10,10`, head),
		];
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openImage(page);
	const on = (side: string) =>
		section.locator(
			`[data-testid="image-regions"][data-side="${side}"] [data-testid="image-region"]`,
		);
	await expect(on("new")).toHaveCount(1);
	await expect(on("old")).toHaveCount(1);
	expect(await placeOf(on("new"))).toEqual([10, 10, 20, 20]);
	expect(await placeOf(on("old"))).toEqual([50, 50, 25, 25]);
	// The base isn't that commit: may be outdated.
	await expect(on("old")).toHaveAttribute("data-outdated", "true");
	await expect(
		on("old").getByRole("button", {
			name: "Region comment 2, may be outdated",
		}),
	).toBeVisible();
	await expect(on("new")).not.toHaveAttribute("data-outdated", "true");
	// Every thread is still listed: the forged and the off-image ones as
	// plain file comments, numbered or not.
	await section
		.getByRole("button", { name: /^4 comments on this file/ })
		.click();
	const threads = section
		.getByTestId("file-threads")
		.getByTestId("files-thread");
	await expect(threads).toHaveCount(4);
	await expect(
		threads.filter({ hasText: "Forged" }).getByTestId("thread-region"),
	).toHaveCount(0);
	await expect(
		threads.filter({ hasText: "Off it" }).getByTestId("thread-region"),
	).toHaveCount(1);

	// Fade: the more opaque side's boxes only (after at 50%).
	await section.getByRole("button", { name: "Fade", exact: true }).click();
	await expect(on("new")).toHaveCount(1);
	await expect(on("old")).toHaveCount(0);

	// Side by side: each image its own.
	await sideBySide(page, true);
	const pair = section.getByTestId("image-side-by-side");
	await expect(pair).toBeVisible();
	await expect(on("new")).toHaveCount(1);
	await expect(on("old")).toHaveCount(1);
	expect(await placeOf(on("new"))).toEqual([10, 10, 20, 20]);
	// Drawn on the before image of the pair.
	await drawButton(section).click();
	await drag(page, stageOf(section).first(), [0.1, 0.1], [0.3, 0.3]);
	await expect(section.getByTestId("new-thread")).toContainText(
		"region 40×20, before",
	);
	if (isMobile) {
		for (const badge of await section.getByTestId("image-region-badge").all()) {
			await badge.evaluate((n) => n.scrollIntoView({ block: "center" }));
			expect(await tapHeight(badge)).toBeGreaterThanOrEqual(40);
		}
	}
	await expectNoPageOverflow(page);
});

test("the since view draws and shows region boxes too: a box drawn there posts on the head", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(changed);
	const ps1 = p.repo.shas.at(-1) ?? "";
	// A box drawn on PS1's image, read from the start.
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [regionThread("On PS1", `new@${ps1}:0,0,20,20`, ps1)];
	});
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
	// PS1's box: on the after image (PS2's), drawn on PS1: may be outdated.
	const box = section.locator(
		'[data-testid="image-regions"][data-side="new"] [data-testid="image-region"]',
	);
	await expect(box).toHaveAttribute("data-outdated", "true");
	await drawButton(section).click();
	await drag(page, stageOf(section), [0.6, 0.5], [0.9, 0.9]);
	const composer = section.getByTestId("new-thread");
	await expect(composer).toContainText("region 60×40, after");
	await composer.getByRole("textbox", { name: "Comment" }).fill("Since");
	await composer.getByRole("button", { name: "Comment" }).click();
	await expect(section.getByTestId("new-thread")).toHaveCount(0);
	expect(stored(p).map((t) => t.body)).toContainEqual(
		expect.stringMatching(
			new RegExp(
				`^Since\\n\\n<!-- crb:v1 id=\\S+ region=new@${ps2}:120,50,60,40 -->$`,
			),
		),
	);
});
