#!/usr/bin/env bash
# Gallery case `github-artifacts`: GitHub's PR artifacts in Review Artifacts
# (CAR-575). Unlike `artifacts.sh` (the reviewer's own, local), these are
# published on the PR itself, through GitHub's PR artifacts API, so any
# carbonless that opens the PR imports them on its own. Two steps:
#
#   scripts/gallery/github-artifacts.sh         # the PR and four artifacts
#   (open the PR, tick lines of "CI report")
#   scripts/gallery/github-artifacts.sh next    # a new version of one, a delete of another
#
# Writes to the gallery only. Needs `gh` logged in with write access to it.
set -euo pipefail
export GALLERY_WORK="${GALLERY_WORK:-${TMPDIR:-/tmp}/crb-gallery-github-artifacts}"; mkdir -p "$GALLERY_WORK"
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
CASE=github-artifacts

# publish <name> <type> <commit> <body-file>: PUT by name, adds a version.
publish() {
	jq -n --arg type "$2" --arg commit "$3" --rawfile body "$4" \
		'{type: $type, commit_oid: $commit, body: $body}' |
		gh api -X PUT -H "X-GitHub-Api-Version: 2026-03-10" \
			"repos/$GALLERY/pulls/$PR/artifacts/$(jq -rn --arg n "$1" '$n|@uri')" --input - >/dev/null
	log "published $1 ($2)"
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
	HEAD_SHA="$(commit_all "relay: keepalive")"
	push_branch "case/$CASE" --force
	PR="$(open_pr "$CASE" "GitHub artifacts: the PR's own, imported into Review Artifacts" <<'BODY'
Gallery case for GitHub's PR artifacts (CAR-575). The artifacts below are
published on this PR on GitHub; a carbonless that opens it imports them on
its own, as read-only Review Artifacts under `github/<creator>/<name>`,
unreviewed and counted in the bar, each with a GitHub mark and a link:

1. `Summary.md`: the author's one-page summary (Markdown, rendered).
2. `CI report.md`: two versions on GitHub, the second is the one shown; tick
   a few lines, then run `scripts/gallery/github-artifacts.sh next`: after a
   Refresh, its third version carries your ticks as **Inconclusive**.
3. `Résumé of changes.md`: a name with spaces and accents.
4. `Perf page.html`: HTML with a `<script>`: shown as source, never run.
5. `Old notes.md`: names a commit that is not in this PR: listed under
   "other commits".

`next` also deletes `Old notes`: it reads **Removed on GitHub** (the copy
and its ticks stay).
BODY
	)"
	echo "$PR" >"$WORK/github-artifacts.pr"
	D="$WORK/art"; mkdir -p "$D"
	printf '# Summary\n\nThe relay keeps the connection alive.\n\n- `deliver` is async now\n- no behaviour change on errors\n' >"$D/summary.md"
	printf '# CI report\n\nunit: 412 passed\ne2e: 96 passed\n' >"$D/ci1.md"
	printf '# Résumé of changes\n\nOne function, one flag.\n' >"$D/resume.md"
	printf '<h1>Perf</h1>\n<p>p95 148 ms</p>\n<script>document.title = "ran"</script>\n' >"$D/perf.html"
	printf '# Old notes\n\nFrom an earlier attempt.\n' >"$D/old.md"
	publish "Summary" generic "$HEAD_SHA" "$D/summary.md"
	publish "CI report" generic "$HEAD_SHA" "$D/ci1.md"
	printf '# CI report\n\nunit: 412 passed\ne2e: 94 passed, 2 flaky\nlint: clean\n' >"$D/ci2.md"
	publish "CI report" generic "$HEAD_SHA" "$D/ci2.md"
	publish "Résumé of changes" generic "$HEAD_SHA" "$D/resume.md"
	publish "Perf page" embedded_html "$HEAD_SHA" "$D/perf.html"
	publish "Old notes" generic "0000000000000000000000000000000000000001" "$D/old.md"
	log "PR $PR: open it in carbonless (Files changed, Review Artifacts)"
else
	PR="$(cat "$WORK/github-artifacts.pr")"
	gallery_clone
	cd "$CLONE"; g checkout --quiet "case/$CASE"
	HEAD_SHA="$(g rev-parse HEAD)"
	D="$WORK/art"
	printf '# CI report\n\nunit: 412 passed\ne2e: 96 passed\nlint: clean\nbuild: ok\n' >"$D/ci3.md"
	publish "CI report" generic "$HEAD_SHA" "$D/ci3.md"
	N="$(gh api -H "X-GitHub-Api-Version: 2026-03-10" "repos/$GALLERY/pulls/$PR/artifacts?commit_oid=all" \
		--jq '.[] | select(.name == "Old notes") | .number')"
	gh api -X DELETE -H "X-GitHub-Api-Version: 2026-03-10" "repos/$GALLERY/pulls/$PR/artifacts/$N" >/dev/null
	log "CI report has a third version; Old notes deleted"
fi
