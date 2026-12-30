#!/usr/bin/env bash
# Gallery case `agent-code-refs` (CAR-267): a stack of three PRs, the lowest
# one force-pushed after the agent read it. The agent's link to its code
# still opens the commit it read, with the newer push said; a link to the
# commit's removed lines, and one to a commit GitHub never had, too. Only
# git and gh: no review is seeded (the agent's answer is each reviewer's own).
#
#   pnpm build && scripts/gallery/agent-code-refs.sh
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
CASE=agent-code-refs
LOWER="case/$CASE-lower"
MIDDLE="case/$CASE-middle"

write_base() {
	mkdir -p src
	cat >src/token.ts <<'EOF'
export interface Token {
  value: string;
  refreshToken?: string;
}

export function isExpired(t: Token, now: number): boolean {
  return Number(t.value.split(".")[1]) < now;
}

// Callers log in again when the token has expired.
export function current(t: Token): string {
  return t.value;
}
EOF
	cat >src/http.ts <<'EOF'
export async function get(url: string, token: string): Promise<Response> {
  return fetch(url, { headers: { authorization: `Bearer ${token}` } });
}
EOF
	cat >src/client.ts <<'EOF'
import { get } from "./http";
import { current, type Token } from "./token";

export async function orders(t: Token): Promise<unknown> {
  const res = await get("/orders", current(t));
  return res.json();
}
EOF
}

# The lowest PR: refresh(), in place of the comment on current().
write_lower() {
	cat >src/token.ts <<'EOF'
import { post } from "./http";

export interface Token {
  value: string;
  refreshToken?: string;
}

export function isExpired(t: Token, now: number): boolean {
  return Number(t.value.split(".")[1]) < now;
}

export async function refresh(t: Token): Promise<Token> {
  if (!t.refreshToken) throw new Error("log in again");
  const res = await post("/token", t.refreshToken);
  return res.json();
}

export function current(t: Token): string {
  return t.value;
}
EOF
	cat >>src/http.ts <<'EOF'

export async function post(url: string, body: string): Promise<Response> {
  return fetch(url, { method: "POST", body });
}
EOF
}

# The middle PR: a 401 is an error of its own.
write_middle() {
	cat >src/errors.ts <<'EOF'
export class Unauthorized extends Error {}

export function check(res: Response): Response {
  if (res.status === 401) throw new Unauthorized();
  return res;
}
EOF
}

# The PR under review: it only calls the other two.
write_top() {
	cat >src/client.ts <<'EOF'
import { check, Unauthorized } from "./errors";
import { get } from "./http";
import { current, refresh, type Token } from "./token";

export async function orders(t: Token, retried = false): Promise<unknown> {
  try {
    const res = check(await get("/orders", current(t)));
    return await res.json();
  } catch (error) {
    if (retried || !(error instanceof Unauthorized)) throw error;
    return orders(await refresh(t), true);
  }
}
EOF
}

# The lowest PR's push after the answer: refresh() renamed, and moved down.
write_lower_again() {
	cat >src/token.ts <<'EOF'
import { post } from "./http";

/** A signed value, and what gets the next one. */
export interface Token {
  value: string;
  refreshToken?: string;
}

/** Nothing to renew a token with: the user logs in. */
export class LoginNeeded extends Error {}

export function isExpired(t: Token, now: number): boolean {
  return Number(t.value.split(".")[1]) < now;
}

export async function renew(t: Token): Promise<Token> {
  if (!t.refreshToken) throw new LoginNeeded();
  const res = await post("/token", t.refreshToken);
  return res.json();
}

export function current(t: Token): string {
  return t.value;
}
EOF
}

gallery_clone
for b in "$LOWER" "$MIDDLE"; do
	if g ls-remote --exit-code --heads origin "$b" >/dev/null 2>&1; then
		log "deleting origin/$b (re-run)"
		g push --quiet origin --delete "$b"
	fi
	g branch --quiet -D "$b" 2>/dev/null || true
done
case_branches_start "$CASE"
(cd "$CLONE" && write_base)
BASE="$(commit_all "An API client with a token")"
push_branch "base/$CASE"
g checkout --quiet -b "$LOWER"
(cd "$CLONE" && write_lower)
READ="$(commit_all "refresh() gets a new token")"
push_branch "$LOWER"
g checkout --quiet -b "$MIDDLE"
(cd "$CLONE" && write_middle)
commit_all "A 401 is an error of its own" >/dev/null
push_branch "$MIDDLE"
g checkout --quiet -b "case/$CASE"
(cd "$CLONE" && write_top)
commit_all "Retry once with a refreshed token" >/dev/null
push_branch "case/$CASE"

FOOT='🤖 Generated with [Claude Code](https://claude.com/claude-code)'
pr() {
	local url
	url="$(gh pr create -R "$GALLERY" -B "$1" -H "$2" --title "$3" --body-file -)"
	log "PR: $url"
	printf '%s\n' "${url##*/}"
}
LOWER_PR="$(pr "base/$CASE" "$LOWER" "agent-code-refs (1 of 3): refresh() gets a new token" <<EOF
The lowest of the stacked case \`$CASE\`. Look at the top one, not this one: the agent there links to this PR's \`refresh()\`, and this branch was force-pushed after.

$FOOT
EOF
)"
MIDDLE_PR="$(pr "$LOWER" "$MIDDLE" "agent-code-refs (2 of 3): a 401 is an error of its own" <<EOF
The middle of the stacked case \`$CASE\` (on #$LOWER_PR). Look at the top one, not this one.

$FOOT
EOF
)"

# After the agent read it: the lowest PR's commit is dropped by a force-push.
g checkout --quiet "$LOWER"
g reset --quiet --hard "$BASE"
(cd "$CLONE" && write_lower && write_lower_again)
commit_all "renew() gets a new token" >/dev/null
push_branch "$LOWER" --force

AT="/pr/$GALLERY/$LOWER_PR"
pr "$MIDDLE" "case/$CASE" "agent-code-refs: the agent links to code in the PRs below, one pushed after it answered" <<EOF
A stack of three: #$LOWER_PR adds \`refresh()\`, #$MIDDLE_PR a 401 error, and this PR only calls both. After the agent's answer #$LOWER_PR was force-pushed: \`refresh()\` is \`renew()\` now, further down, and the commit the agent read is no longer on its branch.

With an agent invited, ask it in the review conversation: *Where does the new refresh logic come from?*

| Look at | In carbonless |
| --- | --- |
| Its link to \`refresh()\` | names #$LOWER_PR and has the new-tab icon; the tooltip says the file, lines and commit |
| A click | a new tab, your own review of #$LOWER_PR: on the commit the link names, its lines highlighted. An answer given now links to \`renew()\`, the newer push |
| Its links to this PR's own code | open here, no icon |
| What it calls this PR's change | \`refresh()\` isn't: it's from the PR below (the \`review\` tool lists the stack) |

The same without an agent: open these on your carbonless.

| Address | Shows |
| --- | --- |
| \`$AT?commit=$READ&path=src/token.ts&line=12&end=16\` | \`refresh()\` as the agent read it, before the force-push; the graph says a newer push exists |
| \`$AT?commit=$READ&path=src/token.ts&line=10&side=LEFT&base=$BASE\` | the removed comment, on the old side |
| \`$AT?commit=0123456789012345678901234567890123456789&path=src/token.ts&line=12\` | "This code is no longer available", and GitHub's link; never the code as it is now |

$FOOT
EOF
