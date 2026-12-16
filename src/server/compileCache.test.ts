import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { constants, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ofPairs } from "../../test/cpu";
import {
	adoptBuildFolder,
	compileCacheDir,
	compileCacheEntries,
	compileCacheStatusName,
	nodeFolderPrefix,
} from "./compileCache";

/*
 * crb serve's startup trace says whether the compile cache was warm by
 * counting this Node's folder in it (CAR-420). The folder's name is Node's
 * own: this checks the count against a cache Node really wrote, on each
 * platform CI runs (Windows too).
 */
describe("compileCacheEntries", () => {
	it("counts what Node wrote to the cache, 0 before", () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-compile-cache-"));
		try {
			expect(compileCacheEntries(dir)).toBe(0);
			expect(compileCacheEntries(join(dir, "missing"))).toBe(0);
			const script = [
				'const m = require("node:module");',
				"m.enableCompileCache(process.argv[1]);",
				'require("node:fs").writeFileSync(require("node:path").join(process.argv[1], "..", "mod.cjs"), "module.exports = () => 1;");',
				'require(require("node:path").join(process.argv[1], "..", "mod.cjs"));',
				"m.flushCompileCache();",
			].join("\n");
			const cache = join(dir, "cache");
			const run = spawnSync(process.execPath, ["-e", script, cache], {
				encoding: "utf8",
				env: { ...process.env, NODE_COMPILE_CACHE: "" },
			});
			expect(run.status, run.stderr).toBe(0);
			expect(compileCacheEntries(cache)).toBeGreaterThan(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("names the cache's status", () => {
		expect(compileCacheStatusName(constants.compileCacheStatus.ENABLED)).toBe(
			"enabled",
		);
		expect(
			compileCacheStatusName(constants.compileCacheStatus.ALREADY_ENABLED),
		).toBe("already_enabled");
		expect(compileCacheStatusName(99)).toBe("99");
	});
});

/*
 * An update's first start (CAR-461): the new build's files are at a new
 * path (pnpm's global store) or changed in place (npm), the dependencies
 * it kept at the same path. Every build turns the cache on in the same
 * folder (compileCacheDir), so the new build finds those dependencies'
 * code, which is most of a start's compiling (Fastify, the MCP SDK).
 */
describe("the compile cache across an update", () => {
	const require = createRequire(import.meta.url);
	/** The server's heaviest dependencies, at the path an update keeps. */
	const deps = [
		require.resolve("fastify"),
		require.resolve("@modelcontextprotocol/sdk/server/mcp.js"),
		require.resolve("zod"),
	];

	/**
	 * A start as cli.ts makes it: the cache on in `dir`, then a build's
	 * modules (`app`, which loads the dependencies). Its main thread's CPU
	 * µs from the cache on to the modules loaded (where Node compiles a
	 * module, or takes its code from the cache), and the cache's status.
	 * Traced, it also says which modules' code Node took from the cache and
	 * which it compiled (Node's own log of it, NODE_DEBUG_NATIVE=
	 * COMPILE_CACHE; its writing costs CPU, so a measured start isn't).
	 */
	const start = (dir: string, app: string, traced = false) => {
		const script = [
			'const m = require("node:module");',
			"const r = m.enableCompileCache(process.argv[1]);",
			"const before = process.threadCpuUsage();",
			"require(process.argv[2]);",
			"const cpu = process.threadCpuUsage(before);",
			"m.flushCompileCache();",
			"process.stdout.write(JSON.stringify({ status: r.status, cpu: cpu.user + cpu.system }));",
		].join("\n");
		const run = spawnSync(process.execPath, ["-e", script, dir, app], {
			encoding: "utf8",
			env: {
				...process.env,
				NODE_COMPILE_CACHE: "",
				NODE_DEBUG_NATIVE: traced ? "COMPILE_CACHE" : "",
			},
		});
		expect(run.status, run.stderr).toBe(0);
		const hits: string[] = [];
		const misses: string[] = [];
		for (const [, file, verdict] of run.stderr.matchAll(
			/V8 code cache for CommonJS (.+) was ([a-z ]+)/g,
		))
			(verdict === "accepted" ? hits : misses).push(file as string);
		return {
			...(JSON.parse(run.stdout) as { status: number; cpu: number }),
			hits,
			misses,
		};
	};

	/** A build of crb at `root`: its own module, loading the dependencies. */
	const build = (root: string, version: string) => {
		mkdirSync(join(root, "dist"), { recursive: true });
		const app = join(root, "dist", "server.cjs");
		writeFileSync(
			app,
			[
				`exports.version = ${JSON.stringify(version)};`,
				...deps.map((d) => `require(${JSON.stringify(d)});`),
			].join("\n"),
		);
		return app;
	};

	/** Every entry of this Node's folder in `dir`: name → mtime and size. */
	const entriesOf = (dir: string) => {
		const found = new Map<string, string>();
		for (const node of readdirSync(dir)) {
			if (!node.startsWith(nodeFolderPrefix())) continue;
			for (const f of readdirSync(join(dir, node))) {
				const s = statSync(join(dir, node, f));
				found.set(join(node, f), `${s.mtimeMs}:${s.size}`);
			}
		}
		return found;
	};

	it("the new build's first start finds the kept dependencies compiled, and spends less CPU than a cold one", () => {
		const root = mkdtempSync(join(tmpdir(), "crb-compile-update-"));
		try {
			// Two builds' cache folders are one: nothing in it names a build.
			const cache = join(root, "cache");
			const dir = compileCacheDir(cache);
			const before = build(join(root, "pkg", "0.6.0"), "0.6.0");
			const after = build(join(root, "pkg", "0.7.0"), "0.7.0");

			const last = start(dir, before, true);
			expect(last.status).toBe(constants.compileCacheStatus.ENABLED);
			expect(last.hits).toEqual([]);
			const kept = entriesOf(dir);
			// The dependencies' modules, compiled by the build before.
			expect(kept.size).toBeGreaterThan(deps.length);
			expect(last.misses.length).toBe(kept.size);

			// The update: the new build's first start. Node took every
			// module's code from the cache but the new build's own.
			const first = start(dir, after, true);
			expect(first.status).toBe(constants.compileCacheStatus.ENABLED);
			expect(first.misses).toEqual([after]);
			expect(first.hits.length).toBe(kept.size - 1);
			expect(first.hits).not.toContain(before);
			for (const dep of deps) expect(first.hits).toContain(dep);
			const now = entriesOf(dir);
			// Every entry it found it used as it was (Node rewrites one it
			// rejected or compiled anew), and it added only its own module.
			for (const [name, stamp] of kept) expect(now.get(name)).toBe(stamp);
			expect(now.size).toBe(kept.size + 1);

			// CPU: that first start against a cold one (an empty cache), in
			// pairs back to back, in alternating order, so the two see the
			// same load; the ratio as test/cpu.ts takes it (the lesser of
			// the pairs' median and best over best). The cache saves the
			// compiling, not the rest of a start (resolving and reading
			// files, running the modules' top level), so it reads 0.6-0.7
			// on the dev machine and ~0.8 on CI's Windows runners, where
			// that rest costs more. A folder per build (the layout before)
			// starts cold: ~1.
			//
			// The main thread's CPU, not the process's: on Windows a
			// process's CPU is counted in 15.6 ms ticks per thread, and the
			// background threads (GC, the platform's workers) add ticks
			// that have nothing to do with the cache. The main thread's own
			// count is in the same ticks (GetThreadTimes): this removes the
			// other threads' ticks, not the grain. A side of ~13 ticks, ±1,
			// still reads ±7% each time, so 0.85 stays too tight for
			// Windows' ~0.79 however the pairs are taken. Over 30 pairs on a
			// Windows runner (CAR-545) the process's pairs read 0.55-1.33
			// (the old best-of-5 check failed 0.85 at 0.86-1.14), the main
			// thread's 0.67-0.94, median 0.79. Resampling those 30, 9 pairs
			// against 0.9 fail in 0.003% of runs (against 0.85, 0.3%); this
			// check, run 20 times on a Windows runner beside two other test
			// files, read 0.69-0.84, median 0.77.
			const pairs: [number, number][] = [];
			for (let round = 0; round < 9; round++) {
				const shared = join(root, `round-${round}`, "shared");
				const cold = join(root, `round-${round}`, "cold");
				start(shared, before);
				if (round % 2 === 0) {
					const w = start(shared, after).cpu;
					pairs.push([w, start(cold, after).cpu]);
				} else {
					const c = start(cold, after).cpu;
					pairs.push([start(shared, after).cpu, c]);
				}
			}
			const { ratio, best, ref } = ofPairs(pairs);
			expect(
				ratio,
				`warm ${best} µs, cold ${ref} µs (best); pairs ${JSON.stringify(pairs)}`,
			).toBeLessThan(0.9);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
		// 29 starts: ~1 s a round (three starts) on a Windows runner.
	}, 120_000);

	it("never runs a changed module's old code (npm updates in place)", () => {
		const root = mkdtempSync(join(tmpdir(), "crb-compile-update-"));
		try {
			const dir = compileCacheDir(join(root, "cache"));
			const mod = join(root, "pkg", "dist", "version.cjs");
			mkdirSync(join(root, "pkg", "dist"), { recursive: true });
			const read = () => {
				const script = [
					'const m = require("node:module");',
					"m.enableCompileCache(process.argv[1]);",
					"process.stdout.write(require(process.argv[2])());",
					"m.flushCompileCache();",
				].join("\n");
				const run = spawnSync(process.execPath, ["-e", script, dir, mod], {
					encoding: "utf8",
					env: { ...process.env, NODE_COMPILE_CACHE: "" },
				});
				expect(run.status, run.stderr).toBe(0);
				return run.stdout;
			};
			writeFileSync(mod, 'module.exports = () => "0.6.0";');
			expect(read()).toBe("0.6.0");
			expect(read()).toBe("0.6.0");
			// The same path, the same length, new code.
			writeFileSync(mod, 'module.exports = () => "0.7.0";');
			expect(read()).toBe("0.7.0");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("compileCacheDir", () => {
	it("is one folder named for no build: <cache>/compile-cache/shared", () => {
		expect(compileCacheDir(join("c", "x"))).toBe(
			join("c", "x", "compile-cache", "shared"),
		);
	});
});

describe("adoptBuildFolder", () => {
	/** A cache whose compile cache holds build folders `names`, oldest first. */
	const cacheWith = (names: string[]) => {
		const cache = mkdtempSync(join(tmpdir(), "crb-compile-adopt-"));
		const root = join(cache, "compile-cache");
		names.forEach((name, i) => {
			mkdirSync(join(root, name), { recursive: true });
			writeFileSync(join(root, name, "entry"), name);
			const t = Date.now() / 1000 - 3600 * (names.length - i);
			utimesSync(join(root, name), t, t);
		});
		return { cache, root };
	};

	it("takes the newest build's folder as the shared one, once", () => {
		const { cache, root } = cacheWith([
			"crb-0.6.1-bbbb",
			"crb-0.6.0-aaaa",
			"crb-0.6.2-cccc",
		]);
		try {
			expect(adoptBuildFolder(cache)).toBe("crb-0.6.2-cccc");
			expect(readdirSync(root).sort()).toEqual([
				"crb-0.6.0-aaaa",
				"crb-0.6.1-bbbb",
				"shared",
			]);
			expect(readdirSync(join(root, "shared"))).toEqual(["entry"]);
			// The shared folder there: nothing more moves.
			expect(adoptBuildFolder(cache)).toBeNull();
			expect(existsSync(join(root, "crb-0.6.1-bbbb"))).toBe(true);
		} finally {
			rmSync(cache, { recursive: true, force: true });
		}
	});

	it("leaves the start cold when there's nothing to take or the rename fails", () => {
		const empty = mkdtempSync(join(tmpdir(), "crb-compile-adopt-"));
		const { cache, root } = cacheWith(["crb-0.6.0-aaaa", "v24.0.0-x64-1"]);
		try {
			expect(adoptBuildFolder(empty)).toBeNull();
			expect(
				adoptBuildFolder(cache, () => {
					throw Object.assign(new Error("busy"), { code: "EBUSY" });
				}),
			).toBeNull();
			expect(readdirSync(root).sort()).toEqual([
				"crb-0.6.0-aaaa",
				"v24.0.0-x64-1",
			]);
		} finally {
			rmSync(empty, { recursive: true, force: true });
			rmSync(cache, { recursive: true, force: true });
		}
	});
});
