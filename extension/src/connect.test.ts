// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MSG } from "../../src/shared/extension";
import {
	ARM_MS,
	type ConnectWindow,
	mountConnect,
	NO_ANSWER_MS,
} from "./connect";
import { fakeChrome } from "./testing/fakeChrome";

const CRB = "https://box.example:4747";

let fake: ReturnType<typeof fakeChrome>;
let root: HTMLElement;

type Listener = (e: { type: string }) => void;

/** A stand-in for the page's window: its opener, frame, focus and messages. */
function fakeWindow({ framed = false, opener = true, focused = true } = {}) {
	const on: Record<string, ((e: unknown) => void)[]> = {};
	const docOn: Record<string, Listener[]> = {};
	const openerWin = { postMessage: vi.fn() };
	const doc = {
		focused,
		visibilityState: "visible" as DocumentVisibilityState,
		hasFocus: () => doc.focused,
		addEventListener: (type: string, fn: Listener) => {
			docOn[type] ??= [];
			docOn[type].push(fn);
		},
	};
	const win = {
		opener: opener ? openerWin : null,
		document: doc,
		close: vi.fn(),
		addEventListener: (type: string, fn: (e: unknown) => void) => {
			on[type] ??= [];
			on[type].push(fn);
		},
		/** A message to the page, from `source` at `origin`. */
		receive(data: unknown, origin: string, source: unknown = openerWin) {
			for (const fn of on.message ?? []) fn({ data, origin, source });
		},
		focus() {
			doc.focused = true;
			for (const fn of on.focus ?? []) fn({ type: "focus" });
		},
		blur() {
			doc.focused = false;
			for (const fn of on.blur ?? []) fn({ type: "blur" });
		},
		visibility(state: DocumentVisibilityState) {
			doc.visibilityState = state;
			for (const fn of docOn.visibilitychange ?? [])
				fn({ type: "visibilitychange" });
		},
	};
	(win as unknown as { top: unknown }).top = framed ? {} : win;
	return { win: win as unknown as ConnectWindow & typeof win, openerWin };
}

const el = (id: string) =>
	root.querySelector(`[data-testid=${id}]`) as HTMLElement;
const button = (id: string) => el(id) as HTMLButtonElement;
const visible = (id: string) => {
	const node = root.querySelector(`[data-testid=${id}]`) as HTMLElement | null;
	return node !== null && !node.hidden;
};
const connectMsg = (key: string | null) => ({ ns: MSG, type: "connect", key });

