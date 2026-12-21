import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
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

describe("a restart never loses a mark (CAR-601)", () => {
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
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		let reached = false;
		const real = ReviewService.prototype.recordStates;
		vi.spyOn(ReviewService.prototype, "recordStates").mockImplementation(
			async function (this: ReviewService, ...args) {
				reached = true;
				await held;
				return real.apply(this, args);
			},
		);
		const mark = s.setStates(s.snapshot().revision, [
			{ key: firstKey(s), state: "reviewed" },
		]);
		await expect.poll(() => reached).toBe(true);

		const steps: ShutdownTiming[] = [];
		let ended = false;
		const shutdown = runShutdown(
			serverShutdownSteps({
				stopBackground: async () => {},
				closeListener: async () => {},
				// An agent that never closes.
				closeSessions: () => new Promise<void>(() => {}),
				writesSettled: () => Session.writesSettled(),
				killAgents: () => {},
				caps: { sessions: 0 },
			}),
			{ onStep: (t) => steps.push(t) },
		).then(() => {
			ended = true;
		});
		// Cut, and the writes' step waits for the held mark.
		await expect
			.poll(() => steps.map((t) => [t.name, t.cut]))
			.toEqual([
				["stop background", false],
				["close listener", false],
				["close sessions", true],
			]);
		expect(ended).toBe(false);
		release();
		await shutdown;
		await mark;
		expect(steps.find((t) => t.name === "flush writes")?.cut).toBe(false);

		// What the next crb reads: the mark is in the review's refs.
		vi.restoreAllMocks();
		const again = await Session.open(pr.arg, process.cwd());
		expect((await again.review()).progress.clusters.reviewed).toBe(1);
	});
});
