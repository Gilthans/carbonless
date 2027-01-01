# Triage Overview: decide how much attention a PR needs (CAR-604)

Status: approved 2026-12-21. Storage rewritten 2026-12-21 after a review of it. Mockups:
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

### Added 2026-12-21, after the storage review

22. **After Quick Review or Prepare, a new push still opens Files
    changed** ("I agree: Files Changed"). The Overview is one tab away and
    shows the new push's analysis.
23. **Reset to preset restores the preset's triage, or clears it:** "If the
    preset has a triage - reset to preset should restore the triage to what
    it was. Otherwise it should clear it." Agent conversations should be
    reset too, later: CAR-614.

### Added 2026-12-30, while trying step 1

24. **A PR with no triage says so, large, with a Triage button:** "If a
    triage hasn't been done yet, the overview screen should have a large
    "PR not yet triaged" with a "Triage" button that opens a triage request
    (similar to unlisted changes in the chapters feature)." It works as the
    chapters' "Place them": it fills the review conversation's box with the
    request, and the reviewer sends it. This replaces decision 15's
    "Analyze with your agent" button, which queued the request at once, and
    the panel in mockup 2. Built in step 1, where the agent answers in the
    conversation; from step 2 its answer fills the page.
25. **The agent must know the triage tools are there:** "I sent the triage
    prompt but the spawned agent didn't perform the triaging. The MCP is not
    visible enough." In step 1 there was no tool to call: the agent triaged
    in its reply. Step 2 adds the tools and tells the agent of them wherever
    it is told of the chapters' ("The agent (MCP)", "What agents are told").
26. **Steps 2 to 5 are built together,** and the owner reviews the result:
    "Please do all the implementation steps in one go, and let me review the
    final result."
27. **High scores come with ways to lower them.** The guide tells the agent
    to "suggest actions that lower the risk of high risk dimensions, with a
    list of possible controls for each".
28. **An ask can name the dimension it would lower,** "but not necessarily
    (it can be something else)".
29. **The ? popup gives a short example of a 1, a 3 and a 5,** not the full
    rules: "a short explanation/example for a 1, 3 and 5 would be nice".
    Reading a gauge the author put in the description is deferred.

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
   it from `next`, and a spawned agent takes it as its next turn. A
   `triage-requested` event records the request and whether the setting
   sent it (Storage). An automatic request's question is still written as
   the reviewer's (`human`): it is their prompt, sent by their setting, and
   the `auto` on `triage-requested` is what marks it. The turn is visible and can be
   stopped, and follow-up questions ("why a 4 on blast radius?") go to the
   same conversation. The Overview's **Ask** icon opens that conversation.
4. **Landing:** `/r/<id>` opens the Overview until the reviewer picks Quick
   Review or Prepare For Review on this PR. From then on it opens Files
   changed, after a new push too (decision 22). Send Back and Snooze return
   to Home (decision 20). Opened again after a Send Back, the review shows
   the Overview, with a "Sent back" line. Once the author pushes, it shows
   the analysis of the new push (step 5). Each tab gets its own address, so its link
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
    pushed or fetched. "Storage" below gives every field.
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
    shown only when that head already is one. So the triage of an open PR
    follows the PR's head, whatever patch set the review is on; Files
    changed stays where the reviewer is.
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
    moves to Files changed. With asks or none, it prepares the head the
    Overview shows and starts that head's patch set first. Where the review
    can't be on that head (it is an earlier patch set's again, read-only, or
    the start failed), the agent isn't asked and the page says why; a Comment
    already posted stands.
20. **What posts:** one review, its body the asks as a numbered list, in
    the reviewer's words. Preview shows exactly that. Send Back hands the
    turn to the author and Prepare keeps it, as the verdict card's Next line
    would by default; the verdict card stays the place for another choice.
21. **The agent's reason for an ask** shows under its bubble, in teal with
    the sparkle, and is never posted.
22. **Edits to the asks are saved when committed** (`triage-edit`: a blur,
    Enter, a remove), never per keystroke, so a reload keeps them. The ref
    isn't pushed, so another machine doesn't see them.
23. **Snooze is Home's snooze:** the same choices (Tomorrow, In 3 days,
    Next Monday, Pick a date, Wake on new activity), the same row
    annotation, then back to Home. The agent never recommends it.
24. **With no agent, Triage opens the setup modal over the conversation**
    (decision 24). The request waits in the box; once sent, it waits for
    whichever agent joins. Home's Analyze, which has no box, queues it.
25. **Analyze again fills the conversation's box too,** as Triage does
    (decision 24): the reviewer sends it.
