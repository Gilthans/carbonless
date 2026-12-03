#!/usr/bin/env node
// Runs the given tests many times, optionally on a loaded machine, to catch
// a flaky test before it reaches everyone's `pnpm verify`.
//
//   pnpm flake-check <test or spec files...> [--runs N] [--load L]
//                    [-g <title>] [--project chromium|phone]
//   pnpm flake-check --changed [base] [--runs N] [--load L] [--list]
//
// Unit files (*.test.ts[x]) run N times in fresh Vitest processes; e2e specs
// (e2e/*.spec.ts) are built once and run with --repeat-each=N on both
// Playwright projects (or the --project ones; CRB_NO_PHONE=1 drops the
// phone). --load L adds L busy loops alongside (default none: the devbox is
// loaded by other agents already, and loops slow their runs too). Defaults:
// N=5. Waits its turn in the machine's test queue, if it has one
// (scripts/queue.mjs). A signal stops the current run, the loops and the check.
//
// --changed runs exactly the e2e tests added or changed since `base` (the
// merge-base of it and HEAD; default $CRB_BASE, else the branch this one
// forked from, as verify:fast), each by its title, on chromium and the
// phone unless it skips one (CRB_NO_PHONE is ignored: the ready check runs
// the phone wherever a test does), the extension's on their project; then
// lists each test's passed runs per project, and fails when a planned test
// got no run on a planned project. A test counts as changed when a changed
// line falls inside it, or inside a hook or setting of its describe
// (scripts/changed-tests.mjs); a changed helper or shared fixture
// (e2e/fixtures.ts) changes no test. --list prints the tests and runs
// nothing.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { changedTests, checkRuns, planRuns } from "./changed-tests.mjs";
import { parseFlakeArgs } from "./flake-check-args.mjs";
import { defaultBase } from "./fork-point.mjs";

const parsed = parseFlakeArgs(process.argv.slice(2));
if ("error" in parsed) {
	console.error(`flake-check: ${parsed.error}`);
	console.error(
		"usage: pnpm flake-check <x.test.ts | e2e/x.spec.ts ...> [--runs N] [--load L] [-g title] [--project name]\n" +
			"       pnpm flake-check --changed [base] [--runs N] [--load L] [--list]",
	);
	process.exit(2);
}

// --changed: the runs, planned before the turn in the queue (which counts
// their spec files), in a file whose path goes to the run inside it
// (CRB_FLAKE_PLAN). Only a run in its held slot takes a plan it is given.
let plan = null;
let planDir = null;
if (parsed.changed !== undefined) {
	if (process.env.CRB_QUEUE_HELD && process.env.CRB_FLAKE_PLAN) {
		plan = JSON.parse(readFileSync(process.env.CRB_FLAKE_PLAN, "utf8"));
	} else {
		delete process.env.CRB_FLAKE_PLAN;
		const base = defaultBase(parsed.changed);
		let tests;
		try {
			tests = changedTests({ base });
		} catch (e) {
			console.error(`flake-check: can't diff against ${base}: ${e.message}`);
			process.exit(2);
		}
		plan = planRuns(tests);
		const count = plan.reduce((n, r) => n + r.tests.length, 0);
		console.log(
			`flake-check --changed ${base}: ${count} new or changed e2e test(s)`,
		);
		if (process.env.CRB_NO_PHONE === "1" && count) {
			console.log(
				"  (CRB_NO_PHONE=1 is ignored: the phone runs wherever a test does)",
			);
		}
		for (const run of plan) {
			console.log(`  ${run.projects.join(" + ")}:`);
			for (const t of run.tests) {
				console.log(`    ${t.name}${t.note ? `  (${t.note})` : ""}`);
			}
		}
		if (parsed.list || !count) process.exit(0);
		planDir = mkdtempSync(join(tmpdir(), "crb-flake-plan-"));
		process.env.CRB_FLAKE_PLAN = join(planDir, "plan.json");
		writeFileSync(process.env.CRB_FLAKE_PLAN, JSON.stringify(plan));
		process.on("exit", () => rmSync(planDir, { recursive: true, force: true }));
	}
}

