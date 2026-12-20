import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { newEvent } from "../src/server/review/events";
import { CHAPTER_LIMITS } from "../src/shared/chapters";
import { testGitEnv } from "../test/git-fixture";
import { expect, test } from "./agent-ui";
import {
	card,
	cardToggle,
	chapterCard,
	chapterItem,
	chaptersOnAtLoad,
	chip,
	elsewhereRow,
	joinAgent,
	type SplitChapter,
	splitWith,
	strip,
	withOutline,
} from "./chapters-ui";
import { fileAction, marksReady, marksStored, progress } from "./files-ui";
import { installClock, type Pr, reviewPage } from "./fixtures";

/**
 * Review chapters (CAR-537), principle 2: whatever the chapters ref holds,
 * every changed line git reports is a row with a box on All and on exactly
 * one page (a chapter's or Unplaced), unreviewed until the reviewer marks
 * it. Forged events are committed by hand into the review's chapters ref,
 * as `e2e/cluster-layout.spec.ts` forges layouts. Invented files only.
 */
test.use({ crbServer: "own" });

const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
/** "needle" on every line that changes, on both sides, and nowhere else. */
const needled = (ls: string[], at: number[]) =>
	ls.map((l, i) => (at.includes(i + 1) ? `${l} needle` : l));
const edit = (ls: string[], at: number[]) =>
	text(ls.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)));

const A = needled(lines(20, "alpha"), [3, 15]);
const B = needled(lines(20, "beta"), [5]);
const GONE = ["gone 1 needle", "gone 2 needle"];
// a.ts: lines 3 and 15 change (4 rows); b.ts: line 5 (2 rows); c.ts: new,
// 3 rows; gone.ts: deleted, 2 rows. 11 rows, each holding "needle" once.
const fixture = {
	base: { "src/a.ts": text(A), "src/b.ts": text(B), "src/gone.ts": text(GONE) },
	files: [
		{
			message: "edits, a new file and a deleted one",
			files: {
				"src/a.ts": edit(A, [3, 15]),
				"src/b.ts": edit(B, [5]),
				"src/c.ts": text(needled(lines(3, "gamma"), [1, 2, 3])),
			},
			delete: ["src/gone.ts"],
		},
	],
};
const ROWS = 11;
const WORD = "needle";

/** Core: b.ts and a.ts's line 3; Rest: a.ts's rest, c.ts and gone.ts. */
const VALID: SplitChapter[] = [
	{
		title: "Core",
		files: [
			{ path: "src/b.ts", whole: true },
			{ path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] },
		],
	},
	{
		title: "Rest",
		files: [
			{ path: "src/a.ts", rest: true },
			{ path: "src/c.ts", whole: true },
			{ path: "src/gone.ts", whole: true },
		],
	},
];

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];
type Json = Record<string, unknown>;

/** git's changed rows of the PR, `path oN` / `path nN`, sorted. */
function gitRows(p: Pr): string[] {
	const diff = execFileSync(
		"git",
		["diff", "-U0", "--no-color", p.mergeBase, p.head()],
		{ cwd: p.repo.path, encoding: "utf8", env: testGitEnv() },
	);
	const out: string[] = [];
	let path = "";
	let o = 0;
	let n = 0;
	for (const line of diff.split("\n")) {
		const file = line.match(/^diff --git a\/(\S+) b\//);
		const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (file) path = file[1] as string;
		else if (h) {
			o = Number(h[1]);
			n = Number(h[2]);
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			out.push(`${path} o${o++}`);
		} else if (line.startsWith("+") && !line.startsWith("+++")) {
			out.push(`${path} n${n++}`);
		}
	}
	return out.sort();
}

/**
 * A card's changed rows, as `{ boxed, shown }`: `boxed` the rows under a
 * box (a box starts at the tbody holding its checkbox and takes every
 * changed row up to the next box's; rows before the first box have none),
 * `shown` every changed row a reviewer can see. Equal when every shown
 * line has a box.
 */
const cardRows = (el: Locator) =>
	el.evaluate((root) => {
		const rowsOf = (tr: Element): string[] => {
			const kind = tr.getAttribute("data-kind");
			const oldNo = tr.getAttribute("data-old-no");
			const newNo = tr.getAttribute("data-new-no");
			if (kind === "add") return [`n${newNo}`];
			if (kind === "del") return [`o${oldNo}`];
			if (kind === "context") return [];
			return [...(oldNo ? [`o${oldNo}`] : []), ...(newNo ? [`n${newNo}`] : [])];
		};
		const boxed: string[] = [];
		const shown: string[] = [];
		let inBox = false;
		for (const body of root.querySelectorAll("tbody")) {
			if (body.getAttribute("data-testid") === "part-elsewhere") continue;
			if (
				body.querySelector(
					'input[type="checkbox"][aria-label="Mark cluster reviewed"]',
				)
			) {
				inBox = true;
			}
			for (const tr of body.querySelectorAll('tr[data-testid="diff-line"]')) {
				const rows = rowsOf(tr);
				if (inBox) boxed.push(...rows);
				if (
					tr.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
				) {
					shown.push(...rows);
				}
			}
		}
		return { boxed: boxed.sort(), shown: shown.sort() };
	});

const params = (page: Page) =>
	Object.fromEntries(new URL(page.url()).searchParams);

const cards = (page: Page) => page.locator("section[data-card]");

/** Nothing on the page reads reviewed: no box ticked, the bar and the strip at 0. */
async function nothingReviewed(page: Page, where: string) {
	await expect(
		page.getByRole("checkbox", { checked: true }),
		`${where}: a ticked box`,
	).toHaveCount(0);
	await expect(
		page.getByRole("checkbox", { name: "Undo cross-off" }),
	).toHaveCount(0);
	await expect(progress(page), `${where}: the bar`).toHaveAttribute(
		"aria-valuetext",
		/(^|\D)0 \/ \d+ lines?\b|^Nothing to read$/,
	);
	for (const name of await strip(page)
		.locator(
			'[data-testid="chapter-strip-item"], [data-testid="chapter-strip-unplaced"]',
		)
		.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""))) {
		expect(name, `${where}: a strip item`).toMatch(
			/, (0% reviewed|nothing to read)$/,
		);
	}
}

