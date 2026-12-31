import type { TriageView } from "../../shared/triage";
import type { SessionInfo } from "../../shared/types";

/**
 * The head the triage's writes name (CAR-604): the one the page's triage is
 * of, whatever patch set the review is on. While only the ref answered (a
 * review still opening), the PR's head as the session has it, by the same
 * rule as the server, which refuses any other.
 */
export const triageHead = (
	view: Pick<TriageView, "head"> | undefined,
	session: Pick<SessionInfo, "head" | "snapshotHead"> | undefined,
): string | undefined =>
	view?.head ?? session?.head?.oid ?? session?.snapshotHead;
