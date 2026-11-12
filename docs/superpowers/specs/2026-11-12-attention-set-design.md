# Attention set

Linear: CAR-47. Status: design, for the owner's review.

## Why

Each open PR has a small set of people whose turn it is to act: usually the
author, then the reviewer once the author asks for review, then the author
again, back and forth. The concept is Critique's (and Gerrit's copy of it).
The owner:

> "At every given point, only a small subset of people are supposed to be on
> the attention set of a PR: usually it's the author, but once the PR is
> ready for review, it should move to the reviewer. This should be an
> explicit action by the author - e.g. request review from github. Once the
> reviewer finishes reviewing, he can pass the PR back to the author, again
> an explicit action (e.g. request changes or comment on the PR). Then
> there's a back and forth, where every actor always needs to communicate
> explicitly when he think it's no longer their turn. Multiple actor on the
> attention set should be supported, but it's not the main flow."

Home already has a Turn column computed from a fixed rule table over PR
facts, including guesses such as "the last activity was the author's, so
it's the reviewers' turn"
(`docs/superpowers/specs/2026-10-28-home-and-always-on-server-design.md`,
"Turn"). That spec called the table "the seed of the attention set". This
design replaces it: the turn moves only on explicit acts.

## Goals

- Every open PR row shows, at all times, who is in its attention set: their
  GitHub avatars, with a reason for each.
- A **Your turn** section at the top of Home, above everything else, holds
  every open PR whose set includes the viewer.
- Hand-offs are GitHub actions, so people who never open carbonless see them
  and can make them: submitting a review ends the reviewer's turn;
  requesting or re-requesting review starts it.
- Inside carbonless, every hand-off shows who is next before it's sent,
  pre-filled by the rules and editable (Gerrit's reply dialog).
- "Waiting on" goes away, replaced by handing the PR to that person.
- **The set is stored in git and shared through it** (owner, 2026-11-12:
  "I'd like the attention set to be computed and stored in git. Any change
  should sync both git and github, but I want us to go towards a shared
  storage in git"). Every hand-off in carbonless writes to both: a git event
  and the GitHub acts above. GitHub stays a mirror for people outside
  carbonless and a source for what they do there.

## Non-goals

- Notifications of carbonless's own (email, push). GitHub already notifies
  on review requests and assignments.
- Shared repo settings. The assignee choice is the reviewer's own (owner:
  "I don't want to store shared repo settings for now").
- Changing the per-thread attention set (`src/server/attention.ts`) or the
  bots question (CAR-48).

## Anti-goals (what would make this a failure)

Lessons from GitLab's attention requests (live two days in 2022, removed in
15.4) and Gerrit's trial:

- **A turn lost as a side effect.** Nobody leaves the set except by their
  own act or an explicit hand-off that names them. (GitLab: adding another
  reviewer cleared your attention.)
