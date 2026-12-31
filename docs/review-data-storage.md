# Review data storage

How carbonless stores review data in git. This is a living document: keep it
up to date whenever the storage changes. First written 2026-10-22 as a design
spec; parts marked *Builder's call* or listed under open questions are not
settled yet.

## Why

Review state (which clusters are reviewed or crossed off, and later AI groupings
and the reviewer's corrections) should live in git, not in loose JSON files:

- It travels with the repo and can be shared through the remote.
- Every change is kept as an event, so there is a full audit trail. This is also
  how corrections stay as data (CLAUDE.md principle 1).
- Its identity survives rebases and force-pushes of the PR branch.

This replaces the JSON-file storage first proposed in
the PR review parity spec (Linear, M2 project documents). The cluster concept, cluster identity,
cluster states and the coverage invariant from that spec are used here as
defined there.

The general principles behind this design, with their reasoning, are in
`docs/gitdb-design-principles.md`. The numbers in brackets below, like
"(GitDB 19)", point to them.

**Re-review after new pushes** (design: the
document "Re-review after new pushes: design" on Linear CAR-5) adds to this format
the events, refs and folding that let a reviewer move to a new push and keep
every mark it can carry: `carried` and `thread-placed` events, the `-base` pin
ref, per-patch-set folding. The engine that computes carries and the UI
that moves the reviewer are its own PRs; the storage below is ready for them.

## Constraints

- **No effect on regular git workflows.** status, log, switch, commit, fetch and
  clone must not slow down as reviews accumulate. Only operations that walk every
  ref (`git log --all`, `gitk --all`, server-side gc) may be affected.
- **Reasonable storage.** Target: about 50 KiB or less per typical review after
  `git gc`, measured on what's pushed to the remote. Unsquashed local commits
  may be larger for a while.
- **Each review is isolated.** Reading or writing a review costs time in
  proportion to that review's own size, never to the number of reviews.
- **Coverage invariant holds** (principle 2). Stored data can only mark a cluster
  done when it matches a cluster computed from the current git diff. A corrupt,
  missing or invented event can only make coverage look incomplete. A
  reviewer's coverage comes only from their own progress ref, so nothing another
  person pushes can make it look more complete.
- **AI never writes review state.** Only the reviewer (`by: "human"`) writes
  cluster states. The deterministic engine (`by: "auto"`) writes only
  `carried` events, and the fold trusts an entry of one only when the state
  it carries is a human state in the source patch set (see "Reading").
  Enforced on write and on read, and covered by tests.

## Concepts

**Review.** One review of one change under review. Each review has a generated
ID (a lowercase ULID) and a **source**: what it reviews, and how it's found
again. Its identity is stable across rebases and force-pushes because the
source's key is, while the commits change.

**Review source.** For now the only source is `github-pr`: a GitHub pull request,
keyed by `<owner>/<repo>#<number>` (owner and repo lowercased, since GitHub
treats them case-insensitively). PR numbers are never reused, so the key stays
valid after the branch is renamed, deleted or force-pushed. Other sources are
planned (for example ad hoc reviews of a local branch or commit range, without
going through `gh`). Each source defines its own key, and nothing outside the
source assumes a review is a PR. The source and its fields are stored in the
review's metadata.

**Snapshot.** One state of the PR: a `(merge base, head)` pair and its
three-dot diff. Any head the tool sees for the review's branch is one: every
push, including force-pushed rebases and merges. Identified by a hash of the
pair, the **snapshot id**, which code and routes still call `revision`
(`Snapshot.revision`, `cluster-state.patchset`). Snapshots are not recorded
as events: they come and go with the branch, and the current one is always
derivable from git.

**Patch set.** A snapshot that is a landmark in one reviewer's history: one
they actually reviewed against. Patch sets are per reviewer and recorded in
that reviewer's progress ref. A snapshot becomes a patch set automatically on
the reviewer's first lasting action against it (marking or crossing off a
cluster; the re-review design adds opening a thread and giving a verdict). A
patch set stays tied to the snapshot it was started on. It never moves to a
later push: acting on a new push starts a new patch set, which records which
one it follows (`since`) and how the two relate (`shape`). Only the latest
patch set takes writes; earlier ones are read-only, and open exactly as
reviewed (their snapshots are pinned, see "Ref layout").
Patch sets are numbered per reviewer in the order they were started ("PS2"); the
number is a display label, the snapshot id is the identity, so two patch sets
never share a snapshot. The name comes from Gerrit, with two differences: a
Gerrit patch set is a single commit and every upload creates one, while ours
is a range that can span many commits and only snapshots the reviewer acted
on become one.

**Event.** One JSON object recording one action. Events are append-only and
never edited. Undoing something is a new event.

**Reviewer.** Identified by a slug: lowercase `[a-z0-9-]`, at most 64 characters,
derived from the GitHub login. Never an email address: ref names are visible to
anyone who can read the refs.

## Ref layout

```
refs/crb/reviews/<review-id>/meta                            shared review metadata
refs/crb/reviews/<review-id>/reviewers/<reviewer>/progress        one per reviewer
refs/crb/reviews/<review-id>/reviewers/<reviewer>/patchsets/<n>   head of patch set n
refs/crb/reviews/<review-id>/reviewers/<reviewer>/patchsets/<n>-base   merge base of patch set n
refs/crb/reviews/<review-id>/reviewers/<reviewer>/agent/threads   the reviewer's private agent threads
refs/crb/reviews/<review-id>/reviewers/<reviewer>/glossary        the reviewer's private glossary
refs/crb/reviews/<review-id>/reviewers/<reviewer>/chapters        the reviewer's private split into chapters
refs/crb/reviews/<review-id>/reviewers/<reviewer>/triage          the reviewer's private triage (analyses, edits, the path chosen)
refs/crb/reviews/<review-id>/reviewers/<reviewer>/artifacts       files attached to the review (commits carry a tree of blobs)
refs/crb/reviews/<review-id>/reviewers/<reviewer>/artifact-pins/<commit>   PR commit an artifact is attached to
refs/crb/lookup/<source>/<key-hash>                               lookup: source key → review id
refs/crb/inbox/<reviewer>                                         one per reviewer per repo: Home's annotations
```

Glossary books (CAR-377) live outside every clone, in the user's private
`$XDG_STATE_HOME/carbonless/books.git`: `refs/crb/books/<book-id>`, one per
book ("Books").

- **meta** holds review-level events: created, closed (parsed, not written:
  GitHub's state is the truth), compacted. Anyone may
  append. Merging two copies is a plain union.
- **patchsets/<n>** points at the head commit of the reviewer's patch set `n`,
  and **patchsets/<n>-base** at its merge base. An OID stored in an event
  doesn't keep the commit alive. After a force-push nothing else references
  the old head, so `git gc` could delete it, and the reviewer's snapshot (see
  "After a push") would be lost; a base branch that is rewritten does the
  same to the merge base. One ref each keeps them reachable, locally and on
  the remote, so any patch set opens exactly as reviewed. Both are created in
  the transaction that starts the patch set, with "must not exist yet" as
  their old value, so two tabs starting the same number can't both succeed
  (`ReviewService.ensurePatchset`). A reader treats a missing `-base` ref (a
  patch set started before it existed) as unpinned and falls back to the
  merge base OID recorded in `patchset-started`, which is almost always still
  reachable. Patch sets are few per reviewer (a review with 3 reviewers and 5
  patch sets each has 30 pin refs), so these refs add little (GitDB 4, 14).
- **progress** holds one reviewer's patch sets and cluster states. Only that
  reviewer writes it, so two people can never produce conflicting writes. This
  is a convention, not enforced: anyone with push access can write any ref
  (signing commits was considered and judged not worth the complexity). Progress
  is private to each reviewer: a reviewer only ever reads their own. Other
  reviewers' progress refs are used only to show that someone else has started
  (on the PR overview), by checking that the refs exist, without fetching them.
