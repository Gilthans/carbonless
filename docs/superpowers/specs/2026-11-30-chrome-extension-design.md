# Chrome extension (CAR-370)

## Intent

The owner, 2026-11-30: "I'd like us to add a browser extension for
carbonless. It has many future features I want to include, but for now I
just want it to be a link to carbonless, and if we're looking at a github
PR link right now, the icon should be highlighted and clicking it should
open that PR in carbonless. I do want the extension to come fully
equipped: I want it to be installable from the global settings page, fully
covered with unit and e2e tests (it should be a separate project in the
same repo), and I want it to support auto-upgrading with a button."

Why: a one-click jump from GitHub into crb now, and a base that later
features (the owner has many in mind) build on. "Fully equipped" means the
plumbing (install, connect, upgrade, release, release notes, tests) is
done properly once, so later features only add behaviour.

## Goals

- A toolbar icon that opens the reviewer's own crb.
- On a GitHub PR page (`https://github.com/<owner>/<repo>/pull/<n>` and
  any sub-page: `/files`, `/commits`, …) the icon is highlighted, and a
  click opens that PR in crb (`<crb>/pr/<owner>/<repo>/<n>`, the existing
  opening route).
- Installed from crb's Global settings, and connected to the reviewer's
  crb from there with no typing.
- Updates arrive by themselves (Chrome's store updates); a button applies
  a waiting update at once.
- Its own package in this repo, with unit tests and Playwright e2e tests
  that load the real built extension into Chromium.
- Its own version and release flow to the Chrome Web Store, with release
  notes that reach the extension's users.

## Non-goals (now)

- Other browsers (Firefox, Safari, Edge-specific listing). Chrome only.
- Phones: Chrome on Android/iOS has no extensions. The Global settings
  section still renders correctly at phone width (principle 5) and says
  nothing more than that the extension is for desktop Chrome (an icon +
  tooltip, principle 6).
- Several connected crb instances. One at a time; connecting another
  replaces it.
- Any feature beyond the link (comments on GitHub pages, badges with
  counts, …). Those are later tickets.

## Anti-goals

- **Scary permissions.** The install must not show "Read your browsing
  history" or "Read and change all your data on all websites". The
  extension never reads which pages the reviewer visits.
- **A carbonless server** (principle 4). The Chrome Web Store is a host,
  like npm or GitHub; nothing carbonless-run sits in the middle. The
  extension talks only to the reviewer's own crb, and only by opening
  tabs on it.
- **A silent re-point.** No website may change which crb the extension
  sends the reviewer to without the reviewer confirming on the
  extension's own page.
- **Key leaks.** crb's access key goes only from a page already logged in
  to crb into the extension's storage, never into a URL another site can
  read, logs, or the store.

## Decided with the owner

- Chrome only; Chrome Web Store, **public** listing. The owner creates
  the developer account ($5) and the store API credentials.
- Connect flow: Global settings shows **Install** (opens the store
  listing) and, once installed, **Connect** (a button: two clicks, not an
  automatic open). Connect opens the extension's own page, which asks
  "Connect to crb at <host>?" and saves on the reviewer's click.
- Highlight and click as in Goals; without a connection, the click opens
  the extension's "not connected" page.
- Upgrade (option A): when Chrome holds a downloaded update, the icon
  shows a ↑ badge; **Update** in Global settings and **Update now** in the
  icon's right-click menu apply it at once. A left-click stays a pure
  link (no popup).
- Release (option A): the extension has its own version. A merge to
  master that raises it uploads that version to the store from CI.
- Release notes must reach the extension's releases too (below).

## Approaches considered

1. **Distribution.**
   - *Chrome Web Store* (picked): real install, Chrome's own updates,
     the button only forces a check. Costs: a public listing, Google's
     review (about a day) per version, the owner's one-time setup.
   - *Load unpacked*: no store, but developer mode, a nag on every Chrome
     start, and an upgrade button that can only download a zip (crb runs
     on a remote devbox, so it can't rewrite the browser's folder).
   - *Firefox self-hosted XPI*: true one-click install from crb, but the
     owner uses Chrome.
2. **Upgrade button.** In Global settings + right-click menu (picked) vs a
   left-click popup (adds a click to every use).
3. **Release cadence.** Own version, store upload on a version bump
   (picked) vs upload on every crb promote (store reviews for unchanged
   code).
4. **Connect.** One button + confirm on the extension page (picked) vs
   settings opening the confirm page by itself after install (one click
   fewer, less clear; setup happens once).

## Design

### Package

- `extension/` at the repo root: its own `package.json` (name
  `carbonless-extension`, `private: true`, its own `version`), Manifest V3,
  TypeScript, built with Vite into `extension/dist/` (the folder zipped for
  the store). Added to `pnpm-workspace.yaml` as a workspace package. It
  shares nothing at runtime with crb except a small shared module of
  constants (extension ID, the PR URL pattern, the bridge message types)
  that both import; where it lives is the builder's call.
- Lint (Biome, knip), typecheck and the test queue cover it like the rest
  of the repo; `pnpm verify` and CI run its tests; `verify:fast` maps
  `extension/**` to its unit tests and e2e specs.
- A stable extension ID, fixed now: the builder generates a key pair. The
  public key goes in the dev/test manifest's `key` (so unpacked builds have
  the final ID), and crb knows the ID as a constant. The private key
  (`key.pem`) goes to the owner (never committed). The owner's first store
  upload includes it, so the store adopts that same ID. A provisional ID
  changed later would drop every connection (storage is per ID).
