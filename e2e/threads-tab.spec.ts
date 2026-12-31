import type { Locator, Page } from "@playwright/test";
import { DELETE_UNDO_MS, FADE_MS } from "../src/web/threads/threadWrites";
import { release, reviewThread, threadComment } from "../test/fake-gh/scenario";
import { fixture as agentFixture, ask, CALC, openFile, test } from "./agent-ui";
import {
	clicksReady,
	expectNoPageOverflow,
	fileAction,
	fileActionButton,
	fileSection,
	marksStored,
	openFiles,
	tapFilesButton,
} from "./files-ui";
import {
	expect,
	expectLoadingThen,
	installClock,
	type Pr,
	type PrOptions,
	reviewPage,
} from "./fixtures";

/**
 * The tree's Threads tab (owner, 2026-11-15): every conversation on the
 * PR in two regions, People (GitHub's review threads) and AI (the
 * reviewer's agent threads), newest activity first, resolved ones hidden
 * until Show resolved; a row goes to its thread. Desktop and phone (the
 * tree's sheet).
 */

const lines = (name: string) =>
	Array.from({ length: 8 }, (_, i) => `${name} ${i + 1}`);
const text = (l: string[]) => `${l.join("\n")}\n`;
const A = "a.ts";
const B = "src/deep/b.ts";

const fixture: PrOptions = {
	base: { [A]: text(lines("a")), [B]: text(lines("b")) },
	files: [
		{
			message: "change both",
			files: {
				[A]: text(
					lines("a").map((l, i) => (i === 1 || i === 4 ? `${l} changed` : l)),
				),
				[B]: text(lines("b").map((l, i) => (i === 2 ? `${l} changed` : l))),
			},
		},
	],
};

const narrow = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;

/** The tree's sidebar: the column on desktop, the sheet behind the Files button on a phone. */
async function sidebar(page: Page): Promise<Locator> {
	if (narrow(page)) {
		await tapFilesButton(page);
		const sheet = page.getByRole("dialog", { name: "Files" });
		await expect(sheet).toBeVisible();
		return sheet;
	}
	return page.locator("body");
}

const tabs = (scope: Locator) =>
	scope.getByRole("tablist", { name: "Sidebar" });
const region = (scope: Locator, name: string) =>
	scope.getByRole("region", { name, exact: true });
const rowNames = (r: Locator) => r.getByTestId("threads-row-name");

/**
 * The card is in view and its top below the sticky stack over it (the
 * Files bar, and its file's header when that is stuck), not under it.
 */
async function expectShown(card: Locator) {
	await expect(card).toBeInViewport();
	await expect
		.poll(() =>
			card.evaluate((el) => {
				const top = el.getBoundingClientRect().top;
				const bar = document.querySelector("[data-page-bar]");
				const header = el
					.closest("section[data-path]")
					?.querySelector(":scope > header");
				const stuck =
					header && getComputedStyle(header).position === "sticky"
						? header.getBoundingClientRect().bottom
						: 0;
				const stack = Math.max(bar?.getBoundingClientRect().bottom ?? 0, stuck);
				return top - stack;
			}),
		)
		.toBeGreaterThanOrEqual(-1);
}

