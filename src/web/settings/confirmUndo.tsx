import { useEffect, useRef } from "react";
import { Tooltip } from "../Tooltip";

/**
 * Settings' two-press destructive actions (One-tap questions' Remove and
 * Reset, the Overview's Reset to default): the first press asks in place
 * ("Remove?", "Reset?"), the second does it, then Undo shows for a few
 * seconds. The timings, the button style and the Undo button are shared.
 */

/** How long "Remove?"/"Reset?" waits for the second press. */
export const CONFIRM_MS = 4000;
/** How long Undo shows after a remove or a reset. */
export const UNDO_MS = 6000;

export const TEXT_BUTTON =
	"inline-flex h-10 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent";

/**
 * While `active`, a confirmation ends (`cancel`) after CONFIRM_MS, on
 * Escape, or on a press anywhere but a `[data-confirm]` element.
 * `onEscape` runs first on Escape (a caller's focus plan).
 */
export function useConfirmWindow(
	active: unknown,
	cancel: () => void,
	onEscape?: () => void,
): void {
	const latest = useRef({ cancel, onEscape });
	latest.current = { cancel, onEscape };
	useEffect(() => {
		if (!active) return;
		const t = setTimeout(() => latest.current.cancel(), CONFIRM_MS);
		const key = (e: globalThis.KeyboardEvent) => {
			if (e.key !== "Escape") return;
			latest.current.onEscape?.();
			latest.current.cancel();
		};
		const press = (e: PointerEvent) => {
			const target = e.target as Element | null;
			if (!target?.closest?.("[data-confirm]")) latest.current.cancel();
		};
		document.addEventListener("keydown", key);
		document.addEventListener("pointerdown", press, true);
		return () => {
			clearTimeout(t);
			document.removeEventListener("keydown", key);
			document.removeEventListener("pointerdown", press, true);
		};
	}, [active]);
}

/** Runs `end` UNDO_MS after `active` (an Undo offer) appears or changes. */
export function useUndoWindow(active: unknown, end: () => void): void {
	const latest = useRef(end);
	latest.current = end;
	useEffect(() => {
		if (!active) return;
		const t = setTimeout(() => latest.current(), UNDO_MS);
		return () => clearTimeout(t);
	}, [active]);
}

/** Undo; `blocked`: why it can't now (a list is full), as Add says it. */
export function UndoButton(props: {
	onUndo: () => void;
	what: string;
	blocked?: string | null;
	testId?: string;
}) {
	const blocked = props.blocked ?? null;
	return (
		<Tooltip
			content={blocked ?? ""}
			describe={blocked !== null}
			lazy={!blocked}
		>
			{(trigger) => (
				<button
					type="button"
					{...(blocked ? trigger : {})}
					data-testid={props.testId ?? "one-tap-undo"}
					aria-label={`Undo: ${props.what}`}
					aria-disabled={blocked ? true : undefined}
					onClick={props.onUndo}
					className={`${TEXT_BUTTON} ${
						blocked ? "text-faint" : "text-link hover:bg-overlay"
					}`}
				>
					Undo
				</button>
			)}
		</Tooltip>
	);
}
