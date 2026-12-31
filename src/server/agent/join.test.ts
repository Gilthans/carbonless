import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOIN, type JoinLeave } from "../../shared/agent.js";
import { ReviewClaim } from "./claim.js";
import {
	type AttachOutcome,
	JoinBroker,
	type JoinBrokerDeps,
	JoinElsewhereError,
	joinGraceGate,
	StaleJoinRequestError,
	type WatchLease,
} from "./join.js";

// Every file write, rename and removal, in order (the Approve's ordering
// test). `tear`: the next joined.json write stops halfway and throws, as a
// crash mid-write would leave it.
const fsCalls = vi.hoisted(() => [] as string[]);
const tear = vi.hoisted(() => ({ next: false }));
vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	return {
		...real,
		writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
			fsCalls.push(`write ${String(args[0])}`);
			if (tear.next && String(args[0]).includes("joined.json")) {
				tear.next = false;
				const text = String(args[1]);
				real.writeFileSync(args[0], text.slice(0, text.length / 2));
				throw new Error("killed mid-write");
			}
			return real.writeFileSync(...args);
		},
		renameSync: (...args: Parameters<typeof real.renameSync>) => {
			fsCalls.push(`rename ${String(args[1])}`);
			return real.renameSync(...args);
		},
		rmSync: (...args: Parameters<typeof real.rmSync>) => {
			fsCalls.push(`rm ${String(args[0])}`);
			return real.rmSync(...args);
		},
	};
});

const WHO = { name: "carbonless · main", machine: "devbox", harness: "cc 2.1" };

let dir: string;
let left: JoinLeave[];
let approved: number;
let waiting: boolean;
const brokers: JoinBroker[] = [];

const make = (over: Partial<JoinBrokerDeps> = {}): JoinBroker => {
	const b = new JoinBroker({
		dir,
		onApproved: async () => {
			approved++;
		},
		onLeft: (why) => left.push(why),
		waiting: async () => waiting,
		...over,
	});
	brokers.push(b);
	return b;
};

/** request → approve → the token, as the session collects it. */
async function joined(b: JoinBroker): Promise<string> {
	const { request } = b.request(WHO);
	await b.answer(request, true);
	const o = await b.outcome(request, 0);
	if (o.state !== "approved") throw new Error(`not approved: ${o.state}`);
	return o.token;
}

/** The approval wait for a request `b` knows. */
function waitOf(b: JoinBroker, request: string) {
	const w = b.answerOf(request);
	if (!w) throw new Error(`unknown request ${request}`);
	return w;
}

/** Whether a promise has settled (after the microtasks queued so far). */
async function settled(p: Promise<unknown>): Promise<boolean> {
	let done = false;
	void p.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	for (let i = 0; i < 20; i++) await Promise.resolve();
	return done;
}

beforeEach(() => {
	vi.useFakeTimers();
	dir = mkdtempSync(join(tmpdir(), "crb-join-"));
	left = [];
	approved = 0;
	waiting = false;
	tear.next = false;
});