/** Opens Find (Cmd/Ctrl+F, or the phone's header button) and searches WORD: here's count and elsewhere's. */
async function findCounts(page: Page, isMobile: boolean) {
	const bar = page.getByRole("search", { name: "Find in PR" });
	if (isMobile)
		await page.getByRole("button", { name: "Find in PR", exact: true }).click();
	else await page.keyboard.press("ControlOrMeta+f");
	await expect(bar).toBeVisible();
	const box = page.getByTestId("find-box");
	await box.fill(WORD);
	await expect(
		page.getByRole("status", { name: "Searching files…" }),
	).toHaveCount(0);
	const count = page.getByTestId("find-count");
	await expect(count).toHaveText(/\d/, { useInnerText: true });
	const shown = await count.innerText();
	const here = Number(shown.match(/(\d+)(?: of |\/)(\d+)/)?.[2] ?? Number.NaN);
	const more = page.getByTestId("find-elsewhere");
	const elsewhere =
		(await more.count()) === 0
			? 0
			: Number(
					((await more.getAttribute("aria-label")) ?? "").match(
						/^(\d+) more/,
					)?.[1] ?? Number.NaN,
				);
	return { here, elsewhere };
}

/**
 * Every row a page's cards show, each card opened in turn (a closed
 * view's folded sections unfolded first): `path oN` / `path nN`.
 */
async function pageRows(page: Page, where: string) {
	const folded = page.locator(
		'[data-testid="chapter-card"][data-folded="true"]',
	);
	for (let i = 0; (await folded.count()) > 0; i++) {
		expect(i, `${where}: folded sections that don't unfold`).toBeLessThan(20);
		await folded
			.first()
			.locator(":scope > header button[aria-expanded]")
			.first()
			.click();
	}
	const out: string[] = [];
	const n = await cards(page).count();
	for (let j = 0; j < n; j++) {
		const c = cards(page).nth(j);
		const path = (await c.getAttribute("aria-label")) ?? "";
		const toggle = cardToggle(c);
		await toggle.scrollIntoViewIfNeeded();
		if ((await toggle.getAttribute("aria-expanded")) !== "true") {
			await toggle.click();
		}
		await expect(toggle).toHaveAttribute("aria-expanded", "true");
		await expect(
			c.getByTestId("diff-line").first(),
			`${where}: ${path}'s card draws no line`,
		).toBeVisible();
		const { boxed, shown } = await cardRows(c);
		expect(shown, `${where}: ${path}: a shown line with no box`).toEqual(boxed);
		expect(
			shown.length,
			`${where}: ${path}: a card with no row`,
		).toBeGreaterThan(0);
		out.push(...shown.map((r) => `${path} ${r}`));
	}
	return { cards: n, rows: out };
}

/** A PR on its own crb, the Files page open, and the agent joined. */
async function opened({
	page,
	pr,
	agentCrb,
}: Pick<Fixtures, "page" | "pr" | "agentCrb">) {
	// The join moves the page's clock past the agent-status poll instead of
	// waiting it out: 5 s of every test here before (CAR-537's flake-check).
	await installClock(page);
	const p = await pr(fixture);
	const s = await agentCrb({ spawn: false });
	const open = async (search = "") => {
		await page.goto(reviewPage(s.url, "files", search));
		await expect(progress(page)).toBeVisible();
	};
	await open();
	const agent = await joinAgent(page, s.url);
	const u = new URL(s.url);
	const reviewId = u.pathname.split("/").at(-1);
	const serverLines = async () =>
		(
			(await (
				await fetch(`${u.origin}/api/r/${reviewId}/review${u.search}`)
			).json()) as {
				progress: { lines: { total: number; reviewed: number } };
			}
		).progress.lines;
	return { p, s, open, agent, serverLines };
}

