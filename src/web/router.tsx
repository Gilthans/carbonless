import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	createBrowserHistory,
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Link,
	Outlet,
	useParams,
	useRouter,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { App } from "./App";
import { ApiError, bindReview, sessionQuery } from "./api";
import { Calavera } from "./brand/Calavera";
import { parseFilesSearch } from "./files/landing";
import { threadFocus } from "./files/threadFocus";
import { useUnsavedGuard } from "./files/useSetStates";
import { HomeRoute, parseHomeSearch } from "./home/HomePage";
import { OpeningPage, parseOpeningSearch } from "./OpeningPage";
import { parseOverviewSearch } from "./overview/threadLink";
import { FilesPage, OverviewPage, TriagePage, VerdictPage } from "./pages";
import { parseSearch, stringifySearch } from "./search";
import { GlobalSettingsPage } from "./settings/GlobalSettingsPage";
import { ShortcutsProvider } from "./shortcuts";
import { ToastStack } from "./Toasts";
import { Landing } from "./triage/Landing";
import { PathToast } from "./triage/PathToast";
import { UpdateToast } from "./UpdateToast";
import { WithdrawnBanner } from "./WithdrawnBanner";

/**
 * Why the server answered this address with its 404 page (a PR that can't
 * be opened, `/pr/...`): its `crb-not-found` meta.
 */
export function notFoundReason(doc: Document = document): string | null {
	return (
		doc.querySelector('meta[name="crb-not-found"]')?.getAttribute("content") ??
		null
	);
}

/** Not found: why when the server said, and the way Home. */
export function NotFound({ reason }: { reason?: string | null }) {
	const why = reason ?? notFoundReason();
	return (
		<div className="-m-2 flex w-fit flex-col items-start gap-2 rounded-md bg-canvas p-2 text-muted">
			<Calavera size={96} face="lost" />
			<p data-testid="not-found">{why ?? "No such page."}</p>
			<Link
				to="/"
				className="inline-flex min-h-10 items-center text-link underline"
			>
				Home
			</Link>
		</div>
	);
}

/**
 * Every page with its keyboard shortcuts (one listener, the `?` help), its
 * toasts (crb's update toast and what a path of the triage left to say
 * among them) and the unsaved-work guard: a review's saves, drafts and thread writes
 * outlive its pages (Home, or the reload to another review, must ask too).
 */
function Root() {
	useUnsavedGuard();
	// A Threads tab row's or a conversation link's request ends on a move
	// to another page (main.tsx follows the app's router from its creation
	// too; a history is subscribed once).
	const router = useRouter();
	useEffect(() => threadFocus.follow(router.history), [router]);
	return (
		<ShortcutsProvider>
			<ToastStack>
				<UpdateToast>
					<WithdrawnBanner />
					<Outlet />
					<PathToast />
				</UpdateToast>
			</ToastStack>
		</ShortcutsProvider>
	);
}

/**
 * A review's pages. The page is bound to one review for its life (api.ts
 * bindReview): another review's address loads the page anew. An unknown
 * id is the not-found page.
 */
function ReviewRoot() {
	const { id } = useParams({ from: "/r/$id" });
	const bound = bindReview(id);
	useEffect(() => {
		if (!bound) window.location.assign(window.location.href);
	}, [bound]);
	const session = useQuery({ ...sessionQuery, enabled: bound });
	const queryClient = useQueryClient();
	// A failed load isn't kept for the next visit (sessionQuery doesn't
	// retry on mount): Back to the review, then to it again, asks anew
	// rather than showing the old error (CAR-432).
	useEffect(
		() => () => {
			const { queryKey } = sessionQuery;
			if (queryClient.getQueryState(queryKey)?.status === "error") {
				queryClient.removeQueries({ queryKey, exact: true });
			}
		},
		[queryClient],
	);
	if (!bound) return null;
	const error = session.error instanceof ApiError ? session.error : null;
	// No such review, or one the server refuses (no such PR, gh logged out): say why.
	if (error && [404, 409, 410].includes(error.status)) {
		return (
			<main className="mx-auto min-h-screen max-w-5xl px-4 py-6 font-sans sm:px-6">
				<NotFound
					reason={error.status === 404 ? "No such review." : error.message}
				/>
			</main>
		);
	}
	return <App />;
}

