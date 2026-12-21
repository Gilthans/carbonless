# Triage Overview, step 1: Overview and Details — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Today's Overview moves, unchanged, into a new **Details** tab; a new **Overview** tab shows the PR's header, a status row and a **Quick Review** button; `/r/<id>` lands on the Overview until the reviewer picks Quick Review, then on Files changed. No AI yet.

**Architecture:** A new private per-reviewer ref, `triage`, holds one event type in this step (`triage-path`, human), written by a `TriageStore` modelled on `ChaptersStore`. The server answers `GET /api/r/<id>/triage` (the landing and the last path) and `POST /api/r/<id>/triage/path`. On the page, the review's index route becomes a landing redirect, `/r/<id>/overview` is the new page (`src/web/triage/`), `/r/<id>/details` is today's `OverviewPage`, kept as it is.

**Tech Stack:** Fastify + git CLI (`src/server`), React + TanStack Router/Query + Tailwind (`src/web`), Vitest, Playwright (desktop + phone).

**Spec:** `docs/superpowers/specs/2026-12-20-triage-overview-design.md` (CAR-604; this plan is its "Steps" item 1). Mockups: `docs/superpowers/specs/2026-12-20-triage-overview-mockups.html` (frame 1's header, status row and buttons; frame 4 for the phone).

The later steps get plans of their own once this one merges: 2 the analysis (store, MCP tools, guide, page, editing, suggestions), 3 Send Back / Prepare / Snooze, 4 Home and automatic analysis, 5 after a push.

## Global Constraints

- Branch `car-604-triage-step1` from `car-604-triage-overview` (which holds the spec, mockups and this plan, so they merge with step 1). The PR title names CAR-604 and the body says `Part of CAR-604` (step 1 of 5).
- CLAUDE.md principles apply. Most relevant here: 5 (works at 360px, no horizontal page scroll, tap targets ≥ 40px), 6 (icons with a tooltip and an accessible name, colours from tokens only), 8 (loading never looks empty: `Spinner`/`SkeletonBar`, `aria-busy`, tested with `expectLoadingThen`), 3 (the ref follows `docs/gitdb-design-principles.md` as the chapters ref does).
- The `triage` ref is never pushed or fetched: it must not appear on sync's push or fetch lists.
- Addresses: `/r/<id>` (landing), `/r/<id>/overview`, `/r/<id>/details`, `/r/<id>/files`, `/r/<id>/verdict`. Thread links: `/r/<id>/details?thread=…`.
- Tab labels: desktop `Overview · Details · Files changed · Final Verdict`; phone `Overview`, then Details as an info icon (accessible name and tooltip "Details"), then today's short `Files` and `Verdict`.
- Quick Review's second line is the size, `14 files +612 −95` style (files count, `+additions`, `−deletions`, U+2212 minus).
- Tests never call real `gh`; e2e uses the fake gh; checks with `pnpm verify:fast` and targeted specs, never `pnpm verify`. Before calling the PR ready: `pnpm flake-check --changed origin/master --runs 10`.
- Release note: `Release note (new): The Overview tab is the start of a new triage page; everything it showed is now on Details.` (draft; the owner edits it.)

## Review Focus

1. **Old thread links** (`/r/<id>?thread=…&conversation=…&message=…`, from agent conversations, Final Verdict rows, bookmarks) must still bring the thread card into view, now on Details, never be swallowed by the landing redirect. Pinned in Task 3.
2. **A failed or slow landing read** must not leave a blank page or a spinner forever: pending shows the page spinner, an error lands on the Overview (which shows its own state). Pinned in Task 3.
3. **As-of and `--viewer` reviews** have no triage store: the landing is Details, Quick Review navigates without recording, and nothing is written. Pinned in Tasks 2 and 4.
4. **Browser Back after the landing** must not bounce: the redirect replaces the history entry, so Back leaves the review. Pinned in Task 3.
5. **A triage event forged into another ref** (or another ref's event into `triage`) is ignored by both folds and is never "activity" (Home's last-acted doesn't move when the reviewer picks Quick Review). Pinned in Task 1.

---

### Task 1: Triage events and store

**Files:**
- Create: `src/shared/triage.ts`, `src/server/triage/store.ts`, `src/server/triage/fold.ts`
- Modify: `src/server/review/events.ts` (event type, parse, write rule, `isActivity`), `src/server/review/fold.ts:485` and `src/server/glossary/books.ts:114` (drop triage events as they drop chapters events)
- Test: `src/server/review/events.triage.test.ts`, `src/server/triage/store.test.ts`, `src/server/triage/fold.test.ts`

**Interfaces:**
- Produces (`src/shared/triage.ts`):
  - `type Path = "send-back" | "prepare" | "quick"`
  - `type Landing = "overview" | "files" | "details"`
  - `interface TriageView { landing: Landing; path: { path: Path; head: string; at: string } | null }`
- Produces (`src/server/review/events.ts`):
  - `interface TriagePathEvent { v; type: "triage-path"; id; ts; by: "human"; head: string; path: Path }` (base fields as the other events)
  - `type TriageEvent = TriagePathEvent` (step 2 adds `triage-set`, `triage-edit`, `triage-suggestion`)
  - `isTriageEvent(e: CrbEvent): e is TriageEvent`
- Produces (`src/server/triage/store.ts`): `triageRef(reviewId, slug): string` = `refs/crb/reviews/${reviewId}/reviewers/${slug}/triage`; `class TriageStore` with the same surface as `ChaptersStore` (`events()`, `read()`, `revision()`, `append(build)`), refusing non-triage events.
- Produces (`src/server/triage/fold.ts`): `foldTriage(events: CrbEvent[]): TriageView` with `landing` = `"files"` when the latest `triage-path` is `quick` or `prepare`, else `"overview"`, whatever its head (owner decision 22: a new push after Quick still opens Files changed). Order by `(ts, id)`, then JSON text, the first of each id kept.

- [ ] **Step 1: Write the failing tests**

`events.triage.test.ts`, modelled on `events.chapters.test.ts`:
- `"a triage-path round-trips unchanged"`: `parseEvent` of a valid event (a 40-hex head, and again with a 64-hex one; path `"quick"`) deep-equals the input.
- `"dropped on read: by ai, an unknown path, a head that isn't an OID, a mark key, a ts past 2^47"`: each parses to `null` (the spec's Storage, "Write rules"); `validateForWrite` refuses the same.
- `"refused on write when not by a human"`: the write check throws `/must be written by a human/`.
- `"is no activity"`: `isActivity(triagePath)` is `false`.

`store.test.ts` (a temp repo as `store.test.ts` for chapters does):
- `"no ref before the first write"`: `revision()` is `""`, `events()` is `[]`.
- `"appends a triage-path and reads it back"`.
- `"refuses a chapters event"`: `append` of a `chapters-set` rejects with `/Refusing to write a chapters-set event to the triage ref/`.
- `"rejects a review id that isn't a lowercase ULID"`.

`fold.test.ts`:
- `"no path: lands on the overview"` → `{ landing: "overview", path: null }`.
- `"quick, then prepare: lands on files"`; `"send-back last: lands on the overview"`.
- `"quick on one head, the review now at another: still lands on files"` (owner decision 22).
- `"any read order folds the same"`: two events with one `ts` fold by id, and a duplicate id keeps the first.
- `"ignores events of other refs' types"`: a `chapters-set` and a `line-marks` mixed in change nothing.

Also add to the progress fold's tests (`src/server/review/fold.test.ts`) `"drops triage events before comparing ids"`, mirroring the chapters case.

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm test src/server/review/events.triage.test.ts src/server/triage src/server/review/fold.test.ts`
Expected: FAIL (modules and types missing).

- [ ] **Step 3: Implement**

Add the event to the `CrbEvent` union, the type set, `parseEvent`'s switch and the write check (human only) in `events.ts`; `isActivity` returns false for triage events. Copy `ChaptersStore` to `TriageStore` (rename, `isTriageEvent`). `foldTriage` reads only `isTriageEvent` events, ordered by `(ts, id)`. Add `!isTriageEvent(e)` beside each existing `!isChaptersEvent(e)` filter in `review/fold.ts` and `glossary/books.ts`.

- [ ] **Step 4: Run them and see them pass**

Run: the command of Step 2. Expected: PASS.

- [ ] **Step 5: Docs and commit**

Add a "Triage ref" section to `docs/review-data-storage.md` after "Chapters ref", taken from the spec's "Storage" section, with the parts step 1 builds: the ref and why it is its own, when there is none, the folds never meeting, the events table with `triage-path` only (no `post` yet), the write rules that apply to it, and the landing. Say that step 2 adds the analysis events. Add the ref to the layout list near line 112, and `triage` to the lists in "Compaction" and "Sync with the remote". Add `triage` to `EVENT_REF` in `src/server/review/compact.ts`, with a test in its test file that a triage ref of a closed PR is compacted.

```bash
git commit --only -m "Triage ref: the reviewer's chosen path (CAR-604)" -- src/shared/triage.ts src/server/triage src/server/review/events.ts src/server/review/events.triage.test.ts src/server/review/fold.ts src/server/review/fold.test.ts src/server/glossary/books.ts docs/review-data-storage.md
```

---

### Task 2: Session and routes

**Files:**
- Modify: `src/server/session.ts` (a `triage` store beside `#chapters`, null when `writes() !== "on"`), `src/server/app.ts` (two routes beside `/glossary`), `src/web/api.ts` (query + mutation)
- Test: `src/server/app.test.ts` (or a new `src/server/triage/routes.test.ts` if app.test.ts's setup is reusable there)

**Interfaces:**
- Consumes: `TriageStore`, `foldTriage`, `TriageView`, `Path` (Task 1).
- Produces (server): `GET /api/r/:id/triage` → `TriageView`; as of a cutoff or as `--viewer` → `{ landing: "details", path: null }`. `POST /api/r/:id/triage/path` with `{ head: string; path: Path }` → 204; 400 on a bad body (head not an OID, unknown path); 409 when the review has no triage store (as-of, viewer, an earlier review), when the session is pinned to another head, or when `head` isn't the review's head (the answer names it).
- Produces (web, `src/web/api.ts`): `triageQuery` (`queryOptions`, key `["triage"]` under the bound review, as `overviewQuery` is) and `recordPath(body: { head: string; path: Path }): Promise<void>`, which also sets `triageQuery`'s data so a later landing reads it without a refetch.

- [ ] **Step 1: Write the failing tests**
  - `"GET /triage of a new review lands on the overview"` → `{ landing: "overview", path: null }`.
  - `"POST quick, then GET lands on files"`.
  - `"POST refuses a short head and an unknown path"` → 400 each.
  - `"as of a cutoff: lands on details, and POST is 409"`.
- [ ] **Step 2: Run** `pnpm test src/server/app.test.ts -t triage` — FAIL.
- [ ] **Step 3: Implement** the session getter `triage: TriageStore | null` and the two routes (parse the body with the same small-parser style as `parseGlossaryDefine`), then `triageQuery` / `recordPath` in `api.ts`.
- [ ] **Step 4: Run** the same — PASS.
- [ ] **Step 5: Commit** `Triage: read the landing, record a path (CAR-604)`.

---

### Task 3: Addresses, landing and tabs

**Files:**
- Modify: `src/web/router.tsx` (index route → landing; new `overview` and `details` routes), `src/web/pages.tsx` (`PAGES` and `forgetters`: `/r/$id/overview` → new page, `/r/$id/details` → `OverviewPage`), `src/web/App.tsx:700-750` (tabs), `src/web/agent/conversationLinks.ts:54,78`, `src/web/overview/OverviewPage.tsx:289-295` (the param clean-up navigates to `/r/$id/details`), `src/web/verdict/VerdictPage.tsx:114`, `src/web/files/PresetStamp.tsx:37` (each: if it links to a thread card, point it at `/r/$id/details`; if it means "the review", leave `/r/$id`)
- Create: `src/web/triage/Landing.tsx`
- Test: `src/web/triage/Landing.test.tsx` (with `test/in-router.tsx`), `e2e/triage-overview.spec.ts` (new; the landing part)

**Interfaces:**
- Consumes: `triageQuery`, `TriageView`, `Landing` (Task 2), `parseOverviewSearch` (`src/web/overview/threadLink.ts`).
- Produces: route ids `"/r/$id/overview"` and `"/r/$id/details"` (the `PageId` union in `pages.tsx`); `data-page="/overview"` and `"/details"` on the kept pages; `function Landing(): ReactNode` for the index route.

- [ ] **Step 1: Write the failing tests**

`Landing.test.tsx`:
- `"a thread link goes to details with its params"`: at `/r/X?thread=T&conversation=C` (C a ULID) the router ends at `/r/X/details?thread=T&conversation=C`, replacing the entry (history length unchanged).
- `"lands where the triage read says"`: answers `overview`, `files`, `details` each end at that path.
- `"while the read is out: the page spinner, aria-busy"`, with the read held.
- `"a failed read lands on the overview"`.

`e2e/triage-overview.spec.ts` (desktop and phone):
- `"a new review lands on the Overview, and Back leaves the review"`.
- `"an old thread link opens the card on Details"`: go to `${s.url}&thread=<id>` and expect the card in view on `/details`.
- `"the tabs: Overview, Details, Files changed, Final Verdict"`: on the phone, Details is a button named "Details" with an icon, and the page has no horizontal scroll at 360px.

- [ ] **Step 2: Run** `pnpm test src/web/triage/Landing.test.tsx` and `pnpm test:e2e e2e/triage-overview.spec.ts` — FAIL.
- [ ] **Step 3: Implement**

The index route keeps `validateSearch: parseOverviewSearch` and renders `Landing`: with `thread` in the search it navigates (replace) to `/r/$id/details` with the search; else it reads `triageQuery` and navigates (replace) to `/r/$id/${landing}`; pending renders the same spinner as `PageLoading` in `pages.tsx` (export it); error navigates to `/r/$id/overview`. Tabs: the Overview tab links to `/r/$id/overview`; add the Details tab after it (`sm:` label "Details", phone the `info` icon from the app's icon set with `aria-label="Details"` and a `Tooltip`).

- [ ] **Step 4: Run** the same — PASS (the new page renders a placeholder until Task 4; the e2e checks only the address and tabs here).
- [ ] **Step 5: Commit** `Overview and Details tabs, landing on /r/<id> (CAR-604)`.

---

### Task 4: The new Overview page (header, status row, Quick Review)

**Files:**
- Create: `src/web/triage/TriagePage.tsx` (exported `TriagePage`, lazy-loaded in `pages.tsx` as the others), `src/web/triage/StatusRow.tsx`, `src/web/triage/QuickReview.tsx`, `src/web/triage/size.ts`
- Modify: `src/web/overview/OverviewPage.tsx` (move the header's title + meta out of `WhatItDoes` into an exported `PrHeader`, and the CI summary + `ConflictsChip` into exported pieces `StatusRow` can use; Details renders exactly what it did)
- Test: `src/web/triage/size.test.ts`, `src/web/triage/TriagePage.test.tsx`, `e2e/triage-overview.spec.ts` (extend)

**Interfaces:**
- Consumes: `overviewQuery` (`PrOverview`), `useThreads`, `useReviewView` (`data.files: FileSummary[]`), `recordPath` (Task 2), `MergeBlock`, `PresetBanner`.
- Produces: `prSize(files: readonly FileSummary[]): { files: number; additions: number; deletions: number }`; `sizeText(size): string` → `"14 files +612 −95"` (`"1 file"` singular, U+2212); `PrHeader({ pr }: { pr: PrOverview })`; `StatusRow` (state or draft badge, CI chip, conflicts chip, an unresolved-threads chip linking to `/r/$id/details` — `"2 unresolved"`, on a phone the icon and number — and the size chip); `QuickReview()`.

- [ ] **Step 1: Write the failing tests**

`size.test.ts`: `"sums files, additions and deletions"`; `"one file is singular"`; `"uses U+2212 for the minus"`.

`TriagePage.test.tsx`:
- `"shows the header, the status row and Quick Review with the size"`.
- `"while the PR is read: skeletons, never a 0 or an empty row"` (held answer; principle 8): no `0 files`, no `0 unresolved` before the answer.
- `"Quick Review records quick at the review's head, then opens Files changed"`.
- `"as of a cutoff: Quick Review opens Files changed and records nothing"`.

`e2e/triage-overview.spec.ts`:
- `"Quick Review lands on Files changed, and the review reopens there"` (go to `s.url` again → `/files`).
- `"the unresolved chip opens Details"`.
- each loading state held and released with `expectLoadingThen` (the PR read; the size).

- [ ] **Step 2: Run** `pnpm test src/web/triage` and the spec — FAIL.
- [ ] **Step 3: Implement**

Page order (mockup frame 1, minus the agent parts): `PresetBanner`, `MergeBlock page="overview"`, a card with `PrHeader` and `StatusRow`, then `QuickReview` as one large outlined button (`bolt` icon, "Quick Review", the size as its second line, `min-h-16`, full width on a phone). The size chip and Quick Review's line show a `SkeletonBar` until the review view and its files are in. `QuickReview` calls `recordPath({ head, path: "quick" })` when `triageQuery` is not the as-of/viewer answer (`landing !== "details"`), then navigates to `/r/$id/files`; a failed record still navigates and shows the existing error toast.

- [ ] **Step 4: Run** the same — PASS.
- [ ] **Step 5: Commit** `The new Overview: header, status row, Quick Review (CAR-604)`.

---

### Task 5: Move the existing e2e suite to Details

**Files:**
- Modify: every `e2e/*.spec.ts` that opens `s.url` (or `crb.url`) and then reads what used to be the Overview (What it does, Who's on it, Is it ready, the threads, the timeline, the "Review files" button); `e2e/keepalive.spec.ts:123` (`[data-page="/"]` → `"/details"`); any spec asserting `toHaveURL(/\/r\/<id>$/)` after a navigation that now lands elsewhere.

**Interfaces:** Consumes `reviewPage(url, "details")` (`e2e/fixtures.ts:126`).

- [ ] **Step 1:** `grep -rln "page.goto(s.url)\|page.goto(crb.url)" e2e` and, per spec, replace with `page.goto(reviewPage(s.url, "details"))` where the test then reads the Details content; leave specs that go straight to another tab by clicking it.
- [ ] **Step 2:** Run the changed specs: `pnpm test:e2e <changed specs> --project=chromium`, then with the phone project for the specs in `e2e/mobile.spec.ts`'s ground. Expected: PASS.
- [ ] **Step 3:** Push the branch and open the draft PR so CI runs the whole suite (the shards catch what the grep missed); fix from CI's logs.
- [ ] **Step 4: Commit** `e2e: today's Overview is Details (CAR-604)`.

---

## Ready

- `pnpm verify:fast`, then `pnpm flake-check --changed origin/master --runs 10`, counts in the report and the PR body.
- PR body: what changed, what to QA (a branch instance link: a new review lands on Overview; Quick Review; reopen lands on Files; an old thread link; the phone tabs), `Part of CAR-604`, the release note line.
- Move CAR-604 to Implementation when the branch is pushed.
