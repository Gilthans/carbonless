import type { Icon } from "@primer/octicons-react";
import {
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
} from "react";

const DIALOG_GAP = 4;
const DIALOG_MARGIN = 8;

/**
 * A confirm by the button that asks it ("Delete this comment?", "Reset to
 * preset?"): Cancel focused, Escape or a click outside cancels too. Modal
 * where the browser can (above any card that clips), placed under the
 * button, or over it near the bottom.
 */
export function ConfirmPopover(props: {
	anchor: RefObject<HTMLElement | null>;
	title: string;
	/** A line under the title (describes the dialog). */
	note?: ReactNode;
	/** The dialog's test id. */
	testId?: string;
	confirm: {
		label: string;
		icon: Icon;
		tone: "bad" | "accent";
		testId?: string;
	};
	onCancel: () => void;
	onConfirm: () => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const cancelButton = useRef<HTMLButtonElement>(null);
	/** The press began on the backdrop (not a drag out of the dialog's text). */
	const fromBackdrop = useRef(false);
	const titleId = useId();
	const noteId = useId();
	const { anchor, onCancel } = props;
	const ConfirmIcon = props.confirm.icon;
	useLayoutEffect(() => {
		const d = dialog.current;
		if (!d) return;
		if (typeof d.showModal === "function") d.showModal();
		else d.setAttribute("open", "");
		const place = () => {
			const at = anchor.current?.getBoundingClientRect();
			if (!at) return;
			const w = d.offsetWidth;
			const h = d.offsetHeight;
			const vw = document.documentElement.clientWidth || window.innerWidth;
			const vh = window.innerHeight;
			const left = Math.max(
				DIALOG_MARGIN,
				Math.min(at.right - w, vw - w - DIALOG_MARGIN),
			);
			const below = at.bottom + DIALOG_GAP;
			const top =
				below + h > vh - DIALOG_MARGIN
					? Math.max(DIALOG_MARGIN, at.top - DIALOG_GAP - h)
					: below;
			d.style.left = `${left}px`;
			d.style.top = `${top}px`;
		};
		place();
		cancelButton.current?.focus({ preventScroll: true });
		window.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => {
			window.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
			if (typeof d.close === "function" && d.open) d.close();
		};
	}, [anchor]);
	// A press anywhere else cancels. On the modal's backdrop (the dialog
	// itself) it waits for the click, so nothing under it gets that click.
	useEffect(() => {
		const outside = (event: Event) => {
			const d = dialog.current;
			if (d && !d.contains(event.target as Node)) onCancel();
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [onCancel]);
	const close = (then: () => void) => {
		// Closed before the comment's row changes, so the browser hands the
		// focus back first and the row's own focus wins.
		const d = dialog.current;
		if (d?.open && typeof d.close === "function") d.close();
		then();
	};
	return (
		<dialog
			ref={dialog}
			role="alertdialog"
			aria-labelledby={titleId}
			aria-describedby={props.note ? noteId : undefined}
			data-testid={props.testId}
			onCancel={(event) => {
				event.preventDefault();
				close(onCancel);
			}}
			onPointerDown={(event) => {
				fromBackdrop.current = event.target === dialog.current;
			}}
			onClick={(event) => {
				// A press that began and ended on the backdrop (the dialog itself).
				if (event.target === dialog.current && fromBackdrop.current) {
					close(onCancel);
				}
				fromBackdrop.current = false;
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					close(onCancel);
				}
			}}
			className="fixed inset-auto z-50 m-0 w-64 max-w-[calc(100vw-2rem)] rounded-lg border border-edge bg-surface p-0 text-ink shadow-float backdrop:bg-transparent"
		>
			<div className="space-y-2 p-3">
				<p id={titleId} className="text-sm font-semibold">
					{props.title}
				</p>
				{props.note && (
					<div id={noteId} className="text-sm text-muted">
						{props.note}
					</div>
				)}
				<div className="flex justify-end gap-2">
					<button
						ref={cancelButton}
						type="button"
						onClick={() => close(onCancel)}
						className="flex h-10 items-center rounded-md px-3 text-sm font-medium text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
					>
						Cancel
					</button>
					<button
						type="button"
						data-testid={props.confirm.testId}
						onClick={() => close(props.onConfirm)}
						className={`flex h-10 items-center gap-1.5 rounded-md border px-4 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent ${
							props.confirm.tone === "bad"
								? "border-bad/60 bg-bad/15 text-bad hover:bg-bad/25"
								: "border-accent/60 bg-accent/15 text-accent hover:bg-accent/25"
						}`}
					>
						<ConfirmIcon size={16} aria-hidden />
						{props.confirm.label}
					</button>
				</div>
			</div>
		</dialog>
	);
}