26. **An agent Home started for several PRs at once** ("Analyze the N
    waiting") ends once its analysis is stored, as an automatic run's does
    (decision 12): otherwise N agents would wait half an hour each. One
    started for a single PR stays ready (decision 3).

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
just as it drops chapters events; the triage fold drops every other event;
and a triage event is never activity. A test proves that a stored analysis,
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
   popup with the dimension's name, its question, the scale ("1 let it
   loose · 5 keep it on a leash") and, when the analysis gives them, a
   one-line example of a 1, a 3 and a 5, each with its colour, decisions 21
   and 29. Clicking a tile opens its details
   (Markdown) under its row, full width, with the question and the pencil.
   The score is set by hand in the opened details (1 to 5). A score
   changed by hand shows a person icon on the tile, and its tooltip gives
   the agent's original score. A tile with an open suggestion carries a
   teal dot.
6. **Valuable / Safe:** two columns on desktop, stacked on a phone. Each
   item has a one-line title, details behind an expand, and its sources as
   chips. An image artifact shows a thumbnail, and its chip opens the
   artifact in Files changed. A file source opens its lines there (both in
   the full diff, which the agent read, never in what changed since an
   earlier patch set, where the lines may be no change), a check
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
     shows under it (call 21), after a chip with the dimension it would
     lower and that dimension's score, when it names one (decision 28).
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

**PR not yet triaged**, large, over a **✦ Triage** button (decision 24).
Triage opens the review conversation with the request in its box; the
reviewer sends it, and it is then the agent's next question (call 3). With
no agent connected, the existing setup modal (CAR-141) opens over the
conversation. Once sent, until an agent picks it up, the analysis line
reads "Waiting for your agent" with a spinner.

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
  conversation and moves to Files changed, on the patch set of the head the
  Overview showed, started with asks or none. The chapters strip shows its
  spinner there while the split is on its way (CAR-34's "While the agent
  works").
- **Quick Review** records the path and moves to Files changed, on the patch
  set the reviewer is on.
- **Snooze** opens Home's snooze choices over the button. A choice snoozes
  the PR as a Home row's snooze does, then returns to Home.

The body is the reviewer's text, escaped as every posted comment is
(`escapeTags`). Its links to code go as a suggested comment's do
(`commentForGithub`): a link to `path:line` is GitHub's permanent link on the
head it posts on when the PR has that file there, else its words and
`path:line` as plain text; what is in code stays as typed. Preview asks crb
which files those are (`GET triage/files`) and shows the same body. A post
that fails keeps the reviewer on the Overview with the error and the box unchanged.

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
  waiting on them. Without an agent it is off, and says so. On, the row under
  it counts what waits (a spinner, never 0), then offers **Analyze the N
  waiting**, which goes once pressed.
- **Triage prompt:** a text box, with **Reset to default** (it asks
  "Reset?" first, then offers Undo for a few seconds, as One-tap questions
  does). The default
  asks the agent to follow `triage_guide`. A prompt that starts with
  `/name` calls the agent's own skill.
- **Preparation prompt:** the same, with `prepare_guide`.

### After a push (step 5, mockup 7)

A new analysis covers the new head. Whenever a Send Back was posted at an
earlier push, the new analysis also reports each ask posted then:
**answered**, **partly** or **open**. A report says why and names its
source, like evidence does. `set_triage` refuses an analysis of a later
head that leaves one out, naming every one it lacks.

The Overview shows a **Since you sent it back** section first, under the
analysis line: each ask as it was posted, whatever the reviewer did with it
since, with a green ✓, yellow ◐ or red ✗, and its sources, and a link to the
review on GitHub. It shows as soon as the head has moved past the Send Back:
until an analysis of a later push is in, each ask has a neutral mark, "Not
checked yet" ("Not checked" once the PR ended on a push none can be of). A
Send Back with no asks has no section.

Each dimension shows its change since the previous push's analysis as ↑ or ↓
with the old score, in the score's own colour, by the values on the page (the
reviewer's where they edited). An equal score, a new dimension and a first
analysis have none. Once the analysis is itself of an older push, its section
and arrows stay as they were, beside the "older push" chip.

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
- **As-of, `--viewer` or earlier reviews:**
  - The Overview shows the header and status row and Quick Review only.
  - In place of the panel, one line: "No analysis for an earlier moment" (as
    of a cutoff, and in an earlier review) or "No analysis for another
    reviewer's view".
  - Landing opens Details.
- **Merged or closed PRs:** the Overview shows the last analysis: of the
  PR's last head when there is one, else the last stored. Its evidence opens
  at the head it was made for, or on GitHub at that commit where Files
  changed has no diff there. Send Back and Prepare For Review are off, since
  the verdict no longer counts.

## The agent (MCP)

| Tool | Input | Answer |
|---|---|---|
| `triage` | | The current analysis of the PR's head (the agent's values with the reviewer's edits applied, each marked by whom, with the items' ids), the reviewer's edits and the suggestions they dismissed, the hand-edited ids, the head and the merge base to analyze, the asks of the last Send Back with the head they were posted at, the PR's size, the head's CI checks (name and state, or why they couldn't be read), and the dimension defaults |
| `set_triage` | `head` and `base` (as `triage` gave them), `summary`, `dimensions` (`[{id, name, question, score, headline, details, examples?}]`), `value` and `safety` (`[{id?, title, details, sources}]`), `asks` (`[{id?, text, why?, dimension?}]`), `recommendation` (`{path, reason}`), `suggestions` (`[{target, field, why}]`: one for each hand-edited field whose value differs, decision 11), `previousAsks` (`[{ask, status, why, sources}]`, step 5), `dryRun` | The check: refused items with reasons, unsourced items, differing values with no reason, limits, and the hand-edited ids it left out. With `dryRun` nothing is stored |
| `triage_guide` | | crb's default analysis instructions (below). Like `chapters_guide`, it is the one answer that is instructions, not data |
| `prepare_guide` | | crb's default preparation instructions: split into chapters (`chapters_guide`), then define the PR's terms in the glossary |

