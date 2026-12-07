/** What Mermaid's frame (frame.ts) offers the page (mermaidFrame.ts). */

/** The config the page sets Mermaid up with (drawMermaid.ts). */
export type FrameConfig = Record<string, unknown>;

/** A diagram's SVG text, or Mermaid's message. */
export type FrameDrawn = { svg: string } | { error: string };

/**
 * A flowchart as Mermaid's parser read it (its db), in plain data: what
 * the inline diff merges (mergeFlow.ts). Ids are the author's; labels
 * Mermaid's text for them.
 */
export interface FlowGraph {
	direction: string;
	/**
	 * `fp`: a fingerprint of what the merge doesn't draw (styles, classes,
	 * links, tooltips, `@{}` data beyond shape and label): two that differ
	 * are a change the merge can't show (mergeFlow falls back).
	 */
	nodes: {
		id: string;
		text: string;
		shape: string;
		labelType: string;
		fp: string;
	}[];
	edges: {
		start: string;
		end: string;
		text: string;
		type: string;
		stroke: string;
		length: number;
		labelType: string;
		fp: string;
	}[];
	/** Innermost first, as Mermaid closes them; members are node or subgraph ids. */
	subgraphs: {
		id: string;
		title: string;
		members: string[];
		dir: string;
		labelType: string;
		fp: string;
	}[];
	/** The diagram's class definitions, as a fingerprint. */
	classDefs: string;
	/** Their names (the merged check: only crb's). */
	classNames: string[];
	/** The config its directives or front matter set (keys). */
	config: string[];
}

/** A source parsed: a flowchart, another type (named), or Mermaid's message. */
export type FrameParsed =
	| { flow: FlowGraph }
	| { other: string }
	| { error: string };

export interface FrameApi {
	render(id: string, source: string, config: FrameConfig): Promise<FrameDrawn>;
	parse(source: string, config: FrameConfig): Promise<FrameParsed>;
}
