# Glossary (CAR-335)

## Why

The owner (2026-11-29):

> "Support a Glossary, that both the user and the bot can add to, that allows
> adding context to specific words/concepts in the code"

> "This came up when reviewing the enrichment PR, where there are multiple new
> workers, roles and entities. I asked an agent to help me organize the terms
> and it gave me a glossary that was super helpful, except it was a little
> clunky keeping it handy."

> "The way I used it is opening a sublime text window with it and keeping it
> handy. What I would've liked is for each term from the glossary that appears
> in the code to have a dashed line underneath, and i can hover/click to see
> the definition. I envisioned that when marking text, we'd get a new glossary
> icon, that suggests adding a new definition, or add as a synonym to an
> existing definition (it searches the glossary and shows the most similar
> terms). And of course the glossary itself references other items in the
> glossary, giving a wikipedia-like navigation"

A big PR brings in many new names (workers, roles, entities). The reviewer
wants a glossary of them that stays at hand while reading the diff: terms
underlined where they appear, the definition one hover or tap away, entries
that link to each other, and an agent that can draft it.

## Goals

- A **personal glossary per review**: terms (with synonyms) and a short
  definition each, written by the reviewer and by the reviewer's agent.
- Every glossary term that appears in the code is **underlined (dashed)**;
  hover (desktop) or tap (phone) shows its **definition card**.
- Definitions **link to other entries** automatically, for Wikipedia-like
  navigation, in the card and in the panel.
- A **Glossary action** on a text selection opens the **glossary panel** on an
  "add new term" pane: add a new definition, or add the selection as a
  **synonym** of one of the most similar existing terms.
- The **agent** can read, add and edit entries through the MCP, and knows the
  glossary exists when it answers. Its entries are marked as the agent's and
  are editable like any AI output (principle 1).
- Works the same in the since view (principle 9), the side-by-side view and
  on a phone (principle 5). The Markdown renderer shows underlines and cards;
  its Glossary action is a follow-up (see "Markdown renderer").

## Non-goals (owner, 2026-11-29)

- **Sharing.** "A glossary should be personal unless explicitly shared. It has
  interesting use cases but it's out of scope for now." Reviewing is personal:
  the only public actions are posting a comment and giving a verdict.
- **A repo-wide `Glossary.md`.** "In the future, we might want to expand this
  into a Glossary.md support for the repo but this is out of scope for now."
- **A header button.** "I'd rather avoid a link to the glossary from the top,
  it's very crowded as is. Glossary action being the entry point to the
  glossary is fine."

- **The glossary's history.** "looking at the history is out of scope for
  now" (owner, 2026-11-29): deleted entries and past versions stay in the
  events, with no UI to browse them yet.

Also out (my calls): underlining terms in GitHub comments, agent messages or
the PR body; carrying a glossary from one review to another; import/export.

## Anti-goals

- The glossary never affects coverage. Underlines decorate text only: they
  never hide, collapse, reorder or mark anything (principle 2).
- Nothing about the glossary leaves the machine: no push, no GitHub write.
- No new item in the review header.
- Underlines must not make the diff noisy or slow: a long glossary on a large
  PR may not slow scrolling or the first paint of a file.

## Approaches

Where it is stored decided the shape of the work; the rest had one sensible way.

1. **A private ref per reviewer per review, never pushed** (chosen). Like the
   agent threads ref: written only by this server on the reviewer's behalf,
   events only. Personal by construction; sharing later only means pushing it
   or adding a shared ref, with the same events.
2. A shared ref per review that anyone appends to (union merge, like `meta`).
   Rejected by the owner: the glossary is personal.
3. Inside the agent threads ref. Rejected: mixes two unrelated folds, and
   agent-thread readers would have to skip glossary events.
4. A JSON file in crb's state dir. Rejected: review data lives in git (an
   event history, corrections kept as data, principle 1), and a file would be
   the only review data outside it.

Matching runs **in the browser** over the tokens the diff already highlights,
not on the server: a glossary edit re-underlines at once without refetching
diffs, and the since view and side-by-side get it for free (the Markdown
renderer needs its own path, below). Server-side ranges would ride on every
diff response and go stale on every edit.

## What the reviewer sees

Mockups (desktop and phone): the "Mockups" section of the published design; source `2026-11-29-glossary-mockups.html`.

### Underlines in the code

- Each match gets a **dashed underline** in a muted ink token (not a review
  color: green/red/yellow keep their meanings), under the syntax colors. It
  composes with word-diff highlights, find-in-PR marks and the selection.
- Code lines on both sides, context lines and expanded lines, in unified and
  side-by-side; rendered Markdown text in the Markdown renderer. Not inside
  hunk headings, file paths or thread text.

### Markdown renderer (my call)

