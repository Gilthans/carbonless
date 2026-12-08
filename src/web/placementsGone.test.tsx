// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { overviewQuery, placementsQuery, sessionQuery } from "./api";
import { useSessionPlacements } from "./files/ThreadFate";

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status: number) =>
	new Response(JSON.stringify(body), { status });

/**
 * The server: the placements of every read are gone (410); the overview
 * answers `overview()`. Counts the overview's asks.
 */
function serve(overview: () => Promise<Response>) {
	const asked = { overview: 0 };
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string) => {
			const url = new URL(input, "http://crb");
			if (url.pathname === "/api/overview") {
				asked.overview++;
				return overview();
			}
			return json({ error: "read gone" }, 410);
		}),
	);
	return asked;
}

/** useSessionPlacements on read r1, the overview's read r1. */
function renderPlacements() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(overviewQuery.queryKey, { readId: "r1" } as never);
	client.setQueryData(sessionQuery.queryKey, {
		snapshotHead: "h1",
		patchsets: [{ number: 1, revision: "h1" }],
	} as never);
	const wrapper = (p: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{p.children}</QueryClientProvider>
	);
	const { result } = renderHook(() => useSessionPlacements("r1"), {
		wrapper,
	});
	const failed = () =>
		waitFor(() =>
			expect(
				client.getQueryState(placementsQuery("r1", { patchset: 1 }).queryKey)
					?.status,
			).toBe("error"),
		);
	return { result, failed };
}

describe("the placements of a read gone (410, CAR-446)", () => {
	it("read the overview again, as the threads do", async () => {
		serve(() => new Promise(() => {}));
		const client = new QueryClient();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		await expect(
			client.fetchQuery(placementsQuery("r1", { patchset: 2 })),
		).rejects.toMatchObject({ status: 410 });
		expect(invalidate).toHaveBeenCalledWith(
			{ queryKey: overviewQuery.queryKey },
			{ cancelRefetch: false },
		);
	});

	it("are still on their way (a spinner) while the overview is read again, never failed", async () => {
		const asked = serve(() => new Promise(() => {}));
		const { result, failed } = renderPlacements();
		await failed();
		await waitFor(() => expect(asked.overview).toBe(1));
		expect(result.current.error).toBeNull();
		expect(result.current.pending).toBe(true);
	});

	it("are still on their way once the overview brought a newer read", async () => {
		serve(async () => json({ readId: "r2" }, 200));
		const { result, failed } = renderPlacements();
		await failed();
		await waitFor(() => expect(result.current.pending).toBe(true));
		expect(result.current.error).toBeNull();
	});

	it.each([
		["the overview's re-read fails", () => json({ error: "boom" }, 500)],
		["the re-read brings no newer read", () => json({ readId: "r1" }, 200)],
	])("show the error, not a spinner forever, when %s", async (_, answer) => {
		const asked = serve(async () => answer());
		const { result, failed } = renderPlacements();
		await failed();
		await waitFor(() => expect(result.current.error).not.toBeNull());
		expect(result.current.pending).toBe(false);
		expect(asked.overview).toBe(1);
	});
});
