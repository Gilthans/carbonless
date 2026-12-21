import type { Locator, Page } from "@playwright/test";
import {
	release,
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import {
	fileSection,
	openFiles,
	progress,
	tapFilesButton,
	withTree,
} from "./files-ui";
import {
	expect,
	expectLoadingThen,
	type Pr,
	type PrOptions,
	reviewPage,
	test,
} from "./fixtures";

const core = Array.from({ length: 78 }, (_, i) => `core ${i + 1}`);
const util = Array.from({ length: 10 }, (_, i) => `util ${i + 1}`);
const text = (lines: string[]) => `${lines.join("\n")}\n`;

/**
 * Two PR commits. The first changes src/core.ts: old line 5 becomes new 5–6
 * and old 15 becomes new 16 (two hunks, a 3-line gap between them, a long
 * unchanged tail). The second (the head) changes src/util.ts.
 */
const fixture: PrOptions = {
	base: { "src/core.ts": text(core), "src/util.ts": text(util) },
	files: [
		{
			message: "core",
			binary: { "src/zz.bin": new Uint8Array([0, 1, 2, 0, 3]) },
			files: {
				"src/core.ts": text(
					core.flatMap((line, i) =>
						i === 4
							? ["core 5 a", "core 5 b"]
							: i === 14
								? ["core 15 changed"]
								: [line],
					),
				),
			},
		},
		{
			message: "util",
			files: {
				"src/util.ts": text(
					util.map((l, i) => (i === 2 ? "util 3 changed" : l)),
				),
			},
		},
	],
};

const CORE = "src/core.ts";
const BIN = "src/zz.bin";
const UTIL = "src/util.ts";

/**
 * The threads, on the head unless said: the viewer's turn on new 16; a
 * range over new 5–6; LEFT on the deleted old 15; a resolved one on new 8;
 * one in the collapsed tail (new 40) and a LEFT one there (old 50); a file
 * comment on util.ts; one whose line isn't in the file; one on a line of the
 * binary src/zz.bin; and one on the older commit's line 9 (placed on the
 * head's line 9 once the placements are in: core.ts is the same there).
 */
function threads(head: string, older: string) {
	const on = (commit: string) => ({ commit, diffHunk: "" });
	return [
		reviewThread({ path: CORE, line: 16, subjectType: "LINE" }, [
			threadComment({
				login: "Octo_Cat",
				text: "Why changed?",
				createdAt: "2026-01-04T09:00:00Z",
				...on(head),
			}),
			threadComment({
				login: "octo-author",
				text: "Clearer name",
				createdAt: "2026-01-04T10:00:00Z",
			}),
		]),
		reviewThread(
			{
				path: CORE,
				line: 6,
				originalStartLine: 5,
				startDiffSide: "RIGHT",
				subjectType: "LINE",
			},
			[threadComment({ login: "rev1", text: "Split in two?", ...on(head) })],
		),
		reviewThread(
			{ path: CORE, line: 15, diffSide: "LEFT", subjectType: "LINE" },
			[threadComment({ login: "rev2", text: "Gone for good?", ...on(head) })],
		),
		reviewThread(
			{ path: CORE, line: 8, isResolved: true, subjectType: "LINE" },
			[
				threadComment({ login: "rev2", text: "Rename", ...on(head) }),
				threadComment({ login: "octo-author", text: "Renamed" }),
			],
		),
		reviewThread({ path: CORE, line: 40, subjectType: "LINE" }, [
			threadComment({ login: "rev1", text: "Far down here", ...on(head) }),
		]),
		reviewThread({ path: UTIL, line: null, subjectType: "FILE" }, [
			threadComment({ login: "rev1", text: "Whole file note", ...on(head) }),
		]),
		reviewThread({ path: CORE, line: 500, subjectType: "LINE" }, [
			threadComment({ login: "rev1", text: "Past the end", ...on(head) }),
		]),
		reviewThread({ path: CORE, line: 9, subjectType: "LINE" }, [
			threadComment({ login: "rev3", text: "From before", ...on(older) }),
		]),
		reviewThread(
			{ path: CORE, line: 50, diffSide: "LEFT", subjectType: "LINE" },
			[threadComment({ login: "rev2", text: "Old fifty", ...on(head) })],
		),
		reviewThread({ path: BIN, line: 1, subjectType: "LINE" }, [
			threadComment({ login: "rev1", text: "On a binary", ...on(head) }),
		]),
	];
}

async function setup(
	pr: (opts?: PrOptions) => Promise<Pr>,
	scenario: Partial<Scenario> = {},
) {
	const p = await pr(fixture);
	const head = p.repo.shas.at(-1) ?? "";
	const older = p.repo.shas.at(-2) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = threads(head, older);
		Object.assign(s, scenario);
	});
	return p;
}

