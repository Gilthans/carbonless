import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The hooks the test build puts on the worker's globalThis (e2e drives them). */
interface Hooks {
	next(result: string): void;
	available(version: string): void;
	reloads: number;
	checks: number;
}
const g = globalThis as {
	__crbTestUpdates?: Hooks;
	__crbTestClick?: unknown;
	__crbTestTurnTick?: unknown;
};

beforeEach(() => {
	vi.resetModules();
});
afterEach(() => {
	delete g.__crbTestUpdates;
	delete g.__crbTestClick;
	delete g.__crbTestTurnTick;
});

describe("updates.test-impl (the e2e build's Updates)", () => {
	it("answers check() from next(), then no_update", async () => {
		const { updates } = await import("./updates.test-impl");
		const hooks = g.__crbTestUpdates as Hooks;
		hooks.next("update_available");
		hooks.next("throttled");
		await expect(updates.check()).resolves.toBe("update_available");
		await expect(updates.check()).resolves.toBe("throttled");
		await expect(updates.check()).resolves.toBe("no_update");
		expect(hooks.checks).toBe(3);
	});

	it("rejects check() on next('error')", async () => {
		const { updates } = await import("./updates.test-impl");
		g.__crbTestUpdates?.next("error");
		await expect(updates.check()).rejects.toThrow();
	});

	it("fires onAvailable on available(v), and counts reloads", async () => {
		const { updates } = await import("./updates.test-impl");
		const seen: string[] = [];
		updates.onAvailable((v) => seen.push(v));
		g.__crbTestUpdates?.available("0.1.1");
		expect(seen).toEqual(["0.1.1"]);
		updates.reload();
		expect(g.__crbTestUpdates?.reloads).toBe(1);
	});

	it("exposes the click handler as __crbTestClick", async () => {
		const { exposeForTests } = await import("./updates.test-impl");
		const click = vi.fn();
		const turnTick = vi.fn();
		exposeForTests({ click, turnTick });
		expect(g.__crbTestClick).toBe(click);
		expect(g.__crbTestTurnTick).toBe(turnTick);
	});
});

describe("updates (the real build's)", () => {
	it("exposes nothing", async () => {
		const { exposeForTests } = await import("./updates");
		exposeForTests({ click: vi.fn(), turnTick: vi.fn() });
		expect("__crbTestClick" in globalThis).toBe(false);
		expect("__crbTestUpdates" in globalThis).toBe(false);
		expect("__crbTestTurnTick" in globalThis).toBe(false);
	});
});
