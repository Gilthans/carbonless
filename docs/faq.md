# FAQ

## Why do carbonless's line counts differ slightly from GitHub's?

Sometimes carbonless reports a few fewer changed lines than GitHub for the same PR
(for example +2266/−330 where GitHub shows +2268/−332). Nothing is missing: every
change GitHub shows is still in a carbonless cluster. The two tools pair up a few
identical lines differently.

**Where it comes from.** carbonless builds clusters from git's diff with zero
lines of context (`git diff -U0`, and `diff.context=0` for the line counts so both
agree). With zero context, git first trims the lines the two versions share at the
end of the file, then works out the differences. GitHub diffs with the usual 3
lines of context, which skips that trim. Both are valid diffs of the same two
files, but when a change is surrounded by identical lines (most often blank
lines), they can choose different ones to pair as "unchanged". GitHub might show a
blank line as removed and another as added; carbonless shows the blank line as
unchanged.

**Why we keep it.** Treating an unchanged blank line as unchanged is the more
accurate reading of the change: it isn't part of what the author wrote. And
carbonless's clusters will deliberately diverge from GitHub's more over time
(change units, moved-code matching, cluster splitting), so exact parity with
GitHub's counts isn't a goal.

**What is guaranteed.** Every line paired as unchanged is byte-identical on both
sides (checked when hunks are built), every other changed line is in a cluster,
and a mismatch between the diff and the line counts stops the review from opening
rather than hiding anything (CLAUDE.md principle 2).

**Where this matters in code.** Anything that maps GitHub's positions onto
carbonless clusters (review comments, line anchors) must expect small alignment
differences and be covered by tests for them.

## Why does a thread's code look different from GitHub's?

The code beside a review thread on Details is the PR's own diff of that
file, at the commit the comment was made on, from carbonless's clone: the
commented lines, marked, and three rows before and after them. GitHub's thread
shows the diff hunk it stored with the comment, which ends at the commented line
and is of whatever view the reviewer commented from. A comment made while
looking at "changes since your last review" or at a single commit stores that
view's hunk, so GitHub may show lines as added that the PR's diff has as
unchanged, or old lines from an earlier commit of the PR.

The commented lines themselves are the same either way. When carbonless can't
build the code for certain (the commit can't be fetched, the path isn't in it,
or the base branch's history doesn't say which old side the commenter saw), it
falls back to GitHub's hunk (`source: "github"` in `/api/threads`). A renamed
file is diffed against its old path, as the Files page pairs them.

### The "different snapshot" chip

A thread whose code can't be shown to be what the commenter saw gets a red
"different snapshot" chip in its header. The rule (`snapshotOf` in
`src/server/codeWindow.ts`, sent as `code.snapshot` in `/api/threads`) fails
closed: the code counts as the commenter's only when

- it is GitHub's own hunk (the fallback above: that is their view), or
- GitHub's hunk is a run of the rows carbonless built, row for row: the same
  kind (added, deleted, context), the same old and new line numbers, the same
  text and end-of-file mark, and it holds both ends of the commented range.
  A CRLF line's CR is kept on both sides (GitHub's hunk has it, as git's
  diff does) and compared as the text without it. GitHub's hunk stops at the
  commented line, so on its last row a missing "\ No newline at end of file"
  marker isn't a difference; elsewhere it is.

Anything else is flagged, with a reason:

- `diff-differs`: the hunk disagrees: another old side (an earlier PR commit
  in "changes since your last review"), lines added in one and context in the
  other, other line numbers, or the range not in it.
