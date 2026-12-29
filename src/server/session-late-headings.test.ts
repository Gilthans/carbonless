import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { writeFileAtomic } from "./atomicFile";
import { Session } from "./session";

/**
 * The since view's headings (CAR-559) that come after the trace's wait:
 * the session keeps its cached result again, with them, and never once
 * it has closed.
 */
const gate = vi.hoisted(() => ({
	/** While set, every heading run waits for it once git is done. */
	headings: null as Promise<void> | null,
}));
vi.mock("./diff/headings", async (original) => {
	const real = await original<typeof import("./diff/headings")>();
	return {
		...real,
		buildNewSideHeadings: async (
			...args: Parameters<typeof real.buildNewSideHeadings>
		) => {
			const result = await real.buildNewSideHeadings(...args);
			await gate.headings;
			return result;
		},
	};
});
// No wait for the headings: a held run always comes late.
vi.mock("./rereview/engine", async (original) => {
	const engine = await original<typeof import("./rereview/engine")>();
	return {
		...engine,
		traceRereview: (...args: Parameters<typeof engine.traceRereview>) => {
			const [repo, ps, earlier, target, signal, options] = args;
			return engine.traceRereview(repo, ps, earlier, target, signal, {
				...options,
				headingWaitMs: 0,
			});
		},
	};
});
vi.mock("./atomicFile", async (original) => {
	const real = await original<typeof import("./atomicFile")>();
	return { ...real, writeFileAtomic: vi.fn(real.writeFileAtomic) };
});

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** The re-review cache's writes so far, as their JSON text. */
const cacheWrites = () =>
	vi
		.mocked(writeFileAtomic)
		.mock.calls.filter(([path]) => /[\\/]rereview[\\/]/.test(path))
		.map(([, data]) => String(data));

const turns = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

describe("late headings in the session's cache", () => {
	let pr: PrFixture;
	let release = () => {};

	beforeEach(() => {
		pr = createPrFixture();
		gate.headings = new Promise((r) => {
			release = r;
		});
		vi.mocked(writeFileAtomic).mockClear();
	});
	afterEach(async () => {
		release();
		gate.headings = null;
		await pr.cleanup();
	});

	/** PS1 marked, PS2 changing a.txt's line 15: the since view's answer. */
	async function answered(): Promise<Session> {
		const s = await Session.open(pr.arg, process.cwd());
		const key = s.snapshot().files[0]?.clusters[0]?.key;
		if (!key) throw new Error("no cluster");
		await s.setStates(s.snapshot().revision, [{ key, state: "reviewed" }]);
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		lines[1] = "line 2 changed";
		lines[14] = "line 15 again";
		lines[25] = "line 26 changed";
		const newHead = pr.moveHead({ "a.txt": `${lines.join("\n")}\n` });
		await s.checkHead();
		for (;;) {
			const answer = await s.rereview(1, { head: newHead });
			if (!("pending" in answer)) break;
			await new Promise((r) => setTimeout(r, 20));
		}
		await vi.waitFor(() => expect(cacheWrites()).toHaveLength(1));
		return s;
	}

	it("a run that comes late: the result is kept again, with its heading", async () => {
		await answered();
		// The first write has no heading: the run is held.
		expect(cacheWrites()[0]).not.toContain('"headings"');
		release();
		await vi.waitFor(() => expect(cacheWrites()).toHaveLength(2));
		// The since hunk 12–18 of a.txt, named by line 11 above it.
		expect(cacheWrites()[1]).toContain('"headings":[[12,"line 11"]]');
	});

	it("closed while the run is held: nothing is written after close", async () => {
		const s = await answered();
		await s.close();
		release();
		await turns();
		expect(cacheWrites()).toHaveLength(1);
	});
});
