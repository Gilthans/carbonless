import { createHash } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { argsSummary, type SpanContext, tracer } from "../src/server/trace";

/*
 * Test runs trace themselves (docs/test-profiling.md): the runner's main
 * process picks the run's directory and passes it down as $CRB_TRACE_DIR
 * (tests set their own XDG_CACHE_HOME, so no one below may compute it);
 * every process under it (workers, crb, the fake gh) writes its own file
 * there. CRB_TEST_TRACES=0 turns it off.
 */

/**
 * Where every run's traces go: ~/.cache/carbonless/test-traces, or
 * $CRB_TEST_TRACE_ROOT (CI: a directory it uploads as an artifact).
 */
export function traceRoot(env: NodeJS.ProcessEnv = process.env): string {
	if (env.CRB_TEST_TRACE_ROOT) return env.CRB_TEST_TRACE_ROOT;
	// Unset, empty or relative (invalid, says the XDG spec): ~/.cache, as
	// for crb itself (src/server/paths.ts) and a worktree's .envrc.
	const xdg = env.XDG_CACHE_HOME;
	const cache = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache");
	return join(cache, "carbonless", "test-traces");
}

/** How long runs are kept. */
export const KEEP_MS = 7 * 24 * 60 * 60_000;

/** The runs' total size kept at most (CAR-338): the oldest go first. */
const MAX_BYTES = 2 * 1024 ** 3;

/** A run written to this recently may still be running: the size cap keeps it. */
const LIVE_MS = 60 * 60_000;

/** A run directory's total size and its newest change (itself or any file in it). */
function runStats(path: string): { size: number; changedMs: number } {
	const top = statSync(path);
	let size = 0;
	let changedMs = top.mtimeMs;
	for (const name of readdirSync(path, { recursive: true })) {
		try {
			const s = statSync(join(path, String(name)));
			changedMs = Math.max(changedMs, s.mtimeMs);
			if (s.isFile()) size += s.size;
		} catch {
			// Gone meanwhile.
		}
	}
	return { size, changedMs };
}

/**
 * The finished runs' stats, kept in `<root>/.sizes.json` (a file, which
 * test-profile's run listing skips) so a prune walks only the runs it
 * hasn't seen finished: walking every file of a week of runs took ~3 s
 * per runner start on the devbox (111k files). Only a memo: lost or
 * unreadable, the runs are walked again. A run is remembered only once
 * nothing in it changed for MEMO_AFTER_MS, so a run stuck on a hold for
 * an hour that then appends again is still walked (and seen live). Two
 * runners pruning at once may each cut a run the other just cut, one run
 * more than needed at worst; the memo's last writer wins.
 */
const MEMO = ".sizes.json";
const MEMO_AFTER_MS = 24 * 60 * 60_000;
/** A memo write that died (its runner killed) is removed after this. */
const MEMO_TMP_MAX_AGE_MS = 24 * 60 * 60_000;

interface Memo {
	[run: string]: { size: number; changedMs: number; dirMs: number };
}

function readMemo(root: string): Memo {
	try {
		const parsed = JSON.parse(readFileSync(join(root, MEMO), "utf8"));
		return typeof parsed === "object" && parsed !== null ? parsed : {};
	} catch {
		return {};
	}
}

function writeMemo(root: string, memo: Memo): void {
	try {
		const tmp = join(root, `${MEMO}.${process.pid}.tmp`);
		writeFileSync(tmp, JSON.stringify(memo));
		renameSync(tmp, join(root, MEMO));
	} catch {
		// Only a memo.
	}
}

/**
 * Removes run directories last changed before `now - keepMs`, then the
 * oldest while all of them total more than `maxBytes` (never one changed
 * in the last LIVE_MS: another runner's, still going); returns their
 * names.
 */
