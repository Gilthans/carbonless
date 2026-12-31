import { existsSync, readFileSync } from "node:fs";
import type { Page, Request } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import {
	chip as agentChip,
	askReviewByApi,
	expect,
	reviewDrawer,
	test,
} from "./agent-ui";
import {
	type Joined,
	joinAgent,
	type SplitChapter,
	splitWith,
	strip,
} from "./chapters-ui";
import {
	clicksReady,
	expectNoPageOverflow,
	fileAction,
	fileActionButton,
	fileSection,
	marksStored,
	progress,
} from "./files-ui";
import { installClock, reviewPage } from "./fixtures";
import { callTool } from "./mcp-tools";

/**
 * Review chapters, step 4 (CAR-539): the three ask buttons fill the review
 * conversation's box and send nothing; the strip's spark menu has "Split
 * again" and "Remove chapters" (a confirm, the spinner while it is out, an
 * error that keeps the strip). Splits are made through the agent's MCP
 * tools, on invented files.
 */
const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: number[]) =>
	text(ls.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)));

const A = lines(20, "alpha");
const B = lines(20, "beta");
const D = lines(20, "delta");
const fixture = {
	base: { "src/a.ts": text(A), "src/b.ts": text(B), "src/d.ts": text(D) },
	files: [
		{
			message: "edits",
			files: {
				"src/a.ts": edit(A, [3, 15]),
				"src/b.ts": edit(B, [5, 15]),
				"src/d.ts": edit(D, [2]),
			},
		},
	],
};
const whole = (path: string) => ({ path, whole: true });
/** One: a.ts; Two: b.ts; d.ts Unplaced. */
const SPLIT: SplitChapter[] = [
	{ title: "One", files: [whole("src/a.ts")] },
	{ title: "Two", files: [whole("src/b.ts")] },
];

const SPLIT_ASK = "Split this PR into chapters.";
const PLACE_ASK = "Place the unplaced lines into chapters.";
const againAsk = (n: number) =>
	`Split this PR into chapters again. This replaces the split${n ? ` and ${n} ${n === 1 ? "correction" : "corrections"} of mine` : ""}.`;

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];
type Pr = Awaited<ReturnType<Fixtures["pr"]>>;

test.use({ crbServer: "own" });

/** A PR on its own crb; `split`: an agent joined and SPLIT stored. */
async function setup(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	opts: { split?: boolean } = {},
) {
	await installClock(page);
	const p = await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	let agent: Joined | null = null;
	let ids = new Map<string, string>();
	if (opts.split) {
		agent = await joinAgent(page, s.url);
		ids = await splitWith(agent, SPLIT);
	}
	return { p, url: s.url, agent, ids };
}

/**
 * What would show that something was sent: the agent's requests the page
 * made (a new conversation or a reply), GitHub writes, the fake agent's
 * log. `check()` asserts none of it moved since `watch`.
 */
function watchSends(page: Page, p: Pr, acpLog: string) {
	const sent: string[] = [];
	const onRequest = (r: Request) => {
		if (r.method() !== "GET" && /\/agent\//.test(new URL(r.url()).pathname)) {
			sent.push(`${r.method()} ${r.url()}`);
		}
	};
	page.on("request", onRequest);
	const log = () => (existsSync(acpLog) ? readFileSync(acpLog, "utf8") : "");
	const before = log();
	return {
		check: () => {
			expect(sent).toEqual([]);
			expect(p.ghLog()).not.toMatch(/mutation|-X (POST|PATCH|PUT|DELETE)/);
			expect(log()).toBe(before);
		},
	};
}

const box = (page: Page) => page.locator('textarea[aria-label="Ask agent"]');
const howTo = (page: Page) =>
	page.getByRole("region", { name: "How to read it" });
const spark = (page: Page) => strip(page).getByTestId("chapter-strip-spark");
const menu = (page: Page) => page.getByTestId("chapter-spark-menu");
const removeItem = (page: Page) => page.getByTestId("chapter-spark-remove");

/** The reviewer's move through the route (Task 1's): one correction. */
async function moveByApi(url: string, agent: Joined, body: unknown) {
	const read = await callTool(agent.mcp, "chapters", { token: agent.token });
	const head = (read.head as { commit: string }).commit;
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	const key = u.searchParams.get("key");
	const res = await fetch(
		`${u.origin}/api/r/${id}/chapters/place${key ? `?${new URLSearchParams({ key })}` : ""}`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ head, ...(body as object) }),
		},
	);
	expect(res.status, await res.text()).toBe(200);
}

