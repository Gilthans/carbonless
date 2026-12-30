# Triage Overview, steps 2 to 5: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The reviewer's own agent fills the Overview (summary, scored dimensions, sourced evidence, asks, a recommendation), every value is editable, Send Back / Prepare For Review / Quick Review / Snooze act on it, Home shows and starts analyses (optionally by itself), and a push after a Send Back reports what was answered.

**Architecture:** The private `triage` ref gains the analysis, edit, suggestion, request and posted events; one pure fold turns them into the `TriageView` the page draws. `ReviewTriage` holds every write; the MCP tools and the page's routes call it. The analysis is a turn in the review conversation, run by the existing agent runner. Posting goes through `src/server/verdict.ts`. Home gets a local-only read of each row's triage and one machine-wide queue.

**Tech Stack:** Fastify + git CLI (`src/server`), MCP SDK + zod, React + TanStack Router/Query + Tailwind (`src/web`), Vitest, Playwright (desktop + phone).

**Spec:** `docs/superpowers/specs/2026-12-20-triage-overview-design.md` (binding; "the spec" below). Mockups: `docs/superpowers/specs/2026-12-20-triage-overview-mockups.html` (open it in a browser; frame numbers below are its). Step 1's plan: `2026-12-21-triage-overview-step1.md`, built.

The owner, 2026-12-30: "Please do all the implementation steps in one go, and let me review the final result."

## Global Constraints

