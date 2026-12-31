import { useQuery } from "@tanstack/react-query";
import {
	Link,
	useNavigate,
	useParams,
	useSearch,
} from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import {
	type CloneState,
	clonePathOf,
	firstCloneMessage,
} from "../shared/firstClone";
import type { SessionInfo } from "../shared/types";
import { type OpeningSearch, patchsetAt } from "./agent/codeLinks";
import { ApiError, fetchJson } from "./api";
import { Logo } from "./brand/Brand";
import { type FilesSearch, parseFilesSearch } from "./files/landing";
import { StepText, useLoadingStep } from "./loadingStep";
import { NotFound, notFoundReason } from "./router";
import { Spinner } from "./Spinner";
import { Tooltip } from "./Tooltip";
import { ErrorWithRetry } from "./ui";

/**
 * The PR's title as Home last read it: the server's `crb-pr-title` meta on
 * a `/pr/...` page; null when it doesn't know the PR.
 */
function prTitleMeta(doc: Document = document): string | null {
	return (
		doc.querySelector('meta[name="crb-pr-title"]')?.getAttribute("content") ??
		null
	);
}

const OID = /^[0-9a-f]{40}$/;

/**
 * `/pr/...`'s search: `?head=` pins the review to a head. `?commit=` with a
 * file and lines (an agent's code link, CAR-267) is where the PR's own
 * review lands once open, on that commit: never a review pinned to it.
 */
export function parseOpeningSearch(
	search: Record<string, unknown>,
): { head?: string } & OpeningSearch {
	if (typeof search.head === "string") return { head: search.head };
	const { commit, path, line, end, side, base } = parseFilesSearch(search);
	if (!commit || !path || !line) return {};
	const { since } = search;
	return {
		commit,
		path,
		line,
		side: side ?? "RIGHT",
		...(end ? { end } : {}),
		...(base ? { base } : {}),
		...(typeof since === "string" && OID.test(since) ? { since } : {}),
	};
}

/**
 * Where review `id` lands for a code link: its lines at the commit, against
 * the base branch, or since the reviewer's patch set at `since` when they
 * have one (else in full: the same code).
 */
async function landingOf(
	id: string,
	code: OpeningSearch,
): Promise<FilesSearch> {
	const { commit, since, ...lines } = code;
	const landing: FilesSearch = {
		...lines,
		...(commit ? { head: commit } : {}),
		from: "branch",
	};
	// Only these two depend on the reviewer's patch sets there: a since view,
	// and removed lines, on the one of two at this commit that counts them.
	if (!commit || (!since && !lines.base)) return landing;
	const patchsets = await fetchJson<SessionInfo>(`/api/r/${id}/session`).then(
		(s) => s.patchsets,
		() => [],
	);
	const ps = patchsetAt(patchsets, commit, lines.base);
	const from = patchsets.find((p) => p.head === since);
	const { head: _, ...rest } = landing;
	return {
		...(ps ? { ...rest, ps: ps.number } : landing),
		from: from?.number ?? "branch",
	};
}

/** How often a waiting open asks whether its repo is cloning (ms). */
const CLONE_POLL_MS = 1_000;

/** The statuses whose message says why the PR can't be opened. */
const REFUSED = [400, 404, 409, 410];

/**
 * `/pr/<owner>/<repo>/<n>`: the review page's frame at once, loading,
 * while the server opens the review (a clone can take a while); then that
 * review, in place of this page (Back returns to where the reviewer came
 * from); a code link's lands on its lines in Files changed. A PR that
 * can't be opened says why here.
 */
