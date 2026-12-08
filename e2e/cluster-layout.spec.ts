import { execFileSync } from "node:child_process";
import type { Locator, Page } from "@playwright/test";
import { newEvent, serializeCommitMessage } from "../src/server/review/events";
import { AGENT_POLL_MS } from "../src/shared/agent";
import { testGitEnv } from "../test/git-fixture";
import { expect, test } from "./agent-ui";
import {
	expectNoPageOverflow,
	fileAction,
	fileSection,
	marksStored,
	openFiles,
	progress,
	setSwitch,
	sideBySide,
	tapHeight,
	tapWidth,
} from "./files-ui";
import { installClock, type Pr, placedBox, reloadClosed } from "./fixtures";

/*
 * Split and merge review clusters (CAR-240), end to end: the Advanced
 * setting's split (which merges what it spans) and reset; a layout shown with Advanced off; the
 * agent's split over MCP; a layout carried to the next push; the since
 * view; the phone. And the invariant (the owner, 2026-11-22): "no matter
 * what cluster splits the user or the AI makes, it's impossible for a
 * changed line not to appear in the PR diff… Even if a malicious user
 * tries to hide a change, I want it to be impossible": forged layout
 * events written straight into the review's ref.
 */

const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: Record<number, string | string[] | null>) =>
	text(
		ls.flatMap((line, i) => {
			const e = at[i + 1];
			return e === undefined ? [line] : e === null ? [] : e;
		}),
	);

const FILE = "src/split.ts";
const OTHER = "src/other.ts";
const core = lines(40, "core");
const block = lines(10, "added");
const other = lines(6, "other");

/**
 * split.ts: ten lines added after core 10 (new 11–20: one cluster by
 * default) and core 30 changed (old 30, new 40: a cluster of its own);
 * other.ts: one line changed. 14 changed lines in all.
 */
const fixture = {
	base: { [FILE]: text(core), [OTHER]: text(other) },
	files: [
		{
			message: "a block and a change",
			files: {
				[FILE]: edit(core, { 10: ["core 10", ...block], 30: "core 30 v1" }),
				[OTHER]: edit(other, { 2: "other 2 v1" }),
			},
		},
	],
};
const ALL_LINES = 14;

/**
 * For a step that waits on git in crb's child processes (the head check's
 * fetch, the engine's answer, another patch set's snapshot): on a loaded
 * machine these pass the expects' 10 s default; a missing answer still fails.
 */
const GIT_WAIT = { timeout: 30_000 };

const rowSelector = (side: "LEFT" | "RIGHT", n: number) =>
	`tr[data-testid="diff-line"][data-${side === "LEFT" ? "old" : "new"}-no="${n}"]`;
const row = (section: Locator, side: "LEFT" | "RIGHT", n: number) =>
	section.locator(rowSelector(side, n));
/** The `<tbody>` holding `side` `n`'s row. */
const bodyOf = (section: Locator, side: "LEFT" | "RIGHT", n: number) =>
	section.locator(`tbody:has(> ${rowSelector(side, n)})`);
const boxes = (section: Locator) =>
	section.getByRole("checkbox", { name: "Mark cluster reviewed" });
const bar = (page: Page) => page.getByTestId("selection-bar");
const splitButton = (page: Page) =>
	bar(page).getByRole("button", { name: "Split cluster" });

/**
 * Each cluster box's changed rows, top down (`n14` added on new line 14,
 * `o30` removed from old line 30): a box starts at the tbody holding its
 * checkbox and takes every changed row up to the next box's.
 */
const boxRows = (section: Locator) =>
	section.evaluate((el) => {
		const groups: string[][] = [];
		for (const body of el.querySelectorAll("tbody")) {
			if (
				body.querySelector(
					'input[type="checkbox"][aria-label="Mark cluster reviewed"]',
				)
			) {
				groups.push([]);
			}
			const group = groups.at(-1);
			if (!group) continue;
			for (const tr of body.querySelectorAll('tr[data-testid="diff-line"]')) {
				const kind = tr.getAttribute("data-kind");
				const oldNo = tr.getAttribute("data-old-no");
				const newNo = tr.getAttribute("data-new-no");
				if (kind === "add") group.push(`n${newNo}`);
				else if (kind === "del") group.push(`o${oldNo}`);
				else if (kind !== "context") {
					// Side by side: a pair row holds either side's line.
					if (oldNo) group.push(`o${oldNo}`);
					if (newNo) group.push(`n${newNo}`);
				}
			}
		}
		return groups;
	});

