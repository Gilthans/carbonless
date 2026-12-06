import {
	type BridgeReply,
	type BridgeRequest,
	EXTENSION_ID,
	MSG,
} from "../../shared/extension";
import { browserKind } from "./browserKind";

/** The extension's pages' origin: every message to or from it is checked against it. */
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

/**
 * How long an ask waits by default: Chrome may have to start the
 * extension (its first page since Chrome started, on a loaded machine).
 */
const STATUS_TIMEOUT_MS = 4000;

/**
 * Asks the extension through its `bridge.html`, in a hidden frame mounted
 * for this one request: posts `req` once the frame loads, resolves on the
 * frame's reply carrying `req.id`, or null after `timeoutMs` (no extension:
 * Chrome blocks the frame). The frame is removed either way, so an open
 * extension page never holds off Chrome's idle install.
 */
export function askExtension(
	req: BridgeRequest,
	opts: { timeoutMs: number } = { timeoutMs: STATUS_TIMEOUT_MS },
): Promise<BridgeReply | null> {
	return new Promise((resolve) => {
		const frame = document.createElement("iframe");
		frame.hidden = true;
		frame.setAttribute("aria-hidden", "true");
		frame.tabIndex = -1;
		frame.dataset.crbExtBridge = "";
		frame.src = `${EXTENSION_ORIGIN}/bridge.html`;
		const done = (reply: BridgeReply | null) => {
			window.removeEventListener("message", onMessage);
			clearTimeout(timer);
			frame.remove();
			resolve(reply);
		};
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== EXTENSION_ORIGIN) return;
			if (event.source !== frame.contentWindow || !frame.contentWindow) return;
			const data = event.data as Partial<BridgeReply> | null;
			if (
				typeof data !== "object" ||
				data === null ||
				data.ns !== MSG ||
				data.id !== req.id ||
				data.type !== req.type
			) {
				return;
			}
			done(data as BridgeReply);
		};
		const timer = setTimeout(() => done(null), opts.timeoutMs);
		window.addEventListener("message", onMessage);
		frame.addEventListener("load", () => {
			frame.contentWindow?.postMessage(req, EXTENSION_ORIGIN);
		});
		document.body.append(frame);
	});
}

/** A poke waits this long for the extension: none installed never answers. */
const POKE_TIMEOUT_MS = 1500;

let pokeSeq = 0;
let pokeOut = false;
let pokeAgain = false;

/**
 * Tells the extension that Home's turn set changed, so its badge fetches
 * now instead of at its next poll. Quiet with no extension (a short
 * timeout, no throw, nothing logged). One frame at a time: a poke made
 * while one is out is folded into a single trailing poke.
 */
export async function pokeExtension(): Promise<void> {
	// Only Chrome can have the extension: elsewhere the frame would be an
	// unknown-scheme URL (console errors, maybe a protocol prompt).
	if (browserKind() !== "chrome") return;
	if (pokeOut) {
		pokeAgain = true;
		return;
	}
	pokeOut = true;
	try {
		await askExtension(
			{ ns: MSG, type: "turn-changed", id: `poke-${++pokeSeq}` },
			{ timeoutMs: POKE_TIMEOUT_MS },
		);
	} catch {
		// A poke is best effort.
	} finally {
		pokeOut = false;
	}
	if (pokeAgain) {
		pokeAgain = false;
		await pokeExtension();
	}
}