async function expand(page: Page, path: string, placed = true) {
	const section = fileSection(page, path);
	await section.getByRole("button", { name: "Expand file" }).click();
	// core.ts's thread past its end is listed under the header once the
	// placements are in: wait for them, so nothing moves under a test's
	// measurements afterwards.
	if (path === CORE && placed) {
		await expect(section.getByTestId("unplaced-threads")).toBeVisible();
	}
	return section;
}

const row = (section: Locator, side: "old" | "new", n: number) =>
	section.locator(`tr[data-testid="diff-line"][data-${side}-no="${n}"]`);
const bubbles = (scope: Locator) => scope.getByTestId("thread-bubble");

/** Opens every closed bubble in `scope`, one at a time (each open moves the rest). */
async function openAll(scope: Locator) {
	const closed = scope.locator(
		'[data-testid="thread-bubble"][aria-expanded="false"]',
	);
	// One may go as it opens (a gap's bubble moves to its row): try again,
	// for as long as a loaded machine needs rather than a number of clicks.
	await expect(async () => {
		if ((await closed.count()) > 0) await closed.first().click();
		await expect(closed).toHaveCount(0, { timeout: 1000 });
	}).toPass({ timeout: 30_000 });
}

test("bubble on the commented line with count, dot and resolved state", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, CORE);
	const mine = row(section, "new", 16).getByRole("button", {
		name: "2 comments on line 16, your turn",
	});
	await expect(mine).toBeVisible();
	await expect(mine).toHaveAttribute("aria-expanded", "false");
	await expect(mine.getByTestId("your-turn-dot")).toBeVisible();
	// A 40px target on touch; 40px wide and a row tall with a mouse.
	const box = await mine.boundingBox();
	expect(box?.height ?? 0).toBeGreaterThanOrEqual(isMobile ? 40 : 20);
	expect(box?.width ?? 0).toBeGreaterThanOrEqual(40);
	const resolved = row(section, "new", 8).getByRole("button", {
		name: "2 comments on line 8, resolved",
	});
	await expect(resolved).toBeVisible();
	await expect(resolved.locator("svg.octicon-check")).toHaveCount(1);
	// Named by its tooltip too.
	await mine.hover();
	await expect(page.locator('[role="tooltip"]:not([hidden])')).toHaveText(
		"2 comments on line 16, your turn",
	);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await mine.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/files-bubbles-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
});

test("multi-line range is highlighted, the bubble sits on its last line", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, CORE);
	for (const n of [5, 6]) {
		await expect(row(section, "new", n)).toHaveAttribute("data-commented", "");
	}
	await expect(row(section, "new", 4)).not.toHaveAttribute(
		"data-commented",
		"",
	);
	await expect(bubbles(row(section, "new", 5))).toHaveCount(0);
	await expect(
		row(section, "new", 6).getByRole("button", { name: "1 comment on line 6" }),
	).toBeVisible();
	// LEFT: the deleted old line 15 carries its own bubble.
	const deleted = section.locator(
		'tr[data-testid="diff-line"][data-old-no="15"]:not([data-new-no])',
	);
	await expect(deleted).toHaveAttribute("data-commented", "");
	await expect(
		deleted.getByRole("button", { name: "1 comment on old line 15" }),
	).toBeVisible();
	// The highlight is the accent tint over the cells.
	const shadow = await row(section, "new", 5)
		.locator("td")
		.last()
		.evaluate((el) => getComputedStyle(el).boxShadow);
	expect(shadow).toContain("inset");
});

