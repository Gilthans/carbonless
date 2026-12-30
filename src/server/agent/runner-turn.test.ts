import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig, AgentStop } from "../../shared/agent.js";
import { AcpAgent } from "./acp.js";
import { createCheckout } from "./checkout.js";
import type { ReviewClaim } from "./claim.js";
import { JoinBroker } from "./join.js";
import {
	AgentRunner,
	CANCEL_GRACE_MS,
	type RunnerDeps,
	type RunnerFacts,
	WAKE_LINE,
} from "./runner.js";
import type { AgentThreadStore } from "./store.js";

// No process and no git: a stand-in agent whose turn never ends by
// itself, on fake timers, for the turn's time limit.
vi.mock("./acp.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("./acp.js")>();
	return { ...real, AcpAgent: { spawn: vi.fn() } };
});
vi.mock("./checkout.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("./checkout.js")>();
	return {
		...real,
		createCheckout: vi.fn(async () => ({
			dir: "/nowhere",
			tree: "/nowhere/tree",
			remove: async () => {},
			moveTo: async () => null,
		})),
	};
});

const AGENT: AgentConfig = {
	command: "fake",
	args: [],
	env: {},
	leash: "open",
};
const TURN_MS = 60_000;

/** A stand-in AcpAgent: prompt() hangs until cancelled (if it obeys) or closed. */
function fakeAgent(obeysCancel: boolean) {
	let end: ((r: { text: string; stop: AgentStop }) => void) | null = null;
	const a = {
		info: { name: "fake", version: "1" },
		alive: true,
		prompts: 0,
		prompt: vi.fn(
			() =>
				new Promise<{ text: string; stop: AgentStop }>((r) => {
					a.prompts++;
					end = r;
				}),
		),
		cancel: vi.fn(async () => {
			if (obeysCancel) end?.({ text: "", stop: "cancelled" });
		}),
		close: vi.fn(async () => {
			a.alive = false;
			end?.({ text: "", stop: "error" });
		}),
		exitsWithin: async () => true,
		stderrTail: () => "",
	};
	return a;
}

