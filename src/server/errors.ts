import type { ThreadComment, WriteError } from "../shared/types.js";

/** A failure talking to GitHub through `gh`; the message is shown to the user as is. */
export class GhError extends Error {}

/**
 * A commit crb's clone lacks and GitHub no longer has (a force-push
 * dropped it, and GitHub cleaned it up): the code on it can't be shown
 * (HTTP 404, code "commit-gone"). Only once GitHub said so: one that
 * couldn't be asked is a failure to try again.
 */
export class CommitGoneError extends Error {
	constructor(readonly oid: string) {
		super("This code is no longer available");
	}
}

/**
 * A thread write GitHub (or carbonless) refused for good: retrying the same
 * request won't help. `code` is WriteError's; `url` where to fix it.
 */
export class WriteRefusedError extends GhError {
	constructor(
		message: string,
		readonly code: WriteError["code"],
		readonly url?: string,
		/** "changed": the comment as GitHub has it now. */
		readonly current?: ThreadComment,
	) {
		super(message);
	}
}

/**
 * A refusal of a post that is on GitHub all the same (it landed where it
 * mustn't stay and couldn't be removed): its client id is in doubt, so a
 * later press looks for it before posting again (CAR-550).
 */
export class LandedRefusedError extends WriteRefusedError {}

/**
 * GitHub's 422 "could not be resolved" on a new thread: its diff hasn't
 * the lines (or file) asked for. "gone", told apart from other refusals
 * (a 404) by its kind (CAR-293).
 */
export class UnresolvedError extends WriteRefusedError {
	constructor(message: string) {
		super(message, "gone");
	}
}