- **Workspace:** `pnpm-workspace.yaml` lists no packages today. Making
  `extension/` a workspace package changes the root lockfile and the
  install flow (`test:pack`, the release's `--frozen-lockfile`, the
  Dependabot sweep). The plan budgets for checking each, and the published
  npm package must not grow.

### Permissions

`declarativeContent`, `activeTab`, `storage`, `contextMenus`. No host
permissions, no `tabs`. None of these show an install warning.

### Highlight and click

- On install/startup, the service worker registers declarativeContent
  rules: a `PageStateMatcher` on `github.com` paths matching
  `/<owner>/<repo>/pull/<n>(/…)?` → `SetIcon` with the highlighted icon.
  `SetIcon` works only with `imageData` (its `path` form is broken), so
  the worker draws the icon with `OffscreenCanvas`/`createImageBitmap`.
  Elsewhere the default icon shows (enabled: the click still opens crb).
- `action.onClicked` (activeTab gives the clicked tab's URL only):
  - not connected → open the extension's `setup.html` (not-connected
    page);
  - URL is a GitHub PR → open `<crb>/pr/<owner>/<repo>/<n>?key=<key>` in
    a new tab (next to the current one);
  - else → `<crb>/?key=<key>`.
  The key in the URL keeps links working after crb's week-long cookie
  lapses; crb already strips `?key=` from the address bar.
  *Trade-off, decided:* that URL, key included, lands in the browser's
  history and, with Chrome Sync, on the reviewer's other devices, which
  Connect avoids for connect.html (below). It's accepted here because
  every link `crb <pr>` prints carries the key the same way, history and
  Sync stay in the reviewer's own account, and the alternative (a click
  that fails once the cookie lapses) breaks the feature. crb redirects to
  `/r/<id>` and sends `referrer-policy: no-referrer`, so the key leaves
  the address bar and never reaches another site.
- URL parsing is one pure function (`prFromUrl`), unit tested on PR
  pages, sub-pages, query/hash, non-PR GitHub pages, other hosts,
  `pulls` lists, malformed numbers, enterprise hosts (not matched).

### Connect

- **Server:** a new key-protected endpoint (e.g. `GET
  /api/extension/connect`) returns `{ key }` (null when crb runs without
  a key, on loopback). It is reached only with a valid key/cookie, like
  every API route. Note: this lets the page's JS read the key, which the
  HttpOnly cookie hid before; an XSS could already call every API with
  the cookie, so the added exposure is small, but the endpoint is
  `POST`-only or carries an anti-CSRF check so no other site can trigger
  it (builder's call which).
- **Settings → extension:** Connect opens (new tab, `window.open`)
  `chrome-extension://<id>/connect.html` with no key in its URL (a URL,
  fragment included, lands in history and possibly Chrome Sync). Once the
  page says it's ready, settings fetches the key and sends `{ key }` to
  that window by `postMessage`, targeted at the extension's origin. The
  crb address is the sender's `event.origin` (the origin the reviewer is
  browsing crb at, which the browser can reach), never a value in the
  message. `connect.html` must be web-accessible to `<all_urls>` (crb's
  origin is arbitrary), which is what lets a web page open it.