export function pruneRuns(
	root: string,
	now = Date.now(),
	keepMs = KEEP_MS,
	maxBytes = MAX_BYTES,
): string[] {
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return [];
	}
	const gone: string[] = [];
	const left: { name: string; size: number; changedMs: number }[] = [];
	const memo = readMemo(root);
	const nextMemo: Memo = {};
	for (const name of names) {
		const path = join(root, name);
		try {
			const top = statSync(path);
			if (!top.isDirectory()) {
				if (
					name.startsWith(`${MEMO}.`) &&
					name.endsWith(".tmp") &&
					now - top.mtimeMs > MEMO_TMP_MAX_AGE_MS
				) {
					rmSync(path, { force: true });
				}
				continue;
			}
			const known = memo[name];
			const stats =
				known && known.dirMs === top.mtimeMs ? known : runStats(path);
			if (stats.changedMs < now - keepMs) {
				rmSync(path, { recursive: true, force: true });
				gone.push(name);
			} else {
				left.push({ name, size: stats.size, changedMs: stats.changedMs });
				// A run that may still grow is walked again next time.
				if (now - stats.changedMs >= MEMO_AFTER_MS) {
					nextMemo[name] = {
						size: stats.size,
						changedMs: stats.changedMs,
						dirMs: top.mtimeMs,
					};
				}
			}
		} catch {
			// Another run pruned it first.
		}
	}
	let total = left.reduce((sum, r) => sum + r.size, 0);
	left.sort((a, b) => a.changedMs - b.changedMs || (a.name < b.name ? -1 : 1));
	for (const run of left) {
		if (total <= maxBytes) break;
		if (now - run.changedMs < LIVE_MS) continue;
		try {
			rmSync(join(root, run.name), { recursive: true, force: true });
			gone.push(run.name);
			total -= run.size;
			delete nextMemo[run.name];
		} catch {
			// Kept.
		}
	}
	writeMemo(root, nextMemo);
	return gone;
}

/**
 * In a runner's main process: the run's trace directory, made (pruning old
 * runs first) and set as $CRB_TRACE_DIR and $CRB_TRACE_RUN for everything
 * below. Kept when already set (a worker re-reading the config). Null when
 * CRB_TEST_TRACES=0, or when anything fails: tracing never fails a run.
 */
export function startTraceRun(kind: "e2e" | "unit"): string | null {
	if (process.env.CRB_TEST_TRACES === "0") return null;
	if (process.env.CRB_TRACE_DIR) return process.env.CRB_TRACE_DIR;
	try {
		const root = traceRoot();
		pruneRuns(root);
		const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${kind}-${process.pid}`;
		const dir = join(root, id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "run.json"),
			`${JSON.stringify({ id, kind, startedAt: new Date().toISOString(), cwd: process.cwd(), argv: process.argv.slice(2) })}\n`,
		);
		process.env.CRB_TRACE_DIR = dir;
		process.env.CRB_TRACE_RUN = id;
		return dir;
	} catch (error) {
		process.stderr.write(`test traces off: ${(error as Error).message}\n`);
		return null;
	}
}

/**
 * The ids of a Playwright test's span, the same in its worker (which hands
 * them to crb as TRACEPARENT) and in the reporter (which writes the span):
 * derived from the run and the test's id, retry and repeat.
 */
export function testSpanContext(
	run: string,
	testId: string,
	retry: number,
	repeatEachIndex: number,
): SpanContext {
	const h = createHash("sha256")
		.update(`${run}\0${testId}\0${retry}\0${repeatEachIndex}`)
		.digest("hex");
	return { traceId: h.slice(0, 32), spanId: h.slice(32, 48) };
}

/**
 * Runs a fixture's git command `run` as a span `git <subcommand>` under the
 * current test (marked crb.fixture), when tracing.
 */
export function fixtureGit<T>(args: readonly string[], run: () => T): T {
	const traced = tracer();
	if (!traced.enabled) return run();
	const span = traced.start(
		`git ${args[0] ?? "?"}`,
		{ args: argsSummary(args), "crb.fixture": true },
		{ kind: "client" },
	);
	try {
		return run();
	} catch (error) {
		span.end(undefined, (error as Error).message);
		throw error;
	} finally {
		span.end();
	}
}
