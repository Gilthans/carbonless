/**
 * Polling in a hidden tab (CAR-421). The owner, 2026-12-02: "instead of
 * pause, let's reduce frequency". Review tabs left open in the background
 * were most of crb's requests (the agent's join poll every 15 s, overnight
 * too).
 *
 * - A poll (a query's `refetchInterval`) skips its ticks while the tab is
 *   hidden: TanStack Query's default (`refetchIntervalInBackground`
 *   false). Keep it so: a review route opens a closed review and may ask
 *   GitHub, which a tab nobody looks at doesn't need.
 * - What must still be heard while hidden reads on `useHiddenTick`: once
 *   every HIDDEN_POLL_MS of a hidden spell, never at the hide itself (the
 *   visible tab's poll has just read it), from a fresh interval each spell.
 * - Shown again (`installHiddenPolling`), every poll that missed a tick
 *   while hidden reads at once, then goes on at its own rate.
 */
import type { Query, QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

/**
 * How often a hidden tab reads what it must still hear. Under the agent's
 * page idle time (30 min, host.ts PAGE_IDLE_MS): the hidden tab's join
 * poll is what keeps a spawned buddy alive.
 */
export const HIDDEN_POLL_MS = 20 * 60_000;

const hiddenNow = () =>
	typeof document !== "undefined" && document.visibilityState === "hidden";

/** Ticks so far, every spell's (so each tick is new). */
let ticks = 0;
/** The current hidden spell's last tick; 0 while visible or before its first. */
let spellTick = 0;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

const emit = () => {
	for (const l of listeners) l();
};

function sync(): void {
	if (hiddenNow() && listeners.size > 0) {
		timer ??= setInterval(() => {
			ticks++;
			spellTick = ticks;
			emit();
		}, HIDDEN_POLL_MS);
		return;
	}
	if (timer !== undefined) clearInterval(timer);
	timer = undefined;
	if (!hiddenNow() && spellTick !== 0) {
		spellTick = 0;
		emit();
	}
}

function subscribe(listener: () => void): () => void {
	if (listeners.size === 0) document.addEventListener("visibilitychange", sync);
	listeners.add(listener);
	sync();
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) {
			document.removeEventListener("visibilitychange", sync);
		}
		sync();
	};
}

/**
 * The hidden spell's latest tick: 0 while the tab is visible and until
 * HIDDEN_POLL_MS of a hidden spell has passed, then a new number each
 * HIDDEN_POLL_MS (a fresh one every spell, so a query keyed on it never
 * finds an earlier spell's answer).
 */
export function useHiddenTick(): number {
	return useSyncExternalStore(
		subscribe,
		() => spellTick,
		() => 0,
	);
}

/** The shortest tick `query` polls at while visible, if it polls. */
function pollMs(query: Query): number | undefined {
	let min: number | undefined;
	for (const observer of query.observers) {
		const o = observer.options;
		// Polls hidden as well: missed nothing.
		if (o.refetchIntervalInBackground) continue;
		const enabled =
			typeof o.enabled === "function" ? o.enabled(query) : o.enabled;
		if (enabled === false) continue;
		const ms =
			typeof o.refetchInterval === "function"
				? o.refetchInterval(query)
				: o.refetchInterval;
		if (typeof ms === "number" && ms > 0 && ms !== Number.POSITIVE_INFINITY) {
			min = Math.min(min ?? ms, ms);
		}
	}
	return min;
}

/** Whether `query` polls and a tick of it went by since its last answer. */
function missedTick(query: Query, now: number): boolean {
	const ms = pollMs(query);
	if (ms === undefined) return false;
	const last = Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt);
	return now - last >= ms;
}

/**
 * Shown again, every active poll that missed a tick while hidden reads at
 * once (one already reading is joined, not restarted). Returns the
 * uninstall.
 */
export function installHiddenPolling(client: QueryClient): () => void {
	const shown = () => {
		if (hiddenNow()) return;
		const now = Date.now();
		void client.refetchQueries(
			{ type: "active", predicate: (q) => missedTick(q, now) },
			{ cancelRefetch: false },
		);
	};
	document.addEventListener("visibilitychange", shown);
	return () => document.removeEventListener("visibilitychange", shown);
}
