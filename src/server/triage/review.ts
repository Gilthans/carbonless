/**
 * `ReviewTriage` (CAR-604, spec "Storage", "Writing"): the one set of
 * functions that reads and changes a review's triage, which the agent's
 * tools and the page's routes call. One per session, like ReviewChapters.
 * Every check runs inside the store's build, against the ref's events and
 * the session as they are then; only the sources, which take reads of git
 * and GitHub, are looked up before it. Nothing here starts a patch set or
 * marks a line (principle 2).
 */
import type { AgentIdentity, AgentThread } from "../../shared/agent.js";
import type { PrSize } from "../../shared/prSize.js";
import type {
	DecideInput,
	EditInput,
	Landing,
	Path,
	ShownAnalysis,
	Source,
	TriageRun,
	TriageView,
} from "../../shared/triage.js";
import { analysisProblem } from "../../shared/triageLimits.js";
import { stampAfter } from "../agent/store.js";
import { oneError } from "../oneError.js";
import { type CrbEvent, newEvent, type TriageEvent } from "../review/events.js";
import {
	checkOn,
	type Draft,
	draftOf,
	limitRefusal,
	type SetTriageInput,
	sourcedItems,
	type TriageCheck,
} from "./check.js";
import {
	decisionEvent,
	type EditContext,
	editEvent,
	mintAsk,
} from "./edits.js";
import { foldTriage, type HandEdit, type TriageFold } from "./fold.js";
import { type RunFacts, runState } from "./runState.js";
import {
	checkSources,
	type HeadCheck,
	onceEach,
	type SourceContext,
} from "./sources.js";
import type { TriageStore } from "./store.js";

export {
	NOTHING_TO_CHANGE,
	type SetTriageInput,
	type TriageCheck,
} from "./check.js";
export { TriageRefusedError } from "./edits.js";

/** A write on another head than the review's. */
export class TriageHeadError extends Error {
	override name = "TriageHeadError";
	constructor(
		/** The review's head now. */
		readonly head: string,
	) {
		// Shown to the reviewer as it is; the head itself is in the 409's `head`.
		super("The review moved to another version. Refresh and try again.");
	}
}

/** A write by a session pinned on a head (`--head`): it only reads. */
export class TriagePinnedError extends Error {
	override name = "TriagePinnedError";
	constructor(head: string) {
		super(`This review is pinned on ${head}: its triage is read-only`);
	}
}

export interface TriageSource {
	store: TriageStore;
	/** The reviewer. */
	slug: string;
	/** The commit the session is pinned on (`--head`); null without one. */
	pinned: string | null;
	/** The review's head now: the session's snapshot's commit. */
	head: () => string;
	/** The merge base its diff is read from. */
	base: () => string;
	/** The number of the patch set with this head (and base, where one has it); null when none is. */
	patchset: (head: string, base: string) => number | null;
	/**
	 * What has been read of the PR for the sources the page can't resolve
	 * (links.ts): never waits for GitHub.
	 */
	links: (sources: readonly Source[]) => Promise<TriageView["sourceLinks"]>;
	/** Where an analysis's sources are looked up. */
	sources: (at: { head: string; base: string }) => SourceContext;
	/** The conversation that holds the question `message`, and who answers it. */
	run: (message: string) => Promise<RunFacts>;
	/** That conversation alone, read without the agent's status (which may wake it). */
	question: (message: string) => Promise<AgentThread | null>;
	/** How much the head changes, as Files changed counts it. */
	size: () => PrSize;
}

/** What the agent is given to triage from (the `triage` tool). */
export interface AgentTriage
	extends Pick<TriageView, "analysis" | "asks" | "sentBack"> {
	/** The review's head now: the one `set` takes. */
	head: string;
	size: PrSize;
	/** What stands of the reviewer's, with the agent's values they dismissed. */
	edits: HandEdit[];
	/** The head's CI checks, as a source is looked up in them. Absent when they couldn't be read: why is in `checksError`. */
	checks?: readonly HeadCheck[];
	checksError?: string;
}

/** Reads again at most this often while the ref moves under a read. */
const MAX_READS = 3;

export class ReviewTriage {
	constructor(private readonly source: TriageSource) {}

