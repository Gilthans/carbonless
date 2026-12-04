# The extension's icon counts the PRs waiting on you (CAR-413)

Status: design, 2026-12-02. Mockup (approved):
https://claude.ai/artifact/2UfR5Y9ukkY53PnLRuBrrg. Builds on CAR-370
(`docs/superpowers/specs/2026-11-30-chrome-extension-design.md`).

## What the owner asked for, and why

The owner, 2026-12-02: "I want the icon to have two small numbers on the
bottom left & bottom right. The left one is the number of reviews you
authored where you're in the attention set, and the right one is the same
for reviews you haven't authored. It should be a notification style, so if
no such reviews it should disappear completely. If there are more than 9,
just show 9+". Why: "A running reminder of my backlog, and a heads up when a
review came back to me. Ideally, I'd like the number change to be animated
somehow." The marigold from CAR-401 "would fit nicely when the number swaps".
"Snoozed PRs shouldn't count towards that number."

Two counts drawn into a 16 px icon proved illegible at 100% zoom, so
(owner, 2026-12-02) they merge into **one total in Chrome's own badge**:
"Show one total, the sum of both". The split stays in the hover title.

## Goals

- The toolbar badge shows how many PRs are your turn: the open PRs in
  Home's **Your turn** section (attention set holds you), yours and
  others' added up, **snoozed ones left out**. The same PRs Home shows
  there, so the badge and Home always agree.
