import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FetchStallError, repoWork, withRepoLock } from "./clone";

/*
 * CAR-596: a wait for a repo lock this process holds follows the hold's
 * clone or PR fetch (repoWork, under CAR-447's stall watch) rather than
 * the lock's 120 s: it waits while that work runs, however long, and a
 * waiter that adopts the work's kind fails with its failure. A holder
 * doing anything else keeps the bound, and a lock that is no longer the
 * hold's (a lost lock, a dead holder's) is never followed. The clock is
 * fake (Date too: the wait's deadline reads it); the work is a held
 * promise.
 */

/** The lock's default wait (LOCK_DEFAULTS): what used to end every wait. */
const OLD_BOUND_MS = 120_000;

/** `promise`'s outcome as it settles: its value or error. */
const watch = <T>(promise: Promise<T>) => {
	const state: { done: boolean; value?: T; error: Error | null } = {
		done: false,
		error: null,
	};
	promise.then(
		(value) => {
			state.value = value;
			state.done = true;
		},
		(error: Error) => {
			state.error = error;
			state.done = true;
		},
	);
	return state;
};

/** A promise and its settling. */
const held = <T = void>() => {
	let resolve: (value: T) => void = () => {};
	let reject: (error: Error) => void = () => {};
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

describe("a wait for a repo lock this process holds (CAR-596)", () => {
	let tmp: string;
	let path: string;

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "crb-lock-wait-"));
		path = join(tmp, "repo.git");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
		rmSync(tmp, { recursive: true, force: true });
	});

	/** Holds the lock while `inside` runs under it; once it is taken. */
	const hold = async (inside: () => Promise<unknown>) => {
		const state = watch(withRepoLock(path, inside));
		await vi.waitFor(() => expect(existsSync(`${path}.lock`)).toBe(true));
		return state;
	};

	/**
	 * Moves the clock `ms` in steps of 10 s, each one a look of the waiter
	 * (its 100 ms sleep is the only fake timer: it is due again once the
	 * look is done), or until it settles.
	 */
	const pass = async (ms: number, waiter: { done: boolean }) => {
		for (let moved = 0; moved < ms && !waiter.done; moved += 10_000) {
			vi.advanceTimersByTime(10_000);
			await vi.waitFor(() =>
				expect(waiter.done || vi.getTimerCount() > 0).toBe(true),
			);
		}
	};

	it("waits past the old 120 s while the hold's clone or fetch runs, and gets the lock once it ends", async () => {
		const work = held();
		const done = held();
		const holder = await hold(async () => {
			await repoWork(path, "fetch", () => work.promise);
			await done.promise;
		});
		const waiter = watch(withRepoLock(path, async () => "got it"));
		await pass(3 * OLD_BOUND_MS, waiter);
		expect(waiter.done).toBe(false);
		// The work ends; what the holder does after it is timed again.
		work.resolve();
		done.resolve();
		await vi.waitFor(() => expect(holder.done).toBe(true));
		await vi.waitFor(() => expect(waiter.done).toBe(true));
		expect(waiter.error).toBeNull();
		expect(waiter.value).toBe("got it");
	});

	it("a holder doing anything else keeps the bound, its work over too", async () => {
		const work = held();
		const done = held();
		await hold(async () => {
			await repoWork(path, "clone", () => work.promise);
			// Under the lock, after its clone: not followed.
			await done.promise;
		});
		const waiter = watch(withRepoLock(path, async () => "got it"));
		await pass(2 * OLD_BOUND_MS, waiter);
		expect(waiter.done).toBe(false);
		work.resolve();
		// 120 s from the work's end, not from the wait's start.
		await pass(OLD_BOUND_MS - 20_000, waiter);
		expect(waiter.done).toBe(false);
		await pass(40_000, waiter);
		expect(waiter.done).toBe(true);
		expect(waiter.error?.message).toMatch(
			new RegExp(`crb \\(pid ${process.pid}\\) is still using the repo`),
		);
		done.resolve();
	});

	it("a waiter that adopts the work's kind fails with its failure, without taking the lock; another takes it", async () => {
		const work = held();
		const holder = await hold(() =>
			repoWork(path, "clone", () => work.promise),
		);
		const adopting = watch(
			withRepoLock(path, async () => "cloned again", { adopt: ["clone"] }),
		);
		const other = watch(
			withRepoLock(path, async () => "got it", { adopt: ["fetch"] }),
		);
		await pass(OLD_BOUND_MS + 10_000, adopting);
		expect(adopting.done).toBe(false);
		const stall = new FetchStallError("the repo");
		work.reject(stall);
		await vi.waitFor(() => expect(holder.done).toBe(true));
		expect(holder.error).toBe(stall);
		await vi.waitFor(() => expect(adopting.done && other.done).toBe(true));
		expect(adopting.error).toBe(stall);
		expect(other.error).toBeNull();
		expect(other.value).toBe("got it");
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	it("a fetch's failure is what it says of its result, never a rejection", async () => {
		const stall = new FetchStallError();
		const stalled = held<{ stalled: boolean }>();
		const holder = await hold(() =>
			repoWork(
				path,
				"fetch",
				() => stalled.promise,
				(r) => (r.stalled ? stall : null),
			),
		);
		const waiter = watch(
			withRepoLock(path, async () => "got it", { adopt: ["fetch"] }),
		);
		await pass(10_000, waiter);
		stalled.resolve({ stalled: true });
		await vi.waitFor(() => expect(holder.done && waiter.done).toBe(true));
		expect(waiter.error).toBe(stall);
		// Seen only while held: a waiter that came after it isn't told.
		await expect(
			withRepoLock(path, async () => "got it", { adopt: ["fetch"] }),
		).resolves.toBe("got it");

		const work = held();
		const rejecting = await hold(() =>
			repoWork(
				path,
				"fetch",
				() => work.promise,
				() => null,
			),
		);
		const other = watch(
			withRepoLock(path, async () => "got it", { adopt: ["fetch"] }),
		);
		await pass(10_000, other);
		work.reject(new Error("boom"));
		await vi.waitFor(() => expect(rejecting.done && other.done).toBe(true));
		expect(other.value).toBe("got it");
	});

	it("a lock that is no longer the hold's is never followed: a dead holder's is taken", async () => {
		const work = held();
		const holder = await hold(() =>
			repoWork(path, "fetch", () => work.promise),
		);
		const waiter = watch(withRepoLock(path, async () => "got it"));
		await pass(20_000, waiter);
		expect(waiter.done).toBe(false);
		// The lock is lost: now a process on this host that is gone has it.
		writeFileSync(`${path}.lock`, `${hostname()} 2147483646 x\n`);
		await pass(10_000, waiter);
		await vi.waitFor(() => expect(waiter.done).toBe(true));
		expect(waiter.error).toBeNull();
		expect(waiter.value).toBe("got it");
		work.resolve();
		await vi.waitFor(() => expect(holder.done).toBe(true));
	});
});
