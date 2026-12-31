// @vitest-environment jsdom
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { overviewQuery } from "../api";
import { newQueryClient } from "../queryClient";
import { useRefetchOnRead } from "./useRefetchOnRead";

afterEach(cleanup);

describe("useRefetchOnRead", () => {
	it("asks the triage again when the overview's read changes (Refresh, a revalidation), not for the first one, nor for the same read again", async () => {
		const client = newQueryClient();
		const refetch = vi.fn();
		// Shows the read the page has, so a test knows it was rendered.
		function Probe() {
			const id = useQuery({ ...overviewQuery, enabled: false }).data?.readId;
			return <p>{`read ${id ?? "none"}`}</p>;
		}
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>
				<Probe />
				{children}
			</QueryClientProvider>
		);
		const set = async (readId: string) => {
			act(() => {
				client.setQueryData(overviewQuery.queryKey, { readId } as never);
			});
			await screen.findByText(`read ${readId}`);
		};
		renderHook(() => useRefetchOnRead({ refetch } as never), { wrapper });
		await set("r1");
		expect(refetch).not.toHaveBeenCalled();
		await set("r1");
		expect(refetch).not.toHaveBeenCalled();
		await set("r2");
		expect(refetch).toHaveBeenCalledTimes(1);
		await set("r3");
		expect(refetch).toHaveBeenCalledTimes(2);
	});

	it("the first read the page sees also asks again when the triage held has a link that failed (the first read failed, then Refresh recovered it)", async () => {
		const client = newQueryClient();
		const refetch = vi.fn();
		const failed = {
			sourceLinks: { k: { state: "failed", reason: "gh was logged out" } },
		};
		function Probe() {
			const id = useQuery({ ...overviewQuery, enabled: false }).data?.readId;
			return <p>{`read ${id ?? "none"}`}</p>;
		}
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>
				<Probe />
				{children}
			</QueryClientProvider>
		);
		renderHook(() => useRefetchOnRead({ refetch, data: failed } as never), {
			wrapper,
		});
		act(() => {
			client.setQueryData(overviewQuery.queryKey, { readId: "r1" } as never);
		});
		await screen.findByText("read r1");
		expect(refetch).toHaveBeenCalledTimes(1);
	});

	it("but not for a triage with nothing failed", async () => {
		const client = newQueryClient();
		const refetch = vi.fn();
		function Probe() {
			const id = useQuery({ ...overviewQuery, enabled: false }).data?.readId;
			return <p>{`read ${id ?? "none"}`}</p>;
		}
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>
				<Probe />
				{children}
			</QueryClientProvider>
		);
		renderHook(
			() =>
				useRefetchOnRead({
					refetch,
					data: { sourceLinks: { k: { state: "found" } } },
				} as never),
			{ wrapper },
		);
		act(() => {
			client.setQueryData(overviewQuery.queryKey, { readId: "r1" } as never);
		});
		await screen.findByText("read r1");
		expect(refetch).not.toHaveBeenCalled();
	});
});
