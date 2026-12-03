# carbonless Chrome extension: privacy policy

_Last updated: 2026-12-03_

The carbonless extension opens the GitHub pull request you're on in crb, the
carbonless review app you run yourself. It collects no data about you and
sends nothing to the developer or to anyone else.

## What it stores

When you confirm **Connect**, the extension saves your crb's address and
access key. It also saves the version of a downloaded update so it can show
the ↑ badge. All of this stays in your browser (`chrome.storage.local`) and is
removed when you remove the extension.
The last count it read from your crb is kept in `chrome.storage.session`,
which is cleared when the browser closes.

## What it reads

When you click its icon, the extension reads the current tab's address once,
to see whether it's a GitHub pull request. It never reads page content and
never watches the pages you visit. The icon lights up on pull requests through
Chrome's own page matching, which tells the extension nothing.

## What it sends, and where

Only to your crb. When connected, about once a minute the extension asks your
crb how many pull requests are waiting on you, sending its access key; the
answer is the count on the icon. (crb, not the extension, talks to GitHub, at
most every 10 minutes for it.) When you click, it opens a tab on your crb's
address with your access key and, on a pull request, its owner, repo and
number. crb pages you have open may ask the extension for its version and
connection status, may tell it your counts changed, and may ask it to update.
Nothing goes anywhere else.

The `alarms` permission only wakes the extension once a minute for that
question.

No analytics, no tracking, no ads, no remote code, and no servers run by the
developer. Chrome Web Store updates come through Chrome itself.

## Sharing

The extension sells no data and shares none. Nothing it handles is used for
anything other than opening your crb.

## Contact

Questions or concerns: https://github.com/Gilthans/carbonless/issues
