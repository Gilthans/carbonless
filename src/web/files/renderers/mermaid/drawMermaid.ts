import DOMPurify from "dompurify";
import type { FlowGraph, FrameConfig, FrameParsed } from "./frameApi";
import {
	type DiffColours,
	MARK,
	type MarkTarget,
	MERGE_CLASSES,
	type MergedShape,
	mergeFlow,
} from "./mergeFlow";
import { mermaidFrame } from "./mermaidFrame";

/**
 * Mermaid diagrams drawn as pictures (CAR-436), for a .mmd file's Rendered
 * view and a ```mermaid fence in a Markdown one. The source is the PR's:
 * untrusted. Three walls, each enough on its own for what it guards:
 *
 * 1. Mermaid lays the diagram out in its frame (mermaidFrame.ts), whose
 *    policy lets it load nothing: a diagram's CSS (a classDef's `url()`, an
 *    `image-set`) can't make the reviewer's browser call anyone.
 * 2. Mermaid runs strict, HTML labels off, with a config a diagram's
 *    `%%{init}%%` can't loosen (`SECURE`); its SVG then goes through
 *    `cleanSvg` (no script, handler, outside link, image or remote CSS).
 * 3. The page shows it as an image (`svgImage`): an SVG in an `<img>` runs
 *    nothing and loads nothing, and its ids can't meet the page's or
 *    another diagram's.
 *
 * Mermaid's code loads with the frame, on the first diagram shown.
 */

/** A diagram as an image (its size in CSS px), or why it can't be drawn. */
export type Drawn =
	| { src: string; width: number; height: number }
	| { error: string };

/**
 * Config keys a diagram's directives (`%%{init: …}%%`, front matter) can't
 * set, beyond Mermaid's own (the first six). `htmlLabels` keeps labels
 * text (Mermaid deletes a secure key at any depth, `flowchart.htmlLabels`
 * too); `layout`, dagre (no ELK in crb: elkStub.ts). The theme keys keep
 * the app's colours: a diagram drawn for a white page reads badly on crb's
 * dark one. Everything else (a flowchart's curve, spacing) is the author's.
 */
export const SECURE = [
	"secure",
	"securityLevel",
	"startOnLoad",
	"maxTextSize",
	"suppressErrorRendering",
	"maxEdges",
	"htmlLabels",
	"layout",
	"theme",
	"themeVariables",
	"darkMode",
];

/** The app's design token `--color-<name>` (index.css), or "". */
function token(name: string): string {
	return getComputedStyle(document.documentElement)
		.getPropertyValue(`--color-${name}`)
		.trim();
}

/**
 * Mermaid's base theme in the app's colours (dark): its surfaces, ink and
 * lines from the design tokens. Without them (no stylesheet), Mermaid's
 * own dark theme.
 */