test("opening the bubble shows every comment, closing keeps the scroll position", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, CORE);
	const bubble = row(section, "new", 16).getByRole("button", {
		name: "2 comments on line 16, your turn",
	});
	await bubble.click();
	await expect(bubble).toHaveAttribute("aria-expanded", "true");
	const thread = section.getByTestId("thread-row");
	await expect(thread).toHaveCount(1);
	const comments = thread.getByTestId("thread-comment");
	await expect(comments).toHaveCount(2);
	await expect(comments.nth(0)).toContainText("Octo_Cat");
	await expect(comments.nth(0)).toContainText("Why changed?");
	await expect(comments.nth(1)).toContainText("Clearer name");
	// Its header: the count and the dot.
	await expect(
		thread.getByRole("img", { name: "2 comments" }).first(),
	).toBeVisible();
	await expect(thread.getByRole("img", { name: "Your turn" })).toBeVisible();
	// The thread sits right under its line.
	const lineBox = await row(section, "new", 16).boundingBox();
	const threadBox = await thread.boundingBox();
	expect(
		Math.abs(
			(threadBox?.y ?? 0) - ((lineBox?.y ?? 0) + (lineBox?.height ?? 0)),
		),
	).toBeLessThanOrEqual(2);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await page.screenshot({
			path: `${shots}/files-thread-open-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	const before = await bubble.boundingBox();
	await bubble.click();
	await expect(thread).toHaveCount(0);
	await expect(bubble).toHaveAttribute("aria-expanded", "false");
	const after = await bubble.boundingBox();
	expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThanOrEqual(1);
});

test("a thread on an older commit shows on its traced line once placed", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, CORE);
	// core.ts's line 9 is the same on both commits: the older thread is
	// placed there, as it is, with no chip.
	const bubble = row(section, "new", 9).getByRole("button", {
		name: "1 comment on line 9",
	});
	await expect(bubble).toBeVisible();
	await bubble.click();
	const card = section
		.getByTestId("files-thread")
		.filter({ hasText: "From before" });
	await expect(card).toBeVisible();
	await expect(card.getByTestId("placement-changed")).toHaveCount(0);
	await expect(card.getByTestId("placement-fate")).toHaveCount(0);
});

test("a thread with no commit of its own sits on GitHub's line; an outdated one is listed under its file as outdated", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr);
	// GitHub gave no originalCommit: nothing to trace from but its line now.
	p.editScenario((s) => {
		// The test's own PR (the shared crb serve gives each test its number).
		const graph = s.prs[p.number]?.graphql;
		if (!graph?.reviewThreads) throw new Error("no PR threads in the scenario");
		graph.reviewThreads.push(
			reviewThread({ path: CORE, line: 7, subjectType: "LINE" }, [
				threadComment({ login: "rev3", text: "No commit here" }),
			]),
			reviewThread(
				{
					path: CORE,
					line: null,
					originalLine: 3,
					isOutdated: true,
					subjectType: "LINE",
				},
				[threadComment({ login: "rev3", text: "Outdated, no commit" })],
			),
		);
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	// expand waits for the placements (core.ts's unplaced list).
	const section = await expand(page, CORE);
	const bubble = row(section, "new", 7).getByRole("button", {
		name: "1 comment on line 7",
	});
	await expect(bubble).toBeVisible();
	const unplaced = section.getByTestId("unplaced-thread");
	await expect(unplaced.filter({ hasText: "No commit here" })).toHaveCount(0);
	const outdated = unplaced.filter({ hasText: "Outdated, no commit" });
	await expect(outdated).toHaveAttribute("data-fate", "outdated");
	await expect(outdated.getByTestId("unplaced-fate")).toHaveText(
		"GitHub marks the commented line outdated",
	);
	// Its agent handle at the row's bottom right (the Show more row's end),
	// clear of the opener above it, a finger's size.
	const handle = outdated.getByTestId("thread-agent-button");
	await expect(handle).toBeVisible();
	const h = await handle.boundingBox();
	const opener = await outdated.getByTestId("unplaced-opener").boundingBox();
	const rowBox = await outdated.boundingBox();
	if (!h || !opener || !rowBox) throw new Error("not laid out");
	expect(h.y).toBeGreaterThanOrEqual(opener.y + opener.height);
	expect(rowBox.x + rowBox.width - (h.x + h.width)).toBeLessThanOrEqual(12);
	expect(rowBox.y + rowBox.height - (h.y + h.height)).toBeLessThanOrEqual(12);
	expect(h.height).toBeGreaterThanOrEqual(40);
	expect(h.width).toBeGreaterThanOrEqual(40);
	await bubble.click();
	const card = section
		.getByTestId("files-thread")
		.filter({ hasText: "No commit here" });
	await expect(card).toBeVisible();
	await expect(card.getByTestId("placement-fate")).toHaveCount(0);
});

test("file comment opens from the file header into the file bubble; a line not in the diff is flagged there", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	// A closed file's header counts its threads; tapping opens the file
	// with its file comment opened.
	const util = fileSection(page, UTIL);
	const header = util.locator("header");
	const bubble = header.getByRole("button", { name: "1 comment in this file" });
	await expect(bubble).toBeVisible();
	await bubble.click();
	await expect(
		util.getByRole("button", { name: "Collapse file" }),
	).toBeVisible();
	await expect(
		util.getByTestId("file-threads").getByTestId("thread-comment"),
	).toContainText("Whole file note");
	await expect(
		util.getByRole("button", { name: "1 comment on this file" }),
	).toHaveAttribute("aria-expanded", "true");
	// The line past the file's end: listed under core.ts's header, never
	// placed (it can't be traced), its thread a tap away.
	const core = await expand(page, CORE);
	const past = core
		.getByTestId("unplaced-thread")
		.filter({ hasText: "Past the end" });
	await expect(past).toHaveAttribute("data-fate", "rewritten");
	await expect(past.getByTestId("unplaced-fate")).toHaveText(
		"Commented line has been rewritten since the review",
	);
	await expect(past.getByTestId("thread-body")).toContainText("Past the end");
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await core.locator("header").scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/files-file-bubble-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
});

test("a thread in a collapsed gap is reachable", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, CORE);
	await expect(row(section, "new", 40)).toHaveCount(0);
	const gap = section.getByTestId("gap-row").last();
	// The tail gap hides two: RIGHT new 40 and LEFT old 50 (new 51).
	const bubble = gap.getByRole("button", {
		name: "2 comments on hidden lines 20–79",
	});
	await expect(bubble).toBeVisible();
	// By keyboard: the threads open right under the row, its lines still
	// hidden, focus kept on the bubble.
	await bubble.focus();
	await page.keyboard.press("Enter");
	await expect(bubble).toHaveAttribute("aria-expanded", "true");
	const rows = section.getByTestId("thread-row");
	// One row under the gap row, both threads in it.
	await expect(rows).toHaveCount(1);
	await expect(rows.getByTestId("thread-comment")).toHaveCount(2);
	await expect(rows).toContainText("Far down here");
	await expect(rows).toContainText("Old fifty");
	await expect(row(section, "new", 40)).toHaveCount(0);
	await expect(bubble).toBeFocused();
	// The row's own button shows the lines, the threads open on them.
	const down = gap.getByRole("button", { name: "Load 20 lines below" });
	await down.click();
	await down.click();
	await expect(row(section, "new", 40)).toBeVisible();
	await expect(row(section, "new", 40)).toHaveAttribute("data-commented", "");
	await expect(
		row(section, "new", 40).getByRole("button", {
			name: "1 comment on line 40",
		}),
	).toHaveAttribute("aria-expanded", "true");
	// The LEFT one, on old 50.
	const old50 = row(section, "old", 50);
	await expect(old50).toHaveAttribute("data-new-no", "51");
	await expect(
		old50.getByRole("button", { name: "1 comment on line 51" }),
	).toHaveAttribute("aria-expanded", "true");
	await expect(
		rows.filter({ hasText: "Far down here" }).getByTestId("thread-comment"),
	).toHaveCount(1);
	await expect(
		rows.filter({ hasText: "Old fifty" }).getByTestId("thread-comment"),
	).toHaveCount(1);
	// The gap lines that stay hidden are still counted, with no "0 hidden".
	await expect(section).toContainText("20 hidden lines");
	await expect(section).not.toContainText(/(^|\D)0 hidden lines/);
});

test("opening a thread doesn't change review progress", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	const writes: string[] = [];
	page.on("request", (r) => {
		if (r.method() !== "GET") writes.push(`${r.method()} ${r.url()}`);
	});
	await openFiles(page, s.url);
	const bar = progress(page);
	await expect(bar).toHaveAttribute("aria-valuenow", "0");
	const section = await expand(page, CORE);
	await openAll(section);
	await expect(section.getByTestId("thread-row").first()).toBeVisible();
	await expect(section.getByTestId("thread-comment").first()).toBeVisible();
	await expect(bar).toHaveAttribute("aria-valuenow", "0");
	await expect(
		section.getByRole("checkbox", { name: "Mark cluster reviewed" }).first(),
	).not.toBeChecked();
	expect(writes).toEqual([]);
});

test("threads show when /files is the first page", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	// A deep link to the line: the Overview never loads first.
	await page.goto(
		reviewPage(s.url, "files", `?path=${encodeURIComponent(CORE)}&line=16`),
	);
	const section = fileSection(page, CORE);
	await expect(
		row(section, "new", 16).getByRole("button", {
			name: "2 comments on line 16, your turn",
		}),
	).toBeVisible();
});

test("threads loading: spinners in the bar and on the file, never no comments", async ({
	page,
	pr,
	startCrb,
}) => {
	// The threads' summaries wait until the test lets them go.
	const p = await setup(pr, { hold: ["threads"] });
	const s = await startCrb();
	await openFiles(page, s.url);
	const bar = page.locator("[data-page-bar]");
	const core = await expand(page, CORE, false);
	const util = fileSection(page, UTIL);
	// The open file's bubble spins rather than offering a first comment.
	await expectLoadingThen({
		loading: core.getByRole("button", { name: "Loading comments" }),
		empty: [core.getByRole("button", { name: "Comment on file" })],
		release: async () => {
			// The bar says so too, and a closed file has no count yet.
			await expect(
				bar.getByRole("status", { name: "Loading comments" }),
			).toBeVisible();
			await expect(util.getByTestId("thread-bubble")).toHaveCount(0);
			// And the tree, whose files have no dots yet.
			await withTree(page, async (tree) => {
				await expect(
					tree.getByRole("status", { name: "Loading comments" }),
				).toBeVisible();
				await expect(tree).toHaveAttribute("aria-busy", "true");
			});
			release(p.scenarioPath, "threads");
		},
		result: core.getByRole("button", {
			name: "2 comments on line 16, your turn",
		}),
	});
	await expect(
		bar.getByRole("status", { name: "Loading comments" }),
	).toHaveCount(0);
	await expect(
		util.getByRole("button", { name: "1 comment in this file" }),
	).toBeVisible();
	await expect(
		core.getByRole("button", { name: /^Comment on file|on this file/ }),
	).toBeVisible();
	await withTree(page, async (tree) => {
		await expect(
			tree.getByRole("status", { name: "Loading comments" }),
		).toHaveCount(0);
		await expect(tree).not.toHaveAttribute("aria-busy");
	});
});

test("threads loading: the spinners move nothing in the bar, the tree or the files", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	// Owner, 2026-11-02: "Make sure spinners appear somewhere static so the
	// UI doesn't jitter".
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const p = await setup(pr, { hold: ["threads"] });
	const s = await startCrb();
	await openFiles(page, s.url);
	const bar = page.locator("[data-page-bar]");
	const spinner = bar.getByRole("status", { name: "Loading comments" });
	await expect(spinner).toBeVisible();
	// The open file grows by its threads (content, not a spinner): its top
	// stays.
	const targets = [bar, bar.getByRole("progressbar"), fileSection(page, CORE)];
	const where = async () =>
		(await Promise.all(targets.map((t) => t.boundingBox()))).map((b, i) =>
			i === 2 ? { x: b?.x, y: b?.y, width: b?.width } : b,
		);
	const before = await where();
	let treeBefore: unknown;
	await withTree(page, async (tree) => {
		await expect(
			tree.getByRole("status", { name: "Loading comments" }),
		).toBeVisible();
		treeBefore = await tree.getByRole("button").first().boundingBox();
	});
	release(p.scenarioPath, "threads");
	await expect(spinner).toHaveCount(0);
	expect(await where()).toEqual(before);
	await withTree(page, async (tree) => {
		await expect(tree).not.toHaveAttribute("aria-busy");
		expect(await tree.getByRole("button").first().boundingBox()).toEqual(
			treeBefore,
		);
	});
});

test("threads loading: the tree's spinner never takes a tap from the files under it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const p = await setup(pr, { hold: ["threads"] });
	const s = await startCrb();
	await openFiles(page, s.url);
	if (isMobile) await tapFilesButton(page);
	const tree = page.getByTestId("file-tree");
	const pill = tree.getByRole("status", { name: "Loading comments" });
	await expect(pill).toBeVisible();
	const at = await pill.boundingBox();
	const file = tree.getByRole("button", { name: /core\.ts/ });
	const box = await file.boundingBox();
	if (!at || !box) throw new Error("no boxes");
	// What a tap at the pill's middle lands on: never the pill.
	const hit = await page.evaluate(
		([x, y]) => {
			const el = document.elementFromPoint(x as number, y as number);
			return el?.closest("[role=status]") ? "pill" : "below";
		},
		[at.x + at.width / 2, at.y + at.height / 2],
	);
	expect(hit).toBe("below");
	// The first file's right end, as high as the pill reaches: it opens.
	await page.mouse.click(
		at.x + at.width / 2,
		Math.max(box.y + 2, Math.min(at.y + at.height - 2, box.y + box.height - 2)),
	);
	await expect(
		fileSection(page, CORE).getByTestId("diff-line").first(),
	).toBeVisible();
	release(p.scenarioPath, "threads");
});

test("slow comments: spinner, then comments", async ({
	page,
	pr,
	startCrb,
}) => {
	// The comments wait until the test lets them go, however slow the page.
	const p = await setup(pr, { hold: ["comments"] });
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, CORE);
	await row(section, "new", 6)
		.getByRole("button", { name: "1 comment on line 6" })
		.click();
	const thread = section.getByTestId("thread-row");
	await expect(
		thread.getByRole("status", { name: "Loading comments" }),
	).toBeVisible();
	release(p.scenarioPath, "comments");
	await expect(thread.getByTestId("thread-comment")).toHaveCount(1, {
		timeout: 15_000,
	});
	await expect(
		thread.getByRole("status", { name: "Loading comments" }),
	).toHaveCount(0);
});

test("the open file's comments are read first", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr, { commentsDelayMs: 1500 });
	const s = await startCrb();
	const asked: string[][] = [];
	page.on("request", (r) => {
		const url = new URL(r.url());
		if (url.pathname.endsWith("/comments")) {
			asked.push((url.searchParams.get("ids") ?? "").split(","));
		}
	});
	// The link lands once the artifacts are in: held until the first
	// comments read is out, that read can't know the open file from the
	// landing (CAR-566: on a slow machine the threads came in first).
	let releaseArtifacts = () => {};
	const artifactsHeld = new Promise<void>((resolve) => {
		releaseArtifacts = resolve;
	});
	await page.route(/\/api\/r\/[^/]+\/artifacts(\?.*)?$/, async (route) => {
		await artifactsHeld;
		await route.fallback();
	});
	// util.ts (file 1) is opened by the link; core.ts (file 0) comes after it.
	await page.goto(
		reviewPage(s.url, "files", `?path=${encodeURIComponent(UTIL)}&line=3`),
	);
	await expect.poll(() => asked.length).toBeGreaterThan(0);
	releaseArtifacts();
	const ids = asked.flat();
	// T<n>-5 is util.ts's file comment.
	expect(ids[0]).toBe(`T${p.number}-5`);
	await expect.poll(() => asked.flat()).toContain(`T${p.number}-0`);
	// The link still lands on util.ts.
	await expect(row(fileSection(page, UTIL), "new", 3)).toHaveAttribute(
		"data-landed",
	);
});

test("a commented range is marked on added rows too, unlike a landed line", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	// Land on new 9 (uncommented context): the landed look, for comparison.
	await page.goto(
		reviewPage(s.url, "files", `?path=${encodeURIComponent(CORE)}&line=9`),
	);
	const section = fileSection(page, CORE);
	await expect(row(section, "new", 9)).toHaveAttribute("data-landed");
	const look = (where: Locator, n: number) =>
		row(where, "new", n).evaluate((tr) => {
			const cells = [...tr.querySelectorAll("td")];
			const style = (td: Element | undefined) =>
				td ? getComputedStyle(td).boxShadow : "";
			return {
				number: style(cells.find((c) => c.dataset.testid === "new")),
				code: style(cells.at(-1)),
			};
		});
	// New 5 is added and commented; util.ts's new 3 is added, not commented.
	const commented = await look(section, 5);
	const landed = await look(section, 9);
	const util = await expand(page, UTIL);
	await expect(row(util, "new", 3)).toHaveClass(/bg-add/);
	const plain = await look(util, 3);
	expect(commented.number).not.toBe(plain.number);
	expect(commented.number).toContain("inset");
	// The accent stripe at the code's left edge.
	expect(commented.code).toMatch(/3px 0px 0px 0px inset/);
	expect(plain.code).not.toMatch(/ 3px 0px 0px 0px inset/);
	expect(landed.code).not.toMatch(/ 3px 0px 0px 0px inset/);
	expect(commented.number).not.toBe(landed.number);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		// One file open at a time: back to core.ts.
		await expand(page, CORE);
		await row(section, "new", 16)
			.getByRole("button", { name: "2 comments on line 16, your turn" })
			.click();
		await row(section, "new", 5).scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/files-thread-open-${test.info().project.name === "phone" ? "phone" : "desktop"}-fix1.png`,
		});
	}
});

