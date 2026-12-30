# Git-methodology independence

carbonless behaves the same however a team uses git. It depends only on
GitHub's PR facts (state, head, base branch) and the three-dot comparison
`merge-base(base tip, head) → head`, never on assumptions about the shape of
history.

## Behaviour

- **Comparison.** Always `merge-base(origin/<base>, head) → head`. The base's
  own commits never show as PR changes, whether the PR branch was rebased onto
  the moved base or the base was merged into it.
  `origin/<base>` is never older than the head it is compared with (CAR-646,
  `baseCovers`, `src/server/clone.ts`): against an older one, a head that
  took the base in shows the base's changes as the PR's, and a base change
  the PR undoes is missing. crb counts the ref as current enough for a head
  when its fetch began after crb was asked for that head; or when the head
  was in the clone before that fetch, or came with it; or when the ref holds
  GitHub's `baseRefOid` for that head. Else the PR's refs are fetched first
  (joining a fetch under way), whether the page, the since view or the agent
  asks. When they can't be, the read fails with git's or GitHub's error: no
  diff, no patch set.
  Nor does the ref ever hold the PR itself (`openMergeBase`): GitHub's
  "open" may be older than the ref, and a merge landed since would empty
  the diff. The merge base with `baseRefOid`, which is from before any
  landing, and the one with the ref are both read: the same, it is right.
  Only when they differ is GitHub asked again, after the ref was read:
  still open, the ref's stands (a newer base merged in, or a base that took
  in some of the PR's commits); merged or closed, `baseRefOid`'s does. A
  head's merge base is kept, so a base moving on later changes nothing
  until GitHub names another `baseRefOid` for that head.
  Both come from GitHub's last answer, which says nothing of a head made
  after it: the PR may be on another base branch by now (a stack's child
  once its parent landed). So GitHub is asked first, beside the fetch, for a
  head opened by its commit, once per head, unless crb can tell the answer
  is newer: it names the head, the head is in the history of the one it
  names, or a patch set of the reviewer's is on it.
- **Merged or closed** comes from GitHub's PR `state`, not from ancestry. A
  squash or rebase-and-merge leaves the PR head outside the base, so "head is
  reachable from the base" misses them.
  - `MERGED` / `CLOSED` and the reviewer has no patch set: the review opens
    (CAR-527) on the PR as it ended: `merge-base(baseRefOid, head) → head`,
    GitHub's `baseRefOid` being the base as of the PR's last update (kept
    once it's merged or closed; not the base at the merge, which later
    merges may have moved), so the merge base is the PR's own fork point
    and a merge commit or rebase-and-merge that moved the base past the
    PR's changes never empties it (the base branch's tip only when
    GitHub gives no `baseRefOid`, or the clone can't have it). A banner
    over every page says Merged (by whom, when) or Closed (when).
  - A head opened by its commit (`?head=`), the PR's last or an earlier one,
    is compared with that same `baseRefOid`, on the page, in the since view
    and by the agent. Without it the read is an error: the branch may hold
    the PR, and nothing tells (CAR-646).
  - The reviewer has a patch set: it opens pinned on that patch set, as always.
  - A running session with no patch set keeps its snapshot on refresh once the
    PR is merged or closed (a merge commit would otherwise empty it).
  - As of a cutoff (`--as-of`) the PR counts as open. A head opened by its
    commit is compared with the base as of then; one made later is refused.
