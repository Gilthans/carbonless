import type { Locator, Page, Route } from "@playwright/test";
import {
	expectNoPageOverflow,
	fileSection,
	marksReady,
	openFiles,
	progress,
	tapHeight,
} from "./files-ui";
import { expect, expectLoadingThen, test } from "./fixtures";

/*
 * The Mermaid renderer (CAR-436): a .mmd/.mermaid file opens Rendered, its
 * diagrams (before and after) over the file's own rows; a diagram that
 * can't be drawn says why in place and warns on the Rendered button; a
 * ```mermaid fence in a Markdown file draws too. Mermaid runs strict:
 * nothing in a diagram runs or loads.
 */

const FLOW = "docs/flow.mmd";
const ADDED = "docs/sequence.mermaid";
const BROKEN = "docs/broken.mmd";
const DOC = "docs/design.md";

/** A flowchart: `label` near its top, `end` at its bottom, two lines apart. */
const flow = (label: string, end = "Done") =>
	`graph TD\n  Start --> ${label}\n  ${label} --> Check\n  Check --> Review\n  Review --> Ship\n  Ship --> ${end}\n`;

const fixture = {
	base: { [FLOW]: flow("BaseStep"), [BROKEN]: flow("Fine"), "a.txt": "a\n" },
	files: [
		{
			message: "diagrams",
			files: {
				// Two clusters: a tick on one leaves the file open.
				[FLOW]: flow("NewStep", "End"),
				[ADDED]: "sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi\n",
				[BROKEN]: "graph TD\n  A --> \n  ((( nope\n",
				[DOC]:
					"# Design\n\nThe flow:\n\n```mermaid\ngraph LR\n  Ask --> Answer\n```\n\nAfter.\n",
			},
		},
	],
};

const GIT_WAIT = { timeout: 30_000 };

const viewButton = (section: Locator, name: "Rendered" | "Text") =>
	section
		.getByRole("group", { name: "View" })
		.getByRole("button", { name, exact: true });
const shownAs = (section: Locator, renderer: string) =>
	expect(section).toHaveAttribute("data-renderer", renderer);
const diagrams = (section: Locator) => section.getByTestId("mermaid-diagram");
/** The drawn SVGs' text, in order. */
const drawnText = (section: Locator) =>
	section.locator("[data-mermaid-svg]").allTextContents();

async function open(page: Page, path: string) {
	const section = fileSection(page, path);
	await section.getByRole("button", { name: "Expand file" }).click();
	return section;
}

test("a modified .mmd opens Rendered: before and after over the file's rows (side by side, stacked on a phone); an added one shows one diagram; a tick there is Text's", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, FLOW);
	await shownAs(section, "mermaid");
	await expect(viewButton(section, "Rendered")).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(diagrams(section)).toHaveCount(2);
	await expect(diagrams(section).first()).toHaveAttribute(
		"data-state",
		"ready",
	);
	await expect(diagrams(section).last()).toHaveAttribute("data-state", "ready");
	await expect(diagrams(section).locator("figcaption")).toHaveText([
		"before",
		"after",
	]);
	const [before, after] = await drawnText(section);
	expect(before).toContain("BaseStep");
	expect(before).not.toContain("NewStep");
	expect(after).toContain("NewStep");
	const [a, b] = await Promise.all(
		[0, 1].map((i) => diagrams(section).nth(i).boundingBox()),
	);
	if (!a || !b) throw new Error("no diagrams");
	if (isMobile) {
		expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
	} else {
		expect(Math.abs(b.y - a.y)).toBeLessThanOrEqual(1);
		expect(b.x).toBeGreaterThan(a.x + a.width);
	}
	// The file's own rows stay under the diagrams: every changed line.
	await expect(
		section.getByTestId("diff-line").filter({ hasText: "NewStep" }).first(),
	).toBeVisible();
	await expect(
		section.getByTestId("diff-line").filter({ hasText: "BaseStep" }).first(),
	).toBeVisible();
	const box = section
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first();
	await marksReady(page, section);
	await box.click();
	await expect(box).toBeChecked();
	if (isMobile) {
		for (const button of await section
			.getByRole("group", { name: "View" })
			.getByRole("button")
			.all())
			expect(await tapHeight(button)).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);
	// Text: the same tick, no diagram.
	await viewButton(section, "Text").click();
	await shownAs(section, "text");
	await expect(diagrams(section)).toHaveCount(0);
	await expect(
		section.getByRole("checkbox", { name: "Mark cluster reviewed" }).first(),
	).toBeChecked();
	await viewButton(section, "Rendered").click();
	await shownAs(section, "mermaid");

	const added = await open(page, ADDED);
	await shownAs(added, "mermaid");
	await expect(diagrams(added)).toHaveCount(1);
	await expect(diagrams(added)).toHaveAttribute("data-state", "ready");
	await expect(diagrams(added).locator("figcaption")).toHaveText("added");
	expect((await drawnText(added)).join(" ")).toContain("Alice");
	await expectNoPageOverflow(page);
});

test("a diagram that can't be parsed shows Mermaid's message in its place and a warning on Rendered; the other side still draws", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, BROKEN);
	await shownAs(section, "mermaid");
	await expect(section.getByTestId("mermaid-error")).toBeVisible();
	await expect(section.getByTestId("mermaid-error")).not.toBeEmpty();
	await expect(diagrams(section).first()).toHaveAttribute(
		"data-state",
		"ready",
	);
	await expect(diagrams(section).last()).toHaveAttribute("data-state", "error");
	await expect(
		viewButton(section, "Rendered").getByTestId("view-warn"),
	).toBeAttached();
	// Its lines stay to review.
	await expect(
		section.getByTestId("diff-line").filter({ hasText: "nope" }).first(),
	).toBeVisible();
	await expectNoPageOverflow(page);
});

