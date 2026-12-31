import { runGh } from "./gh.js";
import { runGitFull } from "./git.js";

/**
 * Whether a commit is, or was, one of a PR's (CAR-267): the PR's head now,
 * a head a force-push replaced, or an ancestor of one. GitHub's PR facts
 * name the heads, never the shape of history alone (principle 7).
 */

export interface PrCommit {
	/** false only when it is proven not to be; null when crb can't tell. */
	of: boolean | null;
	/** The PR has a newer push than it, for sure. */
	older: boolean;
}

const OID = /^[0-9a-f]{40}$/;
/** Force-pushes read; a PR with more isn't fully known. */
const EVENTS = 100;

const rec = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/** Whether `oid` is `head` or an ancestor of it; null when the clone can't say (a commit it lacks). */
async function reaches(
	clone: string,
	oid: string,
	head: string,
	signal: AbortSignal,
): Promise<boolean | null> {
	const { code } = await runGitFull(
		clone,
		["merge-base", "--is-ancestor", oid, head],
		{ signal },
	);
	return code === 0 ? true : code === 1 ? false : null;
}

/** The PR's head and every head a force-push took away; `complete` when none can be missing. Throws when GitHub can't be read. */
async function headsOf(
	pr: { owner: string; repo: string; number: number },
	signal: AbortSignal,
): Promise<{ head: string; former: string[]; complete: boolean }> {
	const query = `query PrHeads($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid timelineItems(itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT], first: ${EVENTS}) { filteredCount nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } afterCommit { oid } } } } } } }`;
	const out = await runGh(
		[
			"api",
			"graphql",
			"-f",
			`query=${query}`,
			"-f",
			`owner=${pr.owner}`,
			"-f",
			`name=${pr.repo}`,
			"-F",
			`number=${pr.number}`,
		],
		{ what: "the PR's heads", signal },
	);
	const p = rec(rec(rec(rec(JSON.parse(out)).data).repository).pullRequest);
	const items = rec(p.timelineItems);
	const nodes = Array.isArray(items.nodes) ? items.nodes.map(rec) : [];
	const oids = nodes.flatMap((n) => [
		rec(n.beforeCommit).oid,
		rec(n.afterCommit).oid,
	]);
	const former = oids.filter(
		(o): o is string => typeof o === "string" && OID.test(o),
	);
	const head = p.headRefOid;
	if (typeof head !== "string" || !OID.test(head)) {
		throw new Error("GitHub's answer names no head");
	}
	return {
		head,
		former,
		// GitHub forgets a commit it cleaned up: that event names none.
		complete:
			former.length === oids.length && nodes.length === items.filteredCount,
	};
}

/**
 * Whether `oid` is one of the PR's. `known`: heads of it crb has (patch
 * sets', the one last read), which answer without GitHub; `now`: the one
 * of them that is its head as last read, if any. `fetch` gets a commit the
 * clone lacks (a push crb hasn't read yet): only for the reviewer's own
 * look; without it nothing is fetched. Never throws: what can't be asked
 * or told is null.
 */
export async function commitOfPr(
	clone: string | null,
	pr: { owner: string; repo: string; number: number },
	oid: string,
	known: readonly string[],
	now: string | undefined,
	signal: AbortSignal,
	fetch?: (oid: string) => Promise<unknown>,
): Promise<PrCommit> {
	const unknown: PrCommit = { of: null, older: false };
	if (!OID.test(oid)) return unknown;
	if (oid === now) return { of: true, older: false };
	try {
		const isIn = async (head: string) =>
			clone === null
				? null
				: reaches(clone, oid, head, signal).catch(() => null);
		if (now !== undefined && (await isIn(now)) === true) {
			return { of: true, older: true };
		}
		let had = known.includes(oid);
		for (const head of known) had ||= (await isIn(head)) === true;
		const heads = await headsOf(pr, signal).catch(() => null);
		if (!heads) return had ? { of: true, older: false } : unknown;
		if (oid === heads.head) return { of: true, older: false };
		if (had || heads.former.includes(oid)) return { of: true, older: true };
		let sure = heads.complete;
		// The head first: a normal push on top of it is the common case.
		await fetch?.(heads.head);
		if ((await isIn(heads.head)) === true) return { of: true, older: true };
		const former = [...new Set(heads.former)];
		if (fetch) await Promise.all(former.map(fetch));
		for (const head of [heads.head, ...former]) {
			const inIt = await isIn(head);
			if (inIt === true) return { of: true, older: true };
			if (inIt === null) sure = false;
		}
		return { of: sure ? false : null, older: false };
	} catch {
		return unknown;
	}
}
