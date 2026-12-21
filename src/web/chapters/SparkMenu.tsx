/**
 * The agent's spark at the end of the strip (CAR-539, spec "The strip",
 * mockups section 6): its menu holds "Split again" (fills the review
 * conversation's box, sends nothing) and "Remove chapters" (the first
 * press turns it into a confirm, a press anywhere else takes that back,
 * the second removes the split; no Undo). A popover under the spark on
 * desktop (fixed, so the strip's scrolling row doesn't clip it), a bottom
 * sheet on a phone. While the removal is out the item holds the spinner;
 * a failure says so in the page's words, and the strip stays. The removal
 * outlives the menu: closed while it is out, the spark holds the spinner
 * and doesn't open again until it lands (one DELETE at a time); a failure
 * that lands then turns the spark to an alert, and the menu shows it, with
 * Retry, when opened.
 */
import {
	AlertIcon,
	SparkleFillIcon,
	SyncIcon,
	TrashIcon,
} from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { sessionQuery } from "../api";
import { Spinner } from "../Spinner";
import { Tooltip, TooltipLayer } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { ASK_WAIT_LABEL, splitAgainAsk, useAsk } from "./asks";
import type { SplitModel } from "./model";
import { removeFailure, useRemoveChapters } from "./useChapters";

const LABEL = "Chapters menu";

const ITEM =
	"flex min-h-10 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent disabled:hover:bg-transparent";

