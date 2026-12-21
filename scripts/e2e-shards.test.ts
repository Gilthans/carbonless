import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { takeShard } from "./e2e-args.mjs";
import {
	E2E_DURATIONS_FILE,
	parseShard,
	planShards,
	readE2eDurations,
	shardMatchers,
} from "./e2e-shards.mjs";
import { e2eDurations, writeDurations } from "./test-profile/durations";
import type { Span } from "./test-profile/load";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A repo root with these (empty) files and, when given, the list. */
function tree(files: string[], durations?: unknown): string {
	const root = mkdtempSync(join(tmpdir(), "crb-e2e-shards-test-"));
	dirs.push(root);
	for (const f of files) {
		mkdirSync(dirname(join(root, f)), { recursive: true });
		writeFileSync(join(root, f), "");
	}
	if (durations !== undefined) {
		mkdirSync(dirname(join(root, E2E_DURATIONS_FILE)), { recursive: true });
		writeFileSync(join(root, E2E_DURATIONS_FILE), JSON.stringify(durations));
	}
	return root;
}

const sum = (keys: string[], d: Record<string, number>) =>
	keys.reduce((n, k) => n + (d[k] ?? 0), 0);

describe("planShards", () => {
	const durations: Record<string, number> = {
		"chromium e2e/heavy.spec.ts": 600,
		"phone e2e/heavy.spec.ts": 550,
		"chromium e2e/a.spec.ts": 200,
		"phone e2e/a.spec.ts": 180,
		"chromium e2e/b.spec.ts": 170,
		"phone e2e/b.spec.ts": 160,
		"chromium e2e/c.spec.ts": 150,
		"phone e2e/c.spec.ts": 140,
		"chromium e2e/d.spec.ts": 100,
		"phone e2e/d.spec.ts": 90,
		"extension extension/e2e/x.spec.ts": 60,
	};
	const keys = Object.keys(durations);

	it("puts every unit in exactly one shard", () => {
		for (const count of [1, 2, 3, 4, 7]) {
			const shards = planShards(keys, durations, count);
			expect(shards).toHaveLength(count);
			expect(shards.flat().sort()).toEqual([...keys].sort());
		}
	});

	it("cuts by time, not by count: the heavy units each get a shard", () => {
		const shards = planShards(keys, durations, 4);
		const times = shards.map((s) => sum(s, durations));
		// 2400 in all: the best cut is 600 a shard.
		expect(Math.max(...times)).toBeLessThanOrEqual(650);
		expect(shards[0]).toEqual(["chromium e2e/heavy.spec.ts"]);
	});

	it("is the same plan whatever order the units come in", () => {
		const reversed = [...keys].reverse();
		expect(planShards(reversed, durations, 4)).toEqual(
			planShards(keys, durations, 4),
		);
	});

	it("weighs a unit the list doesn't know as the median known one", () => {
		const known = {
			"chromium e2e/a.spec.ts": 100,
			"chromium e2e/b.spec.ts": 300,
			"chromium e2e/c.spec.ts": 500,
		};
		const shards = planShards(
			[...Object.keys(known), "chromium e2e/new.spec.ts"],
			known,
			2,
		);
		// 500 | 300 + new(300) beats 100 next to it: new joins b, a joins c.
		expect(shards).toEqual([
			["chromium e2e/a.spec.ts", "chromium e2e/c.spec.ts"],
			["chromium e2e/b.spec.ts", "chromium e2e/new.spec.ts"],
		]);
	});

	it("with no list at all, still splits every unit", () => {
		const shards = planShards(keys, {}, 3);
		expect(shards.flat().sort()).toEqual([...keys].sort());
		expect(shards.map((s) => s.length)).toEqual([4, 4, 3]);
	});
});

