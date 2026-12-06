// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { meterWidths } from "./meterWidths";
import { noteOwnMark } from "./ownMark";
import {
	type FlagKind,
	flagCount,
	flagScale,
	PicadoMeter,
	picadoFlags,
	STAGGER_CAP,
	STAGGER_STEP,
	staggerDelays,
	staggerPlan,
} from "./PicadoMeter";

const tally = (flags: FlagKind[]) => ({
	reviewed: flags.filter((f) => f === "reviewed").length,
	todo: flags.filter((f) => f === "todo").length,
	crossed: flags.filter((f) => f === "crossed-off").length,
});

describe("picadoFlags", () => {
	it("orders reviewed, to do, crossed off", () => {
		const flags = picadoFlags({ reviewed: 40, crossed: 20 }, 10, true);
		expect(flags).toEqual([
			...Array(4).fill("reviewed"),
			...Array(4).fill("todo"),
			...Array(2).fill("crossed-off"),
		]);
	});

	it("shows a nonzero reviewed share as at least one green flag", () => {
		// 1 of 150 lines: under half a flag, still one green.
		const w = meterWidths({ total: 150, reviewed: 1, crossedOff: 0 });
		expect(tally(picadoFlags(w, 10, true))).toEqual({
			reviewed: 1,
			todo: 9,
			crossed: 0,
		});
		// And nothing reviewed is no green at all.
		expect(tally(picadoFlags({ reviewed: 0, crossed: 0 }, 10, true))).toEqual({
			reviewed: 0,
			todo: 10,
			crossed: 0,
		});
	});

	it("rounds green to nearest, a half down", () => {
		// 45% of 10 flags is 4.5: four green, never the 50% five would say.
		expect(
			tally(picadoFlags({ reviewed: 45, crossed: 0 }, 10, true)).reviewed,
		).toBe(4);
		expect(
			tally(picadoFlags({ reviewed: 69.9, crossed: 0 }, 10, true)).reviewed,
		).toBe(7);
		// 22% of 9 flags is 1.98: two green.
		expect(
			tally(picadoFlags({ reviewed: 22, crossed: 0 }, 9, true)).reviewed,
		).toBe(2);
	});

	it("never looks full while anything is left", () => {
		// 149 of 150: 99.3% rounds to a full line; one flag stays to do.
		const w = meterWidths({ total: 150, reviewed: 149, crossedOff: 0 });
		expect(tally(picadoFlags(w, 10, true))).toEqual({
			reviewed: 9,
			todo: 1,
			crossed: 0,
		});
		// Even with a big crossed-off part rounding up beside it.
		expect(tally(picadoFlags({ reviewed: 75, crossed: 20 }, 3, true))).toEqual({
			reviewed: 1,
			todo: 1,
			crossed: 1,
		});
		// Every flag is a slice; the counts say done but a cluster without
		// lines is left (`incomplete`): the gap is a grey flag.
		const gap = meterWidths({ total: 4, reviewed: 4, crossedOff: 0 }, true);
		expect(tally(picadoFlags(gap, 40, true)).todo).toBeGreaterThanOrEqual(1);
	});

	it("keeps one flag for each part above zero", () => {
		// 7 reviewed beside 395 crossed off, 11 left (the owner's review).
		const w = meterWidths({ total: 413, reviewed: 7, crossedOff: 395 }, true);
		const t = tally(picadoFlags(w, 3, true));
		expect(t).toEqual({ reviewed: 1, todo: 1, crossed: 1 });
		// A sliver crossed off keeps its hatched flag.
		const t2 = tally(picadoFlags({ reviewed: 50, crossed: 1 }, 20, true));
		expect(t2.crossed).toBe(1);
	});

	it("fills every flag once nothing is left", () => {
		const w = meterWidths({ total: 413, reviewed: 18, crossedOff: 395 });
		expect(tally(picadoFlags(w, 7, false))).toEqual({
			reviewed: 6,
			todo: 0,
			crossed: 1,
		});
		expect(tally(picadoFlags({ reviewed: 100, crossed: 0 }, 9, false))).toEqual(
			{
				reviewed: 9,
				todo: 0,
				crossed: 0,
			},
		);
		// Everything crossed off: all hatch.
		const all = meterWidths({ total: 5, reviewed: 0, crossedOff: 5 });
		expect(tally(picadoFlags(all, 9, false))).toEqual({
			reviewed: 0,
			todo: 0,
			crossed: 9,
		});
		// Nothing to count: all grey, never green.
		expect(tally(picadoFlags({ reviewed: 0, crossed: 0 }, 9, false)).todo).toBe(
			9,
		);
	});

	it("never draws fewer than three flags", () => {
		expect(picadoFlags({ reviewed: 10, crossed: 10 }, 1, true)).toHaveLength(3);
	});
});

describe("flagCount", () => {
	it("fits flags to the width", () => {
		// 13px flags, 3px apart.
		expect(flagCount(16 * 10 - 3)).toBe(10);
		expect(flagCount(16 * 10 - 4)).toBe(9);
		// A phone's full-width line (360px less gutters).
		expect(flagCount(328)).toBe(20);
		expect(flagCount(10)).toBe(3);
		// Not laid out yet: a default.
		expect(flagCount(0)).toBe(24);
	});
});

