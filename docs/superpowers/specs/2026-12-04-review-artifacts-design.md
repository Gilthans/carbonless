# Review artifacts (CAR-438)

Status: draft for the owner's approval, 2026-12-04.

## Intent

The owner: "I noticed reviews usually require some other data that gets
included in the description - screenshots, performance reports, evidence,
metrics. This data usually benefits from being comparative (before and after)
and from evolving: if I request a change, I want to see the diff of what I
asked to what was there previously. So it makes perfect sense for this to go
together with the review commits."

A **review artifact** is a file attached to a commit of a review. It diffs like a
repo file but is review-phase only. Anyone can attach one, in retrospect, on any
commit including the merge base, without touching git history.

## Goals

1. Attach a file to a commit (head or base) without editing the branch.
2. Anyone attaches: the author, a reviewer, an agent. Every version names its
   attacher.
3. Before/after: the base-side and head-side files of the same path diff like a
   repo file (images and Markdown use the existing renderers).
4. Evolving: re-attaching a path to the same commit adds a version; the
   patch set graph compares what was shown then with what is shown now (the
   owner, 2026-12-09: comparing specific versions "is already supported by
   changing the patchsets being compared").
5. Interdiff first-class (principle 9): the since view diffs the old head's
   artifacts against the new head's.
6. Inside **Files changed** (the owner's call, 2026-12-09, replacing a tab of
   their own): a **Review Artifacts** section, always first in the file
   list and in the list of diffs, titled with the brand's filigree, then a
   **Files** title, then the PR's files; one progress bar counting both. With
   no artifacts and Advanced off, no titles: a files list only.
7. Never merged: nothing is written to the PR branch, the PR or the repo.
8. Ways in, first release: an **Upload Review Artifact** button under the
   section's title (only with Advanced on; with no artifacts the section
   shows empty, with the button) and an agent (MCP) tool.

## Non-goals

