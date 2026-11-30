# Attention set Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each open PR has an attention set (who holds its turn, with a reason), computed from GitHub's review requests and reviews. Home gets a Your turn section and shows the set on every row. Hand-offs go through a Next line on the verdict card and through Pass to… (which replaces Waiting on). Agents read the set through the MCP.

**Architecture:** Home's details query also reads review-request events and reviews with a summary flag. A pure fold (`src/server/attention/fold.ts`) turns those facts into the set. The set replaces `Turn` on every `HomeRow` and is served on its own for the review page and the MCP. Hand-off writes are REST `requested_reviewers` POST/DELETE (`src/server/attention/handoff.ts`). They run after a verdict posts and from a new Pass route, and a failed write is a notice, never a lost review.

**Tech Stack:** Fastify, gh CLI, React, TanStack Query, Tailwind, Vitest, Playwright, fake gh (`test/fake-gh`).

**Spec:** `docs/superpowers/specs/2026-11-12-attention-set-design.md` (approved 2026-11-29). Executors read it with this plan.

## Global Constraints

- No assignees anywhere: assignment events are ignored, and carbonless never assigns or unassigns (spec, "Follow-up: assignees").
- Bots never join the set and their events are ignored. Logins compare case-insensitively (`sameLogin`, `src/server/home/facts.ts`).
- An open PR's set is never empty: the author is the default holder. A merged or closed PR's set is `[]`.
- Only Approve, Request changes, or a Comment with a non-empty body hands off. Replies and single inline comments (COMMENTED, empty body) don't.
- Writes to GitHub happen only on an explicit press (the verdict's send, Pass's Send). Add them to `docs/product-rules.md` "Writing to GitHub" and to CLAUDE.md's list (Task 9).
- No new git refs. `pr-waiting-on` events are still parsed (old data) but ignored, and never written again.
- Principle 5: Next line and Pass to… work at 360px, 40px taps; the picker is the existing phone sheet. Principle 6: avatars and icons, reasons in tooltips. Principle 8: avatars show a spinner while a repo's facts load, never an empty set.
- Reason texts (exact): `review requested by {by}`, `review re-requested by {by}`, `kept their turn` (self-request), `changes requested by {p}`, `{p} commented`, `approved by {p}`, `{p} reviewed` (a dismissed review), `approved, merge`, `request review` and `nobody else` (the default author alone), `author` (the default author beside other holders; since null unless an event put them there; coordinator, fix round 1 of brief 01), `draft`, `review requested` (seeded by the invariant, since unknown). A team holder's reason is the same text with the team as the holder.
- Text from GitHub (logins, team names) is data: rendered as React text, never HTML, and passed to `gh` only as a JSON body or a checked argument.

## Review Focus

