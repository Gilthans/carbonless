import { PinIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import {
	type CSSProperties,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { DiffSide, FileView } from "../../shared/types";
import { overviewQuery, sessionQuery } from "../api";
import { rangeText } from "../code/Invisibles";
import { dockedDrawer } from "../DrawerShell";
import { ScissorsIcon } from "../ScissorsIcon";
import { Spinner } from "../Spinner";
import { useShortcut } from "../shortcuts";
import { Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { advanced, sideBySide } from "../viewSettings";
import {
	cellLine,
	LINE_CELL,
	type NoLine,
	noLineIn,
	onGithub,
	spanOfCells,
	spanOfRange,
} from "./codeSpan";
import {
	anchorLines,
	getPicks,
	type Picks,
	pickKey,
	setPicks,
	setSplitPreview,
	usePicks,
} from "./linePicks";
import { renderedSpanOf } from "./renderedSpans";
import {
	actionAllowed,
	type CodeSpan,
	type SelectionAction,
	type SelectionContext,
	selectionActions,
	subscribeSelectionActions,
} from "./selectionActions";
import { useThreadsOn } from "./source";
import {
	endMoveMode,
	getMoving,
	moveAnchorOf,
	NOT_IN_FULL_DIFF,
	useMoveMode,
	useMoveWrites,
} from "./threadMove";
import { type SplitLine, splitEdit, useLayoutEdit } from "./useLayoutEdit";

/**
 * The diff rows of file `path` as drawn, top down, each its code cells'
 * lines (side by side: a pair row's two): what a side-by-side pick
 * covers (rowsPicked).
 */
function tableRows(path: string): SplitLine[][] {
	const out: SplitLine[][] = [];
	for (const tr of document.querySelectorAll('tr[data-testid="diff-line"]')) {
		if (tr.closest("[data-path]")?.getAttribute("data-path") !== path) continue;
		out.push(
			[...tr.querySelectorAll(`[${LINE_CELL}]`)].flatMap((cell) => {
				const c = cellLine(cell);
				if (!c) return [];
				return [
					{
						side: c.side,
						line: c.line,
						...(c.base !== undefined ? { base: c.base } : {}),
					},
				];
			}),
		);
	}
	return out;
}

/**
 * An Escape that something other than a link's pick may take: pressed in
 * a field, a dialog, a popover or a menu, or with a visible dialog or a
 * popover open.
 */
function escapeTaken(e: KeyboardEvent): boolean {
	const at = e.target instanceof Element ? e.target : document.activeElement;
	if (
		at?.matches("input, select, textarea, [contenteditable]") ||
		at?.closest("dialog, [role=dialog], [role=menu], [popover]")
	) {
		return true;
	}
	// An open dialog the reader sees (a kept page's hidden one doesn't count).
	for (const d of document.querySelectorAll<HTMLElement>("dialog[open]")) {
		if (d.checkVisibility ? d.checkVisibility() : d.offsetParent !== null) {
			return true;
		}
	}
	try {
		return document.querySelector(":popover-open") !== null;
	} catch {
		// No :popover-open (an older engine): nothing open to tell.
		return false;
	}
}

/** What the bar acts on: a span, where it ends on screen, and its text. */
export interface BarTarget {
	span: CodeSpan;
	/** Both ends are lines of GitHub's diff. */
	inDiff: boolean;
	/** An end is a since-view line GitHub's diff hasn't (CAR-293). */
	sameAsBase: boolean;
	/** Why a line of it has no GitHub line (codeSpan.ts noLineIn), or null. */
	noLine: NoLine | null;
	/** Viewport rects: the selection's first and last line, and all of it. */
	first: DOMRect;
	last: DOMRect;
	box: DOMRect;
	/**
	 * The viewport x the bar goes by: centered on it (where a selection was
	 * let go), or starting at it (`after`: just right of picked numbers, so
	 * it never covers the numbers a pick extends to).
	 */
	anchor: number;
	after?: boolean;
	/** Text selected (vs lines picked). */
	text: boolean;
	/** The text selected, as a copy gives it (none for picked lines). */
	selected?: string;
	/** Selected in the Rendered view of a Markdown file (CAR-356). */
	rendered?: boolean;
	/**
	 * Its lines as shown, picked or under the selection; none in a
	 * rendered view. Split cluster makes them one cluster: unified, these
	 * lines; side by side, every changed line of the rows they are on
	 * (splitEdit).
	 */
	lines?: readonly SplitLine[];
	/**
	 * In a file without threads (a review artifact's, `data-no-threads`):
	 * no Comment, no Ask agent there, whatever the page offers elsewhere.
	 */
	noThreads?: boolean;
}

/** Whether `node` is inside a file without threads (FileDiff's `data-no-threads`). */
function noThreadsAt(node: Node | null | undefined): { noThreads?: true } {
	const el = node instanceof Element ? node : node?.parentElement;
	return el?.closest("[data-no-threads]") ? { noThreads: true } : {};
}

const GAP = 6;
const MARGIN = 8;
/**
 * Below text selected on a touch screen: room for the selection's end
 * handle, which hangs under the last line, so it stays grabbable.
 */
export const HANDLE_GAP = 28;

/**
 * The part of the layout viewport the bar may use, in its (and
 * getBoundingClientRect's) coordinates: what the visual viewport shows
 * (pinch zoom pans and shrinks it), inside the safe-area insets.
 */
export interface BarView {
	left?: number;
	top?: number;
	w: number;
	h: number;
}

/** A span as one string, to tell spans apart. */
const keyOf = (span: CodeSpan) => JSON.stringify(span);

/**
 * Where the floating bar goes, never over the selection when it can help
 * it: `below` its visible end (GAP, or HANDLE_GAP under text on a touch
 * screen), else above its start, else beside it (right, then left), else
 * the view's bottom right corner. Below or above, it goes by the target's
 * `anchor`. It always stays inside `view`.
 */
export function placeBar(
	target: Pick<BarTarget, "first" | "last" | "box" | "anchor" | "after">,
	size: { w: number; h: number },
	view: BarView,
	below = GAP,
): { top: number; left: number } {
	const { w, h } = size;
	const x0 = view.left ?? 0;
	const y0 = view.top ?? 0;
	const x1 = x0 + view.w;
	const y1 = y0 + view.h;
	const clampX = (x: number) =>
		Math.round(Math.min(Math.max(x0 + MARGIN, x), x1 - w - MARGIN));
	// The visible end: the last line, or the view's bottom when it's below.
	const end = Math.min(target.last.bottom, y1);
	const left = clampX(target.after ? target.anchor : target.anchor - w / 2);
	if (target.last.bottom <= y1 && end + below + h <= y1 - MARGIN) {
		return { top: Math.round(end + below), left };
	}
	if (target.first.top >= y0 && target.first.top - GAP - h >= y0 + MARGIN) {
		return { top: Math.round(target.first.top - GAP - h), left };
	}
	const top = Math.round(
		Math.min(Math.max(y0 + MARGIN, end - h), y1 - h - MARGIN),
	);
	if (target.box.right + GAP + w <= x1 - MARGIN) {
		return { top, left: Math.round(target.box.right + GAP) };
	}
	if (target.box.left - GAP - w >= x0 + MARGIN) {
		return { top, left: Math.round(target.box.left - GAP - w) };
	}
	return {
		top: Math.round(y1 - h - MARGIN),
		left: Math.round(x1 - w - MARGIN),
	};
}

/**
 * What the screen shows of the page now (BarView): the visual viewport.
 * (The safe-area insets are 0 without `viewport-fit=cover`, which
 * index.html doesn't set: the browser keeps the page out of them.)
 */
export function currentView(): BarView {
	const vv = window.visualViewport;
	const left = vv?.offsetLeft ?? 0;
	let w = vv?.width ?? document.documentElement.clientWidth;
	// A drawer docked on the right (the review conversation's, the
	// glossary's; not a phone's full screen) takes that much of it: the bar
	// stays left of it.
	const drawer = dockedDrawer();
	if (drawer) {
		const x = drawer.getBoundingClientRect().left;
		if (x > left) w = Math.min(w, x - left);
	}
	return {
		left,
		top: vv?.offsetTop ?? 0,
		w,
		h: vv?.height ?? window.innerHeight,
	};
}

/**
 * Touch decides the handle's room and the scroll-once, not the screen's
 * width (a phone in landscape, a tablet): the last press's pointer type,
 * else whether the main pointer is coarse.
 */
let lastPointer: string | null = null;
/** A finger is on the screen (a selection may still be in the making). */
let fingerDown = false;
const lifted = new Set<() => void>();
if (typeof document !== "undefined") {
	document.addEventListener(
		"pointerdown",
		(e) => {
			lastPointer = e.pointerType || lastPointer;
		},
		true,
	);
	document.addEventListener(
		"touchstart",
		() => {
			fingerDown = true;
		},
		{ capture: true, passive: true },
	);
	const lift = (e: TouchEvent) => {
		if (e.touches.length > 0) return;
		fingerDown = false;
		for (const f of lifted) f();
	};
	document.addEventListener("touchend", lift, true);
	document.addEventListener("touchcancel", lift, true);
}

/** Whether the selection was made by touch (or a pen). */
function byTouch(): boolean {
	if (lastPointer) return lastPointer !== "mouse";
	return (
		typeof window.matchMedia === "function" &&
		window.matchMedia("(pointer: coarse)").matches
	);
}

/** For tests: forget the last press and any finger. */
export function resetPointer() {
	lastPointer = null;
	fingerDown = false;
}

/**
 * Where a text selection shows: the selected text on its first and last
 * line, from the range's rects within each line's code (`code`: its
 * `[data-code]` box). A range across whole rows also reports the rows' and
 * cells' own boxes, the full table wide, and a row's bubble sits at the
 * cell's far end: neither is the text. A line with no text selected in it
 * stands at its code's start. The bar centers where the drag ended: the
 * selection's end, or its start when it was made backwards.
 */
export function textGeometry(
	rects: readonly DOMRect[],
	code: { head: DOMRect; last: DOMRect },
	reversed: boolean,
): { first: DOMRect; last: DOMRect; anchor: number } {
	const lineOf = (c: DOMRect) => {
		const on = rects.filter(
			(r) =>
				r.left >= c.left - 1 &&
				r.right <= c.right + 1 &&
				r.top >= c.top - 1 &&
				r.bottom <= c.bottom + 1 &&
				(r.width > 0 || r.height > 0),
		);
		if (on.length === 0) return new DOMRect(c.left, c.top, 0, c.height);
		const left = Math.min(...on.map((r) => r.left));
		const right = Math.max(...on.map((r) => r.right));
		return new DOMRect(left, c.top, right - left, c.height);
	};
	const first = lineOf(code.head);
	const last = lineOf(code.last);
	return { first, last, anchor: reversed ? first.left : last.right };
}

/** A rect's box, or none where the engine has no geometry (test DOMs). */
const rectOf = (el: Element | null | undefined) =>
	el && typeof el.getBoundingClientRect === "function"
		? el.getBoundingClientRect()
		: new DOMRect();

const ofSelection = (commit: string, earlier?: string): BarTarget | null => {
	const selection = document.getSelection();
	if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
		return null;
	}
	const range = selection.getRangeAt(0);
	const found = spanOfRange(range, commit, earlier);
	if (!found) return ofRendered(range, selection, commit, earlier);
	// (Engines without range geometry, such as test DOMs: no rects.)
	const rects =
		typeof range.getClientRects === "function"
			? [...range.getClientRects()]
			: [];
	const box =
		typeof range.getBoundingClientRect === "function"
			? range.getBoundingClientRect()
			: new DOMRect();
	const reversed = backwards(selection);
	const codeOf = (cell: Element) =>
		rectOf(cell.querySelector("[data-code]") ?? cell);
	return {
		...found,
		...textGeometry(
			rects,
			{ head: codeOf(found.cells.head), last: codeOf(found.cells.last) },
			reversed,
		),
		box,
		text: true,
		selected: selectionText(range, found.span),
		...noThreadsAt(found.cells.head),
	};
};

/** Made backwards: the drag ended at the start (the focus before the anchor). */
function backwards(selection: Selection): boolean {
	if (!selection.anchorNode || !selection.focusNode) return false;
	const at = document.createRange();
	at.setStart(selection.anchorNode, selection.anchorOffset);
	try {
		return at.comparePoint(selection.focusNode, selection.focusOffset) < 0;
	} catch {
		return false;
	}
}

/**
 * A selection in a rendered view (the Rendered view of a Markdown file,
 * CAR-356): its blocks' lines, placed by the text selected; the text when it is in one block (all the Glossary
 * reads; never walked over many).
 */
function ofRendered(
	range: Range,
	selection: Selection,
	commit: string,
	earlier?: string,
): BarTarget | null {
	const found = renderedSpanOf(range, commit, earlier);
	if (!found) return null;
	// The selected text's own boxes, never an element's (a block wholly
	// selected, the other column's text, a thread under it): its first
	// line in the first block, its last in the last.
	const rectsOf = (r: Range) =>
		typeof r.getClientRects === "function"
			? [...r.getClientRects()].filter((b) => b.width > 0 && b.height > 0)
			: [];
	const heads = rectsOf(found.text.first);
	const tails = rectsOf(found.text.last);
	const first = heads[0] ?? new DOMRect();
	const last = tails.at(-1) ?? first;
	const box = new DOMRect(
		Math.min(first.left, last.left),
		first.top,
		Math.max(first.right, last.right) - Math.min(first.left, last.left),
		last.bottom - first.top,
	);
	return {
		span: found.span,
		inDiff: found.inDiff,
		sameAsBase: found.sameAsBase,
		noLine: found.noLine,
		first,
		last,
		anchor: backwards(selection) ? first.left : last.right,
		box,
		text: true,
		rendered: true,
		...noThreadsAt(range.startContainer),
		...(found.rows.head === found.rows.last
			? { selected: rangeText(range) }
			: {}),
	};
}

/**
 * The selected text, as a copy gives it, for a span on one line of one
 * side (all an action reads text for: the Glossary's word); undefined for
 * anything wider, never walked. Cheap: one line's range sits in its cell.
 * (Read again on every scroll frame while the bar shows.)
 */
export function selectionText(
	range: Range,
	span: CodeSpan,
): string | undefined {
	if (span.subject !== "line") return undefined;
	if ((span.startLine ?? span.line) !== span.line) return undefined;
	if ((span.startSide ?? span.side) !== span.side) return undefined;
	return rangeText(range);
}

/**
 * Where the bar starts for picked lines: just right of a number cell, so
 * it never covers the numbers a pick extends to. Unified, the row's last
 * (the new numbers), whichever was picked; side by side, the number of
 * the side the pick's focus was picked from (`column`), so the bar is by
 * the side the reader clicked.
 */
export function pickAnchor(row: Element, column?: DiffSide): number {
	const split =
		row.closest("table")?.getAttribute("data-view") === "side-by-side";
	const numbers = row.querySelectorAll(
		'td[data-testid="old"], td[data-testid="new"]',
	);
	const own =
		split && column
			? row.querySelector(
					`td[data-testid="${column === "LEFT" ? "old" : "new"}"]`,
				)
			: null;
	return rectOf(own ?? numbers[numbers.length - 1] ?? row).right + GAP;
}

const ofPicks = (
	picks: Picks,
	commit: string,
	earlier?: string,
): BarTarget | null => {
	// A unified Table pair row's removed line is picked with it, the
	// comment on its added one (anchorLines, CAR-516).
	const own = anchorLines(picks.lines);
	const head = own[0];
	const tail = own[own.length - 1];
	if (!head || !tail) return null;
	const rowOf = (line: number, side: string) =>
		document
			.querySelector(
				`[data-path="${CSS.escape(picks.path)}"] tr[data-${side === "LEFT" ? "old" : "new"}-no="${line}"] > [${LINE_CELL}][data-side="${side}"]`,
			)
			?.closest("tr") ?? null;
	const firstRow = rowOf(head.line, head.side);
	const lastRow = rowOf(tail.line, tail.side);
	if (!firstRow || !lastRow) return null;
	const span = spanOfCells(
		{ ...head, cell: firstRow },
		{ ...tail, cell: lastRow },
		commit,
		undefined,
		earlier,
	);
	const first = firstRow.getBoundingClientRect();
	const last = lastRow.getBoundingClientRect();

	return {
		span,
		inDiff: onGithub(head) && onGithub(tail),
		sameAsBase: !!(head.offGithub || tail.offGithub),
		noLine: noLineIn(own, earlier),
		first,
		last,
		box: new DOMRect(
			Math.min(first.left, last.left),
			first.top,
			Math.max(first.right, last.right) - Math.min(first.left, last.left),
			last.bottom - first.top,
		),
		// Side by side, by the number column picked from, else its focus's side.
		anchor: pickAnchor(lastRow, picks.column ?? picks.focus.side),
		...noThreadsAt(firstRow),
		after: true,
		text: false,
		lines: picks.lines,
	};
};

/**
 * The actions for what is selected in Files changed: text in the code, or
 * lines picked by their numbers. One icon button per registered action
 * (selectionActions.ts), disabled with its reason as the tooltip when it
 * can't run there. The bar floats just below the selection's end (above
 * it when there's no room), never over it; on a phone a little lower,
 * clear of the selection's end handle, inside what the screen shows of
 * the page (pinch zoom, the safe area). It never takes the
 * selection (a mouse press on it doesn't clear it: copying still works),
 * and the span is read when the selection settles, so an action gets it
 * even if a tap clears the selection first. Escape dismisses it and clears
 * picked lines; an action clears both.
 */
export function SelectionBar(props: {
	files: readonly FileView[];
	/**
	 * The head the diff shows (an earlier patch set's, or the head in the
	 * since view): a span's lines are its lines, so its anchor names it.
	 * The session's snapshot head when not given.
	 */
	commit?: string;
	/**
	 * The diff on screen is the viewed head's (useHeadSure; default yes):
	 * until it is, a span's lines are the old head's, so line actions wait.
	 */
	headSure?: boolean;
	/** An earlier patch set: Comment off (Ask agent stays), no Split cluster. */
	readOnly?: boolean;
	/**
	 * The review's revision the files are (ReviewView.revision): where
	 * Split cluster sends its edit (CAR-240). No Split cluster without it.
	 */
	revision?: string;
	/** The since view: a removed line is named by its base line (splitEdit). */
	since?: boolean;
	/**
	 * A chapter's page is shown (CAR-537): it draws no custom cluster
	 * layout, so it offers no Split cluster.
	 */
	chapterPage?: boolean;
	/**
	 * The since view: the compared patch set's head, where a span of lines
	 * only it had goes (CAR-233).
	 */
	earlier?: string;
	/**
	 * The since view's files the full diff doesn't have (GoneFile): a
	 * thread can't be placed on their lines (CAR-256).
	 */
	gonePaths?: ReadonlySet<string>;
}) {
	const sessionHead =
		useQuery({ ...sessionQuery, enabled: false }).data?.snapshotHead ?? "";
	const commit = props.commit || sessionHead;
	const overview = useQuery({ ...overviewQuery, enabled: false }).data;
	const picks = usePicks();
	const wide = useMedia(NOT_PHONE);
	// Move mode (CAR-139): the bar offers "Place here" alone.
	const moving = useMoveMode();
	const moveWrites = useMoveWrites();
	const registered = useSyncExternalStore(
		subscribeSelectionActions,
		selectionActions,
		selectionActions,
	);
	// A page without threads (source.tsx) offers no Comment, no Ask agent.
	const pageThreads = useThreadsOn();
	const [text, setText] = useState<BarTarget | null>(null);
	/** Escape put the bar away for this span (until the span changes). */
	const [dismissed, setDismissed] = useState<string | null>(null);
	/** A press on the bar: the selection it may clear is still the bar's. */
	const pressing = useRef(false);
	const bar = useRef<HTMLDivElement>(null);
	const read = useCallback(() => {
		if (!commit) return;
		const next = ofSelection(commit, props.earlier);
		// A tap on the bar may clear the selection before its click: the
		// bar keeps the span it shows until then.
		if (!next && pressing.current) return;
		// Text selected: it, not picked lines, is what the bar acts on.
		if (next && getPicks()) setPicks(null);
		setText(next);
	}, [commit, props.earlier]);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		// While a selection is being made it changes on every move: read it
		// once it settles, and at once when the pointer or key lets go.
		const later = () => {
			clearTimeout(timer);
			timer = setTimeout(read, 200);
		};
		const now = () => {
			clearTimeout(timer);
			timer = setTimeout(read, 0);
		};
		document.addEventListener("selectionchange", later);
		document.addEventListener("pointerup", now);
		document.addEventListener("keyup", now);
		lifted.add(now);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("selectionchange", later);
			document.removeEventListener("pointerup", now);
			document.removeEventListener("keyup", now);
			lifted.delete(now);
		};
	}, [read]);
	const target =
		text ?? (picks && commit ? ofPicks(picks, commit, props.earlier) : null);
	const targetKey = target ? keyOf(target.span) : null;
	// A link's pick (CAR-449) shows no bar until a picked number is clicked.
	const quiet = !text && picks?.quiet === true;
	const hidden = !target || dismissed === targetKey || quiet;
	// Escape clears a link's pick too (the bar's own Escape needs it shown),
	// unless it was another's to take: a field, a dialog, a popover.
	useEffect(() => {
		if (!quiet) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented) return;
			if (escapeTaken(e)) return;
			setPicks(null);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [quiet]);
	// Escape's dismissal lasts while its span does: gone or changed, a span
	// picked or selected again (even the same one) brings the bar back.
	useEffect(() => {
		if (dismissed !== null && dismissed !== targetKey) setDismissed(null);
	}, [dismissed, targetKey]);
	// Rects move with the page: read again on scroll and resize, once a frame.
	const [, setTick] = useState(0);
	const reading = text !== null;
	useEffect(() => {
		if (hidden) return;
		let frame = 0;
		const move = () => {
			if (frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				if (reading) setText(ofSelection(commit, props.earlier));
				else setTick((n) => n + 1);
			});
		};
		window.addEventListener("scroll", move, { passive: true, capture: true });
		window.addEventListener("resize", move);
		// Pinch zoom pans and resizes what the screen shows, page unmoved.
		const vv = window.visualViewport;
		vv?.addEventListener("scroll", move);
		vv?.addEventListener("resize", move);
		// Lines moving under it without a scroll (a thread or composer
		// opening, context loading, highlighting arriving): the page's
		// files section changes size.
		const section = bar.current?.closest("section");
		const observer =
			section && typeof ResizeObserver !== "undefined"
				? new ResizeObserver(move)
				: null;
		if (section) observer?.observe(section);
		return () => {
			observer?.disconnect();
			cancelAnimationFrame(frame);
			window.removeEventListener("scroll", move, { capture: true });
			window.removeEventListener("resize", move);
			vv?.removeEventListener("scroll", move);
			vv?.removeEventListener("resize", move);
		};
	}, [hidden, reading, commit, props.earlier]);
	const clear = useCallback(() => {
		setPicks(null);
		setText(null);
		document.getSelection()?.removeAllRanges();
	}, []);
	const shownKey = hidden || !target ? null : keyOf(target.span);
	const isText = target?.text ?? false;
	useEffect(() => {
		if (!shownKey) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented) return;
			// Away until the span changes (the selection itself stays).
			setDismissed(shownKey);
			if (!isText) setPicks(null);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [shownKey, isText]);
	// The first Tab after a selection goes to the bar (it is last in the
	// page's order), without touching the selection.
	const tabbed = useRef<string | null>(null);
	const shownPath = target?.span.path;
	useEffect(() => {
		if (!shownKey || !shownPath) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Tab" || e.shiftKey || e.defaultPrevented) return;
			const el = bar.current;
			if (!el || el.contains(document.activeElement)) return;
			if (tabbed.current === shownKey) return;
			// Only from the page itself or the diff: never from a form
			// control, a dialog or popover, or anything else with its own
			// next stop.
			const active = document.activeElement;
			const fromPage = !active || active === document.body;
			const fromDiff =
				active instanceof HTMLElement &&
				active.closest(`[data-path="${CSS.escape(shownPath)}"]`) !== null &&
				!active.matches("input, select, textarea, [contenteditable]") &&
				active.closest("dialog, [role=dialog], [popover]") === null;
			if (!fromPage && !fromDiff) return;
			tabbed.current = shownKey;
			e.preventDefault();
			el.querySelector<HTMLButtonElement>("button")?.focus({
				preventScroll: true,
			});
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [shownKey, shownPath]);
	const [place, setPlace] = useState<{ top: number; left: number } | null>(
		null,
	);
	// By touch, room under text for its end handle.
	const touch = byTouch();
	const below = touch && target?.text ? HANDLE_GAP : GAP;
	// A phone's own Copy menu sits above a selection: when the bar first
	// comes for a selection by touch with no room under it, the page moves
	// up once to make it (the list's end padded by --selection-room so it
	// can), once the finger is off the screen: never under a finger, and
	// not again as the handles are dragged. Per kind: picks giving way to
	// a text selection get theirs.
	const scrolled = useRef<"text" | "picks" | null>(null);
	useLayoutEffect(() => {
		const el = bar.current;
		const root = document.documentElement;
		if (!target) scrolled.current = null;
		if (hidden || !target || !el) {
			root.style.removeProperty("--selection-room");
			setPlace(null);
			return;
		}
		const size = { w: el.offsetWidth, h: el.offsetHeight };
		const room = below + size.h + MARGIN;
		if (touch) root.style.setProperty("--selection-room", `${room}px`);
		else root.style.removeProperty("--selection-room");
		const view = currentView();
		let at = target;
		const kind = target.text ? "text" : "picks";
		if (touch && !fingerDown && scrolled.current !== kind) {
			scrolled.current = kind;
			const top = view.top ?? 0;
			// Whole pixels, up: the page scrolls by whole ones, and a
			// fraction short leaves the bar no room under the line.
			const short = Math.ceil(target.last.bottom + room - (top + view.h));
			// Only while the selection's start stays on screen.
			if (short > 0 && target.first.top - short >= top) {
				const y = window.scrollY;
				window.scrollBy({ top: short, behavior: "instant" });
				// Where it is now (a scroll event reads it again a frame later).
				const moved = window.scrollY - y;
				const up = (r: DOMRect) =>
					new DOMRect(r.x, r.y - moved, r.width, r.height);
				at = {
					...target,
					first: up(target.first),
					last: up(target.last),
					box: up(target.box),
				};
			}
		}
		const next = placeBar(at, size, view, below);
		setPlace((p) => (p?.top === next.top && p.left === next.left ? p : next));
	});
	useEffect(
		() => () => {
			document.documentElement.style.removeProperty("--selection-room");
		},
		[],
	);
	// Threads only where the page and the file have them (source.tsx).
	const threadsOn = pageThreads && target?.noThreads !== true;
	const actions = registered.filter((a) => actionAllowed(a, threadsOn));
	const file =
		target && !target.noThreads
			? props.files.find((f) => f.path === target.span.path)
			: undefined;
	const ctx: SelectionContext | null =
		target && overview
			? {
					writes: overview.writes,
					commentLeft: overview.commentLeft !== false,
					file: {
						binary: file?.binary ?? false,
						submodule: file?.submodule ?? false,
					},
					inDiff: target.inDiff,
					sameAsBase: target.sameAsBase,
					noLine: target.noLine ?? undefined,
					headUnsure: props.headSure === false,
					readOnly: props.readOnly === true,
					gone: props.gonePaths?.has(target.span.path) === true,
					...(target.selected !== undefined ? { text: target.selected } : {}),
					...(target.rendered ? { rendered: true } : {}),
				}
			: null;
	// The Advanced setting's Split cluster (CAR-240): the picked rows
	// become one cluster. Only where a layout can be edited (the latest
	// patch set, its head's diff shown, a file with lines) and where the
	// span holds a changed row of this snapshot.
	const advancedOn = advanced.use();
	const layout = useLayoutEdit(props.revision ?? "", target?.span.path ?? "");
	// Side by side, the rows the pick covers (owner, 2026-12-06: "split by
	// the rows you see"): every changed line on them, both columns.
	const sbs = sideBySide.use();
	const picked = target?.lines;
	const path = target?.span.path;
	const editable = Boolean(
		advancedOn &&
			props.revision &&
			!props.readOnly &&
			props.headSure !== false &&
			!props.chapterPage &&
			file &&
			!props.gonePaths?.has(file.path) &&
			file.clusters.some((c) => c.kind === "lines"),
	);
	// A text selection's target is rebuilt on every scroll frame (its rects
	// move): the split, and the rows it reads, follow the lines alone.
	const pickedKey = picked
		? picked.map((l) => `${pickKey(l)}:${l.base ?? ""}`).join(" ")
		: "";
	const pickedNow = useRef(picked);
	pickedNow.current = picked;
	const since = props.since === true;
	const { split: splitAt, previewKeys } = useMemo(() => {
		const lines = pickedNow.current;
		if (!editable || !file || !lines || !pickedKey) {
			return { split: null, previewKeys: "" };
		}
		// The drawn rows, both views: where an unpicked side's lines showed.
		const rows = path ? tableRows(path) : undefined;
		const r = splitEdit(file, lines, since, rows && { rows, sideBySide: sbs });
		// The lines of the picked rows besides the picked ones (side by
		// side: a pick in one column takes its rows' other column too),
		// outlined before the scissors.
		const keys =
			r && rows && sbs
				? rows
						.flat()
						.filter((l) => r.has(l))
						.map(pickKey)
						.sort()
						.join(" ")
				: "";
		return { split: r?.edit ?? null, previewKeys: keys };
	}, [editable, file, pickedKey, sbs, path, since]);
	useEffect(() => {
		setSplitPreview(
			previewKeys && path
				? { path, keys: new Set(previewKeys.split(" ")) }
				: null,
		);
	}, [previewKeys, path]);
	useEffect(() => () => setSplitPreview(null), []);
	const splitting = layout.pending === "split";
	const split = () => {
		if (!splitAt || layout.pending !== null) return;
		void layout.run(splitAt).then(clear);
	};
	const run = (action: SelectionAction) => {
		if (!target) return;
		action.start(target.span, target.selected);
		clear();
	};
	const shown = target && ctx && !hidden ? { target, ctx } : null;
	const now = useRef(shown);
	now.current = shown;
	// `c` comments on what is selected, `a` asks the agent (desktop only: a
	// phone has no keyboard shortcuts). Ctrl/Cmd+C stays the browser's copy.
	const byKey = (key: string) => () => {
		const cur = now.current;
		const action = selectionActions().find(
			(a) => a.shortcut === key && actionAllowed(a, threadsOn),
		);
		return (
			wide &&
			getMoving() === null &&
			cur !== null &&
			action !== undefined &&
			action.available(cur.target.span, cur.ctx) === true
		);
	};
	const runKey = (key: string) => (e: KeyboardEvent) => {
		const action = selectionActions().find(
			(a) => a.shortcut === key && actionAllowed(a, threadsOn),
		);
		if (!action || !now.current) return;
		e.preventDefault();
		run(action);
	};
	useShortcut({
		keys: "c",
		label: "Comment on selection",
		group: "Files changed",
		when: byKey("c"),
		run: runKey("c"),
	});
	useShortcut({
		keys: "a",
		label: "Ask agent about selection",
		group: "Files changed",
		when: byKey("a"),
		run: runKey("a"),
	});
	useShortcut({
		keys: "g",
		label: "Add selection to the glossary",
		group: "Files changed",
		when: byKey("g"),
		run: runKey("g"),
	});
	if (!target || hidden || !ctx) return null;
	if (moving) {
		const span = target.span;
		const picked =
			span.subject === "line" &&
			span.side !== undefined &&
			span.line !== undefined;
		// GitHub's (the full diff's) lines, as the span names them; none
		// for a line of neither the base nor the head (target.noLine).
		const anchor = moveAnchorOf(span, target.noLine);
		const gone = props.gonePaths?.has(span.path) === true;
		const ok = anchor !== null && !gone && moveWrites?.to != null;
		return (
			<div
				ref={bar}
				role="toolbar"
				aria-label="Move thread"
				data-testid="selection-bar"
				data-move-mode
				onPointerDown={() => {
					pressing.current = true;
					setTimeout(() => {
						pressing.current = false;
					}, 600);
				}}
				onMouseDown={(e) => e.preventDefault()}
				style={(place ?? { top: -9999, left: -9999 }) satisfies CSSProperties}
				className="fixed z-40 flex gap-0.5 rounded-lg border border-edge bg-overlay p-0.5 shadow-float"
			>
				<Tooltip
					content={
						ok
							? "Place here"
							: gone
								? NOT_IN_FULL_DIFF
								: picked
									? "Not a line of the base or the head"
									: "Pick lines to place it on"
					}
				>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Place here"
							aria-disabled={!ok || undefined}
							data-action="place-here"
							onClick={() => {
								if (!ok || !anchor || !moveWrites) return;
								moveWrites.move(moving.thread, anchor);
								endMoveMode();
								clear();
							}}
							className="flex h-10 items-center justify-center gap-1.5 rounded-md px-2.5 text-sm font-medium text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:text-faint"
						>
							<PinIcon size={16} aria-hidden className="text-accent" />
							Place here
						</button>
					)}
				</Tooltip>
			</div>
		);
	}
	return (
		<div
			ref={bar}
			role="toolbar"
			aria-label="Selection actions"
			data-testid="selection-bar"
			onPointerDown={() => {
				pressing.current = true;
				setTimeout(() => {
					pressing.current = false;
				}, 600);
			}}
			// A mouse press on the bar keeps the selection (and so copying).
			onMouseDown={(e) => e.preventDefault()}
			style={(place ?? { top: -9999, left: -9999 }) satisfies CSSProperties}
			className="fixed z-40 flex gap-0.5 rounded-lg border border-edge bg-overlay p-0.5 shadow-float"
		>
			{actions
				.filter((action) => target.text || !action.textOnly)
				.map((action) => {
					const ok = action.available(target.span, ctx);
					const IconEl = action.icon;
					// The key shows on a desktop only: a phone has no shortcuts.
					const tip =
						ok !== true
							? ok
							: wide && action.shortcut
								? `${action.label} (${action.shortcut})`
								: action.label;
					return (
						<Tooltip key={action.id} content={tip} describe={ok !== true}>
							{({ ref, onMouseEnter, onMouseLeave, ...rest }) => (
								// biome-ignore lint/a11y/noStaticElementInteractions: hover only; the button inside is the control.
								<span
									ref={ref}
									onMouseEnter={onMouseEnter}
									onMouseLeave={onMouseLeave}
									className="flex shrink-0"
								>
									{/* Disabled but focusable: a tap or Tab shows why. */}
									<button
										type="button"
										{...rest}
										data-action={action.id}
										aria-label={action.label}
										aria-disabled={ok !== true || undefined}
										onClick={() => {
											if (ok === true) run(action);
										}}
										className="flex h-10 w-10 items-center justify-center rounded-md text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:text-faint aria-disabled:hover:bg-transparent"
									>
										<IconEl
											size={18}
											aria-hidden
											className={ok === true ? action.iconClassName : undefined}
										/>
									</button>
								</span>
							)}
						</Tooltip>
					);
				})}
			{splitAt && (
				<Tooltip content="Split cluster" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							data-action="split-cluster"
							aria-label="Split cluster"
							aria-busy={splitting || undefined}
							disabled={layout.pending !== null}
							onClick={split}
							className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed"
						>
							{splitting ? (
								<Spinner label="Splitting cluster" size={16} />
							) : (
								<ScissorsIcon />
							)}
						</button>
					)}
				</Tooltip>
			)}
		</div>
	);
}
