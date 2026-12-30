import type { Locator, Page, Route } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import {
	chip as agentChip,
	askReviewByApi,
	expect,
	reviewDrawer,
	test,
} from "./agent-ui";
import {
	card,
	cardToggle,
	chapterItem,
	elsewhereRow,
	joinAgent,
	type SplitChapter,
	splitWith,
	strip,
} from "./chapters-ui";
import { fileSection, progress, tapFilesButton } from "./files-ui";
import { installClock, reviewPage } from "./fixtures";
import { callTool } from "./mcp-tools";

/**
 * Review chapters (CAR-537, spec "Addresses and links"): a link to a line
 * stays on the chapter's page when one of its cards shows that line, and
 * opens All there otherwise (the address drops `chapter`). Invented files;
 * every split made through the agent's MCP tools.
 */

// Its own crb serve: the joined agent, its token and the split.
test.use({ crbServer: "own" });

const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: number[]) =>
	text(ls.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)));

const A = lines(40, "alpha");
const B = lines(20, "beta");
const D = lines(20, "delta");
// a.ts: lines 3 and 30 change (two hunks); b.ts: 5; c.ts: new, 3 lines;
// d.ts: 2 and 15.
const fixture = {
	base: { "src/a.ts": text(A), "src/b.ts": text(B), "src/d.ts": text(D) },
	files: [
		{
			message: "edits and a new file",
			files: {
				"src/a.ts": edit(A, [3, 30]),
				"src/b.ts": edit(B, [5]),
				"src/c.ts": text(lines(3, "gamma")),
				"src/d.ts": edit(D, [2, 15]),
			},
		},
	],
};

const at = (path: string, n: number) => ({
	path,
	old: [[n, n]] as [number, number][],
	new: [[n, n]] as [number, number][],
});
const whole = (path: string) => ({ path, whole: true });

/**
 * Core: First (a.ts's line 3, b.ts, d.ts's line 2) and Second (a.ts's
 * line 30): a.ts on two cards of one page. Rest: c.ts, then d.ts's rest.
 */
const SPLIT: SplitChapter[] = [
	{
		title: "Core",
		chapters: [
			{
				title: "First",
				files: [at("src/a.ts", 3), whole("src/b.ts"), at("src/d.ts", 2)],
			},
			{ title: "Second", files: [at("src/a.ts", 30)] },
		],
	},
	{
		title: "Rest",
		files: [whole("src/c.ts"), { path: "src/d.ts", rest: true }],
	},
];

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/** A PR on its own crb with the split stored; `edit` changes the scenario first. */
async function withSplit(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	edit?: (p: Awaited<ReturnType<Fixtures["pr"]>>) => void,
) {
	await installClock(page);
	const p = await pr(fixture);
	edit?.(p);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	const agent = await joinAgent(page, s.url);
	const ids = await splitWith(agent, SPLIT);
	const id = (title: string) => {
		const v = ids.get(title);
		if (!v) throw new Error(`No chapter "${title}"`);
		return v;
	};
	const open = async (search: string) => {
		await page.goto(reviewPage(s.url, "files", search));
		await expect(progress(page)).toBeVisible();
	};
	return { p, s, agent, id, open };
}

const params = (page: Page) =>
	Object.fromEntries(new URL(page.url()).searchParams);

/** The cards open on the page. */
const opened = (page: Page) =>
	page.locator(
		'section[data-card] > header button[data-file-toggle][aria-expanded="true"]',
	);

/** The card is the page's only open one. */
async function openAlone(page: Page, el: Locator) {
	await expect(cardToggle(el)).toHaveAttribute("aria-expanded", "true");
	await expect(opened(page)).toHaveCount(1);
}

/** The line the link named is picked in that card. */
const picked = (el: Locator, side: "LEFT" | "RIGHT", n: number) =>
	expect(el.locator(`button[data-pick="${side}:${n}"]`)).toHaveAttribute(
		"aria-pressed",
		"true",
	);