1. **A reviewer approves while another reviewer is still requested.** The set must be that reviewer plus the author, and the approver's Next line must not withdraw the other reviewer. Pinned in Task 2 (fold) and Task 5 (`planHandoff` withdraws only chips the viewer removed).
2. **Sending a verdict twice (a resend after an unknown outcome).** The hand-off writes must not run twice, and must still finish on a resend whose first try failed half-way. Pinned in Task 5 (`VerdictRecord.handedOff`).
3. **A truncated timeline (more than the window's events).** Pending requests GitHub lists are still in the set, and the set is never empty. Pinned in Task 2.
4. **A PR whose author left GitHub (`ghost`), or a deleted requested reviewer.** The fold doesn't crash, and the author's chip still shows. Pinned in Task 2.
5. **Pass with the line left as it was.** No-op writes are skipped: no requests are re-sent except the author's re-send of pending ones. Pinned in Task 5.

---

### Task 1: Read attention facts from GitHub (and serve them from the fake gh)

**Files:**
- Modify: `src/server/home/facts.ts` (PrFacts), `src/server/home/prFacts.ts` (PR_FIELDS, mapPrNode)
- Modify: `test/fake-gh/scenario.ts` (homePr, timeline node helpers)
- Test: `src/server/home/prFacts.test.ts`

**Interfaces:**
- Produces, in `src/server/home/facts.ts`:
  ```ts
  export type ReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  export type AttentionEvent =
    | { type: "requested"; who: string; team: boolean; by: string; byBot: boolean; at: string }
    | { type: "request-removed"; who: string; team: boolean; by: string; byBot: boolean; at: string }
    | { type: "review"; by: string; byBot: boolean; state: ReviewState; summary: boolean; at: string };
  // on PrFacts:
  /** Review-request events and submitted reviews, oldest first (the last ATTENTION_WINDOW). */
  attentionEvents: AttentionEvent[];
  /** Each reviewer's latest review state (latestReviews), by lowercased login; the author never. */
  opinions: Record<string, ReviewState>;
  ```
  A team's `who` is `org/slug`. A requested reviewer of type Mannequin counts as a user.
- Produces, in `test/fake-gh/scenario.ts`: `homePr` takes `requestEvents?: { who: string; by: string; at: string; removed?: boolean; team?: boolean; byBot?: boolean }[]`, and each `reviews[]` entry takes `body?: string` (default `""`).

- [ ] **Step 1: Write the failing tests** in `prFacts.test.ts`:
  - `"maps review-request events and reviews into attentionEvents, oldest first"`: a node built with `homePr({ requestEvents: [{ who: "alice", by: "dana", at: T1 }, { who: "alice", by: "dana", at: T3, removed: true }], reviews: [{ login: "bob", state: "COMMENTED", at: T2, body: "why?" }] })`, run through `mapPrNode`, gives `attentionEvents` equal to `[requested alice by dana T1, review bob COMMENTED summary:true T2, request-removed alice T3]`.
  - `"a review with an empty body has summary false"`.
  - `"a team request event names org/slug and team true"`.
  - `"a bot's review is marked byBot"` (`__typename: "Bot"` or a login ending `[bot]`).
  - `"opinions holds each reviewer's latest state, never the author's"`.
  - `"events with a missing actor or bad time are skipped, never thrown"`.
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/server/home/prFacts.test.ts`. Expected: FAIL (`attentionEvents` undefined).
- [ ] **Step 3: Implement.** Add a second aliased connection to PR_FIELDS: `attention: timelineItems(last: ATTENTION_WINDOW, itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, PULL_REQUEST_REVIEW])`, with `createdAt`, `actor { __typename login }` and `requestedReviewer` (User, Mannequin, Team) on the request events, and `submittedAt state body author { __typename login }` on reviews. Set `export const ATTENTION_WINDOW = 50`, then measure a 20-PR batch's `rateLimit.cost` before and after on carbonless-scratch. Record both numbers in the report. If the cost goes up by more than one point, lower the window and say so. Map the connection in `mapPrNode`, skipping PENDING reviews. Extend `homePr` so it serves the same nodes under `attention`, in time order.
- [ ] **Step 4: Run them to see them pass.** Run `pnpm test src/server/home/prFacts.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `git commit --only -m "home: read review-request events and review summaries (CAR-47)" -- <files>`.

### Task 2: The fold

**Files:**
- Create: `src/shared/attention.ts` (types, reason text), `src/server/attention/fold.ts`
- Test: `src/server/attention/fold.test.ts`

**Interfaces:**
- Consumes: `PrFacts`, `AttentionEvent` (Task 1).
- Produces, in `src/shared/attention.ts`:
  ```ts
  export type AttentionKind = "requested" | "rerequested" | "kept" | "changes-requested" | "commented"
    | "approved" | "reviewed" | "merge" | "request-review" | "nobody-else" | "author" | "draft" | "pending";
  export interface AttentionHolder {
    login: string;          // GitHub's spelling; `org/slug` for a team
    kind: AttentionKind;
    reason: string;         // the exact text from Global Constraints
    since: string | null;   // ISO; null when unknown (seeded, or the default author with no event)
    team?: true;
  }
  export type Opinion = "requested" | "approved" | "changes-requested" | "commented" | "dismissed";
  /** One PR's set and what a Next line needs. */
  export interface PrAttention {
    holders: AttentionHolder[];          // [] when merged or closed
    author: string;
    /** Everyone requested or who reviewed (not the author, not bots), with their latest opinion. */
    reviewers: { login: string; opinion: Opinion; team?: true }[];
    state: "OPEN" | "MERGED" | "CLOSED";
    draft: boolean;
  }
  ```
- Produces, in `src/server/attention/fold.ts`: `export function foldAttention(pr: PrFacts): PrAttention`. This is the same for every viewer: ordering the viewer first is the page's job.