/** The review's chapters ref in crb's clone, its latest `chapters-set`, and a way to commit events on top. */
function chaptersRef(p: Pr, served: { env: NodeJS.ProcessEnv }) {
	const [owner = "", repo = ""] = p.ownerRepo.toLowerCase().split("/");
	const clone = join(
		served.env.XDG_CACHE_HOME as string,
		"carbonless",
		"repos",
		owner,
		`${repo}.git`,
	);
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
		"refs/crb/reviews/*/reviewers/*/chapters",
	]);
	expect(ref).toMatch(
		/^refs\/crb\/reviews\/[^/]+\/reviewers\/[^/]+\/chapters$/,
	);
	const set = git(["log", "--format=%B", ref])
		.split("\n")
		.filter((l) => l.startsWith("{"))
		.map((l) => JSON.parse(l) as Json)
		.find((e) => e.type === "chapters-set");
	if (!set) throw new Error("no chapters-set in the chapters ref");
	/** Commits `lines` (events, or any text: garbage) as one commit on the ref. */
	const commit = (lines: (Json | string)[]) => {
		const tree = git(["hash-object", "-w", "-t", "tree", "/dev/null"]);
		const body = lines
			.map((l) => (typeof l === "string" ? l : JSON.stringify(l)))
			.join("\n");
		const sha = git(
			["commit-tree", tree, "-p", ref],
			`crb: forged\n\n${body}\n`,
		);
		git(["update-ref", ref, sha]);
	};
	return { set, commit, actor: set.actor as string };
}

/** A valid `rows-placed` by the agent: gone.ts into `chapter`. */
const moveGone = (f: Forge, chapter: string): Json =>
	newEvent(
		"rows-placed",
		f.actor,
		{
			patchset: f.set.patchset,
			moves: [{ chapter, files: [WHOLE["src/gone.ts"]] }],
			agent: f.set.agent,
		} as never,
		"ai",
	) as unknown as Json;

/** A fresh chapter id (a lowercase ULID). */
const newId = () =>
	(
		newEvent("review-created" as never, "mallory", {} as never) as {
			id: string;
		}
	).id;

/** One file's rows on `side` (`n`: one line), half-open, as a hold stores them. */
const at = (path: string, side: "old" | "new", ...ns: number[]) => ({
	path,
	[side]: ns.map((n) => [n, n + 1]),
});
/** A file whole: every changed row of the fixture's file, both sides. */
const WHOLE: Record<string, Json> = {
	"src/a.ts": {
		path: "src/a.ts",
		old: [
			[3, 4],
			[15, 16],
		],
		new: [
			[3, 4],
			[15, 16],
		],
	},
	"src/b.ts": { path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] },
	"src/c.ts": { path: "src/c.ts", new: [[1, 4]] },
	"src/gone.ts": { path: "src/gone.ts", old: [[1, 3]] },
};

interface Forge {
	/** The stored valid set: its patch set, its agent. */
	set: Json;
	actor: string;
}

/** A `chapters-set` by the agent on the head's patch set, `extra` over it. */
const setEvent = (
	f: Forge,
	chapters: Json[],
	holds: Json[],
	extra: Json = {},
): Json => ({
	...(newEvent(
		"chapters-set",
		f.actor,
		{
			patchset: f.set.patchset,
			overview: "Forged.",
			flow: [],
			chapters,
			holds,
			agent: f.set.agent,
		} as never,
		"ai",
	) as unknown as Json),
	...extra,
});
const chapter = (id: string, title: string, extra: Json = {}): Json => ({
	id,
	title,
	intro: `About ${title}.`,
	...extra,
});
/** A set that would, were it read, replace the split with one chapter: `title`. */
const wouldWin = (f: Forge, title: string, extra: Json = {}, ch: Json = {}) => {
	const id = newId();
	return setEvent(
		f,
		[chapter(id, title, ch)],
		[{ chapter: id, files: Object.values(WHOLE) }],
		extra,
	);
};

interface ForgedCase {
	name: string;
	/** The commit's lines on top of the valid split. */
	lines: (f: Forge) => (Json | string)[];
	/** The strip's chapters after it (titles, in order); Unplaced apart. */
	strip: string[];
	/** Rows in Unplaced, as `path oN`. */
	unplaced: string[];
}

const ALL_ROWS = [
	"src/a.ts n15",
	"src/a.ts n3",
	"src/a.ts o15",
	"src/a.ts o3",
	"src/b.ts n5",
	"src/b.ts o5",
	"src/c.ts n1",
	"src/c.ts n2",
	"src/c.ts n3",
	"src/gone.ts o1",
	"src/gone.ts o2",
];
/** The test of every case whose forged event is dropped, together. */
const ALL_DROPPED =
	"every event the server can't read, one after another, then a valid one";
/** The forged tests the phone runs too (the rest are chromium's: the walk doesn't depend on width). */
const ON_PHONE = new Set([
	"a row named in two chapters",
	"a chapter with both files and subchapters",
	ALL_DROPPED,
]);
/** The valid split, untouched: the forged event was dropped whole. */
const KEPT = { strip: ["Core", "Rest"], unplaced: [] };

