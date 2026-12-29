import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../atomicFile";
import { RereviewCache } from "./cache";

/** While set, the first write waits for it (a busy file on Windows, CAR-181). */
const gate = vi.hoisted(() => ({ first: null as Promise<void> | null }));
vi.mock("../atomicFile", async (original) => {
	const real = await original<typeof import("../atomicFile")>();
	let calls = 0;
	return {
		...real,
		writeFileAtomic: vi.fn(
			async (...args: Parameters<typeof real.writeFileAtomic>) => {
				if (calls++ === 0 && gate.first) await gate.first;
				return real.writeFileAtomic(...args);
			},
		),
	};
});

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe("RereviewCache.setInBackground", () => {
	it("writes one key in call order: a later value never loses to an earlier, slower write (CAR-559)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-rereview-cache-"));
		dirs.push(dir);
		let release = () => {};
		gate.first = new Promise((r) => {
			release = r;
		});
		const cache = new RereviewCache<{ v: number }>(dir);
		cache.setInBackground("k", { v: 1 });
		cache.setInBackground("k", { v: 2 });
		// The memory copy is the later one at once.
		expect(await cache.get("k")).toEqual({ v: 2 });
		// The second write waits for the held first (never lands before it).
		for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
		expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1);
		release();
		await cache.settled();
		expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(2);
		// On disk: the later value.
		expect(await new RereviewCache<{ v: number }>(dir).get("k")).toEqual({
			v: 2,
		});
	});
});
