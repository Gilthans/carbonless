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

`verdict` gives a verdict through carbonless; the gallery's PRs are the gh
login's own, so GitHub takes only Comment from it.

After a run, add the case's row to the gallery's README on `main` (the
script prints the PR number).

## Preset cases (`pnpm gallery-case`)

A multi-push case (a carry scenario: marks carried to later pushes, line
carries, split carries, rewrites) is described once, as data, and rebuilt
with one command, patch set by patch set, without force-pushing by hand.

    source .envrc && pnpm build
    pnpm gallery-case <case> [--repo gallery|scratch] [--upto N] [--step]
                             [--new-pr|--reuse-pr] [--keep-body] [--readme]
                             [--dry-run]

A case is `cases/<case>.ts` (TypeScript rather than JSON or YAML: file
contents read as code, tsc checks the shape, and the e2e suite imports the
same file). Its default export (`defineCase`, `case.ts`) holds:

- `base`: the base branch's commit, on the repo's first commit;
- `patchsets`: each push in order: its `message`, the `files` it changes
  (path to text; `null` deletes), how it's pushed (`push`: `append` by
  default, `amend`, `squash`, or `rebase` with the `base` the base branch
  moves on by first), and the `marks` to make on it;
- `title`, `body` (`{ps1}`, `{ps2}`… become those heads' short SHAs) and
  `readme` (the README row's "What it shows").

Marks are made in the full diff, as the page makes them: `review-remaining`
/ `cross-remaining` (a file header's actions; every file without `file`),
`review` / `cross-off` / `unreview` a cluster (named by one of its lines),
and `tick` / `cross` / `untick` lines (a since-view piece's box; the
cluster's other lines keep their marks). A line is named by its trimmed
text, with `+ ` or `- ` first to pick a side; a name matching no line or
several fails the run.

What the command does:

1. Builds every commit up front, deterministically (fixed author and
   dates), so a rebuild makes the same SHAs and `--dry-run` prints them.
2. Opens the PR (an open one of `case/<case>` only with `--reuse-pr`,
   which rebuilds it in place, or `--new-pr`, which closes it first:
   someone may be walking it), then for each
   patch set force-pushes `base/<case>` and `case/<case>`, waits until
   GitHub reports the new head, and makes its marks through this
   worktree's crb (`crb <pr>`, its HTTP API: never hand-written refs). It
   refuses unless both `XDG_STATE_HOME` and `XDG_CONFIG_HOME` are the
   worktree's `.crb-dev/` dirs (its `.envrc`) and that config names a
   `serve.port` other than 4747, and it refuses a review link on 4747.
   It also refuses while another open PR uses `base/<case>` as its base.
3. Sets the PR's title and body (`--keep-body` leaves them; with
   `--upto`, a later patch set's `{psN}` stays as written), prints the
   review link and the README row (`--readme` writes it to the repo's
   `main`).

`--upto N` stops on patch set N without its marks, for the reviewer to walk
on from there; `--step` waits for Enter between pushes (in a terminal
only). Rerunning on a PR
this crb already has patch sets of would continue the old review: it
refuses, and `--new-pr` closes that PR and opens a fresh one. It writes
only to Gilthans/carbonless-gallery and Gilthans/carbonless-scratch: a check
in code refuses any other repo, and every git call names its clone's git
dir, drops the caller's `GIT_*` variables and pushes to the playground's URL.

To add a case: copy one of `cases/*.ts`, describe the pushes and marks,
`--dry-run` it, build it on `--repo scratch` first and walk it, then on the
gallery with `--readme`. `e2e/preset-case.ts` builds the same description
against the fake gh (its base never moves, so not a `rebase`).

What a preset can't express: a merge of the base into the branch (S3), a
retarget or stacked PR, comments and verdicts, marks on since-only pieces
(lines the head no longer has), and anything that needs an older crb (e.g.
CAR-308's re-cut of a patch set's snapshot).
