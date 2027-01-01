import { PencilIcon } from "@primer/octicons-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { Target } from "../../shared/triage";
import { Spinner } from "../Spinner";
import { UndoButton, useUndoWindow } from "../settings/confirmUndo";
import { ErrorToast, ToastSlot } from "../Toasts";
import { focusField, focusLost } from "./focusField";
import { undoOffer } from "./undoOffer";
import type { Triage, Undoable } from "./useTriage";

/** An item brought back or taken out has no field: the keyboard goes to the item. */
const toField = ({ change }: Undoable) =>
	focusField(
		change.target as Target,
		"field" in change ? (change.field ?? "") : "presence",
	);

/**
 * "Changed <what>" with Undo for a few seconds, after each edit of the
 * triage (CAR-604). Undo saves what was there before as another edit; one
 * the server refuses says why. Mounted once, by the Overview.
 */
export function TriageUndoToast({ triage }: { triage: Triage }): ReactNode {
	const offer = useSyncExternalStore(
		undoOffer.subscribe,
		undoOffer.get,
		undoOffer.get,
	);
	const [out, setOut] = useState<Undoable | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const undoing = offer !== null && out === offer;
	const toast = useRef<HTMLDivElement>(null);
	const focused = () =>
		toast.current?.contains(document.activeElement) === true;
	useUndoWindow(undoing ? null : offer, () => {
		const back = offer && focused();
		undoOffer.clear();
		if (back) toField(offer);
	});
	useEffect(() => () => undoOffer.clear(), []);
	const undo = useCallback(() => {
		const mine = undoOffer.get();
		if (!mine) return;
		const had = toast.current?.contains(document.activeElement) === true;
		setOut(mine);
		setFailed(null);
		triage
			.edit(mine.change, undefined, mine.reads)
			.catch((error: Error) => setFailed(error.message))
			.finally(() => {
				setOut(null);
				if (undoOffer.get() === mine) undoOffer.clear();
				// The button is gone, the keyboard with it: on to what it changed.
				if (had && focusLost()) toField(mine);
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
						ref={toast}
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
