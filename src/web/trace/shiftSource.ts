/*
 * What moved in a layout shift, for its span (`browser.layout_shift`'s
 * `source`, CAR-600): the moved node's tag and the nearest test id at or
 * above it, e.g. `div in files-loading`. Never content: no text, no
 * aria-label (both can carry a path, a title or a login), and a test id
 * only in its fixed part: one that is built from data (`avatar-<login>`)
 * keeps its prefix alone (DATA_IDS, kept complete by shiftSource.test.ts).
 */

/**
 * The test ids built from data that may be personal (a login) or long:
 * their `<prefix>-…` part only is kept. Every dynamic test id in src/web is
 * either here or in SAFE_DYNAMIC_IDS (shiftSource.test.ts checks).
 */
export const DATA_IDS = ["avatar", "next-disabled", "next"] as const;

/** At most this many characters of a test id. */
const MAX_ID = 40;
/** A test id kept as it is: the app's own shape. */
const ID_SHAPE = /^[a-z][a-z0-9-]*$/;

/** A test id as a span may carry it; null when it isn't the app's shape. */
export function safeTestId(id: string | null): string | null {
	if (!id) return null;
	for (const prefix of DATA_IDS) {
		if (id.startsWith(`${prefix}-`)) return `${prefix}-*`;
	}
	if (!ID_SHAPE.test(id)) return null;
	return id.length > MAX_ID ? id.slice(0, MAX_ID) : id;
}

/** The short name of a moved node: its tag, and the test id it is in. */
export function shiftSource(node: Node | null | undefined): string {
	if (!node) return "?";
	const el =
		node.nodeType === 1 ? (node as Element) : (node.parentElement ?? null);
	if (!el) return node.nodeName.toLowerCase().slice(0, MAX_ID);
	const tag = el.tagName.toLowerCase().slice(0, 20);
	const own = safeTestId(el.getAttribute("data-testid"));
	if (own) return `${tag}[${own}]`;
	const near = el.parentElement?.closest("[data-testid]") ?? null;
	const nearId = near ? safeTestId(near.getAttribute("data-testid")) : null;
	if (nearId) return `${tag} in ${nearId}`;
	// No test id above it: the nearest landmark's tag (main, header…).
	const landmark = el.parentElement?.closest("main,header,nav,footer,aside");
	return landmark ? `${tag} in ${landmark.tagName.toLowerCase()}` : tag;
}

/**
 * The shift's main source: the one that moved farthest (the browser lists
 * up to five), named by shiftSource.
 */
export function mainShiftSource(
	sources:
		| readonly {
				node?: Node | null;
				previousRect: DOMRectReadOnly;
				currentRect: DOMRectReadOnly;
		  }[]
		| undefined,
): string | undefined {
	if (!sources?.length) return undefined;
	let best = sources[0];
	let far = -1;
	for (const s of sources) {
		const d =
			Math.abs(s.currentRect.y - s.previousRect.y) +
			Math.abs(s.currentRect.x - s.previousRect.x);
		if (d > far) {
			far = d;
			best = s;
		}
	}
	return shiftSource(best?.node);
}