test.describe("on GitHub's threads", () => {
	test("Threads tab: loads with a spinner, lists newest first, shows resolved on the toggle, folds, survives a reload, and a row jumps to its thread", async ({
		page,
		pr,
		startCrb,
	}) => {
		const p = await pr(fixture);
		const head = p.head();
		const on = { commit: head, diffHunk: "" };
		p.editScenario((s) => {
			const graph = s.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: A, line: 2, subjectType: "LINE" }, [
					threadComment({
						login: "rev2",
						text: "Older one",
						createdAt: "2026-01-04T10:00:00Z",
						...on,
					}),
				]),
				reviewThread({ path: B, line: 3, subjectType: "LINE" }, [
					threadComment({
						login: "rev1",
						text: "Why?",
						createdAt: "2026-01-04T09:00:00Z",
						...on,
					}),
					threadComment({
						login: "octo-author",
						text: "Because",
						createdAt: "2026-01-04T12:00:00Z",
					}),
				]),
				reviewThread(
					{ path: A, line: 5, subjectType: "LINE", isResolved: true },
					[
						threadComment({
							login: "rev1",
							text: "Done already",
							createdAt: "2026-01-04T13:00:00Z",
							...on,
						}),
					],
				),
			];
			s.hold = ["threads"];
		});
		const s = await startCrb();
		// The page's clock: a landing's highlight lasts until the test moves it.
		await installClock(page);
		await openFiles(page, s.url);
		let side = await sidebar(page);
		await tabs(side)
			.getByRole("tab", { name: /^Threads/ })
			.click();
		await expect(
			tabs(side).getByRole("tab", { name: /^Threads/ }),
		).toHaveAttribute("aria-selected", "true");
		const people = region(side, "People");
		// While GitHub's threads are held: a spinner, never 0 or no rows.
		await expectLoadingThen({
			loading: people.getByRole("status", { name: "Loading People" }),
			empty: [
				people.getByTestId("threads-count"),
				people.getByTestId("threads-row"),
			],
			release: async () => {
				await expect(people).toHaveAttribute("aria-busy", "true");
				await expect(
					tabs(side).getByRole("tab", { name: "Threads, loading" }),
				).toBeVisible();
				release(p.scenarioPath, "threads");
			},
			result: people.getByTestId("threads-row"),
		});
		// Newest activity first; the resolved one hidden.
		await expect(rowNames(people)).toHaveText(["b.ts:3", "a.ts:2"]);
		await expect(people.getByTestId("threads-count")).toHaveText("2");
		await expect(
			people.getByRole("button", {
				name: "src/deep/b.ts:3, last by octo-author",
			}),
		).toBeVisible();
		// Beneath it, what it's about: its first comment's start.
		await expect(
			people
				.getByTestId("threads-row")
				.first()
				.getByTestId("threads-row-blurb"),
		).toHaveText("Why?");
		await expect(region(side, "AI").getByTestId("threads-count")).toHaveText(
			"0",
		);
		await expect(
			tabs(side).getByRole("tab", { name: "Threads, 2 open" }),
		).toBeVisible();
		// A row is a 40px target on touch, one line on desktop.
		const box = await people.getByTestId("threads-row").first().boundingBox();
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(narrow(page) ? 40 : 18);
		await expectNoPageOverflow(page);

		// Show resolved: listed too, in its place by activity, muted.
		const toggle = side.getByRole("button", { name: "Show resolved" });
		await expect(toggle).toHaveAttribute("aria-pressed", "false");
		await toggle.click();
		await expect(toggle).toHaveAttribute("aria-pressed", "true");
		await expect(rowNames(people)).toHaveText(["a.ts:5", "b.ts:3", "a.ts:2"]);
		await expect(people.getByTestId("threads-row").first()).toHaveAttribute(
			"data-resolved",
			"true",
		);
		await expect(people.getByTestId("threads-count")).toHaveText("3");
		await toggle.click();
		await expect(rowNames(people)).toHaveText(["b.ts:3", "a.ts:2"]);

		// Fold People: its rows go, its count stays.
		const header = people.getByRole("button", { name: "People, 2" });
		await header.click();
		await expect(header).toHaveAttribute("aria-expanded", "false");
		await expect(people.getByTestId("threads-row")).toHaveCount(0);
		await expect(people.getByTestId("threads-count")).toHaveText("2");

		// A reload keeps the tab and the fold.
		await page.reload();
		side = await sidebar(page);
		await expect(
			tabs(side).getByRole("tab", { name: /^Threads/ }),
		).toHaveAttribute("aria-selected", "true");
		const again = region(side, "People");
		await expect(
			again.getByRole("button", { name: "People, 2" }),
		).toHaveAttribute("aria-expanded", "false");
		await again.getByRole("button", { name: "People, 2" }).click();

		// A row goes to its thread: the file opens, the line lands (the
		// sheet closes on a phone).
		const jump = again.getByRole("button", { name: /^src\/deep\/b\.ts:3/ });
		if (narrow(page)) {
			// On touch a tap on the row's date goes to the thread too (no
			// tooltip in the way).
			const date = again
				.getByTestId("threads-row")
				.filter({
					has: page.getByRole("button", { name: /^src\/deep\/b\.ts:3/ }),
				})
				.locator("time");
			const at = await date.boundingBox();
			if (!at) throw new Error("no date on the row");
			await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
		} else await jump.click();
		if (narrow(page)) {
			await expect(page.getByRole("dialog", { name: "Files" })).toBeHidden();
		}
		// Its card opens and is in view.
		const section = fileSection(page, B);
		const card = section
			.getByTestId("files-thread")
			.filter({ hasText: "Because" });
		await expectShown(card);
		await expect(
			section
				.locator('tr[data-testid="diff-line"][data-new-no="3"]')
				.getByRole("button", { name: /^2 comments on line 3/ }),
		).toHaveAttribute("aria-expanded", "true");
	});
});