- **An open PR whose head is already in the base** (its commits were pushed to
  the base directly, or GitHub hasn't marked it merged yet): carbonless opens
  it with the empty comparison, as GitHub shows it ("This PR changes no
  files"). It doesn't refuse, because GitHub still calls the PR open and the
  reviewer may want to see that. A refresh of an unstarted review moves to it
  like to any new head. A head opened by its commit (`?head=`) is compared
  with `baseRefOid` instead, so a link to a PR merged a moment ago shows its
  changes before GitHub says so (`HeadInBase`, `src/server/clone.ts`).
- **Force-push.** A started review stays on its patch set; the pinned head is
  held by the review's refs, so gc never prunes it
  (`docs/review-data-storage.md`).
- **A pinned head** (`crb --head <sha|reviewed>`): the comparison is
  `merge-base(origin/<base>, pinned) → pinned`, with the base branch as it
  is now; nothing else is as of then. `reviewed` is the commit of the
  viewer's latest submitted GitHub review (replies to threads aside,
  `docs/faq.md`), and a sha must be one of the PR's
  commits or a commit one of its reviews was on, so the commit may be one a
  force-push dropped: it's fetched by OID. Refresh re-reads GitHub but keeps
  the pinned head; the PR's real head shows only as "newer commits".
- **Re-review** (`src/server/rereview/`). Moving from a patch set to a
  newer snapshot reads git facts only: whether either head is an ancestor
  of the other, whether the merge base moved, and the virtual rebase
  `git merge-tree --write-tree B2 H1` (the old head as if rebased onto the
  new base, built without touching any branch) compared with the new head's
  tree. That gives the shape (`ShapeCode`: S1 appended, S3 base merged in,
  S4a trivial rebase, S4b rebase with conflicts, S4c rework, S5 squash, S6
  head moved back, S7 retargeted, from GitHub's base branch name), the
  interdiff `diff(H1', H2)` (the author's own changes with the base's
  folded out; a conflicted file is its full diff from `B2`, flagged), and
  the carry (`src/shared/rereview/carry.ts`): a marked cluster carries when
  the exact same removed and added lines sit where the line mappers of
  `diff(H1, H2)` and `diff(B1, B2)` put them, whatever the commits did.
  A marked cluster with no image is gone when the interdiff shows its
  removal (reverted, deleted) and absorbed when it shows nothing of it
  (its change is in the base now: a stacked parent landed, S8), which is
  neither shown nor counted.
  The commit count on the connector is the new head's first-parent commits
  since the old head, or since the merge base after a force-push. When no
  virtual rebase can be built (unrelated histories, a shallow clone), the
  interdiff is unavailable and nothing carries. `GET /head` fetches once
  per triple (head, base oid, base branch name), as GitHub reports them, and
  reports that fetch's merge base: the same head under a base that took in
  some of the PR's own commits gets the new merge base, so those commits
  stop showing as the PR's (as on GitHub). An open or a Refresh counts as
  that triple's fetch. The page's first `GET /head` after an open answers
  from the open's read when it is under 10 s old (`HEAD_REUSE_MS`); every
  later check, and a Refresh, asks GitHub.
- **Thread code** (`src/server/threadCode.ts`). A line comment's code pane is
  the PR's diff of its file at the commit the comment was made on, from the
  clone (commits a force-push dropped are fetched by OID, all a read's
  threads need in one `git fetch`; `ensureCommit`, `src/server/clone.ts`,
  drops a commit GitHub names as unknown and fetches the rest again, all
  within one 60 s lock budget per batch, retries included: what's still
  unfetched then gets GitHub's hunk until a Refresh): its old side is
  `merge-base(commit, snapshot base)`, and that must be the merge base with
  the base branch *as it stood when the comment was made*, or the old-side
  rows could be ones the commenter never saw. "As it stood" is the last
  first-parent commit of `origin/<base>` with a committer date at or before
  the comment (`rev-list -1 --first-parent --before=<time>`). That holds for
  merge commits, squash and rebase-and-merge landings, which GitHub commits
  at landing time, and for a rebased or base-merged PR branch (both merge
  bases are the fork point the commit was on). It can be wrong when commits
  reach the base with older committer dates (a direct fast-forward push of
  commits made earlier) or the base's history was rewritten: then the two
  merge bases differ and the pane is GitHub's own diff hunk (`source:
  "github"`), never a guess. Without a GitHub hunk, a range wholly on the new
  side takes the snapshot's merge base alone (its own rows are right either
  way; rows of the old side around it could be off in those cases). That
  pane, and any whose GitHub hunk isn't a run of the rebuilt diff, carries
  the "different snapshot" chip (`docs/faq.md`): the check compares diffs,
  never history.
- **Thread placement** (`src/server/rereview/threads.ts`). A thread is
  traced from that same snapshot (its commit, the merge base above) into
  the viewed one. With none (no commit from GitHub, one no fetch brings
  back, or no merge base), it is traced from GitHub's own fact instead:
  its current line on the PR's head GitHub reports in the same answer,
  whatever history led there. New side only: an old-side line counts
  against GitHub's merge base, which a base merged in since can make
  differ from ours, so it stays `untraced`. Only the same text places it
  (`docs/product-rules.md`, "A thread with nothing to trace from sits on
  GitHub's line").
- **A thread's old side** (CAR-8, `#oldSide` in
  `src/server/rereview/threads.ts`). GitHub keeps no commit for a
  comment's LEFT side, so a review thread touching the old side is traced
  from the old side its `diff_hunk` shows: of the merge base of its commit
  with the base branch as it stood at the comment's time and the one with
  today's base, the one whose text holds the hunk's old-side rows where
  the hunk numbers them; else the one holding that run of rows at one
  place, the line shifted to it; else none, and the thread is unplaced as
  `base-unknown`, never on a guessed line. An empty hunk is no evidence:
  the base as it stood then (a base that later absorbed the PR's own
  commits moves today's merge base, not the commenter's), else, when that
  can't be told (or the PR's base was retargeted since: GitHub's
  base-change event), today's merge base; traced from the base then while
  today's merge base differs, it carries an `unchecked` mark. The matrix
  places a LEFT thread whose hunk matches, one whose hunk matches nothing
  and one with an empty hunk (`unchecked` for `base-absorbs` alone) at
  each update.

## Test matrix

`test/methodology-fixture.ts` builds one PR history per permutation:

| Branch update | Landing |
| --- | --- |
| `none`: the base moves on, the PR doesn't | `open`: not landed |
| `rebase`: rebased onto the moved base, force-pushed | `merge-commit` |
| `merge-base-in`: the base merged into the PR branch | `squash` |
| `rebase-amend`: rebased, with line 30 amended and line 35 changed on the way | `rebase-merge`: the PR's own commits replayed onto the base |
| `merge-base-in-conflict`: the base also changed line 30; merged in, the conflict resolved by hand | |
| `stacked-squash`: the PR sat on a parent PR (line 10, `parent.txt`); the parent landed by squash, the PR rebased onto that | |
| `base-absorbs`: the base merged in the PR's first commit (line 2, `new.txt`; same sha), the head unchanged | |

7 × 4 = 28 permutations. History: base B0; the PR (two commits) on B0 (on
the parent's commit for `stacked-squash`); the base moves (X); the PR is
updated; the base moves again (Y); the PR lands. The PR changes `a.txt`
lines 2 and 30 and adds `new.txt`; X and Y change `a.txt` lines 15 and 22
and add `base-x.txt` / `base-y.txt`, so a base commit leaking into the
comparison shows as an extra cluster or file. The origin repo has only
`main` and `refs/pull/<n>/head` (as on GitHub), each stage (`opened`,
`updated`, `landed`) sets them, and the fake gh reports the PR's state,
head, commits (with dates), a review on the first head and the force-push
of a rebase.

Each update has a reference comparison per stage, the PR's intended
change on its own (`references.opened`, `references.updated`): B0 → the
first head for all; for `rebase-amend` the amended content, for
`merge-base-in-conflict` the resolved content over a base holding the
base's line 30, for `stacked-squash` the parent's changes at the opened
stage (the comparison to `main` still shows them) and the PR's own change
alone at the updated stage, for `base-absorbs` the first commit → the head
(line 30 alone) at the updated stage. The fake gh reports the base oid
(`baseRefOid`) of each stage.

Every permutation proves:

- `test/methodology-matrix.ts`, run by `src/server/methodology-<update>.test.ts` (unit, 17 tests × 28):
  - the snapshot equals the stage's reference (same files, same clusters
    and keys) at the opened and the updated stage, through a refresh and a
    fresh open;
  - the updated head opened by its commit (`?head=`) before crb fetched
    anything of the update equals the updated reference (the opened one for
    a head that didn't move, until the head check names its new base), and
    the head check then changes nothing (CAR-646);
  - once landed, the updated head and the first one, opened by their
    commits, equal their stage's reference: in a session not told of the
    landing (the updated head), after a head check, and in a fresh open
    (CAR-646);
  - re-review from the opened head to the updated one, with every cluster
    of PS1 marked: the head check (`checkHead`, no Refresh) reports the
    new head with `merge-base(main, head)`; the shape, the interdiff, the carried, reworked, new and
    gone clusters and the commit count are the update's
    (`none`: S1, nothing new, all carried; `rebase`: S4a, 2 commits, all
    carried; `merge-base-in`: S3, 1 commit, all carried; `rebase-amend`:
    S4c, line 30 reworked, line 35 new, the rest carried; `merge-base-in-conflict`: S3
    with `a.txt` conflicted, both its clusters new, `new.txt` carried;
    `stacked-squash`: S4a, the PR's three clusters carried, the parent's
    two absorbed into the base, nothing gone; `base-absorbs`: S3, 0
    commits, line 30 carried, the first commit's two clusters absorbed,
    nothing gone); viewing the updated head
    writes nothing; the first action on
    it starts PS2 with the carries, which a fresh open shows;
  - the since view (opened → updated head, PS1 marked): each removed line
    names its line in the head's merge base (GitHub's LEFT line on the
    head, where a comment on it goes), whose text it is; only a line PS1
    alone had names none, which Comment refuses (CAR-217). How many of
    each is the update's: `rebase-amend` one of each (base line 35, after
    the rebase; PS1's own line 30), `merge-base-in-conflict` two based
    (the conflicted file's own base lines), none elsewhere;
  - once landed: a running unstarted session keeps its snapshot on refresh;
    a new open, merged or not, shows the PR's own changes of the updated
    stage (merged: against `baseRefOid`) and says merged only
    when GitHub does;
  - a review started at the opened stage stays pinned through the update and
    the landing, survives `reflog expire` + `gc --prune=now`, and keeps its
    progress;
  - as of a cutoff before the update / before the landing shows the head and
    comparison of then;
  - pinned on rev1's reviewed head (`--head reviewed`), opened first at the
    updated stage (after a rebase the head is fetched by OID): the
    reference against today's base (the updated one for `base-absorbs`), through a refresh after the landing, `gc --prune=now` and a
    fresh open, with its progress in its own review;
  - thread code comes from the clone at the updated stage and after the
    landing: a comment on the first head (force-pushed away by a rebase)
    shows that head's diff (for `base-absorbs`, GitHub's own hunk: the
    head's merge base moved since the comment), and one on the updated head
    next to the base's own change shows that change as context on both
    sides;
  - agent conversations on an unmarked head (CAR-315): at the updated
    stage, before any mark on the updated head, a conversation opened on
    a removed line of `a.txt` names the head's own merge base (GitHub's
    three-dot one, which the page diffed) and that base's line, in `next`
    (envelope, anchored file, hunk) and `threads`; after the landing and
    a refresh it still does, from the merge base the opening view recorded
    (never re-read from the base branch, which by then may hold the head:
    a merge commit, a landed stacked parent), never the head itself;
  - thread moves (CAR-139): a review thread and an agent thread made on the
    opened stage, moved to `a.txt` line 2 on PS1, are followed from that
    line onto line 2 of the updated stage (for `base-absorbs`, the base's
    own line by then, context in the comparison; for `none`, the updated
    snapshot is PS1's own, so the move is placed as made), and still are
    after `reflog expire` + `gc --prune=now` and a fresh open (PS1's pins
    keep the move's snapshot);
  - the Overview's timeline follows GitHub's facts: after a force-push
    (`rebase`, `rebase-amend`, `stacked-squash`), the rebased commits
    (GitHub lists only those) sort by their new commit times, after the
    review of the first head, and the force-push follows them; a merge of
    the base (`merge-base-in`, `merge-base-in-conflict`) adds its merge
    commit as a later commit run; a landing shows the merge alone (GitHub's
    close at the same moment is left out), whatever the landing method.
- `e2e/methodology.spec.ts` (Playwright, desktop and phone, 28 each): the
  updated PR's Files page lists only the PR's files; once landed it still
  does, under the Merged banner exactly when GitHub says merged.

The shapes the engine tells apart on throwaway repos outside the matrix
(`src/server/rereview/shape.test.ts`, `interdiff.test.ts`,
`engine.test.ts`): S5 (squash), S6 (head moved back), S7 (retargeted), a
reverted commit, unrelated histories and a shallow clone (no virtual
rebase), a conflicted file the PR deletes. A since-view line a later
patch set put back as the base had it is off GitHub's diff (no comment
there, CAR-293) alike when PS2 was rebased or merged the base in
(`engine.test.ts`). After a retarget each patch set
keeps the base branch it was reviewed against (its graph card's "Against";
only the head's card names the PR's current base; `session.test.ts`, S7).

The since view by chapter (CAR-538) is checked outside the matrix, on
a PR with a split: `e2e/chapters-invariant.spec.ts` pushes after the
split as a rebase onto a moved base and as a merge of the base into the
branch (the base adding lines above the PR's changes, so their numbers
move). Each chapter's since page shows only the PR's own lines (git's
rows from PS 1 on the moved base to the head), a change the push took
back goes to its chapter by `was`, and the pages' counts add up to All's.
`engine.test.ts` pins `was` over a base that moved between the patch sets.

Add new history-sensitive behaviour to the matrix rather than to a single
fixture shape.

## Commits in one second

As-of picks the PR's head from commit dates (`src/server/asOf.ts`). Commits
sharing one date (a rebase often gives them the same committer second) tie;
the later one in GitHub's list (oldest first) wins, and a review at the same
moment wins over both. This assumes GitHub lists a PR's commits in history
order, oldest first, as its `commits` connection does. The fixture gives the PR's own commits, and the
rebased ones, one shared second each, and checks as of a moment before any
review, so only the commit dates can name the head.
