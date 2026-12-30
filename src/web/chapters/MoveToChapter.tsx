/**
 * "Move to another chapter" from a file's chapter chips (CAR-539, spec
 * "Correcting a split by hand", mockups section 9; CAR-642: the chips
 * open it, no button of its own, behind Advanced Features). A pick moves
 * the file's rows the page holds (moveRows, plan call 2) into that
 * chapter or Unplaced; the chapter the rows are in shows and can't be
 * picked (call 3). While the write is out the chip it was opened from
 * holds the spinner and the list can't be picked again; a refusal says so
 * in the page's words, with Retry where pressing again can help, and
 * nothing moves. The write outlives the list: closed while it is out, the
 * chip keeps the spinner and doesn't open it again until it lands.
 * Stored, the Undo toast is offered (moveUndo). A move never marks: it
 * writes no state (principle 2).
 *
 * A popover under the chip on desktop (fixed: the sticky header doesn't
 * clip it), a bottom sheet on a phone. Titles are text nodes.
 */
import { AlertIcon, DotFillIcon, ToolsIcon } from "@primer/octicons-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { PageChapter, PlaceBody } from "../../shared/chapters";
import type { FileView, Progress } from "../../shared/types";
import { Spinner } from "../Spinner";
import { TooltipLayer } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { advanced } from "../viewSettings";
import { Row } from "./ChapterList";
import { readingOrder, type SplitModel, UNPLACED } from "./model";
import { controlMove } from "./moveRows";
import { offerMoveUndo } from "./moveUndo";
import { chapterName } from "./names";
import { moveFailure, useMoveLines } from "./useChapters";

/** The list's title, and the words a chip that opens it adds. */
export const MOVE_LABEL = "Move to another chapter";

/** What a file's chapter chips need to open the list (FileChapterChips). */
export interface ChipMove {
	/** This file's move: its chips carry it as `data-move-chapter`. */
	owner: string;
	/** The chip (its chapter id) the list is open from, or the move out from. */
	active: string | null;
	open: boolean;
	pending: boolean;
	/** A press on the chip `id`: opens the list under `el`, moves it there from another chip, or closes it. */
	toggle: (id: string, el: HTMLElement) => void;
}

