import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Answerer,
	type Look,
	type QueuedReview,
	TriageQueue,
	type TriageQueueDeps,
} from "./queue.js";

/** One PR's review as the queue drives it: tests set what it says. */
class StubReview implements QueuedReview {
	looks: Look = "out";
	answerer: Answerer = "started";
	asked: string[] = [];
	left = 0;
	ask: QueuedReview["ask"] = async (by) => {
		this.asked.push(by);
		return this.answerer;
	};
	look = async () => this.looks;
	leave = async () => {
		this.left++;
	};
}

const statTime = (path: string) => statSync(path).mtimeMs;
const pr = (number: number) => ({ owner: "Acme", repo: "Web", number });
const key = (number: number) => `acme/web#${number}`;

let dir: string;
let reviews: Map<number, StubReview>;
/** The PRs opened, in order, by any queue. */
let opened: number[];
/** Opens that fail, or never end. */
let opens: Map<number, () => Promise<never>>;
let queues: TriageQueue[];
const review = (n: number): StubReview => {
	const r = reviews.get(n) ?? new StubReview();
	reviews.set(n, r);
	return r;
};
const make = (extra: Partial<TriageQueueDeps> = {}) => {
	const port = 4800 + queues.length;
	const q = new TriageQueue({
		dir,
		self: () => ({ pid: process.pid, port }),
		open: async ({ number }) => {
			opened.push(number);
			await opens.get(number)?.();
			return review(number);
		},
		pollMs: 1,
		...extra,
	});
	queues.push(q);
	return q;
};
const alone = { by: "human" as const, endAfter: false, front: true };
const several = { by: "human" as const, endAfter: true };
const auto = { by: "auto" as const, endAfter: true };
/** Once PR `n`'s question is asked. */
const askedOf = (n: number) =>
	vi.waitFor(() => expect(review(n).asked).toHaveLength(1));
