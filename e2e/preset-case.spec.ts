import type { Page } from "@playwright/test";
import carriedLinesTick from "../scripts/gallery/cases/carried-lines-tick";
import { GALLERY_TEXT } from "../src/shared/preset/marker";
import { fileSection, openFiles } from "./files-ui";
import { expect, reviewPage, test } from "./fixtures";
import { allowPresets, buildPresetCase } from "./preset-case";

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
