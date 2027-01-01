/**
 * Home's triage slots (CAR-604, spec "Home's read"): for each PR on Home
 * that the viewer didn't write, what its triage says. From the refs of this
 * machine's clones, the queue and the reviews open here: never a read of
 * GitHub, and no git process while no ref moved. The refs' tips are the ones
 * Home's own scan lists (started.ts), and what is read of each is kept by
 * its tip (GitDB 17).
 */
import { slotKey, type TriageSlot } from "../../shared/home.js";
import type { Score, TriageRun } from "../../shared/triage.js";
import {
	type AgentThreadFold,
	agentThreadsRef,
	foldAgentThreads,
} from "../agent/store.js";
import { oneError } from "../oneError.js";
import type { CrbEvent } from "../review/events.js";
import type { RefStore } from "../review/refStore.js";
import { ReviewService } from "../review/reviews.js";
import { foldTriage, type TriageFold } from "../triage/fold.js";
import type { TriageQueue } from "../triage/queue.js";
import { type RunFacts, runOf, withQueue } from "../triage/runState.js";
import { triageRef } from "../triage/store.js";
import type { StartedReviews } from "./started.js";

/** A PR Home knows, by another author than the viewer. */
export interface SlotPr {
	owner: string;
	repo: string;
	number: number;
	/** Its head, as Home last read it; "" when GitHub gave none. */
	head: string;
	open: boolean;
}

/** Whether an analysis of the PR adds anything: not while one is on its way, nor of a version that has one. */
export const toAsk = (slot: TriageSlot): boolean =>
	slot.state !== "queued" &&
	slot.state !== "running" &&
	!(slot.state === "done" && !slot.older);

/** Who answers in a review that is open here. */
export type LiveReview = Omit<RunFacts, "thread">;

export interface SlotDeps {
	/** The viewer's slug, "" while unknown, and the PRs. */
	prs: () => { slug: string; prs: readonly SlotPr[] };
	started: Pick<StartedReviews, "refs">;
	queue: Pick<TriageQueue, "stateOf">;
	/** Of the review by this id; null while it isn't open here. */
	live: (review: string) => LiveReview | null;
}

const repoName = (pr: { owner: string; repo: string }) =>
	`${pr.owner}/${pr.repo}`.toLowerCase();

const UNREADABLE = "The triage couldn't be read";
const NO_ANALYSIS = "The agent finished without an analysis";

/** A PR's review that has a triage. */
interface Triaged {
	id: string;
	/** Null: its history can't be read. */
	fold: TriageFold | null;
	/** The conversations, where a request is out. */
	threads: readonly AgentThreadFold[];
}

/** What was read of one clone for a viewer, by ref tip; the PRs' reviews for one listing. */
interface Memo {
	tips: ReadonlyMap<string, string> | null;
	/** By PR number: its review's id, looked up while the listing stands. */
	ids: Map<number, string | null>;
	folds: Map<string, TriageFold | null>;
	threads: Map<string, readonly AgentThreadFold[]>;
}

export class TriageSlotReader {
	readonly #memos = new Map<string, Memo>();
	/** The last failure logged of each clone: said once, not at every poll. */
	readonly #logged = new Map<string, string>();

	constructor(private readonly deps: SlotDeps) {}

	/** Forgets what it read (the test hook's reset). */
	reset(): void {
		this.#memos.clear();
		this.#logged.clear();
	}