// The address alone, in three tests (each a few opens; one of all of
// them ran past its limit on a loaded machine, CAR-537's flake-check).
test("the address alone: a line the chapter's page shows opens its card there; one it doesn't opens All without chapter", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	await open(`chapter=${core}&path=src/b.ts&line=5&side=RIGHT`);
	const b = card(page, id("First"), "src/b.ts");
	await openAlone(page, b);
	await picked(b, "RIGHT", 5);
	expect(params(page).chapter).toBe(core);
	// c.ts is Rest's: All, at its line.
	await open(`chapter=${core}&path=src/c.ts&line=2&side=RIGHT`);
	await expect.poll(() => params(page).chapter).toBeUndefined();
	const c = fileSection(page, "src/c.ts");
	await openAlone(page, c);
	await picked(c, "RIGHT", 2);
	await expect(strip(page).getByTestId("chapter-strip-all")).toHaveAttribute(
		"aria-current",
		/./,
	);
});

test("the address alone: a file alone opens its first card on the chapter's page; a file the page doesn't show opens All without chapter", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	await open(`chapter=${core}&path=src/a.ts`);
	await openAlone(page, card(page, id("First"), "src/a.ts"));
	expect(params(page).chapter).toBe(core);
	await open(`chapter=${core}&path=src/c.ts`);
	await expect.poll(() => params(page).chapter).toBeUndefined();
	await openAlone(page, fileSection(page, "src/c.ts"));
});

test("the address alone, no side: the new one, as All reads it; another chapter's line opens All in the link's own entry, and Back returns", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	// a.ts's line 30 is the second card's.
	await open(`chapter=${core}&path=src/a.ts&line=30`);
	const second = card(page, id("Second"), "src/a.ts");
	await openAlone(page, second);
	await picked(second, "RIGHT", 30);
	expect(params(page).chapter).toBe(core);
	// Another chapter's line, no side: All, in the link's own entry, so
	// Back goes to the entry before it.
	await open(`chapter=${core}&path=src/c.ts&line=2`);
	await expect.poll(() => params(page).chapter).toBeUndefined();
	await openAlone(page, fileSection(page, "src/c.ts"));
	await page.goBack();
	await expect.poll(() => params(page).path).toBe("src/a.ts");
	expect(params(page).chapter).toBe(core);
	await openAlone(page, second);
});

/** Holds every file's hunks read until `release`. */
async function holdHunks(page: Page) {
	const held: Route[] = [];
	let holding = true;
	await page.route("**/api/r/*/files/*/hunks?**", (route) => {
		if (holding) held.push(route);
		else void route.continue();
	});
	return {
		asked: () => held.length,
		release: async () => {
			holding = false;
			for (const route of held.splice(0)) await route.continue();
		},
	};
}

test("a landing that reads its file's hunks: a page the reader picks meanwhile stands, its own first unread card opens, and Back returns to the first page", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	const rest = id("Rest");
	const hunks = await holdHunks(page);
	// d.ts's line 4, unchanged: its hunk says which card.
	await open(`chapter=${core}&path=src/d.ts&line=4&side=RIGHT`);
	await expect.poll(hunks.asked).toBeGreaterThanOrEqual(1);
	// Rest, the strip's second chapter (a phone shows its number only).
	await chapterItem(page, 2).click();
	await expect.poll(() => params(page).chapter).toBe(rest);
	await hunks.release();
	await openAlone(page, card(page, rest, "src/c.ts"));
	expect(params(page).chapter).toBe(rest);
	await page.goBack();
	await expect.poll(() => params(page).chapter).toBe(core);
});

test("a landing that reads its file's hunks while the split is replaced by one without its chapter: All, the hint, and the file's card open on the line", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open, agent } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	const hunks = await holdHunks(page);
	// d.ts's line 4, unchanged: its hunk says which card.
	await open(`chapter=${core}&path=src/d.ts&line=4&side=RIGHT`);
	await expect.poll(hunks.asked).toBeGreaterThanOrEqual(1);
	// The agent replaces the split: no Core any more.
	await splitWith(
		agent,
		[
			{
				title: "Only",
				files: [
					whole("src/a.ts"),
					whole("src/b.ts"),
					whole("src/c.ts"),
					whole("src/d.ts"),
				],
			},
		],
		{ replace: true },
	);
	await expect(async () => {
		await page.clock.fastForward(AGENT_POLL_MS);
		await expect(page.getByTestId("chapter-gone-hint")).toBeVisible({
			timeout: 2_000,
		});
	}).toPass();
	await expect.poll(() => params(page).chapter).toBeUndefined();
	await hunks.release();
	const d = fileSection(page, "src/d.ts");
	await openAlone(page, d);
	await picked(d, "RIGHT", 4);
	expect(params(page)).toMatchObject({ path: "src/d.ts", line: "4" });
});

