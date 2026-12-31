import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import {
	release,
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import { ask, CALC, expect, fixture, openFile, row, test } from "./agent-ui";
import {
	expectNoPageOverflow,
	fileSection,
	marksReady,
	marksStored,
	tapFilesButton,
} from "./files-ui";
import type { Pr } from "./fixtures";
import { reviewPage } from "./fixtures";

// Its own crb serve: the agent's config, its fake ACP env and checkouts.
test.use({ crbServer: "own" });

/**
 * The agent suggests a review comment (CAR-83): its answer holds a
 * ```comment block, which shows as an editable box; Add review comment
 * (Reply on a GitHub thread, CAR-237) posts the box's text to the fake gh
 * where the conversation sits, once.
 * Desktop and phone, against the fake ACP agent.
 */

const AGENT = { name: "Fake Agent", version: "9.9.9" };
const SUGGESTED = "Why does this add only v1 and v2?";
const ANSWER = `Worth asking the author:\n\n\`\`\`comment\n${SUGGESTED}\n\`\`\``;

/** The fake gh's review threads (its writes are kept in the scenario). */
function storedThreads(p: Pr) {
	const s = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	return (
		(s.prs[p.number]?.graphql?.reviewThreads ?? []) as {
			path: string;
			line: number;
			comments: { nodes: { body: string }[] };
		}[]
	).map((t) => ({
		path: t.path,
		line: t.line,
		bodies: t.comments.nodes.map((c) => c.body),
	}));
}

/** The fake gh's REST posts of new threads and of replies. */
const newThreadPosts = (p: Pr) =>
	p
		.ghLog()
		.split("\n")
		.filter((l) => /^api -X POST \S+\/pulls\/\d+\/comments /.test(l));
/** The fake gh's lists of all the PR's review comments (REST). */
const commentLists = (p: Pr) =>
	p
		.ghLog()
		.split("\n")
		.filter((l) => /^api \S+\/pulls\/\d+\/comments --paginate/.test(l));
const replyPosts = (p: Pr) =>
	p
		.ghLog()
		.split("\n")
		.filter((l) =>
			/^api -X POST \S+\/pulls\/\d+\/comments\/\d+\/replies /.test(l),
		);

const box = (scope: Locator) => scope.getByTestId("agent-comment");
const addButton = (scope: Locator) =>
	box(scope).getByRole("button", { name: "Add review comment" });
/** The button of a block that posts as a reply to a GitHub thread (CAR-237). */
const replyButton = (scope: Locator) =>
	scope
		.getByRole("group", { name: "Suggested comment" })
		.getByRole("button", { name: "Reply", exact: true });

/** The box in Write (it opens in Preview, CAR-202). */
async function write(scope: Locator) {
	await box(scope).getByRole("button", { name: "Write" }).click();
	return box(scope).getByRole("textbox", { name: "Review comment" });
}

/** Asks about calc's line 3 and waits for the answer's box, in Write. */
async function askLine3(page: Page, url: string) {
	const section = await openFile(page, url, CALC);
	const card = await ask(page, section, 3, "Anything to ask the author?");
	const first = box(card).first();
	await expect(first.getByTestId("comment-preview")).toHaveText(SUGGESTED);
	await first.getByRole("button", { name: "Write" }).click();
	await expect(
		first.getByRole("textbox", { name: "Review comment" }),
	).toHaveValue(SUGGESTED);
	return { section, card };
}

/**
 * Line 3's GitHub thread in Files changed, opened from its comment bubble,
 * and its agent panel (where a conversation that posted a block lives,
 * CAR-236), opened.
 */
async function joinedPanel(page: Page, url: string) {
	const section = await openFile(page, url, CALC);
	await row(section, 3)
		.getByRole("button", { name: /^\d+ comments? on line 3/ })
		.click();
	const thread = section.getByTestId("files-thread");
	await expect(thread).toBeVisible();
	// Its agent button names the conversation's messages, never "Ask agent".
	await expect(thread.getByTestId("thread-agent-button")).toHaveAccessibleName(
		/^\d+ agent messages/,
	);
	await thread.getByTestId("thread-agent-button").click();
	const panel = thread.getByTestId("thread-agent-panel");
	await expect(panel).toHaveAttribute("data-open", "true");
	// No agent card or bubble of its own on the line.
	await expect(section.getByTestId("agent-thread")).toHaveCount(0);
	await expect(row(section, 3).getByTestId("agent-bubble")).toHaveCount(0);
	return { section, thread, panel };
}

/** The agent card on calc's line 3, opened from its bubble after a reload. */
async function reopenLine3(page: Page, url: string) {
	const section = await openFile(page, url, CALC);
	await row(section, 3).getByTestId("agent-bubble").click();
	const card = section
		.getByTestId("agent-thread")
		.filter({ hasText: "Anything to ask the author?" });
	await expect(card).toBeVisible();
	return card;
}

test("a line conversation: edit the suggestion, post it as a new thread on those lines; Posted survives a reload", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	const { section, card } = await askLine3(page, s.url);
	await expect(box(card).getByTestId("agent-comment-target")).toHaveText("L3");
	const text = box(card).getByRole("textbox", { name: "Review comment" });
	// An edit; `<String>` is a tag GitHub would drop: it goes escaped.
	await text.fill(`${SUGGESTED} A List<String> would do.`);
	await expect(
		box(card).getByRole("button", { name: "Back to the agent's text" }),
	).toBeVisible();
	expect(
		(await addButton(card).boundingBox())?.height ?? 0,
	).toBeGreaterThanOrEqual(40);
	if (isMobile) await expectNoPageOverflow(page);
	await addButton(card).click();
	// Posted, the conversation is the new thread's (CAR-236): its panel opens.
	const joined = section
		.getByTestId("files-thread")
		.getByTestId("thread-agent-panel");
	await expect(joined).toHaveAttribute("data-open", "true");
	await expect(box(joined)).toContainText("Posted");
	await expect(
		box(joined).getByRole("link", { name: "Open on GitHub" }),
	).toHaveAttribute("href", /#discussion_r\d+$/);
	await expect(box(joined)).toContainText("A List<String> would do.");
	// The fake gh got one new thread on line 3, with the edited text, escaped.
	expect(newThreadPosts(p)).toHaveLength(1);
	// A first press: no list of the PR's comments before it (CAR-550).
	expect(commentLists(p)).toHaveLength(0);
	const [t] = storedThreads(p);
	expect(t).toMatchObject({ path: CALC, line: 3 });
	expect(t?.bodies[0]).toContain(`${SUGGESTED} A List\\<String> would do.`);
	expect(t?.bodies[0]).toMatch(
		/<!-- crb:v1 id=ag\.[0-9a-z]{26}\.[0-9a-z]{26}\.0 -->$/,
	);
	// It shows in the diff like any thread: line 3's comment bubble.
	await expect(
		row(section, 3).getByRole("button", { name: /^1 comment on line 3/ }),
	).toBeVisible();
	if (isMobile) await expectNoPageOverflow(page);
	await page.reload();
	// The conversation is that thread's now (CAR-236).
	const { panel } = await joinedPanel(page, s.url);
	await expect(box(panel)).toContainText("Posted");
	await expect(box(panel).getByRole("textbox")).toHaveCount(0);
	expect(newThreadPosts(p)).toHaveLength(1);
});

test("the record of a post lost: Posted holds across a reload and the record is written then; another device's press finds the comment, never posts twice", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/500|Failed to load/);
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	const { card } = await askLine3(page, s.url);
	// The agent ref's record fails: kept in the browser, Posted.
	const RECORD = "**/api/r/*/agent/threads/*/posted";
	await page.route(RECORD, (route) =>
		route.fulfill({ status: 500, body: '{"error":"down"}' }),
	);
	// Its record goes once GitHub's id for the thread is in (CAR-603).
	const refused = page.waitForResponse(
		(r) => /\/agent\/threads\/[^/]+\/posted$/.test(r.url()) && !r.ok(),
	);
	await addButton(card).click();
	await expect(box(card)).toContainText("Posted");
	await refused;
	await page.unroute(RECORD);
	// Reloaded: still Posted (the browser's copy, the record held a moment
	// so it shows on its line first), and the record is written.
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route(RECORD, async (route) => {
		await held;
		await route.continue();
	});
	const recorded = page.waitForResponse(
		(r) => /\/agent\/threads\/[^/]+\/posted$/.test(r.url()) && r.ok(),
	);
	await page.reload();
	const again = await reopenLine3(page, s.url);
	await expect(box(again)).toContainText("Posted");
	release();
	await recorded;
	await page.unroute(RECORD);
	expect(newThreadPosts(p)).toHaveLength(1);
	// Recorded: the conversation is its thread's now (CAR-236).
	await expect(again).toHaveCount(0);
	// Another device: nothing kept there, Posted from the record alone.
	await page.evaluate(() => localStorage.clear());
	await page.reload();
	await expect(box((await joinedPanel(page, s.url)).panel)).toContainText(
		"Posted",
	);
	expect(newThreadPosts(p)).toHaveLength(1);
	expect(storedThreads(p)).toHaveLength(1);
});