test("a folded folder shows a yellow dot when a thread inside waits on you", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	// Threads loaded: core.ts's bubble says it's the viewer's turn.
	await expect(
		fileSection(page, CORE)
			.locator("header")
			.getByRole("button", { name: "9 comments in this file, your turn" }),
	).toBeVisible();
	await withTree(page, async (tree) => {
		const src = tree.locator('[data-folder="src"]');
		// Open: no folder dot; the file row has its own.
		await expect(src.getByTestId("tree-threads")).toHaveCount(0);
		await src.click();
		await expect(src).toHaveAttribute("aria-expanded", "false");
		await expect(src.getByTestId("tree-threads")).toBeVisible();
		await expect(src).toHaveAccessibleName(/, 1 thread waits on you/);
		// The folder row stays in the file rows' columns, inside the tree.
		const box = await src.boundingBox();
		const treeBox = await tree.boundingBox();
		expect(box).not.toBeNull();
		expect(treeBox).not.toBeNull();
		if (!box || !treeBox) return;
		expect(box.x + box.width).toBeLessThanOrEqual(
			treeBox.x + treeBox.width + 1,
		);
		await src.click();
		await expect(src.getByTestId("tree-threads")).toHaveCount(0);
		await expect(
			tree
				.getByRole("button", { name: /core\.ts/ })
				.getByTestId("tree-threads"),
		).toHaveText("10 comments in this file, your turn");
	});
});

