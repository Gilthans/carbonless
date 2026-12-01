import type { Locator, Page } from "@playwright/test";
import { BURST_MS } from "../src/web/flair/petalBurst";
import { release, reviewThread, threadComment } from "../test/fake-gh/scenario";
import { expectNoPageOverflow } from "./files-ui";
import {
	expect,
	installClock,
	type Pr,
	type PrOptions,
	reviewPage,
	test,
} from "./fixtures";

/**
 * The petal burst (CAR-404): thrown from the button once GitHub has a
 * reply, a new comment or a verdict the reviewer sent; never for a refused
 * one; gone after BURST_MS; none under reduced motion. The viewer is
 * Octo_Cat; one thread, rev1's, on new.txt:1.
 */
const fixture: PrOptions = {
	baseDate: "2026-01-01T00:00:00Z",
	files: [
		{
			message: "PR change",
			files: { "new.txt": "new\n" },
			date: "2026-01-02T00:00:00Z",
		},
	],
};

async function setup(
	pr: (opts?: PrOptions) => Promise<Pr>,
	scenario: Parameters<Pr["editScenario"]>[0] = () => {},
) {
	const p = await pr(fixture);
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "new.txt", line: 1, subjectType: "LINE" }, [
				threadComment({
					login: "rev1",
					text: "Why new?",
					createdAt: "2026-01-02T09:00:00Z",
					commit: head,
					diffHunk: "@@ -0,0 +1 @@\n+new",
				}),
			]),
		];
		scenario(s);
	});
	return p;
}

const burst = (page: Page) => page.getByTestId("petal-burst");

/**
 * Counts the bursts the page ever shows (a burst is gone after BURST_MS,
 * so "none" is checked against every one shown, not the page now).
 */
async function countBursts(page: Page) {
	await page.addInitScript(() => {
		const w = window as unknown as { __bursts: number };
		w.__bursts = 0;
		new MutationObserver((records) => {
			for (const r of records) {
				for (const n of r.addedNodes) {
					if (
						n instanceof Element &&
						n.matches('[data-testid="petal-burst"]')
					) {
						w.__bursts++;
					}
				}
			}
		}).observe(document, { childList: true, subtree: true });
	});
}
const shown = (page: Page) =>
	page.evaluate(() => (window as unknown as { __bursts: number }).__bursts);

async function openReply(page: Page) {
	const c = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread")
		.filter({ hasText: "new.txt" });
	const more = c.getByTestId("thread-more");
	if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
	const box = c.getByRole("textbox", { name: "Reply" });
	await expect(box).toBeVisible();
	return {
		c,
		box,
		send: c.getByTestId("reply-box").getByRole("button", { name: "Reply" }),
	};
}

/** The burst is decoration: hidden from assistive tech, never takes a click, on `button`. */
async function expectDecoration(b: Locator, button: Locator) {
	await expect(b).toHaveAttribute("aria-hidden", "true");
	await expect(b).toHaveCSS("pointer-events", "none");
	await expect(b).toHaveCSS("position", "fixed");
	const at = await b.boundingBox();
	const btn = await button.boundingBox();
	if (!at || !btn) throw new Error("no box");
	expect(
		Math.abs(at.x + at.width / 2 - (btn.x + btn.width / 2)),
	).toBeLessThanOrEqual(2);
	// Placed where the button was when GitHub answered: on a phone the
	// cleared box shrinks after that, moving the button up a little.
	expect(
		Math.abs(at.y + at.height / 2 - (btn.y + btn.height / 2)),
	).toBeLessThanOrEqual(60);
}

test("a reply GitHub took bursts from its button, not while sending, gone after the window", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr, (s) => {
		s.hold = ["reply"];
	});
	const s = await startCrb();
	await installClock(page);
	await page.goto(s.url);
	const { c, box, send } = await openReply(page);
	await box.fill("Thanks");
	await send.click();
	await expect(c.getByTestId("thread-comment-sending")).toBeVisible();
	// Sending is not sent: no burst yet.
	await expect(burst(page)).toHaveCount(0);
	// Page time stops: the burst stays until the test moves it.
	await page.clock.pauseAt(Date.now() + 1_000);
	release(p.scenarioPath, "reply");
	await expect(burst(page)).toHaveCount(1);
	await expectDecoration(burst(page), send);
	await page.clock.fastForward(BURST_MS);
	await expect(burst(page)).toHaveCount(0);
});

test("a verdict GitHub took bursts from its button; no page overflow", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr, (s) => {
		s.hold = ["verdict"];
	});
	const s = await startCrb();
	await installClock(page);
	await page.goto(reviewPage(s.url, "verdict"));
	const card = page.getByTestId("verdict-card-tab");
	const approve = card.getByRole("button", { name: "Approve", exact: true });
	await approve.click();
	await expect(burst(page)).toHaveCount(0);
	await page.clock.pauseAt(Date.now() + 1_000);
	release(p.scenarioPath, "verdict");
	await expect(burst(page)).toHaveCount(1);
	// The pressed button may have changed by now: the burst is where it was.
	await expect(burst(page)).toHaveAttribute("aria-hidden", "true");
	await expect(burst(page)).toHaveCSS("pointer-events", "none");
	await expectNoPageOverflow(page);
	await page.clock.fastForward(BURST_MS);
	await expect(burst(page)).toHaveCount(0);
	await expect(card.getByTestId("your-verdict")).toContainText("You approved");
});

test("a reply GitHub refuses never bursts", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/403/);
	await setup(pr, (s) => {
		s.failNext = { op: "reply", status: 403, message: "Not allowed here" };
	});
	const s = await startCrb();
	await countBursts(page);
	await page.goto(s.url);
	const { box, send } = await openReply(page);
	await box.fill("Refused");
	await send.click();
	// Refused: listed under the chip (the burst would be thrown before).
	await expect(page.getByTestId("refused-bar")).toHaveAccessibleName(
		"1 not posted",
	);
	expect(await shown(page)).toBe(0);
});

test("a refused verdict never bursts", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/403/);
	await setup(pr, (s) => {
		s.failNext = { op: "verdict", status: 403, message: "Not allowed here" };
	});
	const s = await startCrb();
	await countBursts(page);
	await page.goto(reviewPage(s.url, "verdict"));
	await page
		.getByTestId("verdict-card-tab")
		.getByRole("button", { name: "Approve", exact: true })
		.click();
	await expect(page.getByTestId("refused-bar")).toHaveAccessibleName(
		"1 not posted",
	);
	expect(await shown(page)).toBe(0);
});

test("under reduced motion a reply GitHub took throws no burst", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	await page.emulateMedia({ reducedMotion: "reduce" });
	await countBursts(page);
	await page.goto(s.url);
	const { c, box, send } = await openReply(page);
	await box.fill("Quietly");
	await send.click();
	// Landed: GitHub's comment replaced the sending one (a burst comes first).
	await expect(c.getByTestId("thread-comment-sending")).toHaveCount(0);
	await expect(
		c.getByTestId("thread-comment").filter({ hasText: "Quietly" }),
	).toHaveCount(1);
	expect(await shown(page)).toBe(0);
});