`MarkdownView.tsx` renders sanitized HTML (`dangerouslySetInnerHTML`), not the
line view's tokens; word marks enter it as private-use sentinel characters
that `renderBlocks.ts` turns into elements after sanitizing. Glossary
underlines are added after sanitizing too (`glossaryMarks.ts`), but from the
rendered text rather than sentinels in the source: the matcher runs on each
block element's text nodes, cut at a line break or an image (a merged
block's removed words as the old side reads), and each match's slice of
each text node it covers is wrapped in `span.glossary-term[data-glossary]`
(an old-side match only in the removed words, so the two sides never nest
or overlap). Nothing
in the source is read as a mark, so a match never lands in a URL, an
attribute or raw HTML, and the content can't forge one; term and definition
text never enters that HTML (only the entry's id, as an attribute). Each
block reads its matches from the lines' store, so a glossary change redraws
only the blocks it touches. The card opens through the same delegated
listener as in the code; a term inside a link opens it on hover only (the
click is the link's).

The Glossary action is **not offered in the rendered Markdown view in v1**:
Markdown selections are block-level spans without columns, and
`SelectionAction.start(span)` never receives the selected text. Its reason
there is "Switch to Text to add a term" (`SelectionContext.rendered`); the
Rendered view has no selection bar yet, so nothing shows it today. A
follow-up ticket passes the selected rendered text to actions.
- **Desktop:** hovering a term for ~300 ms (the shared `Tooltip` delay) opens
  its **card** next to it; moving into the card keeps it open; clicking the
  term pins it open until Escape or a click elsewhere. Focusable terms are not
  added to the tab order (hundreds per file); keyboard users reach entries
  through the panel.
- **Phone:** tapping a term opens its card as a bottom sheet. A tap that
  starts a text selection (long press) selects instead, as today. The term
  itself is the tap target; the card's controls are ≥ 40px.
- A term that is part of a selection still selects normally: the underline
  never takes the click from a drag.

### The definition card

```text
┌─────────────────────────────────────┐
│ EnrichmentWorker              ✨ ✎ ⤢ │
│ also: enricher, enrichment job      │
│ Pulls raw Entities off the ingest   │
│ queue and attaches Roles before     │
│ they reach the RoleMap.             │
│ ‹ back                              │
└─────────────────────────────────────┘
```

- Title: the entry's main term; synonyms below it, short.
- ✨ (sparkle, agent ink) when the entry is the agent's (until the reviewer
  edits it), with a tooltip "Written by your agent".
- ✎ edits the entry in the panel; ⤢ opens the panel on this entry.
- **Links:** other entries' terms in the definition are links (same matcher as
  the code, longest match first, an entry never links to itself). Clicking one
  replaces the card's content with that entry; **back** returns. History lives
  only while the card is open.
- Definitions are plain text with automatic links and `inline code` only (my
  call: enough for names; no markdown blocks in a small card). Rendered as
  React text nodes, never HTML.

### The glossary panel

The panel is the glossary's home: list, search, entry view, edit, add. It
opens from the Glossary action, from a card's ⤢ or ✎, and from links inside
the panel. Desktop: a drawer on the right that pushes the page like the review
conversation drawer (`DRAWER_WIDTH`, `useDrawerPush`); if the conversation
drawer is open, the glossary replaces it in the same slot (my call: one drawer
at a time). Phone: a full-screen sheet with a close button.

Panes:

- **List:** a search box (filters terms and synonyms with the same
  normalization as matching), then entries A–Z: term, synonyms, the first line
  of the definition, ✨ for the agent's. An empty glossary shows a one-line
  empty state only once the glossary has loaded (principle 8); while loading,
  skeleton rows.
- **Entry:** term, synonyms, definition with links (clicking moves the pane to
  that entry, with back), ✨, Edit, Delete (with Undo in a toast, not a
  confirm dialog; Undo writes a `glossary-defined` with the entry's id and
  its last content, which brings it back).
- **Edit:** term, synonyms (chips: add, remove; a removed chip is a
  `glossary-synonym-removed` event), definition. Save turns an
  agent entry into the reviewer's (✨ goes away).
- **Add new term** (opened by the Glossary action, prefilled with the
  selection):

```text
┌ Glossary ─────────────────────── ✕ ┐
│ "enricher"                         │
│ ＋ New term                         │
│   Term  [enricher            ]     │
│   Definition [               ]     │
│                        [ Add ]     │
│ OR: add as a synonym of…           │
│   EnrichmentWorker   [＋ synonym]   │
│   Enrichment         [＋ synonym]   │
│   Entity             [＋ synonym]   │
│ ‹ All terms                        │
└────────────────────────────────────┘
```

  - The selection is trimmed; a selection spanning lines or over 100
    characters disables the action with a tooltip saying why.
  - **Similar terms:** up to 5 entries ranked by similarity of the selection to
    each term and synonym (normalized words shared, then prefix, then edit
    distance), best first, under a heading that reads as the other choice:
    **"OR: add as a synonym of…"** (owner, 2026-11-29). One click adds the
    selection as that entry's synonym and shows the entry. With an empty glossary this section is absent.
  - If the selection already matches an entry exactly, the pane opens on that
    entry instead (with an "already defined" note), not on Add.

