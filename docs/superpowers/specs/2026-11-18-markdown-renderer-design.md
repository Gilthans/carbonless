# Markdown renderer (CAR-167)

Status: design, 2026-11-18. Builds on CAR-38's renderer seam
(`docs/superpowers/specs/2026-11-11-custom-renderers-design.md`, merged as
PR #118).

## Intent

A `.md` file in a PR reads best rendered: headings, lists, tables, links,
as the people who'll read the file will see it. Today crb shows it only as a
line diff. The reviewer should be able to review a Markdown file in its
rendered form, ticking each change, with nothing lost against the line view.

The owner's words:

- 2026-11-11: "md does need to support clusters and marking each one
  separately, as well as carry overs. It's easier there, since the rendered
  view can be easily mapped to the 'code' lines. The md view would need to
  have a toggle between the rendered view and the raw view."
- 2026-11-18, choosing one review box per rendered block: "Ideally, the
  cluster would be split according to the rendered blocks, and not
  according to the line changes, so I'd rather the line view align with the
  rendered view in this case."
- 2026-11-18, on blocks reshaped between versions (one old paragraph
  rewritten as two): pair each old block with its closest new block, "We can
  always improve the pairing."
- 2026-11-18, on comments: a comment on a block goes "on all the changed
  lines in the last cluster of the block".
- 2026-11-22, on the since view (the interdiff between two patch sets):
  "Interdiff should be a first class citizen in carbonless - everything
  that works on basediff should work on interdiff as well."
- 2026-11-22, on a block with two separate edits (unchanged lines between
  them): "Definitely show two separate edits whenever possible", so each
  edit keeps its own cluster and box.

Prior art: plannotator's plan diff (MIT/Apache-2.0,
github.com/backnotprop/plannotator, `packages/ui/utils/planDiffEngine.ts`,
`packages/ui/components/plan-diff/`). We borrow its ideas, not its code:
diffing source lines so every block keeps exact line ranges, a colored bar
per changed block, words marked inline in a changed block, code fences and
links treated as one token, and a fold row that names the headings it hides.
We don't borrow its fading of unchanged and removed blocks (too close to
hiding a change).

## Goals

1. **Clusters of a Markdown file follow its rendered blocks**, in every view.
   The server cuts each hunk of a `.md` file at Markdown block boundaries;
   each piece is its own cluster. The line view, the rendered view, the file
   tree's counts and progress all see the same clusters.
2. **A Rendered view** for `.md` files: the whole document rendered, each
   changed block with a review box per cluster in it (usually one; a block
   with two separate edits has two), a colored bar, and its changes marked.
3. **Rendered and Text** switch with the view buttons CAR-38 added. A `.md`
   file opens in Rendered; the pick per file is remembered like images'.
4. **The since view (interdiff) works the same.** Rendered is offered
   there too, its pieces cut at blocks as the full diff's clusters are,
   with a box per piece on its block.
5. **Carries, re-review and comments work as for any cluster.** Ticks made
   before this change carry onto the new pieces; nothing resets.

## Non-goals

- Moved sections or reordered list items shown as moves. A move reads as a
  removal and an addition (as today in the line view).
- Rendering raw HTML blocks, front matter, math or Mermaid. They show as
  source inside the rendered page.
- Other Markdown-like formats (`.mdx`, `.rst`, AsciiDoc): later, CAR-168.
- A better pairing of reshaped blocks than the line pairing gives: later.
- Comments on a selected span of rendered text.

## Anti-goals (a failure even if it works)

- **The rendered view can never hide a change (principle 2).** Every changed
  source line is in exactly one cluster, and every cluster has its box in
  both views. A block the renderer fails to render, or can't place, shows its
  source with its box; a whole-file render failure falls back to Text. No
  fading of unchanged or removed blocks.
- **Clusters never depend on the view.** The cut depends only on the file
  being Markdown (by extension), never on the renderer the reviewer picked.
  Switching views never changes what's ticked.
- **No XSS from PR content.** The PR's Markdown is untrusted.

## Constraints

- CLAUDE.md principles 2 (coverage server-side), 5 (360px phone, 40px taps),
  6 (icon-first, tokens only), 8 (loading never looks empty).
- Cluster identity: the cut is part of cluster identity (CAR-156,
  `docs/review-data-storage.md`). The new cut must keep keys stable for an
  unchanged file across snapshots, and carry marks made on the uncut hunk
  onto its pieces through the existing split carry
  (`src/server/review/splitCarry.ts`, `Cluster.split`).