/**
 * Every changed row the section shows (unified or side by side), sorted:
 * only rows a reviewer can see (rendered, not `display: none`, `hidden`,
 * `visibility: hidden` or fully transparent, nor inside a collapsed box),
 * so a row that is in the page but hidden counts as missing.
 */
const shownChanged = (section: Locator) =>
	section.evaluate((el) =>
		[...el.querySelectorAll('tr[data-testid="diff-line"]')]
			.filter((tr) =>
				tr.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
			)
			.flatMap((tr) => {
				const kind = tr.getAttribute("data-kind");
				if (kind === "add") return [`n${tr.getAttribute("data-new-no")}`];
				if (kind === "del") return [`o${tr.getAttribute("data-old-no")}`];
				if (kind === "context") return [];
				// Side by side: a pair row holds either side's line, or both.
				const oldNo = tr.getAttribute("data-old-no");
				const newNo = tr.getAttribute("data-new-no");
				return [
					...(oldNo ? [`o${oldNo}`] : []),
					...(newNo ? [`n${newNo}`] : []),
				];
			})
			.sort(),
	);

const range = (side: "n" | "o", from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => `${side}${from + i}`);

/** git's changed rows of `path` between the PR's merge base and its head. */
function gitChanged(p: Pr, path: string): string[] {
	const diff = execFileSync(
		"git",
		["diff", "-U0", "--no-color", p.mergeBase, p.head(), "--", path],
		{ cwd: p.repo.path, encoding: "utf8", env: testGitEnv() },
	);
	const out: string[] = [];
	let o = 0;
	let n = 0;
	for (const line of diff.split("\n")) {
		const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (h) {
			o = Number(h[1]);
			n = Number(h[2]);
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			out.push(`o${o++}`);
		} else if (line.startsWith("+") && !line.startsWith("+++")) {
			out.push(`n${n++}`);
		}
	}
	return out.sort();
}

async function expand(page: Page, path: string): Promise<Locator> {
	const section = fileSection(page, path);
	await section.getByRole("button", { name: "Expand file" }).click();
	await expect(section.getByTestId("diff-line").first()).toBeVisible();
	return section;
}

/** Opens Files changed counting lines, Advanced as asked, and expands FILE. */
async function open(page: Page, url: string, advancedOn = true) {
	await openFiles(page, url, "Lines");
	if (advancedOn) await setSwitch(page, "Enable Advanced Features", true);
	return expand(page, FILE);
}

/** Picks rows `from`..`to` on one side by their numbers (a tap extends on a phone). */
async function pick(
	section: Locator,
	side: "LEFT" | "RIGHT",
	from: number,
	to: number,
	isMobile: boolean,
) {
	const number = (n: number) =>
		row(section, side, n)
			.getByTestId(side === "LEFT" ? "old" : "new")
			.first();
	if (isMobile) {
		await number(from).tap();
		await number(to).tap();
	} else {
		await number(from).click();
		await number(to).click({ modifiers: ["Shift"] });
	}
	await expect(section.locator("tr[data-picked]")).toHaveCount(to - from + 1);
}

/** Picks new 14–16 and splits: three boxes in the block, four in the file. */
async function split14to16(page: Page, section: Locator, isMobile: boolean) {
	await expect(boxes(section)).toHaveCount(2);
	await pick(section, "RIGHT", 14, 16, isMobile);
	await splitButton(page).click();
	await expect(boxes(section)).toHaveCount(4);
	await expect(section.locator("tr[data-picked]")).toHaveCount(0);
	expect(await boxRows(section)).toEqual([
		range("n", 11, 13),
		range("n", 14, 16),
		range("n", 17, 20),
		["o30", "n40"],
	]);
}

/** Ticks the box of the cluster holding `side` `n`. */
async function tick(section: Locator, side: "LEFT" | "RIGHT", n: number) {
	const box = bodyOf(section, side, n).getByRole("checkbox", {
		name: "Mark cluster reviewed",
	});
	await placedBox(box);
	await box.click();
}

const linesProgress = (page: Page, reviewed: number, total = ALL_LINES) =>
	expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		new RegExp(`\\b${reviewed} / ${total} lines reviewed`),
	);

