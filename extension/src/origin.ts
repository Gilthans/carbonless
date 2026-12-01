/**
 * The question both connect pages ask, "Connect to crb at <origin>?", with
 * the origin in a chip of its own: it is what the reviewer must check
 * before Connect. The scheme and host fill separate spans (textContent
 * only: an origin is never markup), and `data-scheme` lets plain http read
 * differently from https (page.css).
 */

/** Static markup: no whitespace between the parts, so textContent reads as one sentence. */
export const QUESTION_HTML = `<p data-testid="question" class="question"><span class="lead">Connect to crb at </span><span class="target"><code data-testid="origin" class="origin"><span class="scheme"></span><span class="host"></span></code><span class="qmark">?</span></span></p>`;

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
