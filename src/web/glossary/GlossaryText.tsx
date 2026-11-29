import type { ReactNode } from "react";
import { type GlossaryIndex, matchText } from "../../shared/glossary";

/**
 * A definition as the card and the panel show it (CAR-335): plain text,
 * `inline code` between backticks, and other entries' terms as links
 * (the matcher the code uses, longest first; an entry never links to
 * itself). Always React text nodes, never HTML: a definition is the
 * reviewer's or the agent's text.
 */
export function GlossaryText(props: {
	text: string;
	/** The glossary's index; no links without it. */
	index?: GlossaryIndex;
	/** The entry this is the definition of: never a link. */
	self?: string;
	onLink: (entry: string) => void;
	/**
	 * One line inside a truncating row (a list's first line): no wrapping
	 * of its own, so the row's `truncate` ends it in an ellipsis.
	 */
	oneLine?: boolean;
}) {
	const { text, index, self, onLink } = props;
	const out: ReactNode[] = [];
	// Odd parts sit between backticks; an unclosed one stays text.
	const parts = text.split("`");
	const closed = parts.length % 2 === 1 ? parts.length : parts.length - 1;
	// Keys: each piece's offset in the text (stable as long as the text is).
	let pos = 0;
	parts.forEach((part, i) => {
		const start = pos + (i > 0 ? 1 : 0);
		pos = start + part.length;
		if (i % 2 === 1 && i < closed) {
			out.push(
				<code
					key={`c${start}`}
					className="rounded bg-overlay px-1 font-mono text-[0.92em] text-ink-soft"
				>
					{part}
				</code>,
			);
			return;
		}
		const piece = i % 2 === 1 ? `\`${part}` : part;
		const matches = index ? matchText(index, piece, { exclude: self }) : [];
		let at = 0;
		for (const m of matches) {
			if (m.from > at) out.push(piece.slice(at, m.from));
			out.push(
				<button
					key={`l${start + m.from}`}
					type="button"
					data-glossary-link={m.entry}
					onClick={() => onLink(m.entry)}
					className="inline cursor-pointer text-left text-link underline decoration-link/40 underline-offset-[3px] hover:decoration-link focus-visible:outline-2 focus-visible:outline-accent"
				>
					{piece.slice(m.from, m.to)}
				</button>,
			);
			at = m.to;
		}
		if (at < piece.length) out.push(piece.slice(at));
	});
	return (
		<span
			data-one-line={props.oneLine || undefined}
			className={
				props.oneLine
					? undefined
					: "whitespace-pre-line [overflow-wrap:anywhere]"
			}
		>
			{out}
		</span>
	);
}
