# Split and Merge Clusters (CAR-240) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The reviewer (behind a new Advanced setting) and their agent (through the MCP) can split any line cluster and merge adjacent ones, per file and patch set. Every changed line stays in exactly one cluster, and stays unreviewed until a human marks it, whatever layout is stored.

**Architecture:** A pure shared module (`src/shared/layout.ts`) takes a file's snapshot clusters (git hunks already cut by the default split) and builds the canonical display order with the page's own pairing code. It applies a stored layout of row-anchored cuts and joins, and returns layout clusters. Each layout cluster lists the snapshot clusters' lines it holds (its "parts"). The snapshot, its cluster keys, line marks (CAR-373), carries, the since view's pieces and the optimistic state sync all stay as they are. A layout cluster's state is derived from its parts' lines, and a tick on its box writes ordinary `StateChange`s for its parts through the existing `POST /review/states`. Layouts are stored as `cluster-layout` / `layout-carried` events on the progress ref. They are folded into `ProgressState.layouts`, shipped raw as `FileView.layout`, and turned into clusters by the same shared function on the server and in the page.

**Tech Stack:** TypeScript, Fastify, React + TanStack Query + Tailwind, Vitest + fast-check, Playwright, git CLI, MCP SDK (zod).

**Spec:** `docs/superpowers/specs/2026-11-22-cluster-layout-design.md` (on branch `car-240-cluster-layout`). Base: branch `car-373-line-marks` at `d736ab77` (line marks). Line references below are to that tip and may shift once it merges.

## Questions for the coordinator

Each question has the plan's default. The tasks are written to that default, so a different answer changes the tasks named.

