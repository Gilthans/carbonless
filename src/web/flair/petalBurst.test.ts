// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BURST_MS,
	burstsNow,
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
	it("where the button is now; none once it is gone or hidden", () => {
		const el = button(10, 20, 40, 40);
		expect(placeOf(el)).toEqual({ x: 30, y: 40, width: 40, height: 40 });
		el.getBoundingClientRect = () => box(0, 0, 0, 0);
		expect(placeOf(el)).toBeNull();
		el.remove();
		expect(placeOf(el)).toBeNull();
	});
});

describe("petalBurst", () => {
	it("shows on the press, centred on the button, for BURST_MS, then is gone", () => {
		petalBurst(button(100, 200, 40, 20), "reply");
		expect(burstsNow()).toMatchObject([
			{ x: 120, y: 210, width: 40, height: 20, seed: "reply" },
		]);
		vi.advanceTimersByTime(BURST_MS - 1);
		expect(burstsNow()).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(burstsNow()).toHaveLength(0);
	});

	it("none under reduced motion, without a button, or from one not shown", () => {
		motion(true);
		petalBurst(button(0, 0), "reply");
		motion(false);
		petalBurst(null, "reply");
		petalBurst(button(0, 0, 0, 0), "reply");
		expect(burstsNow()).toHaveLength(0);
	});
});