/**
 * Two forgeries are guarded where they can fail, not here (this PR has
 * one patch set, so no page could show them): a `chapters-carried` event
 * by a human (src/server/review/events.test.ts, "carried must be by auto:
 * human and ai ones are dropped and refused") and an event for a patch
 * set the review lacks (src/server/chapters/fold.test.ts, "an event for a
 * patch set the review lacks is skipped").
 */
const CASES: ForgedCase[] = [
	{
		name: "a row named in two chapters",
		lines: (f) => {
			const [one, two] = [newId(), newId()];
			return [
				setEvent(
					f,
					[chapter(one, "One"), chapter(two, "Two")],
					[
						{ chapter: one, files: [WHOLE["src/a.ts"], WHOLE["src/b.ts"]] },
						{
							chapter: two,
							files: [
								at("src/a.ts", "new", 3),
								WHOLE["src/c.ts"],
								WHOLE["src/gone.ts"],
							],
						},
					],
				),
			];
		},
		strip: ["One", "Two"],
		unplaced: ["src/a.ts n3"],
	},
	{
		name: "rows outside the diff: a context line, a file the PR lacks, a side the file lacks, old line 0 of a file with no file-level change, a huge line",
		lines: (f) => {
			const id = newId();
			return [
				setEvent(
					f,
					[chapter(id, "Outside")],
					[
						{
							chapter: id,
							files: [
								WHOLE["src/b.ts"],
								at("src/a.ts", "new", 1, 2, 10),
								at("src/a.ts", "old", 0, 1_000_000_000),
								at("src/none.ts", "new", 1),
								at("src/gone.ts", "new", 1),
								at("src/c.ts", "old", 1),
							],
						},
					],
				),
			];
		},
		strip: ["Outside"],
		unplaced: ALL_ROWS.filter((r) => !r.startsWith("src/b.ts")),
	},
	{
		name: "a new-side line 0",
		lines: (f) => {
			const e = wouldWin(f, "Zero");
			const [h] = e.holds as Json[];
			return [{ ...e, holds: [{ ...h, files: [at("src/a.ts", "new", 0)] }] }];
		},
		...KEPT,
	},
	{
		name: "a negative line number",
		lines: (f) => {
			const e = wouldWin(f, "Negative");
			const [h] = e.holds as Json[];
			return [
				{
					...e,
					holds: [{ ...h, files: [{ path: "src/a.ts", old: [[-3, -2]] }] }],
				},
			];
		},
		...KEPT,
	},
	{
		name: "an unknown chapter id in a row's placement",
		lines: (f) => [
			{
				...(newEvent(
					"rows-placed",
					f.actor,
					{
						patchset: f.set.patchset,
						moves: [{ chapter: newId(), files: [WHOLE["src/a.ts"]] }],
						agent: f.set.agent,
					} as never,
					"ai",
				) as unknown as Json),
			},
		],
		...KEPT,
	},
	{
		name: "an unknown chapter id as a subchapter's parent",
		lines: (f) => [wouldWin(f, "Orphan", {}, { parent: newId() })],
		...KEPT,
	},
	{
		name: "a subchapter of a subchapter",
		lines: (f) => {
			const [top, sub, subsub] = [newId(), newId(), newId()];
			return [
				setEvent(
					f,
					[
						chapter(top, "Top"),
						chapter(sub, "Sub", { parent: top }),
						chapter(subsub, "Subsub", { parent: sub }),
					],
					[{ chapter: subsub, files: Object.values(WHOLE) }],
				),
			];
		},
		...KEPT,
	},
	{
		name: "a chapter with both files and subchapters",
		lines: (f) => {
			const [top, sub] = [newId(), newId()];
			return [
				setEvent(
					f,
					[chapter(top, "Top"), chapter(sub, "Sub", { parent: top })],
					[
						{ chapter: top, files: [WHOLE["src/a.ts"]] },
						{ chapter: sub, files: [WHOLE["src/b.ts"], WHOLE["src/c.ts"]] },
					],
				),
			];
		},
		strip: ["Top"],
		unplaced: ALL_ROWS.filter((r) => /a\.ts|gone\.ts/.test(r)),
	},
	{
		name: "a title over the limit",
		lines: (f) => [wouldWin(f, "T".repeat(CHAPTER_LIMITS.title + 1))],
		...KEPT,
	},
	{
		name: "an empty title",
		lines: (f) => [wouldWin(f, "")],
		...KEPT,
	},
	{
		name: "a title of only bidi and zero-width characters",
		lines: (f) => [wouldWin(f, "\u202E\u200B\u2066\u200F\u2069\u202C")],
		...KEPT,
	},
	{
		name: "an ai event with no agent",
		lines: (f) => {
			const { agent: _, ...e } = wouldWin(f, "Anonymous");
			return [e];
		},
		...KEPT,
	},
	{
		name: "a split that names no row at all",
		lines: (f) => [setEvent(f, [chapter(newId(), "Empty")], [])],
		strip: ["Empty"],
		unplaced: ALL_ROWS,
	},
	{
		name: "a split that names every row twice",
		lines: (f) => {
			const [one, two] = [newId(), newId()];
			return [
				setEvent(
					f,
					[chapter(one, "One"), chapter(two, "Two")],
					[
						{ chapter: one, files: Object.values(WHOLE) },
						{ chapter: two, files: Object.values(WHOLE) },
					],
				),
			];
		},
		strip: ["One", "Two"],
		unplaced: ALL_ROWS,
	},
	{
		name: "garbage: not JSON, JSON of the wrong shape, a 1 MB title",
		lines: (f) => [
			"{ not json",
			'{"type":"chapters-set","chapters":"none"}',
			JSON.stringify({ ...wouldWin(f, "Shape"), holds: { a: 1 } }),
			wouldWin(f, "x".repeat(1024 * 1024)),
		],
		...KEPT,
	},
];

