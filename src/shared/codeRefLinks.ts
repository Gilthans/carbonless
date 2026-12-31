import { Lexer, type Token, type Tokens, walkTokens } from "marked";
import {
	addressesIn,
	forGithub,
	githubPermalink,
	isCodeAddress,
	parsePathLines,
} from "./codeRef.js";

/**
 * The code addresses a Markdown text links to, valid or not, each once:
 * the links the page would draw (never an address in code or plain text),
 * and those of its ```comment blocks, which are Markdown of their own:
 * there the bare ones too, as those become GitHub's links (forGithub).
 */
export function codeLinksIn(text: string): string[] {
	const found = new Set<string>();
	const read = (md: string, blocks: boolean) => {
		const tokens = new Lexer({ gfm: true }).lex(md);
		void walkTokens(tokens, (t: Token) => {
			if (t.type === "link" && isCodeAddress((t as Tokens.Link).href)) {
				found.add((t as Tokens.Link).href);
			}
		});
		if (!blocks) return;
		// As the page finds them (AgentMarkdown's agentParts): top level only.
		for (const t of tokens) {
			if (t.type === "code" && (t.lang ?? "").trim() === "comment") {
				const { text } = t as Tokens.Code;
				read(text, false);
				for (const href of addressesOutsideCode(text)) found.add(href);
			}
		}
	};
	// No address at all: nothing to parse.
	if (/crb:code/i.test(text)) read(text, true);
	return [...found];
}

/** Any other scheme's address is no path of the PR. */
const WEB = /^(https?|mailto):/i;

/** A stretch of a Markdown text: code, or a link. */
interface Stretch {
	from: number;
	to: number;
	link?: Tokens.Link;
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** A token's inner tokens, in the text's order. */
function inner(t: Token): Token[] {
	if (t.type === "list") return (t as Tokens.List).items;
	if (t.type === "table") {
		const { header, rows } = t as Tokens.Table;
		return [header, ...rows].flat().flatMap((cell) => cell.tokens);
	}
	return (t as { tokens?: Token[] }).tokens ?? [];
}

/**
 * Where a text's code and links are. The parser gives no offsets, so each
 * token is found after the one before it, inside the one that holds it:
 * the same words elsewhere are never taken for it. A block in a list or a
 * quote has lost its lines' indent or `>`, which the search allows for.
 * What is inside a link is the link's.
 */
function stretchesOf(md: string): Stretch[] {
	const out: Stretch[] = [];
	const find = (raw: string, from: number, to: number) => {
		if (md.startsWith(raw, from) && from + raw.length <= to) {
			return { from, to: from + raw.length };
		}
		const at = new RegExp(
			raw.split("\n").map(escaped).join("\\n[ \\t>]*"),
			"g",
		);
		at.lastIndex = from;
		const m = at.exec(md);
		return m && m.index + m[0].length <= to
			? { from: m.index, to: m.index + m[0].length }
			: null;
	};
	/** The tokens between `from` and `to`; where the last of them ends. */
	const walk = (tokens: readonly Token[], from: number, to: number): number => {
		let at = from;
		for (const t of tokens) {
			const found = find(t.raw, at, to);
			const isCode = t.type === "code" || t.type === "codespan";
			if (found && (isCode || t.type === "link")) {
				out.push({
					...found,
					...(isCode ? {} : { link: t as Tokens.Link }),
				});
			} else if (!isCode) {
				// Not found as it is: its parts still are.
				const end = walk(inner(t), found?.from ?? at, found?.to ?? to);
				if (!found) at = Math.max(at, end);
			}
			if (found) at = found.to;
		}
		return at;
	};
	walk(new Lexer({ gfm: true }).lex(md), 0, md.length);
	return out;
}

/** The valid `crb:code` addresses of a comment, as links or bare, none of its code's. */
const addressesOutsideCode = (md: string): string[] => {
	let text = "";
	let from = 0;
	for (const s of stretchesOf(md)) {
		if (s.link) continue;
		text += `${md.slice(from, s.from)} `;
		from = s.to;
	}
	return addressesIn(text + md.slice(from));
};

/**
 * A suggested comment's text as GitHub gets it (CAR-267): each `crb:code`
 * address as its permanent link, and each Markdown link to `path:line`,
 * which GitHub would read as a relative address that leads nowhere, as the
 * permanent link at `at` when the PR has that file there; else its words
 * and `path:line` in plain text. Code is left as written.
 */
export function commentForGithub(
	text: string,
	/** The PR and the commit the answer was written on; null when unknown. */
	at: { owner: string; repo: string; number: number; commit: string } | null,
	files: ReadonlySet<string>,
): string {
	// As the parser reads line ends.
	const md = text.replace(/\r\n|\r/g, "\n");
	const linkFor = ({ href, text: words }: Tokens.Link): string | null => {
		const lines = WEB.test(href) ? null : parsePathLines(href);
		if (!lines || isCodeAddress(href)) return null;
		const path = [lines.path, decoded(lines.path)].find(
			(p) => p !== null && files.has(p),
		);
		if (at && path) {
			return `[${words}](${githubPermalink({ ...at, ...lines, path, side: "RIGHT" })})`;
		}
		const plain = href.replace(/[\\`*_[\]<>~|&]/g, "\\$&");
		return words === href ? plain : `${words} (${plain})`;
	};
	let out = "";
	let from = 0;
	for (const s of stretchesOf(md)) {
		out += forGithub(md.slice(from, s.from));
		const raw = md.slice(s.from, s.to);
		out += s.link ? (linkFor(s.link) ?? forGithub(raw)) : raw;
		from = s.to;
	}
	return out + forGithub(md.slice(from));
}

const decoded = (path: string): string | null => {
	try {
		return decodeURIComponent(path);
	} catch {
		return null;
	}
};
