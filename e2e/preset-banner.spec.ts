import type { Page, Route } from "@playwright/test";
import { defineCase, text } from "../scripts/gallery/case";
import { presetFile } from "../scripts/gallery/preset";
import { GALLERY_TEXT } from "../src/shared/preset/marker";
import {
	expectNoPageOverflow,
	fileSection,
	openFiles,
	progress,
	tapHeight,
} from "./files-ui";
import { expect, reviewPage, test } from "./fixtures";
import {
	allowPresets,
	buildPresetCase,
	firstClusterBox,
	holdPreset,
	reviewedSummary,
	writePresetBranch,
} from "./preset-case";

/*
 * PR presets (CAR-334): the Overview's banner telegraphs pre-made marks
 * and offers Reset to preset; the Files page's stamp says so beside the
 * graph. Layout: both projects.
 */

const GIT_WAIT = { timeout: 30_000 };
// An open applies a preset: snapshots and the engine for every patch set,
// then the marks; Reset does it again. On a loaded machine (flake-check)
// a test runs past Playwright's 30 s.
test.describe.configure({ timeout: 90_000 });

const probe = defineCase({
	name: "banner",
	title: "banner: two appends",
	body: "A probe.",
	readme: "A probe.",
	base: { message: "base", files: { "a.txt": text("x") } },
	patchsets: [
		{
			message: "PS1",
			files: { "a.txt": text("x", "alpha", "beta") },
			marks: [{ do: "review-remaining" }],
		},
		{
			message: "PS2",
			files: { "a.txt": text("x", "alpha", "beta", "gamma") },
			marks: [{ do: "tick", since: 1, file: "a.txt", lines: ["gamma"] }],
		},
	],
});

// The page's own banner: a page kept mounted but hidden (Files while on
// the Overview) holds one too.
const banner = (page: Page) =>
	page.locator('[data-testid="preset-banner"]:visible');
const resetButton = (page: Page) =>
	banner(page).getByRole("button", { name: "Reset to preset" });

/** Holds the page's reads of the review's artifacts until release(). */
async function holdArtifacts(
	page: Page,
): Promise<{ release: () => Promise<void> }> {
	const routes: Route[] = [];
	let holding = true;
	await page.route(
		(url) => /^\/api\/r\/[^/]+\/artifacts$/.test(url.pathname),
		(route) => {
			if (holding) routes.push(route);
			else void route.continue();
		},
	);
	return {
		release: async () => {
			holding = false;
			for (const r of routes.splice(0)) await r.continue();
		},
	};
}

async function open(page: Page, url: string) {
	await page.goto(url);
	await expect(banner(page)).toContainText(GALLERY_TEXT, GIT_WAIT);
}

test("the banner shows on a preset review; a tick makes it changed; Reset brings back the first open", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await open(page, s.url);
	await expect(banner(page)).toContainText("banner");
	await expect(banner(page)).not.toContainText("changed", GIT_WAIT);
	await expect(resetButton(page)).toHaveCount(0);
	// The stamp beside the graph leads back here.
	await openFiles(page, s.url, "Lines");
	const stamp = page.getByTestId("preset-stamp");
	await expect(stamp).toBeVisible();
	const box = await firstClusterBox(page);
	const first = await reviewedSummary(page).textContent();
	await box.click();
	await expect(reviewedSummary(page)).not.toHaveText(first ?? "");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	await stamp.click();
	await expect(banner(page)).toContainText("· changed", GIT_WAIT);
	await resetButton(page).click();
	const confirm = page.getByTestId("preset-reset-confirm");
	await expect(confirm).toContainText("GitHub comments and verdicts stay.");
	const before = page.url();
	await confirm.getByRole("button", { name: "Reset" }).click();
	await expect(page).not.toHaveURL(before, GIT_WAIT);
	await expect(banner(page)).toContainText(GALLERY_TEXT, GIT_WAIT);
	await expect(banner(page)).not.toContainText("changed", GIT_WAIT);
	await openFiles(page, page.url(), "Lines");
	await firstClusterBox(page);
	await expect(reviewedSummary(page)).toHaveText(first ?? "", GIT_WAIT);
	await expect(page.getByTestId("ps-dot-ps2")).toBeVisible();
	await expect(page.getByTestId("ps-dot-ps3")).toHaveCount(0);
});