- [ ] **Step 1: Write the failing tests** in `fold.test.ts`. There is one test per row of the spec's "Examples" table, with its expected `holders` (login and kind) exactly as the table says. "Bob keeps himself" is a `requested` event by bob for bob after his comment, giving kind `kept`. The withdrawn-request row gives the author with kind `nobody-else`. Also:
  - `"merged and closed give no holders"`, `"a draft gives the author alone, kind draft, even with requests pending"`.
  - `"a request the author makes takes the author out"`, `"a request by a reviewer for someone else leaves the author as is"`.
  - `"a Comment without a summary doesn't hand off; with one it does"`.
  - `"the author's own review changes nothing"`.
  - `"bots' events are ignored and a requested bot never holds"`.
  - `"a pending request missing from a truncated window is seeded, kind pending, since null"` (invariant). The same goes for a pending team request (`team: true`).
  - `"the last holder leaving gives the author: request review when nobody was ever asked, else nobody else"`.
  - `"the author holds as merge when every non-bot reviewer approved and nothing is pending"`.
  - `"logins match case-insensitively"`, `"a ghost author still holds the default"`.
  - `"reviewers lists opinions: requested, approved, changes-requested, commented, dismissed"`.
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/server/attention/fold.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `foldAttention`.** The algorithm, in order:
  ```
  closed/merged → holders []
  draft → [author: draft, since null]
  holders: ordered map by lowercased login, starting as {author} (the default holder: the author
           holds from the start and leaves only by their own request; spec anti-goal "a turn lost as
           a side effect"; review of brief 01, M2)
  for e of attentionEvents (oldest first), skipping byBot and bots as `who`:
    requested:  set who = (by==who ? kept : seen-before(who) ? rerequested : requested, by, at)
                if by is the author and who isn't: delete author
    request-removed: delete who
    review by p ≠ author, hands off (APPROVED | CHANGES_REQUESTED | COMMENTED with summary | DISMISSED):
                delete p; set author = (approved | changes-requested | commented | reviewed, by p, at)
  seed every pr.requested user/team missing from holders: kind pending, since null
  after every event and at the end, empty → author: request-review if no request event and no
          reviewer ever, else nobody-else; since = the last leaving event's time, else null
  author holds and every non-bot reviewer's opinion is approved and nothing pending → author kind merge
  ```
  "seen-before(who)" means `who` had an earlier request event or review in the window. The reason text comes from one `reasonText(kind, by)` in `src/shared/attention.ts`.
- [ ] **Step 4: Run them to see them pass.** Run `pnpm test src/server/attention/fold.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** as `"attention: fold the set from GitHub facts (CAR-47)"`.

### Task 3: Home rows carry the set; Your turn section; Waiting on removed (server)

**Files:**
- Modify: `src/shared/home.ts`, `src/shared/homeSections.ts`, `src/server/home/sections.ts`, `src/server/home/homeService.ts`, `src/server/home/inbox.ts`, `src/server/home/routes.ts` (`parseAnnotationOp`), `src/server/home/search.ts` (if it reads `hidden: "waiting"`)
- Test: `src/server/home/sections.test.ts`, `src/server/home/homeService.test.ts`, `src/server/home/inbox.test.ts`, `src/shared/homeSections.test.ts`

**Interfaces:**
- Consumes: `foldAttention`, `PrAttention` (Task 2).
- Produces:
  - `SectionId` gains `"turn"`, which comes first in `SECTION_IDS`.
  - `HomeRow.turn: Turn` is replaced by `HomeRow.attention: PrAttention`. The `Turn` type, `turnOf` and `turnWithWaiting` are deleted.
  - `HomeRow.people` also covers every holder and every `attention.reviewers` login.
  - `Annotations.waiting`, `AnnotationOp {op:"wait"}` and `hidden: "waiting"` are deleted. `{op:"wake"}` clears the snooze only.
  - `HomeService.attentionOf(owner: string, repo: string, number: number): Promise<PrAttention>`. It uses cached facts younger than `DETAILS_MAX_AGE_MS`, else reads the PR's facts with `fetchPrDetails` and caches them like a refresh would.
  - `HomeService.refreshPr(owner: string, repo: string, number: number): Promise<void>`. It re-reads one PR's facts now (used after a hand-off).

- [ ] **Step 1: Write the failing tests.**
  - `homeService.test.ts`, `"an open PR whose set holds the viewer is in Your turn, whatever its role"`: the viewer as author with a changes-requested review, and as a requested reviewer, both give `section: "turn"`.
  - `"a team request that includes the viewer stays in Up for grabs"`.
  - `"closed rows have no holders"`.
  - `inbox.test.ts`, `"old pr-waiting-on events are ignored when folded"`: an event list with `pr-waiting-on` then `pr-note` folds to `{ note }` only.
  - `"wake writes only a snooze clear"`.
  - `homeSections.test.ts`, `"Your turn comes first"`.
  - `routes.test.ts`, `"a wait op is refused as invalid"` (400).
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/server/home src/shared/homeSections.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `#row`, `attention = foldAttention(pr)`. The section is `"turn"` when `pr.state === "OPEN"` and a non-team holder is the viewer, else `sectionOf(...)`. Delete the waiting code paths (`waitsOnViewer`, `waitHolds`, the `waiting` branch of `hiddenReason` and `wokeOf`). Keep `pr-waiting-on` in `src/server/review/events.ts`'s parser so old refs still read. Fix every type error the `Turn` removal causes in the server.
- [ ] **Step 4: Run them to see them pass.** Run `pnpm test src/server/home src/shared/homeSections.test.ts`. Expected: PASS. Also run `pnpm typecheck`: the server compiles, and the web errors left over are Task 4's.
- [ ] **Step 5: Commit** as `"home: rows carry the attention set; Your turn; waiting on removed (CAR-47)"`.

