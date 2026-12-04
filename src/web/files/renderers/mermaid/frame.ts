import mermaid from "mermaid";
import type { FrameApi, FrameConfig, FrameDrawn } from "./frameApi";

/**
 * Mermaid in its frame (mermaid-frame.html, CAR-436): Mermaid lays a
 * diagram out in this document, whose policy lets it load nothing, so a
 * diagram's CSS can't fetch anything while it is measured. The page asks
 * through `window.crbMermaid` (mermaidFrame.ts) and gets the SVG's text.
 */

/** Mermaid's message, trimmed: shown as text, never as markup. */
export function messageOf(error: unknown): string {
	const raw =
		error !== null && typeof error === "object" && "message" in error
			? String((error as { message: unknown }).message)
			: typeof error === "string"
				? error
				: "";
	const text = raw.trim();
	if (!text) return "Mermaid couldn't draw this diagram";
	return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

let configured = false;

/**
 * `source` drawn with id `id`: the SVG Mermaid serialized, or its message.
 * Mermaid's scratch nodes are removed whatever happens: a failed draw (a
 * classDef that breaks its style rules) can leave them in the body.
 */
async function render(
	id: string,
	source: string,
	config: FrameConfig,
): Promise<FrameDrawn> {
	if (!configured) {
		mermaid.initialize(config);
		configured = true;
	}
	try {
		const { svg } = await mermaid.render(id, source);
		return { svg };
	} catch (error) {
		return { error: messageOf(error) };
	} finally {
		for (const el of document.querySelectorAll(
			`[id="d${id}"], [id="${id}"], [id="i${id}"]`,
		)) {
			el.remove();
		}
	}
}

const api: FrameApi = { render };
(window as unknown as { crbMermaid: FrameApi }).crbMermaid = api;
