// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import { attention, holder } from "../home/testing";
import { ReviewHolders } from "./ReviewHolders";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function show(answer: () => Promise<Response>, asOf = false) {
	const fetch = vi.fn(async () => answer());
	vi.stubGlobal("fetch", fetch);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ReviewHolders
				owner="acme"
				repo="api"
				number={7}
				viewer="dan"
				asOf={asOf}
			/>
		</QueryClientProvider>,
	);
	return fetch;
}

const json = (body: unknown, status = 200) =>
	Promise.resolve(new Response(JSON.stringify(body), { status }));

describe("ReviewHolders", () => {
	it("spins while the set loads, never an empty set; then the holders and Pass to…", async () => {
		const held = heldJson();
		show(() => held.response);
		expect(screen.getByTestId("review-holders")).toHaveAttribute(
			"aria-busy",
			"true",
		);
		await expectLoadingThen({
			loading: () =>
				screen.queryByRole("status", { name: "Loading who has the turn" }),
			empty: [() => screen.queryByRole("button", { name: "Pass to…" })],
			release: () => held.release(attention([holder("noa")])),
			result: () =>
				screen.queryByRole("img", { name: "noa: review requested by tomer" }),
		});
		expect(
			screen.getByRole("button", { name: "Pass to…" }),
		).toBeInTheDocument();
	});

	it("a set that can't be read is a warning, distinct from loading", async () => {
		show(() => json({ error: "down" }, 502));
		expect(
			await screen.findByRole("img", {
				name: "Couldn't read who has the turn",
			}),
		).toBeInTheDocument();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("a closed PR shows nothing; as of a cutoff nothing is asked", async () => {
		show(() => json(attention([], { state: "MERGED" })));
		await waitFor(() =>
			expect(screen.queryByTestId("review-holders")).toBeNull(),
		);
		cleanup();
		const fetch = show(() => json(attention([holder("noa")])), true);
		expect(screen.queryByTestId("review-holders")).toBeNull();
		expect(fetch).not.toHaveBeenCalled();
	});
});
