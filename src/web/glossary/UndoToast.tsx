import { TrashIcon, XIcon } from "@primer/octicons-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { GlossaryEntry } from "../../shared/glossary";
import { ToastSlot } from "../Toasts";
import { Tooltip } from "../Tooltip";
import { useDefine } from "./api";

/** How long Undo stays offered after a delete. */
export const UNDO_MS = 10_000;

/** The entry last deleted from the panel, as it was (Undo defines it again). */
let deleted: GlossaryEntry | null = null;
const listeners = new Set<() => void>();
const set = (next: GlossaryEntry | null) => {
	deleted = next;
	for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const get = () => deleted;

/** Offers Undo for `entry`, just deleted. */
export const offerUndo = (entry: GlossaryEntry): void => set(entry);

/**
 * "Deleted <term>" with Undo, at the bottom of the window (a toast, never
 * a confirm dialog). Undo writes a `glossary-defined` with the entry's id,
 * its last content and `restore`, which brings it back as it was (an
 * agent's entry stays the agent's). Goes by itself after
 * UNDO_MS, or with a newer delete.
 */
export function GlossaryUndoToast() {
	const entry = useSyncExternalStore(subscribe, get, get);
	const define = useDefine();
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		setFailed(false);
		if (!entry) return;
		const timer = window.setTimeout(() => {
			if (get() === entry) set(null);
		}, UNDO_MS);
		return () => window.clearTimeout(timer);
	}, [entry]);
	useEffect(() => () => set(null), []);
	if (!entry) return null;
	const undo = () => {
		define.mutate(
			{
				id: entry.id,
				term: entry.term,
				synonyms: entry.synonyms,
				definition: entry.definition,
				restore: true,
			},
			{
				onSuccess: () => {
					if (get() === entry) set(null);
				},
				onError: () => setFailed(true),
			},
		);
	};
	return (
		<ToastSlot>
			<div
				role="status"
				data-testid="glossary-undo-toast"
				className="pointer-events-auto flex min-h-12 w-full items-center gap-2 rounded-lg border border-edge bg-overlay py-1 pr-1 pl-3 text-sm text-ink shadow-float"
			>
				<TrashIcon size={16} aria-hidden className="shrink-0 text-muted" />
				<span className="min-w-0 flex-1 truncate">
					{failed ? "Couldn't restore " : "Deleted "}
					<b className="font-mono font-semibold">{entry.term}</b>
				</span>
				<button
					type="button"
					onClick={undo}
					disabled={define.isPending}
					className="flex h-10 shrink-0 items-center rounded-md px-3 text-sm font-semibold text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint"
				>
					Undo
				</button>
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