`diff` with `to: "triage"` reads what `triage` gave to analyze: that head
against its own merge base, whatever patch set the review is on.

**Source kinds** (`sources[]`), each checked at write against the analyzed
head:

- `{artifact: path, side?: "base"|"head"}`: a review artifact attached at
  that commit.
- `{file: path, range?: [from, to]}`: a path in the PR's diff or head tree,
  with a line range inside the file. The key is `range`, not `lines`: a
  `lines` key is refused anywhere in an event (no mark, below).
- `{check: name}`: a CI check on the head.
- `{description: quote}`: the quote appears in the PR description
  (whitespace-normalised), as written or as crb's tools show it (without
  hidden HTML, images and zero-width characters).
- `{comment: id}`: a comment on the PR.
- `{link: url}`: an http(s) URL that appears in the description or a
  comment.

**What agents are told** (decision 25): a `TRIAGE_INSTRUCTION`, as the
chapters' `CHAPTERS_INSTRUCTION`, in the attach instructions, a spawned
agent's intro and the review conversation's preamble. It says: when the
reviewer asks to triage the PR, or whether it is ready for review, call
`triage_guide` first and follow it, and store the answer with `set_triage`;
a triage given only in a reply leaves the Overview at "PR not yet triaged".
The tools join every list that names crb's tools (`REVIEW_TOOLS`, the
spawned intro's, the activity line's `CRB_TOOLS`): an agent whose harness
loads tools on demand finds only the ones it is told by name. Tested with
the Triage button's own request, on a real spawned agent as well as the fake
one.

### The default triage guide (outline; written in step 2)

- **Summary:** two or three sentences that expand on the title. No
  details, no file list.
- **The five dimensions:** with the talk's questions and its "let it loose"
  and "keep it on a leash" examples. Scores run 1 (loose) to 5 (leash), and
  each has a one-line headline. The guide has a written rule and a one-line
  example for a 1, a 3 and a 5 of each; the examples go in `examples`.

  | | 1 | 3 | 5 |
  |---|---|---|---|
  | **Blast radius** | Tests, CI or docs only | One feature, for everyone who uses it | A core path for everyone, or data can be lost |
  | **Verifiability** | Tests cover every changed path | The main path is tested, edge cases aren't | Can't be tested before release: timing, production data |
  | **Monitoring** | An existing alert or metric would show it | Only the logs would show it | It fails silently |
  | **Fixability** | A revert or a flag undoes it at once | It needs a new release | Can't be undone: a migration, rewritten data |
  | **Comprehension debt** | Small, and follows a pattern already here | A new helper or flow | Much new logic that nobody has read closely |

  - Score what the diff does, not what the title says.
  - Torn between two scores: the higher one.
  - A headline names the concrete thing: "new migration, no down path", not
    "risky change".
- **Lowering a high score** (decision 27): for every dimension at 4 or 5,
  look for what would lower it, and make it an ask that names the dimension,
  unless the PR already has it. At 3, only when a control is cheap for the
  author (a line in the description, one test). Fit the control to this PR,
  never paste it from the list. The guide lists controls to pick from:
  - **Blast radius:** a feature flag, a gradual or per-tenant rollout, a
    smaller PR, a dry run, limits on what one run may touch.
  - **Verifiability:** a test of the uncovered case, a before/after artifact,
    a staging run with its output, what the author checked by hand, and how.
  - **Monitoring:** a metric or log for the failure, an alert with an owner,
    the dashboard or query that shows it works, what to watch after the
    release.
  - **Fixability:** a down migration, a kill switch, a tested rollback, a
    backup first, the rollback steps in the description, the change split so
    half can be reverted.
  - **Comprehension debt:** why it is built this way in the description, a
    short design note, clearer names, a smaller PR, the author walking one
    reviewer through it.
- **Evidence:** prefer review artifacts, especially before/after pairs,
  then tests (name the file and lines that prove the claim), then CI checks,
  then the description. Pick the most compelling few, not everything.
  Never claim evidence without a source.
- **Asks:** what would make this review easier or this PR safer. Examples:
  a before/after artifact, metrics, a test for an uncovered case, a flag or
  rollout plan, monitoring. Each ask is one concrete request, at most 10.
  It names the dimension it would lower when it lowers one; an ask about
  something else names none.
- **The recommendation:**
  - **Send Back** when value or safety evidence is missing for a PR with a
    high blast radius.
  - **Quick Review** when every score is 2 or less and the PR is small.
  - **Prepare For Review** otherwise.
  - The reason goes on one line.
- **The reviewer's edits:** read them in `triage`. Keep an item's id when
  you keep the item. Where you still disagree with an edit, say why in one
  line. Don't repeat a suggestion the reviewer dismissed unless something
  changed: send the reviewer's value instead, and leave out an item they
  removed, as a different value with no reason is refused.
- **Call `set_triage` with `dryRun` first,** fix what it refuses, then
  store.

## Model

`src/shared/triage.ts`:

