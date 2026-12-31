import { readFileSync } from "node:fs";
import type { Locator, Page, Request, Response } from "@playwright/test";
import {
	RUN_AGAIN,
	release,
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import { expect, type Pr, type PrOptions, reviewPage, test } from "./fixtures";

/**
 * The Final Verdict tab and the verdict card (also after the last file in
 * Files changed). The viewer is Octo_Cat. GitHub says BLOCKED, review
 * required, the rule unreadable: a required check failing (jira), one not
 * required running (e2e), one required passing (unit), the platform team
 * asked as code owner, rev2 asked; threads: rev1's on a.txt:2, Octo_Cat's
 * own on new.txt:1.
 */
const LONG_TITLE =
	"Refactor the widget cache so eviction, expiry and the HTTP client retries share one clock";

function fixture(): PrOptions {
	return {
		baseDate: "2026-01-01T00:00:00Z",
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
		overview: {
			title: LONG_TITLE,
			author: { login: "alice" },
			mergeStateStatus: "BLOCKED",
			reviewDecision: "REVIEW_REQUIRED",
			reviewRequests: [
				{ __typename: "User", login: "rev2", asCodeOwner: false },
				{
					__typename: "Team",
					name: "Platform",
					slug: "platform",
					asCodeOwner: true,
				},
			],
			statusCheckRollup: [
				{
					__typename: "CheckRun",
					name: "jira",
					status: "COMPLETED",
					conclusion: "FAILURE",
					detailsUrl: "https://ci.example/jira",
					required: true,
				},
				{
					__typename: "CheckRun",
					name: "e2e",
					status: "IN_PROGRESS",
					conclusion: null,
					detailsUrl: "https://ci.example/e2e",
					required: false,
				},
				{
					__typename: "CheckRun",
					name: "unit",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					detailsUrl: "https://ci.example/unit",
					required: true,
				},
			],
		},
	};
}

const PENDING = {
	author: { login: "Octo_Cat", __typename: "User" },
	state: "PENDING",
	submittedAt: null,
	createdAt: "2026-01-03T00:00:00Z",
};

async function setup(
	pr: (opts?: PrOptions) => Promise<Pr>,
	scenario: Partial<Scenario> = {},
	more: Partial<PrOptions> = {},
) {
	const p = await pr({ ...fixture(), ...more });
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: "a.txt", line: 2, subjectType: "LINE" }, [
				threadComment({
					login: "rev1",
					text: "Changed how?",
					createdAt: "2026-01-02T08:00:00Z",
					commit: head,
					diffHunk: "@@ -1,2 +1,2 @@\n line 1\n-line 2\n+line 2 changed",
				}),
			]),
			reviewThread({ path: "new.txt", line: 1, subjectType: "LINE" }, [
				threadComment({
					login: "Octo_Cat",
					text: "My own question",
					createdAt: "2026-01-02T09:00:00Z",
					commit: head,
					diffHunk: "@@ -0,0 +1 @@\n+new",
				}),
			]),
		];
		Object.assign(s, scenario);
	});
	return p;
}

interface StoredReview {
	author?: { login: string };
	state: string;
	body?: string;
}

/** The PR's reviews as the fake gh stores them. */
function reviews(p: Pr): StoredReview[] {
	const s = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	return (s.prs[p.number]?.graphql?.reviews ?? []) as StoredReview[];
}

const submitted = (p: Pr) => reviews(p).filter((r) => r.state !== "PENDING");

const tabCard = (page: Page) => page.getByTestId("verdict-card-tab");
const filesCard = (page: Page) => page.getByTestId("verdict-card-files");
const verdictButton = (card: Locator, name: string) =>
	card.getByRole("button", { name, exact: true });
const isGet = (r: Request, endpoint: string) =>
	r.method() === "GET" &&
	new URL(r.url()).pathname.endsWith(`/${endpoint}`) &&
	new URL(r.url()).pathname.startsWith("/api/r/");

/**
 * A first verdict that lands starts patch set 1: the page reads its session
 * again, and once that is back it asks the verdict facts again under the
 * new head key. Between the two the buttons used to wait ("Comparing with
 * your verdict", aria-disabled) and drop a press (CAR-303); since CAR-309
 * they stay live (a verdict on the head itself has nothing to compare), and
 * this keeps the next press on settled reads. Call it before pressing the
 * first verdict; await what it returns before the next press.
 */
