import { describe, expect, it } from "vitest";
import { bestCpuRatio, repeat } from "../../../../test/cpu";
import {
	buildGlossaryIndex,
	type GlossaryEntry,
	matchText,
} from "../../../shared/glossary";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	FileView,
} from "../../../shared/types";
import {
	lineMatcher,
	placeSearch,
	placeSnippet,
	shownPlaces,
	USED_IN_SHOWN,
	type UsedInFile,
	usedInCount,
	usedInPlaces,
	usedInSummary,
} from "./usedInPlaces";

const entry = (id: string, term: string, synonyms: string[] = []) =>
	({
		id,
		term,
		synonyms,
		definition: "",
		by: "human",
		books: [],
	}) satisfies GlossaryEntry;

const ENTRIES = [
	entry("role", "Role"),
	entry("rolemap", "RoleMap", ["roster"]),
	entry("entity", "Entity"),
];
const INDEX = buildGlossaryIndex(ENTRIES);

const file = (index: number, over: Partial<FileView> = {}): FileView => ({
	index,
	path: `src/f${index}.ts`,
	status: "modified",
	binary: false,
	submodule: false,
	additions: 0,
	deletions: 0,
	done: false,
	reviewed: false,
	crossedOff: false,
	clusters: [],
	...over,
});

const ctx = (oldNo: number, newNo: number, text: string): DiffLine => ({
	kind: "context",
	oldNo,
	newNo,
	text,
});
const del = (oldNo: number, text: string): DiffLine => ({
	kind: "del",
	oldNo,
	text,
});
const add = (newNo: number, text: string): DiffLine => ({
	kind: "add",
	newNo,
	text,
});

const hunksOf = (lines: DiffLine[], newStart = 1): FileHunks => ({
	newLineCount: 100,
	hunks: [
		{
			oldStart: newStart,
			oldCount: lines.filter((l) => l.kind !== "add").length,
			newStart,
			newCount: lines.filter((l) => l.kind !== "del").length,
			lines,
		},
	],
});

const search = (
	files: FileView[],
	hunks: Map<number, FileHunks>,
	id: string,
	opts: {
		context?: Map<number, DiffLine[]>;
		since?: boolean;
		gone?: ReadonlySet<number>;
	} = {},
) =>
	usedInPlaces(
		files,
		(f) => hunks.get(f.index),
		(f) => opts.context?.get(f.index) ?? [],
		lineMatcher(INDEX),
		id,
		opts.since ?? false,
		opts.gone,
	);

const rows = (found: UsedInFile[]) =>
	found.flatMap((f) =>
		f.places.map((p) => `${f.path} ${p.side}:${p.line} ${p.text}`),
	);

