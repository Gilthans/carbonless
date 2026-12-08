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
4. Evolving: re-attaching a path to the same commit adds a version; any two
   versions diff.
5. Interdiff first-class (principle 9): the since view diffs the old head's
   artifacts against the new head's.
6. Its own **Review Artifacts** tab with its own progress bar. Artifact lines
   never count in the Files Changed numbers.
7. Never merged: nothing is written to the PR branch, the PR or the repo.
8. Ways in, first release: an upload button in the tab and an agent (MCP) tool.

## Non-goals

- A `crb` command for scripts (later, if wanted).
- Scripts that regenerate artifacts on new commits: CAR-439.
- Artifacts in the GitHub PR itself.
- Threads on artifact lines: not in v1 (owner's call), wanted soon (CAR-440).
  The tab says "no threads yet" where the feature would be (principle 9).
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

**Tab.** Files changed's own page (the owner, 2026-12-07: "the artifacts
view should be almost identical to the Files Changed view... except
threads"): the same file tree (by attached path; versions on commits the
review never saw under `Other commits/<commit>/`), diffs inline or side by
side, the same renderers (images, Markdown), Ignore whitespace, find, the
selection bar, shortcuts, marks and the patch set graph, over the tab's
synthetic snapshot served by Files' revision routes. Threads, the agent and
the verdict are switched off (`ReviewSource.threads`): nothing on the tab
starts or lists a thread. A file is present on a side or not, as any
file (the owner, 2026-12-08: "This is like a file, we either have it for
previous patchset/base or we don't"): no before/after banner. The header
adds only what the file view can't say, as icons with tooltips: "Possibly
outdated" (yellow, its origin commit and patch set) on a side carried
from an earlier commit, not shared, unreadable, unchanged since the since
view's patch set, and who attached it; and, when a side has more than
one version, a Compare versions button whose pickers diff any two
(read-only). An artifact on one side only reads as added or removed. A path that exists only on a carried side still appears.

**Coverage.** Artifact lines are marked like file lines (reviewed,
crossed-off), counted in the tab's own bar and never in the files total.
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
  methodology) and 9 (interdiffs), as above. Principle 5 (mobile): the tab
  works at 360px with 40px targets; its Playwright cases run on the phone
  project. Principle 8: spinner or skeleton while artifacts load, never an
  empty-looking tab.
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
to any commit, in their own tab.
