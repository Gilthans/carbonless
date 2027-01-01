import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { spawnsOf } from "../../test/spawn-count";
import { commitsSince } from "./rereview/shape";
import { ReviewService } from "./review/reviews";
import { Session } from "./session";

// The commit count as is, for a test to hold.
vi.mock("./rereview/shape", async (original) => {
	const shape = await original<typeof import("./rereview/shape")>();
	return { ...shape, commitsSince: vi.fn(shape.commitsSince) };
});

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const latch = () => {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, opened };
};

/**
 * A head check beside a Refresh (CAR-604): the Refresh is held between
 * publishing the PR's new facts and moving the review.
 */
describe("a head check while a Refresh moves the review", () => {
	let pr: PrFixture;
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await pr.cleanup();
	});

	/** An unstarted review whose PR was pushed, its Refresh held there. */
	const heldRefresh = async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const pushed = pr.moveHead({ "later.txt": "later\n" });
		const gate = latch();
		const read = ReviewService.prototype.getProgress;
		vi.spyOn(ReviewService.prototype, "getProgress").mockImplementation(
			async function (this: ReviewService, ...args) {
				await gate.opened;
				return read.apply(this, args);
			},
		);
		const refreshing = s.refresh();
		refreshing.catch(() => {});
		await vi.waitFor(() => expect(s.info().currentHead).toBe(pushed), {
			timeout: 10_000,
		});
		expect(s.info().snapshotHead).not.toBe(pushed);
		return { s, pushed, refreshing, move: gate.open };
	};

	it("doesn't fetch the push the Refresh has fetched", async () => {
		const { s, pushed, refreshing, move } = await heldRefresh();
		try {
			const { answer, shapes } = await spawnsOf(() => s.checkHead());
			expect(answer.head?.oid).toBe(pushed);
			expect(shapes.filter((x) => x === "git fetch")).toEqual([]);
		} finally {
			move();
		}
		expect(await refreshing).toMatchObject({ snapshotHead: pushed });
	});

	it("counts its commits from where the Refresh moved the review", async () => {
		const { s, pushed, refreshing, move } = await heldRefresh();
		const count = latch();
		const real = vi.mocked(commitsSince).getMockImplementation();
		if (!real) throw new Error("no count");
		vi.mocked(commitsSince).mockClear();
		vi.mocked(commitsSince).mockImplementationOnce(async (...args) => {
			// From the review's old head: 1, too late.
			const commits = await real(...args);
			await count.opened;
			return commits;
		});
		const check = s.checkHead();
		try {
			await vi.waitFor(() => expect(commitsSince).toHaveBeenCalled(), {
				timeout: 10_000,
			});
			move();
			expect((await refreshing).head).toMatchObject({ commits: 0 });
		} finally {
			move();
			count.open();
		}
		expect((await check).head).toMatchObject({ oid: pushed, commits: 0 });
		expect(s.info().head).toMatchObject({ oid: pushed, commits: 0 });
	});

	it("a newer push the check heard of stays the head once the Refresh ends", async () => {
		const { s, pushed, refreshing, move } = await heldRefresh();
		const newer = pr.moveHead({ "later.txt": "later still\n" });
		try {
			expect((await s.checkHead()).head?.oid).toBe(newer);
		} finally {
			move();
		}
		const now = {
			snapshotHead: pushed,
			currentHead: newer,
			head: { oid: newer, commits: 1 },
		};
		expect(await refreshing).toMatchObject(now);
		expect(s.info()).toMatchObject(now);
	});
});
