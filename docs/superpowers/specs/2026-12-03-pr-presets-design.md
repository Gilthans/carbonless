# PR presets: a PR that opens with its patch sets and marks already made (CAR-334)

Status: draft for the owner's approval (2026-12-03). Supersedes the "mark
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
- The review shows that it started from a preset, and which preset marks did
  not apply.
- The gallery builder (#296's `pnpm gallery-case`) writes presets instead of
  marking through a crb, so building a case needs no running crb.

## Non-goals

- Comments, threads, agent conversations and verdicts in a preset. They live
  on GitHub or in private refs; a case that needs them keeps building them
  as today.
- Since-view-only marks (lines only an interdiff shows, like a gone piece).
  As in #296, marks are made in the full diff; a since-view `tick` names
  lines the full diff also has.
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

- **Principle 2.** A preset mark is not something this reviewer read. It is
  accepted only because the allow-listed repos hold demo cases the owner or
  an agent built, and the owner decided it (2026-12-02, option (b)). This is
  a stated departure, kept narrow: allow-listed repos only, the review
  says it is a preset, each preset event is tagged, and a mark that doesn't
  match exactly is dropped, never widened.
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
- **Principle 9.** Every preset patch set opens in the since view as if
  walked by hand; the engine's carries and the since view's chips are the
  real ones.
- **Principle 8.** While the preset is being applied, the open shows its
  loading state; a review mid-application never shows as an empty one.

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
(see "The indication").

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

`marks` uses #296's `Mark` vocabulary unchanged (`review-remaining`,
`cross-remaining`, `review`, `cross-off`, `unreview`, `tick`, `cross`,
`untick`; lines named by trimmed text, `+ ` / `- ` for the side, `reason`
on cross-offs). Each patch set's merge base is computed from `base` and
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
   as all `details` are). The marks are `line-marks` with `by: "human"`,
   as the write rules require: they stand for the case author's marks, and
   that is the principle 2 departure stated under Constraints.
4. Then the open goes on as usual: the reviewer is on the last preset patch
   set; if the PR's head is past it, the graph shows the newer push like any
   other.

The open's progress line says "applying preset…" (principle 8). Two tabs or
two crb processes opening at once: the existing compare-and-swap on the
progress ref and `ensurePatchset`'s "must not exist yet" make the loser see
patch sets and skip the preset.

A write that fails part-way (a crash after PS2 of 4) leaves the review with
fewer patch sets and fewer marks, which only looks less reviewed; since it
has patch sets now, the preset isn't applied again. The indication says the
preset applied in part (from the tags: the last tagged patch set is short of
the preset's count).

### Later changes

- **The PR's head moves on** after the preset was applied: an ordinary
  newer push; the reviewer starts the next patch set when they act on it.
- **The preset is rebuilt** (a new preset commit) after a reviewer applied
  the old one: their review stays as it is. A reviewer who hasn't opened the
  PR yet gets the new one. See owner question 1 for starting over.
- **The PR is merged or closed** before a reviewer's first open: no preset
  (crb already doesn't create a review for a PR that's over).
- **The PR's current head isn't the preset's last head** at first open:
  applied anyway; the preset's patch sets are the case, and the head shows as
  newer (or, if it's an older head, as an S6 "back to" push), as for any PR.

### The indication

A small icon in the review header, next to the patch set graph: a stamp
icon, tooltip and accessible name "Started from preset `<case>`", and
"· 2 marks didn't apply" or "· couldn't load: <reason>" when so (then in the
warning color). It shows on every patch set that carries a preset tag, and
stays after the reviewer changes marks (it says where the review started,
not that the marks are untouched). No banner, no text in the page body
(principle 6).

Desktop:

```
┌ acme/widget #12  carried-lines-tick: ticking other lines… ─────────────────┐
│ ● PS1 ── ● PS2 ── ◉ PS3   [⎙]                         3 / 4 lines  ▓▓▓░  │
└────────────────────────────────────────────────────────────────────────────┘
                              └ tooltip: Started from preset carried-lines-tick
```

Phone (360 px):

```
┌ #12 carried-lines-tick… ─────┐
│ ● PS1 ● PS2 ◉ PS3  [⎙]  3/4  │
└──────────────────────────────┘
```

A preset that couldn't load: `[⎙!]` in the warning color, tooltip
"Preset carried-lines-tick couldn't load: commit 1a2b3c4 not found".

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
  built commits (the same shared code crb uses): a mark that wouldn't apply
  fails the build, so a published case always applies whole.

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
  PR with the warning indication; the loading state while applying holds
  (fake gh `hold` on the fetch).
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

## My calls (the owner may override)

- Preset branch name `crb-preset/<case>` in the PR's base repo, one commit
  whose parents pin every named commit.
- The repo allow-list is extendable in the reviewer's own config only, never
  from a repo or PR.
- A mark that doesn't match exactly is dropped and counted, not a reason to
  refuse the whole preset; a malformed file or missing commit refuses the
  whole preset.
- The builder pushes final branch states only, not each push in turn.
- The indication is one icon in the header, kept after the reviewer edits.
- `details.preset` tags each preset event; no new event type.

- No preset on `--as-of` or `--head` views.

## Open questions for the owner

1. **Starting over from the preset.** Once you've opened a case, your crb
   keeps your review; a rebuilt preset or a fresh walk needs a fresh
   instance. Options: (a) nothing for now; (b) a "Start over from preset"
   action next to the icon, which starts a new review of the PR from the
   preset (a new lookup key, so the old one stays intact). Recommendation:
   (b) as a follow-up ticket, (a) in this change, so presets ship sooner.
2. **Marks in the since view.** Preset marks are made in the full diff, so a
   case can't pre-mark lines only an interdiff shows (a gone piece).
   Principle 9 calls that a gap. Options: (a) a follow-up ticket; (b) add a
   `since` mark kind now (`since-lines-state` events). Recommendation: (a);
   none of today's cases needs it.

## Left to the builder

- Where the shared mark resolution lives in `src/shared` and how
  `case.ts` re-exports it.
- The exact icon (from the existing icon set) and its placement next to the
  graph at each width.
- How `#startFor`'s carries are computed for several patch sets in a row
  inside one open (the session's snapshot cache vs building each once).
- Whether `--upto` and `--step` stay meaningful in the builder; `--step`
  likely goes.
