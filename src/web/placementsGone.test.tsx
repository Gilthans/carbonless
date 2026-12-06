// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { overviewQuery, placementsQuery, sessionQuery } from "./api";
import { useSessionPlacements } from "./files/ThreadFate";

afterEach(() => vi.unstubAllGlobals());

const gone = () =>
	new Response(JSON.stringify({ error: "read gone" }), { status: 410 });

describe("the placements of a read gone (410, CAR-446)", () => {
	it("read the overview again, as the threads do", async () => {
		const fetch = vi.fn(async () => gone());
		vi.stubGlobal("fetch", fetch);
		const client = new QueryClient();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		await expect(
			client.fetchQuery(placementsQuery("r1", { patchset: 2 })),
		).rejects.toMatchObject({ status: 410 });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith(
			{ queryKey: overviewQuery.queryKey },
			{ cancelRefetch: false },
		);
	});

	it("are still on their way (a spinner), never failed", async () => {
		const fetch = vi.fn(async () => gone());
		vi.stubGlobal("fetch", fetch);
		const client = new QueryClient();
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
		await waitFor(() =>
			expect(
				client.getQueryState(placementsQuery("r1", { patchset: 1 }).queryKey)
					?.status,
			).toBe("error"),
		);
		expect(result.current.error).toBeNull();
		expect(result.current.pending).toBe(true);
	});
});
