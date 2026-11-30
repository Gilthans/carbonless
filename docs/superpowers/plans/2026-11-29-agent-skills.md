# Agent Skills Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this repo that means CLAUDE.md "How we work": one implementer on branch `car-251-agent-skills` (worktree `.worktrees/car-251-agent-skills`), a fresh reviewer, fix rounds, one PR with `Fixes CAR-251`.

**Goal:** Typing `/` in any agent box lists that conversation's agent's own skills; a `/name …` message goes to the agent like any question, and the agent runs the skill with its own skill mechanism.

**Architecture:** The list comes from the agent: a spawned agent's ACP `available_commands_update` (read at any time, not only in a turn), an invited agent's new `skills` MCP tool. The server keeps it in memory per agent session, cleans it (caps, plain text, known built-ins dropped) and serves it in `AgentStatus.skills`. The page reads it from the existing `agentStatusQuery`; a shared picker sits on the three agent boxes. Delivery doesn't change: the message text rides `next` with the box's envelope, and the agents' instructions say a leading `/name` is a skill call.

**Tech Stack:** TypeScript, Fastify, `@agentclientprotocol/sdk` 2.4 (v1 stable entry), MCP server (`src/server/mcp/server.ts`, zod), React + TanStack Query + Tailwind, Vitest, Playwright.

**Spec:** `.superpowers/sdd/car-251/car-251-design.html` (artifact "Agent Skills in crb", approved by the owner 2026-11-29). Decisions and the 2026-11-27 spike: Linear CAR-251 comments.

## Global Constraints

- A skill call is never sent as an ACP prompt. Spawned and invited agents both get it through `next`, unchanged, with the envelope that box already sends.
- crb never rewrites, expands or stores a skill's text. The list lives in server memory only: no git, no disk.
- A `/name` that isn't on the list is still sent as typed. Nothing refuses or drops it.
- Known built-ins are hidden from the picker, from one constant. A typed one goes as plain text; crb adds nothing.
- Principle 2: this work adds no tool or path that can mark anything reviewed or hide a change.
- Principle 5: the picker works at 360px, rows ≥ 40px, no hover-only information.
- Principle 6: no explanatory text beyond the three state lines in the spec; the slash name in the accent colour.
- Principle 8: while the list may still arrive, a `Spinner` plus skeleton rows with `aria-busy`; "reports no skills" only once the agent said so.
- "A suggestion list never moves a button" (docs/product-rules.md): the picker floats above the box and moves nothing.
- Agent-provided names, descriptions and hints are rendered as text only, never as HTML or markdown, and capped.
- Interdiff is first-class: the picker and skill calls behave the same in the since view.
- State lines, exact copy: "Loading skills"; "<agent name> reports no skills"; "/<typed> isn't in the list"; under each: "Enter sends /<typed> as typed" (the no-match line: "Enter sends it as typed").
- Checks: `CRB_NO_PHONE=1 pnpm verify:fast origin/master` while iterating (include the phone project for Tasks 6–7, which change layout), targeted specs, in the background. Never the full `pnpm verify`.
- Commits via `git commit --only -- <paths>`, ending "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>". Never a bare `git stash`.

## Review Focus

1. An agent whose list arrives a moment after it says it's ready: the picker must show loading, not "isn't in the list", in between (Task 3's `pending` state and its test).
2. A list update during a turn and another between turns, and a respawn: the newest list wins, and a new process starts with no list, never the old process's (Task 3 test "a respawned agent starts with no list").
3. Hostile or huge lists: a name with spaces, markup or 10 KB, 5,000 entries, duplicates, non-string fields. They're dropped or capped, never thrown, never rendered as HTML (Task 2 tests and Task 7's e2e sanitization check).
4. Esc and Enter with the picker open in each box. Esc closes the picker only (not the drawer or the card), Enter inserts and never sends, and Ctrl/Cmd+Enter still sends (Task 6 tests).
5. An invited agent that leaves, then a different one joins. The old agent's skills must not show for the new one (Task 4 test "a new joined session starts with no list").

---

### Task 1: Gate — a real Claude Code session runs a skill it gets through `next`

Not a CI test (CI has no real agent). The script and its output go in the session scratchpad, `/tmp/claude-1001/-home-dev-carbonless/d6792d4e-f14c-4307-ae78-e47358c1ec40/scratchpad/car251/gate/` (`gate.sh`, `result.md`), never in the repo. **If either "runs" check fails, stop and report; build nothing else.**

**Files:**
- Create (scratchpad only): `gate/gate.sh`, `gate/result.md`

