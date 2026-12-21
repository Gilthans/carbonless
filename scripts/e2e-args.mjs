// What scripts/e2e.mjs reads from Playwright's arguments.
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

/** Playwright options that take their value as the next argument. */
const TAKES_VALUE = new Set([
	"-g",
	"--grep",
	"--grep-invert",
	"--project",
	"-j",
	"--workers",
	"--repeat-each",
	"--shard",
	"--timeout",
	"--reporter",
	"--output",
	"-c",
	"--config",
	"--max-failures",
	"--retries",
	"--global-timeout",
]);

/** The Chrome extension's spec files (its Playwright project), as absolute paths. */
export function extensionSpecs(root = resolve(import.meta.dirname, "..")) {
	const dir = join(root, "extension", "e2e");
	let files;
	try {
		files = readdirSync(dir);
	} catch {
		return []; // a tree without the extension
	}
	return files.filter((f) => f.endsWith(".spec.ts")).map((f) => join(dir, f));
}

/**
 * Whether a CLI file filter may reach `path`. Playwright drops
 * `:line[:col]`, then tests the filter as a case-insensitive regex
 * (`/re/flags` as written) against each test file's absolute path
 * (playwright/lib/util.js: parseLocationArg, forceRegExp), so
 * `e2e/update.spec.ts` matches `extension/e2e/update.spec.ts` too. No
 * regex is built from the argument here: a filter with a regex
 * metacharacter other than `.`, or in the `/re/` form, may match
 * anything; any other is a literal, case-insensitive, with `.` matching
 * any one character, found anywhere in the path.
 */
function mayMatch(arg, path) {
	const filter = /^(.*?):(\d+):?(\d+)?$/.exec(arg)?.[1] ?? arg;
	if (/[\\^$*+?()[\]{}|]/.test(filter) || /^\/.*\/[gi]*$/.test(filter))
		return true;
	const f = filter.toLowerCase();
	const p = path.toLowerCase();
	for (let start = 0; start + f.length <= p.length; start++) {
		let i = 0;
		while (i < f.length && (f[i] === "." || f[i] === p[start + i])) i++;
		if (i === f.length) return true;
	}
	return false;
}

/**
 * Whether a Playwright run with `args` may run the Chrome extension's
 * project (CAR-370), which loads extension/dist-test: no `--project`, or
 * one naming `extension`; and no file filter, or one that may match an
 * extension spec (`specs`: their absolute paths) as Playwright matches
 * (mayMatch: a filter it can't tell counts as a match).
 */
export function runsExtension(args, specs) {
	const projects = [];
	const filters = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("--project=")) projects.push(arg.slice(10));
		else if (arg === "--project") projects.push(args[++i] ?? "");
		else if (TAKES_VALUE.has(arg)) i++;
		else if (!arg.startsWith("-")) filters.push(arg);
	}
	if (projects.length && !projects.includes("extension")) return false;
	if (filters.length === 0) return true;
	const paths = specs ?? extensionSpecs();
	return filters.some((f) => paths.some((p) => mayMatch(f, p)));
}

/**
 * `--shard=i/n` (or `--shard i/n`) taken out of `args`: scripts/e2e.mjs
 * passes it as $CRB_E2E_SHARD, which playwright.config.ts splits by
 * measured time (scripts/e2e-shards.mjs), instead of Playwright's split
 * by count. `shard` is undefined when there is none; the last one wins;
 * a `--shard` with no value throws.
 */
export function takeShard(args) {
	const rest = [];
	let shard;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("--shard=")) shard = arg.slice(8);
		else if (arg === "--shard") {
			shard = args[++i];
			// Playwright refuses a bare --shard; unsharded would run it all.
			if (shard === undefined || shard.startsWith("-")) {
				throw new Error("--shard takes a value: --shard=i/n");
			}
		} else {
			rest.push(arg);
			// An option's value is never a --shard.
			if (TAKES_VALUE.has(arg) && i + 1 < args.length) rest.push(args[++i]);
		}
	}
	return { args: rest, shard };
}