- 0: no badge at all. 1–9: the digit. 10 and up: `9+`.
- Freshness (owner, 2026-12-02: "If CRB isn't open, it should trigger
  once every 10 minutes. I don't [want] to exhaust too many github API
  calls"):
  - a Home tab open: at once on a change it sees (poke), else within
    Home's own refresh (2 minutes by default) plus a minute;
  - no Home tab open: crb reads GitHub for the badge **at most once every
    10 minutes**, so the badge is up to about 11 minutes behind.
- A rise plays the marigold on the icon. A drop changes quietly.
- Hover title: `Your turn: 2 of yours, 5 to review` (only the parts that
  aren't 0); `Open in crb` when nothing waits.

## Non-goals

- Two separate counts on the icon (illegible; replaced by the title).
- Notifications outside the icon (system notifications, sounds).
- Counting PRs outside Home's view, or a different definition of "your
  turn" than Home's.
- Pushing changes from crb with no crb tab open (a held-open connection;
  rejected below).

## Anti-goals (a failure even if it works)

- **A wrong 0.** No badge must mean "nothing waits", never "not loaded
  yet" or "crb is down" (principle 8). A pending or failed answer never
  clears a count to look like zero without saying so in the title.
- **Stale numbers that look live.** If crb stops answering, the badge goes
  and the title says why; it doesn't keep showing an old count.
- **A pop that isn't news.** No marigold on extension start, browser
  start, reconnect, or an answer after an outage; only a real rise between
  two good answers.
- **New install warnings or host permissions.** The extension still asks
  for no host permissions and adds no permission that shows a warning.
- **Extra GitHub load.** While Home is open the badge rides on Home's
  refresh and adds no GitHub call. With no Home tab, it costs one Home
  refresh per 10 minutes, never more, however many browsers or minute
  checks ask.

## Constraints

- Manifest V3, `minimum_chrome_version` 116: `chrome.alarms` fires at
  most once a minute (30 s needs Chrome 120; not worth the bump).
- The extension has no host permissions, so its fetch to crb is a CORS
  request: crb must answer with `Access-Control-Allow-Origin:
  chrome-extension://<EXTENSION_ID>` (`src/shared/extension.ts`).
- crb's access key gate (`src/server/access.ts`) accepts the key only as
  `?key=` or the per-port cookie, and answers everything else 401, a CORS
  preflight included. So the request must be a **simple** GET (no custom
  header, no preflight) carrying `?key=`, with `credentials: "omit"`.
- Chrome's badge holds one short text, drawn by Chrome at screen
  resolution; it can't move or be animated beyond changing its text and
  colours.
- The icon bitmap the extension draws (`chrome.action.setIcon` with
  `imageData`) is drawn at 32 px and scaled down for 16 px, never drawn
  small (mockup lesson).
- On a GitHub PR tab, the declarativeContent rule (`extension/src/rules.ts`)
  sets the lit icon per tab, and a per-tab icon wins over the global one.
  Anything drawn on the icon (marigold, ↑ dot) must reach PR tabs too.

## Approaches

Picked by the owner: **A**.

- **A. The extension asks crb every minute** (picked). `chrome.alarms`
  wakes the worker each minute; it fetches the counts from a new crb
  endpoint. While a crb tab is open, crb also pokes the extension when
  Home's data changes, so the badge updates at once. Costs a crb endpoint,
  the `alarms` permission (no warning), a narrow exception in crb's
  cross-site check, and a privacy text change. Light on GitHub: the
  endpoint answers from Home's cached state and refreshes it only when
  it's 10 minutes old.
- B. A held-open connection to crb (SSE or WebSocket). Instant with no
  tab, but MV3 workers sleep after ~30 s idle; keeping one alive needs an
  offscreen document, which is fragile. Not worth it for a reminder.
- C. Counts only while a crb tab is open, through the bridge. No
  background work, but no heads-up when crb isn't open and the backlog
  goes stale: misses the point.

## Design

### crb: `GET /api/extension/turn`

- Behind the access key like every route (the extension sends `?key=`).
- Answers `{ mine: number, others: number, pending: boolean }`:
  - `mine`: rows in Home's **turn** section whose author is the viewer,
    `hidden === null` (not snoozed);
  - `others`: the same, author not the viewer;
  - `pending`: Home hasn't got an answer for every repo in its view yet
    (or the viewer isn't known); the counts are then partial and the
    extension treats them as "not yet".
  - `asOf`: when the oldest repo answer in the counts was read from
    GitHub (ISO time), so the title can say a count is old;
  - `failed`: how many repos in Home's view crb couldn't read; they are
    left out of the counts (not `pending`), so one broken repo never
    blocks the badge;
  - `gh`: `"ok"` or `"unreadable"` (crb can't read GitHub at all: gh
    logged out or missing, the same check Home shows its error for).
- Same rows Home shows: computed by HomeService from its cached state
  over every repo in Home's view, the same `#row` logic (turn section,
  `hiddenReason`).
- **It always answers at once from what crb has**, never waiting on
  GitHub (the extension's 10 s timeout must never be the norm). Then:
  - if Home's cached data is **10 minutes old or more** (or there is
    none), it starts Home's refresh in the background, the same reads
    opening Home does, and the next minute check gets the result;
  - otherwise it reads nothing. While a Home tab is open, Home keeps the
    data fresher than 10 minutes, so the endpoint never adds a read; with
    no Home tab, that gives the owner's "once every 10 minutes".
  - One refresh at a time: requests while one runs don't start another.
  - The 10 minutes is a constant (`TURN_REFRESH_MS`), raised to
    refresh.minutes when that is longer (a user who set Home to refresh
    every 30 minutes doesn't get more reads from the badge). Backoff on
    failing repos stays Home's.
- Headers: `cache-control: no-store`; `Access-Control-Allow-Origin` exactly
  `chrome-extension://<EXTENSION_ID>` when the request's `Origin` is that,
  else none; `Vary: Origin`. No other origin gets CORS.
- **The cross-site exception.** crb's host check (`registerHostCheck` in
  `src/server/access.ts`) answers 403 to any fetch whose
  `Sec-Fetch-Site` is neither `none` nor `same-origin`, and the
  extension's fetch is cross-site. It gains one exception: `GET
  /api/extension/turn` (exact path, no other spelling) whose `Origin` is
  exactly `chrome-extension://<EXTENSION_ID>`. The browser sets `Origin`,
  so no page or other extension can claim it; the key is still required;
  the route only reads. Everything else keeps the 403, with a test that
  another origin, another path, and a non-GET still get it.
- A woken snooze counts again (it's no longer hidden), so a reply that
  wakes one is a rise and pops.

### crb: an immediate poke while a crb tab is open

- crb's pages already mount the bridge iframe (`bridge.html`) on Global
  settings. Home (and any page that changes the counts' inputs, see
  below) posts `{ ns, type: "turn-changed" }` to a bridge frame when its
  turn counts change; the bridge relays it to the worker
  (`chrome.runtime.sendMessage`), which fetches at once.
- Accepted only from the connected crb's origin (like `update`). The poke
  carries no numbers: the worker always fetches, so a page can't put a
  number on the badge.
- Which pages poke, and how they mount the frame without holding back
  Chrome's update install (the bridge's existing note: remove the frame
  after each reply), is the builder's call; Home is the minimum.

### Extension: polling and state

- New permission `alarms` (no install warning). An alarm `crb-turn`
  every 1 minute, created on install, update and browser start; also a
  fetch at once on those events and on Connect.
- Not connected: no alarm work, no badge (as today).
- Each fetch: `GET <origin>/api/extension/turn?key=<key>`, `credentials:
  "omit"`, a timeout (10 s). Outcomes:
  - **ok, not pending**: total = mine + others. Store `{ mine, others, at }`
    in `chrome.storage.session` (the last good answer).
  - **ok, pending**: keep the last good answer if there is one; else
    "loading".
  - **401**: "reconnect" (the key changed).
  - **404** (a crb with the route but without Home): "unsupported". An
    older crb answers with the host check's 403, which has no CORS and so
    can't be read: it shows as "unreachable".
  - **network error, timeout, other status**: "unreachable".
- Badge and title by state:

  | State | Badge | Title |
  |---|---|---|
  | total 0 | none | `Open in crb` |
  | total n | `n` or `9+`, yellow `#f5b625`, ink `#12141f` | `Your turn: 2 of yours, 5 to review` |
  | loading (no good answer yet) | none | `Open in crb · loading your turn…` |
  | unreachable | none | `crb isn't reachable` |
  | reconnect | none | `Reconnect in crb's settings` |
  | unsupported | none | `Open in crb` (update crb to see your turn) |
  | `gh: "unreadable"` | none | `crb can't read GitHub` |

  Two additions to a count's title:
  - `failed > 0`: `· 1 repo couldn't be read`;
  - `asOf` older than 3 minutes: `· checked 8 min ago`, so a count from
    the 10-minute reads never passes for live.

  The title says "loading"/"unreachable" so a missing badge is never
  mistaken for zero (anti-goals). The builder's call whether "loading"
  should instead show a grey `…` badge; the owner saw none in the mockup.
- **Pop rule**: plays only when a good answer's total is greater than the
  previous good answer's total, both from this browser session's stored
  answers (`chrome.storage.session`, so a worker restart doesn't lose it
  but a browser restart starts fresh). Never on the first good answer,
  nor the first after unreachable/reconnect/unsupported. Badge text
  changes when the bloom is 35% open (as in the mockup).
- The update arrow and the menu check's notes (`↑`, `…`, `✓`, `!`) used
  the badge; they move into the icon (below). Their titles keep their
  priority: `Update ready: X.Y.Z` is prefixed to the turn title
  (`Update ready · Your turn: …`).

### Extension: the icon

- The worker draws the icon itself on an `OffscreenCanvas` at 32 px (base
  icon: default or lit, from the bundled PNGs), plus, when they apply:
  - the **↑ dot**: a yellow disc with a dark outline and a dark ↑ at the
    top right (mockup's "Update ready");
  - the menu check's note (`…`/`✓`/`!`) as the same dot in its colour
    (`BADGE_COLOR`/`OK_COLOR`/`BAD_COLOR`) while it shows;
  - the **marigold** frame while a pop plays.
  It hands Chrome `{16: scaled-down, 32: as drawn}` via
  `chrome.action.setIcon({ imageData })` for the default icon, and
  re-registers the PR rule with the lit version's `imageData` whenever
  the drawn extras change, so PR tabs show them too. The builder checks
  re-registering per animation frame is acceptable; if not, the
  marigold may play on non-PR tabs' icon only, or with fewer frames on
  PR tabs (say which in the PR).
- **The marigold** ports CAR-401's drawing (`marigoldPetals`,
  `miniPetals` in `src/web/brand/bloomRules.ts`, PR #335; colours from
  the brand tokens, resolved to hex since a canvas can't read CSS vars):
  three petal rings opening with a turn from 20% to full, centred near
  the badge (bottom right), fading after 70%; five loose petals flying up;
  about 650 ms, ~12–16 frames. Share the geometry with crb's code rather
  than copy it if the extension's build can import it (it already
  imports `src/shared/extension.ts`); otherwise copy it with a test that
  pins it to the original's numbers.
- Reduced motion: a service worker can't read `prefers-reduced-motion`.
  The builder's call: skip it, or learn it from crb's pages through the
  poke. Default: always animate.

### Store, privacy and docs

- `extension/PRIVACY.md`: "only when you click" becomes: when connected,
  the extension asks your own crb about once a minute how many PRs are
  your turn, sending crb's access key; nothing goes anywhere else. (crb,
  not the extension, talks to GitHub, at most every 10 minutes for it.) The
  listing text (`docs/releasing.md` / listing source if tracked) and the
  data-usage answer stay "none collected" (data goes only to a server the
  user runs). The permission justification for `alarms` is added.
- `scripts/manifest.test.ts`'s exact-permissions check gains `alarms`.
- The spec's "As built" section in CAR-370's design gains a pointer to
  this one; `docs/faq.md` gets "Why is the badge missing?" (loading,
  unreachable, reconnect).

### Releases

- One PR touches both crb (`src/server`, `src/web`) and `extension/`: a
  crb release note and an extension note.
  - crb: `Release note (new): The browser extension's icon counts the PRs waiting on you`.
  - extension: `Release note (extension, new): The icon counts the PRs waiting on you`.
- The extension version bump (0.2.0) goes through `pnpm release
  extension` after this merges, on the owner's word, as usual.
- Skew: an extension 0.2.0 against an older crb is refused by its host
  check (403, no CORS): "crb isn't reachable" (no badge, no error). A newer crb with the old extension: the endpoint
  is simply unused.

## Tests

- crb unit: the endpoint's counts from HomeService rows (mine/others
  split, snoozed left out, a woken snooze counted, team-held turn not
  counted, merged/closed not counted, pending while a view repo has no
  answer, viewer unknown → pending, a failed repo left out and counted in
  `failed`, gh unreadable); CORS header only for the extension's origin,
  `Vary: Origin`, 401 without the key; the host check lets the
  extension's origin through on this route only (403 for another origin,
  path or method).