function comparedAgain(page: Page, card: Locator): () => Promise<void> {
	let sessionBack = false;
	const onResponse = (r: Response) => {
		if (isGet(r.request(), "session")) sessionBack = true;
	};
	page.on("response", onResponse);
	// Asked after the session came back: the re-ask, never the read the
	// verdict itself started.
	const reasked = page.waitForRequest(
		(r) => sessionBack && isGet(r, "verdict"),
	);
	// A test failing before it awaits this: the page closes on the wait.
	reasked.catch(() => {});
	return async () => {
		await (await reasked).response();
		page.off("response", onResponse);
		await expect(verdictButton(card, "Comment")).not.toHaveAttribute(
			"aria-disabled",
			"true",
		);
	};
}

const chip = (page: Page) => page.getByTestId("refused-bar");
const item = (page: Page) => page.getByTestId("refused-write");

async function openTab(page: Page) {
	await page.getByRole("link", { name: "Final Verdict" }).click();
	await expect(page.getByTestId("github-status")).toBeVisible();
}

/** Screenshots for the report, when DESIGN_SHOTS names a folder. */
async function shot(page: Page, name: string, isMobile: boolean) {
	const dir = process.env.DESIGN_SHOTS;
	if (!dir) return;
	await page.screenshot({
		path: `${dir}/${name}-${isMobile ? "phone" : "desktop"}.png`,
		fullPage: true,
	});
}

test("the tab isn't read on first open of the Overview, only once shown; it lists the blockers", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(pr);
	const s = await startCrb();
	const verdictReads: string[] = [];
	page.on("request", (r) => {
		if (
			/^\/api\/r\/[^/]+\/verdict$/.test(new URL(r.url()).pathname) &&
			r.method() === "GET"
		) {
			verdictReads.push(r.url());
		}
	});
	await page.goto(s.url);
	await expect(
		page.getByRole("region", { name: "Human reviews" }).getByTestId("thread"),
	).toHaveCount(2);
	expect(verdictReads).toEqual([]);
	await openTab(page);
	expect(verdictReads).toHaveLength(1);
	await expect(page.getByTestId("github-status")).toContainText(
		"GitHub: blocked",
	);
	const list = page.getByRole("list", { name: "Blockers" });
	const row = (text: string | RegExp) =>
		list.getByTestId("blocker").filter({ hasText: text });
	// Required: tagged, red.
	await expect(row("jira failing")).toHaveAttribute("data-required", "true");
	await expect(row("jira failing").getByTestId("required-tag")).toBeVisible();
	await expect(row("jira failing").getByRole("link")).toHaveAttribute(
		"href",
		"https://ci.example/jira",
	);
	// The rule unreadable: the code owner is a detail of review required.
	await expect(row("Review required")).toHaveAttribute("data-required", "true");
	await expect(row("Review required")).toContainText(/platform.*code owner/i);
	// Not required: untagged, yellow.
	await expect(row("e2e running")).not.toHaveAttribute("data-required");
	await expect(row("e2e running")).toHaveAttribute("data-tone", "warn");
	// Threads, the reviewer's own first, each linking to its card.
	const threads = list.locator('[data-kind="thread"]');
	await expect(threads).toHaveCount(2);
	await expect(threads.first()).toContainText("My own question");
	await expect(threads.first()).toContainText("you");
	await expect(threads.nth(1)).toContainText("a.txt:2");
	await expect(row("Waiting on rev2")).toBeVisible();
	await expect(row(/1 check passing/)).toHaveAttribute("data-kind", "summary");
	await shot(page, "verdict-tab", isMobile);
	await threads.nth(1).getByRole("link").click();
	const card = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread")
		.filter({ hasText: "a.txt" });
	await expect(card).toBeFocused();
	await expect(card).toBeInViewport();
});

/** The PR's scenario entry and its view, to edit in place. */
function prOf(s: Scenario, p: Pr) {
	const entry = s.prs[p.number];
	if (!entry) throw new Error("no PR in the scenario");
	return entry;
}

/** The PR's unresolved threads as the fake gh stores them. */
function unresolved(p: Pr): string {
	const s = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	const threads = (prOf(s, p).graphql?.reviewThreads ?? []) as {
		isResolved: boolean;
	}[];
	return JSON.stringify(threads.filter((t) => !t.isResolved));
}