/** Closes the drawer from its box (Escape). */
async function closeDrawer(page: Page) {
	await box(page).focus();
	await page.keyboard.press("Escape");
	await expect(reviewDrawer(page)).toHaveCount(0);
}

/** Closes the setup the drawer opened with (no agent connected): Escape. */
async function closeSetup(page: Page) {
	const setup = page.getByRole("dialog", { name: "Setup Review Agent" });
	await expect(setup).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(setup).toBeHidden();
}

test("no split: Overview's Split into chapters opens the conversation with the ask in the box, no agent needed, nothing sent; typed text stays and a second press adds nothing", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
}) => {
	const { p, url } = await setup({ page, pr, agentCrb });
	await page.goto(reviewPage(url, "details"));
	const button = howTo(page).getByRole("button", {
		name: "Split into chapters",
	});
	await expect(button).toBeVisible();
	// The agent status read (no agent connected) has arrived: the press opens
	// the setup with the drawer, as the chip's does.
	await expect(agentChip(page)).not.toHaveAttribute("aria-busy", "true");
	const sends = watchSends(page, p, acpLogPath);
	await button.click();
	// No agent connected: the setup over the drawer; the box holds the ask.
	await closeSetup(page);
	await expect(reviewDrawer(page)).toBeVisible();
	await expect(box(page)).toHaveValue(SPLIT_ASK);
	await expect(box(page)).toBeFocused();
	// The reviewer's own words stay, the ask after them, and once.
	await box(page).fill("migrations first");
	await closeDrawer(page);
	await button.click();
	await closeSetup(page);
	await expect(box(page)).toHaveValue(`migrations first\n${SPLIT_ASK}`);
	await closeDrawer(page);
	await button.click();
	await closeSetup(page);
	await expect(box(page)).toHaveValue(`migrations first\n${SPLIT_ASK}`);
	sends.check();
	// Nothing on Files changed with no split.
	await page.goto(reviewPage(url, "files"));
	await expect(progress(page)).toBeVisible();
	await expect(strip(page)).toHaveCount(0);
	sends.check();
});

test("with a split: Split again on Overview and in the spark's menu counts the reviewer's corrections; nothing sent", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
}) => {
	const { p, url, agent, ids } = await setup(
		{ page, pr, agentCrb },
		{ split: true },
	);
	if (!agent) throw new Error("no agent");
	// One correction of the reviewer's: d.ts into Two.
	await moveByApi(url, agent, {
		moves: [{ chapter: ids.get("Two"), files: [whole("src/d.ts")] }],
	});
	await page.goto(reviewPage(url, "details"));
	const again = howTo(page).getByRole("button", { name: "Split again" });
	await expect(again).toBeVisible();
	const sends = watchSends(page, p, acpLogPath);
	await again.click();
	await expect(reviewDrawer(page)).toBeVisible();
	await expect(box(page)).toHaveValue(againAsk(1));
	sends.check();

	await page.goto(reviewPage(url, "files"));
	await expect(spark(page)).toBeVisible();
	await expect(spark(page)).toHaveAccessibleName("Chapters menu");
	await spark(page).click();
	await expect(menu(page)).toBeVisible();
	const sends2 = watchSends(page, p, acpLogPath);
	await menu(page).getByRole("button", { name: "Split again" }).click();
	await expect(menu(page)).toHaveCount(0);
	await expect(reviewDrawer(page)).toBeVisible();
	await expect(box(page)).toHaveValue(againAsk(1));
	sends2.check();
});

