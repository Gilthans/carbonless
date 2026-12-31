import { describe, expect, it } from "vitest";
import {
	type CrbEvent,
	isActivity,
	isTriageEvent,
	MAX_CHAPTERS_TS,
	newEvent,
	parseEventLines,
	serializeCommitMessage,
	validateForWrite,
} from "./events.js";

const HEAD = "a".repeat(40);
const HEAD64 = "b".repeat(64);

const read = (e: unknown): CrbEvent[] =>
	parseEventLines(serializeCommitMessage("s", [e as CrbEvent]));

const triagePath = (extra: object = {}, by: "human" | "ai" = "human") =>
	newEvent(
		"triage-path",
		"dan",
		{ head: HEAD, path: "quick", ...extra } as never,
		by,
	) as unknown as CrbEvent;

describe("triage-path events", () => {
	it("a triage-path round-trips unchanged", () => {
		for (const head of [HEAD, HEAD64]) {
			const e = triagePath({ head });
			expect(read(e)).toEqual([e]);
			expect(isTriageEvent(e)).toBe(true);
			expect(() => validateForWrite(e)).not.toThrow();
		}
	});

	it("keeps no unknown field", () => {
		const e = triagePath({ post: { asks: [] }, extra: 1 });
		const {
			post: _p,
			extra: _x,
			...clean
		} = e as unknown as Record<string, unknown>;
		expect(read(e)).toEqual([clean]);
	});

	describe("dropped on read, refused on write", () => {
		const bad: [string, CrbEvent][] = [
			["by ai", triagePath({}, "ai")],
			["an unknown path", triagePath({ path: "merge" })],
			["a head that isn't an OID", triagePath({ head: "main" })],
			["a 41-hex head", triagePath({ head: "a".repeat(41) })],
			["a mark key", triagePath({ state: "reviewed" })],
			["a lines key", triagePath({ lines: [] })],
			["a ts past 2^47", triagePath({ ts: MAX_CHAPTERS_TS + 1 })],
		];
		for (const [name, e] of bad) {
			it(name, () => {
				expect(read(e)).toEqual([]);
				expect(() => validateForWrite(e)).toThrow();
			});
		}
	});

	it("refused on write when not by a human", () => {
		expect(() => validateForWrite(triagePath({}, "ai"))).toThrow(
			/must be written by a human/,
		);
	});

	it("is no activity", () => {
		expect(isActivity(triagePath())).toBe(false);
	});
});
