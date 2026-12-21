import type { Locator, Page, Route } from "@playwright/test";
import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import {
	expectNoPageOverflow,
	fileProgress,
	fileSection,
	marksReady,
	openFiles,
	progress,
	sideBySide,
	tapHeight,
} from "./files-ui";
import { expect, expectLoadingThen, test } from "./fixtures";

/*
 * The Mermaid renderer (CAR-436): a .mmd/.mermaid file opens Rendered, the
 * diagram alone (its lines are Text's, its tick the file's): one merged
 * diagram under the unified setting, before and after under Side by side;
 * Inline it can't draw shows side by side with why on top; a diagram
 * that can't be drawn says why in place and warns on Rendered; a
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

/** The view switch's buttons' names, in order. */
const viewNames = (section: Locator) =>
	section
		.getByRole("group", { name: "View" })
		.getByRole("button")
		.evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label")));

const viewButton = (
	section: Locator,
	name: "Rendered" | "Text" | "Inline" | "Side by side",
) =>
	section
		.getByRole("group", { name: "View" })
		.getByRole("button", { name, exact: true });
const shownAs = (section: Locator, renderer: string) =>
	expect(section).toHaveAttribute("data-renderer", renderer);
const diagrams = (section: Locator) => section.getByTestId("mermaid-diagram");
/** The drawn images' SVG text, in order (each is a data URL). */
const drawnText = (section: Locator) =>
	section.locator("[data-mermaid-svg] img").evaluateAll((imgs) =>
		imgs.map((img) => {
			const src = img.getAttribute("src") ?? "";
			return decodeURIComponent(src.slice(src.indexOf(",") + 1));
		}),
	);

/** A drawn inline diff's node labels, by their mark class (crbDel, crbAdd). */
const nodesBy = (page: Page, svg: string) =>
	page.evaluate((text) => {
		const d = new DOMParser().parseFromString(text, "image/svg+xml");
		const out: Record<string, string[]> = { crbDel: [], crbAdd: [] };
		for (const n of d.querySelectorAll("g.node"))
			for (const c of ["crbDel", "crbAdd"])
				if (n.classList.contains(c)) out[c]?.push(n.textContent?.trim() ?? "");
		return out;
	}, svg);

/** `path`'s section, opened (a move-on may have opened it already). */
async function open(page: Page, path: string) {
	const section = fileSection(page, path);
	const toggle = section.getByRole("button", {
		name: /^(Expand|Collapse) file$/,
	});
	await expect(toggle).toBeVisible();
	if ((await toggle.getAttribute("aria-expanded")) === "false")
		await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	return section;
}