- **Extension `connect.html`:** accepts the message only from its opener,
  takes the origin from `event.origin` (http/https only), and shows
  "Connect to crb at <host>?" with **Connect** / Cancel. On Connect it
  saves `{ url, key }` to `chrome.storage.local`, says Connected, and
  closes itself (settings, still open, re-reads the status). Being
  web-accessible doesn't stop framing, so `connect.html` refuses to run
  inside a frame (`window.top !== window`): a site can't overlay it and
  trick the click (clickjacking). Only `bridge.html` works framed.
- **Not connected (`setup.html`):** "Open crb ▸ Settings ▸ Connect", plus
  a paste box for the link `crb <pr>` prints (`https://host:port/...?key=…`),
  parsed into origin + key, with the same confirmation.

### Bridge: install status, version, Update

- Global settings needs to know: installed? connected to *this* crb?
  installed version, update waiting? And it needs to trigger Update.
- `bridge.html` (web-accessible) is loaded by the settings page in a
  hidden iframe and talks by `postMessage`. It answers
  `status` (installed version, connected origin equals the asking
  origin?, update waiting + its version) to anyone (harmless facts) and
  accepts `update` only from the connected origin (`event.origin` checked
  against storage). A missing iframe answer within a short wait means
  "not installed" (shown as Install, never as a pending empty state:
  principle 8 — while waiting, a spinner in the section).
- Settings re-asks when the tab regains focus (the reviewer comes back
  from the store), so Install turns into Connect without a reload.

### Upgrade

- How MV3 updates go: Chrome polls the store every few hours and
  installs a downloaded version as soon as the service worker is idle
  (~30 s). So "an update is waiting" is rare and short; the button's real
  job is **check now** rather than wait for Chrome's poll, then install.
- `runtime.onUpdateAvailable(details)` (Chrome couldn't install yet, e.g.
  the worker is busy or an extension page is open) → store
  `details.version` as waiting and set the badge (`↑`, the pending/yellow
  token, title "Update ready: X.Y.Z"). Chrome installs it on its own once
  idle; the button installs it now (`runtime.reload()`).
- **Update** (settings via the bridge, or the right-click item):
  `runtime.requestUpdateCheck()`. `update_available` only means the
  download started: wait for `onUpdateAvailable`, then `runtime.reload()`
  (reloading earlier reloads the old version). `no_update` → "up to date";
  `throttled` (common on repeated clicks) → "try again later". The
  settings section shows the outcome, then re-reads the status once the
  extension is back. Check whether the open bridge iframe holds off
  Chrome's idle install, and close it after each status read if it does.
- After an update, `runtime.onInstalled` (reason `update`) records the
  previous version, so Global settings shows "what's new in X.Y.Z" (the
  notes since the previous version) until the reviewer dismisses it.
- The right-click item is always present: "Check for update", or "Update
  now (X.Y.Z)" while one is waiting.
- All Chrome update calls sit behind one small module so tests can drive
  it (below).

### Global settings section

A section "Browser extension" on `/settings` (`GlobalSettingsPage.tsx`),
next to Version, icon-first and short:

```
Browser extension            (spinner while the bridge is asked)
  not installed:   [Install]  (store, new tab)
  installed, not connected (or connected elsewhere):
                   v1.2.0  [Connect]
  connected here:  ✓ v1.2.0                       (up to date)
                   ✓ v1.2.0 · ↑ 1.3.0 ready [Update]  + its notes
```

On phones the section shows a desktop-only icon with a tooltip instead of
Install. Mockups (desktop + phone) are part of the implementation brief.

### Release and release notes

- **Version:** `extension/package.json` `version` is the source; the
  build writes it into the manifest.
