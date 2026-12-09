# PR presets Implementation Plan (CAR-334)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A PR on an allowed repo whose body carries `<!-- crb-preset: crb-preset/<case> -->` opens, for every new reviewer, on the preset's patch sets and marks, with a noticeable Overview banner that telegraphs the pre-made marks and offers Reset to preset.

**Architecture:** Pure preset vocabulary in `src/shared/preset/` (marker, file, mark resolution in the full diff and in the since view), shared by the server and the gallery builder. The server loads the preset branch (`src/server/preset/fetch.ts`), applies it through the existing write path (`ensurePatchset`, `recordStates`) with an informational `details.preset` tag (`src/server/preset/apply.ts`), and derives the banner's state from the tags (`src/server/preset/status.ts`) onto `SessionInfo.preset`. Reset starts a new review and moves the PR's lookup ref to it with compare-and-swap. The web shows the banner on the Overview and a stamp beside the patch set graph.

**Tech Stack:** Node 24, TypeScript, Fastify, git CLI, React + TanStack Query + Tailwind, Vitest, Playwright, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-03-pr-presets-design.md` (owner-approved 2026-12-06: "The spec looks good. Let's move to implement"). Read it with this plan.

## Global Constraints

- **Base.** #296's builder (`scripts/gallery/case.ts`, `scripts/gallery-case.ts`, `scripts/gallery/cases/*`, `e2e/preset-case.ts`) is not on master. Before Task 1, the implementation branch `car-334-pr-presets` starts from `origin/car-334-preset-patchsets` (PR #296's head) with this design branch merged in (`git merge car-334-presets-design`). The PR replaces #296 (`Fixes CAR-334`; close #296 pointing at it).
- Owner, 2026-12-03, verbatim: "If a PR uses this feature, there should be a noticable banner in the overview page that says this PR has pre made marks. The banner should have the option to reset to the original state if there are any local changes, and it is allowed to have marks premade on patchsets, since this is a telegraphed gallery case. I want all this implemented in the first go". Nothing in the spec is deferred to a follow-up.
- Marker: the first `<!-- crb-preset: <name> -->` in the PR body; name must match `^crb-preset/[a-z0-9][a-z0-9-]{0,62}$`.
- Allow-list: built in `gilthans/carbonless-gallery`, `gilthans/carbonless-scratch` (compared lowercased, from `PrMeta`'s canonical owner/repo), plus config `presets.repos: ["owner/repo"]`. Any other repo: marker ignored silently, nothing fetched, nothing shown. No override from a repo or PR.
- Preset branch: `crb-preset/<case>` in the PR's base repo; tip is one commit whose tree holds only `crb-preset.json` and whose parents are every commit the file names. Fetched by `git fetch origin +refs/heads/crb-preset/<case>` with no local ref, only when about to apply.
- File: `{ "v": 1, "patchsets": [{ "head", "base", "marks": [...] }] }`; marks use #296's `Mark` vocabulary plus optional `since: <k>`. Limits: at most **20** patch sets, **500** marks per patch set, **64 KiB** for the file. Over a limit, unparseable, unknown `v`, or naming an OID the fetch didn't bring: refused whole.
- Tag: every event the preset writes carries `details.preset: "<case>@<preset commit short OID>"` (7 hex); patch set starts also carry `details.presetPatchsets: <n>` (the preset's count). Informational only. Marks are written `by: "human"`. No new event type, no new ref kind, no GitHub write.
- Never apply a preset on `--as-of` or `--head` views, on a merged or closed PR, or on a `--review <id>` view.
- A mark that names a line that doesn't exist, or exists more than once, is dropped and counted, never guessed or widened (principle 2). A since-view bulk mark covers only the interdiff's lines (owner's mark-only-visible rule, 2026-11-29).
- Banner copy (exact): icon accessible name and tooltip "Patch sets and marks from the PR's preset"; "Pre-made marks"; "· changed"; "N marks didn't apply" (1: "1 mark didn't apply"); "PS2 of 4"; "· preset updated"; "Preset couldn't load"; "Try again"; "Preset available"; "Applying preset…"; "Reset to preset". Confirm: title "Reset to preset?", body "Your marks and patch sets go back to the preset's. GitHub comments and verdicts stay.", plus "Other reviewers here start over too." when it applies; buttons "Cancel" and "Reset". Review page stamp tooltip: "Pre-made marks · <case>".
- Banner colors: info tokens (accent tint: `border-accent/40 bg-accent/10`), warning states `text-warn`/`bg-warn/10`; tokens only. Icons: `BookmarkIcon` (stamp), `BookmarkSlashIcon` (couldn't load), `UndoIcon` (Reset), `SyncIcon` (Try again), from `@primer/octicons-react`. Not dismissable. Action buttons `min-h-10` (40 px).
- Activity step for the apply phase: span `crb: preset`, text "Applying preset".
- Untrusted input: the PR body, the preset JSON and everything in it. Names and OIDs are validated before reaching git args; paths and line texts are compared as text only, never passed to git; text reaches the DOM only through React text nodes (no `dangerouslySetInnerHTML`).
- Tests: `pnpm test <file>` and `pnpm test:e2e <spec> -g "<title>" --project=chromium`, always in the background (`run_in_background`), in the queue. `CRB_NO_PHONE=1` on every e2e run except Task 10's banner spec, which runs both projects. Unit tests that run git use `GIT_TEST_TIMEOUTS`; loading tests hold, never race a delay; no `waitForTimeout`, no retries.
- Commits: `git commit --only -- <paths>` with a message ending in a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never `git add -A`, never a bare `git stash`.
- Every task ends with `pnpm verify:fast` (background) passing before its commit.

## Review Focus

1. **Two patch sets of one snapshot** (the same `head` and `base` twice): `ensurePatchset` would silently not start the second, so PS numbers would drift from the preset's. Expected: refused whole at parse ("patch set 2 repeats patch set 1"). Test: Task 3.
2. **A `since` that isn't earlier** (`since: k` with k ≥ the patch set's own number, or < 1): expected refused whole at parse, never a since view against a later patch set. Test: Task 3.
3. **Paths and line texts with odd characters** (spaces, a leading `-`, `:(literal)`-looking text, unicode, `\u0000`): expected compared as text only; a control character refused at parse by #296's `pathProblem`; nothing reaches git. Test: Tasks 2 and 3.
4. **Whitespace-only clusters** under `review-remaining` in the full diff: a preset has no view settings, so it marks as the page does with Ignore whitespace off (every unreviewed cluster, whitespace-only ones too). Test: Task 2.
5. **The preset fetch hangs or the branch is gone** (deleted on GitHub, network down): the open must not hang or fail; it goes on as a plain PR with "Preset couldn't load" and the reason. Test: Task 6 (missing branch, timeout via signal).

---

## File Structure

| File | Responsibility |
|---|---|
| `src/shared/preset/marker.ts` | Marker parse, name rule, allow-list check |
| `src/shared/preset/file.ts` | `crb-preset.json` types, parse, limits |
| `src/shared/preset/marks.ts` | Mark vocabulary and full-diff resolution (moved from #296's `case.ts`) |
| `src/shared/preset/sinceMarks.ts` | Since-view mark resolution |
| `src/server/preset/fetch.ts` | Fetch and check the preset branch; the rebuilt check; test gate |
| `src/server/preset/apply.ts` | Write a loaded preset into a review through the existing write path |
| `src/server/preset/status.ts` | Fold the preset tags of a reviewer's events into the banner's facts |
| `src/server/preset/note.ts` | The dropped-marks note, `$XDG_STATE_HOME/carbonless/preset/<review-id>.json` |
| `src/web/overview/PresetBanner.tsx` | The Overview banner and its Reset / Try again actions |
| `src/web/files/PresetStamp.tsx` | The stamp beside the patch set graph |
| `src/web/ConfirmPopover.tsx` | The confirm popover, extracted from `CommentEdit.tsx`'s `ConfirmDelete` |
| `scripts/gallery/preset.ts` | The builder's preset file and preset commit |

Modified: `src/server/gh.ts` (`PrMeta.preset`), `src/server/config.ts` (`presets.repos`), `src/server/review/events.ts` and `reviews.ts` (details, progress events, reset storage), `src/server/session.ts`, `src/server/registry.ts`, `src/server/app.ts`, `src/server/testHooks.ts`, `src/server/clone.ts` (`fetchBranchOid`, `lsRemoteBranch`), `src/shared/types.ts`, `src/shared/activity.ts`, `src/client.ts` (`--review`), `src/web/api.ts`, `src/web/overview/OverviewPage.tsx`, `src/web/files/FilesPage.tsx`, `src/web/threads/CommentEdit.tsx`, `scripts/gallery/case.ts`, `scripts/gallery-case.ts`, `scripts/gallery/cases/*.ts`, `scripts/gallery/README.md`, `e2e/preset-case.ts`, `scripts/verify-fast.mjs`, docs.

---

### Task 1: Marker, allow-list and config

**Files:**
- Create: `src/shared/preset/marker.ts`, `src/shared/preset/marker.test.ts`
- Modify: `src/server/gh.ts` (`PrMeta`, `fetchPrMeta`'s `--json` list gains `body`), `src/server/gh.test.ts`, `src/server/config.ts` (`CrbConfig.presets`), `src/server/config.test.ts`

**Interfaces:**
- Produces:
  - `export const PRESET_NAME: RegExp` (`/^crb-preset\/[a-z0-9][a-z0-9-]{0,62}$/`)
  - `export type PresetMarker = { name: string } | { invalid: true }`
  - `export function parsePresetMarker(body: string | null | undefined): PresetMarker | null`
  - `export const BUILT_IN_PRESET_REPOS: readonly string[]`
  - `export function presetAllowed(owner: string, repo: string, extra: readonly string[]): boolean`
  - `PrMeta.preset?: PresetMarker` (set by `fetchPrMeta` from `body`; the body itself is not kept)
  - `CrbConfig.presets: { repos: string[] }` (default `{ repos: [] }`, lowercased, `REPO`-checked like `views[].repos`)

- [ ] **Step 1: Write the failing tests** (`marker.test.ts`)

```ts
it("reads the first marker only", () => {
  expect(parsePresetMarker("x\n<!-- crb-preset: crb-preset/a-1 -->\n<!-- crb-preset: crb-preset/b -->"))
    .toEqual({ name: "crb-preset/a-1" });
});
it("is null without a marker", () => expect(parsePresetMarker("plain")).toBeNull());
it.each([
  "crb-preset/../x", "crb-preset/A", "crb-preset/-a", "refs/heads/x", "crb-preset/a b",
  `crb-preset/${"a".repeat(64)}`, "crb-preset/a;rm -rf", "crb-preset/a\u0000",
])("marks %j invalid, never a name", (n) =>
  expect(parsePresetMarker(`<!-- crb-preset: ${n} -->`)).toEqual({ invalid: true }));
it("allows the playgrounds case-insensitively and config repos only", () => {
  expect(presetAllowed("Gilthans", "Carbonless-Gallery", [])).toBe(true);
  expect(presetAllowed("acme", "widget", [])).toBe(false);
  expect(presetAllowed("Acme", "Widget", ["acme/widget"])).toBe(true);
});
```

`gh.test.ts`: a fake `pr view` answer with `body: "<!-- crb-preset: crb-preset/x -->"` gives `meta.preset` `{ name: "crb-preset/x" }`; with no body, `preset` is absent. `config.test.ts`: `presets.repos: ["Acme/W", "bad"]` reads `["acme/w"]` with one problem; absent reads `[]`.

- [ ] **Step 2: Run them to see them fail**

Run (background): `pnpm test src/shared/preset/marker.test.ts src/server/gh.test.ts src/server/config.test.ts`
Expected: FAIL (module missing; `preset` undefined; `presets` undefined).

- [ ] **Step 3: Implement** `marker.ts`, the `body` field and `preset` in `fetchPrMeta`, and `presets` in `config.ts`'s validation and `DEFAULT_CONFIG`. The marker regex is non-greedy on one HTML comment (`/<!--\s*crb-preset:\s*(\S*?)\s*-->/`); the captured value goes through `PRESET_NAME` and nothing else uses it.

- [ ] **Step 4: Run the tests to see them pass** (same command). Expected: PASS.

- [ ] **Step 5: `pnpm verify:fast`** (background). Expected: green.

- [ ] **Step 6: Commit**

```bash
git commit --only -m "Presets: the PR body's marker, the allow-list, presets.repos (CAR-334)" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- src/shared/preset/marker.ts src/shared/preset/marker.test.ts src/server/gh.ts src/server/gh.test.ts src/server/config.ts src/server/config.test.ts
```

---

### Task 2: Full-diff mark resolution, shared

**Files:**
- Create: `src/shared/preset/marks.ts`, `src/shared/preset/marks.test.ts`
- Modify: `scripts/gallery/case.ts` (re-export `Mark`, `markProblems`, `pathProblem`, `describeMark` from `src/shared/preset/marks.ts`; delete the moved code), `scripts/gallery/case.test.ts` (its `markChanges` tests move to `marks.test.ts` as `resolveMark` tests)

**Interfaces:**
- Produces:
  - `export type Mark` (#296's union, unchanged)
  - `export function pathProblem(path: string): string | null`
  - `export function markProblems(where: string, mark: unknown): string[]`
  - `export type Resolved = { changes: StateChange[] } | { dropped: string }`
  - `export function resolveMark(view: ReviewView, mark: Mark): Resolved` (#296's `markChanges`, but a no-match or multi-match line returns `{ dropped: "no changed line \"…\" in <file>" }` / `{ dropped: "2 changed lines match \"…\" in <file>" }` instead of throwing; an unknown file likewise)
  - `export function describeMark(mark: Mark): string`

- [ ] **Step 1: Write the failing tests** (the principle 2 guard among them):

```ts
it("drops a tick naming a line twice, marking nothing", () => {
  const r = resolveMark(view, { do: "tick", file: "a.txt", lines: ["dup"] });
  expect(r).toEqual({ dropped: expect.stringMatching(/2 changed lines match/) });
});
it("drops a tick naming a line the head lacks", ...);
it("never marks more lines than named", () => {
  const r = resolveMark(view, { do: "tick", file: "a.txt", lines: ["+ two"] }) as { changes: StateChange[] };
  expect(r.changes).toHaveLength(1);
  expect(r.changes[0]?.reviewedLines).toEqual([[1, 2]]); // the one line, of a 3-line cluster
});
it("review-remaining marks whitespace-only clusters too (Ignore whitespace off)", ...);
it("matches odd paths and texts as text only", ...); // path "-x/a b.txt", line ":(literal)*"
```

- [ ] **Step 2: Run** `pnpm test src/shared/preset/marks.test.ts scripts/gallery/case.test.ts` (background). Expected: FAIL.

- [ ] **Step 3: Move the code** (`findLine`, `fileOf`, the switch) into `marks.ts` as `resolveMark`, returning `{ dropped }` where #296 threw. `scripts/gallery/case.ts` keeps its own exports by re-exporting; its callers that relied on the throw (`gallery-case.ts`) now fail the build on `dropped` (Task 12 replaces those callers).

- [ ] **Step 4: Run to see them pass.** Expected: PASS.

- [ ] **Step 5: `pnpm verify:fast`**, commit `src/shared/preset/marks.ts src/shared/preset/marks.test.ts scripts/gallery/case.ts scripts/gallery/case.test.ts` ("Presets: mark resolution moves to src/shared and drops what it can't find (CAR-334)").

---

### Task 3: The preset file and its limits

**Files:**
- Create: `src/shared/preset/file.ts`, `src/shared/preset/file.test.ts`

**Interfaces:**
- Consumes: `Mark`, `markProblems`, `pathProblem` from Task 2's `marks.ts`.
- Produces:
  - `export const PRESET_FILE = "crb-preset.json"`
  - `export const PRESET_LIMITS = { patchsets: 20, marksPerPatchset: 500, fileBytes: 65_536, reasonChars: 500 } as const`
  - `export type PresetMark = Mark & { since?: number }`
  - `export interface PresetPatchset { head: string; base: string; marks: PresetMark[] }`
  - `export interface PresetFile { v: 1; patchsets: PresetPatchset[] }`
  - `export function parsePresetFile(bytes: Uint8Array): { preset: PresetFile } | { error: string }`
  - `export function presetOids(p: PresetFile): string[]` (every head and base, deduplicated)
  - `export interface DroppedMark { patchset: number; file: string | null; line: string | null; why: string }` (used by Tasks 7, 8, 10, 12)

- [ ] **Step 1: Write the failing tests**, one per refusal, each built from a valid file with one thing broken, asserting `"error" in parsePresetFile(...)` and the message:

```ts
it("refuses over 64 KiB before parsing", () => {
  expect(parsePresetFile(new Uint8Array(65_537))).toEqual({ error: "too large" });
});
it("refuses 21 patch sets", ...);               // error: "too many patch sets (21 > 20)"
it("refuses 501 marks on one patch set", ...);  // error: "patch set 1: too many marks (501 > 500)"
it("refuses an unknown v", ...);                // { v: 2 } → "unknown format"
it("refuses junk", ...);                        // "not JSON"
it("refuses a non-OID head or base", ...);      // "HEAD", "1a2b3c4", 39 hex, uppercase → "patch set 1: head is not a commit id"
it("refuses a since that isn't an earlier patch set", ...); // since 0, since 2 on PS2, 1.5 → refused
it("refuses two patch sets of one snapshot", ...);           // same head and base → "patch set 2 repeats patch set 1"
it("refuses a cross-off reason over 500 characters", ...);
it("refuses a mark #296's markProblems refuses", ...);       // { do: "tick", file: "a" } without lines
it("refuses a mark path with a control character", ...);   // file: "a\u0000b" (pathProblem)
it("reads a valid file", () => expect(parsePresetFile(enc(valid))).toEqual({ preset: valid }));
```

Each test must fail with its check removed (state that in the test's name or a comment).

- [ ] **Step 2: Run to see them fail**: `pnpm test src/shared/preset/file.test.ts` (background). Expected: FAIL, module missing.

- [ ] **Step 3: Implement `parsePresetFile`.** Size first (`bytes.length > fileBytes`), then `TextDecoder` with `fatal: true`, `JSON.parse`, then shape. OIDs match `/^([0-9a-f]{40}|[0-9a-f]{64})$/`. Unknown keys on a mark are refused (a typo must not silently become a full-diff mark). Every problem names the patch set and mark index; the first problem is the error.

- [ ] **Step 4: Run to see them pass.** Expected: PASS.

- [ ] **Step 5: `pnpm verify:fast`**, then commit `src/shared/preset/file.ts src/shared/preset/file.test.ts` ("Presets: the crb-preset.json format and its limits (CAR-334)").

---

### Task 4: Since-view mark resolution

**Files:**
- Create: `src/shared/preset/sinceMarks.ts`, `src/shared/preset/sinceMarks.test.ts`

**Interfaces:**
- Consumes: `Resolved` (Task 2), `PresetMark` (Task 3); `sinceMarkRest`, `sinceFileChange`, `sinceOnlyPieces`, `sinceOnlyState`, `sinceToggleChange`, `changeFor`, `marksOf` from `src/shared/pieces.ts`; `FileHunks`, `ClusterView`, `SinceMark` from `src/shared/types.ts`.
- Produces:
  - `export interface SinceFile { path: string; hunks: FileHunks; clusters: ClusterView[] }` (`hunks` exactly as `Session.interdiffHunks` serves the page: `interdiffFileHunks(traced, target, answer, index, sources)`; `clusters` the target file's `ClusterView`s from the current `ReviewView`, `[]` for a gone file)
  - `export function resolveSinceMark(file: SinceFile | undefined, mark: PresetMark & { since: number }, sinceMarks: readonly SinceMark[] | undefined, interdiff: "available" | "unavailable"): Resolved`

Rules (the page's own, so the existing write path decides between `line-marks` and `since-lines-state`):
- `review-remaining` / `cross-remaining`: `[...sinceMarkRest(unreviewed, pieces, state), ...sinceFileChange(sinceMarks, since, path, sinceOnlyPieces(pieces, keys), state)]`, as `FileDiff.tsx`'s `markAll`; with the interdiff `"unavailable"`, whole marks of the unreviewed clusters (the page's `wholeMarks`). Without `file`: every `SinceFile` given (the caller passes them in turn).
- A named line is a changed `DiffLine` (`add`/`del`) of `file.hunks.hunks` whose trimmed text equals the name (`+ `/`- ` pick the side); its piece is the `SincePiece` whose `hunk` is that hunk and whose `old`/`new` holds its `oldNo`/`newNo`.
- `review` / `cross-off` / `unreview` (`cluster`: a line's text): the one piece holding that line, whole, as its box: an owned piece by `changeFor` on `owns`, a since-only piece by `sinceToggleChange` only when its state differs from the target.
- `tick` / `cross` / `untick` (`lines`): the pieces holding the named lines; each piece is marked whole **only when every changed line of it is named**, else `{ dropped: "names part of a piece …" }` (never more than named).
- Dropped: no such line, a line in two places, a line in no piece, the interdiff unavailable for a named-line mark ("no since view").

- [ ] **Step 1: Write the failing tests** over hand-built `FileHunks` and `ClusterView`s (as `pieces.test.ts` builds them):

```ts
it("ticks an owned piece by its owned lines only", ...);          // change.reviewedLines === piece.owns
it("ticks a gone piece as a since mark", ...);                    // change.sinceMark.reviewed.old holds the piece's lines
it("merges a second since mark of the file into the first's set", ...); // sinceMarks given → union kept
it("drops a tick naming one line of a two-line piece", ...);
it("review-remaining covers only the interdiff's lines", () => {
  // a cluster of 4 lines whose piece owns 2: the change marks [[0,2]], never 4
});
it("review-remaining with no interdiff marks whole clusters", ...);
it("drops a named line on an unavailable interdiff", ...);
```

- [ ] **Step 2: Run** `pnpm test src/shared/preset/sinceMarks.test.ts` (background). Expected: FAIL.
- [ ] **Step 3: Implement `resolveSinceMark`** with the rules above; no new helpers in `pieces.ts`.
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: `pnpm verify:fast`**, commit the two files ("Presets: marks in the since view, as the page makes them (CAR-334)").

---

### Task 5: Tagged writes and the tags' fold

**Files:**
- Create: `src/server/preset/status.ts`, `src/server/preset/status.test.ts`
- Modify: `src/server/review/events.ts` (`newEvent` gains a 6th parameter `details?: Record<string, unknown>`), `src/server/review/reviews.ts` (`ensurePatchset`, `recordStates`, `#startPatchset` take `opts?: { details?: Record<string, unknown> }` and put it on every event they write; new `progressEvents`), `src/server/review/reviews.test.ts`

**Interfaces:**
- Produces:
  - `ReviewService.ensurePatchset(reviewId, slug, snapshot, start, opts?: { details?: Record<string, unknown> }): Promise<ProgressState>`
  - `ReviewService.recordStates(reviewId, slug, snapshot, changes, start?, opts?: { details?: Record<string, unknown> }): Promise<ProgressState>`
  - `ReviewService.progressEvents(reviewId: string, slug: string): Promise<CrbEvent[]>`
  - `export const presetTag = (name: string, commit: string) => \`${name.slice("crb-preset/".length)}@${commit.slice(0, 7)}\``
  - `export interface PresetTags { tag: string | null; of: number; applied: number; appliedAt: number | null; changed: boolean; started: boolean }` (`tag`: the newest tagged patch set start's; `of`: its `presetPatchsets`; `applied`: tagged patch set starts; `changed`: an untagged `line-marks`, `since-lines-state`, `cluster-state` or `lines-state` by `slug`, or an untagged `patchset-started` after a tagged one; `started`: any patch set at all)
  - `export function presetTags(events: readonly CrbEvent[], slug: string): PresetTags`

- [ ] **Step 1: Write the failing tests.** `reviews.test.ts`: `recordStates(..., undefined, { details: { preset: "x@1234567" } })` writes `line-marks` whose `details.preset` reads back, `validateForWrite` accepts it, and `getProgress` folds exactly as without it (same `ReviewView` for both). `status.test.ts`: tagged start + tagged marks → `{ changed: false, applied: 1 }`; one untagged `line-marks` that restores the same state → `changed: true`; an untagged `patchset-started` → `changed: true`; 2 tagged starts of `presetPatchsets: 4` → `{ applied: 2, of: 4 }`; untagged starts only → `{ tag: null, started: true }`; another reviewer's untagged marks → `changed: false`.
- [ ] **Step 2: Run** `pnpm test src/server/preset/status.test.ts src/server/review/reviews.test.ts` (background). Expected: FAIL.
- [ ] **Step 3: Implement.** `progressEvents` is `this.store.readEvents(progressRef(...))` after `checkReviewId`/`checkSlug`.
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: `pnpm verify:fast`**, commit the five files ("Presets: an informational tag on the events a preset writes (CAR-334)").

---

### Task 6: Loading the preset branch

**Files:**
- Create: `src/server/preset/fetch.ts`, `src/server/preset/fetch.test.ts`
- Modify: `src/server/clone.ts` (export `fetchBranchOid`, `lsRemoteBranch`), `src/server/testHooks.ts` (`POST /api/_test/preset`), `src/server/testHooks.test.ts`

**Interfaces:**
- Consumes: `PRESET_NAME` (Task 1); `parsePresetFile`, `presetOids`, `PRESET_FILE`, `PRESET_LIMITS` (Task 3).
- Produces:
  - `clone.ts`: `export function fetchBranchOid(path: string, branch: string, signal?: AbortSignal): Promise<string | null>` (under `withRepoLock`, `fetchOrigin(path, [\`+refs/heads/${branch}\`])` with `FETCH_COMMIT_TIMEOUT_MS`, then `rev-parse FETCH_HEAD`; null when the branch doesn't exist; refuses a `branch` not matching `PRESET_NAME` without running git)
  - `clone.ts`: `export function lsRemoteBranch(path: string, branch: string, signal?: AbortSignal): Promise<string | null>` (same check, `ls-remote origin refs/heads/<branch>` with gh's credentials)
  - `export type LoadedPreset = { ok: true; name: string; commit: string; preset: PresetFile } | { ok: false; name: string; error: string }`
  - `export function loadPreset(repo: string, name: string, signal?: AbortSignal): Promise<LoadedPreset>`
  - `export const presetTestHooks: { repos: string[]; hold: Promise<void> | null; release: (() => void) | null }` and `export function presetReposExtra(config: CrbConfig): string[]` (config's `presets.repos` plus `presetTestHooks.repos`)
  - Test route `POST /api/_test/preset { repos?: string[]; hold?: boolean }`: sets the extra repos; `hold: true` makes `loadPreset` wait on a gate before fetching, `hold: false` releases it; `/api/_test/reset` clears both.

`loadPreset` errors (the banner's reason, exact): `"preset branch not found"`, `"commit <short> not found"` (a named OID that isn't a parent of the preset commit), `"too large"` (`cat-file -s` of `<commit>:crb-preset.json` over 64 KiB, checked before reading), the parse errors of Task 3, `"fetch failed"` (any git failure: its stderr is logged, never shown, since it can carry the cache path). Never throws.

- [ ] **Step 1: Write the failing tests** (`GIT_TEST_TIMEOUTS`) against a bare "origin" from `createBareRepo()` and a clone of it:
  - a good preset loads with every OID and the file;
  - missing branch → `"preset branch not found"`;
  - an OID that exists in the clone but isn't a parent → `"commit 1a2b3c4 not found"` (fails without the parent check);
  - a 65 KiB file → `"too large"` and the blob was never read (spy on the read);
  - `fetchBranchOid(path, "crb-preset/../../x")` and `"--upload-pack=x"` reject without spawning git (spawn count 0, `test/spawn-count.ts`);
  - an aborted signal → `"fetch failed"` without hanging;
  - `testHooks.test.ts`: the route sets and clears the extras and the gate; a reset clears them.
- [ ] **Step 2: Run** `pnpm test src/server/preset/fetch.test.ts src/server/testHooks.test.ts` (background). Expected: FAIL.
- [ ] **Step 3: Implement.** The parents check is `git rev-list --parents -n 1 <commit>`; the file is read by `readBlob` of `<commit>:crb-preset.json` once its size passed.
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: `pnpm verify:fast`**, commit the six files ("Presets: fetch and check the preset branch (CAR-334)").

---

### Task 7: Applying a preset

**Files:**
- Create: `src/server/preset/apply.ts`, `src/server/preset/apply.test.ts`, `src/server/preset/note.ts`, `src/server/preset/note.test.ts`
- Modify: `src/server/diskCaches.ts` (prune `preset/` notes as it prunes `seen/`)

**Interfaces:**
- Consumes: `resolveMark` (Task 2), `resolveSinceMark` (Task 4), `DroppedMark` (Task 3), `ensurePatchset`/`recordStates` with `opts.details`, `presetTag` (Task 5), `LoadedPreset` (Task 6); `buildSnapshot` (`src/server/diff/snapshot.ts`), `buildReviewView` (`src/server/review/coverage.ts`), `clusterStates` (`fold.ts`), `traceRereview`, `answerRereview`, `interdiffFileHunks` (`src/server/rereview/engine.ts`).
- Produces:
  - `export interface ApplyContext { repo: string; reviews: ReviewService; reviewId: string; viewer: string; baseBranch: string; signal?: AbortSignal }`
  - `export interface ApplyResult { applied: number; of: number; dropped: DroppedMark[]; stopped: null | "started" | "failed" }`
  - `export function applyPreset(ctx: ApplyContext, loaded: Extract<LoadedPreset, { ok: true }>): Promise<ApplyResult>`
  - `note.ts`: `export function readPresetNote(reviewId: string, slug: string): Promise<{ dropped: DroppedMark[] } | null>`; `export function writePresetNote(reviewId: string, slug: string, note: { dropped: DroppedMark[] }): Promise<void>` (one JSON file per review and reviewer under `$XDG_STATE_HOME/carbonless/preset/`, at most 200 entries kept, atomic write; seen.ts's pattern)

Algorithm (the spec's step 2 can't resolve later patch sets before earlier ones are written, since their carries and since views depend on them; see "Gaps"):
1. Before any write: every patch set's merge base (`git merge-base <base> <head>`, checked OIDs) and snapshot are built, and every full-diff mark's named lines are looked up once against its snapshot's clusters (state-free), so a preset whose commits don't build fails before writing. Then, under an in-process mutex per `reviewId`, read progress; any patch set → `stopped: "started"`, nothing written.
2. For PS k = 1…n: the start is `{ since: null … }` for PS1, else `answerRereview(traceRereview(...PS k-1, earlier, target), …).start` built from the records `ensurePatchset` returned; `ensurePatchset(…, { details: { preset: tag, presetPatchsets: n } })`. If the returned progress doesn't have exactly k patch sets with PS k's revision latest → `stopped: "started"` (another writer won).
3. Marks of PS k in order, against `buildReviewView(snapshot, progress)` (and, for `since` marks, that comparison's `SinceFile`s): resolve; a dropped one goes to `dropped`; changes are batched; a mark whose changes touch a key already in the batch flushes the batch (`recordStates(…, { details: { preset: tag } })`), re-reads the view and resolves again. Flush at the end of the patch set.
4. Any error after the first write → `stopped: "failed"` with `applied` the patch sets written (the review only looks less reviewed).

- [ ] **Step 1: Write the failing tests** (`GIT_TEST_TIMEOUTS`, a 3-patch-set history in the style of `test/rereview-fixture.ts`):
  - applies PS1…PS3 with the engine's carries (PS2's carried clusters equal those of the same marks walked by hand through `recordStates`);
  - every event on the progress ref carries `details.preset`, the starts `presetPatchsets: 3`, marks `by: "human"`;
  - a dropped mark is listed with its patch set, file, line and why, and nothing else changes;
  - a since `tick` on PS2 against PS1 writes `since-lines-state` for a gone piece and `line-marks` for an owned one, and the since view's other lines stay unreviewed;
  - a review that already has a patch set → `stopped: "started"`, no write (ref tip unchanged);
  - two `applyPreset` calls at once on one review → one set of patch sets (3, not 6);
  - an engine failure injected on PS2 → `{ applied: 1, stopped: "failed" }`;
  - **storage (principle 3):** the same case applied vs walked by hand: equal ref count, and the progress ref's commits' total size differs only by the `details` bytes (assert `presetBytes - handBytes === tagBytes * events`); print both numbers for the docs (Task 13);
  - `note.test.ts`: round trip, 200 cap, a bad review id refused (`checkReviewId`).
- [ ] **Step 2: Run** `pnpm test src/server/preset/apply.test.ts src/server/preset/note.test.ts` (background). Expected: FAIL.
- [ ] **Step 3: Implement** `applyPreset`, `note.ts`, the diskCaches prune.
- [ ] **Step 4: Run to see them pass**, then `pnpm flake-check src/server/preset/apply.test.ts` (background; it has a concurrency test). Expected: 5/5.
- [ ] **Step 5: `pnpm verify:fast`**, commit the five files ("Presets: apply a preset through the review's write path (CAR-334)").

---

### Task 8: First open, banner facts, Try again

**Files:**
- Modify: `src/server/session.ts` (`openReview`, constructor, `info()`, `setStates`, `refresh()`, new `retryPreset`), `src/shared/types.ts` (`SessionInfo.preset`, `PresetInfo`), `src/shared/activity.ts` (`"crb: preset": () => "Applying preset"`), `src/server/app.ts` (`POST /api/r/:id/preset/retry`), `src/server/session.test.ts`, `e2e/preset-case.ts` (rewritten), `scripts/verify-fast.mjs` (`E2E_MAP`: `src/(shared|server)/preset/` → `e2e/preset.spec.ts`, `e2e/preset-banner.spec.ts`)
- Create: `e2e/preset.spec.ts`

**Interfaces:**
- Consumes: Tasks 1, 5, 6, 7.
- Produces:
  - `src/shared/types.ts`:
    ```ts
    export interface PresetInfo {
      name: string;                       // "carried-lines-tick"
      state: "applied" | "available" | "error";
      commit: string | null;              // short OID of the applied preset
      appliedAt: number | null;
      patchsets: { applied: number; of: number } | null;
      changed: boolean;
      updated: boolean | null;            // the branch moved on; null while checking
      dropped: DroppedMark[];             // src/shared/preset/file.ts
      error: string | null;
      otherReviewers: boolean;            // another reviewer of this crb has progress on the review
    }
    SessionInfo.preset: PresetInfo | null
    ```
  - `Session.retryPreset(): Promise<SessionInfo>` (under `#exclusive`: loads; applies only when the reviewer has no patch set, then `#moveTo` the last preset patch set; else just reloads the tags)
  - `e2e/preset-case.ts`: `buildPresetCase(def: CaseDef, fixtures, opts?: { upto?: number; marker?: string; file?: (f: PresetFile) => unknown }): Promise<{ p: Pr; heads: string[]; presetCommit: string }>` builds the commits in the fixture repo, the preset commit (`git commit-tree` with every head and base as `-p`) on `refs/heads/crb-preset/<name>`, and the PR with the marker in `overview.body`; plus `allowPresets(s: Crb, repos: string[])` and `holdPreset(s: Crb, hold: boolean)` (the test route).

Open flow (`openReview`, after `state`): when `!over && !asOf && !pinned && !options.review && meta.preset && presetAllowed(meta.owner, meta.repo, presetReposExtra(config))`:
- invalid marker → `preset = { state: "error", error: "invalid preset name" }`, nothing fetched;
- no patch set → `progress("applying preset…")`, `phase("crb: preset", …)`: `loadPreset`, then `applyPreset`; an error result → `state: "error"`; then `state` and the snapshot are read again so the open lands on the last preset patch set;
- patch sets → only `presetTags` (no fetch).
Then the tags give `applied` or `available`; the note gives `dropped`; `updated` starts `null` and a background `lsRemoteBranch` (never awaited by the open; again on `refresh()`) sets it to `tip.slice(0,7) !== commit`. `setStates` sets `changed = true` after a successful write; `#adopt` of a patch set past the preset's sets it too.

- [ ] **Step 1: Write the failing tests.** `session.test.ts` (fake gh, `GIT_TEST_TIMEOUTS`): an allowed repo with a marker applies on open (3 patch sets, `info().preset.state === "applied"`); a repo off the list ignores the marker and never fetches (spy on `fetchBranchOid`: 0 calls); `--as-of` and a pinned head don't apply; a broken preset opens as a plain PR with `state: "error"`, `error: "commit 1a2b3c4 not found"`; a second open doesn't re-apply (ref tip unchanged); a mark sets `changed`; `retryPreset` after fixing the branch applies; a closed or merged PR with a marker and no review is refused as today (no preset, no review created); an applied preset with `presetPatchsets: 2` but one tagged start reads `patchsets: { applied: 1, of: 2 }`.
  `e2e/preset.spec.ts` (`CRB_NO_PHONE=1`, chromium):
  - "a fresh reviewer opens on the preset's patch sets and marks": graph shows PS1…PS3; PS2's carried and since-ticked lines as the case says;
  - "another reviewer gets the same" (`startCrb` with `--viewer bob`): same dots and marks;
  - "a changed mark sticks across reloads and nothing re-applies";
  - "a repo off the list ignores the marker" (no `allowPresets`): one PS-less review, no banner;
  - "a broken preset opens as a plain PR with the warning";
  - "the PR's head past the preset's last: applied, the head dot newer" (`p.moveHead` before the first open);
  - "applying shows its loading state" with `expectLoadingThen`: `holdPreset(s, true)`, open `/pr/<owner>/<repo>/<n>`, loading = the opening page's spinner with "Applying preset", empty = the files list and any "0 of" progress, release = `holdPreset(s, false)`, result = the PS3 dot;
  - "a since mark ticks only the interdiff's lines and shows in the since view".
- [ ] **Step 2: Run** `pnpm test src/server/session.test.ts` and `CRB_NO_PHONE=1 pnpm test:e2e e2e/preset.spec.ts --project=chromium` (both background). Expected: FAIL.
- [ ] **Step 3: Implement** the open flow, `info().preset`, the activity step, the route (`review.post("/preset/retry", (r) => sessionOf(r).retryPreset())`), and the e2e harness.
- [ ] **Step 4: Run to see them pass**, then `pnpm flake-check e2e/preset.spec.ts -g "loading state" --project chromium` (background; `CRB_NO_PHONE=1`). Expected: 5/5.
- [ ] **Step 5: `pnpm verify:fast`**, commit the listed files ("Presets: a new reviewer opens on the preset (CAR-334)").

---

### Task 9: Reset to preset, and the old review read-only

**Files:**
- Modify: `src/server/review/reviews.ts` (`startResetReview`, `moveLookup`, `dropReview`), `src/server/review/reviews.test.ts`, `src/server/session.ts` (`resetToPreset`, `SessionOptions.review`, `writes()`), `src/server/registry.ts` (`OpenRequest.review`, `resetToPreset(id)`, `get()`'s fallback), `src/server/app.ts` (`POST /api/r/:id/preset/reset`, `parseOpenBody` `review`), `src/client.ts` (hidden `--review <id>`), `src/shared/types.ts` (`writes: … | "old-review"`), `src/web/verdict/VerdictCard.tsx` and `src/web/attention/ReviewHolders.tsx` (the new `writes` value: "An earlier review"), `src/server/seen.ts` (`copySeen(from, to)`), `src/server/session.test.ts`, `src/server/registry.test.ts`, `src/client.test.ts`

**Interfaces:**
- Produces:
  - `ReviewService.startResetReview(pr: ReviewPr, actor: string, fromId: string, details: { preset: string }): Promise<string>` (new id and `meta` with `review-created` `details: { resetFrom, preset }`; for every reviewer under `fromId`, new refs `agent/threads` and `glossary` pointing at the same commits, in one transaction; the lookup untouched)
  - `ReviewService.moveLookup(pr: ReviewPr, fromId: string, toId: string): Promise<"moved" | { winner: string }>` (compare-and-swap of `refs/crb/lookup/github-pr/<hash>` from the blob of `fromId\n` to that of `toId\n`; `RefConflictError` → the current id)
  - `ReviewService.dropReview(id: string): Promise<void>` (deletes `refs/crb/reviews/<id>/*`; only for a reset that lost)
  - `Session.resetToPreset(): Promise<{ id: string }>` (under `#exclusive`: lookup no longer ours → `{ id: current }`, nothing written; `loadPreset` fails → `WriteRefusedError(<reason>, "preset")` (409), nothing written; else `startResetReview`, `applyPreset` into it, `copySeen`, `moveLookup`; lost → `dropReview`, winner's id)
  - `SessionRegistry.resetToPreset(id: string): Promise<{ id: string }>` (runs it, then closes the old session and forgets every `#idOf` entry naming it)
  - `get(id)`: when the PR's lookup names another review whose `meta` has `details.resetFrom` chain reaching `id`, opens `{ pr, review: id }` instead of throwing "no longer the one"
  - `writes()` → `"old-review"` with `options.review`; `setStates` and every GitHub write refuse it (409 "read-only")

- [ ] **Step 1: Write the failing tests.** `reviews.test.ts`: a reset review copies `agent/threads` and `glossary` by OID; the old review's refs are byte-identical before and after (`for-each-ref` snapshot); a reset adds exactly the new review's refs (meta, progress, two pins per patch set, the copied private refs) and nothing else: count them and print the bytes for the docs (principle 3); `moveLookup` with a stale `fromId` returns the winner and moves nothing. `session.test.ts`: after a mark and a newer patch set, `resetToPreset` gives a review whose progress equals a first open's (same patch set revisions, same marks, `changed: false`); agent threads, glossary and the seen note are there; GitHub comments still list (fake gh); a preset that no longer loads writes nothing and keeps the lookup; two concurrent resets (two sessions on one clone) leave one new review (the other dropped) and both answer its id; `--review <old>` opens read-only and a mark is refused. `client.test.ts`: `--review` with a non-ULID refused. `registry.test.ts`: the old id's `get` opens it read-only after a reset.
- [ ] **Step 2: Run** `pnpm test src/server/review/reviews.test.ts src/server/session.test.ts src/server/registry.test.ts src/client.test.ts` (background). Expected: FAIL.
- [ ] **Step 3: Implement** the storage calls, the session and registry methods, the route (`review.post("/preset/reset", (r) => registry.resetToPreset(r.params.id))`), `--review`, `"old-review"`.
- [ ] **Step 4: Run to see them pass**, then `pnpm flake-check src/server/session.test.ts -g "concurrent resets"` (background). Expected: 5/5.
- [ ] **Step 5: `pnpm verify:fast`**, commit the listed files ("Presets: Reset to preset starts a new review of the PR (CAR-334)").

---

### Task 10: The banner, the stamp and the confirm (layout: phone included)

**Files:**
- Create: `src/web/overview/PresetBanner.tsx`, `src/web/overview/PresetBanner.test.tsx`, `src/web/files/PresetStamp.tsx`, `src/web/ConfirmPopover.tsx`, `e2e/preset-banner.spec.ts`
- Modify: `src/web/overview/OverviewPage.tsx` (`<PresetBanner />` first in `OverviewContent`'s column, above the skeleton and sections), `src/web/files/FilesPage.tsx` (`<PresetStamp session={session} />` beside `<PatchsetGraph>`), `src/web/threads/CommentEdit.tsx` (`ConfirmDelete` becomes `ConfirmPopover` with the same test ids), `src/web/api.ts` (`resetPreset(id): Promise<{ id: string }>`, `retryPreset(id): Promise<SessionInfo>`)

**Interfaces:**
- Consumes: `SessionInfo.preset` (Task 8), the two routes (Tasks 8, 9).
- Produces:
  - `export function PresetBanner(): ReactNode` (reads `sessionQuery`; renders nothing while it is pending or `preset` is null)
  - `export function PresetStamp(props: { session: SessionInfo }): ReactNode` (a link to `/r/$id`, `BookmarkIcon`, tooltip "Pre-made marks · <name>", `text-warn` when the banner shows a warning; nothing without a preset)
  - `export function ConfirmPopover(props: { anchor: RefObject<HTMLElement | null>; title: string; note?: ReactNode; confirm: { label: string; icon: Icon; tone: "bad" | "accent"; testId?: string }; onCancel: () => void; onConfirm: () => void }): ReactNode`

States (spec table): Reset shows when `changed || updated === true || (patchsets && patchsets.applied < patchsets.of) || state === "available"`. While `updated === null` and nothing else shows Reset, Reset's slot holds a `Spinner` labelled "Checking the preset" (principle 8: in place, the slot kept). While a reset or retry runs, the banner's row is replaced in the same slot by `Spinner` + "Applying preset…" with `aria-busy="true"` on the banner. A failed reset shows its reason in the banner's warning chip; nothing else moves. After a reset, `navigate({ to: "/r/$id", params: { id } })`.

- [ ] **Step 1: Write the failing tests.** `PresetBanner.test.tsx`: one `it` per state row (applied unchanged: no Reset; changed: "· changed" + Reset; 2 dropped: "2 marks didn't apply" with the tooltip listing file, line, why; partial: "PS2 of 4"; updated: "· preset updated"; error: "Preset couldn't load" + reason + Try again; available: "Preset available" + Reset; applying: spinner, `aria-busy`, no Reset); `updated: null` shows the checking spinner and no "unchanged" reading; Cancel in the confirm sends nothing (fetch spy); the confirm adds "Other reviewers here start over too." only with `otherReviewers`; a preset name or dropped line holding `<img src=x onerror=…>` renders as text (no `img` element).
  `e2e/preset-banner.spec.ts` (both projects, no `CRB_NO_PHONE`): the banner on a fresh preset review, then "· changed" and Reset after a tick; Reset with the confirm brings back the first-open marks and patch sets (graph dots, the ticked line unticked) and no "changed"; Reset shown after a newer patch set, after a rebuilt preset (rebuild the branch, header Refresh), (a partial apply's look is the unit test's: e2e can't stop an apply half way); Try again on a broken preset after fixing the branch; Reset while held (`holdPreset`) with `expectLoadingThen` (loading: the banner's "Applying preset…", empty: no "Pre-made marks" text and no "0" counts, result: "Pre-made marks" without "changed"); the stamp beside the graph links to the Overview; on the phone project, `expectNoPageOverflow` and every banner action at least 40 px tall (`tapHeight` from `e2e/files-ui.ts`).
- [ ] **Step 2: Run** `pnpm test src/web/overview/PresetBanner.test.tsx src/web/threads` and `pnpm test:e2e e2e/preset-banner.spec.ts` (both background; the e2e on both projects). Expected: FAIL.
- [ ] **Step 3: Implement** the components, the extraction (CommentEdit's own tests must still pass unchanged), the api calls.
- [ ] **Step 4: Run to see them pass**, then `pnpm flake-check e2e/preset-banner.spec.ts -g "while held"` (background, both projects). Expected: 5/5 each.
- [ ] **Step 5: `pnpm verify:fast`** (with the phone), commit the listed files ("Presets: the Overview banner, Reset to preset, the stamp by the graph (CAR-334)").

---

### Task 11: The since view and the banner across views (principle 9)

**Files:**
- Modify: `e2e/preset.spec.ts`, `e2e/preset-banner.spec.ts`

**Interfaces:**
- Consumes: everything above. No new code unless a test finds a gap; a gap found here is fixed in the owning file with its test.

- [ ] **Step 1: Write the failing-or-passing checks** (each must fail with its feature removed):
  - every preset patch set opens in the since view against each earlier one as if walked by hand: for the 3-patch-set case, the since view's counts on PS3 since PS1 and PS3 since PS2 equal a hand-walked twin's (`buildCase` from #296's harness on a second PR) on the same server;
  - a since `review-remaining` on PS2 leaves a line the since view hides (a line-carried line) as the engine left it;
  - the stamp shows in the since view's header too, and Reset from the Overview while the since view is open in another tab lands that tab on the new review after reload.
- [ ] **Step 2: Run** `CRB_NO_PHONE=1 pnpm test:e2e e2e/preset.spec.ts -g "since" --project=chromium` (background). Expected: the new tests pass only with the feature in place (check by temporarily commenting out the `since` branch of `applyPreset` and seeing them fail).
- [ ] **Step 3: Fix any gap found** in the owning file.
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: `pnpm verify:fast`**, commit the specs (and any fix) ("Presets: the since view is first-class for presets (CAR-334)").

---

### Task 12: The gallery builder writes presets

**Files:**
- Create: `scripts/gallery/preset.ts`, `scripts/gallery/preset.test.ts`
- Modify: `scripts/gallery-case.ts` (drop `crbOpen`, `checkPrivateCrb`, `--step`, the per-push waits and API marks; push final `base/<case>`, `case/<case>` and `crb-preset/<case>`; write the marker above the body), `scripts/gallery/case.ts` (`Mark` with `since`; `pushPlan` keeps every head), `scripts/gallery/cases/carried-lines-tick.ts` (PS2's ticks become since marks against PS1, one per piece as its walk's steps 3–4; the body's "Built with" paragraph says the preset makes steps 1, 3 and 4), `scripts/gallery/cases/split-line-carry.ts` (unchanged marks, checked), `scripts/gallery/README.md`, `scripts/gallery/crb-api.ts` (deleted if nothing uses it), `e2e/preset-case.spec.ts` (#296's: now opens through the preset)

**Interfaces:**
- Consumes: `PresetFile`, `parsePresetFile`, `DroppedMark` (Task 3), `applyPreset` (Task 7).
- Produces:
  - `export function presetFile(def: CaseDef, built: { head: string; base: string }[], upto?: number): PresetFile` (`--upto N`: patch sets 1…N, PS N's marks left out)
  - `export function presetMarker(def: CaseDef): string` (`<!-- crb-preset: crb-preset/<name> -->`)
  - `export function checkPreset(repoDir: string, file: PresetFile, baseBranch: string): Promise<DroppedMark[]>` (applies into a throwaway `git clone --shared` of the builder's clone with a scratch reviewer; the build fails on any dropped mark)
  - `scripts/gallery-case.ts`: `pnpm gallery-case <case> [--repo gallery|scratch] [--upto N] [--new-pr|--reuse-pr] [--keep-body] [--readme] [--dry-run]` (no `--step`)

- [ ] **Step 1: Write the failing tests.** `preset.test.ts`: `presetFile` of a 3-patch-set case lists each head and base in order with its marks; `--upto 2` drops PS3 and PS2's marks; `parsePresetFile(encode(presetFile(...)))` round-trips; `checkPreset` returns `[]` for both shipped cases and lists a mark edited to a missing line. `e2e/preset-case.spec.ts`: `carried-lines-tick` built as a preset opens on PS3 with the walk's step 5 outcome (3 of 4 lines reviewed, the blank chipped "not reviewed in PS2").
- [ ] **Step 2: Run** `pnpm test scripts/gallery/preset.test.ts scripts/gallery/case.test.ts` and `CRB_NO_PHONE=1 pnpm test:e2e e2e/preset-case.spec.ts --project=chromium` (background). Expected: FAIL.
- [ ] **Step 3: Implement.** The preset commit: `git commit-tree <tree> -p <oid>…` with the tree from `git mktree` of the one blob; the branch force-pushed with the other two (`pushArgs` and `assertPlayground` unchanged).
- [ ] **Step 4: Run to see them pass**, and `pnpm gallery-case carried-lines-tick --dry-run` prints the three branches, the marker and no crb step.
- [ ] **Step 5: `pnpm verify:fast`**, commit the listed files ("Gallery cases ship as presets: no crb needed to build one (CAR-334)").

---

### Task 13: Docs, the gallery case, flake checks, release note

**Files:**
- Modify: `docs/review-data-storage.md` (Events: `details.preset`, `details.presetPatchsets` and `review-created`'s `details.resetFrom`; "Reset to preset" under Writing: a new review, the lookup's compare-and-swap move, the copied refs, the departure from GitDB 12 for the lookup's move once sync exists, allowed only on allow-listed repos; Measurements: Task 7's numbers, preset vs hand-walked, and Task 9's per-reset refs and bytes), `docs/product-rules.md` (new section "Presets telegraph their marks": the allow-list, the banner, dropped-not-widened, since-view bulk marks, Reset; principle 2's approved departure quoted with the owner's words and date), `docs/gitdb-design-principles.md` only if it lists departures (check), `docs/faq.md` ("Why does this PR open with marks I didn't make?"), `scripts/gallery/README.md`, `CLAUDE.md` (#296's line about building cases: no crb needed)

- [ ] **Step 1: Write the docs**, each statement checked against the code as merged (names, limits, strings).
- [ ] **Step 2: The gallery case.** In `Gilthans/carbonless-gallery` (writes pre-approved): `pnpm gallery-case carried-lines-tick --repo gallery --reuse-pr --readme`; check `base/carried-lines-tick`, `case/carried-lines-tick` and `crb-preset/carried-lines-tick` exist (`gh api repos/Gilthans/carbonless-gallery/branches`) and the PR body starts with the marker. Open it on the branch instance ("Versions and instances") as the owner's slug and as `--viewer carbonless-test-user`: both on PS3 with the banner. Remove any probe branches.
- [ ] **Step 3: Flake checks** (background, each 5 runs): `pnpm flake-check src/server/preset/apply.test.ts src/server/session.test.ts e2e/preset.spec.ts` with `CRB_NO_PHONE=1`, then `pnpm flake-check e2e/preset-banner.spec.ts` (both projects). (`flake-check` has no `--changed`: these are every file this plan adds with timing, a gate or a spinner.) Expected: all runs pass.
- [ ] **Step 4: `pnpm verify:fast`** (background). Expected: green.
- [ ] **Step 5: Commit** the docs ("Presets: docs, storage measured (CAR-334)"); the report carries:
  `Release note (new): PRs with pre-made marks. Gallery and scratch PRs can open with patch sets and marks already made, under a banner with Reset to preset.`

---

## Principle checks (for the reviewer of each task)

- **2:** preset marks are explicit author data, never AI; only on the allow-list; dropped never widened (Tasks 2, 4, 7 tests); the banner on every preset review (Task 10); tagged events (Task 5).
- **3:** no new ref kind or event type; per-reset cost a few refs under the new id; measured preset vs hand-walked (Task 7), recorded (Task 13); the preset fetch is one branch, only when applying; the rebuilt check is one `ls-remote` per open or Refresh.
- **8:** the open's "Applying preset" step on the opening page (Task 8), the banner's "Applying preset…" and the checking spinner (Task 10), each with a held test.
- **9:** since marks (Task 4), since-view parity of preset patch sets (Task 11), the stamp in the since view.

## Gaps and decisions in the spec (raised to the coordinator)

1. #296 isn't merged; the plan builds on its branch (Global Constraints).
2. Spec "resolve every mark … before writing anything" can't hold for marks that depend on carries or on an earlier patch set's since view; the plan checks everything state-free first, then resolves per patch set after its start (Task 7). A preset that loads but whose marks don't resolve still writes, with drops counted.
3. The dropped-marks list has no home in the spec ("from the tags"); the plan keeps it in a local note like the last-seen head (Task 7).
4. Since-view line marks: the page's unit is a piece; the plan marks a piece only when every changed line of it is named (Task 4).
5. "fake gh `hold` on the fetch": the preset fetch is git, not gh; the plan adds a test-only gate and test-only allow-list extras on the test-hook route (Task 6).
6. An invalid marker name shows "Preset couldn't load: invalid preset name" (the spec says "noted" without a banner row).
7. The rebuilt check also runs on Refresh, not only once per open (Task 8), so a reviewer and the test can see it without a restart.
8. The app has no shared confirm dialog; the plan extracts `CommentEdit`'s (Task 10).
9. After a Reset, the old review's `/r/<old-id>` opens read-only instead of erroring (Task 9).
10. "A second fresh crb" is tested as a second reviewer (`--viewer`) on one server.
11. `pnpm flake-check --changed` doesn't exist; Task 13 lists the files.