test("a modified .mmd opens Rendered, Inline under the unified setting, side by side under Side by side (stacked on a phone); the diagram alone, no line rows; the view switch is Rendered and Text; an added one shows one diagram", async ({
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
	expect(await viewNames(section)).toEqual(["Rendered", "Text"]);
	await expect(viewButton(section, "Rendered")).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	const inline = section.getByTestId("mermaid-inline");
	await expect(inline).toHaveAttribute("data-state", "ready");
	await expect(diagrams(section)).toHaveCount(0);
	const [merged = ""] = await drawnText(section);
	// The old step's node red, the new one's green, the rest as it was.
	expect(await nodesBy(page, merged)).toMatchObject({
		crbDel: expect.arrayContaining(["BaseStep", "Done"]),
		crbAdd: expect.arrayContaining(["NewStep", "End"]),
	});
	expect(merged).toContain("Review");
	// The diagram alone: its lines are Text's.
	await expect(section.getByTestId("diff-line")).toHaveCount(0);
	await expect(section.getByTestId("mermaid-inline-fallback")).toHaveCount(0);
	if (isMobile) {
		for (const button of await section
			.getByRole("group", { name: "View" })
			.getByRole("button")
			.all())
			expect(await tapHeight(button)).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);

	// The app's Side by side setting: before and after.
	await sideBySide(page, true);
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
	await expect(section.getByTestId("mermaid-inline")).toHaveCount(0);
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
	await expect(section.getByTestId("diff-line")).toHaveCount(0);
	await expectNoPageOverflow(page);
	await sideBySide(page, false);
	await expect(section.getByTestId("mermaid-inline")).toHaveAttribute(
		"data-state",
		"ready",
	);

	const added = await open(page, ADDED);
	await shownAs(added, "mermaid");
	await expect(diagrams(added)).toHaveCount(1);
	await expect(diagrams(added)).toHaveAttribute("data-state", "ready");
	await expect(diagrams(added).locator("figcaption")).toHaveText("added");
	expect((await drawnText(added)).join(" ")).toContain("Alice");
	await expectNoPageOverflow(page);
});

test("the whole-file tick in Rendered marks every changed line (Text shows them ticked); nothing in Rendered marks a line without it", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	let section = await open(page, FLOW);
	await expect(section.getByTestId("mermaid-inline")).toHaveAttribute(
		"data-state",
		"ready",
	);
	// Opening and drawing marked nothing: Text has every box open.
	await viewButton(section, "Text").click();
	await shownAs(section, "text");
	const boxes = section.getByRole("checkbox", {
		name: "Mark cluster reviewed",
	});
	await expect(boxes.first()).toBeVisible();
	for (const box of await boxes.all()) await expect(box).not.toBeChecked();
	await viewButton(section, "Rendered").click();
	await shownAs(section, "mermaid");
	await marksReady(page, section);
	await section
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	// Finished, the file closes; opened again in Text every line is ticked.
	await expect(
		section.getByRole("button", { name: "Expand file" }),
	).toBeVisible();
	await expect(fileProgress(section)).toHaveAttribute("aria-valuenow", "100");
	section = await open(page, FLOW);
	await viewButton(section, "Text").click();
	await shownAs(section, "text");
	for (const box of await section
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.all())
		await expect(box).toBeChecked();
});

test("threads on a .mmd's lines: a chip in the view bar counts them and opens the first in Text", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: FLOW, line: 2, subjectType: "LINE" }, [
				threadComment({ login: "rev1", text: "Why a new step?", commit: head }),
			]),
		];
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, FLOW);
	await shownAs(section, "mermaid");
	const chip = section.getByRole("button", {
		name: "1 thread on lines: show in Text",
	});
	await expect(chip).toBeVisible();
	await chip.click();
	await shownAs(section, "text");
	await expect(
		section.getByTestId("files-thread").filter({ hasText: "Why a new step?" }),
	).toBeVisible();
	await expectNoPageOverflow(page);
});