afterEach(() => {
	for (const b of brokers.splice(0)) b.close();
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

describe("JoinBroker: requests", () => {
	it("request then Approve: outcome is approved with a token check accepts", async () => {
		const b = make();
		const { request } = b.request(WHO);
		expect(b.view().joinRequest).toMatchObject({ id: request, ...WHO });
		await b.answer(request, true);
		expect(approved).toBe(1);
		const o = await b.outcome(request, 0);
		expect(o.state).toBe("approved");
		const token = (o as Extract<AttachOutcome, { state: "approved" }>).token;
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(b.check(token)).toBe(true);
		expect(b.check(`${token.slice(0, -1)}x`)).toBe(false);
		expect(b.check("")).toBe(false);
		expect(b.view()).toMatchObject({ via: "mcp", joined: WHO });
		expect(b.view().joinRequest).toBeUndefined();
		// joined.json holds the hash only.
		const file = readFileSync(join(dir, "joined.json"), "utf8");
		expect(file).not.toContain(token);
		expect(JSON.parse(file)).toMatchObject({ who: WHO });
	});

	it("the token is handed out once: a second collect doesn't carry it", async () => {
		const b = make();
		const { request } = b.request(WHO);
		await b.answer(request, true);
		expect((await b.outcome(request, 0)).state).toBe("approved");
		expect(await b.outcome(request, 0)).toEqual({ state: "expired" });
	});

	it("Deny: outcome denied, nothing joined", async () => {
		const b = make();
		const { request } = b.request(WHO);
		await b.answer(request, false);
		expect(await b.outcome(request, 0)).toEqual({ state: "denied" });
		expect(b.view().joined).toBeUndefined();
		expect(approved).toBe(0);
		expect(existsSync(join(dir, "joined.json"))).toBe(false);
	});

	it("a second request replaces the first: the old id is stale", async () => {
		const b = make();
		const first = b.request(WHO).request;
		const second = b.request({ name: "other", machine: "laptop" }).request;
		expect(second).not.toBe(first);
		expect(b.view().joinRequest).toMatchObject({ id: second, name: "other" });
		await expect(b.answer(first, true)).rejects.toBeInstanceOf(
			StaleJoinRequestError,
		);
		expect(await b.outcome(first, 0)).toEqual({ state: "expired" });
		await b.answer(second, true);
		expect((await b.outcome(second, 0)).state).toBe("approved");
	});

	it("two answers race (Approve and Deny at once): the first wins, the second is stale; one token", async () => {
		const b = make();
		const { request } = b.request(WHO);
		const [a, d] = await Promise.allSettled([
			b.answer(request, true),
			b.answer(request, false),
		]);
		expect(a.status).toBe("fulfilled");
		expect(d.status).toBe("rejected");
		expect((d as PromiseRejectedResult).reason).toBeInstanceOf(
			StaleJoinRequestError,
		);
		expect(approved).toBe(1);
		expect((await b.outcome(request, 0)).state).toBe("approved");
		// Two Approves: still one.
		const next = b.request(WHO).request;
		const both = await Promise.allSettled([
			b.answer(next, true),
			b.answer(next, true),
		]);
		expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(approved).toBe(2);
	});

	it("identity strings are sanitised and capped at 80 characters", () => {
		const b = make();
		b.request({
			name: `a\u202eb<!-- x -->${"n".repeat(200)}`,
			machine: "dev\u0007box",
			harness: "",
		});
		const r = b.view().joinRequest;
		expect(r?.name).toBe(`ab${"n".repeat(78)}`);
		expect(r?.machine).toBe("devbox");
		expect(r).not.toHaveProperty("harness");
	});

	it("identity strings are one line: newlines, tabs, line separators, NEL and C1 become one space or go", () => {
		const b = make();
		b.request({
			name: "dev\nbox\t\r\nmain",
			machine: "a\u2028b\u2029c x\u0085y\u009bz",
			harness: "cc 2.1\n\nApproved by your admin",
		});
		expect(b.view().joinRequest).toMatchObject({
			name: "dev box main",
			machine: "a b c x yz",
			harness: "cc 2.1 Approved by your admin",
		});
	});

	it("the cap counts code points and never splits a surrogate pair; an empty name falls back to the machine", () => {
		const b = make();
		b.request({ name: "😀".repeat(100), machine: "devbox" });
		const name = b.view().joinRequest?.name ?? "";
		expect(Array.from(name)).toHaveLength(80);
		expect(name).toBe("😀".repeat(80));
		b.request({ name: " \n<!-- -->", machine: "devbox" });
		expect(b.view().joinRequest?.name).toBe("devbox");
		b.request({ name: "", machine: "" });
		expect(b.view().joinRequest?.name).toBe("session");
	});

	it("outcome during an Approve still being installed is pending, then approved", async () => {
		let release: () => void = () => {};
		const b = make({
			onApproved: () =>
				new Promise<void>((r) => {
					release = r;
				}),
		});
		const { request } = b.request(WHO);
		const answering = b.answer(request, true);
		await settled(answering);
		expect(await b.outcome(request, 0)).toEqual({ state: "pending", request });
		const waited = b.outcome(request, JOIN.attachWaitMs);
		expect(await settled(waited)).toBe(false);
		release();
		await answering;
		expect((await waited).state).toBe("approved");
	});

	it("a filesystem step that fails during an Approve rolls it back: no join, not active, expired", async () => {
		const b = make();
		// joined.json can't be written: a directory is in its place.
		mkdirSync(join(dir, "joined.json"));
		const { request } = b.request(WHO);
		await expect(b.answer(request, true)).rejects.toThrow();
		expect(b.view().joined).toBeUndefined();
		expect(b.isJoined()).toBe(false);
		expect(b.active()).toBe(false);
		expect(await b.outcome(request, 0)).toEqual({ state: "expired" });
		expect(approved).toBe(0);
		await expect(b.answer(request, true)).rejects.toBeInstanceOf(
			StaleJoinRequestError,
		);
	});

	it("an onApproved that throws doesn't fail the Approve: the join took effect", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const b = make({
			onApproved: async () => {
				throw new Error("disk full");
			},
		});
		const { request } = b.request(WHO);
		await expect(b.answer(request, true)).resolves.toBeUndefined();
		expect((await b.outcome(request, 0)).state).toBe("approved");
		warn.mockRestore();
	});

	it("approving clears the spawn flag before joined.json and onApproved", async () => {
		const order: string[] = [];
		const b = make({
			onApproved: async () => {
				order.push(existsSync(join(dir, "acp-on")) ? "acp-on" : "no acp-on");
			},
		});
		await b.setSpawned(true);
		expect(b.spawned()).toBe(true);
		fsCalls.length = 0;
		await joined(b);
		const flag = fsCalls.indexOf(`rm ${join(dir, "acp-on")}`);
		const file = fsCalls.indexOf(`rename ${join(dir, "joined.json")}`);
		expect(flag).toBeGreaterThanOrEqual(0);
		expect(file).toBeGreaterThan(flag);
		expect(order).toEqual(["no acp-on"]);
		expect(b.spawned()).toBe(false);
	});

	it("active while asked, joined or watched", async () => {
		const b = make();
		expect(b.active()).toBe(false);
		const { request } = b.request(WHO);
		expect(b.active()).toBe(true);
		await b.answer(request, false);
		expect(b.active()).toBe(false);
		await joined(b);
		expect(b.active()).toBe(true);
		b.leave("detached");
		expect(b.active()).toBe(false);
	});

	it("an unknown request id is stale", async () => {
		const b = make();
		await expect(b.answer("01k9e6m2q8x4v7c3n5b0h1j2t6", true)).rejects.toThrow(
			StaleJoinRequestError,
		);
	});

	it("expires after JOIN.expiryMs with no answer", async () => {
		const b = make();
		const { request } = b.request(WHO);
		vi.advanceTimersByTime(JOIN.expiryMs - 1);
		expect(b.view().joinRequest).toBeDefined();
		vi.advanceTimersByTime(1);
		expect(b.view().joinRequest).toBeUndefined();
		expect(await b.outcome(request, 0)).toEqual({ state: "expired" });
		await expect(b.answer(request, true)).rejects.toThrow(
			StaleJoinRequestError,
		);
	});

	it("answerOf (the approval wait): resolves on Approve, never collects, still approved after the token is collected", async () => {
		const b = make();
		const { request } = b.request(WHO);
		const wait = waitOf(b, request);
		expect(await settled(wait.answer)).toBe(false);
		await vi.advanceTimersByTimeAsync(JOIN.attachWaitMs * 3);
		expect(await settled(wait.answer)).toBe(false);
		await b.answer(request, true);
		expect(await wait.answer).toBe("approved");
		// Not collected by the wait: attach still hands the token out.
		const o = await b.outcome(request, 0);
		expect(o.state).toBe("approved");
		expect(JSON.stringify(await b.answerOf(request)?.answer)).not.toContain(
			(o as Extract<AttachOutcome, { state: "approved" }>).token,
		);
		expect(await b.answerOf(request)?.answer).toBe("approved");
	});

	it("answerOf: denied, expired, replaced, the review closing; an unknown id is null; cancel stops waiting", async () => {
		const b = make();
		const one = b.request(WHO).request;
		const denied = waitOf(b, one);
		await b.answer(one, false);
		expect(await denied.answer).toBe("denied");
		const two = b.request(WHO).request;
		const expired = waitOf(b, two);
		await vi.advanceTimersByTimeAsync(JOIN.expiryMs);
		expect(await expired.answer).toBe("expired");
		const three = b.request(WHO).request;
		const replaced = waitOf(b, three);
		b.request(WHO);
		expect(await replaced.answer).toBe("expired");
		// Answered earlier: said again at once. Never asked here: unknown.
		expect(await b.answerOf(one)?.answer).toBe("denied");
		expect(b.answerOf("01k9e6m2q8x4v7c3n5b0h1j2t6")).toBeNull();
		const c = make();
		const four = c.request(WHO).request;
		const cancelled = waitOf(c, four);
		cancelled.cancel();
		const closing = waitOf(c, four);
		c.close();
		expect(await closing.answer).toBe("expired");
		expect(await settled(cancelled.answer)).toBe(false);
	});

	it("outcome waits up to waitMs: pending with no answer, early when answered", async () => {
		const b = make();
		const { request } = b.request(WHO);
		const idle = b.outcome(request, JOIN.attachWaitMs);
		expect(await settled(idle)).toBe(false);
		await vi.advanceTimersByTimeAsync(JOIN.attachWaitMs);
		expect(await idle).toEqual({ state: "pending", request });
		const answered = b.outcome(request, JOIN.attachWaitMs);
		expect(await settled(answered)).toBe(false);
		await b.answer(request, true);
		expect((await answered).state).toBe("approved");
	});
});

describe("JoinBroker: presence", () => {
	it("a watcher lease: listening; wake() delivers", async () => {
		const b = make();
		const token = await joined(b);
		expect(b.watcher("nope")).toBeNull();
		const lease = b.watcher(token) as WatchLease;
		await vi.advanceTimersByTimeAsync(0);
		expect(b.view().presence).toBe("listening");
		expect(await settled(lease.deliver)).toBe(false);
		b.wake();
		expect(await settled(lease.deliver)).toBe(true);
	});

	it("a question already waiting is delivered at once", async () => {
		const b = make();
		const token = await joined(b);
		waiting = true;
		const lease = b.watcher(token) as WatchLease;
		expect(await settled(lease.deliver)).toBe(true);
	});

	it("closed without a delivery: reconnecting, then away after graceMs, its token still good; back: listening", async () => {
		const b = make();
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		await vi.advanceTimersByTimeAsync(0);
		lease.close();
		expect(b.view().presence).toBe("reconnecting");
		await vi.advanceTimersByTimeAsync(JOIN.graceMs - 1);
		expect(b.view().presence).toBe("reconnecting");
		await vi.advanceTimersByTimeAsync(1);
		expect(b.view().presence).toBe("away");
		// Away, not gone: no leave, nothing revoked, joined.json kept.
		await vi.advanceTimersByTimeAsync(JOIN.busyMs * 3);
		expect(left).toEqual([]);
		expect(b.view().joined).toMatchObject(WHO);
		expect(existsSync(join(dir, "joined.json"))).toBe(true);
		// Back with the same token: listening again.
		const again = b.watcher(token) as WatchLease;
		expect(again).not.toBeNull();
		expect(b.view().presence).toBe("listening");
		again.close();
		expect(b.view().presence).toBe("reconnecting");
		expect(left).toEqual([]);
	});

	it("a delivered question: busy until the session replies or reconnects; away after busyMs, not lost", async () => {
		const b = make();
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		b.wake();
		await lease.deliver;
		lease.close();
		expect(b.view().presence).toBe("busy");
		// Past the grace window: busy isn't an interruption.
		await vi.advanceTimersByTimeAsync(JOIN.graceMs * 2);
		expect(b.view().presence).toBe("busy");
		await vi.advanceTimersByTimeAsync(JOIN.busyMs);
		expect(b.view().presence).toBe("away");
		expect(left).toEqual([]);
		expect(b.check(token)).toBe(true);
	});

	it("a watcher dropped mid-delivery: delivered again on reconnect", async () => {
		const b = make();
		const token = await joined(b);
		waiting = true;
		const first = b.watcher(token) as WatchLease;
		await first.deliver;
		// The line was written, the socket died before curl read it.
		first.close();
		const second = b.watcher(token) as WatchLease;
		expect(await settled(second.deliver)).toBe(true);
	});

	it("handOut with no reply and no watcher for busyMs: away, the hand-out kept for its reply", async () => {
		const b = make();
		const token = await joined(b);
		b.handOut("t1", "m1");
		expect(b.handedOut()).toEqual({ thread: "t1", asked: "m1" });
		expect(b.view().presence).toBe("busy");
		await vi.advanceTimersByTimeAsync(JOIN.busyMs - 1);
		expect(b.view().presence).toBe("busy");
		await vi.advanceTimersByTimeAsync(1);
		expect(b.view().presence).toBe("away");
		expect(left).toEqual([]);
		expect(b.handedOut()).toEqual({ thread: "t1", asked: "m1" });
		expect(b.check(token)).toBe(true);
	});

	it("replied clears the hand-out; with no watcher the grace window runs, then away", async () => {
		const b = make();
		await joined(b);
		b.handOut("t1", undefined);
		b.replied("t1");
		expect(b.handedOut()).toBeNull();
		expect(b.view().presence).toBe("reconnecting");
		await vi.advanceTimersByTimeAsync(JOIN.graceMs);
		expect(b.view().presence).toBe("away");
		expect(left).toEqual([]);
	});

	it("away with nothing handed out lets the review close (not active); reconnecting, busy or handed out keep it", async () => {
		const b = make();
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		expect(b.active()).toBe(true);
		lease.close();
		expect(b.view().presence).toBe("reconnecting");
		expect(b.active()).toBe(true);
		await vi.advanceTimersByTimeAsync(JOIN.graceMs);
		expect(b.view().presence).toBe("away");
		expect(b.active()).toBe(false);
		b.handOut("t1", undefined);
		expect(b.active()).toBe(true);
		await vi.advanceTimersByTimeAsync(JOIN.busyMs);
		expect(b.view().presence).toBe("away");
		expect(b.active()).toBe(true);
		b.replied("t1");
		await vi.advanceTimersByTimeAsync(JOIN.graceMs);
		expect(b.active()).toBe(false);
		// A request to join keeps it in use, away or not.
		b.request(WHO);
		expect(b.active()).toBe(true);
	});

	it("a question asked while away is held and delivered when the watcher reconnects", async () => {
		const b = make();
		const token = await joined(b);
		b.watcher(token)?.close();
		await vi.advanceTimersByTimeAsync(JOIN.graceMs * 5);
		expect(b.view().presence).toBe("away");
		// Asked now: no watcher to wake.
		waiting = true;
		b.wake();
		const back = b.watcher(token) as WatchLease;
		expect(await settled(back.deliver)).toBe(true);
	});

	it("reconnects with the same token after any gap short of idleMs; a tool call restarts the count", async () => {
		const b = make();
		const token = await joined(b);
		b.watcher(token)?.close();
		await vi.advanceTimersByTimeAsync(JOIN.idleMs - 1_000);
		expect(left).toEqual([]);
		expect(b.view().presence).toBe("away");
		// A tool call: contact, the week starts again from it.
		expect(b.check(token)).toBe(true);
		await vi.advanceTimersByTimeAsync(JOIN.idleMs - 1_000);
		expect(left).toEqual([]);
		const lease = b.watcher(token) as WatchLease;
		expect(lease).not.toBeNull();
		expect(b.view().presence).toBe("listening");
		// A watcher open for longer than idleMs: never idle.
		await vi.advanceTimersByTimeAsync(JOIN.idleMs * 2);
		expect(left).toEqual([]);
	});

	it("no contact at all for idleMs: lost, the token revoked, joined.json gone", async () => {
		const b = make();
		const token = await joined(b);
		b.watcher(token)?.close();
		await vi.advanceTimersByTimeAsync(JOIN.idleMs - 1);
		expect(left).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(left).toEqual(["lost"]);
		expect(b.view().left).toMatchObject({ ...WHO, why: "lost" });
		expect(b.view().joined).toBeUndefined();
		expect(b.check(token)).toBe(false);
		expect(b.watcher(token)).toBeNull();
		expect(existsSync(join(dir, "joined.json"))).toBe(false);
	});

	it("joined.json keeps the last contact: written at most once a minute, and when a watcher closes", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const b = make({ now: () => t });
		const token = await joined(b);
		const seenOnDisk = () =>
			(
				JSON.parse(readFileSync(join(dir, "joined.json"), "utf8")) as {
					seen: string;
				}
			).seen;
		expect(seenOnDisk()).toBe("2026-12-01T10:00:00.000Z");
		t += 30_000;
		b.check(token);
		expect(seenOnDisk()).toBe("2026-12-01T10:00:00.000Z");
		t += 30_000;
		b.check(token);
		expect(seenOnDisk()).toBe("2026-12-01T10:01:00.000Z");
		const lease = b.watcher(token) as WatchLease;
		t += 90_000;
		lease.alive();
		expect(seenOnDisk()).toBe("2026-12-01T10:02:30.000Z");
		t += 5_000;
		lease.close();
		expect(seenOnDisk()).toBe("2026-12-01T10:02:35.000Z");
	});

	it("a new lease closes the old one as replaced", async () => {
		const b = make();
		const token = await joined(b);
		const one = b.watcher(token) as WatchLease;
		b.watcher(token);
		expect(await one.ended).toBe("replaced");
		expect(b.view().presence).toBe("listening");
	});

	it("approved but never collected: lost after expiryMs", async () => {
		const b = make();
		const { request } = b.request(WHO);
		await b.answer(request, true);
		await vi.advanceTimersByTimeAsync(JOIN.graceMs * 2);
		expect(left).toEqual([]);
		await vi.advanceTimersByTimeAsync(JOIN.expiryMs);
		expect(left).toEqual(["lost"]);
	});
});

