// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { UIEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAtEnd, leaveEnd, useEndPin } from "./endPin";

/** A scroll box whose sizes the test sets; scrollTop clamps as a browser's does. */
function scrollBox(height: number, client = 100) {
	const el = document.createElement("div");
	const size = { height, client, top: 0 };
	const clamp = (v: number) =>
		Math.max(0, Math.min(v, size.height - size.client));
	Object.defineProperties(el, {
		scrollHeight: { get: () => size.height },
		clientHeight: { get: () => size.client },
		scrollTop: {
			get: () => size.top,
			set: (v: number) => {
				size.top = clamp(v);
			},
		},
	});
	return {
		el,
		size,
		/** The content's new height (the top clamped, as a shrink does). */
		grow(h: number) {
			size.height = h;
			size.top = clamp(size.top);
		},
	};
}

/** Lays `el` out from `top` to `bottom` (px from the viewport's top). */
function rect(el: Element, top: number, bottom: number) {
	el.getBoundingClientRect = () =>
		({ top, bottom, height: bottom - top, left: 0, right: 100 }) as DOMRect;
}

let observers: { cb: ResizeObserverCallback; on: boolean }[] = [];
const resize = () =>
	act(() => {
		for (const o of observers)
			if (o.on) o.cb([], o as unknown as ResizeObserver);
	});
const saved = globalThis.ResizeObserver;
beforeEach(() => {
	observers = [];
	globalThis.ResizeObserver = class {
		o: { cb: ResizeObserverCallback; on: boolean };
		constructor(cb: ResizeObserverCallback) {
			this.o = { cb, on: true };
			observers.push(this.o);
		}
		observe() {}
		unobserve() {}
		disconnect() {
			this.o.on = false;
		}
	} as unknown as typeof ResizeObserver;
});
afterEach(() => {
	cleanup();
	document.body.replaceChildren();
	globalThis.ResizeObserver = saved;
});

function setup(
	height: number,
	options: Parameters<typeof useEndPin>[2] = {},
	active = true,
) {
	const box = scrollBox(height);
	const content = document.createElement("div");
	document.body.append(box.el);
	box.el.append(content);
	const refs = { box: { current: box.el }, content: { current: content } };
	const hook = renderHook(
		(p: { active: boolean }) =>
			useEndPin(refs.box, refs.content, { ...options, active: p.active }),
		{ initialProps: { active } },
	);
	/** A scroll event as the box is now. */
	const event = () =>
		act(() =>
			hook.result.current.onScroll({
				currentTarget: box.el,
			} as unknown as UIEvent<HTMLElement>),
		);
	/** Not the reader's: scrollTop moved (a clamp, a restore), then its event. */
	const drift = (top: number) => {
		box.el.scrollTop = top;
		event();
	};
	/** The reader's: a wheel up on the box, then the scroll it made. */
	const scroll = (top: number) => {
		box.el.dispatchEvent(
			new WheelEvent("wheel", { bubbles: true, deltaY: -100 }),
		);
		drift(top);
	};
	return { box, content, hook, scroll, drift, event };
}