test.describe("j and k on the Threads tab", () => {
	test("step through the rows as a click does, marked; not on the Files tab, nor while typing; listed in the help", async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		test.skip(isMobile, "keyboard shortcuts: desktop");
		const p = await pr(fixture);
		const on = { commit: p.head(), diffHunk: "" };
		p.editScenario((sc) => {
			const graph = sc.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: A, line: 2, subjectType: "LINE" }, [
					threadComment({
						login: "rev2",
						text: "Older one",
						createdAt: "2026-01-04T10:00:00Z",
						...on,
					}),
				]),
				reviewThread({ path: B, line: 3, subjectType: "LINE" }, [
					threadComment({
						login: "rev1",
						text: "Newer one",
						createdAt: "2026-01-04T12:00:00Z",
						...on,
					}),
				]),
			];
		});
		const s = await startCrb();
		await installClock(page);
		await openFiles(page, s.url);
		const side = page.locator("body");
		const threadsTab = tabs(side).getByRole("tab", { name: /^Threads/ });
		const filesTab = tabs(side).getByRole("tab", { name: /^Files/ });
		const people = region(side, "People");
		const rows = people.getByTestId("threads-row");
		const current = people.locator('button[aria-current="true"]');
		const card = (words: string) =>
			page.getByTestId("files-thread").filter({ hasText: words });

		// On the Files tab, j does nothing.
		await page.keyboard.press("j");
		await expect(card("Newer one")).toHaveCount(0);
		await threadsTab.click();
		await expect(rows).toHaveCount(2);
		await expect(current).toHaveCount(0);

		// j: the first row, as a click on it: its card open, in view.
		await page.keyboard.press("j");
		await expect(current).toHaveAccessibleName(/^src\/deep\/b\.ts:3/);
		await expect(current).toHaveCount(1);
		await expectShown(card("Newer one"));
		// j again: the next.
		await page.keyboard.press("j");
		await expect(current).toHaveAccessibleName(/^a\.ts:2/);
		await expectShown(card("Older one"));
		// At the end it stops.
		await page.keyboard.press("j");
		await expect(current).toHaveAccessibleName(/^a\.ts:2/);
		// k: back.
		await page.keyboard.press("k");
		await expect(current).toHaveAccessibleName(/^src\/deep\/b\.ts:3/);
		await expectShown(card("Newer one"));

		// Typing j in a reply box types it.
		const box = card("Newer one").getByRole("textbox", { name: "Reply" });
		await box.click();
		await box.pressSequentially("jk");
		await expect(box).toHaveValue("jk");
		await expect(current).toHaveAccessibleName(/^src\/deep\/b\.ts:3/);
		await box.fill("");
		await box.blur();

		// On the Files tab: nothing moves.
		await filesTab.click();
		await page.keyboard.press("j");
		await threadsTab.click();
		await expect(current).toHaveAccessibleName(/^src\/deep\/b\.ts:3/);

		// A click sets the current row too.
		await people.getByRole("button", { name: /^a\.ts:2/ }).click();
		await expect(current).toHaveAccessibleName(/^a\.ts:2/);
		await page.keyboard.press("k");
		await expect(current).toHaveAccessibleName(/^src\/deep\/b\.ts:3/);

		// In the help, under Files changed.
		await page.keyboard.press("Shift+Slash");
		const group = page
			.getByRole("dialog", { name: "Keyboard shortcuts" })
			.getByRole("region", { name: "Files changed" });
		await expect(
			group.getByRole("listitem").filter({ hasText: "Next conversation" }),
		).toContainText("j");
		await expect(
			group.getByRole("listitem").filter({ hasText: "Previous conversation" }),
		).toContainText("k");
	});
});

