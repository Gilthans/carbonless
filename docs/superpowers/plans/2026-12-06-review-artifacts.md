# Review Artifacts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Anyone can attach files to any commit of a review; they diff like repo files, carry forward as "Possibly outdated", and live in their own Review Artifacts tab with their own progress bar.

**Architecture:** A new per-attacher ref `refs/crb/reviews/<id>/reviewers/<slug>/artifacts` holds `artifact-attached` / `artifact-removed` events in commit messages and the file blobs in the commit tree (copy `src/server/glossary/store.ts`, but with a tree-writing commit path). A pure resolver turns versions plus a snapshot into per-path before/after with a carry badge. The tab, marks and progress bar reuse the Files machinery by feeding it a synthetic snapshot of artifact files.

**Tech Stack:** TypeScript, Fastify, git CLI, React + TanStack Router/Query, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-04-review-artifacts-design.md` (CAR-438)

## Global Constraints

- Artifact refs are written only by their attacher; the tree is not empty (GitDB 6's allowed departure); the attached commit is pinned by a ref (GitDB 4).
- Nothing is ever written to the PR branch, the PR, or GitHub.
- Artifact lines count only in the Review Artifacts bar, never in Files Changed numbers.
- Marks carry with the changed-files logic ("Line marks": exact, rename, lines; source-text hash check).
- Carry means "a commit this review saw as head or base of an earlier snapshot", never git ancestry.
- No threads on artifact lines in v1: the tab says "no threads yet" where they would go (CAR-440).
- Reviewers without push access: versions read "not shared" until synced. Sync is not built yet, so every version is "not shared" in the UI until it is.
- Mobile at 360px, 40px targets, phone Playwright project; loading shows `Spinner`/`SkeletonBar` with `aria-busy`, never an empty-looking tab (principle 8).
- Untrusted: filenames, paths, media types, content. Escape at every sink; allow-list media types; tests that fail without each guard.
- Per-file and per-review size limits enforced at write and at read.

## Review Focus

- Path `../x`, leading `/` or `-`, control or bidi characters, or a 5000-character name: rejected at write, ignored at read.
- A force-push that drops the attached commit: the artifact still opens (pin ref keeps it).
- An SVG or HTML artifact with script: rendered inert (existing `SVG_CSP`, no HTML media type allowed).
- A hand-edited ref whose event names a missing blob or oversize file: ignored, coverage reads incomplete, never complete.
- Base moves after a rebase: base-side files read "Possibly outdated", nothing disappears.
- Same path attached twice to one commit by two people: both versions kept, the newest shown, attacher named.

---

### Task 1: Artifacts store (events, ref, tree-backed commits)

**Files:**
- Create: `src/server/artifacts/store.ts`, `src/server/artifacts/store.test.ts`, `src/shared/artifacts.ts` (limits, `isArtifactPath`, media-type allow-list)
- Modify: `src/server/review/events.ts` (add `ArtifactAttachedEvent`, `ArtifactRemovedEvent` to `CrbEvent`; `validateForWrite`; `parseEventLines`), `src/server/review/refStore.ts` (add `commitWithTree`)

**Interfaces:**
- Produces: `artifactsRef(reviewId: string, slug: string): string`; `class ArtifactStore(store: RefStore, reviewId, slug)` with `attach(input: { commit: string; side: "base" | "head"; path: string; content: Uint8Array; mediaType: string }): Promise<ArtifactVersion>`, `remove(versionId: string): Promise<void>`, `read(): Promise<ArtifactVersion[]>`; `type ArtifactVersion = { id: string; attacher: string; commit: string; side: "base"|"head"; path: string; blob: string; mediaType: string; size: number; at: string; shared: boolean }`; `RefStore.commitWithTree(parent, summary, events, author, files: Map<string, Uint8Array>)`.

- [ ] **Step 1: Write failing tests** in `store.test.ts` on `createBareRepo()`: `attaches and reads a version`; `re-attach adds a version, keeps the old`; `rejects "../x", "/x", "-x", control and bidi characters`; `rejects a file over the per-file limit`; `read ignores an event whose blob is missing or oversize`; `remove is a new event and the version stays in history`.
- [ ] **Step 2: Run** `pnpm test src/server/artifacts/store.test.ts`; expect FAIL (module missing).
- [ ] **Step 3: Implement** `commitWithTree` (blobs via `writeBlob`, tree via `git mktree`, then `commit-tree` like `commitMessage`), the two event types and their write/read validation, and `ArtifactStore` using `RefStore.appendBuilt`. Blob path in the tree is `<version-id>/<path>` so unchanged blobs dedupe. Limits in `src/shared/artifacts.ts` are the builder's call: choose and record them with the measured size in Task 7.
- [ ] **Step 4: Run** the same test; expect PASS. Run `pnpm verify:fast`.
- [ ] **Step 5: Commit** `feat: artifact store (CAR-438)`.

### Task 2: Pins and compaction

**Files:**
- Modify: `src/server/artifacts/store.ts` (pin write), `src/server/review/compact.ts:24-26` (allow `artifacts`; keep tree blobs when rewriting), `src/server/review/compact.test.ts`

**Interfaces:**
- Consumes: Task 1 `ArtifactStore`, `commitWithTree`.
- Produces: `artifactPinRef(reviewId, slug, commit): string` = `refs/crb/reviews/<id>/reviewers/<slug>/artifact-pins/<commit>`, written in the same `transaction` as the attach.

- [ ] **Step 1: Write failing tests**: `attach pins the commit; a ref-less commit survives gc after the branch is force-pushed away`; `compaction keeps every blob and every version of an artifacts ref`.
- [ ] **Step 2: Run** them; expect FAIL.
- [ ] **Step 3: Implement** the pin in the attach `transaction`, and make compaction carry the tree (current compaction uses the empty tree and would drop blobs).
- [ ] **Step 4: Run** tests; expect PASS. **Step 5: Commit.**

### Task 3: Resolver (carry rule)

**Files:**
- Create: `src/server/artifacts/resolve.ts`, `src/server/artifacts/resolve.test.ts`

**Interfaces:**
- Consumes: `ArtifactVersion[]`; the review's earlier snapshots as `{ base: string; head: string }[]` (oldest first) plus the current `{ base, head }`.
- Produces: `resolveArtifacts(versions, earlier, current): ArtifactRow[]` with `ArtifactRow = { path: string; before: Shown | null; after: Shown | null }` and `Shown = { version: ArtifactVersion; outdated: { fromCommit: string; patchset: number } | null; versions: ArtifactVersion[] }`.

- [ ] **Step 1: Write failing tests**: `exact commit wins`; `falls back to newest earlier head, outdated true`; `base side falls back to earlier base`; `ancestry is ignored: an ancestor commit not seen as head or base is not carried`; `path only on a carried side still appears`; `one side only reads as added or removed`; `attaching to the current commit clears outdated`.
- [ ] **Step 2: Run**; expect FAIL. **Step 3: Implement** as a pure function. **Step 4: Run**; expect PASS. **Step 5: Commit.**

### Task 4: Synthetic snapshot, marks and progress for artifact lines

**Riskiest task: start with a spike and report before building on it.**

**Files:**
- Create: `src/server/artifacts/snapshot.ts`, `src/server/artifacts/snapshot.test.ts`
- Modify (likely): `src/server/session.ts`, `src/server/review/reviews.ts`, `src/server/review/coverage.ts`

**Interfaces:**
- Consumes: Task 3 `ArtifactRow[]`; `buildSnapshot`-style `Snapshot`/`FileSummary` from `src/server/diff/snapshot.ts`.
- Produces: `artifactSnapshot(rows: ArtifactRow[], read: (blob: string) => Promise<Uint8Array>): Promise<Snapshot>` where `snapshotId` is derived from the shown version ids; `Session.artifacts(): Promise<ArtifactsView>`; `Session.setArtifactStates(revision: string, changes: StateChange[])`.

- [ ] **Step 1 (spike, report back before continuing):** read `reviews.recordStates`, `lineWrite`, `fold.ts`, `carriesOf`/`lineCarriesOf`. Decide how marks for a snapshot that is not the PR's are stored: reuse `line-marks` and `marks-carried` events in the reviewer's progress ref under the synthetic snapshot id, or a parallel pair of events. The spec requires the changed-files carry rules; the answer must keep `patchset-started` numbering and the coverage fold unchanged for Files. Write the decision and the files touched into this task.
- [ ] **Step 2: Write failing tests**: `artifact lines start unreviewed`; `marking an artifact line leaves Files progress unchanged`; `marks carry to a new version when the source lines are identical`; `a changed line does not carry`; `invalid or missing blob leaves lines unreviewed`; `a hand-written mark for an invented artifact path is ignored`.
- [ ] **Step 3: Implement** to the Step 1 decision. **Step 4:** tests pass, `pnpm verify:fast`, add an `E2E_MAP` entry in `scripts/verify-fast.mjs`. **Step 5: Commit.**

### Task 5: Routes and session wiring

**Files:**
- Modify: `src/server/session.ts` (construct `ArtifactStore` like `GlossaryStore`, viewer only, not as-of), `src/server/app.ts` (routes), `src/shared/server.ts` or `src/shared/types.ts` (response types)
- Test: `src/server/artifacts/routes.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3, 4.
- Produces, under the `review` scope: `GET /artifacts` (rows, progress, attacher, `shared: false`), `GET /artifacts/:index/blob?side=&version=` (image media types served with `SVG_CSP` and `IMMUTABLE`, others as text escaped by the client), `POST /artifacts` (multipart: `side`, `path`, optional `commit`; default current head or base), `POST /artifacts/states`.

