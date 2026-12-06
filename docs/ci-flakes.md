# CI flakes

The target: CI green on at least 98% of runs when the code has no bug. A
failed run with no bug in the code is a flake. This is how CI tells them
apart and how the rate is tracked.

## A verdict for every failure

Each test job in `ci.yml` (`checks`, `windows-agent`, each `e2e (n/4)`
shard) ends with "Label failures flaky or consistent"
(`scripts/test-outcomes.mjs`). When the tests step failed, it reruns only
the failed tests once, at the same commit (Vitest: the failed files;
Playwright: each failed test's `file:line` in its projects, unsharded, on
the shard's build), and labels each failure:

| verdict | meaning |
| --- | --- |
| flaky | failed, then passed on rerun |
| consistent | failed again: a bug, or a flake that fails twice |
| not-rerun | the rerun never ran it, or didn't finish; over 10 failures (or 10 files to rerun) there is no rerun (a real bug: no 20-minute rerun) |

Vitest's **unhandled errors** (a rejection or a timer that fires after
its test ended) fail the run with every test passed, and its JSON report
leaves them out. `scripts/vitest-unhandled-reporter.mjs` writes them
next to the report, each with the test file Vitest traced it to (when
the timing lets it). It makes the report's folder itself (Vitest may
call it before the JSON reporter has), and a write it can't make is
logged, never thrown: it is diagnostics, and a throw would fail a green
run (CAR-214). Each is labelled like a test (title `(unhandled error)`):
its file reruns. Since the same error may be traced on one run and not
the other, any unhandled error in the rerun counts against every such
failure it could be (consistent), and one passes (flaky) only when the
rerun had none that could be it and ran its file. One Vitest couldn't
trace (file `(unknown file)`) reruns every file the run had, and is
flaky only when the rerun ran all of them with no unhandled error: so
only a small run (windows-agent's) gets a verdict; a full unit run is
over the cap and stays not-rerun. The reporter always writes its file,
if empty: a Vitest report with none next to it means the write failed
and an error may be lost, so the job gets one more failure,
`(unhandled error)` of `(unknown file)`, not rerun, and can't read as
flaky or passed.

**The job stays failed either way.** The rerun is diagnosis, not a retry:
the tests step already failed the job, and the labelling step's own result
is ignored (`continue-on-error`). No test is retried into a pass
(CLAUDE.md, "No automatic retries").

The job's verdict, worst first: `consistent`; `non-test` (a step other than
the tests failed: install, lint, typecheck, build, the pack smoke test, a
global setup, a tests step that failed with no failed test, such as a
hang); `not-rerun`; `flaky` (every failure passed on rerun); `passed`.

Where to see it:

- The run's **summary** page: a table per job of the failed tests, their
  verdicts and error heads.
- Artifact `test-outcomes-<job>-<attempt>-<verdict>` (kept 90 days; `<job>`
  is `checks`, `windows-agent` or `e2e-<n>`, `<verdict>` the job's, `none`
  when the step didn't finish): `test-outcomes.json` with the run id,
  attempt, job, sha, branch, event, the job's verdict and each failed
  test's file, title, project (`chromium`/`phone`, or none for Vitest),
  verdict, error and rerun error. The verdict in the name lets
  `pnpm ci-flakes` read most jobs without downloading anything.

The tests step writes its JSON report to `$CRB_TEST_JSON`, which
`vitest.config.ts` and `playwright.config.ts` add as a reporter when set.

## The flake rate

```sh
pnpm ci-flakes                      # last 7 days
pnpm ci-flakes --since 7d,30d       # both, from one collection
pnpm ci-flakes --since 30d --branch master
pnpm ci-flakes --json               # everything, for scripts
```

It lists `ci.yml`'s runs in the window a day at a time (the API answers at
most 1,000 runs per query: a day whose count is over that is halved before
its pages are read, and a listing shorter than its count fails the report), with every attempt (the
runs API shows only a run's last attempt; a rerun that turned green would
hide the failure). For each run with a failed attempt it lists the
artifacts once: their names carry each job's verdict. It downloads only a
flaky job's document (for its tests; a document whose verdict disagrees
with its name counts unknown) and lists the jobs only when they can change
the verdict (not when a later attempt passed, nor when an outcome already
says consistent or non-test). The jobs show a failed job with no outcome,
one that failed after its label step (non-test), and the `e2e` summary job
failing in a step other than "A shard failed" (non-test).

