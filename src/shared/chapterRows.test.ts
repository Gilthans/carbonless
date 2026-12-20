import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { diffRows, lineCount, meet, minus, touches } from "./chapterRows";
import { intersect, type LineRanges, normalize, subtract } from "./lineRanges";
import type { Cluster, ReviewView } from "./types";

const cluster = (c: Partial<Cluster>): Cluster => ({
	key: "k",
	kind: "lines",
	oldStart: 0,
	oldCount: 0,
	newStart: 0,
	newCount: 0,
	removed: [],
	added: [],
	lines: 0,
	...c,
});

describe("diffRows", () => {
	it("a cluster's removed lines come before its added lines", () => {
		const d = diffRows([
			{
				path: "a.ts",
				clusters: [
					cluster({
						oldStart: 3,
						newStart: 3,
						removed: ["x", "y"],
						added: ["z"],
					}),
					cluster({ oldStart: 9, newStart: 8, added: ["w"] }),
				],
			},
		]);
		expect(d.get("a.ts")).toEqual({
			order: [
				{ side: "old", line: 3 },
				{ side: "old", line: 4 },
				{ side: "new", line: 3 },
				{ side: "new", line: 8 },
			],
			old: [[3, 5]],
			new: [
				[3, 4],
				[8, 9],
			],
		});
	});

	it("a file-level change is old-side line 0", () => {
		const d = diffRows([
			{ path: "b.bin", clusters: [cluster({ kind: "file", label: "Binary" })] },
			{ path: "a.ts", clusters: [] },
		]);
		expect(d.get("b.bin")).toEqual({
			order: [{ side: "old", line: 0 }],
			old: [[0, 1]],
			new: [],
		});
		expect([...d.keys()]).toEqual(["b.bin", "a.ts"]);
	});

	it("merges a file-level row with lines from 1 (normalized)", () => {
		const d = diffRows([
			{
				path: "a.sh",
				clusters: [
					cluster({ kind: "file", label: "Mode changed" }),
					cluster({ oldStart: 1, newStart: 1, removed: ["x", "y"] }),
				],
			},
		]);
		expect(d.get("a.sh")?.old).toEqual([[0, 3]]);
		expect(lineCount(d.get("a.sh") ?? {})).toBe(2);
	});

	it("a path listed twice is one file, its rows merged", () => {
		const d = diffRows([
			{ path: "a.ts", clusters: [cluster({ newStart: 5, added: ["a"] })] },
			{ path: "b.ts", clusters: [] },
			{ path: "a.ts", clusters: [cluster({ newStart: 1, added: ["b"] })] },
		]);
		expect([...d.keys()]).toEqual(["a.ts", "b.ts"]);
		expect(d.get("a.ts")).toEqual({
			order: [
				{ side: "new", line: 5 },
				{ side: "new", line: 1 },
			],
			old: [],
			new: [
				[1, 2],
				[5, 6],
			],
		});
	});

	it("takes a ReviewView's files as they are (the page's call)", () => {
		// Compile-time: a FileView[] is what diffRows takes, unchanged.
		const files: Parameters<typeof diffRows>[0] = [] as ReviewView["files"];
		const view = { files: [] } as unknown as ReviewView;
		expect(diffRows(view.files).size).toBe(files.length);
	});
});

/** Ranges as a caller might build them: unsorted, overlapping, touching, empty. */
const loose = fc.array(
	fc
		.tuple(fc.nat(60), fc.integer({ min: -2, max: 8 }))
		.map(([s, n]): [number, number] => [s, s + n]),
	{ maxLength: 8 },
);
const tidy = loose.map((r) => normalize(r));
const anyRanges = fc.oneof(loose, tidy);

describe("minus, meet and lineCount", () => {
	it("equal lineRanges' subtract and intersect on any ranges", () => {
		fc.assert(
			fc.property(anyRanges, anyRanges, (a, b) => {
				expect(minus(a, b)).toEqual(subtract(a, b));
				expect(meet(a, b)).toEqual(intersect(a, b));
			}),
			{ numRuns: 3000, seed: 536 },
		);
	});

	it("are right on unsorted input", () => {
		const a: LineRanges = [
			[5, 7],
			[0, 2],
		];
		expect(minus(a, [[0, 1]])).toEqual([
			[1, 2],
			[5, 7],
		]);
		expect(meet(a, [[0, 1]])).toEqual([[0, 1]]);
		expect(
			lineCount({
				old: [
					[5, 6],
					[0, 1],
				],
			}),
		).toBe(1);
		expect(
			lineCount({
				new: [
					[1, 3],
					[2, 4],
				],
			}),
		).toBe(3);
	});
});

describe("chapterRows' imports", () => {
	it("reach no node: module and nothing under src/server (the page imports it)", () => {
		const builtin = new Set(builtinModules);
		const server = join(import.meta.dirname, "..", "server");
		const seen = new Set<string>();
		const visit = (file: string) => {
			if (seen.has(file)) return;
			seen.add(file);
			const text = readFileSync(file, "utf8");
			// `import … from`, `export … from` and a bare `import "…"`; not
			// `import type` / `export type`, which leave nothing at run time.
			for (const [, spec] of text.matchAll(
				/^(?:import|export)\s+(?!type\b)(?:[^;]*?from\s+)?"([^"]+)";/gms,
			)) {
				const name = spec as string;
				expect(name.startsWith("node:"), `${file}: ${name}`).toBe(false);
				expect(builtin.has(name), `${file}: ${name}`).toBe(false);
				if (name.startsWith(".")) {
					const target = join(dirname(file), name.replace(/\.js$/, ".ts"));
					expect(
						relative(server, target).startsWith(".."),
						`${file}: ${name}`,
					).toBe(true);
					visit(target);
				} else {
					expect(name.includes("/server/"), `${file}: ${name}`).toBe(false);
				}
			}
		};
		visit(join(import.meta.dirname, "chapterRows.ts"));
		expect(seen.size).toBeGreaterThan(1);
	});
});

describe("touches", () => {
	it("is whether meet is not empty, for any ranges against a normalized side", () => {
		fc.assert(
			fc.property(anyRanges, anyRanges, (a, b) => {
				const side = normalize(b);
				expect(touches(a, side)).toBe(meet(a, side).length > 0);
			}),
			{ numRuns: 3000, seed: 537 },
		);
	});

	it("ends meet nothing: half-open ranges that touch don't overlap", () => {
		const side: LineRanges = [
			[3, 5],
			[9, 10],
		];
		expect(touches([[5, 9]], side)).toBe(false);
		expect(touches([[1, 3]], side)).toBe(false);
		expect(touches([[10, 20]], side)).toBe(false);
		expect(touches([[4, 5]], side)).toBe(true);
		expect(touches([[8, 12]], side)).toBe(true);
		expect(touches([], side)).toBe(false);
		expect(touches([[1, 2]], [])).toBe(false);
		expect(touches([[6, 6]], side)).toBe(false);
	});
});