test("Unplaced's card has Place them; while the agent splits, the at-work line takes its place", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
}) => {
	const { p, url, agent } = await setup(
		{ page, pr, agentCrb },
		{ split: true },
	);
	if (!agent) throw new Error("no agent");
	await page.goto(reviewPage(url, "files", "chapter=unplaced"));
	const unplaced = page.locator(
		'[data-testid="chapter-card"][data-section="unplaced"]',
	);
	const place = unplaced.getByRole("button", { name: "Place them" });
	await expect(place).toBeVisible();
	const sends = watchSends(page, p, acpLogPath);
	await place.click();
	await expect(reviewDrawer(page)).toBeVisible();
	await expect(box(page)).toHaveValue(PLACE_ASK);
	sends.check();
	await closeDrawer(page);
	// The agent holds a question and makes a chapters call: it is splitting.
	await askReviewByApi(url, "Split it");
	const next = await callTool(agent.mcp, "next", { token: agent.token });
	await splitWith(agent, SPLIT, { replace: true });
	const atWork = unplaced.getByTestId("chapter-card-placing");
	await expect(async () => {
		await page.clock.fastForward(AGENT_POLL_MS);
		await expect(atWork).toBeVisible({ timeout: 2_000 });
	}).toPass();
	await expect(place).toHaveCount(0);
	await expect(atWork).toHaveAccessibleName(
		"Your agent hasn't reached these lines yet",
	);
	// Answered: the button is back.
	await callTool(agent.mcp, "reply", {
		token: agent.token,
		thread: next.thread,
		replyTo: next.replyTo,
		text: "Done.",
	});
	await expect(async () => {
		await page.clock.fastForward(AGENT_POLL_MS);
		await expect(place).toBeVisible({ timeout: 2_000 });
	}).toPass();
});

test("Remove chapters: a confirm a press elsewhere takes back, the spinner while it is out, then the strip goes, Overview offers Split into chapters, All's progress unchanged", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { url, ids } = await setup({ page, pr, agentCrb }, { split: true });
	await page.goto(reviewPage(url, "files", `chapter=${ids.get("One")}`));
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	// All's progress, before.
	await strip(page).getByTestId("chapter-strip-all").click();
	await expect(page).not.toHaveURL(/chapter=/);
	const before = await progress(page).getAttribute("aria-valuetext");
	await page.goto(reviewPage(url, "files", `chapter=${ids.get("One")}`));
	await expect(strip(page)).toHaveAttribute("data-state", "ready");

	await spark(page).click();
	await expect(removeItem(page)).toHaveText("Remove chapters");
	await removeItem(page).click();
	await expect(removeItem(page)).toHaveAttribute("data-confirm", "true");
	await expect(removeItem(page)).toHaveText("Remove chapters?");
	// A press elsewhere (the menu's top edge, past its rounded corner)
	// takes the confirm back; the menu stays.
	await menu(page).click({ position: { x: 30, y: 2 } });
	await expect(removeItem(page)).not.toHaveAttribute("data-confirm", "true");

	// Held: the item's spinner, the strip still there.
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route(
		(u) => /\/api\/r\/[^/]+\/chapters$/.test(u.pathname),
		async (route) => {
			if (route.request().method() !== "DELETE") return route.continue();
			await held;
			await route.continue();
		},
	);
	await removeItem(page).click();
	await removeItem(page).click();
	await expect(removeItem(page)).toHaveAttribute("aria-busy", "true");
	await expect(
		removeItem(page).getByRole("status", { name: "Removing chapters" }),
	).toBeVisible();
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	release();
	await expect(strip(page)).toHaveCount(0);
	// Off the chapter's page, with no "gone" hint.
	await expect(page).not.toHaveURL(/chapter=/);
	await expect(page.getByTestId("chapter-gone-hint")).toHaveCount(0);
	await expect(progress(page)).toHaveAttribute("aria-valuetext", before ?? "");
	await page.goto(reviewPage(url, "details"));
	await expect(
		howTo(page).getByRole("button", { name: "Split into chapters" }),
	).toBeVisible();
});

test("Remove chapters that fails: the page's own words with Retry, and the split stays", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/Failed to load resource/);
	const { url } = await setup({ page, pr, agentCrb }, { split: true });
	await page.goto(reviewPage(url, "files"));
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	await page.route(
		(u) => /\/api\/r\/[^/]+\/chapters$/.test(u.pathname),
		(route) =>
			route.request().method() === "DELETE" ? route.abort() : route.continue(),
	);
	await spark(page).click();
	await removeItem(page).click();
	await removeItem(page).click();
	const error = page.getByTestId("chapter-spark-error");
	await expect(error).toContainText("Couldn't remove chapters");
	await expect(error.getByRole("button", { name: "Retry" })).toBeVisible();
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	await expect(removeItem(page)).not.toHaveAttribute("aria-busy", "true");
});

/**
 * Closes the open menu as the reviewer might while the removal is out. A
 * scroll: the event the popover listens for (the fixture's page may be
 * too short to scroll); the phone's sheet is modal, a scroll doesn't
 * close it.
 */
