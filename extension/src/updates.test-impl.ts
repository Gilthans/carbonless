/**
 * The e2e build's stand-in for updates.ts (`--mode test` aliases it in,
 * vite.config.ts): the store can't be reached from a test, so Playwright
 * drives updates through `globalThis.__crbTestUpdates` on the worker:
 *   next(result)       what the next check() gives ("update_available",
 *                      "no_update", "throttled", or "error" to reject)
 *   available(version) fires onUpdateAvailable
 *   reloads, checks    how many reload() and check() calls were made
 * and clicks the toolbar icon through `globalThis.__crbTestClick(tab)`.
 * Neither exists in dist/ or dist-store/ (scripts/manifest.mjs checks).
 */

import type { CheckResult, Updates } from "./updateFlow";
import type { TestHooks } from "./updates";

const queue: (CheckResult | "error")[] = [];
const listeners: ((version: string) => void)[] = [];

const hooks = {
	reloads: 0,
	checks: 0,
	next(result: CheckResult | "error") {
		queue.push(result);
	},
	available(version: string) {
		for (const cb of listeners) cb(version);
	},
};

const g = globalThis as { __crbTestUpdates?: typeof hooks };
g.__crbTestUpdates = hooks;

export const updates: Updates = {
	async check() {
		hooks.checks++;
		const next = queue.shift() ?? "no_update";
		if (next === "error") throw new Error("test: the check failed");
		return next;
	},
	onAvailable(cb) {
		listeners.push(cb);
	},
	reload() {
		hooks.reloads++;
	},
};

export function exposeForTests({ click }: TestHooks): void {
	(globalThis as { __crbTestClick?: TestHooks["click"] }).__crbTestClick =
		click;
}
