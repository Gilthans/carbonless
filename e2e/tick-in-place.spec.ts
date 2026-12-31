import type { Locator, Page } from "@playwright/test";
import {
	fileActionButton,
	fileSection,
	marksReady,
	marksStored,
	openFiles,
	progress,
} from "./files-ui";
import { expect, type Pr, reviewPage, test } from "./fixtures";

/*
 * The first mark on a head pushed after the last patch set starts its patch
 * set, and the head's "new" rows go: on All the box just used stays where it
 * was, by every way to use it, also where the page can't scroll to make up
 * for the rows (CAR-588; a chapter's page and All with chapters:
 * chapters-push.spec.ts).
 */
const GIT_WAIT = { timeout: 30_000 };
const LINES = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`);
const text = (at: number[]) =>
	`${LINES.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)).join("\n")}\n`;
/** Lines 2, 6, 10, …, 78: twenty clusters, each new on the pushed head. */
const DENSE = LINES.map((_, i) => i + 1).filter((n) => n % 4 === 2);

const boxes = (el: Locator) =>
	el.getByRole("checkbox", { name: "Mark cluster reviewed" });
const newRows = (page: Page) => page.getByTestId("cluster-kind");
const topOf = async (el: Locator) => (await el.boundingBox())?.y ?? Number.NaN;

/** PS 1 with a.txt read, then a push to b.txt and c.txt; b.txt open on the head. */
async function onPushedHead(
	{ page, url, p }: { page: Page; url: string; p: Pr },
	from: "branch" | "1" = "branch",
) {
	await openFiles(page, url);
	const a = fileSection(page, "a.txt");
	await a.getByRole("button", { name: "Expand file" }).click();
	await marksReady(page, a);
	await boxes(a).first().click();
	await marksStored(page);
	const head = p.moveHead({
		message: "a push",
		files: { "b.txt": text(DENSE), "c.txt": text([2]) },
	});
	const search = `?head=${head}&from=${from}&path=b.txt`;
	await page.goto(reviewPage(url, "files", search));
	await expect(progress(page)).toBeVisible(GIT_WAIT);
	const b = fileSection(page, "b.txt");
	await expect(newRows(page)).toHaveCount(DENSE.length, GIT_WAIT);
	await expect(boxes(b)).toHaveCount(DENSE.length);
	await marksReady(page, b);
	return b;
}

const PR = {
	base: { "b.txt": text([]), "c.txt": text([]) },
	files: [{ message: "one", files: { "a.txt": "a\n" } }],
};

/** Uses `control` as `use` does: PS 2 starts, the "new" rows go, it stays put. */
async function staysPut(
	page: Page,
	control: Locator,
	use: () => Promise<void>,
	left = 0,
) {
	const before = await topOf(control);
	await use();
	await expect(page).toHaveURL(/ps=2/, GIT_WAIT);
	await expect(page.getByTestId("ps-node-ps2")).toBeVisible();
	await expect(newRows(page)).toHaveCount(left);
	await marksStored(page);
	const after = await topOf(control);
	expect(
		Math.abs(after - before),
		`its top: ${before} before, ${after} after`,
	).toBeLessThanOrEqual(1);
}

const center = (el: Locator) =>
	el.evaluate((node) => node.scrollIntoView({ block: "center" }));

for (const how of ["pointer", "Space"] as const) {
	test(`on a pushed head's full diff a box ticked by ${how} stays where it was, with the focus (CAR-588)`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		const p = await pr(PR);
		const s = await startCrb();
		const b = await onPushedHead({ page, url: s.url, p });
		const box = boxes(b).nth(10);
		await center(box);
		if (how === "Space") {
			await box.evaluate((el: HTMLElement) =>
				el.focus({ preventScroll: true }),
			);
		}
		await staysPut(page, box, () =>
			how === "Space"
				? page.keyboard.press("Space")
				: isMobile
					? box.tap()
					: box.click(),
		);
		await expect(box).toBeChecked();
		await expect(box).toBeFocused();
	});
}

/** The empty room the file list keeps at its `end` (anchorRoom.ts). */
const room = (page: Page, end: "top" | "end") =>
	page.evaluate(
		(name) => {
			for (const el of document.querySelectorAll<HTMLElement>("[style]")) {
				const v = Number.parseFloat(el.style.getPropertyValue(name));
				if (v) return v;
			}
			return 0;
		},
		`--room-${end === "top" ? "above" : "below"}`,
	);

for (const end of ["top", "end"] as const) {
	test(`on a pushed head's full diff a box ticked at the ${end} of the page stays where it was; the room it took goes once out of sight (CAR-588)`, async ({
		page,
		pr,
		startCrb,
	}) => {
		const size = page.viewportSize();
		// Tall, so rows above (below) the box are on screen at the page's ends.
		await page.setViewportSize({ width: size?.width ?? 1280, height: 1300 });
		const p = await pr(PR);
		const s = await startCrb();
		const b = await onPushedHead({ page, url: s.url, p });
		const box = end === "top" ? boxes(b).nth(3) : boxes(b).nth(-2);
		const height = () =>
			page.evaluate(() => document.documentElement.scrollHeight);
		await page.evaluate(
			(y) => window.scrollTo(0, y),
			end === "top" ? 0 : await height(),
		);
		await expect(box).toBeInViewport();
		const scrolled = await page.evaluate(() => window.scrollY);
		if (end === "top") expect(scrolled).toBe(0);
		await staysPut(page, box, () => box.click());
		await expect(box).toBeFocused();
		expect(await room(page, end)).toBeGreaterThan(0);
		// The other end: the room is out of sight, and gone.
		const roomy = await height();
		await page.evaluate(
			(y) => window.scrollTo(0, y),
			end === "top" ? roomy : 0,
		);
		await expect.poll(() => room(page, end)).toBe(0);
		expect(await height()).toBeLessThan(roomy);
	});
}

test("on a pushed head's full diff a closed file's Mark remaining, under the open file, stays where it was (CAR-588)", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(PR);
	const s = await startCrb();
	await onPushedHead({ page, url: s.url, p });
	const c = fileSection(page, "c.txt");
	const mark = fileActionButton(c, "Mark remaining reviewed");
	// Rows of the open file above it on screen.
	await center(mark);
	await staysPut(page, c.locator("header"), () => mark.click());
	await expect(fileActionButton(c, "Unmark reviewed")).toBeFocused();
});

test("the since view of a pushed head keeps its rows and a ticked box's place (CAR-588)", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(PR);
	const s = await startCrb();
	const b = await onPushedHead({ page, url: s.url, p }, "1");
	const box = boxes(b).nth(10);
	await center(box);
	await staysPut(page, box, () => box.click(), DENSE.length);
	await expect(box).toBeFocused();
});
