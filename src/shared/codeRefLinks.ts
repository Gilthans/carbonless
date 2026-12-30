import { Lexer, type Token, type Tokens, walkTokens } from "marked";
import { isCodeAddress } from "./codeRef.js";

/**
 * The code addresses a Markdown text links to, valid or not, each once:
 * the links the page would draw (never an address in code or plain text),
 * and those of its ```comment blocks, which are Markdown of their own.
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
				read((t as Tokens.Code).text, false);
			}
		}
	};
	// No address at all: nothing to parse.
	if (/crb:code/i.test(text)) read(text, true);
	return [...found];
}
