import type { AgentStatus } from "../shared/agent.js";
import type { MergeFacts, MergePrefs } from "../shared/merge.js";
import type { Landing, TriageView } from "../shared/triage.js";
import type { VerdictFacts } from "../shared/types.js";
import { restingAgentStatus } from "./agent/restingStatus.js";
import {
	fetchMergeRead,
	fetchRuleReads,
	fetchVerdict,
	type PrRef,
} from "./gh.js";
import { booksAt } from "./glossary/books.js";
import { type ComposedGlossary, ReviewGlossary } from "./glossary/compose.js";
import { GlossaryStore } from "./glossary/store.js";
import { mergeFactsOf, noMerge, readMergePrefs } from "./merge.js";
import { booksRepoDir } from "./paths.js";
import { presetMayApply } from "./preset/open.js";
import { RefStore } from "./review/refStore.js";
import { ReviewService } from "./review/reviews.js";
import { foldTriage, headlessView } from "./triage/fold.js";
import { TriageStore } from "./triage/store.js";
import { mapVerdict, ruleOf } from "./verdict.js";

/** The PR's node id and its head branch's, from a merge read (the merge write's). */
export interface MergeIds {
	pr: string;
	headRef: string | null;
}

/** What a merge read got: GitHub's repository node and the viewer's choices. */
export interface MergeRead {
	repository: Record<string, unknown>;
	prefs: MergePrefs;
}

/**
 * What the merge banner offers now (merge.ts mergeFactsOf), from a new
 * GitHub read: the viewer's choices on the repo beside it. A failed read
 * offers nothing, with why (never a throw: the banner is extra), unless
 * `signal` stopped it.
 */
export async function readMergeFacts(
	ref: PrRef,
	viewer: string,
	signal?: AbortSignal,
): Promise<{ facts: MergeFacts; ids: MergeIds | null; read?: MergeRead }> {
	try {
		const [repository, prefs] = await Promise.all([
			fetchMergeRead(ref, { signal }),
			readMergePrefs(viewer, ref.owner, ref.repo),
		]);
		const pr = repository.pullRequest as Record<string, unknown>;
		const headRef = pr.headRef as Record<string, unknown> | null;
		return {
			facts: mergeFactsOf(repository, prefs),
			ids: {
				pr: typeof pr.id === "string" ? pr.id : "",
				headRef: headRef && typeof headRef.id === "string" ? headRef.id : null,
			},
			read: { repository, prefs },
		};
	} catch (error) {
		if (signal?.aborted) throw error;
		return {
			facts: noMerge(
				error instanceof Error && error.message
					? error.message
					: "GitHub couldn't be read",
			),
			ids: null,
		};
	}
}

/**
 * A reopening review's reads that need nothing of its open (CAR-546): a
 * review page reloaded after a restart, or after its review closed as
 * idle, asks for them while the open (GitHub's PR read, the fetch, the
 * snapshot) is still under way, and they used to wait for all of it.
 * Only for a review that writes (its own reviewer's, not as of a cutoff
 * or pinned, the PR's current review): what Session.writes() then says
 * "on" for. Each is a read of GitHub or of the review's refs, as the
 * session makes it; nothing of it is kept for the session (the page
 * asks the session the next time).
 */
export class ReopenReads {
	readonly #stop = new AbortController();
	readonly #out = new Set<Promise<unknown>>();
	#merge: Promise<MergeFacts> | null = null;
	#verdict: Promise<VerdictFacts> | null = null;

	constructor(
		readonly ref: PrRef,
		/** The clone that holds the review. */
		readonly repo: string,
		readonly reviewId: string,
		/** The session's viewer to be: the gh login's slug. */
		readonly viewer: Promise<string>,
		private readonly hooks: {
			/** A read starts: the owner tracks it until idle() (a reset stops it). */
			busy?: (reads: ReopenReads) => void;
			/** What a read asked after close() fails with. */
			closed?: () => Error;
			/** The queue of analyses has something to say of the PR: only its review's session does. */
			queued?: () => boolean;
			/** False once it belongs to a server state gone (a reset): it closes. */
			live?: () => boolean;
		} = {},
	) {}

