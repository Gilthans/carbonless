/**
 * connect.html: crb's Global settings opens it (`window.open`, no key in
 * the URL), waits for `connect-ready`, then posts `{type:"connect", key}`.
 * The page asks "Connect to crb at <host>?" with the host of the sender's
 * `event.origin` (never a value in the message), and saves only on the
 * reviewer's click. It refuses to run in a frame (no overlaying it to trick
 * the click), listens to its opener only, and takes only the first
 * connect, so the question can't be swapped under the reviewer's cursor.
 */
import { MSG } from "../../src/shared/extension";
import { isKey, setCrb } from "./storage";

export type ConnectWindow = Pick<
	Window,
	"top" | "opener" | "close" | "addEventListener"
>;

const isWebOrigin = (origin: string) => /^https?:\/\/[^/]+$/.test(origin);

/** Renders the page into `root` and wires it to `win`'s opener. */
export function mountConnect(
	root: HTMLElement,
	win: ConnectWindow = window,
): void {
	if (win.top !== win) {
		root.innerHTML = `<p data-testid="framed" role="alert">✗ Open from crb ▸ Settings</p>`;
		return;
	}
	const opener = win.opener as Window | null;
	if (!opener) {
		root.innerHTML = `<h1>carbonless</h1><p data-testid="no-opener">Open crb ▸ Settings ▸ Connect</p>`;
		return;
	}
	root.innerHTML = `
		<h1>carbonless</h1>
		<p data-testid="waiting" aria-busy="true"><span class="spinner" role="progressbar" aria-label="Waiting for crb"></span></p>
		<p data-testid="refused" role="alert" hidden>✗ Not a crb address</p>
		<div data-testid="confirm" class="confirm" hidden>
			<span data-testid="question"></span>
			<button data-testid="connect" type="button">Connect</button>
			<button data-testid="cancel" type="button">Cancel</button>
		</div>
		<p data-testid="error" role="alert" hidden></p>
		<p data-testid="done" role="status" hidden>✓ Connected</p>`;
	const el = (id: string) =>
		root.querySelector(`[data-testid=${id}]`) as HTMLElement;
	const waiting = el("waiting");
	const confirm = el("confirm");
	const error = el("error");
	let asked: { origin: string; key: string | null } | null = null;
	let answered = false;

	win.addEventListener("message", (event: MessageEvent) => {
		if (asked || answered || event.source !== opener) return;
		const data = event.data as Record<string, unknown> | null;
		if (typeof data !== "object" || data === null) return;
		if (data.ns !== MSG || data.type !== "connect") return;
		const key = data.key;
		if (key !== null && !isKey(key)) return;
		waiting.hidden = true;
		waiting.removeAttribute("aria-busy");
		if (!isWebOrigin(event.origin)) {
			answered = true;
			el("refused").hidden = false;
			return;
		}
		asked = { origin: event.origin, key };
		el("question").textContent =
			`Connect to crb at ${new URL(event.origin).host}?`;
		confirm.hidden = false;
	});

	el("connect").addEventListener("click", () => {
		const crb = asked;
		if (!crb || answered) return;
		answered = true;
		void setCrb(crb).then(
			() => {
				confirm.hidden = true;
				el("done").hidden = false;
				opener.postMessage({ ns: MSG, type: "connected" }, crb.origin);
				win.close();
			},
			(e: unknown) => {
				answered = false;
				error.hidden = false;
				error.textContent = `✗ Not saved: ${e instanceof Error ? e.message : String(e)}`;
			},
		);
	});
	el("cancel").addEventListener("click", () => {
		const crb = asked;
		if (!crb || answered) return;
		answered = true;
		confirm.hidden = true;
		opener.postMessage({ ns: MSG, type: "connect-cancelled" }, crb.origin);
		win.close();
	});

	// Nothing secret in it: crb answers with the key only to this window.
	opener.postMessage({ ns: MSG, type: "connect-ready" }, "*");
}

const root =
	typeof document !== "undefined" && document.getElementById("connect");
if (root) mountConnect(root);