export function themeConfig(): {
	theme: "base" | "dark";
	themeVariables?: Record<string, string | boolean>;
} {
	const t = {
		surface: token("surface"),
		raised: token("raised"),
		band: token("band"),
		overlay: token("overlay"),
		line: token("line-strong"),
		ink: token("ink"),
		muted: token("muted"),
	};
	if (!Object.values(t).every((v) => /^#[0-9a-f]{3,8}$/i.test(v))) {
		return { theme: "dark" };
	}
	return {
		theme: "base",
		themeVariables: {
			darkMode: true,
			background: t.surface,
			mainBkg: t.raised,
			primaryColor: t.raised,
			primaryTextColor: t.ink,
			primaryBorderColor: t.line,
			secondaryColor: t.overlay,
			tertiaryColor: t.band,
			nodeBorder: t.line,
			clusterBkg: t.band,
			clusterBorder: t.line,
			lineColor: t.muted,
			textColor: t.ink,
			titleColor: t.ink,
			edgeLabelBackground: t.surface,
			noteBkgColor: t.overlay,
			noteTextColor: t.ink,
			noteBorderColor: t.line,
			actorBkg: t.raised,
			actorBorder: t.line,
			actorTextColor: t.ink,
			signalColor: t.muted,
			signalTextColor: t.ink,
		},
	};
}

/** How crb sets Mermaid up (in its frame). */
export function mermaidConfig(): FrameConfig {
	return {
		startOnLoad: false,
		securityLevel: "strict",
		htmlLabels: false,
		suppressErrorRendering: true,
		layout: "dagre",
		secure: SECURE,
		...themeConfig(),
	};
}

/** One draw at a time: Mermaid's ids, scratch nodes and db are per draw. */
let queue: Promise<unknown> = Promise.resolve();
let seq = 0;

/** `task` in the queue, after what's in it; a failure doesn't stop the next. */
function queued<T>(task: () => Promise<T>): Promise<T> {
	const run = queue.then(task);
	queue = run.catch(() => {});
	return run;
}

/**
 * `source` drawn: an image of its SVG (`cleanSvg`, `svgImage`), or
 * Mermaid's message. Rejects only when Mermaid itself couldn't be loaded
 * (the frame), so that a later try can load it. `marks`: the source is
 * crb's inline diff (mergeFlow.ts): the labels it marked get their
 * colours (markWords), or the drawing is refused (`MARKS_MISPLACED`).
 */
export function drawMermaid(source: string, marks?: Marks): Promise<Drawn> {
	return queued(async (): Promise<Drawn> => {
		const frame = await mermaidFrame();
		const drawn = await frame.render(
			`crb-mermaid-${++seq}`,
			withoutElk(source),
			mermaidConfig(),
		);
		if ("error" in drawn) return { error: drawn.error };
		const clean = cleanSvg(drawn.svg);
		if (!clean) return { error: "Nothing to draw" };
		const image = svgImage(clean, marks);
		if (image === "misplaced") return { error: MARKS_MISPLACED };
		return image ?? { error: "Nothing to draw" };
	});
}

/** An inline diff's marks: their colours, and the labels crb marked. */
export interface Marks {
	colours: DiffColours;
	targets: readonly MarkTarget[];
}

/** A drawing whose marked labels didn't come out as crb wrote them. */
const MARKS_MISPLACED = "The changes couldn't be marked on the drawing";

/** `source` as Mermaid's parser reads it (in its frame); see FrameParsed. */
function parseMermaid(source: string): Promise<FrameParsed> {
	return queued(async () => {
		const frame = await mermaidFrame();
		// A copy made here: the answer's objects are the frame's.
		return JSON.parse(
			JSON.stringify(await frame.parse(withoutElk(source), mermaidConfig())),
		) as FrameParsed;
	});
}

/** The inline diff drawn, or why the two sides show instead. */
export type InlineDrawn = Drawn | { fallback: string };

/**
 * `before` and `after` as one diagram (mergeFlow.ts), drawn as any
 * diagram is (the frame, cleanSvg, an image), its marked words coloured.
 * Falls back (with the reason) for a side Mermaid can't parse, a type
 * other than a flowchart, or what the merge declines.
 */
export async function drawInline(
	before: string,
	after: string,
): Promise<InlineDrawn> {
	const [a, b] = await Promise.all([parseMermaid(before), parseMermaid(after)]);
	if ("error" in a) return { fallback: "The old version doesn't parse" };
	if ("error" in b) return { fallback: "The new version doesn't parse" };
	if ("other" in a || "other" in b) {
		const type = "other" in b ? b.other : "other" in a ? a.other : "";
		return {
			fallback:
				type === "stateDiagram with concurrent regions"
					? "Concurrent regions aren't drawn inline"
					: type.startsWith("stateDiagram with a ")
						? `A state crb can't redraw (${type.slice("stateDiagram with a ".length)})`
						: `Inline diff only supported for flowcharts and state diagrams${type ? ` (this is ${typeName(type)})` : ""}`,
		};
	}
	const colours = diffColours();
	const merged = mergeFlow(a.flow, b.flow, colours);
	if ("fallback" in merged) return merged;
	// Read back as Mermaid will draw it: exactly what crb wrote, or not at all.
	const read = await parseMermaid(merged.source);
	if (!("flow" in read) || !mergedAsWritten(read.flow, merged.shape))
		return { fallback: "The merged diagram isn't what crb wrote" };
	const drawn = await drawMermaid(merged.source, {
		colours,
		targets: merged.marks,
	});
	if ("error" in drawn)
		return {
			fallback:
				drawn.error === MARKS_MISPLACED
					? MARKS_MISPLACED
					: "The merged diagram couldn't be drawn",
		};
	return drawn;
}

/**
 * Whether the merged source, read back by Mermaid's parser, is only what
 * crb wrote (`shape`): no config from a directive, its nodes, subgraphs
 * and edges and nothing more, no class but crb's.
 */
export function mergedAsWritten(read: FlowGraph, shape: MergedShape): boolean {
	const same = (a: readonly string[], b: readonly string[]) =>
		a.length === b.length &&
		[...a].sort().join("\n") === [...b].sort().join("\n");
	return (
		read.config.length === 0 &&
		// A subgraph an edge points at is listed as a vertex too.
		same(
			read.nodes
				.map((n) => n.id)
				.filter((id) => !read.subgraphs.some((g) => g.id === id)),
			shape.nodes,
		) &&
		same(
			read.subgraphs.map((g) => g.id),
			shape.subgraphs,
		) &&
		read.edges.length === shape.edges &&
		read.classNames.every((c) =>
			(MERGE_CLASSES as readonly string[]).includes(c),
		)
	);
}

/** Mermaid's diagram types by their plain names. */
const TYPE_NAMES: Readonly<Record<string, string>> = {
	architecture: "architecture",
	block: "block",
	c4: "C4",
	class: "class",
	classDiagram: "class",
	er: "ER",
	gantt: "Gantt",
	gitGraph: "git graph",
	info: "info",
	journey: "journey",
	kanban: "kanban",
	mindmap: "mindmap",
	packet: "packet",
	pie: "pie",
	quadrantChart: "quadrant chart",
	radar: "radar",
	requirement: "requirement",
	sankey: "sankey",
	sequence: "sequence",
	timeline: "timeline",
	treemap: "treemap",
	xychart: "XY chart",
};

/**
 * A diagram type as Mermaid names it, plainly (`sequence`, `git graph`):
 * the table's name, else the id without its `Diagram`, version or `-beta`
 * and split at its capitals.
 */
export const typeName = (type: string) =>
	TYPE_NAMES[type] ??
	(type
		.replace(/(Diagram)?(-v\d+)?(-beta)?$/i, "")
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/[^a-z0-9 ]/gi, " ")
		.trim()
		.toLowerCase() ||
		"an unknown type");

