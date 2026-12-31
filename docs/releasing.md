# Releasing

How carbonless reaches npm as `carbonless-review`. Decisions:
`docs/superpowers/specs/2026-10-30-versions-and-distribution-design.md`.

## Channels

| npm dist-tag | Version | Who |
|---|---|---|
| `latest` | `X.Y.Z` | co-workers: `pnpm add -g carbonless-review` |
| `rc` | `X.Y.Z-rc.N` (or the release itself, right after one) | trying the next release; the owner's main, once it follows npm |

`latest` never points at an RC.

## How versions move

Every change reaches master through a PR merged on the owner's approval (by
the owner, or by their agent on their word for that PR); nobody
pushes master or tags by hand. `package.json`'s `version` on master is the
**next release** `X.Y.Z`; no commit ever bumps it to an RC.

1. **Merge → RC.** CI (`.github/workflows/ci.yml`, workflow `CI`) runs on the
   push to master. When it passes, `.github/workflows/release.yml` checks
   out exactly that commit and, if it is still master's tip (CI runs can
   finish out of order; the newest push holds the older ones), builds it,
   publishes `X.Y.Z-rc.N` to `rc` through npm's trusted publishing (no
   token) and pushes the tag `vX.Y.Z-rc.N`. `N` is one past
   the highest `X.Y.Z-rc.*` among the tags, npm's versions and the versions
   `package.json` has had on master (the interim RCs before this flow were
   set there by hand, their tags never pushed). Once `X.Y.Z`
   is released, merges publish nothing (a warning says why) until the
   "next" PR below moves master's version on: an `X.Y.Z-rc.N` would sort
   before `X.Y.Z` and move `rc` backwards.
2. **Main moves by itself.** The owner's main follows npm `rc`
   (machine-specific steps: CLAUDE.local.md). The coordinator checks it
   moved and sends the owner the link.
