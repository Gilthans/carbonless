/**
 * connect.html: crb's Global settings opens it (`window.open`, no key in
 * the URL), waits for `connect-ready`, then posts `{type:"connect", key}`.
 * The page asks "Connect to crb at <origin>?" with the sender's
 * `event.origin` (never a value in the message), and saves only on the
 * reviewer's click. It refuses to run in a frame (no overlaying it to trick
 * the click), listens to its opener only, and takes only the first
 * connect, so the question can't be swapped under the reviewer's cursor.
 *
 * Any page may open it (it is web-accessible), sized and placed under the
 * cursor, and post `connect` at once: a "double-click here" would land the
 * second click on Connect. So Connect stays disabled until the page has
 * been visible and focused for ARM_MS, and that wait restarts on every
 * focus or visibility gain.
 */
import { MSG } from "../../src/shared/extension";
import { QUESTION_HTML, showOrigin } from "./origin";
import { isKey, setCrb } from "./storage";

export type ConnectWindow = Pick<
	Window,
	"top" | "opener" | "close" | "addEventListener"
> & {
	document: Pick<Document, "hasFocus" | "visibilityState" | "addEventListener">;
};

/** How long the page must be visible and focused before Connect works. */
export const ARM_MS = 600;
/** How long to wait for crb's connect before saying it didn't come. */
export const NO_ANSWER_MS = 15_000;

const isWebOrigin = (origin: string) => /^https?:\/\/[^/]+$/.test(origin);

/** Renders the page into `root` and wires it to `win`'s opener. */
export function mountConnect(
	root: HTMLElement,
	win: ConnectWindow = window,
): void {
	if (win.top !== win) {
		root.innerHTML = `<p data-testid="framed" class="notice bad" role="alert">✗ Open from crb ▸ Settings</p>`;
		return;
	}
	const opener = win.opener as Window | null;
	if (!opener) {
		root.innerHTML = `<p data-testid="no-opener" class="hint">Open crb ▸ Settings ▸ Connect</p>`;
		return;
	}
	root.innerHTML = `
		<p data-testid="waiting" class="waiting" aria-busy="true"><span class="spinner" role="progressbar" aria-label="Waiting for crb"></span></p>
		<p data-testid="no-answer" class="notice bad" role="alert" hidden>✗ No answer from crb</p>
		<p data-testid="refused" class="notice bad" role="alert" hidden>✗ Not a crb address</p>
		<div data-testid="confirm" class="confirm" hidden>
			${QUESTION_HTML}
			<div class="actions">
				<button data-testid="connect" class="primary" type="button" disabled>Connect</button>
				<button data-testid="cancel" class="secondary" type="button">Cancel</button>
			</div>
		</div>
		<p data-testid="error" class="notice bad" role="alert" hidden></p>
		<p data-testid="done" class="notice ok" role="status" hidden>✓ Connected</p>`;
	const el = (id: string) =>
		root.querySelector(`[data-testid=${id}]`) as HTMLElement;
	const waiting = el("waiting");
	const confirm = el("confirm");
	const error = el("error");
	const connect = el("connect") as HTMLButtonElement;
	const doc = win.document;
	let asked: { origin: string; key: string | null } | null = null;
	let answered = false;

	// The click guard: Connect works only after ARM_MS visible and focused.
	let armTimer: ReturnType<typeof setTimeout> | undefined;
	const disarm = () => {
		clearTimeout(armTimer);
		armTimer = undefined;
		connect.disabled = true;
	};
	const rearm = () => {
		disarm();
		if (!asked || doc.visibilityState !== "visible" || !doc.hasFocus()) return;
		armTimer = setTimeout(() => {
			connect.disabled = false;
		}, ARM_MS);
	};
	win.addEventListener("focus", rearm);
	win.addEventListener("blur", disarm);
	doc.addEventListener("visibilitychange", rearm);

	const noAnswer = setTimeout(() => {
		waiting.hidden = true;
		waiting.removeAttribute("aria-busy");
		el("no-answer").hidden = false;
	}, NO_ANSWER_MS);

	win.addEventListener("message", (event: MessageEvent) => {
		if (asked || answered || event.source !== opener) return;
		const data = event.data as Record<string, unknown> | null;
		if (typeof data !== "object" || data === null) return;
		if (data.ns !== MSG || data.type !== "connect") return;
		const key = data.key;
		if (key !== null && !isKey(key)) return;
		clearTimeout(noAnswer);
		waiting.hidden = true;
		waiting.removeAttribute("aria-busy");
		el("no-answer").hidden = true;
		if (!isWebOrigin(event.origin)) {
			answered = true;
			el("refused").hidden = false;
			return;
		}
		asked = { origin: event.origin, key };
		// The whole origin: http and https read differently.
		showOrigin(root, event.origin);
		confirm.hidden = false;
		rearm();
	});

	connect.addEventListener("click", () => {
		const crb = asked;
		if (!crb || answered || connect.disabled) return;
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