test("a press whose answer was lost, then crb restarted: the next load resends it as a retry, which finds it on GitHub by its id; posted once (CAR-550)", async ({
	page,
	pr,
	agentCrb,
}) => {
	// Two crb starts, each opening the review, and a second page load.
	test.slow();
	const p = await pr(fixture);
	const scenario = { agent: AGENT, answers: [{ text: ANSWER }] };
	const s = await agentCrb({ scenario });
	const { card } = await askLine3(page, s.url);
	// crb gets the press and GitHub takes it; the page never sees the answer.
	let cut = true;
	await page.route(/\/api\/r\/[^/]+\/threads$/, async (route) => {
		if (!cut || route.request().method() !== "POST") return route.fallback();
		cut = false;
		await route.fetch().catch(() => {});
	});
	await addButton(card).click();
	await expect.poll(() => newThreadPosts(p).length).toBe(1);
	// A first press: posted without listing the PR's comments.
	expect(commentLists(p)).toHaveLength(0);
	// The browser keeps the press as on its way (its origin moves with
	// crb's port here: carried over, as one browser at one address).
	const kept = await page.evaluate(() =>
		Object.fromEntries(
			Object.entries(localStorage).filter(([k]) =>
				k.startsWith("crb:agent-comment:"),
			),
		),
	);
	expect(Object.values(kept).some((v) => v.includes('"sending"'))).toBe(true);
	// crb restarted: it no longer knows the post.
	await s.stop();
	const again = await agentCrb({ scenario, spawn: false });
	await page.goto(again.url);
	await page.evaluate((entries) => {
		for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v);
	}, kept);
	const recorded = page.waitForResponse(
		(r) =>
			r.request().method() === "POST" &&
			/\/agent\/threads\/[^/]+\/posted$/.test(new URL(r.url()).pathname),
	);
	// Its box mounts with the card: the press is resent from there.
	const section = await openFile(page, again.url, CALC);
	await row(section, 3).getByTestId("agent-bubble").click();
	// The resend is a retry: crb lists the PR's comments, finds the one
	// carrying the block's id, and posts nothing.
	expect((await recorded).ok()).toBe(true);
	expect(commentLists(p)).toHaveLength(1);
	expect(newThreadPosts(p)).toHaveLength(1);
	await expect(box((await joinedPanel(page, again.url)).panel)).toContainText(
		"Posted",
	);
	expect(
		storedThreads(p).filter((t) => t.bodies.some((b) => b.includes(SUGGESTED))),
	).toHaveLength(1);
});