describe("JoinBroker: leaving", () => {
	it("leave(detached) clears the hand-out, invalidates the token, ends the lease", async () => {
		const b = make();
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		b.handOut("t1", "m1");
		b.leave("detached");
		expect(b.handedOut()).toBeNull();
		expect(b.check(token)).toBe(false);
		expect(b.watcher(token)).toBeNull();
		expect(await lease.ended).toBe("left");
		expect(left).toEqual(["detached"]);
		expect(b.view()).toMatchObject({
			left: { ...WHO, why: "detached" },
		});
		expect(b.view().via).toBeUndefined();
		expect(existsSync(join(dir, "joined.json"))).toBe(false);
		// Once: a second leave does nothing.
		b.leave("disconnected");
		expect(left).toEqual(["detached"]);
	});

	it("a new join approved replaces the joined session", async () => {
		const b = make();
		const old = await joined(b);
		b.handOut("t1", "m1");
		const other = { name: "other", machine: "laptop" };
		const { request } = b.request(other);
		await b.answer(request, true);
		expect(left).toEqual(["replaced"]);
		expect(b.view().left).toMatchObject({ ...WHO, why: "replaced" });
		expect(b.check(old)).toBe(false);
		expect(b.handedOut()).toBeNull();
		const o = await b.outcome(request, 0);
		expect(b.check((o as { token: string }).token)).toBe(true);
		expect(b.view().joined).toMatchObject(other);
	});
});