- crb unit, the refresh rule (with a test-only way to age Home's cache,
  never a real wait): answers at once while gh is held; data 10 minutes
  old starts one refresh, younger data starts none (gh log shows no
  read); concurrent requests start one; refresh.minutes 30 raises the
  interval to 30.
- Extension unit: state machine (ok, pending with and without a previous
  answer, 401, 404, network error, timeout); badge text (0, 1, 9, 10 →
  `9+`) and title per state; pop rule (rise pops, drop doesn't, first
  answer doesn't, first after unreachable doesn't, a rise between two
  good answers across a worker restart does); drawn icon contains the ↑
  dot when an update waits; alarms created on install/update/startup and
  not when disconnected; the bridge relays `turn-changed` only from the
  connected origin and never carries numbers.
- Extension e2e (the CAR-370 harness, real Chrome with the unpacked
  extension and a real `crb serve` with fake gh): badge shows the total
  for a scenario; snoozing a PR on Home lowers it at once (poke); a new
  review request raises it within one alarm (clock moved, no sleep);
  stopping crb hides the badge and the title says unreachable; reading
  the badge via `chrome.action.getBadgeText` / `getTitle` in the worker.
- Manifest check: permissions exactly the four plus `alarms`.

## Left to the builder

- Where in HomeService the counting lives and how it reuses Home's
  cached per-repo state, and the shape of the test-only cache-age hook.
- Which crb pages send the poke, and the frame's lifetime.
- Frames, easing and exact sizes of the marigold at 32 px, within the
  mockup's look.
- Grey `…` badge while loading, or title only.
- Reduced motion handling.

## As built (departures from the above)

- **Older crb:** its host check's 403 carries no CORS, so the extension
  can't read it and shows `crb isn't reachable`, not "unsupported".
  "Unsupported" stays for a readable 404 (a crb without Home).
- **CORS on 401 and 404:** crb adds the extension's CORS header to those
  answers on this path too, so "reconnect" and "unsupported" can be read.
- **The bloom** sits at (20, 24) and is drawn under the dot, as in the
  approved mockup; the heart uses crb's token mix.
- **Pending** shows the stored answer with its age in the title (the
  `checked N min ago` part), not a bare loading state, once one exists.
- **Test hooks:** `/api/_test/home-age` ages Home's data; the e2e build's
  worker runs one poll through `__crbTestTurnTick`.