let dir: string;
let broker: JoinBroker;
let runner: AgentRunner;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	clock = Date.parse("2026-11-14T10:00:00.000Z");
	questions = [];
	dir = mkdtempSync(join(tmpdir(), "crb-runner-turn-"));
	broker = new JoinBroker({
		dir,
		onApproved: async () => {},
		onLeft: () => {},
	});
});
afterEach(async () => {
	vi.useRealTimers();
	await runner?.close();
	broker.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The spawn's secret (its X-Crb-Spawn header), for a stand-in that attaches. */
let secret = "";
/** What the stand-in's store holds: one waiting question, or none. */
let questions: unknown[] = [];
let stored: ReturnType<typeof vi.fn>;
/** The runner's clock (ms), moved with the fake timers by tick(). */
let clock = 0;
const tick = async (ms: number) => {
	clock += ms;
	await vi.advanceTimersByTimeAsync(ms);
};

function start(
	agent: { prompt: unknown },
	config: () => AgentConfig | null = () => AGENT,
	over: Partial<RunnerDeps> = {},
) {
	vi.mocked(AcpAgent.spawn).mockImplementation(async (opts) => {
		secret = opts.mcp?.headers[0]?.value ?? "";
		return agent as unknown as AcpAgent;
	});
	stored = vi.fn(async () => {});
	runner = new AgentRunner({
		reviewId: "01k9e6m2q8x4v7c3n5b0h1j2t6",
		config: async () => ({ agent: config(), problems: [] }),
		now: () => clock,
		store: {
			read: async () => questions,
			readWithRevision: async () => ({ threads: questions, revision: "" }),
			message: stored,
		} as unknown as AgentThreadStore,
		cacheClone: "/nowhere",
		head: "a".repeat(40),
		port: 4800,
		facts: {
			review: () => ({
				repo: "acme/widget",
				pr: 12,
				url: "https://github.com/acme/widget/pull/12",
				base: { ref: "main", commit: "b".repeat(40) },
				head: { ref: "feature", commit: "a".repeat(40) },
				mergeBase: "b".repeat(40),
			}),
			prFacts: async () => ({ title: "t", body: "", files: [] }),
			join: async (f: unknown) => f,
		} as unknown as RunnerFacts,
		turnMs: TURN_MS,
		claim: {
			hold: async () => ({ ok: true, release: async () => {} }),
			drop: async () => {},
		} as unknown as ReviewClaim,
		join: broker,
		mcp: () => ({ url: "http://127.0.0.1:1/mcp", key: null }),
		...over,
	});
	runner.poke();
}

const flush = () => vi.advanceTimersByTimeAsync(0);

/** A waiting question, as the store folds it. */
const QUESTION = {
	id: "t1",
	waiting: true,
	resolved: false,
	anchor: { subject: "line" },
	messages: [{ id: "m1", by: "human" }],
};

type End = (r: { text: string; stop: AgentStop }) => void;
/**
 * A stand-in that attaches on its kickoff (with the spawn's secret, as its
 * attach would), then runs `turns` in order: each gets the prompt's text and
 * its end; a cancel ends the turn (cancelled).
 */
function scripted(turns: ((text: string, end: End) => void)[]) {
	let end: End | null = null;
	const texts: string[] = [];
	const a = {
		info: { name: "fake", version: "1" },
		alive: true,
		texts,
		prompt: vi.fn(
			(blocks: { text: string }[]) =>
				new Promise<{ text: string; stop: AgentStop }>((resolve) => {
					const text = blocks[0]?.text ?? "";
					texts.push(text);
					end = resolve;
					const line = text.split("\n").find((l) => l.startsWith('{"review"'));
					if (line) {
						const { request } = JSON.parse(line) as { request: string };
						void broker
							.outcome(request, 0, secret)
							.then(() => resolve({ text: "", stop: "end_turn" }));
						return;
					}
					turns.shift()?.(text, resolve);
				}),
		),
		cancel: vi.fn(async () => {
			end?.({ text: "", stop: "cancelled" });
		}),
		close: vi.fn(async () => {
			a.alive = false;
			end?.({ text: "", stop: "error" });
		}),
		exitsWithin: async () => true,
		stderrTail: () => "",
	};
	return a;
}

describe("every turn has a time limit, whatever it holds", () => {
	it("a kickoff that hangs without calling next: cancelled at turnMs; ignoring that, its process is closed", async () => {
		const agent = fakeAgent(false);
		start(agent);
		await vi.waitFor(async () => {
			await flush();
			expect(agent.prompts).toBe(1);
		});
		expect((await runner.status()).state).toBe("busy");
		await vi.advanceTimersByTimeAsync(TURN_MS - 1);
		expect(agent.cancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(agent.cancel).toHaveBeenCalledTimes(1);
		expect(agent.close).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(CANCEL_GRACE_MS);
		await vi.waitFor(() => expect(agent.close).toHaveBeenCalled());
		const s = await runner.status();
		expect(s.state).toBe("error");
		expect(s.error).toContain("didn't stop");
		// Not busy for ever: the broker shows no turn.
		expect(broker.inTurn()).toBe(false);
	});

	it("an agent that obeys the cancel: the turn ends at turnMs (no attach: Spawn failed), nothing closes it twice", async () => {
		const agent = fakeAgent(true);
		start(agent);
		await vi.waitFor(async () => {
			await flush();
			expect(agent.prompts).toBe(1);
		});
		await vi.advanceTimersByTimeAsync(TURN_MS);
		await vi.waitFor(async () =>
			expect((await runner.status()).error).toContain("didn't attach"),
		);
		await vi.advanceTimersByTimeAsync(CANCEL_GRACE_MS);
		expect((await runner.status()).error).toContain("didn't attach");
		expect(agent.close).toHaveBeenCalledTimes(1);
	});
});

describe("connected", () => {
	it("a config change while a turn runs: the old process stays connected until it stops", async () => {
		const agent = fakeAgent(false);
		let config: AgentConfig = AGENT;
		start(agent, () => config);
		await vi.waitFor(async () => {
			await flush();
			expect(agent.prompts).toBe(1);
		});
		expect(await runner.status()).toMatchObject({
			state: "busy",
			connected: true,
		});
		config = { ...AGENT, args: ["--again"] };
		// The change is read: the turn is cancelled (and ignored), the process
		// still up and answering.
		const changed = await runner.status();
		expect(agent.cancel).toHaveBeenCalled();
		expect(changed.connected).toBe(true);
		await flush();
		expect((await runner.status()).connected).toBe(true);
		// The process stops: no longer connected.
		await agent.close();
		await vi.waitFor(async () => {
			await flush();
			expect((await runner.status()).connected).toBeUndefined();
		});
	});
});

describe("a turn's limit and the wake-up", () => {
	it("a wake turn that hangs and obeys the cancel: an error (red), a dry turn, exactly one wake (R1)", async () => {
		questions = [QUESTION];
		// The wake: it never calls next; the cancel ends it.
		const agent = scripted([() => {}]);
		start(agent);
		await vi.waitFor(async () => {
			await flush();
			expect(agent.texts).toHaveLength(2);
		});
		expect(agent.texts[1]).toBe(WAKE_LINE);
		await tick(TURN_MS);
		await vi.waitFor(async () =>
			expect((await runner.status()).error).toContain("ran past"),
		);
		// Polls don't wake it again: it stays red, quiet.
		for (let i = 0; i < 5; i++) {
			await runner.status();
			await flush();
		}
		await runner.settled();
		expect(agent.texts).toHaveLength(2);
		// The polls saw the question waiting: the quiet is the dry-turn cap's.
		expect(await runner.status()).toMatchObject({
			state: "error",
			waiting: 1,
		});
	});

	it("a held question keeps its limit across a hold reminder: it fires turnMs after its next, not after the reminder (N8)", async () => {
		let endWake: End = () => {};
		const agent = scripted([
			// The wake: next hands t1 out, then the turn ends without a reply.
			(_t, end) => {
				broker.handOut("t1", "m1");
				runner.handed("t1");
				endWake = end;
			},
			// The reminder: it hangs.
			() => {},
		]);
		start(agent);
		// Attached with nothing waiting; then a question is asked.
		await vi.waitFor(async () => {
			await flush();
			expect(broker.attached()).toBe(true);
		});
		await runner.settled();
		questions = [QUESTION];
		runner.asked();
		await vi.waitFor(async () => {
			await flush();
			expect(agent.texts).toHaveLength(2);
		});
		await tick(40_000);
		endWake({ text: "", stop: "end_turn" });
		await vi.waitFor(async () => {
			await flush();
			expect(agent.texts).toHaveLength(3);
		});
		expect(agent.texts[2]).toContain("You still hold thread t1");
		expect(stored).not.toHaveBeenCalled();
		await tick(TURN_MS - 40_000);
		await vi.waitFor(() =>
			expect(stored).toHaveBeenCalledWith(
				"t1",
				expect.objectContaining({
					stop: "error",
					replyTo: "m1",
					error: expect.stringContaining("took longer"),
				}),
			),
		);
	});
});

describe("when the agent failed (CAR-604)", () => {
	it("a failure after a failure has its own time, and the status's since stays", async () => {
		// It never gets as far as starting: each ask goes from error to error.
		start(fakeAgent(true), () => AGENT, { mcp: () => null });
		await runner.settled();
		const first = await runner.status();
		expect(first).toMatchObject({ state: "error" });
		expect(first.errorAt).toBe(new Date(clock).toISOString());
		await tick(5_000);
		runner.asked("m2");
		await runner.settled();
		const again = await runner.status();
		expect(again).toMatchObject({ state: "error", error: first.error });
		expect(again.since).toBe(first.since);
		expect(again.errorAt).toBe(new Date(clock).toISOString());
		// Read again, nothing failed since.
		await tick(5_000);
		expect((await runner.status()).errorAt).toBe(again.errorAt);
	});

	it("no failure, no time", async () => {
		start(fakeAgent(true), () => null);
		await runner.settled();
		expect(await runner.status()).not.toHaveProperty("errorAt");
	});
});

describe("a chapters turn's limit counts from the agent's last call to a crb tool (CAR-536)", () => {
	/** The limit (ms). Every time named below is counted from the hand-out. */
	const MS = 1000;
	/** Today's failure of a question past its limit. */
	const cut = (asked: string) =>
		expect.objectContaining({
			stop: "error",
			replyTo: asked,
			error: "The agent took longer than 1 min",
		});

	/**
	 * Lets the runner's promises run on without moving a timer. Not
	 * vi.waitFor: each of its polls moves the fake timers 50 ms on, and the
	 * limits here are exact to the millisecond.
	 */
	const settle = async () => {
		for (let i = 0; i < 10; i++) await flush();
	};
	/** `next` hands `thread` out, as the host does it (sessionNext). */
	const handOut = (thread: string, asked: string) => {
		broker.handOut(thread, asked);
		runner.handed(thread);
	};
	/**
	 * A spawned agent in the turn it was woken for, holding t1 as `next`
	 * handed it out just now: its limit counts from here. `wake` is that
	 * turn (default: it never ends by itself), `more` the turns after it.
	 */
	async function holding(
		wake: (text: string, end: End) => void = () => {},
		...more: ((text: string, end: End) => void)[]
	) {
		const agent = scripted([wake, ...more]);
		start(agent, () => AGENT, { turnMs: MS });
		await settle();
		expect(broker.attached()).toBe(true);
		await runner.settled();
		questions = [QUESTION];
		runner.asked();
		await settle();
		expect(agent.texts).toEqual([expect.any(String), WAKE_LINE]);
		handOut("t1", "m1");
		return agent;
	}

	it("a turn that never calls chapters is cut at the limit, whatever it calls", async () => {
		const agent = await holding();
		await tick(900);
		runner.touched();
		await tick(99);
		expect(stored).not.toHaveBeenCalled();
		expect(agent.cancel).not.toHaveBeenCalled();
		await tick(1);
		expect(stored).toHaveBeenCalledTimes(1);
		expect(stored).toHaveBeenCalledWith("t1", cut("m1"));
		await settle();
		expect(agent.cancel).toHaveBeenCalledTimes(1);
		expect(broker.handedOut()).toBeNull();
	});

	it("a chapters turn that keeps calling crb isn't cut", async () => {
		const agent = await holding();
		await tick(100);
		runner.longTurn();
		await tick(800);
		runner.touched();
		await tick(900);
		runner.touched();
		// 2,700 ms after the hand-out, 900 after its last call.
		await tick(900);
		expect(stored).not.toHaveBeenCalled();
		expect(agent.cancel).not.toHaveBeenCalled();
		expect(broker.handedOut()).toEqual({ thread: "t1", asked: "m1" });
		expect(runner.pastLimit("t1")).toBe(false);
	});

	it("a chapters turn that goes silent is cut one limit after its last call", async () => {
		const agent = await holding();
		await tick(100);
		runner.longTurn();
		await tick(800);
		runner.touched();
		await tick(900);
		// Its last call, 1,800 ms after the hand-out.
		runner.touched();
		await tick(999);
		expect(stored).not.toHaveBeenCalled();
		expect(agent.cancel).not.toHaveBeenCalled();
		await tick(1);
		// Today's message and today's cleanup: the question fails, its
		// hand-out ends, the turn is cancelled.
		expect(stored).toHaveBeenCalledTimes(1);
		expect(stored).toHaveBeenCalledWith("t1", cut("m1"));
		await settle();
		expect(agent.cancel).toHaveBeenCalledTimes(1);
		expect(broker.handedOut()).toBeNull();
	});

	it("a chapters call alone counts as a call: cut one limit after it", async () => {
		await holding();
		await tick(100);
		runner.longTurn();
		await tick(999);
		expect(stored).not.toHaveBeenCalled();
		await tick(1);
		expect(stored).toHaveBeenCalledWith("t1", cut("m1"));
	});

	it("the next question starts with today's limit", async () => {
		const agent = await holding();
		await tick(100);
		runner.longTurn();
		await tick(800);
		runner.touched();
		// It replies 1,500 ms in, and next hands it another question.
		await tick(600);
		broker.replied("t1");
		runner.replied("t1");
		handOut("t2", "m2");
		// 900 ms into that one: a crb call that isn't a chapters call.
		await tick(900);
		runner.touched();
		await tick(99);
		expect(stored).not.toHaveBeenCalled();
		await tick(1);
		expect(stored).toHaveBeenCalledTimes(1);
		expect(stored).toHaveBeenCalledWith("t2", cut("m2"));
		await settle();
		expect(agent.cancel).toHaveBeenCalledTimes(1);
	});

	it("a hold reminder keeps a chapters turn's limit: one limit after its last call, not after the hand-out or the reminder", async () => {
		let endWake: End = () => {};
		const agent = await holding(
			(_t, end) => {
				endWake = end;
			},
			// The reminder: it hangs.
			() => {},
		);
		await tick(100);
		runner.longTurn();
		// Its turn ends 500 ms in, without a reply.
		await tick(400);
		endWake({ text: "", stop: "end_turn" });
		await settle();
		expect(agent.texts).toHaveLength(3);
		expect(agent.texts[2]).toContain("You still hold thread t1");
		// Past the hand-out's own limit (1,000), short of the call's (1,100).
		await tick(599);
		expect(stored).not.toHaveBeenCalled();
		await tick(1);
		expect(stored).toHaveBeenCalledWith("t1", cut("m1"));
	});

	it("a call with no question held arms nothing", async () => {
		const agent = scripted([]);
		start(agent, () => AGENT, { turnMs: MS });
		await settle();
		expect(broker.attached()).toBe(true);
		await runner.settled();
		// Between turns, nothing handed out: no timer is added.
		const timers = vi.getTimerCount();
		runner.longTurn();
		runner.touched();
		expect(vi.getTimerCount()).toBe(timers);
		await tick(MS * 3);
		expect(stored).not.toHaveBeenCalled();
		expect(agent.cancel).not.toHaveBeenCalled();
		expect((await runner.status()).state).toBe("ready");
	});

	it("a call after the question failed arms nothing", async () => {
		await holding();
		await tick(100);
		runner.longTurn();
		await tick(MS);
		expect(stored).toHaveBeenCalledTimes(1);
		expect(stored).toHaveBeenCalledWith("t1", cut("m1"));
		await settle();
		expect(broker.handedOut()).toBeNull();
		// The failed question's late calls: no timer, no second failure.
		const timers = vi.getTimerCount();
		runner.longTurn();
		runner.touched();
		expect(vi.getTimerCount()).toBe(timers);
		expect(runner.pastLimit("t1")).toBe(false);
		await tick(MS * 3);
		expect(stored).toHaveBeenCalledTimes(1);
	});

	it("a message added to the held thread keeps the chapters turn", async () => {
		await holding();
		await tick(100);
		runner.longTurn();
		// The reviewer adds m2 to t1: next hands the same thread again.
		await tick(800);
		broker.handOut("t1", "m2");
		runner.handed("t1");
		// Still a chapters turn (the same hand, its mark kept): a call 100 ms
		// later moves the limit to 2,000. A new hand would be cut at 1,900,
		// a dropped mark at 1,100.
		await tick(100);
		runner.touched();
		await tick(999);
		expect(stored).not.toHaveBeenCalled();
		await tick(1);
		expect(stored).toHaveBeenCalledWith("t1", cut("m2"));
	});

	it("a call once the limit has passed doesn't revive the question: its failure is on its way", async () => {
		await holding();
		await tick(100);
		runner.longTurn();
		// The clock runs past the limit (1,100) while the timer has 500 ms to
		// go: a stalled event loop.
		await vi.advanceTimersByTimeAsync(500);
		clock += 1000;
		expect(runner.pastLimit("t1")).toBe(true);
		runner.touched();
		runner.longTurn();
		expect(runner.pastLimit("t1")).toBe(true);
		expect(stored).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(500);
		expect(stored).toHaveBeenCalledWith("t1", cut("m1"));
	});
});

describe("Detach while a close is under way (CAR-359)", () => {
	it("an overran turn's close still running: Detach removes the checkout only once that close is done", async () => {
		const events: string[] = [];
		vi.mocked(createCheckout).mockImplementationOnce(
			async () =>
				({
					dir: "/nowhere",
					tree: "/nowhere/tree",
					remove: async () => {
						events.push("remove");
					},
					moveTo: async () => null,
				}) as unknown as Awaited<ReturnType<typeof createCheckout>>,
		);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const agent = fakeAgent(false);
		// Its turn ends at once (the connection closed), the close goes on:
		// the kill, and so its Windows sweep, may still be to come.
		const ends = agent.close;
		agent.close = vi.fn(async () => {
			await ends();
			await held;
			events.push("closed");
		});
		start(agent);
		await vi.waitFor(async () => {
			await flush();
			expect(agent.prompts).toBe(1);
		});
		// It ignores the cancel: the grace runs out and its close starts
		// (not awaited by anything Detach waits for).
		await vi.advanceTimersByTimeAsync(TURN_MS);
		await vi.advanceTimersByTimeAsync(CANCEL_GRACE_MS);
		await vi.waitFor(() => expect(agent.close).toHaveBeenCalledTimes(1));
		let detached = false;
		const detaching = runner.detach().then(() => {
			detached = true;
		});
		// Everything else Detach waits for is in memory and done.
		for (let i = 0; i < 10; i++) await flush();
		expect(events).toEqual([]);
		expect(detached).toBe(false);
		release();
		await detaching;
		expect(events.slice(0, 2)).toEqual(["closed", "remove"]);
	});
});
