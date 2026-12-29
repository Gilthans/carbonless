import type { SessionInfo } from "../shared/types.js";
import { fetchPrMeta, type PrMeta, type PrRef } from "./gh.js";

/**
 * What a review closed as idle leaves for its page's head check
 * (CAR-593): its last info, and the PR facts it stood on. A head check
 * that finds GitHub's facts unchanged answers with it, without
 * reopening the review (a full fetch); one that finds them moved
 * reopens it, as the new head needs its fetch (merge base, commits).
 */
export interface ClosedHead {
	info: SessionInfo;
	ref: PrRef;
	/** headFacts of the PR as the session last read it. */
	facts: string;
}

/**
 * The PR facts a head check's answer stands on: its state and when and by
 * whom it ended (the banner's), its head and its base (branch and oid:
 * the merge base and commits stand on both).
 */
export const headFacts = (meta: PrMeta): string =>
	JSON.stringify([
		meta.state,
		meta.endedAt ?? null,
		meta.mergedBy ?? null,
		meta.headOid,
		meta.baseOid ?? null,
		meta.baseBranch,
	]);

/**
 * The head check's answer for a closed review: its kept info when
 * GitHub's PR read (one `gh pr view`, as an open session's check makes)
 * says the facts are unchanged; null when they moved.
 */
export async function answerClosedHead(
	kept: ClosedHead,
	signal?: AbortSignal,
): Promise<SessionInfo | null> {
	const meta = await fetchPrMeta(kept.ref, { signal });
	if (headFacts(meta) !== kept.facts) return null;
	// The title may change, or the head branch be renamed, without moving
	// anything.
	const { title, url, headBranch } = meta;
	return { ...kept.info, pr: { ...kept.info.pr, title, url, headBranch } };
}
