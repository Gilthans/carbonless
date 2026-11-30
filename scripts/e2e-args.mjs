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
 * A CLI file filter as Playwright reads it: `:line[:col]` dropped, then a
 * case-insensitive regex (`/re/flags` as written) tested against each
 * test file's absolute path (playwright/lib/util.js: parseLocationArg,
 * forceRegExp). So `e2e/update.spec.ts` matches
 * `extension/e2e/update.spec.ts` too.
 */
function fileFilter(arg) {
	const file = /^(.*?):(\d+):?(\d+)?$/.exec(arg)?.[1] ?? arg;
	const slashed = file.match(/^\/(.*)\/([gi]*)$/);
	const re = slashed
		? new RegExp(slashed[1], slashed[2].replace("g", ""))
		: new RegExp(file, "i");
	return (path) => re.test(path);
}

/**
 * Whether a Playwright run with `args` may run the Chrome extension's
 * project (CAR-370), which loads extension/dist-test: no `--project`, or
 * one naming `extension`; and no file filter, or one that matches an
 * extension spec the way Playwright matches it (`specs`: their absolute
 * paths). A filter that isn't a valid regex is taken to match.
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
	return filters.some((f) => {
		let matches;
		try {
			matches = fileFilter(f);
		} catch {
			return true;
		}
		return paths.some(matches);
	});
}