- **lookup/** finds the review for a source key without reading every review's
  metadata (which would grow with the number of reviews). It points at a blob
  containing the review ID. `<source>` is the source name (`github-pr`) and
  `<key-hash>` is a hex hash of the source's key (for `github-pr`,
  `<owner>/<repo>#<number>`, lowercased), so no name can cause ref name
  conflicts, invalid ref names or case collisions. The hidden dev mode
  `--as-of <cutoff>` uses the key `<owner>/<repo>#<number>@<cutoff>` (cutoff
  in canonical UTC ISO, e.g. `2026-09-15T11:35:52Z`), so a view of the PR as
  of a past moment gets a review of its own (its `review-created` event
  carries `details.asOf`) and never touches the PR's real one. Likewise
  `crb --head <sha|reviewed>`, which pins the snapshot's head on one commit
  of the PR, uses the key `<owner>/<repo>#<number>^<head>` (the full head
  OID; `^` never occurs in a cutoff, `@` never in an OID), with
  `details.head` in its `review-created` event. It needs its own review
  because the PR's review, once started, is pinned on its own patch set's
  head; a pinned view always gets its own, even on the PR's current head.
  Its refs are those of any other small review. A `github-pr` lookup ref is kept after the PR
  closes, since PR numbers aren't reused (reviewer's decision, 2026-10-23:
  look up by PR number for now).
- All refs live in carbonless's private bare clone (see the parity spec), never
  in the reviewer's working copies.
- **One repository.** All of a review's refs live in the PR's own repository,
  so any update to them can be one atomic transaction (GitDB 2). Nothing is
  split into a second repository.
- **No PR head refs.** `refs/crb/` is the tool's only namespace. PR heads are
  fetched when needed (`git fetch <remote> refs/pull/<n>/head`) and used by OID,
  without keeping a local ref. This replaces the parity spec's
  `refs/carbonless/pr/<n>/head`. The private clone sets `gc.auto=0`, so the
  `gc --auto` a fetch may trigger never prunes an unreferenced head, and the
  fetch is redone on every open anyway. crb packs the clone itself instead,
  without ever pruning: "Clone maintenance" below.
  Every fetch from origin negotiates with the project's branches
  (`--negotiation-tip=refs/heads/*`, `refs/remotes/*`) and the PR's own
  history: the head this process fetched for it last, and its review's
  `patchsets/*` pins (one review's few refs, never `refs/crb/*` as a whole).
  crb's other commits, which GitHub never has, are not sent as haves, so a
  fetch costs the same however many reviews the clone holds, and a small
  push to a fork's PR fetches the push, not the PR again (CAR-416,
  `openFetch.test.ts`; before, a fetch sent one have per review ref: 26
  with 25 refs, 101 with 100). A fetch of commits by OID (a force-push's
  dropped commits) negotiates with the PR heads fetched lately and the
  patch sets of the reviews opened lately in that clone (16 of each).

Ref name limits with the default loose-file ref storage (tested on Linux): about
250 bytes per path component (git adds `.lock` to the filename while writing),
the full path must fit the OS path limit (about 4096 bytes on Linux, 260 on
Windows without `core.longpaths`), and `Alice` and `alice` collide on
case-insensitive filesystems. The layout above stays far inside these limits.

### Clone maintenance

With `gc.auto=0`, nothing in git ever packs the clone: every fetch adds a
pack, every crb write and small fetch adds loose objects, and every git in the
repo (diff, log, cat-file, merge-base) looks objects up through all of them.
Measured on synthetic clones (CAR-325 audit): ~16k loose objects made
`rev-list --objects` 4x slower than the same objects packed, and 25 → 100
packs cost 1.5x. It is the one way reviews slow down other reviews of the
same repo. So `crb serve` maintains its clones (`src/server/maintenance.ts`):

- **What runs.** `git -c pack.threads=1 repack --geometric=2 -d --quiet
  --no-write-bitmap-index`, then `git commit-graph write --reachable --split`.
  The geometric repack packs every loose object, reachable or not, and rolls
  the small packs into one so each pack is at least twice the next; `-d`
  deletes only the packs and loose objects it has just copied. A clone
  grown by 8 or 32 fetches and crb writes ends with 0 loose objects and at
  most 3 packs (`maintenance.test.ts`). git before 2.32 has no geometric
  repack: there it runs `git maintenance run --task=loose-objects
  --task=incremental-repack`, which packs loose objects too and rolls small
  packs up only once they reach git's batch size.
- **Why it never prunes.** PR heads (and their bases as of a cutoff) are read
  by commit ID with no ref; a review's snapshot must stay readable whatever
  became unreachable. So no `gc`, no `prune`, no `repack -a`/`-A`, no cruft
  expiry: an unreachable object is kept, in a pack, for as long as the clone
  lives. The guard tests fetch commits by ID with no ref, write loose
  objects nothing refers to, and rewrite a review's ref as compaction does
  (its old commits unreachable, packed in a pack the run rolls up, or
  loose), and check every one of them after a run; `repack -a -d` fails
  them.
  Compaction (below) makes old review commits unreachable; dropping them
  needs a prune policy that knows which heads crb still reads, which is not
  built. So a clone only grows (packed, it grows slowly). A future prune
  must rewrite the commit-graph in the same step, as `git gc` does: the
  `--split` layers keep the pruned commits, and git trusts a graph entry
  without checking the object is there (`GIT_COMMIT_GRAPH_PARANOIA` is off
  by default), so a pruned PR head would read as present and never be
  fetched again by commit ID.
- **When.** At most once a day per clone (the time of the last run, failed
  or not, is the clone's `crb.maintainedAt` config, read through `git
  config`), in a background pass 10 minutes after `crb serve` starts and
  then hourly, one clone at a time, off every request's path. A clone is
  skipped while busy: when this crb used its repo lock within the last 5
  minutes, or anyone holds the lock now (it never waits for it). The run
  holds the repo lock itself, so no open or fetch, of this crb or another,
  runs beside it.
- **It gives way.** An open or fetch of this crb that starts waiting for
  the lock kills the git under way and gets the lock at once (it waits only
  for that git to exit); `crb serve` stopping (Ctrl-C, systemd, an update's
  restart) does the same. A run that gave way isn't recorded, so a later
  pass tries again. Killing it at any point is safe: git renames a new pack
  into place before it deletes anything. A killed `pack-objects` can leave a
  `tmp_pack_*` file in `objects/pack`, which only `git gc`/`prune` would
  remove and crb doesn't run (`git count-objects -v` shows it as garbage).
  Its gits run in their own process group (a kill reaches `pack-objects`
  too), at the lowest CPU priority, with a 30-minute backstop against a
  hung git. Another crb process on the same cache can't make it give way:
  it waits for the run, like behind another open's fetch.
- **Disk.** A roll-up writes the new pack before deleting the old ones; a
  run is skipped (and logged) while free space is under twice the clone's
  pack and loose size.
- **Measured** on copies of the largest real clones (on tmpfs, nice 19, load
  9-15 on 8 cores, git 2.53): a 380 MB clone (2 packs, 15 loose) took
  0.04 s and changed nothing worth noting; a 290 MB clone with 29 packs and
  1,903 loose objects became 2 packs and 0 loose in 0.7 s (CPU 0.65 s,
  37 MB RSS), 11 MB smaller, `rev-list --objects --all` 0.28 → 0.20 s CPU.
  The worst case, a roll-up that takes in the main pack too (forced with
  `--geometric=1000`), took 1.9 s and 357 MB RSS and peaked at the pack's
  size again on disk (278 → 552 MB, then 276 MB).
- **Not under the test harness** (`$CRB_TEST_HOOKS`): its gits would be a
  test's leftovers.
- **Readers beside it.** Reads don't take the repo lock. The clone's
  long-running `cat-file --batch` (`catFile.ts`) is paused for the run: its
  reads out are answered, it closes and exits before the repack starts, and
  reads meanwhile, objects and refs (`readRef`) alike, each run a `cat-file`
  of their own (it starts again after).
  Other short gits (a diff) may still run beside the repack; git re-reads
  its pack list when an object isn't where it looked, as it does beside any
  `gc`. On Windows a pack such a reader holds open can't be deleted yet: it
  stays as a redundant pack and the next run rolls it up.
- **Seen in** the server log (`maintenance owner/repo.git: N loose, P packs →
  0 loose, Q packs (ms)`) and a `crb: maintenance` span with `git
  count-objects -v` before and after.
- **Refs are not packed yet.** `pack-refs` would make a ref scan flat in the
  number of crb refs (2k/8k/32k loose ref files: `for-each-ref` 38/92/237 ms,
  packed ~15 ms). Since CAR-326 every ref read goes through git's CLI, so
  packing is now safe for crb's readers; adding `pack-refs` to this run
  (and measuring it) is a follow-up.

## Commit format

Each ref points at a linear chain of commits. Each commit holds one event, or
several after a squash:

```
tree      <empty tree>          shared by every crb commit, costs nothing
parent    <previous tip>        none for the first commit
author    daniel <daniel@crb>   the reviewer's slug, never their real email
committer crb <crb@crb>         fixed tool identity
message   crb: started PS1, reviewed 2 clusters in src/server/diff.ts

          {"v":1,"id":"01jb…","type":"patchset-started",…}
          {"v":1,"id":"01jb…","type":"cluster-state",…}
          {"v":1,"id":"01jb…","type":"cluster-state",…}
```

- The tree is always the empty tree. Get its OID with
  `git hash-object -t tree /dev/null` instead of hard-coding it, so SHA-256
  repos work.
- **Identity is set explicitly** on every commit: author `<slug> <slug@crb>`,
  committer `crb <crb@crb>`. Otherwise `git commit-tree` takes the identity
  from the local git config and would push the reviewer's real email with
  every commit (GitDB 19). Set it through `GIT_AUTHOR_*` and `GIT_COMMITTER_*`
  environment variables, never by changing git config.
- **The first line is a short human summary** of the events (`crb: reviewed 2
  clusters in src/server/diff.ts`), so `git log` on a crb ref is readable
  without tooling (GitDB 7). It's informational only: readers use only the
  JSON lines. *(Builder's call on the wording.)*
- After a blank line, the message body has one JSON event per line.
- History is linear: there are no merge commits (see "Squash before push").
- No state is stored in the tree. State is rebuilt by replaying events (see
  "Reading"). Snapshot trees were measured at 3–9 times the size (see
  "Measurements").

## Events

Every event has:

| Field | Meaning |
|---|---|
| `v` | Format version, starting at 1 |
| `id` | Lowercase ULID, unique per event |
| `type` | Event type |
| `ts` | Time the action happened (ms since epoch) |
| `by` | `human`, `ai`, or `auto` for the deterministic re-review engine |
| `actor` | Reviewer slug |
| `details` | Optional. A type-specific object for extra information about the event |

Readers skip event types and versions they don't know, and ignore keys in
`details` they don't recognize, so the format can be extended without breaking
older versions. `details` is informational only: nothing in it can affect
folding or coverage, so the write rules below and the coverage invariant don't
depend on it.

A PR preset's writes (CAR-334) carry `details.preset: "<case>@<preset
commit, 7 hex>"` on every event (its `patchset-started`, `marks-carried`,
`line-marks` and `since-lines-state`), and a patch set start and its
carries also `details.presetPatchsets` (the preset's count); the banner's
facts are read from them (`src/server/preset/status.ts`). A Reset to
preset's `review-created` carries `details.resetFrom` (the review it
replaced) and `details.preset`.

Initial event types:

| Ref | Type | Payload |
|---|---|---|
| meta | `review-created` | source name and key; for `github-pr`: owner, repo, PR number and URL, base branch, head branch and head repository |
| meta | `review-closed` | `merged` or `closed`, merge commit if any |
| any event ref | `compacted` | `from` (the old tip), `commits` (how many it replaced); `by: "auto"`; see "Compaction" |
| progress | `patchset-started` | patch set number, snapshot id (`revision`), merge base, head; optional, from re-review on: `since` (the patch set it follows, a smaller number), `shape` (`S1`, `S3`, `S4a`, `S4b`, `S4c`, `S5`, `S6`, `S7`), `baseBranch` (GitHub's base branch name then), `interdiff` (`available` or `unavailable`) |
| progress | `line-marks` | snapshot id (`patchset`), `files`: a list of `{ path, marks }`, each mark `{ state, old?, new?, reason? }`: these lines of the file (real numbers; `old` the patch set's merge base, `new` its head; old-side line 0 the file-level change) take `state` (`reviewed`, `crossed-off`, or `unreviewed`), in order; see "Line marks" (CAR-373) |
| progress | `marks-carried` | `from` and `to` (patch set numbers, `from < to`), `files`: a list of `{ path, fromPath?, rule, state, check, old?, fromOld?, new?, fromNew? }`, each side's lines in `to` taking `state` (`reviewed` or `crossed-off`) from as many lines in `from`, paired in order; `rule` `exact`, `rename` or `lines`; `check` a 16-hex hash of the source lines' text; the `from*` fields written only when they differ; see "Line marks" |
| progress | `cluster-layout` | snapshot id (`patchset`), file `path`, `cuts`: a list of `{ o, n, by }` (a two-sided cut in a run: `o` the first removed line after it by its base line, `n` the first added line after it by its head line, `null` for a side with none after it), `joins`: a list of `{ after: row, before: row, by }` (a row is `["n" \| "o", line]`: an added line by its head line, a removed one by its base line; `by` `"h"` or an agent's name), or both `null` to reset the file to the default layout; `by: "human"` or `"ai"` (with `agent`), whoever made this edit; the whole layout of that file, the latest wins; see "Cluster layouts" (CAR-240) |
| progress | `layout-carried` | `from` and `to` (patch set numbers, `from < to`), `files`: a list of `{ path, cuts, joins }`, each file's layout as carried (already filtered, authors kept); `by: "auto"`, in the `patchset-started` commit; see "Cluster layouts" |
| progress | `cluster-state` | **read only since CAR-373**, but for the one reset in "Line marks": snapshot id (`patchset`), cluster identity hash, file path, state (`unreviewed`, `reviewed`, `crossed-off`), optional reason for crossed off |
| progress | `carried` | **read only since CAR-373**: `from` and `to` (patch set numbers, `from < to`), `rule` (`exact` or `rename`), `states`: a list of `{ key, fromKey, state }`, one per cluster carried under that rule, `state` being `reviewed` or `crossed-off`; `fromKey` is written only when it differs from `key` (absent means equal: the reader fills it in) |
| progress | `lines-carried` | **read only since CAR-373**: `from` and `to` (patch set numbers, `from < to`), `states`: a list of `{ key, fromKey, state, lines, fromLines }`, `lines` of cluster `key` in `to` taking `state` (`reviewed` or `crossed-off`) from as many `fromLines` of cluster `fromKey` in `from`; see "Line carries" |
| progress | `lines-state` | **read only since CAR-373**: snapshot id (`patchset`), cluster identity hash, file path, `state` (`reviewed` or `crossed-off`), `lines`: line ranges of the cluster (see "Marks on part of a cluster") |
| progress | `split-carried` | **read only since CAR-373**: snapshot id (`patchset`), `states`: a list of `{ key, fromKey, state, from?, lines? }`, one per piece of a hunk cut at its whitespace-only runs (or two, one per state), `fromKey` the whole hunk's key before, `state` `reviewed` or `crossed-off`, `from` the hunk's line ranges it takes (for a hunk marked by lines), `lines` the piece's (only for part of it, as many as `from`); see "Split carries" |
| progress | `since-lines-state` | snapshot id (`patchset`), `since` (an earlier patch set's number), file `path`, `reviewed` and `crossed`: each `{ old, new }` line ranges on the since view's sides (old-side line 0: the file-level change); the whole set for that (since, path) |
| progress | `thread-placed` | **read only since CAR-139** (never written again; read as a move, see "Thread moves"): `thread` (the thread's id), `patchset` (number), `anchor` (`path`, `startSide`, `startLine`, `side`, `line`), `engine` (the tracer's version, a positive integer) |

`marks-carried` holds every carry from one patch set in one event (the
old `carried` one per rule), written by the engine only, once, in the same
commit as the `patchset-started` it carries into. A
`thread-placed` was the reviewer's own placement of a thread in a patch set,
overriding the engine's; computed placements are never stored. Since
CAR-139 nothing writes it: a placement by hand is a `thread-moved` in the
reviewer's agent threads ref (see "Thread moves"), and the old events in
progress refs are read as moves, never migrated.

Later features (AI groupings, the reviewer's corrections to them) add their
own types.

Write rules, enforced in code (`validateForWrite`, `parseEvent`) and tested;
a reader drops what breaks them:

- `line-marks` must have `by: "human"`; its ranges must parse
  (`0 <= start < end`; new-side lines from 1; old-side line 0 only as
  `[0, 1]` alone, never merged into a run of lines), each entry has a
  side, a reason only on `crossed-off`; at most 2,000 files, 4,000 marks
  a file and 200,000 ranges an event (writers split by files, marks,
  ranges and bytes, `packLineMarks`, `packCarries`; a writer refuses an
  event over 4 MiB). One bad entry drops the event.
- `marks-carried` must have `by: "auto"`; its rule `exact`, `rename` or
  `lines`, its state `reviewed` or `crossed-off`, a 16-hex `check`, and
  each side's lines as many as their source lines; at most 2,000 entries
  and 200,000 ranges an event. One bad entry drops the event.
- `cluster-layout` must have `by: "human"` or `"ai"`, never `"auto"`, and an `ai` one names its `agent`. `cuts` and `joins` are both arrays or both `null` (a reset); at most 2,000 entries in all per file; a cut's `o` and `n` are each a positive integer line or `null`, not both `null`; every join row is `[side, line]` with side `"n"` or `"o"` and a positive integer line; an entry's `by` is a string of at most 80 code points (a longer one is cut to it by the writer, not refused). A `state`, `lines` or `reviewed` field anywhere in the event or its entries drops the whole event: a layout can never hold a mark.
- `layout-carried` must have `by: "auto"`, `from < to`, and is written only in the `patchset-started` commit. Its files follow the same entry rules; at most 20,000 entries in all per event (`MAX_LAYOUT_CARRIED_ENTRIES`), packed across events by `packLayoutCarries` like `marks-carried`. A mark field drops the event.
- `validateForWrite` refuses a `cluster-layout` or `layout-carried` event over 4 MiB, like `line-marks` and `marks-carried`.
- `cluster-state` must have `by: "human"`.
- `carried` must have `by: "auto"`; every entry's keys are cluster keys (64
  hex characters, a repeat's `:2` suffix allowed; `fromKey` absent reads as
  `key`) and its state `reviewed` or `crossed-off`, never `unreviewed`.
- `split-carried` must have `by: "auto"`; every entry's `key` and `fromKey`
  are cluster keys, its state `reviewed` or `crossed-off`; `from` and
  `lines` parse as ranges, non-empty, and `lines` comes only with a `from`
  of as many lines. One bad entry drops the event.
- `lines-carried` must have `by: "auto"`; every entry's `key` and `fromKey`
  are cluster keys, its state `reviewed` or `crossed-off`, and `lines` and
  `fromLines` parse as non-empty ranges of as many lines. One bad entry
  drops the event.
- `thread-placed` must have `by: "human"` or `"ai"`, never `"auto"`; only
  a human's is read as a move.
- `thread-moved` and `thread-move-undone` must have `by: "human"` (see
  "Thread moves").
- `lines-state` and `since-lines-state` must have `by: "human"`; their
  ranges must parse (pairs of integers, `0 <= start < end`).
- `by: "ai"` events can never change a cluster's state; `by: "auto"` ones
  can only carry one that a human already set (the fold checks, see
  "Reading").
- `agent-thread-resolved` and `agent-comment-posted` must have `by:
  "human"` (see "Agent threads ref").
- An `agent-thread-opened` with a `review` anchor (the review conversation)
  must have `by: "human"`.
- `agent-thread-linked` must have `by: "human"` (see "Agent threads ref").
- Agent events (`agent-thread-opened`, `agent-message`,
  `agent-thread-resolved`, `agent-thread-seen`, `agent-comment-posted`,
  `agent-thread-linked`) are never `"auto"`; opened and message events are
  a human's or the agent's (`by: "ai"`), resolved, seen, comment-posted and
  linked a human's only.

## Writing

- **One commit per write.** Each states request (one or several reviewer
  actions, such as a mark, or every cluster a "Mark remaining reviewed" or a
  file reset changes; an action over 1000 clusters spans requests,
  `MAX_CHANGES`) is committed right away as one commit (one `line-marks`
  event, see "Line marks"), so nothing is lost if
  the server crashes and no separate journal is needed. A request's events
  share that commit, so a reader (a reload, another tab) sees all of them or
  none: never a reset half done (CAR-215). Starting a patch set is its own
  commit before the marks; read between the two, the patch set is there with
  nothing marked, which only looks less reviewed.
- **A layout edit is one event.** A split, merge or reset of a file writes one
  `cluster-layout` holding that file's whole new layout, in its own commit
  (a start's commit first when the snapshot is no patch set yet). An edit
  that changes nothing (a cut where a default boundary already is, a
  reset of a default file) writes no event. An edit the diff doesn't fit
  (a row that isn't a changed line, ids that aren't adjacent) is refused
  (HTTP 400) before anything is written, so it starts no patch set either.
  A layout edit never writes or changes a mark.
- **Squash before push.** Every 5 minutes, and when the page closes or the
  server shuts down, the tool takes the events in local commits that aren't on
  the remote yet, writes them as **one** commit on top of the remote tip, moves
  the local ref to it and pushes. The regular flow never rewrites history
  already on the remote, so the push is a fast-forward. The only exception is
  "Compaction", which runs once a review is merged or closed. With sync off, the
  squash base is the previous squash commit instead of the remote tip.
  - With nothing unpushed, a round does nothing.
  - Page close: the browser can't wait for a push while unloading, so the page
    sends a fire-and-forget signal (`navigator.sendBeacon`) to the local server,
    which does the squash and push.
  - Server shutdown: on the normal shutdown signals. A crash skips this, but
    every event is already a local commit, so nothing is lost: unpushed events
    go out on the next start.
- **Compare-and-swap.** Update refs with `git update-ref <ref> <new> <old>`. If
  the ref moved, re-parent the commit onto the new tip and retry. Events are
  append-only, so there's nothing to merge. A write whose events depend on
  what the ref holds builds them again from the new tip's events on every
  try (`RefStore.appendBuilt`): a states write checks again that its patch
  set is still the latest and stamps after the new tip's events, so a
  patch set another process started in between makes it fail as read-only,
  never land on the old one (CAR-229). Agent-thread writes (messages,
  moves, undos, links…) and inbox writes do the same: a retry stamps after
  the new tip's events and checks again (a resend already stored writes
  nothing, an undo of a move no longer live or a move past the cap is
  refused), so a retried event never folds before one it lost the race to
  (CAR-245).
- **Several refs at once** (progress and the new `patchsets/<n>` and
  `patchsets/<n>-base` refs when a patch set starts) use one
  `git update-ref --stdin` transaction. A start's `since` must be the
  latest patch set's number as the store holds it at that moment (none for
  PS1): its carries were computed against that patch set, and landing them
  past a newer one would skip that one's human states (principle 2: an
  untick there must stand). A start whose `since` is anything else is
  refused as stale (HTTP 409), whether it lost a race just now or was
  computed long ago, and the client computes it again. A start that loses
  the race on the progress ref reads again and retries; if the snapshot is
  a patch set by now, nothing is written.
- **Starting the next patch set.** `recordStates` on a snapshot that is none
  of the reviewer's patch sets starts one when told how
  (`PatchsetStart`: `since`, `shape`, `baseBranch`, `interdiff` and the
  `carried` events), else refuses it as stale (HTTP 409); PS1 needs no
  start. A write against an earlier patch set is refused as read-only
  (`ReadOnlyPatchsetError`, also 409). New threads and verdicts take the
  same path before their GitHub write (re-review design, "Server").
- **A PR preset** (CAR-334) is applied through the same path, on a
  reviewer's first open (no patch set): each patch set started with the
  engine's carries from the one before, then its marks recorded, every
  event tagged (above). Nothing new is stored: the same events and
  `patchsets/<n>` pins as a reviewer walking the case. The preset itself is
  one branch of the PR's repo (`crb-preset/<case>`: one commit holding
  `crb-preset.json`, its parents every commit the file names), fetched by
  `ls-remote` and its tip's OID only when about to apply, never into a ref.
  A patch set's triage (CAR-604) follows its marks, in the reviewer's
  `triage` ref ("A preset's triage"). The marks and triages it couldn't
  apply are a local note like the last-seen head
  (`$XDG_STATE_HOME/carbonless/preset/<review-id>.json`, pruned with the
  seen notes).
- **Reset to preset** starts a new review of the PR: its `meta` (above), the
  old review's `agent/threads` and `glossary` refs copied as new refs to the
  same commits (nothing rewritten), the preset applied (its triage with it:
  the old review's `triage` ref is never copied, so a preset without one
  leaves the new review without any), the last-seen note copied, then the
  PR's lookup ref moved from the old review's blob to the new one's with
  compare-and-swap. A reset that loses the move to another
  deletes its own refs and answers the winner. The old review's refs stay
  as they were (openable read-only with the hidden `crb <pr> --review
  <id>`). Once sync exists, the lookup's move is a non-fast-forward update
  of that one ref, a departure from GitDB 12 ("never rewrite remote
  history in the regular flow") allowed only on the allow-listed preset
  repos, pushed with `--force-with-lease`.

## Line marks

Added 2026-11-30 (CAR-373, owner: "store review marks as by-line only,
never by cluster. Clusters become a visual indicator, not a stored
progress artifact"; "make our repack convert old cluster-state into new
lines-state, so eventually we can remove support for cluster-state
completely"). A mark is stored against lines, never against a cluster
key: a cluster is a display grouping, and its state is derived from its
lines. A change to how hunks are cut (whitespace, Markdown blocks, a
reviewer's or an agent's split or merge, CAR-240, a new diff algorithm)
moves no mark: a line is a line however it is grouped, and a line that
stops being a change simply isn't counted.

**Lines.** A patch set's marks are held per file (the snapshot file's
`path`, the new path; the old one for a deletion) and side: `old` numbers
the file in the patch set's merge base (at its old path), `new` in its
head, both fixed for a started patch set (its pins). A cluster's lines
are its removed lines from `oldStart` and its added lines from
`newStart`; a file-level cluster (mode, binary, rename, submodule, empty
file: at most one per file) is **old-side line 0**, as in
`since-lines-state`. Ranges are half-open `[start, end)`. Each line holds
`reviewed`, `crossed-off` (with its reason), or `unreviewed`: the
reviewer's own untick, a state as a stored `unreviewed` always was (the
engine's carry never walks back past it); a line never written holds
nothing. A line carried by the engine also says from which patch set and
by which rule. In memory: `src/server/review/lineMarks.ts` (runs per side,
`SideMarks`).

**Writes** (`ReviewService.recordStates`, `lineWrite` in
`src/server/review/lineWrite.ts`): the request still names clusters (a
key, and for part of one its line indices: the API is unchanged), and the
server writes lines. One `line-marks` event per request, every changed
file in it, each state's lines merged into one entry (at most
`MAX_RANGES` ranges a side, else several).

- A whole change (the box, "Mark remaining" in the full diff, an undo):
  every line of the cluster takes its state, carried lines included: the
  box confirms them as the reviewer's (as before).
- A change by lines (a since piece's tick, `sinceMarkRest`): each line of
  the cluster takes the state asked (`unreviewed` for the rest), except
  lines the engine carried that already hold the state asked: they are not
  written, so they stay carried (CAR-333, now by not touching them; the
  fold's old "held" bookkeeping is needed only for old events).
- `since-lines-state` (since-only pieces) is unchanged: it is already by
  line number.

**The one old-format write left: the reset** (fail closed, GitDB 8). A crb
that predates line marks skips `line-marks` and `marks-carried` (unknown
types), so it reads less, never more, except for one case: a write that
lowers a line (unmarks it, or crosses off a reviewed one) of a cluster an
old event still marks, which it would go on reading as marked. Such a
write puts, in the same commit and stamped first, one `cluster-state`
`unreviewed` on each old-format key marking that cluster (its key, the
hunk its piece was cut from, `split.key`, or the CAR-156 piece a Markdown
cut split again, `split.piece`), and its `line-marks` write again what the
reviewer still holds on those keys' lines, their own marks only: a
carried line (whole or by line) isn't the reviewer's to write and is left
unmarked, to read again (the safe direction; a wrong carry never becomes
a mark of theirs), even where the change asked it ticked. At most once per
old-marked key (after it the old state is unreviewed); never on a review
started since CAR-373. It disappears with old-event support. Tested as a
property (`lineWrite.test.ts`: random hand marks on a review upgraded
midway; what an older crb reads is never more reviewed than the truth).

**Carries** (`marks-carried`, in the start's commit). The engine still
answers by cluster key (`carried` by rule, `linesCarried` by line index,
`src/server/rereview/engine.ts`); `#startPatchset` turns each into lines
with both patch sets' snapshots (`carriesOf`, `lineCarriesOf`): a
cluster's carry pairs every line with its counterpart side by side (the
same content), a line carry its lines; an entry whose sides don't pair up
(a removed line for an added one) carries nothing. A renamed file carries
from `fromPath`. **Content check:** each entry holds a short hash of its
source lines' text (`contentHash`); a cluster's state is derived only
after checking every carried run against the target snapshot's text at
its lines (`verifiedMarks`): lines that read otherwise, or that are no
changed lines, count as unmarked, so a translation bug can never mark
lines of other content (principle 2). The fold sets a target line only when its source line
holds, at that moment, a mark in that state, the reviewer's own or one
carried into it (CAR-443: marks carry hop by hop, through any number of
patch sets; before, one carry never fed another, and a line carried into
PS2 was lost at PS3). Principle 2 holds hop by hop, in the engine and in
the fold alike: a carried source line counts only after its own content
check passes on the source patch set's snapshot (`verifiedMarks`, as
`statesOf` reads that patch set), so a carry whose lines read otherwise
never seeds another; with no source snapshot the fold carries on only the
source's own marks (fail closed). This is the one place the fold reads a
diff for a review written since CAR-373, and only once per patch set: a
check's verdict on a patch set's text never changes, so the readers keep
the verdicts (`CarryVerdicts`, by patch set, file and check: a few dozen
bytes each) and a fold reads them instead of the snapshot. A fold that
met a carried source line with neither names that patch set `unchecked`;
`foldChecked` builds those snapshots and folds again. A session's review
service and Home each keep a verdict cache while they live, so an earlier
patch set's snapshot is built at most once for it per cache, however
many recounts the marks cause (Home's snapshot LRU keeps only a few). An earlier patch set is
read-only once a later one starts, each hop has its own content check,
and an untick at a patch set carries nothing from it; a `lines` entry
only from the patch set the target follows. A cluster whose every line was
carried from one patch set by one cluster rule reads as a whole carry
("carried" chip, and it carries on whole); otherwise its carried lines
show as line carries ("N carried").

**Which earlier patch sets the carry walks** (CAR-418). The walk back reads
only an earlier patch set's own marks (an untick included; a carried
state never), so the trace (`traceRereview`) diffs into the target only
the earlier patch sets holding one (`carryingEarlier`), and an identical
diff once: one with no human state costs no git, however many pushes the
PR has. The cached trace is keyed by those patch sets (`<number>@<snapshot
id>`, `ENGINE_VERSION` 14) and lists them (`earlier`). Marks can reach a
patch set after its trace (synced from another machine): the answer
(`answerRereview`) then walks back only to the first patch set holding a
human state the trace didn't walk, so it carries less, never more (an
untick there may block an older mark), and the session traces again: a
read that never waits on the engine (the since answer, the viewed head's
provisional carries) says pending, or shows no carries, until the new
trace replaces the job's. The answer is the one tracing every patch set gives
(`earlierDiffs.test.ts`).

**Reading** (`foldProgress`, `src/server/review/fold.ts`). A review written
since CAR-373 folds with no diff, but for a chained carry's source with no kept verdict (above). Old events are read through the patch
set's snapshot, only for the patch sets a read needs (`need`: the one
viewed, and those its `marks-carried` come from, on and on;
`legacyPatchsets` names them), built lazily from the pins (the session's
snapshots, Home's); a fold that didn't read a patch set's old marks as
lines refuses to give its states (`clusterStates` throws: never a guess).
Every old event still folds by key in `foldLegacy` (no snapshot needed),
so an old carry into the patch set read finds its source's state without
the source's snapshot; only the split carry onto a source's pieces needs
it, and is skipped there (a carry from a piece key only a split carry
gave a state reads unreviewed: the safe direction; old crbs wrote their
split carries to the ref). The
service keeps folds by ref tip (an unchanged ref folds once), unless a
snapshot it needed failed to build. A snapshot that can't be built (a
head gone from the clone) reads that patch set's old marks unreviewed,
never costing the review its coverage (Home included):

1. Per patch set, its old-format marks up to its first new-format event
   (its **cut**) fold as they always did (`foldLegacy`, the old fold
   unchanged, plus the split carry onto a hunk's pieces, now in memory and
   never written), and become its starting line marks through its
   snapshot (`marksFromStates`, under the coverage join's rules: keys two
   clusters share, or none has, give nothing). No snapshot, or one of
   another revision: nothing (fail closed). An old carry out of a patch
   set holding new-format events is dropped (its old state may be stale:
   fail closed).
2. Then, in `(ts, id)` order: `line-marks`, `marks-carried`, and an old
   `cluster-state` or `lines-state` after the cut (an older crb writing
   after the upgrade, or the reset above), set by key (the cluster, or
   the hunk its pieces were cut from); old carries after the cut are
   dropped.

A cluster's state (`entryOf`): none when no line is marked; a whole state
when every line holds one state, all the reviewer's own with one reason,
or all carried whole from one patch set by one rule; else unreviewed with
its reviewed and crossed-off lines (`ClusterView.reviewedLines`,
`crossedLines`) and its carried ones (`linesCarried`). The coverage join,
the engine, the MCP's progress and Home read these as they read stored
states (`clusterStates`).

**Visible differences** (intended): a cluster marked piece by piece and
then fully covered now carries whole to the next push (its lines say so;
before, it carried only by line). Marks survive a hunk cut differently
(no split carry needed). Opening a review written before CAR-373 builds
the snapshot of an earlier patch set with old marks only when a view
reads it (that patch set's own view, the since view, a latest patch set
whose line carries come from it), until compaction converts it.

**Conversion** ("Compaction"): compaction rewrites a progress ref's old
mark events as line marks (`convertLegacy`, `src/server/review/convert.ts`)
when the result folds the same, and so does **opening a review** whose PR
is still open (CAR-383, owner 2026-11-30: "convert when review is
opened"; see "Compaction", "On open" and "Dropping old events").

## Cluster layouts

CAR-240 (design: `docs/superpowers/specs/2026-11-22-cluster-layout-design.md`).
A review's clusters are git's hunks cut at whitespace-only runs. A
reviewer or an agent can split any cluster into several and merge a run of
adjacent ones; that is stored as a **layout** per file and patch set, a
layer over git's hunks. Marks stay on lines (see "Line marks"), so a layout
holds no lines and no state: only boundaries. The invariant (every changed
line of the comparison appears in exactly one cluster, unreviewed until a
human marks it, whatever layout is stored) holds by construction, because
lines always come from git and a layout only cuts each run's two sides
(`docs/product-rules.md`, "A layout can't hide a change").

**Model.** A row is a changed line named by side and line number: `["n",
42]` (added, head line 42) or `["o", 17]` (removed, base line 17). These
never change for a patch set. In display order (the file's order, with
removed lines where the current pairing shows them), changed rows with no
unchanged line between them are a run and the unchanged lines between runs
a gap. In a run, the removed lines and the added lines are each a sequence
of their own (by line number). A **cut** (`o`, `n`) is two-sided: a split
point in each, named by the first removed and the first added line after
it (`null`: the side's lines are all before it). So a cluster is a range
of a run's removed lines plus a range of its added lines, either possibly
empty, and a run's cuts are monotone on both sides (owner, 2026-12-07:
"The scissors should cut what I ask exactly"). A **join** (`after`,
`before`) names both rows around a gap (the last row of the run above and
the first of the run below, in the display order) and closes it, so the gap
doesn't separate its two clusters. Clusters are cut at every gap unless a
join closes it, and inside a run at its stored cuts when the layout holds
any cut in that run; a run with no stored cut takes today's default split.
A file with no stored layout is the default, and follows whatever the
current algorithm is. The page shows a run cluster by cluster, each
cluster's rows in the display order.

**Reading.** Each entry is checked against the diff on read: one that
doesn't parse, names a line out of range, or a line that isn't changed is
dropped (two clusters join or separate, never fewer lines), as is a cut
whose two sides are in two runs, one at a run's end on both sides, or one
that crosses a cut of its run kept before it (before it on one side, after
it on the other); and a join
applies only while its two rows are adjacent changed rows with only a gap
between them. A display order that doesn't hold each changed line exactly
once is replaced by git's own.

**Writing a run's cuts.** A run's stored cuts are its whole set: the first
edit that cuts inside a run stores every boundary showing there at that
moment (its default cuts included), so the run stays the reviewer's
whatever the default does later. A cut with nothing before it (the run's
first lines on both sides) adds no boundary: it is the run marker, stored
only when the run's set is empty, so a run merged back into one cluster
stays custom instead of reverting to the default split. Edits undo rather
than stack: an edit that leaves a run's boundaries at its defaults stores
none for it, joining at a stored cut removes the cut, and splitting at a
stored join removes the join. A boundary never holds both. A split makes
exactly the picked lines one cluster: its two edges become cuts, the cuts
inside it go, and one crossing it moves to its edge on that side.
Each cut and join keeps who made it (`h` or the agent's name) as data;
nothing on screen shows it.

**Fold order.** The fold keeps each patch set's layout per file. The latest
event for a (patch set, path) wins across both `cluster-layout` and
`layout-carried`, by `(ts, id)`: a carry and a human edit with the same
`ts` are ordered by their ULID ids. A reset (`cuts` and `joins` both `null`)
deletes the file's layout. Neither event is ever read as a mark.

**Carry.** When a patch set starts, each file's layout is carried in the
same commit as `patchset-started`, as one `layout-carried` (packed across
events past its cap), `by: "auto"`:

- Only the latest patch set's layout carries, and only with an interdiff
  (no interdiff: nothing is carried). A conflicted file carries.
- Only entries that took effect on the source carry (invalid ones are
  dropped first); nothing is invented.
- A row maps through the interdiff's line maps by its own line: an added
  row head to head, a removed row base to base (`"none"`, a file new in the
  base, maps none). A row inside a changed region of the interdiff maps
  nowhere.
- A **cut** is kept only when both its sides still separate the same
  lines: each side's first line after it maps onto a changed line of one
  run of the new patch set (a side at its run's end: the side's last line
  maps onto that run's last line on that side), and it still falls inside
  that run; one that would cross a cut kept before it drops. A run whose
  cuts all drop keeps its marker, so it stays one cluster. A dropped cut
  joins its two clusters.
- A **join** is kept only when both its rows map and are still adjacent
  changed rows with only a gap between them, so a join never grows over
  lines nobody joined. Otherwise it is dropped and its clusters separate.
- A file whose entries all drop goes back to the default layout; new hunks
  are their own clusters. A head that isn't a patch set yet previews the
  carried layout, so nothing reshapes when the first write lands.

Cuts are robust and joins strict on purpose: a drifting cut only adds a
boundary near where it was put (finer clusters); a drifting join would
merge what nobody chose to.

## Marks on part of a cluster

*Since CAR-373 this section describes the old format, still read: new
marks on part of a cluster are `line-marks` ("Line marks"). How pieces
own lines and what the since view counts are unchanged.*

Added 2026-11-08 (owner: "Marking a cluster as reviewed should affect only
that cluster regardless of the original reworked cluster"; "Breaking the
illusion of a regular review when reviewing an interdiff is a steep price
to pay"). The since view shows the interdiff from an earlier patch set. One
cluster of the patch set's snapshot can show there as several **pieces**:
runs of its changed lines with lines unchanged since the earlier patch set
between them as context. Every piece is reviewed, and crossed off, on its
own, exactly as a cluster is in an ordinary review. A mark still belongs to
the snapshot's clusters (principle 2: coverage comes only from them), so a
piece's mark is a mark on part of its cluster.

**Line ranges.** A cluster's lines are indexed in its own diff, its removed
lines first (`0 … removed - 1`), then its added ones (`removed … lines - 1`).
A set of them is a list of half-open ranges `[start, end)`, normalized
(sorted, merged, none empty): `src/shared/lineRanges.ts`.

**Which lines a piece owns** (`pieceRanges`, `src/shared/pieces.ts`; the
engine computes it for the since view's hunks, `interdiffFileHunks`):

- A shown added line is the cluster's line at its new number. A shown
  removed line is the cluster's removed line at its place in the new base,
  found by position: the since view numbers it in the earlier head (or its
  virtual rebase), and the engine maps it back through that patch set's
  own diff and the bases' diff (`lineKeys.baseLine`); its text must match
  as a guard. A line the base move brought or changed (a rebase onto a
  base that edited that very line) has no place that way; its GitHub
  LEFT line on the head (`lineKeys.githubLeft`, the virtual rebase
  against the new base) places it instead, only when the tracer names it
  the base move's (`lineKeys.baseMoved`: not placed, not the earlier
  patch set's own, in a file whose head file pairs with it), the earlier
  patch set didn't add it, no row `baseLine` places claims that base
  line, and with the same text guard (CAR-277; otherwise the cluster's
  line stays unmarked, to read in the full diff). Never by text alone: a twin elsewhere (a blank line, a `}`)
  is another line. A line the earlier patch set added, or one that can't
  be mapped, is none of the cluster's.
- A cluster line no piece shows is unchanged since the earlier patch set.
  It joins no piece: ticking the pieces marks only what they show.
  Instead it **carries** the mark its counterpart held there (owner,
  2026-11-17: a crossed-off line "should work exactly like marking as
  reviewed"), see "Line carries" below.

- A removed base line is keyed to the snapshot's cluster that removes that
  base line (by position); a removal with no key of its own otherwise to the
  snapshot's cluster at its place (`clusterAt`): the author changed that
  place again, so its lines are that cluster's piece (the gallery's
  `rr-pieces`, second section).

**Where a hunk is cut into pieces** (`cutSinceHunks`, CAR-429, CAR-442).
Each run of changed lines of a since hunk (one git hunk of the interdiff,
or one Markdown block group) is cut the way the full diff cuts a git hunk
(`cutByLines`): with something of the file marked at the earlier patch
set, at its whitespace-only runs, each whitespace twin pair as one step
and the lines between two pairs (removed, then added) as one change, so a
piece is never part `~` rows, part real changes; otherwise whole. Each
piece's lines are laid out removed then added, so a removed line and the
added line it pairs with (its twin, a similarity pair, a split or joined
line) are drawn, paired and marked as one piece. A piece's added lines
are all one cluster's of the snapshot, and it takes that key; a removed
line that is none of that cluster's own lines (a gone cluster's, or one
keyed only by where it sits that no base line places, such as a line
the earlier patch set added) may join it. Such lines are the piece's
**rest** (`SincePiece.rest`): they are marked on the file's since mark
(`since-lines-state`), as a since-only piece's are, and the piece reads
reviewed (or crossed off) only when the cluster's lines it owns are and
the since mark holds its rest too (`sincePieceState`); its box writes
both as one (`sincePieceChanges`), and the header's actions and "Mark
remaining" mark the rests with the since-only pieces. So a mark made
where those lines don't show (the full diff's box) never reviews them
(principle 2). On master a removal keyed to its interdiff cluster's first
addition rode on that cluster's marks alone; it is a rest now too, so a
piece holding one that was ticked before reads unreviewed once (fails
safe; one tick marks it again). An added line never joins another
cluster's piece (a base line put back stays a piece of its own, to read
until marked), and where two clusters meet the part is cut where the key
changes, as before. Each side keeps its order, so the view's whitespace matching is
the same before and after the cut; a hunk over the whitespace cap is
matched per git hunk and is not regrouped. Before, the cut followed the
line order (every removed line, then every added one) and split each pair
(`ENGINE_VERSION` 17 recomputes cached answers). Marks are by line, so
none is deleted: a piece reads marked when every line it owns is and its
rest is on the since mark (a since-only piece: every line it shows).

**Line carries** (CAR-195). When the next patch set starts, each line of
a reworked or new cluster that no piece of the since view shows takes the
mark its counterpart on the earlier patch set held by hand, reviewed or
crossed off, with no tick: as a carried cluster does, line by line
(`sinceLineCarries`, `src/server/rereview/engine.ts`). The counterpart
(`sinceLineSources`):

- an added line: the earlier cluster's added line it is, through the
  interdiff's line map; a removed base line: the earlier cluster's removed
  line at the same place in the new base (the bases' line map). A line's
  place in its earlier cluster is its rank among that cluster's mapped
  lines, only when all of them map (else none).
- **Slider twins.** git may show the same insertion with a different one of
  two identical neighbouring lines as the added one (`blank, comment, set`
  after a blank, or `comment, set, blank` before it): the earlier patch
  set's diff took one, this one's the other. On the earlier side, a line no
  earlier cluster added, right next to a run of one cluster's added lines
  and reading as the run's far end (above: its last line; below: its first;
  and on, line by line, as git's slider would move it), stands for that
  line. Only that adjacency counts, never text alone; a line two runs claim
  stands for neither.
- **One to one.** Each earlier line stands for at most one line of the file
  (itself or one twin, whichever is asked first).

The earlier marks are read through the coverage join as the full view
shows them (`effectiveMarksOf`): the reviewer's own and those carried into
that patch set, a cluster's or lines', so a mark carries on hop by hop
through any number of patch sets (CAR-443; before, a carried mark carried
no further and lines carried into PS2 read unreviewed at PS3). A hand mark of part of the cluster (a
since piece's tick) writes the cluster's whole set of marks, carried lines
included, but **doesn't adopt** them (CAR-333): the fold keeps a carried
line carried while the new marks hold it the way it was carried (see
`lines-state` below), so ticking other lines leaves the "N carried" chip
(the carried lines carry on to the next push all the same). Only a line the reviewer changes
(unticks, crosses off, or ticks again after unticking) becomes their own
mark. A bulk mark marks only what the view shows (the owner,
2026-11-29: "Never mark something that wasn't visible to the
reviewer"): in the full diff, which shows the carried lines, the
cluster's box and the file's "Mark remaining" write a whole
`cluster-state` and confirm them as the reviewer's; in the since view,
which hides them, "Mark remaining" marks only its pieces' lines
(`sinceMarkRest`), so the carried lines stay carried. Their own lines beside the carried
ones carry on to a later patch set with them (`effectiveMarksOf` and the
fold's guard read a mixed cluster line by line). A line with no counterpart, or one whose
counterpart wasn't marked, gets nothing (principle 2): it stays
unmarked, to read in the full diff. The since view shows only what
changed since the earlier patch set (CAR-444), so such a line has no row
there and its counts leave it out (`sinceUnits` counts a line cluster's
pieces only); its old side is that patch set's file, line for line.
Typically git aligned the base's identical lines another way in each
patch set's diff (a blank that was context becomes an added one), or the
reviewer left the line unreviewed there.
Stored as one `lines-carried` event in the start's commit, beside
`carried`; the viewed head shows the same carries before that
(`overlayCarries`, from the engine's answer: each reworked or new
cluster's `lines`). The view marks the lines and names them
(`ClusterView.linesCarried`); the full diff shows "N carried" on the
cluster, and its box undoes them like any mark (a human `cluster-state`
replaces the entry). The since view doesn't count a carried line while it
holds a mark; unmarked again, it counts (`sinceUnits`). The fold takes an
event only from the patch set its target follows (`since`), and, as with
`carried`, trusts the ref's writer for the source cluster's size.

**`lines-state`.** A piece's mark is written as one commit: a
`cluster-state` `unreviewed` for the whole cluster, then a `lines-state`
`reviewed` for its reviewed lines and one `crossed-off` for its crossed
lines (each only when non-empty). The whole cluster's marks, every time:
no merging with earlier ones. When the marks cover every line one way, the
writer writes the whole mark (`cluster-state` `reviewed` or `crossed-off`)
instead, unless lines the engine carried into the cluster stay marked as
they were carried (`keptCarry`): then it stays line marks, so the carried
lines stay the engine's (CAR-333). In the fold, the reset puts the
cluster's carried lines aside by state (as marked just before it), and
each `lines-state` after it keeps `linesCarried` = those of its lines
still marked that way; a whole `cluster-state`, or any other entry set on
the cluster, drops them. Nothing stored changes: the same events, read
with more care. An older crb folds them as before (the carried lines as
the reviewer's: no worse than it was), and reads a cluster left as line
marks covering it as reviewed, carried line by line, never whole.
**After the upgrade**, a review an older crb touched reads a little
differently: lines it had adopted (ticked beside a line carry) show the
"N carried" chip again in their patch set, and a later patch set's line
carry entry that older crb wrote mixing such lines with the reviewer's
own carries nothing (which line stands for which isn't stored, so none
can be told apart): those lines are to read again there (principle 2).
An entry the current engine writes never mixes them. It is a new event
type, not a field of `cluster-state`: a reader
that predates it skips it, and with the reset in front it sees the cluster
**unreviewed**, never more reviewed than the reviewer marked (GitDB 8:
fails closed, so no version bump). The fold applies a `lines-state` only to
a cluster with no whole mark; the coverage join (`buildReviewView`,
`viewOfLines`) drops a cluster's line marks entirely when any range lies
past its lines or it is a file-level cluster. A cluster whose lines are all
marked, some crossed off, counts as reviewed (as a file does) and shows its
crossed lines; one partly marked is unreviewed, with its marked lines in
the line counts (`ClusterView.reviewedLines`, `crossedLines`). A cluster
marked piece by piece never carries whole, even once every line is
marked (its stored entry stays line marks; the cluster carry takes whole
human states only), so a later push asks for it again even when its change
is identical (its unchanged lines carry by line); a `cluster-state`
written by the full diff's box ends that.

**Since-only pieces and `since-lines-state`.** A piece that owns no line
of the snapshot (lines the earlier patch set had that are gone, or base
lines restored: "reverted" when the snapshot's diff doesn't touch its
place, else "removed") has nothing in the snapshot to mark. Its mark is
kept against the comparison: the earlier patch set's number, the file's
path, and its lines by number on the since view's two sides (`old`: the
earlier head, or its virtual rebase on the new base; `new`: this head).
One event holds the whole set for a (since, path), reviewed and crossed;
the last wins. **Departure** (owner's brief: "the earlier patch set's
cluster key and the piece's old-side range"): no cluster key, because a
piece can hold lines of no earlier cluster (a base line the earlier patch
set kept); path and range name the lines without one. Both sides are fixed
for a started patch set (its own and the earlier one's heads are pinned),
so the numbers stay put, as long as the virtual rebase comes out the same
(git's merge-tree: a change in it can shift a stale mark; it never marks a
cluster, see below). A mark counts for a piece only when it holds all of
the piece's lines: a range that holds no since-only piece of this
comparison marks nothing, and a range that holds more than the marked
pieces marks every since-only piece inside it, in the since view only. These marks never change a
cluster's state, never carry, and never count in the snapshot's progress;
the since view counts an unmarked since-only piece in "to read", and the
engine's answer lists them per file (`sinceOnly`) and in `toRead`.
A file-level change of the interdiff (a mode, a binary file, a submodule
pointer, a rename the earlier patch set made: it goes on that path's gone
file, "Renamed from …" in its label) that no reworked or new file-level cluster of the snapshot shows,
such as one the author reverted since (CAR-297), is a since-only piece
with no lines (`SincePiece.file`, its label): it is marked as **old-side
line 0** of the file's since mark (`fileLevelSides`, `src/shared/pieces.ts`),
a number no line has (they start at 1), so no mark on the file's lines
ever holds it. The format is unchanged: a crb from before CAR-297 neither shows nor counts the change, and keeps the line-0 range when it writes the file's mark.

**Counts follow the view** (owner, 2026-11-08: "all the counts should be
related to the interdiff, not the base diff"). In the since view every
count is over its **units** (`sinceUnits`, `src/shared/pieces.ts`): each
piece, marked as the folded marks say, and a file-level cluster no piece
owns. The rest of a line cluster no piece owns (lines unchanged since,
left unreviewed or unticked) is the full diff's to count, never the
since view's (CAR-444: the since view shows and counts only what changed
since); the full diff counts every unmarked line (principle 2). A
file-level cluster is a unit only when the interdiff changes the file at
file level, a rename since included (the answer's `fileLevelSince`); one left unreviewed and
untouched since has no row there either. A reworked or new cluster with
no unit is `unchangedSince` in the answer: the verdict's since line
leaves it out too (`ENGINE_VERSION` 16). The full diff of a newer head
keeps its own per-file state (its dots and "needs eyes" count every
rest). Without an interdiff the view shows whole clusters, and the rest
of each counts there as a unit of its own. A since view
with no units says "Nothing to read", and one the engine failed "Not
counted": never the full diff's numbers. The progress bar
(units, their shown lines, files with any), "to read", the file header
chips, the tree's dots and "needs eyes", and the connector of the
comparison on screen all count them and drop as pieces are marked; the
engine's `toRead` counts every unit, for any other connector. Each file's
header meter counts its own units too. The full diff counts the
snapshot's clusters. None of this is stored.

**Writes** (`ReviewService.recordStates`, `POST /review/states`): a change
with `reviewedLines`/`crossedLines` (state `unreviewed`, no reason) whose
ranges fit the cluster; a change with `sinceMark` (key
`since:<since>:<path>`, a path of printable characters, `since` an earlier
patch set of the reviewer's). Anything else is refused by key (400) before
anything is written.

**Sizes**, measured 2026-11-08 (`reviews.test.ts`, "storage: marks per
piece"): one piece's commit (reset + `lines-state`) 821 bytes raw, about
380 deflated; one `since-lines-state` commit about 470 bytes raw (325
deflated), 909 raw (524 deflated) with 25 pieces of one file marked. A
heavy review, 200 files and 600 clusters each split into 5 pieces ticked
one at a time (4 piece commits, then the whole mark) plus a since-only
piece per file: 5,600 events, 1.8 MB raw, **67 KiB deflated** as one
squashed commit (what a push would carry). Unsquashed, locally, it is
about 3,000 loose commits of under 1 KB each until a squash and `git gc`.

## Inbox ref

Home's per-PR annotations (snooze, note; spec
`docs/superpowers/specs/2026-10-28-home-and-always-on-server-design.md`) are
the reviewer's own, so they live in `refs/crb/inbox/<reviewer>` of each
repo's cache clone, next to the review refs: one ref per reviewer per
repository, written only by that reviewer (GitDB 3, 16), events only
(GitDB 5), in the commit format above (empty tree, slug identities,
compare-and-swap). Written by `src/server/home/inbox.ts`.

| Type | Payload |
|---|---|
| `pr-snoozed` | `pr` (number), `until` (ms since epoch), `wakeOnActivity` |
| `pr-waiting-on` | `pr`, `who`: old data, read and ignored, never written (Waiting on gave way to the attention set, CAR-47) |
| `pr-note` | `pr`, `text` (empty clears the note) |
| `pr-cleared` | `pr`, `kind` (`snooze`; an old `waiting` is ignored) |

- **Write rule**, enforced on write and on read: all four need
  `by: "human"`. Nothing automatic hides a PR; an inbox event by anyone
  else is skipped by readers.
- **Fold:** deduplicate by `id`, sort by `(ts, id)`, the last event per
  (PR, kind) wins. Home's Wake up writes one commit of two `pr-cleared`
  events. New events are stamped after the ref's newest, so a clock
  stepping back can't reorder a clear before what it clears.
- **Hiding is computed, never stored:** a snooze hides until `until`, or
  until the PR's GitHub `updatedAt` is strictly later than the snooze
  event's `ts` when `wakeOnActivity`; a wait hides until the named login's
  last commit, comment or review is later than the event. Both are folded
  against the current time on every read.
- **A repo without a clone.** crb commits use the empty tree, so the ref is
  written into a bare repository with none of the project's objects:
  `ensureRepoInit` (`src/server/clone.ts`) runs `git init --bare` and marks
  the repo `crb.initOnly`, with no call to GitHub. The review's first open
  (`ensureClone`) then clones beside it and fetches the branches, tags, HEAD
  and remote URL in locally, keeping the inbox ref in place, and drops the
  mark. The remote URL is the clone's (as `gh repo clone` chose it), not
  guessed at init. The cost: an annotated, never-opened repo's first open
  clones aside and then fetches locally, about twice the disk and time of a
  plain clone, once. `ensureRepoInit` never waits on the repo lock when the
  repo exists, so an annotation doesn't queue behind a running clone.
- **"Me":** a wait on the reviewer's own login. It never hides and shows
  as "you"; no sentinel value is stored (`me` is a real GitHub login).
- **Privacy:** notes are private to the reviewer. Nothing pushes crb refs
  yet; when sync arrives, the inbox ref stays local unless the reviewer
  turns it on (GitDB 20).
- **Size**, measured 2026-10-29: 100 commits (125 events: snoozes, waits,
  notes, wakes over 30 PRs) took 404 KiB loose and 18 KiB packed after
  `git gc`; an append took 14 ms and a cold read of the fold 5 ms. No
  compaction: unlike a review, the inbox never ends.

## Agent threads ref

Review buddy's threads (spec
`docs/superpowers/specs/2026-11-04-review-buddy-design.md`): the reviewer
asks their own agent about a span of the diff and it answers in a thread
only that reviewer sees. One ref per reviewer per review, beside progress:

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/agent/threads
```

`agent/` leaves room for other channels of agent data beside `threads`
(owner, 2026-11-04). Written only by this server on the reviewer's behalf
(GitDB 3, 16), events only (GitDB 5), in the commit format above (empty
tree, slug identities, compare-and-swap). Written by
`src/server/agent/store.ts`.

| Type | By | Payload |
|---|---|---|
| `agent-thread-opened` | human or ai | `thread` (lowercase ULID), `anchor` (`subject` `line`: path, commit, side, line, startSide, startLine, optional columns; `file`: path, commit; `thread`: GitHub thread node id `thread` (1 to 200 characters, not a ULID), path, commit, and optionally side, line, startSide, startLine; or `review`: the review conversation, no other key (any other is dropped on read), human only), `text`, optional `truncated`; `agent` `{name, version, via?, machine?}` (required by ai; `via` `acp` or `mcp`, and a joined session's `machine`: optional, a bad value is dropped and the event kept; a few dozen bytes, this ref is never pushed); ai only: `origin` (below) and `suggests` (`"resolve"`: MCP `open` on a GitHub thread, since 2026-11-23; readers keep it only on a `thread` anchor, dropping the field, not the event, on code); human only: `view` (below); a human's carries `details.clientId`, an ai one opened with the agent's idempotency key `details.key` |
| `agent-message` | human or ai | `thread`, `text`, optional `truncated`; ai: `agent` (as above; a joined session's `name` is how it named itself, `version` its harness string, `via` `mcp`, and `machine`; a spawned agent's, written by its MCP `reply` too since 2026-11-13, `via` `acp` with its `agentInfo` name and version), `stop` (the ACP stop reason or `error`), `activity` (`{kind, title, decision?}`, titles only), `replyTo` (the event id of the last human message the answer replies to: `reply`'s `replyTo`, or the question a stopped or failed hand-out ends; a lower ULID, ai only), `error` (with `stop: "error"` only: the agent's reason for the failed turn, one line, at most 1000 characters; an event with it anywhere else is dropped); ai only: `head` (the OID of the checkout the answer came from; older ACP answers only, none since 2026-11-13), `suggests` (`"resolve"`), `origin` (below; an origin message has `stop: "end_turn"`, empty `activity`, no `replyTo`, `details.key` when the agent gave one, and may carry `suggests`); human only: `view`; a human's carries `details.clientId` |
| `agent-thread-resolved` | human | `thread`, `resolved` (`false` reopens) |
| `agent-thread-seen` | human | `thread`, `upTo` (the id of the last message the reviewer has seen; a lowercase ULID) |
| `agent-comment-posted` | human | `thread`, `message` (the agent message's id, a lowercase ULID), `block` (the ```` ```comment ```` block's index in that message, from 0), `clientId` (`ag.<thread>.<message>.<block>`, the comment's marker id), `github` `{thread, comment, url}` (the GitHub thread and comment node ids, and the comment's https link), `text` (what the reviewer posted, at most 32 KiB) |
| `agent-thread-linked` | human | `thread`, `github` (a GitHub thread node id, 1 to 200 characters): the reviewer posted a GitHub thread from this span conversation (its card's Comment; since 2026-11-16) |

`view` is the comparison on screen when a human message was sent:
`target` (`{patchset}` or `{head}`), `from` (`{branch: true}` or
`{patchset}`), and the resolved `left` and `right` commit OIDs, and (since
CAR-276, 2026-11-24) `base`: the merge base of `right` that LEFT line numbers
name (the since view's too, since CAR-217); a view without it from a patch
set may name a patch set's lines, so Comment on GitHub stays off for its LEFT
lines. About 50 bytes per human message (74 with SHA-256 OIDs); a
malformed `base` is dropped, its message kept. Readers drop
an event whose `view` is malformed, or carried by an ai event; the same
for `origin` on a human event, `head` on a human message, `suggests` on a
human opening or message,
and any `agent-thread-seen` by ai.

`origin` `{thread, message}` (two lowercase ULIDs, ai only; since
2026-11-15) is the request an agent message came from: the reviewer's
message the agent was answering when it called MCP `open`. It sits on the
event that carries the message: `agent-thread-opened` for a conversation
the agent opened (its text is the first message), `agent-message` for one
it continued (a GitHub thread that already had a conversation). It
replaces the earlier `origin: {request}` text, which nothing wrote; readers
drop an event with that shape. The fold drops an origin unless its
`thread` folds to a thread (an alias counts as its first opening) and its
`message` is a human message there. "Started N" on a request message is
folded from the origins on read (`startedBy`), never stored.

- **Write rule**, enforced on write and on read: the agent may open a
  thread and answer in one, never resolve one; an `agent-thread-resolved`
  by ai is skipped by readers, and so is an ai-opened thread without its
  `agent`. Only a human has seen a thread: `agent-thread-seen` by ai is
  refused on write and skipped on read, so nothing automatic can make an
  answer look seen. Only the reviewer posts to GitHub:
  `agent-comment-posted` by ai is refused on write and skipped on read
  (CAR-83, since 2026-11-16). It is written after GitHub took the comment,
  once per block (the store writes nothing for a block already recorded).
  The review conversation is the reviewer's to open: an
  `agent-thread-opened` by ai with a `review` anchor is refused on write
  and skipped on read. Only a human links one to a GitHub thread
  (`agent-thread-linked`, the same rule).
- **The review conversation** (`anchor: {subject: "review"}`, spec
  `docs/superpowers/specs/2026-11-13-review-conversation-design.md`): one
  agent conversation about the whole review, with no path or commit. At
  most one per review: the store refuses a second opening (the route
  answers 409 naming the one there; a resend of the same `clientId`
  returns it), and on read later review openings fold into the first, as
  for a GitHub thread (below), so a race or a hand-edited ref never shows
  two. Never resolved: the host refuses the resolve (409) and the fold
  ignores any `agent-thread-resolved` for it, so it always counts as open
  for the waiting rules (`isAgentQuestion`). Placement, the code window
  and the GitHub join skip it.
- **Fold:** deduplicate by `id`, sort by `(ts, id)`. Threads in the order
  they were opened; the opening text is the first message. A thread waits
  while a human message has no answer: one comes after the last answer's
  `replyTo` (the last human message its prompt included), or, for an
  answer without `replyTo`, after that answer; with no answer, any human
  message waits (an agent-opened one doesn't until the reviewer replies).
  An ai message with an `origin` is not an answer: the rule skips it, so a
  question waiting on a thread stays waiting when the agent adds an origin
  message there (principle 8). A reply sent while its thread's turn runs is stamped
  before the answer, so `replyTo` is what keeps it waiting, across
  restarts; resolved is the last `agent-thread-resolved`'s
  word, false before any. Messages and resolves of a thread never opened
  are dropped. New events are stamped after the ref's newest.
  **One conversation per GitHub thread, one review conversation:** openings
  whose `thread` anchors name the same GitHub thread, and openings with a
  `review` anchor, fold into the first one (its `id` stays): a
  later opening's text joins as a message in `(ts, id)` order, and
  messages, seen marks and resolves written under its own thread id join
  too. `seenUpTo` is the `upTo` furthest along in the thread's messages (an
  older mark written later does not move it back; an `upTo` the fold
  doesn't hold counts for nothing); `unread` is an ai message after it, or
  any ai message when there is none. An ai-opened thread is unread until
  seen; the store writes no `agent-thread-seen` when the thread is already
  seen up to there or later. `agent-thread-resolved` folds as ever for a
  thread anchor; whether it counts is the GitHub join's call.
  `agent-comment-posted` folds onto its message as `posted: [{block, url,
  at, text}]` (by block; the first record of a block wins), only onto an
  ai message the thread holds; any other is dropped. A record on a
  `line` or `file` conversation also joins it to the GitHub thread its
  block started (CAR-236): the fold reads it as a `thread` anchor on the
  first such record's `github.thread` (with the lines it was asked on),
  so it is that thread's conversation (later openings on that thread fold
  into it, and the GitHub join resolves and places it by that thread). The
  fold keeps where it was asked and every thread its blocks started, in
  record order: the GitHub join puts it on the first one still live, and
  back where it was asked when none is (an orphan) or while GitHub can't
  be read (`githubUnknown`). A thread another conversation was already
  opened on stays that one's. Derived on read only: no event records the
  join, so conversations posted before it join too. Its threads are
  ordered by when GitHub took each comment (the link's
  `#discussion_r<id>`, GitHub's increasing id), not by when the record was
  written: a record that failed is written on a later load. The page gets
  the thread it's on and where it was asked (`joined`), and placements
  trace it where it was asked, so a view that doesn't list its thread
  (an earlier patch set, or GitHub's threads failed) shows it there.

  **Links:** an `agent-thread-linked` turns a span conversation (`line` or
  `file`) into that GitHub thread's: its anchor becomes a `thread` anchor
  on the same span (path, commit, sides and lines; no columns), folded on
  read, never stored as state. Its id and every message stay; later
  openings on that GitHub thread join it as above. The fold drops a link
  of a thread never opened, a second link of a conversation (the first
  wins), and a link onto a GitHub thread that already has a conversation
  (that conversation came first; the linked one stays on its span, still
  listed). Only a human links: by ai is refused on write and skipped on
  read. The server writes it only after GitHub has the new thread (POST
  `threads` with `agentThread`, and on its resend, which writes nothing
  new), and only when the posted span is the conversation's (path,
  commit, sides and lines); a refused post links nothing, and a link the
  server won't write leaves the conversation on its span, the answer's
  `agentLinkProblem` saying why on its card. A draft moved to a new head
  drops its `agentThread`. If the GitHub thread goes, the
  conversation is an orphan on its recorded span, as any thread
  conversation is. One event per link, measured 2026-11-16 with a
  28-character node id: a 241-byte commit message, a 416-byte commit
  object (uncompressed; the tree is the shared empty one). Nothing else
  is stored: the new anchor is folded from the old one.
- **Resends:** a human's question carries the page's `clientId` in
  `details` (informational: the fold ignores it). The store remembers the
  ones in the ref and the ones it wrote, so Ask pressed twice, or resent
  after a server restart, writes one thread; a message's `clientId` counts
  only on its own thread. The agent's `open` may carry a key
  (`details.key`): an opening with a key already in the ref returns that
  thread, and an origin message with a key already written to that thread
  is not written again; agent keys and human `clientId`s never match each
  other. The dedupe and the timestamp order hold within
  one store, so the server keeps one store per review and reviewer.
- **Caps:** the writer cuts a text at 32 KiB of UTF-8 (`MAX_AGENT_TEXT`, on
  a code point) and flags it `truncated`, and keeps an activity list's first 50 entries, fewer if
  its JSON passes 4 KiB. Readers skip an event
  whose text is over 32 KiB or whose activity has more than 50 entries; the
  4 KiB byte cap is the writer's alone. The anchor's code is computed from the clone on read, never stored.
- **Privacy:** the threads are the reviewer's own (not secret, only
  theirs). Never pushed; like the inbox, when sync arrives the ref stays
  local unless the reviewer turns it on (GitDB 20): a future push pushes
  only the allow-listed `progress` and `patchsets/*` ("Sync with the
  remote"), never `agent/`.
- **Size**, measured 2026-11-11 (`pnpm tsx scripts/measure-agent-ref.ts`, a
  4-core machine, load ~1; CPU is carbonless's process plus its git
  children). Format with thread anchors, a `view` on every human message, a
  `head` on every answer and one `agent-thread-seen` per answer (2026-11-07,
  before these: 804 KiB loose, 139 KiB packed):

  | Measure | Value |
  |---|---|
  | Events | 50 GitHub-thread conversations × 4 messages of 2 KiB of prose (200 message commits + 100 seen, 400 KiB of text) |
  | Loose size | 1204 KiB |
  | Packed size (`git gc`) | 163 KiB |
  | One append to the full ref (median of 9) | 27 ms wall; CPU 16 ms + 20 ms git |
  | Cold `read()`, loose (median of 9) | 15 ms wall; CPU 12 ms + 10 ms git |
  | Cold `read()`, packed (median of 9) | 14 ms wall; CPU 8 ms + 10 ms git |

  Well inside the bounds set for it (an append under 100 ms of CPU, a cold
  fold under 200 ms, under 300 KiB packed), so texts stay in commit
  messages; moving long ones to tree blobs (GitDB 6) is the fallback. The
  ref is compacted with the rest of the review once its PR is over
  ("Compaction"). The 100 seen events add 100 commits' worth
  of git objects (loose size) but little packed.

  The review conversation, measured 2026-11-15 (`pnpm tsx
  scripts/measure-agent-ref.ts --review`, same 4-core machine under load
  ~23, so the times are pessimistic): one conversation of 20 messages of
  2 KiB of prose (10 human with a `view`, 10 answers through MCP, no
  `head`) and one seen per answer, 30 commits, 40 KiB of text:

  | Measure | Value |
  |---|---|
  | Loose size | 124 KiB |
  | Packed size (`git gc`) | 30 KiB |
  | One append (median of 9) | 21 ms wall; CPU 9 ms + 10 ms git |
  | Cold `read()`, loose or packed (median of 9) | 7 ms wall; CPU 4 ms |

  It adds to a review what one long agent thread does; the format (one
  more anchor subject, no new event kind, no new ref) changes nothing else.

## Glossary ref

The reviewer's personal glossary of a review (CAR-335, spec
`docs/superpowers/specs/2026-11-29-glossary-design.md`): terms with
synonyms and a short definition, written by the reviewer and by their
agent (MCP `define`, `forget`). One ref per reviewer per review, beside
progress and agent threads:

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/glossary
```

Outside `agent/`: the glossary is the reviewer's, not agent data, even
when the agent writes an entry. Written only by this server on the
reviewer's behalf (GitDB 3, 16), events only (GitDB 5), in the commit
format above (empty tree, slug identities, compare-and-swap), by
`src/server/glossary/store.ts`. As of a cutoff and when viewing as
someone else there is no glossary (the routes answer 404); an earlier
patch set's read-only view reads and writes it (it is not review state).

| Type | By | Payload |
|---|---|---|
| `glossary-defined` | human or ai | `entry` (lowercase ULID, new or existing), `term`, `synonyms` (array), `definition`; ai: `agent` `{name, version, via?, machine?}` (required); a human's carries `details.clientId`, and `restore: true` on the reviewer's Undo of a delete |
| `glossary-synonym-added` | human | `entry`, `synonym`; may carry `details.clientId` |
| `glossary-synonym-removed` | human | `entry`, `synonym` (the stored spelling); may carry `details.clientId` |
| `glossary-deleted` | human or ai | `entry`; ai: `agent` (required) |

- **Fold** (`foldGlossary`): events deduplicated by id and sorted by
  (ts, id). The latest `glossary-defined` of an entry sets its term,
  synonyms, definition and `by` (so a human define takes an agent's entry
  over, and an agent define takes it back); synonym events add or remove
  on top of it in order (compared normalized: `role_map` is `RoleMap`); a
  delete hides the entry until a later define of its id. There is no
  restore event: Undo and the agent's restore are a define with the
  entry's id and content. The reviewer's Undo carries `restore: true`:
  the entry comes back as it was, keeping the `by` it had when deleted
  (an agent's entry stays the agent's); a restore of an entry that isn't
  deleted is refused on write (400 `not-deleted`) and dropped on read; one
  whose term, synonyms or definition differ from what was deleted is
  refused on write (400 `restore-changed`) and folded as the reviewer's
  on read; only a human define may carry it. Events for an entry not live are
  dropped.
  Deleted entries stay in the history, so a later history view can list
  them without a format change.
- **Limits** (`GLOSSARY_LIMITS`, `src/shared/glossary.ts`): term and each
  synonym 1–100 characters with at least one letter or digit, at most 20
  synonyms, a definition at most 2,000 characters, at most 500 live
  entries, and no two live entries sharing a normalized term or synonym.
  Refused on write (the API's 400, MCP's `glossary-limit`, naming the
  limit and the length sent), never truncated. Readers drop an event over
  a length limit, a define that would make a 501st live entry or claim
  another live entry's name, and a synonym added past 20 or onto another
  entry's name.
- **Writes:** one store per review and reviewer (`Session`), one write at
  a time, each built on the tip it read (`RefStore.appendBuilt`), so the
  limits and the collision check hold across servers. A human clientId
  already in the ref writes nothing (one stored for another entry is
  refused: 400 `client-id-reused`); nor does a define with the content
  and author the entry already has, a synonym it already has, removing
  one it lacks, or deleting a deleted entry. The writer trims names and
  strips control characters and bidi embeddings, overrides and isolates
  (U+202A–202E, U+2066–2069); U+2028/2029 become a space in a name and a
  newline in a definition (which keeps newlines and tabs). Readers don't
  strip them again: an older or hand-written event keeps its characters,
  and the page renders them as text only.
- **Privacy:** personal (owner, 2026-11-29: "A glossary should be personal
  unless explicitly shared"). Never pushed, never fetched: sync's push and
  fetch are an allow-list that leaves it out ("Sync with the remote").
- **Revision:** the ref's tip (`""` before the first write) rides on the
  polled agent status as `glossaryRev`, so the agent's writes reach an
  open page without a push channel. With books in use it is a digest of
  this ref's tip and each used book's ("Books").
- **Size**, measured 2026-11-29 (a scratch script driving `GlossaryStore`
  on a bare repo; this machine, loaded): 30 entries with a 300-character
  definition and two synonyms each (10 by the agent), then 10 redefines, 5
  synonyms added, 3 removed and 2 deletes: 50 commits.

  | Measure | Value |
  |---|---|
  | Raw commit objects (sum of `git cat-file -s`) | 33 KiB |
  | Loose size (`count-objects`, 4 KiB blocks) | 204 KiB |
  | Packed size (`git gc`) | 10 KiB |
  | Cold `readWithRevision()` | 14–16 ms wall |

  It is read when a review opens and when it changes, and compacted with
  the rest of the review once its PR is over ("Compaction").

## Artifacts ref

Files attached to a review (CAR-438, spec
`docs/superpowers/specs/2026-12-04-review-artifacts-design.md`): screenshots,
metrics, reports, each attached to a PR commit (a head or a base) by the
reviewer or their agent (MCP `artifact`, `artifacts`). One ref per reviewer
per review, written by `src/server/artifacts/store.ts`:

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/artifacts
refs/crb/reviews/<review-id>/reviewers/<reviewer>/artifact-pins/<commit>
```

**A departure from GitDB 6.** Every other event ref keeps the tree empty and
the data in the message. This one's commits carry a tree, because the content
is large: the bytes of a version are the blob at `<version-id>/<path>` (the
version id is the attach event's lowercase ULID; the path is the attached path,
safe segments only, at most 200 characters). Reasons: the blobs stay
reachable and fetchable with the ref, an unchanged file is stored once by
git's object store, and a pack deltifies a file's versions. The events
themselves stay in the message, as everywhere. GitDB 6 names this case under
"Reconsider when" (a single event carries large content).

| Type | By | Payload |
|---|---|---|
| `artifact-attached` | human, ai or auto | `commit` (the PR commit), `side` (`base` or `head`), `path`, `blob` (OID), `mediaType`, `size`; ai: `agent` `{name, version, via?, machine?}` (required); auto (an import from GitHub, CAR-575): `origin` (required, and only then) |
| `artifact-removed` | human or ai | `version` (the id of an `artifact-attached`); ai: `agent` |
| `artifact-sync` | human only | `path`, `on` (boolean), `name` (the GitHub name it syncs as) |
| `artifact-linked` | auto only | `name`, `number` (the artifact's number on the PR) |
| `artifact-asset` | auto only | `blob` (OID), `asset` (a GitHub user-attachments id holding the blob's bytes) |

- **Imports from GitHub** (CAR-575, "GitHub artifacts (pull)" in the spec): the
  PR's artifacts on GitHub are written into the viewer's own artifacts ref as
  ordinary versions, by `auto` (the engine; an event from before this field
  reads as nothing to an older crb, which does not take `auto` here), each with
  an `origin` `{source: "github", number, creator, version, actor, at, name,
  type, commit}`: the artifact's number on the PR (never reused), its creator,
  the version's number, who made it, GitHub's time, the artifact's name and
  type (`generic` or `embedded_html`), and the commit GitHub names (a label
  only: GitHub never checks it). `(number, version)` is the idempotency key: a
  pull imports a version once, however often it runs, and a version the
  reviewer removed is never brought back. The path is
  `github/<creator>/<name>` plus `.md` (`generic`) or `.html`
  (`embedded_html`), side `head`, media type `text/markdown` or `text/plain`
  (HTML is stored and shown as source text, never as HTML: the allow-list
  leaves HTML out). The commit is GitHub's when the review's clone holds it,
  else the head at the time (the version is as of when the review first saw
  it). Origin text is GitHub's and untrusted: a creator, actor or name with a
  control or bidi character, or one that cannot be a safe path, is dropped on
  read and skipped on write. The ETag, what was seen and what was skipped are
  the server's memory (in process), not review data; "Removed on GitHub" is
  derived at read time (an imported number the PR's list no longer holds). Two
  reviewers importing the same version show it once (read time, by
  `(number, version)`).
- **Sync links** (CAR-613, "GitHub artifacts (push)" in the spec): the
  reviewer's toggle on a path is an `artifact-sync` event in the same ref,
  written only by the reviewer's click (`human`; an agent's or `auto`'s is
  dropped on read and refused on write: nothing but the reviewer makes a file
  visible on GitHub). The latest per path wins; `name` is the GitHub name it
  syncs as, chosen when it is first turned on and kept after (so a path's
  GitHub artifact never changes), its base side syncing as
  `githubBaseName(name)` (`report - base.md`). `artifact-linked` records a
  name's artifact number once a push or a read has learned it (`auto` only;
  the latest per name wins: an artifact deleted on GitHub and pushed again
  gets a new number). Every name ever linked, on or off, is the viewer's own
  on GitHub: the pull never imports a version of an artifact of the viewer's
  login with such a name or number whose text is one of the viewer's own
  versions of their synced paths (it is that link's GitHub side; any other
  text, an edit on GitHub, imports as usual), and such an import made before
  the link reached this machine is not shown beside its file. Why
  here, in the artifacts ref (`docs/gitdb-design-principles.md`): it is the
  reviewer's own data about their own files (principle 1: one writer per
  ref), it must reach their other machines with the files it belongs to (the
  toggle is the same everywhere: a cache would not travel), and it is a few
  events of a few dozen bytes (principle 5: append-only, folded on read; no
  tree change, so each is one small commit and no new ref). What each push is
  doing (pushing, failed, retrying) is the server's memory, not review data:
  each push reconciles against GitHub, so there is no outbox to keep.
- **Uploaded images** (CAR-623): `artifact-asset` records a GitHub asset that
  holds an image blob: the one it was uploaded as (written after the upload and
  before the artifact is), one GitHub's artifact was found showing, or the one
  an imported image of the viewer's own came from. A blob may have several (two
  machines); any of them counts, the latest is the one written to GitHub. An
  upload can't be deleted, so a retry, a restart, or off and on again
  reuses it. It is in this ref for the same reasons
  as the links: the reviewer's own data, needed wherever the toggle is. Only
  the id is stored, never a URL. It also tells a pull which GitHub bodies are
  the reviewer's own images.
- **Order of imports**: the versions of one GitHub artifact are ordered by
  GitHub's version numbers. A version imported later than a newer one (its
  image failed before) is dated a millisecond under it when the events are
  folded; the events themselves are as written.
- **Imported images** (CAR-623): an artifact that is just one attachment
  image, named as an image, is downloaded and stored as that image file
  (`github/<creator>/<name>`, no extension added), within the same caps as any
  import. An image a Markdown artifact links is **not** stored: the view asks
  `crb serve`, which fetches it with `gh`, and only the browser caches it.
- **Size of an image**, measured 2026-12-30: two different 1280×800
  screenshots (151 and 152 KiB PNG) added to a bare repo as an import writes
  them, repacked after each: +122 and +124 KiB, about 80% of the file. Git
  barely compresses a PNG and finds no delta between two screenshots, so an
  image costs its size: the caps (5 MiB a file, 10 MiB of imports, 25 MiB of
  the reviewer's own) bound it, and they are only in the review's own refs.
  An `artifact-asset` event adds about 0.3 KiB.
- **Fold:** events deduplicated by id and sorted by (ts, id). An attach counts
  only when the ref's tip tree holds that blob, with that size, at
  `<id>/<path>`: a missing or mismatched file drops the version (it is never
  invented). A removed version stays in the history.
- **Limits** (`ARTIFACT_LIMITS`, `src/shared/artifacts.ts`): path 200
  characters, a segment 100, a file 5 MiB, 25 MiB per reviewer per review
  (summed over one artifacts ref's attaches, so a review with several
  attachers can hold more; imports from GitHub count apart, up to
  `importBytes` 10 MiB and 300 versions, so they never take room from the
  reviewer's own uploads; at most 20 distinct claimed commits are pinned, the
  rest go on the head). A removed version still counts toward it: its
  blob stays in the tip tree (a remove adds no file and drops none), and
  compaction keeps that tree. A media type from the extension's allow-list
  only (raster images, SVG, Markdown, plain text, JSON, CSV), and the bytes
  must match it. Refused on write, never truncated.
- **Pins:** the commit an artifact is attached to is pinned by
  `artifact-pins/<commit>`, written with the attach (`RefStore.appendBuilt`
  `pins`), so it survives a force-push and `git gc`, as a patch set's pins do
  (never compacted, never in `EVENT_REF`).
- **Compaction** keeps the trees: the artifacts ref compacts to one root
  commit holding every event line and the tip's tree, so no blob is lost
  ("Compaction").
- **Marks** on artifact lines are `line-marks` events in the reviewer's own
  progress ref, under the fixed snapshot id `artifacts` (never a patch set's
  64-hex revision, so the Files fold, patch-set numbering and old crbs ignore
  them). A file path in such an event names a version pair:
  `<before version id or ->..<after version id or ->/<attached path>`. Versions
  are immutable, so a mark always names fixed content; a new version gives a
  new key that starts unmarked until a carry fills it.
- **The since view's marks** (principle 9; Files changed's since view on patch set *n*) are
  `line-marks` events under a second fixed snapshot id, `artifacts-since`.
  The since view's files are version pairs too, one per path and side: the
  version shown at the reviewer's patch set *n* (resolved on its snapshot
  from the versions attached before their next patch set started, carrying
  only from their earlier patch sets and those versions' commits) against
  the one shown now. Kept apart from the full
  view's marks, as Files keeps its since-only pieces' `since-lines-state`
  apart: neither id's marks
  count, carry or show in the other view, even where both views show the
  same pair (an artifact added since *n*, with no base side). One id serves
  every *n*: a pair names its content, so the same two versions are the same
  lines from any patch set. Carries, checks and the fail-closed rules are the
  full view's, within that id. A side the same at both ends is listed as
  unchanged with nothing to read, and never counted as a file.
- **Clusters are Files' own** (CAR-438, artifacts are files of Files
  changed's page): an artifact pair's diff is cut as a PR file's is, at whitespace-only
  runs and, for Markdown under the size cap, at its blocks (`cutClusters`),
  and its cluster keys are Files' `clusterKeys` of the pair key. Marks made
  before this cut (unreleased, PR #388's branch only) name keys no cluster
  has any more and read unreviewed: the safe direction, nothing migrated.
- **Carries of marks are computed at read time**, never stored: the content
  alone decides them (the same rules as Files: same change of the same
  attached path, or lines the blob diff leaves alone; an untick stops the
  walk; a carried mark never feeds another), each verified by its content
  hash. Two accepted deviations from Files: **no rename rule** (the attached
  path is the artifact's identity; another path is another artifact and
  nothing carries to it, the safe direction), and **carries are not stored**
  (no `marks-carried` event, no write on view, no race). Both fail closed
  (principle 2): a mark that can't be shown to apply stays unreviewed.
  A carry that applies is still never a mark (the owner, 2026-12-07: "any
  carried over artifact should have this state, until marked as reviewed
  again"): every carried line, reviewed or crossed off at its source, reads
  **Inconclusive review** (`ClusterView.inconclusiveLines`, yellow), counts
  unreviewed in Files changed's progress and apart in `ArtifactsView.inconclusive`,
  and a carry needs no new state in storage. The reviewer's mark on it, whole
  or by lines, writes their own mark over the carry (`artifactWrite` writes
  against their own marks alone). Files' carries are unchanged.
- **Carry-forward of the files themselves** ("Possibly outdated") is also read
  time: a side with no version on the current commit shows the newest version
  from an earlier head or base of the review, badged.
- **Privacy and sync:** the artifacts ref and its pins are shared (an
  allow-list entry in "Sync with the remote"; the glossary stays excluded).
  What reaches the PR's GitHub artifacts is only what the reviewer turned
  sync on for (`artifact-sync`), from then on.
- **Size**, measured 2026-12-07 (a scratch script driving `ArtifactStore` on a
  bare repo; this machine, loaded): 10 attachments of a distinct 50 KiB text
  file (log-like lines), then 3 versions of a 200 KiB text file with a line
  changed each time: 13 commits, one pin ref (one commit), 1.07 MiB of payload.

  | Measure | Value |
  |---|---|
  | Raw objects (sum of `git cat-file -s`, 67 objects) | 1,112 KiB |
  | Loose size (`count-objects`, 4 KiB blocks) | 620 KiB |
  | Packed size (`git gc --aggressive`) | 199 KiB |
  | Cold `read()` of the 13 versions | 11 ms wall |

  The packed figure is for compressible text; an image or already-compressed
  file stores at its own size. Three versions of one file cost one blob each
  before `gc` and a delta after.

  **Against the target.** The "about 50 KiB per typical review" target
  (Constraints) covers review *state*: events, marks, pins. This is a
  departure for artifacts, named as one: the payload is the reviewer's own
  content, so it is bounded by the 25 MiB per-reviewer-per-review limit, not by
  that target (199 KiB packed above is about 4x it). What the format itself
  adds is small, measured the same way (`git gc`, packed `size-pack`):

  | Case | Value |
  |---|---|
  | Fixed cost of an attachment, no payload (10 one-byte files: 31 objects, 2 refs) | 4 KiB packed, about 0.4 KiB each (132 KiB loose, 4 KiB blocks) |
  | A typical review: two 60 KiB PNGs (incompressible) and a 2 KiB report | 122 KiB packed for 122 KiB of payload: the payload, plus almost nothing |
  | A review with no artifacts | no ref, no object: reading an empty store writes nothing (no write on view) |

  **Imports from GitHub** (CAR-575), measured 2026-12-20 the same way (a scratch
  script, `importVersions` on a bare repo, `git gc --prune=now`, `size-pack`):

  | Case | Value |
  |---|---|
  | A typical PR: Copilot's 4.7 KB summary, a 1.5 KB and a 1.7 KB version of an assessment, a 30 KB CI report (4 versions, 38 KB of Markdown) | +5 KiB packed, one commit, the artifacts ref and one pin ref |
  | A heavy one: three 1 MiB HTML pages of base64 images (incompressible) | +692 KiB packed: the payload, plus almost nothing |
  | Fixed cost, no payload: 10 one-byte imports in one commit | 3 KiB packed, no ref of their own |
  | Cold `read()` of 17 versions | 13 ms wall |

  Imports are capped (`ARTIFACT_LIMITS`): 10 MiB and 300 versions per review, 30
  artifacts, the newest 10 versions of each per pull, 5 MiB a file, 20 distinct
  claimed commits pinned (the rest on the head); what is over is listed as
  skipped with why, never dropped silently. A review of a PR with no
  artifacts on GitHub writes nothing (no ref, no object).

  **Sync links** (CAR-613), measured 2026-12-21 the same way (a scratch
  script, `setSync` and `link` on a bare repo after the attaches,
  `git gc --prune=now`, `size-pack`):

  | Case | Value |
  |---|---|
  | A typical review: 2 Markdown files turned on once, each linked | +1 KiB packed (16 KiB loose), no new ref |
  | A heavy one: 20 files, each toggled 10 times, each linked (220 events) | +30 KiB packed, no new ref |
  | Cold `links()` of the heavy one | 4 ms wall |

  An event per click (a toggle that changes nothing writes nothing) and one
  per number learned, each a commit with the tip's tree: no blob, no tree, no
  pin.

  Method (a scratch script, not kept): a bare repo from `createBareRepo`, a
  `RefStore` and an `ArtifactStore` for one review and slug, one commit to pin;
  `attach` each file, `git count-objects -v` (loose), `git gc --prune=now`,
  `git count-objects -v` again (`size-pack`), `git for-each-ref refs/crb`
  before and after. Re-run it when the format changes.
  Nothing here is on a path of everyday git: the objects hang off the review's
  own refs only (principle 3).
## Books

Glossary books (CAR-377, spec
`docs/superpowers/specs/2026-12-01-glossary-books-design.md`): named sets
of glossary entries that belong to the user, not to a repo, used (the same
book, never a copy) by any review they add them to.

```
$XDG_STATE_HOME/carbonless/books.git      one bare repo per user, created on the first book
  refs/crb/books/<book-id>                one per book (lowercase ULID)
```

- **Where:** outside every clone, beside the server's state
  (`booksRepoDir()`). This departs from GitDB 2 (one repository): books
  belong to the user, across repos (`docs/gitdb-design-principles.md`).
  Partial failure across the two repos is designed in (below). The repo
  has no remote: never pushed, never fetched. Sharing a book (CAR-381) can
  push one book's ref later.
- **A book's ref** holds the glossary's own events (`glossary-defined`,
  `glossary-synonym-added`, `glossary-synonym-removed`,
  `glossary-deleted` = "out of this book"), in the same commit format,
  plus:

  | Type | By | Payload |
  |---|---|---|
  | `book-named` | human or ai | `name` (1–60 characters); the first creates the book, a later one renames it; ai: `agent` (required) |
  | `book-deleted` | human or ai | none; the book is gone from every review until a `book-restored` |
  | `book-restored` | human or ai | none: the Undo of a delete |

  A ref with no `book-named` isn't a book, nor is one under
  `refs/crb/books/` whose name isn't a lowercase ULID. Names are cleaned
  like terms (one line, control and bidi characters stripped) on write and
  again on read (a name left empty names nothing), and compared
  case-, width- and space-insensitively (`bookKey`); "This review" and
  "review" are refused (the MCP's names for This review). At most 100 live
  books with unique names: refused on write (`glossary-limit`); on read a
  later book (by id) whose name is taken, or a 101st, is dropped.
- **A review's books:** the review's glossary ref gains
  `glossary-book-added { book }` and `glossary-book-removed { book }`
  (human or ai, ai with `agent`). The fold's list of used books, in the
  order added (a re-add goes last), is the clash precedence.
- **One entry, several refs:** an entry is in This review (the review's
  own ref) or in one or more books, with the same entry id in each.
  - **Writing** (`src/server/glossary/compose.ts`): an edit (define,
    synonym, delete) is written to every ref holding the entry live, books
    the review doesn't use and deleted books included; the entry → books
    index is rebuilt from the book refs on each read (cached by tip),
    never trusted over them. Every write goes in this order:
    1. check every target ref first (its 500 entries, no other entry's
       name in it) and the 2,000 cap for the books it will add, so a
       refusal writes nothing and only a transient failure can leave refs
       apart;
    2. add to the review the books the caller named (`books` of a define,
       the book filed into), and never the entry's other books;
    3. write the entry's new place;
    4. delete it from its old place.
    So filing writes the book first, then the delete out of This review;
    × on its last book writes This review first, then the delete out of
    the book. A failure in between shows the entry twice (the same id,
    merged), never zero times. File, unfile and delete leave a deleted
    book's copy, so the book's Undo brings the entry back with it. A copy keeps
    the entry's author (an agent's stays `ai`, with its agent). A review's
    own ref is written only for its own entries and its book list. A book
    whose read failed is not in the index: an edit then misses it, and
    once it reads again a review using only it shows the older text until
    the next edit.
  - **Reading:** a review that uses no book reads only its own ref and
    never touches the books repo. One that uses books reads its own ref,
    then one `for-each-ref` over every book's ref and one `git log` (for
    books whose tip moved) on the books repo. That is a departure from the
    spec's "reads only the books it uses": an entry's chips name every
    live book that holds it, which needs the index. The cost stays in the
    user's books repo, never a clone's everyday git. A books repo that
    can't be read leaves the review's own entries and shows each used
    book as failed. Edits and deletes of This review's own entries still
    work; other writes refuse with 503 `books-unavailable` (a short
    message: git's, which names local paths, stays in the server). Per ref
    the fold is the glossary's; across refs an entry's content is the one
    whose latest kept event is newest by (ts, id), so a partial fan-out
    heals wherever both refs are read. An entry is in a book while that
    book's ref has it live. A deleted or missing book is absent; one whose
    history can't be read shows as failed (`state: "error"`) and adds no
    entries.
  - **Clashes:** two entries sharing a normalized term or synonym across
    books: the one from the first source (This review, then books in the
    order added) shows, and the other is listed as hidden behind it.
  - **Cap:** a review shows at most 2,000 entries (shown and hidden).
    Adding a book past it is refused, whether by Add book, a define into
    the book, a filing or an Undo, and so is a new entry. Growth from
    elsewhere, or two adds at once (the check isn't compare-and-swap),
    leaves out the lowest-precedence entries, counted on their book
    (`dropped`).
- **Revision:** `glossaryRev` and GET glossary's `revision` are this
  review's ref tip with no book in use, else a SHA-256 of it and each used
  book's tip (tips read before contents, so a write in between moves the
  next poll). An edit from another review reaches an open page on its
  next poll. A change to a book the review doesn't use (renamed, deleted,
  or an entry filed into it elsewhere) doesn't move it, so a chip naming
  that book can be stale until the next change that does.
- **Upkeep:** no clone's maintenance reaches the books repo. Every 50
  writes the server counts its loose objects and, past 1,000, packs them
  (`git repack -d`, `git prune-packed`), in the background after the
  write, never inside its request.
- **Size**, measured 2026-12-02 (a scratch script driving `ReviewGlossary`
  and `BookStore` on bare repos; this machine, loaded): one book with 30
  entries, a 300-character definition and two synonyms each (10 by the
  agent), then 10 redefines, 5 synonyms added, 3 removed and 2 deletes:
  51 commits in the book's ref, one in the review's.

  | Measure | Value |
  |---|---|
  | Book ref: raw commit objects (sum of `git cat-file -s`) | 33 KiB |
  | Book ref: loose size (`count-objects`, 4 KiB blocks) | 208 KiB |
  | Book ref: packed size (`git gc`) | 10 KiB |
  | Review ref's `glossary-book-added` commit | 305 bytes |
  | Cold `ReviewGlossary.read()` (review ref + one book) | 22–25 ms wall |
  | `revision()` (the poll) | 5 ms wall |

  A book is the same size as a review's glossary of the same entries; a
  review using books adds one small commit per add or remove. Nothing in
  any clone grows with books.

## Chapters ref

The reviewer's split of a review into chapters (CAR-34, spec
`docs/superpowers/specs/2026-12-14-review-chapters-design.md`): an
ordered tree of chapters, two levels deep, each with a title, an intro
and the rows it holds, plus an overview and a flow. An agent records it
through the MCP chapters tools (CAR-536); the reviewer's hand edits use
the same events, by `human` (CAR-539): "Move to chapter" and its Undo are
a `rows-placed` each (`POST /api/r/:id/chapters/place`, as `place_lines`
takes it), "Remove chapters" a `chapters-set` with no chapters (`DELETE
/api/r/:id/chapters`). Both are refused, as a mark is, once the review
takes no writes, and on a head or patch set other than the session's.
Each `human` change to a split counts as one of its `corrections`. One ref per reviewer per review, beside the glossary:

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/chapters
```

- **Its own ref.** A split is the reviewer's agent's prose about the
  code, personal as the glossary is, and `progress` is on sync's push
  list. GitDB 3 says to split refs by writer, not by kind of data, unless
  the data has a different fetch pattern: this data is never pushed or
  fetched, so it gets its own ref, on sync's allow-list for neither
  ("Sync with the remote"). Written only by this server on the reviewer's
  behalf (GitDB 3, 16), events only (GitDB 5), in the commit format above
  (empty tree, slug identities, compare-and-swap), by
  `src/server/chapters/store.ts`. A review that never had a split has no
  chapters ref. As of a cutoff, in an earlier review and when viewing as
  someone else there are no chapters.
- **The two folds never meet.** The progress fold drops every chapters
  event before it compares ids, and the chapters fold drops every other
  event the same way. So an event forged into the wrong ref can't take a
  real one's place by sharing its id. A chapters event is also never
  activity (`isActivity`): it doesn't count as the reviewer's last action.
- **Revision:** the ref's tip (`""` before the first write) rides on the
  polled agent status as `chaptersRev`, as `glossaryRev` does. It is the
  tip, not a counter, so it still moves after a restart.

**Rows.** A split names rows, never a mark. A row is a changed line of a
patch set, named by file, side and line number, as line marks name them
("Line marks"): `old` lines numbered in the patch set's merge base, `new`
lines in its head, a file-level change (a mode, a binary file, a pure
rename) as old-side line 0, ranges half-open. A file entry is `{path,
old?, new?, test?}` with at least one side, each a non-empty range set
(new-side lines from 1). A side with more ranges than one range set
takes (`MAX_RANGES`, 1,000) is spread over several entries of the same
path, which every reader unions. Nothing stored names a function or a hunk: the
tools' entries (`whole`, inclusive ranges with `fileChange` for old-side
line 0, `rest`) become rows when crb writes.

**Events.** Each has `v`, `type`, `id`, `ts`, `by` and `patchset` (the
patch set's snapshot id, as `line-marks` does). An agent's (`by: "ai"`)
names its `agent` `{name, version, via?, machine?}`, required.

| Type | By | Payload |
|---|---|---|
| `chapters-set` | human or ai | `overview` (Markdown), `flow` (`[{step, chapter?}]`), `chapters` (in order: `[{id, parent?, title, intro, closed?, housekeeping?}]`), `holds` (`[{chapter, files: [file entry]}]`). Replaces the patch set's whole split. With no chapters it removes it, and then carries nothing else: one with an overview, a flow or holds is refused on write and dropped on read |
| `chapter-text` | human or ai | `chapter` (an id, or `overview`) and any of `title`, `intro` (for a chapter), `overview`, `flow` (for `overview`) |
| `chapters-arranged` | human or ai | `chapters`: the whole tree in its new order (`[{id, parent?, closed?, housekeeping?, title?, intro?}]`); a new chapter needs a title, and any entry may set its `title` or `intro` (with its author). A chapter left out is deleted |
| `rows-placed` | human or ai | `moves` (`[{chapter, files: [file entry]}]`); `chapter` is an id, or `null` for none (Unplaced) |
| `chapters-carried` | auto | `from` (the predecessor's snapshot id) and `holds`: the patch set's starting rows ("Carry" below) |

Chapter ids are lowercase ULIDs minted by crb; a `parent` names another
entry of the same list that has no parent itself; `housekeeping` is on at
most one chapter, top level, shown last. A flow step's `chapter` is an
id.

**Write rules,** enforced on write and on read (`validateForWrite`,
`parseEvent`), except the byte cap, which is the writer's alone:

- **No mark, anywhere.** A `state`, `lines` or `reviewed` key on the
  event, a chapter, a flow step, a hold, a move or a file entry is refused
  on write and drops the event on read.
- **Who:** `chapters-carried` only by `auto`, the other four only by
  `human` or `ai`, and an `ai` one only with its `agent`.
- **Time:** a chapters event's `ts` is an integer from 0 to 2^47 ms
  (`MAX_CHAPTERS_TS`), well inside what a ULID holds (2^48 - 1): an id
  stamped after it still encodes, and no read that formats a date can
  throw. One past it is refused on write and dropped on read. A write
  stamps after the latest event, so an event at the ceiling is the last
  its ref takes: every later write is refused. Only a hand-written event
  gets there (a clock reads 2^47 ms in the year 6429).
- **Limits** (`CHAPTER_LIMITS`, `src/shared/chapters.ts`, counted in
  UTF-16 units as the glossary's are): 100 chapters, two levels, a title
  of 1 to 120 characters, an intro of at most 2,000, an overview of at
  most 3,000, 30 flow steps of 1 to 120 characters each, 20,000 ranges in
  one event. Refused on write, naming the limit and what was sent, never
  truncated. Dropped on read. These are safety limits: the lengths a text
  should have are the guide's.
- **Byte cap:** a writer also refuses an event over 4 MiB of JSON
  (`MAX_EVENT_BYTES`, as for `line-marks`: a path has no limit of its
  own). A reader has no byte cap.

**Fold** (`foldChapters`, `src/server/chapters/fold.ts`). Per patch set,
in patch set order:

- Patch set 1 starts with no split. A later one starts with the tree and
  texts its predecessor ended with, and no rows; then its own
  `chapters-carried` places the rows it carries (below).
- A patch set's own events apply by `(ts, id)`, then by their JSON text
  where two different events share both, and the first of each id is
  kept: any read order folds the same.
- `chapters-set` replaces everything (with no chapters: no split).
  `chapter-text` sets the fields it carries and who wrote them; for a
  chapter the split doesn't have it does nothing. `chapters-arranged` sets
  the tree; a chapter it leaves out loses its rows, and so does one that
  gains subchapters; an entry for an unknown id without a title drops the
  whole arrange. `rows-placed` gives each row it names to its chapter (or
  to none), the latest winning.
- **Only a chapter without subchapters holds rows.** A hold or a move for
  a chapter that can't hold rows (not in the tree, or with subchapters) is
  not read: in a set or a carry its rows are held by none, and in a
  placement they stay where they were. It takes no row from the chapter
  that holds it, sets no test mark, and doesn't count toward "named for
  two". A placement none of whose moves is read changes nothing and is no
  correction.
- **One chapter per row.** A row that one event gives to two chapters, or
  to a chapter and to none, is held by neither (and loses the chapter it
  had).
- **The test mark:** a file's part in a chapter is test code once an
  event gives the chapter rows of the file with `test`, and stays so
  while the chapter holds a row of the file. It goes when the chapter
  holds none.
- A chapter lists its files in the order they first appeared in it: a
  file new to it goes last, in the order its event lists that chapter's
  files. Every text keeps who wrote it last (`human` or `ai`
  with the agent), on which patch set, and when. The reviewer's events
  that apply since the latest set, earlier patch sets' included, are its
  corrections; a set starts the count at 0, the reviewer's own too. A set
  refused for want of `replace` says how many it would replace.

**Reading** (`parseEvent`, `foldChapters`, `readSplit`). The fold is
checked against the patch set's diff, so a bad event can't take a row out
of the review: a row no chapter validly holds is Unplaced, and a missing
or corrupt event leaves its rows where the events before it put them:

- An event that doesn't parse, passes a limit or a tree rule, has a `ts`
  past the ceiling, carries a mark field, is an `ai` one without `agent`,
  or names a patch set the review doesn't have is dropped. So is a
  `chapters-carried` by anyone but `auto`, any other event by `auto`, and
  every `chapters-carried` of a patch set after its first.
- A carry applies only from the predecessor (`from`), only onto a split,
  and before the patch set's other events wherever it sorts. A patch set
  that has chapters events but no carry that applies starts with no row
  placed.
- A held row that is not a changed row of the patch set is dropped, and
  a path the diff lacks is dropped whole: no line can be invented.
- A chapter id listed twice reads once (the first). A hold for a chapter
  that can't hold rows is not read. A row two chapters hold is held by
  neither. A flow step whose chapter is gone keeps its text, without the
  chapter.
- **Unplaced is computed, never stored:** the diff's rows minus the rows
  a chapter holds, one entry per file in the diff's order. Held and
  unplaced rows together are every changed row of the diff, each once.
  Counts are lines as `progress` counts them: a file-level row counts no
  line, so a split is complete when no file is unplaced, not when two
  numbers are equal. Every reviewed count comes from the head's line
  marks: the split never feeds coverage.
- **The page's shape** (`pageOf`, `src/server/chapters/page.ts`): the
  read split as the page takes it, chapters in order with their numbers,
  subchapters nested under their parent (a parent holds no file), each
  file with its held rows and test mark, each text with who wrote it and
  on which patch set, the flow and the corrections count. It carries no
  Unplaced and no count: the page computes both from the diff it shows,
  so a row the split lost still shows unreviewed.

**Writing** (`ReviewChapters`, `src/server/chapters/review.ts`, one per
session; the MCP tools call it, and the page's read: below). One write at a
time per store, each built on the tip it lands on (`RefStore.appendBuilt`),
events stamped after the tip's:

- **Only on the review's head.** Every write names the `head` commit its
  caller read; any other is refused, naming the head it is now. A
  session that is behind (another crb on the clone started a newer patch
  set) writes nothing, before `head` is compared. Each write is checked
  again inside the write chain, against the tip's events and the session's
  head at that moment, so a chapter deleted in between is refused, never
  written to.
- A write before the first patch set starts it, as a layout edit does.
- **Refused:** a row given to two chapters (found file by file;
  `contested` counts their lines and files exactly, `twice` lists at most
  100), an entry that matches nothing, a limit passed (a set over the
  chapter limit is refused before any entry is resolved), a set on a split
  without `replace`, and a write after which the split would read the same
  ("Nothing to change"). A set's faults name a chapter by its number in
  the call ("1.2"); a placement's name the id. A text equal to the stored
  one is left out, so its author stays.
- **Also refused:** a placement, a text or an arrange on a head with no
  split; a chapter the split doesn't have, or one with subchapters given
  lines (a stored event would only go unread); an arrange that names an
  existing chapter neither in its list nor in `delete` (the stored event
  deletes by omission; the call must say it, so a chapter added in
  between is never deleted unseen), or that leaves none; a set with no
  chapters that carries an overview or a flow, or on a head with no
  split. "Nothing to change" is for a placement, a text and an arrange: a
  set is not compared with the stored split. A refusal, and a dry run
  (`dryRun`, on a set and a placement), start no patch set and store
  nothing.
- The writer stores rows, never ranges wider than the changed lines. It
  trims texts and strips control and bidi characters as the glossary's
  writer does (`cleanName` for a title and a flow step, `cleanDefinition`
  for an intro and the overview), before they are measured.
- No chapters function writes a mark or reads one into a decision.

**The agent's tools** (`src/server/mcp/chaptersTools.ts`): `chapters_guide`,
`chapters`, `set_chapters`, `place_lines`, `edit_chapter` and
`arrange_chapters`. The four that write say they act only when the
reviewer asks and never mark anything; none writes a mark. Each takes a
strict object: an unknown key is refused, never ignored. A schema error,
for every crb tool, names its first 20 issues and how many more. The four
writers' answers are bounded whatever the PR: a list (unplaced files,
`twice`, unmatched entries, faults) carries its first 50 with exact counts
beside it, and each row is cut too. An unmatched entry and a `twice` row
carry the first 3 ranges of a side with the side's count (an entry's path
capped), never the whole; an unplaced row carries the first 20 ranges of
a side, with the count when that side was cut (`chapters` answers every
range).
`edit_chapter` and `arrange_chapters` answer the split's outline;
`chapters` gives the whole split. `chapters` reads the review's head only
(its latest patch set once it has one, else the computed carry: "The
page's read") and says `head.newer` when the PR has a newer head the
reviewer hasn't started. Every text and path in an
answer is cleaned again of control, direction and zero-width characters:
the ref and the PR's paths are read as untrusted. A path is matched as
sent, so a file whose name holds such a character is named with it, not
as shown. An agent's identity read from the ref is cleaned as a join
stores it: name, version and machine at most 80 code points each, with no
control or direction character; `via` kept only as `acp` or `mcp`.
`chapters_guide` answers crb's default guide, or the reviewer's own
(`chapters-guide.md` in crb's config folder), read from that one path only
(a link is followed). With no file it answers the default. A file it
can't use (not a regular file, over 64 KiB, empty, not UTF-8) answers the
default with a note that names the file only. The page shows the split
wherever one exists (there is no switch).

**Carry** (`carryHolds`, `src/server/chapters/carry.ts`). When a patch set
starts and its predecessor has a split, crb computes the carry with the
interdiff's line maps (the `LayoutMap`s a layout is carried with) and
appends it as one `chapters-carried` by `auto`, right after
`patchset-started` (`ReviewChapters.carried()`). The one rule:

- **Kept:** a row of the earlier patch set whose line the maps carry onto
  a changed row of the new one: an added line through the head map, a
  removed line through the base map (none when the base map says none).
  The new row takes the earlier row's chapter, or none if it had none. A
  file the maps don't cover has no kept row. A renamed file's maps are
  keyed by the new path and name the old one, so its kept rows keep their
  chapter under the new path. The file-level row is kept, with its
  chapter, when both files have one. A file's part keeps its test mark
  through the carry, found by the file's earlier path.
- **Between:** a row that is not kept takes a chapter only when the
  nearest kept rows before and after it, among its file's rows in the
  diff's order, are both held by that chapter, and that chapter is not in
  the closed view (its own `closed` flag, or its parent's). They may be
  any distance apart. A kept row that no chapter holds is a neighbour too:
  next to one, nothing is placed. The file-level row is no neighbour: only
  lines are.
- **Every other row is held by none**, so it shows in Unplaced: a row
  before a file's first kept row or after its last, a row between kept
  rows of two chapters, every row of a file with no kept row. Nothing
  else is inferred. With no interdiff the tree and texts stay and every
  row is Unplaced. A chapter's files keep their order; a file new to it
  goes last.
- **One event.** The carry is packed file by file, chapter by chapter in
  order, while the event stays within 20,000 ranges and 4 MiB less 64 KiB
  for the event around the holds (`fitCarry`). A file that doesn't fit is
  skipped (its rows read as Unplaced), and later files that fit are still
  taken. The computed carry and the stored one go through the same
  function, so they are equal.
- **Owed, not guessed.** A patch set with no chapters event of its own,
  whose predecessor has a split (started on another machine, since patch
  sets sync and splits don't, or crb stopped between the two writes),
  reads the same carry computed and not stored (`computed`). Through
  several such patch sets in a row the carry is chained, each from the
  one before; only the head's is ever stored. A read never writes. The
  next write on that patch set stores the owed carry first, in the same
  commit; a `chapters-set`, which replaces the split, owes none and never
  fails for one it can't compute. A carry that can't be computed (a
  predecessor's rows or the line maps don't read) fails the read and
  every other write (`ChaptersCarryError`), and nothing is stored, never
  an empty carry. A carry that fails to store is logged; the next read
  computes it.
- **A head that is no patch set yet** (pushed, not yet started by a mark
  or a write) reads the carry from the latest patch set, computed the
  same way and with `patchset: null`; nothing is stored until a patch set
  starts, and then its carry is the same one. A first review's head, with
  nothing before it, has no split.

**The page's read** (`ReviewChapters.page()`; `GET /api/r/:id/chapters`,
addressed as `/review` is: `patchset=N`, `head=<oid>`, or the review's
head). It answers `{ split }`, `pageOf`'s shape, or `null` when there is
no split, and where there are no chapters (as of a cutoff, as someone
else, an earlier review). It never writes. A patch set's split is what
it was when that patch set ended; a viewed head that is no patch set
answers the computed carry with `patchset: null` and stores nothing. A
carry that can't be computed answers 500 with one sentence (its cause
goes to the server's failure log only), never `split: null`, which would
read as no split. An unknown patch set is refused as `/review` refuses
it, with or without a chapters ref; with no ref no head is resolved and
no git process runs. The tools' `chapters` read goes the same way on the
session's head: on a head that is no patch set it answers what the page
does (the carry with `head.patchset: null` and `split.computed`), or the
same error.

A leaf the push emptied (it held rows when the patch set before ended,
none as the carry left this one) is `emptied` in the page's read, also
on `?patchset=` and `?head=`: computed on read, never stored. Never on
PS1, a parent, or a chapter this patch set's own events emptied.

The since view places a change the push took back by the compared
patch set's split: each `gone` cluster of the re-review answer
(`GET /api/r/:id/rereview`) carries `was`, its rows in that patch set's
own diff against its base, numbered as a chapter's `FileHold` (half-open,
1-based; a side with no lines is the empty range where the cluster sits;
file-level: old `[0, 1]`) with the file's path there. It is computed by
the engine, never stored.

**What a review read says:** every `ReviewView` (the review, a patch
set, a head, and each write's answer) carries `chapters`: `{ rev, split,
splitting? }`, read for the snapshot that answer is about. `rev` is the
ref's tip (`""` with none), `split` whether that snapshot has a split,
`splitting` while the agent's turn is a chapters turn. With no chapters
ref it is `{ rev: "", split: false }` at no git process. Its absence means
the session has no chapters (as of a cutoff, as someone else, an earlier
review).

**Size,** measured 2026-12-16 (`src/server/chapters/size.test.ts`; git
2.53, this machine, loaded; three runs). The shape of the largest split
measured for the design (a stack of five PRs: 40 chapters, 117 files, 509
ranges), rebuilt with invented texts and paths (26.8 KB of texts, 12.0 KB
of holds; the design's were 26.3 and 12.2), as one `chapters-set` by an
agent; five pushes, each a `chapters-carried` of every hold with its line
numbers moved; then thirty hand edits (ten each of `chapter-text`,
`rows-placed` and `chapters-arranged`): 36 commits, each through the
store.

| Measure | Value |
|---|---|
| Raw objects the ref reaches (`%(objectsize)`) | 148 KiB |
| Loose size before `git gc` (`count-objects`, 4 KiB blocks) | 160 KiB |
| Packed size of those objects (`git gc`, `%(objectsize:disk)`) | 32 KiB |

The test keeps it under 256 KiB packed, and closer to what was measured:
raw under 192 KiB (content repeated between events, which packing hides
as deltas) and packed under 64 KiB. None of it counts against what a
review pushes, since this ref isn't pushed. Everyday git never sees it
(GitDB 14). It is compacted with the review's other event refs once its
PR is over ("Compaction").

## Triage ref

The triage Overview's data (CAR-604, spec
`docs/superpowers/specs/2026-12-20-triage-overview-design.md`): the agent's
analyses of a PR, the reviewer's edits to them and decisions on their
suggestions, the path they chose (send back, prepare or quick review), which
decides the tab the review opens on, and what that path posted. One ref per
reviewer per review, beside the chapters:

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/triage
```

- **Its own ref.** The analysis is the reviewer's agent's prose about the
  PR; the edits and choices are the reviewer's own. Both are personal, as
  the chapters are, and `progress` is on sync's push list. GitDB 3 splits
  refs by writer unless the data has a different fetch pattern: this data is
  never pushed or fetched, so it gets its own ref, on sync's allow-list for
  neither ("Sync with the remote"). One ref holds the `ai` and the `human`
  events: the writer is this server on the reviewer's behalf (GitDB 16), as
  for chapters and agent threads. Events only (GitDB 5), in the commit
  format above (empty tree, slug identities, compare-and-swap), written by
  `src/server/triage/store.ts`.
- **Choosing again writes nothing.** A path already the latest one on the
  same head adds no commit (the ref's history is permanent), unless its post
  failed; another path or another head does. The same asks whose review still
  stands, pressed again after another path, write a `triage-path` with the
  same `post`: the review is the one that is there.
- **When there is none.** There is no ref before the first write. As of a
  cutoff, as `--viewer`, and in an earlier review (one a Reset replaced),
  there is no triage store: `GET /triage` answers that the review opens on
  Details, and a write is refused (409). While a review reopens,
  `GET /triage/landing` (the tab it opens on) always answers from the ref
  alone, without waiting for the open; `GET /triage` does only while nothing
  was analyzed, asked for or sent back and no post is in doubt, and else
  waits for the open, as only the review's head says whether an analysis is
  of an older push. Both wait
  for it where the open may still write a preset's triage (`presetMayApply`:
  an allowed repo, and no patch set yet or a preset being applied): what the
  ref says is about to change.
- **The folds never meet.** The progress, chapters and glossary folds drop
  every triage event before they compare ids, and the triage fold drops
  every other event the same way. So an event forged into the wrong ref
  can't take a real one's place by sharing its id. A triage event is never
  activity (`isActivity`).
- **Compaction** includes `triage` ("Compaction"); sync never touches it
  ("Sync with the remote").
- **Not here:** the request's text and the agent's turn are in the review
  conversation (the agent threads ref), a snooze is Home's (`pr-snoozed`),
  and whether a run waits, runs or failed is read from the two, never
  stored.

**Events.** Each has the base fields (`v`, `id`, `type`, `ts`, `by`, `actor`,
optional `details`, informational only). `head` is the PR head commit the
event is about, checked as every OID is (40 or 64 lowercase hex). An `ai`
event names its `agent` `{name, version, via?, machine?}`, required.

| Type | By | Payload |
|---|---|---|
| `triage-requested` | human or auto | `head`; `thread` and `message`: the review conversation and the question it holds (two lowercase ULIDs). `auto` when the setting asked, `human` when the reviewer did |
| `triage-set` | ai | `head`; `base` (the merge base the diff was read from); `request` (optional: the `triage-requested` it answers); `summary`; `dimensions` `[{id, name, question, score, headline, details, examples?}]` (`examples` `{low, mid, high}`: what a 1, a 3 and a 5 look like); `value` and `safety` `[{id, title, details, sources}]`; `asks` `[{id, text, why?, dimension?}]` (`dimension`: the id of the one it would lower); `recommendation` `{path, reason}`; `suggestions` (optional) `[{target, field, why}]`: why a value differs from the reviewer's edit; `previousAsks` (optional) `[{ask, status, why, sources}]`: what became of the last Send Back's asks (`answered`, `partly` or `open`). Who and when are the event's `agent` and `ts`, and the analysis's identity is the event's `id`: the payload has no `by` or `at` |
| `triage-edit` | human | `head` (the review's head when made); `analysis` (the `triage-set` id on screen, `null` with none); `target` `{kind, id?}`; `field`; then exactly one of `value`, `removed: true`, `restored: true`, `cleared: true`, or `added: true` with `value` (below) |
| `triage-suggestion` | human | `analysis` (the `triage-set` id that made it); `target`; `field` (or `presence` for an add-back); `decision` (`accepted` or `dismissed`); `value`: the suggested value decided on (a score, a text, or `true` for an add-back) |
| `triage-path` | human | `head`; `path` (`send-back`, `prepare` or `quick`); `post` (optional, never on `quick`): `{clientId, asks: [{id, text}], next}`, what is about to post, at least one ask (`clientId`: `tri.<lowercase ULID>`; `next`: `author` or `kept`, the turn hand-off) |
| `triage-posted` | human | `clientId` (a path's `post`); then `review` (the GitHub review's node id) and its `url`, where GitHub gave one, once GitHub took it, or `failed` (the reason, one line) once it certainly didn't; `unfinished: true` beside `review` (optional) while the steps after a Prepare's Comment (dismissing the reviewer's own verdict, keeping their turn) aren't all done: a later one for the same `clientId` without it says they are |

A **source** (`sources[]`) is exactly one of `{artifact: path, side?:
"base" | "head"}`, `{file: path, range?: [from, to]}`, `{check: name}`,
`{description: quote}`, `{comment: id}` or `{link: url}`. A file's lines are
`range`, never `lines` (no mark, below).

**Targets and fields** (`triage-edit`, `triage-suggestion` and an analysis's
`suggestions`):

| `kind` | `id` | `field` | `value` | Removable |
|---|---|---|---|---|
| `summary` | none | `text` | text | no |
| `dimension` | the agent's id | `score`, `headline`, `details` | 1 to 5, or text | no |
| `value`, `safety` | crb's id | `title`, `details` | text | yes |
| `ask` | crb's id | `text` | text | yes |

- **`removed` and `restored`** carry no `field`. They hide or bring back an
  evidence item or an ask.
- **`cleared`** puts a field back to the agent's value.
- **`added`** is a new ask by the reviewer: `target.id` is a new id, with
  `field: "text"` and the text as `value`.
- A dimension's name, question and examples, an ask's `why` and `dimension`, the sources and the recommendation are
  not editable.

**Ids.** An analysis is its event id. Evidence and ask ids are lowercase
ULIDs minted by crb, unique among an analysis's evidence and asks; the agent
passes an earlier id to keep an item. Dimension ids are the agent's:
`^[a-z0-9][a-z0-9-]{0,39}$`, unique within the analysis. An ask's
`dimension` is one of the same analysis's ids. `examples` has all three texts
or is absent.

**Write rules** (`validateForWrite` and `parseEvent`: enforced on write and
on read, except the byte cap, which is the writer's alone):

- **No mark, anywhere.** A `state`, `lines` or `reviewed` key on the event or
  anything inside it, `details` too, is refused on write and drops the event
  on read.
- **Who:** `triage-set` only by `ai` with its `agent`, `triage-requested`
  only by `human` or `auto`, and the other four only by `human`.
- **Time:** `ts` is an integer from 0 to 2^47 ms, as for chapters
  (`MAX_CHAPTERS_TS`).
- **Limits** (`TRIAGE_LIMITS`, `src/shared/triageLimits.ts`, in UTF-16
  units). A value over a limit is refused on write, naming the limit and
  what was sent, never truncated, and drops its event on read:

  | What | Limit |
  |---|---|
  | Summary | 1 to 600 |
  | Dimensions | 1 to 8 |
  | A dimension's name | 1 to 40 |
  | A dimension's question | 1 to 200 |
  | A dimension's headline | 1 to 140 |
  | A dimension's details | at most 2,000 |
  | A dimension's example (each of the three) | 1 to 100 |
  | Evidence items | at most 5 a side |
  | Evidence title | 1 to 120 |
  | Evidence details | at most 2,000 |
  | Sources per item | at most 4 |
  | A file or artifact path | 1 to 1,024, relative, inside the tree (no `.`, `..` or empty segment, no backslash) |
  | A check name | 1 to 200 |
  | A description quote | 1 to 500 |
  | A comment id | 1 to 200 |
  | A link | at most 2,000, `http:` or `https:` only |
  | Line numbers | integers from 1, from ≤ to |
  | Asks from the agent | at most 10 |
  | Asks on the page in all, and in one post | at most 20 |
  | An ask | 1 to 500 |
  | An ask's `why` | at most 300 |
  | The recommendation's reason | 1 to 140 |
  | Suggestions | at most 40 |
  | A suggestion's `why` | 1 to 300 |
  | Previous asks | at most 20 |
  | A previous ask's `why` | at most 500, with at most 4 sources |
  | A failure reason | 1 to 300 |

  A path, a check name, a comment id or a link with a control or bidi
  character is refused: it names something, so it is never cleaned as a text
  is. An edit's `value` has its field's limit. The asks on the page in all are
  counted by the writer that adds one: a reader sees one event at a time.
- **Byte cap:** a writer refuses a triage event over 256 KiB of JSON. A
  reader has no byte cap.
- **Text** is trimmed and cleaned of control and bidi characters before it is
  measured, and again as it is read (`src/shared/text.ts`): `cleanName` for
  one-line texts (name, question, headline, an example, title, an ask, a
  reason, a `why`), `cleanDefinition` for Markdown (summary, details) and a quote.
- **Only on the triage's head** (`ReviewTriage`,
  `src/server/triage/review.ts`): a write names the `head` its caller saw,
  checked inside the append's build against the head the triage is of. Any
  other is refused, naming the head it is now. An analysis names its merge
  base too, as `triage` gave it: a base that moved alone refuses it the same
  way. A session pinned on a head (`--head`) reads and never writes.
- **Which head that is** (`TriageSource.at`). An open PR's triage follows the
  PR's head as the session last learned it, with its own merge base and diff,
  whatever patch set the review is on. It starts or moves no patch set, nor
  what Files changed shows. Until that diff can be had, it stays whole on the
  head it has. Once the PR is over, or in a review pinned on a head, it is
  the review's own head.
- **An analysis** (`ReviewTriage.set`) is stored only when, besides the
  limits, every source resolves at its head (`src/server/triage/sources.ts`),
  every id it keeps is one an earlier analysis holds for the same kind of
  thing (evidence on either side, or an ask; never the reviewer's own ask), a
  suggestion names an item it has, a previous ask is one of the last Send
  Back's, named once, and every value that differs from the reviewer's has
  its reason (`src/server/triage/check.ts`, inside the append's build). On a
  head after a Send Back, every one of its asks has a report. One that says
  what the head's analysis says already is refused, unless a request is out
  for the head (it is then that request's answer), or the PR was sent back on
  another head since.
- **An edit or a decision** (`src/server/triage/edits.ts`) names an item the
  review has, and an analysis of its ref. One that changes nothing writes
  nothing. A suggestion is accepted only from the analysis shown: accepting
  gives the field back to the agent, whose value is the newest one's.
- **A deleted file** is a source without lines; its lines aren't at the head.
- **A preset's triage** (`src/server/preset/triage.ts`; owner, 2026-12-21).
  A patch set of `crb-preset.json` may hold one: the analysis, the
  reviewer's edits and the path. Applying it writes, once that patch set is
  started and marked, one commit: a `triage-set` by `ai` with
  `agent.version: "preset"`, its `triage-edit`s and its `triage-path` (no
  `post`) by `human`, each with `details.preset`. The checks are the ones
  above, but for a previous ask where no earlier patch set was sent back: it
  is then any earlier patch set's ask. The evidence and asks go by names in the
  file; crb mints an id a name, the same on every patch set. What fails a
  check, a source GitHub didn't answer for included, drops that patch set's
  triage whole, and with it any later one that names its items. A `triage`
  ref that holds the reviewer's own events is never added to.

**Fold** (`foldTriage`, `src/server/triage/fold.ts`). Events apply by `(ts,
id)`, then by their JSON text where two different events share both, and the
first of each id is kept.

- **The analysis shown** is the latest `triage-set` for the triage's head,
  else the latest of another head, flagged older. It is flagged older too
  when the PR's merge base isn't its `base` (principle 7). Once the PR is
  over it is the one of the PR's last head on GitHub, else the last one
  stored, flagged older. Its files open at its own head.
- **A field** takes the newest of the reviewer's edits to that `(target,
  field)` and the accepted suggestions for it, from any head and any
  analysis. A `value` sets it; `cleared` and an accepted suggestion give it
  back to the agent, whose later analyses it follows until the next hand
  edit. Evidence is matched by its id on either side.
- **An item's presence** takes the newest of `removed`, `restored` and an
  accepted add-back.
- **An item the analysis shown leaves out** stays while the reviewer has a
  hand value on it. Its other fields and its sources come from the analysis
  its newest edit names; where that one leaves it out too (it was only kept
  on that page), from the latest one before it that held the item. The
  reviewer's own asks need no analysis: they come after the agent's, in the
  order they were added. An ask kept this way names its dimension only when
  the analysis shown has that one.
- **A suggestion** is open where the reviewer has a hand value, the analysis
  shown has another (compared once cleaned) and gives its reason, and the
  reviewer hasn't decided on that value: no dismissal for that `(target,
  field)` holds it, and it wasn't accepted from this same analysis and then
  edited over. A later analysis may suggest an accepted value anew. A
  differing value with no reason (a hand-written event) shows none.
- **An add-back** is a removed item that an analysis later than the one it
  was removed on includes again, with its reason. Dismissed, it stays
  dismissed until the reviewer edits the item.
- **A post** is posted once a `triage-posted` holds its review, whatever
  failure is recorded beside it; failed when only a failure was recorded
  since its path; else in doubt.
- **Settling a post in doubt** (`src/server/triage/post.ts`). A post is
  written as its `triage-path`, the review on GitHub, then its
  `triage-posted`. When crb stopped in between, or GitHub's answer was lost,
  the next read of the triage starts a look for the review by the marker
  with its `clientId`, and never waits for it: the `triage-posted` it writes
  moves the ref. A look writes nothing to GitHub: a Prepare's Comment it
  finds is `unfinished`, and the reviewer's next press runs its steps. One
  look at a time; after one that settled nothing, the next waits 15 seconds,
  doubled up to 5 minutes. A review dismissed since is still that post.
- **When it counts as failed.** At once for GitHub's refusal, and for an
  error from before the review was sent. Else once it isn't on GitHub 90
  seconds after its `triage-path`, or after its attempt ended where this
  process made it. That is a margin we chose: crb kills its own `gh` after a
  minute, but one whose crb stopped runs on with no limit. To hold it
  between two crbs on one clone, a post reads the ref again right before it
  sends its review, and doesn't send it once 20 seconds have gone by since
  its `triage-path` (a `gh` started then ends 10 seconds before the 90).
- **A press** settles what is in doubt before it posts, and is refused while
  GitHub can't say. A resend (the same `clientId`) of one that posted is
  answered from the ref. The same asks under a new `clientId` are answered
  with their review while it stands (not dismissed, no later verdict of the
  reviewer's), else posted anew. The review is found in GitHub's list by its
  recorded node id. One the list lacks is there all the same (a submitted
  review can't be deleted, so the list is behind): it stands unless the list
  has a verdict of the reviewer's from after its first `triage-posted`. Any
  Prepare press, with other asks or none, runs the steps an earlier Prepare
  on the same head left `unfinished`.
- **The turn while a Send Back is out.** A Prepare may still be keeping the
  reviewer's turn (it asks for them again once GitHub drops their request).
  A Send Back holds that right before it is sent, after a request already on
  its way, until its press ends. Posted, the turn is kept no more. Refused,
  it goes on being kept. In doubt, it stops for good, and that Prepare's post
  is `unfinished` again (a newer `triage-posted` with it), for the next
  Prepare press: nothing a read starts writes to GitHub. The
  view says so for the review's head (`unfinished`) whatever path was chosen
  since, so the page can ask for that press.
- **The landing** is the latest `triage-path` whose post did not fail:
  `quick` and `prepare` open Files changed, `send-back` (or no path) opens
  the Overview. The head does not change it: after a Quick Review, a new
  push still opens Files changed.
- **The last Send Back** that posted shows once the head moved past it, each
  ask, as it was posted, with what an analysis of a later push says became of
  it. A `send-back` with no `post` (a preset's: a press always has one) counts
  as posted, with no link: its asks are those the events before it show on
  its head, with the reviewer's edits.
- **A dimension's previous score** is the one the page showed for the latest
  earlier analysis of another head, with the reviewer's edits made until the
  next analysis.
- **A request** is out until a `triage-set` follows it, of whatever head: the
  agent reads the PR's head as it starts, so an analysis of a push made since
  answers it. The run Home and the Overview show is the newest request's
  (`runOf`). While its question waits, or an agent is on it, it shows whatever
  its head is; over with nothing stored, only while its head is still the
  head. What became of it is read, never stored (`src/server/triage/runState.ts`):
  the turn that answered its question failed, or ended with no analysis; else
  the question waits, for an agent or on one that holds the review (an invited
  session that is away doesn't). An agent that failed since the question was
  asked, with the question still waiting (it crashed, or ignored its
  wake-ups), reads as a failed run with its reason: nobody takes the question
  until the reviewer asks again. A question no longer in the conversation
  reads as a turn that ended with no analysis: nothing will answer it.
- **Recording a request.** The page's send carries the head it is about
  (`triageAsk`). The server stores the question, records the request, then
  tells the agent. A question that still waits after a push isn't asked twice:
  a second request, of the new head, names it. A request that can't be recorded (the review moved to
  another head, a failed write) never fails the send.
- **The queue** (`src/server/triage/queue.ts`: Home's Analyze) is in memory:
  nothing of it is stored but the question and the request, once a PR's turn
  comes. While a PR is queued, or its run is on, its triage says so beside
  what the ref does, and `triageRev` moves with it (`<tip>+queued`): the page
  then reads the triage again. One analysis runs at a time on a cache
  directory, whichever servers share it: a claim file beside the clones
  (`<cache>/triage-queue/claim.json`), taken over when its server is gone: its
  pid dead, or the file untouched for 5 minutes of the taker's own watching.
  Only the gaps between its looks count, each for 10 seconds at most, so a
  laptop's sleep, one long gap, makes no claim old.
  A run that ends its agent with the question unanswered ends the question
  too (an `agent-message` with `stop: "error"` and why), so no later agent
  analyzes the PR for it.
- **The automatic analysis** (`src/server/triage/auto.ts`, off by default)
  adds to that queue. What it must remember isn't review data and is in no
  ref: `$XDG_STATE_HOME/carbonless/triage-auto.json`, `{ since, viewer, repos,
  skipped, tried }`: Home's repos whose backlog is noted, the heads that waited
  when the setting went on, and the heads it tried, each written before its
  run opens anything. It is changed only under a lock
  (`triage-auto/claim.json` beside it), pruned as PRs are over, and removed
  when the setting goes off. One that doesn't read, or is of another GitHub
  login, is a fresh start, never an empty note. Its request is a
  `triage-requested` by `auto`.

**The agent's tools** (`src/server/mcp/triageTools.ts`): `triage_guide`,
`triage`, `set_triage` and `prepare_guide`. None marks a line or reaches
GitHub, and each takes a strict object, as the chapters tools do. `triage`
answers the triage's head and merge base, its size and CI checks, what is stored with the
reviewer's edits and what they dismissed, and the dimensions to score
(`src/server/triage/defaults.ts`). `set_triage` answers what it checked; one
that stored nothing is an error that says so, a dry run is not. Every text in
an answer is cleaned again of control, direction and zero-width characters,
and what quotes the PR of hidden HTML too: the ref and the PR are read as
untrusted. The guides are crb's own texts (`src/server/triage/*.md`); a
reviewer who wants another way changes the prompt that names them. The ref's
tip rides on the agent's status as `triageRev`, and `triaging` from the turn's
first `triage_guide` or `set_triage` until an analysis is stored. A
preparation (`prepare_guide`) isn't triaging.

**Reading.** An event is dropped when it doesn't parse or breaks a write rule
above, when it is a `triage-suggestion` whose `analysis` the ref doesn't
hold, or a `triage-posted` whose `clientId` no path holds. A dropped or
missing event never hides an item the events before it show, and no triage
event is read by the progress fold, so nothing here can mark a line or raise
coverage (principle 2). Sources are not resolved again on read. An agent
identity is cleaned as a join stores it.

**Home's read** (`src/server/home/triageSlots.ts`, `GET /api/home/triage`).
Home's one `for-each-ref` of a clone also lists the viewer's `triage` and
`agent/threads` refs (`src/server/home/started.ts`), so while no crb ref moved
the slots start no process, however often they are asked for, and they never
read GitHub. A PR's review is found by its lookup ref. Then one `git log` reads
the triages whose tips moved, and a second one the conversations, only where a
request is out; each fold is kept by its tip (GitDB 17). The slot is of the
run the Overview shows (above), else of the
analysis of the PR's head as Home last read it, else of the latest one, marked
older. Its scores are the page's, so the reviewer's where they edited, and its
path is the one they chose on that version, else the agent's. With no review
open on this server no agent of it is at work: such a request reads as waiting,
never as running. A `triage` or `agent/threads` ref makes no review started:
that is still the progress ref.

**Size,** measured 2026-12-30 (`src/server/triage/size.test.ts`; git 2.53,
this machine, loaded), with every text drawn at random from 5,000 invented
words (a pessimistic packing case) and 70% of each analysis's texts repeated
from the one before: 20 pushes, each analyzed twice, 60 ask edits, 10
dismissals and 3 Send Backs with their answers, 156 commits, each through the
store, an analysis about 9.4 KB.

| Measure | Value |
|---|---|
| Raw objects the ref reaches (`%(objectsize)`) | 442 KiB |
| Packed size of those objects (`git gc`, `%(objectsize:disk)`) | 118 KiB |

The test keeps it under 512 KiB raw and 160 KiB packed. None of it counts
against what a review pushes, since this ref isn't pushed. Everyday git never
sees it (GitDB 14). It is compacted with the review's other event refs once
its PR is over ("Compaction").

## Thread moves

The reviewer puts a thread (a GitHub review thread or one of their agent
threads) on other lines of the snapshot they view (CAR-139; spec
`docs/superpowers/specs/2026-11-18-thread-placement-design.md`). A move is
the reviewer's view: GitHub keeps its own line, and nothing about a move is
ever sent. Both kinds share one record, in the reviewer's **agent threads
ref** (above), which is never pushed.

| Type | By | Payload |
|---|---|---|
| `thread-moved` | human | `thread` `{source, id}`: `source` `agent` (`id` the agent thread's lowercase ULID) or `github` (`id` GitHub's thread node id, 1 to 200 characters); `on` `{base, head, patchset?}`: the snapshot it was moved in, filled in by the server from the target the page names (never from the request), `patchset` when that snapshot is one of the reviewer's; `anchor` `{path, startSide, startLine, side, line}` in that snapshot; `engine` (`TRACER_VERSION`) |
| `thread-move-undone` | human | `thread` (as above), `move` (the id of the move it takes back: a `thread-moved`, or a legacy `thread-placed`) |

- **Write rules**, enforced on write and on read (`validateForWrite`,
  `parseEvent`): both `by: "human"` only (an agent never moves a thread);
  `source` one of the two (a reader skips an unknown one, so a future
  source never breaks an old reader); the anchor's sides `LEFT`/`RIGHT`,
  positive lines, start not after end on one side, its path at most 4 KiB;
  `on.base` and `on.head` full OIDs, `on.patchset` a positive integer;
  `move` a lowercase ULID. An older reader skips both types (GitDB 8) and
  shows the tracer's placement, which hides nothing: no version bump.
- **Departure from GitDB, stated:** a review thread's hand placement lived
  in the progress ref, to be shared through `meta` once sync exists (owner,
  2026-11-07). Its moves now go to the private agent threads ref instead
  (owner's decision 1, 2026-11-18): one writer either way (GitDB 3); no
  other reader needs the reviewer's view of where a thread sits, and an
  agent thread's id must not reach a pushed ref (GitDB 20). Sharing moves
  is decided when sync is designed. The ref keeps its name.
- **Legacy `thread-placed`:** read as moves (`legacyMoves`,
  `src/server/rereview/threads.ts`): each human one becomes a move of a
  GitHub thread on its patch set's snapshot (`base`, `head` from that patch
  set's `patchset-started`, pinned by `patchsets/<n>` and `-base`); one
  naming an unknown patch set is dropped, an ai one ignored. Nothing is
  written on read. An Undo of one is a `thread-move-undone` naming its id.
  Such a placement now also anchors later patch sets (decision 2).
- **Fold** (`foldMoves`, `src/shared/rereview/moves.ts`): moves and legacy
  moves in `(ts, id)` order, deduplicated by id, keyed `source:id`; minus
  those an undo of the same thread names (an undo naming another thread's
  move or an unknown id does nothing); at most 200 live moves a thread
  (later ones dropped; the server refuses a 201st with a 409, so none it
  acknowledged is ever dropped). An agent thread's move is dropped unless that thread was opened
  on lines (`movesOf`, `src/server/agent/store.ts`): never a file thread, a
  thread conversation or the review conversation. A GitHub thread's is kept
  and used only for a thread GitHub lists. Two tabs: both writes are
  compare-and-swap appends; the later `(ts, id)` wins.
- **Which lines a snapshot uses** (`effectiveMove`): a move made on the
  target itself (the last that fits it) is placed as chosen; else the last
  move visible there (on an earlier patch set, made before the next one
  started) is traced from its own snapshot by the tracer; else the
  thread's own anchor, traced as before. A move on the target that doesn't
  fit is skipped. A move whose commits are gone (a head pruned by hand)
  leaves the thread unplaced as `rewritten`, never the older trace.
- **Size**, measured 2026-11-18 (`pnpm tsx scripts/measure-agent-ref.ts
  --moves`, on top of the 50-thread ref above; git 2.53, a shared machine
  under load; every move with its own random base and head, which compress
  worse than real ones sharing a patch set's). A size test keeps one move
  commit under 1 KiB raw and 512 B deflated (`store.test.ts`):

  | Measure | Value |
  |---|---|
  | One `thread-moved` commit, GitHub thread | 638 B raw, 432 B deflated |
  | One `thread-moved` commit, agent thread | 637 B raw, 423 B deflated |
  | One `thread-move-undone` commit | 415 B raw, 303 B deflated |
  | Realistic: 2 agent + 5 GitHub threads moved once, 1 undone (8 commits) | +2 KiB packed |
  | Heavy, mixed: 50 agent + 100 GitHub threads moved on 3 patch sets, every 6th undone (525 commits) | +133 KiB packed (300 KiB) |
  | Cold `moves()` of the mixed heavy ref, packed (median of 9) | 30 ms wall; CPU 16 ms + 20 ms git |

  A realistic review adds a few KiB to a ref that is never pushed or
  fetched; everyday git never sees it (GitDB 14). Reading legacy
  `thread-placed` costs nothing new: placements already read the progress
  ref.

## Split carries

*Since CAR-373 nothing writes `split-carried`: the fold carries an old
hunk's marks onto its pieces in memory, and line marks need no carry.
Existing events are still read.*

Added 2026-11-15 (CAR-156, owner: "treating whitespace-only change as a
separate cluster in all views sounds like a good idea regardless"; yes to
carrying marks onto the split pieces). A snapshot's clusters used to be
git's `-U0` hunks, one each. Now each hunk is cut at its whitespace-only
runs (`cutClusters`; see "The cut is part of cluster identity" below): a hunk that splits becomes
several clusters, each keyed by the usual rule (its path, lines and the
three new-side lines around it), so none of them has the key the whole hunk
had. A hunk that doesn't split keeps its key. Each piece knows its whole
hunk's old key and where its lines sit in it (`Cluster.split`).

Reviews in progress hold marks on the old keys. When a patch set's snapshot
is built (the session's open, an earlier patch set's view, a comparison
reading it), the engine carries them onto the pieces
(`ReviewService.carrySplits`, `splitCarries` in
`src/server/review/splitCarry.ts`): one `split-carried` event (`by:
"auto"`) in the reviewer's progress ref, for that patch set, any patch set,
earlier read-only ones too, since it adds no mark the reviewer didn't
make. Never in a view of the past (as of a cutoff) or on a pinned head:
those dev modes don't write it, and their old marks read unreviewed. When
two opens race, the one that loses the compare-and-swap reads again and
writes nothing. For each piece that holds no state of its own whose hunk's key holds
one (and is no cluster of the snapshot):

- a whole mark (`reviewed`, or `crossed-off` with its reason) goes onto the
  piece as it is, a carried one staying carried (so the next patch set's
  carry walks back through it as it would through the hunk);
- line marks (`lines-state`) go by line: the hunk's lines that are the
  piece's (its removed lines at `removedAt` among the hunk's removed ones,
  its added lines at `addedAt` among the hunk's added ones), as the piece's
  whole mark when they cover it in one state, else as the piece's line
  marks in each state, `from` naming the hunk's lines they come from;
- lines the engine line-carried into the hunk (`linesCarried`, CAR-195) go
  in entries of their own, always with the piece's `lines`, and the fold
  keeps them carried on the piece (`linesCarried`, CAR-308): they show the
  carried badge and, like any line carry, carry nothing further. An entry
  whose `from` touches any carried line is read as carried whole; one with
  no `lines` (written before CAR-308) can't say which piece lines are the
  carry's, so the fold skips it and the piece reads unreviewed until the
  next read writes the carry again, by lines. No new field.

Written once: once a piece holds anything (the carry, or the reviewer's own
mark), it is left alone, so every later read writes nothing. **The fold**
(principle 2) applies an entry only when the piece holds nothing from
before the event and, at that moment, the hunk's key holds that mark: a
whole entry the same whole state, a lines entry line marks of that state
holding every line of `from`. Anything else (a forged or stale entry, a
hunk unticked first, a piece already marked) leaves the piece as it was. A
reader that predates the event skips it (GitDB 8: fails closed) and keys
clusters the old way, so it still reads the hunk's own mark, never more.
Home never writes: it folds the carries in memory
(`withSplitCarries`), as the review's next open writes them.

**The cut is part of cluster identity.** Where the cut falls decides
which clusters exist and so their keys. Since CAR-218 (2026-11-22) it is
decided per display hunk, by the matching the view's `~` rows read
(`cutClusters` in `src/server/diff/snapshot.ts` builds the display hunks
from the uncut git hunks; `hunkCuts` and `cutByLines` in
`src/shared/whitespace.ts`), so a block git cuts into several hunks around
an accidental unchanged line is whitespace-only all through, and a piece
may have lines on one side only. A change to it, or to the matcher it
shares with the view (`matchDisplayHunk`, `matchSides`: weights,
tie-breaks, the fast path; `whitespaceKey`; the `SPLIT_CELLS` cap), moves
cuts, and marks on pieces cut the old way stop matching: they fail safe
(unreviewed), but the reviewer loses them, and the split carry only maps
whole-hunk keys. Treat such a change as a key format change (carry it, or
say so in the release); `snapshot.test.ts` pins the keys of a few fixed
hunks. CAR-218's own move is not carried (owner, 2026-11-22: "I'm fine
with letting the affected clusters reset. It's an error in the correct
direction"). Keys move where a hunk's whitespace-only lines have twins
across hunks or in unchanged lines, and also where several equally good
matchings exist and the display hunk's matching picks other twins inside
a hunk than splitHunk's matching of the hunk alone did (the context lines
around it change which optimum the traceback takes), so a hunk with no
twin outside it may be cut differently too. On this repo's last 506
merges the cut moved in 36 of 4,656 changed files. Either way it fails
safe: marks on a whole hunk that now splits still carry onto its pieces,
as above, while marks on pieces of the old cut read unreviewed, and the
release says so. No new event. A display hunk over `SPLIT_CELLS`
(old × new lines, context included, 250,000) is matched one git hunk at a
time, as before CAR-218, and a git hunk over it on its own isn't cut
unless both sides are the same keys line for line: the matching costs
about 4 ms of CPU at the cap and 45-55 ms at 2,000 × 2,000 (2026-11-16), on
the server as the snapshot is built. Should a file's hunks not fit its
text (the display hunks refuse them), each hunk is matched on its own.

**Markdown blocks** (CAR-167, 2026-11-22). A Markdown file's pieces
(`.md`, `.markdown`, both sides under `MARKDOWN_CUT_MAX_BYTES`, neither a
symlink nor an LFS pointer, `src/server/diff/snapshot.ts`) are cut again
at its rendered blocks (`cutAtBlocks`, `src/shared/blockCut.ts`), so no
cluster mixes lines of two blocks on either side. The block cut is part
of cluster identity as the whitespace cut is: `markdownBlocks` (the
parser, its limits), the block pairing and the size cap decide which
clusters exist. A file growing past the cap, or a changed cap, changes
the cut, and marks on the pieces reset (the safe direction). Each block
piece's `split` points at the **git hunk's** key, with its places in the
git hunk (its CAR-156 piece's place plus its own in that piece), as when
the whitespace cut alone splits a hunk, so marks on the uncut hunk carry
onto the block pieces. A CAR-156 piece (whitespace-only or change) the
block cut leaves whole keeps its key, and so its marks. Any CAR-156 piece
the block cut splits again loses its own marks (the safe direction): the
split carry maps whole-hunk keys only, and a chained carry would change
the `split-carried` format. Its block pieces name it (`split.piece`, set
only when the hunk had several CAR-156 pieces): when that key holds any
state (reviewed, crossed off, line marks, or unreviewed after an untick),
the reviewer's later word on those lines, they take no carry and read
unreviewed; else they take what the git hunk's key itself holds (a hunk
marked before CAR-156), as any piece does. That reaches only Markdown
files marked between CAR-156 (2026-11-15) and this cut. A file the cut
skips keeps the whitespace cut alone (and isn't offered the Rendered
view); `FileSummary.markdownBlocks` says which files were cut. The block
cut runs after CAR-218's whitespace cut, on its pieces: a block piece of a
whitespace-only piece stays whitespace-only where the view draws all its
lines as `~` rows. Under the cap the view matches the display hunk whole,
so every part of a whitespace-only piece is `~`; over `SPLIT_CELLS` it
matches each cluster alone, so a pair the block cut parted would draw as
plain lines. `cutClusters` checks those block pieces against the view's
matching over the clusters as they stand and cuts them again where the
view's `~` rows start and end (`fitViewWhitespace`, repeated until nothing
is cut): the parted pair counts (the safe direction), the rest stays
whitespace-only. When the display hunks don't fit the text, nothing is cut
again: every such block piece loses its whitespace-only flag and counts,
as does one the view draws no line of (unknown, so the safe direction). So the
clusters agree with the view's `~` rows line for line
(`src/server/diff/cut.test.ts`, Markdown included). The since view cuts
the other way round, on its own diff: each run is grouped at the blocks
(`cutRunsAtBlocks`), then the whitespace cut (`sincePieces`) cuts the
groups at whitespace-only runs. The grouping keeps each side's lines in
order, so the whitespace-only lines are the same as without it, and both
cuts' invariants hold (each piece in one block group, all `~` or none);
the pieces' shapes are not those a whitespace-first cut would make. Its
pieces are marked by line, so neither moves a mark; the cached since
answer is recomputed (`ENGINE_VERSION` 8: CAR-235 took 7, and the
block cut changes the pieces either way). An added Markdown file is cut
both ways: its block pieces are then cut at blank lines (below), each
piece pointing at the git hunk's key as the block pieces do.

**Added files cut at blank lines.** Since CAR-235 (2026-11-24; owner:
"each cluster should end when reaching a line of only whitespace") a file
the comparison adds is cut further: each piece with no removed lines ends
after a run of blank (empty or whitespace-only) lines, the blank lines
staying with the piece before them, and blank lines at the top joining the
first piece (`splitAtBlankLines` in `src/server/diff/clusters.ts`, called by
`cutClusters` for files of status `added`). Edited files are not cut this
way, nor are added lock files (`LOCK_FILES`, by name: `pnpm-lock.yaml`,
`package-lock.json`, `Cargo.lock`, `go.sum` and the like), which stay one
cluster, so a whole-file mark on one stays one event (see "Measurements").
Nor, since CAR-322, are added machine-made files (see "Machine-made
files", below). The pieces carry `Cluster.split` like any other, so a review marked
before (the whole file one cluster) keeps its marks: the split carry puts a
whole mark on every piece and line marks on the lines they marked. No new
event and no new stored field. The since view needs nothing of its own: its
pieces follow the viewed snapshot's clusters, so a file added since the
compared patch set is cut the same way; `ENGINE_VERSION` went to 7 so no
cached comparison names the old whole-file key. Ignore whitespace is
untouched: an added file has no old side, so no piece is whitespace-only.
Since every added file is now cut, the two CAR-156 cases below are common
rather than rare: an older crb unticking a split-carried file (see "Mixed
versions") leaves the pieces marked, and a file carried whole into a later
patch set counts as N carried clusters, one per piece, not one.

**Machine-made files.** Since CAR-322 (2026-11-27; owner: "If they are
generated they should stay one block", then "Let's go back to extension
based exceptions") an added file whose name (any folder, case-sensitive)
ends like a machine-made one stays one cluster, as a lock file does
(`MACHINE_MADE` and `addedCut` in `src/server/diff/clusters.ts`):
`*.min.js`, `*.min.css`, `*.map`, `*.snap`, `*.svg`, `*.pb.go`,
`*_pb2.py`, `*.g.dart`, `*.designer.cs` and `*.Designer.cs`, `*.generated.*`. Never a
Markdown file, whose Rendered view needs its block cut (CAR-167). By
name, not by `.gitattributes`' `linguist-generated`: a name gives every
machine the same clusters, with no git call and no git version to
depend on. Its cluster's key is salted (`WHOLE_SALT`, the `salt` of
`clusterKeys`), so it is not the key the whole file had before CAR-235:
**nothing is carried**. Any mark on it from before CAR-322 (whole,
before CAR-235; on its pieces, under CAR-235) reads unreviewed once,
never more reviewed. The other way round, an older crb reads marks made
on the salted key as unreviewed (it cuts the file and knows no such key),
and the split carry is untouched (no new event, no new stored field).
Lock files keep their key (never cut, nothing to drop). `ENGINE_VERSION`
went to 9 so no cached comparison names the pieces' keys. A file that
later joins or leaves the list changes key the same way: treat a change
to the list as a key change, and say so in the release.

**Mixed versions.** Once progress refs sync, an older crb that unticks the
whole hunk (its key still a cluster there) leaves pieces already
split-carried as they were: they still show a mark the reviewer made,
though not their latest intent.

**Departures.** It is a new event type, not a `carried` rule: `carried` is
between two patch sets and its entries are never sources for the next
carry (the fold's carried guard), while a split carry is a re-keying
within one patch set whose result must act as the mark it came from. It is
written on a read (opening a review), the one write that isn't a
reviewer's action, because the alternative, translating old keys on every
read forever, would spread the old cut through every reader of states.

## Reading

1. `git rev-list <ref>`, then read the commit messages (one
   `git log --format=%B` or `git cat-file --batch` call).
2. Parse events, drop duplicates by `id`, and sort by `(ts, id)`.
3. Fold into state: since CAR-373 by line ("Line marks"); what follows is
   the old fold (`foldLegacy`), which still reads old-format events. Every `patchset-started` is a patch
   set, in start order (a repeated number or snapshot id is ignored), each
   with its own state map keyed by its snapshot id; then, replaying the rest
   in order, a human `cluster-state` sets its cluster's entry in the patch
   set on its snapshot id (none: ignored), a human `lines-state` marks its
   lines of a cluster that holds no whole mark (reviewed lines and crossed
   lines, each taking its lines from the other; lines the engine carried
   stay carried while marked as they were: "`lines-state`" above), a human `since-lines-state`
   replaces the patch set's mark on since-only pieces of its (since, path),
   a `carried` entry sets the `to`
   patch set's entry as `{ state, carried: { from, rule } }`, a
   `split-carried` entry fills a piece that holds nothing yet with its
   hunk's mark ("Split carries"), a `lines-carried` entry marks its `lines`
   of a cluster that holds nothing but line carries, as `{ state:
   unreviewed, lines, crossed, linesCarried: { from, lines } }`, only when
   its source cluster holds a human mark (not carried, whole or by lines,
   its own lines beside a line carry counting: CAR-333) on the
   counterparts in `fromLines` in that state, every one of them (the
   carried guard, by line: an entry with any other counterpart marks
   nothing), and a human `thread-placed` is kept for reading as a move ("Thread moves").
   For
   each `(patch set, cluster)`, the last event wins, so a human mark after a
   carry overrides it.
   **The carried guard** (principle 2): an entry counts only when `from`
   and `to` are known patch sets and, at that moment of the replay, the
   source cluster (`fromKey` in `from`) holds a human state (not itself
   carried) that is `reviewed` or `crossed-off` and equal to the entry's.
   An entry whose source is unreviewed, missing, carried, of another state,
   or set only later, and an event naming an unknown patch set, are ignored
   entry by entry: a forged or stale carry can only leave the target
   unreviewed. The other half, that the target cluster really is the same
   change, is the engine's correctness, covered by its own tests.
4. Cache the parsed events in memory, keyed by the ref and its tip OID
   (`RefStore.readEvents`, a bounded map). A commit's history never changes,
   so an unchanged tip skips `git log`; folding the cached events again is
   cheap. The tip itself is asked of the clone's shared `git cat-file
   --batch` (`readRef`, `src/server/catFile.ts`), no process per read: a
   page reads its progress ref many times, and a `git rev-parse` each cost
   ~90 ms on Windows (CAR-320). crb reads git data only through git's CLI,
   never git's own files (CAR-326; `src/server/gitFiles.test.ts` fails on
   code that names them). git resolves a ref afresh on every line the
   process reads (the loose ref, then `packed-refs`, rechecked by stat), so
   nothing is cached and a write by anyone shows at once. A ref whose
   object the clone lacks reads as no ref (git answers "missing" for both):
   its review reads as empty, never as more coverage.
5. A caller that reads many refs at once (Home's started-reviews scan,
   `StartedReviews.list`) never starts a git per ref: one `git for-each-ref`
   lists the tips it needs (`RefStore.tips`), and the tips that moved since
   its last scan are read together in one `git log --stdin`
   (`RefStore.eventsOfTips`), split per tip by walking parents (a tip whose
   history is broken is isolated by halving the batch, failing only itself).
   The scan keeps each review's summary and coverage keyed by its meta and
   progress tips (an unreadable review too, as not started), so a load where
   nothing moved costs one `for-each-ref` per clone, however many reviews
   were started (CAR-307). Not even that while no crb write touched the
   clone (CAR-326): every ref update crb makes (`RefStore.transaction`, in
   the server and the CLI alike) rewrites the clone's stamp, before the
   update and after it, a file crb owns outside git
   (`<cache>/carbonless/ref-stamps/`, `src/server/review/refStamp.ts`; a
   write another program holds is tried again, a final failure logged), and
   a scan lists a clone's refs again only when its stamp changed, or 5
   minutes passed (a write that never stamped: a hand-run `git update-ref`).
   The stamp also carries the process's own count of its writes to that
   clone, so the server's own writes (an unmark included) show on its next
   Home load even when no stamp file can be written: Home never reads
   higher than the refs say. Stamps untouched for 30 days are dropped. A
   warm Home load with nothing written starts no git at all, however many
   clones; a cold one (after a restart) a `for-each-ref` and a `git log`
   per clone. A meta ref merged from two copies may hold two
   `review-created` events; every reader takes the earliest by `(ts, id)`
   (`reviewCreated`), whatever order it read the commits in. A write by
   another tab or the crb CLI stamps the clone and moves a tip, and the
   next scan sees it; a future fetch of `refs/crb` (CAR-12) must stamp too.
   It must also fetch every ref's commits: a ref whose commit the clone
   lacks reads as no ref (a patch-set pin as no pin), not as an error.
6. Opening a review by id when the server doesn't hold it (`/r/<id>` after
   a restart, `findReviewById`) reads the clone its hint names
   (`<cache>/carbonless/review-clones/<id>`, written when a review opens
   and when a scan finds it): its meta ref through that clone's shared
   `cat-file`, the one the open goes on to use, so no git per clone. A
   missing or wrong hint costs the old scan, a `for-each-ref` per clone,
   and leaves the right hint behind. Hints untouched for 30 days are
   dropped (that review's next lookup scans once). crb's flows are checked
   to open no file inside a git directory (`src/server/gitFilesSpy.test.ts`,
   an fs spy; `gitFiles.test.ts` greps as a backstop).

This is the same idea as git's `cat_sort_uniq` notes merge (concatenate, sort,
drop duplicates), applied to the commit graph: the set of events is the union of
everything reachable from the ref, so merging two copies never conflicts.

**Coverage** is computed exactly as in the parity spec: clusters come from the
git diff of the snapshot being reviewed, and take their states from the map
of the patch set on that snapshot id (`buildReviewView`), so an earlier patch
set folds against its own snapshot the same way as the latest. A cluster with
no folded state is unreviewed. A folded state with no matching cluster is
ignored. Only the reviewer's own progress ref is folded. States only count
against the patch set's own snapshot, and anything ambiguous stays
unreviewed: two clusters sharing one identity (never expected). A
`crossed-off` state counts as crossed off with or without a reason; crossed
off never counts as reviewed. A carried state keeps its `carried` mark in
the view, so the page can show where it came from.

## After a push

- A reviewer with a patch set keeps seeing their latest patch set's snapshot:
  its merge base and head, as recorded in `patchset-started` and pinned by
  `patchsets/<n>` and `patchsets/<n>-base`. Newer pushes are shown beside it
  (the re-review design's patch set graph; until it lands, a banner).
- Coverage is computed against that snapshot's diff, so a push never changes
  what the reviewer sees as reviewed or unreviewed.
- A reviewer with no patch set yet sees the current head.
- Any earlier patch set opens as reviewed (`Session.reviewAt(n)`): its
  snapshot is rebuilt from the pins and its hunks and context load by its
  snapshot id like the current one's; writes against it are refused.
- Moving to a newer push starts the next patch set with its carries (the
  re-review design's engine and UI; the store side is "Writing").

## Last-seen head

The PR's head when this crb instance last opened a review is kept outside
git, as `$XDG_STATE_HOME/carbonless/seen/<review-id>.json` (`{ head, at }`,
written atomically on every open after the previous value was read into
`SessionInfo.lastSeen`; `src/server/seen.ts`). An open made by the queue of
analyses (CAR-604) isn't the reviewer's look: it writes nothing, and the
head is noted once they come, by `crb` or a page
(`SessionRegistry.openUnattended`, `Session.noteSeen`). It is UI state,
private to the instance: it lets the page say what is new since the reviewer last looked
before any patch set exists, and it never affects folding or coverage. An
unreadable or malformed file reads as none. crb serve deletes the notes of
reviews no clone in the cache holds anymore, written over a day ago (one
`git for-each-ref` per clone; nothing is deleted when a folder of clones or
a clone can't be listed, or the cache has no clone at all:
`src/server/diskCaches.ts`, CAR-338).

## Sync with the remote

**Not in the first milestone** (reviewer's decision, 2026-10-23). The PR review
parity milestone keeps all refs in carbonless's private clone and pushes
nothing, so it has no squash before push, no fetch of review refs, no "who else
started" check and no compaction. Writing there is: one commit per write,
compare-and-swap, no push. The format below stays ready for sync.

- **On by default** (once sync exists). Review refs are pushed to the PR's remote, so a reviewer's
  slug and their progress are visible to anyone who can read that remote's refs.
  A per-repo setting turns sync off. *(Builder's call on where it lives.)*
- **Fetch only what's open.** For a review the reviewer opens, fetch its
  `meta` and the reviewer's own shared refs (an allow-list:
  `reviewers/<reviewer>/progress`, `reviewers/<reviewer>/patchsets/*`,
  `reviewers/<reviewer>/artifacts` and `reviewers/<reviewer>/artifact-pins/*`;
  never `agent/`, `glossary`, `chapters`, `triage` or any private ref added later), plus the single
  `refs/crb/lookup/<source>/<key-hash>` lookup ref. Never fetch `refs/crb/*` as a whole:
  with 100k reviews that made a fetch with nothing new take 2 s instead of 8 ms.
- **Who else started:** list other crb reviewers with
  `git ls-remote <remote> 'refs/crb/reviews/<id>/reviewers/*'`. This reads ref
  names only and fetches no objects. It complements, and doesn't replace, the
  parity spec's "Who's on it" section, which covers reviewers in other tools from
  GitHub's data (requested reviewers, submitted reviews, commenters). The ref
  check adds crb reviewers who haven't submitted anything on GitHub yet. A
  GitHub review that's started but not submitted is visible only to its author,
  so neither source can show it. Neither source feeds coverage.
- **Fetch into a separate namespace**, for example
  `+refs/crb/reviews/<id>/meta:refs/crb-remotes/<remote>/reviews/<id>/meta`.
  Never fetch straight over local refs that may have unpushed events.
- **Integrate:** the squash step does it. Because the squashed commit is built
  on top of the fetched remote tip, events that arrived from another machine
  are kept through ancestry and local ones are added on top. No merge commits
  are needed.
- **Push** only meta and the reviewer's own allow-listed refs (`progress`,
  `patchsets/*`, `artifacts`, `artifact-pins/*`), with `--atomic`. The
  artifacts ref's commits carry blobs, so a push sends them; a reviewer
  without push access keeps theirs local ("not shared"). A ref not on the list (the agent
  threads, the glossary, the chapters, the triage, anything private added later) stays local by
  default.
  Regular pushes are plain fast-forwards. Only compaction pushes with
  `--force-with-lease`.

## Compaction

Built 2026-11-27 (CAR-13). Once GitHub says a review's PR is merged or closed
(its state, never history's shape: principle 7), crb rewrites each of the
review's event refs that holds more than one commit (`meta`, and each
reviewer's `progress`, `agent/threads`, `glossary`, `chapters`, `triage` and `artifacts`; never a patch set's pins, never
the lookup ref) to a single root commit holding every event line of its
history (`src/server/review/compact.ts`). The old commits become
unreachable, so a later prune can drop them.

- **When.** On opening a started review of a PR that is over (`Session`,
  in the background after the open's own writes; `close()` waits for it),
  and when Home lists a started review of a merged or closed PR (once per
  process per review, one review at a time, off the request path; the
  test hook's reset waits for one under way). The two share one run when
  they ask at once. A compacted ref with nothing new is left alone (its tip
  has no parent: one `for-each-ref` tells). A write after compaction (marks
  on a merged PR stay possible) lands on top as usual; the ref is compacted
  again only once `RECOMPACT_AFTER` (20) commits sit on its compacted root,
  since each compaction leaves a full copy of the history unreachable until
  a prune, and reviewers often finish a review after the merge.
- **No event lost, no fold changed.** The compacted commit carries the
  event lines over verbatim (every line past a message's summary line that
  starts with `{`, trimmed: all `parseEventLines` can read; anything else
  in a message, which no reader reads, is not kept), in the order readers read them now (`git log
  --reverse`, the summary line of each message skipped, as `parseEventLines`
  does), dropping only exact duplicate lines. Lines this version can't read
  (a newer crb's type or version, a malformed line) are kept too, since a
  later version may read them. *Departure from the first design* ("every
  event, deduplicated and sorted"): sorting or deduplicating by id could
  change which of two events with one id a reader keeps, and parsing would
  drop the unknown ones; keeping the lines and their order makes every fold
  (coverage, marks, carries, placements, agent threads, the review's
  metadata) identical by construction. A test folds a review with every
  kind of event before and after and gets the same state, the same lines
  in the same order; another reads Home's started summary (coverage, last
  action) and MCP's listing before and after.
- **Marked.** The commit's last line is a `compacted` event (`by: "auto"`,
  `from`: the old tip, `commits`: how many it replaced), in every compacted
  ref, not only `meta`: refs are fetched one by one, so each must say it was
  rewritten. Readers fold nothing from it; older ones skip it as an unknown
  type. Its `ts` is when crb compacted, not anyone's activity: nothing that
  shows or sorts by latest activity (Home's and search's "last acted", MCP's
  `lastActivity`) counts it (`isActivity`, `events.ts`). Stampers (a new
  event is stamped after the ref's newest) still see it, which only keeps
  new events after it. Its summary line says `crb: compacted <n> commits`. The reviewer's
  refs keep the reviewer as author; `meta`'s is the reviewer whose crb
  compacted it.
- **Old marks become line marks** (CAR-373). In a progress ref holding
  old-format marks (`cluster-state`, `lines-state`, `carried`,
  `lines-carried`, `split-carried`), compaction replaces them with line
  marks (`convertLegacy`, `src/server/review/convert.ts`): per patch set,
  its carried lines as `marks-carried` (the line pairing taken from the old
  carry events through both patch sets' snapshots) and the reviewer's own
  as one `line-marks`, stamped at the patch set's start, placed after its
  `patchset-started`; every other line as it was. Each patch set's snapshot
  is built from its pins (else its record). The result is folded and kept
  only when it folds to the same patch sets, line marks, since marks and
  placements as the original (checked every time, `sameProgress`);
  otherwise (a snapshot that can't be built, an old event an older crb
  wrote after the upgrade, a carry whose pairing can't be told) the ref is
  compacted verbatim, as before. So "No event lost, no fold changed"
  still holds: the fold is the same, by check, not only by construction.
  A ref compacted before that still holds old marks is compacted again,
  once, whatever `RECOMPACT_AFTER` says (a single-commit progress ref is
  read for it: one `git log` per such ref per run).
- **What conversion changes.** Old events that fold to nothing (a key no
  cluster has, a carry whose source wasn't marked) are dropped (an old
  carry into a patch set leaves an empty `marks-carried` at its time, so
  the latest activity stays put). Converted events are stamped at the
  last old event they replace, and a conversion that would move the
  latest activity (Home's "last acted") is refused. **A crb older than
  CAR-373 reads a converted review as unreviewed** (it skips the new
  types): after a downgrade, its marks are lost to it (fail closed).
- **A failed conversion** (verbatim compaction): one that can't fold the
  same (or whose pin names another snapshot) is recorded in the
  `compacted` marker (`details.unconverted`, read by compaction only,
  never by a fold) and tried again only when the ref is compacted again
  anyway; one whose snapshots couldn't be built (maybe transient) records
  nothing and is tried again by the next process.
- **On open** (CAR-383). Opening a review whose PR is open converts the
  reviewer's progress ref the same way (`convertProgress` in
  `compact.ts`, `ReviewService.convertOldMarks`), with compaction's
  rewrite and its guarantees: the fold is checked the same or nothing is
  written; a snapshot that can't be built writes nothing (the next open
  tries again); a mismatch is recorded in the marker and not tried again
  until an older crb writes an old mark on top. It writes only to
  convert or to record a mismatch, never just to squash; the result is a
  compacted root (a `compacted` marker), so a later compaction counts
  `RECOMPACT_AFTER` from it. It runs after the open, in the background
  at low git priority under an activity of its own (the page renders from
  the unconverted ref meanwhile: the same marks either way); the
  session's close waits for it. It builds its snapshots from the pins on
  its own, never through the session's shared ones, so a page read of
  the same patch set (the since view) never waits on a build started at
  background priority. The cost: an earlier patch set's snapshot may be
  built twice, by the conversion and by the page, and only on the open
  that converts a review still holding old marks. An open of a review
  already converted reads only its events, as the page does (cached by
  tip): no history walk. A mark written while it converts makes its
  compare-and-swap fail: it reads the new tip and converts again (5
  tries, else left as it was), so the mark is kept. Never in a view of the past or a pinned
  head (dev modes); a review whose PR is over is compaction's.
- **Other clones of a converted ref.** Nothing pushes or fetches review
  refs yet (sync, CAR-12, is not built): each clone converts its own copy
  when it opens the review. Once sync exists, a rewritten ref is like any
  compacted one: its tip holds a `compacted` marker, so a client replaces
  its copy instead of merging (keeping its own unpushed events, rebuilt
  on top) and pushes it with `--force-with-lease`; an old crb that merged
  the old history back would bring old events back, which the next open
  converts again (they fold the same).
- **A downgrade.** A crb older than CAR-373 skips line marks. Before
  CAR-383 only merged or closed reviews were converted; now every review
  the reviewer opens is too. So after a downgrade below CAR-373 (a
  withdrawn release, or an older crb pinned on purpose), **every review
  opened since the upgrade shows its marks as unreviewed** in that older
  crb: nothing reads as more reviewed than it is (fails closed), but the
  reviewer has to mark those reviews again there. Upgrading again shows
  them as they were (nothing was lost from the ref).
- **Dropping old events.** After CAR-383, old events remain in: reviews
  nobody opens again (open PRs abandoned before the upgrade, closed ones
  Home never lists), refs whose conversion is refused (a recorded
  mismatch, or snapshots that never build: commits gone from the clone),
  and copies on machines still running an older crb. Dropping the old
  reader therefore still needs a cutoff after which such reviews read
  unreviewed (fails closed, loses marks), or a sweep that opens every
  started review (Home's list could run it). Until then the reset in
  "Line marks" is the only old-format write.
- **Concurrency.** Each ref is its own compare-and-swap (`update-ref <ref>
  <new> <old>`): a write that lands while it builds (another tab marking a
  line) makes it read the new tip and build again, up to 5 tries; a ref
  that keeps moving is left as it was, never half done. Refs are compacted
  one by one, not in one transaction: each is consistent on its own.
- **Sync (CAR-12, not built).** A client that sees a remote ref whose tip
  holds a `compacted` event replaces its copy of that ref instead of
  merging (keeping only its own unpushed events, rebuilt on top), otherwise
  the old history comes back. Pushing a compacted ref needs
  `--force-with-lease`.
- **Cost.** One `for-each-ref`, then per ref a `log`, a `commit-tree` and an
  `update-ref`: the same at 4x the events and with 4x the other reviews in
  the clone (`compact.test.ts`).
- **When the old commits go.** Nothing crb runs deletes them: `gc.auto=0`
  and clone maintenance never prunes (CAR-325). They go on a prune (`git gc
  --prune=<date>`, `git prune`) or a full repack that drops unreachable
  objects (`git repack -a -d` without `-k`/`-A`/`--cruft`). Until then
  compaction saves what a pack holds reachable, not disk. A safe policy
  (proposed, not built): `git prune --expire=2.weeks.ago`, at most weekly.
  What makes it safe is the expiry window, not a lock: compaction and every
  ref write run outside the repo lock, and a commit just built but not yet
  swapped in is unreachable for that moment, so only objects older than the
  window may go. crb needs no unreachable object for two weeks (a PR head
  read by OID is fetched again on every open, and the `compacted` event's
  `from` is informational). Reflogs keep old tips alive past a prune if a
  user's global config sets `core.logAllRefUpdates=always`; crb's bare
  clone writes none otherwise.

Measured 2026-11-27 (git 2.53, a synthetic progress ref, one event per
commit, random 64-hex cluster keys and snapshot ids):

| Events | Commits | Reachable, packed (`repack -a -d`) | Loose before | After compaction + repack -a -d |
|---|---|---|---|---|
| 300 | 300 → 1 | 52.5 KiB → 19.6 KiB | 303 objects, 1.2 MiB | 1 pack, 20 KiB |
| 1,200 | 1,200 → 1 | 205 KiB → 76 KiB | 1,203 objects, 4.7 MiB | 1 pack, 77 KiB |

Right after compaction the old objects are still all there (one new loose
commit is added); `git maintenance run --task=loose-objects
--task=incremental-repack` packs them but keeps them (2 packs, 82 KiB at
300 events); only the full repack or a prune drops them.

Closed reviews are kept forever, compacted, along with their lookup refs.

## Deferred

- Sharing hand placements (moves, and old `thread-placed`) with other
  reviewers: decided when sync is designed (owner, 2026-11-18: "Let's not
  think about syncing or sharing, as we're not there quite yet").
- Earlier patch sets are read-only in this round (owner, 2026-11-07).

## Measurements

From a simulation on this machine (git 2.53, synthetic repos, local `file://`
transport). GitHub's server-side behavior was not measured. The simulation
scripts are not in the repo yet.

**Storage per review** after `git gc`. Typical review: 2 reviewers × 150 events,
40 files, 3 revisions. Every event holds three random OIDs, so these are on the
pessimistic side.

| Layout | One commit per event | One commit per 10 events |
|---|---|---|
| Nested state tree per file | 333 KiB | 147 KiB |
| One flat state file | 221 KiB | 73 KiB |
| **Events in messages, empty tree (chosen)** | 105 KiB | **37 KiB** |

With at most one commit per event and squash before push, a review's local copy sits
near the 105 KiB column until squashed and garbage-collected. Squashes happen
every several events or more, so what reaches the remote should land at or
below the 37 KiB column.

A heavy review (3 reviewers × 600 events, 200 files, 6 revisions) took about
2 MiB with the nested layout.

**A patch set start with carries**, measured 2026-11-07 in
`src/server/review/reviews.test.ts` ("storage: a start carrying 200
clusters"): the commit holding `patchset-started` and one `carried` event of
200 entries, raw (`git cat-file -s`) and deflated (as git stores it):

| 200 entries | raw | deflated |
|---|---|---|
| every `fromKey` equal to `key` (omitted; the exact rule's usual case) | about 20 KB | about 8 KB |
| every `fromKey` different (renames, moved context) | about 35 KB | about 15 KB |

An entry is one or two 64-hex cluster keys and a state (about 90 or 170
bytes); the design doc's 7 KiB estimate assumed 32-hex keys. The test
asserts under 20 KiB raw and 10 KiB deflated for the first case and 40 KiB
and 20 KiB for the second. A review's cost still depends only on its own
size: one such commit per patch set start per reviewer, nothing per
cluster.

**A line carry**, measured 2026-11-17 in
`src/server/review/reviews.test.ts` ("storage: a start carrying lines
into 200 clusters"): the start's commit with one `lines-carried` event of
200 entries, each two 64-hex keys, a state and two ranges of two pairs
(`lines`, `fromLines`): 44,937 bytes raw, 15,675 deflated (about 225 bytes
an entry raw). The test asserts under 60 KiB raw and 30 KiB deflated. It
is written only in a start's commit, once per patch set per reviewer, one
entry per (cluster, earlier cluster, state): a grown cluster's few
unchanged lines, never one per line.

**A split carry**, measured 2026-11-15 in
`src/server/review/reviews.test.ts` ("storage: a split carry is one small
commit per patch set"): one commit holding one `split-carried` event, once
per patch set per reviewer, only for reviews that had marks on hunks that
now split. 600 entries (200 hunks reviewed whole, each cut in three), two
random 64-hex keys and a state each: about 103 KB raw, 31 KB deflated. One
entry for part of a piece (with `from` and `lines`): 587 bytes raw, 400
deflated. The test asserts under 120 KiB raw and 60 KiB deflated for the
first, 1 KiB raw for the second. Since CAR-235 every added file with a
blank line between code splits, so a review in progress with such a file
writes one on its next open (one entry per piece of each marked file); a
review started after the change never writes one.

**Whole-file marks on added files** (CAR-235, measured 2026-11-24 with
`buildSnapshot` and `ReviewService.recordStates` on this repo's files,
added in one commit): "Mark all reviewed" or a cross-off writes one
`cluster-state` event per cluster (about 300 bytes raw each), so its commit
grows with the blocks of the file. Before the cut, each was one event (0.5
KB raw, 0.3 KB deflated).

| Added file | Lines | Clusters (was 1) | Mark all, raw | deflated |
|---|---|---|---|---|
| `splitCarry.ts` (typical) | 120 | 5 | 1.8 KB | 0.6 KB |
| `snapshot.ts` | 611 | 30 | 9.7 KB | 2.0 KB |
| `session.ts` | 2,733 | 117 | 36.3 KB | 6.8 KB |
| `pnpm-lock.yaml`, cut (before the blocklist) | 4,084 | 916 | 276.6 KB | 51.3 KB |
| `pnpm-lock.yaml`, blocklisted (now) | 4,084 | 1 | 0.5 KB | 0.3 KB |

A cross-off with a reason is about the same (298 KB raw, 50 KB deflated for
the lockfile). Each later patch set start then carries every piece: about
90 bytes raw an entry, so about 80 KB raw for the lockfile per reviewer per
start. Cut, one click on a big lock file took a review past the 50 KiB
target above, so lock files are not cut (owner, 2026-11-24: "skip the
custom split on a blocklist of files (like lock), and accept the size for
the rest"). A compact whole-file entry was considered and declined: it
would tie stored marks to how a file is cut, and a later change to the cut
could have unforeseen consequences.

**Line marks** (CAR-373), measured 2026-11-30 in
`src/server/review/reviews.test.ts` ("storage: line marks", "storage: a
start carrying 200 clusters, by line"), the same actions as the
measurements above, before and after:

| What | Before (cluster keys) | After (line marks) |
|---|---|---|
| One piece ticked (one commit) | 821 B raw, 363 deflated (reset + `lines-state`) | 448 B raw, 312 deflated (one `line-marks`) |
| Mark remaining on 30 clusters of a file (one commit) | about 9 KB raw (30 `cluster-state`, ~300 B each) | 1,111 B raw, 517 deflated (one entry, 30 ranges a side) |
| Heavy review: 200 files, 600 clusters each ticked in 5 writes, a since piece per file, squashed | 5,600 events, 1.8 MB raw, **67 KiB deflated** | 3,200 events, 0.9 MB raw, **25 KiB deflated** |
| A start carrying 200 clusters (one commit) | 20 KB raw / 8 KB deflated (`fromKey` = key); 35 / 15 (other keys) | 21 KB raw (same lines); 30 KB (moved); 38 KB (moved and renamed) |

The carry's deflated size in the test (1.4–1.6 KB) is low because its
synthetic paths and line numbers repeat; real paths and numbers compress
less, but an entry holds no 64-hex key (the old entry's incompressible
part), so expect it at or below the old figures. A line-marks write no
longer grows with how a file is cut: "Mark all reviewed" on an added
file is one entry whatever its blocks (the old table below counted one
`cluster-state` per block). The test asserts the heavy review under
100 KiB deflated, a piece's commit under 1 KiB, the carry under 50 KiB raw.

**Cluster layouts** (CAR-240), measured 2026-12-03. A `cluster-layout`
event with 10 cuts is 577 bytes of JSON. Two-sided cuts (`{ o, n, by }`,
2026-12-07) are no bigger: ten of them are 301 to 311 bytes of JSON
against 331 for ten `{ before, by }`, so the figures below hold. A
10-file review, built in a throwaway repo (10 files of 120 lines, each
with a 60-line hunk changed) and driven through `ReviewService.recordLayout`
(the same path as the page and MCP): each file's hunk split into three
(its first edit), then five of the files split once more, 15 events in all
(3 or 5 cuts each; the first edit of a run also stores the run marker).
`git cat-file` sizes of the commits, and zlib of the commit object, as git
stores it:

| What | raw | deflated |
|---|---|---|
| One `cluster-layout` commit (3 cuts) | 556 B | about 350 B |
| The 15 layout events, as JSON lines | 5,269 B | 562 B |
| The 15 layout commits, one each | 8,630 B | 5,232 B (each deflated alone) |
| The same 15 events squashed into one commit (what is pushed) | 5,409 B | 645 B |
| The latest layout of each of the 10 files only | 3,609 B | 463 B |
| A start's commit with one `layout-carried` of those 10 files | 2,011 B | 352 B |

So ten edited files cost 0.5 to 5 KB depending on how many commits are
kept. The raw size is above the design's estimate (2 to 3 KB, about 10 bytes
a cut): an event is about 30 bytes a cut plus its ids and path. It is still
small, under 1 KB deflated. Nothing is written for a file nobody edits, so cost grows with
edits, never with PR size, and one `layout-carried` per patch set holds
every file. The measuring test was a throwaway (not in the repo).

**Everyday git** (ms, median of 5) on a 3,000-commit, 2,000-file repo, with the
review refs on the remote and the clone using the default refspec:

| Reviews on remote | status | log -50 | switch | commit | fetch | clone | `log --all -1` |
|---|---|---|---|---|---|---|---|
| 0 | 4 | 3 | 4 | 5 | 8 | 312 | 4 |
| 10k (30k refs) | 4 | 4 | 3 | 6 | 8 | 329 | 14 |
| 100k (300k refs) | 4 | 4 | 4 | 5 | 8 | 314 | 112 |

Default clones and fetches don't see `refs/crb/*` at all: they ask only for
branches and tags, and with git's protocol v2 the server only advertises refs
the client asks for. A single-review prefix lookup took 4 ms at both 0 and 100k
reviews.


**PR presets** (CAR-334, `src/server/preset/apply.test.ts`, "storage"): a
3-patch-set preset with a full-diff mark, a since mark and a dropped mark
writes 8 events on the reviewer's progress ref and 8 refs for the review
(meta, progress, two pins per patch set), the same refs as the same case
written untagged; the progress ref's commits weigh 4007 bytes against
3611, the difference exactly the `details.preset` tags (~40 bytes an
event, ~60 on a patch set start and its carries). A Reset to preset adds
one such review under its own id (plus a ref per copied agent-threads or
glossary ref, sharing their objects) and nothing to any other review.

## Testing

- Unit: event parsing and validation (unknown types skipped, the write rules
  above); fold determinism (same events in any order and duplicated give the same
  state); last-event-wins; the coverage join from the parity spec; a `reviewed`
  event in another reviewer's progress ref never changes this reviewer's
  coverage.
- Unit, re-review: `carried` and `thread-placed` round-trip, and each way
  they can break the write rules is dropped on read and refused on write;
  the fold keeps every patch set with its own map, and each way a carried
  entry can be wrong (source unreviewed, missing, itself carried, of another
  state, set later; an unknown `from` or `to`) leaves the target unreviewed;
  a human mark after a carry wins; `buildReviewView` applies PS1's states to
  PS1's snapshot and PS2's to PS2's.
- Unit, split carries (`splitCarry.test.ts`, `fold.test.ts`,
  `events.test.ts`): a whole mark, a crossed-off one with its reason, line
  marks covering a piece whole or in part, in one state or two, a carried
  hunk's mark staying carried, idempotence (nothing on a second read), a
  stored key matching nothing old or new staying unmatched, a piece's own
  mark never overridden, an entry before its hunk's mark or of another
  state marking nothing, a split piece as the next patch set's carry
  source; `carrySplits` writes once and onto a read-only patch set, and a
  reader skipping the event sees the hunk's own mark
  (`reviews.test.ts`); the session carries for the latest and an earlier
  patch set (`session.test.ts`).
- Git integration, with throwaway repos (`test/git-fixture.ts`): compare-and-swap
  retry; squash before push keeps every event, builds on the remote tip and
  pushes as a fast-forward, including when another machine pushed in between;
  fetch of a single review into `refs/crb-remotes/`; a default clone of a repo
  with crb refs gets no `refs/crb/*`; compaction keeps every event; a patch
  set's head is still readable after the branch is force-pushed and
  `git gc --prune=now` runs, and its merge base after the base branch is
  deleted; clone maintenance leaves no loose objects and at
  most 3 packs after 8 or 32 fetches, keeps every commit fetched by ID and
  every unreferenced object and a review's commits a ref rewrite left
  unreachable, never runs beside a repo-lock holder and at
  most once a day (`maintenance.test.ts`); with a git config that sets a real user email, crb commits still
  carry only the slug and tool identities; starting PS2 writes `since`, the
  carries and both pins in one commit and one transaction, twice at once
  ends with one PS2, a write against PS1 is then read-only, and against an
  unknown snapshot without a start stale; the 200-entry carry's size.
- Playwright: state persists across restarts through the refs; a revision the
  reviewer never acted on doesn't create a patch set; after a force-push, a
  reviewer with a patch set still sees its diff and progress unchanged, with
  the newer-pushes banner.

## Open questions for the reviewer

None at the moment.
