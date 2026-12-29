/**
 * "Move to chapter" on a file's header (CAR-539, spec "Correcting a split
 * by hand", mockups section 9): an icon button that opens the chapter
 * list as a picker. A pick moves the file's rows the page holds (moveRows,
 * plan call 2) into that chapter or Unplaced; the chapter the rows are in
 * shows and can't be picked (call 3). While the write is out the button
 * holds the spinner and the list can't be picked again; a refusal says so
 * in the page's words, with Retry where pressing again can help, and
 * nothing moves. The write outlives the list: closed while it is out, the
 * button keeps the spinner and doesn't open again until it lands. Stored,
 * the Undo toast is offered (moveUndo). A move never marks: it writes no
 * state (principle 2).
 *
 * A popover under the button on desktop (fixed: the sticky header doesn't
 * clip it), a bottom sheet on a phone. Titles are text nodes.
 */
import {
	AlertIcon,
	ArrowRightIcon,
	BookIcon,
	DotFillIcon,
	ToolsIcon,
} from "@primer/octicons-react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { PageChapter, PlaceBody } from "../../shared/chapters";
import type { FileView, Progress } from "../../shared/types";
import { Spinner } from "../Spinner";
import { Tooltip, TooltipLayer } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { Row } from "./ChapterList";
import { readingOrder, type SplitModel, UNPLACED } from "./model";
import { controlMove } from "./moveRows";
import { offerMoveUndo } from "./moveUndo";
import { chapterName } from "./names";
import { moveFailure, useMoveLines } from "./useChapters";

const LABEL = "Move to chapter";

export function MoveToChapter(props: {
	model: SplitModel;
	/** The file, as the viewed patch set has it (the since view's too). */
	file: FileView;
	/** The page shown: a top-level chapter's id, UNPLACED, or null for All. */
	page: string | null;
	/** The head the split was read on; the write is refused on another. */
	head: string | undefined;
	/** The review takes no writes here: no control. */
	readOnly: boolean;
}) {
	const { model, file, page } = props;
	const [open, setOpen] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null);
	// The undo of the pick out, offered once the write is stored (the file
	// may leave the page before the page reads the split again).
	const picked = useRef<PlaceBody["moves"]>([]);
	const move = useMoveLines((body) => {
		offerMoveUndo(picked.current, body.head);
		setOpen(false);
	});
	const head = props.head;
	// The rows a pick moves; none (no control) when a pick couldn't act.
	const m = useMemo(
		() => (props.readOnly ? null : controlMove(model, file, page, head)),
		[props.readOnly, model, file, page, head],
	);
	if (!m || !head) return null;
	const from = m.from;
	const pending = move.isPending;
	return (
		<span className="flex shrink-0">
			<Tooltip content={LABEL} describe={false}>
				{(tip) => (
					<button
						type="button"
						{...tip}
						ref={(el) => {
							tip.ref(el);
							trigger.current = el;
						}}
						aria-label={LABEL}
						aria-haspopup="dialog"
						aria-expanded={open}
						aria-busy={pending || undefined}
						data-move-chapter
						data-testid="move-to-chapter"
						// While a move is out the list doesn't open again: the
						// write outlives the list, and one is out at a time.
						onClick={() => setOpen((o) => (pending ? false : !o))}
						className="inline-flex h-6 min-w-6 items-center justify-center rounded-md px-0.5 text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:h-10 pointer-coarse:min-w-10"
					>
						{/* The spinner takes the icons' place: nothing moves. */}
						{pending ? (
							<Spinner label="Moving" size={14} />
						) : (
							<span aria-hidden className="inline-flex items-center">
								<BookIcon size={14} />
								<ArrowRightIcon size={10} />
							</span>
						)}
					</button>
				)}
			</Tooltip>
			{open && (
				<Picker
					model={model}
					from={from}
					anchor={trigger}
					pending={pending}
					failure={move.isError ? moveFailure(move.error) : null}
					onPick={(to) => {
						if (pending) return;
						picked.current = m.undo;
						move.mutate({
							head,
							moves: [{ chapter: to === UNPLACED ? null : to, files: m.files }],
						});
					}}
					onClose={() => {
						// A move still out keeps its state (the button's spinner,
						// no second write); a failure is dropped with the list.
						if (!move.isPending) move.reset();
						setOpen(false);
					}}
				/>
			)}
		</span>
	);
}

/** A target: a chapter that holds rows (none with subchapters), then Unplaced. */
interface Target {
	id: string;
	chapter: PageChapter | null;
	progress: Progress;
}

function targetsOf(model: SplitModel): Target[] {
	const progress = new Map<string, Progress>();
	for (const c of model.chapters) {
		progress.set(c.chapter.id, c.progress);
		for (const s of c.sections) progress.set(s.id, s.progress);
	}
	const out: Target[] = readingOrder(model.split)
		.filter((p) => (p.chapter.chapters?.length ?? 0) === 0)
		.map((p) => ({
			id: p.chapter.id,
			chapter: p.chapter,
			progress: progress.get(p.chapter.id) ?? EMPTY,
		}));
	out.push({
		id: UNPLACED,
		chapter: null,
		progress: model.unplaced?.progress ?? EMPTY,
	});
	return out;
}