- **Which note a PR needs (proposed):** an extension-only PR needs only
  an extension line, which satisfies the required check (it still makes a
  crb RC, with nothing in crb's notes). A change to the shared constants
  module needs a line for each side whose behaviour changes.
- **Notes, per ticket:** the existing Linear note syntax gains a target:
  `Release note (extension, new|improved|fixed): <text>` and
  `Release note (extension): none (<why>)`, alongside crb's own lines in
  the same comment. Same text rules (`noteTextProblems`). A PR that
  changes files under `extension/` (other than its tests) needs an
  extension note line or an extension `none`; the `release-note` check and
  `merge-ok` enforce it with the same machinery. A PR that also changes
  crb (like this first one: the settings section) carries both.
- **Releasing a version:** `pnpm release extension <patch|minor|major>`
  (agent-run on the owner's word, like `release next`) opens a PR
  `extension: A.B.C` on a branch `extension/A.B.C` that bumps the version
  and writes `extension/release-notes/A.B.C.json` and
  `extension/CHANGELOG.md` from the extension notes of the tickets merged
  since the last `extension-v*` tag (same collection rules as crb's
  notes). The owner approves its merge like any PR.
- **Store upload:** a workflow on master (after CI passes, like
  `release.yml`) sees the extension version not yet tagged, builds the
  zip, uploads and submits it through the Chrome Web Store API v2 (v1.1
  was retired on 2026-10-15; v2 addresses items under a publisher ID,
  a fourth secret), tags
  `extension-vA.B.C` and makes a GitHub release with the notes. *Builder's
  call (proposed):* the tag and release mean "submitted", made at submit
  without polling the review. A rejected version is fixed in a new PR and
  released as the next version (versions are never reused). The store zip
  leaves out the manifest `key` (the store refuses it); dev and test
  builds keep it. The
  credentials live in a GitHub environment usable from master only. A PR
  touching it says so for the owner's review (`.github/`, CODEOWNERS).
  Agents never create the tag by hand.
- **Where the notes reach users:**
  - crb's Global settings: "what's new in 1.3.0" after an update (and
    next to "↑ ready" in the rare waiting case), from the extension's
    notes files, which crb's build bundles (every merge is a crb RC, so
    crb carries them by the time the store approves the version).
  - The GitHub release of the tag, and `extension/CHANGELOG.md`.
  - The store listing: the Chrome Web Store API covers upload, publish
    and status only, with no listing edits. The listing's description
    links to `extension/CHANGELOG.md` on GitHub.

### Tests

- **Unit (Vitest, jsdom):** `prFromUrl`; the click decision (connected /
  not, PR / not → which URL); connect-fragment parsing and validation
  (rejects `javascript:`, paths, credentials, bad keys); the bridge's
  origin check (update refused from any origin but the connected one);
  update outcomes (available, waiting, no_update, throttled) with a fake
  `chrome` API; the settings section's states with a fake bridge,
  including the loading state (`expectLoadingThen`); the server endpoint
  (key-only, CSRF guard); the release-note parsing of the extension
  target and the check's rule; the release script's notes collection.
- **e2e (Playwright, Chromium with the built extension loaded through a
  persistent context, `--load-extension`):** in its own Playwright project
  (extensions need a persistent context and run headed or new-headless):
  Playwright can't click the toolbar icon, open its right-click menu or
  read the icon, so tests drive the worker's handlers through
  `context.serviceWorkers()[0].evaluate` and check the registered rules
  (`declarativeContent.onPageChanged.getRules`) rather than the drawn
  icon. Playwright's bundled Chromium is used (branded Chrome 137+ ignores
  `--load-extension`); new headless supports extensions, so no xvfb.
  Covered: the rules match PR pages and not others; the click handler
  opens the right crb URL; the not-connected page; Connect end to end from a real crb
  Global settings (Connect → confirm → settings shows connected); a
  re-point attempt from a non-crb page needs the click, and `connect.html`
  refuses to run framed; the key never appears in any URL;
  Update with the update module driven by a test hook (the store can't
  be reached), showing badge, menu label and the reload. The phone
  project covers the settings section's layout.
- The install itself (the store) can't be tested; the zip the workflow
  uploads is built and its manifest checked in CI (permissions exactly as
  listed, version matches `package.json`).

## Owner setup (once, before the first store upload)

The ordered list, with commands, is `docs/releasing.md`, Setup, step 13:
the developer account; the first upload by hand from `extension/dist-store`
plus the private key as `key.pem` at the zip's root; checking the item ID
equals `EXTENSION_ID`; tagging `extension-v0.1.0`; the `chrome-web-store`
environment's master-only rule before its secrets; the OAuth client,
refresh token and publisher ID; and an optional `extension-v*` tag
ruleset.

