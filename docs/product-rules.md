# Product rules

Rules learned while building carbonless, on top of the design principles in
`CLAUDE.md`. Follow them when they apply; if a change conflicts with one, raise it.

## GitHub is one comment source among several

Comments will also come from other sources (other hosts, AI, the reviewer's own
notes). Keep shared types provider-neutral (`CodeAnchor`, `CodeWindow` in
`src/shared/types.ts`) and put host-specific mapping in an adapter. Build what
the reviewer sees from carbonless's own data (the clone) wherever possible; data
taken from the host is a fallback, and is marked as such in the data
(`source: "github"`), not only in the UI.

## Flag uncertainty, never show something wrong as certain

When carbonless can't confirm that what it shows is what really happened, it
says so visibly (e.g. the red "different snapshot" chip on a thread whose code
may not be the diff the commenter saw), with a tooltip saying why. The rule
behind a flag fails closed: no verdict means flagged. Fixing the cause comes
later; hiding the doubt is never the interim answer.

## Show what was visible at the time

Times are when something became visible to others, not when it was drafted:
review comments are dated by when they were published (their review's
submission). As-of views show exactly what had been published by the cutoff. A
reviewer's own unsubmitted comments are not part of the PR's history.

## First open is the performance target

The reviewer usually opens a PR once and rarely reloads. Measure and optimise
the first page view (time to header, to the first visible items, to complete),
both right after `crb` starts and when it has been running a while. Never block
a page on slow data: render what is ready, show skeletons per section, and load
long lists in stages (what's visible plus one "load more" page first). Caching
for reloads is secondary.
`CRB_TRACE_DIR=<dir> crb serve` measures these on a real server: the page's
own spans (`browser.ui.header`, `browser.ui.threads_code`, Home's
`browser.ui.repo_done`, ...) with the server's requests under them
(`docs/test-profiling.md`, "Browser spans").
The skeletons and spinners follow "Loading never looks empty" below.
`crb serve` listens before loading anything the first page doesn't need
(the MCP SDK, telemetry, maintenance: CAR-433), so the first page after an
update's restart waits for as little as it can
(`docs/test-profiling.md`, "Startup").

Fewer GitHub calls never at the cost of the first paint (the owner,
2026-11-13: "If you can merge queries in a way that keeps the faster
first-load that's fine"). Only reads the first paint waits for together
share a query (the overview's one query: the PR, its description, comments,
reviews and checks, `overviewQuery` in `src/server/gh.ts`). The threads and
the timeline stay their own calls: GitHub answers a merged query about as
slowly as the sum of its heavy parts (threads and timeline together: 1.4 s
more on a real PR; the threads' first and last pages together: 0.24 s
more), so merging them would make the thread list later. The gh login is kept
per server for 10 minutes (`src/server/viewerCache.ts`), and the page's
first head check answers from the open's read when it is under 10 s old
(`HEAD_REUSE_MS`).
Commits the threads sit on that the clone lacks (a force-push dropped them)
come in one `git fetch` for the whole read, not one per commit (CAR-289: five
such commits took 10.7 s one by one on a real PR).
Opening a review fetches the PR's refs beside `gh pr view`, against the base
it guesses (the one it fetched the PR against last, else the default branch),
and fetches again only when GitHub names another base or a newer head
(CAR-416). Opens of one repo's PRs at once share fetches, and none queues
behind another (CAR-546): those asked together, or before the running
fetch's git starts, go in one; one asked later joins a running fetch that
has its refs (fetching again of its own if that one missed a newer head),
else starts the next fetch at once, beside it, under the same repo lock
hold (it leaves out a base branch the running one brings, and waits for
that one too). Each waiting open's trace has its wait, `crb: fetch wait`,
linked to the `crb: fetch pr` that served it. An open waiting for the repo
lock behind this crb's first clone, init-only fill or PR fetch waits as
long as that stall-watched git or gh runs (its watch ends it if it goes
silent), not the lock's 120 s, which still bounds any other holder and
the local steps around it; a second open of a repo whose
first clone failed fails with that clone's error rather than cloning again
(CAR-596). A review reopening (crb
restarted, or the review closed as idle) answers the reads that need
nothing of its open while the open runs: the merge block's facts, the
Final Verdict's GitHub facts (what changed since your verdict still needs
the open's patch sets), the glossary, the triage (the tab the review opens on always; the rest while nothing was analyzed, asked for or sent back, as only the head says whether an analysis is of an older push; neither where the open may still bring a preset's) and the agent's status while the
agent is at rest (no spawned agent to start, no joined session to
restore: those wait for the open; CAR-593) (`src/server/reopenReads.ts`).
A page's head check never reopens a review closed as idle while GitHub's
head, base and state are as the review last saw them: it answers from one
`gh pr view` with the info the review closed with (`src/server/closedHead.ts`);
a moved head reopens it, as its merge base and commits need the fetch
(CAR-593). Fetches get gh's token once (`gh auth token`, read
again after a refused fetch, and beside a fetch once 10 minutes old, never
before one) as a header for the remote's host, rather than through the
credential helper, which cost a 401 round trip and two gh processes per
fetch of a private repo (~1 s on Linux).
Nothing on the open waits for the fetch that doesn't need it (CAR-459):
GitHub's part of the page's first read (overview, threads' summaries,
timeline) starts beside the fetch, and the page's first read within 10 s
takes it over (`EARLY_READ_MS`; a later one, or a fresh one, reads anew);
a started review's patch set, its snapshot and marks are read beside the
fetch too (its commits are in the clone already). After the fetch come only
the PR head's merge base and its commits over the patch set (one
`rev-list`); the head and the base's tip are read through the shared
cat-file, and a plain base branch name is checked without git.

Count processes, not just time: starting a `git` or `gh` costs ~90 ms on
Windows (more under load) against a few ms on Linux, so a page that runs 50
feels fine here and takes 4-5 s there (CAR-320). No request may start a
number of gits that grows with the PR (files, threads, commits) or the
review (patch sets, refs): object reads go through one long-running `git
cat-file --batch` per clone (`src/server/catFile.ts`), threads' code takes
one `git diff` per commit pair, a comparison's file list, line counts
and clusters come from one `git diff --raw --numstat --patch` (CAR-602;
`spawnCounts.test.ts`, "one git diff per comparison"), ref tips come through that same
cat-file (`readRef`, CAR-326), and patch sets' commit counts come from
one `rev-list`. `pnpm spawn-counts`
prints the processes behind each of the page's first reads, and
`src/server/spawnCounts.test.ts` fails when one grows with the PR
(`docs/test-profiling.md`, "Processes per request").

Nor with the reviews that pile up (the owner, 2026-11-27: "I want it to
stay stable over time"). A review's own page starts the same processes
however many other reviews its clone holds (`spawnCounts.test.ts`, K vs 4K
other started reviews). Home and the MCP `reviews` tool count coverage only
for what they show: Home a repo's rows (its PRs with facts), the tool the
reviews it answers with, never every review ever started (CAR-324). Counted
coverage is kept across restarts in `$XDG_CACHE_HOME/carbonless/coverage/`
(one small JSON file per clone, reviewer and crb build), valid only at the
meta and progress tips it was counted at and for the build that counted it
(version and commit, `buildKey` in `src/server/home/started.ts`): a restart
of the same build counts no review again whose refs didn't move, and an
update counts each shown review once, so a fix to how lines are counted
is never hidden behind older counts. A build its commit doesn't name (a
dev tree with changes) keeps nothing. The file is derived, never the
truth: one that can't be read, of another build, clone or reviewer, or
with an entry that doesn't check out (done over total, an unknown unit,
other tips) is counted again, so it can never show more coverage than the
refs say (principle 2). Files not written for two weeks are deleted.
Which reviews are started, and each one's summary (its PR, patch set head
and last action), is kept the same way in `$XDG_CACHE_HOME/carbonless/started/`
(one file per clone and reviewer, about 350 bytes a review), valid only at
the tips it was read at (CAR-367). It is keyed by its own format version
(`SUMMARY_VERSION`), not the build, so a restart, an update included, reads
the history only of reviews whose refs moved: Home's first load costs the
same few gits with 4x the started reviews. A file or entry that doesn't
check out (another version, clone, reviewer or tips, a summary that isn't
one) is read fresh from the refs; a review that isn't started, or whose
history can't be read, is never kept. A kept summary of a row whose
coverage is counted is checked against that fold (patch set head, last
action) and corrected, so one made by other code never hides a moved head;
a coverage entry also names the head its count was of, and a summary that
says another one (written by another build on the same cache) is a miss.
Bump `SUMMARY_VERSION` with any change to what `summary` reads:
`started.summary.test.ts` hashes those sources and fails until it's
decided. A file in use is marked hourly, so pruning (two weeks unwritten)
takes only those no clone reads.
A shown review whose coverage can't be counted (its patch set's commits
not readable in the clone) shows a muted "?" ("Coverage not counted",
with a tooltip), never "0 / 0" and never a spinner, which would never
stop; each read tries again (CAR-336). The MCP tool answers
`progress: null`.

