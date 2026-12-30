import { CheckCircleIcon, IssueReopenedIcon } from "@primer/octicons-react";
import { isPendingThread, type ReviewThread } from "../../shared/types";
import { SpinnerIcon } from "../Spinner";
import { Tooltip, type TooltipTriggerProps } from "../Tooltip";
import { useThreadWriter, useWritesOn } from "./threadWrites";

/** The thread may be resolved or unresolved here (by GitHub and the session). */
export function canToggle(thread: ReviewThread, writesOn: boolean): boolean {
	return (
		writesOn &&
		thread.id !== "" &&
		thread.unavailable === undefined &&
		(thread.viewerCan.resolve || thread.viewerCan.unresolve)
	);
}

/**
 * The thread could be resolved or unresolved by what its `viewerCan`
 * says, whether or not this page writes: where a row keeps room for an
 * inline Resolve. That room stays while the page's writes are off on the
 * client; a session the server reads without writes (as of a cutoff,
 * another viewer) sends `viewerCan` false, so no room is kept there.
 */
export function mayToggle(thread: ReviewThread): boolean {
	return canToggle(thread, true);
}

/**
 * "Resolve" on an open thread, "Unresolve" on a resolved one: a big
 * button (text and icon) beside the reply box, the bigger action next to
 * Send. Flips at once and goes to GitHub through the thread's write queue.
 * Hidden where the viewer can't, or the session doesn't write. Never
 * touches review progress (principle 2): it's a GitHub action on a thread.
 * `compact`: the icon alone on a phone (a closed Overview card's Show more
 * row, beside the toggle and the agent's handle), named and tipped.
 * `inline`: the icon alone at every width, as small as a diff row's bubble
 * pill beside it (a closed bubble, a Threads tab row, a closed unplaced
 * row: one click, never opening the thread first; CAR-525), its target
 * 40px wide, and 40px tall on touch.
 */
export function ResolveButton(props: {
	/** The thread as the reviewer intends it (overlayThreads). */
	thread: ReviewThread;
	/** Told after each flip, with the new state and the button (the Overview's fade, Files changed's close). */
	onToggle?: (resolved: boolean, from: Element) => void;
	/** The thread's agent suggests resolving it: an `ok` ring. */
	suggested?: boolean;
	/** The icon alone below `sm`, with a tooltip (the word from `sm` up). */
	compact?: boolean;
	/** The icon alone in a pill, a row's height (40px on touch). */
	inline?: boolean;
	/**
	 * Inline: where it can't show (`hidden`, or not allowed here) an
	 * invisible box of its size in its place, so what sits beside it never
	 * moves or rewraps (a bubble's float, a gutter's column).
	 */
	keepRoom?: boolean;
	/** Inline with `keepRoom`: its box only, invisible (its bubble is open). */
	hidden?: boolean;
}) {
	const { thread } = props;
	const writer = useThreadWriter();
	const on = useWritesOn();
	const room = props.inline && props.keepRoom;
	if (!canToggle(thread, on) || (room && props.hidden)) {
		return room ? (
			<span
				aria-hidden
				data-testid="resolve-room"
				className="invisible flex h-5 min-w-10 shrink-0 pointer-coarse:h-10"
			/>
		) : null;
	}
	const label = thread.resolved ? "Unresolve" : "Resolve";
	// Just posted, GitHub's id for it on its way (CAR-603): a spinner in
	// the icon's place, a press waits.
	const waiting = isPendingThread(thread.id);
	const IconEl = thread.resolved ? IssueReopenedIcon : CheckCircleIcon;
	const flip = (from: Element) => {
		if (waiting) return;
		const next = !thread.resolved;
		writer.setResolved(thread.id, next);
		props.onToggle?.(next, from);
	};
	if (props.inline) {
		return (
			<Tooltip content={label} describe={false} dismissKey={thread.resolved}>
				{(trigger) => (
					<button
						{...trigger}
						type="button"
						data-testid="resolve-button"
						data-inline=""
						aria-label={label}
						aria-busy={waiting || undefined}
						aria-disabled={waiting || undefined}
						onClick={(e) => flip(e.currentTarget)}
						onMouseDown={(e) => e.preventDefault()}
						className="group/resolve relative z-[4] flex h-5 min-w-10 shrink-0 select-none items-center justify-center rounded-md font-sans focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:h-10"
					>
						<span
							aria-hidden
							className={`flex h-5 items-center rounded-full border px-1.5 shadow-control transition-colors motion-reduce:transition-none ${
								thread.resolved
									? "border-line-strong bg-raised text-muted group-hover/resolve:text-ink"
									: "border-ok/60 bg-ok/10 text-ok group-hover/resolve:bg-ok/20"
							}${props.suggested && !thread.resolved ? " ring-2 ring-ok" : ""}`}
						>
							{waiting ? <SpinnerIcon size={12} /> : <IconEl size={12} />}
						</span>
					</button>
				)}
			</Tooltip>
		);
	}
	const button = (trigger?: TooltipTriggerProps) => (
		<button
			{...trigger}
			type="button"
			data-testid="resolve-button"
			aria-label={props.compact ? label : undefined}
			aria-busy={waiting || undefined}
			aria-disabled={waiting || undefined}
			onClick={(e) => flip(e.currentTarget)}
			// A focused reply box keeps its focus (and so its size) on a mouse
			// click: shrinking under the pointer, it would move the button away.
			onMouseDown={(e) => e.preventDefault()}
			className={`flex h-10 min-w-10 shrink-0 items-center justify-center gap-2 self-end ml-auto rounded-md border text-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent ${
				props.compact ? "px-2.5 sm:px-4" : "px-4"
			} ${
				thread.resolved
					? "border-line-strong text-ink-soft hover:bg-overlay hover:text-ink"
					: "border-ok/60 bg-ok/10 text-ok hover:bg-ok/20"
			}${props.suggested && !thread.resolved ? " ring-2 ring-ok ring-offset-1 ring-offset-surface" : ""}`}
		>
			{waiting ? <SpinnerIcon size={16} /> : <IconEl size={16} aria-hidden />}
			{props.compact ? (
				<span className="hidden sm:inline">{label}</span>
			) : (
				label
			)}
		</button>
	);
	return props.compact ? (
		<Tooltip content={label} describe={false} dismissKey={thread.resolved}>
			{button}
		</Tooltip>
	) : (
		button()
	);
}