/** The inline diff's colours, from the design tokens. */
export function diffColours(): DiffColours {
	return {
		delFill: token("del") || "#2d1221",
		delStroke: token("bad") || "#ff6f8c",
		delInk: token("del-ink") || "#ff94aa",
		addFill: token("add") || "#0f2b22",
		addStroke: token("ok") || "#4ad894",
		addInk: token("add-ink") || "#74e8ac",
		changed: token("warn") || "#f5b625",
	};
}

/** A label's letters, digits and marks: what must match, wrapping aside. */
const essence = (text: string) =>
	text.replace(/[^\p{L}\p{N}\u2061-\u2064+]/gu, "");

/** The drawn element of a label crb marked, by crb's own id. */
function targetOf(root: Element, t: MarkTarget): Element | null {
	if (t.el === "edge")
		return (
			[...root.querySelectorAll("g.label[data-id]")].find(
				(g) => g.getAttribute("data-id") === t.id,
			) ?? null
		);
	if (t.el === "subgraph")
		return (
			[...root.querySelectorAll("g.cluster")]
				.find((g) => g.id.endsWith(`-${t.id}`))
				?.querySelector(".cluster-label") ?? null
		);
	return (
		[...root.querySelectorAll("g.node")].find((g) =>
			new RegExp(`-flowchart-${t.id}-\\d+$`).test(g.id),
		) ?? null
	);
}

