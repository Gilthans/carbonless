/**
 * The question both connect pages ask: "Connect to crb at" over the
 * origin in a chip of its own, the thing the reviewer must check before
 * Connect. The chip keeps the origin on one line and scrolls inside itself
 * when it is too long (focusable, so keys scroll it too). The scheme and host fill separate spans (textContent
 * only: an origin is never markup), and `data-scheme` lets plain http read
 * differently from https (page.css).
 */

/** Static markup: textContent reads "Connect to crb at <origin>". */
export const QUESTION_HTML = `<p data-testid="question" class="question"><span class="lead">Connect to crb at </span><code data-testid="origin" class="origin" tabindex="0"><span class="scheme"></span><span class="host"></span></code></p>`;

/** Fills a QUESTION_HTML block under `root` with `origin`. */
export function showOrigin(root: ParentNode, origin: string): void {
	const chip = root.querySelector("[data-testid=origin]") as HTMLElement;
	const parts = /^(https?:\/\/)(.*)$/.exec(origin);
	(chip.querySelector(".scheme") as HTMLElement).textContent = parts?.[1] ?? "";
	(chip.querySelector(".host") as HTMLElement).textContent =
		parts?.[2] ?? origin;
	chip.dataset.scheme = origin.startsWith("http://") ? "http" : "https";
	chip.title = origin;
}
