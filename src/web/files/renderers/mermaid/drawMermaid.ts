import DOMPurify from "dompurify";

/**
 * Mermaid diagrams drawn as SVG (CAR-436), for a .mmd file's Rendered view
 * and a ```mermaid fence in a Markdown one. The source is the PR's:
 * untrusted. Mermaid runs in its strict mode with HTML labels off (labels
 * are text) and a config a diagram's `%%{init}%%` can't loosen; its SVG
 * then goes through `cleanSvg` before it reaches the DOM. Mermaid's code
 * loads on the first diagram shown (its own chunks), never with the page.
 */

/** A diagram, or why it can't be drawn (Mermaid's own words). */
export type Drawn = { svg: string } | { error: string };

type Mermaid = typeof import("mermaid")["default"];

/** Config keys a diagram's directives (`%%{init: …}%%`) can't set. */
const SECURE = [
	"secure",
	"securityLevel",
	"startOnLoad",
	"maxTextSize",
	"suppressErrorRendering",
	"maxEdges",
	"htmlLabels",
	"theme",
	"themeVariables",
	"themeCSS",
	"darkMode",
	"fontFamily",
	"altFontFamily",
	"flowchart",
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

let loading: Promise<Mermaid> | undefined;

/** Mermaid, loaded and set up once (its own chunk: a dynamic import). */
function mermaid(): Promise<Mermaid> {
	loading ??= import("mermaid").then(
		({ default: m }) => {
			m.initialize({
				startOnLoad: false,
				securityLevel: "strict",
				htmlLabels: false,
				flowchart: { htmlLabels: false },
				suppressErrorRendering: true,
				fontFamily: getComputedStyle(document.body).fontFamily || undefined,
				secure: SECURE,
				...themeConfig(),
			});
			return m;
		},
		(error: unknown) => {
			// A failed chunk load: the next diagram tries again.
			loading = undefined;
			throw error;
		},
	);
	return loading;
}

/** One render at a time: Mermaid measures in a shared scratch element. */
let queue: Promise<unknown> = Promise.resolve();
let seq = 0;

/** Mermaid's message, trimmed: shown as text, never as markup. */
function messageOf(error: unknown): string {
	const raw =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: "";
	const text = raw.trim();
	if (!text) return "Mermaid couldn't draw this diagram";
	return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

/** `source` drawn: its SVG (cleaned, `cleanSvg`), or Mermaid's error. Never rejects. */
export function drawMermaid(source: string): Promise<Drawn> {
	const run = queue.then(async (): Promise<Drawn> => {
		let m: Mermaid;
		try {
			m = await mermaid();
		} catch {
			return { error: "Couldn't load the diagram renderer" };
		}
		const id = `crb-mermaid-${++seq}`;
		try {
			const { svg } = await m.render(id, source);
			const clean = cleanSvg(svg);
			return clean ? { svg: clean } : { error: "Nothing to draw" };
		} catch (error) {
			return { error: messageOf(error) };
		} finally {
			// Mermaid's scratch element, should a failed render leave it.
			for (const el of document.querySelectorAll(`#d${id}, #${id}`)) {
				if (!el.closest("[data-mermaid-svg]")) el.remove();
			}
		}
	});
	queue = run;
	return run;
}

/** A CSS `url(…)` that isn't a reference into the SVG itself (`url(#id)`). */
const REMOTE_URL = /url\((?!\s*['"]?#)[^)]*\)/gi;
/** A CSS rule that loads something (`@import`, a font face). */
const LOADING_RULE = /@(?:import|font-face)[^;{]*(?:;|\{[^}]*\})/gi;

/** CSS with nothing that loads or reaches outside the SVG. */
export function cleanCss(css: string): string {
	return css.replace(LOADING_RULE, "").replace(REMOTE_URL, "none");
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
