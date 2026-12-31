# carbonless design language

Dark, calm surfaces; color only where it means something; one burst of
brand color in the logo and a few gradient touches. Reference:
[brand-board.jpg](brand-board.jpg) (ignore its tagline and URL: there is none).

## Tokens

All colors live in one place, the `@theme` block of `src/web/index.css`
(Tailwind's own palette is switched off). Use them as Tailwind colors:
`bg-surface`, `text-muted`, `border-line`, `bg-ok/10`. Every pair the UI
uses is checked for WCAG AA in `src/web/theme.test.ts`; add new pairs there.

| Token | Use |
| --- | --- |
| `canvas` `surface` `raised` `overlay` `pressed` | page, cards/header, section and file headers, tooltips/hover, pressed |
| `band` | subsection bands (Human/Bot reviews) and thread card headers: between `surface` and `raised` |
| `line` / `line-strong` / `edge` | decorative dividers / outlines of controls (3:1) / floating layers, scrollbars. The file tree's resize handle is a `line` rule, `line-strong` under the pointer and `accent` (2px) while focused or dragged |
| `ink` `ink-soft` `muted` `faint` | text, strongest to weakest (all 4.5:1 on every surface) |
| `label` | letter-spaced violet capitals for section labels |
| `invisible` `invisible-strong` | hidden characters in code, nothing else: near-neutral stone greys, apart from the comment color and `faint`; not for text. `invisible`: whitespace marks (spaces, tabs, line endings) and the 10% chip behind an escape; `invisible-strong`: the escape's label, a notch up |
| `accent` `link` | focus rings, the pointed-at cluster rail, selected segment, current file; links. `accent` is also unread: the dot on an agent pill, handle or bubble (and in the file tree) for an agent message not seen yet, and the "new" rule above it; and the 2px bracket that ties a split or joined line's group in the diff's gutter (CAR-130); never a state |
| `add-done` `del-done` | reviewed lines: quieter add/del tints, text at full contrast |
| `ok-wash` | a finished file's header: an opaque green wash on `raised` (it sticks over the diff) |
| `mark-tint` (utility) | `accent` at 8% as an inset shadow over every cell of a row: a thread's commented lines, and a line landed on from a thread link (it fades, instantly with reduced motion). Over add/del/context it keeps all code text at 4.5:1 and green/red apart |
| `person-1`…`person-7`, `person-N-edge` | a person's comments in threads: an opaque wash in place of `raised` inside a border of the same hue (the edge is also their avatar fallback). Blues to violets and two greys (warm stone, cool slate): at least 40° of hue from the deleted/failing reds and 25° from the add/ok green and warn yellow (no warm hue clears both red and yellow, hence seven); never the agent's (40° of OKLCH hue from its teal, and at least 4 OKLab ×100 from its wash and edge even for a grey); in slot order neighbours take another family (navy, purple, azure, indigo, stone, violet, slate, then navy again), so the first two speakers, the commonest pair, never share a kind (theme.test.ts: OKLab distance between every two, more between neighbours); all text at 4.5:1 |
| `agent` `agent-edge` `agent-ink` | the reviewer's own agent (review buddy) and nothing else: the agent's messages (a `raised` box inside `agent-edge` with an `agent-ink` rail on the left), the agent card's border, its bubble, the sparkle and the tree's second dot. Teal, its own colour: at least 40° of hue from the deleted/failing reds and 25° from the add/ok green ink, warn yellow, `done`, violet and every hued person tint, 40° of OKLCH hue and apart in OKLab from every person tint, greys included (so nobody's messages pass for the agent's); text and the ink at 4.5:1 (theme.test.ts). The `add` wash is 17° away: the agent bubble, which sits on added rows too, is told apart by its `agent-edge` border and its `agent-ink` sparkle and count, not by its wash. Never a state colour: an agent thing that is waiting, failing or done takes `warn`, `bad` or `ok` like anything else |
| `span` (`span-mark` utility) | a thread's exact characters (a span comment): an opaque navy of the accent's hue behind them and a 2px `accent` underline, on top of `thread-mark`'s lines. Opaque so every code and syntax color keeps 4.5:1 on any row kind (theme.test.ts) |
| `cluster-seam` (utility) | where a cluster starts right under another of the same colour (same state, same row kind; e.g. two blocks of an added file, both unreviewed): a 1px hairline at the top of its first row, `canvas` at 45% over the row's own colour, so each cell reads a shade darker of itself. A background image: no height, under the text and the marks' washes, not on the rail. Never between clusters of different colours (their colours already part them), nor where a kind row, a thread, a cross-off note or a collapsed whitespace row sits between (owner, 2026-11-24) |
| `line-picked` (utility) | lines picked by their numbers in Files changed: the numbers in `ink` on `accent` at 35%, the row under a 10% accent wash; Escape clears |
| `shade`, `shadow-*` | the one shadow color and the shadows built from it |
| `magenta` `orange` `yellow` `teal` `violet` | brand: logo, gradients (`BrushStroke`, `cta`), never meaning |

## Color semantics

Code-review conventions win over the brand palette:

- **Added / reviewed / approved / passing** = green (`ok`, `ok-fill`, `add*`), leaning teal to sit with the palette.
- **Deleted / failing / changes requested / conflicts** = red (`bad`, `del*`), leaning magenta.
- **Pending / warning / partly done** = yellow (`warn`, the brand yellow).
- **Merged / crossed off** = violet (`done`, `crossed*`); crossed off is always hatched (`hatch`) or marked ⊘.
- **Unreviewed** = neutral grey (`unreviewed`).
- Accent and links are periwinkle rather than a palette hue: the palette has
  no blue, its violet would read as crossed off, and teal as green; periwinkle
  is the familiar link/focus blue, nudged toward the violet, at 4.5:1+.
- The draft badge is grey in "What it does", as on GitHub.
- A description taller than 280px is clipped there with a fade into
  `surface` and a centred "Show more" / "Show less" toggle (chevron, ≥40px,
  `aria-expanded`), like a thread card's; shorter ones show whole. A height,
  not a line count: headings, lists, code and images share no line height.
- Brand gradient only where no convention exists: the active tab's underline, primary actions (`cta`), the header glow, the logo.

Syntax highlighting (`src/web/files/syntaxTheme.ts`) uses lightened brand
hues, each at least 25° of hue from the added and deleted inks (keywords are
orchid, not pink), so it never competes with added and deleted lines. The
contrast test enforces both the 4.5:1 and the hue gap.

Reviewed clusters are not dimmed with opacity (that broke 4.5:1): their
add/del tints fade to `add-done`/`del-done`, with the green rail and checked
box marking them.

## Invisible characters

Code shows what it is made of, Notepad++ style (`src/web/code/`): spaces
as `·` (a lone space between two printing characters stays plain: it is
ordinary spacing; runs of two or more, and a space at either end of the
line or next to another blank, keep their dots, so a trailing space that is
a line's only change still shows), tabs as `\t` padded to the next tab stop (the head's
`.editorconfig` `tab_width`, else a numeric `indent_size`, else 4; a
config over 64 KB is ignored; wide
characters and emoji count two columns), line endings as `\n` / `\r\n`,
all in `invisible`: a dim stone grey, upright, at about half the contrast
of the syntax's italic blue-grey comments, so a mark never reads as code or
as a comment (owner, 2026-11-22 and 2026-11-23: "a little more muted and
subtle", then "even dimmer"; at most 55% of a comment's contrast, at least
2:1 on every row, span and find, 1.4:1 inside a word mark, `theme.test.ts`). Characters that would print as nothing or as a lookalike
blank (controls, zero widths, BOM, soft hyphen, tags, unusual spaces,
separators, stray variation selectors) show as `\uXXXX` in
`invisible-strong` on an `invisible` chip (10%), a notch above the
whitespace marks and legible on every background (principle 2: 3:1 on
rows, span and find, 2:1 inside a word mark), named in a tooltip (hover or tap); bidi controls get a `warn`
tint and text instead. Settings' "Show
hidden characters" switch hides only spaces, tabs, line endings and a
file's byte order mark (a U+FEFF that starts its first line: encoding, not
content; owner, 2026-11-08): other escapes always show (principle 2), and
a changed first line that starts with a BOM warns while they are off. Only a short list of invisibles doing their job stays
unescaped, and anything unsure is escaped: ZWJ/ZWNJ after a virama on a
letter of its own script, ZWNJ between joining letters of one
script (IDNA CONTEXTJ, Joining_Type generated from Unicode data by
`scripts/gen-joining-types.mjs`), ZWJ inside an emoji sequence,
VS15/VS16 after an emoji or in a keycap, and the tags of the three RGI
subdivision flags. Ideographic variation selectors are always escaped. Markers are generated content, so a copy gives the
original text. Sources spell such characters as `\u` escapes; a test fails
on any raw one.

