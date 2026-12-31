import { escapeTags } from "./markdownEscape.js";

/**
 * The one review the asks post as (CAR-604, "What posts"): a numbered list,
 * in the reviewer's words. What Preview renders and what goes to GitHub,
 * character for character (GitHub's copy also has crb's hidden marker).
 */
export const asksBody = (asks: readonly { text: string }[]): string =>
	asks.map(({ text }, i) => `${i + 1}. ${posted(text)}`).join("\n");

const posted = (text: string): string => showComments(escapeTags(text));

/**
 * `text` with every `<!--` escaped but one in a code span. escapeTags
 * leaves HTML comments alone; here one would be an ask GitHub hides, and
 * one never closed would hide every ask after it. A backtick after any `<`
 * may be a tag's own (`<b title="`">`), so no span is trusted from there on:
 * at worst a backslash shows in some code.
 */
function showComments(text: string): string {
	if (!text.includes("<!--")) return text;
	let out = "";
	let tags = false;
	for (let i = 0; i < text.length; ) {
		const take = (length: number) => {
			out += text.slice(i, i + length);
			i += length;
		};
		const c = text[i];
		if (c === "\\") {
			take(2);
		} else if (c === "`") {
			const run = /^`+/.exec(text.slice(i))?.[0].length ?? 1;
			const span = tags ? 0 : codeSpan(text, i, run);
			take(span || run);
		} else if (text.startsWith("<!--", i)) {
			out += "\\";
			take(4);
		} else {
			tags ||= c === "<";
			take(1);
		}
	}
	return out;
}

/** The length of the code span whose `run` backticks open at `at`; 0 when nothing closes it. */
function codeSpan(text: string, at: number, run: number): number {
	for (const m of text.slice(at + run).matchAll(/`+/g)) {
		if (m[0].length === run) return run + m.index + run;
	}
	return 0;
}