test("posted and recorded, then crb restarted: another device's first press of the same block (a page older than the record) finds it on GitHub, never posts twice (CAR-550)", async ({
	page,
	pr,
	agentCrb,
}) => {
	// Two crb starts, each opening the review.
	test.slow();
	const p = await pr(fixture);
	const scenario = { agent: AGENT, answers: [{ text: ANSWER }] };
	const s = await agentCrb({ scenario });
	const { card } = await askLine3(page, s.url);
	const press = page.waitForRequest(
		(r) => r.method() === "POST" && /\/api\/r\/[^/]+\/threads$/.test(r.url()),
	);
	const recorded = page.waitForResponse(
		(r) =>
			r.request().method() === "POST" &&
			/\/agent\/threads\/[^/]+\/posted$/.test(new URL(r.url()).pathname),
	);
	await addButton(card).click();
	const sent = (await press).postDataJSON() as Record<string, unknown>;
	expect(sent.retry).toBe(false);
	expect((await recorded).ok()).toBe(true);
	expect(newThreadPosts(p)).toHaveLength(1);
	await s.stop();
	const again = await agentCrb({ scenario, spawn: false });
	// The other device's page still shows the box (its agent read predates
	// the record) and nothing is kept there: the same press, a first one.
	const u = new URL(again.url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1] ?? "";
	const key = u.searchParams.get("key");
	const res = await fetch(
		`${u.origin}/api/r/${id}/threads${key ? `?${new URLSearchParams({ key })}` : ""}`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				...sent,
				attemptedAt: new Date().toISOString(),
				retry: false,
			}),
		},
	);
	expect(res.status).toBe(200);
	// The block's record in the agent ref makes crb look first: found by
	// its id, answered, nothing posted.
	expect(commentLists(p)).toHaveLength(1);
	expect(newThreadPosts(p)).toHaveLength(1);
	expect(
		storedThreads(p).filter((t) => t.bodies.some((b) => b.includes(SUGGESTED))),
	).toHaveLength(1);
});

test("a GitHub-thread conversation: the box replies to that thread", async ({
	page,
	pr,
	agentCrb,
}) => {
	const p = await pr(fixture);
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: CALC, line: 3, subjectType: "LINE" }, [
				threadComment({
					login: "rev1",
					text: "Is total right?",
					createdAt: "2026-01-02T09:00:00Z",
					commit: head,
				}),
			]),
		];
	});
	const reply = "Thanks: could you note why only v1 and v2?";
	const s = await agentCrb({
		scenario: {
			agent: AGENT,
			answers: [{ text: `A reply:\n\n\`\`\`comment\n${reply}\n\`\`\`` }],
		},
	});
	await page.goto(reviewPage(s.url, "details"));
	const card = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread")
		.filter({ hasText: "Is total right?" });
	await card.getByTestId("thread-agent-button").click();
	const panel = card.getByTestId("thread-agent-panel");
	await expect(panel).toHaveAttribute("data-open", "true");
	await card.getByRole("textbox", { name: "Ask agent" }).fill("Reply for me?");
	await card.getByRole("button", { name: "Send to agent" }).click();
	await expect(box(panel).getByTestId("agent-comment-target")).toHaveText(
		"Reply",
	);
	await expect(addButton(panel)).toHaveCount(0);
	await replyButton(panel).click();
	await expect(box(panel)).toContainText("Posted");
	expect(replyPosts(p)).toHaveLength(1);
	expect(newThreadPosts(p)).toHaveLength(0);
	const [t] = storedThreads(p);
	expect(t?.bodies).toHaveLength(2);
	expect(t?.bodies[1]).toBe(reply);
});

test("a refusal keeps the text and says why; the button works again", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/409/);
	const p = await pr({
		...fixture,
		reviews: [
			{
				author: { login: "Octo_Cat", __typename: "User" },
				state: "PENDING",
				submittedAt: null,
				createdAt: "2026-01-03T00:00:00Z",
			},
		],
	});
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	const { card } = await askLine3(page, s.url);
	const text = box(card).getByRole("textbox", { name: "Review comment" });
	await text.fill("Edited, then refused");
	await addButton(card).click();
	await expect(box(card).getByRole("alert")).toHaveText(
		"A pending review on GitHub blocks comments",
	);
	await expect(text).toHaveValue("Edited, then refused");
	await expect(addButton(card)).toBeEnabled();
	await expect(addButton(card)).not.toHaveAttribute("aria-disabled", "true");
	expect(storedThreads(p)).toEqual([]);
});

