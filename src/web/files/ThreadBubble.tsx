import {
	AlertIcon,
	CheckIcon,
	CommentIcon,
	FileIcon,
} from "@primer/octicons-react";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import type { ReviewThread } from "../../shared/types";
import { plural } from "../overview/parts";
import { SpinnerIcon } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { mayToggle, ResolveButton } from "../threads/ResolveButton";

/** A thread waits on the viewer: their turn, and not resolved. */
export const waitsOnYou = (t: ReviewThread) => t.yourTurn && !t.resolved;

/**
 * How many threads wait on the viewer, said like the bubble: "1 thread
 * waits on you", "2 threads wait on you"; "" when none do.
 */
export function waitingLabel(threads: ReviewThread[]): string {
	const n = threads.filter(waitsOnYou).length;
	return n === 0
		? ""
		: `${plural(n, "thread")} ${n === 1 ? "waits" : "wait"} on you`;
}

/**
 * The bubble's name: its comment count and where ("on line 16", "in this
 * file"), then what stands out.
 */
export function bubbleLabel(
	threads: ReviewThread[],
	flagged = false,
	where?: string,
): string {
	const count = threads.reduce((n, t) => n + t.commentCount, 0);
	const parts = [
		where ? `${plural(count, "comment")} ${where}` : plural(count, "comment"),
	];
	if (threads.length > 0 && threads.every((t) => t.resolved)) {
		parts.push("resolved");
	}
	if (threads.some(waitsOnYou)) parts.push("your turn");
	if (flagged) parts.push("line not in this diff");
	return parts.join(", ");
}

/**
 * The one thread a closed bubble offers Resolve (or Unresolve) for, beside
 * it (CAR-525: one click, without opening it first); none for a bubble of
 * several threads, which each have theirs once opened.
 */
function bubbleResolveOf(
	threads: readonly ReviewThread[],
): ReviewThread | null {
	const [only] = threads;
	return threads.length === 1 && only && mayToggle(only) ? only : null;
}

/**
 * The bubble slots (48px each) a bubble takes in its row: two with the
 * Resolve beside it. Kept while it's open (Resolve hidden), so opening it
 * moves no code.
 */
export const bubbleSlotsOf = (
	threads: readonly ReviewThread[],
	resolve = true,
): number => (resolve && bubbleResolveOf(threads) ? 2 : 1);

/**
 * The threads on one line (or a gap, or a file's header), icon first: the
 * comment glyph and count, muted with a check once every thread is
 * resolved, a yellow dot when one waits on the viewer, and a yellow alert
 * when a line couldn't be placed (`flagged`). A 40px target (in a diff
 * row with a mouse, the row's height); it opens and closes the threads. `inline`: in a diff row,
 * in its BubbleSlot. `file`: the file's own bubble (file comments, and lines
 * the diff can't show), with a file mark; with no threads it is an outline
 * (dashed, no count) that starts a file comment, named `label`.
 * `resolve`: closed, a bubble of one thread has its Resolve (Unresolve)
 * just before it (bubbleResolveOf); opened, the thread's own shows and
 * this one's box stays, invisible, so nothing beside it moves.
 */
