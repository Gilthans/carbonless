/**
 * The right-hand drawer's frame, shared by the review conversation and the
 * glossary (one at a time, in the same slot): docked on the right at full
 * height on a desktop (pushing the page on a wide one, over it below
 * DRAWER_PUSH, under the page's pinned top), full screen on a phone (a
 * modal dialog: Tab keeps to it). Escape closes it.
 */
import {
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useLayoutEffect,
} from "react";
import { NOT_PHONE, useMedia } from "./useMedia";

/** From here up the drawer pushes the page narrower; below, it overlays (a phone: full screen). */
export const DRAWER_PUSH = "(min-width: 1024px)";
/** The drawer's width beside the page (desktop). */
export const DRAWER_WIDTH = "clamp(360px, 40vw, 480px)";

export type DrawerMode = "push" | "overlay" | "phone";

/**
 * Where an open drawer goes (null while closed); docked, the fixed things
 * on the right (toasts, notices, the Files button) keep clear of it
 * (`--drawer-push`).
 */
export function useDrawerMode(open: boolean): DrawerMode | null {
	const wide = useMedia(DRAWER_PUSH);
	const desktop = useMedia(NOT_PHONE);
	const mode = !open ? null : wide ? "push" : desktop ? "overlay" : "phone";
	const docked = mode === "push" || mode === "overlay";
	useEffect(() => {
		if (!docked) return;
		const root = document.documentElement;
		root.style.setProperty("--drawer-push", DRAWER_WIDTH);
		return () => {
			root.style.removeProperty("--drawer-push");
		};
	}, [docked]);
	return mode;
}

/**
 * Where the page's pinned top (the join and find bars, the header, as
 * much of it as is on screen) ends: an overlaid drawer starts below it, so
 * the chip, Refresh, Settings and Find stay in reach. Followed on scroll
 * and resize, once a frame.
 */
function usePinnedTop(on: boolean, panel: RefObject<HTMLElement | null>): void {
	useLayoutEffect(() => {
		const el = panel.current;
		if (!on || !el) return;
		let frame = 0;
		// Straight onto the element: no render per scroll frame, never a frame late.
		const measure = () => {
			frame = 0;
			let b = 0;
			for (const pinned of document.querySelectorAll<HTMLElement>(
				"[data-pinned-top], [data-app-header]",
			)) {
				if (pinned.hidden) continue;
				b = Math.max(b, pinned.getBoundingClientRect().bottom);
			}
			const top = `${Math.max(0, Math.round(b))}px`;
			if (el.style.top !== top) el.style.top = top;
		};
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(measure);
		};
		measure();
		window.addEventListener("scroll", schedule, { passive: true });
		window.addEventListener("resize", schedule);
		const observer =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(schedule);
		for (const pinned of document.querySelectorAll(
			"[data-pinned-top], [data-app-header]",
		)) {
			observer?.observe(pinned);
		}
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("scroll", schedule);
			window.removeEventListener("resize", schedule);
			observer?.disconnect();
			el.style.removeProperty("top");
		};
	}, [on, panel]);
}

/** The docked drawer on screen, if any (the selection bar keeps left of it). */
export const dockedDrawer = (): HTMLElement | null =>
	document.querySelector<HTMLElement>('[data-drawer]:not([data-mode="phone"])');

/** The drawer's frame: its `aside`, by mode, with Escape and a phone's Tab trap. */
export function DrawerShell(props: {
	id: string;
	label: string;
	testId?: string;
	panel: RefObject<HTMLElement | null>;
	/** The left edge's colour (a token class). */
	edge: string;
	onClose: () => void;
	children: ReactNode;
}) {
	const phone = !useMedia(NOT_PHONE);
	const push = useMedia(DRAWER_PUSH);
	const { panel } = props;
	// Over the page (a narrower desktop): below its pinned top, never over the header's buttons.
	usePinnedTop(!phone && !push, panel);
	const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
		if (e.defaultPrevented) return;
		if (e.key === "Escape") {
			e.preventDefault();
			props.onClose();
			return;
		}
		// A phone's drawer is modal: Tab keeps to it.
		if (e.key !== "Tab" || !phone) return;
		const focusable = [
			...(panel.current?.querySelectorAll<HTMLElement>(
				'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
			) ?? []),
		];
		const first = focusable[0];
		const last = focusable.at(-1);
		if (!first || !last) return;
		const at = document.activeElement;
		if (e.shiftKey && (at === first || at === panel.current)) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && at === last) {
			e.preventDefault();
			first.focus();
		}
	};
	return (
		<aside
			ref={panel}
			id={props.id}
			data-testid={props.testId ?? props.id}
			data-drawer=""
			data-mode={phone ? "phone" : push ? "push" : "overlay"}
			{...(phone
				? { role: "dialog", "aria-modal": true }
				: { role: "complementary" })}
			aria-label={props.label}
			tabIndex={-1}
			onKeyDown={onKeyDown}
			style={phone ? undefined : { width: DRAWER_WIDTH }}
			className={`fixed z-40 flex flex-col bg-surface outline-none ${
				phone
					? "inset-0"
					: `inset-y-0 right-0 border-l ${props.edge} ${push ? "" : "shadow-float"}`
			}`}
		>
			{props.children}
		</aside>
	);
}
