import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import {
	LOADING_STEP_AFTER_MS,
	LOADING_STEP_EVERY_MS,
} from "../src/web/loadingStep";
import {
	release,
	reviewThread,
	suggestionHtml,
	threadComment,
} from "../test/fake-gh/scenario";
import { expectNoPageOverflow, passLanding } from "./files-ui";
import {
	advanceUntilVisible,
	expect,
	expectLoadingThen,
	installClock,
	reviewPage,
	test,
} from "./fixtures";

const botThreadNoReply = reviewThread({ path: "src/bot.ts", line: 3 }, [
	threadComment({
		login: "lint-bot",
		bot: true,
		text: "Unused import of fs in this module",
		html: '<p dir="auto">Unused import of <code class="notranslate">fs</code> in this module</p>',
	}),
]);

/** What GitHub renders for a description with a comment, emoji and a task list. */
const RICH_BODY_HTML = [
	'<div class="markdown-heading" dir="auto"><h2 class="heading-element" dir="auto">Why</h2><a id="user-content-why" class="anchor" aria-label="Permalink: Why" href="#why"><svg class="octicon octicon-link" viewBox="0 0 16 16" version="1.1" width="16" height="16" aria-hidden="true"><path d="M7.775 3.275a.75.75 0 0 0 1.06 1.06l1.25-1.25a2 2 0 1 1 2.83 2.83l-2.5 2.5a2 2 0 0 1-2.83 0 .75.75 0 0 0-1.06 1.06 3.5 3.5 0 0 0 4.95 0l2.5-2.5a3.5 3.5 0 0 0-4.95-4.95l-1.25 1.25Z"></path></svg></a></div>',
	'<p dir="auto">Caches <strong>widgets</strong>. <g-emoji class="g-emoji" alias="rocket">🚀</g-emoji> <img class="emoji" title=":shipit:" alt=":shipit:" src="https://github.githubassets.com/images/icons/emoji/shipit.png" height="20" width="20" align="absmiddle"></p>',
	'<ul class="contains-task-list">\n<li class="task-list-item"><input type="checkbox" id="" disabled="" class="task-list-item-checkbox" checked=""> tested</li>\n</ul>',
].join("\n");

/** Images come from GitHub's CDN; serve a 1×1 PNG so tests stay offline. */
async function stubImages(page: Page) {
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		"base64",
	);
	await page.route("https://**/*", (route) =>
		route.fulfill({ contentType: "image/png", body: png }),
	);
}
const humanThreadWithReply = reviewThread({ path: "src/cache.ts", line: 42 });

