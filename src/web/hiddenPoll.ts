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
 * How often a hidden tab reads what it must still hear, by the wall clock.
 * Well under the agent's page idle time (AGENT_PAGE_IDLE_MS, 30 min): the
 * hidden tab's join poll is what keeps a spawned buddy alive
 * (hiddenPoll.test.ts ties the two, with HIDDEN_CHECK_MS and the retries).
 */
export const HIDDEN_POLL_MS = 20 * 60_000;

/**
 * How often a hidden tab checks the wall clock (no request): a timer
 * doesn't count a machine's sleep, so a tick is due by `Date.now()`, never
 * by a long timer.
 */
export const HIDDEN_CHECK_MS = 60_000;

/** A hidden read that fails is tried again this many times, these apart. */
export const HIDDEN_READ_RETRIES = 2;
export const HIDDEN_RETRY_MS = 15_000;

const hiddenNow = () =>
	typeof document !== "undefined" && document.visibilityState === "hidden";

/** Ticks so far, every spell's (so each tick is new). */
let ticks = 0;
/** The current hidden spell's last tick; 0 while visible or before its first. */
let spellTick = 0;
/**
 * When the hidden spell began, or its last tick: the next is due
 * HIDDEN_POLL_MS after it (wall clock). Kept across a remount while hidden.
 */
let since: number | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

const emit = () => {
	for (const l of listeners) l();
};

function check(): void {
	if (since === null || Date.now() - since < HIDDEN_POLL_MS) return;
	since = Date.now();
	ticks++;
	spellTick = ticks;
	emit();
}

function stopTimer(): void {
	if (timer !== undefined) clearInterval(timer);
	timer = undefined;
}

function sync(): void {
	if (!hiddenNow()) {
		stopTimer();
		since = null;
		if (spellTick !== 0) {
			spellTick = 0;
			emit();
		}
		return;
	}
	if (listeners.size === 0) {
		stopTimer();
		return;
	}
	// A clock set back never pushes the tick out.
	if (since === null || since > Date.now()) since = Date.now();
	timer ??= setInterval(check, HIDDEN_CHECK_MS);
	// A timer late by a sleep: due already.
	check();
}

function subscribe(listener: () => void): () => void {
	if (listeners.size === 0) document.addEventListener("visibilitychange", sync);
	listeners.add(listener);
	sync();
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) {
			document.removeEventListener("visibilitychange", sync);
			// Nobody hears the tab come back: the next subscriber starts with
			// no tick (and a spell start kept only while still hidden).
			spellTick = 0;
		}
		sync();
	};
}

/**
 * The hidden spell's latest tick: 0 while the tab is visible and until
 * HIDDEN_POLL_MS of a hidden spell has passed (by the wall clock, checked
 * every HIDDEN_CHECK_MS), then a new number each HIDDEN_POLL_MS (a fresh
 * one every spell, so a query keyed on it never finds an earlier spell's
 * answer).
 */
export function useHiddenTick(): number {
	return useSyncExternalStore(
		subscribe,
		() => spellTick,
		() => 0,
	);
}

/**
 * `read`, tried again up to HIDDEN_READ_RETRIES times HIDDEN_RETRY_MS apart
 * when it fails: a hidden tab's read is its only one for HIDDEN_POLL_MS
 * (TanStack's own retries wait for the tab to be seen).
 */
export async function hiddenRead<T>(read: () => Promise<T>): Promise<T> {
	for (let tries = 0; ; tries++) {
		try {
			return await read();
		} catch (error) {
			if (tries >= HIDDEN_READ_RETRIES) throw error;
			await new Promise((done) => setTimeout(done, HIDDEN_RETRY_MS));
		}
	}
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