	async read(): Promise<Record<string, TriageSlot>> {
		const { slug, prs } = this.deps.prs();
		if (!slug) return {};
		const byRepo = new Map<string, SlotPr[]>();
		for (const pr of prs) {
			const name = repoName(pr);
			byRepo.set(name, [...(byRepo.get(name) ?? []), pr]);
		}
		const all = await Promise.all(
			[...byRepo].map(async ([name, list]) => {
				const triaged = await this.#triaged(slug, name, list);
				return list.flatMap((pr) => {
					const slot = this.#slot(
						pr,
						triaged && (triaged.get(pr.number) ?? null),
					);
					return slot ? [[slotKey(pr), slot] as const] : [];
				});
			}),
		);
		return Object.fromEntries(all.flat());
	}

	/**
	 * Those of `asked` (slotKey) whose triage has a request, whoever's, or an
	 * analysis for the head named. One whose triage can't be read, or that Home
	 * doesn't know, counts as one that has: nobody can say it hasn't.
	 */
	async touched(
		asked: readonly Pick<SlotPr, "owner" | "repo" | "number" | "head">[],
	): Promise<Set<string>> {
		const { slug, prs } = this.deps.prs();
		const byRepo = new Map<string, SlotPr[]>();
		const names = new Set(asked.map(repoName));
		for (const pr of slug ? prs : []) {
			const name = repoName(pr);
			// All of the repo's, as read() asks: what it keeps stays whole.
			if (names.has(name)) {
				byRepo.set(name, [...(byRepo.get(name) ?? []), pr]);
			}
		}
		const triages = new Map(
			await Promise.all(
				[...byRepo].map(
					async ([name, list]) =>
						[
							name,
							{
								known: new Set(list.map((pr) => pr.number)),
								triaged: await this.#triaged(slug, name, list),
							},
						] as const,
				),
			),
		);
		return new Set(
			asked
				.filter((pr) => {
					const repo = triages.get(repoName(pr));
					if (!repo?.triaged || !repo.known.has(pr.number)) return true;
					const triage = repo.triaged.get(pr.number);
					return (
						triage !== undefined && triage.fold?.heads.has(pr.head) !== false
					);
				})
				.map(slotKey),
		);
	}

	/** The reviews of `prs` that have a triage, by PR number; undefined: the clone can't be read. */
	async #triaged(
		slug: string,
		name: string,
		prs: readonly SlotPr[],
	): Promise<Map<number, Triaged> | undefined> {
		try {
			const found = await this.#read(slug, name, prs);
			this.#logged.delete(name);
			return found;
		} catch (error) {
			const why = oneError(error);
			if (this.#logged.get(name) !== why) {
				console.error(`crb: no triage read in ${name}: ${why}`);
			}
			this.#logged.set(name, why);
			return undefined;
		}
	}

	async #read(
		slug: string,
		name: string,
		prs: readonly SlotPr[],
	): Promise<Map<number, Triaged>> {
		const refs = await this.deps.started.refs(slug, name);
		if (!refs) return new Map();
		const { store, tips } = refs;
		const key = `${name}\0${slug}`;
		const before = this.#memos.get(key);
		const memo: Memo = {
			tips,
			// A Reset moves a PR's review to another: a ref write like any.
			ids: before?.tips === tips ? before.ids : new Map(),
			folds: new Map(),
			threads: new Map(),
		};
		const some = [...tips.keys()].some((ref) => ref.endsWith("/triage"));
		const ids = some ? await reviewsOf(store, prs, memo.ids) : [];
		const wanted = ids.flatMap(({ number, id }) => {
			const tip = tips.get(triageRef(id, slug));
			return tip === undefined ? [] : [{ number, id, tip }];
		});
		await readTips(store, wanted, before?.folds, memo.folds, foldTriage, null);
		// The conversation is read only where a request is out.
		const talks = wanted.flatMap(({ id, tip }) => {
			const at = tips.get(agentThreadsRef(id, slug));
			return at !== undefined && memo.folds.get(tip)?.asked
				? [{ id, tip: at }]
				: [];
		});
		await readTips(
			store,
			talks,
			before?.threads,
			memo.threads,
			foldAgentThreads,
			[],
		);
		this.#memos.set(key, memo);
		const talkOf = new Map(talks.map(({ id, tip }) => [id, tip]));
		return new Map(
			wanted.map(({ number, id, tip }) => [
				number,
				{
					id,
					fold: memo.folds.get(tip) ?? null,
					threads: memo.threads.get(talkOf.get(id) ?? "") ?? [],
				},
			]),
		);
	}

	/** `triaged`: null with no triage, undefined where it couldn't be read. None for a PR that is over and has no analysis. */
	#slot(
		pr: SlotPr,
		triaged: Triaged | null | undefined,
	): TriageSlot | undefined {
		const review = triaged ? { review: triaged.id } : {};
		const fold = triaged?.fold ?? null;
		if (triaged === undefined || (triaged && !fold)) {
			return pr.open
				? { state: "failed", error: UNREADABLE, ...review }
				: undefined;
		}
		if (pr.open) {
			const run = withQueue(
				triaged && this.#run(triaged, pr.head),
				this.deps.queue.stateOf(slotKey(pr)),
				fold?.askedAt ?? 0,
			);
			if (run?.state === "failed") {
				return { state: "failed", error: run.error, ...review };
			}
			if (run?.state === "unfinished") {
				return { state: "failed", error: NO_ANALYSIS, ...review };
			}
			if (run) return { state: run.state, ...review };
		}
		const done = fold && doneOf(fold, pr.head);
		if (done) return { ...done, ...review };
		return pr.open ? { state: "none", ...review } : undefined;
	}

	/** Its run, as the review's Overview has it (runOf): with no review open here, no agent of ours is on it. */
	#run({ id, fold, threads }: Triaged, head: string): TriageRun | null {
		const asked = fold?.asked;
		if (!asked) return null;
		const live = this.deps.live(id) ?? { connected: false };
		const thread =
			threads.find((t) => t.messages.some((m) => m.id === asked.message)) ??
			null;
		// A head GitHub didn't give says nothing of a push.
		return runOf(asked, head || asked.head, { ...live, thread });
	}
}