test("a base that asks for resolved conversations: open threads are required, and resolving them clears the reason", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await setup(
		pr,
		{ mergeRepo: { requiresConversationResolution: true } },
		{
			overview: {
				...fixture().overview,
				mergeable: "MERGEABLE",
				mergeStateStatus: "CLEAN",
				reviewDecision: null,
				reviewRequests: [],
				statusCheckRollup: [],
			},
		},
	);
	p.editScenario((s) => {
		prOf(s, p).rule = {
			approvals: 0,
			codeOwners: false,
			strict: false,
			conversations: true,
		};
	});
	if (isMobile) await page.setViewportSize({ width: 360, height: 740 });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const status = page.getByTestId("github-status");
	await expect(status).toContainText("GitHub: blocked");
	await expect(status).toContainText("2 required");
	const rows = page
		.getByRole("list", { name: "Blockers" })
		.locator('[data-kind="thread"]');
	await expect(rows).toHaveCount(2);
	for (const row of await rows.all()) {
		await expect(row).toHaveAttribute("data-required", "true");
		await expect(row).toHaveAttribute("data-tone", "bad");
		// Its words keep room beside the chip, on a phone too.
		const link = await row.getByRole("link").boundingBox();
		expect(link?.width ?? 0).toBeGreaterThan(120);
	}
	await shot(page, "conversations", isMobile);
	/** To the thread from its row, and Resolve. */
	const resolve = async (text: string) => {
		await rows.filter({ hasText: text }).getByRole("link").click();
		const card = page
			.getByRole("region", { name: "Human reviews" })
			.getByTestId("thread")
			.filter({ hasText: text });
		await expect(card).toBeFocused();
		await card.getByRole("button", { name: "Resolve", exact: true }).click();
	};
	await resolve("My own question");
	await expect.poll(() => unresolved(p)).not.toContain("My own question");
	await openVerdict(page);
	await expect(rows).toHaveCount(1);
	// The last one, its write held: being checked, never "GitHub doesn't say
	// why", until the reads after it are back.
	let send = () => {};
	const sent = new Promise<void>((done) => {
		send = done;
	});
	await page.route(
		/\/api\/r\/[^/]+\/threads\/[^/]+\/resolve/,
		async (route) => {
			await sent;
			await route.continue();
		},
	);
	p.editScenario((s) => {
		s.hold = ["mergeFacts"];
	});
	await resolve("Changed how?");
	await openVerdict(page);
	const checking = async () => {
		await expect(status).toContainText("GitHub: checking…");
		await expect(status).toHaveAttribute("aria-busy", "true");
		await expect(page.getByText("GitHub doesn't say why")).toHaveCount(0);
	};
	await checking();
	send();
	await expect.poll(() => unresolved(p)).toBe("[]");
	await checking();
	release(p.scenarioPath, "mergeFacts");
	// GitHub is read again by itself: ready, nothing left in the way.
	await expect(page.getByTestId("merge-block").first()).toBeVisible();
	await expect(rows).toHaveCount(0);
	await expect(
		page.getByRole("list", { name: "Blockers" }).getByTestId("blocker"),
	).toHaveText([/Ready to merge/]);
});

/** The Final Verdict tab, whatever takes the GitHub line's place. */
async function openVerdict(page: Page) {
	await page.getByRole("link", { name: "Final Verdict" }).click();
	await expect(page.getByTestId("verdict-page")).toBeVisible();
}

