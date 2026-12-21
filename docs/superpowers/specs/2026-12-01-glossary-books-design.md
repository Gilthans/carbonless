# Glossary books: your terms, carried across reviews (CAR-377)

> "each term, when opened on the left, can have a Book which acts as a name sub-glossary. Once in a book, you can open a book to see all terms under that book, or you can export the book to another PR. The MCP can also do that of course (add a term into a book, share a book with another review)" (owner, 2026-12-01)

The owner's decisions, 2026-12-01:

- **The same book, not a copy:** "Definitely the same book. That's one of the largest motivations". An edit made in one review shows in every review that uses the book.
- **Books are yours, not a repo's:** "they belong to me, not to a repo". One book can be used in PRs from any repo.
- **New reviews start with no books:** "Let's start with 'none until you've added'. Later we'll add support for default books for repos" (that later work is CAR-386).
- **Stored as git refs:** "Storing it as a git ref is great because it prepares sharing with others" (sharing is CAR-381).
- **Several books per term:** "A term can have more than one book."
- **Name clashes:** "should default to the local review book, but show that there's a definition from another book and support seeing it".

**Why:** today every review's glossary starts empty. Terms you explained on one PR (`EnrichmentWorker`, "the role map", a Kafka idiom) have to be defined again on the next one. Books let you build up your vocabulary once and bring it to every PR where it applies. One book stays correct everywhere: fix a definition once and every review that uses the book shows the fix.

## Words

- **Book:** a named set of glossary entries that belongs to you. You choose its name, for example "Kafka", "Billing domain" or "enrich service".
- **This review:** the review's own terms, as every glossary has today. In the UI it behaves like one more book, named "This review", which every review always has. It can't be renamed, deleted or used elsewhere.
- **The review's glossary:** every term the review shows: This review's terms, plus the terms of each book the review uses.

## What the reviewer sees

### An entry and its books

- **Books row:** the entry pane (and the edit pane) shows a Books row with one chip per book the entry is in, for example `This review ×` and `Kafka ×`, then a `+ Book` button.
  - `+ Book` opens the book picker (below). Picking a book puts the entry in that book.
  - **This review or books:** an entry is either in This review, or in one or more of your books, never both. Putting a This review entry into a book moves it there. It still shows here, because the review uses that book. This keeps every copy of an entry inside your book store, so an edit never has to reach another review's own terms.
  - A chip's × takes the entry out of that book. Taking it out of its last book moves it back to This review of the review you're in. Other reviews that used it through the book lose it.
  - **Delete** (the entry pane's button, and the agent's `forget`) deletes the entry from every book it's in, so from every review that uses them, with the existing Undo toast, which restores it to the same books.
- **The same entry everywhere:** an entry in several books is one entry. Editing it (term, synonyms, definition) changes it in every book it's in, and so in every review that uses any of those books.
- **Where new terms go:** a new term (from the selection bar, Add, or the card) goes to This review. The Add pane has the same Books row, preset to This review, so you can put it into books as you create it.
- **Card:** an entry that is in a book other than This review shows the book's name small under the definition, for example "Kafka". This tells you an edit here reaches other reviews.

### Opening a book

- **Books strip:** the top of the List pane shows the books the review uses: `This review · Kafka · Billing`, then `+ Add book`. It scrolls sideways if it gets long. On a phone it wraps to two lines at most, then scrolls.
- **Filter:** tapping a book filters the list to that book's terms. This is "open a book to see all terms under that book". The header shows the book's name, its number of terms, and a menu:
  - **Rename** (not available for This review);
  - **Use in another review…**: the review picker (below). This is "export the book to another PR";
  - **Remove from this review**: the book's terms stop showing here. Nothing is deleted, and other reviews keep the book;
  - **Delete book**: the book is gone from every review, with an Undo toast. Its terms that are also in another book, or in some review's This review, stay there.
  - Remove and Delete ask first (owner, 2026-12-06: "'Remove from this review' should have a confirmation on second click. Same for delete book."): the first click arms the item in the warning tone, its text "Remove? Click again" / "Delete? Click again" (said aloud too); a second click does it. It disarms after 4 s, on another item, on leaving the item, or when the menu closes (Escape closes it). A second click within half a second of arming is a double click's and is ignored, as Files changed's mark button does (`src/web/confirmArm.ts`, shared with it). Delete still offers its Undo toast.
- **All of a book's terms:** a book's list shows all its terms, including ones this PR never mentions. In the review's whole list ("All"), each row from a book other than This review shows the book's name as a small chip.

### Adding a book to a review