### The Glossary action

A third action in the selection bar (`src/web/files/selectionActions.ts`),
after Comment and Ask agent: a book icon, label "Glossary", shortcut `g`
(builder: check it's free). Available on any selection of code text, on any
line (old, new, context, expanded) and in the since view. Unavailable, with a
tooltip saying why, as of a cutoff and when viewing as someone else, and on
a whole-file selection. It **is** available on an earlier patch set's
read-only view (my call: the glossary is not review state, and it is the
same review).

### Views with another review or reviewer (my calls)

- **As of a cutoff, viewing as someone else:** no glossary at all, like agent
  threads (the session builds no agent there; the routes answer 404). No
  underlines, the action disabled with its reason. These are hidden dev modes,
  and as-of mode is to be removed (CAR-347).
- **`crb --head <sha>`:** a review of its own, so a glossary of its own, read
  and written like any review's. It does not share the PR's glossary.

## Matching

- **Normalize** a term, a synonym or a code identifier into a sequence of
  lowercase words: split on non-alphanumerics (`_`, `-`, `.`, `/`, spaces),
  on lower→upper (`roleMap` → role, map), on acronym ends (`HTTPServer` →
  http, server) and between letters and digits. `EnrichmentWorker`,
  `enrichment_worker`, `ENRICHMENT_WORKER` and "enrichment worker" all become
  `enrichment worker`.
- **Whole words only:** a term matches a run of whole words, never part of a
  word: `role` matches `RoleMap`'s first word, never `controller`.
- **Plurals** (my call, flagged for the owner): the last word of a term also
  matches its plural: `+s`, `+es`, `y → ies` (Entity ↔ Entities, Role ↔ Roles).
  No other stemming.
- **Longest match first** (owner: "if Role and RoleMap both have a definition
  should favor the larger match"): scanning a line's words left to right, at
  each word take the longest term starting there; matches never overlap. So
  `RoleMap` underlines as one term when it is defined, and `Role` where it
  stands alone; `roleMapCache` underlines `roleMap` only.
- A match may span tokens only within one identifier or within a run of words
  separated by single spaces (for multi-word terms in comments and Markdown);
  never across lines.
- An underline covers the characters of the matched words (for `roleMapCache`,
  `roleMap`), so a partial underline shows which part is defined.
- Comments and strings in code match too (they are where concepts are named).
- Two entries may not claim the same normalized term or synonym: saving one
  that collides is refused in the editor, naming the other entry.

## The agent

- **MCP tools** (in `src/server/mcp/server.ts`, the review's token as for the
  other tools):
  - `glossary`: the review's glossary for this reviewer: every entry (id, term,
    synonyms, definition, by: human or ai).
  - `define`: add an entry, or update one by id (term, synonyms, definition).
    An update to a human entry is allowed (my call: the reviewer can ask the
    agent to fix one) and makes it the agent's again until edited.
  - `forget`: delete an entry by id (owner, 2026-11-29: "The agent may delete
    terms. Since everything is an event in git, it should be restorable").
    A delete is an event, so nothing is lost: the reviewer's Undo toast covers
    their own deletes, and the agent can bring an entry back with `define` on
    its id (a define after a delete restores it). Browsing the history
    (seeing deleted entries, who deleted what) is out of scope for now
    (owner, 2026-11-29).
- **Context:** the attach `instructions` and the spawned agent's prompt
  mention that the reviewer keeps a glossary, readable with `glossary`, and
  that `define` adds to it when asked (e.g. "organize the terms of this PR").
  The glossary is not pasted into every question (it can be long); the
  agent reads it when it needs it. CAR-182 (the agent reads more of the
  review) may later fold it into the review facts.
- Agent input is data: terms and definitions from the agent are length-checked,
  stripped of control characters, and rendered as text.

## Storage

One ref per reviewer per review, beside progress and agent threads:

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/glossary
```

- **Never pushed, never fetched** (like `agent/threads`): personal (owner,
  2026-11-29). Today nothing is pushed, but the documented sync design pushes
  and fetches `reviewers/<reviewer>/*` minus `agent/`. My call: change that
  rule in `docs/review-data-storage.md` from an exclusion to an **allow-list**
  (push and fetch only `progress` and `patchsets/*`), so this ref, and any
  private ref added later, stays local by default. The path stays outside
  `agent/`: the glossary is the reviewer's, not agent data.
- **Compaction** (`src/server/review/compact.ts`) lists the refs it rewrites
  by regex; add the glossary ref there.
- Written only by this server on the reviewer's behalf (GitDB 3, 16), in the
  usual commit format (empty tree, slug identities, compare-and-swap).
- **Events** (append-only; the fold gives the current entries):

| Type | By | Payload |
|---|---|---|
| `glossary-defined` | human or ai | `entry` (lowercase ULID, new or existing), `term`, `synonyms` (array), `definition`; ai: `agent` `{name, version, via}`; a human's carries `details.clientId`; the reviewer's Undo carries `restore: true` (back as it was: its author kept; only for a deleted entry, with the very content deleted) |
| `glossary-synonym-added` | human | `entry`, `synonym` |
| `glossary-synonym-removed` | human | `entry`, `synonym` (owner, 2026-11-29; the agent changes synonyms through `define`, which carries the whole list) |
| `glossary-deleted` | human or ai | `entry`; ai: `agent` |

- Fold: the latest `glossary-defined` of an entry sets its term, synonyms,
  definition and `by`; synonym events add or remove on top of it (in event
  order); a delete hides the entry until a later define. Events for an
  unknown entry are dropped. No separate restore event (owner, 2026-11-29:
  "unnecessary for now"): Undo and the agent's restore are a define.
  Deleted entries stay in the event history, so a later history view can list
  and restore them without a format change.
- **Limits** (my calls): term and synonym 1–100 characters, at most 20
  synonyms, definition at most 2,000 characters, at most 500 live entries.
  **Refused on write** (owner, 2026-11-29: "so the agent/user knows to be
  concise"), never truncated: the API answers 400 and MCP `define` returns
  an error naming the limit and the length sent, and the editor shows the
  count and disables Save over a limit. **Also checked on read:** an event
  over a limit is dropped.
- **Size:** a typical glossary (30 entries × ~300 bytes, a few edits) is about
  15 KiB before gc. It is read only when a review opens and when it changes.
  Measure it when built and add it to the "Measurements" section.

## Server and API

- `GET /api/r/<id>/glossary` returns the folded entries; writes are `POST`
  under the same path (define, add synonym, remove synonym, delete) with a
  `clientId`.
- As of a cutoff and when viewing as someone else the routes answer 404, as
  for agent threads.
- The browser holds the glossary in one TanStack Query. There is no push
  channel: the agent's writes reach an open page the way agent-thread changes
  do, through a revision on the polled agent status (a `glossaryRev` beside
  `threadsRev`) that invalidates the query, so its entries appear and
  underline without a reload.

## Constraints

- Principles 2 (never affects coverage), 3 (small, isolated, never pushed),
  5 (phone: bottom-sheet card, full-screen panel, ≥ 40px controls), 6 (icons
  with tooltips; no explanatory text), 8 (skeleton in the panel while the
  glossary loads; underlines simply appear when it has loaded; an empty
  glossary reads empty only once loaded), 9 (since view the same).
- **Performance:** matching builds one index from the glossary (a trie of
  normalized word sequences) when the glossary changes, and runs per rendered
  line during tokenization, costing time in proportion to the line's words,
  not to the glossary's size. A CPU-ratio test against a reference
  (`test/cpu.ts`) shows a 500-entry glossary adds little to rendering a large
  file.
- **Sanitization:** terms, synonyms and definitions (from the reviewer or the
  agent) reach the page only as text nodes, never `innerHTML`; a test with
  `<img onerror>` in a definition proves it.

## Tests (beyond unit tests of each part)

- Normalization and matching: casing, separators, acronyms, digits, plurals,
  longest match, no part-word matches, no overlap.
- The fold: defines, synonyms added and removed, delete and a define after
  it, agent → human ownership,
  limits, unknown entries dropped.
- e2e (desktop and phone): select a word → Glossary → add → the word and its
  other spellings underline; hover/tap shows the card; a link in the card moves
  to another entry and back; add a synonym from the similar list; edit an agent
  entry and its ✨ goes; delete and Undo; the panel's loading skeleton (held
  answer) before the list or its empty state.
- MCP: `define` then `glossary`; an agent entry appears on an open page
  without reload, with ✨; `forget` removes it from the page and its
  underlines, and `define` on the same id brings it back.
- Since view: underlines and the action work the same.
- Coverage: a review with a glossary has the same coverage as without.

## Left to the builder

- Exact icons (book for the glossary, from `@primer/octicons-react`), the
  underline token, the card's placement logic (reuse the `Tooltip`/popover
  code where it fits).
- The similarity ranking's details within the order above.
- The keyboard shortcut if `g` is taken.
- How the panel shares the drawer slot with the review conversation drawer.

## Open questions for the owner

- (My call, flagged) Plural matching: on, as above, or exact words only.
