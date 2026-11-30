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

/** Replaces the highlight rule (rules survive restarts, not reinstalls). */
async function registerRules(): Promise<void> {
	const imageData = await litImageData();
	const rules = prRules(imageData);
	await new Promise<void>((resolve) =>
		chrome.declarativeContent.onPageChanged.removeRules([PR_RULE_ID], () =>
			resolve(),
		),
	);
	await new Promise<void>((resolve) =>
		chrome.declarativeContent.onPageChanged.addRules(rules, () => resolve()),
	);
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

chrome.action.onClicked.addListener((tab) => {
	void onClick(tab);
});