/** Lets storage writes and their callbacks settle. */
async function flush() {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** Asks with `key` from `origin`, then waits out the click guard. */
async function ask(
	win: ReturnType<typeof fakeWindow>["win"],
	key: string | null = "K",
	origin = CRB,
) {
	win.receive(connectMsg(key), origin);
	await vi.advanceTimersByTimeAsync(ARM_MS);
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	fake = fakeChrome();
	vi.stubGlobal("chrome", fake);
	root = document.createElement("main");
	document.body.replaceChildren(root);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("connect.html", () => {
	it("refuses to run in a frame and never says it's ready (RF5)", () => {
		const { win, openerWin } = fakeWindow({ framed: true });
		mountConnect(root, win);
		expect(visible("framed")).toBe(true);
		expect(root.querySelector("[data-testid=connect]")).toBeNull();
		win.receive(connectMsg("K"), CRB);
		expect(openerWin.postMessage).not.toHaveBeenCalled();
		expect(root.querySelector("[data-testid=question]")).toBeNull();
	});

	it("says it's ready to its opener", () => {
		const { win, openerWin } = fakeWindow();
		mountConnect(root, win);
		expect(openerWin.postMessage).toHaveBeenCalledWith(
			{ ns: MSG, type: "connect-ready" },
			"*",
		);
		expect(visible("waiting")).toBe(true);
		expect(el("waiting").getAttribute("aria-busy")).toBe("true");
	});

	it("without an opener points at crb's settings", () => {
		const { win } = fakeWindow({ opener: false });
		mountConnect(root, win);
		expect(visible("no-opener")).toBe(true);
		expect(visible("waiting")).toBe(false);
	});

	it("says crb didn't answer when no connect comes", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		await vi.advanceTimersByTimeAsync(NO_ANSWER_MS - 1);
		expect(visible("waiting")).toBe(true);
		expect(visible("no-answer")).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(visible("waiting")).toBe(false);
		expect(el("waiting").hasAttribute("aria-busy")).toBe(false);
		expect(visible("no-answer")).toBe(true);
		expect(el("no-answer").textContent).toBe("✗ No answer from crb");
	});

	it("no answer is never shown once crb has asked", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB);
		await vi.advanceTimersByTimeAsync(NO_ANSWER_MS * 2);
		expect(visible("no-answer")).toBe(false);
		expect(visible("confirm")).toBe(true);
	});

	it("ignores a connect from any window but its opener (RF5)", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB, { postMessage: vi.fn() });
		win.receive(connectMsg("K"), CRB, null);
		expect(visible("confirm")).toBe(false);
		expect(fake.store).toEqual({});
	});

	it("asks with the sender's full origin, and saves nothing before the click (RF5)", async () => {
		const { win, openerWin } = fakeWindow();
		mountConnect(root, win);
		await ask(win);
		expect(visible("confirm")).toBe(true);
		expect(el("question").textContent).toBe(
			"Connect to crb at https://box.example:4747?",
		);
		await flush();
		expect(fake.store).toEqual({});
		expect(openerWin.postMessage).toHaveBeenCalledTimes(1); // connect-ready only
		expect(win.close).not.toHaveBeenCalled();
	});

	it("tells http from https in the question", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		await ask(win, "K", "http://box.example:4747");
		expect(el("question").textContent).toBe(
			"Connect to crb at http://box.example:4747?",
		);
	});

	it("on Connect saves {origin, key}, tells the opener and closes", async () => {
		const { win, openerWin } = fakeWindow();
		mountConnect(root, win);
		await ask(win, "K/+=");
		button("connect").click();
		await flush();
		expect(win.close).toHaveBeenCalled();
		expect(fake.store.crb).toEqual({ origin: CRB, key: "K/+=" });
		expect(openerWin.postMessage).toHaveBeenLastCalledWith(
			{ ns: MSG, type: "connected" },
			CRB,
		);
		expect(visible("done")).toBe(true);
	});

	it("connects a keyless crb with key null (RF1)", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		await ask(win, null, "http://127.0.0.1:4747");
		button("connect").click();
		await flush();
		expect(fake.store.crb).toEqual({
			origin: "http://127.0.0.1:4747",
			key: null,
		});
	});

	it("takes only the first connect: a later one can't swap the question (RF5)", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		await ask(win);
		win.receive(connectMsg("EVIL"), "https://evil.example");
		expect(el("question").textContent).toBe(
			"Connect to crb at https://box.example:4747?",
		);
		button("connect").click();
		await flush();
		expect(fake.store.crb).toEqual({ origin: CRB, key: "K" });
	});

	it.each([
		["chrome-extension://abcdefghijklmnop"],
		["null"],
		["file://"],
		["javascript:alert(1)"],
	])("refuses the origin %s", (origin) => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), origin);
		expect(visible("confirm")).toBe(false);
		expect(visible("refused")).toBe(true);
	});

	it.each([
		["a key with a space", "a b"],
		["an empty key", ""],
		["a number", 42],
		["an object", { k: 1 }],
	])("ignores %s", (_, key) => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive({ ns: MSG, type: "connect", key }, CRB);
		expect(visible("confirm")).toBe(false);
	});

	it("ignores other messages", () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive({ type: "connect", key: "K" }, CRB);
		win.receive("connect", CRB);
		win.receive({ ns: MSG, type: "status", id: "1" }, CRB);
		expect(visible("confirm")).toBe(false);
	});

	it("Cancel tells the opener, saves nothing and closes", async () => {
		const { win, openerWin } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB);
		button("cancel").click();
		expect(openerWin.postMessage).toHaveBeenLastCalledWith(
			{ ns: MSG, type: "connect-cancelled" },
			CRB,
		);
		expect(win.close).toHaveBeenCalled();
		expect(fake.store).toEqual({});
	});

	it("says so when the save fails, and stays open", async () => {
		const { win, openerWin } = fakeWindow();
		mountConnect(root, win);
		await ask(win);
		fake.failNextSet = "quota";
		button("connect").click();
		await flush();
		expect(visible("error")).toBe(true);
		expect(el("error").textContent).toContain("quota");
		expect(win.close).not.toHaveBeenCalled();
		expect(openerWin.postMessage).toHaveBeenCalledTimes(1);
	});

	it("shows the origin as text, never as markup", async () => {
		const origin = "https://a&lt;b&gt;.example";
		expect(new URL(origin).origin).toBe(origin); // a host the browser allows
		const { win } = fakeWindow();
		mountConnect(root, win);
		await ask(win, "K", origin);
		// Through innerHTML the entities would decode to "a<b>".
		expect(el("question").textContent).toBe(
			"Connect to crb at https://a&lt;b&gt;.example?",
		);
	});
});

