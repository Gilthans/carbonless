import type { BrowserContext, Frame, Page, Request } from "@playwright/test";

/**
 * How long a shared test's teardown waits for its pages' writes to crb to
 * end before the reset (CAR-562): a test may end on a click whose save is
 * still on its way, and on a stalled runner the reset's own settle window
 * (RESET_SETTLE_MS) can pass before it lands, which reads as a leak.
 */
export const WRITES_SETTLE_MS = 10_000;

/** A page's write to crb: any non-GET request under /api/. */
function isWrite(request: Request): boolean {
	const method = request.method();
	if (method === "GET" || method === "HEAD") return false;
	try {
		return new URL(request.url()).pathname.startsWith("/api/");
	} catch {
		return false;
	}
}

/** The frame a request came from, or null (a service worker's). */
function frameOf(request: Request): Frame | null {
	try {
		return request.frame();
	} catch {
		return null;
	}
}

export interface OpenWrites {
	/** The writes still open, as `METHOD /path`. */
	list: () => string[];
	/**
	 * Resolves once no write is open (at once when none is), or after
	 * `ms`: true when they all ended. Polls every 20 ms.
	 */
	settled: (ms: number) => Promise<boolean>;
}

/**
 * Tracks `context`'s writes to crb from now on: each is open from its
 * request until it finishes or fails, its frame loads a new document (a
 * reload: the new one never gets the answer, and Playwright may report
 * neither end) or its page closes.
 */
export function trackWrites(context: BrowserContext): OpenWrites {
	const open = new Set<Request>();
	const done = (request: Request) => {
		open.delete(request);
	};
	const dropWhere = (gone: (frame: Frame) => boolean) => {
		for (const request of open) {
			const frame = frameOf(request);
			if (frame && gone(frame)) done(request);
		}
	};
	const watch = (page: Page) =>
		page.once("close", () => dropWhere((frame) => frame.page() === page));
	for (const page of context.pages()) watch(page);
	context.on("page", watch);
	context.on("request", (request) => {
		// A new document (not a same-document pushState, which sends no
		// request): the old one's writes go with it.
		if (request.isNavigationRequest()) {
			const navigating = frameOf(request);
			if (navigating) dropWhere((frame) => frame === navigating);
		}
		if (isWrite(request)) open.add(request);
	});
	context.on("requestfinished", done);
	context.on("requestfailed", done);
	return {
		list: () =>
			[...open].map(
				(r) => `${r.method()} ${new URL(r.url()).pathname} (still open)`,
			),
		settled: async (ms) => {
			const until = Date.now() + ms;
			while (open.size > 0 && Date.now() < until) {
				await new Promise((r) => setTimeout(r, 20));
			}
			return open.size === 0;
		},
	};
}