describe("usedInPlaces", () => {
	it("finds the entry on both sides: a removed line on its old number, an added one on its new", () => {
		const f = file(0);
		const hunks = new Map([
			[
				0,
				hunksOf(
					[del(3, "const r = Role.of(x)"), add(3, "const r = new Role(x)")],
					3,
				),
			],
		]);
		expect(rows(search([f], hunks, "role"))).toEqual([
			"src/f0.ts LEFT:3 const r = Role.of(x)",
			"src/f0.ts RIGHT:3 const r = new Role(x)",
		]);
	});

	it("counts a context line once, on its new line, and an expanded context line too", () => {
		const f = file(0);
		const hunks = new Map([
			[
				0,
				hunksOf(
					[ctx(10, 12, "// a Role here"), add(13, "x"), ctx(11, 14, "y")],
					12,
				),
			],
		]);
		// Expanded context: line 2 before the hunk, and line 12 again (inside
		// the hunk: ignored, never twice).
		const context = new Map([
			[0, [ctx(2, 2, "import { Role }"), ctx(10, 12, "// a Role here")]],
		]);
		expect(rows(search([f], hunks, "role", { context }))).toEqual([
			"src/f0.ts RIGHT:2 import { Role }",
			"src/f0.ts RIGHT:12 // a Role here",
		]);
	});

	it("a synonym counts, marked where it sits", () => {
		const hunks = new Map([[0, hunksOf([add(1, "const x = roster.get()")])]]);
		const found = search([file(0)], hunks, "rolemap");
		expect(found[0]?.places[0]?.marks).toEqual([{ from: 10, to: 16 }]);
	});

	it("the longest match wins: RoleMap's words aren't Role's", () => {
		const hunks = new Map([
			[0, hunksOf([add(1, "new RoleMap()"), add(2, "a Role and a role_map")])],
		]);
		expect(rows(search([file(0)], hunks, "role"))).toEqual([
			"src/f0.ts RIGHT:2 a Role and a role_map",
		]);
		expect(rows(search([file(0)], hunks, "rolemap"))).toEqual([
			"src/f0.ts RIGHT:1 new RoleMap()",
			"src/f0.ts RIGHT:2 a Role and a role_map",
		]);
		// The places are exactly the underlines: matchText over the whole glossary.
		const line2 = search([file(0)], hunks, "role")[0]?.places[0];
		expect(line2?.marks).toEqual(
			matchText(INDEX, "a Role and a role_map")
				.filter((m) => m.entry === "role")
				.map(({ from, to }) => ({ from, to })),
		);
	});

	it("several matches on one line are one place with several marks", () => {
		const hunks = new Map([[0, hunksOf([add(1, "Entity to Entity")])]]);
		const found = search([file(0)], hunks, "entity");
		expect(usedInCount(found)).toEqual({ places: 1, files: 1 });
		expect(found[0]?.places[0]?.marks).toHaveLength(2);
	});

	it("without hunks: the full diff searches the clusters' changed lines; the since view nothing", () => {
		const c: ClusterView = {
			key: "k",
			kind: "lines",
			oldStart: 4,
			oldCount: 1,
			newStart: 4,
			newCount: 1,
			removed: ["old Entity"],
			added: ["new Entity"],
			lines: 2,
			state: "unreviewed",
		};
		const f = file(0, { clusters: [c] });
		expect(rows(search([f], new Map(), "entity"))).toEqual([
			"src/f0.ts LEFT:4 old Entity",
			"src/f0.ts RIGHT:4 new Entity",
		]);
		expect(search([f], new Map(), "entity", { since: true })).toEqual([]);
	});

	it("the since view: its hunks' lines only, its removed lines on the earlier patch set's numbers", () => {
		const c: ClusterView = {
			key: "k",
			kind: "lines",
			oldStart: 1,
			oldCount: 0,
			newStart: 1,
			newCount: 1,
			removed: [],
			added: ["full diff's Entity"],
			lines: 1,
			state: "unreviewed",
		};
		const f = file(0, { clusters: [c] });
		const since = new Map([
			[0, hunksOf([del(7, "was an Entity"), add(7, "now an Entity")], 7)],
		]);
		expect(rows(search([f], since, "entity", { since: true }))).toEqual([
			"src/f0.ts LEFT:7 was an Entity",
			"src/f0.ts RIGHT:7 now an Entity",
		]);
	});

	it("the since view's removed rows: shown as the view numbers them, linked by their base line, else as the compared patch set's line, else nowhere", () => {
		const hunks = new Map([
			[
				0,
				hunksOf(
					[
						// In the base (line 42), numbered 52 in the compared patch set.
						{ kind: "del", oldNo: 52, baseNo: 42, text: "a RoleMap kept" },
						// Only the compared patch set had it: its RIGHT line 3 there.
						{
							kind: "del",
							oldNo: 3,
							baseNo: null,
							psNo: 3,
							text: "early RoleMap",
						},
						// Neither (a rename since): no landing reaches it.
						{ kind: "del", oldNo: 9, baseNo: null, text: "lost RoleMap" },
						add(60, "new RoleMap"),
					],
					50,
				),
			],
		]);
		const places = search([file(0)], hunks, "rolemap", { since: true })[0]
			?.places;
		expect(places?.map((p) => ({ shown: p.shown, target: p.target }))).toEqual([
			{ shown: 52, target: { side: "LEFT", line: 42 } },
			{ shown: 3, target: { side: "RIGHT", line: 3, earlier: true } },
			{ shown: 9, target: null },
			{ shown: 60, target: { side: "RIGHT", line: 60 } },
		]);
		// The full diff's LEFT is the base already: as numbered.
		const full = search(
			[file(0)],
			new Map([[0, hunksOf([del(52, "a RoleMap kept")], 52)]]),
			"rolemap",
		)[0]?.places[0];
		expect(full).toMatchObject({
			shown: 52,
			target: { side: "LEFT", line: 52 },
		});
	});

	it("each place carries its line's kind on the diff: added, removed, context (hunks, expanded context, the full diff's clusters)", () => {
		const kinds = (found: UsedInFile[]) =>
			found.flatMap((f) =>
				f.places.map((p) => `${p.side}:${p.line} ${p.kind}`),
			);
		const hunks = new Map([
			[
				0,
				hunksOf(
					[
						ctx(3, 3, "an Entity around"),
						del(4, "old Entity"),
						add(4, "new Entity"),
					],
					3,
				),
			],
		]);
		// Expanded context below the hunk: context too.
		const context = new Map([[0, [ctx(20, 20, "far Entity")]]]);
		expect(kinds(search([file(0)], hunks, "entity", { context }))).toEqual([
			"RIGHT:3 context",
			"LEFT:4 del",
			"RIGHT:4 add",
			"RIGHT:20 context",
		]);
		// Before the hunks arrive: the full diff's clusters' lines.
		const c: ClusterView = {
			key: "k",
			kind: "lines",
			oldStart: 7,
			oldCount: 1,
			newStart: 7,
			newCount: 1,
			removed: ["was Entity"],
			added: ["is Entity"],
			lines: 2,
			state: "unreviewed",
		};
		expect(
			kinds(search([file(0, { clusters: [c] })], new Map(), "entity")),
		).toEqual(["LEFT:7 del", "RIGHT:7 add"]);
	});

	it("the since view: a place's kind is the interdiff's (its added and removed rows), its context context", () => {
		const since = new Map([
			[
				0,
				hunksOf(
					[
						ctx(6, 6, "kept Entity"),
						{ kind: "del", oldNo: 7, baseNo: null, text: "was an Entity" },
						add(7, "now an Entity"),
					],
					6,
				),
			],
		]);
		expect(
			search([file(0)], since, "entity", { since: true })[0]?.places.map(
				(p) => p.kind,
			),
		).toEqual(["context", "del", "add"]);
	});

	it("the since view's gone files are searched and marked gone", () => {
		const hunks = new Map([
			[
				5,
				hunksOf(
					[
						{ ...del(2, "old Entity"), baseNo: null, psNo: 2 },
						ctx(3, 2, "an Entity kept"),
					],
					2,
				),
			],
		]);
		const found = search([file(5)], hunks, "entity", {
			since: true,
			gone: new Set([5]),
		});
		expect(found[0]).toMatchObject({ index: 5, gone: true });
		// Each carries its line, as any file's (CAR-515).
		expect(found[0]?.places.map((p) => p.target)).toEqual([
			{ side: "RIGHT", line: 2, earlier: true },
			{ side: "RIGHT", line: 2 },
		]);
	});

	it("groups by file in the order given (the tree's), leaving out files without a place, binaries and submodules", () => {
		const files = [
			file(2, { path: "b/z.ts" }),
			file(0, { path: "a.ts" }),
			file(1, { path: "c.png", binary: true }),
			file(3, { path: "d.ts" }),
		];
		const hunks = new Map([
			[2, hunksOf([add(1, "Entity")])],
			[0, hunksOf([add(1, "Entity"), add(2, "an Entity")])],
			[1, hunksOf([add(1, "Entity")])],
			[3, hunksOf([add(1, "nothing")])],
		]);
		const found = search(files, hunks, "entity");
		expect(found.map((f) => f.path)).toEqual(["b/z.ts", "a.ts"]);
		expect(usedInCount(found)).toEqual({ places: 3, files: 2 });
		expect(usedInSummary(usedInCount(found))).toBe("3 places · 2 files");
		expect(usedInSummary({ places: 1, files: 1 })).toBe("1 place · 1 file");
	});
});