test.describe("the current row stays in view in the panel", () => {
	const MANY = "many.ts";
	const manyLines = Array.from({ length: 20 }, (_, i) => `m ${i + 1}`);
	const manyFixture: PrOptions = {
		base: { [MANY]: text(manyLines) },
		files: [
			{
				message: "change every line",
				files: { [MANY]: text(manyLines.map((l) => `${l} changed`)) },
			},
		],
	};
	/** 15 threads on lines 1–15, the higher the line the newer: line 15 lists first. */
	async function manyThreads(pr: (opts?: PrOptions) => Promise<Pr>) {
		const p = await pr(manyFixture);
		const on = { commit: p.head(), diffHunk: "" };
		p.editScenario((sc) => {
			const graph = sc.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = Array.from({ length: 15 }, (_, i) =>
				reviewThread({ path: MANY, line: i + 1, subjectType: "LINE" }, [
					threadComment({
						login: "rev1",
						text: `Note ${i + 1}`,
						createdAt: `2026-01-04T10:${String(i + 10).padStart(2, "0")}:00Z`,
						...on,
					}),
				]),
			);
		});
	}

	/**
	 * The panel's scroller: the tree's column (its aside) on desktop, the
	 * sheet's body on a phone.
	 */
	const SCROLLER = 'aside, dialog [class*="overflow-y-auto"]';

	/**
	 * How far the row is inside its scroller's view, under the sticky tabs
	 * bar: both ≥ 0 when in view; and the scroller's scrollTop.
	 */
	const placement = (row: Locator) =>
		row.evaluate((el, sel) => {
			const scroller = el.closest(sel);
			if (!scroller) throw new Error("no scroller");
			const box = scroller.getBoundingClientRect();
			const bar = el.closest('[role="tabpanel"]')?.previousElementSibling;
			const top = Math.max(box.top, bar?.getBoundingClientRect().bottom ?? 0);
			const r = el.getBoundingClientRect();
			return {
				top: Math.round(r.top - top),
				bottom: Math.round(box.bottom - r.bottom),
				scrollTop: scroller.scrollTop,
			};
		}, SCROLLER);
	const inView = async (row: Locator) => {
		await expect
			.poll(async () => {
				const p = await placement(row);
				return p.top >= -1 && p.bottom >= -1;
			})
			.toBe(true);
	};
	const scrollPanel = (row: Locator, to: "top" | "bottom") =>
		row.evaluate(
			(el, [sel, where]) => {
				const s = el.closest(sel);
				if (!s) throw new Error("no scroller");
				s.scrollTop = where === "top" ? 0 : s.scrollHeight;
			},
			[SCROLLER, to] as const,
		);

	test("j and k bring the row into view in the tree's column, below its tabs, without scrolling the page; so does showing resolved ones", async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		test.skip(isMobile, "keyboard shortcuts: desktop");
		await page.setViewportSize({ width: 1280, height: 520 });
		await manyThreads(pr);
		const s = await startCrb();
		await installClock(page);
		await openFiles(page, s.url);
		const side = page.locator("body");
		await tabs(side)
			.getByRole("tab", { name: /^Threads/ })
			.click();
		const rows = region(side, "People").getByTestId("threads-row");
		await expect(rows).toHaveCount(15);
		const first = rows.first();
		const last = rows.last();

		// Scrolled to the bottom, the first row is above; j shows it below the tabs.
		await scrollPanel(first, "bottom");
		expect((await placement(first)).top).toBeLessThan(0);
		await page.keyboard.press("j");
		await expect(first.locator('button[aria-current="true"]')).toHaveCount(1);
		await inView(first);

		// A fresh page (no current row): k goes to the last, scrolled into view.
		await page.reload();
		await expect(rows).toHaveCount(15);
		expect((await placement(last)).bottom).toBeLessThan(0);
		await page.keyboard.press("k");
		await expect(last.locator('button[aria-current="true"]')).toHaveCount(1);
		await inView(last);
		expect((await placement(last)).scrollTop).toBeGreaterThan(0);
		await expectShown(
			page.getByTestId("files-thread").filter({ hasText: "Note 1" }),
		);

		// Scrolled away, then resolved ones shown: back in view, the page still.
		await scrollPanel(last, "top");
		expect((await placement(last)).bottom).toBeLessThan(0);
		const y = await page.evaluate(() => window.scrollY);
		// Dispatched: a click would scroll the page to the toggle itself.
		await side
			.getByRole("button", { name: "Show resolved" })
			.dispatchEvent("click");
		await inView(last);
		expect(await page.evaluate(() => window.scrollY)).toBe(y);
	});

	test("on a phone, the sheet opening shows the current row", async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		test.skip(!isMobile, "the sheet: phone");
		await manyThreads(pr);
		const s = await startCrb();
		await installClock(page);
		await openFiles(page, s.url);
		let side = await sidebar(page);
		await tabs(side)
			.getByRole("tab", { name: /^Threads/ })
			.click();
		const rows = () => region(side, "People").getByTestId("threads-row");
		await expect(rows()).toHaveCount(15);
		// A tap on the last row makes it current (and closes the sheet).
		await rows().last().getByRole("button").first().click();
		await expect(page.getByRole("dialog", { name: "Files" })).toBeHidden();
		side = await sidebar(page);
		const last = rows().last();
		await expect(last.locator('button[aria-current="true"]')).toHaveCount(1);
		// Scrolled away and closed; opened again, it shows.
		await scrollPanel(last, "top");
		expect((await placement(last)).bottom).toBeLessThan(0);
		await page
			.getByRole("dialog", { name: "Files" })
			.getByRole("button", { name: "Close" })
			.click();
		await expect(page.getByRole("dialog", { name: "Files" })).toBeHidden();
		side = await sidebar(page);
		await inView(rows().last());
	});
});

