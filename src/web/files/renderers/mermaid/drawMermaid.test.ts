// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	cleanCss,
	cleanSvg,
	diffColours,
	drawInline,
	drawMermaid,
	markWords,
	mergedAsWritten,
	mermaidConfig,
	SECURE,
	svgImage,
	themeConfig,
	typeName,
	withoutElk,
} from "./drawMermaid";
import { parse as realParse } from "./frame";
import type { FlowGraph, FrameApi, FrameParsed } from "./frameApi";
import { MARK } from "./mergeFlow";
import { mermaidFrame } from "./mermaidFrame";

// The frame's Mermaid, faked: what the page does with what it answers.
vi.mock("./mermaidFrame", () => ({ mermaidFrame: vi.fn() }));
const frameAnswers = (render: FrameApi["render"]) =>
	vi
		.mocked(mermaidFrame)
		.mockResolvedValue({ render: vi.fn(render), parse: vi.fn() });
afterEach(() => vi.mocked(mermaidFrame).mockReset());

/** An image's SVG text, from its data URL. */
const svgOf = (src: string) =>
	decodeURIComponent(src.slice(src.indexOf(",") + 1));

/** A parsed copy of `svg`, to look into. */
const parse = (svg: string) => {
	const t = document.createElement("template");
	t.innerHTML = svg;
	return t.content;
};

describe("cleanSvg (CAR-436): Mermaid's output never carries live markup", () => {
	const hostile = `<svg id="crb-mermaid-1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="window.pwned=1">
<style>@import url(https://evil.example/x.css);#crb-mermaid-1 .node rect{fill:url(https://evil.example/t.png);stroke:url(#grad)}</style>
<script>window.pwned=2</script>
<defs><marker id="crb-mermaid-1_arrow"><path d="M0 0"/></marker></defs>
<g class="node" onclick="window.pwned=3" style="background:url('https://evil.example/s.png')">
<a href="javascript:window.pwned=4"><text>link</text></a>
<a xlink:href="https://evil.example/"><text>away</text></a>
<image href="https://evil.example/i.png"/>
<rect marker-end="url(#crb-mermaid-1_arrow)"/>
<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.pwned=5">label</div></foreignObject>
<text>A &lt;b&gt;</text>
</g></svg>`;

	it("drops scripts, handlers, outside links, images and remote CSS; keeps the drawing", () => {
		const out = cleanSvg(hostile);
		const doc = parse(out);
		expect(doc.querySelector("svg")).not.toBeNull();
		expect(doc.querySelectorAll("script, image, img")).toHaveLength(0);
		for (const el of doc.querySelectorAll("*")) {
			for (const attr of el.attributes) {
				expect(attr.name.startsWith("on"), attr.name).toBe(false);
			}
		}
		expect(out).not.toMatch(/javascript:/i);
		expect(out).not.toContain("evil.example");
		expect(out).not.toMatch(/@import/i);
		// What the drawing needs stays: its ids, in-SVG references, text.
		expect(doc.querySelector("svg")?.id).toBe("crb-mermaid-1");
		expect(doc.querySelector("rect")?.getAttribute("marker-end")).toBe(
			"url(#crb-mermaid-1_arrow)",
		);
		// An outside link's text stays, its target gone.
		for (const a of doc.querySelectorAll("a")) {
			expect(a.getAttribute("href")).toBeNull();
			expect(a.getAttribute("xlink:href")).toBeNull();
		}
		expect(doc.querySelector("style")?.textContent).toContain(
			"stroke:url(#grad)",
		);
		expect(doc.textContent).toContain("link");
		expect(doc.textContent).toContain("A <b>");
		expect(doc.querySelector("b")).toBeNull();
	});

	it("is empty when no SVG is left", () => {
		expect(cleanSvg("<script>x()</script>")).toBe("");
		expect(cleanSvg("<p>hi</p>")).toBe("");
	});
});

