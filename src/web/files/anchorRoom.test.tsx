// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRoom, restoreInPlace, useAnchorRoom } from "./anchorRoom";

const VIEW = 800;

/**
 * A page laid out by hand: the list's one file starts `above` px down it
 * (after the list's room above), `below` px follow its top, and the scroll
 * stays within the page.
 */
function layout(at: { above: number; below: number; scrollY: number }) {
	const list = document.createElement("div");
	list.innerHTML = `<section data-file-index="0"><header></header></section>`;
	document.body.append(list);
	const el = list.firstElementChild as HTMLElement;
	const room = (name: string) =>
		Number.parseFloat(list.style.getPropertyValue(name)) || 0;
	const height = () =>
		room("--room-above") + at.above + at.below + room("--room-below");
	const scroll = (y: number) => {
		at.scrollY = Math.max(0, Math.min(y, height() - VIEW));
	};
	const top = () => room("--room-above") + at.above - at.scrollY;
	el.getBoundingClientRect = () => ({ top: top() }) as DOMRect;
	Object.defineProperty(list, "offsetHeight", { value: 100 });
	vi.spyOn(document.documentElement, "scrollHeight", "get").mockImplementation(
		height,
	);
	vi.stubGlobal("innerHeight", VIEW);
	vi.spyOn(window, "scrollY", "get").mockImplementation(() => at.scrollY);
	vi.stubGlobal("scrollBy", (_x: number, y: number) => scroll(at.scrollY + y));
	const anchor = { el, selectors: [], top: top() };
	/** Rows of these heights go, the scroll kept within the page. */
	const gone = (above: number, below: number) => {
		at.above -= above;
		at.below -= below;
		scroll(at.scrollY);
	};
	const scrollTo = (y: number) => {
		scroll(y);
		window.dispatchEvent(new Event("scroll"));
	};
	return { list, anchor, top, room, gone, scrollTo };
}

describe("a box kept in place at the page's ends (CAR-588)", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
	});
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("mid-page: scrolls, no room", () => {
		const p = layout({ above: 1000, below: 3000, scrollY: 700 });
		p.gone(100, 100);
		restoreInPlace(p.anchor, p.list);
		expect(p.top()).toBe(300);
		expect(p.room("--room-above") + p.room("--room-below")).toBe(0);
	});

	it("at the top: room above, dropped once scrolled past, with nothing moving", () => {
		const p = layout({ above: 400, below: 3000, scrollY: 0 });
		renderHook(() => useAnchorRoom({ current: p.list }, null));
		p.gone(100, 0);
		restoreInPlace(p.anchor, p.list);
		expect(p.top()).toBe(400);
		expect(p.room("--room-above")).toBe(100);
		p.scrollTo(60);
		expect(p.room("--room-above")).toBe(100);
		p.scrollTo(250);
		expect(p.room("--room-above")).toBe(0);
		expect(p.top()).toBe(150);
	});

	it("at the end: room below, dropped once out of sight", () => {
		const p = layout({ above: 3000, below: 500, scrollY: 2700 });
		renderHook(() => useAnchorRoom({ current: p.list }, null));
		p.gone(0, 100);
		restoreInPlace(p.anchor, p.list);
		expect(p.top()).toBe(300);
		expect(p.room("--room-below")).toBe(100);
		p.scrollTo(2650);
		expect(p.room("--room-below")).toBe(100);
		p.scrollTo(2500);
		expect(p.room("--room-below")).toBe(0);
		expect(p.top()).toBe(500);
	});

	it("on a page too short to scroll past it: stays until a file opens or closes", () => {
		const p = layout({ above: 400, below: 420, scrollY: 0 });
		const list = { current: p.list };
		const { rerender } = renderHook(({ open }) => useAnchorRoom(list, open), {
			initialProps: { open: "b" as string | null },
		});
		p.gone(100, 0);
		restoreInPlace(p.anchor, p.list);
		// Another render (the next tick) keeps it.
		rerender({ open: "b" });
		expect(p.room("--room-above")).toBe(100);
		rerender({ open: null });
		expect(p.room("--room-above")).toBe(0);
	});

	it("a file opened or closed keeps the room that can be scrolled past", () => {
		const p = layout({ above: 400, below: 3000, scrollY: 0 });
		const list = { current: p.list };
		const { rerender } = renderHook(({ open }) => useAnchorRoom(list, open), {
			initialProps: { open: "b" as string | null },
		});
		p.gone(100, 0);
		restoreInPlace(p.anchor, p.list);
		rerender({ open: null });
		expect(p.room("--room-above")).toBe(100);
	});

	for (const type of ["wheel", "touchmove"]) {
		it(`on a page too short to scroll past it: goes with a ${type}, above and below`, () => {
			const p = layout({ above: 400, below: 420, scrollY: 0 });
			renderHook(() => useAnchorRoom({ current: p.list }, null));
			p.gone(100, 0);
			p.list.style.setProperty("--room-above", "100px");
			window.dispatchEvent(new Event(type));
			expect(p.room("--room-above")).toBe(0);
			p.list.style.setProperty("--room-below", "100px");
			window.dispatchEvent(new Event(type));
			expect(p.room("--room-below")).toBe(0);
		});
	}

	it("clearRoom drops both", () => {
		const p = layout({ above: 400, below: 3000, scrollY: 0 });
		p.gone(100, 0);
		restoreInPlace(p.anchor, p.list);
		clearRoom(p.list);
		expect(p.top()).toBe(300);
	});

	it("gives the control last clicked", () => {
		const p = layout({ above: 400, below: 3000, scrollY: 0 });
		const { result } = renderHook(() =>
			useAnchorRoom({ current: p.list }, null),
		);
		p.anchor.el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(result.current.current).toBe(p.anchor.el);
	});
});
