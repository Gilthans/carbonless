import type { Page } from "@playwright/test";
import { defineCase, text } from "../scripts/gallery/case";
import { presetFile, presetMarker } from "../scripts/gallery/preset";
import {
	chooseUnit,
	fileAction,
	fileSection,
	openFiles,
	progress,
} from "./files-ui";
import { expect, expectLoadingThen, reviewPage, test } from "./fixtures";
import {
	allowPresets,
	buildPresetCase,
	firstClusterBox,
	holdPreset,
	reviewedSummary,
	writePresetBranch,
} from "./preset-case";

/*
 * PR presets (CAR-334): a PR whose body names a preset opens, for a
 * reviewer with no patch set, on the preset's patch sets and marks.
 */

const GIT_WAIT = { timeout: 30_000 };
// An open applies a preset: snapshots and the engine for every patch set,
// then the marks; Reset does it again. On a loaded machine (flake-check)
// a test runs past Playwright's 30 s.
test.describe.configure({ timeout: 90_000 });

/** Three appends to one file: PS1 marked whole, PS2's new line ticked since PS1. */
const probe = defineCase({
	name: "probe",
	title: "probe: three appends",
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
		{
			message: "PS3",
			files: { "a.txt": text("x", "alpha", "beta", "gamma", "delta") },
		},
	],
});

const dot = (page: Page, id: string) => page.getByTestId(`ps-dot-${id}`);

test("a fresh reviewer opens on the preset's patch sets and marks", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	for (const id of ["ps1", "ps2", "ps3"]) {
		await expect(dot(page, id)).toBeVisible(GIT_WAIT);
	}
	await expect(dot(page, "head")).toHaveCount(0);
	// PS3 opens since PS2 with the preset's marks carried in: only delta,
	// new since PS2 and unmarked, is left to read.
	await expect(reviewedSummary(page)).toContainText(
		"0 / 1 line reviewed · 1 to read",
		GIT_WAIT,
	);
});

test("a changed mark sticks across reloads and nothing applies again", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	const box = await firstClusterBox(page);
	const before = await reviewedSummary(page).textContent();
	await box.click();
	await expect(reviewedSummary(page)).not.toHaveText(before ?? "");
	const after = await reviewedSummary(page).textContent();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	await page.reload();
	await expect(reviewedSummary(page)).toHaveText(after ?? "", GIT_WAIT);
	await expect(dot(page, "ps4")).toHaveCount(0);
	await expect(dot(page, "ps3")).toBeVisible();
});

test("a repo off the list ignores the marker", async ({
	page,
	pr,
	startCrb,
}) => {
	await buildPresetCase(probe, { pr });
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await expect(dot(page, "snapshot")).toBeVisible(GIT_WAIT);
	await expect(dot(page, "ps1")).toHaveCount(0);
});

test("a broken preset opens as a plain PR", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	// PS2's head isn't pinned: the preset is refused whole.
	const { p } = await buildPresetCase(
		probe,
		{ pr },
		{
			pin: (heads, base) => [heads[0] as string, base],
		},
	);
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await expect(dot(page, "snapshot")).toBeVisible(GIT_WAIT);
	await expect(dot(page, "ps1")).toHaveCount(0);
});

test("the PR's head past the preset's last: applied, the head dot newer", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	p.moveHead({ message: "later", files: { "b.txt": "later\n" } });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await expect(dot(page, "ps3")).toBeVisible(GIT_WAIT);
	await expect(dot(page, "head")).toBeVisible();
});

test("applying shows its loading state, never an empty review", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	await holdPreset(sharedCrb, true);
	// crb <pr> opens the review; its answer waits on the held preset.
	const opened = startCrb();
	const served = await sharedCrb.start();
	await page.goto(new URL(`/pr/${p.ownerRepo}/${p.number}`, served.url).href);
	await expectLoadingThen({
		loading: page.getByText("Applying preset"),
		empty: [progress(page), page.getByText(/^0 \//)],
		release: () => holdPreset(sharedCrb, false),
		result: page.getByText("Add widget cache"),
		timeout: 30_000,
	});
	const s = await opened;
	await openFiles(page, s.url, "Lines");
	await expect(dot(page, "ps3")).toBeVisible(GIT_WAIT);
});

test("the since view of a preset patch set shows its since marks, and the stamp", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	// PS2 since PS1: gamma, the one line new since, ticked by the preset.
	await page.goto(reviewPage(s.url, "files", "?ps=2&from=1"));
	await expect(progress(page)).toBeVisible(GIT_WAIT);
	await chooseUnit(page, "Lines");
	await expect(page.getByTestId("preset-stamp")).toBeVisible();
	await expect(reviewedSummary(page)).toContainText(
		"1 / 1 line reviewed",
		GIT_WAIT,
	);
	// PS3 since PS2: delta is new since and the preset left it to read.
	await page.goto(reviewPage(s.url, "files", "?ps=3&from=2"));
	await chooseUnit(page, "Lines");
	await expect(reviewedSummary(page)).toContainText(
		"0 / 1 line reviewed",
		GIT_WAIT,
	);
});

test("PS3 against the base and since PS1: the preset's marks carried in, the lines new since PS1 counted", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(probe, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files", "?ps=3&from=branch"));
	await chooseUnit(page, "Lines");
	// The full diff: alpha, beta and gamma carried in, delta to read.
	await expect(reviewedSummary(page)).toContainText(
		"3 / 4 lines reviewed",
		GIT_WAIT,
	);
	// Since PS1: gamma and delta, adjacent lines new since PS1, are one
	// piece there; a piece counts reviewed only whole and delta is open
	// (the page's own counting: a reviewer walking by hand gets the same).
	await page.goto(reviewPage(s.url, "files", "?ps=3&from=1"));
	await chooseUnit(page, "Lines");
	await expect(reviewedSummary(page)).toContainText(
		"0 / 2 lines reviewed",
		GIT_WAIT,
	);
});

