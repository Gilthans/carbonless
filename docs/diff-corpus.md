# Diff corpora (`pnpm score-diff`)

A corpus is a set of diffs, each a commit range (and, for the since view, an
earlier patch set and its marks) with what a reviewer expects to see.
`pnpm score-diff` draws every case the page's way and checks it, so a change
to the diff (line diff, pairing, the since view's cut, word marks) is
measured on every reported bad diff before it ships (CAR-450), as
`pnpm score-carry` measures thread carry-over
([thread-carry-corpus.md](thread-carry-corpus.md)).

```
pnpm score-diff <corpus.json> [--repo <dir>] [--out <dir>]
  [--compare <previous score-diff.json>] [--html <file>]
  [--labels <labels.json>] [--only <id prefix>] [--quiet]
```

It prints each case's rows as text (`--quiet`: only failures and the
summary), every expectation's result and a summary that keeps tracked
failures apart from regressions:

```
12 case(s): expectations 74 pass, 0 fail, 16 known-bad (tracked), 0 known-bad now passing; 0 lost line(s)
```

`--out` writes `score-diff.json` (every case's renderings, counts and
results); `--compare` takes an earlier one and lists every case whose rows
changed (or whose replay error or lost lines changed), with both
renderings. A case that now fails to replay, or loses more lines, is
`worse` (one that replays again, or loses fewer, `improved`); otherwise
its expectations judge it: `improved` (some now pass, none now fail),
`worse` (the reverse), `unclear` (both, or none changed) or `unlabelled`
(no expectations: a human's call). `--html` writes
that comparison as a static page, the way the impact of a diff change is
shown to the owner: the counts (compared, changed, each verdict, and the
run's lost lines; a verdict's count links to its section), then each case grouped by verdict (worse first), its
why, the counts that moved, and per changed view its before and after side
by side. To keep a large file's page small, a hunk both renderings have
alike is left out (`⋯ N unchanged hunks`): the hunks line up by a longest
common subsequence of their text, so a hunk only one side has, or one
split or merged, stays on both sides. The rest are aligned row by
row (a piece's or cluster's number on a `──` heading is ignored there: it
shifts with the cut before it), the rows only one side has are outlined,
and a stretch of rows both share that is more than 4 rows from a change
folds to `⋯ N unchanged row(s)` on both sides at once (never a heading or
a hunks note, never a single row). `--labels` (`{ "<case id>": {
"verdict": "worse", "why": "…", "featured": true } }`) puts a human's
verdicts on it; featured cases come first and open, and with any, the
other improved cases start collapsed (worse, unclear and unlabelled stay
open). Exit 0 when it ran
(failing expectations included); 1 when a changed line wasn't drawn exactly
once (`lost`, principle 2: each such case and view is printed, even with
`--quiet`); 2 when it couldn't run.

## How a case is drawn

Nothing is re-implemented: the replay calls the page's own path.

- Full diff: `buildSnapshot` of the merge base and the head, then
  `loadFileHunks` (the server's display hunks).
- Since view: both snapshots, the earlier one's marks as review states,
  `traceRereview` and `answerRereview` (the rereview engine), then
  `interdiffFileHunks` with the answer's marks (the since view's hunks and
  pieces).
- Then, per hunk, `hunkLayout` (`src/web/files/hunkLayout.ts`, what
  DiffBody's HunkRows draws: the pieces as `starts`, `hunkView`'s runs,
  pairs and groups, `layoutRows` side by side, `groupSpans`) and
  `hunkWords` (every word mark, waited for).

To compare two builds, run each build's `score-diff` (two worktrees, the
tool's commit on both) with `--out`, then the second with `--compare` the
first's file.

## Format

```json
{
	"version": 1,
	"repo": "repo.git",
	"base": "base",
	"cases": [
		{
			"id": "car-442/marked",
			"earlier": "ps1",
			"head": "ps2",
			"marks": "all",
			"paths": ["car442/limits.ts"],
			"views": { "diff": ["since"], "ignoreWhitespace": [true, false] },
			"expect": [
				{ "pair": [2, 2] },
				{ "words": { "new": 2, "text": "50" }, "views": { "ignoreWhitespace": false } }
			],
			"tags": ["since-cut"]
		},
		{
			"id": "car-221",
			"head": "ps2",
			"paths": ["car221/scale.py"],
			"expect": [
				{ "pair": [2, 2] },
				{ "words": { "new": 3, "text": "need their own factor" }, "tags": ["known-bad:CAR-221"] }
			]
		}
	]
}
```

- `repo`: the repository, relative to the corpus file (`--repo` overrides
  it, relative to the working directory). A bare clone is enough.
- `base`: the base branch's revision (the corpus's, or the case's own). A
  snapshot's base is the merge base of its head and `base`.
- `head`: the head (the full diff's, and the since view's later patch set).
- `earlier`: the earlier patch set's head, for the since view.
- `marks`: the earlier patch set's marks: `"none"` (default), `"all"`
  (every cluster reviewed) or `{ "lines": { "<path>": [[from, to]] } }`
  (its added lines, new-side numbers, inclusive).
- `paths`: the files to draw (default: every file the head changes).
- `views`: each list's values, every combination: `diff` (`full`,
  `since`), `ignoreWhitespace` (`true`, `false`), `layout` (`unified`,
  `side-by-side`). Default: all of them (the since view only with
  `earlier`).
