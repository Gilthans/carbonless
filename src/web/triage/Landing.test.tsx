// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type { TriageView } from "../../shared/triage";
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

const view = (landing: TriageView["landing"]): TriageView => ({
	landing,
	path: null,
});

/** The app at `/r/<id><search>`, its triage read answered by `triage`. */
function land(triage: () => Promise<Response>, search = "") {
	const asked = vi.fn(triage);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) =>
			String(input).endsWith("/triage")
				? asked()
				: new Response("{}", { status: 502 }),
		),
	);
	vi.stubGlobal("scrollTo", vi.fn());
	const router = createAppRouter({ initialPath: `/r/${REVIEW}${search}` });
	render(
		<QueryClientProvider client={newQueryClient()}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return { router, asked };
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("Landing", () => {
	it("a thread link goes to details with its params, replacing the entry, and never asks where to land", async () => {
		const { router, asked } = land(
			async () => Response.json(view("files")),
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
		"lands where the triage read says: %s",
		async (landing, shown) => {
			const { router } = land(async () => Response.json(view(landing)));
			expect(await screen.findByText(shown)).toBeInTheDocument();
			expect(router.state.location.pathname).toBe(`/r/${REVIEW}/${landing}`);
			expect(router.history.length).toBe(1);
		},
	);

	it("while the read is out: the page spinner, aria-busy", async () => {
		const triage = heldJson();
		const { router } = land(() => triage.response);
		const spinner = () =>
			screen.queryByRole("status", { name: "Loading the page" });
		await expectLoadingThen({
			loading: spinner,
			release: () => {
				expect(spinner()?.closest("[aria-busy=true]")).not.toBeNull();
				expect(router.state.location.pathname).toBe(`/r/${REVIEW}`);
				triage.release(view("files"));
			},
			result: () => screen.queryByText("The files"),
		});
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
