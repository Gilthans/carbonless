import type { Locator, Page } from "@playwright/test";
import { expect, reviewPage } from "./fixtures";

/** Files page helpers that work on desktop and phone layouts alike. */

/**
 * Moves the page's clock (installClock) past a landed row's highlight:
 * LANDED_MS, then its 1 s fade (DiffBody.tsx), counted from the page's next
 * idle callback. Two jumps: the first runs the idle callback, which starts
 * the highlight's timers; the second fires them. (One runFor would do it
 * too, but steps through every animation frame on the way.)
 */
export async function passLanding(page: Page) {
	await page.clock.fastForward(100);
	await page.clock.fastForward(2500 + 1000);
}

/**
 * Waits until every review state the page shows is stored. The page shows a
 * mark at once and saves it after; SyncNotices is up exactly while a change
 * waits for the server (StateSync's pending), and goes once the server's
 * answer, sent after its refs are written, arrives. Call it once the page
 * shows the change, so the change is queued. A read that must see the mark
 * (Home, the Overview, a reload) waits for it first: one made while the
 * save is under way finds the review as it was (CAR-361).
 */
export async function marksStored(page: Page) {
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
}

export const progress = (page: Page) =>
	page.getByRole("progressbar", { name: "Review progress" });

/** The page meter's flags, left to right: "reviewed", "todo" or "crossed-off". */
export const meterFlags = (page: Page) =>
	progress(page)
		.locator("[data-flag]")
		.evaluateAll((flags) => flags.map((f) => f.getAttribute("data-flag")));

export type UnitName = "Lines" | "Clusters" | "Files";

/** Opens the Files page and counts in `unit`. */
export async function openFiles(
	page: Page,
	url: string,
	unit: UnitName = "Clusters",
) {
	await page.goto(reviewPage(url, "files"));
	await expect(progress(page)).toBeVisible();
	await chooseUnit(page, unit);
}

export async function chooseUnit(page: Page, unit: UnitName) {
	// The radio itself is visually hidden: tap its label like a person would.
	await page
		.getByRole("group", { name: "Count progress in" })
		.getByText(unit, { exact: true })
		.click();
	await expect(
		page.getByRole("radio", { name: unit, exact: true }),
	).toBeChecked();
}

export const fileSection = (page: Page, path: string) =>
	page.getByRole("region", { name: path });

/**
 * The tree is in a sheet behind the Files button below the app's WIDE
 * breakpoint (768px). Decided by the viewport, not by whether the button
 * shows right now (it hides while a comment is being written), and the click
 * waits for it.
 */
const narrow = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;

/**
 * Taps the phone's floating Files button. It makes way while a card's
 * control (a composer's, a thread's) is under it (CAR-248): then, and only
 * then (`data-fab-hidden="card"`, checked, so a button hidden for any other
 * reason still fails), the page scrolls to its end, where the diff's
 * bottom room keeps every card clear of it. Tried again until the tap
 * lands: it can hide just after a look found it shown (a jump's scroll
 * settling a card under it). A try whose tap landed just as its timeout ran
 * out (a loaded machine) still opened the sheet: the next try sees it open
 * and stops, rather than tapping a button the sheet now covers (CAR-239).
 * Only after a tap of its own: a sheet an earlier step left open still fails.
 */
export async function tapFilesButton(page: Page) {
	const button = page.getByRole("button", { name: "Files", exact: true });
	const any = page.locator(
		'button[aria-label="Files"][aria-haspopup="dialog"]',
	);
	const sheet = page.getByRole("dialog", { name: "Files" });
	let tapped = false;
	await expect(async () => {
		if (tapped && (await sheet.isVisible())) return;
		const why = await any.getAttribute("data-fab-hidden", { timeout: 1000 });
		if (why !== null) {
			expect(why, "the Files button is hidden only by a card under it").toBe(
				"card",
			);
			await page.evaluate(() =>
				window.scrollTo(0, document.documentElement.scrollHeight),
			);
		}
		// Set before the tap: one that times out may still have landed.
		tapped = true;
		await button.click({ timeout: 1000 });
	}).toPass({ timeout: 10_000 });
}

/**
 * Runs `use` with the file tree: the sidebar on desktop, the sheet behind the
 * floating Files button on a phone (closed again afterwards).
 */
export async function withTree(
	page: Page,
	use: (tree: Locator) => Promise<void>,
) {
	const sheet = narrow(page);
	if (sheet) await tapFilesButton(page);
	const tree = page.getByTestId("file-tree");
	await expect(tree).toBeVisible();
	await use(tree);
	if (sheet) {
		await page
			.getByRole("dialog", { name: "Files" })
			.getByRole("button", { name: "Close" })
			.click();
		await expect(page.getByRole("dialog", { name: "Files" })).toBeHidden();
	}
}