/** What the analysis shown says: the page's values, so the reviewer's where they edited. */
function doneOf(fold: TriageFold, head: string): TriageSlot | null {
	// The merge base is the review's to know: a base that moved isn't told here.
	const { analysis } = fold.shown(head, "");
	if (!analysis) return null;
	const { path: suggested, reason } = analysis.recommendation;
	const { path: last } = fold;
	const chosen =
		last?.head === analysis.head && (last.post?.state ?? "posted") === "posted"
			? last.path
			: null;
	return {
		state: "done",
		path: chosen ?? suggested,
		reason,
		score: Math.max(...analysis.dimensions.map((d) => d.score.value)) as Score,
		older: head !== "" && analysis.head !== head,
		...(chosen ? { suggested } : {}),
	};
}

/** Each PR's own review, by its lookup ref (one process for them all, which stays up): `known` holds those looked up already. */
async function reviewsOf(
	store: RefStore,
	prs: readonly SlotPr[],
	known: Map<number, string | null>,
): Promise<{ number: number; id: string }[]> {
	const reviews = new ReviewService(store);
	await Promise.all(
		prs
			.filter((pr) => !known.has(pr.number))
			.map(async (pr) => known.set(pr.number, await reviews.findReview(pr))),
	);
	return prs.flatMap(({ number }) => {
		const id = known.get(number);
		return id ? [{ number, id }] : [];
	});
}

/** Folds each tip's events into `into`, from `before` where it has them; one git log for the rest. `bad` stands for a history that can't be read. */
async function readTips<T>(
	store: RefStore,
	refs: readonly { id: string; tip: string }[],
	before: ReadonlyMap<string, T> | undefined,
	into: Map<string, T>,
	fold: (events: readonly CrbEvent[]) => T,
	bad: T,
): Promise<void> {
	const unread: typeof refs = refs.filter(({ tip }) => {
		const kept = before?.get(tip);
		if (kept !== undefined) into.set(tip, kept);
		return kept === undefined;
	});
	if (unread.length === 0) return;
	const read = await store.eventsOfTips(unread.map(({ tip }) => tip));
	for (const { id, tip } of unread) {
		const events = read.get(tip);
		if (events instanceof Error || !events) {
			console.error(
				`crb: a triage of review ${id} can't be read: ${oneError(events)}`,
			);
			into.set(tip, bad);
		} else into.set(tip, fold(events));
	}
}
