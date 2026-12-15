import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu";
import type { FileHold, PageChapter } from "../../shared/chapters";
import type { FileView } from "../../shared/types";
import { splitModel } from "./model";
import { chapter, file, lines, split } from "./modelFixture";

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
		chapter(`ch${k}`, files),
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
		expect(ratio).toBeLessThan(2);
	});
});
