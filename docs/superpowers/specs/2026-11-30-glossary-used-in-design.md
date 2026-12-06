# Glossary: where a term is used in the review (CAR-382)

> "Show all places a term is used in the review inside the glossary" (owner, 2026-11-30). On the scope: "Let's do A. Full repo analysis are out of scope in carbonless for now".

**Why:** a term's definition says what it is. The places it's used say what the PR does with it, and the reviewer gets there in one click, without leaving the review.

## What the reviewer sees

- **Entry pane:** below the definition, a **Used in** section: "7 places · 3 files", then the places grouped by file in the file tree's order.
  - Each file is a collapsible group, **closed by default** (owner QA, 2026-12-06): its header is a band (chevron, file icon, the path in semibold, its place count) set apart from the indented rows under it. A new entry opens with every file closed; the state is the pane's own (not kept).
  - Under the heading, one icon button: **Open all**, or **Close all** once every file is open (the file tree's fold icons). Open all also opens files still to come while the search runs.
  - Each place is one row: the line number, a one-line snippet of the line with the match highlighted, and the row in its line's tone on the PR: an added line on the diff's added (green) tint with `+`, a removed line on the removed (red) tint with `−`, context neutral. In the since view, the tone is the interdiff's (as its rows show there).
  - A match on a synonym shows the synonym, like any other match. The places are exactly the underlined ones: the same matcher, with longest match first.
  - A file with more than 5 places shows the first 5 and "+N more", which opens the rest.
- **Card:** the card's header gets a small count, "7 uses", which opens the entry in the panel at Used in. There is no count while it is unknown.
- **A place is a link:** it opens Files changed at that line, on its side, in the comparison on screen. The card and panel close as file links do (CAR-357): on a phone, and where the panel lies over the page. A folded or collapsed file opens.
- **Which lines:** the review's diff lines in the comparison on screen (the full diff, the since view, or an earlier patch set: principle 9). That means changed lines, their context, and expanded context. These are the lines Find in PR searches and the lines that get underlined. A line shown on both sides counts once (its new line). The file paths themselves don't count. Full-repository search is out of scope.
- **Loading (principle 8):** while files' hunks are still loading, Used in shows the places found so far with a spinner and "Searching…". It never shows 0, or "Not in this diff", before every file has been searched. Files that failed: "2 files couldn't be searched · Retry". Empty, once complete: "Not in this diff".
- **Live:** an edit to the entry (term or synonyms), a glossary change that takes a longer match away, or a refresh to a new head updates the list.

## Approaches

1. **Find in PR's line source and batching, with the glossary's matcher (chosen):** `fileLines` gives each file's lines in diff order, and the hunks prefetcher loads them in batches into the same query cache the diff reads. `matchText` on each line keeps only this entry's matches. It is computed only while an entry pane is open, for that one entry, and memoized per entry and revision.
2. **Count from the rendered underlines:** cheap, but only files on screen are rendered, so the list would be incomplete. Rejected.
3. **Search the server-side repository:** out of scope (the owner).

## Rules

- Never a stale or partial list read as complete: a revision change restarts the search, and the counts in the card and the section come only from a finished search.
- Cost: searching every diff line for one entry must stay proportional to the review's lines. A CPU-ratio test checks that a review 4x as large takes about 4x as long (`test/cpu.ts`).
- Mobile: rows, file headers and Open all are at least 40px tall, the snippet is truncated to one line, and nothing overflows at 360px.

## Tests

- **Unit:** places from `fileLines`: both sides, a context line counted once, expanded context, a synonym, longest match wins (Role vs RoleMap), the since view's lines, and counts grouped by file.
- **e2e:** the panel lists the places for an entry with a synonym, and a row opens its line (desktop and phone). The since view lists the since view's lines. A held hunks request shows Searching…, never "Not in this diff", then the result (`expectLoadingThen`). The card's count opens the panel at Used in.
