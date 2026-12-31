import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import {
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import { ask, expect, row, test } from "./agent-ui";
import {
	card,
	cardToggle,
	chapterCard,
	chapterItem,
	chip,
	joinAgent,
	markRead,
	type SplitChapter,
	serverReview,
	splitWith,
	strip,
} from "./chapters-ui";
import {
	fileAction,
	fileActionButton,
	fileSection,
	marksReady,
	marksStored,
	progress,
	underStack,
} from "./files-ui";
import { installClock, reviewPage } from "./fixtures";
import type { Pr } from "./pr-setup";

/**
 * Review chapters, step 2 (CAR-537): the chapter pages after a push, in the
 * since view and on an earlier patch set, All's chips in a cut file, and
 * threads on a chapter's page. Every split is made through the agent's MCP
 * tools, on invented files.
 */
const GIT_WAIT = { timeout: 30_000 };
const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: number[]) =>
	text(ls.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)));

const A = lines(20, "alpha");
const B = lines(20, "beta");
const D = lines(20, "delta");
// a.ts: lines 3 and 15 change (two clusters, 4 lines); b.ts: 5 and 15
// (4 lines); c.ts: new, 3 lines; d.ts: line 2 (2 lines). 13 lines in all.
const fixture = {
	base: {
		"src/a.ts": text(A),
		"src/b.ts": text(B),
		"src/d.ts": text(D),
	},
	files: [
		{
			message: "edits and a new file",
			files: {
				"src/a.ts": edit(A, [3, 15]),
				"src/b.ts": edit(B, [5, 15]),
				"src/c.ts": text(lines(3, "gamma")),
				"src/d.ts": edit(D, [2]),
			},
		},
	],
};

/**
 * The push: b.ts (all in Core) gains line 10, between two of Core's kept
 * rows, so the carry gives it Core (+2 lines); d.ts (in Rest) gains lines
 * 12 and 18, after its last kept row, so in no chapter (+4); e.ts is new
 * (2 lines), in none. 21 lines in all: Core 8, Rest 7, Unplaced 6.
 */
const PUSH = {
	message: "a push",
	files: {
		"src/b.ts": edit(B, [5, 10, 15]),
		"src/d.ts": edit(D, [2, 12, 18]),
		"src/e.ts": text(lines(2, "epsilon")),
	},
};

type Hold = NonNullable<SplitChapter["files"]>[number];
const A3: Hold = { path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] };
const whole = (path: string) => ({ path, whole: true });

/** Core: b.ts and a.ts's line 3; Rest: the rest. */
const TWO: SplitChapter[] = [
	{ title: "Core", files: [whole("src/b.ts"), A3] },
	{
		title: "Rest",
		files: [
			{ path: "src/a.ts", rest: true },
			whole("src/c.ts"),
			whole("src/d.ts"),
		],
	},
];

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/** A PR on its own crb, an agent joined, a split stored on PS 1. */
async function joinedWith(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	chapters: SplitChapter[] | null,
	repo: Parameters<Fixtures["pr"]>[0] = fixture,
) {
	await installClock(page);
	const p = await pr(repo);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	const agent = await joinAgent(page, s.url);
	const ids = chapters ? await splitWith(agent, chapters) : new Map();
	const open = async (search = "") => {
		await page.goto(reviewPage(s.url, "files", search));
		await expect(progress(page)).toBeVisible(GIT_WAIT);
	};
	return { p, s, ids, agent, open };
}

/** joinedWith, the Files page opened afresh. */
async function withSplit(...args: Parameters<typeof joinedWith>) {
	const at = await joinedWith(...args);
	await at.open();
	return at;
}

const id = (ids: Map<string, string>, title: string) => {
	const v = ids.get(title);
	if (!v) throw new Error(`No chapter "${title}" in ${[...ids.keys()]}`);
	return v;
};

const statesOf = (
	review: Awaited<ReturnType<typeof serverReview>>,
	path: string,
) => review.files.find((f) => f.path === path)?.clusters.map((c) => c.state);

const valuetext = (page: Page, re: RegExp) =>
	expect(progress(page)).toHaveAttribute("aria-valuetext", re);

/** Counts the page's writes of marks. */
function countWrites(page: Page) {
	let writes = 0;
	void page.route(/\/review\/states/, (route) => {
		writes += 1;
		return route.continue();
	});
	return () => writes;
}

/** A card's cluster boxes. */
const boxes = (el: Locator) =>
	el.getByRole("checkbox", { name: /Mark cluster reviewed/ });

/** The chips above a run of clusters in a file's body on All. */
const runChips = (el: Locator) => el.getByTestId("chapter-run-chip");

/** Pushes, then opens the new head's full diff (it isn't a patch set yet). */
async function pushed(p: Pr, open: (search: string) => Promise<void>) {
	const head = p.moveHead(PUSH);
	await open(`?head=${head}&from=branch`);
	return head;
}

