import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Locator, Page, Route } from "@playwright/test";
import { staleDetailsMs } from "../src/server/home/homeService";
import { newEvent, serializeCommitMessage } from "../src/server/review/events";
import { refsChanged } from "../src/server/review/refStamp";
import { RETRY_DELAYS_MS, STALL_ATTEMPTS } from "../src/web/files/stateSync";
import { LOADING_STEP_AFTER_MS } from "../src/web/loadingStep";
import {
	bumpHomePr,
	homePr,
	letThrough,
	release,
	type Scenario,
} from "../test/fake-gh/scenario";
import { testGitEnv } from "../test/git-fixture";
import {
	expectNoPageOverflow,
	fileAction,
	fileSection,
	marksStored,
	openFiles,
} from "./files-ui";
import {
	advanceUntilVisible,
	expect,
	expectFiligree,
	expectLoadingThen,
	installClock,
	OWNER_REPO,
	PR_NUMBER,
	type Pr,
	reviewPage,
	test,
} from "./fixtures";
import { expectHalos } from "./halo-ui";

// Its own crb serve: Home writes config views, caches repo facts and lists every clone.
test.use({ crbServer: "own" });

/**
 * Home in the built `crb serve`, on a fake gh scenario: acme/api in the
 * view with a PR for each section, and the review PR (acme/widget#7, a
 * real repo), which the viewer starts; its repo is in the view only when
 * a test says so (Home lists only the view's repos, started or not).
 */

const VIEWER = "Octo";
const now = Date.now();
const iso = (minutesAgo: number) =>
	new Date(now - minutesAgo * 60_000).toISOString();

/** Home's repos in the fake gh's scenario (a moveHead rewrites it: apply again). */
function homeRepos(s: Scenario) {
	s.repos = {
		"acme/api": {
			prs: [
				homePr({
					repo: "acme/api",
					number: 1,
					title: "Snooze PRs from the inbox",
					author: VIEWER,
					// Bob's turn: it stays in Mine (CAR-47).
					requested: ["bob"],
					checks: "SUCCESS",
					updatedAt: iso(5),
				}),
				homePr({
					repo: "acme/api",
					number: 2,
					title: "Rate-limit gh polling per repo",
					author: "alice",
					// The viewer reviewed, handing it back: Reviewing, alice's turn.
					reviews: [
						{
							login: VIEWER,
							state: "COMMENTED",
							body: "Looks close",
							at: iso(12),
						},
					],
					checks: "FAILURE",
					threads: { unresolved: 2 },
					updatedAt: iso(10),
				}),
				homePr({
					repo: "acme/api",
					number: 3,
					title: "Snapshot reviews of a working tree",
					author: "alice",
					updatedAt: iso(15),
				}),
				homePr({
					repo: "acme/api",
					number: 4,
					title: "Migrate alerts table",
					author: "alice",
					requested: ["bob"],
					updatedAt: iso(20),
				}),
				homePr({
					repo: "acme/api",
					number: 5,
					title: "Ignore whitespace setting",
					author: "alice",
					state: "MERGED",
					closedAt: iso(60),
				}),
				homePr({
					repo: "acme/api",
					number: 6,
					title: "Dropped idea",
					author: "alice",
					state: "CLOSED",
					closedAt: iso(90),
				}),
			],
		},
		// The started review's PR: every sign a row can carry.
		[OWNER_REPO]: {
			prs: [
				homePr({
					repo: OWNER_REPO,
					number: PR_NUMBER,
					// Long, with a word longer than a phone is wide.
					title:
						"Add widget cache with a rather long title: WidgetCacheInvalidationAcrossEveryRegionAndTenant",
					author: "alice",
					// The viewer asked for changes; bob and carol still asked:
					// three hold its turn, none of them the viewer (Reviewing).
					requested: ["bob", "carol"],
					reviews: [
						{
							login: VIEWER,
							state: "CHANGES_REQUESTED",
							at: iso(60 * 24 * 300),
						},
					],
					checks: "PENDING",
					decision: "CHANGES_REQUESTED",
					threads: { unresolved: 123 },
					// A head past the review's: "New commits since your review".
					head: "f".repeat(40),
					// The longest age text: "10 months ago".
					updatedAt: iso(60 * 24 * 300),
				}),
			],
		},
	};
}

/** The fixture PR (widget#7) and acme/api's PRs, one per section. */
async function setup(
	workdir: string,
	pr: (opts?: object) => Promise<Pr>,
	{ widgetInView = false } = {},
): Promise<Pr> {
	const made = await pr({
		scenario: {
			user: { login: VIEWER, avatarUrl: `https://avatars.example/${VIEWER}` },
			viewerRepos: [
				{ name: OWNER_REPO, relation: "COLLABORATOR" },
				{ name: "acme/api", relation: "ORGANIZATION_MEMBER" },
				// A public repo the viewer has no relation to: never listed.
				{ name: "acme/widgetry", relation: "NONE" },
			],
		},
	});
	made.editScenario(homeRepos);
	const config = join(workdir, "config", "carbonless");
	mkdirSync(config, { recursive: true });
	writeFileSync(
		join(config, "config.json"),
		JSON.stringify({
			views: [
				{
					name: "My PRs",
					repos: widgetInView ? ["acme/api", OWNER_REPO] : ["acme/api"],
				},
			],
		}),
	);
	return made;
}

// The fake avatars' host doesn't resolve: serve each a plain disc.
test.beforeEach(async ({ page }) => {
	await page.route("https://avatars.example/**", (route) =>
		route.fulfill({
			contentType: "image/svg+xml",
			body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle cx="1" cy="1" r="1" fill="#5f6a8a"/></svg>',
		}),
	);
});

const home = (url: string) => new URL("/", url).href;
// The engine traces both patch sets with git on a loaded machine (as rereview.spec.ts waits).
const GIT_WAIT = { timeout: 30_000 };
const section = (page: Page, name: string) =>
	page.getByRole("region", { name: new RegExp(`^${name}`) });
const rowOf = (scope: Page | Locator, title: string) =>
	scope.getByTestId(/^home-row/).filter({ hasText: title });

/**
 * Every row's title is whole: not cut (no ellipsis, nothing past its box)
 * and inside its row. Returns what isn't.
 */
function cutTitles(page: Page): Promise<string[]> {
	return page.evaluate(() =>
		[...document.querySelectorAll("[data-testid^=home-row] a")].flatMap((a) => {
			const link = a as HTMLElement;
			const row = link.closest("li")?.getBoundingClientRect();
			const box = link.getBoundingClientRect();
			const style = getComputedStyle(link);
			const cut =
				style.textOverflow === "ellipsis" ||
				style.whiteSpace === "nowrap" ||
				link.scrollWidth > link.clientWidth + 1 ||
				!row ||
				box.right > row.right + 0.5;
			return cut ? [link.textContent ?? ""] : [];
		}),
	);
}

/** Marks new.txt reviewed and waits until it is stored (marksStored). */
async function markNewTxtReviewed(page: Page) {
	await fileAction(fileSection(page, "new.txt"), "Mark remaining reviewed");
	await expect(
		fileSection(page, "new.txt").getByRole("progressbar", {
			name: "File progress",
		}),
	).toHaveAttribute("aria-valuenow", "100");
	await marksStored(page);
}

/** Starts the widget review (one file reviewed, stored). */
async function startReview<C extends { url: string }>(
	page: Page,
	startCrb: (arg?: string) => Promise<C>,
): Promise<C> {
	const crb = await startCrb();
	await openFiles(page, crb.url, "Lines");
	await markNewTxtReviewed(page);
	return crb;
}

/** Opens a row action: hover buttons on desktop, the ⋯ sheet on touch. */
async function rowAction(page: Page, row: Locator, name: string) {
	const more = row.getByRole("button", { name: /^Actions for #/ });
	if (await more.isVisible()) {
		await more.click();
		await page.getByRole("dialog").getByRole("button", { name }).click();
		return page.getByRole("dialog");
	}
	await row.hover();
	await row.getByRole("button", { name, exact: true }).click();
	return page.getByRole("dialog", { name });
}

async function goHome(page: Page, url: string) {
	await page.goto(home(url));
	await expect(section(page, "Mine")).toBeVisible();
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
}

test("shows the sections from GitHub, and a started review with its coverage", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	await goHome(page, crb.url);
	const titles = async (name: string) =>
		section(page, name)
			.getByTestId("home-row")
			.getByRole("link")
			.allTextContents();
	expect(await titles("Mine")).toEqual([
		expect.stringContaining("Snooze PRs from the inbox"),
	]);
	await expect(
		section(page, "Reviewing").getByRole("link", { name: /Add widget cache/ }),
	).toBeVisible();
	expect(await titles("Reviewing")).toHaveLength(2);
	expect(await titles("Up for grabs")).toEqual([
		expect.stringContaining("Snapshot reviews"),
	]);
	expect(await titles("Other open")).toEqual([
		expect.stringContaining("Migrate alerts"),
	]);
	const closed = section(page, "Recently closed");
	await expect(closed.getByRole("img", { name: "Merged" })).toBeVisible();
	await expect(closed.getByRole("img", { name: "Closed" })).toBeVisible();
	await expect(
		closed.getByRole("link", { name: /Ignore whitespace/ }),
	).toHaveAttribute("href", "/pr/acme/api/5");
	// The started review: its coverage beside the age, and a link to it.
	const widget = rowOf(section(page, "Reviewing"), "Add widget cache");
	await expect(
		widget.getByRole("img", { name: /^1 of \d+ lines? reviewed$/ }),
	).toBeVisible();
	await expect(widget.locator("[data-col=updated] time")).toBeVisible();
	await expect(widget.getByRole("link")).toHaveAttribute(
		"href",
		new URL(crb.url).pathname,
	);
});

test("a started review whose patch set's commits aren't readable shows as not counted, never 0 / 0 (CAR-336)", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	// A second patch set on commits crb's clone doesn't have.
	const clone = crb.cloneOf(OWNER_REPO);
	const git = (args: string[], input?: string) =>
		execFileSync("git", args, {
			cwd: clone,
			input,
			encoding: "utf8",
			env: {
				...testGitEnv(),
				GIT_AUTHOR_NAME: "octo",
				GIT_AUTHOR_EMAIL: "octo@crb",
				GIT_COMMITTER_NAME: "crb",
				GIT_COMMITTER_EMAIL: "crb@crb",
			},
		}).trim();
	// startReview waited for the mark's save: no write of crb's races the one below.
	const ref = git([
		"for-each-ref",
		"--format=%(refname)",
		"refs/crb/reviews/*/reviewers/*/progress",
	]);
	expect(git(["log", "--format=%B", ref])).toContain('"state":"reviewed"');
	const slug = ref.split("/")[5] as string;
	const missing = "f".repeat(40);
	const started = newEvent("patchset-started", slug, {
		patchset: 2,
		revision: `${"e".repeat(20)}${missing.slice(0, 20)}`,
		mergeBase: "e".repeat(40),
		head: missing,
		since: 1,
	});
	const tree = git(["hash-object", "-w", "-t", "tree", "/dev/null"]);
	const commit = git(
		["commit-tree", tree, "-p", ref],
		serializeCommitMessage("crb: started PS2", [started]),
	);
	git(["update-ref", ref, commit]);
	// Stamped as crb's own ref writes are (RefStore.transaction), in the
	// server's cache: its Home lists the refs again at once rather than
	// trusting an earlier listing for TRUST_MS.
	const cacheHome = dirname(dirname(dirname(dirname(clone))));
	const env = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = cacheHome;
	try {
		await refsChanged(clone);
	} finally {
		if (env === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = env;
	}
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await goHome(page, crb.url);
	const widget = rowOf(section(page, "Reviewing"), "Add widget cache");
	const sign = widget.getByRole("img", { name: "Coverage not counted" });
	await expect(sign).toBeVisible();
	await expect(widget).not.toContainText(/\d+ \/ \d+/);
	await expect(widget.getByRole("img", { name: /reviewed$/ })).toHaveCount(0);
	await expect(widget.getByRole("status")).toHaveCount(0);
	// Its tooltip says why, on a tap or keyboard focus as on hover.
	await sign.focus();
	await expect(page.locator("[role=tooltip]:not([hidden])")).toHaveText(
		"Coverage not counted: commits not in crb's clone",
	);
	await expectNoPageOverflow(page);
});

/** Holds every state write until `release()` lets them through. */
async function holdSaves(page: Page) {
	const held: Route[] = [];
	await page.route("**/api/r/*/review/states", (route) => {
		held.push(route);
	});
	return {
		count: () => held.length,
		release: async () => {
			for (const route of held.splice(0)) await route.continue();
		},
	};
}

/** Counts Home's reads (`/api/home…`) from now. */
function countHomeReads(page: Page): string[] {
	const reads: string[] = [];
	page.on("request", (r) => {
		if (new URL(r.url()).pathname.startsWith("/api/home")) reads.push(r.url());
	});
	return reads;
}

/** A row's Status and Turn cells' boxes: what a changing coverage cell would move. */
const metaBoxes = (row: Locator) =>
	Promise.all(
		["status", "turn"].map((col) =>
			row.locator(`[data-col=${col}]`).boundingBox(),
		),
	);

test("Home right after a mark: the coverage spins until the save lands, then shows the new count without waiting for a refresh, nothing moving (CAR-409)", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startCrb();
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await openFiles(page, crb.url, "Lines");
	// A mark that lands on the review page: Home isn't on screen, so it
	// reads nothing (its rows are only marked stale).
	const homeReads = countHomeReads(page);
	await markNewTxtReviewed(page);
	expect(homeReads).toEqual([]);
	const saves = await holdSaves(page);
	const a = fileSection(page, "a.txt");
	await fileAction(a, "Mark remaining reviewed");
	await expect(
		a.getByRole("progressbar", { name: "File progress" }),
	).toHaveAttribute("aria-valuenow", "100");
	await expect.poll(saves.count).toBe(1);
	// Home in the same page (the header's link), while the save is held.
	await page.getByTestId("home-link").click();
	const widget = rowOf(section(page, "Reviewing"), "Add widget cache");
	let spinning: Awaited<ReturnType<typeof metaBoxes>> = [];
	await expectLoadingThen({
		loading: widget.getByRole("status", { name: "Counting coverage" }),
		// Never the count from before the mark, as if it were current.
		empty: [widget.getByRole("img", { name: /lines? reviewed$/ })],
		release: async () => {
			spinning = await metaBoxes(widget);
			await saves.release();
		},
		result: widget.getByRole("img", { name: "3 of 3 lines reviewed" }),
	});
	// The spinner stood over the old count's slot: nothing moved.
	expect(await metaBoxes(widget)).toEqual(spinning);
	expect(spinning.every((box) => box !== null)).toBe(true);
	await page.unroute("**/api/r/*/review/states");
});

test("Home right after a review's first mark: the row's coverage spins, then shows the started review (CAR-409)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startCrb();
	await openFiles(page, crb.url, "Lines");
	const saves = await holdSaves(page);
	await fileAction(fileSection(page, "new.txt"), "Mark remaining reviewed");
	await expect.poll(saves.count).toBe(1);
	await page.getByTestId("home-link").click();
	const widget = rowOf(section(page, "Reviewing"), "Add widget cache");
	await expectLoadingThen({
		loading: widget.getByRole("status", { name: "Counting coverage" }),
		empty: [widget.getByRole("img", { name: /reviewed$/ })],
		release: saves.release,
		result: widget.getByRole("img", { name: "1 of 3 lines reviewed" }),
	});
	// The row now opens the started review.
	await expect(widget.getByRole("link")).toHaveAttribute(
		"href",
		new URL(crb.url).pathname,
	);
	await page.unroute("**/api/r/*/review/states");
});