describe("placeSearch", () => {
	const f = { path: "a/b&line=9#x.ts" };
	it("links a place by its target, in the comparison on screen (no ps, head or from)", () => {
		expect(
			placeSearch(f, { target: { side: "LEFT", line: 42 } }, undefined),
		).toEqual({ path: f.path, line: 42, side: "LEFT" });
	});
	it("a line only the compared patch set had lands as a moved line on its head; without the head, nowhere", () => {
		const head = "a".repeat(40);
		const earlier = {
			target: { side: "RIGHT" as const, line: 3, earlier: true as const },
		};
		expect(placeSearch(f, earlier, head)).toEqual({
			path: f.path,
			line: 3,
			side: "RIGHT",
			moved: true,
			commit: head,
		});
		expect(placeSearch(f, earlier, undefined)).toBeNull();
	});
	it("no target: no link", () => {
		expect(placeSearch(f, { target: null }, undefined)).toBeNull();
	});
	it("a gone file's place carries its line, as any file's (CAR-515); one no landing reaches opens the file", () => {
		const g = { ...f, gone: true as const };
		const head = "a".repeat(40);
		expect(
			placeSearch(g, { target: { side: "RIGHT", line: 4 } }, head),
		).toEqual({ path: f.path, line: 4, side: "RIGHT" });
		expect(
			placeSearch(
				g,
				{ target: { side: "RIGHT", line: 3, earlier: true } },
				head,
			),
		).toEqual({
			path: f.path,
			line: 3,
			side: "RIGHT",
			moved: true,
			commit: head,
		});
		expect(placeSearch(g, { target: null }, head)).toEqual({ path: f.path });
		expect(
			placeSearch(
				g,
				{ target: { side: "RIGHT", line: 3, earlier: true } },
				undefined,
			),
		).toEqual({ path: f.path });
	});
});