test("a blocked PR always says why: a check that never reported, a rule crb can't check, a draft", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await setup(
		pr,
		{},
		{
			overview: {
				...fixture().overview,
				mergeable: "MERGEABLE",
				reviewDecision: null,
				reviewRequests: [],
				statusCheckRollup: [],
			},
		},
	);
	p.editScenario((s) => {
		const entry = prOf(s, p);
		if (entry.graphql) entry.graphql.reviewThreads = [];
		entry.rule = {
			approvals: 0,
			codeOwners: false,
			strict: false,
			contexts: ["license/cla"],
		};
	});
	if (isMobile) await page.setViewportSize({ width: 360, height: 740 });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const status = page.getByTestId("github-status");
	const required = page
		.getByRole("list", { name: "Blockers" })
		.locator('[data-required="true"]');
	await expect(status).toContainText("GitHub: blocked");
	await expect(required).toHaveText([/license\/cla hasn't reported/]);
	await shot(page, "check-not-reported", isMobile);
	p.editScenario((s) => {
		prOf(s, p).rule = {
			approvals: 0,
			codeOwners: false,
			strict: false,
			other: ["update", "required_signatures"],
		};
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(required).toHaveText([
		/Only some people can merge into main\s*Maybe also: signed commits/,
	]);
	await expect(required.getByRole("link")).toHaveAttribute(
		"href",
		new RegExp(`/pull/${p.number}$`),
	);
	await shot(page, "restricted", isMobile);
	p.editScenario((s) => {
		prOf(s, p).rule = {
			approvals: 0,
			codeOwners: false,
			strict: false,
			other: ["required_signatures"],
		};
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(required).toHaveText([
		/Blocked, GitHub doesn't say why\s*Maybe: signed commits/,
	]);
	await shot(page, "unexplained", isMobile);
	// GitHub calls a draft's merge state CLEAN: still blocked.
	p.editScenario((s) => {
		const entry = prOf(s, p);
		entry.rule = { approvals: 0, codeOwners: false, strict: false };
		entry.view.isDraft = true;
		entry.view.mergeStateStatus = "CLEAN";
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(required).toHaveText([/Draft/]);
	await expect(status).toContainText("GitHub: blocked");
	await shot(page, "draft", isMobile);
});

test("a required check run again is listed once, by its newest run: the one that passed blocks nothing", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await setup(
		pr,
		{},
		{
			overview: {
				...fixture().overview,
				mergeable: "MERGEABLE",
				reviewDecision: null,
				reviewRequests: [],
				statusCheckRollup: RUN_AGAIN,
			},
		},
	);
	p.editScenario((s) => {
		const graph = prOf(s, p).graphql;
		if (graph) graph.reviewThreads = [];
	});
	const s = await startCrb();
	await page.goto(s.url);
	const ready = page
		.getByRole("region", { name: "Is it ready" })
		.getByRole("list", { name: "Readiness" });
	await expect(ready.getByRole("listitem")).toHaveText([
		"No conflicts",
		"1 failing",
		"1 passing",
	]);
	await openTab(page);
	const rows = page
		.getByRole("list", { name: "Blockers" })
		.getByTestId("blocker");
	await expect(rows.and(page.locator("[data-required]"))).toHaveText([
		/release-gate failing/,
	]);
	await expect(rows.filter({ hasText: "release-note" })).toHaveCount(0);
	await expect(page.getByTestId("github-status")).toContainText("1 required");
	await expect(rows.last()).toContainText("1 check passing");
	await shot(page, "run-again", isMobile);
});

test("approve with no message: You approved, and the Overview's reviewer list shows it", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	await expect(verdictButton(card, "Approve")).toHaveAccessibleDescription(
		"Allow merging after remaining comments are resolved",
	);
	await expect(verdictButton(card, "Comment")).toHaveAccessibleDescription(
		"No approval, but approval by someone else acceptable",
	);
	await expect(
		verdictButton(card, "Request changes"),
	).toHaveAccessibleDescription("Disallow merging without another review");
	for (const name of ["Approve", "Comment", "Request changes"]) {
		const box = await verdictButton(card, name).boundingBox();
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
	}
	await verdictButton(card, "Approve").click();
	await expect(card.getByTestId("your-verdict")).toContainText("You approved");
	await expect
		.poll(() => submitted(p).map((r) => r.state))
		.toEqual(["APPROVED"]);
	// No message: no body sent.
	expect(submitted(p)[0]?.body ?? "").toBe("");
	await page.getByRole("link", { name: "Overview" }).click();
	await expect(
		page
			.getByRole("region", { name: "Who's on it" })
			.getByRole("img", { name: "Approved" }),
	).toBeVisible();
});

test("each verdict choice shows its calavera in the choice's colour, hidden from assistive tech; You approved shows the smiling one", async ({
	page,
	pr,
	startCrb,
}) => {
	await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	for (const [name, kind] of [
		["Approve", "smile"],
		["Comment", "talk"],
		["Request changes", "stern"],
	] as const) {
		// The accessible name is the word alone, as before.
		const button = verdictButton(card, name);
		await expect(button).toBeVisible();
		const skull = button.locator("svg");
		await expect(skull).toHaveCount(1);
		await expect(skull).toHaveAttribute("data-skull", kind);
		await expect(skull).toHaveAttribute("aria-hidden", "true");
		await expect(skull).toBeVisible();
		// Painted in the choice's meaning colour: the outline's stroke and an
		// eye's fill are the button's own text colour (not just an inherited
		// `color` that a raw fill would ignore).
		const [text, outline, eye] = await button.evaluate((b) => [
			getComputedStyle(b).color,
			getComputedStyle(b.querySelector("svg > path") as Element).stroke,
			getComputedStyle(b.querySelector('svg circle[cx="8.8"]') as Element).fill,
		]);
		expect(outline).toBe(text);
		expect(eye).toBe(text);
		// In the 16px slot the octicon had.
		const box = await skull.boundingBox();
		expect(Math.round(box?.width ?? 0)).toBe(16);
	}
	await verdictButton(card, "Approve").click();
	const yours = card.getByTestId("your-verdict");
	await expect(yours).toContainText("You approved");
	await expect(yours.locator('svg[data-skull="smile"]')).toHaveAttribute(
		"aria-hidden",
		"true",
	);
});

test("comment with a message; request changes with the box off opens and focuses it first", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	await card.getByRole("checkbox", { name: "Include a message" }).check();
	await card.getByRole("textbox", { name: "Message" }).fill("Reads well");
	const compared = comparedAgain(page, card);
	await verdictButton(card, "Comment").click();
	await expect(card.getByTestId("your-verdict")).toContainText("You commented");
	await expect
		.poll(() => submitted(p).at(-1)?.body ?? "")
		.toContain("Reads well");
	await compared();
	// The box is closed again: Request changes ticks and focuses it, sends nothing.
	await expect(card.getByRole("textbox", { name: "Message" })).toHaveCount(0);
	await verdictButton(card, "Request changes").click();
	const box = card.getByRole("textbox", { name: "Message" });
	await expect(box).toBeFocused();
	await expect(
		card.getByRole("checkbox", { name: "Include a message" }),
	).toBeChecked();
	expect(submitted(p)).toHaveLength(1);
	await page.keyboard.type("Please add tests");
	// By keyboard: the message, the Next line (its sign, its chips, Add
	// last), then the buttons.
	const line = card.getByRole("group", { name: "Next" });
	const add = line.getByRole("button", { name: "Add someone" });
	await expect(add).toBeVisible();
	await page.keyboard.press("Tab");
	await expect(line.getByRole("img", { name: "Next" })).toBeFocused();
	const stops = await line.evaluate(
		(el) => el.querySelectorAll("button, [tabindex='0']").length,
	);
	for (let i = 1; i < stops; i++) await page.keyboard.press("Tab");
	await expect(add).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(verdictButton(card, "Approve")).toBeFocused();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Tab");
	await expect(verdictButton(card, "Request changes")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(card.getByTestId("your-verdict")).toContainText(
		"You requested changes",
	);
	await expect
		.poll(() => submitted(p).map((r) => r.state))
		.toEqual(["COMMENTED", "CHANGES_REQUESTED"]);
	expect(submitted(p).at(-1)?.body).toContain("Please add tests");
});

test("a verdict on its way shows at once, holds the buttons, and posts once for a double press", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr, { hold: ["verdict"] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	await verdictButton(card, "Approve").dblclick();
	await expect(card.getByTestId("your-verdict")).toContainText(
		"You approved just now",
	);
	await expect(
		card.getByTestId("your-verdict").getByRole("img", { name: "Sending" }),
	).toBeVisible();
	for (const name of ["Approve", "Comment", "Request changes"]) {
		await expect(verdictButton(card, name)).toHaveAttribute(
			"aria-disabled",
			"true",
		);
	}
	await verdictButton(card, "Request changes").click({ force: true });
	release(p.scenarioPath, "verdict");
	await expect(
		card.getByTestId("your-verdict").getByRole("img", { name: "Sending" }),
	).toHaveCount(0);
	await expect(card.getByTestId("your-verdict")).toContainText("You approved");
	expect(submitted(p).map((r) => r.state)).toEqual(["APPROVED"]);
});

test("a refused verdict: listed under the chip, Retry lands it; a second one is dropped", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/403/);
	const p = await setup(pr, {
		failNext: { op: "verdict", status: 403, message: "Not allowed here" },
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	await verdictButton(card, "Approve").click();
	await expect(chip(page)).toHaveAccessibleName("1 not posted");
	await expect(item(page)).toContainText("Verdict · Approve");
	await expect(item(page)).toContainText("Not allowed here");
	expect(submitted(p)).toEqual([]);
	await item(page).getByRole("button", { name: "Retry verdict" }).click();
	await expect(chip(page)).toHaveCount(0);
	await expect
		.poll(() => submitted(p).map((r) => r.state))
		.toEqual(["APPROVED"]);
	// A second one, refused, with a message: Drop asks, then it and its message go.
	p.editScenario((sc) => {
		sc.failNext = { op: "verdict", status: 403, message: "Not allowed here" };
	});
	await card.getByRole("checkbox", { name: "Include a message" }).check();
	await card.getByRole("textbox", { name: "Message" }).fill("Second thoughts");
	await verdictButton(card, "Comment").click();
	await expect(item(page)).toContainText("Verdict · Comment");
	// Its message is kept with it (what Retry would send), not in the box.
	await expect(item(page)).toContainText("Second thoughts");
	await item(page).getByRole("button", { name: "Drop verdict" }).click();
	await page
		.getByRole("alertdialog", { name: "Drop this? Its text is lost" })
		.getByRole("button", { name: "Drop" })
		.click();
	await expect(chip(page)).toHaveCount(0);
	expect(submitted(p)).toHaveLength(1);
});

test("a pending review on GitHub refuses the verdict with the pending-review notice", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/409/);
	const p = await setup(pr, {}, { reviews: [PENDING] });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	// Read up front, as on the Overview.
	await expect(card.getByTestId("pending-review-warning")).toBeVisible();
	await verdictButton(card, "Approve").click();
	await expect(item(page)).toContainText(
		"A pending review on GitHub blocks it",
	);
	await expect(
		item(page).getByRole("link", { name: "Open on GitHub" }),
	).toHaveAttribute(
		"href",
		`https://github.com/${p.ownerRepo}/pull/${p.number}/files`,
	);
});

test("the Files changed end card: the verdict, its blockers' count, clear of the Files button", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	const card = filesCard(page);
	await card.scrollIntoViewIfNeeded();
	await expect(card.getByTestId("verdict-blockers-link")).toHaveText(
		/Blockers: \d+/,
	);
	if (isMobile) {
		// Scrolled to the very end, the floating Files button covers none of it.
		await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
		const files = page.getByRole("button", { name: "Files", exact: true });
		const a = await files.boundingBox();
		const b = await verdictButton(card, "Request changes").boundingBox();
		if (a && b) {
			const overlap =
				a.x < b.x + b.width &&
				b.x < a.x + a.width &&
				a.y < b.y + b.height &&
				b.y < a.y + a.height;
			expect(overlap).toBe(false);
		}
	}
	await shot(page, "verdict-files-end", isMobile);
	await verdictButton(card, "Approve").click();
	await expect(card.getByTestId("your-verdict")).toContainText("You approved");
	await expect
		.poll(() => submitted(p).map((r) => r.state))
		.toEqual(["APPROVED"]);
	await card.getByTestId("verdict-blockers-link").click();
	await expect(page.getByTestId("github-status")).toBeVisible();
});

test("the three tabs, the agent chip and Refresh fit at 360px with no horizontal scroll", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(!isMobile, "phone layout");
	await setup(pr);
	const s = await startCrb();
	await page.setViewportSize({ width: 360, height: 740 });
	await page.goto(reviewPage(s.url, "verdict"));
	await expect(page.getByTestId("github-status")).toBeVisible();
	const nav = page.getByRole("navigation", { name: "PR pages" });
	await expect(nav.getByRole("link", { name: "Files changed" })).toHaveText(
		"Files",
		{ useInnerText: true },
	);
	await expect(nav.getByRole("link", { name: "Final Verdict" })).toHaveText(
		"Verdict",
		{ useInnerText: true },
	);
	// Scrolled until the header sticks, the agent chip beside the mark
	// (the title's pill has no room beside it at 360px).
	await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
	await expect(page.getByTestId("compact-title")).not.toHaveAttribute("inert");
	const row = await page.getByTestId("app-header-row").boundingBox();
	for (const el of [
		page.getByTestId("app-header-row").getByTestId("agent-chip"),
		nav.getByRole("link", { name: "Overview" }),
		nav.getByRole("link", { name: "Files changed" }),
		nav.getByRole("link", { name: "Final Verdict" }),
		page.getByRole("button", { name: "Refresh" }),
		page.getByRole("button", { name: "Settings" }),
	]) {
		const box = await el.boundingBox();
		expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
		expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
			(row?.x ?? 0) + (row?.width ?? 360) + 0.5,
		);
	}
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		),
	).toBeLessThanOrEqual(0);
	// The three verdict buttons share one row.
	const card = tabCard(page);
	const tops = await Promise.all(
		["Approve", "Comment", "Request changes"].map(async (n) =>
			Math.round((await verdictButton(card, n).boundingBox())?.y ?? -1),
		),
	);
	expect(new Set(tops).size).toBe(1);
	await expect(verdictButton(card, "Request changes")).toHaveText("Changes", {
		useInnerText: true,
	});
});