test("Home's read after a mark failing shows on the coverage as not read, never as loading (CAR-409)", async ({
	page,
	workdir,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/500|Failed to load resource/);
	await setup(workdir, pr, { widgetInView: true });
	await startReview(page, startCrb);
	const saves = await holdSaves(page);
	await fileAction(fileSection(page, "a.txt"), "Mark remaining reviewed");
	await expect.poll(saves.count).toBe(1);
	await page.getByTestId("home-link").click();
	const widget = rowOf(section(page, "Reviewing"), "Add widget cache");
	await expect(
		widget.getByRole("status", { name: "Counting coverage" }),
	).toBeVisible();
	// The repo's next read fails.
	await page.route("**/api/home/repos/**", (route) =>
		route.fulfill({
			status: 500,
			contentType: "application/json",
			body: JSON.stringify({ error: "boom" }),
		}),
	);
	await saves.release();
	const unread = widget.getByRole("img", { name: "Coverage not read" });
	await expect(unread).toBeVisible();
	await expect(unread.locator("svg.octicon-alert")).toBeVisible();
	await expect(
		widget.getByRole("status", { name: "Counting coverage" }),
	).toHaveCount(0);
	await expect(
		widget.getByRole("img", { name: /lines? reviewed$/ }),
	).toHaveCount(0);
	await page.unroute("**/api/home/repos/**");
	await page.unroute("**/api/r/*/review/states");
});

test("Home right after a mark that keeps failing to save shows it as not saved, then the count once it saves (CAR-409)", async ({
	page,
	workdir,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/503|Failed to load resource/);
	await setup(workdir, pr, { widgetInView: true });
	await installClock(page);
	await startReview(page, startCrb);
	let failing = true;
	let attempts = 0;
	await page.route("**/api/r/*/review/states", async (route) => {
		attempts++;
		if (!failing) return route.continue();
		await route.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({ error: "busy" }),
		});
	});
	await fileAction(fileSection(page, "a.txt"), "Mark remaining reviewed");
	await expect.poll(() => attempts).toBe(1);
	await page.getByTestId("home-link").click();
	const widget = rowOf(section(page, "Reviewing"), "Add widget cache");
	const spinner = widget.getByRole("status", { name: "Counting coverage" });
	await expect(spinner).toBeVisible();
	// Retries back off until the save shows as stalled.
	for (let i = 1; i < STALL_ATTEMPTS; i++) {
		await page.clock.fastForward(RETRY_DELAYS_MS[i - 1] ?? 0);
		await expect.poll(() => attempts).toBe(i + 1);
	}
	const unsaved = widget.getByRole("img", { name: "Coverage not saved" });
	await expect(unsaved).toBeVisible();
	// Its own icon, never the read error's alert (told apart without colour).
	await expect(unsaved.locator("svg.octicon-clock")).toBeVisible();
	await expect(spinner).toHaveCount(0);
	await expect(
		widget.getByRole("img", { name: /lines? reviewed$/ }),
	).toHaveCount(0);
	failing = false;
	await page.clock.fastForward(RETRY_DELAYS_MS[STALL_ATTEMPTS - 1] ?? 0);
	await expect(
		widget.getByRole("img", { name: "3 of 3 lines reviewed" }),
	).toBeVisible();
	await expect(unsaved).toHaveCount(0);
	await page.unroute("**/api/r/*/review/states");
});

test("Home right after a mark in the since view: the coverage spins, then shows the new count (CAR-409, principle 9)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr, { widgetInView: true });
	const crb = await startCrb();
	await openFiles(page, crb.url, "Lines");
	await markNewTxtReviewed(page);
	await fileAction(fileSection(page, "a.txt"), "Mark remaining reviewed");
	await marksStored(page);
	// PS2 pushed (the scenario rewritten: Home's repos again), its since view open.
	made.moveHead({ message: "PS2", files: { "b.txt": "b\n" } });
	made.editScenario(homeRepos);
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		GIT_WAIT,
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(
		page
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
	const b = fileSection(page, "b.txt");
	await expect(b).toBeVisible(GIT_WAIT);
	const saves = await holdSaves(page);
	await fileAction(b, "Mark remaining reviewed");
	await expect.poll(saves.count).toBe(1);
	await page.getByTestId("home-link").click();
	const widget = rowOf(section(page, "Reviewing"), "Add widget cache");
	await expectLoadingThen({
		loading: widget.getByRole("status", { name: "Counting coverage" }),
		empty: [widget.getByRole("img", { name: /lines? reviewed$/ })],
		release: saves.release,
		result: widget.getByRole("img", { name: /^\d+ of \d+ lines? reviewed$/ }),
	});
	await page.unroute("**/api/r/*/review/states");
});

test("a row whose saved details are old shows greyed and busy while its repo refreshes, then at full strength (CAR-415)", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	const made = await setup(workdir, pr);
	const crb = await startCrb();
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await goHome(page, crb.url);
	const row = (title: string) =>
		page.getByTestId("home-row").filter({ hasText: title });
	const old = row("Snooze PRs from the inbox");
	const fresh = row("Rate-limit gh polling per repo");
	await expect(fresh).toBeVisible();
	await expect(old).not.toHaveAttribute("data-stale");
	// PR 1's details read a while ago (past staleDetailsMs at any
	// refresh.minutes up to 60), PR 2's just now; the repo's next ask reads
	// it, and PR 1's details read is held.
	expect(await crb.homeAge("acme/api", staleDetailsMs(60) + 60_000, [1])).toBe(
		1,
	);
	made.editScenario((s) => {
		s.hold = ["homePr:1"];
	});
	await page.reload();
	await expect(old).toHaveAttribute("data-stale", "refreshing");
	await expect(old).toHaveAttribute("aria-busy", "true");
	// Its values still show (they're real, just old), greyed: its content,
	// never the row itself (its actions' popovers stay on top).
	await expect(old.locator('[data-col="title"]')).toHaveCSS("opacity", "0.5");
	await expect(old).toHaveCSS("opacity", "1");
	await expect(old.getByRole("link")).toBeVisible();
	// Its own spinner, wherever the page is scrolled.
	await expect(old.getByRole("img", { name: "Refreshing" })).toBeVisible();
	await expect(fresh.getByRole("img", { name: "Refreshing" })).toHaveCount(0);
	const chip = page.getByTestId("view-repo").filter({ hasText: "acme/api" });
	await expect(
		chip.getByRole("img", { name: "Refreshing acme/api" }),
	).toBeVisible();
	await expect(fresh).not.toHaveAttribute("data-stale");
	await expect(fresh).not.toHaveAttribute("aria-busy");
	await expect(fresh.locator('[data-col="title"]')).toHaveCSS("opacity", "1");
	await expectNoPageOverflow(page);
	// A plain spot of its meta (turn, coverage, age: most of the row on a
	// phone) still opens the PR: the title link's stretched overlay takes
	// it, only the meta's signs take their own.
	const meta = old.getByTestId("row-meta");
	await meta.scrollIntoViewIfNeeded();
	const hits = await meta.evaluate((el) => {
		const link = el.closest("li")?.querySelector("a");
		const r = el.getBoundingClientRect();
		const out = { link: 0, sign: 0, meta: 0 };
		for (let i = 1; i < 10; i++) {
			for (let j = 1; j < 4; j++) {
				const hit = document.elementFromPoint(
					r.left + (r.width * i) / 10,
					r.top + (r.height * j) / 4,
				);
				if (hit && link?.contains(hit)) out.link++;
				else if (hit?.closest(".z-10") && el.contains(hit)) out.sign++;
				else out.meta++;
			}
		}
		return out;
	});
	expect(hits.meta).toBe(0);
	expect(hits.link).toBeGreaterThan(0);
	if (!isMobile) {
		// A greyed row's Snooze opens over the rows below it, opaque.
		const panel = await rowAction(page, old, "Snooze");
		await expect(panel).toBeVisible();
		await panel.scrollIntoViewIfNeeded();
		const box = await panel.boundingBox();
		const rowBox = await old.boundingBox();
		if (!box || !rowBox) throw new Error("no boxes");
		const below = rowBox.y + rowBox.height;
		expect(box.y + box.height).toBeGreaterThan(below + 20);
		const onTop = await panel.evaluate(
			(el, { xs, ys }) =>
				xs.every((x) =>
					ys.every((y) => el.contains(document.elementFromPoint(x, y))),
				),
			{
				xs: [box.x + 8, box.x + box.width / 2, box.x + box.width - 8],
				ys: [
					Math.max(box.y, below) + 8,
					(Math.max(box.y, below) + box.y + box.height) / 2,
					box.y + box.height - 8,
				],
			},
		);
		expect(onTop).toBe(true);
		await expect(panel).toHaveCSS("opacity", "1");
		await page.keyboard.press("Escape");
		await expect(panel).toBeHidden();
	}
	release(made.scenarioPath, "homePr:1");
	await expect(old).not.toHaveAttribute("data-stale");
	await expect(old).not.toHaveAttribute("aria-busy");
	await expect(old.locator('[data-col="title"]')).toHaveCSS("opacity", "1");
	await expect(old.getByTestId("row-refreshing")).toHaveCount(0);
	await expect(chip.getByTestId("repo-refreshing")).toHaveCount(0);
});

test("a Home tab older than its server's build never reads its rows: it reloads once into that build, and the rows open in carbonless (CAR-544)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	await setup(workdir, pr);
	const crb = await startCrb();
	let loads = 0;
	page.on("load", () => loads++);
	await goHome(page, crb.url);
	await expect.poll(() => loads).toBe(1);
	const NEWER = "/assets/index-newer.js";
	const reloadedFor = () =>
		page.evaluate(() => sessionStorage.getItem("crb:stale-reload"));
	expect(await reloadedFor()).toBeNull();
	// crb now serves another build (an update this tab didn't make): its
	// answers say so. The owner's rc.19 tab read rc.20's rows, which no
	// longer carried `openable`, and showed every row as closed, on GitHub.
	const rows = "**/api/home/repos/**";
	await page.route(rows, async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			response,
			headers: { ...response.headers(), "x-crb-page": NEWER },
		});
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	// Reloaded once, marked for that build: the reloaded page reads that
	// build's answers (here still this page's code: routed), never refuses
	// them, never reloads for it again, and shows no toast.
	await expect.poll(() => loads).toBe(2);
	expect(await reloadedFor()).toBe(NEWER);
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	await expect(page.getByTestId("update-toast")).toHaveCount(0);
	await expect(page.locator('main a[href^="https://github.com/"]')).toHaveCount(
		0,
	);
	await expect(
		section(page, "Recently closed").getByRole("link", {
			name: /Ignore whitespace/,
		}),
	).toHaveAttribute("href", "/pr/acme/api/5");
	// Another read from that build: answered and shown, the same page.
	const again = page.waitForResponse(
		(r) => r.url().includes("/api/home/repos/") && r.status() === 200,
	);
	await page.getByRole("button", { name: "Refresh" }).click();
	expect((await again).headers()["x-crb-page"]).toBe(NEWER);
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	expect(await reloadedFor()).toBe(NEWER);
	await expect.poll(() => loads).toBe(2);
});

test("opens a PR by URL, by owner/repo#n and by repo then title words", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	await setup(workdir, pr);
	const crb = await startCrb();
	const box = page.getByRole("combobox", { name: "Open a pull request" });
	const reviewPath = new URL(crb.url).pathname;

	await goHome(page, crb.url);
	await box.fill(`https://github.com/${OWNER_REPO}/pull/${PR_NUMBER}`);
	await box.press("Enter");
	await expect(page).toHaveURL(new RegExp(`${reviewPath}$`));

	await goHome(page, crb.url);
	await box.fill(`${OWNER_REPO}#${PR_NUMBER}`);
	await box.press("Enter");
	await expect(page).toHaveURL(new RegExp(`${reviewPath}$`));

	await goHome(page, crb.url);
	await box.click();
	await box.pressSequentially("acme/wid");
	await expect(
		page.getByRole("group", { name: "Repos" }).getByRole("option").first(),
	).toContainText(OWNER_REPO);
	await box.press("Tab");
	await expect(box).toHaveValue(`${OWNER_REPO} `);
	await box.pressSequentially("cache widget");
	const result = page.getByRole("option", { name: /Add widget cache/ });
	await expect(result).toBeVisible();
	// A real link: Ctrl/Cmd+click and middle-click open the review in a new
	// tab, and Home stays where it was (CAR-414).
	await expect(result).toHaveAttribute(
		"href",
		`/pr/${OWNER_REPO}/${PR_NUMBER}`,
	);
	const homeUrl = page.url();
	for (const click of [
		() => result.click({ modifiers: ["ControlOrMeta"] }),
		() => result.click({ button: "middle" }),
	]) {
		const [tab] = await Promise.all([
			page.context().waitForEvent("page"),
			click(),
		]);
		await expect(tab).toHaveURL(new RegExp(`${reviewPath}$`));
		await tab.close();
		expect(page.url()).toBe(homeUrl);
		await expect(result).toBeVisible();
	}
	await box.press("Enter");
	await expect(page).toHaveURL(new RegExp(`${reviewPath}$`));
});

test("a bare number lists that PR in each view repo; Enter opens the chosen one; an unknown one spins, then shows", async ({
	page,
	workdir,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	const made = await setup(workdir, pr, { widgetInView: true });
	made.editScenario((s) => {
		s.repos?.["acme/api"]?.prs.push(
			homePr({
				repo: "acme/api",
				number: PR_NUMBER,
				title: "Same number, other repo",
				author: "alice",
				updatedAt: iso(40),
			}),
			// Closed a month ago: Home doesn't know it, search reads it.
			homePr({
				repo: "acme/api",
				number: 40,
				title: "Old cleanup",
				author: "alice",
				state: "CLOSED",
				closedAt: iso(60 * 24 * 30),
			}),
		);
	});
	const crb = await startCrb();
	const reviewPath = new URL(crb.url).pathname;
	const box = page.getByRole("combobox", { name: "Open a pull request" });

	await goHome(page, crb.url);
	await box.click();
	await box.pressSequentially(`#${PR_NUMBER}`);
	const group = page.getByRole("group", { name: `#${PR_NUMBER}` });
	const rows = group.getByRole("option");
	await expect(rows).toHaveCount(2);
	await expect(rows.nth(0)).toContainText("acme/api");
	await expect(rows.nth(0)).toContainText("Same number, other repo");
	await expect(rows.nth(1)).toContainText(OWNER_REPO);
	await expect(rows.nth(1)).toContainText("Add widget cache");
	await box.press("ArrowDown");
	await box.press("Enter");
	await expect(page).toHaveURL(new RegExp(`${reviewPath}$`));

	await goHome(page, crb.url);
	made.editScenario((s) => {
		s.hold = ["home:acme/api"];
	});
	await box.click();
	await box.pressSequentially("40");
	const numbered = page.getByRole("group", { name: "#40" });
	await expectLoadingThen({
		loading: numbered.and(page.locator("[aria-busy=true]")),
		empty: [page.getByTestId("suggestions-empty")],
		release: () => release(made.scenarioPath, "home:acme/api"),
		result: numbered.getByRole("option", { name: /Old cleanup/ }),
	});
	// GitHub has no PR view of acme/api#40 here: the server refuses to open
	// it (409) and the page says why. Only this open may log a 409.
	const refused = expectConsoleError(/409/);
	await box.press("Enter");
	await expect(page).toHaveURL(/\/pr\/acme\/api\/40$/);
	// Wait for the open's answer, its refusal: a test that ends with it in
	// flight fails whenever the 409 lands before the console check.
	await expect(page.getByTestId("not-found")).toContainText("acme/api#40");
	refused();
});

test("an empty answer in the open box shows the calavera beside its unchanged text", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	const box = page.getByRole("combobox", { name: "Open a pull request" });
	await box.click();
	await box.pressSequentially("sugarskull");
	const empty = page.getByTestId("suggestions-empty");
	await expect(empty).toHaveText("No matches");
	const art = empty.getByTestId("calavera");
	await expect(art).toHaveAttribute("aria-hidden", "true");
	await expect(art).toHaveAttribute("data-face", "empty");
	// Beside the text, never over it.
	const artBox = await art.boundingBox();
	const textLeft = await empty.evaluate((p) => {
		const node = [...p.childNodes].find((n) => n.nodeType === Node.TEXT_NODE);
		if (!node) return null;
		const range = document.createRange();
		range.selectNodeContents(node);
		return range.getBoundingClientRect().left;
	});
	expect(
		artBox && textLeft !== null && artBox.x + artBox.width <= textLeft,
	).toBe(true);
	// The art isn't a tap target: a tap on it lands on the list, not the art.
	await expect(art).toHaveCSS("pointer-events", "none");
});

