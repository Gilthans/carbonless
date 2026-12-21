import {
	BookIcon,
	ChevronLeftIcon,
	PencilIcon,
	ScreenFullIcon,
	SparkleFillIcon,
	XIcon,
} from "@primer/octicons-react";
import {
	type CSSProperties,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { placeNear, Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { AlsoIn } from "./AlsoIn";
import { otherBooks, useGlossary } from "./api";
import { openBookView, openGlossary } from "./drawerStore";
import { GlossaryText } from "./GlossaryText";
import { UsedInCount } from "./usedIn/UsedIn";
import { useGlossaryIndex } from "./useGlossaryIndex";

/** How long the mouse rests on a term before its card opens (the spec's ~300 ms). */
const GLOSSARY_HOVER_MS = 300;
/** How long the card stays once the mouse leaves the term (time to move into it). */
const GLOSSARY_LEAVE_MS = 250;

/** The open card: the term it hangs from, and whether a click pinned it. */
interface CardState {
	entry: string;
	anchor: HTMLElement;
	pinned: boolean;
}

let card: CardState | null = null;
const listeners = new Set<() => void>();
const setCard = (next: CardState | null) => {
	if (card?.anchor !== next?.anchor) {
		card?.anchor.removeAttribute("data-glossary-open");
		next?.anchor.setAttribute("data-glossary-open", "");
	}
	card = next;
	for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const getCard = () => card;

export const closeGlossaryCard = (): void => {
	if (card) setCard(null);
};

const CARD_ID = "glossary-card";
const TERM = "[data-glossary]";

const termOf = (target: EventTarget | null): HTMLElement | null =>
	target instanceof Element ? target.closest<HTMLElement>(TERM) : null;
const inCard = (target: EventTarget | null): boolean =>
	target instanceof Element && target.closest(`#${CARD_ID}`) !== null;

/**
 * The glossary's definition card for terms underlined in the code
 * (CAR-335), one delegated listener set on the document (unified, side by
 * side, the since view): the mouse resting GLOSSARY_HOVER_MS on a term
 * opens it beside the term, moving into it keeps it, leaving both closes
 * it; a click (a tap on a phone) opens it pinned until Escape, Close or a
 * press elsewhere. A press that drags out a selection never opens it, and
 * a mouse with a button down (a drag) never hovers one open. Desktop: a
 * popover kept in the viewport; phone: a bottom sheet.
 */
export function GlossaryCardHost() {
	const state = useSyncExternalStore(subscribe, getCard, getCard);
	useEffect(() => {
		let openTimer: number | undefined;
		let closeTimer: number | undefined;
		const stopOpen = () => window.clearTimeout(openTimer);
		const stopClose = () => window.clearTimeout(closeTimer);
		const closeSoon = () => {
			stopClose();
			if (!card || card.pinned) return;
			closeTimer = window.setTimeout(() => {
				if (card && !card.pinned) setCard(null);
			}, GLOSSARY_LEAVE_MS);
		};
		const over = (e: PointerEvent) => {
			if (e.pointerType !== "mouse") return;
			if (inCard(e.target)) {
				stopClose();
				return;
			}
			const term = termOf(e.target);
			if (!term || e.buttons !== 0) return;
			if (card?.anchor === term) {
				stopClose();
				return;
			}
			stopOpen();
			openTimer = window.setTimeout(() => {
				const entry = term.dataset.glossary;
				if (!entry || !term.isConnected) return;
				// A pinned card stays until dismissed.
				if (card?.pinned) return;
				stopClose();
				setCard({ entry, anchor: term, pinned: false });
			}, GLOSSARY_HOVER_MS);
		};
		const out = (e: PointerEvent) => {
			if (e.pointerType !== "mouse") return;
			const from = termOf(e.target);
			const to = e.relatedTarget;
			if (from && termOf(to) === from) return;
			if (from) stopOpen();
			if (inCard(to) || (card && termOf(to) === card.anchor)) return;
			if (from === card?.anchor || inCard(e.target)) closeSoon();
		};
		const down = (e: PointerEvent) => {
			// A press (perhaps a drag's start) cancels a hover's pending open.
			stopOpen();
			if (!card || inCard(e.target)) return;
			if (termOf(e.target) === card.anchor) return;
			setCard(null);
		};
		const click = (e: MouseEvent) => {
			if (inCard(e.target)) return;
			const term = termOf(e.target);
			const entry = term?.dataset.glossary;
			if (!term || !entry) return;
			// A term in a link (the Rendered view): the click is the link's;
			// its card opens on hover.
			if (term.closest("a[href]")) return;
			// A drag that selected text, or a long press's selection: not a tap.
			const selection = document.getSelection();
			if (selection && !selection.isCollapsed) return;
			stopOpen();
			stopClose();
			setCard({ entry, anchor: term, pinned: true });
		};
		const key = (e: KeyboardEvent) => {
			if (e.key === "Escape" && card) setCard(null);
		};
		// Text selected (a double click on a word, a long press) wins over a
		// card a click just pinned: it goes. Decided by the selection itself,
		// never by click counts (a phone's tap may arrive as a click with
		// detail 2 long after the last tap there, and must still open it).
		const selected = () => {
			if (!card) return;
			const selection = document.getSelection();
			if (!selection || selection.isCollapsed) return;
			if (inCard(selection.anchorNode?.parentElement ?? null)) return;
			setCard(null);
		};
		document.addEventListener("pointerover", over);
		document.addEventListener("pointerout", out);
		document.addEventListener("pointerdown", down, true);
		document.addEventListener("click", click);
		document.addEventListener("keydown", key);
		document.addEventListener("selectionchange", selected);
		return () => {
			stopOpen();
			stopClose();
			document.removeEventListener("pointerover", over);
			document.removeEventListener("pointerout", out);
			document.removeEventListener("pointerdown", down, true);
			document.removeEventListener("click", click);
			document.removeEventListener("keydown", key);
			document.removeEventListener("selectionchange", selected);
			setCard(null);
		};
	}, []);
	if (!state) return null;
	return (
		<Card key={`${state.entry}`} entry={state.entry} anchor={state.anchor} />
	);
}

const ICON_BUTTON =
	"flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";

function Card(props: { entry: string; anchor: HTMLElement }) {
	const phone = !useMedia(NOT_PHONE);
	const { entries, hidden } = useGlossary();
	const index = useGlossaryIndex();
	// Links move the card to another entry; back returns.
	const [stack, setStack] = useState([props.entry]);
	const id = stack.at(-1) as string;
	const entry = entries?.find((e) => e.id === id);
	const box = useRef<HTMLDivElement>(null);
	const [place, setPlace] = useState<CSSProperties | null>(null);
	// Desktop: beside its term, kept in the viewport, following it on scroll.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-placed as its content changes.
	useLayoutEffect(() => {
		if (phone) return;
		let frame = 0;
		const measure = () => {
			frame = 0;
			// Its term went (the file folded, the line drawn anew): the card
			// goes too, never left at the top left.
			if (!props.anchor.isConnected) {
				closeGlossaryCard();
				return;
			}
			const el = box.current;
			if (!el) return;
			const at = placeNear(props.anchor.getBoundingClientRect(), {
				width: el.offsetWidth,
				height: el.offsetHeight,
			});
			setPlace((p) =>
				p?.left === at.left && p?.top === at.top ? p : { ...at },
			);
		};
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(measure);
		};
		measure();
		window.addEventListener("scroll", schedule, {
			passive: true,
			capture: true,
		});
		window.addEventListener("resize", schedule);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("scroll", schedule, { capture: true });
			window.removeEventListener("resize", schedule);
		};
	}, [phone, props.anchor, id, entries]);
	// Deleted (here or by the agent) while open: the card goes.
	const gone = entries !== undefined && !entry;
	useEffect(() => {
		if (gone) closeGlossaryCard();
	}, [gone]);
	if (!entry) return null;
	const open = (pane: "edit" | "entry") => {
		closeGlossaryCard();
		openGlossary({ kind: pane, id: entry.id });
	};
	return createPortal(
		<div
			ref={box}
			id={CARD_ID}
			role="dialog"
			aria-label={entry.term}
			data-testid="glossary-card"
			data-mode={phone ? "sheet" : "popover"}
			style={phone ? undefined : (place ?? { left: -9999, top: -9999 })}
			className={`fixed z-50 border border-edge bg-raised font-sans text-sm text-ink-soft shadow-float ${
				phone
					? "inset-x-0 bottom-0 max-h-[60vh] overflow-y-auto rounded-t-xl pb-[env(safe-area-inset-bottom)]"
					: "max-h-[min(70vh,32rem)] w-80 max-w-[calc(100vw-16px)] overflow-y-auto rounded-lg"
			}`}
		>
			{phone && (
				<div
					aria-hidden
					className="mx-auto mt-1.5 h-1 w-9 rounded-full bg-line-strong"
				/>
			)}
			<div className="flex min-h-10 items-center gap-0.5 border-b border-line pr-0.5 pl-3">
				<span
					data-testid="glossary-card-term"
					className="min-w-0 flex-1 truncate font-mono font-semibold text-ink"
				>
					{entry.term}
				</span>
				{entry.by === "ai" && <AgentMark />}
				<UsedInCount id={entry.id} onOpen={() => open("entry")} />
				<Tooltip content="Edit" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Edit"
							onClick={() => open("edit")}
							className={ICON_BUTTON}
						>
							<PencilIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
				<Tooltip content="Open in glossary" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Open in glossary"
							onClick={() => open("entry")}
							className={ICON_BUTTON}
						>
							<ScreenFullIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
				{phone && (
					<Tooltip content="Close" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								aria-label="Close"
								onClick={closeGlossaryCard}
								className={ICON_BUTTON}
							>
								<XIcon size={16} aria-hidden />
							</button>
						)}
					</Tooltip>
				)}
			</div>
			<div className="grid gap-1.5 px-3 pt-2 pb-2.5">
				{entry.synonyms.length > 0 && (
					<p
						data-testid="glossary-card-synonyms"
						className="text-xs text-muted"
					>
						also{" "}
						{entry.synonyms.map((s, i) => (
							<span key={s}>
								{i > 0 && ", "}
								<span className="font-mono text-ink-soft">{s}</span>
							</span>
						))}
					</p>
				)}
				{entry.definition && (
					<div data-testid="glossary-card-definition">
						<GlossaryText
							text={entry.definition}
							index={index}
							self={entry.id}
							onLink={(next) => setStack((s) => [...s, next])}
							// The file opens where the card would cover it (beside its
							// term, or the phone's sheet): the card goes.
							onFile={closeGlossaryCard}
						/>
					</div>
				)}
				{otherBooks(entry).length > 0 && (
					// An edit here reaches every review that uses these books. Each
					// name opens its book's view (the list filtered to it), as an
					// entry's book chip does; many books shrink, each with its own
					// ellipsis.
					<p
						data-testid="glossary-card-books"
						// A phone's sheet: 40px taps, the line's margins tucked into
						// the card's gaps (no further, or a neighbour takes the tap).
						className={`flex min-w-0 items-center gap-1 text-xs text-muted ${phone ? "-my-1" : ""}`}
					>
						<BookIcon size={12} aria-hidden className="shrink-0" />
						<span className="flex min-w-0 items-center overflow-hidden">
							{otherBooks(entry).map((b, i) => (
								<span key={b.id} className="flex min-w-0 items-center">
									{i > 0 && (
										<span aria-hidden className="shrink-0 px-1">
											{" · "}
										</span>
									)}
									<Tooltip content={`Open ${b.name}`} describe={false}>
										{(trigger) => (
											<button
												type="button"
												{...trigger}
												data-testid="glossary-card-book"
												data-book={b.id}
												aria-label={`Open book ${b.name}`}
												onClick={() => {
													closeGlossaryCard();
													openBookView(b.id);
												}}
												className={`min-w-0 truncate rounded-sm text-left hover:text-ink hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${phone ? "h-10" : ""}`}
											>
												{b.name}
											</button>
										)}
									</Tooltip>
								</span>
							))}
						</span>
					</p>
				)}
				<AlsoIn
					entry={entry.id}
					hidden={hidden}
					index={index}
					onLink={(next) => setStack((s) => [...s, next])}
					onFile={closeGlossaryCard}
				/>
				{stack.length > 1 && (
					<button
						type="button"
						onClick={() => setStack((s) => s.slice(0, -1))}
						className="-ml-2 flex h-10 w-fit items-center gap-1 rounded-md px-2 text-xs text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
					>
						<ChevronLeftIcon size={14} aria-hidden />
						Back
					</button>
				)}
			</div>
		</div>,
		document.body,
	);
}

/** ✨ on an entry the agent wrote (until the reviewer edits it). */
export function AgentMark(props: { small?: boolean }) {
	return (
		<Tooltip content="Written by your agent" describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label="Written by your agent"
					data-testid="glossary-agent-mark"
					tabIndex={-1}
					className={`inline-flex shrink-0 items-center justify-center text-agent-ink ${props.small ? "h-5 w-5" : "h-10 w-8"}`}
				>
					<SparkleFillIcon size={14} aria-hidden />
				</span>
			)}
		</Tooltip>
	);
}
