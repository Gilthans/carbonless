# Glossary Books Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the reviewer's glossary terms live in named books that belong to them, used, the same book, in any review they add it to.

**Architecture:**
- **Store:** a per-user bare git repo, `$XDG_STATE_HOME/carbonless/books.git`, with one events ref per book. The review's glossary ref gains book-added and book-removed events.
- **Server:** composes This review and the used books into one glossary, merging entries by id, with clash precedence. It fans each edit out to every book that holds the entry.
- **Web and MCP:** both read and write through that server-side composition.
- **Parallel work:** the HTTP contract below is fixed in this plan, so the server task (1) and the web task (2) run in parallel.

**Tech Stack:** Fastify, the git CLI through `RefStore`, React with TanStack Query, Vitest, and Playwright with the phone project.

**Spec:** `docs/superpowers/specs/2026-12-01-glossary-books-design.md` (mockups `…-mockups.html`). Read both. The spec is the requirement.

## Global Constraints

- **Privacy:** books are never pushed or fetched. Sync's allow-list must not gain them.
- **This review or books, never both:** an entry is in This review or in one or more books.
  - Filing a This review entry into a book moves it: write the define to the book first, then the delete to This review.
  - × on its last book moves it back to the current review's This review.
  - Delete removes it from every book, and Undo restores it to the same books.
