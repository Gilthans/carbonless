import type { Locator, Page, Route } from "@playwright/test";
import {
	type HoldOp,
	release,
	reviewThread,
	threadComment,
	timelineComment,
	timelineCommit,
	timelineReview,
} from "../test/fake-gh/scenario";
import { fileSection, marksReady, marksStored, openFiles } from "./files-ui";
import { expect, test } from "./fixtures";
import {
	describeShifts,
	layoutShifts,
	recordLayoutShifts,
	shiftPhase,
	shiftTotals,
} from "./layout-shift";

/**
 * How much the overview may move while its parts arrive one by one: half
 * what web.dev counts as a good layout shift score (CLS, 0.1). Master
 * measured 0.09 to 0.32 here (CAR-549).
 */
const MAX_SHIFT = 0.05;

const LINES = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
const CHANGED = [5, 20];

/**
 * A thread on a changed line of a.txt, as GitHub sends it: its hunk ends
 * at the comment, so its pane shows the three rows before it and the line.
 */
const thread = (line: number, login: string, bot = false, commit?: string) =>
	reviewThread({ path: "a.txt", line }, [
		threadComment({
			login,
			bot,
			...(commit && { commit }),
			text: "Why this? It changes how the cache is filled.",
			diffHunk: [
				`@@ -${line - 3},4 +${line - 3},4 @@`,
				` line ${line - 3}`,
				` line ${line - 2}`,
				` line ${line - 1}`,
				`-line ${line}`,
				`+line ${line} changed`,
			].join("\n"),
		}),
	]);

/**
 * Holds the page's requests to the review's `/api/<path>` until the
 * returned release() lets them (and later ones) go.
 */
async function holdApi(
	page: Page,
	path: RegExp,
): Promise<{ held: () => number; release: () => Promise<void> }> {
	const routes: Route[] = [];
	let holding = true;
	await page.route(
		(url) =>
			/^\/api\/r\/[^/]+\//.test(url.pathname) &&
			path.test(url.pathname.replace(/^\/api\/r\/[^/]+/, "")),
		(route) => {
			if (holding) routes.push(route);
			else void route.continue();
		},
	);
	return {
		held: () => routes.length,
		release: async () => {
			holding = false;
			for (const r of routes.splice(0)) await r.continue();
		},
	};
}

/** The gh answers the overview waits on after the open, released in turn. */
const LATE: HoldOp[] = ["threads", "threadContent", "comments", "timeline"];

/** The PR: two changed lines of a.txt, checks, reviews and a timeline. */
const PR = {
	files: [
		{
			message: "Change two lines",
			files: {
				"a.txt": `${LINES.map((l, i) => (CHANGED.includes(i + 1) ? `${l} changed` : l)).join("\n")}\n`,
			},
		},
	],
	overview: {
		title: "Add widgets",
		author: { login: "alice" },
		reviewRequests: [{ __typename: "User", login: "rev2", asCodeOwner: false }],
		statusCheckRollup: [
			{
				__typename: "CheckRun",
				name: "unit",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl: "https://ci.example/unit",
			},
		],
	},
	timeline: [
		timelineCommit({
			login: "alice",
			at: "2026-01-01T10:00:00Z",
			oid: "a".repeat(40),
		}),
		timelineReview({
			login: "rev1",
			at: "2026-01-02T10:00:00Z",
			text: "Looks fine",
		}),
		timelineComment({
			login: "rev2",
			at: "2026-01-03T10:00:00Z",
			text: "Ping",
		}),
	],
};

/** A box's height, rounded to the pixel. */
const height = async (l: Locator) =>
	Math.round((await l.boundingBox())?.height ?? -1);

/**
 * The shifts recorded so far (only `phase`'s, if named) stay under the
 * bound; the failure says what moved, by phase.
 */
async function expectSteady(page: Page, phase?: string) {
	const all = await layoutShifts(page);
	// One phase's own shifts only, when named.
	const shifts = phase ? all.filter((x) => x.phase === phase) : all;
	const { total, byPhase } = shiftTotals(shifts);
	test.info().annotations.push({
		type: "layout shift",
		description: `${total.toFixed(4)} ${JSON.stringify(byPhase)}`,
	});
	expect(
		total,
		`layout shift ${total.toFixed(3)} ${JSON.stringify(byPhase)}\n${describeShifts(shifts)}`,
	).toBeLessThan(MAX_SHIFT);
}

