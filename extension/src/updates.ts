/**
 * Chrome's update calls (updateFlow.ts's `Updates`). The e2e build
 * (`--mode test`, vite.config.ts) swaps this module for
 * updates.test-impl.ts, which the tests drive; keep the two exports alike.
 */
import type { CheckResult, Updates } from "./updateFlow";

export const updates: Updates = {
	async check() {
		const { status } = await chrome.runtime.requestUpdateCheck();
		return status as CheckResult;
	},
	onAvailable(cb) {
		chrome.runtime.onUpdateAvailable.addListener((details) =>
			cb(details.version),
		);
	},
	reload() {
		chrome.runtime.reload();
	},
};

/** What the worker hands the e2e build. */
export interface TestHooks {
	click: (tab: chrome.tabs.Tab) => Promise<void>;
	/** One poll of crb's turn; resolves once the badge is set. */
	turnTick: () => Promise<void>;
}

/** Exposes the worker's handlers to e2e: a no-op outside the test build. */
export function exposeForTests(_hooks: TestHooks): void {}
