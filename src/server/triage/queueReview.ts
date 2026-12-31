/**
 * One review as the queue of analyses drives it (CAR-604, queue.ts): asks
 * the question as Home's Analyze does, starts the reviewer's configured
 * agent where none is there, follows what comes of it, and ends that agent
 * again. It never starts a patch set, records a path, posts anything or
 * takes the PR's head for seen by the reviewer.
 */
import type { AgentHost } from "../agent/host.js";
import type { HomeService } from "../home/homeService.js";
import { oneError } from "../oneError.js";
import { readOverviewSettings } from "../overviewSettings.js";
import type { SessionRegistry } from "../registry.js";
import type { Session } from "../session.js";
import type {
	AddOptions,
	Answerer,
	Look,
	QueuedPr,
	QueuedReview,
} from "./queue.js";
import type { ReviewTriage } from "./review.js";

export interface AnalyzedReview extends QueuedReview {
	/** Whether the reviewer has the review open, or wrote to it since the question was asked. */
	reviewerThere(): Promise<boolean>;
}

/**
 * Opens the reviews the queue asks for: each is checked again as its turn
 * comes, since it may have been merged, or have left Home, while it waited.
 */
export const openToAnalyze =
	(
		home: Pick<HomeService, "toAnalyze" | "sawHead">,
		registry: Pick<SessionRegistry, "openUnattended">,
	) =>
	async (
		pr: QueuedPr,
		mayAsk?: (head: string) => Promise<boolean>,
	): Promise<QueuedReview> => {
		const { owner, repo, number } = await home.toAnalyze(
			pr.owner,
			pr.repo,
			pr.number,
		);
		const { session } = await registry.openUnattended({
			pr: `${owner}/${repo}#${number}`,
		});
		return reviewToAnalyze(
			session,
			(head) => home.sawHead(owner, repo, number, head),
			mayAsk,
		);
	};

/** The session's review, for one run. Throws where there is no triage to ask for. */
export function reviewToAnalyze(
	session: Session,
	/** Told the PR's head, as GitHub has it now. */
	sawHead: (head: string) => void = () => {},
	/** Whether the setting may ask for this head (auto.ts): asked right before anything is. */
	mayAsk: (head: string) => Promise<boolean> = async () => true,
): AnalyzedReview {
	const { agent, triage } = session;
	if (!agent || !triage) throw new Error("This review has no triage");
	return new Run(session, agent, triage, sawHead, mayAsk);
}

class Run implements AnalyzedReview {
	/** The question asked, once it is. */
	#message = "";
	/** When this run asked it, or found it waiting (ms). */
	#since = 0;
	/** The reviewer's progress as it was then. */
	#progress = "";
	/** This run started the agent: it may end it. */
	#mine = false;
	/** Why it came to nothing, where the agent said so. */
	#error = "The agent didn't finish in time";

	constructor(
		private readonly session: Session,
		private readonly agent: AgentHost,
		private readonly triage: ReviewTriage,
		private readonly sawHead: (head: string) => void,
		private readonly mayAsk: (head: string) => Promise<boolean>,
	) {}

	async ask(by: AddOptions["by"], signal: AbortSignal): Promise<Answerer> {
		await this.#toNewestHead();
		const { ended } = this.session.info();
		if (ended) {
			throw new Error(
				ended.state === "MERGED" ? "The PR is merged" : "The PR is closed",
			);
		}
		const { head, analyzed, waits, touched } = await this.triage.standing();
		if (analyzed) return "done";
		// One automatic try per head, and none where a person asked for it, also
		// where their question still waits (auto.ts).
		if (by === "auto" && (touched || !(await this.mayAsk(head)))) return "done";
		this.#since = Date.now();
		this.#progress = await this.session.progressTip();
		if (waits) {
			const { message, thread } = waits;
			this.#message = message;
			signal.throwIfAborted();
			if (waits.head !== head) {
				await this.triage.request({ head, thread, message, by });
			}
		} else {
			const { analysisPrompt } = await readOverviewSettings();
			signal.throwIfAborted();
			const { message } = await this.agent.askReview(analysisPrompt, {
				triage: { head, by },
			});
			this.#message = message;
		}
		return this.#answerer(signal);
	}