/**
 * The split stored, an agent's reply citing d.ts:4 and c.ts:2 (both
 * plain references) and b.ts:5 (a conversation link), and the chapter
 * Core's page open; `links` opens the drawer and gives its two code links.
 */
async function withReply(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	isMobile: boolean,
) {
	const { s, agent, id, open } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	await askReviewByApi(s.url, "Where are the edits?");
	const next = await callTool(agent.mcp, "next", { token: agent.token });
	const cited = await callTool(agent.mcp, "open", {
		token: agent.token,
		text: "Here, b.",
		key: "b",
		code: { path: "src/b.ts", line: 5 },
	});
	await callTool(agent.mcp, "reply", {
		token: agent.token,
		thread: next.thread,
		replyTo: next.replyTo,
		text: `See src/d.ts:4 and src/c.ts:2, ${cited.cite}.`,
	});
	await open(`chapter=${core}`);
	const links = async () => {
		if (isMobile || (await reviewDrawer(page).count()) === 0) {
			await agentChip(page).click();
		}
		const all = reviewDrawer(page).getByTestId("agent-code-link");
		await expect(all).toHaveCount(2);
		return all;
	};
	return { id, core, links };
}

test("a code reference in an agent's reply on a chapter's page: a line the page shows stays there, the file's card busy in place while its hunks load; another chapter's opens All", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	const { id, core, links } = await withReply({ page, pr, agentCrb }, isMobile);
	// The arrival opens the page's first unread card.
	await openAlone(page, card(page, id("First"), "src/a.ts"));
	const d = card(page, id("First"), "src/d.ts");
	const hunks = await holdHunks(page);
	const first = (await links()).first();
	await expect(first).toHaveText("src/d.ts:4");
	const before = await d.boundingBox();
	await first.click();
	await expect.poll(hunks.asked).toBeGreaterThanOrEqual(1);
	await expect(d).toHaveAttribute("aria-busy", "true");
	await expect(
		d.getByRole("status", { name: "Finding the line" }),
	).toBeAttached();
	const busy = await d.boundingBox();
	expect(busy?.height).toBe(before?.height);
	if (!isMobile) expect(busy).toEqual(before);
	await hunks.release();
	await openAlone(page, d);
	await picked(d, "RIGHT", 4);
	await expect(d).not.toHaveAttribute("aria-busy", /./);
	expect(params(page).chapter).toBe(core);
	await (await links()).nth(1).click();
	await expect.poll(() => params(page).chapter).toBeUndefined();
	const c = fileSection(page, "src/c.ts");
	await openAlone(page, c);
	await picked(c, "RIGHT", 2);
});

test("the scissors' chip on All for the second section of a file's page opens that section's card", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const second = id("Second");
	await open("");
	const a = fileSection(page, "src/a.ts");
	await a
		.locator(`[data-testid="file-chapter-chip"][data-chapter="${second}"]`)
		.click();
	await expect.poll(() => params(page).chapter).toBe(second);
	await openAlone(page, card(page, second, "src/a.ts"));
});

test("a file on two cards of one page: a link to a line of each opens the card that shows it, a context line too before its hunks were ever loaded", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	const first = card(page, id("First"), "src/a.ts");
	const second = card(page, id("Second"), "src/a.ts");
	// A context line of the second card's hunk, on a page loaded afresh:
	// a.ts's hunks were never read.
	await open(`chapter=${core}&path=src/a.ts&line=28&side=RIGHT`);
	await openAlone(page, second);
	await picked(second, "RIGHT", 28);
	await open(`chapter=${core}&path=src/a.ts&line=3&side=RIGHT`);
	await openAlone(page, first);
	await picked(first, "RIGHT", 3);
	await open(`chapter=${core}&path=src/a.ts&line=30&side=RIGHT`);
	await openAlone(page, second);
	await picked(second, "RIGHT", 30);
	expect(params(page).chapter).toBe(core);
});