The viewer's teams (which make a team's request "up for grabs") and orgs
(whose members the waiting-on box suggests) come from one GitHub query,
kept in `$XDG_CACHE_HOME/carbonless/home/teams.json` (CAR-417; the owner,
2026-12-02: "cache the teams list and only refresh it every 30 mins,
while still using the old value in the meantime"). A kept list answers at
once, across restarts too; once 30 minutes old it is read again in the
background (a failure keeps the old one and tries again a minute later).
Only the first read, with nothing kept (another login's or GitHub host's,
or a file that can't be read), is waited for; it runs alongside the PR
list's query. Nothing Home reads from GitHub depends
on the teams: each answer folds its rows with the list as it is then, so a
changed list shows on the repo's next answer and an unchanged one costs
nothing more.

Home's reads take the viewer's login the same way (CAR-462): the last one
read, kept in `$XDG_CACHE_HOME/carbonless/home/viewer.json` too, answers
at once while one older than 10 minutes (or kept from before a restart)
is read again in the background; a switched gh account shows on the
answer after that read. Only a first read (nothing kept, another GitHub
host's, or gh found logged out since) is waited for. What writes in the
viewer's name (a review's open, an annotation) still waits for a current
login (a hand-off too). The page asks the repos it showed last (kept in
the browser) at once, just after the view (at most five), and the server reads at
most six repos from GitHub at a time, a Refresh or Retry going before
the timed reads waiting. Each repo's answer names the login its rows
were folded for: one other than the view's has the page ask for the view
again at once, as does a Pass to… refused as built for someone else.

A repo's first open waits on crb's clone of it (`gh repo clone --bare`: 27 s
of a 29 s open on a large repo), which no later open pays. The owner,
2026-11-24: "If the backend is cloning the repo, UI should show a message
[...] so the user knows this is irregular." While the server clones a repo
for the first time (`isCloning`, `src/server/clone.ts`: from the clone's
start to its end, never while an existing clone only fetches), every open
waiting on that repo says "Cloning <owner/repo> for the first time, this
might take a while": under the opening page's spinner (`/pr/...`, where
Home's open box, its rows and a bare number all go), and once on `crb
<pr>`'s stderr. Both poll `GET /api/clones/<owner>/<repo>` while their open
is pending (the page every second, the CLI every half second): the answer
is the repo's, so an open that joined another's, or waits on another
open's clone, says it too, and the open's own request stays one JSON
answer. A clone shorter than a poll goes unsaid. The review page
(`/r/<id>`) never waits on a clone: a review lives in its repo's clone, so
a reopen finds one there.

A hidden tab barely polls (CAR-421). Review tabs left open in the
background were most of crb's requests (the agent's join poll every 15 s,
overnight too). The owner, 2026-12-02: "instead of pause, let's reduce
frequency". While a tab is hidden, its polls (`refetchInterval`) skip
their ticks (TanStack Query's default: a review route would reopen a closed
review and may ask GitHub). Only the agent's light join route
(`/agent/join`) is still read, once every `HIDDEN_POLL_MS` (20 min) of a
hidden spell by the wall clock (checked every minute, no request, so a
machine's sleep can't stretch it), never at the hide itself, and tried
again twice, 15 s apart, when it fails (`useHiddenTick`, `hiddenRead`,
`src/web/hiddenPoll.ts`). That keeps a spawned buddy alive: its page idle
time (`AGENT_PAGE_IDLE_MS`, 30 min) must stay above the hidden read's
latest moment, and a test ties the two. ⏚ in the tab's title follows the
hidden read: a join request that comes or goes between two reads shows or
clears only at the next (most expire, 10 min, before one), and at once
when the tab is seen. Shown again, every poll that missed a tick reads at
once, then goes on at its own rate (`installHiddenPolling`). On Home those
are the reads its focus refetch already makes (same staleness), so a show
costs no gh call it didn't before.

## Loading never looks empty

Design principle 8 (`CLAUDE.md`). The owner: "Whenever something is
loading, there should be a visible spinner somewhere relevant. An empty
result should always be easily distinguishable for a still loading result."

- **Where the result goes.** While an answer is on its way, a spinner
  (`Spinner`, `src/web/Spinner.tsx`: the spinning sync icon, a tooltip and
  an accessible name to find it by, `role="status"`) or a skeleton (`SkeletonBar`, grey
  bars where text will be) shows in the place the result will take, and
  the region it fills is `aria-busy`. A whole page's code still loading
  shows a spinner too, never a blank page.
- **Never as empty.** Until the answer says empty, nothing reads as empty:
  no 0 counts or 0%, no empty meter, no "None", "No threads", "No
  activity" or empty list, no outline that means "no comments yet". When a
  part of the page is loaded and another isn't (the diff, then its
  comments), the part still loading says so where its results will show
  (Files changed: "Loading comments" in the progress bar, the file tree and
  the open file's bubble; the Timeline: "Loading threads" on a review run
  and its comments).
  A thread's agent panel, before the agent threads are first read,
  shows a spinner in place of the messages; a failed read with nothing in
  hand shows "Agent messages couldn't load" with Retry, kept while it reads
  again (a spinner in Retry's slot, never swapped for a full spinner by a
  refetch; the thread's red agent handle likewise stays, a spinner in its
  icon's place); Send to agent waits until the read answers (a conversation may
  exist unseen); an empty conversation only once the answer has none for
  the thread (CAR-124).
- **In place, never moving the page.** A spinner appears in place:
  showing or hiding it never moves anything (owner, 2026-11-02: "Make sure
  spinners appear somewhere static so the UI doesn't jitter"). It takes a
  slot kept whether or not it spins, replaces something of its size, or is
  laid over; tested by comparing bounding boxes before, while and after.
- **A slow wait says what it waits on (CAR-296).** The owner, 2026-11-24:
  "when possible, I'd like the loading to say what it's doing. So that I
  can know what's blocking me if something is slow". Once a load has been
  pending 1.5 s, one short muted line beside its spinner says the step its
  requests are on, with the seconds spent on it: "GitHub: pr view · 4s",
  "git fetch · 12s", "Fetching dropped commits", "GitHub: PR details 3 of
  13". A fast load looks as before: the page asks nothing until then. The
  line sits in a kept slot or is laid over the skeleton (nothing moves),
  in an `aria-live="polite"` region outside the `aria-busy` one; only the
  label is read out (the seconds are `aria-hidden`), and many panes of one
  wait have one live region. A line whose requests are gone for two asks
  in a row clears, though the load is still pending: a step that ended
  never stays. Where: the opening page (under its spinner; the first
  clone keeps its own wording), the overview's frames (over the first
  one), a thread's code still being built (over its frame's foot), and
  Home's repo chips (in the spinner's tooltip and accessible name, every
  repo in the same asks, 16 requests an ask: a chip has no room for a line; the spinner's tap
  target is 40px around it, so a tap opens the tooltip). `crb <pr>`
  prints each new step on stderr once an open has taken 2 s.
  How: every API request of the page (`src/web/loadingStep.ts`) and of
  `crb <pr>` carries an id (`x-crb-req`); the server keeps each tagged
  request's steps while it runs (`src/server/activity.ts`: every gh and
  git call, and named phases); `GET /api/activity?req=<id>,…` (at most 16,
  checked) answers each one's innermost step and never waits. A request
  waiting on work another started (an open, an overview read, a commit
  batch, a Home repo read, the repo lock) shows that work's step; work in
  parts side by side (an overview read's overview, summaries, texts, code
  and timeline; the lock's work beside its holder's other calls) keeps
  each part apart, so a wait shows a part it waits on. A wait whose work
  shows nothing reads "Working…", never another step. The
  labels are crb's words, mapped from the span names
  ([test-profiling.md](test-profiling.md), "Loading steps"): no paths,
  OIDs, branches or logins.
- **Errors are a third state.** A failed read shows its error (red; or a
  `warn` notice where only a part is missing, per "Flag uncertainty", like
  Files changed's "Threads not shown"; with Retry where it can), never the
  empty state and never a spinner that keeps on.
- **Tested by holding the answer.** Each loading state has a test that
  holds the answer (e2e: the fake gh's `hold`; unit: a held fetch from
  `test/loading.ts`), asserts the loading state is visible and the empty
  one absent, releases, and asserts the result (`expectLoadingThen`, in
  `e2e/fixtures.ts` and `test/loading.ts`). Never a timing race.

## A suggestion list never moves a button

A combobox's suggestions float over what follows the input; they never push
anything. The dialog or sheet holding one keeps its top where it is (a
dialog near the top, room kept below for the list; a full-height bottom
sheet on a phone), so the list opening or closing moves nothing. A click
lands only where its press began, and a press on a button blurs the input,
which closes the list: anything the list moved would miss the click (brief
L, 2026-11-02: Add took two clicks while the list was open). Tested by
comparing the buttons' bounding boxes with the list open and closed, then
one click (a tap) with it open.

## Marks carry only exact changes

After a push, a reviewer's mark moves to the new patch set only when the
cluster it was on traces into the new head with the same removed and added
lines, byte for byte (through a rebase, a merged-in base or a rename),
never across a cluster or line the reviewer unticked. A mark carried into
a patch set counts there as the reviewer's own does, so it carries on to
the next one under the same rules, hop by hop, through any number of
patch sets (CAR-443; owner, 2026-12-05: "change marks don't carry over
from more than 1 patchset ago" was a major bug). Everything else the author
touched is reworked or new, and unreviewed. A carry is stored as a
`carried` event when the reviewer first acts on the new patch set, and a
carried event that doesn't check out (an unknown patch set, a source that
isn't reviewed) is ignored, leaving the cluster unreviewed (principle 2).

A cluster that carries only part of its marks (it grew, or lost lines),
or one marked a piece at a time in the since view, shows partly marked
the way it was marked (CAR-513): cross-offs alone read **partly crossed
off** (a crossed mixed box, "Cross off the
rest"), and its box crosses off the rest, never reviews it; with any line
reviewed it reads partly reviewed, and its box reviews it whole. The
file's "Mark remaining reviewed" reviews only the lines left unmarked:
a cross-off (carried or the reviewer's) stays crossed off and a carry
stays carried (CAR-557), and "Unmark reviewed" afterwards leaves the
cross-offs as they were. "Cross off file" still crosses off each
unreviewed cluster whole, which its "Undo cross-off" resets.

## Interdiffs are first-class

Reviewing what changed since an earlier patch set is as natural as
reviewing the whole change (principle 9; owner, 2026-11-22: "I want
interdiff and basediff comparisons to have feature parity as much as
possible"). A feature built for the full diff works in the since view
in the same change, or the since view says why not where the feature
would be; a full-diff-only feature is a gap with a ticket. Numbers the since
view shows on its old side are the compared patch set's: anything stored
or sent (a move, a comment, a link) goes through the full diff's lines,
never the interdiff's own numbers (thread moves: `moveEnd`,
`src/web/files/threadMove.tsx`). Whether a line takes a GitHub comment
is GitHub's diff's call too, never the interdiff's: a line the since view
shows as changed that reads as the base (a later patch set put it back)
isn't in GitHub's diff, so Comment, the agent's Comment on GitHub and a
suggested comment are off there ("Same as the base: GitHub can't take a
comment here"), and the server refuses it before calling GitHub
(`DiffLine.offGithub`, CAR-293). A GitHub refusal of lines that check
out says the PR moved on, with refresh.

## The since view shows only what changed since

A comparison of two patch sets (PS*n* → PS*m* or → the PR's head) shows
only what changed between them (owner, 2026-12-05: "it should only show
diffs between ps2 and ps1"; the reviewer: "I shouldn't see any other
diffs in this view"). A line unchanged since PS*n* has no row of its own
there, even one left unreviewed at PS*n*, and a file the author didn't
touch since shows nothing ("Nothing to read since PS*n*"). Such lines
are the full diff's (base → head): that is where everything still
unreviewed is found, and the since view surfaces them in no form (no
row, banner, toggle, collapsed section or count). Its counts, the
header's box and "Mark remaining", the file's finish and the "to read"
count only the rows it shows (`sinceUnits`, CAR-444). The agent's `diff`
read of a since view is the page's: the same files and rows, no
leftover lines named.

## Re-review never hides a change

The since view, the "needs eyes" filter, carried marks, thread placement
and the verdict's since line organise what changed; none of them removes
anything. Every unreviewed cluster stays countable and in the full diff,
one drag of the comparison base away; a reviewed cluster the author
removed shows as `gone`, a file-level one (a mode, a binary file, a
submodule pointer or a rename reverted since) too, with its label and a box of its
own (CAR-297); a thread that can't be placed is listed under its
file or under "Not in this comparison" until it is resolved; a failure
says so where the answer would be. "Nothing to read" and "nothing to
re-read" show only when the engine's answer says so: the since view's
"Nothing to read since PS*n*" when nothing changed since PS*n* (no since
unit left: no reworked, new or gone change between the two); it is
green only when the full diff has nothing unreviewed either, else muted,
never a "done", and a file untouched since but left unreviewed gets a
muted "unchanged since PS*n*" dot, never green "carried" (CAR-444); a
file that did change since, once all of that is marked, a muted "read
since PS*n*" dot, never "unchanged since" (CAR-445). A tick that
finishes a file in the since view closes it and moves on however fast
the ticks come: while the comparison moves to the patch set the first
tick started, the answer of the same two snapshots counts, and a tick
made with no answer in at all is judged once it lands, never by the full
diff's clusters: the file closes then only if that tick finished it
(something of it left before, nothing after; an untick or a reset never
waits), it is still the open file, nothing else was opened or closed
since, and its save is stored (a failed save keeps it open) (CAR-445).
The
full diff's "nothing to read" is an identical diff with no reworked, new
or gone cluster. Approving again on an identical diff posts a review only
on the reviewer's press.

A carried thread sits where it is placed now, but shows the code it was
written on (owner, 2026-11-14): a rewritten line's card has its own
patch set's lines in the "Original Reviewed Change" box, never the lines
it sits on now (those are the diff's own row); while that code loads, its
frame.

## A carried thread follows its statement, or says it can't

When the lines a thread was written on were replaced since (a hunk of
the trace's diff removes them and adds others), the thread goes to the
replacing line that resembles it: the side-by-side view's similarity
pairing (`src/shared/linePairing.ts`, whitespace not counted, so a
re-indented line is the same line) of the hunk's removed and added lines,
then of the hunk with its neighbours across a few lines that git cut it
at (a `}`, a blank line, one other line, never a line opening a block such
as a function header, nor a lone closer at the left margin such as a
function's closing `}`: the next function is other code; Markdown, YAML or
top-level Python at the margin still joins). A line that finds nothing
alike, cut off by such a boundary from code added beside it, is
`rewritten` when its text says something on its own (it may have gone
there), else `deleted`. A line the pairing leaves alone still goes to the
replacing line it most resembles between its neighbours' partners, when
that is close (two lines merged into one). It shows as "changed since the
review". Nothing replacing it resembles it: it is listed under its file as
`deleted`, with the nearest line above, never put on whatever line took
its place. When it can't be told, it is `rewritten`, also under its file:
a pairing too large, a text that can't be read, a line with no word (a
`}`, a blank line: its likeness says nothing), or two lines past its own
hunk as like it as each other. A range maps to the span its surviving
lines landed on; one whose every line with a word is gone is gone too,
never kept alive by a `}` or a blank line that stayed. Owner, 2026-11-18
(CAR-95): reuse the side-by-side similarity; measured on a real review's
threads with `pnpm score-carry` (`docs/thread-carry-corpus.md`).

A line edited in place keeps its thread there: when every line with a
word within three lines of it stayed or was paired in place beside it, or
when it sits between the lines git kept nearest above and below it (one
of them of unique text), nothing elsewhere contests its partner, however
alike (a version bumped with the old value copied into a new section, an
assertion changed with the old one in a new test, a function copied and
the original edited, even with a neighbour deleted). Unless it swapped
with a look-alike (CAR-279): two edited lines a few lines apart (their
hunks joined, or within three lines), or further apart in one block
(CAR-294: up to 30 lines, at the same indentation, with no less indented
line between them, such as a function's `}`, a YAML parent key or a
Python `def`; at the left margin no `}`, block opener, Markdown heading
or INI `[section]` either), each resembling the other's
replacement more than its own. Crossed both ways by 0.1 or more (about
one word in ten), each thread follows its own text to the
other line ("moved since"); crossed one way only, or by less, it is
`rewritten`: a guess there would put a thread on a wrong line. A tie
(twins, the same text twice) is no crossing: it stays. Both lines kept
the word that told them apart (a key, `primary_host:`; a subject,
`expect(primary)`) and only their values swapped: each stays on its own
line; only one kept it: `rewritten`. Generic lines, either one under 14
letters and digits (`return err`, `return false`, `return nil, err`),
never move on a crossing: `rewritten`. Further than three lines apart,
only a clean swap counts: a crossing one way only, or by less, is passed
over and the edit in place stands, since there it is as often a chain of
edits under one subject (`"pending"`→`"active"`, then
`"active"`→`"archived"`); a far look-alike never unplaces a thread. Two lines told apart only by a number (`toBe(200)`, `timeout = 3000`)
are look-alikes by chance more often than swapped: each stays on its edit,
and so does a block's header renamed (a test's title, a method's name, a
`case` label fixed onto its body: the block stayed). Look-alikes in two
functions or sections never swap: they stay as edited in place. A line
that keeps its own key, the text before its first `=`, `:` or `(`
(`handlers["users"] =`), stays, whatever words its new value shares with
the other line's key. Nor does a swap when either line's
block was found moved elsewhere (or the crossed line is where another
block moved): `rewritten`. The check is made before anything else on the
line's partner nearby, so both lines of a pair decide alike, even when a
deletion beside one unanchors it.

A block moved elsewhere in its file takes its threads with it
(`src/shared/tracer/moved.ts`): the commented line found again among the
file's added lines, equal ignoring whitespace, inside a run of the removed
lines around it found again line for line (equal, or alike beside an equal
one), of two lines with a word or more and at least 20 letters and digits
on its equal lines (git's `--color-moved` minimum). A deleted line (no
partner nearby) follows it only when the run carries all of its hunk's
removed lines with a word, two at least, those with their own edited
version at home aside (they stayed): an extracted method, a block moved
whole. Boilerplate dropped from a function that is still there (two or
three of its lines, `t.Parallel()` and a `ctx :=` line) and found in new
code did not move (owner's call, 2026-11-23: wrong is worse than
unplaced). A line with a partner nearby only lets a move contest it when
the run carries more than half of its hunk. A block header that differs (`func a() {` against
`func b() {`) ends a run. The thread shows "moved since" on its new line.
A line opening a block (`const (`) that didn't move itself, but whose
whole body (two lines or more, with the opener all of its hunk) did, goes
to the body's first line, and counts as carried for its body's lines, only
when the body now sits directly under an opener like it (`const (` under
`const (`). A block dropped from an `if strict {` or a `with
mock.patch(...):` and found under another opener left its opener behind:
it did not move. An identical block that appears twice, or two runs within a
clear margin of each other, is ambiguous: `rewritten`. With no move
decided, a line whose text is still among the added lines, and says
something on its own (20 letters and digits, or once in the old file), is
`rewritten`, never `deleted` (that would be a false claim); a generic one
(`t.Parallel()`, `return err` used all over) stays `deleted`. A partner nearby that isn't
held like that competes with the move, if any, and with the file's
look-alikes (about as alike, within 0.15, or more): the one whose
surroundings (three lines each way) also resemble the old ones wins, by a
clear margin, and a line elsewhere only when its surroundings, not its
likeness alone, lead. A neighbour git kept at home with unique text never
counts for a line elsewhere (it stayed: a look-alike of it there is a
copy). A line in new code (inserted, or with nothing kept around it) never
wins against a partner nearby: a copy of the old code and the statement
rewritten into new code read the same, so it is `rewritten`. A partner
found equal only across kept lines while another removed line has the
same text, or one where another line's block moved to, is not taken.
Past 64 look-alikes (a generated table), the partner nearby keeps it. A
range split by a move follows its part with more lines. The tuning holds
at its neighbouring settings (a property test: functions sharing
boilerplate, edits, deleted lines and functions, a moved block, and
decoys: copied lines, a copied function edited differently, boilerplate in
new code, a second copy of the block, near-copies). On the same corpus
(CAR-95 step 3) this ended every wrong-line placement; one entry right by
a far look-alike in new code (a test function renamed and rewritten)
became `rewritten`.

## A thread with nothing to trace from sits on GitHub's line

Thread placement traces each thread from the commit it was written on
(owner, 2026-11-11, CAR-116). When there is nothing of its own to trace
from (GitHub gave no `originalCommit`, the commit can't be fetched, or it
shares no history with the base), it is traced instead from where GitHub
puts it now: its current line on the PR's head GitHub gave in the same
answer (never a head learned later), new side only (one line: GitHub's
current start line isn't kept; an old-side line is numbered against
GitHub's merge base, which can differ from ours, so it is `untraced`).
Only that same text places it, with no chip, as GitHub would show it;
GitHub's line rewritten or gone in the viewed snapshot, or its file out
of the comparison, is `untraced` (never "changed since" or "deleted since
the review": no history was followed). With no line from GitHub either,
it is listed under its file as `outdated` when GitHub says so, else
`untraced`. `rewritten` is only ever a real trace's answer. A placement
from GitHub's line carries `source: "github"` in `GET /placements`.

A review thread on an old-side line is checked against GitHub's
`diff_hunk` (owner, 2026-11-23, CAR-8: "do both"): it is traced from the
old side whose text the hunk shows (the merge base then or now, or the
hunk's own run of lines found once in one of them), and when none holds
it, it is unplaced as `base unknown` under its file, never placed on its
line number. A run found elsewhere moves the line only when it tells
enough (3 rows or more, 2 of them not blank or punctuation alone). A
hunk that couldn't be read (even read again) is `couldn't check`, never
"no hunk". An empty hunk is no evidence either way: the base as it stood
at the comment's time is traced from (unknown after a retarget), with an
`unchecked` mark when that isn't today's merge base; when it can't be
told, today's merge base, as before. While its hunk is on its way the
thread is `pending`: a spinner under its file, on no line. A reviewer's
move wins over all of it.

## Every visible cluster is individually markable

The owner: "every cluster visible in the UI in any view should be
individually markable (mark=either reviewed or crossed off)". In the full
diff and the since view, unified or side by side, whitespace shown or
ignored, on a phone too, every unit the reviewer reads as a change (a
cluster's lines, a since-view piece, a collapsed whitespace-only cluster,
a file-level change) has its own reviewed checkbox and cross-off; using
them changes that unit and nothing else on screen, and the state is there
again after a reload. A disabled control says why (a reviewed cluster is
unticked before it is crossed off). The one exception is an earlier patch
set, read-only by design, with its "read-only" chip and "Back to PS<n>".
Tests read the units the same way in jsdom and on a live page
(`test/markable.ts`, `src/web/files/markable*.test.tsx`,
`expectEveryUnitMarkable` in `e2e/fixtures.ts`, `e2e/markable.spec.ts`);
add every new kind of diff row to them.

## A layout can't hide a change

Clusters can be split and merged by hand or by an agent (CAR-240). The
owner: "No matter what cluster splits the user or the AI makes, it's
impossible for a changed line not to appear in the PR diff. If the AI
mistakenly forgot to mark a cluster - it will still appear. Even if a
malicious user tries to hide a change, I want it to be impossible."

**Every changed line of the comparison appears in exactly one cluster,
unreviewed until a human marks it, whatever layout is stored.**

A stored layout holds only boundaries (a cut is two-sided: a split point
in a hunk's removed lines and one in its added lines), never lines or a
state; lines always come from git. A bad entry is dropped on its own (two
clusters join or separate, never fewer lines), and marks stay per line:
splitting, merging or carrying a layout never marks or unmarks anything, and
a merged cluster of a reviewed and an unreviewed part shows partly
reviewed. Tests that try to break it: the layout property test
(`src/shared/layout.property.test.ts`), the markable property test, the
forged-layout e2e and the MCP test that checks no mark changes.

- **Enable Advanced Features.** The selection bar's scissors (Split
  cluster) and the header's reset show only with Settings → Enable
  Advanced Features on (per browser, off by default). The scissors also
  merge: picking across two clusters makes the picked part one (owner,
  2026-12-06); there is no join button. The new cluster is exactly what
  was picked, in unified and in side by side (side by side: the picked
  rows, both columns; owner, 2026-12-07: "The scissors should cut what I
  ask exactly"). Layouts that already exist (the
  reviewer's earlier ones, an agent's) show either way: they are review
  data, and the invariant doesn't depend on the setting. An agent splits
  and merges through MCP with no setting needed.
- **A custom boundary looks like a default one.** A boundary made by hand
  or by an agent draws exactly as the default boundary between two
  clusters (each its own box and rail, the seam where two touch), with no
  divider or control of its own; authorship is data, never shown.

## A split can't hide a change

An agent can split a review into chapters (CAR-34): an order to read the
PR in, each chapter holding some of its changed lines. The owner, on the
prototype (2026-12-09): "Working in this order would've been a godsend."
A split is an order, never a filter.

**Every changed line of the comparison is held by exactly one chapter or
is Unplaced, unreviewed until a human marks it, whatever split is
stored.**

- **Rows come from git.** A chapter names rows (file, side, line). A row
  that is not a changed row of the patch set is dropped on read, so no
  line can be invented.
- **Unplaced is computed, never stored:** the diff's rows minus the rows
  a chapter holds. The latest placement of a row wins; a row one event
  gives to two chapters is held by neither.
- **A split holds no state.** A chapters event can't carry a mark
  (refused on write, dropped on read), no chapters tool writes one, and
  every reviewed count comes from the line marks. The review's progress is the
  same with or without the chapters ref.
- **A bad event can't take a row out of the review.** A row no chapter
  validly holds is Unplaced. A missing or corrupt event leaves its rows
  where the events before it put them. A forged one can do no more than a
  real one: move a row between chapters and Unplaced, never out of the
  review.
  A chapters event forged into another ref is dropped there before its
  id is compared, so it can't take a real event's place.

- **A hand change never marks.** The reviewer's own changes (Move to
  chapter and its Undo, Remove chapters; CAR-539) write the same events
  an agent's do: rows move between chapters and Unplaced, no mark moves,
  and All and the PR's progress are the same after. A forged request can
  at worst leave lines Unplaced. `e2e/chapters-move.spec.ts` checks All's
  progress around every move, and the invariant spec walks moves, undos
  and a removal against git's rows and the marks made before.

- **A split the page can't read hides nothing.** An event the server
  can't read (not JSON, the wrong shape, over a limit, a broken tree
  rule, an agent's with no agent, one for a patch set the review lacks)
  is dropped whole: the page shows the split before it, or none. A read
  that fails leaves All as it is, with Retry. The pages are built from git's rows, the
  split only placing them: a row no page can show is on Unplaced.

Tests that try to break it: the fold's property test
(`src/server/chapters/fold.property.test.ts`: any stored events, forged
ones included, partition the rows), the progress fold's test of
chapters events forged into the progress ref, and "chapters change no
mark and no progress" (`src/server/chapters/review.test.ts`: every
write, marks forged into the chapters ref, a carry). Storage:
`docs/review-data-storage.md`, "Chapters ref". The split shows wherever
one exists (there is no switch). In the browser,
`e2e/chapters-invariant.spec.ts` commits forged events into the
chapters ref, walks All, every page the strip offers and Unplaced, and
checks that each changed line git reports is on exactly one page, under
a box, unreviewed, with the server's count unchanged; All with a split
is All without one, chips aside.

**The since view holds to the same rule.** Every line of what changed
since an earlier patch set is on exactly one chapter's page or on
Unplaced, and on All. A since line goes with the chapter that holds its
rows on the head; a change the push took back (no row on the head) with
the chapter its rows had in the compared patch set, by the answer's
`was`; anything else is Unplaced. The compared split and `was` are as
untrusted as the viewed split: a forged one can move a line between
chapters and Unplaced, never out of the view. A card's bulk mark covers only the lines it draws: without an
interdiff a card draws none, so its marks are off. Missing data (a
compared split that can't be read, no interdiff) never reads "nothing
new". Tests: `src/web/chapters/sinceModel.property.test.ts` (for any
split, compared split and answer, forged ones included, every since
piece is placed once and the pages add up to the since view) and the
invariant spec's "a forged split can't hide a since line" (forged
viewed and compared splits and `was`, a rebased and a merged-base push:
each page walked against git's since rows). Without an interdiff:
`sinceModel.test.ts` and `FileDiff.part.test.tsx`, units only.

## A chapter's page marks only what it shows

A chapter's page shows part of the PR: some files whole, others cut,
each cut card holding only the chapter's lines. Bulk marks cover what is
on screen (the owner, 2026-11-29: they cover only the lines visible in
the current view, never hidden ones).

**A mark on a chapter's page marks the lines that page shows, never the
lines another chapter holds.**

- "Mark remaining reviewed" on a cut card marks the file's lines in this
  chapter; the other chapter's lines of the file stay unreviewed on its
  page, on All and in the server's review.
- In the closed view a file's own tick marks its part alone, and opens
  nothing.
- A chapter holds no state: every page's count, the strip's and the
  chip's come from the line marks.

Tested: `e2e/chapters.spec.ts` ("a cut file: …", "the closed view: …")
and `e2e/chapters-invariant.spec.ts` ("a mark on a chapter's page marks
only what it shows").

## Find never reports fewer hits than the PR has

On a chapter's page Find counts the page's hits and, apart, the rest of
the PR's ("+9 elsewhere"); the press opens All on the same hit.

**On every page, the hits here plus the hits elsewhere are All's hits
for the same words.** A hit in a line the page folds into a "lines
elsewhere" row, or in a line no chapter holds, is counted elsewhere,
never dropped; a split, valid or forged, can't lower the total. A hit in
a folded section is the page's: the step to it unfolds the section.

Tested: `e2e/chapters-find.spec.ts`, and every forged case of
`e2e/chapters-invariant.spec.ts` (on each page here plus elsewhere
equals All's count, which is every changed line holding the word).

## After a push nothing is guessed

When a patch set starts after a push, a split is carried by one rule, as it
was measured on real pushes and splits ("After a push" in the chapters
spec), and nothing wider:

- **A line the push left alone keeps its chapter** (the interdiff's line
  maps carry it onto a changed line of the new patch set).
- **A new line joins a chapter only between two such lines of it**: the
  nearest kept lines before and after it in the file are both that
  chapter's. Never a chapter in the closed view (a chapter flagged
  `closed`: edits that all follow one pattern the agent checked): its
  line says what was checked, and a line that came later was not, so the
  closed view never gains a line by itself.
- **The rest waits in Unplaced**: a new file, a new function at a
  chapter's edge, a line between two chapters' lines.

Wider rules ("the file's kept lines are all in one chapter", "the
nearest kept line's chapter") were measured wrong, so none is applied.

A pushed head the reviewer hasn't started yet reads the same carry,
computed and not stored, so the split never looks gone after a push; a
carry that can't be computed is an error, never "no split".

## Verify against a real PR, not only fixtures

Synthetic fixtures prove behaviour; a real PR proves the assumptions about the
host. For changes to what carbonless derives from GitHub (thread positions,
code panes, dates, timelines), also run the change read-only against a real PR
and compare with GitHub's own answer (`pnpm compare-threads` for thread code).
Real-PR data never enters the repo, tests or fixtures.

## Frequent actions get keyboard shortcuts

Every frequent action gets a keyboard shortcut where it makes sense,
registered in one place (`useShortcut` in `src/web/shortcuts.tsx`) so it
shows in the `?` help; keys a field handles itself (Ctrl/Cmd+Enter, Escape)
are listed with `useShortcutHelp`. A shortcut never fires while typing in a
field, with Ctrl/Cmd/Alt held unless its keys say so (the browser's own,
like Ctrl/Cmd+C, stay the browser's), or while another modal dialog is open.
carbonless takes a browser key only where it offers the same thing over
more (Find in PR over Cmd+F / Ctrl+F on Files changed, which searches every
file), and always leaves the browser's reachable: a second press with the
box focused reaches the browser's find, and in a comment box the key stays
the browser's.
On a phone there's no keyboard: the help isn't offered there.

## GitHub's trouble reads as GitHub's

A gh read that GitHub answers with a 5xx, or that can't reach GitHub (the
network, as Go prints it on Linux, macOS and Windows), is tried once more
after about a second (CAR-547), within the one read's time limit, while the
page keeps showing it loading ("Retrying GitHub…" beside the spinner); each
try is its own span in the trace, with gh's whole line. Writes are never
retried this way: one may have landed. A failure that stays says what
happened, briefly and without addresses, "GitHub is unavailable (HTTP 504)"
or "GitHub is unreachable (connection reset)", never "gh is not logged
in": that message is only for gh saying the
login is missing or invalid, not for `gh auth status` failing because
GitHub couldn't answer it (gh reports that as an invalid token too;
`src/server/gh.ts`, `transientFailure`).

## Writing to GitHub

carbonless writes to GitHub only on the reviewer's explicit action, as the
`gh` login, through `gh` (no server of its own): replying to a review thread,
starting a new one (on lines, a span inside them, or a file), resolving or
unresolving one, editing or deleting one of the viewer's comments in one,
and submitting the review verdict: Approve, Comment or Request changes,
one submitted review per press (the Final Verdict tab, the end of Files
changed, and the Overview's Send Back and Prepare For Review, below;
`src/server/threadWrites.ts`, `src/server/newThreads.ts`,
`src/server/verdict.ts`). Comment over the viewer's own standing Approve or
Request changes also dismisses that review (REST `PUT
…/reviews/{id}/dismissals`, message "Changed to a comment"), as the
owner's tooltip defines Comment: "No approval, but approval by someone
else acceptable". GitHub keeps the latest APPROVED or CHANGES_REQUESTED
review standing through later comments, so without the dismissal the
switch wouldn't happen. Handing the PR's turn on (the attention set,
CAR-47): the verdict's Next line, and Pass to… on Home and the review
header, request and withdraw reviews (REST `…/requested_reviewers`) so the
set becomes who the line shows (`src/server/attention/handoff.ts`). A
reply or a new thread by a reviewer whose review is requested re-requests
their own review once GitHub has dropped it (below), so commenting never
loses them their turn.
The Overview's two buttons that post (CAR-604) go through the same verdict
(`src/server/triage/post.ts`): Send Back posts the asks on the page as one
Request changes and hands the turn to the author; Prepare For Review posts
them as a Comment (dismissing the reviewer's own standing verdict, as any
Comment does), keeps the reviewer's turn and asks their agent. With asks or
none it prepares the head the Overview shows, whose patch set it starts. The body is
the asks as a numbered list and nothing else (`src/shared/asksBody.ts`,
which Preview shows too): never the agent's reason for one, nor an ask it
only suggests back. What GitHub would hide in an ask (an HTML comment, a
link's definition, an open code fence) is escaped, so the author sees every
word. A link to `path:line` posts as GitHub's permanent link, as in a suggested
comment, or as plain text where the PR hasn't the file. A press posts once:
a double press, a resend and a second tab are
answered with the review that is there, and so are the same asks again
while that review stands on GitHub. One whose answer was lost, by crb
stopping too, is looked for on GitHub by its marker before anything else
posts, and says "posting" until GitHub has said; "failed" only once it can
no longer land. Looking never writes to GitHub: steps left after a Comment
(the dismissal, the turn) wait for the reviewer's next Prepare press, with
asks or without. The agent never presses either.
A review artifact goes to the PR's GitHub artifacts only once the reviewer
turns its sync on (CAR-613; the owner, 2026-12-16: "Opt-in per artifact
sounds good"; "The button can be a toggle (greyed out when sync disabled,
full color when it's on, and clicking prompts you if you want to activate
sync)"). That click, after a confirm that says everyone who can see the PR
will see it, is the explicit action; the pushes after it are its consequence:
the newest version at once, then each new version the reviewer attaches,
with `PUT …/pulls/{n}/artifacts/{name}` as the viewer, only Markdown and
images, never a mark or coverage (`src/server/artifacts/push.ts`). An image
(PNG, JPEG, GIF, WebP, SVG) is first **uploaded to GitHub's attachments, which
nothing can undo** (CAR-623: GitHub offers no delete, so turning sync off or
removing the file leaves the upload there for good; the confirm says so).
Only the toggled file's own bytes are uploaded, and the same bytes once; a
Markdown artifact's links to other local files are never followed. Never
their agent's
version: AI text goes public only on a click, as with suggested comments
(the toggle says when the agent's newer version isn't sent). Nothing else
writes, and nothing is ever deleted: turning sync off (also while a push is
under way: it is checked right before the write), or removing the file here,
leaves GitHub's copy as it is. An edit made on GitHub is never overwritten
by an older version and never hidden: the toggle reads "Changed on GitHub"
and the pull imports that text, until the reviewer attaches a new version. A
failed push is quiet and per artifact, never a toast or a failed review: no
write access (404) or a refusal shows an alert on the toggle and is tried
again only on a new version or a toggle; a 408, 5xx, the rate limit or a 403
on a read is tried again later with a backoff, after reading back what
landed, so a retry never posts a version twice (two servers of the reviewer
pushing the same new version at once still can: narrowed, not closed, as
GitHub has no conditional write). Those pushes and retries go on with no
page (CAR-617): `crb serve` checks the open reviews' synced artifacts on
its own, and keeps a review that owes GitHub a version open for up to 24
hours after its last use. A closed review is never reopened for it: what it
still owes is sent when it is next opened. Every write is as the reviewer:
`gh`'s login is asked right before it, and under another account nothing is
written (the toggle says so; after switching back, a Refresh sends it). Artifacts
imported from GitHub show it on and locked ("Artifacts coming from github
are always on and can't be turned off").
A new thread shows Posted as soon as GitHub takes the comment, from
GitHub's answer to the post (CAR-603); its thread's id comes from a read
after it, about a second later. Until then Resolve, Reply and the agent
handle show a spinner in place and a press waits; a conversation it
carries joins the thread once the id is in (a reload meanwhile waits for
it). Not found (GitHub not listing it after the retries, or deleted
meanwhile): the thread leaves the page, the refusal says why, and its
text is back as a draft whose Retry looks for it on GitHub first (never
posting it twice); one GitHub said is gone posts anew.
**A merged or closed PR stays viewable** (CAR-527; the owner, 2026-12-14:
"A merged PR should still be viewable, with a big banner (like the merge
one)"). Its review opens from Home (every row links to its review, never
to GitHub) and from `crb <pr>`, started or not: a started one on its patch
set, an unstarted one on the PR as it ended (against GitHub's
`baseRefOid`, `docs/git-methodology.md`). Marks and replies work as on an
open PR; the verdict is off (it no longer counts). A big banner at the top of every page of the
review, styled like the merge block and in the page (it pushes the page
down, never covers the header), says Merged, by whom and when, or Closed
and when, from GitHub's PR state; none while open or as of a cutoff
(`src/web/merge/EndedBanner.tsx`).

Home links every PR into carbonless, whatever its state (CAR-544; the
owner, 2026-12-15: "I want to be able to see the review inside
carbonless, not in github"): rows, sub-rows and the open box's results
open `/r/<id>` or the PR's `/pr/...` path, never GitHub. A merged or
closed row keeps its Merged or Closed sign. A page never reads answers
from a server of another build: it reloads, or offers Reload while
something is unsaved (`docs/faq.md`, "Why did a tab reload by itself").

Merging (CAR-454): the merge block merges the PR (GraphQL
`mergePullRequest`), adds it to or removes it from its base's merge queue
(`enqueuePullRequest`, `dequeuePullRequest`), and, once merged, deletes its
head branch (`deleteRef`), each on one press of its button
(`src/server/merge.ts`, `src/web/merge/MergeBlock.tsx`).

- **The merge block shows exactly when GitHub would merge now**, from
  GitHub's facts alone (principle 7): the PR open and not a draft, the
  viewer with write, maintain or admin permission, `mergeable` MERGEABLE
  and `mergeStateStatus` CLEAN, HAS_HOOKS or UNSTABLE (as GitHub's merge
  box offers its button). Never crb's coverage. Closed, draft, conflicting,
  blocked, behind or unknown: no banner; while GitHub still computes
  (`mergeable` UNKNOWN) the page asks again every 5 s, six times at most.
  It is read on load, on Refresh, every 5 minutes and on focus (the head
  check's pace), and again once GitHub takes a write that can change it
  (CAR-526; the owner, 2026-12-14: "After resolving a comment, should
  refresh the merge check so the panel would appear if this was the last
  comment to resolve"): a resolve or unresolve from anywhere, a new
  thread, a thread deleted with its last comment (a base requiring
  conversations resolved), and a verdict. Not a reply or an edit, which
  leave it as it was. The facts on screen stay while it is read again.
  One read is enough: GitHub answers the new merge state on the first read
  after the write (a base requiring conversation resolution, 2026-12-14:
  CLEAN about 0.5 s after the resolve answered, BLOCKED as soon after an
  unresolve or a new thread, never a stale state or UNKNOWN in between).
  Never as of a cutoff or as `--viewer` someone else; a
  failed read shows nothing. Pages of the review asking at once share
  one GitHub read, but never one that started before such a write; once the PR is closed, or merged with nothing
  left to delete, the page stops asking (a reopened PR shows again on
  Refresh or a reload). It is PR-level, so the since view has it too.
  A block inside the page, never a bar at the top (the owner, 2026-12-07:
  "It should appear above "What it does" in Overview, under the progress
  bar in "Files changed", and instead of the "GitHub: ready to merge" in
  the Final Verdict screen. It should be a block, not an actual banner at
  the top"): above What it does on Details (the Overview shows it too), under the progress bar on
  Files changed (the since view too), and in the Final Verdict's GitHub
  line's place, which shows as before whenever there is nothing to merge
  (a merged PR's Delete branch shows under it). The PR's author sees it on
  all three; anyone else on the Final Verdict only (the owner,
  2026-12-07: "if I'm the author of the PR, the block should appear like
  today; if I'm not, the block should only appear under the "Final
  Verdict" tab"; GitHub's `viewerDidAuthor`).
- **Two clicks merge.** The first click reads GitHub again and arms the
  button (yellow, "Confirm merge") for 5 s only if it still offers the
  merge on the head the page shows; otherwise the bar changes to what GitHub
  says now (a check that fails says "Couldn't check GitHub", unarmed).
  The second click merges, but not within 500 ms of the arm and not from
  a held key's repeats.
  Escape, a click elsewhere or the window lapsing disarms it. A one-click
  button that appears where Merge was (Delete branch, Remove from queue)
  ignores clicks for its first second.
- **On the head the page shows.** The merge's `expectedHeadOid` is the
  page's head: the snapshot's (the patch set's once started, a pinned
  head), or, on Files changed only, the head its comparison shows once
  its diff has loaded, when that is exactly GitHub's (a full SHA; a
  `?head=` on another page, a prefix or another case counts for
  nothing). Never GitHub's head just because a read saw it: when GitHub's
  head is another, the bar says "Head moved" with View (that head on
  Files changed) and Refresh, and offers no Merge. GitHub refuses a head
  that moved after the read ("Head branch was modified"), shown as "The
  head moved" with a Refresh; any other refusal shows GitHub's message in
  red; nothing is retried on its own; a write that may have landed reads
  GitHub again, and a read that started before a write never lands over
  its answer. While a write is out, the button shows the spinner in
  place of its icon and the bar is `aria-busy`. The button keeps its width
  armed or not.
- **One GitHub call per merge** (CAR-598). The merge goes on the ids of the
  last merge read (the first click's) without reading again, when that
  read started at most 60 s before, after any write that could change it
  (a verdict, a resolve, an earlier merge write), and offered exactly
  this action on exactly the head sent; otherwise it reads GitHub first.
  A branch delete always reads first. The page shows GitHub's answer to
  the merge at once (merged, Delete branch or nothing left; queued), and
  the merge facts are read again behind it; the Final Verdict's line says
  Merged from that answer, before the PR's own read catches up (CAR-572).
- **Methods are the repo's** (`mergeCommitAllowed`, `squashMergeAllowed`,
  `rebaseMergeAllowed`): a menu only with more than one. The first default
  is GitHub's for the viewer (`viewerDefaultMergeMethod`), then the
  viewer's last choice on that repo while it still allows it. The commit
  message box (merge and squash) opens on the pencil, prefilled with
  GitHub's own title and message (`viewerMergeHeadlineText` /
  `viewerMergeBodyText`, the repo's settings applied); closed, GitHub's
  defaults apply. The method and the box's open or closed state are
  remembered per login and repo in `$XDG_STATE_HOME/carbonless/merge-prefs.json`
  (a personal preference, never review data in git). The title and
  message go to GitHub as GraphQL variables (`gh api graphql -f`), never
  into the query.
- **Merge queue:** a base that requires one (per PR: its base's
  `isMergeQueueEnabled`) shows "Merge when ready" (`enqueuePullRequest`,
  the same two clicks, no method menu: the queue picks it) when the PR is
  MERGEABLE and CLEAN, HAS_HOOKS, UNSTABLE or BEHIND: a queue merges onto
  the latest base, so a PR behind it needs no update first (GitHub's
  "Managing a merge queue": the queue "provides the same benefits as the
  Require branches to be up to date before merging branch protection, but
  does not require a pull request author to update their pull request
  branch"). Not BLOCKED: a PR joins the queue "once [it] has passed all
  required branch protection checks"; GitHub's Merge when ready before
  that enables auto-merge, which crb doesn't offer. A queued PR's block
  shows its position and state, and Remove from queue (one click).
- **After a merge** the review reads the PR again (as Refresh): it shows as
  merged. With `deleteBranchOnMerge` off and GitHub letting the viewer
  delete the head branch (`viewerCanDeleteHeadRef`), a Delete branch bar
  stays until it is deleted; with it on, GitHub deletes it and nothing
  shows.

- **The telemetry mailbox is the one push crb makes on its own**, and only
  after the reviewer turns it on and names the repo (`crb telemetry on
  <repo>`): it pushes the device's own branch `device/<device>` of that
  repo, nothing else, with the device's git credentials
  ([telemetry-mailbox.md](telemetry-mailbox.md)).

- **Withdrawing an opinion by Comment.** The comment posts first, then the
  dismissal, so a failed dismissal never leaves the reviewer with neither.
  The review dismissed is the viewer's latest opinionated one, from a fresh
  REST read at send time, and only if it predates the comment (never anyone
  else's, never a newer verdict). A dismissal GitHub refuses is still a
  success (the comment is on GitHub): a yellow notice says the opinion still
  stands, with GitHub's message, and nothing goes to "not posted". A resend
  under the same client id never posts again but finishes the dismissal; one
  already dismissed counts as done (GitHub's 422 "Can not dismiss a
  dismissed pull request review", carbonless-scratch 2026-11-01). Reading
  reviews, a dismissed opinion followed by a comment of the same reviewer
  reads as that comment.

- **Hand-offs (CAR-47).** The verdict card's Next line and Pass to… show
  who holds the turn after the press, pre-filled and editable; the press
  writes only review requests: those on the line not yet asked are asked,
  and only chips the reviewer took off the line (against the set the line
  was built from), still pending, are withdrawn, plus the reviewer's own
  request when they pass on. Nobody the reviewer didn't see is ever
  withdrawn, the author is never written, and assignees never are. The
  author handing to someone already asked withdraws and re-sends the
  request, one person at a time (a refused re-send is asked once more, so
  nobody pending is lost; if that fails too, the notice names who is no
  longer asked), so GitHub records the hand-off as the author's.
  New requests go first; withdrawals run only once every request went. A
  reviewer keeping their turn after their review has their own request
  asked again only once GitHub has dropped it (it drops it seconds after
  any comment of theirs, and ignores a re-request while it's pending), in
  the background; a later hand-off on the PR, the PR closing or the server
  stopping ends that wait without writing. The same goes for a reply or a
  new thread carbonless posts for a reviewer who holds the turn by a
  request (requested, re-requested, kept or pending), as Home's cached
  facts have it (never a GitHub read just to check; none cached, nothing
  is re-requested). There it writes only after its own reads saw the
  request listed and then gone (not listed at its first read: nothing),
  and never when GitHub records a withdrawal of it meanwhile (by anyone,
  the reviewer on github.com too; GitHub's own drop records none).
  No keep writes once a hand-off on the PR ran or runs since it started.
  It never delays or fails the reply. After a verdict the writes follow the review, once per
  verdict; whatever fails (a refused write, an unreadable PR, a bad line)
  is a yellow notice with the reason, the review still posted. A session
  that can't write (as of a cutoff, viewing as someone else) shows no Next
  line or Pass to…, and the server refuses a pass built for anyone but the
  gh login.

- **One explicit action, one write.** Every write is one click (or the send
  shortcut) on one thread. Nothing posts, resolves or retries a refused write
  on its own, nothing is written as a side effect of review progress, and
  no AI-written text is posted without explicit user approval of the exact
  content (the owner's wording, 2026-11-16). Resolving never changes review
  progress. The
  one exception is Comment over the viewer's own standing approval or
  request for changes: that one press makes two writes, the comment and
  then the dismissal of that review, since that is what Comment means
  (below). Its tooltip says so before the press. A verdict's Next line and
  Pass to… make the review-request writes the line shows, and a reply or
  new thread by a reviewer holding the turn by a request re-requests their
  own review once GitHub drops it (above).
- **AI-suggested comments (CAR-83).** The reviewer's agent may suggest a
  review comment as a ```` ```comment ```` block in its answer; crb shows it
  as an editable box with **Reply** when it posts as a reply to a GitHub
  thread, else **Add review comment**. Only the reviewer's press
  posts it, exactly the box's text (their edits included), as the reviewer,
  where the conversation sits: a new thread on its lines or file at the
  snapshot's head (through the conversation's placement there: a changed
  line keeps its lines, not its columns; lines gone leave the button off,
  saying why), or a reply to its GitHub thread. Nothing marks it as the
  agent's: once posted it is the reviewer's comment. It goes through the
  same REST paths as the reviewer's own (escaped tags, the marker), under
  the block's own client id (`ag.<conversation>.<message>.<block>`). A
  first press lists none of the PR's comments (CAR-550); crb checks GitHub
  for the id first (never posting it twice) when the press is a resend (a
  press the browser kept from an earlier try: a failure, a reload, a
  restart), when its own attempt under that id was left in doubt, or when
  the block's posted record is in the agent ref (another device's press,
  a page older than the record, after a restart too); one crb already
  posted it for is answered as it is. Not covered: the post lands, its
  record isn't written, crb restarts (or the review's session closes,
  after 30 minutes idle), and a device that kept nothing
  presses before the pressing page writes the record. The record names
  the new thread, so it is written once GitHub's id for it is in, about a
  second after GitHub's answer (CAR-603): that window is a little wider. A reply always goes
  as a retry (it looks in its own thread only). Once a press is out, its
  text is fixed (the box reads only) until GitHub answers: a retry looks for
  exactly what may have landed. Posted shows only after GitHub's answer, and
  is kept in the agent ref (`agent-comment-posted`); until that record is
  written, the browser keeps the post, shows it Posted and writes the record
  on a later load. A press a page left before GitHub answered is resent on
  the next load, from any view (an earlier patch set's too: the box posts
  on the review's head). Where the box can't post at all (its lines gone
  or untraced), crb looks for the press on GitHub instead, never posting:
  found, it is Posted; GitHub having none when asked, the box is as before
  the press (CAR-502).
  The agent has no tool to post; a refusal is never retried by itself.
  **A posted comment ties the conversation to its thread** (the owner,
  2026-11-22: "I'd like it to be tied together, instead of just another
  github thread over the same line"; CAR-236). Once a block from a
  conversation on lines or a file starts a new GitHub thread, the
  conversation is that thread's: it shows in the thread's agent panel (its
  card opens with it on the press), as one asked with Ask agent there
  would, never as a second thread on the line; its later blocks reply to
  that thread. Two threads started before this: the first posted is the
  one. The thread deleted on GitHub, it shows on its own lines again; while
  GitHub's threads can't be read it shows there too, its blocks and its
  reply box off (it may have a thread: never a second one). A view that
  doesn't list its thread (an earlier patch set) shows it where it was
  asked, its blocks replying to its thread. Until the first post's record
  is in, this browser knows it: another block of the conversation waits
  while one is on its way or in doubt, and replies to the thread one
  started once GitHub took it (its button says Add review comment until
  then, Reply from then on: its header and button always agree).
  **The agent is told where its blocks post** (the owner, 2026-11-22: "a
  suggestion should post as a reply if the agent thread is tied to a
  conversation. Make sure the MCP tells the agent about that, and make sure
  the texts align with that"; CAR-237). Each question's preamble says, as of
  that read, whether a block in this conversation posts as a reply to its
  GitHub thread (write it as a reply to that thread, without restating
  it) or as a new review comment on its lines or file:
  a conversation that joined a thread since its last question replies, one
  whose thread was deleted is back to new comments. While GitHub can't be
  read, a thread conversation or a joined one is still told reply (and a
  joined one's box, off, still shows Reply on a thread). The
  whole-review conversation is told nothing (it posts none).
- **Write / Preview on every box that posts to GitHub (CAR-202).** The
  reply, new-thread, edit and verdict-message boxes and the agent's
  suggested comment each have a pencil/eye toggle (Ctrl/Cmd+Shift+P).
  Preview renders the text the way crb shows a posted comment
  (`escapeTags`, `marked`, then `sanitizeGithubHtml`: `CommentPreview.tsx`),
  in the textarea's place and at least its height. The agent's box opens in
  Preview (markdown the reviewer didn't write: read it first); the
  reviewer's own boxes open in Write. Sending works from either mode and
  posts the same text. No toggle on an empty box or in Ask agent (its text
  never reaches GitHub). The mode isn't saved.
- **Resolve is one click away wherever a review thread shows** (the
  owner, 2026-12-14: "All comment threads should have "Resolve" just 1
  click away"; CAR-525), Unresolve on a resolved one: never expanding,
  opening a menu or going to the thread first. Details' closed card
  has it on its Show more row; a closed bubble of one thread (a diff
  line, a hidden-lines row, file comments, a rendered Markdown block) has
  it as an icon just before the bubble (just below it in a Markdown
  gutter), hidden while the bubble is open (the thread's own shows) or
  while the page doesn't write, its box kept invisible in its place, so
  opening the bubble never moves or rewraps the line (a session the
  server reads without writes sends no `viewerCan`, so no box is kept
  there); an
  unplaced or gone-file thread has it on its closed row and on a resolved
  one's quiet line; each People row of the Threads tab has it at its end;
  an open thread and its agent conversation have it beside the reply box.
  A bubble of several threads has none of its own: each thread's shows
  once it opens. Always the shared `ResolveButton` (GitHub's
  `viewerCanResolve`/`viewerCanUnresolve`, the write queue); agent-only
  threads have no Resolve.
- **Resolve in Files changed closes the thread to its bubble** (the owner,
  2026-11-09), on the press. Once none of the bubble's threads shows, it
  closes and takes the focus (a bubble above the view comes down to just
  under the headers); while others show, only the resolved one is hidden
  (until it reads unresolved) and the next one takes the focus. Opening the
  bubble shows them all. Any write of the thread GitHub refuses opens it
  again (beside its notice). A thread with unsent text (its reply box, an
  edit) or a reply, edit or delete on its way stays open. Unresolve closes
  nothing (`src/web/files/resolveCollapse.ts`).
- **Immediate, never into a pending review.** Replies use REST
  `POST /repos/{o}/{r}/pulls/{n}/comments/{commentId}/replies` (to the
  thread's first comment), never GraphQL `addPullRequestReviewThreadReply`,
  which puts the reply into the viewer's pending review where nobody else
  sees it. Resolving uses GraphQL `resolveReviewThread` /
  `unresolveReviewThread`, which a pending review doesn't affect.
- **New threads are REST too, on GitHub's exact lines.** A new thread is
  `POST /repos/{o}/{r}/pulls/{n}/comments` with `commit_id` the snapshot's
  head: one line as `line` + `side` only, a range adding `start_line` +
  `start_side` (from either side to either, across hunks too: GitHub
  takes any whose start comes before its end in the diff and refuses the
  rest with its 422), a file as `subject_type: "file"` (GitHub then
  reports line 1; carbonless shows none). A range's start is read from
  GitHub's `originalStartLine`: its current `startLine` gives a `LEFT`
  context line's new number. Never GraphQL's `addPullRequestReviewThread`,
  which puts the comment into the viewer's pending review. What is sent is
  what the thread then reads back: the answer is the thread as GitHub's
  GraphQL lists it, mapped like any other. Only on the head the page shows
  (else 409 `stale`: refresh). A `RIGHT` line outside the snapshot's
  diff (its hunks' lines, within the file) is refused before gh, 400
  `invalid` "Same as the base: GitHub can't take a comment here"
  (CAR-293), but only while GitHub's merge base is the snapshot's
  (`commentLeft`; else GitHub decides). GitHub's 422 "could not be
  resolved" on lines that check passed means its diff moved on since:
  409 `stale`, refresh. Any other line or file GitHub's diff doesn't have
  (that 422 on `LEFT` lines, a file, or unchecked lines) is 404 `gone`;
  a pending review refuses
  it as it refuses replies (409 `pending-review`). `LEFT` lines take
  comments only when GitHub's merge base for the snapshot's head (REST
  compare of the PR's base commit, `baseRefOid`, and the head: what GitHub
  resolves a `LEFT` line against; a merged PR's stays where it was) is
  the snapshot's left side (`PrOverview.commentLeft`); otherwise they are
  refused (400), as GitHub would put them on other lines. They differ when
  the base moved on past what the snapshot shows (a pinned head, a started
  patch set). One compare per snapshot, asked lazily and never
  waited for by the overview (true until GitHub says); a write waits for
  it.
- **What is posted reads as typed.** GitHub's markdown reads `<String>`
  in `List<String>`, or `<T>`, as an HTML tag and drops it. Every body
  carbonless posts (new thread, reply, edit) has a backslash before each
  `<` that starts a tag GitHub drops (`List\<String>`), outside code
  spans and blocks (a fence closes only in its own container, as on
  GitHub); `a < b`, autolinks, bare links (an escape would land in the
  link: `http(s)://` or `ftp://` after anything but a letter, or a
  word starting `www.`), HTML comments and the tags GitHub keeps stay as they are
  (`src/shared/markdownEscape.ts`, applied on the
  server where the write is built, before the marker). The page gets
  bodies without those escapes, so the edit box shows what was typed and
  the edit, retry and dedupe checks compare the text as posted.
- **A hidden marker carries what GitHub can't.** A new thread's opening
  comment ends in an HTML comment GitHub doesn't render,
  `<!-- crb:v1 id=<clientId> -->`, with `span=<startLine>:<startCol>-<line>:<endCol>`
  for a span inside the lines (`src/server/marker.ts`). The server strips
  a trailing crb marker from every comment body it sends; the page never
  sees it. The opener's `anchor.startCol`/`endCol` come from it only when
  its lines are the thread's own, else the thread is on whole lines (moved
  on, or the marker edited on GitHub). An edit (and blanking to
  `[deleted]`) puts the comment's marker back on the new text, and edits
  compare bodies without it. Only a `crb:v1` marker carrying a well-formed
  id is carbonless's: stripped (a garbled span then reads as none) and
  carried through edits; anything else that merely looks like one is the
  author's own text, shown and kept as it is. A marker edited away on
  GitHub can't be found by a retry: a thread whose answer got lost, then
  had its marker removed before the retry, is posted again (accepted: the
  marker is the only id GitHub keeps for it).
- **Edits and deletes are REST, one comment each.** An edit is
  `PATCH /repos/{o}/{r}/pulls/comments/{id}`, a delete
  `DELETE /repos/{o}/{r}/pulls/comments/{id}` (the comment's REST id,
  GraphQL's `databaseId`, which only the server sees). A pending review
  blocks neither. Comments in the viewer's pending review are refused
  (403); PR conversation comments and review bodies aren't edited or
  deleted here. A reply this session just posted that GitHub's GraphQL
  doesn't list yet is edited or deleted all the same (by the REST id its
  post answered).
- **A delete asks first, then waits out an undo window.** Delete opens a
  confirmation by the button ("Delete this comment?", with "It stays as
  [deleted] in the thread." for an opener that published comments follow,
  the server's rule below), Cancel focused; Escape, a click outside or
  leaving the page cancels (owner: "add a confirmation when
  deleting a comment, in addition to the undo"). Confirmed, the comment
  collapses to "Deleted · Undo" and goes after `DELETE_UNDO_MS`; Undo
  within the window sends nothing.
- **Deleting an opener with replies blanks it.** Deleting the first comment
  of a thread that has published comments after it (the viewer's pending
  ones don't count) edits its body to `[deleted]` instead (owner: "it
  should instead be edited to say [deleted]"), so the thread keeps its
  opener, place and code. Such an opener (body exactly `[deleted]`,
  trimmed) is `ThreadComment.deleted`, and shows like any other comment of
  the viewer's: "[deleted]" as its text, with Edit, which writes it back
  (owner: "it should look like a regular comment, and not like a deleted
  one, allowing for me to edit it back if I want"). Delete is off on it
  while published comments follow it (nothing more to do); deleting it
  again is answered as done (a retry that landed). Once no published
  comment follows it, the viewer may delete it, and then it really goes.
  Deleting any other comment deletes it; deleting a thread's last
  published comment removes the thread (`ThreadGone`), and it leaves the
  session's kept reads.
  Whether published comments follow is GitHub's fresh list reconciled
  with this session's own writes: a reply it just posted counts even
  before GraphQL lists it, a comment it deleted doesn't count (and stays
  out of every answer) even while GraphQL still lists it; in doubt, the
  opener is blanked rather than deleted.
- **An edit never overwrites a newer version unseen.** The server reads the
  comment's body fresh by REST first (GraphQL may lag a write): if it already is the new text (line ends and
  trailing whitespace aside) the edit is done, nothing sent (a retry that
  landed); if it isn't the body the edit started from (`from`) any more,
  it is refused (409 `changed`, with the comment as GitHub has it now)
  unless the reviewer chose "Save anyway" (`force`). A delete of a comment
  already gone (GitHub's 404 when a REST read of it is 404 too, or listed
  by neither the fresh nor a kept read) is done; a 404 for one REST still
  has is a refusal.
- **A pending review refuses replies.** While the viewer has an unsubmitted
  review on the PR, GitHub refuses REST replies (422, "can only have one
  pending review"). carbonless shows that as a refusal (409 `pending-review`)
  with a link to the PR's files page on GitHub, where the review can be
  submitted or discarded, keeps the draft, and never retries it on its own.
  Details warns up front (`PrOverview.pendingReview`, from the reviews
  it reads).
- **Never twice.** The server runs one write per thread at a time, so a
  resend waits for the attempt still running. Each reply carries a
  client-made id (`clientId`, the same on every resend, a reload's too), and
  the server remembers the replies it posted by it: a resend of one is
  answered with it, never posted again. A resend after a failed or unknown
  attempt (`retry: true`) also looks among the thread's comments on GitHub
  (crb may have restarted): one by the viewer with the same body (line ends
  and trailing whitespace aside) that the client didn't know when it first
  sent the reply (not in `knownCommentIds`), and that isn't another reply
  this session posted, counts as sent; a retry with no known ids is
  refused (a thread always has its opener). After an attempt whose outcome
  is unknown (it may have landed), its retry reads the thread again a few
  times before posting, as GitHub may not list the reply yet. No clocks are
  compared: the phone's may be off. Resolving is idempotent. New threads
  run one at a time per PR and are remembered by their client id the same
  way; a retry of one first lists the PR's review comments (REST, no lag)
  for the viewer's opener whose marker carries that id, and posts only if
  there is none. A thread posted but not yet listed by GitHub's GraphQL is
  looked for a few times, then answered 502: its resend finds it, never
  posting again.
- **Refused means refused.** When GitHub answers a write with an error, it
  is refused for good, with GitHub's message (401/403 forbidden, 404 gone,
  anything else invalid), and nothing sends it again on its own. Every
  refused write stays listed in one place on both pages (`RefusedWrites`)
  until the reviewer's Retry lands (refused again, it stays with the new
  message) or they drop it, after a confirmation (owner: "an always on
  thing that allows to either retry or drop which requires confirmation").
  A dropped reply, edit or new comment loses its text; a dropped resolve or
  delete leaves GitHub as it is. Typing the reply again and sending it,
  saving or cancelling the edit, or discarding the new comment settles it
  too. Refusals are kept in `localStorage` beside the drafts
  (`crb:refused:<owner>/<repo>#<n>`, `src/web/threads/refusals.ts`), so a
  reload lists them all again. A Retry with nothing to send (a cleared box,
  an edit back as it was, a draft gone, sent from another tab) is off,
  saying so, and never settles it: only Drop does. "Show theirs" on an edit
  changed on GitHub keeps it listed until the edit is saved or dropped. A
  resolve or delete Retry already on its way when the page reloads still
  goes to GitHub (the crb server sends it); the next page lists the
  refusal again, and dropping it then can't call that back. Only
  GitHub's own trouble is transient (502 to the page, which retries): HTTP
  408, 429 or 5xx, a rate limit (a rate-limit 403 too), a timeout or no
  answer at all. A 404 for a thread GitHub still has is a refusal, not
  "gone".
- **Posted is posted.** A reply that landed is answered as posted, even
  when GitHub doesn't list it yet (it is added to the thread from GitHub's
  answer to the post) or the thread was deleted right after. Posting a
  reply clears the pending-review warning (finding one by the dedupe
  doesn't), and a pending-review refusal sets it.
- **The verdict is one submitted review.** Approve, Comment or Request
  changes is REST `POST /repos/{o}/{r}/pulls/{n}/reviews` with `event`,
  `commit_id` the snapshot's head (an older commit on `--head` or a
  started patch set: what was reviewed; any other is 409 `stale`) and no
  `comments`; a `body` only when the reviewer typed a message, ending in
  the hidden `crb:v1` marker with the client id (no span), stripped from
  every body the server sends. Comment and Request changes need a message
  (400 otherwise, as GitHub refuses them). It is never gated on review
  progress, open threads or checks. A pending review of the viewer's
  refuses it (GitHub's 422, "User can only have one pending review per
  pull request": 409 `pending-review`, nothing sent, never joined or
  submitted); approving or requesting changes on one's own PR is 403
  `forbidden` with GitHub's message. One press, one review: verdicts run
  one at a time per review (its session on the server) and are remembered
  by client id there; the page keeps a verdict on its way, and a refused
  one, under that review's own key (`crb:verdict:…@<review id>`,
  `crb:refused:…@<review id>`), so only the review that pressed resends or
  retries it, never another review of the same PR; a retry first
  lists the PR's reviews (REST) for the viewer's one in the event's state
  carrying its marker, or, sent without a message, an empty one on the
  same commit submitted since this server's first attempt (10 s of slack for GitHub's clock;
  after a restart, the client's `attemptedAt` less 2 minutes), and posts
  only if there is none. A verdict that lands drops the kept overview
  and verdict reads, so the next ones read GitHub again.
- **What blocks is read only for the Final Verdict.** `GET /api/r/<id>/verdict`
  is one GraphQL read (`mergeStateStatus`, `reviewDecision`, the
  requested reviewers with `asCodeOwner`, the reviews with their commits,
  the head's checks with `isRequired`; should GitHub refuse that field,
  read again without it, `required` then null) beside the base branch's rule
  (branch, protection and `rules/branches` reads, `src/server/verdict.ts`
  `ruleOf`), never on first open. A rule that can't be read (no admin
  access: protection 403/404 on a protected branch, where an empty rules
  list means unknown, not none; a private repo on a free plan; any
  failed read) is `null`, never an error. Each reviewer counts by their
  latest approval, change request or dismissal (GitHub's
  latestOpinionatedReviews), their latest comment only when they have none:
  a reply after approving leaves the approval standing. As of a cutoff, GitHub's
  present-only facts (merge state, decision, rule, required flags,
  code-owner requests) are null, never today's; on a merged or closed PR
  the merge state, decision and rule are.
- **Off where it can't be the reviewer's.** No writes as of a cutoff
  (`--as-of`) or as `--viewer` someone other than the `gh` login
  (`PrOverview.writes`); merged, closed and `--head` views write as GitHub
  allows. What the viewer may do comes from GitHub (`viewerCanReply`,
  `viewerCanResolve`, `viewerCanUnresolve`; per comment `viewerCanUpdate`,
  `viewerCanDelete`, off for a pending comment), and a 403 passes GitHub's
  message on. carbonless offers edit and delete only on the viewer's own
  comments, even where GitHub allows more (maintainers).
- **Only this PR.** A write goes to a thread of the PR being viewed; a
  thread id of another PR is refused as gone.
- **Later reads agree.** A write's answer is the thread re-read from GitHub,
  and it replaces the thread in the session's kept reads, so the page doesn't
  go back to the old state before a Refresh (which shows GitHub's truth).
  GitHub's GraphQL may lag a REST write: the re-read is tried again a few
  times, then the answer shows the write anyway (the reply added, the new
  text, the deleted comment left out).
  As soon as GitHub takes a write, what it is known to do (resolved or
  not, the posted or edited comment, the deleted one) goes into the kept
  reads, and the re-read then replaces it: a page loaded meanwhile (a
  reload while the answer is out) shows the write at once, never the
  state before it, and never waits on GitHub. A new thread isn't known
  before GitHub lists it: the page's resend after a reload brings it.
- **A write answers after GitHub's write alone** (CAR-419). A reply or a
  resolve is answered from GitHub's answer to the write, on the thread as
  the kept reads have it; the re-read runs in the background and replaces
  it when it lands (so the answer has no one else's comments newer than
  the kept read; the re-read brings them). Until GitHub's GraphQL lists a
  reply (two minutes at most), it is carried: onto reads started meanwhile
  (a Refresh, an agent's read) and onto every later write's re-read of the
  thread (a quick resolve, another reply), never twice. A re-read that
  fails is logged once; the write stays shown. A thread whose comments no kept read has yet is
  re-read first, as before. A new thread needs one read more (GitHub's
  comment doesn't name its thread, and GraphQL's thread-making mutation
  would join a pending review, and can't take an earlier commit): where
  the PR's newest threads are and what the viewer may do on them, no
  comments; the new one's comment is GitHub's answer to the post (CAR-464).
  A resend that finds it posted reads the newest threads' comments too
  (replies may have come).
- **One thread, one write at a time.** Replies, resolving, edits and
  deletes on one thread run in the order asked, never at once.
- **Leaving asks only when something would be lost or left unsettled** (owner: "refresh
  should only be dirty if information is lost"; `useUnsavedGuard`). It
  asks for review states not yet stored, for Home's view list not yet
  saved (it retries on its own while the page lasts), for a text or a score
  of the triage not saved (typed, on its way or refused: only the page's
  memory keeps it), for a resolve,
  unresolve or delete not yet on GitHub (a delete in its undo window too:
  nothing is sent yet and no later page sends it), and for any refused
  write until its Retry lands or it is dropped (owner: "Until dropped or
  succeeded, page should still ask"), though the next page lists it again. It never asks for drafts (reply,
  edit, new thread) or for replies, edits and new threads on their way:
  `localStorage` keeps them and the next page resends what was sent. Only
  while storage can't keep them (a private window, blocked site data) do
  they ask.
- **On the page, the verdict is never gated.** Approve,
  Comment and Request changes are always allowed, whatever the review's
  progress, open threads or checks (owner: "approving/requesting changes
  can be done regardless of the state of the review"); progress shows
  beside them as information only. Approve sends at once; a message goes
  only when "Include a message" is ticked and has text. GitHub refuses
  Comment and Request changes without one, so pressing either without
  text ticks the box and focuses it, sending nothing. One verdict is out
  at a time: the buttons wait while it is (a double press posts one
  review). It shows at once as sending ("You approved just now") and is
  kept in `localStorage` (`crb:verdict:<owner>/<repo>#<n>`, with the
  message draft) until GitHub has it: transient failures and a reload
  resend it with the same client id and `retry: true`, so the server
  finds one that landed. A refusal is listed with the other refused
  writes as "Verdict", keeping its event and the message it was sent
  with (or none): its Retry sends exactly that, never what the box holds
  since. Any verdict landing (a Retry, a resend after a reload, a new
  press) settles a listed one, so no Retry can post a second review;
  its message, unless just sent, goes back in the box (never lost). A
  pending review refuses it with the pending-review notice. The Files
  end card reads GitHub's merge facts only once the page's first open
  has settled and the card is on screen. It goes on
  the snapshot's head (`commit`), and the card says so first when that
  is an older commit (a pinned or reviewed head). On the viewer's own PR
  only Comment is offered (GitHub refuses the others); as of a cutoff,
  as another viewer, merged or closed, none.
- **Tests write only to the fake gh.** Real writes happen only on the
  owner's scratch PR (see `CLAUDE.md`).

## Progress is counted in lines and files, never clusters

Owner 2026-12-14 (CAR-532): "Let's remove the number of clusters from
where it appears - it's not an interesting data point. Progress by
clusters should be removed as well. Lines and files should be the only
metric." The unit picker offers Lines and Files; a `clusters` choice kept
from before reads as Lines. No count of clusters is shown anywhere (the
tree's change counts, file headers, the since chips, the patch set
graph's cards, the verdict's since line, Overview, Details, Home). Where a count of
clusters carried something lines can't (changes without changed lines,
like a rename or a mode change, left unreviewed after every line is),
it is said in files ("2 files left" beside a warning sign, a file's
"not done"), and Home, Details and the verdict's meter count files
then, so nothing unreviewed looks done (principle 2). A comparison's
"N to read" in lines never reads 0 while such a change is to read: the
files holding them are counted instead.

## A file is crossed off only when all of it is

In the files unit (the progress bar, the file list) a file whose clusters
are all crossed off counts as crossed off; a done file with any reviewed
cluster counts as reviewed, however many of the rest were crossed off
(owner: "A file should only be considered crossed off in the progress bar
if all clusters are crossed off. Otherwise it should count as reviewed").
A file with any unreviewed cluster is neither. The rule is one function
(`fileFlags`, `src/shared/progress.ts`), used by the server and the page.

## Whitespace-only runs are clusters; "Ignore whitespace" leaves them out of progress

A whitespace-only change is its own cluster in every view (CAR-156, owner
2026-11-15: "treating whitespace-only change as a separate cluster in all
views sounds like a good idea regardless. Clusters are too big
currently"). The server cuts each git hunk at its whitespace-only runs
(git's `-w`: lines equal once every ASCII whitespace character is
removed). Which lines are whitespace-only is decided once per display
hunk (git hunks up to 6 unchanged lines apart, with 3 lines of context),
by the same matching the view's `~` rows read (`matchDisplayHunk`,
`hunkCuts`, `cutByLines`, `src/shared/whitespace.ts`; CAR-218): the
heaviest order-preserving matching of the display hunk's old side to its
new side, unchanged lines kept matched. A changed line it matched is
whitespace-only; each maximal run of them in a git hunk is a
whitespace-only cluster (`Cluster.whitespaceOnly`), the lines between runs
change clusters. So a cluster is whitespace-only exactly where the view
draws `~` rows. Two changed lines, two re-indented ones and two more
changed lines are three clusters, with the switch on or off. A single
whitespace-only line between two changes counts; a pure addition or
deletion with no twin anywhere in the display hunk never does, an added
blank line included (as `git diff -w` shows it); a blank line paired with
one of only whitespace does. A line moved across others (an unchanged
line, or out of order across a change) stays a change. A block that only
moved one level deeper is whitespace-only all through, even where git cuts
it into several hunks around a line that happens to equal one at the new
depth (that line stays unchanged); a whitespace-only cluster may then have
lines on one side only, its twins being in another git hunk or unchanged
lines. A display hunk of more than 250,000 old × new lines (`SPLIT_CELLS`,
context included), unless both sides are the same keys line for line, is
matched one git hunk at a time instead, rows and clusters alike. The
pieces cover every changed line of the hunk exactly once (checked for any
input, principle 2). Marks made on a hunk before it split carry onto its
pieces (`docs/review-data-storage.md`, "Split carries"); marks on a
cluster the CAR-218 cut re-keyed read unreviewed (no carry, owner
2026-11-22).

Settings' "Ignore whitespace" is the reviewer's own choice of what progress
counts. With it on, whitespace-only clusters are left out of every count
on the Files page (the bar, the tree's file and folder rows, each file's
header and its finished state, the move-on; a file of nothing else counts
nowhere on the bar but keeps its own row and header counts), whatever
their marks. They still show, collapsed to one quiet `~` row, and can
still be ticked and crossed off: the mark is stored as usual and counts
again when the switch is off, which counts everything exactly as before.
While any is left out, the bar shows a `~` whose name and tooltip say how
many ("3 whitespace-only clusters not counted"); so does each file
header that left one out (a file without any never shows it; a header
that reads done because of one always does). The tree's rows count the
same way but show no `~`: the header's is enough (owner 2026-11-18).
This is no AI decision: nothing is marked reviewed, and turning the
switch off shows what is still unreviewed. Details' progress, the
verdict (its "You reviewed" line and its meter of what changed since your
verdict) and the since view (its bar, each file's header, chips and dot,
"Nothing to read since", the move-on; `SinceUnit.whitespaceOnly`)
count the same way, with the same `~` (CAR-184). The since view judges
whitespace-only on its own diff, the interdiff (CAR-218): a piece is
whitespace-only when every line is a `~` row there and every line was
read (reviewed or crossed off) at the earlier patch set, or is a base
line that patch set left alone (nothing to read there; the full diff
leaves the same re-indent out: owner 2026-11-23, "Interdiff should
behave similarly to a basediff compare"), or is whitespace only against
the base too (its new side is in a whitespace-only cluster of the viewed
snapshot: the full diff leaves it out, read or not; CAR-319). A line
nobody read there that is a real change against the base (added, or
edited, by that patch set) and that this patch set only re-indented is
still unread. The rest of a cluster
that no piece shows is the full diff's to count, not the since view's
(CAR-444). A piece collapses by its
own flag, not its cluster's: a real edit since, in a cluster
whitespace-only against the base, stays open. A file is
nothing else when all its since units are whitespace-only (not its
snapshot clusters), and its header then counts them all, with no `~`,
while the bar, its "to read" and the move-on leave it out (the full
diff's bar and move-on do too). The `~` shows whenever any was left
out, with no number (CAR-532: no cluster counts). Home doesn't: it never
reads a review's view settings (owner 2026-11-16: "Home shouldn't probe
for specific review settings"), so it counts every changed line.

The view still pairs whitespace-equal lines as quiet `~` rows
(`src/web/files/whitespace.ts`), over the whole display hunk, context
included: a line's twin may be a context line or sit in another cluster
(a one-sided `~` row). It never changes clusters, their keys or the +/−
counts. A whitespace-only cluster (the server's flag) collapses to one
row, keeps its checkbox and cross-off, and stays open while a thread or a
thread link's landing sits on one of its lines; a change cluster whose
lines' twins sit across a context line or in another hunk shows its `~`
rows open, since progress counts it. What the rows guarantee, pure and checked for any
input (principle 2): every line of the hunk is in the rows exactly once,
and dropping the lines shown as added or removed from the two sides leaves
them whitespace-equal, so a block moved across an unchanged line, or a line
that crossed one, is never shown as whitespace-only. It may show more as
changed than `git diff -w` does, never less.

## Home never hides a PR on its own

Home lists PRs; the reviewer decides what to set aside. Only the reviewer's
own snooze or waiting-on hides a row (annotations are `by: "human"` events,
never written by anything automatic). A hidden row stays in its section,
counted in the section's footer ("2 snoozed · 1 waiting", any other reason
as "N hidden"), and one click reveals it with its reason; Wake up is one
of the row's actions (the floating bar with a mouse, the ⋯ sheet on touch). A
long section folds behind "show N more", which only folds: the count is
every row. Nothing automatic, AI or not, hides or drops a PR, and Home
reads review progress but never writes it.

While a view repo's first read is still out, Home never shows a count or
an empty section for it: counts are spinners (footers too) and
placeholder rows stand in until every repo has answered (owner,
2026-11-01: "An empty result should always be easily distinguishable for
a still loading result"). A repo never read successfully is unknown, not
empty: the counts carry an alert naming it, and no section says "none".

A repo's first read shows its rows as they land (owner, 2026-11-24: "as
soon as anything is loaded we show it"): its PRs' facts are read newest
`updatedAt` first, open and closed together, in batches (10, then 20),
and each batch shows once those before it are in, so later rows are older
and land below the ones shown. Until the last batch the repo's chip spins
and Home counts nothing (the same spinners, placeholders and no "none" as
above). A read that fails mid-way keeps the rows so far and says why; the
spinner stops; a retry spins again (never the last read's alert) as its
rows land (`RepoHome.complete`, `progress`; the page's next ask sends
`seen` and the server answers at the next batch).

A refresh of a repo read before never holds its rows (CAR-415: re-reading
every PR's details held them 14 s): the ask answers at once with the last
whole list, `refreshing` while the read goes on in the background, and
the page's next ask (`wait`) is answered as that read ends; Home's
spinner turns meanwhile, the rows and counts stay whole. A row whose
details are old shows greyed and busy while that read is out (owner,
2026-12-03, option B; `HomeRow.stale` "refreshing", `aria-busy`): its
content dimmed (never its actions or their popovers), its values still
shown and counted, a small spinner laid over the row's start, and its
repo chip's icon a spinner in place. Old means read longer ago than the
details' max age plus the longer of 30 minutes and `refresh.minutes`
plus 5 minutes for a read's own duration (`staleDetailsMs`: 2 h 35 min
by default). An open tab asks every
`refresh.minutes`, at most 30 minutes apart, and each read re-reads every
PR within its own max age, so rows a live tab keeps current never get
there; only rows left unread for a while do (no tab open, a hidden tab,
reads failing). The read landing shows the row at full strength; one
that fails (or, rarely, misses it) leaves it marked "Not refreshed" (a
warning sign), never like a fresh row. Its sub-rows stay at full
strength: their coverage comes from the review refs. Refresh and Retry (`fresh`) still answer once their read is done. A read lists the
repo's PRs and reads again the details only of PRs whose `updatedAt`
moved, whose checks were running, or whose facts passed their own max
age: 1½ to 2 hours, spread by PR number (`detailsMaxAge`), and a read
that re-reads a PR for its age fills its last batch with the PRs nearest
theirs, so a repo's PRs expire a batch at a time, never all at one read (a
read of moved PRs alone fills nothing). A page that already
shows a whole list (the server restarted, or forgot the repo) asks with
`whole` and gets only a whole answer: a list never shrinks to a batch;
if that read fails, the list stays with the failure on it.

## A line split or joined pairs as a group

One line against an adjacent run of 2 to 20 lines on the other side (a
line split into several, or several joined into one; CAR-130, spec
`docs/superpowers/specs/2026-11-24-split-joined-lines-design.md`) is a
group. It is found where step 2 pairs lines (`hunkItems`,
`src/shared/hunkPairs.ts`): in an unequal stretch, inside one run of the
view, after the pairs, from what the pairs left of the budget. In doubt
there is no group and the lines pair as before.

- **Marks.** The one line is word-diffed against the run joined, and the
  marks are painted back on each line. The break is not a change:
  indentation, a trailing `\r` (CRLF files) and a comment leader (`//`,
  `#`, `--`, `;`, `%`, `*` in a block comment, followed by a space, a tab or
  the line's end; both lines comments with the same leader) are never marked.
  A leader in a Markdown file never counts: a new bullet or heading is
  marked. A pure split marks nothing; any other added text is marked.
- **The bracket.** In the gutter, in unified and side by side, on desktop and
  phone; it runs on past rows inserted inside the group (a thread, a
  comment box). It is not interactive. Its label ("Line 12 split into
  12–16", "Lines 7–9 joined into 7"; "A line" / "N lines" for a line without
  a number) is in the line-number button's accessible description and the
  shared Tooltip (hover, focus, long-press).
- **New lines inside a split.** The run's first and last lines hold part of
  the one line; a line between may hold none (a new argument, a dropped
  clause) only inside an open bracket or after a line ending open, and is
  marked in full. Among a line's possible runs the one taking the most of
  it wins over its own shorter runs only; going on into the next
  statement earns nothing (CAR-354).
- **Cuts end a group.** Whitespace-only lines are their own clusters, so a
  run stops at a lone `)` or `}` that has a whitespace twin; the one line's
  text beyond it is marked removed (over-marks, the safe way).
- **Coverage is untouched.** Every line of a group is a changed line and
  stays unreviewed until marked; clusters, keys and counts are the same
  with or without groups. A group never hides a change (principle 2).
- **The since view.** Groups are cut at the pieces: a line added in one patch
  set and split in the next shows as today (the old line in a gone piece, the
  new lines in a new piece). A base line rewritten in patch set 1 and split
  in patch set 2 is one piece, and groups.
- **Loading.** Every line of a group shows pending while its marks are
  computed, failed on all of them if the work fails.
- Known limit: a split that changes behaviour by its break alone (`return` /
  `x`) is a pure split and marks nothing.

## "Side by side" is a view

Settings' "Side by side" (`src/web/files/sideBySide.ts`) lays the same
hunks out as old-left / new-right rows, GitHub-style: the i-th removed line
of a cluster run against the i-th added one, the surplus against a blank,
context on both sides. It changes nothing but the layout: clusters, their
keys, the +/− counts, progress, what is unreviewed, threads and their
places, and the other settings' rows (a whitespace-only pair is one `~`
row with each side's own text; a whitespace-only cluster is still one
collapsed row) are the same in both views, and switching never changes
review state or refetches anything. What it guarantees, pure and checked
for any input (principle 2): every removed, added and context line of the
hunk is in the rows exactly once per side, left cells in old-file order,
right cells in new-file order, a changed line never in a cell of the wrong
side, and a blank cell only once the other side of that gap or group has
run out (a line split into several shares its first row with the run's
first line, the run's other lines get rows of their own; a join mirrors
it). The sides
never widen the page: code wraps in its cell, on a phone too.

## Agent threads are the reviewer's own

Questions to the reviewer's agent (Ask agent) and its answers are private:
they live in the reviewer's `agent/threads` ref of carbonless's clone,
written only by this server, never pushed, and AI text never reaches
GitHub (a later "suggest a comment" would let the reviewer edit and post
it as theirs). `--viewer` and `--as-of` reviews have no agent: the
question would be on someone else's behalf, or about a past moment.

- **The reviewer's harness is the gate; carbonless states and shows.** At
  the only leash so far, `open`, carbonless allows every permission request
  (`allow_once`), running and editing code in the agent's own checkout
  included; only a switch into plan mode is refused, since nobody could
  approve the plan. The preamble says what the reviewer expects (no push,
  no GitHub, no change to the PR unless asked in the thread); every tool
  call and decision shows in the thread's activity line and is stored with
  the answer. Enforcement beyond that is the harness's own (its allow and
  deny rules, hooks, sandbox), and stricter leash levels come later.
- **The agent is given no way to review state or the reviewer's copies;
  at `open`, nothing in code stops it taking one.** Its checkout is a
  shared clone of carbonless's cache clone with only `refs/heads` and
  `refs/tags`, under `<cache>/agents/<review>/tree`; the session's cwd is
  its parent, so a PR's harness config isn't loaded. carbonless offers it
  no tool or API for review state. But it has a shell, and its checkout's
  `objects/info/alternates` names the cache clone, so a prompt-injected
  agent could `git update-ref` review refs there: principle 2 rests on the
  reviewer's harness and the prompt, not on code, until a stricter leash.
  The user configured their harness; the prompt asks the agent to keep out
  of carbonless's data (a request, not a protection); a sandbox is planned
  (todo).
- **Setting the agent is running a command.** `PUT /api/config/agent` and
  its Check run any command as the server's user, for whoever holds the
  access key (on a loopback bind with no key, any local process).
- **The agent's env never reaches the page (CAR-59).** It holds tokens.
  `GET /api/config/agent` (and the PUT's answer) gives each env name with
  a mask (`AGENT_ENV_MASK`), never its value. A Save or Check carrying the
  mask, or no `env` at all, keeps the stored value; a mask with nothing
  stored under its name is refused (400), so the mask is never run or
  written to `config.json`. Only for the stored command: another command
  starts with no env, and a mask for it is refused. The agent's own text
  (its stderr tail and JSON-RPC errors, in Check, the status and a failed
  turn's stored stop) has each env value of 8 or more characters masked
  too, except absolute paths (not secrets, and a wrong one is what a
  failed Check must show); its log file keeps them. crb's own key, which
  the spawned agent gets for its MCP server, is masked the same way. On
  the page the tail is plain text (escape sequences with their payloads,
  controls and invisible characters stripped, never HTML rules; masked
  again after, so a secret split by an escape stays masked), its last 40
  lines (8 KiB at most); a crashed or failed start shows it
  under the status's error, collapsed (CAR-143). Env is edited in
  `config.json` by hand.
- **One agent per review per machine.** Another server with the review
  open shows `elsewhere` and leaves the answering to the holder.
- **Agent threads are traced like comments (owner, 2026-11-09).** One
  asked on an earlier head is placed in the viewed patch set or head by
  the same tracer as review threads (`GET /agent/placements`,
  `placeAgentThreads`): on its traced line when it survives, else under
  its file with its fate sentence and the "Original Reviewed Change" box;
  resolved ones after the rest, muted, counted nowhere. It keeps its agent
  bubble and card, and never counts as a GitHub thread; otherwise it shows
  as a review thread does (owner, 2026-11-10): a rewritten line's "changed
  since" chip and the code it was asked on, an unplaced one in the review
  threads' own unplaced row (fate, "near N", Original Reviewed Change, the
  quiet resolved line). While the placements load, one asked on another head
  waits: its file's agent bubble and the tree spin, as for comments (never
  outdated first); an answer for another snapshot is asked once more. If
  they fail, the failure shows with a Retry and those threads as
  unknown-fate rows, as review threads. Comment and Ask agent never wait
  on GitHub's threads. One the tracer puts outside the comparison, or on
  a path the diff doesn't have (a file renamed since, still tracing or
  failed), is listed after the files in its own "Not in this comparison"
  group as its agent card (with its fate when known): never gone. An
  earlier patch set shows only those asked before the next one started,
  as review threads, except those asked on its own commit (asked there). Placements are for the viewed snapshot (a moved base
  asks again), retried on failure, computed and never stored; the
  reviewer moves one as a review thread (next rule). Bubbles count
  unresolved agent threads only.
- **A move is the reviewer's view (owner, 2026-11-18, CAR-139).** Any traced
  thread on lines, a GitHub review thread or an agent thread, can be put on
  other lines of the target viewed (the latest patch set or a head; never
  an earlier patch set), in the full diff or the since view alike: drag its handle onto a line
  of its file, or press the handle for move mode (a bar at the top, "Pick a
  line", the line picker, "Place here": a range, any file of the
  comparison). One mechanism for both kinds: `thread-moved` in the
  reviewer's private agent threads ref, undone by `thread-move-undone`;
  old `thread-placed` events read as moves. The move is the thread's new
  truth: later snapshots trace from the moved lines; a move made on the
  viewed snapshot places it as chosen. It shows as a gray `moved` chip
  (pin) whose tooltip says where it was made ("Moved here by you on PS3",
  "Moved by you on PS2, followed here") and, for a GitHub thread, where
  GitHub shows it ("GitHub: line 88", "GitHub: outdated"), with a 40px
  Undo in Files changed; the Threads tab lists it at its moved place with
  a pin cue, Details shows the chip only. A move never writes to
  GitHub (a reply goes to the thread as ever, with nothing added), never
  starts a patch set, never touches coverage, counts or bubbles' totals,
  and never hides a thread: every thread keeps exactly one placement, and
  a move that can't be followed (its commits gone) shows the thread
  unplaced as `rewritten`, never the tracer's older guess. A thread opened
  on the viewed snapshot has no handle (no guess to correct), nor does a
  file thread or a conversation; no handle or chip until the placements
  answer. Sharing moves with other reviewers waits for sync. A move always
  stores the target's full-diff lines: in the since view a new or context
  row is the target's line, and a removed row its base line (CAR-217's
  `baseNo`, the same one a comment there posts with); a removed row that
  is no base line (only the earlier patch set had it) is no drop target and Place
  here is off on it, never stored under the interdiff's own number. A
  thread on a removed base line shows on that removed row in the since
  view when it shows one. When it shows none (the compared patch set had
  already deleted the line), the thread stays in the file's header and
  its card says why, never as a tracer fate: "deleted before PSn" (its
  tooltip adds when the file is unchanged since PSn), or "not in this
  comparison" when that can't be told (a removed row's base line isn't
  known, or the two diffs pair twin lines differently); a link opens the
  full diff on its line with its card open (CAR-255). Agent threads the
  same.
- **The agent opens conversations only while answering, and they answer
  nothing (spec 2026-11-15, CAR-80).** While it holds a question `next`
  handed it, the agent may call MCP `open` to put a conversation on the
  PR's code (a changed file, lines or a text range, at the head that
  question showed) or on an open GitHub review thread (continuing its
  conversation when it has one): the very object the reviewer's Ask agent
  makes, never posted to GitHub. Its message records the request it came
  from (`origin`) and shows a Re row pointing back; the request shows
  Started N. `open` writes only that agent-thread event: no reviewed
  state, no resolve (on a thread it may only suggest one, as `reply`
  does), no GitHub write (principle 2), and an origin message
  answers no question, so one waiting on that thread stays waiting
  (principle 8). It is refused with no question held, past the question's
  time limit, on code outside the PR or lines out of range, on a
  resolved, deleted or unknown thread or while GitHub can't be read, on
  the request's own thread, and past 25 from one request. A citation in
  the agent's reply (`crb:c/<id>`) links only a conversation of this
  review, labelled by crb, never with an href the agent wrote.
- **The agent reads the review as the reviewer sees it, and only reads
  (CAR-182).** crb's MCP `diff`, `file`, `progress` and `review` serve
  crb's clone and caches, never the reviewer's working copy, the same for
  a spawned and a joined agent. They write no review mark, agent thread
  or resolved state, and nothing else either (since CAR-373 the split
  carry onto a hunk's pieces is read in memory, never written). `diff` gives the full diff of the review's head, of a
  patch set, or of the PR's head (`to: "head"`, the page's head dot),
  and the since view from a patch set (`"last"`: the newest before the
  compared head, the page's default; `"last"` to `"head"` is what the
  author pushed since the reviewer's last pass, or, with nothing pushed,
  an explicit `nothingPushed` and no files, never the last pass itself), with the page's own
  analysis (whitespace-only lines, paired lines with "Ignore whitespace"
  off; never a second computation) and file-level changes labelled as
  crb labels them (a mode, a binary file; in the since view, what changed
  since). An unchanged file in the since view can still hold lines to
  read (`progress` says). The since view lists every file the
  page's since view shows: one its engine says the author changed (never
  decided from the hunks' count), each saying `changed`; lines left
  unreviewed at that patch set are no part of it, as on the page
  (CAR-444). crb
  detects no moved blocks yet, and `diff` says so rather than guess.
  `progress` takes the same `from`/`to` (CAR-451; one resolution, never
  a second): without them it reads the comparison of the question held,
  its since view when it was asked in one (else the reviewer's latest
  review-conversation message, else the review's default); with them,
  any patch set's full view, the PR's head, or the since view, whatever
  question is held or none, for a joined and a spawned agent alike. Its
  numbers are the page's own for that comparison (the full view's
  coverage, a head past the newest patch set with the engine's carries
  waited for, never only once the page has asked; the since view's units
  and bar, `unitsOf` and `sinceProgress`, shared with the page), and
  every answer names its comparison (kind, commits, patch sets).
  `nothingPushed` means nothing was pushed since the last patch set, never
  that nothing is left to review. An unknown patch set is refused, never
  answered as an empty comparison.
  Past its budget, the remaining files are named (`omitted`, `unread`,
  with no hunk count or analysis) without being read; a since view crb can't build, or a file it can't read, is
  an error, never an empty diff. `file` reads only commits `review`
  names (base, merge base, head, the PR's head, a patch set's head or
  merge base), paths checked (relative, no `..`, never an option),
  refuses a blob over 4 MiB before reading it, and decodes as the page
  does (UTF-8, else latin1). `review`'s threads each carry `atHead`, the
  page's placement on the review's head, or `unknown` with why (never
  absent); GitHub's line is kept beside it, never offered as where the
  thread is now.
- **A question never waits on the agent to be sent.** Ask agent writes
  the thread at once; it waits (yellow) until an agent answers, whether
  none is set up, it is starting, busy, crashed or elsewhere.
- **The reviewer approves every join.** A session that asks to join
  through crb's `/mcp` (`attach`) gets nothing from inside the review
  (threads, code, PR body) until the reviewer presses Approve in the bar
  on that review's pages; Deny, or no answer within 10 minutes, ends the
  request. The access key alone lets a session list reviews, never join
  one (spec 2026-11-10, `docs/faq.md` "Joining a review from a session").
  For an agent carbonless spawns, pressing Spawn is the approval: its
  join is approved before it asks, for that review and that process only
  (a secret in its session's MCP config), and never shows a bar (spec
  2026-11-13, spawned agent over MCP).
- **No agent starts in a review the reviewer didn't ask for one in.** A
  configured ACP agent runs in a review only while that review's spawn
  flag is set (`acp-on` in its agent dir, kept across restarts; local
  state, never `refs/crb`). Only the reviewer's Spawn (in the setup modal)
  sets it; nothing else does: not opening the review, a status poll, a new
  question, a config save or a crb restart. Detach clears it, stops the
  agent, removes its checkout and releases the review's claim (spec
  2026-11-12, agent setup modal).
- **Spawn starts the agent once (CAR-599).** The setup modal's Spawn
  starts the real agent with the modal's config, its checkout cloned
  meanwhile; only once it is up are the config saved and the flag set.
  A start that fails shows in the modal as a failed Check did (its error
  and stderr), with nothing saved, no flag and nothing left running.
  With the flag already set or a session joined, Spawn still checks
  first, then saves and starts.
- **One buddy per review, and the ACP buddy stays off once replaced.**
  Approving a join clears the spawn flag (before `joined.json` is
  written) and stops the ACP buddy. When the joined session leaves
  (detach, Disconnect, lost, replaced), nothing starts the ACP buddy again
  until the reviewer's Spawn. Questions wait (yellow) meanwhile, and a
  question handed to a session that left without replying waits again.
- **An approved join lasts until the reviewer ends it (CAR-495, owner
  2026-12-07: "An approved token should be reusable by the model, so that
  if it disconnects by mistake it can reconnect without requiring
  reapproval").** A dropped watcher never revokes the token: the session
  is reconnecting, then away (since when), and runs its watch again with
  the same token; questions asked meanwhile wait for it. A question it
  was handed shows waiting, not answering, once it is away, and `next`
  hands it back when it returns; `next` with nothing to do also returns
  the watch line, so a session that lost it rejoins with its token
  alone. Away with nothing handed out, the review may close as idle;
  `joined.json` brings the join back on the next open. Only Detach
  (also the away view's Revoke & Invite Another Session), another
  approved session, or 7 days with no contact at all (`JOIN.idleMs`, kept
  across restarts in `joined.json`) end it; a restart also drops,
  quietly, a join whose token was never collected. A session learns of its own
  approval through the approval wait `attach` hands it, never from the
  reviewer; the token never appears in a shell line's output.

- **Resolving is always a human action; the agent may only suggest it
  (owner, 2026-11-11: "Resolving a thread is ALWAYS a human action. The
  agent could suggest resolving, but never do it for us").** A GitHub
  thread's agent conversation (the thread agent) never resolves,
  unresolves, replies to or writes to its thread: no route takes such a
  write from an `ai` event or a runner action, and the parser drops an
  `agent-thread-seen` or `agent-thread-resolved` by `ai`. The agent
  suggests with a final `[suggest-resolve]` line, stripped and stored as
  data (`suggests: "resolve"`), and only for a fix in the patch set the
  reviewer is viewing (a fix found only in a later push is said plainly,
  "fixed later, in PS m", and never suggests). A message the agent
  writes with MCP `open` on a GitHub thread (a new conversation, or one
  added to its conversation) may suggest it the same way, on the same rule
  (CAR-265); `open` on code refuses the marker, as code has nothing to
  resolve. An `open` message counts like an answer here: one that
  suggests stands, and one that doesn't withdraws a standing suggestion,
  so an older opinion never outlives a newer one (principle 2). On a
  review-conversation request the agent judges at the head `progress`
  gives without `from`/`to` (the comparison the reviewer asked in), never `review`'s newest
  head. The suggestion shows, inside the reply,
  "Resolve By Agent Suggestion" and rings Resolve in `ok`; only the
  reviewer's press resolves, through the same GitHub write as Resolve. A
  thread conversation has no resolved state of its own: it folds and
  reopens with its GitHub thread, whoever resolves it, on GitHub too.

## The glossary is the reviewer's own

A review's glossary (CAR-335) is personal: the owner (2026-11-29), "A
glossary should be personal unless explicitly shared." It lives in the
reviewer's `glossary` ref of carbonless's clone, written only by this
server on their behalf (or their agent's, through the MCP), never pushed
or fetched; sharing is a later, explicit feature. As-of and viewer views
have none.

- **Decoration only.** An underline never hides, collapses, reorders or
  marks anything, and never changes coverage (principle 2). A selection
  drag over a term always selects.
- **The agent's entries are editable and marked** (principle 1): ✨ until
  the reviewer edits one; an Undo of a delete brings an entry back as it
  was, author included. The agent may add, edit and delete entries; every
  change is an event, so nothing is lost even with no history view yet.
- **Limits are refused, never truncated**, so the reviewer or the agent
  knows to be concise (owner, 2026-11-29).
- **Text only.** Terms and definitions reach the page as text; in rendered
  Markdown underlines are added after sanitizing, around the document's own
  text.

## Skills are the agent's

Typing `/` as a message's first character in any agent box (the review
conversation, a thread conversation, an Ask agent box on a selection, in
the since view too) lists the conversation's agent's own skills (CAR-251).
The skills live in the agent and run with its own skill mechanism: crb
never stores, rewrites or expands a skill's text, and has no skill store
of its own. The chapters guide (CAR-34), which an agent reads before it
splits a review, is crb's instructions for its own tools, like the
glossary's, and is not a skill: crb still stores, expands and runs none.
The triage and preparation guides (CAR-604) are the same.

The list comes from the agent: a spawned agent's ACP
`available_commands_update` (read whenever it arrives, between turns
too; it is never asked for the `skills` tool), an invited agent's
`skills` MCP tool (attach's instructions ask for all its skills, no
filtering by context). crb keeps the newest list per agent session in
server memory, never in git, cleaned: one-token names,
one-line capped descriptions and hints, a bounded count, shown as plain
text. A new process or a new joined session starts with no list, never
the last one's. The agent's status carries only the list's state, size
and revision; the page reads the list itself (`GET agent/skills`) when
`/` is first typed, and again only when the revision moves.

A skill call is an ordinary message: `/name` and the text after it go to
the agent through `next` with the envelope that box always sends, for
spawned and invited agents alike, and never as an ACP prompt. Both
preambles say a message starting with `/name` is a skill call. The
sent message shows the `/name` as a pill.

The harness's own commands (`/clear`, `/compact`, `/model`…) are hidden
from the picker, from one list (`HIDDEN_BUILTINS`,
`src/server/agent/skills.ts`), unless the agent marks the skill as the
reviewer's own (Claude Code's "(user)" or "(project)"). One typed anyway goes as plain text like
any message, so it can't act on the agent's session. A `/name` that
isn't on the list is still sent as typed: an incomplete list never
blocks.

The picker floats above the box and moves nothing; arrows move, Enter or
Tab inserts `/name `, Esc closes it alone, a tap inserts. The picker
never sends: plain Enter is the box's own (a new line) whenever there is
no row to insert, and only Ctrl/Cmd+Enter (or the box's button) sends,
as the boxes always did. Four states besides the list, each distinct
(principle 8): "Loading skills" with a spinner while the agent may still
report (a spawned agent until its first turn ends, an invited one until
its first `next`) or while the list's read is out; "<agent> reports no
skills" once it listed none; "/<typed> isn't in the list" for no match
or no list at all; "Couldn't read the skills" when a read failed. Each
says Ctrl+Enter (⌘ on a Mac) sends what's typed.

## One-tap questions are the reviewer's

The one-tap questions above every Ask agent box (CAR-203: a selection's
box and the review conversation, in the full and the since view) are the
reviewer's to edit, on Global settings (CAR-204). The owner (2026-11-29):
"I want it on the global settings page. Clicking a pen/cog by the one tap
options takes you there"; "The config is saved per machine like you
guessed. Shared for all repos for now".

- **Three lists, one per place:** Code selection, First review and
  Re-review (the review conversation from PS2 on, CAR-203's rule). A pen
  at the end of every chip row opens Settings at that row's list; an
  emptied list leaves only the pen, so the way back is never lost.
- **Saved in this machine's `config.json`** (`questions`), shared by every
  repo and every browser that opens this crb, never in git. A list the
  reviewer never edited is absent there and follows crb's defaults, new
  ones included; Reset returns a list to that. A hand-edited list that
  doesn't read is a config problem, falls back to the defaults, and stays
  as written through other saves (Reset clears it). A `config.json` that
  doesn't read at all is never rewritten by a save or Reset (CAR-376's
  rule): that list says so, keeps the edit on screen and offers Retry.
- **Every change saves at once**; Remove and Reset ask in place first
  ("Remove?", "Reset?"), then offer Undo for a few seconds. A failed save
  keeps the reviewer's version on screen with Retry.
- **A question can be a skill call** (`/rereview`, with or without text
  after it): a tap fills the box exactly as typing it would, so the skill
  rules below apply. Tapped into a box that has text, the call goes first
  and the text follows as its input; a call already there is replaced,
  its text kept. Ordinary questions go on a new line after what was typed.
  A tap only fills the box; sending stays the reviewer's.
- **Multi-line questions:** Shift+Enter adds a newline in Settings; a chip
  shows newlines as spaces, and a tap puts the question in with them.
- **Settings' `/` picker lists the latest skill list crb heard from any
  agent** in any review, naming whose and when; crb keeps that one list
  in its state dir (`latest-skills.json`) so it survives a restart, read
  back as untrusted (cleaned as an agent's list is). With none yet it
  says so, and any `/name` can still be typed.
- **Limits are refused, never truncated:** 1–2000 characters a question,
  12 a list, no question twice in a list (the server checks; the page's
  notes are quick feedback). Questions are text, never HTML.

## Triage is the reviewer's

The Overview says how much attention a PR needs before anyone reads its
diff (CAR-604): a summary, scored dimensions, evidence, asks for the author
and a suggested path. The reviewer's agent fills it, with the reviewer's own
prompt; the reviewer decides.

- **It never marks, hides or posts anything** (principle 2). No analysis,
  edit or path changes a line's state, the coverage or what Files changed
  lists, whatever the agent recommends, and there is no Approve here. The
  size, as Files changed counts it, is always on the page, so "quick" never
  hides how much there is to read. Send Back and Prepare For Review start
  the head's patch set, as any verdict does: after a push the marks carry and
  the counts are the new patch set's, just as the same verdict from Final
  Verdict leaves them.
  `e2e/triage-invariant.spec.ts` holds all of it.
- **The agent may** store an analysis of the PR's head, suggest a path, and
  say what became of the asks sent back. **It may not** press a button, edit
  or decide for the reviewer, or cite what isn't there: a source crb can't
  find is refused, and a claim without one shows "No source". A source opens
  in the diff the agent read, the full one, whatever was reviewed before.
- **A hand edit always wins.** The reviewer's scores, texts and removals
  stand through every later analysis, on a new push too. Where the agent
  says otherwise, its value is a suggestion at most, with its reason, to
  accept or dismiss; one dismissed isn't made again with the same value.
  Every edit is kept as data (principle 1).
- **Automatic analysis is off by default,** so opening a PR never spends the
  reviewer's tokens (the owner, 2026-12-20: others must not be able to
  "hijack" them). On, it covers PRs waiting on the reviewer and never their
  own, one at a time, one try a push. It chooses no path, and what it opens
  isn't taken for seen: the new commits' toast waits for the reviewer.
- **It is the reviewer's own,** as the glossary is: never pushed or fetched.
  As of a cutoff, as someone else and in an earlier review there is none,
  and the page says so.
- **What it doesn't know, it says.** An analysis of an earlier push reads
  "Older push"; an ask no analysis has looked at yet reads "Not checked
  yet", or "Not checked" once the PR ended and none can.

What Send Back and Prepare For Review post: "Writing to GitHub".

## Presets telegraph their marks

A PR preset (CAR-334) is the one place marks are made for the reviewer.
Principle 2's departure, approved by the owner on these terms: "it is
allowed to have marks premade on patchsets, since this is a telegraphed
gallery case" (2026-12-03). So it holds only together with all of these:

- **Allowed repos only.** The marker counts on the owner's playgrounds
  (Gilthans/carbonless-gallery, Gilthans/carbonless-scratch) and on repos
  the reviewer lists in their own config (`presets.repos`), never from a
  repo or PR. Elsewhere it is ignored and nothing is fetched.
- **Always telegraphed.** The banner ("This is a gallery PR, with simulated
  actions. No actions can be made on your behalf in other places.", the
  owner's words of 2026-12-07; on Overview and Details, under the Files page's
  progress bar and on Final Verdict, one component and one state) is on
  every review that holds a preset's writes, and isn't dismissable; a stamp
  sits beside the patch set graph. Every event a preset writes carries
  `details.preset`.
- **A triage comes the same way** (CAR-604; owner, 2026-12-21). A preset may
  open with a finished triage: the analysis, the reviewer's edits, the path.
  It marks nothing, and posts nothing: a Send Back in it counts as sent, with
  no link to GitHub. Its agent is stored with the version `preset`. One whose
  sources don't check out, or can't be read, is dropped whole for its patch
  set and named on the banner ("1 triage didn't apply"), nothing else with
  it; Reset looks them up again. A triage the reviewer started before the
  preset applied is kept, not the preset's.
- **Dropped, never widened.** A mark naming a line that isn't there, or is
  there twice, marks nothing; it is counted on the banner ("2 marks didn't
  apply"). A since-view mark marks a piece only when it names every line of
  it, and a since-view `review-remaining` only what the since view shows
  (the owner's mark-only-visible rule, 2026-11-29).
- **First open only.** A preset applies when the reviewer has no patch set;
  after that the review is theirs. **Reset to preset** (shown once the
  review differs: a mark, an analysis, an edit, a decision or a path on the
  triage, a newer patch set, a partial apply, a dropped triage or a rebuilt
  preset) starts a new review from the preset; the old one stays. The new
  one's triage is the preset's, or none ("Otherwise it should clear it").

## Release notes never gate an update

What's new shows the notes of every version between the running crb and
the one on offer (from the offered version's npm manifest, read by crb's
server). Update works while they load and after they fail: notes are
information, never a condition. A failure is a `warn` notice with its
reason and Retry, never an empty list; notes crb couldn't read are
counted ("1 note couldn't be read"), and an RC's merged changes that
have no note yet show as "N more changes, no notes yet", never hidden.
Note text is plain text from the registry: rendered as React text, links
built by crb from validated PR numbers and versions only.

## Agent references

A link the agent makes to code names its commit: the PR's head it read, the
file, the lines, and for removed code the merge base they count on
(`src/shared/codeRef.ts`, CAR-267). The address carries everything; crb stores
nothing for it. So the link opens the exact code the agent meant whatever was
pushed since, and when crb can't show that code it says so: never nearby or
newer code in its place. Lines the diff hides are loaded and shown, which
marks nothing. A commit that isn't the PR's, or that crb can't confirm, is
said to be so with the code, before a mark could start a patch set on it.

- **crb builds the link.** The agent's address is untrusted: crb reads its
  parts, checks each, and makes its own crb or GitHub address from them. One
  that isn't an address is muted words with a tooltip. The words are the
  agent's, so the tooltip always names the real target. Drawing a link
  fetches nothing.
- **Only a link that leaves the review opens a new tab**, and has the icon.
  This PR's code opens in place, in the comparison the agent read, the since
  view included.
- **Checked before the reviewer sees it.** `ref` makes a link only when the
  lines are the ones the agent expects. Every tool that takes the agent's text
  refuses a link crb knows can't open, naming it and why. What can't be
  checked now (GitHub unreachable) goes through: an answer is never lost to a
  network failure.
- **Reading another PR is only a read.** It may clone, but starts no review,
  mark or patch set there; the reviewer's click opens their own review of it,
  never a second one pinned to the old commit.
- **GitHub gets GitHub's links.** A suggested comment holds its permanent
  link before the reviewer reads or posts it, for `path:line` links too; with
  no commit or file to link to, the words and `path:line` as text.

New kinds of link take their own `crb:<kind>/…` and follow the same rules.
