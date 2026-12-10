import { availableParallelism } from "node:os";
import { defineConfig, devices } from "@playwright/test";
import { parseShard, shardMatchers } from "./scripts/e2e-shards.mjs";
import { queuedWorkers, requireQueue } from "./scripts/queue-guard.mjs";
import { startTraceRun } from "./test/trace-run";

// `playwright test --list` only reads the specs; any other `test` runs them.
if (process.argv.includes("test") && !process.argv.includes("--list")) {
	requireQueue("pnpm test:e2e [specs...]");
}

// Test traces (docs/test-profiling.md): the main process picks the run's
// directory; workers inherit it ($CRB_TRACE_DIR) and e2e/trace-reporter.ts
// writes a span per test, its setup phases and steps.
if (!process.env.TEST_WORKER_INDEX) startTraceRun("e2e");
const TRACE_REPORTER = ["./e2e/trace-reporter.ts"] as const;
/** The projects' testDir unless one sets its own; shard() reads it too. */
const TEST_DIR = "e2e";

// Each worker's tests share one crb serve, each test on a throwaway git repo
// of its own (e2e/shared-server.ts; some take their own server, see
// e2e/fixtures.ts), so there is no webServer here. Run via `pnpm test:e2e`,
// which builds first.
export default defineConfig({
	testDir: TEST_DIR,
	fullyParallel: true,
	// One crb start, clone and browser launch before the workers start, so
	// their first tests don't all load cold at once (e2e/global-setup.ts).
	globalSetup: "./e2e/global-setup.ts",
	// A run in the queue (scripts/queue.mjs) shares the machine with the
	// other slots only: a worker per core it gets. CI has no queue but a
	// runner of its own: the cores but one, as a lone slot gets (Playwright's
	// default, half the cores, left a 4-core shard at 2 workers: CAR-524).
	// Otherwise Playwright's default.
	workers:
		queuedWorkers(availableParallelism()) ??
		(process.env.CI ? Math.max(1, availableParallelism() - 1) : undefined),
	forbidOnly: !!process.env.CI,
	// No retries, in CI either: a flaky test must fail visibly to get fixed.
	retries: 0,
	// CI: annotations, a log, and an HTML report the workflow uploads on failure.
	// CRB_TEST_JSON: also a JSON report, from which scripts/test-outcomes.mjs
	// labels each failure flaky or consistent (docs/ci-flakes.md).
	reporter: [
		...(process.env.CI
			? ([["github"], ["list"], ["html", { open: "never" }]] as const)
			: ([["list"]] as const)),
		TRACE_REPORTER,
		...(process.env.CRB_TEST_JSON
			? ([["json", { outputFile: process.env.CRB_TEST_JSON }]] as const)
			: []),
	],
	// An expect waits for what the page brings: often a chain of requests
	// (a reload reads the overview, then the threads, then the comments),
	// which a machine running several suites stretches past the 5 s default.
	// Speed isn't what these tests check; a missing thing still fails.
	expect: { timeout: 10_000 },
	use: {
		trace: "retain-on-failure",
	},
	// The whole suite runs on desktop and on a phone. Pixel 7 is Chromium, so
	// no other browser needs installing; layout-specific tests skip on `isMobile`.
	// CRB_NO_PHONE=1 leaves the phone out (half the run): while iterating on
	// changes that don't touch layout, never in the final pre-PR verify
	// (CLAUDE.md, "Development").
	// The Chrome extension's own specs (CAR-370) load its test build into a
	// persistent Chromium context of their own (extension/e2e/fixtures.ts):
	// desktop only, as Chrome on phones runs no extensions. Its section's
	// layout on a phone is e2e/extension-settings.spec.ts's.
	projects: shard([
		{ name: "chromium", use: { ...devices["Desktop Chrome"] } },
		...(process.env.CRB_NO_PHONE === "1"
			? []
			: [{ name: "phone", use: { ...devices["Pixel 7"] } }]),
		{
			name: "extension",
			testDir: "extension/e2e",
			use: { ...devices["Desktop Chrome"] },
		},
	]),
});

/**
 * With $CRB_E2E_SHARD (`i/n`, set by scripts/e2e.mjs from `--shard`), each
 * project keeps only its spec files in shard i, the shards cut to about
 * equal measured time (scripts/e2e-shards.mjs, CAR-524). The plan lists
 * spec files as Playwright's default testMatch does, so a project with a
 * testMatch of its own is refused rather than overwritten.
 * scripts/e2e-shards-config.test.ts loads this config and checks every
 * (project, spec) lands in exactly one shard.
 */
function shard<P extends { name: string; testDir?: string }>(projects: P[]) {
	const value = process.env.CRB_E2E_SHARD;
	if (!value) return projects;
	const own = projects.filter((p) => "testMatch" in p).map((p) => p.name);
	if (own.length) {
		throw new Error(
			`$CRB_E2E_SHARD can't shard a project with its own testMatch: ${own.join(", ")} (scripts/e2e-shards.mjs lists Playwright's default)`,
		);
	}
	const { index, count } = parseShard(value);
	const matchers = shardMatchers(
		import.meta.dirname,
		projects.map((p) => ({ name: p.name, testDir: p.testDir ?? TEST_DIR })),
		index,
		count,
	);
	return projects.map((p) => ({ ...p, testMatch: matchers[p.name] }));
}
