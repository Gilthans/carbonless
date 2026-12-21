import { execFileSync } from "node:child_process";
import type { Locator, Page, Route } from "@playwright/test";
import {
	type HoldOp,
	release,
	reviewThread,
	threadComment,
} from "../test/fake-gh/scenario";
import { testGitEnv } from "../test/git-fixture";
import {
	fileSection,
	marksReady,
	marksStored,
	openFiles,
	progress,
} from "./files-ui";
import { expect, type Pr, reviewPage, test } from "./fixtures";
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

/**
 * The shifts so far (only `phase`'s, if named) stay under the bound; the
 * failure says what moved.
 */
async function expectSteady(page: Page, phase?: string) {
	const all = await layoutShifts(page);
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
	opts: {
		artifacts: boolean;
		extra?: { name: string; path: RegExp };
		/** The tree marks the file in view (not under a merged PR's banner). */
		current?: boolean;
	},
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
	await expect(page.getByText("This PR changes no files.")).toHaveCount(0);
	await expect.poll(artifacts.held).toBeGreaterThan(0);
	if (opts.artifacts) {
		// The review has some: the list keeps their place until they load.
		await expect(page.getByTestId("files-list-loading")).toBeVisible();
		await expect(fileSection(page, "a.txt")).toHaveCount(0);
	} else {
		// None: the list never waits for their read (held here).
		await expect(fileSection(page, "a.txt")).toBeVisible();
		await expect(page.getByTestId("files-list-loading")).toHaveCount(0);
		// The file in view is tracked (its row, or the folded folder that
		// holds it). With artifacts the tree marks none, as on master.
		const tree = page.getByTestId("file-tree");
		if (opts.current !== false && (await tree.isVisible())) {
			await expect(
				tree.locator('[aria-current="true"], [data-holds-current]').first(),
			).toBeVisible();
		}
	}
	await shiftPhase(page, "artifacts");
	await artifacts.release();
	await expect(fileSection(page, "a.txt")).toBeVisible();
	await expect(page.getByTestId("files-list-loading")).toHaveCount(0);
	await expect(page.getByTestId("artifacts-heading")).toHaveCount(
		opts.artifacts ? 1 : 0,
	);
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

/** `p` merged (as merged-pr.spec's: main fast-forwarded onto its head). */
function merge(p: Pr) {
	execFileSync("git", ["update-ref", "refs/heads/main", p.head()], {
		cwd: p.repo.path,
		env: testGitEnv(),
	});
	const at = new Date(Date.now() - 3_600_000).toISOString();
	p.editScenario((sc) => {
		const entry = sc.prs[p.number];
		if (!entry) throw new Error(`no PR ${p.number}`);
		entry.view = {
			...entry.view,
			state: "MERGED",
			mergedAt: at,
			closedAt: at,
			mergedBy: { login: "maintainer" },
			baseRefOid: p.mergeBase,
		};
	});
}

test("on a merged PR the verdict card's frame is the ended card's: its coming hardly moves the page (CAR-600)", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({ ...PR, threads: [thread(5)] });
	merge(p);
	const s = await startCrb();
	p.editScenario((sc) => {
		sc.hold = ["threads" satisfies HoldOp];
	});
	// The banner puts the files under the band that names the file in view.
	await loadInTurn(page, s.url, p.scenarioPath, {
		artifacts: false,
		current: false,
	});
	await expect(page.getByTestId("verdict-card-files")).toBeVisible();
	// The Merged banner comes with the session, before any frame could
	// know of it: only the card's own arrival is measured here.
	await expectSteady(page, "overview");
});

/** Holds the page's reads of the review's `/api/<path>`; fail() answers them 500. */
async function failLater(page: Page, path: RegExp) {
	const routes: Route[] = [];
	let failing = false;
	const fail = (route: Route) =>
		route.fulfill({
			status: 500,
			contentType: "application/json",
			body: JSON.stringify({ error: "boom" }),
		});
	await page.route(
		(url) =>
			/^\/api\/r\/[^/]+\//.test(url.pathname) &&
			path.test(url.pathname.replace(/^\/api\/r\/[^/]+/, "")),
		(route) => {
			if (failing) void fail(route);
			else routes.push(route);
		},
	);
	return {
		held: () => routes.length,
		fail: async () => {
			failing = true;
			for (const r of routes.splice(0)) await fail(r);
		},
	};
}

for (const read of ["overview", "session"] as const) {
	test(`a failed ${read} read leaves no verdict frame spinning (CAR-600)`, async ({
		page,
		pr,
		startCrb,
		expectConsoleError,
	}) => {
		expectConsoleError(/500/);
		await pr(PR);
		const s = await startCrb();
		const held = await failLater(page, new RegExp(`^/${read}$`));
		await page.goto(reviewPage(s.url, "files"));
		// Pending, a frame, never nothing: the card's (the overview's), or
		// the graph's (the session's).
		if (read === "overview") {
			await expect(fileSection(page, "a.txt")).toBeVisible();
			await expect(page.getByTestId("verdict-card-loading")).toBeVisible();
		} else {
			await expect(page.getByTestId("psrail-loading")).toBeVisible();
		}
		await expect.poll(held.held).toBeGreaterThan(0);
		await held.fail();
		// Failed: no frame, no spinner for good, the files still there.
		await expect(page.getByTestId("verdict-card-loading")).toHaveCount(0);
		await expect(
			page.getByRole("status", { name: "Loading the verdict" }),
		).toHaveCount(0);
		await expect(page.getByTestId("psrail-loading")).toHaveCount(0);
		if (read === "overview") {
			await expect(fileSection(page, "a.txt")).toBeVisible();
		} else {
			// The session's error is the header's, with its Retry.
			await expect(page.getByTestId("header-error")).toBeVisible();
		}
	});
}
