import { execFileSync } from "node:child_process";
import type { Locator, Page, Route } from "@playwright/test";
import { testGitEnv } from "../test/git-fixture";
import {
	expectNoPageOverflow,
	fileSection,
	marksStored,
	openFiles,
	progress,
	setSwitch,
	sideBySide,
	tapHeight,
	withTree,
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
 * artifacts-design.md): files attached to a commit of the review, shown
 * first in Files changed under a Review Artifacts title (with its Upload
 * under Advanced), then a Files title, then the PR's files (the owner,
 * 2026-12-09 and 12-10); one progress bar counts both. Each is a file like any other, with no threads.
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

/** The pseudo-folder every artifact is under (its path's first part). */
const FOLDER = "Review Artifacts";

/** File `path`'s section in Files changed: an artifact's is under FOLDER. */
const rowOf = (page: Page, path: string) =>
	page.getByRole("region", { name: `${FOLDER}/${path}` });

/** Opens file `path` (Files opens one at a time) and returns its section. */
async function openRow(page: Page, path: string): Promise<Locator> {
	const row = rowOf(page, path);
	await expect(row).toBeVisible();
	const toggle = row.getByRole("button", { name: /^(Expand|Collapse) file$/ });
	if ((await toggle.getAttribute("aria-label")) === "Expand file") {
		await toggle.click();
	}
	await expect(
		row.getByRole("button", { name: "Collapse file" }),
	).toBeVisible();
	return row;
}

/** Waits for an artifact mark's answer while `act` makes it. */
const artifactMark = async (page: Page, act: () => Promise<unknown>) => {
	await Promise.all([
		page.waitForResponse(
			(r) => r.url().includes("/artifacts/states") && r.ok(),
		),
		act(),
	]);
};

/**
 * Takes the pushed head up as a reviewer does: View, a first mark on a
 * PR file (it starts the new patch set, the head the artifacts follow),
 * then a reload.
 */
async function viewNewHead(page: Page) {
	await page.getByRole("status").getByRole("button", { name: "View" }).click();
	await fileSection(page, "a.txt")
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await marksStored(page);
	await page.reload();
	await expect(progress(page)).toBeVisible();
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

/** The bar's counts: reviewed and shown, in lines. */
async function counts(page: Page): Promise<[number, number]> {
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^\d+%/);
	const text = (await valueText(page)) ?? "";
	const m = /(\d+) \/ (\d+) line/.exec(text);
	if (!m) throw new Error(`No counts in "${text}"`);
	return [Number(m[1]), Number(m[2])];
}