test("the Files end card reads GitHub's merge facts only once the first open has settled", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr, { hold: ["threads"] });
	const s = await startCrb();
	const verdictReads: string[] = [];
	page.on("request", (r) => {
		if (
			/^\/api\/r\/[^/]+\/verdict$/.test(new URL(r.url()).pathname) &&
			r.method() === "GET"
		) {
			verdictReads.push(r.url());
		}
	});
	await page.goto(reviewPage(s.url, "files"));
	// A short PR: the card is on screen at once, while the threads are held.
	const card = filesCard(page);
	await expect(card).toBeInViewport();
	await expect(card.getByTestId("verdict-blockers-link")).toHaveText(
		"Blockers",
	);
	expect(verdictReads).toEqual([]);
	release(p.scenarioPath, "threads");
	await expect(card.getByTestId("verdict-blockers-link")).toHaveText(
		/Blockers: \d+/,
	);
	expect(verdictReads).toHaveLength(1);
});

test("a reload while a verdict is on its way resends it: one review lands, under the same client id", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await setup(pr, { hold: ["verdict"] });
	const s = await startCrb();
	const posts: { clientId: string; retry: boolean }[] = [];
	page.on("request", (r) => {
		if (
			/^\/api\/r\/[^/]+\/verdict$/.test(new URL(r.url()).pathname) &&
			r.method() === "POST"
		) {
			posts.push(r.postDataJSON() as { clientId: string; retry: boolean });
		}
	});
	page.on("dialog", (d) => void d.accept());
	await page.goto(reviewPage(s.url, "verdict"));
	await verdictButton(tabCard(page), "Approve").click();
	await expect.poll(() => posts.length).toBe(1);
	await page.reload();
	// The next page resends what was pressed, looking for it first.
	await expect.poll(() => posts.length).toBe(2);
	expect(posts[1]).toMatchObject({ clientId: posts[0]?.clientId, retry: true });
	await expect(tabCard(page).getByTestId("your-verdict")).toContainText(
		"You approved just now",
	);
	release(p.scenarioPath, "verdict");
	await expect(
		tabCard(page).getByTestId("your-verdict").getByRole("img", {
			name: "Sending",
		}),
	).toHaveCount(0);
	await expect
		.poll(() => submitted(p).map((r) => r.state))
		.toEqual(["APPROVED"]);
	// Settled: nothing more goes out.
	expect(posts).toHaveLength(2);
	expect(submitted(p)).toHaveLength(1);
});

