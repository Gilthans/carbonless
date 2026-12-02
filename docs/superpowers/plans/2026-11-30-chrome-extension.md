# Chrome extension Implementation Plan (CAR-370)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Chrome (MV3) extension, in its own `extension/` package, whose icon opens the reviewer's crb, lights up on GitHub PR pages and opens that PR in crb. It is installed and connected from crb's Global settings, can update now on a button, and has its own release flow to the Chrome Web Store with release notes.

**Architecture:** The extension is a pnpm workspace package (`extension/`) built by Vite into `extension/dist/`. It talks to crb only by opening tabs and through two web-accessible pages: `connect.html`, a top-level confirm page that receives the key by `postMessage`, and `bridge.html`, a hidden iframe on crb's settings page that reports status and accepts Update. crb adds a key endpoint, a "Browser extension" settings section and bundled extension notes. The release tooling gains extension-targeted notes, `pnpm release extension`, and a store-upload workflow.

**Tech Stack:** TypeScript, Vite, Manifest V3 (`declarativeContent`, `activeTab`, `storage`, `contextMenus`), Vitest (jsdom, a fake `chrome`), Playwright with bundled Chromium and a persistent context, Fastify, React, TanStack Query, GitHub Actions, the Chrome Web Store API v1.1.

**Spec:** `docs/superpowers/specs/2026-11-30-chrome-extension-design.md` (read it whole first; this plan argues from it).

## Global Constraints

- Chrome only. Permissions exactly `declarativeContent`, `activeTab`, `storage`, `contextMenus`; no `host_permissions`, no `tabs` (a CI check asserts it).
- `web_accessible_resources`: `connect.html` and `bridge.html` (and their assets), matches `<all_urls>`.
- crb's key never appears in any URL except crb's own `?key=` on tabs the extension opens. It never goes in logs, and never in the store zip.
- `connect.html` refuses to run framed (`window.top !== window`). Only `bridge.html` runs in a frame.
- The bridge accepts `update` only from the connected crb's origin. `status` is answered to anyone.
- The extension ID is fixed in this branch (the key pair is generated in Task 1). The public key goes in the dev/test manifest. The store zip has no `key`. `key.pem` is never committed: hand it to the coordinator via the scratchpad.
- The published npm package (`carbonless-review`) must not grow by the extension's code: `extension/` is outside root `files`. `pnpm test:pack` still passes.
- crb UI follows CLAUDE.md principles 5, 6 and 8: 360px with no page scroll, 40px tap targets, icons with tooltips and accessible names, design tokens only, a spinner (not "not installed") while the bridge is asked.
- Tests: no real `gh`, no network (GitHub pages are routed stand-ins), no fixed sleeps or wall-clock asserts, everything runs inside the test queue (CLAUDE.md "Development").
- Every PR description carries both release lines (see Task 5 for the extension one):
  ```text
  Release note (new): Chrome extension: open the GitHub PR you're on in crb.
  ```
  Check with the coordinator before changing the wording.
- Commits use `git commit --only -- <paths>`. Each task ends with `pnpm verify:fast` green, plus its own targeted specs.

## Shared interfaces (fixed here so tasks can run in parallel)

`src/shared/extension.ts` (created in Task 1; imported by crb and by the extension through a relative path):

```ts
export const EXTENSION_ID: string;            // from the generated key pair
export const STORE_URL: string | null;        // null until the item is published
export const MSG = "crb-ext";                 // every message: { ns: MSG, ... }

// connect.html <-> crb settings (the opener)
export type ConnectMsg =
  | { ns: "crb-ext"; type: "connect-ready" }                 // page → opener
  | { ns: "crb-ext"; type: "connect"; key: string | null }   // opener → page
  | { ns: "crb-ext"; type: "connected" }                     // page → opener, after the click
  | { ns: "crb-ext"; type: "connect-cancelled" };

// bridge.html (iframe) <-> crb settings
export type BridgeRequest =
  | { ns: "crb-ext"; type: "status"; id: string }
  | { ns: "crb-ext"; type: "update"; id: string };
export interface ExtensionStatus {
  version: string;
  connectedOrigin: boolean;   // stored origin === event.origin
  keyDigest: string | null;   // first 16 hex of sha256(stored key), null when no key
  waiting: string | null;     // a downloaded update Chrome hasn't installed
  previous: string | null;    // the version before the last update (onInstalled)
}
export type UpdateOutcome = "reloading" | "up_to_date" | "throttled" | "refused" | "error";
export type BridgeReply =
  | { ns: "crb-ext"; type: "status"; id: string; status: ExtensionStatus }
  | { ns: "crb-ext"; type: "update"; id: string; outcome: UpdateOutcome };

export function keyDigest(key: string): Promise<string>;  // Web Crypto; shared by both sides
```

