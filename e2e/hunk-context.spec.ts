import type { Locator, Page } from "@playwright/test";
import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import {
	expectNoPageOverflow,
	fileAction,
	fileSection,
	openFiles,
	tapHeight,
} from "./files-ui";
import { expect, type Pr, type PrOptions, test } from "./fixtures";

const APP = "src/app.py";
// Long enough to be cut at 360px.
const FAREWELL =
	'def farewell(self, who, greeting="goodbye", times=1, loud=False):';
const text = (lines: string[]) => `${lines.join("\n")}\n`;
const body = (name: string, n: number) =>
	Array.from({ length: n }, (_, i) => `        ${name}_${i + 1} = ${i + 1}`);

/**
 * A class with two long methods: 1 import, 3 class, 4 def greet, 5–54 its
 * body, 56 def farewell, 57–96 its body. The PR changes lines 10, 66 and 86:
 * hunks 7–13 (in greet), 63–69 and 83–89 (in farewell). Hidden: 1–6 (↑),
 * 14–62 (49 lines: ↓ and ↑), 70–82 (13: ↕) and the tail 90–96 (↓).
 */
const base = [
	"import os",
	"",
	"class Greeter:",
	"    def greet(self, who):",
	...body("g", 50),
	"",
	`    ${FAREWELL}`,
	...body("f", 40),
];
const changed = base.map((line, i) =>
	[10, 66, 86].includes(i + 1) ? `${line}  # changed` : line,
);
const fixture: PrOptions = {
	base: { [APP]: text(base) },
	files: [{ message: "Touch two methods", files: { [APP]: text(changed) } }],
};

async function setup(pr: (opts?: PrOptions) => Promise<Pr>, thread = false) {
	const p = await pr(fixture);
	if (thread) {
		const head = p.repo.shas.at(-1) ?? "";
		p.editScenario((s) => {
			const graph = s.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: APP, line: 60, subjectType: "LINE" }, [
					threadComment({ login: "rev1", text: "Hidden one", commit: head }),
				]),
			];
		});
	}
	return p;
}

/** A heading that will resolve `settled` when its scroll ends. */
type Settling = HTMLElement & { settled?: Promise<void> };

async function open(page: Page, url: string) {
	await openFiles(page, url);
	const section = fileSection(page, APP);
	await section.getByRole("button", { name: "Expand file" }).click();
	await expect(section.getByTestId("hunk-header")).toHaveCount(3);
	return section;
}

const line = (section: Locator, n: number) =>
	section.locator(`tr[data-testid="diff-line"][data-new-no="${n}"]`);
const gapRow = (section: Locator, hidden: string) =>
	section.getByTestId("gap-row").filter({ hasText: hidden });

test("a hunk's function shows once: on the hidden row right above it, else on its @@", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(pr);
	const s = await startCrb();
	const section = await open(page, s.url);
	const headers = section.getByTestId("hunk-header");
	const headings = section.getByTestId("hunk-heading");
	// Each hunk has hidden lines right above it: the heading is there.
	await expect(headings).toHaveCount(3);
	await expect(headers.getByTestId("hunk-heading")).toHaveCount(0);
	await expect(
		gapRow(section, "6 hidden lines").getByTestId("hunk-heading"),
	).toHaveText("def greet(self, who):");
	await expect(
		gapRow(section, "49 hidden lines").getByTestId("hunk-heading"),
	).toHaveText(FAREWELL);
	await expect(
		gapRow(section, "13 hidden lines").getByTestId("hunk-heading"),
	).toHaveText(FAREWELL);
	// The file's tail has no hunk below it.
	await expect(
		gapRow(section, "7 hidden lines").getByTestId("hunk-heading"),
	).toHaveCount(0);
	// The whole 13-line gap loaded: its row goes, the heading moves to @@.
	await gapRow(section, "13 hidden lines")
		.getByRole("button", { name: "Load all 13 lines" })
		.click();
	await expect(line(section, 82)).toBeVisible();
	await expect(headings).toHaveCount(3);
	await expect(headers.nth(2).getByTestId("hunk-heading")).toHaveText(FAREWELL);
	await expect(headers.getByTestId("hunk-heading")).toHaveCount(1);
	// Muted code, on screen.
	const heading = gapRow(section, "49 hidden lines").getByTestId(
		"hunk-heading",
	);
	await expect(heading).toHaveCSS("font-family", /mono/i);
	const box = await heading.boundingBox();
	const width = page.viewportSize()?.width ?? 0;
	expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
	await expectNoPageOverflow(page);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await headers.nth(0).scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/hunk-heading-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	if (isMobile) {
		// 360px: the heading is cut with an ellipsis, never wider.
		await page.setViewportSize({ width: 360, height: 780 });
		await expectNoPageOverflow(page);
		const cut = await heading.evaluate((el) => ({
			cut: el.scrollWidth > el.clientWidth,
			right: el.getBoundingClientRect().right,
		}));
		expect(cut).toEqual({ cut: true, right: expect.any(Number) });
		expect(cut.right).toBeLessThanOrEqual(360);
		if (shots) {
			await page.screenshot({ path: `${shots}/hunk-heading-360.png` });
		}
	}
});

