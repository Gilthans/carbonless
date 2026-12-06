/**
 * The service worker: registers the PR-page highlight, answers the toolbar
 * click, runs updates (the ↑ dot, the right-click item, Update from crb's
 * settings through bridge.html) and polls the connected crb for the PRs
 * waiting on the reviewer (the badge count, the marigold bloom on a rise).
 * It never reads the pages the reviewer visits: Chrome evaluates the
 * highlight rule itself, and a click gives only the clicked tab's URL
 * (activeTab).
 */
import { MSG, type UpdateOutcome } from "../../src/shared/extension";
import { type Note, showBadge } from "./badge";
import { clickTarget } from "./click";
import { type Dot, dotFor, iconImageData } from "./iconDraw";
import {
	BLOOM_MS,
	BLOOM_SWAP_AT,
	type BloomFrame,
	bloomFrame,
} from "./marigold";
import { MENU_ID, showMenu } from "./menu";
import { PR_RULE_ID, prRules } from "./rules";
import {
	getCrb,
	getIconKeys,
	getTurn,
	getUpdateState,
	type IconKeys,
	setIconKeys,
	setPrevious,
	setTurn,
	setWaiting,
} from "./storage";
import { fetchTurn, nextTurn, type TurnState } from "./turn";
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
 * What was last drawn on the toolbar icon and given to the PR rule (see
 * paintIcon). Kept in chrome.storage.session too, so a worker that wakes
 * for the minute alarm doesn't redraw or re-register what is already
 * there; only plain (no bloom) keys are kept, and a bloom clears them.
 */
let keys: IconKeys | null = null;
const loadKeys = async (): Promise<IconKeys> => (keys ??= await getIconKeys());
const saveKeys = async (): Promise<void> => {
	if (!bloom && keys) await setIconKeys(keys);
};

/**
 * Replaces the highlight rule: removes it by its id, then adds it with the
 * lit drawing (`dot` and `frame` on it), so running it again leaves one
 * rule. A failure is logged; the icon then just stays unlit, and the next
 * paint tries again.
 */
async function registerRules(
	dot: Dot,
	frame: BloomFrame | null,
	key: string,
): Promise<void> {
	try {
		const rules = prRules(await iconImageData("lit", dot, frame));
		const events = chrome.declarativeContent.onPageChanged;
		await settle((done) => events.removeRules([PR_RULE_ID], done));
		await settle((done) => events.addRules(rules, done));
		(await loadKeys()).rule = key;
		await saveKeys();
	} catch (error) {
		console.error("crb: couldn't register the PR-page rule", error);
	}
}

/** The bloom frame on show (and its index), while a rise plays. */
let bloom: { i: number; frame: BloomFrame } | null = null;

/**
 * Draws the icon (the dot, the bloom frame) onto the default icon and,
 * when it differs from what the PR rule holds, re-registers the rule so PR
 * tabs show the same. A failure is logged and doesn't stop the badge.
 */
async function paintIcon(dot: Dot): Promise<void> {
	const key = JSON.stringify([dot, bloom?.i ?? null]);
	const frame = bloom?.frame ?? null;
	const held = await loadKeys();
	if (key !== held.drawn) {
		try {
			const imageData = await iconImageData("default", dot, frame);
			await chrome.action.setIcon({ imageData });
			held.drawn = key;
			await saveKeys();
		} catch (error) {
			console.error("crb: couldn't draw the icon", error);
		}
	}
	if (key !== held.rule) await registerRules(dot, frame, key);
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

/** The turn count's state on show; null until first needed (a fresh worker). */
let turn: TurnState | null = null;

/** What a fresh worker shows before its fetch: the kept answer, else loading. */
async function initialTurn(): Promise<TurnState> {
	if (!(await getCrb())) return { kind: "none" };
	const kept = await getTurn();
	return kept ? { kind: "ok", answer: kept.answer } : { kind: "loading" };
}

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
function refreshUi(iconOnly = false): Promise<void> {
	ui = ui
		.then(async () => {
			let { waiting } = await getUpdateState();
			if (iconOnly) {
				await paintIcon(dotFor(waiting, note));
				return;
			}
			const current = chrome.runtime.getManifest().version;
			if (waiting && !isNewer(waiting, current)) {
				waiting = null;
				await setWaiting(null);
			}
			turn ??= await initialTurn();
			await Promise.all([
				showBadge(turn, waiting, note),
				showMenu(waiting, note),
			]);
			await paintIcon(dotFor(waiting, note));
		})
		.catch((error: unknown) => {
			console.error("crb: couldn't show the update state", error);
		});
	return ui;
}

const TURN_ALARM = "crb-turn";
/** Between the bloom's frames (about 13 of them over BLOOM_MS). */
const FRAME_MS = 50;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The rise's bloom: frames on the icon (the PR rule follows each, as fast
 * as Chrome takes the registrations: a slow one just stretches the run),
 * the badge's number swapping at BLOOM_SWAP_AT, then the plain icon.
 */
