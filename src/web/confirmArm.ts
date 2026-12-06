import { useEffect, useRef, useState } from "react";

/** Asking "…? click again": pending the second click (warning tone). */
export const ARMED_TONE = "border-warn bg-warn/20 text-warn";

/**
 * How long an action ignores clicks after it changes under the pointer
 * (another action swapped in, or its question just showed): a double
 * click's second click was meant for what was there before.
 */
export const UNDO_ARM_MS = 500;

/** How long an armed item waits for its second click before it disarms. */
export const CONFIRM_MS = 4_000;

/**
 * Confirm on second click among a few items (a menu's): `press(key)` arms
 * that item (and disarms any other), and only a second press of the armed
 * one, once UNDO_ARM_MS has passed, says to act. It disarms on its own
 * after CONFIRM_MS, or on `disarm()` (leaving the item, Escape); unmounting
 * (the menu closing) forgets it.
 */
export function useConfirmArm<K extends string>(timeoutMs = CONFIRM_MS) {
	const [armed, setArmed] = useState<K | null>(null);
	const armedAt = useRef(0);
	useEffect(() => {
		if (armed === null) return;
		const t = setTimeout(() => setArmed(null), timeoutMs);
		return () => clearTimeout(t);
	}, [armed, timeoutMs]);
	/** True when this press confirms: act now. */
	const press = (key: K): boolean => {
		const now = performance.now();
		if (armed !== key) {
			armedAt.current = now;
			setArmed(key);
			return false;
		}
		if (now < armedAt.current + UNDO_ARM_MS) return false;
		setArmed(null);
		return true;
	};
	return {
		armed,
		press,
		disarm: () => setArmed(null),
		/** When the armed item takes its second click (`performance.now()`), for tests. */
		clicksFrom: armed === null ? undefined : armedAt.current + UNDO_ARM_MS,
	};
}