test("a closed file counts its threads; a binary file's line thread is flagged before it opens", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(pr);
	const s = await startCrb();
	const hunkReads: string[] = [];
	page.on("request", (r) => {
		if (/\/api\/files\/\d+\/hunks/.test(r.url())) hunkReads.push(r.url());
	});
	await openFiles(page, s.url);
	// core.ts, closed: its 8 threads (10 comments, the older commit's
	// placed on the head too), the viewer's turn on one, and flagged: the
	// line past its end can't be placed. A binary file's line thread is
	// flagged too. No hunks are read for either.
	const core = fileSection(page, CORE);
	const count = core.locator("header").getByRole("button", {
		name: "10 comments in this file, your turn, line not in this diff",
	});
	await expect(count).toBeVisible();
	await expect(count.getByTestId("your-turn-dot")).toBeVisible();
	// The binary file: flagged though never opened.
	const bin = fileSection(page, BIN);
	await expect(
		bin.locator("header").getByRole("button", {
			name: "1 comment in this file, line not in this diff",
		}),
	).toBeVisible();
	await expect(bin.getByRole("button", { name: "Expand file" })).toBeVisible();
	// The tree says it too: a dot, named like the bubble.
	await withTree(page, async (tree) => {
		await expect(
			tree
				.getByRole("button", { name: /core\.ts/ })
				.getByTestId("tree-threads"),
		).toHaveText("10 comments in this file, your turn");
		await expect(
			tree
				.getByRole("button", { name: /util\.ts/ })
				.getByTestId("tree-threads"),
		).toHaveText("1 comment in this file");
	});
	// The dot's label shows on hover too (the row's tooltip).
	await withTree(page, async (tree) => {
		await tree
			.getByRole("button", { name: /core\.ts/ })
			.getByTestId("tree-threads")
			.hover();
		await expect(page.locator('[role="tooltip"]:not([hidden])')).toContainText(
			"10 comments in this file, your turn",
		);
		const shots = process.env.DESIGN_SHOTS;
		if (shots && !isMobile) {
			await page.screenshot({
				path: `${shots}/tree-tooltip-busy-desktop.png`,
			});
		}
	});
	// No file's hunks are read until it opens.
	expect(hunkReads).toEqual([]);
	// Tapping the count opens the file.
	await count.click();
	await expect(
		core.getByRole("button", { name: "Collapse file" }),
	).toBeVisible();
	await expect(row(core, "new", 16)).toBeVisible();
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await page.screenshot({
			path: `${shots}/files-bubbles-${isMobile ? "phone" : "desktop"}-fix1.png`,
		});
	}
});