test("lines gone in a new push: the button is off and says why; the box stays", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	const OTHER = "src/other.ts";
	const five = Array.from({ length: 5 }, (_, i) => `other ${i + 1}`);
	const p = await pr({
		base: { ...fixture.base, [OTHER]: `${five.join("\n")}\n` },
		files: [
			{
				message: "calc and other",
				files: {
					...fixture.files?.[0]?.files,
					[OTHER]: `${five.map((l, i) => (i === 1 ? "other 2 changed" : l)).join("\n")}\n`,
				},
			},
		],
	});
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	await askLine3(page, s.url);
	// calc.ts back to the base: the PR no longer changes it.
	p.moveHead({
		message: "revert calc",
		files: { [CALC]: fixture.base?.[CALC] ?? "" },
	});
	const refreshed = page.waitForResponse(
		(r) => r.url().endsWith("/refresh") && r.ok(),
	);
	await page.getByRole("button", { name: "Refresh" }).click();
	await refreshed;
	await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
	await openFile(page, s.url, OTHER);
	const card = page
		.getByTestId("agent-not-in-comparison")
		.getByTestId("agent-outside")
		.filter({ hasText: "Anything to ask the author?" });
	await expect(card).toBeVisible();
	await expect(addButton(card)).toHaveAttribute("aria-disabled", "true");
	await expect(addButton(card)).toHaveAccessibleDescription(
		"These lines are gone in the latest push",
	);
	const text = await write(card);
	await expect(text).toHaveValue(SUGGESTED);
	await expect(text).toBeEditable();
	// A press on the off button sends nothing: past a reload (a post it
	// started would be out by then), crb and the fake gh got none.
	let posts = 0;
	page.on("request", (r) => {
		if (r.method() === "POST" && /\/api\/r\/[^/]+\/threads$/.test(r.url())) {
			posts++;
		}
	});
	await addButton(card).click({ force: true });
	await page.reload();
	await expect(
		page
			.getByTestId("agent-not-in-comparison")
			.getByTestId("agent-outside")
			.filter({ hasText: "Anything to ask the author?" }),
	).toBeVisible();
	expect(posts).toBe(0);
	expect(newThreadPosts(p)).toHaveLength(0);
});

test("Write / Preview: the box opens on the agent's markdown rendered; an edit shows in Preview, and Add posts it", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const md = "Why **only** v1 and v2?\n\n- `v3` missing";
	const s = await agentCrb({
		scenario: {
			agent: AGENT,
			answers: [{ text: `Ask:\n\n\`\`\`comment\n${md}\n\`\`\`` }],
		},
	});
	const section = await openFile(page, s.url, CALC);
	const card = await ask(page, section, 3, "Anything to ask the author?");
	const preview = box(card).getByTestId("comment-preview");
	await expect(preview.locator("strong")).toHaveText("only");
	await expect(preview.locator("li code")).toHaveText("v3");
	const toggle = box(card).getByTestId("preview-toggle");
	for (const name of ["Write", "Preview"]) {
		const b = toggle.getByRole("button", { name });
		const r = await b.boundingBox();
		expect(r?.width ?? 0).toBeGreaterThanOrEqual(40);
		expect(r?.height ?? 0).toBeGreaterThanOrEqual(40);
	}
	await expect(toggle.getByRole("button", { name: "Preview" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	if (isMobile) await expectNoPageOverflow(page);
	// Short content: switching never moves what's below (the button).
	const text = await write(card);
	await expect(text).toHaveValue(md);
	await text.fill("Short _one_");
	const before = await addButton(card).boundingBox();
	await toggle.getByRole("button", { name: "Preview" }).click();
	await expect(preview.locator("em")).toHaveText("one");
	const after = await addButton(card).boundingBox();
	expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThanOrEqual(1);
	if (isMobile) await expectNoPageOverflow(page);
	await addButton(card).click();
	// Posted, the conversation moves into its new thread (CAR-236).
	const panel = section
		.getByTestId("files-thread")
		.getByTestId("thread-agent-panel");
	await expect(box(panel)).toContainText("Posted");
	const [t] = storedThreads(p);
	expect(t?.bodies[0]).toContain("Short _one_");
});

const SECOND = "And is v3 dropped on purpose?";
const TWO = `Two to ask:\n\n\`\`\`comment\n${SUGGESTED}\n\`\`\`\n\nAnd:\n\n\`\`\`comment\n${SECOND}\n\`\`\``;

test("a posted block joins its conversation to the new thread: one thread on the line, the next block replies, one after a reload", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: TWO }] },
	});
	const { section, card } = await askLine3(page, s.url);
	await expect(box(card)).toHaveCount(2);
	// Neither block has a thread yet: both start one (CAR-237).
	await expect(addButton(card)).toHaveCount(2);
	await expect(replyButton(card)).toHaveCount(0);
	await addButton(card).first().click();
	// One thread on line 3: GitHub's, opened with the conversation in it.
	const thread = section.getByTestId("files-thread");
	await expect(thread).toHaveCount(1);
	const panel = thread.getByTestId("thread-agent-panel");
	await expect(panel).toHaveAttribute("data-open", "true");
	await expect(panel).toContainText("Anything to ask the author?");
	await expect(section.getByTestId("agent-thread")).toHaveCount(0);
	await expect(row(section, 3).getByTestId("agent-bubble")).toHaveCount(0);
	await expect(box(panel).first()).toContainText("Posted");
	if (isMobile) await expectNoPageOverflow(page);
	// The second block replies to that thread.
	const second = box(panel).nth(1);
	await expect(second.getByTestId("agent-comment-target")).toHaveText("Reply");
	await expect(addButton(panel)).toHaveCount(0);
	if (isMobile) await expectNoPageOverflow(page);
	await replyButton(panel).click();
	await expect(box(panel).nth(1)).toContainText("Posted");
	expect(newThreadPosts(p)).toHaveLength(1);
	expect(replyPosts(p)).toHaveLength(1);
	const stored = storedThreads(p);
	expect(stored).toHaveLength(1);
	expect(stored[0]?.bodies).toHaveLength(2);
	expect(stored[0]?.bodies[1]).toBe(SECOND);
	await page.reload();
	const again = await joinedPanel(page, s.url);
	await expect(again.thread).toHaveCount(1);
	await expect(box(again.panel)).toHaveCount(2);
	await expect(box(again.panel).nth(0)).toContainText("Posted");
	await expect(box(again.panel).nth(1)).toContainText("Posted");
	expect(newThreadPosts(p)).toHaveLength(1);
	expect(replyPosts(p)).toHaveLength(1);
});

