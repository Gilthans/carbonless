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

function isCrb(value: unknown): value is Crb {
	if (typeof value !== "object" || value === null) return false;
	const { origin, key } = value as Record<string, unknown>;
	if (typeof origin !== "string" || !/^https?:\/\//.test(origin)) return false;
	return key === null || (typeof key === "string" && key !== "");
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
