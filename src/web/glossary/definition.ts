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
 *
 * A Markdown link whose address names code is a link of its own too
 * (CAR-537 for a chapter's text, CAR-267 for any code and definitions):
 * `path:line` or `path:start-end` of the PR's files is a file link
 * labelled with the link's text, and `crb:code/…` (src/shared/codeRef.ts)
 * an `a[data-crb-code]` holding the checked address as JSON, or nothing
 * when it isn't one crb can open. The addresses go through the sanitizer
 * as markers (agent/linkMarks.ts); the text's own is never used.
 */
import { Marked, type Token, type Tokens } from "marked";
import { type CodeAddress, lineRange } from "../../shared/codeRef";
import { type CodeRef, linkCodeRefs } from "../agent/codeLinks";
import {
	BAD_CODE_LINK,
	fileRef,
	LinkMarks,
	namedCode,
} from "../agent/linkMarks";
import { INVISIBLE } from "../code/invisibleChars";
import { sanitizeGithubHtml } from "../sanitizeGithubHtml";

/** The attribute a file link's checked ref travels in. */
export const FILE_REF = "data-crb-ref";

const escapeHtml = (s: string) =>
	s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

/** The attribute a code link's checked address travels in; "" for one crb can't open. */
export const CODE_ADDRESS = "data-crb-code";

type Named = CodeRef | CodeAddress | "bad";

/** The named links of the render under way; parsing is synchronous. */
let naming: { paths: ReadonlySet<string>; marks: LinkMarks<Named> } | null =
	null;

/** What a link's address names here: a line of the PR's files only when they have it. */
function namedHere(href: string, paths: ReadonlySet<string>): Named | null {
	const named = namedCode(href);
	if (named?.kind === "file") return fileRef(named.target, paths);
	return named && (named.kind === "code" ? named.address : "bad");
}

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
		// A link that names code: a marker address.
		link({ href, tokens }) {
			const named = naming && namedHere(href, naming.paths);
			if (!naming || !named) return false;
			return `<a href="${naming.marks.href(named)}">${this.parser.parseInline(tokens)}</a>`;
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
	const marks = new LinkMarks<Named>();
	let parsed: string;
	naming = { paths: paths ?? new Set(), marks };
	try {
		parsed = md.parse(text) as string;
	} finally {
		naming = null;
	}
	const html = sanitizeGithubHtml(parsed);
	const t = document.createElement("template");
	t.innerHTML = `<div>${html}</div>`;
	const root = t.content.firstElementChild as HTMLElement;
	const doc = root.ownerDocument;
	const namedLinks: [Element, Named][] = [];
	// A named link: what was checked, never an address. A marker address
	// the text wrote itself is its text.
	for (const a of root.querySelectorAll("a[href]")) {
		const named = marks.read(a);
		if (named === undefined) continue;
		if (named === null) {
			a.replaceWith(...a.childNodes);
			continue;
		}
		const link = doc.createElement("a");
		if (named === "bad") link.setAttribute(CODE_ADDRESS, "");
		else if ("commit" in named) {
			link.setAttribute(CODE_ADDRESS, JSON.stringify(named));
		} else link.setAttribute(FILE_REF, JSON.stringify(named));
		link.append(...a.childNodes);
		a.replaceWith(link);
		namedLinks.push([link, named]);
	}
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
	// A named link with no text (an empty label, an image's, a nested
	// link the parser closed it before): the checked target is its text.
	for (const [link, named] of namedLinks) {
		if (!showsText(link)) {
			link.replaceChildren(doc.createTextNode(namedText(named)));
		}
	}
	marks.scrub(root, namedText);
	// A link the sanitizer took the href from (relative, unsafe): its text.
	// (A named link has none either: its ref is all it carries.)
	for (const a of root.querySelectorAll(
		`a:not([href]):not([${FILE_REF}]):not([${CODE_ADDRESS}])`,
	)) {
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
 * Whether a label shows anything: a character that prints, outside an svg
 * (drawn as nothing). White space and invisible characters don't.
 */
export function showsText(el: Element): boolean {
	const copy = el.cloneNode(true) as Element;
	for (const svg of copy.querySelectorAll("svg")) svg.remove();
	for (const ch of copy.textContent ?? "") {
		if (!/^\s$/u.test(ch) && !INVISIBLE.test(ch)) return true;
	}
	return false;
}

/** What a link names, as text: `path:line` or `path:start-end`, or the code link's own words. */
function namedText(named: Named): string {
	if (named === "bad") return BAD_CODE_LINK;
	if ("commit" in named) return `${named.path}:${lineRange(named)}`;
	return refText(named);
}

/** A file ref as text: `path:line` or `path:start-end`. */
export function refText({ path, start, end }: CodeRef): string {
	if (start === undefined) return path;
	return end !== undefined && end > start
		? `${path}:${start}-${end}`
		: `${path}:${start}`;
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
