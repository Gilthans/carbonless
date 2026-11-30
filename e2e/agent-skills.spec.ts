import type { Locator, Page } from "@playwright/test";
import {
	type AcpScenario,
	acpLog,
	releaseAcp,
} from "../test/fake-acp/scenario";
import {
	ask,
	bar,
	CALC,
	chip,
	expect,
	fixture,
	openFile,
	reviewDrawer,
	row,
	selectText,
	test,
} from "./agent-ui";
import {
	expectNoPageOverflow,
	fileAction,
	fileSection,
	openFiles,
} from "./files-ui";
import { expectLoadingThen } from "./fixtures";

// Its own crb serve: the agent config, its fake ACP env and checkouts.
test.use({ crbServer: "own" });

/**
 * The agent's own skills in every agent box (CAR-251): `/` lists the
 * spawned agent's available commands (the fake ACP agent's `commands`),
 * a pick inserts `/name `, and the call goes to the agent through crb's
 * `next` like any question, never as an ACP prompt.
 */

const SKILLS: AcpScenario["commands"] = [
	{
		name: "rereview",
		description: "Re-review since my last patch set",
		input: { hint: "what to focus on (optional)" },
	},
	{ name: "review-security", description: "Injection, auth and secrets" },
	{ name: "compact", description: "A built-in: never listed" },
];

const scenario = (more: Partial<AcpScenario> = {}): AcpScenario => ({
	agent: { name: "Fake Agent", version: "9.9.9" },
	commands: SKILLS,
	answers: [{ match: "/rereview", text: "Ran rereview." }, { text: "ok" }],
	...more,
});

/** The drawer's box, the drawer open. */
async function drawerBox(page: Page, url: string): Promise<Locator> {
	await page.goto(url);
	await expect(chip(page)).not.toHaveAttribute("aria-busy", "true");
	await chip(page).click();
	const box = reviewDrawer(page).getByRole("textbox", { name: "Ask agent" });
	await expect(box).toBeVisible();
	return box;
}

const picker = (page: Page) => page.getByTestId("skill-picker");
const options = (page: Page) =>
	picker(page).getByRole("listbox", { name: "Skills" }).getByRole("option");

/** Types `/re` and picks the first row, by Enter or (on a phone) a tap. */
async function pickRereview(page: Page, box: Locator, isMobile: boolean) {
	await box.click();
	await box.fill("");
	await box.pressSequentially("/rer");
	await expect(options(page)).toHaveCount(1);
	await expect(options(page).first()).toContainText("/rereview");
	if (isMobile) await options(page).first().tap();
	else await box.press("Enter");
	await expect(box).toHaveValue("/rereview ");
	await expect(picker(page)).toHaveCount(0);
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

/** No ACP prompt carries a skill call: every one is crb's own line. */
function noPromptCall(logPath: string) {
	const prompts = acpLog(logPath)
		.filter((e) => e.method === "session/prompt")
		.map((e) =>
			(e.params as { prompt: Array<{ text?: string }> }).prompt
				.map((b) => b.text ?? "")
				.join("\n"),
		);
	expect(prompts.length).toBeGreaterThan(0);
	for (const p of prompts) {
		expect(p.startsWith("/")).toBe(false);
		expect(p).not.toContain("/rereview");
	}
}

async function sendDrawer(page: Page, box: Locator, isMobile: boolean) {
	if (isMobile) {
		await reviewDrawer(page)
			.getByRole("button", { name: "Send to agent" })
			.click();
	} else await box.press("Control+Enter");
}

test("the review conversation lists the agent's skills and sends the call", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
	isMobile,
}) => {
	await pr(fixture);
	const s = await agentCrb({ scenario: scenario() });
	const box = await drawerBox(page, s.url);
	await box.click();
	await box.pressSequentially("/re");
	// Prefix matches; the built-in isn't offered.
	await expect(options(page)).toHaveText([
		/^\/rereviewRe-review since my last patch set/,
		/^\/review-securityInjection, auth and secrets/,
	]);
	await expect(options(page).first().locator("b")).toHaveText("re");
	await pickRereview(page, box, isMobile);
	// The hint after the name.
	await expect(page.getByTestId("skill-hint")).toHaveText(
		"/rereview what to focus on (optional)",
	);
	await box.pressSequentially("focus on the retry");
	await expect(page.getByTestId("skill-hint")).toHaveCount(0);
	await sendDrawer(page, box, isMobile);
	const drawer = reviewDrawer(page);
	await expect(drawer.getByTestId("agent-message-ai")).toHaveText(
		"Ran rereview.",
	);
	// The call shows as a pill, then the text.
	const human = drawer.getByTestId("agent-message-human");
	await expect(human.getByTestId("skill-pill")).toHaveText("/rereview");
	await expect(human).toContainText("/rereview focus on the retry");
	expect(handed(acpLogPath)).toContain("/rereview focus on the retry");
	noPromptCall(acpLogPath);
});