export function OpeningPage() {
	const { owner, repo, number } = useParams({
		from: "/pr/$owner/$repo/$number",
	});
	// Read again: the router keeps the address's raw keys beside the ones
	// validateSearch took, and an odd one must not reach the review.
	const { head, ...code } = parseOpeningSearch(
		useSearch({ from: "/pr/$owner/$repo/$number" }) as Record<string, unknown>,
	);
	const navigate = useNavigate();
	const refused = notFoundReason();
	const pr = `${owner}/${repo}#${number}`;
	// One ask per address, however often the page mounts (the server joins
	// opens of one PR too).
	const open = useQuery({
		queryKey: ["open-review", pr, head ?? null],
		queryFn: () =>
			fetchJson<{ id: string }>("/api/reviews", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(head === undefined ? { pr } : { pr, head }),
			}),
		enabled: refused === null,
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: Number.POSITIVE_INFINITY,
	});
	// While it waits: whether crb is cloning the repo for the first time
	// (the server's answer, by repo: CAR-291), which can take long.
	// A Retry (open.isFetching again) is loading, never the old error.
	const waiting = refused === null && (open.isPending || open.isFetching);
	const clone = useQuery({
		queryKey: ["cloning", owner.toLowerCase(), repo.toLowerCase()],
		queryFn: ({ signal }) =>
			fetchJson<CloneState>(clonePathOf(owner, repo), { signal }),
		enabled: waiting,
		refetchInterval: CLONE_POLL_MS,
		retry: false,
		gcTime: 0,
	});
	const cloning = waiting && clone.data?.cloning === true;
	// Once it is slow: what the open waits on (CAR-296).
	const { step } = useLoadingStep(
		"open",
		(r) => r.method === "POST" && r.path === "/api/reviews",
		waiting,
	);
	const id = open.data?.id;
	const codeNow = useRef(code);
	codeNow.current = code;
	useEffect(() => {
		if (!id) return;
		let left = false;
		const { commit } = codeNow.current;
		if (!commit) {
			void navigate({ to: "/r/$id", params: { id }, replace: true });
			return;
		}
		void landingOf(id, codeNow.current).then((search) => {
			if (left) return;
			void navigate({
				to: "/r/$id/files",
				params: { id },
				search,
				replace: true,
			});
		});
		return () => {
			left = true;
		};
	}, [id, navigate]);
	const title = prTitleMeta();
	const error = open.isFetching ? null : open.error;
	const why =
		refused ??
		(error instanceof ApiError && REFUSED.includes(error.status)
			? error.message
			: null);
	return (
		<div className="min-h-screen font-sans text-ink">
			<header className="border-b border-line bg-surface header-glow">
				<div className="mx-auto max-w-5xl px-4 pt-3 pb-3 sm:px-6 sm:pt-4">
					<div
						data-testid="opening"
						className="flex items-center gap-2 sm:gap-3"
					>
						<Tooltip content="Home" describe={false}>
							{(trigger) => (
								<Link
									{...trigger}
									to="/"
									aria-label="Home"
									className="-my-1.5 shrink-0 rounded-full focus-visible:outline-2 focus-visible:outline-accent"
								>
									<Logo className="h-11 w-11 sm:h-12 sm:w-12" />
								</Link>
							)}
						</Tooltip>
						<div className="min-w-0">
							<div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
								<h1 className="font-display text-xl font-bold tracking-tight break-words sm:text-2xl">
									{title ?? `${owner}/${repo}`}
								</h1>
								<span className="font-display text-xl text-muted sm:text-2xl">
									#{number}
								</span>
							</div>
							{title !== null && (
								<p className="mt-1 text-sm break-all text-muted">
									{owner}/{repo}
								</p>
							)}
						</div>
					</div>
				</div>
			</header>
			<main className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
				{why !== null ? (
					<NotFound reason={why} />
				) : error ? (
					// Failed, apart from loading (a fetch GitHub never answered,
					// CAR-432): Retry opens it again.
					<ErrorWithRetry
						error={error}
						onRetry={() => void open.refetch()}
						onCanvas
					/>
				) : (
					<>
						<div
							data-testid="opening-busy"
							aria-busy={waiting || id !== undefined}
							className="-mx-1 w-fit rounded-md bg-canvas px-1"
						>
							<Spinner label="Opening the PR" className="text-sm">
								Opening…
							</Spinner>
						</div>
						{/* The first-clone notice's live region: in the page (and
						    the accessibility tree) from the start, empty, so a
						    screen reader announces the text when it comes; outside
						    the busy region, whose updates it would hold back. Under
						    the spinner with nothing after it: nothing moves as the
						    text comes and goes. The repo name is React text
						    (escaped). */}
						<p
							aria-live="polite"
							data-testid="first-clone"
							className="-mx-1 mt-2 w-fit rounded-md bg-canvas px-1 text-sm break-words text-muted"
						>
							{cloning ? (
								firstCloneMessage(`${owner}/${repo}`)
							) : step ? (
								<StepText step={step} />
							) : null}
						</p>
					</>
				)}
			</main>
		</div>
	);
}
