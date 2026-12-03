/**
 * What crb and the Chrome extension (`extension/`, CAR-370) both know: the
 * extension's fixed ID, its store listing, and the messages between crb's
 * Global settings and the extension's `connect.html` / `bridge.html`
 * (`docs/superpowers/specs/2026-11-30-chrome-extension-design.md`). The
 * extension imports this file by a relative path; keep it free of Node and
 * DOM-only APIs (Web Crypto and TextEncoder are in both).
 */

/**
 * The ID Chrome gives the extension: from the public key in
 * `extension/manifest.base.json` (the store adopts it from the private key
 * the owner uploads first). Changing it drops every connection.
 */
export const EXTENSION_ID = "cmndaljfbmhloffgjkfpkdefilifejpo";

/**
 * The Chrome Web Store listing (by the fixed ID). Global settings' Install
 * links it from day one; it answers once the owner's listing is public.
 * @public
 */
export const STORE_URL = `https://chromewebstore.google.com/detail/${EXTENSION_ID}`;

/** Every message carries `ns: MSG`. @public */
export const MSG = "crb-ext";

/** connect.html <-> crb settings (the opener). @public */
export type ConnectMsg =
	| { ns: "crb-ext"; type: "connect-ready" }
	| { ns: "crb-ext"; type: "connect"; key: string | null }
	| { ns: "crb-ext"; type: "connected" }
	| { ns: "crb-ext"; type: "connect-cancelled" };

/** bridge.html (iframe) <-> crb settings. @public */
export type BridgeRequest =
	| { ns: "crb-ext"; type: "status"; id: string }
	| { ns: "crb-ext"; type: "update"; id: string }
	/** Home's counts changed: the extension fetches at once (no numbers ride). */
	| { ns: "crb-ext"; type: "turn-changed"; id: string };

/** What bridge.html reports to crb settings. @public */
export interface ExtensionStatus {
	version: string;
	/** The stored crb origin is the asking page's `event.origin`. */
	connectedOrigin: boolean;
	/**
	 * `keyDigest(stored key)`; null when no key is stored, or when asked
	 * from an origin other than the connected one.
	 */
	keyDigest: string | null;
	/** A downloaded update Chrome hasn't installed yet. */
	waiting: string | null;
	/** The version before the last update (runtime.onInstalled). */
	previous: string | null;
}

/** @public */
export type UpdateOutcome =
	| "reloading"
	| "up_to_date"
	| "throttled"
	| "refused"
	| "error";

/** @public */
export type BridgeReply =
	| { ns: "crb-ext"; type: "status"; id: string; status: ExtensionStatus }
	| { ns: "crb-ext"; type: "update"; id: string; outcome: UpdateOutcome }
	| { ns: "crb-ext"; type: "turn-changed"; id: string; ok: boolean };

/**
 * The first 16 hex digits of sha256(key): lets settings tell whether the
 * extension holds this crb's current key without either side showing it.
 */
export async function keyDigest(key: string): Promise<string> {
	const bytes = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
	);
	let hex = "";
	for (const b of bytes.subarray(0, 8)) hex += b.toString(16).padStart(2, "0");
	return hex;
}

/** GET route the extension polls for the PRs waiting on the reviewer. @public */
export const TURN_PATH = "/api/extension/turn";

/**
 * crb's answer at `TURN_PATH`: Home's "Your turn" rows (not snoozed), split
 * by author. Always answers at once from what crb has: `pending` while a
 * view repo has no first answer, `failed` repos left out of the counts, `asOf`
 * the oldest counted read (ISO), `gh` "unreadable" when crb can't read GitHub.
 * @public
 */
export interface TurnAnswer {
	mine: number;
	others: number;
	pending: boolean;
	asOf: string | null;
	failed: number;
	gh: "ok" | "unreadable";
}
