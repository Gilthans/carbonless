import {
	type QueryClient,
	useMutation,
	useMutationState,
	useQueryClient,
} from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { ulid } from "ulid";
import type { PathAnswer } from "../../shared/triage";
import type { SessionInfo } from "../../shared/types";
import { agentStatusQuery } from "../agent/api";
import {
	ApiError,
	choosePath,
	overviewQuery,
	sessionQuery,
	triageQuery,
} from "../api";
import { attentionKey } from "../attention/attentionApi";
import { isOnHome, refetchRepo } from "../home/homeApi";
import { useReviewId } from "../reviewId";
import { rereadAfterVerdict } from "../threads/threadWrites";
import { commitAsks, type SentAsks, showRefusedAsk } from "./asks";
import { fieldEditsFor } from "./fieldEdits";
import { NOT_SAVED, type PressError, pathProblem } from "./pathError";
import { type PressProblem, pathToast, pressProblem } from "./pathNote";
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

/** A press, as it was made. */
interface Press {
	path: PostingPath;
	pr: SessionInfo["pr"];
	/** The review's head they saw. */
	head: string;
	author: string;
	/** What was typed or pressed before it, saved first (commitAsks). */
	asks: Promise<SentAsks | null>;
	/** PressProblem's. */
	pathAt: string | null;
}

/**
 * Send Back and Prepare For Review (CAR-604): what is typed is saved, the
 * asks as the page shows them go to GitHub as one review, and the reviewer
 * goes on: Home after a Send Back, Files changed after a Prepare. Refused,
 * they stay, with why and the box as it is. A press goes on whatever page
 * they open meanwhile, takes them nowhere then, and tells them in a toast.
 */
export function usePaths(triage: Triage | null): {
	press: (path: PostingPath) => void;
	/** The path being pressed, from whichever page. */
	pressing: PostingPath | null;
} {
	const client = useQueryClient();
	const router = useRouter();
	const id = useReviewId();
	const here = () =>
		router.state.location.pathname.replace(/\/$/, "") === `/r/${id}/overview`;
	const run = async (made: Press): Promise<void> => {
		const { path, pr, head, author } = made;
		const asks = await made.asks;
		const failed = (why: PressError, now?: string) => {
			const problem: PressProblem = {
				...why,
				press: { path, head, asks: (asks ?? []).map((a) => a.text) },
				heads: [head, now],
				pathAt: made.pathAt,
			};
			pressProblem.show(problem);
			if (here()) return;
			const text = `#${pr.number} · ${why.text}`;
			pathToast.show({ kind: "problem", text, back: id, of: problem });
		};
		if (!asks) {
			failed(NOT_SAVED);
			if (here()) showRefusedAsk(fieldEditsFor(client));
			return;
		}
		try {
			const answer = await choosePath(client, {
				head,
				path,
				...(asks.length > 0 ? { asks } : {}),
				clientId: `tri.${ulid().toLowerCase()}`,
			});
			const url = answer.review?.url ? { url: answer.review.url } : {};
			if (path === "send-back") {
				const text = `Sent back #${pr.number} to ${author}`;
				pathToast.show({ kind: "sent-back", text, ...url });
				void rereadHome(client, pr);
				if (here()) void router.navigate({ to: "/" });
				return;
			}
			const text = answer.review
				? `Sent your asks on #${pr.number} to ${author}`
				: `Your agent is preparing #${pr.number}`;
			const undone = leftUndone(answer);
			if (undone) {
				const done = here() || !answer.review ? "" : `${text}. `;
				const which = here() || answer.review ? "" : `#${pr.number} · `;
				pathToast.show({
					kind: "problem",
					text: `${done}${which}${undone}`,
					...(here() ? {} : { back: id }),
				});
			} else if (!here()) {
				pathToast.show({ kind: "prepared", text, ...url });
			}
			// The chapters strip's spinner is the agent's status.
			void client.invalidateQueries({ queryKey: agentStatusQuery.queryKey });
			if (here()) void router.navigate({ to: "/r/$id/files", params: { id } });
		} catch (error) {
			const body = error instanceof ApiError ? error.body : null;
			const now = (body as { head?: unknown } | null)?.head;
			failed(
				pathProblem(error as Error, asks.length > 0),
				typeof now === "string" ? now : undefined,
			);
		} finally {
			// Refused or in doubt too: it may be there.
			rereadAfterPost(client, pr);
		}
	};
	const mutation = useMutation({
		mutationKey: PATH_KEY,
		mutationFn: run,
		// Offline, it fails now and says so: held back, it would post by itself
		// later, long after the press.
		networkMode: "always",
	});
	const pressing =
		useMutationState({
			filters: { mutationKey: PATH_KEY, status: "pending" },
			select: (m) => (m.state.variables as Press).path,
		})[0] ?? null;
	return {
		press: (path) => {
			// Asked now, not as last drawn: two presses may come before a redraw.
			if (client.isMutating({ mutationKey: PATH_KEY }) > 0) return;
			const session = client.getQueryData(sessionQuery.queryKey);
			const view = client.getQueryData(triageQuery.queryKey);
			if (!triage || !session || !view) return;
			pressProblem.show(null);
			pathToast.show(null);
			mutation.mutate({
				path,
				pr: session.pr,
				head: session.snapshotHead,
				author:
					client.getQueryData(overviewQuery.queryKey)?.author ?? "the author",
				asks: commitAsks(client, fieldEditsFor(client), view.asks, triage),
				pathAt: view.path?.at ?? null,
			});
		},
		pressing,
	};
}
