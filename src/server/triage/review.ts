/**
 * `ReviewTriage` (CAR-604, spec "Storage", "Writing"): the one set of
 * functions that reads and changes a review's triage, which the agent's
 * tools and the page's routes call. One per session, like ReviewChapters.
 * Every check runs inside the store's build, against the ref's events and
 * the session as they are then; only the sources, which take reads of git
 * and GitHub, are looked up before it. It follows the PR's head
 * (`TriageSource.at`), whatever patch set the review is on. Nothing here
 * starts a patch set or marks a line (principle 2).
 */
import type { AgentIdentity, AgentThread } from "../../shared/agent.js";
import { type PrSize, prSize } from "../../shared/prSize.js";
import type {
	DecideInput,
	EditInput,
	Landing,
	Path,
	PathAnswer,
	PathInput,
	Source,
	TriageFiles,
	TriageRun,
	TriageView,
} from "../../shared/triage.js";
import { analysisProblem } from "../../shared/triageLimits.js";
import type { FileSummary } from "../../shared/types.js";
import { stampAfter } from "../agent/store.js";
import type { HandoffDeps } from "../attention/handoff.js";
import { oneError } from "../oneError.js";
import {
	type CrbEvent,
	isTriageChange,
	isTriageEvent,
	newEvent,
	type TriageEvent,
} from "../review/events.js";
import {
	checkOn,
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
	TriageRefusedError,
} from "./edits.js";
import { foldTriage, type HandEdit, type TriageFold } from "./fold.js";
import { type AsksPoster, TriagePosts } from "./post.js";
import {
	type QueueState,
	type RunFacts,
	runOf,
	runState,
	withQueue,
} from "./runState.js";
import {
	type HeadCheck,
	type SourceContext,
	sourceRefusals,
} from "./sources.js";
import type { TriageStore } from "./store.js";

export {
	NOTHING_TO_CHANGE,
	type SetTriageInput,
	type TriageCheck,
} from "./check.js";
export { TriageRefusedError } from "./edits.js";
export { TriagePostError } from "./post.js";

/** A write on another head than the triage's, or an analysis of it over another merge base. */
export class TriageHeadError extends Error {
	override name = "TriageHeadError";
	constructor(
		/** The triage's head and merge base now. */
		readonly head: string,
		readonly base: string,
	) {
		// Shown to the reviewer as it is; the head itself is in the 409's `head`.
		super("The PR moved on. Look at what changed, then try again.");
	}
}

/** A write by a session pinned on a head (`--head`): it only reads. */
export class TriagePinnedError extends Error {
	override name = "TriagePinnedError";
	constructor(head: string) {
		super(`This review is pinned on ${head}: its triage is read-only`);
	}
}

/** The agent wasn't asked to prepare; the message, for the reviewer, says why. */
export class NotAskedError extends Error {
	override name = "NotAskedError";
	constructor(
		message: string,
		/** Asked again, it would be refused again: the head is an earlier patch set's. */
		readonly over = false,
	) {
		super(message);
	}
}

/**
 * The commits the triage is of now, and the diff between them: always one
 * snapshot's, never one's head with another's files or base.
 */
export interface TriageAt {
	head: string;
	/** The merge base its diff is read from. */
	base: string;
	files: readonly Pick<
		FileSummary,
		"path" | "oldPath" | "status" | "additions" | "deletions"
	>[];
}

