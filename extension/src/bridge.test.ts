// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyDigest, MSG } from "../../src/shared/extension";
import { type BridgeWindow, mountBridge } from "./bridge";
import { fakeChrome } from "./testing/fakeChrome";

const CRB = "https://box.example:4747";
const EVIL = "https://evil.example";

let fake: ReturnType<typeof fakeChrome>;

/** A stand-in for the frame's window and the page that embeds it. */
function framed() {
	const listeners: ((e: MessageEvent) => void)[] = [];
	const parent = { postMessage: vi.fn() };
	const win = {
		parent,
		addEventListener: (type: string, fn: (e: MessageEvent) => void) => {
			if (type === "message") listeners.push(fn);
		},
	} as unknown as BridgeWindow;
	const receive = (data: unknown, origin: string, source: unknown = parent) => {
		for (const fn of listeners)
			fn({ data, origin, source } as unknown as MessageEvent);
	};
	/** The replies the embedding page got, as [message, targetOrigin]. */
	const replies = () => parent.postMessage.mock.calls;
	return { win, parent, receive, replies };
}

const status = (id = "s1") => ({ ns: MSG, type: "status", id });
const update = (id = "u1") => ({ ns: MSG, type: "update", id });

function load(initial: Record<string, unknown> = {}) {
	fake = fakeChrome(initial);
	fake.version = "1.2.0";
	vi.stubGlobal("chrome", fake);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("bridge.html: status", () => {
	beforeEach(() =>
		load({
			crb: { origin: CRB, key: "K" },
			waiting: "1.3.0",
			previous: "1.1.0",
		}),
	);

	it("answers the connected crb with its version, digest and update state", async () => {
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(status("a"), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]).toEqual([
			{
				ns: MSG,
				type: "status",
				id: "a",
				status: {
					version: "1.2.0",
					connectedOrigin: true,
					keyDigest: await keyDigest("K"),
					waiting: "1.3.0",
					previous: "1.1.0",
				},
			},
			CRB,
		]);
	});

	it("answers any other origin too, as not connected and without the digest", async () => {
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(status("b"), EVIL);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		const [reply, target] = replies()[0] ?? [];
		expect(target).toBe(EVIL);
		expect(reply.status).toMatchObject({
			version: "1.2.0",
			connectedOrigin: false,
			keyDigest: null,
		});
	});

	it("ignores messages from anything but the embedding page", async () => {
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(status(), CRB, { postMessage: vi.fn() });
		receive(status(), CRB, null);
		receive(status(), "null");
		receive({ type: "status", id: "x" }, CRB);
		receive({ ns: MSG, type: "status" }, CRB);
		receive({ ns: MSG, type: "status", id: "x".repeat(201) }, CRB);
		receive({ ns: MSG, type: "reload", id: "x" }, CRB);
		// Then a good one: once it is answered, the others would have been.
		receive(status("last"), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]?.[0].id).toBe("last");
	});

	it("doesn't answer when opened as a page of its own", async () => {
		const listeners: ((e: MessageEvent) => void)[] = [];
		const win = {
			addEventListener: (_: string, fn: (e: MessageEvent) => void) =>
				listeners.push(fn),
			postMessage: vi.fn(),
		} as unknown as BridgeWindow & { postMessage: ReturnType<typeof vi.fn> };
		(win as { parent: unknown }).parent = win;
		// Nothing listens: a page of its own has no one to answer.
		mountBridge(win);
		expect(listeners).toEqual([]);
	});
});

describe("bridge.html: status without a key (RF1)", () => {
	it("gives keyDigest null for a keyless crb", async () => {
		load({ crb: { origin: CRB, key: null } });
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(status(), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]?.[0].status).toEqual({
			version: "1.2.0",
			connectedOrigin: true,
			keyDigest: null,
			waiting: null,
			previous: null,
		});
	});

	it("reads as not connected with nothing stored", async () => {
		load();
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(status(), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]?.[0].status).toMatchObject({
			connectedOrigin: false,
			keyDigest: null,
		});
	});
});

describe("bridge.html: update", () => {
	beforeEach(() => load({ crb: { origin: CRB, key: "K" } }));

	it("refuses update from an origin that isn't the connected crb, and never asks the worker (RF5)", async () => {
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(update("u"), EVIL);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]).toEqual([
			{ ns: MSG, type: "update", id: "u", outcome: "refused" },
			EVIL,
		]);
		expect(fake.calls.filter(([n]) => n === "runtime.sendMessage")).toEqual([]);
	});

	it("refuses update when nothing is connected", async () => {
		load();
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(update(), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]?.[0].outcome).toBe("refused");
	});

	it("relays update from the connected crb to the worker and returns its outcome", async () => {
		fake.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
			expect(msg).toEqual({ ns: MSG, type: "update" });
			sendResponse("throttled");
			return true;
		});
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(update("v"), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]).toEqual([
			{ ns: MSG, type: "update", id: "v", outcome: "throttled" },
			CRB,
		]);
	});

	it("gives error when the worker doesn't answer, or answers nonsense", async () => {
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(update("none"), CRB); // no listener: sendMessage rejects
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]?.[0].outcome).toBe("error");
		fake.runtime.onMessage.addListener((_m, _s, sendResponse) => {
			sendResponse("<b>hi</b>");
			return true;
		});
		receive(update("junk"), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(2));
		expect(replies()[1]?.[0].outcome).toBe("error");
	});
});

describe("bridge.html: turn-changed", () => {
	const poke = (id = "t1", extra: object = {}) => ({
		ns: MSG,
		type: "turn-changed",
		id,
		...extra,
	});
	beforeEach(() => load({ crb: { origin: CRB, key: "K" } }));

	it("relays it from the connected crb, with no numbers, and replies ok", async () => {
		const seen: unknown[] = [];
		fake.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
			seen.push(msg);
			sendResponse(true);
			return true;
		});
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(poke("p", { mine: 99, others: 7 }), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(seen).toEqual([{ ns: MSG, type: "turn-changed" }]);
		expect(replies()[0]).toEqual([
			{ ns: MSG, type: "turn-changed", id: "p", ok: true },
			CRB,
		]);
	});

	it("refuses another origin without waking the worker", async () => {
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(poke("x"), EVIL);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]).toEqual([
			{ ns: MSG, type: "turn-changed", id: "x", ok: false },
			EVIL,
		]);
		expect(fake.calls.filter(([n]) => n === "runtime.sendMessage")).toEqual([]);
	});

	it("replies ok false when the worker doesn't answer", async () => {
		const { win, receive, replies } = framed();
		mountBridge(win);
		receive(poke("n"), CRB);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(replies()[0]?.[0].ok).toBe(false);
	});
});
