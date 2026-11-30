export const GITHUB_HOST = "github.com";

/**
 * A GitHub PR page, origin and path: `https://github.com/<owner>/<repo>/
 * pull/<n>` and any sub-page (`/files`, `/commits/…`, a trailing slash).
 * Written for RE2, which declarativeContent's `originAndPathMatches` uses
 * (on the URL without query and fragment, a default port dropped), and
 * read the same by JS's RegExp: the rule (rules.ts) and `prFromUrl` share
 * it.
 */
export const PR_ORIGIN_AND_PATH =
	"^https://github\\.com/([A-Za-z0-9][A-Za-z0-9_-]*)/([A-Za-z0-9._-]+)/pull/([1-9][0-9]{0,14})(/.*)?$";

export interface PrRef {
	owner: string;
	repo: string;
	number: number;
}

const prRe = new RegExp(PR_ORIGIN_AND_PATH);

/** The PR a tab's URL shows, or null when it isn't a github.com PR page. */
export function prFromUrl(url: string): PrRef | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return null;
	}
	// URL lowercases the host and drops a default port, as Chrome does.
	const m = prRe.exec(`${u.origin}${u.pathname}`);
	if (!m?.[1] || !m[2] || !m[3]) return null;
	const number = Number(m[3]);
	if (!Number.isSafeInteger(number)) return null;
	return { owner: m[1], repo: m[2], number };
}
