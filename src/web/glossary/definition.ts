/**
 * A glossary definition as Markdown (CAR-357,
 * docs/superpowers/specs/2026-11-30-glossary-markdown-design.md): the
 * agent reply's pipeline, `marked` (GitHub-flavored) and then
 * sanitizeGithubHtml, GitHub's allowlist. Images never show (their alt text
 * does). After sanitizing, the paths of the PR's files (`path`,
 * `path:line`, `path:start-end`, in code or bare text) are wrapped in
 * `a[data-crb-ref]` holding the checked ref as JSON: the sanitizer drops
 * every `data-*` attribute, so only this step can make one, and the link's
 * href is built later from that ref, never from the definition.
 * GlossaryText turns the result into React elements.
 */
import { Marked, type Token, type Tokens } from "marked";
import { type CodeRef, linkCodeRefs } from "../agent/codeLinks";
import { sanitizeGithubHtml } from "../sanitizeGithubHtml";

/** The attribute a file link's checked ref travels in. */
export const FILE_REF = "data-crb-ref";

const escapeHtml = (s: string) =>
	s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

const md = new Marked({
	gfm: true,
	// A plain definition's line breaks stay (as before Markdown).
	breaks: true,
	async: false,
	renderer: {
		// Never an image in a definition: its alt text.
		image({ text }) {
			return escapeHtml(text);
		},
	},
});

/**
 * The definition rendered, sanitized, with its file links: a `div` in an
 * inert document (nothing loads, nothing runs). `paths`: the PR's files;
 * none, no file links.
 */
export function definitionDom(
	text: string,
	paths?: ReadonlySet<string>,
): HTMLElement {
	const html = sanitizeGithubHtml(md.parse(text) as string);
	const t = document.createElement("template");
	t.innerHTML = `<div>${html}</div>`;
	const root = t.content.firstElementChild as HTMLElement;
	const doc = root.ownerDocument;
	// Raw HTML images the sanitizer kept (https): their alt text too.
	for (const img of root.querySelectorAll("img")) {
		img.replaceWith(doc.createTextNode(img.getAttribute("alt") ?? ""));
	}
	// A heading: bold text at the card's size.
	for (const h of root.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
		const p = doc.createElement("p");
		const strong = doc.createElement("strong");
		strong.append(...h.childNodes);
		p.append(strong);
		h.replaceWith(p);
	}
	// A link the sanitizer took the href from (relative, unsafe): its text.
	for (const a of root.querySelectorAll("a:not([href])")) {
		a.replaceWith(...a.childNodes);
	}
	if (paths?.size) {
		linkCodeRefs(
			root,
			(ref: CodeRef) => {
				if (!paths.has(ref.path)) return null;
				const a = doc.createElement("a");
				const out: CodeRef = { path: ref.path };
				if (ref.start !== undefined) {
					out.start = ref.start;
					out.end = ref.end ?? ref.start;
				}
				a.setAttribute(FILE_REF, JSON.stringify(out));
				return a;
			},
			{ paths },
		);
	}
	return root;
}

/** The few entities a definition's text plausibly holds, and numeric ones. */
const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};
const decode = (s: string) =>
	s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
		if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
		const n =
			e[1] === "x" || e[1] === "X"
				? Number.parseInt(e.slice(2), 16)
				: Number(e.slice(1));
		return Number.isInteger(n) && n > 0 && n <= 0x10ffff
			? String.fromCodePoint(n)
			: m;
	});

/** The text of inline tokens: marks gone, raw HTML tags dropped. */
function inlineText(tokens: readonly Token[] | undefined): string {
	let out = "";
	for (const t of tokens ?? []) {
		switch (t.type) {
			case "html":
				break;
			case "br":
				out += "\n";
				break;
			case "codespan":
			case "escape":
				out += decode(t.text);
				break;
			case "image":
				out += decode(t.text);
				break;
			default: {
				const kids = (t as { tokens?: Token[] }).tokens;
				out += kids?.length
					? inlineText(kids)
					: decode((t as { text?: string }).text ?? "");
			}
		}
	}
	return out;
}

/** The first block with text: its plain text (empty when none has any). */
function blockText(tokens: readonly Token[]): string {
	for (const t of tokens) {
		let text = "";
		switch (t.type) {
			case "space":
			case "hr":
			case "html":
			case "def":
				continue;
			case "code":
				text = t.text;
				break;
			case "list":
				text = blockText((t as Tokens.List).items.flatMap((i) => i.tokens));
				break;
			case "blockquote":
				text = blockText((t as Tokens.Blockquote).tokens);
				break;
			case "table":
				text = (t as Tokens.Table).header
					.map((c) => inlineText(c.tokens))
					.join(" ");
				break;
			default: {
				const kids = (t as { tokens?: Token[] }).tokens;
				text = kids
					? inlineText(kids)
					: decode((t as { text?: string }).text ?? "");
			}
		}
		const line = text
			.split("\n")
			.map((l) => l.replace(/\s+/g, " ").trim())
			.find((l) => l !== "");
		if (line) return line;
	}
	return "";
}

/**
 * A list row's text (CAR-357): the first line of the definition's first
 * block with text (a paragraph, heading, item, quote or the code of a
 * fence), its marks gone. From marked's tokens alone: no HTML, no
 * sanitizer, no DOM, so a long list stays cheap. Plain text, drawn as
 * a React text node.
 */
export function firstLineText(text: string): string {
	return blockText(md.lexer(text));
}

const lines = new Map<string, string>();
const LINES_KEPT = 1000;

/** firstLineText, remembered (a list's rows mount again on every filter). */
export function definitionLine(text: string): string {
	let line = lines.get(text);
	if (line === undefined) {
		line = firstLineText(text);
		if (lines.size >= LINES_KEPT) {
			const oldest = lines.keys().next().value;
			if (oldest !== undefined) lines.delete(oldest);
		}
		lines.set(text, line);
	}
	return line;
}