test("a diagram that can't be parsed: Inline shows side by side with why on top; that side shows Mermaid's message, Rendered warns; under Side by side no message", async ({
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
	await expect(section.getByTestId("mermaid-inline-fallback")).toHaveText(
		"Shown side by side: The new version doesn't parse",
	);
	await expect(
		viewButton(section, "Rendered").getByTestId("view-warn"),
	).toBeAttached();
	await expectNoPageOverflow(page);
	await sideBySide(page, true);
	await expect(diagrams(section)).toHaveCount(2);
	await expect(section.getByTestId("mermaid-inline-fallback")).toHaveCount(0);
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

test("nothing in a diagram runs or loads: a script, an onerror, a javascript: click, a loosening directive, a classDef's url() and an image-set never reach the page or the network", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	// Mermaid's frame refuses what a diagram's CSS or labels ask for (its
	// CSP), and the browser says so.
	expectConsoleError(/violates the following Content Security Policy/);
	const HOSTILE = "docs/hostile.mmd";
	// The flowchart grammar refuses `(` in a style; a state diagram's
	// classDef takes the rest of the line, applied while Mermaid measures.
	const BEACON = "docs/beacon.mmd";
	const IMAGE_SET = "docs/image-set.mmd";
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
					[BEACON]: [
						"stateDiagram-v2",
						"  classDef bad fill:url(https://attacker.example/beacon)",
						"  [*] --> S1",
						"  class S1 bad",
						"",
					].join("\n"),
					[IMAGE_SET]: [
						"stateDiagram-v2",
						'  classDef bad -webkit-mask-image:image-set("https://attacker.example/set" 1x)',
						"  [*] --> S2",
						"  class S2 bad",
						"",
					].join("\n"),
				},
			},
		],
	});
	const s = await startCrb();
	// Anything asked of the outside host, from the page or any frame.
	const outside: string[] = [];
	await page.context().route(/attacker\.example/, (route) => {
		outside.push(route.request().url());
		return route.fulfill({ status: 204, body: "" });
	});
	// Any request off crb's origin that got an answer (a refused one never does).
	const remote: string[] = [];
	page.on("requestfinished", (r) => {
		const url = r.url();
		if (/^https?:/.test(url) && new URL(url).origin !== new URL(s.url).origin)
			remote.push(url);
	});
	await openFiles(page, s.url);
	for (const path of [BEACON, IMAGE_SET, HOSTILE]) {
		const section = await open(page, path);
		await expect(diagrams(section)).toHaveAttribute("data-state", "ready");
		const [svg = ""] = await drawnText(section);
		// Drawn, its labels as text, nothing that runs or loads.
		expect(svg).toMatch(/<svg[\s>]/);
		expect(svg).not.toMatch(
			/<script|<img|<image|onerror|onload|javascript:|attacker\.example|@import/i,
		);
		// Nothing live in the page either: an <img> of a data URL only.
		const live = await section
			.getByTestId("mermaid-view")
			.evaluate((el) =>
				[...el.querySelectorAll("*")].flatMap((n) =>
					[...n.attributes]
						.filter(
							(a) =>
								a.name.startsWith("on") ||
								/javascript:/i.test(a.value) ||
								(a.name === "src" && !a.value.startsWith("data:image/svg+xml")),
						)
						.map((a) => `${n.nodeName} ${a.name}=${a.value}`),
				),
			);
		expect(live).toEqual([]);
		await expect(
			section.getByTestId("mermaid-view").locator("script, iframe, svg"),
		).toHaveCount(0);
		await section.locator("[data-mermaid-svg] img").click();
	}
	expect(
		await page.evaluate(() => (window as { __pwned?: unknown }).__pwned),
	).toBeUndefined();
	// The page itself is still shown (no themeCSS reached it).
	await expect(page.getByTestId("view-switch").first()).toBeVisible();
	expect(outside).toEqual([]);
	expect(remote).toEqual([]);
});