- [ ] **Step 1: Prepare.** In the worktree, `source .envrc`, run `pnpm build`, then start `node dist/cli.js serve --port <free 4748–4799>` (never 4747). Open `node dist/cli.js https://github.com/Gilthans/carbonless-gallery/pull/28`. Write two project skills into a throwaway dir: `rereview` (body: "Start your answer with the token SKILL-RAN-7Q3 on its own line") and `manualonly` (`disable-model-invocation: true`, token MANUAL-RAN-9Z1).
- [ ] **Step 2: Invited.** From that dir, run `claude -p` with an `--mcp-config` naming crb's `/mcp` (HTTP, `?key=` from the instance's state dir). Prompt it to call `attach`, approve the join through the review's API (the route JoinBar's Approve calls), then follow attach's instructions. Ask `/rereview the retry change` in the review conversation through the API (`askReviewByApi` in `e2e/agent-ui.ts` shows the route). Do the same for `/manualonly please`.
- [ ] **Step 3: Spawned.** Configure the review's agent as `claude-agent-acp` (installed globally). Put the same two skills under `.claude/skills` in the agent's working directory: the runner's `#checkout.dir`, under the instance's private state. Press Spawn through the API and ask the same two questions.
- [ ] **Step 4: Record and check.** Record in `result.md`:
  - the reply texts;
  - from `agent.stderr.log` or the ACP traffic, whether any `session/prompt` began with `/` (it must not);
  - the exact `available_commands_update` list that `claude-agent-acp` sent, which Task 2's built-in list uses.

  Expected: `SKILL-RAN-7Q3` at the start of both `rereview` replies, and both `manualonly` replies say it can't run that skill and contain no `MANUAL-RAN-9Z1`. Stop the instance by its pid.

---

### Task 2: The skill list, cleaned

**Files:**
- Modify: `src/shared/agent.ts` (types, `AgentStatus.skills`)
- Create: `src/server/agent/skills.ts`, `src/server/agent/skills.test.ts`

**Interfaces:**
- Produces, in `src/shared/agent.ts`:
  - `interface AgentSkill { name: string; description: string; hint?: string }`
  - `type AgentSkills = { state: "pending" } | { state: "unreported" } | { state: "listed"; skills: AgentSkill[] }`
  - `AgentStatus.skills?: AgentSkills`, absent when no agent is starting or connected.
- Produces, in `src/server/agent/skills.ts`:
  - `const HIDDEN_BUILTINS: ReadonlySet<string>`
  - `const SKILL_CAPS = { name: 64, description: 200, hint: 120, count: 200 }`
  - `function cleanSkills(raw: unknown): AgentSkill[]`

- [ ] **Step 1: Write the failing tests** in `skills.test.ts`:
  - `"keeps name, description and hint from an ACP list"`: input `[{name:"rereview",description:"Re-review since my last patch set",input:{hint:"what to focus on"}}]` gives `[{name:"rereview",description:"Re-review since my last patch set",hint:"what to focus on"}]`.
  - `"drops a leading slash and known built-ins"`: `"/compact"`, `"clear"` and `"init"` are gone; `"/rereview"` becomes `"rereview"`.
  - `"drops names that aren't one token"`: `"re review"`, `"<img src=x onerror=alert(1)>"`, `""` and a non-string are all dropped. `"superpowers:brainstorming"` and `"release-notes"` are kept. The name pattern is `^[A-Za-z0-9][A-Za-z0-9._:-]*$`.
  - `"caps text and makes it one line"`: a 10 KB description comes out at most 200 characters with no `\n`, and so does the hint at 120. It uses `oneLine` from `prompt.ts`.
  - `"keeps the first of a duplicate name and at most 200"`: 5,000 entries give 200, and duplicates (compared case-insensitively) keep the first.
  - `"never throws"`: `null`, `{}`, `"x"` and `[1, null]` each give `[]`.
- [ ] **Step 2: Run** `pnpm test src/server/agent/skills.test.ts`. Expect FAIL: the module doesn't exist.
- [ ] **Step 3: Implement** `cleanSkills`, `HIDDEN_BUILTINS` and `SKILL_CAPS`, and add the shared types. Seed `HIDDEN_BUILTINS` with the commands from Task 1's recorded list that act on the session or the harness. At minimum: add-dir, agents, clear, compact, config, context, cost, doctor, exit, export, help, hooks, ide, init, login, logout, mcp, memory, model, permissions, plugin, resume, rewind, status, statusline, todos, usage, upgrade, vim. Give the constant a comment that it's the one place for the list.
- [ ] **Step 4: Run** the same test. Expect PASS.
- [ ] **Step 5: Commit** "Agent skills: the cleaned list type (CAR-251)".