export interface TriageSource {
	store: TriageStore;
	/** The reviewer. */
	slug: string;
	/** The commit the session is pinned on (`--head`); null without one. */
	pinned: string | null;
	/**
	 * What the triage is of: an open PR's head as the session last learned
	 * it, whatever patch set the review is on; else the review's snapshot.
	 * The one place that says so. Never waits: until `follow` has the newer
	 * head's diff, what it had.
	 */
	at: () => TriageAt;
	/** Has `at` on the head the session knows of; costs nothing once it is. Never rejects. */
	follow: () => Promise<void>;
	/** GitHub's last head of a PR that is merged or closed; null while it is open, and pinned on a head. */
	ended: () => string | null;
	/** The files Files changed shows at `head`; null when they couldn't be read. Never rejects. */
	filesAt: (
		head: string,
	) => Promise<readonly Pick<FileSummary, "path">[] | null>;
	/** The number of the patch set with this head (and base, where one has it); null when none is. */
	patchset: (head: string, base: string) => number | null;
	/**
	 * What has been read of the PR for the sources the page can't resolve
	 * (links.ts): never waits for GitHub.
	 */
	links: (sources: readonly Source[]) => Promise<TriageView["sourceLinks"]>;
	/** Where an analysis's sources are looked up. */
	sources: (at: TriageAt) => SourceContext;
	/** The conversation that holds the question `message`, and who answers it. */
	run: (message: string) => Promise<RunFacts>;
	/** What the queue of analyses says of this PR (queue.ts); absent: there is no queue. */
	queue?: () => QueueState | null;
	/** That conversation alone, read without the agent's status (which may wake it). */
	question: (message: string) => Promise<AgentThread | null>;
	/** The reviewer's verdicts on GitHub, which a path's asks post as. */
	poster: AsksPoster;
	/**
	 * Asks the agent to prepare `head`, its patch set started, in the review
	 * conversation: the question's id. One already stored under `clientId`
	 * isn't asked again. NotAskedError: the review can't be on `head`.
	 */
	prepare: (head: string, clientId?: string) => Promise<string>;
	/** The triage changed: an analysis, an edit, a decision or a path was stored here. */
	changed?: () => void;
}

