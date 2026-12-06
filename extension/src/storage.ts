import type { TurnAnswer } from "../../src/shared/extension";
import { isAnswer } from "./turn";

/**
 * What the extension keeps in `chrome.storage.local` (the plan's "Shared
 * interfaces"): the connected crb, a downloaded update Chrome hasn't
 * installed, and the version before the last update.
 */
export interface Crb {
	/** crb's origin, as the reviewer's browser reaches it. */
	origin: string;
	/** crb's access key; null when crb runs without one (loopback). */
	key: string | null;
}

/** The whole of `chrome.storage.local`. @public */
export interface StoredState {
	crb: Crb | undefined;
	waiting: string | null;
	previous: string | null;
}

/** A key as it can ride in `?key=`: visible ASCII, no spaces. */
const KEY_RE = /^[\x21-\x7e]{1,1024}$/;

/** A crb access key as the extension accepts one (pasted or sent). */
export const isKey = (value: unknown): value is string =>
	typeof value === "string" && KEY_RE.test(value);

function isCrb(value: unknown): value is Crb {
	if (typeof value !== "object" || value === null) return false;
	const { origin, key } = value as Record<string, unknown>;
	if (typeof origin !== "string" || !/^https?:\/\//.test(origin)) return false;
	return key === null || (typeof key === "string" && key !== "");
}

const asVersion = (v: unknown) => (typeof v === "string" && v ? v : null);

/** A downloaded update Chrome hasn't installed, and the version before the last update. */
export async function getUpdateState(): Promise<{
	waiting: string | null;
	previous: string | null;
}> {
	const { waiting, previous } = await chrome.storage.local.get([
		"waiting",
		"previous",
	]);
	return { waiting: asVersion(waiting), previous: asVersion(previous) };
}

export async function setWaiting(waiting: string | null): Promise<void> {
	await chrome.storage.local.set({ waiting });
}

export async function setPrevious(previous: string | null): Promise<void> {
	await chrome.storage.local.set({ previous });
}

/** The connected crb, or undefined when none is (or what's stored is bad). */
export async function getCrb(): Promise<Crb | undefined> {
	const { crb } = await chrome.storage.local.get("crb");
	return isCrb(crb) ? { origin: crb.origin, key: crb.key } : undefined;
}

/** Connects to `crb`, replacing any earlier connection. */
export async function setCrb(crb: Crb): Promise<void> {
	await chrome.storage.local.set({ crb: { origin: crb.origin, key: crb.key } });
}

/** The last answer the turn count kept, and whether the latest outcome was good. */
export interface StoredTurn {
	answer: TurnAnswer;
	/** The last outcome was an ok answer (a pending one leaves it as it was). */
	good: boolean;
}

const isStoredTurn = (v: unknown): v is StoredTurn => {
	if (typeof v !== "object" || v === null) return false;
	const { answer, good } = v as Record<string, unknown>;
	return typeof good === "boolean" && isAnswer(answer);
};

/** The kept turn answer, from `chrome.storage.session` (gone with the browser session). */
export async function getTurn(): Promise<StoredTurn | null> {
	const { turn } = await chrome.storage.session.get("turn");
	return isStoredTurn(turn) ? turn : null;
}

export async function setTurn(turn: StoredTurn | null): Promise<void> {
	if (turn) await chrome.storage.session.set({ turn });
	else await chrome.storage.session.remove("turn");
}

/** What the toolbar icon and the PR rule were last drawn as (worker.ts paintIcon). */
export interface IconKeys {
	drawn: string;
	rule: string;
}

/** The icon keys kept in `chrome.storage.session`; empty when none (a new browser session). */
export async function getIconKeys(): Promise<IconKeys> {
	const { iconKeys } = await chrome.storage.session.get("iconKeys");
	const k = iconKeys as Partial<IconKeys> | undefined;
	return {
		drawn: typeof k?.drawn === "string" ? k.drawn : "",
		rule: typeof k?.rule === "string" ? k.rule : "",
	};
}

export async function setIconKeys(iconKeys: IconKeys): Promise<void> {
	await chrome.storage.session.set({ iconKeys });
}
