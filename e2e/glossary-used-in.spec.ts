import type { Locator, Page, Route } from "@playwright/test";
import type { GlossaryEntry } from "../src/shared/glossary";
import { expect, test } from "./agent-ui";
import {
	expectNoPageOverflow,
	fileSection,
	marksReady,
	openFiles,
	progress,
	tapHeight,
	tapWidth,
} from "./files-ui";
import { expectLoadingThen, type PrOptions } from "./fixtures";

/*
 * Used in (CAR-382,
 * docs/superpowers/specs/2026-11-30-glossary-used-in-design.md): an
 * entry lists the lines of the comparison on screen where its term is
 * used, and the card says how many.
 */

const WORKER = "src/enrich/worker.ts";
const OTHER = "src/enrich/other.ts";
const BASE = ["export const version = 1;", ""];
const FILLER = Array.from({ length: 12 }, (_, i) => `  // step ${i}`);
const ADDED = [
	"export class Worker {",
	"  constructor(private roles: RoleMap) {}",
	...FILLER,
	"}",
];
/** New line numbers of ADDED's lines. */
const LINE = (i: number) => BASE.length + 1 + i;
/** OTHER's lines: line 5 mentions the synonym (context), line 6 is removed. */
const OTHER_BASE = Array.from({ length: 10 }, (_, i) =>
	i === 4
		? "// keeps the roster"
		: i === 5
			? "const m = RoleMap.from(cfg);"
			: `const a${i} = ${i};`,
);
const OTHER_HEAD = OTHER_BASE.map((l, i) =>
	i === 5 ? "const m = new Thing(cfg);" : l,
);
const text = (lines: string[]) => `${lines.join("\n")}\n`;
const fixture: PrOptions = {
	base: { [WORKER]: text(BASE), [OTHER]: text(OTHER_BASE) },
	files: [
		{
			message: "Worker and roles",
			files: {
				[WORKER]: text([...BASE, ...ADDED]),
				[OTHER]: text(OTHER_HEAD),
			},
		},
	],
};
const ROLEMAP = {
	term: "RoleMap",
	synonyms: ["roster"],
	definition: "Tenant → Role lookup.",
};