### Task 4: Home page: Your turn, row avatars, Waiting on gone

**Files:**
- Create: `src/web/attention/HolderAvatars.tsx`
- Modify: `src/web/home/PrRow.tsx` (TurnCell → HolderAvatars), `src/web/home/Section.tsx` (Your turn title and icon), `src/web/home/RowActions.tsx` (remove WaitPanel and the `wait` action, keep `PersonInput` exported for Task 6), `src/web/home/HomePage.tsx`, `src/web/home/homeApi.ts`, `src/web/home/testing.tsx`
- Test: `src/web/home/HomePage.test.tsx`, `src/web/home/RowActions.test.tsx`, `src/web/attention/HolderAvatars.test.tsx`, `e2e/home.spec.ts`

**Interfaces:**
- Consumes: `HomeRow.attention`, `SectionId "turn"` (Task 3).
- Produces: `HolderAvatars(props: { holders: AttentionHolder[]; people: Record<string, Person>; viewer: string; max?: number /* 3 */ })`. The viewer comes first, ringed in `accent`. Past `max` it shows "+N". Each avatar has a `Tooltip` reading `{login} · {reason} · <RelativeTime since>` (no time when `since` is null), and an accessible name `"{login}: {reason}"`. Task 7 reuses it.

- [ ] **Step 1: Write the failing tests.**
  - `HolderAvatars.test.tsx`, `"viewer first and ringed, +N past three, tooltip with reason and time"`.
  - `HomePage.test.tsx`, `"Your turn lists the viewer's rows first with their role icon"`, which needs an accessible name of "Your PR" or "Reviewing", each with a tooltip.
  - `"a row's holders show where the Turn cell was"`.
  - `"while a repo loads, its rows' holder slots show a spinner, not an empty set"`, using a held repo answer.
  - `"a snoozed row in Your turn folds and the section's footer counts it"`.
  - `RowActions.test.tsx`: `"no Waiting on action"`. Delete the WaitPanel tests.
  - `e2e/home.spec.ts`: replace `"waiting on someone hides the row…"` with `"Your turn holds the PR the viewer must act on; avatars name who holds each row"`, with the desktop and phone projects.
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/web/home src/web/attention`. Expected: FAIL.
- [ ] **Step 3: Implement.** Your turn's heading uses an icon and the text "Your turn". In it, a row shows a role icon (author or reviewer) next to the title. The phone row keeps the avatars on its second line.
- [ ] **Step 4: Run them to see them pass.** Run `pnpm test src/web/home src/web/attention`, then `pnpm test:e2e e2e/home.spec.ts -g "Your turn"`. Expected: PASS on both projects.
- [ ] **Step 5: Commit** as `"home: Your turn section and holder avatars; Waiting on removed (CAR-47)"`.

### Task 5: Hand-off writes (server): plan, apply, Pass route, after a verdict

**Files:**
- Create: `src/server/attention/handoff.ts`, `src/server/attention/routes.ts`
- Modify: `src/server/gh.ts` (three calls), `src/server/verdict.ts` (settle), `src/shared/types.ts` (VerdictRequest, VerdictAnswer), `src/server/app.ts` (register routes), `test/fake-gh/gh.mjs` and `test/fake-gh/scenario.ts` (REST `requested_reviewers` and `pulls/<n>`)
- Test: `src/server/attention/handoff.test.ts`, `src/server/attention/routes.test.ts`, `src/server/verdictWrites.test.ts` (or wherever `submitVerdict` is tested)

**Interfaces:**
- Consumes: `PrAttention` (Task 2), `HomeService.attentionOf` and `refreshPr` (Task 3).
- Produces, in `src/server/gh.ts`:
  ```ts
  export async function fetchPullRequests(ref: PrRef): Promise<{ author: string; users: string[]; teams: string[] }>; // REST GET pulls/<n>: user.login, requested_reviewers, requested_teams (org/slug)
  export async function requestReviewers(ref: PrRef, users: string[], teams: string[]): Promise<void>;        // POST …/requested_reviewers
  export async function removeRequestedReviewers(ref: PrRef, users: string[], teams: string[]): Promise<void>; // DELETE …/requested_reviewers
  ```
  These go through `runWrite` with JSON bodies (`{reviewers, team_reviewers}`). A refusal is a `WriteRefusedError` carrying GitHub's message.
- Produces, in `src/server/attention/handoff.ts`:
  ```ts
  export interface HandoffPlan { withdraw: string[]; request: string[] } // users or org/slug; a re-send is in both
  export function planHandoff(p: {
    viewer: string; author: string;
    holders: string[];        // the set's logins before the send
    pending: string[];        // GitHub's pending requests now (users and teams)
    next: string[];           // the Next line
    afterReview: boolean;     // a review just posted (it dropped the viewer's own request)
  }): HandoffPlan;
  export async function applyHandoff(ref: PrRef, plan: HandoffPlan): Promise<string | null>; // null, or GitHub's message of the first refused write; withdraws run first
  export async function passTurn(deps: HandoffDeps, ref: PrRef, viewer: string, next: string[]): Promise<{ attention: PrAttention; failed?: string }>;
  ```
  Rules for `planHandoff`, which are the spec's tables made exact:
  - The author is never written: they are on the line only as the locked default.
  - `request` = users and teams on the line, not the author, that are not pending.
  - The viewer on the line after a review (keeping their turn) is always in `request`.
  - When the viewer is the author, every line entry already pending goes into both `withdraw` and `request` (re-send, so the event is the author's).
  - `withdraw` also gets every holder or pending reviewer that was on the set and is not on the line, but only the viewer themself or chips the viewer removed. Concretely, that's `holders ∩ pending − next`, plus the viewer when pending and not on the line.
  - Nothing else is ever withdrawn.
- Produces, in `src/shared/types.ts`: `VerdictRequest.next?: string[]` (absent: no hand-off writes) and `VerdictAnswer.handoffFailed?: string`.
- Produces, in `src/server/attention/routes.ts`:
  - `GET /api/attention/:owner/:repo/:number` → `PrAttention`
  - `POST /api/attention/:owner/:repo/:number/pass` with body `{ next: string[] }` → `{ attention: PrAttention; failed?: string }`
  - Both check the PR with `validOwnerRepo` and `NUMBER`. `next` holds at most 20 entries, each a GitHub login or `org/slug` pattern, else 400.

- [ ] **Step 1: Write the failing tests.**
  - `handoff.test.ts`: one test per row of the spec's Pass to… table, plus Review Focus 1 and 5:
    - `"a reviewer approving with another reviewer pending withdraws nobody"`
    - `"the author handing to an already-pending reviewer withdraws and re-requests them"`
    - `"a reviewer removing themselves withdraws their own request"`
    - `"a reviewer keeping their turn after a review re-requests themselves"`
    - `"an unchanged line plans no writes for a reviewer"`
    - `"the author is never in a plan"`
  - `"applyHandoff returns GitHub's message on a refused request and still runs the rest"`, with the fake gh's `failNext` on `requested_reviewers`.
  - `routes.test.ts`: `"pass rejects an empty or oversized next"`, `"pass writes and answers the refreshed set"`.
  - Verdict tests:
    - `"a verdict with next runs the hand-off after the review posts"`.
    - `"a refused hand-off leaves the review posted and answers handoffFailed"`.
    - `"a resend after the review landed runs the hand-off once"` (Review Focus 2: `VerdictRecord.handedOff`).
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/server/attention src/server/verdict`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `settle`, after the withdraw step, when `req.next` is present and the record isn't `handedOff`:
  1. `fetchPullRequests`.
  2. `attentionOf` for holders.
  3. `planHandoff` with `afterReview: true`.
  4. `applyHandoff`.
  5. Remember `handedOff: true` with the message.
  6. `refreshPr`.

  `passTurn` does the same with `afterReview: false`. The fake gh's POST and DELETE change the PR's `reviewRequests` (Home node and review PR alike). They also append `ReviewRequestedEvent` / `ReviewRequestRemovedEvent` timeline nodes whose actor is the scenario's viewer, and honour `failNextFor("requested_reviewers")`.