test("since view: a hunk's function shows as on the full diff, named by the new side", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = fileSection(page, APP);
	await fileAction(section, "Mark remaining reviewed");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	// PS2 renames farewell (56) and changes a line in it (76): since PS1,
	// hunks 53–59 (in greet) and 73–79, its function only the new side names.
	const ADIEU = FAREWELL.replace("farewell", "adieu");
	p.moveHead({
		message: "PS2",
		files: {
			[APP]: text(
				changed.map((l, i) =>
					i + 1 === 56 ? `    ${ADIEU}` : i + 1 === 76 ? `${l}  # again` : l,
				),
			),
		},
	});
	await page.reload();
	// The head check's fetch and the new snapshot wait on git.
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(
		section
			.locator('[data-testid="since-chips"] [data-testid="kind-chip"]')
			.first(),
	).toBeVisible({ timeout: 30_000 });
	await section.getByRole("button", { name: "Expand file" }).click();
	const headers = section.getByTestId("hunk-header");
	// The since view's hunks wait on the engine's answer (git): as above.
	await expect(headers).toHaveCount(2, { timeout: 30_000 });
	// On the hidden row right above each hunk, as on the full diff.
	await expect(
		gapRow(section, "52 hidden lines").getByTestId("hunk-heading"),
	).toHaveText("def greet(self, who):");
	await expect(
		gapRow(section, "13 hidden lines").getByTestId("hunk-heading"),
	).toHaveText(ADIEU);
	await expect(headers.getByTestId("hunk-heading")).toHaveCount(0);
	// The gap loaded: the heading moves to the hunk's @@.
	await gapRow(section, "13 hidden lines")
		.getByRole("button", { name: "Load all 13 lines" })
		.click();
	await expect(line(section, 72)).toBeVisible();
	await expect(headers.nth(1).getByTestId("hunk-heading")).toHaveText(ADIEU);
	await expectNoPageOverflow(page);
});

test("a click anywhere on a hidden-lines row loads its lines", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	const section = await open(page, s.url);
	// One arrow (↓): the tail.
	await expect(line(section, 96)).toHaveCount(0);
	const tail = gapRow(section, "7 hidden lines");
	await expect(tail).toHaveCSS("cursor", "pointer");
	await tail.getByText("7 hidden lines").click();
	await expect(line(section, 96)).toBeVisible();
	// ↕: the whole 13-line gap, from its blank far end.
	const both = gapRow(section, "13 hidden lines");
	const box = await both.boundingBox();
	if (!box) throw new Error("no row");
	await both.click({ position: { x: box.width - 30, y: box.height / 2 } });
	await expect(line(section, 70)).toBeVisible();
	await expect(line(section, 82)).toBeVisible();
	await expect(gapRow(section, "13 hidden lines")).toHaveCount(0);
});

