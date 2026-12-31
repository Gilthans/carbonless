import type { TriageView } from "../../shared/triage";
import type { PathProblem } from "./pathError";
import type { PressProblem } from "./pathNote";

const CHECKING = "It may be posted: crb is checking.";
const NOT_ASKED =
	"Your asks are on GitHub, but your agent may not have been asked. Press Prepare For Review again.";

type Path = TriageView["path"];

/** The ref's own record of the press: its latest post carries the press's id. */
const recordOf = (kept: PressProblem, path: Path) =>
	kept.press.posts && path?.post?.clientId === kept.press.clientId
		? path.post
		: undefined;

const failure = (error: string | undefined): PathProblem => ({
	text: `Not posted: ${error ?? "GitHub refused it"}`,
});

/**
 * The one sentence under the buttons about what wasn't, or may not have
 * been, done; null with nothing to say (the table: pressSays.test.ts).
 * - The ref's latest post is this very press's: the ref speaks. Of the
 *   agent it knows nothing, nor more than GitHub's refusal said itself.
 * - It isn't: the press's own answer speaks, always, in words that don't
 *   deny an earlier review of the reviewer's that stands.
 * - No press is kept: what the ref says failed.
 */
export function pressSays(
	kept: PressProblem | null,
	path: Path,
	now: {
		/** The review's head. */
		head: string | undefined;
		/** Whether the review the latest path posted still stands on GitHub (standing.ts). */
		stands: boolean;
	},
): PathProblem | null {
	const post = path?.post;
	// Old news on another version of the PR.
	if (!kept?.heads.includes(now.head)) {
		return post?.state === "failed" && path?.head === now.head
			? failure(post.error)
			: null;
	}
	const ours = recordOf(kept, path);
	if (ours?.state === "posted") {
		return kept.press.path === "prepare" ? { text: NOT_ASKED } : null;
	}
	if (ours && kept.sure === "no-answer") {
		return ours.state === "failed" ? failure(ours.error) : { text: CHECKING };
	}
	if (!kept.press.posts) return kept;
	const { words } = kept;
	if (post?.state === "posted" && now.stands) {
		return { ...kept, text: words.again };
	}
	const over = post !== undefined && post.state !== "posting";
	return over ? { ...kept, text: words.over ?? kept.text } : kept;
}

/**
 * Whether the ref has settled what the press's own answer couldn't say:
 * the press is then the ref's to speak of, for good. Not of a Prepare that
 * posted, whose agent the ref doesn't know of.
 */
export function isSettled(kept: PressProblem, path: Path): boolean {
	const ours = recordOf(kept, path);
	if (kept.sure !== "no-answer" || !ours) return false;
	return (
		ours.state === "failed" ||
		(ours.state === "posted" && kept.press.path !== "prepare")
	);
}