---

### Task 3: A spawned agent's list from ACP, at any time

**Files:**
- Modify: `src/server/agent/acp.ts` (`AcpSpawn`, `start`, `AcpAgent`)
- Modify: `src/server/agent/runner.ts` (per-process list, `status()`)
- Modify: `test/fake-acp/agent.mjs`, `test/fake-acp/scenario.ts`, `test/fake-acp/README.md`
- Test: `src/server/agent/acp.test.ts`, `src/server/agent/runner.test.ts`

**Interfaces:**
- Consumes: `cleanSkills`, `AgentSkills` (Task 2).
- Produces:
  - `AcpSpawn.onCommands?(commands: unknown): void`, called for every `available_commands_update`, during a turn or between turns.
  - `Runner.skills(): AgentSkills | undefined`, which `status()` includes as `skills`.
  - Scenario fields: `commands?: Array<{name: string; description: string; input?: {hint: string}}>`, sent right after the `session/new` response; `commandsLater?: {afterPrompt: number; commands: …}`, sent between turns after the Nth turn ends.

- [ ] **Step 1: Write the failing tests:**
  - acp.test, `"reports available commands sent before any turn"`: with scenario `commands: [{name:"rereview",description:"d"}]`, `onCommands` gets the list after `spawn` resolves, with no `prompt` called.
  - acp.test, `"reports a list sent between turns"`: with `commandsLater` after the first turn, the update reaches `onCommands` before the second `prompt` is called.
  - runner.test, `"status lists the spawned agent's skills"`: `status().skills` is `{state:"listed", skills:[{name:"rereview",description:"d"}]}`.
  - runner.test, `"pending until the kickoff ends, then unreported without a list"`: with `hold: ["initialize"]`, `skills` is `{state:"pending"}`. After release, with no `commands`, it is `{state:"unreported"}` once the kickoff turn has ended.
  - runner.test, `"a respawned agent starts with no list"`: kill the agent (`crashOnPrompt`). Until the new process reports, `skills` is `pending`, never the old list.
  - runner.test, `"an empty list is listed, not unreported"`: `commands: []` gives `{state:"listed", skills:[]}`.
- [ ] **Step 2: Run** `pnpm test src/server/agent/acp.test.ts src/server/agent/runner.test.ts`. Expect the new tests to FAIL.
- [ ] **Step 3: Implement.**
  - **In `acp.ts`:** route `available_commands_update` to `opts.onCommands` whether or not a turn is running. Either register a client `onNotification(methods.client.session.update, …)` in `start()`, if the SDK still routes the same update to `ActiveSession` (check with the test), or run an idle reader between turns that hands the queue back to `prompt()`. Inside `prompt()`, the update must not reach `onCommands` twice.
  - **In `runner.ts`:** keep the list on the `Proc` (`proc.skills?: AgentSkill[]`) so a new process starts empty. `skills()` returns:
    - `undefined` when no process is starting or connected;
    - `pending` while there is no list and `#kicked` is false;
    - `unreported` when there is no list and the kickoff has ended;
    - `listed` once a list has arrived.
- [ ] **Step 4: Run** the same tests and `pnpm test src/server/agent/fake-acp.test.ts`. Expect PASS.
- [ ] **Step 5: Commit** "Agent skills: a spawned agent's list from ACP, between turns too (CAR-251)".

---

### Task 4: Invited agents report theirs; both kinds learn what `/name` means