describe("cleanCss", () => {
	it("removes what loads, keeps references into the SVG", () => {
		expect(
			cleanCss(
				"@import 'a.css'; @font-face{src:url(f.woff)} a{fill:url( \"#g\" );background:URL(http://x/y)}",
			),
		).toBe('  a{fill:url( "#g" );background:none}');
	});

	it.each([
		["an image set with a bare string", 'mask:image-set("https://e.x/a" 1x)'],
		["a prefixed image set", "mask:-webkit-image-set('https://e.x/a' 1x)"],
		["image()", "background:image('https://e.x/a')"],
		["src()", "background:src('https://e.x/a')"],
		["an escaped url(", "background:\\75rl(https://e.x/a)"],
		["an escaped paren", "background:url\\(https://e.x/a)"],
		["an unclosed url(", "background:url(https://e.x/a"],
		["an @import with no ;", "@import 'https://e.x/a.css'"],
	])("%s can't name a fetch", (_, css) => {
		const out = cleanCss(css);
		expect(out).not.toMatch(/url\(|image-set\(|image\(|src\(|@import/i);
	});
});

describe("themeConfig", () => {
	it("Mermaid's dark theme without the app's tokens", () => {
		expect(themeConfig()).toEqual({ theme: "dark" });
	});

	it("the design tokens when the stylesheet sets them", () => {
		const root = document.documentElement;
		const tokens: Record<string, string> = {
			surface: "#12141f",
			raised: "#191c2b",
			band: "#161927",
			overlay: "#23263a",
			"line-strong": "#72789d",
			ink: "#f4f1ec",
			muted: "#a0a2c6",
		};
		for (const [k, v] of Object.entries(tokens))
			root.style.setProperty(`--color-${k}`, v);
		try {
			const config = themeConfig();
			expect(config.theme).toBe("base");
			expect(config.themeVariables).toMatchObject({
				darkMode: true,
				primaryColor: "#191c2b",
				primaryTextColor: "#f4f1ec",
				lineColor: "#a0a2c6",
			});
		} finally {
			root.removeAttribute("style");
		}
	});
});

describe("drawMermaid (CAR-436): the page's side of a draw", () => {
	it("sets Mermaid up strict, labels as text, dagre, with crb's secure keys", async () => {
		frameAnswers(async () => ({
			svg: '<svg viewBox="0 0 10 10"><text>x</text></svg>',
		}));
		await drawMermaid("graph TD\n A-->B\n");
		const render = (await mermaidFrame()).render as ReturnType<typeof vi.fn>;
		const config = render.mock.calls[0]?.[2] as Record<string, unknown>;
		expect(config).toMatchObject({
			securityLevel: "strict",
			htmlLabels: false,
			layout: "dagre",
			startOnLoad: false,
		});
		// A directive can't turn HTML labels or ELK back on, or the theme.
		expect(config.secure).toEqual(SECURE);
		for (const key of ["securityLevel", "htmlLabels", "layout", "theme"])
			expect(SECURE).toContain(key);
		// The author's own layout settings stay theirs (M1).
		expect(SECURE).not.toContain("flowchart");
		expect(mermaidConfig().secure).toBe(SECURE);
	});

	it("cleans what the frame answers before it becomes an image", async () => {
		frameAnswers(async () => ({
			svg: '<svg id="crb-mermaid-1" viewBox="0 0 120 40" style="max-width: 120px;" onload="x()"><style>.a{fill:url(https://evil.example/b)}</style><script>x()</script><a href="javascript:x()"><text>label</text></a></svg>',
		}));
		const drawn = await drawMermaid("graph TD\n A\n");
		if (!("src" in drawn)) throw new Error("not drawn");
		const svg = svgOf(drawn.src);
		expect(svg).not.toMatch(/script|onload|javascript:|evil\.example/i);
		expect(svg).toContain("label");
		expect(drawn).toMatchObject({ width: 120, height: 40 });
	});

	it("Mermaid's message comes back as the error", async () => {
		frameAnswers(async () => ({ error: "Parse error on line 2" }));
		expect(await drawMermaid("graph TD\n -->\n")).toEqual({
			error: "Parse error on line 2",
		});
	});

	it("rejects when Mermaid can't be loaded, and the next draw tries again", async () => {
		vi.mocked(mermaidFrame).mockRejectedValueOnce(new Error("chunk"));
		await expect(drawMermaid("graph TD\n A\n")).rejects.toThrow("chunk");
		frameAnswers(async () => ({ svg: '<svg viewBox="0 0 5 5"></svg>' }));
		await expect(drawMermaid("graph TD\n A\n")).resolves.toMatchObject({
			width: 5,
		});
	});

	it("draws one at a time, each with an id of its own", async () => {
		const ids: string[] = [];
		let open = 0;
		let most = 0;
		frameAnswers(async (id) => {
			open++;
			most = Math.max(most, open);
			ids.push(id);
			await Promise.resolve();
			open--;
			return { svg: '<svg viewBox="0 0 5 5"></svg>' };
		});
		await Promise.all([drawMermaid("a"), drawMermaid("b"), drawMermaid("c")]);
		expect(most).toBe(1);
		expect(new Set(ids).size).toBe(3);
	});
});

describe("svgImage", () => {
	it("sizes the image by the viewBox, drops Mermaid's max-width, keeps it XML", () => {
		const image = svgImage(
			'<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="-8 -8 316.5 99" style="max-width: 316.5px; background: red;"><g><text>a &amp; b</text></g></svg>',
		);
		expect(image).toMatchObject({ width: 317, height: 99 });
		const svg = new DOMParser().parseFromString(
			svgOf(image && image !== "misplaced" ? image.src : ""),
			"image/svg+xml",
		).documentElement;
		expect(svg.localName).toBe("svg");
		expect(svg.getAttribute("width")).toBe("317");
		expect(svg.getAttribute("style")).not.toContain("max-width");
		expect(svg.textContent).toBe("a & b");
	});

	it("nothing of an SVG: no image", () => {
		expect(svgImage("")).toBeNull();
		expect(svgImage("<p>x</p>")).toBeNull();
	});
});

describe("withoutElk: no ELK in crb, a flowchart-elk is drawn as a flowchart", () => {
	it("reads the header as flowchart, after directives and blank lines", () => {
		expect(withoutElk("flowchart-elk TD\n  A --> B\n")).toBe(
			"flowchart TD\n  A --> B\n",
		);
		expect(withoutElk("%%{init: {}}%%\n\n  flowchart-elk LR\n  A\n")).toBe(
			"%%{init: {}}%%\n\n  flowchart LR\n  A\n",
		);
		expect(withoutElk("graph TD\n  A --> B\n")).toBe("graph TD\n  A --> B\n");
	});

	it("is what the frame is asked to draw", async () => {
		frameAnswers(async () => ({ svg: '<svg viewBox="0 0 5 5"></svg>' }));
		await drawMermaid("flowchart-elk TD\n  A --> B\n");
		const render = (await mermaidFrame()).render as ReturnType<typeof vi.fn>;
		expect(render.mock.calls[0]?.[1]).toBe("flowchart TD\n  A --> B\n");
	});
});

describe("markWords: only the labels crb marked are coloured", () => {
	const D = MARK.delOpen;
	const d = MARK.delClose;
	const I = MARK.insOpen;
	const i = MARK.insClose;
	/** A drawn SVG as Mermaid lays one out: a node, a cluster, an edge label. */
	const drawn = (node: string, other: string, edge = "", cluster = "") => {
		const t = document.createElement("template");
		t.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg"><g class="cluster" id="crb-mermaid-1-s0"><g class="cluster-label"><text><tspan>${cluster}</tspan></text></g></g><g class="edgeLabels"><g class="edgeLabel"><g class="label" data-id="e0"><text><tspan>${edge}</tspan></text></g></g></g><g class="nodes"><g class="node default" id="crb-mermaid-1-flowchart-n0-0"><text>${node}</text></g><g class="node default" id="crb-mermaid-1-flowchart-n1-1"><text><tspan>${other}</tspan></text></g></g></svg>`;
		return t.content.firstElementChild as Element;
	};
	const marks = (root: Element) =>
		[...root.querySelectorAll("[data-mark]")].map((m) => [
			m.getAttribute("data-mark"),
			m.textContent,
		]);

	it("a marked node: struck red, + green, the rest as it was", () => {
		const root = drawn(
			`<tspan>${D}Card${d}</tspan> <tspan>${I}+Wallet${i}</tspan> <tspan>pay</tspan>`,
			"other",
		);
		const colours = diffColours();
		expect(
			markWords(root, colours, [
				{ el: "node", id: "n0", text: `${D}Card${d} ${I}+Wallet${i} pay` },
			]),
		).toBe(true);
		expect(marks(root)).toEqual([
			["del", "Card"],
			["ins", "+Wallet"],
		]);
		const del = root.querySelector('[data-mark="del"]');
		expect(del?.getAttribute("style")).toContain("line-through");
		expect(del?.getAttribute("style")).toContain(colours.delInk);
		expect(del?.localName).toBe("tspan");
		expect(root.textContent).not.toMatch(/[\u2060-\u2064]/);
	});

	it("a mark Mermaid's wrapping split across spans still holds", () => {
		const root = drawn(
			`<tspan>${D}old</tspan><tspan>words${d} kept</tspan>`,
			"x",
		);
		expect(
			markWords(root, diffColours(), [
				{ el: "node", id: "n0", text: `${D}old words${d} kept` },
			]),
		).toBe(true);
		expect(marks(root)).toEqual([
			["del", "old"],
			["del", "words"],
		]);
	});

	it("marks on an edge label and a subgraph title, by crb's ids", () => {
		const root = drawn("x", "y", `${D}a${d} ${I}+b${i}`, `${I}+Shop${i}`);
		expect(
			markWords(root, diffColours(), [
				{ el: "edge", id: "e0", text: `${D}a${d} ${I}+b${i}` },
				{ el: "subgraph", id: "s0", text: `${I}+Shop${i}` },
			]),
		).toBe(true);
		// In the drawing's order: the cluster, then the edge label.
		expect(marks(root)).toEqual([
			["ins", "+Shop"],
			["del", "a"],
			["ins", "+b"],
		]);
	});

	it("an element crb didn't mark draws no mark, whatever its text holds: the characters go", () => {
		// The PR's own text, decoded into the marks' characters by drawing.
		const root = drawn("plain", `${D}struck${d} ${I}+fake${i} ok`);
		expect(markWords(root, diffColours(), [])).toBe(true);
		expect(marks(root)).toEqual([]);
		expect(root.textContent).toBe("plainstruck +fake ok");
	});

	it("a marked label that didn't draw as crb wrote it: refused, no mark at all", () => {
		const root = drawn(`${D}Card${d} ${D}extra${d}`, "x");
		expect(
			markWords(root, diffColours(), [
				{ el: "node", id: "n0", text: `${D}Card${d} pay` },
			]),
		).toBe(false);
		expect(
			markWords(drawn("x", "y"), diffColours(), [
				{ el: "node", id: "n9", text: "x" },
			]),
		).toBe(false);
	});
});

describe("drawInline", () => {
	const graph = (labels: string[]): FlowGraph => ({
		direction: "TD",
		nodes: labels.map((text, i) => ({
			id: `N${i}`,
			text,
			shape: "square",
			labelType: "text",
			fp: "",
		})),
		edges: [],
		subgraphs: [],
		classDefs: "",
		classNames: [],
		config: [],
	});
	const frameParses = (answers: Record<string, FrameParsed>) => {
		// Draws node n0's label as Mermaid would (its text, decoded plainly).
		const render = vi.fn(async (_id: string, source: string) => {
			const label = /n0\["([^"]*)"\]/.exec(source)?.[1] ?? "x";
			return {
				svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><g class="node" id="crb-mermaid-1-flowchart-n0-0"><text>${label}</text></g></svg>`,
			};
		});
		vi.mocked(mermaidFrame).mockResolvedValue({
			render,
			// The merged source is read back by Mermaid's own parser.
			parse: vi.fn(
				async (source: string, config: Record<string, unknown>) =>
					answers[source] ?? realParse(source, config),
			),
		});
		return render;
	};

	it("merges two flowcharts and draws the merge, its words coloured", async () => {
		const render = frameParses({
			old: { flow: graph(["old"]) },
			new: { flow: graph(["new"]) },
		});
		const drawn = await drawInline("old", "new");
		if (!("src" in drawn)) throw new Error(JSON.stringify(drawn));
		expect(render.mock.calls[0]?.[1]).toMatch(/^flowchart TD\n/);
		expect(svgOf(drawn.src)).toContain('data-mark="ins"');
	});

	it.each<[string, Record<string, FrameParsed>, string]>([
		[
			"another type",
			{ old: { other: "sequence" }, new: { other: "sequence" } },
			"Inline diff only supported for flowcharts and state diagrams (this is sequence)",
		],
		[
			"a state diagram with concurrent regions",
			{
				old: { other: "stateDiagram with concurrent regions" },
				new: { other: "stateDiagram with concurrent regions" },
			},
			"Concurrent regions aren't drawn inline",
		],
		[
			"the old side doesn't parse",
			{ old: { error: "bad" }, new: { flow: graph(["a"]) } },
			"The old version doesn't parse",
		],
		[
			"the new side doesn't parse",
			{ old: { flow: graph(["a"]) }, new: { error: "bad" } },
			"The new version doesn't parse",
		],
	])("falls back: %s", async (_, answers, reason) => {
		const render = frameParses(answers);
		expect(await drawInline("old", "new")).toEqual({ fallback: reason });
		expect(render).not.toHaveBeenCalled();
	});
});

describe("mergedAsWritten: the merged source read back is only crb's", () => {
	const read = (over: Partial<FlowGraph> = {}): FlowGraph => ({
		direction: "TD",
		nodes: [
			{ id: "n0", text: "a", shape: "square", labelType: "text", fp: "" },
			{ id: "n1", text: "b", shape: "square", labelType: "text", fp: "" },
		],
		edges: [
			{
				start: "n0",
				end: "n1",
				text: "",
				type: "arrow_point",
				stroke: "normal",
				length: 1,
				labelType: "text",
				fp: "",
			},
		],
		subgraphs: [],
		classDefs: "",
		classNames: ["crbDel", "crbAdd", "crbChg"],
		config: [],
		...over,
	});
	const shape = { nodes: ["n0", "n1"], subgraphs: [], edges: 1 };
	it("as written: yes", () => {
		expect(mergedAsWritten(read(), shape)).toBe(true);
	});
	it.each<[string, Partial<FlowGraph>]>([
		["a directive's config", { config: ["themeCSS"] }],
		[
			"a node crb didn't write",
			{
				nodes: [
					...read().nodes,
					{ id: "Evil", text: "x", shape: "square", labelType: "text", fp: "" },
				],
			},
		],
		["an edge crb didn't write", { edges: [...read().edges, ...read().edges] }],
		[
			"a subgraph crb didn't write",
			{
				subgraphs: [
					{
						id: "x",
						title: "",
						members: [],
						dir: "",
						labelType: "text",
						fp: "",
					},
				],
			},
		],
		["a class crb didn't define", { classNames: ["crbDel", "evil"] }],
	])("%s: no", (_, over) => {
		expect(mergedAsWritten(read(over), shape)).toBe(false);
	});
});

describe("drawInline's guard", () => {
	it("a merge that doesn't read back as written falls back, undrawn", async () => {
		const flowOf = (labels: string[]): FlowGraph => ({
			direction: "TD",
			nodes: labels.map((text, i) => ({
				id: `N${i}`,
				text,
				shape: "square",
				labelType: "text",
				fp: "",
			})),
			edges: [],
			subgraphs: [],
			classDefs: "",
			classNames: [],
			config: [],
		});
		const render = vi.fn();
		vi.mocked(mermaidFrame).mockResolvedValue({
			render,
			parse: vi.fn(
				async (source: string): Promise<FrameParsed> =>
					source === "old"
						? { flow: flowOf(["a"]) }
						: source === "new"
							? { flow: flowOf(["b"]) }
							: // What came back has a directive in it.
								{ flow: { ...flowOf(["x"]), config: ["themeCSS"] } },
			),
		});
		expect(await drawInline("old", "new")).toEqual({
			fallback: "The merged diagram isn't what crb wrote",
		});
		expect(render).not.toHaveBeenCalled();
	});
});

describe("the note for a type Inline doesn't draw (owner QA 3)", () => {
	it.each([
		["architecture", "architecture"],
		["block", "block"],
		["c4", "C4"],
		["classDiagram", "class"],
		["class", "class"],
		["er", "ER"],
		["gantt", "Gantt"],
		["gitGraph", "git graph"],
		["journey", "journey"],
		["kanban", "kanban"],
		["mindmap", "mindmap"],
		["packet", "packet"],
		["pie", "pie"],
		["quadrantChart", "quadrant chart"],
		["radar", "radar"],
		["requirement", "requirement"],
		["sankey", "sankey"],
		["sequence", "sequence"],
		["timeline", "timeline"],
		["treemap", "treemap"],
		["xychart", "XY chart"],
		["someNewDiagram-beta", "some new"],
	])("%s reads as %s", async (id, name) => {
		expect(typeName(id)).toBe(name);
		vi.mocked(mermaidFrame).mockResolvedValue({
			render: vi.fn(),
			parse: vi.fn(async () => ({ other: id })),
		});
		expect(await drawInline("a", "b")).toEqual({
			fallback: `Inline diff only supported for flowcharts and state diagrams (this is ${name})`,
		});
	});
});