/** Picks a file in the tree (from the sheet on a phone, which then closes). */
export async function pickInTree(page: Page, name: RegExp) {
	if (narrow(page)) await tapFilesButton(page);
	await page.getByTestId("file-tree").getByRole("button", { name }).click();
	await expect(page.getByRole("dialog", { name: "Files" })).toBeHidden();
}

/** Clicks a file header action (always inline icons). */
export async function fileAction(section: Locator, name: string) {
	await section.getByRole("button", { name, exact: true }).click();
}

/** A file header action, for checking its state. */
export const fileActionButton = (section: Locator, name: string) =>
	section.getByRole("button", { name, exact: true });

/**
 * Waits until a file action takes clicks: right after it swaps in, after a
 * move-on, or right after it asked, it ignores them a moment (UNDO_ARM_MS,
 * confirmArm.ts; its `data-clicks-from` says until when, and may move).
 */
export async function clicksReady(page: Page, button: Locator) {
	await readyBy(page, button, "data-clicks-from");
}

/**
 * Waits until a file a move-on opened takes marks (its boxes, cross-offs
 * and file actions): its section's `data-marks-from` (FileDiff.tsx),
 * "pending" (never passed) while its body is still on its way, as its
 * arrival restarts the wait.
 */
export async function marksReady(page: Page, section: Locator) {
	await readyBy(page, section, "data-marks-from");
}

async function readyBy(page: Page, el: Locator, attribute: string) {
	await page.waitForFunction(
		([node, name]) => performance.now() > Number(node?.getAttribute(name) ?? 0),
		[await el.elementHandle(), attribute] as const,
	);
}

/**
 * A finished file's reset (Undo cross-off, Unmark reviewed): the first
 * click asks, the second (once it takes clicks again) does it.
 */
export async function resetFile(page: Page, section: Locator, name: string) {
	const button = fileActionButton(section, name);
	await expect(button).toBeEnabled();
	await clicksReady(page, button);
	await button.click();
	const armed = section.locator("button[data-armed]");
	await expect(armed).toHaveAccessibleName(
		/^Remove all .* markings from this file\?$/,
	);
	await clicksReady(page, armed);
	await armed.click();
}

export const fileProgress = (section: Locator) =>
	section.getByRole("progressbar", { name: "File progress" });

/** A tree row's exact numbers (the end of its accessible name). */
export const treeNumbers = (tree: Locator, name: RegExp) =>
	tree.getByRole("button", { name }).getByTestId("tree-numbers");

/** The sticky page progress bar's bottom edge, in viewport px. */
export const barBottom = (page: Page) =>
	page.evaluate(
		() =>
			document
				.querySelector('[role="progressbar"][aria-label="Review progress"]')
				?.closest(".sticky")
				?.getBoundingClientRect().bottom ?? Number.NaN,
	);

/**
 * Scrolls `row` two pixels under the stuck file header: the first row below
 * the sticky stack, which is what a switch keeps where it is (captureAnchor
 * takes the first row whose bottom is strictly below the stack, and one
 * pixel is within rounding). Polled: the header sticks once the row is near
 * the top, and the app header compacts a moment after a scroll, so the
 * stack's bottom settles over a few frames.
 */
export async function underStack(row: Locator) {
	await expect
		.poll(() =>
			row.evaluate((el) => {
				const header = el.closest("section")?.querySelector("header");
				const bottom = header?.getBoundingClientRect().bottom ?? 0;
				const delta = el.getBoundingClientRect().top - bottom + 2;
				if (Math.abs(delta) >= 1) window.scrollBy(0, delta);
				return Math.abs(delta);
			}),
		)
		.toBeLessThan(1);
}

/** The row's viewport top. */
export const rowTop = async (row: Locator) =>
	(await row.boundingBox())?.y ?? Number.NaN;

/**
 * Sets a Settings switch (by its label) and closes Settings again. By
 * keyboard (Enter on the focused button), not a click: a click lands where
 * the button was when Playwright found it stable, and the header can still
 * reflow under it (a mark's patch set landing shortens the page: the header
 * expands and the agent chip moves into the title row, taking Settings
 * about 48px right and 24px down), so press and release hit different
 * elements and Settings never opens (CAR-304). The gear's own click is
 * covered by settings.spec.ts (desktop and phone) and inlineDiff.spec.ts.
 */
export async function setSwitch(page: Page, label: string, on: boolean) {
	const gear = page.getByRole("button", { name: "Settings", exact: true });
	if ((await gear.getAttribute("aria-expanded")) !== "true") {
		await gear.press("Enter");
	}
	await expect(gear).toHaveAttribute("aria-expanded", "true");
	const toggle = page.getByRole("switch", { name: label });
	if ((await toggle.getAttribute("aria-checked")) !== String(on)) {
		await toggle.press("Enter");
	}
	await expect(toggle).toHaveAttribute("aria-checked", String(on));
	await page.keyboard.press("Escape");
	await expect(toggle).toBeHidden();
}