	/**
	 * The merge banner's facts (Session.mergeFacts): one read while one is
	 * out; `fresh` never joins one that started before.
	 */
	merge(fresh = false): Promise<MergeFacts> {
		if (fresh) this.#merge = null;
		this.#merge ??= this.#track(async () => {
			let viewer: string;
			try {
				viewer = await this.viewer;
			} catch (error) {
				// As the session's read answers a failure: nothing to offer, with why.
				return noMerge(
					error instanceof Error && error.message
						? error.message
						: "GitHub couldn't be read",
				);
			}
			return (await readMergeFacts(this.ref, viewer, this.#stop.signal)).facts;
		});
		const read = this.#merge;
		const done = () => {
			if (this.#merge === read) this.#merge = null;
		};
		void read.then(done, done);
		return read;
	}

	/**
	 * GitHub's verdict facts (Session.verdict's read), `since` not filled
	 * in: that needs the open's patch sets. The base branch's rule is read
	 * for the base GitHub names in that read. One read while one is out.
	 */
	verdict(): Promise<VerdictFacts> {
		this.#verdict ??= this.#track(async () => {
			const signal = this.#stop.signal;
			const [viewer, read] = await Promise.all([
				this.viewer,
				fetchVerdict(this.ref, { signal }),
			]);
			const base = read.pr?.baseRefName;
			const rule =
				typeof base === "string" && base
					? await fetchRuleReads(this.ref, base, { signal }).then(
							ruleOf,
							() => null,
						)
					: null;
			return mapVerdict({
				read,
				rule,
				viewer,
				fetchedAt: new Date().toISOString(),
			});
		});
		const read = this.#verdict;
		const done = () => {
			if (this.#verdict === read) this.#verdict = null;
		};
		void read.then(done, done);
		return read;
	}

	/** The reviewer's glossary of the review (GET /glossary), from its refs. */
	async glossary(): Promise<ComposedGlossary> {
		return this.#track(async () => {
			const viewer = await this.viewer;
			return new ReviewGlossary(
				new GlossaryStore(new RefStore(this.repo), this.reviewId, viewer),
				booksAt(booksRepoDir()),
				viewer,
			).read();
		});
	}

	/**
	 * The reviewer's triage of the review (GET /triage), from its ref; null
	 * when it needs the open: an analysis is of the head or of an older push
	 * (headlessView), or the open may bring a preset's triage.
	 */
	async triage(): Promise<TriageView | null> {
		return this.#track(async () => {
			if (this.hooks.queued?.()) return null;
			const read = await this.#triageRef();
			return read && headlessView(read.tip, read.events);
		});
	}

	/**
	 * The tab the review opens on (GET /triage/landing), from its triage ref:
	 * null, for the open to say, only where that may bring a preset's.
	 */
	async landing(): Promise<Landing | null> {
		return this.#track(async () => {
			const read = await this.#triageRef();
			return read && foldTriage(read.events).landing;
		});
	}

	/** The triage ref; null while the open may still write a preset's (looked at first: it may end meanwhile). */
	async #triageRef() {
		const refs = new RefStore(this.repo);
		const { reviewId } = this;
		const viewer = await this.viewer;
		const reviews = new ReviewService(refs);
		if (await presetMayApply({ reviews, reviewId, viewer }, this.ref)) {
			return null;
		}
		return new TriageStore(refs, reviewId, viewer).read();
	}

	/**
	 * The agent's status (GET /agent) when the open would find the agent
	 * at rest (restingAgentStatus, CAR-593); null when it needs the open:
	 * a spawn flag (the open starts the agent) or a join to restore.
	 */
	async agent(): Promise<AgentStatus | null> {
		return this.#track(async () => {
			let viewer: string;
			try {
				viewer = await this.viewer;
			} catch {
				// The open's own read of the viewer answers its failure.
				return null;
			}
			return restingAgentStatus({
				repo: this.repo,
				reviewId: this.reviewId,
				viewer,
				glossary: new ReviewGlossary(
					new GlossaryStore(new RefStore(this.repo), this.reviewId, viewer),
					booksAt(booksRepoDir()),
					viewer,
				),
			});
		});
	}

	/** Whether a read of it runs now. */
	get busy(): boolean {
		return this.#out.size > 0;
	}

	/** Resolves once no read of it runs. */
	async idle(): Promise<void> {
		while (this.#out.size > 0) await Promise.allSettled([...this.#out]);
	}

	/** Stops its GitHub reads and resolves once none runs (a reset, crb's shutdown). */
	async close(): Promise<void> {
		this.#stop.abort();
		await Promise.allSettled([...this.#out]);
	}

	#track<T>(make: () => Promise<T>): Promise<T> {
		// Asked after a reset it missed (its reopen ended before): no read.
		if (this.hooks.live && !this.hooks.live()) void this.close();
		if (this.#stop.signal.aborted) {
			return Promise.reject(
				this.hooks.closed?.() ?? new Error("The review's reads were stopped"),
			);
		}
		const p = make();
		this.#out.add(p);
		this.hooks.busy?.(this);
		const done = () => {
			this.#out.delete(p);
		};
		p.then(done, done);
		return p;
	}
}