describe("useEndPin", () => {
	it("opens at the end and keeps there as the content grows", () => {
		const { box } = setup(500);
		expect(box.el.scrollTop).toBe(400);
		box.grow(700);
		resize();
		expect(box.el.scrollTop).toBe(600);
	});

	it("scrolled up, growth moves nothing; back at the end, it pins again", () => {
		const { box, scroll } = setup(500);
		scroll(150);
		box.grow(900);
		resize();
		expect(box.el.scrollTop).toBe(150);
		scroll(800);
		box.grow(1000);
		resize();
		expect(box.el.scrollTop).toBe(900);
	});

	it("its own pin's late scroll event doesn't read as leaving the end", () => {
		const { box, hook } = setup(500);
		// The content grew before the pin's scroll event came.
		box.grow(600);
		act(() =>
			hook.result.current.onScroll({
				currentTarget: box.el,
			} as unknown as UIEvent<HTMLElement>),
		);
		resize();
		expect(box.el.scrollTop).toBe(500);
	});

	it("a landing (leaveEnd, then a move as the content grew) lets go", () => {
		const { box, content } = setup(500);
		const message = document.createElement("p");
		content.append(message);
		leaveEnd(message);
		box.el.scrollTop = 120;
		box.grow(550);
		resize();
		expect(box.el.scrollTop).toBe(120);
		box.grow(800);
		resize();
		expect(box.el.scrollTop).toBe(120);
	});

	it("following, a move that isn't the reader's is taken back to the end as the content grows (CAR-410)", () => {
		const { box } = setup(500);
		box.el.scrollTop = 120;
		box.grow(550);
		resize();
		expect(box.el.scrollTop).toBe(450);
	});

	it("following, a scroll event that isn't the reader's snaps back to the end: a clamp read after the content grew again (CAR-410)", () => {
		const { box, event } = setup(500);
		// The content shrank (scrollTop clamped to 200), then grew back
		// before the clamp's scroll event came: no resize to see.
		box.grow(300);
		box.size.height = 500;
		event();
		expect(box.el.scrollTop).toBe(400);
		// Still following: the next answer keeps it at the end.
		box.grow(700);
		resize();
		expect(box.el.scrollTop).toBe(600);
	});

	it("following, a scrollTop put back mid-way (not the reader's) is taken back to the end (CAR-410)", () => {
		const { box, drift } = setup(500);
		drift(150);
		expect(box.el.scrollTop).toBe(400);
		box.grow(900);
		resize();
		expect(box.el.scrollTop).toBe(800);
	});

	/** A touch event on `el`, the finger at `y`. */
	const finger = (el: Element, type: string, y = 0) => {
		const e = new Event(type, { bubbles: true });
		const touches = type === "touchend" ? [] : [{ clientY: y }];
		Object.defineProperty(e, "touches", { value: touches });
		el.dispatchEvent(e);
	};
	/** Lets go: a scroll up to 150, then growth moves nothing. */
	const letsGo = (box: ReturnType<typeof setup>) => {
		box.drift(150);
		box.box.grow(900);
		resize();
		expect(box.box.el.scrollTop).toBe(150);
	};

	it("a wheel up lets go; a wheel down at the end (passed on to the page) doesn't (CAR-410)", () => {
		const b = setup(500);
		b.box.el.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(400);
		b.box.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
		letsGo(b);
	});

	it("a press on its scroll bar lets go; with the middle button (autoscroll) too (CAR-410)", () => {
		const b = setup(500);
		b.box.el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		letsGo(b);
		const c = setup(500);
		const p = document.createElement("p");
		c.content.append(p);
		p.dispatchEvent(
			new MouseEvent("pointerdown", { bubbles: true, button: 1 }),
		);
		letsGo(c);
	});

	it("an upward key after a press on the box's text (focus left on the body) lets go; a key after a press elsewhere doesn't (CAR-410)", () => {
		const b = setup(500);
		const p = document.createElement("p");
		b.content.append(p);
		const outside = document.createElement("p");
		document.body.append(outside);
		outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		document.body.dispatchEvent(
			new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }),
		);
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(400);
		p.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		document.body.dispatchEvent(
			new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
		);
		letsGo(b);
	});

	it("a downward key doesn't let go; nor Space or Shift+Space on a button in the box (CAR-410)", () => {
		const b = setup(500);
		const button = document.createElement("button");
		b.content.append(button);
		button.focus();
		for (const init of [
			{ key: "PageDown" },
			{ key: "End" },
			{ key: " " },
			{ key: " ", shiftKey: true },
			{ key: "Enter" },
		])
			button.dispatchEvent(
				new KeyboardEvent("keydown", { ...init, bubbles: true }),
			);
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(400);
		button.dispatchEvent(
			new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }),
		);
		letsGo(b);
	});

	it("Tab bringing focus into the box lets go; focus moved there by the app doesn't (CAR-410)", () => {
		const b = setup(500);
		const link = document.createElement("a");
		link.href = "#x";
		b.content.append(link);
		link.focus();
		link.blur();
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(400);
		document.body.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
		);
		link.focus();
		document.body.dispatchEvent(
			new KeyboardEvent("keyup", { key: "Tab", bubbles: true }),
		);
		letsGo(b);
	});

	it("typing in a text box isn't the reader leaving the end; a press inside the content isn't either (CAR-410)", () => {
		const { box, content, drift } = setup(500);
		const text = document.createElement("textarea");
		content.append(text);
		text.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		text.focus();
		for (const key of ["ArrowUp", " ", "Home"])
			text.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
		drift(150);
		expect(box.el.scrollTop).toBe(400);
	});

	it("once the reader's scroll ends, a later scroll that isn't theirs snaps back again (CAR-410)", () => {
		const { box, scroll, drift } = setup(500);
		// A wheel up at the end, then its scroll ends.
		scroll(400);
		box.el.dispatchEvent(new Event("scrollend"));
		drift(150);
		expect(box.el.scrollTop).toBe(400);
	});

	describe("with fake timers", () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		it("a wheel's window lasts READER_MS without scrollend (iOS): within it a scroll is the reader's, after it one isn't (CAR-410)", () => {
			const b = setup(500);
			// A wheel up that moved nothing (no scroll, no scrollend).
			b.box.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
			vi.advanceTimersByTime(1001);
			b.drift(150);
			expect(b.box.el.scrollTop).toBe(400);
			b.box.el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
			vi.advanceTimersByTime(900);
			letsGo(b);
		});

		it("a landing that doesn't move the box off its end follows again (CAR-410)", () => {
			const raf = globalThis.requestAnimationFrame;
			globalThis.requestAnimationFrame = (cb) =>
				setTimeout(() => cb(0), 16) as unknown as number;
			try {
				const b = setup(500);
				const message = document.createElement("p");
				b.content.append(message);
				// Landed (the message already in sight): nothing scrolled.
				leaveEnd(message);
				vi.advanceTimersByTime(20);
				b.box.grow(700);
				resize();
				expect(b.box.el.scrollTop).toBe(600);
			} finally {
				globalThis.requestAnimationFrame = raf;
			}
		});
	});

	it("a mouse dragged with its button down (selecting text) lets go, also once it left the box; one only moved, or a click's jitter, doesn't (CAR-410)", () => {
		const { box, content, drift } = setup(500);
		const move = (buttons: number, y: number) => {
			const e = new MouseEvent("pointermove", {
				bubbles: true,
				buttons,
				clientY: y,
			});
			Object.defineProperty(e, "pointerType", { value: "mouse" });
			// Past the box's edge: the document gets it.
			document.body.dispatchEvent(e);
		};
		content.dispatchEvent(
			new MouseEvent("pointerdown", { bubbles: true, clientY: 50 }),
		);
		// Moved without a button, or a click's jitter: not a drag.
		move(0, 0);
		move(1, 47);
		drift(150);
		expect(box.el.scrollTop).toBe(400);
		move(1, 20);
		drift(150);
		box.grow(900);
		resize();
		expect(box.el.scrollTop).toBe(150);
	});

	it("a finger dragging the box up: a scroll before its touchmove is held, then the reader's (CAR-410)", () => {
		const b = setup(500);
		finger(b.box.el, "touchstart", 100);
		// Its scroll came first: held, neither taken back nor let go.
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(150);
		b.box.grow(520);
		resize();
		expect(b.box.el.scrollTop).toBe(150);
		finger(b.box.el, "touchmove", 140);
		b.box.grow(900);
		resize();
		expect(b.box.el.scrollTop).toBe(150);
	});

	it("a resting thumb: a scroll under it is held, then taken back as it lifts (CAR-410)", () => {
		const b = setup(500);
		finger(b.box.el, "touchstart", 100);
		finger(b.box.el, "touchmove", 102);
		b.drift(150);
		finger(b.box.el, "touchend");
		expect(b.box.el.scrollTop).toBe(400);
		b.box.grow(700);
		resize();
		expect(b.box.el.scrollTop).toBe(600);
	});

	it("a finger whose node goes mid-touch: its pointerup on the document lifts it, and the box follows again (CAR-410)", () => {
		const b = setup(500);
		const p = document.createElement("p");
		b.content.append(p);
		finger(p, "touchstart", 100);
		// A streamed answer re-drawn: the touched node goes.
		p.remove();
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(150);
		// The browser starting to pan sends a pointercancel: still held.
		const cancel = new MouseEvent("pointercancel", { bubbles: true });
		Object.defineProperty(cancel, "pointerType", { value: "touch" });
		document.body.dispatchEvent(cancel);
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(150);
		// Its touchend goes to the detached node; its pointerup reaches the document.
		finger(p, "touchend");
		const up = new MouseEvent("pointerup", { bubbles: true });
		Object.defineProperty(up, "pointerType", { value: "touch" });
		document.body.dispatchEvent(up);
		expect(b.box.el.scrollTop).toBe(400);
		b.box.grow(700);
		resize();
		expect(b.box.el.scrollTop).toBe(600);
	});

	it("Tab counts once: focus the app moves into the box after it doesn't (CAR-410)", () => {
		const b = setup(500);
		const link = document.createElement("a");
		link.href = "#x";
		const other = document.createElement("button");
		b.content.append(link, other);
		document.body.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
		);
		window.dispatchEvent(new Event("blur"));
		other.focus();
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(400);
	});

	it("a finger moving up the screen (the box down, at its end) isn't the reader leaving (CAR-410)", () => {
		const b = setup(500);
		finger(b.box.el, "touchstart", 300);
		finger(b.box.el, "touchmove", 200);
		finger(b.box.el, "touchend");
		b.drift(150);
		expect(b.box.el.scrollTop).toBe(400);
	});

	it("a tap leaves nothing on: a later scroll that isn't the reader's snaps back (CAR-410)", () => {
		const { box, drift } = setup(500);
		finger(box.el, "touchstart", 100);
		finger(box.el, "touchend");
		drift(150);
		expect(box.el.scrollTop).toBe(400);
	});

	it("a drag's fling after the finger lifts is still the reader's (CAR-410)", () => {
		const b = setup(500);
		finger(b.box.el, "touchstart", 100);
		finger(b.box.el, "touchmove", 130);
		b.drift(390);
		finger(b.box.el, "touchend");
		letsGo(b);
	});

	it("a clamp from shrinking content pins again", () => {
		const { box } = setup(500);
		box.grow(300);
		resize();
		expect(box.el.scrollTop).toBe(200);
		box.grow(500);
		resize();
		expect(box.el.scrollTop).toBe(400);
	});

	it("leave() lets go; while held, reaching the end doesn't pin", () => {
		let held = true;
		const { box, hook, scroll } = setup(500, { held: () => held });
		act(() => hook.result.current.leave());
		box.grow(600);
		resize();
		expect(box.el.scrollTop).toBe(400);
		scroll(500);
		box.grow(700);
		resize();
		expect(box.el.scrollTop).toBe(500);
		held = false;
		scroll(600);
		box.grow(800);
		resize();
		expect(box.el.scrollTop).toBe(700);
	});

	it("scrolled up, a change above what is read is made up for; one below moves nothing (CAR-316)", () => {
		const { box, content, scroll } = setup(1000);
		const above = document.createElement("div");
		const read = document.createElement("p");
		content.append(above, read);
		rect(box.el, 0, 100);
		rect(content, -300, 700);
		rect(above, -300, 30);
		rect(read, 30, 80);
		// Scrolled up: the paragraph across the middle (50) is what is read.
		scroll(300);
		// Something above it went: it moved 48px up, and is put back.
		rect(read, -18, 32);
		box.grow(952);
		resize();
		expect(box.el.scrollTop).toBe(252);
		// A change below it (it didn't move): nothing moves.
		rect(read, 30, 80);
		box.grow(1300);
		resize();
		expect(box.el.scrollTop).toBe(252);
	});

	it("a focused box whose top is scrolled out keeps its bottom (CAR-316)", () => {
		const { box, content, scroll } = setup(1000);
		const text = document.createElement("textarea");
		content.append(text);
		rect(box.el, 0, 100);
		rect(text, -40, 60);
		text.focus();
		scroll(300);
		// It grew 20px by its top (the other way would move its bottom).
		rect(text, -60, 60);
		resize();
		expect(box.el.scrollTop).toBe(300);
		rect(text, -60, 80);
		resize();
		expect(box.el.scrollTop).toBe(320);
	});

	it("starts once active, at the end", () => {
		const { box, hook } = setup(500, {}, false);
		expect(box.el.scrollTop).toBe(0);
		resize();
		expect(box.el.scrollTop).toBe(0);
		hook.rerender({ active: true });
		expect(box.el.scrollTop).toBe(400);
	});

	it("tells onChange of every resize and scroll", () => {
		let n = 0;
		const { scroll } = setup(500, { onChange: () => n++ });
		resize();
		const after = n;
		expect(after).toBeGreaterThan(0);
		scroll(10);
		expect(n).toBe(after + 1);
	});
});

describe("isAtEnd", () => {
	it("counts 2px of slack", () => {
		expect(
			isAtEnd({ scrollTop: 398, clientHeight: 100, scrollHeight: 500 }),
		).toBe(true);
		expect(
			isAtEnd({ scrollTop: 397, clientHeight: 100, scrollHeight: 500 }),
		).toBe(false);
	});
});