/** Settings' "Ignore whitespace". */
export const ignoreWhitespace = (page: Page, on: boolean) =>
	setSwitch(page, "Ignore whitespace", on);

/** Settings' "Side by side". */
export const sideBySide = (page: Page, on: boolean) =>
	setSwitch(page, "Side by side", on);

/** The page never scrolls sideways (principle 5). */
export async function expectNoPageOverflow(page: Page) {
	const { scrollWidth, clientWidth } = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
	}));
	expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

/** How wide the element's tap target is, as tapHeight measures its height. */
export const tapWidth = (el: Locator) =>
	el.evaluate((node) => {
		const r = node.getBoundingClientRect();
		const y = r.top + r.height / 2;
		const mid = r.left + r.width / 2;
		const hits = (x: number) => node.contains(document.elementFromPoint(x, y));
		let left = mid;
		let right = mid;
		if (!hits(mid)) return 0;
		while (left > 0 && hits(left - 1)) left -= 1;
		while (right < window.innerWidth && hits(right + 1)) right += 1;
		return right - left + 1;
	});

/**
 * How tall the element's tap target is: the run of points through its
 * centre that hit it (a hit area a pseudo-element extends counts, a box
 * does not say). Principle 5 wants 40px.
 */
export const tapHeight = (el: Locator) =>
	el.evaluate((node) => {
		const r = node.getBoundingClientRect();
		const x = r.left + r.width / 2;
		const mid = r.top + r.height / 2;
		const hits = (y: number) => node.contains(document.elementFromPoint(x, y));
		let top = mid;
		let bottom = mid;
		if (!hits(mid)) return 0;
		while (top > 0 && hits(top - 1)) top -= 1;
		while (bottom < window.innerHeight && hits(bottom + 1)) bottom += 1;
		// Both ends hit: the run is one longer than their distance.
		return bottom - top + 1;
	});

/**
 * What in a file header the paint splash (CAR-388) could show under, or
 * leave unsoftened: the band (the header's own colour, over the paint)
 * must cover the whole header, and every text, icon or image in it must
 * stay above both, hit-tested as if splash and band took the pointer.
 * Empty when all is well.
 */
export function splashOffenders(header: Locator) {
	return header.evaluate((h) => {
		const splash = h.querySelector<HTMLElement>("[data-testid=splash]");
		const band = h.querySelector<HTMLElement>("[data-testid=splash-band]");
		if (!splash || !band) return ["no splash or band"];
		const bad: string[] = [];
		const name = (el: Element) =>
			`${el.tagName.toLowerCase()} ${el.getAttribute("data-testid") ?? el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 30)}`;
		// Edge to edge, inside the header's border (and past a finished
		// header's 3px green edge, at most).
		const hr = h.getBoundingClientRect();
		const br = band.getBoundingClientRect();
		const style = getComputedStyle(h);
		const inner = {
			left: hr.left + Number.parseFloat(style.borderLeftWidth),
			right: hr.right - Number.parseFloat(style.borderRightWidth),
			top: hr.top + Number.parseFloat(style.borderTopWidth),
			bottom: hr.bottom - Number.parseFloat(style.borderBottomWidth),
		};
		if (
			br.left > inner.left + 3.5 ||
			br.right < inner.right - 0.5 ||
			br.top > inner.top + 0.5 ||
			br.bottom < inner.bottom - 0.5
		)
			bad.push(
				`band ${JSON.stringify(br.toJSON())} short of ${JSON.stringify(inner)}`,
			);
		// Every splash (the title has two) and the band.
		const layers = [
			...h.querySelectorAll<HTMLElement>(
				"[data-testid=splash], [data-testid=splash-band]",
			),
		];
		const decoration = (el: Element | null) =>
			!!el && layers.some((layer) => layer.contains(el));
		for (const layer of layers) layer.style.pointerEvents = "auto";
		try {
			for (const el of h.querySelectorAll("*")) {
				if (decoration(el)) continue;
				const svg = el.closest("svg");
				if (svg && svg !== el) continue;
				const ownText = [...el.childNodes].some(
					(n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim(),
				);
				if (!ownText && el.tagName !== "svg" && el.tagName !== "IMG") continue;
				const r = el.getBoundingClientRect();
				if (r.width === 0 || r.height === 0) continue;
				const hit = document.elementFromPoint(
					r.left + r.width / 2,
					r.top + r.height / 2,
				);
				if (decoration(hit)) bad.push(`under the paint: ${name(el)}`);
			}
		} finally {
			for (const layer of layers) layer.style.pointerEvents = "";
		}
		return bad;
	});
}