- [ ] **Step 1: Write failing route tests**: `lists rows with a carry badge after a push`; `upload attaches as the viewer`; `blob of a non-allow-listed media type is 415`; `SVG is served with SVG_CSP`; `as-of and non-viewer sessions cannot write (404 no-artifacts)`.
- [ ] **Step 2–5:** run FAIL, implement, run PASS, commit.

### Task 6: Review Artifacts tab

**Files:**
- Create: `src/web/artifacts/ArtifactsPage.tsx`, `ArtifactRow.tsx`, `UploadButton.tsx`, `src/web/artifacts/*.test.tsx`
- Modify: `src/web/router.tsx` (`artifactsRoute` "/artifacts", beside `filesRoute` :171; add to children :193), `src/web/pages.tsx` (lazy page and `KeptPages` map), `src/web/App.tsx` (~:646-690 nav link), `src/web/api.ts`

**Interfaces:**
- Consumes: Task 5 routes; `ProgressBar` (`src/web/files/ProgressBar.tsx`), renderers from `src/web/files/renderers/` (image compare, markdown, text), `Spinner`/`SkeletonBar`, `RelativeTime`.

- [ ] **Step 1: Write failing component tests**: `shows a skeleton and no "0 artifacts" while loading`; `renders before | after per path`; `shows "Possibly outdated" with the origin patch set`; `version picker diffs any two versions`; `shows "no threads yet"`; `progress bar counts artifact lines only`; `unshared versions read "not shared"`.
- [ ] **Step 2–5:** FAIL, implement (icon-first, tooltips, accessible names, `aria-busy`), PASS, commit.

