/// <reference types="chrome" />
/**
 * The e2e harness for the Chrome extension (CAR-370): crb's own fixtures
 * (e2e/fixtures.ts: the shared crb serve, the fake gh, the leak checks),
 * with `context` swapped for a persistent Chromium context that loads the
 * extension's test build (`extension/dist-test`, `pnpm build:extension
 * --mode test`; scripts/e2e.mjs builds it). Playwright's bundled Chromium
 * in its new headless mode: branded Chrome 137+ ignores --load-extension,
 * the old headless shell runs no extensions.
 *
 * Playwright can't click the toolbar icon, open its menu or read its
 * icon, so a test drives the worker's handlers through `ext.worker()`
 * (the test build's `__crbTestClick` and `__crbTestUpdates`) and reads
 * the extension's storage, badge and rules there.
 */
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page, Worker } from "@playwright/test";
import { test as base, expect } from "../../e2e/fixtures";
import { EXTENSION_ID } from "../../src/shared/extension";

export { expect };

/** The e2e build: the store build's code with the test hooks swapped in. */
const DIST_TEST = fileURLToPath(new URL("../dist-test", import.meta.url));

/** The extension's version, as its manifest carries it. */
export const VERSION = (
	JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	) as { version: string }
).version;

export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

/**
 * Which build a test loads:
 *  - "test": dist-test as built;
 *  - "rf3-probe": a copy of it that may run a script on github.com
 *    (`host_permissions`), so a test can watch Chrome's own
 *    declarativeContent matching (ext-link.spec.ts): Chrome doesn't tell an
 *    extension which icon a tab shows, nor `action.isEnabled` a
 *    declarative ShowAction, but a RequestContentScript action on the
 *    same conditions runs a script the page can see. Never the build a
 *    user gets: the real one has no host permissions.
 */
export type ExtensionBuild = "test" | "rf3-probe";

/** What the rf3-probe build's scripts set on the page's `<html>`. */
export const PROBE_LIT = "crbProbeLit";
export const PROBE_SEEN = "crbProbeSeen";

/** The extension's `chrome.storage.local`, as its storage.ts keeps it. */
interface Stored {
	crb?: { origin: string; key: string | null };
	waiting?: string | null;
	previous?: string | null;
}

/** The test build's update hooks (src/updates.test-impl.ts). */
type TestUpdates = {
	next(result: "update_available" | "no_update" | "throttled" | "error"): void;
	available(version: string): void;
	reloads: number;
	checks: number;
};

declare global {
	// The test build's hooks on the worker's globalThis.
	var __crbTestUpdates: TestUpdates | undefined;
	var __crbTestClick: ((tab: chrome.tabs.Tab) => Promise<void>) | undefined;
}

export interface Ext {
	/** The extension's service worker, as it runs now (it may have restarted). */
	worker(): Promise<Worker>;
	/** Runs `fn(arg)` in the worker. */
	run<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
	/** The extension's storage. */
	stored(): Promise<Stored>;
	/** Connects the extension to `origin` with `key`, as connect.html would. */
	connectTo(origin: string, key: string | null): Promise<void>;
	/** Writes `values` into the extension's storage. */
	store(values: Stored): Promise<void>;
	/**
	 * The toolbar click on the active tab, showing `url` (activeTab hands
	 * the worker that tab's URL): the tab the extension opens, and the URL
	 * it opened it at (before any redirect, or crb dropping `?key=`).
	 */
	click(url: string | undefined): Promise<{ page: Page; openedAt: string }>;
	/** The update hooks' counters. */
	counts(): Promise<{ reloads: number; checks: number }>;
}

