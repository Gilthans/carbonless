import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import type { Locator, Page, Route } from "@playwright/test";
import { newEvent, type TriageEvent } from "../src/server/review/events";
import { RefStore } from "../src/server/review/refStore";
import { ReviewService } from "../src/server/review/reviews";
import { TriageStore } from "../src/server/triage/store";
import type { Analysis, Path, Score } from "../src/shared/triage";
import type { ReviewView } from "../src/shared/types";
import {
	type AcpScenario,
	acpLog,
	releaseAcp,
} from "../test/fake-acp/scenario";
import { homePr, type Scenario } from "../test/fake-gh/scenario";
import { testGitEnv } from "../test/git-fixture";
import { analysis, dimension } from "../test/triage";
import { type AgentOptions, test } from "./agent-ui";
import { expectNoPageOverflow, tapHeight, tapWidth } from "./files-ui";
import {
	expect,
	expectLoadingThen,
	OWNER_REPO,
	PR_NUMBER,
	type Pr,
} from "./fixtures";
import { crbEnv } from "./pr-setup";
import { storeAnalysis, triageOf } from "./triage-ui";

/**
 * Home's triage slot, Analyze and the queue behind them (CAR-604, step 4):
 * the built crb, with the fake agent storing its analyses through crb's
 * tools. Layout: both projects.
 */

// Its own crb serve: Home's view is in its config, and agents join it.
test.use({ crbServer: "own" });

const VIEWER = "octo-cat";
const [OWNER = "", REPO = ""] = OWNER_REPO.split("/");
/** The PR as Home's routes name it. */
const KEY = { owner: OWNER, repo: REPO, number: PR_NUMBER };
const TITLE = "Retry failed webhook deliveries with backoff";
const SECOND = "Pin the base image digest";
const PR = {
	files: [
		{
			message: "Retry deliveries",
			files: { "src/webhooks/delivery.ts": "export const tries = 6;\n" },
		},
	],
	overview: { title: TITLE, author: { login: "maya-k" } },
};

const shots = process.env.DESIGN_SHOTS;
async function shot(page: Page, name: string, fullPage = true) {
	if (!shots) return;
	await page.evaluate(() => document.fonts.ready.then(() => {}));
	const width = page.viewportSize()?.width ?? 0;
	await page.screenshot({
		path: `${shots}/task-10-${name}-${width}.png`,
		fullPage,
	});
}
const sized = (page: Page, isMobile: boolean) =>
	page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);

const rowOf = (page: Page, title: string) =>
	page.getByTestId("home-row").filter({ hasText: title });
const slotOf = (row: Locator) => row.locator('[data-col="triage"]');
const analyze = (row: Locator) =>
	slotOf(row).getByRole("button", { name: "Analyze", exact: true });
const analyzing = (row: Locator) =>
	slotOf(row).getByRole("status", { name: "Analyzing" });

interface ListedPr {
	number: number;
	title: string;
	author: string;
	minutes: number;
	checks?: "SUCCESS" | "FAILURE" | "PENDING";
}

const FIRST_PR: ListedPr = {
	number: PR_NUMBER,
	title: TITLE,
	author: "maya-k",
	minutes: 1,
};
const SECOND_PR: ListedPr = {
	number: 8,
	title: SECOND,
	author: "dan-n",
	minutes: 2,
};

/**
 * PR #7 served with a fake agent configured (never started), and `listed`
 * on the reviewer's Home, their turn on each. #8 is a real PR too: the same
 * commits under another number.
 */
