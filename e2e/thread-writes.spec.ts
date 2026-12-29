import { readFileSync } from "node:fs";
import type { Locator, Page, Request } from "@playwright/test";
import { FADE_MS } from "../src/web/threads/threadWrites";
import {
	release,
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import {
	expectNoPageOverflow,
	fileSection,
	openFiles,
	sideBySide,
	tapFilesButton,
} from "./files-ui";
import {
	expect,
	installClock,
	type Pr,
	type PrOptions,
	reloadClosed,
	reviewPage,
	test,
} from "./fixtures";

/**
 * Replying and resolving, written to the fake gh (its writes persist in the
 * scenario file, so a reload reads them back). The viewer is Octo_Cat.
 * Two open threads on new.txt (line 1) and a.txt (line 2), by rev1, no
 * replies yet.
 */
const base = "2026-01-01T00:00:00Z";
const fixture: PrOptions = {
	baseDate: base,
	files: [
		{
			message: "PR change",
			files: {
				"a.txt": `${Array.from({ length: 30 }, (_, i) =>
					i === 1 ? "line 2 changed" : `line ${i + 1}`,
				).join("\n")}\n`,
				"new.txt": "new\n",
			},
			date: "2026-01-02T00:00:00Z",
		},
	],
};

async function setup(
	pr: (opts?: PrOptions) => Promise<Pr>,
	scenario: Partial<Scenario> = {},
	reviews: unknown[] = [],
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
			reviewThread({ path: "a.txt", line: 2, subjectType: "LINE" }, [
				threadComment({
					login: "rev1",
					text: "Changed how?",
					createdAt: "2026-01-02T08:00:00Z",
					commit: head,
					diffHunk: "@@ -1,2 +1,2 @@\n line 1\n-line 2\n+line 2 changed",
				}),
			]),
		];
		graph.reviews = reviews;
		Object.assign(s, scenario);
	});
	return p;
}

/** Replies to the thread in the fake gh's store, by text. */
function storedReplies(p: Pr, text: string): number {
	const s = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	const threads = (s.prs[p.number]?.graphql?.reviewThreads ?? []) as {
		comments: { nodes: { body?: string; bodyText?: string }[] };
	}[];
	return threads
		.flatMap((t) => t.comments.nodes)
		.filter((c) => (c.body ?? c.bodyText) === text).length;
}

/** Whether the fake gh has the thread on `path` resolved. */
function storedResolved(p: Pr, path: string): boolean | undefined {
	const s = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	const threads = (s.prs[p.number]?.graphql?.reviewThreads ?? []) as {
		path: string;
		isResolved: boolean;
	}[];
	return threads.find((t) => t.path === path)?.isResolved;
}

const humans = (page: Page) =>
	page.getByRole("region", { name: "Human reviews" });
const card = (page: Page, path: string) =>
	humans(page).getByTestId("thread").filter({ hasText: path });

/** Opens a card's one "Show more": its replies, reply box and Resolve. */
async function openCard(c: Locator) {
	const more = c.getByTestId("thread-more");
	if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
	await expect(more).toHaveAttribute("aria-expanded", "true");
}

/** Opens a card and gives its reply box. */
async function openReply(c: Locator) {
	await openCard(c);
	const box = c.getByRole("textbox", { name: "Reply" });
	await expect(box).toBeVisible();
	return box;
}

/** a.txt's new line 2, where its thread is. */
const line2 = (section: Locator) =>
	section.locator('tr[data-testid="diff-line"][data-new-no="2"]');

const send = (scope: Locator) =>
	scope.getByTestId("reply-box").getByRole("button", { name: "Reply" });

