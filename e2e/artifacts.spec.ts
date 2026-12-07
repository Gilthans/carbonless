import { execFileSync } from "node:child_process";
import type { Locator, Page, Route } from "@playwright/test";
import { testGitEnv } from "../test/git-fixture";
import {
	chooseUnit,
	expectNoPageOverflow,
	fileSection,
	marksStored,
	openFiles,
	progress,
	tapHeight,
} from "./files-ui";
import {
	expect,
	expectLoadingThen,
	type Pr,
	reviewPage,
	test,
} from "./fixtures";
import { png } from "./images";

/*
 * Review artifacts (CAR-438, docs/superpowers/specs/2026-12-04-review-
 * artifacts-design.md): files attached to a commit of the review, in their
 * own tab with their own progress bar. They never count in the Files numbers.
 */

const REPORT = "perf/report.md";
const BASE_REPORT = "# Perf\n\np95: 120 ms\nrps: 900\nerrors: 4\n";
const HEAD_REPORT = "# Perf\n\np95: 80 ms\nrps: 900\nerrors: 0\n";

/** `/api/r/<id>/<path>` of the review at `url`, with its key. */
function api(url: string, path: string): string {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	return `${u.origin}/api/r/${id}/${path}${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** Attaches `content` at `path` the way the upload dialog does. */
async function attach(
	url: string,
	side: "base" | "head",
	path: string,
	content: string | Uint8Array,
) {
	const form = new FormData();
	form.set("side", side);
	form.set("path", path);
	form.set("file", new Blob([content as BlobPart]), path.split("/").at(-1));
	const res = await fetch(api(url, "artifacts"), {
		method: "POST",
		body: form,
	});
	if (!res.ok)
		throw new Error(`attach answered ${res.status}: ${await res.text()}`);
}

const artifactsPage = (page: Page, url: string) =>
	page.goto(reviewPage(url, "artifacts"));

const rowOf = (page: Page, path: string) =>
	page
		.getByTestId("artifact-row")
		.filter({ has: page.getByRole("heading", { name: path }) });

/**
 * Takes the pushed head up as a reviewer does: View (it opens Files), a
 * first mark there (it starts the new patch set, the head the artifacts
 * follow), then on to the Artifacts tab inside the app: a fresh page load
 * would forget the choice.
 */
async function viewNewHead(page: Page) {
	await page.getByRole("status").getByRole("button", { name: "View" }).click();
	await fileSection(page, "a.txt")
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await marksStored(page);
	await page.getByRole("link", { name: "Review artifacts" }).click();
	await expect(page.getByTestId("artifacts-page")).toBeVisible();
	await page.reload();
	await expect(page.getByTestId("artifacts-page")).toBeVisible();
}

/** Starts the reviewer's patch set on the head the PR has now (a first mark on Files). */
async function startPatchSet(page: Page, url: string) {
	await openFiles(page, url);
	await fileSection(page, "a.txt")
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await marksStored(page);
}

/** Gives the dot `id` (`branch`, `ps1`…) the comparison base, by its card. */
async function baseOn(page: Page, id: string) {
	await page.getByTestId(`ps-dot-${id}`).click();
	await page
		.getByRole("dialog", { name: /details/ })
		.getByRole("button", { name: "Comparison Base" })
		.click();
}

/** The bar's text: "N%, a / b lines reviewed". */
const valueText = (page: Page) => progress(page).getAttribute("aria-valuetext");

/** The `warn` token as the page computes it (yellow: pending, inconclusive). */
const warnColor = (page: Page) =>
	page.evaluate(() => {
		const probe = document.createElement("span");
		probe.style.color = "var(--color-warn)";
		document.body.append(probe);
		const color = getComputedStyle(probe).color;
		probe.remove();
		return color;
	});

/** A commit on main with the same files, so the PR's base moves. */
function moveMain(p: Pr): string {
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: p.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	const main = git("rev-parse", "refs/heads/main");
	const next = git(
		"commit-tree",
		`${main}^{tree}`,
		"-p",
		main,
		"-m",
		"main moves on",
	);
	git("update-ref", "refs/heads/main", next);
	return next;
}

test("attach before and after, see the diff, mark lines; its own progress bar, the Files progress unchanged", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	await openFiles(page, s.url);
	// Counted, not "Counting the comparison": a read while loading would
	// make the comparison below pass for nothing.
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^\d+%/);
	const filesBefore = (await valueText(page)) ?? "";
	expect(filesBefore).toMatch(/^0%, 0 \/ \d+/);

	await artifactsPage(page, s.url);
	await expect(page.getByText("No artifacts yet")).toBeVisible();
	// Upload the base side with the dialog, the head side too.
	for (const [side, content] of [
		["Base", BASE_REPORT],
		["Head", HEAD_REPORT],
	] as const) {
		await page.getByRole("button", { name: "Attach a file" }).click();
		const dialog = page.getByRole("dialog", { name: "Attach a file" });
		await dialog.getByLabel("File").setInputFiles({
			name: "report.md",
			mimeType: "text/markdown",
			buffer: Buffer.from(content),
		});
		await dialog.getByLabel("Path").fill(REPORT);
		await dialog.getByText(side, { exact: true }).click();
		await dialog.getByRole("button", { name: "Attach" }).click();
		await expect(dialog).toHaveCount(0);
	}
	const row = rowOf(page, REPORT);
	await expect(row).toBeVisible();
	await expect(row.getByTestId("artifact-before")).toBeVisible();
	await expect(row.getByTestId("artifact-after")).toBeVisible();
	// The diff: what changed, line by line.
	await expect(row).toContainText("p95: 120 ms");
	await expect(row).toContainText("p95: 80 ms");
	await expect(row.getByLabel(/^Attached by /).first()).toBeVisible();

	// Mark every cluster: the artifacts bar fills, nothing else moves.
	const empty = await valueText(page);
	expect(empty).not.toMatch(/^100%/);
	const boxes = row.getByRole("checkbox", { name: "Mark cluster reviewed" });
	const n = await boxes.count();
	expect(n).toBeGreaterThan(0);
	for (let i = 0; i < n; i++) {
		// The tab saves its own marks: wait for each answer (the box shows
		// the mark a tick after the click, so no check()).
		await Promise.all([
			page.waitForResponse(
				(r) => r.url().includes("/artifacts/states") && r.ok(),
			),
			boxes.nth(i).click(),
		]);
		await expect(boxes.nth(i)).toBeChecked();
	}
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^100%/);
	// The marks are stored: they survive a reload.
	await page.reload();
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^100%/);

	await openFiles(page, s.url);
	await expect(progress(page)).toHaveAttribute("aria-valuetext", filesBefore);
});

test("a push: base and head are badged Possibly outdated, and attaching again clears it", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	const s = await startCrb();
	// Attached first: no patch set started, the carry still finds it.
	await attach(s.url, "base", REPORT, BASE_REPORT);
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	await artifactsPage(page, s.url);
	const row = rowOf(page, REPORT);
	await expect(row).toBeVisible();
	await expect(page.getByTestId("artifact-outdated")).toHaveCount(0);

	// A new head over a base that moved on: both sides carry from earlier.
	const next = moveMain(p);
	p.forceHead(
		{ message: "rebased", files: { "a.txt": "line 1\nrebased\n" } },
		next,
	);
	// GitHub's base moved with it (its baseRefOid).
	p.editScenario((scenario) => {
		const view = scenario.prs?.[p.number]?.view as Record<string, unknown>;
		view.baseRefOid = next;
	});
	await page.reload();
	// The new head waits for the reviewer's View (it opens Files).
	await viewNewHead(page);
	await expect(
		row.getByTestId("artifact-before").getByTestId("artifact-outdated"),
	).toContainText("Possibly outdated");
	await expect(
		row.getByTestId("artifact-after").getByTestId("artifact-outdated"),
	).toContainText("Possibly outdated");

	await attach(s.url, "base", REPORT, BASE_REPORT);
	await attach(s.url, "head", REPORT, `${HEAD_REPORT}p99: 95 ms\n`);
	await page.reload();
	await expect(rowOf(page, REPORT)).toBeVisible();
	await expect(page.getByTestId("artifact-outdated")).toHaveCount(0);
});

test("after a force-push the artifact still opens, as carried or listed under other commits", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	const s = await startCrb();
	await startPatchSet(page, s.url);
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	await artifactsPage(page, s.url);
	await expect(rowOf(page, REPORT)).toBeVisible();
	p.forceHead({ message: "squashed", files: { "a.txt": "force\n" } });
	await page.reload();
	await viewNewHead(page);
	await expect(page.getByTestId("artifacts-page")).toBeVisible();
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(page.getByText(REPORT).first()).toBeVisible();
	await expect(page.getByText("No artifacts yet")).toHaveCount(0);
	// The since view from patch set 1: the same version, nothing to read.
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		"Nothing to read",
	);
	// The full view: its lines are still countable, never a complete bar.
	await baseOn(page, "branch");
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^0%/);
});

test("an image artifact shows before and after", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	await attach(s.url, "base", "shots/home.png", png(8, 8, [200, 0, 0, 255]));
	await attach(s.url, "head", "shots/home.png", png(8, 8, [0, 200, 0, 255]));
	await artifactsPage(page, s.url);
	const row = rowOf(page, "shots/home.png");
	await expect(row.getByRole("img", { name: "Before" })).toBeVisible();
	await expect(row.getByRole("img", { name: "After" })).toBeVisible();
});

test("the note where threads would be", async ({ page, pr, startCrb }) => {
	await pr();
	const s = await startCrb();
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	await artifactsPage(page, s.url);
	const row = rowOf(page, REPORT);
	await expect(row.getByRole("img", { name: "No threads yet" })).toBeVisible();
});

test("the since view diffs the old head's artifact against the new head's, with its own marks", async ({
	page,
	pr,
	startCrb,
}, info) => {
	const p = await pr();
	const s = await startCrb();
	await startPatchSet(page, s.url);
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	// A push: patch set 2, and the report attached again on its head.
	p.moveHead({ message: "faster", files: { "a.txt": "line 1\nfaster\n" } });
	await artifactsPage(page, s.url);
	await viewNewHead(page);
	await attach(s.url, "head", REPORT, `${HEAD_REPORT}p99: 95 ms\n`);
	await page.reload();

	// Files' graph, its base on patch set 1 by default: the since view.
	const rail = page.getByRole("group", { name: "Patch sets" });
	await expect(
		rail
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
	const row = rowOf(page, REPORT);
	await expect(row.getByRole("img", { name: "Head side" })).toBeVisible();
	await expect(row.getByTestId("artifact-before")).toContainText("PS 1");
	// Only what changed since patch set 1: the added p99 line.
	await expect(row.getByTestId("artifact-cluster")).toHaveCount(1);
	await expect(row.getByTestId("artifact-cluster")).toContainText("p99: 95 ms");
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^0%/);
	if (info.project.name === "phone") await expectNoPageOverflow(page);
	await Promise.all([
		page.waitForResponse(
			(r) => r.url().includes("/artifacts/states?since=1") && r.ok(),
		),
		row.getByRole("checkbox", { name: "Mark cluster reviewed" }).click(),
	]);
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^100%/);

	// The full view: the report against nothing, none of it reviewed.
	await baseOn(page, "branch");
	await expect(row.getByRole("img", { name: "Head side" })).toHaveCount(0);
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^0%/);
	// And back: the since view's marks are still its own.
	await baseOn(page, "ps1");
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^100%/);
	await page.reload();
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^100%/);
});

test("after a push a carried mark reads Inconclusive review, yellow and not counted, until ticked again", async ({
	page,
	pr,
	startCrb,
}, info) => {
	const p = await pr();
	const s = await startCrb();
	await startPatchSet(page, s.url);
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	await artifactsPage(page, s.url);
	const row = rowOf(page, REPORT);
	await Promise.all([
		page.waitForResponse(
			(r) => r.url().includes("/artifacts/states") && r.ok(),
		),
		row.getByRole("checkbox", { name: "Mark cluster reviewed" }).click(),
	]);
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^100%/);

	// A push, and the report attached again with a line more.
	p.moveHead({ message: "faster", files: { "a.txt": "line 1\nfaster\n" } });
	await page.reload();
	await viewNewHead(page);
	await attach(s.url, "head", REPORT, `${HEAD_REPORT}p99: 95 ms\n`);
	await page.reload();
	// The full view: the old report's lines carry, as inconclusive.
	await baseOn(page, "branch");
	const cluster = row.getByTestId("artifact-cluster");
	const flag = cluster.getByRole("button", { name: "Inconclusive review" });
	await expect(flag).toBeVisible();
	await expect(flag).toHaveCSS("color", await warnColor(page));
	await expect(cluster).toHaveAttribute("data-state", "unreviewed");
	await expect(cluster.locator("tr[data-inconclusive]")).toHaveCount(5);
	await expect(
		row.getByRole("checkbox", { name: "Mark cluster reviewed" }),
	).not.toBeChecked();
	// Never counted reviewed, the carried part counted apart: by cluster
	// (the tests' default unit), then by line (0 of 6, 5 carried).
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/^0%, 0 \/ 1 cluster reviewed/,
	);
	await expect(
		page.getByRole("img", { name: "Inconclusive review: 1 cluster" }),
	).toBeVisible();
	await chooseUnit(page, "Lines");
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/^0%, 0 \/ 6 lines reviewed/,
	);
	await expect(
		page.getByRole("img", { name: "Inconclusive review: 5 lines" }),
	).toBeVisible();
	if (info.project.name === "phone") {
		await expectNoPageOverflow(page);
		expect(await tapHeight(flag)).toBeGreaterThanOrEqual(40);
	}

	// One click marks it reviewed again: the reviewer's own mark.
	await Promise.all([
		page.waitForResponse(
			(r) => r.url().includes("/artifacts/states") && r.ok(),
		),
		flag.click(),
	]);
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^100%/);
	await expect(flag).toHaveCount(0);
	await expect(
		page.getByRole("img", { name: /^Inconclusive review/ }),
	).toHaveCount(0);
	await expect(
		row.getByRole("checkbox", { name: "Mark cluster reviewed" }),
	).toBeChecked();
});

test("loading shows a spinner and a skeleton, never a 0 or an empty list, until the answer", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	await attach(s.url, "base", REPORT, BASE_REPORT);
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	const held: Route[] = [];
	let holding = true;
	await page.route("**/api/r/*/artifacts", (route) => {
		if (holding && route.request().method() === "GET") held.push(route);
		else void route.continue();
	});
	await artifactsPage(page, s.url);
	const view = page.getByTestId("artifacts-page");
	await expectLoadingThen({
		loading: page.getByRole("status", { name: "Loading artifacts" }),
		empty: [
			page.getByText("No artifacts yet"),
			page.getByText("Nothing to read"),
		],
		release: async () => {
			await expect(view).toHaveAttribute("aria-busy", "true");
			await expect(progress(page)).toHaveAttribute("aria-busy", "true");
			await expect(view).not.toContainText(/\b0\b/);
			await expect.poll(() => held.length).toBeGreaterThan(0);
			holding = false;
			for (const route of held.splice(0)) await route.continue();
		},
		result: rowOf(page, REPORT),
	});
	await expect(view).not.toHaveAttribute("aria-busy", "true");
});

test("at 360px nothing scrolls sideways and the controls are 40px tall", async ({
	page,
	pr,
	startCrb,
}, info) => {
	await pr();
	const s = await startCrb();
	await page.setViewportSize({ width: 360, height: 800 });
	await attach(s.url, "base", REPORT, BASE_REPORT);
	await attach(
		s.url,
		"head",
		REPORT,
		`${HEAD_REPORT}${"a very long line that does not fit a phone ".repeat(8)}\n`,
	);
	await artifactsPage(page, s.url);
	const row = rowOf(page, REPORT);
	await expect(row).toBeVisible();
	await expectNoPageOverflow(page);
	const targets: [string, Locator][] = [
		["Attach a file", page.getByRole("button", { name: "Attach a file" })],
		[
			"Mark cluster reviewed (its label is the target)",
			row.getByTestId("cluster-box-target").first(),
		],
		[
			"Cross off cluster",
			row.getByRole("button", { name: "Cross off cluster" }).first(),
		],
		["Review artifacts", page.getByRole("link", { name: "Review artifacts" })],
	];
	// Phone-sized targets are the phone project's (principle 5).
	if (info.project.name === "phone") {
		for (const [name, t] of targets) {
			await expect(t, name).toBeVisible();
			expect(await tapHeight(t), name).toBeGreaterThanOrEqual(40);
		}
	}
	await page.getByRole("button", { name: "Attach a file" }).click();
	await expectNoPageOverflow(page);
});
