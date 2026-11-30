# Fake ACP agent

`agent.mjs` is an ACP agent over stdio, built on `@agentclientprotocol/sdk`'s
`agent()`, that tests spawn in place of the reviewer's harness. Put
`FAKE_ACP_BIN` (`test/fake-acp/bin`, holding an executable named
`claude-agent-acp`, and the `.cmd` shim npm writes beside it on Windows)
first on `PATH`, write a scenario with
`writeAcpScenario(dir, {...})` and pass its path in `CRB_FAKE_ACP`; set
`CRB_FAKE_ACP_LOG` to a file to record every request it receives (with its
`pid`, plus a first `spawn` line with its `cwd`, argv and env names) and
every permission answer it is given, read back with `acpLog(path)`.

The scenario (`scenario.ts`, `AcpScenario`) names the agent, picks answers by
a substring of the latest message (`answers`, split into `chunks`), makes
permission requests before answering (`requests`, one `tool_call` each),
fails `initialize` (`initializeError`: stderr, exit 1) or crashes after the
first chunk (`crashOnPrompt`: exit 70), or closes its stdout there and
lingers (`lingerOnPrompt`). `stderr` is written to stderr as is at start. `child` starts a
long-lived child process at start, logged as `child` with its `pid` (a
stopped agent's tree must go with it). An answer with `stop: "error"` fails the prompt
with its `error` message. `hold: ["prompt"]` keeps a turn
after its first chunk and `hold: ["initialize"]` keeps the handshake, until
`releaseAcp(path, op)`; the fake polls the file every 20 ms, like the fake
gh, so a test gates on its own cue and never on the clock. A
`session/cancel` ends a held turn with `stopReason: "cancelled"`.
`commands` sends an `available_commands_update` right after the
`session/new` response, before any turn; `commandsLater: {afterPrompt: N,
commands}` sends one between turns, after the Nth turn ends (CAR-251).

**As crb's buddy over MCP.** When `session/new` carries an MCP server named
`crb` (HTTP, or stdio: the fake spawns it), every turn works through it the
way a joined session does: `attach` with the JSON line `{"review":…,
"request":…}` the kickoff prompt carries, then `next` → `reply` (the text
from `answers`, matched against the question's latest message) until none
waits. `mcp` in the scenario tunes it (`attach: false`, `replies: "none"`,
`tools`, `strayReply`, `detach`; `skills`: a list it reports with crb's
`skills` tool right after attach), and `mcpHttp: false` stops it advertising
HTTP so crb gives it the stdio bridge. An answer's `open` steps call
crb's `open` after `next` and before `reply`, in order (`ghThread: N`
takes the id of the Nth GitHub thread `review` lists); the reply's text
cites each by `{{cite:N}}`, a refused one left as is. Each call is logged as `mcp/<tool>`
without the token. `test/fake-acp/mcp-recorder.mjs` is a stand-in MCP
server for the fake's own tests. With no `crb` server, the fake answers
in the prompt's text as before (the ACP transport's tests).
