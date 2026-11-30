import type { NoLine } from "./codeSpan";
import type { CodeSpan } from "./selectionActions";

/**
 * A rendered view's selections as spans (CAR-356): a view that shows a
 * file other than as code cells (the Rendered view of a Markdown file)
 * registers its root, and the selection bar asks it for the span a
 * selection inside that root makes, as spanOfRange answers for the code.
 */
export interface RenderedSpan {
	span: CodeSpan;
	/** Both ends are lines of GitHub's diff. */
	inDiff: boolean;
	/** An end is a since-view line GitHub's diff hasn't (CAR-293). */
	sameAsBase: boolean;
	/** Why a line of it has no GitHub line, or null. */
	noLine: NoLine | null;
	/** The elements of its first and last block, as shown. */
	rows: { head: Element; last: Element };
}

type Resolver = (range: Range) => RenderedSpan | null;

const roots = new Map<Element, Resolver>();

/** `root`'s selections go through `resolve`; returns the removal. */
export function registerRenderedSpans(
	root: Element,
	resolve: Resolver,
): () => void {
	roots.set(root, resolve);
	return () => {
		if (roots.get(root) === resolve) roots.delete(root);
	};
}

/** The span a selection inside a registered root makes, or null. */
export function renderedSpanOf(range: Range): RenderedSpan | null {
	if (roots.size === 0) return null;
	const node = range.commonAncestorContainer;
	for (
		let el: Element | null =
			node instanceof Element ? node : node.parentElement;
		el;
		el = el.parentElement
	) {
		const resolve = roots.get(el);
		if (resolve) return resolve(range);
	}
	return null;
}
