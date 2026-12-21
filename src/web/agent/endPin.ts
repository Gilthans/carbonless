import { type RefObject, type UIEvent, useLayoutEffect, useRef } from "react";

/**
 * A scroll box opened at its end that follows it until the reader leaves: what grows in it (a new message, a streamed answer, a spinner
 * giving way to the answer) keeps it at the end. Scrolled up, what the
 * reader is on stays put: new content lands below it, and content changing
 * height above it (a resolve suggestion going from an earlier answer) is
 * made up for by the pin, which keeps its anchor (readingAnchor) where it
 * was (CAR-316).
 *
 * The browser's scroll anchoring is off in the box (`[overflow-anchor:none]`,
 * END_PIN): its adjustments (a stored reply taking the streamed one's place)
 * fired scroll events that read as the reader leaving the end, and the pin
 * let go (seen on a phone, CAR-246). Nor would it keep what is read: it
 * anchors on the first thing in sight, so a change between that and what
 * is read below still moved it.
 *
 * Only the reader leaves the end (CAR-410): their own input on the box
 * (a wheel, a touch drag, a scroll key, a press on its scroll bar) or a
 * leaveEnd() from what they asked for (a landing on a message). Any other
 * scroll while it follows (the browser clamping as content shrinks, React
 * restoring a scrollTop it read, a scroll event that comes after the
 * content grew again) takes it back to the end: no shrink can make it
 * let go.
 *
 * Not flex-col-reverse: in a reversed box, a reader scrolled up jumped when
 * a reply landed (measured 70px, CAR-246 and CAR-316).
 *
 * `box` is the scroll box, `content` what grows in it (both observed).
 * The pin starts (at the end) whenever `active` turns true with the box
 * mounted. `onChange` runs on every resize and scroll (the code card's
 * floating question); `held` says a jump is under way, while which a
 * scroll never counts as reaching the end and nothing is made up for.
 * Returns the box's onScroll and `leave()`, which lets go of the end until
 * the reader comes back to it.
 */