test("two arrows stack: the row's top half loads ↓, its bottom half ↑, hover lights the arrow", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(pr);
	const s = await startCrb();
	const section = await open(page, s.url);
	const gap = gapRow(section, "49 hidden lines");
	const down = gap.getByRole("button", { name: "Load 20 lines below" });
	const up = gap.getByRole("button", { name: "Load 20 lines above" });
	const [d, u] = [await down.boundingBox(), await up.boundingBox()];
	// ↓ on top of ↑, on the left.
	expect((u?.y ?? 0) >= (d?.y ?? 0) + (d?.height ?? 0) - 1).toBe(true);
	expect(Math.abs((u?.x ?? 0) - (d?.x ?? 0))).toBeLessThan(2);
	const box = await gap.boundingBox();
	if (!box) throw new Error("no row");
	if (isMobile) {
		// Each half and each arrow is a 40px tap target.
		expect(box.height).toBeGreaterThanOrEqual(80);
		expect(await tapHeight(down)).toBeGreaterThanOrEqual(40);
		expect(await tapHeight(up)).toBeGreaterThanOrEqual(40);
	} else {
		const bg = (el: Locator) =>
			el.evaluate((n) => getComputedStyle(n).backgroundColor);
		const idle = await bg(down);
		await page.mouse.move(box.x + box.width - 40, box.y + 4);
		await expect(gap).toHaveAttribute("data-hot", "down");
		await expect.poll(() => bg(down)).not.toBe(idle);
		expect(await bg(up)).toBe(idle);
		await page.mouse.move(box.x + box.width - 40, box.y + box.height - 4);
		await expect(gap).toHaveAttribute("data-hot", "up");
		await expect.poll(() => bg(up)).not.toBe(idle);
		expect(await bg(down)).toBe(idle);
	}
	// Top half: lines 14–33 under the hunk above.
	await gap.click({ position: { x: box.width - 40, y: 4 } });
	await expect(line(section, 14)).toBeVisible();
	await expect(line(section, 33)).toBeVisible();
	await expect(line(section, 34)).toHaveCount(0);
	// The rest (34–62) keeps both arrows: its bottom half loads 43–62 over
	// the hunk below.
	const rest = gapRow(section, "29 hidden lines");
	const box2 = await rest.boundingBox();
	if (!box2) throw new Error("no row");
	await rest.click({ position: { x: box2.width - 40, y: box2.height - 4 } });
	await expect(line(section, 43)).toBeVisible();
	await expect(line(section, 62)).toBeVisible();
	await expect(line(section, 42)).toHaveCount(0);
	await expect(gapRow(section, "9 hidden lines")).toHaveCount(1);
});

test("a thread bubble on a hidden-lines row opens its thread only; the lines stay hidden", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr, true);
	const s = await startCrb();
	const section = await open(page, s.url);
	const gap = gapRow(section, "49 hidden lines");
	const bubble = gap.getByRole("button", { name: /^1 comment on hidden line/ });
	await bubble.click();
	await expect(section.getByText("Hidden one")).toBeVisible();
	await expect(bubble).toHaveAttribute("aria-expanded", "true");
	// The row stays as it was: no line loaded, the same 49 hidden.
	await expect(line(section, 60)).toHaveCount(0);
	await expect(gapRow(section, "49 hidden lines")).toHaveCount(1);
	// Closing it leaves the row as it was.
	await bubble.click();
	await expect(section.getByText("Hidden one")).toHaveCount(0);
	await expect(bubble).toHaveAttribute("aria-expanded", "false");
	await expect(line(section, 60)).toHaveCount(0);
	// By keyboard, the same.
	await bubble.focus();
	await page.keyboard.press("Enter");
	await expect(section.getByText("Hidden one")).toBeVisible();
	await expect(line(section, 60)).toHaveCount(0);
	await expect(gapRow(section, "49 hidden lines")).toHaveCount(1);
	// The row's own control still shows the lines, the thread open on 60.
	await gap.getByRole("button", { name: "Load 20 lines above" }).click();
	await expect(line(section, 60)).toBeVisible();
	await expect(
		line(section, 60).getByRole("button", { name: "1 comment on line 60" }),
	).toHaveAttribute("aria-expanded", "true");
	await expect(section.getByText("Hidden one")).toHaveCount(1);
});