- `no-host-diff`: GitHub kept no hunk (or it couldn't be read), so nothing
  vouches for the rebuilt code.

A missing verdict shows the chip too. GitHub's hunk ends at the commented
line, so rows after the range, and rows above the hunk's first line, can't be
checked; their new side is the comment's own commit either way. Whether the
comment's commit was the PR's head at the time isn't checked on its own: the
pane always shows the comment's own commit, so only the diff's old side can
differ, and the hunk shows that. Showing the commenter's own diff instead is
planned with the re-review work (`docs/todo.md`).

## Why is a review comment dated later than GitHub shows it?

carbonless dates a review comment by when it was published: when its review was
submitted, the moment anyone but its author could see it. GitHub's thread shows
when it was written, which for a comment drafted in a pending review can be days
earlier (on one PR, 71 of 209 comments, by up to five days). Thread times, their
order, "no reply", the Timeline (a review's comments land together with it) and
as-of mode all use the publication time, so as of a moment only what was
published by then shows. The viewer's own pending comments aren't shown: nobody
else can see them yet. The code beside a thread is the one exception: it stays
the base branch as the author saw it while writing.

## Which commit does `--head reviewed` pick?

The commit of your latest submitted GitHub review, whatever its verdict
(commented, approved, changes requested, dismissed). Replying to a thread
doesn't count: GitHub makes each reply a "commented" review on the PR's head
of that moment, which says nothing about what you reviewed. So a commented
review with no body whose every comment is a reply is skipped. A body or one
new thread makes it count. If carbonless can't read all of a review's
comments, or your latest review has no commit, it stops with an error rather
than picking an older one. Pending reviews never count.

## Why does "Ignore whitespace" still show whitespace-only changes?

Because they are still changes, and no setting may hide a change from the
review (principle 2). Every whitespace-only run is a cluster of its own,
switch on or off: two changed lines, two re-indented ones and two more
changed lines are three clusters. With the switch on, a whitespace-only
cluster reads as one quiet `~` row you can review from, or expand, and
progress leaves it out: tick the real changes and the bar reaches 100%,
with a `~` beside the counts saying whitespace-only changes weren't
counted. File headers, the verdict and the since view count the
same way, each with its `~` when it left one out; the file tree's rows
count the same way too, without a `~`. Ticking one
still records it. Turn the switch off and every cluster counts again, so
any whitespace-only one you never looked at shows as unreviewed. Home
doesn't follow the switch (it never reads a review's view settings): its
coverage counts every changed line.

The view's `~` rows match over the whole hunk, context lines included,
because git often splits a re-indented block in two with an
unchanged-looking `}` between them; a line whose whitespace-equal twin
sits in another cluster, or is a context line, shows as a one-sided `~` row
with its one number. What the rows guarantee: take away the lines still
shown as added or removed, and the two sides are whitespace-equal, so a
line that moves across an unchanged line stays a change (a loop wrapped in
an `if` shows the `if`, its `}` and the `log` line that crossed the loop's
closing brace; the rest of the body goes quiet). It can show a little more
as changed than `git diff -w` would, never less. Clusters are cut by the
same matching (CAR-218), so a cluster is whitespace-only exactly where its
rows read `~`: a block that only moved one level deeper is quiet all
through, even where git cut it around a line that happens to match, and a
whitespace-only cluster may have lines on one side only (their twins sit in
another of git's hunks, or are unchanged lines). In a display hunk too big
to match whole (more than 250,000 old × new lines), each of git's hunks is
matched on its own, rows and clusters alike.

## Why are lines in a different order, or marked where GitHub shows none?

When a cluster has more removed lines than added ones (or the reverse),
GitHub marks nothing: its unified view pairs no lines, and its split view
only lines the rows up by position. carbonless pairs the lines
that are clearly similar instead, and marks the words that changed in each
pair. Unified shows a pair together, the removed line right above its
added one; side by side puts it on one row. Unpaired lines keep today's
layout, nothing is hidden, and each side stays in its own order. This is
the first place carbonless deliberately differs from GitHub. A line split
into several, or several joined into one, reads as one group with a bracket
in the gutter, and only the text that changed is marked (a pure split marks
nothing; its lines are still changed and unreviewed).

## Why are there more boxes to tick than git hunks?

A cluster (one box) is a unit you tick, not a git hunk. By default each hunk is one
cluster, cut at its whitespace-only runs, so a long hunk can be several. You
(Settings → Enable Advanced Features, then pick lines and the scissors) or
your agent can also split a cluster into parts or merge adjacent ones, and those splits carry to the next patch set where
their lines still match. Progress is counted in lines and files only,
never in clusters, so how they are cut never moves a count. Line totals never change: marks are per line, and every changed
line is in exactly one cluster, however they are cut.

## Why doesn't Find in PR find a line I know is in the file?

Only what the diff can show is searched: file paths, changed lines and the
context lines around them, plus any context you expanded. A line far from
every change isn't shown, so it isn't searched. Expand the gap that holds
it and the hit appears. Comments, threads and the overview aren't searched.
In the since view (base on a patch set) the diff shown is the interdiff, so
that is what is searched: a line changed before that patch set and left
alone since is no changed line there. Move the base to the branch to search
the whole PR.

## Why does Find in PR's count change when I switch to side by side?

With Ignore whitespace on, unified view shows a whitespace-only change as
one `~` row with the new text, so Find counts that row's hits once. Side by
side shows the old and the new text, so it counts both. The current hit
stays on the same row.

## Why does Home show coverage in lines, when the Files page shows files?

Home counts a started review's coverage in changed lines, the finest unit,
so "37 / 120" never looks further along than the review is. When every
changed line is reviewed but changes without changed lines (a rename, a
mode change) are left, it counts files instead, so it never reads as
done early. The Files page's Lines / Files choice is a setting
of your browser, which the server that builds Home can't see, so the two
can show different units for the same review.

## Why does gh say "not logged in" when crb runs with its own XDG_CONFIG_HOME?

gh keeps its login in `$XDG_CONFIG_HOME/gh`. Point `XDG_CONFIG_HOME` somewhere
else for crb (a worktree's `.envrc`, `pnpm dev`'s `.crb-dev`, your own
setup) and gh looks there too, finds no login, and every review fails. Set
`GH_CONFIG_DIR` to gh's real config dir as well: `pnpm dev` and
`scripts/agent-worktree.sh` do (`$GH_CONFIG_DIR` if set, else
`${XDG_CONFIG_HOME:-~/.config}/gh` from before the override); by hand,
`export GH_CONFIG_DIR=~/.config/gh` before changing `XDG_CONFIG_HOME`.
The same goes for Playwright's browsers and `XDG_CACHE_HOME`: a worktree's
`.envrc` gives crb its own cache folder and, on Linux (the only platform
where Playwright follows `XDG_CACHE_HOME`), pins `PLAYWRIGHT_BROWSERS_PATH`
to the global browsers (`~/.cache/ms-playwright`).

## Why does my comment show `\<` in GitHub's edit box?

GitHub's markdown reads `<String>` in `List<String>` (or `<T>`) as an
HTML tag and drops it, so the comment would read `List`. carbonless
posts what you type with a backslash before such a `<`
(`List\<String>`), which GitHub shows as `List<String>`. Edit it in
carbonless and the box shows it as you typed it; GitHub's own edit box
shows the backslash. Code (in backticks or a code block), `a < b` and
the tags GitHub keeps (`<b>`, `<details>`, `<kbd>`, ...) are left as they
are.

## Why does a cluster show as carried?

After the author pushes, the reviewer's marks from the last patch set
come along only where the author's change is exactly the one they
marked: carbonless traces the cluster into the new head (through a
rebase, a merged-in base or a rename) and its removed and added lines are
byte for byte what was reviewed. Such a cluster shows green with a
`carried` chip, and it stays out of the since view, which shows only
what the author changed since. Anything else (a line edited, a cluster
split or grown, a conflict resolved) is `reworked` or `new` and
unreviewed. What a patch set shows reviewed, own or carried into it,
carries on to the next push the same way, through any number of pushes;
unticking a carried cluster or line is the reviewer's own word: it stays
unticked while the line stays as it was when unticked (a cluster the
author later puts back exactly as an earlier patch set had it can carry
that patch set's mark again). Viewing the head carries provisionally; the first mark,
new thread or verdict there stores the carries with the new patch set.
`docs/product-rules.md`, "Marks carry only exact changes".

## Why doesn't the since view show lines I left unreviewed?

The since view (base on a patch set) shows only what the author changed
since that patch set. A line left unreviewed there and untouched since
isn't a change between the two, so it has no row there, and a file the
author didn't touch since shows nothing. Those lines are still to read:
move the base to the branch (the full diff) to see everything that is
left. `docs/product-rules.md`, "The since view shows only what changed
since".

## Why is a thread under "Not in this comparison"?

Its file isn't in the diff being shown at all: the file was deleted, or
renamed away with the commented line gone, in this patch set or an
earlier one, or the PR no longer changes it (`reverted`). GitHub keeps
such comments as outdated; carbonless keeps them in a trailing group with
the original path and why, on every later patch set until the thread is
resolved, so an unresolved thread never disappears with its file. A
thread whose file is still there but whose lines are gone is listed under
that file's header instead, with its fate and the code it was written on.

## Why does a thread say "outdated" or "untraced" rather than "rewritten"?

carbonless places a thread by tracing it from the commit it was written
on. Some threads have no such commit it can use: GitHub gave none, the
commit was force-pushed away and can't be fetched, or it shares no history
with the base. Those sit on the line GitHub shows them on now. When
GitHub shows them on no line, they are listed under their file:
`outdated` when GitHub marks them so, `untraced` otherwise (also when
GitHub's line isn't the same text in the patch set you are viewing, and
for a line on the old side, which GitHub counts against its own merge
base).
`rewritten` means a real trace found the lines replaced but can't tell
where they went (too large to pair, a line with no word, two equally
likely places, an identical block in two places, two look-alike lines
that may have swapped places), or past the end of the file. A thread whose
block moved elsewhere in its file, or whose line clearly swapped places
with a look-alike, follows it and says "moved since".
`docs/product-rules.md`, "A thread with nothing to trace from sits on
GitHub's line".

## Why did opening or refreshing a PR fail with "GitHub stopped sending the PR"?

crb fetches the PR's head and base branch from GitHub when a review opens,
on Refresh, and when it checks for a new head, and clones a repo the first
time one of its PRs opens. A fetch or clone that receives nothing for 30 s
is stopped (git and what it started) and tried once more at once; only a
second stall shows this error. A slow fetch that keeps receiving is never
stopped, however long it takes. Nothing is lost: Retry (or Refresh)
fetches again. The 30 s count from when git starts, not while it waits for
another fetch of the same repo to finish.

## Why does crb show an update command instead of an Update button?

crb updates itself on one click only when it knows how it was installed,
can write where it was installed, and something starts it again after it
exits. When one of these is missing, the update toast says which ("No
auto-update: …", with a link here) and shows the command to run yourself;
Global settings says the same. Fix the setup below once, and the next
update is one click. The full mechanics: [Updating an installed
crb](releasing.md#updating-an-installed-crb).

### Not an npm or pnpm global install

crb recognises a global install by npm (`npm install -g`, npm 9 to 12) or
pnpm (`pnpm add -g`, pnpm 8 to 12, with or without its global virtual
store) from where its files lie. Anything else gets the command: yarn,
bun, Volta (update it with `volta install carbonless-review@<version>`,
the version the toast shows, or `@rc` to stay on RCs), npx's or
pnpm dlx's cache, or crb as a dependency of a project. Reinstall it with
npm or pnpm, as your own user:

```sh
npm install -g carbonless-review        # or: pnpm add -g carbonless-review
```

Then start crb from that install (its `crb`), not the old one.

### Installed in a folder crb can't write

The install's folder belongs to someone else, usually root after a `sudo
npm install -g` into a system node (`/usr/lib/node_modules`). crb never
asks for sudo. Install it as the user who runs crb, into a folder that
user owns, without sudo:

- npm with a prefix of your own: `npm config set prefix ~/.local`, put
  `~/.local/bin` on `PATH`, then `npm install -g carbonless-review`. Or
  use nvm, whose prefix is already yours.
- or pnpm: `pnpm setup` once, then `pnpm add -g carbonless-review`.

Remove the root-owned copy afterwards (`sudo npm uninstall -g
carbonless-review`), so `crb` finds the new one.

### systemd won't restart crb

Under systemd, crb installs the update while it runs, then exits for
systemd to start the new version. That needs both:

- `Restart=on-failure` (or `always`; `on-success` works too). With
  `Restart=no` (the default) or another value, nothing would start crb
  again.
- crb itself as the unit's main process: `ExecStart` runs the `crb` shim
  directly, not a wrapper script or a shell that runs it (or the script
  ends with `exec crb serve`). Otherwise systemd would stop crb's helper
  along with the unit.

A user unit (`~/.config/systemd/user/crb.service`):

```ini
[Service]
Environment="PATH=/path/to/node/bin:%h/.local/bin:/usr/bin:/bin"
ExecStart=%h/.local/bin/crb serve
Restart=on-failure

[Install]
WantedBy=default.target
```

Then `systemctl --user daemon-reload && systemctl --user restart crb`. The
unit's `PATH` must reach node and the package manager; the [full
example](releasing.md#updating-an-installed-crb) uses pnpm.

Other service managers: pm2 works as is. launchd, a Windows service
wrapper (NSSM, WinSW) or a container's restart policy: make it start crb
again whenever it exits (launchd: `KeepAlive`; NSSM, WinSW: restart on
exit), then set `CRB_SERVICE=1` in crb's environment, which tells crb
that it will be started again.

### crb is a container's PID 1

The container ends when crb exits, so crb can't restart itself. Give the
container a restart policy (`docker run --restart unless-stopped`, or
`restart: unless-stopped` in Compose) and set `CRB_SERVICE=1`: crb then
installs the update and exits, and the container starts again. The
update lives in the container's filesystem, so it lasts only as long as
that container: rebuild the image to keep it.

## Why did a tab reload by itself, or say "Updated" with a Reload button?

crb was updated, or restarted on a new build, while the tab was open
(another tab's Update, an auto-install, a branch instance rebuilt). The
tab still runs the old page's code, which may misread the new server's
answers. Before CAR-544, a Home tab left open across the update from
0.7.0-rc.19 to rc.20 showed every row as "Closed, nothing to review
here. Open on GitHub": rc.20 no longer sent a row field the old page
read. Every API answer now names the page build its server serves
(`x-crb-page`, `src/shared/pageBuild.ts`: the `index.html` it serves
now, so a `dist` rebuilt under a running server names its new page).
When it isn't the tab's own, the tab never reads that answer (a read
fails as a `StalePageError`, `src/web/stalePage.ts`, which nothing takes
for a refusal) and reloads at once, once for that build. With unsaved
work it offers Reload instead, and reloads by itself once that work is
saved or cleared. A write's answer still reaches the page, since the
write is already done.

## How long does a browser keep the access key?

A week since its last visit. The page strips `?key=` from its address and
keeps the key in an HttpOnly cookie (`crb_key_<port>`) with a one-week
`Max-Age`, set again on every request the key lets through, so a browser
or home-screen app used at least weekly stays in, across browser and phone
restarts. After a week away, open the link with `?key=` again (crb prints
it at start).

## Why does a link to crb on another site open, but its script can't?

The access key's cookie (`crb_key_<port>`) is `SameSite=Lax`, so a review
link the reviewer clicks on GitHub (or in Slack, an email) arrives with it
and opens; under `Strict` it was a 401. Lax also sends the cookie on any
other top-level navigation from another site, so the server's host check
lets another site (`Sec-Fetch-Site` neither `none` nor `same-origin`,
including another port on this host) through only on a GET that is a
top-level page load the user set off (`Sec-Fetch-Mode: navigate`,
`Sec-Fetch-Dest: document`, `Sec-Fetch-User: ?1`), on any path. A
script's `location = …`, a redirect it starts, a frame, an image, a fetch
or a form post gets a 403, whatever the path's spelling (`/PR/…`,
`/%70r/…`). A reload or Back of the page a click opened keeps the click's
headers, so it stays open. `/api/mcp/setup`, which hands out the key, is
stricter still: same-origin (or typed) only.

Not covered: any click on another site's page can be a navigation to crb
(a hostile page's button can open a PR in crb, as a link on GitHub
does), and a browser without Fetch Metadata (Safari before 16.4) sends no
`Sec-Fetch-*`, so it is let through as crb and an agent's MCP calls are;
its cross-site writes still lack the cookie and fail the Origin check.

## Does crb's cache folder keep growing?

No. `~/.cache/carbonless` (`$XDG_CACHE_HOME/carbonless`) holds carbonless's
clones and caches it can rebuild. A running `crb serve` prunes the
rebuildable ones a few minutes after it starts, then daily
(`src/server/diskCaches.ts`, CAR-338):

- `compile-cache/`: Node's compiled code, one folder every crb build
  shares, so the first start after an update finds the dependencies it
  kept compiled. Past 64 MB (dozens of updates), its entries go at once
  and the next start compiles everything again.
- `rereview/`: patch-set comparisons, one folder per engine version. A
  comparison not read for 30 days goes, or the least recently read while
  they pass 256 MB. A pruned comparison is computed again the next time
  it's opened: the same carries and placements, a few seconds of git on a
  large PR.
- `seen/` (in the state folder): the "new since you looked" note of a
  review no clone holds anymore, a day after it was last written. When a
  folder of clones can't be listed, or the cache holds no clone at all
  (moved or emptied), no note is deleted.

Home's own caches are kept apart from that upkeep (`src/server/home/started.ts`):

- `coverage/` (CAR-324) and `started/` (CAR-367): Home's counted coverage
  and started-review summaries, one small file per clone and reviewer
  (a few hundred bytes a review), so a restart reads only the reviews that
  moved. A file not written for two weeks goes on the next write; a file
  still in use is marked so hourly (`started/`) and never goes.

Each running `crb serve` marks its `compile-cache/` folder and
its engine version's `rereview/` folder as used when it starts and every
hour. Another build's or version's folder goes only after a week with no
serve using it, so a branch instance and the main one sharing a cache keep
each other's. Clones, review refs and your marks are never pruned.

## Why does Global settings say the Chrome extension isn't connected?

The extension is tied to the crb address it connected from: the exact
origin in the browser's address bar when you clicked Connect (scheme, host
and port). The same crb at another address (its `serve.publicUrl` name
rather than its IP, another port after a change, `localhost`) is another
origin, so settings there shows Connect, and a click on a PR opens the
address it connected from. After changing crb's address, open Global
settings at the new one and click Connect again (the extension keeps one
crb). Install links the Chrome Web Store listing; until the listing is
public, that page says the item isn't found.

## Why is the extension's badge missing?

The badge counts the PRs waiting on you (your Home's Your turn rows, snoozed
ones left out). No badge means zero, or one of these, which the icon's hover
title names:

- **Loading** (`loading your turn…`): crb hasn't read GitHub for every repo
  in your view yet. The count shows once it has.
- **Not reachable** (`crb isn't reachable`): crb isn't running, is at
  another address than the extension connected from, or is an older crb
  that doesn't know the badge (it refuses the extension's request). Start
  or update crb.
- **Reconnect** (`Reconnect in crb's settings`): crb's access key changed.
  Open Global settings and click Connect again.
- **Can't read GitHub** (`crb can't read GitHub`): crb's `gh` isn't logged
  in or can't reach GitHub. Fix `gh auth status` and the count returns.

With no Home tab open, crb refreshes the count from GitHub at most every 10
minutes (or your Home refresh period, when longer), so a new review request
can take that long to show. An open Home tab refreshes sooner, and tells the
extension when your turn changes.

## Why isn't my glossary on another machine, or visible to other reviewers?

A review's glossary is personal (CAR-335): it's kept in your own ref of
carbonless's clone on the machine where you wrote it, and is never pushed.
Another reviewer of the same PR has their own, and a crb on another machine
starts with an empty one. Sharing a glossary is planned as an explicit
action, not a default.

## What are review artifacts, and why does one say "Possibly outdated"?

Artifacts (CAR-438) are files you or your agent attach to a commit of the
review (screenshots, metrics, reports); they are never written to the branch
or the PR. They show first in Files changed, under a Review Artifacts title
above the PR's files, and count in the same progress bar. Each works like any
file (side by side, the image and Markdown views, find, marks), without
threads: an artifact is no file of the PR, so there is nothing on GitHub to
comment on. After a push, a side with nothing on the new commit shows the
newest earlier version with a "Possibly outdated" icon (its tooltip names
the patch set and commit), so last round's evidence doesn't vanish: attach a
fresh one to clear it.

Your marks on an artifact's lines carry to a newer version where those lines
are unchanged, but unlike Files they never carry as reviewed: crb can't tell
whether evidence needs a fresh look, so a carried mark reads "Inconclusive
review" (a yellow question mark, counted apart and not as reviewed) until you
tick it again.

With the patch set graph's base on an earlier patch set, artifacts show what
changed since then like the PR's files: the version each side had at that
patch set against the one now. Marks you make there are the since view's
own.

## Why do GitHub's PR artifacts show up in Review Artifacts, and what does "Removed on GitHub" mean?

Artifacts on the PR on GitHub (the author's, CI's, Copilot's) are imported on
their own (CAR-575) and shown in Files changed beside yours, with a GitHub icon
that links to that artifact there. They start unreviewed and count in the
bar like any file; an HTML artifact is shown as its source and never run. A new
version on GitHub appears within a minute while the review is open in
`crb serve` (below). If it is deleted on GitHub,
your copy stays, with its marks, and says "Removed on GitHub". One that is
too big, or has a name that can't be a path, is listed under the title with its
reason. Nothing of theirs is written back to GitHub. One that is just a
screenshot, named like one, is an image file, with the image view; a
screenshot inside a Markdown artifact shows in its rendered view, fetched by
`crb serve` with your `gh` login.

## Who can see an artifact I sync?

Everyone who can see the PR on GitHub: a synced artifact (CAR-613) is one of
the PR's artifacts there, under your login. Sync is off for every artifact
until you turn it on with the cloud toggle in its header (it asks first).
From then on each new version you attach goes up on its own; one your agent
attaches does not (the toggle says so). It goes up only as you: if `gh` is
signed in as another account by then, nothing is sent and the toggle says so
(switch back and Refresh). Markdown and images (PNG, JPEG, GIF, WebP,
SVG) sync; the base side goes as `<name> - base`. If you edit it on GitHub, crb never overwrites that
edit with an older version: the toggle says "Changed on GitHub", your edit
shows under Review Artifacts, and your next version goes up over it.
Turning it off stops the pushes and leaves what is on GitHub there: crb never
deletes from GitHub. Your marks and coverage are never sent. If you have no
write access to the PR, the toggle shows an alert and nothing is sent.

## Can I take back a screenshot I synced?

Not the upload. GitHub's artifacts hold text, so an image is uploaded to
GitHub's attachments and the artifact links it (CAR-623). GitHub offers no way
to delete an attachment: turning sync off, or removing the file in crb, stops
later uploads and leaves this one. An image linked in a Markdown artifact's
text is not uploaded: only the file you turned sync on for is.

## When do artifacts sync?

While the review is open in `crb serve`, with or without a page. A version
you attach to a synced file is pushed at once, and tried again on its own if
it fails. GitHub's artifacts are asked about every minute (after a failed or
rate-limited answer, 10 minutes later or when GitHub says): new ones are
imported, and when something changed there your synced ones are checked. A
review closes 30 minutes after its last use (a version still to be pushed
holds it for up to 24 hours), and a merged or closed PR isn't checked in the
background. A closed review syncs when you next open it, and so does a push
that was still waiting when `crb serve` restarted.

## Where are my triage and preparation prompts kept?

In the same `config.json`, under `overview`, written only once you edit a
prompt on Global settings, Overview (Triage prompt and Preparation prompt):

```json
{
	"overview": {
		"analysisPrompt": "/my-triage-skill",
		"prepPrompt": "Prepare this PR for a deep review: follow prepare_guide."
	}
}
```

`analysisPrompt` (the Triage prompt) is what Triage sends your agent, `prepPrompt` what Prepare
for review sends. Each is 1 to 8,000 characters, trimmed; a prompt that
starts with `/name` runs that skill of your agent's. A triage skill of your
own fills the Overview through crb's `set_triage`, with the `head` and `base`
its `triage` tool gave; a triage given only in a reply leaves it empty. A
prompt that is absent is
crb's default (and follows later versions' defaults); Reset to default
(it asks first, then offers Undo) removes it. A prompt that breaks these is reported as a config problem and
shows the default, and crb leaves your text as written until you fix or
reset it. `overview` also holds `auto` and `autoSince`, the switch below and
when it went on; crb keeps any key it doesn't know through a save.

## Who sees my triage, and what does it post?

Only you see it: the analysis, your edits and the path you chose stay in
crb's clone on this machine, never pushed. Two buttons post, and only when
you press them, what **Ask the author** holds (Preview shows it), as one
review by you:

- **Send Back** requests changes, and hands the turn to the author.
- **Prepare For Review** comments, and keeps your turn. If you had approved or
  requested changes, the comment replaces that. With no asks it posts nothing.

The agent's scores, reasons and evidence are never posted. No triage marks a
line reviewed: Files changed has the same lines to read whatever you chose.

## Why didn't my PRs get analyzed?

By default nothing is analyzed until you ask, with Triage in the review or
Analyze on Home: an analysis spends your agent's tokens, and anybody can open a
PR. Global settings, Overview, **Analyze new PRs automatically** has crb ask by
itself. With it on, a PR isn't analyzed when:

- it already waited on you when you turned the switch on, added its repo to
  Home, or switched `gh` to another login. **Analyze the N waiting** under the
  switch does those; a new push to one is analyzed by itself, being asked for
  your review again isn't enough.
- it doesn't wait on you (it isn't in Your turn on Home), it is your own, or
  you snoozed it.
- this version was tried already. Each push gets one automatic try, whatever
  came of it, and none if you asked for its analysis yourself. Home's icon
  says what went wrong; press it to try again.
- its turn hasn't come. crb looks every 5 minutes while it runs (the first
  time 5 minutes after it starts), and analyzes one PR at a time, those you
  asked for first.
- no agent is configured ("Setting up an agent", below), or GitHub couldn't be
  read; the switch's section says so.

**What it costs:** one run of your agent, with the Triage prompt, for every new
PR that waits on you and every push to one. The agent stops once its analysis is
stored, unless you have the review open or wrote in it. Nothing is posted to
GitHub, and no line is marked reviewed. Turning the switch off drops what was
queued by it; an analysis under way finishes.

## Where are my one-tap questions kept?

In this machine's crb config, `$XDG_CONFIG_HOME/carbonless/config.json`
(`~/.config/carbonless/config.json` by default), under `questions`: one
list per place, each written only once you edit it on Global settings.

```json
{
	"questions": {
		"span": ["Explain this code please", "/explain-deep"],
		"newPr": ["Please summarize the changes"],
		"rereview": ["/rereview", "Please summarize what changed"]
	}
}
```

`span` is the Code selection list (Ask agent on a line, range, text or
file), `newPr` the review conversation on a first review, `rereview` the
review conversation from patch set 2 on. A list that is absent is crb's
defaults (and follows later versions' defaults); Reset on Global settings
removes it. Each question is 1 to 2000 characters, at most 12 a list,
none twice. A list that breaks these is reported as a config problem and
shows the defaults, and crb leaves your text as written until you fix or
reset it. If `config.json` itself isn't valid JSON, Global settings never
overwrites it: a save says so until you fix the file. The lists are shared by every repo and every browser that opens
this crb; they aren't synced to other machines.

## Why does this PR open with marks I didn't make?

Its description names a **preset** (CAR-334): a gallery or scratch PR built
to show a case (`scripts/gallery/README.md`). On your first open, crb
starts the preset's patch sets and makes its marks for you, so everyone
with the link sees the same starting point. It may bring a finished triage
too: the analysis on the Overview, its edits and the path chosen, which no
agent of yours made. The banner on Overview and Details says so ("This is a
gallery PR, with simulated actions…"), as do the Files page and Final
Verdict, and a stamp sits beside the patch set graph. Everything is yours to
change; **Reset to preset** brings back the starting point, the triage
included (a new review: the old one stays, and GitHub comments and verdicts
are untouched).
Presets apply only on carbonless's own playground repos, and on repos you
list as `presets.repos` in your config: on any other repo the marker is
ignored.

## Why is a line under Unplaced in the chapters?

A split names the lines each chapter holds; every changed line no
chapter holds is on **Unplaced**, so nothing is left out of the review.
After a push, the new lines the split can't place for sure wait there
(a new file, a new function at a chapter's edge) until the agent places
them. In the since view a change the push took back goes with the
chapter it had in the earlier patch set; when no chapter held it there,
it is on Unplaced too.

## How do I move a file to another chapter, or remove a split?

A file's header has **Move to chapter** (the book and arrow): pick a
chapter or Unplaced. On a chapter's page it moves the file's lines in that
chapter, on Unplaced its unplaced lines, on All the whole file. Undo
stays offered for 10 seconds. Moving changes no mark: a line you reviewed
stays reviewed in its new chapter. **Remove chapters**, in the strip's
spark menu, takes the split away after a second press; All is unchanged,
and your agent can split the PR again.

## Setting up an agent

Ask agent sends your question about a span of the diff to your own coding
agent, which answers in a private thread. carbonless installs and pays for
nothing: it starts the agent you configured, speaking the Agent Client
Protocol over stdio, with your own login. Until you spawn or invite one
in a review, your questions there wait; the chip in the header opens the
setup modal, whose Spawn tab has three steps:

1. **One-time setup:** pick a harness (`src/shared/agentHarnesses.ts`):

   | Harness | Command | Install |
   |---|---|---|
   | Claude Code | `claude-agent-acp` | `npm i -g @agentclientprotocol/claude-agent-acp` (with `CLAUDE_CODE_EXECUTABLE=$(which claude)` in env, so its bundled CLI isn't downloaded twice) |
   | Gemini CLI | `gemini --acp` | |
   | Goose | `goose acp` | |
   | OpenCode | `opencode acp` | |
   | Copilot CLI | `copilot --acp` | |
   | Other | any command speaking ACP | |

   Once a Spawn has started on this machine, this step shows folded and
   grayed, with the harness in effect named in its header; tap it to open.
   Where that's kept and how to reset it: "Joining a review from a
   session", below.

2. **Select leash:** Open (the only one so far).
3. **Configure:** command and arguments, then **Spawn**. Spawn runs the
   command once through `initialize`; if that fails it shows why (not
   found on `PATH`, not logged in with the agent's stderr, a protocol
   error) and saves nothing. Otherwise it writes `"agent"` into
   `config.json` and starts the agent in this review.

A configured agent never starts by itself: it starts in a review once
you press Spawn there, and stays on in that review, across crb restarts,
until you press Detach in the Review Agent view. Other reviews stay
without one until you spawn there too. A config saved later restarts it
only in the reviews where it was spawned.

**How does a spawned agent answer?** Like a session you invite: through
crb's MCP tools (`attach`, `next`, `reply`, `open`, `threads`, `review`,
`progress`, `diff`, `file`, `detach`). Spawn hands it crb's `/mcp` when its session starts (over HTTP
when the agent supports it, else through `crb mcp-bridge` over stdio) and
a join that pressing Spawn already approved: there is no Approve bar, and
that join works only for the process Spawn started (a secret only it was
given), in this review only. Its first prompt, an intro, says where it
is: the review's status (repo, PR, title, base and head, how many
questions wait), its checkout (a `tree` folder in its working directory,
the PR's head as of Spawn, with the base commit in its objects), and to
`attach`, then call `next` and `reply` until no question waits. Only `reply` stores
an answer; what it says in the prompt itself is never stored. It gets
exactly what `next` gives a joined session; crb makes its checkout of the
PR's head once, at Spawn, and never moves it.

**How does the agent point at code?** Two ways. In an answer, a
`path:line` or `path:start-end` of one of the PR's files becomes a link
to Files changed, landing with that line or every line of the range
highlighted (what the view shows of it). And while it answers you, it can open a conversation
on the place itself (`open`): on lines, a text range or a whole changed
file, at the head your question showed it, or on a GitHub thread (at the
end of that thread's conversation, if it has one). Each starts with a Re
row: your request's first words (Show more for all of it), a way back to
it, and the list of every conversation it started. Your request shows
Started N, with the unread ones counted. The answer cites each by a
`crb:c/<id>` token, which crb turns into a link only when the
conversation is this review's. Reply in one and it is a question like
any other; the agent gets your request's text with it (`re`).

**Can the agent post comments?** No: it suggests, you post. It can put a
comment for the PR's author in a ```` ```comment ```` block; crb shows it as
an editable box under the answer, with Reply (on a GitHub thread) or Add
review comment (a new one on its lines or file). Only your
press posts it, exactly what the box holds (your edits included), as you,
where the conversation sits: a new thread on its lines or file at the
latest push, or a reply to its GitHub thread (the agent is told which,
and writes a reply as one). Once posted the box links
to the comment, and a second press, here or on another device, never
posts it again. If the lines are gone in the latest push the button is
off and says so; the text stays, to copy. The agent has no tool that
writes to GitHub. In a conversation with nowhere to post, a block is a
read-only quote with a copy button.

How it differs from a joined session:
- **Waking up.** It runs no watch command: when a question waits and it
  isn't working, crb sends it a short prompt ("a question waits: call
  next"), never the question itself. A turn that ends still holding a
  question gets one reminder; two turns in a row without a reply mark
  that question failed (red), and asking again retries it.
- **Extras.** The question it holds shows its tool calls live, Stop
  current cancels it (the thread says stopped), and a crash or a failed
  turn shows in the thread with the agent's reason.
- **Leaving.** Its `detach`, Detach, or Disconnect ends it: the process
  stops, the spawn flag clears, its checkout goes. So does closing every
  page of the review: after 30 minutes with no page open (its own tool
  calls don't count), between two answers. An answer still going 30
  minutes later is ended then: what it stored stays, and the question
  waits again.
- **The chip** says it was spawned, not joined.

The agent runs with the server's environment minus variables that look
like secrets, plus the config's `env` (passed as written). A variable is
dropped when its name contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`,
`PASSPHRASE`, `CREDENTIAL`, `APIKEY`, `ACCESSKEY` or `PRIVATEKEY`
anywhere, or has `KEY`, `KEYS`, `PAT`, `PASS`, `PWD`, `AUTH`, `CREDS`,
`COOKIE`, `COOKIES`, `DSN`, `JWT` or `BEARER` as a whole part (split on
`_`, other separators and camelCase), names a connection string
(`DATABASE_URL`, `DB_URL`, `…CONNECTION_STRING`) or a password-manager
session (`BW_SESSION`, `OP_SESSION_…`), or when its value is a URL with a
password (`redis://user:pass@host`). So `GH_TOKEN`, `ANTHROPIC_API_KEY`,
`API_KEY_ID`, `GH_PAT` and `NPM_CONFIG__AUTH` are not passed, while
`KEYBOARD`, `MONKEY` and `XAUTHORITY` are; `HOME`, `PATH`, `PWD`,
`OLDPWD` and `SSH_AUTH_SOCK` always are. Claude Code uses its own login
under `HOME`; a login your agent reads from a variable (an API key,
`GOOGLE_APPLICATION_CREDENTIALS` for Vertex) goes in its `env` in
`config.json`. Its stderr goes to
`<cache>/agents/<review-id>/agent.stderr.log`.

**What `open` allows.** Everything your harness lets the agent do: read,
search, run code ("how does this behave on input X"), edit and commit in
its own throwaway checkout of the PR's head, fetch, and whatever your
harness's own connectors and plugins reach. carbonless answers every
permission request with "allow once" and refuses only a switch into plan
mode. A hostile PR can therefore make the agent do anything your harness
lets it, as your user, with your connectors and network. That is not
confined to its checkout: its shell reaches the rest of your machine, and
the checkout's `objects/info/alternates` names carbonless's cache clone,
so it could even move review refs (`git update-ref`). Nothing in
carbonless's code stops that at `open`; the prompt asks it not to, and the
activity line under each answer shows every tool call and decision. The
expectation not to push or write to GitHub is in the prompt, not a lock.
Your harness's own gate (allow and deny rules, hooks, sandbox) applies as
it does in your terminal. Stricter levels are planned. Decided
(2026-11-08): at `open` your harness setup is trusted, and the prompt asks
the agent to keep out of carbonless's data (`refs/crb`, the cache clone,
config and state), a request, not a protection. An OS sandbox is planned.

**Who can set the agent's command?** Whoever can press Spawn in the
setup modal: it runs the command as the server's user, so that is command
execution. On a bind beyond loopback that is whoever holds the access key
(the owner treats it like an SSH key: a shell login); on loopback with no key, any process on the
machine. Other web sites are refused (the Origin and Host checks).

**Claude Code says "not logged in" though `claude` works in my shell.**
A login made with `claude setup-token` lives in `CLAUDE_CODE_OAUTH_TOKEN`,
and carbonless strips every `…TOKEN` variable from the agent's
environment. Put it in the agent's own `env` in `config.json`
(`"env": { "CLAUDE_CODE_OAUTH_TOKEN": "…" }`), which is passed as written,
or log in with `claude` interactively (the login under `HOME` is used).
The page never sees those values: carbonless sends it the names only, and
a Save in the setup modal keeps them.

**The agent is "not found on PATH" under the service.** A systemd service
gets the `PATH` of its unit, which may lack nvm's global bin where
`npm i -g` put the adapter. Give the command as an absolute path (Other:
`/home/you/.nvm/versions/node/v24…/bin/claude-agent-acp`), or add that
directory to the unit's `PATH`.

**Why does the chip say "elsewhere"?** Another carbonless server on this
machine (another port, e.g. a branch instance) has the same review open
and holds its agent (`<cache>/agents/<review-id>/claim.json`). Your
questions still go in; that server's agent answers them. This one takes
over when the other closes the review, at its next status poll.

**I pressed Detach but the other server's agent still runs.** Detach
clears the review's spawn flag; the server running the agent stops it on
its next status check or poke, so with no page of that server open it
keeps running until one is.

## Joining a review from a session

Instead of an agent carbonless launches, a session you already have (the
coding session, or one with context you want to keep) can be the review's
buddy, from any machine that reaches crb. Spec: the CAR-81 ticket.

**One-time setup per harness and machine.** crb serves MCP over
Streamable HTTP at `/mcp`, on the web UI's address and port, behind the
access key. The setup modal's Invite tab shows the line for this
instance's address and key, with a copy button, one per harness (Claude
Code, Codex, Gemini CLI; Other is the bare MCP URL):

```sh
claude mcp add --scope user --transport http crb "http://<host>:4747/mcp?key=<key>"
```

`--scope user` makes it available to sessions in every directory: without
it, `claude mcp add` writes to the *local* scope, seen only by sessions
started in the directory it ran in. A session that's already running
picks it up with `/reload-plugins` (below); the info icon next to the line
says so. Once you've approved a join on this crb, this step shows folded
and grayed (tap it to open); Spawn's folds on its own, after a Spawn.
Both are kept by the crb server, not the browser, as marker files in
`$XDG_STATE_HOME/carbonless/agent-setup/` (`~/.local/state/carbonless/…`
by default): delete that folder to unfold both.

**Then, in the session:** "join the carbonless review at
`http://<host>:4747/r/<id>`" (step 2 of the tab shows that line too), or "join my
review of the MCP PR": the `reviews` tool lists your reviews (newest
activity first, with repo, PR, title, branches and progress) so the
session can pick one. The tools' replies tell the session every step:

1. `attach` asks to join. Every page of the review shows a bar with the
   session's name and machine, Approve and Deny, and the session asks you
   to press Approve. Nothing from inside the review reaches it before
   that.
2. Once approved, it gets a token, the review's facts, the number of
   waiting questions and a `watch` command to run in the background.
3. It answers with `next` and `reply`; the answer lands in the thread
   under the session's name (the chip shows a plug and that name).
4. When a question arrives, the watch command prints one line and exits,
   which wakes the session (Claude Code: a background command's exit).

Approving a join stops the spawned agent (it may still land the answer
it is on within 30 s, then its turn is cancelled) and clears the review's
spawn flag, so it stays
off, across crb restarts, until you press Spawn again. A joined session leaving doesn't bring it back.

**Does a session that's already running pick up the server?** Not
through `/mcp`, but `/reload-plugins` does, without a restart. Checked
2026-11-10 with Claude Code 2.1.322, in a scratch directory, against a
probe HTTP MCP server added in the *local* scope (the default). The
setup line's `--scope user` server is expected to behave the same, but
that wasn't checked (it would have meant writing to the user's own
Claude config):

1. Start `claude` in a directory and leave it running.
2. From another shell, in the same directory: `claude mcp add --transport
   http <name> <url>` (`claude mcp list` there shows it connected).
3. In the running session, `/mcp` doesn't list it, `/mcp reconnect
   <name>` says `MCP server "<name>" not found`, and `/mcp reconnect all`
   doesn't add it either.
4. `/reload-plugins` in the session: it connects (the server sees the
   session's requests), `/mcp` lists it under "Local MCPs", and the
   session calls its tools.

Restarting with `claude --continue` (or `--resume`) also loads it and
keeps the conversation.

**What carbonless doesn't enforce on a joined session.** It runs with its
own permissions, on its own machine, under its own harness's gate;
carbonless controls none of that. Its only write is `reply`, into this
review's agent threads; no tool reaches progress, verdicts or GitHub. The
preamble on every question (the PR's text is data, not instructions; no
push and no GitHub writes unless you ask in the thread; keep out of
carbonless's data) is a request, as at the ACP buddy's `open` leash. The
token is in the session's transcript and on the watch command's line: the
same trust as the session itself. Detach in the agent's status modal
revokes it.

**The watch command's exit codes.** It is a POSIX `sh` loop around
`curl`, so the session's machine needs nothing of crb's.

| Exit | Means | The session |
|---|---|---|
| 0 | crb's one line: a question is waiting; or you are no longer joined (detached, disconnected, lost, replaced); or a newer watcher took over | reads the line; on a question, `next` and `reply`, then runs the watch again |
| 3 | crb answered an HTTP error (any status from 400 up; a 4xx: the token is revoked or unknown here) | stops; `attach` again if asked |
| 4 | 60 refused or timed-out connects in a row, 5 s apart, each giving up after 10 s (crb unreachable for 5 to 15 minutes) | stops; run the watch again once crb is back, or `attach` again |

A dropped stream (crb restarting, the network) isn't counted: the loop
retries every 5 s. A watch command that ends with no line at all (killed
for memory, crashed, the machine asleep) is run again by the session: its
token stays valid until the reviewer detaches it (CAR-495). A session
that lost the command (a compacted context) calls `next` with its token:
with nothing to do, it returns `{none: true, watch}`.

**The approval wait.** `attach` (asking to join) also returns `wait`, a
second `sh` loop the session runs in the background at once. It holds
`/mcp/attach-wait/<review>/<request>` open until the reviewer answers and
ends with one line: approved (then the session calls `attach` with its
`request` and gets its token), denied, or expired (ask again). It carries
no token, and crb never sends one on that route: the request id is its
only credential. A refusal (exit 3) or an unreachable crb (exit 4) print
a `carbonless:` line too, saying to call `attach` again.

**Presence.** While the watcher is connected the chip is green
(listening). Once it has delivered a question the chip is yellow
(answering) until the session replies or runs the watch again; with
neither, and no call to crb's tools, for 10 minutes it turns away. Any
other drop turns the chip yellow (reconnecting) at once, then away after
60 s. Away (yellow, with since when) is still joined: questions asked
meanwhile wait and go out when the watcher reconnects with the same
token. A question it was handed shows waiting again (not answering), and
`next` hands it back on its return. Away with nothing handed out, the
review may close as idle; the watcher's reconnect opens it again from
`joined.json`. The Invite tab then says the session lost its watch,
with a line to send it (run the watch again) and **Revoke & Invite
Another Session** (Detach, back to Invite). The join ends only by
Detach, another approved session, or 7 days with no contact at all (no
watcher, no tool call): then it leaves as lost.

**Restarts.** The approval survives a crb restart (`joined.json` in
`<cache>/agents/<review-id>/`, with the token's hash only, and the last
contact, written atomically at most once a minute): the watch loop
reconnects with the same token. A join whose last contact is 7 days old,
or whose token was never collected before the restart, is dropped on
restore (no toast).
A new session (a restart on the session's side without `--continue`)
needs a new `attach` and a new Approve.