const reviewRows = (page: Page) =>
	page
		.getByTestId("verdict-reviews")
		.getByRole("list", { name: "Reviews", exact: true })
		.getByTestId("review-row");

test("switching to Comment withdraws a request for changes: You commented, the Reviews row and the blocker follow", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	await card.getByRole("checkbox", { name: "Include a message" }).check();
	await card.getByRole("textbox", { name: "Message" }).fill("Please add tests");
	const compared = comparedAgain(page, card);
	await verdictButton(card, "Request changes").click();
	await expect(card.getByTestId("your-verdict")).toContainText(
		"You requested changes",
	);
	const blocker = page
		.getByRole("list", { name: "Blockers" })
		.getByTestId("blocker")
		.filter({ hasText: "Changes requested by you" });
	await expect(blocker).toHaveAttribute("data-required", "true");
	await expect(reviewRows(page).first()).toHaveAttribute(
		"data-state",
		"CHANGES_REQUESTED",
	);
	// Before pressing, Comment says what it does to the standing opinion.
	await expect(verdictButton(card, "Comment")).toHaveAccessibleDescription(
		/Replaces your request for changes/,
	);
	await compared();
	await card.getByRole("checkbox", { name: "Include a message" }).check();
	await card.getByRole("textbox", { name: "Message" }).fill("Fine after all");
	await verdictButton(card, "Comment").click();
	await expect(card.getByTestId("your-verdict")).toContainText("You commented");
	await expect
		.poll(() => submitted(p).map((r) => r.state))
		.toEqual(["DISMISSED", "COMMENTED"]);
	await expect(blocker).toHaveCount(0);
	await expect(reviewRows(page).first()).toHaveAttribute(
		"data-state",
		"COMMENTED",
	);
	await expect(reviewRows(page).first()).toHaveAttribute("data-you", "true");
	// Held through the read: GitHub agrees.
	await expect(card.getByTestId("your-verdict")).toContainText("You commented");
	await expect(verdictButton(card, "Comment")).toHaveAccessibleDescription(
		"No approval, but approval by someone else acceptable",
	);
	await expect(page.getByTestId("verdict-still-stands")).toHaveCount(0);
	await shot(page, "verdict-switched", isMobile);
});

