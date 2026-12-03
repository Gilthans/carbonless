/**
 * The service worker: registers the PR-page highlight, answers the toolbar
 * click, and runs updates (the ↑ badge, the right-click item, Update from
 * crb's settings through bridge.html). It never reads the pages the
 * reviewer visits: Chrome evaluates the highlight rule itself, and a click
 * gives only the clicked tab's URL (activeTab).
 */
import { MSG, type UpdateOutcome } from "../../src/shared/extension";
import { type Note, showBadge } from "./badge";
import { clickTarget } from "./click";
import { litImageData } from "./iconDraw";
import { MENU_ID, showMenu } from "./menu";
import { PR_RULE_ID, prRules } from "./rules";
import { getCrb, getUpdateState, setPrevious, setWaiting } from "./storage";
import type { TurnState } from "./turn";
import { availableWaiters, runUpdate } from "./updateFlow";
import { exposeForTests, updates } from "./updates";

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

/** a > b, for dotted versions ("1.10.0" > "1.9.2"). */
function isNewer(a: string, b: string): boolean {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d) return d > 0;
	}
	return false;
}

/** Until polling is wired (CAR-413 Task 5): no badge, the plain title. */
const NO_TURN: TurnState = { kind: "none" };

/** How long the menu check's outcome (✓ / !) stays on the badge. */
const NOTE_MS = 4000;
/** The menu check's note: `…` while it runs, then its outcome for NOTE_MS. */
let note: Note | null = null;
let noteTimer: ReturnType<typeof setTimeout> | undefined;
let ui: Promise<void> = Promise.resolve();

/**
 * Brings the badge and the right-click item in line with storage and the
 * note, dropping a waiting version that is no longer newer than this one
 * (Chrome installed it). Runs one at a time, each reading the state when
 * its turn comes, so racing events (startup, an update arriving) never
 * leave a stale label.
 */
function refreshUi(): Promise<void> {
	ui = ui
		.then(async () => {
			let { waiting } = await getUpdateState();
			const current = chrome.runtime.getManifest().version;
			if (waiting && !isNewer(waiting, current)) {
				waiting = null;
				await setWaiting(null);
			}
			await Promise.all([
				showBadge(NO_TURN, waiting, note),
				showMenu(waiting, note),
			]);
		})
		.catch((error: unknown) => {
			console.error("crb: couldn't show the update state", error);
		});
	return ui;
}

function setNote(next: Note | null): void {
	clearTimeout(noteTimer);
	note = next;
	void refreshUi();
	if (next && next !== "checking")
		noteTimer = setTimeout(() => setNote(null), NOTE_MS);
}

async function onInstalled({
	reason,
	previousVersion,
}: chrome.runtime.InstalledDetails): Promise<void> {
	if (reason === "update") {
		// A reload of the same version (unpacked, or no download) keeps the
		// last real update's previous, so crb's what's new survives it.
		const current = chrome.runtime.getManifest().version;
		if (previousVersion && previousVersion !== current)
			await setPrevious(previousVersion);
		await setWaiting(null);
	}
	await refreshUi();
}

const arrivals = availableWaiters();
updates.onAvailable((version) => {
	arrivals.notify(version);
	void setWaiting(version).then(refreshUi);
});

/**
 * After "reloading", how long later calls share that run: past the
 * reload's delay (updateFlow.ts), by when Chrome has ended this worker.
 * (The e2e build's reload() only counts, so the worker lives on.)
 */
const RELOAD_SETTLE_MS = 1000;
let running: Promise<UpdateOutcome> | null = null;
/**
 * Update now; two at once (menu and settings) share one run, and an Update
 * just after "reloading" gets that run too, so reload happens once.
 */
function update(): Promise<UpdateOutcome> {
	running ??= runUpdate(updates, {
		waiting: async () => (await getUpdateState()).waiting,
		nextAvailable: () => arrivals.next(),
	}).then((outcome) => {
		if (outcome !== "reloading") running = null;
		else
			setTimeout(() => {
				running = null;
			}, RELOAD_SETTLE_MS);
		return outcome;
	});
	return running;
}

/** The right-click item: Update now with feedback on the badge. */
async function updateFromMenu(): Promise<void> {
	setNote("checking");
	const outcome = await update();
	setNote(
		outcome === "up_to_date" || outcome === "throttled" || outcome === "error"
			? outcome
			: null,
	);
}

const isUpdateRequest = (m: unknown) =>
	typeof m === "object" &&
	m !== null &&
	(m as { ns?: unknown }).ns === MSG &&
	(m as { type?: unknown }).type === "update";

chrome.runtime.onInstalled.addListener((details) => {
	void registerRules();
	void onInstalled(details);
});
chrome.runtime.onStartup.addListener(() => {
	void registerRules();
	void refreshUi();
});

chrome.action.onClicked.addListener((tab) => {
	void onClick(tab);
});

chrome.contextMenus.onClicked.addListener((info) => {
	if (info.menuItemId === MENU_ID) void updateFromMenu();
});

// bridge.html relays Update from the connected crb (it has checked the
// origin); only the extension's own pages reach onMessage.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (sender.id !== chrome.runtime.id || !isUpdateRequest(message)) return;
	void update().then(sendResponse);
	return true;
});

exposeForTests({ click: onClick });