export function MoveToChapter(props: {
	model: SplitModel;
	/** The file, as the viewed patch set has it (the since view's too). */
	file: FileView;
	/** The page shown: a top-level chapter's id, UNPLACED, or null for All. */
	page: string | null;
	/** The head the split was read on; the write is refused on another. */
	head: string | undefined;
	/** The review takes no writes here: no move. */
	readOnly: boolean;
	/** The chips, given the move (null: Advanced Features off, or none can act). */
	children: (move: ChipMove | null) => ReactNode;
}) {
	const { model, file, page } = props;
	const advancedOn = advanced.use();
	const owner = useId();
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState<string | null>(null);
	const anchor = useRef<HTMLElement | null>(null);
	// The card the chips are on: focus lands on it when the chip is gone.
	const card = useRef<HTMLElement | null>(null);
	// The list closed and gave focus back to its chip: a chip that leaves
	// after (the split read again once a move lands) hands it on.
	const returning = useRef(false);
	// The undo of the pick out, offered once the write is stored (the file
	// may leave the page before the page reads the split again).
	const picked = useRef<PlaceBody["moves"]>([]);
	const move = useMoveLines((body) => {
		offerMoveUndo(picked.current, body.head);
		setOpen(false);
	});
	const head = props.head;
	// The rows a pick moves; none (no move) when a pick couldn't act.
	const m = useMemo(
		() =>
			props.readOnly || !advancedOn
				? null
				: controlMove(model, file, page, head),
		[props.readOnly, advancedOn, model, file, page, head],
	);
	const pending = move.isPending;
	// No move (Advanced Features off, the review read-only, nothing to move
	// here): the list closes, and doesn't come back unasked with the move.
	const shown = open && m !== null && head !== undefined;
	useEffect(() => {
		if (open && !shown) setOpen(false);
	}, [open, shown]);
	// Every render: the chip focus went back to has gone, focus with it.
	useEffect(() => {
		if (!returning.current) return;
		const el = anchor.current;
		if (el?.isConnected) {
			if (!idle() && document.activeElement !== el) returning.current = false;
			return;
		}
		returning.current = false;
		if (idle()) refocus(card.current);
	});
	const close = () => {
		// A move still out keeps its state (the chip's spinner, no second
		// write); a failure is dropped with the list.
		if (!move.isPending) move.reset();
		setOpen(false);
	};
	const chips: ChipMove | null =
		m && head
			? {
					owner,
					active,
					open: shown,
					pending,
					toggle: (id, el) => {
						// While a move is out the list doesn't open again: the
						// write outlives the list, and one is out at a time.
						if (pending) return setOpen(false);
						if (shown && id === active) return close();
						// Another chip of the file: the list moves under it.
						anchor.current = el;
						card.current = el.closest<HTMLElement>("[data-card]");
						returning.current = false;
						setActive(id);
						setOpen(true);
					},
				}
			: null;
	return (
		<>
			{props.children(chips)}
			{shown && m && head && (
				<Picker
					model={model}
					from={m.from}
					owner={owner}
					at={active}
					anchor={anchor}
					card={card}
					onReturned={() => {
						returning.current = true;
					}}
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
					onClose={close}
				/>
			)}
		</>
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
	/** This file's move: a press on one of its chips isn't outside. */
	owner: string;
	/** The chip it is open from: a new one places it again. */
	at: string | null;
	anchor: React.RefObject<HTMLElement | null>;
	card: React.RefObject<HTMLElement | null>;
	/** Focus went back to the chip as the list closed. */
	onReturned: () => void;
	pending: boolean;
	failure: { text: string; retry: boolean } | null;
	onPick: (to: string) => void;
	onClose: () => void;
}) {
	const phone = !useMedia(NOT_PHONE);
	const owner = props.owner;
	const dialog = useRef<HTMLDialogElement>(null);
	const [layer, setLayer] = useState<HTMLDialogElement | null>(null);
	const close = useRef(props.onClose);
	close.current = props.onClose;
	const [at, setAt] = useState<{ top: number; right: number } | null>(null);
	const [last, setLast] = useState<string | null>(null);

	// Under the chip, its right edge on the chip's. False once the chip
	// has left the viewport (or the page).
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
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new chip (`at`) places it again.
	useLayoutEffect(() => {
		if (!phone) place();
	}, [phone, place, props.at]);

	// Focus back on the chip it was last open from when it closes, however
	// it closes, unless focus has gone somewhere else (another file's chip):
	// the chip, or when it has gone the card's first chip or toggle.
	const returned = useRef(props.onReturned);
	returned.current = props.onReturned;
	const { anchor, card } = props;
	useEffect(() => {
		return () => {
			if (!idle()) return;
			const chip = anchor.current;
			if (chip?.isConnected) chip.focus({ preventScroll: true });
			else refocus(card.current);
			returned.current();
		};
	}, [anchor, card]);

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

	// The popover closes on a press or focus outside it (but on a chip,
	// which toggles it), on Escape, and on a scroll that takes the chip out
	// of view; any other scroll (the page's own anchoring as a card's
	// lines load above) keeps it under the chip (it is fixed).
	// The sheet is modal: its own Escape and backdrop.
	useEffect(() => {
		if (phone) return;
		const outside = (event: Event) => {
			const target = event.target as Element | null;
			if (dialog.current?.contains(target)) return;
			// This file's chips toggle it; another file's open their own.
			if (
				target
					?.closest?.("[data-move-chapter]")
					?.getAttribute("data-move-chapter") === owner
			)
				return;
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
	}, [phone, place, owner]);

	const titleId = useId();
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
			aria-labelledby={titleId}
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
			<h2
				id={titleId}
				data-testid="move-to-chapter-title"
				className={`font-semibold text-muted ${phone ? "px-4 pt-2 text-sm" : "px-3 pt-2 text-xs"}`}
			>
				{MOVE_LABEL}
			</h2>
			<TooltipLayer.Provider value={layer}>
				<ul className={phone ? "px-2 pt-1 pb-6" : "p-1"}>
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

/** Focus has nowhere: it was on something now gone, or never set. */
function idle(): boolean {
	const a = document.activeElement;
	return !a || a === document.body;
}

/** Focus on the card's first chip, else its toggle (the chip it was on is gone). */
function refocus(card: HTMLElement | null) {
	if (!card?.isConnected) return;
	const to =
		card.querySelector<HTMLElement>('[data-testid="file-chapter-chip"]') ??
		card.querySelector<HTMLElement>(":scope > header button[data-file-toggle]");
	to?.focus({ preventScroll: true });
}

const EMPTY: Progress = {
	clusters: { total: 0, reviewed: 0, crossedOff: 0 },
	lines: { total: 0, reviewed: 0, crossedOff: 0 },
	files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
};
