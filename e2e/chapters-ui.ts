/**
 * Review chapters (CAR-537) in e2e tests: a split made through the agent's
 * MCP tools and the page's chapter pieces.
 */
import type { Locator, Page } from "@playwright/test";
import { tapFilesButton } from "./files-ui";
import { expect } from "./fixtures";
import { callTool, join } from "./mcp-tools";

/** A chapter as `set_chapters` takes it. */
export interface SplitChapter {
	title: string;
	intro?: string;
	files?: {
		path: string;
		whole?: boolean;
		rest?: boolean;
		old?: [number, number][];
		new?: [number, number][];
		test?: boolean;
	}[];
	closed?: boolean;
	housekeeping?: boolean;
	chapters?: SplitChapter[];
}

/** An agent joined to a review (the page approves it): its token and /mcp. */
export interface Joined {
	token: string;
	mcp: string;
}

/** Joins an agent to the review the page shows (the page's Approve). */
export const joinAgent = (page: Page, url: string): Promise<Joined> =>
	join(page, url);

/**
 * Stores a split through the agent's tools (`set_chapters`) and returns
 * each chapter's id by its title, as the `chapters` tool reads them back.
 */
export async function splitWith(
	agent: Joined,
	chapters: SplitChapter[],
	opts: {
		replace?: boolean;
		/** The split's overview (Markdown) and flow (a step's chapter by its number, "1.2"). */
		overview?: string;
		flow?: { step: string; chapter?: string }[];
	} = {},
): Promise<Map<string, string>> {
	const { token, mcp } = agent;
	const read = await callTool(mcp, "chapters", { token });
	const head = (read.head as { commit: string }).commit;
	const check = await callTool(mcp, "set_chapters", {
		token,
		head,
		overview: opts.overview ?? "How the change reads.",
		flow: opts.flow ?? [],
		chapters: chapters.map(withIntro),
		...(opts.replace ? { replace: true } : {}),
	});
	expect(check.stored).toBe(true);
	const after = await callTool(mcp, "chapters", { token });
	const ids = new Map<string, string>();
	const walk = (value: unknown) => {
		if (Array.isArray(value)) {
			for (const v of value) walk(v);
			return;
		}
		if (!value || typeof value !== "object") return;
		const o = value as Record<string, unknown>;
		if (typeof o.id === "string" && typeof o.title === "string") {
			ids.set(o.title, o.id);
		}
		for (const v of Object.values(o)) walk(v);
	};
	walk(check);
	walk(after);
	return ids;
}

/** The review as the server answers it (the latest patch set unless `search` says). */
export async function serverReview(url: string, search = "") {
	const res = await fetch(reviewApi(url, "review", search));
	expect(res.status).toBe(200);
	return (await res.json()) as {
		revision: string;
		progress: { lines: { total: number; reviewed: number } };
		files: { path: string; clusters: { key: string; state: string }[] }[];
	};
}

/**
 * Marks what is left to read in each of `paths` on the server, as the file
 * header's Mark remaining does: its unreviewed clusters only, so a carried
 * mark or a cross-off stays as it is. Without the page: for a test's setup,
 * whose proof lies elsewhere.
 * On a head that is no patch set yet (`search`: `head=…`) it starts the
 * next one, with the marks carried to it. A page open meanwhile doesn't
 * hear of it: open or reload it after.
 */
export async function markRead(url: string, paths: string[], search = "") {
	const { revision, files } = await serverReview(url, search);
	const changes = paths.flatMap((path) => {
		const clusters = files.find((f) => f.path === path)?.clusters ?? [];
		const left = clusters.filter((c) => c.state === "unreviewed");
		if (left.length === 0) throw new Error(`Nothing left to mark in ${path}`);
		return left.map((c) => ({ key: c.key, state: "reviewed" }));
	});
	const res = await fetch(reviewApi(url, "review/states"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ revision, changes }),
	});
	expect(res.status).toBe(200);
}

/** The review's API address for `path`, its page's query and `search` on it. */
function reviewApi(url: string, path: string, search = "") {
	const u = new URL(url);
	const q = new URLSearchParams(u.search);
	for (const [k, v] of new URLSearchParams(search)) q.set(k, v);
	return `${u.origin}/api/r/${u.pathname.split("/").at(-1)}/${path}?${q}`;
}

const withIntro = (c: SplitChapter): SplitChapter => ({
	...c,
	intro: c.intro ?? `About ${c.title}.`,
	...(c.chapters ? { chapters: c.chapters.map(withIntro) } : {}),
});

export const strip = (page: Page) => page.getByTestId("chapter-strip");

/** The strip's nth chapter (1-based; Unplaced is apart). */
export const chapterItem = (page: Page, n: number) =>
	strip(page)
		.getByTestId("chapter-strip-item")
		.nth(n - 1);

/** The page's nth chapter card (1-based). */
export const chapterCard = (page: Page, n: number) =>
	page.getByTestId("chapter-card").nth(n - 1);

/** A file's card in a section (a chapter's id, or "unplaced"). */
export const card = (page: Page, section: string, path: string): Locator =>
	page
		.locator(`section[data-card^="${section}:"]`)
		.and(page.getByRole("region", { name: path, exact: true }));

/** A cut card's rows that name where its other lines are. */
export const elsewhereRow = (cardEl: Locator) =>
	cardEl.getByTestId("part-elsewhere").getByRole("button");

/** A card's open/close toggle (its header's). */
export const cardToggle = (cardEl: Locator) =>
	cardEl.locator(":scope > header button[data-file-toggle]").first();

/** The chapter chip on the progress bar. */
export const chip = (page: Page) => page.getByTestId("chapter-chip");

/** A chapter page's outline: the left panel's Files tab, or the phone's Files sheet. */
export const outline = (page: Page) => page.getByTestId("chapter-outline");

/** A file's rows in the outline (a file cut between two sections has two). */
export const outlineRow = (page: Page, path: string): Locator =>
	outline(page)
		.getByTestId("chapter-outline-file")
		.and(page.locator(`[title="${path}"]`));

/** A section's row in the outline (its name picks its card). */
export const outlineSection = (page: Page, name: string): Locator =>
	outline(page)
		.getByTestId("chapter-outline-section")
		.and(page.locator(`[title="${name}"]`));

/** A section's fold control in the outline. */
export const outlineFold = (page: Page, name: string): Locator =>
	outline(page)
		.getByTestId("chapter-outline-fold")
		.and(
			page.locator(
				`[aria-label="Fold ${name}"], [aria-label="Unfold ${name}"]`,
			),
		);

const narrowView = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;

/**
 * The outline, in the left panel or (on a phone) in the Files sheet, which
 * `use` may close by a pick; else it is closed after.
 */
export async function withOutline(
	page: Page,
	use: (outline: Locator) => Promise<void>,
) {
	const sheet = page.getByRole("dialog", { name: "Files" });
	if (narrowView(page)) await tapFilesButton(page);
	await expect(outline(page)).toBeVisible();
	await use(outline(page));
	if (narrowView(page) && (await sheet.isVisible())) {
		await sheet.getByRole("button", { name: "Close" }).click();
		await expect(sheet).toBeHidden();
	}
}
