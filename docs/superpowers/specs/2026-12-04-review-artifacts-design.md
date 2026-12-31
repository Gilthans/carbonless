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
header and as a warning over that side inside the open diff, its sync
with GitHub (a toggle, "GitHub artifacts (push)" below), unreadable,
unchanged since the since view's patch set; and the yellow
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

## GitHub artifacts (pull)

CAR-575, step 1 of the two-way sync with GitHub's PR artifacts (CAR-560; the
spike and sync design are an artifact the owner has). Nothing in this step
writes to GitHub.

The owner (2026-12-16): "I want a two way sync - like comments and threads.
Let's start with a spike, but let's aim to go directly for two way sync";
imported artifacts "do count. They're a review artifact like any other";
import them automatically: "Yes"; "Keep review artifacts. If it came from
github, the sync button will be on. [...] Artifacts coming from github are
always on and can't be turned off".

**What it does.** The artifacts on the PR on GitHub (the author's, CI's,
Copilot's) are imported on their own and show in Files changed beside the
reviewer's own, under the same Review Artifacts title, read-only (nothing on
GitHub is written), unreviewed, counted in the same bar, with where they came
from. They keep up with GitHub: a new version there shows here; a delete there
leaves "Removed on GitHub" and keeps our copy and its marks.

- **Where it runs.** In `crb serve`, in the review's session
  (`GithubArtifactPull`, `src/server/artifacts/github.ts`), on the review's
  refresh cycle: the first read of the artifacts view starts a pull in the
  background; later reads of it (the page asks again with its head check,
  every 5 minutes and when it regains focus) and Refresh start another
  (Refresh at once, the others at most every 30 s). With no page looking, the background sync (step 3, below) pulls
  every minute. No new server (principle 4); reads only.