test("loading: each diagram shows a spinner while its text is held, never an empty box or an error", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const held: Route[] = [];
	let holding = true;
	await page.route("**/files/*/blob?*", (route) => {
		if (holding) held.push(route);
		else void route.continue();
	});
	const section = await open(page, FLOW);
	await expectLoadingThen({
		loading: section.getByRole("status", { name: "Drawing diagram" }).first(),
		empty: [
			section.getByTestId("mermaid-error"),
			section.locator("[data-mermaid-svg]"),
		],
		release: async () => {
			await expect(section.getByTestId("mermaid-view")).toHaveAttribute(
				"aria-busy",
				"true",
			);
			await expect.poll(() => held.length).toBeGreaterThanOrEqual(2);
			holding = false;
			for (const route of held.splice(0)) await route.continue();
		},
		result: section.locator("[data-mermaid-svg]").last(),
	});
	await expect(section.getByTestId("mermaid-view")).not.toHaveAttribute(
		"aria-busy",
	);
});

test("nothing in a diagram runs or loads: a script, an onerror, a javascript: click and a loosening directive stay text", async ({
	page,
	pr,
	startCrb,
}) => {
	const HOSTILE = "docs/hostile.mmd";
	await pr({
		base: { "a.txt": "a\n" },
		files: [
			{
				message: "hostile",
				files: {
					[HOSTILE]: [
						'%%{init: {"securityLevel": "loose", "htmlLabels": true, "themeCSS": "body{display:none}"}}%%',
						"graph TD",
						'  A["<img src=x onerror=window.__pwned=1>"] --> B["<script>window.__pwned=2</script>"]',
						'  click A "javascript:window.__pwned=3"',
						"  B --> C[\"<a href='javascript:window.__pwned=4'>link</a>\"]",
						"",
					].join("\n"),
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const remote: string[] = [];
	page.on("request", (r) => {
		const url = r.url();
		if (/^https?:/.test(url) && new URL(url).origin !== new URL(s.url).origin)
			remote.push(url);
	});
	const section = await open(page, HOSTILE);
	const svg = section.locator("[data-mermaid-svg]");
	await expect(svg).toBeVisible();
	const drawn = section.getByTestId("mermaid-view");
	await expect(
		drawn.locator("script, img, iframe, foreignObject img"),
	).toHaveCount(0);
	const live = await drawn.evaluate((el) =>
		[...el.querySelectorAll("*")].flatMap((n) =>
			[...n.attributes]
				.filter(
					(a) =>
						a.name.startsWith("on") ||
						/javascript:/i.test(a.value) ||
						((a.name === "href" || a.name === "xlink:href") &&
							!a.value.startsWith("#")),
				)
				.map((a) => `${n.nodeName} ${a.name}=${a.value}`),
		),
	);
	expect(live).toEqual([]);
	// Clicking the nodes runs nothing either.
	const nodes = svg.locator("g.node");
	await expect(nodes).toHaveCount(3);
	for (const node of await nodes.all()) await node.click({ force: true });
	expect(
		await page.evaluate(() => (window as { __pwned?: unknown }).__pwned),
	).toBeUndefined();
	// The page itself is still shown (no themeCSS reached it).
	await expect(page.locator("body")).toBeVisible();
	await expect(section).toBeVisible();
	expect(remote).toEqual([]);
});

test("a ```mermaid fence in a Markdown file's Rendered view draws as a diagram over its source", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, DOC);
	await expect(section.getByTestId("md-doc")).toBeVisible();
	const fence = section.getByTestId("md-mermaid");
	await expect(fence).toHaveAttribute("data-state", "ready");
	await expect(fence.locator("[data-mermaid-svg]")).toContainText("Answer");
	// The source stays shown under it, as code.
	await expect(section.locator(".md-content code").first()).toContainText(
		"Ask --> Answer",
	);
	await expectNoPageOverflow(page);
});

test("the since view: before is the compared patch set's version, after the head's", async ({
	page,
	pr,
	startCrb,
}) => {
	// A review, a push and the engine's answer: past the default budget on a loaded machine.
	test.slow();
	const p = await pr({
		base: { [FLOW]: flow("BaseStep") },
		files: [{ message: "ps1", files: { [FLOW]: flow("FirstStep") } }],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	let section = await open(page, FLOW);
	await marksReady(page, section);
	await section
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	p.moveHead({ message: "ps2", files: { [FLOW]: flow("SecondStep") } });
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
	section = fileSection(page, FLOW);
	const toggle = section.getByRole("button", {
		name: /^(Expand|Collapse) file$/,
	});
	if ((await toggle.getAttribute("aria-expanded")) === "false")
		await toggle.click();
	await shownAs(section, "mermaid");
	await expect(diagrams(section)).toHaveCount(2, GIT_WAIT);
	await expect(section.locator("[data-mermaid-svg]")).toHaveCount(2, GIT_WAIT);
	const [before, after] = await drawnText(section);
	expect(before).toContain("FirstStep");
	expect(before).not.toContain("BaseStep");
	expect(after).toContain("SecondStep");
	await expectNoPageOverflow(page);
});