### Task 7: Agent tools, docs, e2e

**Files:**
- Modify: `src/server/mcp/server.ts` (register `artifact` to attach: `path`, `side`, `commit?`, `content`; and `artifacts` to list; add `ToolError` codes), `src/shared/agent.ts` (instruction text), `docs/review-data-storage.md` (Ref layout :103, new "Artifacts ref" section with measured per-review size, Sync allow-list, Compaction), `docs/gitdb-design-principles.md` (note the principle 6 departure), `docs/faq.md`, `scripts/verify-fast.mjs` (`E2E_MAP`)
- Create: `e2e/artifacts.spec.ts`, `src/server/mcp/artifacts.test.ts`

- [ ] **Step 1: Write failing tests**: MCP `artifact attaches as ai with the agent identity and the viewer's slug`; `artifacts lists versions`; e2e `attach before and after, see the diff, mark lines, own progress bar, Files progress unchanged`; e2e `push, base and head badge Possibly outdated, re-attach clears it`; e2e `force-push, artifact still opens`; e2e on the phone project at 360px with no horizontal scroll.
- [ ] **Step 2–4:** FAIL, implement, PASS; run `pnpm flake-check e2e/artifacts.spec.ts`.
- [ ] **Step 5:** Measure per-review storage after `git gc` (record in docs). Gallery PRs (own `base/` and `case/` branches, README row) for: carried artifact after a push, rebase moving the base, same path by two attachers. Release note in the PR: `Release note (new): Review artifacts. Attach screenshots, metrics and reports to any commit, in their own tab.` Commit.

## Self-review

Spec coverage: attach/anyone/versions (1, 5, 7), pins (2), carry (3), own progress and marks carry (4), tab and "no threads yet" (6), agent and upload (6, 7), never merged (constraints, 5), size and sanitization (1, 5), storage doc and measurement (7). Not planned by spec: CAR-439, CAR-440. Known open item: Task 4's storage decision, to be settled in its spike.

### Task 8: Since view for artifacts (added after Task 4's review; spec goal 5, principle 9)

**Files:** Modify `src/server/artifacts/snapshot.ts`, `src/server/artifacts/marks.ts` (accept a since mark), `src/server/session.ts`, `src/server/app.ts` (`GET /artifacts?since=<patchset>`), `src/web/artifacts/ArtifactsPage.tsx`; tests alongside, `e2e/artifacts.spec.ts`.

**Interfaces:** Consumes Tasks 3-6. Produces the since view of the tab: per path, the old head's shown version against the new head's, marks stored and carried like Task 4's, with the same "Possibly outdated" badge and unplaced group.

- [ ] Write failing tests: since view diffs old-head artifacts against new-head artifacts; a path unchanged between them reads as unchanged; marks in the since view are kept apart from the full view's (as Files' `since-lines-state`); the tab's since toggle shows the same controls as Files.
- [ ] Implement, run the tests green, `pnpm lint`, `pnpm typecheck`; commit.