test("reply from an Overview card: shown at once, still there after a reload", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	// GitHub answers the reply once the test has seen it sending.
	const p = await setup(pr, { hold: ["reply"] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	const box = await openReply(c);
	// One line until focused, then it grows.
	const closed = (await box.boundingBox())?.height ?? 0;
	await box.click();
	await box.fill("Kept on purpose");
	expect((await box.boundingBox())?.height ?? 0).toBeGreaterThan(closed);
	expect((await send(c).boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(40);
	await box.press("Control+Enter");
	await expect(box).toHaveValue("");
	const sending = c.getByTestId("thread-comment-sending");
	await expect(sending).toContainText("Kept on purpose");
	await expect(sending.getByRole("img", { name: "Sending" })).toBeVisible();
	release(p.scenarioPath, "reply");
	// GitHub's answer replaces it.
	await expect(sending).toHaveCount(0);
	await expect(
		c.getByTestId("thread-comment").filter({ hasText: "Kept on purpose" }),
	).toHaveCount(1);
	await expect(c.getByRole("img", { name: "2 comments" })).toBeVisible();
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await c.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/thread-reply-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	await page.reload();
	const again = card(page, "new.txt");
	await expect(again.getByRole("img", { name: "2 comments" })).toBeVisible();
	await again.getByRole("button", { name: "Show more, 1 reply" }).click();
	await expect(
		again.getByTestId("thread-comment").filter({ hasText: "Kept on purpose" }),
	).toHaveCount(1);
	expect(storedReplies(p, "Kept on purpose")).toBe(1);
});

test("a reply is answered while GitHub's read-back of the thread is held (CAR-419)", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	const box = await openReply(c);
	// The page's comments are in: from here only the write's re-read reads them.
	await expect(c).toContainText("Why new?");
	const reads =
		/node\(id: \$id\) \{\s*\.\.\. on PullRequestReviewThread|nodes\(ids: \[/g;
	const rereads = () => (p.ghLog().match(reads) ?? []).length;
	const before = rereads();
	p.editScenario((x) => {
		x.hold = ["thread", "threadContent"];
	});
	await box.fill("No wait");
	await box.press("Control+Enter");
	// GitHub's answer to the post is the page's: posted, no longer sending.
	await expect(
		c.getByTestId("thread-comment").filter({ hasText: "No wait" }),
	).toHaveCount(1);
	await expect(c.getByTestId("thread-comment-sending")).toHaveCount(0);
	await expect(c.getByRole("img", { name: "2 comments" })).toBeVisible();
	// The read-back is out, held, all the while.
	await expect.poll(rereads).toBeGreaterThan(before);
	release(p.scenarioPath, "thread");
	release(p.scenarioPath, "threadContent");
	await page.reload();
	const again = card(page, "new.txt");
	await again.getByRole("button", { name: "Show more, 1 reply" }).click();
	await expect(
		again.getByTestId("thread-comment").filter({ hasText: "No wait" }),
	).toHaveCount(1);
	expect(storedReplies(p, "No wait")).toBe(1);
});

test("a short card's toggle says Reply; on a phone the closed box, Resolve and the agent handle share a line", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	const more = c.getByTestId("thread-more");
	// Nothing more to read: it opens only to the box and Resolve.
	await expect(more).toHaveAccessibleName("Reply");
	// Centred in the card, 40px tall.
	const cardBox = await c.boundingBox();
	const moreBox = await more.boundingBox();
	if (!cardBox || !moreBox) throw new Error("not laid out");
	expect(
		Math.abs(moreBox.x + moreBox.width / 2 - (cardBox.x + cardBox.width / 2)),
	).toBeLessThanOrEqual(2);
	expect(moreBox.height).toBeGreaterThanOrEqual(40);
	await more.click();
	await expect(more).toHaveAccessibleName("Hide");
	const box = c.getByRole("textbox", { name: "Reply" });
	const resolve = c.getByRole("button", { name: "Resolve", exact: true });
	const rect = async (l: Locator) => {
		const b = await l.boundingBox();
		if (!b) throw new Error("not laid out");
		return b;
	};
	// Closed and empty: one line on a desktop and a phone alike, Resolve
	// and the agent's handle beside the box (narrow on a phone), its hint
	// clipped inside it, never under the send button.
	let b = await rect(box);
	let r = await rect(resolve);
	const handle = await rect(c.getByTestId("thread-agent-button"));
	const closedWidth = b.width;
	expect(r.x).toBeGreaterThanOrEqual(b.x + b.width);
	expect(Math.abs(r.y + r.height - (b.y + b.height))).toBeLessThanOrEqual(2);
	expect(handle.x).toBeGreaterThanOrEqual(r.x + r.width);
	expect(
		Math.abs(handle.y + handle.height - (r.y + r.height)),
	).toBeLessThanOrEqual(2);
	expect(handle.height).toBeGreaterThanOrEqual(40);
	expect(handle.width).toBeGreaterThanOrEqual(40);
	const hint = await c.getByText("Reply…", { exact: true }).evaluate((el) => {
		const clip = el.parentElement;
		if (!clip) throw new Error("no hint box");
		const box = clip.getBoundingClientRect();
		return {
			right: box.right,
			clipped: getComputedStyle(clip).overflow === "hidden",
		};
	});
	expect(hint.clipped).toBe(true);
	expect(hint.right).toBeLessThanOrEqual(b.x + b.width);
	expect(r.height).toBeGreaterThanOrEqual(40);
	expect((await rect(send(c))).height).toBeGreaterThanOrEqual(40);
	const overflow = () =>
		page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		);
	expect(await overflow()).toBeLessThanOrEqual(0);
	// Focused: on a phone the box takes the width and Resolve goes below;
	// on a desktop it stays beside.
	await box.click();
	await box.fill("Thinking");
	b = await rect(box);
	r = await rect(resolve);
	if (isMobile) {
		expect(r.y).toBeGreaterThanOrEqual(b.y + b.height);
		// Tapped, the narrow box widens to the line.
		expect(b.width).toBeGreaterThan(closedWidth);
	} else {
		expect(r.x).toBeGreaterThanOrEqual(b.x + b.width);
	}
	expect(r.height).toBeGreaterThanOrEqual(40);
	expect(await overflow()).toBeLessThanOrEqual(0);
	// A draft keeps it open, focused or not.
	await box.press("Escape");
	expect((await rect(resolve)).y).toBe(r.y);
});

test("reply with Write / Preview: the toggle above Send, level with the box; previewed, then sent as typed", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const p = await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	const box = await openReply(c);
	const rect = async (l: Locator) => {
		const b = await l.boundingBox();
		if (!b) throw new Error("not laid out");
		return b;
	};
	const toggle = c.getByTestId("preview-toggle");
	// Empty, focused or not: nothing to preview. Open, the toggle's slot is
	// kept (unseen), so typing never narrows the box.
	await expect(toggle).toHaveCount(0);
	await box.click();
	await expect(toggle).toBeHidden();
	const emptyWidth = (await rect(box)).width;
	const text = "Kept **on purpose**";
	await box.fill(text);
	await expect(toggle).toBeVisible();
	expect(Math.abs((await rect(box)).width - emptyWidth)).toBeLessThanOrEqual(1);
	const write = toggle.getByRole("button", { name: "Write" });
	const preview = toggle.getByRole("button", { name: "Preview" });
	await expect(write).toHaveAttribute("aria-pressed", "true");
	for (const b of [write, preview]) {
		const r = await rect(b);
		expect(r.width).toBeGreaterThanOrEqual(40);
		expect(r.height).toBeGreaterThanOrEqual(40);
	}
	/** The toggle's top at the box's top, Send's bottom at its bottom (±1px). */
	const aligned = async (field: Locator) => {
		const f = await rect(field);
		const t = await rect(toggle);
		const sb = await rect(send(c));
		expect(f.height).toBeGreaterThanOrEqual(84);
		expect(Math.abs(t.y - f.y)).toBeLessThanOrEqual(1);
		expect(Math.abs(sb.y + sb.height - (f.y + f.height))).toBeLessThanOrEqual(
			1,
		);
		return f;
	};
	const inWrite = await aligned(box);
	const overflow = () =>
		page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		);
	expect(await overflow()).toBeLessThanOrEqual(0);
	await preview.click();
	const shown = c.getByTestId("comment-preview");
	await expect(shown.locator("strong")).toHaveText("on purpose");
	await expect(box).toBeHidden();
	const inPreview = await aligned(shown);
	// Shorter content than the box: nothing below moves.
	expect(
		Math.abs(inPreview.y + inPreview.height - (inWrite.y + inWrite.height)),
	).toBeLessThanOrEqual(1);
	expect(await overflow()).toBeLessThanOrEqual(0);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await c.scrollIntoViewIfNeeded();
		await page.screenshot({
			path: `${shots}/reply-preview-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	await send(c).click();
	await expect(
		c.getByTestId("thread-comment").filter({ hasText: "on purpose" }),
	).toHaveCount(1);
	await expect.poll(() => storedReplies(p, text)).toBe(1);
});

test("reply and resolve from Files changed", async ({ page, pr, startCrb }) => {
	const p = await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = fileSection(page, "a.txt");
	await section.getByRole("button", { name: "Expand file" }).click();
	const bubble = line2(section).getByRole("button", {
		name: /^1 comment on line 2/,
	});
	await bubble.click();
	const thread = section.getByTestId("files-thread");
	const box = thread.getByRole("textbox", { name: "Reply" });
	await box.fill("From the diff");
	await send(thread).click();
	await expect(
		thread.getByTestId("thread-comment").filter({ hasText: "From the diff" }),
	).toHaveCount(1);
	await thread.getByRole("button", { name: "Resolve" }).click();
	// Closed down to its bubble, which says resolved and has the focus.
	await expect(thread).toHaveCount(0);
	const resolvedBubble = section.getByRole("button", {
		name: /^2 comments on line 2, resolved/,
	});
	await expect(resolvedBubble).toBeFocused();
	await resolvedBubble.click();
	await expect(thread).toHaveAttribute("aria-label", /^Resolved thread/);
	await expect(thread.getByRole("button", { name: "Unresolve" })).toBeVisible();
	await expect.poll(() => storedReplies(p, "From the diff")).toBe(1);
	// On GitHub before the reload reads it back.
	await expect.poll(() => storedResolved(p, "a.txt")).toBe(true);
	await reloadClosed(page);
	await fileSection(page, "a.txt")
		.getByRole("button", { name: "Expand file" })
		.click();
	await expect(
		line2(fileSection(page, "a.txt")).getByRole("button", {
			name: /^2 comments on line 2, resolved/,
		}),
	).toBeVisible();
	// And back.
	await line2(fileSection(page, "a.txt"))
		.getByRole("button", { name: /^2 comments on line 2/ })
		.click();
	await fileSection(page, "a.txt")
		.getByTestId("files-thread")
		.getByRole("button", { name: "Unresolve" })
		.click();
	await expect(
		line2(fileSection(page, "a.txt")).getByRole("button", {
			name: /^2 comments on line 2, resolved/,
		}),
	).toHaveCount(0);
	await expect.poll(() => storedResolved(p, "a.txt")).toBe(false);
	await reloadClosed(page);
	await fileSection(page, "a.txt")
		.getByRole("button", { name: "Expand file" })
		.click();
	await expect(
		line2(fileSection(page, "a.txt")).getByRole("button", {
			name: /^2 comments on line 2/,
		}),
	).toBeVisible();
	await expect(
		line2(fileSection(page, "a.txt")).getByRole("button", {
			name: /^2 comments on line 2, resolved/,
		}),
	).toHaveCount(0);
});

for (const view of ["unified", "side-by-side"] as const) {
	test(`Resolve in Files changed closes the thread to its bubble (${view})`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		// The resolve's read-back waits: closed before GitHub's answer is in.
		const p = await setup(pr, { hold: ["thread"] });
		const s = await startCrb();
		await openFiles(page, s.url);
		if (view === "side-by-side") await sideBySide(page, true);
		const section = fileSection(page, "a.txt");
		await section.getByRole("button", { name: "Expand file" }).click();
		// Side by side on a phone, a row's bubbles sit in a row of their own.
		const bubble = section
			.getByRole("button", { name: /^1 comment on line 2/ })
			.last();
		await bubble.click();
		const thread = section.getByTestId("files-thread");
		await expect(thread).toHaveAttribute("aria-label", /^Unresolved thread/);
		const resolve = thread.getByRole("button", {
			name: "Resolve",
			exact: true,
		});
		// Measured once the click's own scroll is done: Resolve mid-screen,
		// clear of the phone's floating Files button (else the click scrolls
		// again to reach it, after the measure).
		await resolve.evaluate((el) => el.scrollIntoView({ block: "center" }));
		const top = (await bubble.boundingBox())?.y ?? Number.NaN;
		await resolve.click();
		await expect(thread).toHaveCount(0);
		const closed = section
			.getByRole("button", { name: /^1 comment on line 2, resolved/ })
			.last();
		await expect(closed).toHaveAttribute("aria-expanded", "false");
		await expect(closed).toBeFocused();
		// The bubble stays where it was: the page didn't jump.
		expect((await closed.boundingBox())?.y).toBeCloseTo(top, 0);
		await expectNoPageOverflow(page);
		await expect.poll(() => storedResolved(p, "a.txt")).toBe(true);
		release(p.scenarioPath, "thread");
		// Opened again: the thread, resolved.
		await closed.click();
		await expect(thread).toHaveAttribute("aria-label", /^Resolved thread/);
		await expect(
			thread.getByRole("button", { name: "Unresolve" }),
		).toBeVisible();
		// Unresolve closes nothing.
		await thread.getByRole("button", { name: "Unresolve" }).click();
		await expect(thread).toHaveAttribute("aria-label", /^Unresolved thread/);
		await expect.poll(() => storedResolved(p, "a.txt")).toBe(false);
	});
}

for (const view of ["unified", "side-by-side"] as const) {
	test(`Resolve beside a closed diff bubble: one click, never opening it (CAR-525, ${view})`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		const p = await setup(pr);
		const s = await startCrb();
		await openFiles(page, s.url);
		if (view === "side-by-side") await sideBySide(page, true);
		const section = fileSection(page, "a.txt");
		await section.getByRole("button", { name: "Expand file" }).click();
		// Side by side on a phone, a row's bubbles sit in a row of their own.
		const bubble = section
			.getByRole("button", { name: /^1 comment on line 2/ })
			.last();
		await expect(bubble).toHaveAttribute("aria-expanded", "false");
		const resolve = section
			.getByRole("button", { name: "Resolve", exact: true })
			.last();
		await expect(resolve).toBeVisible();
		// Right beside the bubble, a 40px target on a phone.
		const r = await resolve.boundingBox();
		const b = await bubble.boundingBox();
		expect(
			r && b && Math.abs(r.y + r.height / 2 - (b.y + b.height / 2)),
		).toBeLessThan(1);
		expect(r && b && b.x - (r.x + r.width)).toBeLessThan(8);
		expect(r?.width).toBeGreaterThanOrEqual(40);
		if (isMobile) expect(r?.height).toBeGreaterThanOrEqual(40);
		await resolve.click();
		await expect.poll(() => storedResolved(p, "a.txt")).toBe(true);
		const closed = section
			.getByRole("button", { name: /^1 comment on line 2, resolved/ })
			.last();
		await expect(closed).toHaveAttribute("aria-expanded", "false");
		await expect(section.getByTestId("files-thread")).toHaveCount(0);
		await expectNoPageOverflow(page);
		// And back, from the same place.
		await section
			.getByRole("button", { name: "Unresolve", exact: true })
			.last()
			.click();
		await expect.poll(() => storedResolved(p, "a.txt")).toBe(false);
		await expect(section.getByTestId("files-thread")).toHaveCount(0);
		// Opened, the thread's own Resolve stands in for the one beside it.
		await bubble.click();
		await expect(section.getByTestId("files-thread")).toHaveCount(1);
		await expect(
			section.getByRole("button", { name: "Resolve", exact: true }),
		).toHaveCount(1);
	});
}

// Side by side, where code wraps (unified keeps a line on one row and
// scrolls it sideways).
for (const view of ["side-by-side"] as const) {
	test(`a wrapped commented line never rewraps as its bubble opens and closes (CAR-525, ${view})`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
		const p = await pr({
			baseDate: base,
			files: [
				{
					message: "PR change",
					files: { "a.txt": `line 1\n${long}\nline 3\n` },
					date: "2026-01-02T00:00:00Z",
				},
			],
		});
		const head = p.repo.shas.at(-1) ?? "";
		p.editScenario((s) => {
			const graph = s.prs[p.number]?.graphql;
			if (!graph) throw new Error("no PR in the scenario");
			graph.reviewThreads = [
				reviewThread({ path: "a.txt", line: 2, subjectType: "LINE" }, [
					threadComment({
						login: "rev1",
						text: "So long?",
						createdAt: "2026-01-02T08:00:00Z",
						commit: head,
						diffHunk: "@@ -0,0 +1,3 @@\n+line 1",
					}),
				]),
			];
		});
		const s = await startCrb();
		await openFiles(page, s.url);
		await sideBySide(page, true);
		const section = fileSection(page, "a.txt");
		await section.getByRole("button", { name: "Expand file" }).click();
		const bubble = section
			.getByRole("button", { name: /^1 comment on line 2/ })
			.last();
		await expect(bubble).toBeVisible();
		await expect(
			section.getByRole("button", { name: "Resolve", exact: true }).last(),
		).toBeVisible();
		// The line's text, as laid out: each visual line's box, in its cell.
		const cell = section
			.locator(
				'tr[data-testid="diff-line"][data-new-no="2"] td[data-testid="code"]',
			)
			.last();
		const lines = () =>
			cell.evaluate((td) => {
				const box = td.getBoundingClientRect();
				const walk = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
				const rects: DOMRect[] = [];
				for (let n = walk.nextNode(); n; n = walk.nextNode()) {
					// The code's characters, not the bubbles' counts.
					if (n.parentElement?.closest("button")) continue;
					const range = document.createRange();
					range.selectNodeContents(n);
					rects.push(...range.getClientRects());
				}
				return rects
					.filter((r) => r.width > 0)
					.map((r) => [
						Math.round(r.left - box.left),
						Math.round(r.top - box.top),
						Math.round(r.width),
					]);
			});
		const closed = await lines();
		// It wraps: the test means something.
		expect(new Set(closed.map(([, top]) => top)).size).toBeGreaterThan(1);
		await bubble.click();
		await expect(section.getByTestId("files-thread")).toHaveCount(1);
		expect(await lines()).toEqual(closed);
		await bubble.click();
		await expect(section.getByTestId("files-thread")).toHaveCount(0);
		expect(await lines()).toEqual(closed);
	});
}

test("Resolve on a Threads tab row: one click, never going to the thread (CAR-525)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const p = await setup(pr);
	const s = await startCrb();
	await openFiles(page, s.url);
	let side = page.locator("body");
	if (isMobile) {
		await tapFilesButton(page);
		side = page.getByRole("dialog", { name: "Files" });
		await expect(side).toBeVisible();
	}
	await side
		.getByRole("tablist", { name: "Sidebar" })
		.getByRole("tab", { name: /^Threads/ })
		.click();
	const people = side.getByRole("region", { name: "People", exact: true });
	const row = people.getByTestId("threads-row").filter({ hasText: "a.txt" });
	const resolve = row.getByRole("button", { name: "Resolve", exact: true });
	await expect(resolve).toBeVisible();
	const box = await resolve.boundingBox();
	expect(box?.width).toBeGreaterThanOrEqual(40);
	if (isMobile) expect(box?.height).toBeGreaterThanOrEqual(40);
	const url = page.url();
	await resolve.click();
	await expect.poll(() => storedResolved(p, "a.txt")).toBe(true);
	// Resolved rows hide until Show resolved; the press went nowhere.
	await expect(row).toHaveCount(0);
	expect(page.url()).toBe(url);
	await expect(side).toBeVisible();
	await expectNoPageOverflow(page);
	await side.getByRole("button", { name: "Show resolved" }).click();
	await row.getByRole("button", { name: "Unresolve", exact: true }).click();
	await expect.poll(() => storedResolved(p, "a.txt")).toBe(false);
});

test("a reload while an unresolve is read back shows it unresolved at once", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr);
	p.editScenario((s) => {
		const t = s.prs[p.number]?.graphql?.reviewThreads?.[1] as
			| { isResolved: boolean }
			| undefined;
		if (t) t.isResolved = true;
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = () => fileSection(page, "a.txt");
	await section().getByRole("button", { name: "Expand file" }).click();
	const resolvedBubble = () =>
		line2(section()).getByRole("button", {
			name: /^1 comment on line 2, resolved/,
		});
	await resolvedBubble().click();
	const unresolve = section()
		.getByTestId("files-thread")
		.getByRole("button", { name: "Unresolve" });
	await expect(unresolve).toBeVisible();
	// The page's comments are in: from here only the write's re-read reads them.
	await expect(
		section().getByTestId("thread-comment").filter({ hasText: "Changed how?" }),
	).toHaveCount(1);
	const contentReads = () => (p.ghLog().match(/nodes\(ids: \[/g) ?? []).length;
	const before = contentReads();
	p.editScenario((x) => {
		x.hold = ["threadContent"];
	});
	await unresolve.click();
	// GitHub has it and the server's read-back of the thread is out, held.
	await expect.poll(contentReads).toBe(before + 1);
	expect(storedResolved(p, "a.txt")).toBe(false);
	await reloadClosed(page);
	await section().getByRole("button", { name: "Expand file" }).click();
	// Answered without waiting for the read-back.
	await expect(
		line2(section()).getByRole("button", { name: /^1 comment on line 2/ }),
	).toBeVisible();
	await expect(resolvedBubble()).toHaveCount(0);
	release(p.scenarioPath, "threadContent");
});

test("resolve from an Overview card fades, then moves; unresolve brings it back", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	await installClock(page);
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	// Closed, Resolve is on the card's Show more row; opened, the actions
	// row has it beside Send (one at a time).
	await expect(
		c.getByTestId("thread-more-row").getByTestId("resolve-button"),
	).toBeVisible();
	await openCard(c);
	await expect(c.getByTestId("resolve-button")).toHaveCount(1);
	const resolve = c.getByRole("button", { name: "Resolve", exact: true });
	await expect(resolve).toHaveText("Resolve");
	const size = await resolve.boundingBox();
	expect(size?.height ?? 0).toBeGreaterThanOrEqual(40);
	// The bigger action next to Send.
	const sendSize = await send(c).boundingBox();
	expect(size?.width ?? 0).toBeGreaterThan(sendSize?.width ?? 0);
	await resolve.click();
	await expect(c).toHaveAttribute("data-fading", "true");
	// The fade runs over FADE_MS, the removal timer's own delay: a hold at
	// full opacity, then down to 0 by 85%, so the card is fully faded before
	// it's removed. (Read off the animation: the page's clock is moved past
	// the timer below, and CSS animations don't follow it.)
	const fade = await c.evaluate((node) => {
		const a = node
			.getAnimations()
			.find((x) => (x as CSSAnimation).animationName === "thread-fade");
		const effect = a?.effect as KeyframeEffect | null | undefined;
		const frames = effect?.getKeyframes() ?? [];
		return {
			duration: effect?.getTiming().duration,
			frames: frames.map((f) => ({
				offset: f.computedOffset,
				opacity: Number(f.opacity),
			})),
		};
	});
	expect(fade.duration).toBe(FADE_MS);
	expect(fade.frames[0]).toEqual({ offset: 0, opacity: 1 });
	const zero = fade.frames.find((f: { opacity: number }) => f.opacity === 0);
	expect(zero?.offset ?? 1).toBeLessThanOrEqual(0.9);
	expect(fade.frames.at(-1)?.opacity).toBe(0);
	await expect(c.getByTestId("thread-head")).toContainText("Resolved thread");
	// Still in place, the toggle there to undo; then gone to the other list.
	await expect(c.getByRole("button", { name: "Unresolve" })).toBeVisible();
	await page.clock.fastForward(FADE_MS);
	await expect(c).toHaveCount(0);
	await humans(page)
		.getByRole("radiogroup", { name: "Threads shown" })
		.getByText("1 resolved")
		.click();
	const back = card(page, "new.txt");
	await openCard(back);
	await back.getByRole("button", { name: "Unresolve" }).click();
	await expect(back).toHaveAttribute("data-fading", "true");
	await page.clock.fastForward(FADE_MS);
	await expect(back).toHaveCount(0);
	await page.reload();
	await expect(
		humans(page).getByRole("radio", { name: "0 resolved" }),
	).toBeVisible();
	await expect(card(page, "new.txt")).toBeVisible();
});

test("undo during the fade keeps the card", async ({ page, pr, startCrb }) => {
	await setup(pr);
	const s = await startCrb();
	await installClock(page);
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	await openCard(c);
	await c.getByRole("button", { name: "Resolve" }).click();
	await c.getByRole("button", { name: "Unresolve" }).click();
	await expect(c).not.toHaveAttribute("data-fading");
	await page.clock.fastForward(FADE_MS);
	await expect(card(page, "new.txt")).toBeVisible();
	await expect(c.getByTestId("thread-head")).toContainText("Unresolved thread");
});

test("switching to Resolved during the fade: the card is there at once, not fading", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	await openCard(c);
	await c.getByRole("button", { name: "Resolve", exact: true }).click();
	await expect(c).toHaveAttribute("data-fading", "true");
	const choice = humans(page).getByRole("radiogroup", {
		name: "Threads shown",
	});
	await choice.getByText(/^\d+ resolved$/).click();
	const done = humans(page).getByRole("list", { name: "Resolved threads" });
	const moved = done.getByTestId("thread").filter({ hasText: "new.txt" });
	await expect(moved).toBeVisible({ timeout: 1000 });
	await expect(moved).not.toHaveAttribute("data-fading");
	await expect(moved.getByTestId("thread-head")).toContainText(
		"Resolved thread",
	);
	// And back the same way.
	await openCard(moved);
	await moved.getByRole("button", { name: "Unresolve" }).click();
	await expect(moved).toHaveAttribute("data-fading", "true");
	await choice.getByText(/^\d+ unresolved$/).click();
	const back = humans(page)
		.getByRole("list", { name: "Unresolved threads" })
		.getByTestId("thread")
		.filter({ hasText: "new.txt" });
	await expect(back).toBeVisible({ timeout: 1000 });
	await expect(back).not.toHaveAttribute("data-fading");
});

test("a failing reply keeps its text, with Retry", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/403/);
	const p = await setup(pr, { failNext: { op: "reply", status: 403 } });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	const box = await openReply(c);
	await box.fill("Try again");
	await send(c).click();
	const notice = page.getByTestId("refused-write");
	await expect(notice).toContainText("Reply · new.txt:1");
	await expect(box).toHaveValue("Try again");
	const drop = notice.getByRole("button", { name: "Drop reply" });
	const size = await drop.boundingBox();
	expect(size?.height ?? 0).toBeGreaterThanOrEqual(40);
	expect(size?.width ?? 0).toBeGreaterThanOrEqual(40);
	await notice.getByRole("button", { name: "Retry reply" }).click();
	await expect(notice).toHaveCount(0);
	await expect(page.getByTestId("refused-bar")).toHaveCount(0);
	await expect(box).toHaveValue("");
	await expect(
		c.getByTestId("thread-comment").filter({ hasText: "Try again" }),
	).toHaveCount(1);
	expect(storedReplies(p, "Try again")).toBe(1);
});

test("a pending review shows the warning and refuses replies with the link", async ({
	page,
	pr,
	startCrb,
	isMobile,
	expectConsoleError,
}) => {
	expectConsoleError(/409/);
	const p = await setup(pr, {}, [
		{
			author: { login: "Octo_Cat", __typename: "User" },
			state: "PENDING",
			submittedAt: null,
			createdAt: "2026-01-03T00:00:00Z",
		},
	]);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const who = page.getByRole("region", { name: "Who's on it" });
	const warning = who.getByTestId("pending-review-warning");
	await expect(warning).toContainText("Pending review on GitHub");
	await expect(
		warning.getByRole("link", { name: "Open on GitHub" }),
	).toHaveAttribute(
		"href",
		`https://github.com/${p.ownerRepo}/pull/${p.number}/files`,
	);
	const c = card(page, "new.txt");
	const box = await openReply(c);
	await box.fill("Blocked");
	await send(c).click();
	const notice = page.getByTestId("refused-write");
	await expect(notice).toContainText(
		"A pending review on GitHub blocks replies",
	);
	await expect(
		notice.getByRole("link", { name: "Open on GitHub" }),
	).toHaveAttribute(
		"href",
		`https://github.com/${p.ownerRepo}/pull/${p.number}/files`,
	);
	await expect(box).toHaveValue("Blocked");
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await page.screenshot({
			path: `${shots}/thread-pending-review-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	expect(storedReplies(p, "Blocked")).toBe(0);
});

test("no reply box or resolve toggle as of a cutoff", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr);
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (graph) {
			graph.commits = [
				{
					commit: {
						oid: p.repo.shas.at(-1),
						committedDate: "2026-01-02T00:00:00Z",
					},
				},
			];
		}
		sc.commits = { [p.repo.shas.at(-1) ?? ""]: { contexts: null } };
	});
	const s = await startCrb(undefined, ["--as-of", "2026-01-05T00:00:00Z"]);
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "new.txt");
	await expect(c).toBeVisible();
	await expect(c.getByRole("button", { name: "Resolve" })).toHaveCount(0);
	await expect(c.getByRole("button", { name: "Reply" })).toHaveCount(0);
	await expect(page.getByRole("textbox", { name: "Reply" })).toHaveCount(0);
});

test("a reload with an unconfirmed reply posts it once", async ({
	page,
	pr,
	startCrb,
}) => {
	// The post stays out until after the reload.
	const p = await setup(pr, { hold: ["reply"] });
	const s = await startCrb();
	await installClock(page);
	await page.goto(reviewPage(s.url, "details"));
	const asked: string[] = [];
	page.on("dialog", (d) => {
		asked.push(d.type());
		void d.accept();
	});
	const c = card(page, "new.txt");
	const box = await openReply(c);
	await box.fill("Survives a reload");
	await send(c).click();
	await expect(c.getByTestId("thread-comment-sending")).toBeVisible();
	// The reloaded page's posts, counted before each leaves the page (the
	// one before the reload is already out).
	const isPost = (r: Request) =>
		r.method() === "POST" && new URL(r.url()).pathname.endsWith("/replies");
	let posts = 0;
	await page.route("**/replies", (route) => {
		if (isPost(route.request())) posts++;
		return route.continue();
	});
	const resent = page.waitForResponse((r) => isPost(r.request()));
	await page.reload();
	// It didn't ask: its draft keeps it, and this page resends it.
	expect(asked).toEqual([]);
	release(p.scenarioPath, "reply");
	const again = card(page, "new.txt");
	await expect(again.getByRole("img", { name: "2 comments" })).toBeVisible({
		timeout: 10_000,
	});
	// Both the first post and the resend are answered: GitHub has it once.
	await resent;
	await expect.poll(() => storedReplies(p, "Survives a reload")).toBe(1);
	// And no retry later posts it again: past any retry, then a request
	// of the page's own goes out after whatever the jump started, so a
	// second post would have reached the route by the time it is answered.
	await page.clock.fastForward("01:00");
	await page.evaluate(() => fetch(location.href, { method: "HEAD" }));
	await expect(again.getByTestId("thread-comment-sending")).toHaveCount(0);
	expect(posts).toBe(1);
	expect(storedReplies(p, "Survives a reload")).toBe(1);
});

test("the Drafts filter lists a thread with a draft, kept across a reload", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const c = card(page, "a.txt");
	const box = await openReply(c);
	await box.fill("Thinking about it");
	await box.press("Escape");
	const chip = humans(page).getByTestId("drafts-filter");
	await expect(chip).toHaveText("1 draft");
	// A kept draft loses nothing: the reload doesn't ask.
	const asked: string[] = [];
	page.on("dialog", (d) => {
		asked.push(d.type());
		void d.accept();
	});
	await page.reload();
	expect(asked).toEqual([]);
	await humans(page).getByTestId("drafts-filter").click();
	const list = humans(page).getByRole("list", { name: "Threads with a draft" });
	await expect(list.getByTestId("thread")).toHaveCount(1);
	await expect(list.getByRole("textbox", { name: "Reply" })).toHaveValue(
		"Thinking about it",
	);
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await page.screenshot({
			path: `${shots}/thread-drafts-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	// No horizontal page scroll with a box open.
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - window.innerWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
});
