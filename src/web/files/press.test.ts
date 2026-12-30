// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLICK_MS, whenNotPressed } from "./press";

/** jsdom has no PointerEvent: a mouse event with a pointer's id. */
function pointer(
	type: string,
	{ id = 1, target = document.body as Element, ...init } = {} as {
		id?: number;
		target?: Element;
	} & MouseEventInit,
) {
	const event = new MouseEvent(type, { bubbles: true, ...init });
	Object.defineProperty(event, "pointerId", { value: id });
	target.dispatchEvent(event);
}

describe("whenNotPressed", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		window.dispatchEvent(new Event("blur"));
		vi.runAllTimers();
		vi.useRealTimers();
	});

	it("runs at once with nothing pressed", () => {
		const fn = vi.fn();
		whenNotPressed(fn);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("waits for the press to end and its click to be sent, then runs once", () => {
		const fn = vi.fn();
		pointer("pointerdown");
		whenNotPressed(fn);
		vi.advanceTimersByTime(10_000);
		expect(fn).not.toHaveBeenCalled();
		pointer("pointerup");
		expect(fn).not.toHaveBeenCalled();
		vi.advanceTimersByTime(CLICK_MS);
		expect(fn).toHaveBeenCalledTimes(1);
		pointer("pointerdown");
		pointer("pointerup");
		vi.runAllTimers();
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("a second press before the click's time holds it on", () => {
		const fn = vi.fn();
		pointer("pointerdown");
		whenNotPressed(fn);
		pointer("pointerup");
		pointer("pointerdown");
		vi.advanceTimersByTime(CLICK_MS);
		expect(fn).not.toHaveBeenCalled();
		pointer("pointerup");
		vi.advanceTimersByTime(CLICK_MS);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("a cancelled one never runs", () => {
		const fn = vi.fn();
		pointer("pointerdown");
		whenNotPressed(fn)();
		pointer("pointerup");
		vi.runAllTimers();
		expect(fn).not.toHaveBeenCalled();
	});

	it.each([
		["a pan (pointercancel)", () => pointer("pointercancel")],
		["a move with nothing held", () => pointer("pointermove", { buttons: 0 })],
		["the window losing focus", () => window.dispatchEvent(new Event("blur"))],
	])("a press whose release is missed ends with %s", (_, end) => {
		const fn = vi.fn();
		pointer("pointerdown");
		whenNotPressed(fn);
		end();
		vi.advanceTimersByTime(CLICK_MS);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("another button, or the page's scrollbar, is no press", () => {
		const fn = vi.fn();
		pointer("pointerdown", { button: 2 });
		pointer("pointerdown", { target: document.documentElement });
		whenNotPressed(fn);
		expect(fn).toHaveBeenCalledTimes(1);
	});
});
