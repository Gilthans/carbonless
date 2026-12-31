# Gallery case scripts

One script per re-review case of the gallery
(https://github.com/Gilthans/carbonless-gallery): it builds the case's
branches and PR on GitHub and does the reviewer's part through a running
carbonless, so the case opens with its patch sets seeded.

What a script does, in order (`lib.sh` has the pieces):

1. Clones the gallery into a scratch directory (`GALLERY_WORK`, else a temp
   dir) and starts `base/<case>` and `case/<case>` afresh from `main`'s
   first commit (an existing pair of the case is deleted: re-runs start
   over). Every push is a commit list written in the script, file by file.
2. Pushes both branches and opens the PR with `gh pr create`: the title is
   "<Case>: <what it shows>", the body a per-patch-set "what to look at"
   table.
3. Opens the PR in the branch instance (`crb <pr>` against the `crb serve`
   of this worktree: `source .envrc` first, see CLAUDE.md "Branch
   instance") while the PR is still on its first head, and seeds the
   reviewer's marks and comments through the API (`POST
   /api/r/<id>/review/states`, `POST /api/r/<id>/threads`; the comments go
   to GitHub).
4. Pushes the next head, and for a case with several patch sets marks one
   cluster of each new head (`GET /head`, `GET /review?head=`, a mark),
   which starts the patch set with the engine's carries.

The marks live in the review refs of the clone that opened the PR (the
instance's own clone under its own review id: `~/.cache/carbonless` for
main, the worktree's `XDG_CACHE_HOME` from `.envrc` for a branch instance): another
instance opening the same PR starts with none, which is why a case is
looked at on the instance that seeded it.

Cases:

- `rr-append.sh`: commits appended after the review (S1): carried,
  reworked, grown, duplicate, regenerated and new clusters.
- `rr-rebase.sh`: the base moves on; a rebase (S4a), a squash (S5), a
  fixup (S1) and a force-push back (S6), one patch set each.
- `rr-merge-in.sh`: the base merged in with conflicts (S3): conflict chips,
  a thread on a rewritten line (changed), a LEFT thread whose base changed
  (X6).
- `rr-moves.sh`: a rename, a deleted file (the trailing "Not in this
  comparison" group on PS2 and PS3), an extracted function (a `moved?`
  candidate), a formatter sweep (changed) and a reverted commit.
- `rr-stacked.sh`: a child PR on a parent PR's branch; the parent
  squash-merged and its branch deleted (GitHub retargets the child, S7),
  then the child rebased (S4a); a verdict on PS1, so the Final Verdict tab
  says "same diff · nothing to re-read".
- `rr-pieces.sh`: marks per piece in the since view: a cluster in three
  pieces, a removal-only piece inside a cluster (two reviewed clusters
  merged), a reverted piece.
- `rr-since-search.sh`: Find in PR in the since view searches the
  interdiff: a term changed only in PS1 finds nothing, one changed in PS2
  is found at the since view's line numbers (old side as in PS1), and a
  gone file's removed lines are found too.
- `rr-showcase.sh`: the demo: one PR through an append (S1), a rebase (S4a)
  and a merge-in with a conflict (S3), marks and comments at each step, a
  verdict on PS1; its body is the guided tour.

- `markable.sh`: every kind of unit in the full diff (line clusters,
  whitespace only and mixed, a thread inside a cluster, a lost newline,
  file-level rows), one seeded reviewed and one crossed off: each marked
  on its own.
- `rr-markable.sh`: the since view's units: a gone piece beside the
  reworked cluster's removed line, a gone file, a whitespace-only rework,
  a new mode change; the head left unstarted.
- `agent-code-refs.sh`: a stack of three PRs, the lowest force-pushed after
  the agent read it (CAR-267): links to its code still open the commit read.
  Seeds no review, so it needs no running crb.

`verdict` gives a verdict through carbonless; the gallery's PRs are the gh
login's own, so GitHub takes only Comment from it.

After a run, add the case's row to the gallery's README on `main` (the
script prints the PR number).

## Preset cases (`pnpm gallery-case`)

A multi-push case (a carry scenario: marks carried to later pushes, line
carries, split carries, rewrites) is described once, as data, and built as
a **PR preset** (CAR-334): whoever opens the PR in their own crb gets the
same patch sets and the same starting marks, under an Overview banner that
says they are pre-made, with **Reset to preset** to start over. No crb runs
while building.

    pnpm gallery-case <case> [--repo gallery|scratch] [--upto N]
                             [--new-pr|--reuse-pr] [--keep-body] [--readme]
                             [--dry-run]

A case is `cases/<case>.ts` (TypeScript rather than JSON or YAML: file
contents read as code, tsc checks the shape, and the e2e suite imports the
same file). Its default export (`defineCase`, `case.ts`) holds:

- `base`: the base branch's commit, on the repo's first commit;
- `patchsets`: each push in order: its `message`, the `files` it changes
  (path to text; `null` deletes), how it's pushed (`push`: `append` by
  default, `amend`, `squash`, or `rebase` with the `base` the base branch
  moves on by first), the `marks` to make on it, and the `triage` it opens
  with (below);
- `title`, `body` (`{ps1}`, `{ps2}`… become those heads' short SHAs) and
  `readme` (the README row's "What it shows").

Marks are made in the full diff, as the page makes them: `review-remaining`
/ `cross-remaining` (a file header's actions; every file without `file`),
`review` / `cross-off` / `unreview` a cluster (named by one of its lines),
and `tick` / `cross` / `untick` lines (the cluster's other lines keep their
marks). With `since: k` a mark is made in the since view of the patch set
against PS k instead, named by the interdiff's lines: a piece is marked
only when every changed line of it is named, and `review-remaining` there
marks only what the since view shows. A line is named by its trimmed text,
with `+ ` or `- ` first to pick a side.

A `triage` (CAR-604) fills the Overview as the reviewer's agent and the
reviewer would have by then:

- `agent`: the name the page shows as the analysis's author;
- `analysis`: what an agent sends `set_triage` (`AnalysisInput`,
  `src/shared/triage.ts`), without `head`;
- `edits`: the reviewer's, in order, each a `target` with a `field` and its
  `value` or `cleared: true`, or `removed: true` / `restored: true`; an ask
  of their own is `{ target: { kind: "ask", id? }, added: true, value }`;
- `path`: `send-back`, `prepare` or `quick`, chosen but never posted. A
  `send-back` counts as sent all the same, with the asks on the page by then:
  a later patch set's analysis must say in `previousAsks` what became of each,
  so give each ask an `id`, and the Overview then opens on that. With
  `quick` or `prepare` the review opens on Files changed.

The `id` of an evidence item or an ask is a name of the case's own
(`"kept"`), needed only for an item something else speaks of: an edit, a
suggestion, or a later patch set, where the same name is the same item, as
an agent keeps one across a push. A later patch set's `previousAsks` name an
earlier one's asks. A value that differs from an edit made on an earlier
patch set needs its `suggestions` entry, as from an agent. An artifact on
the PR is `github/<its author's login>/<name>.md`.

What the command does:

1. Builds every commit up front, deterministically (fixed author and
   dates), so a rebuild makes the same SHAs and `--dry-run` prints them,
   the three branches and the marker.
2. Checks the preset: applies it, as crb would on a first open, to the
   commits it built (a throwaway clone, a scratch reviewer). A mark or a
   triage that wouldn't apply fails the build, so a published case applies
   whole. Files, lines and quotes of the body are looked up (with
   `--keep-body`, the body the open PR has). A check, a comment or an
   artifact is on GitHub only, and a link the body doesn't have may be in a
   comment, so each is printed as not checked: open the PR once they are
   there, and look for "didn't apply" on the banner.
3. Force-pushes `base/<case>` and `case/<case>` at their final commits and
   `crb-preset/<case>`: one commit holding `crb-preset.json`, whose parents
   are every patch set's head and base (so they stay fetchable). An open PR
   of `case/<case>` is rebuilt only with `--reuse-pr` (in place) or
   `--new-pr` (closed first: someone may be walking it); it refuses while
   another open PR uses `base/<case>` as its base.
4. Creates or edits the PR with `<!-- crb-preset: crb-preset/<case> -->`
   above the body (`--keep-body` leaves an open PR's), prints the README
   row (`--readme` writes it to the repo's `main`).

`--upto N` builds patch sets 1…N with N's marks and triage left out, for the reviewer
to walk on from there. It writes only to Gilthans/carbonless-gallery and
Gilthans/carbonless-scratch: a check in code refuses any other repo, every
git call names its clone's git dir, drops the caller's `GIT_*` variables
and pushes to the playground's URL. crb itself applies a marker only on
those two repos (and any the reviewer adds as `presets.repos` in their own
config).

To add a case: copy one of `cases/*.ts`, describe the pushes and marks,
`--dry-run` it, build it on `--repo scratch` first and open it, then on the
gallery with `--readme`. `e2e/preset-case.ts` builds the same description
against the fake gh (its base never moves, so not a `rebase`).

What a preset can't express: a merge of the base into the branch (S3), a
retarget or stacked PR, comments and verdicts, and anything that needs an
older crb (e.g. CAR-308's re-cut of a patch set's snapshot): the carries
are computed by the opening crb's engine.
