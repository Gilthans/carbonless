// The base a branch's checks compare against (verify:fast, flake-check
// --changed): $CRB_BASE, else the local branch this one forked from.
import { execFileSync } from "node:child_process";

const lines = (s) => s.split("\n").filter(Boolean);

/** The local branch with the fewest commits between its merge-base and HEAD. */
function forkPoint(cwd = ".") {
	const git = (...a) =>
		execFileSync("git", a, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
	const current = git("rev-parse", "--abbrev-ref", "HEAD");
	let best = { ref: "HEAD", ahead: Number.POSITIVE_INFINITY };
	for (const ref of lines(
		git("for-each-ref", "--format=%(refname:short)", "refs/heads"),
	)) {
		if (ref === current) continue;
		let mb;
		try {
			mb = git("merge-base", "HEAD", ref);
		} catch {
			continue;
		}
		const ahead = Number(git("rev-list", "--count", `${mb}..HEAD`));
		if (ahead < best.ahead) best = { ref, ahead };
	}
	return best.ref;
}

/** The base given, else $CRB_BASE, else the fork point. */
export function defaultBase(given, cwd = ".", env = process.env) {
	return given || env.CRB_BASE || forkPoint(cwd);
}
