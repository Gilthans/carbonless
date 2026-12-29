import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FileHold, PageChapter, SplitPage } from "../../shared/chapters";
import {
	type LineRanges,
	normalize,
	size,
	union,
} from "../../shared/lineRanges";
import { clustersAfter, type SincePiece } from "../../shared/pieces";
import { reviewProgress } from "../../shared/progress";
import { sinceProgress, unitsOf } from "../../shared/rereview/sinceProgress";
import type {
	ClusterView,
	FileView,
	GoneWas,
	RereviewAnswer,
	ReviewView,
	SinceMark,
} from "../../shared/types";
import { countedUnits } from "../files/since";
import { readingOrder, splitModel, UNPLACED } from "./model";
import { chapter, file, fileLevel, ID, lines, split } from "./modelFixture";
import { type SincePart, sinceModel } from "./sinceModel";
import {
	type SincePartFile,
	sincePartFinishes,
	sincePartMarks,
} from "./sinceRuns";

/**
 * The invariant of the since placement (CAR-538): whatever the viewed
 * split, the compared split and the answer hold (rows no cluster has, a
 * row in two chapters, ids the viewed split lacks or holds as a parent,
 * forged `was`, owned lines past the cluster), every line of every since
 * piece is in exactly one part, every piece is on a page, the pages'
 * parts are a partition of the files' parts, and the pages' line totals
 * are the since view's, with Ignore whitespace on and off.
 *
 * Cases: 400, from fast-check's integers under a fixed seed (538), each
 * the seed of a small PRNG (mulberry32) that draws the whole case: the
 * same cases every run.
 */

const RUNS = { numRuns: 400, seed: 538 };

const VIEWED = ["a", "b", "c", "hk"].map((t) => ID(`v${t}`));
const PARENT = ID("vpar");
const SUB = ID("vsb");
const ELSEWHERE = ID("thr");
const PATHS = ["src/a.ts", "src/b.ts", "test/c.ts"];
const GONE_PATH = "src/gone.ts";

