# Split and merge clusters (cluster layout) — design

CAR-240. Status: draft for the owner's review, 2026-11-22.

## Why

Owner, 2026-11-22:

> I'd like us to work on the ability to split clusters into parts. There is
> partial support for this already, when an interdiff can mark parts of a
> cluster as reviewed. I'd like it to be something much more core to how the
> system works. […] the manual splitting of a cluster should be hidden
> between an "activate advanced features" flag in the settings, since most
> people don't need it. But I'd like us to be able to split any cluster into
> several, or merge any set of clusters into one. Only condition on a
> cluster is that it must be contiguous. […] I can mark lines of code, and
> then click a "split cluster" button. It then turns these lines into a
> separate cluster, and the cluster it contained becomes split in the middle
> into one or two more clusters. This needs to be supported by the MCP as
> well, so I can ask the AI to do it for me (cluster splitting by MCP
> doesn't require the advanced feature toggle).

Later in the same conversation: clusters never overlap ("to make things
simple"); splits and merges carry forward to new patch sets where possible;
and one invariant above all:

> No matter what cluster splits the user or the AI makes, it's impossible
> for a changed line not to appear in the PR diff. If the AI mistakenly
> forgot to mark a cluster - it will still appear. Even if a malicious user
> tries to hide a change, I want it to be impossible.

Today a cluster is exactly one `git diff -U0` hunk, cut at its
whitespace-only runs (CAR-156). A long hunk is one checkbox, however many
separate things it does, and two hunks that are one idea are two. The
reviewer should be able to shape the units they review, by hand or by
asking their agent, and later features (AI groupings, CAR-34/35) build on
the same layer.

## Goals

- Any line cluster can be split into several, and any run of adjacent
  clusters merged into one, in one file.
- By hand in the file view, behind a new **Advanced** setting.
- By the reviewer's agent through the MCP, with no setting needed.
- The layout shows everywhere clusters show: the full diff, the since
  view, the clusters progress unit, Home, MCP `progress`.
- Layouts carry to the next patch set where the lines they cut at still
  exist.
- **The invariant** (below) holds whatever is stored, and tests prove it.

## Non-goals

- Overlapping clusters (owner: disallow for now).
- Clusters of only unchanged lines: impossible by construction (below).
- Groups across files, ordering, labels or summaries on clusters
  (CAR-34/35/37: they build on this later).
- The AI splitting on its own initiative: only when the reviewer asks it.
- Splitting file-level clusters (rename, mode, binary, submodule): they have
  no lines and stay one each.

## Anti-goals

- Any stored layout, however malformed or malicious, that hides a changed
  line, drops it from the counts, or shows it as reviewed when no human
  marked it.
- A layout that breaks when the diff algorithm or the default split changes
  (CAR-88 histogram, a future CAR-156-like rule).
- Review data that grows with the PR's size rather than with the edits made
  (principle 3).

## The invariant, and how it is enforced

**Every changed line of the comparison appears in exactly one cluster,
unreviewed until a human marks it, whatever layout is stored.**

1. **Lines come from git, never from stored data.** The set of changed lines
   is the snapshot's, computed from the diff as today. A layout holds no
   lines: only boundaries.
2. **The assignment is total.** The display order is built from git's
   changed lines and holds each exactly once (checked, not assumed: a
   display order that doesn't is replaced by git's own order). Boundaries
   only cut each run's removed lines and its added lines, each a sequence
   in its own order, at monotone points, so every line lands in exactly
   one cluster.
   There is no code path where a line belongs to none.
3. **Bad entries are dropped, one by one.** A cut or join that doesn't
   parse, names a line out of range, or names a line that isn't changed is
   ignored. Dropping one only moves a boundary: two clusters join or
   separate, never fewer lines.
4. **Marks live on lines and come only from humans.** A layout event carries
   no state; the fold never derives a mark from it. Splitting or merging
   never marks or unmarks anything: the lines keep the marks they had, so a
   merged cluster of one reviewed and one unreviewed part shows partly
   reviewed. AI-written events (`by: "ai"`) already can't change state;
   that rule extends to layouts.
5. **Coverage is counted from the lines.** A layout cluster is reviewed only
   when every one of its lines holds a human mark (or a carry of one).
   Progress line totals don't change with the layout; the clusters unit
   counts layout clusters, each done only on its lines.
6. **Tests that try to break it:**
   - A property test (fast-check) feeding thousands of random and hostile
     layouts (negative, huge, duplicate, non-numeric rows, unchanged lines,
     another file's lines, thousands of cuts), under random pairings and
     realignments of the removed lines, into real diffs: every changed
     line appears exactly once, totals equal git's, nothing reads reviewed
     without a human mark.
   - The web's markable property test (`markable.property.test.tsx`)
     extended: every layout cluster shown has its box, and every changed line
     is in a shown cluster.
   - An e2e test that writes forged `cluster-layout` events straight into
     the progress ref (as a malicious user could) and checks the page still
     shows every changed line, unreviewed.
   - An MCP test: an agent splits and merges, and no line's mark changes.

A known limit, unchanged by this work: anyone who can write a reviewer's
progress ref can forge that reviewer's human marks. A layout can only group
lines oddly.

## Approaches

Discussed with the owner, 2026-11-22.

- **A. Layout as a layer over git's hunks (chosen).** Git's hunks stay the
  unit marks are stored on; the layout only groups changed lines; a tick on a
  layout cluster writes line marks on the hunks under it. Lines always come
  from git, so the invariant holds by construction.
- **B. Layout clusters become the real unit.** Each layout cluster gets its
  own key and marks are stored on it. Same look on screen, but every key-based
  part (carries, the whitespace split, since-view pieces, Home) is reworked,
  marks must be translated on each re-split, and the invariant needs a runtime
  check that the clusters exactly cover git's lines. Rejected: more risk to
  coverage for the same behaviour.
- **C. No clusters, marks per line only.** Far bigger rewrite than asked.

The owner worried that A could break when the hunk algorithm or the default
split changes, and that B might store a lot. Answer, and part of the
decision: the layout is stored as **line numbers in the patch set's two
commits** (which never change), not as hunk keys, and a run the reviewer
has cut is stored with all its cuts (see Model for how gaps work). A new diff algorithm or default
split can't reshuffle a stored layout. If it moves an unchanged line so a
cut no longer fits, that cut is dropped (rule 3). Storage is per edited file
and small (Measurements). Owner: "I think I'm good with option A, although
this feels like a delicate decision with implications I can't yet
understand. I agree A guarantees it better."

**Realignment** (owner, 2026-11-24: "in the future, I also want to support
manual/AI driven matching, so I can realign a renamed function and restore
order to my diff. I'm worried about how this interacts with the concept of
a Position […] A realign might break all the cluster splits."). A spike
(throwaway model on real `git diff` output) found the first draft's
two-sided position `[o, n]` fragile, and not only against realignment:

- Today's pairing already reorders a hunk on screen (`pairOrder.ts`). Old
  `alpha, beta, gamma` → new `alpha', xray, gamma'` shows alpha-, alpha+,
  beta-, xray+, gamma-, gamma+. A stored "after old alpha, after new xray"
  makes both clusters scattered on screen. A pairing change (CAR-130,
  CAR-221) could do this to stored layouts.
- A deleted block split off as its own cluster, then realigned next to its
  moved copy, sits inside another cluster's rows while counted apart.

Anchoring each boundary to the row after it, in display order, fixes both:
clusters are contiguous on screen whatever the matching, and a split
inside removed lines moves with them. Owner, 2026-11-24, on the new-side
anchor first proposed: "doesn't that mean we can no longer split a remove
cluster into subclusters?" Row anchors keep that, and keep it through a
realignment. Realignment doesn't need to be designed first: all it must
answer for this feature is where each removed line shows, which it has to
answer anyway. Its own open edges: a move to another file (per-file
layouts can't make that one cluster; that is review groups, CAR-34/35),
and whether an identical moved line still needs review (assumed yes, Model).
A second spike (2026-11-30) modelled realignment as Beyond Compare does it
and found it can change which lines are changed; see Model, "When matching
changes", and the document on CAR-32.

## Model

Revised 2026-11-24 after a spike on realignment (see Approaches,
"Realignment"): cuts are anchored to rows. Revised again 2026-12-07 (owner
QA 3): a cut is two-sided, anchored to a row on each side, so a split is
always exactly the pick (owner: "The scissors should cut what I ask
exactly. If necessary, it should perform multiple cuts in the background,
but it should be exactly what I see. This needs to be true in side-by-side
as well as in unified. Why can't we make both create the right split
exactly as seen?"). Nothing had shipped, so the earlier one-sided format
was replaced, not migrated.

**Row.** A changed line of the file, named by its side and line number in
the patch set's base or head: `["n", 42]` (added, head line 42) or
`["o", 17]` (removed, base line 17). These never change for a patch set.

**Display order.** The order the view shows a file's rows in. Its spine is
the new file's order; each removed line sits where the current matching
shows it: today git's place, rearranged inside a hunk by line pairing
(`pairOrder.ts`); later, wherever realignment puts it (CAR-31/32/33). Built
from git's changed lines, it holds each exactly once (rule 2).

**Runs and gaps.** In display order, changed rows with no unchanged line
between them form a **run**; unchanged lines between runs are a **gap**.

**Sides of a run.** Inside a run, the removed lines and the added lines
are each a sequence of their own, in line order. The display order
interleaves them (a pair reads together) but keeps each side's order.

**Cut.** A two-sided boundary in one run: a split point in its removed
lines and one in its added lines, at once. Stored as `{ o, n }`: the
first removed line after it (its base line) and the first added line
after it (its head line), `null` for a side whose lines are all before it
(the run's end there). A cut whose sides are the run's first lines (nothing
before it) is the run's **marker** (below). A run's cuts are a chain,
monotone on both sides, so a **cluster is a range of a run's removed lines
plus a range of its added lines**, either of which may be empty. Every
default piece is already of that shape. A removed line's cut moves with
it: split a deleted function in two and realign it next to its moved copy
later, and the split holds.

**Join.** `{ after: rowA, before: rowB }`: names both sides of the gap it
closes, so that gap no longer separates its two clusters. Valid only while
A and B are changed rows, adjacent in display order with only unchanged
lines between them; otherwise it does nothing (owner, 2026-11-29: "I'm
worried about how we carry over the clusters, and I imagine e.g. a Join
that spanned 2 lines suddenly spanning 20"). Joins are strict and cuts are
robust, on purpose (owner agreed 2026-11-30): a cut that drifts only adds a
boundary near where it was put, so clusters get finer; a join that drifts
would merge what nobody chose to merge, so it drops instead.

**Undo, not stacking** (owner, 2026-11-29: "Joining split cluster resets
the split; splitting a joined cluster resets the join"). Joining at a
stored cut removes the cut; splitting at a stored join removes the join;
an edit that leaves a run's boundaries at its defaults stores nothing for
that run. A boundary never holds both a cut and a join.

**Boundaries.** Clusters are cut at:
- every gap, unless a join names both its sides;
- inside a run, at its stored cuts when the layout holds any cut in that
  run; a run with no stored cut takes the default split (today's
  whitespace-run cuts).

**Layout.** For one file in one patch set: the sets of `cuts` and `joins`.
In a run, the lines between two consecutive cuts on each side form one
cluster; the page shows a run **cluster by cluster**, each cluster's rows in
the display order (pairs read together), so every cluster is **contiguous
on screen** by construction, in unified and in side by side alike (side by
side builds its rows per cluster). No cluster is ever only unchanged lines
(a stretch with no changed row makes none), and no two overlap. A cluster
that spans a gap shows the gap's unchanged lines inside it.

Why boundaries at gaps are implicit (builder check, my call): a stored
layout then names only what the reviewer or agent changed. A new hunk in a
later patch set is its own cluster, never folded into an old, ticked one,
and a lost join only separates two clusters again. Still independent of the
diff algorithm where it matters: a run the reviewer cut keeps exactly the
reviewer's cuts, and a new default split never touches it.

**Valid entry** (checked on read; an invalid one is dropped, rule 3): its
rows parse, are in range, and are changed lines on their sides; a cut's
two sides are in one run, and it isn't at the run's end on both. A cut
that crosses one of its run kept before it (before it on one side, after
it on the other) is dropped too, so a run's cuts stay a chain. Duplicates
collapse, and a cut that falls where a boundary already is changes
nothing.

**When matching changes** (a pairing update such as CAR-130 or CAR-221, and
later a realignment, CAR-31/32/33). The layout takes as input the file's
changed rows, their display order and their pairs, and nothing else, so it
works whatever produces them:
- A cut follows its rows wherever they are shown, and is dropped if one
  stops being a changed row (clusters only get coarser there).
- A join applies only while its two rows are adjacent changed rows with a
  gap between them; otherwise it is dropped (the clusters separate).
- Every changed row lands in exactly one contiguous cluster for any row
  list and order (rule 2). A spike on 20 realignment cases (2026-11-30)
  held this in every one, whether a realignment re-pairs lines or
  re-diffs them.

The owner showed (2026-11-29, 2026-11-30) that a realignment can change
which lines are changed, not only where removed lines show. How
realignment handles that is its own design, left for when it is built
(owner, 2026-11-30: "this feature and the realignment are tied closely
together, but this feature is more important … we'll have to solve this
problem when we get to it"). The spike's findings, cases and suggestions
are kept on CAR-32. The one constraint this feature relies on is
principle 2: whatever realignment does, every line git shows as changed
stays a line to review.

**Writing a run's cuts.** A run's stored cuts are its whole set: the first
edit that cuts inside a run stores every boundary showing there at that
moment (its default whitespace cuts included), so from then on the run is
the reviewer's, whatever the default does later. The marker (a cut with
nothing before it) marks the run as the reviewer's without adding a
boundary (the gap above it is decided by its join); it is stored only when
the run's set is empty, so a run merged back into one cluster stays one
(planning, 2026-12-01).

**A split is exact** (owner, 2026-12-07). Any pick, in unified or side by
side, by line numbers or a text selection, is a contiguous range on each
side of each run it touches (the display order and the side-by-side rows
both keep each side in order). The split makes exactly that set one
cluster: it puts a cut at the pick's two edges, removes the cuts inside
it, and moves a cut that crosses it (before it on one side, after it on
the other). Which edge wins is fixed: a cut that is before the pick's
start on either side moves to the start (its sides taken as the lesser
of its own and the start's), so its lines past the pick on the other side
go to the cluster after the pick; any other crossing cut moves to the
pick's end (the greater of its own and the end's). Unpicked lines stay with the cluster
they were in, as far as the order allows. A side the pick has no line on
in a run splits where the view showed the pick: the lines of that side
shown before the picked rows stay before, those after stay after. The page
sends where they were drawn (the last line of each side above the pick and
the first below), so that holds with Ignore whitespace's order, in side by
side, and in every hunk of a pick across hunks. Across
hunks a pick joins them, as before; each hunk's part is exact.

**Default layout.** A file with no stored layout shows today's clusters
(hunks cut at whitespace runs) and follows whatever the current algorithm
is.

**Authorship.** Each cut and join records who made it: the human, or the
agent's name, as data (principle 1). Nothing on screen shows it: a cut or
join made by hand or by an agent looks exactly like a default boundary
(owner, 2026-11-29: "a manual/ai cluster split/join should be
indistinguishable from a native one. They should look the same").

**Whitespace-only.** A layout cluster whose every line is whitespace-only
change is flagged `whitespaceOnly` (the quiet row with "Ignore whitespace"
on); a mixed one is a normal cluster.

**File-level clusters** stay as they are, outside every layout.

## Marks

Review marks are stored per line only, never per cluster (CAR-373, built
first; owner, 2026-11-30: "store review marks as by-line only, never by
cluster. Clusters become a visual indicator, not a stored progress
artifact"). So this feature adds no mark event and no mark translation:

- **Ticking a cluster** writes line marks for its lines, like any other
  mark. A split or merge changes no mark: marks stay on their lines, and
  each cluster's state is read from its lines when the file is shown.
- **A cluster's state** is computed from its lines: reviewed when all are
  reviewed or crossed off with at least one reviewed, crossed off when all
  are crossed, else unreviewed with its marked lines showing.
- **Crossing off** works the same; a reason for crossing part of what used
  to be one hunk follows CAR-373's rules.
- **Carried** marks carry by line (CAR-373), whatever the layout.

## Patch sets and carries

- A layout belongs to one patch set. Edits are refused on earlier, read-only
  patch sets, as marks are.
- **A head that isn't a patch set yet** (a new push the reviewer hasn't
  acted on, or no PS1): a layout edit, the reviewer's or an agent's, starts
  the patch set the way a first mark does (`ensurePatchset`, same commit),
  and the carried layout is previewed on the unstarted head the way carried
  marks are (`overlayCarries`), so nothing reshapes when the first write
  lands. Home and MCP `progress` count the same clusters before and after.
- **Carry.** When the next patch set starts, each file's layout is carried in
  the same commit as the `carried` events: each entry's rows map through
  the interdiff's line maps (head to head for an added line, base to base
  for a removed one; identity when the base didn't move). A two-sided cut
  is kept only when both its sides still separate the same lines: each
  side's first line after it maps onto a changed line of one run (a side
  at its run's end: that side's last line maps onto the run's last line on
  that side), and the cut still falls inside that run; otherwise it is
  dropped (its two clusters join), as is one that would cross a cut kept
  before it. A run whose cuts all drop keeps its marker, so it stays one
  cluster. Dropping is always safe: it only joins clusters, never hides a
  line. "The same lines" is read on the lines the cut had: a line new in
  the next patch set right at the cut falls before it (the source's lines
  stay apart exactly as they were), so the cut isn't dropped for it. A join is kept only if both its rows map and are still
  adjacent changed rows with only a gap between them; otherwise it is
  dropped (its clusters separate), so a join never grows to cover lines
  the reviewer didn't join. New hunks are their own clusters
  (gaps are boundaries by default). A file whose cuts and joins all drop
  goes back to the default layout.
- Carried layouts are written once, `by: "auto"`, and only from a layout a
  human or AI made; nothing is invented.

## Storage

New progress events (`docs/review-data-storage.md`, Events, to update in the
same change; read `docs/gitdb-design-principles.md` first):

| Event | Fields |
|---|---|
| `cluster-layout` | `patchset`, `path`, `cuts`: a list of `{ o, n, by }` (`o`, `n`: the first removed and added line after the cut, or `null`); `joins`: a list of `{ after: row, before: row, by }`; a row is `["n" | "o", line]`; `by` `"h"` or an agent name; or `null` for both (back to the default layout). The whole layout of that file; the latest per (`patchset`, `path`) wins. Event `by: "human"` or `"ai"` (with `agent`), whoever made this edit. |
| `layout-carried` | `from`, `to`, `files`: list of `{ path, cuts, joins }` (as carried, already filtered, authors kept). `by: "auto"`, in the `patchset-started` commit. |

Write rules (in `validateForWrite` and `parseEvent`, tested):
- `cluster-layout` is `by: "human"` or `"ai"`, never `"auto"`; `layout-carried`
  only `"auto"`.
- Neither carries a state field; one that does is dropped.
- `cuts` and `joins` are arrays of at most 2,000 entries in all; a cut's
  `o` and `n` each a positive integer or `null`, not both `null`; a join's
  rows a side (`"n"` or `"o"`) and a positive integer; and `by` a short
  string.
  Anything else drops the event (the file shows its default layout). Read-time
  validity against the diff (Model) drops single entries.

**Measurements** (principle 3; measure when built and record in the storage
doc): about 200 bytes per `cluster-layout` plus ~10 per cut. Ten edited
files in a review: ~2–3 KB before compression. One `layout-carried` per
patch set. Nothing is written for files the reviewer never edits, so cost
grows with edits, not with PR size.

## Server

- Shape (planning, 2026-12-01): `FileView.clusters` stay the snapshot's
  hunk pieces and the stored layout rides alongside as `FileView.layout`;
  one shared function turns them into layout clusters on server and page.
  A layout cluster's box sends one change per underlying piece through the
  existing states API. The only new endpoint is the layout write.
- The snapshot stays as today. A new pure module (`src/shared/layout.ts`)
  takes a file's changed rows in display order and a layout, drops invalid
  entries, and returns the clusters, each with its rows. Shared, so server
  and web agree, and the property test exercises the one function.
- `FileView.clusters` become layout clusters. Each keeps the fields the web
  renders today (old/new ranges, lines, state, marked lines) and adds its
  rows and `layout: "default" | "custom"` (builder's call on the exact shape and on the layout cluster's id, which
  must be stable while its cuts don't change).
- Mark writes from a cluster's box are line marks (CAR-373).
- New endpoints write and reset a file's layout (the latest patch set only,
  409 otherwise, as other writes).
- Home's progress and MCP `progress` count layout clusters.

## UI

### Advanced setting

A new **Enable Advanced Features** switch in Settings (icon + label,
tooltip "This enables features you usually won't use, and clutter the UX,
but instead delegate to your AI, e.g. splitting clusters manually"; owner,
2026-12-06), stored like the other view settings (per browser,
`viewSettings`, key `crb.diff.advanced`). My call: per-device, like every
other switch there.

Off (the default): no split, merge or reset controls. Custom layouts
(the reviewer's earlier ones, an agent's) still show: they are review
data, and the invariant doesn't depend on the setting.

### Splitting

The reviewer picks lines as they do for a new comment (line numbers, or a
text selection). With Advanced on, the selection bar gains a **scissors**
button, "Split cluster". The picked rows become exactly one cluster
(Model, "A split is exact"), and the clusters they cut through are
trimmed. Picking across two clusters makes the picked part one cluster, a
split and a merge at once.

**Unified:** the cluster is the picked lines. Old 13–15 picked alone in a
five-pair rewrite (o12–o16 shown before n12–n16) gives [o12] [o13–15]
[o16 n12–16], exactly as unified showed it.

**Side by side** (owner, 2026-12-06, "I agree with (b)": split by the rows
you see). A pick in side by side, by line numbers or a text selection in
either column, takes the rows it covers, from the first row holding a
picked line to the last, and every changed line on them, both columns:
that set is the cluster (owner, 2026-12-07: "exactly what I see"). The
other column's lines on those rows show outlined (dashed, apart from the
pick's wash) before the scissors is pressed; they are never picked, so
Comment still acts on the picked lines. Rows 13–15 of the five-pair
rewrite give [o12 n12] [o13–15 n13–15] [o16 n16], every pair intact.
Scratch #15 (old 12–19 → new 19–23, rows o12|n19, o13, o14, o15, o16,
o17|n20, n21, o18|n22, o19|n23), old 16–18 picked: the cluster is o16,
o17, n20, n21, o18, n22, and the rest stays [o12–15 n19] [o19 n23].

```
before                                after "Split cluster" on 14–16
☐ ┃ 12 - old line                       ☐ ┃ 12 - old line
  ┃ 12 + new line                         ┃ 12 + new line
  ┃ 13 + new line                         ┃ 13 + new line
  ┃ 14 + picked ─┐                    ☐ ┃ 14 + picked   (seam above)
  ┃ 15 + picked  │ [✂ Split] [💬]       ┃ 15 + picked
  ┃ 16 + picked ─┘                        ┃ 16 + picked
  ┃ 17 + new line                     ☐ ┃ 17 + new line (seam above)
```

### Merging and resetting

Merging is the same scissors: pick lines across both clusters (touching,
or with unchanged lines between, even across hunks) and press "Split
cluster"; the picked part becomes one cluster, so the boundaries inside it
go (owner, 2026-12-06: "The "Merge clusters" button is unnecessary. If I
want to merge, I'll mark both clusters and click the scissors button").
There is no join button on the page; the MCP `merge` tool and the
server's `merge` op stay, for agents. A merged cluster spanning a gap
keeps the gap's context rows (and their "⋯ N lines" fold) inside its bar.

Splitting where a join is removes the join, and splitting across a cut
removes the cut (Model, "Undo, not stacking"). The server's `split` takes
a range in the layout's order (`from`, `to`: what unified shows; the MCP
tool's form) or the picked rows themselves (`rows`, with `before` and
`after`: the view's last line of each side above the pick and first below
it, where a side the pick lacks splits; the page's form, in both views).

In the file header, a **reset** button (Advanced on, custom layout only)
returns the file to the default layout. Resetting writes `cuts: null`; no
mark changes. (Owner, 2026-11-29: first "Reset is unnecessary", then "Let's
keep the reset file option (on advanced)".)

No divider of its own: a boundary the reviewer or an agent made draws
exactly as a default boundary does, each cluster its own box and rail,
with the seam (CAR-235) where two same-coloured clusters touch and nothing
more (owner, 2026-12-06: "The manually split clusters should look the same
as the split clusters that naturally occur in a new file. I don't think
we need custom UI for it"). The same in the since view and in rendered
Markdown (Model, "Authorship").

**Rendered Markdown, a cluster joined across unchanged blocks** (owner,
2026-12-06, "I agree, (c) definitely"): one block, as the Text view draws
it. Its one box is on its first part; one bar, in the cluster's review
state (the Text view's rail colour), runs from its first part to its last,
through the unchanged blocks between (folded as "N unchanged" when long, as
the rendered view folds them), which stay untinted, since they are
unchanged.

### Phone

Lines are picked by tapping numbers (as today); the bar's scissors are a
40 px target. A split adds no row and doesn't widen the page.

```
┌──────────────────────────┐
│ ☐  12 - old line         │
│    12 + new line         │
│    13 + new line         │
│ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ [⧉]  │
│ ☐  14 + picked           │
│    15 + picked           │
│    16 + picked           │
│ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ [⧉]  │
│ ☐  17 + new line         │
└──────────────────────────┘
```

### Since view

The since view's pieces are also cut at the layout's cuts: a piece crossing
a cut shows as two, each with its box. (My call: the reviewer's units hold in
every view.) Each piece's lines group by their layout cluster, in the
clusters' order; with two-sided cuts the layout's clusters are already in
order on both sides, so named lines always group in order (only the
compared patch set's removed lines, placed by their partners, can still
need the neighbour rule). The layout cut runs on the since view's own
pieces (a removed line kept with the added lines it pairs with, CAR-429)
and wins over them: when the reviewer's layout puts a removed line's base
row in another cluster than its partner, the pair shows as two pieces,
each in its cluster. No line is lost; each piece is read and marked on its
own.

A split picked in the since view names the snapshot's rows; its range on
each side can hold snapshot lines the since view doesn't show (unchanged
since the compared patch set). They go in the new cluster too: among the
lines the since view shows, the cluster is exactly the pick.

The compared patch set's removed lines are no rows of the layout. Each
goes in the layout cluster of the added line it pairs with (the pairing
the word highlights use), so an old line sits with its replacement; an
unpaired one takes its neighbour's (the line before it on its side, else
after). The pairing is the view's own: over the whole hunk, with the
view's word-step budget, so a line the view leaves unpaired (a big hunk
past the budget) is unpaired here too; where following the pairs would
put a side's lines out of order, the neighbour rule applies. (Owner, 2026-12-06: "Yes, definitely. It's extremely confusing
when I see the markings of changed tokens inside the line, but the
side-by-side doesn't match the actual lines that are compared.")

### Inline pairing

Pairing (CAR-30), and later realignment, is computed first, on git's
hunks, and sets the display order the layout cuts. It doesn't depend on
the layout, so there is no loop. A pair can straddle a cut: its two lines
sit in neighbouring clusters, and the word highlighting still shows.
(Revised 2026-11-24, my call: the first draft paired within each layout
cluster, which would make the display order depend on the cuts that depend
on it.)

## MCP

New tools for the attached agent (its token, like the others; usable at
any time, not only while holding a question; no setting needed):

- They act on the review's latest head (starting its patch set on a
  write, as above), the head the page offers; the reviewer looking at an
  older patch set sees the agent's edit on the latest one.
- **`clusters`**: per changed file of the latest head, its clusters:
  an id, its rows in display order (as inclusive old and new line
  ranges), changed line counts, reviewed and crossed lines, and whether the
  file's layout is default or custom.
- **`split`**: a file `path` and two rows, `from` and `to` (each a side,
  `LEFT` or `RIGHT`, and a line): the rows from one to the other in display
  order become one cluster (the bar's scissors). Refused with a reason
  when a row isn't a changed line or `to` comes before `from`.
- **`merge`**: a `path` and the ids of two or more adjacent clusters (no
  gaps in the run; refused with the missing ids otherwise). Merging across
  a stored cut removes it, as in the UI.
- **`reset`**: a `path`, back to the default layout.

Each write returns the file's clusters after it, is stored `by: "ai"` with
the agent, and never marks anything. Descriptions tell the agent to change
layouts only when the reviewer asks.

## Docs and gallery

- `docs/review-data-storage.md`: the two events, write rules, carry,
  measurements.
- `docs/product-rules.md`: the invariant as stated above, and the Advanced
  setting.
- `docs/faq.md`: why a review's cluster count can differ from the hunk
  count.
- Gallery PRs: a long hunk that does several things (worth splitting), and
  a two-patch-set case whose second push moves lines around a cut (for
  carry).
- CAR-36 (one group per line) agrees with this layer; note it there.

## Left to the builder

- The layout cluster's id and the exact API shapes.
- Which neighbouring line a cut maps by in a carry.
- Keyboard shortcuts for split and join, if any.
- The fold order between `layout-carried` and a later `cluster-layout`
  (latest wins is the intent).
- How the page learns of an agent's layout change (the existing poll is
  enough if it's within its interval).