test("Reset shows once the preset is rebuilt", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p, heads } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await open(page, s.url);
	await expect(resetButton(page)).toHaveCount(0);
	// The same case, rebuilt without PS2's tick: a new preset commit.
	const file = presetFile(
		probe,
		heads.map((head) => ({ head, base: p.mergeBase })),
	);
	(file.patchsets[1] as { marks: unknown[] }).marks = [];
	writePresetBranch(p, probe.name, JSON.stringify(file), [
		...heads,
		p.mergeBase,
	]);
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(banner(page)).toContainText("· preset updated", GIT_WAIT);
	await expect(resetButton(page)).toBeVisible();
});

test("a broken preset says why and offers Try again, which applies once fixed", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p, heads } = await buildPresetCase(
		probe,
		{ pr },
		{
			pin: (h, base) => [h[0] as string, base],
		},
	);
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await page.goto(s.url);
	await expect(banner(page)).toContainText("Preset couldn't load", GIT_WAIT);
	await expect(banner(page)).toContainText(
		`commit ${(heads[1] as string).slice(0, 7)} not found`,
	);
	const file = presetFile(
		probe,
		heads.map((head) => ({ head, base: p.mergeBase })),
	);
	writePresetBranch(p, probe.name, JSON.stringify(file), [
		...heads,
		p.mergeBase,
	]);
	await banner(page).getByRole("button", { name: "Try again" }).click();
	// Try again applies both patch sets on a loaded machine: up to a minute.
	await expect(banner(page)).toContainText(GALLERY_TEXT, {
		timeout: 60_000,
	});
});

test("Reset while the preset loads: the banner busy, never an empty review", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await (await firstClusterBox(page)).click();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	await page.getByTestId("preset-stamp").click();
	await expect(resetButton(page)).toBeVisible(GIT_WAIT);
	await holdPreset(sharedCrb, true);
	await resetButton(page).click();
	await page
		.getByTestId("preset-reset-confirm")
		.getByRole("button", { name: "Reset" })
		.click();
	// Loading: the spinner laid over the banner, its content kept (never an
	// empty banner, nothing moves); released, the new review loads.
	const loading = banner(page).getByRole("status", {
		name: "Applying preset…",
	});
	await expect(loading).toBeVisible();
	await expect(banner(page)).toHaveAttribute("aria-busy", "true");
	await expect(banner(page)).toContainText(GALLERY_TEXT);
	const before = page.url();
	await holdPreset(sharedCrb, false);
	await expect(page).not.toHaveURL(before, GIT_WAIT);
	await expect(banner(page)).toContainText(GALLERY_TEXT, GIT_WAIT);
	await expect(loading).toHaveCount(0);
	await expect(banner(page)).not.toContainText("changed", GIT_WAIT);
});

test("on a phone the banner wraps with no page overflow; its actions are 40 px tall", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await (await firstClusterBox(page)).click();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	expect(
		await tapHeight(page.getByTestId("preset-stamp")),
	).toBeGreaterThanOrEqual(40);
	await page.getByTestId("preset-stamp").click();
	await expect(resetButton(page)).toBeVisible(GIT_WAIT);
	await expectNoPageOverflow(page);
	expect(await tapHeight(resetButton(page))).toBeGreaterThanOrEqual(40);
});

test("the longest banner on a phone: a long name, dropped marks, changed and Reset; no page overflow; the dropped list opens on tap", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const long = { ...probe, name: "x".repeat(63) };
	const { p } = await buildPresetCase(
		long,
		{ pr },
		{
			file: (f) => {
				f.patchsets[1]?.marks.push(
					{ do: "tick", file: "a.txt", lines: ["nope"] },
					{ do: "tick", since: 1, file: "a.txt", lines: ["nope either"] },
				);
				return f;
			},
		},
	);
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await (await firstClusterBox(page)).click();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	await page.getByTestId("preset-stamp").click();
	await expect(banner(page)).toContainText("· changed", GIT_WAIT);
	const chip = banner(page).getByTestId("preset-dropped");
	await expect(chip).toContainText("2 marks didn't apply");
	await expect(resetButton(page)).toBeVisible();
	// The case in gray at the bottom (the owner, 2026-12-08) wraps too.
	await expect(banner(page).getByTestId("preset-case")).toHaveText(long.name);
	await expectNoPageOverflow(page);
	expect(await tapHeight(chip)).toBeGreaterThanOrEqual(40);
	expect(await tapHeight(resetButton(page))).toBeGreaterThanOrEqual(40);
	await chip.click();
	await expect(page.getByRole("tooltip")).toContainText(
		'no changed line "nope" in a.txt',
	);
});