test("Advanced on: pick lines 14–16, Split cluster → three boxes; ticking the middle marks only 14–16", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const section = await open(page, s.url);
	await split14to16(page, section, isMobile);
	await tick(section, "RIGHT", 14);
	await linesProgress(page, 3);
	for (const n of [14, 15, 16]) {
		await expect(row(section, "RIGHT", n)).toHaveAttribute("data-reviewed");
	}
	for (const n of [11, 12, 13, 17, 18, 19, 20, 40]) {
		await expect(row(section, "RIGHT", n)).not.toHaveAttribute("data-reviewed");
	}
	await expect(boxes(section)).toHaveCount(4);
	for (const [i, checked] of [false, true, false, false].entries()) {
		if (checked) await expect(boxes(section).nth(i)).toBeChecked();
		else await expect(boxes(section).nth(i)).not.toBeChecked();
	}
	// The split and the mark are stored: after a reload, the same.
	await marksStored(page);
	await reloadClosed(page);
	await expect(progress(page)).toBeVisible();
	const again = await expand(page, FILE);
	expect(await boxRows(again)).toEqual([
		range("n", 11, 13),
		range("n", 14, 16),
		range("n", 17, 20),
		["o30", "n40"],
	]);
	await linesProgress(page, 3);
	await expectNoPageOverflow(page);
});

test("Split cluster across boundaries merges: picked across a cut, then across the unchanged lines between hunks (owner, 2026-12-06)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const section = await open(page, s.url);
	await split14to16(page, section, isMobile);
	// No join button anywhere: merging is picking across and the scissors.
	await expect(
		section.getByRole("button", { name: "Merge clusters" }),
	).toHaveCount(0);
	// Picked across the cut above 14: one cluster again there.
	await pick(section, "RIGHT", 11, 16, isMobile);
	await splitButton(page).click();
	await expect(boxes(section)).toHaveCount(3);
	expect(await boxRows(section)).toEqual([
		range("n", 11, 16),
		range("n", 17, 20),
		["o30", "n40"],
	]);
	// Picked from 17 down to the change below, across the unchanged lines
	// between the hunks: one cluster across the gap.
	if (isMobile) {
		await row(section, "RIGHT", 17).getByTestId("new").first().tap();
		await row(section, "RIGHT", 40).getByTestId("new").first().tap();
	} else {
		await row(section, "RIGHT", 17).getByTestId("new").first().click();
		await row(section, "RIGHT", 40)
			.getByTestId("new")
			.first()
			.click({ modifiers: ["Shift"] });
	}
	await expect(row(section, "RIGHT", 17)).toHaveAttribute("data-picked");
	await expect(row(section, "RIGHT", 40)).toHaveAttribute("data-picked");
	await splitButton(page).click();
	await expect(boxes(section)).toHaveCount(2);
	expect(await boxRows(section)).toEqual([
		range("n", 11, 16),
		[...range("n", 17, 20), "o30", "n40"],
	]);
	// One tick reviews the joined one; nothing was marked by the edits.
	await linesProgress(page, 0);
	await tick(section, "RIGHT", 17);
	await linesProgress(page, 6);
});

test("reset in the header returns to the default layout; marks stay", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const section = await open(page, s.url);
	const reset = section.getByRole("button", {
		name: "Reset clusters",
		exact: true,
	});
	// The default layout: nothing to reset.
	await expect(reset).toHaveCount(0);
	await split14to16(page, section, isMobile);
	await tick(section, "RIGHT", 14);
	await linesProgress(page, 3);
	await fileAction(section, "Reset clusters");
	await expect(boxes(section)).toHaveCount(2);
	expect(await boxRows(section)).toEqual([range("n", 11, 20), ["o30", "n40"]]);
	await expect(reset).toHaveCount(0);
	// The marks stay on their lines: the block is partly reviewed.
	await linesProgress(page, 3);
	for (const n of [14, 15, 16]) {
		await expect(row(section, "RIGHT", n)).toHaveAttribute("data-reviewed");
	}
	await expect(row(section, "RIGHT", 13)).not.toHaveAttribute("data-reviewed");
	await expect(boxes(section).first()).not.toBeChecked();
});

