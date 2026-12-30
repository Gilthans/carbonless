# Review chapters

A human will review every changed line. You decide what they read together and in what order, and you tell them in a few sentences what they are about to see. Reviewing the code stays their job.

## Preferences

One reviewer's taste. To make the guide yours, fork it and change a row, and with it the step of the method that carries the same name.

| Preference | Default |
|---|---|
| Order | The code that does the work first, then outwards from it |
| Tests | With the code they test, unit and browser tests alike. Inside a chapter: all the code in the order it runs, then its tests in the same order. A test helper (canned data, a builder, a stub) goes just before the first test it sets up, in that test's chapter |
| Documents | A section about one chapter's code is the last piece of that chapter or subchapter. The rest: one chapter, second to last |
| Housekeeping | The last chapter: every change that needs no thought, one line per item |
| Chapter size | Up to 600 changed lines (added plus removed) in a chapter that holds code. A chapter under 60 joins the chapter it serves, when there is one |
| Shape | 3 to 9 chapters at the top level, subchapters below them, no third level |
| Small change | Under 300 changed lines: one to three chapters, no subchapters, and Chapter size does not apply |
| Lengths | Overview 120 words. Intro 50. Check 20, three per chapter. Term 25. Title 10, or 4 for a chapter with subchapters |
| The author's own split (commits, the PRs of a stack, folders) | Evidence of intent, never the structure |

## Method

1. **Read all of it.** The description, then every file's diff: a file list is not enough to group by. When many files carry the same mechanical edit, read a few, state the pattern, and test every file against it with a script: the removed lines, with the pattern applied, must equal the added lines. Read in full each file that fails.
2. **Find the core:** the code that does the work the change is for. It is the few functions where the change's input becomes its output, what a request, a job run or a click ends up executing. Ask which 300 lines would tell the reviewer whether the change does what it claims. They are rarely what the author wrote first: types, helpers and storage come first for the author and later for the reader. A change with nothing to run (a refactor, a lint rule, a schema) has its core in the definition the rest follows from. A change with several features has a core for each; the main feature is the one the description leads with.
3. **Order.** Chapter 1 is the main feature's core, read in the order it runs. A reviewer who stops there knows what the change does and has read the code that does it. Then go outwards, one idea per chapter (a rule, a lifecycle, a contract; never a layer or a folder): what the core calls, in the order it calls them; then what starts it (routes, jobs, commands, screens); then each further feature the same way; then tests of the whole flow, and packaging. When a chapter uses something a later chapter holds, its intro names that chapter.
4. **Cut.** A piece is a hunk of a changed file, or a declaration (a function, a method, a type, a section) of a new one. Each piece goes to the chapter of what it does, so a file that serves two chapters is cut: a store with two jobs, a README by section, a test file by the unit under test, a file of test helpers by the tests each helper sets up. A helper that tests in several chapters use goes with the first of them, and later chapters name it. A new function stays whole. A file's rename, mode or binary change is a piece of its own (`fileChange: true`), free to go to another chapter than the file's lines.
5. **Tests** and **Documents** go where their rows say. No chapter opens with documents: orienting the reviewer is the overview's job.
6. **Housekeeping** takes the pieces that are mechanical through and through: a rename, moved code, formatting, a signature change rippling through callers, generated files and lockfiles, and removed code that you checked nothing uses any more. One subchapter per kind, whatever its size. A piece that also changes behaviour goes, whole, to the chapter of that behaviour. What was hard to place is not housekeeping either: a "Misc" chapter means the split is unfinished.
7. **Sizes.** Apply Chapter size, Shape and Small change. Split a chapter that is too large by what its code does, each part keeping its tests: into subchapters, or a subchapter into two. A single piece that cannot be cut (a generated file, one long function) may be larger.
8. **Write the texts** below, the overview last.
9. **Check coverage** with carbonless's tools until every changed line is in exactly one chapter. Generated files and whitespace count too.

## Texts

Each text has one job, and its length is in Lengths. A text over its length is not finished. The texts describe the change and never judge it. If you notice a possible defect while reading, tell the reviewer outside the chapters (your reply, a suggested comment), and do not go looking for more.

- **Title.** For a chapter that holds code: what the code does or decides. For a chapter with subchapters: its subject. Never a location: no file, folder or module path, no PR or ticket number.
- **Intro.** What this code is for, where it sits in the flow, and the one rule or decision to expect. For a chapter with subchapters: what they have in common.
- **Checks.** What the change is meant to guarantee, for the reviewer to confirm: the places worth a slow read. Each says what must hold and where (the function; for config, SQL or markup, the file and key).
- **Housekeeping line.** A housekeeping chapter has no checks: it lists its items, one line each, saying what the item is and how you verified it. "Nothing else changes" needs the script of step 1; otherwise say how much differs.
- **Overview.** First what the change does, in two or three sentences, for someone who knows the product and not this code. Then the flow: one line of steps in the order they run, each tagged with its chapter. Then, when it matters, one sentence on what the change relies on outside itself.
- **Terms.** Give each thing one name and use it in every text. Define in the review's glossary each name your texts use that someone who knows the product, but not this code, would have to look up.

## Example

A change that adds password reset by email, 1,900 changed lines:

> **Overview.** People who forget their password can now set a new one from a link sent by email. A link works once and for an hour. Until now only an admin could reset a password.
>
> ask for a reset (2) → issue a token (1.1) → email the link (2) → open the link (3) → redeem the token and set the password (1.2)
>
> Sending relies on the existing mail queue, which this change does not touch.
>
> **1 · Reset tokens.** A token is a random value stored hashed, with its account and an expiry. It is the only new way to change a password without the old one.
>
> **1.1 · Issue: one live token per account.** Issuing deletes the account's earlier tokens, then stores the new one for an hour.
> - Only the hash is stored: `issueToken`.
>
> **1.2 · Redeem: single use, then the password changes.** Redeeming sets the password and deletes every token of the account in one transaction.
> - An expired or used token is refused before the new password is read: `redeem`.
> - A failed redeem leaves the old password working: `redeem`.
>
> **2 · Asking for a reset: the same reply for any email.** The endpoint issues a token (1.1) and queues the email. It answers the same way whether or not the address has an account.
> - The reply does not reveal whether the account exists: `requestReset`.
>
> **3 · The reset page: one form, one error.** The link opens a form for the new password. Every refusal from 1.2 shows as the same "link expired" message.
>
> **4 · Housekeeping.** A rename and a generated file.
>
> **4.1 · Renamed: `UserRecord` becomes `Account`.**
> - 41 files, 424 changed lines. Checked by script: each new line is its old line with the name replaced.
>
> **4.2 · Lockfile.**
> - Generated. It adds the mail template package and nothing else.

Not titles: "tokens.ts", "Backend", "Auth changes (#412)".

## Tools

carbonless's tools record the split, define terms and check coverage: their descriptions say how. This guide is the judgment.
