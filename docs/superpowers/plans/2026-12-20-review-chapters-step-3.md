# Review chapters, step 3: the since view (CAR-538) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Chapters work in the since view: the strip counts what is new in each chapter, a chapter's page shows that chapter's since units, and a chapter with nothing new or one the push emptied reads as such.

**Architecture:** Placement stays in the page and stays pure. The full diff's `SplitModel` places every since piece that has rows in the viewed snapshot (by `meet` of the piece's `owns` with each part's). A piece with no row there is placed by the rows its cluster had in the compared patch set, which the rereview answer now carries, looked up in that patch set's stored split. Everything a chapter's since page shows, counts and marks is derived from one function, so a forged split can move a unit between pages but never off all of them.

**Tech Stack:** as step 2 (React, TanStack Query, Vitest, Playwright; the rereview engine in `src/server/rereview`).

**Spec:** `docs/superpowers/specs/2026-12-14-review-chapters-design.md` ("After a push", "Since view and earlier patch sets"). Mockups: `docs/superpowers/specs/2026-12-14-review-chapters-since-mockup.html`. Code survey: the coordinator hands each brief the part it needs.

## Global Constraints

- Behind the Chapters switch (`crb.chapters`), off by default. With the switch off, nothing in the since view changes: every task's tests include one run with it off.
- Principle 2: every since unit is on exactly one page (a chapter's or Unplaced) and on All. A unit placed nowhere, twice, or in a chapter the viewed split doesn't have is Unplaced. Nothing here marks, hides or drops a line.
- Principle 8: the strip, the bar and a page that wait for the split, the compared split or the rereview answer show a skeleton, never 0, "nothing new" or "No lines".
- Principle 9: what step 2 gave a chapter's page (Find, links to a line, the outline, Next, the phone layout) works on its since page too, or the task says where the view says it can't.
- The owner's rule on bulk marks: a card's "mark all" marks only what that card shows.
- No text beyond the mockup's: "nothing new since PS*n*", "PS*n* removed its lines", "Read the whole chapter", "No lines".
- Checks: `pnpm verify:fast`, the task's specs, and by name `src/web/code/rawInvisibles.test.ts`, `src/web/code/caseCollisions.test.ts`, `src/web/telemetry/mailbox.test.ts`. The full suite is CI's.
- Release note: none (behind the Chapters switch until step 6).

## Calls made here (for the owner to overrule)

1. A taken-back change that sat in two chapters of the compared split shows whole in the first of them (reading order). Since-only pieces are never cut: their marks act on whole pieces today.
2. A since-only piece the engine keyed to a cluster of the viewed snapshot (removed lines beside a change that is still there) goes with that cluster's first part, not through the compared split.
3. A piece's `rest` (lines it shows that aren't its cluster's) goes with the part that holds the piece's first owned line.
4. A chapter id of the compared split that the viewed split lacks, or holds as a parent, is Unplaced.
5. "Emptied by the push" is told by the server (`emptied` on a chapter of the read), not guessed from "no rows": a chapter the agent left empty stays "nothing to read".
6. The four calls of the mockup: Next leads to the next chapter with something to read; a since page's card shows what is new in the chapter; an emptied chapter in the since strip is dimmed and struck, with its count until the removal is read; turning the since view on from a chapter's page stays on the chapter.

## Review Focus

1. A piece whose owned lines sit in two chapters, with a `rest`: both pages show their part, the rest shows once, the two parts' counts add up to the piece's.
2. A gone file (index past the snapshot's files) whose compared chapter still exists: it is on that chapter's page, not only on All.
3. The compared split is forged (rows no cluster has, a row in two chapters, an id the viewed split lacks): every unit still on exactly one page.
4. No interdiff (`interdiff: "unavailable"`): units are whole clusters, the pages are the full diff's parts, the counts are the since view's.
5. The answer arrives after the split (and the reverse), and the compared split fails: skeletons, then the result; on failure the taken-back pieces are Unplaced and the strip says the compared split couldn't be read, where its counts would be.

---

### Task 1: The server says what the page can't know

**Files:** Modify `src/shared/types.ts` (answer cluster), `src/server/rereview/engine.ts` (`ENGINE_VERSION`, gone clusters), `src/shared/chapters.ts` (`PageChapter`), `src/server/chapters/fold.ts`, `src/server/chapters/page.ts`, `src/server/chapters/review.ts`. Tests: `src/server/rereview/engine.test.ts`, `src/server/chapters/page.test.ts`, `src/server/app.chapters.test.ts`.

**Interfaces (produces):**
- On a `gone` cluster of `RereviewAnswer.files[i].clusters`: `was: { path: string; old: [number, number]; new: [number, number] }`, the cluster's rows in the compared patch set's own diff (half-open, that diff's numbers, its path there). On a since-only file-level piece's cluster: `old: [0, 1]`.
- `PageChapter.emptied?: true`: a leaf with no rows that had rows when the previous patch set ended. Also on `?head=` (the computed carry) and `?patchset=`.

- [ ] Failing tests: a push that deletes a whole cluster gives `was` with the compared diff's numbers (base moved: still the compared diff's own numbers); a renamed-since file gives the old path; a split whose chapter loses every row at the carry reads `emptied`; one the agent wrote empty doesn't; PS1 never does.
- [ ] Implement; bump `ENGINE_VERSION`; measure the answer's size on the methodology fixture before and after and put both in the report.
- [ ] `pnpm verify:fast`; commit.

### Task 2: The since placement, pure

**Files:** Create `src/web/chapters/sinceModel.ts`, `src/web/chapters/sinceModel.test.ts`.

**Interfaces:**
- Consumes: `SplitModel` (`partsOf`, `chapterOf`, `UNPLACED`), `SincePiece`, `sinceUnits`/`SinceUnit`, `sinceProgress`, `meet` (lineRanges), task 1's `was`.
- Produces:

```ts
export interface SincePart { chapter: string; index: number; path: string;
  /** Owning pieces cut to this chapter, as FilePart.pieces. */ pieces: PartPiece[];
  /** Whole since-only pieces here, and the `rest` of pieces this part carries: positions in the file's `pieces`. */ whole: number[];
  units: SinceUnit[] }
export interface SinceModel {
  partsOf(index: number): SincePart[];
  parts(chapter: string): SincePart[];           // reading order, gone files last
  progress(chapter: string, unit: "lines" | "files", ignoreWs: boolean): Progress;
  /** "new" has units; "none" has rows but nothing new; "emptied" per the read. */
  state(chapter: string): "new" | "none" | "emptied";
  chapterOfPiece(index: number, piece: number): string[];
}
export function sinceModel(model: SplitModel, answer: RereviewAnswer, view: ReviewView,
  compared: SplitPage | null): SinceModel
```

- [ ] Failing tests, each a fixture of a few lines: the five Review Focus cases; calls 1 to 4; a file-level piece; a conflicted file (all new); a whitespace-only unit leaves the counts with Ignore whitespace on; and a property test over generated splits and answers: every line of every piece is in exactly one part, and the chapters' progress totals equal `sinceProgress` of all units.
- [ ] Implement. No React, no fetch.
- [ ] CPU: `sinceModel` at 4x the input against four runs of the quarter (`test/cpu.ts`).
- [ ] Commit.

### Task 3: Reads and the strip

**Files:** Modify `src/web/chapters/useChapters.ts`, `api.ts`, `usePage.ts`, `Strip.tsx`, `names.ts`, `src/web/files/FilesPage.tsx`. Tests beside each; `e2e/chapters-since.spec.ts` (new).

- `useChapters` reads the viewed split in the since view too, and the compared one (`chaptersQuery({kind: "patchset", n: since})`) only when the answer has a gone cluster or a gone file. Its state gains `since?: SinceModel`.
- `usePage`: the since view opens on All; `chapter=` in the address is kept and shown (call 6, fourth).
- Strip in since mode, as the mockup's frames 2 to 4: the count is what is left to read of what is new; a chapter with new lines has no tick; "none" is dimmed with the tooltip "… · nothing new since PS*n*"; "emptied" is dimmed and struck with "… · PS*n* removed its lines · *k* to read", and on the full diff dimmed with "No lines". The "Chapters: full diff only" link goes.
- [ ] Failing unit tests for each state; a held answer and a held compared split show skeleton pills (`expectLoadingThen`); a failed compared split.
- [ ] e2e: after `p.moveHead`, the strip's counts per chapter; reading the new lines brings the tick back; phone project (layout).
- [ ] Commit.

### Task 4: A chapter's since page

**Files:** Modify `src/web/files/FileDiff.tsx`, `DiffBody.tsx`, `src/web/chapters/partRuns.ts`, `pageCards.ts`, `pageView.ts`, `FilesPage.tsx`. Tests beside each; `e2e/chapters-since.spec.ts`.

- `FileDiff`/`DiffBody` take a `SincePart` where they drop `part` today. A since piece is "here" by its part; lines of pieces elsewhere fold behind the step-2 chip that names their chapter. `partRuns` takes the line's row from a function (removed line: `baseNo`), never `oldNo`.
- Gone files have cards on their chapter's page (`GoneFile` with the part's pieces).
- On All: a file's header and each since unit carry the chapter's chip or "Unplaced".
- Marks: the card's box and "mark all" go through `sinceMarkRest` with the part's `pieces`, and `sinceMarkChanges` for each piece in `whole`; nothing outside the part is marked. `partFinishes` counts `whole`.
- The card (intro, checks) as on the full diff; the bar is `SinceModel.progress`.
- "none": the card, the line "nothing new since PS*n*" and the link "Read the whole chapter" (the full diff on this chapter). "emptied": the card and "PS*n* removed its lines"; in the since view its removed pieces are the page.
- [ ] Failing tests first: unit for runs and marks (a part's "mark all" leaves the other chapter's lines of the same piece unmarked; a mark on All shows on the page); e2e for the three page kinds, a piece in two chapters, a gone file.
- [ ] Commit.

### Task 5: What step 2 gave the page, on the since page

**Files:** Modify `FilesPage.tsx`, `src/web/files/find/findInPr.ts`, `landing.ts`, `src/web/chapters/pageView.ts`, the outline. Tests beside each; `e2e/chapters-since.spec.ts`, `e2e/chapters-find.spec.ts`.

- Next and arrival go by since units: Next leads to the next chapter with something to read, then Unplaced, then Final Verdict.
- Find on a since page ranks hits by their `SincePart`; a LEFT hit goes through `baseNo` before `cardFor`. "+N elsewhere" as in step 2.
- A link to a line lands on the since page's card that shows it, else All (step 2's rule); `pageCards`' and the landing's `hunksQuery` carry `from`.
- The outline's counts are the since parts'.
- An earlier patch set in its since view: its split as it ended, compared with the one before it; nothing can be changed (no write control exists until CAR-35: a test pins that the page offers none).
- [ ] Failing tests; implement; phone; commit.

### Task 6: The invariant, in the browser

**Files:** Modify `e2e/chapters-invariant.spec.ts`.

- [ ] One test, the forged cases one after another (as step 2's): the viewed split forged, the compared split forged, `was` pointing at rows no chapter has. After each: every since line of the fixture is on exactly one page and on All, and the bar never reads complete before every unit is marked.
- [ ] `pnpm flake-check --changed origin/master --runs 10`; the counts go in the report and the PR body.

## PRs

1. Tasks 1 and 2 (nothing shows). 2. Tasks 3 to 6. Each `Part of CAR-538`; the second closes it.

## After the tasks (the coordinator)

A whole-branch review; CI green; the branch instance; the owner's QA on a real PR with a push after its split (a small one and the large one of step 1); the ready report with the calls above. Then step 4's plan (CAR-539).