- [ ] **Step 4: Run them to see them pass.** Run `pnpm test src/server/attention src/server/verdict`. Expected: PASS.
- [ ] **Step 5: Commit** as `"attention: hand-off writes after a verdict and from Pass (CAR-47)"`.

### Task 6: The Next line on the verdict card

**Files:**
- Create: `src/web/attention/NextLine.tsx`, `src/web/attention/attentionApi.ts`
- Modify: `src/shared/attention.ts` (pre-fill), `src/web/verdict/VerdictCard.tsx`, `src/web/threads/threadWrites.ts` (`submitVerdict` carries `next`, surfaces `handoffFailed`), `src/web/files/SyncNotices.tsx` or the existing still-stands notice (yellow notice)
- Test: `src/shared/attention.test.ts`, `src/web/attention/NextLine.test.tsx`, `src/web/verdict/VerdictCard.test.tsx`, `e2e/verdict.spec.ts` (or the spec that covers the verdict card)

**Interfaces:**
- Consumes: `PrAttention`, the attention routes, and `VerdictRequest.next` (Tasks 2 and 5). It also uses `PersonInput` from `RowActions.tsx`, which this task moves to `src/web/attention/PersonInput.tsx`.
- Produces:
  ```ts
  // src/shared/attention.ts
  export function nextPrefill(a: PrAttention, viewer: string, mode: "review" | "pass"): {
    logins: string[];    // on the line, in order
    locked: string[];    // shown, can't be removed (the author after a reviewer's review; the author when they hold and a reviewer passes)
    disabled: string[];  // offered but greyed with a tooltip (the author for a reviewer's Pass: "Hand back with a review")
  };
  // src/web/attention/attentionApi.ts
  export function useAttention(owner: string, repo: string, number: number): UseQueryResult<PrAttention>;
  export function passTurn(owner: string, repo: string, number: number, next: string[]): Promise<{ attention: PrAttention; failed?: string }>;
  // src/web/attention/NextLine.tsx
  export function NextLine(props: { attention: PrAttention | undefined; viewer: string; mode: "review" | "pass";
    value: string[]; onChange: (next: string[]) => void; people: Record<string, Person> }): JSX.Element;
  ```
  Pre-fill rules:
  - **The viewer is the author:** every reviewer whose opinion isn't `approved`.
  - **Review mode, the viewer is not the author:** the current holders minus the viewer, plus the author, locked. Per the spec's examples, other pending reviewers stay on the line (my call; see Notes).
  - **Pass mode, the viewer is not the author:** the holders minus the viewer, with the author locked if present and disabled if not.
  - **Teams:** a team appears as its own chip.
  - **An empty line:** in review mode it shows the author's own chip, locked, because the set is never empty. In pass mode, Send is disabled.