/**
 * A loaded page keeps its own height: `main` ends at its last shown
 * child (its own bottom padding aside), never a screen down.
 */
async function expectNotPadded(page: Page) {
	const spare = await page.locator("main").evaluate((main) => {
		const shown = [...main.querySelectorAll(":scope > *")].filter(
			(c) => (c as HTMLElement).offsetParent !== null,
		);
		const bottom = Math.max(
			main.getBoundingClientRect().top,
			...shown.map((c) => c.getBoundingClientRect().bottom),
		);
		return (
			main.getBoundingClientRect().bottom -
			Number.parseFloat(getComputedStyle(main).paddingBottom) -
			bottom
		);
	});
	expect(spare).toBeLessThan(2);
}

/** Waits for the page's web fonts: their swap is no late answer. */
const fontsReady = (page: Page) =>
	page.evaluate(() => document.fonts.ready.then(() => true));

const VARIANTS = [
	{ name: "", width: 0, height: 0 },
	// What comes late below the first screen counts too.
	{ name: ", the whole page in view", width: 0, height: 2400 },
	// The phone's floor (principle 5): heads and titles wrap more.
	{ name: ", 360px wide", width: 360, height: 780, phoneOnly: true },
];

for (const v of VARIANTS) {
	test(`the overview hardly moves while its parts arrive${v.name} (CAR-549)`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		test.skip(Boolean(v.phoneOnly) && !isMobile, "the phone's width");
		const p = await pr({
			...PR,
			threads: [
				// One a list, as the lists' frames guess: a list of more (or
				// none) still moves what is under it by the difference. A best
				// case: a short title, one thread a list.
				thread(5, "rev1"),
				thread(20, "lint-bot", true),
			],
		});
		p.editScenario((s) => {
			s.hold = [...LATE];
		});
		const size = page.viewportSize();
		if (size && (v.width || v.height)) {
			await page.setViewportSize({
				width: v.width || size.width,
				height: v.height || size.height,
			});
		}
		await recordLayoutShifts(page);
		const session = await holdApi(page, /^\/session$/);
		const overview = await holdApi(page, /^\/overview$/);
		const s = await startCrb();
		await page.goto(s.url);
		await fontsReady(page);
		const step = async (
			phase: string,
			go: () => void | Promise<void>,
			landed: () => Promise<void>,
		) => {
			await shiftPhase(page, phase);
			await go();
			await landed();
		};
		// The header's frame, then the PR's title.
		await expect(page.getByTestId("header-loading")).toBeVisible();
		await expect.poll(session.held).toBeGreaterThan(0);
		await step("session", session.release, () =>
			expect(page.getByRole("heading", { level: 1 })).toHaveText("Add widgets"),
		);
		// The sections' frames, then the sections.
		await expect(page.getByTestId("overview-loading")).toBeVisible();
		await expect.poll(overview.held).toBeGreaterThan(0);
		const ready = page.getByRole("region", { name: "Is it ready" });
		await step("overview", overview.release, () =>
			expect(ready.getByTestId("threads-loading")).toHaveCount(2),
		);
		const humans = page.getByRole("region", { name: "Human reviews" });
		// The card's frame is the card that comes, to the pixel.
		const frame = await height(
			humans.getByTestId("threads-loading").locator("li[aria-hidden]"),
		);
		await step(
			"threads",
			() => release(p.scenarioPath, "threads"),
			() => expect(humans.getByTestId("thread")).toHaveCount(1),
		);
		await expect(humans.getByTestId("thread-code-loading")).toBeVisible();
		// (At 360px the head may wrap a line more: its words decide.)
		if (!v.width) {
			expect(await height(humans.getByTestId("thread"))).toBe(frame);
		}
		const codeFrame = await height(humans.getByTestId("thread-code-loading"));
		// The text's read, then its code and comments: the step after waits
		// for both.
		await step(
			"threadContent",
			() => release(p.scenarioPath, "threadContent"),
			async () => {},
		);
		await step(
			"comments",
			() => release(p.scenarioPath, "comments"),
			async () => {
				await expect(humans.getByTestId("thread-body")).toBeVisible();
				await expect(humans.getByTestId("thread-code")).toBeVisible();
				await expect(page.getByTestId("thread-body-loading")).toHaveCount(0);
				await expect(page.getByTestId("thread-code-loading")).toHaveCount(0);
			},
		);
		// The usual pane (four rows) is its frame's height.
		expect(await height(humans.getByTestId("thread-code"))).toBe(codeFrame);
		await step(
			"timeline",
			() => release(p.scenarioPath, "timeline"),
			() =>
				expect(
					page.getByRole("list", { name: "Timeline events" }),
				).toBeVisible(),
		);
		await expectSteady(page);
		// Loaded, a page keeps its own height: the overview, and the Final
		// Verdict, shorter than a screen.
		await expectNotPadded(page);
		await page.getByRole("link", { name: "Final Verdict" }).click();
		await expect(page.getByTestId("verdict-page")).toBeVisible();
		await expect(page.getByTestId("verdict-loading")).toHaveCount(0);
		await expectNotPadded(page);
	});
}

