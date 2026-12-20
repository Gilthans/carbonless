import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu";
import type { FileHold } from "../../shared/chapters";
import type { SincePiece } from "../../shared/pieces";
import { reviewProgress } from "../../shared/progress";
import type { FileView, RereviewAnswer, ReviewView } from "../../shared/types";
import { splitModel } from "./model";
import { chapter, file, ID, lines, split } from "./modelFixture";
import { sinceModel } from "./sinceModel";

/**
 * Placing the since view is linear in the answer's pieces and the splits'
 * chapters and holds: 4x the files (their pieces, gone clusters, and both
 * splits' chapters with them) against four runs of the quarter (test/cpu.ts:
 * linear ~1x, quadratic ~4x). Both splits' chapter counts grow with the
 * files, each chapter holding a few paths, so a scan of every chapter per
 * piece (viewed or compared) reads quadratic: rule 3 must find a path's
 * holds, and every chapter's rank, by lookup.
 */

const CLUSTERS = 4;
const GONE = 60;

function input(n: number) {
	const viewedCount = n;
	const comparedCount = 2 * n;
	const files: FileView[] = [];
	const answer: RereviewAnswer["files"] = [];
	const holds: FileHold[][] = Array.from({ length: viewedCount }, () => []);
	const was: FileHold[][] = Array.from({ length: comparedCount }, () => []);
	for (let i = 0; i < n; i++) {
		const path = `src/f${i}.ts`;
		const clusters = Array.from({ length: CLUSTERS }, (_, j) =>
			lines(`k${i}.${j}`, 10 + j * 10, 3, 10 + j * 10, 3),
		);
		files.push(file(i, path, clusters));
		const pieces: SincePiece[] = clusters.map((c, j) => ({
			hunk: 0,
			line: j,
			key: c.key,
			owns: [[0, 6]],
			old: [[10 + j * 10, 13 + j * 10]],
			new: [[10 + j * 10, 13 + j * 10]],
		}));
		const engine: RereviewAnswer["files"][number]["clusters"] = clusters.map(
			(c) => ({ key: c.key, kind: "reworked" }),
		);
		for (let g = 0; g < GONE; g++) {
			const s = 1000 + g * 10;
			engine.push({
				key: `g${i}.${g}`,
				kind: "gone",
				was: { path, old: [s, s + 3], new: [s, s] },
			});
			pieces.push({
				hunk: 1,
				line: g,
				key: `g${i}.${g}`,
				owns: null,
				old: [[s, s + 3]],
				new: [],
				kind: "removed",
			});
		}
		answer.push({
			index: i,
			path,
			conflict: false,
			clusters: engine,
			pieces,
		} as RereviewAnswer["files"][number]);
		// Each cluster cut over two neighbouring chapters (old rows in one,
		// new rows in the other): a chapter holds two paths.
		const here = i % viewedCount;
		const next = (here + 1) % viewedCount;
		for (const [k, flip] of [
			[here, 0],
			[next, 1],
		] as const) {
			holds[k]?.push({
				path,
				old: clusters
					.filter((_, j) => j % 2 === flip)
					.map((c) => [c.oldStart, c.oldStart + 3]),
				new: clusters
					.filter((_, j) => j % 2 !== flip)
					.map((c) => [c.newStart, c.newStart + 3]),
			});
		}
		// The compared split: two chapters per file, a gone cluster each.
		for (const flip of [0, 1]) {
			was[2 * i + flip]?.push({
				path,
				old: Array.from({ length: GONE }, (_, g) => g)
					.filter((g) => g % 2 === flip)
					.map((g) => [1000 + g * 10, 1003 + g * 10]),
			});
		}
	}
	const viewed = split(holds.map((h, k) => chapter(ID(`ch${k}`), h)));
	// The compared split: some of the viewed chapters, and many it lacks.
	const compared = split(
		was.map((h, k) => chapter(k % 4 === 0 ? ID(`ch${k / 4}`) : ID(`x${k}`), h)),
	);
	const view = {
		revision: "r2",
		patchset: 2,
		files,
		progress: reviewProgress(files),
	} as ReviewView;
	const ans = {
		from: 1,
		toHead: "h2",
		toRevision: "r2",
		shape: {},
		interdiff: "available",
		files: answer,
	} as unknown as RereviewAnswer;
	return { viewed, compared, view, ans, files };
}

describe("sinceModel's cost", () => {
	it("scales linearly with the pieces, the gone clusters and the compared split", () => {
		const whole = input(256);
		const quarter = input(64);
		// New split objects each run: nothing comes from a cache.
		const build = (r: ReturnType<typeof input>) => () => {
			const model = splitModel({ ...r.viewed }, r.files);
			sinceModel(model, r.ans, r.view, { ...r.compared });
		};
		const model = splitModel(whole.viewed, whole.files);
		const m = sinceModel(model, whole.ans, whole.view, whole.compared);
		expect(m.partsOf(0).length).toBeGreaterThan(1);
		expect(m.parts(ID("ch0")).length).toBeGreaterThan(0);
		const { ratio } = bestCpuRatio(build(whole), () => {
			for (let k = 0; k < 4; k++) build(quarter)();
		});
		console.log(`sinceModel: ratio ${ratio.toFixed(2)}`);
		expect(ratio).toBeLessThan(2);
	});
});
