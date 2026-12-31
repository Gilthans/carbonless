import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type {
	AnnotationOp,
	HomeRow,
	HomeView,
	PeopleResult,
	RepoHome,
	SearchResult,
	TriageSlots,
} from "../../shared/home";
import { fetchJson } from "../api";

// Home's calls are never a review's: fetchJson, not api.ts's request()
// (which puts a bound review's id into the path).
const request = fetchJson;

const send = <T>(method: string, path: string, body: unknown) =>
	request<T>(path, {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

const fetchHome = () => request<HomeView>("/api/home");

/**
 * What a repo's ask says of the answer the page shows: `seen`, a first
 * read's progress already shown (the server answers at its next batch,
 * RepoHome.progress); `whole`, the page shows a whole list (the server
 * answers only with a whole one, never trading it for a partial one).
 */
export interface RepoAsk {
	seen?: number;
	whole?: boolean;
	/** The server is refreshing the whole list shown: answer once it's done. */
	wait?: boolean;
}

/** The ask for a repo whose shown answer is `shown` (none: a first ask). */
export function askOf(shown: RepoHome | undefined): RepoAsk {
	if (!shown) return {};
	if (incomplete(shown)) return { seen: shown.progress ?? 0 };
	if (refreshing(shown)) return { whole: true, wait: true };
	// Rows never read whole (a first read that failed): partial is better.
	return neverRead(shown) ? {} : { whole: true };
}

/** One view repo's rows; `fresh`: read from GitHub now (Refresh, Retry). */
const fetchRepo = (
	name: string,
	fresh = false,
	signal?: AbortSignal,
	ask: RepoAsk = {},
) => {
	const [owner = "", repo = ""] = name.split("/");
	const query = new URLSearchParams({
		...(fresh ? { fresh: "1" } : {}),
		...(ask.seen === undefined ? {} : { seen: String(ask.seen) }),
		...(ask.whole ? { whole: "1" } : {}),
		...(ask.wait ? { wait: "1" } : {}),
	}).toString();
	return request<RepoHome>(
		`/api/home/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${query ? `?${query}` : ""}`,
		signal ? { signal } : undefined,
	);
};

/**
 * One ask of a repo whose shown answer is `shown` (askOf). A whole list
 * shown stays when the answer is a failed first read's (a cold server
 * whose read failed): its rows are kept, with the failure on them.
 */
async function readRepo(
	name: string,
	fresh: boolean,
	signal: AbortSignal | undefined,
	shown: RepoHome | undefined,
): Promise<RepoHome> {
	const ask = askOf(shown);
	const answer = await fetchRepo(name, fresh, signal, ask);
	return ask.whole && shown && neverRead(answer)
		? { ...shown, error: answer.error, failures: answer.failures }
		: answer;
}

/** A repo whose first read is still landing: more rows are coming. */
export const incomplete = (data: RepoHome | undefined) =>
	data?.complete === false;

/** A repo read before whose refresh is out: its rows are whole, newer ones coming (CAR-415). */
export const refreshing = (data: RepoHome | undefined) =>
	data?.refreshing === true && !incomplete(data);

/**
 * While a repo's first read lands, it is asked again this soon: the
 * server holds each ask that sends `seen` until the next batch is in (or
 * 20 s), so this is mostly the gap between an answer and the next ask.
 */
export const PROGRESS_POLL_MS = 100;
/** A first read's ask that failed (crb restarting, unreachable): asked again this late. */
export const PROGRESS_ERROR_MS = 5_000;

/** Where a row's PR is in the API and in the cache. */
export type RowKey = Pick<HomeRow, "owner" | "repo" | "number">;

export const postAnnotation = (row: RowKey, op: AnnotationOp) =>
	send<HomeRow>(
		"POST",
		`/api/home/prs/${encodeURIComponent(row.owner)}/${encodeURIComponent(row.repo)}/${row.number}/annotations`,
		op,
	);

export const putView = (repos: string[]) =>
	send<HomeView>("PUT", "/api/home/view", { repos });

/** `only: "repos"`: the Repos group alone (the view settings' repo input). */
const fetchSearch = (q: string, signal?: AbortSignal, only?: "repos") =>
	request<SearchResult>(
		`/api/home/search?${new URLSearchParams(only ? { q, only } : { q })}`,
		{ signal },
	);

/** The view: name, repos, viewer, started repos (no rows: repoQuery's). */
export const homeQuery = queryOptions({
	queryKey: ["home", "view"],
	queryFn: fetchHome,
	// A hand edit of the config, a review started elsewhere.
	refetchInterval: 60_000,
	// Back on the page (a phone unlocked): read again once 30 s old. The
	// app's default is off; Home's data goes stale while away.
	staleTime: 30_000,
	refetchOnWindowFocus: true,
});

/** A repo out of the view keeps its rows this long: added back, they show at once. */
export const REPO_GC_MS = 2 * 3_600_000;
/** Failing reads back off, doubling, up to this. */
const MAX_BACKOFF_MS = 30 * 60_000;

export const repoKey = (name: string) =>
	["home", "repo", name.toLowerCase()] as const;

/**
 * How long until a repo is read again: refresh.minutes, doubled per
 * failed read in a row (the server counts them) up to MAX_BACKOFF_MS.
 */
export function repoInterval(minutes: number, data: RepoHome | undefined) {
	const base = Math.max(1, minutes) * 60_000;
	const failures = data?.failures ?? 0;
	return Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(failures, 10));
}

/**
 * One view repo's rows (owner, 2026-11-01: "Every repo PR list should have
 * its own tanstack query, so it is automatically cached and refreshed"):
 * read again every refresh.minutes and on focus once that old. While its
 * first read is landing, asked again at once for each next batch (owner,
 * 2026-11-24: "as soon as anything is loaded we show it").
 */
export const repoQuery = (name: string, minutes: number) =>
	queryOptions({
		queryKey: repoKey(name),
		// The signal: a cancelled ask (Refresh, Home left) isn't held on.
		queryFn: ({ client, signal }) =>
			readRepo(
				name,
				false,
				signal,
				client.getQueryData<RepoHome>(repoKey(name)),
			),
		staleTime: Math.max(1, minutes) * 60_000,
		gcTime: REPO_GC_MS,
		refetchInterval: (query) => repoRefetchInterval(minutes, query.state),
		// Back on the page once that old: read again (the app's default is off).
		refetchOnWindowFocus: true,
	});

/**
 * The view's repos as this browser last saw them (CAR-462), so the next
 * Home load asks each repo's rows at once, alongside the view, instead of
 * after its answer. A per-browser convenience only: none (blocked storage,
 * a first visit) just waits for the view, as before.
 */
export const HOME_REPOS_KEY = "crb.home.repos";
/** More than this many is no list (never a burst of asks from a bad entry). */
const REMEMBERED_MAX = 50;
const REPO_NAME = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/;
/** An `owner/repo` the server takes (gh.ts validOwnerRepo: never `.` or `..`). */
const repoName = (r: unknown): r is string =>
	typeof r === "string" &&
	REPO_NAME.test(r) &&
	!r.endsWith("/.") &&
	!r.endsWith("/..");
/**
 * At most this many early asks: over HTTP/1.1 a browser opens six
 * connections to a host, and a first read's ask is held until its first
 * batch, so one stays free for the view and the page's other calls.
 */
const EARLY_ASKS_MAX = 5;

/** Keeps the view's repos (and its refresh period) for the next load. */
export function rememberRepos(repos: readonly string[], minutes: number): void {
	try {
		localStorage.setItem(
			HOME_REPOS_KEY,
			JSON.stringify({ repos: repos.slice(0, REMEMBERED_MAX), minutes }),
		);
	} catch {
		// Blocked or full: the next load waits for the view.
	}
}

/** The repos rememberRepos kept, checked; null when none (or unreadable). */
export function rememberedRepos(): { repos: string[]; minutes: number } | null {
	let o: unknown;
	try {
		o = JSON.parse(localStorage.getItem(HOME_REPOS_KEY) ?? "null");
	} catch {
		return null;
	}
	if (typeof o !== "object" || o === null) return null;
	const { repos, minutes } = o as Record<string, unknown>;
	if (!Array.isArray(repos) || repos.length > REMEMBERED_MAX) return null;
	if (!repos.every(repoName)) {
		return null;
	}
	return {
		repos: repos as string[],
		minutes:
			typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
				? minutes
				: 2,
	};
}

/**
 * Asks the view, then the first EARLY_ASKS_MAX remembered repos' rows,
 * at once (CAR-462: the repos were asked only after the view answered, a
 * second later): the page's queries join these asks, each repo's once the
 * view lists it. Only on a load
 * with no view yet (a restored one enables the queries itself), and never
 * a repo whose query already has rows or an ask out. Returns the repos
 * asked (tests).
 */
export function askRememberedRepos(client: QueryClient): string[] {
	if (client.getQueryData(homeQuery.queryKey)) return [];
	const known = rememberedRepos();
	if (!known) return [];
	// The view first: its ask leaves before the repos', and the page's
	// query joins it.
	void client.prefetchQuery(homeQuery);
	const asked: string[] = [];
	for (const name of known.repos.slice(0, EARLY_ASKS_MAX)) {
		const state = client.getQueryState(repoKey(name));
		if (state?.data !== undefined || state?.fetchStatus === "fetching")
			continue;
		void client.prefetchQuery(repoQuery(name, known.minutes));
		asked.push(name);
	}
	return asked;
}

/**
 * When a repo's query asks again: refresh.minutes (backing off, repoInterval)
 * once its answer is whole; at once for the next batch while a first read
 * lands, or for a refresh's end while one is out (the server holds the
 * ask), but PROGRESS_ERROR_MS after a failed ask (never a tight loop
 * against a server that's down or refusing).
 */
export function repoRefetchInterval(
	minutes: number,
	state: { status: string; data: RepoHome | undefined },
): number {
	if (!incomplete(state.data) && !refreshing(state.data)) {
		return repoInterval(minutes, state.data);
	}
	return state.status === "error" ? PROGRESS_ERROR_MS : PROGRESS_POLL_MS;
}

/**
 * Reads a repo from GitHub now, into its query (Refresh, Retry): a timed
 * read already out is dropped, not joined, so the answer is fresh. A
 * whole list shown stays until a whole one comes (askOf).
 */
export const refetchRepo = async (client: QueryClient, name: string) => {
	await client.cancelQueries({ queryKey: repoKey(name) });
	const shown = client.getQueryData<RepoHome>(repoKey(name));
	return client.fetchQuery({
		queryKey: repoKey(name),
		queryFn: ({ signal }) => readRepo(name, true, signal, shown),
		staleTime: 0,
		gcTime: REPO_GC_MS,
	});
};

/**
 * Whether Home lists a repo, asked of the server: what this tab kept of the
 * view may be old, or nothing (an answer cut off as the page was left).
 */
export async function isOnHome(
	client: QueryClient,
	name: string,
): Promise<boolean> {
	const { view } = await client.fetchQuery({
		...homeQuery,
		staleTime: 0,
		// crb may be on this very machine: offline is for its answer to say.
		networkMode: "always",
	});
	return view.repos.some((r) => r.toLowerCase() === name.toLowerCase());
}

/**
 * A repo with every row the server has, for a page that isn't Home and
 * asks about one of them: from its cache, or once its first read is done.
 */
export const ensureRepo = (client: QueryClient, name: string) =>
	client.fetchQuery({
		queryKey: repoKey(name),
		queryFn: ({ signal }) => fetchRepo(name, false, signal, { whole: true }),
		staleTime: 0,
		gcTime: REPO_GC_MS,
		networkMode: "always",
	});

/** A repo whose reads have all failed: its rows are unknown, not none. */
const neverRead = (data: RepoHome) =>
	data.error !== null && data.refreshedAt === null;

/** Repos picked in the view settings since their last save, per page. */
const picks = new WeakMap<QueryClient, Set<string>>();
const picksOf = (client: QueryClient) => {
	let set = picks.get(client);
	if (!set) {
		set = new Set();
		picks.set(client, set);
	}
	return set;
};

/**
 * A repo picked into the view settings' draft starts its read now, into
 * the query Home will show it from (owner, 2026-11-02: "by the time I hit
 * save it could be ready or almost ready"). Nothing shows until it's
 * saved: Home observes only the view's repos. A plain ask, so the
 * server's period and backoff hold; picked again, it asks again (the
 * server's cache answers inside its period). If its read fails and the
 * repo was saved meanwhile, that failure is never its answer: it reads
 * again, fresh, in the same fetch.
 */
export function prefetchRepo(
	client: QueryClient,
	name: string,
	minutes: number,
) {
	const key = name.toLowerCase();
	picksOf(client).add(key);
	const saved = () =>
		client.getQueryData(homeQuery.queryKey)?.view.repos.includes(key) ?? false;
	// A whole list it already holds (a repo added back) stays whole.
	const shown = client.getQueryData<RepoHome>(repoKey(key));
	void client.prefetchQuery({
		...repoQuery(name, minutes),
		staleTime: 0,
		queryFn: async ({ signal }) => {
			try {
				const answer = await readRepo(name, false, signal, shown);
				return neverRead(answer) && saved()
					? readRepo(name, true, signal, shown)
					: answer;
			} catch (error) {
				if (saved() && !signal.aborted) {
					return readRepo(name, true, signal, shown);
				}
				throw error;
			}
		},
	});
}

/** Whether `name` is picked and not yet settled by a save (tests). */
export const isPicked = (client: QueryClient, name: string) =>
	picksOf(client).has(name.toLowerCase());

/**
 * Forgets a pick (removed from the draft, the settings cancelled): a later
 * save of that repo reads it like any added repo, never trusting a pick
 * it didn't make. Its cached answer stays.
 */
export function dropPick(client: QueryClient, name: string) {
	picksOf(client).delete(name.toLowerCase());
}

/**
 * A repo a save just added: true when it was picked (prefetchRepo), and
 * then its pick's read is its answer (joined while out, used once in). A
 * pick that failed is read again now, fresh, from no data: a failed
 * prefetch never stands as the saved repo's answer, nor shows meanwhile.
 * False: never picked, the caller reads it.
 */
export function settlePick(client: QueryClient, name: string): boolean {
	const key = name.toLowerCase();
	if (!picksOf(client).delete(key)) return false;
	const state = client.getQueryState<RepoHome>(repoKey(key));
	if (!state) return false;
	if (state.fetchStatus === "fetching") return true;
	if (state.status === "error" || (state.data && neverRead(state.data))) {
		void client.resetQueries({ queryKey: repoKey(key), exact: true });
		// Synchronously out, before Home's own ask can start a plain one.
		client
			.fetchQuery({
				queryKey: repoKey(key),
				queryFn: () => fetchRepo(key, true),
				staleTime: 0,
				gcTime: REPO_GC_MS,
			})
			.catch(() => {});
	}
	return true;
}

export const triageSlotsKey = ["home", "triage"] as const;
/** While an analysis is on its way, or a row's slot isn't known, the slots are read this often. */
export const SLOTS_ACTIVE_MS = 5_000;

/** Whether an open row must have a slot: someone else's PR. */
export const hasSlot = (row: HomeRow, viewer: string): boolean =>
	row.state === "OPEN" &&
	viewer !== "" &&
	row.author.login.toLowerCase() !== viewer.toLowerCase();

/** When the slots are read again: `expected`, the rows' keys that must have one. */
export function slotsInterval(
	minutes: number,
	state: { data: TriageSlots | undefined },
	expected: readonly string[],
): number {
	const slots = state.data?.slots;
	const active =
		!slots ||
		expected.some((key) => !slots[key]) ||
		Object.values(slots).some(
			({ state: s }) => s === "queued" || s === "waiting" || s === "running",
		);
	return active ? SLOTS_ACTIVE_MS : Math.max(1, minutes) * 60_000;
}

/**
 * The rows' triage slots (CAR-604), all in one read that never leaves this
 * machine. HomePage's alone asks; each row's slot reads its part.
 */
export const triageSlotsQuery = (
	minutes: number,
	expected: readonly string[],
) =>
	queryOptions({
		queryKey: triageSlotsKey,
		queryFn: ({ signal }) =>
			request<TriageSlots>("/api/home/triage", { signal }),
		refetchInterval: ({ state }) => slotsInterval(minutes, state, expected),
		refetchOnWindowFocus: true,
	});

/** Queues an analysis of each PR; the slots after it. */
export const postAnalyze = (prs: readonly RowKey[]) =>
	send<TriageSlots>("POST", "/api/home/triage/analyze", {
		prs: prs.map(({ owner, repo, number }) => ({ owner, repo, number })),
	});

export const searchQuery = (q: string, only?: "repos") =>
	queryOptions({
		queryKey: ["home-search", q, only ?? "all"],
		queryFn: ({ signal }) => fetchSearch(q, signal, only),
		// A GitHub search still running: ask again shortly.
		refetchInterval: (query) => (query.state.data?.pending ? 700 : false),
		staleTime: 30_000,
	});

/** Who the people picker suggests for `q` (GitHub's users from 2 characters). */
export const peopleQuery = (q: string) =>
	queryOptions({
		queryKey: ["home-people", q],
		queryFn: ({ signal }) =>
			request<PeopleResult>(`/api/home/people?${new URLSearchParams({ q })}`, {
				signal,
			}),
		// The org members or GitHub's search still coming: ask again shortly.
		refetchInterval: (query) => (query.state.data?.pending ? 700 : false),
		staleTime: 30_000,
	});

const sameRow = (a: RowKey, b: RowKey) =>
	a.number === b.number &&
	a.owner.toLowerCase() === b.owner.toLowerCase() &&
	a.repo.toLowerCase() === b.repo.toLowerCase();

/** Puts a row the server answered in place of its old self, in its repo's rows. */
export function setRow(client: QueryClient, row: HomeRow) {
	client.setQueryData<RepoHome>(repoKey(`${row.owner}/${row.repo}`), (repo) =>
		repo
			? { ...repo, rows: repo.rows.map((r) => (sameRow(r, row) ? row : r)) }
			: repo,
	);
}

/** Where a PR opens: the server resolves or creates its review. */
export const prPath = (row: RowKey) =>
	`/pr/${encodeURIComponent(row.owner)}/${encodeURIComponent(row.repo)}/${row.number}`;

/** What runs as Home is left for another page (homePersist's save). */
const leaving = new Set<() => void>();

/** Runs `fn` whenever Home is left by a row or the open box; returns its removal. */
export function onLeaveHome(fn: () => void): () => void {
	leaving.add(fn);
	return () => leaving.delete(fn);
}

/** Home is about to load another page: a row's link, the open box. */
export function leaveHome(): void {
	for (const fn of leaving) fn();
}

/** Leaves Home for `path` (`/pr/...` shows the PR loading, then its review). */
export const goTo = (path: string) => {
	leaveHome();
	window.location.assign(path);
};
