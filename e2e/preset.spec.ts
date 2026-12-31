import type { Page } from "@playwright/test";
import { defineCase, text } from "../scripts/gallery/case";
import { presetFile, presetMarker } from "../scripts/gallery/preset";
import { GALLERY_TEXT } from "../src/shared/preset/marker";
import type { PresetTriage } from "../src/shared/preset/triage";
import type { Source } from "../src/shared/triage";
import { dimension } from "../test/triage";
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
import {
	details,
	notTriaged,
	overviewPage,
	score,
	sinceSentBack,
	summary,
	tile,
} from "./triage-ui";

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
	// The engine's answer shown first (its "reworked" chip): a since tick made before it is
	// in drops PS1's carry of alpha and beta (a page race, reported apart
	// from presets), and the walk would read less reviewed.
	await expect(fileSection(page, "a.txt")).toContainText("reworked", GIT_WAIT);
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
	const banner = page.locator('[data-testid="preset-banner"]:visible');
	await expect(banner).toContainText("Preset available", GIT_WAIT);
	const before = page.url();
	await banner.getByRole("button", { name: "Reset to preset" }).click();
	await page
		.getByTestId("preset-reset-confirm")
		.getByRole("button", { name: "Reset" })
		.click();
	await expect(page).not.toHaveURL(before, GIT_WAIT);
	await expect(banner).toContainText(GALLERY_TEXT, GIT_WAIT);
	const presetUrl = page.url();
	for (const [i, v] of views.entries()) {
		await open(presetUrl, v);
		await expect(reviewedSummary(page)).toContainText(
			byHand[i] as string,
			GIT_WAIT,
		);
	}
});

/** `probe`'s first two patch sets, each opening with a triage; PS1's holds the reviewer's score. */
const triaged = (sources: Source[] = []) => {
	const triage = (n: number, extra: Partial<PresetTriage> = {}) => ({
		agent: "claude",
		analysis: {
			summary: `Adds a line, as push ${n} has it.`,
			dimensions: [
				dimension("blast-radius", 4, {
					name: "Blast radius",
					headline: "Nobody reads this file yet",
				}),
			],
			value: [
				{
					id: "kept",
					title: "Nothing else changes",
					details: "",
					sources: [{ description: "two appends" }, ...sources],
				},
			],
			safety: [],
			asks: [],
			recommendation: { path: "quick" as const, reason: "It is small" },
			...(n === 1
				? {}
				: {
						suggestions: [
							{
								target: { kind: "dimension" as const, id: "blast-radius" },
								field: "score" as const,
								why: "It has a reader now",
							},
						],
					}),
		},
		...extra,
	});
	return defineCase({
		...probe,
		name: "triaged",
		title: "triaged: two appends",
		body: "A probe of two appends.",
		patchsets: probe.patchsets.slice(0, 2).map((ps, i) => ({
			...ps,
			triage: triage(
				i + 1,
				i === 0
					? {
							edits: [
								{
									target: { kind: "dimension", id: "blast-radius" },
									field: "score",
									value: 2,
								},
							],
						}
					: {},
			),
		})),
	});
};
const presetBanner = (page: Page) =>
	page.locator('[data-testid="preset-banner"]:visible');

