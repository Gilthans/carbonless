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

const OF_CODE: Record<string, string> = {
	gone: "Not posted: GitHub doesn't show you this PR any more.",
	stale: "Not posted: the PR moved on. Refresh, then press again.",
	"triage-head": "Not posted: the PR moved on. Refresh, then press again.",
	"writes-off": "Not posted: nothing is written to GitHub from this review.",
	"no-triage": "Not posted: this review has no triage.",
	"triage-pinned":
		"Not posted: this review is pinned on one version, so it only reads.",
	"pr-over": "Not posted: the PR is merged or closed.",
	"triage-posting":
		"Not posted: an earlier one may be on GitHub already. crb is checking; try again in a minute.",
	"triage-not-sent":
		"Not posted: it took too long to start. Press again to send it.",
	"triage-in-doubt":
		"GitHub didn't answer, so it may be posted. crb is checking.",
};

/** Why a press came to nothing, in words the reviewer can act on. */
export function pathProblem(error: Error): PathProblem {
	// 0: no answer at all.
	if (!(error instanceof ApiError) || error.status === 0) {
		return {
			text: "crb didn't answer, so it may be posted. Press again: it is never posted twice.",
		};
	}
	const body = error.body as { code?: unknown; url?: unknown } | null;
	const code = typeof body?.code === "string" ? body.code : "";
	if (code === "pending-review") {
		return {
			text: "Not posted: you have a review started on GitHub. Submit or discard it first.",
			...(typeof body?.url === "string"
				? { link: { url: body.url, label: "Open it" } }
				: {}),
		};
	}
	const known = OF_CODE[code];
	if (known) return { text: known };
	if (code === "forbidden" || code === "invalid") {
		return { text: `Not posted, GitHub refused it: ${error.message}` };
	}
	// crb's own refusals say what wasn't done ("Not sent: ask 2 …").
	const said = /^not /i.test(error.message);
	return { text: said ? error.message : `Not posted: ${error.message}` };
}
