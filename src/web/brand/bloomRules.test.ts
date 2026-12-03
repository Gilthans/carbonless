import { afterEach, describe, expect, it } from "vitest";
import {
	BLOOM_STAGGER_MS,
	bloomDelay,
	type FinishWatch,
	FRESH_WATCH,
	lastOwnMark,
	marigoldPetals,
	miniPetals,
	noteOwnMark,
	OWN_MARK_WINDOW_MS,
	resetOwnMarks,
	scatterPetals,
	seedOf,
	watchFinish,
} from "./bloomRules";

/** Looks at `states` in turn, each at `now`, with the file's last own mark. */
function looks(states: { done: boolean; now: number }[], path = "a.ts") {
	let watch: FinishWatch = FRESH_WATCH;
	return states.map(({ done, now }) => {
		const next = watchFinish(watch, done, lastOwnMark(path), now);
		watch = next.watch;
		return next.bloom;
	});
}

describe("watchFinish", () => {
	afterEach(resetOwnMarks);

	it("never blooms on load at done", () => {
		noteOwnMark("a.ts", 100);
		expect(looks([{ done: true, now: 100 }])).toEqual([false]);
	});

	it("blooms when the reviewer's own mark finishes the file", () => {
		const before = watchFinish(FRESH_WATCH, false, lastOwnMark("a.ts"), 0);
		expect(before.bloom).toBe(false);
		noteOwnMark("a.ts", 50);
		const after = watchFinish(before.watch, true, lastOwnMark("a.ts"), 50);
		expect(after.bloom).toBe(true);
	});

	it("doesn't bloom for a finish no own mark explains (a poll, another tab)", () => {
		expect(
			looks([
				{ done: false, now: 0 },
				{ done: true, now: 10 },
			]),
		).toEqual([false, false]);
	});

	it("doesn't bloom for another file's mark", () => {
		noteOwnMark("b.ts", 5);
		expect(
			looks([
				{ done: false, now: 0 },
				{ done: true, now: 10 },
			]),
		).toEqual([false, false]);
		// The review (any file) does take it.
		let watch = watchFinish(FRESH_WATCH, false, lastOwnMark(), 0).watch;
		const next = watchFinish(watch, true, lastOwnMark(), 10);
		watch = next.watch;
		expect(next.bloom).toBe(true);
	});

	it("doesn't bloom for a mark older than the window", () => {
		noteOwnMark("a.ts", 0);
		expect(
			looks([
				{ done: false, now: 1 },
				{ done: true, now: OWN_MARK_WINDOW_MS + 1 },
			]),
		).toEqual([false, false]);
	});

	it("uses a mark once: a recount flickering back to done doesn't bloom again", () => {
		noteOwnMark("a.ts", 10);
		expect(
			looks([
				{ done: false, now: 0 },
				{ done: true, now: 10 },
				{ done: false, now: 20 },
				{ done: true, now: 30 },
			]),
		).toEqual([false, true, false, false]);
	});

	it("blooms again on a new mark (undo, then redo)", () => {
		let watch = watchFinish(FRESH_WATCH, false, lastOwnMark("a.ts"), 0).watch;
		noteOwnMark("a.ts", 10);
		let next = watchFinish(watch, true, lastOwnMark("a.ts"), 10);
		expect(next.bloom).toBe(true);
		noteOwnMark("a.ts", 20);
		watch = watchFinish(next.watch, false, lastOwnMark("a.ts"), 20).watch;
		noteOwnMark("a.ts", 30);
		next = watchFinish(watch, true, lastOwnMark("a.ts"), 30);
		expect(next.bloom).toBe(true);
	});

	it("a view switch (since view, Ignore whitespace) is a first look, never a bloom", () => {
		noteOwnMark("a.ts", 10);
		// An own mark that finished nothing, then a switch that finishes the file.
		const before = watchFinish(
			FRESH_WATCH,
			false,
			lastOwnMark("a.ts"),
			10,
			"full|false",
		);
		const switched = watchFinish(
			before.watch,
			true,
			lastOwnMark("a.ts"),
			20,
			"full|true",
		);
		expect(switched.bloom).toBe(false);
		// In the same view, the next own mark that finishes it still blooms.
		const back = watchFinish(
			switched.watch,
			false,
			lastOwnMark("a.ts"),
			30,
			"full|true",
		);
		noteOwnMark("a.ts", 40);
		expect(
			watchFinish(back.watch, true, lastOwnMark("a.ts"), 40, "full|true").bloom,
		).toBe(true);
	});

	it("unmarking never blooms", () => {
		noteOwnMark("a.ts", 10);
		expect(
			looks([
				{ done: true, now: 0 },
				{ done: false, now: 10 },
			]),
		).toEqual([false, false]);
	});
});

describe("bloomDelay", () => {
	afterEach(resetOwnMarks);

	it("staggers blooms that start together", () => {
		expect(bloomDelay(1000)).toBe(0);
		expect(bloomDelay(1000)).toBe(BLOOM_STAGGER_MS);
		expect(bloomDelay(1010)).toBe(2 * BLOOM_STAGGER_MS - 10);
		// Long after: no wait.
		expect(bloomDelay(5000)).toBe(0);
	});
});

describe("drawing", () => {
	it("is the same for the same file, and differs between files", () => {
		expect(miniPetals(seedOf("src/a.ts"))).toEqual(
			miniPetals(seedOf("src/a.ts")),
		);
		expect(miniPetals(seedOf("src/a.ts"))).not.toEqual(
			miniPetals(seedOf("src/b.ts")),
		);
		expect(miniPetals(1)).toHaveLength(5);
	});

	it("draws a marigold of three rings and sixty scattered petals", () => {
		expect(marigoldPetals(10)).toHaveLength(14 + 12 + 10);
		const petals = scatterPetals(11);
		expect(petals).toHaveLength(60);
		for (const p of petals) {
			expect(Number.isFinite(p.dx) && Number.isFinite(p.dy)).toBe(true);
			expect(p.fill).toMatch(/^var\(--/);
		}
	});
});