describe("shownPlaces", () => {
	const of = (n: number): UsedInFile => ({
		index: 0,
		path: "a.ts",
		places: Array.from({ length: n }, (_, i) => ({
			side: "RIGHT" as const,
			line: i + 1,
			shown: i + 1,
			kind: "add" as const,
			target: { side: "RIGHT" as const, line: i + 1 },
			text: "Entity",
			marks: [{ from: 0, to: 6 }],
		})),
	});

	it("shows up to five, then the first five and +N more; expanded, all", () => {
		expect(shownPlaces(of(USED_IN_SHOWN), false)).toMatchObject({ more: 0 });
		expect(shownPlaces(of(USED_IN_SHOWN), false).shown).toHaveLength(5);
		const eight = shownPlaces(of(8), false);
		expect(eight.shown.map((p) => p.line)).toEqual([1, 2, 3, 4, 5]);
		expect(eight.more).toBe(3);
		expect(shownPlaces(of(8), true)).toMatchObject({ more: 0 });
		expect(shownPlaces(of(8), true).shown).toHaveLength(8);
	});
});

describe("placeSnippet", () => {
	it("drops the indent, the marks moving with the text", () => {
		expect(
			placeSnippet({
				text: "\t\tnew Entity()",
				marks: [{ from: 6, to: 12 }],
			}),
		).toEqual({ text: "new Entity()", marks: [{ from: 4, to: 10 }] });
	});

	it("starts a little before a match far into a long line, behind …", () => {
		const text = `${"x".repeat(80)} Entity`;
		const { text: cut, marks } = placeSnippet({
			text,
			marks: [{ from: 81, to: 87 }],
		});
		expect(cut.startsWith("…")).toBe(true);
		expect(cut.slice(marks[0]?.from, marks[0]?.to)).toBe("Entity");
		expect(cut.length).toBeLessThan(30);
	});
});

describe("usedInPlaces' cost", () => {
	it("grows with the review's lines: 4x the lines in about 4x the CPU", () => {
		// Each line distinct (no matcher cache across sides): a fresh
		// matcher per run, so both sides match every line.
		const review = (files: number, seed: string) => {
			const fs: FileView[] = [];
			const hunks = new Map<number, FileHunks>();
			for (let i = 0; i < files; i++) {
				fs.push(file(i));
				hunks.set(
					i,
					hunksOf(
						Array.from({ length: 200 }, (_, j) =>
							j % 3 === 0
								? del(j, `${seed} ${i} ${j} const old = Role.of(entity)`)
								: add(j, `${seed} ${i} ${j} return roleMap.get(Entity)`),
						),
					),
				);
			}
			return () =>
				usedInPlaces(
					fs,
					(f) => hunks.get(f.index),
					() => [],
					(text) => matchText(INDEX, text),
					"entity",
					true,
				);
		};
		const long = review(40, "l");
		const short = review(10, "s");
		// One pass over the lines is about 1x; a pass per file (or per
		// place) reads 4x and more. Limit 2 (test/cpu.ts).
		const { ratio } = bestCpuRatio(long, repeat(4, short));
		console.info(`usedInPlaces: 4x the lines in ${ratio.toFixed(2)}x the CPU`);
		expect(ratio).toBeLessThan(2);
		expect(usedInCount(long())).toEqual({ places: 40 * 200, files: 40 });
	});
});
