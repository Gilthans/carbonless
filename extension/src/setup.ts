/**
 * setup.html, the "not connected" page (and the options page): points the
 * reviewer at crb's Global settings, and takes a pasted crb link instead,
 * saved only after the same question connect.html asks.
 */
import { QUESTION_HTML, showOrigin } from "./origin";
import { type Crb, isKey, setCrb } from "./storage";

/** GitHub itself (a PR's own link pasted by mistake) is never a crb. */
const isGitHub = (host: string) =>
	host === "github.com" || host.endsWith(".github.com");

/** The pasted text as a URL, or null. */
function toUrl(text: string): URL | null {
	try {
		return new URL(text.trim());
	} catch {
		return null;
	}
}

/**
 * The crb a pasted link (`crb <pr>` prints `https://host:port/r/…?key=…`)
 * points at: its origin and key. Null for anything else: other schemes
 * (`javascript:`, `file:`, …), relative paths, credentials in the URL, an
 * empty or malformed key, GitHub's own pages.
 */
export function parsePastedLink(text: string): Crb | null {
	const u = toUrl(text);
	if (!u) return null;
	if (u.protocol !== "http:" && u.protocol !== "https:") return null;
	if (!u.hostname || u.username || u.password) return null;
	if (isGitHub(u.hostname)) return null;
	const key = u.searchParams.get("key");
	if (key !== null && !isKey(key)) return null;
	return { origin: u.origin, key };
}

/** Renders the page into `root` and wires it. */
export function mountSetup(root: HTMLElement): void {
	root.innerHTML = `
		<p class="hint">Open crb ▸ Settings ▸ Connect</p>
		<p class="or">or paste a crb link</p>
		<input data-testid="paste" type="url" aria-label="crb link" placeholder="https://…?key=…" autocomplete="off" spellcheck="false">
		<p data-testid="error" class="notice bad" role="alert" hidden></p>
		<div data-testid="confirm" class="confirm" hidden>
			${QUESTION_HTML}
			<div class="actions">
				<button data-testid="connect" class="primary" type="button">Connect</button>
				<button data-testid="cancel" class="secondary" type="button">Cancel</button>
			</div>
		</div>
		<p data-testid="done" class="notice ok" role="status" hidden>✓ Connected</p>`;
	const el = <T extends HTMLElement>(id: string) =>
		root.querySelector(`[data-testid=${id}]`) as T;
	const input = el<HTMLInputElement>("paste");
	const error = el("error");
	const confirm = el("confirm");
	const done = el("done");
	let pending: Crb | null = null;
	const showError = (text: string | null) => {
		error.hidden = text === null;
		error.textContent = text ?? "";
	};

	input.addEventListener("input", () => {
		const text = input.value.trim();
		pending = text ? parsePastedLink(text) : null;
		const host = toUrl(text)?.hostname ?? "";
		showError(
			!text || pending
				? null
				: isGitHub(host)
					? "✗ That's GitHub: paste crb's link"
					: "✗ Not a crb link",
		);
		confirm.hidden = pending === null;
		done.hidden = true;
		if (pending) {
			// The whole origin, as connect.html asks: http and https read differently.
			showOrigin(root, pending.origin);
		}
	});
	el("cancel").addEventListener("click", () => {
		pending = null;
		confirm.hidden = true;
		input.value = "";
	});
	el("connect").addEventListener("click", () => {
		const crb = pending;
		if (!crb) return;
		pending = null;
		void setCrb(crb).then(
			() => {
				confirm.hidden = true;
				input.value = "";
				done.hidden = false;
			},
			(e: unknown) => {
				confirm.hidden = true;
				showError(`✗ Not saved: ${e instanceof Error ? e.message : String(e)}`);
			},
		);
	});
}

const root =
	typeof document !== "undefined" && document.getElementById("setup");
if (root) mountSetup(root);