test("the agent's open: a line of the chapter's page opens its card there; a line of another chapter opens All without chapter, and Back returns to the chapter's page", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	const { s, agent, id, open } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	await askReviewByApi(s.url, "Where are the edits?");
	const next = await callTool(agent.mcp, "next", { token: agent.token });
	const onPage = await callTool(agent.mcp, "open", {
		token: agent.token,
		text: "Here, b.",
		key: "b",
		code: { path: "src/b.ts", line: 5 },
	});
	const offPage = await callTool(agent.mcp, "open", {
		token: agent.token,
		text: "Here, c.",
		key: "c",
		code: { path: "src/c.ts", line: 2 },
	});
	await callTool(agent.mcp, "reply", {
		token: agent.token,
		thread: next.thread,
		replyTo: next.replyTo,
		text: `One ${onPage.cite}, two ${offPage.cite}.`,
	});
	await open(`chapter=${core}`);
	await agentChip(page).click();
	const cites = reviewDrawer(page).getByTestId("agent-conversation-link");
	await expect(cites).toHaveCount(2);
	await expect(cites.first()).toHaveAttribute("data-state", "ready");
	await cites.first().click();
	const b = card(page, id("First"), "src/b.ts");
	await openAlone(page, b);
	await picked(b, "RIGHT", 5);
	expect(params(page).chapter).toBe(core);
	// A phone's full-screen drawer gives way to the code a link leads to:
	// the chip opens it again for the second citation.
	if (isMobile) {
		await expect(reviewDrawer(page)).toBeHidden();
		await agentChip(page).click();
	}
	await cites.nth(1).click();
	await expect.poll(() => params(page).chapter).toBeUndefined();
	const c = fileSection(page, "src/c.ts");
	await openAlone(page, c);
	await picked(c, "RIGHT", 2);
	await page.goBack();
	await expect.poll(() => params(page).chapter).toBe(core);
	await expect(card(page, id("First"), "src/b.ts")).toBeVisible();
});

test("the Threads tab on a chapter's page: a thread on the page opens its card there; one off the page opens All at it", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb }, (p) => {
		const head = p.repo.shas.at(-1) ?? "";
		p.editScenario((sc) => {
			const graph = sc.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: "src/b.ts", line: 5 }, [
					threadComment({ login: "rev1", text: "On b", commit: head }),
				]),
				reviewThread({ path: "src/c.ts", line: 2 }, [
					threadComment({ login: "rev1", text: "On c", commit: head }),
				]),
			];
		});
	});
	const core = id("Core");
	await open(`chapter=${core}`);
	const narrow = (page.viewportSize()?.width ?? 1280) < 768;
	const side = async () => {
		if (!narrow) return page.locator("body");
		await tapFilesButton(page);
		return page.getByRole("dialog", { name: "Files" });
	};
	let scope = await side();
	const tabs = scope.getByRole("tablist", { name: "Sidebar" });
	await tabs.getByRole("tab", { name: /^Threads/ }).click();
	await scope.getByRole("button", { name: /^src\/b\.ts:5/ }).click();
	const b = card(page, id("First"), "src/b.ts");
	await openAlone(page, b);
	await expect(
		b.getByTestId("files-thread").filter({ hasText: "On b" }),
	).toBeVisible();
	expect(params(page).chapter).toBe(core);
	scope = await side();
	await scope
		.getByRole("tablist", { name: "Sidebar" })
		.getByRole("tab", { name: /^Threads/ })
		.click();
	await scope.getByRole("button", { name: /^src\/c\.ts:2/ }).click();
	await expect.poll(() => params(page).chapter).toBeUndefined();
	const c = fileSection(page, "src/c.ts");
	await openAlone(page, c);
	await expect(
		c.getByTestId("files-thread").filter({ hasText: "On c" }),
	).toBeVisible();
	// Back: the chapter's page.
	await page.goBack();
	await expect.poll(() => params(page).chapter).toBe(core);
	await expect(b).toBeVisible();
});