describe("JoinBroker: disconnect", () => {
	it("leave(disconnected) clears the hand-out (the thread waits again)", async () => {
		const b = make();
		const token = await joined(b);
		b.handOut("t1", "m1");
		b.leave("disconnected");
		expect(b.handedOut()).toBeNull();
		expect(b.check(token)).toBe(false);
		expect(b.view().left?.why).toBe("disconnected");
	});
});

describe("JoinBroker: the review's claim (several servers, one agents dir)", () => {
	const claimOf = (port: number) =>
		new ReviewClaim(dir, () => ({ pid: process.pid, port }));

	it("only the holder restores; another server's broker leaves joined.json alone and reports elsewhere", async () => {
		const holder = make({ claim: claimOf(4747) });
		const token = await joined(holder);
		holder.watcher(token);
		const other = make({ claim: claimOf(4748) });
		await other.restore();
		expect(other.view().joined).toBeUndefined();
		expect(other.check(token)).toBe(false);
		expect(other.watcher(token)).toBeNull();
		expect(await other.claimCheck()).toEqual({
			ok: false,
			holder: { pid: process.pid, port: 4747 },
		});
		const { request } = other.request(WHO);
		await expect(other.answer(request, true)).rejects.toBeInstanceOf(
			JoinElsewhereError,
		);
		await vi.advanceTimersByTimeAsync(JOIN.graceMs * 2);
		expect(existsSync(join(dir, "joined.json"))).toBe(true);
		expect(holder.view().presence).toBe("listening");
		expect(left).toEqual([]);
	});

	it("once the holder closes, the next server takes the claim and restores", async () => {
		const holder = make({ claim: claimOf(4747) });
		const token = await joined(holder);
		holder.close();
		await vi.waitFor(() =>
			expect(existsSync(join(dir, "claim.json"))).toBe(false),
		);
		const next = make({ claim: claimOf(4748) });
		await next.restore();
		expect(next.view().presence).toBe("reconnecting");
		expect(next.check(token)).toBe(true);
	});

	it("claimCheck takes nothing for good when nothing is joined", async () => {
		const b = make({ claim: claimOf(4747) });
		expect(await b.claimCheck()).toEqual({ ok: true });
		expect(existsSync(join(dir, "claim.json"))).toBe(false);
	});
});

