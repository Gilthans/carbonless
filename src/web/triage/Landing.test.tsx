// @vitest-environment jsdom
import {
	defaultScheduler,
	notifyManager,
	QueryClientProvider,
} from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import { emptyTriage, type Landing } from "../../shared/triage";
import { recordPath, triageQuery } from "../api";
import { newQueryClient } from "../queryClient";
import { createAppRouter } from "../router";

// The pages the landing opens, by name: what they show isn't its business.
vi.mock("./TriagePage", () => ({ TriagePage: () => <p>The overview</p> }));
vi.mock("../overview/OverviewPage", () => ({
	OverviewPage: () => <p>The details</p>,
}));
vi.mock("../files/FilesPage", () => ({ FilesPage: () => <p>The files</p> }));

const REVIEW = "01testreview0000000000000a";
const CONVERSATION = "01testconversat0n000000000";

const view = (landing: Landing) => emptyTriage(landing);
/** The landing's own read, from the ref alone. */
const says = (landing: Landing) => ({ landing });

/**
 * The app at `/r/<id><search>`, its landing's read answered by `landing`.
 * The triage's own read is never answered, as while the review opens.
 */
function land(
	landing: () => Promise<Response>,
	search = "",
	client = newQueryClient(),
) {
	const asked = vi.fn(landing);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) =>
			String(input).endsWith("/triage/landing")
				? asked()
				: String(input).endsWith("/triage")
					? heldJson().response
					: new Response("{}", { status: 502 }),
		),
	);
	vi.stubGlobal("scrollTo", vi.fn());
	const router = createAppRouter({ initialPath: `/r/${REVIEW}${search}` });
	render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return { router, asked, client };
}

afterEach(() => {
	cleanup();
	notifyManager.setScheduler(defaultScheduler);
	vi.unstubAllGlobals();
});

describe("Landing", () => {
	it("a thread link goes to details with its params, replacing the entry, and never asks where to land", async () => {
		const { router, asked } = land(
			async () => Response.json(says("files")),
			`?thread=T&conversation=${CONVERSATION}`,
		);
		expect(await screen.findByText("The details")).toBeInTheDocument();
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/details`);
		expect(router.state.location.search).toEqual({
			thread: "T",
			conversation: CONVERSATION,
		});
		expect(router.history.length).toBe(1);
		expect(asked).not.toHaveBeenCalled();
	});

	it.each([
		["overview", "The overview"],
		["files", "The files"],
		["details", "The details"],
	] as const)(
		"lands where the ref says, the triage still being read: %s",
		async (landing, shown) => {
			const { router } = land(async () => Response.json(says(landing)));
			expect(await screen.findByText(shown)).toBeInTheDocument();
			expect(router.state.location.pathname).toBe(`/r/${REVIEW}/${landing}`);
			expect(router.history.length).toBe(1);
		},
	);

	it("while the read is out: the page spinner, aria-busy", async () => {
		const landing = heldJson();
		const { router } = land(() => landing.response);
		const spinner = () =>
			screen.queryByRole("status", { name: "Loading the page" });
		await expectLoadingThen({
			loading: spinner,
			release: () => {
				expect(spinner()?.closest("[aria-busy=true]")).not.toBeNull();
				expect(router.state.location.pathname).toBe(`/r/${REVIEW}`);
				landing.release(says("files"));
			},
			result: () => screen.queryByText("The files"),
		});
	});

	it("an answer that comes as the reviewer opens another tab doesn't take them off it", async () => {
		const triage = heldJson();
		const { router, client } = land(() => triage.response);
		await screen.findByRole("status", { name: "Loading the page" });
		// The address moves at once, the page a few tasks later. The answer
		// shows in that gap: told to the page at once, not in a task of its own.
		notifyManager.setScheduler((tell) => tell());
		act(() => {
			void router.navigate({ to: "/r/$id/files", params: { id: REVIEW } });
			expect(router.history.location.pathname).toBe(`/r/${REVIEW}/files`);
			client.setQueryData(triageQuery.queryKey, view("overview"));
		});
		expect(await screen.findByText("The files")).toBeInTheDocument();
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/files`);
		expect(screen.queryByText("The overview")).toBeNull();
		expect(router.history.length).toBe(2);
	});

	it.each(["quick", "prepare"] as const)(
		"%s chosen with the triage unread: lands on files at once, without asking",
		async (path) => {
			const client = newQueryClient();
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response(null, { status: 204 })),
			);
			await recordPath(client, { head: "1".repeat(40), path });
			const { asked } = land(() => heldJson().response, "", client);
			expect(await screen.findByText("The files")).toBeInTheDocument();
			expect(asked).not.toHaveBeenCalled();
		},
	);

	it("a triage read after the path was chosen says where to land", async () => {
		const client = newQueryClient();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 204 })),
		);
		await recordPath(client, { head: "1".repeat(40), path: "quick" });
		// Sent back in another tab since, and read here.
		client.setQueryData(triageQuery.queryKey, view("overview"));
		land(() => heldJson().response, "", client);
		expect(await screen.findByText("The overview")).toBeInTheDocument();
	});

	it("a failed read lands on the overview", async () => {
		const { router } = land(
			async () => new Response('{"error":"git failed"}', { status: 500 }),
		);
		expect(await screen.findByText("The overview")).toBeInTheDocument();
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(`/r/${REVIEW}/overview`),
		);
		expect(router.history.length).toBe(1);
	});
});
