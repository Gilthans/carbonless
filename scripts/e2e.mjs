#!/usr/bin/env node
// pnpm test:e2e [playwright args...]: builds dist, then runs Playwright on it
// in its turn (scripts/queue.mjs). No run changes a dist another run in this
// tree is serving (scripts/dist-lock.mjs, CAR-117): the build holds the
// tree's dist lock alone, and the run holds it shared from its turn to its
// end. The build goes before the queue, so it overlaps the wait for a turn;
// it waits only for runs of this tree that are serving dist. A run that may
// reach the Chrome extension's project (CAR-370) also builds its test build,
// extension/dist-test, under the same lock (the browsers load it from there).
import { join } from "node:path";
import { runsExtension, takeShard } from "./e2e-args.mjs";
import { parseShard } from "./e2e-shards.mjs";
import { run as runChild } from "./run-child.mjs";

const run = (c, a, env) => runChild("test:e2e", c, a, env);
const script = (name) => join(import.meta.dirname, name);
// `--shard=i/n` splits by measured time, not Playwright's count
// (scripts/e2e-shards.mjs, CAR-524): it reaches the config as an env var.
const { args, shard } = takeShard(process.argv.slice(2));
if (shard !== undefined) parseShard(shard); // A bad one fails before the build.

const built = await run("pnpm", ["build"]);
if (built !== 0) process.exit(built);
if (runsExtension(args)) {
	const extension = await run(process.execPath, [
		script("dist-lock.mjs"),
		"pnpm",
		"build:extension",
		"--mode",
		"test",
	]);
	if (extension !== 0) process.exit(extension);
}
process.exit(
	await run(
		process.execPath,
		[
			script("queue.mjs"),
			process.execPath,
			script("dist-lock.mjs"),
			"--shared",
			"pnpm",
			"exec",
			"playwright",
			"test",
			...args,
		],
		shard === undefined
			? process.env
			: { ...process.env, CRB_E2E_SHARD: shard },
	),
);
