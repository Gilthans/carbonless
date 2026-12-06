import { readdirSync, readFileSync } from "node:fs";
import { constants } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Where Node's compile cache goes (CAR-105, CAR-338): one folder per crb
 * build under `<cache>/compile-cache/`, so the folders of builds no longer
 * installed can be deleted whole (diskCaches.ts), which Node never does.
 * Tiny and side-effect free: cli.ts loads it before anything else.
 */

/** `<cache>/compile-cache`, the folder every build's own folder is in. */
export const compileCacheRoot = (cache: string): string =>
	join(cache, "compile-cache");

/**
 * This build's folder name: `crb-<version>-<commit>` from dist's
 * build-info.json (the same file version.ts reads), `crb-dev` run from
 * source; only file-name-safe characters.
 */
export function compileCacheName(
	/** Where build-info.json is: dist (tests pass their own). */
	root: string = join(dirname(fileURLToPath(import.meta.url)), ".."),
): string {
	try {
		const info = JSON.parse(
			readFileSync(join(root, "build-info.json"), "utf8"),
		) as { version?: unknown; commit?: unknown };
		if (typeof info.version === "string" && typeof info.commit === "string") {
			return `crb-${info.version}-${info.commit.slice(0, 12)}${info.commit.endsWith("-dirty") ? "-dirty" : ""}`.replace(
				/[^A-Za-z0-9._-]/g,
				"_",
			);
		}
	} catch {
		// From source.
	}
	return "crb-dev";
}

/**
 * How many modules this Node has in the compile cache `dir` (Node keeps
 * them in a `<node version>-<arch>-<hash>…` folder per Node): 0 on a
 * build's first start, when every module compiles anew (CAR-420's
 * startup trace). Never throws: a missing folder is 0.
 */
export function compileCacheEntries(dir: string): number {
	let count = 0;
	try {
		const prefix = `${process.version}-${process.arch}-`;
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			if (e.isDirectory() && e.name.startsWith(prefix)) {
				count += readdirSync(join(dir, e.name)).length;
			}
		}
	} catch {
		// None yet.
	}
	return count;
}

/** module.constants.compileCacheStatus's name for `status`. */
export function compileCacheStatusName(status: number): string {
	for (const [name, value] of Object.entries(constants.compileCacheStatus)) {
		if (value === status) return name.toLowerCase();
	}
	return String(status);
}