test.describe("on crb's own serve", () => {
	// The agent joins crb's own server.
	test.use({ crbServer: "own" });

	test("after a push the head's full diff shows the split carried to it: the new lines in no chapter in Unplaced, which says the split is from PS 1", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { p, ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		await pushed(p, open);
		await valuetext(page, /\/ 21 lines/);
		await expect(chapterItem(page, 1)).toHaveAccessibleName(
			"1 Core, 0% reviewed",
		);
		await expect(chapterItem(page, 2)).toHaveAccessibleName(
			"2 Rest, 0% reviewed",
		);
		const unplaced = strip(page).getByTestId("chapter-strip-unplaced");
		await expect(unplaced).toHaveAccessibleName(
			"Unplaced, 6 lines, 0% reviewed",
		);
		await expect(unplaced).toHaveClass(/text-warn/);
		await expect(chip(page)).toHaveAccessibleName(/^All, /);
		// Chapter 1's page: its part of the edited file, with the new line.
		await chapterItem(page, 1).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		await valuetext(page, /\b0 \/ 8 lines/);
		const b = card(page, core, "src/b.ts");
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		await expect(b.getByText("beta 10 v1", { exact: true })).toBeVisible();
		await chapterItem(page, 2).click();
		await valuetext(page, /\b0 \/ 7 lines/);
		// Unplaced: d.ts's new lines and e.ts, and where the split is from.
		await unplaced.click();
		await expect(page).toHaveURL(/chapter=unplaced/);
		await valuetext(page, /\b0 \/ 6 lines/);
		await expect(chapterCard(page, 1)).toContainText("The split is from PS 1");
		const d = card(page, "unplaced", "src/d.ts");
		await expect(cardToggle(d)).toHaveAttribute("aria-expanded", "true");
		await expect(d.getByText("delta 18 v1", { exact: true })).toBeVisible();
		await expect(d.getByText("delta 2 v1", { exact: true })).toHaveCount(0);
		await expect(card(page, "unplaced", "src/e.ts")).toBeVisible();
		await expect(page.locator("section[data-card]")).toHaveCount(2);
	});

	for (const where of ["Core", "Unplaced"] as const) {
		test(`after a push a tick on ${where}'s page of the head starts the patch set and keeps the page, its open card and the line in place`, async ({
			page,
			pr,
			agentCrb,
		}) => {
			const { p, s, ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
			const core = where === "Core";
			const section = core ? id(ids, "Core") : "unplaced";
			// Core: b.ts's new cluster (line 10); Unplaced: d.ts's line 12.
			const path = core ? "src/b.ts" : "src/d.ts";
			const nth = core ? 1 : 0;
			await pushed(p, open);
			await (core
				? chapterItem(page, 1)
				: strip(page).getByTestId("chapter-strip-unplaced")
			).click();
			await expect(page).toHaveURL(new RegExp(`chapter=${section}`));
			const c = card(page, section, path);
			// The page's arrival opens it; then the box is clicked.
			await expect(cardToggle(c)).toHaveAttribute("aria-expanded", "true");
			await marksReady(page, c);
			const box = boxes(c).nth(nth);
			// Mid-screen: clear of the bar and of the new-commit toast below.
			await box.evaluate((el) => el.scrollIntoView({ block: "center" }));
			const topOf = async () => (await box.boundingBox())?.y ?? Number.NaN;
			const before = await topOf();
			await box.click();
			// The patch set starts.
			await expect(page).toHaveURL(/ps=2/, GIT_WAIT);
			await expect(page.getByTestId("ps-node-ps2")).toBeVisible();
			await expect(page).toHaveURL(new RegExp(`chapter=${section}`));
			await expect(cardToggle(c)).toHaveAttribute("aria-expanded", "true");
			await expect(box).toBeChecked();
			const after = await topOf();
			console.log(`${where}: box top before ${before}, after ${after}`);
			expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
			// That line alone moved: the page's count, its item's, All's.
			const counts = async () => {
				await valuetext(page, core ? /\b2 \/ 8 lines/ : /\b2 \/ 6 lines/);
				await expect(chapterItem(page, 1)).toHaveAccessibleName(
					core ? "1 Core, 25% reviewed" : "1 Core, 0% reviewed",
				);
				await expect(chapterItem(page, 2)).toHaveAccessibleName(
					"2 Rest, 0% reviewed",
				);
				await expect(
					strip(page).getByTestId("chapter-strip-unplaced"),
				).toHaveAccessibleName(
					core
						? "Unplaced, 6 lines, 0% reviewed"
						: "Unplaced, 6 lines, 33% reviewed",
				);
				await expect(
					strip(page).getByTestId("chapter-strip-all"),
				).toHaveAccessibleName("All, 9% reviewed");
			};
			await counts();
			await marksStored(page);
			// The server: PS 2, that cluster alone reviewed.
			const review = await serverReview(s.url);
			expect(review.progress.lines).toMatchObject({ total: 21, reviewed: 2 });
			expect(statesOf(review, path)).toEqual([
				"unreviewed",
				"reviewed",
				"unreviewed",
			]);
			for (const other of [
				"src/a.ts",
				"src/c.ts",
				"src/e.ts",
				core ? "src/d.ts" : "src/b.ts",
			])
				expect(statesOf(review, other)?.every((x) => x === "unreviewed")).toBe(
					true,
				);
			// A reload: the same page, card and tick, from PS 2's stored carry.
			await page.reload();
			await expect(page).toHaveURL(new RegExp(`chapter=${section}`));
			await expect(cardToggle(c)).toHaveAttribute("aria-expanded", "true");
			await expect(boxes(c).nth(nth)).toBeChecked();
			await counts();
		});
	}

	test("after a push a tick on All, with chapters, keeps the box where it was (CAR-588)", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { p, open } = await withSplit({ page, pr, agentCrb }, TWO);
		await pushed(p, open);
		await expect(chapterItem(page, 1)).toBeVisible();
		const d = fileSection(page, "src/d.ts");
		if ((await cardToggle(d).getAttribute("aria-expanded")) !== "true") {
			await cardToggle(d).click();
		}
		await expect(d.getByTestId("cluster-kind").first()).toBeVisible();
		await marksReady(page, d);
		// Line 18's, under line 12's "new" row.
		const box = boxes(d).last();
		await box.evaluate((el) => el.scrollIntoView({ block: "center" }));
		const topOf = async () => (await box.boundingBox())?.y ?? Number.NaN;
		const before = await topOf();
		await box.click();
		await expect(page).toHaveURL(/ps=2/, GIT_WAIT);
		await expect(page.getByTestId("ps-node-ps2")).toBeVisible();
		await expect(d.getByTestId("cluster-kind")).toHaveCount(0);
		await marksStored(page);
		await expect(box).toBeChecked();
		await expect(box).toBeFocused();
		expect(Math.abs((await topOf()) - before)).toBeLessThanOrEqual(1);
	});

	test("the since view of a pushed head: the strip counts what is new in each chapter (CAR-538); All's files carry their chapters' chips; a chapter picked opens its since page", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { p, ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		const head = p.moveHead(PUSH);
		await open(`?head=${head}&from=1`);
		// Core: b.ts's new line 10 (2 lines); Rest: nothing new; Unplaced:
		// d.ts's new lines and e.ts (6).
		await expect(chapterItem(page, 1)).toHaveAccessibleName(
			"1 Core, 2 lines to read",
			GIT_WAIT,
		);
		await expect(chapterItem(page, 2)).toHaveAccessibleName(
			"2 Rest, nothing new since PS1",
		);
		await expect(chapterItem(page, 2)).toHaveAttribute("data-dim", "true");
		await expect(
			strip(page).getByTestId("chapter-strip-unplaced"),
		).toHaveAccessibleName("Unplaced, 6 lines to read");
		await expect(
			page.getByRole("button", { name: /full diff only/ }),
		).toHaveCount(0);
		await expect(chip(page)).toHaveCount(0);
		await expect(page.getByTestId("chapter-card")).toHaveCount(0);
		// All's files with something new carry their chapters' chips.
		await expect(
			fileSection(page, "src/e.ts").getByTestId("file-chapter-chip"),
		).toHaveAccessibleName(/^Unplaced, /);
		// A chapter picked: in the address and current in the strip; the
		// page is its since page.
		await chapterItem(page, 1).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		await expect(chapterItem(page, 1)).toHaveAttribute("aria-current", "page");
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
		await expect(fileSection(page, "src/e.ts")).toHaveCount(0);
		// The full diff of the same head opens on that chapter's page.
		await open(`?head=${head}&from=branch&chapter=${core}`);
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/, GIT_WAIT);
		await valuetext(page, /\b0 \/ 8 lines/);
	});

	test("the since view of a head with no split has no chapters row", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { p, open } = await withSplit({ page, pr, agentCrb }, null);
		const head = p.moveHead(PUSH);
		await open(`?head=${head}&from=1`);
		await expect(fileSection(page, "src/e.ts")).toBeVisible(GIT_WAIT);
		await expect(strip(page)).toHaveCount(0);
		await expect(chip(page)).toHaveCount(0);
	});

	/**
	 * PS 1 read whole, a mark on the pushed head starting PS 2, PS 2's own
	 * split (other titles, c.ts moved), then PS 1's full diff opened on
	 * Core's page; `writes` counts the page's writes from there. The marks
	 * go straight to the server (CAR-647): made on the page, two page loads
	 * and the wait for the carry took a third of the test, which ran out of
	 * time on a slow CI runner. The tick that starts a patch set is tested
	 * above.
	 */
	async function earlierPs({
		page,
		pr,
		agentCrb,
	}: Pick<Fixtures, "page" | "pr" | "agentCrb">) {
		const { p, s, ids, agent, open } = await joinedWith(
			{ page, pr, agentCrb },
			TWO,
		);
		const core = id(ids, "Core");
		await markRead(s.url, ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
		const head = p.moveHead(PUSH);
		await markRead(s.url, ["src/e.ts"], `head=${head}`);
		// PS 2, the latest: PS 1's marks carried (13) and e.ts's two lines.
		expect((await serverReview(s.url)).progress.lines).toMatchObject({
			total: 21,
			reviewed: 15,
		});
		// PS 2's split: other titles, c.ts moved to chapter 1.
		await splitWith(
			agent,
			[
				{ title: "Core again", files: [whole("src/b.ts"), whole("src/c.ts")] },
				{
					title: "Rest again",
					files: [whole("src/a.ts"), whole("src/d.ts"), whole("src/e.ts")],
				},
			],
			{ replace: true },
		);
		const before = await serverReview(s.url, "patchset=1");
		expect(before.progress.lines).toMatchObject({ total: 13, reviewed: 13 });
		const writes = countWrites(page);
		await open(`?ps=1&from=branch&chapter=${core}`);
		return { s, ids, core, before, writes };
	}

	// PS 1's page in two tests (the same setup): as one it ran past its
	// limit on a loaded machine (CAR-537's flake-check).
	test("an earlier patch set's full diff shows its split as it was; nothing there marks", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { core, writes } = await earlierPs({ page, pr, agentCrb });
		await expect(page.getByTestId("read-only-note")).toContainText("PS1");
		await expect(chapterItem(page, 1)).toHaveAccessibleName("1 Core, reviewed");
		await expect(chapterItem(page, 2)).toHaveAccessibleName("2 Rest, reviewed");
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
		await expect(page.locator("section[data-card]")).toHaveCount(2);
		await expect(card(page, core, "src/b.ts")).toBeVisible();
		await expect(card(page, core, "src/a.ts")).toBeVisible();
		await valuetext(page, /\b6 \/ 6 lines/);
		// Locked: the boxes, the reset, the cross-off; a click writes nothing.
		const b = card(page, core, "src/b.ts");
		// Nothing is unread: the arrival opens nothing (two frames for it).
		await page.evaluate(
			() =>
				new Promise((r) =>
					requestAnimationFrame(() => requestAnimationFrame(r)),
				),
		);
		if ((await cardToggle(b).getAttribute("aria-expanded")) !== "true")
			await cardToggle(b).click();
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		await expect(boxes(b)).toHaveCount(2);
		for (const box of await boxes(b).all()) {
			await expect(box).toBeChecked();
			await expect(box).toBeDisabled();
			await box.click({ force: true });
		}
		for (const name of ["Unmark reviewed"]) {
			await expect(fileActionButton(b, name)).toBeDisabled();
			await fileActionButton(b, name).click({ force: true });
		}
		const cross = b.getByRole("button", { name: "Cross off cluster" }).first();
		await expect(cross).toBeDisabled();
		await cross.click({ force: true });
		await valuetext(page, /\b6 \/ 6 lines/);
		expect(writes()).toBe(0);
	});

	test("an earlier patch set's full diff: its folds, list and foot work, the foot never pointing to Final Verdict; nothing is written and a reload shows it as it was", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { s, ids, before, writes } = await earlierPs({ page, pr, agentCrb });
		const core = id(ids, "Core");
		const b = card(page, core, "src/b.ts");
		await expect(b).toBeVisible();
		// The fold, the list and the foot work.
		await chapterCard(page, 1)
			.getByRole("button", { name: /^Fold / })
			.first()
			.click();
		await expect(b).toBeHidden();
		await chapterCard(page, 1)
			.getByRole("button", { name: /^Unfold / })
			.first()
			.click();
		await expect(b).toBeVisible();
		await chip(page).click();
		await expect(page.getByTestId("chapter-list")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("chapter-list")).toBeHidden();
		// Everything here is read, yet the foot goes on in the split's order.
		const next = page.getByTestId("chapter-foot-next");
		await expect(next).toHaveAccessibleName("Next: 2 Rest, reviewed");
		await next.click();
		await expect(page).toHaveURL(new RegExp(`chapter=${id(ids, "Rest")}`));
		await expect(page).toHaveURL(/ps=1/);
		await expect(next).toHaveAccessibleName("Next: 1 Core, reviewed");
		expect(writes()).toBe(0);
		// The server: PS 1 unchanged; a reload shows it as it was.
		const after = await serverReview(s.url, "patchset=1");
		expect(after.files.map((f) => [f.path, f.clusters])).toEqual(
			before.files.map((f) => [f.path, f.clusters]),
		);
		await page.reload();
		await valuetext(page, /\b7 \/ 7 lines/);
		expect(writes()).toBe(0);
	});

	test("All: in a cut file a chip above each run of clusters names its chapter, Unplaced in the warning colour, and opens that page; a whole file has none", async ({
		page,
		pr,
		agentCrb,
	}) => {
		// a.ts: line 3 in Core, line 15 in none.
		const { ids } = await withSplit({ page, pr, agentCrb }, [
			{ title: "Core", files: [whole("src/b.ts"), A3] },
			{ title: "Rest", files: [whole("src/c.ts"), whole("src/d.ts")] },
		]);
		const core = id(ids, "Core");
		const a = fileSection(page, "src/a.ts");
		await cardToggle(a).click();
		await expect(boxes(a)).toHaveCount(2);
		await expect(runChips(a)).toHaveCount(2);
		await expect(runChips(a).nth(0)).toHaveAccessibleName("Chapter 1, Core");
		await expect(runChips(a).nth(0)).toHaveText(/1\s*Core/);
		await expect(runChips(a).nth(1)).toHaveAccessibleName("Unplaced");
		await expect(runChips(a).nth(1)).toHaveClass(/text-warn/);
		// Each chip is above its cluster's first line.
		const y = async (l: Locator) => (await l.boundingBox())?.y ?? Number.NaN;
		const line3 = a.getByText("alpha 3 v1", { exact: true });
		const line15 = a.getByText("alpha 15 v1", { exact: true });
		expect(await y(runChips(a).nth(0))).toBeLessThan(await y(line3));
		expect(await y(runChips(a).nth(1))).toBeGreaterThan(await y(line3));
		expect(await y(runChips(a).nth(1))).toBeLessThan(await y(line15));
		// A file wholly in one chapter: no chip in its body.
		const b = fileSection(page, "src/b.ts");
		await cardToggle(b).click();
		await expect(boxes(b)).toHaveCount(2);
		await expect(runChips(b)).toHaveCount(0);
		// A click opens the page (b.ts opening closed a.ts).
		await cardToggle(a).click();
		await runChips(a).nth(1).click();
		await expect(page).toHaveURL(/chapter=unplaced/);
		await expect(card(page, "unplaced", "src/a.ts")).toBeVisible();
		await strip(page).getByTestId("chapter-strip-all").click();
		await cardToggle(fileSection(page, "src/a.ts")).click();
		await runChips(fileSection(page, "src/a.ts")).nth(0).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
	});

	test("a split that lands or is replaced while a cut file is open on All keeps the line being read where it is, with the chips above it", async ({
		page,
		pr,
		agentCrb,
	}) => {
		await installClock(page);
		const L = lines(80, "long");
		await pr({
			base: { "src/long.ts": text(L) },
			files: [
				{
					message: "four edits",
					files: { "src/long.ts": edit(L, [10, 30, 50, 70]) },
				},
			],
		});
		const s = await agentCrb({ spawn: false });
		await page.goto(reviewPage(s.url, "files"));
		await expect(progress(page)).toBeVisible();
		const agent = await joinAgent(page, s.url);
		const long = fileSection(page, "src/long.ts");
		await cardToggle(long).click();
		await expect(cardToggle(long)).toHaveAttribute("aria-expanded", "true");
		const line = long.getByText("long 70 v1", { exact: true });
		await expect(line).toBeVisible();
		await line.evaluate((el) =>
			window.scrollBy(0, el.getBoundingClientRect().top - innerHeight / 2),
		);
		// As a browser without scroll anchoring of its own (Safari): the page's.
		await page.evaluate(() => {
			document.documentElement.style.overflowAnchor = "none";
		});
		const topOf = async () => (await line.boundingBox())?.y ?? Number.NaN;
		const before = await topOf();
		expect(before).toBeGreaterThan(100);
		await splitWith(agent, [
			{
				title: "First",
				files: [
					{
						path: "src/long.ts",
						old: [
							[10, 10],
							[30, 30],
						],
						new: [
							[10, 10],
							[30, 30],
						],
					},
				],
			},
			{ title: "Second", files: [{ path: "src/long.ts", rest: true }] },
		]);
		await expect(async () => {
			await page.clock.fastForward(AGENT_POLL_MS);
			await expect(chapterItem(page, 1)).toBeAttached({ timeout: 2_000 });
		}).toPass();
		await expect(runChips(long)).toHaveCount(2);
		const after = await topOf();
		console.log(`cut file: line top before ${before}, after ${after}`);
		expect(Math.abs(after - before)).toBeLessThanOrEqual(2);

		// Replaced by one that cuts the file at every cluster: chips come
		// above the line read (70), now the first row under the bar (what
		// the anchor keeps), and above the clusters before it.
		// Room below the file to scroll it that far; the body anchors on its
		// own too once padded: off, as the root is.
		await page.evaluate(() => {
			document.body.style.paddingBottom = "100vh";
			document.body.style.overflowAnchor = "none";
		});
		await underStack(line);
		const read = await topOf();
		await splitWith(
			agent,
			[
				{
					title: "Odd",
					files: [
						{
							path: "src/long.ts",
							old: [
								[10, 10],
								[50, 50],
							],
							new: [
								[10, 10],
								[50, 50],
							],
						},
					],
				},
				{ title: "Even", files: [{ path: "src/long.ts", rest: true }] },
			],
			{ replace: true },
		);
		await expect(async () => {
			await page.clock.fastForward(AGENT_POLL_MS);
			await expect(chapterItem(page, 1)).toHaveAccessibleName(/^1 Odd,/, {
				timeout: 2_000,
			});
		}).toPass();
		await expect(runChips(long)).toHaveCount(4);
		const replaced = await topOf();
		console.log(
			`cut file, replaced: line top before ${read}, after ${replaced}`,
		);
		expect(Math.abs(replaced - read)).toBeLessThanOrEqual(2);
	});

	test("threads on a chapter's page: a thread shows in its chapter's card of a cut file and not in the other's; a new comment there is posted for that file and line", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { p, ids } = await withSplit({ page, pr, agentCrb }, TWO, {
			...fixture,
			threads: [
				reviewThread({ path: "src/a.ts", line: 3 }, [
					threadComment({
						login: "rev1",
						text: "Why alpha here?",
						diffHunk: [
							"@@ -1,3 +1,3 @@",
							" alpha 1",
							" alpha 2",
							"-alpha 3",
							"+alpha 3 v1",
						].join("\n"),
					}),
				]),
			],
		});
		const core = id(ids, "Core");
		const rest = id(ids, "Rest");
		const thread = (el: Locator, t: string) =>
			el.getByTestId("files-thread").filter({ hasText: t });
		const lineBubble = (el: Locator, n: number) =>
			el
				.locator(`tr[data-testid="diff-line"][data-new-no="${n}"]`)
				.getByRole("button", { name: new RegExp(`comments? on line ${n}`) });
		const bubble = (el: Locator) =>
			el.locator(":scope > header").getByTestId("thread-bubble");
		// Core: a.ts's card (closed) counts the thread; open, it is under line 3.
		await chapterItem(page, 1).click();
		await expect(cardToggle(card(page, core, "src/b.ts"))).toHaveAttribute(
			"aria-expanded",
			"true",
		);
		const coreA = card(page, core, "src/a.ts");
		await expect(bubble(coreA)).toHaveCount(1);
		await cardToggle(coreA).click();
		await lineBubble(coreA, 3).click();
		await expect(thread(coreA, "Why alpha here?")).toBeVisible();
		// Rest: a.ts's card has none.
		await chapterItem(page, 2).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${rest}`));
		const restA = card(page, rest, "src/a.ts");
		// Its first unread card is a.ts: it opens.
		await expect(cardToggle(restA)).toHaveAttribute("aria-expanded", "true");
		await expect(restA.getByText("alpha 15 v1", { exact: true })).toBeVisible();
		await expect(thread(restA, "Why alpha here?")).toHaveCount(0);
		await expect(restA.getByTestId("files-thread")).toHaveCount(0);
		await expect(
			restA.getByRole("button", { name: /comments? on line/ }),
		).toHaveCount(0);
		// A new comment on line 15 there.
		await selectText(
			page,
			`section[data-card^="${rest}:"][aria-label="src/a.ts"]`,
			15,
			0,
			5,
		);
		const bar = page.getByTestId("selection-bar");
		await bar.getByRole("button", { name: "Comment" }).click();
		const composer = restA.getByTestId("new-thread");
		const box = composer.getByRole("textbox", { name: "Comment" });
		await expect(box).toBeFocused();
		await box.fill("And this one?");
		await box.press("Control+Enter");
		await expect(thread(restA, "And this one?")).toBeVisible();
		expect(storedThreads(p)).toContainEqual(
			expect.objectContaining({ path: "src/a.ts", line: 15 }),
		);
		expect(p.ghLog()).toContain("graphql");
		// All shows both.
		await strip(page).getByTestId("chapter-strip-all").click();
		const allA = fileSection(page, "src/a.ts");
		await cardToggle(allA).click();
		for (const n of [3, 15]) {
			const b = lineBubble(allA, n);
			await expect(b).toBeVisible();
			if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
		}
		await expect(thread(allA, "Why alpha here?")).toBeVisible();
		await expect(thread(allA, "And this one?")).toBeVisible();
	});

	test("the crowded bar: with 'to read' beside the chip after a push it is as tall as without the chip", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const long = "A chapter title of about sixty characters, to fill the chip";
		const { p, ids, open } = await withSplit({ page, pr, agentCrb }, [
			{ ...(TWO[0] as SplitChapter), title: long },
			TWO[1] as SplitChapter,
		]);
		// PS 1 read in part, then a push.
		const d = fileSection(page, "src/d.ts");
		await cardToggle(d).click();
		await marksReady(page, d);
		await fileAction(d, "Mark remaining reviewed");
		await marksStored(page);
		const head = p.moveHead(PUSH);
		const phone = test.info().project.name === "phone";
		const widths = phone
			? [page.viewportSize()?.width ?? 0]
			: [1280, 640, 720, 800];
		const bar = page.locator("[data-page-bar]");
		const toRead = bar
			.getByTestId("to-read")
			.filter({ hasText: /\d+ to read/ });
		const measure = async () => {
			const out: number[] = [];
			for (const w of widths) {
				if (!phone) await page.setViewportSize({ width: w, height: 900 });
				out.push(await bar.evaluate((el) => el.getBoundingClientRect().height));
			}
			return out;
		};
		await open(`?head=${head}&from=branch`);
		await expect(toRead).toBeVisible(GIT_WAIT);
		await expect(chip(page)).toHaveAccessibleName(/^All, /);
		const allWith = await measure();
		await chapterItem(page, 1).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${id(ids, long)}`));
		// A chapter's page counts the chapter: the PR's "to read" isn't there.
		await expect(chip(page)).toHaveAccessibleName(/^1 A chapter title/);
		const chapterWith = await measure();
		// Without the chip: the review's answer as one with no chapters.
		await page.route(
			(url) => /\/review$/.test(url.pathname),
			async (route) => {
				const res = await route.fetch();
				const body = await res.json();
				delete body.chapters;
				await route.fulfill({ response: res, json: body });
			},
		);
		await open(`?head=${head}&from=branch`);
		await expect(chip(page)).toHaveCount(0);
		await expect(toRead).toBeVisible(GIT_WAIT);
		const without = await measure();
		console.log(
			`crowded bar (${test.info().project.name}) at ${widths.join(", ")} px: without ${without.join(", ")}, All with the chip ${allWith.join(", ")}, a chapter ${chapterWith.join(", ")}`,
		);
		if (!phone) expect(without).toEqual(widths.map(() => 45));
		expect(allWith).toEqual(without);
		expect(chapterWith).toEqual(without);
	});

	/**
	 * A conversation asked on PS 1's a.ts line 3 (Core's), PS 1 started by
	 * a mark, a push, and the head's full diff on screen with the split
	 * carried to it; the split reads held from then on, so a version move
	 * gets its files before its split.
	 */
	async function askedOnPs1(f: Pick<Fixtures, "page" | "pr" | "agentCrb">) {
		const { page } = f;
		await installClock(page);
		const p = await f.pr(fixture);
		const s = await f.agentCrb({
			scenario: {
				agent: { name: "Fake Agent", version: "9.9.9" },
				answers: [{ text: "It renames alpha 3." }],
			},
		});
		await page.route(/\/agent\/threads\/[^/]+\/seen$/, () => {});
		await page.goto(reviewPage(s.url, "files"));
		await expect(progress(page)).toBeVisible(GIT_WAIT);
		const a = fileSection(page, "src/a.ts");
		await cardToggle(a).click();
		const asked = await ask(page, a, 3, "Asked on PS1");
		await expect(asked.getByTestId("agent-message-ai")).toHaveText(
			"It renames alpha 3.",
		);
		const agent = await joinAgent(page, s.url);
		const ids = await splitWith(agent, TWO);
		// A mark starts PS 1.
		await marksReady(page, a);
		await boxes(a).first().click();
		await marksStored(page);
		const open = async (search = "") => {
			await page.goto(reviewPage(s.url, "files", search));
			await expect(progress(page)).toBeVisible(GIT_WAIT);
		};
		const head = await pushed(p, open);
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		const hold = () =>
			page.route(/\/api\/r\/[^/]+\/chapters(\?|$)/, async (route) => {
				await held;
				await route.continue();
			});
		return { ids, agent, head, open, hold, release };
	}

	/** On `section`'s card of a.ts: the conversation's Comment on GitHub. */
	async function commentFrom(page: Page, section: string) {
		const a = card(page, section, "src/a.ts");
		if ((await cardToggle(a).getAttribute("aria-expanded")) !== "true")
			await cardToggle(a).click();
		await expect(row(a, 3)).toBeVisible(GIT_WAIT);
		await row(a, 3).getByTestId("agent-bubble").click();
		const comment = a
			.getByTestId("agent-thread")
			.filter({ hasText: "Asked on PS1" })
			.getByRole("button", { name: "Comment on GitHub" });
		await expect(comment).not.toHaveAttribute("aria-disabled", "true");
		await comment.click();
	}

	/** PS 1 on screen, its split held: the page waits, nothing opened. */
	async function waitsForSplit(page: Page) {
		await expect(page).toHaveURL(/[?&]ps=1(&|$)/);
		await expect(page.getByTestId("chapter-page-loading")).toBeVisible();
		await expect(page.locator("section[data-card]")).toHaveCount(0);
		await expect(page.getByTestId("new-thread")).toHaveCount(0);
	}

	test("a comment on a conversation asked on PS 1, from a chapter's page of the head: PS 1's split comes after its files, then that chapter's card of the file opens with the composer", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.slow();
		const { ids, head, open, hold, release } = await askedOnPs1({
			page,
			pr,
			agentCrb,
		});
		const core = id(ids, "Core");
		await open(`?head=${head}&from=branch&chapter=${core}`);
		await expect(card(page, core, "src/a.ts")).toBeVisible(GIT_WAIT);
		await hold();
		await commentFrom(page, core);
		await waitsForSplit(page);
		expect(new URL(page.url()).searchParams.get("chapter")).toBe(core);
		release();
		const a = card(page, core, "src/a.ts");
		await expect(cardToggle(a)).toHaveAttribute("aria-expanded", "true");
		await expect(a.getByTestId("new-thread")).toContainText("line 3, new");
		await expect(page.getByTestId("chapter-gone-hint")).toHaveCount(0);
		expect(new URL(page.url()).searchParams.get("chapter")).toBe(core);
	});

	test("a comment on a conversation asked on PS 1, from a chapter's page of the head, PS 1's split replaced meanwhile without that chapter: All, the gone hint, the file open with the composer", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.slow();
		const { ids, agent, head, open, hold, release } = await askedOnPs1({
			page,
			pr,
			agentCrb,
		});
		const core = id(ids, "Core");
		await open(`?head=${head}&from=branch&chapter=${core}`);
		await expect(card(page, core, "src/a.ts")).toBeVisible(GIT_WAIT);
		// The agent replaces PS 1's split under the page: new chapters, Core
		// none of them (the head's page still shows the split it read).
		await splitWith(
			agent,
			[
				{ title: "Again", files: [whole("src/a.ts"), whole("src/b.ts")] },
				{ title: "Others", files: [whole("src/c.ts"), whole("src/d.ts")] },
			],
			{ replace: true },
		);
		await hold();
		await commentFrom(page, core);
		await waitsForSplit(page);
		release();
		await expect(page.getByTestId("chapter-gone-hint")).toBeVisible();
		await expect
			.poll(() => new URL(page.url()).searchParams.get("chapter"))
			.toBeNull();
		const a = fileSection(page, "src/a.ts");
		await expect(a.getByTestId("new-thread")).toContainText("line 3, new");
		await expect(
			a.getByRole("button", { name: "Collapse file" }),
		).toBeVisible();
	});
});

