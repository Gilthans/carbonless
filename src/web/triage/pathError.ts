import type { Path } from "../../shared/triage";
import { ApiError } from "../api";

/** The button's name, as the page says it. */
export const PATH_NAME: Record<Path, string> = {
	"send-back": "Send Back",
	prepare: "Prepare For Review",
	quick: "Quick Review",
};

export interface PathProblem {
	text: string;
	/** Where on GitHub it is put right. */
	link?: { url: string; label: string };
}

/** A press that came to nothing, or may have. */
export interface PressError extends PathProblem {
	/** `refused`: certainly nothing was done. `no-answer`: it may be done all the same. */
	sure: "refused" | "no-answer";
	/** A lost answer, said while an earlier review stands on GitHub: of this press alone. */
	beside?: string;
	/** It was refused for an earlier post in doubt, whose end changes the words (pressSays). */
	waited?: true;
}

const refused = (
	text: string,
	link?: { url: string; label: string },
): PressError => ({ text, sure: "refused", ...(link ? { link } : {}) });

export const NOT_SAVED: PressError = refused(
	"Not posted: a change to the asks wasn't saved.",
);
/** crb gave no answer, so nobody knows whether the agent was asked. */
const NOT_ASKED =
	"crb didn't answer, so your agent may not have been asked. Press Prepare For Review again.";

const OF_CODE: Record<string, string> = {
	gone: "Not posted: GitHub doesn't show you this PR any more.",
	stale: "Not posted: the PR moved on. Refresh, then press again.",
	// The page is read again by itself: there is nothing to refresh.
	"triage-head":
		"Not posted: the PR moved on. Look at what changed, then press again.",
	"writes-off": "Not posted: nothing is written to GitHub from this review.",
	"no-triage": "Not posted: this review has no triage.",
	"triage-pinned":
		"Not posted: this review is pinned on one version, so it only reads.",
	"pr-over": "Not posted: the PR is merged or closed.",
	"triage-not-sent":
		"Not posted: it took too long to start. Press again to send it.",
};

/**
 * Why a press came to nothing, in words the reviewer can act on. "Not
 * posted" only where that is certain: crb refused it (a 4xx, or a code of
 * its own). Any other answer (a gateway's, an error crb has no name for)
 * may hide a review that is on GitHub. `posts`: it had asks to post; one
 * without never speaks of posting.
 */
export function pathProblem(
	error: Error,
	path: Path,
	posts: boolean,
): PressError {
	const why = reasonOf(error, path);
	return posts ? why : unposted(why);
}

/** A Prepare with nothing to post: only its agent wasn't asked. */
const unposted = (why: PressError): PressError => {
	const text =
		why.sure === "no-answer"
			? NOT_ASKED
			: why.text.replace(/^Not (posted|sent)/, "Not prepared");
	return { ...why, text };
};

function reasonOf(error: Error, path: Path): PressError {
	const unanswered: PressError = {
		text: "crb didn't answer, so it may be posted. Press again: it is never posted twice.",
		sure: "no-answer",
		beside:
			path === "prepare"
				? "crb didn't answer, so this one may not be posted, nor your agent asked. Press again: it is never posted twice."
				: "crb didn't answer, so this one may not be posted. Press again: it is never posted twice.",
	};
	if (!(error instanceof ApiError)) return unanswered;
	const body = error.body as { code?: unknown; url?: unknown } | null;
	const code = typeof body?.code === "string" ? body.code : "";
	if (code === "pending-review") {
		return refused(
			"Not posted: you have a review started on GitHub. Submit or discard it first.",
			typeof body?.url === "string"
				? { url: body.url, label: "Open it" }
				: undefined,
		);
	}
	if (code === "triage-in-doubt") {
		return {
			text: "GitHub didn't answer, so it may be posted. crb is checking.",
			sure: "no-answer",
			beside:
				"GitHub didn't answer, so this one may not be posted. crb is checking.",
		};
	}
	if (code === "triage-posting") {
		return {
			...refused(
				"Not posted: an earlier one may be on GitHub already. crb is checking; try again in a minute.",
			),
			waited: true,
		};
	}
	const known = OF_CODE[code];
	if (known) return refused(known);
	// 0 is no answer at all.
	if (error.status < 400 || error.status >= 500) return unanswered;
	if (code === "forbidden" || code === "invalid") {
		return refused(`Not posted, GitHub refused it: ${error.message}`);
	}
	// crb's own refusals say what wasn't done ("Not sent: ask 2 …").
	const said = /^not /i.test(error.message);
	return refused(said ? error.message : `Not posted: ${error.message}`);
}
