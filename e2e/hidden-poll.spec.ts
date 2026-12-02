import type { Page, Request } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import { HIDDEN_POLL_MS } from "../src/web/hiddenPoll";
import { expect, installClock, test } from "./fixtures";

/**
 * A hidden review tab polls the agent once every HIDDEN_POLL_MS (the light
 * join route), not every few seconds; shown again, it reads the status at
 * once and goes back to its own rate (CAR-421). The page's clock moves;
 * visibility is the page's own (an init script), as a background tab's.
 */

const STATUS = /\/api\/r\/[^/]+\/agent$/;
const JOIN = /\/api\/r\/[^/]+\/agent\/join$/;
const path = (r: Request) => new URL(r.url()).pathname;

async function setVisibility(page: Page, v: "hidden" | "visible") {
	await page.evaluate((state) => {
		(window as unknown as { __setVisibility(s: string): void }).__setVisibility(
			state,
		);
	}, v);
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
			document.dispatchEvent(new Event("visibilitychange"));
		};
	});
	await installClock(page);
	const status: string[] = [];
	const join: string[] = [];
	page.on("request", (r) => {
		if (r.method() !== "GET") return;
		if (STATUS.test(path(r))) status.push(r.url());
		if (JOIN.test(path(r))) join.push(r.url());
	});
	await pr({});
	const s = await startCrb();
	const first = page.waitForResponse((r) => STATUS.test(path(r.request())));
	await page.goto(s.url);
	expect((await first).ok()).toBe(true);

	await setVisibility(page, "hidden");
	const before = status.length;
	// Many visible polls' worth, up to just short of the hidden tick: none.
	await page.clock.fastForward(HIDDEN_POLL_MS - AGENT_POLL_MS);
	// The tick: one read of the light route. Any read before it would have
	// been sent (and seen here) first.
	const tick = page.waitForRequest((r) => JOIN.test(path(r)));
	await page.clock.fastForward(AGENT_POLL_MS);
	await tick;
	expect(join).toHaveLength(1);
	expect(status).toHaveLength(before);
	// The next one a whole HIDDEN_POLL_MS later.
	const next = page.waitForRequest((r) => JOIN.test(path(r)));
	await page.clock.fastForward(HIDDEN_POLL_MS);
	await next;
	expect(join).toHaveLength(2);
	expect(status).toHaveLength(before);

	// Shown: the status at once, with no clock moved.
	const shown = page.waitForRequest((r) => STATUS.test(path(r)));
	await setVisibility(page, "visible");
	await shown;
	// Then at its own rate, and the light route no more.
	const again = page.waitForRequest((r) => STATUS.test(path(r)));
	await page.clock.fastForward(AGENT_POLL_MS);
	await again;
	expect(join).toHaveLength(2);
});