	/** Once the triage's writes under way have ended (CAR-601). */
	settled(): Promise<void> {
		return this.source.store.settled();
	}

	/** The ref's tip, "" before the first write (`triageRev`). */
	revision(): Promise<string> {
		return this.source.store.revision();
	}

	/** The tab the review opens on, whatever its head is. */
	async landing(): Promise<Landing> {
		return foldTriage(await this.source.store.events()).landing;
	}

	/** The triage of the review's head. Never writes. */
	async read(): Promise<TriageView> {
		const { store, pinned } = this.source;
		for (let reads = 1; ; reads++) {
			const { tip, events } = await store.read();
			const fold = foldTriage(events);
			const at = this.#at();
			const run = await this.#run(fold, at.head);
			// The conversation was read after the ref: a turn over by then may
			// have stored its analysis in between. Never "finished without one".
			if (
				(run?.state === "failed" || run?.state === "unfinished") &&
				reads < MAX_READS &&
				(await store.revision()) !== tip
			) {
				continue;
			}
			const shown = this.#shown(fold, at);
			return {
				rev: tip,
				landing: fold.landing,
				path: fold.path,
				writable: pinned === null,
				run,
				...shown,
				sourceLinks: await this.#links(shown.analysis),
			};
		}
	}

	/** What is read of the PR for the shown evidence's sources that need it. */
	async #links(
		analysis: ShownAnalysis | null,
	): Promise<TriageView["sourceLinks"]> {
		if (!analysis) return {};
		const sources = [...analysis.value, ...analysis.safety]
			.filter((e) => !e.addBack)
			.flatMap((e) => e.sources)
			.filter((s) => "check" in s || "comment" in s || "link" in s);
		return sources.length === 0 ? {} : this.source.links(sources);
	}

	/** The triage as the agent works from it. Never writes. */
	async forAgent(): Promise<AgentTriage> {
		const at = this.#at();
		const size = this.source.size();
		const [events, checks] = await Promise.all([
			this.source.store.events(),
			this.source
				.sources(at)
				.checks()
				.then(
					(list) => ({ checks: list }),
					(error: unknown) => ({ checksError: oneError(error) }),
				),
		]);
		const fold = foldTriage(events);
		return {
			head: at.head,
			size,
			...this.#shown(fold, at),
			edits: fold.handEdits(at.head, at.base),
			...checks,
		};
	}

	/** What the fold shows on the review's commits, the analysis's patch set named. */
	#shown(
		fold: TriageFold,
		at: { head: string; base: string },
	): Pick<TriageView, "analysis" | "asks" | "sentBack"> {
		const { analysis, asks, sentBack } = fold.shown(at.head, at.base);
		return {
			analysis: analysis && {
				...analysis,
				patchset: this.source.patchset(analysis.head, analysis.base),
			},
			asks,
			sentBack,
		};
	}

	/**
	 * The run for `head`. A request still in the agent queue (`queued`,
	 * CAR-604's step 4) has no question in a conversation yet: that state
	 * is read here, before the request's.
	 */
	async #run(fold: TriageFold, head: string): Promise<TriageRun | null> {
		const request = fold.request(head);
		if (!request) return null;
		const facts = await this.source.run(request.message);
		const run = runState(
			request,
			facts.thread,
			facts.connected,
			facts.answering,
			facts.failed,
		);
		// Over, there is nothing to stop.
		return run?.state === "waiting" || run?.state === "running"
			? { ...run, message: request.message }
			: run;
	}

	/**
	 * Stores the agent's analysis of the review's head, or answers why not:
	 * a limit passed, a source that doesn't resolve, an id nobody holds, a
	 * value that differs from the reviewer's with no reason. With `dryRun`,
	 * the same check and nothing stored.
	 */
	async set(input: SetTriageInput, agent: AgentIdentity): Promise<TriageCheck> {
		this.#checkHead(input.head);
		const draft = draftOf(input, this.source.base());
		const limit = analysisProblem(draft.analysis);
		const refused = limit
			? // Before any source is looked up: how many there are is a limit too.
				[limitRefusal(limit)]
			: await this.#sourceRefusals(draft);
		const unsourced = sourcedItems(draft.analysis).flatMap((s) =>
			s.evidence && s.sources.length === 0 ? [s.item] : [],
		);
		let check: TriageCheck | undefined;
		const build = (events: CrbEvent[]) => {
			this.#checkHead(input.head);
			const fold = foldTriage(events);
			const request = fold.request(input.head)?.id;
			const event = newEvent(
				"triage-set",
				this.source.slug,
				{ ...draft.analysis, ...(request ? { request } : {}), agent },
				"ai",
				stampAfter(events),
			);
			// Past a limit its parts can't be trusted to be looked up.
			const found = limit
				? { refused, needReason: [], leftOut: [] }
				: checkOn(draft, event, events, fold, refused);
			check = { stored: false, ...found, unsourced };
			if (check.refused.length > 0 || check.needReason.length > 0) return null;
			if (input.dryRun) return null;
			check = { ...check, stored: true, analysis: event.id };
			return { summary: "crb: triage analysis", events: [event] };
		};
		if (input.dryRun) build(await this.source.store.events());
		else await this.source.store.append(build);
		if (!check) throw new Error("The analysis was never checked");
		return check;
	}

	async #sourceRefusals({ analysis }: Draft): Promise<TriageCheck["refused"]> {
		const { head, base } = analysis;
		const ctx = onceEach(this.source.sources({ head, base }));
		const refused = await Promise.all(
			sourcedItems(analysis).map(async ({ item, sources }) => {
				const whys = await Promise.all(checkSources(sources, ctx));
				return whys.flatMap((why, i) =>
					why ? [{ item, why: `source ${i + 1}: ${why}` }] : [],
				);
			}),
		);
		return refused.flat();
	}

	/** Saves an edit of the reviewer's; answers the triage with it. */
	async edit(input: EditInput): Promise<TriageView> {
		const minted = mintAsk();
		await this.#write("crb: triage edit", input.head, (on) =>
			editEvent(input, minted, on),
		);
		return this.read();
	}

	/** Saves what the reviewer decided on a suggestion; answers the triage with it. */
	async decide(input: DecideInput): Promise<TriageView> {
		await this.#write("crb: triage suggestion", input.head, (on) =>
			decisionEvent(input, on),
		);
		return this.read();
	}

	/**
	 * Records that an analysis of `head` was asked for: `message` is the
	 * question, in the review conversation `thread`; `auto`, the setting
	 * asked. Once per question, and only once that question is stored: one
	 * whose question isn't there reads as gone (runState).
	 */
	async request(input: {
		head: string;
		thread: string;
		message: string;
		by: "human" | "auto";
	}): Promise<void> {
		const { head, thread, message, by } = input;
		if (!(await this.source.question(message))) {
			throw new Error(`The question ${message} isn't stored: ask it first`);
		}
		return this.#write("crb: triage requested", head, ({ events, slug }) =>
			events.some((e) => e.type === "triage-requested" && e.message === message)
				? null
				: newEvent("triage-requested", slug, { head, thread, message }, by),
		);
	}

	/** Records the path the reviewer chose on `head`, the head they saw. */
	recordPath(head: string, path: Path): Promise<void> {
		return this.#write("crb: triage path", head, ({ events, slug }) => {
			// Choosing again what is already chosen on this head changes nothing:
			// no commit for it (the ref's history is permanent).
			const latest = foldTriage(events).path;
			if (latest?.head === head && latest.path === path) return null;
			return newEvent("triage-path", slug, { head, path }, "human");
		});
	}

	/** One event on the head its caller saw, or nothing where `build` gives none. */
	#write(
		summary: string,
		head: string,
		build: (on: EditContext) => TriageEvent | null,
	): Promise<void> {
		const { store, slug } = this.source;
		return store.append((events) => {
			this.#checkHead(head);
			const event = build({ slug, events, at: this.#at() });
			return event && { summary, events: [event] };
		});
	}

	/** The review's commits now, together: taken with no await between. */
	#at(): { head: string; base: string } {
		return { head: this.source.head(), base: this.source.base() };
	}

	#checkHead(head: string): void {
		const { pinned } = this.source;
		if (pinned !== null) throw new TriagePinnedError(pinned);
		const now = this.source.head();
		if (head !== now) throw new TriageHeadError(now);
	}
}
