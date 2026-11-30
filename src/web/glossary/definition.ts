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
import { Marked } from "marked";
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

/**
 * A list row's text (CAR-357): the definition's first line, rendered and
 * sanitized, as plain text (no marks, no HTML).
 */
export function definitionLine(text: string): string {
	const first = text.split("\n")[0] ?? "";
	return (definitionDom(first).textContent ?? "").replace(/\s+/g, " ").trim();
}