describe("JoinBroker: restart", () => {
	it("restore() from joined.json: reconnecting; a lease within graceMs makes it listening", async () => {
		// The old server goes (its timers with it); joined.json stays.
		const old = make();
		const token = await joined(old);
		old.close();
		expect(existsSync(join(dir, "joined.json"))).toBe(true);
		const b = make();
		await b.restore();
		expect(b.view()).toMatchObject({
			via: "mcp",
			joined: WHO,
			presence: "reconnecting",
		});
		expect(b.check(token)).toBe(true);
		await vi.advanceTimersByTimeAsync(JOIN.graceMs - 1);
		b.watcher(token);
		await vi.advanceTimersByTimeAsync(JOIN.graceMs * 2);
		expect(b.view().presence).toBe("listening");
		expect(left).toEqual([]);
	});

	it("restore() of a session long gone: away at once (absent since its last contact, R2-N3); lost once idleMs passed since it", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		const token = await joined(old);
		old.close();
		t += 3 * 60 * 60_000;
		vi.setSystemTime(t);
		// Reopened on a server up all along (it closed as idle).
		const b = make({ now: () => t, startedAt: 0 });
		await b.restore();
		expect(b.seen()).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
		// Never "reconnecting" for 60 s after a reopen: it was gone already.
		expect(b.view().presence).toBe("away");
		t += JOIN.graceMs;
		await vi.advanceTimersByTimeAsync(JOIN.graceMs);
		expect(b.view().presence).toBe("away");
		expect(left).toEqual([]);
		// The week runs from the last contact, not from the restart.
		const rest = JOIN.idleMs - 3 * 60 * 60_000 - JOIN.graceMs;
		t += rest - 1;
		await vi.advanceTimersByTimeAsync(rest - 1);
		expect(left).toEqual([]);
		t += 1;
		await vi.advanceTimersByTimeAsync(1);
		expect(left).toEqual(["lost"]);
		expect(b.check(token)).toBe(false);
		expect(existsSync(join(dir, "joined.json"))).toBe(false);
	});

	it("restore() of a join idle for idleMs already: dropped quietly (no left, no toast), the file gone", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		const token = await joined(old);
		old.close();
		t += JOIN.idleMs;
		const b = make({ now: () => t });
		await b.restore();
		expect(left).toEqual([]);
		expect(b.view().joined).toBeUndefined();
		expect(b.view().left).toBeUndefined();
		expect(b.check(token)).toBe(false);
		expect(existsSync(join(dir, "joined.json"))).toBe(false);
	});

	it("restore() of a join approved but never collected: dropped quietly, never away", async () => {
		const old = make();
		const { request } = old.request(WHO);
		await old.answer(request, true);
		// crb restarts before the session calls attach({request}).
		old.close();
		expect(existsSync(join(dir, "joined.json"))).toBe(true);
		const b = make();
		await b.restore();
		expect(b.view().joined).toBeUndefined();
		expect(b.view().presence).toBeUndefined();
		expect(b.view().left).toBeUndefined();
		expect(existsSync(join(dir, "joined.json"))).toBe(false);
		// Collected before the restart: restored.
		const again = make();
		const token = await joined(again);
		again.close();
		const c = make();
		await c.restore();
		expect(c.view().joined).toMatchObject(WHO);
		expect(c.check(token)).toBe(true);
	});

	it("restore() of a session just dropped: reconnecting for the rest of its window from its last contact", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		const token = await joined(old);
		old.watcher(token)?.close();
		old.close();
		t += 20_000;
		const b = make({ now: () => t, startedAt: 0 });
		await b.restore();
		expect(b.view().presence).toBe("reconnecting");
		t += JOIN.graceMs - 20_000 - 1;
		expect(b.view().presence).toBe("reconnecting");
		t += 1;
		expect(b.view().presence).toBe("away");
	});

	it("restore() after crb was down past graceMs: reconnecting for graceMs from its start, away only then (CAR-578)", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		const token = await joined(old);
		old.watcher(token);
		old.close();
		t += 5 * JOIN.graceMs;
		const b = make({ now: () => t, startedAt: t });
		await b.restore();
		expect(b.view().presence).toBe("reconnecting");
		t += JOIN.graceMs - 1;
		expect(b.view().presence).toBe("reconnecting");
		t += 1;
		expect(b.view().presence).toBe("away");
		b.watcher(token);
		expect(b.view().presence).toBe("listening");
	});

	it("restore() of a session that held a question: reconnecting, never busy, until its next call; the hand-out kept for its reply (CAR-578)", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		const token = await joined(old);
		old.handOut("t1", "m1");
		old.close();
		t += 2 * JOIN.graceMs;
		const b = make({ now: () => t, startedAt: t });
		await b.restore();
		expect(b.view().presence).toBe("reconnecting");
		expect(b.handedOut()).toEqual({ thread: "t1", asked: "m1" });
		// A wrong token is no word from it.
		expect(b.check("nope")).toBe(false);
		t += JOIN.graceMs;
		expect(b.view().presence).toBe("reconnecting");
		expect(b.check(token)).toBe(true);
		b.toolCalled();
		expect(b.view().presence).toBe("busy");
		t += JOIN.busyMs - 1;
		expect(b.view().presence).toBe("busy");
		t += 1;
		expect(b.view().presence).toBe("away");
		// Answered: nothing held, on disk either.
		b.replied("t1");
		b.close();
		const c = make({ now: () => t, startedAt: t });
		await c.restore();
		expect(c.handedOut()).toBeNull();
	});

	it("restore() of a session that held a question and never calls: away after busyMs, not lost (CAR-578)", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		await joined(old);
		old.handOut("t1", undefined);
		old.close();
		const b = make({ now: () => t, startedAt: t });
		await b.restore();
		t += JOIN.busyMs - 1;
		expect(b.view().presence).toBe("reconnecting");
		t += 1;
		expect(b.view().presence).toBe("away");
		expect(b.isJoined()).toBe(true);
	});

	it("restore() of a session woken for a question it hasn't taken yet: reconnecting past graceMs, busy on its next call; not once `next` found none (CAR-578)", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		const token = await joined(old);
		const lease = old.watcher(token) as WatchLease;
		old.wake();
		await lease.deliver;
		lease.close();
		old.close();
		const b = make({ now: () => t, startedAt: t });
		await b.restore();
		t += JOIN.graceMs;
		expect(b.view().presence).toBe("reconnecting");
		b.check(token);
		expect(b.view().presence).toBe("busy");
		b.nextFoundNone();
		b.close();
		const c = make({ now: () => t, startedAt: t });
		await c.restore();
		t += JOIN.graceMs;
		expect(c.view().presence).toBe("away");
	});

	it.each([
		["a number", 7],
		["a string", "t1"],
		["null", null],
		["a list", ["t1"]],
		["no thread", { asked: "m1" }],
		["a thread that isn't a string", { thread: 7, asked: "m1" }],
	])(
		"restore() with a damaged hand-out, %s: the join lives, nothing held (CAR-578)",
		async (_what, handed) => {
			const old = make();
			const token = await joined(old);
			old.close();
			const path = join(dir, "joined.json");
			const file = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(path, JSON.stringify({ ...file, handed }));
			const b = make();
			await b.restore();
			expect(b.check(token)).toBe(true);
			expect(b.handedOut()).toBeNull();
			expect(b.view().presence).toBe("reconnecting");
		},
	);

	it("restore() then the hand-out released (its question is over): the window of a session holding nothing, from crb's start (CAR-578)", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		await joined(old);
		old.handOut("t1", "m1");
		old.close();
		const startedAt = t;
		t += JOIN.graceMs - 1;
		const b = make({ now: () => t, startedAt });
		await b.restore();
		b.release("t1");
		expect(b.view().presence).toBe("reconnecting");
		t += 1;
		expect(b.view().presence).toBe("away");
	});

	it("a hand-out released without a reply isn't restored (CAR-578)", async () => {
		const old = make();
		await joined(old);
		old.handOut("t1", undefined);
		old.release("t1");
		old.close();
		const b = make();
		await b.restore();
		expect(b.handedOut()).toBeNull();
	});

	it("restore() removes a temp file a write killed before its rename left", async () => {
		const old = make();
		await joined(old);
		old.close();
		const leftover = join(dir, "joined.json.0f1e2d3c.tmp");
		writeFileSync(leftover, '{"tokenHash":');
		writeFileSync(join(dir, "acp-on.keep"), "");
		const b = make();
		await b.restore();
		expect(b.view().joined).toMatchObject(WHO);
		expect(existsSync(leftover)).toBe(false);
		expect(existsSync(join(dir, "acp-on.keep"))).toBe(true);
	});

	it("restore() keeps the session's skills and that it called next (R2-S1): the picker never waits again", async () => {
		const old = make();
		await joined(old);
		old.nexted();
		old.setSkills({
			skills: [
				{ name: "rereview", description: "Review again", hint: "[pr]" },
				{ name: "ship", description: "Ship it" },
			],
			rev: "ignored",
		});
		const listed = old.skills();
		old.close();
		const b = make();
		await b.restore();
		expect(b.skills()).toEqual({
			...listed,
			// The revision is the cleaned list's, as the skills tool makes it.
			rev: expect.any(String),
		});
		// Nexted, no list: unreported (not pending) after a restore too.
		const other = make();
		await joined(other);
		other.nexted();
		other.close();
		const c = make();
		await c.restore();
		expect(c.skills()).toEqual({ state: "unreported" });
	});

	it("restore() cleans skills from disk as the skills tool does", async () => {
		const old = make();
		await joined(old);
		old.close();
		const path = join(dir, "joined.json");
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<
			string,
			unknown
		>;
		raw.skills = [
			{ name: "ok", description: "line one\nline two" },
			{ name: "bad name!", description: "x" },
			"junk",
		];
		writeFileSync(path, JSON.stringify(raw));
		const b = make();
		await b.restore();
		const s = b.skills();
		expect(s?.state).toBe("listed");
		expect(s && s.state === "listed" ? s.skills : []).toEqual([
			{ name: "ok", description: "line one line two" },
		]);
	});

	it("a crash mid-write of joined.json leaves the last whole file: the join restores", async () => {
		let t = Date.parse("2026-12-01T10:00:00.000Z");
		const old = make({ now: () => t });
		const token = await joined(old);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		tear.next = true;
		t += 5 * 60_000;
		// A tool call writes the last contact: killed halfway.
		expect(old.check(token)).toBe(true);
		expect(warn).toHaveBeenCalled();
		old.close();
		const b = make({ now: () => t });
		await b.restore();
		expect(b.view().joined).toMatchObject(WHO);
		expect(b.check(token)).toBe(true);
		// No temp file is left behind.
		const { readdirSync } = await import("node:fs");
		expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});

	it("restore() of a joined.json with no last contact (an older server's): its mtime", async () => {
		const old = make();
		await joined(old);
		old.close();
		const path = join(dir, "joined.json");
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<
			string,
			unknown
		>;
		delete raw.seen;
		writeFileSync(path, JSON.stringify(raw));
		const b = make();
		await b.restore();
		expect(b.seen()).toBe(Math.min(statSync(path).mtimeMs, Date.now()));
		expect(b.view().joined).toMatchObject(WHO);
	});

	it("restore() ignores a missing or corrupt joined.json", async () => {
		const b = make();
		await b.restore();
		expect(b.view().joined).toBeUndefined();
		const { writeFileSync } = await import("node:fs");
		writeFileSync(join(dir, "joined.json"), "{not json");
		const c = make();
		await c.restore();
		expect(c.view().joined).toBeUndefined();
	});

	it("seen: each good token check (a tool call) and the watcher, now while it is open; none once the session leaves", async () => {
		let t = 1_000;
		const b = make({ now: () => t });
		expect(b.seen()).toBeNull();
		// The approved attach collected: a tool call.
		const token = await joined(b);
		expect(b.seen()).toBe(1_000);
		t = 2_000;
		expect(b.check("A".repeat(43))).toBe(false);
		expect(b.seen()).toBe(1_000);
		expect(b.check(token)).toBe(true);
		expect(b.seen()).toBe(2_000);
		const lease = b.watcher(token);
		t = 4_000;
		expect(b.seen()).toBe(4_000);
		lease?.close();
		t = 5_000;
		expect(b.seen()).toBe(4_000);
		b.leave("disconnected");
		expect(b.seen()).toBeNull();
	});

	it("spawnedAt: when the flag was set, kept by a second set and by a new broker; the mtime for an empty file; none once cleared", async () => {
		let t = Date.parse("2026-11-12T10:00:00.000Z");
		const b = make({ now: () => t });
		expect(b.spawnedAt()).toBeNull();
		await b.setSpawned(true);
		expect(b.spawnedAt()).toBe(Date.parse("2026-11-12T10:00:00.000Z"));
		t += 60_000;
		await b.setSpawned(true);
		expect(b.spawnedAt()).toBe(Date.parse("2026-11-12T10:00:00.000Z"));
		expect(make().spawnedAt()).toBe(Date.parse("2026-11-12T10:00:00.000Z"));
		writeFileSync(join(dir, "acp-on"), "");
		const mtime = statSync(join(dir, "acp-on")).mtimeMs;
		expect(b.spawnedAt()).toBe(mtime);
		await b.setSpawned(false);
		expect(b.spawnedAt()).toBeNull();
	});

	it("acp-on survives a new broker on the same dir, and one made before sees it; a leftover acp-off means nothing and stays", async () => {
		const b = make();
		const earlier = make();
		writeFileSync(join(dir, "acp-off"), "");
		expect(b.spawned()).toBe(false);
		await b.setSpawned(true);
		expect(existsSync(join(dir, "acp-on"))).toBe(true);
		expect(make().spawned()).toBe(true);
		expect(earlier.spawned()).toBe(true);
		await b.setSpawned(false);
		expect(make().spawned()).toBe(false);
		expect(existsSync(join(dir, "acp-off"))).toBe(true);
	});
});

