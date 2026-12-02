import { describe, expect, it } from "vitest";
import { gitCommand } from "./git";
import {
	defaultGitSlots,
	FOREGROUND_BURST,
	type GitPriority,
	GitSlots,
	type Release,
} from "./gitSlots";

/** Queues named tasks; `started` in start order, `release(name)` frees one. */
function harness(slots: GitSlots) {
	const started: string[] = [];
	const releases = new Map<string, Release>();
	const cancels = new Map<string, () => void>();
	const queue = (name: string, priority: GitPriority = "foreground") => {
		cancels.set(
			name,
			slots.acquire(priority, (release) => {
				started.push(name);
				releases.set(name, release);
			}),
		);
	};
	const release = (name: string) => {
		const r = releases.get(name);
		if (!r) throw new Error(`${name} never started`);
		r();
	};
	return { started, queue, release, cancel: (n: string) => cancels.get(n)?.() };
}

describe("GitSlots (CAR-368)", () => {
	it("never runs more than max; a free slot starts the next, first come first served", () => {
		const slots = new GitSlots(3);
		const h = harness(slots);
		for (let i = 0; i < 10; i++) h.queue(`f${i}`);
		expect(h.started).toEqual(["f0", "f1", "f2"]);
		expect(slots.stats()).toMatchObject({ running: 3, queuedForeground: 7 });
		h.release("f1");
		expect(h.started).toEqual(["f0", "f1", "f2", "f3"]);
		// A release twice frees one slot only.
		h.release("f1");
		expect(slots.stats().running).toBe(3);
		for (let i = 0; i < 10; i++) {
			if (h.started.includes(`f${i}`)) h.release(`f${i}`);
			expect(slots.stats().running).toBeLessThanOrEqual(3);
		}
		expect(h.started).toHaveLength(10);
		expect(slots.stats()).toMatchObject({ running: 0, peak: 3 });
	});

	it("starts at once (synchronously) when a slot is free", () => {
		const h = harness(new GitSlots(1));
		h.queue("a");
		expect(h.started).toEqual(["a"]);
	});

	it("a foreground git queued after background ones starts first", () => {
		const slots = new GitSlots(2, 2);
		const h = harness(slots);
		h.queue("f0");
		h.queue("f1");
		h.queue("b0", "background");
		h.queue("b1", "background");
		h.queue("f2");
		h.release("f0");
		expect(h.started).toEqual(["f0", "f1", "f2"]);
		h.release("f1");
		expect(h.started).toEqual(["f0", "f1", "f2", "b0"]);
	});

	it("background never takes every slot: a foreground git starts while background ones run", () => {
		const slots = new GitSlots(4);
		expect(slots.backgroundMax).toBe(2);
		const h = harness(slots);
		for (let i = 0; i < 5; i++) h.queue(`b${i}`, "background");
		expect(h.started).toEqual(["b0", "b1"]);
		h.queue("f0");
		h.queue("f1");
		expect(h.started).toEqual(["b0", "b1", "f0", "f1"]);
		expect(slots.stats()).toMatchObject({
			running: 4,
			runningBackground: 2,
			queuedBackground: 3,
		});
		// A freed background slot goes to the next background git.
		h.release("b0");
		expect(h.started.at(-1)).toBe("b2");
	});

	it("one slot: background still runs (backgroundMax is at least 1)", () => {
		const slots = new GitSlots(1);
		const h = harness(slots);
		h.queue("b0", "background");
		expect(h.started).toEqual(["b0"]);
	});

	it("a waiting background git starts after at most `burst` foreground ones pass it", () => {
		const slots = new GitSlots(1, 1, 3);
		const h = harness(slots);
		h.queue("f0");
		h.queue("b0", "background");
		for (let i = 1; i <= 8; i++) h.queue(`f${i}`);
		for (let i = 0; i < 10; i++) h.release(h.started.at(-1) as string);
		// f0 held the slot when b0 came; f1..f3 pass it, then b0.
		expect(h.started.slice(0, 6)).toEqual(["f0", "f1", "f2", "f3", "b0", "f4"]);
	});

	it("the default burst lets a background git through a steady foreground stream", () => {
		const slots = new GitSlots(1);
		const h = harness(slots);
		h.queue("f0");
		h.queue("b0", "background");
		let n = 1;
		while (!h.started.includes("b0") && n < 1000) {
			h.queue(`f${n++}`);
			h.release(h.started.at(-1) as string);
		}
		expect(h.started.indexOf("b0")).toBe(FOREGROUND_BURST + 1);
	});

	it("a cancelled waiter never starts; a started one's cancel does nothing", () => {
		const slots = new GitSlots(1);
		const h = harness(slots);
		h.queue("a");
		h.queue("b");
		h.queue("c");
		h.cancel("b");
		h.cancel("a");
		expect(slots.stats().queuedForeground).toBe(1);
		h.release("a");
		expect(h.started).toEqual(["a", "c"]);
		expect(slots.stats().running).toBe(1);
	});

	it("a start that throws gives its slot back", () => {
		const slots = new GitSlots(1);
		expect(() =>
			slots.acquire("foreground", () => {
				throw new Error("spawn failed");
			}),
		).toThrow(/spawn failed/);
		expect(slots.stats().running).toBe(0);
	});

	it("defaults: $CRB_GIT_SLOTS (2 at least), else 4 on Windows, else the cores within 8..32", () => {
		expect(defaultGitSlots("linux", 8, { CRB_GIT_SLOTS: "3" })).toBe(3);
		// One slot would let a background git hold it from every request.
		expect(defaultGitSlots("win32", 8, { CRB_GIT_SLOTS: "1" })).toBe(2);
		expect(defaultGitSlots("linux", 12, { CRB_GIT_SLOTS: "0" })).toBe(12);
		expect(defaultGitSlots("linux", 12, { CRB_GIT_SLOTS: "x" })).toBe(12);
		expect(defaultGitSlots("win32", 16, {})).toBe(4);
		expect(defaultGitSlots("linux", 2, {})).toBe(8);
		expect(defaultGitSlots("darwin", 64, {})).toBe(32);
	});
});

describe("gitCommand: the subcommand a git runs (what NETWORK checks)", () => {
	it("skips global options, and the values of those that take one", () => {
		expect(gitCommand(["fetch", "origin"])).toBe("fetch");
		expect(gitCommand(["-c", "a.b=c", "-C", "x", "fetch"])).toBe("fetch");
		expect(
			gitCommand(["--git-dir", "/r.git", "--work-tree", ".", "push"]),
		).toBe("push");
		expect(gitCommand(["--git-dir=/r.git", "--work-tree=.", "push"])).toBe(
			"push",
		);
		expect(gitCommand(["--namespace", "ns", "ls-remote"])).toBe("ls-remote");
		expect(gitCommand(["--config-env", "a.b=E", "--no-pager", "fetch"])).toBe(
			"fetch",
		);
		expect(gitCommand(["--bare"])).toBe("?");
	});
});
