import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { TEST_HOOK_HEADER, TEST_HOOKS_ENV } from "../src/server/testHooks";
import { acpLog } from "../test/fake-acp/scenario";
import { test } from "./agent-ui";
import { expectNoPageOverflow, tapHeight, tapWidth } from "./files-ui";
import { expect, expectLoadingThen, OWNER_REPO, reviewPage } from "./fixtures";
import {
	analyze,
	FIRST_PR,
	listOnHome,
	RUNS_TIMEOUT_MS,
	rowOf,
	SECOND,
	SECOND_PR,
	setup,
	slotOf,
	stored,
	TITLE,
} from "./triage-home-ui";
import { push, sessionOf, startPatchset } from "./triage-ui";

/**
 * The automatic analysis of new PRs (CAR-604): its switch in Global
 * settings, and what it queues, on the built crb. Its 5-minute poll is
 * pressed through the harness's hook (POST /api/_test/auto-poll). Layout:
 * both projects.
 */

// Its own crb serve: the setting is in its config, and agents join it.
test.use({ crbServer: "own" });

const shots = process.env.DESIGN_SHOTS;
async function shot(page: Page, name: string) {
	if (!shots) return;
	await page.evaluate(() => document.fonts.ready.then(() => {}));
	const width = page.viewportSize()?.width ?? 0;
	await page.getByTestId("settings-overview").screenshot({
		path: `${shots}/task-11-${name}-${width}.png`,
	});
}
const sized = (page: Page, isMobile: boolean) =>
	page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);