const rootRoute = createRootRoute({
	component: Root,
	notFoundComponent: () => (
		<main className="mx-auto min-h-screen max-w-5xl px-4 py-6 font-sans sm:px-6">
			<NotFound />
		</main>
	),
});

const homeRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/",
	// `?repo=`: the repo filter (a view repo's chip).
	validateSearch: parseHomeSearch,
	component: HomeRoute,
});

/** crb's own settings (the gear's "Global settings"). */
const settingsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/settings",
	component: GlobalSettingsPage,
});

/** A PR by its address: shows it loading while the server opens its review. */
const openingRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/pr/$owner/$repo/$number",
	validateSearch: parseOpeningSearch,
	component: OpeningPage,
});

const reviewRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/r/$id",
	component: ReviewRoot,
	// In the review's layout (App's <Outlet>).
	notFoundComponent: () => <NotFound />,
});

/*
 * The pages render in the review's layout, kept alive once visited
 * (`KeptPages`), not in its <Outlet>. A route's loader loads its page's
 * code, so the router switches pages only once it can render (`preload` is
 * gone once loaded). A pending component of its own, shown at once
 * (`pendingMs: 0`; the router's default waits 1 s with nothing on screen),
 * keeps the first load's wait inside the layout: the header shows, and
 * KeptPages spins where the page will be (principle 8).
 */
const keptPage = () => null;

/** The review's own address: on to the tab it lands on (in the <Outlet>). */
const landingRoute = createRoute({
	getParentRoute: () => reviewRoute,
	path: "/",
	// Old thread links: the landing passes them on to Details.
	validateSearch: parseOverviewSearch,
	// The Overview is where it lands unless the triage says otherwise: its
	// code loads beside the triage read, not after it. Not awaited: the
	// redirect never waits for a page's code (the tab's own loader does).
	loader: () => {
		void TriagePage.preload?.();
	},
	component: Landing,
});

const overviewRoute = createRoute({
	getParentRoute: () => reviewRoute,
	path: "/overview",
	loader: () => TriagePage.preload?.(),
	component: keptPage,
	pendingComponent: keptPage,
	pendingMs: 0,
	pendingMinMs: 0,
});

const detailsRoute = createRoute({
	getParentRoute: () => reviewRoute,
	path: "/details",
	// The Final Verdict tab's thread rows land on their card here.
	validateSearch: parseOverviewSearch,
	loader: () => OverviewPage.preload?.(),
	component: keptPage,
	pendingComponent: keptPage,
	pendingMs: 0,
	pendingMinMs: 0,
});

const filesRoute = createRoute({
	getParentRoute: () => reviewRoute,
	path: "/files",
	// A thread's file:line link lands here (files/landing.ts).
	validateSearch: parseFilesSearch,
	loader: () => FilesPage.preload?.(),
	component: keptPage,
	pendingComponent: keptPage,
	pendingMs: 0,
	pendingMinMs: 0,
});

const verdictRoute = createRoute({
	getParentRoute: () => reviewRoute,
	path: "/verdict",
	loader: () => VerdictPage.preload?.(),
	component: keptPage,
	pendingComponent: keptPage,
	pendingMs: 0,
	pendingMinMs: 0,
});

const routeTree = rootRoute.addChildren([
	homeRoute,
	settingsRoute,
	openingRoute,
	reviewRoute.addChildren([
		landingRoute,
		overviewRoute,
		detailsRoute,
		filesRoute,
		verdictRoute,
	]),
]);

/** The app's router; `initialPath` uses in-memory history (tests). */
export function createAppRouter(options: { initialPath?: string } = {}) {
	return createRouter({
		routeTree,
		// As the server's routes: `/PR/...` is no address of a PR, so no
		// spelling the server didn't serve as one opens a review here.
		caseSensitive: true,
		history: options.initialPath
			? createMemoryHistory({ initialEntries: [options.initialPath] })
			: createBrowserHistory(),
		// Kept pages restore their own window scroll (`KeptPages`). The
		// router's restoration would also replay inner scrollers by DOM path
		// (stale once pages mount or a snapshot changes), and without it the
		// router scrolls to the top after each navigation: off for every page.
		scrollRestoration: () => false,
		// Values stay strings: `?head=1234567` is a SHA prefix (search.ts).
		parseSearch,
		stringifySearch,
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof createAppRouter>;
	}
}