test("a PR chosen in the open box shows at once, loading, then becomes its review", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr);
	const second = "Second widget change";
	// A second PR of the fixture repo, in the view: Home knows its title.
	execFileSync("git", [
		"-C",
		made.repo.path,
		"update-ref",
		"refs/pull/8/head",
		made.repo.shas.at(-1) ?? "",
	]);
	made.editScenario((s) => {
		const first = s.prs[String(PR_NUMBER)];
		if (!first) throw new Error("no fixture PR");
		s.prs["8"] = {
			...first,
			view: { ...first.view, number: 8, title: second },
		};
		s.repos?.[OWNER_REPO]?.prs.push(
			homePr({
				repo: OWNER_REPO,
				number: 8,
				title: second,
				author: "alice",
				updatedAt: iso(30),
			}),
		);
	});
	writeFileSync(
		join(workdir, "config", "carbonless", "config.json"),
		JSON.stringify({
			views: [{ name: "My PRs", repos: ["acme/api", OWNER_REPO] }],
		}),
	);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await expect(page.getByText(second)).toBeVisible();
	// GitHub's answer for the PR is held: the review can't open yet.
	made.editScenario((s) => {
		s.hold = ["prView"];
	});
	const box = page.getByRole("combobox", { name: "Open a pull request" });
	await box.click();
	await box.pressSequentially(`${OWNER_REPO} second`);
	await page.getByRole("option", { name: new RegExp(second) }).click();
	const opening = page.getByTestId("opening");
	await expect(opening).toContainText(second);
	await expect(opening).toContainText("#8");
	await expect(page.getByRole("main").getByRole("status")).toContainText(
		"Opening",
	);
	await expect(page).toHaveURL(new RegExp(`/pr/${OWNER_REPO}/8$`));
	// The same address in another tab while the first open is held: two
	// opens of the PR at once.
	const prUrl = page.url();
	const other = await page.context().newPage();
	await other.goto(prUrl);
	await expect(other.getByRole("main").getByRole("status")).toContainText(
		"Opening",
	);
	release(made.scenarioPath, "prView");
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}$/);
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(second);
	const review = page.url();
	// One review: the other tab lands on the same one.
	await expect(other).toHaveURL(review);
	await other.close();
	// Back is Home, not the loading page.
	await page.goBack();
	await expect(section(page, "Mine")).toBeVisible();
	// The address opened again, after: the same review.
	await page.goto(prUrl);
	await expect(page).toHaveURL(review);
});

test("opening a PR of a repo crb never cloned says so beside the spinner while it clones; the next open of the repo says what it waits on once slow (CAR-296)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr);
	// Opens acme/widget#7: that repo is cloned.
	const crb = await startCrb();
	// Two PRs of acme/fresh, a repo this crb never cloned (GitHub's URL
	// names it; the fake clones the fixture repo for any name).
	for (const n of [8, 9]) {
		execFileSync("git", [
			"-C",
			made.repo.path,
			"update-ref",
			`refs/pull/${n}/head`,
			made.repo.shas.at(-1) ?? "",
		]);
	}
	made.editScenario((s) => {
		const first = s.prs[String(PR_NUMBER)];
		if (!first) throw new Error("no fixture PR");
		for (const n of [8, 9]) {
			s.prs[String(n)] = {
				...first,
				view: {
					...first.view,
					number: n,
					url: `https://github.com/acme/fresh/pull/${n}`,
				},
			};
		}
		s.hold = ["clone"];
	});
	await installClock(page);
	await page.goto(crb.url);
	await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	const notice = page.getByTestId("first-clone");
	const opening = page.getByRole("main").getByRole("status", {
		name: "Opening the PR",
	});
	const fresh =
		"Cloning acme/fresh for the first time, this might take a while";
	// The open's answer reaches the page only on the test's cue (a held
	// fetch): the clone can end while the page still waits.
	let answerOpen = () => {};
	const openHeld = new Promise<void>((done) => {
		answerOpen = done;
	});
	let openDone = false;
	await page.route("**/api/reviews", async (route) => {
		const response = await route.fetch();
		openDone = true;
		await openHeld;
		await route.fulfill({ response });
	});
	// The clone held: the spinner, and the notice beside it, outside the
	// spinner's busy region.
	await page.goto(new URL("/pr/acme/fresh/8", crb.url).href);
	await expect(opening).toBeVisible();
	await expect(notice).toHaveText(fresh);
	await expect(page.getByTestId("opening-busy")).toHaveAttribute(
		"aria-busy",
		"true",
	);
	await expect(
		page.locator('[aria-busy="true"] [data-testid="first-clone"]'),
	).toHaveCount(0);
	await expectNoPageOverflow(page);
	// The clone ends (the server's open with it), the page still waiting:
	// the notice goes, the spinner stays.
	release(made.scenarioPath, "clone");
	await expect.poll(() => openDone).toBe(true);
	await expect(notice).toBeEmpty();
	await expect(opening).toBeVisible();
	answerOpen();
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}$/);
	await expect(notice).toHaveCount(0);
	await page.unroute("**/api/reviews");

	// The next open of the repo only fetches: held in GitHub's answer, past
	// a poll of the clone state, the spinner shows alone (the page's clock
	// held: no time passes but what the test moves).
	made.editScenario((s) => {
		s.hold = ["prView"];
	});
	const asks: string[] = [];
	page.on("request", (r) => {
		if (r.url().includes("/api/activity")) asks.push(r.url());
	});
	const polled = page.waitForResponse(
		(r) => r.url().includes("/api/clones/acme/fresh") && r.ok(),
	);
	await page.clock.pauseAt(Date.now() + 1_000);
	await page.goto(new URL("/pr/acme/fresh/9", crb.url).href);
	await expect(opening).toBeVisible();
	expect(await (await polled).json()).toEqual({ cloning: false });
	// The live region is there, empty, from the start (read out when filled).
	await expect(notice).toBeEmpty();
	await expect(notice).toHaveCSS("display", "block");
	// Short of the threshold: nothing asked, nothing said (CAR-296).
	await page.clock.fastForward(LOADING_STEP_AFTER_MS - 200);
	await expect(notice).toBeEmpty();
	expect(asks).toEqual([]);
	// Past it: the step the open waits on, beside the spinner.
	await page.clock.fastForward(400);
	await expect(notice).toHaveText(/^GitHub: pr view/);
	await expect(opening).toBeVisible();
	await expect(
		page.locator('[aria-busy="true"] [data-testid="first-clone"]'),
	).toHaveCount(0);
	await expectNoPageOverflow(page);
	await page.clock.resume();
	release(made.scenarioPath, "prView");
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}$/);
	await expect(notice).toHaveCount(0);
});

test("a repo still reading says, once slow, which step it waits on in its spinner's name; never before (CAR-296)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr);
	made.editScenario((s) => {
		s.hold = ["home:acme/api"];
	});
	const crb = await startCrb();
	const asks: string[] = [];
	page.on("request", (r) => {
		if (r.url().includes("/api/activity")) asks.push(r.url());
	});
	// The page's clock held from the start: only the test moves it.
	await installClock(page);
	await page.clock.pauseAt(Date.now() + 1_000);
	await page.goto(home(crb.url));
	const chip = page.locator('[data-testid="view-repo"][data-repo="acme/api"]');
	const sign = chip.getByTestId("repo-loading");
	await advanceUntilVisible(page, sign);
	await expect(chip).toHaveAttribute("data-state", "loading");
	await expect(sign).toHaveAccessibleName("Loading acme/api");
	expect(asks).toEqual([]);
	// Past the threshold: the read's step, in its name and tooltip.
	await page.clock.fastForward(LOADING_STEP_AFTER_MS);
	await expect(sign).toHaveAccessibleName(
		/^Loading acme\/api: GitHub: PR list, page 1/,
	);
	expect(asks.length).toBeGreaterThan(0);
	await page.clock.resume();
	release(made.scenarioPath, "home:acme/api");
	await expect(chip).toHaveAttribute("data-state", "ready", {
		timeout: 15_000,
	});
	await expect(sign).toHaveCount(0);
});

test("Repos spins while the viewer's repos load, then lists only theirs", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr);
	const hold = join(workdir, "let-repos-through");
	made.editScenario((s) => {
		s.viewerReposHold = hold;
	});
	const crb = await startCrb();
	const box = page.getByRole("combobox", { name: "Open a pull request" });
	await goHome(page, crb.url);
	const width = (await box.boundingBox())?.width;
	await box.click();
	await box.pressSequentially("acme");
	const repos = page.getByRole("group", { name: "Repos" });
	// The view's repo shows under the spinner while the list loads.
	await expect(repos).toHaveAttribute("aria-busy", "true");
	await expect(repos.locator(".animate-spin")).toBeVisible();
	await expect(repos.getByRole("option").first()).toContainText("acme/api");
	// The open box's own live region.
	const boxStatus = page.getByRole("search").getByRole("status");
	await expect(boxStatus).toHaveText("Loading your repos");
	// Its spinner has its own place: the input keeps its width.
	expect((await box.boundingBox())?.width).toBe(width);
	writeFileSync(hold, "");
	await expect(repos).toHaveAttribute("aria-busy", "false", {
		timeout: 15_000,
	});
	await expect(repos.getByRole("option")).toHaveText([
		/acme\/api/,
		new RegExp(OWNER_REPO),
	]);
	await expect(boxStatus).toHaveText("");
});

test("the view's repo input suggests the viewer's repos as you type; Save is stored at once while the added repo still reads", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await page.getByRole("button", { name: "Edit repos" }).click();
	const dialog = page.getByRole("dialog", { name: "My PRs" });
	const field = dialog.getByRole("combobox", { name: "Add a repo" });
	await field.pressSequentially("wid");
	const repos = dialog.getByRole("group", { name: "Repos" });
	// Only the viewer's repos: never acme/widgetry, public but not theirs.
	await expect(repos.getByRole("option")).toHaveText([OWNER_REPO]);
	await expect(
		dialog.getByRole("group", { name: "Pull requests" }),
	).toHaveCount(0);
	// GitHub's answers for the added repo are held (its read starts as it's
	// picked): saving doesn't wait for them (owner, 2026-11-01: "Saving
	// saves the configured repos immediately").
	const held = `home:${OWNER_REPO}` as const;
	made.editScenario((s) => {
		s.hold = [held];
	});
	await field.press("ArrowDown");
	await field.press("Enter");
	await expect(
		dialog
			.getByRole("list", { name: "Repos in this view" })
			.getByRole("listitem"),
	).toHaveText(["acme/api", OWNER_REPO]);
	await expect(field).toHaveValue("");
	await dialog.getByRole("button", { name: "Remove acme/api" }).click();
	const put = page.waitForResponse(
		(r) => r.url().endsWith("/api/home/view") && r.request().method() === "PUT",
	);
	await dialog.getByRole("button", { name: "Save" }).click();
	// At once: the dialog shuts, acme/api's rows go, the chips are the new
	// list.
	await expect(dialog).toBeHidden();
	await expect(page.getByText("Snooze PRs from the inbox")).toHaveCount(0);
	await expect(page.getByTestId("view-repo")).toHaveText([OWNER_REPO]);
	// Stored while the read is still held: the save is done, the repo loads.
	expect((await put).status()).toBe(200);
	await expect(page.getByRole("status", { name: "Saving" })).toBeHidden();
	await expect(page.getByRole("status", { name: "Loading" })).toBeVisible();
	await expect(page.getByTestId("view-repo")).toHaveAttribute(
		"data-state",
		"loading",
	);
	// Confirmed: nothing left to warn about.
	await expect(page.getByTestId("save-delayed")).toHaveCount(0);
	await expectNoPageOverflow(page);
	release(made.scenarioPath, held);
	await expect(
		page.getByText("Add widget cache with a rather long title"),
	).toBeVisible();
	await expect(page.getByRole("status", { name: "Loading" })).toBeHidden();
	await expect(page.getByText("Snooze PRs from the inbox")).toHaveCount(0);
	// The server kept it: a reload shows the same.
	await page.reload();
	await expect(page.getByTestId("view-repo")).toHaveText([OWNER_REPO]);
});

test("with the repo suggestions open, one click (a tap) on Add adds what was typed; the list never moves Add", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	// Owner, 2026-11-02, on Add missing the click while the list is open:
	// "sure go ahead and fix it".
	await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await page.getByRole("button", { name: "Edit repos" }).click();
	const dialog = page.getByRole("dialog", { name: "My PRs" });
	const field = dialog.getByRole("combobox", { name: "Add a repo" });
	const add = dialog.getByRole("button", { name: "Add", exact: true });
	// Neither Add nor what the list floats over (Save) moves.
	const boxes = () =>
		Promise.all(
			[add, dialog.getByRole("button", { name: "Save" })].map((b) =>
				b.boundingBox(),
			),
		);
	await field.focus();
	const closed = await boxes();
	await field.pressSequentially(OWNER_REPO);
	const list = dialog.getByRole("listbox", { name: "Suggestions" });
	await expect(list.getByRole("option")).toHaveText([OWNER_REPO]);
	expect(await boxes()).toEqual(closed);
	if (isMobile) await add.tap();
	else await add.click();
	await expect(
		dialog
			.getByRole("list", { name: "Repos in this view" })
			.getByRole("listitem"),
	).toHaveText(["acme/api", OWNER_REPO]);
	await expect(field).toHaveValue("");
	await expect(list).toHaveCount(0);
});

test("on a short window with many repos, the dialog scrolled to the open list: Add stays put and one click (a tap) adds", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	await page.setViewportSize(
		isMobile ? { width: 360, height: 640 } : { width: 1280, height: 600 },
	);
	await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await page.getByRole("button", { name: "Edit repos" }).click();
	const dialog = page.getByRole("dialog", { name: "My PRs" });
	const field = dialog.getByRole("combobox", { name: "Add a repo" });
	const add = dialog.getByRole("button", { name: "Add", exact: true });
	const listed = dialog
		.getByRole("list", { name: "Repos in this view" })
		.getByRole("listitem");
	const more = ["acme/r1", "acme/r2", "acme/r3", "acme/r4", "acme/r5"];
	for (const r of more) {
		await field.fill(r);
		await field.press("Enter");
	}
	await expect(listed).toHaveCount(6);
	await field.pressSequentially(OWNER_REPO);
	const list = dialog.getByRole("listbox", { name: "Suggestions" });
	await expect(list.getByRole("option")).toHaveText([OWNER_REPO]);
	// Scrolled down to see the whole list (the dialog is shorter).
	await dialog.evaluate((d) => {
		d.scrollTop = d.scrollHeight;
	});
	await expect(list.getByRole("option")).toBeInViewport();
	const open = await add.boundingBox();
	// The list shut (the press's blur) moves nothing.
	await field.evaluate((el) => (el as HTMLElement).blur());
	await expect(list).toHaveCount(0);
	expect(await add.boundingBox()).toEqual(open);
	await field.focus();
	await expect(list.getByRole("option")).toHaveText([OWNER_REPO]);
	expect(await add.boundingBox()).toEqual(open);
	if (isMobile) await add.tap();
	else await add.click();
	await expect(listed).toHaveCount(7);
	await expect(listed.last()).toHaveText(OWNER_REPO);
});