async function setup(
	{
		pr,
		agentCrb,
		workdir,
	}: {
		pr: (opts?: object) => Promise<Pr>;
		agentCrb: (
			opts?: AgentOptions,
		) => Promise<{ url: string; stop: () => Promise<void> }>;
		workdir: string;
	},
	{
		listed = [FIRST_PR, SECOND_PR],
		scenario = {},
		agent = true,
	}: {
		listed?: ListedPr[];
		scenario?: Partial<AcpScenario>;
		agent?: boolean;
	} = {},
) {
	const p = await pr(PR);
	const head = p.repo.shas.at(-1) ?? "";
	execFileSync("git", ["update-ref", "refs/pull/8/head", head], {
		cwd: p.repo.path,
		env: testGitEnv(),
	});
	p.editScenario((s) => {
		const first = s.prs[PR_NUMBER];
		if (first) {
			s.prs[8] = {
				...first,
				view: { ...first.view, number: 8, title: SECOND } as never,
			};
		}
		s.repos = {
			[OWNER_REPO]: {
				prs: listed.map((l) =>
					homePr({
						repo: OWNER_REPO,
						number: l.number,
						title: l.title,
						author: l.author,
						requested: [s.user.login],
						head,
						checks: l.checks ?? "SUCCESS",
						updatedAt: new Date(Date.now() - l.minutes * 60_000).toISOString(),
					}),
				),
			},
		};
	});
	const crb = await agentCrb({
		scenario: {
			agent: { name: "Fake Agent", version: "9.9.9" },
			answers: [
				{
					text: "Stored.",
					tools: [{ name: "set_triage", args: stored(head, p.mergeBase) }],
				},
			],
			...scenario,
		},
		spawn: false,
		configured: agent,
	});
	const config = joinPath(workdir, "config", "carbonless");
	mkdirSync(config, { recursive: true });
	writeFileSync(
		joinPath(config, "config.json"),
		JSON.stringify({
			views: [{ name: "My PRs", repos: [OWNER_REPO] }],
			...(agent
				? {
						agent: {
							command: "claude-agent-acp",
							args: [],
							env: {},
							leash: "open",
						},
					}
				: {}),
		}),
	);
	return { p, head, crb, home: new URL("/", crb.url).href };
}

/** What the fake agent stores. */
const stored = (head: string, base: string) => ({
	head,
	base,
	summary: "Deliveries that fail are retried.",
	dimensions: [dimension("blast-radius", 2)],
	value: [],
	safety: [],
	asks: [],
	recommendation: { path: "quick", reason: "One constant" },
});

/** Where each part of the rows is, their slots' content aside. */
const boxes = (page: Page) =>
	page.evaluate(() =>
		[
			...document.querySelectorAll(
				'[data-testid="home-row"], [data-testid="home-row"] [data-col]',
			),
		].map((el) => {
			const b = el.getBoundingClientRect();
			return [
				el.getAttribute("data-col") ?? "row",
				b.x,
				b.y,
				b.width,
				b.height,
			].join(" ");
		}),
	);

test("Analyze from Home: running, the next one queued, then done, one agent at a time, with no part of a row moving", async ({
	page,
	workdir,
	pr,
	agentCrb,
	acpScenario,
	acpLogPath,
	isMobile,
}) => {
	const { p, crb, home } = await setup(
		{ workdir, pr, agentCrb },
		{ scenario: { hold: ["prompt"] } },
	);
	await sized(page, isMobile);
	const held: Route[] = [];
	const slots = (url: URL) => url.pathname === "/api/home/triage";
	await page.route(slots, (route) => void held.push(route));
	await page.goto(home);
	const first = rowOf(page, TITLE);
	const second = rowOf(page, SECOND);
	await expectLoadingThen({
		loading: slotOf(first).getByRole("status", { name: "Loading triage" }),
		empty: [slotOf(first).getByRole("button")],
		release: async () => {
			const before = await boxes(page);
			await page.unroute(slots);
			for (const route of held.splice(0)) await route.continue();
			await expect(analyze(first)).toBeVisible();
			expect(await boxes(page)).toEqual(before);
		},
		result: analyze(first),
	});
	const still = await boxes(page);

	await analyze(second).click();
	await expect(analyzing(second)).toBeVisible();
	await analyze(first).click();
	const queued = slotOf(first).getByRole("img", { name: "Queued" });
	await expect(queued).toBeVisible();
	expect(await boxes(page)).toEqual(still);
	expect(page.url()).toBe(home);
	// The review's own page says it as Home does.
	expect((await triageOf(crb.url)).run).toEqual({ state: "queued" });

	releaseAcp(acpScenario, "prompt");
	const says = "Quick Review suggested, highest score 2: One constant";
	const link = (row: Locator) => slotOf(row).getByRole("link", { name: says });
	await expect(link(second)).toBeVisible({ timeout: 30_000 });
	await expect(link(first)).toBeVisible({ timeout: 30_000 });
	expect(await boxes(page)).toEqual(still);
	await expect(link(first)).toHaveClass(/text-ok/);

	// Read-only towards GitHub, and nobody's progress.
	expect(p.ghLog()).not.toMatch(/mutation|-X (POST|PATCH|PUT|DELETE)/);
	await expect(first.locator('[data-col="coverage"]')).toBeEmpty();
	const starts = acpLog(acpLogPath).filter((e) => e.method === "initialize");
	expect(starts).toHaveLength(2);

	await link(first).click();
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}\/overview$/);
	await expect(
		page.getByText("Deliveries that fail are retried."),
	).toBeVisible();
});