const MARK_CHARS = /[\u2060-\u2064]/g;

/**
 * The marked words of an inline diff's labels (`MARK`) as coloured
 * spans: removed struck and red, added green. Only the labels crb marked
 * (`targets`, found by crb's own ids) are coloured, and only when their
 * drawn text is the one crb wrote (letters, digits and marks: wrapping
 * aside); everywhere else a mark's character is removed, so no text of
 * the PR's can draw a mark, whatever its encoding. False when a target
 * is missing or drew other text: then no marks are drawn at all.
 * Within a target, a mark that Mermaid's wrapping split across spans
 * still holds.
 */
export function markWords(
	root: Element,
	colours: DiffColours,
	targets: readonly MarkTarget[],
): boolean {
	const found: Element[] = [];
	for (const t of targets) {
		const el = targetOf(root, t);
		if (!el || essence(el.textContent ?? "") !== essence(t.text)) return false;
		found.push(el);
	}
	const doc = root.ownerDocument;
	const SVG = "http://www.w3.org/2000/svg";
	const textsIn = (el: Element) => {
		const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		const out: Text[] = [];
		for (let n = walker.nextNode(); n; n = walker.nextNode())
			out.push(n as Text);
		return out;
	};
	// Outside crb's targets: no mark characters at all.
	for (const node of textsIn(root))
		if (!found.some((el) => el.contains(node)))
			node.data = node.data.replace(MARK_CHARS, "");
	for (const el of found) {
		let mode: "del" | "ins" | null = null;
		for (const node of textsIn(el)) {
			const value = node.data;
			if (!/[\u2061-\u2064]/.test(value) && mode === null) continue;
			const parts: { text: string; mode: typeof mode }[] = [];
			let current = "";
			for (const c of value) {
				const next =
					c === MARK.delOpen
						? "del"
						: c === MARK.insOpen
							? "ins"
							: c === MARK.delClose || c === MARK.insClose
								? null
								: undefined;
				if (next === undefined) {
					if (c !== "\u2060") current += c;
					continue;
				}
				if (current) parts.push({ text: current, mode });
				current = "";
				mode = next;
			}
			if (current) parts.push({ text: current, mode });
			const parent = node.parentNode;
			if (!parent) continue;
			// In HTML (a label in a foreignObject) a span; in SVG text a tspan.
			const html = (parent as Element).namespaceURI !== SVG;
			for (const part of parts) {
				if (part.mode === null) {
					parent.insertBefore(doc.createTextNode(part.text), node);
					continue;
				}
				const span = html
					? doc.createElement("span")
					: doc.createElementNS(SVG, "tspan");
				const colour = part.mode === "del" ? colours.delInk : colours.addInk;
				span.setAttribute(
					"style",
					`fill:${colour};color:${colour}${part.mode === "del" ? ";text-decoration:line-through" : ";font-weight:bold"}`,
				);
				if (!html && part.mode === "del")
					span.setAttribute("text-decoration", "line-through");
				span.setAttribute("data-mark", part.mode);
				span.textContent = part.text;
				parent.insertBefore(span, node);
			}
			parent.removeChild(node);
		}
	}
	return true;
}

/**
 * `source` with a `flowchart-elk` header read as `flowchart`: crb has no
 * ELK (elkStub.ts), so such a diagram is laid out as any flowchart is.
 */
export function withoutElk(source: string): string {
	return source.replace(/^(\s*)flowchart-elk\b/m, "$1flowchart");
}

/**
 * A cleaned SVG as an image: a data URL, sized by its viewBox (Mermaid
 * gives it `width="100%"` and a `max-width`, which an image can't read).
 * Null when nothing of an SVG is there.
 */