test("a repo picked in the settings is read at once: saved after its read, its rows come with no second read", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	// Owner, 2026-11-02: "after a repo is selected into the view, the
	// tanstack query for it should start populating in the background".
	const made = await setup(workdir, pr);
	const crb = await startCrb();
	const reads: string[] = [];
	page.on("request", (r) => {
		if (r.url().includes(`/api/home/repos/${OWNER_REPO}`)) reads.push(r.url());
	});
	await goHome(page, crb.url);
	await expect(page.getByRole("status", { name: "Loading" })).toBeHidden();
	const held = `home:${OWNER_REPO}` as const;
	made.editScenario((s) => {
		s.hold = [held];
	});
	await page.getByRole("button", { name: "Edit repos" }).click();
	const dialog = page.getByRole("dialog", { name: "My PRs" });
	const answered = page.waitForResponse((r) =>
		r.url().includes(`/api/home/repos/${OWNER_REPO}`),
	);
	const field = dialog.getByRole("combobox", { name: "Add a repo" });
	await field.fill(OWNER_REPO);
	await field.press("Enter");
	await expect(
		dialog
			.getByRole("list", { name: "Repos in this view" })
			.getByRole("listitem"),
	).toHaveText(["acme/api", OWNER_REPO]);
	await expect.poll(() => reads.length).toBe(1);
	// Nothing on the page meanwhile.
	await expect(page.getByTestId("view-repo")).toHaveText(["acme/api"]);
	await expect(page.getByRole("status", { name: "Loading" })).toBeHidden();
	release(made.scenarioPath, held);
	expect((await answered).status()).toBe(200);
	// Held again, so a fresh second read would never answer; the guard
	// is the page's request count staying at 1 (a plain second ask would
	// be answered from the server's cache).
	made.editScenario((s) => {
		s.hold = [held];
	});
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(
		page.getByText("Add widget cache with a rather long title"),
	).toBeVisible();
	await expect(page.getByRole("status", { name: "Saving" })).toBeHidden();
	await expect(
		page.getByTestId("view-repo").filter({ hasText: OWNER_REPO }),
	).toHaveAttribute("data-state", "ready");
	await expect(page.getByRole("status", { name: "Loading" })).toBeHidden();
	expect(reads).toHaveLength(1);
	await expectNoPageOverflow(page);
	release(made.scenarioPath, held);
});

test("removing a repo from the view takes its started rows with it; adding it back brings them back", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	// Owner, 2026-11-01: "only prs from the selected repos should appear".
	const made = await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	await goHome(page, crb.url);
	const widget = () => rowOf(page, "Add widget cache");
	const coverage = () =>
		widget().getByRole("img", { name: /^1 of \d+ lines? reviewed$/ });
	await expect(coverage()).toBeVisible();
	const edit = async () => {
		await page.getByRole("button", { name: "Edit repos" }).click();
		return page.getByRole("dialog", { name: "My PRs" });
	};
	let dialog = await edit();
	await dialog.getByRole("button", { name: `Remove ${OWNER_REPO}` }).click();
	made.editScenario((s) => {
		s.hold = ["home"];
	});
	await dialog.getByRole("button", { name: "Save" }).click();
	// At once, before the server answers.
	await expect(dialog).toBeHidden();
	await expect(widget()).toHaveCount(0);
	const saving = page.getByRole("status", { name: "Saving" });
	release(made.scenarioPath, "home");
	await expect(saving).toBeHidden();
	await expect(widget()).toHaveCount(0);
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	// The server's own read says the same.
	await page.reload();
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	await expect(page.getByTestId("view-repo")).toHaveText(["acme/api"]);
	await expect(widget()).toHaveCount(0);
	// Back in the view with one click on its chip: the row returns with its
	// coverage after the read.
	dialog = await edit();
	await dialog.getByRole("button", { name: `Add ${OWNER_REPO}` }).click();
	await expect(
		dialog
			.getByRole("list", { name: "Repos in this view" })
			.getByRole("listitem"),
	).toHaveText(["acme/api", OWNER_REPO]);
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toBeHidden();
	await expect(coverage()).toBeVisible();
	await page.reload();
	await expect(coverage()).toBeVisible();
});

test("after Save the pencil's tooltip doesn't stay over the sections", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await setup(workdir, pr);
	const crb = await startCrb();
	await installClock(page);
	await goHome(page, crb.url);
	const pencil = page.getByRole("button", { name: "Edit repos" });
	if (isMobile) await pencil.tap();
	else await pencil.click();
	const dialog = page.getByRole("dialog", { name: "My PRs" });
	const save = dialog.getByRole("button", { name: "Save" });
	if (isMobile) await save.tap();
	else await save.click();
	await expect(dialog).toBeHidden();
	if (!isMobile) await page.mouse.move(0, 0);
	const tip = page
		.locator("[role=tooltip]:not([hidden])")
		.filter({ hasText: "Edit repos" });
	// Give a late tooltip its chance to show: past any hover delay, then a
	// frame drawn.
	await page.clock.fastForward(1000);
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => done(null))),
	);
	await expect(tip).toHaveCount(0);
});

test("a refused view save says why and puts the last saved view back", async ({
	page,
	workdir,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/status of 400/);
	await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await page.getByRole("button", { name: "Edit repos" }).click();
	const dialog = page.getByRole("dialog", { name: "My PRs" });
	await dialog.getByRole("button", { name: "Remove acme/api" }).click();
	// The page takes it; GitHub's names can't start with a dash.
	await dialog.getByRole("combobox", { name: "Add a repo" }).fill("-acme/x");
	await dialog.getByRole("combobox", { name: "Add a repo" }).press("Enter");
	await dialog.getByRole("button", { name: "Save" }).click();
	const failed = page.getByTestId("view-save-failed");
	await expect(failed).toContainText("Not a repository: -acme/x");
	await expect(page.getByTestId("view-repo")).toHaveText(["acme/api"]);
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	await failed.getByRole("button", { name: "Dismiss" }).click();
	await expect(failed).toBeHidden();
});

test("a repo GitHub doesn't know is saved, and its chip says so with Retry; the other's rows stay", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await page.getByRole("button", { name: "Edit repos" }).click();
	const dialog = page.getByRole("dialog", { name: "My PRs" });
	const field = dialog.getByRole("combobox", { name: "Add a repo" });
	await field.fill("acme/nowhere");
	await field.press("Enter");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toBeHidden();
	const typo = page
		.getByTestId("view-repo")
		.filter({ hasText: "acme/nowhere" });
	await expect(typo).toHaveAttribute("data-state", "failed");
	await expect(
		typo.getByRole("img", { name: "acme/nowhere: Not found on GitHub" }),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Retry acme/nowhere" }),
	).toBeVisible();
	await expect(page.getByTestId("view-save-failed")).toHaveCount(0);
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	// Never read: every section's count says so; no section says none.
	await expect(
		section(page, "Reviewing").getByRole("img", {
			name: "Without acme/nowhere: Not found on GitHub",
		}),
	).toBeVisible();
	await expect(page.getByTestId("section-none")).toHaveCount(0);
	// At 360px, with an unread repo and one a held save is adding.
	await page.setViewportSize({ width: 360, height: 780 });
	await expectNoPageOverflow(page);
	let answer: () => void = () => {};
	const putHeld = new Promise<void>((r) => {
		answer = r;
	});
	await page.route("**/api/home/view", async (route) => {
		if (route.request().method() === "PUT") await putHeld;
		await route.continue();
	});
	// Its read, started as it's picked, held too: answered first, Save
	// would show its rows at once (ready), never the wait.
	const read = `home:${OWNER_REPO}` as const;
	made.editScenario((s) => {
		s.hold = [read];
	});
	await page.getByRole("button", { name: "Edit repos" }).click();
	await field.fill(OWNER_REPO);
	await field.press("Enter");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toBeHidden();
	const adding = page.getByTestId("view-repo").filter({ hasText: OWNER_REPO });
	await expect(adding).toHaveAttribute("data-state", "saving");
	await expect(
		section(page, "Mine").getByRole("img", {
			name: `Waiting for the save: ${OWNER_REPO}`,
		}),
	).toBeVisible();
	await expectNoPageOverflow(page);
	answer();
	await expect(adding).toHaveAttribute("data-state", "loading");
	release(made.scenarioPath, read);
	await expect(adding).toHaveAttribute("data-state", "ready");
});

test("one repo's read held: the other's rows show, the held one and the sections spin, no counts; released, its rows and the counts come", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const made = await setup(workdir, pr, { widgetInView: true });
	const held = `home:${OWNER_REPO}` as const;
	made.editScenario((s) => {
		s.hold = [held];
	});
	const crb = await startCrb();
	await page.goto(home(crb.url));
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	await expect(page.getByRole("status", { name: "Loading" })).toBeVisible();
	const widget = page.getByTestId("view-repo").filter({ hasText: OWNER_REPO });
	await expect(widget).toHaveAttribute("data-state", "loading");
	await expect(
		widget.getByRole("img", { name: `Loading ${OWNER_REPO}` }),
	).toBeVisible();
	for (const name of ["Mine", "Reviewing", "Up for grabs", "Other open"]) {
		const s = section(page, name);
		await expect(s.getByRole("img", { name: "Loading" })).toBeVisible();
		await expect(s.getByRole("heading")).not.toHaveText(/\d/);
		await expect(s.getByTestId("row-skeleton").first()).toBeVisible();
	}
	await expect(page.getByText("Add widget cache")).toHaveCount(0);
	await expectNoPageOverflow(page);
	release(made.scenarioPath, held);
	await expect(page.getByText("Add widget cache")).toBeVisible();
	await expect(page.getByRole("status", { name: "Loading" })).toBeHidden();
	await expect(page.getByTestId("row-skeleton")).toHaveCount(0);
	await expect(section(page, "Reviewing").getByRole("heading")).toHaveText(
		/Reviewing\s*2/,
	);
	await expect(section(page, "Other open").getByRole("heading")).toHaveText(
		/Other open\s*1/,
	);
});

test("a repo's first read shows its rows as batches land, newest first: the chip spins and nothing counts until the last (CAR-290)", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const made = await setup(workdir, pr);
	// 6 PRs + 15 older ones: a first batch of the 10 newest, then the rest.
	const older = Array.from({ length: 15 }, (_, i) => 101 + i);
	const held = "homePr:115" as const;
	made.editScenario((s) => {
		s.repos?.["acme/api"]?.prs.push(
			...older.map((n) =>
				homePr({
					repo: "acme/api",
					number: n,
					title: `Older change ${n}`,
					author: VIEWER,
					// Someone else's turn: they stay in Mine (CAR-47).
					requested: ["bob"],
					updatedAt: iso(60 * 24 + n),
				}),
			),
		);
		s.hold = [held];
	});
	const crb = await startCrb();
	await page.goto(home(crb.url));
	const chip = page.getByTestId("view-repo").filter({ hasText: "acme/api" });
	const first = rowOf(page, "Snooze PRs from the inbox");
	// The first batch is in: the newest rows show, while more are coming.
	await expect(first).toBeVisible();
	await expect(rowOf(page, "Older change 101")).toBeVisible();
	const top = (await first.boundingBox())?.y;
	await expectLoadingThen({
		loading: chip.getByRole("img", { name: "Loading acme/api" }),
		empty: [
			page.getByTestId("section-none"),
			...["Mine", "Reviewing", "Up for grabs", "Other open"].map((name) =>
				section(page, name).getByRole("heading").filter({ hasText: /\d/ }),
			),
		],
		release: () => release(made.scenarioPath, held),
		result: rowOf(page, "Older change 115"),
	});
	await expect(chip).toHaveAttribute("data-state", "ready");
	await expect(page.getByRole("status", { name: "Loading" })).toBeHidden();
	await expect(page.getByTestId("row-skeleton")).toHaveCount(0);
	await expect(section(page, "Mine").getByRole("heading")).toHaveText(
		/Mine\s*16/,
	);
	// The rows shown first stayed put: the rest came in below them.
	expect((await first.boundingBox())?.y).toBe(top);
	await expectNoPageOverflow(page);
});

test("a snooze moves the row behind its footer, Wake up brings it back, and activity wakes it", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	const grabs = section(page, "Up for grabs");
	const title = "Snapshot reviews of a working tree";
	let dialog = await rowAction(page, rowOf(grabs, title), "Snooze");
	await dialog.getByRole("button", { name: /Tomorrow/ }).click();
	const foot = grabs.getByRole("button", { name: "1 snoozed" });
	await expect(foot).toBeVisible();
	await expect(grabs.getByTestId("home-row")).toHaveCount(0);
	await foot.click();
	await expect(foot).toHaveAttribute("aria-expanded", "true");
	const hidden = grabs.getByTestId("home-row-hidden");
	await expect(
		hidden.getByRole("img", { name: /^Snoozed until .*activity$/ }),
	).toBeVisible();
	await rowAction(page, hidden, "Wake up");
	await expect(grabs.getByTestId("home-row")).toHaveCount(1);
	await expect(foot).toBeHidden();

	// Snoozed again (waking on activity, the default), then the PR moves.
	dialog = await rowAction(page, rowOf(grabs, title), "Snooze");
	await dialog.getByRole("button", { name: /Next Monday/ }).click();
	await expect(foot).toBeVisible();
	bumpHomePr(
		made.scenarioPath,
		"acme/api",
		3,
		new Date().toISOString(),
		"alice",
	);
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(grabs.getByTestId("home-row")).toHaveCount(1);
	await expect(
		grabs.getByRole("img", { name: "Woke: activity" }),
	).toBeVisible();
});

test("Your turn holds the PR the viewer must act on; avatars name who holds each row", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	const made = await setup(workdir, pr);
	made.editScenario((s) => {
		s.repos?.["acme/api"]?.prs.push(
			homePr({
				repo: "acme/api",
				number: 8,
				title: "Retry flaky uploads",
				author: "alice",
				requested: [VIEWER],
				requestEvents: [{ who: VIEWER, by: "alice", at: iso(30) }],
				updatedAt: iso(30),
			}),
		);
	});
	const crb = await startCrb();
	await goHome(page, crb.url);
	// Your turn comes first, and holds the PR asked of the viewer.
	await expect(page.getByRole("region").first()).toHaveAccessibleName(
		/^Your turn/,
	);
	const turn = section(page, "Your turn");
	const row = rowOf(turn, "Retry flaky uploads");
	await expect(turn.getByTestId("home-row")).toHaveCount(1);
	// Its author before the title (CAR-453).
	await expect(
		row.getByRole("img", { name: "Authored by alice" }),
	).toBeVisible();
	const me = row.getByRole("img", {
		name: `${VIEWER}: review requested by alice`,
	});
	await expect(me).toBeVisible();
	await expect(me.getByTestId(`avatar-${VIEWER}`)).toHaveAttribute(
		"data-me",
		"true",
	);
	// Who and why in the tooltip, on a tap or hover; since when too.
	if (isMobile) await me.tap();
	else await me.hover();
	await expect(page.locator("[role=tooltip]:not([hidden])")).toContainText(
		new RegExp(`^${VIEWER} · review requested by alice · \\d+ minutes ago`),
	);
	// Every open row names its holders: Mine's is bob's, asked by the
	// viewer; a closed row names none.
	const mine = rowOf(section(page, "Mine"), "Snooze PRs from the inbox");
	await expect(
		mine.getByRole("img", { name: `bob: review requested by ${VIEWER}` }),
	).toBeVisible();
	await expect(
		rowOf(section(page, "Reviewing"), "Rate-limit").getByRole("img", {
			name: `alice: ${VIEWER} commented`,
		}),
	).toBeVisible();
	await expect(
		rowOf(section(page, "Recently closed"), "Ignore whitespace").getByTestId(
			"holders",
		),
	).toHaveCount(0);
	// On a phone the holders are one target, 40px at least, and stay on the
	// row's second line, inside it.
	if (isMobile) {
		const target = await row.getByTestId("holders-target").boundingBox();
		expect(target?.height ?? 0).toBeGreaterThanOrEqual(40);
		expect(target?.width ?? 0).toBeGreaterThanOrEqual(40);
		const title = await row.getByRole("link").boundingBox();
		const avatars = await row.getByTestId("holders").boundingBox();
		const box = await row.boundingBox();
		expect(avatars?.y ?? 0).toBeGreaterThan(
			(title?.y ?? 0) + (title?.height ?? 0) - 1,
		);
		expect((avatars?.x ?? 0) + (avatars?.width ?? 0)).toBeLessThanOrEqual(
			(box?.x ?? 0) + (box?.width ?? 0),
		);
	}
	await expectNoPageOverflow(page);
	// A note still shows on the row.
	const other = section(page, "Other open");
	const dialog = await rowAction(page, rowOf(other, "Migrate alerts"), "Note");
	await dialog.getByRole("textbox").fill("awaiting Tomer's decision");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(
		rowOf(other, "Migrate alerts").getByRole("img", {
			name: "Note: awaiting Tomer's decision",
		}),
	).toBeVisible();
	// Waiting on is gone.
	await expect(page.getByRole("button", { name: "Waiting on" })).toHaveCount(0);
});