- [ ] **Step 1: Write the failing tests.**
  - `attention.test.ts`: one test per pre-fill rule:
    - `"author pre-fill: every reviewer who hasn't approved, dismissed approvals included"`
    - `"reviewer review pre-fill: author locked, other pending reviewers kept, viewer off"`
    - `"reviewer pass: author disabled when not a holder"`
  - `NextLine.test.tsx`:
    - `"chips remove, Add opens the people picker, locked chips have no remove"`
    - `"while attention loads the line shows a spinner, never an empty line"`
  - `VerdictCard.test.tsx`:
    - `"sending a verdict sends the line as next"`
    - `"a handoffFailed answer shows a yellow notice with GitHub's message, the review shown as posted"`
  - e2e: `"the verdict card's Next line hands the PR to the author; Home shows it in their set"`, on desktop and phone.
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/shared/attention.test.ts src/web/attention src/web/verdict`. Expected: FAIL.
- [ ] **Step 3: Implement.** The line sits above the verdict buttons on both the Final Verdict tab and the Files end card. Each chip is a 40px tap target on a phone. The line's value resets to the pre-fill whenever `attention` changes, unless the reviewer has already edited it.
- [ ] **Step 4: Run them to see them pass.** Run the same unit tests, then the e2e test by `-g`. Expected: PASS.
- [ ] **Step 5: Commit** as `"verdict: Next line hands off on send (CAR-47)"`.

### Task 7: Pass to… on Home and the review page header

**Files:**
- Create: `src/web/attention/PassTo.tsx`
- Modify: `src/web/home/RowActions.tsx` (a `pass` action where `wait` was: hover button and action sheet), `src/web/App.tsx` (review header: `HolderAvatars` plus the Pass button; exact placement is the builder's)
- Test: `src/web/attention/PassTo.test.tsx`, `src/web/home/RowActions.test.tsx`, `e2e/home.spec.ts`

**Interfaces:**
- Consumes: `NextLine`, `nextPrefill(…, "pass")`, `passTurn`, `useAttention` (Task 6), `HolderAvatars` (Task 4).
- Produces: `PassTo(props: { owner: string; repo: string; number: number; attention: PrAttention; people: Record<string, Person>; viewer: string; onDone: (a: PrAttention) => void })`. It's a popover on desktop and the existing phone sheet on touch. It has a Send button with an arrow icon and the "Pass" tooltip, disabled while the line is empty or a send is out. A `failed` answer shows as a yellow notice and the popover stays open.

- [ ] **Step 1: Write the failing tests.**
  - `PassTo.test.tsx`:
    - `"Send is disabled with no one on the line"`
    - `"Send posts the line and closes with the new set"`
    - `"a refused write keeps it open with GitHub's message"`
  - `RowActions.test.tsx`: `"Pass to replaces Waiting on in the hover actions and the action sheet"`.
  - e2e: `"Pass to from Home moves the PR out of Your turn and names the new holder"`, and `"Pass to from the review header"`. Both run on desktop and phone.
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/web/attention src/web/home/RowActions.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** After a pass on Home, update the row's repo query from the answer (the row moves sections at once), then let the next refresh confirm it.
- [ ] **Step 4: Run them to see them pass.** Run the same unit tests and the two e2e tests. Expected: PASS.
- [ ] **Step 5: Commit** as `"attention: Pass to on Home and the review header (CAR-47)"`.

### Task 8: MCP shows each review's set

**Files:**
- Modify: `src/server/home/homeService.ts` (`attentionOfMany`), `src/server/mcp/reviews.ts` (`JoinableReview.attention`, a new `JoinableDeps.attention`), `src/server/mcp/server.ts` (tool descriptions, `review` facts), `src/server/agent/host.ts` (`sessionReview` adds `attention`), `src/server/app.ts` (deps)
- Test: `src/server/mcp/reviews.test.ts`, the MCP server test that covers `review`

**Interfaces:**
- Consumes: `foldAttention` (Task 2) and `HomeService.attentionOf` (Task 3).
- Produces:
  - `HomeService.attentionOfMany(ids: PrId[]): Promise<Map<string /* prSlug */, PrAttention | { error: string }>>`. Cached facts younger than `DETAILS_MAX_AGE_MS` are used as they are. The rest are read in one `fetchPrDetails` call (DETAILS_BATCH a query) and cached as a refresh would cache them.
  - `JoinableDeps.attention(ids: PrId[])`, which is the same call.
  - `attention: { login: string; reason: string; since: string | null; team?: true }[]` on each `JoinableReview`, and the same field on the `review` tool's facts (through `attentionOf`). The tools always compute the set, asking GitHub when Home hasn't read the PR yet (owner, 2026-11-29: "The agent tools should calculate the attention sets if they're not calculated yet"). A closed PR gives `[]`. When GitHub can't be read, the entry carries `attentionError: string` instead, never an empty set.
  - Logins and reasons go through `sanitizeThirdParty`, as titles do.

- [ ] **Step 1: Write the failing tests.**
  - `"reviews carries each cached review's attention with reasons"`
  - `"reviews computes the set of a review Home hasn't read, in one batched read"` (fake gh: one details query for the uncached PRs, none for the cached)
  - `"a failed GitHub read gives attentionError, not an empty set"`
  - `"review returns the set with reasons; a closed PR's is empty"`
  - `"the tool descriptions mention attention"`
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/server/mcp`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add a sentence to the `reviews` description: "attention: who holds the PR's turn now and why (login, reason, since; team for a team request), from GitHub's review requests and reviews". Add the same to `review`.
- [ ] **Step 4: Run them to see them pass.** Run `pnpm test src/server/mcp`. Expected: PASS.
- [ ] **Step 5: Commit** as `"mcp: reviews and review show the attention set (CAR-47)"`.