```ts
type Score = 1 | 2 | 3 | 4 | 5;
type Source =
  | { artifact: string; side?: "base" | "head" }
  | { file: string; range?: [number, number] }
  | { check: string }
  | { description: string }
  | { comment: string }
  | { link: string };
interface Dimension {
  id: string; name: string; question: string; score: Score; headline: string; details: string;
  examples?: { low: string; mid: string; high: string }; // what a 1, a 3 and a 5 look like (decision 29)
}
interface Evidence { id: string; title: string; details: string; sources: Source[] }
interface Ask { id: string; text: string; why?: string; dimension?: string /* the id of the one it would lower (decision 28) */ }
type Path = "send-back" | "prepare" | "quick";
type Target =
  | { kind: "summary" }
  | { kind: "dimension" | "value" | "safety" | "ask"; id: string };
// What a triage-set stores: no `by` or `at` (the event's own fields say
// who and when; the event's id is the analysis's id).
interface Analysis {
  head: string;
  base: string; // the merge base the diff was read from
  request?: string; // the triage-requested it answers
  summary: string; dimensions: Dimension[];
  value: Evidence[]; safety: Evidence[]; asks: Ask[];
  recommendation: { path: Path; reason: string };
  suggestions?: { target: Target; field: string; why: string }[]; // decision 11
  previousAsks?: { ask: string /* a posted ask's id */; status: "answered" | "partly" | "open"; why: string; sources: Source[] }[];
}
```

The patch set number is read, never stored: the patch set whose head the
analysis's head is, if any (call 14).

Dimension ids come from the agent, unique within the analysis. crb gives
new evidence items and asks their ids; the agent passes an earlier id to
keep an item. Edits and suggestions name their target by these ids
(Storage, "Ids"). A previous ask names the posted ask by its id, checked on
write against the last post's asks.

## Storage

Everything the Overview keeps, and where it lives. This is the text
`docs/review-data-storage.md` gets as its "Triage ref" section, in the
shape of its "Chapters ref". Step 1 writes only `triage-path` (no post).
Step 2 adds the analysis events, and step 3 adds the post.

| State | Where |
|---|---|
| The analyses, the reviewer's edits, their decisions on suggestions, the paths chosen and what was posted | The `triage` ref (below) |
| That an analysis was asked for, and whether the setting asked | `triage-requested` in the `triage` ref |
| The analysis request's text and the agent's turn | The review conversation, in the agent threads ref, as any question |
| Whether a run is waiting, running, failed or finished without an analysis | Never stored: read from the two above (Fold, "Run state") |
| Snooze | Home's inbox ref (`pr-snoozed`), as a Home row's snooze. No triage event |
| The setting and the two prompts | `config.json`, `overview`: `auto`, `autoSince`, `analysisPrompt`, `prepPrompt` |
| The PRs and heads the automatic setting skips, and those it tried | A local note, `$XDG_STATE_HOME/carbonless/triage-auto.json` ("The automatic queue") |
| The automatic queue | Memory only, rebuilt from the poll and the ref after a restart |
| Typing not yet saved in an ask or a text | The page's draft, as other comment boxes keep one |