The code can merge before the listing is live: Install links the listing
by the fixed ID from day one (it answers once the listing is public),
while Connect, status and Update already work for an unpacked build. Until the setup is
done, every master merge's Extension release run warns that the store
isn't set up and tags nothing.

## As built (departures from the above)

- **Highlight rule:** `originAndPathMatches` with `hostEquals` and
  `schemes` (RE2), one pattern shared by the rule and `prFromUrl`; the
  owner segment allows `_`; `/pull/new/x` and `/pulls` don't match.
- **CSRF guard:** `POST /api/extension/connect` with a required
  `x-crb-extension: 1` header (a preflight crb never answers),
  `no-store`, CORP same-origin, on top of the host check.
- **Key change:** `GET /api/extension/status` returns `keyDigest`
  (sha256, 16 hex digits); the bridge returns the stored key's digest to
  the connected origin only; settings shows "key changed" / Reconnect.
- **connect.html:** Connect is disabled until the page has been visible
  and focused for 600 ms, re-armed on each focus or visibility gain
  (against a popup under the cursor); "No answer from crb" after 15 s;
  only the first `connect` is taken; non-http(s) origins are refused.
- **Settings section:** a "Check for update" button when connected with
  nothing waiting; outcomes `refused` and `error` from the worker,
  `silent` ("No answer: reload Chrome") and `not_applied` in settings;
  the section comes first on the page (above Version) with one line on
  what the extension does (the owner, 2026-12-01: "The browser extension
  section should come above version. It should also explain what the
  extension does, and link to the install."); "Not installed" with
  Install, linking the store listing by the fixed ID from day one;
  "Chrome only" in other desktop browsers and "Desktop Chrome only" on
  phones.
- **Badge and menu:** short notes after the right-click check (`…`,
  `✓`, `!` for 4 s); the menu reads "Checking…" while a check runs.
- **What's new:** dismissed per browser (localStorage
  `crb.extension.whatsNewSeen`); notes served by crb at
  `GET /api/extension/notes` from `dist/extension-notes.json`, built from
  `extension/release-notes/`. `previous` is stored only when the version
  actually changed.
- **Note rules:** an extension-only PR is listed in crb's notes file as
  none, "extension only"; a PR of only the extension's tests or release
  files needs an extension none; `src/shared/extension.ts` counts as
  crb's; `(extension, none)` and `(new, extension)` are refused; an
  `extension: A.B.C` PR on `extension/A.B.C` is exempt.
- **`pnpm release extension`** collects every first-parent PR needing the
  extension's decision since the commit that added the oldest notes file,
  less PRs any notes file lists (so PRs merged while a bump waits, or
  between the bump and its CI, reach the next version), not "since the
  last tag". It refuses unless master's version is already tagged.
- **First version:** 0.1.0 is uploaded and tagged by the owner by hand;
  the workflow has no "tag only" mode. `extension/CHANGELOG.md`'s
  `## 0.1.0` was written with the release script's renderer.
- **Workflow:** `submit` runs node and the dependency-free
  `cws-upload.mjs` only, no install; with no secrets it warns and doesn't
  tag, with only some it fails; `tag` can be re-run; the GitHub release
  isn't marked latest. The store API is v2 (`CWS_PUBLISHER_ID`).
- **e2e:** its own Playwright project, `extension`; `scripts/e2e.mjs`
  builds `extension/dist-test` (test hooks via `updates.test-impl.ts`)
  when a run can reach it; the phone layout is in
  `e2e/extension-settings.spec.ts`.

## Left to the builder

- Where the shared constants module lives and how both builds import it.
- The CSRF guard for the connect endpoint.
- The exact icon art for highlighted/default (from `src/web/brand`).
- The settings section's copy and icons within principle 6, with mockups.
- How e2e serves the stand-in GitHub page and drives the update module.
- Whether `pnpm release extension` reuses `scripts/release.ts`'s notes
  code or wraps it.
- **Turn badge (CAR-413):** the toolbar badge, title and drawn icon are
  specified and built in
  `docs/superpowers/specs/2026-12-02-extension-turn-badge-design.md`
  (see its "As built"); the `alarms` permission and the PR-page icon
  drawing there supersede the badge's use for update notes above.
