import type { Page, Request } from "@playwright/test";
import { AGENT_POLL_MS, type AgentStatus } from "../src/shared/agent";
import { HIDDEN_CHECK_MS, HIDDEN_POLL_MS } from "../src/web/hiddenPoll";
import { expect, installClock, test } from "./fixtures";

/**
 * A hidden review tab polls the agent once every HIDDEN_POLL_MS (the light
 * join route), not every few seconds; shown again, it reads the status at
 * once and goes back to its own rate (CAR-421). The page's clock moves;
 * visibility is the page's own (an init script), as a background tab's.
 */

const STATUS = /\/api\/r\/[^/]+\/agent$/;
/** crb's update check: a poll with no focus refetch (UpdateToast.tsx). */
const UPDATE = /^\/api\/update$/;
const JOIN = /\/api\/r\/[^/]+\/agent\/join$/;
const path = (r: Request) => new URL(r.url()).pathname;

async function setVisibility(page: Page, v: "hidden" | "visible") {
	await page.evaluate((state) => {
		(window as unknown as { __setVisibility(s: string): void }).__setVisibility(
			state,
		);
	}, v);
}

/**
 * Every request the page has sent so far has reached the test's listeners:
 * a marker request, sent after them, has.
 */
async function requestsSeen(page: Page) {
	const mark = page.waitForRequest((r) => r.url().endsWith("/?mark"));
	await page.evaluate(async () => {
		await fetch("/?mark", { method: "HEAD" });
	});
	await mark;
}

test("a hidden tab reads the agent once every HIDDEN_POLL_MS; shown, at once", async ({
	page,
	pr,
	startCrb,
}) => {
	await page.addInitScript(() => {
		let state: DocumentVisibilityState = "visible";
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => state,
		});
		Object.defineProperty(document, "hidden", {
			configurable: true,
			get: () => state === "hidden",
		});
		(
			window as unknown as { __setVisibility(s: DocumentVisibilityState): void }
		).__setVisibility = (s) => {
			state = s;
			// Bubbles to window, as a browser's does (TanStack's focus
			// manager listens there).
			document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
		};
	});
	await installClock(page);
	const status: string[] = [];
	const join: string[] = [];
	const update: string[] = [];
	page.on("request", (r) => {
		if (r.method() !== "GET") return;
		if (STATUS.test(path(r))) status.push(r.url());
		if (JOIN.test(path(r))) join.push(r.url());
		if (UPDATE.test(path(r))) update.push(r.url());
	});
	await pr({});
	const s = await startCrb();
	const first = page.waitForResponse((r) => STATUS.test(path(r.request())));
	await page.goto(s.url);
	expect((await first).ok()).toBe(true);

	await setVisibility(page, "hidden");
	const before = status.length;
	const updatesBefore = update.length;
	// Every timer in order (runFor, not one fastForward: a poll's every tick
	// in the window, not just its first), up to just short of the hidden
	// tick: no read at all.
	await page.clock.runFor(HIDDEN_POLL_MS - AGENT_POLL_MS);
	// The tick: one read of the light route. Any read before it would have
	// been sent (and seen here) first.
	const tick = page.waitForRequest((r) => JOIN.test(path(r)));
	await page.clock.runFor(AGENT_POLL_MS);
	await tick;
	expect(join).toHaveLength(1);
	expect(status).toHaveLength(before);
	// The next one a whole HIDDEN_POLL_MS later: none in a jump to just
	// short of it (a timer due in it still fires, once, and what it sent is
	// seen before the check: an early read starts the 20 min again, so only
	// this check tells it from the tick), then the tick. Not runFor as
	// above: every tick again costs 6 s of real time, 11 s in CI (CAR-643).
	await page.clock.fastForward(HIDDEN_POLL_MS - HIDDEN_CHECK_MS);
	await requestsSeen(page);
	expect(join).toHaveLength(1);
	const next = page.waitForRequest((r) => JOIN.test(path(r)));
	await page.clock.runFor(HIDDEN_CHECK_MS);
	await next;
	expect(join).toHaveLength(2);
	expect(status).toHaveLength(before);
	expect(update).toHaveLength(updatesBefore);

	// Shown: a poll with no focus refetch (the update check, every 10 min)
	// missed its ticks and reads at once, with no clock moved; so does the
	// agent's status, whose answer (a session asks to join, only in this
	// one) shows when the page has it.
	await page.route(
		(u) => STATUS.test(u.pathname),
		async (route) => {
			const response = await route.fetch();
			const joinRequest: AgentStatus["joinRequest"] = {
				id: "shown",
				name: "asked while hidden",
				machine: "devbox",
				at: new Date().toISOString(),
			};
			await route.fulfill({
				response,
				json: { ...(await response.json()), joinRequest },
			});
		},
		{ times: 1 },
	);
	const updated = page.waitForRequest((r) => UPDATE.test(path(r)));
	const shown = page.waitForRequest((r) => STATUS.test(path(r)));
	await setVisibility(page, "visible");
	await updated;
	await shown;
	// Then at its own rate, and the light route no more. The rate counts from
	// the answer: a tick while the read is out joins it, and the next comes
	// a whole AGENT_POLL_MS of real time after the answer (CAR-643).
	const again = page.waitForRequest((r) => STATUS.test(path(r)));
	await expect(
		page.getByRole("region", { name: "Join request" }),
	).toBeVisible();
	await page.clock.fastForward(AGENT_POLL_MS);
	await again;
	expect(join).toHaveLength(2);
});