- **`+ Add book`** opens the book picker. It's a popover on desktop and a bottom sheet on a phone. It lists your books with their number of terms and the date each was last used, newest first, with a search field once there are more than 8. The last item is "New book…", with a name field.
- **Picking a book** adds it to the review. Its terms underline at once, in the Text view and in Rendered Markdown, the same as This review's terms.
- **No defaults:** a new review starts with This review only. Default books for a repo are CAR-386.

### Using a book in another review

- **"Use in another review…"** lists your reviews: those on Home that you've started, open PRs first, from every repo. It shows each one's repo, PR number and title. Picking one adds the book to that review. Nothing is copied.
- Its search box is Home's (owner, 2026-12-06: "'Use in another review' should have a search box, similar to the home page's, except it only finds PRs."): typing searches PRs as Home's open box does (titles, `owner/repo words`, `#123`, `owner/repo#n`, a PR URL; `src/web/home/prSearch.tsx`, shared with it), with arrows and Enter, the typed words highlighted, and a spinner in place while it searches ("Searching"; skeleton rows until the first answer, never "No matching PRs"). It finds PRs only: no repos, no repo completion. This review's PR is never offered, neither in the results nor among the started reviews (a pinned review of the same PR included). Closing the picker while a review is opening adds the book nowhere. Picking a PR whose review exists adds the book to it; one with no review yet starts its review as opening it from Home does (`POST /api/reviews`), then adds the book.

### Name clashes

- **When there is a clash:** two different entries in the review's glossary share a normalized term or synonym. For example, This review defines `Worker` and your Kafka book defines `Worker` too.
- **Which entry wins:** This review's entry wins. Between two books, the book added to this review first wins. The winning entry is the one that underlines, opens on hover, and that links in definitions point to.
- **Showing the clash:** the winning entry's card and entry pane show one line per hidden definition: "Also in Kafka ›". Tapping it expands that definition in place, with its book's chip. In the entry pane it also offers "Open", which opens that entry's own pane (pushed on the Back stack). There you can edit it (the edit goes to its books) or take it out of a book.
- **Where clashes can't happen:** within one book (This review included) names stay unique, as today. Creating or renaming an entry that would clash inside one of its own books is refused with today's message. A clash across books is allowed, and is resolved as above.

### Loading and errors (principle 8)

- **While books load:** the review's glossary shows its spinner as it does today until This review and every used book have been read. Underlines from a book never appear later than This review's without a spinner on the strip.
- **A book that fails to load** shows on its strip chip as an error with Retry. Its terms are absent and the rest of the glossary works.
- **Pickers:** each picker shows a skeleton while it loads, never "No books" or "No reviews" before the answer.

### Since view and earlier patch sets (principle 9)

Books are glossary data, not review state. They work the same in every comparison. As today, an as-of view or viewing as another reviewer has no glossary, so it has no books either.

## The agent (MCP)

The agent's tools gain books. The token stays per review, and nothing reaches other people.

- **`glossary`:** each entry gains `books`, a list of `{ id, name }`, where This review is `{ id: "review", name: "This review" }`. The result also lists the review's books in order and every hidden clash (`also: [{ entry, book }]`).
- **`define`:** gains `books?`, a list of book ids or names. Without it, a new entry goes to This review and an existing one keeps its books. A named book the review doesn't use yet is added to the review, so the term stays visible. An unknown name is refused (`no-book`), never created implicitly.
- **`books`:** lists your books (id, name, term count, whether this review uses it).
- **`create_book { name }`:** creates a book and adds it to this review.
- **`file_entry { entry, book }`** and **`unfile_entry { entry, book }`** (named so beside the existing `file` tool): put an existing entry in a book, or take it out. As in the UI, unfiling from the last book moves it back to This review. `forget` deletes an entry from every book it's in (the reviewer can Undo).
- **`use_book { book, review? }`:** adds a book to this review, or to another of your reviews by id (as `reviews` lists them). This is "share a book with another review".
- **Agent instruction:** `GLOSSARY_INSTRUCTION` gains one short sentence: file terms that hold beyond this PR (a library's or a domain's) into a book the reviewer uses, and keep PR-specific ones in This review.
- **Attribution:** agent writes carry `agent` as today. An entry stays `by: ai` until the reviewer edits it.

## Storage