export function useEndPin(
	box: RefObject<HTMLElement | null>,
	content: RefObject<HTMLElement | null>,
	options: {
		active?: boolean;
		onChange?: () => void;
		held?: () => boolean;
	} = {},
): { onScroll: (e: UIEvent<HTMLElement>) => void; leave: () => void } {
	const active = options.active ?? true;
	const atEnd = useRef(true);
	// Where the last pin left scrollTop: its scroll event comes a frame
	// later, maybe after the content grew again, and must not read as the
	// reader leaving the end.
	const pinned = useRef<number | null>(null);
	// Its scrollTop as last seen (a pin or a scroll event): moved since by
	// the reader's input in the frame the content changed (its scroll
	// event not in yet), the pin lets go rather than undo it.
	const seen = useRef({ top: 0, height: 0 });
	// Scrolled up: what the reader is on, and where it was in the box.
	const anchor = useRef<Anchor | null>(null);
	// The reader's own input on the box is under way: what scrolls now is
	// theirs. Re-armed by each input and each scroll while it lasts.
	const reader = useRef<ReaderInput>(NO_INPUT);
	// The latest callbacks, read by the observer set up once per activation.
	const latest = useRef(options);
	latest.current = options;
	const mark = () => {
		const el = box.current;
		const inner = content.current;
		anchor.current =
			el && inner && !atEnd.current ? readingAnchor(el, inner) : null;
	};
	const toEnd = (el: HTMLElement) => {
		el.scrollTop = el.scrollHeight;
		pinned.current = el.scrollTop;
		seen.current = { top: el.scrollTop, height: el.scrollHeight };
	};
	const leave = () => {
		atEnd.current = false;
		pinned.current = null;
		mark();
		// A landing that didn't move the box off its end (nothing to scroll,
		// or the target already at the end): it follows again.
		const el = box.current;
		if (!el || typeof requestAnimationFrame === "undefined") return;
		requestAnimationFrame(() => {
			if (atEnd.current || latest.current.held?.() || !isAtEnd(el)) return;
			if (box.current !== el) return;
			atEnd.current = true;
			anchor.current = null;
		});
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: mark, toEnd and leave read refs only.
	useLayoutEffect(() => {
		const el = box.current;
		const inner = content.current;
		if (!active || !el || !inner) return;
		atEnd.current = true;
		anchor.current = null;
		const changed = () => latest.current.onChange?.();
		toEnd(el);
		// The reader's input that can take the box off its end: a wheel up;
		// an upward key (PageUp, ArrowUp, Home, Shift+Space) while focus or
		// the last press is in the box; Tab bringing focus into it; a press
		// on the box itself (its scroll bar) or with the middle button
		// (autoscroll); a mouse drag from in it (selecting text). It counts
		// until its scroll ends (scrollend) or READER_MS pass without input
		// or scroll (iOS has no scrollend).
		let timer: ReturnType<typeof setTimeout> | undefined;
		// A finger on the box: where it went down, whether it moved down
		// the screen (the box up), and whether a scroll came before that
		// showed (Chrome sends passive touchmoves late): that scroll is held,
		// neither taken back nor let go, until the finger shows whose it
		// was. A resting thumb or a tap counts for nothing.
		let touch: { y: number; up: boolean; held: boolean } | null = null;
		const quiet = () => {
			clearTimeout(timer);
			timer = undefined;
			if (!touch?.up) reader.current.on = false;
		};
		const arm = () => {
			reader.current.on = true;
			clearTimeout(timer);
			timer = setTimeout(quiet, READER_MS);
		};
		// A held scroll, now decided: the reader's, or back to the end.
		const settle = () => {
			if (!touch?.held) return;
			touch.held = false;
			if (!atEnd.current) return;
			if (reader.current.on) {
				atEnd.current = !latest.current.held?.() && isAtEnd(el);
				mark();
			} else if (!isAtEnd(el)) toEnd(el);
		};
		reader.current = {
			on: false,
			scrolled: () => {
				if (!touch) arm();
			},
			hold: () => {
				if (!touch) return false;
				touch.held = true;
				return true;
			},
			holding: () => touch?.held === true,
		};
		const onWheel = (e: WheelEvent) => {
			if (e.deltaY < 0) arm();
		};
		const onTouchStart = (e: TouchEvent) => {
			// One finger down: any finger still on record is stale.
			if (e.touches.length === 1 && touch?.held) {
				reader.current.on = false;
				settle();
			}
			const t = e.touches[0];
			touch = { y: t?.clientY ?? 0, up: false, held: false };
		};
		const onTouchMove = (e: TouchEvent) => {
			const t = e.touches[0];
			if (!touch || !t || touch.up || t.clientY - touch.y < TOUCH_PX) return;
			touch.up = true;
			clearTimeout(timer);
			reader.current.on = true;
			settle();
		};
		const onLift = () => {
			const t = touch;
			if (!t) return;
			touch = { ...t, up: false };
			if (t.up) arm();
			else {
				reader.current.on = false;
				settle();
			}
			touch = null;
		};
		// Keys go to what has focus, which may be outside the box (clicked
		// text leaves it on the body): listened to on the document.
		let pressedIn = false;
		let tabbing = false;
		let down: { x: number; y: number } | null = null;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Tab") {
				tabbing = true;
				return;
			}
			if (!upKey(e)) return;
			const f = document.activeElement;
			const free = !f || f === document.body || f === document.documentElement;
			if ((f && el.contains(f)) || (pressedIn && free)) arm();
		};
		const onKeyUp = () => {
			tabbing = false;
		};
		const onFocus = () => {
			if (tabbing) arm();
			tabbing = false;
		};
		const onBlur = () => {
			tabbing = false;
		};
		const onPress = (e: PointerEvent) => {
			pressedIn = e.target instanceof Node && el.contains(e.target);
			down = pressedIn ? { x: e.clientX, y: e.clientY } : null;
			if (pressedIn && (e.target === el || e.button === 1)) arm();
		};
		const onDrag = (e: PointerEvent) => {
			if (!down || !e.buttons || e.pointerType !== "mouse") return;
			if (Math.hypot(e.clientX - down.x, e.clientY - down.y) >= DRAG_PX) arm();
		};
		const onRelease = (e: PointerEvent) => {
			down = null;
			// A finger whose node went mid-touch (a streamed answer re-drawn):
			// its touchend never reaches the box, its pointerup the document.
			// Not a pointercancel: the browser sends that as it starts to pan,
			// with the finger still dragging.
			if (e.type === "pointerup" && e.pointerType === "touch") onLift();
		};
		const onLeaveEnd = (e: Event) => {
			// The nearest pinned box only.
			e.stopPropagation();
			leave();
		};
		const listen: [EventTarget, string, EventListener][] = [
			[el, "wheel", onWheel as EventListener],
			[el, "touchstart", onTouchStart as EventListener],
			[el, "touchmove", onTouchMove as EventListener],
			[el, "touchend", onLift],
			[el, "touchcancel", onLift],
			[el, "focusin", onFocus],
			[el, "scrollend", () => touch || quiet()],
			[el, LEAVE_END, onLeaveEnd],
			[document, "keydown", onKey as EventListener],
			[document, "keyup", onKeyUp],
			[document, "pointerdown", onPress as EventListener],
			[document, "pointermove", onDrag as EventListener],
			[document, "pointerup", onRelease as EventListener],
			[document, "pointercancel", onRelease as EventListener],
			[window, "blur", onBlur],
		];
		for (const [on, type, fn] of listen)
			on.addEventListener(type, fn, { capture: true, passive: true });
		const stop = () => {
			for (const [on, type, fn] of listen)
				on.removeEventListener(type, fn, { capture: true });
			clearTimeout(timer);
			reader.current = { ...NO_INPUT };
		};
		if (typeof ResizeObserver === "undefined") return stop;
		const pin = new ResizeObserver(() => {
			changed();
			if (!atEnd.current) {
				// What changed above the reader's anchor moved it: back.
				const a = anchor.current;
				const now = a && !latest.current.held?.() ? anchorOffset(el, a) : null;
				if (a && now !== null && Math.abs(now - a.offset) >= 1) {
					el.scrollTop += now - a.offset;
					seen.current = { top: el.scrollTop, height: el.scrollHeight };
				}
				mark();
				return;
			}
			// A scroll held for a finger's touchmove: nothing pins until then.
			if (reader.current.holding()) return;
			// The reader moved it, their scroll event not in yet: theirs.
			const moved = Math.abs(el.scrollTop - seen.current.top) >= 1;
			if (moved && reader.current.on && !isAtEnd(el)) {
				seen.current = { top: el.scrollTop, height: el.scrollHeight };
				leave();
				return;
			}
			toEnd(el);
			changed();
		});
		pin.observe(inner);
		pin.observe(el);
		return () => {
			pin.disconnect();
			stop();
		};
	}, [active, box, content]);
	return {
		onScroll: (e) => {
			const el = e.currentTarget;
			latest.current.onChange?.();
			if (
				pinned.current !== null &&
				Math.abs(el.scrollTop - pinned.current) < 1
			) {
				seen.current = { top: el.scrollTop, height: el.scrollHeight };
				return;
			}
			pinned.current = null;
			if (atEnd.current && !reader.current.on) {
				seen.current = { top: el.scrollTop, height: el.scrollHeight };
				// A finger is on the box: wait for its touchmove.
				if (reader.current.hold()) return;
				// Following, and not the reader's scroll (a clamp as content
				// shrank, a scrollTop put back, read after the content grew
				// again): back to the end (CAR-410).
				if (isAtEnd(el))
					seen.current = { top: el.scrollTop, height: el.scrollHeight };
				else toEnd(el);
				return;
			}
			if (reader.current.on) reader.current.scrolled();
			seen.current = { top: el.scrollTop, height: el.scrollHeight };
			atEnd.current = !latest.current.held?.() && isAtEnd(el);
			mark();
		},
		leave,
	};
}

