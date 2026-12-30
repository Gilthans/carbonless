import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { RefStore } from "./review/refStore";
import { ReviewService } from "./review/reviews";
import { serverShutdownSteps } from "./serve";
import { Session } from "./session";
import { runShutdown, type ShutdownTiming } from "./shutdown";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const firstKey = (s: Session) => {
	const key = s.snapshot().files[0]?.clusters[0]?.key;
	if (!key) throw new Error("no cluster");
	return key;
};

/** A gate the test opens: `reached` once something waits at it. */
function gate() {
	let open = () => {};
	const held = new Promise<void>((r) => {
		open = r;
	});
	const g = { reached: false, held, open: () => open() };
	return g;
}

/**
 * crb serve's shutdown steps around the real sessions: their close starts
 * for real (reads stopped, each session closing), but an agent that never
 * closes keeps the step from ending, so it is cut at once.
 */
function shutdown() {
	const steps: ShutdownTiming[] = [];
	let ended = false;
	const done = runShutdown(
		serverShutdownSteps({
			stopBackground: async () => {},
			closeListener: async () => {},
			closeSessions: () => {
				void Session.closeAll();
				return new Promise<void>(() => {});
			},
			writesSettled: () => Session.writesSettled(),
			killHelpers: () => {},
			caps: { sessions: 0 },
		}),
		{ onStep: (t) => steps.push(t) },
	).then(() => {
		ended = true;
	});
	return { steps, done, ended: () => ended };
}

/** The steps so far: cut at the sessions' close, waiting at the writes. */
const atWrites = [
	["stop background", false],
	["close listener", false],
	["close sessions", true],
];

describe("a restart never loses review data (CAR-601)", () => {
	let pr: PrFixture;
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await Session.closeAll();
		await pr.cleanup();
	});

	it("a mark under way is written before the shutdown ends, though the sessions' close (a hung agent) was cut short", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		// The mark's ref write waits for the test's cue.
		const g = gate();
		const real = ReviewService.prototype.recordStates;
		vi.spyOn(ReviewService.prototype, "recordStates").mockImplementation(
			async function (this: ReviewService, ...args) {
				g.reached = true;
				await g.held;
				return real.apply(this, args);
			},
		);
		const mark = s.setStates(s.snapshot().revision, [
			{ key: firstKey(s), state: "reviewed" },
		]);
		await expect.poll(() => g.reached).toBe(true);

		const sd = shutdown();
		await expect
			.poll(() => sd.steps.map((t) => [t.name, t.cut]))
			.toEqual(atWrites);
		expect(sd.ended()).toBe(false);
		// Closing, no longer open: still waited for.
		expect(s.closed).toBe(true);
		g.open();
		await sd.done;
		await mark;
		expect(sd.steps.find((t) => t.name === "flush writes")?.cut).toBe(false);

		// What the next crb reads: the mark is in the review's refs.
		vi.restoreAllMocks();
		const again = await Session.open(pr.arg, process.cwd());
		expect((await again.review()).progress.clusters.reviewed).toBe(1);
	});

	it("an agent's glossary define under way (its own store's write chain, not the session's queue) is written before the shutdown ends", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const glossary = s.glossary;
		if (!glossary) throw new Error("no glossary");
		// The define's ref write waits for the test's cue.
		const g = gate();
		const real = RefStore.prototype.appendBuilt;
		vi.spyOn(RefStore.prototype, "appendBuilt").mockImplementation(
			async function (this: RefStore, ...args) {
				g.reached = true;
				await g.held;
				return real.apply(this, args);
			},
		);
		const define = glossary.review.define(
			{ term: "Widget", synonyms: [], definition: "A part of the PR." },
			{ kind: "human" },
		);
		await expect.poll(() => g.reached).toBe(true);

		const sd = shutdown();
		await expect
			.poll(() => sd.steps.map((t) => [t.name, t.cut]))
			.toEqual(atWrites);
		expect(sd.ended()).toBe(false);
		g.open();
		await sd.done;
		await define;
		expect(sd.steps.find((t) => t.name === "flush writes")?.cut).toBe(false);

		vi.restoreAllMocks();
		const again = await Session.open(pr.arg, process.cwd());
		const folded = await again.glossary?.review.readFolded();
		expect(
			[...(folded?.folded.live.values() ?? [])].map((e) => e.term),
		).toEqual(["Widget"]);
	});

	it("a triage edit under way (its own store's write chain) is written before the shutdown ends", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const triage = s.triage;
		if (!triage) throw new Error("no triage");
		const g = gate();
		const real = RefStore.prototype.appendBuilt;
		vi.spyOn(RefStore.prototype, "appendBuilt").mockImplementation(
			async function (this: RefStore, ...args) {
				g.reached = true;
				await g.held;
				return real.apply(this, args);
			},
		);
		const edit = triage.edit({
			head: pr.head(),
			analysis: null,
			target: { kind: "ask" },
			added: true,
			value: "Please split it",
		});
		await expect.poll(() => g.reached).toBe(true);

		const sd = shutdown();
		await expect
			.poll(() => sd.steps.map((t) => [t.name, t.cut]))
			.toEqual(atWrites);
		expect(sd.ended()).toBe(false);
		g.open();
		await sd.done;
		await edit;
		expect(sd.steps.find((t) => t.name === "flush writes")?.cut).toBe(false);

		vi.restoreAllMocks();
		const again = await Session.open(pr.arg, process.cwd());
		expect((await again.triage?.read())?.asks).toMatchObject([
			{ text: { value: "Please split it" } },
		]);
	});
});