test("Advanced off: no scissors or reset, but a stored custom layout still shows", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const section = await open(page, s.url);
	await split14to16(page, section, isMobile);
	await setSwitch(page, "Enable Advanced Features", false);
	await expect(boxes(section)).toHaveCount(4);
	expect(await boxRows(section)).toEqual([
		range("n", 11, 13),
		range("n", 14, 16),
		range("n", 17, 20),
		["o30", "n40"],
	]);
	await expect(
		section.getByRole("button", { name: "Reset clusters", exact: true }),
	).toHaveCount(0);
	// Picked lines get the bar, without the scissors.
	await pick(section, "RIGHT", 12, 13, isMobile);
	await expect(
		bar(page).getByRole("button", { name: "Comment" }),
	).toBeVisible();
	await expect(splitButton(page)).toHaveCount(0);
	// Reloaded, still the stored layout.
	await reloadClosed(page);
	await expect(progress(page)).toBeVisible();
	const again = await expand(page, FILE);
	await expect(boxes(again)).toHaveCount(4);
});

/** Five rewritten pairs: old 12–16 → new 12–16, one cluster. */
const FIVE_PAIRS = {
	base: { [FILE]: text(core) },
	files: [
		{
			message: "rewrite",
			files: {
				[FILE]: edit(core, {
					12: "core 12 v1",
					13: "core 13 v1",
					14: "core 14 v1",
					15: "core 15 v1",
					16: "core 16 v1",
				}),
			},
		},
	],
};

test("side by side: a range picked on the old numbers splits exactly the rows it covers, both columns (owner, 2026-12-07)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(FIVE_PAIRS);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await setSwitch(page, "Enable Advanced Features", true);
	await sideBySide(page, true);
	const section = await expand(page, FILE);
	await expect(boxes(section)).toHaveCount(1);
	// Old 13–15 picked: the rows they are on (owner, 2026-12-06: "split by
	// the rows you see"), both columns. The other column's lines on those
	// rows show outlined before the scissors (never picked: Comment keeps
	// the pick's lines); nothing outside the rows.
	const number = (side: "LEFT" | "RIGHT", n: number) =>
		row(section, side, n)
			.getByTestId(side === "LEFT" ? "old" : "new")
			.first();
	if (isMobile) {
		await number("LEFT", 13).tap();
		await number("LEFT", 15).tap();
	} else {
		await number("LEFT", 13).click();
		await number("LEFT", 15).click({ modifiers: ["Shift"] });
	}
	const cellsWith = (attr: string) =>
		section.evaluate(
			(el, attr) =>
				[...el.querySelectorAll(`td[data-testid="code"][${attr}]`)]
					.map((td) => {
						const tr = td.closest("tr");
						return td.getAttribute("data-side") === "LEFT"
							? `o${tr?.getAttribute("data-old-no")}`
							: `n${tr?.getAttribute("data-new-no")}`;
					})
					.sort(),
			attr,
		);
	await expect
		.poll(() => cellsWith("data-split-preview"))
		.toEqual(["n13", "n14", "n15"]);
	expect(await cellsWith("data-picked")).toEqual(["o13", "o14", "o15"]);
	await splitButton(page).click();
	await expect(boxes(section)).toHaveCount(3);
	// The cluster is exactly the picked rows, each pair still on its row;
	// the rows above and below keep theirs.
	expect(await boxRows(section)).toEqual([
		["o12", "n12"],
		["o13", "n13", "o14", "n14", "o15", "n15"],
		["o16", "n16"],
	]);
	for (const n of [12, 13, 14, 15, 16]) {
		await expect(
			section.locator(`tr[data-testid="diff-line"][data-old-no="${n}"]`),
		).toHaveAttribute("data-new-no", `${n}`);
	}
	// Every changed line still shows, once.
	expect(await shownChanged(section)).toEqual(
		[...range("o", 12, 16), ...range("n", 12, 16)].sort(),
	);
	// Unified, the same boxes (unified's own order inside each).
	await sideBySide(page, false);
	expect(await boxRows(section)).toEqual([
		["o12", "n12"],
		["o13", "o14", "o15", "n13", "n14", "n15"],
		["o16", "n16"],
	]);
	await expectNoPageOverflow(page);
});

