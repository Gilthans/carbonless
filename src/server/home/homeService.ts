import type { PrAttention } from "../../shared/attention.js";
import type { TurnAnswer } from "../../shared/extension.js";
import type {
	AnnotationOp,
	Annotations,
	Coverage,
	HomeRow,
	HomeView,
	Person,
	RepoHome,
} from "../../shared/home.js";
import { join, shared, waitOn, workOf } from "../activity.js";
import { foldAttention } from "../attention/fold.js";
import { clonePath } from "../clone.js";
import { GhError } from "../errors.js";
import { RATE_LIMITED } from "../gh.js";
import { lanedLimiter } from "../limiter.js";
import { Compactions } from "../review/compact.js";
import { slugify } from "../slug.js";
import { ViewerCache } from "../viewerCache.js";
import {
	type PrFacts,
	prSlug,
	type StartedReview,
	sameLogin,
} from "./facts.js";
import { hiddenReason, InboxStore, wokeOf } from "./inbox.js";
import {
	DETAILS_MAX_AGE_MS,
	fetchPrDetails,
	fetchRepoPrs,
	type Known,
	newCost,
	type PrId,
	type RefreshCost,
	validPrId,
} from "./prFacts.js";
import { RECENTLY_CLOSED_MS, sectionOf } from "./sections.js";
import { prKey, StartedReviews } from "./started.js";
import { ViewerTeams } from "./teams.js";

/**
 * Home's state: GitHub's PR facts per view repo (a PR started elsewhere
 * isn't read), each repo read when the page asks for it and its facts are
 * older than FRESH_MS (one read per repo at a time, shared), kept in
 * memory as a cache only. The page's queries drive freshness (owner,
 * 2026-11-01: "Every repo PR list should have its own tanstack query");
 * there is no server timer. The view, the inbox refs and the clones are
 * the state; every answer is folded afresh against the clock, so a snooze
 * whose date passes wakes on the next read.
 */

/** The parts of crb's config Home reads and writes (src/server/config.ts). */
export interface HomeConfig {
	views: { name: string; repos: string[] }[];
	refresh: { minutes: number };
}
export interface ConfigAccess {
	read(): Promise<{ config: HomeConfig; problems: string[] }>;
	update(change: (c: HomeConfig) => HomeConfig): Promise<HomeConfig>;
}

/**
 * ConfigAccess over crb's whole config (src/server/config.ts readConfig and
 * updateConfig): Home changes only its parts, the rest is kept.
 */
export function configAccess<C extends HomeConfig>(
	read: () => Promise<{ config: C; problems: string[] }>,
	update: (change: (c: C) => C) => Promise<C>,
): ConfigAccess {
	return {
		read,
		update: (change) => update((c) => ({ ...c, ...change(c) })),
	};
}

/**
 * A repo's facts answer from the cache for refresh.minutes after its last
 * read ended (doubled per failure in a row, up to MAX_BACKOFF_MS), never
 * less than this: however many tabs and devices ask on their own timers,
 * a repo costs one read per period. `fresh` (Refresh, Retry) always reads.
 */
export const FRESH_MS = 30_000;

/**
 * The extension's badge reads (turnCounts) start Home's refresh when its
 * data is this old; refresh.minutes raises it when longer (CAR-413).
 */
export const TURN_REFRESH_MS = 600_000;
/** A failing repo's cache period doubles per failure, up to this. */
const MAX_BACKOFF_MS = 30 * 60_000;
/**
 * A row whose details were read longer ago than this is old (HomeRow.stale):
 * greyed while its repo's read is out, marked once one ended without it
 * (CAR-415, owner's option B). DETAILS_MAX_AGE_MS plus the longest gap
 * between a live tab's asks: a read re-reads each PR within its own max
 * age (at most DETAILS_MAX_AGE_MS), and an open tab asks every
 * refresh.minutes, at most MAX_BACKOFF_MS apart (the page's repoInterval
 * and the server's period both cap there); taking the larger of the two
 * keeps it true whatever the config says. So rows a tab keeps current
 * never cross it; only rows left unread for a while (no tab open
 * overnight, a hidden tab, reads failing) do. Plus STALE_MARGIN_MS.
 * 2 h 35 min at the default 2 minutes; 3 h 5 min at 60.
 */
export function staleDetailsMs(refreshMinutes: number): number {
	return (
		DETAILS_MAX_AGE_MS +
		Math.max(MAX_BACKOFF_MS, refreshMinutes * 60_000) +
		STALE_MARGIN_MS
	);
}
/**
 * staleDetailsMs' margin: a repo's period counts from a read's end, but a
 * PR's readAt is its read's start, so the ask that re-reads a PR can come
 * a read's duration (seconds; a slow one, minutes) past its max age plus
 * the gap. Without it such a row would grey for that one read.
 */
const STALE_MARGIN_MS = 5 * 60_000;

/** Whether details read at `readAt` are old at `now` (staleDetailsMs, inclusive). */
export const detailsStale = (
	readAt: number,
	now: number,
	refreshMinutes: number,
): boolean => now - readAt >= staleDetailsMs(refreshMinutes);
/** A repo out of the view keeps its facts this long (re-added: incremental). */
export const KEEP_MS = 3_600_000;
const DEFAULT_VIEW = "My PRs";

/** A request Home refuses for what it says (HTTP 400). */
export class HomeRequestError extends Error {}
/** A PR Home doesn't list (HTTP 404). */
export class NotOnHomeError extends Error {}