test("a block shows Posted once GitHub takes it; its conversation joins the thread once GitHub's id for it is in, the next block waiting till then (CAR-603)", async ({
	page,
	pr,
	agentCrb,
}) => {
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: TWO }] },
	});
	const { section, card } = await askLine3(page, s.url);
	await expect(box(card)).toHaveCount(2);
	// GitHub's list of threads (where the new one's id is read) held.
	p.editScenario((sc) => {
		sc.hold = ["threads"];
	});
	await addButton(card).first().click();
	// Posted at once: the comment on the line, the box says so.
	await expect(box(card).first()).toContainText("Posted");
	await expect(
		row(section, 3).getByRole("button", { name: /^1 comment on line 3/ }),
	).toBeVisible();
	// The next block can't reply to it yet: it waits.
	await expect(addButton(card).nth(0)).toBeDisabled();
	expect(newThreadPosts(p)).toHaveLength(1);
	release(p.scenarioPath, "threads");
	// Joined: the conversation in GitHub's thread, the next block replies.
	const thread = section.getByTestId("files-thread");
	const panel = thread.getByTestId("thread-agent-panel");
	await expect(panel).toHaveAttribute("data-open", "true");
	await expect(section.getByTestId("agent-thread")).toHaveCount(0);
	await expect(
		box(panel).nth(1).getByTestId("agent-comment-target"),
	).toHaveText("Reply");
	await expect(thread).toHaveCount(1);
	expect(newThreadPosts(p)).toHaveLength(1);
	expect(storedThreads(p)).toHaveLength(1);
});

test("the joined thread deleted on GitHub: the conversation shows on its lines again", async ({
	page,
	pr,
	agentCrb,
}) => {
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	const { section, card } = await askLine3(page, s.url);
	await addButton(card).click();
	await expect(
		section.getByTestId("files-thread").getByTestId("thread-agent-panel"),
	).toHaveAttribute("data-open", "true");
	await expect(row(section, 3).getByTestId("agent-bubble")).toHaveCount(0);
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [];
	});
	await page.getByRole("button", { name: "Refresh" }).first().click();
	await expect(section.getByTestId("files-thread")).toHaveCount(0);
	await expect(
		row(section, 3).getByRole("button", { name: /comments? on line 3/ }),
	).toHaveCount(0);
	// Back on line 3, its messages and its Posted box kept.
	const back = await reopenLine3(page, s.url);
	await expect(back).toContainText("Anything to ask the author?");
	await expect(box(back)).toContainText("Posted");
});

/** crb's new-thread POST (`/api/r/<id>/threads`), held until released. */
async function holdNewThread(page: Page) {
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	let hits = 0;
	await page.route(/\/api\/r\/[^/]+\/threads$/, async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		hits++;
		await held;
		await route.fallback();
	});
	return { release, hits: () => hits };
}

test("two blocks pressed back to back: the second waits for the first, then replies to its thread; one new thread", async ({
	page,
	pr,
	agentCrb,
}) => {
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: TWO }] },
	});
	const { section, card } = await askLine3(page, s.url);
	const held = await holdNewThread(page);
	await addButton(card).first().click();
	await expect.poll(held.hits).toBe(1);
	// The first on its way: the second can't start a thread of its own.
	const second = box(card).nth(1);
	// No thread yet: still a new comment while it waits (CAR-237).
	const button = second.getByRole("button", { name: "Add review comment" });
	await expect(button).toHaveAttribute("aria-disabled", "true");
	await expect(button).toHaveAttribute("aria-busy", "true");
	await expect(button).toHaveAccessibleDescription(
		"Waiting for the other comment",
	);
	await button.click({ force: true });
	held.release();
	// Joined: the second replies to the first's thread.
	const panel = section
		.getByTestId("files-thread")
		.getByTestId("thread-agent-panel");
	await expect(panel).toHaveAttribute("data-open", "true");
	await expect(box(panel).nth(0)).toContainText("Posted");
	await expect(
		box(panel).nth(1).getByTestId("agent-comment-target"),
	).toHaveText("Reply");
	await replyButton(panel).click();
	await expect(box(panel).nth(1)).toContainText("Posted");
	expect(held.hits()).toBe(1);
	expect(newThreadPosts(p)).toHaveLength(1);
	expect(replyPosts(p)).toHaveLength(1);
	expect(storedThreads(p)).toHaveLength(1);
});