test("a failed analysis says why and is asked again; one of an older push has the yellow dot", async ({
	page,
	workdir,
	pr,
	agentCrb,
	acpScenario,
	isMobile,
}) => {
	const { p, head, home } = await setup(
		{ workdir, pr, agentCrb },
		{
			scenario: {
				answers: [{ text: "", stop: "error", error: "Out of credit" }],
			},
		},
	);
	await sized(page, isMobile);
	await page.goto(home);
	const row = rowOf(page, TITLE);
	await analyze(row).click();
	const again = slotOf(row).getByRole("button", {
		name: /^Analysis failed: .*Out of credit.*\. Analyze again$/,
	});
	await expect(again).toBeVisible({ timeout: 30_000 });
	const still = await boxes(page);

	// The agent stays: it reads its scenario as it starts, so a new one is needed.
	const s = JSON.stringify({
		agent: { name: "Fake Agent", version: "9.9.9" },
		answers: [
			{
				text: "Stored.",
				tools: [{ name: "set_triage", args: stored(head, p.mergeBase) }],
			},
		],
	});
	writeFileSync(acpScenario, s);
	await page.evaluate(async () => {
		const res = await fetch("/api/home/triage");
		const { slots } = (await res.json()) as {
			slots: Record<string, { review?: string }>;
		};
		const id = Object.values(slots).find((x) => x.review)?.review;
		await fetch(`/api/r/${id}/agent/detach`, { method: "POST" });
	});
	await again.click();
	const done = slotOf(row).getByRole("link", { name: /One constant/ });
	await expect(done).toBeVisible({ timeout: 30_000 });
	expect(await boxes(page)).toEqual(still);
	await expect(done.getByTestId("triage-older")).toHaveCount(0);

	p.editScenario((x) => {
		const [listed] = x.repos?.[OWNER_REPO]?.prs ?? [];
		if (listed) (listed as { headRefOid?: string }).headRefOid = "9".repeat(40);
		// Another update than the one read, its age the same words.
		if (listed) {
			listed.updatedAt = new Date(
				Date.parse(listed.updatedAt) + 1,
			).toISOString();
		}
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(
		slotOf(row).getByRole("link", { name: /One constant\. Older push$/ }),
	).toBeVisible();
	await expect(done.getByTestId("triage-older")).toBeVisible();
	expect(await boxes(page)).toEqual(still);
});

test("after a push on a review with a patch set, Analyze covers the PR's head: the yellow dot goes, and the review stays on its patch set", async ({
	page,
	workdir,
	pr,
	agentCrb,
	acpScenario,
}) => {
	const { p, head: first, crb, home } = await setup({ workdir, pr, agentCrb });
	const api = (path: string, body?: object) => {
		const u = new URL(crb.url);
		return fetch(`${u.origin}/api${u.pathname}${path}${u.search}`, {
			...(body
				? {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
					}
				: {}),
		});
	};
	const view = (await (await api("/review")).json()) as ReviewView;
	const key = view.files[0]?.clusters[0]?.key;
	const marked = await api("/review/states", {
		revision: view.revision,
		changes: [{ key, state: "reviewed" }],
	});
	expect(marked.status).toBe(200);
	await storeAnalysis(p, crb.url, crbEnv(workdir));

	let repos: Scenario["repos"];
	p.editScenario((s) => {
		repos = s.repos;
	});
	const head = p.moveHead({
		message: "More",
		files: { "src/webhooks/more.ts": "export {};\n" },
	});
	p.editScenario((s) => {
		s.repos = repos;
		const [listed] = repos?.[OWNER_REPO]?.prs ?? [];
		if (listed) (listed as { headRefOid?: string }).headRefOid = head;
	});
	writeFileSync(
		acpScenario,
		JSON.stringify({
			agent: { name: "Fake Agent", version: "9.9.9" },
			answers: [
				{
					text: "Stored.",
					tools: [{ name: "set_triage", args: stored(head, p.mergeBase) }],
				},
			],
		}),
	);
	await page.goto(home);
	const slot = slotOf(rowOf(page, TITLE));
	await expect(slot.getByTestId("triage-older")).toBeVisible();
	// As "Analyze the N waiting" will: a done slot has no button of its own.
	const asked = await page.evaluate(async (pr) => {
		const res = await fetch("/api/home/triage/analyze", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ prs: [pr] }),
		});
		return res.status;
	}, KEY);
	expect(asked).toBe(202);
	await page.reload();
	await expect(
		slot.getByRole("link", {
			name: "Quick Review suggested, highest score 2: One constant",
			exact: true,
		}),
	).toBeVisible({ timeout: 30_000 });
	await expect(slot.getByTestId("triage-older")).toHaveCount(0);
	expect(await triageOf(crb.url)).toMatchObject({
		head,
		analysis: { head, older: false },
	});
	expect(await (await api("/session")).json()).toMatchObject({
		patchset: 1,
		snapshotHead: first,
	});
});

