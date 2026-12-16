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
 * A chapter's text (CAR-537, spec call 16) asks for one more form
 * (`{ links: true }`): a Markdown link whose target is `path:line` or
 * `path:start-end` of the PR's files is a file link labelled with the
 * link's text. The renderer checks the target and gives the link a marker
 * address the sanitizer keeps (https, on a host no text can name, with a
 * nonce fresh for each render); after sanitizing, each marked link becomes
 * an `a[data-crb-ref]` holding the ref that was checked, and the address
 * is gone. The text's own address is never used.
 */
import { Marked, type Token, type Tokens } from "marked";
import { type CodeRef, linkCodeRefs } from "../agent/codeLinks";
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

/** The named links of the render under way (`{ links: true }`); parsing is synchronous. */
let naming: {
	paths: ReadonlySet<string>;
	nonce: string;
	refs: CodeRef[];
} | null = null;

/** The host of a named link's marker address: `.invalid` never resolves. */
const MARK_HOST = "crb-ref.invalid";

const LINE_TARGET = /^(.+):([0-9]{1,15})(?:-([0-9]{1,15}))?$/;

/**
 * A Markdown link's target as a line of the PR's files: `path:line` or
 * `path:start-end`, the path exactly one of `paths`, the lines positive
 * integers, the end not before the start; else null.
 */
function namedRef(target: string, paths: ReadonlySet<string>): CodeRef | null {
	const m = LINE_TARGET.exec(target);
	if (!m) return null;
	const path = m[1] as string;
	const start = Number(m[2]);
	const end = m[3] === undefined ? start : Number(m[3]);
	if (!paths.has(path)) return null;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
	if (start < 1 || end < start) return null;
	return { path, start, end };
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
		// A named link to a line (only when asked for): a marker address.
		link({ href, tokens }) {
			const ref = naming ? namedRef(href, naming.paths) : null;
			if (!naming || !ref) return false;
			const at = naming.refs.push(ref) - 1;
			return `<a href="https://${MARK_HOST}/${naming.nonce}/${at}">${this.parser.parseInline(tokens)}</a>`;
		},
	},
});

function freshNonce(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The definition rendered, sanitized, with its file links: a `div` in an
 * inert document (nothing loads, nothing runs). `paths`: the PR's files;
 * none, no file links. `links`: a Markdown link to a line of them is a
 * file link too (a chapter's text; never a glossary definition's).
 */
export function definitionDom(
	text: string,
	paths?: ReadonlySet<string>,
	opts: { links?: boolean } = {},
): HTMLElement {
	const named =
		opts.links && paths?.size
			? { paths, nonce: freshNonce(), refs: [] as CodeRef[] }
			: null;
	let parsed: string;
	naming = named;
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
	const namedLinks: [Element, CodeRef][] = [];
	// A named link: its checked ref, never an address. A marker address
	// the text wrote itself (no nonce it could know) is its text.
	for (const a of named ? root.querySelectorAll("a[href]") : []) {
		const href = a.getAttribute("href") ?? "";
		let url: URL;
		try {
			url = new URL(href);
		} catch {
			continue;
		}
		if (url.hostname !== MARK_HOST) continue;
		const [, nonce, at] = url.pathname.split("/");
		const ref =
			named && nonce === named.nonce && /^[0-9]+$/.test(at ?? "")
				? named.refs[Number(at)]
				: undefined;
		if (!ref) {
			a.replaceWith(...a.childNodes);
			continue;
		}
		const link = doc.createElement("a");
		link.setAttribute(FILE_REF, JSON.stringify(ref));
		link.append(...a.childNodes);
		a.replaceWith(link);
		namedLinks.push([link, ref]);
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
	if (named) {
		// A named link with no text (an empty label, an image's, a nested
		// link the parser closed it before): the checked target is its text.
		for (const [link, ref] of namedLinks) {
			if (!showsText(link)) {
				link.replaceChildren(doc.createTextNode(refText(ref)));
			}
		}
		scrubMarkers(root, named);
	}
	// A link the sanitizer took the href from (relative, unsafe): its text.
	// (A named link has none either: its ref is all it carries.)
	for (const a of root.querySelectorAll(`a:not([href]):not([${FILE_REF}])`)) {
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
function showsText(el: Element): boolean {
	const copy = el.cloneNode(true) as Element;
	for (const svg of copy.querySelectorAll("svg")) svg.remove();
	for (const ch of copy.textContent ?? "") {
		if (!/^\s$/u.test(ch) && !INVISIBLE.test(ch)) return true;
	}
	return false;
}

/** A checked ref as text: `path:line` or `path:start-end`. */
const refText = (ref: CodeRef): string =>
	ref.start === undefined
		? ref.path
		: ref.end !== undefined && ref.end > ref.start
			? `${ref.path}:${ref.start}-${ref.end}`
			: `${ref.path}:${ref.start}`;

/**
 * What is left of this render's marker addresses in the output: in text
 * (a raw `<textarea>` held one), the ref's own `path:line`; an attribute
 * holding one (an address a raw block left open swallowed it into) is
 * removed, never given a file's path. No placeholder survives the render.
 */
function scrubMarkers(
	root: HTMLElement,
	named: { nonce: string; refs: CodeRef[] },
): void {
	const marker = new RegExp(
		`https?://${MARK_HOST.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}/${named.nonce}/([0-9]+)`,
		"gi",
	);
	const swap = (s: string) =>
		s.replace(marker, (_, at: string) => {
			const ref = named.refs[Number(at)];
			return ref ? refText(ref) : "";
		});
	const walker = root.ownerDocument.createTreeWalker(
		root,
		NodeFilter.SHOW_TEXT,
	);
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		const text = n as Text;
		if (text.data.includes(named.nonce)) text.data = swap(text.data);
	}
	for (const el of root.querySelectorAll("*")) {
		for (const attr of [...el.attributes]) {
			// Never a path in an attribute (an address among them): gone.
			if (attr.value.includes(named.nonce)) el.removeAttribute(attr.name);
		}
	}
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