/** A copy of dist-test with the rf3-probe additions (see ExtensionBuild). */
function probeBuild(dir: string): string {
	const out = join(dir, "rf3-probe");
	cpSync(DIST_TEST, out, { recursive: true });
	const manifestPath = join(out, "manifest.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	manifest.host_permissions = ["https://github.com/*"];
	writeFileSync(manifestPath, JSON.stringify(manifest, null, "\t"));
	const mark = (name: string) =>
		`document.documentElement.dataset.${name} = "1";\n`;
	writeFileSync(join(out, "probe-lit.js"), mark(PROBE_LIT));
	writeFileSync(join(out, "probe-seen.js"), mark(PROBE_SEEN));
	return out;
}

/** What a test's browser may load unrouted: crb (loopback) and the extension. */
const LOCAL =
	/^(http:\/\/(127\.0\.0\.1|localhost)[:/]|chrome-extension:|chrome:|about:|data:|blob:)/;

/** The extension's worker in `context`, waiting for it when it isn't up yet. */
async function extensionWorker(context: BrowserContext): Promise<Worker> {
	const ours = (w: Worker) => w.url().startsWith(`${EXTENSION_ORIGIN}/`);
	const running = context.serviceWorkers().find(ours);
	if (running) return running;
	return context.waitForEvent("serviceworker", { predicate: ours });
}

export const test = base.extend<{
	/** Which build the test's Chromium loads (ExtensionBuild). */
	extensionBuild: ExtensionBuild;
	ext: Ext;
}>({
	extensionBuild: ["test", { option: true }],

	// A persistent context per test: a fresh profile, so each test's
	// extension starts newly installed (its onInstalled, empty storage).
	// The profile and the probe build live in the test's workdir, which the
	// harness removes after the context closes, however the test ends.
	context: async ({ playwright, extensionBuild, viewport, workdir }, use) => {
		if (!existsSync(join(DIST_TEST, "manifest.json"))) {
			throw new Error(
				`${DIST_TEST} is missing: pnpm build:extension --mode test (pnpm test:e2e builds it)`,
			);
		}
		const dir = mkdtempSync(join(workdir, "extension-"));
		const extension =
			extensionBuild === "rf3-probe" ? probeBuild(dir) : DIST_TEST;
		const context = await playwright.chromium.launchPersistentContext(
			join(dir, "profile"),
			{
				channel: "chromium",
				headless: true,
				viewport,
				args: [
					`--disable-extensions-except=${extension}`,
					`--load-extension=${extension}`,
				],
			},
		);
		try {
			// Nothing reaches the network: a test routes the pages it opens
			// (GitHub stand-ins, a hostile site) over this; crb is on loopback.
			await context.route(
				(url) => !LOCAL.test(url.href),
				(route) => route.abort("blockedbyclient"),
			);
			await use(context);
		} finally {
			await context.close();
		}
	},

	ext: async ({ context }, use) => {
		const worker = () => extensionWorker(context);
		const run: Ext["run"] = async <R, A>(
			fn: (arg: A) => R | Promise<R>,
			arg: A,
		) => {
			const w = await worker();
			return w.evaluate<R, A>(fn as never, arg);
		};
		const ext: Ext = {
			worker,
			run,
			stored: () =>
				run(() => chrome.storage.local.get(null) as Promise<Stored>, null),
			store: (values) =>
				run((v) => chrome.storage.local.set(v), values as Stored),
			connectTo: (origin, key) =>
				run((crb) => chrome.storage.local.set({ crb }), { origin, key }),
			click: async (url) => {
				const opened = context.waitForEvent("page");
				await run(async (u) => {
					const click = globalThis.__crbTestClick;
					if (!click) throw new Error("not the test build");
					// The clicked tab, as the click hands it over: its URL
					// only through activeTab (no `tabs` permission).
					const [tab] = await chrome.tabs.query({ active: true });
					if (!tab) throw new Error("no active tab");
					await click({ ...tab, url: u ?? undefined });
				}, url ?? null);
				const page = await opened;
				// The document's navigation as it was asked for: later history
				// edits (crb's redirect to the review, dropping ?key=) keep it.
				const openedAt = () =>
					page
						.evaluate(
							() => performance.getEntriesByType("navigation")[0]?.name ?? null,
						)
						.catch(() => null); // mid-navigation: ask again
				await expect.poll(openedAt).not.toBeNull();
				return { page, openedAt: (await openedAt()) ?? "" };
			},
			counts: () =>
				run(() => {
					const u = globalThis.__crbTestUpdates;
					if (!u) throw new Error("not the test build");
					return { reloads: u.reloads, checks: u.checks };
				}, null),
		};
		await use(ext);
	},
});

/**
 * Watches every document `page` loads from now on for an element with
 * `testId`, from its first node: the returned check says whether one was
 * ever there (a state shown for a moment, while settings still asked,
 * counts too).
 */
export async function watchEverShown(
	page: Page,
	testId: string,
): Promise<() => Promise<boolean>> {
	await page.addInitScript((id) => {
		const w = window as unknown as { __crbEverShown?: boolean };
		w.__crbEverShown = false;
		const look = () => {
			if (document.querySelector(`[data-testid="${id}"]`))
				w.__crbEverShown = true;
		};
		new MutationObserver(look).observe(document, {
			subtree: true,
			childList: true,
		});
	}, testId);
	return () =>
		page.evaluate(
			() =>
				(window as unknown as { __crbEverShown?: boolean }).__crbEverShown ===
				true,
		);
}

/** The section on crb's Global settings (`/settings`). */
export const extensionSection = (page: Page) =>
	page.getByTestId("settings-browser extension");
