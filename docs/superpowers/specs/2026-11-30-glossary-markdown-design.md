# Glossary: Markdown definitions with file links (CAR-357)

A follow-up to the glossary (CAR-335, #302). Approved by the owner on 2026-11-30 ("Please focus on the rich definitions (357)").

## Definitions are Markdown, and file paths link into the review

> "I want a followup ticket to support markdown in the glossary. In particular, I want to support links to a file, so if EnrichmentWorker mentions the file in which it is defined (which is excellent), it can be become a link to that file that I can click on and see in the review" (owner, 2026-11-30)

**Why:** an agent's definition often says where a term lives. One click should take the reviewer there, without leaving the review.

### What the reviewer sees

- **Markdown:** the card and the panel's entry pane render a definition as GitHub-flavored Markdown: paragraphs, emphasis, `code`, lists, links and fenced code.
  - It is sanitized with the same allowlist as an agent's reply (`GithubHtml`). Raw HTML, handlers and `javascript:` links are dropped.
  - Headings render as bold text, at the card's size.
  - Images are not shown. Their alt text stays.
- **File links:** a path to one of the PR's files becomes a link with a small file icon, whether it is in `code` or in bare text. The link opens that file in Files changed, in the view the reviewer is on.
  - Three forms work: `path`, `path:line` and `path:start-end`. A line, when given, is scrolled to on the new side, as an agent reply's code links do.
  - A path the PR doesn't touch stays plain `code`: the review can't show that file.
  - On a phone, the link closes the bottom sheet and opens the file.
- **Entry links:** other entries' terms stay links, as today (wiki-style). They are matched on the rendered text, never inside a code span, a file link or a URL.
- **Lists:** the panel's list rows keep one line. They show the definition's text with its Markdown marks removed, truncated as today.
- **The agent:** `GLOSSARY_INSTRUCTION` adds: "Definitions are Markdown; say where a term is defined as `path:line`."

### Approaches

1. **Reuse the agent-reply pipeline (chosen):** `marked` → `GithubHtml`'s sanitizer → `linkCodeRefs` (`codeLinks.ts`, extended to a bare `path` of the PR), then entry links on the sanitized DOM's text nodes, the way Rendered Markdown underlines terms (`glossaryMarks.ts`). One sanitizer and one link builder. Links are always built by crb from a checked path, never from an href in the definition.
2. **Extend today's GlossaryText parser** (backticks only) with more inline syntax. No HTML anywhere, but it means a second, partial Markdown parser that drifts from GitHub's.
3. **Only file links, no Markdown.** Smallest, but the owner asked for Markdown.

### Rules and edge cases

- A link in a definition (`[text](https://…)`) opens in a new tab with `rel="noopener noreferrer"`, like a GitHub comment's. A relative href is dropped (only file paths link inside the review).
- No new storage and no new limits: a definition is still at most 2000 characters, counted on the source text.
- Definitions written before this keep their meaning: plain text is valid Markdown. A lone `*` or `_` may now read as emphasis, which is acceptable.
- Since view and an earlier patch set: links open the file in the view being shown (principle 9).

### Tests

- **Unit:** sanitizing (script, `onerror`, `javascript:`, raw HTML), the three path forms, a non-PR path, entry links not matched inside code or links, the one-line list text.
- **e2e:** a definition with a file link opens that file at its line, on desktop and phone. The agent's `define` with Markdown renders.
