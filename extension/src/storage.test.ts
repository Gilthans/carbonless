import { afterEach, describe, expect, it, vi } from "vitest";
import { getCrb, setCrb } from "./storage";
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