describe("connect.html's click guard (a page can open it under the cursor)", () => {
	it("keeps Connect disabled for a moment after the question shows", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB);
		expect(button("connect").disabled).toBe(true);
		button("connect").click();
		await vi.advanceTimersByTimeAsync(ARM_MS - 1);
		expect(button("connect").disabled).toBe(true);
		button("connect").click();
		await flush();
		expect(fake.store).toEqual({});
		await vi.advanceTimersByTimeAsync(1);
		expect(button("connect").disabled).toBe(false);
		button("connect").click();
		await flush();
		expect(fake.store.crb).toEqual({ origin: CRB, key: "K" });
	});

	it("a click on a disabled Connect saves nothing even if it reaches the handler", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB);
		button("connect").dispatchEvent(new MouseEvent("click"));
		await flush();
		expect(fake.store).toEqual({});
	});

	it("doesn't arm until the page has focus", async () => {
		const { win } = fakeWindow({ focused: false });
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB);
		await vi.advanceTimersByTimeAsync(ARM_MS * 3);
		expect(button("connect").disabled).toBe(true);
		win.focus();
		await vi.advanceTimersByTimeAsync(ARM_MS - 1);
		expect(button("connect").disabled).toBe(true);
		await vi.advanceTimersByTimeAsync(1);
		expect(button("connect").disabled).toBe(false);
	});

	it("disarms on blur and waits again from the next focus", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		await ask(win);
		expect(button("connect").disabled).toBe(false);
		win.blur();
		expect(button("connect").disabled).toBe(true);
		win.focus();
		await vi.advanceTimersByTimeAsync(ARM_MS - 1);
		expect(button("connect").disabled).toBe(true);
		await vi.advanceTimersByTimeAsync(1);
		expect(button("connect").disabled).toBe(false);
	});

	it("restarts the wait on every focus, even while still waiting", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB);
		await vi.advanceTimersByTimeAsync(ARM_MS - 100);
		win.focus();
		await vi.advanceTimersByTimeAsync(ARM_MS - 1);
		expect(button("connect").disabled).toBe(true);
		await vi.advanceTimersByTimeAsync(1);
		expect(button("connect").disabled).toBe(false);
	});

	it("disarms while hidden and waits again once visible", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		await ask(win);
		win.visibility("hidden");
		expect(button("connect").disabled).toBe(true);
		await vi.advanceTimersByTimeAsync(ARM_MS * 2);
		expect(button("connect").disabled).toBe(true);
		win.visibility("visible");
		await vi.advanceTimersByTimeAsync(ARM_MS - 1);
		expect(button("connect").disabled).toBe(true);
		await vi.advanceTimersByTimeAsync(1);
		expect(button("connect").disabled).toBe(false);
	});
});