test("on a phone a cut heading scrolls sideways in place, and only a tap loads", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(!isMobile, "touch only: the desktop has the tooltip");
	await setup(pr);
	const s = await startCrb();
	await page.setViewportSize({ width: 360, height: 780 });
	const section = await open(page, s.url);
	const lines = section.getByTestId("diff-line");
	const cdp = await page.context().newCDPSession(page);
	// The 13-line gap loaded: the third hunk's heading is on its @@ row.
	await gapRow(section, "13 hidden lines")
		.getByRole("button", { name: "Load all 13 lines" })
		.click();
	await expect(line(section, 82)).toBeVisible();
	const headings = [
		section.getByTestId("hunk-header").nth(2).getByTestId("hunk-heading"),
		gapRow(section, "49 hidden lines").getByTestId("hunk-heading"),
	];
	for (const heading of headings) {
		// Mid-screen: clear of the floating Files button at the bottom.
		await heading.evaluate((el) => el.scrollIntoView({ block: "center" }));
		const before = await lines.count();
		const size = await heading.evaluate((el) => ({
			scroll: el.scrollWidth,
			client: el.clientWidth,
			left: el.scrollLeft,
		}));
		expect(size.scroll).toBeGreaterThan(size.client);
		expect(size.left).toBe(0);
		const box = await heading.boundingBox();
		if (!box) throw new Error("no heading");
		// A finger dragging the heading to the left.
		const x = Math.round(box.x + box.width - 10);
		const y = Math.round(box.y + box.height / 2);
		const touch = (type: "touchStart" | "touchMove" | "touchEnd", at: number) =>
			cdp.send("Input.dispatchTouchEvent", {
				type,
				touchPoints: type === "touchEnd" ? [] : [{ x: at, y }],
			});
		// The drag ends in a fling: the heading coasts on after the finger
		// lifts, and a tap during it only stops it (Chrome, as on a phone):
		// no click. Wait for the scroll to end, by its event.
		await heading.evaluate((el) => {
			(el as Settling).settled = new Promise((done) =>
				el.addEventListener("scrollend", () => done(), { once: true }),
			);
		});
		await touch("touchStart", x);
		for (let dx = 10; dx <= 150; dx += 10) await touch("touchMove", x - dx);
		await touch("touchEnd", x - 150);
		await heading.evaluate((el) => (el as Settling).settled);
		expect(await heading.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
		expect(await lines.count()).toBe(before);
		// A load would come later: the hidden rows still count their lines,
		// none loading.
		await expect(gapRow(section, "49 hidden lines")).toHaveCount(1);
		await expect(
			section.getByRole("status", { name: "Loading lines" }),
		).toHaveCount(0);
		expect(await lines.count()).toBe(before);
		await expectNoPageOverflow(page);
	}
	// A tap on a heading is a tap on its row: on the 49-line gap's heading
	// (mid-row), just above the middle is the top half, ↓: lines 14–33.
	const gapHeading = gapRow(section, "49 hidden lines").getByTestId(
		"hunk-heading",
	);
	await gapHeading.evaluate((el) => el.scrollIntoView({ block: "center" }));
	const row = await gapRow(section, "49 hidden lines").boundingBox();
	const at = await gapHeading.boundingBox();
	if (!row || !at) throw new Error("no gap row");
	expect(at.y + 2).toBeLessThan(row.y + row.height / 2);
	await gapHeading.tap({ position: { x: 20, y: 2 } });
	await expect(line(section, 14)).toBeVisible();
	await expect(line(section, 33)).toBeVisible();
	await expect(line(section, 34)).toHaveCount(0);
	await expectNoPageOverflow(page);
});

