import { execFileSync } from "node:child_process";
import type { Locator, Page } from "@playwright/test";
import { testGitEnv } from "../test/git-fixture";
import { cardToggle } from "./chapters-ui";
import { expect, type Pr } from "./fixtures";

/**
 * The changed lines of a PR as git reports them, and as Files changed shows
 * them: for the specs that prove no line is left out (principle 2).
 */

/**
 * git's changed rows of the PR, `path oN` / `path nN` by the new path,
 * sorted; `path o0`: a rename's or a mode change's file-level row.
 */
export function gitRows(p: Pr): string[] {
	const diff = execFileSync(
		"git",
		["diff", "-M", "-U0", "--no-color", p.mergeBase, p.head()],
		{ cwd: p.repo.path, encoding: "utf8", env: testGitEnv() },
	);
	const out: string[] = [];
	let path = "";
	let o = 0;
	let n = 0;
	for (const line of diff.split("\n")) {
		const file = line.match(/^diff --git a\/\S+ b\/(\S+)/);
		const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (file) path = file[1] as string;
		else if (/^(rename from|old mode) /.test(line)) out.push(`${path} o0`);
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
				// One crossed off has "Undo cross-off" for its name.
				body.querySelector(
					'input[type="checkbox"]:is([aria-label="Mark cluster reviewed"], [aria-label="Undo cross-off"])',
				)
			) {
				inBox = true;
			}
			// A file-level change (a rename, a mode): old row 0, one row.
			if (body.hasAttribute("data-file-level")) {
				if (inBox) boxed.push("o0");
				const tr = body.querySelector("tr");
				if (
					tr?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
				) {
					shown.push("o0");
				}
				continue;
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

export const cards = (page: Page) => page.locator("section[data-card]");

/**
 * Every row a page's cards show, each card opened in turn (a closed
 * view's folded sections unfolded first): `path oN` / `path nN`.
 */
export async function pageRows(
	page: Page,
	where: string,
	/** Cards of files with no such row are passed over (the since view's All lists them). */
	paths?: ReadonlySet<string>,
) {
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
		if (paths && !paths.has(path)) continue;
		const toggle = cardToggle(c);
		await toggle.scrollIntoViewIfNeeded();
		if ((await toggle.getAttribute("aria-expanded")) !== "true") {
			await toggle.click();
		}
		await expect(toggle).toHaveAttribute("aria-expanded", "true");
		await expect(
			c.locator('[data-testid="diff-line"], tbody[data-file-level]').first(),
			`${where}: ${path}'s card draws no line`,
		).toBeVisible();
		// A file-level row draws before the lines arrive: wait for them.
		await expect(c.getByTestId("diff-loading")).toHaveCount(0);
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
