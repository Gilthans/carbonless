import { describe, expect, it } from "vitest";
import {
	beginStartup,
	endStartup,
	noteStartup,
	recordStartup,
	startupFacts,
	startupStep,
} from "./startup";
import type { RecordedSpan, Tracer } from "./trace";

/** A tracer that keeps what it records. */
function keeper(): { tracer: Tracer; spans: RecordedSpan[] } {
	const spans: RecordedSpan[] = [];
	return {
		spans,
		tracer: {
			enabled: true,
			record: (s: RecordedSpan) => {
				spans.push(s);
			},
		} as unknown as Tracer,
	};
}
const parent = { traceId: "a".repeat(32), spanId: "b".repeat(16) };

describe("startup steps", () => {
	it("keeps sync, async and failed steps, and writes them once under the parent", async () => {
		recordStartup(keeper().tracer, parent); // what came before
		expect(startupStep("sync", () => 7)).toBe(7);
		await expect(startupStep("async", async () => "x")).resolves.toBe("x");
		await expect(
			startupStep("rejects", () => Promise.reject(new Error("no"))),
		).rejects.toThrow("no");
		expect(() =>
			startupStep("throws", () => {
				throw new Error("boom");
			}),
		).toThrow("boom");
		beginStartup("split");
		endStartup("split");
		endStartup("never begun");

		const { tracer, spans } = keeper();
		recordStartup(tracer, parent);
		expect(spans.map((s) => s.name)).toEqual([
			"startup: sync",
			"startup: async",
			"startup: rejects",
			"startup: throws",
			"startup: split",
		]);
		for (const s of spans) {
			expect(s.parent).toEqual(parent);
			expect(s.context.traceId).toBe(parent.traceId);
			expect(s.endMs).toBeGreaterThanOrEqual(s.startMs);
		}
		expect(spans.find((s) => s.name === "startup: rejects")?.error).toBe("no");
		expect(spans.find((s) => s.name === "startup: throws")?.error).toBe("boom");
		expect(new Set(spans.map((s) => s.context.spanId)).size).toBe(5);

		// Forgotten once written.
		const again = keeper();
		recordStartup(again.tracer, parent);
		expect(again.spans).toEqual([]);
	});

	it("never grows past a bound in a process that starts servers again and again", () => {
		recordStartup(keeper().tracer, parent);
		for (let i = 0; i < 1000; i++) startupStep("again", () => i);
		const { tracer, spans } = keeper();
		recordStartup(tracer, parent);
		expect(spans.length).toBeLessThanOrEqual(64);
	});

	it("keeps facts for the listening span", () => {
		noteStartup({ "compile_cache.hit": true });
		noteStartup({ "compile_cache.entries": 3 });
		expect(startupFacts()).toMatchObject({
			"compile_cache.hit": true,
			"compile_cache.entries": 3,
		});
	});
});