test.describe("every kind of thread opens, in view", () => {
	const C = "c.ts";
	const KEEP = "keep.ts";
	const cLines = Array.from({ length: 40 }, (_, i) => `c ${i + 1}`);
	const kinds: PrOptions = {
		base: { [C]: text(cLines), [KEEP]: "keep\n" },
		files: [
			{
				message: "ends of c",
				files: {
					[C]: text(
						cLines.map((l, i) => (i === 1 || i === 37 ? `${l} changed` : l)),
					),
				},
			},
		],
	};

	/** Picks a People row by its name, from the sidebar (the sheet on a phone). */
	async function jump(page: Page, name: RegExp) {
		const side = await sidebar(page);
		const tab = tabs(side).getByRole("tab", { name: /^Threads/ });
		if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
		await region(side, "People").getByRole("button", { name }).click();
		if (narrow(page)) {
			await expect(page.getByRole("dialog", { name: "Files" })).toBeHidden();
		}
	}

	test("a thread in hidden lines, a file comment, a line past the end, one outside the comparison; the same row twice", async ({
		page,
		pr,
		startCrb,
	}) => {
		const p = await pr(kinds);
		const on = { commit: p.head(), diffHunk: "" };
		const said = (login: string, words: string, minute: number) =>
			threadComment({
				login,
				text: words,
				createdAt: `2026-01-04T10:${String(minute).padStart(2, "0")}:00Z`,
				...on,
			});
		p.editScenario((sc) => {
			const graph = sc.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: C, line: 20, subjectType: "LINE" }, [
					said("gapper", "Gap note", 1),
				]),
				reviewThread({ path: C, line: null, subjectType: "FILE" }, [
					said("filer", "File note", 2),
				]),
				reviewThread({ path: C, line: 500, subjectType: "LINE" }, [
					said("ender", "Past the end", 3),
				]),
				reviewThread({ path: KEEP, line: 1, subjectType: "LINE" }, [
					said("outsider", "Outside note", 4),
				]),
			];
		});
		const s = await startCrb();
		await installClock(page);
		await openFiles(page, s.url);
		const section = fileSection(page, C);
		const card = (words: string) =>
			page.getByTestId("files-thread").filter({ hasText: words });

		// In hidden lines: its run's bubble opens, the lines stay hidden,
		// no "isn't in this diff".
		await jump(page, /last by gapper/);
		await expectShown(card("Gap note"));
		await expect(section.getByTestId("landing-hint")).toHaveCount(0);

		// The same row again, scrolled away: in view again, still open.
		await page.evaluate(() => window.scrollTo(0, 0));
		await jump(page, /last by gapper/);
		await expectShown(card("Gap note"));
		await expect(
			section.getByRole("button", { name: /^1 comment on hidden line/ }),
		).toHaveAttribute("aria-expanded", "true");

		// A file comment: the file bubble's card.
		await jump(page, /last by filer/);
		await expectShown(card("File note"));

		// A line the tracer can't place in the file: its card under the
		// file's header, with its fate.
		await jump(page, /last by ender/);
		await expectShown(
			section
				.getByTestId("unplaced-thread")
				.filter({ hasText: "Past the end" }),
		);

		// Its file not in the comparison: its card after the files.
		await jump(page, /last by outsider/);
		await expectShown(
			page.getByTestId("unplaced-thread").filter({ hasText: "Outside note" }),
		);
	});

	test("a card asked for stays in view as the placements, answering as it lands, move the threads above it (CAR-239)", async ({
		page,
		pr,
		startCrb,
	}) => {
		const p = await pr(kinds);
		const on = { commit: p.head(), diffHunk: "" };
		p.editScenario((sc) => {
			const graph = sc.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: C, line: 20, subjectType: "LINE" }, [
					threadComment({
						login: "gapper",
						text: "Gap note",
						createdAt: "2026-01-04T10:00:00Z",
						...on,
					}),
				]),
				reviewThread({ path: C, line: 500, subjectType: "LINE" }, [
					threadComment({
						login: "ender",
						text: "Past the end",
						createdAt: "2026-01-04T10:03:00Z",
						...on,
					}),
				]),
				reviewThread({ path: C, line: null, subjectType: "FILE" }, [
					threadComment({
						login: "filer",
						text: "File note",
						createdAt: "2026-01-04T10:02:00Z",
						...on,
					}),
				]),
			];
		});
		// The placements held: until they answer, the thread past the end
		// waits in the file bubble, above the file comment's card.
		let answer = () => {};
		const held = new Promise<void>((resolve) => {
			answer = resolve;
		});
		await page.route("**/api/placements?*", async (route) => {
			await held;
			await route.continue();
		});
		const s = await startCrb();
		await installClock(page);
		await openFiles(page, s.url);
		const section = fileSection(page, C);
		const card = section
			.getByTestId("files-thread")
			.filter({ hasText: "File note" });
		// The page read further down first (a thread in the hidden lines),
		// so the file comment's card lands under the sticky stack with the
		// file bubble's other card above it, scrolled past.
		await jump(page, /last by gapper/);
		await expectShown(
			section.getByTestId("files-thread").filter({ hasText: "Gap note" }),
		);
		await jump(page, /last by filer/);
		// They answer as the card is taken and scrolled in: the thread past
		// the end (the newest, so above the card in the file bubble) leaves
		// the bubble for the list under the header. The page moved under
		// the card by as much and left it under the sticky stack, now and
		// then (CAR-239: CI, and 1 in 16 locally, on the phone).
		answer();
		await expect(
			section
				.getByTestId("unplaced-thread")
				.filter({ hasText: "Past the end" }),
		).toBeAttached();
		await expectShown(card);
	});
});

