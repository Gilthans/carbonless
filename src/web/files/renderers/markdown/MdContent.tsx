import { memo, useLayoutEffect, useRef } from "react";
import { useGlossedHtml } from "./glossaryMarks";
import { settleLoaded } from "./renderBlocks";

/**
 * `f` called once for any number of calls in one task (a commit's layout
 * effects): on a microtask, so still before the frame paints.
 */
export function coalesced(f: () => void): () => void {
	let pending = false;
	return () => {
		if (pending) return;
		pending = true;
		queueMicrotask(() => {
			pending = false;
			f();
		});
	};
}

/**
 * A rendered block's HTML, the glossary's terms underlined (glossaryMarks.ts):
 * renders again only when its HTML or its matches change.
 */
export const MdContent = memo(function MdContent(props: {
	html: string;
	className: string;
	/**
	 * Its HTML drawn anew on its own (a glossary change) with a table in
	 * it: the document's tables align again (pass one coalesced callback).
	 */
	onRedrawn: () => void;
}) {
	const html = useGlossedHtml(props.html);
	const el = useRef<HTMLDivElement>(null);
	const drawn = useRef(html);
	const { onRedrawn } = props;
	// The view's passes ran on the HTML it last drew (MarkdownView's
	// effects): a redraw of this block alone runs them again here.
	useLayoutEffect(() => {
		if (drawn.current === html) return;
		drawn.current = html;
		for (const d of el.current?.querySelectorAll("details") ?? []) {
			d.open = true;
		}
		// Its images drawn anew from the cache: no skeleton left on them.
		if (el.current) settleLoaded(el.current);
		if (el.current?.querySelector("table")) onRedrawn();
	}, [html, onRedrawn]);
	return (
		<div
			ref={el}
			className={props.className}
			// biome-ignore lint/security/noDangerouslySetInnerHtml: renderBlocks/renderPair output only, sanitized there (renderBlocks.ts); glossHtml adds only its own spans after sanitizing.
			dangerouslySetInnerHTML={{ __html: html }}
		/>
	);
});