function mulberry32(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

type Case = {
	files: FileView[];
	viewed: PageChapter[];
	compared: SplitPage | null;
	answer: RereviewAnswer;
	view: ReviewView;
};

function draw(seed: number): Case {
	const rnd = mulberry32(seed);
	const int = (n: number) => Math.floor(rnd() * n);
	const ranges = (max: number, n = 3): LineRanges =>
		Array.from({ length: int(n + 1) }, () => {
			const s = int(max);
			return [s, s + 1 + int(6)] as [number, number];
		});

	const files: FileView[] = [];
	const answerFiles: RereviewAnswer["files"] = [];
	const marks: SinceMark[] = [];
	const nFiles = 1 + int(PATHS.length);
	for (let i = 0; i < nFiles; i++) {
		const path = PATHS[i] as string;
		const clusters: ClusterView[] = [];
		const engine: RereviewAnswer["files"][number]["clusters"] = [];
		const pieces: SincePiece[] = [];
		for (let j = 0; j < 1 + int(4); j++) {
			const key = `k${i}.${j}`;
			const r = int(4);
			const a = r === 0 ? 1 + int(4) : int(4);
			const o = 10 * j + 1;
			const n = r + a;
			const mark = int(5);
			const line = () => normalize(ranges(n, 2).map(([s]) => [s, s + 1]));
			clusters.push(
				lines(key, o, r, o, a, {
					...(mark === 1 ? { state: "reviewed" as const } : {}),
					...(mark === 2 ? { state: "crossed-off" as const } : {}),
					...(mark === 3
						? { reviewedLines: line(), crossedLines: line() }
						: {}),
					...(mark === 4 ? { reviewedLines: line() } : {}),
					...(int(4) === 0 ? { whitespaceOnly: true as const } : {}),
				}),
			);
			engine.push({ key, kind: int(3) === 0 ? "new" : "reworked" });
			// Its owned lines in one or two pieces; sometimes forged past it.
			const cut = n > 1 && int(2) === 0 ? 1 + int(n - 1) : n;
			const forged = int(10) === 0 ? 3 : 0;
			const spans: [number, number][] =
				cut < n
					? [
							[0, cut],
							[cut, n + forged],
						]
					: [[0, n + forged]];
			for (const [s, e] of spans) {
				const old: LineRanges = s < r ? [[o + s, o + Math.min(e, r)]] : [];
				const nu: LineRanges =
					Math.min(e, n) > Math.max(s, r)
						? [[o + Math.max(s, r) - r, o + Math.min(e, n) - r]]
						: [];
				const rest =
					int(3) === 0
						? {
								old: [[100 + 10 * j, 101 + 10 * j + int(3)]] as LineRanges,
								new: [],
							}
						: undefined;
				pieces.push({
					hunk: 0,
					line: pieces.length,
					key,
					owns: [[s, e]],
					old: rest ? union(old, rest.old) : old,
					new: nu,
					...(rest ? { rest } : {}),
					...(int(5) === 0 ? { whitespaceOnly: true as const } : {}),
				});
			}
			// A since-only piece keyed to it: removed lines beside it.
			if (int(3) === 0) {
				pieces.push({
					hunk: 0,
					line: pieces.length,
					key,
					owns: null,
					old: [[300 + 10 * j, 302 + 10 * j]],
					new: [],
					kind: "removed",
				});
			}
		}
		if (int(4) === 0) {
			clusters.push(fileLevel(`f${i}`));
			engine.push({ key: `f${i}`, kind: "reworked" });
		}
		// Gone clusters, their pieces since-only.
		for (let g = 0; g < int(3); g++) {
			const key = `g${i}.${g}`;
			engine.push({
				key,
				kind: "gone",
				...(int(5) === 0 ? {} : { was: wasOf(path) }),
			} as RereviewAnswer["files"][number]["clusters"][number]);
			pieces.push({
				hunk: 0,
				line: pieces.length,
				key,
				owns: null,
				old: [[500 + 10 * g, 503 + 10 * g]],
				new: [],
				kind: "removed",
				...(int(5) === 0 ? { whitespaceOnly: true as const } : {}),
			});
		}
		// No key: lines no cluster of either patch set claims.
		if (int(4) === 0) {
			pieces.push({
				hunk: 0,
				line: pieces.length,
				owns: null,
				old: [[700, 702]],
				new: [],
				kind: "reverted",
			});
		}
		files.push(file(i, path, clusters));
		answerFiles.push({
			index: i,
			path,
			conflict: false,
			clusters: engine,
			pieces,
			...(int(4) === 0 ? { fileLevelSince: true as const } : {}),
		} as RereviewAnswer["files"][number]);
		if (int(2) === 0) {
			marks.push({
				since: 1,
				path,
				reviewed: { old: ranges(720), new: ranges(30) },
				crossed: { old: ranges(720), new: [] },
			});
		}
	}
	// A gone file: its index past the snapshot's files.
	if (int(2) === 0) {
		const key = "gone.0";
		answerFiles.push({
			index: 9,
			path: GONE_PATH,
			conflict: false,
			clusters: [{ key, kind: "gone", was: wasOf(GONE_PATH) }],
			pieces: [
				{
					hunk: 0,
					line: 0,
					key,
					owns: null,
					old: [[1, 6]],
					new: [],
					kind: "removed",
				},
			],
		} as RereviewAnswer["files"][number]);
	}

	function wasOf(path: string): GoneWas {
		const kind = int(8);
		if (kind === 0) return { path, old: [9, 3], new: [-4, 2] };
		if (kind === 1) return { path: "src/../a.ts", old: [1, 4], new: [1, 1] };
		if (kind === 2) return { path, old: [0, 1], new: [0, 0] };
		const s = int(40);
		return { path, old: [s, s + int(5)], new: [s, s + int(5)] };
	}

	const holds = (max: number): FileHold[] =>
		[...PATHS, GONE_PATH]
			.filter(() => int(2) === 0)
			.map((path) => ({
				path,
				...(int(3) > 0 ? { old: ranges(max) } : {}),
				...(int(3) > 0 ? { new: ranges(max) } : {}),
			}));
	const viewed: PageChapter[] = VIEWED.filter(() => int(3) > 0).map((id) =>
		chapter(id, holds(45), {
			...(id.startsWith("vhk") ? { housekeeping: true as const } : {}),
			...(int(6) === 0 ? { emptied: true as const } : {}),
		}),
	);
	if (int(2) === 0) {
		viewed.splice(int(viewed.length + 1), 0, {
			...chapter(PARENT, holds(45)),
			chapters: [chapter(SUB, holds(45))],
		});
	}
	const comparedIds = [...VIEWED, PARENT, SUB, ELSEWHERE, "NOT-AN-ID"];
	const compared =
		int(6) === 0
			? null
			: split(
					comparedIds
						.filter(() => int(3) > 0)
						.sort(() => rnd() - 0.5)
						.map((id) => chapter(id, holds(45))),
				);
	const answer = {
		from: 1,
		toHead: "h2",
		toRevision: "r2",
		shape: {},
		interdiff: int(6) === 0 ? "unavailable" : "available",
		files: answerFiles,
	} as unknown as RereviewAnswer;
	if (answer.interdiff === "unavailable") {
		for (const f of answer.files) delete f.pieces;
	}
	const view = {
		revision: "r2",
		patchset: 2,
		files,
		progress: reviewProgress(files),
		sinceMarks: marks,
	} as ReviewView;
	return { files, viewed, compared, answer, view };
}

const caseArb = fc.integer().map(draw);

function check({ files, viewed, compared, answer, view }: Case) {
	const sp = split(viewed);
	const model = splitModel(sp, files);
	const m = sinceModel(model, answer, view, compared);
	const ranks = new Map(readingOrder(sp).map((p) => [p.chapter.id, p.at]));
	const rankOf = (c: string) =>
		c === UNPLACED ? Infinity : (ranks.get(c) ?? Infinity);
	const viewedParents = new Set(
		viewed.filter((c) => (c.chapters ?? []).length > 0).map((c) => c.id),
	);
	const viewedIds = new Set(
		viewed.flatMap((c) => [c.id, ...(c.chapters ?? []).map((s) => s.id)]),
	);
	const clusterKeys = new Map(
		files.map((f) => [f.index, new Set(f.clusters.map((c) => c.key))]),
	);

	// Every piece is on a page; every line of it in exactly one part.
	for (const f of answer.files) {
		const parts = m.partsOf(f.index);
		const owned = new Map<string, LineRanges>();
		(f.pieces ?? []).forEach((p, k) => {
			const on = m.chapterOfPiece(f.index, k);
			expect(on.length).toBeGreaterThan(0);
			const wholeIn = parts.filter((x) => x.whole.includes(k)).length;
			const restIn = parts.filter((x) => x.rests.includes(k)).length;
			const isOwning =
				p.owns !== null &&
				p.key !== undefined &&
				(clusterKeys.get(f.index)?.has(p.key) ?? false);
			if (!isOwning) {
				expect(on).toHaveLength(1);
				expect(wholeIn).toBe(1);
				expect(restIn).toBe(0);
				const engine = f.clusters.find((c) => c.key === p.key);
				if (engine?.kind === "gone") {
					const at = on[0] as string;
					if (at !== UNPLACED) {
						expect(viewedIds.has(at)).toBe(true);
						expect(viewedParents.has(at)).toBe(false);
					}
				}
			} else {
				// Cut into `pieces`, never whole; its rest with exactly one part.
				expect(wholeIn).toBe(0);
				expect(restIn).toBe(p.rest ? 1 : 0);
				expect(on).toEqual([...on].sort((a, b) => rankOf(a) - rankOf(b)));
				const key = p.key as string;
				owned.set(key, union(owned.get(key) ?? [], p.owns ?? []));
			}
		});
		// The parts' pieces of each key: disjoint, and every owned line.
		for (const [key, want] of owned) {
			const got = parts.flatMap((x) =>
				x.pieces.filter((y) => y.key === key).map((y) => y.owns),
			);
			const sum = got.reduce((n, r) => n + size(normalize(r)), 0);
			const joined = normalize(got.flat());
			expect(sum).toBe(size(joined));
			expect(joined).toEqual(normalize(want));
		}
	}

	// The pages' parts are a partition of the files' parts.
	const pages = [...model.chapters.map((c) => c.chapter.id), UNPLACED];
	const onPages = pages.flatMap((p) => m.parts(p));
	const fromFiles = answer.files
		.map((f) => f.index)
		.filter((i, k, all) => all.indexOf(i) === k)
		.flatMap((i) => m.partsOf(i));
	expect(new Set(onPages).size).toBe(onPages.length);
	expect(new Set<SincePart>(onPages)).toEqual(new Set<SincePart>(fromFiles));

	// The pages' totals are the since view's; nothing left to read on the
	// pages exactly when nothing is left in the since view.
	for (const ws of [false, true]) {
		const whole = sinceProgress(
			countedUnits(unitsOf(answer, view), ws).units,
		).lines;
		const sums = pages
			.map((p) => m.progress(p, "lines", ws).lines)
			.reduce(
				(n, l) => ({
					total: n.total + l.total,
					open: n.open + l.total - l.reviewed - l.crossedOff,
				}),
				{ total: 0, open: 0 },
			);
		expect(sums.total).toBe(whole.total);
		const open = whole.total - whole.reviewed - whole.crossedOff;
		expect(sums.open).toBeLessThanOrEqual(open);
		expect(sums.open > 0).toBe(open > 0);
	}
	// Every unit of a since view done reads done on every page, and back.
	const unitsDone = unitsOf(answer, view).every(
		(u) => u.state !== "unreviewed",
	);
	const pagesDone = onPages.every((p) =>
		p.units.every((u) => u.state !== "unreviewed"),
	);
	expect(pagesDone).toBe(unitsDone);
}

/**
 * A since page's card (CAR-538) reads finished exactly when its part's
 * units have nothing open (what the bar and the strip count), now and
 * after its own "mark all", judged against the model rebuilt from the
 * saved marks: never a card folded while its part reads open.
 */
function checkCards({ files, viewed, compared, answer, view }: Case) {
	const model = splitModel(split(viewed), files);
	const m = sinceModel(model, answer, view, compared);
	const open = (part: SincePart | undefined) =>
		part === undefined || part.units.some((u) => u.state === "unreviewed");
	for (const f of answer.files) {
		const viewed = files.find((x) => x.index === f.index);
		if (!viewed) continue;
		const parts = m.partsOf(f.index);
		const cardFile: SincePartFile = {
			clusters: viewed.clusters,
			pieces: f.pieces ?? [],
			marks: view.sinceMarks,
			since: 1,
			path: f.path,
			interdiff: answer.interdiff === "available",
			parts,
			after: (clusters, marks) => m.partsAfter(f.index, clusters, marks),
		};
		parts.forEach((part, at) => {
			const left = sinceProgress(part.units).clusters;
			expect(sincePartFinishes(cardFile, part, [])).toBe(
				left.total === left.reviewed + left.crossedOff,
			);
			for (const state of ["reviewed", "crossed-off"] as const) {
				const changes = sincePartMarks(cardFile, part, state);
				const key = `since:1:${f.path}`;
				const mark = [...changes].reverse().find((c) => c.key === key);
				const saved = {
					...view,
					files: files.map((x) =>
						x.index === f.index
							? { ...x, clusters: clustersAfter(x.clusters, changes) }
							: x,
					),
					sinceMarks: mark?.sinceMark
						? [
								...(view.sinceMarks ?? []).filter((x) => x.path !== f.path),
								mark.sinceMark,
							]
						: view.sinceMarks,
				} as ReviewView;
				const after = sinceModel(model, answer, saved, compared).partsOf(
					f.index,
				)[at];
				expect(after?.chapter).toBe(part.chapter);
				expect(sincePartFinishes(cardFile, part, changes)).toBe(!open(after));
			}
		});
	}
}

describe("sinceModel's invariant", () => {
	it("a card reads finished exactly when its part has nothing open, now and after its mark all", () => {
		fc.assert(fc.property(caseArb, checkCards), RUNS);
	});

	it("places every since piece once and adds up to the since view, for any split, compared split and answer", () => {
		fc.assert(fc.property(caseArb, check), RUNS);
	});

	it("draws the forged shapes it claims to", () => {
		// Each forged shape is drawn in some of the cases (a floor of 5%).
		const cases = fc.sample(caseArb, {
			numRuns: RUNS.numRuns,
			seed: RUNS.seed,
		});
		const share = (f: (c: Case) => boolean) =>
			cases.filter(f).length / cases.length;
		const pieces = (c: Case) => c.answer.files.flatMap((f) => f.pieces ?? []);
		const wases = (c: Case) =>
			c.answer.files.flatMap((f) =>
				f.clusters.flatMap((x) => (x.was ? [x.was] : [])),
			);
		const ids = (c: Case) => c.compared?.chapters.map((x) => x.id) ?? [];
		for (const [name, f] of [
			[
				"owns past its cluster",
				(c: Case) =>
					c.answer.files.some((f) =>
						(f.pieces ?? []).some((p) => {
							const n = c.files[f.index]?.clusters.find(
								(x) => x.key === p.key,
							)?.lines;
							return n !== undefined && (p.owns?.at(-1)?.[1] ?? 0) > n;
						}),
					),
			],
			[
				"a reversed was",
				(c: Case) => wases(c).some((w) => w.old[0] > w.old[1]),
			],
			["a `..` path", (c: Case) => wases(c).some((w) => w.path.includes(".."))],
			["an id the viewed split lacks", (c: Case) => ids(c).includes(ELSEWHERE)],
			[
				"a parent id",
				(c: Case) =>
					ids(c).includes(PARENT) && c.viewed.some((x) => x.id === PARENT),
			],
			["no compared split", (c: Case) => c.compared === null],
			["no interdiff", (c: Case) => c.answer.interdiff === "unavailable"],
			["a gone file", (c: Case) => c.answer.files.some((f) => f.index === 9)],
			[
				"an unkeyed piece",
				(c: Case) => pieces(c).some((p) => p.key === undefined),
			],
			["a piece with a rest", (c: Case) => pieces(c).some((p) => p.rest)],
		] as const) {
			expect(share(f), name).toBeGreaterThan(0.05);
		}
	});
});
