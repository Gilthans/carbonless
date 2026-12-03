# PR presets: a PR that opens with its patch sets and marks already made (CAR-334)

Status: draft for the owner's approval (2026-12-03), with the owner's answers of 2026-12-03 folded in. Supersedes the "mark
through one crb" step of PR #296.

## Intent

> "I want this to be something generic. E.g., a PR can have a marker that
> pre-sets its patchsets, and we use this only in these gallery PRs. The idea
> is that I want anyone with the link to see the same patchsets, so I can
> showcase re-review features to others. We can also use this in scratch PRs
> for a session to show me a specific case." (owner, 2026-12-02)

> "I'd like to support storing the mark as metadata as well, so the gallery
> can showcase marked progress as well. But this is only the state that is
> created when first opened - the user can still change things in the
> review." (owner, 2026-12-02)

> "I'm OK with that solution" (owner, 2026-12-03, on approach 1 below)

> "If a PR uses this feature, there should be a noticable banner in the
> overview page that says this PR has pre made marks. The banner should
> have the option to reset to the original state if there are any local
> changes, and it is allowed to have marks premade on patchsets, since this
> is a telegraphed gallery case. I want all this implemented in the first
> go" (owner, 2026-12-03)

Today a gallery case's patch sets and marks live only in the refs of the
one crb that built it (`scripts/gallery/README.md`): anyone else who opens
the PR sees its current head as PS1 with nothing marked, so a re-review
showcase can't be shared by link. A **preset** makes the case part of the
PR itself: whoever opens it, in their own crb, gets the same patch sets and
the same starting marks, then reviews on from there as usual.

Two uses: the gallery's showcase PRs (shown to other people), and scratch PRs
an agent builds during a session to show the owner one specific case.

## Goals

- A PR can carry a hidden marker naming a preset. On a reviewer's first open
  of that PR, crb starts the preset's patch sets PS1…PSn, in order, each
  with the re-review engine's carries from the one before, and records the
  preset's marks on each, through the same save path as the reviewer's own.
- Two people opening the same link see the same patch sets and, until they
  change something, the same marks.
- After that first open the review is the reviewer's own: every mark can be
  changed, and later pushes start patch sets as for any PR.
- A noticeable banner on the Overview page says the PR has pre-made marks,
  and which preset marks did not apply.
- The banner offers **Reset to preset** whenever the reviewer's state
  differs from the preset's: the review goes back to exactly what a first
  open makes.
- Preset marks can be made in the full diff or in the since view of any
  later patch set against an earlier one (principle 9).