test("an opened thread survives a Refresh", async ({ page, pr, startCrb }) => {
	const p = await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, CORE);
	await row(section, "new", 6)
		.getByRole("button", { name: "1 comment on line 6" })
		.click();
	const thread = section.getByTestId("thread-row");
	await expect(thread.getByTestId("thread-comment")).toHaveCount(1);
	// Every bubble and the thread stay while the new read comes, slowly.
	p.editScenario((sc) => {
		sc.threadsDelayMs = 2500;
	});
	await page.evaluate(() => {
		const w = window as unknown as { lost: boolean };
		w.lost = false;
		new MutationObserver(() => {
			if (!document.querySelector('[data-testid="thread-row"]')) w.lost = true;
		}).observe(document.body, { childList: true, subtree: true });
	});
	const asked = page.waitForResponse(
		(r) => /^\/api\/r\/[^/]+\/threads$/.test(new URL(r.url()).pathname),
		{ timeout: 20_000 },
	);
	await page.getByRole("button", { name: "Refresh" }).first().click();
	await asked;
	await expect(
		page.getByRole("button", { name: "Refresh" }).first(),
	).toBeEnabled({
		timeout: 20_000,
	});
	// Refresh is enabled once the answer is in: a frame later it is drawn.
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => done(null))),
	);
	expect(
		await page.evaluate(() => (window as unknown as { lost: boolean }).lost),
	).toBe(false);
	await expect(thread.getByTestId("thread-comment")).toHaveCount(1);
});