	/**
	 * A review left open since an earlier push moves to the PR's head, as
	 * Refresh does: with a patch set it stays on that one, and one whose page
	 * is open isn't moved under the reviewer. The triage is of the new head
	 * all the same (Session.#triageAt). GitHub not answering: the head it has.
	 */
	async #toNewestHead(): Promise<void> {
		try {
			const { headMoved, patchset, currentHead } =
				await this.session.checkHead();
			this.sawHead(currentHead);
			if (headMoved && patchset === null && !this.agent.pageLately()) {
				await this.session.refresh();
			}
		} catch (error) {
			if (this.session.closed) throw error;
		}
	}

	/** Who answers, the configured agent started where nobody would. */
	async #answerer(signal: AbortSignal): Promise<Answerer> {
		const { agent } = this;
		const status = await agent.status();
		const own = agent.join.isJoined() && !agent.join.isSpawned();
		if (own) {
			// The reviewer's own session: it gets the question from `next`. One
			// that is away takes it when it is back; it is never replaced.
			return status.connected && status.state !== "away" ? "there" : "nobody";
		}
		if (!status.configured) return "nobody";
		// Another server has this review's agent: it answers there.
		if (!(await agent.join.claimCheck()).ok) return "nobody";
		signal.throwIfAborted();
		const was = agent.join.spawned();
		await agent.startAcp();
		this.#mine = !was;
		return was ? "there" : "started";
	}

	async look(): Promise<Look> {
		if (this.session.closed) return "over";
		const { stored, run } = await this.triage.became(
			this.#message,
			this.#since,
		);
		if (run?.state === "failed") this.#error = run.error;
		const out =
			run?.state === "running" ||
			(run?.state === "waiting" && !(await this.#gone()));
		if (stored) return out ? "stored" : "answered";
		return out ? "out" : "over";
	}

	/** Nobody holds the review, and nobody is starting: the agent was detached, or went to another server. */
	async #gone(): Promise<boolean> {
		const { state, configured } = await this.agent.status();
		return (
			state === "elsewhere" ||
			state === "away" ||
			!configured ||
			!(this.agent.join.spawned() || this.agent.join.isJoined())
		);
	}

	async reviewerThere(): Promise<boolean> {
		if (this.agent.pageLately()) return true;
		const [{ wrote }, asked, progress] = await Promise.all([
			this.triage.became(this.#message, this.#since),
			this.session.askedSince(this.#since, this.#message),
			this.session.progressTip(),
		]);
		return wrote || asked || progress !== this.#progress;
	}

	/**
	 * This run's agent is still the one here. Another server may have taken
	 * the review's claim as it was started: the question, the spawn flag and
	 * the agent are that server's then.
	 */
	#holds(): boolean {
		const { agent, session } = this;
		return (
			this.#mine &&
			!session.closed &&
			// Cleared: detached by the reviewer, whose question waits.
			agent.join.spawned() &&
			agent.runsSpawned()
		);
	}

	async leave(): Promise<void> {
		const { agent } = this;
		if (!this.#holds() || (await this.reviewerThere())) return;
		try {
			await agent.cancel();
			// A question left unanswered would wait: the next agent to come would
			// analyze it all again, and why this one failed goes with it.
			if (!this.#holds()) return;
			await agent.failQuestion(this.#message, this.#error);
		} catch (error) {
			// It waits then; its agent goes all the same.
			console.warn(`crb: a question's end wasn't stored: ${oneError(error)}`);
		}
		// The last look, with nothing awaited after it.
		if (agent.pageLately() || !this.#holds()) return;
		await agent.detach();
	}
}