export function svgImage(
	svg: string,
	marks?: Marks,
): { src: string; width: number; height: number } | "misplaced" | null {
	if (!svg) return null;
	const t = document.createElement("template");
	t.innerHTML = svg;
	const root = t.content.firstElementChild;
	if (root?.localName !== "svg") return null;
	const box = (root.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
	const [, , w = 0, h = 0] = box;
	const width = Number.isFinite(w) && w > 0 ? Math.ceil(w) : 300;
	const height = Number.isFinite(h) && h > 0 ? Math.ceil(h) : 150;
	root.setAttribute("width", String(width));
	root.setAttribute("height", String(height));
	(root as SVGElement).style?.removeProperty("max-width");
	if (marks && !markWords(root, marks.colours, marks.targets))
		return "misplaced";
	// The serializer writes the SVG namespace itself.
	const text = new XMLSerializer().serializeToString(root);
	return {
		src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`,
		width,
		height,
	};
}

/** CSS escapes (`\75rl(`, `\(`): read as the characters they stand for. */
const unescapeCss = (css: string) =>
	css
		.replace(/\\([0-9a-f]{1,6})[ \t\n\r\f]?/gi, (_, hex: string) => {
			const code = Number.parseInt(hex, 16);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "�";
		})
		.replace(/\\(.)/gs, "$1");
/** A CSS rule that loads something (`@import`, a font face). */
const LOADING_RULE = /@(?:import|font-face)\b[^;{]*(?:;|\{[^}]*\}?)?/gi;
/**
 * A function that can name something to fetch: an image set, `image()`,
 * `src()`, and a `url(` that isn't a reference into the SVG (`url(#id)`),
 * with what it names (one level of nested parens; closed or not). Made
 * `none`: the browser has nothing to fetch.
 */
const FETCHING =
	/\b(?:(?:-webkit-)?image-set|image|src|url)\((?!\s*['"]?#)(?:[^()]|\([^()]*\))*\)?/gi;

/** CSS with nothing that loads or reaches outside the SVG. */
export function cleanCss(css: string): string {
	return unescapeCss(css).replace(LOADING_RULE, "").replace(FETCHING, "none");
}

let purify: ReturnType<typeof DOMPurify> | undefined;

function getPurify() {
	if (purify) return purify;
	const p = DOMPurify(window);
	p.addHook("uponSanitizeAttribute", (_node, data) => {
		const name = data.attrName.toLowerCase();
		// Links go nowhere: only references into the SVG (a marker, a
		// gradient) stay.
		if (name === "href" || name === "xlink:href") {
			if (!data.attrValue.trim().startsWith("#")) data.keepAttr = false;
		}
		if (name === "style") data.attrValue = cleanCss(data.attrValue);
	});
	p.addHook("afterSanitizeElements", (node) => {
		if (node.nodeName.toLowerCase() === "style" && node.textContent) {
			node.textContent = cleanCss(node.textContent);
		}
	});
	purify = p;
	return p;
}

/**
 * Mermaid's SVG with nothing that runs or loads: no script, no event
 * handler, no `javascript:` or other outside link, no image or remote
 * `url()`, no `@import` (DOMPurify's SVG profile plus the hooks above).
 * Labels in a `foreignObject` keep their HTML, as sanitized text. Empty
 * when nothing of an SVG is left.
 */
export function cleanSvg(svg: string): string {
	const out = getPurify().sanitize(svg, {
		USE_PROFILES: { svg: true, svgFilters: true, html: true },
		ADD_TAGS: ["foreignObject"],
		FORBID_TAGS: [
			"script",
			"image",
			"img",
			"iframe",
			"object",
			"embed",
			"audio",
			"video",
			"form",
			"input",
			"button",
			"textarea",
			"select",
			"link",
			"meta",
			"base",
			"animate",
			"set",
			"animateMotion",
			"animateTransform",
		],
		FORBID_ATTR: ["srcset", "src", "action", "formaction"],
	});
	return /^\s*<svg[\s>]/i.test(out) ? out : "";
}