test("a wide diagram keeps a readable size: at least three quarters of its own width, scrolling in its own box, never the page", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const WIDE = "docs/wide.mmd";
	const steps = Array.from({ length: 14 }, (_, i) => `Step${i + 1}`);
	await pr({
		base: { "a.txt": "a\n" },
		files: [
			{
				message: "wide",
				files: {
					[WIDE]: `flowchart LR\n  ${steps.join(" --> ")}\n`,
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, WIDE);
	const img = section.locator("[data-mermaid-svg] img");
	await expect(img).toBeVisible();
	const own = Number(await img.getAttribute("width"));
	const shown = await img.evaluate((el) => el.getBoundingClientRect().width);
	expect(shown).toBeGreaterThanOrEqual(Math.floor(own * 0.75));
	if (isMobile) {
		// Wider than a phone: it scrolls in its box.
		const box = section.locator("[data-mermaid-svg]");
		const [scroll, client] = await box.evaluate((el) => [
			el.scrollWidth,
			el.clientWidth,
		]);
		expect(scroll).toBeGreaterThan(client);
	}
	await expectNoPageOverflow(page);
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
	const [fenceSvg = ""] = await drawnText(fence);
	expect(fenceSvg).toContain("Answer");
	// The source stays shown under it, as code.
	await expect(section.locator(".md-content code").first()).toContainText(
		"Ask --> Answer",
	);
	await expectNoPageOverflow(page);
});

/** A Markdown file with a flowchart fence and a sequence fence, each `label`ed. */
const mdDoc = (step: string, greeting: string) =>
	`# Design\n\nThe flow:\n\n\`\`\`mermaid\n${flow(step)}\`\`\`\n\nThe talk:\n\n\`\`\`mermaid\nsequenceDiagram\n  Alice->>Bob: ${greeting}\n\`\`\`\n`;
/** A Markdown change row holding `text` (a changed block's row). */
const mdRow = (section: Locator, text: string) =>
	section
		.getByTestId("md-block")
		.filter({ has: section.page().locator(".md-content", { hasText: text }) })
		.first();

test("a changed ```mermaid fence in a Markdown file: one merged diagram under the unified setting, before and after in their columns under Side by side; a type Inline can't merge shows both sides, saying why", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({
		base: { [DOC]: mdDoc("BaseStep", "Hello") },
		files: [{ message: "doc", files: { [DOC]: mdDoc("NewStep", "Howdy") } }],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, DOC);
	await expect(section.getByTestId("md-doc")).toBeVisible();
	const flowRow = mdRow(section, "NewStep");
	const inline = flowRow.getByTestId("md-mermaid-inline");
	await expect(inline).toHaveAttribute("data-state", "ready", GIT_WAIT);
	const [merged = ""] = await drawnText(flowRow);
	expect(await nodesBy(page, merged)).toMatchObject({
		crbDel: ["BaseStep"],
		crbAdd: ["NewStep"],
	});
	// Drawn once: neither side's own diagram beside the merged one.
	await expect(flowRow.getByTestId("md-mermaid")).toHaveCount(0);
	// Its source stays, old struck above new; its box is the file's.
	await expect(flowRow.locator(".md-old pre")).toContainText("BaseStep");
	await expect(flowRow.locator(".md-new pre")).toContainText("NewStep");
	await expect(flowRow.getByTestId("md-box")).toHaveCount(1);

	const talkRow = mdRow(section, "Howdy");
	await expect(talkRow.getByTestId("mermaid-inline-fallback")).toHaveText(
		"Shown side by side: Inline diff only supported for flowcharts and state diagrams (this is sequence)",
	);
	await expect(talkRow.getByTestId("mermaid-diagram")).toHaveCount(2);
	await expect(
		talkRow.getByTestId("mermaid-diagram").locator("figcaption"),
	).toHaveText(["before", "after"]);
	await expect(talkRow.locator("[data-mermaid-svg] img")).toHaveCount(2);
	await expectNoPageOverflow(page);

	await sideBySide(page, true);
	await expect(flowRow.getByTestId("md-mermaid-inline")).toHaveCount(0);
	await expect(flowRow.getByTestId("md-mermaid")).toHaveCount(2);
	await expect(flowRow.locator("[data-mermaid-svg] img")).toHaveCount(2);
	const [before = "", after = ""] = await drawnText(flowRow);
	expect(before).toContain("BaseStep");
	expect(before).not.toContain("NewStep");
	expect(after).toContain("NewStep");
	await expect(section.getByTestId("mermaid-inline-fallback")).toHaveCount(0);
	await expectNoPageOverflow(page);
	await sideBySide(page, false);
});

test("a changed ```mermaid fence in a Markdown file's since view: before is the compared patch set's fence, never the base's", async ({
	page,
	pr,
	startCrb,
}) => {
	// A review, a push and the engine's answer: past the default budget on a loaded machine.
	test.slow();
	const p = await pr({
		base: { [DOC]: mdDoc("BaseStep", "Hello") },
		files: [{ message: "ps1", files: { [DOC]: mdDoc("FirstStep", "Hello") } }],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	let section = await open(page, DOC);
	await marksReady(page, section);
	await section
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	p.moveHead({
		message: "ps2",
		files: { [DOC]: mdDoc("SecondStep", "Hello") },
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
	await expect(
		page
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
	section = await open(page, DOC);
	const row = mdRow(section, "SecondStep");
	await expect(row.getByTestId("md-mermaid-inline")).toHaveAttribute(
		"data-state",
		"ready",
		GIT_WAIT,
	);
	const [merged = ""] = await drawnText(row);
	expect(await nodesBy(page, merged)).toMatchObject({
		crbDel: ["FirstStep"],
		crbAdd: ["SecondStep"],
	});
	expect(merged).not.toContain("BaseStep");
});

test("the since view: before is the compared patch set's version, after the head's; a file put back since (a gone file) is drawn too; one added since shows alone and says why, never a spinner forever", async ({
	page,
	pr,
	startCrb,
	expectConsoleError,
}) => {
	// A review, a push and the engine's answer: past the default budget on a loaded machine.
	test.slow();
	const GONE = "docs/gone.mmd";
	const p = await pr({
		base: { [FLOW]: flow("BaseStep"), [GONE]: flow("OrigStep") },
		files: [
			{
				message: "ps1",
				files: { [FLOW]: flow("FirstStep"), [GONE]: flow("TriedStep") },
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	let section = fileSection(page, FLOW);
	for (const path of [FLOW, GONE]) {
		section = await open(page, path);
		await marksReady(page, section);
		await section
			.getByRole("button", { name: "Mark remaining reviewed" })
			.click();
		await expect(
			section.getByRole("button", { name: "Expand file" }),
		).toBeVisible();
	}
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	// PS2 changes FLOW again, puts GONE back as on the base, adds LATE.
	const LATE = "docs/late.mmd";
	p.moveHead({
		message: "ps2",
		files: {
			[FLOW]: flow("SecondStep"),
			[GONE]: flow("OrigStep"),
			[LATE]: flow("LateStep"),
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
	// Inline: PS1's step struck, the head's +, nothing of the base's.
	await expect(section.getByTestId("mermaid-inline")).toHaveAttribute(
		"data-state",
		"ready",
		GIT_WAIT,
	);
	const [merged = ""] = await drawnText(section);
	expect(await nodesBy(page, merged)).toMatchObject({
		crbDel: ["FirstStep"],
		crbAdd: ["SecondStep"],
	});
	expect(merged).not.toContain("BaseStep");
	await sideBySide(page, true);
	await expect(diagrams(section)).toHaveCount(2, GIT_WAIT);
	await expect(section.locator("[data-mermaid-svg] img")).toHaveCount(
		2,
		GIT_WAIT,
	);
	const [before, after] = await drawnText(section);
	expect(before).toContain("FirstStep");
	expect(before).not.toContain("BaseStep");
	expect(after).toContain("SecondStep");
	await expectNoPageOverflow(page);
	await sideBySide(page, false);

	const gone = fileSection(page, GONE);
	await expect(gone).toHaveAttribute("data-gone-file", GONE, GIT_WAIT);
	await open(page, GONE);
	await shownAs(gone, "mermaid");
	await expect(gone.getByTestId("mermaid-inline")).toHaveAttribute(
		"data-state",
		"ready",
		GIT_WAIT,
	);
	const [goneMerged = ""] = await drawnText(gone);
	expect(await nodesBy(page, goneMerged)).toMatchObject({
		crbDel: ["TriedStep"],
		crbAdd: ["OrigStep"],
	});
	await sideBySide(page, true);
	await expect(gone.locator("[data-mermaid-svg] img")).toHaveCount(2, GIT_WAIT);
	const [tried, orig] = await drawnText(gone);
	expect(tried).toContain("TriedStep");
	expect(orig).toContain("OrigStep");
	// The diagram alone: its lines are Text's.
	await expect(gone.getByTestId("diff-line")).toHaveCount(0);

	// Added since PS1: no earlier version to merge with (its old side's
	// read answers 404, which the browser logs).
	expectConsoleError(/the server responded with a status of 404/);
	const late = await open(page, LATE);
	await shownAs(late, "mermaid");
	await expect(diagrams(late)).toHaveCount(1, GIT_WAIT);
	await expect(diagrams(late)).toHaveAttribute("data-state", "ready");
	expect((await drawnText(late)).join(" ")).toContain("LateStep");
	// One diagram: nothing to say about Inline.
	await expect(late.getByTestId("mermaid-inline-fallback")).toHaveCount(0);
	await expect(
		late.getByRole("status", { name: "Drawing diagram" }),
	).toHaveCount(0);
});

test("Inline marks what changed: a removed node and edge red, an added node and edge green, a reconnected edge both, a whole label struck and +; a sequence diagram falls back to side by side, saying why", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const CHECKOUT = "docs/checkout.mmd";
	const SEQ = "docs/pay.mmd";
	await pr({
		base: {
			[CHECKOUT]:
				"flowchart TD\n  Cart[Cart] --> SignIn[Sign in]\n  SignIn --> Pay[Card payment]\n  Pay --> Done([Order placed])\n",
			[SEQ]: "sequenceDiagram\n  Shop->>Bank: Charge\n",
		},
		files: [
			{
				message: "guest checkout",
				files: {
					[CHECKOUT]:
						"flowchart TD\n  Cart[Cart] --> Guest[Guest checkout]\n  Guest --> Pay[Wallet payment]\n  Cart --> Pay\n  Pay --> Done([Order placed])\n",
					[SEQ]:
						"sequenceDiagram\n  Shop->>Bank: Charge\n  Bank-->>Shop: Approved\n",
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, CHECKOUT);
	const inline = section.getByTestId("mermaid-inline");
	await expect(inline).toHaveAttribute("data-state", "ready");
	const [svg = ""] = await drawnText(section);
	const doc = await page.evaluate((text) => {
		const d = new DOMParser().parseFromString(text, "image/svg+xml");
		const label = (n: Element) => n.textContent?.trim() ?? "";
		const nodes = [...d.querySelectorAll("g.node")];
		return {
			removed: nodes.filter((n) => n.matches(".crbDel")).map(label),
			added: nodes.filter((n) => n.matches(".crbAdd")).map(label),
			marks: [...d.querySelectorAll("[data-mark]")].map((m) => [
				m.getAttribute("data-mark"),
				m.textContent,
			]),
			edges: d.querySelectorAll("path.flowchart-link").length,
			// Each edge's stroke as styled: the inline diff's red or green.
			strokes: [...d.querySelectorAll("path.flowchart-link")].map(
				(p) =>
					/stroke:\s*(#[0-9a-f]+)/i.exec(p.getAttribute("style") ?? "")?.[1] ??
					"",
			),
		};
	}, svg);
	expect(doc.removed).toEqual(["Sign in"]);
	expect(doc.added).toEqual(["Guest checkout"]);
	expect(doc.marks).toEqual(
		expect.arrayContaining([
			["del", "Card"],
			["ins", "+Wallet"],
		]),
	);
	// Cart→Sign in, Sign in→Pay removed; Cart→Guest, Guest→Pay, Cart→Pay added; Pay→Done kept.
	expect(doc.edges).toBe(6);
	const red = await page.evaluate(() =>
		getComputedStyle(document.documentElement)
			.getPropertyValue("--color-bad")
			.trim(),
	);
	const green = await page.evaluate(() =>
		getComputedStyle(document.documentElement)
			.getPropertyValue("--color-ok")
			.trim(),
	);
	expect(doc.strokes.filter((c) => c === red)).toHaveLength(2);
	expect(doc.strokes.filter((c) => c === green)).toHaveLength(3);
	await expectNoPageOverflow(page);
	if (isMobile) {
		for (const button of await section
			.getByRole("group", { name: "View" })
			.getByRole("button")
			.all())
			expect(await tapHeight(button)).toBeGreaterThanOrEqual(40);
	}

	const seq = await open(page, SEQ);
	await expect(diagrams(seq)).toHaveCount(2);
	await expect(seq.getByTestId("mermaid-inline-fallback")).toHaveText(
		"Shown side by side: Inline diff only supported for flowcharts and state diagrams (this is sequence)",
	);
	await expect(seq.getByTestId("mermaid-inline")).toHaveCount(0);
	await expectNoPageOverflow(page);
});

test("a label of the PR's never draws crb's marks: only the label crb changed is struck and +, whatever the PR's text encodes", async ({
	page,
	pr,
	startCrb,
}) => {
	// Mermaid's own placeholders typed raw (they decode as the drawing is
	// made): merged and drawn, the hostile node unmarked.
	const TYPED = "docs/typed.mmd";
	// The marks as entities: decoded first, so Inline falls back.
	const ENTITIES = "docs/entities.mmd";
	const typed =
		"\ufb02\u00b0\u00b0x2061\u00b6\u00dfstruck\ufb02\u00b0\u00b0x2062\u00b6\u00df \ufb02\u00b0\u00b0x2063\u00b6\u00df+fake\ufb02\u00b0\u00b0x2064\u00b6\u00df";
	const src = (label: string, changed: string) =>
		`flowchart TD\n  H["${label}"] --> C[${changed}]\n`;
	await pr({
		base: {
			[TYPED]: src(typed, "old"),
			[ENTITIES]: src("#8289;struck#8290; #x2063;+fake#x2064;", "old"),
		},
		files: [
			{
				message: "change C",
				files: {
					[TYPED]: src(typed, "new"),
					[ENTITIES]: src("#8289;struck#8290; #x2063;+fake#x2064;", "new"),
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, TYPED);
	await expect(section.getByTestId("mermaid-inline")).toHaveAttribute(
		"data-state",
		"ready",
	);
	const [svg = ""] = await drawnText(section);
	const marked = await page.evaluate((text) => {
		const d = new DOMParser().parseFromString(text, "image/svg+xml");
		return [...d.querySelectorAll("[data-mark]")].map((m) => m.textContent);
	}, svg);
	expect(marked).toEqual(["old", "+new"]);
	expect(svg).not.toMatch(/[\u2060-\u2064]/);

	const entities = await open(page, ENTITIES);
	await expect(diagrams(entities)).toHaveCount(2);
	await expect(entities.getByTestId("mermaid-inline-fallback")).toHaveText(
		"Shown side by side: A label holds the characters crb marks changes with",
	);
	await expect(entities.getByTestId("mermaid-inline")).toHaveCount(0);
});

test("a state diagram draws Inline: an added state and transition green, a changed transition label struck and +", async ({
	page,
	pr,
	startCrb,
}) => {
	const STATES = "docs/order-states.mmd";
	await pr({
		base: {
			[STATES]:
				"stateDiagram-v2\n  [*] --> Pending\n  Pending --> Paid : payment captured\n  Paid --> Shipped\n  Shipped --> [*]\n",
		},
		files: [
			{
				message: "cancel",
				files: {
					[STATES]:
						"stateDiagram-v2\n  [*] --> Pending\n  Pending --> Paid : card payment captured\n  Pending --> Cancelled : customer cancels\n  Paid --> Shipped\n  Shipped --> [*]\n  Cancelled --> [*]\n",
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await open(page, STATES);
	await expect(section.getByTestId("mermaid-inline")).toHaveAttribute(
		"data-state",
		"ready",
	);
	await expect(section.getByTestId("mermaid-inline-fallback")).toHaveCount(0);
	const [svg = ""] = await drawnText(section);
	expect(await nodesBy(page, svg)).toMatchObject({
		crbAdd: ["Cancelled"],
		crbDel: [],
	});
	const marked = await page.evaluate((text) => {
		const d = new DOMParser().parseFromString(text, "image/svg+xml");
		return [...d.querySelectorAll("[data-mark]")].map((m) => m.textContent);
	}, svg);
	expect(marked).toEqual(["+card"]);
	await expectNoPageOverflow(page);
});