if (!process.env.CRB_QUEUE_HELD && !process.env.CRB_NO_QUEUE) {
	// The queue runs this script again inside the lock; a signal goes to it.
	const queued = spawn(
		process.execPath,
		[
			"scripts/queue.mjs",
			process.execPath,
			import.meta.filename,
			...process.argv.slice(2),
		],
		{ stdio: "inherit" },
	);
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(sig, () => queued.kill(sig));
	}
	queued.on("exit", (status) => process.exit(status ?? 1));
} else {
	await check();
}

async function check() {
	const { runs, load, grep, projects, units, specs } = parsed;

	// The loops come out of the runs' share of the machine (queue-guard.mjs).
	if (load) process.env.CRB_QUEUE_LOAD = String(load);
	const loops = Array.from({ length: load }, () =>
		spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }),
	);
	let current = null;
	const stop = () => {
		for (const l of loops) l.kill("SIGKILL");
	};
	process.on("exit", stop);
	const codes = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(sig, () => {
			// The run's own group: Vitest's or Playwright's workers and servers.
			if (current) {
				try {
					process.kill(-current.pid, "SIGTERM");
				} catch {}
			}
			process.exit(128 + codes[sig]);
		});
	}

	const sh = (cmd, a) => {
		console.log(
			`\n$ ${cmd} ${a.join(" ")}   (load ${loadavg()[0].toFixed(1)})`,
		);
		return new Promise((done) => {
			current = spawn(cmd, a, { stdio: "inherit", detached: true });
			current.on("exit", (status) => {
				current = null;
				done(status ?? 1);
			});
		});
	};

	const results = [];
	/** --changed: each planned test's runs per project (checkRuns). */
	const rows = [];
	const missing = [];
	if (units.length) {
		const vitest = ["exec", "vitest", "run", ...units];
		if (grep) vitest.push("-t", grep);
		for (let i = 1; i <= runs; i++) {
			results.push([`unit run ${i}/${runs}`, await sh("pnpm", vitest)]);
		}
	}
	// The ready check runs the phone wherever a test does.
	if (plan) delete process.env.CRB_NO_PHONE;
	for (const run of plan ?? []) {
		// The JSON report (playwright.config.ts) gives each test's runs.
		const dir = mkdtempSync(join(tmpdir(), "crb-flake-"));
		process.env.CRB_TEST_JSON = join(dir, "report.json");
		const pw = [
			"scripts/e2e.mjs",
			...run.specs,
			`--repeat-each=${runs}`,
			...run.projects.map((p) => `--project=${p}`),
			"-g",
			run.grep,
		];
		const status = await sh("node", pw);
		results.push([`e2e ×${runs} ${run.projects.join(" + ")}`, status]);
		let report = null;
		try {
			report = JSON.parse(readFileSync(process.env.CRB_TEST_JSON, "utf8"));
		} catch {}
		const checked = checkRuns(report, run);
		rows.push(...checked.rows);
		missing.push(...checked.missing);
		rmSync(dir, { recursive: true, force: true });
	}
	if (specs.length) {
		// Builds, then runs on a dist no other build in this tree changes
		// meanwhile (scripts/e2e.mjs; this run's slot already held).
		const pw = [
			"scripts/e2e.mjs",
			...specs,
			`--repeat-each=${runs}`,
			...projects.map((p) => `--project=${p}`),
		];
		if (grep) pw.push("-g", grep);
		results.push([`e2e ×${runs}`, await sh("node", pw)]);
	}

	console.log(`\nflake-check, ${load} busy loops:`);
	for (const [what, status] of results) {
		console.log(`  ${status === 0 ? "pass" : "FAIL"}  ${what}`);
	}
	if (rows.length) console.log("\npassed runs per test:");
	for (const { name, note, cells } of rows) {
		const text = Object.entries(cells).map(
			([p, c]) =>
				`${c.passed}/${c.runs} ${p}${c.skipped ? ` (${c.skipped} skipped)` : ""}`,
		);
		console.log(`  ${text.join("  ")}  ${name}${note ? `  (${note})` : ""}`);
	}
	// A planned test with no run is a miss, never a pass.
	for (const { name, project } of missing) {
		console.log(`  FAIL  planned test ran 0 times on ${project}: ${name}`);
	}
	if (missing.length) process.exit(1);
	process.exit(results.length && results.every(([, s]) => s === 0) ? 0 : 1);
}
