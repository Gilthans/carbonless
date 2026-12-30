/**
 * The Undo toast of "Move to another chapter" (CAR-539, plan call 4): "Moved
 * <file>" with Undo, for UNDO_MS (the glossary's), at the bottom of the
 * window. Undo writes the moves that put every moved row back in the
 * chapter it was in, as a second change of the reviewer's. When that
 * write is refused (the split changed underneath: the chapter is gone, a
 * new head), the toast says the move couldn't be undone and the lines stay
 * where the server has them.
 */
import { ArrowRightIcon, BookIcon, XIcon } from "@primer/octicons-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { PlaceBody } from "../../shared/chapters";
import { UNDO_MS } from "../glossary/UndoToast";
import { Spinner } from "../Spinner";
import { ToastSlot } from "../Toasts";
import { Tooltip } from "../Tooltip";
import { useMoveLines } from "./useChapters";

export { UNDO_MS };

interface Offer {
	undo: PlaceBody["moves"];
	head: string;
}

let offered: Offer | null = null;
const listeners = new Set<() => void>();
const set = (next: Offer | null) => {
	offered = next;
	for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const get = () => offered;

/** Offers Undo for a move just stored on `head`: `undo` puts its rows back. */
export const offerMoveUndo = (undo: PlaceBody["moves"], head: string): void =>
	set({ undo, head });

/** The file a move moved, by its last path segment. */
const nameOf = (offer: Offer): string => {
	const path = offer.undo[0]?.files[0]?.path ?? "";
	return path.slice(path.lastIndexOf("/") + 1);
};

/** Mounted once on Files changed. */
export function MoveUndoToast() {
	const offer = useSyncExternalStore(subscribe, get, get);
	const move = useMoveLines();
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		setFailed(false);
		if (!offer) return;
		const timer = window.setTimeout(() => {
			if (get() === offer) set(null);
		}, UNDO_MS);
		return () => window.clearTimeout(timer);
	}, [offer]);
	useEffect(() => () => set(null), []);
	if (!offer) return null;
	const undo = () => {
		if (offer.undo.length === 0) return;
		move.mutate(
			{ head: offer.head, moves: offer.undo },
			{
				onSuccess: () => {
					if (get() === offer) set(null);
				},
				onError: () => setFailed(true),
			},
		);
	};
	const name = nameOf(offer);
	return (
		<ToastSlot>
			<div
				role="status"
				data-testid="chapter-move-toast"
				data-failed={failed || undefined}
				aria-busy={move.isPending || undefined}
				className="pointer-events-auto flex min-h-12 w-full items-center gap-2 rounded-lg border border-edge bg-overlay py-1 pr-1 pl-3 text-sm text-ink shadow-float"
			>
				{/* The spinner takes the icons' place: nothing moves. */}
				<span className="flex w-7 shrink-0 items-center justify-center text-muted">
					{move.isPending ? (
						<Spinner label="Undoing the move" size={16} />
					) : (
						<>
							<BookIcon size={14} aria-hidden />
							<ArrowRightIcon size={10} aria-hidden />
						</>
					)}
				</span>
				<span className={`min-w-0 flex-1 truncate ${failed ? "text-bad" : ""}`}>
					{failed ? "Couldn't undo moving " : "Moved "}
					<b className="font-mono font-semibold">{name}</b>
				</span>
				{!failed && offer.undo.length > 0 && (
					<button
						type="button"
						onClick={undo}
						disabled={move.isPending}
						className="flex h-10 shrink-0 items-center rounded-md px-3 text-sm font-semibold text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint"
					>
						Undo
					</button>
				)}
				<Tooltip content="Dismiss" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Dismiss"
							onClick={() => set(null)}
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