- `expect`: one of
  - `pair: [old, new]`: the two lines pair (a word-mark pair, a two-sided
    `~` row, or one group) and are drawn together: in one run, and side by
    side on one row (a group: in one run);
  - `noPair: [old, new]`: they don't pair;
  - `tilde: [old, new]`: they are one two-sided `~` row. Only in views
    with Ignore whitespace on: its `views` must say `"ignoreWhitespace":
    true` (or the case draws only those), else the corpus is refused;
  - `words: { "old" | "new": line, "text": "…" }`: the line's word marks
    cover the text (its first occurrence);
  - `folded: { "old" | "new": line, "lines": N }`: Ignore whitespace
    folds the line's run, and its button says N lines (CAR-574). Only in
    views with Ignore whitespace on, as `tilde`.

  Line numbers: a removed line's on the old side (the base in the full
  diff, the earlier patch set in the since view), an added line's on the
  head. Each may name its `path` (needed when the case has several), the
  `views` it applies to (`{ "diff": "since", "ignoreWhitespace": true }`,
  default every view of the case), `tags` and a `note`. A
  `known-bad:CAR-NNN` tag (the expectation's or the case's) says a ticket
  tracks the failure: it counts as known-bad, not as a regression, and
  "known-bad now passing" says when to drop the tag.
- `tags`, `note`: labels and a line of context.

A malformed corpus is refused before anything runs, each problem named
(exit 2).

## The rendering

```
── piece 2, since only, removed, whitespace only, folded: 1 line ──
~-   4    ✓│ ⇥⇥f();
── piece 3, of cluster 1 ──
-    3     │ ⇥if (a⟦ && b⟧) {  ⇄+3
+        3 │ ⇥if (a) {  ⇄-3
```

A file without rows says why: `(binary)`, `(submodule)`, `(not in this
comparison)`, `(no change since)` or `(file level: …)`. A since case
without `paths` draws the page's list: the head's files and the since
view's answer's (a file the head put back is only the latter's). Otherwise
a hunk header, then each run: a context run plain, a cluster's (full diff)
or piece's (since view) under a `──` heading (the cluster or piece by
order; a since-only piece, or `owns N` (how many of its cluster's lines
the piece owns: its tick marks those); `rest N` on a build whose pieces
also show lines none of their cluster's, marked with them on the since
mark (CAR-429); reverted or removed; `reads
reviewed` / `reads crossed-off` when its controls start ticked, as the
page's own `pieceMark` judges it before any tick (its cluster's marks
carried from the earlier patch set, laid over by `overlayCarries`; no since
mark yet); nothing when it starts unreviewed; whitespace only,
and `folded: N lines` when Ignore whitespace folds it, N as its button
says). A since-only piece of lines
no cluster keys (a base line the head put back) gets its heading too. Unified rows: `-`, `+`, ` `, `~`
a two-sided whitespace-only row, `~-`/`~+` a one-sided one; the old and
new numbers; `✓` a removed line that held a mark at the earlier patch set;
⟦…⟧ word marks; ⇥ a tab; `⇄±N` a line's partner (`apart` when drawn in
another run); `{Line 2 split into 2–3}` a group. Side by side: one row of
the table per line, old `│` new. The counts (`pairs`, `apart`, one- and
two-sided `~` rows, groups, marked lines, and `readMarked`: changed lines
in a piece that reads reviewed or crossed off before any tick) are the
comparison's hints, and `lost` (a changed line not drawn exactly once)
must always be 0.

## The seed corpus

`test/fixtures/score-diff/corpus.json` holds synthetic versions of every
bad-diff ticket so far, on a throwaway repo (`seed.ts` beside it, built by
`scripts/score-diff.test.ts`; `tsx test/fixtures/score-diff/seed.ts <dir>`
builds it for a run by hand): CAR-429 and CAR-442 (the since view's cut,
with and without PS1 marks; fixed, so now regression guards), CAR-220 (a block moved out of an if-branch),
CAR-221 (a line kept whole, its added text wrapped), CAR-88's Clear/Touch
and a re-indent histogram would split, CAR-130's split as a guard, and
the tool's own cases (a binary file, a file the head put back, marks
carried into kept lines), and CAR-574 (a whitespace-only piece of a
larger cluster: its fold counts its own lines). The
expectations say the right result; those the tickets track are
`known-bad`, and the test asserts they fail as tracked (CAR-220, CAR-221,
CAR-88 today). A pair drawn apart, as CAR-442 did, has no seed case left:
a stand-in layout in the test keeps its count covered.

## A sweep of public PRs

```
node scripts/pairing-corpus.mjs <dir> --ps1 [--per-language N] [--files N]
tsx scripts/score-diff-sweep.ts <dir> [--out <dir>/score-diff]
pnpm score-diff <dir>/score-diff/corpus.json --quiet --out <run>
```

The first fetches recent merged PRs of popular public repos (`gh api`, GET
only), each picked file at the merge base, the PR's middle commit (`--ps1`:
the earlier patch set) and its head. The second builds a repository (one
base → ps1 → head history per PR) and a corpus with, per file, a full-diff
case and, when it changed since ps1, two since-view cases (ps1 → head with every ps1 cluster marked,
and with none). It has no expectations: its comparisons are unlabelled, for
a human. The data is other people's code: it stays outside this
repository, as do corpora from real reviews.
