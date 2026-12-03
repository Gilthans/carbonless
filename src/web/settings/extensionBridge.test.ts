// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXTENSION_ID, MSG } from "../../shared/extension";
import {
	askExtension,
	EXTENSION_ORIGIN,
	pokeExtension,
} from "./extensionBridge";

const fake = vi.hoisted(() => ({ kind: "chrome" as string }));
vi.mock("./browserKind", () => ({ browserKind: () => fake.kind }));

beforeEach(() => {
	fake.kind = "chrome";
});

afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = "";
});

const frame = () =>
	document.querySelector<HTMLIFrameElement>("iframe[data-crb-ext-bridge]");

/** A reply from the bridge frame, as the extension's page would send it. */
function reply(
	data: unknown,
	opts: { origin?: string; source?: Window | null } = {},
) {
	window.dispatchEvent(
		new MessageEvent("message", {
			data,
			origin: opts.origin ?? EXTENSION_ORIGIN,
			source: opts.source === undefined ? frame()?.contentWindow : opts.source,
		}),
	);
}

const STATUS = {
	version: "0.1.0",
	connectedOrigin: true,
	keyDigest: null,
	waiting: null,
	previous: null,
};

describe("askExtension", () => {
	it("mounts a hidden frame on the extension's bridge page", async () => {
		const asked = askExtension({ ns: MSG, type: "status", id: "a1" });
		const f = frame();
		expect(f?.src).toBe(`chrome-extension://${EXTENSION_ID}/bridge.html`);
		expect(f?.hidden || f?.style.display === "none").toBe(true);
		reply({ ns: MSG, type: "status", id: "a1", status: STATUS });
		await asked;
	});

	it("posts the request to the frame, targeted at the extension's origin", async () => {
		const asked = askExtension({ ns: MSG, type: "status", id: "a2" });
		const f = frame();
		if (!f?.contentWindow) throw new Error("no frame");
		const post = vi.spyOn(f.contentWindow, "postMessage");
		f.dispatchEvent(new Event("load"));
		expect(post).toHaveBeenCalledWith(
			{ ns: MSG, type: "status", id: "a2" },
			EXTENSION_ORIGIN,
		);
		reply({ ns: MSG, type: "status", id: "a2", status: STATUS });
		await asked;
	});

	it("resolves on the reply with the matching id only, then removes the frame", async () => {
		const asked = askExtension({ ns: MSG, type: "status", id: "mine" });
		let settled = false;
		void asked.then(() => {
			settled = true;
		});
		reply({ ns: MSG, type: "status", id: "other", status: STATUS });
		reply({ ns: "nope", type: "status", id: "mine", status: STATUS });
		// From the right id, but another origin or another window.
		reply(
			{ ns: MSG, type: "status", id: "mine", status: STATUS },
			{ origin: "https://evil.example" },
		);
		reply(
			{ ns: MSG, type: "status", id: "mine", status: STATUS },
			{ source: window },
		);
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(frame()).not.toBeNull();
		reply({ ns: MSG, type: "status", id: "mine", status: STATUS });
		await expect(asked).resolves.toEqual({
			ns: MSG,
			type: "status",
			id: "mine",
			status: STATUS,
		});
		expect(frame()).toBeNull();
	});

	it("waits 4 s by default: a cold extension still answers", async () => {
		vi.useFakeTimers();
		const asked = askExtension({ ns: MSG, type: "status", id: "d1" });
		await vi.advanceTimersByTimeAsync(3_999);
		expect(frame()).not.toBeNull();
		reply({ ns: MSG, type: "status", id: "d1", status: STATUS });
		await expect(asked).resolves.toMatchObject({ id: "d1" });
		const late = askExtension({ ns: MSG, type: "status", id: "d2" });
		await vi.advanceTimersByTimeAsync(4_000);
		await expect(late).resolves.toBeNull();
	});

	it("gives null on timeout and removes the frame", async () => {
		vi.useFakeTimers();
		const asked = askExtension(
			{ ns: MSG, type: "status", id: "t1" },
			{ timeoutMs: 500 },
		);
		expect(frame()).not.toBeNull();
		await vi.advanceTimersByTimeAsync(499);
		expect(frame()).not.toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		await expect(asked).resolves.toBeNull();
		expect(frame()).toBeNull();
		// A late reply changes nothing.
		reply({ ns: MSG, type: "status", id: "t1", status: STATUS });
	});
});

describe("pokeExtension", () => {
	it("mounts no frame outside Chrome (phone, Firefox, Safari)", async () => {
		for (const kind of ["mobile", "other"]) {
			fake.kind = kind;
			const poke = pokeExtension();
			expect(frame()).toBeNull();
			await poke;
		}
	});

	it("posts only ns, type and id, and removes the frame on the reply", async () => {
		const poke = pokeExtension();
		const f = frame();
		const post = vi.spyOn(f?.contentWindow as Window, "postMessage");
		f?.dispatchEvent(new Event("load"));
		const sent = post.mock.calls[0]?.[0] as { id: string };
		expect(Object.keys(sent).sort()).toEqual(["id", "ns", "type"]);
		expect(sent).toMatchObject({ ns: MSG, type: "turn-changed" });
		reply({ ns: MSG, type: "turn-changed", id: sent.id, ok: true });
		await poke;
		expect(frame()).toBeNull();
	});

	it("gives up quietly with no extension", async () => {
		vi.useFakeTimers();
		const poke = pokeExtension();
		await vi.advanceTimersByTimeAsync(1500);
		await expect(poke).resolves.toBeUndefined();
		expect(frame()).toBeNull();
	});

	it("keeps one frame at a time and folds pokes made meanwhile into one more", async () => {
		vi.useFakeTimers();
		const first = pokeExtension();
		const second = pokeExtension();
		const third = pokeExtension();
		await second;
		await third;
		expect(
			document.querySelectorAll("iframe[data-crb-ext-bridge]"),
		).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1500);
		expect(
			document.querySelectorAll("iframe[data-crb-ext-bridge]"),
		).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1500);
		await first;
		expect(frame()).toBeNull();
	});
});
