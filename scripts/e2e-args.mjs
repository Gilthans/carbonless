// What scripts/e2e.mjs reads from Playwright's arguments.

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

/**
 * Whether a Playwright run with `args` may run the Chrome extension's
 * project (CAR-370), which loads extension/dist-test: no `--project`, or
 * one naming `extension`; and no file filter, or one that isn't under
 * crb's own e2e/ (a filter matches by path, so anything else may be an
 * extension spec).
 */
export function runsExtension(args) {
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
	return filters.length === 0 || filters.some((f) => !/^e2e\//.test(f));
}
