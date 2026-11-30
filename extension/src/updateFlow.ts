/**
 * Update now: what the right-click item and crb's Update button run.
 *
 * MV3 updates: Chrome polls the store every few hours and installs a
 * downloaded version once the extension is idle (no worker running, no
 * page or frame of it open). When it can't, it fires onUpdateAvailable and
 * the version waits. So Update now either reloads into a waiting version,
 * or asks Chrome to check, and reloads once the download is in
 * (`update_available` only means it started: reloading then reloads the
 * old version).
 */
import type { UpdateOutcome } from "../../src/shared/extension";

export type CheckResult = "update_available" | "no_update" | "throttled";

/** Chrome's update calls, behind one seam (updates.ts; the e2e build swaps in updates.test-impl.ts). */
export interface Updates {
	check(): Promise<CheckResult>;
	/** Registers the onUpdateAvailable listener (once, at the worker's top level). */
	onAvailable(cb: (version: string) => void): void;
	reload(): void;
}

export interface UpdateState {
	/** The version Chrome holds back, if any (storage). */
	waiting(): Promise<string | null>;
	/** The next onUpdateAvailable's version (availableWaiters().next). */
	nextAvailable(): Promise<string>;
}

export interface RunOptions {
	/** How long to wait for the download after `update_available`. */
	timeoutMs?: number;
	/** The reply goes out before the reload ends this worker. */
	reloadDelayMs?: number;
}

/** Under a service worker's 30 s idle limit. */
const TIMEOUT_MS = 25_000;
const RELOAD_DELAY_MS = 250;

function within<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no update arrived")), ms);
		p.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e: unknown) => {
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

/** Runs Update now; resolves with the outcome before any reload happens. */
export async function runUpdate(
	u: Updates,
	state: UpdateState,
	{ timeoutMs = TIMEOUT_MS, reloadDelayMs = RELOAD_DELAY_MS }: RunOptions = {},
): Promise<UpdateOutcome> {
	const reloadSoon = (): UpdateOutcome => {
		setTimeout(() => u.reload(), reloadDelayMs);
		return "reloading";
	};
	try {
		// Listen first: the download can land while waiting is read or
		// before check() resolves, and Chrome won't announce it again.
		const arrived = state.nextAvailable();
		if (await state.waiting()) return reloadSoon();
		const result = await u.check();
		if (result === "no_update") return "up_to_date";
		if (result === "throttled") return "throttled";
		try {
			await within(arrived, timeoutMs);
		} catch {
			// One last look: the worker stores what this run didn't hear.
			if (await state.waiting()) return reloadSoon();
			return "error";
		}
		return reloadSoon();
	} catch {
		return "error";
	}
}

/** onUpdateAvailable as promises: `next()` resolves on the next `notify`. */
export function availableWaiters() {
	let waiting: ((version: string) => void)[] = [];
	return {
		notify(version: string) {
			const now = waiting;
			waiting = [];
			for (const resolve of now) resolve(version);
		},
		next(): Promise<string> {
			return new Promise((resolve) => waiting.push(resolve));
		},
	};
}