/** The hand-off writes the fake gh took (REST requested_reviewers), in order. */
const requestWrites = (made: Pr) =>
	(JSON.parse(readFileSync(made.scenarioPath, "utf8")) as Scenario)
		.requestWrites ?? [];

/** widget#7 asked of the viewer, bob and carol (by alice): the viewer's turn. */
function askViewer(made: Pr, asked = [VIEWER, "bob", "carol"]) {
	made.editScenario((s) => {
		const widget = s.repos?.[OWNER_REPO]?.prs[0];
		if (!widget) throw new Error("no widget PR on Home");
		Object.assign(
			widget,
			homePr({
				repo: OWNER_REPO,
				number: PR_NUMBER,
				title: widget.title,
				author: "alice",
				requested: asked,
				requestEvents: asked.map((who) => ({ who, by: "alice", at: iso(30) })),
				head: widget.headRefOid,
				updatedAt: iso(30),
			}),
		);
	});
}

test("the verdict card's Next line hands the PR to the author; Home shows it in their set", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const made = await setup(workdir, pr, { widgetInView: true });
	askViewer(made);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await expect(
		rowOf(section(page, "Your turn"), "Add widget cache"),
	).toBeVisible();
	await page.goto(reviewPage(crb.url, "verdict"));
	const card = page.getByTestId("verdict-card-tab");
	const line = card.getByRole("group", { name: "Next" });
	// The author locked (the review hands it to them), bob and carol kept,
	// the viewer off.
	await expect(
		line.getByRole("img", { name: "alice: Your review hands the PR to them" }),
	).toBeVisible();
	await expect(line.getByRole("button", { name: /^Remove / })).toHaveCount(2);
	await expect(line.getByText(VIEWER, { exact: true })).toHaveCount(0);
	const removeCarol = line.getByRole("button", { name: "Remove carol" });
	if (isMobile) {
		// 40px taps: each chip's remove, and Add.
		for (const b of [
			removeCarol,
			line.getByRole("button", { name: "Add someone" }),
		]) {
			const box = await b.boundingBox();
			expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
			expect(box?.width ?? 0).toBeGreaterThanOrEqual(40);
		}
		await expectNoPageOverflow(page);
	}
	await removeCarol.click();
	await card.getByRole("button", { name: "Approve", exact: true }).click();
	await expect(card.getByTestId("your-verdict")).toContainText("You approved");
	// One write: carol's request withdrawn; bob kept, the author never written.
	await expect
		.poll(() => requestWrites(made))
		.toEqual([
			{
				method: "DELETE",
				number: PR_NUMBER,
				reviewers: ["carol"],
				team_reviewers: [],
			},
		]);
	await goHome(page, crb.url);
	const row = rowOf(section(page, "Reviewing"), "Add widget cache");
	await expect(
		row.getByRole("img", { name: `alice: approved by ${VIEWER}` }),
	).toBeVisible();
	await expect(row.getByRole("img", { name: /^bob: / })).toBeVisible();
	await expect(row.getByRole("img", { name: /^carol: / })).toHaveCount(0);
	await expect(
		rowOf(section(page, "Your turn"), "Add widget cache"),
	).toHaveCount(0);
});

test("a refused hand-off write leaves the verdict posted, with a notice saying why", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr, { widgetInView: true });
	askViewer(made);
	made.editScenario((s) => {
		s.failNext = {
			op: "requested_reviewers",
			status: 403,
			message: "Must have admin rights to Repository.",
		};
	});
	const crb = await startCrb();
	await page.goto(reviewPage(crb.url, "verdict"));
	const card = page.getByTestId("verdict-card-tab");
	const line = card.getByRole("group", { name: "Next" });
	await line.getByRole("button", { name: "Remove carol" }).click();
	await card.getByRole("button", { name: "Approve", exact: true }).click();
	await expect(card.getByTestId("verdict-handoff-failed")).toHaveText(
		"Posted; not handed on: Must have admin rights to Repository.",
	);
	await expect(card.getByTestId("your-verdict")).toContainText("You approved");
	await expect(page.getByTestId("refused-write")).toHaveCount(0);
	// The one write tried: carol's withdrawal, refused; she's still asked.
	expect(requestWrites(made)).toEqual([
		{
			method: "DELETE",
			number: PR_NUMBER,
			reviewers: ["carol"],
			team_reviewers: [],
		},
	]);
});

/** Opens Pass to… on `row`, then its people picker. */
async function openPicker(page: Page, row: Locator) {
	const dialog = await rowAction(page, row, "Pass to…");
	await dialog.getByRole("button", { name: "Add someone" }).click();
	return {
		dialog,
		field: dialog.getByRole("combobox", { name: "Someone else" }),
	};
}

test("Pass to… suggests people as you type: the viewer's orgs and repos' people, then GitHub's", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const made = await setup(workdir, pr);
	made.editScenario((s) => {
		s.orgMembers = { acme: [VIEWER, "alicia", "malik"] };
		s.githubUsers = ["alibaba-dev", "alice", { login: "alien-org", org: true }];
	});
	const crb = await startCrb();
	await goHome(page, crb.url);
	const other = section(page, "Other open");
	const { dialog, field } = await openPicker(
		page,
		rowOf(other, "Migrate alerts table"),
	);
	await field.pressSequentially("ali");
	// alice authors the view's PRs, alicia and malik are in the viewer's
	// org: theirs first, starting with the text first; then GitHub's, never
	// an org.
	await expect(
		page.getByRole("group", { name: "People" }).getByRole("option"),
	).toHaveText(["alice", "alicia", "malik"]);
	await expect(
		page.getByRole("group", { name: "GitHub" }).getByRole("option"),
	).toHaveText(["alibaba-dev"]);
	await expectNoPageOverflow(page);
	await page.getByRole("option", { name: "alibaba-dev" }).click();
	await expect(
		dialog
			.getByRole("group", { name: "Next" })
			.getByRole("button", { name: "Remove alibaba-dev" }),
	).toBeVisible();
});

test("with Pass to…'s suggestions open, one click (a tap) on a person takes it; the list moves neither the line nor Send", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	// Tall enough that a mouse's list opens under the input.
	if (!isMobile) await page.setViewportSize({ width: 1280, height: 1000 });
	const made = await setup(workdir, pr);
	made.editScenario((s) => {
		s.orgMembers = { acme: [VIEWER, "alicia", "malik"] };
	});
	const crb = await startCrb();
	await goHome(page, crb.url);
	const other = section(page, "Other open");
	const { dialog, field } = await openPicker(
		page,
		rowOf(other, "Migrate alerts table"),
	);
	const line = dialog.getByRole("group", { name: "Next" });
	const send = dialog.getByRole("button", { name: "Pass" });
	const bob = line.getByRole("button", { name: "Remove bob" });
	const before = [await bob.boundingBox(), await send.boundingBox()];
	await field.pressSequentially("ali");
	await expect(
		page.getByRole("group", { name: "People" }).getByRole("option"),
	).toHaveText(["alice", "alicia", "malik"]);
	expect([await bob.boundingBox(), await send.boundingBox()]).toEqual(before);
	const alicia = page.getByRole("option", { name: "alicia" });
	if (isMobile) await alicia.tap();
	else await alicia.click();
	await expect(
		line.getByRole("button", { name: "Remove alicia" }),
	).toBeVisible();
	await expect(field).toHaveCount(0);
});

test("on a short window Pass to…'s suggestions stay inside it, and inside the phone's sheet", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (!isMobile) await page.setViewportSize({ width: 1280, height: 600 });
	const made = await setup(workdir, pr);
	made.editScenario((s) => {
		s.orgMembers = {
			acme: [VIEWER, ...Array.from({ length: 12 }, (_, i) => `ali${i}`)],
		};
	});
	const crb = await startCrb();
	await goHome(page, crb.url);
	const other = section(page, "Other open");
	const { field } = await openPicker(
		page,
		rowOf(other, "Migrate alerts table"),
	);
	await field.pressSequentially("ali");
	const list = page.getByRole("listbox", { name: "Suggestions" });
	await expect(list.getByRole("option").first()).toBeVisible();
	// Inside the window, and on a phone inside its sheet (a modal dialog
	// that scrolls: anything above its top could never be reached).
	const box = await list.evaluate((el) => {
		const r = (el.parentElement as HTMLElement).getBoundingClientRect();
		const sheet = el.closest("dialog")?.getBoundingClientRect();
		return {
			top: r.top,
			bottom: r.bottom,
			height: window.innerHeight,
			sheetTop: sheet?.top ?? 0,
		};
	});
	expect(box.top).toBeGreaterThanOrEqual(isMobile ? box.sheetTop : 0);
	if (!isMobile) expect(box.bottom).toBeLessThanOrEqual(box.height);
	// Every suggestion can be reached and tapped: the first and the last.
	for (const option of [
		list.getByRole("option").first(),
		list.getByRole("option").last(),
	]) {
		await option.scrollIntoViewIfNeeded();
		await expect(option).toBeInViewport();
		const hit = await option.evaluate((el) => {
			const r = el.getBoundingClientRect();
			const at = document.elementFromPoint(
				r.left + r.width / 2,
				r.top + r.height / 2,
			);
			return !!at && el.contains(at);
		});
		expect(hit).toBe(true);
	}
});

test("Pass to… from Home moves the PR out of Your turn and names the new holder", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const made = await setup(workdir, pr);
	made.editScenario((s) => {
		s.repos?.["acme/api"]?.prs.push(
			homePr({
				repo: "acme/api",
				number: 8,
				title: "Retry flaky uploads",
				author: "alice",
				requested: [VIEWER],
				requestEvents: [{ who: VIEWER, by: "alice", at: iso(30) }],
				updatedAt: iso(30),
			}),
		);
	});
	const crb = await startCrb();
	await goHome(page, crb.url);
	const turn = section(page, "Your turn");
	const dialog = await rowAction(
		page,
		rowOf(turn, "Retry flaky uploads"),
		"Pass to…",
	);
	const line = dialog.getByRole("group", { name: "Next" });
	const send = dialog.getByRole("button", { name: "Pass" });
	// Only the viewer held it: an empty line (the author offered greyed,
	// only a review hands back to them), Send off.
	await expect(
		line.getByRole("img", { name: "alice: Hand back with a review" }),
	).toBeVisible();
	await expect(send).toHaveAttribute("aria-disabled", "true");
	if (isMobile) {
		expect((await send.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(40);
		await expectNoPageOverflow(page);
	}
	await line.getByRole("button", { name: "Add someone" }).click();
	await dialog
		.getByRole("combobox", { name: "Someone else" })
		.pressSequentially("carol");
	await page.keyboard.press("Enter");
	await send.click();
	await expect(dialog).toBeHidden();
	await expect(rowOf(turn, "Retry flaky uploads")).toHaveCount(0);
	await expect(
		rowOf(page, "Retry flaky uploads").getByRole("img", {
			name: `carol: review requested by ${VIEWER}`,
		}),
	).toBeVisible();
	// carol asked first, then the viewer's own request withdrawn.
	expect(requestWrites(made)).toEqual([
		{ method: "POST", number: 8, reviewers: ["carol"], team_reviewers: [] },
		{ method: "DELETE", number: 8, reviewers: [VIEWER], team_reviewers: [] },
	]);
});

test("a row's avatars wear a halo that moves nothing and covers no neighbour", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	// widget#7: three hold its turn (alice, bob, carol), none the viewer.
	const made = await setup(workdir, pr, { widgetInView: true });
	// api#8: the viewer holds it, and bob beside them.
	made.editScenario((s) => {
		s.repos?.["acme/api"]?.prs.push(
			homePr({
				repo: "acme/api",
				number: 8,
				title: "Retry flaky uploads",
				author: "alice",
				requested: [VIEWER, "bob"],
				requestEvents: [
					{ who: VIEWER, by: "alice", at: iso(30) },
					{ who: "bob", by: "alice", at: iso(30) },
				],
				updatedAt: iso(30),
			}),
		);
	});
	const crb = await startCrb();
	await goHome(page, crb.url);
	const row = rowOf(page, "Add widget cache");
	await expect(row.getByTestId("holders")).toBeVisible();
	// A stack: three frames, none touching another or a neighbour.
	expect(await expectHalos(row.getByTestId("holders"))).toBe(3);
	// The viewer first, ringed in accent, their flourishes outside that ring;
	// bob's, right after, in his own square, clear of it.
	const mine = rowOf(section(page, "Your turn"), "Retry flaky uploads");
	const holders = mine.getByTestId("holders");
	await expect(holders.getByTestId(`avatar-${VIEWER}`)).toHaveAttribute(
		"data-me",
		"true",
	);
	await expect(holders.getByTestId("avatar-bob")).toBeVisible();
	await expect(holders.getByTestId("avatar-halo")).toHaveCount(2);
	// Nothing on the viewer's ring (expectHalos inflates their avatar by
	// it), nor on the author's avatar on the same row.
	await expectHalos(mine);
	await expectNoPageOverflow(page);
	// Pass to…: the line's chips stay plain.
	const dialog = await rowAction(page, mine, "Pass to…");
	const chip = dialog
		.getByRole("group", { name: "Next" })
		.getByTestId("next-bob");
	await expect(chip).toBeVisible();
	await expect(chip.getByTestId("avatar-halo")).toHaveCount(0);
});

test("Pass to… from the review header", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const made = await setup(workdir, pr, { widgetInView: true });
	askViewer(made);
	const crb = await startCrb();
	await page.goto(reviewPage(crb.url, "files"));
	const holders = page.getByTestId("review-holders");
	await expect(
		holders.getByRole("img", {
			name: new RegExp(`${VIEWER}: review requested by alice`),
		}),
	).toBeVisible();
	// The attention set (CAR-407): flourishes on every holder, never a mark on
	// a face (the viewer's outside their accent ring).
	await expect(holders.getByTestId(`avatar-${VIEWER}`)).toHaveAttribute(
		"data-me",
		"true",
	);
	await expectHalos(holders);
	await holders.getByRole("button", { name: "Pass to…" }).click();
	const dialog = page.getByRole("dialog", { name: "Pass to…" });
	const line = dialog.getByRole("group", { name: "Next" });
	// The set but the viewer: bob and carol; the author greyed.
	await expect(line.getByRole("button", { name: /^Remove / })).toHaveCount(2);
	await expect(
		line.getByRole("img", { name: "alice: Hand back with a review" }),
	).toBeVisible();
	await expectNoPageOverflow(page);
	await dialog.getByRole("button", { name: "Pass" }).click();
	await expect(dialog).toBeHidden();
	// The viewer's own request withdrawn; bob and carol kept as they were.
	await expect
		.poll(() => requestWrites(made))
		.toEqual([
			{
				method: "DELETE",
				number: PR_NUMBER,
				reviewers: [VIEWER],
				team_reviewers: [],
			},
		]);
	await expect(
		holders.getByRole("img", { name: /bob: review requested by alice/ }),
	).toBeVisible();
	await expect(
		holders.getByRole("img", { name: new RegExp(`${VIEWER}: `) }),
	).toHaveCount(0);
	await goHome(page, crb.url);
	await expect(
		rowOf(section(page, "Your turn"), "Add widget cache"),
	).toHaveCount(0);
});