const idle = (q: TriageQueue, n: number) =>
	vi.waitFor(() => expect(q.stateOf(key(n))).toBeNull());

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-triage-queue-"));
	reviews = new Map();
	opened = [];
	opens = new Map();
	queues = [];
	vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
	await Promise.all(queues.map((q) => q.close()));
	rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("TriageQueue", () => {
	it("runs one PR at a time, in order; the rest read queued", async () => {
		const q = make();
		q.add(pr(1), several);
		q.add(pr(2), several);
		expect(q.stateOf(key(1))).toEqual({ state: "queued" });
		await askedOf(1);
		expect(q.stateOf(key(1))).toEqual({ state: "running" });
		expect(q.stateOf(key(2))).toEqual({ state: "queued" });
		expect(opened).toEqual([1]);
		review(1).looks = "answered";
		await askedOf(2);
		expect(opened).toEqual([1, 2]);
		expect(q.stateOf(key(1))).toBeNull();
		review(2).looks = "answered";
		await idle(q, 2);
	});

	it("one at a time across two servers, and the second goes on once the first is done", async () => {
		const a = make();
		const b = make();
		a.add(pr(1), alone);
		await askedOf(1);
		b.add(pr(2), alone);
		// The claim names the first server for as long as its run lasts.
		await vi.waitFor(() =>
			expect(b.waitingFor()).toEqual({
				pid: process.pid,
				port: 4800,
			}),
		);
		expect(b.stateOf(key(2))).toEqual({ state: "queued" });
		expect(opened).toEqual([1]);
		review(1).looks = "stored";
		await askedOf(2);
		expect(b.stateOf(key(2))).toEqual({ state: "running" });
	});

	it("a dead server's claim is taken over, also when another process has its pid now", async () => {
		const file = join(dir, "claim.json");
		const dead = spawnSync(process.execPath, ["-e", ""]).pid as number;
		writeFileSync(file, JSON.stringify({ pid: dead, port: 1, token: "x" }));
		const q = make();
		q.add(pr(1), alone);
		await askedOf(1);
		review(1).looks = "stored";
		await vi.waitFor(() => expect(existsSync(file)).toBe(false));

		// This process's own pid, by a server that is gone: nobody touches it.
		const next = make({ staleMs: 50 });
		writeFileSync(
			file,
			JSON.stringify({ pid: process.pid, port: 1, token: "x" }),
		);
		next.add(pr(2), alone);
		await askedOf(2);
		expect(JSON.parse(readFileSync(file, "utf8")).port).toBe(4801);
	});

	it("a run under way keeps its claim fresh", async () => {
		const file = join(dir, "claim.json");
		const q = make({ touchMs: 1 });
		q.add(pr(1), alone);
		await askedOf(1);
		const old = new Date(Date.now() - 60 * 60_000);
		utimesSync(file, old, old);
		await vi.waitFor(() =>
			expect(statTime(file)).toBeGreaterThan(old.getTime() + 60_000),
		);
	});

	it("one that lost its claim ends the run it paid for, and starts none until it has the claim again", async () => {
		const file = join(dir, "claim.json");
		const q = make({ touchMs: 1 });
		q.add(pr(1), several);
		q.add(pr(2), several);
		await askedOf(1);
		// Another server took it, and is there.
		const theirs = { pid: process.pid, port: 1, token: "theirs" };
		writeFileSync(file, JSON.stringify(theirs));
		await vi.waitFor(() =>
			expect(console.warn).toHaveBeenCalledWith(
				expect.stringMatching(/another server/),
			),
		);
		expect(q.stateOf(key(1))).toEqual({ state: "running" });
		review(1).looks = "answered";
		await vi.waitFor(() =>
			expect(q.waitingFor()).toEqual({ pid: process.pid, port: 1 }),
		);
		expect(review(1).left).toBe(1);
		expect(opened).toEqual([1]);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(theirs);
		rmSync(file);
		await askedOf(2);
	});

	it("a review that can't open says why, and the next one runs", async () => {
		opens.set(1, () => Promise.reject(new Error("no such PR")));
		const q = make();
		q.add(pr(1), several);
		q.add(pr(2), several);
		await askedOf(2);
		expect(q.stateOf(key(1))).toMatchObject({
			state: "failed",
			error: "no such PR",
		});
		// Pressed again, it is queued anew.
		opens.delete(1);
		q.add(pr(1), alone);
		expect(q.stateOf(key(1))).toEqual({ state: "queued" });
	});

	it("a question that can't be asked says why", async () => {
		review(1).ask = () => Promise.reject(new Error("disk full"));
		const q = make();
		q.add(pr(1), alone);
		await vi.waitFor(() =>
			expect(q.stateOf(key(1))).toMatchObject({
				state: "failed",
				error: "disk full",
			}),
		);
	});

	it("with nobody to answer it goes on at once, and what was asked says the rest", async () => {
		review(1).answerer = "nobody";
		const q = make();
		q.add(pr(1), several);
		q.add(pr(2), several);
		await askedOf(2);
		expect(q.stateOf(key(1))).toBeNull();
		expect(review(1).left).toBe(0);
	});

	it("a PR queued or running already isn't added again", async () => {
		const q = make();
		q.add(pr(1), several);
		await askedOf(1);
		q.add(pr(2), several);
		q.add(pr(1), alone);
		q.add({ owner: "acme", repo: "web", number: 2 }, alone);
		review(1).looks = "answered";
		await askedOf(2);
		review(2).looks = "answered";
		await idle(q, 2);
		expect(opened).toEqual([1, 2]);
	});

	it("pressed again while the agent of its ended run is let go: queued behind it, never lost", async () => {
		const q = make();
		let gone = () => {};
		review(1).leave = () =>
			new Promise<void>((resolve) => {
				gone = resolve;
			});
		q.add(pr(1), several);
		await askedOf(1);
		review(1).looks = "over";
		await idle(q, 1);
		q.add(pr(1), alone);
		expect(q.stateOf(key(1))).toEqual({ state: "queued" });
		expect(opened).toEqual([1]);
		review(1).looks = "out";
		gone();
		await vi.waitFor(() => expect(review(1).asked).toHaveLength(2));
		expect(q.stateOf(key(1))).toEqual({ state: "running" });
	});

	it("a single Analyze goes before those waiting", async () => {
		const q = make();
		q.add(pr(1), several);
		await askedOf(1);
		q.add(pr(2), several);
		q.add(pr(3), alone);
		review(1).looks = "answered";
		await askedOf(3);
		expect(opened).toEqual([1, 3]);
	});

	it("the setting's PRs wait behind every one a person asked for", async () => {
		const q = make();
		q.add(pr(1), auto);
		await askedOf(1);
		q.add(pr(2), auto);
		q.add(pr(3), auto);
		q.add(pr(4), several);
		q.add(pr(5), several);
		q.add(pr(6), alone);
		for (const n of [1, 6, 4, 5, 2, 3]) {
			await askedOf(n);
			review(n).looks = "answered";
		}
		await idle(q, 3);
		expect(opened).toEqual([1, 6, 4, 5, 2, 3]);
	});

	it("a PR the setting queued is a person's once they press: before the others, and not dropped with them", async () => {
		const q = make();
		q.add(pr(1), auto);
		await askedOf(1);
		q.add(pr(2), auto);
		q.add(pr(3), auto);
		q.add(pr(3), alone);
		// The setting never takes a person's back.
		q.add(pr(3), auto);
		q.dropAuto();
		expect(q.stateOf(key(2))).toBeNull();
		expect(q.stateOf(key(3))).toEqual({ state: "queued" });
		// The one under way ends by itself.
		expect(q.stateOf(key(1))).toEqual({ state: "running" });
		review(1).looks = "answered";
		await askedOf(3);
		expect(review(3).asked).toEqual(["human"]);
		expect(review(1).left).toBe(1);
	});

	it("dropAuto keeps those it is told to", async () => {
		const q = make();
		q.add(pr(1), alone);
		await askedOf(1);
		q.add(pr(2), auto);
		q.add(pr(3), auto);
		q.dropAuto((k) => k === key(3));
		expect(q.stateOf(key(2))).toBeNull();
		expect(q.stateOf(key(3))).toEqual({ state: "queued" });
	});

	it("a PR there is nothing to do for any more is passed over: no failure, and the next one runs", async () => {
		const asked: string[] = [];
		const q = make({
			open: async ({ number }, by) => {
				asked.push(`${number} ${by}`);
				return number === 1 ? null : review(number);
			},
		});
		q.add(pr(1), auto);
		q.add(pr(2), several);
		await askedOf(2);
		review(2).looks = "answered";
		await idle(q, 2);
		await idle(q, 1);
		expect(asked).toEqual(["2 human", "1 auto"]);
	});

	it("one of several: its agent has a moment to end its answer, then is left; no longer running meanwhile", async () => {
		const q = make();
		q.add(pr(1), several);
		await askedOf(1);
		review(1).looks = "stored";
		await idle(q, 1);
		expect(review(1).left).toBe(0);
		review(1).looks = "answered";
		await vi.waitFor(() => expect(review(1).left).toBe(1));
	});

	it("one of several whose agent never ends its answer is left all the same", async () => {
		const q = make({ graceMs: 5 });
		q.add(pr(1), several);
		await askedOf(1);
		review(1).looks = "stored";
		await vi.waitFor(() => expect(review(1).left).toBe(1));
	});

	it("a single one's agent stays, and the next PR doesn't wait for its answer", async () => {
		const q = make();
		q.add(pr(1), alone);
		q.add(pr(2), several);
		await askedOf(1);
		review(1).looks = "stored";
		await askedOf(2);
		expect(review(1).left).toBe(0);
	});

	it("a turn that ends with nothing stored, or an agent that goes: the next PR runs", async () => {
		const q = make();
		q.add(pr(1), several);
		q.add(pr(2), several);
		await askedOf(1);
		review(1).looks = "over";
		await askedOf(2);
		expect(review(1).left).toBe(1);
	});

	it("a run past its limit is left, and the next PR runs: an agent that never ends, an open that hangs", async () => {
		opens.set(2, () => new Promise<never>(() => {}));
		const q = make({ runLimitMs: 30 });
		q.add(pr(1), several);
		q.add(pr(2), several);
		q.add(pr(3), several);
		await askedOf(3);
		expect(review(1).left).toBe(1);
		expect(q.stateOf(key(1))).toBeNull();
		expect(q.stateOf(key(2))).toMatchObject({
			state: "failed",
			error: expect.stringContaining("too long"),
		});
		// Opened after all: nothing is asked there any more.
		expect(review(2).asked).toEqual([]);
	});

	it("a question on its way as crb closes, or past the limit, is told to stop", async () => {
		const signals: AbortSignal[] = [];
		const asking: QueuedReview["ask"] = (_, signal) => {
			signals.push(signal);
			return new Promise(() => {});
		};
		review(1).ask = asking;
		review(2).ask = asking;
		const q = make({ runLimitMs: 30 });
		q.add(pr(1), several);
		await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
		const closing = make();
		closing.add(pr(2), several);
		await vi.waitFor(() => expect(signals).toHaveLength(2));
		expect(signals[1]?.aborted).toBe(false);
		await closing.close();
		expect(signals[1]?.aborted).toBe(true);
	});

	it("a look that fails now and then doesn't end the run; one that always does, does", async () => {
		const q = make();
		let fails = 2;
		review(1).look = async () => {
			if (fails-- > 0) throw new Error("git: busy");
			return "answered";
		};
		review(2).look = () => Promise.reject(new Error("git: gone"));
		q.add(pr(1), several);
		q.add(pr(2), several);
		q.add(pr(3), several);
		await askedOf(3);
		expect(review(1).left).toBe(1);
		expect(review(2).left).toBe(1);
	});

	it("closed: nothing more is opened, the claim is let go and no agent is touched", async () => {
		const q = make();
		q.add(pr(1), several);
		q.add(pr(2), several);
		await askedOf(1);
		await q.close();
		expect(existsSync(join(dir, "claim.json"))).toBe(false);
		expect(review(1).left).toBe(0);
		expect(opened).toEqual([1]);
		expect(q.stateOf(key(1))).toBeNull();
		expect(q.stateOf(key(2))).toBeNull();
		q.add(pr(3), alone);
		expect(q.stateOf(key(3))).toBeNull();
	});

	it("reset forgets what waits and what failed, and still works", async () => {
		opens.set(1, () => Promise.reject(new Error("no such PR")));
		const q = make();
		q.add(pr(1), several);
		q.add(pr(2), several);
		q.add(pr(3), several);
		await askedOf(2);
		q.reset();
		for (const n of [1, 2, 3]) expect(q.stateOf(key(n))).toBeNull();
		q.add(pr(4), alone);
		await askedOf(4);
		expect(opened).toEqual([1, 2, 4]);
	});

	it("without a place for the claim the PRs are still analyzed", async () => {
		const file = join(dir, "file");
		writeFileSync(file, "");
		const q = make({ dir: join(file, "sub") });
		q.add(pr(1), alone);
		await askedOf(1);
		expect(console.warn).toHaveBeenCalled();
	});
});
