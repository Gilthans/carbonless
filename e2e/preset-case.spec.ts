import type { Page } from "@playwright/test";
import carriedLinesTick from "../scripts/gallery/cases/carried-lines-tick";
import triageOverview from "../scripts/gallery/cases/triage-overview";
import { GALLERY_TEXT } from "../src/shared/preset/marker";
import {
	expectNoPageOverflow,
	fileSection,
	openFiles,
	progress,
} from "./files-ui";
import { expect, reviewPage, test } from "./fixtures";
import { allowPresets, buildPresetCase } from "./preset-case";
import {
	analysisLine,
	askBox,
	details,
	evidenceItem,
	overviewPage,
	pathButton,
	sinceSentBack,
	summary,
	tile,
	tiles,
} from "./triage-ui";

/*
 * Preset cases (CAR-334): the gallery's case description, built as a preset
 * against the fake gh, opens as the gallery PR does: on its last patch set
 * with the case's marks made.
 */

const GIT_WAIT = { timeout: 30_000 };
// An open applies a preset: snapshots and the engine for every patch set,
// then the marks; Reset does it again. On a loaded machine (flake-check)
// a test runs past Playwright's 30 s.
test.describe.configure({ timeout: 90_000 });
const KINDS = "src/Kinds.cs";
const dot = (page: Page, id: string) => page.getByTestId(`ps-dot-${id}`);

test("carried-lines-tick as a preset opens on PS3 with step 5's outcome (gallery #79, CAR-333)", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p, heads } = await buildPresetCase(carriedLinesTick, { pr });
	expect(heads).toHaveLength(3);
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await page.goto(s.url);
	await expect(
		page.locator('[data-testid="preset-banner"]:visible'),
	).toContainText(GALLERY_TEXT, GIT_WAIT);
	// No mark of the preset failed to apply.
	await expect(
		page.locator('[data-testid="preset-banner"]:visible'),
	).not.toContainText("didn't apply");
	await openFiles(page, reviewPage(s.url, "", "?from=branch"), "Lines");
	await expect(dot(page, "ps3")).toBeVisible(GIT_WAIT);
	// Step 5, in the full diff: the three ticked lines carried, and the
	// blank too (marks carry through any number of patch sets since
	// CAR-443): 4 of 4.
	await expect(fileSection(page, KINDS)).toContainText("4 / 4", GIT_WAIT);
	// All four lines carried from PS2: the three ticks and the blank's
	// engine carry (CAR-443).
	await fileSection(page, KINDS)
		.getByRole("button", { name: "Expand file" })
		.click();
	await expect(fileSection(page, KINDS)).toContainText("4 carried", GIT_WAIT);
	// PS2 after the preset's three ticks (step 4): the blank still the
	// engine's, "1 carried".
	await openFiles(page, reviewPage(s.url, "", "?ps=2&from=branch"), "Lines");
	await fileSection(page, KINDS)
		.getByRole("button", { name: "Expand file" })
		.click();
	await expect(fileSection(page, KINDS)).toContainText("1 carried", GIT_WAIT);
});

test("carried-lines-tick --upto 2: PS2 opens with only PS1 marked", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p, heads } = await buildPresetCase(
		carriedLinesTick,
		{ pr },
		{ upto: 2 },
	);
	expect(heads).toHaveLength(2);
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await openFiles(page, reviewPage(s.url, "", "?from=branch"), "Lines");
	await expect(dot(page, "ps2")).toBeVisible(GIT_WAIT);
	await expect(dot(page, "ps3")).toHaveCount(0);
	// The blank, carried by line from PS1: 1 of 4.
	await expect(fileSection(page, KINDS)).toContainText("1 / 4", GIT_WAIT);
});

/** The addresses of a description's images, `![…](…)`. */
const imagesOf = (body: string) =>
	[...body.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1] ?? "");