- **Clash precedence:** This review first, then books in the order they were added to the review. Names stay unique within one book (today's rule).
- **Limits:**
  - each book (This review included): 500 live entries;
  - a review's composed glossary: 2,000 entries. Adding a book over that is refused. Growth from elsewhere drops the lowest-precedence book's extras and reports them;
  - book names: 1–60 characters, unique normalized among live books;
  - at most 100 live books.
- **Ids:** book ids are lowercase ULIDs. `"review"` is This review's pseudo-book id.
- **Writes:** the glossary writer's sanitizing (control and bidi characters) applies to book names too.
- **Since and as-of views:** books work in every comparison. As-of and `--viewer` have no glossary, so no books (404 `no-glossary`, as today).
- **Docs:** `docs/review-data-storage.md` gets a "Books" section with measured sizes. `docs/gitdb-design-principles.md`: write down the one departure, a store outside any repo.
- **Repo rules:**
  - Node 24.
  - `git commit --only -- <paths>`.
  - Check with `pnpm verify:fast` and targeted specs. Use the phone project for task 2. Run `pnpm flake-check` on new timing tests.
  - The repo is public: no local paths or hosts in tracked files.

## HTTP contract (fixed: tasks 1 and 2 both code against it)

Types live in `src/shared/glossary.ts`:

```ts
export interface BookRef { id: string; name: string }          // id "review" = This review
export interface GlossaryEntry { /* today's fields */ books: BookRef[] }
export interface UsedBook extends BookRef { count: number; state: "ok" | "error"; dropped?: number }
export interface HiddenEntry extends GlossaryEntry { behind: string } // the winning entry's id
export interface MyBook extends BookRef { count: number; lastUsed: number | null; used: boolean }
export const BOOK_LIMITS = { name: 60, books: 100, perReview: 2000 } as const;
```

Review-scoped routes (`/api/r/:id`):

| Route | Body | Answer |
|---|---|---|
| `GET /glossary` | | `{ entries, books: UsedBook[], hidden: HiddenEntry[], revision }`. `books` is in precedence order, without This review. A book whose read failed has `state: "error"` and contributes no entries. |
| `POST /glossary` | today's, plus `books?: string[]` | the entry. Without `books`: a new entry goes to This review, an existing one keeps its books. A book not used by the review is added to it. An unknown book is 400 `no-book`. |
| `POST /glossary/:entry/books` | `{ book }` | the entry (a move when it was in This review) |
| `DELETE /glossary/:entry/books/:book` | | the entry (back to This review on the last book) |
| `DELETE /glossary/:entry` | | 204. It is deleted from every book. Undo is `POST /glossary` with `{ id, restore: true, books }`. |
| `POST /glossary/books` | `{ book }` | 204. Adds the book to this review. Over 2,000 is 400 `glossary-limit`. |
| `DELETE /glossary/books/:book` | | 204. Removes the book from this review. |

Global routes:

| Route | Body | Answer |
|---|---|---|
| `GET /api/books?review=<id>` | | `{ books: MyBook[] }`, newest `lastUsed` first. `used` is relative to `review`. |
| `POST /api/books` | `{ name, review? }` | `MyBook`. With `review`, the book is also added to it. |
| `PATCH /api/books/:book` | `{ name }` | `MyBook` |
| `DELETE /api/books/:book` | | 204. Undo is `POST /api/books/:book/restore`. |

"Use in another review" is `POST /api/r/<other>/glossary/books`.

**Revision:** `revision` and the agent status's `glossaryRev` are a digest of This review's tip and every used book's tip. Any write to them moves it.

## Review Focus

1. **An edit while another review is open on a book they share:** the other page shows the edit after its poll, without a reload. Covered by task 1's revision test and task 2's two-PR e2e.
2. **Two tabs editing the same book at once:** compare-and-swap retries, and neither edit is lost. Task 1: `concurrent defines on one book both land`.
3. **A book name with HTML or bidi characters:** it shows as text everywhere (strip, chips, pickers, MCP), and is stripped on write. Task 1 has the store test. Task 2 has a test that renders `<img onerror>` as text.
4. **A write that reached one book and failed on the next:** both refs merge by id. The page shows the error and Retry works. Task 1: `partial fan-out heals on read`.
5. **Deleting a book used by an open review:** that review's chip and its terms go on its next poll, with no crash on a missing ref. Task 1: `deleted book reads as absent from a review`. Task 2: e2e.

---

### Task 1: Server: book store, composition, routes, MCP

**Files:**
- Create: `src/server/glossary/books.ts` (`BookStore`: the bare repo, per-book refs, fold, the entry → books index); `src/server/glossary/compose.ts` (`ReviewGlossary`: merge, precedence, hidden entries, the cap, fan-out writes). Tests next to them.
- Modify:
  - `src/server/glossary/store.ts` (book-added and book-removed events, and their fold);
  - `src/server/review/events.ts` (new event types: `book-named`, `book-deleted`, `book-restored`, `glossary-book-added`, `glossary-book-removed`);
  - `src/shared/glossary.ts` (the contract types and `BOOK_LIMITS`);
  - `src/server/session.ts`;
  - `src/server/app.ts` (routes);
  - `src/server/paths.ts` (`booksRepoDir()`);
  - `src/server/agent/host.ts` (`glossaryRev`);
  - `src/server/mcp/server.ts` (tools);
  - `src/shared/agent.ts` (`GLOSSARY_INSTRUCTION`);
  - `docs/review-data-storage.md`;
  - `docs/gitdb-design-principles.md`.

**Interfaces produced:** the HTTP contract above.

**MCP tools:**
- `glossary`, extended per the spec;
- `define` with `books?`;
- `books`;
- `create_book { name }`;
- `file_entry { entry, book }` and `unfile_entry { entry, book }`;
- `use_book { book, review? }`.

MCP error codes: `no-book`, plus the existing `glossary-limit`.

- [ ] Write failing unit tests:
  - `compose.test.ts`:
    - `merges an entry by id across books, latest define wins`;
    - `partial fan-out heals on read`;
    - `This review wins a clash, then books in added order`;
    - `hidden entries name their winner`;
    - `over 2000 drops the lowest-precedence book's extras and reports dropped`;
    - `filing moves out of This review`;
    - `unfiling the last book moves back to This review`;
    - `delete removes from every book; restore brings back to the same books`;
    - `deleted book reads as absent from a review`;
    - `edit fans out to books this review doesn't use`.
  - `books.test.ts`:
    - `name limits and uniqueness`;
    - `at most 100 books`;
    - `concurrent defines on one book both land`;
    - `bidi and control chars stripped from names`;
    - `books.git never pushed` (sync's allow-list).
  - MCP route tests for each tool, and `no-book`.
  - A CPU scaling test of the matcher at 2,000 entries (`test/cpu.ts`, in `glossary.cpu.test.ts`).
- [ ] Run them and see them fail: `pnpm test src/server/glossary`.
- [ ] Implement until they pass. Measure storage sizes as the glossary's were and write them into the docs.
- [ ] `pnpm verify:fast` passes.
- [ ] Commit.

### Task 2: Web: strip, book view, entry books, clashes, pickers

**Files:**
- Modify:
  - `src/web/glossary/api.ts` (the new answer shape; mutations for every contract route; `GET /api/books` as its own query key, `["books"]`);
  - `panes/List.tsx` (the strip, the book filter, the book header and menu);
  - `panes/Entry.tsx`, `panes/Edit.tsx`, `panes/Add.tsx` (the Books row);
  - `panes/parts.tsx` (row book chips, the clash count);
  - `GlossaryCard.tsx` (the book foot, "Also in");
  - `drawerStore.ts` (the book filter state).
- Create: `src/web/glossary/BookPicker.tsx`, `ReviewPicker.tsx` (popover on desktop, bottom sheet under the phone breakpoint, reusing the existing sheet pattern), `AlsoIn.tsx`. Unit tests next to them.
- E2E: `e2e/glossary-books.spec.ts`, mapped in `scripts/verify-fast.mjs` `E2E_MAP`.

**Interfaces consumed:** the HTTP contract. Until task 1 lands, unit tests mock `fetchJson`. The e2e runs once task 1 is merged into the branch.

**The review picker's data:** the query Home uses for started reviews (`src/web/home/HomePage.tsx`). Open PRs first, then search over repo, number and title.

- [ ] Write failing unit tests:
  - `strip lists This review then used books, + Add book`;
  - `tapping a book filters the list and shows its header and count`;
  - `book chip × on last book shows This review chip after`;
  - `Delete offers Undo that restores to the same books`;
  - `Also in expands the hidden definition; Open pushes its entry`;
  - `card shows book names under the definition`;
  - `book name renders as text` (`<img src=x onerror=…>`);
  - `pickers show skeletons, never "No books", while loading`;
  - `errored book chip shows Retry`.
- [ ] Implement. Phone: the strip wraps to at most two lines, then scrolls. Chips and rows are at least 40px.
- [ ] e2e, desktop and phone:
  - two PRs in different repos: file on A, add the book on B, edit on B, A updates after its poll;
  - a clash;
  - filter, rename, use in another review, remove, delete with Undo;
  - loading held with `expectLoadingThen`;
  - the since view.
- [ ] `pnpm verify:fast`, the targeted spec with the phone project, and `pnpm flake-check e2e/glossary-books.spec.ts`.
- [ ] Commit.

## Execution

This is the project's coordinator flow (CLAUDE.md, "How we work"):
1. One implementer per task, each in its own worktree on a branch from `car-377-glossary-books`.
2. A fresh reviewer for each task, then fix rounds.
3. The coordinator merges both into `car-377-glossary-books`, opens the PR (`Fixes CAR-377`) and starts a branch instance.

CAR-382 (Used in) runs in parallel on its own branch. It touches `panes/Entry.tsx` and `GlossaryCard.tsx` too: whichever merges second rebases.