test("a lines-elsewhere row lands on the other chapter's page at the stretch's first line, that card open and not the first unread one; a run chip on All lands on its run's first line", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const rest = id("Rest");
	await open(`chapter=${id("Core")}`);
	const d = card(page, id("First"), "src/d.ts");
	// A pick by hand, at once: the page's arrival doesn't undo it.
	await cardToggle(d).click();
	await openAlone(page, d);
	await elsewhereRow(d).click();
	await expect.poll(() => params(page).chapter).toBe(rest);
	const restD = card(page, rest, "src/d.ts");
	await openAlone(page, restD);
	await expect(cardToggle(card(page, rest, "src/c.ts"))).toHaveAttribute(
		"aria-expanded",
		"false",
	);
	await picked(restD, "LEFT", 15);
	// All: d.ts is cut; Rest's run chip.
	await strip(page).getByTestId("chapter-strip-all").click();
	await expect.poll(() => params(page).chapter).toBeUndefined();
	const allD = fileSection(page, "src/d.ts");
	await cardToggle(allD).click();
	await allD
		.locator(`[data-testid="chapter-run-chip"][data-chapter="${rest}"]`)
		.click();
	await expect.poll(() => params(page).chapter).toBe(rest);
	await openAlone(page, restD);
	await picked(restD, "LEFT", 15);
});

test("text from the address never reaches the page as HTML: a path, a chapter and a line with markup land nowhere and break nothing", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const bad = '"]<img src=x onerror="window.__xss=1">';
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(e.message));
	const q = encodeURIComponent(bad);
	await open(`chapter=${q}&path=${q}&line=${q}&side=${q}`);
	await open(`chapter=${id("Core")}&path=${q}&line=${q}`);
	await open(`chapter=${id("Core")}&path=src/b.ts&line=${q}`);
	await openAlone(page, card(page, id("First"), "src/b.ts"));
	expect(await page.evaluate(() => "__xss" in window)).toBe(false);
	await expect(page.locator('img[src="x"]')).toHaveCount(0);
	expect(errors).toEqual([]);
});

/** Opens Second's page (Core's at its section) with the split held; `arrive` lets it in. */
async function heldChapter({
	page,
	pr,
	agentCrb,
}: Pick<Fixtures, "page" | "pr" | "agentCrb">) {
	const { s, id } = await withSplit({ page, pr, agentCrb });
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(/\/api\/.*\/chapters/, async (route: Route) => {
		await held;
		await route.continue();
	});
	await page.goto(reviewPage(s.url, "files", `chapter=${id("Second")}`));
	// The app is up, so it hears the press.
	await expect(
		page.getByRole("button", { name: "Settings", exact: true }),
	).toBeVisible();
	const a = card(page, id("Second"), "src/a.ts");
	const scrollY = () => page.evaluate(() => Math.round(window.scrollY));
	return {
		a,
		scrollY,
		arrive: async () => {
			release();
			await expect(a).toBeAttached();
			// Past its frame: an arrival that didn't wait has scrolled by then.
			await page.clock.runFor(200);
			await page.evaluate(
				() =>
					new Promise((done) =>
						requestAnimationFrame(() => requestAnimationFrame(done)),
					),
			);
		},
	};
}

test("a press under way as a chapter's page arrives isn't lost: the page moves only after it (CAR-628)", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { a, scrollY, arrive } = await heldChapter({ page, pr, agentCrb });
	const gear = page.getByRole("button", { name: "Settings", exact: true });
	await gear.hover();
	await page.mouse.down();
	await arrive();
	expect(await scrollY()).toBe(0);
	await page.mouse.up();
	await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
	// Then it arrives: at the section, its first unread card open.
	await openAlone(page, a);
	await expect.poll(scrollY).toBeGreaterThan(0);
});

test("the reviewer's own wheel as a chapter's page arrives stands: its card opens, the page stays (CAR-628)", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	test.skip(isMobile, "a wheel");
	const { a, scrollY, arrive } = await heldChapter({ page, pr, agentCrb });
	await page.mouse.move(700, 300);
	await page.mouse.down();
	await arrive();
	expect(await scrollY()).toBe(0);
	await page.mouse.wheel(0, 40);
	await expect.poll(scrollY).toBe(40);
	await openAlone(page, a);
	await page.mouse.up();
	await page.clock.runFor(500);
	expect(await scrollY()).toBe(40);
});