test("a refused dismissal: the comment posts, a yellow notice says the request for changes stands, nothing under not posted", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await setup(pr);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	await card.getByRole("checkbox", { name: "Include a message" }).check();
	await card.getByRole("textbox", { name: "Message" }).fill("Please add tests");
	const compared = comparedAgain(page, card);
	await verdictButton(card, "Request changes").click();
	await expect
		.poll(() => submitted(p).map((r) => r.state))
		.toEqual(["CHANGES_REQUESTED"]);
	await expect(
		card.getByTestId("your-verdict").getByRole("img", { name: "Sending" }),
	).toHaveCount(0);
	p.editScenario((sc) => {
		sc.failNext = {
			op: "dismiss",
			status: 403,
			message: "Resource not accessible by integration",
		};
	});
	await compared();
	await card.getByRole("checkbox", { name: "Include a message" }).check();
	await card.getByRole("textbox", { name: "Message" }).fill("Fine after all");
	await verdictButton(card, "Comment").click();
	const notice = card.getByTestId("verdict-still-stands");
	await expect(notice).toContainText(
		"Commented; your request for changes still stands: Resource not accessible by integration",
	);
	await expect
		.poll(() => submitted(p).map((r) => r.state))
		.toEqual(["CHANGES_REQUESTED", "COMMENTED"]);
	await expect(chip(page)).toHaveCount(0);
	// GitHub's view: the request for changes stands.
	await expect(card.getByTestId("your-verdict")).toContainText(
		"You requested changes",
	);
	await shot(page, "verdict-still-stands", isMobile);
});

