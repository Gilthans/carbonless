# Rendered Markdown: selecting text offers the selection bar (CAR-356)

A follow-up to the glossary (CAR-335, #302). The owner, 2026-11-30: "go ahead and implement 356".

> "Yes, you can open that ticket. Please start work it once #302 is merged" (owner, 2026-11-30, on "Rendered Markdown view: selecting text offers the selection bar (Glossary, Comment, Ask agent)")

**Why:** the Rendered view is where a reviewer reads a Markdown file. Today they must switch to Text to define a word, comment on a passage or ask the agent about it.

## What the reviewer sees

- Selecting text inside a rendered block, on the new side or the old one, shows the same floating selection bar as the Text view: Comment, Ask agent and Glossary. On a phone, it appears after the native long-press selection, as in the Text view.
- **Glossary:** the selected text, as the Text view uses it (one line, a word or a name). Its "Switch to Text to add a term" tooltip goes away.
- **Comment and Ask agent:** they act on the source lines of the blocks the selection touches, from the first block's first line to the last block's last line, on the side the selection is on. There are no columns: a rendered character can't be mapped back to the source exactly.
  - Comment follows the Text view's rules on those lines. Lines outside GitHub's diff (an unchanged block) can't take a comment, and the button gives the usual reason.
  - Ask agent works on any lines, as in the Text view.
  - The block's own Comment button stays.
- A selection that spans both sides, or leaves the file, shows no bar, as in the Text view.

## Approaches

1. **Feed the existing SelectionBar from the Rendered view (chosen):** on `selectionchange`, find the `md-block` elements at the range's ends. Their source line ranges (`data-new-lines`, or the old side's) make a `CodeSpan` with `rendered: true` and the selected text. The bar, its actions and their availability rules stay as they are.
2. **A separate bar for the Rendered view:** more code, and it would drift from the Text view's actions.

## Tests

- **e2e:** select a word in a rendered paragraph, define it, and its underline appears. Select across two blocks, Comment, and the composer opens on their lines. An unchanged block's Comment is disabled with the reason, while Ask agent opens. The since view works too. Phone included.
- **Unit:** the span a selection makes: one block, several blocks, the old side, and a selection crossing both sides gives none.
