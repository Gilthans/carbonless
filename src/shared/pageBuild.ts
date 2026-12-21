/**
 * Which build of the web page a server serves (CAR-544): every API answer
 * carries it in this header, so a page of another build (a tab left open
 * across an update or a restart on a new build) knows its code may misread
 * the answers, and reloads instead (src/web/stalePage.ts).
 */
export const PAGE_BUILD_HEADER = "x-crb-page";

/**
 * A built page's entry script (`/assets/index-<hash>.js`, its content hash
 * standing for the whole build) from its HTML; null for a page that isn't
 * built (the dev server's, a test's).
 */
export function pageEntryOf(html: string): string | null {
	for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
		if (!/\btype="module"/i.test(tag)) continue;
		const src = /\bsrc="(\/assets\/[^"]+)"/i.exec(tag)?.[1];
		if (src) return src;
	}
	return null;
}
