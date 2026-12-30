import type { Page } from "@playwright/test";
import { DEFAULT_ANALYSIS_PROMPT, type TriageView } from "../src/shared/triage";
import { acpLog, releaseAcp } from "../test/fake-acp/scenario";
import { dimension } from "../test/triage";
import { chip, expect, fixture, reviewDrawer, test } from "./agent-ui";
import { reviewPage } from "./fixtures";

/**
 * The Triage button's request, answered by a spawned agent through crb's
 * MCP tools (CAR-604): the page hears of the analysis by itself.
 */

// Its own crb serve: the agent's config and its fake ACP env.
test.use({ crbServer: "own" });

/** The review's triage, as the page reads it. */
async function triageOf(url: string): Promise<TriageView> {
	const u = new URL(url);
	const res = await fetch(`${u.origin}/api${u.pathname}/triage${u.search}`);
	expect(res.status).toBe(200);
	return (await res.json()) as TriageView;
}

/** Presses Triage on the Overview at `url` and sends what it puts in the box. */
async function sendTriage(page: Page, url: string) {
	await page.goto(reviewPage(url, "overview"));
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	await page.getByRole("button", { name: "Triage", exact: true }).click();
	const box = page.locator('textarea[aria-label="Ask agent"]');
	await expect(box).toHaveValue(DEFAULT_ANALYSIS_PROMPT);
	const sent = page.waitForRequest(
		(r) =>
			r.method() === "POST" &&
			/\/agent\/threads$/.test(new URL(r.url()).pathname),
	);
	await reviewDrawer(page)
		.getByRole("button", { name: "Send to agent" })
		.click();
	return (await sent).postDataJSON() as { triageAsk?: unknown };
}

test("Triage, sent: the agent stores its analysis, and the page reads it with no reload", async ({
	page,
	pr,
	agentCrb,
	acpScenario,
	acpLogPath,
}) => {
	const p = await pr(fixture);
	const head = p.repo.shas.at(-1) ?? "";
	const s = await agentCrb({
		scenario: {
			agent: { name: "Fake Agent", version: "9.9.9" },
			hold: ["prompt"],
			answers: [
				{
					match: DEFAULT_ANALYSIS_PROMPT,
					text: "Quick Review: one line of constants.",
					tools: [
						{ name: "triage_guide" },
						{
							name: "set_triage",
							args: {
								head,
								summary: "Computes the total.",
								dimensions: [dimension("blast-radius", 1)],
								value: [],
								safety: [],
								asks: [],
								recommendation: { path: "quick", reason: "One line" },
							},
						},
					],
				},
			],
		},
	});
	expect((await sendTriage(page, s.url)).triageAsk).toEqual({ head });
	// The agent holds the question: the run is out.
	await expect
		.poll(async () => (await triageOf(s.url)).run)
		.toEqual({ state: "running" });
	expect((await triageOf(s.url)).analysis).toBeNull();
	const read = page.waitForResponse(
		async (r) =>
			r.request().method() === "GET" &&
			new URL(r.url()).pathname.endsWith("/triage") &&
			((await r.json()) as TriageView).analysis !== null,
	);
	releaseAcp(acpScenario, "prompt");
	const view = (await (await read).json()) as TriageView;
	expect(view).toMatchObject({
		analysis: {
			head,
			agent: { name: "Fake Agent" },
			summary: { value: "Computes the total.", by: "ai" },
		},
		run: null,
	});
	await expect(
		reviewDrawer(page).getByText("Quick Review: one line of constants."),
	).toBeVisible();
	const guide = acpLog(acpLogPath).find((e) => e.method === "mcp/triage_guide");
	expect(guide?.response).toMatchObject({ error: false });
	expect(p.ghLog()).not.toMatch(/mutation|-X (POST|PATCH|PUT|DELETE)/);
});

test("an agent that never takes the request ends the run as failed, with why", async ({
	page,
	pr,
	agentCrb,
}) => {
	await pr(fixture);
	const s = await agentCrb({
		scenario: {
			agent: { name: "Fake Agent", version: "9.9.9" },
			mcp: { next: false },
		},
	});
	await sendTriage(page, s.url);
	await expect
		.poll(async () => (await triageOf(s.url)).run)
		.toEqual({
			state: "failed",
			error: "The agent didn't take the waiting question",
		});
});