/** The review threads the fake GitHub holds for the PR. */
function storedThreads(p: Pr) {
	const s = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	return (s.prs[p.number]?.graphql?.reviewThreads ?? []) as {
		path: string;
		line: number;
	}[];
}

/** Selects columns `from`–`to` of new line `n` in the card `root` (a CSS selector). */
async function selectText(
	page: Page,
	root: string,
	n: number,
	from: number,
	to: number,
) {
	const cell = `${root} tr[data-new-no="${n}"] > [data-code-cell][data-side="RIGHT"] [data-code]`;
	await page.locator(`${cell} span[style]`).first().waitFor();
	await page.evaluate(
		({ cell, from, to }) => {
			const code = document.querySelector(cell);
			if (!code) throw new Error("no line");
			const at = (col: number): [Node, number] => {
				const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
				let left = col;
				for (let t = walker.nextNode(); t; t = walker.nextNode()) {
					const len = (t as Text).data.length;
					if (left <= len) return [t, left];
					left -= len;
				}
				throw new Error("past the line");
			};
			(document.activeElement as HTMLElement | null)?.blur();
			const pointerType = navigator.maxTouchPoints > 0 ? "touch" : "mouse";
			document.dispatchEvent(
				new PointerEvent("pointerdown", { bubbles: true, pointerType }),
			);
			const range = document.createRange();
			range.setStart(...at(from));
			range.setEnd(...at(to));
			const selection = document.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			document.dispatchEvent(
				new PointerEvent("pointerup", { bubbles: true, pointerType }),
			);
		},
		{ cell, from, to },
	);
}
