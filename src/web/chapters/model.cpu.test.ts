import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu";
import type { FileHold, PageChapter } from "../../shared/chapters";
import type { FileView } from "../../shared/types";
import { splitModel } from "./model";
import { chapter, file, ID, lines, split } from "./modelFixture";

/**
 * Building the model is linear in the files' rows and the holds' ranges
 * (Review Focus 4: 117 files, 40 chapters, 20,000 ranges): 4x the files
 * and ranges against four runs of the quarter (test/cpu.ts: linear ~1x,
 * quadratic ~4x).
 */

const CHAPTERS = 10;
const CLUSTERS = 40;

function review(n: number) {
	const files: FileView[] = [];
	const holds: FileHold[][] = Array.from({ length: CHAPTERS }, () => []);
	for (let i = 0; i < n; i++) {
		const path = `src/f${i}.ts`;
		const clusters = Array.from({ length: CLUSTERS }, (_, j) =>
			lines(`k${i}.${j}`, 10 + j * 10, 3, 10 + j * 10, 3),
		);
		files.push(file(i, path, clusters));
		const per = Array.from(
			{ length: CHAPTERS },
			(): FileHold => ({
				path,
				old: [],
				new: [],
			}),
		);
		for (let j = 0; j < CLUSTERS; j++) {
			const s = 10 + j * 10;
			per[(i + j) % CHAPTERS]?.old?.push([s, s + 3]);
			per[(i + j + 1) % CHAPTERS]?.new?.push([s, s + 2]);
		}
		for (const [k, h] of per.entries()) holds[k]?.push(h);
	}
	const chapters: PageChapter[] = holds.map((files, k) =>
		chapter(ID(`ch${k}`), files),
	);
	return { sp: split(chapters), files };
}

describe("splitModel's cost", () => {
	it("scales linearly with the files and the holds' ranges", () => {
		const whole = review(120);
		const quarter = review(30);
		// A new split object each run: nothing comes from the model's cache.
		const build = (r: ReturnType<typeof review>) => () =>
			splitModel({ ...r.sp }, r.files);
		expect(build(whole)().unplaced?.parts).toHaveLength(120);
		const { ratio } = bestCpuRatio(build(whole), () => {
			for (let k = 0; k < 4; k++) build(quarter)();
		});
		console.log(`files: ratio ${ratio.toFixed(2)}`);
		expect(ratio).toBeLessThan(2);
	});

	it("scales linearly with one file's clusters, holds and marks", () => {
		// One file: a cost quadratic inside a file (a whole file's holds
		// through lineRanges' subtract/intersect, a piece's marks) is 4x on
		// the large side only. Some clusters carry marks by lines, some a
		// whole mark with lines crossed off, so a piece's state is read too.
		const one = (n: number) => {
			const clusters = Array.from({ length: n }, (_, j) => {
				const s = 10 + j * 10;
				return lines(`k${j}`, s, 3, s, 3, {
					...(j % 3 === 0
						? {
								reviewedLines: [
									[0, 1],
									[4, 5],
								],
								crossedLines: [[2, 3]],
							}
						: {}),
					...(j % 5 === 1 ? { state: "reviewed", crossedLines: [[1, 2]] } : {}),
				});
			});
			const holds: FileHold[] = Array.from({ length: CHAPTERS }, () => ({
				path: "src/one.ts",
				old: [],
				new: [],
			}));
			for (let j = 0; j < n; j++) {
				const s = 10 + j * 10;
				holds[j % CHAPTERS]?.old?.push([s, s + 3]);
				holds[(j + 1) % CHAPTERS]?.new?.push([s, s + 2]);
			}
			const sp = split(holds.map((h, k) => chapter(ID(`ch${k}`), [h])));
			return { sp, files: [file(0, "src/one.ts", clusters)] };
		};
		const whole = one(4000);
		const quarter = one(1000);
		const build = (r: ReturnType<typeof one>) => () =>
			splitModel({ ...r.sp }, r.files);
		expect(build(whole)().partsOf(0)).toHaveLength(CHAPTERS + 1);
		const result = bestCpuRatio(build(whole), () => {
			for (let k = 0; k < 4; k++) build(quarter)();
		});
		console.log(`one file: ratio ${result.ratio.toFixed(2)}`);
		expect(result.ratio).toBeLessThan(2);
	});
});