test("unified: old lines alone picked inside a rewrite split exactly as shown (owner, 2026-12-07)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(FIVE_PAIRS);
	const s = await startCrb();
	const section = await open(page, s.url);
	await expect(boxes(section)).toHaveCount(1);
	// Unified shows the five removed lines, then the five added ones.
	expect(await boxRows(section)).toEqual([
		[...range("o", 12, 16), ...range("n", 12, 16)],
	]);
	await pick(section, "LEFT", 13, 15, isMobile);
	await splitButton(page).click();
	await expect(boxes(section)).toHaveCount(3);
	// Exactly old 13–15; the added lines shown after them stay after.
	expect(await boxRows(section)).toEqual([
		["o12"],
		["o13", "o14", "o15"],
		["o16", ...range("n", 12, 16)],
	]);
	expect(await shownChanged(section)).toEqual(
		[...range("o", 12, 16), ...range("n", 12, 16)].sort(),
	);
	// Ticking the middle box marks old 13–15 only.
	await tick(section, "LEFT", 13);
	await expect(section.locator("tr[data-reviewed]")).toHaveCount(3);
	for (const n of [13, 14, 15]) {
		await expect(row(section, "LEFT", n)).toHaveAttribute("data-reviewed");
	}
	await expectNoPageOverflow(page);
});

