import { readdirSync } from "node:fs";
import { constants } from "node:module";
import { join } from "node:path";

/*
 * Where Node's compile cache goes (CAR-105, CAR-338, CAR-461): one folder
 * every crb build shares, `<cache>/compile-cache/shared`, so the first
 * start after an update finds the code of every dependency it didn't
 * change. Node names an entry after its module's path and checks the
 * module's source against it before use (a size and a CRC of it): an
 * entry of a changed file is compiled anew and rewritten, never run. The
 * install keeps an unchanged dependency's path: npm updates in place,
 * pnpm's global store puts each package at `<name>/<version>/<hash of its
 * dependencies>`. diskCaches.ts bounds the folder, as Node never prunes it.
 * Tiny and side-effect free: cli.ts loads it before anything else.
 */

/** `<cache>/compile-cache`: the shared folder, and older layouts' leftovers. */
export const compileCacheRoot = (cache: string): string =>
	join(cache, "compile-cache");

/** The shared folder's name in compileCacheRoot. */
export const COMPILE_CACHE_NAME = "shared";

/** The folder cli.ts turns Node's compile cache on in. */
export const compileCacheDir = (cache: string): string =>
	join(compileCacheRoot(cache), COMPILE_CACHE_NAME);

/**
 * The start of the folder name Node gives this Node's entries in the
 * cache (`<node version>-<arch>-<hash>…`): one per Node, so a Node
 * update never reads another's code.
 */
export const nodeFolderPrefix = (): string =>
	`${process.version}-${process.arch}-`;

/**
 * How many modules this Node has in the compile cache `dir`: 0 when
 * every module compiles anew (CAR-420's startup trace). Never throws: a
 * missing folder is 0.
 */
export function compileCacheEntries(dir: string): number {
	let count = 0;
	try {
		const prefix = nodeFolderPrefix();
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
