import { readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { pruneRereviewCache, pruneSeen } from "./diskCaches";
import { cacheDir } from "./paths";
import { rereviewCacheDir } from "./rereview/cache";
import { seenDir, seenSettled } from "./seen";
import { Session } from "./session";

/*
 * The prunes against a real review (CAR-338): a pruned comparison is
 * computed again, the same, on the next open; a review the clone holds
 * keeps its seen note.
 */

const traces = vi.hoisted(() => ({ count: 0 }));
vi.mock("./rereview/engine", async (original) => {
	const engine = await original<typeof import("./rereview/engine")>();
	return {
		...engine,
		traceRereview: async (...args: Parameters<typeof engine.traceRereview>) => {
			traces.count++;
			return engine.traceRereview(...args);
		},
	};
});

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const cached = () => {
	try {
		return readdirSync(rereviewCacheDir()).filter((n) => n.endsWith(".json"));
	} catch {
		return [];
	}
};

async function answerOf(s: Session, head: string) {
	await s.checkHead();
	for (;;) {
		const answer = await s.rereview(1, { head });
		if (!("pending" in answer)) return answer;
		await new Promise((r) => setTimeout(r, 20));
	}
}

describe("disk cache prunes against a real review (CAR-338)", () => {
	let pr: PrFixture;

	beforeEach(() => {
		pr = createPrFixture();
		traces.count = 0;
	});
	afterEach(async () => {
		await pr.cleanup();
	});

	/** A review with patch set 1 marked, the head moved on: its comparison's answer. */
	async function firstAnswer() {
		const s = await Session.open(pr.arg, process.cwd());
		const key = s.snapshot().files[0]?.clusters[0]?.key;
		if (!key) throw new Error("no cluster");
		await s.setStates(s.snapshot().revision, [{ key, state: "reviewed" }]);
		const head = pr.moveHead({ "later.txt": "later\n" });
		const answer = await answerOf(s, head);
		await s.close();
		return { answer, head };
	}

	it("a reopen reads the comparison from disk; pruned, it is computed again, the same", async () => {
		const { answer, head } = await firstAnswer();
		expect(traces.count).toBe(1);
		expect(cached()).toHaveLength(1);

		// Not pruned: a new session (no memory copy) reads the disk's.
		let s = await Session.open(pr.arg, process.cwd());
		expect(await answerOf(s, head)).toEqual(answer);
		await s.close();
		expect(traces.count).toBe(1);

		// Pruned (not read for longer than the limit): gone from disk...
		const deleted = await pruneRereviewCache({
			maxAgeMs: 60_000,
			now: Date.now() + 120_000,
		});
		expect(deleted).toHaveLength(1);
		expect(cached()).toHaveLength(0);
		// ...and the next open computes it again: the same carries and
		// placements, and the cache filled anew.
		s = await Session.open(pr.arg, process.cwd());
		expect(await answerOf(s, head)).toEqual(answer);
		await s.close();
		expect(traces.count).toBe(2);
		expect(cached()).toHaveLength(1);
	});

	it("a read keeps an entry: the prune drops entries by last read, not by write", async () => {
		const { head } = await firstAnswer();
		const [name] = cached();
		if (!name) throw new Error("no entry");
		const file = join(rereviewCacheDir(), name);
		// Written 40 days ago...
		const old = (Date.now() - 40 * 24 * 3_600_000) / 1000;
		utimesSync(file, old, old);
		// ...read now, by a new session.
		const s = await Session.open(pr.arg, process.cwd());
		await answerOf(s, head);
		await s.close();
		expect(traces.count).toBe(1);
		// The touch is never waited for by the read.
		await vi.waitFor(
			() => expect(statSync(file).mtimeMs).toBeGreaterThan(Date.now() - 60_000),
			{ timeout: 10_000 },
		);
		expect(await pruneRereviewCache({ now: Date.now() })).toEqual([]);
		expect(cached()).toEqual([name]);
	});

	it("a review the clone holds keeps its seen note however old", async () => {
		const s = await Session.open(pr.arg, process.cwd());
		const id = s.id;
		await s.close();
		await seenSettled();
		const note = join(seenDir(), `${id}.json`);
		const old = (Date.now() - 90 * 24 * 3_600_000) / 1000;
		utimesSync(note, old, old);
		// A review no clone holds: its note goes.
		const orphan = join(seenDir(), `${"0".repeat(26)}.json`);
		writeFileSync(orphan, '{"head":"x","at":1}\n');
		utimesSync(orphan, old, old);
		expect(await pruneSeen({ cache: cacheDir() })).toEqual([
			`${"0".repeat(26)}.json`,
		]);
		// (The file's earlier tests left notes of their own reviews too.)
		expect(readdirSync(seenDir())).toContain(`${id}.json`);
	});
});