test("the review header's turn shows from Home's old details at once, then the fresh turn once its read lands (CAR-463)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr, { widgetInView: true });
	askViewer(made);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await expect(rowOf(page, "Add widget cache")).toBeVisible();
	// Its details read is held from here on: nothing reads the new turn
	// before the review page asks.
	made.editScenario((s) => {
		s.hold = [`homePr:${PR_NUMBER}`];
	});
	// Home read widget#7 (the viewer asked) a while ago, past the details'
	// max age; GitHub now asks only bob and carol.
	await expect
		.poll(() =>
			crb.homeAge(OWNER_REPO, staleDetailsMs(60) + 60_000, [PR_NUMBER]),
		)
		.toBe(1);
	askViewer(made, ["bob", "carol"]);
	await page.goto(reviewPage(crb.url, "files"));
	const holders = page.getByTestId("review-holders");
	const viewerHolds = holders.getByRole("img", {
		name: new RegExp(`${VIEWER}: review requested by alice`),
	});
	// The old turn, without waiting for the held read.
	await expect(viewerHolds).toBeVisible();
	await expect(
		holders.getByRole("status", { name: "Loading who has the turn" }),
	).toHaveCount(0);
	// Pass to… never pre-fills from the old set: it waits for the fresh one.
	const pass = holders.getByRole("button", { name: "Pass to…" });
	await expect(pass).toHaveAttribute("aria-disabled", "true");
	release(made.scenarioPath, `homePr:${PR_NUMBER}`);
	// Corrected in the same view once the read lands.
	await expect(viewerHolds).toHaveCount(0);
	await expect(
		holders.getByRole("img", { name: /bob: review requested by alice/ }),
	).toBeVisible();
	await expect(pass).not.toHaveAttribute("aria-disabled");
});

test("Request changes hands the header's turn to the author by itself: the old turn waits as old until GitHub is read, Home agrees (CAR-644)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr, { widgetInView: true });
	askViewer(made, [VIEWER]);
	const crb = await startCrb();
	// Home reads the PR: the viewer's turn, cached.
	await goHome(page, crb.url);
	await expect(
		rowOf(section(page, "Your turn"), "Add widget cache"),
	).toBeVisible();
	await page.goto(reviewPage(crb.url, "verdict"));
	const holders = page.getByTestId("review-holders");
	const viewerHolds = holders.getByRole("img", {
		name: new RegExp(`${VIEWER}: review requested by alice`),
	});
	const pass = holders.getByRole("button", { name: "Pass to…" });
	await expect(viewerHolds).toBeVisible();
	await expect(pass).not.toHaveAttribute("aria-disabled");
	const card = page.getByTestId("verdict-card-tab");
	await expect(card.getByRole("group", { name: "Next" })).toBeVisible();
	made.editScenario((s) => {
		s.hold = [`homePr:${PR_NUMBER}`];
	});
	await card.getByRole("checkbox", { name: "Include a message" }).check();
	await card
		.getByRole("textbox", { name: "Message" })
		.fill("Please split this");
	await card
		.getByRole("button", { name: "Request changes", exact: true })
		.click();
	// Answered without waiting for the held read; the old turn shows as old.
	await expect(card.getByTestId("your-verdict")).toContainText(
		"You requested changes",
	);
	await expect(pass).toHaveAttribute("aria-busy", "true");
	await expect(viewerHolds).toBeVisible();
	release(made.scenarioPath, `homePr:${PR_NUMBER}`);
	await expect(
		holders.getByRole("img", {
			name: new RegExp(`alice: changes requested by ${VIEWER}`),
		}),
	).toBeVisible();
	await expect(viewerHolds).toHaveCount(0);
	await expect(pass).not.toHaveAttribute("aria-disabled");
	// The review itself passed the turn: no request was written.
	expect(requestWrites(made)).toEqual([]);
	await goHome(page, crb.url);
	await expect(
		rowOf(section(page, "Reviewing"), "Add widget cache").getByRole("img", {
			name: `alice: changes requested by ${VIEWER}`,
		}),
	).toBeVisible();
});

test("Home opened right after a verdict, GitHub still listing the reviewer: the row refreshes, never 'Not refreshed', and moves by itself once GitHub drops them (CAR-644)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr, { widgetInView: true });
	askViewer(made, [VIEWER]);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await page.goto(reviewPage(crb.url, "verdict"));
	const card = page.getByTestId("verdict-card-tab");
	await expect(card.getByRole("group", { name: "Next" })).toBeVisible();
	const op = `homePr:${PR_NUMBER}` as const;
	made.editScenario((s) => {
		s.hold = [op];
		// GitHub drops the reviewer's request only when the test says.
		s.dropRequestOnComment = 99;
	});
	const reads = () =>
		made
			.ghLog()
			.split("\n")
			.filter((l) => l.includes(`p${PR_NUMBER}: pullRequest(`)).length;
	const before = reads();
	await card.getByRole("button", { name: "Approve", exact: true }).click();
	await expect(card.getByTestId("your-verdict")).toContainText("You approved");
	// The header's read of the new turn is out, held; any other goes at once.
	await expect.poll(reads).toBe(before + 1);
	letThrough(made.scenarioPath, op);
	await goHome(page, crb.url);
	const row = page
		.getByTestId("home-row")
		.filter({ hasText: "Add widget cache" });
	await expect(row).toHaveAttribute("data-stale", "refreshing");
	await expect(row.getByTestId("row-unrefreshed")).toHaveCount(0);
	made.editScenario((s) => {
		const node = s.repos?.[OWNER_REPO]?.prs.find((p) => p.number === PR_NUMBER);
		if (!node) throw new Error("no widget PR on Home");
		node.reviewRequests.nodes = [];
		s.requestDrops = [];
	});
	release(made.scenarioPath, op);
	// No reload, no Refresh.
	await expect(
		rowOf(section(page, "Reviewing"), "Add widget cache"),
	).toBeVisible();
	await expect(row).not.toHaveAttribute("data-stale");
	await expect(
		rowOf(section(page, "Your turn"), "Add widget cache"),
	).toHaveCount(0);
});

test("the review header's turn with nothing cached: a spinner until GitHub answers, never a turn (CAR-463)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr, { widgetInView: true });
	askViewer(made);
	made.editScenario((s) => {
		s.hold = [`homePr:${PR_NUMBER}`];
	});
	const crb = await startCrb();
	await page.goto(reviewPage(crb.url, "files"));
	const holders = page.getByTestId("review-holders");
	await expectLoadingThen({
		loading: holders.getByRole("status", { name: "Loading who has the turn" }),
		empty: [holders.getByRole("img", { name: /: / })],
		release: () => release(made.scenarioPath, `homePr:${PR_NUMBER}`),
		result: holders.getByRole("img", {
			name: new RegExp(`${VIEWER}: review requested by alice`),
		}),
	});
});

test("a note sits under the title on one line; hover or a tap shows all of it", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	const other = section(page, "Other open");
	const title = "Migrate alerts table";
	const note = [
		"Waiting for the alerts team to sign off on the migration window before this goes anywhere",
		"then rerun the backfill",
		"and tell Tomer",
	].join("\n");
	const dialog = await rowAction(page, rowOf(other, title), "Note");
	await dialog.getByRole("textbox").fill(note);
	await dialog.getByRole("button", { name: "Save" }).click();
	const row = rowOf(other, title);
	const shown = row.getByTestId("row-note");
	await expect(shown).toBeVisible();
	const link = row.getByRole("link", { name: new RegExp(title) });
	const t = await link.boundingBox();
	const n = await shown.boundingBox();
	// Under the title, not beside it.
	expect(n?.y ?? 0).toBeGreaterThanOrEqual((t?.y ?? 0) + (t?.height ?? 0) - 1);
	// One line: as tall as a line of its text, cut with an ellipsis.
	const line = await shown.evaluate((el) =>
		Number.parseFloat(getComputedStyle(el).lineHeight),
	);
	expect(n?.height ?? 0).toBeLessThanOrEqual(line + 4);
	expect(
		await shown.evaluate((el) => {
			const text = el.querySelector("[data-note-text]") as HTMLElement;
			return (
				getComputedStyle(text).textOverflow === "ellipsis" &&
				text.scrollWidth > text.clientWidth
			);
		}),
	).toBe(true);
	// The whole note, its lines kept: on hover with a mouse, on a tap on touch.
	const sign = shown.getByRole("img", { name: /^Note: / });
	if (isMobile) await sign.tap();
	else await sign.hover();
	const tip = page
		.locator("[role=tooltip]:not([hidden])")
		.filter({ hasText: /^Note: / });
	await expect(tip).toBeVisible();
	await expect(tip).toContainText("and tell Tomer");
	expect(await tip.innerText()).toBe(`Note: ${note}`);
	await expectNoPageOverflow(page);
});

/**
 * Holds Home's reads (the view and every repo's rows) in the page until
 * `release`, each answered then by the server with `edit` applied to a
 * repo's rows. The server answers a plain re-read from its own cache inside
 * refresh.minutes, without asking gh: a fake gh `hold` would never catch it.
 */
async function holdHomeReads(page: Page, edit: (title: string) => string) {
	let release = () => {};
	const gate = new Promise<void>((r) => {
		release = r;
	});
	let seen = 0;
	let asked = () => {};
	const firstAsk = new Promise<void>((r) => {
		asked = r;
	});
	const pattern = /\/api\/home(\/repos\/[^/]+\/[^/?]+)?(\?.*)?$/;
	const handler = async (route: Route) => {
		seen++;
		asked();
		await gate;
		// A read the page dropped meanwhile has nobody to answer.
		try {
			const answer = await route.fetch();
			const body = await answer.json();
			if (Array.isArray(body.rows)) {
				for (const row of body.rows) row.title = edit(row.title);
			}
			await route.fulfill({ response: answer, json: body });
		} catch {
			// Dropped: nothing to do.
		}
	};
	await page.route(pattern, handler);
	return {
		asked: firstAsk,
		seen: () => seen,
		release: async () => {
			await page.unroute(pattern, handler);
			release();
		},
	};
}

test("back on Home from a PR, its rows show at once while they refresh, by Back and by the Home link", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startCrb();
	await goHome(page, crb.url);
	const mine = section(page, "Mine");
	const loading = page.getByRole("status", { name: "Loading" });
	// A section's own spinner (the busy slot's says "Loading…").
	const skeletons = page.getByRole("img", { name: "Loading", exact: true });
	const openWidget = async () => {
		await expect(loading).toBeHidden();
		await page.getByRole("link", { name: /Add widget cache/ }).click();
		await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}$/);
		await expect(
			page.getByRole("link", { name: "Files changed" }),
		).toBeVisible();
	};
	const backHome = async (
		go: () => Promise<unknown>,
		was: string,
		now: string,
	) => {
		const reads = await holdHomeReads(page, (t) =>
			t.replace("Snooze PRs", now),
		);
		await go();
		await expect(page).toHaveURL(home(crb.url));
		// The last visit's rows, at once, while their re-reads are held:
		// the busy spinner, no section waiting.
		await expect(mine.getByText(was)).toBeVisible();
		await expect(loading).toBeVisible();
		await reads.asked;
		await expect(skeletons).toHaveCount(0);
		await expect(mine.getByText(was)).toBeVisible();
		await reads.release();
		// The re-read's answer, in place.
		await expect(mine.getByText(now)).toBeVisible();
		await expect(loading).toBeHidden();
		expect(reads.seen()).toBeGreaterThan(0);
	};

	await openWidget();
	await backHome(() => page.goBack(), "Snooze PRs", "Snooze (v2) PRs");

	await openWidget();
	await backHome(
		() => page.getByRole("link", { name: "Home" }).first().click(),
		"Snooze (v2) PRs",
		"Snooze (v3) PRs",
	);

	// A reload starts from nothing: the sections wait, then the rows come.
	const reads = await holdHomeReads(page, (t) => t);
	await page.reload();
	await expect(
		mine.getByRole("img", { name: "Loading", exact: true }),
	).toBeVisible();
	await expect(mine.getByText("Snooze PRs")).toHaveCount(0);
	await reads.release();
	await expect(mine.getByText("Snooze PRs from the inbox")).toBeVisible();
});

test("a failed refresh shows the warning and keeps the rows", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	const made = await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	made.editScenario((s) => {
		s.rateLimited = true;
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	const status = page.getByTestId("refresh-status");
	await expect(
		status.getByRole("img", { name: /^Refresh failed: / }),
	).toBeVisible();
	await expect(status).toHaveClass(/text-warn/);
	await expect(
		page.getByRole("button", { name: "Retry acme/api" }),
	).toBeVisible();
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	await expect(page.getByText("Rate-limit gh polling per repo")).toBeVisible();
});

test("an open popover is on top of the rows after it", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "popovers are desktop's; touch uses the sheet");
	// Tall enough for the whole popover (elementFromPoint sees only the
	// viewport) under the filter row (CAR-453).
	await page.setViewportSize({ width: 1280, height: 900 });
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	await goHome(page, crb.url);
	// The first row of Reviewing has another row and more sections below it.
	const first = section(page, "Reviewing").getByTestId("home-row").first();
	const dialog = await rowAction(page, first, "Snooze");
	// Every control of it, across its whole area, is itself: nothing of the
	// rows below (their signs, ages, actions) paints over it or takes a click.
	const controls = await dialog.getByRole("button").all();
	controls.push(dialog.getByRole("switch"));
	expect(controls.length).toBeGreaterThanOrEqual(5);
	for (const control of controls) {
		const box = await control.boundingBox();
		if (!box) throw new Error("no box");
		const missed = await control.evaluate((el, b) => {
			const out: string[] = [];
			for (let i = 1; i < 10; i++) {
				for (const fy of [0.25, 0.5, 0.75]) {
					const x = b.x + (b.width * i) / 10;
					const y = b.y + b.height * fy;
					const hit = document.elementFromPoint(x, y);
					if (!el.contains(hit)) out.push(`${x},${y}: ${hit?.className}`);
				}
			}
			return out;
		}, box);
		expect(missed, (await control.textContent()) ?? "").toEqual([]);
	}
	await dialog.getByRole("button", { name: /In 3 days/ }).click();
	await expect(
		section(page, "Reviewing").getByRole("button", { name: "1 snoozed" }),
	).toBeVisible();
});

test("rows end at their age; the actions float over the row's end, clear of the age, on hover and focus", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	await goHome(page, crb.url);
	const r = rowOf(section(page, "Up for grabs"), "Snapshot reviews");
	const ageRight = async () => {
		const row = await r.boundingBox();
		const age = await r.locator("[data-col=updated] time").boundingBox();
		if (!row || !age) throw new Error("no box");
		return row.x + row.width - (age.x + age.width);
	};
	// Only the row's own padding (12px) after the age: no room kept for
	// the actions.
	const gap = await ageRight();
	expect(gap).toBeLessThanOrEqual(13);
	if (isMobile) {
		const more = r.getByRole("button", { name: /^Actions for #/ });
		const box = await more.boundingBox();
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
		expect(box?.width ?? 0).toBeGreaterThanOrEqual(40);
		return;
	}
	const snooze = r.getByRole("button", { name: "Snooze", exact: true });
	const bar = r.locator("[data-row-actions]");
	await page.mouse.move(0, 0);
	await expect(bar).toHaveCSS("opacity", "0");
	await r.hover();
	await expect(bar).toHaveCSS("opacity", "1");
	// Over the row, not beside it: the age hasn't moved.
	expect(await ageRight()).toBe(gap);
	// Inside its own row (never up under the sticky header) and clear of
	// the age, in columns (lg) and stacked.
	for (const width of [1280, 900]) {
		await page.setViewportSize({ width, height: 800 });
		await r.hover();
		await expect(bar).toHaveCSS("opacity", "1");
		const barBox = await bar.boundingBox();
		const rowBox = await r.boundingBox();
		const ageBox = await r.locator("[data-col=updated] time").boundingBox();
		if (!barBox || !rowBox || !ageBox) throw new Error("no box");
		expect(barBox.x + barBox.width, `${width}`).toBeLessThanOrEqual(
			rowBox.x + rowBox.width,
		);
		expect(barBox.y, `${width}`).toBeGreaterThanOrEqual(rowBox.y - 0.5);
		expect(barBox.y + barBox.height, `${width}`).toBeLessThanOrEqual(
			rowBox.y + rowBox.height + 0.5,
		);
		const overlaps =
			barBox.x < ageBox.x + ageBox.width &&
			ageBox.x < barBox.x + barBox.width &&
			barBox.y < ageBox.y + ageBox.height &&
			ageBox.y < barBox.y + barBox.height;
		expect(overlaps, `bar over the age at ${width}px`).toBe(false);
	}
	await page.setViewportSize({ width: 1280, height: 800 });
	// Keyboard: focus in the row shows it too.
	await page.mouse.move(0, 0);
	await r.getByRole("link").focus();
	await expect(bar).toHaveCSS("opacity", "1");
	// Past the row's focusable signs (the age's exact date), to the bar.
	for (
		let i = 0;
		i < 5 && !(await snooze.evaluate((el) => el === document.activeElement));
		i++
	) {
		await page.keyboard.press("Tab");
	}
	await expect(snooze).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("dialog", { name: "Snooze" })).toBeVisible();
});