**Files:**
- Modify: `src/server/agent/join.ts` (`JoinBroker`: list per joined session)
- Modify: `src/server/agent/host.ts` (`status()`, new `sessionSkills`)
- Modify: `src/server/mcp/server.ts` (new `skills` tool; `attach`'s two `instructions`; the intro's tool list)
- Modify: `src/shared/agent.ts` (`SKILL_INSTRUCTION`, appended to `JOINED_PREAMBLE`)
- Modify: `src/server/agent/runner.ts` (`introLine`'s tool list)
- Modify: `test/fake-acp/agent.mjs` (scenario `mcp.skills?: …[]`: call `skills` after `attach`)
- Test: `src/server/agent/host.test.ts`, `src/server/agent/join.test.ts`, `src/server/mcp/routes.test.ts`, `src/server/agent/runner.test.ts`

**Interfaces:**
- Consumes: `cleanSkills`, `AgentSkills`, `Runner.skills()` (Tasks 2–3).
- Produces:
  - `JoinBroker.setSkills(skills: AgentSkill[]): void` and `JoinBroker.skills(): AgentSkills | undefined`. Before `skills` is called, the result is `pending` until the session's first `next`, then `unreported`. It is cleared when the session ends.
  - `AgentHost.sessionSkills(secret: string, raw: unknown): Promise<{ ok: true; count: number }>`
  - MCP tool `skills`, with input `{token, skills: Array<{name: string; description?: string; hint?: string}>}` (zod, max 1,000 entries, the strings capped at the zod level too).
  - `SKILL_INSTRUCTION` reads exactly: "A reviewer message that starts with /name is a skill call: run that skill with your own skill mechanism, with the rest of the message as its input, on the context given; if you can't run it, say so in your reply."
- `host.status()`:
  - a spawned agent (`via` acp, or no join yet) gets `skills` from `runner.skills()`;
  - an invited agent (`via` mcp) gets `join.skills()`;
  - with neither, `skills` is absent.

- [ ] **Step 1: Write the failing tests:**
  - routes.test, `"skills stores an invited session's list"`: `attach`, then `skills` with `[{name:"rereview",description:"d"}]`. `host.status().skills` is `listed` with that list.
  - routes.test, `"skills needs a valid token"`: a wrong token gives the same error the other tools give.
  - join.test, `"pending until the first next, then unreported"`.
  - join.test, `"a new joined session starts with no list"`: A reports a list and leaves; then B joins, and the result is `pending`, without A's list.
  - host.test, `"a /name question reaches the agent through next unchanged"`:
    - open a review conversation with the text `/rereview focus on the retry`;
    - `sessionNext` gives `envelope` messages whose latest text is exactly that;
    - the `preamble` contains `SKILL_INSTRUCTION`.
  - runner.test, `"a skill call is never an ACP prompt"`: with the fake over MCP, ask `/rereview x`. No `session/prompt` in `acpLog` has text starting with `/`, and the `mcp/next` result carries `/rereview x`.
  - routes.test, `"attach tells the agent to report its skills"`: both `instructions` strings mention the `skills` tool.
- [ ] **Step 2: Run** the four test files. Expect the new tests to FAIL.
- [ ] **Step 3: Implement.** Register `skills` next to `detach`. Its description says: report your skills (name, one-line description, an optional input hint), call it once after attach and again when they change, and the list replaces the last one. Append one sentence to both `attach` instructions: "Then call skills once with your skills (name, description, input hint)." Add `skills` to `introLine`'s tool list. Append `SKILL_INSTRUCTION` to `JOINED_PREAMBLE`.
- [ ] **Step 4: Run** the same files. Expect PASS.
- [ ] **Step 5: Commit** "Agent skills: invited agents report theirs; a /name message is a skill call (CAR-251)".

---

### Task 5: The picker's logic (web, pure)

**Files:**
- Create: `src/web/agent/skills.ts`, `src/web/agent/skills.test.ts`

**Interfaces:**
- Consumes: `AgentSkill`, `AgentSkills`, `AgentStatus` (Task 2).
- Produces:
  - `function slashQuery(text: string, caret: number): string | null`: the text after a `/` that is the message's first character, up to the caret. Null when the message doesn't start with `/`, when the caret is past the first whitespace, or when the text holds a newline before the caret.
  - `function matchSkills(skills: readonly AgentSkill[], query: string): AgentSkill[]`: prefix matches first, then substring matches, case-insensitive, each group in list order.
  - `function insertSkill(text: string, name: string): { text: string; caret: number }`: replaces the leading `/query` with `/name ` and keeps the rest.
  - `function splitCall(text: string): { command: string; rest: string } | null`: any leading `/word`, using the name pattern from Task 2.
  - `type PickerState = { kind: "loading" } | { kind: "list"; skills: AgentSkill[] } | { kind: "none"; agent: string } | { kind: "nolist" }`
  - `function pickerState(status: AgentStatus | undefined): PickerState`:
    - an undefined status or `pending` gives `loading`;
    - `listed` with no skills gives `none`;
    - `unreported` or an absent `skills` gives `nolist`;
    - otherwise `list`.

- [ ] **Step 1: Write the failing tests**, one `it` per function, with these cases:
  - `slashQuery`: `("/re", 3)` is `"re"`, `("/", 1)` is `""`, `("/re x", 5)` is null, `("a /re", 5)` is null, `("/re\nx", 6)` is null.
  - `matchSkills`: for `[review-security, rereview, prerelease]`, `"re"` gives `[review-security, rereview, prerelease]` (prefix first), and `"RELEASE"` gives `[prerelease]`.
  - `insertSkill`: `("/re focus", "rereview")` gives `{text:"/rereview focus", caret:10}`.
  - `splitCall`: `"/rereview focus"` gives `{command:"rereview", rest:"focus"}`; `"/x"` gives `{command:"x", rest:""}`; `"hi /x"` and `"/ x"` give null.
  - `pickerState`: one case per state.
- [ ] **Step 2: Run** `pnpm test src/web/agent/skills.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** them.
- [ ] **Step 4: Run** the same test. Expect PASS.
- [ ] **Step 5: Commit** "Agent skills: the picker's matching and states (CAR-251)".

---

### Task 6: The `/` picker on all three agent boxes

**Files:**
- Create: `src/web/agent/SkillPicker.tsx`, `src/web/agent/SkillPicker.test.tsx`
- Modify:
  - `src/web/agent/AgentComposer.tsx`, the Ask agent box on a selection (its `textarea`, around line 256);
  - `src/web/agent/AgentThreadCard.tsx`, `AgentReplyBox` (around line 1212), which covers thread and span conversations;
  - `src/web/agent/ReviewConversationDrawer.tsx`, the drawer's `textarea` (around line 523).
- Create: `e2e/agent-skills.spec.ts`
- Modify: `scripts/verify-fast.mjs`: add an `E2E_MAP` entry that maps `src/web/agent/(SkillPicker|skills)`, `src/server/agent/skills` and `e2e/agent-skills.spec.ts` to `["agent-skills"]`.

**Interfaces:**
- Consumes: Task 5's functions, `agentStatusQuery` (`src/web/agent/api.ts`), `Spinner` and `SkeletonBar` (`src/web/Spinner.tsx`), and the combobox pattern from `src/web/home/Suggestions.tsx` (`SuggestionList`, `useSuggestionKeys`).
- Produces: `function useSkillPicker(opts: { text: string; setText(t: string): void; box: RefObject<HTMLTextAreaElement | null> }): { onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): boolean; picker: ReactNode; placeholder?: string }`. When `onKeyDown` returns true, the box's own handler stops. `placeholder` is the picked skill's hint while only `/name ` is in the box.

- [ ] **Step 1: Write the failing component tests** in `SkillPicker.test.tsx`:
  - `"opens on a leading slash and filters"`: typing `/re` shows a `listbox` with rows in `matchSkills` order. Each row shows `/rereview` with the typed prefix in `<b>`, plus the description.
  - `"Enter and Tab insert, never send"`: Enter on the first row makes the text `/rereview `, closes the listbox and doesn't call the send spy. Tab does the same.
  - `"Esc closes the picker only"`: Esc closes the listbox, the text stays `/re`, and the parent's Esc handler is not called.
  - `"Ctrl+Enter still sends with the picker open"`.
  - `"loading shows a spinner, never an empty list"`: in the `pending` state, `getByRole("status", {name: "Loading skills"})` and `aria-busy="true"` are present, and there's no "reports no skills" text.
  - `"the three non-list states"`, with the exact copy from Global Constraints.
  - `"agent text is plain text"`: a description `"<img src=x onerror=alert(1)>"` renders as text, and the DOM has no `img`.
  - `"the hint shows once a name is picked"`: the placeholder equals the hint.
- [ ] **Step 2: Run** `pnpm test src/web/agent/SkillPicker.test.tsx`. Expect FAIL.
- [ ] **Step 3: Implement** `SkillPicker.tsx` and wire `useSkillPicker` into the three boxes.
  - The list floats above the box: absolutely positioned, never in the flow.
  - Rows are at least 40px on touch, and descriptions wrap on a phone.
  - The slash name uses the accent token.
  - It shows at most 8 rows before it scrolls.
  - The listbox, `aria-activedescendant` and option roles follow `Suggestions.tsx`.
- [ ] **Step 4: Write the e2e** `e2e/agent-skills.spec.ts`. Use the fake ACP agent with `commands`, and set `test.use({ crbServer: "own" })` as `agent.spec.ts` does.
  - `"the review conversation lists the agent's skills and sends the call"`: type `/re`, pick with Enter, add `focus on the retry`, then send. The agent gets it through `next`: the scenario's `answers` match `/rereview`, and the reply shows. Assert that `acpLog` has no `session/prompt` starting with `/`.
  - `"a thread conversation and an Ask agent box on a selection"`: the same pick, one assertion each.
  - `"loading, then the list"`: use `hold: ["initialize"]`. Assert with `expectLoadingThen` from `e2e/fixtures.ts`: the spinner shows and "reports no skills" doesn't, then `releaseAcp`, then the rows.
  - `"an agent that reports none"` and `"an unlisted name is sent as typed"`: type `/rerevue x` and send. The message is stored and handed out unchanged.
  - `"the since view"`: the same pick in the Ask agent box on the since view.
  - `"the list moves no button"`: compare the Send button's bounding box with the list open and closed, then one click on it while the list is open.
  - `"phone: rows are tappable and the page doesn't scroll sideways"`: on the phone project, each row's height is at least 40, a tap inserts the name, and `expectNoPageOverflow` passes.
- [ ] **Step 5: Run** `pnpm test:e2e e2e/agent-skills.spec.ts` (both projects), then `pnpm flake-check e2e/agent-skills.spec.ts -g "loading"`. Expect PASS, 5/5.
- [ ] **Step 6: Commit** "Agent skills: the / picker in every agent box (CAR-251)".

---

### Task 7: The call in the conversation, docs, PR

**Files:**
- Modify: `src/web/agent/AgentThreadCard.tsx` (`HumanMessage`, around line 385)
- Modify: `docs/product-rules.md`, adding a section "Skills are the agent's" after "Agent threads are the reviewer's own"
- Modify: `test/fake-acp/README.md` (`commands`, `commandsLater`, `mcp.skills`)
- Test: `src/web/agent/AgentThreadCard.test.tsx`, `e2e/agent-skills.spec.ts`

**Interfaces:**
- Consumes: `splitCall` (Task 5).

- [ ] **Step 1: Write the failing tests.**
  - AgentThreadCard.test, `"a leading /word shows as a pill, then the text"`: `/rereview focus` renders `[data-testid="skill-pill"]` with the text `/rereview`, followed by ` focus`. A message `hi /x` has no pill. `/<b>x</b>` renders no pill and its text is literal.
  - In the e2e from Task 6: after sending, the message shows the pill.
- [ ] **Step 2: Run** them. Expect FAIL.
- [ ] **Step 3: Implement** the pill in `HumanMessage` for any leading `/word` (listed or not): a small rounded span, the slash name in the accent colour, and the message text stays copyable as a whole. Then write the product-rules section, in short paragraphs:
  - skills live in the agent;
  - the list comes from ACP or the `skills` tool and stays in memory;
  - a call is an ordinary message through `next`;
  - built-ins are hidden and can't act on the session;
  - an unlisted name still sends;
  - the loading, none and no-list states.
- [ ] **Step 4: Run** `CRB_NO_PHONE=1 pnpm verify:fast origin/master` (and the phone project for `agent-skills.spec.ts`) in the background. Expect PASS.
- [ ] **Step 5: Commit** "Agent skills: the call shows as a pill; product rules (CAR-251)". Push, then open a draft PR on Gilthans/carbonless with:
  - what changed;
  - what to QA (gallery#28 on a branch instance: type `/` in each box);
  - edge cases (an invited agent that never calls `skills`, a typed built-in, the since view);
  - `Fixes CAR-251`;
  - the attribution line.

  Draft the report's `Release note (new): Type / in any agent box to pick one of your agent's own skills, such as /rereview, and run it on that conversation.`

---

## Self-review

- **Spec coverage:**
  - The picker in all three boxes: Task 6.
  - Spawned and invited agents alike through `next`: Tasks 4 and 6.
  - The list from ACP: Task 3; from the `skills` tool: Task 4.
  - Built-ins hidden: Task 2.
  - Unlisted names sent: Tasks 5–6.
  - Three states (principle 8): Tasks 3–6.
  - The pill: Task 7.
  - Caps and plain text: Tasks 2, 6 and 7.
  - Since view: Task 6.
  - Phone: Task 6.
  - The spike re-check: Task 1.
  - Docs: Task 7.
  - One-tap chips are out of scope (CAR-204).
- **Types:** `AgentSkill`, `AgentSkills`, `cleanSkills`, `Runner.skills()`, `JoinBroker.skills()`, `pickerState` and `PickerState` are used with the same names throughout.
- **A gap closed:** the spec's "no list" state relies on "after it says it's ready". The plan defines that as `#kicked` for spawned agents and the first `next` for invited ones, so a list arriving just after "ready" reads as loading, not missing.
