# Review chapters: read a PR in the order that makes sense (CAR-34)

> "This is amazing - it would've been infinitely better. […] Working in this order would've been a godsend." (owner, 2026-12-09, on a prototype that cut a 10,880-line change they had just reviewed into chapters)

Approved by the owner, 2026-12-14: "The design looks good - as do the calls. Let's go ahead and implement". Mockups: `2026-12-14-review-chapters-mockups.html`, sections 1 to 9 (round two; "the right direction", owner, 2026-12-14). Checked against master `6e6a9e25`. Tickets: CAR-34 (the agent makes the chapters), CAR-35 (the reviewer edits them), CAR-36 (every line in exactly one), CAR-37 (the name), CAR-508 (reorder inside a chapter), CAR-509 (the guidelines).

## The owner's decisions

- **The order** (2026-12-09): "I immediately looked for the code that does the actual [work] to review first, to verify the behavior, input and output; and then I started working my way out."
- **Subchapters, not a second term** (2026-12-09): "instead of introducing another term, we should add support for subchapters, so some chapters would be parents to other chapters."
- **Housekeeping comes last** (2026-12-09): "Looking at the titles, I know I can skim these and wave them through, and then focus on the important bits." And it is relative: "Housekeeping should be a relative term."
- **The split is the reviewer's agent's** (2026-12-09): the author's own split "was a useful datapoint […] but I'm more interested in the split created by an agent I trust to know how I like to review."
- **Tests** (2026-12-09): "Telling me how much of it is test code is also useful, because I usually review tests last." A test helper goes with the test it sets up (2026-12-10).
- **Texts are short** (2026-12-09): the overview is "only useful if it's concise."
- **Terms go to the Glossary** (2026-12-09): "Including the terms mentioned in the overview in the review's Glossary would've helped a lot."
- **Guidelines with opinions** (2026-12-09): "It should be opinionated, so that others can fork off of it for their own preferences." crb serves the text (2026-12-10): "an MCP endpoint […] that returns the skill text […] That allows a user to create his own logic if they want, while still creating a default baseline."
- **Pages** (2026-12-09): subchapters are sections of their chapter's page; with no subchapters "each chapter should have its own page and be navigable."
- **The strip is not sticky** (2026-12-09): "it takes a lot of space, but we should have some reminder on the screen of what chapter we're in, that we can click on to go see the chapters again."
- **Every file is a row** (2026-12-09): "each file should be represented I think. Let's defer this design decision and keep each file separate for now."
- **No tick on a chapter** (2026-12-09): "It's inviting a misclick more than offering something legitimate."
- **A gallery case with chapters, later** (2026-12-14, on this document): "I do want a gallery case with chapters, but it's ok to defer this for now."

## Calls made here, approved with the design

What a split is:

1. **A chapter holds lines.** A line that a push leaves alone keeps its chapter ("Approaches").
2. **Housekeeping is a name, the closed view is a view.** A PR that is mostly one mechanical edit gets that edit as an ordinary chapter that uses the closed view ("Housekeeping and the closed view").
3. **After a push nothing is guessed.** A new line joins a chapter by itself only when it sits between two lines of that chapter that the push left alone: the one rule that was never wrong when measured. It never joins a chapter in the closed view, whose line says what was checked. The rest waits in Unplaced until the reviewer asks for it to be placed ("After a push").
4. **A split is the reviewer's alone:** a private ref, never pushed ("Storage").

How it is made:

5. **Only when the reviewer asks, in the review conversation.** A button fills the conversation's box and the reviewer sends it, as a one-tap question does ("Asking the agent").
6. **crb serves the guidelines with a tool, and calls them the guide.** In crb a skill is one of the agent's own, and a written rule says crb stores none. The guide is crb's instructions for its own tools, as the glossary's are. The reviewer's own guide is a file in crb's config folder ("The guide").
7. **The agent says which files are tests**, and writes the flow as steps that each name a chapter.
8. **The split is stored as it grows.** The agent stores its first draft as soon as it has one and places the rest after. The reviewer can start on chapter 1 while later lines are still in Unplaced, and a turn that is cut short keeps what it stored. A large split took up to 46 minutes, and an agent's answer is cut after 30 today: a turn that works on chapters is cut only after 30 minutes without a call to crb ("Asking the agent").
9. **"Split again" replaces the split**, the reviewer's corrections with it. The ask says how many will be lost.
10. **Asking for a split starts the patch set**, as a first mark does ("The agent (MCP)").

Where it shows:

11. **All stays the page Files changed opens on,** and gains only the chapter chips. A link to a line that the page you are on doesn't show opens All ("Addresses and links").
12. **A chapter's page opens on its first unread file.** A closed-view chapter opens none.
13. **With no split, Files changed shows nothing new, and Overview has the button whether or not an agent is connected.** This changes the mockup: section 6 draws a one-button strip, and nothing with no agent. Both depend on the agent's status, which arrives after the page, so a row would appear or go late and move what is under it. The strip would also sit on every PR, however small.
14. **One chapter is shown like any other.** This changes the mockup too: section 4 says no strip and no chip. Without them Unplaced has nowhere to show, and All would have to carry the chapter's card.
15. **On a phone the chip shows the number only.**
16. **A check's link shows a name, not a path** (`foldBook`, as drawn). The texts get one new form for it, a Markdown link to `path:line` ("Server and page").
17. **A code reference in a text written before a push** opens its file and says the line is from another commit, as a thread's link does. It never opens a wrong line.

How it ships:

18. **In steps, behind a switch in Settings** (per browser, off by default). Two steps leave a gap against principles 1 and 9 until a later step closes it. The agent's tools are there either way ("Steps").

## Why

Files changed lists a PR's files by folder. On a large PR the reviewer first has to find the code that does the work, then read outwards from it, and keep in their head how the parts fit. An agent that has read the whole change can do that sorting, and say in two sentences what each part is for.