test("with a coarse pointer and hover (a touch laptop) the bar's buttons are 40px and stay clear of the age", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "the bar shows only with hover");
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	await goHome(page, crb.url);
	// Chromium can't emulate a coarse pointer that also hovers (touch
	// emulation turns hover off): the page's own `(any-pointer: coarse)`
	// rules are switched on, as such a laptop matches them.
	const switched = await page.evaluate(() => {
		let n = 0;
		for (const sheet of document.styleSheets) {
			const walk = (rules: CSSRuleList) => {
				for (const rule of rules) {
					if (rule instanceof CSSMediaRule) {
						if (/any-pointer:\s*coarse/.test(rule.media.mediaText)) {
							rule.media.mediaText = "all";
							n++;
						}
						walk(rule.cssRules);
					} else if ("cssRules" in rule) {
						walk((rule as CSSGroupingRule).cssRules);
					}
				}
			};
			walk(sheet.cssRules);
		}
		return n;
	});
	expect(switched).toBeGreaterThan(0);
	const r = rowOf(section(page, "Up for grabs"), "Snapshot reviews");
	const bar = r.locator("[data-row-actions]");
	for (const width of [1280, 900]) {
		await page.setViewportSize({ width, height: 800 });
		await r.hover();
		await expect(bar).toHaveCSS("opacity", "1");
		for (const name of ["Snooze", "Note"]) {
			const box = await r
				.getByRole("button", { name, exact: true })
				.boundingBox();
			expect(box?.height ?? 0, `${name} at ${width}px`).toBeGreaterThanOrEqual(
				40,
			);
			expect(box?.width ?? 0, `${name} at ${width}px`).toBeGreaterThanOrEqual(
				40,
			);
		}
		const barBox = await bar.boundingBox();
		const rowBox = await r.boundingBox();
		const ageBox = await r.locator("[data-col=updated] time").boundingBox();
		if (!barBox || !rowBox || !ageBox) throw new Error("no box");
		expect(barBox.y, `${width}`).toBeGreaterThanOrEqual(rowBox.y - 0.5);
		expect(barBox.y + barBox.height, `${width}`).toBeLessThanOrEqual(
			rowBox.y + rowBox.height + 0.5,
		);
		const overlaps =
			barBox.x < ageBox.x + ageBox.width &&
			ageBox.x < barBox.x + barBox.width &&
			barBox.y < ageBox.y + ageBox.height &&
			ageBox.y < barBox.y + barBox.height;
		expect(overlaps, `bar over the age at ${width}px`).toBe(false);
	}
});

test("at 360px: no sideways scroll with the busiest rows, and 40px targets", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	await page.setViewportSize({ width: 360, height: 800 });
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	await goHome(page, crb.url);
	const reviewing = section(page, "Reviewing");
	const busy = rowOf(reviewing, "Add widget cache");
	await expect(
		busy.getByRole("img", { name: /lines? reviewed$/ }),
	).toBeVisible();
	// A hidden row with its badge and Wake up, revealed.
	const dialog = await rowAction(
		page,
		rowOf(reviewing, "Rate-limit gh polling"),
		"Snooze",
	);
	await dialog.getByRole("button", { name: /Next Monday/ }).click();
	await reviewing.getByRole("button", { name: "1 snoozed" }).click();
	// Wake up is a row action: in the bar (hover), or the ⋯ sheet (touch).
	await expect(
		reviewing
			.getByTestId("home-row-hidden")
			.getByRole("button", { name: isMobile ? /^Actions for #/ : "Wake up" }),
	).toBeAttached();
	const widths = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		client: document.documentElement.clientWidth,
	}));
	expect(widths.scroll).toBeLessThanOrEqual(widths.client);
	expect(await cutTitles(page)).toEqual([]);
	// Stacked rows: no column header.
	await expect(page.getByTestId("home-columns")).toBeHidden();
	// Every row's second line keeps its parts inside it: with justify-end,
	// a line that can't wrap spills out to the left, unseen by scrollWidth.
	const spills = await page.evaluate(() =>
		[...document.querySelectorAll("[data-testid=row-meta]")].flatMap((meta) => {
			const box = meta.getBoundingClientRect();
			return [...meta.children]
				.map((child) => child.getBoundingClientRect())
				.filter(
					(r) =>
						// A closed sheet (<dialog>) or empty slot has no box.
						r.width + r.height > 0 &&
						(r.left < box.left - 0.5 || r.right > box.right + 0.5),
				)
				.map(
					(r) =>
						`${meta.closest("li")?.textContent?.slice(0, 30)}: ${r.left}–${r.right} outside ${box.left}–${box.right}`,
				);
		}),
	);
	expect(spills).toEqual([]);
	for (const row of await page.getByTestId(/^home-row/).all()) {
		const box = await row.boundingBox();
		expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(360);
	}
	if (isMobile) {
		const targets = [
			reviewing.getByRole("button", { name: "1 snoozed" }),
			busy.getByRole("button", { name: /^Actions for #/ }),
			reviewing
				.getByTestId("home-row-hidden")
				.getByRole("button", { name: /^Actions for #/ }),
			page.getByRole("button", { name: "Refresh" }),
			page.getByRole("button", { name: "Edit repos" }),
		];
		for (const target of targets) {
			const box = await target.boundingBox();
			expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
		}
	}
	const shots = process.env.CRB_HOME_SHOTS;
	if (shots) {
		// A viewport as tall as the page: a full-page capture of an emulated
		// phone redraws it in another layout.
		const height = await page.evaluate(() => document.body.scrollHeight);
		await page.setViewportSize({ width: 360, height });
		await page.screenshot({
			path: join(shots, `home-360${isMobile ? "-phone" : ""}.png`),
		});
	}
});

test("at desktop width: every title in full, and the header names the columns in line with them and the sub-rows", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	const made = await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	// A second review of the PR, pinned to its head and started: sub-rows.
	// The head is a commit GitHub knows of the PR (a review on it).
	const head = made.repo.shas.at(-1) ?? "";
	made.editScenario((s) => {
		const graphql = s.prs[String(PR_NUMBER)]?.graphql;
		if (!graphql) throw new Error("no graphql");
		graphql.reviews = [
			{
				author: { login: "rev1", __typename: "User" },
				state: "COMMENTED",
				submittedAt: "2026-01-04T00:00:00Z",
				commit: { oid: head },
			},
		];
	});
	const origin = new URL(crb.url).origin;
	await page.goto(`${origin}/pr/${OWNER_REPO}/${PR_NUMBER}?head=${head}`);
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}$/);
	await openFiles(page, page.url(), "Lines");
	await markNewTxtReviewed(page);
	await goHome(page, crb.url);
	await expect(page.getByTestId("home-subrow")).toHaveCount(2);
	await expect(page.getByText(/WidgetCacheInvalidation/)).toBeVisible();
	expect(await cutTitles(page)).toEqual([]);
	const header = page.getByTestId("home-columns");
	await expect(header).toBeVisible();
	await expect(header.locator("[data-col]")).toHaveText([
		"Repo",
		"Pull request",
		"Status",
		"Turn",
		"Reviewed",
		"Created",
		"Updated",
	]);
	// Each name starts where its column does, on every row.
	const misaligned = await page.evaluate(() => {
		const head = document.querySelector("[data-testid=home-columns]");
		const out: string[] = [];
		for (const name of head?.querySelectorAll<HTMLElement>("[data-col]") ??
			[]) {
			const col = name.dataset.col;
			const x = name.getBoundingClientRect().left;
			for (const row of document.querySelectorAll("[data-testid=home-row]")) {
				const cell = row.querySelector(`[data-col="${col}"]`);
				const left = cell?.getBoundingClientRect().left;
				if (left === undefined || Math.abs(left - x) > 1) {
					out.push(`${col}: ${left} vs ${x}`);
				}
			}
			// A sub-row's coverage and age, under Reviewed and Updated.
			if (col !== "coverage" && col !== "updated") continue;
			for (const row of document.querySelectorAll(
				"[data-testid=home-subrow]",
			)) {
				const left = row
					.querySelector(`[data-col="${col}"]`)
					?.getBoundingClientRect().left;
				if (left === undefined || Math.abs(left - x) > 1) {
					out.push(`sub-row ${col}: ${left} vs ${x}`);
				}
			}
		}
		return out;
	});
	expect(misaligned).toEqual([]);
	// Sticky: still there over a section further down.
	await section(page, "Recently closed").scrollIntoViewIfNeeded();
	await page.mouse.wheel(0, 2000);
	await expect(header).toBeInViewport();
});

test("at desktop width a long login or many signs stay inside their columns", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "columns with a mouse; touch shares the layout");
	await page.setViewportSize({ width: 1280, height: 900 });
	const made = await setup(workdir, pr, { widgetInView: true });
	made.editScenario((s) => {
		const migrate = s.repos?.["acme/api"]?.prs.find((p) => p.number === 4);
		if (migrate) {
			migrate.reviewRequests.nodes = [
				"a-rather-long-github-login-of-39-chars",
				"bob",
				"carol",
				"dave",
			].map((login) => ({
				requestedReviewer: {
					__typename: "User",
					login,
					avatarUrl: `https://avatars.example/${login}`,
				},
			}));
		}
	});
	const crb = await startReview(page, startCrb);
	await goHome(page, crb.url);
	const login = "a-rather-long-github-login-of-39-chars";
	// Its turn held by a long login (an avatar, the login in its name).
	await expect(
		rowOf(section(page, "Other open"), "Migrate alerts table").getByRole(
			"img",
			{ name: `${login}: review requested` },
		),
	).toBeVisible();
	const spills = await page.evaluate(() =>
		[
			...document.querySelectorAll("[data-testid^=home-row] [data-col]"),
		].flatMap((cell) => {
			const box = cell.getBoundingClientRect();
			return (
				[...cell.querySelectorAll("*")]
					// An avatar's halo (CAR-407) is decoration drawn past its
					// avatar's edge, into the gap between columns: not content.
					.filter((el) => !el.closest("[data-testid=avatar-halo]"))
					.map((el) => [el, el.getBoundingClientRect()] as const)
					.filter(
						([, r]) =>
							r.width > 0 && (r.left < box.left - 1 || r.right > box.right + 1),
					)
					.map(
						([el, r]) =>
							`${(cell as HTMLElement).dataset.col}: ${el.textContent?.slice(0, 20)} ${r.left}–${r.right} outside ${box.left}–${box.right}`,
					)
			);
		}),
	);
	expect(spills).toEqual([]);
});

/**
 * Where `targets` are on the page now: a spinner showing or going must
 * leave every one where it was (owner, 2026-11-02: "Make sure spinners
 * appear somewhere static so the UI doesn't jitter").
 */
async function boxes(targets: Locator[]) {
	return Promise.all(targets.map((t) => t.boundingBox()));
}

test("a refresh's spinners move nothing: the view's name, its chips, the first section and row stay put", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const made = await setup(workdir, pr, { widgetInView: true });
	const crb = await startCrb();
	await goHome(page, crb.url);
	const loading = page.getByRole("status", { name: "Loading" });
	await expect(loading).toBeHidden();
	const mine = section(page, "Mine");
	const targets = [
		page.getByRole("heading", { level: 1 }),
		page.getByTestId("view-repo").first(),
		page.getByTestId("view-repo").last(),
		page.getByRole("button", { name: "Edit repos" }),
		mine.getByRole("heading"),
		mine.getByTestId(/^home-row/).first(),
		page.getByRole("button", { name: "Refresh" }),
	];
	const before = await boxes(targets);
	made.editScenario((s) => {
		s.hold = ["home"];
	});
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(loading).toBeVisible();
	expect(await boxes(targets)).toEqual(before);
	release(made.scenarioPath, "home");
	await expect(loading).toBeHidden();
	expect(await boxes(targets)).toEqual(before);
	await expectNoPageOverflow(page);
});

test("a section's count spinner holds the count's place: its heading and hint don't move when the count comes", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const made = await setup(workdir, pr, { widgetInView: true });
	const held = `home:${OWNER_REPO}` as const;
	made.editScenario((s) => {
		s.hold = [held];
	});
	const crb = await startCrb();
	await goHome(page, crb.url);
	const reviewing = section(page, "Reviewing");
	await expect(reviewing.getByRole("img", { name: "Loading" })).toBeVisible();
	const heading = reviewing.getByRole("heading");
	const hint = reviewing.getByText("requested or started");
	// Rows coming above may move the section down; within it, nothing moves.
	const place = async () => {
		const [h, t] = await boxes([heading, hint]);
		return {
			height: h?.height,
			x: h?.x,
			hintX: t?.x,
			hintDy: (t?.y ?? 0) - (h?.y ?? 0),
		};
	};
	const before = await place();
	release(made.scenarioPath, held);
	await expect(heading).toHaveText(/Reviewing\s*2/);
	expect(await place()).toEqual(before);
});

test("screenshot at desktop width (CRB_HOME_SHOTS only)", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	const shots = process.env.CRB_HOME_SHOTS;
	test.skip(!shots || isMobile, "screenshots on request, desktop only");
	await page.setViewportSize({ width: 1280, height: 900 });
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startReview(page, startCrb);
	await goHome(page, crb.url);
	const other = section(page, "Other open");
	const dialog = await rowAction(page, rowOf(other, "Migrate alerts"), "Note");
	await dialog.getByRole("textbox").fill("awaiting Tomer's decision");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toBeHidden();
	await page.mouse.move(0, 0);
	await page.locator("body").click({ position: { x: 1, y: 300 } });
	await page.screenshot({
		path: join(shots as string, "home-desktop.png"),
		fullPage: true,
	});
	await rowAction(
		page,
		rowOf(section(page, "Up for grabs"), "Snapshot reviews"),
		"Snooze",
	);
	await page.screenshot({
		path: join(shots as string, "home-desktop-snooze.png"),
	});
	await page.keyboard.press("Escape");
	await page.locator("body").click({ position: { x: 1, y: 300 } });
	// The floating actions over a hovered row.
	await rowOf(section(page, "Reviewing"), "Rate-limit").hover();
	await page.screenshot({
		path: join(shots as string, "home-desktop-actions.png"),
	});
	await page.mouse.move(0, 0);
	await page
		.getByRole("combobox", { name: "Open a pull request" })
		.pressSequentially("acme");
	await expect(page.getByRole("listbox")).toBeVisible();
	await page.screenshot({
		path: join(shots as string, "home-desktop-search.png"),
	});
});