describe("flagScale", () => {
	it("draws whole flags while they fit, narrower ones in a cramped meter", () => {
		// A normal pitch (13px flag + 3px gap) and wider: whole.
		expect(flagScale(16)).toBe(1);
		expect(flagScale(40)).toBe(1);
		// A 32px meter holds its 3 flags at 10.7px each: they shrink to
		// leave a gap and never overlap (flag width < pitch).
		const pitch = 32 / 3;
		expect(flagScale(pitch) * 13).toBeLessThan(pitch);
		expect(flagScale(pitch)).toBeGreaterThan(0);
		expect(flagScale(0.5)).toBe(0);
	});
});

describe("PicadoMeter", () => {
	it("draws decorative flags of each kind", () => {
		const { container } = render(
			<PicadoMeter counts={{ total: 100, reviewed: 30, crossedOff: 10 }} />,
		);
		const meter = container.querySelector('[data-part="picado"]');
		expect(meter).toHaveAttribute("aria-hidden", "true");
		const kinds = [...container.querySelectorAll("[data-flag]")].map((f) =>
			f.getAttribute("data-flag"),
		);
		expect(kinds).toHaveLength(24);
		expect(tally(kinds as FlagKind[])).toEqual({
			reviewed: 7,
			todo: 15,
			crossed: 2,
		});
	});
});

describe("the fill's stagger", () => {
	afterEach(() => {
		cleanup();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("spaces flags a step apart, the first at once, capped for a big jump", () => {
		expect(staggerDelays(0)).toEqual([]);
		expect(staggerDelays(1)).toEqual([0]);
		expect(staggerDelays(4)).toEqual([0, 50, 100, 150]);
		expect(STAGGER_STEP).toBe(50);
		const big = staggerDelays(40);
		expect(big.at(-1)).toBeLessThanOrEqual(STAGGER_CAP);
		expect(big[1]).toBeLessThan(STAGGER_STEP);
	});

	it("holds back only flags that become filled; the rest change at once", () => {
		const t = "todo" as const;
		const r = "reviewed" as const;
		const c = "crossed-off" as const;
		expect(staggerPlan([t, t, t, c], [r, r, t, c])).toEqual({
			now: [t, t, t, c],
			rising: [0, 1],
		});
		// Going back (unmarking) is instant.
		expect(staggerPlan([r, r, t, t], [r, t, t, t])).toEqual({
			now: [r, t, t, t],
			rising: [],
		});
		// A different flag count (a resize): no stagger.
		expect(staggerPlan([t, t, t], [r, t, t, t])).toEqual({
			now: [r, t, t, t],
			rising: [],
		});
	});

	const kinds = (container: HTMLElement) =>
		[...container.querySelectorAll("[data-flag]")].map((f) =>
			f.getAttribute("data-flag"),
		);
	const reviewed = (container: HTMLElement) =>
		kinds(container).filter((k) => k === "reviewed").length;

	it("fills one by one after the reviewer's own mark", () => {
		vi.useFakeTimers();
		const { container, rerender } = render(
			<PicadoMeter counts={{ total: 24, reviewed: 0, crossedOff: 0 }} />,
		);
		expect(reviewed(container)).toBe(0);
		noteOwnMark();
		rerender(
			<PicadoMeter counts={{ total: 24, reviewed: 12, crossedOff: 0 }} />,
		);
		// 12 of the 24 flags fill: the first at once.
		expect(reviewed(container)).toBe(1);
		expect(container.querySelectorAll(".picado-pop")).toHaveLength(1);
		act(() => vi.advanceTimersByTime(STAGGER_STEP * 3));
		const midway = reviewed(container);
		expect(midway).toBeGreaterThan(1);
		expect(midway).toBeLessThan(12);
		act(() => vi.advanceTimersByTime(STAGGER_CAP));
		expect(reviewed(container)).toBe(12);
	});

	it("shows the state at once on load, without a mark, and with reduced motion", () => {
		vi.useFakeTimers();
		// Load: already 12 of 24.
		const { container, rerender } = render(
			<PicadoMeter counts={{ total: 24, reviewed: 12, crossedOff: 0 }} />,
		);
		expect(reviewed(container)).toBe(12);
		// A change nobody here marked (a poll, another person's marks).
		act(() => vi.advanceTimersByTime(5000));
		rerender(
			<PicadoMeter counts={{ total: 24, reviewed: 18, crossedOff: 0 }} />,
		);
		expect(reviewed(container)).toBe(18);
		// Reduced motion: the reviewer's own mark, no stagger.
		vi.stubGlobal("matchMedia", (q: string) => ({
			matches: q.includes("reduce"),
		}));
		noteOwnMark();
		rerender(
			<PicadoMeter counts={{ total: 24, reviewed: 22, crossedOff: 0 }} />,
		);
		expect(reviewed(container)).toBe(22);
		expect(container.querySelectorAll(".picado-pop")).toHaveLength(0);
	});
});

describe("a file's meter", () => {
	it("draws a few larger slices", () => {
		expect(flagCount(192, undefined)).toBe(12);
		const { container } = render(
			<PicadoMeter
				size="file"
				counts={{ total: 20, reviewed: 5, crossedOff: 0 }}
			/>,
		);
		expect(container.querySelector('[data-part="picado"]')).toHaveAttribute(
			"data-size",
			"file",
		);
		const flags = container.querySelectorAll("[data-flag]");
		expect(flags.length).toBeLessThanOrEqual(8);
		cleanup();
	});
});
