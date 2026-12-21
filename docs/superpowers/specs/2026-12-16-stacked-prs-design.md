# Stacked PRs: read a PR against any base in its stack (CAR-466)

Mockups (desktop and phone): the CAR-466 ticket links them. Every owner
decision below is quoted, with its date, on CAR-466.

## Why

The owner often reviews PRs that are built as a stack: each PR's base is
the branch of the PR below it, and the bottom one targets the trunk
(e.g. `main`). Today carbonless always compares a PR against the base it
merges into, so reading a stack means reading each slice on its own. The
owner (2026-12-07): "if I want, I can go to the PR at the end of the
stack and see all the diffs against master, or any point in between."

The goal is bigger than a second diff. The owner's "wet dream": "each
change is connected to the right PR/review session, so any mark I made on
the other PR appears as marked in my view, and marking anything updates
the correct original PR as well."

## The rule everything follows

**Each PR in the stack is treated like a patch set** (owner: "an excellent
generalizable rule"). A wider view (PR 3 against `main`) behaves the way a
since view behaves across patch sets today: lower PRs are earlier points,
and their marks show the way earlier patch sets' marks do. Any decision
that departs from how patch sets behave today is called out as a
departure (the owner asked for that); the departures are listed at the end.

## Goals

1. On a PR in a stack, the reviewer picks the comparison base: its own
   base (the default, today's view), the trunk, or any PR's branch in
   between.
2. Marks are shared through the stack: a line shows as reviewed in a wider
   view when it was reviewed in the PR that owns it, and a mark made in a
   wider view lands in that PR's review.
3. Comments, review buddy conversations and verdicts work from a wider
   view and land on the right PR.
4. The reviewer always knows when the stack they're reading is not the
   newest version of some PR in it.

## Non-goals and anti-goals

- **Never restack, rebase or resolve conflicts.** The owner: "The stack
  you're looking at is always the one that is currently updated to the PR
  you're viewing. Anything else would require us to resolve conflicts in
  the stack which we should never do automatically."
- Never mark anything in one PR's review that the reviewer didn't read in
  that PR's lines (principle 2). A wider view never marks a lower PR's line
  on the strength of a later PR's mark.
- No store shared across PRs: each PR's marks stay in its own review's
  data (principle 3).
- No marks travelling backward in time (owner: "There isn't a scenario
  where we need backwards propagation to happen").
- Making the source PR prominent. The owner: "the source PR doesn't need
  to be so visible ... It doesn't really matter if you're reviewing
  multiple PRs in one go."

## Prerequisite: CAR-496

Marking a lower PR's line in a view where that PR has since moved on means
marking an earlier patch set of that PR, which today is refused
(`ReadOnlyPatchsetError`). CAR-496 lifts that: a mark on an earlier patch
set carries forward at once to every later one, never backward. CAR-466
builds on it and ships after it.

## Words

- **Stack:** the PR's chain of open PRs, bottom to top, plus the trunk. Found
  from GitHub's native stack when the PR is in one, else from the chain of
  open PRs in the same repo each based on the branch of the one below
  (my call).
- **Base choice:** the trunk or a PR below this one. The default is the
  PR's own base, which is today's view.
- **Wider view:** a comparison whose base is below the PR's own base, so it
  shows more than one PR's changes.
- **Owner of a line:** the latest PR in the stack (at or below the viewed
  PR, above the chosen base) that changed it, at the version the viewed PR
  contains.
- **Behind:** a PR in the stack whose newest patch set the reviewer has
  reviewed (or that is its head on GitHub) is newer than the version the
  viewed PR is built on. The trunk is never "behind".

## Behaviour

### Choosing the base

- The patch set rail keeps its shape (base · PS1 · PS2 · … · Head). The
  stack is a separate axis, not more dots on the rail. The owner: "A
  patchset is a point in time of commits. The PR stack has its own commit
  timeline, so it's wrong to place it on the same axis."
- In a stack, the left-most (base) dot is drawn as stacked dots. Clicking
  it (tapping it on a phone, as a sheet) opens "Compare from": the trunk,
  then each PR below, bottom up. Each row shows the PR's number, title and
  whether it is up to date or behind ("built on PS2 · PS3 exists"). Each
  row also offers a way to open that PR's own review (owner: "there
  should be a way to jump into a specific PRs view when looking at the
  stack's list").
- The base dot carries a warning badge whenever any PR in the stack (never
  the trunk) is behind, whichever base is picked.
- A wider view with a behind PR also shows a bar under the rail naming it
  and what version is shown ("#101 has moved on. You last reviewed its
  PS3; #103 is built on its PS2. This view shows PS2."). Wording is to be
  settled later (owner).
- The choice is in the address, like `from=` today, so a reload and a
  shared link land on the same view.
- A PR that isn't in a stack looks and behaves exactly as today.

### What a wider view shows

- The diff from the chosen base to the viewed patch set (or head), as the
  viewed PR's commits contain the stack. A behind PR shows the older
  version the viewed PR is built on.
- Each changed line's reviewed state comes from its owner's review,
  following the patch-set rule. For a line L that PR 1 added and PR 3
  edited (the owner, 2026-12-07):
  1. "If L is reviewed in PR 1 (or 2), I should see a partial review of the
     line, similar to what I see today if L was added in patchset 1 and
     edited in patchset 3. Marking it as reviewed updates PR 3's L to be
     reviewed."
  2. "If L is not reviewed in PR 1, it should appear as a new line. Marking
     it as reviewed updates PR 3's change, but not PR 1's."
- A behind PR's lines show only marks made on the version shown or carried
  forward to it. Marks made on that PR's newer version don't show (no
  backward carry), so its lines can read as unreviewed though the reviewer
  read their newer form. That is safe (principle 2) and is what an older
  patch set shows today.
- Hovering a changed line (long-press on a phone) shows which PR added it
  and which changed it, with a link to open the line in that PR's own
  review. Lines and the file tree otherwise look as today.
- Progress shows one count for the whole view. Each PR's own review, Home
  card and progress count only its own lines, as today.
- The since view in a wider view covers only the viewed PR (owner,
  2026-12-21: "Let's go for B for now. We can rethink later if
  necessary"): the viewed PR's part shows what changed since its earlier
  patch set; lower PRs' parts show in full, with their marks. The view
  says so where the since view would cover them (principle 9: a gap,
  not a design).

### Marking

- A mark in a wider view lands in the review of the line's owner, on the
  patch set of that PR the view shows. When that is the PR's newest patch
  set, nothing else happens. When it is an earlier one, CAR-496 carries it
  forward. The owner: "any mark on the expanded review that impact a
  specific PR in the stack should create patchsets on that PR."
- Bulk marks (a box, Mark remaining) cover only lines visible in the view,
  as today, each landing in its own owner's review.

### Comments

- A comment on a line posts to the line's owner ("the latest PR that
  changed that line, on the appropriate patchset"), on that PR's commit for
  the version shown. A line only an earlier version had follows today's
  rule for such lines. The comment box says where it will post ("Posts to
  #101 PS2").
- Threads from every PR in view show on their lines.

### Verdicts

- When a view spans several PRs, the verdict block offers "Only #103" or
  "All in view". Approve, Comment and Request changes all go to every PR
  in view with "All in view" (owner: "Should go to all").
- A PR whose version in view GitHub no longer accepts a review on (the
  commit left the PR after a force-push) is skipped by "All in view", with
  a very visible warning that it can't be approved now (owner,
  2026-12-21).
- "All in view" lists each PR and the patch set its verdict goes on. A
  behind PR's verdict goes on the commit the reviewer read, with a warning
  (owner: "Approve the commit you saw, but show a warning if any PR in the
  stack isn't up to date with what you're viewing"). GitHub may show it as
  outdated, and a repo that dismisses stale approvals may not count it.

### Review buddy

- The buddy you approved on the review you're in answers questions from
  its wider views. It can read the whole stack: `review` lists the stack
  (each PR, its head, whether it is behind); `diff` takes any base in the
  stack; `file` reads any commit in it; `progress` reports per PR.
- A question's comparison names the chosen base, and its anchored hunk says
  which PR owns each line.
- A conversation about a line lives in the review of the line's owner (the
  owner chose this) and shows in the wider view like a thread. Follow-ups go
  to the buddy of the view they are asked from (my call).
- Suggested comments follow the comment rule. The buddy still never marks.

### The stack moving

- A lower PR that lands (merge, squash or rebase) drops out of the base
  choices; its changes are in the trunk from then on. This is today's
  `stacked-squash` handling in `docs/git-methodology.md` (principle 7). Its
  marks stay in its own review.
- A lower PR's new push makes it behind until the PRs above are restacked;
  nothing is recomputed on the reviewer's behalf.

## Departures from patch-set behaviour (and gaps)

1. **Marks on an earlier version.** Marking a behind PR's line writes to an
   earlier patch set of that PR. Today that is refused. Settled by CAR-496
   (forward carry only).
2. **Verdicts on a commit other than the head.** Today a verdict always
   goes on the head being viewed. "All in view" posts a behind PR's
   verdict on the commit the reviewer read, with a warning.
3. **A patch set the reviewer never opened.** A lower PR's version shown in
   a wider view may never have been one of the reviewer's patch sets in
   that PR's review. Marking it starts one there (owner: "should create
   patchsets on that PR").
4. **Since view across the stack** (a principle-9 gap): a wider view's
   since view covers only the viewed PR, for now.

## Constraints

- Principles 2, 3, 7, 8 and 9 hold throughout. Loading a stack, a base list
  or a wider diff shows a spinner, never an empty list or a 0 count.
- Mobile: the base sheet, the hover-equivalent long-press and the verdict
  switch work at 360px with 40px tap targets.
- Everything stays on the reviewer's machine and GitHub; no new server.

## Calls made after the builder check (mine; the owner can overrule)

- **The version of a lower PR the viewed PR contains** is that PR's head
  at the time the viewed PR was built on it: the PR head (from its own
  head history, GitHub's force-push timeline included) that the viewed
  PR's head contains. When no such head can be found (a stack built by
  merging, a head GitHub no longer lists), the lines it would own have no
  owner (below), and the view says the stack couldn't be matched.
- **Behind** means the lower PR's current head on GitHub, or the newest
  patch set the reviewer reviewed there, is a different commit with a
  different tree from the version contained. A rebase with identical
  content is not behind. Decided by commits and trees, never by ancestry.
- **The old half of an edited line** (owner, 2026-12-21, "That's fine"):
  when a wider view shows only the new line of a lower PR's line that a
  later PR edited, ticking it marks the later PR's added line. The
  later PR's removed line (never shown) stays unreviewed in its own
  review.
- **Lines no PR owns** (a conflict resolution in a merge, a version that
  can't be matched) stay unreviewed and can't be marked from the wider
  view. They show as such, so coverage reads incomplete, never complete
  (principle 2).
- **A lower PR never opened in crb:** a mark or comment on its line
  starts its review in crb, as opening it would.
- **Your own PR in "All in view":** Approve and Request changes skip it
  (GitHub refuses them) and say so in its row. Comment still goes to it.
- **Reviewer requests on "All in view"** (Next, Pass to, re-request)
  apply to each PR as they would on its own.
- **"All in view" when a PR's own review is incomplete:** allowed, with
  the PR's own remaining count in its row. A wider view can read 100%
  while a PR's own review doesn't (e.g. a line PR 1 added and PR 3
  deleted never shows against the trunk).
- **Stack edges:** a merged lower PR whose child still targets its branch
  is walked past to its base. A closed, unmerged PR in the chain ends the
  stack there. Cross-fork PRs are listed but can't be chosen as a base.
  Two open PRs on the same head branch make the chain ambiguous: the
  stack stops below them, and the list says why.
- **An earlier patch set of the viewed PR:** the stack list is the
  stack that patch set was built on (versions contained), with today's
  behind flags.
- **Cluster edits, glossary entries and artifacts** made from a wider
  view belong to the viewed PR's review, for that base.
- **Lower PR rails:** how a patch set started on an older version appears
  on that PR's own rail, and the order CAR-496 carries in, is settled in
  CAR-496's design, which ships first.

## Left to the builder

- How the stack is fetched and cached, and how often it is re-read.
- The storage shape for "a patch set started from a wider view", within
  `docs/gitdb-design-principles.md`.
- How ownership is computed (blame through the stack's commits or the
  existing tracer), as long as it matches the patch-set rule above.
- How the work is split into tickets and PRs.
