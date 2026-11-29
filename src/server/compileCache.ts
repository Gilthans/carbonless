import { readFileSync } from "node:fs";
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
