import type { TriageView } from "../../shared/triage";
import type { PathProblem } from "./pathError";
import type { PressProblem } from "./pathNote";

/** An earlier post stood in the way, and is on GitHub by now: these asks aren't. */
const AFTER_EARLIER =
	"Not posted: an earlier one was on its way. Press again to send these.";

const sameTexts = (a: readonly string[], b: readonly string[]): boolean =>
	a.length === b.length && a.every((text, i) => text === b[i]);

/**
 * The one sentence under the buttons about what wasn't, or may not have
 * been, done: null when there is none. The ref's outcome goes first, the
 * press's own answer (`kept`) second, so it never stands against the "Sent
 * back" line, which is the ref's alone, about the same press.
 */
export function pressSays(
	kept: PressProblem | null,
	path: TriageView["path"],
	/** The review's head now. */
	head: string | undefined,
): PathProblem | null {
	const post = path?.post;
	const failed: PathProblem | null =
		post?.state === "failed" && path?.head === head
			? { text: `Not posted: ${post.error ?? "GitHub refused it"}` }
			: null;
	// Old news on another version of the PR.
	if (!kept?.heads.includes(head)) return failed;
	const { press } = kept;
	const samePath = path?.path === press.path && path.head === press.head;
	/** The latest path posts just what the press would: they are one review on GitHub. */
	const same =
		samePath && post !== undefined && sameTexts(post.asks, press.asks);
	if (same && post.state === "posted") return null;
	/** That path was recorded since the press: it is this one's. */
	const ours = samePath && path.at !== kept.pathAt;
	switch (kept.sure) {
		case "refused":
			return kept;
		case "earlier-first":
			return post?.state === "posted"
				? { text: AFTER_EARLIER }
				: (failed ?? kept);
		case "no-answer":
			// Nothing to post: the ref having it is all there is to it.
			if (press.asks.length === 0) return ours ? null : kept;
			// An older failure says nothing of this press.
			return ours && failed ? failed : kept;
	}
}