/**
 * How long the reader's input counts as theirs with no further input or
 * scroll (a wheel that moved nothing has no scrollend).
 */
const READER_MS = 1000;

/** How far a finger moves down the screen before it is a drag, not a rest. */
const TOUCH_PX = 8;

/** How far a pressed mouse moves before it is a drag, not a click. */
const DRAG_PX = 8;

/** The DOM event leaveEnd sends up to a pinned box. */
const LEAVE_END = "crb-leave-end";

/**
 * Lets the pinned box around `el` (if any) go of its end, as the reader's
 * own move: call it before scrolling to something the reader asked for (a
 * landing on a message), else the pin takes the box back to its end.
 */
export function leaveEnd(el: Element): void {
	el.dispatchEvent(new Event(LEAVE_END, { bubbles: true }));
}

/**
 * A key that can scroll the box up, off its end: PageUp anywhere; in a
 * text field nothing else; ArrowUp, Home, and Shift+Space (not on a
 * button or link, which it presses).
 */
function upKey(e: KeyboardEvent): boolean {
	if (e.key === "PageUp") return true;
	const t = e.target instanceof Element ? e.target : null;
	if (
		(t as HTMLElement | null)?.isContentEditable ||
		t?.closest("input, textarea, select")
	)
		return false;
	if (e.key === "ArrowUp" || e.key === "Home") return true;
	return (
		e.key === " " &&
		e.shiftKey &&
		!t?.closest("button, [role=button], summary, a")
	);
}