- A `crb` command for scripts (later, if wanted).
- Scripts that regenerate artifacts on new commits: CAR-439.
- Artifacts in the GitHub PR itself.
- Threads on artifact lines: not in v1 (owner's call), wanted soon (CAR-440).
  An artifact file offers no thread controls at all.
- Pushing for a reviewer without push access: their attachment stays local and
  its versions read "not shared" until it syncs (owner agreed).

## Anti-goals

- Stale evidence reading as current: a carried artifact must always say so.
- An artifact that makes coverage look complete when it is not (principle 2).
- Review data that slows ordinary git use (principle 3).

## Approaches considered

- **A. Commit-keyed, append-only versions.** Literal reading; since view for
  free; but evidence vanishes after a push until re-attached.
- **B. Named slots per review.** Simple, but not "attach to any commit"; old
  patch sets can't show what the evidence was then.
- **C. A plus carry-forward (chosen by the owner).** After a push, show the
  newest earlier version, badged "Possibly outdated", so last round's evidence
  never disappears.

## Design

**Carry rule.** For a snapshot `(base, head)`, per side and per path, the
shown version is the newest version attached to that exact commit; else the
newest attached to an earlier head (or earlier base) of this review, badged
"Possibly outdated" with its origin commit and patch set. "Earlier" means a
commit the tool saw as head (or base) of this review's earlier snapshots, not
git ancestry (principle 7). A version attached to the current commit clears the
badge. Carrying never deletes, hides or marks anything.

**In Files changed** (the owner, 2026-12-09: "I want the review artifacts
to appear inside the Files Changed tab. I want the file list to have a
pseudo-folder called Review Artifacts. It should mostly look like any other
folder (openable, number or lines inside, etc), but it should have some
design element making it distinct ... Artifacts should always appear first
... with a separator ... indicating when the artifacts end and the files
begin. The progress bar should count both"). The file tree's first entry
is a **Review Artifacts** title (filigree), then the artifacts as folders
and files of their own (by attached path; versions on commits the review
never saw under `Other commits/<commit>/`; no collapsing of the section),
then a **Files** title, then the PR's files. The list of diffs has the same
two titles. (The owner, 2026-12-10: "a title with a filigree ... the upload
button should move out ... if advanced is turned off, and there's no
artifact, it should look like it did before".) Each
artifact is an ordinary file of the page: the same header, diffs inline
or side by side, renderers (images, Markdown), Ignore whitespace, find,
selection bar, shortcuts, marks, and the next-unreviewed order (artifacts
first). The patch set graph is the one comparison: with its base on an
earlier patch set, the artifacts show their since view. Artifact files
have no threads (`ReviewSource.threads`): nothing on them starts or lists
a thread. A file is present on a side or not, as any file (the owner,
2026-12-08). Its header adds small icons only, each named in its tooltip:
who attached it, "Possibly outdated" (yellow: "Attached on abc1234 (PS 2), 3 commits
ago", or "(before PS 3)" for a commit no patch set had; the count is
left out after a rebase) on a side carried from an earlier commit, in the
header and as a warning over that side inside the open diff, not shared,
unreadable, unchanged since the since view's patch set; and the yellow
Inconclusive review chip on a carried mark. The upload button sits under the
Review Artifacts title in the list of diffs, with Advanced on. An artifact on one side only reads as added or
removed. A path that exists only on a carried side still appears.

**Coverage.** Artifact lines are marked like file lines (reviewed,
crossed-off), counted in Files changed's one progress bar with the PR's
files (the owner, 2026-12-09), unreviewed until marked.
Marks carry between patch sets with the same logic as changed files (the
storage doc's "Line marks" carries: exact, rename, lines; each carried mark is
checked against the source lines' text hash). The owner's call, 2026-12-04.
Missing or invalid data leaves lines unreviewed. A carried mark is never
"reviewed" (the owner's call, 2026-12-07: "As opposed to files changed, we
need a third state here: 'Inconclusive Review'"): every carried line,
reviewed or crossed off at its source, reads "Inconclusive review" in yellow,
counts unreviewed in the bar (shown apart as its own count), and stays so
until the reviewer marks it again (one click, as the tick).

**Storage** (follows `docs/gitdb-design-principles.md`).
- One ref per attacher, written only by them (principle 3):
  `refs/crb/reviews/<review-id>/reviewers/<attacher>/artifacts`.
- Departure from principle 6's empty tree, as that principle itself allows for
  large content: attachment events are in commit messages, the file blobs in
  the tree, at a path unique per attachment, so unchanged blobs are reused.
- The attached commit is pinned by a ref (principle 4), like patch set pins.
- Events (principle 5): `artifact-attached` (commit, side `base|head`, path,
  blob, media type, size). Removal is a new event, never an edit.
- The ref joins the allow-list for sync, and compaction (the storage doc's
  Compaction) covers it. Measure per-review size and add the numbers to
  `docs/review-data-storage.md`.
- Reading: only well-formed events whose blob exists and whose size is within
  the limit count; anything else is ignored.

**Agent route.** An MCP tool attaches a file (path, side, commit defaulting to
the current head or base) and lists a review's artifacts. Writes happen only on
that call, as the caller's own slug.

## Constraints

- CLAUDE.md principles 2 (coverage), 3 (git load), 4 (no server), 7 (git
  methodology) and 9 (interdiffs), as above. Principle 5 (mobile): the
  Review Artifacts folder and its files work at 360px with 40px targets; its Playwright cases run on the phone
  project. Principle 8: spinner or skeleton while artifacts load, never an
  empty-looking folder.
- Input sanitization: attached filenames, paths, media types and text content are
  untrusted. Escape wherever they reach HTML, argv, URLs and git args; render
  only an allow-list of media types; images and Markdown go through the
  existing sanitizing renderers; tests that fail without it.
- Size limit per file and per review, rejected at write and at read.

## Left to the builder

Path namespacing for artifact lines in line marks; the exact size limits;
whether the same artifact set shows on the Home PR list; the upload button's
design; where the progress bar sits; release note drafts.

Release note (new): Review artifacts. Attach screenshots, metrics and reports
to any commit, shown first in Files changed.
