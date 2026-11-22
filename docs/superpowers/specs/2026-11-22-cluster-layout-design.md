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
   lines: only cut positions.
2. **The assignment is total.** A pure function puts each changed line in the
   cluster between the two boundaries around it. Every line falls between
   some two boundaries (the file's start and end always are), so it lands
   in exactly one cluster. There is no code path where a line belongs to
   none.
3. **Bad positions are dropped, one by one.** A cut or join that doesn't
   parse, is out of range, is out of order, sits in the wrong place (a cut
   in a gap, a join in a run) or splits an unchanged line from its other
   side is ignored. Dropping one only moves a boundary: two clusters join
   or separate, never fewer lines.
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
     layouts (negative, huge, unsorted, duplicate, non-numeric cuts, cuts in
     another file's range, thousands of cuts) into real diffs: every changed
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

## Model

**Position.** A place between two rows of a file's diff: `[o, n]`, "after
old line `o` and new line `n`" (1-based line numbers of the patch set's
base and head; `0` is the file's start). Old lines `≤ o` and new lines
`≤ n` are before it.

**Runs and gaps.** A file's changed lines form **runs** (git's hunks: changed
lines with no unchanged line between them), separated by **gaps** of
unchanged lines.

**Boundaries.** Clusters are cut at:
- every gap, unless a stored **join** spans it (a position inside the gap);
- inside a run, at its stored **cuts** when the layout holds any cut in
  that run; a run with no stored cut takes the default split (today's
  whitespace-run cuts).

**Layout.** For one file in one patch set: the lists of `cuts` (positions
inside runs) and `joins` (positions inside gaps). Changed lines between two
consecutive boundaries form one cluster. No cluster is ever only unchanged
lines (a stretch with no changed line makes none), and no two overlap.

Why boundaries at gaps are implicit (builder check, my call): a stored
layout then names only what the reviewer or agent changed. A new hunk in a
later patch set is its own cluster, never folded into an old, ticked one,
and a lost join only separates two clusters again. Still independent of the
diff algorithm where it matters: a run the reviewer cut keeps exactly the
reviewer's cuts, and a new default split never touches it.

**Failures, all safe:** an invalid cut is dropped (its run's two clusters
join); an invalid join is dropped (its gap separates the clusters again).
Either way, every changed line stays in exactly one cluster.

**Valid position** (checked on read against the diff; an invalid one is
dropped, rule 3):
- `o` and `n` are integers within `0 … lines` of their side;
- both coordinates are non-decreasing along the list, and no two cuts are
  equal;
- it doesn't split an unchanged line: for every unchanged pair (old `x`,
  new `y`), `x ≤ o` exactly when `y ≤ n`.

A cut must lie inside a run and a join inside a gap. Inside a run, any
`o` within its old range and `n` within its new range is valid. A cut can therefore separate removed from added lines, or cut
through either. **Contiguous** means contiguous on each side: a cluster is
one run of old lines and one run of new lines. A cluster that spans
several hunks includes the unchanged lines between them, shown inside it.

**Normal form.** On write, a join is stored as the position just after the
gap's first unchanged line. All positions in a gap mean the same thing.

**Writing a run's cuts.** The first edit that cuts inside a run stores that
run's whole set of cuts as shown at that moment (its default whitespace
cuts included), so from then on the run is the reviewer's, whatever the
default does later.

**Default layout.** A file with no stored layout shows today's clusters
(hunks cut at whitespace runs) and follows whatever the current algorithm
is.

**Authorship.** Each cut and join records who made it: the human, or the
agent's name. Edits elsewhere in the file keep each one's author, so an
agent's cut keeps its sparkle until someone removes it (principle 1).

**Whitespace-only.** A layout cluster whose every line is whitespace-only
change is flagged `whitespaceOnly` (the quiet row with "Ignore whitespace"
on); a mixed one is a normal cluster.

**File-level clusters** stay as they are, outside every layout.

## Marks

- **Ticking a layout cluster** writes, for each hunk-cluster under it, its
  new set of marks through the existing writer, which already stores a
  whole `cluster-state` when the marks cover every line of the hunk in one
  state, else `lines-state`. So a split hunk whose parts are all ticked is
  stored whole and carries to the next patch set like any hunk (builder
  check). No new mark event.
- **Crossing off** works the same; a reason is kept when a whole hunk is
  crossed, as today. (My call: a reason for crossing part of a hunk is a
  later change, as it is for since-view pieces now.)
- **A layout cluster's state** is computed from its lines: reviewed when all
  are reviewed or crossed off with at least one reviewed, crossed off when
  all are crossed, else unreviewed with its marked lines showing (as a
  partly marked cluster shows today).