test("triage-overview opens on the finished page: what became of each ask, the scores that moved, what the agent now says, every source there (CAR-604)", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
	isMobile,
}) => {
	await page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);
	const images = imagesOf(triageOverview.body);
	expect(images).toHaveLength(2);
	// The gallery's images, from the case's own base branch.
	await page.route("https://**/*", (route) => {
		const [, file = ""] = route.request().url().split("/base/triage-overview/");
		const body = triageOverview.base.files[file];
		return body
			? route.fulfill({ contentType: "image/svg+xml", body })
			: route.abort();
	});
	const { p } = await buildPresetCase(
		triageOverview,
		{ pr },
		{
			pr: {
				overview: { title: triageOverview.title, author: { login: "maya-k" } },
				bodyHTML: images.map((src) => `<p><img src="${src}"></p>`).join(""),
			},
		},
	);
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await page.goto(s.url);

	await expect(summary(page)).toContainText("adds a down migration", GIT_WAIT);
	const banner = page.locator('[data-testid="preset-banner"]:visible');
	await expect(banner).toContainText(GALLERY_TEXT);
	await expect(banner).not.toContainText("didn't apply");
	await expect(banner).not.toContainText("changed");
	await expect(analysisLine(page)).toContainText("Gallery agent");
	await expect(analysisLine(page)).toContainText("PS2");
	await expect(analysisLine(page).getByText("Older push")).toHaveCount(0);
	await expect(
		analysisLine(page).getByRole("button", { name: "2 suggestions" }),
	).toBeVisible();

	const since = sinceSentBack(page);
	const became = (text: string) =>
		since.getByRole("listitem").filter({ hasText: text }).getByRole("img");
	await expect(since.getByRole("listitem")).toHaveCount(4);
	for (const [ask, status] of [
		["Add a down migration", "Answered"],
		["Count the reminders sent", "Partly answered"],
		["Say in the description", "Answered"],
		["the clocks change", "Still open"],
	] as const) {
		await expect(became(ask).first()).toHaveAccessibleName(status);
	}
	// Nothing was posted: no review to open.
	await expect(since.getByRole("link", { name: /GitHub/ })).toHaveCount(0);

	await expect(tiles(page)).toHaveCount(5);
	const moves = await tiles(page).evaluateAll((els) =>
		els.map((el) => {
			const move = el.querySelector("[data-moved]");
			return [
				el.querySelector('[data-testid="score"]')?.textContent,
				move?.getAttribute("data-moved") ?? "",
				move?.textContent ?? "",
			].join(" ");
		}),
	);
	expect(moves.map((m) => m.trim())).toEqual([
		"3",
		"3 up 2",
		"4",
		"2 down 4",
		"1",
	]);
	const [blast] = await tiles(page).all();
	await expect(
		blast?.getByRole("img", { name: "Set by you. Gallery agent said 4" }) ??
			page.locator("none"),
	).toBeVisible();

	// Every source is there to open, and each picture is drawn.
	await expect(
		overviewPage(page).locator('[data-source][data-state="pending"]'),
	).toHaveCount(0);
	expect(
		await overviewPage(page)
			.locator("[data-source]")
			.evaluateAll((els) => [
				...new Set(
					els.map((e) => `${e.dataset.source} ${e.getAttribute("data-state")}`),
				),
			]),
	).toEqual(["file ready", "quote ready", "link ready"]);
	const pictures = evidenceItem(page, "Valuable", "Readers see").getByRole(
		"img",
		{ name: /^Preview of/ },
	);
	await expect(pictures).toHaveCount(2);
	for (const picture of await pictures.all()) {
		await expect
			.poll(() => picture.evaluate((e: HTMLImageElement) => e.naturalWidth))
			.toBe(480);
	}
	await expect(
		overviewPage(page)
			.getByRole("group", { name: /^Your agent suggests/ })
			.filter({ hasText: "Fewer calls to the desk" }),
	).toBeVisible();
	await expect(overviewPage(page).getByText("No source")).toBeVisible();
	await expect(askBox(page).getByRole("listitem")).toHaveCount(2);
	await expect(askBox(page)).toContainText("the clocks change");
	await expect(
		pathButton(page, "Prepare For Review").locator("..").getByRole("note"),
	).toHaveText("Suggested");
	await expectNoPageOverflow(page);
	if (process.env.DESIGN_SHOTS) {
		await page.evaluate(() => document.fonts.ready.then(() => {}));
		await page.screenshot({
			path: `${process.env.DESIGN_SHOTS}/task-13-case-${isMobile ? 360 : 1280}.png`,
			fullPage: true,
		});
	}

	await tile(page, "Blast radius").click();
	await expect(details(page, "Blast radius")).toContainText(
		"there is no switch to stop it",
	);
	// A finished triage has read nothing for the reviewer.
	await openFiles(page, s.url, "Lines");
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/(^|\D)0 \/ [1-9]\d* lines/,
		GIT_WAIT,
	);
});
