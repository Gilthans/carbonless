import type { ReactNode } from "react";

/** A run of backticks, a text, and the same run again (as Markdown's code spans). */
const CODE = /(?<!`)(`+)(?!`)(.*?[^`])\1(?!`)/g;

/**
 * An agent's text of one line (a headline): plain text, but for words in
 * backticks, which are code. No other Markdown and no HTML; a backtick with
 * no partner, as a text cut short may leave, stays as it is.
 */
export function OneLine({ text }: { text: string }): ReactNode {
	const parts: ReactNode[] = [];
	let from = 0;
	for (const match of text.matchAll(CODE)) {
		if (match.index > from) parts.push(text.slice(from, match.index));
		parts.push(
			<code
				key={match.index}
				className="rounded-sm bg-overlay px-1 font-mono text-[0.9em] [box-decoration-break:clone] [overflow-wrap:anywhere]"
			>
				{match[2]}
			</code>,
		);
		from = match.index + match[0].length;
	}
	if (from < text.length) parts.push(text.slice(from));
	return parts;
}