test("review threads that couldn't be read are flagged, not shown as none", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/50\d|Failed to load resource/);
	await setup(pr, { failGraphql: "reviewThreads" });
	const s = await startCrb();
	await openFiles(page, s.url);
	await expect(page.getByTestId("threads-failed")).toBeVisible({
		timeout: 20_000,
	});
	await expect(
		page.getByTestId("threads-failed").getByRole("img", {
			name: /^Review threads couldn't be read/,
		}),
	).toBeVisible();
});

test("review threads GitHub keeps failing with a 5xx say GitHub is unavailable, not logged out (CAR-547)", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/50\d|Failed to load resource/);
	await setup(pr, {
		unavailable: { match: "reviewThreads", times: "always" },
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const failed = page.getByTestId("threads-failed").getByRole("img", {
		name: /^Review threads couldn't be read/,
	});
	// As the failGraphql test above: the open's clone and fetch come first,
	// then the threads' read fails twice (a try and its retry).
	await expect(failed).toBeVisible({ timeout: 20_000 });
	await expect(failed).toHaveAccessibleName(
		/GitHub is unavailable \(HTTP 504\)/,
	);
	await expect(failed).not.toHaveAccessibleName(/logged in/);
});

test("a thread on a file's last line opens below its no-newline marker", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({
		base: { "src/end.ts": "a\nb\nc" },
		files: [{ message: "end", files: { "src/end.ts": "a\nb\nc changed" } }],
	});
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "src/end.ts", line: 3, subjectType: "LINE" }, [
				threadComment({ login: "rev1", text: "Add a newline", commit: head }),
			]),
		];
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, "src/end.ts");
	await row(section, "new", 3)
		.getByRole("button", { name: "1 comment on line 3" })
		.click();
	const after = await row(section, "new", 3).evaluate((tr) => {
		const next = tr.nextElementSibling;
		return [
			next?.textContent ?? "",
			next?.nextElementSibling?.getAttribute("data-testid"),
		];
	});
	expect(after[0]).toContain("No newline at end of file");
	expect(after[1]).toBe("thread-row");
});

