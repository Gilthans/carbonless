# Triage Overview: decide how much attention a PR needs (CAR-604)

Status: draft for the owner's approval, 2026-12-20. Mockups:
`2026-12-20-triage-overview-mockups.html` beside this file.

## Intent

The owner, 2026-12-20: "I think I was very focused on a specific flow: how
to handle PRs that require careful, line by line review. That's important,
but I think it's missing a prior stage that's becoming more and more
important: deciding how much attention a PR should receive, and prepare it
for review before actually diving in. I want us to overhaul the Overview
screen for each PR. The current overview screen should move into a
"Details" tab, and the existing Overview should be replaced with a better
"is this ready for review" view."

The new **Overview** is filled by the reviewer's own agent, with a prompt
the reviewer configures ("everyone will have their own flavor of a skill
that fills it"). From top to bottom it holds:

1. **A summary:** "an extremely minimal description of what the PR does. No
   details - a short paragraph expanding on the title."
2. **Dimensions,** each scored 1 to 5 with details behind an expand. The
   skill chooses them. The default is the owner's five from the talk
   "You Can Vibe Code to Production. Just Not Everything": **Blast radius**
   (if this breaks, who gets hurt, and how badly?), **Verifiability** (can
   we prove it works before it ships?), **Monitoring** (if it breaks, will
   we know before the customer tells us?), **Fixability** (when it breaks,
   how fast and how fully can we recover?) and **Comprehension debt** (who
   understands this code when it breaks at 3 a.m.?). They "help quickly
   understand if it's passthrough."
3. **Why it's valuable:** "the most compelling evidence in the PR that it is
   valuable (screenshots, metrics, etc)".
4. **Why it's safe:** "the most compelling evidence in the PR that it is safe
   (test description, FF coverage, etc)". Evidence is "tied to source.
   Usually the source should be a review artifact, but tests are also good."
5. **Asks:** "a list of suggestions for things to ask the [author] for to
   make the review easier (like more evidence)".
6. **Three big buttons,** with the agent's recommended one highlighted:
   - **Send Back** "sends the PR back to the author with the requests".
   - **Prepare For Review** "sends the requests (if any) but also starts
     preparing the PR for a deep-dive review (i.e. splitting to chapters,
     building a glossary, etc)".
   - **Quick Review** "hints how many files & lines are in the PR, and sends
     you directly to the Files Changed pane so you can cycle through it".
   - A fourth, **Snooze**, was added on 2026-12-21 (decision 19).

## The owner's decisions (2026-12-20)

1. **Today's Overview moves, unchanged, into a Details tab.** The new
   page takes the Overview name.
2. **When the analysis runs is the reviewer's setting.** "Either you get a
   'spawn agent & analyze' message when you join that you need to click (and
   can click from the home screen too), or you toggle a setting to
   'immediately spawn a session to analyze new PRs in your attention set'."
   The reason: other people must not be able to "hijack" the reviewer's
   tokens by opening PRs. Off is the default.
3. **The agent stays ready once started.** No one-shot mode: "once we
   started the crb agent it can stay ready." The spawned agent's existing
   lifecycle applies (it ends after 30 minutes with no review page open,
   `AGENT_PAGE_IDLE_MS`). The exception is an automatic run (decision 12).
4. **The dimensions are configurable by the skill,** defaulting to the five
   above.
5. **Send Back posts a Request changes review. Prepare For Review posts a
   Comment review.** Both carry the asks.
6. **Preparation is its own prompt,** configurable, "defaulting to a skill
   we'll author".
7. **The agent recommends one of the three buttons.**
8. **Every piece of evidence names its source,** usually a review artifact
   (CAR-438), else a test.
9. **After Quick Review or Prepare For Review, the review opens on Files
   changed.** The Overview stays one tab away.
10. **The approaches:** one structured crb tool that the agent calls with
    the whole analysis (A below), run by crb's existing agent runner.

### Added 2026-12-21

11. **A new analysis never overwrites a hand edit.** The reviewer's value
    stays, and where the agent now says something else, its value shows as
    a suggestion with its reason: "show the new value as a suggestion with
    an explanation on why it think it would change". This holds on the
    same push and after a new one. See "Your edits and a new analysis".
12. **An automatic run's agent stops once its analysis is stored**, when no
    page of that review is open ("a session that comes in and then turns
    off"). Opening the PR later and pressing Ask or a button starts it
    again. An agent the reviewer started keeps decision 3's lifecycle.

### Added 2026-12-21, after the first mockups

13. **The dimensions are square tiles side by side:** "square side-by-side
    bullets, so they can fit together in a line (up to 5, more than that get
    a new line)".
14. **The agent's suggestion is only the "Suggested" mark on its button.**
    Not under the summary, and no "Suggests …" line above the buttons
    ("unnecessary, remove that line", 2026-12-21). The reason is the mark's
    tooltip.
15. **Before an analysis there is one button, "Analyze with your agent",**
    and nothing else. With no agent connected it opens the agent setup
    modal. "The analyze request should appear as a normal 'next' request
    for the agent."
16. **Send Back has no dialog.** "The main screen should be clear that the
    list will be sent as comments to the author, and that's it. Anything
    there should be edited in place." The asks look like comment bubbles,
    with "Will be sent to <author>".
17. **Write and Preview sit on top of the Ask the author box.**
18. **A text box, as in other comment boxes, adds an ask,** in place of
    "+ Add".
19. **A fourth button: Snooze,** "defer for later", with a time to snooze, as
    on Home.
20. **After Send Back, the review returns to Home.** Moving straight on
    between review sessions comes later (CAR-610).
21. **Each dimension has a question-mark popup explaining what it is.**
    The design was approved with these two changes (2026-12-21: "Other than
    that looks good, let's move forward").

## Calls made here, for the owner to check

1. **The score is the attention a dimension needs: 1 is "let it loose", 5
   is "keep it on a leash".** Every dimension reads the same way, including
   the ones whose raw property is good when high (high verifiability scores
   low). Colours follow the code-review convention: 1 and 2 green, 3 yellow,
   4 and 5 red. The tool's description and the default guide both say this.
   A skill that adds dimensions must keep the direction.
2. **The default prompts call crb guides, not skill files.** crb has no
   skill store and never installs into the agent ("Skills are the agent's",
   `docs/product-rules.md`). As with the chapters guide (CAR-509), crb serves
   its own triage and preparation instructions through MCP. The default
   analysis prompt asks the agent to follow `triage_guide`, and the default
   preparation prompt asks it to follow `prepare_guide`. This works with any
   agent. A reviewer's prompt can instead start with `/their-skill`, which
   the agent runs with its own skill mechanism, as in any agent box.
3. **The analysis is a turn in the review conversation** (CAR-163's
   drawer). The prompt is queued as the reviewer's question on the whole
   review, like any other (decision 15): an agent that joined over MCP gets
   it from `next`, and a spawned agent takes it as its next turn. It is
   marked as automatic when the setting sent it. The turn is visible and can be
   stopped, and follow-up questions ("why a 4 on blast radius?") go to the
   same conversation. The Overview's **Ask** icon opens that conversation.
4. **Landing:** `/r/<id>` opens the Overview until the reviewer picks Quick
   Review or Prepare For Review on this PR. From then on it opens Files
   changed. Send Back and Snooze return to Home (decision 20). Opened again
   after a Send Back, the review shows the Overview, with a "Sent back"
   line. Once the author pushes, it shows the analysis
   of the new push (step 5). Each tab gets its own address, so its link
   always opens it: `/r/<id>/overview`, `/r/<id>/details`, plus today's
   Files changed and Final Verdict.
5. **A source must resolve, or the write is refused.** The tool names the
   item and the reason, and the agent fixes it and calls again. A link counts
   as a source only if it appears in the PR's description or a comment, so
   the agent can't present a URL it made up as evidence. Evidence with no
   source is allowed and shows a yellow "no source" flag.
6. **The Overview keeps a status row:** CI, conflicts, draft, and a count of
   unresolved threads that links to Details. Threads, the timeline and
   "who's on it" move to Details. When the PR is ready to merge, the merge
   block stays first on the Overview too (CAR-454).
7. **The chapters' "How to read it" section stays on Details,** as CAR-537
   builds it. This design doesn't change the chapters work.
8. **Automatic analysis** covers only PRs the reviewer didn't author. It
   runs one analysis at a time, machine-wide, with the rest queued and shown
   as queued on Home. It never posts anything and never chooses a path.
9. **Send Back needs at least one ask,** because GitHub refuses a Request
   changes review with no body: with none, it is off, with a tooltip.
   **Prepare For Review with no asks posts nothing** and only starts the
   preparation. Removing a bubble is how an ask is left out.
10. **Prepare's Comment follows the existing Comment rule:** it dismisses the
    reviewer's own standing Approve or Request changes. When it will, the
    button's second line says so ("replaces your Approve").
11. **Storage:** the analysis, the reviewer's edits and the path chosen go
    in a private ref per reviewer, `triage`, beside `chapters`. It is never
    pushed or fetched.
12. **Corrections are kept as data** (principle 1): every hand edit is its
    own event, marked human. Feeding them back to the skill as examples is a
    later ticket. The data is shaped for it now (see Model).
13. **Phone:** four tabs, with Details as an icon (as Files changed and
    Final Verdict are on a phone). The four buttons stack full width. The
    dimension tiles go three to a row and show the name and score; the
    headline is in the opened details.
14. **An analysis never starts a patch set.** It is keyed by the head SHA
    it read. A patch set stays the mark of something the reviewer read
    (`docs/review-data-storage.md`), so analyzing a PR doesn't make it
    "started" on Home or move the since view's baseline. `patchset` is
    shown only when that head already is one.
15. **Automatic analysis has its own server-side poll** while the setting
    is on. Every 5 minutes it reads the attention set as Home does (one
    search call, Home's cache shared), so a PR is analyzed even with no crb
    page open. When the setting is off there is no poll.
16. **What starts an automatic run:** a PR that newly waits on the
    reviewer, and a new push to a PR that waits on them whose analysis is
    older. Turning the setting on doesn't analyze the backlog. It offers
    one **Analyze the N waiting** button instead.
17. **Images in the PR description count as image sources** with a
    thumbnail (`{link}` to an image URL found in the description or a
    comment). Until GitHub's artifacts reach crb (CAR-575, CAR-560), that
    is where an author's screenshots are.
18. **Limits** (refused on write, never truncated): 1 to 8 dimensions, a
    name of up to 40 characters, a headline of up to 140, details of up to
    2,000; a summary of up to 600; up to 5 evidence items per side, each with
    up to 4 sources; up to 10 asks of up to 500 characters each; a
    recommendation reason of up to 140.
19. **Prepare For Review has no dialog either.** It posts the same box as a
    Comment, keeps the reviewer's turn, sends the preparation prompt and
    moves to Files changed.
20. **What posts:** one review, its body the asks as a numbered list, in
    the reviewer's words. Preview shows exactly that. Send Back hands the
    turn to the author and Prepare keeps it, as the verdict card's Next line
    would by default; the verdict card stays the place for another choice.
21. **The agent's reason for an ask** shows under its bubble, in teal with
    the sparkle, and is never posted.
22. **Edits to the asks are saved as they are made** (`triage-edit`), so a
    reload or another device keeps them, as a draft would.
23. **Snooze is Home's snooze:** the same choices (Tomorrow, In 3 days,
    Next Monday, Pick a date, Wake on new activity), the same row
    annotation, then back to Home. The agent never recommends it.
24. **With no agent, Analyze queues the request first, then opens the setup
    modal.** The request waits for whichever agent joins.

## Why

Most PRs no longer need a line-by-line read, and some aren't ready for
one. Today crb starts every PR at the deep end. The Overview makes the first
decision explicit: send it back, prepare it, or skim it. It puts the
evidence for that decision on one page, gathered from the PR by an agent
whose judgment the reviewer can see and correct.

## Words

- **Overview:** the new first tab, which shows the triage.
- **Details:** today's Overview, moved.
- **Analysis:** what the agent records for one push: summary, dimensions,
  evidence, asks, recommendation.
- **Dimension:** one scored axis. **Score:** 1 to 5, the attention needed.
- **Evidence:** a claim that the PR is valuable or safe, with its sources.
- **Source:** where evidence comes from: a review artifact, a file and lines
  (usually a test), a CI check, a quote from the description, a comment, or
  a link found in the PR's text.
- **Ask:** something to request from the author.
- **Path:** the reviewer's choice: Send Back, Prepare For Review or Quick
  Review.

## Goals

1. A reviewer who opens a PR sees in seconds what it does, how risky it is
   on each dimension, and what the agent recommends.
2. Every value is editable, and edits are stored as data.
3. Evidence is checkable: each item links to its source in crb (an artifact
   in Files changed, a test's lines, a CI check).
4. Send Back and Prepare For Review post the asks as the reviewer's own
   edited text, through crb's existing review-posting code.
5. The reviewer controls the tokens: off by default, on per click, or
   automatic for PRs waiting on them.
6. Each reviewer chooses what fills the page: the prompts and the dimensions
   are theirs.
7. It works on a phone.

## Non-goals

- Sorting or filtering Home by scores (a later ticket can use the data).
- Learning from corrections automatically (the data is kept; the loop is
  later).
- Per-repo prompts (the prompts are global for now).
- Sharing an analysis with teammates or the author.
- Writing the preparation guide's content beyond chapters and the glossary.

## Anti-goals

- **An Approve button on the Overview,** or any path that marks lines
  reviewed. Quick Review only takes the reviewer to Files changed.
- **The agent acting on its recommendation.** Nothing posts without the
  reviewer's press, automatic runs included.
- **Evidence the PR doesn't contain.** An item that seems sourced but whose
  source can't be found is refused, never shown as sourced.
- **An empty-looking page while the agent works** (principle 8).
- **Running on someone else's tokens:** a `--viewer` or as-of review has no
  analysis and no Analyze button.

## The invariant, and how it is enforced

No analysis can make the reviewer miss a change (principle 2). The analysis
writes only to its own ref. The progress fold drops every `triage` event,
just as it drops chapters events, and a test proves that a stored analysis,
any recommendation and any path leave every line's state unchanged. Quick
Review only navigates. The Overview always shows the size in files and lines
(files, +added, −deleted), the same numbers as Files changed, so a "quick"
recommendation never hides how much there is to read.

## What the reviewer sees

### Tabs and landing

- **Desktop:** Overview · Details · Files changed · Final Verdict.
- **Phone:** Overview, then icons for Details, Files changed and Final
  Verdict.
- **Landing:** see call 4.

### Overview, analyzed (mockup 1, phone mockup 4)

In order:

1. **Banners and the merge block,** as today.
2. **Header:** the title, the GitHub link, then author · base ← head ·
   opened · updated (as "What it does" today). Then the status row: draft or
   state, CI, conflicts, unresolved threads (links to Details) and the size
   (`14 files +612 −95`).
3. **The analysis line:** the agent's sparkle and name, when it ran
   (relative time), the push it analyzed (short SHA, with its patch set number when it is one),
   **↻ Analyze again**, and **Ask**, which opens the review conversation. A
   newer push adds a yellow "older push" chip.
4. **Summary:** the paragraph alone.
5. **Dimensions:** square tiles side by side, up to five a row; a sixth
   starts a new row (decision 13). A tile has a top bar in the score's
   colour, the name, a **?** icon, the score as a large number, and the
   headline. The **?** (click or hover; an accessible button) opens a
   popup with the dimension's name, its question and the scale ("1 let it
   loose · 5 keep it on a leash"), decision 21. Clicking a tile opens its details
   (Markdown) under its row, full width, with the question and the pencil.
   The score is set by hand in the opened details (1 to 5). A score
   changed by hand shows a person icon on the tile, and its tooltip gives
   the agent's original score. A tile with an open suggestion carries a
   teal dot.
6. **Valuable / Safe:** two columns on desktop, stacked on a phone. Each
   item has a one-line title, details behind an expand, and its sources as
   chips. An image artifact shows a thumbnail, and its chip opens the
   artifact in Files changed. A file source opens its lines there, a check
   opens its CI details, a quote expands, and a link opens in a new tab. An
   item with no source carries a yellow flag. Each item can be removed.
7. **Ask the author** (decisions 16 to 18): what Send Back and Prepare
   For Review post.
   - **Write and Preview** on top of the box. Preview shows the review as
     GitHub will (call 20).
   - **"Will be sent to <author> as comments"** under the title, with the
     author's avatar.
   - **Each ask is a comment bubble** with the reviewer's avatar. Clicking
     it edits it in place; a trash icon removes it. The agent's reason
     shows under it (call 21).
   - **A comment box at the end,** "Ask <author> for something else…",
     adds an ask (Enter or the + button), as other comment boxes do.
8. **The buttons:** four large buttons. The recommended one carries the
   brand gradient (`cta`) and a "Suggested" mark whose tooltip is the
   agent's reason (decision 14); the others are outlined.
   - **Send Back** shows the number of asks and "Request changes".
   - **Prepare For Review** shows the number of asks and "chapters,
     glossary".
   - **Quick Review** shows the size.
   - **Snooze** shows "Defer for later" and opens Home's snooze choices
     (call 23).

Every text the agent wrote has the pencil that comment boxes have, with
Write and Preview. Edited values show the person icon. Undo is the
existing toast's.

### Overview before an analysis (mockup 2)

The header and status row show as above (they come from GitHub, not the
agent). In place of sections 3 to 7 there is one panel:

**✦ Analyze with your agent**, and nothing else (decision 15). It queues
the analysis request as the agent's next question (call 3). With no agent
connected, it also opens the existing setup modal (CAR-141), and the
request waits there (call 24). Until an agent picks it up, the analysis
line reads "Waiting for your agent" with a spinner.

Below the panel:
- **The Ask the author box,** empty, so the reviewer can write asks.
- **Send Back** works once there is an ask.
- **Prepare For Review** is off without an agent, with a tooltip saying why.
- **Quick Review** and **Snooze** always work.

### Analyzing (mockup 2)

The panel turns into the sections' skeletons (`SkeletonBar`). The
analysis line shows a spinner and **Stop** (the conversation's stop).
`aria-busy` is on the region. No counts or empty lists show until the
analysis is in. The buttons stay usable: the reviewer can choose without
waiting.

### Errors

- **A failed turn** shows the conversation's stop reason in an error box,
  with **Analyze again**.
- **A turn that ends without a valid `set_triage`** reads "<agent> finished
  without an analysis", with a link to the conversation.

Both are distinct from the empty and loading states.

### Your edits and a new analysis (decision 11, mockup 7)

Whenever an analysis is stored (**Analyze again**, an automatic run after a
push), the reviewer's edits carry over to it:

- **Matching:** an edit names its target: the summary, a dimension by its
  id, or an evidence item or ask by its id. The agent keeps an earlier
  item's id when it keeps the item (`triage` lists them), so an edit
  follows the item from push to push.
- **Same value:** when the agent now agrees with the edit, nothing extra
  shows.
- **A different value:** the reviewer's value stays, with the person
  icon. Under it, a teal suggestion row shows the agent's value and its
  reason, with **Accept** and **Dismiss**:
  - **Accept** takes the agent's value. The item is the agent's again (no
    person icon).
  - **Dismiss** hides the suggestion. The agent sees what was dismissed,
    and a later analysis suggests again only with a different value.
- **An item the reviewer removed** that the agent includes again stays
  removed, with an "add back" suggestion and the reason.
- **An item the reviewer edited or added** that the new analysis leaves out
  stays as the reviewer left it. No suggestion.
- **The analysis line** shows a teal chip with the number of open
  suggestions ("2 suggestions"), which scrolls to the first one.

The reason is required: `set_triage` refuses a value that differs from a
hand edit without one (in its `dryRun` answer too, so the agent can fix
it). The colours and Home's slot use the values on the page, that is, the
reviewer's where they edited. The recommendation stays the agent's.

### Send Back, Prepare For Review and Snooze (mockup 3)

None of them opens a dialog: the Ask the author box is what posts.

- **Send Back** posts the box as one Request changes review through
  `src/server/verdict.ts`, under the existing idempotency (client id), and
  hands the turn to the author. The review then returns to Home, with a
  toast "Sent back #<n> to <author>" and a link to the review on GitHub.
  The PR moves to Waiting on others as Home already does.
- **Prepare For Review** posts the box as a Comment when it has asks
  (call 19), keeps the turn, sends the preparation prompt to the review
  conversation and moves to Files changed. The chapters strip shows its
  spinner there while the split is on its way (CAR-34's "While the agent
  works").
- **Quick Review** records the path and moves to Files changed.
- **Snooze** opens Home's snooze choices over the button. A choice snoozes
  the PR as a Home row's snooze does, then returns to Home.

The body is the reviewer's text, escaped as every posted comment is
(`escapeTags`). A post that fails keeps the reviewer on the Overview with
the error and the box unchanged.

### Home (mockup 5)

Each row of a PR not authored by the reviewer gets a slot at the end for
the analysis. The slot never moves the row's other parts:

- **None yet:** a ✦ icon button, "Analyze". It starts the review on the
  server if needed (the clone, never a patch set: call 14) and queues the
  analysis request (call 3).
- **Queued:** a clock icon, tooltip "Queued".
- **Running:** a spinner.
- **Done:** the recommended path's icon, coloured by the highest score,
  with the reason in a tooltip.
- **Done for an older push:** the same, with a yellow dot.

Home never hides or reorders a row because of an analysis.

### Settings (mockup 6)

A new **Overview** section in global settings, beside One-tap questions:

- **Analyze new PRs automatically:** a toggle, off by default. The line
  under it says it uses the reviewer's agent and tokens for every new PR
  waiting on them.
- **Analysis prompt:** a text box, with **Reset to default**. The default
  asks the agent to follow `triage_guide`. A prompt that starts with
  `/name` calls the agent's own skill.
- **Preparation prompt:** the same, with `prepare_guide`.

### After a push (step 5, mockup 7)

A new analysis covers the new head. Whenever a Send Back was posted at an
earlier push, the new analysis also reports each ask posted then:
**answered**, **partly** or **open**. A report says why and names its
source, like evidence does.

The Overview shows a **Since you sent it back** section first: each ask
with a green ✓, yellow ◐ or red ✗, and its sources. Each dimension shows
its change since the previous analysis as ↑ or ↓ with the old score.

This is the interdiff of the Overview (principle 9). The Files changed
since view stays the place to read the code that changed.

### Phone (mockup 4)

- The page is one column; the evidence columns stack.
- The dimension tiles go three to a row, with the name and score (call 13).
- The buttons are full width and at least 48px tall.
- Tap targets are at least 40px. No horizontal page scroll.

### Loading and errors (principle 8)

- **Header and status row:** they load from GitHub as "What it does" does
  today, with skeletons.
- **The analysis:** from the `triage` ref, with a skeleton until the read
  answers.
- **"No analysis"** shows only once the read says there is none.
- **Analyzing** shows skeletons, never empty sections.
- **Home's slot** shows a spinner while the row's analysis state is unknown.

### Since view, as-of and viewer reviews

- **Since view:** the Overview has no since view of its own. Its interdiff
  is the "Since you sent it back" section and the score changes.
- **As-of or `--viewer` reviews:**
  - The Overview shows the header and status row and Quick Review only.
  - In place of the panel, one line: "No analysis for an earlier moment" or
    "for another reviewer's view".
  - Landing opens Details.
- **Merged or closed PRs:** the Overview shows the last analysis. Send Back
  and Prepare For Review are off, since the verdict no longer counts.

## The agent (MCP)

| Tool | Input | Answer |
|---|---|---|
| `triage` | | The current analysis of the review's head (the agent's values with the reviewer's edits applied, each marked by whom, with the items' ids), the reviewer's edits and the suggestions they dismissed, the head it was made for, the asks of the last Send Back with the head they were posted at, the PR's size, and the dimension defaults |
| `set_triage` | `head`, `summary`, `dimensions` (`[{id, name, question, score, headline, details}]`), `value` and `safety` (`[{id?, title, details, sources}]`), `asks` (`[{id?, text, why?}]`), `recommendation` (`{path, reason}`), `suggestions` (`[{target, why}]`: one for each hand-edited target whose value differs, decision 11), `previousAsks` (`[{ask, status, why, sources}]`, step 5), `dryRun` | The check: refused items with reasons, unsourced items, differing values with no reason, limits. With `dryRun` nothing is stored |
| `triage_guide` | | crb's default analysis instructions (below). Like `chapters_guide`, it is the one answer that is instructions, not data |
| `prepare_guide` | | crb's default preparation instructions: split into chapters (`chapters_guide`), then define the PR's terms in the glossary |

**Source kinds** (`sources[]`), each checked at write against the analyzed
head:

- `{artifact: path, side?: "base"|"head"}`: a review artifact attached at
  that commit.
- `{file: path, lines?: [from, to]}`: a path in the PR's diff or head tree,
  with lines inside the file.
- `{check: name}`: a CI check on the head.
- `{description: quote}`: the quote appears in the PR description
  (whitespace-normalised).
- `{comment: id}`: a comment on the PR.
- `{link: url}`: an http(s) URL that appears in the description or a
  comment.

### The default triage guide (outline; written in step 2)

- **Summary:** two or three sentences that expand on the title. No
  details, no file list.
- **The five dimensions:** with the talk's questions and its "let it loose"
  and "keep it on a leash" examples. Scores run 1 (loose) to 5 (leash), and
  each has a one-line headline.
- **Evidence:** prefer review artifacts, especially before/after pairs,
  then tests (name the file and lines that prove the claim), then CI checks,
  then the description. Pick the most compelling few, not everything.
  Never claim evidence without a source.
- **Asks:** what would make this review easier or this PR safer. Examples:
  a before/after artifact, metrics, a test for an uncovered case, a flag or
  rollout plan, monitoring. Each ask is one concrete request, at most 10.
- **The recommendation:**
  - **Send Back** when value or safety evidence is missing for a PR with a
    high blast radius.
  - **Quick Review** when every score is 2 or less and the PR is small.
  - **Prepare For Review** otherwise.
  - The reason goes on one line.
- **The reviewer's edits:** read them in `triage`. Keep an item's id when
  you keep the item. Where you still disagree with an edit, say why in one
  line; don't repeat a suggestion the reviewer dismissed unless something
  changed.
- **Call `set_triage` with `dryRun` first,** fix what it refuses, then
  store.

## Model

`src/shared/triage.ts`:

```ts
type Score = 1 | 2 | 3 | 4 | 5;
type Source =
  | { artifact: string; side?: "base" | "head" }
  | { file: string; lines?: [number, number] }
  | { check: string }
  | { description: string }
  | { comment: string }
  | { link: string };
interface Dimension { id: string; name: string; question: string; score: Score; headline: string; details: string }
interface Evidence { id: string; title: string; details: string; sources: Source[] }
interface Ask { id: string; text: string; why?: string }
type Path = "send-back" | "prepare" | "quick";
interface Analysis {
  head: string; patchset?: number; // only when the head already is one (call 14)
  summary: string; dimensions: Dimension[];
  value: Evidence[]; safety: Evidence[]; asks: Ask[];
  recommendation: { path: Path; reason: string };
  suggestions?: { target: string; why: string }[]; // decision 11
  previousAsks?: { ask: string; status: "answered" | "partly" | "open"; why: string; sources: Source[] }[];
  by: { agent: string }; at: string;
}
```

Dimension ids come from the agent, unique within the analysis. crb gives
new evidence items and asks their ids; the agent passes an earlier id to
keep an item. Edits and suggestions name their target by these ids.

## Storage

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/triage
```

Its own ref, with chapters' reasons: it is personal and never pushed or
fetched, so it sits on sync's allow-list for neither. It follows GitDB 3,
5 and 16 and the commit format of the other per-reviewer refs. It is written
only by this server. Events:

| Event | By | Fields |
|---|---|---|
| `triage-set` | ai | the whole `Analysis`. Replaces the analysis for that head |
| `triage-edit` | human | `head` (where it was made), `target` (`summary`, `dimension:<id>`, `value:<id>`, `safety:<id>`, `ask:<id>`), and the change: `score`, a text field's new value, `removed`, or a new ask |
| `triage-suggestion` | human | `target`, the analysis it came from (`at`), and `accepted` or `dismissed` |
| `triage-path` | human | `head`, `path`, and for a post: the asks' final text, the GitHub review id and the turn hand-off |

- The fold keeps the latest analysis per head. On top of it, it applies the
  newest edit per target from any head (decision 11), unless an accepted
  suggestion came after it, and lists the analysis's differing values as
  open suggestions unless one was dismissed with that value.
- The page shows the newest head's analysis, or the latest older one with
  the "older push" chip.
- Size: an analysis at the limits is about 25 KB, and a typical one about
  4 KB. Measure it in step 2, as GitDB requires.

## Server and page

- **Server:**
  - `src/server/triage/` (store, fold, source checks).
  - The MCP tools in `src/server/mcp/server.ts`.
  - `GET /api/r/<id>/triage` and `POST /api/r/<id>/triage/edit`,
    `/triage/analyze` (queues the request) and `/triage/path`.
  - The automatic queue in `src/server/triage/auto.ts`, driven by its own
    attention-set poll while the setting is on (call 15). It runs one at a
    time and skips the reviewer's own PRs. Its agent ends once
    `set_triage` stores or the turn ends, unless a page of that review is
    open (decision 12).
  - The setting in `config.json`, under `overview`: `auto`,
    `analysisPrompt` and `prepPrompt`.
- **Page:**
  - `src/web/triage/` (the Overview).
  - `src/web/overview/` becomes Details: rename the route and keep the
    component.
  - The tab bar in `src/web/App.tsx`.
  - The routes in `src/web/router.tsx`, with links that today point at
    `/r/<id>?thread=` moved to `/r/<id>/details?thread=`.
  - Home's slot in `src/web/home/PrRow.tsx`.
  - The settings section in `src/web/settings/`.
- **Agent status:** polled with a `triageRev` beside `chaptersRev`, so the
  page re-reads when the agent stores.

## Approaches

1. **How the agent hands the analysis to crb.**
   - **A. One structured tool, `set_triage` (picked):** crb understands the
     parts, so it can check sources, let each value be edited, highlight
     the button and turn asks into a checklist. Markdown inside the details
     keeps each skill's voice. The owner widened it: the skill chooses the
     dimensions.
   - **B. Free Markdown that crb only displays:** any flavor fits, but crb
     can't edit a score, check a source, highlight a button or post the
     asks. It fails principle 1 and most of the page.
2. **How the analysis runs.**
   - **A. crb's existing agent runner (picked),** as a turn in the review
     conversation. It works with any agent the reviewer set up, keeps the
     runner's checkout, permission policy and skill list, and leaves room
     for follow-up questions. The owner: no one-shot mode; the agent stays
     ready.
   - **B. A headless call such as `claude -p`:** simpler to start, but it
     ties crb to one agent and skips the runner's safeguards.

## Steps

One PR each, behind no flag. Each step works on its own.

1. **Overview and Details.** The tabs and addresses, the new Overview with
   the header, status row, size and Quick Review, and the landing rule.
   Details is today's page, moved. No AI.
2. **The analysis.** The store, the MCP tools, `triage_guide`, the Analyze
   panel, the sections with editing and suggestions (decision 11), the
   analysis prompt setting, and the loading and error states.
3. **Send Back, Prepare For Review and Snooze.** The Ask the author box
   (bubbles, Write and Preview, the comment box), posting, the return to
   Home, `prepare_guide`, the preparation prompt setting, and the path
   rule. Its
   Prepare half needs CAR-537 (the chapters on Files changed) merged to show
   anything.
4. **Home and automatic analysis.** The row slot, the toggle and the queue.
5. **After a push.** `previousAsks`, "Since you sent it back", and score
   changes.

## Tests

- **Unit tests:**
  - every source kind, resolved and refused
  - the limits
  - the fold, with edits, newer heads and the path
  - edits carried to a new analysis: same value, a suggestion, accepted,
    dismissed (and not repeated with the same value), removed items, kept
    ids across a push; `set_triage` refusing a differing value with no
    reason
  - that a stored analysis changes no line's state (principle 2)
  - the landing rule
  - the queue: one at a time, the reviewer's own PRs skipped, never
    started for `--viewer` or as-of reviews, its agent ended after storing
    when no page is open and kept when one is
- **E2E** (the fake agent calls `set_triage`; desktop and phone):
  - analyze, then read the page
  - each loading state held and released with `expectLoadingThen`
  - edit a score and an ask, then reload
  - edit a score, analyze again with a different score: the edit stays,
    the suggestion shows its reason; Accept and Dismiss
  - Send Back posts one Request changes review with the edited asks,
    escaped (a body with `<script>` and `@mention` text proves it)
  - Send Back with no asks is off; Prepare with no asks posts nothing and
    sends the preparation prompt
  - Send Back and Snooze return to Home (the toast, the row's new section)
  - an ask added in the comment box, edited in place and removed, kept
    across a reload; Preview shows the body that posts
  - Analyze with no agent queues the request and opens the setup modal; a
    joined agent gets it from `next`
  - Quick Review lands on Files changed, and does so again on reopen
  - Home's slot through its states
- **Input sanitization:**
  - agent text renders through the existing Markdown pipeline (no raw HTML)
  - links pass `safeHref`
  - posted asks pass `escapeTags`
  - each has a test that fails without it

## Docs and gallery

- `docs/product-rules.md`: a "Triage is the reviewer's" section (the
  invariant, sources, what posts).
- `docs/review-data-storage.md`: the `triage` ref.
- `docs/faq.md`: "Why didn't my PRs get analyzed?" (the setting).
- A gallery case: a PR with before/after artifacts and a test, to show
  sourced evidence.

## Left to the builder

- The exact icons for the three paths and the "no source" flag.
- The default guides' wording, within the outline above.
- How the queue shows on Home when many PRs wait.
- Event and field names, within the model.