test("the first post's record lost: the next block replies to its thread, never a second one; then they join", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/500|Failed to load/);
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: TWO }] },
	});
	const { section, card } = await askLine3(page, s.url);
	const RECORD = "**/api/r/*/agent/threads/*/posted";
	await page.route(RECORD, (route) =>
		route.fulfill({ status: 500, body: '{"error":"down"}' }),
	);
	// Its record goes once GitHub's id for the thread is in (CAR-603): let
	// through before that, it lands, and the card leaves under the click.
	const refused = page.waitForResponse(
		(r) => /\/agent\/threads\/[^/]+\/posted$/.test(r.url()) && !r.ok(),
	);
	await addButton(card).first().click();
	// Posted, kept in the browser: still on its line, its card not opened.
	await expect(box(card).nth(0)).toContainText("Posted");
	await refused;
	await expect(
		section.getByTestId("files-thread").getByTestId("thread-agent-panel"),
	).toHaveCount(0);
	await page.unroute(RECORD);
	const second = box(card).nth(1);
	await expect(second.getByTestId("agent-comment-target")).toHaveText("Reply");
	await second.getByRole("button", { name: "Reply", exact: true }).click();
	// Recorded: the conversation is the thread's, its card open with both.
	const panel = section
		.getByTestId("files-thread")
		.getByTestId("thread-agent-panel");
	await expect(panel).toHaveAttribute("data-open", "true");
	await expect(box(panel).nth(0)).toContainText("Posted");
	await expect(box(panel).nth(1)).toContainText("Posted");
	expect(newThreadPosts(p)).toHaveLength(1);
	expect(replyPosts(p)).toHaveLength(1);
	expect(storedThreads(p)).toHaveLength(1);
	expect(storedThreads(p)[0]?.bodies).toHaveLength(2);
});

test("the Threads tab after a post: one People row for the thread, one AI row that opens the same card with the conversation", async ({
	page,
	pr,
	agentCrb,
}) => {
	await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	const { section, card } = await askLine3(page, s.url);
	await addButton(card).click();
	const thread = section.getByTestId("files-thread");
	const panel = thread.getByTestId("thread-agent-panel");
	await expect(panel).toHaveAttribute("data-open", "true");
	// The conversation closed; the Threads tab's AI row opens it again.
	await thread.getByTestId("thread-agent-button").click();
	await expect(panel).toHaveAttribute("data-open", "false");
	const narrow = (page.viewportSize()?.width ?? 1280) < 768;
	let side = page.locator("body");
	if (narrow) {
		await tapFilesButton(page);
		side = page.getByRole("dialog", { name: "Files" });
	}
	await side
		.getByRole("tablist", { name: "Sidebar" })
		.getByRole("tab", { name: /^Threads/ })
		.click();
	const people = side.getByRole("region", { name: "People", exact: true });
	const ai = side.getByRole("region", { name: "AI", exact: true });
	await expect(people.getByTestId("threads-count")).toHaveText("1");
	await expect(ai.getByTestId("threads-count")).toHaveText("1");
	await expect(ai.getByTestId("threads-row-blurb")).toHaveText(
		"Anything to ask the author?",
	);
	await ai.getByRole("button", { name: /^src\/calc\.ts:3/ }).click();
	await expect(thread).toHaveCount(1);
	await expect(panel).toHaveAttribute("data-open", "true");
	await expect(panel).toContainText("Anything to ask the author?");
});

test("the page can't read GitHub's threads: the joined conversation shows on its lines, its blocks and box off", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/502|Failed to load/);
	await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: TWO }] },
	});
	const { section, card } = await askLine3(page, s.url);
	await addButton(card).first().click();
	await expect(
		section.getByTestId("files-thread").getByTestId("thread-agent-panel"),
	).toHaveAttribute("data-open", "true");
	await page.route("**/api/r/*/threads?*", (route) =>
		route.fulfill({ status: 502, body: '{"error":"GitHub is down"}' }),
	);
	await page.reload();
	const back = await reopenLine3(page, s.url);
	await expect(back).toContainText("Anything to ask the author?");
	await expect(box(back).nth(0)).toContainText("Posted");
	// Still the thread's: it would reply, never start a second (CAR-237).
	const off = box(back)
		.nth(1)
		.getByRole("button", { name: "Reply", exact: true });
	await expect(off).toHaveAttribute("aria-disabled", "true");
	await expect(off).toHaveAccessibleDescription(
		"Couldn't read GitHub's threads",
	);
	// Its header agrees: on a thread, not on line 3.
	await expect(box(back).nth(1).getByTestId("agent-comment-target")).toHaveText(
		"Reply",
	);
	await expect(
		back.getByRole("textbox", { name: "Reply to your agent" }),
	).toBeDisabled();
});