/** What the agent is given to triage from (the `triage` tool). */
export interface AgentTriage
	extends Pick<TriageView, "analysis" | "asks" | "sentBack"> {
	/** The triage's head and merge base now: what `set` takes. */
	head: string;
	base: string;
	/** How much it changes, as Files changed counts it. */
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
	readonly #posts: TriagePosts;
	/** The presses under way, by client id: a resend while the first is out shares its answer. */
	readonly #pressing = new Map<
		string,
		{ sent: string; answer: Promise<PathAnswer> }
	>();

	constructor(private readonly source: TriageSource) {
		const { store, slug, poster, changed } = source;
		this.#posts = new TriagePosts({
			store,
			slug,
			poster,
			checkHead: (head) => this.#checkHead(head),
			files: () => filesOf(this.source.at()),
			...(changed ? { changed } : {}),
		});
	}

	/**
	 * Once the triage's writes under way have ended (CAR-601), what a press
	 * posted recorded too.
	 */
	async settled(): Promise<void> {
		while (this.#pressing.size > 0) {
			await Promise.allSettled(
				[...this.#pressing.values()].map((p) => p.answer),
			);
		}
		await this.source.store.settled();
	}

	/**
	 * The ref's tip, "" before the first write (`triageRev`), and the queue's
	 * word on the PR, which moves the run with no write. The page polls it,
	 * so a post still in doubt is looked for again from here.
	 */
	async revision(): Promise<string> {
		this.#posts.due();
		return this.#rev(await this.source.store.revision(), this.#queue());
	}

	#rev(tip: string, queue: QueueState | null): string {
		return queue ? `${tip}+${queue.state}` : tip;
	}

	/** Nothing is queued for a review pinned on a head: it only reads. */
	#queue(): QueueState | null {
		const { pinned, queue } = this.source;
		return pinned === null ? (queue?.() ?? null) : null;
	}

	/** The tab the review opens on, whatever its head is. */
	async landing(): Promise<Landing> {
		return this.#noticed(foldTriage(await this.source.store.events())).landing;
	}

	/** Starts looking for the posts a read finds in doubt; never waits for it. */
	#noticed(fold: TriageFold): TriageFold {
		if (this.source.pinned === null) this.#posts.notice(fold);
		return fold;
	}

	/**
	 * The triage of the PR's head (TriageSource.at). Never writes; what a
	 * post in doubt became is written behind it, and moves the ref.
	 */
	async read(): Promise<TriageView> {
		const { store, pinned, follow } = this.source;
		await follow();
		for (let reads = 1; ; reads++) {
			const { tip, events } = await store.read();
			const fold = this.#noticed(foldTriage(events));
			const at = this.source.at();
			const queue = this.#queue();
			const run = withQueue(
				await this.#run(fold, at.head),
				queue,
				fold.askedAt,
			);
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
			const { analysis } = shown;
			const sources = sourcesOf(shown);
			// Once the PR is over, the analysis's own head: the triage's is the
			// review's then, which may be an earlier patch set.
			const sourcesHead =
				analysis && this.source.ended() !== null ? analysis.head : at.head;
			const named = new Set(
				sources.flatMap((s) => ("file" in s ? [s.file] : [])),
			);
			const files =
				named.size === 0 || sourcesHead === at.head
					? at.files
					: await this.source.filesAt(sourcesHead);
			return {
				rev: this.#rev(tip, queue),
				landing: fold.landing,
				path: fold.path,
				writable: pinned === null,
				head: at.head,
				size: prSize(at.files),
				run,
				...shown,
				sourcesHead,
				sourceFiles: (files ?? []).flatMap((f) =>
					named.has(f.path) ? [f.path] : [],
				),
				...(files ? {} : { sourceFilesFailed: true as const }),
				sourceLinks: await this.#links(sources),
			};
		}
	}

	/** The files an ask's link may name, for the page to show it as it posts. */
	async files(): Promise<TriageFiles> {
		await this.source.follow();
		const at = this.source.at();
		return { head: at.head, files: filesOf(at) };
	}

	/** What is read of the PR for the sources shown that need it. */
	async #links(shown: readonly Source[]): Promise<TriageView["sourceLinks"]> {
		const sources = shown.filter(
			(s) => "check" in s || "comment" in s || "link" in s,
		);
		return sources.length === 0 ? {} : this.source.links(sources);
	}

	/** The triage as the agent works from it. Never writes. */
	async forAgent(): Promise<AgentTriage> {
		await this.source.follow();
		const at = this.source.at();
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
		// The page's own business: the reviewer's press, not the agent's. Of
		// `at` alone, as its diff and what it may store are, a PR that is over too.
		const { unfinished: _, ...shown } = this.#numbered(
			fold.shown(at.head, at.base),
		);
		return {
			head: at.head,
			base: at.base,
			size: prSize(at.files),
			...shown,
			edits: fold.handEdits(at.head, at.base),
			...checks,
		};
	}

	/**
	 * What the page shows: of the triage's head, or, once the PR is over, of
	 * its last head on GitHub, whatever patch set the review stayed on.
	 */
	#shown(fold: TriageFold, at: TriageAt): ReturnType<TriageFold["shown"]> {
		const ended = this.source.ended();
		const shown = this.#numbered(fold.shown(ended ?? at.head, at.base));
		const { analysis } = shown;
		// Its merge base then isn't known: only another head makes it older.
		return ended === null || !analysis
			? shown
			: {
					...shown,
					analysis: { ...analysis, older: analysis.head !== ended },
				};
	}

	/** `shown` with the analysis's patch set named. */
	#numbered(
		shown: ReturnType<TriageFold["shown"]>,
	): ReturnType<TriageFold["shown"]> {
		const { analysis } = shown;
		return !analysis
			? shown
			: {
					...shown,
					analysis: {
						...analysis,
						patchset: this.source.patchset(analysis.head, analysis.base),
					},
				};
	}

	/** The run, as the refs and its agent say: withQueue adds the queue's part. */
	async #run(fold: TriageFold, head: string): Promise<TriageRun | null> {
		const { asked } = fold;
		return asked && runOf(asked, head, await this.source.run(asked.message));
	}

	/**
	 * The triage's head, whether it is analyzed already, and the question
	 * asked for one, whatever its head, that still waits for its answer
	 * (after a crash too).
	 */
	async standing(): Promise<{
		head: string;
		analyzed: boolean;
		waits: { message: string; thread: string; head: string } | null;
		/** Any request for it, whatever came of it, or an analysis of it. */
		touched: boolean;
	}> {
		await this.source.follow();
		const fold = foldTriage(await this.source.store.events());
		const at = this.source.at();
		const touched = fold.heads.has(at.head);
		const no = { head: at.head, analyzed: false, touched };
		const { asked } = fold;
		if (asked) {
			const { message, thread, head } = asked;
			const facts = await this.source.run(message);
			const run = runState(asked, facts.thread, false, undefined);
			if (run?.state === "waiting") {
				return { ...no, waits: { message, thread, head } };
			}
			// It came to nothing: asked for again, whatever stood before it.
			if (head === at.head) return { ...no, waits: null };
		}
		const { analysis } = fold.shown(at.head, at.base);
		const analyzed = analysis !== null && !analysis.older;
		return { ...no, analyzed, waits: null };
	}

	/**
	 * What came of the question `message`, for the run that asked it at
	 * `since` (ms), whatever the review's head is by now: whether an analysis
	 * was stored after it, its turn (an agent's failure from before `since`
	 * says nothing of it), and whether the reviewer wrote in the triage since.
	 */
	async became(
		message: string,
		since: number,
	): Promise<{ stored: boolean; wrote: boolean; run: TriageRun | null }> {
		// The conversation first: a turn it says is over stored before that.
		const facts = await this.source.run(message);
		const events = await this.source.store.events();
		const request = events.find(
			(e) => e.type === "triage-requested" && e.message === message,
		);
		const from = request?.ts ?? since;
		const { failed } = facts;
		return {
			stored: events.some((e) => e.type === "triage-set" && e.ts >= from),
			wrote: events.some(
				(e) =>
					isTriageEvent(e) &&
					e.by === "human" &&
					!(e.type === "triage-requested" && e.message === message) &&
					e.ts >= from,
			),
			run: runState(
				{ message },
				facts.thread,
				facts.connected,
				facts.answering,
				failed && Date.parse(failed.at) >= since ? failed : undefined,
			),
		};
	}

	/**
	 * Stores the agent's analysis of the triage's head, or answers why not:
	 * the head or its merge base moved since the agent read it, a limit
	 * passed, a source that doesn't resolve, an id nobody holds, a
	 * value that differs from the reviewer's with no reason. With `dryRun`,
	 * the same check and nothing stored.
	 */
	async set(input: SetTriageInput, agent: AgentIdentity): Promise<TriageCheck> {
		await this.source.follow();
		this.#checkHead(input.head, input.base);
		const at = this.source.at();
		const draft = draftOf(input);
		const limit = analysisProblem(draft.analysis);
		const refused = limit
			? // Before any source is looked up: how many there are is a limit too.
				[limitRefusal(limit)]
			: await sourceRefusals(draft.analysis, this.source.sources(at));
		const unsourced = sourcedItems(draft.analysis).flatMap((s) =>
			s.evidence && s.sources.length === 0 ? [s.item] : [],
		);
		let check: TriageCheck | undefined;
		const build = (events: CrbEvent[]) => {
			this.#checkHead(input.head, input.base);
			const fold = foldTriage(events);
			const request = fold.asked?.id;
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
		if (check.stored) this.source.changed?.();
		return check;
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
	 * asked. Once per question and head (a question that still waits after a
	 * push is that push's too), and only once that question is stored: one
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
			events.some(
				(e) =>
					e.type === "triage-requested" &&
					e.message === message &&
					e.head === head,
			)
				? null
				: newEvent("triage-requested", slug, { head, thread, message }, by),
		);
	}

	/**
	 * The path the reviewer chose, all of it: recorded, its asks posted as
	 * one review (post.ts), and with `prepare` the agent asked. `handoff`:
	 * Home's set, for the turn. Rejects when nothing was posted, or nobody
	 * can say yet (TriagePostError); what fails after it posted is in the
	 * answer.
	 */
	choose(input: PathInput, handoff?: HandoffDeps): Promise<PathAnswer> {
		const { clientId } = input;
		if (clientId === undefined) return this.#choose(input, handoff);
		const sent = JSON.stringify([input.head, input.path, input.asks ?? []]);
		const out = this.#pressing.get(clientId);
		if (out?.sent === sent) return out.answer;
		if (out) {
			return Promise.reject(
				new TriageRefusedError(
					"Not sent: this press was sent before with something else",
				),
			);
		}
		const answer = this.#choose(input, handoff).finally(() =>
			this.#pressing.delete(clientId),
		);
		this.#pressing.set(clientId, { sent, answer });
		return answer;
	}

	async #choose(
		{ head, path, asks = [], clientId }: PathInput,
		handoff?: HandoffDeps,
	): Promise<PathAnswer> {
		await this.source.follow();
		if (path === "quick") {
			await this.recordPath(head, path);
			return this.#after();
		}
		if (path === "prepare" && asks.length === 0) {
			await this.recordPath(head, path);
			const left = await this.#posts.finish(head, handoff);
			const asked = await this.#prepare(head, clientId);
			return { ...left, ...asked, ...(await this.#after()) };
		}
		if (asks.length === 0) {
			throw new TriageRefusedError("Not sent: Send Back needs an ask");
		}
		if (clientId === undefined) {
			throw new TriageRefusedError("Not sent: a post needs its clientId");
		}
		const { url, ...rest } = await this.#posts.press(
			{ head, path, asks, clientId },
			handoff,
		);
		const asked = path === "prepare" ? await this.#prepare(head, clientId) : {};
		return {
			review: url === undefined ? {} : { url },
			...rest,
			...asked,
			...(await this.#after()),
		};
	}

	/** The triage once a path is chosen. What was done is done: a read that fails is no error of it. */
	async #after(): Promise<Pick<PathAnswer, "view">> {
		try {
			return { view: await this.read() };
		} catch (error) {
			console.warn(
				`crb: the triage wasn't read after a path: ${oneError(error)}`,
			);
			return {};
		}
	}

	/** Asks the agent; `asked` only once the question is there to be answered. */
	async #prepare(
		head: string,
		clientId?: string,
	): Promise<Pick<PathAnswer, "asked" | "askFailed" | "askOver">> {
		try {
			const message = await this.source.prepare(head, clientId);
			if (await this.source.question(message)) return { asked: true };
			return { askFailed: "The question wasn't stored" };
		} catch (error) {
			console.warn(`crb: a preparation wasn't asked for: ${oneError(error)}`);
			return {
				askFailed:
					error instanceof NotAskedError
						? error.message
						: "The question couldn't be stored",
				...(error instanceof NotAskedError && error.over
					? { askOver: true as const }
					: {}),
			};
		}
	}

	/**
	 * Records the path the reviewer chose on `head`, the head they saw; it
	 * posts nothing. Never a Send Back: with no post it would count as sent
	 * (TriageFold.sent), which only a preset's does.
	 */
	recordPath(head: string, path: Exclude<Path, "send-back">): Promise<void> {
		return this.#write("crb: triage path", head, ({ events, slug }) => {
			// Choosing again what is already chosen on this head changes nothing:
			// no commit for it (the ref's history is permanent). A path whose post
			// failed wasn't chosen after all.
			const latest = foldTriage(events).path;
			if (
				latest?.head === head &&
				latest.path === path &&
				latest.post?.state !== "failed"
			) {
				return null;
			}
			return newEvent("triage-path", slug, { head, path }, "human");
		});
	}

	/** One event on the head its caller saw, or nothing where `build` gives none. */
	async #write(
		summary: string,
		head: string,
		build: (on: EditContext) => TriageEvent | null,
	): Promise<void> {
		const { store, slug, changed, follow } = this.source;
		await follow();
		let wrote: TriageEvent | null = null as TriageEvent | null;
		await store.append((events) => {
			this.#checkHead(head);
			const { head: now, base } = this.source.at();
			// The commits #shown looks the analysis up by.
			const at = { head: this.source.ended() ?? now, base };
			const event = build({ slug, events, at });
			wrote = event;
			return event && { summary, events: [event] };
		});
		if (wrote && isTriageChange(wrote)) changed?.();
	}

	/** `base`: the merge base the caller read too, where it matters. */
	#checkHead(head: string, base?: string): void {
		const { pinned } = this.source;
		if (pinned !== null) throw new TriagePinnedError(pinned);
		const now = this.source.at();
		if (head !== now.head || (base !== undefined && base !== now.base)) {
			throw new TriageHeadError(now.head, now.base);
		}
	}
}

/** The files with lines at `at`'s head: a deleted one has none to link to. */
const filesOf = ({ files }: TriageAt): string[] =>
	files.flatMap((f) => (f.status === "deleted" ? [] : [f.path]));

/** The sources the page has chips for: the evidence's, and those of what became of the asks sent back. */
const sourcesOf = ({
	analysis,
	sentBack,
}: Pick<TriageView, "analysis" | "sentBack">): Source[] => [
	...[...(analysis?.value ?? []), ...(analysis?.safety ?? [])].flatMap((e) =>
		e.addBack ? [] : e.sources,
	),
	...(sentBack?.asks ?? []).flatMap((k) => k.sources ?? []),
];
