import type { Page, Route } from "@playwright/test";
import {
	type HoldOp,
	release,
	reviewThread,
	threadComment,
	timelineComment,
	timelineCommit,
	timelineReview,
} from "../test/fake-gh/scenario";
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
const thread = (line: number, login: string, bot = false) =>
	reviewThread({ path: "a.txt", line }, [
		threadComment({
			login,
			bot,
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

for (const tall of [false, true]) {
	test(`the overview hardly moves while its parts arrive${tall ? ", the whole page in view" : ""} (CAR-549)`, async ({
		page,
		pr,
		startCrb,
	}) => {
		const p = await pr({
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
				reviewRequests: [
					{ __typename: "User", login: "rev2", asCodeOwner: false },
				],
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
			threads: [
				// One a list, as the lists' frames guess: a list of more
				// (or none) still moves what is under it by the difference.
				thread(5, "rev1"),
				thread(20, "lint-bot", true),
			],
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
		});
		p.editScenario((s) => {
			s.hold = [...LATE];
		});
		// Tall: what comes late below the first screen counts too.
		const size = page.viewportSize();
		if (tall && size) {
			await page.setViewportSize({ width: size.width, height: 2400 });
		}
		await recordLayoutShifts(page);
		const session = await holdApi(page, /^\/session$/);
		const overview = await holdApi(page, /^\/overview$/);
		const s = await startCrb();
		await page.goto(s.url);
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
		await step(
			"threads",
			() => release(p.scenarioPath, "threads"),
			() => expect(humans.getByTestId("thread")).toHaveCount(1),
		);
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
		await step(
			"timeline",
			() => release(p.scenarioPath, "timeline"),
			() =>
				expect(
					page.getByRole("list", { name: "Timeline events" }),
				).toBeVisible(),
		);
		const shifts = await layoutShifts(page);
		const { total, byPhase } = shiftTotals(shifts);
		test.info().annotations.push({
			type: "layout shift",
			description: `${total.toFixed(4)} ${JSON.stringify(byPhase)}`,
		});
		expect(
			total,
			`layout shift ${total.toFixed(3)} ${JSON.stringify(byPhase)}\n${describeShifts(shifts)}`,
		).toBeLessThan(MAX_SHIFT);
	});
}