/**
 * Walks every page: All, each the strip offers, and Unplaced by its
 * address. Checks the partition against git, that nothing reads reviewed,
 * and Find's counts; returns the rows each page holds.
 */
async function walk(
	page: Page,
	p: Pr,
	open: (search?: string) => Promise<void>,
	isMobile: boolean,
) {
	const git = gitRows(p);
	expect(git).toEqual(ALL_ROWS);
	// All: every changed row, each under a box.
	await open();
	await expect(cards(page)).toHaveCount(4);
	await nothingReviewed(page, "All");
	const all = await pageRows(page, "All");
	expect(all.rows.sort(), "All").toEqual(git);
	const allFind = await findCounts(page, isMobile);
	expect(allFind, "All's Find").toEqual({ here: ROWS, elsewhere: 0 });
	// The pages the strip offers.
	const items = strip(page).getByTestId("chapter-strip-item");
	const offered = await items.count();
	const ids: string[] = [];
	for (let i = 1; i <= offered; i++) {
		await open();
		await chapterItem(page, i).click();
		await expect.poll(() => params(page).chapter).toBeTruthy();
		ids.push(params(page).chapter as string);
	}
	const byPage = new Map<string, string[]>();
	for (const id of [...ids, "unplaced"]) {
		await open(`chapter=${id}`);
		await expect(chapterCard(page, 1)).toBeVisible();
		await expect(page.getByTestId("chapter-page-loading")).toHaveCount(0);
		expect(params(page).chapter, `${id}: the page is gone`).toBe(id);
		await nothingReviewed(page, id);
		// The page arrives (a frame after it shows): its first unread card
		// opens. The walk waits for it as a reader would, or its read of a
		// toggle and then its tap race that open (on a phone the tap closed
		// the card the arrival had just opened).
		const unfolded =
			(await page
				.locator('[data-testid="chapter-card"][data-folded="true"]')
				.count()) === 0;
		if (unfolded && (await cards(page).count()) > 0)
			await expect(
				cards(page).locator(':scope > header button[aria-expanded="true"]'),
				`${id}: the arrival opens a card`,
			).toHaveCount(1);
		// Find as the reader first sees the page (a closed chapter folded),
		// then once every section is unfolded: "needle" is on every changed
		// row once, so here is the page's rows, and the rest elsewhere.
		const first = await findCounts(page, isMobile);
		await page.getByTestId("find-box").press("Escape");
		await expect(page.getByRole("search", { name: "Find in PR" })).toBeHidden();
		const { rows } = await pageRows(page, id);
		byPage.set(id, rows.sort());
		const found = await findCounts(page, isMobile);
		for (const [when, n] of [
			["folded", first],
			["unfolded", found],
		] as const) {
			expect(n.here, `${id}: Find's here (${when})`).toBe(rows.length);
			expect(n.here + n.elsewhere, `${id}: Find's here + elsewhere`).toBe(ROWS);
		}
	}
	// Every changed row on exactly one page: none missing, none twice.
	expect([...byPage.values()].flat().sort()).toEqual(git);
	expect(byPage.size).toBe(offered + 1);
	return { ids, byPage };
}

/**
 * Commits a forgery on top of the valid split, opens the page and walks
 * it: the strip and Unplaced are `expected`'s. `dropped`: the forgery is
 * dropped whole, and a valid event of the agent's on top (gone.ts from
 * Rest to Core) proves the commits were read: unread, gone.ts stays on
 * Rest; a forged set wrongly kept has other ids, and shows by its title.
 */