/** `/api/r/<id>/<path>` of the review at `url`, with its key. */
function api(url: string, path: string): string {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	return `${u.origin}/api/r/${id}/${path}${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

async function define(
	url: string,
	seed: Omit<GlossaryEntry, "id" | "by" | "books">,
): Promise<GlossaryEntry> {
	const res = await fetch(api(url, "glossary"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			...seed,
			clientId: `e2e-${Math.random().toString(36).slice(2)}`,
		}),
	});
	if (!res.ok)
		throw new Error(`define answered ${res.status}: ${await res.text()}`);
	return (await res.json()) as GlossaryEntry;
}

/** The since view's engine and a new head's read run git (glossary.spec.ts). */
const GIT_WAIT = { timeout: 30_000 };

const card = (page: Page) => page.getByTestId("glossary-card");
const glossary = (page: Page) =>
	page
		.getByRole("complementary", { name: "Glossary" })
		.or(page.getByRole("dialog", { name: "Glossary" }));
const usedIn = (page: Page) => glossary(page).getByTestId("glossary-used-in");
const places = (page: Page) => usedIn(page).getByTestId("used-in-row");
const openAllButton = (page: Page) =>
	usedIn(page).getByTestId("used-in-open-all");

/** Opens every file of Used in (they come closed), unless all are open. */
async function openAll(page: Page, isMobile: boolean) {
	const button = openAllButton(page);
	await expect(button).toBeVisible(GIT_WAIT);
	if ((await button.getAttribute("aria-label")) === "Open all")
		await tap(button, isMobile);
	await expect(button).toHaveAccessibleName("Close all");
}

/** The file's section with its lines shown: opened when it came collapsed. */
async function expanded(section: Locator, wait = {}) {
	const expand = section.getByRole("button", { name: "Expand file" });
	const line = section.getByTestId("diff-line").first();
	await expect(expand.or(line).first()).toBeVisible(wait);
	if (await expand.isVisible()) await expand.click();
	await expect(line).toBeVisible(wait);
	return section;
}

const newRow = (section: Locator, n: number) =>
	section.locator(`tr[data-testid="diff-line"][data-new-no="${n}"]`);
const oldRow = (section: Locator, n: number) =>
	section.locator(`tr[data-testid="diff-line"][data-old-no="${n}"]`);

/** Opens RoleMap's card from its underline on worker line `n`. */
async function openCard(
	page: Page,
	section: Locator,
	n: number,
	isMobile: boolean,
) {
	const term = newRow(section, n)
		.locator('[data-code-cell][data-side="RIGHT"] [data-glossary]')
		.filter({ hasText: "RoleMap" })
		.first();
	await expect(term).toBeVisible(GIT_WAIT);
	if (isMobile) await term.tap();
	else await term.click();
	await expect(card(page)).toBeVisible();
}

const tap = async (target: Locator, isMobile: boolean) => {
	if (isMobile) await target.tap();
	else await target.click();
};

test("the card counts the uses and opens Used in: both sides, a synonym on a context line once; a row opens its line", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await define(s.url, ROLEMAP);
	await openFiles(page, s.url);
	const worker = await expanded(fileSection(page, WORKER));
	await openCard(page, worker, LINE(1), isMobile);
	const uses = card(page).getByTestId("glossary-card-uses");
	await expect(uses).toHaveText("3 uses");
	await tap(uses, isMobile);
	await expect(card(page)).toHaveCount(0);
	await expect(usedIn(page)).toBeInViewport();
	await expect(usedIn(page).getByTestId("used-in-summary")).toHaveText(
		"3 places · 2 files",
	);
	// The heading's filigree (CAR-390): two flourishes, hidden from the name,
	// and the label on one line, a phone's too.
	const heading = usedIn(page).getByRole("heading", { name: "Used in" });
	await expect(heading.getByTestId("flourish")).toHaveCount(2);
	for (const f of await heading.getByTestId("flourish").all())
		await expect(f).toBeVisible();
	const label = heading.getByText("Used in", { exact: true });
	const lines = await label.evaluate((el) => {
		const r = el.getBoundingClientRect();
		return Math.round(
			r.height / Number.parseFloat(getComputedStyle(el).lineHeight),
		);
	});
	expect(lines).toBe(1);
	// The tree's order: other.ts, then worker.ts.
	const paths = await usedIn(page)
		.getByTestId("used-in-file")
		.evaluateAll((els) => els.map((e) => e.getAttribute("data-path")));
	expect(paths).toEqual([OTHER, WORKER]);
	await openAll(page, isMobile);
	const rows = await places(page).evaluateAll((els) =>
		els.map(
			(e) =>
				`${e.getAttribute("data-side")}:${e.getAttribute("data-line")} ${e.querySelector("mark")?.textContent}`,
		),
	);
	expect(rows).toEqual([
		"RIGHT:5 roster",
		"LEFT:6 RoleMap",
		`RIGHT:${LINE(1)} RoleMap`,
	]);
	await expect(places(page).nth(1).getByTestId("used-in-removed")).toHaveText(
		"−",
	);
	await expect(places(page).nth(0).getByTestId("used-in-removed")).toHaveCount(
		0,
	);
	// Rows are tap targets; nothing overflows the phone.
	for (const row of await places(page).all())
		expect(await tapHeight(row)).toBeGreaterThanOrEqual(40);
	if (isMobile) await expectNoPageOverflow(page);

	// The removed line opens on its side; a phone's panel gives way.
	await tap(places(page).nth(1), isMobile);
	const target = oldRow(fileSection(page, OTHER), 6);
	await expect(target).toHaveAttribute("data-landed");
	await expect(target).toBeInViewport();
	if (isMobile) await expect(glossary(page)).toHaveCount(0);
	else await expect(glossary(page)).toBeVisible();
});

/** The background a token paints, as the browser computes it. */
const tokenBg = (page: Page, token: string) =>
	page.evaluate((t) => {
		const probe = document.createElement("div");
		probe.style.background = `var(${t})`;
		document.body.append(probe);
		const bg = getComputedStyle(probe).backgroundColor;
		probe.remove();
		return bg;
	}, token);

test("files come closed; Open all and Close all; a row takes its line's tone (added green, removed red, context neutral)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await define(s.url, ROLEMAP);
	await openFiles(page, s.url);
	const worker = await expanded(fileSection(page, WORKER));
	await openCard(page, worker, LINE(1), isMobile);
	await tap(card(page).getByTestId("glossary-card-uses"), isMobile);
	await expect(usedIn(page).getByTestId("used-in-summary")).toHaveText(
		"3 places · 2 files",
	);
	const files = usedIn(page).getByTestId("used-in-file");
	const toggles = usedIn(page).getByTestId("used-in-file-toggle");
	await expect(files).toHaveCount(2);
	// Closed: the headers, each with its count, and no rows.
	await expect(places(page)).toHaveCount(0);
	for (const t of await toggles.all())
		await expect(t).toHaveAttribute("aria-expanded", "false");
	await expect(files.nth(0).getByTestId("used-in-file-header")).toContainText(
		OTHER,
	);
	await expect(files.nth(0).getByTestId("used-in-file-count")).toHaveText("2");
	await expect(toggles.nth(0)).toHaveAccessibleName(`${OTHER} 2 places`);
	// Tap targets, and nothing overflows the phone.
	expect(await tapHeight(toggles.nth(0))).toBeGreaterThanOrEqual(40);
	expect(await tapHeight(openAllButton(page))).toBeGreaterThanOrEqual(40);
	if (isMobile) await expectNoPageOverflow(page);
	// One file opens by itself.
	await tap(toggles.nth(0), isMobile);
	await expect(toggles.nth(0)).toHaveAttribute("aria-expanded", "true");
	await expect(files.nth(0).getByTestId("used-in-row")).toHaveCount(2);
	await expect(files.nth(1).getByTestId("used-in-row")).toHaveCount(0);
	await expect(openAllButton(page)).toHaveAccessibleName("Open all");
	// Open all: every file, and the button turns to Close all.
	await tap(openAllButton(page), isMobile);
	await expect(places(page)).toHaveCount(3);
	await expect(openAllButton(page)).toHaveAccessibleName("Close all");
	if (isMobile) await expectNoPageOverflow(page);

	// Each row in its line's tone on the PR (no pointer over them).
	if (!isMobile) await page.mouse.move(0, 0);
	const tones = {
		context: "--color-code",
		del: "--color-del",
		add: "--color-add",
	};
	const byKind = await places(page).evaluateAll((els) =>
		els.map((e) => ({
			kind: e.getAttribute("data-kind") ?? "",
			bg: getComputedStyle(e).backgroundColor,
		})),
	);
	expect(byKind.map((r) => r.kind)).toEqual(["context", "del", "add"]);
	for (const r of byKind)
		expect(r.bg).toBe(await tokenBg(page, tones[r.kind as keyof typeof tones]));
	await expect(places(page).nth(1)).toHaveClass(/\bbg-del\b/);
	await expect(places(page).nth(2)).toHaveClass(/\bbg-add\b/);
	expect(byKind[1]?.bg).not.toBe(byKind[2]?.bg);

	// Close all: every file closed again.
	await tap(openAllButton(page), isMobile);
	await expect(places(page)).toHaveCount(0);
	await expect(openAllButton(page)).toHaveAccessibleName("Open all");
});

const LONG = `src/${"a-rather-long-directory-name/".repeat(4)}roles.ts`;

test("a long path scrolls in its header, starting at its end (the file name); the header still toggles", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr({
		base: { [WORKER]: text(BASE), [LONG]: text(["const a = 1;"]) },
		files: [
			{
				message: "long",
				files: {
					[WORKER]: text([...BASE, ...ADDED]),
					[LONG]: text(["const a = 1;", "const m = new RoleMap();"]),
				},
			},
		],
	});
	const s = await startCrb();
	await define(s.url, ROLEMAP);
	await openFiles(page, s.url);
	const worker = await expanded(fileSection(page, WORKER));
	await openCard(page, worker, LINE(1), isMobile);
	await tap(card(page).getByTestId("glossary-card-uses"), isMobile);
	const long = usedIn(page).locator(
		`[data-testid="used-in-file"][data-path="${LONG}"]`,
	);
	const path = long.getByTestId("used-in-file-path");
	await expect(path).toHaveText(LONG);
	// Scrolled to its end: the file name shows, the rest is to the left.
	await expect
		.poll(() =>
			path.evaluate((el) => ({
				scrolled: el.scrollLeft > 0,
				atEnd: el.scrollLeft + el.clientWidth >= el.scrollWidth - 1,
			})),
		)
		.toEqual({ scrolled: true, atEnd: true });
	await expect(long.getByTestId("used-in-path-fade")).toBeVisible();
	const name = await path.evaluate((el) => {
		const range = document.createRange();
		const node = el.querySelector("span")?.firstChild as Text;
		range.setStart(node, node.length - "roles.ts".length);
		range.setEnd(node, node.length);
		const r = range.getBoundingClientRect();
		const box = el.getBoundingClientRect();
		return r.left >= box.left && r.right <= box.right + 1;
	});
	expect(name).toBe(true);
	if (isMobile) await expectNoPageOverflow(page);
	const toggle = long.getByTestId("used-in-file-toggle");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	// Scrolling the path (a phone's pan, a desktop's wheel) toggles nothing.
	const box = await path.boundingBox();
	if (!box) throw new Error("no path box");
	if (isMobile) {
		// A finger pans right across the path (scrolling it left), in steps,
		// then rests before it lifts: no fling runs on, so the tap below is a
		// tap (a tap during a fling only stops it, as on a real phone). The
		// events carry their own times, a second back, so the rest needs no
		// wait.
		const y = box.y + box.height / 2;
		const from = box.x + 20;
		const span = box.width * 0.7;
		const start = Date.now() / 1000 - 1;
		const cdp = await page.context().newCDPSession(page);
		const touch = (
			type: "touchStart" | "touchMove" | "touchEnd",
			x: number,
			at: number,
		) =>
			cdp.send("Input.dispatchTouchEvent", {
				type,
				touchPoints: type === "touchEnd" ? [] : [{ x, y }],
				timestamp: start + at,
			});
		await touch("touchStart", from, 0);
		for (let i = 1; i <= 10; i++)
			await touch("touchMove", from + (span * i) / 10, i * 0.016);
		await touch("touchEnd", from + span, 0.5);
		await cdp.detach();
	} else {
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		await page.mouse.wheel(-200, 0);
	}
	await expect
		.poll(() =>
			path.evaluate(
				(el) => el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
			),
		)
		.toBe(true);
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	// A tap on the path opens the file; on the header again closes it.
	expect(await tapHeight(toggle)).toBeGreaterThanOrEqual(40);
	expect(await tapWidth(toggle)).toBeGreaterThanOrEqual(40);
	await tap(path, isMobile);
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect(long.getByTestId("used-in-row")).toHaveCount(1);
	await tap(toggle, isMobile);
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(long.getByTestId("used-in-row")).toHaveCount(0);
});

test("the since view lists the since view's lines only", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	for (const path of [WORKER, OTHER]) {
		const section = await expanded(fileSection(page, path));
		await marksReady(page, section);
		const boxes = section.getByRole("checkbox", {
			name: "Mark cluster reviewed",
		});
		const n = await boxes.count();
		for (let i = 0; i < n; i++) await boxes.nth(i).click();
	}
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	// The new line sits far below the constructor: not even its context.
	const stop = "  stop(m: RoleMap) {}";
	p.moveHead({
		message: "stop",
		files: {
			[WORKER]: text([...BASE, ...ADDED.slice(0, -1), stop, "}"]),
		},
	});
	await define(s.url, ROLEMAP);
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
	await expect(page).toHaveURL(/head=[0-9a-f]{40}/);
	const stopLine = LINE(ADDED.length - 1);
	const since = await expanded(fileSection(page, WORKER), GIT_WAIT);
	await openCard(page, since, stopLine, isMobile);
	await expect(card(page).getByTestId("glossary-card-uses")).toHaveText(
		"1 use",
	);
	await tap(card(page).getByTestId("glossary-card-uses"), isMobile);
	await expect(usedIn(page).getByTestId("used-in-summary")).toHaveText(
		"1 place · 1 file",
		GIT_WAIT,
	);
	await openAll(page, isMobile);
	await expect(places(page)).toHaveCount(1);
	await expect(places(page)).toHaveAttribute("data-line", String(stopLine));
	// A row keeps the since comparison.
	const head = new URL(page.url()).searchParams.get("head");
	await tap(places(page), isMobile);
	const target = newRow(fileSection(page, WORKER), stopLine);
	await expect(target).toHaveAttribute("data-landed");
	await expect(page).toHaveURL(new RegExp(`head=${head}`));
});

test("while files' hunks load, Used in says Searching… and never Not in this diff; the card shows no count", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await define(s.url, ROLEMAP);
	await openFiles(page, s.url);
	const worker = await expanded(fileSection(page, WORKER));
	await expect(
		newRow(worker, LINE(1)).locator("[data-glossary]").first(),
	).toBeVisible();
	// From here every hunks request waits: OTHER's context line (the
	// synonym) can only come from its hunks.
	const held: Route[] = [];
	let holding = true;
	await page.route("**/api/r/*/files/**hunks?**", (route) => {
		if (holding) held.push(route);
		else void route.continue();
	});
	await openCard(page, worker, LINE(1), isMobile);
	// Not known yet: a spinner in the count's slot, no count (never 0).
	await expect(
		card(page).getByTestId("glossary-card-uses-loading"),
	).toBeVisible();
	await expect(card(page).getByTestId("glossary-card-uses")).toHaveCount(0);
	await card(page).getByRole("button", { name: "Open in glossary" }).click();
	await expectLoadingThen({
		loading: usedIn(page).getByTestId("used-in-searching"),
		empty: [
			usedIn(page).getByTestId("used-in-none"),
			usedIn(page).getByTestId("used-in-summary"),
		],
		release: async () => {
			await expect(usedIn(page)).toHaveAttribute("aria-busy", "true");
			holding = false;
			for (const r of held.splice(0)) await r.continue();
		},
		result: usedIn(page).getByTestId("used-in-summary"),
	});
	await expect(usedIn(page).getByTestId("used-in-summary")).toHaveText(
		"3 places · 2 files",
	);
});

const MAP = "src/enrich/map.ts";
const MAP_BASE = Array.from({ length: 20 }, (_, i) =>
	i === 14 ? "const keep = RoleMap.empty();" : `const b${i + 1} = ${i + 1};`,
);
/** PS1: ten lines on top (line 3 mentions RoleMap), then the base (keep at 25). */
const MAP_PS1 = [
	...Array.from({ length: 10 }, (_, i) =>
		i === 2 ? "const early = RoleMap.of(1);" : `// p${i + 1}`,
	),
	...MAP_BASE,
];
/** PS2: early and keep removed, late added at the end (line 29). */
const MAP_PS2 = [
	...MAP_PS1.filter(
		(l) => !l.startsWith("const early") && !l.startsWith("const keep"),
	),
	"const late = RoleMap.of(2);",
];