// CAR-384: a long function name over a hunk whose code is wider than the
// screen, so the diff scrolls sideways. Lines 1 and 34 change: the hidden
// row between their hunks (5–30) is headed by the component (line 3), clear
// of the file bubble on the diff's first row.
const PAGE = "src/page.tsx";
const COMPONENT =
	"export default function OrganizationPageWithAVeryLongDescriptiveName({ organization, members, invitations }: Props) {";
const pageBase = [
	"import React from 'react';",
	"",
	COMPONENT,
	...Array.from({ length: 30 }, (_, i) => `  const v${i + 1} = ${i + 1};`),
	`  const wide = [${Array.from({ length: 40 }, (_, i) => `"item-${i + 1}"`).join(", ")}];`,
	...Array.from({ length: 10 }, (_, i) => `  const w${i + 1} = ${i + 1};`),
	"}",
];
const wideFixture: PrOptions = {
	base: { [PAGE]: text(pageBase) },
	files: [
		{
			message: "Touch the wide line",
			files: {
				[PAGE]: text(
					pageBase.map((l, i) =>
						[1, 34].includes(i + 1) ? `${l} // changed` : l,
					),
				),
			},
		},
	],
};

/** The wide PR, with a thread on hidden line 20 (a bubble on the row). */
async function widePr(pr: (opts?: PrOptions) => Promise<Pr>) {
	const p = await pr(wideFixture);
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: PAGE, line: 20, subjectType: "LINE" }, [
				threadComment({ login: "rev1", text: "Wide one", commit: head }),
			]),
		];
	});
	return p;
}

/** Narrow enough to cut the name: 360 on a phone, a narrow window else. */
const narrow = (page: Page, isMobile: boolean) =>
	page.setViewportSize({ width: isMobile ? 360 : 640, height: 780 });

/** Scrolls the diff around `row` all the way right; returns its box. */
async function scrollRight(section: Locator, row: Locator) {
	await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
	const scroller = diffScroller(section);
	const room = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
	expect(room).toBeGreaterThan(200);
	await scroller.evaluate((el) => {
		el.scrollLeft = el.scrollWidth;
	});
	await expect
		.poll(() => scroller.evaluate((el) => Math.round(el.scrollLeft)))
		.toBe(room);
	const view = await scroller.boundingBox();
	if (!view) throw new Error("no scroller");
	return view;
}

/** Each of `els` on screen inside the scroller `view`, never a blank band. */
async function expectInView(
	view: { x: number; width: number },
	els: Locator[],
) {
	for (const el of els) {
		const box = await el.boundingBox();
		if (!box) throw new Error("not shown");
		expect(box.x).toBeGreaterThanOrEqual(view.x);
		expect(box.x + box.width).toBeLessThanOrEqual(view.x + view.width + 1);
		expect(box.width).toBeGreaterThan(20);
	}
}

// git's heading (cut at 80 bytes, as GitHub shows it) is the heading's
// whole text, so its accessible name; on screen it is cut by the row.
const NAME = COMPONENT.slice(0, 80);

test("scrolled sideways, a hidden-lines row keeps its label and function name in view", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await widePr(pr);
	const s = await startCrb();
	await narrow(page, isMobile);
	await openFiles(page, s.url);
	const section = fileSection(page, PAGE);
	await section.getByRole("button", { name: "Expand file" }).click();
	const gap = gapRow(section, "hidden lines").first();
	const heading = gap.getByTestId("hunk-heading");
	await expect(heading).toHaveText(NAME);
	const bubble = gap.getByRole("button", { name: /^1 comment on hidden line/ });
	await expect(bubble).toBeVisible();
	const view = await scrollRight(section, gap);
	await expectInView(view, [
		gap.getByText(/\d+ hidden lines/),
		heading,
		bubble,
	]);
	// The name ends before the row's bubble, pinned at the right.
	const [h, b] = [await heading.boundingBox(), await bubble.boundingBox()];
	if (!h || !b) throw new Error("not shown");
	expect(h.x + h.width).toBeLessThanOrEqual(b.x);
	// Cut with an ellipsis; the whole name on hover (desktop).
	expect(await heading.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
		true,
	);
	if (!isMobile) {
		await heading.hover();
		// describe={false}: the tip is aria-hidden (the heading holds the text).
		await expect(
			page.locator("[role=tooltip]").filter({ hasText: NAME }),
		).toBeVisible();
	}
	await expectNoPageOverflow(page);
});