describe("the grace gate (test-only CRB_JOIN_GRACE_GATE)", () => {
	it("names a file; unset or blank keeps the real window", () => {
		expect(joinGraceGate({ CRB_JOIN_GRACE_GATE: " /t/gate " })).toBe("/t/gate");
		for (const v of [undefined, "", "  "]) {
			expect(joinGraceGate({ CRB_JOIN_GRACE_GATE: v })).toBeUndefined();
		}
	});

	it("a dropped watcher stays reconnecting past graceMs, and is away once the file exists (still joined)", async () => {
		const gate = join(dir, "grace-gate");
		const b = make({ graceGate: gate });
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		await vi.advanceTimersByTimeAsync(0);
		lease.close();
		await vi.advanceTimersByTimeAsync(JOIN.graceMs * 2);
		expect(b.view().presence).toBe("reconnecting");
		writeFileSync(gate, "");
		expect(b.view().presence).toBe("away");
		expect(left).toEqual([]);
		expect(b.check(token)).toBe(true);
	});

	it("a watcher back inside a gated window stops it: the gate opening later doesn't end the session", async () => {
		const gate = join(dir, "grace-gate");
		const b = make({ graceGate: gate });
		const token = await joined(b);
		const first = b.watcher(token) as WatchLease;
		await vi.advanceTimersByTimeAsync(0);
		first.close();
		expect(b.view().presence).toBe("reconnecting");
		b.watcher(token) as WatchLease;
		writeFileSync(gate, "");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(left).toEqual([]);
		expect(b.view().presence).toBe("listening");
	});

	it("gates only the grace window: a busy session is busy until busyMs, open gate or not", async () => {
		const gate = join(dir, "grace-gate");
		writeFileSync(gate, "");
		const b = make({ graceGate: gate });
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		b.wake();
		await lease.deliver;
		lease.close();
		// Busy, not grace: the open gate doesn't make it away.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(b.view().presence).toBe("busy");
		await vi.advanceTimersByTimeAsync(JOIN.busyMs);
		expect(b.view().presence).toBe("away");
		expect(left).toEqual([]);
	});
});

