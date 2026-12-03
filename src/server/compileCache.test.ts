import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { constants } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileCacheEntries, compileCacheStatusName } from "./compileCache";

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