### The ref

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/triage
```

- **Its own ref.** The analysis is the reviewer's agent's prose about the
  PR. The edits and choices are the reviewer's own. Both are personal, as
  the chapters are, and `progress` is on sync's push list. GitDB 3 splits
  refs by writer unless the data has a different fetch pattern. This data
  is never pushed or fetched, so it gets its own ref, on sync's allow-list
  for neither. One ref holds the `ai` and the `human` events. That is GitDB
  3's writer rule kept: the writer is this server on the reviewer's behalf
  (GitDB 16), as for chapters and agent threads. Events only (GitDB 5), in
  the commit format above (empty tree, slug identities, compare-and-swap),
  written by `src/server/triage/store.ts`.
- **When there is none.** There is no ref before the first write. As of a
  cutoff, as `--viewer`, and in an earlier review (one a Reset replaced),
  there is no triage store. The Overview reads nothing there and writes
  nothing.
- **Compaction** adds `triage` to its event-ref pattern
  (`src/server/review/compact.ts`) and to both lists in "Compaction" and
  "Sync with the remote".
- **Reset to preset** (the owner, 2026-12-21: "If the preset has a triage -
  reset to preset should restore the triage to what it was. Otherwise it
  should clear it"). The new review's `triage` ref is never copied from the
  old review. When the preset has a triage, applying the preset writes it
  (below). Without one, the new review has no triage. A first open of a
  preset case applies it the same way. Agent conversations are still
  copied today; resetting them too is CAR-614.
- **The folds never meet.** The progress, chapters and glossary folds drop
  every triage event before they compare ids. The triage fold drops every
  other event the same way. So an event forged into the wrong ref can't take
  a real one's place by sharing its id. A triage event is never activity
  (`isActivity`).
- **Revision:** the ref's tip (`""` before the first write) rides on the
  polled agent status as `triageRev`, as `chaptersRev` does.

### Events

Each has the base fields (`v`, `id`, `type`, `ts`, `by`, `actor`, optional
`details`, informational only). `head` is the PR head commit the event is
about, checked as every OID is (40 or 64 lowercase hex; never 40 only). An
`ai` event names its `agent` `{name, version, via?, machine?}`, required.

| Type | By | Payload |
|---|---|---|
| `triage-requested` | human or auto | `head`; `thread` and `message`: the review conversation and the question it holds (two lowercase ULIDs). `auto` when the setting sent it, `human` for Analyze, Analyze again and Home's Analyze |
| `triage-set` | ai | `head`; `base` (the merge base the diff was read from); `request` (optional: the `triage-requested` it answers); `summary`, `dimensions`, `value`, `safety`, `asks`, `recommendation`, `suggestions` (optional), `previousAsks` (optional, step 5), as in Model. Who and when are the event's `agent` and `ts`, and the analysis's identity is the event's `id`: the payload has no `by` or `at` |
| `triage-edit` | human | `head` (the review's head when made); `analysis` (the `triage-set` id on screen, `null` with none); `target` `{kind, id?}`; `field`; then exactly one of `value`, `removed: true`, `restored: true`, `cleared: true`, or `added: true` with `value` (below) |
| `triage-suggestion` | human | `analysis` (the `triage-set` id that made it); `target`; `field` (or `presence` for an add-back); `decision` (`accepted` or `dismissed`); `value`: the suggested value decided on (a score, a text, or `true` for an add-back) |
| `triage-path` | human | `head`; `path` (`send-back`, `prepare` or `quick`); `post` (optional, step 3): `{clientId, asks: [{id, text}], next}`, what is about to post (`next`: `author` or `kept`, the turn hand-off) |
| `triage-posted` | human | `clientId` (a path's `post`); then `review` and `url` (the GitHub review's node id and link) once GitHub took it, or `failed` (the reason, one line) once it certainly didn't; `unfinished: true` beside `review` (optional) while the steps after a Prepare's Comment (dismissing the reviewer's own verdict, keeping their turn) aren't all done: a later one for the same `clientId` without it says they are |

**Targets and fields** (`triage-edit` and `triage-suggestion`):

| `kind` | `id` | `field` | `value` | Removable |
|---|---|---|---|---|
| `summary` | none | `text` | text | no |
| `dimension` | the agent's id | `score`, `headline`, `details` | 1 to 5, or text | no |
| `value`, `safety` | crb's id | `title`, `details` | text | yes |
| `ask` | crb's id | `text` | text | yes |

- **`removed` and `restored`** carry no `field`. They hide or bring back an
  evidence item or an ask.
- **`cleared`** puts a field back to the agent's value. It is used for
  undo, when the value before was the agent's.
- **`added`** is a new ask by the reviewer: `target.id` is a new id minted
  by crb, with `field: "text"` and the text as `value`. Hand-added asks
  come after the agent's, in the order they were added.
- The name and question of a dimension, the sources, and the
  recommendation are not editable. The recommendation stays the agent's.

**Ids.** An analysis is its event id. Evidence and ask ids are lowercase
ULIDs minted by crb. The agent passes an earlier id to keep an item; an id
that no earlier analysis of this review holds is refused. Dimension ids are
the agent's: `^[a-z0-9][a-z0-9-]{0,39}$`, unique within the analysis. An
ask's `dimension` is one of the same analysis's ids. `examples` has all three
texts or is absent.

### Write rules

These are enforced on write and on read (`validateForWrite`,
`parseEvent`), except the byte cap, which is the writer's alone.

- **No mark, anywhere.** A `state`, `lines` or `reviewed` key on the event
  or anything inside it is refused on write and drops the event on read.
- **Who:** `triage-set` only by `ai` with its `agent`, `triage-requested`
  only by `human` or `auto`, and the other four only by `human`.
- **Time:** `ts` is an integer from 0 to 2^47 ms, as for chapters.
- **Limits** (`TRIAGE_LIMITS`, `src/shared/triage.ts`, in UTF-16 units). A
  value over a limit is refused on write, naming the limit and what was
  sent, never truncated, and dropped on read:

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
  | A file or artifact path | at most 1,024, by the path rules marks use |
  | A check name | 1 to 200 |
  | A description quote | 1 to 500 |
  | A comment id | 1 to 200 |
  | A link | at most 2,000, `http:` or `https:` only |
  | Line numbers | integers from 1, from ≤ to |
  | Asks from the agent | at most 10 |
  | Asks on the page in all | at most 20 |
  | An ask | 1 to 500 |
  | An ask's `why` | at most 300 |
  | The recommendation's reason | 1 to 140 |
  | Suggestions | at most 40 |
  | A suggestion's `why` | 1 to 300 |
  | Previous asks | at most 20 |
  | A previous ask's `why` | at most 500, with at most 4 sources |
  | A failure reason | at most 300 |

  An edit's `value` has its field's limit.
- **Byte cap:** a writer refuses a triage event over 256 KiB of JSON. An
  analysis at every limit is about 60 KB. A reader has no byte cap.
- **Text** is trimmed and cleaned of control and bidi characters before it
  is measured: `cleanName` for one-line texts (name, question, headline,
  title, an ask, a reason) and `cleanDefinition` for Markdown (summary,
  details).

### Fold

`foldTriage`, `src/server/triage/fold.ts`.

**Order.** Events apply by `(ts, id)`, then by their JSON text where two
different events share both, and the first of each id is kept.

**Analyses.** Every analysis is kept, by head. A head's analysis is its
latest `triage-set`. The page shows the analysis of the review's head, or
else the latest of an older head, with the "older push" chip. `patchset` is
read, never stored: it is the patch set whose head the analysis's head
is, if any (call 14). The "older push" chip also shows when the PR's merge
base differs from the analysis's `base`, the head being the same (a base
that moved, or a retarget; principle 7).

**Edits.** These are applied on top of the analysis shown:

- **A field** takes the newest of the reviewer's edits to that
  `(target, field)` and the accepted suggestions for it, from any head and
  any analysis. A `value` sets the field. `cleared` and an accepted
  suggestion give it back to the agent: it follows every later analysis
  until the next hand edit.
- **An item's presence** takes the newest of `removed`, `restored` and an
  accepted add-back.
- **An item the analysis shown leaves out** stays when the reviewer edited
  or added it. Its other fields come from the analysis its newest edit
  names (`analysis`), with that analysis's sources, which show the "older
  push" mark. Hand-added asks need no analysis. This holds for dimensions
  too, so a renamed id doesn't lose a hand score. `set_triage`'s answer
  lists the hand-edited ids it left out, so the agent can keep them.
- **Same value** is the same score, or the same text after cleaning and
  trimming.

**Suggestions** (decision 11). These are open where the reviewer has a
hand value and the analysis shown has another:

- **With its reason:** the reason is the analysis's `suggestions` entry for
  that `(target, field)`.
- **Dismissed or accepted:** not shown again when a dismissal for that
  `(target, field)` holds the same value, or when the reviewer accepted that
  value from the analysis shown and then edited the field again. A later
  analysis may suggest an accepted value anew, with its reason.
- **Add-back:** a removed item that the analysis includes again is an
  add-back suggestion, unless one for that target was dismissed. A
  dismissed add-back stays dismissed until the reviewer edits the item.
- **No reason:** a differing value with no reason cannot be stored, since
  `set_triage` refuses it.
- **Read with no reason** (a hand-written event): no suggestion shows, and
  the reviewer's value stays.

**Path and landing.** The latest `triage-path` whose post did not fail
sets the landing. Choosing again the path already latest, on the same head,
writes nothing:

- `quick` and `prepare` open Files changed.
- `send-back` opens the Overview, with the "Sent back" line.
- With none, the landing is the Overview.

The head doesn't change the landing. After Quick Review or Prepare,
a new push still opens Files changed (the owner, 2026-12-21: "I agree:
Files Changed"). The Overview is one tab away and shows the new push's
analysis: the triage follows the PR's head, not the review's patch set, and
a path is chosen, and posts, on the head it shows. A path whose post has no
`triage-posted` yet is in doubt: it counts, and "Posting" shows until crb
settles it ("Writing").

**Run state.** It is read, never stored, by one rule for the Overview and
Home. It starts from the newest `triage-requested`, of whatever head. While
its question waits or an agent is on it, it shows after a push too: the agent
reads the PR's head as it starts. Failed or finished without an analysis, it
shows only while its head is still the head.

- **Done:** a `triage-set` after it, for its head or a later one.
- **Waiting for your agent:** its question still waits in the
  conversation and no agent holds the review, or an invited one is away.
- **Running:** the question waits and an agent holds the review.
- **Failed:** the turn that answered it ended with `stop: "error"`, or the
  agent failed since with the question still waiting (it crashed, or ignored
  its wake-ups). The reason shows.
- **Finished without an analysis:** the turn ended any other way with no
  `triage-set` after the request, or the question's conversation is gone:
  nothing will answer it. A request is recorded only once its question is
  stored.

The conversation part is the agent threads fold (`replyTo`, "waits").
A `triage-set` with no request (the agent called `set_triage` on its own)
is an analysis like any other.

### Reading

- **Dropped events.** An event is dropped when:
  - it doesn't parse;
  - it passes a limit;
  - it has the wrong `by`, or is an `ai` one without `agent`;
  - its `head` isn't an OID, or its `ts` is past the ceiling;
  - it carries a mark key;
  - its target is not in the table, or its target and field don't go
    together;
  - it is a `triage-suggestion` whose `analysis` the ref doesn't hold;
  - it is a `triage-posted` whose `clientId` no path holds.
- **What a dropped event can do.** A dropped or missing event never hides
  an item the events before it show. No triage event is read by the
  progress fold, so nothing here can mark a line or raise coverage
  (principle 2).
- **Sources** were checked on write against their analysis's head. They are
  not checked again on read. A source of an older head opens at that head:
  a file source opens Files changed at that patch set when the head is one,
  else the current diff with the "older push" mark (once the PR is over, that
  head all the same).
- **Agent text** goes through the existing Markdown pipeline, links through
  `safeHref`. An agent identity read from the ref is cleaned as a join
  stores it.

### Writing

`ReviewTriage`, `src/server/triage/review.ts`, one per session. The MCP
tools and the page's routes call it.

- **One write at a time.** There is one write at a time per store, each
  built on the tip it lands on (`RefStore.appendBuilt`), with events
  stamped after the tip's. Every check runs inside the build, so an edit
  that lands during a `set_triage` is seen: its "differs without a reason"
  check is against the tip.
- **Only on the triage's head,** the PR's (call 14). Every write names the
  `head` its caller read, and an analysis its merge base too, which can move
  alone. Any other is refused, naming what they are now. A session pinned to
  another head (`--head`) reads and never writes.
- **`set_triage`** checks every source against `head` and refuses:
  - a source that doesn't resolve;
  - a passed limit;
  - an unknown id;
  - on a head after a Send Back, one of its asks with no `previousAsks`
    entry (one refusal names them all, by the text they were posted with);
  - a value that differs from a hand edit with no `suggestions` entry;
  - an analysis equal to the head's current one ("Nothing to change"),
    unless a request is out for that head: then it is stored, so an Analyze
    again that finds nothing new ends as done, not "finished without an
    analysis".

  `dryRun` stores nothing. The tool takes a strict object: an unknown key
  is refused. It never starts a patch set (call 14).
- **An edit** is saved when it is committed: a blur, Enter, a score's
  click, a remove or an undo. It is never saved per keystroke. Until then
  the typing is the page's draft. Each saved edit is one commit. A reload
  on this server keeps it; the ref is never pushed, so another machine
  doesn't see it.
- **A post** (step 3) is written in this order:
  1. The `triage-path` with its `post` (a new `clientId`, `tri.<ulid>`).
  2. The review is posted through `src/server/verdict.ts` with that
     `clientId` and its body marker.
  3. `triage-posted` with GitHub's answer.

  If crb stops between 2 and 3, or GitHub's answer is lost, the next read of
  the triage finds the post in doubt. It asks GitHub for the reviewer's
  reviews on the PR and writes `triage-posted` from the one carrying the
  marker, or `failed` once there is none and it can no longer land (90
  seconds). It only looks: the steps after a Prepare's Comment are left as
  `unfinished` for the reviewer's next Prepare press on that head, whatever
  its asks are. A refusal writes `failed` at
  once: the reviewer stays on the Overview with the error and the box
  unchanged, and the landing is as before. The same asks pressed again are
  answered with their review only while it stands on GitHub: dismissed, or
  followed by another verdict of the reviewer's, it is posted anew.
- **Snooze** writes Home's `pr-snoozed` only.
- **A preset's triage** (the owner, 2026-12-21). A preset patch set may hold
  `triage`: `{agent, analysis, edits?, path?}`. `analysis` is `set_triage`'s
  input without `head` and `dryRun`, and `agent` is the name it shows.
  `edits` are `triage-edit` payloads without `head` and `analysis` (crb
  knows both), and `path` is a path with no post. A `send-back` with no post
  counts as sent: with the asks the page showed at that point in the events'
  order, and no link to GitHub. Evidence and asks go by
  names the preset gives; applying mints their ids, a name the same item on
  every patch set. A later patch set's triage that names an item of a
  dropped one is dropped with it. Applying the preset writes them as that patch set's events
  once it starts: a `triage-set` by `ai` with `agent: {name, version:
  "preset"}`, then the edits and the path by `human`. Every event is tagged
  `details.preset`, as the preset's marks are. The sources are checked as
  `set_triage` checks them. When one fails, that patch set's triage is
  dropped whole and named in the preset banner, as a mark that didn't
  apply is. `crb-preset.json` stays version 1: `triage` is optional, and
  `PRESET_LIMITS.fileBytes` grows from 64 KiB to 256 KiB.

### The automatic queue

This is decision 2's setting.

- **The note.** `$XDG_STATE_HOME/carbonless/triage-auto.json`: `{since,
  viewer, repos, skipped, tried}`, the last two `<pr key>@<head>`. Every
  change reads it again under a lock, so servers that share the state dir
  don't undo each other's.
- **What it skips.** When the setting turns on, crb writes a new note, then
  `auto` and `autoSince`, and reads Home. The PRs waiting on the reviewer then
  (snoozed ones too) are the backlog, `skipped`, which "Analyze the N waiting"
  offers (call 16). It is noted per repo, at the repo's first whole read
  (`repos`): nothing of a repo is queued before. So a repo GitHub couldn't
  tell of then, or one added to Home later, brings its own backlog. An entry
  goes once its PR is over, not when it stops waiting: a PR reviewed and asked
  for again with no push isn't new.
- **What it queues.** Every poll queues a PR when all of these hold:
  - it waits on the reviewer, and isn't snoozed;
  - the reviewer isn't its author;
  - its `<pr key>@<head>` is neither `skipped` nor `tried`;
  - its review's `triage` holds no `triage-requested`, by the setting or a
    person, and no analysis for that head. A triage that can't be read counts
    as one that does.
- **One automatic try per head.** As its turn comes, a run checks that the
  setting is on and the PR still waits, then writes the head to `tried`, and
  only then opens anything; the head GitHub has by then, if another, is written
  before the question is sent. So an open that failed, a crash, a restart or
  another server never leads to a second try. Home shows the error, and Analyze
  retries by hand. An entry goes once its PR is over. The backlog's heads move
  to `tried` when the reviewer has them analyzed.
- **One login.** What waits is worked out for the login gh has now, the same
  for every repo; should it change during the reads, nothing is told. A PR
  queued for one login never runs for another.
- **A note that is gone, doesn't read, or is of another turning on or GitHub
  login** is a fresh start: what waits then is the backlog. The log says when
  one didn't read.
- **A read that failed, or is partial,** says nothing of what it doesn't hold:
  nothing is pruned or taken to have stopped waiting. The settings show why.
- **Turned off,** the note and the setting's queued PRs go; what a person
  queued stays, and the run under way ends by itself. One that hasn't asked
  yet doesn't.
- **Without an agent** it can't be turned on. An agent removed while it is on
  pauses it: nothing is read or queued.
- **In the queue** the setting's PRs are behind every one a person asked for.
- **A PR with no review yet:** the run starts one (its `meta` and lookup,
  never a patch set) before it asks. Opening one, there or already, doesn't
  count as the reviewer's look at the head: their "N new commits" toast still
  shows when they come.
- **After a restart,** the queue is rebuilt from the next poll by the same
  rules. That poll comes 5 minutes after the start, not at once.

### Home's read

Home already lists every meta ref and the viewer's progress refs with one
`for-each-ref` (`src/server/home/started.ts`). It adds
`refs/crb/reviews/*/reviewers/<slug>/triage` to that call. A row's slot
reads its review's triage fold, kept in a memo by tip (GitDB 17). The fold
gives:

- the recommendation;
- the highest score, with the reviewer's edits;
- the analyzed head against the PR's head;
- the run state.

The slots are read for every open or ended PR Home knows that the reviewer
didn't write, not only for the rows on screen: one `for-each-ref` a clone,
and a fold only where a triage's tip moved. The queued state comes from the
queue in memory. A triage ref doesn't make a review "started": that is still the
progress ref.

### Size

Measured 2026-12-21 with a script, before any code (GitDB 22). It used git
2.53 on this machine, with text drawn at random from a 5,000-word list (a
pessimistic packing case) and 70% of each analysis's texts repeated from
the one before. The scenario: 20 pushes, each analyzed twice (one
automatic, one Analyze again), 60 ask edits, 10 dismissals and 3 Send
Backs: 153 commits.

| Measure | Typical analysis (~7.6 KB) | Every limit (~60 KB) |
|---|---|---|
| Raw objects the ref reaches | 378 KiB | 2.4 MiB |
| Packed (`git gc`) | 58–91 KiB | 86–368 KiB |

A usual review (two pushes, one analysis each, a few edits) comes to
about 20 KB raw, worked out from the same numbers, not measured. None of it is pushed, and everyday git never sees it (GitDB 14).
It is compacted with the review's other event refs once the PR is over.

Step 2 adds `src/server/triage/size.test.ts`, as chapters has, through the
real store: the typical scenario under 512 KiB raw and 160 KiB packed.

## Server and page

- **Server:**
  - `src/server/triage/` (store, fold, source checks).
  - The MCP tools in `src/server/mcp/server.ts`.
  - `src/server/triage/review.ts` (`ReviewTriage`, every write, Storage
    "Writing").
  - `GET /api/r/<id>/triage` and `POST /api/r/<id>/triage/edit`,
    `/triage/suggestion`, `/triage/analyze` (queues the request) and
    `/triage/path`.
  - The automatic queue in `src/server/triage/auto.ts`, driven by its own
    attention-set poll while the setting is on (call 15). It runs one at a
    time and skips the reviewer's own PRs. Its agent ends once
    `set_triage` stores or the turn ends, unless a page of that review is
    open (decision 12).
  - The setting in `config.json`, under `overview`: `auto`, `autoSince`,
    `analysisPrompt` and `prepPrompt`; the skipped backlog in the local
    note `triage-auto.json` (Storage, "The automatic queue"). A prompt is
    at most 8,000 characters.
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
   the header, status row, size, "PR not yet triaged" and Quick Review, and
   the landing rule.
   Details is today's page, moved. No AI.
2. **The analysis.** The store, the MCP tools, `triage_guide`, the Triage
   panel, the sections with editing and suggestions (decision 11), the
   analysis prompt setting, and the loading and error states. A preset's
   triage (Storage, "Writing").
3. **Send Back, Prepare For Review and Snooze.** The Ask the author box
   (bubbles, Write and Preview, the comment box), posting (`post` and
   `triage-posted`, recovered when in doubt), the return to Home, `prepare_guide`, the preparation prompt setting, and the path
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
  - storage: every event round-trips; each write rule refused on write and
    dropped on read (wrong `by`, mark keys, limits, a bad head, a bad
    target or field, the `ts` ceiling); any read order folds the same;
    triage events dropped by the progress, chapters and glossary folds and
    never activity, and other events dropped by the triage fold
  - edits per `(target, field)`: a headline edit after a score edit keeps
    both; `cleared` and Accept give the field back to the agent in later
    analyses; `removed`, `restored` and an add-back; an edited item, a
    dimension included, that a new analysis leaves out keeps its other
    fields from the analysis its edit names
  - a dismissed value not suggested again; a different value suggested
  - the landing: Quick then a new push opens Files changed; a failed post's
    path doesn't count; a post in doubt settled from GitHub's marker
  - the run state from `triage-requested`, the turn and `triage-set`
  - the automatic queue: the skipped backlog, one try per head across a
    restart, no retry after a failure
  - Reset to preset: with a triage in the preset it is restored, without
    one the new review has none; a preset triage whose source fails is
    dropped whole and named
  - the size test (Storage, "Size")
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
  - Triage with no agent fills the conversation's box and opens the setup
    modal, sending nothing; once sent, a joined agent gets it from `next`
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
- `docs/review-data-storage.md`: the "Triage ref" section (Storage, as
  written here), the ref in the layout, and `triage` in "Compaction" and
  "Sync with the remote"'s lists. Step 1 writes the parts step 1 builds;
  each later step adds its events.
- `docs/faq.md`: "Why didn't my PRs get analyzed?" (the setting).
- A gallery case (`triage-overview`, a preset): before and after pictures
  in the description, a test and a quote, to show sourced evidence. A preset
  can't bring artifacts, checks or comments, which are GitHub's.

## Left to the builder

- The exact icons for the three paths and the "no source" flag.
- The default guides' wording, within the outline above.
- How the queue shows on Home when many PRs wait.
