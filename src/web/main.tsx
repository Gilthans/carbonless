import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { stripAccessKey } from "./accessKey";
// Hears presses from the start, before the Files page has loaded.
import "./files/press";
import { threadFocus } from "./files/threadFocus";
import { PetalBursts } from "./flair/PetalBursts";
import { installHiddenPolling } from "./hiddenPoll";
import { persistHome, reloadedHome, renderAfter } from "./home/homePersist";
import { installRequestIds } from "./loadingStep";
import { newQueryClient } from "./queryClient";
import { createAppRouter } from "./router";
import { installStalePageGuard } from "./stalePage";
import { installBrowserTrace } from "./trace/install";
import "./index.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

// Every API request carries an id: a slow load can ask what it waits on.
installRequestIds();
// An answer from a server of another build is never read: the page reloads.
installStalePageGuard();
const queryClient = newQueryClient();
// Shown again, a poll that missed a tick while hidden reads at once (CAR-421).
installHiddenPolling(queryClient);
// Before the router reads the URL.
stripAccessKey(window.location, window.history);
const router = createAppRouter();
// Only when the server traces (its page's crb-trace meta): the page's
// spans. Synchronous and guarded: the first render never waits on it,
// and off it is one querySelector.
installBrowserTrace(router.history);
// Moves end a pending thread focus from the start, before Root's effects.
threadFocus.follow(router.history);

// Home's last answers first (homePersist.ts): Home shows them at once.
void renderAfter(persistHome(queryClient, { restore: !reloadedHome() }), () => {
	createRoot(root).render(
		<StrictMode>
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
				<PetalBursts />
			</QueryClientProvider>
		</StrictMode>,
	);
});