1. **Display order depends on view settings.** The page orders rows (`hunkView`, `src/web/files/whitespace.ts:198`) with a budgeted similarity alignment (`hunkItems`, `src/shared/hunkPairs.ts:83`). With "Ignore whitespace" on, it pairs lines into two-sided `~` rows, and the since view cuts runs at `starts`. So "the display order" is not one order. **Default:** the canonical order is the full diff's with Ignore whitespace **off**, computed by shared code from the snapshot's clusters on both server and page (Task 1). With Ignore whitespace on, any run whose layout clusters would not be contiguous on screen is drawn plain, as one row per line in canonical order (Task 11). Today non-whitespace pieces never show `~` rows (the server's CAR-218 cut), so this only affects whitespace-only pieces that the reviewer cut.
2. **Model gap: a run the reviewer fully merged can't be stored.** "A run with no stored cut takes the default split" means that if every default cut of a run is merged away, the run has no cut left and falls back to the default, so the merge undoes itself. **Default:** a cut on a run's **first row** is the run's marker. It makes the run custom and adds no boundary, and the gap above it is still decided by its join. "A boundary never holds both a cut and a join" then holds everywhere except for this marker. Materializing a run always stores the marker (Task 3).
3. **Shape: `FileView.clusters` stays the hunk pieces.** The spec says "FileView.clusters become layout clusters" but leaves the shape to the builder. Replacing them would rework every key-based part: `overlayCarries`, `stateSync.ts` `overlayReview`, the since view's pieces, `clusterStates`, threads. That is the risk Approach A rejected for B. **Default:** keep `clusters` and add `FileView.layout?: StoredLayout`. Shared `unitClusters(file)` gives the units that counts and boxes use. The cluster counts move to it: `progress.ts`, `unit.ts:155,311`, `status.tsx:95,130`, `FileDiff.tsx:855-868` (Tasks 4, 11).
4. **Mark writes: no new endpoint.** A layout box sends per-part `StateChange`s (`changeFor`, `src/shared/pieces.ts:202`) through `POST /review/states`. These are already line marks underneath (`lineWrite.ts`). Only layout edits get a new endpoint, `POST /review/layout`.
5. **"The head the page offers" for MCP writes.** **Default:** the session's current snapshot (`Session.#snapshot`, which `setStates` writes on), not a newer GitHub head the session hasn't adopted.
6. **How the page learns of an agent's edit.** The spec assumed an existing poll, but `reviewQuery` (`src/web/api.ts:868`) has no `refetchInterval`. **Default:** use the `glossaryRev` pattern. `AgentStatus` gets `layoutRev`, a counter the host bumps on each MCP layout write, and `AgentChip` invalidates `REVIEW_KEY` when it changes (`src/web/agent/AgentChip.tsx:121`) (Task 9).
7. **Since view (principle 9).** Pieces are cut at layout boundaries (spec). **Default, beyond the spec for parity:** the scissors and the join button between pieces of two adjacent layout clusters also work in the since view, on the viewed snapshot's rows (added: `newNo`; removed: `baseNo`). A removed line with `baseNo: null` is no row of that snapshot, so it is skipped. If nothing is left, there is no scissors.
8. **Small calls made:** an entry's `by` is at most 80 characters (agent names are sanitised to 80, `src/shared/agent.ts`). A file with two clusters sharing a key (already unreviewed by the coverage join) always shows the default layout. A layout edit that would store more than 2,000 entries is refused with a reason. An edit that changes nothing writes nothing. No keyboard shortcuts (left open by the spec; propose a ticket if wanted).
9. **Base state.** The `car-373-line-marks` worktree is mid-rebase. This plan was mapped from the branch tip, not the working tree. Start CAR-240's branch from master once CAR-373 has merged.

## Global Constraints

- Invariant (spec): "Every changed line of the comparison appears in exactly one cluster, unreviewed until a human marks it, whatever layout is stored."
- A layout holds no lines and no state: only `cuts: {before: row, by}[]` and `joins: {after: row, before: row, by}[]`. A row is `["n" | "o", line]` in the patch set's head or merge base.
- Bad entries are dropped one by one, and a dropped entry only moves a boundary. Joins are strict and cuts are robust.
- Undo, not stacking: joining at a stored cut removes the cut, splitting at a stored join removes the join, and a cut where a default boundary already is stores nothing.
- `cluster-layout`: `by` is `"human"` or `"ai"` (with `agent`), never `"auto"`. `layout-carried`: `by` is only `"auto"`. Neither carries a state field (one that does is dropped). At most **2,000** cuts+joins in all. Rows are a side and a positive integer.
- The fold never derives a mark from a layout event.
- Advanced setting: per browser (`viewSettings`), default off. Label "Advanced", tooltip "Split and merge clusters". When off: no split, join or reset controls, but custom layouts still show.
- Dividers look identical whoever made them. Authorship is data only.
- Phone: the scissors and the join button are ≥ 40px targets, and the divider never widens the page (principle 5).
- Loading: a pending layout write shows the shared `Spinner` in place of the button's icon, with `aria-busy` (principle 8).
- MCP layout tools need no setting, never mark, and say "only when the reviewer asks" in their descriptions.
- Commits: `git commit --only -- <paths>`, message ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Branch `car-240-cluster-layout`, PR body `Fixes CAR-240`.
- Checks: `pnpm verify:fast` per task (run in the background; the test queue may wait). E2E with `CRB_NO_PHONE=1` except Tasks 11–13 (layout), which include the phone project. No `pnpm verify` locally.
- Storage change: read `docs/gitdb-design-principles.md` first. Record measurements in `docs/review-data-storage.md`, "Measurements".

## Review Focus

1. **A pairing change between builds** (CAR-130/221) moves rows in display order. Expected: stored cuts follow their rows, and every line is still in exactly one cluster. The Task 2 property test re-pairs under the same stored layout.
2. **A layout write racing a mark or a patch-set start** (another tab, the agent). Expected: neither is lost, and the layout lands on the latest patch set or is refused with 409. `appendBuilt` re-applies the edit to the newest fold (Task 7 test "concurrent split and mark both land").
3. **A cut inside a whitespace-only piece with Ignore whitespace on.** Expected: every line is still shown once, and the run is drawn plain rather than split apart (Task 11 component test).
4. **A forged `cluster-layout` with thousands of entries, or rows of another file or of unchanged lines.** Expected: the page shows every line unreviewed, and the progress totals equal git's (Task 2 property test, Task 13 e2e).
5. **A carried layout where the second push inserted lines inside a joined gap.** Expected: the join drops (the clusters separate). It must never grow (Task 8 test "join that would span new lines drops").

---

## File structure

| File | Responsibility |
|---|---|
| `src/shared/pairOrder.ts` (moved from `src/web/files/pairOrder.ts`) | `orderRun`, `partnersOf`, `spansOf`. The web file re-exports it. |
| `src/shared/displayGroups.ts` (new; from `src/server/diff/hunks.ts:15-40,75-95`) | The span and grouping rule of display hunks, shared with `buildDisplayHunks`. |
| `src/shared/displayOrder.ts` (new) | Canonical rows of a file in display order (`orderedRows`). |
| `src/shared/layout.ts` (new) | Types, `applyLayout`, `fileLayout`, `editLayout`, `carryLayout`. |
| `src/shared/layoutMarks.ts` (new) | `layoutViews`, `layoutChanges`, `unitClusters`. |
| `src/shared/progress.ts` | Counts layout clusters. |
| `src/server/review/events.ts` | Two events, parse and write rules. |
| `src/server/review/fold.ts`, `coverage.ts` | `ProgressState.layouts`, `FileView.layout`. |
| `src/server/review/reviews.ts`, `src/server/session.ts`, `src/server/app.ts` | Layout write path and route. |
| `src/server/rereview/engine.ts`, `src/shared/rereview/overlay.ts` | Carry, preview, since pieces cut. |
| `src/shared/pieces.ts` | `cutRunsAtLayout`, `lineRuns` honours `layoutPiece`, `SincePiece.layout`. |
| `src/server/mcp/server.ts`, `src/server/agent/host.ts` | Tools `clusters`, `split`, `merge`, `reset`; `layoutRev`; progress cluster counts. |
| `src/web/viewSettings.ts`, `src/web/Settings.tsx` | The Advanced switch. |
| `src/web/files/DiffBody.tsx`, `FileDiff.tsx`, `SelectionBar.tsx`, `src/web/files/layoutRuns.ts` (new), `src/web/files/ClusterDivider.tsx` (new), `src/web/api.ts` | Rendering and edits. |
| `e2e/cluster-layout.spec.ts` (new), `scripts/verify-fast.mjs` | e2e and its mapping. |
| `docs/review-data-storage.md`, `docs/product-rules.md`, `docs/faq.md` | Docs. |

---

### Task 1: Canonical display order, shared with the page

**Files:**
- Move: `src/web/files/pairOrder.ts` → `src/shared/pairOrder.ts`. Leave `src/web/files/pairOrder.ts` as `export * from "../../shared/pairOrder"`, and move `pairOrder.test.ts` with it.
- Create: `src/shared/displayGroups.ts`. Extract `spans()` and the grouping loop of `buildDisplayHunks` (`src/server/diff/hunks.ts:15-40, 85-95`). `hunks.ts` then uses it, unchanged in behaviour.
- Create: `src/shared/displayOrder.ts`, `src/shared/displayOrder.test.ts`, `src/shared/displayOrder.property.test.ts`.

**Interfaces:**
- Produces:
  ```ts
  // src/shared/displayGroups.ts
  export function displayGroups<C extends Pick<Cluster,"kind"|"oldStart"|"oldCount"|"newStart"|"newCount">>(
    clusters: readonly C[], contextSize?: number /* 3 */): C[][];
  // src/shared/displayOrder.ts
  export type RowSide = "o" | "n";
  export type LayoutRow = readonly [RowSide, number];
  export const rowKey: (r: LayoutRow) => string;              // "o17", "n42"
  export interface OrderedRows {
    rows: LayoutRow[];   // every changed line of the file's line clusters, display order, each once
    run: number[];       // git hunk index of rows[i] (non-decreasing)
    piece: number[];     // index into the clusters array given of rows[i]'s cluster
    line: number[];      // rows[i]'s index in its cluster (lineRanges.ts numbering: removed, then added)
  }
  export function orderedRows(clusters: readonly Cluster[]): OrderedRows; // memoized per array (WeakMap)
  export const gapBefore: (o: OrderedRows, i: number) => boolean;  // i === 0 || run[i] !== run[i-1]
  export const defaultCut: (o: OrderedRows, i: number) => boolean; // !gapBefore && piece[i] !== piece[i-1]
  ```
- Runs: consecutive line clusters with the same `split?.key ?? key` form one git hunk, and so one run (`Cluster.split`, `src/shared/types.ts:78-89`).

- [ ] **Step 1: Write the failing tests** (`displayOrder.test.ts`).
  - `"git order when nothing pairs"`: one cluster, removed `["a","b"]`, added `["x"]` (dissimilar). Expect rows `[["o",s],["o",s+1],["n",t]]`, `run` all 0, `piece` all 0, `line` `[0,1,2]`.
  - `"a pair between unpaired lines reads together (orderRun)"`: removed `alpha() {`, `zzz`, `gamma(1)`; added `alpha() {`, `yyy`, `gamma(2)` (similar first and last). Expect the order `orderRun` gives the web for the same hunk, by comparing to `hunkView(lines,false).runs` rows mapped to rows.
  - `"two hunks are two runs; whitespace pieces of one hunk are one run"`: snapshot built with `cutClusters` (`src/server/diff/snapshot.ts:483`) over a hunk with a re-indent in the middle. Expect `run` `[0,…,0,1,…]` and `piece` stepping at the whitespace piece.
  - `"file-level clusters have no rows"`.
  - `"a display order that doesn't hold every line once falls back to git order"`: stub `orderRun` (vi.mock) to drop a row. Expect `rows` equal to git order (removed, then added, per cluster) and length equal to Σ`lines`.
- [ ] **Step 2: Write the equivalence property test** (`displayOrder.property.test.ts`, fast-check, 300 runs). Random old and new files (as `markable.property.test.tsx:60-120` builds them), the snapshot built with `buildSnapshot`, and the hunks with `loadFileHunks`. For every file, `orderedRows(file.clusters).rows` equals the concatenation, over display hunks, of `hunkView(h.lines, false).runs.filter(r => r.key !== undefined)` rows mapped `del → ["o", oldNo]`, `add → ["n", newNo]`.
- [ ] **Step 3: Run.** `pnpm test src/shared/displayOrder` → FAIL (module missing).
- [ ] **Step 4: Implement `orderedRows`.** Per display group (`displayGroups`), build `DiffLine`s: each cluster's removed lines (`del`, `oldNo`, `clusterKey`), then its added lines (`add`, `newNo`). Put one `context` line between two clusters of a group when their hunks don't touch, because a stretch ends at context and text is irrelevant there. Then do exactly what `hunkView(lines,false)` does: `runs` → plain rows → `hunkItems(runs.map(r=>r.rows), undefined, r => key!==undefined)` → `orderRun` per keyed run. Then verify every changed line appears exactly once (the Σ`lines` count and a key set). If not, use git order (invariant rule 2).
- [ ] **Step 5: Run.** `pnpm test src/shared/displayOrder src/web/files/pairOrder src/server/diff/hunks` → PASS.
- [ ] **Step 6: Commit.** `git commit --only -- src/shared/pairOrder.ts src/shared/pairOrder.test.ts src/web/files/pairOrder.ts src/shared/displayGroups.ts src/server/diff/hunks.ts src/shared/displayOrder.ts src/shared/displayOrder.test.ts src/shared/displayOrder.property.test.ts -m "Canonical display order shared with the page (CAR-240)"`

### Task 2: Layout core and the invariant property test

**Files:**
- Create: `src/shared/layout.ts`, `src/shared/layout.test.ts`, `src/shared/layout.property.test.ts`.
- Modify: `src/shared/types.ts:154` (re-export the layout types next to `DiffLine`), `:285` (`FileView`).

**Interfaces:**
- Consumes: `OrderedRows`, `LayoutRow`, `rowKey`, `gapBefore`, `defaultCut` (Task 1).
- Produces:
  ```ts
  export interface LayoutCut { before: LayoutRow; by: string }
  export interface LayoutJoin { after: LayoutRow; before: LayoutRow; by: string }
  export interface StoredLayout { cuts: LayoutCut[]; joins: LayoutJoin[] }
  export interface LayoutPart { key: string; lines: LineRanges }   // a snapshot cluster's line indexes
  export interface LayoutCluster {
    id: string;          // first part's first removed line "o<n>", else its first added "n<n>"
    parts: LayoutPart[]; // in run order
    lines: number;
    whitespaceOnly?: true; // every part's cluster is whitespaceOnly
  }
  export interface FileLayout { custom: boolean; clusters: LayoutCluster[]; valid: StoredLayout }
  /** Indexes in o.rows where clusters start (starts[0] === 0); the entries that took effect. */
  export function applyLayout(o: OrderedRows, stored: unknown): { starts: number[]; custom: boolean; valid: StoredLayout };
  export function fileLayout(clusters: readonly Cluster[], stored: unknown): FileLayout; // memoized (clusters array, stored object)
  // types.ts
  interface FileView { …; /** The stored layout of this file in this patch set (raw; layout.ts applies it). */ layout?: StoredLayout }
  ```

- [ ] **Step 1: Write the failing unit tests** (`layout.test.ts`). The fixture is two hunks: run 0 = piece A (3 rows) + piece B (2 rows, default cut before B's first row), and run 1 = piece C (2 rows).
  - `"no layout: today's clusters"` → `starts` `[0,3,5]`, `custom` false, and `fileLayout(...).clusters.map(c=>c.parts.map(p=>p.key))` is `[[A],[B],[C]]`.
  - `"a cut in a run makes the run the reviewer's: only its stored cuts"`: cuts at rows[1] → starts `[0,1,5]` (B's default cut is gone).
  - `"a cut on a run's first row marks the run, adds no boundary"`: cut at rows[0] → `[0,5]`.
  - `"a join merges across a gap only while adjacent with a gap between"`: join `{after: rows[4], before: rows[5]}` → `[0,3]`. Join `{after: rows[3], before: rows[5]}` → ignored.
  - `"a join and the marker at one gap: the join decides the gap"`: cut rows[5] + join rows[4]→rows[5] → no boundary at 5.
  - `"bad entries dropped one by one"`: entries `[-1]`, `["x",3]`, `["n",1.5]`, a row of an unchanged line, `null`, `{}` and a string, plus one good cut. Expect only the good cut in `valid.cuts`, and `custom` true.
  - `"duplicates collapse"`: the same cut twice → `valid.cuts.length === 1`.
  - `"ids are stable while cuts don't move"`: id of B's cluster is `o<B.oldStart>` (or `n<B.newStart>` when B has no removed line).
  - `"a file whose clusters share a key shows the default layout"`.
- [ ] **Step 2: Write the property test** (`layout.property.test.ts`, fast-check, 1,000 runs, real snapshots built as in Task 1 Step 2). Stored layouts are hostile:

  ```ts
  fc.record({
    cuts: fc.array(fc.oneof(validCutArb, rowLike, fc.anything()), { maxLength: 3000 }),
    joins: fc.array(fc.oneof(validJoinArb, fc.anything()), { maxLength: 3000 }),
  })
  ```

  `rowLike` covers negative, huge, `NaN`, duplicate rows, unchanged lines, and another file's lines. Each run also uses random re-pairings: `orderedRows` with `orderRun` replaced by a random order-preserving interleave per piece (a stub of the shared function via a parameter `orderedRows(clusters, order?)` used only in tests). Asserts, for each file:
  - The union of all parts' lines per cluster key equals `[0, cluster.lines)`, and no line is in two parts.
  - Σ`lines` over layout clusters equals Σ`lines` of the line clusters (git's totals).
  - Every layout cluster has ≥ 1 line and is contiguous in `rows` order.
  - `applyLayout` never throws.
- [ ] **Step 3: Run.** `pnpm test src/shared/layout` → FAIL.
- [ ] **Step 4: Implement `applyLayout`** exactly as follows (rule 3: entries are dropped one by one).

  ```
  n = o.rows.length; if n === 0 → { starts: [], custom: false, valid: {cuts:[],joins:[]} }
  at = Map(rowKey(o.rows[i]) → i)
  rowIndex(x) = (Array.isArray(x) && x.length === 2 && (x[0]==="o"||x[0]==="n")
                 && Number.isSafeInteger(x[1]) && x[1] > 0) ? at.get(rowKey(x)) : undefined
  cutAt = Set; validCuts = []           // from stored?.cuts if an array; each entry an object
  for e of cuts: i = rowIndex(e?.before); if i !== undefined && !cutAt.has(i): cutAt.add(i), validCuts.push(e)
  joinAt = Set; validJoins = []
  for e of joins: a = rowIndex(e?.after), b = rowIndex(e?.before)
      if a !== undefined && b === a + 1 && gapBefore(o, b) && !joinAt.has(b): joinAt.add(b), validJoins.push(e)
  customRun = Set(o.run[i] for i of cutAt)
  starts = [0]
  for i in 1..n-1:
    if gapBefore(o, i):           boundary = !joinAt.has(i)          // a marker cut never decides a gap
    else if customRun.has(run[i]): boundary = cutAt.has(i)
    else:                          boundary = defaultCut(o, i)
    if boundary: starts.push(i)
  custom = validCuts.length + validJoins.length > 0
  ```

  `fileLayout`: the slices `[starts[k], starts[k+1])`. Parts are grouped by `piece` (non-decreasing in a slice), with `lines = fromIndexes(line[i])` and `key = clusters[piece].key`. File-level clusters are left out (they stay their own units, Task 4). A file whose line clusters share a key gets `fileLayout(clusters, null)`.
- [ ] **Step 5: Run.** `pnpm test src/shared/layout` → PASS. Then `pnpm flake-check src/shared/layout.property.test.ts --runs 3` → 3/3.
- [ ] **Step 6: Commit.** `git commit --only -- src/shared/layout.ts src/shared/layout.test.ts src/shared/layout.property.test.ts src/shared/types.ts -m "Cluster layout: apply cuts and joins over the display order (CAR-240)"`

### Task 3: Layout edits: split, merge, reset, undo not stacking

**Files:**
- Modify: `src/shared/layout.ts`.
- Test: `src/shared/layoutEdit.test.ts`.

**Interfaces:**
- Consumes: `applyLayout`, `OrderedRows` (Tasks 1–2).
- Produces:
  ```ts
  export type LayoutEdit =
    | { op: "split"; from: LayoutRow; to: LayoutRow }
    | { op: "merge"; ids: string[] }
    | { op: "reset" };
  export type EditResult =
    | { ok: true; layout: StoredLayout | null; changed: boolean }
    | { ok: false; reason: string; ids?: string[] };
  export const MAX_LAYOUT_ENTRIES = 2000;
  export const MAX_LAYOUT_BY = 80;
  export function editLayout(o: OrderedRows, clusters: readonly Cluster[], stored: unknown, edit: LayoutEdit, by: string): EditResult;
  ```

- [ ] **Step 1: Write the failing tests** (same fixture as Task 2).
  - `"split inside a default run stores the whole run's cuts"`: split `rows[1]..rows[1]` → `layout.cuts` rows are exactly `[rows[0] (marker), rows[1], rows[2], rows[3] (B's default)]`, all `by: "h"`, and `starts` `[0,1,2,3,5]`.
  - `"split on an existing default boundary stores nothing"`: split `rows[3]..rows[4]` → `{ok:true, layout:null, changed:false}`.
  - `"split across two clusters is a split and a merge"`: split `rows[2]..rows[3]` → one cluster `[2,4)`, and run 0 materialized without a cut at 3.
  - `"split across a gap adds a join"`: split `rows[4]..rows[5]` → `joins` holds `{after: rows[4], before: rows[5]}`.
  - `"merge at a stored cut removes the cut"`: after a split at 1, merge the two clusters → the cut at `rows[1]` is gone and the marker stays.
  - `"split at a stored join removes the join"`: join 4→5, then split `rows[5]..rows[6]` → `joins` empty.
  - `"never both a cut and a join at one boundary (but the marker)"`: after any edit sequence (fc, 200 runs of random split/merge), no `rowKey` is a join's `before` and also a cut's `before`, unless it is its run's first row.
  - `"merge refuses ids not adjacent, naming the missing"`: ids of clusters 0 and 2 → `{ok:false, ids:[id of 1]}`.
  - `"merge refuses unknown ids and fewer than two"`.
  - `"split refuses a row that isn't changed, or to before from"`. Reasons are `"Not a changed line: RIGHT 7"` and `"to comes before from"`.
  - `"refused over 2,000 entries"`: a stored layout of 1,999 entries plus a split that adds 2 → `{ok:false, reason: /2000/}`.
  - `"reset"` → `{ok:true, layout:null, changed: stored had valid entries}`.
  - `"edits drop invalid stored entries"`: the result holds only `applyLayout(...).valid` entries plus the edit's own.
- [ ] **Step 2: Run.** `pnpm test src/shared/layoutEdit` → FAIL.
- [ ] **Step 3: Implement `editLayout`.** State is `cuts: Map<rowKey, LayoutCut>` and `joins: Map<rowKey of before, LayoutJoin>`, both from `applyLayout(o, stored).valid`. `boundary(p)` is `applyLayout` over the current maps at index `p`. The helpers:

  ```
  materialize(r): if no cut in cuts lies in run r:
      s = first index of run r; cuts.set(rows[s], {before: rows[s], by})        // the run's marker
      for i in run r, i > s, with boundary(i): cuts.set(rows[i], {before: rows[i], by})
  ensure(p):  // a boundary before p, 0 < p < n
      if gapBefore(p): joins.delete(rows[p]); return
      if boundary(p): return                                  // default or stored: nothing new
      materialize(run[p]); cuts.set(rows[p], {before: rows[p], by})
  remove(p):  // no boundary before p
      if gapBefore(p): if !boundary(p) return; joins.set(rows[p], {after: rows[p-1], before: rows[p], by}); return
      if !boundary(p): return
      materialize(run[p]); cuts.delete(rows[p])
  split: i = at(from), j = at(to); refuse if either undefined or j < i
         if i > 0: ensure(i); if j + 1 < n: ensure(j + 1); for p in i+1..j: remove(p)
  merge: map ids to clusters of applyLayout(current); refuse unknown or < 2 distinct; sort;
         refuse unless consecutive (name the ids between); for each cluster after the first: remove(its start)
  reset: layout null
  result: entries = cuts ∪ joins; null when empty; refuse when > MAX_LAYOUT_ENTRIES;
          changed = the result differs, as a set, from the valid stored entries
  ```

  `by` is cut to `MAX_LAYOUT_BY` characters.
- [ ] **Step 4: Run.** `pnpm test src/shared/layoutEdit src/shared/layout` → PASS.
- [ ] **Step 5: Commit.** `git commit --only -- src/shared/layout.ts src/shared/layoutEdit.test.ts -m "Cluster layout edits: split, merge, reset, undo not stacking (CAR-240)"`

### Task 4: Layout clusters' state, marks and counts

**Files:**
- Create: `src/shared/layoutMarks.ts`, `src/shared/layoutMarks.test.ts`.
- Modify: `src/shared/progress.ts:23-56` (`reviewProgress`), `:74-92` (`withoutWhitespaceOnly`, `countedProgress`).
- Test: `src/shared/progress.test.ts`.

**Interfaces:**
- Consumes: `fileLayout` (Task 2), `marksOf`, `changeFor` (`src/shared/pieces.ts:135,202`), `viewOfLines` (`:788`).
- Produces:
  ```ts
  /** A layout cluster as a box shows it: a ClusterView keyed `layout:<id>`, its lines in part order, state from its parts' lines. */
  export interface LayoutView { cluster: LayoutCluster; view: ClusterView; parts: { whole: ClusterView; lines: LineRanges }[] }
  export function layoutViews(file: Pick<FileView, "clusters" | "layout">): LayoutView[] | null; // null: default layout
  export function layoutChanges(lv: LayoutView, action: "toggle" | "crossOff"): StateChange[];
  /** The file's units: file-level clusters, then layout clusters' views (custom) or the clusters (default). */
  export function unitClusters(file: Pick<FileView, "clusters" | "layout">): ClusterView[];
  ```
- State rule (spec, "Marks"): reviewed when every line is reviewed, or crossed off with ≥ 1 reviewed; crossed-off when every line is crossed; otherwise unreviewed with `reviewedLines`/`crossedLines` in the layout cluster's own line index (parts concatenated). `reason` only when every part is whole crossed-off with one reason. `carried` only when every part is whole carried from one patch set under one rule.

- [ ] **Step 1: Write the failing tests.**
  - `"a part's lines take its whole cluster's marks"`: cluster A has 4 lines with `reviewedLines [[0,2]]`. A layout cluster over A's lines `[[0,2]]` reads reviewed, and one over `[[2,4]]` reads unreviewed.
  - `"merged reviewed + unreviewed reads partly reviewed"`: `state` unreviewed, `reviewedLines` holds the first part's span.
  - `"toggle writes per part, never past its lines"`: `layoutChanges(lv,"toggle")` on an unreviewed two-part cluster gives `[changeFor(A, union(rA, partA), subtract(xA, partA)), changeFor(B, …)]`, and every `reviewedLines` lies within its part ∪ the existing marks.
  - `"untick a reviewed layout cluster unmarks only its lines"`.
  - `"crossOff mirrors crossOffChange per part"`.
  - `"split and merge change no mark"`: for random layouts (fc), the multiset of `(key, reviewedLines, state)` of `file.clusters` is unchanged by `fileLayout`. This is a pure check that `layoutViews` never returns modified `file.clusters`.
  - progress: `"clusters unit counts layout clusters, lines unchanged"`: a file of one 6-line cluster split in three → `progress.clusters.total === 3` and `lines.total === 6`. `"withoutWhitespaceOnly drops whitespace-only layout clusters, keeps mixed ones"`.
- [ ] **Step 2: Run.** `pnpm test src/shared/layoutMarks src/shared/progress` → FAIL.
- [ ] **Step 3: Implement.** `layoutViews` returns null when `!fileLayout(...).custom`. Parts whose key is missing from `file.clusters` (a filtered file) are dropped, and a layout cluster left with none is dropped. `reviewProgress` counts the `clusters` unit over `unitClusters(file)` and the `lines` unit over `file.clusters` as today. `withoutWhitespaceOnly` keeps `layout` and filters both lists. `fileFlags` is unchanged: done/reviewed/crossedOff are line-equivalent (`viewOfLines`).
- [ ] **Step 4: Run.** `pnpm test src/shared` → PASS.
- [ ] **Step 5: Commit.** `git commit --only -- src/shared/layoutMarks.ts src/shared/layoutMarks.test.ts src/shared/progress.ts src/shared/progress.test.ts -m "Layout clusters' state from their lines; progress counts them (CAR-240)"`

### Task 5: Events `cluster-layout` and `layout-carried`

**Files:**
- Modify: `src/server/review/events.ts`: interfaces near `:222-281`, the `CrbEvent` union `:530`, `validateForWrite` `:730`, the `parseEvent` switch `:899` (next to `line-marks` `:1072`).
- Test: `src/server/review/events.test.ts`.

**Interfaces:**
- Produces:
  ```ts
  export interface ClusterLayoutEvent extends EventBase {
    type: "cluster-layout"; patchset: string; path: string;
    cuts: LayoutCut[] | null; joins: LayoutJoin[] | null; // both null: back to the default layout
    agent?: AgentIdentity;                                  // required when by === "ai"
  }
  export interface LayoutCarriedEvent extends EventBase {
    type: "layout-carried"; from: number; to: number;
    files: { path: string; cuts: LayoutCut[]; joins: LayoutJoin[] }[];
  }
  ```
- Parse rules: `cluster-layout` has `by` `"human"`|`"ai"` (ai needs `agent`); `layout-carried` has `by` `"auto"`, `from < to`, positive integers, and ≤ `MAX_EVENT_FILES` files. A `state`, `lines` or `reviewed` field anywhere drops the event. `cuts`/`joins` are arrays (or both `null`), ≤ 2,000 entries in all per file. Each row is `["n"|"o", positive safe integer]`, and `by` is a non-empty string ≤ 80. Anything else drops the whole event. Read-time validity against the diff is Task 2's.

- [ ] **Step 1: Write the failing tests.**
  - Round-trips, through `validateForWrite` + `parseEventLines`, for one human event, one ai event with `agent`, one reset (`cuts:null, joins:null`) and one `layout-carried`.
  - Each of these is `null` from parse and throws from `validateForWrite`: `cluster-layout` with `by:"auto"`; `by:"ai"` without `agent`; `layout-carried` with `by:"human"`; a `state:"reviewed"` field at the top level and in an entry; 2,001 entries; row `["x",1]`, `["n",0]`, `["n",1.5]`; `by` of 81 characters; `cuts:null` with `joins:[…]`.
  - `"measured: a 10-cut event is under 600 bytes"`: `Buffer.byteLength(JSON.stringify(newEvent("cluster-layout", "octo", {patchset: "e".repeat(81), path: "src/a/b.ts", cuts: tenCuts, joins: []})))` < 600. Record the exact figure in the docs (Task 14).
- [ ] **Step 2: Run.** `pnpm test src/server/review/events` → FAIL.
- [ ] **Step 3: Implement** the two cases and the write rules: an `"ai"`-only check like `agent-thread-opened` (`:1643`), and an `"auto"`-only check like `marks-carried` (`:755`).
- [ ] **Step 4: Run.** PASS.
- [ ] **Step 5: Commit.** `git commit --only -- src/server/review/events.ts src/server/review/events.test.ts -m "cluster-layout and layout-carried events (CAR-240)"`

### Task 6: Fold layouts; `FileView.layout`; Home counts

**Files:**
- Modify: `src/server/review/fold.ts:510` (`ProgressState`), `:601-845` (`foldProgress`: before/after split `:654`, phase 2 switch `:713`); `src/server/review/coverage.ts:29-62` (`buildReviewView`).
- Test: `src/server/review/fold.test.ts`, `src/server/review/coverage.test.ts`, `src/server/home/started.test.ts` (or the nearest Home coverage test), `src/server/review/compact.test.ts`.

**Interfaces:**
- Consumes: `ClusterLayoutEvent`, `LayoutCarriedEvent` (Task 5).
- Produces: `ProgressState.layouts: Map<string /* revision */, Map<string /* path */, StoredLayout>>`. A reset deletes the path. `buildReviewView` sets `FileView.layout` from `progress.layouts.get(snapshot.revision)?.get(file.path)` when `record` exists.

- [ ] **Step 1: Write the failing tests.**
  - fold: `"latest cluster-layout per (patchset, path) wins in (ts, id) order"`.
  - fold: `"layout-carried sets the target's layouts; a later cluster-layout wins; an earlier one (forged ts) loses to the carry"`.
  - fold: `"a reset (null) goes back to default"`.
  - fold: `"layout events never change marks"`: the same events with and without layout events give equal `marks`.
  - fold: `"layout-carried of an unknown patch set, or from >= to, is ignored"`.
  - coverage: `"FileView.layout only on the patch set's own revision"`.
  - coverage: `"a forged layout never makes a cluster reviewed"`: 50 fc-generated layouts on an unmarked snapshot → `progress.lines.reviewed === 0`, `clusters.reviewed === 0`, `lines.total` unchanged.
  - Home: `coverageOf` (`src/server/home/started.ts:123-133`) on a split file counts 3 clusters.
  - compact: `"compaction keeps layouts"`: fold before equals fold after (`layouts` included).
- [ ] **Step 2: Run.** `pnpm test src/server/review/fold src/server/review/coverage src/server/review/compact src/server/home` → FAIL.
- [ ] **Step 3: Implement.** Route both types to `after` (`:654-657`) and handle them in phase 2. A `cluster-layout` with `by !== "human" && by !== "ai"` is skipped. A `layout-carried` with `by !== "auto"` is skipped, and so is one whose `to` patch set is unknown.
- [ ] **Step 4: Run.** PASS. `pnpm test src/server/review/fold.cpu` still PASS (no extra fold cost without layout events).
- [ ] **Step 5: Commit.** `git commit --only -- src/server/review/fold.ts src/server/review/coverage.ts src/server/review/*.test.ts src/server/home/*.test.ts -m "Fold cluster layouts into the review view (CAR-240)"`

### Task 7: Write path: `ReviewService.recordLayout`, `Session.editLayout`, `POST /review/layout`

**Files:**
- Modify: `src/server/review/reviews.ts`: new method after `recordStates` (`:546-768`), new error class near `:68-89`. `src/server/session.ts`: next to `setStates` (`:2899`). `src/server/app.ts`: route next to `/review/states` (`:991`); error map `:415-424` already maps `StaleSnapshotError` → 409 `stale` and `RefusedChangeError` → 409 `refused`. `src/web/api.ts`: client call.
- Test: `src/server/review/reviews.test.ts`, `src/server/session.test.ts`, `src/server/app.test.ts` (the states route's neighbour).

**Interfaces:**
- Consumes: `editLayout`, `orderedRows` (Tasks 1, 3), `ensurePatchset` (`reviews.ts:487`), `#startFor` (`session.ts:2117`).
- Produces:
  ```ts
  // reviews.ts
  export class LayoutRefusedError extends RefusedChangeError {}
  export type LayoutAuthor = { by: "human" } | { by: "ai"; agent: AgentIdentity };
  async recordLayout(reviewId: string, slug: string, snapshot: Snapshot, path: string,
    edit: LayoutEdit, author: LayoutAuthor, start?: PatchsetStart): Promise<ProgressState>;
  // session.ts
  editLayout(revision: string, path: string, edit: LayoutEdit, author: LayoutAuthor): Promise<ReviewView>;
  // app.ts: POST /review/layout  body { revision: string; path: string; edit: LayoutEdit } → ReviewView
  // api.ts
  export function postLayout(revision: string, path: string, edit: LayoutEdit): Promise<ReviewView>;
  ```
- Behaviour:
  - An unknown `path`, or a file with no line clusters, gives `LayoutRefusedError`.
  - An unstarted snapshot is started first (`ensurePatchset` with `start`, as `recordStates` `:690-708` does), so an agent's or the reviewer's edit starts the patch set on the same commit.
  - An earlier patch set gives `ReadOnlyPatchsetError` (409).
  - Inside `appendBuilt`, `editLayout` runs on the newest fold's `layouts` (so racing writes compose). An edit with `!ok` throws `LayoutRefusedError(reason, ids)`. One that is `!changed` writes nothing.
  - The event is `cluster-layout` with the entries' `by` set to `"h"` for a human or `agent.name` for an AI, and the event's `by`/`agent` set as the author. The commit subject is `crb: split clusters in <path>`, `merged clusters in`, or `reset clusters in`.
  - Body parsing refuses rows that aren't `[side, int]`, ids over 100, more than 2,000 ids, and paths over 4,096 (400).

- [ ] **Step 1: Write the failing tests** (reviews.test.ts, against a real `RefStore` as its neighbours do).
  - `"split writes one cluster-layout, by human, no mark changes"`: the marks before and after are equal, and the event has `cuts` and no state.
  - `"an edit on a snapshot that is no patch set yet starts it, in the same commit history"`: `patchset-started` comes before `cluster-layout`.
  - `"an earlier patch set is read-only"` → throws `ReadOnlyPatchsetError`.
  - `"refused edit names the ids"` → `LayoutRefusedError.keys` equals the missing ids.
  - `"concurrent split and mark both land"`: start `recordLayout` and `recordStates` together, then the fold has both.
  - `"an ai edit records the agent"`.
  - session.test.ts: `"editLayout returns the view with FileView.layout and the clusters count"`.
  - app.test.ts: `"POST /review/layout 409 stale on an earlier revision; 409 refused naming ids; 400 on a bad row"`.
- [ ] **Step 2: Run.** `pnpm test src/server/review/reviews src/server/session src/server/app` → FAIL.
- [ ] **Step 3: Implement** the signatures above.
- [ ] **Step 4: Run.** PASS.
- [ ] **Step 5: Commit.** `git commit --only -- src/server/review/reviews.ts src/server/session.ts src/server/app.ts src/web/api.ts src/server/review/reviews.test.ts src/server/session.test.ts src/server/app.test.ts -m "Write and reset a file's cluster layout (CAR-240)"`

### Task 8: Carry layouts at patch-set start; preview on an unstarted head

**Files:**
- Modify: `src/server/rereview/engine.ts`: `Traced` `:111` (add `layoutMaps`), `traceRereview` `:308-341` (keep the latest source's `mappersInto` hunks), `ENGINE_VERSION` `:63` (+1: the cache now holds `layoutMaps`), `SincePatchset` `:89` (add `layouts`), `answerRereview` `:610`. `src/server/review/reviews.ts`: `PatchsetStart` `:105` (add `layoutCarried`), `#startPatchset` `:800-887`. `src/server/session.ts`: `#sinceOf` `:2067`. `src/shared/types.ts`: `RereviewAnswer.files[]` `:1210` (add `layout`). `src/shared/rereview/overlay.ts:38` (`overlayCarries`). `src/shared/layout.ts` (`carryLayout`). `test/methodology-matrix.ts:66`.
- Test: `src/shared/layoutCarry.test.ts`, `src/server/rereview/engine.test.ts`, `src/server/review/reviews.test.ts`, `src/shared/rereview/overlay.test.ts`.

**Interfaces:**
- Consumes: `MapHunk`, `createLineMapper`, `IDENTITY` (`src/shared/tracer/lineMapper.ts:15,107,136`); `mappersInto` (`engine.ts:256`).
- Produces:
  ```ts
  // layout.ts
  export interface LayoutMap { fromPath: string; head: MapHunk[] | null /* null: identity */; base: MapHunk[] | "none" | null }
  export function carryLayout(stored: StoredLayout, map: LayoutMap, target: OrderedRows): StoredLayout | null;
  // engine.ts
  Traced.layoutMaps: Record<string /* target path */, LayoutMap>;
  SincePatchset.layouts: ReadonlyMap<string /* path */, StoredLayout>;
  // answerRereview → start.layoutCarried?: { from: number; files: { path: string; cuts: LayoutCut[]; joins: LayoutJoin[] }[] }
  //                 answer.files[i].layout?: StoredLayout   (the same carried layout, for the preview)
  ```
- Carry rule (spec, "Carry"):
  - An `"n"` row maps through `head` (source head → target head). An `"o"` row maps through `base` (source base → target base; `"none"` maps nothing).
  - A cut is kept when its row maps to a changed row of `target`.
  - A join is kept when both rows map, and in `target` `before === after + 1` with `gapBefore(before)`.
  - `by` is kept. An empty result is `null` (back to default).
  - The source layout is the one at `fromPath`.

- [ ] **Step 1: Write the failing tests.**
  - `layoutCarry.test.ts`:
    - `"identity carry keeps every valid entry"`.
    - `"a cut whose row was edited since drops"` (mapper returns null).
    - `"a cut moves with inserted lines above"` (`head` hunk +2 → row line +2).
    - `"join that would span new lines drops"`: in the target an added run sits between the two rows, so `before !== after + 1`.
    - `"join kept when both rows stay adjacent across a gap"`.
    - `"a removed row maps by the bases"` (`base` hunks).
    - `"all dropped → null"`.
  - engine.test.ts: `"answerRereview carries the since patch set's layout into start.layoutCarried and answer.files[].layout"`. And `"a layout never changes carried marks"`: the answer's clusters are equal with and without layouts.
  - reviews.test.ts: `"start writes layout-carried in the patchset-started commit, by auto"`, and `"nothing carried → no event"`.
  - overlay.test.ts: `"an unstarted head shows the carried layout; Home's count is the same before and after the first write"`: `reviewProgress(overlayCarries(view, answer).files).clusters.total` equals the count after `recordLayout`-free start + fold.
  - methodology matrix: add the case `"a cut carries to the next patch set"` to `methodologyMatrix` (`test/methodology-matrix.ts:66`). PS1 is split at an unchanged line, the methodology runs its update, and PS2's view shows the split when the line survives (every `src/server/methodology-*.test.ts` runs it).
- [ ] **Step 2: Run.** `pnpm test src/shared/layoutCarry src/server/rereview/engine src/server/review/reviews src/shared/rereview/overlay src/server/methodology` → FAIL.
- [ ] **Step 3: Implement.** In `traceRereview`, keep `latest`'s per-file hunks as `layoutMaps` (serialisable for the rereview cache). `answerRereview` maps each target file's source layout (`ps.layouts.get(map.fromPath)`) with `carryLayout(…, orderedRows(file.clusters))`. `#startPatchset` writes one `layout-carried` (`by: "auto"`) after the `marks-carried` events, in the same commit, when any file carried. `overlayCarries` sets `file.layout` from `answer.files[i].layout` when the view has no patch set and the file has no layout of its own. `#sinceOf` passes `layouts: progress.layouts.get(record.revision) ?? new Map()`.
- [ ] **Step 4: Run.** PASS.
- [ ] **Step 5: Commit.** `git commit --only -- src/shared/layout.ts src/shared/layoutCarry.test.ts src/server/rereview/engine.ts src/server/rereview/engine.test.ts src/server/review/reviews.ts src/server/review/reviews.test.ts src/server/session.ts src/shared/types.ts src/shared/rereview/overlay.ts src/shared/rereview/overlay.test.ts test/methodology-matrix.ts -m "Carry cluster layouts to the next patch set; preview them on a new head (CAR-240)"`

### Task 9: Since view pieces cut at the layout; MCP tools; agent edits reach the page

**Files:**
- Modify: `src/shared/types.ts:154` (`DiffLine.layoutPiece?: number`); `src/shared/pieces.ts:331` (`lineRuns` ends a changed run where `layoutPiece` changes), `:381` (add `cutRunsAtLayout` beside `cutRunsAtBlocks`), `:457` (`SincePiece.layout?: string`), `:523` (`sincePieces` copies it); `src/server/rereview/engine.ts:1383-1400, 1580-1600` (both `sincePieces` call sites take hunks through `cutRunsAtLayout`); `src/server/session.ts` (`#interdiffOf` `:1572`: pass the viewed snapshot's layout, and key its cache by the layout's JSON); `src/server/mcp/server.ts` (four tools after `progress` `:519`); `src/server/agent/host.ts` (`SessionProgress` `:434` + `clusters: Counts`, `sessionProgress` `:1748`, new `sessionClusters`/`sessionLayout`, `status()` `:634` + `layoutRev`); `src/server/session.ts:486-560` (`#makeAgent`: `layout` source); `src/shared/agent.ts:318` (`AgentStatus.layoutRev?: string`); `src/web/agent/AgentChip.tsx:121`.
- Test: `src/shared/pieces.test.ts`, `src/server/rereview/pieces.test.ts`, `src/server/mcp/reads.test.ts`, `src/server/agent/host.test.ts`, `src/web/agent/AgentChip.test.tsx` (or its nearest test).

**Interfaces:**
- Consumes: `fileLayout`, `editLayout`, `Session.editLayout` (Tasks 2, 3, 7), `layoutViews` (Task 4).
- Produces:
  ```ts
  // pieces.ts
  export function cutRunsAtLayout<H extends { lines: readonly DiffLine[] }>(
    hunks: readonly H[], layoutOf: (line: DiffLine) => string | undefined): H[];
  // layoutOf for the since view: add → id of ["n", newNo]; del → id of ["o", baseNo] (baseNo a number), else undefined
  // ReviewAgentSource (host.ts:2724)
  layout?: {
    clusters(): Promise<{ path: string; layout: "default" | "custom";
      clusters: { id: string; old: [number, number][]; new: [number, number][]; lines: number; reviewed: number; crossedOff: number }[] }[]>;
    edit(path: string, edit: LayoutEdit, agent: AgentIdentity): Promise<void>; // throws LayoutRefusedError
  };
  // MCP tools (zod): clusters {token}; split {token, path, from:{side:"LEFT"|"RIGHT", line}, to:{…}};
  //                  merge {token, path, ids: string[] (2..2000)}; reset {token, path}
  ```
- Tool descriptions (exact copy):
  - `clusters`: "The review's clusters per changed file of its latest head: id, old and new line ranges (inclusive), changed lines, reviewed and crossed-off lines, and whether the file's layout is default or custom. Read-only."
  - `split`: "Only when the reviewer asks: make the changed lines from `from` to `to` (in the order the page shows them; LEFT old, RIGHT new) one cluster of `path`. Never marks anything. Returns the file's clusters."
  - `merge`: "Only when the reviewer asks: merge two or more adjacent clusters of `path` (ids as clusters lists them) into one. Never marks anything. Returns the file's clusters."
  - `reset`: "Only when the reviewer asks: put `path`'s clusters back to the default layout. Never marks anything. Returns the file's clusters."
- Refusals map to `ToolError("refused", reason)` (`server.ts:84`). Writes target `Session.#snapshot` (Question 5). `layoutRev` is a counter in the host, bumped after each successful MCP layout write.

- [ ] **Step 1: Write the failing tests.**
  - pieces.test.ts: `"a run of one cluster crossing a layout cut is two pieces"`, `"every changed line in exactly one piece with any layoutOf"` (fc), `"SincePiece.layout is its layout cluster's id"`.
  - rereview/pieces.test.ts: `"the since view's pieces honour the viewed patch set's layout"`.
  - reads.test.ts (MCP, real tools over the test session as its neighbours do):
    - `"split then merge: clusters change, no line's mark changes"`. Read `progress` before and after: `reviewed`/`unreviewed`/`crossedOff` ranges are equal, `clusters.total` changes.
    - `"split refuses a row that isn't changed (refused, reason)"`.
    - `"merge refuses non-adjacent ids naming the missing"`.
    - `"an edit on an unstarted head starts its patch set"`.
    - `"written by ai with the agent"`.
    - `"no setting needed"` (no Advanced flag exists server-side: the test makes the call without one).
  - host.test.ts: `"layoutRev changes after an MCP layout write"`.
  - AgentChip test: `"a new layoutRev invalidates the review query"`.
- [ ] **Step 2: Run.** `pnpm test src/shared/pieces src/server/rereview/pieces src/server/mcp src/server/agent/host src/web/agent` → FAIL.
- [ ] **Step 3: Implement** the signatures above.
- [ ] **Step 4: Run.** PASS.
- [ ] **Step 5: Commit.** `git commit --only -- src/shared/types.ts src/shared/pieces.ts src/shared/pieces.test.ts src/server/rereview/engine.ts src/server/rereview/pieces.test.ts src/server/session.ts src/server/mcp/server.ts src/server/mcp/reads.test.ts src/server/agent/host.ts src/server/agent/host.test.ts src/shared/agent.ts src/web/agent/AgentChip.tsx src/web/agent/*.test.tsx -m "Since pieces cut at the layout; MCP clusters, split, merge, reset (CAR-240)"`

### Task 10: The Advanced setting

**Files:**
- Modify: `src/web/viewSettings.ts:145` (beside `ignoreWhitespace`), `src/web/Settings.tsx:71-104` (`SettingsList`).
- Test: `src/web/Settings.test.tsx`, `src/web/viewSettings.test.ts`.

**Interfaces:**
- Produces: `export const advanced = viewSetting("crb.diff.advanced", false);`

- [ ] **Step 1: Write the failing tests.** `"Advanced switch, off by default, remembered"`: `getByRole("switch", {name: /Advanced/})` has `aria-checked="false"`; a click sets `localStorage["crb.diff.advanced"]`; the tooltip "Split and merge clusters" shows on hover/focus.
- [ ] **Step 2: Run.** `pnpm test src/web/Settings src/web/viewSettings` → FAIL.
- [ ] **Step 3: Implement.** `SwitchRow` gains an optional `icon` and `tooltip` (`Tooltip`, `src/web/Tooltip.tsx`). The icon is the scissors used in Task 12.
- [ ] **Step 4: Run.** PASS.
- [ ] **Step 5: Commit.** `git commit --only -- src/web/viewSettings.ts src/web/Settings.tsx src/web/Settings.test.tsx src/web/viewSettings.test.ts -m "Advanced setting: split and merge clusters (CAR-240)"`

### Task 11: Draw layout clusters in the diff; counts in the unit

**Files:**
- Create: `src/web/files/layoutRuns.ts`, `src/web/files/layoutRuns.test.ts`, `src/web/files/ClusterDivider.tsx`.
- Modify: `src/web/files/DiffBody.tsx`: `HunkRows` `:4391-4815` (runs `:4452-4470`, per-run render `:4530-4600`, seams `above`), `DiffBody` `:2456` (layout views beside `markOf` `:2574`, `checkbox` `:3131`), new prop `onMark(changes: StateChange[])`. `src/web/files/FileDiff.tsx:880` (`mark` passed as `onMark`), `:855-868` (counts). `src/web/files/unit.ts:155,311`, `src/web/files/status.tsx:95,130` (`unitClusters`). `src/web/files/markable.property.test.tsx`, `test/markable.ts`, `test/markable-harness.tsx`.
- Test: `src/web/files/layoutRuns.test.ts`, `src/web/files/DiffBody.test.tsx`, `src/web/files/markable.property.test.tsx`.

**Interfaces:**
- Consumes: `layoutViews`, `layoutChanges`, `unitClusters` (Task 4); `fileLayout` (Task 2); `HunkView` (`whitespace.ts:164`).
- Produces:
  ```ts
  // layoutRuns.ts
  export interface LayoutSegment { run: ViewRun; layout: LayoutView; first: boolean /* the layout cluster's first segment in the file */ }
  /** A hunk's keyed runs cut at layout boundaries, in the rows hunkView shows. A run whose layout clusters
   *  wouldn't each be consecutive (Ignore whitespace on) comes back plain: one row per line, canonical order. */
  export function layoutSegments(view: HunkView, idOf: (line: DiffLine) => LayoutView | undefined, firstSeen: Set<string>): (ViewRun | LayoutSegment)[];
  /** Context lines between two segments of one layout cluster: inside its bar. */
  export function insideOf(hunks: readonly DisplayHunk[], idOf: (line: DiffLine) => LayoutView | undefined): Map<DiffLine, LayoutView>;
  // ClusterDivider.tsx
  export function ClusterDivider(props: { columns: number; join?: () => void; pending?: boolean }): JSX.Element;
  ```
- Render rules:
  - A default-layout file renders exactly as today (`layoutViews` returns null).
  - In a custom file, each layout cluster's first segment draws its box with `layout.view` and a `Marker` `{toggle: () => onMark(layoutChanges(lv,"toggle")), crossOff: …}`, as the since view's pieces do (`pieceMark.ts`). Continuation segments draw the rail only. Line states come from the line's own `ClusterView` (`lineReviewedState(whole, line)`).
  - Context and gap rows `insideOf` a layout cluster take its rail colour.
  - A `ClusterDivider` row sits above every layout cluster's first row except the file's first. It is a thin full-width rule inside the code container (no extra width), and identical for default and custom boundaries. Touching clusters keep today's seam plus the divider. Its join slot exists only when Task 12 gives it one.

- [ ] **Step 1: Write the failing tests.**
  - layoutRuns.test.ts:
    - `"a run is cut where its rows change layout cluster"`.
    - `"every changed line in exactly one segment"` (fc over random layouts, Ignore whitespace on and off).
    - `"a two-sided ~ row split by a cut: the run comes back plain"`.
    - `"insideOf: context between two segments of one cluster only"`.
  - DiffBody.test.tsx:
    - `"a split cluster shows two boxes; ticking the second sends that part's lines only"`. Assert the `onMark` arg `[{key: A, state: "unreviewed", reviewedLines: [[3,6]]}]`.
    - `"a merged cluster across a gap shows one box and its context inside the bar"` (`data-rail` on the context rows).
    - `"default layout renders as before"` (snapshot of the row roles unchanged).
  - markable.property.test.tsx: extend the `fc.property` with a random stored layout per file (`fc.option(layoutArb)` put on `FileView.layout`). Asserts: every layout cluster shown has its own box (`collectUnits` counts `unitClusters`), and every changed line is in a shown cluster (`unitProblems` empty). Ticking one box changes only its own lines.
  - status/unit: `"file row and header count layout clusters"`.
- [ ] **Step 2: Run.** `pnpm test src/web/files/layoutRuns src/web/files/DiffBody src/web/files/markable src/web/files/unit src/web/files/status` → FAIL.
- [ ] **Step 3: Implement** the signatures and rules above.
- [ ] **Step 4: Run.** PASS. `pnpm flake-check src/web/files/markable.property.test.tsx --runs 3`.
- [ ] **Step 5: Commit.** `git commit --only -- src/web/files/layoutRuns.ts src/web/files/layoutRuns.test.ts src/web/files/ClusterDivider.tsx src/web/files/DiffBody.tsx src/web/files/FileDiff.tsx src/web/files/unit.ts src/web/files/status.tsx src/web/files/DiffBody.test.tsx src/web/files/markable.property.test.tsx test/markable.ts test/markable-harness.tsx -m "Draw cluster layouts: a box per layout cluster, dividers, counts (CAR-240)"`

### Task 12: Scissors, join and reset in the page

**Files:**
- Modify: `src/web/files/SelectionBar.tsx:391` (a scissors action), `src/web/files/ClusterDivider.tsx` (join), `src/web/files/FileDiff.tsx` (file header reset; the header actions near `:1360-1400`), `src/web/files/DiffBody.tsx` (since view: a divider with join between pieces whose `layout` ids differ and are adjacent layout clusters), `src/web/files/useLayoutEdit.ts` (new).
- Test: `src/web/files/useLayoutEdit.test.tsx`, `src/web/files/SelectionBar.test.tsx` (or `selectionActions.test.ts`), `src/web/files/FileDiff.test.tsx`.

**Interfaces:**
- Consumes: `advanced` (Task 10), `postLayout` (Task 7), `orderedRows` (Task 1), `ClusterDivider` (Task 11).
- Produces:
  ```ts
  // useLayoutEdit.ts
  export function useLayoutEdit(revision: string, path: string): {
    run(edit: LayoutEdit): Promise<void>;  // sets the review query's data from the answer; a 409 stale reloads (reloadStale)
    pending: LayoutEdit["op"] | null;
  };
  /** The picked or selected span's first and last changed rows in canonical order; null without one. */
  export function splitRows(file: FileView, lines: readonly { side: DiffSide; line: number; base?: number | null }[], since: boolean): { from: LayoutRow; to: LayoutRow } | null;
  ```
- UI rules:
  - The controls show only when `advanced.use()`, the view is writable (not an earlier patch set, `headSure`), and the file has line clusters.
  - The scissors is an icon button with the accessible name and tooltip "Split cluster".
  - The join button on a divider has the accessible name and tooltip "Merge clusters", and sends `merge` with the two ids.
  - The reset button in the file header shows only for a custom layout. Its accessible name and tooltip are "Reset clusters", and it sends `reset`.
  - All three are ≥ 40×40 on `pointer-coarse`. While pending, each swaps its icon for `Spinner` (`src/web/Spinner.tsx`) in place, with `aria-busy`, and is disabled. On a refusal, the toast reads the server's reason (`RefusedWrites.tsx`).
  - In the since view, `splitRows` maps a removed line by `base` and skips lines with `base === null` (Question 7).

- [ ] **Step 1: Write the failing tests.**
  - useLayoutEdit: `"split posts from/to and swaps in the answer"`, `"pending shows until the answer (held fetch), then the new clusters"`, `"409 stale reloads the review"`.
  - splitRows: `"picks out of order give canonical first and last"`, `"context lines ignored"`, `"since view maps removed lines by base, skips base null"`, `"nothing changed picked → null"`.
  - SelectionBar: `"scissors only with Advanced on"`, `"not on an earlier patch set"`.
  - FileDiff: `"reset only for a custom layout with Advanced on"`.
  - ClusterDivider: `"join only with Advanced on; same divider for default and custom boundaries"` (equal markup apart from ids).
  - A loading test via `expectLoadingThen` (`test/loading.ts`): the held fetch shows the spinner in the button's slot and the old clusters, never an empty diff.
- [ ] **Step 2: Run.** `pnpm test src/web/files/useLayoutEdit src/web/files/SelectionBar src/web/files/FileDiff src/web/files/ClusterDivider` → FAIL.
- [ ] **Step 3: Implement** the signatures and rules above.
- [ ] **Step 4: Run.** PASS.
- [ ] **Step 5: Commit.** `git commit --only -- src/web/files/useLayoutEdit.ts src/web/files/useLayoutEdit.test.tsx src/web/files/SelectionBar.tsx src/web/files/ClusterDivider.tsx src/web/files/FileDiff.tsx src/web/files/DiffBody.tsx src/web/files/*.test.tsx -m "Split, merge and reset clusters in the page, behind Advanced (CAR-240)"`

### Task 13: End-to-end, including forged layouts and the phone

**Files:**
- Create: `e2e/cluster-layout.spec.ts`.
- Modify: `scripts/verify-fast.mjs:59` (`E2E_MAP`: `src/shared/layout*.ts`, `src/shared/displayOrder.ts`, `src/web/files/{layoutRuns,useLayoutEdit,ClusterDivider}*`, `e2e/cluster-layout.spec.ts` → `["cluster-layout", "markable", "mobile"]`).

**Interfaces:**
- Consumes: the `e2e/fixtures.ts` harness (`expectLoadingThen`, `installClock`), the forged-commit pattern of `e2e/home.spec.ts:295-325` (`commit-tree` + `update-ref` on the progress ref), and `callTool` (`e2e/agent-join.spec.ts:69`).

- [ ] **Step 1: Write the tests** (each with its own repo and PR, `p.number`).
  - `"Advanced on: pick lines 14–16, Split cluster → three boxes; ticking the middle marks only 14–16"`. Assert the boxes' count, then the line count "3 of N" in the header.
  - `"join on a divider merges; joining where the split was removes the cut (one box again)"`.
  - `"reset in the header returns to the default layout; marks stay"`.
  - `"Advanced off: no scissors, join or reset, but a stored custom layout still shows"`.
  - `"forged cluster-layout events can't hide a line"` (`test.use({ crbServer: "own" })`). Append a commit to the progress ref with `cluster-layout` events: 2,001 entries, rows of unchanged lines, another file's rows, `state: "reviewed"`, `by: "auto"`, and one valid split. Reload. Every changed line's row is visible, the header says 0 reviewed, and `lines.total` equals git's. The valid split's two boxes show only when its event is the one well-formed one.
  - `"an agent split shows on the page without a reload"`: attach, call `split` over MCP, advance the agent-status poll with `installClock`/`fastForward`, see the new box, and confirm `p.ghLog()` shows no gh write.
  - `"a second push carries the split where the lines survive"`: PS1 split, push moving lines above the cut, open PS2 → split present at the moved line.
  - `"since view: a piece crossing a cut shows as two boxes"`.
  - Phone (project `phone`): `"scissors and join are 40px targets; the divider doesn't widen the page"`. Assert bounding boxes ≥ 40 and `document.documentElement.scrollWidth <= innerWidth`.
- [ ] **Step 2: Run.** `pnpm test:e2e e2e/cluster-layout.spec.ts` (desktop and phone) → PASS. `pnpm flake-check e2e/cluster-layout.spec.ts --runs 3` for the poll and carry tests.
- [ ] **Step 3: Run `pnpm verify:fast`** → PASS.
- [ ] **Step 4: Commit.** `git commit --only -- e2e/cluster-layout.spec.ts scripts/verify-fast.mjs -m "e2e: split, merge, reset, carry, forged layouts, phone (CAR-240)"`

### Task 14: Docs and gallery

**Files:**
- Modify: `docs/review-data-storage.md`: "Events" `:301` (the two events and their write rules), "Writing" `:397` (one event per edit, no write when unchanged), a new section "Cluster layouts" after "Line marks" `:455` (model, fold order: latest by (ts, id) wins across `layout-carried` and `cluster-layout`, the carry rule, the run marker), and "Measurements" `:1740` (Task 5's figure plus a measured 10-file review: total bytes of its layout events before and after zlib, as the section measures others).
  - `docs/product-rules.md`: a new section after "Every visible cluster is individually markable" `:388` with the invariant verbatim from the spec, the Advanced setting, and "dividers look the same whoever made them".
  - `docs/faq.md`: "Why does a review's cluster count differ from the hunk count?"
- Gallery (Gilthans/carbonless-gallery): case `long-hunk-split`, a 60-line hunk doing three things (worth splitting); case `layout-carry`, two pushes where the second moves lines around a cut. Each gets `base/<case>` and `case/<case>` branches, a PR describing what to look at, and a README row.

- [ ] **Step 1:** Write the docs. Run `pnpm verify:fast` (lint covers Markdown links where configured).
- [ ] **Step 2:** Push the gallery branches, open the two PRs, add the README rows, and check both open in a branch instance.
- [ ] **Step 3: Commit.** `git commit --only -- docs/review-data-storage.md docs/product-rules.md docs/faq.md -m "docs: cluster layouts (CAR-240)"`
- [ ] **Step 4:** Draft the release note for the report: `Release note (new): Split and merge clusters (Settings → Advanced, or ask your agent)`. Add a comment on CAR-36 that one-group-per-line agrees with this layer (spec, "Docs and gallery").

---

## Self-review notes

- Spec coverage. Goals: split/merge (T3, T7, T12), Advanced (T10), MCP (T9), everywhere clusters show (T4, T6, T9, T11), carry (T8), invariant tests (T2, T4, T6, T11, T13). Storage, write rules and measurements (T5, T14). Unstarted head start and preview (T7, T8). Since view (T9, T12). Phone (T13). Docs and gallery (T14). Authorship as data, invisible (T7 `by`, T11 divider rule).
- Type names are consistent across tasks: `LayoutRow`, `OrderedRows`, `StoredLayout`, `LayoutCluster`, `LayoutView`, `LayoutEdit`, `EditResult`, `LayoutMap`, `layoutRev`.
- Proportion: the algorithms the tests don't pin (apply, edit, carry, display order) are spelled out. Everything else is signatures and test assertions.