- **API.** `gh api repos/{o}/{r}/pulls/{n}/artifacts?commit_oid=all&per_page=100`
  with `X-GitHub-Api-Version: 2026-03-10`, then one
  `…/artifacts/{number}` for each artifact that is new or whose `updated_at`
  is later than the newest version we hold (compared as times; its versions
  are ordered by version number). The list's ETag is sent back as
  `If-None-Match` and a 304 ends the pull (no rate limit cost) and clears an
  earlier error (the last good answer still holds); the ETag is kept only
  once every artifact was read, so a pull with one that failed lists again.
  One artifact that can't be read (a 5xx, a timeout, a body that isn't JSON)
  doesn't stop the others: they are imported, it is listed as "Couldn't be
  read" and asked for again on the next cycle. A 404 or 403 means the preview
  is off for the viewer or there is no access: "unavailable", not an error,
  and not asked again for 10 minutes (Refresh asks); a 403 that is the rate
  limit (`X-RateLimit-Remaining: 0`, `Retry-After`, or its message) is an
  `error`, and GitHub isn't asked again until the time it names
  (`Retry-After`, else `X-RateLimit-Reset`; at most an hour), else for 10
  minutes. Any other failed read of GitHub is an `error` (a quiet icon) and
  waits 10 minutes too, never a failed review or a toast; Refresh asks
  through every wait. Past the first 100 artifacts (the list's `Link:
  rel="next"`) the rest are not read, said in a row, and nothing is marked
  removed then; an artifact of a type this doesn't know is listed as "Type
  not supported".
- **What each file is.** One file per GitHub artifact, path
  `github/<creator>/<name>` plus `.md` (`generic` is Markdown, read by the
  Markdown renderer) or `.html` (`embedded_html`): the extension is always
  appended, so two names never share a path, and a name or creator that is not
  one safe path segment (a `/`, `..`, a control or bidi character, too long) is
  skipped with a reason. `embedded_html` is never run: it is stored as
  `text/plain` (the allow-list leaves HTML out on purpose) and shown as source,
  so there is no frame and no `innerHTML` of it anywhere. Each GitHub version
  is one version of the file, on the head side. The commit GitHub names is a
  label (GitHub never checks it, principle 7): a version is attached to it
  when the review's clone holds the commit (an unplaced commit lists under
  "Other commits", as an unplaced attach does), else to the head when the
  review first saw it (so a made-up id reads as the current head, with the
  claimed id in the version's origin); a version with no commit is attached
  to the head then, and carries ("Possibly outdated") after the head moves.
  Versions follow the usual carry rule; a mark on an earlier version carries
  to a new one as "Inconclusive review", never as reviewed (principle 2).
  Imported files appear in the since view like any other (principle 9).
  Creating an artifact again under the same creator and name gets a new
  number on GitHub, but the same path here: its version 1 becomes the newest
  version of that path (the old one's marks carry to it as "Inconclusive
  review"), and the old number reads "Removed on GitHub" on its own
  versions. Known and accepted for now.
- **Storage.** In the viewer's own artifacts ref, as ordinary versions by
  `auto` with an `origin` record; idempotent by `(number, version)`; only the
  viewer's own imports are shown: another reviewer's `auto` attach reaches
  this ref from the shared remote and nothing here checked it against
  GitHub, so it is never given the GitHub mark and link (their own pull shows
  the same artifacts to them);
  `docs/review-data-storage.md` has the format, the caps and the measured size.
- **Provenance.** A GitHub mark in the file's header icons, named in its
  tooltip ("From GitHub: perf-bot, version 2"), a link to that artifact's page
  on GitHub, `<PR url>/artifacts/<number>` (`safeHref`); "Removed on GitHub" (a trash icon) once the
  artifact is gone from GitHub's list. The header's sync toggle (step 2,
  below) shows on and locked on an import. The section's title stays
  "Review Artifacts". Images are step 4 ("GitHub artifacts (images)").
- **Limits.** 5 MiB a file (GitHub's own cap is 15 MiB), 10 MiB of imports,
  30 artifacts, the newest 10 versions of each per pull and 300 versions in
  all per review (the newest win), and at most 20 distinct commits that
  imports are pinned on because GitHub named them (the commit is a label
  GitHub never checks): past that a version goes on the head, with the
  claimed commit kept in its origin (principle 3). What is over, or cannot be
  a path, is listed under the title with its reason (GitHub's text there is
  shown without control or bidi characters and cut short) and never
  imported silently or dropped silently; imports never count
  against the reviewer's own 25 MiB.
- **Loading (principle 8).** Until the first read of GitHub's artifacts has
  answered, the progress bar is busy (its spinner) and counts nothing, in
  Files changed, the tree and the Overview's Review files button: an imported
  file could add unreviewed lines, so a bar must not read complete before
  it. No section is made for that wait: a PR with no artifacts would see the
  files pushed down and back up (a layout shift on every first open), so
  the spinners are the ones in place and move nothing: the bar's, and the
  tree's, laid over its first row's end ("Loading GitHub artifacts"). "No artifacts" shows only once GitHub
  has said so. An error is its own quiet icon; a version or artifact left
  out is a row with its reason.
- **Left to later steps.** Pushing a local version to GitHub and the sync
  switch (step 2, below), the background loop for reviews not on screen
  (step 3, below), images (step 4, below), versions beyond the newest ten, placing a version on a commit
  the clone fetches later (it stays on the head it was first seen on).

## GitHub artifacts (push)

CAR-613, step 2 of the two-way sync (CAR-560): a per-artifact toggle that
pushes the reviewer's versions to the PR's GitHub artifacts.

The owner (2026-12-16): "Opt-in per artifact sounds good. We can make the
default configurable in the future if we want"; "Keep review artifacts. If it
came from github, the sync button will be on. [...] The button can be a toggle
(greyed out when sync disabled, full color when it's on, and clicking prompts
you if you want to activate sync). Artifacts coming from github are always on
and can't be turned off".

**The toggle.** In the file header's icon slot (where "Not shared" was), on
every artifact, in the full view and the since view alike (principle 9: it
is the path's, whatever patch set the view compares). One fixed 16px box with
a 40px tap target, showing exactly one of four states, each named in its
tooltip and `aria-label`, `aria-pressed` for on or off:

```
 off       ☁̸  grey (text-faint)        "Sync to GitHub: off"            click → confirm
 pushing   ◌  the shared Spinner        "Sync to GitHub: pushing as …"   click → off
 on        ☁  full colour (accent)      "Synced to GitHub as "notes.md"" click → off
 failed    ⚠  red; yellow if retrying   "Sync to GitHub failed: <why>"   click → off
```

Desktop, the header of `notes.md` (icons right of the path):

```
 ▸ Review Artifacts/notes.md        👤 ☁̸            [✓ reviewed] [✕]
                                       └ click: ┌──────────────────────────────┐
                                                │ Sync to GitHub?              │
                                                │ Everyone who can see the PR  │
                                                │ will see this file.          │
                                                │          [Cancel] [☁ Sync]   │
                                                └──────────────────────────────┘
```

Phone (360px): the same header row, the same box; the confirm sits under
the toggle within the viewport (ConfirmPopover), its buttons 40px tall:

```
 ▸ …/notes.md   👤 ◌      ← pushing: the spinner where the cloud was
```

On touch the tap area is 40px by 40px, inside the toggle's own 12px side
margins (touch only): it never covers a neighbouring icon or the line counts,
so a tap meant for one can't turn sync off (which asks nothing). A fifth state, **changed** (the
alert in yellow), is below under "Reconcile".

Also disabled, said in the tooltip, never hidden: an import ("From GitHub:
always synced", the cloud in full colour, locked), a type that can't sync
("Can't sync: Only Markdown and images sync to GitHub"), a path whose name can't be
made valid, another reviewer's file, and a read-only view (as of a cutoff or
as someone else: "Read-only here").

**What is pushed.** Turning it on (the confirm is the only text: one
sentence, two for an image, Cancel focused, Escape cancels) writes an `artifact-sync` event
(the toggle, the GitHub name) and starts a push at once; while it runs the
toggle reads "pushing", never "in sync". From then on every new version of
that path the reviewer attaches is pushed with no click. Never their agent's
(AI text goes public only on a click, as with suggested comments; ruled
2026-12-21, open with the owner): the toggle says "your agent's newer version
isn't sent", and a path only the agent attached can't be turned on. Markdown,
and images as below (step 4), both `generic`; HTML is not in the allow-list.
`PUT repos/{o}/{r}/pulls/{n}/artifacts/{url-encoded name}` with JSON
`{type: "generic", body, commit_oid}` on stdin (`gh api -i … --input -`), the
review's current head as `commit_oid` (a label, principle 7). The answer's
`number` is recorded (`artifact-linked`). Turning it off asks nothing, stops
the pushes, and leaves GitHub's copy as it is: nothing is deleted from here,
ever, also when the file is removed here.

**Names.** One pure function, `githubArtifactName` (`src/shared/artifacts.ts`),
whose every name matches GitHub's own rule (`GITHUB_NAME`, from its 422 on a
real PR, 2026-12-21: `^[\p{L}\p{N}]\p{M}*(?:[ ._-]*[\p{L}\p{N}]\p{M}*)*$`, at most
231 characters): a letter or digit, with its combining marks, at both ends,
and only runs of ` . _ -` between. The path's segments are joined with
` - `, the extension kept; any other character (parentheses, `/`, symbols,
emoji, control and bidi characters) is a space, whitespace runs collapse to
one, a mark with no letter or digit before it is dropped, separators at
either end are trimmed (`docs/.hidden` → `docs - hidden`), and the name is
cut to fit with room for the suffixes. A collision with another link's name
or base name, or with an artifact of the viewer's already on GitHub
(imported), gets ` 2`, ` 3`… before the extension (`plan 2.md`), the first
whose name and base name are both free. The name is stored when the sync is
first turned on and kept after, so it is stable across runs and toggles. The
base side syncs as `<stem> - base<ext>` (`report - base.md`). A path with no
letter or digit (`🚀.md`, `___.md`) is refused, and so is one whose ` 2`…` 99`
are all taken, with the reason on the toggle. The fake gh enforces the same
rule (422 otherwise), so no test passes on a name GitHub refuses.

**Reconcile, no outbox** (`src/server/artifacts/push.ts`). A push reads the
linked artifact's newest version first (the number, else the viewer's
artifact of that name, every page of the list) and writes only when GitHub
lacks the newest local version's text (line ends and trailing blanks don't
count). When GitHub's newest is none of the reviewer's local versions (an
edit on GitHub, or another server of theirs with a version not here yet), a
check or a toggle doesn't overwrite it: the toggle reads **changed** ("Changed
on GitHub: kept until your next version", the alert icon in yellow, never
"in sync"), and the pull imports that text (a version of a linked artifact
is skipped only when its text is one of the reviewer's own). Only a version
the reviewer attaches after it goes over it (or one from a later second than
GitHub's, which has no milliseconds). Right before every write the link is
read again: a toggle off while a push reads GitHub stops it. One push runs
per review at a time; paths changed meanwhile push once after it, their
newest version only (versions saved in quick succession may never reach
GitHub: its history is not a copy of ours). Each session checks its synced
paths once (the first read of the artifacts, or the first background tick),
on Refresh, and when a tick finds GitHub's list changed.

**Whose account.** Every write is as the reviewer: right before it, `gh` is
asked who is signed in (never a kept login: a retry or a tick can write long
after the reviewer looked, and after a `gh auth switch`). Signed in as
another account, nothing is written and the toggle reads failed, "gh is
signed in as another account" (also when that account's reads are what
failed). It doesn't retry on its own or hold the review open; after switching
back, a Refresh (or the next check) pushes it. Two crb servers
of the same reviewer converge, with a window narrowed, not closed: two that
both hold the same new version and both read GitHub before either writes
both post it (GitHub has no conditional write). And two paths turned on at
once on two machines, before their review data meets, can take the same
name and push into one GitHub artifact (each machine only knows its own
links; GitHub's list, read when a sync is turned on, avoids every name
already there).

**Failures** are per artifact and quiet (principle 6): never a toast, never a
failed review, and never a change to the local version. A 404 on the write
(or a 403 that is not the rate limit) is "No write access to the PR's
artifacts"; a 4xx with a reason is "GitHub refused it: …"; both stay failed
until a new version or a toggle (a Refresh doesn't retry them, and a session
that starts again in the same crb serve doesn't send a denied version again;
a restart of crb serve sends it once more). A 408, a 5xx, the rate limit or
a lost answer is read back first (the spike: a large write may answer 503 and
land), then tried again after 30 s, doubling up to 10 min; a 403 on a read
proves nothing and is tried again the same way. While a retry waits the page
asks again every 15 s, so its outcome shows. An artifact of ours deleted on
GitHub (a 404 on its read, and not in the list) is not pushed again by a
check, only by a new version.

**Own pushes never come back as imports.** The toggle's event names the
GitHub name before anything is sent, and the pull reads the links after its
list: a version of an artifact of the viewer's login with a linked name or
number whose text is one of the reviewer's own versions of their synced
paths is the link's GitHub side, never imported, and adds no version and
changes no mark (principle 2 is unaffected: pushing changes nothing local).
Any other text there (an edit on GitHub) imports as any GitHub version, and
so does an artifact of the same login that is not linked (made by hand).
Turning a sync on reads GitHub's list and takes another name (` 2`) beside an
artifact of the viewer's that isn't theirs by text, so one made by hand and
not imported yet is never adopted. One imported before the link reached this
machine (another machine pushed it), whose text is the reviewer's own, is not
shown beside its file once the link arrives.

**Known limits** (re-review of the first fix round, 2026-12-21; no code
change). An edit made on GitHub is imported as `github/<login>/<name>` and
stays there, showing that edit as its newest version, also after the
reviewer's next version goes over it on GitHub (that version is the
reviewer's own text, so it isn't imported again). A second machine of the
reviewer's can briefly read "changed" and import the reviewer's own new
version (pushed from the first machine) until the two machines' review data
meets; then the view hides that import (its text is theirs). Two machines
turning the same path on before their review data meets can pick different
names, and one of the two GitHub artifacts is then left behind, no longer
pushed. The 15 s poll while a retry waits also lets the page's reads start a
pull of GitHub's artifacts every 30 s (the pull's own minimum gap).

**Storage.** The `artifact-sync` and `artifact-linked` events in the
reviewer's artifacts ref (`docs/review-data-storage.md`, "Sync links", with
the measured size: +1 KiB packed for a typical review, no new ref).

## GitHub artifacts (background sync)

CAR-617, step 3 of the two-way sync (CAR-560): both directions go on while
no page is looking. The owner (2026-12-16): "let's aim to go directly for two
way sync (that would ideally happen in the background)".

**When the sync runs.** `crb serve` ticks every minute
(`src/server/artifacts/tick.ts`), one tick for the whole server, over the
reviews it has open: those a page, `crb <pr>` or a joined agent used in the
last 30 minutes, and those held for a push (below). For each
(`Session.syncArtifacts`):

- **Pull.** As a page's read starts it: the list with its ETag (a 304 costs
  no rate limit and nothing else happens), at least 30 s apart, quiet for
  10 minutes when unavailable.
- **Push.** The synced paths are checked once per session, and again when
    GitHub's list has changed (an answer with another ETag than the last,
  whoever asked for it), never on every tick: a check is a GET per synced
  side. A list asked again only for an artifact that couldn't be read is
  not a change, and nor is the session's first answer (the first check covers
  it) unless a list failed before it.

A tick is no use of a review (it never keeps an idle one open), opens and
reopens none, reads no PR facts and fetches nothing. It skips a PR that
isn't open (GitHub's state as the session last read it; its pushes and
retries behave as with a page) and a session that writes no artifacts (as of
a cutoff, as `--viewer` someone else, a review a Reset replaced). A review's
sync never overlaps itself, a slow or failed one delays no other's, and the
ticks stop with `crb serve`; a session's close waits for its pull and push to
end. It is off under the test harness, as maintenance is. Cost follows the
open reviews, never the stored ones (principle 3): one `gh` call a minute
each while nothing changes, and after a failed or rate-limited list none
until the wait above is over. It writes to GitHub only what a sync turned on
already sends, as the reviewer's account: never an agent's version, never a
path that is off.

**Something owed to GitHub holds its review open**: a version attached, or a
sync turned on, and not dealt with yet, or a version a check found GitHub
lacks, until it lands or fails for good. The session is kept past the 30 idle
minutes, up to 24 hours after its last use, and closed at the next sweep once
nothing is owed. A check that only failed to read GitHub holds nothing (it is
tried again while the review is open), and nor does a failure that isn't
retried (no write access, refused, another `gh` account). The whole session
is held, the simplest
shape: its memory is an open review's; its `cat-file` process and a spawned
agent end on their own idle times.

**Known limits.**

- A closed review syncs when next opened: nothing reopens it, and a server
  start opens none.
- A push waiting at a server restart (an update's too), or still failing 24
  hours after the review's last use, is sent when the review is next opened
  and its artifacts read.
- The PR's state is the one the session last read: a PR merged after its
  page closed is ticked until the review closes.
- A list that changes on GitHub checks every synced path, crb's own push
  included.
- An artifact that keeps failing to read is asked for on every tick (one
  list and one GET a minute) while the review is open.
- A version or a sync link that reaches this machine through the review data
  (attached on another of the reviewer's machines and never pushed from
  there) is sent with no page only once GitHub's list changes, on a Refresh,
  or in the next session: no tick looks for it.
- A `gh auth switch` in the moment between the login's read and the write
  still writes as the new account.

## GitHub artifacts (images)

CAR-623, step 4 of the two-way sync (CAR-560). The owner (2026-12-16): "I want
a two way sync - like comments and threads"; imports "do count. They're a
review artifact like any other". Screenshots are the main reason reviewers
attach artifacts.

**GitHub's side** (checked 2026-12-30). Artifacts are text only: an image is a
user-attachments asset the Markdown body links. Upload:
`gh api "https://uploads.github.com/user-attachments/assets?name=&content_type=&repository_id="
--method POST --input <file>` answers 201 `{url}` (the endpoint of `gh`'s
`--attach`; not in the public REST docs; png, jpg, gif, webp, svg). Download:
`gh api <asset url>` gives the bytes; without a token GitHub answers 404, so a
browser can't load them. **Nothing deletes an upload.**

**Push.** The same toggle and states as Markdown, for PNG, JPEG, GIF, WebP and
SVG (AVIF, BMP and ICO say "GitHub takes PNG, JPEG, GIF, WebP and SVG images
only"). The confirm adds "An uploaded image can't be deleted." The push
uploads the version's bytes (checked to be what the name says), then PUTs the
artifact as that one image, `![<name, escaped>](<asset url>)`. The asset is
recorded per blob (`artifact-asset`) before the PUT, so the same bytes are
uploaded once. Any asset known for a version's bytes counts as that version,
however GitHub's text writes the image (`<img>`, another alt text); and before
uploading over a GitHub version that is one image this machine knows nothing
of, its bytes are compared once, and equal ones are adopted.
Upload errors are the PUT's: a 404 or plain 403 is "no write access", another
4xx "GitHub refused it: …", neither retried as is; the rate limit waits the
time GitHub names (for the PUT and the reads too, at most an hour); anything
else is retried with the backoff. The `gh` login is asked right before the
upload (everything read for it comes first) and again before the PUT.

**Lost answers to uploads.** Nothing lists uploads, so an unanswered one (no
answer in 10 minutes, a 408, a 5xx) may have stored an asset, and sending it
again may add another. After **3** unanswered uploads of the same bytes crb
stops ("GitHub didn't confirm the upload; Refresh tries again") until a
Refresh, a new version or a toggle, which allows 3 more; two sides with the
same bytes share one try. So each round of 3 can leave up to 3 assets unused
(2 when the third lands). The count is crb serve's memory: a restart starts it
again. The rate limit's refusals don't count.

**Pull.** An artifact whose newest body is just one attachment image (Markdown's
form, or the `<img>` GitHub's editor writes) and whose name ends in one of
those extensions is an **image file**, `github/<creator>/<name>`: the image
view, compare between versions, the since view. Its bytes are downloaded,
checked against the name (an SVG is only served sandboxed, as repo SVGs), and
stored under the import caps; over a cap, gone or not that image, the row says
so. Each version is read on its own:

- A **4xx** (but 401, 408 and the rate limit) is final: "Image not found".
- A **failure that may pass** (408, 5xx, no answer) keeps every version that
  was read, says "Couldn't be read, tried again later", and reads that
  artifact again after 1 minute, doubling to 1 hour; at once on a Refresh or a
  change on GitHub. The **rate limit** also keeps what was read, and waits the
  time GitHub names.
- A version read late is ordered by GitHub's version numbers, not by when it
  was read: an older one is never the current one.
- A download stops at what can still be accepted (the file cap or what is left
  of the import cap), and what was skipped for good (too big for either, not
  that image) is remembered while crb serves, so a new session doesn't fetch it
  again.

An older version that isn't an image goes into the artifact's `.md` file (once
its newest image is read, or left out for good). Everything else is Markdown, as
before. An artifact whose highest imported version is `.md` stays `.md`; an
image file whose artifact's newest version is text now becomes a new `.md` file.
The file that isn't the artifact's newest (the image then, or the older text)
says "**Replaced on GitHub**": it keeps its marks and never reads as what GitHub
shows, also after the other file is removed here.

**A newer version left out for good** (over a cap, gone, not that image, not
text, an unsafe maker's name; CAR-651): everything imported of that artifact says
"Replaced on GitHub", and the version stays listed as left out, with its reason,
in every session (the mark is recorded, `artifact-left-out`, so it holds after a
restart and before GitHub is read again). Such an artifact doesn't count as `.md`
to stay so: a next version that is one image is an image file. A newer version
that imports clears the mark from its file. Our own pushed image is
recognised by its body and never imported; the reviewer's other machine
imports it as an image file (and records its asset, so attaching the same
bytes there uploads nothing), hidden once the link reaches it.

**Images in Markdown artifacts.** `GET /api/r/<id>/github-asset/<uuid>`
(behind the access key) fetches an asset with `gh`: the id alone is taken and
matched exactly, the URL is built from it, at most 10 MiB, image bytes only (an
SVG with the sandbox CSP), an immutable cache, nothing stored. The rendered
view of an artifact loads exactly such URLs through it, on their own, with the
loading skeleton; an HTML block made only of such `<img>`s shows the images.
Other remote images stay click-to-load, and repo Markdown is unchanged.

**Known limits.** A version that couldn't be read, older than the newest one
that was, is not asked for again after `crb serve` restarts (until GitHub's
artifact changes). What was skipped for good is downloaded once more after a
restart (never past the cap). A Markdown artifact that links other local files
is pushed as it is: those files are not uploaded and the links are not rewritten. An image
version over 5 MiB (GitHub takes 10) is not imported. An edit on GitHub that
changes only an imported-back image's alt text, not the image, is not shown
(the file is the image's bytes). An image in a repository's own Markdown, or in
a comment, that is an asset still loads on a click.

Release note (new): Review artifacts. Attach screenshots, metrics and reports
to any commit, shown first in Files changed.