- Sanitize per the review checklist: rendered HTML through the existing
  DOMPurify path (`src/web/sanitizeGithubHtml.ts` is the model), `safeHref`
  for links, with a test that fails without it.

## Approaches considered

1. **Cut clusters at block boundaries on the server, for every view
   (picked).** One set of clusters; the rendered view's box per block is
   simply a cluster's box. Reuses CAR-156's cut and carry.
2. **Group clusters by block only in the rendered view.** The line view keeps
   today's clusters; a block's box ticks every cluster under it. Dropped:
   the owner wants the line view to line up with the rendered view, and a
   cluster spanning two blocks would show in both.
3. **Cut only while the rendered view is open.** Dropped: ticks would depend
   on the view used, breaking principle 2's "coverage is server-side" and the
   anti-goal above.

For blocks reshaped between versions, two options were considered: (1) cut
by the new blocks and pair each old block with its closest new block
(picked); (2) keep a reshaped stretch as one cluster covering several
blocks (dropped: one box would span several blocks).

## Design

### Blocks

A block is the smallest rendered unit a reviewer ticks:

| Markdown | Block |
|---|---|
| paragraph, heading, thematic break | one each |
| list item | one per item; a nested item is its own block, apart from its parent's own lines (an item's tail after its nested list is one too, rendered in its item's list: numbered under a numbered item) |
| table | one per row (the header row and its delimiter row together) |
| fenced or indented code | the whole fence, never split by the block cut |
| blockquote | each block inside it, as above |
| front matter (`---` at the top), raw HTML block, link reference definitions | one each, shown as source |

A numbered item shows the number GitHub gives it, not the one it was
written with: a list's first item gives its marker's number and each next
item of the same list (same depth and delimiter, no other block between)
counts up from it ("1. 1. 1." reads 1, 2, 3; "3. 3." reads 3, 4). Each side
numbers by its own list, so with an item added or removed the old side keeps
the old numbers and the new side the new ones (`listNumbers`,
`renderBlocks.ts`).