/** The reader's input on a pinned box, as onScroll and the observer see it. */
interface ReaderInput {
	/** The reader's input is under way: what scrolls now is theirs. */
	on: boolean;
	/** A scroll of theirs: keeps it on. */
	scrolled: () => void;
	/** A scroll while a finger rests: held for its touchmove (true) or not. */
	hold: () => boolean;
	/** A scroll is held. */
	holding: () => boolean;
}

const NO_INPUT: ReaderInput = {
	on: false,
	scrolled: () => {},
	hold: () => false,
	holding: () => false,
};

/** At the end of its scroll (2px of slack for fractional sizes). */
export function isAtEnd(el: {
	scrollTop: number;
	clientHeight: number;
	scrollHeight: number;
}): boolean {
	return el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
}

/** A box's classes for the pin: the browser's scroll anchoring off (useEndPin). */
export const END_PIN = "[overflow-anchor:none]";

/** What the reader is on: an element, the edge kept, its offset from the box's top. */
interface Anchor {
	el: Element;
	edge: "top" | "bottom";
	offset: number;
}

/**
 * What the reader is on in `box`: the focused element inside `content`
 * when it is in sight (a comment being typed in: by its bottom while its
 * top is scrolled out, the line typed on being below), else the deepest
 * element across the box's middle, by its top. Null when there is none.
 */
function readingAnchor(box: Element, content: Element): Anchor | null {
	const b = box.getBoundingClientRect();
	const focused = document.activeElement;
	if (focused && focused !== content && content.contains(focused)) {
		const r = focused.getBoundingClientRect();
		if (r.height > 0 && r.bottom > b.top && r.top < b.bottom) {
			const edge = r.top < b.top ? "bottom" : "top";
			return { el: focused, edge, offset: r[edge] - b.top };
		}
	}
	const middle = b.top + box.clientHeight / 2;
	let at: Element = content;
	for (;;) {
		const next = [...at.children].find((c) => {
			const r = c.getBoundingClientRect();
			return r.height > 0 && r.top <= middle && r.bottom > middle;
		});
		if (!next) break;
		at = next;
	}
	if (at === content) return null;
	return {
		el: at,
		edge: "top",
		offset: at.getBoundingClientRect().top - b.top,
	};
}

/** The anchor's offset from the box's top now; null once it is gone or hidden. */
function anchorOffset(box: Element, a: Anchor): number | null {
	if (!a.el.isConnected) return null;
	const r = a.el.getBoundingClientRect();
	if (r.height === 0) return null;
	return r[a.edge] - box.getBoundingClientRect().top;
}