async function playBloom(to: TurnState, gen: number): Promise<void> {
	const frames = Math.round(BLOOM_MS / FRAME_MS);
	// A worker stopped mid-bloom repaints plainly on its next wake.
	keys = { drawn: "", rule: "" };
	await setIconKeys(keys);
	try {
		for (let i = 0; i < frames && gen === generation; i++) {
			const t = i / frames;
			bloom = { i, frame: bloomFrame(t) };
			const swap = t >= BLOOM_SWAP_AT && turn !== to;
			if (swap) turn = to;
			await refreshUi(!swap);
			await sleep(FRAME_MS);
		}
	} finally {
		bloom = null;
		if (gen === generation) turn = to;
		await refreshUi();
	}
}

/** Bumped when the connection changes: an answer for the old one is dropped. */
let generation = 0;

async function pollTurn(): Promise<void> {
	const gen = generation;
	const crb = await getCrb();
	if (!crb) {
		turn = { kind: "none" };
		await setTurn(null);
		await refreshUi();
		return;
	}
	const got = await fetchTurn(crb);
	if (gen !== generation) return;
	const { state, store, pop } = nextTurn(await getTurn(), got);
	if (gen !== generation) return;
	await setTurn(store);
	if (pop) await playBloom(state, gen);
	else {
		turn = state;
		await refreshUi();
	}
}

let polling: Promise<void> | null = null;
let again = false;
/**
 * Fetches crb's count and shows it. One at a time; a call while one runs
 * (an alarm, a poke, a connection change) can't trust that fetch to be
 * newer than what prompted it, so it asks for one more poll after the
 * current ends (any number of calls collapse into one) and resolves with
 * it. Resolves when the badge is set (after a rise's bloom, when one plays).
 */
function refreshTurn(): Promise<void> {
	if (polling !== null) {
		again = true;
		return polling;
	}
	polling = (async () => {
		try {
			do {
				again = false;
				await pollTurn();
			} while (again);
		} catch (error) {
			console.error("crb: couldn't read your turn", error);
		} finally {
			polling = null;
		}
	})();
	return polling;
}

/** Alarm and fetch for the connection as it stands: none when not connected. */
async function syncTurn(): Promise<void> {
	if (await getCrb())
		await chrome.alarms.create(TURN_ALARM, { periodInMinutes: 1 });
	else await chrome.alarms.clear(TURN_ALARM);
	await refreshTurn();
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
	void setWaiting(version).then(() => refreshUi());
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

const isRequest = (m: unknown, type: string) =>
	typeof m === "object" &&
	m !== null &&
	(m as { ns?: unknown }).ns === MSG &&
	(m as { type?: unknown }).type === type;

chrome.runtime.onInstalled.addListener((details) => {
	void onInstalled(details);
	void syncTurn();
});
chrome.runtime.onStartup.addListener(() => {
	void refreshUi();
	void syncTurn();
});

chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name === TURN_ALARM) void refreshTurn();
});

// Connect or disconnect: what was counted for another crb is dropped.
chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== "local" || !("crb" in changes)) return;
	generation++;
	turn = null;
	void setTurn(null).then(() => syncTurn());
});

chrome.action.onClicked.addListener((tab) => {
	void onClick(tab);
});

chrome.contextMenus.onClicked.addListener((info) => {
	if (info.menuItemId === MENU_ID) void updateFromMenu();
});

// bridge.html relays Update and Home's turn-changed poke from the connected
// crb (it has checked the origin); only the extension's own pages reach
// onMessage. The poke carries nothing: the worker always fetches.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (sender.id !== chrome.runtime.id) return;
	if (isRequest(message, "update")) {
		void update().then(sendResponse);
		return true;
	}
	if (isRequest(message, "turn-changed")) {
		void refreshTurn();
		sendResponse(true);
		return true;
	}
	return false;
});

exposeForTests({ click: onClick, turnTick: refreshTurn });
