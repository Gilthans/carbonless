# Review chapters, step 4: one click to ask (CAR-539) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The reviewer asks for a split, a new split or the placing of new lines with one button, moves a file to another chapter by hand, and removes a split.

**Architecture:** The three ask buttons only fill the review conversation's box: one helper opens the drawer and sets its draft, and the reviewer sends. The two hand changes are the first reviewer-authored chapters writes: two HTTP routes that call the functions the MCP tools already call (`ReviewChapters.place` and `.set`), with the author `{kind: "human"}`. The page reads the split again after each, as it does after an agent's write.

**Tech Stack:** as steps 2 and 3 (Fastify, React, TanStack Query, Vitest, Playwright).

**Spec:** `docs/superpowers/specs/2026-12-14-review-chapters-design.md` ("Asking the agent", "Unplaced", "Correcting a split by hand", "The strip", "Overview"). Mockups: `docs/superpowers/specs/2026-12-14-review-chapters-mockups.html`, sections 5, 6 and 9.

## Global Constraints

- Behind the Chapters switch (`crb.chapters`), off by default. With the switch off none of the buttons, the menu or the control shows: every task's tests include one run with it off.
- Principle 2: a hand change never marks, unmarks, hides or drops a line. After a move or a removal, All shows the same lines with the same marks, and the PR's progress is unchanged. A forged request body can at worst leave lines Unplaced.
- Principle 8: a button that waits for an answer shows the shared `Spinner` in place; a failed write shows an error, never the changed state.
- Principle 9: every control here is also on the since view. A move there moves the same rows as on the full diff: the file's rows of that page in the viewed patch set.
- No control where the review doesn't take the reviewer's chapters writes: an earlier patch set, an earlier review, as of a cutoff, viewing as someone else (`readOnly` in `FilesPage.tsx`, and no split is served in the last three).
- A button never sends: it fills the box. The reviewer's own unsent text stays, with the ask added after it (`withQuestion`, `src/web/agent/quickQuestions.ts`).
- Phone: every new control is at least 40 px, lists are bottom sheets, nothing adds height to the sticky bar.
- Text is the spec's: "Split into chapters", "Split again", "Place them", "Move to chapter", "Remove chapters", "Unplaced". Titles are plain text.
- Checks: `pnpm verify:fast`, the task's specs, and by name `src/web/code/rawInvisibles.test.ts`, `src/caseCollisions.test.ts`, `src/server/telemetry/mailbox.test.ts`. The full suite is CI's.
- Release note: none (behind the Chapters switch until step 6).

## Calls made here (for the owner to overrule)

1. **The asks' words.** "Split this PR into chapters." / "Split this PR into chapters again. This replaces the split and *n* corrections of mine." (without "and *n* corrections of mine" when there are none) / "Place the unplaced lines into chapters."
2. **What a move takes.** On a chapter's page: the file's lines that page holds. On Unplaced: the file's unplaced lines. On All: every line of the file. A file cut across chapters is moved part by part from each chapter's page.
3. **Where a move can go:** any chapter that holds lines (one without subchapters, the closed view included), and Unplaced. The chapter the lines are in is shown and can't be picked.
4. **Undo** is a toast for 10 seconds, as the glossary's. It puts every moved line back in the chapter it was in. It is stored as a second change, so a move and its undo count as two of "*n* corrections of mine".
5. **"Remove chapters" has no Undo.** The second click is the guard, as the design says. Putting a split back would mean storing it again under new chapter ids, which breaks open addresses.
6. **The spark's menu** holds "Split again" and "Remove chapters" only. The pencil and "New chapter…" are step 5's.
7. **On a head that is not a patch set yet** the three ask buttons show, and the first lasting action still starts the patch set: the agent's write is refused until then, and its refusal already says why. Starting the patch set when the ask is sent (the design's call 10) is not built here; see Task 2, step 6.

## Review Focus

1. A move request that names a file not in the diff, a chapter id the split lacks, a parent chapter, a stale `head`, or carries `state`/`lines`/`reviewed`: refused, nothing stored.
2. A move while the agent is writing (two writers on one store): both land or one is refused with the reason shown; no line is in two chapters.
3. Undo after the split changed underneath (the agent deleted the source chapter): the lines go to Unplaced, the toast says nothing false.
4. A move of the last lines out of the chapter whose page is open: the page stays, reads "No lines", and the foot's Next still works.
5. "Remove chapters" on a chapter's page: the address falls back to All with no "chapter is gone" hint, and a second tab on a chapter shows the hint.

---

### Task 1: The reviewer's two writes (server)