const OWNER_REPO = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;
const REPO_URL =
	/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:[/?#].*)?$/i;

/** `owner/repo`, lowercased, from that form or a GitHub URL; null otherwise. */
function parseRepo(input: string): string | null {
	const text = input.trim();
	const m = OWNER_REPO.exec(text) ?? REPO_URL.exec(text);
	if (!m || m[2] === "." || m[2] === "..") return null;
	return `${m[1]}/${m[2]}`.toLowerCase();
}

/** Why a read failed, short, for the repo's status. */
function refreshReason(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (/could not resolve to a repository/i.test(message)) {
		return "Not found on GitHub";
	}
	if (/rate limit/i.test(message)) return "Rate limited by GitHub";
	if (
		/could not resolve host|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network is unreachable|dial tcp|connection reset/i.test(
			message,
		)
	) {
		return "GitHub unreachable";
	}
	return message.replace(/^gh: /, "");
}

export interface StartedSource {
	/**
	 * Coverage only for the PRs `withCoverage` names (`prKey`); `only`: that
	 * repo's clone alone (StartedReviews.list).
	 */
	list(
		slug: string,
		withCoverage?: ReadonlySet<string>,
		only?: string,
	): Promise<StartedReview[]>;
	/** The coverage of reviews the last list gave, by id (StartedReviews.coverage). */
	coverage?(
		slug: string,
		reviews: readonly StartedReview[],
	): Promise<Map<string, Coverage | null>>;
	/** Forgets what it cached (the test hook's reset). */
	reset?(): void;
}

/**
 * Facts as Home and the agent memo keep them: `seq`, HomeService's #seq as
 * their read began. Below their PR's Turn's: read before the write that
 * moved the turn (never by the clock, which can tie).
 */
interface Held extends Known {
	seq: number;
}

/** A verdict GitHub took, as facts read after it must show it (Turn). */
export interface TurnReview {
	/** Who gave it: their login or its slug. */
	viewer: string;
	/** GitHub's time of it (ISO). */
	at: string;
	/** They keep their turn (on the Next line themselves; keepRequest). */
	keeps: boolean;
}

/** The last write that moved a PR's turn (turnMoved): facts from before it are old. */
interface Turn {
	seq: number;
	/** Facts read before `until` that don't show it yet are old too. */
	review?: TurnReview & { until: number };
	/** When reading the new turn last failed: Home tries again after its next repo read. */
	failedAt?: number;
}

/**
 * How long after a verdict GitHub's answer may still be from before it:
 * GraphQL not listing the review yet, or the reviewer's own request not
 * dropped yet (seconds after the review; keepRequest waits as long). Past
 * it, what GitHub says is the turn.
 */
export const TURN_SETTLE_MS = 10_000;
/** How #readTurn waits between reads (tests swap it). */
export const turnWaits = {
	ms: 1000,
	sleep: (ms: number) =>
		new Promise<void>((resolve) => {
			setTimeout(resolve, ms).unref?.();
		}),
};

/** What Home knows of one repo (`owner/repo`, lowercased). */
interface RepoState {
	/** By PR number. */
	facts: Map<number, Held>;
	/** When the last read that worked began (fetchRepoPrs' listedSince). */
	listedAt: number | undefined;
	/** When the last read, worked or not, ended: FRESH_MS counts from it. */
	checkedAt: number;
	error: string | null;
	failures: number;
	/** The viewer's started reviews of its PRs, as of its last answer. */
	started: StartedReview[];
	reading: Promise<void> | null;
	/** Moves `reading`, while it waits for its turn, to the front lane. */
	promote: (() => void) | null;
	/**
	 * Bumped as each batch of a first read lands (RepoHome.progress): an
	 * ask that has seen this many waits for the next.
	 */
	progress: number;
	/** Resolves at the next bump, or as the read ends. */
	progressed: Promise<void>;
	bump: () => void;
}

/**
 * A first read's ask that has seen everything so far answers at the next
 * batch, the read's end, or after this long (the page then asks again).
 */
export const PROGRESS_WAIT_MS = 20_000;

/** The first of `work` to end, or PROGRESS_WAIT_MS on. */
async function progressWait(work: Promise<void>[]): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, PROGRESS_WAIT_MS);
		timer.unref?.();
	});
	try {
		await Promise.race([...work, late]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * How many repos Home reads from GitHub at once (CAR-462): each read runs
 * a few gh calls, so a view of many repos doesn't start dozens of gh
 * processes together; the rest start as one ends, in the order asked.
 * The browser asks a host at most six requests at once over HTTP/1.1.
 * A Refresh or Retry (`fresh`) goes before the timed reads waiting, within
 * the same limit.
 */
const HOME_READS_AT_ONCE = 6;

function progressGate(): Pick<RepoState, "progressed" | "bump"> {
	let bump = () => {};
	const progressed = new Promise<void>((resolve) => {
		bump = resolve;
	});
	return { progressed, bump };
}

export interface HomeServiceOptions {
	config: ConfigAccess;
	started?: StartedSource;
	inbox?: InboxStore;
	now?: () => number;
	/** The server's gh login; none: one of its own. */
	viewers?: ViewerCache;
	/** Compacts the started reviews of merged or closed PRs (CAR-13). */
	compactions?: Compactions;
	/** The viewer's orgs and teams; none: kept in memory only. */
	teams?: ViewerTeams;
	/** How many repos are read from GitHub at once (default HOME_READS_AT_ONCE). */
	readsAtOnce?: number;
}

export class HomeService {
	readonly #config: ConfigAccess;
	readonly #started: StartedSource;
	readonly #compactions: Compactions;
	readonly #inbox: InboxStore;
	readonly #now: () => number;
	/** turnCounts' background login read, and when the last one failed. */
	#turnViewerReading: Promise<void> | null = null;
	#turnViewerFailedAt = Number.NEGATIVE_INFINITY;
	/** The gh login (the server's, shared with every review's open). */
	readonly #viewers: ViewerCache;
	/** Repo reads, HOME_READS_AT_ONCE at a time. */
	readonly #readSlots: ReturnType<typeof lanedLimiter>;

	/** The viewer as last read (for answers that don't wait for a read). */
	#viewer: Person | null = null;
	/** Kept across reads and restarts, refreshed in the background (CAR-417). */
	readonly #teams: ViewerTeams;
	readonly #repos = new Map<string, RepoState>();
	/** The view's repos as last read from the config (knownPrs is sync). */
	#inView = new Set<string>();
	/** Every started review, as the last view() listed them (search's recent repos). */
	#startedList: StartedReview[] = [];
	/** Why the viewer's login couldn't be read, as of the last view(). */
	#viewerError: string | null = null;
	/** The last read's cost, for the report and the log. */
	lastCost: RefreshCost = newCost();
	readonly #onRefresh: (() => void)[] = [];
	readonly #onReset: (() => void)[] = [];
	/** Bumped by reset(): a read begun before it keeps none of its answers. */
	#generation = 0;
	/**
	 * Facts the agent tools read of PRs Home doesn't hold (attentionOfMany,
	 * and #readPr's reads not cached into a repo), by prSlug, kept for
	 * Home's refresh period; never read by Home's rows, search, coverage or
	 * compaction.
	 */
	readonly #agentMemo = new Map<string, Held>();
	/** Bumped by turnMoved: what tells facts read before a write from after. */
	#seq = 0;
	/** By prSlug: PRs whose turn a verdict here moved. */
	readonly #turns = new Map<string, Turn>();
	/** close() ran: #readTurn waits for nothing more. */
	#closed = false;
	/**
	 * The memo's lifetime (Home's refresh period, at least FRESH_MS), as of
	 * the last config read (knownAttention can't wait for one).
	 */
	#memoTtl = FRESH_MS;
	/** Notes `config`'s refresh period as the memo's lifetime; returns it. */
	#noteTtl(config: { refresh: { minutes: number } }): number {
		this.#memoTtl = Math.max(FRESH_MS, config.refresh.minutes * 60_000);
		this.#refreshMinutes = config.refresh.minutes;
		return this.#memoTtl;
	}
	/** refresh.minutes as of the last config read (#withAge's threshold). */
	#refreshMinutes = 2;
	/** attentionOfMany's reads under way, by prSlug: concurrent asks share one. */
	readonly #agentReads = new Map<string, Promise<PrFacts | null>>();
	/**
	 * attentionOf's and attentionSoon's reads under way, by prSlug
	 * (#readShared). A later ask joins one, so its answer can be of GitHub
	 * as of a moment before that ask: a hand-off never joins one.
	 */
	readonly #prReads = new Map<string, Promise<PrFacts>>();

	constructor(options: HomeServiceOptions) {
		this.#config = options.config;
		this.#viewers = options.viewers ?? new ViewerCache();
		this.#started = options.started ?? new StartedReviews();
		this.#compactions = options.compactions ?? new Compactions();
		this.#now = options.now ?? Date.now;
		this.#inbox = options.inbox ?? new InboxStore(this.#now);
		this.#teams = options.teams ?? new ViewerTeams({ now: this.#now });
		this.#readSlots = lanedLimiter(options.readsAtOnce ?? HOME_READS_AT_ONCE);
	}

	/**
	 * The viewer: `quick` (Home's reads) answers from the last login known
	 * while an expired one is read again in the background (CAR-462: the
	 * view waited ~1 s on it); else kept or read now (a write in their name).
	 */
	async #ensureViewer(quick = false): Promise<Person> {
		return (await this.#viewerRead(quick)).viewer;
	}

	/** #ensureViewer, and whether its login is confirmed (ViewerCache.quickRead). */
	async #viewerRead(
		quick: boolean,
	): Promise<{ viewer: Person; confirmed: boolean }> {
		const generation = this.#generation;
		const read = quick
			? await this.#viewers.quickRead()
			: { viewer: await this.#viewers.get(), confirmed: true };
		if (generation === this.#generation) this.#viewer = read.viewer;
		return read;
	}

	/**
	 * The viewer, or while their login can't be read (offline, logged out)
	 * a blank one and why: Home still answers.
	 */
	async #viewerOrBlank(
		quick: boolean,
	): Promise<{ viewer: Person; error: string | null }> {
		try {
			return { viewer: await this.#ensureViewer(quick), error: null };
		} catch (error) {
			return {
				viewer: { login: "", avatarUrl: "" },
				error: refreshReason(error),
			};
		}
	}

	/** Calls `listener` on reset(): search and people drop their caches too. */
	onReset(listener: () => void): void {
		this.#onReset.push(listener);
	}

	/**
	 * Forgets everything read or cached since the server started, as a fresh
	 * process would have nothing (the test hook's reset, testHooks.ts): the
	 * viewer, teams, every repo's facts, the started list, the inbox and
	 * refs caches, and search's and people's (onReset). A read still under
	 * way finishes into state no longer kept.
	 */
	reset(): void {
		this.#generation++;
		// Asks held on a first read's progress answer now (from state no
		// longer kept), not at that read's end.
		for (const state of this.#repos.values()) state.bump();
		this.#viewer = null;
		this.#turnViewerReading = null;
		this.#turnViewerFailedAt = Number.NEGATIVE_INFINITY;
		this.#viewers.forget();
		this.#teams.reset();
		this.#repos.clear();
		this.#agentMemo.clear();
		this.#agentReads.clear();
		this.#prReads.clear();
		this.#turns.clear();
		this.#inView = new Set();
		this.#startedList = [];
		this.#viewerError = null;
		this.lastCost = newCost();
		this.#started.reset?.();
		this.#compactions.reset();
		this.#inbox.reset();
		for (const listener of this.#onReset) listener();
	}

	/** Resolves once no compaction it started runs (the test hook's reset waits for it). */
	compactionsIdle(): Promise<void> {
		return this.#compactions.idle();
	}

	/** How many repo reads run and wait for their turn now (tests). */
	readQueue(): { running: number; waiting: number } {
		return this.#readSlots.stats();
	}

	/** The repos it keeps facts for (the test hook's state). */
	cachedRepos(): string[] {
		return [...this.#repos.keys()];
	}

	/**
	 * The test hook's home-age: repo `name`'s facts as if read `ms` earlier
	 * (only PRs `numbers`, if given), and its last read too, so its next
	 * ask reads it (e2e of old rows, CAR-415). Answers how many it aged;
	 * a repo it doesn't hold: 0.
	 */
	ageForTest(name: string, ms: number, numbers?: readonly number[]): number {
		const state = this.#repos.get(name.toLowerCase());
		if (!state) return 0;
		state.checkedAt -= ms;
		if (state.listedAt !== undefined) state.listedAt -= ms;
		let aged = 0;
		for (const [number, k] of state.facts) {
			if (numbers && !numbers.includes(number)) continue;
			state.facts.set(number, { ...k, readAt: k.readAt - ms });
			aged++;
		}
		return aged;
	}

	/** Calls `listener` as each repo read begins (search warms its repo list). */
	onRefresh(listener: () => void): void {
		this.#onRefresh.push(listener);
	}

	/**
	 * The viewer's teams: a kept list at once (read again in the background
	 * once old), only a first read waited for. Why they can't be read, when
	 * no list is kept.
	 */
	async #ensureTeams(login: string): Promise<string | null> {
		try {
			await this.#teams.get(login);
			return null;
		} catch (error) {
			return `teams: ${refreshReason(error)}`;
		}
	}

	/**
	 * The viewer's orgs (the waiting-on suggestions read their members),
	 * from the same kept read as their teams: one org query, not two. It
	 * needs the viewer's login, as Home does.
	 */
	async viewerOrgs(): Promise<string[]> {
		// Kept per login: read for a confirmed one only.
		const viewer = await this.#ensureViewer();
		return (await this.#teams.get(viewer.login)).orgs;
	}

	#state(name: string): RepoState {
		let state = this.#repos.get(name);
		if (!state) {
			state = {
				facts: new Map(),
				listedAt: undefined,
				checkedAt: Number.NEGATIVE_INFINITY,
				error: null,
				failures: 0,
				started: [],
				reading: null,
				promote: null,
				progress: 0,
				...progressGate(),
			};
			this.#repos.set(name, state);
		}
		return state;
	}

	/**
	 * A repo's rows: read from GitHub first when its facts are older than
	 * the cache period (or `fresh`), joining a read in flight; from the
	 * cache otherwise. Any repo, in the view or not: the view settings read
	 * a repo as it is picked, so saving it finds the answer here (it stays
	 * out of knownPrs until saved, and goes KEEP_MS after a save leaves it
	 * out, or on any ask once read over KEEP_MS ago). GitHub's failures are
	 * the answer's `error`, never a throw.
	 *
	 * A repo never read in full answers as its first read goes (owner,
	 * 2026-11-24: "as soon as anything is loaded we show it"): at its next
	 * batch of facts after the `seen` one (RepoHome.progress; none: the
	 * first), or its end, or PROGRESS_WAIT_MS on, `complete` false until
	 * the read ends. An ask that says it holds a whole list (`whole`: the
	 * page already shows every row, from before a restart or an eviction)
	 * of a repo never read in full answers once the read is done: it never
	 * trades them for a partial one.
	 *
	 * A repo read before answers its saved rows at once while its read goes
	 * on in the background (CAR-415: a refresh that re-read every PR held
	 * Home's rows for 14 s), `refreshing` true; an ask with `wait` answers
	 * once that read is done (or PROGRESS_WAIT_MS on, the page then asks
	 * again), `fresh` (Refresh, Retry) once its own read is.
	 */
	async repo(
		owner: string,
		repo: string,
		opts: {
			fresh?: boolean;
			seen?: number;
			whole?: boolean;
			wait?: boolean;
		} = {},
	): Promise<RepoHome> {
		const name = `${owner}/${repo}`.toLowerCase();
		const { config } = await this.#config.read();
		this.#noteTtl(config);
		const repos = viewReposOf(config);
		this.#inView = new Set(repos);
		// Picks never saved don't stay for the process's life.
		this.#evict(repos, name);
		const state = this.#state(name);
		// Doubled per failure in a row: a repo backing off is read no more
		// often for a focus or another device asking.
		const period = Math.max(
			FRESH_MS,
			Math.min(
				MAX_BACKOFF_MS,
				config.refresh.minutes * 60_000 * 2 ** Math.min(state.failures, 10),
			),
		);
		if (
			state.reading ||
			opts.fresh ||
			this.#now() - state.checkedAt >= period
		) {
			const readBefore = state.listedAt !== undefined;
			// Shared: every ask waiting on it shows its step (activity.ts).
			// Only gh runs in it (no git, so no git slot to yield: CAR-368's
			// inBackground would do nothing), and a Refresh may join it.
			state.reading ??= shared(() => {
				// A gate the last read's end left open: this read's asks wait
				// anew, a read waiting for its turn too.
				Object.assign(state, progressGate());
				const generation = this.#generation;
				// One whose turn comes after a reset() reads nothing.
				const task = async () => {
					if (generation === this.#generation) await this.#read(name, state);
				};
				// A Refresh or Retry the reviewer asked for goes before the
				// timed reads waiting, still within the limit.
				const turn = this.#readSlots.run(task, opts.fresh === true);
				state.promote = turn.promote;
				return turn.done.finally(() => {
					state.reading = null;
					state.promote = null;
					state.bump();
				});
			});
			// A Refresh or Retry joining a timed read still waiting for its
			// turn: that read goes to the front.
			if (opts.fresh) state.promote?.();
			const reading = state.reading;
			if (readBefore ? opts.fresh : opts.whole) await join(reading);
			// Read before: a `wait` ask answers as the read ends. Never read in
			// full and seen as much or more (a page from before a restart,
			// whose read was further along): wait for the next batch too,
			// never an answer with fewer rows at once.
			else if (readBefore ? opts.wait : state.progress <= (opts.seen ?? 0)) {
				await waitOn(progressWait([reading, state.progressed]), () =>
					workOf(reading),
				);
			}
		} else if (opts.wait) {
			const settling = this.#settle(state);
			if (settling !== null) await progressWait([settling]);
		}
		return this.#repoView(name, state);
	}

	async #read(name: string, state: RepoState): Promise<void> {
		const begun = this.#now();
		const generation = this.#generation;
		const seq = this.#seq;
		for (const listener of this.#onRefresh) listener();
		const [owner = "", repo = ""] = name.split("/");
		const cost = newCost();
		// Never read in full: its facts show as they land. A repo read
		// before keeps its last facts whole until the read is done.
		const progressive = state.listedAt === undefined;
		const known = state.facts;
		// This read's progress only, and only while it runs: a batch landing
		// after it ended (failed) never shows.
		let live = true;
		try {
			const { viewer, confirmed } = await this.#viewerRead(true);
			// Alongside the PR list (a kept list answers at once; only a
			// first read takes a round trip): the teams are needed only to
			// fold the rows, so a batch shows once they are in. Kept per
			// login, they are read for a confirmed one only: the last one
			// known waits for its read again (a switched account's orgs
			// never go into the old login's list).
			const teamsRead = confirmed
				? this.#ensureTeams(viewer.login)
				: this.#ensureViewer().then(
						(current) => this.#ensureTeams(current.login),
						(error: unknown) => `teams: ${refreshReason(error)}`,
					);
			const teamsIn = teamsRead.then(() => {});
			const missing: number[] = [];
			const prs = await fetchRepoPrs(owner, repo, begun - RECENTLY_CLOSED_MS, {
				known,
				listedSince: state.listedAt,
				now: begun,
				cost,
				missing,
				...(progressive && {
					onProgress: (so: PrFacts[]) => {
						if (!live || generation !== this.#generation) return;
						state.facts = this.#keepNewer(
							this.#known(so, known, begun, seq),
							state.facts,
							begun,
						);
						void teamsIn.then(() => {
							if (!live || generation !== this.#generation) return;
							state.progress++;
							const { bump } = state;
							Object.assign(state, progressGate());
							bump();
						});
					},
				}),
			});
			const teamsError = await teamsRead;
			state.facts = this.#keepNewer(
				this.#known(prs, known, begun, seq),
				state.facts,
				begun,
			);
			state.listedAt = begun;
			state.failures = 0;
			const errors = [
				...(teamsError ? [teamsError] : []),
				...(missing.length > 0
					? [
							`${missing.map((n) => `${name}#${n}`).join(", ")}: not read from GitHub`,
						]
					: []),
			];
			state.error = errors.length > 0 ? errors.join("; ") : null;
		} catch (error) {
			state.failures++;
			state.error = refreshReason(error);
		} finally {
			live = false;
			// The period counts from the read's end: a read slower than it
			// isn't followed at once by another, and its failure is answered.
			state.checkedAt = this.#now();
			if (generation === this.#generation) this.lastCost = cost;
		}
	}

	/**
	 * `next`, but for PRs read on their own (#readPr: a hand-off's refresh)
	 * after the repo read began: those facts are fresher than the read's,
	 * and stay (else a hand-off's set would go back to before it).
	 */
	#keepNewer(
		next: Map<number, Held>,
		live: ReadonlyMap<number, Held>,
		begun: number,
	): Map<number, Held> {
		// Strictly later: one read in the very millisecond the repo read began
		// (only a test's fixed clock makes that likely) is left to the read.
		for (const [number, k] of live) {
			if (k.readAt > begun) next.set(number, k);
		}
		return next;
	}

	/** `prs` by number; kept facts (from `before`) keep the time they were read. */
	#known(
		prs: readonly PrFacts[],
		before: ReadonlyMap<number, Held>,
		readAt: number,
		seq: number,
	): Map<number, Held> {
		const facts = new Map<number, Held>();
		for (const pr of prs) {
			const k = before.get(pr.number);
			facts.set(
				pr.number,
				k && k.facts === pr ? k : { facts: pr, readAt, seq },
			);
		}
		return facts;
	}

	/**
	 * A repo's answer as of now, from its facts, the inbox ref and the
	 * clock. Its started reviews are listed again on every answer (one
	 * for-each-ref, coverage kept by the refs' tips): coverage is never
	 * staler than the progress refs, and a review started since the last
	 * read shows at once. Coverage is asked only for the PRs it has facts
	 * of (its rows), never for a review of a PR long merged (CAR-324).
	 */
	async #repoView(name: string, state: RepoState): Promise<RepoHome> {
		const now = this.#now();
		const viewer = this.#viewer ?? { login: "", avatarUrl: "" };
		const slug = slugify(viewer.login);
		if (viewer.login) {
			try {
				state.started = (
					await this.#started.list(
						slug,
						new Set(
							[...state.facts.values()].map(({ facts: f }) =>
								prKey(f.owner, f.repo, f.number),
							),
						),
						name,
					)
				).filter((s) => `${s.owner}/${s.repo}`.toLowerCase() === name);
			} catch {
				// Keep the last list.
			}
		}
		const [owner = "", repo = ""] = name.split("/");
		const inbox: Map<number, Annotations> = slug
			? await this.#inbox.read(slug, owner, repo).catch(() => new Map())
			: new Map();
		const rows: HomeRow[] = [];
		for (const { facts } of state.facts.values()) {
			const started = state.started.filter((s) => s.number === facts.number);
			if (facts.state !== "OPEN") this.#compact(started, slug);
			const row = this.#row(
				facts,
				viewer,
				started,
				inbox.get(facts.number) ?? {},
				now,
			);
			if (row) rows.push(this.#withAge(row, state, now));
		}
		const refreshedAt = state.listedAt;
		const landing = state.reading !== null && state.listedAt === undefined;
		return {
			repo: name,
			rows,
			refreshedAt:
				refreshedAt === undefined ? null : new Date(refreshedAt).toISOString(),
			// A first read landing again (a retry): the last one's failure is
			// not its answer; the spinner shows, not the alert.
			error: landing ? null : state.error,
			failures: state.failures,
			// Never read in full and a read out: more rows are coming.
			complete: !landing,
			// Read before and a read out: these rows are whole, newer ones coming.
			// Or a row's turn after a verdict is (#settle).
			refreshing: this.#refreshing(state) || this.#settle(state) !== null,
			progress: state.progress,
			viewer: viewer.login,
		};
	}

	/**
	 * A merged or closed PR's started reviews (GitHub's state, principle 7)
	 * get their refs compacted, in the background (docs/review-data-storage.md,
	 * "Compaction"). Never one as of a cutoff: its PR was open then.
	 */
	#compact(started: readonly StartedReview[], slug: string): void {
		for (const s of started) {
			if (s.asOf !== null || !slug) continue;
			try {
				this.#compactions.schedule(clonePath(s.owner, s.repo), s.id, slug);
			} catch {
				// Not a clone crb could have made: nothing to compact.
			}
		}
	}

	/**
	 * Home's view: the viewer, the repos, the config's problems and the
	 * started reviews' repos. No repo is read here (each has its own
	 * request), only the viewer's login the first time.
	 */
	async view(): Promise<HomeView> {
		const generation = this.#generation;
		// The last login known will do (CAR-462): nothing here writes.
		const { viewer, error } = await this.#viewerOrBlank(true);
		if (generation === this.#generation) this.#viewerError = error;
		if (viewer.login) {
			try {
				const list = await this.#started.list(slugify(viewer.login), new Set());
				if (generation === this.#generation) this.#startedList = list;
			} catch {
				// Keep the last list.
			}
		}
		return this.#homeView(viewer, error);
	}

	async #homeView(viewer: Person, viewerError: string | null) {
		const { config, problems } = await this.#config.read();
		this.#noteTtl(config);
		const repos = viewReposOf(config);
		this.#inView = new Set(repos);
		return {
			viewer,
			view: { name: config.views[0]?.name ?? DEFAULT_VIEW, repos },
			configProblems: [...new Set(problems)],
			viewerError,
			refreshMinutes: Math.max(1, config.refresh.minutes),
			startedRepos: [
				...new Set(
					[...this.#startedList]
						.sort(
							(a, b) => Date.parse(b.lastActedAt) - Date.parse(a.lastActedAt),
						)
						.map((s) => `${s.owner}/${s.repo}`.toLowerCase()),
				),
			],
		} satisfies HomeView;
	}

	/**
	 * A read of a repo read before is out (RepoHome.refreshing): its rows
	 * are whole, newer ones coming. A first read landing isn't one.
	 */
	#refreshing(state: RepoState): boolean {
		return state.reading !== null && state.listedAt !== undefined;
	}

	/**
	 * `row` with `stale` when its details are old (detailsStale, or from
	 * before a verdict that moved its turn, #behind): "refreshing"
	 * while its repo is (#refreshing: the page greys it) or its new turn is
	 * being read (#settle), else "unrefreshed" (the read that would have
	 * refreshed it failed, or, rarely, missed it).
	 */
	#withAge(row: HomeRow, state: RepoState, now: number): HomeRow {
		const k = state.facts.get(row.number);
		if (!k) return row;
		const settling = this.#settling(state, k);
		if (
			!settling &&
			!this.#behind(k) &&
			!detailsStale(k.readAt, now, this.#refreshMinutes)
		)
			return row;
		// A first read landing (a retry): its chip spins, nothing to mark.
		if (state.reading !== null && state.listedAt === undefined) return row;
		return {
			...row,
			stale: settling || this.#refreshing(state) ? "refreshing" : "unrefreshed",
		};
	}

	/**
	 * Whether `k`, a row of `state`, is from before a verdict and Home still
	 * expects the new turn: not once reading it failed, until a repo read
	 * (Home's own pace, with its backoff) ended since.
	 */
	#settling(state: RepoState, k: Held): boolean {
		if (state.listedAt === undefined || !this.#behind(k)) return false;
		const failedAt = this.#turns.get(prSlug(k.facts))?.failedAt;
		return failedAt === undefined || failedAt < state.checkedAt;
	}

	/**
	 * Reads the new turn of `state`'s rows from before a verdict, with the
	 * review page's own read (#readShared), so Home and the header agree.
	 * Resolves once those are in or failed; null when no row needs it.
	 */
	#settle(state: RepoState): Promise<void> | null {
		const rows = [...state.facts.values()].filter((k) =>
			this.#settling(state, k),
		);
		if (rows.length === 0) return null;
		const reads = rows.map(({ facts: f }) =>
			this.#readShared(f.owner, f.repo, f.number),
		);
		return Promise.allSettled(reads).then(() => {});
	}

	/** The row Home shows for `pr`, in its section; null when it shows none. */
	#row(
		pr: PrFacts,
		viewer: Person,
		started: readonly StartedReview[],
		annotations: Annotations,
		now: number,
	): HomeRow | null {
		const role = sectionOf(
			pr,
			viewer.login,
			this.#teams.teams(viewer.login),
			started,
			now,
		);
		if (!role) return null;
		const attention = foldAttention(pr);
		// Your turn: an open PR whose set holds the viewer, whatever their
		// role. A team holding it never puts it there (spec, "Teams").
		const section =
			pr.state === "OPEN" &&
			viewer.login !== "" &&
			attention.holders.some((h) => !h.team && sameLogin(h.login, viewer.login))
				? "turn"
				: role;
		const hidden = hiddenReason(annotations, pr, now);
		const reviewers = [
			...pr.requested.users,
			...pr.requested.teams,
			...pr.reviewers,
		].filter(
			(l, i, all) =>
				!sameLogin(l, pr.author.login) &&
				all.findIndex((m) => sameLogin(m, l)) === i,
		);
		reviewers.sort(
			(a, b) =>
				Number(sameLogin(b, viewer.login)) - Number(sameLogin(a, viewer.login)),
		);
		const people: Record<string, Person> = {};
		const logins = [
			...attention.holders.map((h) => h.login),
			...attention.reviewers.map((r) => r.login),
			...reviewers,
		];
		for (const login of logins) {
			const p = sameLogin(login, viewer.login)
				? viewer
				: pr.people[login.toLowerCase()];
			people[login] = p ?? { login, avatarUrl: "" };
		}
		const reviews = started
			.filter((s) => s.asOf === null)
			.sort((a, b) => Date.parse(b.lastActedAt) - Date.parse(a.lastActedAt))
			.map((s) => ({
				id: s.id,
				label: s.pinnedHead ? s.pinnedHead.slice(0, 7) : "head",
				pinnedHead: s.pinnedHead,
				// Not counted (or not asked: listed before the repo joined
				// the view) shows as such, never as 0 / 0; the next read
				// tries again (CAR-336).
				coverage: s.coverage ?? null,
				lastActedAt: s.lastActedAt,
				headMoved: pr.headOid !== "" && s.head !== pr.headOid,
			}));
		return {
			owner: pr.owner,
			repo: pr.repo,
			number: pr.number,
			section,
			title: pr.title,
			url: pr.url,
			author: pr.author,
			draft: pr.draft,
			state: pr.state,
			closedAt: pr.closedAt,
			updatedAt: pr.updatedAt,
			createdAt: pr.createdAt,
			checks: pr.checks,
			decision: pr.decision,
			unresolvedThreads: pr.unresolvedThreads,
			attention,
			reviewers,
			people,
			annotations,
			hidden,
			woke: wokeOf(annotations, pr, now),
			reviews,
		};
	}

	/**
	 * One PR's attention set (a hand-off's answer, the MCP `review` tool, the
	 * review page waiting for a refresh): from Home's facts read within
	 * DETAILS_MAX_AGE_MS, else read from GitHub. Never from the agent memo:
	 * the agent tools ask this for GitHub's set as of now. The read joins
	 * one of the PR already under way (#readShared), which may have begun
	 * before the ask; `own` (a hand-off, after its write) reads anew. What
	 * it reads is cached: into Home's facts when Home has read the repo in
	 * full, else into the memo (for attentionSoon, knownAttention and the
	 * agent tools' attentionOfMany). Facts from before a verdict (#behind)
	 * are never the answer: it waits for GitHub's after it (#readTurn), but
	 * for `own`, whose one read is the latest hand-off's word. Throws when
	 * GitHub can't be read or doesn't know the PR.
	 */
	async attentionOf(
		owner: string,
		repo: string,
		number: number,
		opts: { own?: boolean } = {},
	): Promise<PrAttention> {
		const known = this.#repos
			.get(`${owner}/${repo}`.toLowerCase())
			?.facts.get(number);
		if (
			known &&
			this.#now() - known.readAt < DETAILS_MAX_AGE_MS &&
			!this.#behind(known)
		) {
			return foldAttention(known.facts);
		}
		const facts = opts.own
			? (await this.#readPr(owner, repo, number)).facts
			: await this.#readShared(owner, repo, number);
		return foldAttention(facts);
	}

	/**
	 * The review page's attention set (CAR-463). Cached facts within their
	 * age (knownAttention: Home's within DETAILS_MAX_AGE_MS, the memo's
	 * within its lifetime) answer as they are. Older ones (Home's, or the
	 * memo's), and ones from before a verdict (#behind), answer at once,
	 * marked `refreshing`, while the PR is read behind (attentionOf then
	 * waits for that read). Nothing held: waits for the read, as
	 * attentionOf.
	 */
	async attentionSoon(
		owner: string,
		repo: string,
		number: number,
	): Promise<PrAttention> {
		const known = this.#knownFacts(owner, repo, number);
		if (known && !this.#behind(known)) return foldAttention(known.facts);
		const old =
			this.#repos.get(`${owner}/${repo}`.toLowerCase())?.facts.get(number) ??
			this.#agentMemo.get(prSlug({ owner, repo, number }));
		if (!old) return this.attentionOf(owner, repo, number);
		// Its failure shows on the ask that waits for it (attentionOf).
		this.#readShared(owner, repo, number).catch(() => {});
		return { ...foldAttention(old.facts), refreshing: true };
	}

	/**
	 * A verdict just moved the PR's turn on GitHub (CAR-644): facts read
	 * before now, by a read still under way too, are never answered as
	 * current again (#behind). `review`: the verdict; without it (its
	 * hand-off's writes, a dismissal) the last one's stays. Reads nothing:
	 * the next ask does.
	 */
	turnMoved(
		owner: string,
		repo: string,
		number: number,
		review?: TurnReview,
	): void {
		const slug = prSlug({ owner, repo, number });
		const known = review
			? { ...review, until: this.#now() + TURN_SETTLE_MS }
			: this.#turns.get(slug)?.review;
		this.#turns.set(slug, {
			seq: ++this.#seq,
			...(known ? { review: known } : {}),
		});
	}

	/**
	 * Whether `k` is from before the last write that moved its PR's turn: by
	 * when its read began, or, read within TURN_SETTLE_MS of a verdict, by
	 * GitHub not showing it yet.
	 */
	readonly #behind = (k: Held): boolean => {
		const turn = this.#turns.get(prSlug(k.facts));
		if (!turn) return false;
		if (k.seq < turn.seq) return true;
		return (
			turn.review !== undefined &&
			k.readAt < turn.review.until &&
			!showsReview(k.facts, turn.review)
		);
	};

	/**
	 * #readPr until its facts aren't #behind, turnWaits.ms apart. Once one
	 * read worked, a failed one is tried again while the verdict may still
	 * be settling; never past GitHub's rate limit.
	 */
	async #readTurn(
		owner: string,
		repo: string,
		number: number,
	): Promise<PrFacts> {
		const generation = this.#generation;
		const slug = prSlug({ owner, repo, number });
		for (let worked = false; ; ) {
			try {
				const k = await this.#readPr(owner, repo, number);
				if (generation !== this.#generation || !this.#behind(k)) return k.facts;
				worked = true;
				// Begun before the write: read again at once.
				if (k.seq < (this.#turns.get(slug)?.seq ?? 0)) continue;
			} catch (error) {
				const turn = this.#turns.get(slug);
				const until = turn?.review?.until ?? 0;
				if (
					!worked ||
					this.#now() >= until ||
					RATE_LIMITED.test(String(error))
				) {
					if (turn) turn.failedAt = this.#now();
					throw error;
				}
			}
			await turnWaits.sleep(turnWaits.ms);
			if (this.#closed || generation !== this.#generation) {
				throw new GhError("carbonless stopped before GitHub had the new turn");
			}
		}
	}

	/** The server closed: a read waiting for a verdict to show reads no more. */
	close(): void {
		this.#closed = true;
	}

	/** #readTurn, shared by concurrent asks for the PR (refreshPr never shares one). */
	#readShared(owner: string, repo: string, number: number): Promise<PrFacts> {
		const slug = prSlug({ owner, repo, number });
		const under = this.#prReads.get(slug);
		if (under !== undefined) return under;
		const read = this.#readTurn(owner, repo, number).finally(() => {
			if (this.#prReads.get(slug) === read) this.#prReads.delete(slug);
		});
		this.#prReads.set(slug, read);
		return read;
	}

	/**
	 * One PR's attention set from cached facts, else null: Home's, read
	 * within DETAILS_MAX_AGE_MS (what attentionOf answers without reading);
	 * else the agent memo's (where attentionOf's reads of a PR Home doesn't
	 * hold go), within the memo's lifetime (the refresh period as of the
	 * last config read, at least FRESH_MS). Never reads GitHub
	 * (keepAfterComment's check after a reply). Right after a verdict it is
	 * still the set from before it (#behind isn't asked), so a reviewer who
	 * kept their turn keeps it over a reply sent at once.
	 */
	knownAttention(
		owner: string,
		repo: string,
		number: number,
	): PrAttention | null {
		const known = this.#knownFacts(owner, repo, number);
		return known ? foldAttention(known.facts) : null;
	}

	/** knownAttention's facts. */
	#knownFacts(owner: string, repo: string, number: number): Held | null {
		const now = this.#now();
		const known = this.#repos
			.get(`${owner}/${repo}`.toLowerCase())
			?.facts.get(number);
		if (known && now - known.readAt < DETAILS_MAX_AGE_MS) return known;
		const memo = this.#agentMemo.get(prSlug({ owner, repo, number }));
		return memo && now - memo.readAt < this.#memoTtl ? memo : null;
	}

	/**
	 * Many PRs' attention sets (the MCP `reviews` tool), by prSlug: from
	 * Home's facts read within DETAILS_MAX_AGE_MS, else the agent memo's
	 * (kept for Home's refresh period, refresh.minutes),
	 * the rest read in one fetchPrDetails call (DETAILS_BATCH a query).
	 * What it reads refreshes Home's facts of a PR Home already holds (when
	 * older than this read); any other PR's facts go only into the agent
	 * memo, which Home's rows, search, coverage and compaction never read.
	 * Concurrent asks for a PR share one read. A malformed id, a PR GitHub
	 * doesn't know, or a read that fails gives its entries an error, never
	 * an empty set.
	 */
	async attentionOfMany(
		ids: readonly PrId[],
	): Promise<Map<string, PrAttention | { error: string }>> {
		const out = new Map<string, PrAttention | { error: string }>();
		const waits = new Map<string, Promise<PrFacts | null>>();
		const stale = new Map<string, PrId>();
		// The memo lives for Home's refresh period: a set changed on GitHub
		// looks no staler to an agent than Home's rows do.
		const config = await this.#config
			.read()
			.then((r) => r.config)
			.catch(() => null);
		const ttl = config ? this.#noteTtl(config) : FRESH_MS;
		const now = this.#now();
		for (const [slug, m] of this.#agentMemo) {
			if (now - m.readAt >= ttl) this.#agentMemo.delete(slug);
		}
		for (const id of ids) {
			const slug = prSlug(id);
			if (out.has(slug) || waits.has(slug) || stale.has(slug)) continue;
			if (!validPrId(id)) {
				out.set(slug, {
					error: `Not a PR: ${id.owner}/${id.repo}#${id.number}`,
				});
				continue;
			}
			const known = this.#repos
				.get(`${id.owner}/${id.repo}`.toLowerCase())
				?.facts.get(id.number);
			const memo = this.#agentMemo.get(slug);
			const flight = this.#agentReads.get(slug);
			if (
				known &&
				now - known.readAt < DETAILS_MAX_AGE_MS &&
				!this.#behind(known)
			) {
				out.set(slug, foldAttention(known.facts));
			} else if (memo && !this.#behind(memo)) {
				out.set(slug, foldAttention(memo.facts));
			} else if (flight !== undefined) {
				waits.set(slug, flight);
			} else stale.set(slug, id);
		}
		if (stale.size > 0) {
			const generation = this.#generation;
			const readAt = this.#now();
			const seq = this.#seq;
			const read = fetchPrDetails([...stale.values()]).then(
				(list) => new Map(list.map((f) => [prSlug(f), f])),
			);
			for (const [slug, id] of stale) {
				const one = read.then((bySlug) => {
					const facts = bySlug.get(slug) ?? null;
					if (facts && generation === this.#generation) {
						const k = { facts, readAt, seq };
						this.#keepAgentRead(id, slug, k);
						// A verdict came in between: the turn after it.
						if (this.#behind(k)) {
							return this.#readShared(id.owner, id.repo, id.number);
						}
					}
					return facts;
				});
				const flight = one.finally(() => {
					if (this.#agentReads.get(slug) === flight) {
						this.#agentReads.delete(slug);
					}
				});
				// Its failure is answered through `waits`, never unhandled.
				flight.catch(() => {});
				this.#agentReads.set(slug, flight);
				waits.set(slug, flight);
			}
		}
		await Promise.all(
			[...waits].map(async ([slug, wait]) => {
				try {
					const facts = await wait;
					out.set(
						slug,
						facts
							? foldAttention(facts)
							: { error: `${slug}: not found on GitHub` },
					);
				} catch (error) {
					out.set(slug, { error: refreshReason(error) });
				}
			}),
		);
		return out;
	}

	/**
	 * A PR read for the agent tools: a refresh of Home's facts when Home
	 * holds the PR and its facts are older than this read; else the memo.
	 */
	#keepAgentRead(id: PrId, slug: string, k: Held) {
		const state = this.#repos.get(`${id.owner}/${id.repo}`.toLowerCase());
		const held = state?.facts.get(id.number);
		if (state && held) {
			if (held.readAt < k.readAt) state.facts.set(id.number, k);
			return;
		}
		this.#agentMemo.set(slug, k);
	}

	/** Reads one PR's facts again now (after a hand-off), into the cache. */
	async refreshPr(owner: string, repo: string, number: number): Promise<void> {
		await this.#readPr(owner, repo, number);
	}

	async #readPr(owner: string, repo: string, number: number): Promise<Held> {
		const generation = this.#generation;
		const readAt = this.#now();
		const seq = this.#seq;
		const [facts] = await fetchPrDetails([{ owner, repo, number }]);
		if (!facts) {
			throw new GhError(`${owner}/${repo}#${number}: not found on GitHub`);
		}
		const k: Held = { facts, readAt, seq };
		// Cached only into a repo read in full before: a repo never read (or
		// still on its first read) answers without it, so its first rows are
		// never a lone PR read on its own.
		const state = this.#repos.get(`${owner}/${repo}`.toLowerCase());
		if (generation === this.#generation) {
			if (state?.listedAt !== undefined) {
				// One begun no later than this read gives way to it (a read
				// behind the review page's answer landing after a hand-off's).
				const held = state.facts.get(number);
				if (!held || held.readAt <= readAt) state.facts.set(number, k);
			} else {
				// Not Home's: the agent memo, so `reviews` agrees with it (a
				// hand-off's refreshPr, review's attentionOf).
				const slug = prSlug(facts);
				// One begun no later than this read gives way to it.
				const prev = this.#agentMemo.get(slug);
				if (!prev || prev.readAt <= readAt) this.#agentMemo.set(slug, k);
			}
		}
		return k;
	}

	/** Writes the viewer's annotation of a PR Home lists and returns its row. */
	async annotate(
		owner: string,
		repo: string,
		number: number,
		op: AnnotationOp,
	): Promise<HomeRow> {
		const name = `${owner}/${repo}`.toLowerCase();
		const state = this.#repos.get(name);
		const known = state?.facts.get(number);
		const viewer = known && (await this.#ensureViewer());
		const shown =
			state &&
			known &&
			viewer &&
			(await this.viewRepos()).includes(name) &&
			sectionOf(
				known.facts,
				viewer.login,
				this.#teams.teams(viewer.login),
				state.started,
				this.#now(),
			);
		if (!state || !known || !viewer || !shown)
			throw new NotOnHomeError(`${owner}/${repo}#${number} is not on Home`);
		if (op.op === "snooze" && !(Date.parse(op.until) > this.#now())) {
			throw new HomeRequestError("A snooze must end in the future");
		}
		const { owner: o, repo: r } = known.facts;
		const annotations = await this.#inbox.append(
			slugify(viewer.login),
			o,
			r,
			number,
			op,
		);
		const started = state.started.filter((s) => s.number === number);
		const row = this.#row(
			known.facts,
			viewer,
			started,
			annotations,
			this.#now(),
		);
		if (!row)
			throw new NotOnHomeError(`${owner}/${repo}#${number} is not on Home`);
		return this.#withAge(row, state, this.#now());
	}

	/**
	 * Sets the first view's repos (made "My PRs" if none) and answers the
	 * view at once: no GitHub call, no read (owner, 2026-11-01: "Saving
	 * saves the configured repos immediately"). A repo GitHub doesn't know
	 * says so in its own answer. Facts of repos out of the view for over
	 * KEEP_MS go.
	 */
	async setRepos(input: readonly string[]): Promise<HomeView> {
		const repos: string[] = [];
		for (const item of input) {
			const name = parseRepo(item);
			if (!name)
				throw new HomeRequestError(
					`Not a repository: ${item}. Use owner/repo or its URL`,
				);
			if (!repos.includes(name)) repos.push(name);
		}
		await this.#config.update((c) => {
			const [first, ...rest] = c.views;
			return {
				...c,
				views: [{ ...(first ?? { name: DEFAULT_VIEW }), repos }, ...rest],
			};
		});
		this.#evict(repos);
		return this.#homeView(
			this.#viewer ?? { login: "", avatarUrl: "" },
			this.#viewer ? null : this.#viewerError,
		);
	}

	/**
	 * Drops the facts of repos out of the view (`repos`) last read over
	 * KEEP_MS ago, but `asked` (the repo being asked for) and one still on
	 * a read (it keeps what that read brings).
	 */
	#evict(repos: readonly string[], asked?: string) {
		const now = this.#now();
		for (const [name, state] of this.#repos) {
			if (
				name !== asked &&
				!repos.includes(name) &&
				!state.reading &&
				now - state.checkedAt > KEEP_MS
			) {
				this.#repos.delete(name);
			}
		}
	}

	/** The first view's repos, `owner/repo` lowercased. */
	async viewRepos(): Promise<string[]> {
		const repos = viewReposOf((await this.#config.read()).config);
		this.#inView = new Set(repos);
		return repos;
	}

	/**
	 * The PRs waiting on the viewer, for the extension's badge: Home's Your
	 * turn rows that aren't snoozed, from what Home holds. Never waits on
	 * GitHub: when the data is TURN_REFRESH_MS old (or absent) it starts
	 * Home's own repo reads in the background (shared, with Home's backoff)
	 * and the next call sees them.
	 */
	async turnCounts(): Promise<TurnAnswer> {
		const { config } = await this.#config.read();
		this.#noteTtl(config);
		const repos = viewReposOf(config);
		this.#inView = new Set(repos);
		const interval = Math.max(TURN_REFRESH_MS, config.refresh.minutes * 60_000);
		// Never waits on gh for the login: asked in the background on every
		// call (ViewerCache keeps its answer within its TTL, so no gh call
		// until it expires or an account switch invalidates it), so a switch
		// shows without Home open. A failure is retried no sooner than the
		// refresh interval.
		if (
			!this.#turnViewerReading &&
			this.#now() - this.#turnViewerFailedAt >= interval
		) {
			const generation = this.#generation;
			this.#turnViewerReading = this.#ensureViewer()
				.then(() => {
					if (generation === this.#generation) {
						this.#turnViewerFailedAt = Number.NEGATIVE_INFINITY;
					}
				})
				.catch(() => {
					if (generation === this.#generation) {
						this.#turnViewerFailedAt = this.#now();
					}
				})
				.finally(() => {
					this.#turnViewerReading = null;
				});
		}
		const viewer = this.#viewer;
		const unreadable = this.#turnViewerFailedAt !== Number.NEGATIVE_INFINITY;
		if (!viewer || unreadable) {
			return {
				mine: 0,
				others: 0,
				pending: !unreadable,
				asOf: null,
				failed: 0,
				gh: unreadable ? "unreadable" : "ok",
			};
		}
		let mine = 0;
		let others = 0;
		let failed = 0;
		let pending = false;
		let oldest: number | undefined;
		for (const name of repos) {
			const state = this.#state(name);
			if (state.listedAt === undefined) {
				if (state.error !== null && state.reading === null) failed++;
				else pending = true;
				continue;
			}
			oldest = Math.min(oldest ?? state.listedAt, state.listedAt);
			for (const row of (await this.#repoView(name, state)).rows) {
				if (row.section !== "turn" || row.hidden !== null) continue;
				if (sameLogin(row.author.login, viewer.login)) mine++;
				else others++;
			}
		}
		for (const name of repos) {
			const state = this.#state(name);
			if (state.reading || this.#now() - state.checkedAt < interval) continue;
			const [owner = "", repo = ""] = name.split("/");
			void this.repo(owner, repo).catch(() => {});
		}
		return {
			mine,
			others,
			pending,
			asOf: oldest === undefined ? null : new Date(oldest).toISOString(),
			failed,
			gh: "ok",
		};
	}

	/**
	 * Test hook only (testHooks): makes every repo's data `ms` older, so the
	 * next turnCounts starts a refresh without waiting.
	 */
	ageForTests(ms: number): void {
		for (const state of this.#repos.values()) {
			state.checkedAt -= ms;
			if (state.listedAt !== undefined) state.listedAt -= ms;
		}
	}

	/**
	 * The viewer's current login, "" while it can't be read: kept within its
	 * TTL, else read now. A gate on a write in their name (a hand-off) asks
	 * this, never the last one known (CAR-462).
	 */
	async viewerLogin(): Promise<string> {
		return (await this.#viewerOrBlank(false)).viewer.login;
	}

	/**
	 * The viewer's login for reads (search's people, the agent's reviews):
	 * the last one known at once while it is read again (ViewerCache.quick).
	 */
	async viewerLoginForRead(): Promise<string> {
		return (await this.#viewerOrBlank(true)).viewer.login;
	}

	/** The viewer's login if already read, else null (never reads GitHub). */
	knownViewer(): string | null {
		return this.#viewer?.login || null;
	}

	/** Home's cached facts of one PR, in the view or not; never reads GitHub. */
	cachedPr(owner: string, repo: string, number: number): PrFacts | undefined {
		return this.#repos.get(`${owner}/${repo}`.toLowerCase())?.facts.get(number)
			?.facts;
	}

	/** Every PR Home knows of the view's repos, for search. */
	knownPrs(): PrFacts[] {
		return [...this.#repos]
			.filter(([name]) => this.#inView.has(name))
			.flatMap(([, state]) => [...state.facts.values()].map((k) => k.facts));
	}

	/** The viewer's started reviews as of the last view. */
	startedReviews(): readonly StartedReview[] {
		return this.#startedList;
	}

	/**
	 * The scan of started reviews Home reads with, for another reader of
	 * them (the MCP `reviews` tool) to share its memos and coverage cache.
	 */
	startedSource(): StartedSource {
		return this.#started;
	}

	/**
	 * The hidden reason of each PR (by prSlug), for search's "snoozed" tag:
	 * one inbox read per repo, whatever the PR count.
	 */
	async hiddenOfMany(
		prs: readonly PrFacts[],
	): Promise<Map<string, HomeRow["hidden"]>> {
		const out = new Map<string, HomeRow["hidden"]>();
		const { viewer } = await this.#viewerOrBlank(true);
		if (!viewer.login) return out;
		const slug = slugify(viewer.login);
		const byRepo = new Map<string, PrFacts[]>();
		for (const pr of prs) {
			const key = `${pr.owner}/${pr.repo}`.toLowerCase();
			byRepo.set(key, [...(byRepo.get(key) ?? []), pr]);
		}
		const now = this.#now();
		await Promise.all(
			[...byRepo.values()].map(async (list) => {
				const [first] = list as [PrFacts];
				const inbox = await this.#inbox
					.read(slug, first.owner, first.repo)
					.catch(() => new Map<number, Annotations>());
				for (const pr of list) {
					out.set(
						prSlug(pr),
						hiddenReason(inbox.get(pr.number) ?? {}, pr, now),
					);
				}
			}),
		);
		return out;
	}
}

/**
 * Whether `facts` show `review` as GitHub leaves it: the review listed,
 * and its reviewer's own request dropped (one listed with no event since
 * the review is about to go), or, when they keep their turn, them holding
 * it still or again.
 */
function showsReview(facts: PrFacts, review: TurnReview): boolean {
	if (facts.state !== "OPEN") return true;
	const theirs = (login: string) => slugify(login) === slugify(review.viewer);
	const at = Date.parse(review.at);
	const listed = facts.attentionEvents.some(
		(e) => e.type === "review" && theirs(e.by) && !(Date.parse(e.at) < at),
	);
	if (!listed) return false;
	// A draft's turn is its author's; the author's own comment moves nothing.
	if (facts.draft || theirs(facts.author.login)) return true;
	const held = foldAttention(facts).holders.find(
		(h) => !h.team && theirs(h.login),
	);
	return review.keeps ? held !== undefined : held?.kind !== "pending";
}

/** The first view's repos, lowercased (a hand edit may not be). */
const viewReposOf = (config: HomeConfig) => [
	...new Set((config.views[0]?.repos ?? []).map((r) => r.toLowerCase())),
];
