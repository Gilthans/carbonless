# Extension turn badge (CAR-413) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Chrome extension's toolbar badge shows how many PRs are your turn (Home's Your turn, snoozed left out), with a marigold on a rise.

**Architecture:** crb gains `GET /api/extension/turn`, answered at once from HomeService's cached repo state, starting a background refresh only when that state is 10 minutes old; one narrow exception in the host check lets the extension's origin through on that path. The extension polls it every minute (`chrome.alarms`), keeps the last good answer in `chrome.storage.session`, shows the total in Chrome's badge, and draws the ↑ dot and the marigold into the icon itself. Home pokes the extension through `bridge.html` when its turn rows change.

**Tech Stack:** Fastify + TypeScript (crb), React + TanStack Query (Home), Chrome MV3 service worker built with Vite (`extension/`), Vitest, Playwright (crb e2e and the extension's own project).

**Spec:** `docs/superpowers/specs/2026-12-02-extension-turn-badge-design.md` (read it first; this plan argues from it). Mockup: https://claude.ai/artifact/2UfR5Y9ukkY53PnLRuBrrg

## Global Constraints

- Badge: none at 0; `1`–`9`; `9+` from 10. Background `#f5b625`, text `#12141f` (existing `BADGE_COLOR`, `BADGE_TEXT_COLOR`).
- Count = Home's **turn** rows with `hidden === null`, over every repo in Home's view; `mine` = author is the viewer, `others` = the rest.
- `TURN_REFRESH_MS = 10 * 60_000`; effective interval `max(TURN_REFRESH_MS, refresh.minutes * 60_000)`. The endpoint never awaits GitHub.
- Endpoint path exactly `/api/extension/turn`; CORS only for `chrome-extension://${EXTENSION_ID}`; `Vary: Origin`; `cache-control: no-store`.
- Extension fetch: simple GET, `?key=` (omitted when the stored key is null), `credentials: "omit"`, 10 s timeout.
- Alarm `crb-turn`, `periodInMinutes: 1`. New permission `alarms` only; no host permissions.
- Titles (exact): `Open in crb`; `Your turn: 2 of yours, 5 to review` (zero parts dropped: `Your turn: 5 to review`, `Your turn: 2 of yours`); `Open in crb · loading your turn…`; `crb isn't reachable`; `Reconnect in crb's settings`; `crb can't read GitHub`; suffixes ` · 1 repo couldn't be read` / ` · 2 repos couldn't be read`, ` · checked 8 min ago` (when `asOf` > 3 minutes old); prefix `Update ready: X.Y.Z · ` while an update waits.
- Pop only on a rise between two consecutive good answers (stored in `chrome.storage.session`); never on the first good answer or the first after a non-good state. Badge text swaps at 35% of the bloom; bloom ≈ 650 ms.
- Icon drawn at 32 px, 16 px scaled down from it, never drawn small.
- Tests follow CLAUDE.md: fake gh only, holds instead of delays, no sleeps, `pnpm verify:fast` + targeted specs, never full `pnpm verify`.
- Release notes (in the final report): `Release note (new): The browser extension's icon counts the PRs waiting on you` and `Release note (extension, new): The icon counts the PRs waiting on you`.

## Review Focus

1. **gh logged out on a fresh crb**: the viewer can't be read → `gh: "unreadable"`, no badge, title `crb can't read GitHub`; never `pending` forever, never a 0. (Task 1 test.)
2. **A view repo that never reads (404/renamed)** while the others do: counts arrive with `failed: 1`, not `pending`. (Task 1 test.)
3. **Many minute checks with no Home tab**: 60 calls an hour start at most 6 refreshes, and none while data is fresh (gh log). (Task 1 test.)
4. **crb restarted between checks** (data gone): first answer is `pending`, the badge keeps the last good count with its age, no pop when the count returns equal. (Task 3 test.)
5. **Another origin trying the exception** (`chrome-extension://<other>`, a web page, a POST, `/api/extension/turn/` or `/api/extension/%74urn`): still 403. (Task 2 test.)

---

### Task 1: HomeService counts the turn and refreshes on a 10-minute rule

**Files:**
- Modify: `src/server/home/homeService.ts`
- Create: `src/server/home/homeService.turn.test.ts` (use `src/server/home-fixture.ts` and the fake gh like `homeService.test.ts`)
- Modify: `src/shared/extension.ts` (the answer type, so the extension shares it)

**Interfaces:**
- Produces in `src/shared/extension.ts`:
  ```ts
  export const TURN_PATH = "/api/extension/turn";
  export interface TurnAnswer {
    mine: number; others: number; pending: boolean;
    asOf: string | null; failed: number; gh: "ok" | "unreadable";
  }
  ```
- Produces in `homeService.ts`: `export const TURN_REFRESH_MS = 600_000;`, `async turnCounts(): Promise<TurnAnswer>`, `ageForTests(ms: number): void` (moves every repo's `checkedAt` and `listedAt` back by `ms`; documented test-only, called only from testHooks).

- [ ] **Step 1: Write the failing tests** in `homeService.turn.test.ts`, with an injected `now` and the fake gh scenario:
  - `counts mine and others from the turn section`: view repo with PR A (author viewer, viewer in attention set), PR B and C (others' PRs, viewer requested) → after one read, `{ mine: 1, others: 2, pending: false, failed: 0, gh: "ok" }`.
  - `leaves snoozed out and counts a woken snooze`: snooze B until now+1h → `others: 1`; advance `now` past it → `others: 2`.
  - `ignores a team-held turn, merged and closed PRs`.
  - `pending until every view repo has its first answer`: hold the second repo's list → `pending: true`.
  - `answers at once while gh is held`: a hold on every gh call; `await turnCounts()` resolves (no release) with `pending: true`.
  - `a failed never-read repo is counted in failed, not pending`: one repo answers, the other's scenario errors → `{ pending: false, failed: 1 }` with the first's counts.
  - `gh unreadable`: viewer read fails → `gh: "unreadable"`, counts 0, `pending: false`.
  - `asOf is the oldest counted repo's read time` (ISO).
  - `refresh rule`: after a first read, call `turnCounts()` with `now` +9 min → gh log shows no new list call; at +10 min → exactly one list call per view repo; three concurrent calls at +20 min → still one per repo.
  - `refresh.minutes 30 raises the interval`: at +10 min no read, at +30 min one.
  - `ageForTests(600_000)` makes the next `turnCounts()` start a refresh.
- [ ] **Step 2: Run** `pnpm test src/server/home/homeService.turn.test.ts` → FAIL (`turnCounts` not a function).
- [ ] **Step 3: Implement `turnCounts()`.** Read the config (`#noteTtl`), `viewReposOf(config)`; viewer via `#viewerOrBlank()` (error → `gh: "unreadable"`, zeros). For each view repo: `#state(name)`; if `listedAt === undefined`: `error !== null && reading === null` → `failed++`, else `pending = true`; otherwise take `(await #repoView(name, state)).rows`, count `section === "turn" && hidden === null`, split by `sameLogin(row.author.login, viewer.login)`, track the min `listedAt`. Then the refresh rule: interval `max(TURN_REFRESH_MS, refresh.minutes * 60_000)`; for each view repo whose `now - checkedAt >= interval` (never-read repos included) and no `reading`, `void this.repo(owner, repo).catch(() => {})` (repo() shares reads and keeps Home's backoff). Never await those.
- [ ] **Step 4: Run** the test file → PASS. `pnpm flake-check src/server/home/homeService.turn.test.ts` (holds involved).
- [ ] **Step 5: Commit** `git commit --only -- src/server/home/homeService.ts src/server/home/homeService.turn.test.ts src/shared/extension.ts -m "HomeService counts the PRs waiting on you for the extension (CAR-413)"`

### Task 2: The route, its CORS and the host-check exception

**Files:**
- Modify: `src/server/extension.ts`, `src/server/app.ts:621` (pass `home`), `src/server/access.ts` (`registerHostCheck`), `src/server/testHooks.ts`
- Test: `src/server/extension.test.ts`, `src/server/access.test.ts`, `src/server/testHooks.test.ts`

**Interfaces:**
- Consumes: `HomeService.turnCounts()`, `ageForTests(ms)`, `TURN_PATH`, `TurnAnswer` (Task 1); `EXTENSION_ID`.
- Produces: `GET /api/extension/turn` → `TurnAnswer`; 404 when crb runs without Home (`home` undefined). `POST /api/_test/home-age { ms: number }` (test hooks only) → `ageForTests(ms)`.

- [ ] **Step 1: Write failing tests.**
  - extension.test.ts: `answers the counts with no-store and Vary: Origin`; `Access-Control-Allow-Origin is the extension's origin only` (Origin `chrome-extension://${EXTENSION_ID}` → that value; `https://evil.example` and `chrome-extension://aaaa…` → header absent); `401 without the key`.
  - access.test.ts (host check): with `sec-fetch-site: cross-site` and Origin the extension's → 200 on `GET /api/extension/turn?key=…`; 403 for: another extension's origin, `https://evil.example`, `POST` to the path, `/api/extension/turn/`, `/api/extension/%74urn`, `/api/extension/status` with the extension's origin.
  - testHooks.test.ts: `/api/_test/home-age` exists only with the token.
- [ ] **Step 2: Run** the three files → FAIL.
- [ ] **Step 3: Implement.** In `registerHostCheck`, skip only the `sec-fetch-site` refusal when `request.method === "GET"`, `request.url.split("?")[0] === TURN_PATH` (raw URL, so no decoded spelling matches), and `request.headers.origin === \`chrome-extension://${EXTENSION_ID}\``; the loopback Host check above it stays. A comment says why (spec, "The cross-site exception"). Route in `registerExtensionRoutes` (gains `home?: HomeService`). Test hook beside `/api/_test/limits`.
- [ ] **Step 4: Run** → PASS; `pnpm verify:fast`.
- [ ] **Step 5: Commit** (paths above) `"crb answers the extension's turn count, through one narrow cross-site exception (CAR-413)"`

### Task 3: The extension's turn state, badge and title

**Files:**
- Create: `extension/src/turn.ts`, `extension/src/turn.test.ts`
- Modify: `extension/src/badge.ts` (+ its use in tests), `extension/src/storage.ts`, `extension/src/testing/fakeChrome.ts` (`storage.session`, `alarms`, `action.setIcon` recorded)

**Interfaces:**
- Consumes: `TurnAnswer`, `TURN_PATH` (Task 1), `Crb` (storage.ts).
- Produces:
  ```ts
  export type TurnState =
    | { kind: "ok"; answer: TurnAnswer }          // not pending, gh ok
    | { kind: "loading" } | { kind: "unreachable" } | { kind: "reconnect" }
    | { kind: "unsupported" } | { kind: "gh-unreadable" };
  export async function fetchTurn(crb: Crb, fetchFn?: typeof fetch, timeoutMs?: number): Promise<TurnState | { kind: "pending" }>;
  export function nextTurn(prev: StoredTurn | null, got: TurnState | { kind: "pending" }): { state: TurnState; store: StoredTurn | null; pop: boolean };
  export function turnBadgeText(state: TurnState): string;          // "", "1"…"9", "9+"
  export function turnTitle(state: TurnState, now: number): string;
  // storage.ts
  export interface StoredTurn { answer: TurnAnswer; good: boolean }   // good: the last outcome was ok
  export function getTurn(): Promise<StoredTurn | null>;             // chrome.storage.session
  export function setTurn(t: StoredTurn | null): Promise<void>;
  // badge.ts
  export function badgeFor(turn: TurnState, waiting: string | null, note: Note | null, now: number): { text: string; title: string };
  ```
- `nextTurn`: pending keeps a stored answer as `ok` (title shows its age) else `loading`, and keeps `good` as it was; a non-good state sets `good: false` but keeps the answer out of the badge (badge none); `pop = prev?.good && got ok && total > prev total`.
- `badgeFor`: text is always the turn's (the ↑ and notes leave the badge for the icon, Task 4); title = update prefix (`Update ready: X.Y.Z · `) + note title while a note shows, else the turn title.

- [ ] **Step 1: Write failing tests** in `turn.test.ts`: fetch outcomes from a stub fetch (200 not pending → ok; 200 pending → pending; gh unreadable → gh-unreadable; 401 → reconnect; 404 → unsupported; reject/timeout/500 → unreachable; the URL is `${origin}${TURN_PATH}?key=<encoded>`, no `?key` when key null, `credentials: "omit"`); badge text for totals 0, 1, 9, 10 → `""`, `"1"`, `"9"`, `"9+"`; every title in Global Constraints, including both suffixes and the plural; pop rule: rise pops, drop and equal don't, first good doesn't, first good after unreachable doesn't, pending between two good answers doesn't break a later rise; restart: a stored `{good: true}` answer then a higher one pops.
  Update `badge.test`/`worker.test.ts` expectations that read `↑` from the badge text.
- [ ] **Step 2: Run** `pnpm test extension/src/turn.test.ts` → FAIL.
- [ ] **Step 3: Implement** `turn.ts`, the storage pair, `badgeFor`; `showBadge(text, title)` keeps setting colours.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `"Extension: the turn count's state, badge and title (CAR-413)"`

### Task 4: The drawn icon: ↑ dot, note dot, marigold

**Files:**
- Create: `extension/src/iconDraw.ts`, `extension/src/marigold.ts`, `extension/src/iconDraw.test.ts`, `extension/src/marigold.test.ts`
- Modify: `extension/src/icons.ts` (load both base bitmaps once), `extension/scripts/manifest.test.ts` (colour pin)

**Interfaces:**
- Consumes: `marigoldPetals`, `miniPetals` from `src/web/brand/bloomRules.ts` (import by relative path like `src/shared/extension.ts`; if the Vite build can't, copy with a test pinning the numbers).
- Produces:
  ```ts
  // marigold.ts
  export const BLOOM_MS = 650;
  export const MARIGOLD_HEX: Record<string, string>; // var(--color-orange) etc. → hex
  export interface BloomFrame { scale: number; turn: number; opacity: number; petals: {…hex fill…}[]; flying: {…}[] }
  export function bloomFrame(t: number /* 0..1 */): BloomFrame; // rings open 20%→100% with a turn, fade after 0.7, centred at (24, 24) on the 32 grid
  // iconDraw.ts
  export type Dot = { color: string; glyph: "↑" | "…" | "✓" | "!" } | null;
  export function drawIcon(ctx: Ctx2D, base: CanvasImageSource, dot: Dot, bloom: BloomFrame | null): void; // on a 32×32 ctx
  export async function iconImageData(state: "default" | "lit", dot: Dot, bloom: BloomFrame | null): Promise<Record<"16" | "32", ImageData>>;
  export function dotFor(waiting: string | null, note: Note | null): Dot; // ↑ BADGE_COLOR wins; notes: …/✓/! in their colours
  ```
- [ ] **Step 1: Write failing tests**: `MARIGOLD_HEX` matches `src/web/index.css` for `--color-orange`, `--color-yellow`, `--color-magenta`, `--color-teal`, and the two `color-mix` tokens resolved (state the computed hex and how in the test); `bloomFrame(0).scale ≈ 0.2`, `bloomFrame(1).opacity === 0`, petal counts 14+12+10, heart radius r×0.2; `drawIcon` on a recording fake context draws the base, then the dot at the top right only when `dot` is set, then the bloom; `dotFor` priorities; `iconImageData` scales 32 → 16 (asserts it draws the 32 canvas onto the 16, never the 16 PNG).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `"Extension: draw the update dot and the marigold into the icon (CAR-413)"`

### Task 5: Worker wiring, bridge poke, manifest and privacy

**Files:**
- Modify: `extension/src/worker.ts`, `extension/src/bridge.ts`, `extension/src/updates.ts` + `updates.test-impl.ts` (`TestHooks.turnTick`), `extension/manifest.base.json`, `extension/scripts/manifest.mjs` (`PERMISSIONS`), `extension/scripts/manifest.test.ts`, `extension/PRIVACY.md`, `src/shared/extension.ts` (`BridgeRequest` gains `{ ns; type: "turn-changed"; id }`, reply `{ ns; type: "turn-changed"; id; ok: boolean }`)
- Test: `extension/src/worker.test.ts`, `extension/src/bridge.test.ts`

**Interfaces:**
- Consumes: Tasks 3 and 4.
- Produces: worker `refreshTurn(): Promise<void>` (one at a time, like `refreshUi`), `__crbTestTurnTick` in the e2e build.

- [ ] **Step 1: Write failing tests** (worker.test.ts with fakeChrome): alarm `crb-turn` created with period 1 on install, update and startup, cleared when not connected; an alarm, a storage change of `crb` (Connect) and a `turn-changed` message from the extension's own page each fetch; not connected → no fetch, no badge; a rise calls `setIcon` with bloom frames then a final frame without bloom, and the badge text changes at the frame for t ≥ 0.35; the PR rule is re-registered with the lit drawing when the dot changes. bridge.test.ts: `turn-changed` from the connected origin is relayed (reply `ok: true`); from another origin refused without waking the worker; extra fields (a number) ignored.
  manifest.test.ts: permissions exactly the four plus `alarms`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** `refreshUi` now computes `dotFor` and calls `iconImageData` for the default icon (`chrome.action.setIcon({ imageData })`) and re-registers the PR rule with the lit drawing when the dot changes. The pop: frames every ~50 ms for `BLOOM_MS` on the default icon; on PR tabs, re-register per frame if it stays smooth in the e2e run, else start and end frames only (say which in the report). Reduced motion: always animate (spec default). PRIVACY.md wording per the spec's "Store, privacy and docs"; bump its "Last updated".
- [ ] **Step 4: Run** `pnpm test extension/` → PASS; `pnpm verify:fast`.
- [ ] **Step 5: Commit** `"Extension: poll crb for your turn, badge it, bloom on a rise (CAR-413)"`

### Task 6: Home pokes the extension when its turn changes

**Files:**
- Modify: `src/web/settings/extensionBridge.ts` (`pokeExtension()`), `src/web/home/HomePage.tsx`
- Test: `src/web/settings/extensionBridge.test.ts`, `src/web/home/HomePage.test.tsx`

**Interfaces:**
- Consumes: `askExtension`, the `turn-changed` request (Task 5).
- Produces: `pokeExtension(): Promise<void>` (mounts the frame for one request, short timeout, never throws).

- [ ] **Step 1: Write failing tests**: HomePage calls `pokeExtension` once when the set of unhidden turn rows across every repo (not the filtered view) changes, e.g. after a snooze; not on a re-render with the same set; not while any repo is still loading (no poke for a partial count). extensionBridge: the request carries only `ns`, `type`, `id`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** with a key of sorted `owner/repo#n` strings in a `useEffect`, debounced 1 s. **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `"Home tells the extension when your turn changes (CAR-413)"`

### Task 7: End to end, and docs

**Files:**
- Create: `extension/e2e/ext-turn.spec.ts`
- Modify: `extension/e2e/fixtures.ts` (helpers to read badge/title and call `__crbTestTurnTick`), `scripts/verify-fast.mjs` `E2E_MAP` if the new spec needs mapping from `src/server/home/` or `src/web/home/`, `docs/faq.md` ("Why is the extension's badge missing?"), `docs/superpowers/specs/2026-11-30-chrome-extension-design.md` (pointer to this spec under "As built")

- [ ] **Step 1: Write the specs** (real Chrome, unpacked test build, real `crb serve`, fake gh): `badge shows the total` (2 of yours + 1 to review → `3`, title `Your turn: 2 of yours, 1 to review`); `snoozing on Home lowers it at once` (poke; no tick called); `a new review request raises it on the next tick` (scenario change, `/api/_test/home-age` 600000, tick, tick → badge up); `stopping crb hides the badge and says unreachable` (`crbServer: "own"`); `held gh: no badge and a loading title, then the count` (`expectLoadingThen`).
- [ ] **Step 2: Run** `pnpm test:e2e extension/e2e/ext-turn.spec.ts` → PASS; `pnpm flake-check extension/e2e/ext-turn.spec.ts`.
- [ ] **Step 3: Docs** as listed.
- [ ] **Step 4: Commit** `"Extension turn badge: e2e and docs (CAR-413)"`
