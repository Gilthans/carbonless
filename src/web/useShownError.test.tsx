// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quietFor } from "../../test/sleep";
import { ApiError, overviewQuery } from "./api";
import { useShownError } from "./useShownError";

afterEach(() => vi.unstubAllGlobals());

/** A host of useShownError(error, "r1"), counting its renders. */
function host(error: Error | null) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify({ readId: "r1" }))),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(overviewQuery.queryKey, { readId: "r1" } as never);
	const wrapper = (p: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{p.children}</QueryClientProvider>
	);
	let renders = 0;
	const { result } = renderHook(
		() => {
			renders++;
			return useShownError(error, "r1");
		},
		{ wrapper },
	);
	let fetched = 0;
	client.getQueryCache().subscribe((e) => {
		if (e.type === "updated" && e.action.type === "success") fetched++;
	});
	// The overview read again; then quiet, for the notifications Query
	// sends on its scheduler (a re-render, if any, lands in it).
	const refetch = () =>
		act(async () => {
			await client.refetchQueries({ queryKey: overviewQuery.queryKey });
			await quietFor(30, "a re-render after the fetch");
		});
	return { result, renders: () => renders, refetch, fetched: () => fetched };
}

describe("useShownError", () => {
	it("re-renders nothing on an overview fetch when the read isn't gone (the Files page's, every comment's)", async () => {
		const h = host(null);
		const before = h.renders();
		await h.refetch();
		expect(h.fetched()).toBe(1);
		expect(h.renders()).toBe(before);
		expect(h.result.current).toBeNull();
	});

	it("follows the overview's fetch on a read gone (410)", async () => {
		const h = host(new ApiError(410, "read gone"));
		expect(h.result.current).not.toBeNull();
		const before = h.renders();
		await h.refetch();
		expect(h.renders()).toBeGreaterThan(before);
	});
});
