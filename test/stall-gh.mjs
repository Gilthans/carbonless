// A `gh` whose first clones stall (CAR-447): what a test's PATH runs for
// crb's `gh repo clone <repo> <dir> --no-upstream -- --bare --progress`. Its environment
// says where: CRB_STALL_GH_DIR holds `stalls` (how many clones stall, one
// line per clone started is appended to `clones`), CRB_STALL_GH_ORIGIN the
// repository a clone that doesn't stall clones from, CRB_STALL_GH_PORT the
// test's port. A stalling clone writes git's first line, then starts
// test/stall-remote.mjs as its child (its tree: a stalled git's
// remote, gone only when the tree is killed) and waits for ever; it exits
// once the test process is gone (scripts/owner.mjs). CRB_STALL_GH_OLD=1:
// a gh before 2.88, which refuses --no-upstream. Anything else fails.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { watchOwner } from "../scripts/owner.mjs";

const args = process.argv.slice(2);
const dir = process.env.CRB_STALL_GH_DIR ?? "";
const [cmd, sub, , target, ...flags] = args;
const old = process.env.CRB_STALL_GH_OLD === "1";
if (old && flags[0] === "--no-upstream") {
	// A gh before 2.88.
	process.stderr.write(
		"unknown flag: --no-upstream\n\nUsage:  gh repo clone <repository> [<directory>] [-- <gitflags>...] [flags]\n",
	);
	process.exit(1);
}
const wanted = old
	? "-- --bare --progress"
	: "--no-upstream -- --bare --progress";
if (cmd !== "repo" || sub !== "clone" || flags.join(" ") !== wanted) {
	process.stderr.write(`stall-gh: unsupported: gh ${args.join(" ")}\n`);
	process.exit(1);
}
appendFileSync(join(dir, "clones"), `${target}\n`);
const started = readFileSync(join(dir, "clones"), "utf8")
	.trim()
	.split("\n").length;
const stalls = Number(readFileSync(join(dir, "stalls"), "utf8"));
if (started > stalls) {
	const r = spawnSync(
		"git",
		[
			"clone",
			"--bare",
			"--progress",
			process.env.CRB_STALL_GH_ORIGIN ?? "",
			target ?? "",
		],
		{ stdio: "inherit" },
	);
	process.exit(r.status ?? 1);
}
process.stderr.write(`Cloning into bare repository '${target}'...\n`);
spawn(
	process.execPath,
	[
		join(import.meta.dirname, "stall-remote.mjs"),
		join(dir, "pids"),
		process.env.CRB_STALL_GH_PORT ?? "0",
	],
	{ stdio: ["ignore", "ignore", "inherit"] },
);
watchOwner(() => process.exit(0));
setInterval(() => {}, 1 << 30);
