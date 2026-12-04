import { afterEach, describe, expect, it, vi } from "vitest";
import { getCrb, getTurn, setCrb, setTurn } from "./storage";
import { fakeChrome } from "./testing/fakeChrome";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("getCrb / setCrb", () => {
	it("is undefined before a connection", async () => {
		vi.stubGlobal("chrome", fakeChrome());
		expect(await getCrb()).toBeUndefined();
	});

	it("reads back what setCrb stored, keyless too", async () => {
		const fake = fakeChrome();
		vi.stubGlobal("chrome", fake);
		await setCrb({ origin: "https://box.example:4747", key: "k" });
		expect(fake.store.crb).toEqual({
			origin: "https://box.example:4747",
			key: "k",
		});
		expect(await getCrb()).toEqual({
			origin: "https://box.example:4747",
			key: "k",
		});
		await setCrb({ origin: "http://127.0.0.1:4747", key: null });
		expect(await getCrb()).toEqual({
			origin: "http://127.0.0.1:4747",
			key: null,
		});
	});

	it.each([
		["a string", "https://box.example"],
		["no origin", { key: "k" }],
		["a javascript: origin", { origin: "javascript:alert(1)", key: "k" }],
		["an empty key", { origin: "https://box.example", key: "" }],
		["a numeric key", { origin: "https://box.example", key: 5 }],
	])("treats %s as not connected", async (_, crb) => {
		vi.stubGlobal("chrome", fakeChrome({ crb }));
		expect(await getCrb()).toBeUndefined();
	});
});

describe("the kept turn answer", () => {
	it("round-trips through chrome.storage.session, null clears it", async () => {
		vi.stubGlobal("chrome", fakeChrome());
		expect(await getTurn()).toBeNull();
		const turn = {
			good: true,
			answer: {
				mine: 1,
				others: 2,
				pending: false,
				asOf: null,
				failed: 0,
				gh: "ok" as const,
			},
		};
		await setTurn(turn);
		expect(await getTurn()).toEqual(turn);
		await setTurn(null);
		expect(await getTurn()).toBeNull();
		vi.unstubAllGlobals();
	});

	it("reads what is stored badly as nothing", async () => {
		vi.stubGlobal("chrome", fakeChrome({}, { turn: { good: true } }));
		expect(await getTurn()).toBeNull();
		vi.unstubAllGlobals();
	});
});
