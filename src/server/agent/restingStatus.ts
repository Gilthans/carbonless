import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentStatus } from "../../shared/agent.js";
import { ChaptersStore } from "../chapters/store.js";
import { GitError } from "../git.js";
import type { ReviewGlossary } from "../glossary/compose.js";
import { RefStore } from "../review/refStore.js";
import { TriageStore } from "../triage/store.js";
import { agentsDir } from "./checkout.js";
import { agentConfig } from "./host.js";
import { ACP_ON_FILE, JOINED_FILE } from "./join.js";
import { waitingCount } from "./runner.js";
import { AgentThreadStore } from "./store.js";

/**
 * A review's agent status while its session isn't in yet (a reopen,
 * CAR-593), when the session would find its agent at rest: no spawn flag
 * (the open would start the agent) and no `joined.json` (the open would
 * restore that join). It is what the session's AgentHost answers then,
 * its runner off and its join broker empty (AgentHost.status), from the
 * same reads: the config, the review's agent threads, glossary,
 * chapters and triage refs. `since` is now (the runner's is when the session makes
 * it). Null when the agent's state needs the session.
 */
export async function restingAgentStatus(o: {
	/** The clone that holds the review. */
	repo: string;
	reviewId: string;
	/** The reviewer's slug. */
	viewer: string;
	/** The review's glossary, as the session makes it. */
	glossary: ReviewGlossary;
	now?: () => number;
}): Promise<AgentStatus | null> {
	const dir = join(agentsDir(), o.reviewId);
	if (
		existsSync(join(dir, ACP_ON_FILE)) ||
		existsSync(join(dir, JOINED_FILE))
	) {
		return null;
	}
	const refs = new RefStore(o.repo);
	// As the session's reads: a ref git can't read a moment is no rev (and
	// no waiting count), never a failed status.
	const gitRead = <T>(p: Promise<T>): Promise<T | undefined> =>
		p.catch((error: unknown) => {
			if (error instanceof GitError) return undefined;
			throw error;
		});
	const [{ agent, problems }, threads, glossaryRev, chaptersRev, triageRev] =
		await Promise.all([
			agentConfig(),
			gitRead(
				new AgentThreadStore(refs, o.reviewId, o.viewer).readWithRevision(),
			),
			gitRead(o.glossary.revision()),
			gitRead(new ChaptersStore(refs, o.reviewId, o.viewer).revision()),
			gitRead(new TriageStore(refs, o.reviewId, o.viewer).revision()),
		]);
	return {
		state: "off",
		configured: agent !== null,
		since: new Date((o.now ?? Date.now)()).toISOString(),
		...(problems.length ? { error: problems.join("; ") } : {}),
		waiting: threads ? waitingCount(threads.threads) : 0,
		...(threads ? { threadsRev: threads.revision } : {}),
		...(glossaryRev !== undefined ? { glossaryRev } : {}),
		...(chaptersRev !== undefined ? { chaptersRev } : {}),
		...(triageRev !== undefined ? { triageRev } : {}),
	};
}
