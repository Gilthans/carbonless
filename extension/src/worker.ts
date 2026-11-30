/**
 * The service worker: registers the PR-page highlight and answers the
 * toolbar click. It never reads the pages the reviewer visits: Chrome
 * evaluates the highlight rule itself, and a click gives only the clicked
 * tab's URL (activeTab).
 */
import { clickTarget } from "./click";
import { litImageData } from "./icons";
import { PR_RULE_ID, prRules } from "./rules";
import { getCrb } from "./storage";

/** Settles a declarativeContent call by its callback and lastError. */
function settle(call: (done: () => void) => void): Promise<void> {
	return new Promise((resolve, reject) =>
		call(() => {
			const error = chrome.runtime.lastError;
			if (error) reject(new Error(error.message ?? String(error)));
			else resolve();
		}),
	);
}

/**
 * Replaces the highlight rule: removes it by its id, then adds it, so
 * running it again (install, update, every browser start) leaves one rule.
 * A failure is logged; the icon then just stays unlit.
 */
async function registerRules(): Promise<void> {
	try {
		const rules = prRules(await litImageData());
		const events = chrome.declarativeContent.onPageChanged;
		await settle((done) => events.removeRules([PR_RULE_ID], done));
		await settle((done) => events.addRules(rules, done));
	} catch (error) {
		console.error("crb: couldn't register the PR-page rule", error);
	}
}

/** What a click on the icon does, for a tab. */
async function onClick(tab: chrome.tabs.Tab): Promise<void> {
	const target = clickTarget(tab.url, await getCrb());
	const url =
		target.kind === "open" ? target.url : chrome.runtime.getURL("setup.html");
	await chrome.tabs.create({ url, index: tab.index + 1 });
}

chrome.runtime.onInstalled.addListener(() => {
	void registerRules();
});
chrome.runtime.onStartup.addListener(() => {
	void registerRules();
});

chrome.action.onClicked.addListener((tab) => {
	void onClick(tab);
});