test("with no agent the question waits; after crb restarts, what was queued is asked for anew and nothing reads as running", async ({
	page,
	workdir,
	pr,
	agentCrb,
}) => {
	const { crb, home } = await setup(
		{ workdir, pr, agentCrb },
		{ scenario: { hold: ["prompt"] } },
	);
	await page.goto(home);
	await analyze(rowOf(page, TITLE)).click();
	await expect
		.poll(async () => (await triageOf(crb.url)).run)
		.toMatchObject({ state: "running", message: expect.any(String) });
	await expect(analyzing(rowOf(page, TITLE))).toBeVisible();
	await analyze(rowOf(page, SECOND)).click();
	await crb.stop();

	// A new process on the same clones, with no agent configured any more.
	writeFileSync(
		joinPath(workdir, "config", "carbonless", "config.json"),
		JSON.stringify({ views: [{ name: "My PRs", repos: [OWNER_REPO] }] }),
	);
	const next = await agentCrb({ configured: false });
	await page.goto(new URL("/", next.url).href);
	await expect(
		slotOf(rowOf(page, TITLE)).getByRole("link", {
			name: "Waiting for your agent",
		}),
	).toBeVisible();
	await expect(analyze(rowOf(page, SECOND))).toBeVisible();
	await expect(page.getByRole("status", { name: "Analyzing" })).toHaveCount(0);
});

test("every state in one list, each with its place, on the viewer's own PR a blank one", async ({
	page,
	workdir,
	pr,
	agentCrb,
	isMobile,
}) => {
	const own = "Rename the billing module";
	const listed: ListedPr[] = [
		{
			number: 482,
			title: "Batch the audit log writes",
			author: "maya-k",
			minutes: 180,
		},
		{
			number: 479,
			title: "Drop the legacy CSV export",
			author: "jon-s",
			minutes: 1500,
		},
		{
			number: 476,
			title: "Charge annual plans in the customer's currency",
			author: "ana-l",
			minutes: 300,
			checks: "FAILURE",
		},
		{ ...FIRST_PR, author: "raz-t", minutes: 20 },
		{ ...SECOND_PR, minutes: 10 },
		{
			number: 493,
			title: "Add a status page link to the footer",
			author: "pia-o",
			minutes: 2,
		},
		{
			number: 494,
			title: "Cache the exchange rates",
			author: "ana-l",
			minutes: 3,
		},
		{
			number: 495,
			title: "Sort invoices by due date",
			author: "jon-s",
			minutes: 4,
		},
		{
			number: 496,
			title: "Retire the old login page",
			author: "maya-k",
			minutes: 5,
		},
		{ number: 497, title: own, author: "octo_cat", minutes: 6 },
	];
	const { head, home } = await setup(
		{ workdir, pr, agentCrb },
		{ listed, scenario: { hold: ["prompt"] } },
	);
	const done = (path: Path, score: Score, reason: string, on = head) =>
		analysis(on, {
			dimensions: [dimension("blast-radius", score)],
			recommendation: { path, reason },
		});
	await seed(workdir, head, [
		[482, done("prepare", 4, "New delivery logic that is worth a close read")],
		[479, done("quick", 1, "Deletes dead code, nothing calls it")],
		[476, done("send-back", 5, "No test covers the rounding", "9".repeat(40))],
		[495, "waiting"],
		[496, "failed"],
		[494, done("prepare", 3, "Touches prices"), "send-back"],
	]);
	await sized(page, isMobile);
	await page.goto(home);
	await analyze(rowOf(page, TITLE)).click();
	await expect(analyzing(rowOf(page, TITLE))).toBeVisible();
	await analyze(rowOf(page, SECOND)).click();
	await expect(
		slotOf(rowOf(page, SECOND)).getByRole("img", { name: "Queued" }),
	).toBeVisible();

	const slot = (title: string) => slotOf(rowOf(page, title));
	await expect(
		slot("Batch the audit").getByRole("link", { name: /^Prepare.*score 4/ }),
	).toHaveClass(/text-bad/);
	await expect(
		slot("Charge annual").getByRole("link", { name: /Older push$/ }),
	).toBeVisible();
	await expect(
		slot("Sort invoices").getByRole("link", { name: "Waiting for your agent" }),
	).toBeVisible();
	await expect(
		slot("Cache the exchange").getByRole("link", {
			name: /^You chose Send Back/,
		}),
	).toHaveClass(/text-muted/);
	await expect(
		slot("Retire the old").getByRole("button", { name: /Out of credit/ }),
	).toBeVisible();
	await expect(analyze(rowOf(page, "Add a status page"))).toBeVisible();
	const blank = slotOf(page.getByTestId("home-row").filter({ hasText: own }));
	await expect(blank.locator("a, button, [role]")).toHaveCount(0);

	// The same 40px place in every row, under one another.
	const places = await page
		.getByTestId("home-row")
		.locator('[data-col="triage"] > span')
		.evaluateAll((els) =>
			els.map((el) => {
				const b = el.getBoundingClientRect();
				return `${Math.round(b.right)} ${b.width}x${b.height}`;
			}),
		);
	expect(places).toHaveLength(listed.length);
	expect(new Set(places).size).toBe(1);
	expect(places[0]).toMatch(/ 40x40$/);
	await analyze(rowOf(page, "Add a status page")).scrollIntoViewIfNeeded();
	expect(
		await tapHeight(analyze(rowOf(page, "Add a status page"))),
	).toBeGreaterThanOrEqual(40);
	expect(
		await tapWidth(analyze(rowOf(page, "Add a status page"))),
	).toBeGreaterThanOrEqual(40);
	await expectNoPageOverflow(page);
	await page.mouse.move(0, 0);
	await shot(page, "slots");
	if (!isMobile) {
		await slot("Drop the legacy").getByRole("link").hover();
		await expect(
			page.locator('[role="tooltip"]:visible', {
				hasText: "Deletes dead code",
			}),
		).toBeVisible();
		await shot(page, "slots-tooltip", false);
	}
});

