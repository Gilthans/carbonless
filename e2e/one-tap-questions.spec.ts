import type { Locator, Page } from "@playwright/test";
import { type AcpScenario, acpLog } from "../test/fake-acp/scenario";
import {
	bar,
	CALC,
	chip,
	expect,
	fixture,
	openFile,
	reviewDrawer,
	selectText,
	test,
} from "./agent-ui";
import { expectNoPageOverflow, marksReady } from "./files-ui";
import { installClock } from "./fixtures";

// Its own crb serve: Settings writes the server's config.json.
test.use({ crbServer: "own" });

/**
 * The reviewer's one-tap questions (CAR-204): edited on Global settings,
 * shown above every Ask agent box (a selection's and the review
 * conversation's), in the full and the since view.
 */

const SKILLS: AcpScenario["commands"] = [
	{ name: "rereview", description: "Re-review since my last patch set" },
	{ name: "review-security", description: "Injection, auth and secrets" },
];

/** Global settings on the server of `url` (its key kept), at `hash`. */
function settingsUrl(url: string, hash = ""): string {
	const u = new URL(url);
	u.pathname = "/settings";
	u.hash = hash;
	return u.href;
}

const block = (page: Page, list: string) => page.getByTestId(`one-tap-${list}`);
const entries = (b: Locator) => b.getByTestId("one-tap-entry-text");
const entry = (b: Locator, text: string) =>
	b.getByTestId("one-tap-entry").filter({
		has: b.page().getByRole("button", { name: "Edit question" }).filter({
			hasText: text,
		}),
	});
const editor = (page: Page) => page.getByRole("textbox", { name: "Question" });
const pen = (scope: Locator) =>
	scope.getByRole("link", { name: "Edit one-tap questions" });

/** What the server has saved (GET /api/questions, as the page reads it). */
async function saved(page: Page) {
	return page.evaluate(async () => {
		// The key's cookie carries it (the page strips `?key=`).
		const res = await fetch("/api/questions", { cache: "no-store" });
		return (await res.json()) as {
			lists: Record<string, string[]>;
			edited: Record<string, boolean>;
		};
	});
}

/** The texts crb's `next` handed the agent (each question's latest message). */
const handed = (logPath: string) =>
	acpLog(logPath)
		.filter((e) => e.method === "mcp/next")
		.map(
			(e) =>
				(
					e.response as {
						value: { envelope?: { messages?: Array<{ text: string }> } };
					}
				).value.envelope?.messages?.at(-1)?.text,
		)
		.filter((t) => t !== undefined);