test("scrolled sideways, a hidden-lines row whose lines didn't load keeps the alert and Retry in view", async ({
	page,
	pr,
	startCrb,
	isMobile,
	expectConsoleError,
}) => {
	await pr(wideFixture);
	const s = await startCrb();
	await narrow(page, isMobile);
	expectConsoleError(/500/);
	await page.route("**/files/*/context?*", (route) =>
		route.fulfill({ status: 500, body: "nope" }),
	);
	await openFiles(page, s.url);
	const section = fileSection(page, PAGE);
	await section.getByRole("button", { name: "Expand file" }).click();
	// The 5–30 row: by place, as its text turns into the alert.
	const gap = section.getByTestId("gap-row").first();
	await expect(gap).toContainText("26 hidden lines");
	await gap.getByRole("button", { name: "Load 20 lines above" }).click();
	const alert = gap.getByRole("alert");
	await expect(alert).toBeVisible();
	const retry = alert.getByRole("button", { name: "Retry" });
	const view = await scrollRight(section, gap);
	await expectInView(view, [alert, retry]);
	await expectNoPageOverflow(page);
});

test("since view: scrolled sideways, a hidden-lines row keeps its label in view", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(wideFixture);
	const s = await startCrb();
	await narrow(page, isMobile);
	await openFiles(page, s.url);
	const section = fileSection(page, PAGE);
	await fileAction(section, "Mark remaining reviewed");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	// PS2 changes lines 1 and 34 again: the since view has both hunks.
	p.moveHead({
		message: "PS2",
		files: {
			[PAGE]: text(
				pageBase.map((l, i) =>
					[1, 34].includes(i + 1) ? `${l} // changed again` : l,
				),
			),
		},
	});
	await page.reload();
	// The head check's fetch and the new snapshot wait on git.
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(
		section
			.locator('[data-testid="since-chips"] [data-testid="kind-chip"]')
			.first(),
	).toBeVisible({ timeout: 30_000 });
	await section.getByRole("button", { name: "Expand file" }).click();
	const gap = gapRow(section, "hidden lines").first();
	const label = gap.getByText(/\d+ hidden lines/);
	await expect(label).toBeVisible();
	const view = await scrollRight(section, gap);
	await expectInView(view, [label]);
	await expectNoPageOverflow(page);
});