export function ThreadBubble(props: {
	threads: ReviewThread[];
	open: boolean;
	onToggle: () => void;
	flagged?: boolean;
	inline?: boolean;
	controls?: string;
	/** Where, for its name: "on line 16", "in this file". */
	where?: string;
	file?: boolean;
	/** Its name when it has no threads (`file`). */
	label?: string;
	/**
	 * The threads are still on their way: it spins, named "Loading
	 * comments", never the outline that means none (principle 8).
	 */
	loading?: boolean;
	/** Take focus once shown (then `onFocused`). */
	focus?: boolean;
	onFocused?: () => void;
	/** Its one thread's Resolve beside it while closed. */
	resolve?: boolean;
	/** That Resolve after it (a column, where the bubble keeps the top). */
	resolveAfter?: boolean;
}) {
	const { threads } = props;
	const loading = props.loading === true;
	const empty = threads.length === 0 && !loading;
	const label = loading
		? "Loading comments"
		: empty && props.label
			? props.label
			: bubbleLabel(threads, props.flagged, props.where);
	const button = useRef<HTMLButtonElement | null>(null);
	const { focus, onFocused } = props;
	useEffect(() => {
		if (!focus || !button.current) return;
		button.current.focus({ preventScroll: true });
		onFocused?.();
	}, [focus, onFocused]);
	const count = threads.reduce((n, t) => n + t.commentCount, 0);
	const resolved =
		threads.length > 0 && !loading && threads.every((t) => t.resolved);
	const yourTurn = threads.some(waitsOnYou);
	// Its room is kept whenever it is due (bubbleSlotsOf), shown or not:
	// the bubbles' float keeps its width, so a wrapped line never rewraps.
	const resolveThread = props.resolve ? bubbleResolveOf(threads) : null;
	const resolveEl = resolveThread && (
		<ResolveButton
			thread={resolveThread}
			inline
			keepRoom
			hidden={props.open || loading}
		/>
	);
	const bubble = (
		// Toggling closes its tip, so a tap doesn't leave it over the thread.
		<Tooltip content={label} describe={false} dismissKey={props.open}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					ref={(el) => {
						button.current = el;
						trigger.ref(el);
					}}
					data-testid="thread-bubble"
					data-file={props.file || undefined}
					aria-label={label}
					aria-busy={loading || undefined}
					aria-expanded={props.open}
					aria-controls={props.controls}
					onClick={props.onToggle}
					// In a row: as tall as the row for a mouse, 40px on touch (the
					// row grows to it, so neighbouring bubbles never overlap).
					// Never part of a text selection: selecting code (and its Copy)
					// gives the code, not the count beside it.
					className={`group/bubble z-[4] flex select-none min-w-10 shrink-0 items-center justify-center rounded-md font-sans focus-visible:outline-2 focus-visible:outline-accent ${
						props.inline ? "h-5 pointer-coarse:h-10" : "h-10"
					}`}
				>
					<span
						aria-hidden
						className={`flex h-5 items-center gap-1 rounded-full border px-1.5 text-xs leading-none tabular-nums shadow-control transition-colors motion-reduce:transition-none ${
							props.open
								? "border-accent bg-pressed text-ink"
								: empty
									? "border-dashed border-line-strong text-muted group-hover/bubble:text-ink"
									: resolved
										? "border-line-strong bg-raised text-muted group-hover/bubble:text-ink"
										: "border-line-strong bg-raised text-ink-soft group-hover/bubble:text-ink"
						}`}
					>
						{props.file && <FileIcon size={12} />}
						{loading ? (
							<SpinnerIcon size={12} />
						) : resolved ? (
							<CheckIcon size={12} className="text-ok" />
						) : (
							<CommentIcon size={12} />
						)}
						{!empty && !loading && count}
						{props.flagged && (
							<AlertIcon
								size={12}
								className={resolved ? "text-muted" : "text-warn"}
							/>
						)}
						{yourTurn && (
							<span
								data-testid="your-turn-dot"
								className="h-2 w-2 rounded-full bg-warn"
							/>
						)}
					</span>
				</button>
			)}
		</Tooltip>
	);
	// One shape whether or not Resolve shows: the bubble is never remounted
	// (it keeps its focus when Resolve closes it to itself).
	return (
		<>
			{!props.resolveAfter && resolveEl}
			{bubble}
			{props.resolveAfter && resolveEl}
		</>
	);
}

/**
 * Where a diff row's bubbles sit: at the right edge of the visible code,
 * sticky so they stay there as long lines scroll (the cell keeps 48px free
 * at its end per bubble), side by side when a row has two. Not part of a
 * text selection, so selecting the code gives the code only.
 */
export function BubbleSlot(props: { children: ReactNode }) {
	return (
		<span className="sticky right-2 z-[4] float-right -mr-2 flex select-none">
			{props.children}
		</span>
	);
}