test("Settings: edit with a Shift+Enter newline, add, reorder, remove and reset with their confirmation and Undo; the picker with no skill list yet; an emptied list leaves the pen", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await pr(fixture);
	// No agent: no skill list on this server yet.
	const s = await agentCrb({ configured: false });
	await installClock(page);
	await page.goto(settingsUrl(s.url));
	const span = block(page, "span");
	await expect(entries(span)).toHaveText([
		"Explain this code please",
		"Why this change?",
		"What calls this?",
		"Is this tested?",
	]);
	await expectNoPageOverflow(page);
	// Every control is a 40px target.
	for (const b of await span
		.getByRole("button", { name: /^(Move up|Move down|Remove|Edit question)$/ })
		.all()) {
		const box = await b.boundingBox();
		expect(box?.height).toBeGreaterThanOrEqual(40);
	}
	// Reset shows only on an edited list.
	await expect(span.getByRole("button", { name: /^Reset/ })).toHaveCount(0);

	// Edit in place, with a newline.
	await entry(span, "Why this change?")
		.getByRole("button", { name: "Edit question" })
		.click();
	await expect(editor(page)).toBeFocused();
	await editor(page).press("ControlOrMeta+a");
	await editor(page).pressSequentially("Why this change?");
	await editor(page).press("Shift+Enter");
	await editor(page).pressSequentially("Link the commit if you can");
	await editor(page).press("Enter");
	await expect(editor(page)).toHaveCount(0);
	await expect(entries(span).nth(1)).toHaveText(
		"Why this change?\nLink the commit if you can",
	);
	await expect
		.poll(async () => (await saved(page)).lists.span?.[1])
		.toBe("Why this change?\nLink the commit if you can");

	// Add, with the picker: no list yet, any /name can still be typed.
	await span.getByRole("button", { name: "Add question" }).click();
	await editor(page).pressSequentially("/explain-deep");
	await expect(page.getByTestId("skill-picker-nolatest")).toHaveText(
		"No skill list yet: connect an agent in a review",
	);
	await editor(page).press("Enter");
	await expect(entries(span).last()).toHaveText("/explain-deep");
	await expect(
		entry(span, "/explain-deep").getByTestId("skill-pill"),
	).toHaveText("/explain-deep");
	// Text that looks like HTML is text (React text only, never markup).
	const html = '<b>bold</b> & <img src=x onerror="alert(1)">';
	await span.getByRole("button", { name: "Add question" }).click();
	await editor(page).fill(html);
	await editor(page).press("Enter");
	await expect(entries(span).last()).toHaveText(html);
	await expect(span.locator("b, img")).toHaveCount(0);
	// The same text twice is refused inline.
	await span.getByRole("button", { name: "Add question" }).click();
	await editor(page).pressSequentially("Is this tested?");
	await editor(page).press("Enter");
	await expect(page.getByTestId("one-tap-note")).toHaveText(
		"Already in the list",
	);
	await editor(page).press("Escape");
	await expect(editor(page)).toHaveCount(0);

	// Reorder.
	const top = entry(span, "Explain this code please");
	await expect(top.getByRole("button", { name: "Move up" })).toBeDisabled();
	await top.getByRole("button", { name: "Move down" }).click();
	await expect(entries(span).nth(1)).toHaveText("Explain this code please");
	await expect
		.poll(async () => (await saved(page)).lists.span?.[1])
		.toBe("Explain this code please");
	await expectNoPageOverflow(page);
	await expect(
		span.getByRole("button", { name: "Reset Code selection" }),
	).toBeVisible();

	// Remove asks first; a few seconds without an answer cancel it.
	const tested = entry(span, "Is this tested?");
	await tested.getByRole("button", { name: "Remove" }).click();
	await expect(tested.getByRole("button", { name: "Remove?" })).toBeVisible();
	await page.clock.fastForward(5_000);
	await expect(tested.getByRole("button", { name: "Remove?" })).toHaveCount(0);
	await tested.getByRole("button", { name: "Remove" }).click();
	await tested.getByRole("button", { name: "Remove?" }).click();
	await expect(tested).toHaveCount(0);
	await expect
		.poll(async () => (await saved(page)).lists.span)
		.not.toContain("Is this tested?");
	// …then Undo puts it back where it was.
	await span.getByRole("button", { name: /^Undo/ }).click();
	await expect(entries(span).nth(3)).toHaveText("Is this tested?");
	await expect
		.poll(async () => (await saved(page)).lists.span?.[3])
		.toBe("Is this tested?");
	// Undo goes after a few seconds.
	await tested.getByRole("button", { name: "Remove" }).click();
	await tested.getByRole("button", { name: "Remove?" }).click();
	await expect(span.getByRole("button", { name: /^Undo/ })).toBeVisible();
	await page.clock.fastForward(7_000);
	await expect(span.getByRole("button", { name: /^Undo/ })).toHaveCount(0);

	// Reset asks first, then the defaults, then Undo brings the edit back.
	const edits = (await saved(page)).lists.span;
	await span.getByRole("button", { name: "Reset Code selection" }).click();
	await span.getByRole("button", { name: "Reset Code selection?" }).click();
	await expect(entries(span)).toHaveText([
		"Explain this code please",
		"Why this change?",
		"What calls this?",
		"Is this tested?",
	]);
	await expect.poll(async () => (await saved(page)).edited.span).toBe(false);
	await span.getByRole("button", { name: /^Undo/ }).click();
	await expect.poll(async () => (await saved(page)).lists.span).toEqual(edits);

	// Emptied: the chips leave only the pen.
	for (let n = (edits ?? []).length; n > 0; n--) {
		const first = span.getByTestId("one-tap-entry").first();
		await first.getByRole("button", { name: "Remove" }).click();
		await first.getByRole("button", { name: "Remove?" }).click();
		await expect(span.getByTestId("one-tap-entry")).toHaveCount(n - 1);
	}
	await expect.poll(async () => (await saved(page)).lists.span).toEqual([]);
	await expectNoPageOverflow(page);
	const section = await openFile(page, s.url, CALC);
	await selectText(page, CALC, 3, 13, 18);
	await bar(page).getByRole("button", { name: "Ask agent" }).click();
	const composer = section.getByTestId("agent-composer");
	await expect(pen(composer)).toBeVisible();
	await expect(composer.getByTestId("agent-quick-question")).toHaveCount(0);
	await expect(
		composer.getByTestId("agent-quick-questions-loading"),
	).toHaveCount(0);
	const p = await pen(composer).boundingBox();
	expect(p?.height).toBeGreaterThanOrEqual(40);
	expect(p?.width).toBeGreaterThanOrEqual(40);
	await expectNoPageOverflow(page);
});