async function forged(
	{
		page,
		pr,
		agentCrb,
		isMobile,
	}: Pick<Fixtures, "page" | "pr" | "agentCrb" | "isMobile">,
	name: string,
	forge: (ref: ReturnType<typeof chaptersRef>) => void,
	expected: Pick<ForgedCase, "strip" | "unplaced">,
	dropped: boolean,
) {
	test.skip(
		test.info().project.name === "phone" && !ON_PHONE.has(name),
		"the phone runs three forged tests: two in two chapters, files and subchapters, every dropped one",
	);
	test.slow();
	const problems: string[] = [];
	page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") problems.push(`console: ${m.text()}`);
	});
	const { p, s, open, agent, serverLines } = await opened({
		page,
		pr,
		agentCrb,
	});
	const before = await serverLines();
	expect(before).toMatchObject({ total: ROWS, reviewed: 0, crossedOff: 0 });
	const valid = await splitWith(agent, VALID);
	const ref = chaptersRef(p, s.served);
	forge(ref);
	if (dropped) ref.commit([moveGone(ref, valid.get("Core") ?? "")]);
	await chaptersOnAtLoad(page);
	await open();
	// The strip: a valid split (the kept one) and Unplaced when it holds
	// rows. A forged set wrongly kept shows its title here.
	await expect(chapterItem(page, 1)).toBeVisible();
	const names = await strip(page)
		.getByTestId("chapter-strip-item")
		.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
	expect(
		names.map((n) => n?.replace(/, (0% reviewed|nothing to read)$/, "")),
		`${name}: the strip (a forged title here got through)`,
	).toEqual(expected.strip.map((t, i) => `${i + 1} ${t}`));
	await expect(strip(page).getByTestId("chapter-strip-unplaced")).toHaveCount(
		expected.unplaced.length > 0 ? 1 : 0,
	);
	const { ids, byPage } = await walk(page, p, open, isMobile);
	if (dropped) {
		const [core = "", rest = ""] = ids;
		expect(byPage.get(core), "Core after the sentinel").toContain(
			"src/gone.ts o1",
		);
		expect(byPage.get(rest), "Rest after the sentinel").not.toContain(
			"src/gone.ts o1",
		);
	}
	expect(byPage.get("unplaced"), name).toEqual([...expected.unplaced].sort());
	expect(await serverLines(), "the server's count").toEqual(before);
	await expect(page.getByTestId("header-error")).toHaveCount(0);
	expect(problems, name).toEqual([]);
}

test.describe("a forged split can't hide a line", () => {
	// A forged split that is kept, each its own pages.
	for (const c of CASES.filter((c) => c.strip !== KEPT.strip)) {
		test(`forged: ${c.name}`, ({ page, pr, agentCrb, isMobile }) =>
			forged(
				{ page, pr, agentCrb, isMobile },
				c.name,
				(ref) => ref.commit(c.lines(ref)),
				c,
				false,
			));
	}
	// The dropped ones all end on the valid split's pages: one walk, each
	// forgery its own commit, in the table's order.
	test(`forged: ${ALL_DROPPED}`, ({ page, pr, agentCrb, isMobile }) =>
		forged(
			{ page, pr, agentCrb, isMobile },
			ALL_DROPPED,
			(ref) => {
				for (const c of CASES.filter((c) => c.strip === KEPT.strip)) {
					ref.commit(c.lines(ref));
				}
			},
			KEPT,
			true,
		));

	test("with the switch off the page is the same as with no ref, and the chapters are never read", async ({
		page,
		pr,
		agentCrb,
	}) => {
		let reads = 0;
		await page.route(/\/api\/r\/[^/]+\/chapters(\?|$)/, (route) => {
			reads += 1;
			return route.continue();
		});
		const { p, s, open, agent, serverLines } = await opened({
			page,
			pr,
			agentCrb,
		});
		const before = await allSnapshot(page);
		await splitWith(agent, VALID);
		const ref = chaptersRef(p, s.served);
		ref.commit(CASES.flatMap((c) => c.lines(ref)));
		await open();
		expect(await allSnapshot(page)).toEqual(before);
		await expect(strip(page)).toHaveCount(0);
		await expect(chip(page)).toHaveCount(0);
		expect(reads).toBe(0);
		expect(await serverLines()).toMatchObject({ total: ROWS, reviewed: 0 });
	});
});

/**
 * All, as the reviewer reads it, chips aside: the bar's words and per
 * file its header's name, its rows (kind and numbers, context included),
 * its boxes and their state.
 */
async function allSnapshot(page: Page) {
	await expect(cards(page)).toHaveCount(4);
	const files: unknown[] = [];
	for (let j = 0; j < 4; j++) {
		const c = cards(page).nth(j);
		const toggle = cardToggle(c);
		if ((await toggle.getAttribute("aria-expanded")) !== "true") {
			await toggle.click();
		}
		await expect(c.getByTestId("diff-line").first()).toBeVisible();
		files.push(
			await c.evaluate((el) => ({
				path: el.getAttribute("aria-label"),
				rows: [...el.querySelectorAll('tr[data-testid="diff-line"]')].map(
					(tr) =>
						`${tr.getAttribute("data-kind")} ${tr.getAttribute("data-old-no") ?? ""} ${tr.getAttribute("data-new-no") ?? ""}`,
				),
				boxes: [
					...el.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
				].map((b) => `${b.getAttribute("aria-label")} ${b.checked}`),
				counts: [...el.querySelectorAll("header [aria-valuetext]")].map((m) =>
					m.getAttribute("aria-valuetext"),
				),
			})),
		);
	}
	return {
		bar: await progress(page).getAttribute("aria-valuetext"),
		files,
	};
}