**Runs from forks** (a pull request whose head is another repository) run
the fork's own `ci.yml`, which can upload any outcome: they are counted on
their own line and never read, so they never move the rate or the top
flaky tests.

Any read that fails (a rate limit, a 404, a 5xx after three tries) fails
the report: missing data never counts as "unknown". Only a run with no
outcome artifacts, or expired ones, has none. A document that is malformed
or names another run (artifacts are a run's own data, a fork's PR too) is
warned about and counted unknown. It prints the API calls it used
(stderr). On 2026-11-16 one `--since 7d,30d` took 344 calls in about 4
minutes (443 runs; most failed ones from before the outcomes existed, so
each needed a jobs listing). Once failed attempts have outcomes, it is
about one listing per day of the window, one artifact listing per run
with a failed attempt, one download per flaky job, and the jobs only for
re-run attempts that didn't pass or missing outcomes: well inside the
weekly job's 1,000 an hour at today's pace. If it ever runs out, the
report fails (red), it doesn't undercount.

A failed attempt is:

- **flaky** when each failed test job's failures all passed on rerun, or a
  later attempt of the same run passed (same commit);
- **consistent** when a test failed again;
- **non-test** when something other than a test failed;
- **unknown** when a failed job left no outcome (runs from before this, a
  lost runner), or one without a verdict: not rerun (over the cap, or cut
  short), or a malformed document.

Flake rate = flaky attempts ÷ attempts that passed or failed (cancelled,
skipped, awaiting approval, neutral or stale ones, and running ones, aside),
and the same for pushes to master alone. Consistent,
non-test and unknown failures are counted apart. Then the top flaky tests:
how often, last seen, the job, a link to the last run. The `e2e` job only
sums up the shards: its failure counts on its own only when it failed in
another step than "A shard failed".

## Before a PR is ready

Every e2e test a PR adds or changes passes `pnpm flake-check --changed
origin/master --runs 10` first (CAR-434), and the report and PR body give
its passed counts, so a flaky new test fails on its own PR rather than
later on an unrelated one. `--changed` finds the tests from the diff
(`scripts/changed-tests.mjs`): a test whose lines changed, or whose
describe's hooks or settings (`test.beforeEach`, `test.use`, a
describe-level `test.skip`) or title changed. A changed helper, shared
fixture or app code changes no test; run the specs it touches by hand
when it matters. Each test runs on chromium and on the phone, unless it
skips one (`test.skip(isMobile)`, `test.skip(!isMobile)`, also as a
fixture function); `CRB_NO_PHONE` is ignored, and a test that seems to
skip both runs on both. A template title (`` `marks ${kind}` ``) greps
with `.*` for the substitution, a non-literal title with `.*` for the
whole: they may run a few neighbours too. A planned test that got no run
on a planned project (its grep missed it) fails the check, by name. The
queue counts spec files × runs, so a spec with many changed tests is a
short run that holds its slot a while.

## Tracking

The `Flake report` workflow (`.github/workflows/flake-report.yml`) runs
every Monday morning (UTC) and on demand: the 7- and 30-day reports (one
collection) in its summary, and it fails when the 7-day rate is over 2%,
or when the report can't read what it needs. It runs no tests and is the
only workflow job with a token (read-only Actions, 1,000 API calls an
hour).

## Lint rules

The test rules most likely to bring flakes back are lint errors (CAR-260),
as Biome GritQL plugins in `biome-plugins/`, scoped in `biome.json`:

