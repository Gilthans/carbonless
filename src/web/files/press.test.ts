// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLICK_MS, SCROLL_FRAMES, whenNotPressed } from "./press";

/** Mid-window, away from the edges where a drag scrolls. */
const MID = 300;

/** jsdom has no PointerEvent: a mouse event with a pointer's id. */
function pointer(
	type: string,
	{
		id = 1,
		kind = "mouse",
		target = document.body as Element,
		...init
	} = {} as {
		id?: number;
		kind?: "mouse" | "touch";
		target?: Element;
	} & MouseEventInit,
) {
	const event = new MouseEvent(type, { bubbles: true, clientY: MID, ...init });
	Object.defineProperty(event, "pointerId", { value: id });
	Object.defineProperty(event, "pointerType", { value: kind });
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
		vi.unstubAllGlobals();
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
		[
			"a drag of a link (a mouse's pointercancel)",
			() => pointer("pointercancel"),
		],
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

	it("another button is no press", () => {
		const fn = vi.fn();
		pointer("pointerdown", { button: 2 });
		whenNotPressed(fn);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	const scrolls = (by = 0) => {
		vi.stubGlobal("scrollY", window.scrollY + by);
		document.dispatchEvent(new Event("scroll"));
	};
	const wheel = (init: WheelEventInit) =>
		document.body.dispatchEvent(
			new WheelEvent("wheel", { bubbles: true, ...init }),
		);
	const key = (init: KeyboardEventInit) =>
		document.body.dispatchEvent(
			new KeyboardEvent("keydown", { bubbles: true, ...init }),
		);
	const root = () => document.documentElement;
	it.each<[string, () => void, () => void]>([
		[
			"a pan",
			() => pointer("pointerdown", { kind: "touch" }),
			() => pointer("pointercancel", { kind: "touch" }),
		],
		[
			"a wheel",
			() => pointer("pointerdown"),
			() => {
				wheel({ deltaY: 100 });
				scrolls(100);
			},
		],
		[
			"a scroll key",
			() => pointer("pointerdown"),
			() => {
				key({ key: "PageDown" });
				scrolls(500);
			},
		],
		[
			"Shift+Space, up",
			() => {
				vi.stubGlobal("scrollY", 900);
				pointer("pointerdown");
			},
			() => {
				key({ key: " ", shiftKey: true });
				scrolls(-500);
			},
		],
		[
			"the scrollbar dragged",
			() => pointer("pointerdown", { target: root() }),
			() => scrolls(),
		],
		[
			"a selection dragged past the window's edge",
			() => pointer("pointerdown"),
			() => {
				pointer("pointermove", { buttons: 1, clientY: window.innerHeight + 5 });
				scrolls();
			},
		],
		[
			"a click that scrolls",
			() => pointer("pointerdown"),
			() => {
				pointer("pointerup");
				scrolls();
			},
		],
	])("%s: the reviewer moved the page, so it never runs", (_, press, move) => {
		const fn = vi.fn();
		const moved = vi.fn();
		press();
		whenNotPressed(fn, moved);
		expect(moved).not.toHaveBeenCalled();
		move();
		expect(moved).toHaveBeenCalledTimes(1);
		pointer("pointerup");
		vi.runAllTimers();
		expect(fn).not.toHaveBeenCalled();
		expect(moved).toHaveBeenCalledTimes(1);
	});

	const frames = (n: number) => {
		for (let i = 0; i < n; i++) vi.advanceTimersToNextFrame();
	};
	it.each<[string, () => void]>([
		["a wheel at the page's top", () => wheel({ deltaY: -30 })],
		["a scroll key at the page's top", () => key({ key: "Home" })],
		[
			"a sideways wheel, then the page's own scroll",
			() => {
				wheel({ deltaX: 4 });
				scrolls(50);
			},
		],
		[
			"a zoom, then the page's own scroll",
			() => {
				wheel({ deltaY: 30, ctrlKey: true });
				scrolls(50);
			},
		],
		[
			"a wheel at the top, then the page's own scroll the other way",
			() => {
				wheel({ deltaY: -30 });
				scrolls(50);
			},
		],
		[
			"a wheel that moved nothing, then much later the page's own scroll",
			() => {
				wheel({ deltaY: 30 });
				frames(SCROLL_FRAMES);
				scrolls(50);
			},
		],
	])("%s: the reviewer didn't move the page, so it still runs", (_, act) => {
		const fn = vi.fn();
		const moved = vi.fn();
		pointer("pointerdown");
		whenNotPressed(fn, moved);
		act();
		pointer("pointerup");
		vi.advanceTimersByTime(CLICK_MS);
		expect(fn).toHaveBeenCalledTimes(1);
		expect(moved).not.toHaveBeenCalled();
	});

	it("the page moving by itself under a press (scroll anchoring) drops nothing", () => {
		const fn = vi.fn();
		const moved = vi.fn();
		pointer("pointerdown");
		whenNotPressed(fn, moved);
		scrolls(50);
		pointer("pointerup");
		vi.advanceTimersByTime(CLICK_MS);
		expect(fn).toHaveBeenCalledTimes(1);
		expect(moved).not.toHaveBeenCalled();
	});
});