/** Writes triages as crb's store does, before Home first reads the clone. */
async function seed(
	workdir: string,
	/** The head the requests are of. */
	head: string,
	prs: [number, Analysis | "waiting" | "failed", Path?][],
) {
	const env = crbEnv(workdir);
	const [owner = "", repo = ""] = OWNER_REPO.split("/");
	const saved = process.env.XDG_CACHE_HOME;
	// The clone's stamp, which tells the server that its refs moved, is there.
	process.env.XDG_CACHE_HOME = env.XDG_CACHE_HOME;
	try {
		const refs = new RefStore(
			joinPath(
				env.XDG_CACHE_HOME as string,
				"carbonless",
				"repos",
				owner,
				`${repo}.git`,
			),
		);
		for (const [number, triage, chosen] of prs) {
			const id = await new ReviewService(refs).findOrCreateReview(
				{
					owner,
					repo,
					number,
					url: `https://github.com/${OWNER_REPO}/pull/${number}`,
					baseBranch: "main",
					headBranch: `b${number}`,
					headRepo: OWNER_REPO,
				},
				VIEWER,
			);
			const events: unknown[] = [];
			if (triage === "waiting" || triage === "failed") {
				const { AgentThreadStore } = await import("../src/server/agent/store");
				const threads = new AgentThreadStore(refs, id, VIEWER);
				const t = await threads.open({
					anchor: { subject: "review" },
					text: "Triage this PR",
					by: "human",
					clientId: `seed-${number}`,
				});
				events.push(
					newEvent(
						"triage-requested",
						VIEWER,
						{
							head,
							thread: t.id,
							message: t.messages[0]?.id ?? "",
						},
						"human",
					),
				);
				if (triage === "failed") {
					await threads.message(t.id, {
						by: "ai",
						text: "",
						agent: { name: "claude", version: "1", via: "acp" },
						stop: "error",
						activity: [],
						replyTo: t.messages[0]?.id ?? "",
						error: "Out of credit",
					});
				}
			} else {
				events.push(
					newEvent(
						"triage-set",
						VIEWER,
						{ ...triage, agent: { name: "claude", version: "1" } },
						"ai",
					),
				);
				if (chosen) {
					events.push(
						newEvent(
							"triage-path",
							VIEWER,
							{ head: triage.head, path: chosen },
							"human",
						),
					);
				}
			}
			await new TriageStore(refs, id, VIEWER).append(() => ({
				summary: "crb: triage",
				events: events as TriageEvent[],
			}));
		}
	} finally {
		if (saved === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = saved;
	}
}
