import { existsSync, readdirSync, renameSync, statSync } from "node:fs";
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

/** A build's own folder of the layout before (CAR-338): `crb-<version>-<commit>`. */
const BUILD_FOLDER = /^crb-/;

/**
 * The first start of a crb with the shared folder (CAR-461): the newest
 * folder of the layout before, a build's own (the one that just exited
 * for this update), becomes the shared one, so this start already finds
 * the dependencies it kept compiled. Only when there is no shared folder
 * yet; one readdir and one rename. Anything in the way (no such folder, a
 * locked one on Windows, another crb starting at once) leaves the start
 * cold, never failed. Returns the folder taken, or null.
 */
export function adoptBuildFolder(
	cache: string,
	rename: (from: string, to: string) => void = renameSync,
): string | null {
	try {
		const root = compileCacheRoot(cache);
		const shared = compileCacheDir(cache);
		if (existsSync(shared)) return null;
		let newest: { name: string; mtimeMs: number } | null = null;
		for (const e of readdirSync(root, { withFileTypes: true })) {
			if (!e.isDirectory() || !BUILD_FOLDER.test(e.name)) continue;
			const { mtimeMs } = statSync(join(root, e.name));
			if (!newest || mtimeMs > newest.mtimeMs)
				newest = { name: e.name, mtimeMs };
		}
		if (!newest) return null;
		rename(join(root, newest.name), shared);
		return newest.name;
	} catch {
		// Cold, once.
		return null;
	}
}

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