Blank lines belong to no block. A changed blank line goes with the block it
follows (or the next block, at the top of the file). An added Markdown
file is not cut again at blank lines (CAR-235's cut for added files): the
block cut already ends a piece after each block's blank lines, so a blank
line inside a block (a code fence, an item's second paragraph) keeps the
block one box (CAR-318).

A line nesting more than 16 quotes and list markers (indent before a
marker counts in steps of 4; indent with no marker after it doesn't) skips
the parse: the file falls back to a paragraph per run of lines, so
marked's cost, which grows with the nesting, stays near a README's of the
same size (CAR-318). The since view parses each side of a file once per
trace, not per request.

Block boundaries come from a Markdown block parse of each side's text, with
line numbers. `marked`'s lexer (already a dependency) gives tokens with
`raw`, from which line ranges follow; the builder may pick another
CommonMark/GFM parser if line ranges are more reliable. The parse runs on
the server (it cuts clusters) and its rules are shared with the web
renderer, so both agree on what a block is.

### The cut (server)

`cutClusters` (`src/server/diff/snapshot.ts`) gains a second cut for files
whose path ends in `.md` or `.markdown` (case-insensitive), after the
whitespace cut (CAR-156) and on its pieces:

1. Parse the old and new text into blocks (line ranges).
2. For each line cluster, split its added lines by the new blocks they fall
   in, and its removed lines by the old blocks they fall in.
3. Pair each old block's removed lines with a new block's added lines: the
   new block holding the most of its lines' pairs under the line pairing
   (`src/web/files/linePairing.ts`, moved to `src/shared` so the server can
   use it; `PAIR_MIN_SIMILARITY` and the caps as there). Where no line pairs,
   an old block pairs with the new block at the same position in the hunk if
   both sides have the same number of blocks, else with none.
   **The pairing keeps order and contiguity** (coordinator's call,
   2026-11-18): a cluster stays one contiguous removed range plus one
   contiguous added range, as `Cluster`, `ClusterSplit` and the
   `split-carried` event assume today. So pairings may not cross (old 1 →
   new B with old 2 → new A) and a new block's old blocks must be adjacent;
   an old block that would break either becomes a removal-only cluster.
   This keeps the change a cut, not a storage format change. A better
   pairing later (the owner: "We can always improve the pairing") may lift
   it with a format change.
4. Each new block with its paired old blocks is one cluster. An old block
   paired with none is a removal-only cluster.
5. Pieces are numbered and keyed as the whitespace cut's are, with `split`
   pointing at the uncut hunk's key, so marks on the hunk carry.

**Carries from the whitespace cut** (coordinator's call, 2026-11-18): a
piece the block cut leaves whole keeps its key, so its marks stay. A
whitespace piece (CAR-156) that the block cut splits again loses its marks
(it reads unreviewed: the safe direction) rather than a chained carry that
would change the `split-carried` format. This reaches only `.md` files
marked in the few days since CAR-156 merged (2026-11-15).

**A block with two separate edits keeps two clusters** (the owner,
2026-11-22: "show two separate edits whenever possible"). When unchanged
lines lie between two edits in one block (a long paragraph, a code fence),
git gives two hunks; the cut only splits, never merges, so the block gets
one cluster per edit, each with its own box, in both views. The block
renders once with both edits marked, its boxes stacked on its bar in
source order.

A cluster still never mixes lines of two new blocks. A whitespace-only run
inside a block stays its own cluster (CAR-156 runs first); in the rendered
view it shows with its block (see below). Above the line pairing's caps, no
lines pair, so step 3 falls back to position or none: a wrong pairing only
affects how words are marked, never coverage.

Files over a size cap the builder sets (measured; at least plannotator's
300 KiB) skip the block cut and keep today's clusters; the rendered view is
then not offered for them: the view switch still shows Rendered, greyed
out, its tooltip and accessible name saying "Too large to render" (CAR-365;
the server sends `markdownSkipped: "size"`, in the since view too). A symlink
or an LFS pointer is not a Markdown document and says nothing.

### The Rendered view (web)

A renderer `markdown` on the seam (`src/web/files/renderers/`):

- `claims`: `.md` / `.markdown`. View buttons: Rendered (default), Text.
  `units: "lines"`, `anchors: ["file", "lines"]`.
- **Compare** (unified view): the new document rendered top to bottom, with
  removal-only blocks placed where they were. Each block of a cluster gets:
  - a left bar and box: green (added), red with the text struck through
    (removed), amber (changed);
  - in a changed block, changed words marked inline (green tint for added,
    red struck for removed), from the same word diff the line view uses,
    with inline code, links and emphasis spans as single tokens;
  - a block the word diff can't apply to (a table row whose cells changed
    shape, a code fence, a heading whose level changed): old rendered and
    struck above the new;
  - the box is the cluster's existing review control, with its carry and
    reworked/reverted labels as in the line view.
- **Unchanged blocks** render at full strength. Runs of more than a few
  unchanged blocks fold into a row like the line view's context folds,
  naming the headings it hides; it expands in place. The fold row never
  hides a changed block.
- **Single** (side-by-side, an added or deleted file): each side rendered;
  in side-by-side, the old and new documents side by side on every width
  (each column its own side's marks), with boxes on the new side
  (removal-only clusters on the old). On a phone, as the line view does, the
  two columns take the width and a changed block's controls (boxes,
  cross-off, comment, chips, bubbles) sit in a slim row of their own above
  the pair. The owner (2026-11-24), on the phone's earlier fallback to the
  unified view: "when I turn on side by side, it looks the same. It should
  be showing the old vs new rendered side by side, with the changes
  highlighted, similar to what happens with code".
- **Tables**: each row is a block, rendered as a table of its own; a
  table's rows line up their columns as one table (`tableAlign.ts`), scroll
  sideways in their own box and never break a word. Content's own
  `~~strikethrough~~` reads apart from removed words (plain struck text in
  its own color; only the diff's removed mark is red and tinted).
- **No invisible change**: a change the rendering doesn't show shows its
  changed lines as source under the block (Sanitizing, below).
- **Whitespace-only clusters** in a block (CAR-156): each keeps its own
  box, a small extra box on the same bar with the `~` mark CAR-184 uses.
  With Ignore whitespace on, it is left out as in the line view.
- **Threads**: a line thread shows under the block that holds its line.
  Switching to Text shows it on its exact line.
- **Comments**: a block's comment button posts a GitHub comment on all the
  changed lines of the block's last cluster, as the owner asked
  (`start_line`..`line`, on the new side; a removal-only block's on the old
  side). A whitespace-only cluster counts as last only when the block has
  no other (coordinator's call). An unchanged block has no comment
  button (GitHub takes line comments only inside the diff); the file comment
  stays in the header as for images.
- **Find** stepping to a line in Rendered view lands on its block; a hit in
  source that isn't rendered (a link's URL) switches to Text for the view,
  as CAR-38's `useLineTargetText` does for SVG.
- **Loading**: as the Text view (principle 8).

### The since view (interdiff)

The since view compares the viewed patch set with an earlier one; what it
marks are pieces (`src/shared/pieces.ts`, `sincePieces`): runs of changed
lines, each owning lines of one full-diff cluster. Marks are stored by
line (`lines-reviewed`), so cutting a piece needs no carry.

- **The cut:** for a Markdown file, `cutRunsAtBlocks` (`src/shared/pieces.ts`)
  groups each run of one cluster's changed lines at block boundaries the
  same way (blocks of the compared patch set's text on the old side, the
  viewed head's on the new), with the same pairing, order and contiguity
  rules; `sincePieces` then makes each group a piece (and cuts the groups
  at whitespace-only runs). One function, `groupByBlocks`, does the
  grouping for both cuts. A piece already never spans two clusters; now it
  never spans two blocks either. Each interdiff cluster's lines are first
  laid out by these groups, so a removed line is keyed by the addition of
  its group (the one that replaced it) and sits by it in one piece, not by
  the cluster's first addition on a piece of its own (CAR-318).
- **The view:** the Rendered view rebuilds the since view's two sides from
  what its line view reads, the hunks and the context route over the
  whole new side (both with `from`), and reads its pieces; it shows a box per piece on
  its block, with the since view's kinds (reworked, new, reverted, removed)
  as the line view shows them; a piece of the compared patch set only (red,
  gone) shows struck with its since-only box. Unchanged-since text renders
  at full strength and folds like the full diff's. A file-level piece (CAR-297: a mode change
  reverted since) has no block: its row and box show above the document,
  as the file's other rows do, and Rendered stays (CAR-318).
- **A file only the compared patch set changed** (its changes reverted or
  dropped since, so the viewed snapshot doesn't list it: a gone file,
  `GoneFile`) is offered Rendered and Text the same way, by the since
  answer's flag for it, its pieces' since-only boxes on their blocks, the
  review's images loading, and a switch keeping the place read (its header
  sticks as any file's), its threads under their blocks (one on a line
  only the compared patch set had, CAR-256, under that removed block).
  Image is never offered there: it has no image body (`linesOnly`,
  CAR-269).
- **Comments, threads, find:** as in the full diff; a comment on a removed
  line posts on its base line, as the since line view does (CAR-217).

Anything later built for the full diff's Rendered view is built for the
since view too.

### Sanitizing

`marked` renders to HTML; DOMPurify sanitizes it with an allow-list
(no `script`, `style`, `iframe`, event handlers; `safeHref` on every link).
Images: a relative image with an image extension shows at the file's
revision, whether or not the PR changed it (CAR-268). One of the review's
changed image files loads through the blob route at the same revision, by
the file's index (CAR-38's `blobUrl`); any other through the tree route
(below), by its repo path: the new side at the head, the full diff's old
side too (a file the PR didn't change is the same at the merge base), the
since view's old side at the compared patch set's head (not the
interdiff's virtual rebase: for an image only the base changed between
patch sets, a changed block's old image is that patch set's; its text
lines stay to read, so nothing hides). An old side's srcs resolve
against where that side's Markdown file was: the full diff's against its
base path, the since view's against its path at the compared patch set
(the since hunks' `oldPath`, the interdiff's rename). The full diff's old
side also finds a renamed image by its old path; the since view's looks
images up by the head's paths, and one renamed after the patch set loads
by its old name at that patch set's head. While an
image loads it is a skeleton in its own place (busy), never a blank. A
relative image it can't load (above the repo root, not an image extension, a side its
file lacks, an LFS pointer, a submodule) shows as a still placeholder (its
icon, alt and path, "Not loaded"). A changed image has a change control
beside it (an icon button, "Show this image's change"): by default the
image shows at the revision, never its change; the control opens the
image view's own parts for that file in a dialog (before and after on one
stage with the slider or fade, side by side when the diff is; an added or
deleted one alone). It opens on the PR's change, base to head, in both
views. In the since view, when the image also changed since the compared
patch set, "Since PS n" offers the interdiff's sides as a second choice;
when it didn't (its interdiff sides are the same blob, read from the blob
route's ETags), there is no second choice ("Unchanged since PS n"), so
two identical pictures never show as a change. When that check can't
tell (a network error, a side over the size cap, no ETag), "Since PS n"
is offered: a choice that may show the same picture twice beats one
hidden that had a change to show. One control per image: a
merged block's removed and added copies of the same file share the added
one's, and an image that fails to load loses its control. The owner
(2026-11-30): "it should also include an option to load a specific image
change in this PR, though it shouldn't do it be default". Remote images are not loaded by default (a
placeholder showing the URL, click to load, http(s) only) because loading
them would tell a third party the review is open. A placeholder shows the
image's alt text before its path or URL. A removed image (a removed word
mark's, or a removed block's) loads from the old side (the base in the full
diff, the compared patch set in the since view), framed red with the
picture faded (a placeholder's words never fade); an added one is framed
green. An image that fails to load (in the since view, one missing at the
compared patch set) becomes a still placeholder ("Not at this patch set"),
never a broken image. Only an old-side image in the since view says "Not
at this patch set"; any other that fails, a remote one clicked to load
included, says "Not loaded" (CAR-318). Raw HTML blocks show as source.

**The tree route** (`GET|HEAD /api/r/<id>/tree/blob?revision=&path=[&from=]`,
CAR-268) is the one route that reads a repo path from the request, so it
keeps to these rules (`src/server/treePath.ts`, `Session.treeBlob`, each
tested by a refusal that fails without it):

- the path is a plain relative path: no leading `/`, no `.`, `..` or empty
  segment, no backslash, no control character, at most 4096 characters,
  else 400 before git is asked;
- its extension is an image type (the fixed table, no sniffing), else 415
  before git is asked;
- the commit is never the request's: the head of the snapshot `revision`
  names (409 when stale), or with `from=<n>`, patch set n's head (404 when
  there's none); a `rev`, `commit` or `oid` beside it changes nothing;
- `<oid>:<path>` is built from the checked oid and the checked path and
  goes to `git cat-file`'s stdin, never argv; only a blob of that tree is
  served (a missing path, a directory, a submodule's gitlink: 404). Git
  reads the commit's tree, never the disk, and never follows a symlink: a
  file symlink serves its link text (in the repo or out of it), a path
  through a directory symlink is no entry (404);
- a `%2e`-encoded climb is decoded before the check (400); a `:` in the
  path is part of the path, never another commit; the access key applies
  (401 without it);
- the blob route's answer: the size cap (413), a strong ETag and an
  immutable cache on a 200 or 304 only, nosniff, and an SVG's sandbox CSP.

The blob route still never reads a path from the request.

**No invisible change.** Sanitizing drops source the rendering never
shows: an HTML comment (a known prompt-injection channel in README and
AGENTS.md files), a script, a style or class attribute. When a changed,
added or removed block's rendering doesn't show its change (DOMPurify
removed anything from that block's source, on either side; a word mark
holds a character that prints as nothing or not as itself (a zero width,
a tag character, a bidi control, a soft hyphen, a no-break space: the
line view's hidden characters), looks empty, or looks as the mark beside
it does but for an attribute (a link's target or title, an image's alt);
the old blocks look as the new ones do, attributes ignored, loaded images
by path, whitespace collapsed as the browser does; or a unit's changed
lines are all blank), its changed source lines show under
the rendered block, always (no toggle): monospace rows as the line view's
(`-` red struck, `+` green, word marks, hidden characters drawn whatever
the setting), with an icon "Not visible when rendered". Unified and side by side (each column its own side), full diff
and since view; on a phone the rows scroll inside their own box. The boxes
stay where they are: coverage is unchanged.

## Left to the builder

- The parser (marked's lexer or another), as long as line ranges are exact
  and the server and web agree.
- The size cap for the block cut (measured, see above), and the CPU guard for
  the cut's pairing (as `ALIGN_*` caps, a ratio test per CLAUDE.md).
- Exact styles, from the tokens; the fold threshold.
- Whether removal-only blocks in the unified view sit before or after their
  neighbour when position is ambiguous.

## Tests that must exist

- Unit: the cut on hand-made Markdown pairs (a word change in one list item
  of five; a paragraph split in two; a deleted section; a table row change;
  a change inside a code fence; a whitespace-only change in a paragraph).
  Every changed line in exactly one cluster (a property test over random
  Markdown edits).
- Unit: carry: marks on an uncut hunk carry onto its block pieces.
- Unit: sanitizing (script, `javascript:` link, `onerror`, remote image)
  fails without the sanitizer.
- e2e (desktop + phone): Rendered by default; tick a block, the same cluster
  is ticked in Text; a comment on a block posts start_line..line; fold row;
  switching views keeps ticks; loading state.
- Coverage pin: renderer state never feeds `buildReviewView` (as CAR-38).
- Gallery PR: a Markdown case (README edits: list items, a table row, a
  split paragraph, a code fence, a deleted section).

## Mockups

Desktop and phone mockups: linked from the CAR-167 ticket.
