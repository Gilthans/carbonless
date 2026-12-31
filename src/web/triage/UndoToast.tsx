import { PencilIcon } from "@primer/octicons-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useState,
	useSyncExternalStore,
} from "react";
import { Spinner } from "../Spinner";
import { UndoButton, useUndoWindow } from "../settings/confirmUndo";
import { ErrorToast, ToastSlot } from "../Toasts";
import type { Triage, Undoable } from "./useTriage";

let offered: Undoable | null = null;
const listeners = new Set<() => void>();
const set = (next: Undoable | null) => {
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

/** Offers Undo for a change of the triage just saved, in place of the one before. */
export const offerTriageUndo = (undo: Undoable): void => set(undo);

/**
 * "Changed <what>" with Undo for a few seconds, after each edit of the
 * triage (CAR-604). Undo saves what was there before as another edit; one
 * the server refuses says why. Mounted once, by the Overview.
 */
export function TriageUndoToast({ triage }: { triage: Triage }): ReactNode {
	const offer = useSyncExternalStore(subscribe, get, get);
	const [out, setOut] = useState<Undoable | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const undoing = offer !== null && out === offer;
	useUndoWindow(undoing ? null : offer, () => set(null));
	useEffect(() => () => set(null), []);
	const undo = useCallback(() => {
		const mine = get();
		if (!mine) return;
		setOut(mine);
		setFailed(null);
		triage
			.edit(mine.change)
			.catch((error: Error) => setFailed(error.message))
			.finally(() => {
				setOut(null);
				if (get() === mine) set(null);
			});
	}, [triage]);
	return (
		<>
			{failed && (
				<ErrorToast
					testId="triage-undo-failed"
					text={failed}
					onDismiss={() => setFailed(null)}
				/>
			)}
			{offer && (
				<ToastSlot>
					<div
						role="status"
						data-testid="triage-undo-toast"
						className="pointer-events-auto flex min-h-12 w-full items-center gap-2 rounded-lg border border-edge bg-overlay py-1 pr-1 pl-3 text-sm text-ink shadow-float"
					>
						{/* The spinner takes the icon's place: nothing moves. */}
						<span className="flex w-4 shrink-0 justify-center text-muted">
							{undoing ? (
								<Spinner label="Undoing" size={16} />
							) : (
								<PencilIcon size={16} aria-hidden />
							)}
						</span>
						<span className="min-w-0 flex-1 truncate">
							Changed <b className="font-semibold">{offer.what}</b>
						</span>
						{!undoing && (
							<UndoButton
								onUndo={undo}
								what={offer.what}
								testId="triage-undo"
							/>
						)}
					</div>
				</ToastSlot>
			)}
		</>
	);
}
