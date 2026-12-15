import { PAGE_BUILD_HEADER } from "../shared/pageBuild";

/**
 * A page of an older build than its server's (CAR-544): a tab left open
 * across an update, or a server restarted on a new build. Its code may
 * misread the new server's answers (the owner, 2026-12-15, after rc.20
 * dropped a row field: every Home row read "Closed, nothing to review
 * here. Open on GitHub"). Every API answer names the page build its
 * server serves (PAGE_BUILD_HEADER); one that isn't this page's is never
 * read: a read answers STALE_PAGE_STATUS instead (fetchJson throws it as
 * a StalePageError, api.ts, which no other handler reads as a refusal or
 * a stale snapshot), and the page reloads (UpdateToast; once what is
 * unsaved is saved). A write's answer still reaches its caller: the write
 * is done, and a failure would invite a second one.
 *
 * A page reloaded for a server build that still isn't its own (one the
 * server didn't serve it, say) gives up: that build's answers are read as
 * they come, as before this guard, never refused for good.
 */

/** What a read from another build answers instead: a status nothing else uses. */
export const STALE_PAGE_STATUS = 412;
export const STALE_PAGE_CODE = "page-stale";
const STALE_PAGE_MESSAGE = "carbonless was updated: reload this page";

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

/** The server build this tab last reloaded for (sessionStorage). */
const RELOADED = "crb:stale-reload";

/** The server build this tab reloaded for; null: none, or unreadable. */
function reloadedFor(): string | null {
	try {
		return window.sessionStorage.getItem(RELOADED);
	} catch {
		return null;
	}
}

/**
 * Reloads the page for server build `server`, once: its answers are read
 * after. False when it can't mark it (storage blocked): it doesn't reload,
 * since the reloaded page couldn't tell it already had; the caller offers
 * Reload instead.
 */
export function reloadFor(server: string): boolean {
	try {
		window.sessionStorage.setItem(RELOADED, server);
	} catch {
		return false;
	}
	window.location.reload();
	return true;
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

/**
 * `inner` holding back a read answered by a server of a build other than
 * `own`, unless the page already reloaded for that build (`reloaded`).
 */
export function staleGuardFetch(
	inner: typeof fetch,
	own: string | null,
	reloaded: () => string | null = reloadedFor,
): typeof fetch {
	return async (input, init) => {
		const response = await inner(input, init);
		if (own === null) return response;
		const server = response.headers.get(PAGE_BUILD_HEADER);
		if (server === null || server === own || server === reloaded()) {
			return response;
		}
		markStale(server);
		const method = methodOf(input, init);
		if (method !== "GET" && method !== "HEAD") return response;
		if (PASSED.test(pathOf(input))) return response;
		void response.body?.cancel().catch(() => {});
		return new Response(
			JSON.stringify({ error: STALE_PAGE_MESSAGE, code: STALE_PAGE_CODE }),
			{
				status: STALE_PAGE_STATUS,
				headers: { "content-type": "application/json" },
			},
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
