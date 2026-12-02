import { afterEach, describe, expect, it, vi } from "vitest";
import {
	availableWaiters,
	type CheckResult,
	runUpdate,
	type Updates,
} from "./updateFlow";

/** A fake Updates: `check` answers from `results`, `fire` is onAvailable. */
function fakeUpdates(results: (CheckResult | Error)[]) {
	const listeners: ((v: string) => void)[] = [];
	const u = {
		checks: 0,
		reload: vi.fn(),
		async check() {
			u.checks++;
			const next = results.shift() ?? "no_update";
			if (next instanceof Error) throw next;
			return next;
		},
		onAvailable(cb: (v: string) => void) {
			listeners.push(cb);
		},
		fire(version: string) {
			for (const l of listeners) l(version);
		},
	} satisfies Updates & Record<string, unknown>;
	return u;
}

/** runUpdate's state over `u`: waiting as given, the next onAvailable. */
function stateFor(u: ReturnType<typeof fakeUpdates>, waiting: string | null) {
	const waiters = availableWaiters();
	u.onAvailable((v) => waiters.notify(v));
	return { waiting: async () => waiting, nextAvailable: () => waiters.next() };
}

const opts = { reloadDelayMs: 0 };

afterEach(() => {
	vi.useRealTimers();
});

describe("runUpdate", () => {
	it("on update_available reloads only once onAvailable has fired", async () => {
		const u = fakeUpdates(["update_available"]);
		let settled = false;
		const outcome = runUpdate(u, stateFor(u, null), opts).finally(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(u.checks).toBe(1));
		// The download has only started: reloading now reloads the old version.
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(settled).toBe(false);
		expect(u.reload).not.toHaveBeenCalled();
		u.fire("1.3.0");
		await expect(outcome).resolves.toBe("reloading");
		await vi.waitFor(() => expect(u.reload).toHaveBeenCalledTimes(1));
	});

	it("catches an onAvailable that fires before check() resolves", async () => {
		const u = fakeUpdates([]);
		u.check = async () => {
			u.checks++;
			u.fire("1.3.0");
			return "update_available";
		};
		await expect(runUpdate(u, stateFor(u, null), opts)).resolves.toBe(
			"reloading",
		);
		await vi.waitFor(() => expect(u.reload).toHaveBeenCalledTimes(1));
	});

	it("catches an onAvailable that fires while it reads waiting", async () => {
		vi.useFakeTimers();
		const u = fakeUpdates(["update_available"]);
		const waiters = availableWaiters();
		u.onAvailable((v) => waiters.notify(v));
		const state = {
			// The storage read is slow; the download lands during it, and
			// Chrome won't fire the event again.
			waiting: async () => {
				u.fire("1.3.0");
				return null;
			},
			nextAvailable: () => waiters.next(),
		};
		let settled = false;
		const outcome = runUpdate(u, state, {
			timeoutMs: 1000,
			reloadDelayMs: 0,
		}).finally(() => {
			settled = true;
		});
		// Heard at once, before the timeout's second look could find it.
		await vi.advanceTimersByTimeAsync(999);
		expect(settled).toBe(true);
		await expect(outcome).resolves.toBe("reloading");
	});

	it("reloads when the wait times out but waiting got set meanwhile", async () => {
		vi.useFakeTimers();
		const u = fakeUpdates(["update_available"]);
		let waiting: string | null = null;
		const state = {
			waiting: async () => waiting,
			// An event this run never hears of; the worker stored it.
			nextAvailable: () => new Promise<string>(() => {}),
		};
		const outcome = runUpdate(u, state, { timeoutMs: 1000, reloadDelayMs: 0 });
		await vi.advanceTimersByTimeAsync(10);
		waiting = "1.3.0";
		await vi.advanceTimersByTimeAsync(1000);
		await expect(outcome).resolves.toBe("reloading");
		await vi.advanceTimersByTimeAsync(1);
		expect(u.reload).toHaveBeenCalledTimes(1);
	});

	it("reloads at once, without a check, when a version is already waiting", async () => {
		const u = fakeUpdates([]);
		await expect(runUpdate(u, stateFor(u, "1.3.0"), opts)).resolves.toBe(
			"reloading",
		);
		expect(u.checks).toBe(0);
		await vi.waitFor(() => expect(u.reload).toHaveBeenCalledTimes(1));
	});

	it("answers before it reloads (the reply must reach crb first)", async () => {
		vi.useFakeTimers();
		const u = fakeUpdates([]);
		await expect(
			runUpdate(u, stateFor(u, "1.3.0"), { reloadDelayMs: 200 }),
		).resolves.toBe("reloading");
		expect(u.reload).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(200);
		expect(u.reload).toHaveBeenCalledTimes(1);
	});

	it.each([
		["no_update", "up_to_date"],
		["throttled", "throttled"],
	] as const)("%s → %s, no reload", async (result, outcome) => {
		const u = fakeUpdates([result]);
		await expect(runUpdate(u, stateFor(u, null), opts)).resolves.toBe(outcome);
		expect(u.reload).not.toHaveBeenCalled();
	});

	it("a rejected check → error", async () => {
		const u = fakeUpdates([new Error("offline")]);
		await expect(runUpdate(u, stateFor(u, null), opts)).resolves.toBe("error");
		expect(u.reload).not.toHaveBeenCalled();
	});

	it("a failing waiting read → error", async () => {
		const u = fakeUpdates([]);
		const state = {
			waiting: () => Promise.reject(new Error("storage")),
			nextAvailable: () => new Promise<string>(() => {}),
		};
		await expect(runUpdate(u, state, opts)).resolves.toBe("error");
	});

	it("gives up with error when the download never arrives", async () => {
		vi.useFakeTimers();
		const u = fakeUpdates(["update_available"]);
		const outcome = runUpdate(u, stateFor(u, null), {
			timeoutMs: 1000,
			reloadDelayMs: 0,
		});
		await vi.advanceTimersByTimeAsync(1000);
		await expect(outcome).resolves.toBe("error");
		expect(u.reload).not.toHaveBeenCalled();
	});
});

describe("availableWaiters", () => {
	it("resolves every waiter on the next notify, and only that one", async () => {
		const w = availableWaiters();
		const a = w.next();
		const b = w.next();
		w.notify("1.3.0");
		await expect(a).resolves.toBe("1.3.0");
		await expect(b).resolves.toBe("1.3.0");
		const c = w.next();
		w.notify("1.4.0");
		await expect(c).resolves.toBe("1.4.0");
	});
});