async function closeBy(page: Page, how: "Escape" | "a scroll") {
	if (how === "Escape") await page.keyboard.press("Escape");
	else await page.evaluate(() => document.dispatchEvent(new Event("scroll")));
}

const isRemove = (u: URL) => /\/api\/r\/[^/]+\/chapters$/.test(u.pathname);

for (const how of ["Escape", "a scroll"] as const) {
	test(`Remove chapters, its menu closed by ${how} while it is out: the spark holds the spinner and doesn't open again, one DELETE, then the strip goes`, async ({
		page,
		pr,
		agentCrb,
	}) => {
		if (how === "a scroll")
			test.skip(
				test.info().project.name === "phone",
				"the phone's sheet is modal: a scroll doesn't close it",
			);
		const { url } = await setup({ page, pr, agentCrb }, { split: true });
		await page.goto(reviewPage(url, "files"));
		await expect(strip(page)).toHaveAttribute("data-state", "ready");
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		let deletes = 0;
		await page.route(isRemove, async (route) => {
			if (route.request().method() !== "DELETE") return route.continue();
			deletes++;
			await held;
			await route.continue();
		});
		await spark(page).click();
		await removeItem(page).click();
		await removeItem(page).click();
		await expect(removeItem(page)).toHaveAttribute("aria-busy", "true");
		await closeBy(page, how);
		await expect(menu(page)).toHaveCount(0);
		// The removal outlives the menu: the spark holds the spinner.
		await expect(spark(page)).toHaveAttribute("aria-busy", "true");
		await expect(
			spark(page).getByRole("status", { name: "Removing chapters" }),
		).toBeVisible();
		await expect(strip(page)).toHaveAttribute("data-state", "ready");
		// A press doesn't open it again: no second removal.
		await spark(page).click();
		await expect(spark(page)).toHaveAttribute("aria-expanded", "false");
		await expect(menu(page)).toHaveCount(0);
		expect(deletes).toBe(1);
		release();
		await expect(strip(page)).toHaveCount(0);
		expect(deletes).toBe(1);
	});
}

test("Remove chapters that fails after its menu closed: the spark turns to an alert, the menu then shows the error with Retry, and Retry removes", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/Failed to load resource/);
	const { url } = await setup({ page, pr, agentCrb }, { split: true });
	await page.goto(reviewPage(url, "files"));
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	let deletes = 0;
	await page.route(isRemove, async (route) => {
		if (route.request().method() !== "DELETE") return route.continue();
		deletes++;
		if (deletes > 1) return route.continue();
		await held;
		await route.abort();
	});
	await spark(page).click();
	await removeItem(page).click();
	await removeItem(page).click();
	await expect(removeItem(page)).toHaveAttribute("aria-busy", "true");
	await page.keyboard.press("Escape");
	await expect(menu(page)).toHaveCount(0);
	await expect(spark(page)).toHaveAttribute("aria-busy", "true");
	release();
	// Failed with the menu closed: the spark says so.
	await expect(spark(page)).toHaveAttribute("data-failed", "true");
	await expect(spark(page)).toHaveAccessibleName(
		"Chapters menu: couldn't remove chapters",
	);
	await expect(spark(page)).not.toHaveAttribute("aria-busy", "true");
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	await spark(page).click();
	const error = page.getByTestId("chapter-spark-error");
	await expect(error).toContainText("Couldn't remove chapters");
	await error.getByRole("button", { name: "Retry" }).click();
	await expect(strip(page)).toHaveCount(0);
	expect(deletes).toBe(2);
});

