// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import { attention, holder } from "../home/testing";
import { ReviewHolders } from "./ReviewHolders";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function show(
	answer: () => Promise<Response>,
	asOf = false,
	more: { writes?: "on" | "viewer"; viewer?: string } = {},
) {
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
				viewer={more.viewer ?? "dan"}
				asOf={asOf}
				writes={more.writes ?? "on"}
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

	it("an answer from old details shows at once; the fresh one replaces it when its read lands (CAR-463)", async () => {
		const held = heldJson();
		const fetch = vi.fn(async (url: string) =>
			url.endsWith("?fresh=1")
				? held.response
				: json({ ...attention([holder("noa")]), refreshing: true }),
		);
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
					asOf={false}
					writes="on"
				/>
			</QueryClientProvider>,
		);
		expect(
			await screen.findByRole("img", {
				name: "noa: review requested by tomer",
			}),
		).toBeInTheDocument();
		await waitFor(() =>
			expect(fetch.mock.calls.map((c) => c[0])).toContain(
				"/api/attention/acme/api/7?fresh=1",
			),
		);
		held.release(attention([holder("ido")]));
		expect(
			await screen.findByRole("img", {
				name: "ido: review requested by tomer",
			}),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("img", { name: "noa: review requested by tomer" }),
		).toBeNull();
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

	it("viewing as someone else (writes off): the holders, no Pass to…", async () => {
		show(() => json(attention([holder("noa")])), false, { writes: "viewer" });
		expect(
			await screen.findByRole("img", {
				name: "noa: review requested by tomer",
			}),
		).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Pass to…" })).toBeNull();
	});

	it("spins until the session names the viewer, even with the set read", async () => {
		show(() => json(attention([holder("noa")])), false, { viewer: "" });
		expect(
			screen.getByRole("status", { name: "Loading who has the turn" }),
		).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByRole("img")).toBeNull());
	});

	it("while writes are unknown the Pass to… slot is kept, spinning and disabled; then it's the button, in the same place", async () => {
		const fetch = vi.fn(async () => json(attention([holder("noa")])));
		vi.stubGlobal("fetch", fetch);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const at = (writes: "on" | undefined) => (
			<QueryClientProvider client={client}>
				<ReviewHolders
					owner="acme"
					repo="api"
					number={7}
					viewer="dan"
					asOf={false}
					writes={writes}
				/>
			</QueryClientProvider>
		);
		const { rerender } = render(at(undefined));
		const slot = await screen.findByRole("button", { name: "Pass to…" });
		expect(slot).toHaveAttribute("aria-disabled", "true");
		expect(slot).toHaveAttribute("aria-busy", "true");
		await userEvent.click(slot);
		expect(screen.queryByRole("dialog")).toBeNull();
		rerender(at("on"));
		const button = screen.getByRole("button", { name: "Pass to…" });
		// The same element: nothing popped in beside the avatars.
		expect(button).toBe(slot);
		expect(button).not.toHaveAttribute("aria-disabled");
	});
});