Out of scope: homoglyphs (a Cyrillic `а` for a Latin `a` shows as itself),
and the ordinary bidi of natural right-to-left text, which can reorder
neutral punctuation next to it without any override.

## Hunk headers and hidden-lines rows

A hunk's heading is the function or class git's funcname rules find above
it, as GitHub shows it (`src/server/diff/headings.ts`; in the since view,
found in the new side's file, what the reviewer reads), in `muted`
monospace, cut with an ellipsis at the diff's visible width (the whole text
in a tooltip when cut; on touch, it scrolls sideways inside itself, with no
scrollbar: a drag shows the rest and loads nothing, a tap is a tap on its
row). It shows once per hunk, on the row right above the hunk's lines: the
hidden-lines row when one sits directly above the hunk (after "N hidden
lines", or after its spinner while they load), else after the hunk's own
`@@ -a,b +c,d @@` (a hunk at the top of the file, a gap fully loaded, or
loaded lines between the last hidden run and the hunk). A heading is plain
text.

A hidden-lines row's arrows sit on its left: ↑, ↓ or ↕ alone, or ↓ above ↑
(like GitHub's) when both apply. The whole row is their pointer target:
with one arrow, a click anywhere on the row presses it; with two, the top half
presses ↓ and the bottom half ↑. The arrow a click would press lights up
(`pressed`, `ink`) as the pointer moves, and the row has the pointer
cursor. The row's own controls (a thread bubble, the file bubble, Retry)
keep their clicks; a row with no arrow (its lines loading, nothing left)
doesn't react. The keyboard has the arrows themselves, one stop each. On
touch each arrow is 40px, so each half of a two-arrow row is too.

## Whitespace-only rows

Settings' "Ignore whitespace" matches a hunk's removed and added lines with
whitespace-equal lines on the other side (`src/web/files/whitespace.ts`,
over the whole hunk, context lines included, since git often splits a
re-indented block over a context line; it may show more as changed than
`git diff -w` does, never less: `docs/product-rules.md`) and draws them as
quiet rows: a
removed line and its added twin in the same cluster as one row with both
line numbers in `faint` (no add/del gutter) and the new side's text; a line
whose twin is a context line or sits in another cluster as a one-sided row
with its one number and its own text. Both carry a `~` sign in `faint`
(accessible name and tooltip "Whitespace only") and a `band` background, so
they read as a change, only a quiet one, never as an unchanged line. A cluster that is all such pairs collapses to one `band` row carrying
the cluster's rail and controls as any cluster, "Whitespace only · N lines"
in `muted` and a chevron in `faint` together as one disclosure button (named
by its visible text, no `aria-label`; 40px tall on touch; tooltip "Show
lines" / "Hide lines"; `aria-expanded`, and `aria-controls` on the rows'
`tbody`) that shows its rows below it, collapsed again whenever the file
opens or the setting turns on. The button gives way to the plain text while
a thread bubble keeps the rows showing, or while a thread link's landing
highlight is on one of them; a landing also opens the cluster, so once the
highlight fades the rows stay under the reviewer and the button is back to
collapse them. A reviewed collapsed row
keeps the green rail and checked box, as any cluster.

## Find in PR

While the find bar is open, a hit is painted on its matched characters, in
a code line, a file header's path or a tree name. Two utilities
(`src/web/index.css`), only while the bar is open:

- `find-mark`: every hit. An opaque `find` tone (`#101c8e`, the accent's
  hue, more saturated than `span`'s `#182a62`), apart from `span` and every row wash. Every
  syntax color and `code-ink`, `faint`, `add-ink` and `del-ink` keep 4.5:1
  on it (`theme.test.ts`). Over a thread's `span-mark` the find shows: it is
  the thing in hand.
- `find-current`: the hit being stepped on. The brand orange with `canvas`
  text (7.1:1), `!important` on the span and its descendants because syntax
  tokens set inline colors; light text on the orange would be under 3:1.

A hidden-character marker inside a hit is wrapped the same way. Inside a
pair's word tint the hit is its own element, so its paint is on top.

The bar itself is a strip across the very top of the page, above the app
header, opaque `surface` with a `line` border and `shadow-header`, sticky
at the top: it pushes the page down by its height and the sticky stack
sticks under it. On desktop one row, its controls at the right, the header
(its buttons too) right under it; on a phone two rows, in the header's
place (the header is hidden while it shows). Its controls never move while
it is open.

## File change kinds

Every file, in its header and in the tree, has a 12px icon before its
path for what happened to it (`src/web/files/changeKind.tsx`), GitHub's
diff octicons, so the shape alone tells them apart: plus in a square
(added, `ok`), minus (deleted, `bad`), dot (modified, `warn`, never green
or red), arrow (renamed, `muted`), slash (type changed, `muted`). Its
accessible name says it ("Added", "Renamed from <old>", "Mode changed:
100644 → 100755"); the header icon shows it on hover, and the path's and
the tree row's tooltips start with it, so touch and keyboard get it too.

## File counts

Every file header and tree row shows `+X −Y` (`ok`/`bad`) and its cluster
count with a stack icon, whatever unit the progress bar's unit picker (one
compact native `<select>` of `UNITS`, CAR-534) picks (`ChangeCount`,
`src/web/files/status.tsx`). The unit switches only
progress: the bars and the "3 / 8 lines" style fractions. In the header the
counts sit beside the path, so a phone's second row keeps room for the
actions and the progress; the header's progress summary names them ("3 lines
added, 2 deleted · 2 clusters").

## Image files

An image shown as Image (`src/web/files/renderers/image/`) gets a `band`
toolbar under its header and a stage above its review rows:

- **View switch:** one segmented control of icon buttons at the toolbar's
  start (`ViewSwitch`): Slider and Fade (two versions in the unified view;
  else one Image button), then Text where offered (SVG), then Binary.
  The shown one is pressed. A file with more than one renderer gets the
  same control in a `band` row of its own over Text and Binary, so the way
  back is always there; a file with one renderer gets none, and its layout
  doesn't change. There is no "Show as" chip in the header.
- **Toolbar:** after the switch (Image only), dimensions before → after
  (`del-ink` → `add-ink`; a `SkeletonBar` until both sides load) with the
  byte sizes, and Fit / 1:1. Every control is an icon with a tooltip,
  40px tall.
- **Stage:** a `checker` checkerboard (`checker-a`/`checker-b`, behind
  images only, never text) the larger width by the larger height of the two
  images, each pinned top-left. Fit never enlarges; 1:1 scrolls inside the
  stage's frame, never the page. While loading: the shared `Spinner` over a
  4:3 stage with `aria-busy`.
- **Slider:** a 2px `ink` handle; `before`/`after` tags in `del-ink`/`add-ink`
  on `canvas/85` in the top corners (above the stage, in a row of their own,
  when it shows smaller than 240 × 96). The range over the stage is invisible;
  its focus rings the stage in `accent`.
- **Single versions** (side-by-side, added, deleted): a 2px `bad/55` or
  `ok/55` inner edge; side-by-side stacks below the `@lg` container width.
  Added and deleted get an uppercase label, `add-ink` on `add` or `del-ink`
  on `del`.
- **Can't show it:** no stage; a `warn` alert icon in the toolbar beside
  the byte sizes, and the binary rows below as for any binary file.

## Finished files

A file the progress counts done (`FileView.done`: every cluster reviewed or
crossed off) is green, so scrolling finds what's left: its header is
`ok-wash` with a 3px `ok-fill` left edge and an `ok-fill/50` section border, open,
closed or stuck; its tree row gets `ok/8` with a 2px `ok-fill` edge (the
current row keeps its accent). Crossed-off files keep their purple cues on
top; the pressed Undo cross-off keeps a `crossed` edge so it shows at 3:1 on
the wash. Unfinished files are unchanged, and an undo drops the tint at once.

## Saving review state

Cluster state actions show at once; the page syncs the server to them in
the background (`src/web/files/stateSync.ts`) and never rolls one back. Unsaved
state shows in one small stack fixed at the bottom of the window
(`SyncNotices`): above the floating Files button while there is one, bottom
right once the file tree is a sidebar (md+), so neither is covered.

- **Delayed** (`role="status"`, `warn`): a clock, "Saving N changes…", why it
  waits (e.g. "Can't reach crb" or the server's message) and the files, once a
  change has waited 5 s (transient failures retry with backoff meanwhile; a
  new change retries at once). It goes away by itself once everything is
  stored.
- **Not saved** (`role="alert"`, `bad`): an alert icon, the changes the server
  refused (the change and file, or a count and the files), the error, and a
  40px Retry that resends every unsaved change. A 400 names the refused
  changes (`keys`), which stay here while the rest are sent again at once (a
  400 without keys is split per file, then in halves); any other refusal
  keeps the whole request here. Everything else keeps syncing. Five
  transient failures in a row for waiting changes also turn the yellow
  notice red (the last error and Retry) while retrying goes on; a stored
  write clears it.
- **Not posted** (`RefusedWrites`, `bad`): every thread write GitHub refused
  (reply, new comment, edit, delete, resolve, unresolve), under one 40px red
  chip at the stack's end (alert icon, count, chevron; "N not posted") on
  both pages, until each is retried successfully or dropped (owner: "an
  always on thing that allows to either retry or drop"). It can't be
  dismissed; it opens and closes their list, which opens by itself when a
  write is newly refused (not for ones kept from before a reload). Each
  item: the action and where (`file:line`, mono), one clipped line of its
  text (what Retry sends: the box, edit or new comment; a delete's
  comment; "No text" in `muted` italics when there's none), GitHub's
  reason in `bad`, then 40px Retry (spins while retrying; the item stays
  until GitHub takes it; with nothing to send it is `faint`,
  `aria-disabled`, "Nothing to send") and Drop. A Retry refused again
  reopens the list, and each refusal is announced (`role="alert"`,
  visually hidden). After a confirmed Drop, focus goes to the next item,
  else the chip. Drop swaps the
  buttons for an in-place "Drop this? Its text is lost" (resolve, delete:
  "Drop this?") with Cancel (focused; Escape too) and a red Drop. "Retry
  all" heads the list when more than one can be retried. Kept in
  `localStorage` beside the drafts (`crb:refused:…`; a refused verdict
  under the review's own key), so a reload lists them again.

Both are `tone/10` over an opaque `raised` card with a `tone/50` border.
While one shows, the file list's end is padded by how far up the notices
reach (`--sync-notices`), so the last header can scroll clear of them.
Leaving the page with anything unsaved asks first (`beforeunload`).

## Loading

Design principle 8: loading never looks empty. Two shapes, both shared
(`src/web/Spinner.tsx`):

- **Spinner**: the octicon sync arrows spinning in `muted` (still under
  reduced motion), a tooltip and an accessible name saying what is loading
  ("Loading comments", "Loading diff"), `role="status"` so it can be found
  by that name; an icon-only one isn't read out as it appears, so many on a
  page stay quiet. Visible text beside the icon when the slot has room
  ("Opening…"). For a small slot (a chip, a gap row) or a whole page whose
  code is on its way. Inside a control that has its own name (a thread
  bubble), the bare `SpinnerIcon`.
- **Skeleton**: `SkeletonBar`, `h-3` `overlay` bars pulsing where text will
  be, in the frame of what is coming (a section, a card, the header's
  title), the region `aria-busy` with a screen-reader "Loading…".

A spinner appears in place; showing or hiding it never moves anything
(owner, 2026-11-02: "Make sure spinners appear somewhere static so the UI
doesn't jitter"): it takes a fixed slot kept whether or not it spins (the
busy sign by Home's view name, the open box's, the Files bar's), replaces
something of its size (a chip's icon, a section's count, held as wide as
two digits), or is laid over, letting taps through (the file tree's). Tests hold the answer and
compare bounding boxes before, while and after.

No 0, "None", empty meter or empty-list text shows until the answer says
so; an error replaces the spinner in `bad`, or a `warn` notice where only
a part is missing (flag uncertainty: "Threads not shown").

## Settings

A gear (tooltip "Settings", 40px) at the right of the app bar's last row,
so it stays in the compact sticky header too. It opens a small popover
under it, a bottom sheet on a phone (`<dialog>`; Escape, a click outside or
the backdrop, and Close on the sheet close it, focus back on the gear).
Each setting is a full-width switch row (`role="switch"`, 44px), in this
order: "Show hidden characters" (`crb.code.invisibles`, on by default),
"Ignore whitespace" (`crb.diff.ignoreWhitespace`, off by default) and "Side
by side" (`crb.diff.sideBySide`, off by default; old file left, new right,
`src/web/files/sideBySide.ts`), each a `viewSetting`
(`src/web/viewSettings.ts`) remembered in `localStorage` and taking effect
at once, without a reload. On Files changed, `w` flips "Ignore whitespace"
and `s` "Side by side" (`src/web/files/viewShortcuts.tsx`, listed in the
help under Files changed); on desktop their rows show the key as a cap
after the label (the help's `Keys`), out of the switch's name.
More rows go into `SettingsList` (`src/web/Settings.tsx`). Below them, on
desktop only, "Keyboard shortcuts" (keyboard icon) opens the shortcuts help.

## Keyboard shortcuts help

`?` (outside a text field) toggles a centred modal `<dialog>` titled
"Keyboard shortcuts", Gmail-like: one section per group (Global, Files
changed, Overview, Threads; empty ones left out), the current page's group
first, each row a short label and its keys as caps (`kbd`, monospace, a
`line-strong` border; Mod shows as Ctrl, or ⌘ on a Mac). Escape, `?`, the
✕ (40px, tooltip "Close", rendered inside the dialog with `TooltipLayer` so the top layer doesn't cover it) or a press on the backdrop close it; Tab stays inside and focus goes back
where it was. Phones don't get it: no Settings entry below `sm`, and no
sheet (`?` from a hardware keyboard still opens the same dialog, within
the viewport).

## Thread cards (Details)

"Human reviews" / "Bot reviews" each open with a `band` strip across the
section (icon in `label`, title in `ink`, then the unresolved/resolved
two-way choice, a pill of two radios in a `line` outline, the chosen side
filled in its tone: `warn` unresolved, `ok` resolved, `overlay` at 0; then
the Drafts chip), quieter than the section's `raised` title band. Each thread is a
bordered (`edge`) card on `surface`:

1. a `band` header row: status icon (yellow unresolved, green resolved),
   "Unresolved thread by <avatar> <author> · opened <time> · updated <time>"
   (`RelativeTime`; "updated" only when it differs; "Resolved" itself in
   `ok`, so a resolved thread is unmistakable), then on the right
   `ThreadStatus` (`src/web/threads/`): the comment count (comment icon +
   number, named "N comments") and, when the viewer is in the thread's
   attention set (`yourTurn`), a `warn` dot named "Your turn" (never on a
   resolved thread); then the "no reply" / "outdated" chips, then a red (`bad`)
   "different snapshot" chip when the code pane can't be shown to be what the
   commenter saw (`docs/faq.md`; focusable, 40px, its tooltip says which
   commit and when); wraps on a phone. No resolve control here: it's the
   Resolve button inside Show more;
2. path:line in mono `link`, a 40px link to that line in Files changed;
3. the code pane (`code`, commented lines with the accent rail and
   `mark-tint`) beside the first comment, stacked on a phone. The comment
   sits on its author's tint (below): GitHub's text, apart from the card
   and the code. Both are clipped while the card is closed;
4. one 40px "Show more" toggle for the whole thread, centred on its own row (chevron, `link`,
   `aria-expanded`), with "· N replies" (discussion icon) when there are
   any and a `warn` clock for the viewer's pending ones; it shows whenever
   there's more: clipped text or code, a reply, or something the viewer may
   do. Closed at first (open at once on a thread with a draft, and in the
   Drafts filter; focusing into a clipped comment opens it too). Opened:
   the code and the first comment in full, every reply on a `line` rail
   (`ThreadComments`, shared with Files changed), then the reply box with
   the Resolve button beside it (below it on a phone), then "Show less".
   Each reply is its author (20px avatar, bot icon), its published time
   and its text on the author's tint; the viewer's own pending reply has a
   `warn` clock ("Pending, only you see it") instead of a time. A spinner while the comments load
   (they are read in the background from the thread list on, visible
   threads first, so it rarely shows), an error with Retry, "Deleted on
   GitHub" for a thread gone since it was listed, and a `warn` alert with
   "N missing" ("N comments couldn't be loaded") when fewer came than the
   thread counts.

**People.** Every comment's author has a round avatar beside their name
(GitHub's `avatarUrl`, 20px, 16px in a card header; `alt=""`, lazy, fixed
size), or, with none or a broken image, their initial on their
`person-N-edge`. Each person's comments sit on their tint
(`person-N` wash, `person-N-edge` border), the same in every thread of
the PR, Details and Files changed alike (`src/web/threads/people.tsx`):
tints go out in the order people first spoke anywhere in the PR, so no two
share one until the seven run out (then they start over); the viewer, not
having spoken yet, comes after everyone. Someone new only ever speaks
last, so a new comment never changes anyone else's tint. They are worked
out from what the PR lists now, never stored, so they are stable only
against additions: a deleted comment or thread can shift everyone who
first spoke after it, an as-of view can give the viewer (and anyone who
spoke only after the cutoff) a different tint than the live view, and
someone no thread lists (in a long thread's unlisted middle, past its
first 100 comments) gets a tint from their login, which may be someone
else's.

**Resolve.** A big button (40px, text and icon) beside the reply box,
the bigger action next to Send: "Resolve" (check, `ok` on `ok/10` in an
`ok/60` outline) on an open thread, "Unresolve" (reopen icon,
`ink-soft` in a `line-strong` outline) on a resolved one. It shows where
the viewer may resolve or unresolve, with or without a reply box, and
keeps a focused reply box focused on a mouse click.

A suggested change in a comment (the opener or a reply) is a small `code`
figure: a `band` caption (yellow light bulb, "Suggested change"), then the
commented lines as deleted rows and the suggestion as added rows, drawn like
the code pane.

Lists show five threads, then "Load X more comments out of Y".

## Threads in Files changed

Threads whose opening comment was made on the viewed head sit on the
diff, GitHub style (`placeThreads`, `src/web/files/threadPlacement.ts`,
decides where; nothing else does):

- The commented range (LEFT by old number, RIGHT by new number) is marked
  with `thread-mark`: `mark-tint`'s wash, the old/new numbers tinted 20%
  `accent` (like GitHub's selected line numbers) and a 3px `accent` stripe
  at the code's left edge, so it shows on added and deleted rows and never
  looks like a landed line (tint plus the accent rail). The bubble sits on
  its last row, at the right edge of the visible code (sticky, so it stays
  there as long lines scroll; the cell keeps 48px free at its end).
- The bubble (`ThreadBubble`): a `raised` pill with the comment glyph and
  the total count of the threads ending there; a green check and muted
  text once all are resolved; a `warn` dot when one waits on the viewer.
  Named and tooltipped with where it is: "2 comments on line 16, your
  turn", "3 comments on old line 15, resolved". Toggling closes its tooltip.
  40px wide; a row tall with a mouse, 40px on touch (the row grows, so
  neighbours never overlap). All start closed.
- Opened, the threads show in a row right under the line, on `canvas`,
  kept at the diff's visible width (`--diff-w`) and in view however far
  the code is scrolled sideways. Each thread is an `edge` card: a `band`
  header (green check and "Resolved" in `ok`, or the yellow discussion
  icon and "Unresolved"; `ThreadStatus`; "outdated"), then the
  `Conversation` (spinner, Retry, "N missing", as in Details),
  avatars and tints as in Details, and the reply box with the
  Resolve button.
  Opening a thread changes no review state. Inside a cluster the thread
  keeps the cluster's rail at its left, and the cluster's floating controls
  stop above it while it passes, then float again below it. After a Refresh the previous read's threads stay until the
  new one's land; threads that couldn't be read show a `warn` "Threads not
  shown" notice under the progress bar, never an empty diff. While they
  load, "Loading comments" spins at the progress bar's end, atop the file
  tree and in place of an open file's bubble.
- A line in a collapsed gap: the hidden run's row has the bubble ("on
  hidden lines 20–79"); tapping it opens the threads in a row right under
  the hidden row and loads nothing: the lines stay hidden until the
  reviewer shows them with the row's own ↑/↓, and then each thread is
  open on its line.
- A closed file's header has one bubble for all its threads ("9 comments
  in this file, your turn"; its hunks aren't read while closed, so the
  alert shows only for a binary or submodule file, and a line past the end
  is flagged once the file opens); tapping it opens the file. The file tree
  shows a dot before the counts (yellow your turn, green all resolved, else
  grey), named like the bubble and in the row's tooltip.
- In an open file, file comments and threads whose line isn't in the diff
  get the **file bubble** on the diff's first row (a file cluster's row, a
  hidden run's, a hunk header's, whichever comes first). Unified: a row of
  its own when the first row is code, so it never covers a line, and
  centred on the diff's visible width, kept there as long lines scroll (on
  touch the row's text line is 40px, level with the bubble) (owner: "in
  the center of that diff line instead of at the side, so it's more
  prominent"), apart from the line bubbles at the right. Side by side: at
  the right with the line bubbles, in the first row's right cell when
  that is code (on a phone, in the bubble row under it). It is the line bubble's
  pill with a file mark first ("2 comments on this file"); lines not in the
  diff add a `warn` alert to it ("…, line not in this diff") and to the
  thread's header ("Line not in this diff"). It opens a row right under
  that one, like a line's threads: the threads, then the Comment on file
  button (only beside threads, or to say why commenting is off). With no
  such threads it still shows, as a dashed outline with no count
  ("Comment on file", or "Comment on file — <why not>") that opens the
  composer at once. The header has no file comment button: closed, its
  bubble counts every thread in the file and opens the file, focusing the
  file bubble, opened once the diff is in if it has threads. A click
  anywhere else on a closed file's header (not its buttons, not the end of
  a path selection) opens the file too, never the composer.

## Moving a thread (CAR-139)

The reviewer puts a traced thread, a review thread or an agent thread, on
the line it is about (`src/web/files/threadMove.tsx`). Same controls for
both kinds; Files changed only, on the latest patch set or a head, in the
full diff and the since view alike (in the since view a removed row that
is no base line is no drop target, and Place here is off on it with the
tooltip "Not a line of the base or the head"):

- **Handle:** `GrabberIcon`, 40×40, `muted`, `ink` on hover, first in the
  card's header (on its line, `changed since`, an unplaced row, "Not in
  this comparison"). Name "Move thread"; tooltip "Drag to a line, or press
  to pick one". None on a thread opened on the viewed snapshot, a file
  thread, a conversation, an earlier patch set, or while
  the placements load.
- **Drag** (pointer capture): the card dims; a slim `overlay` ghost (the
  author's avatar or the sparkle, the first words, as text) follows the
  pointer; the row under it is outlined in `accent` (`data-drop-line`);
  rows of the thread's file only; the page scrolls near the top or bottom
  edge. Let go on a line: placed on it. Anywhere else, or Escape: nothing.
- **Move mode** (a press, a tap, Enter, Space): a bar pushes in at the top
  of the page under the find bar's slot (App's `MoveSlot`; pinned, never
  over the header's buttons): the `accent` pin, "Pick a line", the first
  words (truncated), a 40px ✕ "Cancel move". The card being moved gets an
  `accent` outline. Lines are picked with the line picker in any file;
  the selection bar then offers one 40px "Place here" (pin) in place of
  its actions. Escape, ✕ or leaving the page: nothing written.
- **`moved` chip:** `gray` (a fact, never the agent's teal), `PinIcon`,
  "moved"; tooltip "Moved here by you on PS3" or "Moved by you on PS2,
  followed here", and for a GitHub thread "· GitHub: line 88" or "· GitHub:
  outdated". Beside it a 40px Undo (`UndoIcon`, "Undo move") in Files
  changed; Details' card shows the chip alone. On a phone they wrap
  to the header's second row. With `changed since` when the moved-to line
  changed later.
- After a place: the card scrolls in on its new line with `mark-tint`'s
  wash, fading, focus on its Undo. A refused move or undo rolls back and
  says so under the card in `bad`, with a 40px Retry when trying again can
  help.
- **Threads tab:** a moved thread's row has a muted pin among its cues
  ("moved by you" in its name and tooltip).

## Starting threads in Files changed

- **Selecting** text in the code (any row kind, across rows and sides,
  within one file) or **picking lines** by their numbers (click; shift-click
  or drag down the numbers; a second tap on touch; Up/Down move between the
  number buttons, one tab stop per file, Shift extends, Enter picks; side
  by side, Up/Down stay in their column of numbers, past rows blank on
  that side, and Left/Right go to the other number of the row, both of a
  context row's numbers picking its one line; the
  number cells are 48×20 targets on touch too (with a mouse they are as
  wide as the file's largest number needs, three digits at least), the owner's accepted
  exception to the 40px rule, for line numbers only, so rows keep their
  height) brings
  up the **selection bar**: one 40px icon button per registered action
  (`selectionActions.ts`; Comment now), on `overlay` with `edge` and
  `shadow-float`, just below the selection's last line, centered where the
  drag let go (its end, or its start for a backwards drag), or for picked
  lines just right of the last one's number, never over the numbers a pick
  extends to (above it when there's no room), never over it. By touch
  (the press's pointer type, else a coarse pointer; not the width, so a
  phone in landscape too) 28px under selected text (room for the end
  handle; the system's Copy menu sits above), inside what the screen shows
  (pinch zoom). An action that can't run stays,
  `aria-disabled`, with the reason as its tooltip. Pressing it doesn't take
  the selection; Escape dismisses it until the span changes and clears
  picked lines (`line-picked`). A selection taller than the screen gets the
  bar beside it; by touch with no room under a new selection, the page
  moves up once to make it, after the finger lifts (the list's end padded
  by the bar's room, so the last line can). The
  first Tab after a selection goes to the bar. A new text selection lets
  picked lines go.
- **The composer** opens as a row under the span's last line, like an
  opened thread: an `edge` card whose `band` header quotes the span (its
  exact text on `span-mark`, then "line 4, new" in `faint` mono), a box and
  Cancel / Comment. The span stays painted (`thread-mark` and `span-mark`)
  while it's written. Sending: the text with a `warn` clock; refused: a
  `bad` line saying why above the box, the text kept.
  Refused, the box scrolls clear of the bottom notice; on a phone the
  floating Files button makes way while a box has focus or a write is
  refused. After a Refresh a draft moves to the new head (once its diff
  is in) when every line of its span and up to three lines of its hunk
  around it read the same at the same numbers, and Comment can go there (a
  file comment always moves); else it stays as an orphan, "Written on an
  earlier version".
- **A thread with a span** paints its exact characters with `span-mark` on
  its lines, in Files changed and in Details' code pane; when the
  columns don't fit the line any more, only the lines show.
- **Comment on file**: from the file bubble of any kind of open file (see
  Threads in Files changed); its composer shows in the bubble's row. A file
  comment being written while the file is closed shows under the header.

## Your agent (review buddy)

The reviewer's own agent, asked from a selection, answering in a private
thread (`src/web/agent/`). Its tint (`agent*`) marks what is the agent's;
states keep their convention colours.

- **Ask agent** is the selection bar's second action, after Comment: the
  sparkle (`SparkleFillIcon`) in `agent-ink`, "Ask agent (a)" on a desktop.
  Any selection: expanded context, old lines, binary files. Off, with the
  reason as its tooltip, as of a cutoff and when viewing as someone else.
  Its composer is the comment composer's card with an `agent-edge` border
  and the sparkle in its band: the span quoted, "Ask your agent…", Cancel /
  Ask; under the span's last row, after the comment composers. Asked, the
  question shows with a spinner until the thread lands, then the thread
  opens where it lands.
- **The agent bubble** (`AgentBubble`) sits beside the comment bubble in
  the same slot, each with its own count and its own open state: the
  sparkle and the thread count on `agent` inside `agent-edge`, and after
  the count a green check once all are resolved (the sparkle and tint
  stay, so it never reads as a resolved comment bubble), a `warn` dot while one waits ("2 agent
  threads on line 16, 1 waiting"). The cell keeps 48px per bubble, so two
  never cover the code. Hidden runs, the file bubble and a closed file's
  header get one the same way; the file tree a second dot (`agent-ink`
  inside `agent-edge`) after the comments' dot. A thread asked on an
  earlier head stays reachable: in its file's lead row (and counted in the
  header and the tree), its card marked with the history icon, "Asked on
  an earlier version (<short sha>)"; about a file no longer in the diff,
  as a card under Details' Agent threads band.
- **The card** (`AgentThreadCard`): an `agent-edge` card, a `band` header
  with the sparkle and the agent's name, on `surface`. The reviewer's
  messages on their person tint (a filled wash); the agent's apart by shape,
  not only hue: a `raised` box inside `agent-edge` with a 3px `agent-ink`
  rail on its left (the same in the thread agent panel and the review
  conversation drawer), as GitHub-flavored
  Markdown through the GitHub comment sanitiser (code fences in a known
  language drawn as the diff's code rows). Waiting: a `warn` dot and
  "waiting for an agent"; with none spawned or joined, a button that opens
the setup ("Spawn or invite an agent", or "Set up an agent" with no
config). Answering:
  a spinner beside the name, the text growing in place, one collapsed
  activity line ("read 2 files · ran 1 command · edited 1 file · used 1
  tool", opened to every title, a rejected decision in `bad`) and Stop in
  the header. A turn that didn't end normally carries a chip (stopped, cut
  off, refused in grey; failed in `bad`); an over-long text "truncated".
  Then the reply box and Resolve / Unresolve. Resolving closes the card to
  one row that is still plainly the agent's, unlike a resolved comment
  thread: the `agent` wash inside `agent-edge`, the sparkle, the name, a
  green check (tooltip "Resolved") and the question, with a 40px chevron
  ("Show thread") that opens it to Unresolve. A resolved thread starts
  closed; Unresolve opens it. A resolved comment thread keeps its look.
- **The chip** (`AgentChip`) sits in the header's meta line after
  `owner/repo`: the sparkle (at half strength when off or elsewhere), the
  agent's name on a desktop only, and a dot: `unreviewed` grey off or
  elsewhere, `warn` starting (spawned, not yet up) or busy, `ok` ready,
  `bad` error, a bad config or a spawn with no agent configured. Its
  tooltip says the detail ("No agent · spawn or invite", "Claude Agent
  0.100.0 · answering 1 thread", the error, "answered by the server on
  :4748"). A joined session's chip opens a popover (Disconnect); every
  other press opens the agent modal. 40px tall on a phone. Its
  first read spins in the dot's place; a routine poll moves nothing. The
  status is read every 5 s while the page is visible, every second while
  the agent starts or answers (its text streams through the status), again
  when the page comes back, never while it is hidden; the threads are read
  again whenever the status's state (or when it last changed), the thread
  answered or the waiting count moves.
- **The agent modal** (`AgentSetup`): a centred dialog on a desktop
  (`surface` inside `edge`, `shadow-float`), a bottom sheet on a phone;
  its view follows the status. No agent connected: "Setup Review Agent",
  tabs Invite (MCP: a line per harness, the join line, Approve) and Spawn
  (ACP: the harnesses as 40px radio tiles, `agent-edge` when picked, the
  install line with Copy; the leash, Open; Command and Arguments, typed
  only for Other, and Spawn, which checks, saves and starts, or shows the
  `bad` reason with the stderr in a `pre`), in numbered steps; only Close
  in the footer. Connected: "Review Agent", a Status card (name, Invited
  · MCP or Spawned · ACP, the state pill, Connected, Last seen, Machine or
  Command, Leash), Activity (the thread answered or Idle, "N waiting",
  Stop current) and a red Detach (Restart too after a crash). Spec:
  `docs/superpowers/specs/2026-11-12-agent-setup-modal-design.md`.
- **The What's new modal** (`WhatsNewModal`, `src/web/WhatsNew.tsx`):
  opened from the update toast, whose whole "Update available vX" is one
  button (a `line-strong` border on `pressed`, `accent` on hover, 40px; it
  replaced the toast's version link and Update), and from Global settings' "available"
  row (What's new beside Update). Styled as the agent modal, but a desktop
  dialog anchored near the top (8dvh, `min(34rem, 100vw - 2rem)`), so
  notes arriving grow it downwards and nothing moves; a bottom sheet of a
  fixed height (86dvh) with a grab bar on a phone, for the same reason.
  Focus starts on the title (no tooltip pops); ✕ is 40px. Header: the download icon in `accent`, "What's
  new", the range in monospace `muted` ("v0.3.0 → v0.5.0", "rc.3 →
  v0.4.0-rc.5"; below 400px only "→ v0.5.0"), a kept 40px spinner slot,
  ✕. The body scrolls: a section per version, newest first (monospace
  bold version, its release day in days, "3 days ago", the day itself on
  hover or focus, no clock time; ↗ to its GitHub release for a release),
  a row per note: the kind's octicon in `muted` (New, Improved, Fixed;
  a 40px target with its name in a tooltip on hover, focus or tap; no
  colour, a kind is no review state), the text in
  `ink` (`code` spans as `<code>`, never HTML), `#N` in `faint` linking
  the PR (a 40px target). A note's first sentence shows, the rest behind its own 40px
  Show more. "No user-facing changes" in `muted`; on an RC "N more
  changes, no notes yet" (plus icon) linking GitHub's compare view.
  Footer, pinned: "Update to vX" (`cta`; full width, 44px on a phone),
  which closes the modal and runs the toast's update; by hand,
  `ByHandWhy` and the command instead. Loading: skeleton bars,
  `aria-busy`, the spinner in its slot, Update already enabled. Failed: a
  `warn` notice (reason; in its tooltip on a phone), Retry, ↗. Spec:
  `docs/superpowers/specs/2026-11-16-release-notes-design.md`.
- **Global settings' version**: the running version links its release on
  GitHub (`releases/tag/vX.Y.Z`, an RC to its tag; `VersionLink`, 40px,
  tooltip "Release on GitHub"), no commit beside it; a local build shows
  its version as plain text.
- **Global settings' release notes**: under the Version row, the running
  version's notes from its own package (no network), the first three,
  first sentence each; Show more (40px, chevron that turns) expands in
  place to the running version's notes in full, then up to 5 older
  versions (version, day, first 3 notes folded, each its own Show more),
  then "Show more versions" adding 5 more at a time, all the way back;
  Show less folds it all (the two on one wrapping row, never
  overlapping). Each older version's number links its release. Nothing for a build without notes (a local
  build).
- **Details**: an "Agent threads" band after the thread groups in "Is it
  ready": "N open · N waiting" (a skeleton while they load) and the chip's
  dot, or "Set up an agent" when none is; "N new" (an `accent` dot) links
  to the first agent thread with an unseen message.
- **The thread agent** (`ThreadAgentButton`, `ThreadAgentPanel`): each
  GitHub thread card ends its bottom row with the agent's handle, right
  after Resolve, under the edge the conversation slides in from: the
  sparkle and the count of messages (`agent` inside `agent-edge`,
  `agent-ink`), rounded on the left with a 4px right edge (the drawer's
  side), Resolve's 40px height; a dashed sparkle on a light `agent` wash
  ("Ask agent") before a conversation exists; a spinner in its place while
  the agent threads load. While a card's actions row is closed (an
  Details card or unplaced row not expanded), the handle sits at the right
  end of the Show more row, the toggle kept centred in equal columns; with
  no such row, alone at the card's bottom right. On a phone too the closed
  reply box shares the line with Resolve and the handle, narrow, its hint
  clipped inside it; tapped, it takes the line. The thread
  keeps its full width: nothing is reserved for the handle. An `accent`
  dot on the handle's top-left (and in the file tree, on a file and its
  folders) is an unseen agent message: unread, never a state. Pressed, the
  conversation slides in from the right over the comments (250 ms
  `transform`, none under reduced motion), leaving their 40px avatar
  column as a strip that brings the thread back, as do the header's
  comment counter and the handle (pressed while open: the drawer's
  handle); the card header and the composer row stay uncovered. The
  composer's "Reply…" crossfades to "Ask agent…" (an `agent-edge` box, the
  sparkle to send). A "new" rule in `accent` sits above the first unseen
  agent message. An answer suggesting a resolve gets "Resolve By Agent
  Suggestion" (`ok`) inside it, as its last part, and an `ok` ring on
  Resolve; only a press resolves. 40px tall everywhere (the handle, and on
  a phone the counter).

## Overview (CAR-604)

The review's first tab, with Details (the old Overview), Files changed and
Final Verdict after it. Below 768px (`md`, the app's WIDE) only Overview
keeps its word (12px below 388px); the other three are icons (info, file
diff, scales) with their names
in the tooltip and the accessible name, so the row holds the mark,
four tabs, Find in PR, Refresh and Settings at 360px, and the words
(about 676px of row) never scroll the page sideways at 640 to 767px.

- **Header card**: the PR's title, author and branches as Details shows
  them. While the PR is read from GitHub the same card shows what the
  session already knows and `SkeletonBar`s for the rest, wrapping as the
  loaded one does, so the card keeps its height and nothing under it moves.
- **Status row**: one line of chips (two on a phone) for where the PR
  stands: draft, merged or closed, CI, merge state. A fixed minimum height
  (`min-h-20`, `sm:min-h-10`), taller only when more chips than fit wrap;
  held the same while loading.
- **The panel** (`Panel`, `min-h-44`) where there is no analysis, one height
  for all its states, so none moves what is under it: a skeleton while the
  triage is read; "PR not yet triaged" in large type (`text-2xl`) over a
  48px **Triage** button in the agent's colours, which fills the review
  conversation's box with the reviewer's triage prompt and opens it, as the
  chapters' "Place them" does; "Waiting for your agent" with a spinner; a run
  that failed (`bad`) or ended with nothing stored (`warn`), with Analyze
  again and Ask. Where a review has no triage, one `muted` line says so in
  its place: "No analysis for an earlier moment" (as of a cutoff, an earlier
  review), "for another reviewer's view".
- **The analysis line**, on an opaque `canvas` strip: the sparkle and the
  agent's name in `agent-ink`, when, the patch set and short SHA (mono), a
  yellow "Older push" chip, a teal chip with the open suggestions (it goes to
  the first), then Analyze again and Ask, icons alone in a narrow place
  (a container query). During a run the spinner takes the sparkle's place and
  Stop that of Analyze again; the analysis stays. With no analysis yet,
  "<agent> is analyzing" over skeletons of the summary and five tiles.
- **Cards** (`CARD`): `surface`, `rounded-xl`, with a left-aligned `label`
  heading in small letter-spaced capitals, no flourishes.
- **Dimension tiles**: squares, five a row from 42rem of room, else three,
  on `raised` under a 4px bar in the score's colour: 1 and 2 `ok`, 3 `warn`,
  4 and 5 `bad`, 1 always the good end (`score.ts`). The score is a large
  mono number in the same colour; the headline shows only at five a row.
  On a narrow tile the name has the whole width, the person and clock icons
  a row of their own above the score, and the ? the bottom corner. A name
  that leaves no room makes its row of tiles taller; nothing is cut but a
  headline past four lines, whole in the details. An arrow by the score, in
  its colour, says it went up or down since the push before, with the old
  score. Anywhere on the tile opens its details under its row (one at a time, an
  `accent` ring on its tile); the **?** (a 40px target, a tooltip) holds the
  question, the scale and an example each for a 1, a 3 and a 5. A person
  icon in `accent` marks a score set by hand, its tooltip the agent's; a
  teal dot on the tile's corner an open suggestion, a `warn` clock ("Older
  push", also a chip in the details) a dimension the latest analysis left
  out, kept for the reviewer's edit, and a `bad` alert on the other corner
  text in the closed details that isn't saved.
- **Setting a score**: five 40px radios as one segmented control. A press
  saves; the arrows only move, and Enter, Space or leaving saves.
- **Editing a text** (`Editable`): a 40px pencil at its right opens a
  `canvas` box in its place, with Write and Preview, Cancel and Save (one
  line: Enter saves, no Preview). A press elsewhere saves it. The box closes
  at once, the new text and the person icon ("Edited by you") show, and the
  pencil is a spinner until the answer, which moves nothing. Refused, the
  box is open again with the text and why, its tile with it unless the
  reviewer is typing in another. Text not saved outlives its box, its page
  and its dimension, and the page asks before it is closed or reloaded. Each save offers Undo in a toast
  for a few seconds.
- **A text of one line** (`OneLine`: headlines): plain, but words in
  backticks are inline code on `overlay`; as typed in its box and in names.
- **A suggestion** (`Suggestion`): a half `agent` wash in `agent-edge` under the
  reviewer's value, with the sparkle, the agent's value, its reason, and
  Accept and Dismiss.
- **Since you sent it back**, first under the analysis line once the PR
  moved past a Send Back: a row per ask as it was sent, with a 24px round
  mark (`ok` check "Answered", `warn` half circle "Partly answered", `bad`
  cross "Still open", a `muted` ring "Not checked yet", or "Not checked" once
  the PR ended and nothing will), why, and the chips that show it.
- **Valuable and Safe**: two cards side by side, stacked in a narrow place.
  An item is a title, its pencil, chevron and Remove (40px each), and its
  sources as 40px chips, a kind's icon each (a flask for a test, a check in
  its state's colour); a link keeps its host and its end, its middle cut
  ("host/…/after.svg"); an image has a thumbnail in a slot of a fixed size. A
  claim without a source has a yellow "No source" chip.
- **Ask the author**: "Will be sent to <author>", then a comment bubble per
  ask, edited in its very place; under it, in `agent-ink`, the dimension it
  would lower and the agent's reason, never sent. A box at the end adds one.
  Write and Preview sit on top.
- **The four buttons**: 64px tall at least and one height a row; one column
  on a phone, then two, then four. An icon, the name, and what the press
  does or sends (Quick Review: the size in files and lines). The agent's has
  the `cta` gradient while it can be pressed and a "Suggested" mark on its
  edge, whose tooltip is why. One that is off stays focusable, its tooltip
  saying why. While one posts, a spinner takes its icon's place. Quick
  Review opens Files changed at once and records the choice behind it; a
  refused save shows a dismissable `bad` toast and Files changed stays.
- **Home's slot**: 40px square at a row's end, in every state, so none moves
  the row: the sparkle in the agent's colours (Analyze), a clock (queued), an
  hourglass (waiting for the agent), a spinner, a `bad` alert (failed), then
  the suggested path's icon in the highest score's colour, or the chosen one's
  in `muted`, with a `warn` dot for an older push.

## Final Verdict

The fourth tab (an icon, the scales, below 768px, where its label doesn't
fit beside Refresh; the tooltip and the accessible name keep "Final
Verdict").

- **GitHub's status first**, one prominent box: "GitHub: ready to merge"
  (`ok`), "GitHub: blocked" (`bad`, with how many required rows), "GitHub:
  waiting" (`warn`: only required checks still running), "GitHub:
  checking…" (grey), "As of <date>", or "Merged" / "Closed" (`done`) with
  no list under it.
- **One blocker list**, a row per item with its kind's icon (check,
  thread, person, branch). GitHub's requirements first, each with a
  "Required by GitHub" chip (`bad` outline; its tooltip: GitHub won't merge
  without it), red while unmet, yellow while a required check runs; the
  rest yellow, never red. Threads link to their card on Details
  (the reviewer's own first, five then "N more", bots as one count).
  Unknown is grey ("Required approvals unknown"), never left out. Last, one
  muted row for what's fine; "Ready to merge" (green, linking to GitHub)
  only when GitHub says so and nothing is listed (checks passing, no
  conflicts; who approved is under Reviews).
- **Reviews**, between the list and the card, only when someone reviewed:
  a row per reviewer with `REVIEW_ICON`'s icon and colour (dismissed rows
  muted), the name linking to the review on GitHub, a "you" chip on the
  viewer's row (first), the time and "earlier push" muted on the right;
  bots in their own list under a stronger rule. The header counts approvals
  (`ok` check) and change requests (`bad`) as icon + number.
- **The verdict card**, also after the last file in Files changed (with
  "Blockers: N" linking to the tab): the reviewer's verdict on GitHub
  ("You approved 2 hours ago · on an earlier push"; a clock while one is
  sending), "Include a message" and its box, then Approve (`ok`), Comment
  (neutral) and Request changes (`bad`), each with the owner's tooltip. On
  a phone the three share one row, icon over a short label ("Changes").
  Disabled ones stay focusable, their tooltip saying why. Progress below
  the title is muted information, never a condition. Comment's tooltip
  adds "Replaces your approval" (or request for changes) when one stands;
  a dismissal GitHub refused shows as a `warn` notice in the card
  ("Commented; your request for changes still stands: <GitHub's message>").

## Timeline (Details)

Details' last section. A vertical rail (`line-strong`, 1px) through
40px round nodes on `raised`, oldest event at the top. A node's icon names
the event kind in its tooltip and carries its colour: commits and review
activity `muted`, force-push and base change `warn`, ready `ok`, reopened
`ok`, closed `bad`, merged `done`. Beside it one wrapping line: a 20px
round avatar and the login (bot icon), "N commits" / "N comments" in
`ink-soft`, the run's verdict icons (`REVIEW_ICON`), the "R of N resolved"
chip (green when all are resolved, else yellow, like the thread lists;
as of a cutoff a grey "N threads" chip, resolution being unknown),
"from X to Y" in `muted` small text, and the chevron toggle at the right.
Opened, the items sit under a 2px `line` rule: short SHA in mono `link`,
path:line in mono `link`, the thread state icon (yellow unresolved, green
resolved) and a link icon to the thread card. Facts name branches and
SHAs in mono on `overlay`. The latest 30 events show first; "Show N
earlier events" (the Load more button's style) sits above the rail.

## Typography

- Atkinson Hyperlegible Next (variable, bundled via
  `@fontsource-variable/atkinson-hyperlegible-next`, no CDN) for all UI text,
  headings (`font-display`) and comment and description bodies. Body text is
  15px with a 1.6 line height, GitHub-rendered Markdown included.
- Outfit (`@fontsource-variable/outfit`, `font-brand`) only for the
  wordmark (ExtraBold).
- Code, file names, paths and SHAs stay in the system monospace stack
  (`font-mono`, `<code>`), in tooltips too (`TooltipPath`).

## Logo

- `src/web/brand/logo.svg`: the full mark (gradient ring, split diff, splashes). 40px and up. The header shows it beside the PR title, on the same line, with no wordmark.
- `src/web/brand/mark.svg`: simplified (ring, diff, handle): favicon, the compact header and the footer.
  PNG fallbacks in `src/web/public` come from `pnpm icons`.
- `Wordmark` (`src/web/brand/Brand.tsx`): "carbonless" in Outfit ExtraBold with a star "o". The name appears only in the footer ("Diff by" mark wordmark, muted, bottom of both pages, with room under it for the floating Files button).

## Changelog

- **Fix round 1.**
  - Paths in tooltips (tree file and folder, file header) and the snapshot SHA are now monospace. This is asserted in FileTree.test and files.spec.
  - The star "o" has fatter, longer arms (r 190, k 0.29), and the desktop wordmark was 28px.
  - Syntax keywords moved from pink to orchid, functions to cyan and types to periwinkle; `invalid` is amber. The test checks that every syntax hue stays at least 25° from the add/del inks.
  - The header glow, selection, CTA glow and shadows are built from tokens with `color-mix`. Tests check the theme-color meta and Shiki's background against their tokens.
  - The contrast test now also covers:
    - the focus ring on overlay, pressed, hunk, add/del, gutters and the current tree row;
    - errors on hunk rows;
    - ink on the CTA count chip;
    - reviewed lines.
  - Reviewed lines no longer use opacity.
  - The compact mark sits in a fixed slot that fades and scales, so the tabs don't shift: 40px on a phone, 32px below 388px, 28px from `sm`.
  - Find in PR: `find-mark` (`--color-find`) and `find-current` (orange, `canvas` text) paint search hits; contrast-tested like `span-mark`.
- **What's new (CAR-201).** The update toast's version link and Update
  became one What's new button; the modal holds the notes and Update.
  Global settings shows the running version's notes under Version.
- **What's new, owner QA.** The toast's "Update available vX" is one
  button opening What's new; Global settings' Show more lists older
  versions 5 at a time, each with its own Show more.

## Flair

- **Filigree (CAR-390).** Section labels sit between two mirrored
  flourishes (`src/web/brand/Filigree.tsx`): swirls, petals and dots from
  `label` to `magenta`. `FiligreeLabel` centres them on Details' sections
  (and their loading frames), Final Verdict's Blockers and Reviews, and the
  verdict card, whose header is Details' (the standing verdict a subtitle
  under the title), Global settings' sections (Details' heading bar,
  `SECTION_HEADER`) and the keyboard shortcuts help (its title, centred
  clear of Close, and its groups, small) and the glossary entry's Books
  and Used in sections, siblings with one heading (centred, small,
  `SMALL_FLOURISH`, the same `border-t` frame; Used in's loading frame
  too; the add and edit panes' Books the same); Home's section labels
  take a smaller `Flourish` pair. The glossary's books (CAR-377): the book
  pickers' and the book menu's titles (`SMALL_FLOURISH` in the popover,
  the phone sheet's own size), and, as a small left-aligned pair like
  Home's, a filtered book's header (its name and count). A title of the reader's own text (a book's name) takes
  `FiligreeLabel`'s `truncate`: the flourishes give way, then the name
  truncates.
  Hidden from assistive tech; they shrink on a phone so a label never wraps.
- **Calavera verdicts** (`src/web/brand/SkullIcon.tsx`): Approve, Comment and
  Request changes, and "You approved / commented / requested changes", show a
  small sugar skull (smiling, talking, stern) in the choice's own colour, in
  the 16px slot an octicon had. `SkullIcon` (`kind`: smile, talk, stern)
  is shared for other flair; it is always `aria-hidden`.
- **Canvas pattern (CAR-400).** The body carries a 40px tile of two tiny
  skulls (`ink-soft`, `canvas` eyes) and single dots (yellow, teal, magenta,
  violet) on a 20px grid, at 12% (a third dimmer under 640px), scrolling with
  the page. Not on Files changed (full diff and since view): the page sets
  `data-plain-canvas` on `html` while it shows, and the canvas is plain
  there. Page roots are transparent; everything that holds text or code
  paints a solid background over it: cards, panels, sticky bars, drawers,
  menus, tooltips. Home's view row and sections are panels like Details'
  (`surface`, `line` border, `rounded-xl`, a `raised` heading band). Text
  that still sits right on the canvas (the footer, not-found and opening
  text) gets a plain `bg-canvas` backing; a tone notice there uses
  `canvas-tint-<tone>` (the tone at 10% over canvas, opaque) instead of
  `bg-<tone>/10`, and `ErrorMessage` takes `onCanvas` for it.
  `e2e/canvas.spec.ts` fails on visible text with no backing.
- **Petal burst (CAR-404).** On the press that posts a reply, a new
  comment, a verdict or a Retry of one (click, tap or Ctrl+Enter), 26
  petals, dots and four-point stars in the five brand colours fly out of
  the pressed control and fade (450 ms, `src/web/flair/`). On the press,
  not on GitHub's answer; a write that then fails says so in its own
  notice. None on load or a poll, none under reduced motion. A fixed
  layer, `aria-hidden`, no pointer events.
- **Papel picado meter** (CAR-402). The page's review meter on Files
  changed is a row of small cut-paper flags (zigzag hem, a cut diamond)
  on a thin brand-gradient string (`src/web/files/PicadoMeter.tsx`). Each
  flag is a slice of the bar: green reviewed, grey to do, violet hatch
  crossed off; brand colours only on the string. Green rounds to nearest
  (a half down), and a nonzero share is at least one flag; one flag stays
  to do while anything is left. Flag count follows the width (flags narrow
  in a cramped meter). The loading skeleton keeps the meter's 20px slot.
  After the reviewer's own mark, newly filled flags fill left to right
  (50 ms apart, all started within 600 ms, each dropping from the string
  in 140 ms); never on load, a poll or others' marks, nor with reduced
  motion; unmarking is instant. A file header's meter uses the same flags,
  smaller (at most 8, a diamond cut, no holes); the tree's 40px meter
  stays a plain bar.
- **Spinner and skeletons (CAR-406).** Every spinner (`SpinnerIcon`,
  `src/web/Spinner.tsx`) is the logo's magnifier: its gradient ring
  (magenta, orange, yellow, violet) spins on a `pressed` track, with three
  paint drops (teal, magenta, yellow) from 14px up, over the logo's still
  handle. Skeleton bars
  sweep a faint magenta, yellow, teal band over the overlay grey
  (`.skeleton-sweep`, `index.css`). Both hold still under reduced motion.
- **File header splash (CAR-388).** Each file header on Files changed has a
  paint splash flung in from the left, seeded by the file's path (same file,
  same splash) in three brand hues (`src/web/brand/splashShapes.ts`, `Splash.tsx`).
  It paints as a tint (`mix-blend-color`: the paint's hue at the header's
  lightness), so text keeps its contrast while the paint reads clearly,
  under a band of the header's own colour (`splash-band`: `--splash-bg` at
  `--splash-band`, 35% raised, 50% finished; theme.test.ts). On a phone it
  spans the whole header.
  The review title gets one from each side (`TitleSplash`, seeded by the
  review) under a 55% band of the header's surface.
- **Marigold bloom** (`src/web/brand/Bloom.tsx`, CAR-401). The reviewer's
  own mark finishing a file opens a small marigold on its header's status
  icon (a since view's gone file, which has none: on its toggle; 450 ms;
  several at once stagger 80 ms); the mark that brings the
  review to 100% opens a big one at the meter's end, petals scattering over
  the page (1 s). Never on load, reload, poll, another tab's marks or a
  view switch (since view, Ignore whitespace); a
  fixed overlay (no layout, no pointer, `aria-hidden`), under every bar
  (the review's over its own progress bar only); none with reduced
  motion. The move on to the next file it plays with scrolls there in a
  short ease-out (`src/web/files/smoothScroll.ts`).
- **Avatar corner flourishes (CAR-407).** Every round avatar (threads,
  timeline, Home rows and holders, the header's attention set) and the
  agent's icon and chip have a small flourish in each corner of their
  square, in the gap between the round face and the square
  (`src/web/brand/AvatarHalo.tsx`), drawn in the section labels'
  filigree language (`Filigree.tsx`): a round-capped stroke running from
  violet to magenta, a short curve hugging the rim whose ends curl out
  toward the corner, and a dot out on the diagonal. At 16px and under
  the curls go; the curve and the dot remain. Clipped to outside the
  face, fitted inside the square: none covers a face, nothing moves.
  The viewer's own (their accent "you" ring fills their corners): the
  same flourishes outside the ring, reaching up to its width past the
  box (ink only). Chips stay plain.
- **Dried splash (CAR-389).** A finished file's splash (reviewed or crossed
  off: the header's green wash) dries to a stain: the same seed's splash
  without its flung lines, two drops in three, its blobs flattened into
  pools, in `ok-fill` and `ok` only (green already means done there; a
  violet stain would read as the brand violet of a bright splash). Its
  header keeps the band every finished header has; the stain alone says
  dried: multiplied (`mix-blend-multiply`) rather than tinted, so it
  darkens the wash into damp pools (text only gains contrast,
  `theme.test.ts`), where the wet paint's tint keeps the wash's lightness.
- **Brush-stroke tab (CAR-408).** The active tab's underline is a brush stroke in the brand gradient (tapered ends, three flecks; `BrushStroke`, `src/web/brand/BrushStroke.tsx`), a ~3px stroke in a 14px slot, its lowest fleck on the header's border, painted beneath the tab so the focus ring stays whole. Every tab holds one and only the active one shows it, so nothing moves; focus rings stay plain.
- **Empty states (CAR-405).** An empty answer gets a sugar skull
  (`src/web/brand/Calavera.tsx`): the full calavera, its one eye the
  logo's magnifier, beside a picker's "No matches"; a 1em `SkullGlyph` in
  the text's colour before the short ones ("None", "No threads", "Nothing
  to read", ...). The not-found page's calavera has the `lost` face
  (cracked lens, no handle, frown): an error never looks like an empty
  answer. Only once the answer is empty; loading keeps its spinner.
