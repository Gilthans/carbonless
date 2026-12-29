import { describe, expect, it } from "vitest";
import { runShutdown, type ShutdownStep } from "./shutdown";
import type { Attrs, SpanContext } from "./trace";

/** A tracer that keeps every span: its name, parent, end attrs and error. */
function spans() {
	const all: {
		name: string;
		context: SpanContext;
		parent: SpanContext | null | undefined;
		ended: boolean;
		attrs?: Attrs;
		error?: string;
	}[] = [];
	let n = 0;
	const tracer = {
		start(
			name: string,
			_attrs?: Attrs,
			opts?: { parent?: SpanContext | null },
		) {
			const context = { traceId: "t", spanId: String(++n) };
			const span = {
				name,
				context,
				parent: opts?.parent,
				ended: false,
			} as (typeof all)[number];
			all.push(span);
			return {
				context,
				set() {},
				link() {},
				end(attrs?: Attrs, error?: string) {
					span.ended = true;
					if (attrs) span.attrs = attrs;
					if (error) span.error = error;
				},
			};
		},
	};
	return { all, tracer };
}

/** Caps the test lets pass: each `after(ms)` waits for release(ms). */
function caps() {
	const waiting = new Map<number, () => void>();
	const asked: number[] = [];
	return {
		asked,
		after: (ms: number) =>
			new Promise<void>((resolve) => {
				asked.push(ms);
				waiting.set(ms, resolve);
			}),
		release(ms: number) {
			waiting.get(ms)?.();
		},
	};
}

const never = () => new Promise<void>(() => {});

describe("runShutdown (CAR-601)", () => {
	it("runs each step in order, each a span under the shutdown's, never waiting for a cap", async () => {
		const { all, tracer } = spans();
		const order: string[] = [];
		const c = caps();
		const steps: ShutdownStep[] = ["close sessions", "flush writes"].map(
			(name, i) => ({
				name,
				capMs: 1_000 + i,
				run: async () => {
					order.push(name);
				},
			}),
		);
		const timings = await runShutdown(steps, { tracer, after: c.after });
		expect(order).toEqual(["close sessions", "flush writes"]);
		expect(timings.map((t) => [t.name, t.cut])).toEqual([
			["close sessions", false],
			["flush writes", false],
		]);
		const root = all[0];
		expect(root?.name).toBe("crb serve: shutdown");
		expect(all.slice(1).map((s) => [s.name, s.parent, s.attrs])).toEqual([
			["shutdown: close sessions", root?.context, { "shutdown.cut": false }],
			["shutdown: flush writes", root?.context, { "shutdown.cut": false }],
		]);
		expect(all.every((s) => s.ended)).toBe(true);
		expect(root?.attrs).toEqual({ "shutdown.cut": "" });
	});

	it("a hung step (an agent that won't close) is cut at its cap, logged, and the rest still run", async () => {
		const { all, tracer } = spans();
		const c = caps();
		const logs: string[] = [];
		const ran: string[] = [];
		const steps: ShutdownStep[] = [
			{ name: "close sessions", capMs: 3_000, run: never },
			{
				name: "flush writes",
				capMs: 30_000,
				run: () => {
					ran.push("flush writes");
				},
			},
		];
		const done = runShutdown(steps, {
			tracer,
			after: c.after,
			log: (m) => logs.push(m),
		});
		await expect.poll(() => c.asked).toEqual([3_000]);
		expect(ran).toEqual([]);
		c.release(3_000);
		const timings = await done;
		expect(ran).toEqual(["flush writes"]);
		expect(timings.map((t) => [t.name, t.cut])).toEqual([
			["close sessions", true],
			["flush writes", false],
		]);
		expect(logs).toEqual([
			"shutdown: close sessions cut short after 3000 ms (what it waited on ends with crb)",
		]);
		expect(
			all.find((s) => s.name === "shutdown: close sessions")?.attrs,
		).toEqual({ "shutdown.cut": true });
		expect(all[0]?.attrs).toEqual({ "shutdown.cut": "close sessions" });
	});

	it("a held step is waited for up to its cap: the next starts only once it ends", async () => {
		const { tracer } = spans();
		const c = caps();
		let finish = () => {};
		const ran: string[] = [];
		const done = runShutdown(
			[
				{
					name: "flush writes",
					capMs: 30_000,
					run: () =>
						new Promise<void>((r) => {
							finish = r;
						}),
				},
				{
					name: "stop helpers",
					capMs: 5_000,
					run: () => void ran.push("agents"),
				},
			],
			{ tracer, after: c.after },
		);
		await expect.poll(() => c.asked).toEqual([30_000]);
		expect(ran).toEqual([]);
		finish();
		const timings = await done;
		expect(ran).toEqual(["agents"]);
		expect(timings.every((t) => !t.cut)).toBe(true);
	});

	it("a failing step is logged with its error and the shutdown goes on; onStep hears every step", async () => {
		const { all, tracer } = spans();
		const logs: string[] = [];
		const heard: string[] = [];
		const c = caps();
		const timings = await runShutdown(
			[
				{
					name: "close listener",
					capMs: 2_000,
					run: async () => {
						throw new Error("EADDRNOTAVAIL");
					},
				},
				{ name: "stop gits", capMs: 5_000, run: () => {} },
			],
			{
				tracer,
				after: c.after,
				log: (m) => logs.push(m),
				onStep: (t) => heard.push(t.name),
			},
		);
		expect(timings[0]).toMatchObject({ cut: false, error: "EADDRNOTAVAIL" });
		expect(logs).toEqual(["shutdown: close listener failed: EADDRNOTAVAIL"]);
		expect(heard).toEqual(["close listener", "stop gits"]);
		expect(all.find((s) => s.name === "shutdown: close listener")?.error).toBe(
			"EADDRNOTAVAIL",
		);
	});
});
