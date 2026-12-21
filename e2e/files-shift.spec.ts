import type { Locator, Page } from "@playwright/test";
import {
	type HoldOp,
	release,
	reviewThread,
	threadComment,
} from "../test/fake-gh/scenario";
import {
	fileSection,
	marksReady,
	marksStored,
	openFiles,
	progress,
} from "./files-ui";
import { expect, reviewPage, test } from "./fixtures";
import {
	describeShifts,
	holdApi,
	layoutShifts,
	recordLayoutShifts,
	shiftPhase,
	shiftTotals,
} from "./layout-shift";

/*
 * The Files page stays put while it loads (CAR-600): each part that comes
 * late (the session's graph, the review's files, the review artifacts that
 * go first in the list, the threads) takes a place kept for it. Master
 * measured 0.17 to 0.47 here: the graph pushed the files' frame down, the
 * artifacts pushed the files down, and the footer jumped into view and out.
 */

/** Half what web.dev counts as a good layout shift score (as CAR-549). */
const MAX_SHIFT = 0.05;

const LINES = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
const text = (changed: Record<number, string>) =>
	`${LINES.map((l, i) => changed[i + 1] ?? l).join("\n")}\n`;

/** A thread on a changed line of a.txt (its hunk ends at the comment). */
const thread = (line: number, commit?: string) =>
	reviewThread({ path: "a.txt", line }, [
		threadComment({
			login: "rev1",
			...(commit && { commit }),
			text: "Why this?",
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

const PR = {
	files: [
		{
			message: "Change two lines",
			files: {
				"a.txt": text({ 5: "line 5 changed", 20: "line 20 changed" }),
				"b.txt": "new\n",
			},
		},
	],
};

const REPORT = "perf/report.md";

/** `/api/r/<id>/<path>` of the review at `url`, with its key. */
function api(url: string, path: string): string {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	return `${u.origin}/api/r/${id}/${path}${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** Attaches a review artifact (both sides) the way the upload dialog does. */
async function attachReport(url: string) {
	for (const [side, content] of [
		["base", "# Perf\n\np95: 120 ms\n"],
		["head", "# Perf\n\np95: 80 ms\n"],
	] as const) {
		const form = new FormData();
		form.set("side", side);
		form.set("path", REPORT);
		form.set("file", new Blob([content]), "report.md");
		const res = await fetch(api(url, "artifacts"), {
			method: "POST",
			body: form,
		});
		if (!res.ok) throw new Error(`attach answered ${res.status}`);
	}
}

/** A box's height, rounded to the pixel. */
const height = async (l: Locator) =>
	Math.round((await l.boundingBox())?.height ?? -1);

/** Waits for the page's web fonts: their swap is no late answer. */
const fontsReady = (page: Page) =>
	page.evaluate(() => document.fonts.ready.then(() => true));

/** The shifts so far stay under the bound; the failure says what moved. */
async function expectSteady(page: Page) {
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
}

/**
 * Opens Files with its reads held, then lets them go one by one: the
 * session (the graph), the review (the bar and files), what `extra`
 * holds (the since view's answer), the artifacts (first in the list),
 * the overview (the verdict card under the last file), then the threads
 * (the fake gh's). Each frame is checked in place.
 */
async function loadInTurn(
	page: Page,
	url: string,
	scenarioPath: string,
	opts: { artifacts: boolean; extra?: { name: string; path: RegExp } },
) {
	await recordLayoutShifts(page);
	const session = await holdApi(page, /^\/session$/);
	const review = await holdApi(page, /^\/review$/);
	const extra = opts.extra && (await holdApi(page, opts.extra.path));
	const artifacts = await holdApi(page, /^\/artifacts$/);
	const overview = await holdApi(page, /^\/overview$/);
	await page.goto(reviewPage(url, "files"));
	await fontsReady(page);
	// The graph's frame and the files' frame, then the graph in its place.
	const graphFrame = page.getByTestId("psrail-loading");
	await expect(graphFrame).toBeVisible();
	await expect(page.getByTestId("files-loading")).toBeVisible();
	const frame = await height(graphFrame);
	await expect.poll(session.held).toBeGreaterThan(0);
	await shiftPhase(page, "session");
	await session.release();
	await expect(page.getByTestId("psrail")).toBeVisible();
	await expect(graphFrame).toHaveCount(0);
	expect(await height(page.getByTestId("psrail"))).toBe(frame);
	// The bar, the list's frame while the artifacts load: never no files.
	await expect.poll(review.held).toBeGreaterThan(0);
	await shiftPhase(page, "review");
	await review.release();
	if (extra && opts.extra) {
		await expect.poll(extra.held).toBeGreaterThan(0);
		await shiftPhase(page, opts.extra.name);
		await extra.release();
	}
	await expect(progress(page)).toBeVisible();
	await expect(page.getByTestId("files-list-loading")).toBeVisible();
	await expect(page.getByText("This PR changes no files.")).toHaveCount(0);
	await expect.poll(artifacts.held).toBeGreaterThan(0);
	await shiftPhase(page, "artifacts");
	await artifacts.release();
	await expect(fileSection(page, "a.txt")).toBeVisible();
	await expect(page.getByTestId("files-list-loading")).toHaveCount(0);
	await expect(page.getByTestId("artifacts-heading")).toHaveCount(
		opts.artifacts ? 1 : 0,
	);
	// The list mounted after the review: the file in view is still tracked
	// (its row, or the folded folder that holds it). With artifacts the
	// tree marks none, as on master (an artifact is the file in view).
	const tree = page.getByTestId("file-tree");
	if (!opts.artifacts && (await tree.isVisible())) {
		await expect(
			tree.locator('[aria-current="true"], [data-holds-current]').first(),
		).toBeVisible();
	}
	// The verdict card under the last file, last: its frame holds its
	// place (on a short page the footer stays where it is).
	await expect(page.getByTestId("verdict-card-loading")).toBeVisible();
	await expect.poll(overview.held).toBeGreaterThan(0);
	await shiftPhase(page, "overview");
	await overview.release();
	await expect(page.getByTestId("verdict-card-files")).toBeVisible();
	await expect(page.getByTestId("verdict-card-loading")).toHaveCount(0);
	await shiftPhase(page, "threads");
	release(scenarioPath, "threads");
	await expect(
		page.getByRole("status", { name: "Loading comments" }),
	).toHaveCount(0);
}

const VARIANTS = [
	{ name: "", width: 0, height: 0 },
	// The phone's floor (principle 5).
	{ name: ", 360px wide", width: 360, height: 780, phoneOnly: true },
];

for (const artifacts of [false, true]) {
	for (const v of VARIANTS) {
		// A short page (two files): the verdict card and the footer are in view.
		test(`the Files page hardly moves while it loads${artifacts ? ", with review artifacts" : ""}${v.name} (CAR-600)`, async ({
			page,
			pr,
			startCrb,
			isMobile,
		}) => {
			test.skip(Boolean(v.phoneOnly) && !isMobile, "the phone's width");
			const p = await pr({ ...PR, threads: [thread(5)] });
			const s = await startCrb();
			if (artifacts) await attachReport(s.url);
			p.editScenario((sc) => {
				sc.hold = ["threads" satisfies HoldOp];
			});
			const size = page.viewportSize();
			if (size && (v.width || v.height)) {
				await page.setViewportSize({
					width: v.width || size.width,
					height: v.height || size.height,
				});
			}
			await loadInTurn(page, s.url, p.scenarioPath, { artifacts });
			await expectSteady(page);
		});
	}
}

test("the since view's Files page hardly moves while it loads, with review artifacts (CAR-600)", async ({
	page,
	pr,
	startCrb,
}) => {
	// Two marks, a push and the since view before the measure.
	test.slow();
	const threads: ReturnType<typeof reviewThread>[] = [];
	const p = await pr({ ...PR, threads });
	threads.push(thread(5, p.head()));
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (graph) graph.reviewThreads = threads;
	});
	const s = await startCrb();
	await attachReport(s.url);
	// PS1: a mark.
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
			"a.txt": text({ 5: "line 5 reworked", 20: "line 20 changed" }),
			"b.txt": "new\n",
		},
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		// The head check's fetch on a loaded machine (rereview.spec's GIT_WAIT).
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	// PS2: a mark on the new head starts it.
	const since = fileSection(page, "a.txt");
	await since.getByRole("button", { name: "Expand file" }).click();
	await expect(since.getByTestId("diff-line").first()).toBeVisible();
	await marksReady(page, since);
	await since
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await marksStored(page);
	// Files opened afresh on the since view (PS1 → PS2), its reads held.
	p.editScenario((sc) => {
		sc.hold = ["threads" satisfies HoldOp];
	});
	await loadInTurn(page, s.url, p.scenarioPath, {
		artifacts: true,
		extra: { name: "rereview", path: /^\/rereview$/ },
	});
	await expect(
		page
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
	await expectSteady(page);
});