test("Files only: no titles; Advanced shows an empty Review Artifacts section with Upload; an upload brings the section first, the Files title, and one bar counting both", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	await openFiles(page, s.url);
	const [, filesShown] = await counts(page);
	const upload = page.getByRole("button", { name: "Upload Review Artifact" });
	await withTree(page, async (tree) => {
		// A review with no artifacts, Advanced off, looks as ever: no titles.
		await expect(tree.getByTestId("tree-artifacts")).toHaveCount(0);
		await expect(tree.getByTestId("tree-files-divider")).toHaveCount(0);
	});
	await expect(page.getByTestId("artifacts-heading")).toHaveCount(0);
	await expect(page.getByTestId("files-divider")).toHaveCount(0);
	await expect(upload).toHaveCount(0);
	// Advanced on: the empty section, titled, with Upload right under it.
	await setSwitch(page, "Enable Advanced Features", true);
	await expect(page.getByTestId("artifacts-heading")).toBeVisible();
	await expect(upload).toBeVisible();
	await expect(page.getByTestId("files-divider")).toBeVisible();
	const heading = await page.getByTestId("artifacts-heading").boundingBox();
	const button = await upload.boundingBox();
	expect((button?.y ?? 0) > (heading?.y ?? 0)).toBe(true);
	await withTree(page, async (tree) => {
		await expect(tree.getByTestId("tree-artifacts-title")).toBeVisible();
		await expect(tree.getByTestId("tree-files-divider")).toBeVisible();
		// Upload is not the tree's: only the list's.
		await expect(
			tree.getByRole("button", { name: "Upload Review Artifact" }),
		).toHaveCount(0);
	});
	// Upload the base side with the dialog, the head side too.
	for (const [side, content] of [
		["Base", BASE_REPORT],
		["Head", HEAD_REPORT],
	] as const) {
		await upload.click();
		const dialog = page.getByRole("dialog", { name: "Upload Review Artifact" });
		await dialog.getByLabel("File").setInputFiles({
			name: "report.md",
			mimeType: "text/markdown",
			buffer: Buffer.from(content),
		});
		await dialog.getByLabel("Path").fill(REPORT);
		await dialog.getByText(side, { exact: true }).click();
		await dialog.getByRole("button", { name: "Upload", exact: true }).click();
		await expect(dialog).toHaveCount(0);
	}
	await withTree(page, async (tree) => {
		// The title first, then the artifacts, the Files title, the PR's files.
		const order = await tree.evaluate((el) =>
			[
				...el.querySelectorAll(
					"[data-testid=tree-artifacts-title], [data-testid=tree-files-divider], [data-testid=tree-name]",
				),
			].map((n) => {
				const id = n.getAttribute("data-testid");
				return id === "tree-artifacts-title"
					? "#"
					: id === "tree-files-divider"
						? "|"
						: (n.textContent ?? "");
			}),
		);
		expect(order[0]).toBe("#");
		const divider = order.indexOf("|");
		expect(divider).toBeGreaterThan(0);
		expect(order.slice(1, divider)).toContain("report.md");
		expect(order.slice(divider + 1)).toEqual(
			expect.arrayContaining(["a.txt", "new.txt"]),
		);
	});
	// In the diff list too: the title, Upload, the artifact, the Files title.
	await expect(page.getByTestId("files-divider")).toBeVisible();
	// Advanced off again: the artifacts stay; Upload goes.
	await setSwitch(page, "Enable Advanced Features", false);
	await expect(upload).toHaveCount(0);
	await expect(page.getByTestId("artifacts-heading")).toBeVisible();
	await expect(rowOf(page, REPORT)).toBeVisible();
	await setSwitch(page, "Enable Advanced Features", true);

	// One bar: the artifact's clusters join the files', unreviewed.
	const [reviewed0, shown0] = await counts(page);
	expect(reviewed0).toBe(0);
	expect(shown0).toBeGreaterThan(filesShown);
	const row = await openRow(page, REPORT);
	// A file, present or not on a side: no before/after banner; the
	// attacher an icon named in its tooltip.
	await expect(row).not.toContainText(/\bbefore\b|\bafter\b/i);
	await expect(row.getByLabel(/^Attached by /).first()).toBeVisible();
	// Files' Markdown renderer, rendered by default; its Text view too.
	await expect(row).toHaveAttribute("data-renderer", "markdown");
	await row.getByRole("button", { name: "Text" }).click();
	await expect(row).toContainText("p95: 120 ms");
	await expect(row).toContainText("p95: 80 ms");
	// A tick raises the shared bar; Mark remaining finishes the artifact.
	const boxes = row.getByRole("checkbox", { name: "Mark cluster reviewed" });
	await artifactMark(page, () => boxes.first().click());
	await expect(boxes.first()).toBeChecked();
	await expect.poll(async () => (await counts(page))[0]).toBeGreaterThan(0);
	await artifactMark(page, () =>
		row.getByRole("button", { name: "Mark remaining reviewed" }).click(),
	);
	// Every line of the artifact, none of the files'.
	const artifactLines = shown0 - filesShown;
	await expect.poll(async () => (await counts(page))[0]).toBe(artifactLines);
	// Stored: a reload shows the same, and the PR's files still unreviewed.
	await page.reload();
	expect(await counts(page)).toEqual([artifactLines, shown0]);
});