test("the Reviews section lists each reviewer: yours first, approvals and changes requested, earlier pushes; no horizontal scroll", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await setup(pr);
	const head = p.repo.shas.at(-1) ?? "";
	const earlier = p.repo.shas.at(-2) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		const review = (login: string, state: string, at: string, oid = head) => ({
			author: { login, __typename: "User" },
			state,
			submittedAt: at,
			body: "",
			commit: { oid },
		});
		graph.reviews = [
			review(
				"maya-with-a-rather-long-login",
				"APPROVED",
				"2026-01-03T09:00:00Z",
			),
			review("lee", "APPROVED", "2026-01-02T09:00:00Z", earlier),
			review("ravi", "CHANGES_REQUESTED", "2026-01-03T10:00:00Z"),
			review("Octo_Cat", "COMMENTED", "2026-01-02T10:00:00Z"),
			{
				...review("renovate", "COMMENTED", "2026-01-03T11:00:00Z"),
				author: { login: "renovate", __typename: "Bot" },
			},
		];
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const section = page.getByTestId("verdict-reviews");
	await expect(reviewRows(page)).toHaveCount(4);
	await expect(reviewRows(page).first()).toHaveAttribute("data-you", "true");
	await expect(reviewRows(page).nth(1)).toContainText("ravi");
	await expect(reviewRows(page).nth(1)).toHaveAttribute(
		"data-state",
		"CHANGES_REQUESTED",
	);
	await expect(reviewRows(page).nth(2)).toHaveAttribute(
		"data-state",
		"APPROVED",
	);
	await expect(reviewRows(page).nth(3)).toContainText("lee");
	await expect(
		reviewRows(page).nth(3).getByTestId("review-earlier"),
	).toBeVisible();
	await expect(reviewRows(page).nth(2).getByRole("link")).toHaveAttribute(
		"href",
		/#pullrequestreview-\d+$/,
	);
	await expect(
		section
			.getByRole("list", { name: "Bot reviews" })
			.getByTestId("review-row"),
	).toHaveCount(1);
	await expect(section.getByRole("img", { name: "2 approved" })).toBeVisible();
	await expect(
		section.getByRole("img", { name: "1 requested changes" }),
	).toBeVisible();
	// Approvals aren't folded into the summary row any more.
	await expect(page.getByRole("list", { name: "Blockers" })).not.toContainText(
		"approved",
	);
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
	await shot(page, "verdict-reviews", isMobile);
});

test("the verdict page's headings sit between hidden flourishes; the card's standing verdict is a subtitle under its title", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const p = await setup(pr);
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviews = [
			{
				author: { login: "Octo_Cat", __typename: "User" },
				state: "COMMENTED",
				submittedAt: "2026-01-02T10:00:00Z",
				body: "",
				commit: { oid: head },
			},
		];
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const card = tabCard(page);
	await expect(card.getByTestId("your-verdict")).toContainText("You commented");
	const verdictPage = page.getByTestId("verdict-page");
	for (const name of [/^Blockers/, "Reviews", "Your verdict"]) {
		const heading = verdictPage.getByRole("heading", { level: 2, name });
		await expect(heading).toBeVisible();
		const flourishes = heading.getByTestId("flourish");
		await expect(flourishes).toHaveCount(2);
		for (const f of await flourishes.all()) {
			await expect(f).toHaveAttribute("aria-hidden", "true");
		}
		// Hidden: the heading's name is its text alone.
		expect(await heading.evaluate((el) => el.textContent)).toMatch(
			/^(Blockers( · \d+)?|Reviews|Your verdict)$/,
		);
	}
	await expect(
		verdictPage.getByRole("heading", { level: 2, name: "Your verdict" }),
	).toHaveAccessibleName("Your verdict");
	// The standing verdict: under the title, in the card's header, centred.
	const title = card.getByRole("heading", { name: "Your verdict" });
	const subtitle = card.getByTestId("verdict-subtitle");
	await expect(subtitle).toContainText("You commented");
	const [t, sub, c] = await Promise.all([
		title.boundingBox(),
		card.getByTestId("your-verdict").boundingBox(),
		card.boundingBox(),
	]);
	if (!t || !sub || !c) throw new Error("not laid out");
	expect(sub.y).toBeGreaterThanOrEqual(t.y + t.height - 1);
	expect(Math.abs(sub.x + sub.width / 2 - (c.x + c.width / 2))).toBeLessThan(4);
	// Above the message box and the buttons.
	const include = await card.getByTestId("verdict-include").boundingBox();
	if (!include) throw new Error("not laid out");
	expect(sub.y + sub.height).toBeLessThanOrEqual(include.y);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
});