test("Remove chapters whose answer comes after the poll's re-read saw the split gone: the tab that removed it shows no gone hint", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { url, ids } = await setup({ page, pr, agentCrb }, { split: true });
	await page.goto(reviewPage(url, "files", `chapter=${ids.get("One")}`));
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	// The server stores the removal; its answer is held.
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	let stored = false;
	let removed = false;
	page.on("requestfinished", (r) => {
		if (r.method() === "DELETE") removed = true;
	});
	await page.route(isRemove, async (route) => {
		if (route.request().method() !== "DELETE") return route.continue();
		const response = await route.fetch();
		stored = true;
		await held;
		await route.fulfill({ response });
	});
	// Whether the hint ever shows, however briefly.
	await page.evaluate(() => {
		const w = window as unknown as { __goneHint?: boolean };
		w.__goneHint = false;
		new MutationObserver(() => {
			if (document.querySelector('[data-testid="chapter-gone-hint"]'))
				w.__goneHint = true;
		}).observe(document.body, { childList: true, subtree: true });
	});
	const hintShown = () =>
		page.evaluate(
			() => (window as unknown as { __goneHint?: boolean }).__goneHint,
		);
	await spark(page).click();
	await removeItem(page).click();
	await removeItem(page).click();
	await expect.poll(() => stored).toBe(true);
	// The status poll sees the chapters moved and reads them again: none.
	await expect(async () => {
		await page.clock.fastForward(AGENT_POLL_MS);
		await expect(strip(page)).toHaveCount(0, { timeout: 2_000 });
	}).toPass();
	await expect(page).not.toHaveURL(/chapter=/);
	expect(await hintShown(), "the gone hint, before the answer").toBe(false);
	release();
	await expect.poll(() => removed).toBe(true);
	await expect(page.getByTestId("chapter-gone-hint")).toHaveCount(0);
	expect(await hintShown(), "the gone hint").toBe(false);
});

test("on an earlier patch set: no spark, no Place them", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { p, url } = await setup({ page, pr, agentCrb }, { split: true });
	// A push and a mark on it: PS 2; PS 1 is now an earlier patch set.
	const head = p.moveHead({
		message: "a push",
		files: { "src/b.ts": edit(B, [5, 10, 15]) },
	});
	await page.goto(reviewPage(url, "files", `?head=${head}&from=branch`));
	const f = fileSection(page, "src/a.ts");
	await clicksReady(page, fileActionButton(f, "Mark remaining reviewed"));
	await fileAction(f, "Mark remaining reviewed");
	await marksStored(page);
	await page.goto(reviewPage(url, "files", "?ps=1&chapter=unplaced"));
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	await expect(
		page.locator('[data-testid="chapter-card"][data-section="unplaced"]'),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "Place them" })).toHaveCount(0);
	await expect(spark(page)).toHaveCount(0);
});

/** The reviewer's patch sets, as the server has them. */
const patchsetCount = (page: Page) =>
	page.evaluate(async () => {
		const id = /\/r\/([^/]+)/.exec(location.pathname)?.[1];
		const r = await fetch(`/api/r/${id}/session${location.search}`);
		const s = (await r.json()) as { patchsets?: unknown[] };
		return s.patchsets?.length ?? 0;
	});

/** Sends the box and waits for the server's answer to it (the question stored). */
async function sendAndLand(page: Page) {
	const landed = page.waitForResponse(
		(r) =>
			r.request().method() === "POST" &&
			/\/agent\/threads$/.test(new URL(r.url()).pathname),
	);
	await reviewDrawer(page)
		.getByRole("button", { name: "Send to agent" })
		.click();
	expect((await landed).status()).toBe(200);
}

/** After a push, the new head viewed (no patch set yet), Split again from the spark's menu. */
async function splitAgainOnNewHead(
	fx: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	/** What the reviewer does on that page before pressing it. */
	first?: () => Promise<void>,
) {
	const { page } = fx;
	const { p, url } = await setup(fx, { split: true });
	const head = p.moveHead({
		message: "a push",
		files: { "src/b.ts": edit(B, [5, 10, 15]) },
	});
	await page.goto(reviewPage(url, "files", `?head=${head}&from=branch`));
	await expect(spark(page)).toBeVisible();
	await first?.();
	expect(await patchsetCount(page)).toBe(1);
	await expect(page.getByTestId("ps-node-ps2")).toHaveCount(0);
	await spark(page).click();
	await menu(page).getByRole("button", { name: "Split again" }).click();
	await expect(reviewDrawer(page)).toBeVisible();
	await expect(box(page)).toHaveValue(againAsk(0));
	return { head };
}

test("after a push, Split again sent from the new head's page starts that head's patch set before the agent gets it, and the page stays on that head (now PS2)", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { head } = await splitAgainOnNewHead({ page, pr, agentCrb });
	await sendAndLand(page);
	await expect(page.getByTestId("ps-node-ps2")).toBeVisible();
	expect(await patchsetCount(page)).toBe(2);
	// The page stays on that head, now PS2 (as after a first mark).
	await expect(page).toHaveURL(/[?&]ps=2\b/);
	await expect(page.getByTestId("ps-dot-ps2")).toHaveAttribute(
		"data-viewing",
		"true",
	);
	expect(head).toMatch(/^[0-9a-f]{40}$/);
});