test("the review a Reset replaced: its marks locked, a link to the current review", async ({
	page,
	expectConsoleError,
	context,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	// Tab A on Files, with a mark of its own.
	await openFiles(page, s.url, "Lines");
	await (await firstClusterBox(page)).click();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	// Tab A's reads of the session the Reset closes answer 410 until it reloads.
	expectConsoleError(/410/);
	// And its agent's status poll (on focus, once tab B closes) 404: the
	// earlier review has no agent. Only that read may (seen in CAR-600's
	// flake-check, 2 in 10 phone runs).
	const notFound: string[] = [];
	page.on("response", (r) => {
		if (r.status() === 404) notFound.push(new URL(r.url()).pathname);
	});
	const agentGone = expectConsoleError(/status of 404/);
	// Tab B resets.
	const other = await context.newPage();
	await other.goto(s.url);
	await other
		.getByTestId("preset-banner")
		.getByRole("button", { name: "Reset to preset" })
		.click();
	const before = other.url();
	await other
		.getByTestId("preset-reset-confirm")
		.getByRole("button", { name: "Reset" })
		.click();
	await expect(other).not.toHaveURL(before, GIT_WAIT);
	const current = /\/r\/([0-9a-z]{26})/.exec(other.url())?.[1] as string;
	await other.close();
	// Tab A, reloaded: the earlier review, read-only, pointing on. Its
	// address names a.txt, which opens once the artifacts are in: until
	// then it shows collapsed (held here; CAR-570: an Expand clicked then
	// was gone when the file opened itself). It has no artifacts, so the
	// list doesn't wait for them (CAR-600).
	const artifacts = await holdArtifacts(page);
	await page.reload();
	await expect(page.getByTestId("read-only-note")).toContainText(
		"Earlier review · read-only",
		GIT_WAIT,
	);
	agentGone();
	expect(notFound.filter((path) => !path.endsWith("/agent"))).toEqual([]);
	await expect(
		fileSection(page, "a.txt").getByRole("button", { name: "Expand file" }),
	).toBeVisible();
	await expect(page.getByTestId("files-list-loading")).toHaveCount(0);
	await artifacts.release();
	// The address's file opens itself; only then is the box clicked for
	// (an Expand racing that opening could close it again).
	await expect(
		fileSection(page, "a.txt").getByRole("button", { name: "Collapse file" }),
	).toBeVisible();
	await expect(await firstClusterBox(page)).toBeDisabled();
	const link = page
		.getByTestId("read-only-note")
		.getByRole("link", { name: "Current review" });
	await expect(link).toHaveAttribute(
		"href",
		new RegExp(`^/r/${current}/files`),
	);
	expect(await link.getAttribute("href")).not.toMatch(/[?&](ps|from)=/);
});

test("the same banner under the Files progress bar and on Final Verdict; Reset from Files lands where Overview's does", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	// Files: the banner right under the progress bar, pushing the diff down.
	await openFiles(page, s.url, "Lines");
	const files = banner(page);
	await expect(files).toContainText(GALLERY_TEXT, GIT_WAIT);
	const barBox = await progress(page).boundingBox();
	const bannerBox = await files.boundingBox();
	expect(bannerBox && barBox && bannerBox.y >= barBox.y + barBox.height).toBe(
		true,
	);
	await expectNoPageOverflow(page);
	// A tick: the same state, and Reset, on Files.
	await (await firstClusterBox(page)).click();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	await expect(files).toContainText("· changed", GIT_WAIT);
	await expect(resetButton(page)).toBeVisible();
	expect(await tapHeight(resetButton(page))).toBeGreaterThanOrEqual(40);
	// Final Verdict: the same banner, the same state.
	await page.goto(reviewPage(s.url, "verdict"));
	await expect(banner(page)).toContainText(GALLERY_TEXT, GIT_WAIT);
	await expect(banner(page)).toContainText("· changed", GIT_WAIT);
	await expect(resetButton(page)).toBeVisible();
	await expectNoPageOverflow(page);
	// Reset from Files: onto the new review's Overview, as from the Overview.
	await openFiles(page, reviewPage(s.url, "", "?ps=2&from=1"), "Lines");
	await expect(resetButton(page)).toBeVisible(GIT_WAIT);
	const oldId = /\/r\/([0-9a-z]{26})/.exec(s.url)?.[1] as string;
	await resetButton(page).click();
	await page
		.getByTestId("preset-reset-confirm")
		.getByRole("button", { name: "Reset" })
		.click();
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}\/overview(\?|$)/, GIT_WAIT);
	expect(page.url()).not.toContain(oldId);
	expect(page.url()).not.toMatch(/[?&](ps|from)=/);
	await expect(banner(page)).toContainText(GALLERY_TEXT, GIT_WAIT);
	await expect(banner(page)).not.toContainText("changed", GIT_WAIT);
});
