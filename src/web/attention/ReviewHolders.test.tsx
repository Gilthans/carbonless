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

	describe("an answer from old details (CAR-463)", () => {
		const OLD = "noa: review requested by tomer";
		const NEW = "ido: review requested by tomer";
		const freshAsked = (fetch: ReturnType<typeof vi.fn>) =>
			fetch.mock.calls.filter((c) => String(c[0]).endsWith("?fresh=1")).length;
		/** Mounts the header with `answers` for the plain GETs and `fresh` for ?fresh=1, in order. */
		function mount(
			answers: (() => Promise<Response>)[],
			fresh: (() => Promise<Response>)[],
		) {
			let plain = 0;
			let fresher = 0;
			const fetch = vi.fn(async (url: string) => {
				const list = String(url).endsWith("?fresh=1") ? fresh : answers;
				const i = list === fresh ? fresher++ : plain++;
				const answer = list[Math.min(i, list.length - 1)];
				if (!answer) throw new Error("no answer");
				return answer();
			});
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
			return { fetch, client };
		}
		const old =
			(over = {}) =>
			() =>
				json({ ...attention([holder("noa")], over), refreshing: true });

		it("shows at once; Pass to… waits (spinning, disabled) until the fresh one replaces it", async () => {
			const held = heldJson();
			const { fetch } = mount([old()], [() => held.response]);
			expect(await screen.findByRole("img", { name: OLD })).toBeInTheDocument();
			await waitFor(() => expect(freshAsked(fetch)).toBe(1));
			const pass = screen.getByRole("button", { name: "Pass to…" });
			expect(pass).toHaveAttribute("aria-disabled", "true");
			expect(pass).toHaveAttribute("aria-busy", "true");
			await userEvent.click(pass);
			expect(screen.queryByRole("dialog")).toBeNull();
			held.release(attention([holder("ido")]));
			expect(await screen.findByRole("img", { name: NEW })).toBeInTheDocument();
			expect(screen.queryByRole("img", { name: OLD })).toBeNull();
			expect(
				screen.getByRole("button", { name: "Pass to…" }),
			).not.toHaveAttribute("aria-disabled");
		});

		it("a fresh read that fails keeps the old turn with the warning sign, and no Pass to…", async () => {
			const held = heldJson();
			mount([old()], [() => held.response]);
			expect(await screen.findByRole("img", { name: OLD })).toBeInTheDocument();
			expect(
				screen.queryByRole("img", { name: "Couldn't read who has the turn" }),
			).toBeNull();
			held.release({ error: "down" }, 502);
			expect(
				await screen.findByRole("img", {
					name: "Couldn't read who has the turn",
				}),
			).toBeInTheDocument();
			expect(screen.getByRole("img", { name: OLD })).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Pass to…" })).toBeNull();
		});

		it("a fresh answer only ever replaces the answer it came with, never a newer one", async () => {
			const first = heldJson();
			const second = heldJson();
			const { fetch, client } = mount(
				[
					old(),
					() => json({ ...attention([holder("eve")]), refreshing: true }),
				],
				[() => first.response, () => second.response],
			);
			expect(await screen.findByRole("img", { name: OLD })).toBeInTheDocument();
			await waitFor(() => expect(freshAsked(fetch)).toBe(1));
			// A verdict landed: the set is asked again, its fresh read out too.
			await client.invalidateQueries({ queryKey: ["attention"] });
			expect(
				await screen.findByRole("img", {
					name: "eve: review requested by tomer",
				}),
			).toBeInTheDocument();
			await waitFor(() => expect(freshAsked(fetch)).toBe(2));
			// The first fresh read (from before) lands, then the second (both
			// through the same steps, in that order): only the second counts.
			// Taking the first would drop the second as no longer for an old
			// answer, leaving zoe's turn from before.
			first.release(attention([holder("zoe")]));
			second.release(attention([holder("ido")]));
			expect(await screen.findByRole("img", { name: NEW })).toBeInTheDocument();
			expect(
				screen.queryByRole("img", { name: "zoe: review requested by tomer" }),
			).toBeNull();
		});

		it("an old answer saying merged keeps the chip's slot (a spinner) until the fresh one: never gone, then back", async () => {
			const held = heldJson();
			mount([old({ state: "MERGED", holders: [] })], [() => held.response]);
			const chip = await screen.findByTestId("review-holders");
			await waitFor(() =>
				expect(
					screen.getByRole("status", { name: "Loading who has the turn" }),
				).toBeInTheDocument(),
			);
			expect(chip).toHaveAttribute("aria-busy", "true");
			held.release(attention([holder("ido")]));
			expect(await screen.findByRole("img", { name: NEW })).toBeInTheDocument();
		});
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
