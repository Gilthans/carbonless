// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { easeOut, MOVE_SCROLL_MS, scrollPageTo } from "./smoothScroll";

let y = 0;
const reduce = (on: boolean) =>
	vi.stubGlobal(
		"matchMedia",
		vi.fn((query: string) => ({
			matches: on && query.includes("reduce"),
			media: query,
			addEventListener() {},
			removeEventListener() {},
		})),
	);

describe("scrollPageTo", () => {
	beforeEach(() => {
		vi.useFakeTimers({
			toFake: [
				"requestAnimationFrame",
				"cancelAnimationFrame",
				"performance",
				"setTimeout",
			],
		});
		y = 0;
		Object.defineProperty(window, "scrollY", {
			configurable: true,
			get: () => y,
		});
		vi.spyOn(window, "scrollTo").mockImplementation(((
			opts: ScrollToOptions,
		) => {
			y = opts.top ?? y;
		}) as typeof window.scrollTo);
		reduce(false);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("eases out over MOVE_SCROLL_MS and lands exactly on the target", async () => {
		let done = false;
		void scrollPageTo(() => 500).then(() => {
			done = true;
		});
		vi.advanceTimersByTime(MOVE_SCROLL_MS / 4);
		expect(y).toBeGreaterThan(0);
		expect(y).toBeLessThan(500);
		// Ease-out: more than a quarter of the way after a quarter of the time.
		expect(y).toBeGreaterThan(125);
		vi.advanceTimersByTime(MOVE_SCROLL_MS);
		await Promise.resolve();
		expect(y).toBe(500);
		expect(done).toBe(true);
	});

	it("follows a target that moves while it runs", async () => {
		let target = 500;
		void scrollPageTo(() => target);
		vi.advanceTimersByTime(MOVE_SCROLL_MS / 2);
		target = 420;
		vi.advanceTimersByTime(MOVE_SCROLL_MS);
		expect(y).toBe(420);
	});

	it("is at once with reduced motion", async () => {
		reduce(true);
		await scrollPageTo(() => 500);
		expect(y).toBe(500);
	});

	it("stops where it is once the reviewer scrolls (wheel, a scroll key, the scrollbar)", async () => {
		for (const take of [
			() => window.dispatchEvent(new WheelEvent("wheel")),
			() =>
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" })),
			() =>
				document.documentElement.dispatchEvent(
					new Event("pointerdown", { bubbles: true }),
				),
		]) {
			y = 0;
			let done = false;
			void scrollPageTo(() => 500).then(() => {
				done = true;
			});
			vi.advanceTimersByTime(MOVE_SCROLL_MS / 4);
			take();
			vi.advanceTimersByTime(20);
			await Promise.resolve();
			const stopped = y;
			vi.advanceTimersByTime(MOVE_SCROLL_MS);
			expect(y).toBe(stopped);
			expect(y).toBeLessThan(500);
			expect(done).toBe(true);
		}
	});

	it("stops where it is on its signal's abort, and doesn't start once aborted (CAR-465)", async () => {
		const move = new AbortController();
		let done = false;
		void scrollPageTo(() => 500, MOVE_SCROLL_MS, move.signal).then(() => {
			done = true;
		});
		vi.advanceTimersByTime(MOVE_SCROLL_MS / 4);
		move.abort();
		await Promise.resolve();
		const stopped = y;
		vi.advanceTimersByTime(MOVE_SCROLL_MS);
		expect(y).toBe(stopped);
		expect(y).toBeLessThan(500);
		expect(done).toBe(true);

		y = 0;
		await scrollPageTo(() => 500, MOVE_SCROLL_MS, move.signal);
		vi.advanceTimersByTime(MOVE_SCROLL_MS);
		expect(y).toBe(0);
	});

	it("lets go of its signal once in place: a later abort finds no listener (CAR-465)", async () => {
		const move = new AbortController();
		const add = vi.spyOn(move.signal, "addEventListener");
		const remove = vi.spyOn(move.signal, "removeEventListener");
		void scrollPageTo(() => 500, MOVE_SCROLL_MS, move.signal);
		vi.advanceTimersByTime(MOVE_SCROLL_MS * 2);
		await Promise.resolve();
		expect(y).toBe(500);
		expect(add).toHaveBeenCalledTimes(1);
		expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1]);
		move.abort();
		expect(y).toBe(500);
	});

	it("a key that doesn't scroll (Tab), a click in the page, or the page shifting leave it running", () => {
		void scrollPageTo(() => 500);
		vi.advanceTimersByTime(MOVE_SCROLL_MS / 4);
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		y -= 50;
		vi.advanceTimersByTime(MOVE_SCROLL_MS);
		expect(y).toBe(500);
	});
});

describe("easeOut", () => {
	it("runs 0 to 1, fast first", () => {
		expect(easeOut(0)).toBe(0);
		expect(easeOut(1)).toBe(1);
		expect(easeOut(0.5)).toBeGreaterThan(0.5);
		expect(easeOut(2)).toBe(1);
	});
});