test("a preset's triage opens with the review, an edit offers Reset, and Reset brings it back (CAR-604)", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(triaged(), { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await page.goto(s.url);
	await expect(summary(page)).toContainText("as push 2 has it", GIT_WAIT);
	const banner = presetBanner(page);
	await expect(banner).toContainText(GALLERY_TEXT);
	await expect(banner).not.toContainText("didn't apply");
	const reset = banner.getByRole("button", { name: "Reset to preset" });
	await expect(reset).toHaveCount(0);
	// The first push's score, the reviewer's, stands over the second analysis.
	await tile(page, "Blast radius").click();
	await expect(score(page, "Blast radius", 2)).toBeChecked();
	await expect(details(page, "Blast radius")).toContainText(
		"It has a reader now",
	);
	await details(page, "Blast radius").getByText("5", { exact: true }).click();
	await expect(score(page, "Blast radius", 5)).toBeChecked();
	// With no reload: the review now differs from its preset.
	await expect(banner).toContainText("· changed");
	const before = page.url();
	await reset.click();
	const confirm = page.getByTestId("preset-reset-confirm");
	await expect(confirm).toContainText("triage");
	await confirm.getByRole("button", { name: "Reset" }).click();
	await expect(page).not.toHaveURL(before, GIT_WAIT);
	await expect(summary(page)).toContainText("as push 2 has it", GIT_WAIT);
	await expect(banner).not.toContainText("changed");
	await tile(page, "Blast radius").click();
	await expect(score(page, "Blast radius", 2)).toBeChecked();
});

test("a preset sent back on PS1 opens on what became of its asks, and Reset brings it back (CAR-604)", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const def = triaged();
	const { p } = await buildPresetCase(
		defineCase({
			...def,
			patchsets: def.patchsets.map((ps, i) => {
				const { triage } = ps;
				if (!triage) return ps;
				const { analysis, edits = [] } = triage;
				const asks = i === 0 ? [{ id: "reader", text: "Name a reader" }] : [];
				const own = {
					target: { kind: "ask" as const, id: "own" },
					added: true as const,
					value: "Say why",
				};
				return {
					...ps,
					triage: {
						...triage,
						analysis: {
							...analysis,
							asks,
							...(i === 0
								? {}
								: {
										previousAsks: [
											{
												ask: "reader",
												status: "answered" as const,
												why: "Named",
												sources: [{ description: "two appends" }],
											},
											{
												ask: "own",
												status: "open" as const,
												why: "",
												sources: [],
											},
										],
									}),
						},
						...(i === 0
							? { edits: [...edits, own], path: "send-back" as const }
							: {}),
					},
				};
			}),
		}),
		{ pr },
	);
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await page.goto(s.url);
	const banner = presetBanner(page);
	const since = sinceSentBack(page);
	const asSent = async () => {
		await expect(since.getByRole("listitem")).toHaveCount(2, GIT_WAIT);
		const row = (text: string) =>
			since.getByRole("listitem").filter({ hasText: text });
		await expect(row("Name a reader").getByRole("img")).toHaveAccessibleName(
			"Answered",
		);
		await expect(row("Say why").getByRole("img")).toHaveAccessibleName(
			"Still open",
		);
		// Nothing was posted: there is no review to open.
		await expect(since.getByRole("link")).toHaveCount(0);
		await expect(banner).not.toContainText("didn't apply");
	};
	await asSent();
	await tile(page, "Blast radius").click();
	await details(page, "Blast radius").getByText("5", { exact: true }).click();
	await expect(banner).toContainText("· changed");
	const before = page.url();
	await banner.getByRole("button", { name: "Reset to preset" }).click();
	await page
		.getByTestId("preset-reset-confirm")
		.getByRole("button", { name: "Reset" })
		.click();
	await expect(page).not.toHaveURL(before, GIT_WAIT);
	await expect(banner).not.toContainText("changed", GIT_WAIT);
	await asSent();
});

test("while a preset's triage is applied: the loading state, never not yet triaged (CAR-604)", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(triaged(), { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	await holdPreset(sharedCrb, true);
	const opened = startCrb();
	const served = await sharedCrb.start();
	await page.goto(new URL(`/pr/${p.ownerRepo}/${p.number}`, served.url).href);
	await expectLoadingThen({
		loading: page.getByText("Applying preset"),
		empty: [notTriaged(page), overviewPage(page)],
		release: () => holdPreset(sharedCrb, false),
		result: summary(page),
		timeout: 30_000,
	});
	await expect(notTriaged(page)).toHaveCount(0);
	await opened;
});

test("a triage whose source isn't there is named on the banner, and only it is lost (CAR-604)", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const { p } = await buildPresetCase(triaged([{ file: "gone.txt" }]), { pr });
	await allowPresets(sharedCrb, [p.ownerRepo]);
	const s = await startCrb();
	await page.goto(s.url);
	const chip = presetBanner(page).getByTestId("preset-dropped");
	await expect(chip).toContainText("2 triages didn't apply", GIT_WAIT);
	await expect(notTriaged(page)).toBeVisible();
	await chip.click();
	await expect(page.getByRole("tooltip")).toContainText(
		'PS1 triage (value 1: source 2: no file "gone.txt" in the diff or at the head)',
	);
	// A Reset looks its sources up again.
	await expect(
		presetBanner(page).getByRole("button", { name: "Reset to preset" }),
	).toBeVisible();
	await openFiles(page, s.url, "Lines");
	await expect(dot(page, "ps2")).toBeVisible(GIT_WAIT);
});