describe("shardMatchers", () => {
	const files = [
		"e2e/a.spec.ts",
		"e2e/b.spec.ts",
		"e2e/update.spec.ts",
		"e2e/fixtures.ts",
		"extension/e2e/update.spec.ts",
	];
	const projects = [
		{ name: "chromium", testDir: "e2e" },
		{ name: "phone", testDir: "e2e" },
		{ name: "extension", testDir: "extension/e2e" },
	];

	it("each project's spec files land in exactly one shard, matched as Playwright does (absolute paths)", () => {
		const root = tree(files, { "chromium e2e/update.spec.ts": 900 });
		const specs = {
			chromium: ["a", "b", "update"].map((f) =>
				join(root, "e2e", `${f}.spec.ts`),
			),
			phone: ["a", "b", "update"].map((f) => join(root, "e2e", `${f}.spec.ts`)),
			extension: [join(root, "extension/e2e/update.spec.ts")],
		};
		const seen: string[] = [];
		for (let i = 1; i <= 3; i++) {
			const m = shardMatchers(root, projects, i, 3);
			for (const p of projects) {
				for (const s of specs[p.name as keyof typeof specs]) {
					if (m[p.name]?.test(s)) seen.push(`${p.name} ${s}`);
				}
				// Not a spec, never run.
				expect(m[p.name]?.test(join(root, "e2e/fixtures.ts"))).toBe(false);
			}
		}
		const all = Object.entries(specs).flatMap(([p, ss]) =>
			ss.map((s) => `${p} ${s}`),
		);
		expect(seen.sort()).toEqual(all.sort());
	});

	it("never matches a file of the same name in another project's directory", () => {
		const root = tree(files, {});
		for (let i = 1; i <= 2; i++) {
			const m = shardMatchers(root, projects, i, 2);
			expect(m.chromium?.test(join(root, "extension/e2e/update.spec.ts"))).toBe(
				false,
			);
			expect(m.extension?.test(join(root, "e2e/update.spec.ts"))).toBe(false);
		}
	});

	it("a project with nothing in a shard matches nothing", () => {
		const root = tree(["e2e/a.spec.ts"], {});
		const m = shardMatchers(root, [{ name: "chromium", testDir: "e2e" }], 2, 2);
		expect(m.chromium?.test(join(root, "e2e/a.spec.ts"))).toBe(false);
	});
});

describe("the shard argument", () => {
	it("parses i/n and refuses anything else", () => {
		expect(parseShard("2/4")).toEqual({ index: 2, count: 4 });
		for (const bad of ["0/4", "5/4", "2", "a/b", "", undefined]) {
			expect(() => parseShard(bad)).toThrow(/a shard is i\/n/);
		}
	});

	it("is taken out of Playwright's arguments, in either form", () => {
		expect(takeShard(["--shard=2/4", "-g", "x"])).toEqual({
			args: ["-g", "x"],
			shard: "2/4",
		});
		expect(takeShard(["e2e/a.spec.ts", "--shard", "3/4"])).toEqual({
			args: ["e2e/a.spec.ts"],
			shard: "3/4",
		});
		// An option's value is never taken for one.
		expect(takeShard(["-g", "--shard"])).toEqual({
			args: ["-g", "--shard"],
			shard: undefined,
		});
	});

	it("a --shard with no value throws, never runs the whole suite", () => {
		expect(() => takeShard(["--shard"])).toThrow(/--shard takes a value/);
		expect(() => takeShard(["--shard", "-g", "x"])).toThrow(
			/--shard takes a value/,
		);
	});
});

describe("the e2e durations list", () => {
	const test = (project: string, file: string, ms: number): Span => ({
		traceId: "t",
		spanId: `${project}${file}${ms}`,
		parent: null,
		name: "test: x",
		service: "e2e",
		startMs: 0,
		endMs: ms,
		attrs: { "crb.kind": "test", "test.file": file, "test.project": project },
		error: false,
	});

	it("sums each project's file's tests", () => {
		expect(
			e2eDurations([
				test("chromium", "e2e/a.spec.ts", 1000),
				test("chromium", "e2e/a.spec.ts", 2040),
				test("phone", "e2e/a.spec.ts", 500),
			]),
		).toEqual({ "chromium e2e/a.spec.ts": 3000, "phone e2e/a.spec.ts": 500 });
	});

	it("an e2e run writes it, dropping files gone from the tree", () => {
		const root = tree(["e2e/a.spec.ts"], {
			"chromium e2e/a.spec.ts": 100,
			"chromium e2e/gone.spec.ts": 100,
		});
		const { file } = writeDurations(
			root,
			[test("chromium", "e2e/a.spec.ts", 4000)],
			true,
		);
		expect(file).toBe(E2E_DURATIONS_FILE);
		expect(readE2eDurations(root)).toEqual({ "chromium e2e/a.spec.ts": 4000 });
	});

	it("refuses a partial e2e run (one shard, no phone) unless forced", () => {
		const listed = Object.fromEntries(
			Array.from({ length: 10 }, (_, i) => [`phone e2e/f${i}.spec.ts`, 1000]),
		);
		const root = tree(
			Array.from({ length: 10 }, (_, i) => `e2e/f${i}.spec.ts`),
			listed,
		);
		expect(() =>
			writeDurations(root, [test("chromium", "e2e/f0.spec.ts", 900)]),
		).toThrow(
			/not refreshing e2e\/shard-durations\.json: the run covers 0 of the 10/,
		);
		expect(readE2eDurations(root)).toEqual(listed);
	});
});
