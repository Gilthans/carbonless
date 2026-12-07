// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { UIEvent } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
	/** The reader's: a wheel on the box, then the scroll it made. */
	const scroll = (top: number) => {
		box.el.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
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

	it.each([
		["a wheel", () => new WheelEvent("wheel")],
		["a touch drag", () => new Event("touchmove")],
		["a finger down", () => new Event("touchstart")],
		["a scroll key", () => new KeyboardEvent("keydown", { key: "PageUp" })],
		[
			"a press on its scroll bar",
			() => new MouseEvent("pointerdown", { bubbles: true }),
		],
	] as const)("%s lets go (CAR-410)", (_, make) => {
		const { box, drift } = setup(500);
		box.el.dispatchEvent(make());
		drift(150);
		box.grow(900);
		resize();
		expect(box.el.scrollTop).toBe(150);
	});

	it("typing in a text box isn't the reader leaving the end; a press inside the content isn't either (CAR-410)", () => {
		const { box, content, drift } = setup(500);
		const text = document.createElement("textarea");
		content.append(text);
		text.dispatchEvent(
			new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
		);
		text.dispatchEvent(
			new KeyboardEvent("keydown", { key: " ", bubbles: true }),
		);
		text.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		drift(150);
		expect(box.el.scrollTop).toBe(400);
	});

	it("once the reader's scroll ends, a later scroll that isn't theirs snaps back again (CAR-410)", () => {
		const { box, scroll, drift } = setup(500);
		// A wheel down at the end: nothing to scroll, it stays following.
		scroll(400);
		box.el.dispatchEvent(new Event("scrollend"));
		drift(150);
		expect(box.el.scrollTop).toBe(400);
	});

	it("a mouse dragged with its button down (selecting text) lets go; one only moved, or a click's jitter, doesn't (CAR-410)", () => {
		const { box, content, drift } = setup(500);
		const move = (buttons: number, y: number) => {
			const e = new MouseEvent("pointermove", {
				bubbles: true,
				buttons,
				clientY: y,
			});
			Object.defineProperty(e, "pointerType", { value: "mouse" });
			content.dispatchEvent(e);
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

	it("a finger down makes its scrolls the reader's before its touchmove comes, until it lifts (CAR-410)", () => {
		const { box, drift } = setup(500);
		box.el.dispatchEvent(new Event("touchstart"));
		box.el.dispatchEvent(new Event("scrollend"));
		drift(150);
		expect(box.el.scrollTop).toBe(150);
	});

	it("a tap (no scroll while the finger is down) leaves nothing on: a later scroll that isn't the reader's snaps back (CAR-410)", () => {
		const { box, drift } = setup(500);
		box.el.dispatchEvent(new Event("touchstart"));
		box.el.dispatchEvent(new Event("touchend"));
		drift(150);
		expect(box.el.scrollTop).toBe(400);
	});

	it("a drag's fling after the finger lifts is still the reader's (CAR-410)", () => {
		const { box, drift } = setup(500);
		box.el.dispatchEvent(new Event("touchstart"));
		drift(390);
		box.el.dispatchEvent(new Event("touchend"));
		drift(150);
		box.grow(900);
		resize();
		expect(box.el.scrollTop).toBe(150);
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
