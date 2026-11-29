#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import { join } from "node:path";
import { compileCacheName, compileCacheRoot } from "./server/compileCache.js";
import { cacheDir } from "./server/paths.js";

// Node's compile cache (CAR-105): V8's code for crb's modules, kept between
// runs so a start doesn't compile them again. Turned on before anything
// else loads, hence this small entry and main.js behind it. Node checks
// each entry against its module's source (and keeps a directory per Node
// version), so a new crb or Node never runs stale code from it. One folder
// per crb build (compileCache.ts): a later crb serve deletes the folders of
// other builds (diskCaches.ts, CAR-338), as Node never prunes it.
// $NODE_COMPILE_CACHE, when set, has Node turn it on before this runs, and
// $NODE_DISABLE_COMPILE_CACHE keeps it off. A cache that can't be turned on
// (unwritable directory, …) is only slower, never a failed start.
// V8 before 13.7 (Node 24) misreads a `static #method` from it in a class
// of many private names (CAR-136): lint forbids them
// (biome-plugins/no-static-private-method.grit).
try {
	enableCompileCache(join(compileCacheRoot(cacheDir()), compileCacheName()));
} catch {
	// Starts without it.
}

// The telemetry mailbox turns crb serve's tracing on (docs/telemetry-mailbox.md),
// before anything makes the tracer.
if (process.argv[2] === "serve") {
	const { applyMailboxTracing } = await import(
		"./server/telemetry/traceDir.js"
	);
	await applyMailboxTracing();
}

await import("./main.js");