test("a thread conversation and an Ask agent box on a selection", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
	isMobile,
}) => {
	await pr(fixture);
	const s = await agentCrb({ scenario: scenario() });
	const section = await openFile(page, s.url, CALC);
	const card = await ask(page, section, 3, "Why?");
	await expect(card.getByTestId("agent-message-ai")).toHaveText("ok");
	const reply = card.getByRole("textbox", { name: "Reply to your agent" });
	await pickRereview(page, reply, isMobile);
	await reply.pressSequentially("in this thread");
	await card.getByTestId("agent-reply-ask").click();
	await expect(card.getByTestId("agent-message-ai")).toHaveText([
		"ok",
		"Ran rereview.",
	]);
	expect(handed(acpLogPath)).toContain("/rereview in this thread");

	await selectText(page, CALC, 3, 13, 18);
	await bar(page).getByRole("button", { name: "Ask agent" }).click();
	const composer = section.getByTestId("agent-composer");
	const box = composer.getByRole("textbox", { name: "Ask your agent" });
	await expect(box).toBeFocused();
	await pickRereview(page, box, isMobile);
	// Esc closes the picker only, never the composer.
	await box.fill("");
	await box.pressSequentially("/re");
	await expect(options(page)).toHaveCount(2);
	await box.press("Escape");
	await expect(picker(page)).toHaveCount(0);
	await expect(composer).toBeVisible();
	await expect(box).toHaveValue("/re");
});

test("loading, then the list", async ({ page, pr, agentCrb, acpScenario }) => {
	await pr(fixture);
	const s = await agentCrb({ scenario: scenario({ hold: ["initialize"] }) });
	const box = await drawerBox(page, s.url);
	await box.click();
	await box.pressSequentially("/re");
	await expectLoadingThen({
		loading: picker(page).getByRole("status", { name: "Loading skills" }),
		empty: [
			picker(page).getByText(/reports no skills/),
			picker(page).getByText(/isn't in the list/),
		],
		release: () => releaseAcp(acpScenario, "initialize"),
		result: options(page),
	});
	await expect(page.getByTestId("skill-picker-loading")).toHaveCount(0);
	await expect(options(page)).toHaveCount(2);
});

test("an agent that reports none", async ({ page, pr, agentCrb }) => {
	await pr(fixture);
	const s = await agentCrb({ scenario: scenario({ commands: [] }) });
	const box = await drawerBox(page, s.url);
	await box.click();
	await box.pressSequentially("/re");
	await expect(picker(page)).toContainText("Fake Agent reports no skills");
	await expect(picker(page)).toContainText(
		/(Ctrl|⌘)\+Enter sends \/re as typed/,
	);
});

test("an unlisted name is sent as typed", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
	isMobile,
}) => {
	await pr(fixture);
	const s = await agentCrb({ scenario: scenario() });
	const box = await drawerBox(page, s.url);
	await box.click();
	await box.pressSequentially("/rerevue");
	await expect(picker(page)).toContainText("/rerevue isn't in the list");
	await expect(picker(page)).toContainText(/(Ctrl|⌘)\+Enter sends it as typed/);
	await box.pressSequentially(" x");
	await expect(picker(page)).toHaveCount(0);
	await sendDrawer(page, box, isMobile);
	const drawer = reviewDrawer(page);
	await expect(drawer.getByTestId("agent-message-ai")).toHaveText("ok");
	await expect(drawer.getByTestId("agent-message-human")).toContainText(
		"/rerevue x",
	);
	expect(handed(acpLogPath)).toContain("/rerevue x");
	noPromptCall(acpLogPath);
});