test("on a re-review, a rewritten thread's fate line arrives without moving the overview much (CAR-549)", async ({
	page,
	pr,
	startCrb,
}) => {
	// A mark, a push, the since view and a second mark before the measure.
	test.slow();
	const threads: ReturnType<typeof reviewThread>[] = [];
	const p = await pr({ ...PR, threads });
	// Made on PS1's line 5, which the next push rewrites.
	threads.push(
		thread(5, "rev1", false, p.head()),
		thread(20, "lint-bot", true),
	);
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (graph) graph.reviewThreads = threads;
	});
	const s = await startCrb();
	// PS1: a mark on the first head.
	await openFiles(page, s.url);
	const a = fileSection(page, "a.txt");
	await a.getByRole("button", { name: "Expand file" }).click();
	await marksReady(page, a);
	await a
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await marksStored(page);
	p.moveHead({
		message: "Rework line 5",
		files: {
			"a.txt": `${LINES.map((l, i) => (i + 1 === 5 ? `${l} reworked` : CHANGED.includes(i + 1) ? `${l} changed` : l)).join("\n")}\n`,
		},
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		{
			// The head check's fetch on a loaded machine (rereview.spec's GIT_WAIT).
			timeout: 30_000,
		},
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	// PS2: a mark on the new head.
	const since = fileSection(page, "a.txt");
	await since.getByRole("button", { name: "Expand file" }).click();
	await expect(since.getByTestId("diff-line").first()).toBeVisible();
	await marksReady(page, since);
	await since
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await marksStored(page);
	// The overview opened afresh, its reads held, then let go in turn: the
	// whole page in view, the cards under a fate line too.
	const size = page.viewportSize();
	if (size) await page.setViewportSize({ width: size.width, height: 2400 });
	await recordLayoutShifts(page);
	const session = await holdApi(page, /^\/session$/);
	const overview = await holdApi(page, /^\/overview$/);
	const placements = await holdApi(page, /^\/placements$/);
	await page.goto(s.url);
	await fontsReady(page);
	await expect.poll(session.held).toBeGreaterThan(0);
	await shiftPhase(page, "session");
	await session.release();
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"Add widgets",
	);
	await expect.poll(overview.held).toBeGreaterThan(0);
	await shiftPhase(page, "overview");
	await overview.release();
	const humans = page.getByRole("region", { name: "Human reviews" });
	// The threads read again after the push (not held here): git and the
	// fake gh on a loaded machine may take past the 10 s default.
	await expect(humans.getByTestId("thread-body")).toBeVisible({
		timeout: 15_000,
	});
	await expect(humans.getByTestId("thread-code")).toBeVisible();
	await expect.poll(placements.held).toBeGreaterThan(0);
	await shiftPhase(page, "placements");
	await placements.release();
	await expect(humans.getByTestId("placement-fate-line")).toContainText(
		"Line rewritten since PS1",
	);
	// What the fates' arrival moves (the threads, not held here, land
	// when they will before it).
	await expectSteady(page, "placements");
});
