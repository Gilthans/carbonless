// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MSG } from "../../src/shared/extension";
import { type ConnectWindow, mountConnect } from "./connect";
import { fakeChrome } from "./testing/fakeChrome";

const CRB = "https://box.example:4747";

let fake: ReturnType<typeof fakeChrome>;
let root: HTMLElement;

/** A stand-in for the page's window: its opener, frame and messages. */
function fakeWindow({ framed = false, opener = true } = {}) {
	const listeners: ((e: MessageEvent) => void)[] = [];
	const openerWin = { postMessage: vi.fn() };
	const win = {
		opener: opener ? openerWin : null,
		close: vi.fn(),
		addEventListener: (type: string, fn: (e: MessageEvent) => void) => {
			if (type === "message") listeners.push(fn);
		},
		/** A message to the page, from `source` at `origin`. */
		receive(data: unknown, origin: string, source: unknown = openerWin) {
			for (const fn of listeners)
				fn({ data, origin, source } as unknown as MessageEvent);
		},
	} as unknown as ConnectWindow & {
		receive: (data: unknown, origin: string, source?: unknown) => void;
	};
	(win as { top: unknown }).top = framed ? {} : win;
	return { win, openerWin };
}

const el = (id: string) =>
	root.querySelector(`[data-testid=${id}]`) as HTMLElement;
const visible = (id: string) => {
	const node = root.querySelector(`[data-testid=${id}]`) as HTMLElement | null;
	return node !== null && !node.hidden;
};
const connectMsg = (key: string | null) => ({ ns: MSG, type: "connect", key });

beforeEach(() => {
	fake = fakeChrome();
	vi.stubGlobal("chrome", fake);
	root = document.createElement("main");
	document.body.replaceChildren(root);
});
afterEach(() => {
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

	it("ignores a connect from any window but its opener (RF5)", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB, { postMessage: vi.fn() });
		win.receive(connectMsg("K"), CRB, null);
		expect(visible("confirm")).toBe(false);
		expect(fake.store).toEqual({});
	});

	it("asks with the host of the sender's origin, and saves nothing before the click (RF5)", async () => {
		const { win, openerWin } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB);
		expect(visible("confirm")).toBe(true);
		expect(el("question").textContent).toBe(
			"Connect to crb at box.example:4747?",
		);
		await Promise.resolve();
		expect(fake.store).toEqual({});
		expect(openerWin.postMessage).toHaveBeenCalledTimes(1); // connect-ready only
		expect(win.close).not.toHaveBeenCalled();
	});

	it("on Connect saves {origin, key}, tells the opener and closes", async () => {
		const { win, openerWin } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K/+="), CRB);
		el("connect").click();
		await vi.waitFor(() => expect(win.close).toHaveBeenCalled());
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
		win.receive(connectMsg(null), "http://127.0.0.1:4747");
		el("connect").click();
		await vi.waitFor(() => expect(win.close).toHaveBeenCalled());
		expect(fake.store.crb).toEqual({
			origin: "http://127.0.0.1:4747",
			key: null,
		});
	});

	it("takes only the first connect: a later one can't swap the question (RF5)", async () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), CRB);
		win.receive(connectMsg("EVIL"), "https://evil.example");
		expect(el("question").textContent).toBe(
			"Connect to crb at box.example:4747?",
		);
		el("connect").click();
		await vi.waitFor(() => expect(win.close).toHaveBeenCalled());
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
		el("cancel").click();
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
		win.receive(connectMsg("K"), CRB);
		fake.failNextSet = "quota";
		el("connect").click();
		await vi.waitFor(() => expect(visible("error")).toBe(true));
		expect(el("error").textContent).toContain("quota");
		expect(win.close).not.toHaveBeenCalled();
		expect(openerWin.postMessage).toHaveBeenCalledTimes(1);
	});

	it("shows the host as text, never as markup", () => {
		const { win } = fakeWindow();
		mountConnect(root, win);
		win.receive(connectMsg("K"), "https://xn--80ak6aa92e.com");
		expect(el("question").children).toHaveLength(0);
	});
});