/** PS1 ticks alpha only; PS2's since review-remaining marks what the since view shows. */
const hidden = defineCase({
	name: "hidden",
	title: "hidden: a since review-remaining",
	body: "A probe.",
	readme: "A probe.",
	base: { message: "base", files: { "a.txt": text("x") } },
	patchsets: [
		{
			message: "PS1",
			files: { "a.txt": text("x", "alpha", "beta") },
			marks: [{ do: "tick", file: "a.txt", lines: ["alpha"] }],
		},
		{
			message: "PS2",
			files: { "a.txt": text("x", "alpha", "beta", "gamma") },
			marks: [{ do: "review-remaining", since: 1, file: "a.txt" }],
		},
	],
});

test("a since review-remaining leaves a line the since view hides as the engine left it", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(hidden, { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	// The full diff: alpha (carried from PS1) and gamma (the since view's
	// line) reviewed; beta, unchanged since PS1 and unread there, isn't.
	await page.goto(reviewPage(s.url, "files", "?ps=2&from=branch"));
	await chooseUnit(page, "Lines");
	await expect(reviewedSummary(page)).toContainText(
		"2 / 3 lines reviewed",
		GIT_WAIT,
	);
});

/** Two patch sets: PS1 marked whole, PS2's new line ticked since PS1. */
const twin = defineCase({
	name: "twin",
	title: "twin: two appends",
	body: "A probe.",
	readme: "A probe.",
	base: { message: "base", files: { "a.txt": text("x") } },
	patchsets: [
		{
			message: "PS1",
			files: { "a.txt": text("x", "alpha", "beta") },
			marks: [{ do: "review-remaining", file: "a.txt" }],
		},
		{
			message: "PS2",
			files: { "a.txt": text("x", "alpha", "beta", "gamma") },
			marks: [{ do: "tick", since: 1, file: "a.txt", lines: ["gamma"] }],
		},
	],
});

test("the preset gives what a reviewer walking the case by hand gets", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	// The walk by hand, on the page: PS1 marked, a push, PS2's new line
	// ticked in the since view.
	const p = await pr({
		base: { "a.txt": text("x") },
		files: [{ message: "PS1", files: { "a.txt": text("x", "alpha", "beta") } }],
		overview: { body: `${presetMarker(twin)}\n\ntwin` },
	});
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await fileAction(fileSection(page, "a.txt"), "Mark remaining reviewed");
	// The marks shown, then stored (only then does the push come).
	await expect(reviewedSummary(page)).toContainText("2 / 2 lines reviewed");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	const first = p.head();
	p.moveHead({
		message: "PS2",
		files: { "a.txt": text("x", "alpha", "beta", "gamma") },
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	// The engine's answer for PS1 → the head in first: a since tick made
	// while it is pending drops PS1's carries (a page race, reported
	// apart from presets), and the walk would read less reviewed.
	const reviewId = /\/r\/([0-9a-z]{26})/.exec(s.url)?.[1] as string;
	await expect
		.poll(
			() =>
				page.evaluate(
					async (u) => (await fetch(u)).text(),
					`/api/r/${reviewId}/rereview?from=1&head=${p.head()}`,
				),
			GIT_WAIT,
		)
		.not.toContain('"pending"');
	await (await firstClusterBox(page)).click();
	// The tick shown, then stored.
	await expect(reviewedSummary(page)).toContainText("1 / 1 line reviewed");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	const views = ["?ps=2&from=1", "?ps=2&from=branch", "?ps=1&from=branch"];
	const open = async (url: string, v: string) => {
		await page.goto(reviewPage(url, "files", v));
		await chooseUnit(page, "Lines");
		// Settled: the since view's answer in, no spinner where counts go.
		await expect(reviewedSummary(page)).toBeVisible(GIT_WAIT);
		await expect(page.getByRole("status", { name: /Computing/ })).toHaveCount(
			0,
		);
	};
	// What the walk shows, settled (an interim count while the engine's
	// answer comes is never taken for it).
	const byHand = [
		"1 / 1 line reviewed",
		"3 / 3 lines reviewed",
		"2 / 2 lines reviewed",
	];
	for (const [i, v] of views.entries()) {
		await open(s.url, v);
		await expect(reviewedSummary(page)).toContainText(
			byHand[i] as string,
			GIT_WAIT,
		);
	}
	// The same case as a preset, applied by Reset into a new review.
	const heads = [first, p.head()];
	writePresetBranch(
		p,
		twin.name,
		JSON.stringify(
			presetFile(
				twin,
				heads.map((head) => ({ head, base: p.mergeBase })),
			),
		),
		[...heads, p.mergeBase],
	);
	// The repo allowed now; Refresh reads the marker again, and the
	// review the walk started offers the preset.
	await allowPresets(sharedCrb, [p.ownerRepo]);
	await page.goto(s.url);
	await page.getByRole("button", { name: "Refresh" }).click();
	const banner = page.getByTestId("preset-banner");
	await expect(banner).toContainText("Preset available", GIT_WAIT);
	const before = page.url();
	await banner.getByRole("button", { name: "Reset to preset" }).click();
	await page
		.getByTestId("preset-reset-confirm")
		.getByRole("button", { name: "Reset" })
		.click();
	await expect(page).not.toHaveURL(before, GIT_WAIT);
	await expect(banner).toContainText("Pre-made marks", GIT_WAIT);
	const presetUrl = page.url();
	for (const [i, v] of views.entries()) {
		await open(presetUrl, v);
		await expect(reviewedSummary(page)).toContainText(
			byHand[i] as string,
			GIT_WAIT,
		);
	}
});