test("the list moves no button", async ({ page, pr, agentCrb, acpLogPath }) => {
	await pr(fixture);
	const s = await agentCrb({ scenario: scenario() });
	const box = await drawerBox(page, s.url);
	const send = reviewDrawer(page).getByRole("button", {
		name: "Send to agent",
	});
	await box.click();
	await box.pressSequentially("/r");
	await expect(picker(page)).toBeVisible();
	await box.press("Escape");
	await expect(picker(page)).toHaveCount(0);
	const closed = await send.boundingBox();
	await box.pressSequentially("e");
	await expect(options(page)).toHaveCount(2);
	expect(await send.boundingBox()).toEqual(closed);
	// One click while the list is open sends what's typed.
	await send.click();
	await expect(reviewDrawer(page).getByTestId("agent-message-ai")).toHaveText(
		"ok",
	);
	expect(handed(acpLogPath)).toContain("/re");
});

test("a long name sits over its description, never beside it", async ({
	page,
	pr,
	agentCrb,
}) => {
	await pr(fixture);
	// Long enough to squeeze a description beside it, short enough to leave
	// it room (a name wider than the row wrapped the old layout anyway).
	const long = "rereview-since-patch";
	const description =
		"Walks every changed file since the last patch set and lists what still needs a human look, file by file";
	const s = await agentCrb({
		scenario: scenario({ commands: [{ name: long, description }, ...SKILLS] }),
	});
	const box = await drawerBox(page, s.url);
	await box.click();
	await box.pressSequentially("/rereview-");
	await expect(options(page)).toHaveCount(1);
	const name = options(page).getByTestId("skill-name");
	const desc = options(page).getByTestId("skill-description");
	await expect(name).toHaveText(`/${long}`);
	await expect(desc).toHaveAttribute("title", description);
	const n = await name.boundingBox();
	const d = await desc.boundingBox();
	if (!n || !d) throw new Error("no box");
	// Stacked: the description starts under the name, at its left edge,
	// and takes the row's width rather than what the name leaves.
	expect(d.y).toBeGreaterThanOrEqual(n.y + n.height - 1);
	expect(Math.abs(d.x - n.x)).toBeLessThanOrEqual(1);
	expect(d.width).toBeGreaterThan(n.width / 2);
});

test("the since view: the same pick in the Ask agent box", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	// A mark, a push and the since view.
	test.slow();
	const p = await pr(fixture);
	const s = await agentCrb({ scenario: scenario() });
	await openFiles(page, s.url);
	const section = fileSection(page, CALC);
	await fileAction(section, "Mark remaining reviewed");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	const lines = Array.from(
		{ length: 12 },
		(_, i) => `export const v${i + 1} = ${i + 1};`,
	);
	lines[2] = "export const total = v1 + v2 + v3;";
	p.moveHead({ message: "PS2", files: { [CALC]: `${lines.join("\n")}\n` } });
	await page.reload();
	// The head check's fetch on a loaded machine (markable.spec's GIT_WAIT).
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	const since = fileSection(page, CALC);
	await since.getByRole("button", { name: "Expand file" }).click();
	await expect(row(since, 3)).toBeVisible({ timeout: 30_000 });
	await selectText(page, CALC, 3, 13, 18);
	await bar(page).getByRole("button", { name: "Ask agent" }).click();
	const composer = since.getByTestId("agent-composer");
	const box = composer.getByRole("textbox", { name: "Ask your agent" });
	await expect(box).toBeFocused();
	await pickRereview(page, box, isMobile);
	await box.pressSequentially("since");
	await composer.getByTestId("agent-composer-ask").click();
	const card = since
		.getByTestId("agent-thread")
		.filter({ hasText: "/rereview since" });
	await expect(card.getByTestId("agent-message-ai")).toHaveText(
		"Ran rereview.",
	);
	await expect(card.getByTestId("skill-pill")).toHaveText("/rereview");
});

test.describe("phone", () => {
	test.skip(({ isMobile }) => !isMobile, "phone layout only");

	test("phone: rows are tappable and the page doesn't scroll sideways", async ({
		page,
		pr,
		agentCrb,
	}) => {
		await pr(fixture);
		const s = await agentCrb({ scenario: scenario() });
		const box = await drawerBox(page, s.url);
		await box.click();
		await box.pressSequentially("/re");
		await expect(options(page)).toHaveCount(2);
		for (const o of await options(page).all()) {
			expect((await o.boundingBox())?.height).toBeGreaterThanOrEqual(40);
		}
		const list = await picker(page).boundingBox();
		const vw = page.viewportSize()?.width ?? 0;
		expect(list && list.x >= 0 && list.x + list.width <= vw).toBe(true);
		await expectNoPageOverflow(page);
		await options(page).nth(1).tap();
		await expect(box).toHaveValue("/review-security ");
	});
});