Extension storage (`chrome.storage.local`): `{ crb: { origin: string; key: string | null } | undefined, waiting: string | null, previous: string | null }`.

crb server: `POST /api/extension/connect` → `{ key: string | null }`. It needs the access key (like every route) and the header `x-crb-extension: 1`, else 403. The custom header forces a CORS preflight, which crb never allows, so no other site can call it. `GET /api/extension/status` → `{ keyDigest: string | null }`. `GET /api/extension/notes` → `ReleaseNotesFile[]` (newest first; `[]` when none are bundled).

Extension release notes: `extension/release-notes/<A.B.C>.json` in crb's `ReleaseNotesFile` format (`src/shared/releaseNotes.ts`). crb's build bundles them into `dist/extension-notes.json`.

## Review Focus

1. **crb without a key** (loopback, `accessKey` null): Connect stores `key: null`, links carry no `?key=`, `keyDigest` is null on both sides and reads as matching.
2. **The key changed since Connect** (crb restarted with a new key): settings shows Reconnect (the digests differ), never "connected", and Reconnect fixes it.
3. **GitHub URL variants:** `/pull/12/files#diff-…`, a trailing slash, `?w=1`, uppercase owner, `/pulls`, `/pull/12abc`, `/pull/new/branch`, `gist.github.com`, `github.com.evil.com`, `http://github.com`. Only real PR pages match, both in `prFromUrl` and in the declarativeContent rule.
4. **Settings without the extension, or connected to another crb:** a spinner while asking; then Install (or nothing when `STORE_URL` is null), or Connect. Never "Connected" for another origin, and never an empty section while pending.
5. **A hostile page:** it opens `connect.html` and posts a key, or frames `connect.html`/`bridge.html` and posts `update`. Expected: no save without the click on the top-level page, nothing in a frame, `update` refused from a non-connected origin.

Each is pinned by a test in the owning task (marked **RF1–RF5**).

---

### Task 1: Extension package, highlight and click

**Files:**
- Create: `extension/package.json` (`carbonless-extension`, `private`, `version: "0.1.0"`, devDeps `@types/chrome`), `extension/vite.config.ts`, `extension/tsconfig.json`, `extension/manifest.base.json`, `extension/scripts/manifest.mjs`, `extension/src/worker.ts`, `extension/src/pr.ts`, `extension/src/click.ts`, `extension/src/rules.ts`, `extension/src/icons.ts`, `extension/src/storage.ts`, `extension/src/setup.html` + `setup.ts`, `extension/icons/*` (default + highlighted; from `src/web/brand` / `src/web/public`)
- Create: `src/shared/extension.ts` (the interfaces above)
- Modify: `pnpm-workspace.yaml` (`packages: ["extension"]`), root `package.json` (`build:extension`), `tsconfig.json`, `vitest.config.ts` (include `extension/src/**/*.test.ts`), `knip.jsonc` (workspace), `biome.json` if needed, `.gitignore` (`extension/dist*`, `*.pem`), `.github/workflows/ci.yml` (build the extension and run `manifest.mjs --check` in the lint job)
- Test: `extension/src/pr.test.ts`, `click.test.ts`, `rules.test.ts`, `setup.test.ts`, `extension/scripts/manifest.test.ts` (or under `scripts/`)

**Interfaces:**
- Produces: `prFromUrl(url: string): { owner: string; repo: string; number: number } | null`; `clickTarget(url: string | undefined, crb: { origin: string; key: string | null } | undefined): { kind: "setup" } | { kind: "open"; url: string }`; `prRules(): chrome.events.Rule[]` (built from the same pattern as `prFromUrl`); `getCrb()` / `setCrb()` in `storage.ts`; `parsePastedLink(text: string): { origin: string; key: string | null } | null`; the build outputs `extension/dist/` (dev/test, with `key`) and `extension/dist-store/` + `carbonless-extension-<v>.zip` (no `key`).

