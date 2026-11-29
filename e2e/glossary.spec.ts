import type { Locator, Page } from "@playwright/test";
import type { GlossaryEntry } from "../src/shared/glossary";
import { expect, test } from "./agent-ui";
import {
	expectNoPageOverflow,
	fileSection,
	marksReady,
	openFiles,
	progress,
	sideBySide,
	tapHeight,
} from "./files-ui";
import { installClock, type PrOptions } from "./fixtures";

/*
 * The reviewer's personal glossary (CAR-335,
 * docs/superpowers/specs/2026-11-29-glossary-design.md): terms underlined
 * in the code with a card on hover or tap, the glossary panel opened from
 * the selection's book icon, the agent's entries arriving without a reload.
 */

const WORKER = "src/enrich/worker.ts";
const ADDED = [
	"// An enricher never writes a Role it didn't read.",
	"export class EnrichmentWorker {",
	"  constructor(private roleMap: RoleMap, private queue: IngestQueue) {}",
	"  async enrich(e: Entity) {",
	"    const roles = this.roleMapCache.get(e.tenant);",
	"    return { ...e, roles, bitmap: 0 };",
	"  }",
	"}",
];
const BASE = ["export const version = 1;", ""];
const fixture: PrOptions = {
	base: { [WORKER]: `${BASE.join("\n")}\n` },
	files: [
		{
			message: "Enrichment worker",
			files: { [WORKER]: `${[...BASE, ...ADDED].join("\n")}\n` },
		},
	],
};
/** New line numbers of ADDED's lines. */
const LINE = (i: number) => BASE.length + 1 + i;

type Seed = Omit<GlossaryEntry, "id" | "by"> & { id?: string };
const SEED: Seed[] = [
	{
		term: "EnrichmentWorker",
		synonyms: ["enricher"],
		definition:
			"Pulls raw Entities off the ingest queue and attaches Roles from the RoleMap. Started by `startWorkers()`.",
	},
	{ term: "Entity", synonyms: [], definition: "One customer record." },
	{ term: "Role", synonyms: [], definition: "A permission bundle." },
	{ term: "RoleMap", synonyms: [], definition: "Tenant → Role lookup." },
	{ term: "map", synonyms: [], definition: "Never inside bitmap." },
];