test("after a push, Split again on the new head's page starts its patch set after a visit to Details, whose page stays open behind it", async ({
	page,
	pr,
	agentCrb,
}) => {
	await splitAgainOnNewHead({ page, pr, agentCrb }, async () => {
		await page
			.getByRole("navigation", { name: "PR pages" })
			.getByRole("link", { name: "Details" })
			.click();
		await expect(
			howTo(page).getByRole("button", { name: "Split again" }),
		).toBeVisible();
		await page.goBack();
		await expect(spark(page)).toBeVisible();
	});
	await sendAndLand(page);
	await expect(page.getByTestId("ps-node-ps2")).toBeVisible();
	expect(await patchsetCount(page)).toBe(2);
});

test("after a push, Split again with its sentence deleted before sending starts nothing", async ({
	page,
	pr,
	agentCrb,
}) => {
	await splitAgainOnNewHead({ page, pr, agentCrb });
	await box(page).fill("What changed in b.ts?");
	await sendAndLand(page);
	expect(await patchsetCount(page)).toBe(1);
	await expect(page.getByTestId("ps-node-ps2")).toHaveCount(0);
});

test("phone: the spark and its sheet's items are 40px tap targets, Place them too, and nothing scrolls sideways", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.skip(test.info().project.name !== "phone", "the phone's layout");
	const { url } = await setup({ page, pr, agentCrb }, { split: true });
	await page.goto(reviewPage(url, "files", "chapter=unplaced"));
	const place = page.getByRole("button", { name: "Place them" });
	await expect(place).toBeVisible();
	await spark(page).click();
	await expect(menu(page)).toHaveAttribute("data-layout", "sheet");
	for (const t of [
		spark(page),
		place,
		menu(page).getByRole("button", { name: "Split again" }),
		removeItem(page),
	]) {
		const b = await t.boundingBox();
		expect(b?.height ?? 0).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);
});

test("Remove chapters in another tab: the tab on a chapter's page opens All with the gone hint, and its address drops the chapter", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { url, ids } = await setup({ page, pr, agentCrb }, { split: true });
	await page.goto(reviewPage(url, "files", `chapter=${ids.get("One")}`));
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	const other = await page.context().newPage();
	await other.goto(reviewPage(url, "files", `chapter=${ids.get("Two")}`));
	await expect(strip(other)).toHaveAttribute("data-state", "ready");
	await spark(other).click();
	await removeItem(other).click();
	await removeItem(other).click();
	await expect(strip(other)).toHaveCount(0);
	// The tab that removed it: All, no hint.
	await expect(other).not.toHaveURL(/chapter=/);
	await expect(other.getByTestId("chapter-gone-hint")).toHaveCount(0);
	// The first tab follows on its poll: All, the hint, no chapter in the address.
	const hint = page.getByTestId("chapter-gone-hint");
	await expect(async () => {
		await page.clock.fastForward(AGENT_POLL_MS);
		await expect(hint).toBeVisible({ timeout: 2_000 });
	}).toPass();
	await expect(strip(page)).toHaveCount(0);
	await expect(page).not.toHaveURL(/chapter=/);
	await other.close();
});

test("an ask pressed before the agent status is read waits on its spinner, then opens the setup with the drawer (no agent connected)", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { url } = await setup({ page, pr, agentCrb });
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route(
		(u) => /\/api\/r\/[^/]+\/agent$/.test(u.pathname),
		async (route) => {
			if (route.request().method() !== "GET") return route.continue();
			await held;
			await route.continue();
		},
	);
	await page.goto(reviewPage(url, "details"));
	const button = howTo(page).getByRole("button", {
		name: "Split into chapters",
	});
	await expect(button).toBeVisible();
	await expect(agentChip(page)).toHaveAttribute("aria-busy", "true");
	await button.click();
	await expect(button).toHaveAttribute("aria-busy", "true");
	await expect(
		button.getByRole("status", { name: "Loading your agent" }),
	).toBeVisible();
	await expect(reviewDrawer(page)).toHaveCount(0);
	release();
	await closeSetup(page);
	await expect(reviewDrawer(page)).toBeVisible();
	await expect(box(page)).toHaveValue(SPLIT_ASK);
	await expect(button).not.toHaveAttribute("aria-busy", "true");
});