Measured on four changes (262 to 10,880 changed lines; CAR-509): an agent with no guidelines follows the author's order, and 20% to 41% of the lines come before the code that does the work. With the guidelines, chapter 1 is that code, tests follow the code they test, and what needs no thought comes last. Every run placed every changed line without help.

The reviewer still reads every line. A chapter never marks anything.

## Words

- **Split:** a review's chapters, as an agent proposed them and the reviewer corrected them.
- **Chapter, subchapter:** a title, an intro and the changed lines it holds. A chapter with subchapters holds no lines itself. There is no third level. A chapter's number is its position: 1, 1.1.
- **Cut file:** a file whose changed lines are in more than one chapter. Each chapter shows its own lines of it.
- **All:** Files changed as it is today: every file, by folder.
- **Unplaced:** the changed lines no chapter holds. crb computes it. It is never stored.
- **Kept line:** a changed line that a push left alone, so the line maps carry it to the next patch set.
- **Housekeeping:** the last chapter, for what this PR is not about.
- **Closed view:** a chapter that opens nothing by itself, under a line that says what was checked.
- **Guide:** crb's guidelines for splitting a PR, which an agent reads before it splits. The text CAR-509 tested as a skill.
- **Row:** a changed line, named by file, side and line number. It is the unit line marks use.

## Goals

1. An agent records a split of any PR, and the reviewer reads the PR chapter by chapter, in the split's order.
2. Every changed line is on exactly one chapter's page or on Unplaced, and All shows them all (CAR-36).
3. A split survives a push: a line the push left alone keeps its chapter.
4. The reviewer can correct every part of a split, and the corrections are kept as data (principle 1).
5. Chapters work in the since view (principle 9) and on a phone (principle 5).
6. The split follows the reviewer's preferences: a default guide with opinions, which the reviewer can replace.

## Non-goals

- Sharing a split with other reviewers. The ref is private. Sharing comes later, with glossary sharing.
- A split without an agent.
- A split made by itself when a review opens.
- Reordering files or clusters inside a chapter by hand (CAR-508).
- Grouped rows such as "12 test files" (deferred by the owner).
- A stack of PRs read as one review (CAR-466). Chapters apply to it once it exists.
- Learning the reviewer's preferences from their corrections. The corrections are kept so that this can come later.
- A page in crb to edit the guide. It is a file.
- Moving a text's code references along with a push (call 17).
- A gallery case or a preset that carries a split, for now. The owner wants one (2026-12-14) and deferred it (CAR-541): it needs a preset format that can seed a split. Until then a split is private, so a case shows its chapters only after the viewer's own agent has made them.

## Anti-goals

- A changed line that is on no page.
- A chapter that looks finished while a line in it is unread.
- A split that changes a mark, or changes what All shows or counts.
- A line guessed into a chapter after a push. Taking the nearest line's chapter was wrong for about half the new lines of one test PR.
- Long texts. A text over its length is not finished.
- A strip that takes sticky space, or a row that appears late and pushes the page.
- A tick that marks a whole chapter.

## The invariant, and how it is enforced

**Whatever is stored, All shows every changed line of the comparison, and each of them is on exactly one of: one chapter's page, or Unplaced. A line is unreviewed until the reviewer marks it, on whichever page.**

1. **Lines come from git.** A chapter names rows. The page draws rows of the diff, so a row a chapter names that is not a changed row is dropped, and no line can be invented.
2. **Unplaced is computed:** the comparison's rows minus the rows a chapter validly holds. A missing, corrupt, forged or outdated event can only make Unplaced larger.
3. **One chapter per row.** The latest placement of a row wins. An event that gives one row to two chapters gives it to neither.
4. **Chapters hold no state.** A chapters event can't carry a mark (refused on write, dropped on read), and no chapters tool writes one. Every page counts its progress from the line marks.
5. **All never reads the split** for what it shows or counts. It reads it only to draw the chapter chips. With the switch off, Files changed is today's page.
6. **Bulk marks cover what is on screen** (the existing rule). On a chapter's page, a file's "Mark remaining reviewed" marks that file's lines in that chapter, as the since view marks only what it shows.
7. **A line of a file that the page doesn't show is never just absent:** it is the row "12 lines in 2 ›".
8. **The strip always shows Unplaced when it is not empty**, and a chapter's tick is derived from its lines' marks.

