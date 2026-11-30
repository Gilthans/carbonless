import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PR_RULE_ID } from "./rules";
import { fakeChrome } from "./testing/fakeChrome";

const litImageData = vi.fn();
vi.mock("./icons", () => ({ litImageData: () => litImageData() }));

const image = { 16: "img16", 32: "img32" };
let fake: ReturnType<typeof fakeChrome>;
let errors: ReturnType<typeof vi.spyOn>;

/** Loads the worker afresh into a new fake chrome. */
async function loadWorker(initial: Record<string, unknown> = {}) {
	fake = fakeChrome(initial);
	vi.stubGlobal("chrome", fake);
	vi.resetModules();
	await import("./worker");
}

beforeEach(() => {
	litImageData.mockReset();
	litImageData.mockResolvedValue(image);
	errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	errors.mockRestore();
});

const ruleCalls = () =>
	fake.calls.filter(([name]) => name === "removeRules" || name === "addRules");

describe("rule registration", () => {
	it.each([
		["install", () => fake.runtime.onInstalled.fire({ reason: "install" })],
		["update", () => fake.runtime.onInstalled.fire({ reason: "update" })],
		["browser start", () => fake.runtime.onStartup.fire()],
	])("on %s removes the rule by its id, then adds it", async (_, fire) => {
		await loadWorker();
		fire();
		await vi.waitFor(() => expect(ruleCalls()).toHaveLength(2));
		const [remove, add] = ruleCalls();
		expect(remove).toEqual(["removeRules", [PR_RULE_ID]]);
		expect(add?.[0]).toBe("addRules");
		const rules = add?.[1] as chrome.events.Rule[];
		expect(rules.map((r) => r.id)).toEqual([PR_RULE_ID]);
		const action = rules[0]?.actions[0] as { options: unknown } | undefined;
		expect(action?.options).toEqual({ imageData: image });
		expect(errors).not.toHaveBeenCalled();
	});

	it("doesn't add after a removeRules that set lastError, and logs it", async () => {
		await loadWorker();
		fake.ruleErrors.removeRules = "boom";
		fake.runtime.onStartup.fire();
		await vi.waitFor(() => expect(errors).toHaveBeenCalled());
		expect(String(errors.mock.calls[0]?.[1])).toContain("boom");
		expect(ruleCalls().map(([n]) => n)).toEqual(["removeRules"]);
	});

	it("logs an addRules lastError", async () => {
		await loadWorker();
		fake.ruleErrors.addRules = "bad rule";
		fake.runtime.onStartup.fire();
		await vi.waitFor(() => expect(errors).toHaveBeenCalled());
		expect(String(errors.mock.calls[0]?.[1])).toContain("bad rule");
	});

	it("logs a failure to draw the icon and registers nothing", async () => {
		litImageData.mockRejectedValue(new Error("no bitmap"));
		await loadWorker();
		fake.runtime.onInstalled.fire({ reason: "install" });
		await vi.waitFor(() => expect(errors).toHaveBeenCalled());
		expect(String(errors.mock.calls[0]?.[1])).toContain("no bitmap");
		expect(ruleCalls()).toEqual([]);
	});
});

describe("click", () => {
	const tab = (url: string | undefined) =>
		({ url, index: 3 }) as chrome.tabs.Tab;
	const created = () =>
		fake.calls.filter(([name]) => name === "tabs.create").map(([, p]) => p);

	it("opens the PR in crb in a new tab next to the clicked one", async () => {
		await loadWorker({ crb: { origin: "https://box.example:4747", key: "K" } });
		fake.action.onClicked.fire(tab("https://github.com/acme/widget/pull/7"));
		await vi.waitFor(() =>
			expect(created()).toEqual([
				{ url: "https://box.example:4747/pr/acme/widget/7?key=K", index: 4 },
			]),
		);
	});

	it("opens the setup page when no crb is connected", async () => {
		await loadWorker();
		fake.action.onClicked.fire(tab("https://github.com/acme/widget/pull/7"));
		await vi.waitFor(() =>
			expect(created()).toEqual([
				{ url: "chrome-extension://fakeid/setup.html", index: 4 },
			]),
		);
	});
});
