import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PR_RULE_ID } from "./rules";
import { fakeChrome } from "./testing/fakeChrome";

const litImageData = vi.fn();
vi.mock("./iconDraw", () => ({ litImageData: () => litImageData() }));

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
	vi.useRealTimers();
	vi.unstubAllGlobals();
	errors.mockRestore();
});

/** Fakes the timers only (storage and callbacks stay microtasks). */
const fakeTimers = () =>
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

/** Moves the fake clock by `ms`, then lets the storage/API chains settle. */
async function tick(ms: number) {
	await vi.advanceTimersByTimeAsync(ms);
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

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

describe("updates", () => {
	const menuTitle = () => fake.menus.get("crb-update")?.title;
	const called = () => fake.calls.map(([n]) => n);
	const clickMenu = () =>
		fake.contextMenus.onClicked.fire({
			menuItemId: "crb-update",
		} as chrome.contextMenus.OnClickData);

	it("on install puts Check for update on the icon's menu, no badge", async () => {
		await loadWorker();
		fake.runtime.onInstalled.fire({ reason: "install" });
		await vi.waitFor(() => expect(menuTitle()).toBe("Check for update"));
		expect(fake.badge.text).toBe("");
		expect(fake.store.previous).toBeUndefined();
	});

	it("on update stores the previous version, clears waiting and the badge", async () => {
		await loadWorker({ waiting: "1.3.0" });
		fake.version = "1.3.0";
		fake.runtime.onInstalled.fire({
			reason: "update",
			previousVersion: "1.2.0",
		});
		await vi.waitFor(() => expect(fake.store.previous).toBe("1.2.0"));
		await vi.waitFor(() => expect(menuTitle()).toBe("Check for update"));
		expect(fake.store.waiting).toBeNull();
		expect(fake.badge).toMatchObject({ text: "", title: "Open in crb" });
	});

	it("a reload of the same version keeps the earlier previous", async () => {
		await loadWorker({ previous: "1.1.0" });
		fake.version = "1.2.0";
		fake.runtime.onInstalled.fire({
			reason: "update",
			previousVersion: "1.2.0",
		});
		await vi.waitFor(() => expect(menuTitle()).toBe("Check for update"));
		expect(fake.store.previous).toBe("1.1.0");
	});

	it("an update Chrome holds back shows its title and Update now (X)", async () => {
		await loadWorker();
		fake.runtime.onUpdateAvailable.fire({ version: "1.3.0" });
		await vi.waitFor(() => expect(menuTitle()).toBe("Update now (1.3.0)"));
		expect(fake.store.waiting).toBe("1.3.0");
		expect(fake.badge).toMatchObject({
			text: "",
			title: "Update ready: 1.3.0 · Open in crb",
		});
	});

	it("on browser start shows a waiting update again", async () => {
		await loadWorker({ waiting: "1.3.0" });
		fake.runtime.onStartup.fire();
		await vi.waitFor(() => expect(menuTitle()).toBe("Update now (1.3.0)"));
		expect(fake.badge.title).toBe("Update ready: 1.3.0 · Open in crb");
	});

	it("on browser start drops a waiting version that is already installed", async () => {
		await loadWorker({ waiting: "1.3.0" });
		fake.version = "1.3.0";
		fake.runtime.onStartup.fire();
		await vi.waitFor(() => expect(menuTitle()).toBe("Check for update"));
		expect(fake.store.waiting).toBeNull();
		expect(fake.badge.text).toBe("");
	});

	it("Update now on the menu reloads into the waiting version", async () => {
		await loadWorker({ waiting: "1.3.0" });
		clickMenu();
		await vi.waitFor(() => expect(called()).toContain("runtime.reload"));
		expect(called()).not.toContain("requestUpdateCheck");
	});

	it("Check for update asks Chrome, then reloads once the download is in", async () => {
		fakeTimers();
		await loadWorker();
		fake.updateChecks.push("update_available");
		clickMenu();
		// Well past the reload delay: nothing reloads before the download.
		await tick(5000);
		expect(called()).toContain("requestUpdateCheck");
		expect(called()).not.toContain("runtime.reload");
		fake.runtime.onUpdateAvailable.fire({ version: "1.3.0" });
		await tick(1000);
		expect(called()).toContain("runtime.reload");
	});

	it("reloads once for a second Update while the first is reloading", async () => {
		fakeTimers();
		await loadWorker({ waiting: "1.3.0" });
		const update = { ns: "crb-ext", type: "update" };
		await expect(fake.runtime.sendMessage(update)).resolves.toBe("reloading");
		await expect(fake.runtime.sendMessage(update)).resolves.toBe("reloading");
		clickMenu();
		await tick(900);
		expect(called().filter((n) => n === "runtime.reload")).toHaveLength(1);
		// Once that settles (the e2e build's reload doesn't end the worker),
		// Update runs again.
		await tick(1000);
		await expect(fake.runtime.sendMessage(update)).resolves.toBe("reloading");
		await tick(1000);
		expect(called().filter((n) => n === "runtime.reload")).toHaveLength(2);
	});

	it("ignores an update from another extension", async () => {
		await loadWorker({ waiting: "1.3.0" });
		await expect(
			fake.runtime.sendMessage(
				{ ns: "crb-ext", type: "update" },
				{ id: "otherextensionid" },
			),
		).rejects.toThrow(/Receiving end/);
		expect(called()).not.toContain("runtime.reload");
	});

	it("answers the bridge's update with the outcome", async () => {
		await loadWorker();
		fake.updateChecks.push("throttled");
		await expect(
			fake.runtime.sendMessage({ ns: "crb-ext", type: "update" }),
		).resolves.toBe("throttled");
	});

	it("runs one check for two Update clicks at once", async () => {
		await loadWorker();
		fake.updateChecks.push("no_update", "throttled");
		const both = await Promise.all([
			fake.runtime.sendMessage({ ns: "crb-ext", type: "update" }),
			fake.runtime.sendMessage({ ns: "crb-ext", type: "update" }),
		]);
		expect(both).toEqual(["up_to_date", "up_to_date"]);
		expect(called().filter((n) => n === "requestUpdateCheck")).toHaveLength(1);
	});

	it("doesn't answer other messages", async () => {
		await loadWorker();
		await expect(
			fake.runtime.sendMessage({ ns: "crb-ext", type: "status", id: "1" }),
		).rejects.toThrow(/Receiving end/);
		await expect(fake.runtime.sendMessage("update")).rejects.toThrow(
			/Receiving end/,
		);
	});
});

describe("Check for update's feedback", () => {
	const menuTitle = () => fake.menus.get("crb-update")?.title;
	const clickMenu = () =>
		fake.contextMenus.onClicked.fire({
			menuItemId: "crb-update",
		} as chrome.contextMenus.OnClickData);
	/** Holds the next update check until the returned function is called. */
	function holdCheck() {
		let release: (r: "no_update" | "throttled" | Error) => void = () => {};
		fake.updateChecks.push(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		return (r: "no_update" | "throttled" | Error) => release(r);
	}

	it.each([
		["no_update", "", "Up to date"],
		["throttled", "", "Try again later"],
		[new Error("offline"), "", "Update failed"],
	] as const)(
		"shows … and Checking… while it runs, then %s (title %s) for a few seconds",
		async (result, text, title) => {
			fakeTimers();
			await loadWorker();
			fake.runtime.onInstalled.fire({ reason: "install" });
			await tick(0);
			const release = holdCheck();
			clickMenu();
			await tick(0);
			expect(fake.badge).toMatchObject({
				text: "",
				title: "Checking for update…",
			});
			expect(menuTitle()).toBe("Checking…");
			release(result);
			await tick(0);
			expect(fake.badge).toMatchObject({ text, title });
			expect(menuTitle()).toBe("Check for update");
			await tick(5000);
			expect(fake.badge).toMatchObject({ text: "", title: "Open in crb" });
		},
	);

	it("keeps the update title when an update arrives during the check", async () => {
		fakeTimers();
		await loadWorker();
		fake.updateChecks.push("update_available");
		clickMenu();
		await tick(0);
		fake.runtime.onUpdateAvailable.fire({ version: "1.3.0" });
		await tick(5000);
		expect(fake.badge).toMatchObject({
			text: "",
			title: "Update ready: 1.3.0 · Open in crb",
		});
		expect(menuTitle()).toBe("Update now (1.3.0)");
	});

	it("keeps the update title for Update now (reloading)", async () => {
		fakeTimers();
		await loadWorker({ waiting: "1.3.0" });
		fake.runtime.onStartup.fire();
		await tick(0);
		clickMenu();
		await tick(0);
		expect(fake.badge.title).toBe("Update ready: 1.3.0 · Open in crb");
		expect(menuTitle()).toBe("Update now (1.3.0)");
	});

	it("an update arriving with the stale startup sync still ends on the update title", async () => {
		fakeTimers();
		await loadWorker();
		fake.runtime.onStartup.fire();
		fake.runtime.onUpdateAvailable.fire({ version: "1.3.0" });
		await tick(0);
		expect(fake.badge.title).toBe("Update ready: 1.3.0 · Open in crb");
		expect(menuTitle()).toBe("Update now (1.3.0)");
	});
});

describe("test hooks", () => {
	it("aren't on the worker outside the test build", async () => {
		await loadWorker();
		expect("__crbTestClick" in globalThis).toBe(false);
		expect("__crbTestUpdates" in globalThis).toBe(false);
	});
});