- The gallery builder (#296's `pnpm gallery-case`) writes presets instead of
  marking through a crb, so building a case needs no running crb.

## Non-goals

- Comments, threads, agent conversations and verdicts in a preset. They live
  on GitHub or in private refs; a case that needs them keeps building them
  as today.
- Reproducing an old engine's behaviour: the carries are computed by the
  opening crb's engine (as #296 already notes for CAR-308).
- Presets on any repo but the allowed ones (below), and any way to turn the
  allow-list off.
- Syncing review refs: presets work per crb instance, as everything does
  until sync exists.

## Anti-goals (a failure even if it works)

- A preset marking anything on a real PR. A PR body is written by whoever
  opens the PR; on a real repo a marker would let a PR author pre-mark their
  own change as reviewed. Hence the allow-list in code, and no override in a
  PR.
- A preset mark covering more than its named lines, or a line it can't find
  exactly. When in doubt, the line stays unreviewed (principle 2).
- Reaching outside the review's own data: no new ref namespace, no hand-made
  progress refs (CAR-334's earlier rule), no write to GitHub.
- An open of a preset PR that fails because the preset is broken. A broken
  preset opens as a plain PR and says why.

## Constraints

- **Principle 2: a departure the owner approved.** A preset mark is not
  something this reviewer read. The owner approved it on these terms
  (2026-12-03): "it is allowed to have marks premade on patchsets, since
  this is a telegraphed gallery case". "Telegraphed" is what keeps it
  inside the principle's intent: the reviewer is never in doubt that these
  marks are not theirs. So it holds only together with: the allow-listed
  repos only; the Overview banner on every preset review; a tag on each
  preset event; and a mark that doesn't match exactly is dropped, never
  widened. A bulk preset mark (`review-remaining`) covers only the lines
  its view shows (the owner's mark-only-visible rule, 2026-11-29): in the
  since view, the interdiff's lines.
- **Principle 3 and GitDB.** No new ref kind and no change to the event
  format beyond an informational `details` key: a preset writes the same
  `patchset-started`, `marks-carried` and `line-marks` events, pinned by the
  same `patchsets/<n>` refs, as a reviewer walking the case. The preset
  itself is one ordinary branch on the playground repo, fetched narrowly
  (one ref) only when a PR's marker names it. GitDB 18: everything read from
  the PR body and the preset branch is untrusted.
- **Principle 7.** A preset's patch sets are `(base tip, head)` pairs like
  any snapshot; their shapes (append, amend, squash, rebase) come from the
  engine, not from how the preset was built.
- **Principle 9.** Preset marks work in the since view as in the full
  diff (below), every preset patch set opens in the since view as if walked
  by hand, and the banner and Reset cover both.
- **Principle 8.** While the preset is being applied or reset, the open
  shows its loading state; a review mid-application never shows as an
  empty one, and the banner's state never shows before the answer.

## Approaches

1. **Marker in the PR body pointing to a preset branch** *(the owner's
   pick)*. The PR body carries `<!-- crb-preset: crb-preset/<case> -->`. The
   branch `crb-preset/<case>` holds the preset file and keeps every patch
   set's commits reachable. On first open crb applies it through the normal
   write path. Reuses #296's case description and builder; removes #296's
   step of marking through one private crb.
2. **The whole preset as JSON in the PR body.** No extra branch for the
   data, but the earlier heads still need branches to stay fetchable, the
   body has a 65,536-character limit, and anyone editing the description can
   break it.
3. **Push a ready-made review into `refs/crb`.** Hand-written progress refs,
   which CAR-334 already ruled out; a review belongs to one reviewer, so it
   wouldn't open as anyone else's; and it bypasses the write rules
   (`validateForWrite`).

## Design

### The marker

A line in the PR body: `<!-- crb-preset: crb-preset/<case> -->` (an HTML
comment: GitHub doesn't render it). crb reads the PR body in the same
`gh pr view` call it already makes on open (`fetchPrMeta` gains `body`).
Only the first marker counts. The name must match
`^crb-preset/[a-z0-9][a-z0-9-]{0,62}$`; anything else is ignored and noted
(see "The banner").

### Where presets apply

Only when the PR's repo is on the allow-list: built in,
`gilthans/carbonless-gallery` and `gilthans/carbonless-scratch` (compared
lowercased, from `PrMeta`'s canonical owner/repo), plus any repos the
reviewer adds to their own config (`presets.repos: ["owner/repo"]`, in
`~/.config/carbonless/config.json`). On any other repo the marker is
ignored silently: nothing fetched, nothing shown.

### The preset branch

`crb-preset/<case>` lives in the PR's base repository. Its tip is one
commit:

- **Tree:** a single file, `crb-preset.json` (format below).
- **Parents:** every commit the preset names (each patch set's head and
  base tip), so fetching the one branch fetches all of them and keeps them
  reachable whatever happens to `case/<case>` and `base/<case>`. (A commit
  with many parents is plain git; the gallery's cases have at most ~6 patch
  sets, so at most ~12 parents.)

crb fetches it with `git fetch <remote> +refs/heads/crb-preset/<case>` into
FETCH_HEAD-style use by OID (no local ref, like PR heads), only when it is
about to apply the preset.

### The preset file

```json
{
  "v": 1,
  "patchsets": [
    {
      "head": "<40-hex>",
      "base": "<40-hex: the base branch's tip when this was pushed>",
      "marks": [
        { "do": "review-remaining", "file": "src/Kinds.cs" },
        { "do": "tick", "file": "src/Kinds.cs", "lines": ["private const string Extra = \"c\";"] }
      ]
    }
  ]
}
```

`marks` uses #296's `Mark` vocabulary (`review-remaining`,
`cross-remaining`, `review`, `cross-off`, `unreview`, `tick`, `cross`,
`untick`; lines named by trimmed text, `+ ` / `- ` for the side, `reason`
on cross-offs), plus one optional key on any mark: `since: <k>`, an earlier
patch set's number. Without it a mark is made in the full diff, as in #296;
with it, in the since view of this patch set against PS k, named by the
interdiff's lines (`+ ` / `- ` pick the since view's sides), as the page's
since view makes it:

```json
{ "do": "tick", "since": 1, "file": "src/Kinds.cs", "lines": ["- private static bool Old;"] }
```

A since mark on a piece that owns no line in the full diff (a gone piece, a
since-only line) is written as a `since-lines-state` event, as the page
writes it; one on lines the full diff also has is written as `line-marks`,
as the page does (the existing write path decides, not the preset).
`review-remaining` with `since` covers the interdiff's unreviewed lines of
the file, never lines the since view hides. Each patch set's merge base is computed from `base` and
`head` as for any snapshot. Limits: at most 20 patch sets, 500 marks per
patch set, 64 KiB for the file; a file over them, unparseable, of an
unknown `v`, or naming an OID the fetch didn't bring is refused whole.

### Applying it ("first open")

"First open" is per reviewer per crb instance: the review for this PR has
**no patch set for this reviewer** in this clone's progress ref. That's the
state every new viewer is in (progress is private and not yet synced), and
the state the owner is in after starting a fresh instance.

Views with their own review (`--as-of`, `--head`) never apply a preset (my
call: they are dev tools for a moment of the PR, not its review).

On `Session.openReview`, when the PR is open, the repo is allowed, the body
has a marker and the reviewer has no patch set:

1. Fetch the preset branch, read and check the file and every OID.
2. Build every patch set's snapshot and resolve every mark against that
   snapshot's full diff into a `StateChange` list, in memory, before writing
   anything. A mark naming a line that doesn't exist, or exists more than
   once, is dropped (counted, not guessed). The resolution code is #296's
   (`scripts/gallery/case.ts`'s marks-to-changes), moved to `src/shared` so
   the server and the builder share it.
3. Write, patch set by patch set, through the existing path: start PSk with
   `#startFor` (the engine's carries from PS k-1; PS1 none), then
   `recordStates` with its changes. Each event the preset writes carries
   `details.preset: "<case>@<preset commit short OID>"` (informational only,
   as all `details` are). The marks are `line-marks` (and
   `since-lines-state` for since marks) with `by: "human"`,
   as the write rules require: they stand for the case author's marks, and
   that is the departure the owner approved under Constraints. The patch
   set starts are tagged the same way.
4. Then the open goes on as usual: the reviewer is on the last preset patch
   set; if the PR's head is past it, the graph shows the newer push like any
   other.

The open's progress line says "applying preset…" (principle 8). Two tabs or
two crb processes opening at once: the existing compare-and-swap on the
progress ref and `ensurePatchset`'s "must not exist yet" make the loser see
patch sets and skip the preset.

A write that fails part-way (a crash after PS2 of 4) leaves the review with
fewer patch sets and fewer marks, which only looks less reviewed; since it
has patch sets now, the preset isn't applied again. The banner says the
preset applied in part (from the tags: the last tagged patch set is short of
the preset's count).

### Later changes

- **The PR's head moves on** after the preset was applied: an ordinary
  newer push; the reviewer starts the next patch set when they act on it.
- **The preset is rebuilt** (a new preset commit) after a reviewer applied
  the old one: their review stays as it is, and the banner offers Reset
  (the review no longer matches the preset). A reviewer who hasn't opened
  the PR yet gets the new one.
- **The PR is merged or closed** before a reviewer's first open: no preset
  (crb already doesn't create a review for a PR that's over).
- **The PR's current head isn't the preset's last head** at first open:
  applied anyway; the preset's patch sets are the case, and the head shows as
  newer (or, if it's an older head, as an S6 "back to" push), as for any PR.

### The banner

A banner at the top of the Overview page of every review that holds preset
tags (and of a preset PR whose preset couldn't load), full width above the
first section, in the info tokens (the accent tint, not a warning) so it is
plainly visible but not an alarm. Icon-first (principle 6): a stamp icon,
then "Pre-made marks", the preset's name as a code chip, and the actions.
The icon has the tooltip and accessible name "Patch sets and marks from
the PR's preset"; the chip's tooltip gives the preset commit and when it
was applied (relative time, exact on hover).

States:

| State | Shows | Reset |
|---|---|---|
| Applied, unchanged | stamp · Pre-made marks · `carried-lines-tick` | hidden |
| Applied, local changes | the same, then "· changed" | **Reset to preset** |
| Some marks didn't apply | the same, then a warning chip "2 marks didn't apply" (tooltip lists them: file, line text, why) | as above |
| Applied in part (a write failed) | the same, then a warning chip "PS2 of 4" | **Reset to preset** (tries again) |
| Preset rebuilt since | the same, then "· preset updated" | **Reset to preset** |
| Couldn't load | in the warning tokens: stamp-with-slash · "Preset couldn't load" · reason ("commit 1a2b3c4 not found", "unknown format", "too large") | **Try again** (refetch; applies only if the review still has no patch set; once it has, the row above) |
| Review started without the preset (patch sets with no preset tag: opened before the marker was added, or while the preset couldn't load) | stamp · "Preset available" · chip | **Reset to preset** |
| Applying / resetting | the banner's own slot with the shared `Spinner` and "Applying preset…" (`aria-busy`) | hidden |

The banner is not dismissable: it is what telegraphs the marks. It wraps to
two lines on a phone; the action stays a 40 px tap target.

Desktop:

```
┌──────────────────────────────────────────────────────────────────────────┐
│ ⎙  Pre-made marks  [carried-lines-tick]  · changed     [↺ Reset to preset] │
└──────────────────────────────────────────────────────────────────────────┘
  Overview
  ├ Human reviews …
```

Phone (360 px):

```
┌────────────────────────────────┐
│ ⎙ Pre-made marks               │
│ [carried-lines-tick] · changed │
│ [↺ Reset to preset]            │
└────────────────────────────────┘
```

Couldn't load:

```
┌──────────────────────────────────────────────────────────────────────────┐
│ ⎙̸  Preset couldn't load: commit 1a2b3c4 not found          [⟳ Try again] │
└──────────────────────────────────────────────────────────────────────────┘
```

**On the review page** (my call): the same stamp icon in the header beside
the patch set graph, tooltip "Pre-made marks · <case>", linking to the
Overview banner; warning-colored when the banner shows a warning. The diff
is where marks are read, so one glance there must say they aren't all
yours; a banner there would cost the diff's space on a phone.

### Local changes

The review "differs from the preset" (and Reset shows) when any of these
holds for the reviewer, read from their progress ref on open and after each
write:

1. A patch set beyond the preset's last (the reviewer acted on a newer push).
2. A `line-marks`, `since-lines-state` or legacy `cluster-state` /
   `lines-state` event by this reviewer with no preset tag (the reviewer
   marked, unmarked or crossed off anything, even back to the same state:
   the check reads events, not coverage; my call, it never misses a change
   and a needless Reset is harmless).
3. Fewer preset patch sets than the preset has (applied in part).
4. The preset tag's commit isn't the preset branch's current commit (the
   preset was rebuilt). Read from the preset branch on open, at most once
   per open, never blocking it.

Not local changes: GitHub comments, replies, verdicts and review requests;
agent conversations; the glossary; Home's snooze and notes; the last-seen
head. Reset doesn't touch them (below).

### Reset to preset

**What it does in storage.** Patch sets can't be taken back (events are
append-only, two patch sets never share a snapshot, earlier patch sets are
read-only), so no new events on the same review can restore the preset's
state. Reset therefore **starts a new review of the PR** and moves the PR's
lookup to it:

1. Create a new review id and its `meta` (`review-created`, with
   `details.resetFrom: <old review id>` and `details.preset`).
2. Copy over what isn't part of the preset state, by pointing new refs at
   the same commits (no events rewritten): each reviewer's
   `agent/threads` and `glossary` refs. Agent threads anchor by commit, not
   by patch set number, so they stay placed. The last-seen note
   (`seen/<review-id>.json`) is copied the same way.
3. Apply the preset to the new review, as on a first open: fetch, check
   and resolve everything in memory before writing anything. If the preset
   can't load now, Reset writes nothing (no new review, lookup unmoved) and
   the banner shows why.
4. Move `refs/crb/lookup/github-pr/<key-hash>` from the old id's blob to
   the new one's with compare-and-swap (a reset that loses a race to
   another tab's reset reads the winner and stops).

The old review's refs stay exactly as they were, so nothing is lost: its
id is in the new review's `resetFrom`, and `crb <pr> --review <old id>`
(a hidden dev flag, my call) opens it read-only. GitHub comments, replies
and verdicts are never undone: they are GitHub's and belong to the PR, so
they show on the new review as on the old one. Home's inbox is keyed by
PR, not review, so snoozes and notes stay.

**Other reviewers on the same crb.** The lookup is per PR, not per
reviewer, so every reviewer of this crb instance moves to the new review
(each starts from the preset on their next open; their old progress stays
in the old review). On the playground repos that is one person, or a
`--viewer` test; the confirmation says so when another reviewer has
progress.

**Pushed or not.** Review refs aren't synced yet, so everything is local.
When sync arrives: the old review's refs stay on the remote as they are;
the new review's refs push like any review's; the lookup ref's move is a
non-fast-forward update of one small ref, a departure from GitDB 12
("never rewrite remote history in the regular flow") allowed only on the
allow-listed repos, done with `--force-with-lease` on that one ref.

**Cost (principle 3).** Each reset adds one review's refs to that clone
(meta, progress, two pins per patch set, the copied private refs, which
share their objects): a few refs and a few KB, measured against a walked
case in the change. They sit under their own review id, so no other
review gets slower; resets are rare and only on playground repos.

**Confirmation.** Reset asks first, in the app's confirm dialog:

```
┌ Reset to preset? ──────────────────────────────────┐
│ Your marks and patch sets go back to the preset's. │
│ GitHub comments and verdicts stay.                 │
│                               [Cancel] [↺ Reset]   │
└────────────────────────────────────────────────────┘
```

(Plus "Other reviewers here start over too." when it applies.) After it,
the page reloads on the new review; the banner shows "Pre-made marks"
with no "changed".

### The gallery builder

`pnpm gallery-case <case>` (#296) keeps its case files (`cases/*.ts`,
`defineCase`) and its deterministic commits, and changes its last half:

- It no longer opens the PR in a crb or makes marks through the API: no
  `.envrc`, `crb serve` or port checks are needed for a build.
- It pushes `base/<case>` and `case/<case>` at their final commits (my call:
  GitHub doesn't need to see each push; crb takes the patch sets from the
  preset), and the preset branch `crb-preset/<case>` (one commit, as above).
  Rebuilding a case force-pushes all three; old preset commits drop out.
- It writes the marker into the PR body (above the case's own body).
- `--upto N` writes a preset of patch sets 1…N with PS N's marks left out,
  as today's "stop on PS N for a walk by hand".
- It checks the preset before pushing by resolving every mark against the
  built commits (the same shared code crb uses), since marks against the
  interdiffs included: a mark that wouldn't apply fails the build, so a
  published case always applies whole.
- Case files gain the `since` key on marks; `carried-lines-tick`'s PS2
  ticks move into the since view against PS1, as its walk describes.

`e2e/preset-case.ts` builds the same description against the fake gh and,
with the marker in the fake PR's body, checks that a fresh crb applies it.

## Tests (for the builder's plan)

- Unit: marker parsing (name rules, first only, junk ignored); allow-list
  (built in, config, case-insensitive, other repos ignored without a
  fetch); file checks (limits, `v`, missing OIDs refused whole); mark
  resolution drops no-match and multi-match marks and never marks more
  lines than named.
- e2e: a fresh reviewer opens a preset PR and sees PS1…PSn with the
  preset's marks and the engine's carries; a second fresh crb sees the same;
  changing a mark sticks across reloads; a second open doesn't re-apply; a
  repo not on the list ignores the marker; a broken preset opens as a plain
  PR with the warning banner; the loading state while applying holds
  (fake gh `hold` on the fetch); a since mark ticks only the interdiff's
  lines and shows in the since view.
- Banner: each state of the table, desktop and phone; Reset hidden while
  unchanged and shown after a mark, a newer patch set, a rebuilt preset or
  a partial apply.
- Reset: after a mark and a newer patch set, Reset brings back exactly the
  first-open state; the old review's refs are unchanged; agent threads and
  the glossary are still there; GitHub comments still show; a second tab's
  concurrent Reset leaves one new review; Cancel changes nothing.
- Principle 2 guard: a preset whose mark names a line twice, or a line the
  head lacks, leaves those lines unreviewed.
- Storage: measure a preset review's refs against the same case walked by
  hand (expected equal but for `details`).

## Decided

- Approach 1 (owner, 2026-12-03).
- Marks are part of the preset, applied only at first open; the reviewer
  can change everything after (owner, 2026-12-02).
- Gallery and scratch repos only, built in (owner agreed with the safeguard,
  2026-12-02).
- Principle 2 departure approved as a telegraphed gallery case; a
  noticeable Overview banner; Reset to preset when there are local changes;
  everything here ships in one change, since-view marks included (owner,
  2026-12-03).

## My calls (the owner may override)

- Preset branch name `crb-preset/<case>` in the PR's base repo, one commit
  whose parents pin every named commit.
- The repo allow-list is extendable in the reviewer's own config only, never
  from a repo or PR.
- A mark that doesn't match exactly is dropped and counted, not a reason to
  refuse the whole preset; a malformed file or missing commit refuses the
  whole preset.
- The builder pushes final branch states only, not each push in turn.
- The banner uses the info tokens (accent tint) and isn't dismissable; the
  review page keeps a small stamp icon in its header.
- "Local changes" is read from events (any untagged mark event counts, even
  one that restores the same state), plus extra or missing patch sets and a
  rebuilt preset.
- Reset starts a new review and moves the PR's lookup to it; the old
  review stays, openable with a hidden `--review <id>` flag; agent threads,
  glossary and the last-seen note are carried by pointing new refs at the
  same commits.
- Reset moves every reviewer of that crb instance; the confirmation says so
  when another has progress.
- A preset that couldn't load offers Try again on the banner.
- `details.preset` tags each preset event; no new event type.

- No preset on `--as-of` or `--head` views.

## Left to the builder

- Where the shared mark resolution lives in `src/shared` and how
  `case.ts` re-exports it.
- The exact icon (from the existing icon set) and its placement next to the
  graph at each width.
- How `#startFor`'s carries are computed for several patch sets in a row
  inside one open (the session's snapshot cache vs building each once).
- Whether `--upto` and `--step` stay meaningful in the builder; `--step`
  likely goes.
- Where the banner's state comes from (a field on the review overview's
  answer is the likely place) and how the Reset route answers a race.
- Merging a since mark into an existing `since-lines-state` set (the event
  holds the whole set for a (since, path)): read the current set and write
  the union, as the page does.