test("screenshots of view settings and the loading page (CRB_HOME_SHOTS only)", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	const shots = process.env.CRB_HOME_SHOTS;
	test.skip(!shots, "screenshots on request");
	const at = isMobile ? "360-phone" : "desktop";
	await page.setViewportSize(
		isMobile ? { width: 360, height: 800 } : { width: 1280, height: 800 },
	);
	const made = await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await page.getByRole("button", { name: "Edit repos" }).click();
	const dialog = page.getByRole("dialog", { name: "My PRs" });
	await dialog
		.getByRole("combobox", { name: "Add a repo" })
		.pressSequentially("acme");
	await expect(dialog.getByRole("option").first()).toBeVisible();
	await page.screenshot({
		path: join(shots as string, `view-settings-${at}.png`),
	});
	await page.keyboard.press("Escape");
	await page.keyboard.press("Escape");
	// A long note under its title.
	const other = section(page, "Other open");
	const note = await rowAction(page, rowOf(other, "Migrate alerts"), "Note");
	await note
		.getByRole("textbox")
		.fill(
			"Waiting for the alerts team to sign off on the migration window first\nthen rerun the backfill",
		);
	await note.getByRole("button", { name: "Save" }).click();
	await expect(note).toBeHidden();
	await page.mouse.move(0, 0);
	await rowOf(other, "Migrate alerts").scrollIntoViewIfNeeded();
	await page.screenshot({
		path: join(shots as string, `note-${at}.png`),
	});
	// A save unconfirmed past 5 s: the new view, its spinner, the warning.
	await page.getByRole("button", { name: "Edit repos" }).click();
	await dialog.getByRole("combobox", { name: "Add a repo" }).fill(OWNER_REPO);
	await dialog.getByRole("combobox", { name: "Add a repo" }).press("Enter");
	// Saving makes no gh call: the PUT itself is held.
	let answer: () => void = () => {};
	const putHeld = new Promise<void>((r) => {
		answer = r;
	});
	await page.route("**/api/home/view", async (route) => {
		if (route.request().method() === "PUT") await putHeld;
		await route.continue();
	});
	await dialog.getByRole("button", { name: "Save" }).click();
	// The warning shows past 5 s.
	await expect(page.getByTestId("save-delayed")).toBeVisible({
		timeout: 15_000,
	});
	await page.screenshot({
		path: join(shots as string, `view-saving-${at}.png`),
	});
	answer();
	await expect(page.getByRole("status", { name: "Saving" })).toBeHidden();
	// The loading page, GitHub's answer held.
	made.editScenario((s) => {
		s.hold = ["prView"];
	});
	await page.goto(new URL("/pr/acme/widget/8", crb.url).href);
	await expect(page.getByRole("main").getByRole("status")).toContainText(
		"Opening",
	);
	await page.screenshot({
		path: join(shots as string, `opening-${at}.png`),
	});
	release(made.scenarioPath, "prView");
});

test("a view repo's chip shows only its PRs, kept on reload, back and forth; again shows all", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	await setup(workdir, pr, { widgetInView: true });
	const crb = await startCrb();
	await goHome(page, crb.url);
	const widget = page.getByRole("button", { name: OWNER_REPO, exact: true });
	const api = page.getByRole("button", { name: "acme/api", exact: true });
	const widgetRow = rowOf(page, "Add widget cache");
	const apiRow = rowOf(page, "Snooze PRs from the inbox");
	await expect(widgetRow).toBeVisible();
	await expect(widget).toHaveAttribute("aria-pressed", "false");
	// The whole chip, 40px tall, is the target: a tap just above the
	// visible chip (28px) still presses it.
	const box = await page
		.getByTestId("view-repo")
		.filter({ hasText: OWNER_REPO })
		.boundingBox();
	if (!box) throw new Error("no chip");
	expect(box.height).toBeLessThan(40);
	await page.mouse.click(box.x + box.width / 2, box.y - 4);
	await expect(widget).toHaveAttribute("aria-pressed", "true");
	await expect(apiRow).toHaveCount(0);
	await expect(widgetRow).toBeVisible();
	await expect(page).toHaveURL(
		new RegExp(`\\?repo=${encodeURIComponent(OWNER_REPO.toLowerCase())}$`),
	);

	await page.reload();
	await expect(widgetRow).toBeVisible();
	await expect(widget).toHaveAttribute("aria-pressed", "true");
	await expect(apiRow).toHaveCount(0);

	await widget.click();
	await expect(widget).toHaveAttribute("aria-pressed", "false");
	await expect(apiRow).toBeVisible();
	await expect(widgetRow).toBeVisible();
	await expect(page).toHaveURL(home(crb.url));

	await api.click();
	await expect(api).toHaveAttribute("aria-pressed", "true");
	await expect(widgetRow).toHaveCount(0);
	await expect(apiRow).toBeVisible();

	await page.goBack();
	await expect(api).toHaveAttribute("aria-pressed", "false");
	await expect(widgetRow).toBeVisible();
	await expect(apiRow).toBeVisible();
	await page.goBack();
	await expect(widget).toHaveAttribute("aria-pressed", "true");
	await expect(apiRow).toHaveCount(0);
	if (isMobile) await expectNoPageOverflow(page);
});

test("each section's label sits between two hidden flourishes, with no sideways scroll", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await setup(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	for (const name of [
		"Your turn",
		"Mine",
		"Reviewing",
		"Up for grabs",
		"Other open",
		"Recently closed",
	]) {
		const heading = section(page, name).getByRole("heading", { level: 2 });
		const flourishes = heading.getByTestId("flourish");
		await expect(flourishes).toHaveCount(2);
		for (const f of await flourishes.all()) {
			await expect(f).toBeVisible();
			await expect(f).toHaveAttribute("aria-hidden", "true");
		}
		// The name is the label and its count, nothing from the flourishes.
		await expect(heading).toHaveAccessibleName(new RegExp(`^${name} \\d+$`));
		// Left of the label, and after the count.
		const label = heading.getByText(name, { exact: true });
		const [l, t, r] = await Promise.all(
			[flourishes.first(), label, flourishes.last()].map((x) =>
				x.boundingBox(),
			),
		);
		if (!l || !t || !r) throw new Error("not laid out");
		expect(l.x + l.width).toBeLessThanOrEqual(t.x);
		expect(t.x + t.width).toBeLessThanOrEqual(r.x);
		// The label stays on one line beside its hint.
		expect(await label.evaluate((el) => el.getClientRects().length)).toBe(1);
	}
	if (isMobile) {
		// The phone's row sheet: its title (#n) between flourishes too.
		const row = section(page, "Mine").getByTestId("home-row").first();
		await row.getByRole("button", { name: /^Actions for #/ }).click();
		const sheet = page.getByRole("dialog");
		await expect(sheet).toBeVisible();
		const title = sheet.getByRole("heading", { level: 2 });
		await expectFiligree(
			title,
			(await title.textContent()) ?? "",
			sheet.getByRole("button", { name: "Close" }),
		);
		expect(await title.textContent()).toMatch(/^#\d+$/);
	}
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
});

/**
 * Two more PRs up for grabs (CAR-453), carol's, and a draft of hers in
 * Other open. Up for grabs then holds #3 (updated 15 min ago, opened
 * then), #11 "Zeta tidy" (40 min; opened 2 days ago) and #12 "Alpha
 * docs" (50 min; opened an hour ago).
 */
async function setupSorting(
	workdir: string,
	pr: (opts?: object) => Promise<Pr>,
	{ widgetInView = false } = {},
) {
	const made = await setup(workdir, pr, { widgetInView });
	made.editScenario((s) => {
		// With the widget repo in the view: one of its PRs up for grabs too,
		// #50 "Middle tidy" (45 min; opened 3 hours ago).
		if (widgetInView) {
			s.repos?.[OWNER_REPO]?.prs.push(
				homePr({
					repo: OWNER_REPO,
					number: 50,
					title: "Middle tidy",
					author: "carol",
					created: iso(180),
					updatedAt: iso(45),
				}),
			);
		}
		s.repos?.["acme/api"]?.prs.push(
			homePr({
				repo: "acme/api",
				number: 11,
				title: "Zeta tidy",
				author: "carol",
				created: iso(60 * 24 * 2),
				updatedAt: iso(40),
			}),
			homePr({
				repo: "acme/api",
				number: 12,
				title: "Alpha docs",
				author: "carol",
				created: iso(60),
				updatedAt: iso(50),
			}),
			homePr({
				repo: "acme/api",
				number: 13,
				title: "Sketch of a cache",
				author: "carol",
				draft: true,
				updatedAt: iso(70),
			}),
		);
	});
	return made;
}

/** A section's row numbers, top to bottom. */
const rowNumbers = async (page: Page, name: string) =>
	(
		await section(page, name)
			.getByTestId("home-row")
			.getByRole("link")
			.allTextContents()
	).map((t) => Number(t.match(/^#(\d+)/)?.[1]));

test("a column header sorts every section, again the other way; a second keeps the first as its tie-break, kept on reload; each row starts with its author (CAR-453)", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "the header is lg+; the phone's Sort chip has its test");
	await page.setViewportSize({ width: 1280, height: 900 });
	await setupSorting(workdir, pr, { widgetInView: true });
	const crb = await startCrb();
	await goHome(page, crb.url);
	const grabs = "Up for grabs";
	await expect.poll(() => rowNumbers(page, grabs)).toEqual([3, 11, 50, 12]);
	const header = page.getByTestId("home-columns");
	const created = header.getByRole("button", { name: "Sort by Created" });
	const createdHead = header.getByRole("columnheader", { name: /Created/ });
	await created.click();
	// Newest opened first, as GitHub lists them.
	await expect.poll(() => rowNumbers(page, grabs)).toEqual([3, 12, 50, 11]);
	await expect(createdHead).toHaveAttribute("aria-sort", "descending");
	await created.click();
	await expect.poll(() => rowNumbers(page, grabs)).toEqual([11, 50, 12, 3]);
	await expect(createdHead).toHaveAttribute("aria-sort", "ascending");
	// Its date in the row, under the header's Created.
	await expect(
		rowOf(section(page, grabs), "Zeta tidy").locator("[data-col=created] time"),
	).toHaveText("2 days ago");
	// Status, Turn and Reviewed don't sort: plain names.
	await expect(
		header.locator("[data-col=status], [data-col=turn], [data-col=coverage]"),
	).toHaveText(["Status", "Turn", "Reviewed"]);
	await expect(
		header.getByRole("button", { name: /Sort by (Status|Turn|Reviewed)/ }),
	).toHaveCount(0);
	// Stable (owner, 2026-12-07): Pull request, then Repo gives each repo's
	// rows sorted by title.
	await header.getByRole("button", { name: "Sort by Pull request" }).click();
	await expect.poll(() => rowNumbers(page, grabs)).toEqual([12, 50, 3, 11]);
	await header.getByRole("button", { name: "Sort by Repo" }).click();
	await expect.poll(() => rowNumbers(page, grabs)).toEqual([12, 3, 11, 50]);
	await expect(
		header.getByRole("columnheader", { name: /Repo/ }),
	).toHaveAttribute("aria-sort", "ascending");
	await expect(createdHead).not.toHaveAttribute("aria-sort");
	await page.reload();
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	await expect.poll(() => rowNumbers(page, grabs)).toEqual([12, 3, 11, 50]);
	// The author before the title, named on hover; the viewer's ringed.
	const author = rowOf(section(page, grabs), "Zeta tidy").getByRole("img", {
		name: "Authored by carol",
	});
	await author.hover();
	await expect(page.locator("[role=tooltip]:not([hidden])")).toHaveText(
		"Authored by carol",
	);
	await expect(
		rowOf(section(page, "Mine"), "Snooze PRs")
			.getByRole("img", { name: `Authored by ${VIEWER}` })
			.getByTestId(`avatar-${VIEWER}`),
	).toHaveAttribute("data-me", "true");
});

test("quick filters narrow every section and combine: My PRs, PRs by…, Draft, Non-draft (CAR-453)", async ({
	page,
	workdir,
	pr,
	startCrb,
}) => {
	await setupSorting(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	await expect.poll(() => rowNumbers(page, "Up for grabs")).toHaveLength(3);
	const filters = page.getByRole("group", { name: "Filters" });
	const chip = (name: string) =>
		filters.getByRole("button", { name, exact: true });
	const none = (name: string) =>
		section(page, name).getByTestId("section-filtered-none");
	await chip("My PRs").click();
	await expect(chip("My PRs")).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => rowNumbers(page, "Mine")).toEqual([1]);
	await expect(none("Up for grabs")).toHaveText("None match the filters");
	await expect(section(page, "Up for grabs").getByRole("heading")).toHaveText(
		/0$/,
	);
	// PRs by… another author replaces My PRs.
	await chip("PRs by…").click();
	const picker = page.getByRole("dialog", { name: "PRs by" });
	await picker.getByRole("searchbox", { name: "Search authors" }).fill("CAR");
	await expect(picker.getByRole("list").getByRole("button")).toHaveText([
		"carol",
	]);
	await picker.getByRole("button", { name: "carol" }).click();
	await expect(picker).toBeHidden();
	await expect(chip("My PRs")).toHaveAttribute("aria-pressed", "false");
	await expect.poll(() => rowNumbers(page, "Up for grabs")).toEqual([11, 12]);
	await expect.poll(() => rowNumbers(page, "Other open")).toEqual([13]);
	await expect(none("Mine")).toBeVisible();
	// Draft and Non-draft: one at a time, with the author.
	await chip("Draft").click();
	await expect.poll(() => rowNumbers(page, "Other open")).toEqual([13]);
	await expect(none("Up for grabs")).toBeVisible();
	await chip("Non-draft").click();
	await expect(chip("Draft")).toHaveAttribute("aria-pressed", "false");
	await expect.poll(() => rowNumbers(page, "Up for grabs")).toEqual([11, 12]);
	await expect(none("Other open")).toBeVisible();
	await chip("Clear author").click();
	await expect.poll(() => rowNumbers(page, "Other open")).toEqual([4]);
	await chip("Non-draft").click();
	await expect.poll(() => rowNumbers(page, "Other open")).toEqual([4, 13]);
	// Not kept: a reload shows everyone's again.
	await chip("My PRs").click();
	await page.reload();
	await expect(page.getByText("Snooze PRs from the inbox")).toBeVisible();
	await expect(chip("My PRs")).toHaveAttribute("aria-pressed", "false");
	await expect.poll(() => rowNumbers(page, "Up for grabs")).toHaveLength(3);
});

test("at 360px: the filters wrap with no sideways scroll, the Sort chip sorts, 40px targets on touch (CAR-453)", async ({
	page,
	workdir,
	pr,
	startCrb,
	isMobile,
}) => {
	await page.setViewportSize({ width: 360, height: 800 });
	await setupSorting(workdir, pr);
	const crb = await startCrb();
	await goHome(page, crb.url);
	const filters = page.getByRole("group", { name: "Filters" });
	const sortChip = filters.getByRole("button", {
		name: "Sort by Updated, descending",
	});
	await expect(sortChip).toBeVisible();
	await sortChip.click();
	const menu = page.getByRole("group", { name: "Sort by" });
	await menu.getByRole("button", { name: "Created" }).click();
	await expect(menu).toBeHidden();
	await expect
		.poll(() => rowNumbers(page, "Up for grabs"))
		.toEqual([3, 12, 11]);
	// Stacked, a row shows its Created date only when sorted by it.
	await expect(
		rowOf(section(page, "Up for grabs"), "Zeta tidy").locator(
			"[data-col=created] time",
		),
	).toBeVisible();
	await filters
		.getByRole("button", { name: "Sort by Created, descending" })
		.click();
	await menu.getByRole("button", { name: "Created" }).click();
	await expect
		.poll(() => rowNumbers(page, "Up for grabs"))
		.toEqual([11, 12, 3]);
	// A picked author's chip, its clear and the open picker stay inside.
	await filters.getByRole("button", { name: "PRs by…" }).click();
	await page
		.getByRole("dialog", { name: "PRs by" })
		.getByRole("button", {
			name: "carol",
		})
		.click();
	await filters.getByRole("button", { name: "PRs by: carol" }).click();
	await expect(page.getByRole("dialog", { name: "PRs by" })).toBeVisible();
	await expectNoPageOverflow(page);
	const picker = await page
		.getByRole("dialog", { name: "PRs by" })
		.boundingBox();
	expect((picker?.x ?? 0) + (picker?.width ?? 0)).toBeLessThanOrEqual(360);
	await page.keyboard.press("Escape");
	if (isMobile) {
		for (const name of [
			"My PRs",
			"PRs by: carol",
			"Clear author",
			"Non-draft",
			"Draft",
			"Sort by Created, ascending",
		]) {
			const box = await filters
				.getByRole("button", { name, exact: true })
				.boundingBox();
			expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(40);
		}
	}
});