- `no-wait-for-timeout`: no `page.waitForTimeout`.
- `no-test-retries`: no Playwright `retries` or Vitest `retry` other than
  0, in a config, `test.describe.configure` or a test's options.
- `no-wall-clock-assert`: no `expect(Date.now() - t)` or
  `expect(performance.now() - t)`. CPU time goes through `test/cpu.ts`, and
  "doesn't wait" is a hold. A difference kept in a variable first isn't
  caught.
- `no-sleep-in-tests`: no awaited fixed sleep (`new Promise` around a
  `setTimeout`, `node:timers/promises`), a counted loop of them or a
  `Promise.race` against one. A 0 ms timer and a poll in a `while`,
  `do … while` or `for (;;)` loop are fine. Two sleeps are allowed, from
  `test/sleep.ts`: `quietFor(ms, why)`, a window for something that must
  not happen, and `fakeDelay(ms)`, a fake's own latency. A `quietFor` in a
  before/after hook or over 500 ms is flagged too. Anything else takes a
  `biome-ignore lint/plugin/<rule>: <why>`.

Scope: test files (`*.test.ts(x)`), the files directly in `e2e/` and
`test/` (not the fakes in `test/fake-gh/` and `test/fake-acp/`), and, for
retries, the Playwright and Vitest configs. Biome matches a plugin's
`includes` against the file's absolute path. `e2e/*.ts` never matches,
and neither a `./` anchor nor a negation pins a glob to the repo root, so
each glob starts with `**/`. As a result, a directory named `e2e` or
`test` anywhere puts the files directly inside it in scope, including one
above the checkout. A checkout at `~/test/carbonless` stays out (its files
aren't directly in `test/`), but a checkout whose own folder is named
`test` has its top-level config files in scope. A broken plugin only logs
"errored" and fails nothing: `scripts/test-rule-plugins.test.ts` checks
each rule on good and bad samples, and that every plugin loads.

### Unused code (knip)

`pnpm lint` also runs [knip](https://knip.dev) (CAR-262), configured in
`knip.jsonc`: it fails on a file nothing reaches, an export nobody imports
(one used only in its own file too: drop the `export`), an exported type
nobody imports, a dependency nothing uses, and a package or binary used but
not listed. It follows imports from the entries: `src/cli.ts`, the web app
(Vite's `index.html`), the tests, package.json's scripts and the workflows.
Something used in a way it can't see (spawned by path, run by hand or by a
timer, data read at run time) goes in `knip.jsonc` with a comment saying
why: a script or helper as an `entry`, data under `ignore`, a system tool
under `ignoreBinaries`. Vitest's and Playwright's plugins are off (loading
their configs outside the test queue throws, or starts a trace run), so a
new test setup file or reporter named in those configs goes into `entry`
by hand.

### Shell scripts (shellcheck)

`pnpm lint` ends with `node scripts/shellcheck.mjs` (CAR-314): a pinned
[shellcheck](https://www.shellcheck.net) on every tracked `*.sh`/`*.bash`
file, every file with a sh/bash shebang (`test/fake-gh/gh`), and the sh and
bash `run:` steps of `.github/workflows/*.yml`, reported at their line and
column in the workflow. A `run:` shape it can't read (a script starting on
the next line, `>`, escapes in quotes) fails lint naming the line: use
`run: |`. The binary is the release for the machine's platform, downloaded
once (60 s timeout) into `node_modules/.cache/shellcheck/` and checked
against its sha256 in the script: a mismatch always fails. A failed
download fails in CI (`$CI`) and locally prints `shellcheck SKIPPED` and
passes; a platform without a release (Windows) skips, saying so. The repo's
`.shellcheckrc` (`source ./lib.sh` from the script's directory) applies to
every check, never `~/.shellcheckrc`. Workflow steps are checked as Actions
runs them (`set -e`), with SC2016 off (`node -e '…${x}…'` is JavaScript).
Fix a finding, or disable it on its line with a reason:
`# shellcheck disable=SC2015 # why`.