### Task 9: Keep a replying reviewer's request, and the docs

**Files:**
- Modify: `src/server/threadWrites.ts` (after a reply or a new thread posts), `src/server/attention/handoff.ts` (`keepRequest`), `test/fake-gh/gh.mjs` (a scenario flag `dropRequestOnComment`: a comment by a requested reviewer drops their request after `n` reads of `pulls/<n>`, which models GitHub's delay)
- Modify docs: `docs/product-rules.md` ("Writing to GitHub": hand-offs on the Next line and Pass to…, re-requesting your own review after a reply), `CLAUDE.md` (the same, in the reviewer's-explicit-action list), `docs/superpowers/specs/2026-10-28-home-and-always-on-server-design.md` ("Turn": one line saying the attention set replaces it, with a link to the spec)
- Test: `src/server/attention/handoff.test.ts`, `src/server/threadWrites.test.ts`

**Interfaces:**
- Produces: `keepRequest(ref: PrRef, viewer: string, opts?: { polls?: number /* 10 */; everyMs?: number /* 1000 */ }): Promise<void>`. It runs only when the viewer holds the set as a non-author with a request kind (`requested`, `rerequested`, `kept`, `pending`), from `attentionOf`'s cached facts. It reads `pulls/<n>` until the viewer's request is gone, up to `polls` times, then re-requests the viewer once. If the request never goes, it writes nothing. It runs in the background after the reply's answer and never delays or fails the reply. Errors are logged only.

- [ ] **Step 1: Write the failing tests.**
  - `"a holder's reply re-requests their review once GitHub drops it"`, with `dropRequestOnComment` and `everyMs: 0`.
  - `"a reply by someone not holding as a reviewer writes nothing"`.
  - `"a request GitHub never drops is not re-sent"`, checked through the fake gh's write log.
- [ ] **Step 2: Run them to see them fail.** Run `pnpm test src/server/attention src/server/threadWrites.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, and edit the three docs.
- [ ] **Step 4: Run them to see them pass**, then the whole-branch check. Run `pnpm verify:fast origin/master` and `pnpm flake-check` on every new e2e test and on `handoff.test.ts`. Expected: all PASS; flake-check 5/5.
- [ ] **Step 5: Commit** as `"attention: keep a replying reviewer's request; docs (CAR-47)"`.

---

## Notes for the coordinator

- Order: 1 → 2 → 3 → 4, and 5 can start after 3. Then 6 → 7. 8 needs only 2 and 3. 9 comes last. Tasks 3 and 4 must land together on the feature branch (the web won't compile between them).
- Calls in this plan, not the spec's (tell the owner):
  1. A reviewer's review-mode pre-fill keeps the other pending reviewers on the line. The spec says "the author only", but its own example (Alice approves while Bob is requested → Bob, author) needs Bob kept. Without this, the default send would withdraw Bob.
  2. (Owner, 2026-11-29: the agent tools compute the set when it isn't cached, so this is no longer a call.)
  3. A dismissed review counts as a hand-off when it was submitted (`{p} reviewed`).
  4. The replying-reviewer repair waits for GitHub to drop the request before re-sending it, since the drop lands seconds after the reply.
- Release note (new), for the last PR: "Home's Your turn shows the PRs waiting on you, and every PR shows who holds its turn. Hand a PR on from the verdict card's Next line or with Pass to…, which replaces Waiting on."