test("the lists reach the chips, full and since views: the pen opens its list and Back keeps the draft; a multi-line question taps in whole; /rereview tapped into typed text goes first and runs the skill", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
	isMobile,
}) => {
	// Settings, a mark, a push and the since view on a loaded machine.
	test.slow();
	const p = await pr(fixture);
	const s = await agentCrb({
		scenario: {
			agent: { name: "Fake Agent", version: "9.9.9" },
			commands: SKILLS,
			answers: [{ match: "/rereview", text: "Ran rereview." }, { text: "ok" }],
		},
	});
	// The full view: a selection's box with a draft, kept through Settings.
	const section = await openFile(page, s.url, CALC);
	await expect(chip(page)).not.toHaveAttribute("aria-busy", "true");
	await selectText(page, CALC, 3, 13, 18);
	await bar(page).getByRole("button", { name: "Ask agent" }).click();
	const composer = section.getByTestId("agent-composer");
	const composerBox = composer.getByRole("textbox", { name: "Ask your agent" });
	await composerBox.fill("selection draft");
	// A draft in the review conversation, kept through Settings.
	await chip(page).click();
	const drawerBox = reviewDrawer(page).getByRole("textbox", {
		name: "Ask agent",
	});
	await drawerBox.fill("my draft");
	await expect(
		reviewDrawer(page).getByTestId("agent-quick-question").first(),
	).toHaveText("Please summarize the changes");
	await pen(reviewDrawer(page)).click();
	await expect(page).toHaveURL(/\/settings(\?[^#]*)?#one-tap-newPr$/);
	await expect(
		block(page, "newPr").getByRole("heading", { name: "First review" }),
	).toBeFocused();

	// The re-review list gets /rereview from the latest skill list.
	const rereview = block(page, "rereview");
	await rereview.getByRole("button", { name: "Add question" }).click();
	await editor(page).pressSequentially("/rer");
	const picker = page.getByTestId("skill-picker");
	await expect(picker.getByTestId("skill-picker-from")).toContainText(
		"Fake Agent",
	);
	await expect(picker.getByRole("option")).toHaveCount(1);
	await expectNoPageOverflow(page);
	if (isMobile) await picker.getByRole("option").first().tap();
	else await editor(page).press("Enter");
	await expect(editor(page)).toHaveValue("/rereview ");
	await editor(page).press("Enter");
	await expect(entries(rereview).last()).toHaveText("/rereview");
	// A multi-line span question.
	const span = block(page, "span");
	await span.getByRole("button", { name: "Add question" }).click();
	await editor(page).pressSequentially("Line one");
	await editor(page).press("Shift+Enter");
	await editor(page).pressSequentially("line two");
	await editor(page).press("Enter");
	await expect(entries(span).last()).toHaveText("Line one\nline two");
	await expect
		.poll(async () => (await saved(page)).lists.span?.at(-1))
		.toBe("Line one\nline two");

	// Back: the review, the draft still there, the new chips.
	await page.getByRole("button", { name: "Back" }).click();
	await expect(page).toHaveURL(/\/r\/[^/]+\/files/);
	if (!(await reviewDrawer(page).isVisible())) await chip(page).click();
	await expect(drawerBox).toHaveValue("my draft");
	await drawerBox.fill("");
	await reviewDrawer(page).getByRole("button", { name: "Close" }).click();
	// The page came back: the file as it was, or folded again.
	const expand = section.getByRole("button", { name: "Expand file" });
	await expect(
		section.getByTestId("diff-line").first().or(expand),
	).toBeVisible();
	if (await expand.isVisible()) await expand.click();
	// The selection's draft is still in its box.
	await expect(composerBox).toHaveValue("selection draft");
	await composerBox.fill("");
	const multi = composer
		.getByTestId("agent-quick-question")
		.filter({ hasText: "Line one line two" });
	await expect(multi).toHaveText("Line one line two");
	await multi.click();
	await expect(composerBox).toHaveValue("Line one\nline two");
	await expectNoPageOverflow(page);
	// Cancel asks before dropping the typed question.
	page.once("dialog", (d) => void d.accept());
	await composer.getByRole("button", { name: "Cancel" }).click();
	await expect(composer).toHaveCount(0);

	// The since view (PS1 → the head): the re-review list, and the span list.
	await marksReady(page, section);
	await section
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await expect(
		section.getByRole("button", { name: "Expand file" }),
	).toBeVisible();
	p.moveHead({
		message: "more",
		files: {
			[CALC]: `${Array.from({ length: 12 }, (_, i) =>
				i === 2
					? "export const total = v1 + v2 + 1;"
					: `export const v${i + 1} = ${i + 1};`,
			).join("\n")}\n`,
		},
	});
	await page.reload();
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		// The head check's fetch on a loaded machine (rereview.spec's GIT_WAIT).
		.click({ timeout: 30_000 });
	await expect(page).toHaveURL(/[?&]head=/);
	const since = section;
	await since.getByRole("button", { name: "Expand file" }).click();
	await selectText(page, CALC, 3, 13, 18);
	await bar(page).getByRole("button", { name: "Ask agent" }).click();
	const sinceComposer = since.getByTestId("agent-composer");
	await expect(
		sinceComposer
			.getByTestId("agent-quick-question")
			.filter({ hasText: "Line one line two" }),
	).toHaveCount(1);
	await expect(pen(sinceComposer)).toHaveAttribute(
		"href",
		/\/settings#one-tap-span$/,
	);
	await sinceComposer.getByRole("button", { name: "Cancel" }).click();

	// The drawer: the re-review list; /rereview into typed text goes first.
	await chip(page).click();
	const rr = reviewDrawer(page);
	await expect(rr.getByTestId("agent-quick-question").last()).toHaveText(
		"/rereview",
	);
	await expect(pen(rr)).toHaveAttribute("href", /#one-tap-rereview$/);
	// Into an empty box: the call alone.
	await drawerBox.fill("");
	await rr.getByRole("button", { name: "/rereview" }).click();
	await expect(drawerBox).toHaveValue("/rereview");
	// Into typed text: the call first, the text as its input.
	await drawerBox.fill("also check the tests");
	await rr.getByRole("button", { name: "/rereview" }).click();
	await expect(drawerBox).toHaveValue("/rereview also check the tests");
	await expectNoPageOverflow(page);
	if (isMobile) {
		await rr.getByRole("button", { name: "Send to agent" }).click();
	} else await drawerBox.press("Control+Enter");
	// A whole agent turn (crb hands the question over next, the fake agent
	// answers, the drawer reads it): more than one read, and on a loaded
	// machine it can pass the 10 s default.
	await expect(rr.getByText("Ran rereview.")).toBeVisible({ timeout: 20_000 });
	expect(handed(acpLogPath)).toContain("/rereview also check the tests");
});

test("loading holds skeletons, never empty or the defaults; a failed read and a failed save show their errors", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	await pr(fixture);
	const s = await agentCrb({ configured: false });
	// GET /api/questions held while `hold`, then refused while `fail`.
	let hold = true;
	let fail = true;
	let waiting: Array<() => void> = [];
	const release = async () => {
		await expect.poll(() => waiting.length).toBeGreaterThan(0);
		const now = waiting;
		waiting = [];
		for (const r of now) r();
	};
	await page.route("**/api/questions", async (route) => {
		if (route.request().method() !== "GET" || !hold) return route.fallback();
		await new Promise<void>((r) => waiting.push(r));
		if (!fail) return route.fallback();
		return route.fulfill({
			status: 500,
			contentType: "application/json",
			body: JSON.stringify({ error: "config unreadable" }),
		});
	});
	expectConsoleError(/500/);
	await page.goto(settingsUrl(s.url));
	const sectionEl = page.getByTestId("settings-one-tap");
	await expect(sectionEl.getByTestId("one-tap-loading")).toBeVisible();
	await expect(sectionEl).toHaveAttribute("aria-busy", "true");
	await expect(sectionEl.getByTestId("one-tap-entry")).toHaveCount(0);
	await release();
	await expect(sectionEl.getByTestId("one-tap-read-error")).toContainText(
		"config unreadable",
	);
	await expect(sectionEl.getByTestId("one-tap-loading")).toHaveCount(0);
	fail = false;
	await sectionEl.getByRole("button", { name: "Retry" }).click();
	await release();
	await expect(block(page, "span").getByTestId("one-tap-entry")).toHaveCount(4);
	hold = false;

	// A failed save: the reviewer's version stays, with Retry.
	let refuse = true;
	await page.route("**/api/questions/span", (route) =>
		refuse
			? route.fulfill({
					status: 500,
					contentType: "application/json",
					body: JSON.stringify({ error: "disk full" }),
				})
			: route.fallback(),
	);
	const span = block(page, "span");
	await entry(span, "Why this change?")
		.getByRole("button", { name: "Move up" })
		.click();
	await expect(span.getByTestId("one-tap-save-error")).toContainText(
		"disk full",
	);
	await expect(entries(span).first()).toHaveText("Why this change?");
	refuse = false;
	await span
		.getByTestId("one-tap-save-error")
		.getByRole("button", { name: "Retry" })
		.click();
	await expect(span.getByTestId("one-tap-save-error")).toHaveCount(0);
	await expect
		.poll(async () => (await saved(page)).lists.span?.[0])
		.toBe("Why this change?");

	// The chips: held, a skeleton (never the defaults), the pen at once.
	hold = true;
	fail = true;
	const section = await openFile(page, s.url, CALC);
	await selectText(page, CALC, 3, 13, 18);
	await bar(page).getByRole("button", { name: "Ask agent" }).click();
	const composer = section.getByTestId("agent-composer");
	await expect(pen(composer)).toBeVisible();
	await expect(
		composer.getByTestId("agent-quick-questions-loading"),
	).toBeVisible();
	await expect(composer.getByTestId("agent-quick-question")).toHaveCount(0);
	await release();
	// A failed read: an error with Retry, distinct from empty; the pen stays.
	const error = composer.getByTestId("agent-quick-questions-error");
	await expect(error).toContainText("Questions didn't load");
	await expect(
		composer.getByTestId("agent-quick-questions-loading"),
	).toHaveCount(0);
	await expect(pen(composer)).toBeVisible();
	fail = false;
	await error.getByRole("button", { name: "Retry" }).click();
	await release();
	await expect(composer.getByTestId("agent-quick-question").first()).toHaveText(
		"Why this change?",
	);
});
