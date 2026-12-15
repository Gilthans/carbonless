import { PAGE_BUILD_HEADER } from "../shared/pageBuild";

/**
 * A page of an older build than its server's (CAR-544): a tab left open
 * across an update, or a server restarted on a new build. Its code may
 * misread the new server's answers (the owner, 2026-12-15, after rc.20
 * dropped a row field: every Home row read "Closed, nothing to review
 * here. Open on GitHub"). Every API answer names the server's page build
 * (PAGE_BUILD_HEADER); one that isn't this page's is never read: a read
 * fails as StalePageError's 409 and the page reloads (UpdateToast, or
 * offers Reload while something is unsaved). A write's answer still
 * reaches its caller: the write is done, and a failure would invite a
 * second one.
 */

/** What a read from another build answers instead of its body. */
const STALE_PAGE_MESSAGE = "carbonless was updated: reload this page";
export const STALE_PAGE_CODE = "page-stale";

/**
 * Reads the update flow itself needs: never held back (their shapes don't
 * change; the toast reads them to say which version is back).
 */
const PASSED = /^\/api\/(version|update)(\/|\?|$)/;

/** This page's build: its entry script, as the server names its own (pageEntryOf). */
export function ownPageEntry(doc: Document = document): string | null {
	for (const script of doc.querySelectorAll('script[type="module"][src]')) {
		const src = script.getAttribute("src");
		if (src?.startsWith("/assets/")) return src;
	}
	return null;
}

let staleFor: string | null = null;
const listeners = new Set<(server: string) => void>();

/** The server build this page found it isn't; null while none. */
export const pageStale = (): string | null => staleFor;

/**
 * Runs `fn` with the server's build once the page finds it stale (at once
 * when already); returns its removal.
 */
export function onPageStale(fn: (server: string) => void): () => void {
	listeners.add(fn);
	if (staleFor !== null) fn(staleFor);
	return () => listeners.delete(fn);
}

function markStale(server: string) {
	if (staleFor === server) return;
	staleFor = server;
	for (const fn of listeners) fn(server);
}

/** Forgets it (tests). */
export function resetPageStale(): void {
	staleFor = null;
	listeners.clear();
}

const methodOf = (input: RequestInfo | URL, init?: RequestInit) =>
	(
		init?.method ??
		(typeof input === "object" && "method" in input ? input.method : "GET")
	).toUpperCase();

const pathOf = (input: RequestInfo | URL): string => {
	const url =
		typeof input === "string"
			? input
			: input instanceof URL
				? input.href
				: input.url;
	try {
		return new URL(url, "http://page").pathname;
	} catch {
		return url;
	}
};

/** `inner` holding back a read answered by a server of a build other than `own`. */
export function staleGuardFetch(
	inner: typeof fetch,
	own: string | null,
): typeof fetch {
	return async (input, init) => {
		const response = await inner(input, init);
		if (own === null) return response;
		const server = response.headers.get(PAGE_BUILD_HEADER);
		if (server === null || server === own) return response;
		markStale(server);
		const method = methodOf(input, init);
		if (method !== "GET" && method !== "HEAD") return response;
		if (PASSED.test(pathOf(input))) return response;
		void response.body?.cancel().catch(() => {});
		return new Response(
			JSON.stringify({ error: STALE_PAGE_MESSAGE, code: STALE_PAGE_CODE }),
			{ status: 409, headers: { "content-type": "application/json" } },
		);
	};
}

const INSTALLED = Symbol.for("crb.staleGuard");

/** Guards the page's fetch; a page that isn't built (dev, tests) is never stale. */
export function installStalePageGuard(): void {
	const w = window as unknown as { [INSTALLED]?: boolean };
	if (w[INSTALLED]) return;
	w[INSTALLED] = true;
	window.fetch = staleGuardFetch(window.fetch.bind(window), ownPageEntry());
}