test("a push: each carried side is a yellow icon naming the patch set and commit it was attached on, in the header and in the open diff over its side; attaching again clears it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr();
	const s = await startCrb();
	// Attached first: no patch set started, the carry still finds it.
	await attach(s.url, "base", REPORT, BASE_REPORT);
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	await openFiles(page, s.url);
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
	await viewNewHead(page);
	await expect(row).toBeVisible();
	// The base moved forward: its attach is commits back. The head was
	// rewritten (not a descendant): no count, only where it was attached.
	const label = (side: string) =>
		row.locator(
			`[data-testid="artifact-outdated"][data-side="${side}"] [role=img]`,
		);
	await expect(label("base")).toHaveAttribute(
		"aria-label",
		/^Possibly outdated: the base's version\. Attached on [0-9a-f]{7} \((PS \d+|before PS \d+)\), \d+ commits? ago$/,
	);
	await expect(label("head")).toHaveAttribute(
		"aria-label",
		/^Possibly outdated: the head's version\. Attached on [0-9a-f]{7} \((PS \d+|before PS \d+)\)$/,
	);

	// Inside the open diff too: a warning per carried side, each naming its
	// side; side by side (wide), the base's over the left half, the head's
	// over the right.
	const open = await openRow(page, REPORT);
	const notes = open.getByTestId("artifact-outdated-note");
	await expect(notes).toHaveCount(2);
	await expect(notes.nth(0)).toContainText(/base/i);
	await expect(notes.nth(0)).toContainText(
		/Attached on [0-9a-f]{7} \((PS \d+|before PS \d+)\), \d+ commits? ago/,
	);
	await expect(notes.nth(1)).toContainText(/head/i);
	await expect(notes.nth(1)).toContainText(
		/Attached on [0-9a-f]{7} \((PS \d+|before PS \d+)\)$/,
	);
	await sideBySide(page, true);
	await expect(notes).toHaveCount(2);
	if (!isMobile) {
		const left = await open
			.locator('[data-testid="artifact-outdated-note"][data-side="base"]')
			.boundingBox();
		const right = await open
			.locator('[data-testid="artifact-outdated-note"][data-side="head"]')
			.boundingBox();
		expect(left && right && left.x + left.width <= right.x + 1).toBe(true);
	}
	await sideBySide(page, false);

	await attach(s.url, "base", REPORT, BASE_REPORT);
	await attach(s.url, "head", REPORT, `${HEAD_REPORT}p99: 95 ms\n`);
	await page.reload();
	await expect(rowOf(page, REPORT)).toBeVisible();
	await expect(page.getByTestId("artifact-outdated")).toHaveCount(0);
	await expect(page.getByTestId("artifact-outdated-note")).toHaveCount(0);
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
	await page.reload();
	await expect(rowOf(page, REPORT)).toBeVisible();
	p.forceHead({ message: "squashed", files: { "a.txt": "force\n" } });
	await page.reload();
	await viewNewHead(page);
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(
		page.getByRole("region", { name: new RegExp(`^${FOLDER}/.*report\\.md$`) }),
	).toBeVisible();
	// The since view from patch set 1: the PR's files and the artifact's
	// (the same version) counted together, the artifact nothing to read.
	// The full view: its lines are countable, never a complete bar.
	await baseOn(page, "branch");
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /^\d+%/);
	await expect(progress(page)).not.toHaveAttribute("aria-valuetext", /^100%/);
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
	await openFiles(page, s.url);
	const row = await openRow(page, "shots/home.png");
	await expect(row.getByRole("img", { name: "Before" })).toBeVisible();
	await expect(row.getByRole("img", { name: "After" })).toBeVisible();
});

