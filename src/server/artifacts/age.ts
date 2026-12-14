import type { ArtifactRow, ArtifactShown } from "../../shared/artifacts.js";
import { runGitFull } from "../git.js";
import type { ResolvedArtifacts } from "./resolve.js";

/*
 * How old a carried artifact is, for its "Possibly outdated" warning
 * (CAR-438; the owner, 2026-12-14: "Attached on XXXX (before PS Z), Y
 * commits ago"): the commits between the one it was attached on and the
 * one the view shows, and, for a commit no patch set of the reviewer's
 * had as its head, the patch set that came after it. Display only: it
 * never decides what is shown, marked or carried.
 */

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * `git rev-list --count from..to`, only when `from` is an ancestor of
 * `to`: after a rebase or force-push the commits between them mean
 * nothing (principle 7: never the shape of history), so null, as for a
 * commit the clone doesn't have.
 */
export async function commitsAgo(
	repo: string,
	from: string,
	to: string,
): Promise<number | null> {
	if (!OID.test(from) || !OID.test(to) || from === to) return null;
	try {
		const ancestor = await runGitFull(
			repo,
			["merge-base", "--is-ancestor", from, to],
			{ allowFailure: true },
		);
		if (ancestor.code !== 0) return null;
		const counted = await runGitFull(
			repo,
			["rev-list", "--count", `${from}..${to}`],
			{ allowFailure: true },
		);
		if (counted.code !== 0) return null;
		const n = Number.parseInt(counted.stdout.toString("utf8").trim(), 10);
		return Number.isFinite(n) ? n : null;
	} catch {
		return null;
	}
}

/**
 * The first patch set that started after `at` (an ISO time): the one a
 * commit no patch set had as its head came before; with none started
 * since, the one the next mark starts. `patchsets` are the reviewer's.
 */
export function patchsetAfter(
	at: string,
	patchsets: readonly { number: number; startedAt: number }[],
): number {
	const time = Date.parse(at);
	const after = patchsets
		.filter((p) => p.startedAt > time)
		.map((p) => p.number)
		.sort((a, b) => a - b)[0];
	if (after !== undefined) return after;
	return Math.max(0, ...patchsets.map((p) => p.number)) + 1;
}

/** `resolved` with each carried side's age added (its warning's words). */
export async function withAges(
	resolved: ResolvedArtifacts,
	ctx: {
		repo: string;
		current: { base: string; head: string };
		patchsets: readonly { number: number; startedAt: number }[];
	},
): Promise<ResolvedArtifacts> {
	const age = async (
		side: "base" | "head",
		shown: ArtifactShown | null,
	): Promise<ArtifactShown | null> => {
		if (!shown?.outdated) return shown;
		const { fromCommit, patchset } = shown.outdated;
		const ago = await commitsAgo(ctx.repo, fromCommit, ctx.current[side]);
		return {
			...shown,
			outdated: {
				...shown.outdated,
				...(patchset === null
					? { beforePatchset: patchsetAfter(shown.version.at, ctx.patchsets) }
					: {}),
				...(ago === null ? {} : { commitsAgo: ago }),
			},
		};
	};
	const rows: ArtifactRow[] = await Promise.all(
		resolved.rows.map(async (row) => ({
			...row,
			before: await age("base", row.before),
			after: await age("head", row.after),
		})),
	);
	return { ...resolved, rows };
}