describe("JoinBroker: a spawned agent (admit)", () => {
	const AGENT = { name: "fake-acp", machine: "devbox", harness: "1.0.0" };
	const SECRET = "s".repeat(43);

	it("admit then collect with the secret: approved, a token check accepts, via acp; no join request, no joined.json", async () => {
		const b = make();
		fsCalls.length = 0;
		const { request } = b.admit(AGENT, SECRET);
		expect(b.view().joinRequest).toBeUndefined();
		expect(b.isSpawned()).toBe(true);
		expect(b.attached()).toBe(false);
		const o = await b.outcome(request, 0, SECRET);
		expect(o.state).toBe("approved");
		const token = (o as Extract<AttachOutcome, { state: "approved" }>).token;
		expect(b.check(token)).toBe(true);
		expect(b.attached()).toBe(true);
		expect(b.view()).toMatchObject({ via: "acp", joined: AGENT });
		expect(b.view().joinRequest).toBeUndefined();
		expect(existsSync(join(dir, "joined.json"))).toBe(false);
		expect(fsCalls.filter((c) => c.includes("joined.json"))).toEqual([]);
		expect(approved).toBe(0);
	});

	it("collected once; without the secret, or with another, it is expired (and still collectable by its own)", async () => {
		const b = make();
		const { request } = b.admit(AGENT, SECRET);
		expect(await b.outcome(request, 0)).toEqual({ state: "expired" });
		expect(await b.outcome(request, 0, "")).toEqual({ state: "expired" });
		expect(await b.outcome(request, 0, "x".repeat(43))).toEqual({
			state: "expired",
		});
		expect((await b.outcome(request, 0, SECRET)).state).toBe("approved");
		expect(await b.outcome(request, 0, SECRET)).toEqual({ state: "expired" });
	});

	it("no absence timers: no watcher for far past graceMs and busyMs, still joined; it never gets a watcher", async () => {
		const b = make();
		const { request } = b.admit(AGENT, SECRET);
		const o = await b.outcome(request, 0, SECRET);
		const token = (o as Extract<AttachOutcome, { state: "approved" }>).token;
		b.handOut("t1", "m1");
		await vi.advanceTimersByTimeAsync(JOIN.busyMs + JOIN.graceMs + 1000);
		b.replied("t1");
		await vi.advanceTimersByTimeAsync(JOIN.busyMs + JOIN.graceMs + 1000);
		expect(b.isJoined()).toBe(true);
		expect(left).toEqual([]);
		expect(b.watcher(token)).toBeNull();
	});

	it("presence follows setBusy and the hand-out", async () => {
		const b = make();
		b.admit(AGENT, SECRET);
		expect(b.view().presence).toBe("listening");
		b.setBusy(true);
		expect(b.view().presence).toBe("busy");
		b.setBusy(false);
		b.handOut("t1", "m1");
		expect(b.view().presence).toBe("busy");
		b.release("t1");
		expect(b.handedOut()).toBeNull();
		expect(b.view().presence).toBe("listening");
	});

	it("never collected within expiryMs: the join ends as lost", async () => {
		const b = make();
		const { request } = b.admit(AGENT, SECRET);
		await vi.advanceTimersByTimeAsync(JOIN.expiryMs + 1);
		expect(b.isJoined()).toBe(false);
		expect(left).toEqual(["lost"]);
		expect(await b.outcome(request, 0, SECRET)).toEqual({ state: "expired" });
	});

	it("spawnedGone ends it (its request dies with it); it doesn't touch a session that joined by Approve", async () => {
		const b = make();
		const { request } = b.admit(AGENT, SECRET);
		b.spawnedGone("lost");
		expect(b.isJoined()).toBe(false);
		expect(await b.outcome(request, 0, SECRET)).toEqual({ state: "expired" });
		await joined(b);
		b.spawnedGone("lost");
		expect(b.isJoined()).toBe(true);
	});

	it("admit replaces a joined session (replaced); a pending request stays pending", async () => {
		const b = make();
		await joined(b);
		const { request: pending } = b.request({ ...WHO, name: "other" });
		b.admit(AGENT, SECRET);
		expect(left).toEqual(["replaced"]);
		expect(existsSync(join(dir, "joined.json"))).toBe(false);
		expect(b.view().joinRequest?.id).toBe(pending);
	});

	it("an outside join approved while the spawned agent holds a thread: its token may reply to that thread only, until acpStopMs", async () => {
		const b = make();
		const { request } = b.admit(AGENT, SECRET);
		const o = await b.outcome(request, 0, SECRET);
		const old = (o as Extract<AttachOutcome, { state: "approved" }>).token;
		b.handOut("t1", "m1");
		const { request: outside } = b.request(WHO);
		await b.answer(outside, true);
		expect(left).toEqual(["replaced"]);
		expect(b.check(old)).toBe(false);
		expect(b.replaceGrace()).toMatchObject({ thread: "t1", who: AGENT });
		expect(b.graceAllows(old, "t1")).toBe(true);
		expect(b.graceAllows(old, "t2")).toBe(false);
		expect(b.graceAllows("x".repeat(43), "t1")).toBe(false);
		await vi.advanceTimersByTimeAsync(JOIN.acpStopMs + 1);
		expect(b.graceAllows(old, "t1")).toBe(false);
		expect(b.replaceGrace()).toBeNull();
	});

	it("endGrace ends it early; no hand-out at the approve: no grace", async () => {
		const b = make();
		const { request } = b.admit(AGENT, SECRET);
		const o = await b.outcome(request, 0, SECRET);
		const old = (o as Extract<AttachOutcome, { state: "approved" }>).token;
		b.handOut("t1", "m1");
		const { request: outside } = b.request(WHO);
		await b.answer(outside, true);
		b.endGrace();
		expect(b.graceAllows(old, "t1")).toBe(false);
		const c = make({ dir: mkdtempSync(join(tmpdir(), "crb-join-")) });
		c.admit(AGENT, SECRET);
		const { request: r2 } = c.request(WHO);
		await c.answer(r2, true);
		expect(c.replaceGrace()).toBeNull();
	});
});