**Files:**
- Modify: `src/server/app.ts` (beside `GET /api/r/:id/chapters`, ~1179), `src/server/session.ts` or `src/server/mcp/host.ts` (where `sessionPlaceLines` / `sessionSetChapters` live: move the shared part so the routes call it too)
- Modify: `src/shared/chapters.ts` (the bodies' types)
- Test: `src/server/chapters/routes.test.ts` (new)

**Interfaces:**
- Consumes: `ReviewChapters.place(input: PlaceLinesInput, author)`, `ReviewChapters.set(input: SetChaptersInput, author)` (`src/server/chapters/review.ts`), `FileEntry` (`src/server/chapters/entries.ts`).
- Produces:
  - `POST /api/r/:id/chapters/place`, body `PlaceBody = { head: string; moves: { chapter: string | null; files: FileEntry[] }[] }`, answers `{ split }` as the GET does. Author `{kind: "human"}`.
  - `DELETE /api/r/:id/chapters`, body `RemoveBody = { head: string }`, answers `{ split: null }`. It is `set` with no chapters, no overview, no flow.
  - Errors keep the tools' meanings: 409 for a `head` that is not the review's or a newer patch set (`ChaptersBehindError`), 400 with the check's text for a refused entry.

- [ ] **Step 1: failing tests** in `routes.test.ts`, each against a review with a two-chapter split made through `set`:
  - a place of `{path, whole: true}` into the other chapter: the read shows the file's rows there, `by: "human"`, `corrections` is 1, and the review's marks and progress are byte-equal to before;
  - `chapter: null` puts the rows in Unplaced;
  - each refusal of Review Focus 1 stores nothing (the ref's tip is unchanged);
  - a body with extra keys (`state`, `lines`, `reviewed`) is refused by the schema;
  - DELETE removes the split (the GET answers no split), a second DELETE is 400, and All's files and marks are unchanged;
  - viewing as someone else and an earlier review: 404 or 409 as the GET's rules give, nothing stored;
  - a path with `..`, a NUL and a 5,000-character path: refused, never reaches git.
- [ ] **Step 2:** run them, see them fail (404 on the routes).
- [ ] **Step 3:** add the routes with strict body schemas (`additionalProperties: false`, the same limits as the tools: `CHAPTER_LIMITS`), calling the functions the tools call. A write on a head before its patch set behaves as the tool's does.
- [ ] **Step 4:** run the tests and `pnpm verify:fast`.
- [ ] **Step 5:** commit.

### Task 2: The ask buttons, the spark's menu, "Remove chapters"

**Files:**
- Create: `src/web/chapters/asks.ts` (the three texts and `askInConversation`), `src/web/chapters/SparkMenu.tsx`
- Modify: `src/web/agent/ReviewConversationDrawer.tsx` (export `DRAFT_KEY`), `src/web/chapters/HowToRead.tsx`, `src/web/chapters/Strip.tsx`, `src/web/chapters/ChapterCard.tsx`, `src/web/chapters/useChapters.ts` (a `remove` mutation)
- Test: `src/web/chapters/asks.test.ts`, `e2e/chapters-ask.spec.ts` (new)

**Interfaces:**
- Consumes: `openReviewDrawer()` (`src/web/agent/drawerStore.ts`), `setAgentDraft`, `agentDraftText` (`src/web/agent/threadAgent.ts`), `withQuestion`, `SplitModel.corrections`, `ChaptersState.splitting`, Task 1's DELETE.
- Produces:
  - `splitAsk(): string`, `splitAgainAsk(corrections: number): string`, `placeAsk(): string` (call 1's words).
  - `askInConversation(text: string): void`: opens the drawer and sets the draft to `withQuestion(current draft, text)`; the caret ends after it. Sends nothing.
  - `SparkMenu({ model, onRemoved })`: the strip's last item (the agent's spark icon, accessible name "Chapters menu"), a popover on desktop and a bottom sheet on a phone, with "Split again" and "Remove chapters".

- [ ] **Step 1: failing unit tests** (`asks.test.ts`): the three texts, with 0, 1 and 4 corrections; `askInConversation` keeps an unsent draft and adds the ask once (pressing twice doesn't double it).
- [ ] **Step 2: failing e2e** (`chapters-ask.spec.ts`), chromium and phone:
  - no split: Overview shows "Split into chapters" with no agent connected; pressing it opens the conversation with the text in the box and nothing sent (`p.ghLog()` and the agent's log are unchanged); with the switch off the button is absent;
  - with a split: "Split again" on Overview and in the strip's menu fills the text with the corrections count (make one correction through Task 1's route first);
  - Unplaced's card shows "Place them"; while `splitting` it shows the at-work line in the button's place (hold the agent's turn);
  - "Remove chapters": the first click turns the item into a confirm, a click elsewhere cancels, the second click removes; the strip's row goes, Overview shows "Split into chapters" again, All's progress is unchanged; a held DELETE shows the spinner on the item; a failed one (route aborted) shows an error and the split stays;
  - none of the buttons or the menu on an earlier patch set.
- [ ] **Step 3:** implement `asks.ts`, then the buttons: Overview's button where `HowToReadView` returns `null` today (keep the `splitting` spinner in that place), "Split again" in the section's controls, "Place them" on the `chapter: null` card.
- [ ] **Step 4:** implement `SparkMenu` and mount it as the strip's last item, before the `chapter-strip-splitting` spinner. After a removal, drop `chapter` from the address without the "gone" hint.
- [ ] **Step 5:** run the tests, `pnpm verify:fast`, commit.
- [ ] **Step 6 (report only, no code):** say in the report what it would take to start the viewed head's patch set when an ask is sent (which write a first mark makes, and whether the composer can call it). The coordinator turns that into a ticket proposal.

### Task 3: "Move to chapter" on a file's header

**Files:**
- Create: `src/web/chapters/MoveToChapter.tsx`, `src/web/chapters/moveUndo.tsx` (the toast, on `ToastSlot`), `src/web/chapters/moveRows.ts`
- Modify: `src/web/files/FilesPage.tsx` (beside `FileChapterChips`, ~3506 and ~3522), `src/web/chapters/useChapters.ts` (a `place` mutation)
- Test: `src/web/chapters/moveRows.test.ts`, `e2e/chapters-move.spec.ts` (new)

**Interfaces:**
- Consumes: Task 1's POST, `SplitModel`, `FilePart`, the chapter list the chip opens (`ChapterChip`'s list, reused for the picker's rows).
- Produces:
  - `moveOf(model: SplitModel, file: number, page: Page): { files: FileEntry[]; undo: PlaceBody["moves"] }`: the entry for the rows that page holds of the file (ranges as the tools take them: both ends included), and the moves that put each row back where it was, grouped by chapter (`null` for Unplaced).
  - `MoveToChapter({ model, file, page, head, readOnly })`: an icon button on the file's header (accessible name "Move to chapter"), opening the list of call 3.
  - `offerMoveUndo(undo: PlaceBody["moves"], head: string): void`, `MoveUndoToast()` mounted once on Files changed; `UNDO_MS` is the glossary's 10,000.

- [ ] **Step 1: failing unit tests** (`moveRows.test.ts`) on `modelFixture`: a whole file in one chapter; a file cut across two chapters, from each page and from All (the undo has two moves); a file with unplaced rows, from Unplaced; a file-level change (old-side line 0) is carried by the entry; the entry never names a row outside the page.
- [ ] **Step 2: failing e2e** (`chapters-move.spec.ts`), chromium and phone:
  - on a chapter's page, move a file to the other chapter: it leaves the page, is on the other's page, both strip counts move, All's progress and the file's marks are unchanged (mark some of its lines first);
  - Undo within the window puts it back; after the window (move the page's clock) the toast is gone and the move stays;
  - move to Unplaced, and from Unplaced to a chapter;
  - a cut file: only this page's part moves, the scissors chip follows;
  - on All and on the since view of a second push: the same rows move;
  - the last file of a page: the page reads "No lines" and Next works;
  - a held POST shows the spinner on the control and the list can't be picked twice; a refused one (a stale head: push while the list is open) shows the reason and nothing moves;
  - a title holding `<img onerror>` and bidi characters shows as text in the list;
  - absent on an earlier patch set and with the switch off.
- [ ] **Step 3:** implement `moveRows.ts`, then the control, then the toast. After a write, read the split again (the query the `chaptersRev` poll invalidates), so a second tab follows within the poll.
- [ ] **Step 4:** run the tests, `pnpm verify:fast` (with the phone: this touches layout), commit.

### Task 4: Docs, the invariant's test, the ready step

**Files:**
- Modify: `docs/review-data-storage.md` ("Chapters ref": the reviewer's writes and who writes what), `docs/product-rules.md` ("A split can't hide a change": a hand change never marks), `docs/faq.md` (how to move a file, how to remove a split), `e2e/chapters-invariant.spec.ts`

- [ ] **Step 1:** extend the invariant spec: after a random walk of moves, undos and one removal, git's changed lines and All's lines are the same set and every mark made before is still there.
- [ ] **Step 2:** the docs.
- [ ] **Step 3:** `pnpm flake-check --changed origin/car-538-since-page --runs 10`; counts into the report and the PR body.
- [ ] **Step 4:** commit; the coordinator opens the draft PR (base `car-538-since-page`, "Part of CAR-34", "Fixes CAR-539").
