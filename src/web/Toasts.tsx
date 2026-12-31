import { AlertIcon, XIcon } from "@primer/octicons-react";
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "./Tooltip";

/**
 * Where toasts sit: fixed at the bottom of the window, left of the save
 * notices (SyncNotices sits right from md up), above the floating Files
 * button on a phone, and there above the save notices too (they share the
 * spot below md: `--sync-notices` is how far up they reach); several
 * stack upwards instead of covering each other. Beside the review
 * conversation's docked drawer (`--drawer-push`) they end left of it.
 * Where they would cover what a page marks KEEP_CLEAR they sit over it
 * (`--toast-lift`).
 */
const TOAST_PLACE =
	"pointer-events-none fixed inset-x-3 bottom-[max(5rem,var(--sync-notices,0px),var(--toast-lift,0px))] z-40 flex flex-col-reverse gap-2 sm:inset-x-auto sm:left-4 sm:w-96 sm:max-w-[calc(100vw-2rem-var(--drawer-push,0px))] md:bottom-[max(1rem,var(--toast-lift,0px))]";

/** On what no toast may cover: the triage's buttons, while Undo shows. */
const KEEP_CLEAR = "[data-toasts-clear]";
/** The room kept between the two. */
const CLEAR_GAP = 8;

/** Moves the toasts above what they would cover, or back to their place. */
function keepClear(el: HTMLElement) {
	el.style.removeProperty("--toast-lift");
	if (el.childElementCount === 0) return;
	const at = el.getBoundingClientRect();
	for (const kept of document.querySelectorAll(KEEP_CLEAR)) {
		const box = kept.getBoundingClientRect();
		// Hidden (another page shows), or beside, above or below them.
		if (box.height === 0) continue;
		if (box.right <= at.left || box.left >= at.right) continue;
		if (box.bottom <= at.top || box.top >= at.bottom) continue;
		const lift = window.innerHeight - box.top + CLEAR_GAP;
		// No room over it: they stay where they are.
		if (lift + at.height > window.innerHeight) continue;
		el.style.setProperty("--toast-lift", `${Math.ceil(lift)}px`);
		return;
	}
}

/**
 * How far up from the window's bottom the toasts reach while any shows
 * (0 without one): `--toast-clear` on the root, so a page can pad its end
 * by it and scroll its last controls clear (bars push, never cover).
 */
export const TOAST_CLEAR = "--toast-clear";

function publishClearance(el: HTMLElement) {
	const top = el.getBoundingClientRect().top;
	const clear =
		el.childElementCount > 0 ? Math.max(0, window.innerHeight - top) : 0;
	document.documentElement.style.setProperty(
		TOAST_CLEAR,
		`${Math.ceil(clear)}px`,
	);
}

const Stack = createContext<HTMLElement | null>(null);

/** The one place every page's toasts go (the new-head toast, the update toast). */
export function ToastStack(props: { children: ReactNode }) {
	const [el, setEl] = useState<HTMLElement | null>(null);
	useEffect(() => {
		if (!el) return;
		const update = () => {
			keepClear(el);
			publishClearance(el);
		};
		// Once a frame, as the page scrolls under them.
		let frame = 0;
		const onScroll = () => {
			if (el.childElementCount === 0 || frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				update();
			});
		};
		window.addEventListener("scroll", onScroll, { passive: true });
		// A toast coming or going, or growing (its notes, its progress).
		const children = new MutationObserver(update);
		children.observe(el, { childList: true, subtree: true });
		const size =
			typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
		size?.observe(el);
		window.addEventListener("resize", update);
		update();
		return () => {
			children.disconnect();
			size?.disconnect();
			window.removeEventListener("resize", update);
			window.removeEventListener("scroll", onScroll);
			cancelAnimationFrame(frame);
			document.documentElement.style.removeProperty(TOAST_CLEAR);
		};
	}, [el]);
	return (
		<Stack.Provider value={el}>
			{props.children}
			<div ref={setEl} data-testid="toast-stack" className={TOAST_PLACE} />
		</Stack.Provider>
	);
}

/** A toast, in the page's ToastStack; in a place of its own without one (component tests). */
export function ToastSlot(props: { children: ReactNode }) {
	const el = useContext(Stack);
	if (el) return createPortal(props.children, el);
	return <div className={TOAST_PLACE}>{props.children}</div>;
}

/** Something refused or failed, and why, until dismissed. */
export function ErrorToast(props: {
	text: string;
	testId: string;
	onDismiss: () => void;
	/** Where it is put right: a link after the text. */
	children?: ReactNode;
}) {
	return (
		<ToastSlot>
			<div
				role="alert"
				data-testid={props.testId}
				className="pointer-events-auto flex min-h-12 w-full items-center gap-2 rounded-lg border border-bad/60 bg-raised py-1 pr-1 pl-3 text-sm text-ink shadow-float"
			>
				<AlertIcon size={16} aria-hidden className="shrink-0 text-bad" />
				<span className="min-w-0 flex-1 break-words">
					{props.text}
					{props.children}
				</span>
				<Tooltip content="Dismiss" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Dismiss"
							onClick={props.onDismiss}
							className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-faint hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							<XIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			</div>
		</ToastSlot>
	);
}