test("shows what the PR does, who's on it and whether it's ready", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({
		overview: { title: "Add widgets", isDraft: true },
		threads: [botThreadNoReply, humanThreadWithReply],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toContainText("Add widgets");
	const ready = page.getByRole("region", { name: "Is it ready" });
	await expect(ready.getByRole("list", { name: "Readiness" })).toContainText(
		"Draft",
	);
	const bots = page.getByRole("region", { name: "Bot reviews" });
	const humans = page.getByRole("region", { name: "Human reviews" });
	await expect(bots.getByTestId("thread")).toContainText("src/bot.ts:3");
	await expect(bots.getByTestId("thread")).toContainText("no reply");
	await expect(humans.getByTestId("thread")).toContainText("src/cache.ts:42");
	await expect(humans.getByTestId("thread")).not.toContainText("no reply");
	await expect(page.getByRole("list", { name: "No reply" })).toHaveCount(0);
});

test("shows the description as GitHub renders it, and who started reviewing", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await stubImages(page);
	await pr({
		overview: {
			body: "## Why\n\n<!-- reviewer note -->\nCaches **widgets**. :rocket: :shipit:\n\n- [x] tested",
		},
		bodyHTML: RICH_BODY_HTML,
		reviews: [
			{
				author: { login: "rev1", __typename: "User" },
				state: "CHANGES_REQUESTED",
				submittedAt: "2026-01-03T09:00:00Z",
			},
			{
				author: { login: "rev1", __typename: "User" },
				state: "COMMENTED",
				submittedAt: "2026-01-04T09:00:00Z",
			},
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const what = page.getByRole("region", { name: "What it does" });
	await expect(what.getByRole("heading", { name: "Why" })).toBeVisible();
	await expect(what.locator("strong")).toHaveText("widgets");
	await expect(what).toContainText("🚀");
	await expect(what.getByAltText(":shipit:")).toBeVisible();
	await expect(what.getByRole("checkbox")).toBeChecked();
	await expect(what).not.toContainText("<!--");
	await expect(what).not.toContainText("reviewer note");
	// Short: whole, no toggle.
	await expect(what.getByTestId("description-more")).toHaveCount(0);
	const who = page.getByRole("region", { name: "Who's on it" });
	await expect(who).toContainText("rev1 already started");
	const changes = who.getByRole("img", { name: "Changes requested" });
	await expect(changes).toBeVisible();
	// The icon's name shows on tap (phone) or keyboard focus, not only on hover.
	if (isMobile) await changes.tap();
	else await changes.focus();
	await expect(
		page.getByText("Changes requested", { exact: true }),
	).toBeVisible();
});

test("a long description folds: Show more, Show less", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const points = Array.from(
		{ length: 30 },
		(_, i) => `Point ${i + 1}: caches the widget lookups.`,
	);
	await pr({
		overview: { body: points.join("\n\n") },
		bodyHTML: points.map((p) => `<p dir="auto">${p}</p>`).join("\n"),
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const what = page.getByRole("region", { name: "What it does" });
	const body = what.getByTestId("description");
	await expect(body.getByText("Point 1:")).toBeVisible();
	const more = what.getByRole("button", { name: "Show more" });
	await expect(more).toHaveAttribute("aria-expanded", "false");
	const clipped = await body.boundingBox();
	expect(clipped?.height).toBeLessThanOrEqual(281);
	expect(clipped?.height).toBeGreaterThan(200);
	const toggle = await more.boundingBox();
	expect(toggle?.height ?? 0).toBeGreaterThanOrEqual(40);
	// Clipped, not gone.
	await expect(body.getByText("Point 30:")).toBeAttached();
	if (process.env.DESIGN_SHOTS) {
		await what.screenshot({
			path: `${process.env.DESIGN_SHOTS}/description-folded-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	await more.click();
	const less = what.getByRole("button", { name: "Show less" });
	await expect(less).toHaveAttribute("aria-expanded", "true");
	expect((await body.boundingBox())?.height ?? 0).toBeGreaterThan(
		(clipped?.height ?? 0) + 200,
	);
	await less.click();
	await expect(more).toHaveAttribute("aria-expanded", "false");
	expect((await body.boundingBox())?.height).toBeLessThanOrEqual(281);
	// No sideways page scroll at the phone's width.
	expect(
		await page.evaluate(
			() =>
				document.documentElement.scrollWidth -
				document.documentElement.clientWidth,
		),
	).toBeLessThanOrEqual(0);
});

test("says you're reviewing when only you have", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({
		reviews: [
			{
				author: { login: "Octo_Cat", __typename: "User" },
				state: "COMMENTED",
				submittedAt: "2026-01-04T09:00:00Z",
			},
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const who = page.getByRole("region", { name: "Who's on it" });
	await expect(who).toContainText("You're reviewing this change");
	await expect(who).not.toContainText("No one else has started reviewing");
});

test.describe("in Israel's time zone", () => {
	test.use({ timezoneId: "Asia/Jerusalem" });

	test("links to GitHub with its mark and shows dates as relative times", async ({
		page,
		pr,
		startCrb,
	}) => {
		const updated = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
		const p = await pr({ overview: { updatedAt: updated } });
		const s = await startCrb();
		await page.goto(reviewPage(s.url, "details"));
		const what = page.getByRole("region", { name: "What it does" });
		const github = what.getByRole("link", { name: "View on GitHub" });
		await expect(github).toHaveAttribute(
			"href",
			`https://github.com/${p.ownerRepo}/pull/${p.number}`,
		);
		await expect(github).not.toHaveText(/\S/);
		const box = await github.boundingBox();
		expect(box?.width).toBeGreaterThanOrEqual(40);
		expect(box?.height).toBeGreaterThanOrEqual(40);

		const time = what.locator(`time[datetime="${updated}"]`);
		await expect(time).toHaveText("3 hours ago");
		// "2026 Aug 31, 22:11:13 Israel Time", in the browser's zone.
		const d = new Date(updated);
		const parts = Object.fromEntries(
			new Intl.DateTimeFormat("en", {
				timeZone: "Asia/Jerusalem",
				year: "numeric",
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			})
				.formatToParts(d)
				.map((p) => [p.type, p.value]),
		);
		const full = `${parts.year} ${parts.month} ${parts.day}, ${parts.hour}:${parts.minute}:${parts.second} Israel Time`;
		await time.focus();
		const tip = page.getByRole("tooltip");
		await expect(tip).toBeVisible();
		await expect(tip).toHaveText(full);
		await expect(time).toHaveAccessibleDescription(await tip.innerText());
		// The tooltip stays inside the viewport.
		const tipBox = await tip.boundingBox();
		const width = page.viewportSize()?.width ?? 0;
		expect(tipBox && tipBox.x >= 0 && tipBox.x + tipBox.width <= width).toBe(
			true,
		);
		await page.keyboard.press("Escape");
		await expect(tip).toBeHidden();
	});
});

test("a thread previews its first comment as GitHub renders it, clipped, with a toggle", async ({
	page,
	pr,
	startCrb,
}) => {
	const long = Array.from(
		{ length: 14 },
		(_, i) =>
			`<p dir="auto">Point ${i + 1}: use <code class="notranslate">fs/promises</code></p>`,
	).join("\n");
	await pr({
		threads: [
			botThreadNoReply,
			reviewThread({ path: "src/cache.ts", line: 42 }, [
				threadComment({ login: "rev1", text: "Points", html: long }),
				threadComment({ login: "octo-author", text: "Done" }),
				threadComment({ login: "rev1", text: "Thanks" }),
			]),
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const bots = page.getByRole("region", { name: "Bot reviews" });
	// Short: shown in full as GitHub's HTML; the toggle holds only the reply
	// box and Resolve, and says so.
	await expect(bots.locator(".markdown-body code")).toHaveText("fs");
	await expect(bots.getByTestId("thread-more")).toHaveAccessibleName("Reply");
	await expect(bots.locator("time")).toHaveAttribute(
		"datetime",
		"2026-01-03T09:00:00Z",
	);
	await expect(bots.getByRole("img", { name: "1 comment" })).toBeVisible();

	const humans = page.getByRole("region", { name: "Human reviews" });
	await expect(humans.getByRole("img", { name: "3 comments" })).toHaveText("3");
	const body = humans.getByTestId("thread-body");
	const last = body.getByText("Point 14:");
	await expect(body.getByText("Point 1:")).toBeVisible();
	const clipped = await body.boundingBox();
	expect(clipped?.height).toBeLessThanOrEqual(130);
	await expect(last).not.toBeInViewport({ ratio: 1 });
	const more = humans.getByRole("button", { name: "Show more" });
	await more.click();
	await expect(
		humans.getByRole("button", { name: "Show less" }),
	).toHaveAttribute("aria-expanded", "true");
	const full = await body.boundingBox();
	expect(full?.height).toBeGreaterThan((clipped?.height ?? 0) + 100);
	await humans.getByRole("button", { name: "Show less" }).click();
	await expect(more).toHaveAttribute("aria-expanded", "false");
	expect((await body.boundingBox())?.height).toBeLessThanOrEqual(130);
	const box = await more.boundingBox();
	expect(box?.height).toBeGreaterThanOrEqual(40);
});

test("human and bot reviews sit inside Is it ready, count resolved threads and list unresolved ones", async ({
	page,
	pr,
	startCrb,
}) => {
	const resolved = (bot: boolean, path: string) =>
		reviewThread({ path, isResolved: true }, [
			threadComment({ login: bot ? "lint-bot" : "rev2", bot, text: "ok" }),
		]);
	await pr({
		threads: [
			botThreadNoReply,
			humanThreadWithReply,
			resolved(false, "src/a.ts"),
			resolved(false, "src/b.ts"),
			resolved(true, "src/c.ts"),
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const humans = page.getByRole("region", { name: "Human reviews" });
	const bots = page.getByRole("region", { name: "Bot reviews" });
	await expect(humans.getByRole("list", { name: "Thread counts" })).toHaveText(
		"1 unresolved2 resolved",
	);
	await expect(bots.getByRole("list", { name: "Thread counts" })).toHaveText(
		"1 unresolved1 resolved",
	);
	await expect(humans.getByTestId("thread")).toHaveCount(1);
	await expect(bots.getByTestId("thread")).toHaveCount(1);
	await expect(page.getByText("src/a.ts")).toHaveCount(0);
	// Inside "Is it ready", below the checks, humans first; the reviewer's
	// own agent threads last.
	const ready = page.getByRole("region", { name: "Is it ready" });
	const order = await ready
		.getByRole("region")
		.evaluateAll((els) => els.map((el) => el.querySelector("h3")?.textContent));
	expect(order).toEqual(["Human reviews", "Bot reviews", "Agent threads"]);
	const checks = await ready
		.getByRole("list", { name: "Readiness" })
		.boundingBox();
	const h = await humans.boundingBox();
	if (!checks || !h) throw new Error("no boxes");
	expect(h.y).toBeGreaterThan(checks.y + checks.height);
	const top = await page
		.getByRole("region")
		.evaluateAll((els) =>
			els
				.filter((el) => !el.parentElement?.closest("section"))
				.map((el) => el.getAttribute("aria-label")),
		);
	expect(top).toEqual([
		"What it does",
		// Chapters, always on: the ask for a split.
		"How to read it",
		"Who's on it",
		"Is it ready",
		"Timeline",
	]);

	// Unresolved / resolved: one two-way choice, clicked either way.
	const choice = humans.getByRole("radiogroup", { name: "Threads shown" });
	const open = choice.getByRole("radio", { name: "1 unresolved" });
	const done = choice.getByRole("radio", { name: "2 resolved" });
	await expect(open).toBeChecked();
	// The radios are visually hidden: tap their labels like a person would.
	await choice.getByText("2 resolved").click();
	await expect(done).toBeChecked();
	await expect(open).not.toBeChecked();
	await expect(humans.getByTestId("thread")).toHaveCount(2);
	await expect(humans.getByText("src/a.ts")).toBeVisible();
	await expect(humans.getByText("src/cache.ts:42")).toHaveCount(0);
	await choice.getByText("1 unresolved").click();
	await expect(open).toBeChecked();
	await expect(humans.getByTestId("thread")).toHaveCount(1);
	await expect(humans.getByText("src/cache.ts:42")).toBeVisible();
	// Each side is a 40px tap target.
	for (const side of ["1 unresolved", "2 resolved"]) {
		const box = await choice.getByText(side).boundingBox();
		expect(box?.height).toBeGreaterThanOrEqual(40);
	}
});

test("with no resolved threads, Resolved still opens and says so", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({ threads: [humanThreadWithReply] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const humans = page.getByRole("region", { name: "Human reviews" });
	const choice = humans.getByRole("radiogroup", { name: "Threads shown" });
	await choice.getByText("0 resolved").click();
	await expect(choice.getByRole("radio", { name: "0 resolved" })).toBeChecked();
	await expect(humans.getByText("No resolved threads")).toBeVisible();
	await expect(humans.getByTestId("thread")).toHaveCount(0);
	await choice.getByText("1 unresolved").click();
	await expect(humans.getByTestId("thread")).toHaveCount(1);
	// No horizontal page scroll at phone width.
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
});

test("section headings are centered bands", async ({ page, pr, startCrb }) => {
	await pr();
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	for (const name of ["What it does", "Who's on it", "Is it ready"]) {
		const heading = page.getByRole("heading", { level: 2, name });
		await expect(heading).toHaveCSS("text-align", "center");
		const band = await heading.evaluate(
			(el) => getComputedStyle(el).backgroundColor,
		);
		const card = await heading.evaluate(
			(el) => getComputedStyle(el.parentElement as Element).backgroundColor,
		);
		expect(band).not.toBe(card);
	}
});

test("threads come latest activity first, five at a time", async ({
	page,
	pr,
	startCrb,
}) => {
	const at = (day: number) =>
		`2026-01-${String(day).padStart(2, "0")}T09:00:00Z`;
	await pr({
		threads: Array.from({ length: 12 }, (_, i) =>
			reviewThread({ path: `src/f${i}.ts`, line: 1 }, [
				threadComment({ login: "rev1", text: `t${i}`, createdAt: at(1 + i) }),
				// Thread 0 had the latest reply.
				...(i === 0
					? [threadComment({ login: "rev2", text: "late", createdAt: at(28) })]
					: []),
			]),
		),
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const humans = page.getByRole("region", { name: "Human reviews" });
	const paths = humans.getByTestId("thread").locator("code").first();
	await expect(humans.getByTestId("thread")).toHaveCount(5);
	const shown = () =>
		humans
			.getByTestId("thread")
			.evaluateAll((els) =>
				els.map((el) => el.querySelector("code")?.textContent),
			);
	expect(await shown()).toEqual([
		"src/f0.ts:1",
		"src/f11.ts:1",
		"src/f10.ts:1",
		"src/f9.ts:1",
		"src/f8.ts:1",
	]);
	await expect(paths).toBeVisible();
	const more = humans.getByRole("button", { name: /^Load \d+ more/ });
	await expect(more).toHaveText("Load 5 more comments out of 7");
	// A prominent button: at least 40px tall, outlined, centred under the list.
	// Both boxes come from one read of one layout: the threads' rows can still
	// grow while the page settles, and two separate reads could see the
	// button before the growth and the list after it (CAR-179).
	const { box, list } = await humans.evaluate((region) => {
		const rect = (el: Element | undefined | null) => {
			if (!el) return null;
			const { x, y, width, height } = el.getBoundingClientRect();
			return { x, y, width, height };
		};
		return {
			box: rect(
				[...region.querySelectorAll("button")].find((b) =>
					/^Load \d+ more/.test(b.textContent ?? ""),
				),
			),
			list: rect(region.querySelector('ul[aria-label="Unresolved threads"]')),
		};
	});
	if (!box || !list) throw new Error("no layout");
	expect(box.height).toBeGreaterThanOrEqual(40);
	expect(box.y).toBeGreaterThanOrEqual(list.y + list.height);
	expect(
		Math.abs(box.x + box.width / 2 - (list.x + list.width / 2)),
	).toBeLessThanOrEqual(2);
	expect(box.width).toBeLessThan(list.width);
	await expect(more).not.toHaveCSS("border-top-width", "0px");
	await more.focus();
	await expect(more).not.toHaveCSS("outline-style", "none");
	await more.click();
	await expect(humans.getByTestId("thread")).toHaveCount(10);
	await expect(more).toHaveText("Load 2 more comments out of 2");
	await more.click();
	await expect(humans.getByTestId("thread")).toHaveCount(12);
	await expect(more).toHaveCount(0);
});

const CODE_HUNK = [
	"@@ -1,6 +1,9 @@ export class Cache {",
	" import { load } from './load';",
	" ",
	" export class Cache {",
	"-  private map = new Map();",
	"+  private map = new Map<string, Widget>();",
	"+  private ttl = 60_000;",
	"   get(key: string) {",
	"+    const hit = this.map.get(key);",
	"+    if (hit && Date.now() - hit.at < this.ttl) return hit.value;",
].join("\n");

test("a thread shows the code it was written on beside the comment, stacked on a phone", async ({
	page,
	pr,
	startCrb,
}) => {
	const long = Array.from(
		{ length: 14 },
		(_, i) => `<p dir="auto">Point ${i + 1}</p>`,
	).join("\n");
	await pr({
		threads: [
			reviewThread(
				{
					path: "src/cache.ts",
					line: null,
					originalLine: 8,
					originalStartLine: 7,
					isOutdated: true,
				},
				[
					threadComment({
						login: "rev1",
						text: "Points",
						html: long,
						diffHunk: CODE_HUNK,
					}),
				],
			),
			// A file comment: the path, no code.
			reviewThread({ path: "src/file.ts", line: null, originalLine: null }, [
				threadComment({
					login: "rev2",
					text: "Whole file",
					createdAt: "2026-01-01T00:00:00Z",
				}),
			]),
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const humans = page.getByRole("region", { name: "Human reviews" });
	const [thread, fileThread] = [
		humans.getByTestId("thread").first(),
		humans.getByTestId("thread").nth(1),
	];
	// Outdated: the line where it was written.
	await expect(thread.locator("code").first()).toHaveText("src/cache.ts:8");
	const code = thread.getByRole("figure", { name: "Code at src/cache.ts" });
	const lines = code.getByTestId("thread-code-line");
	// No commit to rebuild it from: GitHub's hunk, three rows before the
	// range (it ends at the range).
	await expect(code).toHaveAttribute("data-source", "github");
	await expect(lines).toHaveCount(5);
	await expect(lines.first()).toContainText("Map<string, Widget>();");
	await expect(lines.last()).toContainText("if (hit &&");
	await expect(code.locator("[data-marked]")).toHaveCount(2);
	await expect(lines.last()).toHaveAttribute("data-marked", "true");
	// Highlighted by Shiki (tokens carry colors).
	await expect(
		lines.last().locator("span[style*=color]").first(),
	).toBeVisible();
	await expect(code).toHaveCSS("font-family", /mono/i);
	await expect(fileThread.getByTestId("thread-code")).toHaveCount(0);
	await expect(fileThread.locator("code").first()).toHaveText("src/file.ts");

	const body = thread.getByTestId("thread-body");
	// Both boxes from one frame: read one after the other, anything that
	// lands above the card in between (the page's later reads) moves the
	// second one only.
	const { c, b } = await thread.evaluate((el) => {
		const box = (id: string) => {
			const r = el
				.querySelector(`[data-testid="${id}"]`)
				?.getBoundingClientRect();
			if (!r) throw new Error(`no ${id}`);
			return { x: r.x, y: r.y, width: r.width, height: r.height };
		};
		return { c: box("thread-code"), b: box("thread-body") };
	});
	const phone = (page.viewportSize()?.width ?? 0) < 768;
	if (phone) {
		expect(b.y).toBeGreaterThanOrEqual(c.y + c.height);
	} else {
		expect(Math.abs(c.y - b.y)).toBeLessThan(2);
		expect(b.x).toBeGreaterThan(c.x + c.width);
	}
	// Clipped: up to seven lines fit with no vertical scrollbar; a sideways
	// one makes it focusable.
	const clipped = await code.evaluate((el) => ({
		down: el.scrollHeight > el.clientHeight,
		sideways: el.scrollWidth > el.clientWidth,
		tabIndex: el.getAttribute("tabindex"),
	}));
	expect(clipped.down).toBe(false);
	expect(clipped.tabIndex).toBe(clipped.sideways ? "0" : null);
	expect(c.height).toBeLessThanOrEqual(160);
	// Show more opens both, wrapped, without scrollbars, the range still marked.
	await thread.getByRole("button", { name: "Show more" }).click();
	await expect(lines).toHaveCount(5);
	await expect(code.locator("[data-marked]")).toHaveCount(2);
	await expect(code).not.toHaveAttribute("tabindex");
	const opened = await code.evaluate(
		(el) =>
			el.scrollHeight > el.clientHeight + 1 ||
			el.scrollWidth > el.clientWidth + 1,
	);
	expect(opened).toBe(false);
	expect((await body.boundingBox())?.height).toBeGreaterThan(b.height + 100);
});

test("checks are one row of chips; a CI chip opens the list, failing first", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({
		overview: {
			mergeable: "CONFLICTING",
			statusCheckRollup: [
				{
					__typename: "CheckRun",
					name: "build",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					detailsUrl: "https://ci.example/build",
				},
				{
					__typename: "CheckRun",
					name: "lint",
					status: "COMPLETED",
					conclusion: "FAILURE",
					detailsUrl: "javascript:alert(1)",
				},
				{
					__typename: "StatusContext",
					context: "deploy",
					state: "PENDING",
					targetUrl: "https://ci.example/deploy",
				},
			],
		},
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const ready = page.getByRole("region", { name: "Is it ready" });
	const row = ready.getByRole("list", { name: "Readiness" });
	await expect(row.getByRole("listitem")).toHaveText([
		"Conflicts",
		"1 failing",
		"1 pending",
		"1 passing",
	]);
	await expect(ready.getByTestId("check")).toHaveCount(0);
	const pending = row.getByRole("button", { name: "1 pending" });
	const pbox = await pending.boundingBox();
	expect(pbox?.height).toBeGreaterThanOrEqual(40);
	await pending.click();
	await expect(ready.getByTestId("check")).toHaveText([
		"lint",
		"deploy",
		"build",
	]);
	await expect(ready.getByRole("link", { name: "build" })).toHaveAttribute(
		"href",
		"https://ci.example/build",
	);
	await expect(ready.getByRole("link", { name: "lint" })).toHaveCount(0);
	await row.getByRole("button", { name: "1 failing" }).click();
	await expect(ready.getByTestId("check")).toHaveCount(0);
});

test("all-passing CI is one chip", async ({ page, pr, startCrb }) => {
	const pass = (name: string) => ({
		__typename: "CheckRun",
		name,
		status: "COMPLETED",
		conclusion: "SUCCESS",
	});
	await pr({ overview: { statusCheckRollup: [pass("a"), pass("b")] } });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const row = page
		.getByRole("region", { name: "Is it ready" })
		.getByRole("list", { name: "Readiness" });
	await expect(row.getByRole("listitem")).toHaveText([
		"No conflicts",
		"2/2 passing",
	]);
});

test("the Overview stays inside a 360px screen", async ({
	page,
	pr,
	startCrb,
}) => {
	await page.setViewportSize({ width: 360, height: 780 });
	await pr({
		overview: { isDraft: true, mergeable: "CONFLICTING" },
		threads: [
			botThreadNoReply,
			reviewThread(
				{
					path: "src/some/very/long/directory/name/that/keeps/going/file.ts",
					line: 12345,
					isOutdated: true,
				},
				[
					threadComment({
						login: "a-reviewer-with-a-long-login",
						text: "Hm",
						diffHunk: `@@ -1,1 +1,2 @@\n const a = 1;\n+${"const someVeryLongIdentifierName = callSomething(withArguments, andMore, andEvenMore);".repeat(2)}`,
					}),
				],
			),
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	await expect(page.getByRole("region", { name: "Bot reviews" })).toBeVisible();
	await expect(page.getByTestId("thread-code")).toBeVisible();
	const { scrollWidth, clientWidth } = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
	}));
	expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

test("Review files opens the files tab, which survives a reload", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const review = page.getByRole("link", { name: /Review files/ });
	await expect(review).toContainText("0 / 3 lines");
	await review.click();
	await expect(page).toHaveURL(/\/files(\?|$)/);
	await expect(
		page.getByRole("link", { name: "Files changed" }),
	).toHaveAttribute("aria-current", "page");
	await page.reload();
	await expect(
		page.getByRole("link", { name: "Files changed" }),
	).toHaveAttribute("aria-current", "page");
	await page.getByRole("link", { name: "Details" }).click();
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toBeVisible();
});

test("Refresh reloads the PR from GitHub", async ({ page, pr, startCrb }) => {
	const p = await pr({ overview: { title: "First title" } });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"First title",
	);
	p.moveHead({ message: "more", files: { "b.txt": "b\n" } });
	await page.getByRole("button", { name: "Refresh" }).click();
	// The new file's line is counted (3 lines before, 4 after). The count
	// shows once GitHub's artifacts have answered too (never a count without
	// them), so the earlier 3 is no longer on screen to match by accident.
	await expect(page.getByRole("link", { name: /Review files/ })).toContainText(
		"0 / 4",
	);
});

test("no element on the Overview page uses a native title tooltip", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toBeVisible();
	// The description is GitHub's own HTML (emoji images carry their title);
	// everything the app renders itself has none.
	await expect(page.locator("[title]:not(.markdown-body *)")).toHaveCount(0);
});

test("the logo shares the title's line, both pages end with a footer, and Review files comes last", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const title = page.getByRole("heading", { level: 1 });
	await expect(title).toBeVisible();
	const logo = page.locator("header img").first();
	const [l, t] = await Promise.all([logo.boundingBox(), title.boundingBox()]);
	if (!l || !t) throw new Error("no boxes");
	expect(
		Math.abs(l.y + l.height / 2 - (t.y + Math.min(t.height, 32) / 2)),
	).toBeLessThan(8);
	// No wordmark text in the header.
	await expect(page.locator("header").getByText("carbonless")).toHaveCount(0);

	const footer = page.getByTestId("app-footer");
	await expect(footer).toContainText("Diff by");
	await expect(footer).toContainText("carbonless");
	await expect(footer.locator("img")).toHaveCount(1);

	const review = page.getByRole("link", { name: /Review files/ });
	const last = await page
		.getByRole("region", { name: "Bot reviews" })
		.boundingBox();
	const r = await review.boundingBox();
	const f = await footer.boundingBox();
	if (!last || !r || !f) throw new Error("no boxes");
	expect(r.y).toBeGreaterThanOrEqual(last.y + last.height);
	// Centered under the sections.
	expect(Math.abs(r.x + r.width / 2 - (last.x + last.width / 2))).toBeLessThan(
		2,
	);
	expect(f.y).toBeGreaterThanOrEqual(r.y + r.height);

	await page.getByRole("link", { name: "Files changed" }).click();
	await expect(page).toHaveURL(/\/files(\?|$)/);
	const footer2 = page.getByTestId("app-footer");
	await expect(footer2).toContainText("Diff by");
	await expect(footer2).toContainText("carbonless");
	await expect(footer2.locator("img")).toHaveCount(1);
});

test("an opened long range scrolls inside its pane to the marked lines, never the window", async ({
	page,
	pr,
	startCrb,
}) => {
	const hunk = [
		"@@ -0,0 +1,60 @@",
		...Array.from({ length: 60 }, (_, i) => `+export const v${i + 1} = ${i};`),
	].join("\n");
	await pr({
		threads: [
			reviewThread({ path: "src/long.ts", line: 60, originalStartLine: 1 }, [
				threadComment({ login: "rev1", text: "Here", diffHunk: hunk }),
			]),
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const thread = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread");
	const more = thread.getByRole("button", { name: "Show more" });
	await more.scrollIntoViewIfNeeded();
	const before = await page.evaluate(() => window.scrollY);
	await more.click();
	const code = thread.getByTestId("thread-code");
	await expect(code.getByTestId("thread-code-line")).toHaveCount(60);
	const marked = code.locator("[data-marked]");
	await expect(marked).toHaveCount(60);
	// Too long to fit: the range's start at the top.
	const first = marked.first();
	await expect(first).toHaveText(/v1 /);
	const [pane, row] = [await code.boundingBox(), await first.boundingBox()];
	if (!pane || !row) throw new Error("no boxes");
	expect(row.y).toBeGreaterThanOrEqual(pane.y);
	expect(row.y + row.height).toBeLessThanOrEqual(pane.y + pane.height + 1);
	expect(pane.height).toBeLessThan(600);
	await expect(code).toHaveAttribute("tabindex", "0");
	expect(await page.evaluate(() => window.scrollY)).toBe(before);
});

test("the page never waits for the threads: lists, then cards, fill in as they come", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const p = await pr({
		threads: Array.from({ length: 12 }, (_, i) =>
			reviewThread({ path: `src/f${i}.ts`, line: 1 }, [
				threadComment({
					login: "rev1",
					text: `Point ${i}`,
					diffHunk: "@@ -0,0 +1 @@\n+x",
					createdAt: `2026-01-01T${String(10 + i).padStart(2, "0")}:00:00Z`,
				}),
			]),
		),
	});
	// The summaries wait, then the comments' text, each until let go.
	p.editScenario((s) => {
		s.hold = ["threads", "threadContent"];
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const ready = page.getByRole("region", { name: "Is it ready" });
	const humans = page.getByRole("region", { name: "Human reviews" });
	// Everything but the threads, with each list's frame.
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toBeVisible();
	await expect(ready.getByTestId("threads-loading")).toHaveCount(2);
	await expect(humans.getByTestId("thread")).toHaveCount(0);
	release(p.scenarioPath, "threads");
	// Then every card's header (the counts exact), the text still a frame.
	await expect(humans.getByTestId("thread")).toHaveCount(5);
	await expect(humans.getByText("12 unresolved")).toBeVisible();
	await expect(
		humans.getByTestId("thread").first().getByTestId("thread-place"),
	).toHaveText("src/f11.ts:1");
	await expect(humans.getByTestId("thread-body-loading").first()).toBeVisible();
	expect(
		await page.evaluate(
			() =>
				document.documentElement.scrollWidth -
				document.documentElement.clientWidth,
		),
	).toBe(0);
	release(p.scenarioPath, "threadContent");
	// Then the text and code.
	await expect(humans.getByTestId("thread-body").first()).toHaveText(
		"Point 11",
		{
			timeout: 10_000,
		},
	);
	await expect(humans.getByTestId("thread-body-loading")).toHaveCount(0);
	await expect(humans.getByTestId("thread-code").first()).toBeVisible();
	// Past the listed-first ones too, once all are in.
	await humans.getByRole("button", { name: /^Load / }).click();
	await humans.getByRole("button", { name: /^Load / }).click();
	await expect(humans.getByTestId("thread")).toHaveCount(12);
	await expect(humans.getByTestId("thread-body").last()).toHaveText("Point 0", {
		timeout: 10_000,
	});
});

test("loading shows the branded ring and the paint sweep, hidden from assistive tech, still under reduced motion (CAR-406)", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({
		threads: [
			reviewThread({ path: "src/f.ts", line: 1 }, [
				threadComment({
					login: "rev1",
					text: "Point",
					diffHunk: "@@ -0,0 +1 @@\n+x",
				}),
			]),
		],
	});
	p.editScenario((s) => {
		s.hold = ["threads"];
	});
	const s = await startCrb();
	const animations = (sel: string) =>
		page.evaluate(
			(sel) =>
				[...document.querySelectorAll(sel)].map(
					(el) => getComputedStyle(el).animationName,
				),
			sel,
		);
	await page.goto(reviewPage(s.url, "details"));
	// The threads' skeleton: the brand sweep, hidden, moving.
	const skeleton = page
		.getByTestId("threads-loading")
		.first()
		.locator(".skeleton-sweep");
	await expect(skeleton.first()).toBeVisible();
	await expect(skeleton.first()).toHaveAttribute("aria-hidden", "true");
	expect(new Set(await animations(".skeleton-sweep"))).toEqual(
		new Set(["skeleton-sweep"]),
	);
	release(p.scenarioPath, "threads");
	await expect(page.getByTestId("threads-loading")).toHaveCount(0);
	// Refresh, its read held: the ring in the button, hidden, spinning.
	p.editScenario((s) => {
		s.hold = ["threads", "prView"];
	});
	const refresh = page.getByRole("button", { name: "Refresh" });
	await refresh.click();
	const busy = page.getByRole("button", { name: "Refreshing…" });
	const spinner = busy.locator("[data-spinner]");
	await expect(spinner).toBeVisible();
	await expect(spinner).toHaveAttribute("aria-hidden", "true");
	// 16px: the ring and its three drops of paint, over the handle.
	const ring = spinner.locator("svg[data-spinner-ring]");
	await expect(ring.locator("[data-spinner-drops] circle")).toHaveCount(3);
	await expect(spinner.locator("svg[data-spinner-handle] line")).toHaveCount(1);
	// The ring spins; the handle stays put.
	expect(await animations("svg[data-spinner-ring]")).toContain("spin");
	expect(new Set(await animations("svg[data-spinner-handle]"))).toEqual(
		new Set(["none"]),
	);
	// Reduced motion: the ring holds still.
	await page.emulateMedia({ reducedMotion: "reduce" });
	expect(new Set(await animations("svg[data-spinner-ring]"))).toEqual(
		new Set(["none"]),
	);
	release(p.scenarioPath, "threads");
	release(p.scenarioPath, "prView");
	// Idle: the sync icon again, no ring.
	await expect(refresh).toBeEnabled();
	await expect(refresh.locator("svg.octicon-sync")).toBeVisible();
	await expect(refresh.locator("[data-spinner]")).toHaveCount(0);
	// A skeleton bar under reduced motion: still, still branded. (A reload
	// reads the threads from crb's copy: no held skeleton to look at.)
	await page.evaluate(() => {
		const bar = document.createElement("div");
		bar.className = "skeleton-sweep h-3 w-24 rounded bg-overlay";
		bar.dataset.testid = "probe";
		document.body.append(bar);
	});
	expect(await animations("[data-testid=probe]")).toEqual(["none"]);
	expect(
		await page
			.getByTestId("probe")
			.evaluate((el) => getComputedStyle(el).backgroundImage),
	).toContain("gradient");
});

test("review threads GitHub answers once with a 5xx still show, loading through the retry (CAR-547)", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({
		threads: [
			reviewThread({ path: "src/f.ts", line: 1 }, [
				threadComment({
					login: "rev1",
					text: "Point after a retry",
					diffHunk: "@@ -0,0 +1 @@\n+x",
				}),
			]),
		],
	});
	// The first read fails before its gate; the retry waits at it.
	p.editScenario((s) => {
		s.unavailable = { match: "reviewThreads" };
		s.hold = ["threads"];
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	await expectLoadingThen({
		loading: page.getByTestId("threads-loading").first(),
		release: () => release(p.scenarioPath, "threads"),
		result: page.getByText("Point after a retry"),
	});
	// The 5xx was used up and left no error behind.
	expect(
		JSON.parse(readFileSync(p.scenarioPath, "utf8")).unavailable,
	).toBeUndefined();
	await expect(
		page.getByText(/couldn't be read|unavailable|logged in/i),
	).toHaveCount(0);
});

test("a thread's code still on its way says, once slow, what it waits on over its frame; never before (CAR-296)", async ({
	page,
	pr,
	startCrb,
}) => {
	// Two threads: two panes wait on the same read.
	const p = await pr({
		threads: ["src/f.ts", "src/g.ts"].map((path, i) =>
			reviewThread({ path, line: 1 }, [
				threadComment({
					login: "rev1",
					text: `Point ${i}`,
					diffHunk: "@@ -0,0 +1 @@\n+x",
				}),
			]),
		),
	});
	// The comments' text is held: the code waits for it.
	p.editScenario((s) => {
		s.hold = ["threadContent"];
	});
	const s = await startCrb();
	const asks: string[] = [];
	page.on("request", (r) => {
		if (r.url().includes("/api/activity")) asks.push(r.url());
	});
	// The page's clock held from the start: only the test moves it.
	await installClock(page);
	await page.clock.pauseAt(Date.now() + 1_000);
	await page.goto(reviewPage(s.url, "details"));
	const humans = page.getByRole("region", { name: "Human reviews" });
	const frame = humans.getByTestId("thread-code-loading");
	const step = humans.getByTestId("thread-code-step");
	await advanceUntilVisible(page, frame);
	await expect(frame).toHaveCount(2);
	await expect(step.first()).toBeEmpty();
	// The step's line is outside every busy region (a Refresh's list too).
	await expect(
		page.locator('[aria-busy="true"] [data-testid="thread-code-step"]'),
	).toHaveCount(0);
	// One live region for the two panes: the other line is hidden.
	await expect(step.and(page.locator('[aria-live="polite"]'))).toHaveCount(1);
	await expect(step.and(page.locator('[aria-hidden="true"]'))).toHaveCount(1);
	expect(asks).toEqual([]);
	await page.clock.fastForward(LOADING_STEP_AFTER_MS);
	await expect(step.first()).toHaveText(/^GitHub: api graphql/);
	await expect(step.nth(1)).toHaveText(/^GitHub: api graphql/);
	// Once it counts seconds, they are hidden from the live region: only a
	// new step is read out, never each second.
	const live = step.and(page.locator('[aria-live="polite"]'));
	// (The server counts real time: each look moves the page to its next ask.)
	await expect
		.poll(async () => {
			await page.clock.fastForward(LOADING_STEP_EVERY_MS);
			return live.textContent();
		})
		.toContain("·");
	await expect(live).toHaveText(/^GitHub: api graphql · \d+s$/);
	await expect(live.locator('[aria-hidden="true"]')).toHaveText(/^ · \d+s$/);
	await expectNoPageOverflow(page);
	await page.clock.resume();
	release(p.scenarioPath, "threadContent");
	await expect(humans.getByTestId("thread-code").first()).toBeVisible({
		timeout: 15_000,
	});
	await expect(frame).toHaveCount(0);
	await expect(step).toHaveCount(0);
});

test("a line comment GitHub kept no hunk for shows its code from the clone; a file comment shows none", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "a.txt", line: 2, subjectType: "LINE" }, [
				threadComment({
					login: "rev1",
					text: "Here",
					diffHunk: "",
					commit: head,
				}),
			]),
			reviewThread({ path: "new.txt", line: 1, subjectType: "FILE" }, [
				threadComment({
					login: "rev2",
					text: "Whole file",
					diffHunk: "",
					commit: head,
					createdAt: "2026-01-01T00:00:00Z",
				}),
			]),
		];
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const threads = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread");
	const code = threads.first().getByTestId("thread-code");
	await expect(code.locator("[data-marked]")).toHaveText(/line 2 changed/);
	await expect(code.getByTestId("thread-code-line").first()).toContainText(
		"line 1",
	);
	await expect(threads.nth(1).getByTestId("thread-code")).toHaveCount(0);
});

test("a thread's code comes from the clone, three rows before and after its line; GitHub's hunk only when the clone can't", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const b = (i: number) => `b ${i + 1}`;
	const p = await pr({
		base: {
			"b.txt": `${Array.from({ length: 80 }, (_, i) => b(i)).join("\n")}\n`,
		},
		files: [
			{
				message: "PR change",
				files: {
					"b.txt": `${Array.from({ length: 80 }, (_, i) => (i === 59 ? "b 60 changed" : b(i))).join("\n")}\n`,
				},
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "b.txt", line: 60 }, [
				threadComment({
					login: "rev1",
					text: "Here",
					// GitHub's hunk ends at the line; the clone's code goes on.
					diffHunk: "@@ -59,2 +59,2 @@\n b 59\n-b 60\n+b 60 changed",
					commit: head,
					// After the fixture's commits, so the base then is the base now.
					createdAt: "2099-01-01T00:00:00Z",
				}),
			]),
			// Written on a commit the clone can't get: GitHub's hunk.
			reviewThread({ path: "b.txt", line: 10, isOutdated: true }, [
				threadComment({
					login: "rev2",
					text: "Earlier",
					diffHunk: "@@ -8,3 +8,3 @@\n b 8\n b 9\n-b 10\n+b ten",
					commit: "e".repeat(40),
					createdAt: "2026-01-01T00:00:00Z",
				}),
			]),
		];
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const threads = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread");
	const code = threads.first().getByTestId("thread-code");
	await expect(code).toHaveAttribute("data-source", "clone");
	const rows = code.getByTestId("thread-code-line");
	await expect(rows).toHaveText([
		/b 58/,
		/b 59/,
		/b 60$/,
		/b 60 changed/,
		/b 61/,
		/b 62/,
		/b 63/,
	]);
	await expect(code.locator("[data-marked]")).toHaveText(/b 60 changed/);
	await expect(threads.first().getByTestId("thread-place")).toHaveText(
		"b.txt:60",
	);
	// Seven rows fit clipped, no scrolling.
	expect(await code.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
		false,
	);
	const github = threads.nth(1).getByTestId("thread-code");
	await expect(github).toHaveAttribute("data-source", "github");
	await expect(github.locator("[data-marked]")).toHaveText(/b ten/);
	expect(
		await page.evaluate(
			() =>
				document.documentElement.scrollWidth -
				document.documentElement.clientWidth,
		),
	).toBe(0);
});

test("a thread whose code can't be shown to be what the commenter saw has a red chip", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const b = (i: number) => `b ${i + 1}`;
	const p = await pr({
		base: {
			"b.txt": `${Array.from({ length: 80 }, (_, i) => b(i)).join("\n")}\n`,
		},
		files: [
			{
				message: "PR change",
				files: {
					"b.txt": `${Array.from({ length: 80 }, (_, i) => (i === 59 ? "b 60 changed" : b(i))).join("\n")}\n`,
				},
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	const comment = (text: string, diffHunk: string, day: number) =>
		threadComment({
			login: "rev1",
			text,
			diffHunk,
			commit: head,
			// After the fixture's commits, so the base then is the base now.
			createdAt: `2099-01-0${day}T00:00:00Z`,
		});
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			// The PR's diff, as GitHub kept it.
			reviewThread({ path: "b.txt", line: 60 }, [
				comment(
					"Same view",
					"@@ -57,4 +57,4 @@\n b 57\n b 58\n b 59\n-b 60\n+b 60 changed",
					3,
				),
			]),
			// "Changes since your last review": another old side.
			reviewThread({ path: "b.txt", line: 60 }, [
				comment(
					"Since review",
					"@@ -57,4 +57,4 @@\n b 57\n b 58\n b 59\n-b 60 first try\n+b 60 changed",
					2,
				),
			]),
			// No hunk to check the clone's code against.
			reviewThread({ path: "b.txt", line: 60 }, [comment("No hunk", "", 1)]),
		];
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const card = (text: string) =>
		page
			.getByRole("region", { name: "Human reviews" })
			.getByTestId("thread")
			.filter({ hasText: text });
	for (const text of ["Same view", "Since review", "No hunk"]) {
		await expect(card(text).getByTestId("thread-code")).toHaveAttribute(
			"data-source",
			"clone",
		);
	}
	await expect(card("Same view").getByTestId("thread-snapshot")).toHaveCount(0);
	const sha = head.slice(0, 7);
	for (const [text, tip] of [
		["Since review", "in another diff"],
		["No hunk", "GitHub kept no diff"],
	] as const) {
		const chip = card(text)
			.getByTestId("thread-head")
			.getByTestId("thread-snapshot");
		await expect(chip).toHaveText("different snapshot");
		await expect(chip).toHaveAccessibleDescription(
			new RegExp(
				`^Made on ${sha}, .*${tip}.*may differ from what the commenter saw\\.$`,
			),
		);
		// Red, and a 40px target.
		const color = await chip
			.locator("span")
			.first()
			.evaluate((el) => getComputedStyle(el).color);
		expect(color).toBe("rgb(255, 111, 140)");
		expect((await chip.boundingBox())?.height).toBeGreaterThanOrEqual(40);
	}
	// A tap (or keyboard focus) shows the tooltip.
	const chip = card("Since review").getByTestId("thread-snapshot");
	if (isMobile) await chip.tap();
	else await chip.focus();
	await expect(page.getByRole("tooltip")).toContainText(
		"may differ from what the commenter saw",
	);
	expect(
		await page.evaluate(
			() =>
				document.documentElement.scrollWidth -
				document.documentElement.clientWidth,
		),
	).toBe(0);
});

test("a thread's file:line opens Files changed at that line, highlighted; a moved line says so", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const p = await pr({
		base: {
			"b.txt": `${Array.from({ length: 80 }, (_, i) => `b ${i + 1}`).join("\n")}\n`,
		},
		files: [
			{
				message: "PR change",
				files: {
					"b.txt": `${Array.from({ length: 80 }, (_, i) => (i === 59 ? "b 60 changed" : `b ${i + 1}`)).join("\n")}\n`,
				},
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "b.txt", line: 60 }, [
				threadComment({
					login: "rev1",
					text: "Here",
					diffHunk: "",
					commit: head,
				}),
			]),
			// Written on another commit and outdated: its number may not hold.
			reviewThread(
				{ path: "b.txt", line: null, originalLine: 10, isOutdated: true },
				[
					threadComment({
						login: "rev2",
						text: "Earlier",
						diffHunk: "@@ -8,3 +8,3 @@\n b 8\n b 9\n-b 10\n+b ten",
						commit: "e".repeat(40),
						createdAt: "2026-01-01T00:00:00Z",
					}),
				],
			),
		];
	});
	const s = await startCrb();
	await installClock(page);
	await page.goto(reviewPage(s.url, "details"));
	const threads = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread");
	const place = threads.first().getByRole("link", { name: "b.txt:60" });
	expect((await place.boundingBox())?.height).toBeGreaterThanOrEqual(40);
	await place.click();
	await expect(page).toHaveURL(/\/files(\?|$)/);
	const section = page.getByRole("region", { name: "b.txt" });
	await expect(
		section.getByRole("button", { name: "Collapse file" }),
	).toBeVisible();
	const row = section.locator('tr[data-new-no="60"]');
	await expect(row).toHaveAttribute("data-landed");
	await expect(row).toBeInViewport();
	await expect(section.getByTestId("landing-hint")).toHaveCount(0);
	// The highlight fades after a moment.
	await passLanding(page);
	await expect(row).not.toHaveAttribute("data-landed");

	await page.getByRole("link", { name: "Details" }).click();
	await threads.nth(1).getByRole("link", { name: "b.txt:10" }).click();
	await expect(section.getByTestId("landing-hint")).toHaveText(
		"Line 10 is from another commit",
	);
	await expect(section.locator("tr[data-landed]")).toHaveCount(0);
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
});

test("a thread card: status, author and times on a tinted header, then file:line, code and comment", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr({
		threads: [
			reviewThread(
				{
					path: "src/cache.ts",
					line: null,
					originalLine: 8,
					originalStartLine: 7,
				},
				[
					threadComment({
						login: "Gilthans",
						text: "Points",
						diffHunk: CODE_HUNK,
						createdAt: "2026-01-02T09:00:00Z",
					}),
					threadComment({
						login: "octo-author",
						text: "Done",
						createdAt: "2026-01-03T09:00:00Z",
					}),
				],
			),
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const humans = page.getByRole("region", { name: "Human reviews" });
	const band = humans.getByTestId("thread-group-band");
	await expect(band).toContainText("Human reviews");
	await expect(band).toContainText("1 unresolved");
	const thread = humans.getByTestId("thread");
	const head = thread.getByTestId("thread-head");
	await expect(head).toContainText(
		/^Unresolved thread by Gilthans\s*opened\s.+ago\s*updated\s.+ago2$/,
	);
	await expect(head.locator("time")).toHaveCount(2);
	// Every part after the first has a "·" before it, except one that starts
	// a line (its dot is clipped): no line starts with a separator.
	const dots = await head.locator("p > span").evaluateAll((parts) => {
		const box = parts[0]?.parentElement?.parentElement;
		if (!box) throw new Error("no header line");
		const clip = box.getBoundingClientRect().left;
		return parts.map((part) => {
			const left = part.getBoundingClientRect().left;
			const shown = left + 12 > clip + 3;
			const starts = Math.abs(left + 12 - clip) < 4 || left + 12 < clip + 3;
			return { shown, starts };
		});
	});
	expect(dots[0]?.shown).toBe(false);
	for (const d of dots) expect(d.shown).toBe(!d.starts);
	const bg = (l: typeof head) =>
		l.evaluate((el) => getComputedStyle(el).backgroundColor);
	const [cardBg, headBg, bodyBg, codeBg] = await Promise.all([
		bg(thread),
		bg(head),
		bg(thread.getByTestId("thread-body")),
		bg(thread.getByTestId("thread-code")),
	]);
	expect(new Set([cardBg, headBg, bodyBg, codeBg]).size).toBe(4);
	// The commented range is tinted across the whole row.
	const marked = thread.getByTestId("thread-code").locator("[data-marked]");
	await expect(marked).toHaveCount(2);
	expect(
		await marked
			.first()
			.locator("td")
			.last()
			.evaluate((el) => getComputedStyle(el).boxShadow),
	).toMatch(/inset/);
	const boxes = await Promise.all(
		[
			head,
			thread.getByTestId("thread-place"),
			thread.getByTestId("thread-code"),
		].map((l) => l.boundingBox()),
	);
	const [h, p, c] = boxes.map((b) => b?.y ?? 0);
	expect(h).toBeLessThan(p ?? 0);
	expect(p).toBeLessThan(c ?? 0);
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await thread.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/thread-card-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
});

test("suggested changes show as mini diffs of the commented lines, highlighted like the code", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const removed = [
		"    const hit = this.map.get(key);",
		"    if (hit && Date.now() - hit.at < this.ttl) return hit.value;",
	];
	const added = [
		"    const hit = this.map.get(key);\t// cached",
		"    if (hit && !expired(hit)) return hit.value;",
	];
	await pr({
		threads: [
			reviewThread(
				{
					path: "src/cache.ts",
					line: null,
					originalLine: 8,
					originalStartLine: 7,
					isOutdated: true,
				},
				[
					threadComment({
						login: "rev1",
						text: "Simpler: Suggested change ... or drop them",
						html: [
							'<p dir="auto">Simpler:</p>',
							suggestionHtml(removed, added),
							'<p dir="auto">or drop them:</p>',
							suggestionHtml(removed, []),
						].join("\n"),
						body: `Simpler:\r\n\`\`\`suggestion\r\n${added.join("\r\n")}\r\n\`\`\`\r\nor drop them:\r\n\`\`\`suggestion\r\n\`\`\``,
						diffHunk: CODE_HUNK,
					}),
				],
			),
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const thread = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread");
	await thread.getByRole("button", { name: "Show more" }).click();
	const blocks = thread.getByRole("figure", { name: "Suggested change" });
	await expect(blocks).toHaveCount(2);
	const first = blocks.first().getByTestId("suggestion-line");
	await expect(first).toHaveCount(4);
	await expect(first.nth(0)).toContainText("7");
	await expect(first.nth(0)).toContainText("const hit = this.map.get(key);");
	await expect(first.nth(3)).toContainText("!expired(hit)");
	// Opened, the comment's suggestions wrap like the code pane.
	await expect(first.nth(3).locator("td").last()).toHaveCSS(
		"white-space",
		"pre-wrap",
	);
	// Same rendering as the code pane: highlighted, invisibles shown.
	await expect(
		first.nth(3).locator("span[style*=color]").first(),
	).toBeVisible();
	await expect(first.nth(2).locator('[data-inv="tab"]')).toHaveCount(1);
	await expect(blocks.nth(1).getByTestId("suggestion-line")).toHaveCount(2);
	await expect(thread.getByTestId("thread-body")).toContainText(
		"or drop them:",
	);
	await expect(thread.getByRole("button", { name: /apply/i })).toHaveCount(0);
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await blocks.first().scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/suggestion-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
});

// ---- Conversations ----

/** rev1 opens, a bot and the PR author reply: it waits on rev1, not the viewer. */
const threeComments = reviewThread({ path: "src/cache.ts", line: 4 }, [
	threadComment({
		login: "rev1",
		text: "Should this expire?",
		createdAt: "2026-01-03T09:00:00Z",
	}),
	threadComment({
		login: "lint-bot",
		bot: true,
		text: "Bot note on expiry",
		createdAt: "2026-01-03T10:00:00Z",
	}),
	threadComment({
		login: "octo-author",
		text: "Yes, after an hour",
		createdAt: "2026-01-03T11:00:00Z",
	}),
]);
/** The viewer (Octo_Cat) asked, the PR author answered: the viewer's turn. */
const viewersTurn = reviewThread({ path: "src/turn.ts", line: 2 }, [
	threadComment({
		login: "Octo_Cat",
		text: "Why a map?",
		createdAt: "2026-01-04T09:00:00Z",
	}),
	threadComment({
		login: "octo-author",
		text: "Lookups by key",
		createdAt: "2026-01-04T10:00:00Z",
	}),
]);
const resolvedThread = reviewThread(
	{ path: "src/done.ts", line: 1, isResolved: true },
	[
		threadComment({ login: "rev2", text: "Rename this" }),
		threadComment({ login: "octo-author", text: "Renamed" }),
	],
);

/** A thread card by the file its opener is on. */
const card = (page: Page, path: string) =>
	page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread")
		.filter({ has: page.getByTestId("thread-place").getByText(path) });

test("card shows the comment count and opens to every reply", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr({ threads: [threeComments, viewersTurn] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const thread = card(page, "src/cache.ts");
	await expect(
		thread.getByTestId("thread-head").getByRole("img", { name: "3 comments" }),
	).toBeVisible();
	// The opener shows; the replies wait behind a closed toggle.
	await expect(thread.getByTestId("thread-body")).toHaveText(
		"Should this expire?",
	);
	const toggle = thread.getByTestId("thread-more");
	await expect(toggle).toHaveAccessibleName("Show more, 2 replies");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(thread.getByTestId("thread-comment")).toHaveCount(0);
	expect((await toggle.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(40);
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	const replies = thread.getByTestId("thread-comment");
	await expect(replies).toHaveCount(2);
	await expect(replies.nth(0)).toContainText("lint-bot");
	await expect(replies.nth(0)).toContainText("Bot note on expiry");
	await expect(replies.nth(0).getByRole("img", { name: "bot" })).toBeVisible();
	await expect(replies.nth(1)).toContainText("octo-author");
	await expect(replies.nth(1)).toContainText("Yes, after an hour");
	await expect(replies.nth(1).locator("time")).toHaveCount(1);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await thread.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/thread-replies-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	// After the replies, the reply box and Resolve.
	await expect(thread.getByTestId("thread-actions")).toBeVisible();
	// Closed again, the replies go.
	await toggle.click();
	await expect(replies).toHaveCount(0);
});

test("your turn dot shows only where the viewer is in the attention set", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({ threads: [threeComments, viewersTurn] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const turn = card(page, "src/turn.ts").getByTestId("thread-head");
	await expect(turn.getByRole("img", { name: "Your turn" })).toBeVisible();
	await expect(
		card(page, "src/cache.ts").getByRole("img", { name: "Your turn" }),
	).toHaveCount(0);
	// Named by its tooltip too.
	await turn.getByRole("img", { name: "Your turn" }).hover();
	await expect(page.locator('[role="tooltip"]:not([hidden])')).toHaveText(
		"Your turn",
	);
});

test("resolved thread is marked resolved in its header", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr({ threads: [threeComments, resolvedThread] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const humans = page.getByRole("region", { name: "Human reviews" });
	await humans
		.getByRole("radiogroup", { name: "Threads shown" })
		.getByText("1 resolved")
		.click();
	const head = card(page, "src/done.ts").getByTestId("thread-head");
	await expect(head).toContainText("Resolved thread by rev2");
	// A green check and the word in green, not only a quieter card.
	const word = head.getByText("Resolved", { exact: true });
	await expect(word).toBeVisible();
	const [wordColor, okColor] = await Promise.all([
		word.evaluate((el) => getComputedStyle(el).color),
		page.evaluate(() => {
			const probe = document.createElement("span");
			probe.className = "text-ok";
			document.body.append(probe);
			const c = getComputedStyle(probe).color;
			probe.remove();
			return c;
		}),
	]);
	expect(wordColor).toBe(okColor);
	await expect(head.locator("svg.octicon-check-circle")).toHaveCSS(
		"color",
		okColor,
	);
	await expect(head.getByRole("img", { name: "Your turn" })).toHaveCount(0);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await head.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/thread-resolved-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
});

test("slow comments show a spinner, then the replies", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({ threads: [threeComments] });
	p.editScenario((s) => {
		s.hold = ["comments"];
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const thread = card(page, "src/cache.ts");
	await thread.getByRole("button", { name: "2 replies" }).click();
	await expect(
		thread.getByRole("status", { name: "Loading comments" }),
	).toBeVisible();
	release(p.scenarioPath, "comments");
	await expect(thread.getByTestId("thread-comment")).toHaveCount(2, {
		timeout: 15_000,
	});
	await expect(
		thread.getByRole("status", { name: "Loading comments" }),
	).toHaveCount(0);
});

test("a thread deleted after the list was read: the comments answer says deleted, never an endless spinner", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({ threads: [threeComments] });
	const id = `T${p.number}-0`;
	p.editScenario((s) => {
		s.deletedThreads = [id];
		// The cards' text waits: the toggle opens before it comes.
		s.hold = ["threadContent"];
	});
	const answered = page.waitForResponse((r) => r.url().includes("/comments?"));
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const thread = card(page, "src/cache.ts");
	await thread.getByRole("button", { name: "2 replies" }).click();
	await expect(
		thread.getByRole("status", { name: "Loading comments" }),
	).toBeVisible();
	release(p.scenarioPath, "threadContent");
	// The comments endpoint is the path under test: it says deleted.
	const body = (await (await answered).json()) as {
		threads: { threadId: string; unavailable?: string }[];
	};
	expect(body.threads.find((t) => t.threadId === id)?.unavailable).toBe(
		"deleted",
	);
	await expect(
		thread.getByRole("status", { name: "Loading comments" }),
	).toHaveCount(0, { timeout: 10_000 });
	await expect(thread.getByText("Deleted on GitHub").first()).toBeVisible();
	// Once the card knows, it says so once, in the opener's place.
	await expect(thread.getByTestId("thread-body-unavailable")).toHaveText(
		"Deleted on GitHub",
		{ timeout: 10_000 },
	);
	await expect(thread.getByRole("button", { name: /repl/ })).toHaveCount(0);
});

test("comments are read before a card is opened", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({ threads: [resolvedThread, threeComments] });
	p.editScenario((s) => {
		s.commentsDelayMs = 1500;
	});
	// Any spinner the page ever shows is noted.
	await page.addInitScript(() => {
		new MutationObserver(() => {
			if (document.querySelector('[data-testid="comments-loading"]')) {
				(window as unknown as { sawSpinner: boolean }).sawSpinner = true;
			}
		}).observe(document, { childList: true, subtree: true });
	});
	const first = page.waitForRequest((r) => r.url().includes("/comments?"));
	const answered = page.waitForResponse((r) => r.url().includes("/comments?"));
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	// Asked for with nothing clicked, the listed (unresolved) thread first.
	const ids = new URL((await first).url()).searchParams.get("ids")?.split(",");
	expect(ids?.[0]).toBe(`T${p.number}-1`);
	expect(ids).toContain(`T${p.number}-0`);
	await answered;
	const thread = card(page, "src/cache.ts");
	await thread.getByRole("button", { name: "2 replies" }).click();
	// Already there: no spinner, ever (sawSpinner), however slow the page.
	await expect(thread.getByTestId("thread-comment")).toHaveCount(2);
	expect(
		await page.evaluate(
			() => (window as unknown as { sawSpinner?: boolean }).sawSpinner ?? false,
		),
	).toBe(false);
});

test("the viewer's own pending reply gets a toggle, marked pending", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({
		threads: [
			reviewThread({ path: "src/draft.ts", line: 1 }, [
				threadComment({ login: "rev1", text: "Why?" }),
				threadComment({ login: "Octo_Cat", text: "My draft", pending: true }),
			]),
		],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const thread = card(page, "src/draft.ts");
	// Published, the thread has one comment; the draft is the viewer's own.
	await expect(
		thread.getByTestId("thread-head").getByRole("img", { name: "1 comment" }),
	).toBeVisible();
	const toggle = thread.getByRole("button", {
		name: "Show more, 1 reply, 1 pending, only you see it",
		exact: true,
	});
	await expect(toggle).toBeVisible();
	await expect(toggle.getByTestId("replies-pending")).toBeVisible();
	await toggle.click();
	const reply = thread.getByTestId("thread-comment");
	await expect(reply).toHaveCount(1);
	await expect(reply).toContainText("My draft");
	await expect(
		reply.getByRole("img", { name: "Pending, only you see it" }),
	).toBeVisible();
});

test("a closed card's Resolve, at the end of its Show more row, resolves without opening it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const p = await pr({
		threads: [
			reviewThread({ path: "src/cache.ts", line: 42 }, [
				threadComment({ login: "rev1", text: "Points" }),
				threadComment({ login: "octo-author", text: "Done" }),
			]),
			reviewThread({ path: "src/other.ts", line: 1 }, [
				threadComment({ login: "rev1", text: "Another" }),
			]),
		],
	});
	const resolved = () => {
		const sc = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as {
			prs: Record<
				number,
				{
					graphql?: { reviewThreads?: { path: string; isResolved: boolean }[] };
				}
			>;
		};
		return sc.prs[p.number]?.graphql?.reviewThreads?.find(
			(t) => t.path === "src/cache.ts",
		)?.isResolved;
	};
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const humans = page.getByRole("region", { name: "Human reviews" });
	const card = humans.getByTestId("thread").filter({ hasText: "src/cache.ts" });
	const more = card.getByTestId("thread-more");
	await expect(more).toHaveAttribute("aria-expanded", "false");
	const resolve = card.getByRole("button", { name: "Resolve", exact: true });
	await expect(resolve).toBeVisible();
	await expect(
		card.getByTestId("thread-more-row").getByTestId("resolve-button"),
	).toBeVisible();
	// On the toggle's row, at its right end, a finger's size.
	const r = await resolve.boundingBox();
	const t = await more.boundingBox();
	const c = await card.boundingBox();
	if (!r || !t || !c) throw new Error("no boxes");
	expect(r.height).toBeGreaterThanOrEqual(40);
	expect(r.width).toBeGreaterThanOrEqual(40);
	expect(
		Math.abs(r.y + r.height / 2 - (t.y + t.height / 2)),
	).toBeLessThanOrEqual(4);
	expect(r.x).toBeGreaterThanOrEqual(t.x + t.width);
	expect(c.x + c.width - (r.x + r.width)).toBeLessThanOrEqual(80);
	// The icon alone on a phone, the word beside it on a desktop.
	await expect(resolve).toHaveText(isMobile ? "" : "Resolve", {
		useInnerText: true,
	});
	await expectNoPageOverflow(page);
	// Opened: one Resolve, in the actions row; closed again, back on the row.
	await more.click();
	await expect(card.getByTestId("resolve-button")).toHaveCount(1);
	await expect(
		card.getByTestId("thread-actions").getByTestId("resolve-button"),
	).toBeVisible();
	await more.click();
	await expect(card.getByTestId("thread-actions")).toHaveCount(0);
	await expect(card.getByTestId("resolve-button")).toHaveCount(1);
	// Pressed closed: GitHub's thread resolved, the card off to Resolved.
	await resolve.click();
	await expect.poll(resolved).toBe(true);
	await expect(humans.getByTestId("thread")).toHaveCount(1);
	await expect(humans.getByRole("radio", { name: "1 resolved" })).toBeVisible();
});

test("each section label sits between two hidden flourishes, on one line", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	// The narrowest phone we support: the flourishes shrink, the label stays whole.
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr({ overview: { title: "Add widgets" } });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	for (const label of [
		"What it does",
		"Who's on it",
		"Is it ready",
		"Timeline",
	]) {
		const region = page.getByRole("region", { name: label });
		// The flourishes add nothing to the heading's name.
		const heading = region.getByRole("heading", { level: 2, name: label });
		await expect(heading).toHaveAccessibleName(label);
		const flourishes = heading.getByTestId("flourish");
		await expect(flourishes).toHaveCount(2);
		for (const f of await flourishes.all()) {
			await expect(f).toBeVisible();
			await expect(f).toHaveAttribute("aria-hidden", "true");
			expect(await f.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe(
				"none",
			);
		}
		// Left, label, right; the label on one line, the right one mirrored back.
		const left = flourishes.first();
		const right = flourishes.last();
		const text = heading.getByText(label, { exact: true });
		const [l, t, r] = await Promise.all(
			[left, text, right].map((x) => x.boundingBox()),
		);
		expect(l && t && r).toBeTruthy();
		if (!l || !t || !r) return;
		expect(l.x + l.width).toBeLessThanOrEqual(t.x);
		expect(t.x + t.width).toBeLessThanOrEqual(r.x);
		expect(await text.evaluate((el) => el.getClientRects().length)).toBe(1);
		const lineHeight = await text.evaluate((el) =>
			Number.parseFloat(getComputedStyle(el).lineHeight),
		);
		expect(t.height).toBeLessThan(lineHeight * 1.5);
		const headingBox = await heading.boundingBox();
		expect(headingBox).toBeTruthy();
		if (!headingBox) return;
		expect(l.x).toBeGreaterThanOrEqual(headingBox.x);
		expect(r.x + r.width).toBeLessThanOrEqual(headingBox.x + headingBox.width);
	}
	await expectNoPageOverflow(page);
});

test("empty answers on the Overview carry the skull glyph, their text unchanged", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({ overview: { body: "" }, bodyHTML: "", threads: [] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const what = page.getByRole("region", { name: "What it does" });
	const who = page.getByRole("region", { name: "Who's on it" });
	const bots = page.getByRole("region", { name: "Bot reviews" });
	const cases = [
		what.getByText("No description", { exact: true }),
		who.getByText("None", { exact: true }).first(),
		bots.getByText("No threads", { exact: true }),
	];
	for (const text of cases) {
		await expect(text).toBeVisible();
		const glyph = text.getByTestId("skull-glyph");
		await expect(glyph).toHaveAttribute("aria-hidden", "true");
		// 1em, beside the text: no taller than the line.
		const g = await glyph.boundingBox();
		const t = await text.boundingBox();
		expect(g && t && g.height <= t.height).toBe(true);
	}
});
