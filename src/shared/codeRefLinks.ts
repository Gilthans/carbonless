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
				for (const href of addressesIn(text)) found.add(href);
			}
		}
	};
	// No address at all: nothing to parse.
	if (/crb:code/i.test(text)) read(text, true);
	return [...found];
}

/** Any other scheme's address is no path of the PR. */
const WEB = /^(https?|mailto):/i;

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
	const md = forGithub(text);
	// In document order: the links to change, and the code to step over.
	const parts: { raw: string; as?: string }[] = [];
	void walkTokens(new Lexer({ gfm: true }).lex(md), (t: Token) => {
		if (t.type === "code" || t.type === "codespan") parts.push({ raw: t.raw });
		if (t.type !== "link") return;
		const { href, text: words, raw } = t as Tokens.Link;
		const lines = WEB.test(href) ? null : parsePathLines(href);
		if (!lines) return;
		const path = [lines.path, decoded(lines.path)].find(
			(p) => p !== null && files.has(p),
		);
		if (at && path) {
			const link = githubPermalink({ ...at, ...lines, path, side: "RIGHT" });
			parts.push({ raw, as: `[${words}](${link})` });
			return;
		}
		const plain = href.replace(/[\\`*_[\]<>~|&]/g, "\\$&");
		parts.push({ raw, as: words === href ? plain : `${words} (${plain})` });
	});
	let out = "";
	let from = 0;
	for (const p of parts) {
		const i = md.indexOf(p.raw, from);
		if (i < 0) continue;
		out += md.slice(from, i) + (p.as ?? p.raw);
		from = i + p.raw.length;
	}
	return out + md.slice(from);
}

const decoded = (path: string): string | null => {
	try {
		return decodeURIComponent(path);
	} catch {
		return null;
	}
};
