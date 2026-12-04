/** What Mermaid's frame (frame.ts) offers the page (mermaidFrame.ts). */

/** The config the page sets Mermaid up with (drawMermaid.ts). */
export type FrameConfig = Record<string, unknown>;

/** A diagram's SVG text, or Mermaid's message. */
export type FrameDrawn = { svg: string } | { error: string };

export interface FrameApi {
	render(id: string, source: string, config: FrameConfig): Promise<FrameDrawn>;
}