const token = randomBytes(16).toString("hex");
const hook = async (home: string, path: string, body: object = {}) => {
	const res = await fetch(new URL(`/api/_test/${path}`, home), {
		method: "POST",
		headers: {
			[TEST_HOOK_HEADER]: token,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
	expect(res.status, path).toBe(200);
};
/** Five minutes on: Home's facts are due, and crb polls. */
const poll = async (home: string) => {
	await hook(home, "home-age", { repo: OWNER_REPO, ms: 5 * 60_000 });
	await hook(home, "auto-poll");
};

const toggle = (page: Page) =>
	page.getByRole("switch", { name: "Analyze new PRs automatically" });
const offer = (page: Page) =>
	page.getByRole("button", { name: /^Analyze the \d+ waiting$/ });

test("on: what waits is offered, a new PR is analyzed by itself, once, and nothing posts; the offer analyzes the rest", async ({
	page,
	workdir,
	pr,
	agentCrb,
	acpLogPath,
	isMobile,
}) => {
	test.setTimeout(RUNS_TIMEOUT_MS);
	const { p, head, home } = await setup(
		{ workdir, pr, agentCrb },
		{ listed: [FIRST_PR], env: { [TEST_HOOKS_ENV]: token } },
	);
	const note = join(workdir, "state", "carbonless", "triage-auto.json");
	const noted = () => JSON.parse(readFileSync(note, "utf8"));
	const starts = () =>
		acpLog(acpLogPath).filter((e) => e.method === "initialize").length;
	await sized(page, isMobile);

	// Off: a poll reads nothing and queues nothing.
	const before = p.ghLog();
	await hook(home, "auto-poll");
	expect(p.ghLog()).toBe(before);
	expect(existsSync(note)).toBe(false);

	await page.goto(new URL("/settings", home).href);
	await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
	await toggle(page).click();
	await expect(offer(page)).toHaveText("Analyze the 1 waiting");
	await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
	expect(noted().skipped).toEqual([`${OWNER_REPO}#7@${head}`.toLowerCase()]);

	listOnHome(p, [FIRST_PR, SECOND_PR], head);
	await poll(home);
	await page.goto(home);
	const done = (title: string) =>
		slotOf(rowOf(page, title)).getByRole("link", { name: /One constant/ });
	await expect(done(SECOND)).toBeVisible({ timeout: 30_000 });
	await expect(analyze(rowOf(page, TITLE))).toBeVisible();
	expect(noted().tried).toEqual([`${OWNER_REPO}#8@${head}`.toLowerCase()]);
	expect(starts()).toBe(1);
	await poll(home);
	await poll(home);
	await expect(analyze(rowOf(page, TITLE))).toBeVisible();
	expect(starts()).toBe(1);

	await page.goto(new URL("/settings", home).href);
	await offer(page).click();
	await expect(offer(page)).toHaveCount(0);
	await expect(page.getByText("None left from before")).toBeVisible();
	await page.goto(home);
	await expect(done(TITLE)).toBeVisible({ timeout: 30_000 });
	expect(starts()).toBe(2);
	expect(p.ghLog()).not.toMatch(/mutation|-X (POST|PATCH|PUT|DELETE)/);
	for (const title of [TITLE, SECOND]) {
		await expect(
			rowOf(page, title).locator('[data-col="coverage"]'),
		).toBeEmpty();
	}
});

test("a push analyzed while the reviewer was away is still news to them: their review opens with its new commits' toast", async ({
	page,
	workdir,
	pr,
	agentCrb,
	acpScenario,
	isMobile,
}) => {
	test.setTimeout(RUNS_TIMEOUT_MS);
	const { p, head, crb, home } = await setup(
		{ workdir, pr, agentCrb },
		{ listed: [FIRST_PR], env: { [TEST_HOOKS_ENV]: token } },
	);
	await sized(page, isMobile);
	await startPatchset(crb.url);
	await page.goto(new URL("/settings", home).href);
	await toggle(page).click();
	await expect(offer(page)).toBeVisible();
	await page.goto("about:blank");
	// Half an hour on: crb closed the review they left.
	await hook(home, "reset");

	const pushed = push(p, { "src/webhooks/more.ts": "export {};\n" });
	listOnHome(p, [FIRST_PR], pushed);
	writeFileSync(
		acpScenario,
		JSON.stringify({
			agent: { name: "Fake Agent", version: "9.9.9" },
			answers: [
				{
					text: "Stored.",
					tools: [{ name: "set_triage", args: stored(pushed, p.mergeBase) }],
				},
			],
		}),
	);
	await poll(home);
	await page.goto(home);
	await expect(
		slotOf(rowOf(page, TITLE)).getByRole("link", { name: /One constant$/ }),
	).toBeVisible({ timeout: 30_000 });
	await page.goto("about:blank");
	await hook(home, "reset");

	await page.goto(reviewPage(crb.url, "files"));
	const toast = page.getByTestId("head-toast");
	await expect(toast).toContainText("1 new commit");
	await expect(toast).toContainText(pushed.slice(0, 7));
	expect(await sessionOf(crb.url)).toMatchObject({
		patchset: 1,
		snapshotHead: head,
	});
});

test("a head whose run failed isn't tried again, after a restart either; off lets it all go", async ({
	page,
	workdir,
	pr,
	agentCrb,
	acpLogPath,
}) => {
	test.setTimeout(RUNS_TIMEOUT_MS);
	const env = { [TEST_HOOKS_ENV]: token };
	const { p, head, crb, home } = await setup(
		{ workdir, pr, agentCrb },
		{
			listed: [],
			scenario: {
				answers: [{ text: "", stop: "error", error: "Out of credit" }],
			},
			env,
		},
	);
	const config = join(workdir, "config", "carbonless", "config.json");
	const settings = readFileSync(config, "utf8");
	const starts = () =>
		acpLog(acpLogPath).filter((e) => e.method === "initialize").length;
	await page.goto(new URL("/settings", home).href);
	await toggle(page).click();
	await expect(page.getByText("None left from before")).toBeVisible();
	const on = readFileSync(config, "utf8");

	listOnHome(p, [FIRST_PR], head);
	await poll(home);
	await page.goto(home);
	const failed = slotOf(rowOf(page, TITLE)).getByRole("button", {
		name: /Analysis failed: .*Out of credit/,
	});
	await expect(failed).toBeVisible({ timeout: 30_000 });
	await poll(home);
	await crb.stop();
	expect(starts()).toBe(1);

	const next = await agentCrb({ spawn: false, env });
	// agentCrb writes a config of its own.
	writeFileSync(config, on);
	expect(on).not.toBe(settings);
	const again = new URL("/", next.url).href;
	await poll(again);
	await page.goto(again);
	await expect(failed).toBeVisible({ timeout: 30_000 });
	expect(starts()).toBe(1);

	await page.goto(new URL("/settings", again).href);
	await toggle(page).click();
	// It reads off from the press on: saved once it isn't busy.
	await expect(toggle(page)).not.toHaveAttribute("aria-busy");
	await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
	await expect(page.getByTestId("overview-backlog")).toHaveCount(0);
	expect(
		existsSync(join(workdir, "state", "carbonless", "triage-auto.json")),
	).toBe(false);
});

test("the switch in Settings: counting never reads as none, its row keeps its place, and it fits the phone", async ({
	page,
	workdir,
	pr,
	agentCrb,
	isMobile,
}) => {
	const { home } = await setup(
		{ workdir, pr, agentCrb },
		{ env: { [TEST_HOOKS_ENV]: token } },
	);
	await sized(page, isMobile);
	await page.goto(new URL("/settings", home).href);
	await expect(toggle(page)).toBeVisible();
	await expectNoPageOverflow(page);
	// Where a tap lands is asked of the screen.
	await toggle(page).scrollIntoViewIfNeeded();
	expect(await tapHeight(toggle(page))).toBeGreaterThanOrEqual(40);
	expect(await tapWidth(toggle(page))).toBeGreaterThanOrEqual(40);
	await shot(page, "off");

	// The count is held: crb says it is still counting.
	let counting = true;
	await page.route("**/api/overview-settings/backlog", async (route) => {
		if (!counting) return route.continue();
		const backlog = { waiting: 0, counting: true, error: null };
		await route.fulfill({ json: { backlog } });
	});
	await toggle(page).click();
	const row = page.getByTestId("overview-backlog");
	const spot = () =>
		page
			.getByTestId("overview-analysis")
			.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
	let at = 0;
	await expectLoadingThen({
		loading: row.getByRole("status", { name: "Counting the PRs that wait" }),
		empty: [offer(page), page.getByText("None left from before")],
		release: async () => {
			at = await spot();
			counting = false;
		},
		result: offer(page),
	});
	expect(await spot()).toBe(at);
	await expect(offer(page)).toHaveText("Analyze the 2 waiting");
	await offer(page).scrollIntoViewIfNeeded();
	expect(await tapHeight(offer(page))).toBeGreaterThanOrEqual(40);
	await expectNoPageOverflow(page);
	await shot(page, "on");
});

test("with no agent the switch is off, and says why; the agent gone while it is on pauses it", async ({
	page,
	workdir,
	pr,
	agentCrb,
	isMobile,
}) => {
	const { p, home } = await setup(
		{ workdir, pr, agentCrb },
		{ agent: false, env: { [TEST_HOOKS_ENV]: token } },
	);
	await sized(page, isMobile);
	await page.goto(new URL("/settings", home).href);
	await expect(toggle(page)).toHaveAttribute("aria-disabled", "true");
	await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
	await expect(page.getByTestId("overview-auto-why")).toHaveText(
		"No agent is configured",
	);
	await expectNoPageOverflow(page);
	await shot(page, "no-agent");

	const config = join(workdir, "config", "carbonless", "config.json");
	writeFileSync(
		config,
		JSON.stringify({
			...JSON.parse(readFileSync(config, "utf8")),
			overview: { auto: true, autoSince: new Date().toISOString() },
		}),
	);
	const before = p.ghLog();
	await hook(home, "auto-poll");
	expect(p.ghLog()).toBe(before);
	await page.reload();
	await expect(page.getByTestId("overview-auto-why")).toHaveText(
		"Paused: no agent is configured",
	);
	await expect(page.getByTestId("overview-backlog")).toHaveCount(0);
	await shot(page, "paused");
	await toggle(page).click();
	await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
	await expect(toggle(page)).toHaveAttribute("aria-disabled", "true");
});