test("the since view's removed rows: a base line and a line only the compared patch set had each land on their row", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr({
		base: { [MAP]: text(MAP_BASE) },
		files: [{ message: "ps1", files: { [MAP]: text(MAP_PS1) } }],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const first = await expanded(fileSection(page, MAP));
	await marksReady(page, first);
	const boxes = first.getByRole("checkbox", { name: "Mark cluster reviewed" });
	const n = await boxes.count();
	for (let i = 0; i < n; i++) await boxes.nth(i).click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	p.moveHead({ message: "ps2", files: { [MAP]: text(MAP_PS2) } });
	await define(s.url, ROLEMAP);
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
	await expect(page).toHaveURL(/head=[0-9a-f]{40}/);
	const head = new URL(page.url()).searchParams.get("head");
	const late = MAP_PS2.length;
	const openUsedIn = async () => {
		if (!(await usedIn(page).isVisible())) {
			const since = await expanded(fileSection(page, MAP), GIT_WAIT);
			await openCard(page, since, late, isMobile);
			const uses = card(page).getByTestId("glossary-card-uses");
			await expect(uses).toHaveText("3 uses", GIT_WAIT);
			await tap(uses, isMobile);
		}
		await openAll(page, isMobile);
	};
	await openUsedIn();
	// Shown as the since view numbers its rows: the compared patch set's.
	const rows = await places(page).evaluateAll((els) =>
		els.map(
			(e) => `${e.getAttribute("data-side")}:${e.getAttribute("data-line")}`,
		),
	);
	expect(rows).toEqual(["LEFT:3", "LEFT:25", `RIGHT:${late}`]);
	// The since view's tones: its removed rows red, its added one green.
	expect(
		await places(page).evaluateAll((els) =>
			els.map((e) => e.getAttribute("data-kind")),
		),
	).toEqual(["del", "del", "add"]);
	for (const old of [25, 3]) {
		await openUsedIn();
		await tap(
			places(page).and(page.locator(`[data-side="LEFT"][data-line="${old}"]`)),
			isMobile,
		);
		const target = oldRow(fileSection(page, MAP), old);
		await expect(target).toHaveAttribute("data-landed");
		await expect(target).toBeInViewport();
		await expect(page).toHaveURL(new RegExp(`head=${head}`));
	}
});

const ODD = "src/odd&line=9#x.ts";

test("a row's link keeps an odd path whole and opens that file", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr({
		base: { [WORKER]: text(BASE), [ODD]: text(["const a = 1;"]) },
		files: [
			{
				message: "odd",
				files: {
					[WORKER]: text([...BASE, ...ADDED]),
					[ODD]: text(["const a = 1;", "const m = new RoleMap();"]),
				},
			},
		],
	});
	const s = await startCrb();
	await define(s.url, ROLEMAP);
	await openFiles(page, s.url);
	const worker = await expanded(fileSection(page, WORKER));
	await openCard(page, worker, LINE(1), isMobile);
	await tap(card(page).getByTestId("glossary-card-uses"), isMobile);
	const oddFile = usedIn(page).locator(
		`[data-testid="used-in-file"][data-path="${ODD}"]`,
	);
	await tap(oddFile.getByTestId("used-in-file-toggle"), isMobile);
	const row = oddFile.getByTestId("used-in-row");
	const href = await row.getAttribute("href");
	const search = new URL(href ?? "", page.url()).searchParams;
	expect(search.get("path")).toBe(ODD);
	expect(search.get("line")).toBe("2");
	expect(search.get("side")).toBe("RIGHT");
	await tap(row, isMobile);
	const target = newRow(fileSection(page, ODD), 2);
	await expect(target).toHaveAttribute("data-landed");
	await expect(target).toBeInViewport();
});

