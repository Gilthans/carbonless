// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionInfo } from "../../shared/types";
import { sessionQuery } from "../api";
import { EndedBanner } from "./EndedBanner";

const session = (ended: SessionInfo["ended"]): SessionInfo => ({
	pr: { owner: "acme", repo: "widget", number: 7, title: "T", url: "" },
	ended,
	viewer: "octo",
	snapshotHead: "a".repeat(40),
	currentHead: "a".repeat(40),
	headMoved: false,
	patchset: null,
	asOf: null,
	pinnedHead: null,
	patchsets: [],
	lastSeen: null,
	head: null,
});

function show(info: SessionInfo | undefined) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	if (info) client.setQueryData(sessionQuery.queryKey, info);
	else
		client.setQueryDefaults(sessionQuery.queryKey, {
			queryFn: () => new Promise<never>(() => {}),
		});
	return render(
		<QueryClientProvider client={client}>
			<EndedBanner />
		</QueryClientProvider>,
	);
}

const AT = new Date(Date.now() - 3 * 3_600_000).toISOString();

describe("EndedBanner (CAR-527)", () => {
	afterEach(cleanup);

	it("says Merged, by whom and when (exact date on hover)", () => {
		show(session({ state: "MERGED", at: AT, by: "maintainer" }));
		const banner = screen.getByRole("region", { name: "PR merged" });
		expect(banner).toHaveTextContent("Merged");
		expect(within(banner).getByTestId("pr-ended-by")).toHaveTextContent(
			"maintainer",
		);
		const time = within(banner).getByText("3 hours ago");
		expect(time.tagName).toBe("TIME");
		expect(time).toHaveAttribute("datetime", AT);
	});

	it("says Closed and when, in the failing colour", () => {
		show(session({ state: "CLOSED", at: AT, by: null }));
		const banner = screen.getByRole("region", { name: "PR closed" });
		expect(banner).toHaveTextContent("Closed");
		expect(banner.className).toContain("border-bad");
		expect(within(banner).queryByTestId("pr-ended-by")).toBeNull();
		expect(within(banner).getByText("3 hours ago")).toBeInTheDocument();
	});

	it("says Merged alone when GitHub gave neither who nor when", () => {
		show(session({ state: "MERGED", at: null, by: null }));
		const banner = screen.getByTestId("pr-ended-banner");
		expect(banner).toHaveTextContent(/^Merged$/);
	});

	it("shows nothing for an open PR, an older server, or before the session answers", () => {
		show(session(null));
		expect(screen.queryByTestId("pr-ended-banner")).toBeNull();
		cleanup();
		show({ ...session(null), ended: undefined });
		expect(screen.queryByTestId("pr-ended-banner")).toBeNull();
		cleanup();
		show(undefined);
		expect(screen.queryByTestId("pr-ended-banner")).toBeNull();
	});

	it("shows a reviewer's login as text, never markup", () => {
		show(session({ state: "MERGED", at: AT, by: "<img src=x onerror=1>" }));
		const by = screen.getByTestId("pr-ended-by");
		expect(by).toHaveTextContent("<img src=x onerror=1>");
		expect(by.querySelector("img")).toBeNull();
	});
});