- **Everyone's turn at once.** The author handing back must not wake every
  reviewer, only those still waiting on something. (Gerrit's first version.)
- **Real work hidden.** The set never hides a PR or drops it from Home; it
  only orders and labels. (GitLab's badge counted attention requests only:
  "1 when I have 9".)
- **Accidental toggles.** No one-click control flips someone's turn; a
  hand-off always shows the resulting set before sending.

## The rules

The set is computed per PR from two streams merged in time order: the
hand-off events stored in git ("Storage in git", below) and GitHub's
timeline. A git hand-off sets the whole set; GitHub events after it change
it person by person, by the table below. With no git events, the set is
GitHub's alone, so PRs nobody handled in carbonless still work. Bots never
join it, and their events are ignored. Logins compare case-insensitively.

**Events, oldest first** (GitHub's timeline):

| Event | Effect |
|---|---|
| Review requested from *p* (also a re-request) | *p* joins ("review requested by *x*"). If the author made the request, the author leaves: they handed off. |
| Review request for *p* removed | *p* leaves. |
| *p* (not the author) submits a hand-off review (below): Approve, Request changes, or Comment | *p* leaves. The author joins: "changes requested by *p*", "*p* commented", or "approved by *p*". |
| *p* assigned (only when assignees are on for this repo, below) | *p* joins ("assigned by *x*"). |
| *p* unassigned (same condition) | *p* leaves. This includes the author. |

The author is a person like any other here: whichever of their events is
latest decides. A hand-off review by someone else or being assigned puts
them in; a request they make or being unassigned takes them out.

**Which reviews hand off.** GitHub records every thread reply and every
single inline comment as a review in state COMMENTED with an empty body, so
"a review was submitted" alone would hand off on every reply. A review hands
off when it is Approve or Request changes, or a Comment with a summary
(non-empty body) (owner, 2026-11-12: "Only approve/request changes/comment
count"). carbonless's own Comment
always has one (the verdict card requires a message). Replies, single
comments and a github.com review of inline comments with no summary don't
hand off: the reviewer keeps the turn, which shows, and they can Pass.

Pushes, thread replies, issue comments and labels change nothing.

**Then, in order:**

1. Merged or closed: the set is empty.
2. Draft: the set is the author alone ("draft").
3. Otherwise, the result of the events. When that is empty, the author
   alone: "request review" when the PR has never had a reviewer, else
   "nobody else". An open PR is never without a holder (Critique's rule).
4. When the author holds the set because every reviewer approved, the
   author's reason reads "approved, merge".

**Invariant, enforced in code and tested:** on an open, non-draft PR,
every pending user review request GitHub reports (`reviewRequests`) is in
the set, and so is every current assignee (assignees on) with no later
leaving event in the window ("since" unknown when the assignment is older
than the window). A truncated or odd timeline can add people, never lose
them. Rules 1 and 2 (closed, draft) win over it: a reviewer requested on a
draft doesn't hold the turn until it's ready, as on Home today.

**Teams.** A pending team request shows as the team's avatar in the set,
for as long as GitHub lists it. A team that includes the viewer doesn't
put the PR in Your turn (it stays in Up for grabs, as today).

**"Since".** Each holder keeps the time of the event that put them in. It
shows in their tooltip ("review re-requested by dana, 2d") as relative
text with the exact time on hover (`RelativeTime`).

### Examples

| Story | Set |
|---|---|
| Author opens a PR, no reviewers | author ("request review") |
| Author requests Alice | Alice |
| Alice requests changes | author ("changes requested by alice") |
| Author re-requests Alice | Alice |
| Alice approves | author ("approved, merge") |
| Author requests Alice and Bob; Alice approves, Bob is still requested | Bob, author |
| Bob comments (a question); in carbonless he keeps himself on the Next line | Bob, author (see "Keeping your turn") |
| Assignees on: author assigns Carol | Carol, plus whoever else holds it |
| Assignees on: Carol reviews on github.com, stays assigned | author (the review is later than the assignment) |

## Handing off in carbonless

### The Next line

Wherever carbonless submits a review (the verdict card on Final Verdict and
at the end of Files changed), the card shows a **Next** line: the avatars
of who will hold the set after this send, as removable chips, plus an Add
button (the people picker that "waiting on" used, `GET /api/home/people`).

Pre-fill:

- **A reviewer submitting** (Approve, Comment, Request changes): the author
  only; the reviewer is off. The author's chip is locked (tooltip: the
  review hands the PR to them), since the review itself puts them in.
- **The author submitting** (Comment on their own PR): every reviewer who
  hasn't approved: requested ones, those who requested changes, those who
  only commented, and those whose approval was dismissed. Approvers stay
  off unless added (owner: "It should go back to everyone who's a reviewer
  and didn't approve yet").

Sending performs, after the review itself posts, the writes that turn the
chips into the set: request review from each person on the line (REST
`POST …/requested_reviewers`), withdraw requests that were removed from it
(`DELETE …/requested_reviewers`), and, with assignees on, assign and
unassign to match. When the author hands off to someone whose request is
already pending, carbonless withdraws and re-sends it, so GitHub records the
hand-off (an event by the author, which takes the author out) and notifies
them again **(call)**. Without that, nothing would be written and the
author would stay in, contrary to what the line showed. One press, one review, as
today; the hand-off writes follow it, and a failed one shows as a yellow
notice with GitHub's message (the review stays posted), like a refused
dismissal does now.

### Pass to…

Replaces "Waiting on" (owner: "Waiting on should be replaced by adding Bob
to the attention set and removing yourself"). Two places:

- Home: the row's hover actions (desktop) and the row's action sheet
  (touch), where "Waiting on" was.
- The review page header: the set's avatars and the same button.

It opens the same Next line, pre-filled with the current set minus the
viewer (the author's pre-fill above when the viewer is the author and the
set is theirs). Send performs:

| Who | Without assignees | With assignees |
|---|---|---|
| Adding a reviewer, or anyone else | request their review (this makes a non-reviewer a reviewer) | assign them |
| Removing yourself as a reviewer | withdraw your own review request | unassign yourself (and withdraw your request if pending) |
| Removing yourself as the author | the requests to the people on the line (re-sent when pending, as above) take you out | unassign yourself, plus the same requests |
| A reviewer adding the author | not offered: the chip is disabled, tooltip "hand back with a review" (no GitHub act but a review puts the author in) | assign the author |

The line can't be emptied: Send stays disabled with no one on it.

### Keeping your turn

A reviewer who only asked a question can keep themselves on the Next line.
After the review posts, carbonless re-requests their own review (with
assignees on: keeps them assigned). GitHub allows this (checked, below).

### The assignee question

Assignees mirror the set only where the reviewer said so, per repo. There is
no default (owner: "No default - just ask each time"): the first time the
viewer opens a Next line in a repo they haven't answered for, the line
shows the question inline, "Use assignees for the turn in owner/repo?",
with Yes and No. Send is disabled until it's answered. The answer is saved
in the machine's config (`config.json`, a per-repo map, e.g.
`"repos": { "owner/repo": { "assignees": true } }`) and can be changed in
Home's view settings next to the repo. Until answered, assignees are not
read either (**call**).

Consequence, accepted: two viewers with different answers can read
GitHub's assignment events differently. Hand-offs made in carbonless don't
differ, since the git event carries the set itself; only assignments made
on github.com do. The answer stays the reviewer's own (owner, 2026-11-09:
no shared repo settings for now), not stored in git.

Writes never touch an assignee who isn't part of the change on the line.
Assigning needs triage access: when GitHub refuses, the notice says so
and the review request still goes out.

## Home

- **Sections:** Your turn (new, first), then Mine, Reviewing, Up for grabs,
  Other open, Recently closed, as today. Each PR appears once: in Your turn
  while the viewer holds it, back in its role section after. A row in Your
  turn shows the viewer's role as an icon (author or reviewer, with a
  tooltip).
- **Every row shows the set** in place of today's Turn cell: up to three
  avatars, "+N" past that, the viewer ringed in `accent` and listed first.
  Each avatar's tooltip: login, reason, since. Closed rows show nothing.
  On a phone the avatars stay on the row's second line.
- **Order** inside each section: newest `updatedAt` first, as today (the
  "viewer's turn first" rule is moot now that those rows are in Your turn).
- **Snooze** still works everywhere, Your turn included: the row folds and
  the section's footer counts it. Waking on activity is unchanged.
- **"Waiting on" is removed:** the annotation, its hiding, its picker entry
  and the `wait` op. Old `pr-waiting-on` events in `refs/crb/inbox/*` are
  ignored when read and never written again (they're small; nothing is
  migrated). `hidden: "waiting"` goes.

## Constraints

- Principle 3 / GitDB: one new ref per writer per repo ("Storage in git"),
  measured before it ships. The inbox ref loses an event type.
- Principle 4: git and GitHub are the shared state; no server.
- Principle 5: Next line and Pass to… work at 360px (the picker is the
  existing 85%-tall phone sheet), 40px taps.
- Principle 6: avatars and icons carry it; reasons live in tooltips.
- Principle 7: only review requests, reviews, assignments, draft state and
  PR state count. Pushes, force-pushes and rebases change nothing.
- Writing to GitHub: hand-offs are explicit presses. Add them to
  `docs/product-rules.md` "Writing to GitHub" and CLAUDE.md's list.
- Loading rule: avatars show a spinner while a repo's facts load, never an
  empty set that reads as "nobody".

## Storage in git

Follows `docs/gitdb-design-principles.md` (cited as GitDB *n*); one
departure, stated below.

**Ref:** `refs/crb/attention/<writer>` in each repo's cache clone, one per
person who has handed off a PR in that repo, written only by them (GitDB 3),
events only (GitDB 5), in the commit format of
`docs/review-data-storage.md` (empty tree, a human summary line, `v`, `id`,
`type`, `ts`, `by`, `actor`, `details`; slug identities, compare-and-swap;
GitDB 6, 7, 8, 13, 19). It is a separate ref from `refs/crb/inbox/<writer>`
because the fetch pattern differs (GitDB 3's exception): everyone reads
everyone's attention ref, while the inbox (snooze, notes) is the reviewer's
own.

**Departure from GitDB 16 (one unit per ref):** the ref spans every PR in
the repo instead of one ref per PR. Home needs the set of every open PR at
once; per-PR refs would make each Home refresh fetch one ref per open PR,
and listing them (`ls-remote`) grow with every PR ever handed off. One ref
per writer keeps both bounded by the number of people. Reading one PR's set
folds the writer refs' events for that PR, cached by the tips' OIDs
(GitDB 17).

**Event:**

| Type | Payload |
|---|---|
| `attention-handoff` | `pr` (number), `set`: `[{ login, reason }]` (the full set after the hand-off), `after`: the GitHub time of the newest timeline item read back after the hand-off's GitHub writes, `github`: what was written (requested, withdrawn, assigned, unassigned logins; refusals) |

- **Order:** the fold places a git event at its `after` (GitHub's clock,
  not the writer's), after any GitHub item with the same time, then by `id`.
  So the GitHub acts a hand-off made itself (its review, its requests) sit
  before it and are covered by its `set`, and clock skew between machines
  can't reorder hand-offs (GitDB 11's deterministic rule).
- **Write rule**, checked on write and on read (GitDB 18): `by: "human"`;
  the writer's slug matches `actor`; the actor is the PR's author, or held
  the set, was requested, reviewed or was assigned on the PR before `after`.
  An event that fails is skipped by readers.
- **Fails safe:** git can only take people out through a valid hand-off;
  the invariant (pending GitHub requests and current assignees are always
  in) still applies after the fold, so a forged or corrupt event can add or
  reorder, but can't take a turn from anyone GitHub says has one.
- **Writing:** the GitHub writes first, then the git event (one local
  commit, right away; GitDB 10). A GitHub write that fails is recorded in
  `github` and the `set` still says what the reviewer chose; the notice
  says GitHub didn't follow.

**Sharing:** the ref is pushed to and fetched from the repo's remote.
Home lists writers with `git ls-remote <remote> 'refs/crb/attention/*'`
(names only, GitDB 15) and fetches those refs on each refresh; pushes
follow the review refs' squash-before-push rules
(`docs/review-data-storage.md`, "Writing"). **Sync with the remote doesn't
exist yet (CAR-12)**: see "Open questions".

**Measure (GitDB 22):** before the format is final, simulate a repo with 20
writers, 5,000 PRs and 6 hand-offs each; record packed size after `git gc`,
a Home refresh's fetch time with nothing new, and fold time, in
`docs/review-data-storage.md`.

## Data

- Home's details query (`src/server/home/prFacts.ts`) adds timeline items
  `REVIEW_REQUESTED_EVENT`, `REVIEW_REQUEST_REMOVED_EVENT`,
  `ASSIGNED_EVENT`, `UNASSIGNED_EVENT`, plus `PULL_REQUEST_REVIEW` (already
  read) with actors and times, and `assignees`. The window size is the
  builder's, within the existing cost budget; the invariant above covers
  truncation.
- `Turn` in `src/shared/home.ts` becomes the set:
  `{ login, reason, since, team? }[]` plus a label for "merge" / "request".
  `Annotations.waiting` goes.
- The review page reads the same set for its header.

## GitHub behaviour (checked on carbonless-scratch, 2026-11-12)

Probed with a second account (`carbonless-test-user`, Write on the repo) on
two temporary PRs, since closed:

1. **Any comment by a requested reviewer drops their request.** A single
   inline comment or a thread reply removes them from
   `requested_reviewers` (seconds later, not at once). So GitHub's list
   loses a reviewer who only replied, while the fold keeps them (the owner's
   rule: only Approve, Request changes and Comment hand off). To keep GitHub
   telling the same story to people outside carbonless, after carbonless
   sends a reply or a new thread for someone who holds the set as a
   reviewer, it re-requests their own review **(call)**. Replies sent on
   github.com aren't repaired; the invariant only adds people, so the fold
   is unaffected.
2. **A reviewer can request and withdraw their own review.** Both work for
   a Write collaborator and record `review_requested` /
   `review_request_removed` with the reviewer as actor. "Keeping your turn"
   and "removing yourself" work without assignees.
3. Teams: not probed (needs an organisation; the owner's repos are on a
   personal account). The doc's cautious rule stands: a team request never
   puts a PR in Your turn, and the team shows only while GitHub lists it.
4. **No event when a review drops a request.** The timeline has the review
   (`reviewed`) and nothing else, so the fold must read reviews, as it does.
5. **Re-requesting a pending reviewer records nothing**; withdrawing and
   requesting again records both events. This confirms the author's
   withdraw-and-resend for pending requests.
6. **Assigning** by a Write collaborator works and records `assigned` with
   the actor.
7. An author without write access: not probed. On a personal account's
   private repo every collaborator has Write, so the account can't be made
   read-only there. The design already treats a refused request or
   assignment as a yellow notice with the review still posted.

## Tests

- Unit: the fold over every row of "Examples" and each rule, the
  invariant (a pending request missing from a truncated window still in
  the set), bots ignored, assignees on vs off, draft and closed, teams.
- Unit: Next line pre-fill (reviewer, author, approvals, dismissed
  approvals), and the writes a send produces for every row of the Pass to…
  table.
- Unit: the merged fold of git hand-offs and GitHub events (a hand-off
  covers its own GitHub acts; a later github.com review changes it; two
  writers' hand-offs order by `after`; skewed `ts` doesn't reorder), the
  write rule (a forged writer, an outsider's hand-off, `by` not human: all
  skipped), and the invariant after a hostile hand-off.
- Fake gh: timeline events, `requested_reviewers` POST/DELETE, assignee
  writes and refusals.
- Playwright (desktop and phone): Your turn section and row avatars with
  tooltips; Pass to… from Home and the review page; Next line on the
  verdict card; the assignee question blocking Send until answered; a
  refused hand-off write leaves the review posted with a notice.

## Left to the builder

- Exact component split and placement of the header avatars on the review
  page (mockups show intent).
- Timeline window size and query cost.
- Wording of reasons, within the examples' style.

## Open questions for the owner

1. **Sync doesn't exist yet** (CAR-12): today carbonless pushes no refs.
   Either the attention ref's push and fetch is built here, as sync's first
   slice (pushing `refs/crb/attention/*` to the repo's remote, so it's
   visible to the repo's readers, GitDB 20, with the per-repo off switch
   the storage doc plans), or the ref stays local until CAR-12 and GitHub
   is the only shared channel until then.

## Calls made in this doc (for the owner to check)

- One attention ref per writer per repo, not per PR (departure from GitDB 16).
- A hand-off is valid in git only from the author or someone involved in
  the PR; the GitHub invariant still applies after the git fold.

- The author handing off to someone already requested withdraws and
  re-sends the request (they're notified again).
- A reviewer can't hand to the author through Pass to… without assignees;
  they send a review instead.
- Truncated timelines: current assignees are seeded like pending requests.
- Draft and closed win over the invariant.
- After carbonless sends a reply or new thread for a reviewer who holds the
  set, it re-requests their own review, since GitHub drops the request on
  any comment.

- Until a repo's assignee question is answered, assignees are not read.
- A team request never puts a PR in Your turn.
- An author's own Comment review doesn't change the set by itself; only
  their Next line does.
- Thread replies get no Next line; they never change the set.
- Old waiting-on data is ignored, not migrated.