- [ ] **Step 1: Generate the key pair.** Use `openssl genrsa 2048`. Derive the public key (base64 DER) and the extension ID (the first 32 hex chars of sha256(DER), mapped 0-f → a-p). Put the ID in `EXTENSION_ID` and the public key in `manifest.base.json`'s `key`. Save `key.pem` to the scratchpad, never the repo, and report its path.
- [ ] **Step 2: Failing tests.** `pr.test.ts`: `prFromUrl("https://github.com/acme/widget/pull/7/files#diff-1")` → `{owner:"acme",repo:"widget",number:7}`, plus every RF3 variant (non-matches → null). `click.test.ts`: not connected → setup; PR → `<origin>/pr/acme/widget/7?key=K` (key URL-encoded); else `<origin>/?key=K`; `key: null` → no `?key=` (**RF1**); `undefined` url (e.g. `chrome://`) → crb home. `rules.test.ts`: the rule's `PageStateMatcher` (`hostEquals: "github.com"`, `schemes: ["https"]`, `pathMatches` RE2 regex) accepts and rejects the same RF3 table as `prFromUrl`, checked by running the regex in JS. `setup.test.ts`: `parsePastedLink` takes the link `crb <pr>` prints (`https://host:4747/r/01H…?key=abc`) → origin + key, and rejects `javascript:`, non-http, garbage. `manifest.test.ts`: the version comes from `package.json`; the permissions are exactly the four; no `host_permissions`; store variant has no `key`.
- [ ] **Step 3: Run** `pnpm test extension/` → FAIL.
- [ ] **Step 4: Implement.** In `worker.ts`: `runtime.onInstalled` registers `prRules()` (remove, then add). `SetIcon` takes `imageData` drawn with `OffscreenCanvas` from the highlighted PNG (`icons.ts`). `action.onClicked` → `clickTarget(tab.url, await getCrb())` → `tabs.create({ url, index: tab.index + 1 })`, or `runtime.openOptionsPage`/`tabs.create(setup.html)`. `setup.html`: one line, "Open crb ▸ Settings ▸ Connect", and the paste box. On paste it asks the same confirm question as `connect.html` (reuse Task 2's component later; a plain confirm row now) and saves.
- [ ] **Step 5: Run** `pnpm test extension/` and `pnpm build:extension` → PASS. The manifest check passes. `pnpm test:pack` lists no `extension/` files.
- [ ] **Step 6: Commit.**

### Task 2: Connect, bridge and update (extension side)

**Files:**
- Create: `extension/src/connect.html` + `connect.ts`, `extension/src/bridge.html` + `bridge.ts`, `extension/src/updates.ts` (the real Chrome calls), `extension/src/updates.test-impl.ts` (test build only), `extension/src/updateFlow.ts`, `extension/src/menu.ts`, `extension/src/badge.ts`
- Modify: `extension/src/worker.ts`, `extension/vite.config.ts` (a `test` mode that aliases `./updates` to `updates.test-impl` → `extension/dist-test/`), `extension/manifest.base.json` (web-accessible resources)
- Test: `connect.test.ts`, `bridge.test.ts`, `updateFlow.test.ts`, `menu.test.ts`

**Interfaces:**
- Consumes: `src/shared/extension.ts` (messages, `keyDigest`), `storage.ts`.
- Produces: `interface Updates { check(): Promise<"update_available" | "no_update" | "throttled">; onAvailable(cb: (version: string) => void): void; reload(): void }`; `runUpdate(u: Updates, state): Promise<UpdateOutcome>`. The worker answers `chrome.runtime.onMessage` `{type:"status"}` / `{type:"update"}` from `bridge.html`, which relays them because frames can't call privileged APIs directly. The test build exposes `globalThis.__crbTestUpdates = { next(result), available(version), reloads: number }` on the worker.

- [ ] **Step 1: Failing tests.**
  - `connect.test.ts` (jsdom, fake `chrome`, a fake opener):
    - framed → it renders a refusal and never posts `connect-ready` (**RF5**);
    - a `connect` message from a window other than `window.opener` is ignored (**RF5**);
    - a `connect` from the opener shows "Connect to crb at <host>?" with the host from `event.origin`, and saves nothing until the Connect click (**RF5**);
    - after the click: storage has `{origin, key}`, `connected` is posted to the opener, and the window closes;
    - non-http(s) origins are refused;
    - Cancel posts `connect-cancelled`.
  - `bridge.test.ts`:
    - `status` from any origin gets `ExtensionStatus`, with `connectedOrigin` true only for the stored origin, and `keyDigest` matching `keyDigest(key)` (or null, **RF1**);
    - `update` from a non-connected origin → `refused`, and the worker gets no message (**RF5**).
  - `updateFlow.test.ts`:
    - `update_available` reloads only after `onAvailable` fires;
    - a version already waiting reloads at once;
    - `no_update` → `up_to_date`;
    - `throttled` → `throttled`;
    - a rejection → `error`.
  - `menu.test.ts`: the label is "Check for update", or "Update now (1.3.0)" while waiting. The badge is `↑` with the title "Update ready: 1.3.0" when waiting, and cleared on install.
  - `onInstalled` with reason `update` stores `previous`.
- [ ] **Step 2: Run** `pnpm test extension/` → FAIL.
- [ ] **Step 3: Implement.** The badge colour comes from the yellow/pending design token value (`docs/design/README.md`). Check whether an open `bridge.html` frame delays Chrome's idle install: if so, note it in the report. The settings page in Task 3 removes the iframe after each reply.
- [ ] **Step 4: Run** the tests and `pnpm build:extension` (both modes) → PASS.
- [ ] **Step 5: Commit.**

### Task 3: crb side — endpoint, settings section, bundled notes

**Files:**
- Create: `src/server/extension.ts` (`registerExtensionRoutes(app, { accessKey, notesPath })`), `src/web/settings/ExtensionSection.tsx`, `src/web/settings/extensionBridge.ts` (`askExtension(req: BridgeRequest, opts?: { timeoutMs: number }): Promise<BridgeReply | null>`, which mounts a hidden iframe at `chrome-extension://<EXTENSION_ID>/bridge.html`, posts the request, resolves on the reply or null on timeout, then removes the iframe), `scripts/extension-notes.mjs` (build step: `extension/release-notes/*.json` → `dist/extension-notes.json`)
- Modify: `src/server/app.ts` (register), `src/web/settings/GlobalSettingsPage.tsx` (the section after Version), root `package.json` `build` (run `extension-notes.mjs`), `scripts/verify-fast.mjs` `E2E_MAP`
- Test: `src/server/extension.test.ts`, `src/web/settings/ExtensionSection.test.tsx`, `src/web/settings/extensionBridge.test.ts`

**Interfaces:**
- Consumes: `src/shared/extension.ts`; `ReleaseNotesFile` and `splitNote` from `src/shared/releaseNotes.ts`.
- Produces: the three routes in "Shared interfaces"; `<ExtensionSection />`, `data-testid="settings-browser extension"` (from `Section`'s id rule). Its state testids: `ext-install`, `ext-connect`, `ext-reconnect`, `ext-connected`, `ext-update`, `ext-whats-new`, `ext-desktop-only`.

- [ ] **Step 1: Mockups.** Write desktop and phone mockups of each section state (pending, not installed, installed-not-connected, connected, reconnect, update ready, what's new, desktop-only) into the scratchpad as HTML. Report the path, then continue: the owner QAs the real thing on the branch instance.
- [ ] **Step 2: Failing tests.**
  - `extension.test.ts`:
    - `POST /api/extension/connect` without `x-crb-extension` → 403, and with it → `{key}`;
    - without the access key → 401 (via `registerAccessKey`);
    - with no access key configured → `{key:null}` (**RF1**);
    - `GET /status` → digest of the key, or null;
    - `GET /notes` → `[]` when the file is missing, and parsed newest-first otherwise.
  - `extensionBridge.test.ts`: it resolves on the matching `id` only, gives null on timeout, and removes the iframe in both cases.
  - `ExtensionSection.test.tsx`, each state with a fake `askExtension` and held fetches:
    - pending → spinner with `aria-busy`, and neither Install nor Connect visible (`expectLoadingThen`, **RF4**);
    - no reply → Install (hidden and showing nothing when `STORE_URL` is null);
    - reply with `connectedOrigin:false` → Connect (**RF4**);
    - `connectedOrigin:true` with a matching digest → ✓ and the version;
    - mismatched digest → Reconnect (**RF2**);
    - `waiting` → "↑ X ready" + Update, then each `UpdateOutcome` shown;
    - `previous` and not seen → what's new: the notes of versions in (previous, version], with summaries and Details (`splitNote`), dismissed per browser in `localStorage` (wrapped in try/catch);
    - phone (`useMedia`) → desktop-only icon + tooltip.
  - The Connect flow: `window.open` the connect page, wait for `connect-ready` from it (checking the `event.origin` is `chrome-extension://<ID>`), POST the connect endpoint, post `{type:"connect",key}` to that window targeted at that origin, and re-ask the status on `connected` and on window `focus`.
- [ ] **Step 3: Run** `pnpm test src/server/extension.test.ts src/web/settings/` → FAIL.
- [ ] **Step 4: Implement.** Use the existing `Section`, `Spinner`, `Tooltip`, `RelativeTime` patterns. The text is a few words (principle 6). Add an `E2E_MAP` entry: `extension/**`, `src/shared/extension.ts`, `src/server/extension.ts`, `src/web/settings/(ExtensionSection|extensionBridge)` → the `extension` project's specs.
- [ ] **Step 5: Run** the tests and `pnpm verify:fast` → PASS.
- [ ] **Step 6: Commit.**

### Task 4: e2e — the real extension in Chromium

Runs after Tasks 1–3 are on the branch.

**Files:**
- Create: `extension/e2e/fixtures.ts` (a `launchPersistentContext` with `--disable-extensions-except` / `--load-extension=extension/dist-test`, `channel: "chromium"`, the new headless; the worker handle via `context.serviceWorkers()` / `waitForEvent("serviceworker")`; reuses `e2e/fixtures.ts`'s crb server and fake gh helpers), `extension/e2e/link.spec.ts`, `extension/e2e/connect.spec.ts`, `extension/e2e/update.spec.ts`
- Modify: `playwright.config.ts` (an `extension` project, `testDir: "extension/e2e"`, desktop only, depending on `pnpm build:extension --mode test` in `scripts/e2e.mjs`'s build), `e2e/mobile.spec.ts` or a phone check for the section's layout, `.github/workflows/ci.yml` (the extension project runs in one e2e shard), `knip.jsonc` entries
- Test: the specs above

**Interfaces:**
- Consumes: everything above; `__crbTestUpdates` from Task 2.

- [ ] **Step 1: Specs (they should fail before wiring, pass after).**
  - `link.spec.ts`: `getRules` holds the PR rule. With crb stored in the worker's storage, calling the click handler (exported on `globalThis` in the test build) for a routed `https://github.com/<owner>/<repo>/pull/<n>/files` stand-in opens a tab at `<crb>/pr/<owner>/<repo>/<n>?key=…`, which shows the opening page for the test's fake-gh PR. A non-PR page opens crb Home. Not connected opens `setup.html`.
  - `connect.spec.ts`:
    - Global settings shows Connect, then confirm in the opened tab, then settings shows ✓ with the version;
    - the key appears in no page URL or history entry (`page.url()` of every page, plus the `history` length check);
    - a routed non-crb page that opens `connect.html` and posts a key causes no save without the click (**RF5**);
    - the same page framing `connect.html` sees the refusal (**RF5**);
    - restarting crb with a new key (`crbServer: "own"`) shows Reconnect (**RF2**).
  - `update.spec.ts`: drive `__crbTestUpdates`:
    - `available("0.1.1")` shows the badge text `↑` (read via `chrome.action.getBadgeText` in the worker) and "↑ 0.1.1 ready" in settings;
    - Update counts one reload;
    - `next("no_update")` shows up to date;
    - `next("throttled")` shows try again later;
    - `previous` set shows what's new from a bundled test notes file.
- [ ] **Step 2: Run** `pnpm test:e2e extension/e2e --project=extension` → PASS. Run `pnpm flake-check extension/e2e/connect.spec.ts extension/e2e/update.spec.ts --project=extension` → 5/5.
- [ ] **Step 3: Commit.**

### Task 5: Extension release notes, `pnpm release extension`, store upload

Independent of Tasks 2–4. It needs Task 1's `extension/package.json` and its zip build. Read `docs/releasing.md` ("Release notes", "Trusted publishing", "What GITHUB_TOKEN can't do") first.

**Files:**
- Modify: `scripts/release-notes.ts` (`parseNoteLine`, `NoteLine`, `NoteStatus` per target, `prNotesOk`, `mergeOkNotes`, `collectNotes`), `scripts/release.ts` (a new `extension` command, plus `ci:extension-plan` and `ci:extension-notes`), `scripts/release-lib.ts` as needed, `docs/releasing.md` (an "Extension releases" section), `CLAUDE.md` ("A release note before merge": the extension line, in one sentence), `.github/CODEOWNERS` if it lists workflows
- Create: `.github/workflows/extension-release.yml`, `scripts/cws-upload.mjs` (Chrome Web Store API v1.1: token from the refresh token, `PUT /upload/chromewebstore/v1.1/items/<id>`, `POST …/items/<id>/publish`), `extension/CHANGELOG.md` (header only), `extension/release-notes/.gitkeep`
- Test: `scripts/release-notes.test.ts`, `scripts/release.test.ts`, `scripts/cws-upload.test.ts` (fetch faked)

**Interfaces:**
- Produces: the note syntax `Release note (extension): <text>`, `Release note (extension, new|improved|fixed): <text>` and `Release note (extension): none (<why>)`. The kind defaults from labels, as today. Files `extension/release-notes/<v>.json` (`ReleaseNotesFile`). Tags `extension-v<v>`.

- [ ] **Step 1: Failing tests.**
  - `parseNoteLine` accepts the three extension forms with `target: "extension"`. Existing lines get `target: "crb"`. `(extension, none)` and `(new, extension)` are refused with a clear message, and the text rules apply unchanged.
  - The `prNotesOk` rules, by what a PR changes:

    | The PR changes | Notes it needs |
    |---|---|
    | files under `extension/` other than `extension/e2e/**`, `**/*.test.ts`, `extension/release-notes/**`, `extension/CHANGELOG.md` | an extension decision (a note or a none) |
    | only such extension files | no crb decision |
    | crb files too | both decisions |

    An `extension: A.B.C` PR on branch `extension/A.B.C` that changes only `extension/package.json`, `extension/release-notes/`, `extension/CHANGELOG.md` needs none, like `next:`. Cover these in the `prNotesOk`/merge-ok tables already in `release-notes.test.ts`.
  - `release extension minor`:
    - it collects the extension notes of the PRs merged since the newest `extension-v*` tag (or since the first commit of `extension/` when there's none);
    - it writes `extension/release-notes/0.2.0.json` and prepends a `## 0.2.0` section to `extension/CHANGELOG.md` (rendered with the existing `renderNotesBody`/`mdNoteText` escaping);
    - it bumps `extension/package.json`, pushes `extension/0.2.0` and opens the PR `extension: 0.2.0`;
    - with no extension changes since the tag, it refuses.
  - `ci:extension-plan`:
    - an untagged `extension/package.json` version on master → "release";
    - an existing tag → "skip";
    - a missing notes file for that version → fail.
  - `cws-upload.test.ts`:
    - the token exchange posts `client_id`, `client_secret`, `refresh_token` and `grant_type=refresh_token`;
    - an upload whose `uploadState` isn't `SUCCESS` fails with the store's error text;
    - `publish` is called only after a successful upload;
    - secrets never appear in thrown messages.
- [ ] **Step 2: Run** `pnpm test scripts/release-notes.test.ts scripts/release.test.ts scripts/cws-upload.test.ts` → FAIL.
- [ ] **Step 3: Implement.** The workflow runs on `workflow_run` of CI on master, success only. It checks out that SHA and skips unless it is still master's tip (copy `release.yml`'s guard). It runs `ci:extension-plan` and, on release, builds the store zip and verifies the manifest. In the `chrome-web-store` environment (secrets `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`) it runs `cws-upload.mjs`. It then tags `extension-v<v>` and creates the GitHub release with the notes body. Without the secrets, it warns and stops before tagging. Keep `release-note.yml`'s security model: master's code only, files not pasted into `run:`.
- [ ] **Step 4: Run** the tests and `pnpm verify:fast` → PASS.
- [ ] **Step 5: Commit.** The PR body must say it touches `.github/` (CLAUDE.md, "Trusted publishing").

## Order and hand-off

- **Wave 1:** Tasks 1 and 5 run in parallel. Task 5 rebases onto Task 1 for the zip build, or stubs the zip path until then.
- **Wave 2:** Tasks 2 and 3 run in parallel, on Task 1. Their contract is "Shared interfaces".
- **Wave 3:** Task 4.
- **Then:** a whole-branch review, a draft PR (`Fixes CAR-370`) whose body lists the owner's setup steps (spec, "Owner setup"), and a branch instance for QA. Load `extension/dist` unpacked in the owner's Chrome for QA: the ID matches the store's-to-be.
