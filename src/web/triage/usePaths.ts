import {
	type QueryClient,
	useMutation,
	useMutationState,
	useQueryClient,
} from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { ulid } from "ulid";
import type { PathAnswer } from "../../shared/triage";
import type { SessionInfo } from "../../shared/types";
import { agentStatusQuery } from "../agent/api";
import { choosePath, overviewQuery, sessionQuery, triageQuery } from "../api";
import { attentionKey } from "../attention/attentionApi";
import { isOnHome, refetchRepo } from "../home/homeApi";
import { useReviewId } from "../reviewId";
import { rereadAfterVerdict } from "../threads/threadWrites";
import { commitAsks, showRefusedAsk } from "./asks";
import { fieldEditsFor } from "./fieldEdits";
import { type PathProblem, pathProblem } from "./pathError";
import { pathToast } from "./pathNote";
import type { Triage } from "./useTriage";

/** The paths that post the asks. */
export type PostingPath = "send-back" | "prepare";

/** Found by any page of the review: the press outlives the one it was made on. */
const PATH_KEY = ["triage", "path"] as const;

/** Reads again what a post changes: all a verdict does, and whose turn it is. */
function rereadAfterPost(client: QueryClient, pr: SessionInfo["pr"]): void {
	rereadAfterVerdict(client);
	void client.invalidateQueries({
		queryKey: attentionKey(pr.owner, pr.repo, pr.number),
	});
}

/** Reads the PR's repo from GitHub again for Home, where Home lists it: its row is on another turn now. Never waited for, never an error. */
async function rereadHome(
	client: QueryClient,
	{ owner, repo }: SessionInfo["pr"],
): Promise<void> {
	const name = `${owner}/${repo}`;
	const listed = await isOnHome(client, name).catch(() => false);
	if (listed) await refetchRepo(client, name).catch(() => {});
}

/** What a Prepare that posted couldn't do after it, or null. */
function leftUndone(answer: PathAnswer): string | null {
	const { stillStands, handoffFailed, askFailed } = answer;
	const left = [
		...(stillStands
			? [`Your earlier verdict still stands: ${stillStands}.`]
			: []),
		...(handoffFailed ? [`Your turn isn't kept: ${handoffFailed}.`] : []),
		...(askFailed ? [`Your agent wasn't asked: ${askFailed}.`] : []),
	];
	return left.length > 0
		? `${left.join(" ")} Press Prepare For Review again.`.replace(/\.\./g, ".")
		: null;
}

/**
 * Send Back and Prepare For Review (CAR-604): what is typed is saved, the
 * asks as the page shows them go to GitHub as one review, and the reviewer
 * goes on: Home after a Send Back, Files changed after a Prepare. Refused,
 * they stay, with why and the box as it is. A press goes on whatever page
 * they open meanwhile, and then takes them nowhere.
 */
export function usePaths(triage: Triage | null): {
	press: (path: PostingPath) => void;
	/** The path being pressed, from whichever page. */
	pressing: PostingPath | null;
	/** Why the last press came to nothing. */
	problem: PathProblem | null;
	clear: () => void;
} {
	const client = useQueryClient();
	const router = useRouter();
	const id = useReviewId();
	const [problem, setProblem] = useState<PathProblem | null>(null);
	const here = () =>
		router.state.location.pathname.replace(/\/$/, "") === `/r/${id}/overview`;
	const run = async (path: PostingPath): Promise<void> => {
		const store = fieldEditsFor(client);
		const asksNow = () => client.getQueryData(triageQuery.queryKey)?.asks ?? [];
		const session = client.getQueryData(sessionQuery.queryKey);
		if (!triage || !session) return;
		// As they saw it at the press: a push or an analysis since is refused,
		// or left for the next one.
		const { pr, snapshotHead: head } = session;
		const asks = await commitAsks(store, asksNow, triage);
		if (!asks) {
			showRefusedAsk(store);
			return;
		}
		const author = client.getQueryData(overviewQuery.queryKey)?.author;
		try {
			const answer = await choosePath(client, {
				head,
				path,
				...(asks.length > 0 ? { asks } : {}),
				clientId: `tri.${ulid().toLowerCase()}`,
			});
			if (path === "send-back") {
				pathToast.show({
					kind: "sent-back",
					number: pr.number,
					author: author ?? "the author",
					...(answer.review?.url ? { url: answer.review.url } : {}),
				});
				void rereadHome(client, pr);
				if (here()) void router.navigate({ to: "/" });
				return;
			}
			const undone = leftUndone(answer);
			if (undone) pathToast.show({ kind: "problem", text: undone });
			// The chapters strip's spinner is the agent's status.
			void client.invalidateQueries({ queryKey: agentStatusQuery.queryKey });
			if (here()) void router.navigate({ to: "/r/$id/files", params: { id } });
		} catch (error) {
			const why = pathProblem(error as Error);
			setProblem(why);
			if (!here()) pathToast.show({ kind: "problem", text: why.text });
		} finally {
			// Refused or in doubt too: it may be there.
			rereadAfterPost(client, pr);
		}
	};
	const mutation = useMutation({ mutationKey: PATH_KEY, mutationFn: run });
	const pressing =
		useMutationState({
			filters: { mutationKey: PATH_KEY, status: "pending" },
			select: (m) => m.state.variables as PostingPath,
		})[0] ?? null;
	return {
		press: (path) => {
			// Asked now, not as last drawn: two presses may come before a redraw.
			if (client.isMutating({ mutationKey: PATH_KEY }) > 0) return;
			setProblem(null);
			pathToast.show(null);
			mutation.mutate(path);
		},
		pressing,
		problem,
		clear: () => setProblem(null),
	};
}