- **Carried** marks show as today, per line.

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
  the same commit as the `carried` events: each cut maps through the
  interdiff's line maps (head to head for `n`, base to base for `o`;
  identity when the base didn't move). A cut whose neighbouring line on
  either side changed or vanished, or that is invalid in the new diff, is
  dropped (the run's two clusters join); a join that no longer lies in a
  gap is dropped (the clusters separate). New hunks are their own clusters
  (gaps are boundaries by default). A file whose cuts and joins all drop
  goes back to the default layout. (Which neighbouring line a cut maps by is the
  builder's call: the line just before it on each side, else just after at
  the file's start.)
- Carried layouts are written once, `by: "auto"`, and only from a layout a
  human or AI made; nothing is invented.

## Storage

New progress events (`docs/review-data-storage.md`, Events, to update in the
same change; read `docs/gitdb-design-principles.md` first):

| Event | Fields |
|---|---|
| `cluster-layout` | `patchset`, `path`, `cuts` and `joins`: lists of `{ at: [o, n], by }`, `by` `"h"` or an agent name; or `null` for both (back to the default layout). The whole layout of that file; the latest per (`patchset`, `path`) wins. Event `by: "human"` or `"ai"` (with `agent`), whoever made this edit. |
| `layout-carried` | `from`, `to`, `files`: list of `{ path, cuts, joins }` (as carried, already filtered, authors kept). `by: "auto"`, in the `patchset-started` commit. |

Write rules (in `validateForWrite` and `parseEvent`, tested):
- `cluster-layout` is `by: "human"` or `"ai"`, never `"auto"`; `layout-carried`
  only `"auto"`.
- Neither carries a state field; one that does is dropped.
- `cuts` and `joins` are arrays of at most 2,000 entries in all, each
  `at` a pair of non-negative integers and `by` a short string.
  Anything else drops the event (the file shows its default layout). Read-time
  validity against the diff (Model) drops single cuts.

**Measurements** (principle 3; measure when built and record in the storage
doc): about 200 bytes per `cluster-layout` plus ~10 per cut. Ten edited
files in a review: ~2–3 KB before compression. One `layout-carried` per
patch set. Nothing is written for files the reviewer never edits, so cost
grows with edits, not with PR size.

## Server

- The snapshot stays as today. A new pure module (`src/shared/layout.ts`)
  takes a file's changed lines, its hunk-clusters and a layout, drops invalid
  cuts, and returns layout clusters, each with its **parts**: the
  hunk-cluster keys and line ranges it covers. Shared, so server and web
  agree, and the property test exercises the one function.
- `FileView.clusters` become layout clusters. Each keeps the fields the web
  renders today (old/new ranges, lines, state, marked lines) and adds
  `parts`, `layout: "default" | "custom"`, and for an AI cut its agent
  (builder's call on the exact shape and on the layout cluster's id, which
  must be stable while its cuts don't change).
- Mark writes from a layout cluster's box go through one endpoint that
  translates to the hunk-cluster writes above, in one commit.
- New endpoints write and reset a file's layout (the latest patch set only,
  409 otherwise, as other writes).
- Home's progress and MCP `progress` count layout clusters.

## UI

### Advanced setting

A new **Advanced** switch in Settings (icon + short label, tooltip "Split
and merge clusters"), stored like the other view settings (per browser,
`viewSettings`). My call: per-device, like every other switch there.

Off (the default): no split, merge or reset controls. Custom layouts
(the reviewer's earlier ones, an agent's) still show: they are review
data, and the invariant doesn't depend on the setting.

### Splitting

The reviewer picks lines as they do for a new comment (line numbers, or a
text selection). With Advanced on, the selection bar gains a **scissors**
button, "Split cluster". The picked rows become one cluster, and the
clusters they cut through are trimmed. This is the owner's split; picking
across two clusters makes the picked part one cluster, a split and a merge
at once.

```
before                                after "Split cluster" on 14–16
☐ ┃ 12 - old line                       ☐ ┃ 12 - old line
  ┃ 12 + new line                         ┃ 12 + new line
  ┃ 13 + new line                         ┃ 13 + new line
  ┃ 14 + picked ─┐                    ─ ─ ┼ ─ ─ ─ ─ ─ ─ ─ ⧉ (join)
  ┃ 15 + picked  │ [✂ Split] [💬]     ☐ ┃ 14 + picked
  ┃ 16 + picked ─┘                        ┃ 15 + picked
  ┃ 17 + new line                         ┃ 16 + picked
                                      ─ ─ ┼ ─ ─ ─ ─ ─ ─ ─ ⧉
                                      ☐ ┃ 17 + new line
```

### Merging and resetting

Between two adjacent clusters (touching, or with unchanged lines between),
a **join** button on the divider merges them (Advanced on). Two touching
clusters show a thin divider so each box is clearly its own; a merged
cluster spanning a gap keeps the gap's context rows (and their "⋯ N lines"
fold) inside its bar.

In the file header, a **reset** button (Advanced on, custom layout only)
returns the file to the default layout. Resetting writes `cuts: null`; no
mark changes.

A divider cut by an agent shows a small sparkle with the agent's name in its
tooltip (principle 1: the AI's decision is visible and editable).

### Phone

Lines are picked by tapping numbers (as today); the bar's scissors and the
divider's join button are 40 px targets. The divider spans the code
container's width and doesn't widen the page.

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
every view.)

### Inline pairing

Removed and added lines are paired (CAR-30) within each layout cluster. A
cut that separates a hunk's removed lines from its added ones separates
their pairing too. (My call: a cluster is the unit of display.)

## MCP

New tools for the attached agent (its token, like the others; usable at
any time, not only while holding a question; no setting needed):

- They act on the review's latest head (starting its patch set on a
  write, as above), the head the page offers; the reviewer looking at an
  older patch set sees the agent's edit on the latest one.
- **`clusters`**: per changed file of the latest head, its clusters:
  an id, old and new line ranges (inclusive), changed line counts, reviewed
  and crossed lines, and whether the layout is default, the reviewer's, or
  an agent's.
- **`split`**: a file `path` and a range, `old` and/or `new` as
  `[start, end]` inclusive: those rows become one cluster (the bar's
  scissors). Refused with a reason when the range doesn't fit the diff
  (it splits an unchanged line from its other side, or includes no changed
  line).
- **`merge`**: a `path` and the ids of two or more adjacent clusters (no
  gaps in the run; refused with the missing ids otherwise).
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