/** `/api/r/<id>/<path>` of the review at `url`, with its key. */
function api(url: string, path: string): string {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	return `${u.origin}/api/r/${id}/${path}${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** Defines `seed` through the glossary route, as the panel's Add does. */
async function define(url: string, seed: Seed): Promise<GlossaryEntry> {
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

async function seed(url: string): Promise<Record<string, string>> {
	const ids: Record<string, string> = {};
	for (const s of SEED) ids[s.term] = (await define(url, s)).id;
	return ids;
}

const row = (section: Locator, n: number) =>
	section.locator(`tr[data-testid="diff-line"][data-new-no="${n}"]`);

/** A line's underlined runs: [entry id, text], touching runs of one entry joined. */
async function underlines(line: Locator): Promise<[string, string][]> {
	const code = line.locator('[data-code-cell][data-side="RIGHT"] [data-code]');
	await expect(code.locator("[data-glossary]").first()).toBeVisible();
	return code.evaluate((el) => {
		const out: [string, string][] = [];
		let last: Element | null = null;
		for (const g of el.querySelectorAll<HTMLElement>("[data-glossary]")) {
			const prev = out.at(-1);
			let between = "x";
			if (last) {
				const r = document.createRange();
				r.setStartAfter(last);
				r.setEndBefore(g);
				between = r.toString();
			}
			// One match cut into runs by syntax tokens: nothing between them.
			if (prev && prev[0] === g.dataset.glossary && between === "")
				prev[1] += g.textContent ?? "";
			else out.push([g.dataset.glossary ?? "", g.textContent ?? ""]);
			last = g;
		}
		return out;
	});
}

async function openWorker(page: Page, url: string) {
	await openFiles(page, url);
	const section = fileSection(page, WORKER);
	const expand = section.getByRole("button", { name: "Expand file" });
	if (await expand.isVisible()) await expand.click();
	await expect(section.getByTestId("diff-line").first()).toBeVisible();
	return section;
}

const card = (page: Page) => page.getByTestId("glossary-card");

/** A term's first underlined run on new line `n`. */
const term = (section: Locator, n: number, text: string) =>
	row(section, n)
		.locator('[data-code-cell][data-side="RIGHT"] [data-glossary]')
		.filter({ hasText: text })
		.first();

test("terms underline in unified and side by side, the longest match first and never inside a word", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const ids = await seed(s.url);
	const section = await openWorker(page, s.url);
	const check = async () => {
		expect(await underlines(row(section, LINE(0)))).toEqual([
			[ids.EnrichmentWorker, "enricher"],
			[ids.Role, "Role"],
		]);
		expect(await underlines(row(section, LINE(1)))).toEqual([
			[ids.EnrichmentWorker, "EnrichmentWorker"],
		]);
		// roleMap and RoleMap are RoleMap's (longer than Role, than map).
		expect(await underlines(row(section, LINE(2)))).toEqual([
			[ids.RoleMap, "roleMap"],
			[ids.RoleMap, "RoleMap"],
		]);
		// roleMapCache: only roleMap; roles: Role's plural; bitmap: nothing.
		expect(await underlines(row(section, LINE(4)))).toEqual([
			[ids.Role, "roles"],
			[ids.RoleMap, "roleMap"],
		]);
		expect(await underlines(row(section, LINE(5)))).toEqual([
			[ids.Role, "roles"],
		]);
	};
	await check();
	await sideBySide(page, true);
	await expect(
		section.locator('table[data-view="side-by-side"]'),
	).toBeVisible();
	await check();
	await expectNoPageOverflow(page);
});

test("the card: hover opens it after a rest, a link moves it to that entry and back returns; Escape closes it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "hover is a mouse's; the phone's tap has its own test");
	await installClock(page);
	await pr(fixture);
	const s = await startCrb();
	await seed(s.url);
	const section = await openWorker(page, s.url);
	const worker = term(section, LINE(1), "EnrichmentWorker");
	await worker.hover();
	await expect(card(page)).toHaveCount(0);
	await page.clock.fastForward(300);
	await expect(card(page)).toBeVisible();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"EnrichmentWorker",
	);
	await expect(card(page).getByTestId("glossary-card-synonyms")).toHaveText(
		"also enricher",
	);
	// Inline code, never a link; the other entries' terms, links.
	await expect(card(page).locator("code")).toHaveText("startWorkers()");
	await expect(card(page).locator("[data-glossary-link]")).toHaveText([
		"Entities",
		"Roles",
		"RoleMap",
	]);
	// Moving into the card keeps it.
	await card(page).hover();
	await page.clock.fastForward(1000);
	await expect(card(page)).toBeVisible();
	await card(page).getByRole("button", { name: "RoleMap" }).click();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"RoleMap",
	);
	await card(page).getByRole("button", { name: "Back" }).click();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"EnrichmentWorker",
	);
	await page.keyboard.press("Escape");
	await expect(card(page)).toHaveCount(0);
	// Leaving the term before the rest: no card.
	await worker.hover();
	await page.clock.fastForward(100);
	await page.mouse.move(0, 0);
	await page.clock.fastForward(1000);
	await expect(card(page)).toHaveCount(0);
});

test("a tap opens the card (a bottom sheet on a phone); a selection made across a term never opens it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await seed(s.url);
	const section = await openWorker(page, s.url);
	const role = term(section, LINE(0), "Role");
	if (isMobile) await role.tap();
	else await role.click();
	await expect(card(page)).toBeVisible();
	await expect(card(page)).toHaveAttribute(
		"data-mode",
		isMobile ? "sheet" : "popover",
	);
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText("Role");
	for (const name of ["Edit", "Open in glossary"]) {
		expect(
			await tapHeight(card(page).getByRole("button", { name })),
		).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);
	if (isMobile) await card(page).getByRole("button", { name: "Close" }).tap();
	else await page.keyboard.press("Escape");
	await expect(card(page)).toHaveCount(0);
	if (isMobile) return;
	// A drag over the term selects it: no card.
	const box = await term(section, LINE(1), "EnrichmentWorker").boundingBox();
	if (!box) throw new Error("no term");
	await page.mouse.move(box.x + 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, {
		steps: 4,
	});
	await page.mouse.up();
	await expect(page.getByTestId("selection-bar")).toBeVisible();
	await expect(card(page)).toHaveCount(0);
});

test("the since view underlines too", async ({ page, pr, startCrb }) => {
	const p = await pr(fixture);
	const s = await startCrb();
	const ids = await seed(s.url);
	const section = await openWorker(page, s.url);
	await marksReady(page, section);
	const boxes = section.getByRole("checkbox", {
		name: "Mark cluster reviewed",
	});
	const n = await boxes.count();
	for (let i = 0; i < n; i++) await boxes.nth(i).click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	p.moveHead({
		message: "rework",
		files: {
			[WORKER]: `${[...BASE, ...ADDED.slice(0, 7), "  stop(e: Entity) {}", "}"].join("\n")}\n`,
		},
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(page).toHaveURL(/head=[0-9a-f]{40}/);
	const since = fileSection(page, WORKER);
	const expand = since.getByRole("button", { name: "Expand file" });
	if (await expand.isVisible()) await expand.click();
	const added = since
		.getByTestId("diff-line")
		.filter({ hasText: "stop(e: Entity)" })
		.first();
	await expect(added).toBeVisible({ timeout: 30_000 });
	await expect(
		added.locator("[data-glossary]").filter({ hasText: "Entity" }),
	).toHaveAttribute("data-glossary", ids.Entity as string);
});