test("All with and without a split: the same rows, boxes and counts, the chips aside", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { open, agent } = await opened({ page, pr, agentCrb });
	const without = await allSnapshot(page);
	// A cut file (a.ts), a subchapter, a closed chapter, Unplaced (gone.ts).
	await splitWith(agent, [
		{
			title: "Core",
			chapters: [
				{ title: "Web", files: [{ path: "src/b.ts", whole: true }] },
				{
					title: "Data",
					files: [{ path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] }],
				},
			],
		},
		{
			title: "Renames",
			closed: true,
			files: [
				{ path: "src/a.ts", rest: true },
				{ path: "src/c.ts", whole: true },
			],
		},
	]);
	await chaptersOnAtLoad(page);
	await open();
	await expect(chapterItem(page, 2)).toBeVisible();
	await expect(strip(page).getByTestId("chapter-strip-unplaced")).toBeVisible();
	// The chips are there: the split is read.
	await expect(page.getByTestId("file-chapter-chips").first()).toBeVisible();
	expect(await allSnapshot(page)).toEqual(without);
});

test("a mark on a chapter's page marks only what it shows: Mark remaining on a cut card, and the closed view's row tick", async ({
	page,
	pr,
	agentCrb,
}) => {
	// chapters.spec.ts covers Mark remaining on chapter 1 against All and
	// the server ("a cut file: …"), and the closed view's tick of whole
	// files ("the closed view: …"). Here: the other chapter's page after a
	// cut card's Mark remaining, and a closed view's tick on a cut file.
	const { open, agent, serverLines } = await opened({ page, pr, agentCrb });
	const ids = await splitWith(agent, [
		{
			title: "Core",
			files: [
				{ path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] },
				{ path: "src/b.ts", old: [[5, 5]] },
			],
		},
		{
			title: "Renames",
			closed: true,
			files: [
				{ path: "src/a.ts", rest: true },
				{ path: "src/b.ts", rest: true },
			],
		},
		{
			title: "Rest",
			files: [
				{ path: "src/c.ts", whole: true },
				{ path: "src/gone.ts", whole: true },
			],
		},
	]);
	const id = (t: string) => ids.get(t) as string;
	await chaptersOnAtLoad(page);
	// Core: Mark remaining on a.ts's card marks its line 3 alone.
	await open(`chapter=${id("Core")}`);
	const a = card(page, id("Core"), "src/a.ts");
	if ((await cardToggle(a).getAttribute("aria-expanded")) !== "true")
		await cardToggle(a).click();
	await marksReady(page, a);
	await fileAction(a, "Mark remaining reviewed");
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b2 \/ 3 lines/,
	);
	await marksStored(page);
	// Renames, closed: b.ts's row tick marks its new line 5 alone.
	await open(`chapter=${id("Renames")}`);
	const top = chapterCard(page, 1);
	await top.locator(":scope > header button[aria-expanded]").first().click();
	const b = card(page, id("Renames"), "src/b.ts");
	await expect(b).toBeVisible();
	await marksReady(page, b);
	await fileAction(b, "Mark remaining reviewed");
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b1 \/ 3 lines/,
	);
	await marksStored(page);
	// Renames' a.ts lines are untouched by Core's Mark remaining.
	const ra = card(page, id("Renames"), "src/a.ts");
	await cardToggle(ra).click();
	await expect(
		ra.getByRole("checkbox", { name: "Mark cluster reviewed" }),
	).not.toBeChecked();
	// Core: b.ts's old line 5 untouched by Renames' tick.
	await open(`chapter=${id("Core")}`);
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b2 \/ 3 lines/,
	);
	const cb = card(page, id("Core"), "src/b.ts");
	await cardToggle(cb).click();
	await expect(
		cb.getByRole("checkbox", { name: "Mark cluster reviewed" }),
	).not.toBeChecked();
	// All and the server: 3 of 11.
	await open();
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b3 \/ 11 lines/,
	);
	expect(await serverLines()).toMatchObject({ total: ROWS, reviewed: 3 });
});

/** Markup, a script, a `javascript:` and a `data:` link and bidi overrides: text, wherever a split's words show. */
const EVIL = (n: number) =>
	`<img src=x onerror=window.__pwned=${n}><script>window.__pwned=${n}</script> [go](javascript:alert(${n})) \u202eevil\u202c`;
const EVIL_MD = (n: number) =>
	`${EVIL(n)} [data](data:text/html,<script>alert(${n})</script>) [safe](https://example.com/${n})`;

/** The words as the page shows them: bidi overrides and isolates never reach the page. */
const shown = (t: string) => t.replace(/[\u202a-\u202e\u2066-\u2069]/g, "");

