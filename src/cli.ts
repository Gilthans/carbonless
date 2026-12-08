#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import {
	adoptBuildFolder,
	compileCacheDir,
	compileCacheEntries,
	compileCacheStatusName,
} from "./server/compileCache.js";
import { cacheDir } from "./server/paths.js";
// Its clock marks when Node had started and loaded this entry's
// imports (crb serve's startup trace, CAR-420).
import { beginStartup, noteStartup, startupStep } from "./server/startup.js";

const serving = process.argv[2] === "serve";

// Node's compile cache (CAR-105): V8's code for crb's modules, kept between
// runs so a start doesn't compile them again. Turned on before anything
// else loads, hence this small entry and main.js behind it. Node checks
// each entry against its module's source (and keeps a directory per Node
// version), so a new crb or Node never runs stale code from it. One folder
// every crb build shares (compileCache.ts, CAR-461): an update's first start
// finds the code of the dependencies it kept. crb serve bounds it
// (diskCaches.ts, CAR-338), as Node never prunes it.
// $NODE_COMPILE_CACHE, when set, has Node turn it on before this runs, and
// $NODE_DISABLE_COMPILE_CACHE keeps it off. A cache that can't be turned on
// (unwritable directory, …) is only slower, never a failed start.
// V8 before 13.7 (Node 24) misreads a `static #method` from it in a class
// of many private names (CAR-136): lint forbids them
// (biome-plugins/no-static-private-method.grit).
startupStep("compile cache", () => {
	try {
		// Node's own cache, set or off: nothing of crb's to move.
		if (
			!process.env.NODE_COMPILE_CACHE &&
			!process.env.NODE_DISABLE_COMPILE_CACHE
		) {
			adoptBuildFolder(cacheDir());
		}
		const cache = enableCompileCache(compileCacheDir(cacheDir()));
		// crb serve's trace says how many modules the cache held at the
		// start (none on a first start, or after the folder was pruned
		// whole); `hit` is only "not empty". What this start compiled is
		// the flush's count (main.ts) less this one.
		if (serving) {
			const entries = cache.directory
				? compileCacheEntries(cache.directory)
				: 0;
			noteStartup({
				"compile_cache.status": compileCacheStatusName(cache.status),
				"compile_cache.entries": entries,
				"compile_cache.hit": entries > 0,
			});
		}
	} catch {
		// Starts without it.
		if (serving) noteStartup({ "compile_cache.status": "error" });
	}
});

// The telemetry mailbox turns crb serve's tracing on (docs/telemetry-mailbox.md),
// before anything makes the tracer.
if (serving) {
	await startupStep("mailbox tracing", async () => {
		const { applyMailboxTracing } = await import(
			"./server/telemetry/traceDir.js"
		);
		await applyMailboxTracing();
	});
}

// Ended by main() as it starts: main.js and its imports loaded.
beginStartup("load main");
await import("./main.js");