function Picker(props: {
	model: SplitModel;
	/** The chapters the file's rows on this page are in. */
	from: readonly string[];
	anchor: React.RefObject<HTMLButtonElement | null>;
	pending: boolean;
	failure: { text: string; retry: boolean } | null;
	onPick: (to: string) => void;
	onClose: () => void;
}) {
	const phone = !useMedia(NOT_PHONE);
	const dialog = useRef<HTMLDialogElement>(null);
	const [layer, setLayer] = useState<HTMLDialogElement | null>(null);
	const close = useRef(props.onClose);
	close.current = props.onClose;
	const [at, setAt] = useState<{ top: number; right: number } | null>(null);
	const [last, setLast] = useState<string | null>(null);

	// Under the button, its right edge on the button's. False once the
	// button has left the viewport (or the page).
	const place = useCallback(() => {
		const button = props.anchor.current;
		if (!button?.isConnected) return false;
		const r = button.getBoundingClientRect();
		if (r.bottom <= 0 || r.top >= window.innerHeight) return false;
		setAt({
			top: r.bottom + 4,
			right: Math.max(8, window.innerWidth - r.right),
		});
		return true;
	}, [props.anchor]);
	useLayoutEffect(() => {
		if (!phone) place();
	}, [phone, place]);

	// Focus back on the button when it closes, however it closes.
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
		d.querySelector<HTMLElement>("ul button:not(:disabled)")?.focus({
			preventScroll: true,
		});
		return () => {
			if (d.open && typeof d.close === "function") d.close();
		};
	}, [phone]);

	// The popover closes on a press or focus outside it (but on the
	// button, which toggles it), on Escape, and on a scroll that takes the
	// button out of view; any other scroll (the page's own anchoring as a
	// card's lines load above) keeps it under the button (it is fixed).
	// The sheet is modal: its own Escape and backdrop.
	useEffect(() => {
		if (phone) return;
		const outside = (event: Event) => {
			const target = event.target as Element | null;
			if (dialog.current?.contains(target)) return;
			if (target?.closest?.("[data-move-chapter]")) return;
			close.current();
		};
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			close.current();
		};
		const onScroll = (event: Event) => {
			if (dialog.current?.contains(event.target as Node | null)) return;
			if (!place()) close.current();
		};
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
	}, [phone, place]);

	const here = props.from.length === 1 ? props.from[0] : null;
	const pick = (to: string) => {
		setLast(to);
		props.onPick(to);
	};
	// In the body: a file's header is a stacking context of its own (sticky,
	// isolated), under which the next file's header would paint.
	return createPortal(
		<dialog
			ref={(el) => {
				dialog.current = el;
				setLayer(el);
			}}
			aria-label={LABEL}
			aria-modal={phone || undefined}
			aria-busy={props.pending || undefined}
			data-testid="move-to-chapter-list"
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
				// Not the header's (a press there opens a closed file): React
				// bubbles through the portal.
				event.stopPropagation();
				// A press on the sheet's backdrop lands on the dialog itself.
				if (phone && event.target === dialog.current) props.onClose();
			}}
			style={!phone && at ? { top: at.top, right: at.right, left: "auto" } : {}}
			className={
				phone
					? "m-0 mt-auto max-h-[85dvh] w-full max-w-none overflow-y-auto rounded-t-2xl border-t border-edge bg-surface p-0 text-ink shadow-sheet backdrop:bg-canvas/70 backdrop:backdrop-blur-[2px]"
					: "fixed z-40 m-0 max-h-[60vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-edge bg-surface p-0 text-ink shadow-float"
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
					{targetsOf(props.model).map((t) => {
						const isHere = t.id === here;
						const unplaced = t.id === UNPLACED;
						return (
							<li key={t.id}>
								<Row
									name={`${chapterName(t.chapter)}${isHere ? ", here" : ""}`}
									current={isHere}
									progress={t.progress}
									unit="lines"
									disabled={isHere || props.pending}
									onClick={() => pick(t.id)}
									warn={unplaced}
									lead={
										props.pending && last === t.id ? (
											<Spinner label="Moving" size={14} />
										) : isHere ? (
											<DotFillIcon
												size={12}
												aria-hidden
												className="text-accent"
											/>
										) : unplaced ? (
											<AlertIcon size={14} aria-hidden />
										) : t.chapter?.housekeeping ? (
											<ToolsIcon size={14} aria-hidden />
										) : undefined
									}
									number={t.chapter?.number}
								>
									{t.chapter?.title ?? "Unplaced"}
								</Row>
							</li>
						);
					})}
					{props.failure && (
						<li
							role="alert"
							data-testid="move-to-chapter-error"
							className="flex min-h-10 items-center gap-2 px-2 text-sm text-bad"
						>
							<AlertIcon size={16} aria-hidden className="shrink-0" />
							<span className="min-w-0 flex-1">{props.failure.text}</span>
							{props.failure.retry && last !== null && (
								<button
									type="button"
									onClick={() => props.onPick(last)}
									className="h-10 shrink-0 rounded-md px-3 font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
								>
									Retry
								</button>
							)}
						</li>
					)}
				</ul>
			</TooltipLayer.Provider>
		</dialog>,
		document.body,
	);
}

const EMPTY: Progress = {
	clusters: { total: 0, reviewed: 0, crossedOff: 0 },
	lines: { total: 0, reviewed: 0, crossedOff: 0 },
	files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
};