test.describe("on the reviewer's agent threads", () => {
	// Its own crb serve: the agent's config and its fake ACP env.
	test.use({ crbServer: "own" });

	test("an agent conversation is listed under AI, the agent last, and its row jumps to it", async ({
		page,
		pr,
		agentCrb,
	}) => {
		await pr(agentFixture);
		const s = await agentCrb();
		await installClock(page);
		const section = await openFile(page, s.url, CALC);
		const card = await ask(page, section, 3, "Why?");
		await expect(card).toHaveAttribute("aria-label", "Agent thread, answered");
		const side = await sidebar(page);
		await tabs(side)
			.getByRole("tab", { name: /^Threads/ })
			.click();
		const ai = region(side, "AI");
		await expect(ai.getByTestId("threads-count")).toHaveText("1");
		const row = ai.getByRole("button", {
			name: /^src\/calc\.ts:3, last by the agent/,
		});
		await expect(row).toBeVisible();
		await expect(row.locator('[data-speaker="ai"]')).toBeVisible();
		await expect(
			region(side, "People").getByTestId("threads-count"),
		).toHaveText("0");
		await expect(
			tabs(side).getByRole("tab", { name: "Threads, 1 open" }),
		).toBeVisible();
		// Its blurb: the question asked.
		await expect(ai.getByTestId("threads-row-blurb")).toHaveText("Why?");
		// Its card closed (its bubble), then the row: it opens, in view.
		if (narrow(page)) {
			await page
				.getByRole("dialog", { name: "Files" })
				.getByRole("button", { name: "Close" })
				.click();
		}
		const bubble = section
			.locator('tr[data-testid="diff-line"][data-new-no="3"]')
			.getByTestId("agent-bubble");
		await bubble.click();
		await expect(card).toHaveCount(0);
		await page.evaluate(() => window.scrollTo(0, 0));
		const again = await sidebar(page);
		await region(again, "AI")
			.getByRole("button", { name: /^src\/calc\.ts:3, last by the agent/ })
			.click();
		await expectShown(card);
		await expect(bubble).toHaveAttribute("aria-expanded", "true");
	});

	const THREAD_Q = "Is total right?";
	/** Lists one GitHub thread, by `login`, made on calc.ts's line 3 at `commit`. */
	function listThread(p: Pr, login: string, commit: string) {
		p.editScenario((sc) => {
			const graph = sc.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: CALC, line: 3, subjectType: "LINE" }, [
					threadComment({
						login,
						text: THREAD_Q,
						createdAt: "2026-01-02T09:00:00Z",
						commit,
						diffHunk:
							"@@ -1,3 +1,3 @@\n export const v1 = 1;\n export const v2 = 2;\n-export const v3 = 3;\n+export const total = v1 + v2;",
					}),
				]),
			];
		});
	}
	/** The PR with that thread, on its head. */
	async function withThread(
		pr: (opts?: PrOptions) => Promise<Pr>,
		login = "rev1",
	) {
		const p = await pr(agentFixture);
		listThread(p, login, p.head());
		return p;
	}
	const threadsOf = async (page: Page) => {
		const side = await sidebar(page);
		const tab = tabs(side).getByRole("tab", { name: /^Threads/ });
		if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
		return side;
	};

	test("a GitHub thread with an agent conversation is one row, under People; its agent line opens the thread with the conversation, the rest of it the thread (CAR-641)", async ({
		page,
		pr,
		agentCrb,
	}) => {
		// Agent turns and page moves: past 30 s on a loaded machine
		// (agent-open.spec.ts does the same).
		test.slow();
		if (narrow(page)) await page.setViewportSize({ width: 360, height: 780 });
		await withThread(pr);
		const s = await agentCrb();
		await installClock(page);
		const section = await openFile(page, s.url, CALC);
		const bubble = section
			.locator('tr[data-testid="diff-line"][data-new-no="3"]')
			.getByRole("button", { name: /^1 comment on line 3/ });
		await bubble.click();
		const thread = section.getByTestId("files-thread");
		await thread.getByTestId("thread-agent-button").click();
		const panel = thread.getByTestId("thread-agent-panel");
		await expect(panel).toHaveAttribute("data-open", "true");
		await thread.getByRole("textbox", { name: "Ask agent" }).fill("Sure?");
		await thread.getByRole("button", { name: "Send to agent" }).click();
		await expect(panel.getByTestId("agent-message-ai")).toHaveText("ok");
		// Both closed: the conversation, then the thread.
		await thread.getByTestId("thread-agent-button").click();
		await expect(panel).toHaveAttribute("data-open", "false");
		await bubble.click();
		await expect(thread).toHaveCount(0);
		await page.evaluate(() => window.scrollTo(0, 0));

		let side = await threadsOf(page);
		const people = region(side, "People");
		await expect(people.getByTestId("threads-row")).toHaveCount(1);
		await expect(people.getByTestId("threads-row-blurb")).toHaveText(THREAD_Q);
		await expect(region(side, "AI").getByTestId("threads-count")).toHaveText(
			"0",
		);
		await expect(
			tabs(side).getByRole("tab", { name: "Threads, 1 open" }),
		).toBeVisible();
		const main = people.getByRole("button", {
			name: "src/calc.ts:3, last by the agent",
		});
		const line = people.getByRole("button", {
			name: "Agent conversation: Sure?",
		});
		await expect(line).toHaveText("Sure?");
		// Apart, and on touch each a finger's height.
		const at = await main.boundingBox();
		const lineAt = await line.boundingBox();
		if (!at || !lineAt) throw new Error("not drawn");
		expect(lineAt.y).toBeGreaterThanOrEqual(at.y + at.height - 1);
		if (narrow(page)) {
			expect(at.height).toBeGreaterThanOrEqual(40);
			expect(lineAt.height).toBeGreaterThanOrEqual(40);
		}
		await expectNoPageOverflow(page);

		await line.click();
		await expectShown(thread);
		await expect(panel).toHaveAttribute("data-open", "true");

		// The conversation closed, the rest of the row: the thread alone.
		// (Past the 3 s in which a card that goes right after a jump is
		// asked for again: threadFocus's SETTLE_MS.)
		await page.clock.fastForward(3_000);
		await thread.getByTestId("thread-agent-button").click();
		await expect(panel).toHaveAttribute("data-open", "false");
		await bubble.click();
		await expect(thread).toHaveCount(0);
		side = await sidebar(page);
		await region(side, "People")
			.getByRole("button", { name: /^src\/calc\.ts:3/ })
			.click();
		await expectShown(thread);
		await expect(panel).toHaveAttribute("data-open", "false");
	});

	test("conversations the agent opened show its own words, not the request; while they load, the thread's row says so (CAR-641)", async ({
		page,
		pr,
		agentCrb,
	}) => {
		// Agent turns and page moves: past 30 s on a loaded machine
		// (agent-open.spec.ts does the same).
		test.slow();
		if (narrow(page)) await page.setViewportSize({ width: 360, height: 780 });
		await withThread(pr);
		const REQUEST = "Where else is a constant added?";
		const s = await agentCrb({
			scenario: {
				agent: { name: "Fake Agent", version: "9.9.9" },
				answers: [
					{
						match: "Where else",
						text: "Two more: {{cite:0}} and {{cite:1}}.",
						open: [
							{
								code: { path: CALC, startLine: 5, line: 6 },
								text: `> ${REQUEST}\n\nThis is such a case: v5 and v6.`,
							},
							{ ghThread: 0, text: "This thread is one too." },
						],
					},
				],
			},
		});
		// What is new stays new while the test looks.
		await page.route(/\/agent\/threads\/[^/]+\/seen$/, () => {});
		await installClock(page);
		const section = await openFile(page, s.url, CALC);
		const asked = await ask(page, section, 3, REQUEST);
		await expect(asked).toHaveAttribute("aria-label", "Agent thread, answered");

		// Loaded afresh, the agent's conversations held.
		let answer = () => {};
		const held = new Promise<void>((resolve) => {
			answer = resolve;
		});
		await page.route(/\/agent\/threads(\?.*)?$/, async (route) => {
			await held;
			await route.continue();
		});
		await page.reload();
		const side = await threadsOf(page);
		const people = region(side, "People");
		const row = people.getByTestId("threads-row");
		await expectLoadingThen({
			loading: people.getByRole("button", {
				name: "src/calc.ts:3, last by rev1, loading agent conversations",
			}),
			empty: [
				people.getByTestId("threads-count"),
				region(side, "AI").getByTestId("threads-count"),
			],
			release: async () => {
				await expect(row).toHaveAttribute("aria-busy", "true");
				await expect(
					tabs(side).getByRole("tab", { name: "Threads, loading" }),
				).toBeVisible();
				answer();
			},
			result: people.getByRole("button", {
				name: "Agent conversation: This thread is one too., new agent message",
			}),
		});
		await expect(row).toHaveCount(1);
		await expect(
			people.getByRole("button", {
				name: "src/calc.ts:3, last by the agent, new agent message",
			}),
		).toBeVisible();
		const ai = region(side, "AI");
		await expect(
			ai
				.getByTestId("threads-row")
				.filter({ hasText: "calc.ts:6" })
				.getByTestId("threads-row-blurb"),
		).toHaveText("This is such a case: v5 and v6.");
		await expect(ai.getByTestId("threads-row")).toHaveCount(2);
		await expectNoPageOverflow(page);
	});

	/** Asks the open thread's agent `text`, then closes the conversation. */
	async function askOn(thread: Locator, text: string) {
		const panel = thread.getByTestId("thread-agent-panel");
		await thread.getByTestId("thread-agent-button").click();
		await expect(panel).toHaveAttribute("data-open", "true");
		await thread.getByRole("textbox", { name: "Ask agent" }).fill(text);
		await thread.getByRole("button", { name: "Send to agent" }).click();
		await expect(panel.getByTestId("agent-message-ai")).toHaveText("ok");
		await thread.getByTestId("thread-agent-button").click();
		await expect(panel).toHaveAttribute("data-open", "false");
	}

	test("a thread deleted here: its conversation goes under AI at once, never in neither region, and opens on its line (CAR-641)", async ({
		page,
		pr,
		agentCrb,
	}) => {
		// An agent turn and a delete: past 30 s on a loaded machine.
		test.slow();
		const p = await withThread(pr, "Octo_Cat");
		const s = await agentCrb();
		await installClock(page);
		const section = await openFile(page, s.url, CALC);
		await section
			.locator('tr[data-testid="diff-line"][data-new-no="3"]')
			.getByRole("button", { name: /^1 comment on line 3/ })
			.click();
		const thread = section.getByTestId("files-thread");
		await askOn(thread, "Sure?");
		// The agent's threads held once the thread is gone: what shows until
		// they are read again.
		let answer = () => {};
		const held = new Promise<void>((resolve) => {
			answer = resolve;
		});
		await page.route(/\/agent\/threads(\?.*)?$/, async (route) => {
			await held;
			await route.continue();
		});
		await thread.getByRole("button", { name: "Delete" }).click();
		await page
			.getByRole("alertdialog", { name: "Delete this comment?" })
			.getByRole("button", { name: "Delete" })
			.click();
		await expect(thread.getByTestId("comment-deleted-row")).toBeVisible();
		await page.clock.fastForward(DELETE_UNDO_MS);
		await expect(thread).toHaveCount(0);
		expect(JSON.stringify(p.ghLog())).toMatch(/DELETE/);

		const side = await threadsOf(page);
		const ai = region(side, "AI");
		const row = ai.getByRole("button", {
			name: "src/calc.ts:3, last by the agent",
		});
		const once = async () => {
			await expect(row).toHaveCount(1);
			await expect(ai.getByTestId("threads-row-blurb")).toHaveText("Sure?");
			await expect(
				region(side, "People").getByTestId("threads-count"),
			).toHaveText("0");
			await expect(
				tabs(side).getByRole("tab", { name: "Threads, 1 open" }),
			).toBeVisible();
		};
		// Fading out, then dropped by the page, its agent's threads read
		// again (held), then in.
		await once();
		const asked = page.waitForRequest(/\/agent\/threads(\?.*)?$/);
		await page.clock.fastForward(FADE_MS);
		await asked;
		await once();
		const read = page.waitForResponse(/\/agent\/threads(\?.*)?$/);
		answer();
		await read;
		await once();
		// Back on its line: its own card.
		const own = section
			.getByTestId("agent-thread")
			.filter({ hasText: "Sure?" });
		await expect(
			section
				.locator('tr[data-testid="diff-line"][data-new-no="3"]')
				.getByTestId("agent-bubble"),
		).toHaveCount(1);
		await row.click();
		await expectShown(own);
	});

	test("one row in the since view and on an earlier patch set too, its agent line opening the conversation, one asked after that patch set as well (CAR-641)", async ({
		page,
		pr,
		agentCrb,
	}) => {
		// Two patch sets, an agent turn and three page loads.
		test.slow();
		// Two commits: the thread is on the first, so not on PS 1's head.
		const p = await pr({
			...agentFixture,
			files: [
				...(agentFixture.files ?? []),
				{ message: "more", files: { "src/more.ts": "export const m = 1;\n" } },
			],
		});
		const first = p.repo.shas.at(-2) ?? "";
		const list = () => listThread(p, "rev1", first);
		list();
		const s = await agentCrb();
		await installClock(page);
		await openFiles(page, s.url);
		const mark = async (path: string) => {
			const f = fileSection(page, path);
			await clicksReady(page, fileActionButton(f, "Mark remaining reviewed"));
			await fileAction(f, "Mark remaining reviewed");
		};
		// PS 1, then a push that leaves the thread's line alone.
		await mark("src/more.ts");
		await expect(
			fileActionButton(fileSection(page, "src/more.ts"), "Unmark reviewed"),
		).toBeVisible();
		await marksStored(page);
		const calc = Array.from({ length: 12 }, (_, i) =>
			i === 2
				? "export const total = v1 + v2;"
				: `export const v${i + 1} = ${i === 9 ? 100 : i + 1};`,
		);
		const head = p.moveHead({
			message: "push",
			files: { [CALC]: `${calc.join("\n")}\n` },
		});
		list();
		const thread = fileSection(page, CALC)
			.getByTestId("files-thread")
			.filter({ hasText: THREAD_Q });
		const panel = thread.getByTestId("thread-agent-panel");

		/** The Threads tab's one row; its agent line opens the conversation. */
		const mergedHere = async () => {
			const side = await threadsOf(page);
			const people = region(side, "People");
			await expect(people.getByTestId("threads-row")).toHaveCount(1);
			await expect(region(side, "AI").getByTestId("threads-count")).toHaveText(
				"0",
			);
			await people
				.getByRole("button", { name: "Agent conversation: Sure?" })
				.click();
			await expectShown(thread);
			await expect(panel).toHaveAttribute("data-open", "true");
		};

		// The since view: a mark starts PS 2, then the question.
		await page.goto(reviewPage(s.url, "files", `head=${head}&from=1`));
		await mark(CALC);
		await expect(page.getByTestId("ps-node-ps2")).toBeVisible({
			timeout: 30_000,
		});
		const side = await threadsOf(page);
		await region(side, "People")
			.getByRole("button", { name: /^src\/calc\.ts:3/ })
			.click();
		await expectShown(thread);
		await askOn(thread, "Sure?");
		await mergedHere();

		// PS 1, older than the question: its thread's card holds it there too.
		await page.goto(reviewPage(s.url, "files", "ps=1"));
		await mergedHere();
	});
});