3. **Promote → release**, only on the owner's word, in three steps:
   - **Before promoting, see the open Dependabot PRs and security alerts
     through** (CAR-611; the owner: "We should make it part of the
     pre-version process"). A PR: ask `@dependabot rebase` when it is
     behind or conflicting, wait for its CI, `pnpm release merge-ok <pr>`,
     and merge it on the owner's word (asking for a release gives it). An
     alert with no PR (Dependabot's update job can fail, so PRs alone don't
     tell): update the package in a PR of our own, and find out why
     Dependabot opened none (its job's log, on the repository's Insights →
     Dependency graph → Dependabot). Then promote an RC that has them.

     `pnpm release promote` checks this itself, read-only, and starts
     nothing while any is open. It lists each PR by `app/dependabot`
     (number, title, age, and its state: checks red / running / green,
     draft, conflicting, behind master), and each package with open alerts
     (the worst severity, how many alerts, the fixed version, the oldest
     one's age, and the open Dependabot PR that updates it, or "no PR").
     `--skip-dependabot "<why>"` promotes anyway: the PRs and packages left
     open and the reason go to the run as its input `dependabot`, and
     promote-check's summary shows them. A failed or
     unreadable answer refuses too: unknown is never none. With the flag,
     promote goes on and records it, "alerts unknown (read failed)", so an
     urgent hotfix can ship while GitHub's alerts are down. A hotfix's promote (`--hotfix`)
     checks the same, with the same flag.

     GitHub's alerts follow **master**, not the commit being promoted: one
     whose fix has merged is closed, though an RC from before that merge
     still has the vulnerable version. Promote doesn't scan the RC; it
     takes the newest one by default, so wait for the RC of the last fix's
     merge (`pnpm release status` shows the newest) and don't name an older
     one. A hotfix branch starts at the last release, so it has none of the
     fixes merged to master since: whether it needs one is for whoever
     makes the hotfix.
   - `pnpm release promote [<rc tag>] [--next patch|minor|major]
     [--skip-dependabot "<why>"]` first
     collects the release's notes for exactly that RC (the previous
     release's tag up to the RC's commit) from Linear and the PR
     descriptions, refusing while any ticket or ticket-less PR there has
     none ("Release notes", "At promote" below), then starts
     `.github/workflows/release.yml` (mode `promote`, the notes as its
     input `notes`) and prints the run's link. No notes PR has to merge
     first, so merges never wait for a release: one merged after the RC
     goes into the next release. The run checks out the RC tag (default:
     the newest; it must be on master), checks that CI passed on the RC's
     commit (below) and that the notes cover the release, sets the
     version `X.Y.Z` (and the RC's commit as `gitHead`, and the notes),
     packs it, smoke-tests that very tarball, and **stages**
     it on npm (`npm stage publish --tag latest`): the version is uploaded
     but hidden, with its dist-tag fixed, until a maintainer approves it
     with two-factor. The run's artifact `release` holds the tarball and a
     manifest (version, RC tag, commit, sha256, npm integrity, stage id);
     its summary shows them.
   - **The owner** approves it: `pnpm release publish [<run-id>]` (default:
     the newest promote run, a hotfix's included; while that one is still
     queued or running, or when it failed or was cancelled, publish stops
     before downloading anything, with the run's title, state and link and
     what to do ("When something fails" below), and never takes an older
     run by itself), on their own machine, at a terminal, from a clean checkout of `origin/master` (it refuses
     local changes, or release code and `package.json` that differ from
     `origin/master`), with npm 12.2 or newer on `PATH` (`npm stage`
     came in 12.2: it checks `npm --version` first and refuses an older
     one; `npm install -g npm@12`, which needs Node ^22.22.2 or ^24.15.0,
     or newer). It takes only a successful, dispatched promote run of
     master, downloads its artifact, checks the tarball's sha256 against
     the manifest and its `build-info.json` against the version and the RC
     tag's commit (the tag's commit on GitHub, on master), downloads the
     staged version (`npm stage download`) and checks it is that very
     tarball, shows what it is about to do and asks y/N. Then `npm stage
     approve <id>`: npm asks for the two-factor OTP (with a security key or
     passkey as the second factor, it prints a browser URL to approve
     instead), and the version goes live on `latest`. When npm
     neither lists the staged build nor has it to download (E404), publish
     says it is gone and what to do ("When something fails" below); while
     npm still lists it, npm's own error shows. npm holds one staged build
     per version: a second promote of the same version fails at staging
     (E409 "Cannot stage previously published version") until the first is
     rejected, so reject it before promoting another RC of that version.
     Approving on
     npmjs.com (carbonless-review → Staged Packages) works too, but
     approve only the stage id in the promote run's summary; then run
     `pnpm release publish <run-id>` anyway (it sees the version is live,
     approves nothing, and goes on), or start release-finish by hand.
     Agents never run it, and never ask for the OTP.
   - It waits until npm shows the version with that tarball (the registry
     can lag by minutes), then starts `.github/workflows/release-finish.yml`
     (version and promote run as inputs), which checks the run again, that
     the manifest's tag is at its commit on master, and that npm has that
     version with that very tarball (waiting up to 5 minutes), tags
     `vX.Y.Z` on the RC's commit, has `release.yml` move `rc` up to it
     (mode `fixup`), and opens the PR **"next: X.Y+1.0"** (or the `--next`
     bump) that sets master's version, adds the release's notes (and every
     PR, folded) to `docs/changelog.md` and commits them, dated, as
     `release-notes/X.Y.Z.json`: the notes as published, read from the
     package npm has (its `crbReleaseNotesFile`), never a file at the RC's
     commit. It also creates the GitHub release `vX.Y.Z` with that section
     as its text (once; a rerun leaves it alone). The "next" PR is merged on the
     owner's approval like any other; its merge publishes `X.Y+1.0-rc.1`.
4. **A different next version** (a fix release instead of a minor, say):
   `pnpm release next <patch|minor|major|X.Y.Z>` opens a PR setting master's
   version (a kind bumps the newest release).

`pnpm release status` shows master's next version, `rc` and `latest` on npm,
the newest tags, what the next merge will publish and, during the freeze
below, which PR must merge first (`frozen:  merge #N next: X.Y+1.0 first`).
It also lists the withdrawn versions (`withdrawn: X.Y.Z (<reason>)`) and
each hotfix whose fix master still lacks (`hotfix:  vX.Y.Z: master lacks
#N (CAR-N)`; "Withdraw and hotfix" below), the open Dependabot PRs
with their age and state (`dependabot: N open PRs`, one line each) and the
packages with open security alerts (`alerts:  open on N packages`, one line
each); either says `unknown` when GitHub can't be read. Promote refuses
while any is open (step 3 above).

**Withdrawing a bad version** (a vulnerability, a serious bug; CAR-212),
the owner's alone, like publish: `pnpm release withdraw <version>...
"<why>" [--deprecate-only]`. It lists every version published since the
first one named and a named release's other RCs (to add any that carry
the same bug), adds the RC a named release was promoted from (its tag on
the same commit), shows the plan and asks y/N; then `npm deprecate
carbonless-review@<v> "withdrawn: <why>"` for each (npm asks for the OTP)
and `npm dist-tag add` moving `latest` to the newest good release below
it and `rc` to the newest good version at or below it, never an RC of a
release being withdrawn (usually the previous release). A rerun finishes only what is left. It refuses when a tag
would have no good version left; `--deprecate-only` then deprecates and
moves no tag. Never `npm unpublish`. What crb then shows: "Withdrawn
versions" under "Updating an installed crb". It ends with the next step,
the same release `pnpm release hotfix` defaults to.

### Withdraw and hotfix

When a published version has a vulnerability, a serious bug, or wasn't
built by us: withdraw it, then ship the fix as a hotfix: a branch off the
release tag with that one fix, promoted and published like a release
without master's other changes and without an RC on `rc` first (the owner,
2026-11-23: "Quick version should support a hotfix, i.e. a branch off of
any point in master with a specific hotfix. That would be the fastest
path"; 2026-11-24, release tags only: "If it's simpler, let's do (b)").

**Before the first hotfix:** setup step 12 (the rulesets on `hotfix/*`).
Promote refuses a branch they don't protect.

1. **Withdraw** (the owner's): `pnpm release withdraw <version>... "<why>"`
   (above). crbs running it show the red Withdrawn banner at once.
2. **Start the hotfix** (the owner's word; creating `hotfix/*` is the
   bypass list's, so the owner's login: the owner, or an agent through
   `pnpm release hotfix` on the owner's token): `pnpm release hotfix
   [vX.Y.Z]` creates `hotfix/<version>` on origin at the newest release
   tag's commit, through GitHub's API (no clone, no commit; the version is
   set at pack time). The newest by semver is the only start accepted:
   after a withdraw `latest` has moved back, but the withdrawn release is
   still the newest tag, and its hotfix is what crbs on it are offered.
   The version is the next patch that is neither tagged nor on npm: a
   second hotfix of the line follows the first one's tag (`v0.4.1` ->
   `hotfix/0.4.2`), and a version npm has **withdrawn** with no tag (one
   we didn't build) is skipped (npm has a withdrawn, untagged 0.4.1:
   `hotfix/0.4.2` from `v0.4.0`). Any other untagged version on npm is
   ours, published but unfinished: refused, "finish its release first
   (release-finish)", since a hotfix past it would ship without its fix. Refused: an RC tag, any other commit, an older release or
   line (they'd need per-line dist-tags), and a master whose next release
   isn't after the hotfix (move it on first: `pnpm release next minor`).
   A rerun with the branch at that commit does nothing.
3. **The fix goes in as a PR into `hotfix/X.Y.Z`** (usually a cherry-pick of
   the fix PR to master), with a ticket and its release note, merged by
   the owner (merge commits, as on master). Only merged PRs enter: no
   pushes (the ruleset), and promote refuses any other commit. PRs into a
   hotfix branch run that branch's own CI (its tree's `ci.yml`). The
   `release-note` and `release-gate` checks don't run there (they are
   master's: `release-note` is `pull_request_target`, whose workflow file
   comes from the PR's base, the hotfix branch's old tree, and its
   environment is master-only): promote checks the notes instead.
4. **Promote** (an agent may, on the owner's word): `pnpm release promote
   --hotfix X.Y.Z`. It refuses while Dependabot PRs or security alerts are
   open, as an RC's promote, unless `--skip-dependabot "<why>"` (a fix that
   can't wait usually can't wait for them either), before it starts
   anything. It also refuses unless the branch's head is on top of the
   newest release tag (`X.Y.Z` the version step 2 made, not released),
   master's next release is after it, the rulesets protect the branch,
   every first-parent commit since the start tag is the merge of a PR
   GitHub says was merged into the branch at that very commit, CI passed
   on the head (a push or a dispatch of the branch; with no run there it
   **starts one** (`gh workflow run ci.yml --ref hotfix/X.Y.Z`) and stops:
   **run promote again once it passes**; a branch cut from a tag older
   than this change runs CI on dispatch only), and every PR from the start
   tag to the head has a release note (collected from Linear as for an RC:
   the notes cover only the branch's PRs). release.yml's promote-ci checks
   the PRs and rulesets again (`scripts/hotfix-prs.mjs`). Then master's
   `release.yml` runs
   the promote with the input `hotfix`: master's workflow and scripts pack
   the hotfix branch's tree (its own old workflows never publish),
   smoke-test it and stage it on `latest`.
5. **Publish** (the owner's): `pnpm release publish` as for any release. It
   checks the commit is on the hotfix branch and after its start tag's
   commit (instead of on master).
6. **release-finish** tags `vX.Y.Z` on the hotfix branch's head, moves `rc`
   only if it is older (semver) than X.Y.Z (the fix-up's rule: `rc` on
   `0.5.0-rc.3` stays), opens **no** "next" PR, so master is **not**
   frozen, and opens the **port PR** instead: branch `hotfix-port/X.Y.Z`
   from master with each of the hotfix's PRs master lacks cherry-picked
   (`git cherry-pick -x`), plus the changelog section and
   `release-notes/X.Y.Z.json` (titled "Hotfix X.Y.Z: changelog to master"
   when nothing needs picking). A PR's change counts as on master when
   `git cherry` finds each of its commits' patches there, or its pick onto
   master comes out empty (master has the change in another shape, e.g.
   through an earlier port PR). A master PR whose title's own ticket
   (the trailing `(CAR-N)`) matches never counts alone: such a PR is
   listed as "on master by CAR-N (#M)? check", not picked. PRs that don't
   apply cleanly are listed too: port each by hand in its own PR. The step
   runs after the GitHub release; if GITHUB_TOKEN can't push the port
   branch (a pick that changes `.github/workflows`), the summary says how
   to make it by hand. The port PR shows no CI checks until someone closes
   and reopens it ("What GITHUB_TOKEN can't do"); it merges on the
   owner's approval like any other. `pnpm release status` lists a hotfix
   while master lacks any of its PRs.

Version numbers: master keeps its next release (0.5.0) through the hotfix.
0.5.0's notes start after the newest release tag below it, `v0.4.1`, which
is off master: `git log v0.4.1..` is master's history since `v0.4.0`. A
ticket the hotfix shipped is covered by `release-notes/0.4.1.json` (the
port PR brings it to master), so 0.5.0 lists it again only with a newer
note.

Agents may run `pnpm release hotfix` and `pnpm release promote --hotfix`
on the owner's word, and open the fix PR into the hotfix branch; `withdraw`
and `publish` are the owner's alone (npm's OTP), and only the owner merges
into a hotfix branch, as into master.

**If a version was published that we didn't build** (a leaked npm or
GitHub credential, a compromised action or dependency in a publishing
job): first stop more of it, then withdraw.
1. Rotate what may have leaked: on npmjs.com, remove and re-add the
   trusted publisher (Settings → Trusted publishing) and check Publishing
   access still says "Require two-factor authentication and disallow
   tokens"; revoke any npm token that exists; on GitHub, review the
   collaborators, deploy keys, Actions secrets and the `npm` environment's
   branch rule, and revoke the owner's gh tokens on the machines that had
   them (`gh auth logout`, then log in again).
2. Find what else that path published: `npm view carbonless-review time
   --json` (every version and when), each suspect version's `gitHead` and
   `dist.attestations` (a provenance names the workflow run and commit; a
   version with none, or from a run that isn't ours, wasn't built by
   us), `release.yml`'s runs (`gh run list --workflow release.yml`), and
   the tags on GitHub.
3. Withdraw every version that wasn't ours (one `pnpm release withdraw`),
   and the releases that may carry the cause.
4. Ship the fix as a hotfix (above), or through master if `latest` isn't
   affected. A version that wasn't ours has no tag, and npm never takes
   its number again: once step 3 withdrew it, `pnpm release hotfix` skips
   it (npm has a withdrawn 0.4.1 we didn't build: `hotfix/0.4.2`, from
   `v0.4.0`). Withdraw first: an untagged version that isn't withdrawn
   is refused as an unfinished release of ours.

The settings that protect hotfix branches are setup step 12.

### The release freeze

Between a release and its "next" PR's merge, master's `package.json` still
says the released `X.Y.Z`: a PR merged then publishes no RC (release.yml
warns and skips) and its changelog entry is missing from the "next" PR,
which was written before it. So until "next" merges, nothing else may
(CAR-191):
- **The `release-gate` check** (`.github/workflows/release-gate.yml`,
  workflow "Release gate", on every PR to master: opened, pushed to,
  reopened or edited, which includes a retarget to master) fails while
  `vX.Y.Z` is on GitHub for master's version, unless the PR's head is a
  `next/*` branch of this repository (`next/X.Y+1.0`, or whatever
  `pnpm release next` made; a fork's `next/*` is not exempt, and nobody
  else names a branch `next/A.B.C`). It reads master's `package.json` at
  run time (not the PR's merge commit), installs nothing, and has the
  token (read only: contents, pull requests) in its one step that asks
  GitHub, before any of the repository's code runs;
  `scripts/release-gate.mjs` (no dependencies) judges, and fails on an
  answer it can't read. Its error names the open "next" PR, or says to run
  release-finish again when none is open. It only blocks a merge once it
  is a required check of the `master checks` ruleset (Setup, step 3).
- **Checks that passed before the release:** release-finish, after
  opening the "next" PR, reruns the newest `release-gate` run of every
  open PR to master, so none stays green from before the tag. A run still
  in progress then can't be rerun: the step warns, naming it; rerun it by
  hand.
- **Turning green:** once "next" merges, rerun the blocked PR's
  "Release gate" run (Re-run jobs on its checks, or `gh run rerun <run
  id>`): it reads master again and passes, with no new commit. A push to
  the PR does the same.
- **Agents' merges:** `gh pr merge --admin` can't bypass required checks
  (the `master checks` ruleset has no bypass), but a green `release-gate`
  can be stale, so before merging any PR an agent runs `pnpm release merge-ok <pr>`, which
  fails with the same message for any PR but the "next" PR while frozen
  (it counts npm's versions as released too, as the RC plan does).
  It then checks the PR's release notes (below).

### Release notes

Each version's notes come from the Linear tickets in it (CAR-192; spec:
`docs/superpowers/specs/2026-11-16-release-notes-design.md`). Linear is
read only where its key is (`$LINEAR_API_KEY`, else `linear/api-key` in
`$XDG_CONFIG_HOME`, then in `~/.config`, so a worktree whose `.envrc`
moves `XDG_CONFIG_HOME` still finds it; a missing key's error names each
place tried). In CI the Linear key (read only) is in the environment
`release-note` (master only), used by two jobs, each in one step running
master's code: the `release-note` check (below) and the RC run's
`rc-notes` (CAR-321, "In an RC" below); `pnpm release promote` reads
Linear on the owner's machine and hands the notes to the run, which
checks them from git alone (CAR-242).

- **A ticket's note** is a comment on it whose first line starts with
  `Release note`; the newest such comment wins (by `updatedAt`, so an edit
  counts):
  `Release note (new|improved|fixed): <text>` (the kind defaults from the
  ticket's Feature, Improvement or Bug label), any number of such lines in
  one comment, or `Release note: none (<why>)`. Other text may follow after
  a blank line (a merge report, say); a line right under a note is refused
  as a wrapped note. The text: plain, one line,
  any number of sentences (the first is the summary), at most 600
  characters (the limit, not the aim: the summary is a few words, longer
  only for a big change; CLAUDE.md, "A release note before merge"), not
  starting with a lowercase letter (`code` or a digit may start it), `code` in backticks the only markup, no ticket ids, PR or
  issue references (`#12`, `repo#12`, `owner/repo#12`, `GH-12`: the tools
  add the links) and no `@name` (GitHub would notify them), no control or
  bidi characters (`src/shared/releaseNotes.ts`, `noteTextProblems`). Where
  notes reach GitHub (the changelog, the GitHub release), their prose is
  escaped again (`mdNoteText`), so a file edited by hand can't add HTML or
  a mention either.
  `pnpm release note CAR-N "<text>" [--kind k]` or
  `pnpm release note CAR-N --none "<why>"` checks it and posts the comment
  (its only Linear write). The implementer drafts the note in its report;
  the coordinator posts it once the owner approves the merge.
- **Summary, then details** (CAR-350): a note's first sentence is its
  summary, a few words; the sentences after it, if any, are its details.
  Same text, no extra field (`splitNote`). What's new and Global settings
  show the summary, with a chevron (Details) opening the rest; the
  changelog and the GitHub release make the summary the bullet and put
  the details under it in a collapsed `<details><summary>More</summary>`,
  escaped like the rest (`renderNotesBody`). A summary over 80 characters
  (`SUMMARY_WARN_CHARS`) only warns: `pnpm release note` prints a warning
  and still posts, the release-note check adds a warning annotation and
  stays green; merge-ok and promote ignore it.
- **A PR without a ticket** carries the line in its description. A note
  there must name its kind, as there are no labels to take it from
  (`Release note (fixed): …`); or `Release note: none (test tooling)`.
- **A ticket PR's description** may carry the line too (CAR-211): it
  counts for each of the PR's tickets that has no note in Linear (the
  ticket's note wins when both exist; the kind defaults from that
  ticket's labels). `pnpm release notes` takes it the same way, from
  every PR of such a ticket.
- **Which PRs and tickets a release has:** master's first-parent commits
  after the previous release's tag (each a PR's squash or merge commit,
  its subject ending `(#N)`), and every `CAR-N` in their titles. `next:
  X.Y.Z` and `notes: X.Y.Z` PRs need none, when they change only
  `package.json`, `docs/changelog.md` and `release-notes/` (merge-ok also
  wants their own `next/X.Y.Z` or `notes/X.Y.Z` branch); with such a title
  and anything else changed, a PR needs a note like any other. A ticket an older version's
  notes file covers counts as covered; `pnpm release notes` lists it again
  only when its note changed since.
- **The gate is at merge:** `pnpm release merge-ok <pr>` refuses while a
  ticket in the PR's title has no note (or a broken one) in Linear nor in
  the PR's description, a ticket-less PR's description has no `Release
  note` line, a `car-N-*` branch's title names no ticket, or the
  description's `Fixes`/`Part of` tickets differ from the title's; without
  a Linear key it passes a ticket PR only on its description's note,
  saying so otherwise. A Linear read that fails fails it, never passes.
- **The `release-note` check** (`.github/workflows/release-note.yml`,
  workflow "Release note", on every PR to master: opened, pushed to,
  reopened or edited) runs the same rules (`release.ts ci:pr-note`, the
  same `prNotesOk`), for merges no script sees (GitHub's UI). It runs on
  `pull_request_target`, in the environment `release-note` that holds
  the Linear key (security: "Fork pull requests" below). It checks out
  master, never the PR, installs master's lockfile with `--ignore-scripts`
  (no cache), asks GitHub for the PR and its files at run time (so a
  rerun reads the current description; the text reaches the script as
  files, never pasted into a `run:`), and only its last step gets the
  key (`LINEAR_READ_API_KEY`, read only, team CAR) as `$LINEAR_API_KEY`.
  Runs are grouped by PR number (`github.ref` is master for all). Without
  the key (not set up yet) it passes only on a description note, and its
  failure says so. Linear is read only for PRs whose author GitHub
  reports (`author_association` of the PR from `gh api`, not the event's)
  as OWNER, MEMBER or COLLABORATOR, and for at most 5 tickets a PR (more
  fails, saying so): anyone else's PR (a fork's) passes only on a
  description note, so it can't make the key look up tickets for the
  public log or spend Linear's rate limit with edits. merge-ok applies
  the same rules. A ticket note posted after the check ran needs a rerun:
  `pnpm release note CAR-N …` reruns the release-note check of every open
  PR to master whose title names CAR-N, found from the PR's checks (`gh
  pr checks`; a run still in progress is named instead; a failed rerun
  only warns), merge-ok reruns a red one once its own check passes and
  says to wait for it, and editing the description runs it again. It
  only blocks a merge once it is a required check of the `master checks`
  ruleset (Setup, step 3; the environment and key: step 11). Linear
  moves a ticket to Done on merge by itself, so the check can't wait for
  that. `pnpm release notes check` fails listing what in the release so
  far has no note, for merges no script saw, and warns about tickets done
  in the last 30 days outside the release (most predate the rule); the
  coordinator runs it after a batch of merges.
- **The snapshot:** `pnpm release notes [X.Y.Z] [--pr]` (default:
  master's next release) reads the notes up to `origin/master` and writes
  `release-notes/X.Y.Z.json`; with `--pr` it puts the file on a
  `notes/X.Y.Z` branch from `origin/master` (replacing an earlier one) and
  opens **"notes: X.Y.Z"**. It prints each note, what is missing (with the
  command to fix it) and warnings (Linear PR attachments a title doesn't
  name, commits that aren't PRs). The owner approves the wording by
  merging that PR; a wording change goes back to Linear (`pnpm release
  note`) and the file is written again. Optional since CAR-242 (promote
  collects the notes itself) and CAR-321 (RCs collect theirs): use it to
  preview the notes, or to fix a wording in RCs before Linear has it.
- **At promote** (CAR-242): `pnpm release promote` collects the notes for
  exactly the chosen RC's range (the previous release's tag up to the
  RC's commit, so a PR merged after the RC is neither needed nor sent)
  with the same rules as `pnpm release notes` (`collectNotes`), and
  refuses before starting the run while any ticket or ticket-less PR
  there has none, listing each with the command that fixes it. It sends
  them as the run's `notes` input: the notes file as compact JSON,
  gzipped, base64, refused locally above 60,000 characters (GitHub caps a
  dispatch's inputs at 65,535 in all; the notes' own 64 KB cap in
  `crbReleaseNotes` comes first in practice). Without a Linear key it
  can't collect them: it says so and falls back to an RC's committed
  `release-notes/X.Y.Z.json`, which must cover the release.
  `promote-check` (`release.ts ci:notes-input`, no token, no Linear; the
  input reaches it as an environment variable) reads the input strictly
  (base64, gzip unpacking to at most 1 MB, a well-formed notes file of
  that version) and refuses an entry of a PR outside the RC's range
  (notes collected for another RC). A `release-notes/X.Y.Z.json` at the
  RC's commit is optional: for any id both have the input wins, the
  file's other ids are kept, and the run's summary says which. With no
  input the file alone serves (a dispatch from GitHub's UI). The
  result must cover every ticket and ticket-less PR of the release, or
  the run fails naming them. The summary lists the notes as the
  changelog will.
- **In an RC** (CAR-321): the RC run's job `rc-notes` collects the next
  release's notes written so far, with promote's rules (`collectNotes`,
  through `rcNotes` in `scripts/release-notes.ts`), best effort: no
  coverage check, a ticket or PR without a note is skipped (What's new
  counts its PR among the changes with no notes yet), and no key,
  Linear or GitHub failing, or 40 seconds without an answer give no
  notes and a warning in the run's summary: the RC then ships what it
  did before (the committed file and the PRs' titles). The job holds the
  Linear key (environment `release-note`), installs without scripts, and
  gets the PR descriptions in a step before any repo code runs (`gh pr
  list`, the run's read-only token, every PR merged since a day before
  the previous release's range began: by merge date, so a PR opened long
  ago still counts), so `release.ts ci:rc-notes` never calls gh. A PR of
  the range missing from that list gets a warning and the summary says
  how many descriptions were fetched, so a description not fetched reads
  apart from a note not written. Every step may fail without failing the
  run, and the steps' timeouts together (7 minutes) stay under the job's
  (8), so a slow step fails rather than cancelling the job; its output (the
  notes, gzip+base64 as promote's input) reaches `rc-build`'s
  `ci:set-version` as `$RC_NOTES` (unreadable: a warning, no notes),
  which puts them over any committed `release-notes/X.Y.Z.json` (theirs
  win per id). `rc-build` and `rc-publish` never see the key.
- **What ships:** `ci:set-version` gathers this version's notes (undated;
  on an RC with `uncovered`, the range's PRs no note covers yet) and every
  earlier released version's, dated, newest first, into two lists:
  - `crbReleaseNotes` in the runner's `package.json`, capped at 10
    versions and 64 KB (oldest dropped first; the build fails if this
    version alone is over). npm keeps the field in each version's manifest
    (`npm view carbonless-review@<v> crbReleaseNotes`): what a running crb
    fetches to show a newer version's notes.
  - Every version, uncapped (a 1 MB backstop), in the checkout's git dir
    (`crb-release-notes.json`, for that version and commit, so the tree
    stays clean and npm's manifest stays small); the build
    (`scripts/build-info.mjs`) writes it to `dist/release-notes.json`,
    which Global settings pages back through, all the way back. Without
    it, the build uses the field.
  A local build has neither. A release's own notes are the ones
  promote-check checked (an RC's: its notes so far, above); a release
  also carries them whole (notes and none) as `crbReleaseNotesFile` in its
  `package.json`, which release-finish reads from the published package
  (after checking npm has the promote run's very tarball) to write the
  changelog, the GitHub release and the committed
  `release-notes/X.Y.Z.json`. The field is written by master's
  `release.ts`, so it doesn't depend on the RC's `build-info.mjs`; `dist`
  keeps only the shipped notes, without the none entries a committed file
  needs.
- **One date per release:** the day it is published. release-finish
  writes it into `docs/changelog.md` and `release-notes/X.Y.Z.json` (in
  the "next" PR), and every later build ships it from there (a file that
  never got one ships its tag's commit date). The release's own tarball
  can't carry it: promote packs it before the owner approves, and the
  tarball must not change after the check, so its own entry is undated.
- **The GitHub release** `vX.Y.Z` is release-finish's last step but the
  summary, after rc, the "next" PR and the gate reruns: a failure there
  holds up none of them, and a rerun creates only what is missing.
- **CI checks the committed files:** a unit test parses every
  `release-notes/*.json` strictly (biome skips them) and checks each is
  named for its version, so a bad hand edit fails its PR, not the next RC.

### Extension releases

The Chrome extension (`extension/`, CAR-370; spec:
`docs/superpowers/specs/2026-11-30-chrome-extension-design.md`) has its
own version (`extension/package.json`), notes, changelog and tags
(`extension-vA.B.C`), apart from crb's (`scripts/release-extension.ts`).

- **Its notes** use the same Linear comments, PR descriptions and text
  rules, with a target first in the parentheses:
  `Release note (extension): <text>` (the kind from the labels),
  `Release note (extension, new|improved|fixed): <text>`, or
  `Release note (extension): none (<why>)`. `(extension, none)` and
  `(new, extension)` are refused. crb's and the extension's lines may share
  one comment or sit in separate ones: each target reads its newest
  comment with a line for it (a broken line counts for both). `pnpm
  release note CAR-N --extension "<text>" [--kind k]` or `--extension
  --none "<why>"` posts one.
- **Which decisions a PR needs**, by its files (`notesNeeded`; the
  release-note check and merge-ok): crb's when it changes anything outside
  `extension/`; the extension's when it changes `extension/` other than
  `extension/e2e/`, `*.test.ts(x)`, `extension/release-notes/` and
  `extension/CHANGELOG.md`; both when both. A PR of only the extension's
  tests or release files needs the extension's (a none). The shared
  constants module (`src/shared/extension.ts`) counts as crb's: add the
  extension's line too when its change reaches the extension. An
  `extension: A.B.C` PR on its own `extension/A.B.C` branch changing only
  `extension/package.json`, `extension/CHANGELOG.md` and
  `extension/release-notes/` needs none, like `next:`.
- **In crb's releases** an extension-only change (every merge is in an
  RC's range) is listed in crb's notes file as none, `extension only`,
  when its ticket or PR has an extension decision and no crb one, so
  promote's coverage holds and crb's notes show nothing for it.
- **Releasing a version** (an agent, on the owner's word): `pnpm release
  extension <patch|minor|major>` bumps master's extension version, which
  must already be tagged (released), collects the extension notes of the
  PRs that needed the extension's decision since the extension's first
  notes file was added (`0.1.0.json`, with the extension itself), less
  every PR an existing `extension/release-notes/*.json` lists (in its
  notes or none). With no notes file, since the newest tag. Not since the
  newest tag or file: a PR merged while an "extension: A.B.C" PR waits
  (after its notes were collected), or between its merge and its CI run
  (released from the later commit, which the tag lands on), ships in
  A.B.C with its note in no file yet; it goes in the next version's,
  and no PR is collected twice. As crb's notes are collected; it refuses
  while any lacks a decision, or with no such change. It opens **"extension: A.B.C"** on `extension/A.B.C`: the
  version, `extension/release-notes/A.B.C.json` and a `## A.B.C` section
  on top of `extension/CHANGELOG.md` (escaped as crb's changelog). Merging
  it approves the notes' wording.
- **The store upload** (`.github/workflows/extension-release.yml`, workflow
  "Extension release"): on CI's success for a push to master (every job
  guards it, checks out CI's commit, and only master's tip goes on, as
  `release.yml`'s RC). `ci:extension-plan` skips a tagged version (and a
  commit without `extension/`); an untagged one needs its notes file, a
  version after every extension tag (never reused) and `EXTENSION_ID` in
  `src/shared/extension.ts` (the store item). `build` runs `pnpm
  build:extension` (expects `extension/carbonless-extension-A.B.C.zip`,
  the store build: no manifest `key`), checks the zip's manifest
  (`ci:extension-zip`: Manifest V3, that version, exactly
  `activeTab`, `alarms`, `contextMenus`, `declarativeContent`, `storage`,
  matching `extension/scripts/manifest.mjs`'s list, no host
  permissions, no `key`) and writes the release's text
  (`ci:extension-notes`). `submit`, in the environment `chrome-web-store`
  (master only; Setup, step 13), runs `scripts/cws-upload.mjs` (no
  dependencies, no install, node only; the
  [Chrome Web Store API v2](https://developer.chrome.com/docs/webstore/api),
  as v1.1 was retired on 2026-10-15: an access token from the refresh
  token, the upload to `publishers/<CWS_PUBLISHER_ID>/items/<item>`
  (`fetchStatus` while it's `IN_PROGRESS`), then publish, which submits
  it for Google's review (`PENDING_REVIEW`; `REJECTED` or `CANCELLED`
  fail); it writes `submitted=` to `$GITHUB_OUTPUT` itself). Without the
  four secrets it warns and stops: no tag; with only some of them it
  fails. `tag` (git and gh, the only
  write; re-runnable) tags `extension-vA.B.C` and makes its GitHub
  release (the notes, the zip; not marked latest). The
  tag means "submitted": the review (about a day) isn't waited for; a
  rejected version is fixed in a PR and released as the next version.
  Agents never create the tag by hand.
- **Where the notes reach users:** crb's Global settings ("what's new"
  after an update; crb's build bundles `extension/release-notes/`), the
  GitHub release, and `extension/CHANGELOG.md`, which the store listing
  links to (the store's API can't edit the listing).
- **CI checks the committed files:** every `extension/release-notes/*.json`
  parses strictly and is named for its version
  (`scripts/release-extension.test.ts`).

### The version in a build, without a dirty tree

The workflows set the version only in the runner's checkout
(`tsx scripts/release.ts ci:set-version`), then mark `package.json`
`git update-index --skip-worktree`, so `git status` stays empty and
`scripts/build-info.mjs` records the commit itself, not `<sha>-dirty`. It
also writes the commit as `gitHead` into that `package.json`, which npm
keeps, so an RC or a release is told apart from a build of master with the
same version: between a merge and its release, builds made from master (by
hand, or by a machine that follows git) carry the version of the
release they precede, e.g. `0.1.0 (<sha>)`. This
works for any commit, including RC tags whose `build-info.mjs` predates it
(an environment variable read by the build would not). The RC and promote
jobs unpack the tarball they pack and fail unless its
`dist/build-info.json` says this version and this commit; `pnpm release
publish` checks it again before approving.

### What promote checks

CI already ran the whole suite (lint, typecheck, unit tests, the pack
smoke test, Playwright) on the RC's commit: `rc-build` only runs on CI's
success for a push to master. So promote doesn't run it again (a flaky
test can't fail a release that CI passed). It checks what is unique to
the release, in two jobs; an estimate, not measured yet: a few minutes in
all, where the suite took 10–15.
1. **`promote-ci`: CI passed on the RC's commit.** It installs nothing
   and runs no code of the repository before its token step. git finds
   the RC (the tag given, else the newest `vX.Y.Z-rc.N`) and its commit;
   `gh api`, the job's only step with the token (`actions: read`), lists
   `ci.yml`'s runs at that commit; then `node scripts/ci-passed.mjs` (no
   dependencies, no token) requires one for event `push` on `master` of
   this repository at exactly that sha, completed with conclusion
   `success` (every job). A run re-run green counts (GitHub lists each
   run's latest attempt). It fails, saying which, when there is none, it
   failed, or it is still running.
2. **`promote-check`: the release tarball itself** (after `promote-ci`,
   with no token at all). It plans the RC again with `release.ts` (on
   master, not released) and fails unless that is the tag and commit
   `promote-ci` checked, and unless the release notes it was given (or an
   RC's committed file) cover the release up to the RC (`ci:notes-input`,
   above). Then the RC packed as `X.Y.Z` (its
   `build-info.json` must say that version and the RC's commit, and its
   sha256 is recorded), and master's `node scripts/pack-smoke.mjs "$TGZ"`
   on that very tarball: installed globally into a temp dir, its `crb
   --version`, `--help` and `crb serve` answering. The manifest is of that
   file, refused if its sha256 changed since the pack, and the stage job
   stages only it. CI runs the smoke test the same way, on a tarball it
   packs first; `pnpm test:pack` (in `pnpm verify`) packs its own.

### The first publish

A package's first publish gets `latest` even when published with `--tag
rc` (the registry's reported behaviour; not testable here without
publishing), and `latest` can't be removed afterwards, only moved to another
version. And npm's trusted publishers can only be added to a package that
exists. So the first version on npm is a release, published by the owner:
while `carbonless-review` isn't on npm (`npm view` answers 404), the RC run
tags `vX.Y.Z-rc.N` but publishes nothing and says `pnpm release promote
vX.Y.Z-rc.N` in its summary; that promote run checks and packs but stages
nothing (its summary says so), and the owner's `pnpm release publish`
publishes it with `npm publish` and their OTP (`0.1.0` on `latest`;
release-finish then sets `rc` to it too). From then on every merge
publishes an RC and every promote stages a release.

### Third-party notices

Every build writes `dist/THIRD-PARTY-NOTICES.md`
(`scripts/third-party-notices.mjs`): the licenses of what the web page
bundles, so every tarball carries them.
Promote only an RC built after it was added (an older RC's tarball has no
notices file); the first release, 0.1.0, is from such an RC anyway.

### pnpm's release-age delay

pnpm 11+ skips versions published less than a day ago (`minimumReleaseAge`,
default 1440 minutes) and quietly installs an older one. Installs of our own
builds exempt `carbonless-review`
(`--config.minimumReleaseAgeExclude=carbonless-review`; `pnpm release local`
does), so a new RC arrives at once. Co-workers running `pnpm add -g
carbonless-review` get a release a day after it is published, or at once with
that same flag.

### Trusted publishing

No npm token exists anywhere: not in the repo's secrets, not on this
machine. The workflow `release.yml` is registered on npmjs.com as a trusted
publisher of `carbonless-review` (GitHub Actions, `Gilthans/carbonless`,
`release.yml`, environment `npm`, publish and dist-tag allowed; staging is
always allowed), and npm hands its jobs a short-lived credential through
OIDC. One registered file on purpose: a new trusted-publisher entry
expires unless it publishes within 2 days, and every RC keeps this one in
use. npm CLI 12.2.1 is installed in those jobs (trusted publishing needs
≥ 11.5.1, `dist-tag` ≥ 11.21.0 or ≥ 12.2.0, staging ≥ 11.15.0).

**Provenance:** the repository is public, so npm signs a provenance
statement (which repository, workflow run and commit built the version)
for every RC and every staged release, with no flag: with trusted
publishing from GitHub Actions npm turns it on when the OIDC token says
the repository is public and the package is public (`npm stage publish`
is `npm publish` with staging, the same path). But npm skips it silently
when it can't tell the package is public, so the RC run's last step
fails unless `npm view carbonless-review@X.Y.Z-rc.N dist.attestations`
shows a provenance (retrying for up to ~10 minutes while the registry
catches up). A staged release can't be checked that way: npm shows it
only once approved, and `npm stage view` needs the owner's interactive
login, not CI's OIDC; the owner checks it after approving (setup, step
10). The first release, which the owner publishes from their machine, has
none.

Only three jobs get `id-token: write` (`rc-publish`, `promote-stage`,
`fixup`), each in the GitHub environment `npm`, which only `master` may
use, and each runs node, npm and git only: no `pnpm install`, no
dependency code (the rc fix-up is `scripts/rc-fixup.mjs`, which imports
nothing), and every action pinned to a commit. Before `npm publish` or
`npm stage publish` they read the tarball's own `package/package.json`
(what npm actually publishes) and refuse anything but `carbonless-review`
at exactly the expected version with no `publishConfig`: the tarball was
built in a job that runs dependency code. The jobs that build and test
have no npm credential at all. release-finish has none either: it starts
`release.yml`'s fix-up.

**Master is the real gate.** npm can't limit a trusted publisher to some
dist-tags: an entry allowed to publish and move dist-tags can do both for
any version and any tag, `latest` included. So:
- Releases normally go live only with the owner's two-factor: CI stages
  them, and approving a staged version needs a maintainer's 2FA.
- But any code that runs in those three jobs on `master` can publish any
  version, or point `latest` at any version, with no 2FA: a change to
  `release.yml` (or to `scripts/rc-fixup.mjs`) merged into master, or a
  compromised action or npm release used there. Whoever can change master
  can publish.
- What keeps that to the owner: the ruleset on `master` (only the owner's
  login can update it, and only by merging a PR; no force pushes or deletion),
  the environment `npm` limited
  to `master` (npm checks the repository, the workflow file and the
  environment name, not the branch: the environment's branch rule is the
  only thing that keeps a workflow on another branch from getting npm's
  credential), and the owner's 2FA approval of every staged `latest`.
  Merging only PRs the owner read, on the owner's word, is the rest.
- **Hotfix branches** (CAR-212): master's `release.yml` packs and stages a
  `hotfix/*` branch's tree, so whoever can change a hotfix branch can
  change what gets published. The same rules hold there: the `Master`
  ruleset covers `hotfix/*` too (setup step 12), and the `npm` environment
  stays `master` only: a hotfix branch's own workflows never get npm's
  credential, master's workflow publishes its tree.
- Only the owner approves a merge: the ruleset's "Restrict updates" lets
  only its bypass list (the owner, as repository admin, for pull requests
  only) update `master`, whatever access a collaborator has. Anyone can
  still open a PR or leave a review; neither moves `master`.
  `.github/CODEOWNERS` only asks for the owner's review on what can
  publish. The owner's agents act through the owner's GitHub login, so to
  GitHub they are the owner: they may merge on the owner's behalf, but only
  on the owner's explicit approval of that PR (`gh pr merge --admin`, the
  bypass; CLAUDE.md, "How we work").
- With "Require two-factor authentication and disallow tokens" set on the
  package, no npm token can publish it; the trusted publisher still can.
- On the owner's machine the OTP approves whatever the code that asks for
  it approves, and agents run as the same user there. So run `pnpm release
  publish` from a clean checkout at `origin/master` (it refuses anything
  else) and read its summary. Optional hardening: take the `workflow` scope
  off this machine's gh login (`gh auth refresh --remove-scopes workflow`),
  so pushes from it can't change workflows.

**Fork pull requests** (the repository is public): anyone can open one,
and none of it reaches a credential.
- A PR runs CI and the release gate on its own code (`pull_request`): a
  read-only `GITHUB_TOKEN`, no secrets, no environment, no OIDC. With
  approval required for all external
  contributors (setup, step 5), a fork's runs wait for the owner unless
  its author is a collaborator.
- The release-note check is the one `pull_request_target` workflow, and
  the one with a secret (CAR-211). `pull_request_target` takes the
  workflow file from master and runs with master as its ref, for any PR,
  a fork's included (no approval wait). That is safe here because it
  never runs the PR's code: it checks out master, installs master's
  lockfile without scripts and without a cache, and reads the PR only as
  data (`gh api` into JSON files, never into a `run:`); its token only
  reads; the key is only in its last step. The key lives in the
  environment `release-note`, whose deployment branches are master only,
  not in the repository's secrets: a branch's own workflow (`pull_request`
  or `push`, which runs that branch's copy of every workflow file) gets
  no repository secret, and its job naming the environment is refused
  ("not allowed to deploy"). Checked on the playground repository
  (2026-11-18): such a job got the environment's secret and reported its
  check on the PR's head commit, which satisfied a ruleset's required
  status check; a PR editing the workflow file still ran the default
  branch's copy; and a PR branch's own `pull_request` workflow naming the
  environment was refused, while one without it got an empty secret.
  What's left: anyone can open or edit PRs to trigger runs (each a short,
  read-only job; GitHub's rate limits apply), a minor cost; such a PR's
  run never reads Linear (only OWNER, MEMBER or COLLABORATOR authors'
  do, at most 5 tickets each). Not used: `environment: { deployment:
  false }` (no deployment entry per run): GitHub's docs don't say
  whether the deployment-branch rule, this key's boundary, still applies
  then.
- A fork's CI completing also starts `release.yml` (`workflow_run` fires
  for any CI on a branch called `master`, a fork's too). Both RC jobs
  check in their own `if` that CI ran for a push of this repository
  (`workflow_run.event == 'push'` and `head_repository == repository`),
  so such a run does nothing.
- The promote and fix-up jobs, and release-finish, run only on a dispatch
  of `master` (`github.ref`), which needs write access; the `npm`
  environment's branch rule is the gate behind that.
- Caches a PR's run writes are scoped to that PR's ref: master's runs never
  restore them.
`scripts/release.test.ts` checks all of this in the workflow files.

All workflows check out with `persist-credentials: false`: the GitHub token
is not in `.git/config` while `pnpm install`, the build or the tests run.
Only the steps that reach origin (the tip check, pushing tags and the
`next/*` branch, the PR, starting the fix-up, listing CI's runs on the
RC's commit in `promote-ci`) get `GITHUB_TOKEN` (git gets
it through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0`, not
on its command line). Steps that need tags read the checkout's own (a
full-history checkout has every tag). In `release.yml` no job's or the
workflow's `env` holds the token, and a step with it never follows, in its
job, a step that runs code of the repository or its dependencies
(`scripts/release.test.ts` checks both).

### What GITHUB_TOKEN can't do

Tags and PRs created with the workflow's `GITHUB_TOKEN` start no workflows.
So an RC tag starts no CI run (promote relies on CI's run for the push
to master at the RC's commit instead), and the "next" PR shows no CI checks until
someone pushes to it or closes and reopens it (a rerun of release-finish
leaves such pushes alone). The same holds for a hotfix's port PR
(`hotfix-port/X.Y.Z`): close and reopen it to get CI. CI and the release gate are required checks on master, so that PR
needs one of those before it can merge (or the workflows a token of the
owner's).

### Two workflows at once

Each kind of `release.yml` run (RC, promote, fix-up) has its own
concurrency group: GitHub keeps one pending run per group and cancels the
older, so a shared group could silently drop a promote. RC runs go one at a
time (no two pick the same `N`); a pending one replaced by a newer CI
completion is harmless, since only master's tip publishes. A release and an
RC run may overlap: no RC is made of a released version, and the RC run
and the fix-up end with `scripts/rc-fixup.mjs [<version this run
published>]`: it moves `rc` up to the newer of `latest`
(read with `--prefer-online`) and the version passed in, when `rc` is below
that or missing. The version passed in is the floor because the read can be
stale (a 404 right after the first publish, a `latest` not yet updated, a
read that misses this run's own RC): `rc` is never moved below what the run
itself published. So whichever finishes last leaves `rc` on the newer. At
worst, an RC run that checked just before the release lands publishes
`X.Y.Z-rc.N` after `X.Y.Z` (its tag sorts before the release's), and `rc` is
put back on `X.Y.Z` by the same run. Promote and `pnpm release publish`
refuse a release that isn't newer than `latest`, so `latest` never moves
back either.

## Updating an installed crb

`crb serve` tells the reviewer when npm has a newer crb and updates itself
on one click (CAR-108), or by itself once idle when Auto-install is on
(CAR-423, off by default). Code: `src/server/update`,
`src/web/UpdateToast.tsx`.

- **Check.** At start and every hour (RCs land several times a day), crb
  asks the registry (`$CRB_NPM_REGISTRY`, default
  `https://registry.npmjs.org`) for `carbonless-review`'s dist-tags and
  takes its channel's tag. Only a version strictly newer by semver counts.
  A failure (offline, a 404 before the first publish, a bad answer) never
  shows a toast; crb keeps when it last checked and why that failed, for
  the Global settings page.
- **Withdrawn versions** (CAR-212). The same check then asks for each
  version's own document (`/carbonless-review/<version>`, one version, not
  the whole packument; npm's accept header), all at once: the running
  version, each candidate, and the update already on offer. Only its
  `deprecated` field is read. A deprecated candidate (any message) is never
  offered, on any channel: the other tag's candidate is, or nothing; a
  candidate whose request failed isn't offered that time; an offer npm
  deprecated since is dropped. The running version deprecated with the
  `withdrawn: ` prefix (`pnpm release withdraw`) is withdrawn: `/api/update`
  says so with the reason (one line, control and bidi characters as `?`,
  at most 300 characters; untrusted, plain text), and every page shows the
  red **Withdrawn** banner pinned above everything (it pushes the page
  down, can't be dismissed): the version and reason, then Update to the
  fix (opening What's new, the toast's flow; the toast itself stays quiet),
  the command when updating is by hand, or "Fix coming" until there is
  one. A 404 for the running version (a local build) is not withdrawn; a
  failed request keeps the last answer.
- **Global settings** (`/settings`, the gear's "Global settings" row on
  Home and on a review): the running version and commit (linked to it on
  GitHub), the channel (a `latest` / `rc` switch, below), how crb was
  installed (npm global, pnpm global)
  and, when it can't update itself, why (the toast's words and FAQ link),
  when it last checked, and **Check for updates**
  (`POST /api/update/check`: checks now, sharing a check already under
  way, and answers the fresh `/api/update`; the hourly timer keeps its
  times). A newer version shows there with the toast's own Update (or the
  command), also after a later check failed; a failed check says why with
  Retry. Check is off while an update installs or restarts. A `-dirty`
  build's commit is shown as such, not linked. A build that never checks
  says why instead (local build, `CRB_NO_UPDATE_CHECK`, `updates.check`
  off) and has no Check button.
- **Channel**, durable: an RC install stays on `rc` for good.
  - The first time crb runs a prerelease, it writes `rc` to
    `update-channel` in its state dir. From then on it follows `rc`, also
    once `rc` has moved onto a release `X.Y.Z` and it runs that release:
    it is offered `X.Y.Z+1-rc.N` as they come out, never pushed onto
    `latest`. It is also offered `latest` when that is newer than `rc` (a
    fix released without moving `rc`), and stays on `rc` after it.
  - A crb that never ran a prerelease follows `latest`.
  - `"updates": { "channel": "rc" | "latest" }` in config.json wins over
    both. Set `"rc"` for an install made from `@rc` while `rc` pointed at
    a release (it never ran a prerelease, so nothing is remembered). Set
    `"latest"` to leave `rc`; deleting `update-channel` does too.
  - **Switching on Global settings** (CAR-376): the Install row's
    `latest` / `rc` switch (`POST /api/update/channel`) writes that same
    `updates.channel` (every other key kept) and crb follows it at once,
    no restart: an RC on offer is dropped on `latest`, and the new channel
    is checked before the page gets its answer (a spinner over the choice
    meanwhile; a failed save says why and changes nothing; a config.json that
    isn't valid JSON is refused, never rewritten). The new channel's first
    answer replaces the offer, so nothing only the old channel names stays. Off while
    checks are off or an update is under way. `/api/update`'s `channel` is
    the one followed (config, else remembered, else by version), also
    while checks are off.
  - **Never a downgrade.** Leaving `rc` for `latest` while running an RC
    newer than `latest` offers nothing until `latest` passes it; the page
    says `latest vX.Y.Z is older` (`channelOlder`).
  - A restart keeps the channel: the file and the config outlive it.
- **Auto-install** (CAR-423), off by default: Global settings' Version
  switch (`POST /api/update/auto`) writes `"updates": { "autoInstall":
  true }` in config.json (settable by hand; other keys kept, a config.json
  that doesn't read is refused). Off, with why, where one-click Update
  isn't possible (checks off, updates by hand). When on, crb installs the
  offer by itself (the one-click Update, so the same helper or exit-75
  restart, and every tab reconnects the same way) only when:
  - the last check confirmed it (a successful answer named it; never a
    deprecated or withdrawn version, never one older than or equal to the
    running one);
  - npm still offers it: a check runs right before the install (or the
    one already under way is shared), so a version withdrawn since the
    last hourly check is never installed;
  - crb is idle: no API request under way nor for a second (every
    request under `/api/update` counts as none, GET or POST: the pages'
    polls, Update, the switches, busy reports; so do `/api/version`,
    `/api/trace` and `/api/activity`; a request refused for a missing key
    still counts, which only delays), no agent in a turn, and no open tab
    with something typed and unsent: each tab says so (`POST
    /api/update/busy`, a random tab id) while it has a reply, edit or
    new-thread draft, a verdict message, text in an Ask agent box (a
    thread's, the review conversation's, a code span's), an edited
    suggested comment, or text typed into any other field (glossary, one-tap
    questions, agent setup: `src/web/typedFields.ts`, until cleared or
    closed; lookup boxes aside: `type="search"`, `role="combobox"` or
    `"searchbox"`, or `data-unsent="ignore"` on the field or a container),
    again every 30 s, each time looking at the fields afresh (a pane that
    closed with no event after it stops counting). A tab that stops
    reporting counts as busy for 3 minutes; past 200 busy tabs crb counts
    as busy rather than forget one. `/api/update`'s `autoWaiting` says
    what it waits for (`unsent`, `busy`, shown beside the switch), or
    `tried` when that version was tried already (shown as `· vX failed,
    not retried`);
  - auto-install never tried that version before. `auto-install.json` in
    the state dir records `{ tried, from }` before the install starts, so a
    failure (shown like a failed Update) or a crash never loops, across
    restarts; a newer version gets a fresh try. The crb that starts on the
    tried version reads `from` once (`/api/update`'s `installed`; a failure
    that leaves crb running, or a look that turns out not idle after the
    record was written, puts the record back without `from`): the toast
    says "Updated vX", and its What's new (`GET /api/update/installed-notes`,
    from the new build's own notes) lists what changed since `from`.
  It looks again every 5 s, after each check, and a moment after the last
  request ends or a tab clears. While it is on, pages poll `/api/update` every 15 s
  (not 10 minutes) when nothing is on offer, and any page that sees crb
  back on another version than it last saw reloads (or shows Reload with
  unsaved work, or text typed in any field), as after one-click Update.
  Once installed, crb exits only when no request is under way (at most 30 s
  past the grace), so a reply posted while a service's install ran gets
  its answer and isn't sent twice.
- **Only builds npm served.** The check runs only when the package crb runs
  from (in some `node_modules`) has a `package.json` whose `gitHead` is the
  build's own clean commit, at the build's version: CI writes `gitHead` into
  every RC and release ("The version in a build" above), while `pnpm
  build`, the dev server, a checkout and `pnpm release local` (what a machine
  following master installs) have none. Off switches: `CRB_NO_UPDATE_CHECK=1`,
  or `"updates": { "check": false }` in config.json.
- **The toast**, on every page: the version (linking to its tag,
  `https://github.com/Gilthans/carbonless/releases/tag/v<version>`), Update
  and a dismiss (remembered per version in the browser). Pages poll
  `/api/update` every 10 minutes, every 5 seconds while an update is on
  offer, so every open tab sees an update another one started. Toasts share
  one stack, which sits above the save notices on a phone.
- **Pointing at the offer checks again** (CAR-422): hovering or focusing
  the toast's "Update available" (or Global settings' What's new and
  Update), and opening What's new (a tap has no hover), send a soft check
  (`POST /api/update/check` with `{ "soft": true }`): crb skips it when a
  soft check finished in the last 30 s (`CHECK_FRESH_MS`, shared by every
  tab; the hourly and Check for updates checks don't start that window)
  and shares one under way; none while an update runs, and a check that
  lands then never changes the offer. A newer version replaces the shown
  one in place (the spinner in the toast's and Global settings' icon, in
  What's new's spinner slot; the older notes stay until the newer arrive,
  What's new's Update waiting for them). Update installs only the version
  on screen: crb refuses any other (409), and the page then opens What's
  new on the newer offer to confirm. Tests widen the window with
  `CRB_UPDATE_FRESH_MS` (test only).
- **By hand.** When crb can't update itself, `/api/update` says why
  (`byHandReason`: `no-install`, `not-writable`, or `service` with
  `byHandManager`, e.g. `systemd (crb.service)` or `PID 1`), and the toast
  shows "No auto-update: <why>" with a help link to the matching section
  of the FAQ on GitHub ([Why does crb show an update command instead of
  an Update button?](faq.md#why-does-crb-show-an-update-command-instead-of-an-update-button))
  above the command to copy. The words and anchors live in one place
  (`src/web/UpdateByHand.tsx`), shared with Global settings; a unit test
  checks every anchor is a heading of `docs/faq.md`.
- **Who installs it**, told from where crb runs (its real path):
  The layouts below cover npm 9-12 and pnpm 8-12 on Linux, macOS and
  Windows (`detectInstall` in `src/server/update/install.ts`, with a test
  per layout).
  - npm: `<prefix>/lib/node_modules/carbonless-review` with the `crb` shim
    in `<prefix>/bin` (Windows: `<prefix>\node_modules\...` and
    `<prefix>\crb.cmd`), whatever set the prefix (nvm, fnm, asdf, mise,
    Homebrew, the Windows installer's `%APPDATA%\npm`, nvm-windows, a
    prefix of one's own). The install is `npm install -g --prefix
    <prefix>`, run by the prefix's own npm, else the one beside the running
    node, else PATH's: whichever npm, it goes where crb is.
  - pnpm 8-10: `<PNPM_HOME>/global/5/.pnpm/.../carbonless-review` (10 with
    `enableGlobalVirtualStore`: `.pnpm/@/carbonless-review/<v>/<hash>/...`);
    pnpm 11+ with the global virtual store off:
    `<PNPM_HOME>/global/v11/<dir>/node_modules/.pnpm/...` (`<dir>` in
    pnpm's hex, `88719-18e7`). `.pnpm` must sit exactly there, and the
    global dir must hold this very package (its
    `node_modules/carbonless-review`, or an entry's, resolves to it): a
    project under some `global/2/` isn't a global install. One click needs
    the global dir, the shim's dir (8-10: PNPM_HOME; 11+: its `bin`) and
    `<PNPM_HOME>/store`, when there, writable.
  - pnpm 11 and 12 by default, on every OS (global installs use the global
    virtual store): `<storeDir>/v11/links/@/carbonless-review/<v>/<hash>/node_modules/carbonless-review`,
    which an entry of `<PNPM_HOME>/global/v11` links to. A project's
    dependency installed with the global virtual store on lies at the very
    same path, so it counts only when some
    `<PNPM_HOME>/global/v11/*/node_modules/carbonless-review` resolves to
    it. PNPM_HOME is read from how crb was started (pnpm's shim runs
    `<PNPM_HOME>/global/v11/<dir>/node_modules/carbonless-review/...`),
    else `$PNPM_HOME`, else the dir above the store's (`storeDir` defaults
    to `<PNPM_HOME>/store`, and may be moved, to another drive say). One
    click needs `global/v11`, `<storeDir>/v11` and `<PNPM_HOME>/bin`
    writable. The new version is found again through the global dir's
    links.
  - The pnpm install is `pnpm add -g` (with the release-age exemption
    above) by PNPM_HOME's pnpm (`bin/pnpm`, else `pnpm`, else PATH's), with
    `PNPM_HOME` set and its bin dir first on PATH (pnpm refuses `add -g`
    otherwise), run in PNPM_HOME: not crb's cwd, where corepack would
    follow a project's `packageManager` to another pnpm major (another
    global dir). A corepack or Homebrew pnpm is PATH's, so a service's
    `PATH` must reach it. Open: corepack still reads a `packageManager` in
    a `package.json` above PNPM_HOME (`~/package.json`), nothing checks
    that the pnpm found matches the store's major, and npm's install runs
    in crb's cwd (a project's `.npmrc` there applies).
  - Anything else (yarn, bun, Volta, a project's dependency, npx's cache,
    pnpm dlx), or a global dir crb can't write (a system node's
    `/usr/lib/node_modules`): the toast shows the command to copy instead
    of the button. Volta's packages
    (`<VOLTA_HOME>/tools/image/packages/carbonless-review`) look like an npm
    prefix, but are Volta's to update (`volta install`): an npm there would
    go behind its back. An npm global install with a Node that pnpm
    installed (inside pnpm's store) isn't recognised either (rare).
  - Only a checked version (semver, at most 64 characters) reaches a
    command line; a registry answer over 64 KB is ignored.
- **Update** asks first when the page has unsaved work (what leaving the
  page asks about). When crb is back on the new version, a page with
  nothing unsaved reloads; one with unsaved work (typed while crb was down,
  or in a tab whose reviewer didn't click Update) shows "Updated" with a
  Reload button instead, and leaving asks as it always does. A failure
  shows the install's output and the command, with Retry; dismissing it
  keeps the offer. No answer within 5 minutes is a failure too.
- **Restart in place** (no service manager). crb answers "restarting" for
  6 seconds (so every tab sees it), then exits, freeing its port. A helper,
  copied to a temp dir of its own (never run from the package being
  replaced) and started detached with node from the temp dir above it,
  waits for crb's pid to exit, runs the install, leaves the outcome in the
  state dir (`update-result.json`, 0600), and starts crb again: node (with
  crb's node flags) on the new version's `cli.js`, found where the install
  put it (npm: in place; pnpm: a new dir in its global dir per install),
  else the old one; the same arguments (on the port it listened on,
  without `--new-key`), directory and environment. No shell for the
  restart; on Windows, `npm.cmd`/`pnpm.cmd` go through cmd.exe with every
  part quoted. The helper logs to `update.log` in the cache dir (0600);
  the restarted crb logs to `serve.log` in the state dir, as when `crb
  <pr>` starts it. The helper's config holds crb's environment: 0600,
  deleted once read, and its dir is removed at the end (or if it never
  starts).
- **The update's timings** (CAR-460): the updating crb and the helper
  leave their steps' times (no output, no environment) in
  `update-trace.json` and `update-trace-helper.json` in the state dir
  (0600); the next crb reads and removes both once it listens and writes
  them as a `crb update` trace (`docs/test-profiling.md`, "Updates").
- **Under a service manager** that starts crb again, crb installs while it
  still serves (killed after 10 minutes), then exits for the manager to
  start the new version (the manager would kill a helper left in its unit,
  or start crb while the install runs):
  - systemd, when crb is its unit's main process: exit 75 for
    `Restart=always`/`on-failure`, 0 for `on-success`, the command for any
    other. A crb inside a systemd service that isn't its main process (a
    wrapper script, a shell the unit runs; use `exec`), or one systemctl
    can't tell about, gets the command, never a helper systemd would kill.
  - pm2, and anything that sets `CRB_SERVICE=1` in crb's environment
    (launchd, a Windows service wrapper such as NSSM or WinSW, a
    container's restart policy): exit 75.
  - PID 1 without `CRB_SERVICE` (a container that ends with crb): the
    command.
  - A failed install leaves crb running and shows the output. The unit's
    `PATH` must reach the package manager.
  - ExecStart must run the `crb` shim (`$PNPM_HOME/bin/crb`, npm's
    `<prefix>/bin/crb`), never a versioned `.../cli.js`: pnpm puts each
    version in a new directory and rewrites the shim, so a unit pointing at
    the old `cli.js` would restart the old version (and be offered the same
    update again). The shims `exec` node, so crb stays the unit's main
    process.
  - An rc install under systemd (`crb.service`, `Restart=on-failure`):
    installs the new RC with the install's own npm or pnpm, exits 75, and
    systemd starts the new version; the channel keeps it on `rc`. Example,
    a user unit after `pnpm add -g carbonless-review@rc
    --config.minimumReleaseAgeExclude=carbonless-review`:

    ```ini
    # ~/.config/systemd/user/crb.service
    [Unit]
    Description=carbonless review server (crb serve)
    StartLimitIntervalSec=0

    [Service]
    Type=simple
    # Node 24's bin dir (yours) and the pnpm bin dir: crb's shim runs
    # node, and the update runs pnpm.
    Environment="PATH=/path/to/node-24/bin:%h/.local/share/pnpm/bin:/usr/bin:/bin"
    ExecStart=%h/.local/share/pnpm/bin/crb serve
    Restart=on-failure
    RestartSec=5

    [Install]
    WantedBy=default.target
    ```

    and in `~/.config/carbonless/config.json` (rc for good, even when the
    first version installed from `@rc` is a release):

    ```json
    { "updates": { "channel": "rc" } }
    ```

## Setup (the owner)

In this order. Before any of it: npm two-factor on the account `gilthans`
for **authorization and writes** (done), and `npm login` on the owner's
machine.

1. **Make Gilthans/carbonless public** (done).
2. **Environment `npm`**, Settings → Environments → New environment
   **`npm`**: Deployment branches and tags → Selected → `master`. No
   reviewers, no secrets. Check the environment's page shows that rule: a
   job that names a missing environment makes GitHub create it with **no**
   rule, which would let any branch's workflow get npm's credential.
3. **A ruleset on `master`**, Settings → Rules → Rulesets → New branch
   ruleset `Master`, Active, target the default branch. Bypass list: the
   Repository admin role. Rules: Restrict
   updates (only the bypass list updates `master`: the owner, or their
   agents on the owner's approval, nobody else, whatever their access), Restrict deletions, Block force
   pushes, Require a pull request before merging (0 approvals: only the
   owner's login can merge anyway). Not "Require review from Code Owners": with
   Restrict updates it adds nothing. Then a second branch ruleset,
   `Master checks`, Active, the default branch, with **no bypass list**
   and one rule, Require status checks to pass (`checks`,
   `windows-agent`, `e2e`, `release-gate`, the release freeze's check, and
   `release-note`, the release notes' check: add them by hand, nothing
   sets them). A bypass applies only to its own ruleset, so the owner
   can merge without an approval, but nobody, the owner included, merges
   over a red or missing check (owner, 2026-11-22: "It should block me
   too, but I should still be the only one able to merge without a
   review"). Nobody pushes straight to `master`, the owner included. When
   CI itself is broken, the owner sets `Master checks` to Disabled for
   the fix's merge, and back to Active right after.
4. **Actions may create PRs**, Settings → Actions → General → Allow GitHub
   Actions to create and approve pull requests (the "next" PR). The
   default workflow permissions stay read-only: every workflow asks for
   what it needs.
5. **Approval for fork PRs' workflows**, Settings → Actions → General →
   Approval for running fork pull request workflows from contributors:
   require approval for all external contributors. Only people the owner
   has vetted (added as collaborators) run CI without the owner's
   approval; everyone else's runs wait for it, every time.
6. **Merge the PR that brings these workflows.** Its CI run makes
   `release.yml` tag `v0.1.0-rc.N` (N after the interim RCs) without
   publishing (the package isn't on npm yet); the summary says to promote
   it.
7. **Promote, and the first publish with the OTP:** `pnpm release promote`
   (the newest RC). When its run is green, on the owner's machine: `pnpm
   release publish` (answer y, then the OTP). This first one is published,
   not staged: `0.1.0` goes to `latest`; release-finish tags `v0.1.0`,
   opens "next: 0.2.0", and asks `release.yml` to move `rc` (that fix-up
   fails until step 8: no trusted publisher yet; harmless).
8. **Trusted publisher.** Check once more that Settings → Environments →
   `npm` shows Deployment branches: `master`. Then npmjs.com →
   carbonless-review → Settings → Trusted publishing: add GitHub Actions,
   organization or user `Gilthans`, repository `carbonless`, workflow
   filename `release.yml`, environment `npm`; allow `npm publish` and `npm
   dist-tag` (staging is always allowed). It expires unless used within 2
   days (step 10).
9. **npmjs.com → carbonless-review → Settings → Publishing access:**
   "Require two-factor authentication and disallow tokens".
10. **Merge "next: 0.2.0" within 2 days of step 8**: the trusted publisher
    publishes `0.2.0-rc.1` to `rc` (with provenance). Check `npm view
    carbonless-review dist-tags` (`latest: 0.1.0, rc: 0.2.0-rc.1`) and `npm
    view carbonless-review@0.1.0 gitHead` (the promoted RC's commit), and
    that `npm view carbonless-review@0.2.0-rc.1 dist.attestations` shows a
    `provenance` (the run checks it too). The "next" PR shows no CI checks
    until someone pushes to it or closes and reopens it ("What
    GITHUB_TOKEN can't do"). From here the owner's main follows npm `rc`
    (machine-specific steps: CLAUDE.local.md). On the first staged release
    (0.2.0), after approving it: `npm view carbonless-review@0.2.0
    dist.attestations` shows a `provenance` too.
11. **The release-note check's environment and Linear key** (CAR-211):
    on GitHub, Settings → Environments → New environment
    **`release-note`**: Deployment branches and tags → Selected branches
    → add `master` (only). No reviewers. Check its page shows that rule
    (as for `npm`, step 2). In Linear, Settings → Security & access →
    Personal API keys → New key, with permission **Read** only and access
    to team **CAR** only; add it as that environment's secret
    **`LINEAR_READ_API_KEY`** (Environment secrets, not a repository
    secret). Then add `release-note` to the `Master checks` ruleset's
    required checks (step 3). Without the key the check still runs, passing only
    PRs whose description has a note. The RC run's `rc-notes` job
    (CAR-321) uses the same environment and key: a workflow_run's ref is
    master, so the rule lets it in; without the key RCs ship only the
    committed notes.

12. **Hotfix branches** (CAR-212, "Withdraw and hotfix"), before the first
    hotfix (promote refuses a branch these rules don't cover): add the
    target `hotfix/*` (Include by pattern) to the `Master` ruleset (step 3:
    Restrict updates, so only the owner's login merges into them; Require
    a pull request; Block force pushes; Restrict deletions; promote checks
    these four are on the branch) and the rule Restrict creations (creating `hotfix/*` is
    the bypass list's too: the owner, or an agent running `pnpm release
    hotfix` with the owner's token). Required checks: a third ruleset, `Hotfix
    checks`, Active, target `hotfix/*`, no bypass list, Require status
    checks to pass with `checks`, `windows-agent` and `e2e` only:
    `release-gate` and `release-note` never run on PRs into a hotfix
    branch (they are master's), so requiring them there would block every
    hotfix PR; promote checks the notes instead. The `npm` environment
    stays `master` only (step 2).
13. **The Chrome Web Store** (CAR-370, "Extension releases"), once
    CAR-370 has merged. Until it's done, every master merge's Extension
    release run builds and checks the zip, then warns "the Chrome Web
    Store isn't set up" and tags nothing: expected, not a failure. In
    order:
    1. **A developer account** on the
       [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole/)
       (a one-time fee).
    2. **The first upload, by hand, with the key inside.** The store
       adopts the ID crb knows (`EXTENSION_ID` in
       `src/shared/extension.ts`) only when the first zip it gets has the
       private key at its root, named `key.pem`. CI's zip never has it,
       and the dashboard has no separate key field. Use the private key
       you were given; keep it (owner-only, outside every repo): losing
       it before this upload means a new key pair and a new ID. In a
       clean checkout of the CAR-370 merge commit:
       ```sh
       git worktree add --detach .worktrees/extension-0.1.0 <the CAR-370 merge commit>
       cd .worktrees/extension-0.1.0 && pnpm install --frozen-lockfile && pnpm build:extension
       # The key's ID must be EXTENSION_ID (cmndaljfbmhloffgjkfpkdefilifejpo):
       openssl pkey -in <the private key you were given> -pubout -outform DER \
         | sha256sum | head -c 32 | tr 0-9a-f a-p; echo
       dir="$(mktemp -d)"
       cp -R extension/dist-store/. "$dir/"
       install -m 600 <the private key you were given> "$dir/key.pem"
       (cd "$dir" && python3 -m zipfile -c "$HOME/carbonless-extension-0.1.0-first.zip" *)
       unzip -l "$HOME/carbonless-extension-0.1.0-first.zip" # key.pem and manifest.json at the root
       ```
       Dashboard → New item → upload that zip. Then the listing text,
       screenshots, icon, privacy answers (no data collected) and a link
       to `extension/CHANGELOG.md`, and submit it for review. Then delete
       the zip and `$dir` (they hold the key; never commit them).
    3. **Check the ID:** the dashboard's item ID equals `EXTENSION_ID`.
       If not, delete that item and redo step 2: Connect, the bridge and
       the click only reach `EXTENSION_ID`.
    4. **Tag the hand-uploaded version** (agents never create tags), or
       the workflow uploads 0.1.0 again: `git tag extension-v0.1.0 <the
       CAR-370 merge commit> && git push origin extension-v0.1.0`.
    5. **Protect the environment before it holds anything.** The first
       master run after CAR-370 already created `chrome-web-store`, with
       no rules (create it if not). Settings → Environments →
       `chrome-web-store` → Deployment branches and tags → Selected →
       `master`, and check the page shows the rule (as step 2), **before**
       adding the secrets: without it, any branch's workflow could read
       them.
    6. **The credentials**, as that environment's secrets:
       - In Google Cloud: a project, the Chrome Web Store API enabled, an
         OAuth consent screen set to In production (a Testing one's
         refresh tokens expire after 7 days) and an OAuth client ID:
         `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`.
       - A refresh token for it with the scope
         `https://www.googleapis.com/auth/chromewebstore` (e.g. the OAuth
         2.0 Playground with your own client): `CWS_REFRESH_TOKEN`.
       - The publisher ID, from the dashboard's Publisher → Settings
         (the API v2 addresses items under it): `CWS_PUBLISHER_ID`.
       All four, or the run fails ("only some of the store's secrets").
    7. **Optional: a tag ruleset** (Settings → Rules → Rulesets → New tag
       ruleset), target `extension-v*`, Restrict creations, updates and
       deletions, bypass list the owner and the GitHub Actions app (the
       `tag` job's token). A stray `extension-vA.B.C` tag otherwise stops
       that version's upload silently (a tagged version is skipped). Skip
       it if GitHub Actions can't be on the bypass list: the ruleset would
       block the workflow's tags.
    8. **Nothing to change once the listing is public:** Global
       settings' Install already links the listing by the fixed ID
       (`STORE_URL` in `src/shared/extension.ts`); it works as soon as
       the listing is public.

From then on a release is: `pnpm release promote` (CI stages it), then
`pnpm release publish` (the owner approves it with the OTP). To promote
the same version again (a newer RC), first reject the staged build, on
npmjs.com's Staged Packages tab or with `npm stage reject <id>` (2FA): npm
refuses a second one (E409) while the first is there. On the website,
approve only the stage id in the promote run's summary.

## When something fails

- **The RC run failed before `npm publish`:** nothing is published; the next
  merge publishes the next number. To retry the same commit, re-run the
  failed jobs. Re-running an RC run (or CI) whose RC was already published
  publishes the same commit again as `rc.N+1`: harmless, a spare number.
- **Published, but the tag push failed:** the next RC's number already
  skips it (npm's versions count); the owner may push the tag by hand
  (`git tag vX.Y.Z-rc.N <sha> && git push origin vX.Y.Z-rc.N`).
- **`npm publish` or `npm dist-tag` fails with a 401/403:** the trusted
  publisher doesn't match (file name `release.yml`, environment `npm`,
  repository) or expired (unused for 2 days after it was added): fix or
  re-add it on npmjs.com, then re-run.
- **promote failed:** nothing is live. "CI has no run / did not pass /
  is still running on <sha>": wait for CI, or re-run its failed jobs on
  GitHub, then promote again (or promote a newer RC). "planned … but
  promote-ci checked …": the RC changed between the two jobs; promote
  again. A failed smoke test or build-info check is a packaging bug: fix
  it on master and promote the next RC. The smoke test is master's: on an
  older RC it can fail because master's script expects newer behaviour
  (its `--help` text, the server's log line); promote the newest RC.
  Otherwise fix and run it again. "E409 Cannot stage previously published
  version" (while the version isn't on npm): an earlier promote's build of
  it is still staged, and promoting again fails the same way. If that run
  succeeded, publish it with its id; or reject the build (`npm stage list
  carbonless-review`, then `npm stage reject <id>`, 2FA) and promote
  again. A build staged by a run that failed later stays staged too (its
  stage id is in the run's summary): reject it before promoting again. The tag of a staged version can't be
  changed: reject and stage again. A hotfix is promoted again with `pnpm
  release promote --hotfix X.Y.Z`; without the flag, promote takes
  master's newest RC.
- **`pnpm release publish` says the staged build is gone:** if it was
  approved a moment ago, wait until npm shows the version, then run it
  again. Otherwise it was rejected: promote again (a hotfix with
  `--hotfix X.Y.Z`), then publish the new run. When npm has another run's
  build of the version staged, publish that run if it succeeded; if not,
  reject that build and promote again.
- **`pnpm release publish` failed at `npm stage approve`** (a wrong OTP,
  the network): nothing else was done; run it again with the same run id.
- **release-finish failed** (after the release is live): start it again,
  `gh workflow run release-finish.yml --ref master -f version=X.Y.Z -f
  run=<promote run id>` (or re-run the failed job). Each step skips what is
  done: the tag when origin's already points at the RC's commit, the move
  of `rc` when it isn't behind, the "next" PR once master's version moved
  on (an existing `next/X.Y.Z` branch is left as it is; only its PR is
  opened if missing). It needs the promote run's artifact, which GitHub
  keeps for 30 days: after that, tag and open the "next" PR by hand
  (`pnpm release next`). `pnpm release publish` run again also starts it,
  without approving twice (npm already has that tarball).
- **`rc` stays behind `latest`** (the fix-up failed): nothing else is
  wrong. The next RC run moves it (any merge; it does so even when it
  publishes no RC), or `gh workflow run release.yml --ref master -f
  mode=fixup -f version=X.Y.Z`.
- **Extension release: `submit` failed at the upload** (the store refused
  the zip, e.g. its version isn't above the published one): nothing is
  submitted or tagged. Fix it in a PR (a version is never reused: `pnpm
  release extension` the next one when the zip itself was wrong).
- **Extension release: uploaded, but publish failed** (e.g. the previous
  version is still in review, a 4xx from `:publish`): the store holds the
  new version as a draft, nothing is tagged, and each later run on master
  uploads it again and tries again. Wait for the review to end, then
  re-run the run's failed jobs (or let the next merge do it). Or submit
  the draft by hand in the store's dashboard and then tag it yourself
  (`git tag extension-vA.B.C <the run's commit> && git push origin
  extension-vA.B.C`), so no run uploads it again.
- **Extension release: `tag` failed** (the tag push, or `gh release
  create` after it): re-run the failed jobs. The tag step leaves a tag
  already on origin at the run's commit alone (it fails on one at another
  commit) and the release step one that exists, so nothing is uploaded
  again and nothing is done twice.

## Later cleanup

- **A release PR instead of a dispatch:** a bot keeps a "release X.Y.Z" PR
  open (changelog and version), and merging it is the release (the
  release-please / changesets pattern); staging with the owner's approval
  would stay the gate.