test("an earlier patch set that doesn't list the joined thread shows the conversation where it was asked", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	const section = await openFile(page, s.url, CALC);
	const asked = await ask(page, section, 3, "Anything to ask the author?");
	await expect(box(asked)).toHaveCount(1);
	// A mark starts PS1.
	await marksReady(page, section);
	await section
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await expect(
		section.getByRole("button", { name: "Expand file" }),
	).toBeVisible();
	// PS1 stored before the push and the reload read it.
	await marksStored(page);
	// A push that leaves calc.ts alone, viewed: a comment there starts PS2.
	const NEW = "src/new.ts";
	p.moveHead({
		message: "new file",
		files: { [NEW]: "export const n = 1;\n" },
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	const since = fileSection(page, NEW);
	await since.getByRole("button", { name: "Expand file" }).click();
	const number = row(since, 1).getByTestId("new");
	if (await page.evaluate(() => navigator.maxTouchPoints > 0)) {
		await number.tap();
	} else await number.click();
	await page
		.getByTestId("selection-bar")
		.getByRole("button", { name: "Comment" })
		.click();
	const composer = since.getByTestId("new-thread");
	await composer.getByRole("textbox", { name: "Comment" }).fill("Starts PS2");
	await composer.getByRole("button", { name: "Comment" }).click();
	await expect(page.getByTestId("ps-node-ps2")).toBeVisible({
		timeout: 30_000,
	});
	// PS2's start is in the review ref (its time is the cutoff PS1 lists
	// threads by), and the clock is past it: the block's thread is newer.
	const ps2Start = async () =>
		page.evaluate(async () => {
			const id = /\/r\/([^/]+)/.exec(location.pathname)?.[1];
			const r = await fetch(`/api/r/${id}/session${location.search}`);
			const s = (await r.json()) as {
				patchsets?: { number: number; startedAt: number }[];
			};
			return s.patchsets?.find((p) => p.number === 2)?.startedAt ?? null;
		});
	await expect.poll(ps2Start, { timeout: 30_000 }).not.toBeNull();
	const started = (await ps2Start()) as number;
	await expect.poll(() => Date.now()).toBeGreaterThan(started + 1000);
	// Now the block: a new thread on calc.ts's line 3, after PS2 started.
	// calc.ts has no change in this view: the hidden lines' bubble holds it.
	const calc = fileSection(page, CALC);
	await calc
		.getByRole("button", { name: /^1 agent thread in this file/ })
		.click();
	await calc
		.getByRole("button", { name: /^1 agent thread on hidden lines/ })
		.click();
	const onHead = calc
		.getByTestId("agent-thread")
		.filter({ hasText: "Anything to ask the author?" });
	await expect(onHead).toBeVisible();
	// The post's record (agent-comment-posted) is what PS1 shows Posted
	// from: leaving before it is written cuts the press short (the gh post
	// may have landed, the browser never saw its answer), and PS1's box,
	// which can't post, never resends it.
	const recorded = page.waitForResponse(
		(r) =>
			r.request().method() === "POST" &&
			/\/agent\/threads\/[^/]+\/posted$/.test(new URL(r.url()).pathname),
	);
	await addButton(onHead).click();
	expect((await recorded).ok()).toBe(true);
	expect(newThreadPosts(p)).toHaveLength(2);
	// PS1 lists only threads published before PS2 started: not the joined
	// one, so the conversation shows where it was asked, Posted.
	await page.goto(reviewPage(s.url, "files", "ps=1"));
	const ps1 = fileSection(page, CALC);
	await ps1.getByRole("button", { name: "Expand file" }).click();
	await expect(
		row(ps1, 3).getByRole("button", { name: /comments? on line 3/ }),
	).toHaveCount(0);
	await row(ps1, 3).getByTestId("agent-bubble").click();
	const card = ps1
		.getByTestId("agent-thread")
		.filter({ hasText: "Anything to ask the author?" });
	await expect(card).toBeVisible();
	await expect(box(card)).toContainText("Posted");
});

test("Add review comment cut short by leaving for PS1, on a file PS1 hasn't: PS1's box resends it (it posts on the head), on its way, then Posted, posted once", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	// A mark starts PS1.
	const section = await openFile(page, s.url, CALC);
	await marksReady(page, section);
	await section
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await marksStored(page);
	// A push adding a file PS1 hasn't, viewed: asked on its line 1.
	const NEW = "src/new.ts";
	p.moveHead({
		message: "new file",
		files: { [NEW]: "export const n = 1;\n" },
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	const since = fileSection(page, NEW);
	await since.getByRole("button", { name: "Expand file" }).click();
	const onHead = await ask(page, since, 1, "Anything to ask the author?");
	await expect(box(onHead)).toHaveCount(1);
	// Asked before PS2 starts (PS1 lists it); a mark starts PS2, whose
	// head the box posts on.
	await since
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await expect(page.getByTestId("ps-node-ps2")).toBeVisible({
		timeout: 30_000,
	});
	// The reviewed file folds: open again, its card on line 1.
	await since.getByRole("button", { name: "Expand file" }).click();
	await expect(
		onHead.or(row(since, 1).getByTestId("agent-bubble")),
	).toBeVisible();
	if (!(await onHead.isVisible())) {
		await row(since, 1).getByTestId("agent-bubble").click();
	}
	await expect(addButton(onHead)).not.toHaveAttribute("aria-disabled", "true");
	// GitHub holds the post: the page leaves before its answer.
	p.editScenario((sc) => {
		sc.hold = ["comment"];
	});
	await addButton(onHead).click();
	await expect.poll(() => newThreadPosts(p).length).toBe(1);
	await page.goto(reviewPage(s.url, "files", "ps=1"));
	// PS1 hasn't the file: the conversation is listed outside. Its box
	// posts on the review's head from any view, so it takes the press up
	// again (the server finds the first one): on its way, never the plain
	// box, "may have landed" nor Posted yet (CAR-502).
	const card = page
		.getByTestId("agent-not-in-comparison")
		.getByTestId("agent-outside")
		.filter({ hasText: "Anything to ask the author?" });
	await expect(card).toBeVisible({ timeout: 30_000 });
	await expect(box(card)).toHaveAttribute("aria-busy", "true");
	await expect(box(card).getByRole("alert")).toHaveCount(0);
	await expect(box(card)).not.toContainText("Posted");
	// It lands: Posted there, posted once.
	release(p.scenarioPath, "comment");
	await expect(box(card)).toContainText("Posted", { timeout: 30_000 });
	expect(newThreadPosts(p)).toHaveLength(1);
	expect(
		storedThreads(p).filter((t) => t.bodies.some((b) => b.includes(SUGGESTED))),
	).toHaveLength(1);
});

/**
 * A conversation on calc.ts's line 3, asked, then a push and a Refresh
 * (no patch set yet: the review moves to the new head), so its box posts
 * through the conversation's placement on the head. Its card, on line 3.
 */
async function placedOnNewHead(page: Page, url: string, p: Pr) {
	await askLine3(page, url);
	p.moveHead({
		message: "another file",
		files: { "src/other.ts": "export const o = 1;\n" },
	});
	const refreshed = page.waitForResponse(
		(r) => r.url().endsWith("/refresh") && r.ok(),
	);
	await page.getByRole("button", { name: "Refresh" }).click();
	await refreshed;
	const section = await openFile(page, url, CALC);
	const card = section
		.getByTestId("agent-thread")
		.filter({ hasText: "Anything to ask the author?" });
	await expect(
		card.or(row(section, 3).getByTestId("agent-bubble")),
	).toBeVisible();
	if (!(await card.isVisible())) {
		await row(section, 3).getByTestId("agent-bubble").click();
	}
	await expect(addButton(card)).not.toHaveAttribute("aria-disabled", "true");
	return card;
}

/**
 * Presses Add review comment and leaves before the page sees the answer
 * (the request still reaches crb); back, the conversation's placements
 * fail, so the box can't post (CAR-502). The card again.
 */
async function cutShortWhereItCantPost(page: Page, p: Pr, card: Locator) {
	// crb gets the post; the page never sees its answer.
	await page.route(/\/api\/r\/[^/]+\/threads$/, async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		await route.fetch().catch(() => {});
	});
	const sent = page.waitForRequest(
		(r) => r.method() === "POST" && /\/api\/r\/[^/]+\/threads$/.test(r.url()),
	);
	await addButton(card).click();
	await sent;
	// The route stays: let go, a held request would be sent again.
	// crb has the post (GitHub too, held or refused) before the reload.
	await expect.poll(() => newThreadPosts(p).length).toBe(1);
	// The lines can't be traced to the head now: the box is off.
	await page.route(/\/agent\/placements\?/, (route) =>
		route.fulfill({ status: 500, body: '{"error":"down"}' }),
	);
	await page.reload();
	const section = fileSection(page, CALC);
	const again = section
		.getByTestId("agent-thread")
		.filter({ hasText: "Anything to ask the author?" })
		.or(
			page
				.getByTestId("agent-placements-failed")
				.getByTestId("agent-thread")
				.filter({ hasText: "Anything to ask the author?" }),
		);
	return again;
}

test("Add review comment cut short, back where its box can't post: looked for on GitHub, on its way meanwhile, then Posted and recorded, posted once (CAR-502)", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	test.slow();
	// The placements this test fails on purpose.
	expectConsoleError(/500/);
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	const card = await placedOnNewHead(page, s.url, p);
	// GitHub holds the post while the box looks for it.
	p.editScenario((sc) => {
		sc.hold = ["comment"];
	});
	const back = await cutShortWhereItCantPost(page, p, card);
	await expect(back).toBeVisible({ timeout: 30_000 });
	await expect(box(back)).toHaveAttribute("aria-busy", "true");
	await expect(box(back).getByRole("alert")).toHaveCount(0);
	await expect(box(back)).not.toContainText("Posted");
	// Nothing resends it: it can't post here.
	expect(newThreadPosts(p)).toHaveLength(1);
	// It lands: found, Posted, its record written (the conversation then
	// joins the new thread, CAR-236), posted once.
	const recorded = page.waitForResponse(
		(r) =>
			r.request().method() === "POST" &&
			/\/agent\/threads\/[^/]+\/posted$/.test(new URL(r.url()).pathname),
	);
	release(p.scenarioPath, "comment");
	const record = await recorded;
	expect(record.ok()).toBe(true);
	expect(record.request().postDataJSON()).toMatchObject({
		block: 0,
		text: SUGGESTED,
	});
	expect(newThreadPosts(p)).toHaveLength(1);
	// On screen: Posted, where the conversation now is (the new GitHub
	// thread's agent panel, CAR-236), the placements back.
	await page.unroute(/\/agent\/placements\?/);
	await expect(box((await joinedPanel(page, s.url)).panel)).toContainText(
		"Posted",
	);
	expect(
		storedThreads(p).filter((t) => t.bodies.some((b) => b.includes(SUGGESTED))),
	).toHaveLength(1);
});

test("Add review comment cut short and refused by GitHub, back where its box can't post: GitHub has none, the box is back as before the press (CAR-502)", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	test.slow();
	// The placements this test fails on purpose.
	expectConsoleError(/500/);
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: { agent: AGENT, answers: [{ text: ANSWER }] },
	});
	const card = await placedOnNewHead(page, s.url, p);
	p.editScenario((sc) => {
		sc.failNext = { op: "comment", status: 403, message: "Not allowed here" };
	});
	const back = await cutShortWhereItCantPost(page, p, card);
	await expect(back).toBeVisible({ timeout: 30_000 });
	const text = await write(back);
	await expect(text).toBeEditable({ timeout: 30_000 });
	await expect(text).toHaveValue(SUGGESTED);
	await expect(box(back).getByRole("alert")).toHaveCount(0);
	await expect(box(back)).not.toContainText("Posted");
	expect(storedThreads(p)).toEqual([]);
});