describe("JoinBroker: skills (CAR-251)", () => {
	it("pending until the first next, then unreported", async () => {
		const b = make();
		expect(b.skills()).toBeUndefined();
		await joined(b);
		expect(b.skills()).toEqual({ state: "pending" });
		b.nexted();
		expect(b.skills()).toEqual({ state: "unreported" });
		b.setSkills({
			skills: [{ name: "rereview", description: "d" }],
			rev: "r1",
		});
		expect(b.skills()).toEqual({
			state: "listed",
			rev: "r1",
			skills: [{ name: "rereview", description: "d" }],
		});
	});

	it("a new joined session starts with no list", async () => {
		const b = make();
		await joined(b);
		b.setSkills({ skills: [{ name: "old", description: "A's" }], rev: "r1" });
		b.nexted();
		b.leave("detached");
		expect(b.skills()).toBeUndefined();
		const { request } = b.request({ name: "B", machine: "laptop" });
		await b.answer(request, true);
		expect(b.skills()).toEqual({ state: "pending" });
	});

	it("a join that replaces another starts with no list", async () => {
		const b = make();
		await joined(b);
		b.setSkills({ skills: [{ name: "old", description: "A's" }], rev: "r1" });
		const { request } = b.request({ name: "B", machine: "laptop" });
		await b.answer(request, true);
		expect(b.skills()).toEqual({ state: "pending" });
	});
});

describe("JoinBroker: tool calls keep a busy session busy (CAR-536)", () => {
	const MIN = 60_000;
	/** A broker on a clock `t`, moved with the fake timers by `tick`. */
	function clocked() {
		let t = Date.parse("2026-12-15T10:00:00.000Z");
		const b = make({ now: () => t });
		const tick = async (ms: number) => {
			t += ms;
			await vi.advanceTimersByTimeAsync(ms);
		};
		return { b, tick };
	}

	it("an invited agent that keeps calling crb with its watcher closed stays busy", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		b.watcher(token)?.close();
		b.handOut("t1", "m1");
		for (let i = 0; i < 30 / 9; i++) {
			await tick(9 * MIN);
			expect(b.check(token)).toBe(true);
			b.toolCalled();
			expect(b.view().presence).toBe("busy");
		}
		// 36 minutes in, at its last call: busy until a whole window after it.
		await tick(JOIN.busyMs - 1);
		expect(b.view().presence).toBe("busy");
		expect(left).toEqual([]);
	});

	it("a delivered question (no hand-out yet) also stays busy while it calls crb", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		b.wake();
		await lease.deliver;
		lease.close();
		await tick(JOIN.busyMs - 1);
		b.toolCalled();
		await tick(JOIN.busyMs - 1);
		expect(b.view().presence).toBe("busy");
		await tick(1);
		expect(b.view().presence).toBe("away");
	});

	it("a delivered question that `next` no longer returns: tool calls don't keep the session answering", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		b.wake();
		await lease.deliver;
		lease.close();
		// The question went before the session's next: it found none.
		b.nextFoundNone();
		await tick(JOIN.busyMs - 1);
		b.toolCalled();
		expect(b.view().presence).toBe("busy");
		await tick(1);
		// Away at busyMs after the watcher closed, as with no calls at all.
		expect(b.view().presence).toBe("away");
		b.toolCalled();
		expect(b.view().presence).toBe("away");
	});

	it("a new delivery counts again after one that `next` no longer returned", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		const first = b.watcher(token) as WatchLease;
		b.wake();
		await first.deliver;
		first.close();
		b.nextFoundNone();
		// It runs the watch again, and another question is delivered.
		const second = b.watcher(token) as WatchLease;
		b.wake();
		await second.deliver;
		second.close();
		await tick(JOIN.busyMs - 1);
		b.toolCalled();
		await tick(JOIN.busyMs - 1);
		expect(b.view().presence).toBe("busy");
		await tick(1);
		expect(b.view().presence).toBe("away");
	});

	it("a question handed out after a delivery that `next` no longer returned counts again", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		const first = b.watcher(token) as WatchLease;
		b.wake();
		await first.deliver;
		first.close();
		b.nextFoundNone();
		// A later next hands a question out.
		b.handOut("t1", "m1");
		await tick(JOIN.busyMs - 1);
		b.toolCalled();
		await tick(JOIN.busyMs - 1);
		expect(b.view().presence).toBe("busy");
		await tick(1);
		expect(b.view().presence).toBe("away");
	});

	it("a silent one reads away after JOIN.busyMs", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		b.watcher(token)?.close();
		b.handOut("t1", "m1");
		await tick(5 * MIN);
		b.toolCalled();
		await tick(JOIN.busyMs - 1);
		expect(b.view().presence).toBe("busy");
		await tick(1);
		expect(b.view().presence).toBe("away");
		expect(b.handedOut()).toEqual({ thread: "t1", asked: "m1" });
	});

	it("a call after it read away makes it busy again", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		b.watcher(token)?.close();
		b.handOut("t1", "m1");
		await tick(JOIN.busyMs);
		expect(b.view().presence).toBe("away");
		b.toolCalled();
		expect(b.view().presence).toBe("busy");
		await tick(JOIN.busyMs - 1);
		expect(b.view().presence).toBe("busy");
	});

	it("with nothing handed out a tool call leaves the reconnecting grace alone", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		b.watcher(token)?.close();
		expect(b.view().presence).toBe("reconnecting");
		await tick(JOIN.graceMs - 1);
		b.toolCalled();
		expect(b.view().presence).toBe("reconnecting");
		await tick(1);
		expect(b.view().presence).toBe("away");
		b.toolCalled();
		expect(b.view().presence).toBe("away");
	});

	it("with a watcher open a tool call changes nothing: the window runs from the watcher's close", async () => {
		const { b, tick } = clocked();
		const token = await joined(b);
		const lease = b.watcher(token) as WatchLease;
		b.handOut("t1", "m1");
		b.toolCalled();
		expect(b.view().presence).toBe("busy");
		lease.close();
		await tick(JOIN.busyMs);
		expect(b.view().presence).toBe("away");
	});

	it("for a spawned agent a tool call changes nothing: its presence is its process", async () => {
		const { b, tick } = clocked();
		const secret = "s".repeat(43);
		const { request } = b.admit(
			{ name: "fake-acp", machine: "devbox" },
			secret,
		);
		const o = await b.outcome(request, 0, secret);
		const token = (o as Extract<AttachOutcome, { state: "approved" }>).token;
		expect(b.check(token)).toBe(true);
		b.handOut("t1", "m1");
		b.toolCalled();
		await tick(JOIN.busyMs * 2);
		expect(b.view().presence).toBe("busy");
		expect(left).toEqual([]);
	});
});
