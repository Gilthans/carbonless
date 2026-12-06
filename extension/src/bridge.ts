/**
 * bridge.html: a hidden iframe crb's Global settings mounts to ask the
 * extension's state and to press Update (`BridgeRequest` →
 * `BridgeReply`, src/shared/extension.ts). It answers only the page that
 * embeds it, at that page's origin:
 *   status  to anyone (harmless facts), the key's digest only to the
 *           connected crb;
 *   update  only from the connected crb's origin, relayed to the worker
 *           (which owns the update listener); anything else is refused
 *           without waking it;
 *   turn-changed  the same, to make the worker fetch the turn count at
 *           once. It carries no numbers (extra fields are dropped), so a
 *           page can't put a count on the badge.
 * Note: while this frame is open the extension isn't idle, so Chrome holds
 * back installing a downloaded update; crb removes the frame after each
 * reply.
 */
import {
	type BridgeReply,
	type BridgeRequest,
	type ExtensionStatus,
	keyDigest,
	MSG,
	type UpdateOutcome,
} from "../../src/shared/extension";
import { getCrb, getUpdateState } from "./storage";

export type BridgeWindow = Pick<Window, "parent" | "addEventListener">;

const OUTCOMES: readonly UpdateOutcome[] = [
	"reloading",
	"up_to_date",
	"throttled",
	"refused",
	"error",
];

function parseRequest(data: unknown): BridgeRequest | null {
	if (typeof data !== "object" || data === null) return null;
	const { ns, type, id } = data as Record<string, unknown>;
	if (
		ns !== MSG ||
		(type !== "status" && type !== "update" && type !== "turn-changed")
	)
		return null;
	if (typeof id !== "string" || id.length === 0 || id.length > 200) return null;
	return { ns: MSG, type, id };
}

async function status(origin: string): Promise<ExtensionStatus> {
	const crb = await getCrb();
	const { waiting, previous } = await getUpdateState();
	const connectedOrigin = crb?.origin === origin;
	return {
		version: chrome.runtime.getManifest().version,
		connectedOrigin,
		keyDigest: connectedOrigin && crb?.key ? await keyDigest(crb.key) : null,
		waiting,
		previous,
	};
}

async function update(origin: string): Promise<UpdateOutcome> {
	const crb = await getCrb();
	if (crb?.origin !== origin) return "refused";
	try {
		const outcome: unknown = await chrome.runtime.sendMessage({
			ns: MSG,
			type: "update",
		});
		return OUTCOMES.includes(outcome as UpdateOutcome)
			? (outcome as UpdateOutcome)
			: "error";
	} catch {
		return "error";
	}
}

/** Asks the worker to fetch the turn count; ok when it took the poke. */
async function turnChanged(origin: string): Promise<boolean> {
	const crb = await getCrb();
	if (crb?.origin !== origin) return false;
	try {
		const ok: unknown = await chrome.runtime.sendMessage({
			ns: MSG,
			type: "turn-changed",
		});
		return ok === true;
	} catch {
		return false;
	}
}

async function answer(
	req: BridgeRequest,
	origin: string,
): Promise<BridgeReply> {
	switch (req.type) {
		case "status":
			return {
				ns: MSG,
				type: "status",
				id: req.id,
				status: await status(origin),
			};
		case "update":
			return {
				ns: MSG,
				type: "update",
				id: req.id,
				outcome: await update(origin),
			};
		case "turn-changed":
			return {
				ns: MSG,
				type: "turn-changed",
				id: req.id,
				ok: await turnChanged(origin),
			};
	}
}

/** Starts answering the embedding page; nothing when not in a frame. */
export function mountBridge(win: BridgeWindow = window): void {
	const parent = win.parent;
	if (!parent || (parent as unknown) === win) return;
	win.addEventListener("message", (event: MessageEvent) => {
		if (event.source !== parent) return;
		// An opaque origin ("null") can't be answered by name.
		if (!/^https?:\/\//.test(event.origin)) return;
		const req = parseRequest(event.data);
		if (!req) return;
		const origin = event.origin;
		void answer(req, origin).then(
			(reply) => parent.postMessage(reply, origin),
			(error: unknown) => console.error("crb bridge:", error),
		);
	});
}

if (typeof document !== "undefined" && document.getElementById("bridge"))
	mountBridge();
