import type { QueryClient } from "@tanstack/react-query";
import {
	ApiError,
	patchTriage,
	recordPath,
	sessionQuery,
	triageQuery,
} from "../api";
import { triageHead } from "./triageHead";

/** The server's refusal of a write to a review with no triage. */
const noTriage = (error: unknown) =>
	error instanceof ApiError &&
	(error.body as { code?: unknown } | null)?.code === "no-triage";

/**
 * Records that the reviewer took the PR on as a quick review. Nothing where
 * the review can't write: as of a cutoff, as another viewer or an earlier
 * review (its landing is Details), or pinned on a head.
 *
 * Files changed opens without waiting for it, so the landing is kept as
 * Files changed from the start. A failed write may have landed all the
 * same (its answer lost): the landing is then read again, never guessed.
 */
export async function recordQuick(client: QueryClient): Promise<void> {
	const session = await client.ensureQueryData(sessionQuery).catch(() => null);
	// No session: no head to record on, and the page's header says why.
	if (!session || session.pinnedHead !== null || session.asOf !== null) return;
	const triage = await client.ensureQueryData(triageQuery).catch(() => null);
	if (triage?.landing === "details") return;
	patchTriage(client, { landing: "files", path: triage?.path ?? null });
	const head = triageHead(triage ?? undefined, session) ?? "";
	try {
		await recordPath(client, { head, path: "quick" });
	} catch (error) {
		void client.resetQueries({ queryKey: triageQuery.queryKey });
		// It can't write after all, which the failed landing read didn't say.
		if (!noTriage(error)) throw error;
	}
}