const GONE = "src/enrich/gone.ts";
const GONE_BASE = Array.from({ length: 6 }, (_, i) => `const g${i} = ${i};`);
/** PS1 changes line 3 to use RoleMap; PS2 puts the base back: a gone file. */
const GONE_PS1 = GONE_BASE.map((l, i) =>
	i === 2 ? "const g2 = RoleMap.of(2);" : l,
);

test("the since view's gone file is listed, and its row lands on its line; a link to its lines lands too (CAR-515)", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	// Two patch sets marked, then five since-view loads (the view, a
	// reload, a pasted link to line 6, a reload, a pasted link to line
	// 40), each waiting on the engine's git work: past the default
	// timeout on a loaded machine.
	test.slow();
	const p = await pr({
		base: { [WORKER]: text(BASE), [GONE]: text(GONE_BASE) },
		files: [
			{
				message: "ps1",
				files: {
					[WORKER]: text([...BASE, ...ADDED]),
					[GONE]: text(GONE_PS1),
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	for (const path of [WORKER, GONE]) {
		const section = await expanded(fileSection(page, path));
		await marksReady(page, section);
		const boxes = section.getByRole("checkbox", {
			name: "Mark cluster reviewed",
		});
		const n = await boxes.count();
		for (let i = 0; i < n; i++) await boxes.nth(i).click();
	}
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	const stop = "  stop(m: RoleMap) {}";
	p.moveHead({
		message: "ps2",
		files: {
			[WORKER]: text([...BASE, ...ADDED.slice(0, -1), stop, "}"]),
			[GONE]: text(GONE_BASE),
		},
	});
	await define(s.url, ROLEMAP);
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
	await expect(page).toHaveURL(/head=[0-9a-f]{40}/);
	const stopLine = LINE(ADDED.length - 1);
	const since = await expanded(fileSection(page, WORKER), GIT_WAIT);
	await openCard(page, since, stopLine, isMobile);
	const uses = card(page).getByTestId("glossary-card-uses");
	await expect(uses).toHaveText("2 uses", GIT_WAIT);
	await tap(uses, isMobile);
	await expect(usedIn(page).getByTestId("used-in-summary")).toHaveText(
		"2 places · 2 files",
	);
	const goneFile = usedIn(page).locator(
		`[data-testid="used-in-file"][data-path="${GONE}"]`,
	);
	await expect(goneFile).toHaveAttribute("data-gone", "true");
	await tap(goneFile.getByTestId("used-in-file-toggle"), isMobile);
	const row = goneFile.getByTestId("used-in-row");
	// PS1's line 3, a line only it had: shown on its removed row 3.
	await expect(row).toHaveAttribute("data-side", "LEFT");
	await expect(row).toHaveAttribute("data-line", "3");
	const href = new URL((await row.getAttribute("href")) ?? "", page.url());
	expect(href.searchParams.get("path")).toBe(GONE);
	expect(href.searchParams.get("line")).toBe("3");
	await tap(row, isMobile);
	const section = fileSection(page, GONE);
	const removed = oldRow(section, 3);
	await expect(removed).toHaveAttribute("data-landed");
	await expect(removed).toBeInViewport();
	await expect(removed).toHaveAttribute("data-picked", "true");
	await expect(page.getByTestId("landing-hint")).toHaveCount(0);
	// The address names the gone file it landed in (its line has no
	// number to name: one only PS1 had), and a reload lands there again.
	await expect(page).toHaveURL(
		(u) => u.searchParams.get("path") === GONE && !u.searchParams.has("line"),
	);
	await page.reload();
	const again = fileSection(page, GONE);
	await expect(again.getByTestId("diff-line").first()).toBeVisible(GIT_WAIT);
	await expect(again).toBeInViewport();
	await expect(page.getByTestId("landing-hint")).toHaveCount(0);

	// A pasted link (a thread's, an agent's) to a line of it, on a fresh
	// load: it waits for the since answer, then lands and picks.
	const land = async (line: number) => {
		const url = new URL(page.url());
		url.searchParams.set("path", GONE);
		url.searchParams.set("line", String(line));
		url.searchParams.set("side", "RIGHT");
		await page.goto(url.toString());
	};
	await land(6);
	const kept = newRow(fileSection(page, GONE), 6);
	await expect(kept).toHaveAttribute("data-landed", GIT_WAIT);
	await expect(kept).toBeInViewport();
	await expect(kept).toHaveAttribute("data-picked", "true");
	await expect(page.getByTestId("landing-hint")).toHaveCount(0);
	// The address keeps the line it landed on; a reload lands again.
	await expect(page).toHaveURL(
		(u) =>
			u.searchParams.get("path") === GONE &&
			u.searchParams.get("line") === "6" &&
			u.searchParams.get("side") === "RIGHT",
	);
	await page.reload();
	const keptAgain = newRow(fileSection(page, GONE), 6);
	await expect(keptAgain).toHaveAttribute("data-landed", GIT_WAIT);
	await expect(keptAgain).toHaveAttribute("data-picked", "true");

	// A line the file doesn't show: the hint, as for any file.
	await land(40);
	const hint = fileSection(page, GONE).getByTestId("landing-hint");
	await expect(hint).toContainText("Line 40", GIT_WAIT);
	await expect(fileSection(page, GONE).locator("tr[data-landed]")).toHaveCount(
		0,
	);
});