test("a thread deep in a large gap opens without loading its lines", async ({
	page,
	pr,
	startCrb,
}) => {
	const big = Array.from({ length: 900 }, (_, i) => `big ${i + 1}`);
	const p = await pr({
		base: { "src/big.ts": text(big) },
		files: [
			{
				message: "big",
				files: {
					"src/big.ts": text(
						big.map((l, i) => (i === 0 ? "big 1 changed" : l)),
					),
				},
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "src/big.ts", line: 450, subjectType: "LINE" }, [
				threadComment({ login: "rev1", text: "Deep down", commit: head }),
			]),
		];
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, "src/big.ts");
	await section
		.getByRole("button", { name: /^1 comment on hidden lines/ })
		.click();
	await expect(
		section.getByTestId("thread-row").getByTestId("thread-comment"),
	).toHaveText(/Deep down/);
	await expect(row(section, "new", 450)).toHaveCount(0);
	const gaps = section.getByTestId("gap-row");
	await expect(gaps).toHaveCount(1);
	await expect(gaps).toContainText("896 hidden lines");
});

test("comments of the file opened next go first", async ({
	page,
	pr,
	startCrb,
}) => {
	// Four files of 40 threads: the first two requests take 100 of them.
	const names = ["f1", "f2", "f3", "f4"].map((n) => `src/${n}.ts`);
	const lines = Array.from({ length: 50 }, (_, i) => `l ${i + 1}`);
	const p = await pr({
		base: Object.fromEntries(names.map((n) => [n, text(lines)])),
		files: [
			{
				message: "all",
				files: Object.fromEntries(
					names.map((n) => [
						n,
						text(lines.map((l, i) => (i === 0 ? `${l}!` : l))),
					]),
				),
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = names.flatMap((path) =>
			Array.from({ length: 40 }, (_, i) =>
				reviewThread({ path, line: 1 + (i % 4), subjectType: "LINE" }, [
					threadComment({ login: "rev1", text: `${path} ${i}`, commit: head }),
				]),
			),
		);
		// The first two stay out until f4 has opened.
		sc.hold = ["comments"];
	});
	const s = await startCrb();
	const asked: string[][] = [];
	page.on("request", (r) => {
		const url = new URL(r.url());
		if (url.pathname.endsWith("/comments")) {
			asked.push((url.searchParams.get("ids") ?? "").split(","));
		}
	});
	await openFiles(page, s.url);
	await expect.poll(() => asked.length).toBe(2);
	// f4 (threads 120–159) opens while the first two are out.
	const f4 = await expand(page, names[3] as string);
	// Its threads are on screen (so first in line) before the others answer.
	await expect(bubbles(f4).first()).toBeVisible();
	release(p.scenarioPath, "comments");
	await expect.poll(() => asked.length, { timeout: 20_000 }).toBeGreaterThan(2);
	const third = asked[2] ?? [];
	const index = (id: string) => Number(id.split("-")[1]);
	expect(index(third[0] ?? "")).toBeGreaterThanOrEqual(120);
});

test("an opened thread inside a cluster keeps its rail", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, CORE);
	// Old 15 is deleted, new 16 added: one cluster, the thread between them.
	const deleted = section.locator(
		'tr[data-testid="diff-line"][data-old-no="15"]:not([data-new-no])',
	);
	await deleted
		.getByRole("button", { name: "1 comment on old line 15" })
		.click();
	const thread = section.getByTestId("thread-row");
	await expect(thread.getByTestId("thread-comment")).toHaveCount(1);
	const rail = thread.getByTestId("thread-rail");
	await expect(rail).toBeVisible();
	await expect(rail).toHaveClass(/bg-unreviewed/);
});

test("below an opened thread the cluster's controls float again", async ({
	page,
	pr,
	startCrb,
}) => {
	const lines = Array.from({ length: 80 }, (_, i) => `x ${i + 1}`);
	const p = await pr({
		base: { "src/long.ts": text(lines) },
		files: [
			{
				message: "long",
				files: {
					"src/long.ts": text(
						lines.map((l, i) => (i >= 5 && i < 65 ? `${l} changed` : l)),
					),
				},
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "src/long.ts", line: 15, subjectType: "LINE" }, [
				threadComment({ login: "rev1", text: "Midway", commit: head }),
			]),
		];
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expand(page, "src/long.ts");
	await row(section, "new", 15)
		.getByRole("button", { name: "1 comment on line 15" })
		.click();
	await expect(section.getByTestId("thread-comment")).toHaveCount(1);
	// Scroll so new 50 (same cluster, below the thread) is just under the header.
	await row(section, "new", 50).evaluate((el) => {
		const header = el.closest("section")?.querySelector("header");
		const top = header?.getBoundingClientRect().bottom ?? 0;
		window.scrollBy(0, el.getBoundingClientRect().top - top - 5);
	});
	// Placement runs once a frame: let it catch up before reading it.
	await page.evaluate(
		() =>
			new Promise<void>((done) =>
				requestAnimationFrame(() => requestAnimationFrame(() => done())),
			),
	);
	expect(
		await section
			.locator("[data-sticky-controls]")
			.first()
			.getAttribute("data-stuck"),
	).toBe("fixed");
});