// CAR-558: only line 34 changes, so the diff opens on the hidden lines
// 1–30, headed by the component. Beside the centred file bubble the name
// had no room at 360px: on a phone the bubble takes a row of its own above.
test("on a phone, the first row's hidden lines show their function name, the file bubble on a row above", async ({
	page,
	pr,
	startCrb,
	isMobile,
	expectConsoleError,
}) => {
	test.skip(!isMobile, "the phone's 360px: the desktop has room");
	const p = await pr({
		base: { [PAGE]: text(pageBase) },
		files: [
			{
				message: "Touch the wide line",
				files: {
					[PAGE]: text(
						pageBase.map((l, i) => (i + 1 === 34 ? `${l} // changed` : l)),
					),
				},
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: PAGE, line: 20, subjectType: "LINE" }, [
				threadComment({ login: "rev1", text: "First row", commit: head }),
			]),
		];
	});
	const s = await startCrb();
	await page.setViewportSize({ width: 360, height: 780 });
	await openFiles(page, s.url);
	const section = fileSection(page, PAGE);
	await section.getByRole("button", { name: "Expand file" }).click();
	const gap = section.getByTestId("gap-row").first();
	await expect(gap).toContainText("30 hidden lines");
	const label = gap.getByText("30 hidden lines");
	const heading = gap.getByTestId("hunk-heading");
	// The whole name is its text, so its accessible name; cut on screen.
	await expect(heading).toHaveText(NAME);
	await expect(heading).toBeVisible();
	const fileBubble = section.getByRole("button", { name: "Comment on file" });
	const bubble = gap.getByRole("button", { name: /^1 comment on hidden line/ });
	await expect(fileBubble).toBeVisible();
	await expect(bubble).toBeVisible();
	await gap.evaluate((el) => el.scrollIntoView({ block: "center" }));
	const box = async (el: Locator) => {
		const b = await el.boundingBox();
		if (!b) throw new Error("not shown");
		return b;
	};
	const h = await box(heading);
	// Room for part of the name, cut with an ellipsis (55px here with the
	// row's comment and Resolve bubbles beside it; 0 before CAR-558).
	expect(h.width).toBeGreaterThan(40);
	expect(await heading.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
		true,
	);
	// On the label's line: the row doesn't grow.
	const l = await box(label);
	expect(Math.abs(h.y - l.y)).toBeLessThan(l.height);
	const arrows = await box(gap.locator("td").first());
	const r = await box(gap);
	expect(r.height).toBeLessThanOrEqual(arrows.height + 1);
	// The file bubble above the row, still centred on the diff.
	const f = await box(fileBubble);
	expect(f.y + f.height).toBeLessThanOrEqual(r.y + 1);
	const view = await box(diffScroller(section));
	expect(Math.abs(f.x + f.width / 2 - (view.x + view.width / 2))).toBeLessThan(
		4,
	);
	// Clear of the arrows on its left and of the row's bubble.
	expect(l.x).toBeGreaterThanOrEqual(arrows.x + arrows.width);
	for (const b of [await box(fileBubble), await box(bubble)]) {
		const apart =
			h.x + h.width <= b.x ||
			b.x + b.width <= h.x ||
			h.y + h.height <= b.y ||
			b.y + b.height <= h.y;
		expect(apart).toBe(true);
	}
	expect(await tapHeight(fileBubble)).toBeGreaterThanOrEqual(40);
	expect(await tapHeight(bubble)).toBeGreaterThanOrEqual(40);
	await expectNoPageOverflow(page);
	// The file bubble's row stays through a failed load, a partial one and
	// the last one: nothing under the finger moves (the table's top as the
	// mark, so a page scroll doesn't count).
	const table = section.locator("table").first();
	const at = async (el: Locator) => (await box(el)).y - (await box(table)).y;
	const [gapY, fileY] = [await at(gap), await at(fileBubble)];
	const still = async () => {
		expect(Math.abs((await at(fileBubble)) - fileY)).toBeLessThan(1);
		const g = await box(gap);
		expect(Math.abs((await at(gap)) - gapY)).toBeLessThan(1);
		const b = await box(fileBubble);
		expect(b.y + b.height).toBeLessThanOrEqual(g.y + 1);
	};
	expectConsoleError(/500/);
	await page.route("**/files/*/context?*", (route) =>
		route.fulfill({ status: 500, body: "nope" }),
	);
	await gap.getByRole("button", { name: "Load 20 lines above" }).tap();
	const alert = gap.getByRole("alert");
	await expect(alert).toBeVisible();
	await still();
	await page.unroute("**/files/*/context?*");
	await alert.getByRole("button", { name: "Retry" }).tap();
	await expect(line(section, 11)).toBeVisible();
	await expect(gap).toContainText("10 hidden lines");
	await still();
	await gap
		.getByRole("button", { name: /^Load / })
		.first()
		.tap();
	await expect(line(section, 1)).toBeVisible();
	await expect(section.getByTestId("gap-row")).toHaveCount(1);
	expect(Math.abs((await at(fileBubble)) - fileY)).toBeLessThan(1);
	const f2 = await box(fileBubble);
	expect(f2.y + f2.height).toBeLessThanOrEqual(
		(await box(line(section, 1))).y + 1,
	);
});

const diffScroller = (section: Locator) =>
	section.locator("div.overflow-x-auto:has(table)");
