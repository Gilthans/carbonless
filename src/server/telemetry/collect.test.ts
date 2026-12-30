import { describe, expect, it } from "vitest";
import { memoryState } from "./collect";

describe("memoryState", () => {
	it("reads this process's memory and the machine's", () => {
		const m = memoryState();
		expect(m.process.rssBytes).toBeGreaterThan(0);
		expect(m.process.heapUsedBytes).toBeGreaterThan(0);
		expect(m.os.freeMemBytes).toBeGreaterThan(0);
		expect(m.os.totalMemBytes).toBeGreaterThanOrEqual(m.os.freeMemBytes ?? 0);
	});

	it("a read that throws leaves out its fields only", () => {
		const boom = () => {
			throw new Error("EMFILE");
		};
		expect(memoryState({ usage: boom, free: () => 7, total: boom })).toEqual({
			process: {},
			os: { freeMemBytes: 7, totalMemBytes: undefined },
		});
		expect(
			JSON.parse(
				JSON.stringify(
					memoryState({
						usage: () => ({ rss: 1, heapUsed: 2 }),
						free: boom,
						total: () => 9,
					}),
				),
			),
		).toEqual({
			process: { rssBytes: 1, heapUsedBytes: 2 },
			os: { totalMemBytes: 9 },
		});
	});
});
