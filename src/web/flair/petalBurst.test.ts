// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	anchorOf,
	BURST_MS,
	burstsNow,
	LATE_MS,
	PARTICLES,
	particlesOf,
	petalBurst,
	placeOf,
} from "./petalBurst";

const box = (left: number, top: number, width: number, height: number) =>
	({
		left,
		top,
		width,
		height,
		right: left + width,
		bottom: top + height,
		x: left,
		y: top,
		toJSON: () => ({}),
	}) as DOMRect;

function button(left: number, top: number, width = 40, height = 40) {
	const el = document.createElement("button");
	el.getBoundingClientRect = () => box(left, top, width, height);
	document.body.append(el);
	return el;
}

function motion(reduce: boolean) {
	vi.stubGlobal("matchMedia", (q: string) => ({
		matches: reduce && q.includes("reduce"),
		media: q,
		addEventListener() {},
		removeEventListener() {},
	}));
}

beforeEach(() => {
	vi.useFakeTimers();
	motion(false);
});
afterEach(() => {
	vi.runAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

describe("particlesOf", () => {
	it("is the same for the same seed, and petals, dots and stars in brand colours", () => {
		const a = particlesOf("reply", 40, 40);
		expect(particlesOf("reply", 40, 40)).toEqual(a);
		expect(particlesOf("verdict-APPROVE", 40, 40)).not.toEqual(a);
		expect(a).toHaveLength(PARTICLES);
		expect(new Set(a.map((p) => p.kind))).toEqual(
			new Set(["petal", "dot", "star"]),
		);
		expect(new Set(a.map((p) => p.color)).size).toBe(5);
	});

	it("lands clear of the button, within the layer, wider than tall", () => {
		for (const [w, h] of [
			[40, 40],
			[400, 56],
		] as const) {
			for (const p of particlesOf("x", w, h)) {
				expect(Math.abs(p.x)).toBeLessThanOrEqual(200);
				expect(Math.abs(p.y)).toBeLessThanOrEqual(120);
				expect(Math.hypot(p.x, p.y)).toBeGreaterThan(10);
			}
		}
	});
});

describe("placeOf", () => {
	it("follows the button while it is shown", () => {
		const el = button(100, 200);
		const a = anchorOf(el, "reply");
		if (!a) throw new Error("no anchor");
		el.getBoundingClientRect = () => box(100, 150, 40, 40);
		expect(placeOf(a, { x: 0, y: 50 })).toMatchObject({ x: 120, y: 170 });
	});

	it("once the button is gone, where it was pressed, moved with the scroll since", () => {
		const el = button(100, 200);
		const a = anchorOf(el, "reply");
		if (!a) throw new Error("no anchor");
		el.remove();
		expect(placeOf(a, { x: 0, y: 30 })).toMatchObject({ x: 120, y: 190 });
	});
});

describe("petalBurst", () => {
	it("shows for BURST_MS, then is gone", () => {
		petalBurst(anchorOf(button(0, 0), "reply"));
		expect(burstsNow()).toHaveLength(1);
		vi.advanceTimersByTime(BURST_MS - 1);
		expect(burstsNow()).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(burstsNow()).toHaveLength(0);
	});

	it("none once LATE_MS has passed since the press", () => {
		const a = anchorOf(button(0, 0), "reply");
		vi.advanceTimersByTime(LATE_MS + 1);
		petalBurst(a);
		expect(burstsNow()).toHaveLength(0);
		const b = anchorOf(button(0, 0), "reply");
		vi.advanceTimersByTime(LATE_MS);
		petalBurst(b);
		expect(burstsNow()).toHaveLength(1);
	});

	it("none once the page is another than the press's", () => {
		window.history.pushState(null, "", "/r/one/files");
		const a = anchorOf(button(0, 0), "reply");
		window.history.pushState(null, "", "/");
		petalBurst(a);
		expect(burstsNow()).toHaveLength(0);
		window.history.pushState(null, "", "/r/one/files");
		petalBurst(a);
		expect(burstsNow()).toHaveLength(1);
		window.history.pushState(null, "", "/");
	});

	it("none under reduced motion, nor without a button", () => {
		motion(true);
		petalBurst(anchorOf(button(0, 0), "reply"));
		motion(false);
		petalBurst(undefined);
		expect(burstsNow()).toHaveLength(0);
	});
});
