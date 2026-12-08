import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bestCpuRatio, repeat } from "../../../test/cpu";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../../test/git-fixture";
import type { Snapshot } from "../../shared/types";
import { buildSnapshot } from "../diff/snapshot";
import {
	answerRereview,
	interdiffFileHunks,
	type SincePatchset,
	traceRereview,
} from "./engine";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/*
 * The since view's whitespace-only matching of lines nobody marked
 * (CAR-319, sinceWhitespace's `quietNew`) stays linear (CAR-341). PS1
 * only re-indents lines of the base and nothing is reviewed; PS2
 * re-indents them again: every interdiff line is matched against the
 * viewed snapshot's whitespace-only clusters. Git is out of the loop
 * (traced once).
 * Measured: interdiffFileHunks CPU, a file 8x as large against eight runs
 * of the eighth (CLAUDE.md allows 8x where linear reads above 1x;
 * test/cpu.ts). Linear about 1x, quadratic well above 2.
 */
const text = (lines: string[]) => `${lines.join("\n")}\n`;

/** `blocks` blocks of 20 lines, ten unchanged lines apart (a hunk each). */
const spread = (blocks: number, indent: string) =>
	Array.from({ length: blocks }, (_, k) => [
		...Array.from({ length: 10 }, (_, i) => `gap ${k} ${i}`),
		...Array.from({ length: 20 }, (_, j) => `${indent}block ${k} ${j}`),
	]).flat();

/** `lines` lines in one run: one big hunk. */
const run = (lines: number, indent: string) =>
	Array.from({ length: lines }, (_, i) => `${indent}line ${i}`);

describe("the since view's whitespace matching of unmarked lines (CAR-319, CAR-341)", () => {
	let g: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	let view: (path: string) => () => number;
	beforeAll(async () => {
		const versions = ["", "  ", "    "].map((ind) => ({
			"hunks-small.ts": text(spread(30, ind)),
			"hunks-large.ts": text(spread(240, ind)),
			"run-small.ts": text(run(500, ind)),
			"run-large.ts": text(run(4000, ind)),
		}));
		g = createGitFixture(
			versions.map((files, i) => ({ message: `v${i}`, files })),
		);
		const [b0, h1, h2] = g.shas as [string, string, string];
		a = await buildSnapshot(g.path, b0, h1);
		b = await buildSnapshot(g.path, b0, h2);
		const ps: SincePatchset = {
			number: 1,
			revision: a.revision,
			mergeBase: a.base,
			head: a.head,
			startedAt: 0,
			since: null,
			shape: null,
			baseBranch: "main",
			interdiff: null,
			snapshot: a,
			states: new Map(),
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(g.path, ps, [], target);
		const { answer, sources } = answerRereview(traced, ps, [], target);
		view = (path) => () => {
			const index = b.files.findIndex((f) => f.path === path);
			return (
				interdiffFileHunks(traced, b, answer, index, sources).pieces ?? []
			).filter((p) => p.whitespaceOnly).length;
		};
	});
	afterAll(() => g.cleanup());

	it.each([
		["hunks", 240],
		["run", 1],
	])("is linear in a file's %s", (kind, minPieces) => {
		const large = view(`${kind}-large.ts`);
		const small = view(`${kind}-small.ts`);
		// The fixture has at least `minPieces` whitespace-only pieces, so the
		// matching runs (a file with none would skip it and prove nothing).
		expect(large()).toBeGreaterThanOrEqual(minPieces);
		const { best, ratio } = bestCpuRatio(large, repeat(8, small));
		console.info(
			`since whitespace matching CPU, ${kind} 8x: ${(best / 1000).toFixed(1)} ms, ${ratio.toFixed(2)}x eight eighths`,
		);
		expect(ratio).toBeLessThan(2);
	});
});
