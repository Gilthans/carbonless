import { BookIcon, TrashIcon, XIcon } from "@primer/octicons-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { BookRef, GlossaryEntry } from "../../shared/glossary";
import { ToastSlot } from "../Toasts";
import { Tooltip } from "../Tooltip";
import { bookIds, useDefine, useRestoreBook } from "./api";

/** How long Undo stays offered after a delete. */
export const UNDO_MS = 10_000;

/**
 * What the panel deleted last: an entry as it was (Undo defines it again,
 * into the same books), or a book (CAR-377; Undo restores it).
 */
type Deleted =
	| { kind: "entry"; entry: GlossaryEntry }
	| { kind: "book"; book: BookRef };
let deleted: Deleted | null = null;
const listeners = new Set<() => void>();
const set = (next: Deleted | null) => {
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
export const offerUndo = (entry: GlossaryEntry): void =>
	set({ kind: "entry", entry });

/** Offers Undo for `book`, just deleted. */
export const offerBookUndo = (book: BookRef): void =>
	set({ kind: "book", book });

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
	const restoreBook = useRestoreBook();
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
	const done = {
		onSuccess: () => {
			if (get() === entry) set(null);
		},
		onError: () => setFailed(true),
	};
	const undo = () => {
		if (entry.kind === "book") {
			restoreBook.mutate(entry.book.id, done);
			return;
		}
		const e = entry.entry;
		define.mutate(
			{
				id: e.id,
				term: e.term,
				synonyms: e.synonyms,
				definition: e.definition,
				restore: true,
				// Back into the same books (none: This review).
				books: bookIds(e.books),
			},
			done,
		);
	};
	const name = entry.kind === "book" ? entry.book.name : entry.entry.term;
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
					{entry.kind === "book" && (
						<BookIcon size={14} aria-hidden className="mr-0.5 inline" />
					)}
					<b
						className={`font-semibold ${entry.kind === "entry" ? "font-mono" : ""}`}
					>
						{name}
					</b>
				</span>
				<button
					type="button"
					onClick={undo}
					disabled={define.isPending || restoreBook.isPending}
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