- Branch `car-604-triage-steps-2-5`, on top of `car-604-triage-step1`. Commits end in `(CAR-604)` and carry the trailer `Co-Authored-By: Claude Code <noreply@anthropic.com>`. Commit with `git commit --only -- <paths>`; never a bare `git stash`; never push.
- **No mark, ever** (principle 2): nothing here marks a line reviewed or changes coverage. No `state`, `lines` or `reviewed` key anywhere in a triage event: a file source's lines are `range`.
- **Nothing posts to GitHub without the reviewer's press,** automatic runs included. The `triage` ref is never pushed or fetched.
- Evidence whose source doesn't resolve is refused, never shown as sourced.
- Agent text renders only through the existing agent Markdown pipeline, one-line texts as plain text, links through `safeHref`, posted text through `escapeTags`; each with a test that fails without it.
- Limits are `TRIAGE_LIMITS` (the spec's table), refused on write, never truncated.
- Loading never looks empty (principle 8): `Spinner`/`SkeletonBar`, `aria-busy`, tests hold the answer (`expectLoadingThen`). Showing or hiding a spinner moves nothing.
- Concise, icon-first (principle 6): colours from the design tokens only; scores 1 and 2 green, 3 yellow, 4 and 5 red; agent marks teal with the sparkle; every icon has a tooltip and an accessible name; exact dates on hover (`RelativeTime`).
- Works at 360px: no horizontal page scroll, tap targets at least 40px, the four buttons at least 48px tall on a phone. New e2e specs run on desktop and phone.
- As of a cutoff, as `--viewer` and in an earlier review there is no triage: no analysis, no Analyze, no write, ever.
- Tests never call the real `gh`, never sleep a fixed time, never retry. Checks: `CRB_NO_PHONE=1 pnpm verify:fast` for server-only work, `pnpm verify:fast` (with the phone) when layout changes, plus the task's specs. Never `pnpm verify`. Every new or changed e2e test and timing test: `pnpm flake-check <file> -g <title> --runs 10`, counts in the report.
- No local paths, IPs, host names or work repo names in tracked files.
- `src/web`'s new code goes in `src/web/triage/`, one component per file; `src/server`'s in `src/server/triage/`. Map new files in `scripts/verify-fast.mjs`'s `E2E_MAP`.

## Review Focus

1. **The agent answers while the reviewer edits:** an edit made between `triage` and `set_triage` must not be lost, and must make `set_triage` ask for a reason. Pinned in Task 2.
2. **The PR is pushed while the agent analyzes:** `set_triage` for the old head is refused naming the new one, the page never shows an old analysis as the new head's, and the run doesn't hang "running". Pinned in Tasks 2 and 3.
3. **crb stops between posting and recording a Send Back:** the review is never posted twice and the page settles by itself. Pinned in Task 8.
4. **A hostile PR:** a description, artifact name or ask holding HTML, `javascript:` links, bidi characters or instructions stays data. Pinned in Tasks 2, 5, 6 and 8.
5. **The spawned agent has gone** (idle, detached, crashed) with a request out: the page says "Waiting for your agent" or shows the error with Analyze again, never an endless spinner. Pinned in Tasks 3 and 5.

---

## Step 2: the analysis

### Task 1: The triage events, the fold and the view

**Files:**
- Modify: `src/shared/triage.ts`, `src/server/review/events.ts`, `src/server/triage/fold.ts`, `docs/review-data-storage.md` ("Triage ref")
- Create: `src/shared/triageLimits.ts` (limits and the checks below), `src/server/triage/size.test.ts`
- Test: `src/shared/triageLimits.test.ts`, `src/server/review/events.triage.test.ts`, `src/server/triage/fold.test.ts`, `src/server/triage/fold.property.test.ts`

**Interfaces (Produces),** `src/shared/triage.ts`: the spec's Model types (`Score`, `Source`, `Dimension`, `Evidence`, `Ask`, `Target`, `Analysis`) exported as written there, `suggestions[].field` also taking `"presence"` for an add-back, and what the page and the tools read:

```ts
export type AskStatus = "answered" | "partly" | "open";
/** A value as shown: the reviewer's where they edited, else the agent's. */
export interface Shown<T> {
	value: T;
	by: "ai" | "human";
	/** The agent's value of the analysis shown, when `by` is human and it has one. */
	agent?: T;
	/** Decision 11: the agent now says otherwise, with its reason; not dismissed. */
	suggestion?: { value: T; why: string };
}
export interface ShownDimension {
	id: string; name: string; question: string;
	/** What a 1, a 3 and a 5 look like, for the ? popup (decision 29). */
	examples?: { low: string; mid: string; high: string };
	score: Shown<Score>; headline: Shown<string>; details: Shown<string>;
	/** The score shown for the previous push's analysis, when it differs (step 5). */
	was?: Score;
	/** The analysis shown leaves it out: kept for the reviewer's edit, from an earlier one. */
	older?: true;
}
export interface ShownEvidence {
	id: string; title: Shown<string>; details: Shown<string>; sources: Source[];
	older?: true;
	/** Removed by the reviewer, included again by the agent: shown only as this suggestion. */
	addBack?: { why: string };
}
export interface ShownAsk {
	id: string; text: Shown<string>; why?: string;
	/** The id of the dimension it would lower (decision 28); the reviewer's own asks name none. */
	dimension?: string;
	/** Written by the reviewer. */
	added?: true; older?: true; addBack?: { why: string };
}
export interface ShownAnalysis {
	id: string; head: string; base: string; at: string;
	agent: { name: string; version: string };
	/** Set by the reader: the patch set whose head this is; null when none is. */
	patchset: number | null;
	/** Not the review's head and merge base now. */
	older: boolean;
	summary: Shown<string>;
	dimensions: ShownDimension[]; value: ShownEvidence[]; safety: ShownEvidence[];
	recommendation: { path: Path; reason: string };
}
export type TriageRun =
	| { state: "queued" | "waiting" | "running" }
	| { state: "failed"; error: string }
	| { state: "unfinished" };
export interface TriageView {
	/** The ref's tip, as AgentStatus.triageRev. */
	rev: string;
	landing: Landing;
	path: { path: Path; head: string; at: string; post?: { state: "posting" | "posted" | "failed"; url?: string; error?: string } } | null;
	/** Whether the reviewer may write here (false: no triage in this review). */
	writable: boolean;
	analysis: ShownAnalysis | null;
	/** The asks to post, the agent's first; also with no analysis. */
	asks: ShownAsk[];
	/** The run for the review's head; null when none is out. A done run is null. */
	run: TriageRun | null;
	/** The last Send Back that posted, once the head moved past it (step 5). */
	sentBack: { at: string; head: string; url?: string; asks: { id: string; text: string; status?: AskStatus; why?: string; sources?: Source[] }[] } | null;
}
```

`src/shared/triageLimits.ts`: `TRIAGE_LIMITS` (the spec's table), `analysisProblem(a): string | null`, `editProblem(target, field, value): string | null`, `sourceProblem(s): string | null`. A problem names the limit and what was sent.

`src/server/review/events.ts`: the six event types of the spec's "Events" table, `isTriageEvent` covering them, the write rules and the 256 KiB cap on write, each parse a clean copy.

`src/server/triage/fold.ts`:
```ts
export interface TriageFold {
	path: TriageView["path"]; landing: Landing;
	/** The latest analysis for `head`, else the latest of another head. */
	shown(head: string, base: string): Pick<TriageView, "analysis" | "asks" | "sentBack">;
	/** The latest request for `head` with no analysis for it after. */
	request(head: string): { id: string; thread: string; message: string; by: "human" | "auto"; at: number } | null;
	/** Raw, for the writers: every analysis by id, every hand value, every posted ask, every item id ever minted. */
	analyses: ReadonlyMap<string, StoredAnalysis>;
	handEdits(head: string, base: string): HandEdit[];
}
export function foldTriage(events: readonly CrbEvent[]): TriageFold;
```
`HandEdit` = `{ target, field, value?: string | Score, removed?: true, dismissed?: (string | Score | true)[] }`. `review.ts` and `reopenReads.ts` move to it, and keep answering step 1's landing and path; fields a later task fills are `null`, `[]` or `false` until then, and the web build stays green.

**Tests** (names, each asserting what it says, by the spec's "Fold" and "Reading"):
- events: every type round-trips; each write rule refused on write and dropped on read (wrong `by`, no `agent`, a mark key at any depth, each limit at and one over, a bad head, a target/field pair not in the table, two of `value`/`removed`/`restored`/`cleared`, a `ts` past the ceiling, a `javascript:` link, a path that leaves the tree); no triage type is activity; the progress, chapters and glossary folds drop every one.
- fold: `"a headline edit after a score edit keeps both"`; `"cleared gives the field back to the agent, later analyses too"`; `"an accepted suggestion does the same"`; `"a dismissed value is not suggested again, another one is"`; `"the same value after trimming is no suggestion"`; `"a differing value with no reason shows none"`; `"removed, included by a later analysis: only an add-back; accepted, it is back; dismissed, it stays gone until edited"`; `"removed on the analysis shown: gone, no add-back"`; `"an edited dimension the new analysis leaves out stays, its other fields from the analysis the edit named"`; `"hand-added asks come after the agent's, in order"`; `"the head's own analysis, else the latest older one, flagged older; a moved merge base flags it too"`; `"a post that failed doesn't set the landing; one in doubt does"`; `"sentBack: only after the head moved, with the statuses of the shown analysis"`; `"was: the previous push's shown score, only when it differs"`.
- property: any order and any duplicates of a random event list fold the same; dropping any one event never throws.
- size: the spec's typical scenario through the real store under 512 KiB raw and 160 KiB packed.

- [ ] Write the tests, see them fail (`pnpm test src/shared/triageLimits.test.ts src/server/review/events.triage.test.ts src/server/triage`), implement, see them pass.
- [ ] Update "Triage ref" in `docs/review-data-storage.md` with the spec's Storage text for all six events.
- [ ] Commit `Triage ref: the analysis, edits, requests and posts (CAR-604)`.

### Task 2: Storing an analysis, editing it

**Files:**
- Create: `src/server/triage/sources.ts`, `src/server/triage/bodies.ts` (route body parsers), `src/server/triage/runState.ts`
- Modify: `src/server/triage/review.ts`, `src/server/session.ts` (what `ReviewTriage` needs), `src/server/app.ts` (routes), `src/server/reopenReads.ts`, `src/web/api.ts`
- Test: `src/server/triage/sources.test.ts`, `review.test.ts`, `runState.test.ts`, `routes.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces, on `ReviewTriage`:
  - `read(): Promise<TriageView>`, `revision(): Promise<string>`
  - `set(input: SetTriageInput, agent: AgentIdentity): Promise<TriageCheck>`; `SetTriageInput` is the spec's `set_triage` input; `TriageCheck` = `{ stored: boolean; analysis?: string; refused: { item: string; why: string }[]; unsourced: string[]; needReason: { target: Target; field: string; yours: string | number | true; reviewers: string | number }[]; leftOut: Target[] }`. A check with a `refused` or `needReason` entry stores nothing.
  - `edit(input: EditInput): Promise<TriageView>`; `EditInput` = `{ head; analysis: string | null; target; field? } & ({ value } | { removed: true } | { restored: true } | { cleared: true } | { added: true; value })`; an `added` ask's id is minted here
  - `decide(input: { head; analysis; target; field; decision: "accepted" | "dismissed"; value }): Promise<TriageView>`
  - `request(input: { head; thread; message; by: "human" | "auto" }): Promise<void>`
- `sources.ts`: `checkSources(sources: Source[], ctx: SourceContext): Promise<string | null>[]`, the context reading the session: artifacts attached at the head or merge base, the head's tree and the diff's paths with line counts, the head's checks, the PR's description, its comments and their links.
- `runState.ts`: `runState(request, thread: AgentThread | null, connected: boolean, answering: string | undefined): TriageRun | null` by the spec's "Run state". `connected` with the question waiting is `running`.
- Routes: `POST /api/r/:id/triage/edit` and `/triage/suggestion` answer the new `TriageView`; 400 for a bad body, 409 as step 1's codes for no triage, a moved head, a pinned review; web: `editTriage(client, body)`, `decideTriage(client, body)` in `src/web/api.ts`, setting `triageQuery`'s data from the answer.

**Tests:** each source kind resolved and refused with a reason naming the item (an artifact at an earlier commit only; a range past the file's end; a deleted file; a quote matching after whitespace folding; a link only in a comment; a made-up link; a `javascript:` link found in the description); an edit landing between the read and the write asks for a reason (held store write); `dryRun` stores nothing; an unknown id refused; an equal analysis refused with "Nothing to change"; the ids kept are kept and new ones minted; `leftOut` names a hand-edited dimension; a moved head refused naming the new one; a pinned review refused; `set` starts no patch set and changes no line's state (compare `GET review` before and after); `edit` with 21 asks refused; `runState` through waiting, running, failed, unfinished, done, and a request whose thread is gone (`waiting`).

- [ ] Tests first, then implement, `pnpm test src/server/triage`, `CRB_NO_PHONE=1 pnpm verify:fast car-604-triage-step1`.
- [ ] Commit `Triage: store an analysis with checked sources, edit it (CAR-604)`.

### Task 3: The agent's tools, and telling it of them

**Files:**
- Create: `src/server/mcp/triageTools.ts`, `src/server/triage/guide.md`, `src/server/triage/prepareGuide.md`, `src/server/triage/guide.ts`, `src/web/agent/triageAsk.ts`
- Modify: `src/server/mcp/server.ts`, `src/shared/agent.ts`, `src/server/agent/host.ts`, `src/server/agent/runner.ts`, `scripts/build-assets.mjs` (copies the guides), `src/web/agent/` (the send), `src/web/api.ts` or `useAgentSync` (re-read on `triageRev`), `docs/mcp` text wherever the chapters tools are documented (grep `chapters_guide`)
- Test: `src/server/mcp/triage.test.ts`, `src/server/triage/guide.test.ts`, `src/shared/agent.test.ts`, `src/server/agent/host.test.ts`, `runner.test.ts`, `src/web/agent/triageAsk.test.ts`, `e2e/triage-agent.spec.ts`

**Interfaces:**
- Consumes: `ReviewTriage` (Task 2).
- Produces:
  - MCP tools `triage`, `set_triage`, `triage_guide`, `prepare_guide` as the spec's table; `set_triage` a strict object whose descriptions state the score's direction (1 let it loose, 5 keep it on a leash) and the limits; `triage` also gives `defaults` (the five dimensions with ids `blast-radius`, `verifiability`, `monitoring`, `fixability`, `comprehension-debt`, names and questions from the spec's Intent, and `examples`) and `sentBack`.
  - `src/server/triage/guide.ts`: `triageGuide()`, `prepareGuide()`: `{ guide }`, crb's defaults only (the reviewer's own flavour is the prompt setting).
  - `TRIAGE_INSTRUCTION` in `src/shared/agent.ts` (spec, "What agents are told"), in the attach instructions (both), the spawned intro and `REVIEW_PREAMBLE`; the four tools in `REVIEW_TOOLS`, the intro's list and `CRB_TOOLS`.
  - `AgentStatus.triageRev?: string` (as `chaptersRev`) and `AgentStatus.triaging?: true` (as `splitting`, set by any triage tool call but `triage` while holding a question), and the time limit rule chapters turns have.
  - `triageAsk?: { head: string }` on `OpenAgentThreadRequest` and `AgentMessageRequest`: once the question is stored and before the agent is told, the host writes `triage-requested` (`human`); a failed write is logged and never fails the send; a stale head writes none.
  - `AgentHost.askReview(text: string, opts?: { chaptersAsk?: ChaptersAsk; triage?: { head: string; by: "human" | "auto" } }): Promise<{ thread: string; message: string }>`: puts a question in the review conversation, opening it when there is none.
  - `src/web/agent/triageAsk.ts`: `markTriageAsk(text, head)`, `takeTriageAsk(sent)`, as `chaptersAsk.ts`: the send carries it while the text still holds the prompt's first line.
  - `src/shared/triage.ts`: `DEFAULT_ANALYSIS_PROMPT = "Triage this PR: is it ready for review, and how much attention does it need? Follow triage_guide and store the answer with set_triage."` and `DEFAULT_PREP_PROMPT = "Prepare this PR for a deep review: follow prepare_guide."`
- The triage guide holds a written rule and an example for a 1, a 3 and a 5 of each default dimension, and the controls that lower a high score (decisions 27 to 29).
- The guides follow the spec's outline ("The default triage guide", and `prepare_guide`'s row). The triage guide says a reply is not a triage: only `set_triage` fills the page; end with a one-line reply.

**Tests:** each tool's happy path and refusals through the real MCP transport as `chapters.test.ts` does; an unknown key refused; every tool answer's third-party text sanitized; the four names present in the preamble, both attach texts, the intro and `CRB_TOOLS` (one test that fails when a tool registered in `mcp/server.ts` for triage is missing from any list); a stale `set_triage` after a push answers with the new head; e2e with the fake agent: the reviewer sends the Triage request, the agent stores, the page's `GET /triage` has the analysis with no reload (assert through the page once Task 5 is in; here through the API).

- [ ] Tests first, implement, `pnpm test src/server/mcp src/server/agent src/shared/agent.test.ts`, the new spec, `verify:fast`.
- [ ] Commit `Triage tools for the agent, named wherever it is told of crb's (CAR-604)`.

### Task 4: The two prompts, in Settings

**Files:**
- Create: `src/server/overviewSettings.ts`, `src/web/settings/OverviewSection.tsx`
- Modify: `src/server/config.ts` (`overview?: { auto?: boolean; autoSince?: string; analysisPrompt?: string; prepPrompt?: string }`, merged and kept as `questions` is), `src/server/app.ts`, `src/web/settings/GlobalSettingsPage.tsx`, `docs/` where config.json's keys are listed (grep `"questions"`)
- Test: `src/server/config.test.ts`, `src/server/overviewSettings.test.ts`, `src/web/settings/OverviewSection.test.tsx`, `e2e/settings.spec.ts`

**Interfaces (Produces):** `OverviewSettings` in `src/shared/triage.ts` = `{ auto: boolean; analysisPrompt: string; prepPrompt: string; own: { analysisPrompt: boolean; prepPrompt: boolean } }` (defaults filled in); `readOverviewSettings()`, `saveOverviewSettings(change)`; `GET /api/overview-settings`, `PUT /api/overview-settings` with any of `{ analysisPrompt: string | null, prepPrompt: string | null }` (`null` or blank resets); a prompt is 1 to 8,000 characters. Web: `overviewSettingsQuery`, `saveOverviewSettings`.

The section sits beside One-tap questions (mockup 6, without the automatic toggle, which is Task 11's): two text boxes with **Reset to default** (off while it is the default), saved as that section saves, with the skill picker One-tap questions' boxes use where a prompt starts with `/`. An unreadable `config.json` is refused, not overwritten.

- [ ] Tests first (a hand-written unknown key in `overview` survives a save; a bad section is kept through another save; 8,001 characters refused; reset; the loading state held), implement, commit `Settings: the triage and preparation prompts (CAR-604)`.

### Task 5: The Overview, analyzed: line, summary, dimensions, editing

**Files:**
- Create in `src/web/triage/`: `AnalysisLine.tsx`, `Summary.tsx`, `Dimensions.tsx`, `DimensionTile.tsx`, `Editable.tsx` (a text with the pencil, Write/Preview, the person icon), `Suggestion.tsx` (the teal row), `AnalysisSkeleton.tsx`, `RunProblem.tsx`, `useTriage.ts` (query, edits, undo)
- Modify: `TriagePage.tsx`, `NotTriaged.tsx` (the prompt from settings, `markTriageAsk`), `docs/design/README.md`
- Test: a `.test.tsx` beside each, `e2e/triage-analysis.spec.ts`

**Interfaces:**
- Consumes: `TriageView`, `editTriage`, `decideTriage`, `overviewSettingsQuery`, `AgentStatus.triaging`/`triageRev`.
- Produces: `useTriage(): { view, edit(input), decide(input), undo toast }`, `Editable` and `Suggestion` for Task 6 and 9; the page's sections in the order of the spec's "Overview, analyzed".

What it shows is the spec's items 3 to 5, "Analyzing", "Errors", "Your edits and a new analysis" (mockups 1, 2, 4, 7), decision 13 to 15, 21, and these calls:
- **Analyze again** fills the review conversation's box, as Triage does (decision 24).
- While a run is out over an existing analysis, the analysis stays readable; the line shows the spinner and Stop. Skeletons only when there is nothing to show yet.
- `run: waiting` over no analysis: the panel's place holds "Waiting for your agent" with a spinner and an Ask link, not skeletons.
- `triaging` without a request counts as running.
- The `?` popup shows the examples for 1, 3 and 5 in their colours when the analysis has them, else the scale alone (decision 29).
- A failed edit puts the value back as typed in the box, with the error under it; nothing is lost.
- The page re-reads the triage when `triageRev` or `threadsRev` moves or the agent connects or leaves.

**Tests:** unit for each state above and each control; keyboard (a tile opens with Enter, the `?` popup by focus, a score by arrow keys as a radio group); hostile Markdown in details renders inert; e2e: Triage → fake agent stores → the page fills without a reload; each loading state with `expectLoadingThen`; edit a score, reload, kept; analyze again with another score, the suggestion with its reason, Accept, and Dismiss in another test; a failed turn and a finished one with nothing stored; a push while analyzed shows "older push"; 360px: three tiles a row, no sideways scroll, targets ≥ 40px; six dimensions start a second row on desktop; nothing above Quick Review jumps when an edit saves.

- [ ] Tests first, implement, screenshots of mockup frames 1, 2 and 4 at 1280 and 360 px into the report's folder, compared with the mockup.
- [ ] Commit `Overview: the analysis, its dimensions, edits and suggestions (CAR-604)`.

### Task 6: Evidence and its sources

**Files:**
- Create in `src/web/triage/`: `EvidenceColumns.tsx`, `EvidenceItem.tsx`, `SourceChip.tsx`, `sourceTarget.ts` (a `Source` to what its chip opens)
- Modify: `TriagePage.tsx`, `src/server/triage/review.ts` if a chip needs a fact resolved by the server (an artifact's thumbnail URL, a check's URL, a comment's thread): then on `TriageView` as `sourceLinks: Record<string, …>` keyed by the source's JSON
- Test: beside each; `e2e/triage-evidence.spec.ts`

Spec's item 6, calls 5 and 17, decision 8; mockups 1 and 4. Chips: an artifact opens it in Files changed (thumbnail for an image), a file its lines there, a check its CI details, a quote expands, a comment its thread on Details, a link a new tab. A source of an older push opens at that patch set, else the current diff with the "older push" mark. Evidence with no source: the yellow flag "No source". Remove with an undo toast; an add-back row. An empty side reads "Nothing found" only once the analysis is in.

**Tests:** each kind's target; a `javascript:` link never becomes an href; an image from the description loads as the PR's own images do (the existing proxy or attributes); remove, undo, reload; e2e opening a file source lands on its lines, an artifact source on the artifact; phone stacks the columns.

- [ ] Tests first, implement, commit `Overview: evidence with its sources (CAR-604)`.

### Task 7: A preset's triage

**Files:** Modify `src/shared/preset/file.ts` (and its tests), `src/server/preset/apply.ts`, `status.ts`, `src/server/session.ts` (the store handed over), `scripts/gallery/` and its README, `docs/` where the preset format is described; `e2e/preset.spec.ts`.

Spec: "A preset's triage", decision 23. `triage` on a patch set: `{ agent, analysis, edits?, path? }`; `PRESET_LIMITS.fileBytes` 256 KiB. Ids the preset gives for evidence and asks are names inside the preset: applying mints ULIDs and maps `edits`' targets through them. A source that fails drops that patch set's triage whole, named in the banner.

**Tests:** Reset with a triage restores it (hand edits made since are gone); without one the new review has none; a failed source dropped whole and named; a second analysis on patch set 2 carries the first's edits; every event tagged `details.preset`; a file of 257 KiB refused.

- [ ] Tests first, implement, commit `Presets: a patch set's triage (CAR-604)`.

---

## Step 3: Send Back, Prepare For Review and Snooze

### Task 8: Posting the asks

**Files:**
- Create: `src/shared/asksBody.ts`, `src/server/triage/post.ts`
- Modify: `src/server/triage/review.ts`, `bodies.ts`, `src/server/app.ts` (`POST /triage/path`), `src/server/session.ts`, `src/web/api.ts`, `docs/product-rules.md` ("Writing to GitHub")
- Test: `src/shared/asksBody.test.ts`, `src/server/triage/post.test.ts`, `routes.test.ts`

**Interfaces (Produces):**
- `asksBody(asks: readonly { text: string }[]): string`: the asks as a numbered list, each through `escapeTags`; the page's Preview renders exactly this.
- `POST /api/r/:id/triage/path` body `{ head, path, asks?: { id, text }[], clientId? }` → `{ view: TriageView; review?: { url?: string }; handoffFailed?: string; asked?: true }`. `quick`: as step 1. `send-back`: at least one ask, else 400; posts Request changes, hands the turn to the author. `prepare`: posts a Comment when there are asks, keeps the turn; then `askReview(prepPrompt, { chaptersAsk })`. A resend with the same `clientId` never posts twice (`tri.<ulid>`, minted by the page). The order of writes is the spec's "A post".
- A merged or closed PR refuses `send-back` and `prepare` with asks. One's own PR: GitHub refuses a Request changes; the page's button is off there with a tooltip, the server passes GitHub's refusal on.
- `settlePosts()`: a post with no `triage-posted` and none running here is looked for on GitHub and settled, started by a read and never awaited by it; the ref moves, so the page re-reads.

**Tests:** one Request changes review with the edited asks, escaped (`<script>`, a closing comment marker, `@mention` as other comments do); a double press and a resend after a lost answer post once; crb stopped after GitHub took it settles to posted without a second post, and to `failed` when it never landed; a definite refusal records `failed` and leaves the landing; Prepare with no asks posts nothing and asks the agent; Prepare over the reviewer's Approve dismisses it as a Comment does; turn hand-offs as the verdict card's default; the preparation question isn't lost when no agent is connected (it waits).

- [ ] Tests first, implement, commit `Triage: Send Back and Prepare post the asks once (CAR-604)`.

### Task 9: Ask the author, and the four buttons

**Files:**
- Create in `src/web/triage/`: `AskBox.tsx`, `AskBubble.tsx`, `PathButtons.tsx`, `SnoozeButton.tsx`
- Modify: `QuickReview.tsx` (folded into `PathButtons`), `TriagePage.tsx`, `src/web/home/RowActions.tsx` (export the snooze panel), the toast store if a toast must outlive the navigation to Home
- Test: beside each; `e2e/triage-paths.spec.ts`

Spec's items 7 and 8, "Overview before an analysis", "Send Back, Prepare For Review and Snooze", decisions 14, 16 to 20 and 22, calls 9, 10, 19 to 23; mockups 1, 2, 3 and 4. A bubble whose ask names a dimension carries a chip with that dimension's name and shown score beside the agent's reason; it is never posted (decision 28). The agent never recommends Snooze. With the agent's recommendation from an older push the "Suggested" mark stays off. A typed but unsaved ask counts: pressing a path saves it first (it is on the page). The buttons keep their place in every state.

**Tests:** unit for each button's second line, off states and tooltips (no asks, no agent, merged, one's own PR, a post in doubt shows "Posting"); e2e: add, edit in place, remove with undo, reload; Preview equals the posted body; Send Back posts once, lands on Home with the toast and its GitHub link, and the row is in Waiting on others; reopened, the Overview shows "Sent back"; a refused post keeps the page, the error and the box; Prepare with and without asks lands on Files changed, the chapters strip busy; Quick Review as in step 1; Snooze each choice, then Home; as of a cutoff only Quick Review; the phone layout (48px buttons, no sideways scroll).

- [ ] Tests first, implement, screenshots of mockup 3's frames, commit `Overview: ask the author, then send back, prepare, skim or snooze (CAR-604)`.

---

## Step 4: Home and automatic analysis

### Task 10: Home's slot, Analyze, and the queue

**Files:**
- Create: `src/server/triage/queue.ts`, `src/server/home/triageSlots.ts`, `src/web/home/TriageSlot.tsx`
- Modify: `src/server/home/started.ts` (the ref in its `for-each-ref`), `src/server/home/routes.ts`, `src/server/serve.ts` (wires the queue to the registry), `src/server/session.ts` / `registry.ts` as needed, `src/web/home/PrRow.tsx`, `homeApi.ts`
- Test: `queue.test.ts`, `triageSlots.test.ts`, `routes.test.ts`, `TriageSlot.test.tsx`, `e2e/triage-home.spec.ts`

**Interfaces (Produces):**
- `TriageSlot` in `src/shared/home.ts` = `{ state: "none" | "queued" | "waiting" | "running" } | { state: "failed"; error: string } | { state: "done"; path: Path; reason: string; score: Score; older: boolean }`, a run over an older analysis being the run.
- `GET /api/home/triage` → `{ slots: Record<string, TriageSlot> }` by `owner/repo#number`, for the PRs Home knows and the viewer didn't author; local reads only, memoized by the ref tips (GitDB 17). The page polls it every 5 s while any slot is queued, waiting or running, else with Home's own refresh.
- `POST /api/home/triage/analyze` `{ prs: [{ owner, repo, number }] }` → 202 with the slots.
- `TriageQueue`: `add(pr, { by: "human" | "auto"; endAfter: boolean; front?: boolean })`, `stateOf(prKey)`, `close()`. One at a time, machine-wide (the claim-file pattern `src/server/agent/claim.ts` uses). A run: open the review (never a patch set), start the configured agent when none is connected, `askReview(analysisPrompt, { triage })`, wait for the analysis, the turn's end or the agent's going, then go on. `endAfter`: the agent this run started is detached once stored or ended, unless a page of the review is open. A single Analyze: `front`, `endAfter: false` (decision 3); several at once and automatic ones: `endAfter: true`.
- With no agent configured, Analyze still queues the question (call 24) and its slot reads waiting; the queue doesn't block on it.

The slot is the row's last column, the same width in every state and absent (blank, same width) on one's own PRs; spec's "Home" and mockup 5. On a phone it sits in the meta line. Press targets as the row's other actions; the slot's press never opens the row.

**Tests:** the queue one at a time across two queues (two servers); a failed open doesn't stop the next; the agent detached after storing with no page open, kept with one; the slots for each state and memoized (no git call when no tip moved: `spawn-count`); no triage ref makes a review "started"; own PRs never analyzed even when asked; e2e the slot through none, queued, running, done, older push, failed, with the spinner until the read answers and no row part moving.

- [ ] Tests first, implement, commit `Home: each PR's triage, and Analyze (CAR-604)`.

### Task 11: Automatic analysis

**Files:**
- Create: `src/server/triage/auto.ts`
- Modify: `src/server/overviewSettings.ts` and its routes (`auto`), `src/server/serve.ts`, `src/web/settings/OverviewSection.tsx`, `docs/faq.md`
- Test: `auto.test.ts`, `overviewSettings.test.ts`, `OverviewSection.test.tsx`, `e2e/triage-auto.spec.ts`

Spec: decision 2 and 12, calls 8, 15, 16, "The automatic queue", mockup 6. `PUT /api/overview-settings` takes `auto: boolean`; turning it on records the backlog as skipped before any poll queues anything; the section then offers **Analyze the N waiting**, which adds them (`human`, `endAfter: true`) and goes. No poll while it is off. The poll's failure is logged once and retried at the next one. Off without a configured agent, with a line saying so. FAQ: "Why didn't my PRs get analyzed?" and what it costs.

**Tests** (fake clock): nothing read or queued while off; the backlog skipped, a new PR queued, a new push on a backlog PR queued; one try per head across a restart and after a failure; own PRs, snoozed PRs and PRs that stopped waiting skipped; the note pruned; never posts and never records a path; turning it off drops what is queued and lets the running one end.

- [ ] Tests first, implement, commit `Automatic analysis of new PRs, off by default (CAR-604)`.

---

## Step 5: after a push

### Task 12: Since you sent it back

**Files:**
- Create: `src/web/triage/SinceSentBack.tsx`
- Modify: `src/server/triage/review.ts` (`previousAsks` checked against the last post's asks), `src/server/mcp/triageTools.ts`, `src/server/triage/guide.md`, `DimensionTile.tsx`, `TriagePage.tsx`, the "Sent back" line
- Test: `review.test.ts`, `src/server/mcp/triage.test.ts`, `SinceSentBack.test.tsx`, `e2e/triage-after-push.spec.ts`

Spec: "After a push", mockup 7. The section comes first once the head moved past a posted Send Back; before the new analysis it lists the asks with a neutral "not checked yet" mark, not a red one. `set_triage` on a head after a Send Back must report every posted ask: a missing one is refused by name. Each status names its source chips as evidence does. A tile shows ↑ or ↓ with the old score, its accessible text "was 3".

**Tests:** each status; a missing ask refused; an unknown ask refused; a second Send Back replaces the first; the arrows only when the score shown differs, by the reviewer's values where edited; e2e the whole round: Send Back, push, analyze, the section, a second Send Back.

- [ ] Tests first, implement, commit `Overview: what became of each ask after a push (CAR-604)`.

---

### Task 13: Docs, the gallery case, the invariant end to end

**Files:** `docs/product-rules.md` ("Triage is the reviewer's"), `docs/faq.md`, `docs/design/README.md`, `docs/gitdb-design-principles.md` if it lists the refs, `e2e/triage-invariant.spec.ts`, `e2e/design.spec.ts` (its screenshots, if pages are listed there), `scripts/gallery/` (a case, not pushed), `e2e/shard-durations.json` untouched.

- `e2e/triage-invariant.spec.ts`: an analysis, every recommendation, every edit and every path leave each line's state and the coverage count unchanged; the size on the Overview equals Files changed's; the page is reachable by keyboard from top to bottom; no sideways scroll at 360px with the longest texts every limit allows.
- The gallery case (`scripts/gallery/README.md`): a PR with before/after artifacts and a test, whose preset holds a triage on patch set 1 with hand edits, a posted-looking path left out, and a second on patch set 2 with one suggestion. Written locally; the coordinator pushes it.

- [ ] Commit `Triage: docs, a gallery case, the invariant end to end (CAR-604)`.
