#!/usr/bin/env bash
# Gallery case `artifacts`: review artifacts (CAR-438). Artifacts live in
# the reviewer's local review refs, never on GitHub, so this case is two
# steps, with the reviewer's own ticks between them:
#
#   scripts/gallery/artifacts.sh            # PS1: the PR, and its artifacts
#   (tick lines in the Review Artifacts tab)
#   scripts/gallery/artifacts.sh next       # PS2: a push; ticked lines carry
#
# Needs the branch instance running (source .envrc; see README.md here).
set -euo pipefail
export GALLERY_WORK="${GALLERY_WORK:-${TMPDIR:-/tmp}/crb-gallery-artifacts}"; mkdir -p "$GALLERY_WORK"
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
CASE=artifacts

# Attaches `file` at `path` on `side` of the review's current snapshot.
attach() {
	local side="$1" path="$2" file="$3"
	curl -fsS -X POST -F "side=$side" -F "path=$path" -F "file=@$file" \
		"$REVIEW_API/artifacts?key=$REVIEW_KEY" >/dev/null
	log "attached $side $path"
}

bench() { # <p50> <p95> <p99> <rps>
	printf '{\n  "endpoint": "/deliver",\n  "p50_ms": %s,\n  "p95_ms": %s,\n  "p99_ms": %s,\n  "rps": %s\n}\n' "$1" "$2" "$3" "$4"
}

shot() { # <label> <button colour>
	cat <<SVG
<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200">
  <rect width="320" height="200" fill="#f6f4f1"/>
  <text x="24" y="40" font-family="sans-serif" font-size="18">Sign in ($1)</text>
  <rect x="24" y="64" width="272" height="32" rx="4" fill="#fff" stroke="#bbb"/>
  <rect x="24" y="108" width="272" height="32" rx="4" fill="#fff" stroke="#bbb"/>
  <rect x="24" y="156" width="120" height="30" rx="4" fill="$2"/>
</svg>
SVG
}

if [ "${1:-}" != "next" ]; then
	gallery_clone
	case_branches_start "$CASE"
	cd "$CLONE"
	mkdir -p src
	printf 'export function deliver(d: string): boolean {\n  return fetch(d).then((r) => r.ok);\n}\n' >src/relay.ts
	printf '# notify\n\nDelivers webhooks.\n' >README.md
	commit_all "base: relay" >/dev/null
	push_branch "base/$CASE" --force
	g checkout --quiet -b "case/$CASE"
	printf 'export async function deliver(d: string): Promise<boolean> {\n  const r = await fetch(d, { keepalive: true });\n  return r.ok;\n}\n' >src/relay.ts
	commit_all "relay: keepalive" >/dev/null
	push_branch "case/$CASE" --force
	PR="$(open_pr "$CASE" "Review artifacts: evidence beside the diff" <<'BODY'
Gallery case for review artifacts (CAR-438). Artifacts are attached in the
reviewer's own carbonless, never to GitHub: open this PR in a branch
instance, run `scripts/gallery/artifacts.sh`, then:

1. Review Artifacts tab: `perf/bench.json` (base vs head), `shots/login.svg`
   (before | after), `notes/report.md`.
2. Tick a few lines, then run `scripts/gallery/artifacts.sh next` (a push
   plus a fresher bench on the new head).
3. The ticked lines now read **Inconclusive** (yellow) until ticked again;
   old evidence reads "Possibly outdated".
BODY
	)"
	echo "$PR" >"$WORK/artifacts.pr"
	crb_open "$PR"
	D="$WORK/art"; mkdir -p "$D"
	bench 120 212 340 480 >"$D/b.json"; bench 90 148 260 610 >"$D/h.json"
	shot before "#c0c0c0" >"$D/b.svg"; shot after "#2f9e44" >"$D/h.svg"
	printf '# Load test\n\nRun on the staging box, 60 s, 32 connections.\n\n- p95 improved\n- no errors\n' >"$D/r.md"
	attach base perf/bench.json "$D/b.json"; attach head perf/bench.json "$D/h.json"
	attach base shots/login.svg "$D/b.svg"; attach head shots/login.svg "$D/h.svg"
	attach head notes/report.md "$D/r.md"
	log "open: $REVIEW_URL?key=$REVIEW_KEY (tab: Review Artifacts)"
else
	PR="$(cat "$WORK/artifacts.pr")"
	gallery_clone
	cd "$CLONE"; g checkout --quiet "case/$CASE"
	printf 'export async function deliver(d: string): Promise<boolean> {\n  const r = await fetch(d, { keepalive: true });\n  if (!r.ok) throw new Error(String(r.status));\n  return true;\n}\n' >src/relay.ts
	SHA="$(commit_all "relay: throw on failure")"
	push_branch "case/$CASE"
	crb_open "$PR"; wait_head "$SHA"
	D="$WORK/art"; bench 80 139 245 640 >"$D/h2.json"
	attach head perf/bench.json "$D/h2.json"
	log "PS2 pushed; perf/bench.json has a fresher head version"
fi
