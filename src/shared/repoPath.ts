/**
 * What a repository's name and a path inside it may be: the one check for
 * every address crb takes from outside (a PR argument, a route, an agent's
 * code link). Pure, so the page checks as the server does.
 */

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
/** The highest PR number an address may name. */
export const MAX_PR_NUMBER = 2 ** 31 - 1;

/** A GitHub owner and repo name, each a plain path segment (never `.` or `..`). */
export function validOwnerRepo(owner: string, repo: string): boolean {
	return OWNER.test(owner) && REPO.test(repo) && repo !== "." && repo !== "..";
}

/** A relative path inside a tree: no leading `/`, no `..` segment, no NUL. */
export function isSafePath(path: string): boolean {
	return (
		path.length > 0 &&
		!path.startsWith("/") &&
		!path.includes("\0") &&
		!path.split(/[/\\]/).includes("..")
	);
}