- **A private store:** one bare git repo per user, `$XDG_STATE_HOME/carbonless/books.git`. It is outside every repo's clone, so books belong to the user rather than to a repo. crb creates it on the first book. It is never pushed or fetched. Sharing later (CAR-381) can push one book's ref.
- **One ref per book:** `refs/crb/books/<book-id>` (the id is a lowercase ULID). Each ref holds events in the glossary's commit format: an empty tree, slug identities, compare-and-swap writes.
  - The events are the glossary's own: `glossary-defined`, `glossary-synonym-added`, `glossary-synonym-removed` and `glossary-deleted` ("out of this book").
  - There are three new ones: `book-named` (`name`; the first creates the book, a later one renames it), `book-deleted` and `book-restored`.
  - One book's ref stays small, and reading a review reads only the books it uses (principle 3: no walk over every ref).
- **A review's books:** the review's glossary ref (`refs/crb/reviews/<id>/reviewers/<slug>/glossary`) gains `glossary-book-added { book }` and `glossary-book-removed { book }`. Its fold gives the list of used books in the order they were added, which sets clash precedence.
- **One entry, several refs:** an entry in several books has the same entry id in each of their refs.
  - **Writing:** an edit appends the same event to every book ref that holds the entry, including books this review doesn't use. The server finds them through the store, which keeps an entry → books index, rebuilt from the refs and never trusted over them. A review's own ref is only ever written for its own This review entries. Moving an entry into a book writes its define to the book first, then its delete to This review, so a failure in between shows it twice (the same id, merged), never zero times.
  - **Reading:** a reader merges an entry's events from every ref it reads by entry id, ordered by (ts, id), and the latest define wins. A write that reached one ref but failed on another therefore heals wherever both are read. The page reports the failed write and retries it.
  - **Book membership:** an entry is in a book while that book's ref has it live.
- **Limits:**
  - **Per book:** each book, This review included, keeps today's limits: 500 live entries, and unique names inside the book.
  - **Per review:** a review's glossary shows at most 2,000 entries in total. Adding a book that would pass that is refused, with a message naming the limit. If a book already in use grows past it through edits from elsewhere, the lowest-precedence book's extra entries are left out, and its strip chip shows a warning mark saying how many.
  - **Matcher cost:** the matcher's CPU test (`glossary.cpu.test.ts`) gains a 2,000-entry case.
  - **Book names:** 1–60 characters, unique among your live books (normalized), and at most 100 live books.
- **Revision:** the glossary revision that the page polls (`glossaryRev`) covers This review's ref and the tip of each used book. An edit from another review (another tab, or the agent on another PR) reaches an open page without a reload.
- **Documentation:** `docs/review-data-storage.md` gets a "Books" section, with the sizes measured as the glossary's were. `docs/gitdb-design-principles.md` is followed. The one departure, a store outside any repo, is written down there with its reason: books belong to the user.

## Approaches

- **Git refs in a private per-user store (chosen):** it uses the glossary's event format, so the code, history (CAR-380) and later sharing (CAR-381) carry over.
- **JSON files in crb's state folder (rejected):** no history, saves from two tabs can overwrite each other, and it breaks from how crb stores all its other data.
- **Books inside each repo's clone (rejected):** it ties a book to one repo, against the owner's decision.

## Non-goals

- Default books per repo (CAR-386).
- Sharing books with other people (CAR-381).
- A repo's shared `Glossary.md` (CAR-378).
- Edit history and restore UI (CAR-380): the events are kept, so it can come later.
- Moving books between machines.

## Tests

**Unit tests:**

- Folding a book's ref, a review's book list, and merging by id across refs: the latest define wins, and a partial write heals.
- Clash precedence: This review over books, then books in the order added. The hidden entries are reported.
- Limits: per book, per review (2,000), book names and the book count. Each is refused on write and dropped on read.
- Writing an edit to every book that holds the entry, including books this review doesn't use. Moving into a book, out of the last book back to This review, and Delete with Undo across several books.
- Deleting a book, and its Undo.
- MCP: `define` with `books`, `file_entry` and `unfile_entry`, `use_book` on another review, and the `no-book` refusal.
- Sanitizing book names wherever they reach the page and the MCP, with a test that fails without it.

**Matcher CPU:** a scaling test with 2,000 entries (`test/cpu.ts`).

**e2e** (desktop and phone), each run on two PRs from different repos:

- Put a term in a new book on PR A. Add the book on PR B: the term underlines there. Edit it on B, and A shows the edit after its poll.
- A clash: "Also in Kafka" expands the other definition, and Open edits it.
- Filter the list by a book, rename the book, use it in another review, remove it from the review, and delete it with Undo.
- Loading: hold the book read and see the spinner, with no underlines missing silently (`expectLoadingThen`).
- The since view with a book.

## Left to the builder

- **Picker components:** reuse the panel's existing ones where they fit.
- **The entry → books index:** where it lives in memory and when it is rebuilt.
- **Write order across refs:** books first, then This review, or the reverse, as long as reads heal.