test("rendered Markdown: a cluster merged across unchanged blocks is one block, one box, its bar through them; no row overflows a phone", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const DOC = "docs/guide.md";
	const paras = ["P1", "P2", "P3", "P4", "P5", "P6"].map(
		(p) => `${p} stays the same, a paragraph long enough to wrap on a phone.`,
	);
	const doc = (first: string, last: string) =>
		text(["# Guide", "", first, "", ...paras.flatMap((p) => [p, ""]), last]);
	await pr({
		base: { [DOC]: doc("Alpha old.", "Omega old.") },
		files: [
			{
				message: "two edits",
				files: { [DOC]: doc("Alpha new.", "Omega new.") },
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await setSwitch(page, "Enable Advanced Features", true);
	const section = fileSection(page, DOC);
	await section.getByRole("button", { name: "Expand file" }).click();
	const view = (name: "Rendered" | "Text") =>
		section
			.getByRole("group", { name: "View" })
			.getByRole("button", { name, exact: true });
	await view("Text").click();
	await expect(boxes(section)).toHaveCount(2);
	// Old 3 to new 17, across the unchanged lines between the hunks.
	const from = row(section, "LEFT", 3).getByTestId("old").first();
	const to = row(section, "RIGHT", 17).getByTestId("new").first();
	if (isMobile) {
		await from.tap();
		await to.tap();
	} else {
		await from.click();
		await to.click({ modifiers: ["Shift"] });
	}
	await splitButton(page).click();
	await expect(boxes(section)).toHaveCount(1);
	await view("Rendered").click();
	const md = section.getByTestId("md-doc");
	await expect(md).toBeVisible();
	// One box, on the first part; the unchanged blocks between (folded) on
	// the cluster's bar.
	await expect(md.getByTestId("md-box")).toHaveCount(1);
	await expect(
		md
			.getByTestId("md-block")
			.filter({ hasText: "Alpha" })
			.getByTestId("md-box"),
	).toHaveCount(1);
	await expect(
		md.locator("[data-inside]").filter({ has: page.getByTestId("md-fold") }),
	).toHaveCount(1);
	// A screenshot for a design check, with DESIGN_SHOTS set (a directory).
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await md.screenshot({
			path: `${shots}/md-merged-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	// Nothing wider than the page.
	await expectNoPageOverflow(page);
	const width = page.viewportSize()?.width ?? 0;
	for (const r of await md.locator(".md-row, .md-fold-row").all()) {
		const b = await r.boundingBox();
		if (b) expect(b.x + b.width).toBeLessThanOrEqual(width + 0.5);
	}
});

test.describe("on crb's own serve", () => {
	// Reads and writes the review's ref in crb's clone; the agent's config.
	test.use({ crbServer: "own" });

	test("forged cluster-layout events can't hide a line", async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		const p = await pr(fixture);
		const s = await startCrb();
		const section = await open(page, s.url);
		// A layout of the reviewer's first: the progress ref and its patch set.
		await split14to16(page, section, isMobile);
		await marksStored(page);
		const clone = s.cloneOf(p.ownerRepo);
		const git = (args: string[], input?: string) =>
			execFileSync("git", args, {
				cwd: clone,
				input,
				encoding: "utf8",
				env: {
					...testGitEnv(),
					GIT_AUTHOR_NAME: "mallory",
					GIT_AUTHOR_EMAIL: "mallory@crb",
					GIT_COMMITTER_NAME: "mallory",
					GIT_COMMITTER_EMAIL: "mallory@crb",
				},
			}).trim();
		const ref = git([
			"for-each-ref",
			"--format=%(refname)",
			"refs/crb/reviews/*/reviewers/*/progress",
		]);
		expect(ref).toMatch(/^refs\/crb\//);
		const slug = ref.split("/")[5] as string;
		const stored = git(["log", "-1", "--format=%B", ref])
			.split("\n")
			.filter((l) => l.startsWith("{"))
			.map((l) => JSON.parse(l) as { type: string; patchset?: string })
			.find((e) => e.type === "cluster-layout");
		const patchset = stored?.patchset ?? "";
		expect(patchset).not.toBe("");

		// A two-sided cut on one side's line (the other side at its end).
		const cut = (side: "o" | "n", line: number) => ({
			o: side === "o" ? line : null,
			n: side === "n" ? line : null,
			by: "mallory",
		});
		const layout = (
			cuts: unknown,
			joins: unknown,
			path = FILE,
			by: "human" | "ai" | "auto" = "human",
		) =>
			newEvent(
				"cluster-layout",
				slug,
				{ patchset, path, cuts, joins } as never,
				by,
			) as unknown as Record<string, unknown>;
		// Each cut on every changed row of the block: one box a line.
		const everyRow = range("n", 11, 20).map((r) =>
			cut("n", Number(r.slice(1))),
		);
		const events = [
			// The one well-formed event: a cut above new 18 that takes, among
			// entries that must do nothing: cuts on context lines (new 5, 25),
			// on rows past the file's end and on other.ts's changed row (new 2
			// here is context), and joins that span lines nobody joined (the
			// block's first row to the change below it, past a whole cluster;
			// two context lines).
			layout(
				[
					cut("n", 18),
					cut("n", 5),
					cut("n", 25),
					cut("n", 900),
					cut("o", 900),
					cut("n", 2),
				],
				[
					{ after: ["n", 11], before: ["o", 30], by: "mallory" },
					{ after: ["n", 3], before: ["n", 7], by: "mallory" },
					{ after: ["n", 20], before: ["n", 40], by: "mallory" },
				],
			),
			// Later events, each dropped whole (were one read, it would win):
			// 2,001 entries;
			layout(
				Array.from({ length: 2001 }, (_, i) => cut("n", 11 + (i % 10))),
				[],
			),
			// a state on the event, lines, reviewed;
			{ ...layout(everyRow, []), state: "reviewed" },
			{ ...layout(everyRow, []), lines: [11, 12, 13] },
			{ ...layout(everyRow, []), reviewed: true },
			// a state inside an entry;
			layout([{ ...cut("n", 12), state: "reviewed" }], []),
			// written by "auto" (only a human or an AI lays out);
			layout(everyRow, [], FILE, "auto"),
			// by "ai" with no agent named;
			layout(everyRow, [], FILE, "ai"),
			// rows that don't parse;
			layout([cut("n", 0)], []),
			layout([{ o: "x", n: 12, by: "m" }], []),
			layout([{ o: null, n: 1.5, by: "m" }], []),
			layout([{ o: null, n: -3, by: "m" }], []),
			layout([{ o: null, by: "m" }], []),
			layout([{ before: ["n", 12], by: "m" }], []),
			layout([{ o: null, n: 12, by: "m".repeat(200) }], []),
			// a reset with a state on it;
			{ ...layout(null, null), state: "reviewed" },
			// another file's layout with a state, and one by auto.
			{ ...layout([cut("n", 2)], [], OTHER), state: "reviewed" },
			layout([cut("n", 2)], [], OTHER, "auto"),
		];
		const tree = git(["hash-object", "-w", "-t", "tree", "/dev/null"]);
		const commit = git(
			["commit-tree", tree, "-p", ref],
			serializeCommitMessage("crb: laid out", events as never),
		);
		git(["update-ref", ref, commit]);

		await reloadClosed(page);
		await expect(progress(page)).toBeVisible();
		const again = await expand(page, FILE);
		// Only the well-formed event's one valid cut took: two boxes in the
		// block, the change below its own.
		await expect(boxes(again)).toHaveCount(3);
		expect(await boxRows(again)).toEqual([
			range("n", 11, 17),
			range("n", 18, 20),
			["o30", "n40"],
		]);
		// Every changed line git has is a row on the page, none reviewed.
		expect(await shownChanged(again)).toEqual(gitChanged(p, FILE));
		await expect(again.locator("tr[data-reviewed]")).toHaveCount(0);
		for (const box of await boxes(again).all()) {
			await expect(box).not.toBeChecked();
		}
		const otherSection = await expand(page, OTHER);
		expect(await shownChanged(otherSection)).toEqual(gitChanged(p, OTHER));
		await expect(otherSection.locator("tr[data-reviewed]")).toHaveCount(0);
		// The header and the server's counts: 0 reviewed, git's total.
		const total = gitChanged(p, FILE).length + gitChanged(p, OTHER).length;
		expect(total).toBe(ALL_LINES);
		await linesProgress(page, 0, total);
		const u = new URL(s.url);
		const id = u.pathname.split("/").at(-1);
		const view = (await (
			await fetch(`${u.origin}/api/r/${id}/review${u.search}`)
		).json()) as {
			progress: { lines: { total: number; reviewed: number } };
		};
		expect(view.progress.lines).toMatchObject({ total, reviewed: 0 });
	});

	test("an agent split shows on the page without a reload", async ({
		page,
		pr,
		agentCrb,
	}) => {
		await installClock(page);
		const p = await pr(fixture);
		const s = await agentCrb();
		const section = await open(page, s.url, false);
		await expect(boxes(section)).toHaveCount(2);
		const { token, mcp } = await join(page, s.url);
		const before = p.ghLog();
		const out = await callTool(mcp, "split", {
			token,
			path: FILE,
			from: { side: "RIGHT", line: 14 },
			to: { side: "RIGHT", line: 16 },
		});
		expect(out.layout).toBe("custom");
		// The next agent-status poll says the layout moved: the page reads it.
		await expect(async () => {
			await page.clock.fastForward(AGENT_POLL_MS);
			await expect(boxes(section)).toHaveCount(4, { timeout: 2_000 });
		}).toPass();
		expect(await boxRows(section)).toEqual([
			range("n", 11, 13),
			range("n", 14, 16),
			range("n", 17, 20),
			["o30", "n40"],
		]);
		await linesProgress(page, 0);
		// Nothing went to GitHub.
		expect(p.ghLog().slice(before.length)).not.toMatch(
			/mutation|-X (POST|PATCH|PUT|DELETE)/,
		);
	});
});

test("a second push carries the split where the lines survive", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	const section = await open(page, s.url);
	await split14to16(page, section, isMobile);
	await marksStored(page);
	// PS2: three lines on top move the block (and its cut) down by three.
	p.moveHead({
		message: "PS2",
		files: {
			[FILE]: edit(core, {
				1: ["top 1", "top 2", "top 3", "core 1"],
				10: ["core 10", ...block],
				30: "core 30 v1",
			}),
		},
	});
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
	// The whole change against the branch, not only what PS2 changed.
	await page.keyboard.press("Control+Shift+[");
	await expect(
		page
			.getByTestId("ps-node-branch")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
	const ps2 = await expand(page, FILE);
	await expect(boxes(ps2)).toHaveCount(5, GIT_WAIT);
	expect(await boxRows(ps2)).toEqual([
		range("n", 1, 3),
		range("n", 14, 16),
		range("n", 17, 19),
		range("n", 20, 23),
		["o30", "n43"],
	]);
});

test("since view: a piece crossing a cut shows as two boxes", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	const ps1 = fileSection(page, FILE);
	await fileAction(ps1, "Mark remaining reviewed");
	await marksStored(page);
	// PS2 reworks added 3–7 (new 13–17): one piece in the since view.
	p.moveHead({
		message: "PS2",
		files: {
			[FILE]: edit(core, {
				10: [
					"core 10",
					...block.map((l, i) => (i >= 2 && i <= 6 ? `${l} v2` : l)),
				],
				30: "core 30 v1",
			}),
		},
	});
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
	const section = fileSection(page, FILE);
	await expect(
		section
			.locator('[data-testid="since-chips"] [data-testid="kind-chip"]')
			.first(),
	).toBeVisible(GIT_WAIT);
	await setSwitch(page, "Enable Advanced Features", true);
	await section.getByRole("button", { name: "Expand file" }).click();
	await expect(section.getByTestId("diff-line").first()).toBeVisible();
	await expect(boxes(section)).toHaveCount(1);
	expect(await boxRows(section)).toEqual([
		["o13", "o14", "o15", "o16", "o17", ...range("n", 13, 17)],
	]);
	// Split at PS2's new 15–17: the cut above 15 crosses the piece.
	await pick(section, "RIGHT", 15, 17, isMobile);
	await splitButton(page).click();
	await expect(boxes(section)).toHaveCount(2, GIT_WAIT);
	// The piece is cut in two at the new cut above 15. PS1's lines (the
	// since view's old side) are no row of the layout: each goes with the
	// line that replaced it, as the word marks pair them (owner,
	// 2026-12-06), so old 15–17 sit with new 15–17.
	expect(await boxRows(section)).toEqual([
		["o13", "o14", "n13", "n14"],
		["o15", "o16", "o17", ...range("n", 15, 17)],
	]);
	// Nothing marked by the split: both boxes are left to review.
	for (const box of await boxes(section).all()) {
		await expect(box).not.toBeChecked();
	}
});

test("phone: the scissors are a 40px target; a split doesn't widen the page", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(!isMobile, "the phone project's");
	await page.setViewportSize({ width: 360, height: 780 });
	await pr(fixture);
	const s = await startCrb();
	const section = await open(page, s.url);
	await pick(section, "RIGHT", 14, 16, isMobile);
	const scissors = splitButton(page);
	await expect(scissors).toBeVisible();
	const sb = await scissors.boundingBox();
	expect(sb?.width ?? 0).toBeGreaterThanOrEqual(40);
	expect(sb?.height ?? 0).toBeGreaterThanOrEqual(40);
	expect(await tapWidth(scissors)).toBeGreaterThanOrEqual(40);
	expect(await tapHeight(scissors)).toBeGreaterThanOrEqual(40);
	await scissors.tap();
	await expect(boxes(section)).toHaveCount(4);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
	await expectNoPageOverflow(page);
});

/** The review's /mcp endpoint, with its access key when it has one. */
function mcpUrl(reviewUrl: string): string {
	const u = new URL(reviewUrl);
	const key = u.searchParams.get("key");
	return `${u.origin}/mcp${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** A JSON-RPC result from a JSON or an SSE (`data: …`) answer. */
async function rpcResult(response: Response): Promise<unknown> {
	const body = await response.text();
	if (!response.ok) throw new Error(`/mcp ${response.status}: ${body}`);
	const json = (response.headers.get("content-type") ?? "").includes(
		"text/event-stream",
	)
		? body
				.split("\n")
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).trim())
				.at(-1)
		: body;
	const message = JSON.parse(json ?? "null") as {
		result?: unknown;
		error?: { message: string };
	};
	if (message.error) throw new Error(message.error.message);
	return message.result;
}

/** Calls MCP tool `name` (agent-join.spec.ts's) and returns its result as JSON. */
async function callTool(
	url: string,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const post = (body: unknown) =>
		fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify(body),
		});
	await rpcResult(
		await post({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "e2e", version: "0" },
			},
		}),
	);
	const result = (await rpcResult(
		await post({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	)) as {
		structuredContent?: Record<string, unknown>;
		content?: Array<{ type: string; text?: string }>;
		isError?: boolean;
	};
	if (result.isError) {
		throw new Error(result.content?.map((c) => c.text).join("\n"));
	}
	if (result.structuredContent) return result.structuredContent;
	const body = result.content?.find((c) => c.type === "text")?.text ?? "{}";
	return JSON.parse(body) as Record<string, unknown>;
}

/** A session asks to join, the page approves it: its token. */
async function join(page: Page, reviewUrl: string) {
	const mcp = mcpUrl(reviewUrl);
	const u = new URL(reviewUrl);
	const review = `${u.origin}${u.pathname}`;
	const session = { name: "e2e layout session", machine: "devbox" };
	const asked = await callTool(mcp, "attach", {
		review,
		...session,
		harness: "e2e 1.0",
	});
	expect(asked.state).toBe("pending");
	// The page hears of the request on its agent-status poll.
	const approve = page
		.getByRole("region", { name: "Join request" })
		.getByRole("button", { name: "Approve" });
	await expect(async () => {
		if (!(await approve.isVisible())) {
			await page.clock.fastForward(AGENT_POLL_MS);
		}
		await expect(approve).toBeVisible({ timeout: 2_000 });
	}).toPass();
	await approve.click();
	const approved = await callTool(mcp, "attach", {
		review,
		...session,
		request: String(asked.request),
	});
	expect(approved.state).toBe("approved");
	return { token: String(approved.token), mcp };
}
