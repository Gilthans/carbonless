import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createGitFixture, GIT_TEST_TIMEOUTS } from "../../../test/git-fixture";
import type { Snapshot } from "../../shared/types";
import * as headings from "../diff/headings";
import { buildSnapshot } from "../diff/snapshot";
import {
	answerRereview,
	interdiffFileHunks,
	type SincePatchset,
	type TargetSnapshot,
	traceRereview,
} from "./engine";
import { buildInterdiff, interdiffHeadings } from "./interdiff";
import { detectShape, type Endpoints } from "./shape";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/**
 * The since view's headings (CAR-559) never hold its answer up: a heading
 * run that comes late lands in the answer's files for later reads, and a
 * failed one leaves them without.
 */

vi.mock("../diff/headings", async (importOriginal) => {
	const real = await importOriginal<typeof import("../diff/headings")>();
	return { ...real, buildNewSideHeadings: vi.fn(real.buildNewSideHeadings) };
});
const run = vi.mocked(headings.buildNewSideHeadings);
const actual =
	await vi.importActual<typeof import("../diff/headings")>("../diff/headings");

// A function renamed since PS1, a line in it changed since.
const py = (name: string, value: number) =>
	`${[
		"class Box:",
		`    def ${name}(self):`,
		...Array.from(
			{ length: 12 },
			(_, i) => `        x${i} = ${i === 8 ? value : 0}`,
		),
	].join("\n")}\n`;
const fixture = createGitFixture([
	{ message: "base", files: { "a.py": py("work", 0) } },
	{ message: "ps1", files: { "a.py": py("work", 1) } },
	{ message: "ps2", files: { "a.py": py("labour", 2) } },
]);
afterAll(() => fixture.cleanup());
afterEach(() => {
	run.mockImplementation(actual.buildNewSideHeadings);
});

const [base, ps1, ps2] = fixture.shas as [string, string, string];
const ep = (head: string): Endpoints => ({
	mergeBase: base,
	head,
	baseBranch: "main",
});

const since = (snapshot: Snapshot): SincePatchset => ({
	number: 1,
	revision: snapshot.revision,
	mergeBase: snapshot.base,
	head: snapshot.head,
	startedAt: 0,
	since: null,
	shape: null,
	baseBranch: "main",
	interdiff: null,
	snapshot,
	states: new Map(),
	layouts: new Map(),
});

/** The real run, held until `release()`. */
function held() {
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	run.mockImplementation(async (...args) => {
		const result = await actual.buildNewSideHeadings(...args);
		await gate;
		return result;
	});
	return () => release();
}

describe("the since view's headings", () => {
	it("a run released after the trace's wait: the answer doesn't wait on it, a later read has the names, and the late hook fires", async () => {
		const release = held();
		const ps = since(await buildSnapshot(fixture.path, base, ps1));
		const r = await buildSnapshot(fixture.path, base, ps2);
		const target: TargetSnapshot = { ...r, baseBranch: "main" };
		let late!: () => void;
		const lateCalled = new Promise<void>((resolve) => {
			late = resolve;
		});
		// Resolves while the run is held: the answer never waits on it.
		const traced = await traceRereview(
			fixture.path,
			ps,
			[],
			target,
			undefined,
			{
				headingWaitMs: 0,
				onLateHeadings: () => late(),
			},
		);
		const { answer } = answerRereview(traced, ps, [], target);
		const first = interdiffFileHunks(traced, r, answer, 0);
		expect(first.hunks.map((h) => h.heading)).toEqual([undefined, undefined]);
		release();
		await lateCalled;
		const later = interdiffFileHunks(traced, r, answer, 0);
		expect(later.hunks.map((h) => h.heading)).toEqual([
			undefined,
			"def labour(self):",
		]);
		// Kept again with them: the late names survive a write and a read.
		expect(JSON.parse(JSON.stringify(traced))).toEqual(traced);
	});

	it("a failed run: the interdiff is available, without headings", async () => {
		run.mockRejectedValue(new Error("git died"));
		const d = await buildInterdiff(
			fixture.path,
			await detectShape(fixture.path, ep(ps1), ep(ps2)),
			ep(ps1),
			ep(ps2),
		);
		if (d.status !== "available") throw new Error(`interdiff ${d.status}`);
		await interdiffHeadings(d);
		expect(d.files.map((f) => [f.path, f.headings])).toEqual([
			["a.py", undefined],
		]);
		expect(run).toHaveBeenCalled();
	});
});

describe("an aborted trace's heading run", () => {
	it("gets the trace's signal; aborted while held: no headings, no late hook", async () => {
		const release = held();
		const ps = since(await buildSnapshot(fixture.path, base, ps1));
		const r = await buildSnapshot(fixture.path, base, ps2);
		const target: TargetSnapshot = { ...r, baseBranch: "main" };
		const stop = new AbortController();
		const late = vi.fn();
		const traced = await traceRereview(
			fixture.path,
			ps,
			[],
			target,
			stop.signal,
			{
				headingWaitMs: 0,
				onLateHeadings: late,
			},
		);
		// The signal reaches the git run.
		expect(run.mock.calls.at(-1)?.[5]).toBe(stop.signal);
		stop.abort();
		release();
		expect(await interdiffHeadings(traced.interdiff)).toBe(false);
		const { answer } = answerRereview(traced, ps, [], target);
		expect(
			interdiffFileHunks(traced, r, answer, 0).hunks.map((h) => h.heading),
		).toEqual([undefined, undefined]);
		expect(late).not.toHaveBeenCalled();
	});

	it("a caller that never shows hunks starts no heading run", async () => {
		run.mockClear();
		const ps = since(await buildSnapshot(fixture.path, base, ps1));
		const r = await buildSnapshot(fixture.path, base, ps2);
		await traceRereview(
			fixture.path,
			ps,
			[],
			{ ...r, baseBranch: "main" },
			undefined,
			{ headings: false },
		);
		expect(run).not.toHaveBeenCalled();
	});
});