export function SparkMenu(props: {
	model: SplitModel;
	/** The split is gone (before the page has read it again): the page drops a chapter from the address. */
	onRemoved: () => void;
}) {
	const [open, setOpen] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null);
	const removed = useRef(props.onRemoved);
	removed.current = props.onRemoved;
	const remove = useRemoveChapters(() => removed.current());
	const pending = remove.isPending;
	const failed = remove.isError && !open;
	const label = failed ? `${LABEL}: couldn't remove chapters` : LABEL;
	return (
		<span className="flex shrink-0">
			<Tooltip content={label} describe={false}>
				{(tip) => (
					<button
						type="button"
						{...tip}
						ref={(el) => {
							tip.ref(el);
							trigger.current = el;
						}}
						aria-label={label}
						aria-haspopup="dialog"
						aria-expanded={open}
						aria-busy={pending || undefined}
						data-spark-menu
						data-failed={failed || undefined}
						data-testid="chapter-strip-spark"
						onClick={() => setOpen((o) => (pending ? false : !o))}
						className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-md hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent ${failed ? "text-bad" : "text-agent-ink"}`}
					>
						{/* The spinner or the alert takes the sparkle's place: nothing moves. */}
						{pending ? (
							<Spinner label="Removing chapters" size={16} />
						) : failed ? (
							<AlertIcon size={16} aria-hidden />
						) : (
							<SparkleFillIcon size={16} aria-hidden />
						)}
					</button>
				)}
			</Tooltip>
			{open && (
				<Menu
					model={props.model}
					anchor={trigger}
					remove={remove}
					onClose={() => setOpen(false)}
				/>
			)}
		</span>
	);
}

function Menu(props: {
	model: SplitModel;
	anchor: React.RefObject<HTMLButtonElement | null>;
	/** The removal, the spark's: it outlives the menu. */
	remove: ReturnType<typeof useRemoveChapters>;
	onClose: () => void;
}) {
	const phone = !useMedia(NOT_PHONE);
	const dialog = useRef<HTMLDialogElement>(null);
	const [layer, setLayer] = useState<HTMLDialogElement | null>(null);
	const close = useRef(props.onClose);
	close.current = props.onClose;
	const asking = useAsk();
	const head = useQuery({ ...sessionQuery, enabled: false }).data?.snapshotHead;
	const remove = props.remove;
	const [confirm, setConfirm] = useState(false);
	const removeItem = useRef<HTMLButtonElement>(null);
	const [at, setAt] = useState<{ top: number; right: number } | null>(null);

	// Under the spark, its right edge on the spark's.
	useLayoutEffect(() => {
		if (phone) return;
		const r = props.anchor.current?.getBoundingClientRect();
		if (!r) return;
		setAt({
			top: r.bottom + 4,
			right: Math.max(8, window.innerWidth - r.right),
		});
	}, [phone, props.anchor]);

	// Focus back on the spark when it closes, however it closes.
	useEffect(() => {
		const opener = props.anchor.current;
		return () => {
			if (opener?.isConnected) opener.focus({ preventScroll: true });
		};
	}, [props.anchor]);

	useEffect(() => {
		const d = dialog.current;
		if (!d) return;
		if (phone && typeof d.showModal === "function") d.showModal();
		else if (typeof d.show === "function") d.show();
		else d.setAttribute("open", "");
		d.querySelector<HTMLElement>("button[data-item]")?.focus({
			preventScroll: true,
		});
		return () => {
			if (d.open && typeof d.close === "function") d.close();
		};
	}, [phone]);

	// The popover closes on a press or focus outside it (but on the spark,
	// which toggles it), on Escape and on a scroll (it is fixed); the sheet
	// is modal: its own Escape and backdrop.
	useEffect(() => {
		if (phone) return;
		const outside = (event: Event) => {
			const target = event.target as Element | null;
			if (dialog.current?.contains(target)) return;
			if (target?.closest?.("[data-spark-menu]")) return;
			close.current();
		};
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			close.current();
		};
		const onScroll = () => close.current();
		document.addEventListener("pointerdown", outside);
		document.addEventListener("focusin", outside);
		document.addEventListener("keydown", onEscape);
		document.addEventListener("scroll", onScroll, {
			capture: true,
			passive: true,
		});
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("focusin", outside);
			document.removeEventListener("keydown", onEscape);
			document.removeEventListener("scroll", onScroll, { capture: true });
		};
	}, [phone]);

	// The confirm is taken back by a press anywhere but on it.
	useEffect(() => {
		if (!confirm) return;
		const elsewhere = (event: Event) => {
			if (removeItem.current?.contains(event.target as Node | null)) return;
			setConfirm(false);
		};
		document.addEventListener("pointerdown", elsewhere, true);
		return () => document.removeEventListener("pointerdown", elsewhere, true);
	}, [confirm]);

	const pending = remove.isPending;
	const failure = remove.isError ? removeFailure(remove.error) : null;
	const onRemove = () => {
		if (pending || !head) return;
		if (!confirm) {
			remove.reset();
			setConfirm(true);
			return;
		}
		setConfirm(false);
		remove.mutate(head);
	};
	// Before the agent status is read the press waits on the item's
	// spinner, the menu open; it closes as the ask goes.
	const asked = useRef(false);
	const splitAgain = () => {
		if (
			asking.ask(
				splitAgainAsk(props.model.split.corrections),
				props.model.split.revision,
			)
		)
			props.onClose();
		else asked.current = true;
	};
	const waiting = asking.waiting;
	useEffect(() => {
		if (asked.current && !waiting) close.current();
	}, [waiting]);

	return (
		<dialog
			ref={(el) => {
				dialog.current = el;
				setLayer(el);
			}}
			aria-label={LABEL}
			aria-modal={phone || undefined}
			data-testid="chapter-spark-menu"
			data-layout={phone ? "sheet" : "popover"}
			onCancel={(event) => {
				event.preventDefault();
				props.onClose();
			}}
			onKeyDown={(event) => {
				if (phone && event.key === "Escape") {
					event.preventDefault();
					props.onClose();
				}
			}}
			onClick={(event) => {
				// A press on the sheet's backdrop lands on the dialog itself.
				if (phone && event.target === dialog.current) props.onClose();
			}}
			style={!phone && at ? { top: at.top, right: at.right, left: "auto" } : {}}
			className={
				phone
					? "m-0 mt-auto max-h-[85dvh] w-full max-w-none overflow-y-auto rounded-t-2xl border-t border-edge bg-surface p-0 text-ink shadow-sheet backdrop:bg-canvas/70 backdrop:backdrop-blur-[2px]"
					: "fixed z-40 m-0 w-60 rounded-lg border border-edge bg-surface p-0 text-ink shadow-float"
			}
		>
			{phone && (
				<div className="relative flex justify-center pt-2">
					<span aria-hidden className="h-1 w-10 rounded-full bg-line-strong" />
					<button
						type="button"
						onClick={props.onClose}
						className="sr-only rounded-md bg-surface px-3 text-sm font-medium focus:not-sr-only focus:absolute focus:top-1 focus:right-1 focus:h-10 focus-visible:outline-2 focus-visible:outline-accent"
					>
						Close
					</button>
				</div>
			)}
			<TooltipLayer.Provider value={layer}>
				<ul className={phone ? "px-2 pt-2 pb-6" : "p-1"}>
					<li>
						<button
							type="button"
							data-item
							data-testid="chapter-spark-split-again"
							onClick={splitAgain}
							aria-busy={waiting || undefined}
							className={`${ITEM} text-ink`}
						>
							<span className="flex w-4 shrink-0 justify-center">
								{waiting ? (
									<Spinner label={ASK_WAIT_LABEL} size={16} />
								) : (
									<SyncIcon size={16} aria-hidden />
								)}
							</span>
							Split again
						</button>
					</li>
					<li>
						<button
							ref={removeItem}
							type="button"
							data-item
							data-testid="chapter-spark-remove"
							data-confirm={confirm || undefined}
							aria-busy={pending || undefined}
							aria-label={
								confirm ? "Remove chapters: press again to confirm" : undefined
							}
							disabled={!head}
							onClick={onRemove}
							className={`${ITEM} ${confirm ? "bg-bad/10 font-medium text-bad" : "text-ink"}`}
						>
							{/* The spinner takes the icon's place: nothing moves. */}
							<span className="flex w-4 shrink-0 justify-center">
								{pending ? (
									<Spinner label="Removing chapters" size={16} />
								) : (
									<TrashIcon size={16} aria-hidden />
								)}
							</span>
							{confirm ? "Remove chapters?" : "Remove chapters"}
						</button>
					</li>
					{failure && (
						<li
							role="alert"
							data-testid="chapter-spark-error"
							className="flex min-h-10 items-center gap-2 px-2 text-sm text-bad"
						>
							<AlertIcon size={16} aria-hidden className="shrink-0" />
							<span className="min-w-0 flex-1">{failure.text}</span>
							{failure.retry && head && (
								<button
									type="button"
									onClick={() => remove.mutate(head)}
									className="h-10 shrink-0 rounded-md px-3 font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
								>
									Retry
								</button>
							)}
						</li>
					)}
				</ul>
			</TooltipLayer.Provider>
		</dialog>
	);
}
