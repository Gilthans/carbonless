import type { FrameApi } from "./frameApi";

/** The frame's page (src/web/mermaid-frame.html, a build input of its own). */
const FRAME_PAGE = "/mermaid-frame.html";

let opening: Promise<FrameApi> | undefined;

/**
 * Mermaid's frame (frame.ts), opened on the first diagram: a hidden
 * same-origin iframe whose page lets it load only crb's own scripts and
 * styles, so nothing a diagram's CSS names is fetched while Mermaid lays
 * it out. Its page is read and set as `srcdoc`: the frame shares the
 * page's origin (its scripts are crb's, its CSP its own) without a route
 * of its own. A failure rejects, and the next call tries again.
 */
export function mermaidFrame(): Promise<FrameApi> {
	opening ??= open().catch((error: unknown) => {
		opening = undefined;
		throw error;
	});
	return opening;
}

async function open(): Promise<FrameApi> {
	const response = await fetch(FRAME_PAGE);
	if (!response.ok)
		throw new Error(`The diagram page answered ${response.status}`);
	const html = await response.text();
	const frame = document.createElement("iframe");
	frame.setAttribute("aria-hidden", "true");
	frame.setAttribute("data-mermaid-frame", "");
	frame.tabIndex = -1;
	// Laid out (Mermaid measures text), never seen or reached.
	frame.style.cssText =
		"position:fixed;left:-10000px;top:0;width:1200px;height:900px;border:0;visibility:hidden;pointer-events:none";
	const loaded = new Promise<void>((resolve) =>
		frame.addEventListener("load", () => resolve(), { once: true }),
	);
	frame.srcdoc = html;
	document.body.append(frame);
	await loaded;
	const api = (frame.contentWindow as unknown as { crbMermaid?: FrameApi })
		?.crbMermaid;
	if (!api) {
		frame.remove();
		throw new Error("The diagram renderer didn't load");
	}
	return api;
}