Tests: a property test in the style of `src/shared/layout.property.test.ts` (any stored events, forged ones included: the pages partition the rows, no mark changes, All's progress is unchanged), and e2e tests that write forged events, as `e2e/cluster-layout.spec.ts` does.

## What the reviewer sees

### Overview: "How to read it" (section 5)

- **Where:** a new section on Overview, after "What it does" (the author's description).
- **Its first line** says whose it is and how old: "your agent · PS1 · 2 hours ago". After the reviewer edits a text, that text is theirs and the agent mark (the teal spark) goes from it.
- **What:** the overview (two or three sentences), then the flow, then the chapter list, then a button.
  - **The flow** is the steps in the order they run. Each step carries the number of the chapter that holds it, and opens that chapter.
  - **The chapter list** has a row per chapter: number, title, lines, progress. A row opens its chapter. On a phone the subchapters fold away.
  - **The button** opens the first chapter with something unread: "Start with chapter 1", later "Continue with 3".
- **Controls:** the arrows ask for a new split ("Split again"). The pencil edits the texts.
- **Terms** the texts use show the Glossary's dashed underline.
- **With no split:** one button, "Split into chapters", whenever the review takes the reviewer's writes. It doesn't wait for the agent's status (call 13).

### The strip (section 6)

- **Where:** Files changed, between the patch set graph and the progress bar. It scrolls away with the patch sets. Nothing new sticks.
- **Only with a split, or one being made.** The review's answer says which, so when the page opens the strip's row is laid out with the progress bar, never after it.
- **Items, left to right:** the list button; All with the PR's progress; one item per top-level chapter (number and title, its progress as a line under it); Housekeeping (no number); Unplaced with its line count, in the warning colour, only when it is not empty; the agent's spark, whose menu has "Split again" and "Remove chapters".
- **A finished chapter** shrinks to a tick and its number.
- **Titles** truncate. The chapter you are in shows its whole title.
- **One chapter** is shown like any other (call 14).
- **With no split:** nothing on Files changed (call 13). Once the agent starts on one (its first chapters call after the ask), the strip's row holds a spinner ("Splitting into chapters…"). The strip takes the row when the first draft lands, with the spinner as its last item until the agent is done.

### A chapter's page (sections 1 and 4)

- **A page is one top-level chapter.** Its subchapters are sections of the page, each under its own card. With no subchapters, the page is the card and its files.
- **The card** looks like a file header in the agent's colour: fold control, number, title, added and removed lines, the share that is tests, and the chapter's progress. Under it, the intro. A card folds its section. It has no tick and no cross-off: marks are made on files, clusters and lines, as today.
- **Checks** are the bullets of an intro: places worth a slow read. Each ends in a link to its line, named for what it points at (`foldBook`).
- **A text written on an earlier patch set** says so beside its spark ("PS1").
- **Files** come in the split's reading order, not by folder. One is open at a time, as today. The page opens on its first unread file. A file's header counts its lines in this chapter.
- **A cut file** carries a scissors chip that names its other chapters. In a hunk, the lines that belong elsewhere show as one row ("12 lines in 2 ›") that opens that chapter. A cut file shows as text: the Markdown, table and diagram views are for a file that is whole in the chapter.
- **Tests** carry the flask.
- **The left panel** lists the page's sections and their files in reading order, in place of the folders. Its Threads tab is unchanged.
- **The progress bar** counts the chapter, in the unit picked (lines or files: the bar lost its clusters unit in CAR-532, after the mockups). A cluster with lines in two chapters counts its lines in each, as the part it has there. "Needs eyes" and "Ignore whitespace" work as on All.
- **Finishing a file** opens the next unread file of the chapter. Finishing the last one brings the foot into view, as All brings the verdict, with the same guard against a double click.
- **The foot:** "Next: 2 …" names the next chapter with something unread (Unplaced included), beside "All chapters". When nothing is unread in the whole PR it points to Final Verdict.
- **Everything outside the page counts the whole PR,** as today: Overview's button, the verdict, the patch set cards, Home, the agent's `progress` tool.
- **All** is today's page, with one addition: a file's header and each cluster carry a chip with their chapter's number, which opens that chapter. A cut file's header lists its chapters. (Since CAR-642 the header's chips open no chapter: with Advanced Features on they open "Move to another chapter"; a cluster's chip still opens its chapter.)

### The chip (section 2)

- **Where:** on the sticky progress bar, before the unit picker. The bar is sticky already. The chip adds no height to it.
- **What:** the number and title of the chapter the bar counts, or "All".
- **It opens the chapter list:** All, every chapter with its progress, and the sections of the chapter you are in. A dot marks the section on screen. A popover on desktop, a bottom sheet on a phone.

### Housekeeping and the closed view (sections 7 and 8)

- **Housekeeping is what this PR is not about.** It comes last, has no number and can be absent.
- **The closed view** suits any chapter whose edits follow one pattern, wherever it sits. Its card carries the looped arrows, and its line says what the edit is and how it was checked. Nothing opens by itself: the page opens no file, its sections start folded, and finishing a file doesn't open the next. Each file is a row with its own tick, and opens as usual.
- **A Housekeeping chapter has one subchapter per kind of edit**, each in the closed view.
- **A PR that is mostly one mechanical edit** gets that edit as an ordinary chapter, named for what it is, in the closed view. Only what is left (a lockfile) is Housekeeping. In the test PR for this (#233, a lint rule that un-exports 343 declarations), the first draft of the guide had put 93% of the lines under Housekeeping.
- **Cost, flagged:** with no tick on a chapter, a mechanical chapter costs one tick per file: 48 for the largest part of #233.

### Unplaced (section 9)

- **A page like a chapter's.** Its card says the lines are in no chapter, and after a push that they are new since the last patch set.
- **"Place them"** asks the reviewer's agent to place these lines only.
- **While the agent is at work on the split,** the card says so in place of the button: the lines here are the ones it hasn't reached.
- **By hand:** a file's header has a "move to chapter" control, here and on every chapter's page.

### After a push (section 9)

Measured on 182 pushes of 75 merged carbonless PRs, each made after its PR was ready for review:

| After a push | Share | What happens |
|---|---|---|
| Lines the push left alone (kept lines) | 92% of the changed lines (97% in the median push) | Keep their chapter |
| New lines between two kept lines of one chapter | 14% to 48% of the new lines (seven comparisons, below) | Join that chapter |
| Other new lines: a new file, a new function at a chapter's edge | the rest | Wait in Unplaced |

- **The rule** was checked against the agent's own splits of two PRs (#360 at six earlier heads, #413 at one): treat the lines the later pushes left alone as already split, place what came later by the rule, and compare with the chapter the agent gave each of those lines. It placed 14% to 54% of them and was never wrong. The two kept lines were up to 175 lines apart.
- **Wider rules were wrong:** "the file's kept lines are all in one chapter" for 50 lines of one PR, "the nearest kept line's chapter" for about half the lines of that PR.
- **A second rule adds nothing:** "the line replaces lines a chapter had" placed at most 5 lines more, of 1,844.
- **Never into the closed view.** That view's line says what was checked, and its files can be ticked unopened. A line that came later was not checked, so it waits in Unplaced even between two lines of such a chapter. With Housekeeping left out, the rule placed 14% to 48% (up to 65 of the lines it placed were Housekeeping's).
- **The since view opens on All**, as today. The strip counts what is new in each chapter. A file's header and each since unit carry their chapter's chip, or "Unplaced".
- **A chapter that has new lines loses its tick** until they are read.
- **The ask, tried once:** 501 new lines placed in 7.5 minutes, 97% of them in the chapter the agent's split of the finished PR has them in.

### Asking the agent

- **An ask is a message in the review conversation,** like every other request to the agent. The conversation shows it and the agent's answer.
- **Three buttons:** "Split into chapters" (Overview), "Split again" (Overview, and the strip's spark), "Place them" (Unplaced). Each opens the conversation with its text ready, and the reviewer sends it. Before sending, the reviewer can add to it ("migrations first").
- **Why the button doesn't send:** a split takes 7 minutes on a small PR and 25 to 46 on a large one, so a misclick should cost nothing. One-tap questions work the same way.
- **"Split again"** fills in what will be lost: "This replaces the split and 4 corrections of mine."
- **With no agent connected,** the conversation offers the setup, as it does for any question. The ask waits.
- **While the agent works,** the place where the result will show (the strip's row, the Overview section, or the Unplaced item) holds a spinner. The page stays usable on All. Stop is the conversation's.
- **The split shows as it grows.** The agent stores its first draft as soon as it has one, then places the rest. From then on the strip shows the chapters so far and Unplaced with what is left, beside the spinner: "7 chapters so far · 2,140 of 9,766 lines placed" is what is stored. The reviewer can start on chapter 1.
- **Each write shows without a reload,** within the agent poll's five seconds. A strip that arrives while the reviewer is deep in the files doesn't move what they are reading.
- **A turn cut short** (Stop, a crash, the time limit) keeps what was stored. The rest is in Unplaced, and "Place them" continues. The conversation says what happened, and the spinner goes.
- **A long split isn't cut while the agent works.** The large test PRs took 25 to 46 minutes, and two timers of today are shorter.
  - A spawned agent's question fails 30 minutes after it is handed out (`AGENT_TURN_MS`). In a turn that has made a chapters call, that limit counts from the agent's last call to a crb tool: it cuts an agent that has gone silent, not one that is working.
  - An invited agent reads as away once it has held a question for 10 minutes with its watcher closed (`JOIN.busyMs`), whatever it calls. A call to a crb tool now restarts that window.
  - As today, a spawned agent ends when no page of the review has asked for anything for 30 minutes: a hidden tab keeps it alive, a closed one doesn't. What it stored stays.
- **Before step 4** there are no buttons: the reviewer types the ask, or adds it to their own one-tap questions on Global settings. At step 6 crb's default one-tap lists gain the two asks ("Split into chapters" under First review, "Place the new lines" under Re-review).
- **A one-tap question can be a skill call,** so a reviewer with a splitting skill of their own puts `/their-skill` there instead.

### Correcting a split by hand (CAR-35)

Every part of a split can be changed. Each change is stored as the reviewer's, and has an Undo toast.

- **Texts:** the pencil on a card or on the Overview section edits the title, the intro, the overview and the flow, with the Write and Preview toggle that comment boxes have.
- **A file's lines:** the "move to chapter" control on a file's header opens the chapter list. The same control marks the file as a test, or not.
- **A cluster, or picked lines:** the same control on a cluster. Lines are picked as they are for a split of a cluster.
- **Chapters:** add one (in the chapter list, "New chapter…"), delete one (its lines go to Unplaced), move one up or down, make one a subchapter of another, turn the closed view on or off.
- **Remove chapters** takes the split away, after a second click. All is unchanged.

Moving a file is drawn (section 9). The rest is not drawn yet: a mockup round comes before that step is built.

### Phone (section 3)

- The strip scrolls sideways. Only the chapter you are in shows its title.
- The chip is the number alone: the picker's row has room for no more. (The bar's phone layout changed after the mockups, in CAR-523: its line is now a row of its own under the picker.)
- The Files button opens the chapter's outline, the desktop's left panel.
- A card's text is two or three sentences. Anything longer folds.
- The chapter list and the "move to chapter" list are bottom sheets.

### Loading and errors (principle 8)

- **A patch set's full diff:** the review's answer says whether there is a split, so the strip's row is there when the files first show. If the split itself is still on its way, the row and the Overview section hold skeletons.
- **The since view, a head that is not a patch set yet, and a patch set whose carry is computed when read:** a chapter's count waits for the since view's answer, as the bar's does. A skeleton holds each count's place, so nothing moves when it lands. Unplaced never shows a count it doesn't know.
- **An ask at work:** a spinner with an accessible name, in the place the result will take.
- **A split that can't be read** shows on the strip's row as an error with Retry. All works.
- **No split is not an error:** nothing, or the Overview's button.

### Since view and earlier patch sets (principle 9)

- **A since unit's chapter** is the chapter of the rows it holds in the newer patch set. A unit with no row there (a change the push took back) keeps the chapter its rows had in the older one. Otherwise it is Unplaced.
- **A unit with lines in two chapters** shows in each as the part it has there, as a cluster does in the full diff.
- **A chapter's page in the since view** shows that chapter's since units only, under the same card. The bar counts what is new in the chapter.
- **A chapter with nothing new** is dimmed in the strip. Its page says so, with a link to read the whole chapter.
- **A chapter the push emptied** stays in the strip, dimmed. Its page shows the card and says the push removed its lines. In the since view the removed lines are there to read. It never counts as unfinished.
- **An earlier patch set** shows the split as it was when that patch set ended. Nothing can be changed there, as for layouts.

The chapter's page in the since view and the emptied chapter are not drawn yet. A mockup round comes before that step is built.

### Addresses and links

- **A chapter's page has its own address:** `chapter=<chapter id>` on Files changed, `chapter=unplaced` for Unplaced. Back, Forward and a shared link work. A subchapter's id opens its chapter's page at that section. (Section 4 shows `chapter=1`. A number moves when chapters are rearranged; an id doesn't.)
- **With no `chapter`, the page is All.** Every address that exists today keeps its meaning.
- **The page keeps `chapter` as it keeps the comparison:** its own address writes carry it, and coming back to the Files tab returns to the chapter you left. A chapter keeps its id across patch sets, so switching patch sets keeps you in it.
- **A chapter that is gone** (deleted, or replaced by a new split) opens All, with a hint that says so.
- **A link to a line** (a check, a thread, a code reference in a reply, the agent's `open`, a glossary "Used in") opens on the page you are on when it shows that line. Otherwise it opens All, where the line's chip names its chapter. "Used in" searches the whole PR, as today.
- **Find** searches the page you are on, and its bar says how many more hits the rest of the PR has. That count continues the search on All. Find never reports fewer hits than the PR has. Drawn after the design was approved (`2026-12-15-review-chapters-find-mockup.html`): the count reads "+9 elsewhere", its press opens All on the hit you were on, and with no hit on the page Enter continues on All. Those three are the builder's calls.
- **The Threads tab** lists every thread, as today. A thread on a line the page doesn't show opens All.

## The agent (MCP)

Tools, beside the existing ones. The descriptions of the four that write start "Only when the reviewer asks", as the layout tools' do, and say they never mark anything.

| Tool | Takes | Answers |
|---|---|---|
| `chapters_guide` | `token` | The guide's text, and whether it is crb's default or the reviewer's own |
| `chapters` | `token` | The split of the review's head: which head (its commit and patch set), the overview, the flow, each chapter (id, number, title, intro, its files with their line ranges, lines and lines reviewed), Unplaced as line ranges per file, and lines placed of the total |
| `set_chapters` | `head`, `overview`, `flow`, `chapters` (nested, each with `title`, `intro`, `files`, and optionally `closed`, `housekeeping`, `chapters`), `dryRun`, `replace` | The check: chapters, lines placed of the total, lines in no chapter, lines given to two chapters, entries that match nothing, limits passed. With `dryRun` nothing is stored |
| `place_lines` | `head`, `moves`: each a chapter id and files; `dryRun` | The same check, for the lines moved |
| `edit_chapter` | `head`, a chapter id or `overview`, and any of `title`, `intro`, `overview`, `flow` | The texts as they now are |
| `arrange_chapters` | `head`, the list of chapter ids in its new order and nesting, each with its `closed` and `housekeeping` marks, and `title` and `intro` for a new one; `delete`: the ids to delete, whose lines go to Unplaced | The list |

- **Which diff:** the full diff of the review's head, which is what `diff` answers with no `from` and `to`: the reviewer's newest patch set, or the PR's head as the review has it before the first.
- **A file entry** names a file and the lines of it the chapter takes: `{path, whole: true}`, `{path, old: [[a, b]], new: [[a, b]]}` (line numbers as `diff` and `clusters` show them, both ends included), or `{path, rest: true}` (the file's lines no other entry takes). `test: true` marks a test. A range takes the changed lines inside it, so "the function at lines 40 to 96" needs no hunk arithmetic. A file-level change (a mode, a binary file, a rename) is taken by `whole` or `rest`.
- **`head`**, on every write, is the commit the agent read, as `chapters` and `review` give it. A write whose `head` is not the review's head is refused, and the refusal names the head it is now. A split takes up to 46 minutes to make. Without this, one built before a push could file other lines under its numbers.
- **Stored as rows.** crb turns entries into rows when it writes. Nothing stored names a function or a hunk.
- **A split grows.** The first `set_chapters` stores the chapters and the lines placed so far. `place_lines` adds the rest, `arrange_chapters` adds a chapter, `edit_chapter` improves a text. Lines not placed yet are in Unplaced, so every state on the way is a valid split.
- **A write is refused** when its `head` is not the review's, a line is given to two chapters, an entry matches nothing, or a limit is passed. The answer says which. Lines in no chapter are accepted and reported: they show in Unplaced.
- **`arrange_chapters` deletes only what it names.** Every chapter is in its list or under `delete`. One that is in neither was added after the agent read the split, and the call is refused.
- **`set_chapters` on a head that has a split** is refused without `replace: true`. The refusal says how many chapters and how many of the reviewer's corrections it would replace.
- **A write before the first patch set starts it**, as an agent's layout edit does. The agent's tools never reach a newer head the reviewer is only viewing. So a button's ask starts that head's patch set when it is sent, as a first mark would, and the agent's write then lands on it.
- **`chapters` says which head it answers for,** and when the PR has a newer head that is not a patch set yet, so an agent asked by hand on such a head can say why it placed nothing there.
- **Inside one `set_chapters` call** a flow step names its chapter by number ("1.2"). Everywhere else a chapter is named by its id.
- **Terms** are defined with the existing `define` tool.
- **What agents are told** (a short `CHAPTERS_INSTRUCTION`, in the attach instructions, a spawned agent's intro and the review conversation's preamble): when the reviewer asks for chapters, call `chapters_guide` first and follow it; store the split once the chapters and the core's lines are settled, then place the rest; go on until the answer reports no line in no chapter; chapters never mark anything. The preamble's "never change the review" is reworded so that it doesn't forbid this. The tools join the preamble's list (`REVIEW_TOOLS`), the spawned intro's, and the activity line's (`CRB_TOOLS`). That list's matcher (`isCrbToolCall`) takes letters only today, so it has to take names with `_`: the book tools already in the list (`create_book` and three more) never match either.
- **How to write a text** is in the tools' descriptions: a code reference is `path:line`, or a Markdown link to one where a name reads better, `[foldBook](src/server/glossary/books.ts:103)`.
- **The page learns of a write** through the polled agent status: `chaptersRev`, the chapters ref's tip, as `glossaryRev` is the glossary's. On a move the page reads the split again, and the patch set list (a first split starts patch set 1).
- **The page learns of work in progress** the same way: while the agent answers in the review conversation and has made a chapters call in that turn, the status says so. The numbers the page shows are the stored split's.

### The guide

- **The default** ships with crb: the text tested in CAR-509. It carries the opinions: the order, where tests and documents go, sizes, text lengths. Its next drafts are that ticket's.
- **It holds judgment only.** How to record a split is in the tools' descriptions and in what agents are told, which the reviewer's own guide doesn't replace.
- **Tested with a file so far, not with these tools:** in CAR-509's runs the agent wrote a JSON file that a script checked. Step 1 ends with a split made through the tools, of a small PR first, then of a large one. What they show goes to CAR-509.
- **`chapters_guide` returns it.** It is too long for a preamble (about 90 lines), so the agent fetches it when asked for chapters.
- **The reviewer's own guide** is a file in crb's config folder. When it exists, the tool returns it in place of the default. To fork: save the default there and change it. crb reads that one path only, and refuses a file over 64 KiB (the tool then answers with the default and says why).
- **Two more ways to steer a split,** with nothing to build: say it in the ask ("migrations first"), or call one of the agent's own skills with `/name` in the conversation. Such a skill can use the same tools.
- **A rule this touches:** `docs/product-rules.md`, "Skills are the agent's" says crb "has no skill store of its own". That stays true of skills: crb still never stores, expands or runs one. The rule gains a sentence: the chapters guide is crb's instructions for its own tools, like the glossary's, and is not a skill.

## Model

- **A split belongs to a patch set.** Its rows are that patch set's rows: `old` lines numbered in its merge base, `new` lines in its head, a file-level change as old-side line 0, ranges half-open. These are line marks' conventions (`docs/review-data-storage.md`, "Line marks").
- **Chapters** are an ordered tree two levels deep. A chapter has an id (a lowercase ULID, minted by crb), a title, an intro in Markdown, and two flags: `closed` and `housekeeping` (at most one chapter, top level, shown last).
- **A row belongs to at most one chapter,** one that has no subchapters.
- **A chapter lists its files in reading order.** A file appears once in a chapter, with the rows of it the chapter holds, and may be marked as a test.
- **The overview** is Markdown. **The flow** is a list of steps, each a short text and, optionally, a chapter id.
- **Every text records who wrote it last** (the reviewer or an agent), on which patch set, and when.

## Storage

Read `docs/gitdb-design-principles.md` first. This follows it, with one choice to note under principle 3.

**Ref.** One per reviewer per review, beside the glossary:

```
refs/crb/reviews/<review-id>/reviewers/<reviewer>/chapters
```

Not in `progress`: a split is the reviewer's agent's prose about the code, personal as the glossary is, and `progress` is on sync's push list. The progress fold drops a chapters event before it compares ids, and the chapters fold drops every other event the same way, so an event forged into the wrong ref can't take a real one's place. Principle 3 says to split refs by writer, not by kind of data, unless the data has a different fetch pattern. This data is never pushed or fetched, so it gets its own ref, on sync's allow-list for neither. Events only, in the usual commit format (empty tree, slug identities, compare-and-swap), written by this server on the reviewer's behalf.

**Events.** Each has `v`, `type`, `id`, `ts`, `by` and `patchset`. An agent's carries `agent`, as a glossary event's does.

| Type | By | Payload |
|---|---|---|
| `chapters-set` | ai, human | `overview`, `flow` (`[{step, chapter?}]`), `chapters` (in order: `[{id, parent?, title, intro, closed?, housekeeping?}]`), `holds` (`[{chapter, files: [{path, old?, new?, test?}]}]`). Replaces the patch set's whole split. With empty lists it removes it |
| `chapter-text` | human, ai | `chapter` (an id, or `overview`) and any of `title`, `intro`, `overview`, `flow` |
| `chapters-arranged` | human, ai | `chapters`: the whole tree in its new order (`[{id, parent?, closed?, housekeeping?}]`), with `title` and `intro` for a new chapter. A chapter left out is deleted |
| `rows-placed` | human, ai | `moves` (`[{chapter, files: [{path, old?, new?, test?}]}]`); `chapter` is an id, or `null` for none |
| `chapters-carried` | auto | `from` (the source patch set) and `holds`: the patch set's starting rows |

**Fold.** Per patch set, in order. Patch set 1 starts empty. A later one starts with the tree and texts its predecessor ended with, and the holds of its `chapters-carried` event. Then its own events apply by `(ts, id)`, and by their stored text where two different events share both, the first of each id kept, so any read order folds the same: a set replaces everything; a text sets the fields it carries and who wrote them; an arrange sets the tree; a placement gives each row it names to its chapter, the latest winning. A chapter's files keep the order in which they first appear; a file new to a chapter goes last.

Only a chapter without subchapters holds rows: one that gains subchapters loses what it held, as a deleted one does. A file's part in a chapter is test code once an event gives the chapter rows of the file with `test`, and stays so while the chapter holds any row of the file.

**Reading.** Everything is checked against the patch set's diff:

- An event that doesn't parse, passes a limit, names a patch set the review doesn't have, is an agent's without `agent`, or carries a mark field (`state`, `lines`, `reviewed`) is dropped. So is a patch set's second `chapters-carried`.
- A row that is not a changed row of the patch set is dropped.
- A hold or a move for a chapter the split doesn't have, or one that has subchapters, is not read: in a set or a carry its rows are held by none, and in a placement they stay where they were.
- A row one event gives to two chapters, or to a chapter and to none, is given to neither.
- A row whose chapter is deleted or gains subchapters is held by none.
- A patch set that has chapters events but no `chapters-carried` starts with no row placed.
- What no chapter holds is Unplaced.

**Writing.** One store per review and reviewer, one write at a time, each built on the tip it read (`RefStore.appendBuilt`). Only on the review's head (409 otherwise, as for layouts). The writer stores rows, never ranges wider than the changed lines. It trims texts and strips control and bidi characters as the glossary's writer does. As of a cutoff, in an earlier review, and when viewing as someone else, there are no chapters.

**Limits** (`CHAPTER_LIMITS`, counted as the glossary's are): 100 chapters, two levels, a title of 1 to 120 characters, an intro of at most 2,000, an overview of at most 3,000, 30 flow steps of at most 120 characters each, 20,000 ranges in one event. Refused on write, naming the limit and what was sent, never truncated. Dropped on read. These are safety limits. The lengths a text should have are the guide's.

**Carry.** When a patch set starts, crb has the interdiff's line maps at hand: marks carry then. The split's carry is computed there and appended as one `chapters-carried` event by `auto`, right after `patchset-started`.

- Only with an interdiff. With none, the tree and the texts stay and every row is Unplaced.
- **Kept:** a row of the earlier patch set whose line the maps carry onto a changed row of the new one. An added line goes through the head map, a removed line through the base map: the maps a layout's rows are carried with (`LayoutMap`). The new row takes the earlier row's chapter, or none if it had none. A file those maps don't cover has no kept row.
- **Between:** a row that is not kept takes a chapter only when the nearest kept row above it and the nearest kept row below it, among its file's rows in the diff's order, are both held by that chapter, and the chapter is not in the closed view. The two may be any distance apart (up to 175 lines when measured). A kept row that no chapter holds counts as a neighbour: next to one, nothing is placed.
- **Every other row is held by none:** a row above a file's first kept row or below its last, a row between kept rows of two chapters, every row of a file with no kept row. Nothing else is inferred. A file-level change (a rename, a mode change) is carried with its chapter but is no neighbour: only lines are.
- **This is the rule as it was measured** ("After a push"). The script is kept with the design's working files.
- **A head that is not a patch set yet** shows the same result, computed and not stored, so nothing moves when it becomes one.
- **A patch set with no chapters event at all,** whose predecessor has a split, shows the same computed result: it was started on the reviewer's other machine (patch sets sync, splits don't), or crb stopped between the two writes. The first chapters write on it stores the carry first. A read never writes.

**Privacy.** Never pushed, never fetched.

**Size.** Measured on the four test splits, as one `chapters-set` event (script kept with the design's working files):

| Change | Rows | Files | Chapters | Ranges | Texts | Holds | Both, deflated |
|---|---|---|---|---|---|---|---|
| A stack of five PRs | 10,880 | 117 | 40 | 509 | 26.3 KB | 12.2 KB | 11.5 KB |
| #360 | 9,766 | 64 | 32 | 452 | 20.9 KB | 10.2 KB | 10.3 KB |
| #233 | 1,512 | 149 | 11 | 782 | 5.4 KB | 15.1 KB | 6.1 KB |
| #413 | 262 | 10 | 2 | 27 | 2.0 KB | 0.9 KB | 1.2 KB |

A carry repeats the holds column once per push. None of it counts against what a review pushes, since this ref isn't pushed. The builder measures a review's packed size after a split, five pushes and thirty hand edits, and writes it into `docs/review-data-storage.md` (GitDB 22). It is compacted with the rest of the review once its PR is over.

## Server and page

- **The review's answer says whether the patch set shown has a split, or one is being made.** The split itself (the tree, the texts, each chapter's rows per file, Unplaced) comes with it or as a read of its own, keyed by the chapters ref's tip. The since answer carries each unit's chapter.
- **One set of functions** changes a split (`Session`, then the store). The routes and the MCP tools both call them, as for layouts (`Session.editLayout`).
- **The two timers** ("Asking the agent"): the runner arms its limit when `next` hands a question out (`handed`), and the join counts its busy window from when the watcher closed. Neither looks at tool calls today.
- **Where the strip mounts:** in `FilesPage.tsx`, after the patch set graph and before `ProgressBar`, where the review is known. It is not part of the sticky stack. The chip goes in `ProgressBar`'s picker group and must leave the bar's height alone: `--files-bar` is measured from the bar, and five other files read it.
- **A chapter's page is a new kind of view,** and the since view is its precedent, not the "needs eyes" filter. Today `DiffBody` draws every cluster of a file; a chapter's page narrows the files and the rows inside a file. As the since view does, it brings its own rows, counts, marks and finish rule to each place that has them: the progress bar, the tree, each file's header and its "Mark remaining", the move to the next file, Find.
- **Counting** uses the functions that count today (`reviewProgress`, the per-file ones, the since view's `sinceProgress`), given the rows or units of the page.
- **Rendering a text:** the glossary's path (`GlossaryText`: Markdown, then the GitHub sanitizer, then code references and term links). A title is plain text.
- **One new form of code reference** (call 16): a Markdown link whose target is a `path:line` or `path:start-end` of the patch set's files is drawn as a code link, with the link's text as its label. Like today's `path:line`, it is built from the checked path and numbers and followed through the router, never from the address the agent wrote. Any other link is handled as today. Only chapters' texts take the form.
- **The switch** is a browser setting (`viewSetting`, as "Enable Advanced Features" is). The server never reads it.

## Approaches

**What a chapter holds, and how it survives a push.**

- **A. Lines, each carried through a push by the line maps (picked).** No agent is needed at a push, the reviewer's corrections stay, and a mistake can only send lines to Unplaced. Cost: after a push, new lines wait until placed.
- **B. Names** ("function X in file Y"), resolved again at each push. crb can't find declarations, a rename drops out, and configuration, SQL and markup have no names. Kept as input only: an entry may name a whole file or a line range.
- **C. A new split at each push.** It needs the agent every time, and a chapter the reviewer finished can come back cut differently. Kept as "Split again".

**Where chapters show.**

- **A. A strip, a card and an Overview section (picked):** the owner's notes on round one build on it.
- **B. One long page in chapter order.** It loses the page per chapter the owner asked for.
- **C. A Chapters tab of its own.** It separates the chapters from the code they describe.

**How the guidelines reach the agent.**

- **A. A tool that returns the text (picked; the owner's idea).** Every agent gets the same baseline, and one file replaces it.
- **B. A skill file the reviewer installs in each agent.** It follows "Skills are the agent's" to the letter. But there is no baseline until it is installed, in every agent the reviewer uses, and crb can't tell whether it was.
- **C. In the preamble of every question.** About 90 lines on every turn, for something asked once per PR.

**How an ask is sent.**

- **A. The button fills the conversation's box (picked).** Nothing new to build or learn, and room to steer.
- **B. The button sends.** One click fewer. A misclick starts up to 46 minutes of agent work, and steering needs a second place.
- **C. No button.** Step 2's state: fine for trying it, too hidden to keep.

**How it reaches the reviewer.**

- **A. In steps, behind a switch (picked).** The first usable step reaches real reviews as an RC, and what is learned there shapes the later steps. Cost: for a while the feature is incomplete for whoever turns it on.
- **B. A throwaway first.** The quickest look, on a branch instance with data of its own. The work is done twice.
- **C. Everything on one branch, shown when complete.** Nothing to try for weeks, on a branch that falls behind master daily.

## Steps

Each step is one or more PRs, with a ticket under CAR-34. The plan cuts them.

| Step | What | After it |
|---|---|---|
| 1 | The store, the fold, the read rules, the carry, the invariant's tests (CAR-36). The six tools, and the guide (the default and the reviewer's file). What agents are told. The two timers. `chaptersRev` | An agent can record a split, grow it and change it. Nothing shows |
| 2 | The switch. Files changed in the full diff: the strip (with its spinner while the agent works), the chip, a chapter's page, the closed view, Unplaced, All's chips, addresses and links, Find, the phone. Overview's section, read only | **The reviewer reads a PR by chapters**, after asking in the review conversation |
| 3 | The since view: the strip's counts, the chips, a chapter's page, an emptied chapter | Chapters hold through a push. Principle 9 is met |
| 4 | The three buttons. "Move to chapter" for a file. "Remove chapters" | One click to ask |
| 5 | Correcting by hand (CAR-35): texts, a cluster or lines, chapters, the test mark | Principle 1 is met |
| 6 | The switch comes on by default. What's new, the docs, the gallery cases | Everyone has it |

2026-12-21, the owner: "We can remove the "chapters" toggle, it should be always on". The switch was removed with step 4: chapters show wherever a split exists, and Overview offers "Split into chapters" where none does.

- **The switch** ("Chapters", in Settings) is per browser and off by default until step 6. While it is off, nothing of chapters shows. The tools are there for agents either way, as the layout tools are with Advanced Features off. Unlike a layout, a split doesn't show while the switch is off: nothing of it changes what All shows, so the invariant doesn't depend on the switch. It shows once the switch is on.
- **Gaps, named:** after step 2 a split can't be corrected by hand (principle 1): the reviewer can ask the agent to change it, or ignore it on All. Before step 3 the since view has no chapters (principle 9): the strip's place there says "Chapters: full diff only", and a chapter's link opens the full diff. From patch set 2 on, the since view is what Files changed opens on, so this gap is in the way after the first push.
- **Mockups still to draw,** each before its step: a chapter's page in the since view and the emptied chapter (step 3); correcting by hand (step 5). Find's count of hits elsewhere (step 2) is drawn.

## Tests

- **The invariant** ("The invariant, and how it is enforced"): the property test and the forged-event e2e tests. With the switch off and a split stored, Files changed is today's page.
- **The fold and the read rules:** each rule above, one test that fails without it.
- **The carry:** kept and between, and each case that must stay unplaced: a new file, a row between kept rows of two chapters, a row below a file's last kept row when all its kept rows are in one chapter, a row beside a kept row that no chapter holds, a row between two kept rows of a closed-view chapter. A patch set with no chapters event shows the computed carry, and a read writes nothing.
- **The tools:** each refusal (a `head` that is no longer the review's, two chapters, no match, a limit, a split without `replace`, a chapter that `arrange_chapters` neither lists nor deletes), `dryRun` storing nothing, a first split starting patch set 1, the guide's default and the reviewer's file, a turn cut after a stored write keeping it.
- **The two timers,** with injected clocks: an agent that keeps calling crb isn't cut and doesn't read as away, a silent one is and does.
- **Sanitization:** a title, an intro, an overview and a flow step holding HTML, a script, a `javascript:` link and bidi characters render as text or are stripped. A Markdown link to a `path:line` opens through the router with the checked path and numbers; one whose path is not in the diff, or whose target is anything else, gives no code link. An entry whose path is not in the diff is refused. A `chapter` in the address that is no id is dropped.
- **Addresses and links:** a chapter's address survives a reload and the Files tab; a gone chapter opens All with the hint; a link to a line off the page opens All; Find's count.
- **Loading** (principle 8): held answers show the skeletons and the spinner, never an empty state or a 0 (`expectLoadingThen`). A split that lands doesn't move the line being read.
- **The since view:** every step-3 behaviour, on the methodology matrix's push shapes (a rebase, a merge of the base, a force-push).
- **Phone:** the strip, the chip's sheet and a chapter's page at 360 px. The bar's height with and without the chip.

## Docs and gallery

- `docs/review-data-storage.md`: a "Chapters ref" section, the ref layout, sync's allow-list, the measurements.
- `docs/product-rules.md`: "A split can't hide a change", "After a push nothing is guessed", and the sentence added to "Skills are the agent's".
- `docs/faq.md`: why a line is in Unplaced; how to use a guide of your own.
- Gallery: PRs worth splitting, each with what to ask and what to look at: a large mixed PR (subchapters, Housekeeping), a mostly mechanical PR (the closed view), a PR with a push whose new lines land in Unplaced. A split is private, so no case carries one: the viewer's own agent makes it. A case that carries a split is wanted, and deferred by the owner (2026-12-14): it needs a new preset format that seeds a split, and has its own ticket (CAR-541).

## Left to the builder

- Route names, and whether the split rides in the review's answer or is a read of its own.
- How a chapter's rows reach the file body.
- The words of `CHAPTERS_INSTRUCTION`, of the tools' descriptions and of the reworded preamble.
- Where the Markdown link to a `path:line` is recognised (the sanitizer drops a relative address today), as long as the link is built from the checked reference.
- The icons, from the existing set.
- The guide file's name inside the config folder.
- Whether a card's fold is remembered per review in the browser, as the tree's folds are.
