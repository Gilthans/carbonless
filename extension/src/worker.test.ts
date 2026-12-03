import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PR_RULE_ID } from "./rules";
import { fakeChrome } from "./testing/fakeChrome";

const iconImageData = vi.fn();
vi.mock("./iconDraw", async (importOriginal) => ({
	...(await importOriginal<typeof import("./iconDraw")>()),
	iconImageData: (...args: unknown[]) => iconImageData(...args),
}));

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
	iconImageData.mockReset();
	iconImageData.mockResolvedValue(image);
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
		// (a failed registration is tried again by the next paint)
		expect(ruleCalls().map(([n]) => n)).not.toContain("addRules");
	});

	it("logs an addRules lastError", async () => {
		await loadWorker();
		fake.ruleErrors.addRules = "bad rule";
		fake.runtime.onStartup.fire();
		await vi.waitFor(() => expect(errors).toHaveBeenCalled());
		expect(String(errors.mock.calls[0]?.[1])).toContain("bad rule");
	});

	it("logs a failure to draw the icon and registers nothing", async () => {
		iconImageData.mockRejectedValue(new Error("no bitmap"));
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

const CRB = { origin: "https://box.example:4747", key: "K" };
const answer = (mine: number, others = 0, extra: object = {}) => ({
	mine,
	others,
	failed: 0,
	pending: false,
	asOf: new Date().toISOString(),
	gh: "ok",
	...extra,
});

/** Stubs fetch to give these answers in order (the last repeats). */
function serve(...answers: (object | number)[]) {
	let i = 0;
	const fetchMock = vi.fn(async () => {
		const a = answers[Math.min(i++, answers.length - 1)];
		if (typeof a === "number") return new Response("{}", { status: a });
		return new Response(JSON.stringify(a), { status: 200 });
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

const ring = (name: string) =>
	fake.alarms.onAlarm.fire({
		name,
		scheduledTime: 0,
		persistAcrossSessions: true,
	});
const alarmCalls = () =>
	fake.calls.filter(([n]) => n === "alarms.create" || n === "alarms.clear");

describe("polling", () => {
	beforeEach(fakeTimers);
	it.each([
		["install", () => fake.runtime.onInstalled.fire({ reason: "install" })],
		["update", () => fake.runtime.onInstalled.fire({ reason: "update" })],
		["browser start", () => fake.runtime.onStartup.fire()],
	])(
		"on %s, connected: creates the minute alarm and fetches",
		async (_, fire) => {
			const f = serve(answer(2, 1));
			await loadWorker({ crb: CRB });
			fire();
			await vi.waitFor(() => expect(fake.badge.text).toBe("3"));
			expect(fake.alarmInfos.get("crb-turn")).toEqual({ periodInMinutes: 1 });
			expect(f).toHaveBeenCalledWith(
				"https://box.example:4747/api/extension/turn?key=K",
				expect.objectContaining({ credentials: "omit" }),
			);
			expect(fake.badge.title).toBe("Your turn: 2 of yours, 1 to review");
		},
	);

	it("not connected: clears the alarm, fetches nothing, no badge", async () => {
		const f = serve(answer(2));
		await loadWorker();
		fake.alarmInfos.set("crb-turn", { periodInMinutes: 1 });
		fake.runtime.onStartup.fire();
		await vi.waitFor(() =>
			expect(alarmCalls()).toContainEqual(["alarms.clear", "crb-turn"]),
		);
		await tick(0);
		expect(f).not.toHaveBeenCalled();
		expect(fake.alarmInfos.has("crb-turn")).toBe(false);
		expect(fake.badge).toMatchObject({ text: "", title: "Open in crb" });
	});

	it("an alarm fetches", async () => {
		const f = serve(answer(4));
		await loadWorker({ crb: CRB });
		ring("crb-turn");
		await vi.waitFor(() => expect(fake.badge.text).toBe("4"));
		expect(f).toHaveBeenCalledTimes(1);
	});

	it("ignores another alarm", async () => {
		const f = serve(answer(4));
		await loadWorker({ crb: CRB });
		ring("other");
		await tick(0);
		expect(f).not.toHaveBeenCalled();
	});

	it("Connect (crb in storage changes) creates the alarm and fetches at once", async () => {
		const f = serve(answer(1));
		await loadWorker({ crb: CRB });
		fake.storage.onChanged.fire({ crb: { newValue: CRB } }, "local");
		await vi.waitFor(() => expect(fake.badge.text).toBe("1"));
		expect(fake.alarmInfos.get("crb-turn")).toEqual({ periodInMinutes: 1 });
		expect(f).toHaveBeenCalledTimes(1);
	});

	it("ignores other storage changes", async () => {
		const f = serve(answer(1));
		await loadWorker({ crb: CRB });
		fake.storage.onChanged.fire({ waiting: { newValue: "1.3.0" } }, "local");
		fake.storage.onChanged.fire({ crb: { newValue: CRB } }, "session");
		await tick(0);
		expect(f).not.toHaveBeenCalled();
	});

	it("Disconnect clears the alarm and the badge", async () => {
		serve(answer(5));
		await loadWorker({ crb: CRB });
		ring("crb-turn");
		await vi.waitFor(() => expect(fake.badge.text).toBe("5"));
		delete fake.store.crb;
		fake.storage.onChanged.fire({ crb: { oldValue: CRB } }, "local");
		await vi.waitFor(() => expect(fake.badge.text).toBe(""));
		expect(fake.alarmInfos.has("crb-turn")).toBe(false);
		expect(fake.badge.title).toBe("Open in crb");
	});

	it("a turn-changed message from the extension's own page fetches", async () => {
		const f = serve(answer(2));
		await loadWorker({ crb: CRB });
		await expect(
			fake.runtime.sendMessage({ ns: "crb-ext", type: "turn-changed" }),
		).resolves.toBe(true);
		await vi.waitFor(() => expect(fake.badge.text).toBe("2"));
		expect(f).toHaveBeenCalledTimes(1);
	});

	it("ignores turn-changed from another extension", async () => {
		const f = serve(answer(2));
		await loadWorker({ crb: CRB });
		await expect(
			fake.runtime.sendMessage(
				{ ns: "crb-ext", type: "turn-changed" },
				{ id: "otherextensionid" },
			),
		).rejects.toThrow(/Receiving end/);
		await tick(0);
		expect(f).not.toHaveBeenCalled();
	});

	/** Holds each fetch until released; gives `answers` in order. */
	function holdFetches(...answers: object[]) {
		const releases: (() => void)[] = [];
		let i = 0;
		const f = vi.fn(
			(input: unknown) =>
				new Promise<Response>((resolve) => {
					const a = answers[Math.min(i++, answers.length - 1)];
					releases.push(() => resolve(new Response(JSON.stringify(a))));
					void input;
				}),
		);
		vi.stubGlobal("fetch", f);
		return { f, release: (n = 0) => releases[n]?.() };
	}

	it("runs one fetch at a time; a poke during one adds exactly one more", async () => {
		const { f, release } = holdFetches(answer(2), answer(3));
		await loadWorker({ crb: CRB });
		ring("crb-turn");
		await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(1));
		for (let i = 0; i < 3; i++)
			void fake.runtime.sendMessage({ ns: "crb-ext", type: "turn-changed" });
		await tick(0);
		expect(f).toHaveBeenCalledTimes(1);
		release(0);
		await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(2));
		release(1);
		await vi.waitFor(() => expect(fake.badge.text).toBe("3"));
		await tick(2000);
		expect(f).toHaveBeenCalledTimes(2);
	});

	it("Disconnect while a fetch is out: its answer is dropped", async () => {
		const { f, release } = holdFetches(answer(5));
		await loadWorker({ crb: CRB });
		ring("crb-turn");
		await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(1));
		delete fake.store.crb;
		fake.storage.onChanged.fire({ crb: { oldValue: CRB } }, "local");
		await tick(0);
		release(0);
		await tick(2000);
		expect(fake.badge).toMatchObject({ text: "", title: "Open in crb" });
		expect(fake.session.turn).toBeUndefined();
		expect(fake.alarmInfos.has("crb-turn")).toBe(false);
	});

	it("Connect to another crb mid-poll: its answer shows, no pop against the old one", async () => {
		const B = { origin: "https://b.example:4747", key: "B" };
		const urls: string[] = [];
		const gates: ((r: Response) => void)[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(url: string) =>
					new Promise<Response>((resolve) => {
						urls.push(url);
						gates.push(resolve);
					}),
			),
		);
		await loadWorker({ crb: CRB });
		ring("crb-turn");
		await vi.waitFor(() => expect(urls).toHaveLength(1));
		fake.store.crb = B;
		fake.storage.onChanged.fire({ crb: { newValue: B } }, "local");
		await tick(0);
		gates[0]?.(new Response(JSON.stringify(answer(1))));
		await vi.waitFor(() => expect(urls).toHaveLength(2));
		expect(urls[1]).toContain("https://b.example:4747/");
		expect(fake.badge.text).not.toBe("1");
		gates[1]?.(new Response(JSON.stringify(answer(7))));
		await vi.waitFor(() => expect(fake.badge.text).toBe("7"));
		await tick(2000);
		expect(iconImageData.mock.calls.some(([, , bloom]) => bloom !== null)).toBe(
			false,
		);
	});

	it("unreachable: no badge, the title says so", async () => {
		serve(503);
		await loadWorker({ crb: CRB });
		ring("crb-turn");
		await vi.waitFor(() =>
			expect(fake.badge.title).toBe("crb isn't reachable"),
		);
		expect(fake.badge.text).toBe("");
	});
});

describe("the bloom", () => {
	const iconBlooms = () => fake.calls.filter(([n]) => n === "setIcon").length;
	const drawn = () => iconImageData.mock.calls;
	const defaultFrames = () =>
		drawn()
			.filter(([state]) => state === "default")
			.map(([, , bloom]) => bloom as { opacity: number } | null);

	async function riseFrom(first: number, second: number) {
		fakeTimers();
		serve(answer(first), answer(second));
		await loadWorker({ crb: CRB });
		ring("crb-turn");
		await tick(0);
		expect(fake.badge.text).toBe(String(first));
		iconImageData.mockClear();
		fake.calls.length = 0;
		ring("crb-turn");
	}

	it("a rise plays bloom frames, swaps the number at 35%, ends on a plain frame", async () => {
		await riseFrom(2, 3);
		await tick(0);
		// First frame: the old number still shows.
		expect(fake.badge.text).toBe("2");
		const texts: string[] = [];
		for (let i = 0; i < 20; i++) {
			await tick(50);
			texts.push(fake.badge.text);
		}
		const frames = defaultFrames();
		expect(frames.length).toBeGreaterThan(10);
		expect(frames.slice(0, -1).every((b) => b !== null)).toBe(true);
		expect(frames.at(-1)).toBeNull();
		// The swap: before 35% (230 ms) "2", after "3".
		expect(texts[0]).toBe("2");
		expect(texts[2]).toBe("2");
		expect(texts[5]).toBe("3");
		expect(texts.at(-1)).toBe("3");
		expect(fake.badge.title).toBe("Your turn: 3 of yours");
	});

	it("the PR rule gets the lit drawing, with the bloom and then without", async () => {
		await riseFrom(2, 3);
		await tick(1500);
		const lit = drawn().filter(([state]) => state === "lit");
		expect(lit.some(([, , bloom]) => bloom !== null)).toBe(true);
		expect(lit.at(-1)?.[2]).toBeNull();
		expect(ruleCalls().some(([n]) => n === "addRules")).toBe(true);
	});

	it("no bloom on the first answer, a fall or a repeat", async () => {
		fakeTimers();
		serve(answer(2), answer(2), answer(1));
		await loadWorker({ crb: CRB });
		for (let i = 0; i < 3; i++) {
			ring("crb-turn");
			await tick(1000);
		}
		expect(fake.badge.text).toBe("1");
		expect(drawn().some(([, , bloom]) => bloom !== null)).toBe(false);
		expect(iconBlooms()).toBeGreaterThan(0);
	});
});

describe("the icon's dot and the PR rule", () => {
	it("a fresh worker with the same state neither redraws nor re-registers", async () => {
		await loadWorker();
		fake.runtime.onStartup.fire();
		await vi.waitFor(() => expect(ruleCalls()).toHaveLength(2));
		await tick(0);
		const { store, session } = fake;
		await loadWorker(structuredClone(store));
		Object.assign(fake.session, structuredClone(session));
		fake.runtime.onStartup.fire();
		await tick(0);
		await tick(0);
		expect(ruleCalls()).toEqual([]);
		expect(fake.icons).toEqual([]);
	});

	beforeEach(fakeTimers);
	it("draws the update dot on the default icon and re-registers the PR rule when it changes", async () => {
		await loadWorker();
		fake.runtime.onInstalled.fire({ reason: "install" });
		await vi.waitFor(() => expect(ruleCalls()).toHaveLength(2));
		await tick(0);
		expect(iconImageData).toHaveBeenCalledWith("lit", null, null);
		fake.runtime.onUpdateAvailable.fire({ version: "1.3.0" });
		await vi.waitFor(() => expect(ruleCalls()).toHaveLength(4));
		const dot = { color: "#f5b625", glyph: "↑" };
		expect(iconImageData).toHaveBeenCalledWith("default", dot, null);
		expect(iconImageData).toHaveBeenCalledWith("lit", dot, null);
		expect(fake.icons.at(-1)).toEqual({ imageData: image });
	});

	it("leaves the PR rule alone when the dot is the same", async () => {
		await loadWorker();
		fake.runtime.onInstalled.fire({ reason: "install" });
		await vi.waitFor(() => expect(ruleCalls()).toHaveLength(2));
		fake.runtime.onStartup.fire();
		await tick(0);
		await tick(0);
		expect(ruleCalls()).toHaveLength(2);
	});
});

describe("test hooks", () => {
	it("aren't on the worker outside the test build", async () => {
		await loadWorker();
		expect("__crbTestClick" in globalThis).toBe(false);
		expect("__crbTestUpdates" in globalThis).toBe(false);
		expect("__crbTestTurnTick" in globalThis).toBe(false);
	});
});