/** No element of ours made from the words: no img, script or unsafe link; a link keeps only a safe href. */
async function inert(region: Locator, where: string) {
	await expect(region, where).toBeVisible();
	for (const sel of [
		"img",
		"script",
		'a[href^="javascript:" i]',
		'a[href^="data:" i]',
		"[onerror]",
	]) {
		await expect(region.locator(sel), `${where}: ${sel}`).toHaveCount(0);
	}
	for (const href of await region
		.locator("a[href]")
		.evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""))) {
		expect(href, `${where}: a link`).toMatch(/^(https?:\/\/|\/|#|\?)/);
	}
}

test("a split's words are text everywhere they show: the strip, the chip, the list, the card, the outline, the lines-elsewhere row, All's chips, the foot and Overview", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	const dialogs: string[] = [];
	page.on("dialog", (d) => {
		dialogs.push(d.message());
		void d.dismiss();
	});
	const { s, open, agent } = await opened({ page, pr, agentCrb });
	const [t1, t2] = [EVIL(1), EVIL(2)];
	const ids = await splitWith(
		agent,
		[
			{
				title: t1,
				intro: EVIL_MD(3),
				files: [
					{ path: "src/b.ts", whole: true },
					{ path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] },
				],
			},
			{
				title: t2,
				intro: EVIL_MD(4),
				files: [
					{ path: "src/a.ts", rest: true },
					{ path: "src/c.ts", whole: true },
				],
			},
		],
		{ overview: EVIL_MD(5), flow: [{ step: EVIL(6), chapter: "1" }] },
	);
	expect(ids.size).toBeGreaterThan(0);
	await chaptersOnAtLoad(page);
	await open();
	// The strip, and All's chips on the cut file.
	await expect(chapterItem(page, 1)).toHaveAccessibleName(
		`1 ${shown(t1)}, 0% reviewed`,
	);
	await inert(strip(page), "the strip");
	const chips = page.getByTestId("file-chapter-chips").first();
	await expect(chips).toBeVisible();
	await inert(chips, "a file's chips");
	const a = page.locator('section[data-card][aria-label="src/a.ts"]');
	if ((await cardToggle(a).getAttribute("aria-expanded")) !== "true")
		await cardToggle(a).click();
	const runChips = a.getByTestId("chapter-run-chips").first();
	await expect(runChips).toContainText("<img src=x");
	await inert(runChips, "a run's chips");
	// Chapter 1's page: the chip, the card, the list, the outline, the row.
	await chapterItem(page, 1).click();
	await expect.poll(() => params(page).chapter).toBeTruthy();
	const one = params(page).chapter as string;
	await open(`chapter=${one}`);
	await expect(chip(page)).toHaveAccessibleName(
		`1 ${shown(t1)}, 0% reviewed · all chapters`,
	);
	await inert(chip(page), "the chip");
	const top = chapterCard(page, 1);
	await expect(top.getByTestId("chapter-card-title")).toHaveText(shown(t1));
	await expect(top.getByTestId("chapter-card-intro")).toContainText(
		"<img src=x onerror=window.__pwned=3>",
	);
	await inert(top, "the chapter's card");
	await chip(page).click();
	const list = page.getByTestId("chapter-list");
	await expect(list).toContainText(shown(t2));
	await inert(list, "the list");
	await page.keyboard.press("Escape");
	await expect(list).toBeHidden();
	await withOutline(page, async (o) => {
		await expect(o).toContainText(shown(t1));
		await inert(o, "the outline");
	});
	const ca = card(page, one, "src/a.ts");
	if ((await cardToggle(ca).getAttribute("aria-expanded")) !== "true")
		await cardToggle(ca).click();
	await expect(elsewhereRow(ca)).toHaveAttribute(
		"aria-label",
		/in chapter 2, <img src=x onerror=window\.__pwned=2>/,
	);
	await inert(ca.getByTestId("part-elsewhere"), "the lines-elsewhere row");
	// The foot: chapter 1 read.
	await marksReady(page, ca);
	await fileAction(ca, "Mark remaining reviewed");
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b2 \/ 4 lines/,
	);
	// The move-on opens b.ts: its marks wait for it.
	const cb = card(page, one, "src/b.ts");
	await expect(cardToggle(cb)).toHaveAttribute("aria-expanded", "true");
	await marksReady(page, cb);
	await fileAction(cb, "Mark remaining reviewed");
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b4 \/ 4 lines/,
	);
	await marksStored(page);
	const foot = page.getByTestId("chapter-foot");
	await foot.scrollIntoViewIfNeeded();
	await inert(foot, "the foot");
	// Overview's section.
	await page.goto(s.url);
	const howTo = page.locator('section[aria-label="How to read it"]');
	await expect(howTo.getByTestId("how-to-read-overview")).toContainText(
		"<img src=x onerror=window.__pwned=5>",
	);
	await expect(howTo.getByTestId("how-to-read-step").first()).toContainText(
		"<img src=x onerror=window.__pwned=6>",
	);
	await inert(howTo, "Overview's section");
	await expect(howTo.locator('a[href^="https://example.com/5"]')).toHaveCount(
		1,
	);
	expect(
		await page.evaluate(() => (window as { __pwned?: number }).__pwned),
	).toBeUndefined();
	expect(dialogs).toEqual([]);
});