test("no threads on an artifact: nothing in it starts or lists one", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	await openFiles(page, s.url);
	const row = await openRow(page, REPORT);
	await row.getByRole("button", { name: "Text" }).click();
	await expect(row).toContainText("p95: 80 ms");
	await expect(
		row.getByRole("button", { name: "Comment on file" }),
	).toHaveCount(0);
	await expect(row.getByRole("button", { name: /Ask agent/ })).toHaveCount(0);
	// A line's selection there offers no Comment and no Ask agent.
	const bar = page.getByRole("toolbar", { name: "Selection actions" });
	await row.getByText("p95: 80 ms").selectText();
	await expect(bar).toBeVisible();
	await expect(bar.getByRole("button", { name: /^Comment/ })).toHaveCount(0);
	await expect(bar.getByRole("button", { name: /^Ask agent/ })).toHaveCount(0);
	// A PR file's selection still does.
	const file = fileSection(page, "a.txt");
	await file.getByRole("button", { name: "Expand file" }).click();
	await file.getByText("line 2 changed").selectText();
	await expect(bar.getByRole("button", { name: /^Comment/ })).toBeVisible();
});

test("the since view: an artifact shows what changed since the compared patch set, with its own marks, in the one bar", async ({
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
	await page.reload();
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
	const row = await openRow(page, REPORT);
	await row.getByRole("button", { name: "Text" }).click();
	// Only what changed since patch set 1: the added p99 line.
	await expect(
		row.getByRole("checkbox", { name: "Mark cluster reviewed" }),
	).toHaveCount(1);
	await expect(row).toContainText("p99: 95 ms");
	const [before] = await counts(page);
	if (info.project.name === "phone") await expectNoPageOverflow(page);
	await Promise.all([
		page.waitForResponse(
			(r) => r.url().includes("/artifacts/states?since=1") && r.ok(),
		),
		row.getByRole("checkbox", { name: "Mark cluster reviewed" }).click(),
	]);
	await expect
		.poll(async () => (await counts(page))[0])
		.toBeGreaterThan(before);
	const [ticked] = await counts(page);

	// The full view: the report against nothing, none of it reviewed.
	await baseOn(page, "branch");
	await expect(rowOf(page, REPORT)).toBeVisible();
	// And back: the since view's marks are still its own.
	await baseOn(page, "ps1");
	await expect.poll(async () => (await counts(page))[0]).toBe(ticked);
});

test("after a push a carried mark reads Inconclusive review, yellow and counted unreviewed, until ticked again", async ({
	page,
	pr,
	startCrb,
}, info) => {
	const p = await pr();
	const s = await startCrb();
	await startPatchSet(page, s.url);
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	await page.reload();
	const first = await openRow(page, REPORT);
	await artifactMark(page, () =>
		first.getByRole("button", { name: "Mark remaining reviewed" }).click(),
	);

	// A push, and the report attached again with a line more.
	p.moveHead({ message: "faster", files: { "a.txt": "line 1\nfaster\n" } });
	await page.reload();
	await viewNewHead(page);
	await attach(s.url, "head", REPORT, `${HEAD_REPORT}p99: 95 ms\n`);
	await page.reload();
	// The full view: the old report's lines carry, as inconclusive.
	await baseOn(page, "branch");
	const [reviewedBefore] = await counts(page);
	const row = await openRow(page, REPORT);
	await row.getByRole("button", { name: "Text" }).click();
	const flags = row.getByRole("button", { name: "Inconclusive review" });
	const flag = flags.first();
	await expect(flag).toBeVisible();
	await expect(flag).toHaveCSS("color", await warnColor(page));
	const carried = await flags.count();
	// Never counted reviewed, the carried part counted apart in the bar
	// (in the bar's unit: lines).
	const inconclusive = page.getByRole("img", {
		name: /^Inconclusive review: \d+ lines?$/,
	});
	await expect(inconclusive).toBeVisible();
	if (info.project.name === "phone") {
		await expectNoPageOverflow(page);
		expect(await tapHeight(flag)).toBeGreaterThanOrEqual(40);
	}
	// One click on each marks it reviewed again: the reviewer's own mark.
	for (let i = 0; i < carried; i++) {
		await artifactMark(page, () => flags.first().click());
	}
	await expect(flags).toHaveCount(0);
	await expect(
		page.getByRole("img", { name: /^Inconclusive review/ }),
	).toHaveCount(0);
	await expect
		.poll(async () => (await counts(page))[0])
		.toBeGreaterThan(reviewedBefore);
});

test("loading: the bar counts nothing until the artifacts answer, a busy bar meanwhile, never a count without them", async ({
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
	await page.goto(reviewPage(s.url, "files"));
	const counted = progress(page).and(page.locator("[aria-valuenow]"));
	await expectLoadingThen({
		loading: progress(page).and(page.locator('[aria-busy="true"]')),
		empty: [counted, page.getByText("This PR changes no files.")],
		release: async () => {
			await expect.poll(() => held.length).toBeGreaterThan(0);
			holding = false;
			for (const route of held.splice(0)) await route.continue();
		},
		result: rowOf(page, REPORT),
	});
	await expect(counted).toBeVisible();
});

test("artifacts that fail to load: the list's frame gives way to the PR's files and the artifacts' error, never a frame for good (CAR-600)", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/500/);
	await pr();
	const s = await startCrb();
	await attach(s.url, "base", REPORT, BASE_REPORT);
	await attach(s.url, "head", REPORT, HEAD_REPORT);
	// Every read of them held, then each answered 500 (a later one at once).
	const held: Route[] = [];
	let failing = false;
	const fail = (route: Route) =>
		route.fulfill({
			status: 500,
			contentType: "application/json",
			body: JSON.stringify({ error: "artifacts unreadable" }),
		});
	await page.route("**/api/r/*/artifacts**", (route) => {
		if (route.request().method() !== "GET") void route.continue();
		else if (failing) void fail(route);
		else held.push(route);
	});
	await page.goto(reviewPage(s.url, "files"));
	// The review has artifacts: the list keeps their place while they load.
	await expect(page.getByTestId("files-list-loading")).toBeVisible();
	await expect(fileSection(page, "a.txt")).toHaveCount(0);
	await expect.poll(() => held.length).toBeGreaterThan(0);
	failing = true;
	for (const route of held.splice(0)) await fail(route);
	// Failed: the PR's files, the artifacts' error, and no frame (it never
	// comes back while a read of them is asked again).
	await expect(fileSection(page, "a.txt")).toBeVisible();
	await expect(page.getByTestId("files-list-loading")).toHaveCount(0);
	await expect(page.getByText("artifacts unreadable").first()).toBeVisible();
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
	await openFiles(page, s.url);
	const row = await openRow(page, REPORT);
	await row.getByRole("button", { name: "Text" }).click();
	await expectNoPageOverflow(page);
	const targets: [string, Locator][] = [
		[
			"Mark cluster reviewed (its label is the target)",
			row.getByTestId("cluster-box-target").first(),
		],
		[
			"Cross off cluster",
			row.getByRole("button", { name: "Cross off cluster" }).first(),
		],
	];
	// Phone-sized targets are the phone project's (principle 5).
	if (info.project.name === "phone") {
		for (const [name, t] of targets) {
			await expect(t, name).toBeVisible();
			expect(await tapHeight(t), name).toBeGreaterThanOrEqual(40);
		}
	}
	// Upload is under Advanced, under the section's title, 40px on a phone.
	await setSwitch(page, "Enable Advanced Features", true);
	const uploadButton = page.getByRole("button", {
		name: "Upload Review Artifact",
	});
	await expect(uploadButton).toBeVisible();
	if (info.project.name === "phone") {
		expect(await tapHeight(uploadButton)).toBeGreaterThanOrEqual(40);
	}
	await uploadButton.click();
	const dialog = page.getByRole("dialog", { name: "Upload Review Artifact" });
	await expect(dialog).toBeVisible();
	await expectNoPageOverflow(page);
	await dialog.getByRole("button", { name: "Close" }).click();
});
